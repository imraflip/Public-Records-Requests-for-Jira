import { describe, expect, it } from 'vitest';
import {
  SCANNED_PDF_MESSAGE,
  UNREADABLE_DOCX_MESSAGE,
  UNREADABLE_EMAIL_MESSAGE,
  UNREADABLE_PDF_MESSAGE,
  readDocx,
  readEml,
  readMsg,
  readPdf,
  sourceFileKind
} from '../../src/services/fileReaders';
import { isScannedPdf, pdfPageParagraphs, pdfPageText, pdfRecordText } from '../../src/domain/pdfText';
import { makeDocx, makeEmlWithFiles, makeMsg, makePdf } from '../fixtures/fileFixtures';

async function refusal(p: Promise<unknown>): Promise<{ code: string; message: string }> {
  try {
    await p;
  } catch (e) {
    const err = e as { code: string; message: string };
    return { code: err.code, message: err.message };
  }
  throw new Error('expected a refusal');
}

describe('sourceFileKind', () => {
  it('knows every supported extension, case-insensitive, and nothing else', () => {
    expect(['a.EML', 'b.msg', 'c.Pdf', 'd.DOCX', 'e.txt', 'f.htm', 'g.html'].map(sourceFileKind)).toEqual(['EML', 'MSG', 'PDF', 'DOCX', 'TEXT', 'HTML', 'HTML']);
    expect(['old.doc', 'scan.png', 'noext', 'x.pdf.zip'].map(sourceFileKind)).toEqual([null, null, null, null]);
  });
});

describe('PDF text layout', () => {
  const item = (str: string, y: number, hasEOL = true, fontSize = 12) => ({ str, y, fontSize, hasEOL });

  it('starts a paragraph at a gap wider than the usual line gap and joins lines inside one', () => {
    const text = pdfPageText([
      item('Heading', 764, false, 24),
      item('', 732),
      item('First line of the body', 732),
      item('second line of the body.', 718.5),
      item('third line.', 705),
      item('Next paragraph', 679.5),
      item('ends here.', 666),
      item('Short final paragraph.', 640.5, false)
    ]);
    expect(text).toBe('Heading\n\nFirst line of the body\nsecond line of the body.\nthird line.\n\nNext paragraph\nends here.\n\nShort final paragraph.');
    expect(pdfPageParagraphs(text)).toEqual([
      'Heading',
      'First line of the body second line of the body. third line.',
      'Next paragraph ends here.',
      'Short final paragraph.'
    ]);
  });

  it('splits only on blank lines and keeps page order', () => {
    expect(pdfPageParagraphs('a\n  b  \n\n\n c\r\n\r\n')).toEqual(['a b', 'c']);
    expect(pdfRecordText(['one\ntwo', '', 'three\n\nfour'])).toBe('one two\n\nthree\n\nfour');
  });

  it('counts a PDF as scanned below 20 non-space characters per page on average', () => {
    expect(isScannedPdf(['x'.repeat(19)])).toBe(true);
    expect(isScannedPdf(['x'.repeat(20)])).toBe(false);
    expect(isScannedPdf(['x'.repeat(38), ''])).toBe(true);
    expect(isScannedPdf(['x'.repeat(40), ' \n\t '])).toBe(false);
    expect(isScannedPdf([' a b c d e f g h i j k l m n o p q r s '])).toBe(true);
    expect(isScannedPdf([])).toBe(true);
  });
});

describe('readPdf', () => {
  it('reads a two-page text layer into paragraphs, page by page', async () => {
    const pdf = makePdf([
      [['Inspection memo'], ['The inspector found corrosion on the', 'north girder of the bridge.'], ['Call (555) 204-7719 with questions.']],
      [['Page two begins here and reports', 'that the crew sealed the joint.']]
    ]);
    expect(await readPdf(pdf)).toBe(
      'Inspection memo\n\nThe inspector found corrosion on the north girder of the bridge.\n\nCall (555) 204-7719 with questions.\n\nPage two begins here and reports that the crew sealed the joint.'
    );
  });

  it('refuses a PDF with an empty text layer as scanned', async () => {
    expect(await refusal(readPdf(makePdf([[], []])))).toEqual({ code: 'UNREADABLE_FILE', message: SCANNED_PDF_MESSAGE });
  });

  it('applies the scanned threshold at 19 and 20 characters per page', async () => {
    expect(await refusal(readPdf(makePdf([[['abcdefghijklmnopqrs']]])))).toEqual({ code: 'UNREADABLE_FILE', message: SCANNED_PDF_MESSAGE });
    expect(await readPdf(makePdf([[['abcdefghijklmnopqrst']]]))).toBe('abcdefghijklmnopqrst');
  });

  it('refuses bytes that are not a PDF', async () => {
    expect(await refusal(readPdf(new TextEncoder().encode('not a pdf at all')))).toEqual({ code: 'UNREADABLE_FILE', message: UNREADABLE_PDF_MESSAGE });
  });
});

describe('readDocx', () => {
  it('returns Word paragraphs one blank line apart', async () => {
    const text = await readDocx(makeDocx(['Permit review notes', 'Applicant phone (555) 777-0142.', 'Approved & filed.']));
    expect(text.split('\n\n').map((p) => p.trim()).filter((p) => p.length > 0)).toEqual(['Permit review notes', 'Applicant phone (555) 777-0142.', 'Approved & filed.']);
  });

  it('refuses a file that is not a Word document', async () => {
    expect(await refusal(readDocx(new TextEncoder().encode('PK? no')))).toEqual({ code: 'UNREADABLE_FILE', message: UNREADABLE_DOCX_MESSAGE });
  });
});

describe('readMsg', () => {
  it('reads sender, To and Cc by recipient type, subject, sent time, body and files', async () => {
    const msg = makeMsg({
      subject: 'RE: Plow 14 claim',
      senderName: 'Dana Ortiz',
      senderAddress: 'dana.ortiz@cityworks.example',
      sentIso: '2026-02-03T10:05:00Z',
      body: 'Please confirm the claim number.\r\n\r\nFrom: Marcus Hale\r\nSent: Monday\r\nSubject: Plow 14 claim\r\n\r\nThe trailer was repaired.',
      recipients: [
        { name: 'Marcus Hale', address: 'marcus.hale@cityworks.example', type: 'to' },
        { name: 'Claims Desk', address: 'claims.desk@cityworks.example', type: 'cc' },
        { name: 'Hidden Copy', address: 'bcc@cityworks.example', type: 'bcc' }
      ],
      attachments: [
        { filename: 'estimate.txt', mimeType: 'text/plain', data: new TextEncoder().encode('Estimate 1,200.') },
        { filename: 'logo.png', mimeType: 'image/png', data: new Uint8Array([1, 2, 3]), hidden: true }
      ]
    });
    const read = await readMsg(msg);
    expect(read.fields).toEqual({
      from: 'Dana Ortiz <dana.ortiz@cityworks.example>',
      to: 'Marcus Hale <marcus.hale@cityworks.example>',
      cc: 'Claims Desk <claims.desk@cityworks.example>',
      sent: 'Tue, 03 Feb 2026 10:05:00 GMT',
      subject: 'RE: Plow 14 claim'
    });
    expect(read.body).toContain('Please confirm the claim number.');
    expect(read.files.map((f) => [f.filename, f.mimeType, new TextDecoder().decode(f.content)])).toEqual([['estimate.txt', 'text/plain', 'Estimate 1,200.']]);
  });

  it('converts an HTML-only body like an .html file', async () => {
    const read = await readMsg(
      makeMsg({
        subject: 'Agenda',
        senderName: 'Clerk',
        senderAddress: 'clerk@city.example',
        sentIso: '2026-01-05T09:00:00Z',
        html: '<html><head><title>x</title></head><body><p>Item one.</p><p>Item two.</p></body></html>',
        recipients: []
      })
    );
    expect(read.body.split('\n\n')).toEqual(['Item one.', 'Item two.']);
    expect(read.fields.to).toBe('');
  });

  it('refuses bytes that are not an Outlook file', async () => {
    expect(await refusal(readMsg(new TextEncoder().encode('From: a\r\n\r\nhello')))).toEqual({ code: 'UNREADABLE_FILE', message: UNREADABLE_EMAIL_MESSAGE });
  });
});

describe('readEml files', () => {
  it('lists attached files in order with their bytes', async () => {
    const pdf = makePdf([[['Attached contract text for the trailer repair.']]]);
    const eml = makeEmlWithFiles(
      { from: 'Dana <dana@x.example>', to: 'Marcus <m@x.example>', subject: 'Files', date: 'Tue, 3 Feb 2026 10:05:00 +0000' },
      'See attached.',
      [
        { filename: 'Contract.pdf', mimeType: 'application/pdf', data: pdf },
        { filename: 'notes.txt', mimeType: 'text/plain', data: new TextEncoder().encode('Notes.') }
      ]
    );
    const read = await readEml(eml);
    expect(read.files.map((f) => [f.filename, f.mimeType, f.content.byteLength])).toEqual([
      ['Contract.pdf', 'application/pdf', pdf.byteLength],
      ['notes.txt', 'text/plain', 6]
    ]);
    expect(read.body.trim()).toBe('See attached.');
  });
});
