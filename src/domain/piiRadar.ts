/**
 * Deterministic PII Pre-Screen Radar. Pure, synchronous pattern matching with
 * Luhn and digit post-validation. No network, no model inference.
 */
import type { Paragraph, PiiFinding, PiiType, ResponsiveRecord } from './types';
import { defaultExemptionForPii } from './exemptions';
import { sha256Hex } from './normalizer';

interface Candidate {
  piiType: PiiType;
  start: number;
  end: number;
}

/** Lower value wins ties after length and start offset. */
const TYPE_PRIORITY: Readonly<Record<PiiType, number>> = Object.freeze({
  SSN: 0,
  PAYMENT_CARD: 1,
  ACCOUNT_NUMBER: 2,
  EMAIL: 3,
  PHONE: 4,
  STREET_ADDRESS: 5
});

const MIN_ACCOUNT_IDENTIFIER_DIGITS = 4;
const CARD_MIN_DIGITS = 13;
const CARD_MAX_DIGITS = 19;

// Patterns are built per call: global regexes carry lastIndex, which is mutable state.
function buildPatterns(): {
  ssn: RegExp;
  email: RegExp;
  phone: RegExp;
  street: RegExp;
  accountAnchored: RegExp;
  card: RegExp;
} {
  return {
    ssn: /\b(?!000|666|9\d{2})\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g,
    // Bounded to the RFC 5321 limits (local part <= 64, domain <= 253, label <= 63) so
    // every start position does constant work: unbounded runs here backtrack quadratically.
    // Sticky: `emailMatches` only tries start positions that sit within reach of an '@'.
    email: /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,63}\b/y,
    phone: /(?<!\w)(?:\+?1[-.\s]?)?(?:\(\d{3}\)|\d{3})[-.\s]\d{3}[-.\s]\d{4}\b/g,
    street:
      /\b\d{1,6}\s+(?:[NSEW]\.?\s+)?[A-Za-z0-9.'-]+(?:\s+[A-Za-z0-9.'-]+){0,4}\s+(?:St|Street|Ave|Avenue|Rd|Road|Blvd|Boulevard|Dr|Drive|Ln|Lane|Ct|Court|Way|Pl|Place|Cir|Circle|Pkwy|Parkway|Ter|Terrace)\.?(?:\s*(?:#|Apt|Suite|Ste|Unit)\s*[A-Za-z0-9-]+)?\b/gi,
    // Anchored account/card identifiers. Each optional delimiter owns the whitespace before
    // it to stay linear-time. Requiring at least one digit in the standard identifier (and
    // restarting after the anchor on any rejected match) prevents compound labels such as
    // "bank account number 000123456789" or "member account # 8842-9910" from swallowing the
    // second anchor word. "Card ending [in] NNNN" also captures 4+ digit card suffixes.
    accountAnchored:
      /(Account|Acct|Routing|Policy|Card|Member|Bank)(?:\s+Ending(?:\s+in)?(?:\s*[:#-])?\s*([A-Z0-9][A-Z0-9-]{3,19})|(?:\s*(?:#|No\.?|Number))?(?:\s*[:#-])?\s*(?=[A-Z0-9-]{0,19}\d)([A-Z0-9][A-Z0-9-]{5,19}))\b/gi,
    card: /\b(?:\d[ -]?){12,18}\d\b/g
  };
}

function countDigits(s: string): number {
  let n = 0;
  for (const ch of s) if (ch >= '0' && ch <= '9') n += 1;
  return n;
}

export function luhnValid(digits: string): boolean {
  if (digits.length === 0) return false;
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    const c = digits.charCodeAt(i) - 48;
    if (c < 0 || c > 9) return false;
    let v = c;
    if (double) {
      v *= 2;
      if (v > 9) v -= 9;
    }
    sum += v;
    double = !double;
  }
  return sum % 10 === 0;
}

const EMAIL_LOCAL_MAX = 64;

/**
 * Same matches, in the same order, as a global scan with the email pattern. A match at
 * `p` has a local part of 1..64 characters that cannot contain '@', so its '@' is the
 * first one after `p` and lies within 64 characters of it. Only those start positions are
 * tried (sticky), so text far from any '@' costs nothing and each '@' costs a bounded
 * number of attempts, where a global scan retries every word boundary in the text.
 */
function emailMatches(text: string, sticky: RegExp): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = [];
  let pos = 0;
  for (;;) {
    const at = text.indexOf('@', pos + 1);
    if (at === -1) break;
    let next = at;
    for (let start = Math.max(pos, at - EMAIL_LOCAL_MAX); start < at; start += 1) {
      sticky.lastIndex = start;
      const m = sticky.exec(text);
      if (m !== null && m[0].length > 0) {
        out.push({ start, end: start + m[0].length });
        next = start + m[0].length;
        break;
      }
    }
    pos = next;
  }
  return out;
}

function collectCandidates(text: string): Candidate[] {
  const p = buildPatterns();
  const out: Candidate[] = [];
  const simple: Array<[PiiType, RegExp]> = [
    ['SSN', p.ssn],
    ['PHONE', p.phone],
    ['STREET_ADDRESS', p.street]
  ];
  for (const [piiType, re] of simple) {
    for (const m of text.matchAll(re)) {
      if (m[0].length === 0) continue;
      out.push({ piiType, start: m.index, end: m.index + m[0].length });
    }
  }
  for (const m of emailMatches(text, p.email)) out.push({ piiType: 'EMAIL', ...m });

  let accMatch = p.accountAnchored.exec(text);
  while (accMatch !== null) {
    const anchor = accMatch[1] ?? '';
    const identifier = accMatch[2] ?? accMatch[3];
    if (identifier === undefined || countDigits(identifier) < MIN_ACCOUNT_IDENTIFIER_DIGITS) {
      p.accountAnchored.lastIndex = accMatch.index + Math.max(1, anchor.length);
    } else {
      const end = accMatch.index + accMatch[0].length;
      out.push({ piiType: 'ACCOUNT_NUMBER', start: end - identifier.length, end });
    }
    accMatch = p.accountAnchored.exec(text);
  }

  for (const m of text.matchAll(p.card)) {
    const nonDigit = /\D/g;
    const digits = m[0].replace(nonDigit, '');
    if (digits.length < CARD_MIN_DIGITS || digits.length > CARD_MAX_DIGITS) continue;
    if (!luhnValid(digits)) continue;
    out.push({ piiType: 'PAYMENT_CARD', start: m.index, end: m.index + m[0].length });
  }
  return out;
}

/**
 * Longer span wins, then earlier start, then type priority. Output is sorted by start.
 * Accepted spans are disjoint, so an occupancy map answers "overlaps anything accepted?"
 * Each pattern's matches are non-overlapping, so the total span length checked is bounded
 * by (pattern count x text length): linear, where a pairwise check is quadratic.
 */
function dedupeOverlaps(candidates: readonly Candidate[], textLength: number): Candidate[] {
  const ranked = [...candidates].sort((a, b) => {
    const lenDiff = b.end - b.start - (a.end - a.start);
    if (lenDiff !== 0) return lenDiff;
    if (a.start !== b.start) return a.start - b.start;
    return TYPE_PRIORITY[a.piiType] - TYPE_PRIORITY[b.piiType];
  });
  const occupied = new Uint8Array(textLength);
  const accepted: Candidate[] = [];
  for (const c of ranked) {
    let free = true;
    for (let i = c.start; i < c.end; i += 1) {
      if (occupied[i] === 1) {
        free = false;
        break;
      }
    }
    if (!free) continue;
    occupied.fill(1, c.start, c.end);
    accepted.push(c);
  }
  return accepted.sort((a, b) => a.start - b.start || a.end - b.end);
}

export function findingId(recordId: string, paragraphId: string, piiType: PiiType, startOffset: number, endOffset: number): string {
  return 'pii-' + sha256Hex(`${recordId}|${paragraphId}|${piiType}|${startOffset}|${endOffset}`).slice(0, 16);
}

export function scanParagraph(input: { recordId: string; paragraph: Paragraph }): PiiFinding[] {
  const { recordId, paragraph } = input;
  const text = paragraph.text;
  return dedupeOverlaps(collectCandidates(text), text.length).map((c) => ({
    id: findingId(recordId, paragraph.id, c.piiType, c.start, c.end),
    recordId,
    paragraphId: paragraph.id,
    piiType: c.piiType,
    exactQuote: text.slice(c.start, c.end),
    startOffset: c.start,
    endOffset: c.end,
    suggestedExemptionCode: defaultExemptionForPii(c.piiType),
    status: 'DETECTED'
  }));
}

export function scanRecord(record: ResponsiveRecord): PiiFinding[] {
  return record.paragraphs.flatMap((paragraph) => scanParagraph({ recordId: record.recordId, paragraph }));
}

function paragraphOrdinal(paragraphId: string): number {
  const n = Number(paragraphId.slice(2));
  return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
}

function compareFindings(a: PiiFinding, b: PiiFinding): number {
  if (a.recordId !== b.recordId) return a.recordId < b.recordId ? -1 : 1;
  const pa = paragraphOrdinal(a.paragraphId);
  const pb = paragraphOrdinal(b.paragraphId);
  if (pa !== pb) return pa - pb;
  if (a.startOffset !== b.startOffset) return a.startOffset - b.startOffset;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Merges a fresh scan into the stored ledger: matching ids keep their stored
 * status and resolution fields, new ids enter as DETECTED, unresolved ids that
 * vanished are dropped, and resolved ids are always retained.
 */
export function mergeRescan(existing: readonly PiiFinding[], fresh: readonly PiiFinding[]): PiiFinding[] {
  const existingById = new Map(existing.map((f) => [f.id, f] as const));
  const freshIds = new Set(fresh.map((f) => f.id));
  const merged: PiiFinding[] = [];
  for (const f of fresh) {
    const prior = existingById.get(f.id);
    merged.push(prior !== undefined ? prior : { ...f, status: 'DETECTED' });
  }
  for (const e of existing) {
    if (!freshIds.has(e.id) && e.status !== 'DETECTED') merged.push(e);
  }
  const seen = new Set<string>();
  return merged.filter((f) => (seen.has(f.id) ? false : (seen.add(f.id), true))).sort(compareFindings);
}
