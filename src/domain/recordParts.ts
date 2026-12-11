/**
 * Splits a long source into parts that each fit the record cap. Parts break at paragraph
 * edges; a paragraph larger than the cap is cut at the last sentence end before the cap,
 * else at the last space, else hard at the cap. An email header paragraph never ends a part.
 * Pure: the caller turns each part into its own record.
 */
import { MAX_RECORD_BYTES } from './normalizer';

/** Most records one file may become; a larger file is refused. */
export const MAX_RECORD_PARTS = 20;

export interface PartItem {
  /** One paragraph, already sanitized and trimmed as the normalizer would store it. */
  text: string;
  /** True for an email `Message N | ...` header paragraph. */
  header: boolean;
  /** Index of the preview card (email message, or 0 for a plain file) this paragraph belongs to. */
  card: number;
}

/** UTF-8 byte length of one code point. */
function codePointBytes(cp: number): number {
  if (cp < 0x80) return 1;
  if (cp < 0x800) return 2;
  if (cp < 0x10000) return 3;
  return 4;
}

export function utf8Bytes(s: string): number {
  return Buffer.byteLength(s, 'utf8');
}

/** The largest prefix length (in UTF-16 units, never inside a surrogate pair) whose UTF-8 size is at most `maxBytes`. */
function prefixWithinBytes(s: string, maxBytes: number): number {
  let bytes = 0;
  let i = 0;
  while (i < s.length) {
    const cp = s.codePointAt(i) ?? 0;
    const width = codePointBytes(cp);
    if (bytes + width > maxBytes) break;
    bytes += width;
    i += cp > 0xffff ? 2 : 1;
  }
  return i;
}

/**
 * Cuts `text` so the first piece is at most `maxBytes`: after the last `. `, `? ` or `! `
 * inside that window, else at its last space, else hard at the window's end. Returns the
 * trimmed first piece and the trimmed rest (empty when the whole text fits).
 */
export function cutParagraph(text: string, maxBytes: number): { head: string; rest: string } {
  if (utf8Bytes(text) <= maxBytes) return { head: text, rest: '' };
  const end = prefixWithinBytes(text, maxBytes);
  if (end === 0) return { head: '', rest: text };
  const window = text.slice(0, end + 1); // one more unit so a sentence end right at the cap still counts its space
  let cut = -1;
  for (const mark of ['. ', '? ', '! ']) {
    const at = window.lastIndexOf(mark);
    if (at !== -1 && at + 1 <= end) cut = Math.max(cut, at + 1);
  }
  if (cut <= 0) {
    const space = window.lastIndexOf(' ');
    cut = space > 0 && space <= end ? space : end;
  }
  const head = text.slice(0, cut).trim();
  if (head.length === 0) return { head: text.slice(0, end), rest: text.slice(end).trim() };
  return { head, rest: text.slice(cut).trim() };
}

/** A paragraph larger than the cap as pieces that each fit. */
export function splitOversizeParagraph(text: string, maxBytes: number = MAX_RECORD_BYTES): string[] {
  const pieces: string[] = [];
  let rest = text;
  while (rest.length > 0) {
    const { head, rest: next } = cutParagraph(rest, maxBytes);
    if (head.length > 0) pieces.push(head);
    rest = next;
  }
  return pieces;
}

/** Bytes of a part's record text: its paragraphs joined by one blank line. */
export function partBytes(items: readonly PartItem[]): number {
  let total = 0;
  items.forEach((it, i) => {
    total += utf8Bytes(it.text) + (i === 0 ? 0 : 2);
  });
  return total;
}

/**
 * Packs paragraphs into parts of at most `maxBytes` each, or returns null when more than
 * `maxParts` parts would be needed.
 */
export function splitIntoParts(
  items: readonly PartItem[],
  maxBytes: number = MAX_RECORD_BYTES,
  maxParts: number = MAX_RECORD_PARTS
): PartItem[][] | null {
  const pieces: PartItem[] = [];
  for (const it of items) {
    if (utf8Bytes(it.text) <= maxBytes) pieces.push(it);
    else for (const text of splitOversizeParagraph(it.text, maxBytes)) pieces.push({ text, header: false, card: it.card });
  }

  const parts: PartItem[][] = [];
  let cur: PartItem[] = [];
  let curBytes = 0;
  const push = (p: PartItem): void => {
    curBytes += utf8Bytes(p.text) + (cur.length === 0 ? 0 : 2);
    cur.push(p);
  };
  const close = (): boolean => {
    parts.push(cur);
    cur = [];
    curBytes = 0;
    return parts.length <= maxParts;
  };

  for (const piece of pieces) {
    let p: PartItem | null = piece;
    while (p !== null) {
      if (cur.length === 0 || curBytes + 2 + utf8Bytes(p.text) <= maxBytes) {
        push(p);
        p = null;
        continue;
      }
      const last = cur[cur.length - 1]!;
      if (cur.length === 1 && last.header) {
        // The header would end its part alone: fill the rest of this part with the start of its body.
        const { head, rest } = cutParagraph(p.text, maxBytes - curBytes - 2);
        if (head.length > 0) {
          push({ ...p, text: head });
          if (!close()) return null;
          p = rest.length > 0 ? { ...p, text: rest } : null;
        } else if (!close()) {
          return null;
        }
        continue;
      }
      const carry = last.header ? cur.pop()! : null;
      if (carry !== null) curBytes = partBytes(cur);
      if (!close()) return null;
      if (carry !== null) push(carry);
    }
  }
  if (cur.length > 0 && !close()) return null;
  return parts;
}

/** "Contract.pdf, part 2 of 3", with the base shortened so the whole title fits `maxLength`. */
export function partTitle(base: string, index: number, total: number, maxLength = 255): string {
  const suffix = `, part ${index} of ${total}`;
  const room = Math.max(0, maxLength - suffix.length);
  const head = base.length > room ? base.slice(0, room).trim() : base;
  return head + suffix;
}
