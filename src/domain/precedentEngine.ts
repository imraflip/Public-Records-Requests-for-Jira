/**
 * Cross-case precedent memory: keyed fingerprints, precedent indexing on
 * release, and Public-Domain Waiver / Exemption Consistency conflict detection.
 */
import type { PrecedentConflict, PrecedentEntry, RedactionItem, ResponsiveRecord } from './types';
import { validateAcknowledgmentNote } from './exemptions';
import { createKeyedDigester, normalizePrecedentText, outerPunctuationBounds, sanitizeText, sha256Hex, stripOuterPunctuation } from './normalizer';
import { computeUpheldSpans, projectRedactedRecord, type RedactedSpan } from './redactionEngine';

export { normalizePrecedentText } from './normalizer';

export const FINGERPRINT_LENGTH = 32;
export const MIN_RELEASED_SENTENCE_LENGTH = 12;
export const MIN_WAIVER_SUBSTRING_LENGTH = 3;
export const MAX_CONSISTENCY_WINDOW_WORDS = 64;

/** Keyed fingerprint: HMAC-SHA-256(hashKey, normalizePrecedentText(t)) truncated to 32 hex chars. */
export function fingerprint(t: string, hashKey: string): string {
  return createKeyedDigester(hashKey)(normalizePrecedentText(t)).slice(0, FINGERPRINT_LENGTH);
}

/** Upper bound on distinct window fingerprints remembered during one conflict scan. */
const FINGERPRINT_MEMO_LIMIT = 50_000;

function fingerprintNormalized(digest: (s: string) => string, normalized: string): string {
  return digest(normalized).slice(0, FINGERPRINT_LENGTH);
}

function countWords(normalized: string): number {
  return normalized.length === 0 ? 0 : normalized.split(' ').length;
}

export interface WordToken {
  word: string;
  start: number;
  end: number;
}

export function tokenizeWords(text: string): WordToken[] {
  const nonSpace = /\S+/g;
  const out: WordToken[] = [];
  for (const m of text.matchAll(nonSpace)) {
    out.push({ word: m[0], start: m.index, end: m.index + m[0].length });
  }
  return out;
}

function compareById<T extends { id: string }>(a: T, b: T): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function dedupeById<T extends { id: string }>(items: readonly T[]): T[] {
  const byId = new Map<string, T>();
  for (const it of items) if (!byId.has(it.id)) byId.set(it.id, it);
  return [...byId.values()].sort(compareById);
}

// ---------------------------------------------------------------------------
// Indexing
// ---------------------------------------------------------------------------

export function precedentId(disposition: PrecedentEntry['disposition'], caseKey: string, fp: string): string {
  return 'prec-' + sha256Hex(`${disposition}|${caseKey}|${fp}`).slice(0, 16);
}

export function buildPrecedentEntries(input: {
  caseKey: string;
  releasedAt: string;
  records: readonly ResponsiveRecord[];
  redactions: readonly RedactionItem[];
  hashKey: string;
}): PrecedentEntry[] {
  const { caseKey, releasedAt, records, redactions } = input;
  const digest = createKeyedDigester(input.hashKey);
  const entries: PrecedentEntry[] = [];
  const recordIds = new Set(records.map((r) => r.recordId));

  for (const r of redactions) {
    if (r.humanDecision !== 'UPHELD' || !recordIds.has(r.recordId)) continue;
    const normalized = normalizePrecedentText(r.exactQuote);
    if (normalized.length === 0) continue;
    const fp = fingerprintNormalized(digest, normalized);
    entries.push({
      id: precedentId('UPHELD_REDACTION', caseKey, fp),
      fingerprint: fp,
      disposition: 'UPHELD_REDACTION',
      caseKey,
      releasedAt,
      exemptionCode: r.exemptionCode,
      rationale: r.rationale,
      wordCount: countWords(normalized)
    });
  }

  const sentenceBreak = /(?<=[.!?])\s+/;
  for (const record of records) {
    const projected = projectRedactedRecord(record, redactions);
    for (const paragraph of projected.paragraphs) {
      for (const segment of paragraph.segments) {
        if (segment.kind !== 'TEXT') continue;
        for (const sentence of segment.text.split(sentenceBreak)) {
          const normalized = normalizePrecedentText(sentence);
          if (normalized.length < MIN_RELEASED_SENTENCE_LENGTH) continue;
          const fp = fingerprintNormalized(digest, normalized);
          entries.push({
            id: precedentId('RELEASED_UNREDACTED', caseKey, fp),
            fingerprint: fp,
            disposition: 'RELEASED_UNREDACTED',
            caseKey,
            releasedAt,
            wordCount: countWords(normalized),
            normalizedText: normalized
          });
        }
      }
    }
  }
  return dedupeById(entries);
}

// ---------------------------------------------------------------------------
// Conflict detection
// ---------------------------------------------------------------------------

export function conflictId(parts: {
  type: PrecedentConflict['type'];
  caseKey: string;
  recordId: string;
  paragraphId: string;
  start: number;
  end: number;
  precedentCaseKey: string;
  precedentFingerprint: string;
}): string {
  return (
    'conf-' +
    sha256Hex(
      `${parts.type}|${parts.caseKey}|${parts.recordId}|${parts.paragraphId}|${parts.start}|${parts.end}|${parts.precedentCaseKey}|${parts.precedentFingerprint}`
    ).slice(0, 16)
  );
}

function isCovered(spans: readonly RedactedSpan[], start: number, end: number): boolean {
  return spans.some((s) => s.start <= start && end <= s.end);
}

/** Narrows a matched token window to the characters that survive outer-punctuation stripping. */
function preciseRange(text: string, start: number, end: number): { start: number; end: number } {
  const bounds = outerPunctuationBounds(text.slice(start, end));
  return { start: start + bounds.start, end: start + bounds.end };
}

export function detectConflicts(input: {
  caseKey: string;
  records: readonly ResponsiveRecord[];
  redactions: readonly RedactionItem[];
  precedents: readonly PrecedentEntry[];
  nowIso: string;
  hashKey: string;
}): PrecedentConflict[] {
  const { caseKey, records, redactions, nowIso } = input;
  const digest = createKeyedDigester(input.hashKey);
  const foreign = input.precedents.filter((p) => p.caseKey !== caseKey);
  const released = foreign.filter((p) => p.disposition === 'RELEASED_UNREDACTED');
  const releasedByFp = new Map<string, PrecedentEntry[]>();
  for (const p of released) {
    const list = releasedByFp.get(p.fingerprint);
    if (list === undefined) releasedByFp.set(p.fingerprint, [p]);
    else list.push(p);
  }

  const conflicts: PrecedentConflict[] = [];
  const newConflict = (c: Omit<PrecedentConflict, 'id' | 'status' | 'acknowledged' | 'detectedAt'>): PrecedentConflict => ({
    ...c,
    id: conflictId({
      type: c.type,
      caseKey: c.caseKey,
      recordId: c.recordId,
      paragraphId: c.paragraphId,
      start: c.startOffset,
      end: c.endOffset,
      precedentCaseKey: c.precedentCaseKey,
      precedentFingerprint: c.precedentFingerprint
    }),
    status: 'ACTIVE',
    acknowledged: false,
    detectedAt: nowIso
  });

  // Public-Domain Waiver: proposing or upholding a redaction of text another case released.
  for (const r of redactions) {
    if (r.humanDecision !== 'PENDING' && r.humanDecision !== 'UPHELD') continue;
    const normalized = normalizePrecedentText(r.exactQuote);
    if (normalized.length === 0) continue;
    const fp = fingerprintNormalized(digest, normalized);
    const matched = new Map<string, PrecedentEntry>();
    for (const p of releasedByFp.get(fp) ?? []) matched.set(p.id, p);
    if (normalized.length >= MIN_WAIVER_SUBSTRING_LENGTH) {
      for (const p of released) {
        if (p.normalizedText !== undefined && p.normalizedText.includes(normalized)) matched.set(p.id, p);
      }
    }
    for (const p of matched.values()) {
      conflicts.push(
        newConflict({
          type: 'WAIVER_WARNING',
          caseKey,
          recordId: r.recordId,
          paragraphId: r.paragraphId,
          startOffset: r.startOffset,
          endOffset: r.endOffset,
          redactionId: r.id,
          precedentCaseKey: p.caseKey,
          precedentFingerprint: p.fingerprint
        })
      );
    }
  }

  // Exemption Consistency: text another case withheld appears here without an upheld redaction.
  const upheldByWordCount = new Map<number, Map<string, PrecedentEntry[]>>();
  for (const p of foreign) {
    if (p.disposition !== 'UPHELD_REDACTION') continue;
    if (!Number.isInteger(p.wordCount) || p.wordCount < 1 || p.wordCount > MAX_CONSISTENCY_WINDOW_WORDS) continue;
    let byFp = upheldByWordCount.get(p.wordCount);
    if (byFp === undefined) {
      byFp = new Map();
      upheldByWordCount.set(p.wordCount, byFp);
    }
    const list = byFp.get(p.fingerprint);
    if (list === undefined) byFp.set(p.fingerprint, [p]);
    else list.push(p);
  }

  if (upheldByWordCount.size > 0) {
    const windowSizes = [...upheldByWordCount.keys()].sort((a, b) => a - b);
    // Natural text repeats short phrases constantly, and each window costs one HMAC.
    // Call-local and size-capped, so memory stays bounded and no state outlives the call.
    const fingerprintMemo = new Map<string, string>();
    const windowFingerprint = (normalized: string): string => {
      const known = fingerprintMemo.get(normalized);
      if (known !== undefined) return known;
      const fp = fingerprintNormalized(digest, normalized);
      if (fingerprintMemo.size < FINGERPRINT_MEMO_LIMIT) fingerprintMemo.set(normalized, fp);
      return fp;
    };
    for (const record of records) {
      const spansByParagraph = computeUpheldSpans(record, redactions);
      for (const paragraph of record.paragraphs) {
        const tokens = tokenizeWords(paragraph.text);
        const folded = tokens.map((t) => sanitizeText(t.word).toLowerCase());
        const spans = spansByParagraph.get(paragraph.id) ?? [];
        for (const w of windowSizes) {
          const byFp = upheldByWordCount.get(w);
          if (byFp === undefined) continue;
          for (let i = 0; i + w <= tokens.length; i += 1) {
            const normalized = stripOuterPunctuation(folded.slice(i, i + w).join(' '));
            if (normalized.length === 0) continue;
            const hits = byFp.get(windowFingerprint(normalized));
            if (hits === undefined) continue;
            const first = tokens[i];
            const last = tokens[i + w - 1];
            if (first === undefined || last === undefined) continue;
            const range = preciseRange(paragraph.text, first.start, last.end);
            if (isCovered(spans, range.start, range.end)) continue;
            for (const p of hits) {
              const conflict: Omit<PrecedentConflict, 'id' | 'status' | 'acknowledged' | 'detectedAt'> = {
                type: 'CONSISTENCY_CONFLICT',
                caseKey,
                recordId: record.recordId,
                paragraphId: paragraph.id,
                startOffset: range.start,
                endOffset: range.end,
                precedentCaseKey: p.caseKey,
                precedentFingerprint: p.fingerprint
              };
              if (p.exemptionCode !== undefined) conflict.precedentExemptionCode = p.exemptionCode;
              conflicts.push(newConflict(conflict));
            }
          }
        }
      }
    }
  }

  return dedupeById(conflicts);
}

// ---------------------------------------------------------------------------
// Ledger
// ---------------------------------------------------------------------------

/**
 * Re-detected ids keep acknowledgment fields and are ACTIVE; ids no longer
 * detected become RESOLVED (resolvedAt set once). Conflicts are never deleted.
 */
export function mergeConflictLedger(
  existing: readonly PrecedentConflict[],
  detected: readonly PrecedentConflict[],
  nowIso: string
): PrecedentConflict[] {
  const existingById = new Map(existing.map((c) => [c.id, c] as const));
  const detectedIds = new Set<string>();
  const out: PrecedentConflict[] = [];

  for (const d of detected) {
    if (detectedIds.has(d.id)) continue;
    detectedIds.add(d.id);
    const prior = existingById.get(d.id);
    if (prior === undefined) {
      out.push({ ...d, status: 'ACTIVE' });
      continue;
    }
    const next: PrecedentConflict = { ...prior, status: 'ACTIVE' };
    delete next.resolvedAt;
    out.push(next);
  }

  for (const e of existing) {
    if (detectedIds.has(e.id)) continue;
    if (e.status === 'RESOLVED') out.push(e);
    else out.push({ ...e, status: 'RESOLVED', resolvedAt: e.resolvedAt ?? nowIso });
  }
  return dedupeById(out);
}

export function acknowledgeConflict(
  conflict: PrecedentConflict,
  ack: { note: string; actorAccountId: string; nowIso: string }
): PrecedentConflict {
  validateAcknowledgmentNote(ack.note);
  return {
    ...conflict,
    acknowledged: true,
    acknowledgmentNote: ack.note.trim(),
    acknowledgedBy: ack.actorAccountId,
    acknowledgedAt: ack.nowIso
  };
}
