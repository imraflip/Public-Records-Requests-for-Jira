import { beforeEach, describe, expect, it, vi } from 'vitest';

// ---------------------------------------------------------------------------
// In-memory @forge/kvs fake
// ---------------------------------------------------------------------------

const fake = vi.hoisted(() => {
  type Item = { key: string };
  const store = new Map<string, unknown>();
  const secrets = new Map<string, unknown>();
  const calls = { set: [] as string[], delete: [] as string[], getMany: 0, batchGet: 0, batchSet: 0, batchSetSizes: [] as number[], batchDelete: 0, setSecret: 0, transact: 0 };
  const faults = {
    batchFailKeys: new Set<string>(),
    missingAsNotFound: false,
    missingCode: 'KEY_NOT_FOUND' as 'KEY_NOT_FOUND' | 'NOT_FOUND',
    transactFail: false,
    concurrentSecretWinner: null as string | null
  };
  const clone = <T>(v: T): T => (v === undefined ? v : (JSON.parse(JSON.stringify(v)) as T));
  const hasPrefix = (key: string, prefix: string): boolean => key.slice(0, prefix.length) === prefix;

  const validateBatch = (items: Item[]): void => {
    if (items.length === 0) throw new Error('BATCH_EMPTY');
    if (items.length > 25) throw new Error('BATCH_TOO_LARGE');
    if (new Set(items.map((i) => i.key)).size !== items.length) throw new Error('BATCH_DUPLICATE_KEYS');
  };
  const failure = (key: string) => ({ key, error: { code: 'INTERNAL_ERROR', message: 'injected' } });

  const query = () => {
    const state: { prefix: string | null; limit: number; cursor: string | null } = { prefix: null, limit: 10, cursor: null };
    const builder = {
      where(property: string, clause: { condition: string; values: [string] }) {
        if (property !== 'key' || clause.condition !== 'BEGINS_WITH') throw new Error('QUERY_WHERE_INVALID');
        state.prefix = clause.values[0];
        return builder;
      },
      limit(n: number) {
        if (n > 100) throw new Error('LIST_QUERY_LIMIT_EXCEEDED');
        state.limit = n;
        return builder;
      },
      cursor(c: string) {
        state.cursor = c;
        return builder;
      },
      async getMany() {
        calls.getMany += 1;
        const keys = [...store.keys()]
          .filter((k) => state.prefix === null || hasPrefix(k, state.prefix))
          .sort()
          .filter((k) => state.cursor === null || k > state.cursor);
        const page = keys.slice(0, state.limit);
        const results = page.map((key) => ({ key, value: clone(store.get(key)) }));
        const last = page[page.length - 1];
        return keys.length > page.length && last !== undefined ? { results, nextCursor: last } : { results };
      }
    };
    return builder;
  };

  const kvs = {
    async get(key: string) {
      return clone(store.get(key));
    },
    async set(key: string, value: unknown, options?: { keyPolicy?: string }) {
      calls.set.push(key);
      if (options?.keyPolicy === 'FAIL_IF_EXISTS' && store.has(key)) throw new Error('vendor collision');
      store.set(key, clone(value));
    },
    async delete(key: string) {
      calls.delete.push(key);
      store.delete(key);
    },
    query,
    async batchGet(items: Item[]) {
      calls.batchGet += 1;
      validateBatch(items);
      const successfulKeys: Array<{ key: string; value: unknown }> = [];
      const failedKeys: Array<ReturnType<typeof failure>> = [];
      for (const { key } of items) {
        if (faults.batchFailKeys.has(key)) failedKeys.push(failure(key));
        else if (store.has(key)) successfulKeys.push({ key, value: clone(store.get(key)) });
        else if (faults.missingAsNotFound) failedKeys.push({ key, error: { code: faults.missingCode, message: 'missing' } });
      }
      return { successfulKeys, failedKeys };
    },
    async batchSet(items: Array<{ key: string; value: unknown }>) {
      calls.batchSet += 1;
      validateBatch(items);
      const totalBytes = Buffer.byteLength(JSON.stringify(items), 'utf8');
      if (totalBytes > 4 * 1024 * 1024) throw new Error('BATCH_PAYLOAD_TOO_LARGE');
      calls.batchSetSizes.push(totalBytes);
      const successfulKeys: Item[] = [];
      const failedKeys: Array<ReturnType<typeof failure>> = [];
      for (const { key, value } of items) {
        if (faults.batchFailKeys.has(key)) failedKeys.push(failure(key));
        else {
          store.set(key, clone(value));
          successfulKeys.push({ key });
        }
      }
      return { successfulKeys, failedKeys };
    },
    async batchDelete(items: Item[]) {
      calls.batchDelete += 1;
      validateBatch(items);
      const successfulKeys: Item[] = [];
      const failedKeys: Array<ReturnType<typeof failure>> = [];
      for (const { key } of items) {
        if (faults.batchFailKeys.has(key)) failedKeys.push(failure(key));
        else if (!store.has(key) && faults.missingAsNotFound) failedKeys.push({ key, error: { code: faults.missingCode, message: 'missing' } });
        else {
          store.delete(key);
          successfulKeys.push({ key });
        }
      }
      return { successfulKeys, failedKeys };
    },
    async getSecret(key: string) {
      return clone(secrets.get(key));
    },
    async setSecret(key: string, value: unknown, options?: { keyPolicy?: string }) {
      calls.setSecret += 1;
      if (faults.concurrentSecretWinner !== null) {
        secrets.set(key, faults.concurrentSecretWinner);
        faults.concurrentSecretWinner = null;
      }
      if (options?.keyPolicy === 'FAIL_IF_EXISTS' && secrets.has(key)) throw new Error('vendor collision');
      secrets.set(key, clone(value));
    },
    transact() {
      calls.transact += 1;
      const ops: Array<{ kind: 'set' | 'delete'; key: string; value?: unknown }> = [];
      const builder = {
        set(key: string, value: unknown) {
          ops.push({ kind: 'set', key, value });
          return builder;
        },
        delete(key: string) {
          ops.push({ kind: 'delete', key });
          return builder;
        },
        async execute() {
          if (ops.length === 0 || ops.length > 25) throw new Error('TRANSACTION_SIZE');
          if (new Set(ops.map((o) => o.key)).size !== ops.length) throw new Error('TRANSACTION_DUPLICATE_KEYS');
          if (faults.transactFail) throw new Error('TRANSACTION_ABORTED');
          for (const op of ops) {
            if (op.kind === 'set') store.set(op.key, clone(op.value));
            else store.delete(op.key);
          }
        }
      };
      return builder;
    }
  };

  const reset = (): void => {
    store.clear();
    secrets.clear();
    calls.set = [];
    calls.delete = [];
    calls.getMany = 0;
    calls.batchGet = 0;
    calls.batchSet = 0;
    calls.batchSetSizes = [];
    calls.batchDelete = 0;
    calls.setSecret = 0;
    calls.transact = 0;
    faults.batchFailKeys.clear();
    faults.missingAsNotFound = false;
    faults.missingCode = 'KEY_NOT_FOUND';
    faults.transactFail = false;
    faults.concurrentSecretWinner = null;
  };

  const WhereConditions = { beginsWith: (value: string) => ({ condition: 'BEGINS_WITH', values: [value] }) };
  return { store, secrets, calls, faults, kvs, WhereConditions, reset };
});

vi.mock('@forge/kvs', () => ({ kvs: fake.kvs, WhereConditions: fake.WhereConditions, default: fake.kvs }));

import { normalizeRecord } from '../../src/domain/normalizer';
import { scanRecord } from '../../src/domain/piiRadar';
import { DomainError, type PrecedentEntry, type PrrCase, type RedactionItem, type ReleaseReceipt, type ResponsiveRecord } from '../../src/domain/types';
import {
  KVS_BATCH_MAX_BYTES,
  KVS_MAX_VALUE_BYTES,
  appendPrecedents,
  assertValidKey,
  assertValueSize,
  batchDeleteAll,
  batchGetAll,
  batchSetAll,
  commitSeal,
  deleteCaseCascade,
  deleteDemoIndex,
  getCase,
  getConflicts,
  getDemoIndex,
  getFindings,
  getOrCreateHashKey,
  getPrecedentsByFingerprints,
  getReceipt,
  getRecord,
  getRedactions,
  listAllPrecedents,
  listCases,
  listRecords,
  loadCaseBundle,
  prrKeys,
  putCase,
  putConflicts,
  putDemoIndex,
  putFindings,
  putReceiptOnce,
  putRecordOnce,
  putRedactions,
  queryAllByPrefix,
  removePrecedentsForCase
} from '../../src/storage/kvsRepository';

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

async function codeOf(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
  } catch (err) {
    return err instanceof DomainError ? err.code : `NON_DOMAIN:${(err as Error).message}`;
  }
  return undefined;
}

function makeCase(issueKey: string, overrides: Partial<PrrCase> = {}): PrrCase {
  return {
    issueKey,
    requestTitle: `Request ${issueKey}`,
    status: 'REVIEWING',
    revision: 0,
    timeZone: 'UTC',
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
    demoSeedId: null,
    ...overrides
  };
}

function makeRecord(
  issueKey: string,
  recordId: string,
  text = 'SSN 412-55-8192 on file.\n\nPublic paragraph.',
  importedAt = '2025-03-03T00:00:00Z'
): ResponsiveRecord {
  const res = normalizeRecord({
    recordId,
    issueKey,
    rawText: text,
    title: 'Memo',
    sourceType: 'STRUCTURED_PASTE',
    sourceRef: recordId,
    importedAt,
    importedBy: 'acct'
  });
  if (!res.ok) throw new Error('normalize failed');
  return res.record;
}

function makeRedaction(record: ResponsiveRecord, id: string): RedactionItem {
  return {
    id,
    issueKey: record.issueKey,
    recordId: record.recordId,
    paragraphId: 'P-01',
    exactQuote: '412-55-8192',
    startOffset: 4,
    endOffset: 15,
    exemptionCode: 'b(6)',
    rationale: 'Personal identifier of employee',
    source: 'PII_RADAR',
    humanDecision: 'PENDING',
    proposedBy: 'acct',
    proposedAt: '2025-03-04T00:00:00Z'
  };
}

function makeReceipt(issueKey: string, sha = 'a'.repeat(64)): ReleaseReceipt {
  return {
    issueKey,
    sha256: sha,
    canonicalJson: '{}',
    payload: {} as ReleaseReceipt['payload'],
    sealedAt: '2025-03-20T00:00:00Z'
  };
}

function precedent(caseKey: string, fp: string, suffix: string): PrecedentEntry {
  return {
    id: `prec-${caseKey.toLowerCase()}-${suffix}`,
    fingerprint: fp,
    disposition: 'RELEASED_UNREDACTED',
    caseKey,
    releasedAt: '2025-02-01T00:00:00Z',
    wordCount: 3,
    normalizedText: 'some released text'
  };
}

beforeEach(() => {
  fake.reset();
});

// ---------------------------------------------------------------------------
// Keys & guards
// ---------------------------------------------------------------------------

describe('key builders', () => {
  it('build the documented key shapes', () => {
    expect(prrKeys.case('PRR-1')).toBe('prr:case:PRR-1');
    expect(prrKeys.record('PRR-1', 'rec-0123456789abcdef')).toBe('prr:record:PRR-1:rec-0123456789abcdef');
    expect(prrKeys.findings('PRR-1', 'rec-1')).toBe('prr:findings:PRR-1:rec-1');
    expect(prrKeys.redactions('PRR-1', 'rec-1')).toBe('prr:redactions:PRR-1:rec-1');
    expect(prrKeys.conflicts('PRR-1')).toBe('prr:conflicts:PRR-1');
    expect(prrKeys.precedent('0123456789abcdef0123456789abcdef')).toBe('prr:precedent:0123456789abcdef0123456789abcdef');
    expect(prrKeys.receipt('PRR-1')).toBe('prr:receipt:PRR-1');
    expect(prrKeys.demoIndex()).toBe('prr:demo:index');
    expect(prrKeys.hashKeySecret()).toBe('prr:secret:hash-key');
    expect(prrKeys.casePrefix()).toBe('prr:case:');
    expect(prrKeys.recordPrefix('PRR-1')).toBe('prr:record:PRR-1:');
    expect(prrKeys.findingsPrefix('PRR-1')).toBe('prr:findings:PRR-1:');
    expect(prrKeys.redactionsPrefix('PRR-1')).toBe('prr:redactions:PRR-1:');
    expect(prrKeys.precedentPrefix()).toBe('prr:precedent:');
    expect(Object.isFrozen(prrKeys)).toBe(true);
  });

  it('isolates PRR-1 from PRR-12 with trailing-colon prefixes', async () => {
    await putRecordOnce(makeRecord('PRR-1', 'rec-1'));
    await putRecordOnce(makeRecord('PRR-12', 'rec-2'));
    await putRecordOnce(makeRecord('PRR-12', 'rec-3'));
    expect((await listRecords('PRR-1')).map((r) => r.recordId)).toEqual(['rec-1']);
    expect((await listRecords('PRR-12')).map((r) => r.recordId)).toEqual(['rec-2', 'rec-3']);
  });

  it('rejects invalid keys before any I/O', async () => {
    expect(() => prrKeys.case('prr-1')).toThrow(DomainError);
    expect(() => prrKeys.case('PRR-1:x')).toThrow(DomainError);
    expect(() => prrKeys.case('P-1')).toThrow(DomainError);
    expect(() => prrKeys.record('PRR-1', 'REC_UPPER')).toThrow(DomainError);
    expect(() => prrKeys.record('PRR-1', 'rec/1')).toThrow(DomainError);
    expect(() => prrKeys.precedent('XYZ')).toThrow(DomainError);
    for (const bad of ['', '   ', 'a/b', 'é', 'x'.repeat(501), 'k?'] as const) {
      expect(() => assertValidKey(bad)).toThrow(DomainError);
    }
    expect(() => assertValidKey('prr:case:PRR-1 #tag.v_1')).not.toThrow();
    expect(await codeOf(getCase('bad key'))).toBe('INVALID_KVS_KEY');
    expect(fake.calls.set).toEqual([]);
  });

  it('rejects values over 240 KiB before set is called', async () => {
    const huge = makeCase('PRR-1', { requestTitle: 'x'.repeat(KVS_MAX_VALUE_BYTES) });
    expect(await codeOf(putCase(huge, null))).toBe('KVS_VALUE_TOO_LARGE');
    expect(await codeOf(putDemoIndex({ seededAt: 'x'.repeat(KVS_MAX_VALUE_BYTES), entries: [] }))).toBe('KVS_VALUE_TOO_LARGE');
    expect(fake.calls.set).toEqual([]);
    expect(fake.store.size).toBe(0);
    expect(() => assertValueSize(null)).toThrow(DomainError);
    const fits = 'x'.repeat(KVS_MAX_VALUE_BYTES - 2); // JSON quotes add 2 bytes
    expect(assertValueSize(fits)).toBe(KVS_MAX_VALUE_BYTES);
    expect(() => assertValueSize(fits + 'x')).toThrow(DomainError);
  });
});

// ---------------------------------------------------------------------------
// Pagination & batches
// ---------------------------------------------------------------------------

describe('pagination', () => {
  async function seedCases(n: number): Promise<void> {
    for (let i = 1; i <= n; i += 1) fake.store.set(`prr:case:PRR-${i}`, makeCase(`PRR-${i}`, { revision: 1 }));
    fake.store.set('prr:caseless:noise', { x: 1 });
    fake.store.set('prr:record:PRR-1:rec-1', { x: 1 });
  }

  it('returns all 250 seeded cases across 3 pages', async () => {
    await seedCases(250);
    const cases = await listCases();
    expect(cases).toHaveLength(250);
    expect(new Set(cases.map((c) => c.issueKey)).size).toBe(250);
    expect(fake.calls.getMany).toBe(3);
  });

  it('throws when the page safety bound is exceeded instead of truncating', async () => {
    await seedCases(250);
    expect(await codeOf(listCases({ maxPages: 2 }))).toBe('KVS_PAGINATION_LIMIT_EXCEEDED');
    expect(await codeOf(queryAllByPrefix('prr:case:', { maxPages: 3 }))).toBeUndefined();
  });

  it('stops on the last page when the count is an exact multiple of the page size', async () => {
    await seedCases(200);
    expect(await listCases({ maxPages: 2 })).toHaveLength(200);
  });
});

describe('batch helpers', () => {
  const keys = Array.from({ length: 60 }, (_, i) => `prr:test:${String(i).padStart(3, '0')}`);

  it('chunk at 25 (60 keys → 3 calls) for set, get and delete', async () => {
    await batchSetAll(keys.map((key, i) => ({ key, value: { i } })));
    expect(fake.calls.batchSet).toBe(3);
    const got = await batchGetAll<{ i: number }>([...keys, keys[0]!]);
    expect(fake.calls.batchGet).toBe(3);
    expect(got.size).toBe(60);
    expect(got.get(keys[59]!)).toEqual({ i: 59 });
    await batchDeleteAll(keys);
    expect(fake.calls.batchDelete).toBe(3);
    expect(fake.store.size).toBe(0);
  });

  it('skips empty batches', async () => {
    await batchSetAll([]);
    await batchDeleteAll([]);
    expect((await batchGetAll([])).size).toBe(0);
    expect(fake.calls.batchSet + fake.calls.batchGet + fake.calls.batchDelete).toBe(0);
  });

  it('throws KVS_BATCH_PARTIAL_FAILURE listing failed keys', async () => {
    fake.faults.batchFailKeys.add(keys[30]!);
    try {
      await batchSetAll(keys.map((key) => ({ key, value: 1 })));
      expect.unreachable();
    } catch (err) {
      expect((err as DomainError).code).toBe('KVS_BATCH_PARTIAL_FAILURE');
      expect((err as DomainError).details?.failedKeys).toEqual([{ key: keys[30], code: 'INTERNAL_ERROR' }]);
    }
    expect(await codeOf(batchGetAll(keys))).toBe('KVS_BATCH_PARTIAL_FAILURE');
    expect(await codeOf(batchDeleteAll(keys))).toBe('KVS_BATCH_PARTIAL_FAILURE');
  });

  it.each(['KEY_NOT_FOUND', 'NOT_FOUND'] as const)('treats %s batch failures as absent keys', async (code) => {
    fake.faults.missingAsNotFound = true;
    fake.faults.missingCode = code;
    await batchSetAll([{ key: keys[0]!, value: 1 }]);
    const got = await batchGetAll([keys[0]!, keys[1]!]);
    expect([...got.keys()]).toEqual([keys[0]]);
  });

  it.each(['KEY_NOT_FOUND', 'NOT_FOUND'] as const)('treats %s delete failures as already deleted, but still rejects real failures', async (code) => {
    fake.faults.missingAsNotFound = true;
    fake.faults.missingCode = code;
    await batchSetAll([{ key: keys[0]!, value: 1 }]);
    await batchDeleteAll([keys[0]!, keys[1]!, keys[2]!]);
    expect(fake.store.has(keys[0]!)).toBe(false);
    fake.faults.batchFailKeys.add(keys[4]!);
    try {
      await batchDeleteAll([keys[3]!, keys[4]!]);
      expect.unreachable();
    } catch (err) {
      expect((err as DomainError).code).toBe('KVS_BATCH_PARTIAL_FAILURE');
      expect((err as DomainError).details?.failedKeys).toEqual([{ key: keys[4], code: 'INTERNAL_ERROR' }]);
    }
  });
});

// ---------------------------------------------------------------------------
// Write-once records & receipts
// ---------------------------------------------------------------------------

describe('write-once records and receipts', () => {
  it('putRecordOnce rejects a second write and keeps the original', async () => {
    const original = makeRecord('PRR-1', 'rec-1', 'Original text');
    await putRecordOnce(original);
    expect(await codeOf(putRecordOnce(makeRecord('PRR-1', 'rec-1', 'Replacement text')))).toBe('KVS_KEY_ALREADY_EXISTS');
    expect((await getRecord('PRR-1', 'rec-1'))?.paragraphs[0]?.text).toBe('Original text');
  });

  it('putReceiptOnce rejects a second write and keeps the original', async () => {
    await putReceiptOnce(makeReceipt('PRR-1', 'a'.repeat(64)));
    expect(await codeOf(putReceiptOnce(makeReceipt('PRR-1', 'b'.repeat(64))))).toBe('KVS_KEY_ALREADY_EXISTS');
    expect((await getReceipt('PRR-1'))?.sha256).toBe('a'.repeat(64));
  });

  it('propagates non-collision errors', async () => {
    const spy = vi.spyOn(fake.kvs, 'set').mockRejectedValueOnce(new Error('network down'));
    expect(await codeOf(putRecordOnce(makeRecord('PRR-1', 'rec-1')))).toBe('NON_DOMAIN:network down');
    spy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// Installation hash key
// ---------------------------------------------------------------------------

describe('getOrCreateHashKey', () => {
  it('creates once and returns the same key later', async () => {
    const first = await getOrCreateHashKey();
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(await getOrCreateHashKey()).toBe(first);
    expect(fake.calls.setSecret).toBe(1);
  });

  it('converges on the winner under a concurrent first write', async () => {
    const winner = 'c'.repeat(64);
    fake.faults.concurrentSecretWinner = winner;
    expect(await getOrCreateHashKey()).toBe(winner);
    expect(await getOrCreateHashKey()).toBe(winner);
  });

  it('stores the key only in the Secret Store', async () => {
    const key = await getOrCreateHashKey();
    expect(fake.calls.set).toEqual([]);
    expect([...fake.store.values()].map((v) => JSON.stringify(v)).join('')).not.toContain(key);
    expect(fake.secrets.get('prr:secret:hash-key')).toBe(key);
  });

  it('rejects a corrupted stored key', async () => {
    fake.secrets.set('prr:secret:hash-key', 'not-hex');
    expect(await codeOf(getOrCreateHashKey())).toBe('INVALID_HASH_KEY');
  });
});

// ---------------------------------------------------------------------------
// Revision checks
// ---------------------------------------------------------------------------

describe('revision-checked writes', () => {
  it('creates a case at revision 1 and increments on a correct revision', async () => {
    const created = await putCase(makeCase('PRR-1'), null);
    expect(created.revision).toBe(1);
    const updated = await putCase({ ...created, status: 'ON_HOLD' }, 1);
    expect(updated.revision).toBe(2);
    expect((await getCase('PRR-1'))?.status).toBe('ON_HOLD');
  });

  it('rejects a stale case revision and leaves the stored value unchanged', async () => {
    const created = await putCase(makeCase('PRR-1'), null);
    await putCase({ ...created, status: 'ON_HOLD' }, 1);
    expect(await codeOf(putCase({ ...created, status: 'READY_FOR_RELEASE' }, 1))).toBe('KVS_REVISION_CONFLICT');
    expect(await getCase('PRR-1')).toMatchObject({ status: 'ON_HOLD', revision: 2 });
    expect(await codeOf(putCase(makeCase('PRR-404'), 1))).toBe('KVS_REVISION_CONFLICT');
  });

  it('rejects create-expected-absent on an existing case', async () => {
    await putCase(makeCase('PRR-1'), null);
    expect(await codeOf(putCase(makeCase('PRR-1', { requestTitle: 'Other' }), null))).toBe('KVS_KEY_ALREADY_EXISTS');
    expect((await getCase('PRR-1'))?.requestTitle).toBe('Request PRR-1');
  });

  it('versions findings, redactions and conflicts lists', async () => {
    const rec = makeRecord('PRR-1', 'rec-1');
    expect(await getFindings('PRR-1', 'rec-1')).toEqual({ revision: 0, items: [] });
    const findings = scanRecord(rec);
    const v1 = await putFindings('PRR-1', 'rec-1', findings, 0);
    expect(v1.revision).toBe(1);
    expect(await codeOf(putFindings('PRR-1', 'rec-1', [], 0))).toBe('KVS_REVISION_CONFLICT');
    expect(await codeOf(putFindings('PRR-1', 'rec-1', [], 5))).toBe('KVS_REVISION_CONFLICT');
    expect((await getFindings('PRR-1', 'rec-1')).items).toHaveLength(findings.length);
    const v2 = await putFindings('PRR-1', 'rec-1', [], 1);
    expect(v2).toEqual({ revision: 2, items: [] });

    await putRedactions('PRR-1', 'rec-1', [makeRedaction(rec, 'red-1')], 0);
    expect((await getRedactions('PRR-1', 'rec-1')).revision).toBe(1);
    await putConflicts('PRR-1', [], 0);
    expect(await codeOf(putConflicts('PRR-1', [], 0))).toBe('KVS_REVISION_CONFLICT');
    expect((await getConflicts('PRR-1')).revision).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Atomic seal
// ---------------------------------------------------------------------------

describe('commitSeal', () => {
  it('writes the case and the receipt together', async () => {
    const created = await putCase(makeCase('PRR-1'), null);
    const sealed = await commitSeal({ caseRecord: { ...created, status: 'RELEASED' }, expectedCaseRevision: 1, receipt: makeReceipt('PRR-1') });
    expect(sealed.revision).toBe(2);
    expect(await getCase('PRR-1')).toMatchObject({ status: 'RELEASED', revision: 2 });
    expect(await getReceipt('PRR-1')).not.toBeNull();
    expect(fake.calls.transact).toBe(1);
  });

  it('refuses when a receipt already exists', async () => {
    const created = await putCase(makeCase('PRR-1'), null);
    await putReceiptOnce(makeReceipt('PRR-1'));
    expect(await codeOf(commitSeal({ caseRecord: { ...created, status: 'RELEASED' }, expectedCaseRevision: 1, receipt: makeReceipt('PRR-1', 'b'.repeat(64)) }))).toBe(
      'KVS_KEY_ALREADY_EXISTS'
    );
    expect((await getCase('PRR-1'))?.status).toBe('REVIEWING');
  });

  it('refuses a stale case revision', async () => {
    const created = await putCase(makeCase('PRR-1'), null);
    await putCase(created, 1);
    expect(await codeOf(commitSeal({ caseRecord: { ...created, status: 'RELEASED' }, expectedCaseRevision: 1, receipt: makeReceipt('PRR-1') }))).toBe(
      'KVS_REVISION_CONFLICT'
    );
    expect(await getReceipt('PRR-1')).toBeNull();
  });

  it('leaves neither key written when the transaction fails', async () => {
    const created = await putCase(makeCase('PRR-1'), null);
    fake.faults.transactFail = true;
    expect(await codeOf(commitSeal({ caseRecord: { ...created, status: 'RELEASED' }, expectedCaseRevision: 1, receipt: makeReceipt('PRR-1') }))).toBe(
      'NON_DOMAIN:TRANSACTION_ABORTED'
    );
    expect(await getCase('PRR-1')).toMatchObject({ status: 'REVIEWING', revision: 1 });
    expect(await getReceipt('PRR-1')).toBeNull();
  });

  it('rejects a receipt for another case and oversized values before any I/O', async () => {
    const created = await putCase(makeCase('PRR-1'), null);
    expect(await codeOf(commitSeal({ caseRecord: created, expectedCaseRevision: 1, receipt: makeReceipt('PRR-2') }))).toBe('INVALID_ARGUMENT');
    const big = { ...makeReceipt('PRR-1'), canonicalJson: 'x'.repeat(KVS_MAX_VALUE_BYTES) };
    expect(await codeOf(commitSeal({ caseRecord: created, expectedCaseRevision: 1, receipt: big }))).toBe('KVS_VALUE_TOO_LARGE');
    expect(fake.calls.transact).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Aggregates
// ---------------------------------------------------------------------------

async function seedFullCase(issueKey: string, recordIds: string[]): Promise<void> {
  const records = recordIds.map((id) => makeRecord(issueKey, id));
  const created = await putCase(
    makeCase(issueKey, {
      records: records.map((r) => ({ recordId: r.recordId, title: r.title, sourceType: r.sourceType, sourceHash: r.sourceHash, paragraphCount: r.paragraphs.length }))
    }),
    null
  );
  for (const r of records) {
    await putRecordOnce(r);
    await putFindings(issueKey, r.recordId, scanRecord(r), 0);
    await putRedactions(issueKey, r.recordId, [makeRedaction(r, `red-${r.recordId}`)], 0);
  }
  await putConflicts(issueKey, [], 0);
  await putCase(created, 1);
}

describe('loadCaseBundle', () => {
  it('assembles a full bundle with revisions', async () => {
    await seedFullCase('PRR-1', ['rec-b', 'rec-a']);
    await seedFullCase('PRR-12', ['rec-c']);
    await putReceiptOnce(makeReceipt('PRR-1'));
    const loaded = await loadCaseBundle('PRR-1');
    expect(loaded).not.toBeNull();
    const { bundle, revisions } = loaded!;
    expect(bundle.case.issueKey).toBe('PRR-1');
    expect(bundle.records.map((r) => r.recordId)).toEqual(['rec-a', 'rec-b']);
    expect(bundle.findings.length).toBeGreaterThan(0);
    expect(bundle.findings.every((f) => f.recordId !== 'rec-c')).toBe(true);
    expect(bundle.redactions.map((r) => r.id).sort()).toEqual(['red-rec-a', 'red-rec-b']);
    expect(bundle.receipt?.issueKey).toBe('PRR-1');
    expect(revisions).toEqual({ case: 2, findings: { 'rec-a': 1, 'rec-b': 1 }, redactions: { 'rec-a': 1, 'rec-b': 1 }, conflicts: 1 });
  });

  it('returns null for unknown cases', async () => {
    expect(await loadCaseBundle('PRR-999')).toBeNull();
  });

  it('orders records by ingestion time (importedAt) with recordId as tie-break', async () => {
    const firstIngested = makeRecord('PRR-2', 'rec-zzzz', 'First memo.', '2025-03-01T09:00:00Z');
    const secondIngested = makeRecord('PRR-2', 'rec-aaaa', 'Second memo.', '2025-03-02T09:00:00Z');
    const tieB = makeRecord('PRR-2', 'rec-mmmm', 'Tie B.', '2025-03-02T09:00:00Z');
    await putCase(
      makeCase('PRR-2', {
        records: [firstIngested, secondIngested, tieB].map((r) => ({
          recordId: r.recordId,
          title: r.title,
          sourceType: r.sourceType,
          sourceHash: r.sourceHash,
          paragraphCount: r.paragraphs.length
        }))
      }),
      null
    );
    await putRecordOnce(firstIngested);
    await putRecordOnce(secondIngested);
    await putRecordOnce(tieB);
    const loaded = await loadCaseBundle('PRR-2');
    expect(loaded?.bundle.records.map((r) => r.recordId)).toEqual(['rec-zzzz', 'rec-aaaa', 'rec-mmmm']);
  });

  it('includes records summarized on the case that the prefix scan has not surfaced yet', async () => {
    await seedFullCase('PRR-1', ['rec-a']);
    const spy = vi.spyOn(fake.kvs, 'query').mockImplementation(() => {
      const empty = { where: () => empty, limit: () => empty, cursor: () => empty, getMany: async () => ({ results: [] }) };
      return empty as unknown as ReturnType<typeof fake.kvs.query>;
    });
    const loaded = await loadCaseBundle('PRR-1');
    spy.mockRestore();
    expect(loaded?.bundle.records.map((r) => r.recordId)).toEqual(['rec-a']);
  });
});

describe('deleteCaseCascade', () => {
  it('removes only that case’s keys', async () => {
    await seedFullCase('PRR-1', ['rec-a', 'rec-b']);
    await seedFullCase('PRR-12', ['rec-c']);
    await putReceiptOnce(makeReceipt('PRR-1'));
    await appendPrecedents([precedent('PRR-1', '1'.repeat(32), 'x')]);
    await putDemoIndex({ seededAt: '2025-03-01T00:00:00Z', entries: [{ demoSeedId: 'demo-a', issueKey: 'PRR-1' }] });

    await deleteCaseCascade('PRR-1');
    const remaining = [...fake.store.keys()].sort();
    expect(remaining.some((k) => k.includes(':PRR-1:') || k === 'prr:case:PRR-1' || k === 'prr:receipt:PRR-1' || k === 'prr:conflicts:PRR-1')).toBe(false);
    expect(remaining).toEqual(
      expect.arrayContaining([
        'prr:case:PRR-12',
        'prr:record:PRR-12:rec-c',
        'prr:findings:PRR-12:rec-c',
        'prr:redactions:PRR-12:rec-c',
        'prr:conflicts:PRR-12',
        'prr:precedent:' + '1'.repeat(32),
        'prr:demo:index'
      ])
    );
    expect(await loadCaseBundle('PRR-12')).not.toBeNull();
  });

  it('completes when a summarized record never had findings, redactions or a receipt written', async () => {
    fake.faults.missingAsNotFound = true;
    const full = makeRecord('PRR-1', 'rec-a');
    const bare = makeRecord('PRR-1', 'rec-b');
    const summary = (r: ResponsiveRecord) => ({ recordId: r.recordId, title: r.title, sourceType: r.sourceType, sourceHash: r.sourceHash, paragraphCount: r.paragraphs.length });
    await putCase(makeCase('PRR-1', { records: [summary(full), summary(bare)] }), null);
    await putRecordOnce(full);
    await putRecordOnce(bare);
    await putFindings('PRR-1', full.recordId, scanRecord(full), 0);
    await seedFullCase('PRR-12', ['rec-c']);

    await deleteCaseCascade('PRR-1');
    const remaining = [...fake.store.keys()];
    expect(remaining.some((k) => k.includes(':PRR-1:') || k === 'prr:case:PRR-1')).toBe(false);
    expect(remaining).toEqual(expect.arrayContaining(['prr:case:PRR-12', 'prr:record:PRR-12:rec-c', 'prr:conflicts:PRR-12']));
    // Case key must always be deleted strictly after conflicts and receipt.
    expect(fake.calls.delete[fake.calls.delete.length - 1]).toBe('prr:case:PRR-1');
  });

  it('splits batchSetAll by the 4 MB payload ceiling even when item count is <= 25', async () => {
    // 22 items x ~220 KB = ~4.84 MB, under the 25-key limit but above the 3.8 MB / 4 MB payload ceiling.
    const payload = 'x'.repeat(220_000);
    const items = Array.from({ length: 22 }, (_, i) => ({ key: `prr:case:BIG-${i + 1}`, value: { payload } }));
    await batchSetAll(items);
    expect(fake.calls.batchSet).toBeGreaterThanOrEqual(2);
    for (const bytes of fake.calls.batchSetSizes) {
      expect(bytes).toBeLessThanOrEqual(KVS_BATCH_MAX_BYTES + 128);
      expect(bytes).toBeLessThanOrEqual(4 * 1024 * 1024);
    }
    for (let i = 1; i <= 22; i += 1) {
      expect(fake.store.has(`prr:case:BIG-${i}`)).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Precedents & demo index
// ---------------------------------------------------------------------------

describe('precedents', () => {
  const fpA = 'a'.repeat(32);
  const fpB = 'b'.repeat(32);

  it('appends idempotently grouped by fingerprint and reads back by fingerprint', async () => {
    const entries = [precedent('PRR-3', fpA, '1'), precedent('PRR-4', fpA, '2'), precedent('PRR-3', fpB, '3')];
    await appendPrecedents(entries);
    await appendPrecedents(entries);
    expect((fake.store.get(`prr:precedent:${fpA}`) as PrecedentEntry[]).map((e) => e.id)).toEqual(['prec-prr-3-1', 'prec-prr-4-2']);
    expect((await getPrecedentsByFingerprints([fpA, fpB, 'c'.repeat(32)])).map((e) => e.id).sort()).toEqual([
      'prec-prr-3-1',
      'prec-prr-3-3',
      'prec-prr-4-2'
    ]);
    expect(await listAllPrecedents()).toHaveLength(3);
    await appendPrecedents([]);
  });

  it('removePrecedentsForCase keeps other cases’ entries and deletes emptied keys', async () => {
    await appendPrecedents([precedent('PRR-3', fpA, '1'), precedent('PRR-4', fpA, '2'), precedent('PRR-3', fpB, '3')]);
    const result = await removePrecedentsForCase('PRR-3');
    expect(result).toEqual({ rewrittenKeys: 1, deletedKeys: 1, removedEntries: 2 });
    expect((fake.store.get(`prr:precedent:${fpA}`) as PrecedentEntry[]).map((e) => e.caseKey)).toEqual(['PRR-4']);
    expect(fake.store.has(`prr:precedent:${fpB}`)).toBe(false);
    expect([...fake.store.values()].some((v) => Array.isArray(v) && v.length === 0)).toBe(false);
  });
});

describe('demo index', () => {
  it('round-trips and deletes', async () => {
    expect(await getDemoIndex()).toBeNull();
    const index = { seededAt: '2025-03-01T00:00:00Z', entries: [{ demoSeedId: 'demo-bridge-inspection', issueKey: 'PRR-1' }] };
    await putDemoIndex(index);
    expect(await getDemoIndex()).toEqual(index);
    await deleteDemoIndex();
    expect(await getDemoIndex()).toBeNull();
  });
});
