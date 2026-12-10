import { describe, expect, it } from 'vitest';
import { VALID_EXEMPTION_CODES } from '../../src/domain/exemptions';
import { normalizeRecord } from '../../src/domain/normalizer';
import { buildPrecedentEntries } from '../../src/domain/precedentEngine';
import { buildReceiptPayload } from '../../src/domain/receiptEngine';
import { computeRedactedOutputText, projectRedactedRecord, verifyVerbatimQuote } from '../../src/domain/redactionEngine';
import type { CaseBundle, ClockSnapshot, ExemptionCode, HumanDecision, PrrCase, RedactionItem, ResponsiveRecord } from '../../src/domain/types';

const SEED = 0x5eed1234;
const ITERATIONS = 500;
const HASH_KEY = '0123456789abcdef'.repeat(4);
const ISSUE_KEY = 'PRR-42';
const RECORD_ID = 'rec-kkkkmmmmnnnnpppp';
const RECORD_IDS = ['rec-kkkkmmmmnnnnpp01', 'rec-kkkkmmmmnnnnpp02', 'rec-kkkkmmmmnnnnpp03', 'rec-kkkkmmmmnnnnpp04'];
const RATIONALE = 'Withheld under the cited exemption';
const DECIDED_AT = '2025-03-05T00:00:00Z';

const WORDS = [
  'permit',
  'bridge',
  'council',
  'river',
  'steel',
  'budget',
  'audit',
  'clerk',
  'harbor',
  'grant',
  'memo',
  'vendor',
  'formula',
  'survey',
  'zoning',
  'quarry',
  'Smith',
  'Lopez'
];

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SNAPSHOT: ClockSnapshot = {
  asOfDate: '2025-03-20',
  receivedOn: '2025-03-03',
  baseBusinessDays: 20,
  extensionBusinessDays: 0,
  totalAllowedBusinessDays: 20,
  elapsedBusinessDays: 13,
  pausedBusinessDays: 0,
  remainingBusinessDays: 7,
  effectiveDueDate: '2025-03-31',
  status: 'COMPLETED'
};

const CASE: PrrCase = {
  issueKey: ISSUE_KEY,
  requestTitle: 'Fuzz request',
  status: 'READY_FOR_RELEASE',
  revision: 1,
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
  demoSeedId: null
};

// Fixed non-source text that appears in the artifacts. A generated quote that is a
// substring of this template text, or that could collide with hex digests, is excluded.
const TEMPLATE_CORPUS = [
  ...VALID_EXEMPTION_CODES.map((c) => `[REDACTED - ${c}]`),
  `[REDACTED - ${VALID_EXEMPTION_CODES.join(', ')}]`,
  `## ${RECORD_ID}`,
  ...RECORD_IDS.map((id) => `## ${id}`),
  ...Array.from({ length: 12 }, (_, i) => `P-${String(i + 1).padStart(2, '0')}: `),
  RATIONALE,
  DECIDED_AT,
  ISSUE_KEY,
  'Fuzz request',
  'Fuzz record',
  JSON.stringify(SNAPSHOT),
  JSON.stringify(CASE),
  structuralSkeleton()
].join('\n');

/**
 * Artifact JSON produced from a sentinel record whose only words ("qqqq", "xxxx")
 * never occur in generated text. Its key names and fixed values are template text.
 */
function structuralSkeleton(): string {
  const res = normalizeRecord({
    recordId: RECORD_ID,
    issueKey: ISSUE_KEY,
    rawText: 'qqqq xxxx. qqqq qqqq qqqq xxxx.',
    title: 'Fuzz record',
    sourceType: 'STRUCTURED_PASTE',
    sourceRef: 'fuzz',
    importedAt: '2025-03-03T00:00:00Z',
    importedBy: 'acct'
  });
  if (!res.ok) throw new Error('skeleton normalize failed');
  const redactions: RedactionItem[] = (['UPHELD', 'PENDING', 'REJECTED'] as const).map((humanDecision, i) => ({
    id: `red-${String(i).padStart(3, '0')}`,
    issueKey: ISSUE_KEY,
    recordId: RECORD_ID,
    paragraphId: 'P-01',
    exactQuote: 'xxxx',
    startOffset: 5,
    endOffset: 9,
    exemptionCode: 'b(6)',
    rationale: RATIONALE,
    source: 'OFFICER_MANUAL',
    humanDecision,
    proposedBy: 'acct',
    proposedAt: DECIDED_AT,
    decidedBy: 'acct',
    decidedAt: DECIDED_AT
  }));
  const bundle: CaseBundle = { case: CASE, records: [res.record], findings: [], redactions, conflicts: [], receipt: null };
  return [
    JSON.stringify(projectRedactedRecord(res.record, redactions)),
    JSON.stringify(buildReceiptPayload(bundle, { finalizedAt: DECIDED_AT, officerAccountId: 'acct', statutoryClockSnapshot: SNAPSHOT }, HASH_KEY)),
    JSON.stringify(buildPrecedentEntries({ caseKey: ISSUE_KEY, releasedAt: DECIDED_AT, records: [res.record], redactions, hashKey: HASH_KEY }))
  ]
    .join('\n')
    .replace(/[0-9a-f]{16,}/g, '');
}

/**
 * Exclusions (template-text exception): quotes inside fixed template text, quotes
 * that could collide with hex digests, and quotes with edge whitespace, which can
 * be composed across the "P-NN: " line prefix without any source occurrence.
 */
function isExcludedQuote(q: string): boolean {
  return q.trim().length === 0 || q !== q.trim() || TEMPLATE_CORPUS.includes(q) || /^[0-9a-f\s]+$/.test(q);
}

function int(rand: () => number, min: number, max: number): number {
  return min + Math.floor(rand() * (max - min + 1));
}

function pick<T>(rand: () => number, items: readonly T[]): T {
  return items[Math.floor(rand() * items.length)] as T;
}

function token(rand: () => number): string {
  const roll = rand();
  if (roll < 0.12) return `${int(rand, 100, 665)}-${int(rand, 10, 99)}-${int(rand, 1000, 9999)}`;
  if (roll < 0.2) return `(555) ${int(rand, 200, 999)}-${int(rand, 1000, 9999)}`;
  if (roll < 0.27) return `Acct-${int(rand, 10_000_000, 99_999_999)}`;
  return pick(rand, WORDS);
}

interface Iteration {
  /** records[r][p] is the token list of paragraph p in record r. */
  records: string[][][];
  quotes: Array<{ quote: string; record: number; decision: HumanDecision; code: ExemptionCode }>;
}

function generate(rand: () => number): Iteration {
  const records = Array.from({ length: int(rand, 2, 4) }, () =>
    Array.from({ length: int(rand, 2, 5) }, () => Array.from({ length: int(rand, 4, 18) }, () => token(rand)))
  );
  const slots = records.flatMap((paragraphs, r) => paragraphs.map((_, p) => ({ r, p })));
  const quotes: Iteration['quotes'] = [];
  const want = int(rand, 1, 6) + int(rand, 0, 3);
  let attempts = 0;
  while (quotes.length < want && attempts < 200) {
    attempts += 1;
    const source = pick(rand, slots);
    const tokens = records[source.r]![source.p]!;
    const start = int(rand, 0, tokens.length - 1);
    const len = int(rand, 1, Math.min(4, tokens.length - start));
    let quote = tokens.slice(start, start + len).join(' ');
    if (rand() < 0.3 && quote.length > 4) {
      const s = int(rand, 0, quote.length - 4);
      quote = quote.slice(s, s + int(rand, 3, quote.length - s));
    }
    if (isExcludedQuote(quote)) continue;
    if (rand() < 0.6) {
      // Repeat the quote in another paragraph, usually in a different record, so
      // closure has to reach across records. Only at a paragraph edge so earlier
      // multi-token quotes are never split.
      const others = slots.filter((s) => s.r !== source.r || s.p !== source.p);
      const crossRecord = others.filter((s) => s.r !== source.r);
      const target = pick(rand, crossRecord.length > 0 && rand() < 0.8 ? crossRecord : others);
      const list = records[target.r]![target.p]!;
      if (rand() < 0.5) list.unshift(quote);
      else list.push(quote);
    }
    const upheldCount = quotes.filter((q) => q.decision === 'UPHELD').length;
    const decision: HumanDecision = upheldCount === 0 ? 'UPHELD' : pick(rand, ['UPHELD', 'UPHELD', 'PENDING', 'REJECTED'] as const);
    quotes.push({ quote, record: source.r, decision, code: pick(rand, VALID_EXEMPTION_CODES) });
  }
  return { records, quotes };
}

describe('leakage fuzz', () => {
  it(`finds zero upheld-quote leaks across ${ITERATIONS} seeded multi-record iterations`, () => {
    const rand = mulberry32(SEED);
    let upheldChecked = 0;
    let crossRecordChecked = 0;
    for (let iteration = 0; iteration < ITERATIONS; iteration += 1) {
      const generated = generate(rand);
      const records: ResponsiveRecord[] = generated.records.map((paragraphs, r) => {
        const res = normalizeRecord({
          recordId: RECORD_IDS[r]!,
          issueKey: ISSUE_KEY,
          rawText: paragraphs.map((p) => p.join(' ')).join('\n\n'),
          title: 'Fuzz record',
          sourceType: 'STRUCTURED_PASTE',
          sourceRef: 'fuzz',
          importedAt: CASE.createdAt,
          importedBy: 'acct'
        });
        if (!res.ok) throw new Error(`seed ${SEED} iteration ${iteration}: normalize failed`);
        return res.record;
      });
      expect(records.length).toBeGreaterThanOrEqual(2);
      expect(records.length).toBeLessThanOrEqual(4);

      const redactions: RedactionItem[] = [];
      generated.quotes.forEach((q, i) => {
        const record = records[q.record]!;
        const paragraph = record.paragraphs.find((p) => p.text.includes(q.quote));
        if (paragraph === undefined) throw new Error(`seed ${SEED} iteration ${iteration}: quote not placed`);
        const verified = verifyVerbatimQuote(paragraph.text, q.quote);
        if (!verified.ok) throw new Error(`seed ${SEED} iteration ${iteration}: ${verified.errorCode}`);
        redactions.push({
          id: `red-${String(i).padStart(3, '0')}`,
          issueKey: ISSUE_KEY,
          recordId: record.recordId,
          paragraphId: paragraph.id,
          exactQuote: verified.exactQuote,
          startOffset: verified.startOffset,
          endOffset: verified.endOffset,
          exemptionCode: q.code,
          rationale: RATIONALE,
          source: 'OFFICER_MANUAL',
          humanDecision: q.decision,
          proposedBy: 'acct',
          proposedAt: DECIDED_AT,
          ...(q.decision === 'PENDING' ? {} : { decidedBy: 'acct', decidedAt: DECIDED_AT })
        });
      });

      const bundle: CaseBundle = { case: CASE, records, findings: [], redactions, conflicts: [], receipt: null };
      const projections = records.map((record) => projectRedactedRecord(record, redactions));
      const outputText = computeRedactedOutputText(records, redactions);
      const receiptJson = JSON.stringify(
        buildReceiptPayload(bundle, { finalizedAt: DECIDED_AT, officerAccountId: 'acct', statutoryClockSnapshot: SNAPSHOT }, HASH_KEY)
      );
      const precedents = buildPrecedentEntries({ caseKey: ISSUE_KEY, releasedAt: DECIDED_AT, records, redactions, hashKey: HASH_KEY });
      const upheldPrecedentJson = JSON.stringify(precedents.filter((e) => e.disposition === 'UPHELD_REDACTION'));
      const releasedTexts = precedents.filter((e) => e.disposition === 'RELEASED_UNREDACTED').map((e) => e.normalizedText ?? '');

      for (const r of redactions) {
        if (r.humanDecision !== 'UPHELD') continue;
        upheldChecked += 1;
        const ctx = `seed ${SEED} iteration ${iteration} quote ${JSON.stringify(r.exactQuote)}`;
        projections.forEach((projection, ri) => {
          const elsewhere = records[ri]!.recordId !== r.recordId && records[ri]!.paragraphs.some((p) => p.text.includes(r.exactQuote));
          if (elsewhere) crossRecordChecked += 1;
          for (const p of projection.paragraphs) expect(p.text, `${ctx} in ${projection.recordId} ${p.id}`).not.toContain(r.exactQuote);
          expect(JSON.stringify(projection), `${ctx} in projection JSON of ${projection.recordId}`).not.toContain(r.exactQuote);
        });
        expect(outputText, `${ctx} in redacted output`).not.toContain(r.exactQuote);
        expect(receiptJson, `${ctx} in receipt payload`).not.toContain(r.exactQuote);
        expect(upheldPrecedentJson, `${ctx} in upheld precedent entries`).not.toContain(r.exactQuote);
        const folded = r.exactQuote.toLowerCase();
        for (const text of releasedTexts) expect(text, `${ctx} in released precedent text`).not.toContain(folded);
      }
    }
    expect(upheldChecked).toBeGreaterThan(ITERATIONS);
    expect(crossRecordChecked).toBeGreaterThan(ITERATIONS / 2);
  }, 30_000);
});
