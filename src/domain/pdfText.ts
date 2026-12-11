/**
 * PDF text layer to record paragraphs. The PDF reader gives positioned text items per page;
 * this module turns them into page text with a blank line wherever the page leaves a
 * paragraph-sized vertical gap, applies the paragraph rule (blank lines split paragraphs,
 * single line breaks become spaces), and decides when a PDF has no usable text layer.
 * Pure: no PDF parsing here.
 */

/** One text run on a page as the PDF reader reports it (PDF units, y grows upward). */
export interface PdfTextItem {
  str: string;
  y: number;
  fontSize: number;
  hasEOL: boolean;
}

/** Average non-space characters per page below which a PDF counts as scanned. */
export const MIN_PDF_CHARS_PER_PAGE = 20;

/** A line gap this many times the page's usual line spacing starts a new paragraph. */
const PARAGRAPH_GAP_RATIO = 1.3;

interface PageLine {
  text: string;
  y: number;
  size: number;
}

/** The lower quartile: the spacing of ordinary lines even when a page has many paragraph gaps. */
function lowerQuartile(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 4)]!;
}

/** Vertical distance to the next line, in units of the smaller font size of the two lines. */
function spacing(prev: PageLine, cur: PageLine): number {
  return (prev.y - cur.y) / Math.max(Math.min(prev.size, cur.size), 1);
}

/** Groups items into lines: a line ends at an end-of-line mark or when the baseline moves by half a line. */
function pageLines(items: readonly PdfTextItem[]): PageLine[] {
  const lines: PageLine[] = [];
  let text = '';
  let y: number | null = null;
  let size = 0;
  const flush = (): void => {
    if (text.trim().length > 0 && y !== null) lines.push({ text: text.trim(), y, size });
    text = '';
    y = null;
    size = 0;
  };
  for (const item of items) {
    const visible = item.str.trim().length > 0;
    if (visible && y !== null && Math.abs(item.y - y) > Math.max(size, item.fontSize, 1) / 2) flush();
    if (visible && y === null) y = item.y;
    if (visible) size = Math.max(size, item.fontSize);
    text += item.str;
    if (item.hasEOL) flush();
  }
  flush();
  return lines;
}

/**
 * Page text: lines joined by a line break, and by a blank line where the spacing to the next
 * line (relative to font size) is clearly larger than the page's ordinary line spacing, or
 * where the text moves up the page (a new column or block).
 */
export function pdfPageText(items: readonly PdfTextItem[]): string {
  const lines = pageLines(items);
  if (lines.length === 0) return '';
  const spacings: number[] = [];
  for (let i = 1; i < lines.length; i += 1) {
    const s = spacing(lines[i - 1]!, lines[i]!);
    if (s > 0) spacings.push(s);
  }
  const usual = spacings.length > 0 ? lowerQuartile(spacings) : 0;
  let out = lines[0]!.text;
  for (let i = 1; i < lines.length; i += 1) {
    const prev = lines[i - 1]!;
    const cur = lines[i]!;
    const s = spacing(prev, cur);
    const movedUp = s < -1;
    const wide = usual > 0 && s > usual * PARAGRAPH_GAP_RATIO;
    out += (movedUp || wide ? '\n\n' : '\n') + cur.text;
  }
  return out;
}

/** Paragraphs of one page: blank lines split paragraphs, single line breaks inside one become spaces. */
export function pdfPageParagraphs(pageText: string): string[] {
  const crlf = /\r\n?/g;
  const blankLineRun = /\n(?:[ \t]*\n)+/;
  return pageText
    .replace(crlf, '\n')
    .split(blankLineRun)
    .map((block) =>
      block
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .join(' ')
    )
    .filter((p) => p.length > 0);
}

/** The record text of a PDF: every page's paragraphs in order, one blank line apart. */
export function pdfRecordText(pages: readonly string[]): string {
  return pages.flatMap(pdfPageParagraphs).join('\n\n');
}

/** Non-space characters in the text. */
function nonSpaceCount(s: string): number {
  let n = 0;
  for (const ch of s) if (ch.trim().length > 0) n += 1;
  return n;
}

/** True when the text layer averages fewer than 20 non-space characters per page. */
export function isScannedPdf(pages: readonly string[]): boolean {
  if (pages.length === 0) return true;
  const total = pages.reduce((sum, p) => sum + nonSpaceCount(p), 0);
  return total / pages.length < MIN_PDF_CHARS_PER_PAGE;
}
