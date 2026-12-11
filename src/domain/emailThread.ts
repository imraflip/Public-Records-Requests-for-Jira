/**
 * Email thread splitting: one pasted or uploaded thread becomes ordered messages with
 * quoted repeats removed, and then the record text the normalizer turns into paragraphs.
 * Pure and linear in the input: no regex here can backtrack across a long line.
 */
import { normalizePrecedentText, sanitizeText, splitIntoBlocks } from './normalizer';

export interface EmailHeaderFields {
  from?: string;
  to?: string;
  cc?: string;
  sent?: string;
  subject?: string;
}

export interface EmailMessage extends EmailHeaderFields {
  paragraphs: string[];
}

export interface EmailThreadSplit {
  /** Oldest first: `Message 1` is the oldest message. */
  messages: EmailMessage[];
  removedRepeatedParagraphs: number;
  removedQuotedLines: number;
}

type HeaderField = keyof EmailHeaderFields;

const HEADER_NAMES: Readonly<Record<string, HeaderField>> = Object.freeze({
  from: 'from',
  sent: 'sent',
  date: 'sent',
  to: 'to',
  cc: 'cc',
  subject: 'subject'
});

/** Longest line still read as an `On ..., ... wrote:` attribution; longer lines are body text. */
const MAX_ATTRIBUTION_LENGTH = 1_000;
/** Longest second line of an attribution that a mail client wrapped onto two lines. */
const MAX_WRAPPED_TAIL_LENGTH = 200;

/** Collapses runs of whitespace so a header value always stays on one line. */
export function cleanHeaderValue(v: string): string {
  const ws = /\s+/g;
  return sanitizeText(v).replace(ws, ' ').trim();
}

function setField(fields: EmailHeaderFields, field: HeaderField, raw: string): void {
  const v = cleanHeaderValue(raw);
  if (v.length > 0 && fields[field] === undefined) fields[field] = v;
}

/** Drops empty header values so absent and blank fields look the same. */
export function cleanHeaderFields(fields: EmailHeaderFields | undefined): EmailHeaderFields {
  const out: EmailHeaderFields = {};
  if (fields === undefined) return out;
  for (const key of ['from', 'to', 'cc', 'sent', 'subject'] as const) {
    const v = fields[key];
    if (typeof v === 'string') setField(out, key, v);
  }
  return out;
}

function headerLine(line: string): { field: HeaderField; value: string } | null {
  const pattern = /^[ \t]*(from|sent|date|to|cc|subject)[ \t]*:(.*)$/i;
  const m = pattern.exec(line);
  if (m === null) return null;
  const field = HEADER_NAMES[(m[1] ?? '').toLowerCase()];
  return field === undefined ? null : { field, value: m[2] ?? '' };
}

/**
 * The run of header lines starting at `i`. It is a message boundary when it holds `From:`
 * and at least one other field. `end` is the first line after the run either way, so a
 * caller that rejects the run can skip it whole and stay linear.
 */
function headerRunAt(lines: readonly string[], i: number): { fields: EmailHeaderFields; boundary: boolean; end: number } {
  const fields: EmailHeaderFields = {};
  const seen = new Set<HeaderField>();
  let j = i;
  while (j < lines.length) {
    const h = headerLine(lines[j] ?? '');
    if (h === null) break;
    seen.add(h.field);
    setField(fields, h.field, h.value);
    j += 1;
  }
  return { fields, boundary: seen.has('from') && seen.size >= 2, end: j };
}

/** `On <date>, <name> wrote:` split at the last comma, or null. */
function parseAttribution(line: string): EmailHeaderFields | null {
  const t = line.trim();
  if (t.length > MAX_ATTRIBUTION_LENGTH) return null;
  const lower = t.toLowerCase();
  const tail = ' wrote:';
  if (lower.slice(0, 3) !== 'on ' || lower.slice(-tail.length) !== tail) return null;
  const inner = t.slice(3, t.length - tail.length);
  const comma = inner.lastIndexOf(',');
  if (comma === -1) return null;
  const fields: EmailHeaderFields = {};
  setField(fields, 'sent', inner.slice(0, comma));
  setField(fields, 'from', inner.slice(comma + 1));
  return fields.sent !== undefined && fields.from !== undefined ? fields : null;
}

/** An attribution on line `i`, or wrapped over lines `i` and `i + 1`. */
function attributionAt(lines: readonly string[], i: number): { fields: EmailHeaderFields; end: number } | null {
  const line = lines[i] ?? '';
  const single = parseAttribution(line);
  if (single !== null) return { fields: single, end: i + 1 };
  if (line.trim().toLowerCase().slice(0, 3) !== 'on ') return null;
  const next = (lines[i + 1] ?? '').trim();
  if (next.length === 0 || next.length > MAX_WRAPPED_TAIL_LENGTH || next.toLowerCase().slice(-6) !== 'wrote:') return null;
  const joined = parseAttribution(`${line.trim()} ${next}`);
  return joined === null ? null : { fields: joined, end: i + 2 };
}

/** `-----Original Message-----`, `---------- Forwarded message ---------` or an underscore rule. */
function isSeparatorLine(line: string): boolean {
  const t = line.trim();
  if (t.length < 2 || t.length > 80) return false;
  const rule = /^[-_]{2,}$/;
  if (rule.test(t)) return true;
  const labelled = /^-{2,} ?(?:original|forwarded) message ?-{2,}$/i;
  return labelled.test(t);
}

/** Removes the separator line (and the blank lines after it) that introduces a header block. */
function dropTrailingSeparator(lines: string[]): void {
  let k = lines.length - 1;
  while (k >= 0 && (lines[k] ?? '').trim().length === 0) k -= 1;
  if (k >= 0 && isSeparatorLine(lines[k] ?? '')) lines.length = k;
}

/**
 * Splits a thread into messages. Text before the first boundary is the newest message and
 * takes `newest` as its header fields (the `.eml` headers; empty for a paste). Lines that
 * start with `>` are dropped and counted. A paragraph that already appeared in an older
 * message (compared with `normalizePrecedentText`) is dropped from the newer one and
 * counted. Messages left without paragraphs are dropped.
 */
export function splitEmailThread(text: string, newest?: EmailHeaderFields): EmailThreadSplit {
  const crlf = /\r\n?/g;
  const quoted = /^[ \t]*>/;
  const rawLines = sanitizeText(text).replace(crlf, '\n').split('\n');

  let removedQuotedLines = 0;
  const lines: string[] = [];
  for (const line of rawLines) {
    if (quoted.test(line)) removedQuotedLines += 1;
    else lines.push(line);
  }

  const segments: Array<{ fields: EmailHeaderFields; lines: string[] }> = [{ fields: cleanHeaderFields(newest), lines: [] }];
  let current = segments[0]!;
  let i = 0;
  while (i < lines.length) {
    const run = headerRunAt(lines, i);
    if (run.boundary) {
      dropTrailingSeparator(current.lines);
      current = { fields: run.fields, lines: [] };
      segments.push(current);
      i = run.end;
      continue;
    }
    if (run.end > i) {
      for (let k = i; k < run.end; k += 1) current.lines.push(lines[k] ?? '');
      i = run.end;
      continue;
    }
    const attribution = attributionAt(lines, i);
    if (attribution !== null) {
      current = { fields: attribution.fields, lines: [] };
      segments.push(current);
      i = attribution.end;
      continue;
    }
    current.lines.push(lines[i] ?? '');
    i += 1;
  }

  let removedRepeatedParagraphs = 0;
  const seenInOlder = new Set<string>();
  const messages: EmailMessage[] = [];
  for (const segment of [...segments].reverse()) {
    const kept: string[] = [];
    const folded: string[] = [];
    for (const paragraph of splitIntoBlocks(segment.lines.join('\n'))) {
      const key = normalizePrecedentText(paragraph);
      if (key.length > 0 && seenInOlder.has(key)) {
        removedRepeatedParagraphs += 1;
        continue;
      }
      kept.push(paragraph);
      if (key.length > 0) folded.push(key);
    }
    for (const key of folded) seenInOlder.add(key);
    if (kept.length > 0) messages.push({ ...segment.fields, paragraphs: kept });
  }
  return { messages, removedRepeatedParagraphs, removedQuotedLines };
}

/** `Message 1 | From: X | To: Y | Cc: Z | Date: D | Subject: S`, leaving out missing fields. */
export function emailHeaderParagraph(message: EmailHeaderFields, index: number): string {
  const parts = [`Message ${index + 1}`];
  if (message.from !== undefined) parts.push(`From: ${message.from}`);
  if (message.to !== undefined) parts.push(`To: ${message.to}`);
  if (message.cc !== undefined) parts.push(`Cc: ${message.cc}`);
  if (message.sent !== undefined) parts.push(`Date: ${message.sent}`);
  if (message.subject !== undefined) parts.push(`Subject: ${message.subject}`);
  return parts.join(' | ');
}

/** The saved record body: per message one header paragraph, then its paragraphs. */
export function emailThreadToRecordText(messages: readonly EmailMessage[]): string {
  const blocks: string[] = [];
  messages.forEach((m, index) => {
    blocks.push(emailHeaderParagraph(m, index));
    blocks.push(...m.paragraphs);
  });
  return blocks.join('\n\n');
}

/** The newest message's subject, else the newest subject in the thread. */
export function newestSubject(messages: readonly EmailMessage[]): string | undefined {
  for (let k = messages.length - 1; k >= 0; k -= 1) {
    const s = messages[k]?.subject;
    if (s !== undefined && s.length > 0) return s;
  }
  return undefined;
}
