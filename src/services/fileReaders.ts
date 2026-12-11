/**
 * Readers for the file kinds an officer can import: `.eml`, `.msg`, `.pdf`, `.docx`, `.txt`
 * and `.html`. Everything runs inside the function on bytes Jira already returned; nothing is
 * fetched. The PDF, Word and Outlook libraries are loaded on first use so other resolver
 * calls do not pay for them.
 */
import PostalMime from 'postal-mime';
import { xhtmlStorageToText } from '../domain/normalizer';
import type { EmailHeaderFields } from '../domain/emailThread';
import { type PdfTextItem, isScannedPdf, pdfPageText, pdfRecordText } from '../domain/pdfText';
import { ServiceError } from './caseService';

export type SourceFileKind = 'EML' | 'MSG' | 'PDF' | 'DOCX' | 'TEXT' | 'HTML';

export const UNSUPPORTED_FILE_MESSAGE = 'Only .eml, .msg, .pdf, .docx, .txt and .html files can be imported.';
export const UNREADABLE_EMAIL_MESSAGE = 'This email file could not be read.';
export const UNREADABLE_PDF_MESSAGE = 'This PDF could not be read.';
export const SCANNED_PDF_MESSAGE = 'This PDF has no text layer. Scanning text from images is not supported.';
export const UNREADABLE_DOCX_MESSAGE = 'This Word file could not be read.';

/** Supported kinds by extension (case-insensitive); null for anything else. */
export function sourceFileKind(filename: string): SourceFileKind | null {
  const dot = filename.lastIndexOf('.');
  if (dot === -1) return null;
  switch (filename.slice(dot + 1).toLowerCase()) {
    case 'eml':
      return 'EML';
    case 'msg':
      return 'MSG';
    case 'pdf':
      return 'PDF';
    case 'docx':
      return 'DOCX';
    case 'txt':
      return 'TEXT';
    case 'html':
    case 'htm':
      return 'HTML';
    default:
      return null;
  }
}

export function isEmailKind(kind: SourceFileKind | null): kind is 'EML' | 'MSG' {
  return kind === 'EML' || kind === 'MSG';
}

function unreadable(message: string): ServiceError {
  return new ServiceError('UNREADABLE_FILE', message);
}

// ---------------------------------------------------------------------------
// Text and HTML
// ---------------------------------------------------------------------------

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
export function utf8Text(bytes: Uint8Array): string {
  return new TextDecoder('utf-8').decode(bytes);
}

// ---------------------------------------------------------------------------
// Email: .eml and .msg
// ---------------------------------------------------------------------------

/** A file carried inside an email, in the order the email lists it. */
export interface EmbeddedFile {
  filename: string;
  mimeType: string;
  content: Uint8Array;
}

export interface ReadEmail {
  fields: EmailHeaderFields;
  body: string;
  files: EmbeddedFile[];
}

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

function formatAddressList(list: readonly ParsedAddress[] | undefined): string {
  return (list ?? []).map(formatAddress).filter((m) => m.length > 0).join(', ');
}

function toBytes(content: ArrayBuffer | Uint8Array | string): Uint8Array {
  if (typeof content === 'string') return new TextEncoder().encode(content);
  return content instanceof Uint8Array ? content : new Uint8Array(content);
}

/** The name a file without one gets, so the officer can still tell it apart. */
function unnamedFile(index: number, mimeType: string): string {
  return mimeType.toLowerCase() === 'message/rfc822' ? `Attached message ${index + 1}.eml` : `Unnamed file ${index + 1}`;
}

/**
 * Headers, body and attached files of an `.eml` message. The text part is preferred; an
 * HTML-only body is converted like a Confluence page. Images shown inside the body (inline
 * parts with a content id) are not listed as files.
 */
export async function readEml(raw: string | Uint8Array): Promise<ReadEmail> {
  let email: Awaited<ReturnType<typeof PostalMime.parse>>;
  try {
    email = await PostalMime.parse(raw);
  } catch {
    throw unreadable(UNREADABLE_EMAIL_MESSAGE);
  }
  const rawDate = email.headers.find((h) => h.key === 'date')?.value ?? email.date ?? '';
  const fields: EmailHeaderFields = {
    from: formatAddress(email.from as ParsedAddress | undefined),
    to: formatAddressList(email.to as ParsedAddress[] | undefined),
    cc: formatAddressList(email.cc as ParsedAddress[] | undefined),
    sent: rawDate,
    subject: email.subject ?? ''
  };
  const files: EmbeddedFile[] = [];
  for (const a of email.attachments ?? []) {
    if (a.disposition === 'inline' && typeof a.contentId === 'string' && a.contentId.length > 0) continue;
    const mimeType = a.mimeType ?? '';
    const name = typeof a.filename === 'string' ? a.filename.trim() : '';
    files.push({ filename: name.length > 0 ? name : unnamedFile(files.length, mimeType), mimeType, content: toBytes(a.content) });
  }
  const text = typeof email.text === 'string' ? email.text : '';
  if (text.trim().length > 0) return { fields, body: text, files };
  const html = typeof email.html === 'string' ? email.html : '';
  return { fields, body: html.length > 0 ? htmlFileToText(html) : '', files };
}

interface MsgFields {
  error?: string;
  subject?: string;
  senderName?: string;
  senderEmail?: string;
  senderSmtpAddress?: string;
  clientSubmitTime?: string;
  messageDeliveryTime?: string;
  body?: string;
  bodyHtml?: string;
  html?: Uint8Array;
  recipients?: Array<{ name?: string; email?: string; smtpAddress?: string; recipType?: string }>;
  attachments?: MsgAttachment[];
}

interface MsgAttachment {
  fileName?: string;
  fileNameShort?: string;
  name?: string;
  attachMimeTag?: string;
  attachmentHidden?: boolean;
  innerMsgContent?: true;
}

interface MsgReaderInstance {
  getFileData(): MsgFields;
  getAttachment(attach: MsgAttachment): { fileName: string; content: Uint8Array };
}

type MsgReaderClass = new (data: ArrayBuffer | DataView) => MsgReaderInstance;

/** The Outlook reader is a CommonJS module whose class is its `default` export. */
async function msgReaderClass(): Promise<MsgReaderClass> {
  const mod = (await import('@kenjiuno/msgreader')) as unknown as { default: MsgReaderClass | { default: MsgReaderClass } };
  const d = mod.default;
  return typeof d === 'function' ? d : d.default;
}

/** An address only when it looks like one: Exchange stores internal senders as directory paths. */
function smtpOnly(v: string | undefined): string {
  const t = (v ?? '').trim();
  return t.includes('@') ? t : '';
}

/**
 * Headers, body and attached files of an Outlook `.msg` message. Sender, To and Cc come from
 * the recipients list by type (Bcc is left out); the sent time is kept as the reader's text.
 * The plain body is preferred; an HTML body is converted like an `.html` file. Hidden
 * attachments (images shown inside the body) are not listed.
 */
export async function readMsg(bytes: Uint8Array): Promise<ReadEmail> {
  let reader: MsgReaderInstance;
  let data: MsgFields;
  try {
    const MsgReader = await msgReaderClass();
    reader = new MsgReader(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    data = reader.getFileData();
  } catch {
    throw unreadable(UNREADABLE_EMAIL_MESSAGE);
  }
  if (typeof data.error === 'string' && data.error.length > 0) throw unreadable(UNREADABLE_EMAIL_MESSAGE);

  const person = (name: string | undefined, address: string): ParsedAddress => ({ name: (name ?? '').trim(), address });
  const recipients = data.recipients ?? [];
  const ofType = (type: 'to' | 'cc'): ParsedAddress[] =>
    recipients
      .filter((r) => (r.recipType ?? 'to') === type)
      .map((r) => person(r.name, smtpOnly(r.smtpAddress) || smtpOnly(r.email)));
  const fields: EmailHeaderFields = {
    from: formatAddress(person(data.senderName, smtpOnly(data.senderSmtpAddress) || smtpOnly(data.senderEmail))),
    to: formatAddressList(ofType('to')),
    cc: formatAddressList(ofType('cc')),
    sent: data.clientSubmitTime ?? data.messageDeliveryTime ?? '',
    subject: data.subject ?? ''
  };

  const files: EmbeddedFile[] = [];
  try {
    for (const a of data.attachments ?? []) {
      if (a.attachmentHidden === true) continue;
      const got = reader.getAttachment(a);
      const inner = a.innerMsgContent === true;
      const display = (a.name ?? '').trim();
      const name = inner
        ? `${display.length > 0 ? display : `Attached message ${files.length + 1}`}.msg`
        : (a.fileName ?? a.fileNameShort ?? '').trim();
      const mimeType = inner ? 'application/vnd.ms-outlook' : (a.attachMimeTag ?? '');
      files.push({ filename: name.length > 0 ? name : unnamedFile(files.length, mimeType), mimeType, content: got.content });
    }
  } catch {
    throw unreadable(UNREADABLE_EMAIL_MESSAGE);
  }

  const plain = typeof data.body === 'string' ? data.body : '';
  if (plain.trim().length > 0) return { fields, body: plain, files };
  const html = typeof data.bodyHtml === 'string' && data.bodyHtml.length > 0 ? data.bodyHtml : data.html instanceof Uint8Array ? utf8Text(data.html) : '';
  return { fields, body: html.length > 0 ? htmlFileToText(html) : '', files };
}

export function readEmail(kind: 'EML' | 'MSG', bytes: Uint8Array): Promise<ReadEmail> {
  return kind === 'EML' ? readEml(bytes) : readMsg(bytes);
}

// ---------------------------------------------------------------------------
// PDF and Word
// ---------------------------------------------------------------------------

/** One text run as the PDF reader returns it: `transform` is [a, b, c, d, x, y]. */
interface PdfJsTextItem {
  str?: string;
  transform?: number[];
  hasEOL?: boolean;
}

function toPdfTextItem(raw: PdfJsTextItem): PdfTextItem | null {
  if (typeof raw.str !== 'string') return null;
  const t = raw.transform ?? [];
  return { str: raw.str, y: t[5] ?? 0, fontSize: Math.hypot(t[2] ?? 0, t[3] ?? 0), hasEOL: raw.hasEOL === true };
}

/**
 * Text of a PDF's text layer as record text, page by page, read with the serverless PDF.js
 * build bundled in unpdf. No worker, no fonts and no image decoders are loaded, and nothing is
 * fetched. A PDF that fails to parse (or needs a password) is refused; one whose text layer
 * is empty or nearly so is refused as scanned.
 */
export async function readPdf(bytes: Uint8Array): Promise<string> {
  const pages: string[] = [];
  try {
    const { getDocument } = await import('unpdf/pdfjs');
    const task = getDocument({
      data: new Uint8Array(bytes),
      useSystemFonts: false,
      useWorkerFetch: false,
      disableRange: true,
      disableStream: true,
      disableFontFace: true,
      useWasm: false,
      verbosity: 0
    });
    try {
      const doc = await task.promise;
      // One page at a time: fetching every page at once multiplies peak memory.
      for (let n = 1; n <= doc.numPages; n += 1) {
        const page = await doc.getPage(n);
        const content = await page.getTextContent();
        const items: PdfTextItem[] = [];
        for (const raw of content.items as PdfJsTextItem[]) {
          const item = toPdfTextItem(raw);
          if (item !== null) items.push(item);
        }
        pages.push(pdfPageText(items));
        page.cleanup();
      }
    } finally {
      await task.destroy();
    }
  } catch {
    throw unreadable(UNREADABLE_PDF_MESSAGE);
  }
  if (isScannedPdf(pages)) throw unreadable(SCANNED_PDF_MESSAGE);
  return pdfRecordText(pages);
}

/** Raw text of a `.docx` file; paragraphs come out one blank line apart. */
export async function readDocx(bytes: Uint8Array): Promise<string> {
  try {
    const mod = (await import('mammoth')) as unknown as { default?: typeof import('mammoth'); extractRawText?: unknown };
    const mammoth = (mod.default ?? mod) as typeof import('mammoth');
    const result = await mammoth.extractRawText({ buffer: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) });
    return result.value;
  } catch {
    throw unreadable(UNREADABLE_DOCX_MESSAGE);
  }
}
