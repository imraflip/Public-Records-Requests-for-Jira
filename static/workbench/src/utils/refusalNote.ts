/**
 * Wording for the refused agent suggestion count shown on a record. A refused
 * suggestion never reaches the redaction list; only its count is kept.
 */
import type { RecordRefusals } from '../types/contracts';

function whole(n: number | undefined): number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** Zero, one or two sentences; empty when nothing was refused. */
export function refusalNoteLines(refusals: RecordRefusals | null | undefined): string[] {
  const quote = whole(refusals?.quote);
  const other = whole(refusals?.other);
  const lines: string[] = [];
  if (quote > 0) {
    lines.push(
      quote === 1
        ? '1 agent suggestion was refused because the quote was not exact.'
        : `${quote} agent suggestions were refused because the quote was not exact.`
    );
    if (other > 0) {
      lines.push(
        other === 1
          ? '1 more was refused for a wrong paragraph or exemption code.'
          : `${other} more were refused for a wrong paragraph or exemption code.`
      );
    }
  } else if (other > 0) {
    lines.push(
      other === 1
        ? '1 agent suggestion was refused for a wrong paragraph or exemption code.'
        : `${other} agent suggestions were refused for a wrong paragraph or exemption code.`
    );
  }
  return lines;
}
