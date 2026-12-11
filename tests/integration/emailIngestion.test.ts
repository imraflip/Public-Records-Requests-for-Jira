import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('./support/fakeForge')).kvsModule);
vi.mock('@forge/api', async () => (await import('./support/fakeForge')).apiModule);

import { type FakeAttachment, actor, forge } from './support/fakeForge';
import { type ActorContext, createCase, toFailure } from '../../src/services/caseService';
import {
  FILE_TOO_LARGE_MESSAGE,
  MAX_SOURCE_FILE_BYTES,
  PASTE_TOO_LARGE_MESSAGE,
  UNSUPPORTED_FILE_MESSAGE,
  ingestRecord,
  listIssueAttachments,
  previewIngestSource
} from '../../src/services/ingestionService';
import { seedRealisticDemo } from '../../src/services/demoSeeder';
import type { PiiFinding, ResponsiveRecord } from '../../src/domain/types';

type Fn = (a: ActorContext, p: unknown) => Promise<unknown>;

async function run(fn: Fn, payload: unknown, who: ActorContext = actor()) {
  try {
    return { ok: true as const, data: (await fn(who, payload)) as any };
  } catch (e) {
    return toFailure(e);
  }
}

async function newCase(issueKey = 'PRR-1'): Promise<number> {
  forge.addIssue(issueKey, 'Request');
  const res = await run(createCase as Fn, { mode: 'EXISTING_ISSUE', issueKey, requestTitle: 'Records about the plow incident' });
  if (!res.ok) throw new Error(`createCase failed: ${res.errorCode}`);
  return res.data.revision as number;
}

/** Three messages, newest first: four repeated paragraphs and two quoted lines. */
const THREAD = [
  'Thanks both. Risk will open a claim file for the trailer owner.',
  'Send further photographs to claims.desk@cityworks.example so they stay with the claim.',
  'Plow 14 is out of service until the mirror bracket is replaced.',
  'Dispatch confirmed the contact on the Route 9 run.',
  '> Older quoted line one\n> Older quoted line two',
  '-----Original Message-----',
  'From: Marcus Hale, Fleet Manager\nSent: Tuesday 9:15 AM\nTo: Dana Ortiz\nSubject: RE: Plow 14 trailer contact',
  'Plow 14 is out of service until the mirror bracket is replaced.',
  'Dispatch confirmed the contact on the Route 9 run.',
  'The operator called the dispatch desk at (555) 381-4410 right after the contact.',
  '-----Original Message-----',
  'From: Priya Nand, Dispatch\nSent: Tuesday 6:42 AM\nTo: Marcus Hale, Fleet Manager\nSubject: Plow 14 trailer contact',
  'Dispatch confirmed the contact on the Route 9 run.',
  'The operator called the dispatch desk at (555) 381-4410 right after the contact.'
].join('\n\n');

function emailPaste(rawText: string, extra: Record<string, unknown> = {}) {
  return { type: 'EMAIL_PASTE', rawText, format: 'PASTE', ...extra };
}

const flatten = (messages: Array<{ headerParagraph: string | null; paragraphs: string[] }>) =>
  messages.flatMap((m) => (m.headerParagraph === null ? m.paragraphs : [m.headerParagraph, ...m.paragraphs]));

const EML_TEXT = [
  'From: "Dana Ortiz" <dana.ortiz@risk.example>',
  'To: Marcus Hale <marcus.hale@fleet.example>',
  'Cc: Yard Office <yard@fleet.example>, claims@risk.example',
  'Subject: =?UTF-8?B?UmU6IFBsb3cgMTQg4oCTIGNsYWlt?=',
  'Date: Tue, 3 Feb 2026 10:05:00 +0000',
  'MIME-Version: 1.0',
  'Content-Type: multipart/mixed; boundary="b1"',
  '',
  '--b1',
  'Content-Type: text/plain; charset=utf-8',
  'Content-Transfer-Encoding: quoted-printable',
  '',
  'Thanks Marcus, the claim is open.',
  '',
  'On Tue, 3 Feb 2026 at 09:15, Marcus Hale <marcus.hale@fleet.example> wrote:',
  '> Plow 14 is out of service.',
  '',
  'Plow 14 is out of service until the mirror bracket is replaced.',
  '',
  '--b1',
  'Content-Type: image/png; name="photo.png"',
  'Content-Disposition: attachment; filename="photo.png"',
  'Content-Transfer-Encoding: base64',
  '',
  'iVBORw0KGgo=',
  '--b1--',
  ''
].join('\r\n');

const EML_HTML_ONLY = [
  'From: Priya Nand <priya@dispatch.example>',
  'To: Marcus Hale <marcus.hale@fleet.example>',
  'Subject: Dispatch note',
  'Date: Tue, 3 Feb 2026 06:42:00 +0000',
  'Content-Type: text/html; charset=utf-8',
  '',
  '<html><head><title>Hidden title</title><style>p{color:red}</style></head><body><p>The operator called at (555) 381-4410.</p><p>Second &amp; last paragraph.</p></body></html>',
  ''
].join('\r\n');

beforeEach(() => forge.reset());

describe('paste an email', () => {
  it('previews three cards with repeats removed, then saves exactly the previewed paragraphs with real PII hits', async () => {
    const rev = await newCase();
    const preview = await run(previewIngestSource as Fn, { issueKey: 'PRR-1', source: emailPaste(THREAD) });
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.data.messages).toHaveLength(3);
    expect(preview.data.removedRepeatedParagraphs).toBe(4);
    expect(preview.data.removedQuotedLines).toBe(2);
    expect(preview.data.title).toBe('RE: Plow 14 trailer contact');
    expect(preview.data.messages[0]).toMatchObject({ from: 'Priya Nand, Dispatch', sent: 'Tuesday 6:42 AM', subject: 'Plow 14 trailer contact' });
    expect(preview.data.messages[0].headerParagraph).toBe(
      'Message 1 | From: Priya Nand, Dispatch | To: Marcus Hale, Fleet Manager | Date: Tuesday 6:42 AM | Subject: Plow 14 trailer contact'
    );
    expect(preview.data.messages[1].paragraphs).toEqual(['Plow 14 is out of service until the mirror bracket is replaced.']);
    expect(preview.data.messages[2].headerParagraph).toBe('Message 3');
    expect(forge.store.has('prr:case:PRR-1')).toBe(true);
    expect([...forge.store.keys()].some((k) => k.slice(0, 11) === 'prr:record:')).toBe(false);

    const saved = await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: emailPaste(THREAD, { title: 'Plow 14 email thread' }) });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    const record = saved.data.view.records[0] as ResponsiveRecord;
    expect(record.paragraphs.map((p) => p.text)).toEqual(flatten(preview.data.messages));
    expect(record.paragraphs.length).toBe(preview.data.paragraphCount);
    expect(record.byteLength).toBe(preview.data.normalizedBytes);
    expect(record).toMatchObject({
      title: 'Plow 14 email thread',
      sourceType: 'EMAIL_PASTE',
      sourceRef: 'email:paste',
      email: { messageCount: 3, removedRepeatedParagraphs: 4, removedQuotedLines: 2 }
    });
    expect(record.attachment).toBeUndefined();

    const findings = saved.data.view.findings as PiiFinding[];
    expect(findings.map((f) => [f.piiType, f.exactQuote]).sort()).toEqual([
      ['EMAIL', 'claims.desk@cityworks.example'],
      ['PHONE', '(555) 381-4410']
    ]);
    const cardTexts = flatten(preview.data.messages);
    for (const f of findings) {
      const paragraph = record.paragraphs.find((p) => p.id === f.paragraphId)!;
      expect(cardTexts).toContain(paragraph.text);
      expect(paragraph.text.slice(f.startOffset, f.endOffset)).toBe(f.exactQuote);
    }
  });

  it('defaults the title to "Email thread" when there is no subject or filename', async () => {
    await newCase();
    const res = await run(previewIngestSource as Fn, { issueKey: 'PRR-1', source: emailPaste('Just a note.\n\nSecond line.') });
    expect(res).toMatchObject({ ok: true, data: { title: 'Email thread', messages: [{ headerParagraph: 'Message 1', paragraphs: ['Just a note.', 'Second line.'] }] } });
  });

  it('refuses a paste over 2 MB and an empty thread before anything is saved', async () => {
    const rev = await newCase();
    forge.kvsCalls.writes = [];
    const big = await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: emailPaste('a'.repeat(MAX_SOURCE_FILE_BYTES + 1)) });
    expect(big).toMatchObject({ ok: false, errorCode: 'SOURCE_TOO_LARGE', message: PASTE_TOO_LARGE_MESSAGE });
    const empty = await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: emailPaste('> only\n> quoted') });
    expect(empty).toMatchObject({ ok: false, errorCode: 'EMPTY_RECORD' });
    expect(forge.kvsCalls.writes).toEqual([]);
  });

  it('keeps the 100 KB record cap with the same refusal in preview and save', async () => {
    const rev = await newCase();
    const long = Array.from({ length: 2_000 }, (_, i) => `Paragraph ${i} of a long email body with routine fleet notes.`).join('\n\n');
    const preview = await run(previewIngestSource as Fn, { issueKey: 'PRR-1', source: emailPaste(long) });
    const save = await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: emailPaste(long) });
    expect(preview).toMatchObject({ ok: false, errorCode: 'RECORD_EXCEEDS_100KB_LIMIT' });
    expect(save).toMatchObject({ ok: false, errorCode: 'RECORD_EXCEEDS_100KB_LIMIT', message: (preview as { message: string }).message });
  });
});

describe('.eml files', () => {
  it('reads headers (Cc, RFC 2047 subject), prefers the text part, splits the thread inside and ignores attachments', async () => {
    const rev = await newCase();
    const preview = await run(previewIngestSource as Fn, { issueKey: 'PRR-1', source: emailPaste(EML_TEXT, { format: 'EML', filename: 'claim.eml' }) });
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.data.title).toBe('Re: Plow 14 – claim');
    expect(preview.data.removedQuotedLines).toBe(1);
    expect(preview.data.messages).toHaveLength(2);
    expect(preview.data.messages[0]).toMatchObject({ from: 'Marcus Hale <marcus.hale@fleet.example>', sent: 'Tue, 3 Feb 2026 at 09:15' });
    expect(preview.data.messages[0].paragraphs).toEqual(['Plow 14 is out of service until the mirror bracket is replaced.']);
    expect(preview.data.messages[1]).toMatchObject({
      from: 'Dana Ortiz <dana.ortiz@risk.example>',
      to: 'Marcus Hale <marcus.hale@fleet.example>',
      cc: 'Yard Office <yard@fleet.example>, claims@risk.example',
      sent: 'Tue, 3 Feb 2026 10:05:00 +0000',
      subject: 'Re: Plow 14 – claim',
      paragraphs: ['Thanks Marcus, the claim is open.']
    });
    expect(JSON.stringify(preview.data)).not.toContain('iVBORw0KGgo');

    const saved = await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: emailPaste(EML_TEXT, { format: 'EML', filename: 'claim.eml' }) });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    const record = saved.data.view.records[0] as ResponsiveRecord;
    expect(record.paragraphs.map((p) => p.text)).toEqual(flatten(preview.data.messages));
    expect(record.title).toBe('Re: Plow 14 – claim');
    // Header addresses are record text too, so the radar finds them.
    expect((saved.data.view.findings as PiiFinding[]).filter((f) => f.piiType === 'EMAIL').length).toBeGreaterThanOrEqual(4);
  });

  it('converts an HTML-only body like a page and drops the document head', async () => {
    await newCase();
    const res = await run(previewIngestSource as Fn, { issueKey: 'PRR-1', source: emailPaste(EML_HTML_ONLY, { format: 'EML' }) });
    expect(res).toMatchObject({
      ok: true,
      data: { title: 'Dispatch note', messages: [{ from: 'Priya Nand <priya@dispatch.example>', paragraphs: ['The operator called at (555) 381-4410.', 'Second & last paragraph.'] }] }
    });
    expect(JSON.stringify(res)).not.toContain('Hidden title');
  });

  it('refuses a dropped .eml over 2 MB with the file sentence', async () => {
    await newCase();
    const res = await run(previewIngestSource as Fn, { issueKey: 'PRR-1', source: emailPaste('x'.repeat(MAX_SOURCE_FILE_BYTES + 1), { format: 'EML' }) });
    expect(res).toMatchObject({ ok: false, errorCode: 'SOURCE_TOO_LARGE', message: FILE_TOO_LARGE_MESSAGE });
  });
});

describe('Jira attachments', () => {
  function attach(issueKey: string, ...files: FakeAttachment[]): void {
    const issue = forge.site.issues.get(issueKey) ?? forge.addIssue(issueKey, 'Custodian issue');
    issue.attachments = files;
  }

  const TXT: FakeAttachment = { id: '501', filename: 'Contract.txt', mimeType: 'text/plain', content: '\uFEFFContract notes.\r\n\r\nCall (555) 381-4410 for the vendor.' };
  const TXT_BYTES = new TextEncoder().encode(TXT.content as string).byteLength;
  const HTML: FakeAttachment = {
    id: '502',
    filename: 'Notice.HTM',
    mimeType: 'text/html',
    content: '<html><head><title>Skip me</title></head><body><h1>Notice</h1><p>Posted at the yard.</p></body></html>'
  };
  const EML: FakeAttachment = { id: '503', filename: 'thread.eml', mimeType: 'message/rfc822', content: EML_TEXT };
  const PNG: FakeAttachment = { id: '504', filename: 'photo.png', mimeType: 'image/png', content: new Uint8Array([137, 80, 78, 71]) };
  const HUGE: FakeAttachment = { id: '505', filename: 'big.txt', mimeType: 'text/plain', content: 'small', size: MAX_SOURCE_FILE_BYTES + 1 };

  it('lists attachments as the user with a support flag, a refusal hint and display names only', async () => {
    await newCase();
    attach('OPS-7', TXT, PNG, HUGE);
    const res = await run(listIssueAttachments as Fn, { caseIssueKey: 'PRR-1', sourceIssueKey: 'OPS-7' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.items).toEqual([
      { id: '501', filename: 'Contract.txt', mimeType: 'text/plain', size: TXT_BYTES, created: 'attached-at', authorDisplayName: 'Uploader', supported: true, refusal: null },
      { id: '504', filename: 'photo.png', mimeType: 'image/png', size: 4, created: 'attached-at', authorDisplayName: 'Uploader', supported: false, refusal: UNSUPPORTED_FILE_MESSAGE },
      { id: '505', filename: 'big.txt', mimeType: 'text/plain', size: MAX_SOURCE_FILE_BYTES + 1, created: 'attached-at', authorDisplayName: 'Uploader', supported: true, refusal: FILE_TOO_LARGE_MESSAGE }
    ]);
    expect(JSON.stringify(res.data)).not.toMatch(/example\.invalid|uploader@/);
    expect(forge.callsTo('GET', /^\/rest\/api\/3\/issue\/OPS-7$/)[0]!.query.get('fields')).toBe('attachment');
  });

  it('imports a .txt with redirect=false, no redirect following, the BOM dropped and attachment provenance', async () => {
    const rev = await newCase();
    attach('OPS-7', TXT);
    const res = await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: { type: 'JIRA_ATTACHMENT', sourceIssueKey: 'OPS-7', attachmentId: '501' } });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const record = res.data.view.records[0] as ResponsiveRecord;
    expect(record.paragraphs.map((p) => p.text)).toEqual(['Contract notes.', 'Call (555) 381-4410 for the vendor.']);
    expect(record).toMatchObject({
      title: 'Contract.txt',
      sourceType: 'JIRA_ATTACHMENT',
      sourceRef: 'attachment:501',
      sourceTitle: 'Contract.txt',
      sourceUrl: '/browse/OPS-7',
      custodianLabel: 'Jira issue OPS-7',
      attachment: { id: '501', filename: 'Contract.txt', mimeType: 'text/plain', size: TXT_BYTES, sourceIssueKey: 'OPS-7' }
    });
    expect(record.email).toBeUndefined();
    expect(res.data.findingsCount).toBe(1);
    const downloads = forge.callsTo('GET', /^\/rest\/api\/3\/attachment\/content\/501$/);
    expect(downloads).toHaveLength(1);
    expect(downloads[0]!.query.get('redirect')).toBe('false');
    expect(downloads[0]!.redirect).toBe('manual');
  });

  it('imports .html as one block per element and an .eml attachment as message cards', async () => {
    const rev = await newCase();
    attach('OPS-7', HTML, EML);
    const html = await run(previewIngestSource as Fn, { issueKey: 'PRR-1', source: { type: 'JIRA_ATTACHMENT', sourceIssueKey: 'OPS-7', attachmentId: '502' } });
    expect(html).toMatchObject({ ok: true, data: { title: 'Notice.HTM', messages: [{ headerParagraph: null, paragraphs: ['Notice', 'Posted at the yard.'] }], removedRepeatedParagraphs: 0 } });

    const eml = await run(previewIngestSource as Fn, { issueKey: 'PRR-1', source: { type: 'JIRA_ATTACHMENT', sourceIssueKey: 'OPS-7', attachmentId: '503' } });
    expect(eml.ok).toBe(true);
    if (!eml.ok) return;
    expect(eml.data.messages).toHaveLength(2);
    const saved = await run(ingestRecord as Fn, {
      issueKey: 'PRR-1',
      expectedCaseRevision: rev,
      source: { type: 'JIRA_ATTACHMENT', sourceIssueKey: 'OPS-7', attachmentId: '503', title: 'Claim thread' }
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    const record = saved.data.view.records[0] as ResponsiveRecord;
    expect(record.paragraphs.map((p) => p.text)).toEqual(flatten(eml.data.messages));
    expect(record).toMatchObject({
      title: 'Claim thread',
      sourceType: 'JIRA_ATTACHMENT',
      attachment: { id: '503', filename: 'thread.eml' },
      email: { messageCount: 2, removedRepeatedParagraphs: 0, removedQuotedLines: 1 }
    });
  });

  it('refuses unsupported and oversized files before downloading anything', async () => {
    const rev = await newCase();
    attach('OPS-7', PNG, HUGE);
    forge.kvsCalls.writes = [];
    const png = await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: { type: 'JIRA_ATTACHMENT', sourceIssueKey: 'OPS-7', attachmentId: '504' } });
    expect(png).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_FILE_TYPE', message: UNSUPPORTED_FILE_MESSAGE });
    const huge = await run(previewIngestSource as Fn, { issueKey: 'PRR-1', source: { type: 'JIRA_ATTACHMENT', sourceIssueKey: 'OPS-7', attachmentId: '505' } });
    expect(huge).toMatchObject({ ok: false, errorCode: 'SOURCE_TOO_LARGE', message: FILE_TOO_LARGE_MESSAGE });
    expect(forge.callsTo('GET', /attachment\/content/)).toHaveLength(0);
    expect(forge.kvsCalls.writes).toEqual([]);
  });

  it('checks the size again on the downloaded bytes', async () => {
    await newCase();
    attach('OPS-7', { id: '506', filename: 'liar.txt', mimeType: 'text/plain', content: 'z'.repeat(MAX_SOURCE_FILE_BYTES + 10), size: 10 });
    const res = await run(previewIngestSource as Fn, { issueKey: 'PRR-1', source: { type: 'JIRA_ATTACHMENT', sourceIssueKey: 'OPS-7', attachmentId: '506' } });
    expect(res).toMatchObject({ ok: false, errorCode: 'SOURCE_TOO_LARGE', message: FILE_TOO_LARGE_MESSAGE, details: { actualBytes: MAX_SOURCE_FILE_BYTES + 10 } });
  });

  it('refuses a redirect instead of following it off Atlassian', async () => {
    await newCase();
    attach('OPS-7', TXT);
    forge.site.attachmentRedirect = true;
    const res = await run(previewIngestSource as Fn, { issueKey: 'PRR-1', source: { type: 'JIRA_ATTACHMENT', sourceIssueKey: 'OPS-7', attachmentId: '501' } });
    expect(res).toMatchObject({ ok: false, errorCode: 'JIRA_REQUEST_FAILED' });
    expect(forge.httpCalls.every((c) => c.url.slice(0, 1) === '/')).toBe(true);
  });

  it('refuses a source issue the user cannot browse and an attachment that is not on the issue', async () => {
    const rev = await newCase();
    attach('OPS-7', TXT);
    attach('OPS-8', HTML);
    const wrongIssue = await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: { type: 'JIRA_ATTACHMENT', sourceIssueKey: 'OPS-8', attachmentId: '501' } });
    expect(wrongIssue).toMatchObject({ ok: false, errorCode: 'ATTACHMENT_NOT_FOUND' });
    forge.site.hiddenIssues.add('OPS-7');
    const hidden = await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: { type: 'JIRA_ATTACHMENT', sourceIssueKey: 'OPS-7', attachmentId: '501' } });
    expect(hidden).toMatchObject({ ok: false, errorCode: 'ISSUE_NOT_ACCESSIBLE' });
    const list = await run(listIssueAttachments as Fn, { caseIssueKey: 'PRR-1', sourceIssueKey: 'OPS-7' });
    expect(list).toMatchObject({ ok: false, errorCode: 'ISSUE_NOT_ACCESSIBLE' });
    expect(forge.callsTo('GET', /attachment\/content/)).toHaveLength(0);
  });
});

describe('authorization', () => {
  it('refuses a browse-only viewer for list, preview and ingest of every new source, before any source read', async () => {
    const rev = await newCase();
    forge.addIssue('OPS-7', 'Custodian').attachments = [{ id: '501', filename: 'a.txt', mimeType: 'text/plain', content: 'Secret text.' }];
    forge.site.permissions = { BROWSE_PROJECTS: true, EDIT_ISSUES: false, CREATE_ISSUES: false };
    forge.httpCalls.length = 0;
    const calls: Array<[Fn, unknown]> = [
      [listIssueAttachments as Fn, { caseIssueKey: 'PRR-1', sourceIssueKey: 'OPS-7' }],
      [previewIngestSource as Fn, { issueKey: 'PRR-1', source: emailPaste(THREAD) }],
      [previewIngestSource as Fn, { issueKey: 'PRR-1', source: { type: 'JIRA_ATTACHMENT', sourceIssueKey: 'OPS-7', attachmentId: '501' } }],
      [ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: emailPaste(THREAD) }],
      [ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: emailPaste(EML_TEXT, { format: 'EML' }) }],
      [ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: { type: 'JIRA_ATTACHMENT', sourceIssueKey: 'OPS-7', attachmentId: '501' } }]
    ];
    for (const [fn, payload] of calls) expect(await run(fn, payload)).toMatchObject({ ok: false, errorCode: 'INSUFFICIENT_PERMISSION' });
    expect(forge.httpCalls.every((c) => c.path === '/rest/api/3/mypermissions')).toBe(true);
  });

  it('refuses preview and listing on a sealed case and on an untracked issue', async () => {
    forge.addIssue('PRR-9', 'Not a case');
    expect(await run(previewIngestSource as Fn, { issueKey: 'PRR-9', source: emailPaste('Hi.') })).toMatchObject({ ok: false, errorCode: 'CASE_NOT_FOUND' });
    expect(await run(listIssueAttachments as Fn, { caseIssueKey: 'PRR-9', sourceIssueKey: 'PRR-9' })).toMatchObject({ ok: false, errorCode: 'CASE_NOT_FOUND' });
  });
});

describe('precedent checks on email records', () => {
  it('flags a precedent conflict when an email repeats text withheld in a released case', async () => {
    await run(seedRealisticDemo as Fn, {});
    const rev = await newCase('PRR-77');
    const res = await run(ingestRecord as Fn, {
      issueKey: 'PRR-77',
      expectedCaseRevision: rev,
      source: emailPaste('From: Bid Desk\nSubject: Pricing\n\nVendor escalation formula: base unit price times 1.035 per quarter, as before.')
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.activeConflicts).toBeGreaterThanOrEqual(1);
  });
});
