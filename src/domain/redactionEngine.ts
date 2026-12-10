/**
 * Verbatim quote verification and leak-closed redacted projection.
 * Redacted segments never carry source text, offsets-to-text, or quote digests.
 */
import type { ExemptionCode, PiiFinding, RedactionItem, ResponsiveRecord } from './types';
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

// ---------------------------------------------------------------------------
// Identical-span reconciliation when a redaction becomes UPHELD
// ---------------------------------------------------------------------------

export interface SpanReconciliationResult {
  findings: PiiFinding[];
  findingsChanged: boolean;
  redactions: RedactionItem[];
  redactionsChanged: boolean;
}

/**
 * When a redaction on a span becomes UPHELD, auto-resolves any still-DETECTED PII
 * findings on the exact same span as COVERED_BY_REDACTION and marks any other
 * PENDING proposals on that exact same span as SUPERSEDED, each with a quote-free
 * audit note.
 */
export function reconcileCoveredSpan(input: {
  upheld: RedactionItem;
  findingsForRecord: readonly PiiFinding[];
  redactionsForRecord: readonly RedactionItem[];
  actorAccountId: string;
  nowIso: string;
}): SpanReconciliationResult {
  const { upheld, findingsForRecord, redactionsForRecord, actorAccountId, nowIso } = input;
  const sameSpan = (item: { recordId: string; paragraphId: string; startOffset: number; endOffset: number }): boolean =>
    item.recordId === upheld.recordId &&
    item.paragraphId === upheld.paragraphId &&
    item.startOffset === upheld.startOffset &&
    item.endOffset === upheld.endOffset;

  let findingsChanged = false;
  const findings = findingsForRecord.map((f): PiiFinding => {
    if (f.status !== 'DETECTED' || !sameSpan(f)) return f;
    findingsChanged = true;
    if (f.id === upheld.sourceFindingId) {
      const next: PiiFinding = {
        ...f,
        status: 'CONVERTED_TO_REDACTION',
        resolvedBy: actorAccountId,
        resolvedAt: nowIso
      };
      delete next.coveredByRedactionId;
      delete next.resolutionNote;
      return next;
    }
    return {
      ...f,
      status: 'COVERED_BY_REDACTION',
      resolvedBy: actorAccountId,
      resolvedAt: nowIso,
      coveredByRedactionId: upheld.id,
      resolutionNote: `Covered by upheld ${upheld.exemptionCode} redaction (${upheld.id}).`
    };
  });

  let redactionsChanged = false;
  const redactions = redactionsForRecord.map((r): RedactionItem => {
    if (r.id === upheld.id || r.humanDecision !== 'PENDING' || !sameSpan(r)) return r;
    redactionsChanged = true;
    return {
      ...r,
      humanDecision: 'SUPERSEDED',
      decidedBy: actorAccountId,
      decidedAt: nowIso,
      supersededByRedactionId: upheld.id,
      decisionNote: `Superseded by upheld ${upheld.exemptionCode} redaction (${upheld.id}).`
    };
  });

  return { findings, findingsChanged, redactions, redactionsChanged };
}

export interface SpanReopenResult extends SpanReconciliationResult {
  reopenedFindingsCount: number;
  reopenedProposalsCount: number;
}

/**
 * When an UPHELD redaction moves to REJECTED, reopens any PII finding it covered or
 * converted and any proposal it superseded unless another UPHELD redaction still covers
 * the exact same span (in which case coverage is re-pointed to that remaining redaction).
 */
export function reopenUncoveredSpan(input: {
  rejected: RedactionItem;
  findingsForRecord: readonly PiiFinding[];
  redactionsForRecord: readonly RedactionItem[];
  actorAccountId: string;
  nowIso: string;
}): SpanReopenResult {
  const { rejected, findingsForRecord, redactionsForRecord, actorAccountId, nowIso } = input;
  const findReplacement = (target: {
    recordId: string;
    paragraphId: string;
    startOffset: number;
    endOffset: number;
  }): RedactionItem | undefined =>
    redactionsForRecord.find(
      (r) =>
        r.id !== rejected.id &&
        r.humanDecision === 'UPHELD' &&
        r.recordId === target.recordId &&
        r.paragraphId === target.paragraphId &&
        r.startOffset === target.startOffset &&
        r.endOffset === target.endOffset
    );

  let findingsChanged = false;
  let reopenedFindingsCount = 0;
  const findings = findingsForRecord.map((f): PiiFinding => {
    const linkedAsCovered = f.status === 'COVERED_BY_REDACTION' && f.coveredByRedactionId === rejected.id;
    const linkedAsConverted =
      f.status === 'CONVERTED_TO_REDACTION' &&
      (f.id === rejected.sourceFindingId || f.coveredByRedactionId === rejected.id);
    if (!linkedAsCovered && !linkedAsConverted) return f;

    findingsChanged = true;
    const replacement = findReplacement(f);
    if (replacement !== undefined) {
      if (replacement.sourceFindingId === f.id) {
        const next: PiiFinding = {
          ...f,
          status: 'CONVERTED_TO_REDACTION',
          resolvedBy: replacement.decidedBy ?? actorAccountId,
          resolvedAt: replacement.decidedAt ?? nowIso
        };
        delete next.coveredByRedactionId;
        delete next.resolutionNote;
        return next;
      }
      return {
        ...f,
        status: 'COVERED_BY_REDACTION',
        resolvedBy: replacement.decidedBy ?? actorAccountId,
        resolvedAt: replacement.decidedAt ?? nowIso,
        coveredByRedactionId: replacement.id,
        resolutionNote: `Covered by upheld ${replacement.exemptionCode} redaction (${replacement.id}).`
      };
    }

    reopenedFindingsCount += 1;
    const reopened: PiiFinding = { ...f, status: 'DETECTED' };
    delete reopened.resolvedBy;
    delete reopened.resolvedAt;
    delete reopened.coveredByRedactionId;
    delete reopened.resolutionNote;
    return reopened;
  });

  let redactionsChanged = false;
  let reopenedProposalsCount = 0;
  const redactions = redactionsForRecord.map((r): RedactionItem => {
    const linkedAsSuperseded =
      r.id !== rejected.id &&
      r.humanDecision === 'SUPERSEDED' &&
      (r.supersededByRedactionId === rejected.id ||
        (r.supersededByRedactionId === undefined &&
          typeof r.decisionNote === 'string' &&
          r.decisionNote.includes(`(${rejected.id})`)));
    if (!linkedAsSuperseded) return r;

    redactionsChanged = true;
    const replacement = findReplacement(r);
    if (replacement !== undefined) {
      return {
        ...r,
        supersededByRedactionId: replacement.id,
        decisionNote: `Superseded by upheld ${replacement.exemptionCode} redaction (${replacement.id}).`
      };
    }

    reopenedProposalsCount += 1;
    const reopened: RedactionItem = { ...r, humanDecision: 'PENDING' };
    delete reopened.decidedBy;
    delete reopened.decidedAt;
    delete reopened.decisionNote;
    delete reopened.supersededByRedactionId;
    return reopened;
  });

  return {
    findings,
    findingsChanged,
    redactions,
    redactionsChanged,
    reopenedFindingsCount,
    reopenedProposalsCount
  };
}
