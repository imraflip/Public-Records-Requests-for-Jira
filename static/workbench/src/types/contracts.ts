/**
 * Browser-safe TypeScript contracts mirroring the Forge backend resolver DTOs
 * and statutory exemption catalog for Public Records Requests for Jira.
 */

export type CaseStatus =
  | 'INTAKE'
  | 'GATHERING'
  | 'REVIEWING'
  | 'ON_HOLD'
  | 'READY_FOR_RELEASE'
  | 'RELEASED'
  | 'CLOSED';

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

export type SourceType = 'CONFLUENCE_PAGE' | 'JIRA_ISSUE_THREAD' | 'STRUCTURED_PASTE' | 'EMAIL_PASTE' | 'JIRA_ATTACHMENT';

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

/** Which part of a split file a record is, counted from 1. */
export interface RecordPart {
  index: number;
  total: number;
}

export interface RecordEmailSummary {
  messageCount: number;
  removedRepeatedParagraphs: number;
  removedQuotedLines: number;
}

export type PiiType = 'SSN' | 'PAYMENT_CARD' | 'EMAIL' | 'PHONE' | 'STREET_ADDRESS' | 'ACCOUNT_NUMBER';
export type PiiFindingStatus = 'DETECTED' | 'CONVERTED_TO_REDACTION' | 'DISMISSED' | 'COVERED_BY_REDACTION';

export type RedactionSource = 'OFFICER_MANUAL' | 'PII_RADAR' | 'ROVO_AGENT' | 'SAMPLE_PROPOSAL' | 'AI_REVIEW';

/** SEEN: the gate ran in this project. NOT_SEEN: no evidence yet. MISSING: Jira closed a blocked case. */
export type GateAttachment = 'SEEN' | 'NOT_SEEN' | 'MISSING';
export type HumanDecision = 'PENDING' | 'UPHELD' | 'REJECTED' | 'SUPERSEDED';

export type ConflictType = 'WAIVER_WARNING' | 'CONSISTENCY_CONFLICT';
export type ClockStatus = 'ON_TRACK' | 'DUE_SOON' | 'OVERDUE' | 'ON_HOLD' | 'COMPLETED';

export type GateId =
  | 'RECORDS_OR_DETERMINATION'
  | 'PII_RADAR_RESOLVED'
  | 'PROPOSALS_DECIDED'
  | 'CONFLICTS_ACKNOWLEDGED'
  | 'NO_ACTIVE_HOLD'
  | 'RECEIPT_SEALED_AND_VALID';

export interface ExemptionDefinition {
  readonly code: ExemptionCode;
  readonly title: string;
  readonly scope: string;
  readonly defaultPiiTypes: readonly PiiType[];
}

export const EXEMPTION_CATALOG: readonly ExemptionDefinition[] = Object.freeze([
  {
    code: 'b(1)',
    title: 'Classified National Defense / Foreign Policy',
    scope: 'Properly classified sensitive security information',
    defaultPiiTypes: []
  },
  {
    code: 'b(2)',
    title: 'Internal Personnel Rules & Practices',
    scope: 'Solely internal agency personnel rules',
    defaultPiiTypes: []
  },
  {
    code: 'b(3)',
    title: 'Exempted by Separate Statute',
    scope: 'Information barred from disclosure by specific statute',
    defaultPiiTypes: []
  },
  {
    code: 'b(4)',
    title: 'Trade Secrets & Commercial/Financial',
    scope: 'Confidential commercial/financial data, vendor pricing, commercial or vendor account/routing numbers (use b(6) for personal financial accounts)',
    defaultPiiTypes: ['ACCOUNT_NUMBER']
  },
  {
    code: 'b(5)',
    title: 'Inter-/Intra-Agency Privileged Memoranda',
    scope: 'Deliberative process, attorney-client, attorney work product',
    defaultPiiTypes: []
  },
  {
    code: 'b(6)',
    title: 'Personal Privacy',
    scope: 'Personnel, medical, or personal privacy files — including personal financial account numbers — whose disclosure invades personal privacy',
    defaultPiiTypes: ['SSN', 'PAYMENT_CARD', 'EMAIL', 'PHONE', 'STREET_ADDRESS']
  },
  {
    code: 'b(7)(A)',
    title: 'Law Enforcement — Pending Proceedings',
    scope: 'Could reasonably interfere with active enforcement proceedings',
    defaultPiiTypes: []
  },
  {
    code: 'b(7)(C)',
    title: 'Law Enforcement — Personal Privacy',
    scope: 'Law enforcement records creating unwarranted invasion of privacy',
    defaultPiiTypes: []
  },
  {
    code: 'b(7)(E)',
    title: 'Law Enforcement — Techniques & Procedures',
    scope: 'Investigative techniques, tactical procedures, or guidelines',
    defaultPiiTypes: []
  },
  {
    code: 'STATE-PII',
    title: 'State/Municipal Privacy Statute',
    scope: 'Local statutory personal identifier protection',
    defaultPiiTypes: []
  }
]);

export const MIN_RATIONALE_LENGTH = 12;
export const MIN_ACK_NOTE_LENGTH = 10;
export const MAX_RECORD_BYTES = 102_400;

export function getExemptionTitle(code: ExemptionCode): string {
  const found = EXEMPTION_CATALOG.find((item) => item.code === code);
  return found ? found.title : code;
}

export function isSealedStatus(status: CaseStatus): boolean {
  return status === 'RELEASED' || status === 'CLOSED';
}

export interface Paragraph {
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
  byteLength: number;
  sourceHash: string;
  paragraphs: Paragraph[];
  attachment?: RecordAttachment;
  email?: RecordEmailSummary;
  part?: RecordPart;
}

export interface RecordSummary {
  recordId: string;
  title: string;
  sourceType: SourceType;
  sourceHash: string;
  paragraphCount: number;
}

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

export interface PrrCase {
  issueKey: string;
  requestTitle: string;
  requesterLabel?: string;
  status: CaseStatus;
  revision: number;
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
}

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

export type DeliveryChannel = 'CONFLUENCE_PAGE' | 'JIRA_COMMENT_FALLBACK';
export type DeliveryFallbackReason = 'CONFLUENCE_UNAVAILABLE' | 'CONFLUENCE_PUBLISH_FAILED' | 'OFFICER_SELECTED_JIRA';

export interface ReleaseDelivery {
  channel: DeliveryChannel;
  ref: string;
  url: string | null;
  deliveredAt: string;
  deliveredBy: string;
  fallbackReason: DeliveryFallbackReason | null;
}

export interface ReceiptView {
  sha256: string;
  sealedAt: string;
  deliveryChannel?: DeliveryChannel;
  deliveryRef?: string;
  /** Present once the release package has been delivered. */
  delivery?: ReleaseDelivery;
}

export interface CaseBundleView {
  case: PrrCase;
  records: ResponsiveRecord[];
  findings: PiiFinding[];
  redactions: RedactionItem[];
  conflicts: PrecedentConflict[];
  clock: ClockSnapshot;
  gates: ClosureGateEvaluation;
  receipt: ReceiptView | null;
  revision: number;
  gateAttachment?: GateAttachment;
  /** Refused agent suggestions per record ID, non-zero only. Editors only. */
  refusals?: Record<string, RecordRefusals>;
}

/** Quote not exact (including empty) vs. wrong paragraph or exemption code; AI review drops only when non-zero. */
export interface RecordRefusals {
  quote: number;
  other: number;
  aiQuote?: number;
  aiOther?: number;
}

export type AiReviewStatus = 'QUEUED' | 'RUNNING' | 'DONE' | 'FAILED';

export type AiReviewFailureCode =
  | 'MODEL_UNAVAILABLE'
  | 'MODEL_BLOCKED'
  | 'MODEL_OUTPUT_INVALID'
  | 'CASE_LOCKED'
  | 'AI_DAILY_CAP_REACHED'
  | 'JOB_TIMED_OUT'
  | 'INTERNAL_ERROR';

/** One in-app AI review job: counts and ids only, never record text. */
export interface AiReviewJob {
  jobId: string;
  issueKey: string;
  recordIds: string[];
  status: AiReviewStatus;
  groupsTotal: number;
  groupsDone: number;
  currentRecordId?: string;
  paragraphFrom: number;
  paragraphTo: number;
  paragraphTotal: number;
  proposed: number;
  dropped: number;
  cachedRecords: number;
  modelId?: string;
  promptVersion: number;
  startedBy: string;
  startedAt: string;
  updatedAt: string;
  failureCode?: AiReviewFailureCode;
}

export interface CaseSummaryView {
  tracked: true;
  issueKey: string;
  requestTitle: string;
  status: CaseStatus;
  clock: ClockSnapshot;
  counts: {
    piiUnresolved: number;
    pendingProposals: number;
    activeConflicts: number;
    records: number;
  };
  gates: ClosureGateEvaluation;
  sealed: boolean;
  isDemo: boolean;
  canEdit: boolean;
  gateAttachment?: GateAttachment;
  /** Jira administrators may attach or remove the closure gate. */
  canManageGate?: boolean;
}

export type CaseSummaryResponse = CaseSummaryView | { tracked: false };

export type ConfluenceAvailability =
  | { available: true }
  | { available: false; reason: 'NOT_INSTALLED' | 'UNAUTHORIZED' | 'FORBIDDEN' | 'NOT_FOUND' | 'ERROR' };

export interface ConfluenceSpace {
  id: string;
  key: string;
  name: string;
}

export interface ConfluencePageRef {
  id: string;
  title: string;
  spaceId: string;
}

export interface ConfluenceListing<T> {
  available: boolean;
  items: T[];
  nextCursor: string | null;
}

export interface WorkspaceBootstrap {
  projectKey: string | null;
  currentUser: { accountId: string; displayName: string | null; timeZone: string | null };
  permissions: { canEdit: boolean; canCreate: boolean; canManageGate?: boolean };
  confluence: ConfluenceAvailability;
  cases: CaseSummaryView[];
  demo: { seeded: boolean; entries: Array<{ demoSeedId: string; issueKey: string }> };
}

export interface IngestResult {
  recordId: string;
  /** Every saved record: one, or one per part of a long file. */
  recordIds: string[];
  paragraphCount: number;
  findingsCount: number;
  activeConflicts: number;
  view: CaseBundleView;
}

export interface SeedResult {
  entries: Array<{ demoSeedId: string; issueKey: string }>;
  created: number;
  reused: number;
  rebuilt: number;
}

export interface ResetResult {
  removedCases: number;
  deletedIssues: number;
  archivedIssues: number;
}

export type ResolverResult<T> =
  | { ok: true; data: T }
  | { ok: false; errorCode: string; message: string; details?: Record<string, unknown> };

export type IngestSourcePayload =
  | { type: 'STRUCTURED_PASTE'; title: string; custodianLabel?: string; rawText: string }
  | { type: 'EMAIL_PASTE'; title?: string; rawText: string; format: 'PASTE' | 'EML'; filename?: string }
  | { type: 'JIRA_ISSUE_THREAD'; sourceIssueKey: string }
  | { type: 'JIRA_ATTACHMENT'; sourceIssueKey: string; attachmentId: string; nestedIndex?: number; title?: string }
  | { type: 'CONFLUENCE_PAGE'; pageId: string };

/** One preview card: an email message, or the whole text of a plain file. */
export interface IngestPreviewMessage {
  from?: string;
  to?: string;
  cc?: string;
  sent?: string;
  subject?: string;
  /** The saved header paragraph (`Message 1 | From: ...`); null for sources that are not email. */
  headerParagraph: string | null;
  paragraphs: string[];
}

/** One record of a file that will be saved as several. `start.paragraph` is -1 when the part starts at the card's header. */
export interface IngestPreviewPart {
  index: number;
  total: number;
  title: string;
  paragraphCount: number;
  normalizedBytes: number;
  start: { card: number; paragraph: number };
}

export interface IngestPreview {
  title: string;
  messages: IngestPreviewMessage[];
  removedRepeatedParagraphs: number;
  removedQuotedLines: number;
  normalizedBytes: number;
  paragraphCount: number;
  /** One entry per record when the file will be saved as several records; empty otherwise. */
  parts: IngestPreviewPart[];
}

/** A file inside an email attachment, listed under it. */
export interface NestedAttachmentItem {
  parentId: string;
  index: number;
  filename: string;
  mimeType: string;
  size: number;
  supported: boolean;
  refusal: string | null;
}

export interface IssueAttachmentItem {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
  created: string;
  authorDisplayName: string;
  supported: boolean;
  /** Why the file cannot be imported; null when it can. */
  refusal: string | null;
  /** Files inside an email attachment (one level). */
  children?: NestedAttachmentItem[];
  /** Shown instead of the children when they were not read for this list. */
  childrenNote?: string;
}

/** Largest attachment, dropped `.eml` or pasted email the server reads. */
export const MAX_SOURCE_FILE_BYTES = 2_097_152;
/**
 * Largest text the browser sends in one call: a resolver request is capped at 500 KB,
 * so a bigger dropped file must be attached to the issue and imported from there.
 */
export const MAX_BROWSER_SEND_BYTES = 450_000;

export interface CreateCasePayload {
  mode: 'CREATE_ISSUE' | 'EXISTING_ISSUE';
  requestTitle: string;
  requesterLabel?: string;
  receivedOn?: string;
  timeZone?: string;
  baseBusinessDays?: number;
  useFederalHolidays?: boolean;
  customHolidays?: string[];
  issueKey?: string;
}

// ---------------------------------------------------------------------------
// Closure gate, transitions & release deliverables
// ---------------------------------------------------------------------------

export interface IssueTransition {
  id: string;
  name: string;
  toStatusName: string;
}

export interface ExecuteTransitionResult {
  executed: true;
  caseStatus: CaseStatus | null;
  gateAttachment?: GateAttachment;
}

export interface GateAttachPlan {
  issueKey: string;
  projectKey: string;
  projectName: string;
  workflow: { id: string; name: string; versionId: string; versionNumber: number; teamManaged: boolean };
  transitions: Array<{ id: string; name: string; toStatusName: string; hasGate: boolean }>;
  otherGatedTransitions: Array<{ id: string; name: string }>;
  otherProjects: Array<{ key: string; name: string }>;
  otherProjectsMore: number;
  attachable: boolean;
  removable: boolean;
  blockedReason: string | null;
}

export interface GateChangeResult {
  changedTransitions: number;
  gateAttachment: GateAttachment;
  plan: GateAttachPlan | null;
}

export interface GateChangePayload {
  issueKey: string;
  workflowId: string;
  versionId: string;
  versionNumber: number;
}

export type DeliveryRequest = { channel: 'CONFLUENCE_PAGE'; spaceId: string } | { channel: 'JIRA_COMMENT' };

export interface FinalizeReleaseResult {
  view: CaseBundleView;
  sealed: 'NEWLY_SEALED' | 'ALREADY_SEALED';
  precedentsIndexed: number;
  delivery: ReleaseDelivery | null;
  deliveryError: { errorCode: string; message: string } | null;
}

export interface ReceiptVerification {
  valid: boolean;
  storedPayloadIntact: boolean;
  stateMatchesReceipt: boolean;
  expectedSha256: string | null;
  actualSha256: string | null;
}

export interface VerifyReceiptResult {
  verification: ReceiptVerification;
  gates: ClosureGateEvaluation;
  checkedAt: string;
}

export interface ReleasePacket {
  fileName: string;
  html: string;
  sha256: string;
  byteLength: number;
}

export interface CaseClosureSync {
  status: CaseStatus;
  changed: boolean;
  gateAttachment?: GateAttachment;
}

export interface UntrackCaseResult {
  issueKey: string;
  deletedKeys: number;
}
