import { describe, expect, it } from 'vitest';
import { MAX_RECORD_PARTS, cutParagraph, partBytes, partTitle, splitIntoParts, splitOversizeParagraph, utf8Bytes, type PartItem } from '../../src/domain/recordParts';
import { MAX_RECORD_BYTES, splitIntoBlocks } from '../../src/domain/normalizer';

const body = (text: string, card = 0): PartItem => ({ text, header: false, card });
const header = (n: number, card = n - 1): PartItem => ({ text: `Message ${n} | From: Person ${n}`, header: true, card });

describe('cutParagraph', () => {
  it('cuts after the last sentence end inside the window', () => {
    expect(cutParagraph('One two. Three four? Five six! Seven eight nine', 30)).toEqual({ head: 'One two. Three four? Five six!', rest: 'Seven eight nine' });
  });

  it('falls back to the last space, then to a hard cut', () => {
    expect(cutParagraph('alpha beta gamma delta', 12)).toEqual({ head: 'alpha beta', rest: 'gamma delta' });
    expect(cutParagraph('abcdefghijklmnop', 5)).toEqual({ head: 'abcde', rest: 'fghijklmnop' });
  });

  it('never cuts inside a multi-byte character', () => {
    const { head, rest } = cutParagraph('ééééé', 5);
    expect(head).toBe('éé');
    expect(utf8Bytes(head)).toBeLessThanOrEqual(5);
    expect(head + rest).toBe('ééééé');
  });

  it('splits an oversize paragraph into pieces that each fit', () => {
    const big = Array.from({ length: 50 }, (_, i) => `Sentence ${i} is here.`).join(' ');
    const pieces = splitOversizeParagraph(big, 100);
    expect(pieces.length).toBeGreaterThan(1);
    for (const p of pieces) expect(utf8Bytes(p)).toBeLessThanOrEqual(100);
    for (const p of pieces.slice(0, -1)) expect(p.endsWith('.')).toBe(true);
    expect(pieces.join(' ')).toBe(big);
  });
});

describe('splitIntoParts', () => {
  it('packs paragraphs at paragraph edges under the cap', () => {
    const items = Array.from({ length: 10 }, (_, i) => body(`p${i}-${'x'.repeat(36)}`)); // 40 bytes each
    const parts = splitIntoParts(items, 130)!;
    expect(parts.map((p) => p.length)).toEqual([3, 3, 3, 1]);
    for (const p of parts) expect(partBytes(p)).toBeLessThanOrEqual(130);
    expect(parts.flat()).toEqual(items);
  });

  it('keeps the real record cap: every part text normalizes to exactly its paragraphs', () => {
    const items = Array.from({ length: 300 }, (_, i) => body(`Paragraph ${i}. ${'word '.repeat(150).trim()}`));
    const parts = splitIntoParts(items)!;
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) {
      const text = p.map((it) => it.text).join('\n\n');
      expect(utf8Bytes(text)).toBeLessThanOrEqual(MAX_RECORD_BYTES);
      expect(splitIntoBlocks(text)).toEqual(p.map((it) => it.text));
    }
  });

  it('splits a paragraph larger than the cap and keeps its order', () => {
    const big = Array.from({ length: 20 }, (_, i) => `Sentence number ${i}.`).join(' ');
    const parts = splitIntoParts([body('start'), body(big), body('end')], 80)!;
    for (const p of parts) expect(partBytes(p)).toBeLessThanOrEqual(80);
    expect(parts.flat().map((it) => it.text).join(' ')).toBe(`start ${big} end`);
  });

  it('never leaves an email header as the last paragraph of a part', () => {
    const fill = 'y'.repeat(40);
    const items = [header(1), body(fill, 0), body(fill, 0), header(2), body(fill, 1), header(3), body(fill, 2), body(fill, 2)];
    for (const cap of [60, 70, 90, 100, 120, 150]) {
      const parts = splitIntoParts(items, cap)!;
      for (const p of parts) {
        expect(p[p.length - 1]!.header, `cap ${cap}`).toBe(false);
        expect(partBytes(p)).toBeLessThanOrEqual(cap);
      }
      expect(parts.flat().filter((it) => it.header).map((it) => it.text)).toEqual(items.filter((it) => it.header).map((it) => it.text));
    }
  });

  it('moves a header to the next part with its body', () => {
    const items = [header(1), body('a'.repeat(30), 0), header(2), body('b'.repeat(30), 1)];
    const parts = splitIntoParts(items, 70)!;
    expect(parts.map((p) => p.map((it) => (it.header ? 'H' : 'B')).join(''))).toEqual(['HB', 'HB']);
  });

  it('refuses a source that needs more than 20 parts, and accepts exactly 20', () => {
    const twenty = Array.from({ length: 20 }, (_, i) => body(`${i}`.padEnd(50, 'z')));
    expect(splitIntoParts(twenty, 50)).toHaveLength(MAX_RECORD_PARTS);
    expect(splitIntoParts([...twenty, body('one more')], 50)).toBeNull();
  });
});

describe('partTitle', () => {
  it('appends the part number and keeps the whole title within the limit', () => {
    expect(partTitle('Contract.pdf', 2, 3)).toBe('Contract.pdf, part 2 of 3');
    expect(partTitle('RE: Claim', 1, 12)).toBe('RE: Claim, part 1 of 12');
    const long = partTitle('t'.repeat(300), 10, 20);
    expect(long.length).toBe(255);
    expect(long.endsWith(', part 10 of 20')).toBe(true);
  });
});
