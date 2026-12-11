/**
 * Standalone mirror of the server's part splitting (long files become numbered records), so the
 * local preview shows the same parts the app would save. Kept equal to the server by a parity test.
 */
import { utf8ByteLength } from '../utils/redactionProjection';

export const STANDALONE_MAX_RECORD_PARTS = 20;

export interface StandalonePartItem {
  text: string;
  header: boolean;
  card: number;
}

function codePointBytes(cp: number): number {
  if (cp < 0x80) return 1;
  if (cp < 0x800) return 2;
  if (cp < 0x10000) return 3;
  return 4;
}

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

export function cutParagraphStandalone(text: string, maxBytes: number): { head: string; rest: string } {
  if (utf8ByteLength(text) <= maxBytes) return { head: text, rest: '' };
  const end = prefixWithinBytes(text, maxBytes);
  if (end === 0) return { head: '', rest: text };
  const window = text.slice(0, end + 1);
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

function splitOversizeStandalone(text: string, maxBytes: number): string[] {
  const pieces: string[] = [];
  let rest = text;
  while (rest.length > 0) {
    const { head, rest: next } = cutParagraphStandalone(rest, maxBytes);
    if (head.length > 0) pieces.push(head);
    rest = next;
  }
  return pieces;
}

/** Same packing as the server: paragraph edges, oversize cuts, a header never ends a part; null past 20 parts. */
export function splitIntoPartsStandalone(
  items: readonly StandalonePartItem[],
  maxBytes: number,
  maxParts: number = STANDALONE_MAX_RECORD_PARTS
): StandalonePartItem[][] | null {
  const pieces: StandalonePartItem[] = [];
  for (const it of items) {
    if (utf8ByteLength(it.text) <= maxBytes) pieces.push(it);
    else for (const text of splitOversizeStandalone(it.text, maxBytes)) pieces.push({ text, header: false, card: it.card });
  }
  const parts: StandalonePartItem[][] = [];
  let cur: StandalonePartItem[] = [];
  let curBytes = 0;
  const push = (p: StandalonePartItem): void => {
    curBytes += utf8ByteLength(p.text) + (cur.length === 0 ? 0 : 2);
    cur.push(p);
  };
  const close = (): boolean => {
    parts.push(cur);
    cur = [];
    curBytes = 0;
    return parts.length <= maxParts;
  };
  const bytesOf = (list: readonly StandalonePartItem[]): number =>
    list.reduce((n, it, i) => n + utf8ByteLength(it.text) + (i === 0 ? 0 : 2), 0);

  for (const piece of pieces) {
    let p: StandalonePartItem | null = piece;
    while (p !== null) {
      if (cur.length === 0 || curBytes + 2 + utf8ByteLength(p.text) <= maxBytes) {
        push(p);
        p = null;
        continue;
      }
      const last = cur[cur.length - 1]!;
      if (cur.length === 1 && last.header) {
        const { head, rest } = cutParagraphStandalone(p.text, maxBytes - curBytes - 2);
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
      if (carry !== null) curBytes = bytesOf(cur);
      if (!close()) return null;
      if (carry !== null) push(carry);
    }
  }
  if (cur.length > 0 && !close()) return null;
  return parts;
}

export function partTitleStandalone(base: string, index: number, total: number, maxLength = 255): string {
  const suffix = `, part ${index} of ${total}`;
  const room = Math.max(0, maxLength - suffix.length);
  const head = base.length > room ? base.slice(0, room).trim() : base;
  return head + suffix;
}
