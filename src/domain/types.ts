/**
 * Core domain types, lifecycle state machine, and the single domain error class.
 * This module is the bottom of the domain import graph and imports nothing.
 */

// ---------------------------------------------------------------------------
// Case lifecycle
// ---------------------------------------------------------------------------

export type CaseStatus =
  | 'INTAKE'
  | 'GATHERING'
  | 'REVIEWING'
  | 'ON_HOLD'
  | 'READY_FOR_RELEASE'
  | 'RELEASED'
  | 'CLOSED';

export const CASE_STATUS_TRANSITIONS: Readonly<Record<CaseStatus, readonly CaseStatus[]>> = Object.freeze({
  INTAKE: Object.freeze(['GATHERING', 'REVIEWING', 'ON_HOLD'] as const),
  GATHERING: Object.freeze(['REVIEWING', 'ON_HOLD'] as const),
  REVIEWING: Object.freeze(['ON_HOLD', 'READY_FOR_RELEASE'] as const),
  ON_HOLD: Object.freeze(['REVIEWING'] as const),
  READY_FOR_RELEASE: Object.freeze(['REVIEWING', 'RELEASED'] as const),
  RELEASED: Object.freeze(['CLOSED'] as const),
  CLOSED: Object.freeze([] as const)
});

export function canTransitionCaseStatus(from: CaseStatus, to: CaseStatus): boolean {
  const allowed = CASE_STATUS_TRANSITIONS[from];
  return allowed !== undefined && allowed.includes(to);
}

export function assertCaseTransition(from: CaseStatus, to: CaseStatus): void {
  if (!canTransitionCaseStatus(from, to)) {
    throw new DomainError('INVALID_CASE_TRANSITION', `Case cannot move from ${from} to ${to}`, { from, to });
  }
}

export function isSealedStatus(status: CaseStatus): boolean {
  return status === 'RELEASED' || status === 'CLOSED';
}

// ---------------------------------------------------------------------------
// Exemption codes (the runtime list lives in exemptions.ts and is checked
// against this union at compile time in both directions)
// ---------------------------------------------------------------------------

export type ExemptionCode =
  | 'b(1)'
  | 'b(2)'
  | 'b(3)'
  | 'b(4)'
  | 'b(5)'
  | 'b(6)'
  | 'b(7)(A)'
  | 'b(7)(C)'
  | 'b(7)(E)'
  | 'STATE-PII';

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

export type SourceType = 'CONFLUENCE_PAGE' | 'JIRA_ISSUE_THREAD' | 'STRUCTURED_PASTE' | 'EMAIL_PASTE' | 'JIRA_ATTACHMENT';

/** Provenance of a record read from a Jira issue attachment. */
export interface RecordAttachment {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
  sourceIssueKey: string;
  /** For a file taken from inside an email attachment: the email's filename. */
  parentFilename?: string;
  /** For a file taken from inside an email attachment: its position inside the email. */
  nestedIndex?: number;
}

/** Which part of a split source a record is: part `index` of `total`, counted from 1. */
export interface RecordPart {
  index: number;
  total: number;
}

/** How an email thread was reduced before it became paragraphs. */
export interface RecordEmailSummary {
  messageCount: number;
  removedRepeatedParagraphs: number;
  removedQuotedLines: number;
}

export interface Paragraph {
  /** Immutable paragraph anchor, e.g. P-01. */
  id: string;
  index: number;
  text: string;
  textHash: string;
}

export interface ResponsiveRecord {
  recordId: string;
  issueKey: string;
  title: string;
  custodianLabel?: string;
  sourceType: SourceType;
  sourceRef: string;
  sourceTitle?: string;
  sourceUrl?: string;
  importedAt: string;
  importedBy: string;
  /** UTF-8 byte length of the raw text as received. */
  byteLength: number;
  sourceHash: string;
  paragraphs: Paragraph[];
  attachment?: RecordAttachment;
  email?: RecordEmailSummary;
  /** Present when a long file was saved as several records. */
  part?: RecordPart;
}

export interface RecordSummary {
  recordId: string;
  title: string;
  sourceType: SourceType;
  sourceHash: string;
  paragraphCount: number;
}

// ---------------------------------------------------------------------------
// PII Radar
// ---------------------------------------------------------------------------

export type PiiType = 'SSN' | 'PAYMENT_CARD' | 'EMAIL' | 'PHONE' | 'STREET_ADDRESS' | 'ACCOUNT_NUMBER';
export type PiiFindingStatus = 'DETECTED' | 'CONVERTED_TO_REDACTION' | 'DISMISSED' | 'COVERED_BY_REDACTION';

export interface PiiFinding {
  id: string;
  recordId: string;
  paragraphId: string;
  piiType: PiiType;
  exactQuote: string;
  startOffset: number;
  endOffset: number;
  suggestedExemptionCode: ExemptionCode;
  status: PiiFindingStatus;
  resolvedBy?: string;
  resolvedAt?: string;
  dismissalNote?: string;
  coveredByRedactionId?: string;
  resolutionNote?: string;
}

// ---------------------------------------------------------------------------
// Redactions
// ---------------------------------------------------------------------------

/**
 * SAMPLE_PROPOSAL marks seeded demo proposals; only the agent's own propose action creates ROVO_AGENT,
 * and only the in-app AI review creates AI_REVIEW. Both go through the shared propose guard.
 */
export type RedactionSource = 'OFFICER_MANUAL' | 'PII_RADAR' | 'ROVO_AGENT' | 'SAMPLE_PROPOSAL' | 'AI_REVIEW';

/** The two AI paths that may propose (never decide) a redaction. */
export type ProposalSource = Extract<RedactionSource, 'ROVO_AGENT' | 'AI_REVIEW'>;
export type HumanDecision = 'PENDING' | 'UPHELD' | 'REJECTED' | 'SUPERSEDED';

export interface RedactionItem {
  id: string;
  issueKey: string;
  recordId: string;
  paragraphId: string;
  exactQuote: string;
  startOffset: number;
  endOffset: number;
  exemptionCode: ExemptionCode;
  rationale: string;
  source: RedactionSource;
  humanDecision: HumanDecision;
  proposedBy: string;
  proposedAt: string;
  decidedBy?: string;
  decidedAt?: string;
  decisionNote?: string;
  sourceFindingId?: string;
  supersededByRedactionId?: string;
}

// ---------------------------------------------------------------------------
// Statutory clock inputs
// ---------------------------------------------------------------------------

export interface HoldInterval {
  id: string;
  startedOn: string;
  resumedOn: string | null;
  reason: string;
  actorAccountId: string;
}

export interface StatutoryExtension {
  id: string;
  addedBusinessDays: number;
  statutoryBasis: string;
  grantedOn: string;
  actorAccountId: string;
}

export interface NoResponsiveRecordsDetermination {
  signed: boolean;
  rationale: string;
  officerAccountId: string;
  signedAt: string;
}

// ---------------------------------------------------------------------------
// Case
// ---------------------------------------------------------------------------

export interface PrrCase {
  issueKey: string;
  requestTitle: string;
  requesterLabel?: string;
  status: CaseStatus;
  revision: number;
  /** IANA time zone of the agency, e.g. America/Chicago. */
  timeZone: string;
  receivedOn: string;
  baseBusinessDays: number;
  useFederalHolidays: boolean;
  customHolidays: string[];
  holds: HoldInterval[];
  extensions: StatutoryExtension[];
  records: RecordSummary[];
  noResponsiveRecordsDetermination: NoResponsiveRecordsDetermination | null;
  createdAt: string;
  createdBy: string;
  finalizedAt: string | null;
  finalizedOn: string | null;
  officerAccountId: string | null;
  isDemo: boolean;
  demoSeedId: string | null;
  /** Set when a released case moves to CLOSED after its Jira issue reaches a done status. */
  closedAt?: string;
}

// ---------------------------------------------------------------------------
// Precedents & conflicts
// ---------------------------------------------------------------------------

export type PrecedentDisposition = 'UPHELD_REDACTION' | 'RELEASED_UNREDACTED';

export interface PrecedentEntry {
  id: string;
  fingerprint: string;
  disposition: PrecedentDisposition;
  caseKey: string;
  releasedAt: string;
  exemptionCode?: ExemptionCode;
  rationale?: string;
  wordCount: number;
  /** Present only for RELEASED_UNREDACTED entries. */
  normalizedText?: string;
}

export type ConflictType = 'WAIVER_WARNING' | 'CONSISTENCY_CONFLICT';

export interface PrecedentConflict {
  id: string;
  type: ConflictType;
  status: 'ACTIVE' | 'RESOLVED';
  caseKey: string;
  recordId: string;
  paragraphId: string;
  startOffset: number;
  endOffset: number;
  redactionId?: string;
  precedentCaseKey: string;
  precedentFingerprint: string;
  precedentExemptionCode?: ExemptionCode;
  detectedAt: string;
  resolvedAt?: string;
  acknowledged: boolean;
  acknowledgmentNote?: string;
  acknowledgedBy?: string;
  acknowledgedAt?: string;
}

// ---------------------------------------------------------------------------
// Clock
// ---------------------------------------------------------------------------

export type ClockStatus = 'ON_TRACK' | 'DUE_SOON' | 'OVERDUE' | 'ON_HOLD' | 'COMPLETED';

export interface ClockSnapshot {
  asOfDate: string;
  receivedOn: string;
  baseBusinessDays: number;
  extensionBusinessDays: number;
  totalAllowedBusinessDays: number;
  elapsedBusinessDays: number;
  pausedBusinessDays: number;
  remainingBusinessDays: number;
  effectiveDueDate: string;
  status: ClockStatus;
}

// ---------------------------------------------------------------------------
// Closure gate
// ---------------------------------------------------------------------------

export type GateId =
  | 'RECORDS_OR_DETERMINATION'
  | 'PII_RADAR_RESOLVED'
  | 'PROPOSALS_DECIDED'
  | 'CONFLICTS_ACKNOWLEDGED'
  | 'NO_ACTIVE_HOLD'
  | 'RECEIPT_SEALED_AND_VALID';

export interface GateCheckResult {
  id: GateId;
  passed: boolean;
  reason: string;
  blockingCount: number;
}

export interface ClosureGateEvaluation {
  passed: boolean;
  preReleasePassed: boolean;
  gates: GateCheckResult[];
  blockingSummary: string;
}

// ---------------------------------------------------------------------------
// Receipt
// ---------------------------------------------------------------------------

export interface ReceiptRecordEntry {
  recordId: string;
  title: string;
  sourceType: SourceType;
  sourceHash: string;
  paragraphCount: number;
}

export interface ReceiptUpheldRedactionEntry {
  id: string;
  recordId: string;
  paragraphId: string;
  exemptionCode: ExemptionCode;
  startOffset: number;
  endOffset: number;
  /** HMAC-SHA-256 of the exact quote under the installation key; never the raw quote. */
  quoteHash: string;
  rationale: string;
  decidedBy: string | null;
  decidedAt: string | null;
}

export interface ReceiptConflictAcknowledgment {
  conflictId: string;
  type: ConflictType;
  acknowledgedBy: string | null;
  acknowledgedAt: string | null;
  acknowledgmentNote: string | null;
}

export interface ReceiptPayload {
  schemaVersion: 1;
  hashAlgorithm: 'SHA-256';
  quoteDigestAlgorithm: 'HMAC-SHA-256';
  canonicalization: 'prr-canonical-json-v1';
  issueKey: string;
  requestTitle: string;
  receivedOn: string;
  finalizedAt: string;
  officerAccountId: string;
  statutoryClockSnapshot: ClockSnapshot;
  records: ReceiptRecordEntry[];
  upheldRedactions: ReceiptUpheldRedactionEntry[];
  rejectedRedactionsCount: number;
  conflictAcknowledgments: ReceiptConflictAcknowledgment[];
  redactedOutputHash: string;
}

export type DeliveryChannel = 'CONFLUENCE_PAGE' | 'JIRA_COMMENT_FALLBACK';

export interface ReleaseDelivery {
  channel: DeliveryChannel;
  /** Confluence page id or Jira comment id. */
  ref: string;
  /** Confluence page link; null for Jira comments. */
  url: string | null;
  deliveredAt: string;
  deliveredBy: string;
  fallbackReason: 'CONFLUENCE_UNAVAILABLE' | 'CONFLUENCE_PUBLISH_FAILED' | 'OFFICER_SELECTED_JIRA' | null;
}

/** A short-lived marker that one caller is publishing the deliverable. */
export interface ReleaseDeliveryClaim {
  by: string;
  at: string;
  token: string;
}

/**
 * Delivery metadata sits outside payload and canonicalJson, so recording it
 * never changes the sealed digest.
 */
export interface ReleaseReceipt {
  issueKey: string;
  sha256: string;
  canonicalJson: string;
  payload: ReceiptPayload;
  sealedAt: string;
  /** Legacy delivery fields, still read for older receipts. */
  deliveryChannel?: DeliveryChannel;
  deliveryRef?: string;
  delivery?: ReleaseDelivery;
  deliveryClaim?: ReleaseDeliveryClaim;
}

// ---------------------------------------------------------------------------
// Aggregates & storage shapes
// ---------------------------------------------------------------------------

export interface CaseBundle {
  case: PrrCase;
  records: ResponsiveRecord[];
  findings: PiiFinding[];
  redactions: RedactionItem[];
  conflicts: PrecedentConflict[];
  receipt: ReleaseReceipt | null;
}

/** Stored value shape for per-record findings/redactions and per-case conflicts. */
export interface VersionedList<T> {
  revision: number;
  items: T[];
}

export interface DemoIndex {
  seededAt: string;
  entries: Array<{ demoSeedId: string; issueKey: string }>;
}

/** Written by the workflow validator when it runs for a tracked case, or by the attach action. Per project. */
export interface GateSeenMarker {
  lastSeenAt: string;
  transitionId?: string;
  attachedByApp?: boolean;
}

/** Written when Jira let a tracked case reach a done status although the closure gates block it. Per project. */
export interface GateMissingMarker {
  detectedAt: string;
  issueKey: string;
}

/** SEEN: the validator ran here. NOT_SEEN: no evidence yet. MISSING: Jira closed a blocked case. */
export type GateAttachment = 'SEEN' | 'NOT_SEEN' | 'MISSING';

/** Agent proposal refusals that are counted per record (never the quote, rationale or caller). */
export type RefusalCode = 'NON_VERBATIM_QUOTE' | 'EMPTY_QUOTE' | 'INVALID_EXEMPTION_CODE' | 'PARAGRAPH_NOT_FOUND';

export const REFUSAL_CODES: readonly RefusalCode[] = Object.freeze([
  'NON_VERBATIM_QUOTE',
  'EMPTY_QUOTE',
  'INVALID_EXEMPTION_CODE',
  'PARAGRAPH_NOT_FOUND'
]);

/**
 * Stored at `prr:refusals:{issueKey}:{recordId}`. `total` and `byCode` count the agent's
 * refusals only; `aiDropped` counts in-app AI review drops by the same codes, so the two
 * paths never blur.
 */
export interface RefusalCounter {
  total: number;
  byCode: Partial<Record<RefusalCode, number>>;
  aiDropped?: Partial<Record<RefusalCode, number>>;
}

/**
 * What the workbench shows per record: quote not exact (incl. empty) vs. wrong paragraph or code,
 * for the agent (`quote`, `other`) and for the in-app AI review (`aiQuote`, `aiOther`, only when non-zero).
 */
export interface RecordRefusals {
  quote: number;
  other: number;
  aiQuote?: number;
  aiOther?: number;
}

// ---------------------------------------------------------------------------
// In-app AI review jobs
// ---------------------------------------------------------------------------

export type AiReviewStatus = 'QUEUED' | 'RUNNING' | 'DONE' | 'FAILED';

export type AiReviewFailureCode =
  | 'MODEL_UNAVAILABLE'
  | 'MODEL_BLOCKED'
  | 'MODEL_OUTPUT_INVALID'
  | 'CASE_LOCKED'
  | 'AI_DAILY_CAP_REACHED'
  | 'JOB_TIMED_OUT'
  | 'INTERNAL_ERROR';

/** Stored at `prr:aijob:{issueKey}:{jobId}`. Holds counts and ids only, never record text. */
export interface AiReviewJob {
  jobId: string;
  issueKey: string;
  recordIds: string[];
  status: AiReviewStatus;
  groupsTotal: number;
  groupsDone: number;
  /** Record whose paragraphs are being reviewed now (used for the title when reviewing all records). */
  currentRecordId?: string;
  paragraphFrom: number;
  paragraphTo: number;
  paragraphTotal: number;
  proposed: number;
  dropped: number;
  /** Records answered from the rerun cache without a model call. */
  cachedRecords: number;
  modelId?: string;
  promptVersion: number;
  startedBy: string;
  startedAt: string;
  updatedAt: string;
  failureCode?: AiReviewFailureCode;
}

/** One model suggestion after the shape check (the guard decides what becomes a proposal). */
export interface AiCandidate {
  paragraphId: string;
  exactQuote: string;
  exemptionCode: string;
  rationale: string;
  confidence: number;
}

/**
 * Stored at `prr:aicache:{issueKey}:{recordId}`: the candidates the guard accepted for one
 * record version, so an unchanged rerun makes no model call. No record text beyond the quotes.
 */
export interface AiReviewCache {
  contentHash: string;
  promptVersion: number;
  modelId: string;
  candidates: AiCandidate[];
}

/** Stored at `prr:aicap:{yyyy-mm-dd UTC}`. */
export interface AiDailyCap {
  calls: number;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type DomainErrorCode =
  | 'INVALID_CASE_TRANSITION'
  | 'INVALID_DATE'
  | 'INVALID_CLOCK_CONFIG'
  | 'INVALID_HOLD'
  | 'INVALID_EXTENSION'
  | 'INVALID_EXEMPTION_CODE'
  | 'RATIONALE_TOO_SHORT'
  | 'ACK_NOTE_TOO_SHORT'
  | 'CANONICAL_JSON_UNSUPPORTED_VALUE'
  | 'INVALID_KVS_KEY'
  | 'INVALID_KVS_VALUE'
  | 'KVS_VALUE_TOO_LARGE'
  | 'KVS_KEY_ALREADY_EXISTS'
  | 'KVS_BATCH_PARTIAL_FAILURE'
  | 'KVS_PAGINATION_LIMIT_EXCEEDED'
  | 'KVS_REVISION_CONFLICT'
  | 'RECORD_EXCEEDS_100KB_LIMIT'
  | 'EMPTY_RECORD'
  | 'RATIONALE_CONTAINS_QUOTE'
  | 'INVALID_TIME_ZONE'
  | 'INVALID_HASH_KEY'
  | 'INVALID_ARGUMENT';

export class DomainError extends Error {
  readonly code: DomainErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: DomainErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

export function isDomainError(err: unknown, code?: DomainErrorCode): err is DomainError {
  return err instanceof DomainError && (code === undefined || err.code === code);
}
