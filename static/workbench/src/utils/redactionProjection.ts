/**
 * Pure browser-safe redaction projection, non-overlapping original-pane highlight
 * segmentation, and client-side quote-leak pre-check helpers.
 *
 * Security invariant: ProjectedSegment for REDACTED spans NEVER stores or emits
 * unredacted source text, exact quotes, or raw character offsets.
 */
import type {
  ExemptionCode,
  PiiFinding,
  RedactionItem,
  ResponsiveRecord
} from '../types/contracts';

const INVISIBLE_CHARS = /[\u200B\u200C\u200D\u2060\uFEFF\u00AD]/g;
const EDGE_PUNCTUATION_OR_SPACE = /^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu;
const MIN_DIGITS_FOR_DIGIT_CHECK = 4;

/**
 * Mirrors backend sanitizeText: Unicode NFC -> strip invisible formatters -> NFC.
 */
export function sanitizeText(input: string): string {
  return input.normalize('NFC').replace(INVISIBLE_CHARS, '').normalize('NFC');
}

/**
 * Mirrors backend normalizePrecedentText for client-side quote-leak pre-checks.
 */
export function normalizeFoldedText(input: string): string {
  return sanitizeText(input)
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(EDGE_PUNCTUATION_OR_SPACE, '');
}

/** UTF-8 byte length using browser TextEncoder (zero Node Buffer usage). */
export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export interface ClientQuoteLeakCheck {
  leaked: boolean;
  reason?: 'FOLDED' | 'DIGITS';
}

/**
 * Client-side pre-check mirroring backend assertNoQuoteLeak. Never returns the
 * quote itself in the result so sensitive strings stay out of error messages.
 */
export function checkClientQuoteLeak(
  freeText: string,
  sensitiveQuotes: readonly string[]
): ClientQuoteLeakCheck {
  const foldedText = normalizeFoldedText(freeText);
  if (foldedText.length === 0) {
    return { leaked: false };
  }
  const textDigits = freeText.replace(/\D+/g, '');
  for (const quote of sensitiveQuotes) {
    const foldedQuote = normalizeFoldedText(quote);
    if (foldedQuote.length > 0 && foldedText.includes(foldedQuote)) {
      return { leaked: true, reason: 'FOLDED' };
    }
    const quoteDigits = quote.replace(/\D+/g, '');
    if (quoteDigits.length >= MIN_DIGITS_FOR_DIGIT_CHECK && textDigits.includes(quoteDigits)) {
      return { leaked: true, reason: 'DIGITS' };
    }
  }
  return { leaked: false };
}

/** Collects active quotes that free-text fields must not reproduce. */
export function collectSensitiveQuotes(
  redactions: readonly RedactionItem[],
  findings: readonly PiiFinding[],
  extra: readonly string[] = []
): string[] {
  return [
    ...redactions
      .filter((r) => r.humanDecision === 'UPHELD' || r.humanDecision === 'PENDING')
      .map((r) => r.exactQuote),
    ...findings.filter((f) => f.status !== 'DISMISSED').map((f) => f.exactQuote),
    ...extra
  ];
}

// ---------------------------------------------------------------------------
// Case-wide upheld span computation (mirrors src/domain/redactionEngine.ts)
// ---------------------------------------------------------------------------

export interface UpheldSpan {
  start: number;
  end: number;
  exemptionCodes: ExemptionCode[];
  redactionIds: string[];
}

interface RawUpheldSpan {
  start: number;
  end: number;
  code: ExemptionCode;
  redactionId: string;
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function mergeUpheldSpans(raw: RawUpheldSpan[]): UpheldSpan[] {
  const sorted = [...raw].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Array<{
    start: number;
    end: number;
    codes: Set<ExemptionCode>;
    ids: Set<string>;
  }> = [];

  for (const span of sorted) {
    const last = merged[merged.length - 1];
    if (last !== undefined && span.start <= last.end) {
      last.end = Math.max(last.end, span.end);
      last.codes.add(span.code);
      last.ids.add(span.redactionId);
    } else {
      merged.push({
        start: span.start,
        end: span.end,
        codes: new Set([span.code]),
        ids: new Set([span.redactionId])
      });
    }
  }

  return merged.map((m) => ({
    start: m.start,
    end: m.end,
    exemptionCodes: [...m.codes].sort(compareLex),
    redactionIds: [...m.ids].sort(compareLex)
  }));
}

/**
 * Computes merged UPHELD spans per paragraph for a single record using case-wide
 * leak closure across all UPHELD redactions in the case.
 */
export function computeUpheldSpans(
  record: ResponsiveRecord,
  allCaseRedactions: readonly RedactionItem[]
): Map<string, UpheldSpan[]> {
  const upheld = allCaseRedactions.filter((r) => r.humanDecision === 'UPHELD');
  const rawByParagraph = new Map<string, RawUpheldSpan[]>();

  const pushSpan = (paragraphId: string, span: RawUpheldSpan): void => {
    const existing = rawByParagraph.get(paragraphId);
    if (existing === undefined) {
      rawByParagraph.set(paragraphId, [span]);
    } else {
      existing.push(span);
    }
  };

  for (const item of upheld) {
    const declaredParagraph =
      item.recordId === record.recordId
        ? record.paragraphs.find((p) => p.id === item.paragraphId)
        : undefined;

    if (
      declaredParagraph !== undefined &&
      Number.isInteger(item.startOffset) &&
      Number.isInteger(item.endOffset) &&
      item.startOffset >= 0 &&
      item.endOffset > item.startOffset &&
      item.endOffset <= declaredParagraph.text.length
    ) {
      pushSpan(declaredParagraph.id, {
        start: item.startOffset,
        end: item.endOffset,
        code: item.exemptionCode,
        redactionId: item.id
      });
    }

    const quote = item.exactQuote;
    if (typeof quote !== 'string' || quote.length === 0) {
      continue;
    }

    for (const paragraph of record.paragraphs) {
      let idx = paragraph.text.indexOf(quote);
      while (idx !== -1) {
        pushSpan(paragraph.id, {
          start: idx,
          end: idx + quote.length,
          code: item.exemptionCode,
          redactionId: item.id
        });
        idx = paragraph.text.indexOf(quote, idx + 1);
      }
    }
  }

  const out = new Map<string, UpheldSpan[]>();
  for (const [paragraphId, list] of rawByParagraph) {
    out.set(paragraphId, mergeUpheldSpans(list));
  }
  return out;
}

// ---------------------------------------------------------------------------
// Leak-free Redacted Projection (exclusively consumed by RedactedPreviewPane)
// ---------------------------------------------------------------------------

export type ProjectedSegment =
  | { kind: 'TEXT'; text: string }
  | {
      kind: 'REDACTED';
      exemptionCodes: ExemptionCode[];
      /** Quantized clamped width hint in ch units (6..42) preserving reading rhythm without exact length leakage. */
      widthCh: number;
      /** Reference IDs used only to display safe decision provenance metadata (never exactQuote). */
      redactionIds: string[];
    };

export interface ProjectedParagraph {
  id: string;
  segments: ProjectedSegment[];
  redactedSpanCount: number;
}

export interface ProjectedRecord {
  recordId: string;
  paragraphs: ProjectedParagraph[];
  totalRedactedSpans: number;
}

function quantizedWidthCh(spanLength: number): number {
  const bucketed = Math.ceil(spanLength / 4) * 4;
  return Math.max(6, Math.min(42, bucketed));
}

/**
 * Produces strictly leak-free redacted segments for RedactedPreviewPane.
 * Upheld source text is discarded here and never passed to the preview DOM.
 */
export function projectRedactedRecord(
  record: ResponsiveRecord,
  allCaseRedactions: readonly RedactionItem[]
): ProjectedRecord {
  const spansByParagraph = computeUpheldSpans(record, allCaseRedactions);
  let totalRedactedSpans = 0;

  const paragraphs = record.paragraphs.map((paragraph): ProjectedParagraph => {
    const spans = spansByParagraph.get(paragraph.id) ?? [];
    const segments: ProjectedSegment[] = [];
    let cursor = 0;

    for (const span of spans) {
      if (span.start > cursor) {
        segments.push({ kind: 'TEXT', text: paragraph.text.slice(cursor, span.start) });
      }
      segments.push({
        kind: 'REDACTED',
        exemptionCodes: [...span.exemptionCodes],
        widthCh: quantizedWidthCh(span.end - span.start),
        redactionIds: [...span.redactionIds]
      });
      totalRedactedSpans += 1;
      cursor = span.end;
    }

    if (cursor < paragraph.text.length) {
      segments.push({ kind: 'TEXT', text: paragraph.text.slice(cursor) });
    }

    return {
      id: paragraph.id,
      segments,
      redactedSpanCount: spans.length
    };
  });

  return {
    recordId: record.recordId,
    paragraphs,
    totalRedactedSpans
  };
}

// ---------------------------------------------------------------------------
// Non-overlapping Original Source Pane inline highlight segmentation
// Priority: Upheld (3) > Pending Rovo Proposal (2) > PII Radar Hit (1)
// ---------------------------------------------------------------------------

export type OriginalSegment =
  | { kind: 'TEXT'; start: number; end: number; text: string }
  | {
      kind: 'UPHELD';
      start: number;
      end: number;
      text: string;
      exemptionCodes: ExemptionCode[];
      redactionIds: string[];
    }
  | {
      kind: 'PENDING_PROPOSAL';
      start: number;
      end: number;
      text: string;
      redaction: RedactionItem;
    }
  | {
      kind: 'PII_HIT';
      start: number;
      end: number;
      text: string;
      finding: PiiFinding;
    };

interface CandidateHighlight {
  priority: 3 | 2 | 1;
  start: number;
  end: number;
  segment: Exclude<OriginalSegment, { kind: 'TEXT' }>;
}

/**
 * Builds non-overlapping inline segments for a paragraph in OriginalSourcePane.
 * Higher priority annotations win overlapping character ranges:
 *   Upheld Redaction > Pending Rovo Proposal > PII Radar Hit.
 */
export function buildOriginalParagraphSegments(
  paragraphText: string,
  upheldSpans: readonly UpheldSpan[],
  pendingProposals: readonly RedactionItem[],
  detectedFindings: readonly PiiFinding[]
): OriginalSegment[] {
  const len = paragraphText.length;
  const candidates: CandidateHighlight[] = [];

  for (const span of upheldSpans) {
    if (span.start >= 0 && span.end > span.start && span.end <= len) {
      candidates.push({
        priority: 3,
        start: span.start,
        end: span.end,
        segment: {
          kind: 'UPHELD',
          start: span.start,
          end: span.end,
          text: paragraphText.slice(span.start, span.end),
          exemptionCodes: span.exemptionCodes,
          redactionIds: span.redactionIds
        }
      });
    }
  }

  for (const proposal of pendingProposals) {
    if (
      proposal.humanDecision === 'PENDING' &&
      proposal.startOffset >= 0 &&
      proposal.endOffset > proposal.startOffset &&
      proposal.endOffset <= len
    ) {
      candidates.push({
        priority: 2,
        start: proposal.startOffset,
        end: proposal.endOffset,
        segment: {
          kind: 'PENDING_PROPOSAL',
          start: proposal.startOffset,
          end: proposal.endOffset,
          text: paragraphText.slice(proposal.startOffset, proposal.endOffset),
          redaction: proposal
        }
      });
    }
  }

  for (const finding of detectedFindings) {
    if (
      finding.status === 'DETECTED' &&
      finding.startOffset >= 0 &&
      finding.endOffset > finding.startOffset &&
      finding.endOffset <= len
    ) {
      candidates.push({
        priority: 1,
        start: finding.startOffset,
        end: finding.endOffset,
        segment: {
          kind: 'PII_HIT',
          start: finding.startOffset,
          end: finding.endOffset,
          text: paragraphText.slice(finding.startOffset, finding.endOffset),
          finding
        }
      });
    }
  }

  // Sort by highest priority first, then earliest start, then longest span.
  candidates.sort(
    (a, b) =>
      b.priority - a.priority ||
      a.start - b.start ||
      b.end - b.start - (a.end - a.start)
  );

  const accepted: CandidateHighlight[] = [];
  for (const cand of candidates) {
    const overlaps = accepted.some((acc) => cand.start < acc.end && cand.end > acc.start);
    if (!overlaps) {
      accepted.push(cand);
    }
  }

  accepted.sort((a, b) => a.start - b.start);

  const out: OriginalSegment[] = [];
  let cursor = 0;
  for (const item of accepted) {
    if (item.start > cursor) {
      out.push({
        kind: 'TEXT',
        start: cursor,
        end: item.start,
        text: paragraphText.slice(cursor, item.start)
      });
    }
    out.push(item.segment);
    cursor = item.end;
  }

  if (cursor < len) {
    out.push({
      kind: 'TEXT',
      start: cursor,
      end: len,
      text: paragraphText.slice(cursor)
    });
  }

  return out;
}
