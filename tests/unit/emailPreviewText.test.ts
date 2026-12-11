import { describe, expect, it } from 'vitest';
import { splitEmailThread, emailThreadToRecordText } from '../../src/domain/emailThread';
import { splitIntoBlocks } from '../../src/domain/normalizer';
import { DEMO_EMAIL_THREAD } from '../../src/services/demoSeeder';
import {
  STANDALONE_DEMO_EMAIL_THREAD,
  readEmlStandalone,
  recordParagraphsStandalone,
  splitEmailThreadStandalone
} from '../../static/workbench/src/api/standaloneEmail';
import { fileSizeLabel, recordSourceLabel, removedQuotedLinesLine, removedRepeatsLine } from '../../static/workbench/src/utils/emailPreviewText';
import { OUTLOOK_THREAD } from '../fixtures/emailFixtures';
import { partTitle, splitIntoParts } from '../../src/domain/recordParts';
import { partTitleStandalone, splitIntoPartsStandalone } from '../../static/workbench/src/api/standaloneParts';

const FIXTURES = [
  OUTLOOK_THREAD,
  DEMO_EMAIL_THREAD,
  'Sounds good.\n\nOn Mon, Jan 5, 2026 at 10:00 AM, Jane Doe <jane@agency.example> wrote:\n> quoted\n\nUnquoted.',
  'Reply body.\n\nOn Tue, Feb 3, 2026, Sam Lee <sam@x.example>\nwrote:\nOlder body.',
  'Thanks for the update!\n\nFrom: A\nDate: Monday\n\n  thanks   FOR the update ',
  'Body.\n\nTo: Someone\nSubject: Hi\n\nMore body.\n\n---------- Forwarded message ---------\nFrom: B\nSubject: Fwd\n\nForwarded text.',
  '> a\n\n>b\n   \n',
  'Plain text with no boundary.\r\n\r\nSecond paragraph ​with a zero-width space.'
];

describe('standalone email mirror', () => {
  it('splits every fixture exactly like the server', () => {
    for (const text of FIXTURES) {
      const server = splitEmailThread(text);
      const mirror = splitEmailThreadStandalone(text);
      expect(mirror, text.slice(0, 40)).toEqual(server);
      expect(recordParagraphsStandalone(mirror)).toEqual(splitIntoBlocks(emailThreadToRecordText(server.messages)));
    }
  });

  it('uses the same header fields for the newest message', () => {
    const fields = { from: ' Ana  <ana@x.example>', subject: 'Status' };
    expect(splitEmailThreadStandalone('Hello.', fields)).toEqual(splitEmailThread('Hello.', fields));
  });

  it('keeps the sample email equal to the server demo', () => {
    expect(STANDALONE_DEMO_EMAIL_THREAD).toBe(DEMO_EMAIL_THREAD);
  });

  it('reads plain .eml headers and body for the preview', () => {
    const eml = readEmlStandalone('From: Dana <d@x.example>\r\nSubject: Re: Plow\r\n folded\r\nDate: Tue\r\n\r\nBody line.\r\n');
    expect(eml).toEqual({ fields: { from: 'Dana <d@x.example>', subject: 'Re: Plow folded', sent: 'Tue' }, body: 'Body line.\n' });
  });
});

describe('ingest preview wording', () => {
  it('reports removed repeats and quoted lines, singular for one, hidden at zero', () => {
    expect(removedRepeatsLine(0)).toBeNull();
    expect(removedRepeatsLine(1)).toBe('Removed 1 repeated quoted paragraph.');
    expect(removedRepeatsLine(4)).toBe('Removed 4 repeated quoted paragraphs.');
    expect(removedQuotedLinesLine(0)).toBeNull();
    expect(removedQuotedLinesLine(1)).toBe('Removed 1 quoted line.');
    expect(removedQuotedLinesLine(3)).toBe('Removed 3 quoted lines.');
  });

  it('labels email and attachment records and nothing else', () => {
    expect(recordSourceLabel({ sourceType: 'EMAIL_PASTE', email: { messageCount: 3, removedRepeatedParagraphs: 1, removedQuotedLines: 0 } })).toBe('Email thread, 3 messages');
    expect(recordSourceLabel({ sourceType: 'EMAIL_PASTE', email: { messageCount: 1, removedRepeatedParagraphs: 0, removedQuotedLines: 0 } })).toBe('Email thread, 1 message');
    const attachment = { id: '1', filename: 'Contract.txt', mimeType: 'text/plain', size: 10, sourceIssueKey: 'OPS-1' };
    expect(recordSourceLabel({ sourceType: 'JIRA_ATTACHMENT', attachment })).toBe('Jira attachment: Contract.txt');
    expect(
      recordSourceLabel({ sourceType: 'JIRA_ATTACHMENT', attachment: { ...attachment, filename: 'thread.eml' }, email: { messageCount: 2, removedRepeatedParagraphs: 0, removedQuotedLines: 1 } })
    ).toBe('Jira attachment: thread.eml, 2 messages');
    expect(recordSourceLabel({ sourceType: 'STRUCTURED_PASTE' })).toBeNull();
  });

  it('formats file sizes', () => {
    expect(fileSizeLabel(850)).toBe('850 bytes');
    expect(fileSizeLabel(48_213)).toBe('47.1 KB');
    expect(fileSizeLabel(2_097_152)).toBe('2.0 MB');
  });

  it('uses no long dashes in the new user-facing strings', () => {
    for (const s of [removedRepeatsLine(2), removedQuotedLinesLine(2), recordSourceLabel({ sourceType: 'EMAIL_PASTE' })]) expect(s).not.toMatch(/[–—]/);
  });
});

describe('standalone part splitting mirror', () => {
  const header = (n: number) => ({ text: `Message ${n} | From: Person ${n} | Subject: Claim`, header: true, card: n - 1 });
  const body = (text: string, card: number) => ({ text, header: false, card });
  const sentence = (i: number) => `Sentence ${i} about the culvert repair, café façade and résumé notes. `;

  it('packs, cuts and titles exactly like the server', () => {
    const inputs = [
      Array.from({ length: 40 }, (_, i) => body(`Para ${i} ` + 'x'.repeat((i * 37) % 300), 0)),
      [header(1), body('a'.repeat(90), 0), header(2), body('b'.repeat(90), 1), body(Array.from({ length: 30 }, (_, i) => sentence(i)).join('').trim(), 1)],
      [body('ééé '.repeat(200).trim(), 0), body('no spaces' + 'z'.repeat(500), 0)],
      Array.from({ length: 30 }, (_, i) => body('w'.repeat(150) + i, 0))
    ];
    for (const items of inputs) {
      for (const cap of [64, 120, 200, 512]) {
        expect(splitIntoPartsStandalone(items, cap, 20), `cap ${cap}`).toEqual(splitIntoParts(items, cap, 20));
      }
    }
    for (const [base, i, n] of [['Contract.pdf', 2, 3], ['t'.repeat(300), 10, 20]] as const) {
      expect(partTitleStandalone(base, i, n)).toBe(partTitle(base, i, n));
    }
  });

  it('labels a file taken from inside an email with the email and the file', () => {
    expect(
      recordSourceLabel({
        sourceType: 'JIRA_ATTACHMENT',
        attachment: { id: '1', filename: 'Contract.pdf', mimeType: 'application/pdf', size: 10, sourceIssueKey: 'OPS-1', parentFilename: 'plow14-claim.eml', nestedIndex: 0 }
      })
    ).toBe('Jira attachment: plow14-claim.eml, file Contract.pdf');
  });
});
