/**
 * Standalone preview mirror of the server's email thread splitting, so the local preview
 * shows the same cards and counts as a real site. A parity test runs both on the same
 * fixtures. Real sites never use this file: the server prepares every email.
 */
import type { IngestPreviewMessage } from '../types/contracts';
import { sanitizeText } from '../utils/redactionProjection';

interface HeaderFields {
  from?: string;
  to?: string;
  cc?: string;
  sent?: string;
  subject?: string;
}

export interface StandaloneEmailSplit {
  messages: Array<HeaderFields & { paragraphs: string[] }>;
  removedRepeatedParagraphs: number;
  removedQuotedLines: number;
}

const FIELD_BY_NAME: Record<string, keyof HeaderFields> = { from: 'from', sent: 'sent', date: 'sent', to: 'to', cc: 'cc', subject: 'subject' };

function clean(v: string): string {
  return sanitizeText(v).replace(/\s+/g, ' ').trim();
}

function setField(fields: HeaderFields, field: keyof HeaderFields, raw: string): void {
  const v = clean(raw);
  if (v.length > 0 && fields[field] === undefined) fields[field] = v;
}

function blocks(text: string): string[] {
  return text
    .replace(/\r\n?/g, '\n')
    .split(/\n(?:[ \t]*\n)+/)
    .map((b) => b.trim())
    .filter((b) => b.length > 0);
}

function foldForRepeat(t: string): string {
  return sanitizeText(t)
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/^[\s\p{P}\p{S}]+/u, '')
    .replace(/[\s\p{P}\p{S}]+$/u, '')
    .trim();
}

function parseAttribution(line: string): HeaderFields | null {
  const t = line.trim();
  if (t.length > 1000) return null;
  const lower = t.toLowerCase();
  if (lower.slice(0, 3) !== 'on ' || lower.slice(-7) !== ' wrote:') return null;
  const inner = t.slice(3, t.length - 7);
  const comma = inner.lastIndexOf(',');
  if (comma === -1) return null;
  const fields: HeaderFields = {};
  setField(fields, 'sent', inner.slice(0, comma));
  setField(fields, 'from', inner.slice(comma + 1));
  return fields.sent !== undefined && fields.from !== undefined ? fields : null;
}

function isSeparator(line: string): boolean {
  const t = line.trim();
  if (t.length < 2 || t.length > 80) return false;
  return /^[-_]{2,}$/.test(t) || /^-{2,} ?(?:original|forwarded) message ?-{2,}$/i.test(t);
}

export function splitEmailThreadStandalone(text: string, newest: HeaderFields = {}): StandaloneEmailSplit {
  let removedQuotedLines = 0;
  const lines: string[] = [];
  for (const line of sanitizeText(text).replace(/\r\n?/g, '\n').split('\n')) {
    if (/^[ \t]*>/.test(line)) removedQuotedLines += 1;
    else lines.push(line);
  }
  const first: HeaderFields = {};
  for (const key of ['from', 'to', 'cc', 'sent', 'subject'] as const) {
    const v = newest[key];
    if (v !== undefined) setField(first, key, v);
  }
  const segments: Array<{ fields: HeaderFields; lines: string[] }> = [{ fields: first, lines: [] }];
  let current = segments[0]!;
  let i = 0;
  while (i < lines.length) {
    const fields: HeaderFields = {};
    const seen = new Set<string>();
    let j = i;
    for (;;) {
      const m = /^[ \t]*(from|sent|date|to|cc|subject)[ \t]*:(.*)$/i.exec(lines[j] ?? '');
      if (j >= lines.length || m === null) break;
      const field = FIELD_BY_NAME[(m[1] ?? '').toLowerCase()]!;
      seen.add(field);
      setField(fields, field, m[2] ?? '');
      j += 1;
    }
    if (seen.has('from') && seen.size >= 2) {
      let k = current.lines.length - 1;
      while (k >= 0 && (current.lines[k] ?? '').trim().length === 0) k -= 1;
      if (k >= 0 && isSeparator(current.lines[k] ?? '')) current.lines.length = k;
      current = { fields, lines: [] };
      segments.push(current);
      i = j;
      continue;
    }
    if (j > i) {
      current.lines.push(...lines.slice(i, j));
      i = j;
      continue;
    }
    const line = lines[i] ?? '';
    let attribution = parseAttribution(line);
    let end = i + 1;
    if (attribution === null && line.trim().toLowerCase().slice(0, 3) === 'on ') {
      const next = (lines[i + 1] ?? '').trim();
      if (next.length > 0 && next.length <= 200 && next.toLowerCase().slice(-6) === 'wrote:') {
        attribution = parseAttribution(`${line.trim()} ${next}`);
        end = i + 2;
      }
    }
    if (attribution !== null) {
      current = { fields: attribution, lines: [] };
      segments.push(current);
      i = end;
      continue;
    }
    current.lines.push(line);
    i += 1;
  }

  let removedRepeatedParagraphs = 0;
  const seen = new Set<string>();
  const messages: StandaloneEmailSplit['messages'] = [];
  for (const segment of [...segments].reverse()) {
    const kept: string[] = [];
    const keys: string[] = [];
    for (const paragraph of blocks(segment.lines.join('\n'))) {
      const key = foldForRepeat(paragraph);
      if (key.length > 0 && seen.has(key)) {
        removedRepeatedParagraphs += 1;
        continue;
      }
      kept.push(paragraph);
      if (key.length > 0) keys.push(key);
    }
    for (const key of keys) seen.add(key);
    if (kept.length > 0) messages.push({ ...segment.fields, paragraphs: kept });
  }
  return { messages, removedRepeatedParagraphs, removedQuotedLines };
}

export function headerParagraphStandalone(m: HeaderFields, index: number): string {
  const parts = [`Message ${index + 1}`];
  if (m.from !== undefined) parts.push(`From: ${m.from}`);
  if (m.to !== undefined) parts.push(`To: ${m.to}`);
  if (m.cc !== undefined) parts.push(`Cc: ${m.cc}`);
  if (m.sent !== undefined) parts.push(`Date: ${m.sent}`);
  if (m.subject !== undefined) parts.push(`Subject: ${m.subject}`);
  return parts.join(' | ');
}

export function previewMessagesStandalone(split: StandaloneEmailSplit): IngestPreviewMessage[] {
  return split.messages.map((m, i) => ({ ...m, headerParagraph: headerParagraphStandalone(m, i), paragraphs: [...m.paragraphs] }));
}

/** Record paragraphs: per message the header paragraph, then its paragraphs. */
export function recordParagraphsStandalone(split: StandaloneEmailSplit): string[] {
  return split.messages.flatMap((m, i) => [headerParagraphStandalone(m, i), ...m.paragraphs]);
}

/**
 * Minimal `.eml` reader for the preview only: unfolded top-level headers and the body after
 * the first blank line, for plain single-part messages. A real site parses MIME on the server.
 */
export function readEmlStandalone(raw: string): { fields: HeaderFields; body: string } {
  const text = raw.replace(/\r\n?/g, '\n');
  const split = text.indexOf('\n\n');
  const head = split === -1 ? text : text.slice(0, split);
  const body = split === -1 ? '' : text.slice(split + 2);
  const fields: HeaderFields = {};
  const unfolded = head.replace(/\n[ \t]+/g, ' ');
  for (const line of unfolded.split('\n')) {
    const m = /^(from|to|cc|date|subject):(.*)$/i.exec(line);
    if (m === null) continue;
    const field = FIELD_BY_NAME[(m[1] ?? '').toLowerCase()];
    if (field !== undefined) setField(fields, field, m[2] ?? '');
  }
  return { fields, body };
}

/** Same text as the server demo's sample email (a parity test keeps them equal). */
export const STANDALONE_DEMO_EMAIL_THREAD = [
  'Thanks, both. Risk will open a claim file for the trailer owner and keep the operator interview notes with it until the review is complete.',
  'Please send any further photographs to claims.desk@cityworks.example so they stay with the claim.',
  '-----Original Message-----',
  'From: Marcus Hale, Fleet Manager\nSent: Tuesday 9:15 AM\nTo: Dana Ortiz, Risk Management Office\nSubject: RE: Plow 14 trailer contact',
  'Dana, plow 14 is out of service until the mirror bracket is replaced. The operator had worked a double shift before the call.',
  'Dispatch confirmed the contact at 2:10 AM on the Route 9 run.',
  '-----Original Message-----',
  'From: Priya Nand, Dispatch\nSent: Tuesday 6:42 AM\nTo: Marcus Hale, Fleet Manager\nSubject: Plow 14 trailer contact',
  'Dispatch confirmed the contact at 2:10 AM on the Route 9 run.',
  'The operator called the dispatch desk at (555) 381-4410 right after the contact and stayed on scene until the trailer owner arrived.'
].join('\n\n');
