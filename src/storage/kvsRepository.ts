/**
 * Stateless @forge/kvs repository. Every function reads and writes authoritative
 * state per call; nothing is cached at module level.
 */
import { randomBytes } from 'node:crypto';
import { kvs, WhereConditions } from '@forge/kvs';
import type {
  AiDailyCap,
  AiReviewCache,
  AiReviewJob,
  CaseBundle,
  DemoIndex,
  GateAttachment,
  GateMissingMarker,
  GateSeenMarker,
  PiiFinding,
  PrecedentConflict,
  PrecedentEntry,
  ProposalSource,
  PrrCase,
  RecordRefusals,
  RedactionItem,
  RefusalCode,
  RefusalCounter,
  ReleaseDelivery,
  ReleaseReceipt,
  ResponsiveRecord,
  VersionedList
} from '../domain/types';
import { DomainError, REFUSAL_CODES } from '../domain/types';
import { assertHashKey } from '../domain/normalizer';

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

export const KVS_MAX_VALUE_BYTES = 245_760;
export const KVS_MAX_KEY_LENGTH = 500;
export const KVS_BATCH_LIMIT = 25;
export const KVS_BATCH_MAX_BYTES = 3_800_000;
export const KVS_QUERY_PAGE_LIMIT = 100;
export const DEFAULT_MAX_PAGES = 100;

const FORGE_KEY_PATTERN = /^(?!\s+$)[a-zA-Z0-9:._\s#-]+$/;
const ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9_]+-\d+$/;
const PROJECT_KEY_PATTERN = /^[A-Z][A-Z0-9_]+$/;
const ID_SEGMENT_PATTERN = /^[a-z0-9-]{1,128}$/;
const FINGERPRINT_PATTERN = /^[0-9a-f]{32}$/;

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

export function assertValidKey(key: string): void {
  if (typeof key !== 'string' || key.length === 0 || key.length > KVS_MAX_KEY_LENGTH || !FORGE_KEY_PATTERN.test(key)) {
    throw new DomainError('INVALID_KVS_KEY', 'Storage key is not valid', { keyLength: typeof key === 'string' ? key.length : null });
  }
}

export function assertValidIssueKey(issueKey: string): void {
  if (typeof issueKey !== 'string' || !ISSUE_KEY_PATTERN.test(issueKey)) {
    throw new DomainError('INVALID_KVS_KEY', 'Issue key is not valid', { issueKey: String(issueKey).slice(0, 64) });
  }
}

export function assertValidProjectKey(projectKey: string): void {
  if (typeof projectKey !== 'string' || !PROJECT_KEY_PATTERN.test(projectKey)) {
    throw new DomainError('INVALID_KVS_KEY', 'Project key is not valid', { projectKey: String(projectKey).slice(0, 64) });
  }
}

function assertIdSegment(id: string, label: string): void {
  if (typeof id !== 'string' || !ID_SEGMENT_PATTERN.test(id)) {
    throw new DomainError('INVALID_KVS_KEY', `${label} is not a valid key segment`);
  }
}

function assertFingerprint(fp: string): void {
  if (typeof fp !== 'string' || !FINGERPRINT_PATTERN.test(fp)) {
    throw new DomainError('INVALID_KVS_KEY', 'Fingerprint is not a valid key segment');
  }
}

function checked(key: string): string {
  assertValidKey(key);
  return key;
}

export const prrKeys = Object.freeze({
  case: (issueKey: string): string => {
    assertValidIssueKey(issueKey);
    return checked(`prr:case:${issueKey}`);
  },
  record: (issueKey: string, recordId: string): string => {
    assertValidIssueKey(issueKey);
    assertIdSegment(recordId, 'recordId');
    return checked(`prr:record:${issueKey}:${recordId}`);
  },
  findings: (issueKey: string, recordId: string): string => {
    assertValidIssueKey(issueKey);
    assertIdSegment(recordId, 'recordId');
    return checked(`prr:findings:${issueKey}:${recordId}`);
  },
  redactions: (issueKey: string, recordId: string): string => {
    assertValidIssueKey(issueKey);
    assertIdSegment(recordId, 'recordId');
    return checked(`prr:redactions:${issueKey}:${recordId}`);
  },
  conflicts: (issueKey: string): string => {
    assertValidIssueKey(issueKey);
    return checked(`prr:conflicts:${issueKey}`);
  },
  precedent: (fingerprint: string): string => {
    assertFingerprint(fingerprint);
    return checked(`prr:precedent:${fingerprint}`);
  },
  receipt: (issueKey: string): string => {
    assertValidIssueKey(issueKey);
    return checked(`prr:receipt:${issueKey}`);
  },
  refusals: (issueKey: string, recordId: string): string => {
    assertValidIssueKey(issueKey);
    assertIdSegment(recordId, 'recordId');
    return checked(`prr:refusals:${issueKey}:${recordId}`);
  },
  aiJob: (issueKey: string, jobId: string): string => {
    assertValidIssueKey(issueKey);
    assertIdSegment(jobId, 'jobId');
    return checked(`prr:aijob:${issueKey}:${jobId}`);
  },
  aiCache: (issueKey: string, recordId: string): string => {
    assertValidIssueKey(issueKey);
    assertIdSegment(recordId, 'recordId');
    return checked(`prr:aicache:${issueKey}:${recordId}`);
  },
  aiCap: (utcDay: string): string => {
    if (typeof utcDay !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(utcDay)) {
      throw new DomainError('INVALID_KVS_KEY', 'Day is not a valid key segment');
    }
    return checked(`prr:aicap:${utcDay}`);
  },
  demoIndex: (): string => 'prr:demo:index',
  gateSeen: (projectKey: string): string => {
    assertValidProjectKey(projectKey);
    return checked(`prr:gate-seen:${projectKey}`);
  },
  gateMissing: (projectKey: string): string => {
    assertValidProjectKey(projectKey);
    return checked(`prr:gate-missing:${projectKey}`);
  },
  /** Secret Store key (kvs.getSecret / kvs.setSecret only). */
  hashKeySecret: (): string => 'prr:secret:hash-key',
  casePrefix: (): string => 'prr:case:',
  recordPrefix: (issueKey: string): string => {
    assertValidIssueKey(issueKey);
    return `prr:record:${issueKey}:`;
  },
  findingsPrefix: (issueKey: string): string => {
    assertValidIssueKey(issueKey);
    return `prr:findings:${issueKey}:`;
  },
  redactionsPrefix: (issueKey: string): string => {
    assertValidIssueKey(issueKey);
    return `prr:redactions:${issueKey}:`;
  },
  refusalsPrefix: (issueKey: string): string => {
    assertValidIssueKey(issueKey);
    return `prr:refusals:${issueKey}:`;
  },
  aiJobPrefix: (issueKey: string): string => {
    assertValidIssueKey(issueKey);
    return `prr:aijob:${issueKey}:`;
  },
  aiCachePrefix: (issueKey: string): string => {
    assertValidIssueKey(issueKey);
    return `prr:aicache:${issueKey}:`;
  },
  precedentPrefix: (): string => 'prr:precedent:'
});

// ---------------------------------------------------------------------------
// Value guards
// ---------------------------------------------------------------------------

export function assertValueSize(value: unknown): number {
  if (value === null || value === undefined) {
    throw new DomainError('INVALID_KVS_VALUE', 'null or undefined cannot be stored');
  }
  const serialized = JSON.stringify(value);
  if (typeof serialized !== 'string') {
    throw new DomainError('INVALID_KVS_VALUE', 'Value is not JSON-serializable');
  }
  const bytes = Buffer.byteLength(serialized, 'utf8');
  if (bytes > KVS_MAX_VALUE_BYTES) {
    throw new DomainError('KVS_VALUE_TOO_LARGE', `Value of ${bytes} bytes exceeds ${KVS_MAX_VALUE_BYTES}`, {
      actualBytes: bytes,
      maxBytes: KVS_MAX_VALUE_BYTES
    });
  }
  return bytes;
}

// ---------------------------------------------------------------------------
// Query & batch helpers
// ---------------------------------------------------------------------------

export interface KeyValue<T> {
  key: string;
  value: T;
}

/** Pages with limit(100) until nextCursor is absent. Exceeding maxPages throws (never truncates). */
export async function queryAllByPrefix<T>(prefix: string, options: { maxPages?: number } = {}): Promise<Array<KeyValue<T>>> {
  assertValidKey(prefix);
  const maxPages = options.maxPages ?? DEFAULT_MAX_PAGES;
  const out: Array<KeyValue<T>> = [];
  let cursor: string | undefined;
  let pages = 0;
  for (;;) {
    if (pages >= maxPages) {
      throw new DomainError('KVS_PAGINATION_LIMIT_EXCEEDED', `Prefix scan exceeded ${maxPages} pages`, { prefix, maxPages });
    }
    let query = kvs.query().where('key', WhereConditions.beginsWith(prefix)).limit(KVS_QUERY_PAGE_LIMIT);
    if (cursor !== undefined) query = query.cursor(cursor);
    const page = await query.getMany<T>();
    pages += 1;
    for (const r of page.results) out.push({ key: r.key, value: r.value });
    if (page.nextCursor === undefined || page.nextCursor === '') break;
    cursor = page.nextCursor;
  }
  return out;
}

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/**
 * Item codes meaning "this key does not exist". The published error table says
 * NOT_FOUND, while the live service and the SDK's own get() use KEY_NOT_FOUND;
 * both are accepted so an absent key is never mistaken for a failed operation.
 */
const ABSENT_KEY_CODES: ReadonlySet<string> = new Set(['NOT_FOUND', 'KEY_NOT_FOUND']);

function isAbsentKeyFailure(f: { error?: { code?: string } }): boolean {
  return ABSENT_KEY_CODES.has(f.error?.code ?? '');
}

function partialFailure(failedKeys: ReadonlyArray<{ key: string; error?: { code?: string } }>): DomainError {
  return new DomainError('KVS_BATCH_PARTIAL_FAILURE', `${failedKeys.length} batch operations failed`, {
    failedKeys: failedKeys.map((f) => ({ key: f.key, code: f.error?.code ?? 'UNKNOWN' }))
  });
}

/** Absent keys are omitted from the result map (reported as missing or as an absent-key failure). */
export async function batchGetAll<T>(keys: readonly string[]): Promise<Map<string, T>> {
  const unique = [...new Set(keys)];
  unique.forEach(assertValidKey);
  const out = new Map<string, T>();
  for (const part of chunk(unique, KVS_BATCH_LIMIT)) {
    if (part.length === 0) continue;
    const res = await kvs.batchGet<T>(part.map((key) => ({ key })));
    const realFailures = res.failedKeys.filter((f) => !isAbsentKeyFailure(f));
    if (realFailures.length > 0) throw partialFailure(realFailures);
    for (const s of res.successfulKeys) {
      if (s.value !== undefined && s.value !== null) out.set(s.key, s.value);
    }
  }
  return out;
}

/** Later items win for duplicate keys. Every value is size-checked before any write. */
export async function batchSetAll<T>(items: ReadonlyArray<KeyValue<T>>): Promise<void> {
  const byKey = new Map<string, { value: T; bytes: number }>();
  for (const it of items) {
    assertValidKey(it.key);
    assertValueSize(it.value);
    const bytes = Buffer.byteLength(JSON.stringify({ key: it.key, value: it.value }), 'utf8');
    byKey.set(it.key, { value: it.value, bytes });
  }
  const batches: Array<Array<KeyValue<T>>> = [];
  let current: Array<KeyValue<T>> = [];
  let currentBytes = 0;
  for (const [key, entry] of byKey.entries()) {
    if (current.length > 0 && (current.length >= KVS_BATCH_LIMIT || currentBytes + entry.bytes > KVS_BATCH_MAX_BYTES)) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push({ key, value: entry.value });
    currentBytes += entry.bytes;
  }
  if (current.length > 0) batches.push(current);

  for (const part of batches) {
    const res = await kvs.batchSet(part);
    if (res.failedKeys.length > 0) throw partialFailure(res.failedKeys);
  }
}

/** Deleting an absent key is a no-op: an absent-key failure counts as already deleted. */
export async function batchDeleteAll(keys: readonly string[]): Promise<void> {
  const unique = [...new Set(keys)];
  unique.forEach(assertValidKey);
  for (const part of chunk(unique, KVS_BATCH_LIMIT)) {
    if (part.length === 0) continue;
    const res = await kvs.batchDelete(part.map((key) => ({ key })));
    const realFailures = res.failedKeys.filter((f) => !isAbsentKeyFailure(f));
    if (realFailures.length > 0) throw partialFailure(realFailures);
  }
}

/**
 * Write-once set. The vendor error code for a FAIL_IF_EXISTS collision is not
 * documented, so on any throw the key is re-read with a strongly consistent get;
 * if it exists the domain error is raised, otherwise the original error propagates.
 */
async function setOnce(key: string, value: unknown, collisionCode: 'KVS_KEY_ALREADY_EXISTS' | 'KVS_REVISION_CONFLICT'): Promise<void> {
  assertValidKey(key);
  assertValueSize(value);
  try {
    await kvs.set(key, value, { keyPolicy: 'FAIL_IF_EXISTS' });
  } catch (err) {
    const existing = await kvs.get<unknown>(key);
    if (existing !== undefined) {
      throw new DomainError(collisionCode, 'Storage key already exists', { key });
    }
    throw err;
  }
}

async function setChecked(key: string, value: unknown): Promise<void> {
  assertValidKey(key);
  assertValueSize(value);
  await kvs.set(key, value);
}

// ---------------------------------------------------------------------------
// Installation hash key (Secret Store only)
// ---------------------------------------------------------------------------

export async function getOrCreateHashKey(): Promise<string> {
  const secretKey = prrKeys.hashKeySecret();
  const existing = await kvs.getSecret<string>(secretKey);
  if (existing !== undefined) {
    assertHashKey(existing);
    return existing;
  }
  const generated = randomBytes(32).toString('hex');
  try {
    await kvs.setSecret(secretKey, generated, { keyPolicy: 'FAIL_IF_EXISTS' });
    return generated;
  } catch (err) {
    const winner = await kvs.getSecret<string>(secretKey);
    if (winner === undefined) throw err;
    assertHashKey(winner);
    return winner;
  }
}

// ---------------------------------------------------------------------------
// Cases
// ---------------------------------------------------------------------------

/**
 * expectedRevision null creates the case (revision 1, write-once). Otherwise
 * the stored revision is read with a strongly consistent get and must match;
 * the write stores revision + 1. Plain-KVS transactions offer no conditional
 * check, so a narrow lost-update window remains between the read and the write.
 */
export async function putCase(caseRecord: PrrCase, expectedRevision: number | null): Promise<PrrCase> {
  const key = prrKeys.case(caseRecord.issueKey);
  if (expectedRevision === null) {
    const created: PrrCase = { ...caseRecord, revision: 1 };
    await setOnce(key, created, 'KVS_KEY_ALREADY_EXISTS');
    return created;
  }
  const current = await kvs.get<PrrCase>(key);
  if (current === undefined || current.revision !== expectedRevision) {
    throw new DomainError('KVS_REVISION_CONFLICT', 'Case changed since it was loaded', {
      issueKey: caseRecord.issueKey,
      expectedRevision,
      actualRevision: current?.revision ?? null
    });
  }
  const next: PrrCase = { ...caseRecord, revision: expectedRevision + 1 };
  await setChecked(key, next);
  return next;
}

export async function getCase(issueKey: string): Promise<PrrCase | null> {
  return (await kvs.get<PrrCase>(prrKeys.case(issueKey))) ?? null;
}

export async function listCases(options: { maxPages?: number } = {}): Promise<PrrCase[]> {
  return (await queryAllByPrefix<PrrCase>(prrKeys.casePrefix(), options)).map((r) => r.value);
}

// ---------------------------------------------------------------------------
// Versioned lists (findings, redactions, conflicts)
// ---------------------------------------------------------------------------

function emptyList<T>(): VersionedList<T> {
  return { revision: 0, items: [] };
}

async function getList<T>(key: string): Promise<VersionedList<T>> {
  const v = await kvs.get<VersionedList<T>>(key);
  return v ?? emptyList<T>();
}

/** expectedRevision 0 means the key must be absent; the first write stores revision 1. */
async function putList<T>(key: string, items: readonly T[], expectedRevision: number): Promise<VersionedList<T>> {
  if (!Number.isInteger(expectedRevision) || expectedRevision < 0) {
    throw new DomainError('INVALID_ARGUMENT', 'expectedRevision must be a non-negative integer');
  }
  const next: VersionedList<T> = { revision: expectedRevision + 1, items: [...items] };
  assertValueSize(next);
  const current = await kvs.get<VersionedList<T>>(key);
  const actual = current?.revision ?? 0;
  if (actual !== expectedRevision) {
    throw new DomainError('KVS_REVISION_CONFLICT', 'List changed since it was loaded', { key, expectedRevision, actualRevision: actual });
  }
  if (expectedRevision === 0) {
    await setOnce(key, next, 'KVS_REVISION_CONFLICT');
  } else {
    await setChecked(key, next);
  }
  return next;
}

export async function getFindings(issueKey: string, recordId: string): Promise<VersionedList<PiiFinding>> {
  return getList<PiiFinding>(prrKeys.findings(issueKey, recordId));
}

export async function putFindings(
  issueKey: string,
  recordId: string,
  items: readonly PiiFinding[],
  expectedRevision: number
): Promise<VersionedList<PiiFinding>> {
  return putList(prrKeys.findings(issueKey, recordId), items, expectedRevision);
}

export async function getRedactions(issueKey: string, recordId: string): Promise<VersionedList<RedactionItem>> {
  return getList<RedactionItem>(prrKeys.redactions(issueKey, recordId));
}

export async function putRedactions(
  issueKey: string,
  recordId: string,
  items: readonly RedactionItem[],
  expectedRevision: number
): Promise<VersionedList<RedactionItem>> {
  return putList(prrKeys.redactions(issueKey, recordId), items, expectedRevision);
}

export async function getConflicts(issueKey: string): Promise<VersionedList<PrecedentConflict>> {
  return getList<PrecedentConflict>(prrKeys.conflicts(issueKey));
}

export async function putConflicts(
  issueKey: string,
  items: readonly PrecedentConflict[],
  expectedRevision: number
): Promise<VersionedList<PrecedentConflict>> {
  return putList(prrKeys.conflicts(issueKey), items, expectedRevision);
}

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

export async function putRecordOnce(record: ResponsiveRecord): Promise<void> {
  await setOnce(prrKeys.record(record.issueKey, record.recordId), record, 'KVS_KEY_ALREADY_EXISTS');
}

export async function getRecord(issueKey: string, recordId: string): Promise<ResponsiveRecord | null> {
  return (await kvs.get<ResponsiveRecord>(prrKeys.record(issueKey, recordId))) ?? null;
}

export async function listRecords(issueKey: string, options: { maxPages?: number } = {}): Promise<ResponsiveRecord[]> {
  return (await queryAllByPrefix<ResponsiveRecord>(prrKeys.recordPrefix(issueKey), options)).map((r) => r.value);
}

// ---------------------------------------------------------------------------
// Receipt & atomic seal
// ---------------------------------------------------------------------------

export async function putReceiptOnce(receipt: ReleaseReceipt): Promise<void> {
  await setOnce(prrKeys.receipt(receipt.issueKey), receipt, 'KVS_KEY_ALREADY_EXISTS');
}

export async function getReceipt(issueKey: string): Promise<ReleaseReceipt | null> {
  return (await kvs.get<ReleaseReceipt>(prrKeys.receipt(issueKey))) ?? null;
}

/**
 * Writes the sealed case and its receipt in one all-or-nothing transaction,
 * after confirming (strongly consistent) that no receipt exists and the case
 * revision is unchanged.
 */
export async function commitSeal(input: {
  caseRecord: PrrCase;
  expectedCaseRevision: number;
  receipt: ReleaseReceipt;
}): Promise<PrrCase> {
  const { caseRecord, expectedCaseRevision, receipt } = input;
  if (receipt.issueKey !== caseRecord.issueKey) {
    throw new DomainError('INVALID_ARGUMENT', 'Receipt issue key does not match the case');
  }
  const caseKey = prrKeys.case(caseRecord.issueKey);
  const receiptKey = prrKeys.receipt(receipt.issueKey);
  const sealedCase: PrrCase = { ...caseRecord, revision: expectedCaseRevision + 1 };
  assertValueSize(sealedCase);
  assertValueSize(receipt);

  if ((await kvs.get<ReleaseReceipt>(receiptKey)) !== undefined) {
    throw new DomainError('KVS_KEY_ALREADY_EXISTS', 'A receipt is already sealed for this case', { key: receiptKey });
  }
  const current = await kvs.get<PrrCase>(caseKey);
  if (current === undefined || current.revision !== expectedCaseRevision) {
    throw new DomainError('KVS_REVISION_CONFLICT', 'Case changed since it was loaded', {
      issueKey: caseRecord.issueKey,
      expectedRevision: expectedCaseRevision,
      actualRevision: current?.revision ?? null
    });
  }
  await kvs.transact().set(caseKey, sealedCase).set(receiptKey, receipt).execute();
  return sealedCase;
}

// ---------------------------------------------------------------------------
// Closure gate attachment markers (per project; reset and untrack leave them alone)
// ---------------------------------------------------------------------------

/** A validator run refreshes the seen marker at most once per this window. */
export const GATE_SEEN_THROTTLE_MS = 24 * 60 * 60 * 1000;

export interface GateMarkers {
  seen: GateSeenMarker | null;
  missing: GateMissingMarker | null;
}

export async function getGateMarkers(projectKey: string): Promise<GateMarkers> {
  const [seen, missing] = await Promise.all([
    kvs.get<GateSeenMarker>(prrKeys.gateSeen(projectKey)),
    kvs.get<GateMissingMarker>(prrKeys.gateMissing(projectKey))
  ]);
  return { seen: seen ?? null, missing: missing ?? null };
}

/** MISSING wins: a seen marker older than a detected bypass no longer proves the gate is attached. */
export function gateAttachmentOf(markers: GateMarkers): GateAttachment {
  if (markers.missing !== null) return 'MISSING';
  return markers.seen !== null ? 'SEEN' : 'NOT_SEEN';
}

export async function getGateAttachment(projectKey: string): Promise<GateAttachment> {
  return gateAttachmentOf(await getGateMarkers(projectKey));
}

/**
 * Records that the gate ran (or was attached) in a project and clears any
 * missing marker. Unless forced, a seen marker younger than the throttle window
 * is kept as is, so the validator writes at most once a day per project.
 * Returns whether anything was written.
 */
export async function recordGateSeen(
  projectKey: string,
  nowIso: string,
  options: { transitionId?: string; attachedByApp?: boolean; force?: boolean } = {}
): Promise<boolean> {
  const markers = await getGateMarkers(projectKey);
  const lastSeenMs = markers.seen === null ? Number.NaN : Date.parse(markers.seen.lastSeenAt);
  const fresh = Number.isFinite(lastSeenMs) && Date.parse(nowIso) - lastSeenMs < GATE_SEEN_THROTTLE_MS && Date.parse(nowIso) >= lastSeenMs;
  if (options.force !== true && fresh && markers.missing === null) return false;
  const marker: GateSeenMarker = { lastSeenAt: nowIso };
  if (options.transitionId !== undefined) marker.transitionId = options.transitionId;
  const attachedByApp = options.attachedByApp ?? markers.seen?.attachedByApp;
  if (attachedByApp === true) marker.attachedByApp = true;
  await kvs.set(prrKeys.gateSeen(projectKey), marker);
  if (markers.missing !== null) await kvs.delete(prrKeys.gateMissing(projectKey));
  return true;
}

export async function recordGateMissing(projectKey: string, marker: GateMissingMarker): Promise<void> {
  await kvs.set(prrKeys.gateMissing(projectKey), marker);
}

/** After the app removes its validator, the project is back to having no evidence of the gate. */
export async function clearGateSeen(projectKey: string): Promise<void> {
  await kvs.delete(prrKeys.gateSeen(projectKey));
}

// ---------------------------------------------------------------------------
// Refused agent proposals (counts by error code only; reset and untrack delete them)
// ---------------------------------------------------------------------------

function countOf(v: unknown): number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : 0;
}

function countsByCode(source: Partial<Record<RefusalCode, number>> | undefined): Partial<Record<RefusalCode, number>> {
  const out: Partial<Record<RefusalCode, number>> = {};
  for (const c of REFUSAL_CODES) {
    const n = countOf(source?.[c]);
    if (n > 0) out[c] = n;
  }
  return out;
}

/**
 * Adds one refusal to a record's counter. Agent refusals go to `total`/`byCode`; in-app AI
 * review drops go to `aiDropped`, so neither path changes the other's count. A plain read then
 * write: two refusals landing at the same moment can lose one increment, which is acceptable
 * for a visible count that is never used as evidence or as a gate.
 */
export async function recordRefusal(
  issueKey: string,
  recordId: string,
  code: RefusalCode,
  source: ProposalSource = 'ROVO_AGENT'
): Promise<RefusalCounter> {
  const key = prrKeys.refusals(issueKey, recordId);
  const current = await kvs.get<RefusalCounter>(key);
  const byCode = countsByCode(current?.byCode);
  const aiDropped = countsByCode(current?.aiDropped);
  let total = countOf(current?.total);
  if (source === 'AI_REVIEW') {
    aiDropped[code] = (aiDropped[code] ?? 0) + 1;
  } else {
    byCode[code] = (byCode[code] ?? 0) + 1;
    total += 1;
  }
  const next: RefusalCounter = { total, byCode };
  if (Object.keys(aiDropped).length > 0) next.aiDropped = aiDropped;
  await kvs.set(key, next);
  return next;
}

/** Quote not exact (including an empty quote) vs. wrong paragraph or exemption code, per source. */
export function summarizeRefusals(counter: RefusalCounter | null | undefined): RecordRefusals {
  const by = counter?.byCode ?? {};
  const ai = counter?.aiDropped ?? {};
  const out: RecordRefusals = {
    quote: countOf(by.NON_VERBATIM_QUOTE) + countOf(by.EMPTY_QUOTE),
    other: countOf(by.INVALID_EXEMPTION_CODE) + countOf(by.PARAGRAPH_NOT_FOUND)
  };
  const aiQuote = countOf(ai.NON_VERBATIM_QUOTE) + countOf(ai.EMPTY_QUOTE);
  const aiOther = countOf(ai.INVALID_EXEMPTION_CODE) + countOf(ai.PARAGRAPH_NOT_FOUND);
  if (aiQuote > 0) out.aiQuote = aiQuote;
  if (aiOther > 0) out.aiOther = aiOther;
  return out;
}

/** Non-zero refusal summaries keyed by record ID (strongly consistent batch read). */
export async function getRefusalSummaries(issueKey: string, recordIds: readonly string[]): Promise<Record<string, RecordRefusals>> {
  const out: Record<string, RecordRefusals> = {};
  if (recordIds.length === 0) return out;
  const counters = await batchGetAll<RefusalCounter>(recordIds.map((id) => prrKeys.refusals(issueKey, id)));
  for (const id of recordIds) {
    const summary = summarizeRefusals(counters.get(prrKeys.refusals(issueKey, id)));
    if (summary.quote > 0 || summary.other > 0 || summary.aiQuote !== undefined || summary.aiOther !== undefined) out[id] = summary;
  }
  return out;
}

// ---------------------------------------------------------------------------
// In-app AI review: jobs, rerun cache and the daily call cap (no record text)
// ---------------------------------------------------------------------------

/** Random id for a new AI review job (`aij-` plus 16 hex characters). */
export function newAiJobId(): string {
  return `aij-${randomBytes(8).toString('hex')}`;
}

export async function getAiJob(issueKey: string, jobId: string): Promise<AiReviewJob | null> {
  return (await kvs.get<AiReviewJob>(prrKeys.aiJob(issueKey, jobId))) ?? null;
}

export async function putAiJob(job: AiReviewJob): Promise<void> {
  await setChecked(prrKeys.aiJob(job.issueKey, job.jobId), job);
}

export async function listAiJobs(issueKey: string): Promise<AiReviewJob[]> {
  const entries = await queryAllByPrefix<AiReviewJob>(prrKeys.aiJobPrefix(issueKey));
  return entries.map((e) => e.value).filter((j) => j !== null && typeof j === 'object');
}

export async function deleteAiJobs(issueKey: string, jobIds: readonly string[]): Promise<void> {
  await batchDeleteAll(jobIds.map((id) => prrKeys.aiJob(issueKey, id)));
}

export async function getAiCache(issueKey: string, recordId: string): Promise<AiReviewCache | null> {
  return (await kvs.get<AiReviewCache>(prrKeys.aiCache(issueKey, recordId))) ?? null;
}

export async function putAiCache(issueKey: string, recordId: string, cache: AiReviewCache): Promise<void> {
  await setChecked(prrKeys.aiCache(issueKey, recordId), cache);
}

export async function getAiCapCalls(utcDay: string): Promise<number> {
  const current = await kvs.get<AiDailyCap>(prrKeys.aiCap(utcDay));
  return countOf(current?.calls);
}

/**
 * Takes one model call from today's allowance. Returns false (and writes nothing) when the cap
 * is already reached. Best effort like the refusal counter: a plain read then write.
 */
export async function takeAiCapCall(utcDay: string, cap: number): Promise<boolean> {
  const calls = await getAiCapCalls(utcDay);
  if (calls >= cap) return false;
  await kvs.set(prrKeys.aiCap(utcDay), { calls: calls + 1 } satisfies AiDailyCap);
  return true;
}

// ---------------------------------------------------------------------------
// Delivery metadata & closure (outside the sealed payload)
// ---------------------------------------------------------------------------

export const DELIVERY_CLAIM_TTL_MS = 60_000;

function requireReceipt(receipt: ReleaseReceipt | undefined): ReleaseReceipt {
  if (receipt === undefined) {
    throw new DomainError('INVALID_ARGUMENT', 'No sealed receipt exists for this case');
  }
  return receipt;
}

/**
 * First writer wins: a delivery already on the receipt is returned unchanged.
 * Only delivery fields change; sha256, canonicalJson, payload and sealedAt are
 * copied byte for byte. Any outstanding delivery claim is cleared.
 */
export async function recordReceiptDelivery(issueKey: string, delivery: ReleaseDelivery): Promise<ReleaseDelivery> {
  const key = prrKeys.receipt(issueKey);
  const receipt = requireReceipt(await kvs.get<ReleaseReceipt>(key));
  if (receipt.delivery !== undefined) return receipt.delivery;
  const next: ReleaseReceipt = { ...receipt, delivery };
  delete next.deliveryClaim;
  await setChecked(key, next);
  return delivery;
}

export type DeliveryClaimResult =
  | { claimed: true; token: string }
  | { claimed: false; reason: 'ALREADY_DELIVERED'; delivery: ReleaseDelivery }
  | { claimed: false; reason: 'IN_PROGRESS' };

/**
 * Marks the receipt as being delivered by this caller. Refused when a delivery is
 * recorded or another claim is younger than the TTL. After writing, the claim is
 * re-read and kept only if it is still this caller's, so of two callers racing
 * through the read at once only the last writer proceeds. Plain KVS has no
 * conditional write, so a narrow window between read and write remains.
 */
export async function claimReceiptDelivery(issueKey: string, accountId: string, nowIso: string): Promise<DeliveryClaimResult> {
  const key = prrKeys.receipt(issueKey);
  const receipt = requireReceipt(await kvs.get<ReleaseReceipt>(key));
  if (receipt.delivery !== undefined) return { claimed: false, reason: 'ALREADY_DELIVERED', delivery: receipt.delivery };
  const claim = receipt.deliveryClaim;
  if (claim !== undefined) {
    const age = Date.parse(nowIso) - Date.parse(claim.at);
    // Absolute age: a claim stamped slightly ahead by another instance's clock is still fresh.
    if (Number.isFinite(age) && Math.abs(age) < DELIVERY_CLAIM_TTL_MS) return { claimed: false, reason: 'IN_PROGRESS' };
  }
  const token = randomBytes(12).toString('hex');
  await setChecked(key, { ...receipt, deliveryClaim: { by: accountId, at: nowIso, token } });
  const after = requireReceipt(await kvs.get<ReleaseReceipt>(key));
  if (after.delivery !== undefined) return { claimed: false, reason: 'ALREADY_DELIVERED', delivery: after.delivery };
  if (after.deliveryClaim?.token !== token) return { claimed: false, reason: 'IN_PROGRESS' };
  return { claimed: true, token };
}

/** Drops this caller's claim after a failed delivery so an immediate retry is possible. */
export async function releaseReceiptDeliveryClaim(issueKey: string, token: string): Promise<void> {
  const key = prrKeys.receipt(issueKey);
  const receipt = await kvs.get<ReleaseReceipt>(key);
  if (receipt === undefined || receipt.deliveryClaim?.token !== token) return;
  const next: ReleaseReceipt = { ...receipt };
  delete next.deliveryClaim;
  await setChecked(key, next);
}

/** RELEASED → CLOSED under the case revision claim. Sealed data is copied unchanged. */
export async function markCaseClosed(issueKey: string, expectedRevision: number, closedAt: string): Promise<PrrCase> {
  const current = await kvs.get<PrrCase>(prrKeys.case(issueKey));
  if (current === undefined) throw new DomainError('INVALID_ARGUMENT', 'No case exists for this issue');
  if (current.status !== 'RELEASED') {
    throw new DomainError('INVALID_CASE_TRANSITION', `Case cannot move from ${current.status} to CLOSED`, { from: current.status, to: 'CLOSED' });
  }
  return putCase({ ...current, status: 'CLOSED', closedAt }, expectedRevision);
}

// ---------------------------------------------------------------------------
// Precedents
// ---------------------------------------------------------------------------

function mergeEntries(existing: readonly PrecedentEntry[], incoming: readonly PrecedentEntry[]): PrecedentEntry[] {
  const byId = new Map<string, PrecedentEntry>();
  for (const e of existing) byId.set(e.id, e);
  for (const e of incoming) if (!byId.has(e.id)) byId.set(e.id, e);
  return [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export async function getPrecedentsByFingerprints(fingerprints: readonly string[]): Promise<PrecedentEntry[]> {
  const found = await batchGetAll<PrecedentEntry[]>(fingerprints.map((fp) => prrKeys.precedent(fp)));
  return [...found.values()].flat();
}

/** Groups by fingerprint and merges with stored entries, deduplicating by id (idempotent). */
export async function appendPrecedents(entries: readonly PrecedentEntry[]): Promise<void> {
  const grouped = new Map<string, PrecedentEntry[]>();
  for (const e of entries) {
    const key = prrKeys.precedent(e.fingerprint);
    const list = grouped.get(key);
    if (list === undefined) grouped.set(key, [e]);
    else list.push(e);
  }
  if (grouped.size === 0) return;
  const existing = await batchGetAll<PrecedentEntry[]>([...grouped.keys()]);
  const writes: Array<KeyValue<PrecedentEntry[]>> = [];
  for (const [key, incoming] of grouped) {
    writes.push({ key, value: mergeEntries(existing.get(key) ?? [], incoming) });
  }
  await batchSetAll(writes);
}

export async function listAllPrecedents(options: { maxPages?: number } = {}): Promise<PrecedentEntry[]> {
  return (await queryAllByPrefix<PrecedentEntry[]>(prrKeys.precedentPrefix(), options)).flatMap((r) => r.value);
}

/** Rewrites each fingerprint list without this case's entries; emptied keys are deleted, never stored empty. */
export async function removePrecedentsForCase(
  caseKey: string,
  options: { maxPages?: number } = {}
): Promise<{ rewrittenKeys: number; deletedKeys: number; removedEntries: number }> {
  const all = await queryAllByPrefix<PrecedentEntry[]>(prrKeys.precedentPrefix(), options);
  const rewrites: Array<KeyValue<PrecedentEntry[]>> = [];
  const deletes: string[] = [];
  let removedEntries = 0;
  for (const { key, value } of all) {
    const kept = value.filter((e) => e.caseKey !== caseKey);
    if (kept.length === value.length) continue;
    removedEntries += value.length - kept.length;
    if (kept.length === 0) deletes.push(key);
    else rewrites.push({ key, value: kept });
  }
  await batchSetAll(rewrites);
  await batchDeleteAll(deletes);
  return { rewrittenKeys: rewrites.length, deletedKeys: deletes.length, removedEntries };
}

// ---------------------------------------------------------------------------
// Demo index
// ---------------------------------------------------------------------------

export async function getDemoIndex(): Promise<DemoIndex | null> {
  return (await kvs.get<DemoIndex>(prrKeys.demoIndex())) ?? null;
}

export async function putDemoIndex(index: DemoIndex): Promise<void> {
  await setChecked(prrKeys.demoIndex(), index);
}

export async function deleteDemoIndex(): Promise<void> {
  await kvs.delete(prrKeys.demoIndex());
}

// ---------------------------------------------------------------------------
// Aggregates
// ---------------------------------------------------------------------------

export interface BundleRevisions {
  case: number;
  findings: Record<string, number>;
  redactions: Record<string, number>;
  conflicts: number;
}

function compareRecordsByIngestionOrder(a: ResponsiveRecord, b: ResponsiveRecord): number {
  if (a.importedAt !== b.importedAt) {
    return a.importedAt < b.importedAt ? -1 : 1;
  }
  // Parts of one file are saved together with the same time: keep them in part order.
  if (a.part !== undefined && b.part !== undefined && a.sourceRef === b.sourceRef) return a.part.index - b.part.index;
  return a.recordId < b.recordId ? -1 : a.recordId > b.recordId ? 1 : 0;
}

/**
 * Loads the full case aggregate plus the revisions callers must pass back as
 * expectedRevision. Records come from the prefix scan, supplemented by a
 * strongly consistent batch read of any record summarized on the case but not
 * yet visible to the eventually consistent query.
 */
export async function loadCaseBundle(issueKey: string): Promise<{ bundle: CaseBundle; revisions: BundleRevisions } | null> {
  const caseRecord = await kvs.get<PrrCase>(prrKeys.case(issueKey));
  if (caseRecord === undefined) return null;
  const [rawReceipt, listedRecords] = await Promise.all([
    kvs.get<ReleaseReceipt>(prrKeys.receipt(issueKey)),
    listRecords(issueKey)
  ]);
  const receipt = rawReceipt ?? null;

  const records = new Map<string, ResponsiveRecord>();
  for (const r of listedRecords) records.set(r.recordId, r);
  const missing = caseRecord.records.map((s) => s.recordId).filter((id) => !records.has(id));
  if (missing.length > 0) {
    const fetched = await batchGetAll<ResponsiveRecord>(missing.map((id) => prrKeys.record(issueKey, id)));
    for (const r of fetched.values()) records.set(r.recordId, r);
  }
  const sortedRecords = [...records.values()].sort(compareRecordsByIngestionOrder);
  const recordIds = sortedRecords.map((r) => r.recordId);

  const [findingLists, redactionLists, conflicts] = await Promise.all([
    batchGetAll<VersionedList<PiiFinding>>(recordIds.map((id) => prrKeys.findings(issueKey, id))),
    batchGetAll<VersionedList<RedactionItem>>(recordIds.map((id) => prrKeys.redactions(issueKey, id))),
    getConflicts(issueKey)
  ]);

  const findings: PiiFinding[] = [];
  const redactions: RedactionItem[] = [];
  const revisions: BundleRevisions = { case: caseRecord.revision, findings: {}, redactions: {}, conflicts: conflicts.revision };
  for (const id of recordIds) {
    const f = findingLists.get(prrKeys.findings(issueKey, id)) ?? emptyList<PiiFinding>();
    const r = redactionLists.get(prrKeys.redactions(issueKey, id)) ?? emptyList<RedactionItem>();
    findings.push(...f.items);
    redactions.push(...r.items);
    revisions.findings[id] = f.revision;
    revisions.redactions[id] = r.revision;
  }

  return {
    bundle: { case: caseRecord, records: sortedRecords, findings, redactions, conflicts: conflicts.items, receipt },
    revisions
  };
}

/**
 * Deletes every record/findings/redactions/refusals/AI job/AI cache key for the case, then the conflict
 * ledger, the receipt, and finally the case. Precedent removal is a separate call.
 */
export async function deleteCaseCascade(issueKey: string, options: { maxPages?: number } = {}): Promise<{ deletedKeys: number }> {
  const [caseRecord, recordEntries, findingEntries, redactionEntries, refusalEntries, aiJobEntries, aiCacheEntries] = await Promise.all([
    kvs.get<PrrCase>(prrKeys.case(issueKey)),
    queryAllByPrefix<unknown>(prrKeys.recordPrefix(issueKey), options),
    queryAllByPrefix<unknown>(prrKeys.findingsPrefix(issueKey), options),
    queryAllByPrefix<unknown>(prrKeys.redactionsPrefix(issueKey), options),
    queryAllByPrefix<unknown>(prrKeys.refusalsPrefix(issueKey), options),
    queryAllByPrefix<unknown>(prrKeys.aiJobPrefix(issueKey), options),
    queryAllByPrefix<unknown>(prrKeys.aiCachePrefix(issueKey), options)
  ]);
  const keys = new Set<string>();
  for (const group of [recordEntries, findingEntries, redactionEntries, refusalEntries, aiJobEntries, aiCacheEntries]) {
    for (const r of group) keys.add(r.key);
  }
  for (const s of caseRecord?.records ?? []) {
    keys.add(prrKeys.record(issueKey, s.recordId));
    keys.add(prrKeys.findings(issueKey, s.recordId));
    keys.add(prrKeys.redactions(issueKey, s.recordId));
    keys.add(prrKeys.refusals(issueKey, s.recordId));
    keys.add(prrKeys.aiCache(issueKey, s.recordId));
  }
  await batchDeleteAll([...keys]);
  await Promise.all([kvs.delete(prrKeys.conflicts(issueKey)), kvs.delete(prrKeys.receipt(issueKey))]);
  await kvs.delete(prrKeys.case(issueKey));
  return { deletedKeys: keys.size + 3 };
}
