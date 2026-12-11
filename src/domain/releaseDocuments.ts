/**
 * Pure builders for the release deliverables: the self-contained requester
 * packet (HTML), the Confluence release package (storage XHTML) and the Jira
 * comment fallback (ADF), plus the leak checks run before anything is emitted.
 *
 * Every builder takes a ReleaseDocumentInput, which is built from the redacted
 * projection and structurally carries no withheld quote.
 */
import type {
  ClockSnapshot,
  ExemptionCode,
  HoldInterval,
  RedactionItem,
  ResponsiveRecord,
  SourceType,
  StatutoryExtension
} from './types';
import { sanitizeText } from './normalizer';
import { getExemptionDefinition } from './exemptions';
import { type ProjectedParagraph, projectRedactedRecord, redactionPlaceholder } from './redactionEngine';
import { isoDateInTimeZone } from './clockEngine';

// ---------------------------------------------------------------------------
// Input contract
// ---------------------------------------------------------------------------

export interface ReleaseDocumentRecord {
  recordId: string;
  title: string;
  sourceType: SourceType;
  paragraphs: ProjectedParagraph[];
  /** The imported file's name, and the email it came out of, for an attachment record. */
  attachment?: { filename: string; parentFilename?: string };
  /** Set when a long file was saved as several records. */
  part?: { index: number; total: number };
}

export interface VaughnRow {
  recordTitle: string;
  paragraphId: string;
  exemptionCode: ExemptionCode;
  statutoryTitle: string;
  rationale: string;
  decidedBy: string | null;
  decidedAt: string | null;
}

export interface ReleaseDocumentInput {
  issueKey: string;
  requestTitle: string;
  requesterLabel: string | null;
  /** IANA zone used to show instants as agency-local dates. */
  timeZone: string;
  receivedOn: string;
  finalizedAt: string;
  clock: ClockSnapshot;
  holds: HoldInterval[];
  extensions: StatutoryExtension[];
  records: ReleaseDocumentRecord[];
  vaughn: VaughnRow[];
  receipt: { sha256: string; canonicalJson: string; sealedAt: string; redactedOutputHash: string };
  noResponsiveRecordsDetermination: { rationale: string; signedAt: string } | null;
  officerDisplayName: string | null;
}

export const CANONICALIZATION_LABEL = 'prr-canonical-json-v1';
export const MAX_DELIVERABLE_BYTES = 4_500_000;
export const MAX_ADF_CHARS = 30_000;
export const MAX_ADF_VAUGHN_ROWS = 50;
export const MIN_LEAK_CHECK_LENGTH = 4;

// ---------------------------------------------------------------------------
// Escaping & small helpers
// ---------------------------------------------------------------------------

/** Escapes the five HTML/XML special characters; valid in HTML and in Confluence storage XHTML. */
export function escapeHtml(s: string): string {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function utf8Bytes(s: string): number {
  return Buffer.byteLength(s, 'utf8');
}

function localDate(instant: string | null, timeZone: string): string {
  if (instant === null || instant.length === 0) return '—';
  try {
    return isoDateInTimeZone(instant, timeZone);
  } catch {
    return '—';
  }
}

function agencyName(issueKey: string): string {
  return `${issueKey.slice(0, issueKey.lastIndexOf('-'))} Public Records Office`;
}

const SOURCE_LABELS: Readonly<Record<SourceType, string>> = Object.freeze({
  CONFLUENCE_PAGE: 'Confluence page',
  JIRA_ISSUE_THREAD: 'Jira issue thread',
  STRUCTURED_PASTE: 'Submitted document',
  EMAIL_PASTE: 'Email thread',
  JIRA_ATTACHMENT: 'Jira attachment'
});

/**
 * "Jira attachment: Contract.pdf", "Jira attachment: claim.eml, file Contract.pdf" or the
 * source kind, then "part 2 of 3" for a split file.
 */
export function recordSourceLine(r: Pick<ReleaseDocumentRecord, 'sourceType' | 'attachment' | 'part'>): string {
  let line = SOURCE_LABELS[r.sourceType];
  if (r.attachment !== undefined) {
    line += r.attachment.parentFilename !== undefined ? `: ${r.attachment.parentFilename}, file ${r.attachment.filename}` : `: ${r.attachment.filename}`;
  }
  if (r.part !== undefined) line += ` · part ${r.part.index} of ${r.part.total}`;
  return line;
}

function exemptionsInvoked(rows: readonly VaughnRow[]): Array<{ code: ExemptionCode; title: string; count: number }> {
  const counts = new Map<ExemptionCode, number>();
  for (const r of rows) counts.set(r.exemptionCode, (counts.get(r.exemptionCode) ?? 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([code, count]) => ({ code, title: getExemptionDefinition(code).title, count }));
}

function clockSentence(clock: ClockSnapshot): string {
  return (
    `${clock.baseBusinessDays} statutory business days` +
    (clock.extensionBusinessDays > 0 ? ` plus ${clock.extensionBusinessDays} extension days` : '') +
    ` (${clock.totalAllowedBusinessDays} total). ${clock.elapsedBusinessDays} business days elapsed, ` +
    `${clock.pausedBusinessDays} paused on clarification holds; effective due date ${clock.effectiveDueDate}.`
  );
}

function determinationSentence(input: ReleaseDocumentInput): string {
  if (input.noResponsiveRecordsDetermination !== null) {
    return 'After a reasonable search, the agency located no records responsive to this request.';
  }
  const records = input.records.length;
  const withheld = input.vaughn.length;
  return withheld === 0
    ? `The agency is releasing ${records} responsive record${records === 1 ? '' : 's'} in full.`
    : `The agency is releasing ${records} responsive record${records === 1 ? '' : 's'}. ` +
        `${withheld} passage${withheld === 1 ? ' is' : 's are'} withheld under the exemptions listed below and indexed in Appendix A.`;
}

// ---------------------------------------------------------------------------
// Leak checks
// ---------------------------------------------------------------------------

export interface LeakOccurrence {
  recordId: string;
  /** Paragraph id, or TITLE when the record title carries the quote. */
  paragraphId: string;
  redactionId: string;
}

function checkedQuote(r: RedactionItem): string | null {
  if (r.humanDecision !== 'UPHELD' || typeof r.exactQuote !== 'string') return null;
  const q = sanitizeText(r.exactQuote);
  return q.trim().length >= MIN_LEAK_CHECK_LENGTH ? q : null;
}

/**
 * Every UPHELD quote that still appears in the released text of any record
 * (projected paragraphs and record titles). Never returns the quote itself.
 */
export function findRedactedOutputLeaks(records: readonly ResponsiveRecord[], redactions: readonly RedactionItem[]): LeakOccurrence[] {
  const out: LeakOccurrence[] = [];
  const upheld = redactions.map((r) => ({ r, q: checkedQuote(r) })).filter((x): x is { r: RedactionItem; q: string } => x.q !== null);
  if (upheld.length === 0) return out;
  for (const record of records) {
    const projected = projectRedactedRecord(record, redactions);
    for (const { r, q } of upheld) {
      if (sanitizeText(record.title).includes(q)) out.push({ recordId: record.recordId, paragraphId: 'TITLE', redactionId: r.id });
      for (const p of projected.paragraphs) {
        if (p.text.includes(q)) out.push({ recordId: record.recordId, paragraphId: p.id, redactionId: r.id });
      }
    }
  }
  return out;
}

/** The forms a quote could take inside a serialized artifact: raw, HTML/XML-escaped, JSON-escaped. */
export function quoteForms(quote: string): string[] {
  return [...new Set([quote, escapeHtml(quote), JSON.stringify(quote).slice(1, -1)])];
}

/**
 * Ids of UPHELD redactions whose quote occurs in the final artifact text.
 * Hex digests of 32+ characters are masked first so a short numeric quote never
 * matches by chance inside a hash.
 */
export function findArtifactLeaks(artifact: string, redactions: readonly RedactionItem[]): string[] {
  const masked = artifact.replace(/[0-9a-f]{32,}/g, ' ');
  const hits: string[] = [];
  for (const r of redactions) {
    const q = checkedQuote(r);
    if (q === null) continue;
    if (quoteForms(q).some((form) => masked.includes(form))) hits.push(r.id);
  }
  return [...new Set(hits)];
}

// ---------------------------------------------------------------------------
// Requester packet (self-contained HTML)
// ---------------------------------------------------------------------------

const PACKET_STYLE = `
@page { size: letter; margin: 0.75in; }
html { background: #ffffff; }
body { margin: 0 auto; max-width: 7.5in; padding: 24px; color: #172b4d; background: #ffffff;
  font-family: Georgia, 'Times New Roman', serif; font-size: 11pt; line-height: 1.55; }
h1, h2, h3, table, .prr-meta, .no-print { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; }
h1 { font-size: 20pt; margin: 0 0 4px; }
h2 { font-size: 14pt; margin: 24px 0 8px; border-bottom: 2px solid #172b4d; padding-bottom: 4px; }
h3 { font-size: 12pt; margin: 16px 0 6px; }
.prr-agency { font-size: 10pt; letter-spacing: 0.08em; text-transform: uppercase; color: #44546f; }
.prr-section + .prr-section { break-before: page; page-break-before: always; }
.prr-section.prr-appendix-b { break-before: auto; page-break-before: auto; }
.prr-meta { width: 100%; border-collapse: collapse; margin: 12px 0; font-size: 10pt; break-inside: avoid; page-break-inside: avoid; }
.prr-meta th { text-align: left; width: 32%; padding: 4px 8px; background: #f1f2f4; border: 1px solid #c1c7d0; vertical-align: top; }
.prr-meta td { padding: 4px 8px; border: 1px solid #c1c7d0; vertical-align: top; }
.prr-vaughn { width: 100%; border-collapse: collapse; font-size: 9pt; }
.prr-vaughn th, .prr-vaughn td { border: 1px solid #c1c7d0; padding: 4px 6px; text-align: left; vertical-align: top; }
.prr-vaughn th { background: #f1f2f4; }
.prr-vaughn tr { break-inside: avoid; page-break-inside: avoid; }
.prr-record { margin: 16px 0; }
.prr-para { margin: 6px 0; }
.prr-pid, .prr-mono, pre { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
.prr-pid { font-size: 9pt; font-weight: 700; color: #44546f; margin-right: 6px; }
.prr-packet-black-bar {
  background-color: #000000 !important;
  color: #ffffff !important;
  border: 1px solid #000000 !important;
  padding: 1px 6px;
  border-radius: 2px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: 9pt;
  font-weight: 700;
  print-color-adjust: exact !important;
  -webkit-print-color-adjust: exact !important;
}
.prr-certification { border: 2px solid #172b4d; border-radius: 6px; padding: 12px 16px; break-inside: avoid; page-break-inside: avoid; }
.prr-digest { font-size: 10pt; word-break: break-all; }
pre { white-space: pre-wrap; word-break: break-all; font-size: 8pt; background: #f7f8f9; border: 1px solid #c1c7d0; padding: 8px; }
.no-print { position: sticky; top: 0; display: flex; justify-content: space-between; align-items: center; gap: 12px;
  padding: 8px 12px; margin: -24px -24px 16px; background: #f1f2f4; border-bottom: 1px solid #c1c7d0; font-size: 10pt; }
.no-print button { font: inherit; padding: 6px 12px; border-radius: 4px; border: 1px solid #0c66e4; background: #0c66e4; color: #ffffff; cursor: pointer; }
@media print {
  .no-print { display: none !important; }
  body { padding: 0; max-width: none; }
}
`;

function packetParagraph(p: ProjectedParagraph): string {
  const body = p.segments
    .map((s) => {
      if (s.kind === 'TEXT') return escapeHtml(s.text);
      const codes = s.exemptionCodes.join(', ');
      return `<span class="prr-packet-black-bar" aria-label="Redacted under exemption ${escapeHtml(codes)}">${escapeHtml(
        redactionPlaceholder(s.exemptionCodes)
      )}</span>`;
    })
    .join('');
  return `<p class="prr-para"><span class="prr-pid">${escapeHtml(p.id)}</span>${body}</p>`;
}

function metaRow(label: string, value: string): string {
  return `<tr><th scope="row">${escapeHtml(label)}</th><td>${value}</td></tr>`;
}

function holdsList(input: ReleaseDocumentInput): string {
  const items = [
    ...input.holds.map(
      (h) => `<li>Clarification hold from ${escapeHtml(h.startedOn)} to ${escapeHtml(h.resumedOn ?? 'open')}: ${escapeHtml(h.reason)}</li>`
    ),
    ...input.extensions.map(
      (e) =>
        `<li>Extension of ${e.addedBusinessDays} business days granted ${escapeHtml(e.grantedOn)}: ${escapeHtml(e.statutoryBasis)}</li>`
    )
  ];
  return items.length === 0 ? 'None' : `<ul>${items.join('')}</ul>`;
}

export function buildReleasePacketHtml(input: ReleaseDocumentInput): string {
  const tz = input.timeZone;
  const releaseDate = localDate(input.finalizedAt, tz);
  const invoked = exemptionsInvoked(input.vaughn);
  const invokedHtml =
    invoked.length === 0
      ? 'None'
      : invoked.map((x) => `<span class="prr-mono">${escapeHtml(x.code)}</span> ${escapeHtml(x.title)} (${x.count})`).join('<br>');

  const cover = `
<section class="prr-section prr-cover" aria-labelledby="prr-cover-title">
  <div class="prr-agency">${escapeHtml(agencyName(input.issueKey))}</div>
  <h1 id="prr-cover-title">Public Records Determination</h1>
  <table class="prr-meta"><tbody>
    ${metaRow('Request ID', `<span class="prr-mono">${escapeHtml(input.issueKey)}</span>`)}
    ${metaRow('Request title', escapeHtml(input.requestTitle))}
    ${metaRow('Requester', escapeHtml(input.requesterLabel ?? 'On file with the agency'))}
    ${metaRow('Received', escapeHtml(input.receivedOn))}
    ${metaRow('Statutory calculation', escapeHtml(clockSentence(input.clock)))}
    ${metaRow('Holds and extensions', holdsList(input))}
    ${metaRow('Release date', `${escapeHtml(releaseDate)} (${escapeHtml(tz)})`)}
    ${metaRow('Exemptions invoked', invokedHtml)}
  </tbody></table>
  <p>${escapeHtml(determinationSentence(input))}</p>
  ${
    input.noResponsiveRecordsDetermination !== null
      ? `<p><strong>Search certification:</strong> ${escapeHtml(input.noResponsiveRecordsDetermination.rationale)} (signed ${escapeHtml(
          localDate(input.noResponsiveRecordsDetermination.signedAt, tz)
        )})</p>`
      : ''
  }
  <p>Each withheld passage is shown as a black bar labelled with its exemption code. The integrity of this release can be checked with the certification in Appendix B.</p>
  <p>Records officer: ${escapeHtml(input.officerDisplayName ?? 'Public Records Officer')}</p>
</section>`;

  const recordsHtml =
    input.noResponsiveRecordsDetermination !== null && input.records.length === 0
      ? `<p>No responsive records were located. The signed determination appears on the cover letter.</p>`
      : input.records
          .map(
            (r, i) => `
  <article class="prr-record">
    <h3>Record ${i + 1}: ${escapeHtml(r.title)}</h3>
    <div class="prr-meta-line">${escapeHtml(recordSourceLine(r))} · ${r.paragraphs.length} paragraph${r.paragraphs.length === 1 ? '' : 's'}</div>
    ${r.paragraphs.map(packetParagraph).join('\n    ')}
  </article>`
          )
          .join('');
  const records = `
<section class="prr-section prr-records" aria-labelledby="prr-records-title">
  <h2 id="prr-records-title">Redacted Responsive Records</h2>
  ${recordsHtml}
</section>`;

  const vaughnRows =
    input.vaughn.length === 0
      ? `<tr><td colspan="6">No information was withheld.</td></tr>`
      : input.vaughn
          .map(
            (v) =>
              `<tr><td>${escapeHtml(v.recordTitle)}</td><td class="prr-mono">${escapeHtml(v.paragraphId)}</td><td class="prr-mono">${escapeHtml(
                v.exemptionCode
              )}</td><td>${escapeHtml(v.statutoryTitle)}</td><td>${escapeHtml(v.rationale)}</td><td>${escapeHtml(
                localDate(v.decidedAt, tz)
              )}</td></tr>`
          )
          .join('\n    ');
  const appendixA = `
<section class="prr-section prr-appendix-a" aria-labelledby="prr-appendix-a-title">
  <h2 id="prr-appendix-a-title">Appendix A — Vaughn-Style Exemption Index</h2>
  <table class="prr-vaughn">
    <thead><tr><th scope="col">Record</th><th scope="col">Paragraph</th><th scope="col">Exemption</th><th scope="col">Statutory basis</th><th scope="col">Harm rationale</th><th scope="col">Decided</th></tr></thead>
    <tbody>
    ${vaughnRows}
    </tbody>
  </table>
</section>`;

  const appendixB = `
<section class="prr-section prr-appendix-b" aria-labelledby="prr-appendix-b-title">
  <h2 id="prr-appendix-b-title">Appendix B — Tamper-Evident SHA-256 Release Certification</h2>
  <div class="prr-certification">
    <p><strong>Release receipt SHA-256:</strong><br><span class="prr-mono prr-digest">${escapeHtml(input.receipt.sha256)}</span></p>
    <p><strong>Sealed:</strong> <span class="prr-mono">${escapeHtml(input.receipt.sealedAt)}</span> (agency date ${escapeHtml(
      localDate(input.receipt.sealedAt, tz)
    )}, ${escapeHtml(tz)})<br>
    <strong>Canonicalization:</strong> <span class="prr-mono">canonicalization: ${CANONICALIZATION_LABEL}</span><br>
    <strong>Redacted output fingerprint (redactedOutputHash):</strong> <span class="prr-mono prr-digest">${escapeHtml(input.receipt.redactedOutputHash)}</span></p>
    <h3>How to verify this release</h3>
    <ol>
      <li>Anyone can recompute the SHA-256 digest over the exact UTF-8 bytes of the canonical JSON below and compare it to the release receipt digest above. Any change to the released records, the redaction decisions or the statutory clock produces a different digest.</li>
      <li>Each <span class="prr-mono">quoteHash</span> is an HMAC-SHA-256 keyed with a secret held by the agency, not a plain hash of the withheld text. Short withheld values such as Social Security or account numbers therefore cannot be recovered by hashing guesses, and the agency can confirm on request that a disputed redaction covers exactly the text it claims to.</li>
      <li>The <span class="prr-mono">redactedOutputHash</span> fingerprints the exact redacted text released in this packet, so a recipient can show that the copy they hold is the one the agency released.</li>
    </ol>
    <h3>Canonical receipt JSON</h3>
    <pre>${escapeHtml(input.receipt.canonicalJson)}</pre>
  </div>
</section>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(`${input.issueKey} Public Records Release Packet`)}</title>
<style>${PACKET_STYLE}</style>
</head>
<body>
<div class="no-print" role="toolbar" aria-label="Packet tools">
  <span>${escapeHtml(input.issueKey)} release packet · print with background graphics enabled</span>
  <button type="button" onclick="window.print()">Print / Save as PDF</button>
</div>
${cover}
${records}
${appendixA}
${appendixB}
</body>
</html>
`;
}

// ---------------------------------------------------------------------------
// Confluence release package (storage XHTML)
// ---------------------------------------------------------------------------

function storageParagraph(p: ProjectedParagraph): string {
  const body = p.segments
    .map((s) => (s.kind === 'TEXT' ? escapeHtml(s.text) : `<code>${escapeHtml(redactionPlaceholder(s.exemptionCodes))}</code>`))
    .join('');
  return `<p><strong>${escapeHtml(p.id)}</strong> ${body}</p>`;
}

export function buildConfluenceStorageBody(input: ReleaseDocumentInput): string {
  const tz = input.timeZone;
  const cell = (s: string): string => `<td><p>${escapeHtml(s)}</p></td>`;
  const head = (s: string): string => `<th><p>${escapeHtml(s)}</p></th>`;
  const invoked = exemptionsInvoked(input.vaughn);

  const summary =
    `<h2>Case Determination Summary</h2>` +
    `<table><tbody>` +
    `<tr>${head('Request ID')}${cell(input.issueKey)}</tr>` +
    `<tr>${head('Request title')}${cell(input.requestTitle)}</tr>` +
    `<tr>${head('Requester')}${cell(input.requesterLabel ?? 'On file with the agency')}</tr>` +
    `<tr>${head('Received')}${cell(input.receivedOn)}</tr>` +
    `<tr>${head('Release date')}${cell(`${localDate(input.finalizedAt, tz)} (${tz})`)}</tr>` +
    `<tr>${head('Released by')}${cell(input.officerDisplayName ?? 'Public Records Officer')}</tr>` +
    `<tr>${head('Exemptions invoked')}${cell(invoked.length === 0 ? 'None' : invoked.map((x) => `${x.code} ${x.title} (${x.count})`).join('; '))}</tr>` +
    `</tbody></table>` +
    `<p>${escapeHtml(determinationSentence(input))}</p>` +
    (input.noResponsiveRecordsDetermination !== null
      ? `<p><strong>Search certification:</strong> ${escapeHtml(input.noResponsiveRecordsDetermination.rationale)}</p>`
      : '');

  const holdItems = [
    ...input.holds.map((h) => `<li><p>Clarification hold ${escapeHtml(h.startedOn)} to ${escapeHtml(h.resumedOn ?? 'open')}: ${escapeHtml(h.reason)}</p></li>`),
    ...input.extensions.map(
      (e) => `<li><p>Extension of ${e.addedBusinessDays} business days granted ${escapeHtml(e.grantedOn)}: ${escapeHtml(e.statutoryBasis)}</p></li>`
    )
  ];
  const clock =
    `<h2>Statutory Clock &amp; Hold Audit Trail</h2>` +
    `<p>${escapeHtml(clockSentence(input.clock))}</p>` +
    (holdItems.length === 0 ? '<p>No holds or extensions.</p>' : `<ul>${holdItems.join('')}</ul>`);

  const vaughn =
    `<h2>Vaughn-Style Exemption Log</h2>` +
    `<table><tbody><tr>${['Record', 'Paragraph', 'Exemption Code', 'Statutory Basis', 'Harm Rationale', 'Officer Decision', 'Timestamp'].map(head).join('')}</tr>` +
    (input.vaughn.length === 0
      ? `<tr><td colspan="7"><p>No information was withheld.</p></td></tr>`
      : input.vaughn
          .map(
            (v) =>
              `<tr>${cell(v.recordTitle)}${cell(v.paragraphId)}${cell(v.exemptionCode)}${cell(v.statutoryTitle)}${cell(v.rationale)}${cell(
                `Upheld by ${v.decidedBy ?? 'an officer'}`
              )}${cell(localDate(v.decidedAt, tz))}</tr>`
          )
          .join('')) +
    `</tbody></table>`;

  const receipt =
    `<h2>SHA-256 Tamper-Evident Receipt</h2>` +
    `<p><strong>SHA-256:</strong> <code>${escapeHtml(input.receipt.sha256)}</code></p>` +
    `<p><strong>Sealed:</strong> ${escapeHtml(input.receipt.sealedAt)} · <strong>Canonicalization:</strong> ${CANONICALIZATION_LABEL}</p>` +
    `<p><strong>Redacted output fingerprint:</strong> <code>${escapeHtml(input.receipt.redactedOutputHash)}</code></p>` +
    `<p>The requester packet's Appendix B carries the canonical JSON so anyone can recompute this digest.</p>`;

  const preview =
    `<h2>Redacted Disclosure Preview</h2>` +
    (input.records.length === 0
      ? '<p>No responsive records were located.</p>'
      : input.records
          .map((r) => `<h3>${escapeHtml(r.title)}</h3><p><em>${escapeHtml(recordSourceLine(r))}</em></p>` + r.paragraphs.map(storageParagraph).join(''))
          .join(''));

  const full = summary + clock + vaughn + preview + receipt;
  if (utf8Bytes(full) <= MAX_DELIVERABLE_BYTES) return full;
  return (
    summary +
    clock +
    vaughn +
    `<h2>Redacted Disclosure Preview</h2><p>The redacted records are too large to preview here. They are in the requester release packet for ${escapeHtml(
      input.issueKey
    )}.</p>` +
    receipt
  );
}

export function confluencePageTitle(issueKey: string, sha256: string): string {
  return `PRR ${issueKey} Release Package · ${sha256.slice(0, 12)}`;
}

// ---------------------------------------------------------------------------
// Jira comment fallback (ADF)
// ---------------------------------------------------------------------------

type AdfNode = Record<string, unknown>;

function adfText(text: string, marks?: Array<{ type: string }>): AdfNode {
  const value = text.length > 0 ? text : '—';
  return marks === undefined ? { type: 'text', text: value } : { type: 'text', text: value, marks };
}

function adfParagraph(...content: AdfNode[]): AdfNode {
  return { type: 'paragraph', content };
}

function adfHeading(level: number, text: string): AdfNode {
  return { type: 'heading', attrs: { level }, content: [adfText(text)] };
}

function adfCell(kind: 'tableHeader' | 'tableCell', text: string): AdfNode {
  return { type: kind, content: [adfParagraph(adfText(text))] };
}

function adfTable(header: string[], rows: string[][]): AdfNode {
  return {
    type: 'table',
    attrs: { isNumberColumnEnabled: false, layout: 'default' },
    content: [
      { type: 'tableRow', content: header.map((h) => adfCell('tableHeader', h)) },
      ...rows.map((r) => ({ type: 'tableRow', content: r.map((c) => adfCell('tableCell', c)) }))
    ]
  };
}

export function buildJiraCommentAdf(input: ReleaseDocumentInput): { type: 'doc'; version: 1; content: AdfNode[] } {
  const tz = input.timeZone;
  const invoked = exemptionsInvoked(input.vaughn);
  const allRows = input.vaughn.map((v) => [v.recordTitle, v.paragraphId, v.exemptionCode, v.statutoryTitle, v.rationale, localDate(v.decidedAt, tz)]);

  const build = (rowCount: number): { type: 'doc'; version: 1; content: AdfNode[] } => {
    const shown = allRows.slice(0, rowCount);
    const omitted = allRows.length - shown.length;
    const content: AdfNode[] = [
      adfHeading(2, `Public Records Release Package · ${input.issueKey}`),
      adfHeading(3, 'Determination Summary'),
      adfParagraph(adfText(determinationSentence(input))),
      adfParagraph(
        adfText(
          `Received ${input.receivedOn}. Released ${localDate(input.finalizedAt, tz)} (${tz}) by ${input.officerDisplayName ?? 'the records officer'}. ` +
            clockSentence(input.clock)
        )
      ),
      adfParagraph(adfText(`Exemptions invoked: ${invoked.length === 0 ? 'none' : invoked.map((x) => `${x.code} (${x.count})`).join(', ')}.`)),
      adfHeading(3, 'Vaughn-Style Exemption Log')
    ];
    if (shown.length === 0 && allRows.length === 0) content.push(adfParagraph(adfText('No information was withheld.')));
    else if (shown.length > 0) content.push(adfTable(['Record', 'Paragraph', 'Exemption', 'Statutory basis', 'Harm rationale', 'Decided'], shown));
    if (omitted > 0) {
      content.push(adfParagraph(adfText(`${omitted} more ${omitted === 1 ? 'entry is' : 'entries are'} listed in the release packet.`)));
    }
    content.push(
      adfHeading(3, 'SHA-256 Tamper-Evident Receipt'),
      { type: 'codeBlock', attrs: { language: 'text' }, content: [adfText(`sha256: ${input.receipt.sha256}\nsealedAt: ${input.receipt.sealedAt}\ncanonicalization: ${CANONICALIZATION_LABEL}`)] },
      adfParagraph(adfText('The full certification, with the canonical JSON to recompute the digest, is in the requester release packet.'))
    );
    return { type: 'doc', version: 1, content };
  };

  let rows = Math.min(allRows.length, MAX_ADF_VAUGHN_ROWS);
  let doc = build(rows);
  while (rows > 0 && JSON.stringify(doc).length > MAX_ADF_CHARS) {
    rows -= 1;
    doc = build(rows);
  }
  return doc;
}
