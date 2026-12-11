/**
 * Responsive record ingestion from a structured paste, a Jira issue thread, or a
 * Confluence page, plus PII rescans and the Confluence pickers.
 */
import type { PiiFinding, PrrCase, RecordSummary, ResponsiveRecord, SourceType } from '../domain/types';
import { DomainError } from '../domain/types';
import { MAX_RECORD_BYTES, adfToText, deriveRecordId, normalizeRecord, sanitizeText, sha256Hex, xhtmlStorageToText } from '../domain/normalizer';
import { mergeRescan, scanRecord } from '../domain/piiRadar';
import {
  batchDeleteAll,
  getOrCreateHashKey,
  listAllPrecedents,
  prrKeys,
  putCase,
  putConflicts,
  putFindings,
  putRecordOnce
} from '../storage/kvsRepository';
import { getIssueThread } from '../integrations/jiraClient';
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
const PAGE_ID_PATTERN = /^\d{1,20}$/;
const MAX_CURSOR_LENGTH = 2_048;

type IngestSource =
  | { type: 'STRUCTURED_PASTE'; title: string; custodianLabel?: string; rawText: string }
  | { type: 'JIRA_ISSUE_THREAD'; sourceIssueKey: string }
  | { type: 'CONFLUENCE_PAGE'; pageId: string };

interface PreparedSource {
  sourceType: SourceType;
  sourceRef: string;
  rawText: string;
  title: string;
  custodianLabel?: string;
  sourceTitle?: string;
  sourceUrl?: string;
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
    case 'JIRA_ISSUE_THREAD':
      return { type: 'JIRA_ISSUE_THREAD', sourceIssueKey: issueKeyField(s, 'sourceIssueKey') };
    case 'CONFLUENCE_PAGE':
      return { type: 'CONFLUENCE_PAGE', pageId: patternField(s, 'pageId', PAGE_ID_PATTERN) };
    default:
      throw invalidPayload('source.type', 'expected STRUCTURED_PASTE, JIRA_ISSUE_THREAD or CONFLUENCE_PAGE');
  }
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

async function prepareSource(source: IngestSource): Promise<PreparedSource> {
  switch (source.type) {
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
  const normalized = normalizeRecord({
    recordId,
    issueKey,
    rawText: prepared.rawText,
    title: prepared.title,
    sourceType: prepared.sourceType,
    sourceRef: prepared.sourceRef,
    importedAt: actor.nowIso,
    importedBy: actor.accountId,
    ...(prepared.custodianLabel !== undefined ? { custodianLabel: prepared.custodianLabel } : {}),
    ...(prepared.sourceTitle !== undefined ? { sourceTitle: prepared.sourceTitle } : {}),
    ...(prepared.sourceUrl !== undefined ? { sourceUrl: prepared.sourceUrl } : {})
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
  const record: ResponsiveRecord = normalized.record;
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
