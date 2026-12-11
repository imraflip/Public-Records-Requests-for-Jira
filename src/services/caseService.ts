/**
 * Case lifecycle orchestration. Every operation is stateless: it authorizes the
 * caller against Jira, loads authoritative state from storage, computes the next
 * state with pure domain functions, and writes it back under a case-revision claim.
 */
import type {
  CaseBundle,
  CaseStatus,
  ClockSnapshot,
  ClosureGateEvaluation,
  ExemptionCode,
  GateAttachment,
  GateId,
  HoldInterval,
  PiiFinding,
  PrecedentConflict,
  PrrCase,
  RecordRefusals,
  RedactionItem,
  ReleaseDelivery,
  ResponsiveRecord,
  StatutoryExtension
} from '../domain/types';
import { DomainError, assertCaseTransition, isSealedStatus } from '../domain/types';
import { assertValidTimeZone, compareIsoDates, computeClockSnapshot, isoDateInTimeZone, parseIsoDate } from '../domain/clockEngine';
import { evaluateClosureGates } from '../domain/closureGate';
import {
  MIN_RATIONALE_LENGTH,
  assertNoQuoteLeak,
  isValidExemptionCode,
  validateAcknowledgmentNote,
  validateUpheldJustification
} from '../domain/exemptions';
import { sha256Hex } from '../domain/normalizer';
import { acknowledgeConflict as acknowledgeConflictEntry, detectConflicts, mergeConflictLedger } from '../domain/precedentEngine';
import { reconcileCoveredSpan, reopenUncoveredSpan, verifyVerbatimQuote } from '../domain/redactionEngine';
import {
  type BundleRevisions,
  deleteCaseCascade,
  getCase,
  getDemoIndex,
  getGateAttachment,
  getRefusalSummaries,
  getOrCreateHashKey,
  listAllPrecedents,
  listCases,
  loadCaseBundle,
  markCaseClosed,
  putCase,
  putConflicts,
  putFindings,
  putRedactions,
  recordGateMissing
} from '../storage/kvsRepository';
import {
  IntegrationError,
  createIssue,
  executeTransition,
  getIssueBasics,
  getIssueStatusCategory,
  getMyPermissions,
  getMyProfile,
  getMyTimeZone,
  getUserDisplayNames,
  listTransitions,
  type IssueTransition
} from '../integrations/jiraClient';
import { detectConfluenceAvailability, type ConfluenceAvailability } from '../integrations/confluenceClient';

// ---------------------------------------------------------------------------
// Actor, envelope & errors
// ---------------------------------------------------------------------------

export interface ActorContext {
  accountId: string;
  nowIso: string;
  projectKey: string | null;
}

export type ResolverResult<T> =
  | { ok: true; data: T }
  | { ok: false; errorCode: string; message: string; details?: Record<string, unknown> };

export type ResolverFailure = Extract<ResolverResult<never>, { ok: false }>;

export type ServiceErrorCode =
  | 'UNAUTHENTICATED'
  | 'INVALID_PAYLOAD'
  | 'INSUFFICIENT_PERMISSION'
  | 'ISSUE_NOT_ACCESSIBLE'
  | 'CASE_NOT_FOUND'
  | 'CASE_ALREADY_EXISTS'
  | 'CASE_SEALED'
  | 'CASE_LOCKED_FOR_RELEASE'
  | 'INVALID_STATUS_TRANSITION'
  | 'GATES_NOT_SATISFIED'
  | 'RECORD_NOT_FOUND'
  | 'PARAGRAPH_NOT_FOUND'
  | 'FINDING_NOT_FOUND'
  | 'FINDING_ALREADY_RESOLVED'
  | 'REDACTION_NOT_FOUND'
  | 'DUPLICATE_REDACTION'
  | 'CONFLICT_NOT_FOUND'
  | 'HOLD_ALREADY_OPEN'
  | 'NO_OPEN_HOLD'
  | 'RECORDS_ALREADY_INGESTED'
  | 'NON_VERBATIM_QUOTE'
  | 'EMPTY_QUOTE'
  | 'OFFSET_MISMATCH'
  | 'SOURCE_TOO_LARGE'
  | 'UNSUPPORTED_FILE_TYPE'
  | 'UNREADABLE_FILE'
  | 'ATTACHMENT_NOT_FOUND'
  | 'CASE_NOT_READY_FOR_RELEASE'
  | 'REDACTED_OUTPUT_LEAK'
  | 'CASE_NOT_SEALED'
  | 'PACKET_TOO_LARGE'
  | 'RECEIPT_INTEGRITY_FAILED'
  | 'WORKFLOW_CHANGED'
  | 'GATE_ATTACH_REFUSED'
  | 'AI_DAILY_CAP_REACHED'
  | 'AI_UNAVAILABLE'
  | 'AI_JOB_NOT_FOUND';

export class ServiceError extends Error {
  readonly code: ServiceErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: ServiceErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ServiceError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export const RELOAD_MESSAGE = 'This case changed since you loaded it. Reload the case and try again.';
const INTERNAL_MESSAGE = 'Something went wrong while processing the request. Try again.';

function failure(errorCode: string, message: string, details?: Record<string, unknown>): ResolverFailure {
  return details === undefined ? { ok: false, errorCode, message } : { ok: false, errorCode, message, details };
}

/** Maps any thrown value to the resolver failure envelope. Unknown errors never expose messages or stacks. */
export function toFailure(err: unknown): ResolverFailure {
  if (err instanceof ServiceError || err instanceof IntegrationError) {
    return failure(err.code, err.message, err.details);
  }
  if (err instanceof DomainError) {
    if (err.code === 'KVS_REVISION_CONFLICT') return failure(err.code, RELOAD_MESSAGE, err.details);
    return failure(err.code, err.message, err.details);
  }
  console.error('PRR resolver failure', err instanceof Error ? err.name : typeof err);
  return failure('INTERNAL_ERROR', INTERNAL_MESSAGE);
}

// ---------------------------------------------------------------------------
// Payload validation
// ---------------------------------------------------------------------------

export type Payload = Record<string, unknown>;

export const MAX_TITLE_LENGTH = 255;
export const MAX_TEXT_LENGTH = 2_000;
const ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9_]+-\d+$/;
const PROJECT_KEY_PATTERN = /^[A-Z][A-Z0-9_]+$/;
const ID_PATTERN = /^[a-z0-9-]{1,128}$/;
const PARAGRAPH_ID_PATTERN = /^P-\d{2,6}$/;
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const TRANSITION_ID_PATTERN = /^\d{1,10}$/;
const MAX_QUOTE_LENGTH = 10_000;
const MAX_CUSTOM_HOLIDAYS = 366;

export function invalidPayload(field: string, reason: string): ServiceError {
  return new ServiceError('INVALID_PAYLOAD', `Invalid ${field}: ${reason}.`, { field });
}

export function payloadObject(p: unknown): Payload {
  if (typeof p !== 'object' || p === null || Array.isArray(p)) throw invalidPayload('payload', 'expected an object');
  return p as Payload;
}

/** Trimmed string with length bounds; undefined only when optional and absent (or blank when allowBlank is false and optional). */
export function stringField(p: Payload, field: string, opts: { max: number; min?: number; optional: true }): string | undefined;
export function stringField(p: Payload, field: string, opts: { max: number; min?: number; optional?: false }): string;
export function stringField(p: Payload, field: string, opts: { max: number; min?: number; optional?: boolean }): string | undefined {
  const v = p[field];
  if (v === undefined || v === null) {
    if (opts.optional === true) return undefined;
    throw invalidPayload(field, 'required');
  }
  if (typeof v !== 'string') throw invalidPayload(field, 'expected a string');
  const t = v.trim();
  if (opts.optional === true && t.length === 0) return undefined;
  if (t.length < (opts.min ?? 1)) throw invalidPayload(field, 'too short');
  if (t.length > opts.max) throw invalidPayload(field, `must be at most ${opts.max} characters`);
  return t;
}

export function patternField(p: Payload, field: string, pattern: RegExp): string {
  const v = p[field];
  if (typeof v !== 'string' || !pattern.test(v)) throw invalidPayload(field, 'malformed');
  return v;
}

export function issueKeyField(p: Payload, field = 'issueKey'): string {
  return patternField(p, field, ISSUE_KEY_PATTERN);
}

export function idField(p: Payload, field: string): string {
  return patternField(p, field, ID_PATTERN);
}

export function revisionField(p: Payload): number {
  const v = p.expectedCaseRevision;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) throw invalidPayload('expectedCaseRevision', 'expected a positive integer');
  return v;
}

function intField(p: Payload, field: string, min: number, max: number): number | undefined {
  const v = p[field];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    throw invalidPayload(field, `expected an integer in ${min}..${max}`);
  }
  return v;
}

function enumField<T extends string>(p: Payload, field: string, values: readonly T[]): T {
  const v = p[field];
  if (typeof v !== 'string' || !(values as readonly string[]).includes(v)) throw invalidPayload(field, `expected one of ${values.join(', ')}`);
  return v as T;
}

function isoDateValue(v: unknown, field: string): string {
  if (typeof v !== 'string' || !ISO_DATE_PATTERN.test(v)) throw invalidPayload(field, 'expected YYYY-MM-DD');
  try {
    parseIsoDate(v);
  } catch {
    throw invalidPayload(field, 'not a calendar date');
  }
  return v;
}

function isoDateField(p: Payload, field: string): string | undefined {
  const v = p[field];
  return v === undefined || v === null ? undefined : isoDateValue(v, field);
}

function exemptionField(p: Payload, field: string): ExemptionCode | undefined {
  const v = p[field];
  if (v === undefined || v === null) return undefined;
  if (!isValidExemptionCode(v)) throw invalidPayload(field, 'unknown exemption code');
  return v;
}

export function requireProjectKey(actor: ActorContext): string {
  if (actor.projectKey === null || !PROJECT_KEY_PATTERN.test(actor.projectKey)) {
    throw invalidPayload('projectKey', 'this action needs a Jira project context');
  }
  return actor.projectKey;
}

// ---------------------------------------------------------------------------
// Authorization
// ---------------------------------------------------------------------------

export const PERMISSION_BROWSE = 'BROWSE_PROJECTS';
export const PERMISSION_EDIT = 'EDIT_ISSUES';
export const PERMISSION_CREATE = 'CREATE_ISSUES';
/** Global Jira administrator permission: only it may attach or remove the closure gate. */
export const PERMISSION_ADMINISTER = 'ADMINISTER';

function denied(): ServiceError {
  return new ServiceError('INSUFFICIENT_PERMISSION', 'You do not have the Jira permissions this action needs.');
}

/** SUMMARY: browse only (no record text). SENSITIVE: browse + edit (record text and every mutation). */
export async function authorizeIssue(issueKey: string, tier: 'SUMMARY' | 'SENSITIVE'): Promise<void> {
  const keys = tier === 'SUMMARY' ? [PERMISSION_BROWSE] : [PERMISSION_BROWSE, PERMISSION_EDIT];
  const perms = await getMyPermissions({ issueKey }, keys);
  if (!keys.every((k) => perms[k] === true)) throw denied();
}

export async function authorizeProject(projectKey: string, keys: readonly string[]): Promise<void> {
  const perms = await getMyPermissions({ projectKey }, keys);
  if (!keys.every((k) => perms[k] === true)) throw denied();
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

export interface ReceiptView {
  sha256: string;
  sealedAt: string;
  deliveryChannel?: 'CONFLUENCE_PAGE' | 'JIRA_COMMENT_FALLBACK';
  deliveryRef?: string;
  /** Present once the release package has been delivered. */
  delivery?: ReleaseDelivery;
}

/** The recorded delivery, or one mapped from the legacy channel/ref fields of older receipts. */
export function receiptDelivery(receipt: NonNullable<CaseBundle['receipt']>): ReleaseDelivery | null {
  if (receipt.delivery !== undefined) return receipt.delivery;
  if (receipt.deliveryChannel !== undefined && receipt.deliveryRef !== undefined) {
    return {
      channel: receipt.deliveryChannel,
      ref: receipt.deliveryRef,
      url: null,
      deliveredAt: receipt.sealedAt,
      deliveredBy: receipt.payload.officerAccountId,
      fallbackReason: null
    };
  }
  return null;
}

export interface CaseView {
  case: PrrCase;
  records: ResponsiveRecord[];
  findings: PiiFinding[];
  redactions: RedactionItem[];
  conflicts: PrecedentConflict[];
  clock: ClockSnapshot;
  gates: ClosureGateEvaluation;
  receipt: ReceiptView | null;
  /** Whether the closure gate is known to run in this case's project. */
  gateAttachment?: GateAttachment;
  /** Refused agent proposals per record, non-zero only (editor bundle only, never in summaries). */
  refusals?: Record<string, RecordRefusals>;
}

export type CaseBundleView = CaseView & { revision: number };

export interface CaseSummaryView {
  tracked: true;
  issueKey: string;
  requestTitle: string;
  status: CaseStatus;
  clock: ClockSnapshot;
  counts: { piiUnresolved: number; pendingProposals: number; activeConflicts: number; records: number };
  gates: ClosureGateEvaluation;
  sealed: boolean;
  isDemo: boolean;
  /** Whether the caller may edit this issue (drives edit-only controls in compact views). */
  canEdit: boolean;
  /** Whether the closure gate is known to run in this case's project. */
  gateAttachment?: GateAttachment;
  /** Whether the caller is a Jira administrator (may attach or remove the closure gate). */
  canManageGate?: boolean;
}

export function todayFor(c: Pick<PrrCase, 'timeZone'>, nowIso: string): string {
  return isoDateInTimeZone(nowIso, c.timeZone);
}

export function computeCaseClock(c: PrrCase, nowIso: string): ClockSnapshot {
  const today = todayFor(c, nowIso);
  const asOfDate = isSealedStatus(c.status) ? (c.finalizedOn ?? today) : today;
  return computeClockSnapshot({
    receivedOn: c.receivedOn,
    baseBusinessDays: c.baseBusinessDays,
    useFederalHolidays: c.useFederalHolidays,
    customHolidays: c.customHolidays,
    holds: c.holds,
    extensions: c.extensions,
    asOfDate,
    caseStatus: c.status
  });
}

export function buildCaseView(bundle: CaseBundle, hashKey: string, nowIso: string): CaseBundleView {
  const receipt = bundle.receipt;
  let receiptView: ReceiptView | null = null;
  if (receipt !== null) {
    receiptView = { sha256: receipt.sha256, sealedAt: receipt.sealedAt };
    const delivered = receiptDelivery(receipt);
    if (delivered !== null) receiptView.delivery = delivered;
    if (receipt.deliveryChannel !== undefined) receiptView.deliveryChannel = receipt.deliveryChannel;
    if (receipt.deliveryRef !== undefined) receiptView.deliveryRef = receipt.deliveryRef;
  }
  return {
    case: bundle.case,
    records: bundle.records,
    findings: bundle.findings,
    redactions: bundle.redactions,
    conflicts: bundle.conflicts,
    clock: computeCaseClock(bundle.case, nowIso),
    gates: evaluateClosureGates(bundle, hashKey),
    receipt: receiptView,
    revision: bundle.case.revision
  };
}

export function buildSummaryView(bundle: CaseBundle, hashKey: string, nowIso: string, canEdit = false): CaseSummaryView {
  return {
    tracked: true,
    issueKey: bundle.case.issueKey,
    requestTitle: bundle.case.requestTitle,
    status: bundle.case.status,
    clock: computeCaseClock(bundle.case, nowIso),
    counts: {
      piiUnresolved: bundle.findings.filter((f) => f.status === 'DETECTED').length,
      pendingProposals: bundle.redactions.filter((r) => r.humanDecision === 'PENDING').length,
      activeConflicts: bundle.conflicts.filter((c) => c.status === 'ACTIVE').length,
      records: bundle.records.length
    },
    gates: evaluateClosureGates(bundle, hashKey),
    sealed: isSealedStatus(bundle.case.status),
    isDemo: bundle.case.isDemo,
    canEdit
  };
}

export function projectKeyOfIssue(issueKey: string): string {
  return issueKey.slice(0, issueKey.lastIndexOf('-'));
}

/** Marker reads never fail a view: an unreadable marker leaves the field out. */
async function gateAttachmentOrUndefined(issueKey: string): Promise<GateAttachment | undefined> {
  try {
    return await getGateAttachment(projectKeyOfIssue(issueKey));
  } catch (err) {
    console.error('PRR gate marker read failed', err instanceof Error ? err.name : typeof err);
    return undefined;
  }
}

function withGate<T extends { gateAttachment?: GateAttachment }>(view: T, gate: GateAttachment | undefined): T {
  if (gate !== undefined) view.gateAttachment = gate;
  return view;
}

/** Counter reads never fail a view: an unreadable counter leaves the field out. */
async function refusalsOrUndefined(issueKey: string, recordIds: readonly string[]): Promise<Record<string, RecordRefusals> | undefined> {
  try {
    return await getRefusalSummaries(issueKey, recordIds);
  } catch (err) {
    console.error('PRR refusal counter read failed', err instanceof Error ? err.name : typeof err);
    return undefined;
  }
}

/** The full editor view. Callers authorize the SENSITIVE tier first, so refusal counts never reach a browse-only user. */
export async function freshCaseView(issueKey: string, hashKey: string, nowIso: string): Promise<CaseBundleView> {
  const [loaded, gate] = await Promise.all([loadCaseBundle(issueKey), gateAttachmentOrUndefined(issueKey)]);
  if (loaded === null) throw caseNotFound();
  const view = withGate(buildCaseView(loaded.bundle, hashKey, nowIso), gate);
  const refusals = await refusalsOrUndefined(issueKey, loaded.bundle.records.map((r) => r.recordId));
  if (refusals !== undefined) view.refusals = refusals;
  return view;
}

// ---------------------------------------------------------------------------
// Mutation plumbing (case-revision claim)
// ---------------------------------------------------------------------------

export interface LoadedCase {
  bundle: CaseBundle;
  revisions: BundleRevisions;
}

export function caseNotFound(): ServiceError {
  return new ServiceError('CASE_NOT_FOUND', 'No public records case is tracked for this issue.');
}

export async function loadForMutation(issueKey: string, expectedCaseRevision: number): Promise<LoadedCase> {
  const loaded = await loadCaseBundle(issueKey);
  if (loaded === null) throw caseNotFound();
  if (loaded.revisions.case !== expectedCaseRevision) {
    throw new DomainError('KVS_REVISION_CONFLICT', 'Case changed since it was loaded', {
      issueKey,
      expectedRevision: expectedCaseRevision,
      actualRevision: loaded.revisions.case
    });
  }
  return loaded;
}

/** Sealed cases accept nothing; a case awaiting release accepts only a move back to review. */
export function assertWritable(c: PrrCase, allowLockedReturnToReview = false): void {
  if (isSealedStatus(c.status)) {
    throw new ServiceError('CASE_SEALED', 'This case is sealed and can no longer change.');
  }
  if (c.status === 'READY_FOR_RELEASE' && !allowLockedReturnToReview) {
    throw new ServiceError('CASE_LOCKED_FOR_RELEASE', 'This case is locked for release. Move it back to review to make changes.');
  }
}

export interface CaseChanges {
  nextCase: PrrCase;
  findings?: Map<string, PiiFinding[]>;
  redactions?: Map<string, RedactionItem[]>;
  conflicts?: PrecedentConflict[];
}

/** Claims the case revision first, then writes each changed list concurrently against the revisions loaded with it. */
export async function commitChanges(loaded: LoadedCase, changes: CaseChanges): Promise<void> {
  const issueKey = loaded.bundle.case.issueKey;
  await putCase(changes.nextCase, loaded.revisions.case);
  const writes: Array<Promise<unknown>> = [];
  for (const [recordId, items] of changes.findings ?? new Map<string, PiiFinding[]>()) {
    writes.push(putFindings(issueKey, recordId, items, loaded.revisions.findings[recordId] ?? 0));
  }
  for (const [recordId, items] of changes.redactions ?? new Map<string, RedactionItem[]>()) {
    writes.push(putRedactions(issueKey, recordId, items, loaded.revisions.redactions[recordId] ?? 0));
  }
  if (changes.conflicts !== undefined) {
    writes.push(putConflicts(issueKey, changes.conflicts, loaded.revisions.conflicts));
  }
  if (writes.length > 0) await Promise.all(writes);
}

/** Recomputes the conflict ledger; `changed` is false when the stored ledger is already identical. */
export function recomputeConflicts(input: {
  issueKey: string;
  records: readonly ResponsiveRecord[];
  redactions: readonly RedactionItem[];
  existing: readonly PrecedentConflict[];
  precedents: Parameters<typeof detectConflicts>[0]['precedents'];
  hashKey: string;
  nowIso: string;
}): { ledger: PrecedentConflict[]; changed: boolean } {
  const detected = detectConflicts({
    caseKey: input.issueKey,
    records: input.records,
    redactions: input.redactions,
    precedents: input.precedents,
    nowIso: input.nowIso,
    hashKey: input.hashKey
  });
  const ledger = mergeConflictLedger(input.existing, detected, input.nowIso);
  return { ledger, changed: JSON.stringify(ledger) !== JSON.stringify(input.existing) };
}

/** Quotes that free text must never reproduce: live redactions, unresolved-or-converted findings, plus extras. */
export function sensitiveQuotes(bundle: Pick<CaseBundle, 'redactions' | 'findings'>, extra: readonly string[] = []): string[] {
  return [
    ...bundle.redactions.filter((r) => r.humanDecision === 'UPHELD' || r.humanDecision === 'PENDING').map((r) => r.exactQuote),
    ...bundle.findings.filter((f) => f.status !== 'DISMISSED').map((f) => f.exactQuote),
    ...extra
  ];
}

function replaceInList<T>(list: readonly T[], match: (t: T) => boolean, next: T): T[] {
  return list.map((t) => (match(t) ? next : t));
}

function itemsForRecord<T extends { recordId: string }>(list: readonly T[], recordId: string): T[] {
  return list.filter((t) => t.recordId === recordId);
}

export function redactionId(parts: {
  issueKey: string;
  recordId: string;
  paragraphId: string;
  start: number;
  end: number;
  source: RedactionItem['source'];
  nowIso: string;
}): string {
  return (
    'red-' +
    sha256Hex([parts.issueKey, parts.recordId, parts.paragraphId, parts.start, parts.end, parts.source, parts.nowIso].join('|')).slice(0, 16)
  );
}

export function intervalSuffix(issueKey: string, nowIso: string): string {
  return sha256Hex(issueKey + '|' + nowIso).slice(0, 12);
}

interface MutationContext {
  loaded: LoadedCase;
  bundle: CaseBundle;
  today: string;
  hashKey: string;
}

/**
 * Authorize (browse + edit) → load + revision check → writability → compute →
 * claim + write → fresh view. Nothing is written when any step before the claim fails.
 */
async function mutateCase(
  actor: ActorContext,
  issueKey: string,
  expectedCaseRevision: number,
  compute: (ctx: MutationContext) => Promise<CaseChanges> | CaseChanges,
  options: { allowLockedReturnToReview?: boolean } = {}
): Promise<CaseBundleView> {
  await authorizeIssue(issueKey, 'SENSITIVE');
  const loaded = await loadForMutation(issueKey, expectedCaseRevision);
  assertWritable(loaded.bundle.case, options.allowLockedReturnToReview === true);
  const hashKey = await getOrCreateHashKey();
  const today = todayFor(loaded.bundle.case, actor.nowIso);
  const changes = await compute({ loaded, bundle: loaded.bundle, today, hashKey });
  await commitChanges(loaded, changes);
  return freshCaseView(issueKey, hashKey, actor.nowIso);
}

async function conflictsAfter(
  ctx: MutationContext,
  actor: ActorContext,
  redactions: readonly RedactionItem[]
): Promise<PrecedentConflict[] | undefined> {
  if (ctx.bundle.records.length === 0) return undefined;
  const { ledger, changed } = recomputeConflicts({
    issueKey: ctx.bundle.case.issueKey,
    records: ctx.bundle.records,
    redactions,
    existing: ctx.bundle.conflicts,
    precedents: await listAllPrecedents(),
    hashKey: ctx.hashKey,
    nowIso: actor.nowIso
  });
  return changed ? ledger : undefined;
}

function findRecord(bundle: CaseBundle, recordId: string): ResponsiveRecord {
  const record = bundle.records.find((r) => r.recordId === recordId);
  if (record === undefined) throw new ServiceError('RECORD_NOT_FOUND', 'The record is not part of this case.');
  return record;
}

function findParagraph(record: ResponsiveRecord, paragraphId: string): ResponsiveRecord['paragraphs'][number] {
  const paragraph = record.paragraphs.find((p) => p.id === paragraphId);
  if (paragraph === undefined) throw new ServiceError('PARAGRAPH_NOT_FOUND', 'The paragraph is not part of this record.');
  return paragraph;
}

function verifyQuoteOrThrow(paragraphText: string, quote: string, startOffset: number | undefined) {
  const verified = verifyVerbatimQuote(paragraphText, quote, startOffset);
  if (!verified.ok) {
    throw new ServiceError(verified.errorCode, 'The quote does not match the paragraph text exactly.');
  }
  return verified;
}

// ---------------------------------------------------------------------------
// Case creation
// ---------------------------------------------------------------------------

export const DEFAULT_BASE_BUSINESS_DAYS = 20;

export async function resolveCaseTimeZone(requested: string | undefined): Promise<string> {
  if (requested !== undefined) {
    assertValidTimeZone(requested);
    return requested;
  }
  const mine = await getMyTimeZone();
  if (mine !== null) {
    try {
      assertValidTimeZone(mine);
      return mine;
    } catch {
      return 'UTC';
    }
  }
  return 'UTC';
}

export interface NewCaseInput {
  issueKey: string;
  requestTitle: string;
  requesterLabel?: string;
  timeZone: string;
  receivedOn: string;
  baseBusinessDays: number;
  useFederalHolidays: boolean;
  customHolidays: string[];
  actor: ActorContext;
  isDemo: boolean;
  demoSeedId: string | null;
}

export function buildNewCase(input: NewCaseInput): PrrCase {
  const c: PrrCase = {
    issueKey: input.issueKey,
    requestTitle: input.requestTitle,
    status: 'INTAKE',
    revision: 0,
    timeZone: input.timeZone,
    receivedOn: input.receivedOn,
    baseBusinessDays: input.baseBusinessDays,
    useFederalHolidays: input.useFederalHolidays,
    customHolidays: input.customHolidays,
    holds: [],
    extensions: [],
    records: [],
    noResponsiveRecordsDetermination: null,
    createdAt: input.actor.nowIso,
    createdBy: input.actor.accountId,
    finalizedAt: null,
    finalizedOn: null,
    officerAccountId: null,
    isDemo: input.isDemo,
    demoSeedId: input.demoSeedId
  };
  if (input.requesterLabel !== undefined) c.requesterLabel = input.requesterLabel;
  return c;
}

function customHolidaysField(p: Payload): string[] {
  const v = p.customHolidays;
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > MAX_CUSTOM_HOLIDAYS) throw invalidPayload('customHolidays', `expected at most ${MAX_CUSTOM_HOLIDAYS} dates`);
  const out = new Set<string>();
  v.forEach((d, i) => out.add(isoDateValue(d, `customHolidays[${i}]`)));
  return [...out].sort();
}

export async function createCase(actor: ActorContext, raw: unknown): Promise<CaseBundleView> {
  const p = payloadObject(raw);
  const mode = enumField(p, 'mode', ['CREATE_ISSUE', 'EXISTING_ISSUE'] as const);
  const requestTitle = stringField(p, 'requestTitle', { max: MAX_TITLE_LENGTH });
  const requesterLabel = stringField(p, 'requesterLabel', { max: MAX_TITLE_LENGTH, optional: true });
  const requestedReceivedOn = isoDateField(p, 'receivedOn');
  const requestedTimeZone = stringField(p, 'timeZone', { max: 64, optional: true });
  const baseBusinessDays = intField(p, 'baseBusinessDays', 1, 60) ?? DEFAULT_BASE_BUSINESS_DAYS;
  const federal = p.useFederalHolidays;
  if (federal !== undefined && federal !== null && typeof federal !== 'boolean') throw invalidPayload('useFederalHolidays', 'expected a boolean');
  const useFederalHolidays = typeof federal === 'boolean' ? federal : true;
  const customHolidays = customHolidaysField(p);

  let existingIssueKey: string | null = null;
  if (mode === 'CREATE_ISSUE') {
    const projectKey = requireProjectKey(actor);
    await authorizeProject(projectKey, [PERMISSION_BROWSE, PERMISSION_CREATE]);
  } else {
    existingIssueKey = issueKeyField(p);
    await authorizeIssue(existingIssueKey, 'SENSITIVE');
    const basics = await getIssueBasics(existingIssueKey);
    if (basics === null) throw new IntegrationError('ISSUE_NOT_ACCESSIBLE', 'The Jira issue does not exist or you do not have access to it.', null);
    if (actor.projectKey !== null && basics.projectKey !== null && basics.projectKey !== actor.projectKey) {
      throw invalidPayload('issueKey', 'the issue belongs to a different project');
    }
    if ((await getCase(existingIssueKey)) !== null) {
      throw new ServiceError('CASE_ALREADY_EXISTS', 'A public records case already exists for this issue.');
    }
  }

  const timeZone = await resolveCaseTimeZone(requestedTimeZone);
  const today = isoDateInTimeZone(actor.nowIso, timeZone);
  const receivedOn = requestedReceivedOn ?? today;
  if (compareIsoDates(receivedOn, today) > 0) throw invalidPayload('receivedOn', 'must not be in the future');

  // Dry run: rejects a clock configuration the engine cannot compute before any issue is created.
  computeClockSnapshot({
    receivedOn,
    baseBusinessDays,
    useFederalHolidays,
    customHolidays,
    holds: [],
    extensions: [],
    asOfDate: today,
    caseStatus: 'INTAKE'
  });

  let issueKey = existingIssueKey;
  if (issueKey === null) {
    const created = await createIssue({
      projectKey: requireProjectKey(actor),
      summary: requestTitle,
      descriptionText: requesterLabel !== undefined ? `Public records request from ${requesterLabel}.` : 'Public records request.'
    });
    issueKey = created.key;
  }

  const draft = buildNewCase({
    issueKey,
    requestTitle,
    timeZone,
    receivedOn,
    baseBusinessDays,
    useFederalHolidays,
    customHolidays,
    actor,
    isDemo: false,
    demoSeedId: null,
    ...(requesterLabel !== undefined ? { requesterLabel } : {})
  });
  try {
    await putCase(draft, null);
  } catch (err) {
    if (err instanceof DomainError && err.code === 'KVS_KEY_ALREADY_EXISTS') {
      throw new ServiceError('CASE_ALREADY_EXISTS', 'A public records case already exists for this issue.');
    }
    throw err;
  }
  const hashKey = await getOrCreateHashKey();
  return freshCaseView(issueKey, hashKey, actor.nowIso);
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export function ping(): { status: 'ok'; service: string } {
  return { status: 'ok', service: 'public-records-requests-for-jira' };
}

function issueNumber(issueKey: string): number {
  const n = Number(issueKey.slice(issueKey.lastIndexOf('-') + 1));
  return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
}

export interface WorkspaceBootstrap {
  projectKey: string | null;
  currentUser: { accountId: string; displayName: string | null; timeZone: string | null };
  permissions: { canEdit: boolean; canCreate: boolean; canManageGate: boolean };
  confluence: ConfluenceAvailability;
  cases: CaseSummaryView[];
  demo: { seeded: boolean; entries: Array<{ demoSeedId: string; issueKey: string }> };
}

const BOOTSTRAP_BUNDLE_CONCURRENCY = 5;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex;
      nextIndex += 1;
      results[idx] = await fn(items[idx]!);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function getWorkspaceBootstrap(actor: ActorContext, raw: unknown): Promise<WorkspaceBootstrap> {
  payloadObject(raw ?? {});
  const projectKey = actor.projectKey;
  let canEdit = false;
  let canCreate = false;
  let canManageGate = false;
  if (projectKey !== null) {
    requireProjectKey(actor);
    const perms = await getMyPermissions({ projectKey }, [PERMISSION_BROWSE, PERMISSION_EDIT, PERMISSION_CREATE, PERMISSION_ADMINISTER]);
    if (perms[PERMISSION_BROWSE] !== true) throw denied();
    canEdit = perms[PERMISSION_EDIT] === true;
    canCreate = perms[PERMISSION_CREATE] === true;
    canManageGate = perms[PERMISSION_ADMINISTER] === true;
  }

  const loadTrackedCases = async (): Promise<CaseSummaryView[]> => {
    if (projectKey === null) return [];
    const prefix = `${projectKey}-`;
    const tracked = (await listCases())
      .filter((c) => c.issueKey.slice(0, prefix.length) === prefix)
      .sort((a, b) => issueNumber(a.issueKey) - issueNumber(b.issueKey) || (a.issueKey < b.issueKey ? -1 : a.issueKey > b.issueKey ? 1 : 0));
    if (tracked.length === 0) return [];
    const [hashKey, gate] = await Promise.all([getOrCreateHashKey(), gateAttachmentOrUndefined(tracked[0]!.issueKey)]);
    const bundles = await mapWithConcurrency(tracked, BOOTSTRAP_BUNDLE_CONCURRENCY, (c) => loadCaseBundle(c.issueKey));
    const views: CaseSummaryView[] = [];
    for (const loaded of bundles) {
      if (loaded !== null) {
        const view = withGate(buildSummaryView(loaded.bundle, hashKey, actor.nowIso, canEdit), gate);
        view.canManageGate = canManageGate;
        views.push(view);
      }
    }
    return views;
  };

  const [cases, index, profile, confluence] = await Promise.all([
    loadTrackedCases(),
    getDemoIndex(),
    getMyProfile(),
    detectConfluenceAvailability()
  ]);
  const entries = index?.entries ?? [];
  return {
    projectKey,
    currentUser: { accountId: actor.accountId, displayName: profile.displayName, timeZone: profile.timeZone },
    permissions: { canEdit, canCreate, canManageGate },
    confluence,
    cases,
    demo: { seeded: entries.length > 0, entries }
  };
}

const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9:._-]{1,128}$/;
const MAX_DISPLAY_NAME_LOOKUPS = 25;

export async function resolveUserDisplayNames(_actor: ActorContext, raw: unknown): Promise<{ users: Record<string, string> }> {
  const p = payloadObject(raw ?? {});
  const idsRaw = p.accountIds;
  if (!Array.isArray(idsRaw) || idsRaw.length > MAX_DISPLAY_NAME_LOOKUPS) {
    throw invalidPayload('accountIds', `expected an array of at most ${MAX_DISPLAY_NAME_LOOKUPS} account IDs`);
  }
  const accountIds: string[] = [];
  for (let i = 0; i < idsRaw.length; i += 1) {
    const v = idsRaw[i];
    if (typeof v !== 'string' || !ACCOUNT_ID_PATTERN.test(v)) {
      throw invalidPayload(`accountIds[${i}]`, 'malformed accountId');
    }
    accountIds.push(v);
  }
  return { users: await getUserDisplayNames(accountIds) };
}

export async function getCaseBundle(actor: ActorContext, raw: unknown): Promise<CaseBundleView> {
  const issueKey = issueKeyField(payloadObject(raw));
  await authorizeIssue(issueKey, 'SENSITIVE');
  return freshCaseView(issueKey, await getOrCreateHashKey(), actor.nowIso);
}

export async function getCaseSummary(actor: ActorContext, raw: unknown): Promise<CaseSummaryView | { tracked: false }> {
  const issueKey = issueKeyField(payloadObject(raw));
  const perms = await getMyPermissions({ issueKey }, [PERMISSION_BROWSE, PERMISSION_EDIT, PERMISSION_ADMINISTER]);
  if (perms[PERMISSION_BROWSE] !== true) throw denied();
  const [loaded, gate] = await Promise.all([loadCaseBundle(issueKey), gateAttachmentOrUndefined(issueKey)]);
  if (loaded === null) return { tracked: false };
  const view = withGate(buildSummaryView(loaded.bundle, await getOrCreateHashKey(), actor.nowIso, perms[PERMISSION_EDIT] === true), gate);
  view.canManageGate = perms[PERMISSION_ADMINISTER] === true;
  return view;
}

export async function simulateClosureGate(_actor: ActorContext, raw: unknown): Promise<ClosureGateEvaluation> {
  const issueKey = issueKeyField(payloadObject(raw));
  await authorizeIssue(issueKey, 'SUMMARY');
  const loaded = await loadCaseBundle(issueKey);
  if (loaded === null) throw caseNotFound();
  return evaluateClosureGates(loaded.bundle, await getOrCreateHashKey());
}

// ---------------------------------------------------------------------------
// PII findings & redactions
// ---------------------------------------------------------------------------

export async function resolvePiiFinding(actor: ActorContext, raw: unknown): Promise<CaseBundleView> {
  const p = payloadObject(raw);
  const issueKey = issueKeyField(p);
  const expected = revisionField(p);
  const recordId = idField(p, 'recordId');
  const findingId = idField(p, 'findingId');
  const action = enumField(p, 'action', ['CONVERT', 'DISMISS'] as const);
  const exemptionCode = action === 'CONVERT' ? exemptionField(p, 'exemptionCode') : undefined;
  const rationale = action === 'CONVERT' ? stringField(p, 'rationale', { max: MAX_TEXT_LENGTH, min: 0 }) : undefined;
  const dismissalNote = action === 'DISMISS' ? stringField(p, 'dismissalNote', { max: MAX_TEXT_LENGTH, min: 0 }) : undefined;

  return mutateCase(actor, issueKey, expected, async (ctx) => {
    const record = findRecord(ctx.bundle, recordId);
    const finding = ctx.bundle.findings.find((f) => f.id === findingId && f.recordId === recordId);
    if (finding === undefined) throw new ServiceError('FINDING_NOT_FOUND', 'The PII finding is not part of this record.');
    if (finding.status !== 'DETECTED') throw new ServiceError('FINDING_ALREADY_RESOLVED', 'This PII finding was already resolved.');
    const quotes = sensitiveQuotes(ctx.bundle, [finding.exactQuote]);

    let nextFindingsForRecord: PiiFinding[];
    let redactions: RedactionItem[] | undefined;
    if (action === 'CONVERT') {
      const paragraph = findParagraph(record, finding.paragraphId);
      const verified = verifyQuoteOrThrow(paragraph.text, finding.exactQuote, finding.startOffset);
      const code = exemptionCode ?? finding.suggestedExemptionCode;
      const text = rationale ?? '';
      validateUpheldJustification(code, text, verified.exactQuote);
      assertNoQuoteLeak(text, quotes);
      const item: RedactionItem = {
        id: redactionId({
          issueKey,
          recordId,
          paragraphId: paragraph.id,
          start: verified.startOffset,
          end: verified.endOffset,
          source: 'PII_RADAR',
          nowIso: actor.nowIso
        }),
        issueKey,
        recordId,
        paragraphId: paragraph.id,
        exactQuote: verified.exactQuote,
        startOffset: verified.startOffset,
        endOffset: verified.endOffset,
        exemptionCode: code,
        rationale: text,
        source: 'PII_RADAR',
        humanDecision: 'UPHELD',
        proposedBy: actor.accountId,
        proposedAt: actor.nowIso,
        decidedBy: actor.accountId,
        decidedAt: actor.nowIso,
        sourceFindingId: finding.id
      };
      const convertedFinding: PiiFinding = { ...finding, status: 'CONVERTED_TO_REDACTION', resolvedBy: actor.accountId, resolvedAt: actor.nowIso };
      const baseFindings = replaceInList(itemsForRecord(ctx.bundle.findings, recordId), (f) => f.id === finding.id, convertedFinding);
      const baseRedactions = [...itemsForRecord(ctx.bundle.redactions, recordId), item];
      const reconciled = reconcileCoveredSpan({
        upheld: item,
        findingsForRecord: baseFindings,
        redactionsForRecord: baseRedactions,
        actorAccountId: actor.accountId,
        nowIso: actor.nowIso
      });
      nextFindingsForRecord = reconciled.findings;
      redactions = reconciled.redactions;
    } else {
      const note = dismissalNote ?? '';
      validateAcknowledgmentNote(note);
      assertNoQuoteLeak(note, quotes);
      const nextFinding: PiiFinding = { ...finding, status: 'DISMISSED', resolvedBy: actor.accountId, resolvedAt: actor.nowIso, dismissalNote: note };
      nextFindingsForRecord = replaceInList(itemsForRecord(ctx.bundle.findings, recordId), (f) => f.id === finding.id, nextFinding);
    }

    const allRedactions =
      redactions === undefined ? ctx.bundle.redactions : [...ctx.bundle.redactions.filter((r) => r.recordId !== recordId), ...redactions];
    const conflicts = await conflictsAfter(ctx, actor, allRedactions);
    const changes: CaseChanges = {
      nextCase: ctx.bundle.case,
      findings: new Map([[recordId, nextFindingsForRecord]])
    };
    if (redactions !== undefined) changes.redactions = new Map([[recordId, redactions]]);
    if (conflicts !== undefined) changes.conflicts = conflicts;
    return changes;
  });
}

export async function createManualRedaction(actor: ActorContext, raw: unknown): Promise<CaseBundleView> {
  const p = payloadObject(raw);
  const issueKey = issueKeyField(p);
  const expected = revisionField(p);
  const recordId = idField(p, 'recordId');
  const paragraphId = patternField(p, 'paragraphId', PARAGRAPH_ID_PATTERN);
  const exactQuote = p.exactQuote;
  if (typeof exactQuote !== 'string' || exactQuote.length > MAX_QUOTE_LENGTH) throw invalidPayload('exactQuote', 'expected a string');
  const startOffset = intField(p, 'startOffset', 0, Number.MAX_SAFE_INTEGER);
  const exemptionCode = exemptionField(p, 'exemptionCode');
  if (exemptionCode === undefined) throw invalidPayload('exemptionCode', 'required');
  const rationale = stringField(p, 'rationale', { max: MAX_TEXT_LENGTH, min: 0 });

  return mutateCase(actor, issueKey, expected, async (ctx) => {
    const record = findRecord(ctx.bundle, recordId);
    const paragraph = findParagraph(record, paragraphId);
    const verified = verifyVerbatimQuote(paragraph.text, exactQuote, startOffset);
    if (!verified.ok) {
      if (verified.errorCode === 'NON_VERBATIM_QUOTE') {
        throw new ServiceError('NON_VERBATIM_QUOTE', 'The quote must be copied exactly from the paragraph text.', {
          paragraphId,
          targetParagraphText: paragraph.text
        });
      }
      throw new ServiceError(verified.errorCode, 'The quote does not match the paragraph text exactly.');
    }
    validateUpheldJustification(exemptionCode, rationale, verified.exactQuote);
    assertNoQuoteLeak(rationale, sensitiveQuotes(ctx.bundle, [verified.exactQuote]));
    const existing = itemsForRecord(ctx.bundle.redactions, recordId);
    if (
      existing.some(
        (r) =>
          r.humanDecision === 'UPHELD' &&
          r.paragraphId === paragraphId &&
          r.startOffset === verified.startOffset &&
          r.endOffset === verified.endOffset
      )
    ) {
      throw new ServiceError('DUPLICATE_REDACTION', 'An upheld redaction already covers exactly this text.');
    }
    const item: RedactionItem = {
      id: redactionId({
        issueKey,
        recordId,
        paragraphId,
        start: verified.startOffset,
        end: verified.endOffset,
        source: 'OFFICER_MANUAL',
        nowIso: actor.nowIso
      }),
      issueKey,
      recordId,
      paragraphId,
      exactQuote: verified.exactQuote,
      startOffset: verified.startOffset,
      endOffset: verified.endOffset,
      exemptionCode,
      rationale,
      source: 'OFFICER_MANUAL',
      humanDecision: 'UPHELD',
      proposedBy: actor.accountId,
      proposedAt: actor.nowIso,
      decidedBy: actor.accountId,
      decidedAt: actor.nowIso
    };
    const baseRedactions = [...existing, item];
    const reconciled = reconcileCoveredSpan({
      upheld: item,
      findingsForRecord: itemsForRecord(ctx.bundle.findings, recordId),
      redactionsForRecord: baseRedactions,
      actorAccountId: actor.accountId,
      nowIso: actor.nowIso
    });
    const conflicts = await conflictsAfter(ctx, actor, [
      ...ctx.bundle.redactions.filter((r) => r.recordId !== recordId),
      ...reconciled.redactions
    ]);
    const changes: CaseChanges = { nextCase: ctx.bundle.case, redactions: new Map([[recordId, reconciled.redactions]]) };
    if (reconciled.findingsChanged) changes.findings = new Map([[recordId, reconciled.findings]]);
    if (conflicts !== undefined) changes.conflicts = conflicts;
    return changes;
  });
}

const ALLOWED_DECISIONS: Readonly<Record<RedactionItem['humanDecision'], readonly RedactionItem['humanDecision'][]>> = Object.freeze({
  PENDING: Object.freeze(['UPHELD', 'REJECTED'] as const),
  UPHELD: Object.freeze(['REJECTED'] as const),
  REJECTED: Object.freeze(['UPHELD'] as const),
  SUPERSEDED: Object.freeze([] as const)
});

/** The only path that turns a redaction's human decision into a final value. */
export async function decideRedaction(actor: ActorContext, raw: unknown): Promise<CaseBundleView> {
  const p = payloadObject(raw);
  const issueKey = issueKeyField(p);
  const expected = revisionField(p);
  const recordId = idField(p, 'recordId');
  const redactionIdValue = idField(p, 'redactionId');
  const decision = enumField(p, 'decision', ['UPHELD', 'REJECTED'] as const);
  const exemptionCode = exemptionField(p, 'exemptionCode');
  const rationale = stringField(p, 'rationale', { max: MAX_TEXT_LENGTH, min: 0, optional: true });
  const decisionNote = stringField(p, 'decisionNote', { max: MAX_TEXT_LENGTH, optional: true });

  return mutateCase(actor, issueKey, expected, async (ctx) => {
    const record = findRecord(ctx.bundle, recordId);
    const item = ctx.bundle.redactions.find((r) => r.id === redactionIdValue && r.recordId === recordId);
    if (item === undefined) throw new ServiceError('REDACTION_NOT_FOUND', 'The redaction is not part of this record.');
    if (!ALLOWED_DECISIONS[item.humanDecision].includes(decision)) {
      throw new ServiceError('INVALID_STATUS_TRANSITION', `A ${item.humanDecision} redaction cannot be marked ${decision}.`);
    }
    const quotes = sensitiveQuotes(ctx.bundle, [item.exactQuote]);
    const finalCode = exemptionCode ?? item.exemptionCode;
    const finalRationale = rationale ?? item.rationale;
    if (decision === 'UPHELD') {
      const paragraph = findParagraph(record, item.paragraphId);
      verifyQuoteOrThrow(paragraph.text, item.exactQuote, item.startOffset);
      validateUpheldJustification(finalCode, finalRationale, item.exactQuote);
    }
    // An upheld rationale is published, so a stored proposal rationale is checked against every
    // sensitive quote in the case, not only against its own quote.
    if (decision === 'UPHELD' || rationale !== undefined) assertNoQuoteLeak(finalRationale, quotes);
    if (decisionNote !== undefined) assertNoQuoteLeak(decisionNote, quotes);

    const decided: RedactionItem = {
      ...item,
      exemptionCode: finalCode,
      rationale: finalRationale,
      humanDecision: decision,
      decidedBy: actor.accountId,
      decidedAt: actor.nowIso
    };
    if (decisionNote !== undefined) decided.decisionNote = decisionNote;
    else delete decided.decisionNote;

    const baseRedactions = replaceInList(itemsForRecord(ctx.bundle.redactions, recordId), (r) => r.id === item.id, decided);
    let nextRedactions = baseRedactions;
    let nextFindings: PiiFinding[] | undefined;
    if (decision === 'UPHELD') {
      const reconciled = reconcileCoveredSpan({
        upheld: decided,
        findingsForRecord: itemsForRecord(ctx.bundle.findings, recordId),
        redactionsForRecord: baseRedactions,
        actorAccountId: actor.accountId,
        nowIso: actor.nowIso
      });
      nextRedactions = reconciled.redactions;
      if (reconciled.findingsChanged) nextFindings = reconciled.findings;
    } else if (item.humanDecision === 'UPHELD' && decision === 'REJECTED') {
      const reopened = reopenUncoveredSpan({
        rejected: decided,
        findingsForRecord: itemsForRecord(ctx.bundle.findings, recordId),
        redactionsForRecord: baseRedactions,
        actorAccountId: actor.accountId,
        nowIso: actor.nowIso
      });
      nextRedactions = reopened.redactions;
      if (reopened.findingsChanged) nextFindings = reopened.findings;
    }
    const conflicts = await conflictsAfter(ctx, actor, [
      ...ctx.bundle.redactions.filter((r) => r.recordId !== recordId),
      ...nextRedactions
    ]);
    const changes: CaseChanges = { nextCase: ctx.bundle.case, redactions: new Map([[recordId, nextRedactions]]) };
    if (nextFindings !== undefined) changes.findings = new Map([[recordId, nextFindings]]);
    if (conflicts !== undefined) changes.conflicts = conflicts;
    return changes;
  });
}

export async function acknowledgeConflict(actor: ActorContext, raw: unknown): Promise<CaseBundleView> {
  const p = payloadObject(raw);
  const issueKey = issueKeyField(p);
  const expected = revisionField(p);
  const conflictId = idField(p, 'conflictId');
  const note = stringField(p, 'note', { max: MAX_TEXT_LENGTH, min: 0 });

  return mutateCase(actor, issueKey, expected, (ctx) => {
    const target = ctx.bundle.conflicts.find((c) => c.id === conflictId);
    if (target === undefined || target.status !== 'ACTIVE') {
      throw new ServiceError('CONFLICT_NOT_FOUND', 'No active precedent conflict has this id.');
    }
    assertNoQuoteLeak(note, sensitiveQuotes(ctx.bundle));
    const acknowledged = acknowledgeConflictEntry(target, { note, actorAccountId: actor.accountId, nowIso: actor.nowIso });
    return {
      nextCase: ctx.bundle.case,
      conflicts: replaceInList(ctx.bundle.conflicts, (c) => c.id === conflictId, acknowledged)
    };
  });
}

// ---------------------------------------------------------------------------
// Clock: holds & extensions
// ---------------------------------------------------------------------------

export async function pauseHold(actor: ActorContext, raw: unknown): Promise<CaseBundleView> {
  const p = payloadObject(raw);
  const issueKey = issueKeyField(p);
  const expected = revisionField(p);
  const reason = stringField(p, 'reason', { max: MAX_TEXT_LENGTH });

  return mutateCase(actor, issueKey, expected, (ctx) => {
    const c = ctx.bundle.case;
    if (c.holds.some((h) => h.resumedOn === null)) throw new ServiceError('HOLD_ALREADY_OPEN', 'A clarification hold is already open.');
    assertCaseTransition(c.status, 'ON_HOLD');
    assertNoQuoteLeak(reason, sensitiveQuotes(ctx.bundle));
    const hold: HoldInterval = {
      id: 'hold-' + intervalSuffix(issueKey, actor.nowIso),
      startedOn: ctx.today,
      resumedOn: null,
      reason,
      actorAccountId: actor.accountId
    };
    const nextCase: PrrCase = { ...c, status: 'ON_HOLD', holds: [...c.holds, hold] };
    computeCaseClock(nextCase, actor.nowIso);
    return { nextCase };
  });
}

export async function resumeHold(actor: ActorContext, raw: unknown): Promise<CaseBundleView> {
  const p = payloadObject(raw);
  const issueKey = issueKeyField(p);
  const expected = revisionField(p);

  return mutateCase(actor, issueKey, expected, (ctx) => {
    const c = ctx.bundle.case;
    const open = c.holds.find((h) => h.resumedOn === null);
    if (open === undefined) throw new ServiceError('NO_OPEN_HOLD', 'There is no open clarification hold.');
    const status: CaseStatus = c.status === 'ON_HOLD' ? 'REVIEWING' : c.status;
    if (c.status === 'ON_HOLD') assertCaseTransition(c.status, 'REVIEWING');
    const nextCase: PrrCase = {
      ...c,
      status,
      holds: c.holds.map((h) => (h.id === open.id ? { ...h, resumedOn: ctx.today } : h))
    };
    computeCaseClock(nextCase, actor.nowIso);
    return { nextCase };
  });
}

export async function grantExtension(actor: ActorContext, raw: unknown): Promise<CaseBundleView> {
  const p = payloadObject(raw);
  const issueKey = issueKeyField(p);
  const expected = revisionField(p);
  const addedBusinessDays = intField(p, 'addedBusinessDays', 1, 60);
  if (addedBusinessDays === undefined) throw invalidPayload('addedBusinessDays', 'required');
  const statutoryBasis = stringField(p, 'statutoryBasis', { max: MAX_TEXT_LENGTH, min: MIN_RATIONALE_LENGTH });

  return mutateCase(actor, issueKey, expected, (ctx) => {
    const c = ctx.bundle.case;
    assertNoQuoteLeak(statutoryBasis, sensitiveQuotes(ctx.bundle));
    const extension: StatutoryExtension = {
      id: 'ext-' + intervalSuffix(issueKey, actor.nowIso),
      addedBusinessDays,
      statutoryBasis,
      grantedOn: ctx.today,
      actorAccountId: actor.accountId
    };
    const nextCase: PrrCase = { ...c, extensions: [...c.extensions, extension] };
    computeCaseClock(nextCase, actor.nowIso);
    return { nextCase };
  });
}

export async function signNoResponsiveRecords(actor: ActorContext, raw: unknown): Promise<CaseBundleView> {
  const p = payloadObject(raw);
  const issueKey = issueKeyField(p);
  const expected = revisionField(p);
  const rationale = stringField(p, 'rationale', { max: MAX_TEXT_LENGTH, min: 0 });

  return mutateCase(actor, issueKey, expected, (ctx) => {
    if (ctx.bundle.records.length > 0) {
      throw new ServiceError('RECORDS_ALREADY_INGESTED', 'Responsive records are already ingested for this case.');
    }
    if (rationale.length < MIN_RATIONALE_LENGTH) {
      throw new DomainError('RATIONALE_TOO_SHORT', `Rationale must be at least ${MIN_RATIONALE_LENGTH} characters`, {
        minLength: MIN_RATIONALE_LENGTH,
        actualLength: rationale.length
      });
    }
    assertNoQuoteLeak(rationale, sensitiveQuotes(ctx.bundle));
    return {
      nextCase: {
        ...ctx.bundle.case,
        noResponsiveRecordsDetermination: { signed: true, rationale, officerAccountId: actor.accountId, signedAt: actor.nowIso }
      }
    };
  });
}

// ---------------------------------------------------------------------------
// Status & Jira transitions
// ---------------------------------------------------------------------------

const CASE_STATUSES: readonly CaseStatus[] = Object.freeze([
  'INTAKE',
  'GATHERING',
  'REVIEWING',
  'ON_HOLD',
  'READY_FOR_RELEASE',
  'RELEASED',
  'CLOSED'
]);

export async function transitionCaseStatus(actor: ActorContext, raw: unknown): Promise<CaseBundleView> {
  const p = payloadObject(raw);
  const issueKey = issueKeyField(p);
  const expected = revisionField(p);
  const to = enumField(p, 'to', CASE_STATUSES);

  return mutateCase(
    actor,
    issueKey,
    expected,
    (ctx) => {
      const from = ctx.bundle.case.status;
      if (from === 'READY_FOR_RELEASE' && to !== 'REVIEWING') {
        throw new ServiceError('CASE_LOCKED_FOR_RELEASE', 'This case is locked for release. Move it back to review to make changes.');
      }
      const allowed =
        ((from === 'INTAKE' || from === 'GATHERING') && to === 'REVIEWING') ||
        (from === 'REVIEWING' && to === 'READY_FOR_RELEASE') ||
        (from === 'READY_FOR_RELEASE' && to === 'REVIEWING');
      if (!allowed) throw new ServiceError('INVALID_STATUS_TRANSITION', `The case cannot move from ${from} to ${to} here.`);
      if (to === 'READY_FOR_RELEASE') {
        const evaluation = evaluateClosureGates(ctx.bundle, ctx.hashKey);
        if (!evaluation.preReleasePassed) {
          const failingGates: GateId[] = evaluation.gates
            .slice(0, 5)
            .filter((g) => !g.passed)
            .map((g) => g.id);
          throw new ServiceError('GATES_NOT_SATISFIED', 'The case does not yet pass every pre-release gate.', { failingGates });
        }
      }
      assertCaseTransition(from, to);
      return { nextCase: { ...ctx.bundle.case, status: to } };
    },
    { allowLockedReturnToReview: true }
  );
}

export async function listIssueTransitions(_actor: ActorContext, raw: unknown): Promise<{ transitions: IssueTransition[] }> {
  const issueKey = issueKeyField(payloadObject(raw));
  await authorizeIssue(issueKey, 'SENSITIVE');
  return { transitions: await listTransitions(issueKey) };
}

export async function executeIssueTransition(
  actor: ActorContext,
  raw: unknown
): Promise<{ executed: true; caseStatus: CaseStatus | null; gateAttachment?: GateAttachment }> {
  const p = payloadObject(raw);
  const issueKey = issueKeyField(p);
  const transitionId = patternField(p, 'transitionId', TRANSITION_ID_PATTERN);
  await authorizeIssue(issueKey, 'SENSITIVE');
  await executeTransition(issueKey, transitionId);
  // The transition already happened in Jira: a failed sync never turns it into a failure.
  let caseStatus: CaseStatus | null = null;
  try {
    caseStatus = (await syncReleasedClosure(issueKey, actor.nowIso))?.status ?? null;
  } catch (err) {
    console.error('PRR closure sync failed', err instanceof Error ? err.name : typeof err);
    try {
      caseStatus = (await getCase(issueKey))?.status ?? null;
    } catch {
      caseStatus = null;
    }
  }
  const gate = await detectGateBypassSafely(issueKey, actor.nowIso);
  return gate === undefined ? { executed: true, caseStatus } : { executed: true, caseStatus, gateAttachment: gate };
}

/**
 * After Jira moved a tracked case's issue: if it now sits in the done status
 * category although the closure gates block it, the validator cannot be
 * attached to that transition, so the project gets a gate-missing marker.
 * Returns the project's gate attachment, or null for an untracked issue.
 */
export async function detectGateBypass(issueKey: string, nowIso: string): Promise<GateAttachment | null> {
  const loaded = await loadCaseBundle(issueKey);
  if (loaded === null) return null;
  const projectKey = projectKeyOfIssue(issueKey);
  if ((await getIssueStatusCategory(issueKey)) === 'done' && !evaluateClosureGates(loaded.bundle, await getOrCreateHashKey()).passed) {
    await recordGateMissing(projectKey, { detectedAt: nowIso, issueKey });
    return 'MISSING';
  }
  return getGateAttachment(projectKey);
}

/** The transition already happened: detection problems are logged and never surface as a failure. */
export async function detectGateBypassSafely(issueKey: string, nowIso: string): Promise<GateAttachment | undefined> {
  try {
    return (await detectGateBypass(issueKey, nowIso)) ?? undefined;
  } catch (err) {
    console.error('PRR gate bypass check failed', err instanceof Error ? err.name : typeof err);
    return undefined;
  }
}

/**
 * RELEASED → CLOSED once the Jira issue sits in the done status category.
 * Returns null for an untracked issue. Retries once on a revision conflict.
 * Sealed data is never touched, so the receipt keeps verifying.
 */
export async function syncReleasedClosure(issueKey: string, nowIso: string): Promise<{ status: CaseStatus; changed: boolean } | null> {
  let current = await getCase(issueKey);
  if (current === null) return null;
  if (current.status !== 'RELEASED') return { status: current.status, changed: false };
  if ((await getIssueStatusCategory(issueKey)) !== 'done') return { status: current.status, changed: false };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const closed = await markCaseClosed(issueKey, current.revision, nowIso);
      return { status: closed.status, changed: true };
    } catch (err) {
      if (!(err instanceof DomainError && err.code === 'KVS_REVISION_CONFLICT') || attempt === 1) throw err;
      const reread: PrrCase | null = await getCase(issueKey);
      if (reread === null) return null;
      if (reread.status !== 'RELEASED') return { status: reread.status, changed: false };
      current = reread;
    }
  }
  return { status: current.status, changed: false };
}

export interface UntrackCaseResult {
  issueKey: string;
  deletedKeys: number;
}

/**
 * Removes all local compliance storage keys for a non-demo, unsealed PRR case.
 * Never deletes or alters the underlying Jira issue and never removes precedents
 * indexed by other sealed cases.
 */
export async function untrackCase(_actor: ActorContext, raw: unknown): Promise<UntrackCaseResult> {
  const p = payloadObject(raw);
  const issueKey = issueKeyField(p);
  const expected = revisionField(p);
  const confirmIssueKey = stringField(p, 'confirmIssueKey', { max: 64 });
  if (confirmIssueKey !== issueKey) {
    throw invalidPayload('confirmIssueKey', 'must match the issue key exactly');
  }

  await authorizeIssue(issueKey, 'SENSITIVE');
  const loaded = await loadForMutation(issueKey, expected);
  if (isSealedStatus(loaded.bundle.case.status)) {
    throw new ServiceError('CASE_SEALED', 'Sealed cases cannot be untracked because their receipt is a retention record.');
  }
  if (loaded.bundle.case.isDemo) {
    throw new ServiceError('INVALID_PAYLOAD', 'Demo cases must be removed with Reset Demo.');
  }
  const { deletedKeys } = await deleteCaseCascade(issueKey);
  return { issueKey, deletedKeys };
}
