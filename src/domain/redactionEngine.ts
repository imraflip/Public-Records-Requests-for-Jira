/**
 * Verbatim quote verification and leak-closed redacted projection.
 * Redacted segments never carry source text, offsets-to-text, or quote digests.
 */
import type { ExemptionCode, RedactionItem, ResponsiveRecord } from './types';
import { sanitizeText } from './normalizer';

// ---------------------------------------------------------------------------
// Verbatim verification
// ---------------------------------------------------------------------------

export type VerbatimQuoteResult =
  | { ok: true; startOffset: number; endOffset: number; exactQuote: string }
  | { ok: false; errorCode: 'NON_VERBATIM_QUOTE' | 'EMPTY_QUOTE' | 'OFFSET_MISMATCH' };

/**
 * The incoming quote is sanitized exactly like paragraph text, then compared
 * exactly (no trimming, no case folding). On success the sanitized quote is
 * returned and is the value callers must store as exactQuote.
 */
export function verifyVerbatimQuote(paragraphText: string, exactQuote: string, startOffset?: number): VerbatimQuoteResult {
  const quote = typeof exactQuote === 'string' ? sanitizeText(exactQuote) : '';
  if (quote.trim().length === 0) {
    return { ok: false, errorCode: 'EMPTY_QUOTE' };
  }
  const firstIndex = paragraphText.indexOf(quote);
  if (firstIndex === -1) {
    return { ok: false, errorCode: 'NON_VERBATIM_QUOTE' };
  }
  if (startOffset === undefined) {
    return { ok: true, startOffset: firstIndex, endOffset: firstIndex + quote.length, exactQuote: quote };
  }
  if (
    !Number.isInteger(startOffset) ||
    startOffset < 0 ||
    startOffset + quote.length > paragraphText.length ||
    paragraphText.slice(startOffset, startOffset + quote.length) !== quote
  ) {
    return { ok: false, errorCode: 'OFFSET_MISMATCH' };
  }
  return { ok: true, startOffset, endOffset: startOffset + quote.length, exactQuote: quote };
}

// ---------------------------------------------------------------------------
// Upheld span computation (shared with precedent coverage checks)
// ---------------------------------------------------------------------------

export interface RedactedSpan {
  start: number;
  end: number;
  exemptionCodes: ExemptionCode[];
}

interface RawSpan {
  start: number;
  end: number;
  code: ExemptionCode;
}

function compareCodes(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function mergeSpans(raw: RawSpan[]): RedactedSpan[] {
  const sorted = [...raw].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Array<{ start: number; end: number; codes: Set<ExemptionCode> }> = [];
  for (const s of sorted) {
    const last = merged[merged.length - 1];
    if (last !== undefined && s.start <= last.end) {
      last.end = Math.max(last.end, s.end);
      last.codes.add(s.code);
    } else {
      merged.push({ start: s.start, end: s.end, codes: new Set([s.code]) });
    }
  }
  return merged.map((m) => ({ start: m.start, end: m.end, exemptionCodes: [...m.codes].sort(compareCodes) }));
}

/**
 * Merged UPHELD spans per paragraph id for one record. An upheld item declared
 * on this record covers its declared offsets. Every upheld item in the list,
 * whatever record it was declared on, also covers each verbatim occurrence of
 * its quote in every paragraph of this record (case-wide leak closure).
 * Overlapping or adjacent spans merge.
 */
export function computeUpheldSpans(record: ResponsiveRecord, redactions: readonly RedactionItem[]): Map<string, RedactedSpan[]> {
  const upheld = redactions.filter((r) => r.humanDecision === 'UPHELD');
  const rawByParagraph = new Map<string, RawSpan[]>();
  const add = (paragraphId: string, span: RawSpan): void => {
    const list = rawByParagraph.get(paragraphId);
    if (list === undefined) rawByParagraph.set(paragraphId, [span]);
    else list.push(span);
  };

  for (const item of upheld) {
    const declared = item.recordId === record.recordId ? record.paragraphs.find((p) => p.id === item.paragraphId) : undefined;
    if (
      declared !== undefined &&
      Number.isInteger(item.startOffset) &&
      Number.isInteger(item.endOffset) &&
      item.startOffset >= 0 &&
      item.endOffset > item.startOffset &&
      item.endOffset <= declared.text.length
    ) {
      add(declared.id, { start: item.startOffset, end: item.endOffset, code: item.exemptionCode });
    }
    const quote = item.exactQuote;
    if (typeof quote !== 'string' || quote.length === 0) continue;
    for (const p of record.paragraphs) {
      let idx = p.text.indexOf(quote);
      while (idx !== -1) {
        add(p.id, { start: idx, end: idx + quote.length, code: item.exemptionCode });
        idx = p.text.indexOf(quote, idx + 1);
      }
    }
  }

  const out = new Map<string, RedactedSpan[]>();
  for (const [paragraphId, raw] of rawByParagraph) out.set(paragraphId, mergeSpans(raw));
  return out;
}

// ---------------------------------------------------------------------------
// Projection
// ---------------------------------------------------------------------------

export type ProjectedSegment = { kind: 'TEXT'; text: string } | { kind: 'REDACTED'; exemptionCodes: ExemptionCode[] };

export interface ProjectedParagraph {
  id: string;
  segments: ProjectedSegment[];
  text: string;
}

export interface ProjectedRecord {
  recordId: string;
  paragraphs: ProjectedParagraph[];
}

export function redactionPlaceholder(codes: readonly ExemptionCode[]): string {
  return `[REDACTED - ${codes.join(', ')}]`;
}

export function projectRedactedRecord(record: ResponsiveRecord, redactions: readonly RedactionItem[]): ProjectedRecord {
  const spansByParagraph = computeUpheldSpans(record, redactions);
  const paragraphs = record.paragraphs.map((p): ProjectedParagraph => {
    const spans = spansByParagraph.get(p.id) ?? [];
    const segments: ProjectedSegment[] = [];
    let cursor = 0;
    for (const span of spans) {
      if (span.start > cursor) segments.push({ kind: 'TEXT', text: p.text.slice(cursor, span.start) });
      segments.push({ kind: 'REDACTED', exemptionCodes: [...span.exemptionCodes] });
      cursor = span.end;
    }
    if (cursor < p.text.length) segments.push({ kind: 'TEXT', text: p.text.slice(cursor) });
    const text = segments.map((s) => (s.kind === 'TEXT' ? s.text : redactionPlaceholder(s.exemptionCodes))).join('');
    return { id: p.id, segments, text };
  });
  return { recordId: record.recordId, paragraphs };
}

function compareRecordIds(a: ResponsiveRecord, b: ResponsiveRecord): number {
  return a.recordId < b.recordId ? -1 : a.recordId > b.recordId ? 1 : 0;
}

/** The exact string hashed for redactedOutputHash. */
export function computeRedactedOutputText(records: readonly ResponsiveRecord[], redactions: readonly RedactionItem[]): string {
  return [...records]
    .sort(compareRecordIds)
    .map((record) => {
      const projected = projectRedactedRecord(record, redactions);
      return `## ${record.recordId}\n` + projected.paragraphs.map((p) => `${p.id}: ${p.text}`).join('\n');
    })
    .join('\n\n');
}
