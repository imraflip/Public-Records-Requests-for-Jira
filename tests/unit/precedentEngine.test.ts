import { describe, expect, it } from 'vitest';
import { normalizeRecord, sha256Hex } from '../../src/domain/normalizer';
import {
  acknowledgeConflict,
  buildPrecedentEntries,
  detectConflicts,
  fingerprint,
  mergeConflictLedger,
  normalizePrecedentText,
  tokenizeWords
} from '../../src/domain/precedentEngine';
import { DomainError, type ExemptionCode, type HumanDecision, type PrecedentEntry, type RedactionItem, type ResponsiveRecord } from '../../src/domain/types';

const HASH_KEY = '0123456789abcdef'.repeat(4);
const OTHER_KEY = 'fedcba9876543210'.repeat(4);
const NOW = '2025-03-10T12:00:00.000Z';

function makeRecord(issueKey: string, recordId: string, rawText: string): ResponsiveRecord {
  const res = normalizeRecord({
    recordId,
    issueKey,
    rawText,
    title: 'Record',
    sourceType: 'STRUCTURED_PASTE',
    sourceRef: recordId,
    importedAt: '2025-03-03T00:00:00Z',
    importedBy: 'acct'
  });
  if (!res.ok) throw new Error('normalize failed');
  return res.record;
}

function redaction(
  record: ResponsiveRecord,
  paragraphId: string,
  quote: string,
  decision: HumanDecision,
  code: ExemptionCode = 'b(4)',
  id = `red-${paragraphId}-${quote.length}-${decision}`
): RedactionItem {
  const p = record.paragraphs.find((x) => x.id === paragraphId)!;
  const start = p.text.indexOf(quote);
  if (start === -1) throw new Error(`quote not found: ${quote}`);
  return {
    id,
    issueKey: record.issueKey,
    recordId: record.recordId,
    paragraphId,
    exactQuote: quote,
    startOffset: start,
    endOffset: start + quote.length,
    exemptionCode: code,
    rationale: 'Confidential commercial information',
    source: 'OFFICER_MANUAL',
    humanDecision: decision,
    proposedBy: 'acct',
    proposedAt: '2025-03-04T00:00:00Z'
  };
}

// Prior released case (precedent source).
const priorRecord = makeRecord(
  'PRR-3',
  'rec-3333333333333333',
  [
    'The bridge retrofit contract was awarded to Acme Steel Fabricators. Work began in spring.',
    'Pricing relied on the Proprietary Load Formula K-77 supplied by the vendor.'
  ].join('\n\n')
);
const priorRedactions = [redaction(priorRecord, 'P-02', 'Proprietary Load Formula K-77', 'UPHELD', 'b(4)', 'red-prior-1')];
const priorPrecedents = buildPrecedentEntries({
  caseKey: 'PRR-3',
  releasedAt: '2025-02-01T00:00:00Z',
  records: [priorRecord],
  redactions: priorRedactions,
  hashKey: HASH_KEY
});

describe('normalization and fingerprints', () => {
  it('is stable across case, whitespace and outer punctuation', () => {
    const fp = fingerprint('Hello World', HASH_KEY);
    expect(fingerprint('  hello   WORLD!! ', HASH_KEY)).toBe(fp);
    expect(fingerprint('"Hello\nworld."', HASH_KEY)).toBe(fp);
    expect(fingerprint('Hello, World', HASH_KEY)).not.toBe(fp);
    expect(fp).toMatch(/^[0-9a-f]{32}$/);
    expect(normalizePrecedentText('  "Hello\n World." ')).toBe('hello world');
  });

  it('is keyed: different keys differ and no fingerprint equals a bare SHA-256 prefix', () => {
    const text = '412-55-8192';
    expect(fingerprint(text, HASH_KEY)).not.toBe(fingerprint(text, OTHER_KEY));
    expect(fingerprint(text, HASH_KEY)).not.toBe(sha256Hex(normalizePrecedentText(text)).slice(0, 32));
    for (const p of priorPrecedents) {
      expect(p.fingerprint).not.toBe(sha256Hex(p.normalizedText ?? '').slice(0, 32));
    }
    expect(() => fingerprint(text, 'not-a-key')).toThrow(DomainError);
  });

  it('tokenizes words with exact offsets', () => {
    const text = '  alpha  beta\tgamma.';
    const tokens = tokenizeWords(text);
    expect(tokens.map((t) => t.word)).toEqual(['alpha', 'beta', 'gamma.']);
    for (const t of tokens) expect(text.slice(t.start, t.end)).toBe(t.word);
  });
});

describe('buildPrecedentEntries', () => {
  it('UPHELD_REDACTION entries carry no source text', () => {
    const upheld = priorPrecedents.filter((p) => p.disposition === 'UPHELD_REDACTION');
    expect(upheld).toHaveLength(1);
    const entry = upheld[0]!;
    expect(entry).toMatchObject({ exemptionCode: 'b(4)', wordCount: 4, caseKey: 'PRR-3' });
    expect(entry.normalizedText).toBeUndefined();
    const json = JSON.stringify(entry).toLowerCase();
    expect(json).not.toContain('proprietary load formula k-77');
    expect(json).not.toContain('k-77');
  });

  it('indexes released sentences from unredacted text only', () => {
    const released = priorPrecedents.filter((p) => p.disposition === 'RELEASED_UNREDACTED');
    expect(released.map((p) => p.normalizedText)).toEqual(
      expect.arrayContaining(['the bridge retrofit contract was awarded to acme steel fabricators', 'work began in spring'])
    );
    for (const p of released) {
      expect(p.normalizedText!.length).toBeGreaterThanOrEqual(12);
      expect(p.normalizedText).not.toContain('k-77');
    }
  });

  it('is deterministic with deduplicated ids', () => {
    const again = buildPrecedentEntries({
      caseKey: 'PRR-3',
      releasedAt: '2025-02-01T00:00:00Z',
      records: [priorRecord],
      redactions: [...priorRedactions, { ...priorRedactions[0]!, id: 'red-dup' }],
      hashKey: HASH_KEY
    });
    expect(again).toEqual(priorPrecedents);
    expect(priorPrecedents.every((p) => /^prec-[0-9a-f]{16}$/.test(p.id))).toBe(true);
  });
});

describe('detectConflicts', () => {
  const current = makeRecord(
    'PRR-1',
    'rec-1111111111111111',
    [
      'Notes: the bridge retrofit contract was awarded to Acme Steel Fabricators.',
      'Estimate uses the proprietary  load formula K-77. Totals follow.',
      'Appendix repeats proprietary load formula K-77 for reference.'
    ].join('\n\n')
  );

  const run = (redactions: RedactionItem[], precedents: PrecedentEntry[] = priorPrecedents, caseKey = 'PRR-1') =>
    detectConflicts({ caseKey, records: [current], redactions, precedents, nowIso: NOW, hashKey: HASH_KEY });

  it('raises WAIVER_WARNING via fingerprint match', () => {
    const r = redaction(current, 'P-01', 'the bridge retrofit contract was awarded to Acme Steel Fabricators.', 'PENDING', 'b(5)');
    const waivers = run([r]).filter((c) => c.type === 'WAIVER_WARNING');
    expect(waivers).toHaveLength(1);
    expect(waivers[0]).toMatchObject({ redactionId: r.id, precedentCaseKey: 'PRR-3', status: 'ACTIVE', acknowledged: false, detectedAt: NOW });
  });

  it('raises WAIVER_WARNING via substring match, for UPHELD too, but not REJECTED', () => {
    const upheld = redaction(current, 'P-01', 'Acme Steel', 'UPHELD', 'b(4)', 'red-acme');
    expect(run([upheld]).filter((c) => c.type === 'WAIVER_WARNING')).toHaveLength(1);
    const rejected = { ...upheld, humanDecision: 'REJECTED' as const };
    expect(run([rejected]).filter((c) => c.type === 'WAIVER_WARNING')).toHaveLength(0);
  });

  it('raises CONSISTENCY_CONFLICT for uncovered windows, with exact offsets and precedent code', () => {
    const conflicts = run([]).filter((c) => c.type === 'CONSISTENCY_CONFLICT');
    expect(conflicts).toHaveLength(2);
    const p2 = current.paragraphs[1]!;
    const c2 = conflicts.find((c) => c.paragraphId === 'P-02')!;
    expect(p2.text.slice(c2.startOffset, c2.endOffset)).toBe('proprietary  load formula K-77');
    expect(c2.precedentExemptionCode).toBe('b(4)');
    expect(c2.precedentCaseKey).toBe('PRR-3');
  });

  it('clears CONSISTENCY_CONFLICT when covered by an upheld redaction (leak closure covers the other paragraph)', () => {
    const covering = redaction(current, 'P-03', 'proprietary load formula K-77', 'UPHELD', 'b(4)', 'red-cover');
    const remaining = run([covering]).filter((c) => c.type === 'CONSISTENCY_CONFLICT');
    // P-03 is covered directly; P-02 uses a double space so leak closure does not cover it.
    expect(remaining.map((c) => c.paragraphId)).toEqual(['P-02']);
    const both = [covering, redaction(current, 'P-02', 'proprietary  load formula K-77', 'UPHELD', 'b(4)', 'red-cover-2')];
    expect(run(both).filter((c) => c.type === 'CONSISTENCY_CONFLICT')).toHaveLength(0);
  });

  it('pending or rejected redactions do not cover', () => {
    const pending = redaction(current, 'P-03', 'proprietary load formula K-77', 'PENDING', 'b(4)', 'red-pend');
    expect(run([pending]).filter((c) => c.type === 'CONSISTENCY_CONFLICT')).toHaveLength(2);
  });

  it('ignores same-case precedents', () => {
    const sameCase = priorPrecedents.map((p) => ({ ...p, caseKey: 'PRR-1' }));
    const r = redaction(current, 'P-01', 'Acme Steel', 'PENDING');
    expect(run([r], sameCase)).toEqual([]);
  });

  it('produces deterministic ids', () => {
    const r = redaction(current, 'P-01', 'Acme Steel', 'PENDING');
    const a = run([r]);
    const b = run([r]);
    expect(b).toEqual(a);
    expect(a.every((c) => /^conf-[0-9a-f]{16}$/.test(c.id))).toBe(true);
    expect(new Set(a.map((c) => c.id)).size).toBe(a.length);
  });

  it('does not match under a different installation key', () => {
    const r = redaction(current, 'P-01', 'the bridge retrofit contract was awarded to Acme Steel Fabricators.', 'PENDING');
    const res = detectConflicts({ caseKey: 'PRR-1', records: [current], redactions: [r], precedents: priorPrecedents, nowIso: NOW, hashKey: OTHER_KEY });
    expect(res.filter((c) => c.type === 'CONSISTENCY_CONFLICT')).toHaveLength(0);
  });

  /** About 100 KB of paragraphs whose words come from `wordAt(paragraph, sentence, position)`. */
  function hundredKbRecord(wordAt: (i: number, s: number, j: number) => string): ResponsiveRecord {
    const paragraphs: string[] = [];
    let bytes = 0;
    for (let i = 0; bytes < 100_000; i += 1) {
      const sentences = Array.from({ length: 8 }, (_, s) => Array.from({ length: 12 }, (_, j) => wordAt(i, s, j)).join(' ') + '.');
      const paragraph = sentences.join(' ');
      paragraphs.push(paragraph);
      bytes += paragraph.length + 2;
    }
    const raw = paragraphs.join('\n\n');
    expect(Buffer.byteLength(raw, 'utf8')).toBeLessThanOrEqual(102_400);
    return makeRecord('PRR-1', 'rec-9999999999999999', raw);
  }

  /** Foreign upheld precedents covering word counts 1..10 that never occur in the record, plus one planted phrase. */
  function precedentsWithPlant(planted: string): PrecedentEntry[] {
    const foreign: PrecedentEntry[] = [];
    for (let w = 1; w <= 10; w += 1) {
      for (let k = 0; k < 5; k += 1) {
        const phrase = Array.from({ length: w }, (_, j) => `zz${w}x${k}y${j}`).join(' ');
        foreign.push({
          id: `prec-${w}-${k}`,
          fingerprint: fingerprint(phrase, HASH_KEY),
          disposition: 'UPHELD_REDACTION',
          caseKey: 'PRR-9',
          releasedAt: NOW,
          exemptionCode: 'b(6)',
          wordCount: w
        });
      }
    }
    foreign.push({
      id: 'prec-planted',
      fingerprint: fingerprint(planted, HASH_KEY),
      disposition: 'UPHELD_REDACTION',
      caseKey: 'PRR-9',
      releasedAt: NOW,
      exemptionCode: 'b(4)',
      wordCount: planted.split(' ').length
    });
    return foreign;
  }

  /**
   * Best of several timed runs, the same policy as the other linear-time budgets: a busy
   * sibling worker cannot fail the budget, a superlinear regression still does.
   */
  function bestOfMs<T>(runs: number, fn: () => T, budgetMs = 2_000): { ms: number; result: T } {
    let ms = Number.POSITIVE_INFINITY;
    let result: T | undefined;
    for (let run = 0; run < runs; run += 1) {
      const t0 = performance.now();
      result = fn();
      ms = Math.min(ms, performance.now() - t0);
      if (ms < budgetMs) break;
    }
    if (result === undefined) throw new Error('bestOfMs needs at least one run');
    return { ms, result };
  }

  it('meets the performance budget on a 100 KB record against 10 distinct word counts', () => {
    const words = ['river', 'bridge', 'permit', 'council', 'budget', 'steel', 'span', 'audit', 'notice', 'review', 'record', 'clerk'];
    const big = hundredKbRecord((i, s, j) => words[(i * 7 + s * 5 + j * 3) % words.length]!);
    const wordCount = big.paragraphs.reduce((n, p) => n + tokenizeWords(p.text).length, 0);
    expect(wordCount).toBeGreaterThan(15_000);
    const planted = big.paragraphs[3]!.text.split(' ').slice(2, 5).join(' ');
    const foreign = precedentsWithPlant(planted);

    const run = (): ReturnType<typeof detectConflicts> =>
      detectConflicts({ caseKey: 'PRR-1', records: [big], redactions: [], precedents: foreign, nowIso: NOW, hashKey: HASH_KEY });
    const { ms, result: conflicts } = bestOfMs(3, run);
    expect(ms).toBeLessThan(2_000);
    expect(conflicts.length).toBeGreaterThan(0);
    expect(conflicts.every((c) => c.precedentExemptionCode === 'b(4)')).toBe(true);
  }, 30_000);

  it('meets the performance budget when every window in a 100 KB record is distinct', () => {
    // Unique words make every window a fresh keyed digest: the worst case for the scan.
    let n = 0;
    const big = hundredKbRecord(() => `w${(n++).toString(36)}`);
    const wordCount = big.paragraphs.reduce((c, p) => c + tokenizeWords(p.text).length, 0);
    expect(wordCount).toBeGreaterThan(15_000);
    const planted = big.paragraphs[5]!.text.split(' ').slice(4, 10).join(' ');
    const foreign = precedentsWithPlant(planted);

    const run = (): ReturnType<typeof detectConflicts> =>
      detectConflicts({ caseKey: 'PRR-1', records: [big], redactions: [], precedents: foreign, nowIso: NOW, hashKey: HASH_KEY });
    const { ms, result: conflicts } = bestOfMs(4, run, 2_000);
    expect(ms).toBeLessThan(2_000);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]?.paragraphId).toBe(big.paragraphs[5]!.id);
  }, 30_000);

  it('keeps fingerprintMemo heap growth bounded across a 5 x 100 KB multi-record bundle', () => {
    const words = ['river', 'bridge', 'permit', 'council', 'budget', 'steel', 'span', 'audit', 'notice', 'review', 'record', 'clerk'];
    const records = Array.from({ length: 5 }, (_, idx) =>
      makeRecord(
        'PRR-1',
        `rec-${String(idx + 1).padStart(16, '0')}`,
        Array.from({ length: 10 }, (__, p) =>
          Array.from({ length: 28 }, (___, s) =>
            Array.from({ length: 5 }, (____, j) => words[(idx * 11 + p * 7 + s * 5 + j * 3) % words.length]!).join(' ') + '.'
          ).join(' ')
        ).join('\n\n')
      )
    );
    const planted = records[2]!.paragraphs[1]!.text.split(' ').slice(0, 4).join(' ');
    const foreign = precedentsWithPlant(planted);

    const beforeHeap = process.memoryUsage().heapUsed;
    const conflicts = detectConflicts({ caseKey: 'PRR-1', records, redactions: [], precedents: foreign, nowIso: NOW, hashKey: HASH_KEY });
    const afterHeap = process.memoryUsage().heapUsed;
    const deltaMb = (afterHeap - beforeHeap) / (1024 * 1024);

    expect(conflicts.length).toBeGreaterThan(0);
    // Must stay comfortably inside Forge's 256 MB runtime memory ceiling.
    expect(deltaMb).toBeLessThan(128);
  }, 30_000);

  it('reports every occurrence of a repeated phrase, not only the first', () => {
    const phrase = 'sealed bid tabulation';
    const record = makeRecord('PRR-1', 'rec-0000000000000077', [`Intro ${phrase} here.`, `Again ${phrase}!`, `Once more: ${phrase}.`].join('\n\n'));
    const conflicts = detectConflicts({
      caseKey: 'PRR-1',
      records: [record],
      redactions: [],
      precedents: precedentsWithPlant(phrase),
      nowIso: NOW,
      hashKey: HASH_KEY
    });
    expect(conflicts.map((c) => `${c.paragraphId}:${record.paragraphs.find((p) => p.id === c.paragraphId)!.text.slice(c.startOffset, c.endOffset)}`).sort()).toEqual(
      record.paragraphs.map((p) => `${p.id}:${phrase}`)
    );
  });
});

describe('linear-time conflict narrowing on adversarial input', () => {
  it('narrows a matched window holding a ~100 KB inner punctuation run well under 200 ms', () => {
    // Three-word window "secret …… x": the run sits inside the window, followed by a word,
    // which is the shape that makes a `[…]*$` suffix regex retry from every position.
    const text = 'secret ' + '.'.repeat(100_000) + ' x';
    const big = makeRecord('PRR-1', 'rec-8888888888888888', text);
    expect(tokenizeWords(big.paragraphs[0]!.text)).toHaveLength(3);
    const foreign: PrecedentEntry = {
      id: 'prec-adversarial',
      fingerprint: fingerprint(text, HASH_KEY),
      disposition: 'UPHELD_REDACTION',
      caseKey: 'PRR-9',
      releasedAt: NOW,
      exemptionCode: 'b(6)',
      wordCount: 3
    };
    const t0 = performance.now();
    const conflicts = detectConflicts({ caseKey: 'PRR-1', records: [big], redactions: [], precedents: [foreign], nowIso: NOW, hashKey: HASH_KEY });
    expect(performance.now() - t0).toBeLessThan(200);
    expect(conflicts).toHaveLength(1);
    expect([conflicts[0]!.startOffset, conflicts[0]!.endOffset]).toEqual([0, text.length]);
  });
});

describe('conflict ledger', () => {
  const current = makeRecord('PRR-1', 'rec-1111111111111111', 'Uses the proprietary load formula K-77 here.');
  const detected = detectConflicts({ caseKey: 'PRR-1', records: [current], redactions: [], precedents: priorPrecedents, nowIso: NOW, hashKey: HASH_KEY });

  it('preserves acknowledgments on re-detection and keeps ACTIVE', () => {
    expect(detected).toHaveLength(1);
    const acked = acknowledgeConflict(detected[0]!, { note: '  Prior release differs in scope  ', actorAccountId: 'acct-officer', nowIso: NOW });
    expect(acked).toMatchObject({ acknowledged: true, acknowledgmentNote: 'Prior release differs in scope', acknowledgedBy: 'acct-officer' });
    const later = '2025-03-11T00:00:00.000Z';
    const redetected = detected.map((c) => ({ ...c, detectedAt: later }));
    const merged = mergeConflictLedger([acked], redetected, later);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ status: 'ACTIVE', acknowledged: true, detectedAt: NOW });
  });

  it('marks undetected conflicts RESOLVED once and never removes them', () => {
    const t1 = '2025-03-11T00:00:00.000Z';
    const t2 = '2025-03-12T00:00:00.000Z';
    const resolved = mergeConflictLedger(detected, [], t1);
    expect(resolved).toHaveLength(1);
    expect(resolved[0]).toMatchObject({ status: 'RESOLVED', resolvedAt: t1 });
    const again = mergeConflictLedger(resolved, [], t2);
    expect(again[0]?.resolvedAt).toBe(t1);
    const reactivated = mergeConflictLedger(again, detected, t2);
    expect(reactivated[0]?.status).toBe('ACTIVE');
    expect(reactivated[0]?.resolvedAt).toBeUndefined();
  });

  it('sorts by id and validates acknowledgment notes', () => {
    const merged = mergeConflictLedger(
      [{ ...detected[0]!, id: 'conf-ffff' }, { ...detected[0]!, id: 'conf-0000' }],
      [],
      NOW
    );
    expect(merged.map((c) => c.id)).toEqual(['conf-0000', 'conf-ffff']);
    expect(() => acknowledgeConflict(detected[0]!, { note: 'too short', actorAccountId: 'a', nowIso: NOW })).toThrow(DomainError);
  });
});
