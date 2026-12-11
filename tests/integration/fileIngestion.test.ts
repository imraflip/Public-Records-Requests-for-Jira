import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@forge/kvs', async () => (await import('./support/fakeForge')).kvsModule);
vi.mock('@forge/api', async () => (await import('./support/fakeForge')).apiModule);

import { type FakeAttachment, actor, forge } from './support/fakeForge';
import { type ActorContext, createCase, toFailure } from '../../src/services/caseService';
import {
  MAX_EMAILS_LISTED,
  NOT_INSIDE_EMAIL_MESSAGE,
  OPEN_EMAIL_NOTE,
  TOO_MANY_PARTS_MESSAGE,
  UNSUPPORTED_FILE_MESSAGE,
  ingestRecord,
  listIssueAttachments,
  previewIngestSource
} from '../../src/services/ingestionService';
import { SCANNED_PDF_MESSAGE, UNREADABLE_DOCX_MESSAGE, UNREADABLE_EMAIL_MESSAGE, UNREADABLE_PDF_MESSAGE } from '../../src/services/fileReaders';
import { seedRealisticDemo } from '../../src/services/demoSeeder';
import { MAX_RECORD_BYTES, deriveRecordId } from '../../src/domain/normalizer';
import type { PiiFinding, ResponsiveRecord } from '../../src/domain/types';
import { makeDocx, makeEmlWithFiles, makeMsg, makePdf } from '../fixtures/fileFixtures';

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

function attach(issueKey: string, ...files: FakeAttachment[]): void {
  const issue = forge.site.issues.get(issueKey) ?? forge.addIssue(issueKey, 'Custodian issue');
  issue.attachments = files;
}

const att = (attachmentId: string, extra: Record<string, unknown> = {}) => ({ type: 'JIRA_ATTACHMENT', sourceIssueKey: 'OPS-7', attachmentId, ...extra });

type Card = { headerParagraph: string | null; paragraphs: string[] };
type PreviewPart = { index: number; total: number; title: string; paragraphCount: number; normalizedBytes: number; start: { card: number; paragraph: number } };

/** Every saved paragraph in order, as the preview cards show them. */
const flatten = (messages: Card[]) => messages.flatMap((m) => (m.headerParagraph === null ? m.paragraphs : [m.headerParagraph, ...m.paragraphs]));

/** The preview's paragraphs cut where each part starts. */
function previewParts(messages: Card[], parts: PreviewPart[]): string[][] {
  const flat: Array<{ text: string; card: number; paragraph: number }> = [];
  messages.forEach((m, card) => {
    if (m.headerParagraph !== null) flat.push({ text: m.headerParagraph, card, paragraph: -1 });
    m.paragraphs.forEach((text, paragraph) => flat.push({ text, card, paragraph }));
  });
  const starts = parts.map((p) => flat.findIndex((f) => f.card === p.start.card && f.paragraph === p.start.paragraph));
  return starts.map((s, k) => flat.slice(s, starts[k + 1] ?? flat.length).map((f) => f.text));
}

const recordKeys = () => [...forge.store.keys()].filter((k) => k.slice(0, 11) === 'prr:record:' || k.slice(0, 13) === 'prr:findings:');

const PDF = makePdf([
  [['Trailer contact memo'], ['The operator reported the contact to', 'dispatch right away.'], ['Reach the claims desk at claims.desk@cityworks.example', 'or (555) 381-4410.']],
  [['Second page: the trailer was repaired', 'by the fleet shop.']]
]);
const PDF_PARAGRAPHS = [
  'Trailer contact memo',
  'The operator reported the contact to dispatch right away.',
  'Reach the claims desk at claims.desk@cityworks.example or (555) 381-4410.',
  'Second page: the trailer was repaired by the fleet shop.'
];

/** About 1 KB per paragraph, every paragraph distinct. */
function longParagraphs(count: number, prefix = 'Log entry'): string[] {
  return Array.from({ length: count }, (_, i) => `${prefix} ${i + 1}. ` + `Crew ${i % 7} checked culvert ${i} and logged routine drainage notes for the district. `.repeat(12).trim());
}

beforeEach(() => forge.reset());

describe('PDF, Word and Outlook attachments', () => {
  it('imports a PDF text layer as exact paragraphs with email and phone PII, and the preview equals the saved record', async () => {
    const rev = await newCase();
    attach('OPS-7', { id: '601', filename: 'Contact memo.PDF', mimeType: 'application/pdf', content: PDF });
    const preview = await run(previewIngestSource as Fn, { issueKey: 'PRR-1', source: att('601') });
    expect(preview).toMatchObject({ ok: true, data: { title: 'Contact memo.PDF', parts: [], messages: [{ headerParagraph: null, paragraphs: PDF_PARAGRAPHS }] } });

    const saved = await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: att('601') });
    expect(saved.ok).toBe(true);
    if (!saved.ok || !preview.ok) return;
    const record = saved.data.view.records[0] as ResponsiveRecord;
    expect(record.paragraphs.map((p) => p.text)).toEqual(PDF_PARAGRAPHS);
    expect(record.byteLength).toBe(preview.data.normalizedBytes);
    expect(record).toMatchObject({
      sourceType: 'JIRA_ATTACHMENT',
      sourceRef: 'attachment:601',
      attachment: { id: '601', filename: 'Contact memo.PDF', mimeType: 'application/pdf', size: PDF.byteLength, sourceIssueKey: 'OPS-7' }
    });
    expect(record.part).toBeUndefined();
    expect(saved.data.recordIds).toEqual([record.recordId]);
    const findings = saved.data.view.findings as PiiFinding[];
    expect(findings.map((f) => [f.piiType, f.paragraphId, f.exactQuote]).sort()).toEqual([
      ['EMAIL', 'P-03', 'claims.desk@cityworks.example'],
      ['PHONE', 'P-03', '(555) 381-4410']
    ]);
    for (const f of findings) expect(PDF_PARAGRAPHS[2]!.slice(f.startOffset, f.endOffset)).toBe(f.exactQuote);
  });

  it('refuses a scanned PDF and an unreadable PDF before anything is saved', async () => {
    const rev = await newCase();
    attach(
      'OPS-7',
      { id: '602', filename: 'scan.pdf', mimeType: 'application/pdf', content: makePdf([[], [], []]) },
      { id: '603', filename: 'broken.pdf', mimeType: 'application/pdf', content: '%PDF-1.4 truncated' }
    );
    forge.kvsCalls.writes = [];
    expect(await run(previewIngestSource as Fn, { issueKey: 'PRR-1', source: att('602') })).toMatchObject({ ok: false, errorCode: 'UNREADABLE_FILE', message: SCANNED_PDF_MESSAGE });
    expect(await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: att('602') })).toMatchObject({ ok: false, errorCode: 'UNREADABLE_FILE', message: SCANNED_PDF_MESSAGE });
    expect(await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: att('603') })).toMatchObject({ ok: false, errorCode: 'UNREADABLE_FILE', message: UNREADABLE_PDF_MESSAGE });
    expect(forge.kvsCalls.writes).toEqual([]);
    expect(recordKeys()).toEqual([]);
  });

  it('imports a .docx as its Word paragraphs and refuses one that cannot be read', async () => {
    const rev = await newCase();
    attach(
      'OPS-7',
      { id: '611', filename: 'Permit notes.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', content: makeDocx(['Permit notes', 'Applicant phone (555) 777-0142.', 'Filed & closed.']) },
      { id: '612', filename: 'bad.docx', mimeType: 'application/octet-stream', content: 'not a zip' },
      { id: '613', filename: 'old.doc', mimeType: 'application/msword', content: 'binary' }
    );
    const saved = await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: att('611') });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    const record = saved.data.view.records[0] as ResponsiveRecord;
    expect(record.paragraphs.map((p) => p.text)).toEqual(['Permit notes', 'Applicant phone (555) 777-0142.', 'Filed & closed.']);
    expect(record.title).toBe('Permit notes.docx');
    expect((saved.data.view.findings as PiiFinding[]).map((f) => f.piiType)).toEqual(['PHONE']);
    const rev2 = saved.data.view.revision as number;
    expect(await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev2, source: att('612') })).toMatchObject({ ok: false, errorCode: 'UNREADABLE_FILE', message: UNREADABLE_DOCX_MESSAGE });
    expect(await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev2, source: att('613') })).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_FILE_TYPE', message: UNSUPPORTED_FILE_MESSAGE });
  });

  it('imports a .msg with Cc, an HTML-only body and one attachment as message cards, preview equal to saved', async () => {
    const rev = await newCase();
    const msg = makeMsg({
      subject: 'RE: Plow 14 claim',
      senderName: 'Dana Ortiz',
      senderAddress: 'dana.ortiz@risk.example',
      sentIso: '2026-02-03T10:05:00Z',
      html: '<html><body><p>Please confirm the claim number.</p><p>From: Marcus Hale<br>Sent: Monday 9:15 AM<br>Subject: Plow 14 claim</p><p>The trailer was repaired. Call (555) 381-4410.</p></body></html>',
      recipients: [
        { name: 'Marcus Hale', address: 'marcus.hale@fleet.example', type: 'to' },
        { name: 'Claims Desk', address: 'claims.desk@risk.example', type: 'cc' }
      ],
      attachments: [{ filename: 'estimate.txt', mimeType: 'text/plain', data: new TextEncoder().encode('Estimate total 1,200.') }]
    });
    attach('OPS-7', { id: '621', filename: 'claim.msg', mimeType: 'application/vnd.ms-outlook', content: msg });
    const preview = await run(previewIngestSource as Fn, { issueKey: 'PRR-1', source: att('621') });
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.data.title).toBe('RE: Plow 14 claim');
    expect(preview.data.messages).toHaveLength(2);
    expect(preview.data.messages[0]).toMatchObject({ from: 'Marcus Hale', sent: 'Monday 9:15 AM', paragraphs: ['The trailer was repaired. Call (555) 381-4410.'] });
    expect(preview.data.messages[1]).toMatchObject({
      from: 'Dana Ortiz <dana.ortiz@risk.example>',
      to: 'Marcus Hale <marcus.hale@fleet.example>',
      cc: 'Claims Desk <claims.desk@risk.example>',
      sent: 'Tue, 03 Feb 2026 10:05:00 GMT',
      paragraphs: ['Please confirm the claim number.']
    });
    const saved = await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: att('621') });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    const record = saved.data.view.records[0] as ResponsiveRecord;
    expect(record.paragraphs.map((p) => p.text)).toEqual(flatten(preview.data.messages));
    expect(record.email).toEqual({ messageCount: 2, removedRepeatedParagraphs: 0, removedQuotedLines: 0 });
  });

  it('refuses a .msg that cannot be read', async () => {
    await newCase();
    attach('OPS-7', { id: '622', filename: 'junk.msg', mimeType: 'application/vnd.ms-outlook', content: 'From: nobody' });
    expect(await run(previewIngestSource as Fn, { issueKey: 'PRR-1', source: att('622') })).toMatchObject({ ok: false, errorCode: 'UNREADABLE_FILE', message: UNREADABLE_EMAIL_MESSAGE });
  });
});

describe('automatic parts over 100 KB', () => {
  const LONG = longParagraphs(250).join('\n\n');

  it('previews the parts, then saves each as its own record matching the preview, numbered and titled', async () => {
    const rev = await newCase();
    attach('OPS-7', { id: '631', filename: 'Maintenance log.txt', mimeType: 'text/plain', content: LONG });
    const preview = await run(previewIngestSource as Fn, { issueKey: 'PRR-1', source: att('631') });
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    const parts = preview.data.parts as PreviewPart[];
    expect(parts.length).toBe(3);
    expect(parts.map((p) => p.title)).toEqual(['Maintenance log.txt, part 1 of 3', 'Maintenance log.txt, part 2 of 3', 'Maintenance log.txt, part 3 of 3']);
    expect(parts[0]!.start).toEqual({ card: 0, paragraph: 0 });
    expect(preview.data.paragraphCount).toBe(250);

    const saved = await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: att('631', { title: 'Fleet log' }) });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    const records = saved.data.view.records as ResponsiveRecord[];
    expect(records.map((r) => r.title)).toEqual(['Fleet log, part 1 of 3', 'Fleet log, part 2 of 3', 'Fleet log, part 3 of 3']);
    expect(saved.data.recordIds).toEqual(records.map((r) => r.recordId));
    expect(new Set(saved.data.recordIds).size).toBe(3);
    const expected = previewParts(preview.data.messages, parts);
    records.forEach((r, k) => {
      expect(r.part).toEqual({ index: k + 1, total: 3 });
      expect(r.paragraphs[0]!.id).toBe('P-01');
      expect(r.byteLength).toBeLessThanOrEqual(MAX_RECORD_BYTES);
      expect(r.byteLength).toBe(parts[k]!.normalizedBytes);
      expect(r.paragraphs.map((p) => p.text)).toEqual(expected[k]);
      expect(r).toMatchObject({ sourceRef: 'attachment:631', attachment: { id: '631', filename: 'Maintenance log.txt' } });
    });
    expect(records.flatMap((r) => r.paragraphs.map((p) => p.text))).toEqual(longParagraphs(250));
    expect(saved.data.view.case.records).toHaveLength(3);
    expect(saved.data.view.revision).toBe(rev + 1);
  });

  it('splits a long email so a message header never ends a part, using the officer title', async () => {
    const rev = await newCase();
    const older = longParagraphs(60, 'Older note').join('\n\n');
    const newer = longParagraphs(60, 'Newer note').join('\n\n');
    const body = `${newer}\r\n\r\nFrom: Marcus Hale\r\nSent: Monday\r\nSubject: Claim\r\n\r\n${older}`;
    const eml = ['From: Dana <dana@x.example>', 'To: Marcus <m@x.example>', 'Subject: RE: Claim', 'Date: Tue, 3 Feb 2026 10:05:00 +0000', 'Content-Type: text/plain; charset=utf-8', '', body].join('\r\n');
    attach('OPS-7', { id: '632', filename: 'claim.eml', mimeType: 'message/rfc822', content: eml });
    const preview = await run(previewIngestSource as Fn, { issueKey: 'PRR-1', source: att('632') });
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.data.parts.length).toBe(2);
    const saved = await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: att('632', { title: 'RE: Claim' }) });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    const records = saved.data.view.records as ResponsiveRecord[];
    expect(records.map((r) => r.title)).toEqual(['RE: Claim, part 1 of 2', 'RE: Claim, part 2 of 2']);
    const expected = previewParts(preview.data.messages, preview.data.parts);
    records.forEach((r, k) => {
      expect(r.paragraphs.map((p) => p.text)).toEqual(expected[k]);
      expect(r.paragraphs[r.paragraphs.length - 1]!.text.slice(0, 8)).not.toBe('Message ');
      expect(r.email).toEqual({ messageCount: 2, removedRepeatedParagraphs: 0, removedQuotedLines: 0 });
    });
    expect(records[0]!.paragraphs.some((p) => p.text.slice(0, 10) === 'Message 2 ')).toBe(true);
  });

  it('splits a dropped .eml into parts too, but keeps the 100 KB refusal for pasted text', async () => {
    const rev = await newCase();
    const eml = ['From: Dana <dana@x.example>', 'Subject: Long note', 'Content-Type: text/plain; charset=utf-8', '', longParagraphs(150).join('\r\n\r\n')].join('\r\n');
    const dropped = await run(previewIngestSource as Fn, { issueKey: 'PRR-1', source: { type: 'EMAIL_PASTE', format: 'EML', rawText: eml, filename: 'long.eml' } });
    expect(dropped).toMatchObject({ ok: true, data: { title: 'Long note' } });
    if (dropped.ok) expect(dropped.data.parts.length).toBe(2);
    const pasted = await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: { type: 'EMAIL_PASTE', format: 'PASTE', rawText: longParagraphs(150).join('\n\n') } });
    expect(pasted).toMatchObject({ ok: false, errorCode: 'RECORD_EXCEEDS_100KB_LIMIT' });
    const structured = await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: { type: 'STRUCTURED_PASTE', title: 'x', rawText: longParagraphs(150).join('\n\n') } });
    expect(structured).toMatchObject({ ok: false, errorCode: 'RECORD_EXCEEDS_100KB_LIMIT' });
  });

  it('saves all parts or none when the case write fails', async () => {
    const rev = await newCase();
    attach('OPS-7', { id: '633', filename: 'log.txt', mimeType: 'text/plain', content: LONG });
    forge.kvsFaults.failSetKeys.add('prr:case:PRR-1');
    const res = await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: att('633') });
    expect(res.ok).toBe(false);
    forge.kvsFaults.failSetKeys.clear();
    expect(recordKeys()).toEqual([]);
  });

  it('saves none when a later part cannot be written', async () => {
    const rev = await newCase();
    attach('OPS-7', { id: '634', filename: 'log.txt', mimeType: 'text/plain', content: LONG });
    const third = deriveRecordId({ issueKey: 'PRR-1', sourceType: 'JIRA_ATTACHMENT', sourceRef: 'attachment:634#part-3', importedAt: actor().nowIso });
    forge.kvsFaults.failSetKeys.add(`prr:record:PRR-1:${third}`);
    const res = await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: att('634') });
    forge.kvsFaults.failSetKeys.clear();
    expect(res.ok).toBe(false);
    expect(recordKeys()).toEqual([]);
    const after = await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: att('634') });
    expect(after.ok).toBe(true);
    if (after.ok) expect(after.data.recordIds[2]).toBe(third);
  });

  it('refuses a file that would need more than 20 records', async () => {
    const rev = await newCase();
    // 33 paragraphs of 60 KB (under the 2 MB file cap): no two fit one record, so 33 parts would be needed.
    const huge = Array.from({ length: 33 }, (_, i) => `Block ${i} ` + 'w'.repeat(60_000)).join('\n\n');
    attach('OPS-7', { id: '635', filename: 'dump.txt', mimeType: 'text/plain', content: huge });
    forge.kvsCalls.writes = [];
    expect(await run(previewIngestSource as Fn, { issueKey: 'PRR-1', source: att('635') })).toMatchObject({ ok: false, errorCode: 'SOURCE_TOO_LARGE', message: TOO_MANY_PARTS_MESSAGE });
    expect(await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: att('635') })).toMatchObject({ ok: false, errorCode: 'SOURCE_TOO_LARGE', message: TOO_MANY_PARTS_MESSAGE });
    expect(forge.kvsCalls.writes).toEqual([]);
  });
});

describe('files inside an email', () => {
  const pdf = makePdf([[['Contract terms for the', 'trailer repair.'], ['Vendor contact:', 'vendor@repairs.example.']]]);
  const eml = makeEmlWithFiles(
    { from: 'Dana <dana@x.example>', to: 'Marcus <m@x.example>', subject: 'Signed contract', date: 'Tue, 3 Feb 2026 10:05:00 +0000' },
    'The signed contract is attached.',
    [
      { filename: 'Contract.pdf', mimeType: 'application/pdf', data: pdf },
      { filename: 'notes.txt', mimeType: 'text/plain', data: new TextEncoder().encode('Call (555) 381-4410.') },
      { filename: 'photo.png', mimeType: 'image/png', data: new Uint8Array([137, 80, 78, 71]) }
    ]
  );
  const msg = makeMsg({
    subject: 'Estimate',
    senderName: 'Shop',
    senderAddress: 'shop@repairs.example',
    sentIso: '2026-02-02T08:00:00Z',
    body: 'Estimate attached.',
    recipients: [{ name: 'Marcus', address: 'm@x.example', type: 'to' }],
    attachments: [{ filename: 'estimate.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', data: makeDocx(['Estimate', 'Total 1,200.']) }]
  });

  it('lists the files inside .eml and .msg attachments under their email, with the same refusal rule', async () => {
    await newCase();
    attach(
      'OPS-7',
      { id: '701', filename: 'plow14-claim.eml', mimeType: 'message/rfc822', content: eml },
      { id: '702', filename: 'estimate.msg', mimeType: 'application/vnd.ms-outlook', content: msg },
      { id: '703', filename: 'memo.txt', mimeType: 'text/plain', content: 'Memo.' }
    );
    const res = await run(listIssueAttachments as Fn, { caseIssueKey: 'PRR-1', sourceIssueKey: 'OPS-7' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const [emlItem, msgItem, txtItem] = res.data.items;
    expect(emlItem.children).toEqual([
      { parentId: '701', index: 0, filename: 'Contract.pdf', mimeType: 'application/pdf', size: pdf.byteLength, supported: true, refusal: null },
      { parentId: '701', index: 1, filename: 'notes.txt', mimeType: 'text/plain', size: 20, supported: true, refusal: null },
      { parentId: '701', index: 2, filename: 'photo.png', mimeType: 'image/png', size: 4, supported: false, refusal: UNSUPPORTED_FILE_MESSAGE }
    ]);
    expect(msgItem.children.map((c: { filename: string; supported: boolean }) => [c.filename, c.supported])).toEqual([['estimate.docx', true]]);
    expect(txtItem.children).toBeUndefined();
    expect(txtItem.childrenNote).toBeUndefined();
  });

  it('reads the files of at most 10 emails per list; later emails carry a note', async () => {
    await newCase();
    const emails = Array.from({ length: MAX_EMAILS_LISTED + 2 }, (_, i): FakeAttachment => ({ id: String(800 + i), filename: `m${i}.eml`, mimeType: 'message/rfc822', content: eml }));
    attach('OPS-7', ...emails);
    const res = await run(listIssueAttachments as Fn, { caseIssueKey: 'PRR-1', sourceIssueKey: 'OPS-7' });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.items.filter((i: { children?: unknown[] }) => i.children?.length === 3)).toHaveLength(MAX_EMAILS_LISTED);
    expect(res.data.items.slice(MAX_EMAILS_LISTED).map((i: { childrenNote?: string; children?: unknown }) => [i.childrenNote, i.children])).toEqual([
      [OPEN_EMAIL_NOTE, undefined],
      [OPEN_EMAIL_NOTE, undefined]
    ]);
    expect(forge.callsTo('GET', /attachment\/content/)).toHaveLength(MAX_EMAILS_LISTED);
  });

  it('imports a PDF inside an email as its own record with parent provenance, preview equal to saved', async () => {
    const rev = await newCase();
    attach('OPS-7', { id: '701', filename: 'plow14-claim.eml', mimeType: 'message/rfc822', content: eml });
    const preview = await run(previewIngestSource as Fn, { issueKey: 'PRR-1', source: att('701', { nestedIndex: 0 }) });
    expect(preview).toMatchObject({ ok: true, data: { title: 'Contract.pdf', messages: [{ headerParagraph: null, paragraphs: ['Contract terms for the trailer repair.', 'Vendor contact: vendor@repairs.example.'] }] } });
    const saved = await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: att('701', { nestedIndex: 0 }) });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    const record = saved.data.view.records[0] as ResponsiveRecord;
    expect(record).toMatchObject({
      title: 'Contract.pdf',
      sourceRef: 'attachment:701:0',
      sourceTitle: 'Contract.pdf',
      attachment: { id: '701', filename: 'Contract.pdf', mimeType: 'application/pdf', size: pdf.byteLength, sourceIssueKey: 'OPS-7', parentFilename: 'plow14-claim.eml', nestedIndex: 0 }
    });
    expect((saved.data.view.findings as PiiFinding[]).map((f) => f.exactQuote)).toEqual(['vendor@repairs.example']);
    // Downloaded again as the user for the save, with redirect=false.
    const downloads = forge.callsTo('GET', /attachment\/content\/701$/);
    expect(downloads).toHaveLength(2);
    expect(downloads.every((d) => d.query.get('redirect') === 'false' && d.redirect === 'manual')).toBe(true);
  });

  it('imports a Word file inside a .msg and refuses unsupported, missing and misplaced nested files', async () => {
    const rev = await newCase();
    attach(
      'OPS-7',
      { id: '701', filename: 'plow14-claim.eml', mimeType: 'message/rfc822', content: eml },
      { id: '702', filename: 'estimate.msg', mimeType: 'application/vnd.ms-outlook', content: msg },
      { id: '703', filename: 'memo.txt', mimeType: 'text/plain', content: 'Memo.' }
    );
    const docx = await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: att('702', { nestedIndex: 0 }) });
    expect(docx.ok).toBe(true);
    if (!docx.ok) return;
    expect((docx.data.view.records[0] as ResponsiveRecord).paragraphs.map((p) => p.text)).toEqual(['Estimate', 'Total 1,200.']);
    const rev2 = docx.data.view.revision as number;
    expect(await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev2, source: att('701', { nestedIndex: 2 }) })).toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_FILE_TYPE', message: UNSUPPORTED_FILE_MESSAGE });
    expect(await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev2, source: att('701', { nestedIndex: 9 }) })).toMatchObject({ ok: false, errorCode: 'ATTACHMENT_NOT_FOUND', message: NOT_INSIDE_EMAIL_MESSAGE });
    expect(await run(ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev2, source: att('703', { nestedIndex: 0 }) })).toMatchObject({ ok: false, errorCode: 'ATTACHMENT_NOT_FOUND', message: NOT_INSIDE_EMAIL_MESSAGE });
    for (const bad of [-1, 100, 1.5, '0']) {
      expect(await run(previewIngestSource as Fn, { issueKey: 'PRR-1', source: att('701', { nestedIndex: bad }) })).toMatchObject({ ok: false, errorCode: 'INVALID_PAYLOAD' });
    }
  });
});

describe('authorization and checks on the new sources', () => {
  it('refuses a browse-only viewer for list, preview and ingest, nested included, before any source read', async () => {
    const rev = await newCase();
    forge.addIssue('OPS-7', 'Custodian').attachments = [
      { id: '701', filename: 'claim.eml', mimeType: 'message/rfc822', content: makeEmlWithFiles({ from: 'a@x.example', to: 'b@x.example', subject: 's', date: 'Mon' }, 'Body.', [{ filename: 'c.pdf', mimeType: 'application/pdf', data: PDF }]) },
      { id: '702', filename: 'memo.pdf', mimeType: 'application/pdf', content: PDF }
    ];
    forge.site.permissions = { BROWSE_PROJECTS: true, EDIT_ISSUES: false, CREATE_ISSUES: false };
    forge.httpCalls.length = 0;
    const calls: Array<[Fn, unknown]> = [
      [listIssueAttachments as Fn, { caseIssueKey: 'PRR-1', sourceIssueKey: 'OPS-7' }],
      [previewIngestSource as Fn, { issueKey: 'PRR-1', source: att('702') }],
      [previewIngestSource as Fn, { issueKey: 'PRR-1', source: att('701', { nestedIndex: 0 }) }],
      [ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: att('702') }],
      [ingestRecord as Fn, { issueKey: 'PRR-1', expectedCaseRevision: rev, source: att('701', { nestedIndex: 0 }) }]
    ];
    for (const [fn, payload] of calls) expect(await run(fn, payload)).toMatchObject({ ok: false, errorCode: 'INSUFFICIENT_PERMISSION' });
    expect(forge.httpCalls.every((c) => c.path === '/rest/api/3/mypermissions')).toBe(true);
  });

  it('runs the PII scan and the precedent check on a PDF record', async () => {
    await run(seedRealisticDemo as Fn, {});
    const rev = await newCase('PRR-77');
    attach('OPS-7', {
      id: '641',
      filename: 'pricing.pdf',
      mimeType: 'application/pdf',
      content: makePdf([[['Vendor escalation formula: base unit price times 1.035 per quarter, as before.'], ['Questions to bids@city.example.']]])
    });
    const res = await run(ingestRecord as Fn, { issueKey: 'PRR-77', expectedCaseRevision: rev, source: att('641') });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.activeConflicts).toBeGreaterThanOrEqual(1);
    expect(res.data.findingsCount).toBe(1);
  });
});
