/**
 * Responsive record ingestion from a structured paste, a pasted or dropped email, a Jira
 * issue thread, a Jira issue attachment, or a Confluence page, plus the ingest preview,
 * PII rescans and the Confluence and attachment pickers.
 */
import type { PiiFinding, PrrCase, RecordAttachment, RecordEmailSummary, RecordPart, RecordSummary, ResponsiveRecord, SourceType } from '../domain/types';
import { DomainError } from '../domain/types';
import {
  MAX_RECORD_BYTES,
  adfToText,
  deriveRecordId,
  normalizeRecord,
  sanitizeText,
  sha256Hex,
  splitIntoBlocks,
  xhtmlStorageToText
} from '../domain/normalizer';
import { type PartItem, MAX_RECORD_PARTS, partTitle, splitIntoParts } from '../domain/recordParts';
import {
  type EmailHeaderFields,
  type EmailMessage,
  emailHeaderParagraph,
  emailThreadToRecordText,
  newestSubject,
  splitEmailThread
} from '../domain/emailThread';
import {
  type SourceFileKind,
  UNSUPPORTED_FILE_MESSAGE,
  htmlFileToText,
  isEmailKind,
  readDocx,
  readEmail,
  readEml,
  readPdf,
  sourceFileKind,
  utf8Text
} from './fileReaders';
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
export { UNSUPPORTED_FILE_MESSAGE, htmlFileToText, readEml, sourceFileKind, type SourceFileKind };
export const DEFAULT_EMAIL_TITLE = 'Email thread';
export const TOO_MANY_PARTS_MESSAGE = 'This file would need more than 20 records. Split it before importing.';
export const NOT_INSIDE_EMAIL_MESSAGE = 'That file is not inside the email.';
export const OPEN_EMAIL_NOTE = 'Open this email to see its attachments.';
export const UNREADABLE_EMAIL_NOTE = 'The files inside this email could not be listed.';
/** Emails whose attached files one attachment list reads; later emails show `OPEN_EMAIL_NOTE`. */
export const MAX_EMAILS_LISTED = 10;
/** Highest `nestedIndex` accepted: a file's position inside its email. */
const MAX_NESTED_INDEX = 99;
const PAGE_ID_PATTERN = /^\d{1,20}$/;
const ATTACHMENT_ID_PATTERN = /^\d{1,20}$/;
const MAX_CURSOR_LENGTH = 2_048;

type IngestSource =
  | { type: 'STRUCTURED_PASTE'; title: string; custodianLabel?: string; rawText: string }
  | { type: 'EMAIL_PASTE'; title?: string; rawText: string; format: 'PASTE' | 'EML'; filename?: string }
  | { type: 'JIRA_ISSUE_THREAD'; sourceIssueKey: string }
  | { type: 'JIRA_ATTACHMENT'; sourceIssueKey: string; attachmentId: string; nestedIndex?: number; title?: string }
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
  /** True for files (Jira attachments and a dropped `.eml`): text over the record cap becomes numbered parts. */
  splitIntoParts?: boolean;
}

function boundedTitle(t: string): string {
  const clean = sanitizeText(t).trim();
  return clean.length > MAX_TITLE_LENGTH ? clean.slice(0, MAX_TITLE_LENGTH).trim() : clean;
}

function nestedIndexField(s: Record<string, unknown>): number | undefined {
  const v = s.nestedIndex;
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > MAX_NESTED_INDEX) {
    throw invalidPayload('source.nestedIndex', `expected an integer from 0 to ${MAX_NESTED_INDEX}`);
  }
  return v;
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
      const nestedIndex = nestedIndexField(s);
      return {
        type: 'JIRA_ATTACHMENT',
        sourceIssueKey: issueKeyField(s, 'sourceIssueKey'),
        attachmentId: patternField(s, 'attachmentId', ATTACHMENT_ID_PATTERN),
        ...(nestedIndex !== undefined ? { nestedIndex } : {}),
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
    // A dropped file is split into parts like an attachment; pasted text keeps the single-record cap.
    { sourceType: 'EMAIL_PASTE', sourceRef: 'email:paste', splitIntoParts: source.format === 'EML' },
    split,
    source.title ?? defaultEmailTitle(split.messages, source.filename)
  );
}

function findAttachment(list: readonly IssueAttachmentMeta[], attachmentId: string): IssueAttachmentMeta {
  const found = list.find((a) => a.id === attachmentId);
  if (found === undefined) throw new ServiceError('ATTACHMENT_NOT_FOUND', 'The attachment is not on that issue.');
  return found;
}

function notInsideEmail(): ServiceError {
  return new ServiceError('ATTACHMENT_NOT_FOUND', NOT_INSIDE_EMAIL_MESSAGE);
}

function tooLarge(actualBytes: number): ServiceError {
  return new ServiceError('SOURCE_TOO_LARGE', FILE_TOO_LARGE_MESSAGE, { actualBytes, maxBytes: MAX_SOURCE_FILE_BYTES });
}

type FileBase = Omit<PreparedSource, 'rawText' | 'title' | 'email' | 'messages'>;

/** Converts one file's bytes by kind: emails become messages, the rest plain record text. */
async function prepareFile(kind: SourceFileKind, bytes: Uint8Array, filename: string, base: FileBase, title: string | undefined): Promise<PreparedSource> {
  if (isEmailKind(kind)) {
    const { fields, body } = await readEmail(kind, bytes);
    const split = splitEmailThread(body, fields);
    return emailPrepared(base, split, title ?? defaultEmailTitle(split.messages, filename));
  }
  let rawText: string;
  switch (kind) {
    case 'PDF':
      rawText = await readPdf(bytes);
      break;
    case 'DOCX':
      rawText = await readDocx(bytes);
      break;
    case 'HTML':
      rawText = htmlFileToText(utf8Text(bytes));
      break;
    case 'TEXT':
      rawText = utf8Text(bytes);
      break;
  }
  return { ...base, rawText, title: title ?? boundedTitle(filename) };
}

async function prepareAttachment(source: Extract<IngestSource, { type: 'JIRA_ATTACHMENT' }>): Promise<PreparedSource> {
  const key = source.sourceIssueKey;
  const meta = findAttachment(await listAttachmentsAsUser(key), source.attachmentId);
  const kind = sourceFileKind(meta.filename);
  if (source.nestedIndex !== undefined && kind !== null && !isEmailKind(kind)) throw notInsideEmail();
  if (kind === null) throw new ServiceError('UNSUPPORTED_FILE_TYPE', UNSUPPORTED_FILE_MESSAGE);
  // Checked on the metadata before anything is downloaded, then again on the real length.
  if (meta.size > MAX_SOURCE_FILE_BYTES) throw tooLarge(meta.size);
  const bytes = await getAttachmentContent(meta.id);
  if (bytes.byteLength > MAX_SOURCE_FILE_BYTES) throw tooLarge(bytes.byteLength);

  const common = {
    sourceType: 'JIRA_ATTACHMENT' as const,
    sourceUrl: `/browse/${key}`,
    custodianLabel: `Jira issue ${key}`,
    splitIntoParts: true
  };
  if (source.nestedIndex === undefined) {
    const base: FileBase = {
      ...common,
      sourceRef: `attachment:${meta.id}`,
      sourceTitle: meta.filename,
      attachment: { id: meta.id, filename: meta.filename, mimeType: meta.mimeType, size: bytes.byteLength, sourceIssueKey: key }
    };
    return prepareFile(kind, bytes, meta.filename, base, source.title);
  }

  // A file inside the email: the email was downloaded again as the user; one level only.
  const { files } = await readEmail(kind as 'EML' | 'MSG', bytes);
  const child = files[source.nestedIndex];
  if (child === undefined) throw notInsideEmail();
  const childKind = sourceFileKind(child.filename);
  if (childKind === null) throw new ServiceError('UNSUPPORTED_FILE_TYPE', UNSUPPORTED_FILE_MESSAGE);
  if (child.content.byteLength > MAX_SOURCE_FILE_BYTES) throw tooLarge(child.content.byteLength);
  const base: FileBase = {
    ...common,
    sourceRef: `attachment:${meta.id}:${source.nestedIndex}`,
    sourceTitle: child.filename,
    attachment: {
      id: meta.id,
      filename: child.filename,
      mimeType: child.mimeType,
      size: child.content.byteLength,
      sourceIssueKey: key,
      parentFilename: meta.filename,
      nestedIndex: source.nestedIndex
    }
  };
  return prepareFile(childKind, child.content, child.filename, base, source.title);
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
  /** The first saved record (part 1 when the source was split). */
  recordId: string;
  /** Every saved record in order: one, or one per part. */
  recordIds: string[];
  paragraphCount: number;
  findingsCount: number;
  activeConflicts: number;
  view: CaseBundleView;
}

/** Turns a prepared source into the immutable record, or throws the same refusals for preview and save. */
export function normalizePrepared(
  prepared: PreparedSource,
  ids: { recordId: string; issueKey: string; actor: ActorContext },
  piece?: { rawText: string; title: string; part?: RecordPart }
): ResponsiveRecord {
  const normalized = normalizeRecord({
    recordId: ids.recordId,
    issueKey: ids.issueKey,
    rawText: piece?.rawText ?? prepared.rawText,
    title: piece?.title ?? prepared.title,
    sourceType: prepared.sourceType,
    sourceRef: prepared.sourceRef,
    importedAt: ids.actor.nowIso,
    importedBy: ids.actor.accountId,
    ...(prepared.custodianLabel !== undefined ? { custodianLabel: prepared.custodianLabel } : {}),
    ...(prepared.sourceTitle !== undefined ? { sourceTitle: prepared.sourceTitle } : {}),
    ...(prepared.sourceUrl !== undefined ? { sourceUrl: prepared.sourceUrl } : {}),
    ...(prepared.attachment !== undefined ? { attachment: prepared.attachment } : {}),
    ...(prepared.email !== undefined ? { email: prepared.email } : {}),
    ...(piece?.part !== undefined ? { part: piece.part } : {})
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

/** Where a part starts in the preview cards: a card index and a paragraph in it, or -1 for the card's header. */
export interface PartStart {
  card: number;
  paragraph: number;
}

/** One record to save: the whole source, or one numbered part of it. */
export interface PlannedRecord {
  rawText: string;
  title: string;
  part?: RecordPart;
  start: PartStart;
}

/** What saving a prepared source writes, and the preview cards that show exactly those paragraphs. */
export interface PlannedSource {
  records: PlannedRecord[];
  /** Card contents when the source was split (oversized paragraphs already cut); null otherwise. */
  splitCards: PreviewMessage[] | null;
}

function partItems(prepared: PreparedSource): PartItem[] {
  if (prepared.messages === undefined) {
    return splitIntoBlocks(sanitizeText(prepared.rawText)).map((text) => ({ text, header: false, card: 0 }));
  }
  const items: PartItem[] = [];
  prepared.messages.forEach((m, card) => {
    items.push({ text: emailHeaderParagraph(m, card), header: true, card });
    for (const text of m.paragraphs) items.push({ text, header: false, card });
  });
  return items;
}

/**
 * A file whose text is over the record cap becomes numbered parts that each fit it; every
 * other source is one record and keeps the cap's refusal in the normalizer.
 */
export function planRecords(prepared: PreparedSource): PlannedSource {
  const whole: PlannedSource = { records: [{ rawText: prepared.rawText, title: prepared.title, start: { card: 0, paragraph: -1 } }], splitCards: null };
  if (prepared.splitIntoParts !== true || Buffer.byteLength(prepared.rawText, 'utf8') <= MAX_RECORD_BYTES) return whole;

  const items = partItems(prepared);
  const parts = splitIntoParts(items);
  if (parts === null) {
    throw new ServiceError('SOURCE_TOO_LARGE', TOO_MANY_PARTS_MESSAGE, { maxRecords: MAX_RECORD_PARTS });
  }
  const cards: PreviewMessage[] =
    prepared.messages === undefined
      ? [{ headerParagraph: null, paragraphs: [] }]
      : prepared.messages.map((m, index) => ({ ...m, headerParagraph: emailHeaderParagraph(m, index), paragraphs: [] }));
  const total = parts.length;
  const records = parts.map((items, k): PlannedRecord => {
    const first = items[0]!;
    const start: PartStart = { card: first.card, paragraph: first.header ? -1 : cards[first.card]!.paragraphs.length };
    for (const it of items) if (!it.header) cards[it.card]!.paragraphs.push(it.text);
    const rawText = items.map((it) => it.text).join('\n\n');
    return total === 1
      ? { rawText, title: prepared.title, start }
      : { rawText, title: partTitle(prepared.title, k + 1, total, MAX_TITLE_LENGTH), part: { index: k + 1, total }, start };
  });
  return { records, splitCards: cards };
}

export interface IngestPreviewPart {
  index: number;
  total: number;
  title: string;
  paragraphCount: number;
  normalizedBytes: number;
  start: PartStart;
}

export interface IngestPreview {
  title: string;
  messages: PreviewMessage[];
  removedRepeatedParagraphs: number;
  removedQuotedLines: number;
  /** Totals over every record that saving would write. */
  normalizedBytes: number;
  paragraphCount: number;
  /** One entry per record when the source will be saved as several records; empty otherwise. */
  parts: IngestPreviewPart[];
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
 * Runs the same preparation, planning and normalization as `ingestRecord` and saves nothing,
 * so the officer sees exactly the paragraphs, and the parts, that saving the same source stores.
 */
export async function previewIngestSource(actor: ActorContext, raw: unknown): Promise<IngestPreview> {
  const p = payloadObject(raw);
  const issueKey = issueKeyField(p);
  const source = parseSource(p.source);

  await authorizeIssue(issueKey, 'SENSITIVE');
  await requireWritableCase(issueKey);
  const prepared = await prepareSource(source);
  const plan = planRecords(prepared);
  const records = plan.records.map((r) => normalizePrepared(prepared, { recordId: 'rec-preview', issueKey, actor }, r));
  const first = records[0]!;
  return {
    title: prepared.splitIntoParts === true && plan.records.length > 1 ? boundedTitle(prepared.title) : first.title,
    messages: plan.splitCards ?? previewMessages(prepared, first),
    removedRepeatedParagraphs: prepared.email?.removedRepeatedParagraphs ?? 0,
    removedQuotedLines: prepared.email?.removedQuotedLines ?? 0,
    normalizedBytes: records.reduce((sum, r) => sum + r.byteLength, 0),
    paragraphCount: records.reduce((sum, r) => sum + r.paragraphs.length, 0),
    parts:
      records.length > 1
        ? records.map((r, k) => ({
            index: k + 1,
            total: records.length,
            title: r.title,
            paragraphCount: r.paragraphs.length,
            normalizedBytes: r.byteLength,
            start: plan.records[k]!.start
          }))
        : []
  };
}

/** A file inside an email attachment, listed under it. */
export interface NestedAttachmentItem {
  parentId: string;
  /** Position inside the email; send it back as `nestedIndex`. */
  index: number;
  filename: string;
  mimeType: string;
  size: number;
  supported: boolean;
  refusal: string | null;
}

export interface AttachmentListItem extends IssueAttachmentMeta {
  /** True for `.eml`, `.msg`, `.pdf`, `.docx`, `.txt`, `.html` and `.htm`. */
  supported: boolean;
  /** Why the file cannot be imported (type first, then size); null when it can. */
  refusal: string | null;
  /** Files inside an email attachment (one level); absent for other files. */
  children?: NestedAttachmentItem[];
  /** Shown instead of children when they were not read for this list. */
  childrenNote?: string;
}

function refusalFor(filename: string, size: number): { supported: boolean; refusal: string | null } {
  const supported = sourceFileKind(filename) !== null;
  return { supported, refusal: !supported ? UNSUPPORTED_FILE_MESSAGE : size > MAX_SOURCE_FILE_BYTES ? FILE_TOO_LARGE_MESSAGE : null };
}

async function emailChildren(a: IssueAttachmentMeta, kind: 'EML' | 'MSG'): Promise<Pick<AttachmentListItem, 'children' | 'childrenNote'>> {
  let bytes: Uint8Array;
  try {
    bytes = await getAttachmentContent(a.id);
  } catch {
    return { children: [], childrenNote: UNREADABLE_EMAIL_NOTE };
  }
  if (bytes.byteLength > MAX_SOURCE_FILE_BYTES) return {};
  try {
    const { files } = await readEmail(kind, bytes);
    return {
      children: files.map((f, index) => ({
        parentId: a.id,
        index,
        filename: f.filename,
        mimeType: f.mimeType,
        size: f.content.byteLength,
        ...refusalFor(f.filename, f.content.byteLength)
      }))
    };
  } catch {
    return { children: [], childrenNote: UNREADABLE_EMAIL_NOTE };
  }
}

/**
 * Attachments of `sourceIssueKey`, read as the user, for an officer who may edit the case.
 * For up to 10 email attachments of 2 MB or less, the files inside each email are listed too.
 */
export async function listIssueAttachments(_actor: ActorContext, raw: unknown): Promise<{ items: AttachmentListItem[] }> {
  const p = payloadObject(raw);
  const caseIssueKey = issueKeyField(p, 'caseIssueKey');
  const sourceIssueKey = issueKeyField(p, 'sourceIssueKey');

  await authorizeIssue(caseIssueKey, 'SENSITIVE');
  await requireWritableCase(caseIssueKey);
  let emailsRead = 0;
  const pending = (await listAttachmentsAsUser(sourceIssueKey)).map(async (a): Promise<AttachmentListItem> => {
    const item: AttachmentListItem = { ...a, ...refusalFor(a.filename, a.size) };
    const kind = sourceFileKind(a.filename);
    if (!isEmailKind(kind) || a.size > MAX_SOURCE_FILE_BYTES) return item;
    emailsRead += 1;
    if (emailsRead > MAX_EMAILS_LISTED) return { ...item, childrenNote: OPEN_EMAIL_NOTE };
    return { ...item, ...(await emailChildren(a, kind)) };
  });
  return { items: await Promise.all(pending) };
}

/**
 * Record-first ingestion: the records (one, or one per part) and their findings are written,
 * then the case revision is claimed once. If anything before or during the claim fails, every
 * key just written is deleted, so the case gets all parts or none and no orphan record is
 * left for the case's prefix scan.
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
  const plan = planRecords(prepared);

  const records: ResponsiveRecord[] = plan.records.map((planned) => {
    const recordId = deriveRecordId({
      issueKey,
      sourceType: prepared.sourceType,
      sourceRef: planned.part === undefined ? prepared.sourceRef : `${prepared.sourceRef}#part-${planned.part.index}`,
      importedAt: actor.nowIso
    });
    return normalizePrepared(prepared, { recordId, issueKey, actor }, planned);
  });
  const findings = records.map((r) => scanRecord(r));

  const hashKey = await getOrCreateHashKey();
  const { ledger, changed } = recomputeConflicts({
    issueKey,
    records: [...loaded.bundle.records, ...records],
    redactions: loaded.bundle.redactions,
    existing: loaded.bundle.conflicts,
    precedents: await listAllPrecedents(),
    hashKey,
    nowIso: actor.nowIso
  });

  const summaries: RecordSummary[] = records.map((record) => ({
    recordId: record.recordId,
    title: record.title,
    sourceType: record.sourceType,
    sourceHash: record.sourceHash,
    paragraphCount: record.paragraphs.length
  }));
  const c = loaded.bundle.case;
  const nextCase: PrrCase = { ...c, status: c.status === 'INTAKE' ? 'GATHERING' : c.status, records: [...c.records, ...summaries] };

  const written: string[] = [];
  try {
    for (let k = 0; k < records.length; k += 1) {
      const record = records[k]!;
      written.push(prrKeys.record(issueKey, record.recordId), prrKeys.findings(issueKey, record.recordId));
      await putRecordOnce(record);
      await putFindings(issueKey, record.recordId, findings[k]!, 0);
    }
    await putCase(nextCase, loaded.revisions.case);
  } catch (err) {
    try {
      await batchDeleteAll(written);
    } catch {
      // The original failure is the one the caller needs; a failed cleanup is retried by the case cascade.
    }
    throw err;
  }
  if (changed) await putConflicts(issueKey, ledger, loaded.revisions.conflicts);

  return {
    recordId: records[0]!.recordId,
    recordIds: records.map((r) => r.recordId),
    paragraphCount: records.reduce((sum, r) => sum + r.paragraphs.length, 0),
    findingsCount: findings.reduce((sum, f) => sum + f.length, 0),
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
