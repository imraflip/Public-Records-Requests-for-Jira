/**
 * Responsive record ingestion from a structured paste, a pasted or dropped email, a Jira
 * issue thread, a Jira issue attachment, or a Confluence page, plus the ingest preview,
 * PII rescans and the Confluence and attachment pickers.
 */
import PostalMime from 'postal-mime';
import type { PiiFinding, PrrCase, RecordAttachment, RecordEmailSummary, RecordSummary, ResponsiveRecord, SourceType } from '../domain/types';
import { DomainError } from '../domain/types';
import {
  MAX_RECORD_BYTES,
  adfToText,
  deriveRecordId,
  normalizeRecord,
  sanitizeText,
  sha256Hex,
  xhtmlStorageToText
} from '../domain/normalizer';
import {
  type EmailHeaderFields,
  type EmailMessage,
  emailHeaderParagraph,
  emailThreadToRecordText,
  newestSubject,
  splitEmailThread
} from '../domain/emailThread';
import { mergeRescan, scanRecord } from '../domain/piiRadar';
import {
  batchDeleteAll,
  getCase,
  getOrCreateHashKey,
  listAllPrecedents,
  prrKeys,
  putCase,
  putConflicts,
  putFindings,
  putRecordOnce
} from '../storage/kvsRepository';
import {
  type IssueAttachmentMeta,
  getAttachmentContent,
  getIssueThread,
  listIssueAttachments as listAttachmentsAsUser
} from '../integrations/jiraClient';
import {
  getPageStorage,
  listSpaces,
  searchPages,
  type ConfluenceListing,
  type ConfluencePageRef,
  type ConfluenceSpace
} from '../integrations/confluenceClient';
import {
  type ActorContext,
  type CaseBundleView,
  MAX_TITLE_LENGTH,
  ServiceError,
  assertWritable,
  authorizeIssue,
  commitChanges,
  freshCaseView,
  idField,
  invalidPayload,
  issueKeyField,
  loadForMutation,
  patternField,
  payloadObject,
  recomputeConflicts,
  revisionField,
  stringField
} from './caseService';

export const MAX_CONFLUENCE_XHTML_BYTES = 1_048_576;
/** Largest attachment, dropped `.eml` or pasted email read before conversion. */
export const MAX_SOURCE_FILE_BYTES = 2_097_152;
export const FILE_TOO_LARGE_MESSAGE = 'This file is larger than 2 MB.';
export const PASTE_TOO_LARGE_MESSAGE = 'The pasted email is larger than 2 MB.';
export const UNSUPPORTED_FILE_MESSAGE = 'Only .eml, .txt and .html files can be imported.';
export const DEFAULT_EMAIL_TITLE = 'Email thread';
const PAGE_ID_PATTERN = /^\d{1,20}$/;
const ATTACHMENT_ID_PATTERN = /^\d{1,20}$/;
const MAX_CURSOR_LENGTH = 2_048;

type IngestSource =
  | { type: 'STRUCTURED_PASTE'; title: string; custodianLabel?: string; rawText: string }
  | { type: 'EMAIL_PASTE'; title?: string; rawText: string; format: 'PASTE' | 'EML'; filename?: string }
  | { type: 'JIRA_ISSUE_THREAD'; sourceIssueKey: string }
  | { type: 'JIRA_ATTACHMENT'; sourceIssueKey: string; attachmentId: string; title?: string }
  | { type: 'CONFLUENCE_PAGE'; pageId: string };

/** One preview card: an email message, or the whole text of a plain file or page. */
export interface PreviewMessage extends EmailHeaderFields {
  /** The saved header paragraph (`Message 1 | From: ...`); null for sources that are not email. */
  headerParagraph: string | null;
  paragraphs: string[];
}

export interface PreparedSource {
  sourceType: SourceType;
  sourceRef: string;
  rawText: string;
  title: string;
  custodianLabel?: string;
  sourceTitle?: string;
  sourceUrl?: string;
  attachment?: RecordAttachment;
  email?: RecordEmailSummary;
  /** Email messages as the preview shows them; absent for sources that are not email. */
  messages?: EmailMessage[];
}

export type SourceFileKind = 'EML' | 'TEXT' | 'HTML';

/** Supported attachment kinds by extension (case-insensitive); null for anything else. */
export function sourceFileKind(filename: string): SourceFileKind | null {
  const dot = filename.lastIndexOf('.');
  if (dot === -1) return null;
  switch (filename.slice(dot + 1).toLowerCase()) {
    case 'eml':
      return 'EML';
    case 'txt':
      return 'TEXT';
    case 'html':
    case 'htm':
      return 'HTML';
    default:
      return null;
  }
}

function boundedTitle(t: string): string {
  const clean = sanitizeText(t).trim();
  return clean.length > MAX_TITLE_LENGTH ? clean.slice(0, MAX_TITLE_LENGTH).trim() : clean;
}

function parseSource(raw: unknown): IngestSource {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw invalidPayload('source', 'expected an object');
  const s = raw as Record<string, unknown>;
  switch (s.type) {
    case 'STRUCTURED_PASTE': {
      const title = stringField(s, 'title', { max: MAX_TITLE_LENGTH });
      const custodianLabel = stringField(s, 'custodianLabel', { max: MAX_TITLE_LENGTH, optional: true });
      if (typeof s.rawText !== 'string') throw invalidPayload('source.rawText', 'expected a string');
      return custodianLabel === undefined
        ? { type: 'STRUCTURED_PASTE', title, rawText: s.rawText }
        : { type: 'STRUCTURED_PASTE', title, custodianLabel, rawText: s.rawText };
    }
    case 'EMAIL_PASTE': {
      if (typeof s.rawText !== 'string') throw invalidPayload('source.rawText', 'expected a string');
      if (s.format !== 'PASTE' && s.format !== 'EML') throw invalidPayload('source.format', 'expected PASTE or EML');
      const title = stringField(s, 'title', { max: MAX_TITLE_LENGTH, optional: true });
      const filename = stringField(s, 'filename', { max: MAX_TITLE_LENGTH, optional: true });
      return {
        type: 'EMAIL_PASTE',
        rawText: s.rawText,
        format: s.format,
        ...(title !== undefined ? { title } : {}),
        ...(filename !== undefined ? { filename } : {})
      };
    }
    case 'JIRA_ISSUE_THREAD':
      return { type: 'JIRA_ISSUE_THREAD', sourceIssueKey: issueKeyField(s, 'sourceIssueKey') };
    case 'JIRA_ATTACHMENT': {
      const title = stringField(s, 'title', { max: MAX_TITLE_LENGTH, optional: true });
      return {
        type: 'JIRA_ATTACHMENT',
        sourceIssueKey: issueKeyField(s, 'sourceIssueKey'),
        attachmentId: patternField(s, 'attachmentId', ATTACHMENT_ID_PATTERN),
        ...(title !== undefined ? { title } : {})
      };
    }
    case 'CONFLUENCE_PAGE':
      return { type: 'CONFLUENCE_PAGE', pageId: patternField(s, 'pageId', PAGE_ID_PATTERN) };
    default:
      throw invalidPayload('source.type', 'expected STRUCTURED_PASTE, EMAIL_PASTE, JIRA_ISSUE_THREAD, JIRA_ATTACHMENT or CONFLUENCE_PAGE');
  }
}

// ---------------------------------------------------------------------------
// Email and file sources
// ---------------------------------------------------------------------------

type ParsedAddress = { name?: string; address?: string; group?: ParsedAddress[] };

function formatAddress(a: ParsedAddress | undefined): string {
  if (a === undefined) return '';
  const name = (a.name ?? '').trim();
  if (Array.isArray(a.group)) {
    const members = a.group.map(formatAddress).filter((m) => m.length > 0).join(', ');
    return name.length > 0 ? `${name}: ${members}` : members;
  }
  const address = (a.address ?? '').trim();
  if (name.length > 0 && address.length > 0 && name !== address) return `${name} <${address}>`;
  return address.length > 0 ? address : name;
}

function formatAddressList(list: ParsedAddress[] | undefined): string {
  return (list ?? []).map(formatAddress).filter((m) => m.length > 0).join(', ');
}

/** Drops the `<head>` element (title, metadata) of a full HTML document before conversion. */
function dropHtmlHead(html: string): string {
  const lower = html.toLowerCase();
  let open = lower.indexOf('<head');
  while (open !== -1) {
    const next = lower.charCodeAt(open + 5);
    // `<header` and other longer names are not the head element.
    if (next === 0x3e || next === 0x20 || next === 0x09 || next === 0x0a || next === 0x0d || next === 0x2f) break;
    open = lower.indexOf('<head', open + 5);
  }
  if (open === -1) return html;
  const close = lower.indexOf('</head>', open);
  return close === -1 ? html : html.slice(0, open) + html.slice(close + '</head>'.length);
}

export function htmlFileToText(html: string): string {
  return xhtmlStorageToText(dropHtmlHead(html));
}

/** UTF-8 text of a file; a byte order mark is dropped and invalid bytes become U+FFFD. */
function utf8Text(bytes: Uint8Array): string {
  return new TextDecoder('utf-8').decode(bytes);
}

/**
 * Headers and body of an `.eml` message. The text part is preferred; an HTML-only body is
 * converted like a Confluence page. Attachments inside the message are ignored.
 */
export async function readEml(raw: string | Uint8Array): Promise<{ fields: EmailHeaderFields; body: string }> {
  let email: Awaited<ReturnType<typeof PostalMime.parse>>;
  try {
    email = await PostalMime.parse(raw);
  } catch {
    throw new ServiceError('UNREADABLE_FILE', 'This email file could not be read.');
  }
  const rawDate = email.headers.find((h) => h.key === 'date')?.value ?? email.date ?? '';
  const fields: EmailHeaderFields = {
    from: formatAddress(email.from as ParsedAddress | undefined),
    to: formatAddressList(email.to as ParsedAddress[] | undefined),
    cc: formatAddressList(email.cc as ParsedAddress[] | undefined),
    sent: rawDate,
    subject: email.subject ?? ''
  };
  const text = typeof email.text === 'string' ? email.text : '';
  if (text.trim().length > 0) return { fields, body: text };
  const html = typeof email.html === 'string' ? email.html : '';
  return { fields, body: html.length > 0 ? htmlFileToText(html) : '' };
}

function emailPrepared(base: Omit<PreparedSource, 'rawText' | 'email' | 'messages' | 'title'>, split: ReturnType<typeof splitEmailThread>, title: string): PreparedSource {
  return {
    ...base,
    title,
    rawText: emailThreadToRecordText(split.messages),
    email: {
      messageCount: split.messages.length,
      removedRepeatedParagraphs: split.removedRepeatedParagraphs,
      removedQuotedLines: split.removedQuotedLines
    },
    messages: split.messages
  };
}

/** Title the officer did not set: the newest subject, else the filename, else "Email thread". */
function defaultEmailTitle(messages: readonly EmailMessage[], filename: string | undefined): string {
  const subject = newestSubject(messages);
  if (subject !== undefined) return boundedTitle(subject);
  if (filename !== undefined && filename.trim().length > 0) return boundedTitle(filename);
  return DEFAULT_EMAIL_TITLE;
}

async function prepareEmailPaste(source: Extract<IngestSource, { type: 'EMAIL_PASTE' }>): Promise<PreparedSource> {
  const actualBytes = Buffer.byteLength(source.rawText, 'utf8');
  if (actualBytes > MAX_SOURCE_FILE_BYTES) {
    throw new ServiceError('SOURCE_TOO_LARGE', source.format === 'EML' ? FILE_TOO_LARGE_MESSAGE : PASTE_TOO_LARGE_MESSAGE, {
      actualBytes,
      maxBytes: MAX_SOURCE_FILE_BYTES
    });
  }
  const split =
    source.format === 'EML'
      ? await readEml(source.rawText).then(({ fields, body }) => splitEmailThread(body, fields))
      : splitEmailThread(source.rawText);
  return emailPrepared(
    { sourceType: 'EMAIL_PASTE', sourceRef: 'email:paste' },
    split,
    source.title ?? defaultEmailTitle(split.messages, source.filename)
  );
}

function findAttachment(list: readonly IssueAttachmentMeta[], attachmentId: string): IssueAttachmentMeta {
  const found = list.find((a) => a.id === attachmentId);
  if (found === undefined) throw new ServiceError('ATTACHMENT_NOT_FOUND', 'The attachment is not on that issue.');
  return found;
}

function tooLarge(actualBytes: number): ServiceError {
  return new ServiceError('SOURCE_TOO_LARGE', FILE_TOO_LARGE_MESSAGE, { actualBytes, maxBytes: MAX_SOURCE_FILE_BYTES });
}

async function prepareAttachment(source: Extract<IngestSource, { type: 'JIRA_ATTACHMENT' }>): Promise<PreparedSource> {
  const key = source.sourceIssueKey;
  const meta = findAttachment(await listAttachmentsAsUser(key), source.attachmentId);
  const kind = sourceFileKind(meta.filename);
  if (kind === null) throw new ServiceError('UNSUPPORTED_FILE_TYPE', UNSUPPORTED_FILE_MESSAGE);
  // Checked on the metadata before anything is downloaded, then again on the real length.
  if (meta.size > MAX_SOURCE_FILE_BYTES) throw tooLarge(meta.size);
  const bytes = await getAttachmentContent(meta.id);
  if (bytes.byteLength > MAX_SOURCE_FILE_BYTES) throw tooLarge(bytes.byteLength);

  const base = {
    sourceType: 'JIRA_ATTACHMENT' as const,
    sourceRef: `attachment:${meta.id}`,
    sourceTitle: meta.filename,
    sourceUrl: `/browse/${key}`,
    custodianLabel: `Jira issue ${key}`,
    attachment: { id: meta.id, filename: meta.filename, mimeType: meta.mimeType, size: bytes.byteLength, sourceIssueKey: key }
  };
  if (kind === 'EML') {
    const { fields, body } = await readEml(bytes);
    const split = splitEmailThread(body, fields);
    return emailPrepared(base, split, source.title ?? defaultEmailTitle(split.messages, meta.filename));
  }
  const text = utf8Text(bytes);
  return { ...base, rawText: kind === 'HTML' ? htmlFileToText(text) : text, title: source.title ?? boundedTitle(meta.filename) };
}

/** Jira thread text: summary, description, then each comment prefixed with its author's display name. */
export function issueThreadToText(thread: { summary: string; descriptionAdf: unknown | null; comments: Array<{ authorDisplayName: string; bodyAdf: unknown }> }): string {
  const blocks: string[] = [];
  if (thread.summary.trim().length > 0) blocks.push(thread.summary.trim());
  if (thread.descriptionAdf !== null) {
    const description = adfToText(thread.descriptionAdf);
    if (description.length > 0) blocks.push(description);
  }
  for (const c of thread.comments) {
    const body = adfToText(c.bodyAdf);
    if (body.length === 0) continue;
    blocks.push(`[Comment by ${c.authorDisplayName}] ${body}`);
  }
  return blocks.join('\n\n');
}

function relativeWikiUrl(webui: string | null): string | undefined {
  if (webui === null || webui.slice(0, 1) !== '/' || webui.slice(0, 2) === '//') return undefined;
  return '/wiki' + webui;
}

/** Reads and converts a source as the signed-in user; writes nothing. */
export async function prepareSource(source: IngestSource): Promise<PreparedSource> {
  switch (source.type) {
    case 'EMAIL_PASTE':
      return prepareEmailPaste(source);
    case 'JIRA_ATTACHMENT':
      return prepareAttachment(source);
    case 'STRUCTURED_PASTE': {
      const actualBytes = Buffer.byteLength(source.rawText, 'utf8');
      if (actualBytes > MAX_RECORD_BYTES) {
        throw new DomainError(
          'RECORD_EXCEEDS_100KB_LIMIT',
          `The record is ${actualBytes} bytes; the limit is ${MAX_RECORD_BYTES} bytes.`,
          { actualBytes, maxBytes: MAX_RECORD_BYTES }
        );
      }
      const prepared: PreparedSource = {
        sourceType: 'STRUCTURED_PASTE',
        sourceRef: 'paste:' + sha256Hex(sanitizeText(source.rawText)).slice(0, 16),
        rawText: source.rawText,
        title: source.title
      };
      if (source.custodianLabel !== undefined) prepared.custodianLabel = source.custodianLabel;
      return prepared;
    }
    case 'JIRA_ISSUE_THREAD': {
      const thread = await getIssueThread(source.sourceIssueKey);
      const key = source.sourceIssueKey;
      return {
        sourceType: 'JIRA_ISSUE_THREAD',
        sourceRef: key,
        rawText: issueThreadToText(thread),
        title: `${key}: ${thread.summary}`,
        sourceTitle: thread.summary,
        sourceUrl: `/browse/${key}`,
        custodianLabel: `Jira issue ${key}`
      };
    }
    case 'CONFLUENCE_PAGE': {
      const page = await getPageStorage(source.pageId);
      const actualBytes = Buffer.byteLength(page.storageXhtml, 'utf8');
      if (actualBytes > MAX_CONFLUENCE_XHTML_BYTES) {
        throw new ServiceError('SOURCE_TOO_LARGE', 'The Confluence page is too large to import.', {
          actualBytes,
          maxBytes: MAX_CONFLUENCE_XHTML_BYTES
        });
      }
      const prepared: PreparedSource = {
        sourceType: 'CONFLUENCE_PAGE',
        sourceRef: source.pageId,
        rawText: xhtmlStorageToText(page.storageXhtml),
        title: page.title,
        sourceTitle: page.title
      };
      const url = relativeWikiUrl(page.webui);
      if (url !== undefined) prepared.sourceUrl = url;
      return prepared;
    }
  }
}

export interface IngestResult {
  recordId: string;
  paragraphCount: number;
  findingsCount: number;
  activeConflicts: number;
  view: CaseBundleView;
}

/** Turns a prepared source into the immutable record, or throws the same refusals for preview and save. */
export function normalizePrepared(prepared: PreparedSource, ids: { recordId: string; issueKey: string; actor: ActorContext }): ResponsiveRecord {
  const normalized = normalizeRecord({
    recordId: ids.recordId,
    issueKey: ids.issueKey,
    rawText: prepared.rawText,
    title: prepared.title,
    sourceType: prepared.sourceType,
    sourceRef: prepared.sourceRef,
    importedAt: ids.actor.nowIso,
    importedBy: ids.actor.accountId,
    ...(prepared.custodianLabel !== undefined ? { custodianLabel: prepared.custodianLabel } : {}),
    ...(prepared.sourceTitle !== undefined ? { sourceTitle: prepared.sourceTitle } : {}),
    ...(prepared.sourceUrl !== undefined ? { sourceUrl: prepared.sourceUrl } : {}),
    ...(prepared.attachment !== undefined ? { attachment: prepared.attachment } : {}),
    ...(prepared.email !== undefined ? { email: prepared.email } : {})
  });
  if (!normalized.ok) {
    if (normalized.errorCode === 'RECORD_EXCEEDS_100KB_LIMIT') {
      throw new DomainError('RECORD_EXCEEDS_100KB_LIMIT', `The record is ${normalized.actualBytes} bytes; the limit is ${MAX_RECORD_BYTES} bytes.`, {
        actualBytes: normalized.actualBytes,
        maxBytes: normalized.maxBytes
      });
    }
    throw new DomainError('EMPTY_RECORD', 'The record has no text to import.');
  }
  return normalized.record;
}

export interface IngestPreview {
  title: string;
  messages: PreviewMessage[];
  removedRepeatedParagraphs: number;
  removedQuotedLines: number;
  normalizedBytes: number;
  paragraphCount: number;
}

/** Preview cards: email messages with their header paragraph, else one card with the record's paragraphs. */
function previewMessages(prepared: PreparedSource, record: ResponsiveRecord): PreviewMessage[] {
  if (prepared.messages === undefined) return [{ headerParagraph: null, paragraphs: record.paragraphs.map((p) => p.text) }];
  return prepared.messages.map((m, index) => ({ ...m, headerParagraph: emailHeaderParagraph(m, index), paragraphs: [...m.paragraphs] }));
}

async function requireWritableCase(issueKey: string): Promise<void> {
  const c = await getCase(issueKey);
  if (c === null) throw new ServiceError('CASE_NOT_FOUND', 'No public records case is tracked for this issue.');
  assertWritable(c);
}

/**
 * Runs the same preparation and normalization as `ingestRecord` and saves nothing, so the
 * officer sees exactly the paragraphs that saving the same source would store.
 */
export async function previewIngestSource(actor: ActorContext, raw: unknown): Promise<IngestPreview> {
  const p = payloadObject(raw);
  const issueKey = issueKeyField(p);
  const source = parseSource(p.source);

  await authorizeIssue(issueKey, 'SENSITIVE');
  await requireWritableCase(issueKey);
  const prepared = await prepareSource(source);
  const record = normalizePrepared(prepared, { recordId: 'rec-preview', issueKey, actor });
  return {
    title: record.title,
    messages: previewMessages(prepared, record),
    removedRepeatedParagraphs: prepared.email?.removedRepeatedParagraphs ?? 0,
    removedQuotedLines: prepared.email?.removedQuotedLines ?? 0,
    normalizedBytes: record.byteLength,
    paragraphCount: record.paragraphs.length
  };
}

export interface AttachmentListItem extends IssueAttachmentMeta {
  /** True for `.eml`, `.txt`, `.html` and `.htm`. */
  supported: boolean;
  /** Why the file cannot be imported (type first, then size); null when it can. */
  refusal: string | null;
}

/** Attachments of `sourceIssueKey`, read as the user, for an officer who may edit the case. */
export async function listIssueAttachments(_actor: ActorContext, raw: unknown): Promise<{ items: AttachmentListItem[] }> {
  const p = payloadObject(raw);
  const caseIssueKey = issueKeyField(p, 'caseIssueKey');
  const sourceIssueKey = issueKeyField(p, 'sourceIssueKey');

  await authorizeIssue(caseIssueKey, 'SENSITIVE');
  await requireWritableCase(caseIssueKey);
  const items = (await listAttachmentsAsUser(sourceIssueKey)).map((a): AttachmentListItem => {
    const supported = sourceFileKind(a.filename) !== null;
    const refusal = !supported ? UNSUPPORTED_FILE_MESSAGE : a.size > MAX_SOURCE_FILE_BYTES ? FILE_TOO_LARGE_MESSAGE : null;
    return { ...a, supported, refusal };
  });
  return { items };
}

/**
 * Record-first ingestion: the record and its findings are written, then the case
 * revision is claimed. If anything before or during the claim fails, the keys just
 * written are deleted so no orphan record is left for the case's prefix scan.
 */
export async function ingestRecord(actor: ActorContext, raw: unknown): Promise<IngestResult> {
  const p = payloadObject(raw);
  const issueKey = issueKeyField(p);
  const expected = revisionField(p);
  const source = parseSource(p.source);

  await authorizeIssue(issueKey, 'SENSITIVE');
  const loaded = await loadForMutation(issueKey, expected);
  assertWritable(loaded.bundle.case);
  const prepared = await prepareSource(source);

  const recordId = deriveRecordId({ issueKey, sourceType: prepared.sourceType, sourceRef: prepared.sourceRef, importedAt: actor.nowIso });
  const record: ResponsiveRecord = normalizePrepared(prepared, { recordId, issueKey, actor });
  const findings = scanRecord(record);

  const hashKey = await getOrCreateHashKey();
  const { ledger, changed } = recomputeConflicts({
    issueKey,
    records: [...loaded.bundle.records, record],
    redactions: loaded.bundle.redactions,
    existing: loaded.bundle.conflicts,
    precedents: await listAllPrecedents(),
    hashKey,
    nowIso: actor.nowIso
  });

  const summary: RecordSummary = {
    recordId,
    title: record.title,
    sourceType: record.sourceType,
    sourceHash: record.sourceHash,
    paragraphCount: record.paragraphs.length
  };
  const c = loaded.bundle.case;
  const nextCase: PrrCase = { ...c, status: c.status === 'INTAKE' ? 'GATHERING' : c.status, records: [...c.records, summary] };

  await putRecordOnce(record);
  try {
    await putFindings(issueKey, recordId, findings, 0);
    await putCase(nextCase, loaded.revisions.case);
  } catch (err) {
    try {
      await batchDeleteAll([prrKeys.record(issueKey, recordId), prrKeys.findings(issueKey, recordId)]);
    } catch {
      // The original failure is the one the caller needs; a failed cleanup is retried by the case cascade.
    }
    throw err;
  }
  if (changed) await putConflicts(issueKey, ledger, loaded.revisions.conflicts);

  return {
    recordId,
    paragraphCount: record.paragraphs.length,
    findingsCount: findings.length,
    activeConflicts: ledger.filter((x) => x.status === 'ACTIVE').length,
    view: await freshCaseView(issueKey, hashKey, actor.nowIso)
  };
}

export async function rescanPii(actor: ActorContext, raw: unknown): Promise<CaseBundleView> {
  const p = payloadObject(raw);
  const issueKey = issueKeyField(p);
  const expected = revisionField(p);
  const recordId = idField(p, 'recordId');

  await authorizeIssue(issueKey, 'SENSITIVE');
  const loaded = await loadForMutation(issueKey, expected);
  assertWritable(loaded.bundle.case);
  const record = loaded.bundle.records.find((r) => r.recordId === recordId);
  if (record === undefined) throw new ServiceError('RECORD_NOT_FOUND', 'The record is not part of this case.');
  const existing: PiiFinding[] = loaded.bundle.findings.filter((f) => f.recordId === recordId);
  const merged = mergeRescan(existing, scanRecord(record));
  await commitChanges(loaded, { nextCase: loaded.bundle.case, findings: new Map([[recordId, merged]]) });
  return freshCaseView(issueKey, await getOrCreateHashKey(), actor.nowIso);
}

// ---------------------------------------------------------------------------
// Confluence pickers (Confluence enforces the caller's own page permissions)
// ---------------------------------------------------------------------------

function cursorField(p: Record<string, unknown>): string | undefined {
  return stringField(p, 'cursor', { max: MAX_CURSOR_LENGTH, optional: true });
}

export async function listConfluenceSpaces(_actor: ActorContext, raw: unknown): Promise<ConfluenceListing<ConfluenceSpace>> {
  const p = payloadObject(raw ?? {});
  const cursor = cursorField(p);
  return listSpaces(cursor === undefined ? {} : { cursor });
}

export async function searchConfluencePages(_actor: ActorContext, raw: unknown): Promise<ConfluenceListing<ConfluencePageRef>> {
  const p = payloadObject(raw ?? {});
  const input: { spaceId?: string; titleContains?: string; cursor?: string } = {};
  if (p.spaceId !== undefined && p.spaceId !== null) input.spaceId = patternField(p, 'spaceId', PAGE_ID_PATTERN);
  const titleContains = stringField(p, 'titleContains', { max: MAX_TITLE_LENGTH, optional: true });
  if (titleContains !== undefined) input.titleContains = titleContains;
  const cursor = cursorField(p);
  if (cursor !== undefined) input.cursor = cursor;
  return searchPages(input);
}
