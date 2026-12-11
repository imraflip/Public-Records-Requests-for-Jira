/**
 * Text and digest primitives plus immutable paragraph normalization.
 * Bottom layer of the domain: imports only ./types and node:crypto.
 */
import { createHash, createHmac } from 'node:crypto';
import type { Paragraph, RecordAttachment, RecordEmailSummary, RecordPart, ResponsiveRecord, SourceType } from './types';
import { DomainError } from './types';

// ---------------------------------------------------------------------------
// Digest primitives (the only place in the codebase that hashes)
// ---------------------------------------------------------------------------

const HASH_KEY_PATTERN = /^[0-9a-f]{64}$/;

export function sha256Hex(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

export function assertHashKey(hashKey: unknown): asserts hashKey is string {
  if (typeof hashKey !== 'string' || !HASH_KEY_PATTERN.test(hashKey)) {
    throw new DomainError('INVALID_HASH_KEY', 'Hash key must be 64 lowercase hexadecimal characters');
  }
}

export function hmacSha256Hex(hashKey: string, s: string): string {
  assertHashKey(hashKey);
  return createHmac('sha256', Buffer.from(hashKey, 'hex')).update(s, 'utf8').digest('hex');
}

/**
 * Validates the key once and returns a keyed digester for hot loops
 * (precedent window fingerprinting). The returned closure holds no shared state.
 */
export function createKeyedDigester(hashKey: string): (s: string) => string {
  assertHashKey(hashKey);
  const keyBytes = Buffer.from(hashKey, 'hex');
  return (s: string) => createHmac('sha256', keyBytes).update(s, 'utf8').digest('hex');
}

// ---------------------------------------------------------------------------
// Text primitives
// ---------------------------------------------------------------------------

/**
 * Unicode NFC plus removal of zero-width and invisible format characters
 * (U+200B, U+200C, U+200D, U+2060, U+FEFF, U+00AD). A final NFC pass makes the
 * transform idempotent when a removed character sat between a base letter and a
 * combining mark.
 */
export function sanitizeText(s: string): string {
  const invisible = /[\u200B\u200C\u200D\u2060\uFEFF\u00AD]/g;
  return s.normalize('NFC').replace(invisible, '').normalize('NFC');
}

/**
 * True for ASCII code units that `[\s\p{P}\p{S}]` matches: the six ASCII whitespace
 * characters and every printable character that is neither a letter nor a digit.
 */
function isAsciiOuterJunk(c: number): boolean {
  return (
    c === 0x20 ||
    (c >= 0x09 && c <= 0x0d) ||
    (c >= 0x21 && c <= 0x2f) ||
    (c >= 0x3a && c <= 0x40) ||
    (c >= 0x5b && c <= 0x60) ||
    (c >= 0x7b && c <= 0x7e)
  );
}

/**
 * Bounds of `s` after dropping leading and trailing runs of whitespace, punctuation and
 * symbol code points. Scans inward from both ends one code point at a time, so the cost
 * is linear: a `[...]+$` suffix regex retries from every position and is quadratic.
 * ASCII code units are classified arithmetically; only non-ASCII code points reach the
 * Unicode property test.
 */
export function outerPunctuationBounds(s: string): { start: number; end: number } {
  const junk = /^[\s\p{P}\p{S}]$/u;
  let start = 0;
  while (start < s.length) {
    const c = s.charCodeAt(start);
    if (c < 0x80) {
      if (!isAsciiOuterJunk(c)) break;
      start += 1;
      continue;
    }
    const cp = s.codePointAt(start) ?? 0;
    const ch = String.fromCodePoint(cp);
    if (!junk.test(ch)) break;
    start += ch.length;
  }
  let end = s.length;
  while (end > start) {
    const low = s.charCodeAt(end - 1);
    if (low < 0x80) {
      if (!isAsciiOuterJunk(low)) break;
      end -= 1;
      continue;
    }
    const high = end - 2 >= start ? s.charCodeAt(end - 2) : 0;
    const width = low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff ? 2 : 1;
    if (!junk.test(s.slice(end - width, end))) break;
    end -= width;
  }
  return { start, end };
}

/** Strips leading/trailing whitespace, punctuation and symbol runs. */
export function stripOuterPunctuation(s: string): string {
  const { start, end } = outerPunctuationBounds(s);
  return s.slice(start, end);
}

/** Case, whitespace and outer-punctuation folded form used for precedent matching and leak checks. */
export function normalizePrecedentText(t: string): string {
  const ws = /\s+/g;
  const folded = sanitizeText(t).trim().toLowerCase().replace(ws, ' ');
  return stripOuterPunctuation(folded).trim();
}

// ---------------------------------------------------------------------------
// Record normalization
// ---------------------------------------------------------------------------

export const MAX_RECORD_BYTES = 102_400;

export interface NormalizeRecordInput {
  recordId: string;
  issueKey: string;
  rawText: string;
  title: string;
  sourceType: SourceType;
  sourceRef: string;
  importedAt: string;
  importedBy: string;
  custodianLabel?: string;
  sourceTitle?: string;
  sourceUrl?: string;
  attachment?: RecordAttachment;
  email?: RecordEmailSummary;
  part?: RecordPart;
}

export type NormalizeRecordResult =
  | { ok: true; record: ResponsiveRecord }
  | { ok: false; errorCode: 'RECORD_EXCEEDS_100KB_LIMIT'; actualBytes: number; maxBytes: 102400 }
  | { ok: false; errorCode: 'EMPTY_RECORD' };

export function formatParagraphId(index: number): string {
  return `P-${String(index + 1).padStart(2, '0')}`;
}

/** Splits sanitized text into trimmed, non-empty blocks. Lines holding only spaces/tabs count as blank. */
export function splitIntoBlocks(text: string): string[] {
  const crlf = /\r\n?/g;
  const blankLineRun = /\n(?:[ \t]*\n)+/;
  return text
    .replace(crlf, '\n')
    .split(blankLineRun)
    .map((b) => b.trim())
    .filter((b) => b.length > 0);
}

export function normalizeRecord(input: NormalizeRecordInput): NormalizeRecordResult {
  if (typeof input.rawText !== 'string') {
    throw new DomainError('INVALID_ARGUMENT', 'rawText must be a string');
  }
  const actualBytes = Buffer.byteLength(input.rawText, 'utf8');
  if (actualBytes > MAX_RECORD_BYTES) {
    return { ok: false, errorCode: 'RECORD_EXCEEDS_100KB_LIMIT', actualBytes, maxBytes: MAX_RECORD_BYTES };
  }

  const blocks = splitIntoBlocks(sanitizeText(input.rawText));
  if (blocks.length === 0) {
    return { ok: false, errorCode: 'EMPTY_RECORD' };
  }

  const paragraphs: Paragraph[] = blocks.map((text, index) =>
    Object.freeze({ id: formatParagraphId(index), index, text, textHash: sha256Hex(text) })
  );

  const record: ResponsiveRecord = {
    recordId: input.recordId,
    issueKey: input.issueKey,
    title: sanitizeText(input.title).trim(),
    sourceType: input.sourceType,
    sourceRef: input.sourceRef,
    importedAt: input.importedAt,
    importedBy: input.importedBy,
    byteLength: actualBytes,
    sourceHash: sha256Hex(blocks.join('\n\n')),
    paragraphs: Object.freeze(paragraphs) as Paragraph[]
  };
  if (input.custodianLabel !== undefined) record.custodianLabel = sanitizeText(input.custodianLabel).trim();
  if (input.sourceTitle !== undefined) record.sourceTitle = sanitizeText(input.sourceTitle).trim();
  if (input.sourceUrl !== undefined) record.sourceUrl = input.sourceUrl;
  if (input.attachment !== undefined) record.attachment = Object.freeze({ ...input.attachment });
  if (input.email !== undefined) record.email = Object.freeze({ ...input.email });
  if (input.part !== undefined) record.part = Object.freeze({ ...input.part });

  return { ok: true, record: Object.freeze(record) };
}

export function deriveRecordId(parts: {
  issueKey: string;
  sourceType: SourceType;
  sourceRef: string;
  importedAt: string;
}): string {
  return 'rec-' + sha256Hex([parts.issueKey, parts.sourceType, parts.sourceRef, parts.importedAt].join('|')).slice(0, 16);
}

// ---------------------------------------------------------------------------
// Confluence storage XHTML -> text (regex tokenizer, no DOM)
// ---------------------------------------------------------------------------

function decodeCodePoint(cp: number): string {
  if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff) || cp === 0) {
    return '\uFFFD';
  }
  return String.fromCodePoint(cp);
}

/** Single-pass entity decoder so `&amp;lt;` decodes to the literal text `&lt;`. */
export function decodeHtmlEntities(s: string): string {
  const entity = /&(#[xX][0-9a-fA-F]{1,8}|#[0-9]{1,8}|amp|lt|gt|quot|apos|nbsp);/g;
  return s.replace(entity, (_m, body: string) => {
    switch (body) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      case 'nbsp':
        return ' ';
      default:
        if (body[1] === 'x' || body[1] === 'X') return decodeCodePoint(parseInt(body.slice(2), 16));
        return decodeCodePoint(parseInt(body.slice(1), 10));
    }
  });
}

function encodeLiteralText(s: string): string {
  const amp = /&/g;
  const lt = /</g;
  const gt = />/g;
  const nl = /\r\n?|\n/g;
  return s.replace(amp, '&amp;').replace(lt, '&lt;').replace(gt, '&gt;').replace(nl, '<br/>');
}

// Every pass below runs in time linear in the input. Confluence storage format is
// converted before the record size cap applies, so no pass may backtrack: an unclosed
// `<a<a<a…`, `<!--<!--…` or a long whitespace run must not cost quadratic time.

function isSpaceOrTab(c: number): boolean {
  return c === 0x20 || c === 0x09;
}

function isAsciiWordChar(c: number): boolean {
  return (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x5f;
}

/**
 * Joins `lines` with `joiner`, first dropping spaces/tabs that touch a line break
 * (the outer edges of the text are kept). Equivalent to replacing
 * `[ \t]*BREAK[ \t]*` with `joiner` everywhere.
 */
function joinTrimmingBreakPadding(lines: readonly string[], joiner: string): string {
  const last = lines.length - 1;
  return lines
    .map((line, i) => {
      let a = 0;
      let b = line.length;
      if (i > 0) while (a < b && isSpaceOrTab(line.charCodeAt(a))) a += 1;
      if (i < last) while (b > a && isSpaceOrTab(line.charCodeAt(b - 1))) b -= 1;
      return line.slice(a, b);
    })
    .join(joiner);
}

/** `<!--x-->`-style spans: each opener pairs with the first closer after it. */
function replaceDelimited(s: string, open: string, close: string, render: (body: string) => string): string {
  let out = '';
  let pos = 0;
  for (;;) {
    const i = s.indexOf(open, pos);
    if (i === -1) break;
    const j = s.indexOf(close, i + open.length);
    // No closer after this opener means none after any later opener either.
    if (j === -1) break;
    out += s.slice(pos, i) + render(s.slice(i + open.length, j));
    pos = j + close.length;
  }
  return out + s.slice(pos);
}

/** `\s` as JavaScript regular expressions define it (WhiteSpace and LineTerminator). */
function isJsWhitespace(c: number): boolean {
  return (
    (c >= 0x09 && c <= 0x0d) ||
    c === 0x20 ||
    c === 0xa0 ||
    c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 ||
    c === 0x2029 ||
    c === 0x202f ||
    c === 0x205f ||
    c === 0x3000 ||
    c === 0xfeff
  );
}

const MAX_ELEMENT_NAME_LENGTH = 10;

/**
 * Case-insensitive ASCII element name at `at` that is followed by a non-word character
 * (`\b`), i.e. the whole ASCII word run at `at`. Reads at most 11 characters.
 */
function elementNameAt(s: string, at: number, names: readonly string[]): string | undefined {
  let end = at;
  while (end < s.length && end - at <= MAX_ELEMENT_NAME_LENGTH && isAsciiWordChar(s.charCodeAt(end))) end += 1;
  if (end === at || end - at > MAX_ELEMENT_NAME_LENGTH) return undefined;
  const word = s.slice(at, end).toLowerCase();
  return names.includes(word) ? word : undefined;
}

/**
 * Same matches as `/<(NAME)\b[^>]*>([\s\S]*?)<\/\1\s*>/gi` with `render(open, body, close)`
 * as the replacement. Once an element name has no closer left, later openers of that
 * name are skipped instead of re-scanning the rest of the input.
 */
function replaceRawElements(
  s: string,
  names: readonly string[],
  render: (open: string, body: string, close: string) => string
): string {
  const exhausted = new Set<string>();
  let nextGt = -1;
  let out = '';
  let pos = 0;
  let i = s.indexOf('<', pos);
  while (i !== -1) {
    const name = elementNameAt(s, i + 1, names);
    if (name !== undefined && !exhausted.has(name)) {
      if (nextGt < i) nextGt = s.indexOf('>', i);
      // No `>` left: no later opener can complete its start tag either.
      if (nextGt === -1) break;
      const closeRe = new RegExp(`</${name}\\s*>`, 'gi');
      closeRe.lastIndex = nextGt + 1;
      const close = closeRe.exec(s);
      if (close === null) {
        exhausted.add(name);
      } else {
        const closeEnd = close.index + close[0].length;
        out += s.slice(pos, i) + render(s.slice(i, nextGt + 1), s.slice(nextGt + 1, close.index), close[0]);
        pos = closeEnd;
        i = s.indexOf('<', pos);
        continue;
      }
    }
    i = s.indexOf('<', i + 1);
  }
  return out + s.slice(pos);
}

/** Same matches as `/<(?:NAME)\b[^>]*\/>/gi` (self-closing raw elements), replaced by ''. */
function removeSelfClosing(s: string, names: readonly string[]): string {
  let nextGt = -1;
  let out = '';
  let pos = 0;
  let i = s.indexOf('<', pos);
  while (i !== -1) {
    const name = elementNameAt(s, i + 1, names);
    if (name !== undefined) {
      if (nextGt < i) nextGt = s.indexOf('>', i);
      if (nextGt === -1) break;
      if (s.charCodeAt(nextGt - 1) === 0x2f && nextGt - 1 >= i + 1 + name.length) {
        out += s.slice(pos, i);
        pos = nextGt + 1;
        i = s.indexOf('<', pos);
        continue;
      }
    }
    i = s.indexOf('<', i + 1);
  }
  return out + s.slice(pos);
}

/**
 * Precomputed tag-body table for one string. `bodyEnd[k]` is the index of the `>` that
 * ends the attribute run starting at `k`, as `(?:"[^"]*"|'[^']*'|[^'">])*>` would match
 * it, or -1 when no such `>` exists (end of input or an unclosed quote first). The run
 * is deterministic, so one right-to-left pass answers every start in O(1).
 */
interface TagTable {
  bodyEnd: Int32Array;
  /** Largest `k <= x` with `bodyEnd[k] !== -1`, else -1. */
  lastClosable: Int32Array;
  /** First index `>= k` holding whitespace, `/` or `>` (or the length). */
  nameStop: Int32Array;
}

function buildTagTable(s: string): TagTable {
  const n = s.length;
  const bodyEnd = new Int32Array(n + 1);
  const nameStop = new Int32Array(n + 1);
  bodyEnd[n] = -1;
  nameStop[n] = n;
  let nextDouble = -1;
  let nextSingle = -1;
  for (let k = n - 1; k >= 0; k -= 1) {
    const c = s.charCodeAt(k);
    if (c === 0x3e) bodyEnd[k] = k;
    else if (c === 0x22) {
      bodyEnd[k] = nextDouble === -1 ? -1 : (bodyEnd[nextDouble + 1] ?? -1);
      nextDouble = k;
    } else if (c === 0x27) {
      bodyEnd[k] = nextSingle === -1 ? -1 : (bodyEnd[nextSingle + 1] ?? -1);
      nextSingle = k;
    } else bodyEnd[k] = bodyEnd[k + 1] ?? -1;
    nameStop[k] = c === 0x3e || c === 0x2f || isJsWhitespace(c) ? k : (nameStop[k + 1] ?? n);
  }
  const lastClosable = new Int32Array(n + 1);
  let best = -1;
  for (let k = 0; k <= n; k += 1) {
    if ((bodyEnd[k] ?? -1) !== -1) best = k;
    lastClosable[k] = best;
  }
  return { bodyEnd, lastClosable, nameStop };
}

/**
 * Replaces every tag that `endOfTagAt(table, i)` recognizes at a `<` (returning the
 * index of its closing `>`, or -1), scanning left to right without overlap, exactly
 * like a global regex replace.
 */
function replaceTags(s: string, replacement: string, endOfTagAt: (t: TagTable, i: number) => number): string {
  let i = s.indexOf('<');
  // No '<' means no tag can match: skip the O(n) table allocation entirely.
  if (i === -1) return s;
  const table = buildTagTable(s);
  let out = '';
  let pos = 0;
  while (i !== -1) {
    const end = endOfTagAt(table, i);
    if (end !== -1) {
      out += s.slice(pos, i) + replacement;
      pos = end + 1;
      i = s.indexOf('<', pos);
    } else {
      i = s.indexOf('<', i + 1);
    }
  }
  return out + s.slice(pos);
}

const BLOCK_ELEMENT_NAMES: readonly string[] = Object.freeze(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'tr', 'blockquote', 'pre', 'div', 'table', 'hr']);

function namedTagEnd(s: string, table: TagTable, i: number, names: readonly string[], allowClosing: boolean): number {
  const at = allowClosing && s.charCodeAt(i + 1) === 0x2f ? i + 2 : i + 1;
  const name = elementNameAt(s, at, names);
  if (name === undefined) return -1;
  return table.bodyEnd[at + name.length] ?? -1;
}

/** Same matches as `/<\/?[A-Za-z!?][^\s/>]*(?:"[^"]*"|'[^']*'|[^'">])*>/g`, including name backtracking. */
function anyTagEnd(s: string, table: TagTable, i: number): number {
  const at = s.charCodeAt(i + 1) === 0x2f ? i + 2 : i + 1;
  const c = s.charCodeAt(at);
  const isNameStart = (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x21 || c === 0x3f;
  if (!isNameStart) return -1;
  const nameStart = at + 1;
  const nameEnd = table.nameStop[nameStart] ?? s.length;
  const k = table.lastClosable[nameEnd] ?? -1;
  return k >= nameStart ? (table.bodyEnd[k] ?? -1) : -1;
}

export function xhtmlStorageToText(xhtml: string): string {
  const preNewline = /\r\n?|\n/g;
  const sourceNewline = /\r\n?|\n/;
  const leftoverLt = /<(?=[A-Za-z/!?])/g;
  const manyBreaks = /\n{3,}/g;

  let s = replaceDelimited(xhtml, '<![CDATA[', ']]>', encodeLiteralText);
  s = replaceDelimited(s, '<!--', '-->', () => '');
  s = replaceRawElements(s, ['script', 'style'], () => '');
  s = removeSelfClosing(s, ['script', 'style']);
  s = replaceRawElements(s, ['pre'], (open, body, close) => open + body.replace(preNewline, '<br/>') + close);
  s = joinTrimmingBreakPadding(s.split(sourceNewline), ' ');
  s = replaceTags(s, '\n', (t, i) => namedTagEnd(s, t, i, ['br'], false));
  s = replaceTags(s, '\n\n', (t, i) => namedTagEnd(s, t, i, BLOCK_ELEMENT_NAMES, true));
  s = replaceTags(s, ' ', (t, i) => namedTagEnd(s, t, i, ['td', 'th'], false));
  s = replaceTags(s, '', (t, i) => anyTagEnd(s, t, i));
  s = s.replace(leftoverLt, '');
  s = decodeHtmlEntities(s);
  s = joinTrimmingBreakPadding(s.split('\n'), '\n').replace(manyBreaks, '\n\n');
  return s.trim();
}

// ---------------------------------------------------------------------------
// Atlassian Document Format -> text
// ---------------------------------------------------------------------------

const ADF_BLOCK_NODES: ReadonlySet<string> = new Set([
  'paragraph',
  'heading',
  'listItem',
  'blockquote',
  'codeBlock',
  'tableRow',
  'panel',
  'rule'
]);

const ADF_SKIPPED_NODES: ReadonlySet<string> = new Set([
  'media',
  'mediaSingle',
  'mediaGroup',
  'mediaInline',
  'inlineCard',
  'blockCard',
  'embedCard'
]);

const ADF_MAX_DEPTH = 200;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function attrString(node: Record<string, unknown>, name: string): string | undefined {
  const attrs = node.attrs;
  if (!isRecord(attrs)) return undefined;
  const v = attrs[name];
  return typeof v === 'string' ? v : undefined;
}

export function adfToText(doc: unknown): string {
  const out: string[] = [];

  const walk = (node: unknown, depth: number): void => {
    if (depth > ADF_MAX_DEPTH || !isRecord(node)) return;
    const type = typeof node.type === 'string' ? node.type : '';
    if (ADF_SKIPPED_NODES.has(type)) return;

    switch (type) {
      case 'text':
        if (typeof node.text === 'string') out.push(node.text);
        return;
      case 'hardBreak':
        out.push('\n');
        return;
      case 'mention':
        out.push(attrString(node, 'text') ?? '');
        return;
      case 'emoji':
        out.push(attrString(node, 'text') ?? attrString(node, 'shortName') ?? '');
        return;
      case 'status':
        out.push(attrString(node, 'text') ?? '');
        return;
      default:
        break;
    }

    const isBlock = ADF_BLOCK_NODES.has(type);
    const isCell = type === 'tableCell' || type === 'tableHeader';
    if (isBlock) out.push('\n\n');
    if (isCell) out.push(' ');
    const content = node.content;
    if (Array.isArray(content)) {
      for (const child of content) walk(child, depth + 1);
    }
    if (isBlock) out.push('\n\n');
  };

  walk(doc, 0);
  const manyBreaks = /\n{3,}/g;
  return joinTrimmingBreakPadding(out.join('').split('\n'), '\n').replace(manyBreaks, '\n\n').trim();
}
