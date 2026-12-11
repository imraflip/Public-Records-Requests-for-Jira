import { describe, expect, it } from 'vitest';
import { emailHeaderParagraph, emailThreadToRecordText, newestSubject, splitEmailThread } from '../../src/domain/emailThread';
import { normalizeRecord, splitIntoBlocks } from '../../src/domain/normalizer';
import { OUTLOOK_THREAD } from '../fixtures/emailFixtures';


describe('splitEmailThread', () => {
  it('splits Outlook header blocks into messages, oldest first, with repeats removed and counted', () => {
    const split = splitEmailThread(OUTLOOK_THREAD);
    expect(split.messages).toHaveLength(3);
    const [oldest, middle, newest] = split.messages;
    expect(oldest).toMatchObject({ from: 'Priya Nand', sent: 'Tuesday 6:42 AM', to: 'Marcus Hale', cc: 'Yard Office', subject: 'Plow 14' });
    expect(oldest!.paragraphs).toEqual([
      'Dispatch confirmed the contact on the Route 9 run.',
      'The operator called dispatch at (555) 381-4410.',
      'Photographs are on the shared drive.'
    ]);
    expect(middle).toMatchObject({ from: 'Marcus Hale', subject: 'RE: Plow 14' });
    expect(middle!.paragraphs).toEqual(['Plow 14 is out of service until the bracket is replaced.']);
    expect(newest!.from).toBeUndefined();
    expect(newest!.paragraphs).toEqual([
      'Agreed. We will close the claim once the invoice arrives.',
      'The trailer owner can be reached at owner.contact@fleet.example for the invoice.'
    ]);
    // Two repeats in the middle message, one in the newest; the separator lines are dropped.
    expect(split.removedRepeatedParagraphs).toBe(3);
    expect(split.removedQuotedLines).toBe(0);
  });

  it('compares repeats case, space and outer punctuation insensitively', () => {
    const text = ['Thanks for the update!', 'From: A\nDate: Monday\n', '  thanks   FOR the update '].join('\n\n');
    const split = splitEmailThread(text);
    expect(split.removedRepeatedParagraphs).toBe(1);
    expect(split.messages).toHaveLength(1);
    expect(split.messages[0]!.from).toBe('A');
  });

  it('keeps a paragraph repeated inside one message', () => {
    const split = splitEmailThread('Noted.\n\nNoted.');
    expect(split.messages[0]!.paragraphs).toEqual(['Noted.', 'Noted.']);
    expect(split.removedRepeatedParagraphs).toBe(0);
  });

  it('splits at "On <date>, <name> wrote:" and drops quoted lines with a count', () => {
    const text = [
      'Sounds good, see you then.',
      '',
      'On Mon, Jan 5, 2026 at 10:00 AM, Jane Doe <jane@agency.example> wrote:',
      '> Can we meet at the yard?',
      '> I will bring the photographs.',
      '',
      'Unquoted note kept after the attribution.'
    ].join('\n');
    const split = splitEmailThread(text);
    expect(split.removedQuotedLines).toBe(2);
    expect(split.messages).toHaveLength(2);
    expect(split.messages[0]).toMatchObject({ from: 'Jane Doe <jane@agency.example>', sent: 'Mon, Jan 5, 2026 at 10:00 AM' });
    expect(split.messages[0]!.paragraphs).toEqual(['Unquoted note kept after the attribution.']);
    expect(split.messages[1]!.paragraphs).toEqual(['Sounds good, see you then.']);
  });

  it('joins an attribution a mail client wrapped onto two lines', () => {
    const text = 'Reply body.\n\nOn Tue, Feb 3, 2026, Sam Lee <sam.lee@agency.example>\nwrote:\nOlder body.';
    const split = splitEmailThread(text);
    expect(split.messages.map((m) => m.from)).toEqual(['Sam Lee <sam.lee@agency.example>', undefined]);
    expect(split.messages[0]!.paragraphs).toEqual(['Older body.']);
  });

  it('drops a message left empty, such as one made only of quoted lines', () => {
    const text = 'New reply.\n\nOn Mon, 2 Feb, Ann wrote:\n> quoted only\n> more quoted';
    const split = splitEmailThread(text);
    expect(split.messages).toHaveLength(1);
    expect(split.messages[0]!.paragraphs).toEqual(['New reply.']);
    expect(split.removedQuotedLines).toBe(2);
  });

  it('treats text with no boundary as one message that takes the caller header fields', () => {
    const split = splitEmailThread('First paragraph.\n\nSecond paragraph.', { from: '  Ana  <ana@x.example>', subject: 'Status', to: '   ' });
    expect(split.messages).toEqual([{ from: 'Ana <ana@x.example>', subject: 'Status', paragraphs: ['First paragraph.', 'Second paragraph.'] }]);
  });

  it('needs From plus one other field for a header block', () => {
    const lonely = splitEmailThread('Body.\n\nFrom: Someone\n\nMore body.');
    expect(lonely.messages).toHaveLength(1);
    expect(lonely.messages[0]!.paragraphs).toEqual(['Body.', 'From: Someone', 'More body.']);
    const noFrom = splitEmailThread('Body.\n\nTo: Someone\nSubject: Hi\n\nMore body.');
    expect(noFrom.messages).toHaveLength(1);
    expect(noFrom.messages[0]!.paragraphs).toEqual(['Body.', 'To: Someone\nSubject: Hi', 'More body.']);
  });

  it('accepts Date: and lower-case field names, and keeps the first value of a repeated field', () => {
    const split = splitEmailThread('from: A\ndate: Fri\nsubject: One\nsubject: Two\n\nBody.');
    expect(split.messages[0]).toMatchObject({ from: 'A', sent: 'Fri', subject: 'One' });
  });

  it('returns no messages for text that is only quotes and blank lines', () => {
    expect(splitEmailThread('> a\n\n>b\n   \n')).toEqual({ messages: [], removedRepeatedParagraphs: 0, removedQuotedLines: 2 });
  });

  it('stays fast on long lines with many commas', () => {
    const line = 'On ' + 'x,'.repeat(200_000) + ' y';
    const started = performance.now();
    splitEmailThread(`${line}\n${line}`);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe('record text', () => {
  it('writes one header paragraph per message, leaving missing fields out', () => {
    expect(emailHeaderParagraph({ from: 'A', sent: 'Mon', subject: 'S', to: 'B', cc: 'C' }, 0)).toBe('Message 1 | From: A | To: B | Cc: C | Date: Mon | Subject: S');
    expect(emailHeaderParagraph({ from: 'A' }, 2)).toBe('Message 3 | From: A');
    expect(emailHeaderParagraph({}, 0)).toBe('Message 1');
  });

  it('normalizes into exactly the header paragraphs and message paragraphs', () => {
    const split = splitEmailThread(OUTLOOK_THREAD);
    const text = emailThreadToRecordText(split.messages);
    const expected = split.messages.flatMap((m, i) => [emailHeaderParagraph(m, i), ...m.paragraphs]);
    expect(splitIntoBlocks(text)).toEqual(expected);
    const res = normalizeRecord({
      recordId: 'rec-1',
      issueKey: 'PRR-1',
      rawText: text,
      title: 'Thread',
      sourceType: 'EMAIL_PASTE',
      sourceRef: 'email:paste',
      importedAt: 'now',
      importedBy: 'me'
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.record.paragraphs.map((p) => p.text)).toEqual(expected);
    expect(expected[0]).toBe('Message 1 | From: Priya Nand | To: Marcus Hale | Cc: Yard Office | Date: Tuesday 6:42 AM | Subject: Plow 14');
  });

  it('picks the newest subject for the default title', () => {
    expect(newestSubject(splitEmailThread(OUTLOOK_THREAD).messages)).toBe('RE: Plow 14');
    expect(newestSubject([{ paragraphs: ['x'] }])).toBeUndefined();
  });
});
