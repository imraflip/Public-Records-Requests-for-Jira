import { describe, expect, it } from 'vitest';
import { computeClockSnapshot } from '../../src/domain/clockEngine';
import { hmacSha256Hex, normalizeRecord, sha256Hex } from '../../src/domain/normalizer';
import {
  buildReceiptPayload,
  canonicalizeJson,
  sealReceipt,
  verifyReceipt,
  type ReceiptMeta
} from '../../src/domain/receiptEngine';
import { DomainError, type CaseBundle, type PrrCase, type RedactionItem, type ResponsiveRecord } from '../../src/domain/types';

const HASH_KEY = '0123456789abcdef'.repeat(4);
const OTHER_KEY = 'fedcba9876543210'.repeat(4);
const SSN = '412-55-8192';

function makeRecord(recordId: string, rawText: string): ResponsiveRecord {
  const res = normalizeRecord({
    recordId,
    issueKey: 'PRR-7',
    rawText,
    title: `Record ${recordId}`,
    sourceType: 'STRUCTURED_PASTE',
    sourceRef: recordId,
    importedAt: '2025-03-03T00:00:00Z',
    importedBy: 'acct'
  });
  if (!res.ok) throw new Error('normalize failed');
  // Thaw so tamper tests can mutate a deep copy.
  return JSON.parse(JSON.stringify(res.record)) as ResponsiveRecord;
}

function upheld(record: ResponsiveRecord, id: string, paragraphId: string, quote: string, code: RedactionItem['exemptionCode']): RedactionItem {
  const p = record.paragraphs.find((x) => x.id === paragraphId)!;
  const start = p.text.indexOf(quote);
  return {
    id,
    issueKey: 'PRR-7',
    recordId: record.recordId,
    paragraphId,
    exactQuote: quote,
    startOffset: start,
    endOffset: start + quote.length,
    exemptionCode: code,
    rationale: 'Protected personal identifier of a private individual',
    source: 'PII_RADAR',
    humanDecision: 'UPHELD',
    proposedBy: 'acct',
    proposedAt: '2025-03-04T00:00:00Z',
    decidedBy: 'acct-officer',
    decidedAt: '2025-03-05T00:00:00Z'
  };
}

function makeBundle(): CaseBundle {
  const recB = makeRecord('rec-bbbbbbbbbbbbbbbb', `Employee SSN ${SSN} on file.\n\nVendor price $48.10 per ton.`);
  const recA = makeRecord('rec-aaaaaaaaaaaaaaaa', 'Public summary paragraph.');
  const caseRecord: PrrCase = {
    issueKey: 'PRR-7',
    requestTitle: 'Bridge inspection records',
    status: 'READY_FOR_RELEASE',
    revision: 4,
    timeZone: 'America/Chicago',
    receivedOn: '2025-03-03',
    baseBusinessDays: 20,
    useFederalHolidays: true,
    customHolidays: [],
    holds: [],
    extensions: [],
    records: [],
    noResponsiveRecordsDetermination: null,
    createdAt: '2025-03-03T00:00:00Z',
    createdBy: 'acct',
    finalizedAt: null,
    finalizedOn: null,
    officerAccountId: null,
    isDemo: false,
    demoSeedId: null
  };
  return {
    case: caseRecord,
    records: [recB, recA],
    findings: [],
    redactions: [
      upheld(recB, 'red-0002', 'P-02', '$48.10', 'b(4)'),
      upheld(recB, 'red-0001', 'P-01', SSN, 'b(6)'),
      { ...upheld(recB, 'red-0003', 'P-02', 'per ton', 'b(5)'), humanDecision: 'REJECTED' }
    ],
    conflicts: [
      {
        id: 'conf-0000000000000002',
        type: 'WAIVER_WARNING',
        status: 'ACTIVE',
        caseKey: 'PRR-7',
        recordId: recB.recordId,
        paragraphId: 'P-02',
        startOffset: 0,
        endOffset: 6,
        precedentCaseKey: 'PRR-3',
        precedentFingerprint: 'a'.repeat(32),
        detectedAt: '2025-03-05T00:00:00Z',
        acknowledged: true,
        acknowledgmentNote: 'Prior release covered a different contract',
        acknowledgedBy: 'acct-officer',
        acknowledgedAt: '2025-03-06T00:00:00Z'
      },
      {
        id: 'conf-0000000000000001',
        type: 'CONSISTENCY_CONFLICT',
        status: 'RESOLVED',
        caseKey: 'PRR-7',
        recordId: recB.recordId,
        paragraphId: 'P-01',
        startOffset: 0,
        endOffset: 3,
        precedentCaseKey: 'PRR-3',
        precedentFingerprint: 'b'.repeat(32),
        detectedAt: '2025-03-05T00:00:00Z',
        resolvedAt: '2025-03-06T00:00:00Z',
        acknowledged: false
      }
    ],
    receipt: null
  };
}

function meta(bundle: CaseBundle): ReceiptMeta {
  return {
    finalizedAt: '2025-03-20T15:00:00.000Z',
    officerAccountId: 'acct-officer',
    statutoryClockSnapshot: computeClockSnapshot({
      receivedOn: bundle.case.receivedOn,
      baseBusinessDays: 20,
      useFederalHolidays: true,
      customHolidays: [],
      holds: [],
      extensions: [],
      asOfDate: '2025-03-20',
      caseStatus: 'RELEASED'
    })
  };
}

function sealed(): CaseBundle {
  const b = makeBundle();
  return { ...b, receipt: sealReceipt(b, meta(b), '2025-03-20T15:00:01.000Z', HASH_KEY) };
}

describe('canonicalizeJson', () => {
  it('is identical across key-order permutations, including nested objects and arrays of objects', () => {
    const a = { z: 1, a: { y: [{ b: 2, a: 1 }, { d: null, c: 'x' }], x: true }, m: 'é' };
    const b = { m: 'é', a: { x: true, y: [{ a: 1, b: 2 }, { c: 'x', d: null }] }, z: 1 };
    expect(canonicalizeJson(a)).toBe(canonicalizeJson(b));
    expect(canonicalizeJson(a)).toBe('{"a":{"x":true,"y":[{"a":1,"b":2},{"c":"x","d":null}]},"m":"é","z":1}');
  });

  it('sorts keys by UTF-16 code units', () => {
    expect(canonicalizeJson({ b: 1, B: 2, a: 3, _: 4, 'é': 5 })).toBe('{"B":2,"_":4,"a":3,"b":1,"é":5}');
  });

  it('preserves array order', () => {
    expect(canonicalizeJson([3, 1, 2])).toBe('[3,1,2]');
    expect(canonicalizeJson([3, 1, 2])).not.toBe(canonicalizeJson([1, 2, 3]));
  });

  it('omits undefined object properties', () => {
    expect(canonicalizeJson({ a: 1, b: undefined })).toBe('{"a":1}');
  });

  it.each([
    ['undefined in array', [1, undefined]],
    ['array hole', [1, , 3]], // eslint-disable-line no-sparse-arrays
    ['NaN', { a: Number.NaN }],
    ['Infinity', { a: Number.POSITIVE_INFINITY }],
    ['bigint', { a: BigInt(1) }],
    ['function', { a: () => 1 }],
    ['symbol', { a: Symbol('s') }],
    ['Date', { a: new Date(0) }],
    ['Map', { a: new Map() }],
    ['class instance', { a: new (class Foo {})() }],
    ['top-level undefined', undefined]
  ])('rejects %s', (_label, value) => {
    try {
      canonicalizeJson(value);
      expect.unreachable();
    } catch (err) {
      expect((err as DomainError).code).toBe('CANONICAL_JSON_UNSUPPORTED_VALUE');
    }
  });

  it('rejects circular references', () => {
    const o: Record<string, unknown> = { a: 1 };
    o.self = o;
    expect(() => canonicalizeJson(o)).toThrow(DomainError);
  });

  it('allows shared non-circular references and null-prototype objects', () => {
    const shared = { k: 1 };
    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, { b: 2, a: 1 });
    expect(canonicalizeJson({ x: shared, y: shared, n: nullProto })).toBe('{"n":{"a":1,"b":2},"x":{"k":1},"y":{"k":1}}');
  });

  it('hashes a fixed small object to a known answer', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    const canonical = canonicalizeJson({ b: 'c', a: 1 });
    expect(canonical).toBe('{"a":1,"b":"c"}');
    expect(sha256Hex(canonical)).toBe(sha256Hex('{"a":1,"b":"c"}'));
  });
});

describe('receipt payload', () => {
  it('carries algorithm descriptors and sorted sections', () => {
    const b = makeBundle();
    const payload = buildReceiptPayload(b, meta(b), HASH_KEY);
    expect(payload).toMatchObject({
      schemaVersion: 1,
      hashAlgorithm: 'SHA-256',
      quoteDigestAlgorithm: 'HMAC-SHA-256',
      canonicalization: 'prr-canonical-json-v1',
      issueKey: 'PRR-7',
      rejectedRedactionsCount: 1
    });
    expect(payload.records.map((r) => r.recordId)).toEqual(['rec-aaaaaaaaaaaaaaaa', 'rec-bbbbbbbbbbbbbbbb']);
    expect(payload.upheldRedactions.map((r) => r.id)).toEqual(['red-0001', 'red-0002']);
    expect(payload.conflictAcknowledgments).toEqual([
      {
        conflictId: 'conf-0000000000000002',
        type: 'WAIVER_WARNING',
        acknowledgedBy: 'acct-officer',
        acknowledgedAt: '2025-03-06T00:00:00Z',
        acknowledgmentNote: 'Prior release covered a different contract'
      }
    ]);
  });

  it('uses keyed quote hashes and never contains the raw quote', () => {
    const b = makeBundle();
    const payload = buildReceiptPayload(b, meta(b), HASH_KEY);
    const ssnEntry = payload.upheldRedactions.find((r) => r.id === 'red-0001')!;
    expect(ssnEntry.quoteHash).toBe(hmacSha256Hex(HASH_KEY, SSN));
    expect(ssnEntry.quoteHash).not.toBe(sha256Hex(SSN));
    const json = JSON.stringify(payload);
    expect(json).not.toContain(SSN);
    expect(json).not.toContain('$48.10');
    expect('exactQuote' in ssnEntry).toBe(false);
  });

  it('is independent of input ordering', () => {
    const b = makeBundle();
    const reordered: CaseBundle = {
      ...b,
      records: [...b.records].reverse(),
      redactions: [...b.redactions].reverse(),
      conflicts: [...b.conflicts].reverse()
    };
    expect(sealReceipt(reordered, meta(b), 'x', HASH_KEY).sha256).toBe(sealReceipt(b, meta(b), 'x', HASH_KEY).sha256);
  });
});

describe('sealing and verification', () => {
  it('seals a receipt whose sha256 is the digest of its canonical JSON', () => {
    const s = sealed();
    const r = s.receipt!;
    expect(r.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(r.sha256).toBe(sha256Hex(r.canonicalJson));
    expect(r.canonicalJson).toBe(canonicalizeJson(r.payload));
    expect(r.issueKey).toBe('PRR-7');
  });

  it('verifies an untouched bundle', () => {
    expect(verifyReceipt(sealed(), HASH_KEY)).toEqual({
      valid: true,
      storedPayloadIntact: true,
      stateMatchesReceipt: true,
      expectedSha256: sealed().receipt!.sha256,
      actualSha256: sealed().receipt!.sha256
    });
  });

  it('returns all false without a receipt', () => {
    expect(verifyReceipt(makeBundle(), HASH_KEY)).toEqual({
      valid: false,
      storedPayloadIntact: false,
      stateMatchesReceipt: false,
      expectedSha256: null,
      actualSha256: null
    });
  });

  it('a different hash key flips stateMatchesReceipt only', () => {
    const v = verifyReceipt(sealed(), OTHER_KEY);
    expect(v.storedPayloadIntact).toBe(true);
    expect(v.stateMatchesReceipt).toBe(false);
    expect(v.valid).toBe(false);
  });

  it('detects a mutated paragraph text (outside a redaction)', () => {
    const s = sealed();
    s.records[0]!.paragraphs[0]!.text = 'Public summary paragraph (edited).';
    const v = verifyReceipt(s, HASH_KEY);
    expect(v).toMatchObject({ valid: false, storedPayloadIntact: true, stateMatchesReceipt: false });
  });

  it('detects a mutated paragraph text inside a redacted span', () => {
    const s = sealed();
    const rec = s.records.find((r) => r.recordId === 'rec-bbbbbbbbbbbbbbbb')!;
    rec.paragraphs[0]!.text = rec.paragraphs[0]!.text.replace(SSN, '412-55-8193');
    expect(verifyReceipt(s, HASH_KEY)).toMatchObject({ valid: false, storedPayloadIntact: true, stateMatchesReceipt: false });
  });

  it('detects a changed humanDecision', () => {
    const s = sealed();
    s.redactions = s.redactions.map((r) => (r.id === 'red-0001' ? { ...r, humanDecision: 'REJECTED' } : r));
    expect(verifyReceipt(s, HASH_KEY)).toMatchObject({ valid: false, storedPayloadIntact: true, stateMatchesReceipt: false });
  });

  it('detects a changed exemption code', () => {
    const s = sealed();
    s.redactions = s.redactions.map((r) => (r.id === 'red-0002' ? { ...r, exemptionCode: 'b(6)' } : r));
    expect(verifyReceipt(s, HASH_KEY)).toMatchObject({ valid: false, storedPayloadIntact: true, stateMatchesReceipt: false });
  });

  it('detects a tampered stored payload', () => {
    const s = sealed();
    s.receipt = { ...s.receipt!, payload: { ...s.receipt!.payload, rejectedRedactionsCount: 0 } };
    expect(verifyReceipt(s, HASH_KEY)).toMatchObject({ valid: false, storedPayloadIntact: false, stateMatchesReceipt: true });
  });

  it('detects a tampered stored canonical JSON or digest', () => {
    const s = sealed();
    s.receipt = { ...s.receipt!, canonicalJson: s.receipt!.canonicalJson + ' ' };
    expect(verifyReceipt(s, HASH_KEY)).toMatchObject({ valid: false, storedPayloadIntact: false });
    const t = sealed();
    t.receipt = { ...t.receipt!, sha256: '0'.repeat(64) };
    expect(verifyReceipt(t, HASH_KEY)).toMatchObject({ valid: false, storedPayloadIntact: false, stateMatchesReceipt: false });
  });

  it('rejects an invalid hash key', () => {
    expect(() => verifyReceipt(sealed(), 'bad')).toThrow(DomainError);
    expect(() => buildReceiptPayload(makeBundle(), meta(makeBundle()), 'AB'.repeat(32))).toThrow(DomainError);
  });
});
