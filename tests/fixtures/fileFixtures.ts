/**
 * Binary test files built in code: a PDF with a text layer, a `.docx`, an Outlook `.msg` and a
 * multipart `.eml` carrying files. Nothing binary is checked in.
 */
import { crc32 } from 'node:zlib';
import { burn } from '@kenjiuno/msgreader/lib/Burner';

const encoder = new TextEncoder();

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}

// ---------------------------------------------------------------------------
// PDF
// ---------------------------------------------------------------------------

function pdfString(s: string): string {
  return '(' + s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)') + ')';
}

/**
 * A PDF whose pages hold the given paragraphs, each paragraph's lines 14 pt apart and
 * paragraphs 30 pt apart, in standard Helvetica (ASCII text only). An empty page list entry
 * gives a page with no text at all, like a scanned page.
 */
export function makePdf(pages: ReadonlyArray<ReadonlyArray<readonly string[]>>): Uint8Array {
  const objects: string[] = [];
  const pageIds: number[] = [];
  // 1 catalog, 2 pages, 3 font; pages and their content streams follow.
  let next = 4;
  const pageObjects: Array<{ id: number; contentId: number; stream: string }> = [];
  for (const paragraphs of pages) {
    const ops: string[] = ['BT', '/F1 12 Tf', '72 740 Td'];
    paragraphs.forEach((lines, pi) => {
      if (pi > 0) ops.push('0 -30 Td');
      lines.forEach((line, li) => {
        if (li > 0) ops.push('0 -14 Td');
        ops.push(`${pdfString(line)} Tj`);
      });
    });
    ops.push('ET');
    const stream = paragraphs.length === 0 ? '' : ops.join('\n');
    pageObjects.push({ id: next, contentId: next + 1, stream });
    pageIds.push(next);
    next += 2;
  }
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
  for (const p of pageObjects) {
    objects[p.id] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${p.contentId} 0 R >>`;
    objects[p.contentId] = `<< /Length ${Buffer.byteLength(p.stream, 'latin1')} >>\nstream\n${p.stream}\nendstream`;
  }
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (let id = 1; id < next; id += 1) {
    offsets[id] = Buffer.byteLength(body, 'latin1');
    body += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xrefAt = Buffer.byteLength(body, 'latin1');
  body += `xref\n0 ${next}\n0000000000 65535 f \n`;
  for (let id = 1; id < next; id += 1) body += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<< /Size ${next} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(body, 'latin1'));
}

// ---------------------------------------------------------------------------
// DOCX (a stored zip with the three parts Word files need)
// ---------------------------------------------------------------------------

function u16(n: number): Uint8Array {
  return new Uint8Array([n & 0xff, (n >>> 8) & 0xff]);
}
function u32(n: number): Uint8Array {
  return new Uint8Array([n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff]);
}

/** A zip archive with every entry stored (no compression). */
export function makeZip(entries: ReadonlyArray<{ name: string; data: Uint8Array }>): Uint8Array {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = encoder.encode(e.name);
    const crc = crc32(e.data) >>> 0;
    const header = concat([u32(0x04034b50), u16(20), u16(0), u16(0), u16(0), u16(0), u32(crc), u32(e.data.byteLength), u32(e.data.byteLength), u16(name.byteLength), u16(0), name]);
    locals.push(header, e.data);
    centrals.push(
      concat([u32(0x02014b50), u16(20), u16(20), u16(0), u16(0), u16(0), u16(0), u32(crc), u32(e.data.byteLength), u32(e.data.byteLength), u16(name.byteLength), u16(0), u16(0), u16(0), u16(0), u32(0), u32(offset), name])
    );
    offset += header.byteLength + e.data.byteLength;
  }
  const central = concat(centrals);
  const end = concat([u32(0x06054b50), u16(0), u16(0), u16(entries.length), u16(entries.length), u32(central.byteLength), u32(offset), u16(0)]);
  return concat([...locals, central, end]);
}

function xmlEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** A `.docx` with one Word paragraph per entry. */
export function makeDocx(paragraphs: readonly string[]): Uint8Array {
  const doc =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
    paragraphs.map((p) => `<w:p><w:r><w:t xml:space="preserve">${xmlEscape(p)}</w:t></w:r></w:p>`).join('') +
    '</w:body></w:document>';
  const types =
    '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>';
  const rels =
    '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>';
  return makeZip([
    { name: '[Content_Types].xml', data: encoder.encode(types) },
    { name: '_rels/.rels', data: encoder.encode(rels) },
    { name: 'word/document.xml', data: encoder.encode(doc) }
  ]);
}

// ---------------------------------------------------------------------------
// MSG (Outlook): a compound file with the MS-OXMSG streams the reader uses
// ---------------------------------------------------------------------------

const ROOT = 5;
const DIRECTORY = 1;
const DOCUMENT = 2;

interface CfbEntry {
  name: string;
  type: number;
  length: number;
  children?: number[];
  binaryProvider?: () => ArrayLike<number>;
}

function utf16(s: string): Uint8Array {
  return new Uint8Array(Buffer.from(s, 'utf16le'));
}

/** A fixed-size property record in a `__properties_version1.0` stream. */
function fixedProperty(tag: number, value: Uint8Array): Uint8Array {
  const v = new Uint8Array(8);
  v.set(value.subarray(0, 8));
  return concat([u32(tag), u32(6), v]);
}

function fileTime(iso: string): Uint8Array {
  const ft = BigInt(Date.parse(iso)) * 10_000n + 116_444_736_000_000_000n;
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, ft, true);
  return out;
}

export interface MsgFixture {
  subject: string;
  senderName: string;
  senderAddress: string;
  sentIso: string;
  body?: string;
  html?: string;
  recipients: Array<{ name: string; address: string; type: 'to' | 'cc' | 'bcc' }>;
  attachments?: Array<{ filename: string; mimeType: string; data: Uint8Array; hidden?: boolean }>;
}

/** An Outlook `.msg` file the reader parses like one saved from Outlook. */
export function makeMsg(m: MsgFixture): Uint8Array {
  const entries: CfbEntry[] = [{ name: 'Root Entry', type: ROOT, length: 0, children: [] }];
  const add = (parent: number, e: CfbEntry): number => {
    entries.push(e);
    const index = entries.length - 1;
    entries[parent]!.children!.push(index);
    return index;
  };
  const doc = (parent: number, name: string, data: Uint8Array): void => {
    add(parent, { name, type: DOCUMENT, length: data.byteLength, binaryProvider: () => data });
  };
  const str = (parent: number, id: string, value: string): void => doc(parent, `__substg1.0_${id}001F`, utf16(value));

  const recipientCount = m.recipients.length;
  const attachmentCount = (m.attachments ?? []).length;
  const rootHeader = concat([new Uint8Array(8), u32(recipientCount), u32(attachmentCount), u32(recipientCount), u32(attachmentCount), new Uint8Array(8)]);
  doc(0, '__properties_version1.0', concat([rootHeader, fixedProperty(0x00390040, fileTime(m.sentIso))]));
  str(0, '0037', m.subject);
  str(0, '0C1A', m.senderName);
  str(0, '5D01', m.senderAddress);
  if (m.body !== undefined) str(0, '1000', m.body);
  if (m.html !== undefined) doc(0, '__substg1.0_10130102', encoder.encode(m.html));

  m.recipients.forEach((r, i) => {
    const dir = add(0, { name: `__recip_version1.0_#${i.toString(16).toUpperCase().padStart(8, '0')}`, type: DIRECTORY, length: 0, children: [] });
    const type = r.type === 'to' ? 1 : r.type === 'cc' ? 2 : 3;
    doc(dir, '__properties_version1.0', concat([new Uint8Array(8), fixedProperty(0x0c150003, u32(type))]));
    str(dir, '3001', r.name);
    str(dir, '39FE', r.address);
  });
  (m.attachments ?? []).forEach((a, i) => {
    const dir = add(0, { name: `__attach_version1.0_#${i.toString(16).toUpperCase().padStart(8, '0')}`, type: DIRECTORY, length: 0, children: [] });
    const props = [fixedProperty(0x37050003, u32(1))];
    if (a.hidden === true) props.push(fixedProperty(0x7ffe000b, new Uint8Array([1])));
    doc(dir, '__properties_version1.0', concat([new Uint8Array(8), ...props]));
    str(dir, '3707', a.filename);
    str(dir, '370E', a.mimeType);
    doc(dir, '__substg1.0_37010102', a.data);
  });
  return burn(entries as Parameters<typeof burn>[0]);
}

// ---------------------------------------------------------------------------
// EML with attached files
// ---------------------------------------------------------------------------

/** A multipart `.eml` whose body is plain text and whose files are base64 attachments. */
export function makeEmlWithFiles(headers: { from: string; to: string; subject: string; date: string }, body: string, files: ReadonlyArray<{ filename: string; mimeType: string; data: Uint8Array }>): string {
  const boundary = 'prr-test-boundary';
  const lines = [
    `From: ${headers.from}`,
    `To: ${headers.to}`,
    `Subject: ${headers.subject}`,
    `Date: ${headers.date}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    body
  ];
  for (const f of files) {
    const b64 = Buffer.from(f.data).toString('base64').replace(/.{76}/g, '$&\r\n');
    lines.push(`--${boundary}`, `Content-Type: ${f.mimeType}; name="${f.filename}"`, `Content-Disposition: attachment; filename="${f.filename}"`, 'Content-Transfer-Encoding: base64', '', b64);
  }
  lines.push(`--${boundary}--`, '');
  return lines.join('\r\n');
}
