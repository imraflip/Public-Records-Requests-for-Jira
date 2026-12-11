import { describe, expect, it } from 'vitest';
import { refusalNoteLines } from '../../static/workbench/src/utils/refusalNote';

describe('refused suggestion note wording', () => {
  it('is hidden when nothing was refused', () => {
    expect(refusalNoteLines(undefined)).toEqual([]);
    expect(refusalNoteLines({ quote: 0, other: 0 })).toEqual([]);
  });

  it('uses the singular for one', () => {
    expect(refusalNoteLines({ quote: 1, other: 1 })).toEqual([
      '1 agent suggestion was refused because the quote was not exact.',
      '1 more was refused for a wrong paragraph or exemption code.'
    ]);
  });

  it('uses the plural for more than one', () => {
    expect(refusalNoteLines({ quote: 2, other: 3 })).toEqual([
      '2 agent suggestions were refused because the quote was not exact.',
      '3 more were refused for a wrong paragraph or exemption code.'
    ]);
    expect(refusalNoteLines({ quote: 2, other: 0 })).toEqual(['2 agent suggestions were refused because the quote was not exact.']);
  });

  it('does not say "more" when no quote was refused', () => {
    expect(refusalNoteLines({ quote: 0, other: 1 })).toEqual(['1 agent suggestion was refused for a wrong paragraph or exemption code.']);
    expect(refusalNoteLines({ quote: 0, other: 2 })).toEqual(['2 agent suggestions were refused for a wrong paragraph or exemption code.']);
  });

  it('contains no em dashes', () => {
    expect(refusalNoteLines({ quote: 2, other: 2 }).join(' ')).not.toContain('\u2014');
  });
});
