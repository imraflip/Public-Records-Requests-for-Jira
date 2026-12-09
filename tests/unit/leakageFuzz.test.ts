import { describe, expect, it } from 'vitest';
import { VALID_EXEMPTION_CODES } from '../../src/domain/exemptions';
import { normalizeRecord } from '../../src/domain/normalizer';
import { buildPrecedentEntries } from '../../src/domain/precedentEngine';
import { buildReceiptPayload } from '../../src/domain/receiptEngine';
import { computeRedactedOutputText, projectRedactedRecord, verifyVerbatimQuote } from '../../src/domain/redactionEngine';
import type { CaseBundle, ClockSnapshot, ExemptionCode, HumanDecision, PrrCase, RedactionItem } from '../../src/domain/types';

const SEED = 0x5eed1234;
const ITERATIONS = 500;
const HASH_KEY = '0123456789abcdef'.repeat(4);
const ISSUE_KEY = 'PRR-42';
const RECORD_ID = 'rec-kkkkmmmmnnnnpppp';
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
  paragraphs: string[][];
  quotes: Array<{ quote: string; decision: HumanDecision; code: ExemptionCode }>;
}

function generate(rand: () => number): Iteration {
  const paragraphs = Array.from({ length: int(rand, 2, 6) }, () => Array.from({ length: int(rand, 4, 18) }, () => token(rand)));
  const quotes: Iteration['quotes'] = [];
  const want = int(rand, 1, 6) + int(rand, 0, 3);
  let attempts = 0;
  while (quotes.length < want && attempts < 200) {
    attempts += 1;
    const pi = int(rand, 0, paragraphs.length - 1);
    const tokens = paragraphs[pi]!;
    const start = int(rand, 0, tokens.length - 1);
    const len = int(rand, 1, Math.min(4, tokens.length - start));
    let quote = tokens.slice(start, start + len).join(' ');
    if (rand() < 0.3 && quote.length > 4) {
      const s = int(rand, 0, quote.length - 4);
      quote = quote.slice(s, s + int(rand, 3, quote.length - s));
    }
    if (isExcludedQuote(quote)) continue;
    if (rand() < 0.5 && paragraphs.length > 1) {
      const other = (pi + int(rand, 1, paragraphs.length - 1)) % paragraphs.length;
      const target = paragraphs[other]!;
      // Duplicate only at a paragraph edge so earlier multi-token quotes are never split.
      if (rand() < 0.5) target.unshift(quote);
      else target.push(quote);
    }
    const upheldCount = quotes.filter((q) => q.decision === 'UPHELD').length;
    const decision: HumanDecision = upheldCount === 0 ? 'UPHELD' : pick(rand, ['UPHELD', 'UPHELD', 'PENDING', 'REJECTED'] as const);
    quotes.push({ quote, decision, code: pick(rand, VALID_EXEMPTION_CODES) });
  }
  return { paragraphs, quotes };
}

describe('leakage fuzz', () => {
  it(`finds zero upheld-quote leaks across ${ITERATIONS} seeded iterations`, () => {
    const rand = mulberry32(SEED);
    let upheldChecked = 0;
    for (let iteration = 0; iteration < ITERATIONS; iteration += 1) {
      const { paragraphs, quotes } = generate(rand);
      const res = normalizeRecord({
        recordId: RECORD_ID,
        issueKey: ISSUE_KEY,
        rawText: paragraphs.map((p) => p.join(' ')).join('\n\n'),
        title: 'Fuzz record',
        sourceType: 'STRUCTURED_PASTE',
        sourceRef: 'fuzz',
        importedAt: '2025-03-03T00:00:00Z',
        importedBy: 'acct'
      });
      if (!res.ok) throw new Error(`seed ${SEED} iteration ${iteration}: normalize failed`);
      const record = res.record;

      const redactions: RedactionItem[] = [];
      quotes.forEach((q, i) => {
        const paragraph = record.paragraphs.find((p) => p.text.includes(q.quote));
        if (paragraph === undefined) throw new Error(`seed ${SEED} iteration ${iteration}: quote not placed`);
        const verified = verifyVerbatimQuote(paragraph.text, q.quote);
        if (!verified.ok) throw new Error(`seed ${SEED} iteration ${iteration}: ${verified.errorCode}`);
        redactions.push({
          id: `red-${String(i).padStart(3, '0')}`,
          issueKey: ISSUE_KEY,
          recordId: RECORD_ID,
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

      const bundle: CaseBundle = { case: CASE, records: [record], findings: [], redactions, conflicts: [], receipt: null };
      const projection = projectRedactedRecord(record, redactions);
      const projectionJson = JSON.stringify(projection);
      const outputText = computeRedactedOutputText([record], redactions);
      const receiptJson = JSON.stringify(
        buildReceiptPayload(bundle, { finalizedAt: DECIDED_AT, officerAccountId: 'acct', statutoryClockSnapshot: SNAPSHOT }, HASH_KEY)
      );
      const upheldPrecedentJson = JSON.stringify(
        buildPrecedentEntries({ caseKey: ISSUE_KEY, releasedAt: DECIDED_AT, records: [record], redactions, hashKey: HASH_KEY }).filter(
          (e) => e.disposition === 'UPHELD_REDACTION'
        )
      );

      for (const r of redactions) {
        if (r.humanDecision !== 'UPHELD') continue;
        upheldChecked += 1;
        const ctx = `seed ${SEED} iteration ${iteration} quote ${JSON.stringify(r.exactQuote)}`;
        for (const p of projection.paragraphs) expect(p.text, `${ctx} in ${p.id}`).not.toContain(r.exactQuote);
        expect(projectionJson, `${ctx} in projection JSON`).not.toContain(r.exactQuote);
        expect(outputText, `${ctx} in redacted output`).not.toContain(r.exactQuote);
        expect(receiptJson, `${ctx} in receipt payload`).not.toContain(r.exactQuote);
        expect(upheldPrecedentJson, `${ctx} in precedent entries`).not.toContain(r.exactQuote);
      }
    }
    expect(upheldChecked).toBeGreaterThan(ITERATIONS);
  });
});
