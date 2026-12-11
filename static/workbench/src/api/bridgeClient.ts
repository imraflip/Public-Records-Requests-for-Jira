/**
 * Typed Custom UI bridge wrapper over @forge/bridge with a strict standalone
 * preview store activated ONLY when running outside a Forge host iframe.
 * Inside Jira Cloud, every resolver call goes directly to the Forge backend
 * and never masks real backend or permission errors.
 */
import type {
  AiReviewJob,
  CaseBundleView,
  CaseStatus,
  CaseSummaryResponse,
  CaseSummaryView,
  ClockSnapshot,
  ClosureGateEvaluation,
  ConfluenceAvailability,
  ConfluenceListing,
  ConfluencePageRef,
  ConfluenceSpace,
  CaseClosureSync,
  CreateCasePayload,
  DeliveryRequest,
  ExecuteTransitionResult,
  ExemptionCode,
  FinalizeReleaseResult,
  GateCheckResult,
  HoldInterval,
  IngestPreview,
  IngestPreviewMessage,
  IngestResult,
  IngestSourcePayload,
  IssueAttachmentItem,
  IssueTransition,
  PiiFinding,
  PiiType,
  PrecedentConflict,
  PrrCase,
  RedactionItem,
  ReleaseDelivery,
  ReleasePacket,
  ResetResult,
  ResolverResult,
  ResponsiveRecord,
  SeedResult,
  UntrackCaseResult,
  GateAttachment,
  GateAttachPlan,
  GateChangePayload,
  GateChangeResult,
  VerifyReceiptResult,
  WorkspaceBootstrap
} from '../types/contracts';
import {
  MAX_RECORD_BYTES,
  MAX_SOURCE_FILE_BYTES,
  MIN_ACK_NOTE_LENGTH,
  MIN_RATIONALE_LENGTH,
  isSealedStatus
} from '../types/contracts';
import {
  checkClientQuoteLeak,
  collectSensitiveQuotes,
  computeUpheldSpans,
  projectRedactedRecord,
  sanitizeText,
  utf8ByteLength
} from '../utils/redactionProjection';
import {
  STANDALONE_DEMO_EMAIL_THREAD,
  previewMessagesStandalone,
  readEmlStandalone,
  recordParagraphsStandalone,
  splitEmailThreadStandalone
} from './standaloneEmail';
import { type StandalonePartItem, partTitleStandalone, splitIntoPartsStandalone } from './standaloneParts';

export const WORKBENCH_MODULE_KEY = 'prr-workbench-project-page';
export const ISSUE_PANEL_MODULE_KEY = 'prr-issue-compliance-panel';
export const ROVO_AGENT_KEY = 'prr-officer-agent';
export const ROVO_AGENT_NAME = 'Public Records Officer';
export const REVISION_CONFLICT_MESSAGE =
  'This case changed since you loaded it. Reload the case and try again.';
export const HOST_CONNECTION_ERROR_MESSAGE =
  'Unable to connect to Jira. Reload the page.';

export class HostConnectionError extends Error {
  readonly detail: string;

  constructor(message: string, detail: string) {
    super(message);
    this.name = 'HostConnectionError';
    this.detail = detail;
  }
}

export interface HostContext {
  mode: 'forge' | 'standalone';
  moduleKey: string;
  projectKey: string | null;
  issueKey: string | null;
  siteUrl: string | null;
  timeZone: string | null;
}

interface RawForgeContext {
  moduleKey?: string;
  siteUrl?: string;
  timezone?: string;
  extension?: {
    project?: { key?: string };
    issue?: { key?: string };
  };
}

type ForgeBridgeModule = typeof import('@forge/bridge');

let detectedMode: 'forge' | 'standalone' | null = null;
let bridgePromise: Promise<ForgeBridgeModule> | null = null;

function loadForgeBridge(): Promise<ForgeBridgeModule> {
  if (!bridgePromise) {
    bridgePromise = import('@forge/bridge').catch((err) => {
      bridgePromise = null;
      throw err;
    });
  }
  return bridgePromise;
}

function readSearchParams(): URLSearchParams {
  if (typeof window === 'undefined') {
    return new URLSearchParams();
  }
  return new URLSearchParams(window.location.search);
}

function isTopLevelWindow(): boolean {
  if (typeof window === 'undefined') {
    return true;
  }
  try {
    return window.self === window.top;
  } catch {
    return false;
  }
}

export async function getHostContext(): Promise<HostContext> {
  if (!isTopLevelWindow()) {
    detectedMode = 'forge';
    let raw: RawForgeContext;
    try {
      const { view } = await loadForgeBridge();
      raw = (await view.getContext()) as unknown as RawForgeContext;
    } catch (err) {
      const detail =
        err instanceof Error && err.message.trim().length > 0
          ? err.message.trim()
          : 'Unable to establish a connection with the Forge Custom UI bridge.';
      throw new HostConnectionError(HOST_CONNECTION_ERROR_MESSAGE, detail);
    }

    if (!raw || typeof raw.moduleKey !== 'string' || raw.moduleKey.trim().length === 0) {
      throw new HostConnectionError(
        HOST_CONNECTION_ERROR_MESSAGE,
        'The Jira host context did not include a valid moduleKey.'
      );
    }

    return {
      mode: 'forge',
      moduleKey: raw.moduleKey,
      projectKey: raw.extension?.project?.key ?? null,
      issueKey: raw.extension?.issue?.key ?? null,
      siteUrl: raw.siteUrl ?? null,
      timeZone: raw.timezone ?? null
    };
  }

  const params = readSearchParams();
  detectedMode = 'standalone';
  const viewParam = params.get('view');
  const isIssuePanel = viewParam === 'issuePanel' || viewParam === ISSUE_PANEL_MODULE_KEY;
  const issueKeyParam = params.get('issueKey');
  const defaultIssueKey = isIssuePanel
    ? issueKeyParam ?? (params.get('tracked') === 'false' ? 'PRR-99' : 'PRR-2')
    : issueKeyParam;

  return {
    mode: 'standalone',
    moduleKey: isIssuePanel ? ISSUE_PANEL_MODULE_KEY : WORKBENCH_MODULE_KEY,
    projectKey: params.get('projectKey') ?? 'PRR',
    issueKey: defaultIssueKey,
    siteUrl: null,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  };
}

export async function navigateToWorkbench(
  projectKey: string | null,
  issueKey: string | null
): Promise<void> {
  if (issueKey) {
    try {
      window.sessionStorage.setItem('prr:preferredIssueKey', issueKey);
    } catch {
      // Ignore storage unavailability in sandboxed iframes.
    }
  }

  if (detectedMode === 'forge' || !isTopLevelWindow()) {
    const { NavigationTarget, router } = await loadForgeBridge();
    await router.navigate({
      target: NavigationTarget.Module,
      moduleKey: WORKBENCH_MODULE_KEY,
      ...(projectKey ? { projectKey } : {})
    });
    return;
  }

  if (typeof window !== 'undefined') {
    const next = new URLSearchParams(window.location.search);
    next.delete('view');
    next.delete('tracked');
    if (issueKey) {
      next.set('issueKey', issueKey);
    }
    const query = next.toString();
    window.location.assign(query ? `${window.location.pathname}?${query}` : window.location.pathname);
  }
}

export function consumePreferredIssueKey(): string | null {
  try {
    const key = window.sessionStorage.getItem('prr:preferredIssueKey');
    if (key) {
      window.sessionStorage.removeItem('prr:preferredIssueKey');
      return key;
    }
  } catch {
    // Ignore storage unavailability.
  }
  return null;
}

export interface OpenRovoResult {
  opened: boolean;
  message?: string;
}

/**
 * Checks whether Rovo is available on the host Jira site.
 * In Forge mode, delegates to `@forge/bridge` `rovo.isEnabled()` inside a safe guard.
 * In standalone preview mode, returns `true` unless `?rovo=false` is present.
 */
export async function isRovoEnabled(): Promise<boolean> {
  if (detectedMode === 'standalone' && isTopLevelWindow()) {
    return readSearchParams().get('rovo') !== 'false';
  }
  if (detectedMode === null && isTopLevelWindow()) {
    return readSearchParams().get('rovo') !== 'false';
  }
  try {
    const { rovo } = await loadForgeBridge();
    if (!rovo || typeof rovo.isEnabled !== 'function') {
      return false;
    }
    return Boolean(await rovo.isEnabled());
  } catch {
    return false;
  }
}

/**
 * Opens the Public Records Officer Rovo agent with a case-scoped prompt.
 * Always guards `rovo.open(...)` behind `await isRovoEnabled()` so Jira sites
 * without Rovo never throw or render broken actions.
 */
export async function openRovoOfficer(prompt: string): Promise<OpenRovoResult> {
  const enabled = await isRovoEnabled();
  if (!enabled) {
    return {
      opened: false,
      message: 'Rovo is not enabled on this Jira site.'
    };
  }

  if (detectedMode === 'standalone' && isTopLevelWindow()) {
    return {
      opened: true,
      message: 'Preview mode: Public Records Officer opens in the Rovo sidebar when running in Jira Cloud.'
    };
  }

  try {
    const { rovo } = await loadForgeBridge();
    if (!rovo || typeof rovo.open !== 'function') {
      return {
        opened: false,
        message: 'Rovo sidebar bridge is unavailable in this host environment.'
      };
    }
    await rovo.open({
      type: 'forge',
      agentKey: ROVO_AGENT_KEY,
      agentName: ROVO_AGENT_NAME,
      prompt
    });
    return { opened: true };
  } catch (err) {
    return {
      opened: false,
      message:
        err instanceof Error && err.message.trim().length > 0
          ? `Unable to open Public Records Officer: ${err.message.trim()}`
          : 'Unable to open Public Records Officer in Rovo.'
    };
  }
}

/**
 * Opens a product URL (for example a published Confluence release page) through
 * the host router, which asks the user before leaving Jira. Never uses window.open.
 */
export async function openProductUrl(url: string): Promise<{ opened: boolean; message?: string }> {
  if (detectedMode === 'standalone' && isTopLevelWindow()) {
    return { opened: false, message: 'Preview mode: the published page opens from Jira Cloud.' };
  }
  try {
    const { router } = await loadForgeBridge();
    await router.open(url);
    return { opened: true };
  } catch (err) {
    return {
      opened: false,
      message: err instanceof Error && err.message.trim().length > 0 ? err.message.trim() : 'The page could not be opened.'
    };
  }
}

// ---------------------------------------------------------------------------
// Core invocation dispatch
// ---------------------------------------------------------------------------

async function callResolver<T>(
  key: string,
  payload: Record<string, unknown> = {}
): Promise<ResolverResult<T>> {
  if (detectedMode === 'standalone' && isTopLevelWindow()) {
    return handleStandaloneResolver<T>(key, payload);
  }

  try {
    const { invoke } = await loadForgeBridge();
    const res = await invoke<ResolverResult<T>>(key, payload);
    if (res && typeof res === 'object' && 'ok' in res) {
      return res;
    }
    return {
      ok: false,
      errorCode: 'INVALID_RESPONSE',
      message: 'The resolver returned an unexpected response shape.'
    };
  } catch (err) {
    return {
      ok: false,
      errorCode: 'BRIDGE_ERROR',
      message: err instanceof Error ? err.message : 'Unable to reach the Forge resolver.'
    };
  }
}

// ---------------------------------------------------------------------------
// Typed Resolver API (strictly consuming the existing backend resolver keys)
// ---------------------------------------------------------------------------

export const prrApi = {
  getWorkspaceBootstrap(): Promise<ResolverResult<WorkspaceBootstrap>> {
    return callResolver<WorkspaceBootstrap>('getWorkspaceBootstrap', {});
  },

  resolveUserDisplayNames(accountIds: string[]): Promise<ResolverResult<{ users: Record<string, string> }>> {
    return callResolver<{ users: Record<string, string> }>('resolveUserDisplayNames', { accountIds });
  },

  createCase(payload: CreateCasePayload): Promise<ResolverResult<CaseBundleView>> {
    return callResolver<CaseBundleView>('createCase', payload as unknown as Record<string, unknown>);
  },

  getCaseBundle(issueKey: string): Promise<ResolverResult<CaseBundleView>> {
    return callResolver<CaseBundleView>('getCaseBundle', { issueKey });
  },

  getCaseSummary(issueKey: string): Promise<ResolverResult<CaseSummaryResponse>> {
    return callResolver<CaseSummaryResponse>('getCaseSummary', { issueKey });
  },

  simulateClosureGate(issueKey: string): Promise<ResolverResult<ClosureGateEvaluation>> {
    return callResolver<ClosureGateEvaluation>('simulateClosureGate', { issueKey });
  },

  ingestRecord(payload: {
    issueKey: string;
    expectedCaseRevision: number;
    source: IngestSourcePayload;
  }): Promise<ResolverResult<IngestResult>> {
    return callResolver<IngestResult>('ingestRecord', payload);
  },

  previewIngestSource(payload: { issueKey: string; source: IngestSourcePayload }): Promise<ResolverResult<IngestPreview>> {
    return callResolver<IngestPreview>('previewIngestSource', payload);
  },

  listIssueAttachments(payload: { caseIssueKey: string; sourceIssueKey: string }): Promise<ResolverResult<{ items: IssueAttachmentItem[] }>> {
    return callResolver<{ items: IssueAttachmentItem[] }>('listIssueAttachments', payload);
  },

  rescanPii(payload: {
    issueKey: string;
    expectedCaseRevision: number;
    recordId: string;
  }): Promise<ResolverResult<CaseBundleView>> {
    return callResolver<CaseBundleView>('rescanPii', payload);
  },

  resolvePiiFinding(
    payload:
      | {
          issueKey: string;
          expectedCaseRevision: number;
          recordId: string;
          findingId: string;
          action: 'CONVERT';
          exemptionCode?: ExemptionCode;
          rationale: string;
        }
      | {
          issueKey: string;
          expectedCaseRevision: number;
          recordId: string;
          findingId: string;
          action: 'DISMISS';
          dismissalNote: string;
        }
  ): Promise<ResolverResult<CaseBundleView>> {
    return callResolver<CaseBundleView>('resolvePiiFinding', payload);
  },

  createManualRedaction(payload: {
    issueKey: string;
    expectedCaseRevision: number;
    recordId: string;
    paragraphId: string;
    exactQuote: string;
    startOffset?: number;
    exemptionCode: ExemptionCode;
    rationale: string;
  }): Promise<ResolverResult<CaseBundleView>> {
    return callResolver<CaseBundleView>('createManualRedaction', payload);
  },

  decideRedaction(payload: {
    issueKey: string;
    expectedCaseRevision: number;
    recordId: string;
    redactionId: string;
    decision: 'UPHELD' | 'REJECTED';
    exemptionCode?: ExemptionCode;
    rationale?: string;
    decisionNote?: string;
  }): Promise<ResolverResult<CaseBundleView>> {
    return callResolver<CaseBundleView>('decideRedaction', payload);
  },

  acknowledgeConflict(payload: {
    issueKey: string;
    expectedCaseRevision: number;
    conflictId: string;
    note: string;
  }): Promise<ResolverResult<CaseBundleView>> {
    return callResolver<CaseBundleView>('acknowledgeConflict', payload);
  },

  pauseHold(payload: {
    issueKey: string;
    expectedCaseRevision: number;
    reason: string;
  }): Promise<ResolverResult<CaseBundleView>> {
    return callResolver<CaseBundleView>('pauseHold', payload);
  },

  resumeHold(payload: {
    issueKey: string;
    expectedCaseRevision: number;
  }): Promise<ResolverResult<CaseBundleView>> {
    return callResolver<CaseBundleView>('resumeHold', payload);
  },

  grantExtension(payload: {
    issueKey: string;
    expectedCaseRevision: number;
    addedBusinessDays: number;
    statutoryBasis: string;
  }): Promise<ResolverResult<CaseBundleView>> {
    return callResolver<CaseBundleView>('grantExtension', payload);
  },

  signNoResponsiveRecords(payload: {
    issueKey: string;
    expectedCaseRevision: number;
    rationale: string;
  }): Promise<ResolverResult<CaseBundleView>> {
    return callResolver<CaseBundleView>('signNoResponsiveRecords', payload);
  },

  transitionCaseStatus(payload: {
    issueKey: string;
    expectedCaseRevision: number;
    to: CaseStatus;
  }): Promise<ResolverResult<CaseBundleView>> {
    return callResolver<CaseBundleView>('transitionCaseStatus', payload);
  },

  listConfluenceSpaces(cursor?: string): Promise<ResolverResult<ConfluenceListing<ConfluenceSpace>>> {
    return callResolver<ConfluenceListing<ConfluenceSpace>>(
      'listConfluenceSpaces',
      cursor ? { cursor } : {}
    );
  },

  searchConfluencePages(params: {
    spaceId?: string;
    titleContains?: string;
    cursor?: string;
  } = {}): Promise<ResolverResult<ConfluenceListing<ConfluencePageRef>>> {
    return callResolver<ConfluenceListing<ConfluencePageRef>>('searchConfluencePages', params);
  },

  listIssueTransitions(issueKey: string): Promise<ResolverResult<{ transitions: IssueTransition[] }>> {
    return callResolver<{ transitions: IssueTransition[] }>('listIssueTransitions', { issueKey });
  },

  executeIssueTransition(payload: {
    issueKey: string;
    transitionId: string;
  }): Promise<ResolverResult<ExecuteTransitionResult>> {
    return callResolver<ExecuteTransitionResult>('executeIssueTransition', payload);
  },

  finalizeRelease(payload: {
    issueKey: string;
    expectedCaseRevision?: number;
    delivery: DeliveryRequest;
  }): Promise<ResolverResult<FinalizeReleaseResult>> {
    return callResolver<FinalizeReleaseResult>('finalizeRelease', payload as unknown as Record<string, unknown>);
  },

  verifyReceiptIntegrity(issueKey: string): Promise<ResolverResult<VerifyReceiptResult>> {
    return callResolver<VerifyReceiptResult>('verifyReceiptIntegrity', { issueKey });
  },

  getReleasePacket(issueKey: string): Promise<ResolverResult<ReleasePacket>> {
    return callResolver<ReleasePacket>('getReleasePacket', { issueKey });
  },

  syncCaseClosure(issueKey: string): Promise<ResolverResult<CaseClosureSync>> {
    return callResolver<CaseClosureSync>('syncCaseClosure', { issueKey });
  },

  seedRealisticDemo(): Promise<ResolverResult<SeedResult>> {
    return callResolver<SeedResult>('seedRealisticDemo', {});
  },

  resetDemo(): Promise<ResolverResult<ResetResult>> {
    return callResolver<ResetResult>('resetDemo', {});
  },

  untrackCase(payload: {
    issueKey: string;
    expectedCaseRevision: number;
    confirmIssueKey: string;
  }): Promise<ResolverResult<UntrackCaseResult>> {
    return callResolver<UntrackCaseResult>('untrackCase', payload);
  },

  getGateAttachPlan(issueKey: string): Promise<ResolverResult<GateAttachPlan>> {
    return callResolver<GateAttachPlan>('getGateAttachPlan', { issueKey });
  },

  attachClosureGate(payload: GateChangePayload): Promise<ResolverResult<GateChangeResult>> {
    return callResolver<GateChangeResult>('attachClosureGate', { ...payload });
  },

  removeClosureGate(payload: GateChangePayload): Promise<ResolverResult<GateChangeResult>> {
    return callResolver<GateChangeResult>('removeClosureGate', { ...payload });
  },

  /** Queues an AI review of one record, or of every record when recordId is left out. */
  startAiReview(issueKey: string, recordId?: string): Promise<ResolverResult<AiReviewJob>> {
    return callResolver<AiReviewJob>('startAiReview', recordId === undefined ? { issueKey } : { issueKey, recordId });
  },

  getAiReviewJob(issueKey: string, jobId: string): Promise<ResolverResult<AiReviewJob>> {
    return callResolver<AiReviewJob>('getAiReviewJob', { issueKey, jobId });
  }
};

// ---------------------------------------------------------------------------
// Deterministic Standalone Preview Store (browser-only, active ONLY outside Forge)
// Mirrors the 3 synthetic scenarios from demoSeeder.ts without hardcoded dates.
// ---------------------------------------------------------------------------

const DEMO_RELEASED_SENTENCE =
  'The steel girder replacement schedule was approved by the Public Works Committee.';
const DEMO_WITHHELD_FORMULA =
  'Vendor escalation formula: base unit price times 1.035 per quarter';

interface StandaloneCaseData {
  case: PrrCase;
  records: ResponsiveRecord[];
  findings: PiiFinding[];
  redactions: RedactionItem[];
  conflicts: PrecedentConflict[];
  receipt: CaseBundleView['receipt'];
  /** Sample refused-suggestion counts so the preview can show the record note. */
  refusals?: CaseBundleView['refusals'];
}

interface StandaloneState {
  initialized: boolean;
  confluence: ConfluenceAvailability;
  nextIssueNum: number;
  cases: Map<string, StandaloneCaseData>;
  demoEntries: Array<{ demoSeedId: string; issueKey: string }>;
  conflictOncePending: boolean;
  /** Preview of the project's closure gate: `?gate=NOT_SEEN|MISSING` starts without the validator. */
  gate: GateAttachment;
  gateAttached: boolean;
  gateVersion: number;
  /** Mocked AI review jobs: each poll moves one step (`?aiReview=fail` ends in FAILED). */
  aiJobs: Map<string, { job: AiReviewJob; polls: number; fail: boolean }>;
}

const STANDALONE_STATE: StandaloneState = {
  initialized: false,
  confluence: { available: true },
  nextIssueNum: 4,
  cases: new Map(),
  demoEntries: [],
  conflictOncePending: false,
  gate: 'SEEN',
  gateAttached: true,
  gateVersion: 1,
  aiJobs: new Map()
};

const STANDALONE_SPACES: ConfluenceSpace[] = [
  { id: '1001', key: 'PW', name: 'Public Works Records' },
  { id: '1002', key: 'CLERK', name: 'City Clerk Archive' }
];

const STANDALONE_PAGES: Array<ConfluencePageRef & { paragraphs: string[] }> = [
  {
    id: '2001',
    spaceId: '1001',
    title: 'North District Stormwater Culvert Maintenance Notes',
    paragraphs: [
      'Quarterly maintenance review for north district stormwater culverts.',
      'Field engineer contact: a.rivera@cityworks.example or (555) 419-7721.',
      'Draft cost estimate for pipe relining remains under internal engineering review.'
    ]
  },
  {
    id: '2002',
    spaceId: '1002',
    title: 'Municipal Procurement Policy Addendum',
    paragraphs: [
      'Public addendum documenting competitive sealed bid review steps for civic infrastructure.',
      'Questions may be directed to the Municipal Clerk office during regular business hours.'
    ]
  }
];

function todayIsoUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

function addCalendarDays(isoDate: string, deltaDays: number): string {
  const parts = isoDate.split('-').map(Number);
  const d = new Date(Date.UTC(parts[0] ?? 2000, (parts[1] ?? 1) - 1, parts[2] ?? 1));
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

function isWeekday(isoDate: string): boolean {
  const parts = isoDate.split('-').map(Number);
  const day = new Date(Date.UTC(parts[0] ?? 2000, (parts[1] ?? 1) - 1, parts[2] ?? 1)).getUTCDay();
  return day !== 0 && day !== 6;
}

function computeStandaloneClock(c: PrrCase): ClockSnapshot {
  const today = todayIsoUtc();
  const asOfDate = isSealedStatus(c.status) ? c.finalizedOn ?? today : today;
  const extensionBusinessDays = c.extensions.reduce((acc, e) => acc + e.addedBusinessDays, 0);
  const totalAllowedBusinessDays = c.baseBusinessDays + extensionBusinessDays;
  const customSet = new Set(c.customHolidays);

  const isPausedDay = (day: string): boolean =>
    c.holds.some((h) => day >= h.startedOn && (h.resumedOn === null ? day <= asOfDate : day < h.resumedOn));

  let elapsedBusinessDays = 0;
  let pausedBusinessDays = 0;
  let cursor = c.receivedOn;
  let guard = 0;
  while (cursor < asOfDate && guard < 400) {
    cursor = addCalendarDays(cursor, 1);
    guard += 1;
    if (!isWeekday(cursor) || customSet.has(cursor)) continue;
    if (isPausedDay(cursor)) pausedBusinessDays += 1;
    else elapsedBusinessDays += 1;
  }

  let dueCursor = c.receivedOn;
  let remainingWalk = totalAllowedBusinessDays + pausedBusinessDays;
  let walkGuard = 0;
  while (remainingWalk > 0 && walkGuard < 600) {
    dueCursor = addCalendarDays(dueCursor, 1);
    walkGuard += 1;
    if (isWeekday(dueCursor) && !customSet.has(dueCursor)) {
      remainingWalk -= 1;
    }
  }

  const remainingBusinessDays = totalAllowedBusinessDays - elapsedBusinessDays;
  const hasOpenHold = c.holds.some((h) => h.resumedOn === null);
  let status: ClockSnapshot['status'] = 'ON_TRACK';
  if (isSealedStatus(c.status)) status = 'COMPLETED';
  else if (hasOpenHold) status = 'ON_HOLD';
  else if (remainingBusinessDays < 0) status = 'OVERDUE';
  else if (remainingBusinessDays <= 3) status = 'DUE_SOON';

  return {
    asOfDate,
    receivedOn: c.receivedOn,
    baseBusinessDays: c.baseBusinessDays,
    extensionBusinessDays,
    totalAllowedBusinessDays,
    elapsedBusinessDays,
    pausedBusinessDays,
    remainingBusinessDays,
    effectiveDueDate: dueCursor,
    status
  };
}

function standaloneLuhnValid(digits: string): boolean {
  if (digits.length === 0) return false;
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    const c = digits.charCodeAt(i) - 48;
    if (c < 0 || c > 9) return false;
    let v = c;
    if (dbl) {
      v *= 2;
      if (v > 9) v -= 9;
    }
    sum += v;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

function scanStandalonePii(record: ResponsiveRecord): PiiFinding[] {
  const findings: PiiFinding[] = [];
  const patterns: Array<{ type: PiiType; regex: RegExp; code: ExemptionCode }> = [
    { type: 'SSN', regex: /\b(?!000|666|9\d{2})\d{3}-(?!00)\d{2}-(?!0000)\d{4}\b/g, code: 'b(6)' },
    { type: 'EMAIL', regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, code: 'b(6)' },
    { type: 'PHONE', regex: /(?:\+?1[-.\s]?)?(?:\(\d{3}\)|\d{3})[-.\s]\d{3}[-.\s]\d{4}\b/g, code: 'b(6)' },
    {
      type: 'STREET_ADDRESS',
      regex: /\b\d{1,6}\s+(?:[NSEW]\.?\s+)?[A-Za-z0-9.'-]+(?:\s+[A-Za-z0-9.'-]+){0,4}\s+(?:St|Street|Ave|Avenue|Rd|Road|Blvd|Boulevard|Dr|Drive|Ln|Lane|Ct|Court|Way|Pl|Place|Cir|Circle|Pkwy|Parkway|Ter|Terrace)\.?(?:\s*(?:#|Apt|Suite|Ste|Unit)\s*[A-Za-z0-9-]+)?\b/gi,
      code: 'b(6)'
    }
  ];

  for (const p of record.paragraphs) {
    const raw: Array<{ start: number; end: number; type: PiiType; quote: string; code: ExemptionCode }> = [];
    for (const spec of patterns) {
      spec.regex.lastIndex = 0;
      let match: RegExpExecArray | null = spec.regex.exec(p.text);
      while (match !== null) {
        raw.push({
          start: match.index,
          end: match.index + match[0].length,
          type: spec.type,
          quote: match[0],
          code: spec.code
        });
        match = spec.regex.exec(p.text);
      }
    }
    const accountRe =
      /(Account|Acct|Routing|Policy|Card|Member|Bank)(?:\s+Ending(?:\s+in)?(?:\s*[:#-])?\s*([A-Z0-9][A-Z0-9-]{3,19})|(?:\s*(?:#|No\.?|Number))?(?:\s*[:#-])?\s*(?=[A-Z0-9-]{0,19}\d)([A-Z0-9][A-Z0-9-]{5,19}))\b/gi;
    let accMatch = accountRe.exec(p.text);
    while (accMatch !== null) {
      const anchor = accMatch[1] ?? '';
      const idToken = accMatch[2] ?? accMatch[3];
      const digitCount = idToken ? idToken.replace(/\D+/g, '').length : 0;
      if (!idToken || digitCount < 4) {
        accountRe.lastIndex = accMatch.index + Math.max(1, anchor.length);
      } else {
        const end = accMatch.index + accMatch[0].length;
        raw.push({
          start: end - idToken.length,
          end,
          type: 'ACCOUNT_NUMBER',
          quote: idToken,
          code: 'b(4)'
        });
      }
      accMatch = accountRe.exec(p.text);
    }
    const cardRe = /\b(?:\d[ -]?){12,18}\d\b/g;
    let cardMatch = cardRe.exec(p.text);
    while (cardMatch !== null) {
      const digits = cardMatch[0].replace(/\D+/g, '');
      if (digits.length >= 13 && digits.length <= 19 && standaloneLuhnValid(digits)) {
        raw.push({
          start: cardMatch.index,
          end: cardMatch.index + cardMatch[0].length,
          type: 'PAYMENT_CARD',
          quote: cardMatch[0],
          code: 'b(6)'
        });
      }
      cardMatch = cardRe.exec(p.text);
    }
    raw.sort((a, b) => b.end - b.start - (a.end - a.start) || a.start - b.start);
    const chosen: typeof raw = [];
    for (const cand of raw) {
      if (!chosen.some((c) => cand.start < c.end && cand.end > c.start)) {
        chosen.push(cand);
      }
    }
    chosen.sort((a, b) => a.start - b.start);
    chosen.forEach((m, idx) => {
      findings.push({
        id: `pii-${record.recordId}-${p.id.toLowerCase()}-${idx + 1}`,
        recordId: record.recordId,
        paragraphId: p.id,
        piiType: m.type,
        exactQuote: m.quote,
        startOffset: m.start,
        endOffset: m.end,
        suggestedExemptionCode: m.code,
        status: 'DETECTED'
      });
    });
  }
  return findings;
}

function reconcileStandaloneCoveredSpan(
  data: StandaloneCaseData,
  upheld: RedactionItem,
  nowIso: string
): void {
  const sameSpan = (item: { recordId: string; paragraphId: string; startOffset: number; endOffset: number }): boolean =>
    item.recordId === upheld.recordId &&
    item.paragraphId === upheld.paragraphId &&
    item.startOffset === upheld.startOffset &&
    item.endOffset === upheld.endOffset;

  data.findings = data.findings.map((f) => {
    if (f.status !== 'DETECTED' || !sameSpan(f)) return f;
    if (f.id === upheld.sourceFindingId) {
      const next: PiiFinding = {
        ...f,
        status: 'CONVERTED_TO_REDACTION',
        resolvedBy: 'officer-demo-1',
        resolvedAt: nowIso
      };
      delete next.coveredByRedactionId;
      delete next.resolutionNote;
      return next;
    }
    return {
      ...f,
      status: 'COVERED_BY_REDACTION',
      resolvedBy: 'officer-demo-1',
      resolvedAt: nowIso,
      coveredByRedactionId: upheld.id,
      resolutionNote: `Covered by upheld ${upheld.exemptionCode} redaction (${upheld.id}).`
    };
  });
  data.redactions = data.redactions.map((r) =>
    r.id !== upheld.id && r.humanDecision === 'PENDING' && sameSpan(r)
      ? {
          ...r,
          humanDecision: 'SUPERSEDED',
          decidedBy: 'officer-demo-1',
          decidedAt: nowIso,
          supersededByRedactionId: upheld.id,
          decisionNote: `Superseded by upheld ${upheld.exemptionCode} redaction (${upheld.id}).`
        }
      : r
  );
}

function reopenStandaloneUncoveredSpan(
  data: StandaloneCaseData,
  rejected: RedactionItem,
  nowIso: string
): void {
  const findReplacement = (target: {
    recordId: string;
    paragraphId: string;
    startOffset: number;
    endOffset: number;
  }): RedactionItem | undefined =>
    data.redactions.find(
      (r) =>
        r.id !== rejected.id &&
        r.humanDecision === 'UPHELD' &&
        r.recordId === target.recordId &&
        r.paragraphId === target.paragraphId &&
        r.startOffset === target.startOffset &&
        r.endOffset === target.endOffset
    );

  data.findings = data.findings.map((f) => {
    const linkedAsCovered = f.status === 'COVERED_BY_REDACTION' && f.coveredByRedactionId === rejected.id;
    const linkedAsConverted =
      f.status === 'CONVERTED_TO_REDACTION' &&
      (f.id === rejected.sourceFindingId || f.coveredByRedactionId === rejected.id);
    if (!linkedAsCovered && !linkedAsConverted) return f;

    const replacement = findReplacement(f);
    if (replacement !== undefined) {
      if (replacement.sourceFindingId === f.id) {
        const next: PiiFinding = {
          ...f,
          status: 'CONVERTED_TO_REDACTION',
          resolvedBy: replacement.decidedBy ?? 'officer-demo-1',
          resolvedAt: replacement.decidedAt ?? nowIso
        };
        delete next.coveredByRedactionId;
        delete next.resolutionNote;
        return next;
      }
      return {
        ...f,
        status: 'COVERED_BY_REDACTION',
        resolvedBy: replacement.decidedBy ?? 'officer-demo-1',
        resolvedAt: replacement.decidedAt ?? nowIso,
        coveredByRedactionId: replacement.id,
        resolutionNote: `Covered by upheld ${replacement.exemptionCode} redaction (${replacement.id}).`
      };
    }

    const reopened: PiiFinding = { ...f, status: 'DETECTED' };
    delete reopened.resolvedBy;
    delete reopened.resolvedAt;
    delete reopened.coveredByRedactionId;
    delete reopened.resolutionNote;
    return reopened;
  });

  data.redactions = data.redactions.map((r) => {
    const linkedAsSuperseded =
      r.id !== rejected.id &&
      r.humanDecision === 'SUPERSEDED' &&
      (r.supersededByRedactionId === rejected.id ||
        (r.supersededByRedactionId === undefined &&
          typeof r.decisionNote === 'string' &&
          r.decisionNote.includes(`(${rejected.id})`)));
    if (!linkedAsSuperseded) return r;

    const replacement = findReplacement(r);
    if (replacement !== undefined) {
      return {
        ...r,
        supersededByRedactionId: replacement.id,
        decisionNote: `Superseded by upheld ${replacement.exemptionCode} redaction (${replacement.id}).`
      };
    }

    const reopened: RedactionItem = { ...r, humanDecision: 'PENDING' };
    delete reopened.decidedBy;
    delete reopened.decidedAt;
    delete reopened.decisionNote;
    delete reopened.supersededByRedactionId;
    return reopened;
  });
}

function recomputeStandaloneConflicts(data: StandaloneCaseData): void {
  const precedentCaseKey = STANDALONE_STATE.demoEntries.find(
    (e) => e.demoSeedId === 'demo-prior-contract-precedent'
  )?.issueKey;

  if (!precedentCaseKey || precedentCaseKey === data.case.issueKey) {
    return;
  }

  const nowIso = new Date().toISOString();
  const nextDetected: PrecedentConflict[] = [];

  for (const record of data.records) {
    const upheldMap = computeUpheldSpans(record, data.redactions);

    for (const p of record.paragraphs) {
      const upheldSpans = upheldMap.get(p.id) ?? [];

      // CONSISTENCY_CONFLICT: withheld formula appears unredacted in this paragraph.
      const formulaIdx = p.text.indexOf(DEMO_WITHHELD_FORMULA);
      if (formulaIdx !== -1) {
        const formulaEnd = formulaIdx + DEMO_WITHHELD_FORMULA.length;
        const covered = upheldSpans.some((s) => s.start <= formulaIdx && s.end >= formulaEnd);
        if (!covered) {
          nextDetected.push({
            id: `conf-consistency-${record.recordId}-${p.id.toLowerCase()}`,
            type: 'CONSISTENCY_CONFLICT',
            status: 'ACTIVE',
            caseKey: data.case.issueKey,
            recordId: record.recordId,
            paragraphId: p.id,
            startOffset: formulaIdx,
            endOffset: formulaEnd,
            precedentCaseKey,
            precedentFingerprint: 'fp-withheld-formula-b4',
            precedentExemptionCode: 'b(4)',
            detectedAt: nowIso,
            acknowledged: false
          });
        }
      }

      // WAIVER_WARNING: officer proposes or upholds redacting text released unredacted in PRR-1.
      for (const red of data.redactions) {
        if (
          red.recordId === record.recordId &&
          red.paragraphId === p.id &&
          red.humanDecision !== 'REJECTED' &&
          (DEMO_RELEASED_SENTENCE.toLowerCase().includes(red.exactQuote.trim().toLowerCase()) ||
            red.exactQuote.trim().toLowerCase().includes(DEMO_RELEASED_SENTENCE.toLowerCase()))
        ) {
          nextDetected.push({
            id: `conf-waiver-${red.id}`,
            type: 'WAIVER_WARNING',
            status: 'ACTIVE',
            caseKey: data.case.issueKey,
            recordId: record.recordId,
            paragraphId: p.id,
            startOffset: red.startOffset,
            endOffset: red.endOffset,
            redactionId: red.id,
            precedentCaseKey,
            precedentFingerprint: 'fp-released-sentence',
            detectedAt: nowIso,
            acknowledged: false
          });
        }
      }
    }
  }

  const existingById = new Map(data.conflicts.map((c) => [c.id, c]));
  const activeIds = new Set(nextDetected.map((c) => c.id));
  const merged: PrecedentConflict[] = [];

  for (const det of nextDetected) {
    const prev = existingById.get(det.id);
    if (prev) {
      const nextItem: PrecedentConflict = {
        ...prev,
        status: 'ACTIVE'
      };
      delete nextItem.resolvedAt;
      merged.push(nextItem);
    } else {
      merged.push(det);
    }
  }

  for (const prev of data.conflicts) {
    if (!activeIds.has(prev.id)) {
      merged.push({
        ...prev,
        status: 'RESOLVED',
        resolvedAt: prev.resolvedAt ?? nowIso
      });
    }
  }

  data.conflicts = merged;
}

function evaluateStandaloneGates(data: StandaloneCaseData): ClosureGateEvaluation {
  const hasRecordsOrDet =
    data.records.length > 0 || data.case.noResponsiveRecordsDetermination?.signed === true;
  const piiDetected = data.findings.filter((f) => f.status === 'DETECTED').length;
  const pendingProps = data.redactions.filter((r) => r.humanDecision === 'PENDING').length;
  const unackConflicts = data.conflicts.filter((c) => c.status === 'ACTIVE' && !c.acknowledged).length;
  const openHolds = data.case.holds.filter((h) => h.resumedOn === null).length;
  const receiptValid = data.receipt !== null && isSealedStatus(data.case.status);

  const gates: GateCheckResult[] = [
    {
      id: 'RECORDS_OR_DETERMINATION',
      passed: hasRecordsOrDet,
      reason: hasRecordsOrDet
        ? 'Responsive records or signed determination recorded.'
        : 'Ingest at least one responsive record or sign a No Responsive Records determination.',
      blockingCount: hasRecordsOrDet ? 0 : 1
    },
    {
      id: 'PII_RADAR_RESOLVED',
      passed: piiDetected === 0,
      reason:
        piiDetected === 0
          ? 'All deterministic PII Radar hits are resolved.'
          : `${piiDetected} unresolved PII Radar hit${piiDetected === 1 ? '' : 's'} remain.`,
      blockingCount: piiDetected
    },
    {
      id: 'PROPOSALS_DECIDED',
      passed: pendingProps === 0,
      reason:
        pendingProps === 0
          ? 'All redaction proposals have a human officer decision.'
          : `${pendingProps} pending redaction proposal${pendingProps === 1 ? '' : 's'} await review.`,
      blockingCount: pendingProps
    },
    {
      id: 'CONFLICTS_ACKNOWLEDGED',
      passed: unackConflicts === 0,
      reason:
        unackConflicts === 0
          ? 'No unacknowledged precedent conflicts.'
          : `${unackConflicts} active precedent conflict${unackConflicts === 1 ? '' : 's'} require resolution or acknowledgment.`,
      blockingCount: unackConflicts
    },
    {
      id: 'NO_ACTIVE_HOLD',
      passed: openHolds === 0,
      reason:
        openHolds === 0
          ? 'No active clarification hold on the statutory clock.'
          : 'An active clarification hold must be resumed before release.',
      blockingCount: openHolds
    },
    {
      id: 'RECEIPT_SEALED_AND_VALID',
      passed: receiptValid,
      reason: receiptValid
        ? 'Canonical SHA-256 release receipt is sealed and valid.'
        : 'Case release receipt has not been sealed yet.',
      blockingCount: receiptValid ? 0 : 1
    }
  ];

  const preReleasePassed = gates.slice(0, 5).every((g) => g.passed);
  const passed = gates.every((g) => g.passed);
  const failing = gates.filter((g) => !g.passed).map((g) => g.reason);

  return {
    passed,
    preReleasePassed,
    gates,
    blockingSummary: failing.join(' ')
  };
}

function standaloneCanManageGate(): boolean {
  const params = readSearchParams();
  return params.get('viewer') !== 'true' && params.get('admin') !== 'false';
}

function standaloneGatePlan(issueKey: string): GateAttachPlan {
  const attached = STANDALONE_STATE.gateAttached;
  return {
    issueKey,
    projectKey: 'PRR',
    projectName: 'Public Records',
    workflow: {
      id: 'wf-preview',
      name: 'Public Records workflow',
      versionId: `ver-${STANDALONE_STATE.gateVersion}`,
      versionNumber: STANDALONE_STATE.gateVersion,
      teamManaged: false
    },
    transitions: [{ id: '31', name: 'Done', toStatusName: 'Done', hasGate: attached }],
    otherGatedTransitions: [],
    otherProjects: [{ key: 'OPS', name: 'Operations' }],
    otherProjectsMore: 0,
    attachable: !attached,
    removable: attached,
    blockedReason: null
  };
}

function toBundleView(data: StandaloneCaseData): CaseBundleView {
  return {
    gateAttachment: STANDALONE_STATE.gate,
    case: data.case,
    records: data.records,
    findings: data.findings,
    redactions: data.redactions,
    conflicts: data.conflicts,
    clock: computeStandaloneClock(data.case),
    gates: evaluateStandaloneGates(data),
    receipt: data.receipt,
    revision: data.case.revision,
    ...(data.refusals !== undefined ? { refusals: data.refusals } : {})
  };
}

function toSummaryView(data: StandaloneCaseData): CaseSummaryView {
  return {
    tracked: true,
    issueKey: data.case.issueKey,
    requestTitle: data.case.requestTitle,
    status: data.case.status,
    clock: computeStandaloneClock(data.case),
    counts: {
      piiUnresolved: data.findings.filter((f) => f.status === 'DETECTED').length,
      pendingProposals: data.redactions.filter((r) => r.humanDecision === 'PENDING').length,
      activeConflicts: data.conflicts.filter((c) => c.status === 'ACTIVE').length,
      records: data.records.length
    },
    gates: evaluateStandaloneGates(data),
    sealed: isSealedStatus(data.case.status),
    isDemo: data.case.isDemo,
    canEdit: readSearchParams().get('viewer') !== 'true',
    gateAttachment: STANDALONE_STATE.gate,
    canManageGate: standaloneCanManageGate()
  };
}

// ---------------------------------------------------------------------------
// Standalone release helpers (preview only; the real digest comes from the backend)
// ---------------------------------------------------------------------------

function standalonePreviewDigest(input: string): string {
  let out = '';
  for (let seed = 0; seed < 8; seed += 1) {
    let h = (0x811c9dc5 ^ seed) >>> 0;
    for (let i = 0; i < input.length; i += 1) {
      h ^= input.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    out += h.toString(16).padStart(8, '0');
  }
  return out;
}

function escapeStandaloneHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildStandalonePacket(data: StandaloneCaseData, sha256: string): string {
  const records = data.records
    .map((record) => {
      const projected = projectRedactedRecord(record, data.redactions);
      const paragraphs = projected.paragraphs
        .map((p) => {
          const body = p.segments
            .map((seg) =>
              seg.kind === 'TEXT'
                ? escapeStandaloneHtml(seg.text)
                : `<span class="prr-packet-black-bar" aria-label="Redacted under exemption ${escapeStandaloneHtml(
                    seg.exemptionCodes.join(', ')
                  )}">[REDACTED - ${escapeStandaloneHtml(seg.exemptionCodes.join(', '))}]</span>`
            )
            .join('');
          return `<p><strong>${escapeStandaloneHtml(p.id)}</strong> ${body}</p>`;
        })
        .join('');
      return `<h3>${escapeStandaloneHtml(record.title)}</h3>${paragraphs}`;
    })
    .join('');
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${escapeStandaloneHtml(
    data.case.issueKey
  )} Release Packet (preview)</title><style>@page { size: letter; margin: 0.75in; } body { font-family: Georgia, serif; max-width: 7.5in; margin: 0 auto; padding: 24px; } .prr-packet-black-bar { background-color: #000000 !important; color: #ffffff !important; padding: 1px 6px; font-family: ui-monospace, monospace; font-size: 9pt; print-color-adjust: exact !important; -webkit-print-color-adjust: exact !important; } @media print { .no-print { display: none !important; } }</style></head><body><div class="no-print"><button type="button" onclick="window.print()">Print / Save as PDF</button></div><h1>Public Records Determination (preview)</h1><p>Request ${escapeStandaloneHtml(
    data.case.issueKey
  )}: ${escapeStandaloneHtml(data.case.requestTitle)}</p><h2>Redacted Responsive Records</h2>${records}<h2>Appendix B — Tamper-Evident SHA-256 Release Certification</h2><p>${escapeStandaloneHtml(
    sha256
  )}</p></body></html>`;
}

const STANDALONE_TRANSITIONS: IssueTransition[] = [
  { id: '11', name: 'Start Progress', toStatusName: 'In Progress' },
  { id: '31', name: 'Done', toStatusName: 'Done' }
];

function standaloneDeliver(data: StandaloneCaseData, request: DeliveryRequest, nowIso: string): ReleaseDelivery {
  const confluenceOk = request.channel === 'CONFLUENCE_PAGE' && STANDALONE_STATE.confluence.available;
  const delivery: ReleaseDelivery = confluenceOk
    ? { channel: 'CONFLUENCE_PAGE', ref: '3001', url: null, deliveredAt: nowIso, deliveredBy: 'officer-demo-1', fallbackReason: null }
    : {
        channel: 'JIRA_COMMENT_FALLBACK',
        ref: '10042',
        url: null,
        deliveredAt: nowIso,
        deliveredBy: 'officer-demo-1',
        fallbackReason: request.channel === 'JIRA_COMMENT' ? 'OFFICER_SELECTED_JIRA' : 'CONFLUENCE_UNAVAILABLE'
      };
  if (data.receipt) data.receipt = { ...data.receipt, delivery };
  return delivery;
}

function buildRecordFromParagraphs(
  issueKey: string,
  recordId: string,
  title: string,
  custodianLabel: string | undefined,
  sourceType: ResponsiveRecord['sourceType'],
  sourceRef: string,
  paragraphTexts: readonly string[],
  nowIso: string
): ResponsiveRecord {
  const sanitized = paragraphTexts.map((t) => sanitizeText(t.trim())).filter((t) => t.length > 0);
  const rawJoined = sanitized.join('\n\n');
  return {
    recordId,
    issueKey,
    title,
    ...(custodianLabel ? { custodianLabel } : {}),
    sourceType,
    sourceRef,
    importedAt: nowIso,
    importedBy: 'officer-demo-1',
    byteLength: utf8ByteLength(rawJoined),
    sourceHash: `demo-hash-${recordId}`,
    paragraphs: sanitized.map((text, idx) => ({
      id: `P-${String(idx + 1).padStart(2, '0')}`,
      index: idx,
      text,
      textHash: `phash-${recordId}-${idx + 1}`
    }))
  };
}

function seedStandaloneCases(): SeedResult {
  const nowIso = new Date().toISOString();
  const today = todayIsoUtc();
  let created = 0;
  let reused = 0;

  const ensureDemo = (seedId: string, preferredKey: string, builder: (key: string) => StandaloneCaseData): void => {
    const existing = STANDALONE_STATE.demoEntries.find((e) => e.demoSeedId === seedId);
    if (existing && STANDALONE_STATE.cases.has(existing.issueKey)) {
      reused += 1;
      return;
    }
    const key = STANDALONE_STATE.cases.has(preferredKey)
      ? `PRR-${STANDALONE_STATE.nextIssueNum++}`
      : preferredKey;
    STANDALONE_STATE.demoEntries = [
      ...STANDALONE_STATE.demoEntries.filter((e) => e.demoSeedId !== seedId),
      { demoSeedId: seedId, issueKey: key }
    ];
    STANDALONE_STATE.cases.set(key, builder(key));
    created += 1;
  };

  // 1. Precedent Case (Released & Sealed)
  ensureDemo('demo-prior-contract-precedent', 'PRR-1', (issueKey) => {
    const rec = buildRecordFromParagraphs(
      issueKey,
      'rec-precedent-1',
      'Released contract file: river crossing rehabilitation',
      'Public Works Contracts Office',
      'STRUCTURED_PASTE',
      'demo:demo-prior-contract-precedent',
      [
        'Contract file summary for the river crossing rehabilitation project, prepared for public release.',
        `${DEMO_RELEASED_SENTENCE} Work proceeded in three stages across the spring construction season.`,
        `${DEMO_WITHHELD_FORMULA}. The contractor supplied this pricing method in confidence.`,
        'Inspection reports, change orders and final acceptance letters were released to the requester in full.'
      ],
      nowIso
    );
    const p3 = rec.paragraphs[2]!;
    const formulaStart = p3.text.indexOf(DEMO_WITHHELD_FORMULA);
    const prrCase: PrrCase = {
      issueKey,
      requestTitle: 'Prior Infrastructure Contract Disclosure',
      requesterLabel: 'Riverside Civic Journal (synthetic requester)',
      status: 'RELEASED',
      revision: 3,
      timeZone: 'UTC',
      receivedOn: addCalendarDays(today, -40),
      baseBusinessDays: 20,
      useFederalHolidays: true,
      customHolidays: [],
      holds: [],
      extensions: [],
      records: [
        {
          recordId: rec.recordId,
          title: rec.title,
          sourceType: rec.sourceType,
          sourceHash: rec.sourceHash,
          paragraphCount: rec.paragraphs.length
        }
      ],
      noResponsiveRecordsDetermination: null,
      createdAt: nowIso,
      createdBy: 'officer-demo-1',
      finalizedAt: nowIso,
      finalizedOn: addCalendarDays(today, -15),
      officerAccountId: 'officer-demo-1',
      isDemo: true,
      demoSeedId: 'demo-prior-contract-precedent'
    };
    return {
      case: prrCase,
      records: [rec],
      findings: [],
      redactions: [
        {
          id: 'red-demo-prec-1',
          issueKey,
          recordId: rec.recordId,
          paragraphId: p3.id,
          exactQuote: DEMO_WITHHELD_FORMULA,
          startOffset: formulaStart,
          endOffset: formulaStart + DEMO_WITHHELD_FORMULA.length,
          exemptionCode: 'b(4)',
          rationale:
            'Confidential commercial pricing method submitted by the contractor under a confidentiality agreement.',
          source: 'OFFICER_MANUAL',
          humanDecision: 'UPHELD',
          proposedBy: 'officer-demo-1',
          proposedAt: nowIso,
          decidedBy: 'officer-demo-1',
          decidedAt: nowIso
        }
      ],
      conflicts: [],
      receipt: {
        sha256: '8f4c2b91e7a03d6f5c1a48b29d7e01f3a6c8e2b4d9f1037a5b6c8d9e0f1a2b3c',
        sealedAt: nowIso,
        deliveryChannel: 'JIRA_COMMENT_FALLBACK',
        deliveryRef: 'comment-10001'
      }
    };
  });

  // 2. Bridge Inspection Case (Active Review with all 5 PII types, 2 Rovo proposals, live Consistency Conflict)
  ensureDemo('demo-bridge-inspection', 'PRR-2', (issueKey) => {
    const rec = buildRecordFromParagraphs(
      issueKey,
      'rec-bridge-1',
      'Bridge inspection file and repair bid summary',
      'Bridge Maintenance Division',
      'STRUCTURED_PASTE',
      'demo:demo-bridge-inspection',
      [
        'Consolidated inspection file and repair bid summary for the Elm Creek bridge.',
        'During the March site visit, Inspector R. Alvarez reported being on medical leave after knee surgery and asked that the follow-up be rescheduled.',
        'Lead inspector J. Miller (SSN 412-55-8192) can be reached at j.miller@cityworks.example or (555) 234-8910.',
        'Correspondence for the inspector is mailed to 742 Evergreen Terrace in the north district.',
        'Retainage payments are deposited to Account #: 8842-9910-4421 at the municipal treasury.',
        DEMO_RELEASED_SENTENCE,
        `${DEMO_WITHHELD_FORMULA}. The current bid package repeats this pricing method.`,
        'The low bidder quoted a unit price of $142,500 per span for deck rehabilitation.',
        "Engineer's preliminary view: retrofit may be deferred until the next capital budget cycle."
      ],
      nowIso
    );
    const p7 = rec.paragraphs[7]!;
    const p8 = rec.paragraphs[8]!;
    const q1 = 'unit price of $142,500 per span';
    const q2 = "Engineer's preliminary view: retrofit may be deferred";
    const s1 = p7.text.indexOf(q1);
    const s2 = p8.text.indexOf(q2);

    const data: StandaloneCaseData = {
      case: {
        issueKey,
        requestTitle: 'Municipal Bridge Inspection & Structural Repair Bids',
        requesterLabel: 'Elm Creek Neighborhood Association (synthetic requester)',
        status: 'REVIEWING',
        revision: 2,
        timeZone: 'UTC',
        receivedOn: addCalendarDays(today, -12),
        baseBusinessDays: 20,
        useFederalHolidays: true,
        customHolidays: [],
        holds: [],
        extensions: [],
        records: [
          {
            recordId: rec.recordId,
            title: rec.title,
            sourceType: rec.sourceType,
            sourceHash: rec.sourceHash,
            paragraphCount: rec.paragraphs.length
          }
        ],
        noResponsiveRecordsDetermination: null,
        createdAt: nowIso,
        createdBy: 'officer-demo-1',
        finalizedAt: null,
        finalizedOn: null,
        officerAccountId: null,
        isDemo: true,
        demoSeedId: 'demo-bridge-inspection'
      },
      records: [rec],
      findings: scanStandalonePii(rec),
      redactions: [
        {
          id: 'red-demo-sample-1',
          issueKey,
          recordId: rec.recordId,
          paragraphId: p7.id,
          exactQuote: q1,
          startOffset: s1,
          endOffset: s1 + q1.length,
          exemptionCode: 'b(4)',
          rationale: 'Bid pricing is confidential commercial information supplied by the bidder.',
          source: 'SAMPLE_PROPOSAL',
          humanDecision: 'PENDING',
          proposedBy: 'sample-data',
          proposedAt: nowIso
        },
        {
          id: 'red-demo-sample-2',
          issueKey,
          recordId: rec.recordId,
          paragraphId: p8.id,
          exactQuote: q2,
          startOffset: s2,
          endOffset: s2 + q2.length,
          exemptionCode: 'b(5)',
          rationale: 'Predecisional engineering opinion that forms part of the deliberative process.',
          source: 'SAMPLE_PROPOSAL',
          humanDecision: 'PENDING',
          proposedBy: 'sample-data',
          proposedAt: nowIso
        }
      ],
      conflicts: [],
      receipt: null,
      refusals: { [rec.recordId]: { quote: 2, other: 1 } }
    };
    recomputeStandaloneConflicts(data);
    return data;
  });

  // 3. Incident Hold Case (On Clarification Hold + 10-day Extension)
  ensureDemo('demo-incident-hold', 'PRR-3', (issueKey) => {
    const rec = buildRecordFromParagraphs(
      issueKey,
      'rec-hold-1',
      'Fleet incident memo and dispatch log',
      'Fleet Services',
      'STRUCTURED_PASTE',
      'demo:demo-incident-hold',
      [
        'Fleet incident memo: a plow truck sideswiped a parked trailer during overnight snow operations.',
        'Dispatch log: the operator radioed the yard supervisor at (555) 381-2297 immediately after the incident.',
        "Supervisor's draft finding: operator fatigue likely contributed to the incident.",
        'Repair estimates and photographs are attached to the claim file.'
      ],
      nowIso
    );
    const p3 = rec.paragraphs[2]!;
    const q = "Supervisor's draft finding: operator fatigue likely contributed";
    const s = p3.text.indexOf(q);
    const emailSplit = splitEmailThreadStandalone(STANDALONE_DEMO_EMAIL_THREAD);
    const emailRec: ResponsiveRecord = {
      ...buildRecordFromParagraphs(
        issueKey,
        'rec-hold-email-1',
        'Email thread: Plow 14 trailer contact',
        undefined,
        'EMAIL_PASTE',
        'email:paste',
        recordParagraphsStandalone(emailSplit),
        nowIso
      ),
      email: {
        messageCount: emailSplit.messages.length,
        removedRepeatedParagraphs: emailSplit.removedRepeatedParagraphs,
        removedQuotedLines: emailSplit.removedQuotedLines
      }
    };

    return {
      case: {
        issueKey,
        requestTitle: 'Public Works Fleet Incident Memo & Dispatch Log',
        requesterLabel: 'Synthetic insurance adjuster',
        status: 'ON_HOLD',
        revision: 2,
        timeZone: 'UTC',
        receivedOn: addCalendarDays(today, -30),
        baseBusinessDays: 20,
        useFederalHolidays: true,
        customHolidays: [],
        holds: [
          {
            id: 'hold-demo-1',
            startedOn: addCalendarDays(today, -7),
            resumedOn: null,
            reason: 'Awaiting requester clarification of date range',
            actorAccountId: 'officer-demo-1'
          }
        ],
        extensions: [
          {
            id: 'ext-demo-1',
            addedBusinessDays: 10,
            statutoryBasis: 'Unusual circumstances requiring multi-division record retrieval',
            grantedOn: addCalendarDays(today, -14),
            actorAccountId: 'officer-demo-1'
          }
        ],
        records: [
          {
            recordId: rec.recordId,
            title: rec.title,
            sourceType: rec.sourceType,
            sourceHash: rec.sourceHash,
            paragraphCount: rec.paragraphs.length
          },
          {
            recordId: emailRec.recordId,
            title: emailRec.title,
            sourceType: emailRec.sourceType,
            sourceHash: emailRec.sourceHash,
            paragraphCount: emailRec.paragraphs.length
          }
        ],
        noResponsiveRecordsDetermination: null,
        createdAt: nowIso,
        createdBy: 'officer-demo-1',
        finalizedAt: null,
        finalizedOn: null,
        officerAccountId: null,
        isDemo: true,
        demoSeedId: 'demo-incident-hold'
      },
      records: [rec, emailRec],
      findings: [...scanStandalonePii(rec), ...scanStandalonePii(emailRec)],
      redactions: [
        {
          id: 'red-demo-hold-1',
          issueKey,
          recordId: rec.recordId,
          paragraphId: p3.id,
          exactQuote: q,
          startOffset: s,
          endOffset: s + q.length,
          exemptionCode: 'b(5)',
          rationale: 'Draft supervisory conclusion that remains predecisional and deliberative.',
          source: 'SAMPLE_PROPOSAL',
          humanDecision: 'PENDING',
          proposedBy: 'sample-data',
          proposedAt: nowIso
        }
      ],
      conflicts: [],
      receipt: null
    };
  });

  return {
    entries: [...STANDALONE_STATE.demoEntries],
    created,
    reused,
    rebuilt: 0
  };
}

function ensureStandaloneInitialized(): void {
  if (STANDALONE_STATE.initialized) {
    return;
  }
  STANDALONE_STATE.initialized = true;
  const params = readSearchParams();
  if (params.get('confluence') === 'false') {
    STANDALONE_STATE.confluence = { available: false, reason: 'NOT_INSTALLED' };
  }
  if (params.get('simulateConflict') === 'true') {
    STANDALONE_STATE.conflictOncePending = true;
  }
  const gateParam = params.get('gate');
  if (gateParam === 'NOT_SEEN' || gateParam === 'MISSING') {
    STANDALONE_STATE.gate = gateParam;
    STANDALONE_STATE.gateAttached = false;
  }
  if (params.get('empty') !== 'true') {
    seedStandaloneCases();
  }
}

function issueSortNumber(issueKey: string): number {
  const n = Number(issueKey.slice(issueKey.lastIndexOf('-') + 1));
  return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
}

function checkRevisionAndWritable(
  issueKey: string,
  expectedRevision: number,
  allowLockedReturnToReview = false
): { ok: true; data: StandaloneCaseData } | { ok: false; res: ResolverResult<never> } {
  const data = STANDALONE_STATE.cases.get(issueKey);
  if (!data) {
    return {
      ok: false,
      res: {
        ok: false,
        errorCode: 'CASE_NOT_FOUND',
        message: 'No public records case is tracked for this issue.'
      }
    };
  }
  if (STANDALONE_STATE.conflictOncePending || data.case.revision !== expectedRevision) {
    STANDALONE_STATE.conflictOncePending = false;
    return {
      ok: false,
      res: {
        ok: false,
        errorCode: 'KVS_REVISION_CONFLICT',
        message: REVISION_CONFLICT_MESSAGE
      }
    };
  }
  if (isSealedStatus(data.case.status)) {
    return {
      ok: false,
      res: {
        ok: false,
        errorCode: 'CASE_SEALED',
        message: 'This case is sealed and can no longer change.'
      }
    };
  }
  if (data.case.status === 'READY_FOR_RELEASE' && !allowLockedReturnToReview) {
    return {
      ok: false,
      res: {
        ok: false,
        errorCode: 'CASE_LOCKED_FOR_RELEASE',
        message: 'This case is locked for release. Move it back to review to make changes.'
      }
    };
  }
  return { ok: true, data };
}

// ---------------------------------------------------------------------------
// Standalone AI review mock: QUEUED, RUNNING (two groups), then DONE with 2 proposals
// and 1 dropped quote, or FAILED with `?aiReview=fail`. Nothing is ever decided.
// ---------------------------------------------------------------------------

const STANDALONE_AI_SUGGESTIONS: ReadonlyArray<{ paragraphIndex: number; quote: string; code: ExemptionCode; rationale: string }> = [
  {
    paragraphIndex: 1,
    quote: 'on medical leave after knee surgery',
    code: 'b(6)',
    rationale: 'Medical details about a named employee would invade personal privacy if released.'
  },
  {
    paragraphIndex: 2,
    quote: '412-55-8192',
    code: 'b(6)',
    rationale: 'A personal identifier whose release would expose a named person to identity theft.'
  }
];

function standaloneAiStart(payload: Record<string, unknown>, nowIso: string): ResolverResult<AiReviewJob> {
  if (readSearchParams().get('viewer') === 'true') {
    return { ok: false, errorCode: 'INSUFFICIENT_PERMISSION', message: 'You do not have the Jira permissions this action needs.' };
  }
  const issueKey = String(payload.issueKey ?? '');
  const data = STANDALONE_STATE.cases.get(issueKey);
  if (!data) return { ok: false, errorCode: 'CASE_NOT_FOUND', message: 'No public records case is tracked for this issue.' };
  if (isSealedStatus(data.case.status)) {
    return { ok: false, errorCode: 'CASE_SEALED', message: 'This case is sealed and can no longer change.' };
  }
  if (data.case.status === 'READY_FOR_RELEASE') {
    return { ok: false, errorCode: 'CASE_LOCKED_FOR_RELEASE', message: 'This case is locked for release. Move it back to review to make changes.' };
  }
  const mode = readSearchParams().get('aiReview');
  if (mode === 'cap') {
    return { ok: false, errorCode: 'AI_DAILY_CAP_REACHED', message: 'The daily AI review limit for this site is reached. Try again tomorrow.' };
  }
  if (mode === 'unavailable') {
    return { ok: false, errorCode: 'AI_UNAVAILABLE', message: 'AI review is not available on this site.' };
  }
  for (const entry of STANDALONE_STATE.aiJobs.values()) {
    if (entry.job.issueKey === issueKey && (entry.job.status === 'QUEUED' || entry.job.status === 'RUNNING')) {
      return { ok: true, data: { ...entry.job } };
    }
  }
  const recordId = typeof payload.recordId === 'string' ? payload.recordId : undefined;
  const records = recordId === undefined ? data.records : data.records.filter((r) => r.recordId === recordId);
  if (records.length === 0) return { ok: false, errorCode: 'RECORD_NOT_FOUND', message: 'The record is not part of this case.' };
  const first = records[0]!;
  const half = Math.max(1, Math.ceil(first.paragraphs.length / 2));
  const job: AiReviewJob = {
    jobId: `aij-${(STANDALONE_STATE.aiJobs.size + 1).toString(16).padStart(16, '0')}`,
    issueKey,
    recordIds: records.map((r) => r.recordId),
    status: 'QUEUED',
    groupsTotal: 2,
    groupsDone: 0,
    currentRecordId: first.recordId,
    paragraphFrom: 1,
    paragraphTo: half,
    paragraphTotal: first.paragraphs.length,
    proposed: 0,
    dropped: 0,
    cachedRecords: 0,
    promptVersion: 1,
    startedBy: 'officer-demo-1',
    startedAt: nowIso,
    updatedAt: nowIso
  };
  STANDALONE_STATE.aiJobs.set(job.jobId, { job, polls: 0, fail: mode === 'fail' });
  return { ok: true, data: { ...job } };
}

function standaloneAiAddProposals(data: StandaloneCaseData, job: AiReviewJob, nowIso: string): void {
  const record = data.records.find((r) => r.recordId === job.currentRecordId);
  if (!record) return;
  for (const s of STANDALONE_AI_SUGGESTIONS) {
    const paragraph = record.paragraphs[s.paragraphIndex];
    const start = paragraph ? paragraph.text.indexOf(s.quote) : -1;
    if (!paragraph || start < 0) continue;
    const exists = data.redactions.some(
      (r) => r.humanDecision === 'PENDING' && r.paragraphId === paragraph.id && r.startOffset === start && r.exemptionCode === s.code
    );
    if (exists) continue;
    data.redactions.push({
      id: `red-ai-${record.recordId}-${paragraph.id.toLowerCase()}`,
      issueKey: data.case.issueKey,
      recordId: record.recordId,
      paragraphId: paragraph.id,
      exactQuote: s.quote,
      startOffset: start,
      endOffset: start + s.quote.length,
      exemptionCode: s.code,
      rationale: s.rationale,
      source: 'AI_REVIEW',
      humanDecision: 'PENDING',
      proposedBy: job.startedBy,
      proposedAt: nowIso
    });
    job.proposed += 1;
  }
  job.dropped += 1;
  const refusals = { ...(data.refusals ?? {}) };
  const current = refusals[record.recordId] ?? { quote: 0, other: 0 };
  refusals[record.recordId] = { ...current, aiQuote: (current.aiQuote ?? 0) + 1 };
  data.refusals = refusals;
  data.case = { ...data.case, revision: data.case.revision + 1 };
}

function standaloneAiPoll(payload: Record<string, unknown>, nowIso: string): ResolverResult<AiReviewJob> {
  if (readSearchParams().get('viewer') === 'true') {
    return { ok: false, errorCode: 'INSUFFICIENT_PERMISSION', message: 'You do not have the Jira permissions this action needs.' };
  }
  const entry = STANDALONE_STATE.aiJobs.get(String(payload.jobId ?? ''));
  if (!entry || entry.job.issueKey !== String(payload.issueKey ?? '')) {
    return { ok: false, errorCode: 'AI_JOB_NOT_FOUND', message: 'This AI review is no longer available.' };
  }
  const { job } = entry;
  if (job.status === 'DONE' || job.status === 'FAILED') return { ok: true, data: { ...job } };
  entry.polls += 1;
  const half = Math.max(1, Math.ceil(job.paragraphTotal / 2));
  if (entry.polls === 1) {
    job.status = 'RUNNING';
  } else if (entry.polls === 2) {
    if (entry.fail) {
      job.status = 'FAILED';
      job.failureCode = 'MODEL_UNAVAILABLE';
    } else {
      job.groupsDone = 1;
      job.paragraphFrom = half + 1;
      job.paragraphTo = job.paragraphTotal;
    }
  } else {
    const data = STANDALONE_STATE.cases.get(job.issueKey);
    if (data) standaloneAiAddProposals(data, job, nowIso);
    job.groupsDone = 2;
    job.status = 'DONE';
    job.modelId = 'standalone-preview';
  }
  job.updatedAt = nowIso;
  return { ok: true, data: { ...job } };
}

// ---------------------------------------------------------------------------
// Standalone email and attachment sources (mirror of the server's preparation)
// ---------------------------------------------------------------------------

const STANDALONE_UNSUPPORTED_FILE = 'Only .eml, .msg, .pdf, .docx, .txt and .html files can be imported.';
const STANDALONE_FILE_TOO_LARGE = 'This file is larger than 2 MB.';
const STANDALONE_TOO_MANY_PARTS = 'This file would need more than 20 records. Split it before importing.';
const STANDALONE_NOT_INSIDE_EMAIL = 'That file is not inside the email.';
const STANDALONE_SCANNED_PDF = 'This PDF has no text layer. Scanning text from images is not supported.';

type StandaloneKind = 'EML' | 'MSG' | 'PDF' | 'DOCX' | 'TEXT' | 'HTML';

function standaloneFileKind(filename: string): StandaloneKind | null {
  const m = /\.(eml|msg|pdf|docx|txt|html?)$/i.exec(filename);
  if (!m) return null;
  const ext = m[1]!.toLowerCase();
  return ext === 'eml' ? 'EML' : ext === 'msg' ? 'MSG' : ext === 'pdf' ? 'PDF' : ext === 'docx' ? 'DOCX' : ext === 'txt' ? 'TEXT' : 'HTML';
}

/**
 * A file the standalone preview can import. PDF and Word content is given as the text the
 * server would extract, since the local preview does not parse binary files.
 */
interface StandaloneFile {
  filename: string;
  mimeType: string;
  content: string;
  /** Refusal the server would give on import (a scanned PDF). */
  importRefusal?: string;
}

/** About 245 KB of distinct log paragraphs: saved as three records. */
function standaloneLongLog(): string {
  return Array.from(
    { length: 240 },
    (_, i) => `Log entry ${i + 1}. ` + `Crew ${i % 7} checked culvert ${i} and logged routine drainage notes for the district. `.repeat(12).trim()
  ).join('\n\n');
}

const STANDALONE_EMAIL_WITH_FILES: StandaloneFile = {
  filename: 'Plow 14 claim.eml',
  mimeType: 'message/rfc822',
  content: [
    'From: Dana Ortiz <dana.ortiz@risk.example>',
    'To: Marcus Hale <marcus.hale@fleet.example>',
    'Subject: Signed repair contract',
    'Date: Tue, 3 Feb 2026 10:05:00 +0000',
    '',
    'The signed repair contract and the shop notes are attached.'
  ].join('\r\n')
};

const STANDALONE_EMAIL_FILES: StandaloneFile[] = [
  {
    filename: 'Contract.pdf',
    mimeType: 'application/pdf',
    content: 'Repair contract for trailer 14.\n\nVendor contact: vendor@repairs.example or (555) 204-7719.'
  },
  { filename: 'Shop notes.txt', mimeType: 'text/plain', content: 'The bracket was replaced and the trailer returned to service.' },
  { filename: 'Damage photo.png', mimeType: 'image/png', content: '' }
];

const STANDALONE_ATTACHMENTS: Array<IssueAttachmentItem & { content: string; files?: StandaloneFile[]; importRefusal?: string }> = [
  {
    id: '700101',
    filename: 'Dispatch notes.txt',
    mimeType: 'text/plain',
    size: 156,
    created: '',
    authorDisplayName: 'Priya Nand',
    supported: true,
    refusal: null,
    content:
      'Dispatch notes for the overnight plow run.\n\nThe operator called the dispatch desk at (555) 381-4410 after the contact.'
  },
  {
    id: '700102',
    filename: 'Scene photo.png',
    mimeType: 'image/png',
    size: 48_213,
    created: '',
    authorDisplayName: 'Marcus Hale',
    supported: false,
    refusal: STANDALONE_UNSUPPORTED_FILE,
    content: ''
  },
  {
    id: '700103',
    filename: STANDALONE_EMAIL_WITH_FILES.filename,
    mimeType: STANDALONE_EMAIL_WITH_FILES.mimeType,
    size: 61_408,
    created: '',
    authorDisplayName: 'Dana Ortiz',
    supported: true,
    refusal: null,
    content: STANDALONE_EMAIL_WITH_FILES.content,
    files: STANDALONE_EMAIL_FILES
  },
  {
    id: '700104',
    filename: 'Fleet maintenance log.txt',
    mimeType: 'text/plain',
    size: 251_000,
    created: '',
    authorDisplayName: 'Marcus Hale',
    supported: true,
    refusal: null,
    content: ''
  },
  {
    id: '700105',
    filename: 'Scanned permit.pdf',
    mimeType: 'application/pdf',
    size: 412_877,
    created: '',
    authorDisplayName: 'Priya Nand',
    supported: true,
    refusal: null,
    content: '',
    importRefusal: STANDALONE_SCANNED_PDF
  }
];

function standaloneAttachmentContent(a: (typeof STANDALONE_ATTACHMENTS)[number]): string {
  return a.id === '700104' ? standaloneLongLog() : a.content;
}

interface StandalonePrepared {
  title: string;
  custodianLabel?: string;
  sourceType: ResponsiveRecord['sourceType'];
  sourceRef: string;
  sourceTitle?: string;
  paragraphs: string[];
  messages: IngestPreviewMessage[];
  removedRepeatedParagraphs: number;
  removedQuotedLines: number;
  email?: ResponsiveRecord['email'];
  attachment?: ResponsiveRecord['attachment'];
  /** Files (attachments and a dropped .eml) over the record cap become numbered parts. */
  splitIntoParts?: boolean;
}

type StandalonePrepareResult = { ok: true; prepared: StandalonePrepared } | { ok: false; res: ResolverResult<never> };

function standaloneBlocks(text: string): string[] {
  return sanitizeText(text)
    .replace(/\r\n?/g, '\n')
    .split(/\n(?:[ \t]*\n)+/)
    .map((b) => b.trim())
    .filter((b) => b.length > 0);
}

function standaloneEmailPrepared(
  base: Omit<StandalonePrepared, 'paragraphs' | 'messages' | 'removedRepeatedParagraphs' | 'removedQuotedLines' | 'title' | 'email'>,
  split: ReturnType<typeof splitEmailThreadStandalone>,
  title: string | undefined,
  filename: string | undefined
): StandalonePrepared {
  let newestSubject: string | undefined;
  for (const m of split.messages) if (m.subject !== undefined) newestSubject = m.subject;
  return {
    ...base,
    title: title ?? newestSubject ?? filename ?? 'Email thread',
    paragraphs: recordParagraphsStandalone(split),
    messages: previewMessagesStandalone(split),
    removedRepeatedParagraphs: split.removedRepeatedParagraphs,
    removedQuotedLines: split.removedQuotedLines,
    email: {
      messageCount: split.messages.length,
      removedRepeatedParagraphs: split.removedRepeatedParagraphs,
      removedQuotedLines: split.removedQuotedLines
    }
  };
}

type StandaloneFileBase = Omit<StandalonePrepared, 'title' | 'paragraphs' | 'messages' | 'removedRepeatedParagraphs' | 'removedQuotedLines' | 'email'>;

function standalonePrepareFile(file: StandaloneFile, base: StandaloneFileBase, title: string | undefined): StandalonePrepareResult {
  const kind = standaloneFileKind(file.filename);
  if (kind === null) return { ok: false, res: { ok: false, errorCode: 'UNSUPPORTED_FILE_TYPE', message: STANDALONE_UNSUPPORTED_FILE } };
  if (file.importRefusal) return { ok: false, res: { ok: false, errorCode: 'UNREADABLE_FILE', message: file.importRefusal } };
  if (kind === 'EML') {
    const eml = readEmlStandalone(file.content);
    return { ok: true, prepared: standaloneEmailPrepared(base, splitEmailThreadStandalone(eml.body, eml.fields), title, file.filename) };
  }
  const paragraphs = standaloneBlocks(file.content);
  return {
    ok: true,
    prepared: {
      ...base,
      title: title ?? file.filename,
      paragraphs,
      messages: [{ headerParagraph: null, paragraphs }],
      removedRepeatedParagraphs: 0,
      removedQuotedLines: 0
    }
  };
}

interface StandalonePlannedRecord {
  paragraphs: string[];
  title: string;
  part?: { index: number; total: number };
  start: { card: number; paragraph: number };
}

type StandalonePlan =
  | { ok: true; records: StandalonePlannedRecord[]; cards: IngestPreviewMessage[] }
  | { ok: false; res: ResolverResult<never> };

/** Mirror of the server's planning: a file over the record cap becomes numbered parts. */
function standalonePlan(prepared: StandalonePrepared): StandalonePlan {
  const whole: StandalonePlan = {
    ok: true,
    records: [{ paragraphs: prepared.paragraphs, title: prepared.title, start: { card: 0, paragraph: -1 } }],
    cards: prepared.messages
  };
  if (prepared.splitIntoParts !== true || utf8ByteLength(prepared.paragraphs.join('\n\n')) <= MAX_RECORD_BYTES) return whole;
  const items: StandalonePartItem[] = [];
  prepared.messages.forEach((m, card) => {
    if (m.headerParagraph !== null) items.push({ text: m.headerParagraph, header: true, card });
    for (const text of m.paragraphs) items.push({ text, header: false, card });
  });
  const parts = splitIntoPartsStandalone(items, MAX_RECORD_BYTES);
  if (parts === null) return { ok: false, res: { ok: false, errorCode: 'SOURCE_TOO_LARGE', message: STANDALONE_TOO_MANY_PARTS } };
  const cards: IngestPreviewMessage[] = prepared.messages.map((m) => ({ ...m, paragraphs: [] }));
  const total = parts.length;
  const records = parts.map((part, k): StandalonePlannedRecord => {
    const first = part[0]!;
    const start = { card: first.card, paragraph: first.header ? -1 : cards[first.card]!.paragraphs.length };
    for (const it of part) if (!it.header) cards[it.card]!.paragraphs.push(it.text);
    const paragraphs = part.map((it) => it.text);
    return total === 1
      ? { paragraphs, title: prepared.title, start }
      : { paragraphs, title: partTitleStandalone(prepared.title, k + 1, total), part: { index: k + 1, total }, start };
  });
  return { ok: true, records, cards };
}

function standalonePrepare(source: IngestSourcePayload): StandalonePrepareResult {
  const plain = (prepared: Omit<StandalonePrepared, 'messages' | 'removedRepeatedParagraphs' | 'removedQuotedLines'>): StandalonePrepareResult => ({
    ok: true,
    prepared: {
      ...prepared,
      messages: [{ headerParagraph: null, paragraphs: prepared.paragraphs }],
      removedRepeatedParagraphs: 0,
      removedQuotedLines: 0
    }
  });
  if (source.type === 'STRUCTURED_PASTE') {
    return plain({
      title: source.title.trim(),
      ...(source.custodianLabel?.trim() ? { custodianLabel: source.custodianLabel.trim() } : {}),
      sourceType: 'STRUCTURED_PASTE',
      sourceRef: `paste:${Date.now()}`,
      paragraphs: standaloneBlocks(source.rawText)
    });
  }
  if (source.type === 'EMAIL_PASTE') {
    if (utf8ByteLength(source.rawText) > MAX_SOURCE_FILE_BYTES) {
      return {
        ok: false,
        res: {
          ok: false,
          errorCode: 'SOURCE_TOO_LARGE',
          message: source.format === 'EML' ? STANDALONE_FILE_TOO_LARGE : 'The pasted email is larger than 2 MB.'
        }
      };
    }
    const split =
      source.format === 'EML'
        ? (() => {
            const eml = readEmlStandalone(source.rawText);
            return splitEmailThreadStandalone(eml.body, eml.fields);
          })()
        : splitEmailThreadStandalone(source.rawText);
    return {
      ok: true,
      prepared: standaloneEmailPrepared(
        { sourceType: 'EMAIL_PASTE', sourceRef: 'email:paste', splitIntoParts: source.format === 'EML' },
        split,
        source.title,
        source.filename
      )
    };
  }
  if (source.type === 'JIRA_ATTACHMENT') {
    const key = source.sourceIssueKey.trim().toUpperCase();
    const file = STANDALONE_ATTACHMENTS.find((a) => a.id === source.attachmentId);
    if (!file) {
      return { ok: false, res: { ok: false, errorCode: 'ATTACHMENT_NOT_FOUND', message: 'The attachment is not on that issue.' } };
    }
    const parentKind = standaloneFileKind(file.filename);
    if (source.nestedIndex !== undefined && parentKind !== 'EML' && parentKind !== 'MSG') {
      return { ok: false, res: { ok: false, errorCode: 'ATTACHMENT_NOT_FOUND', message: STANDALONE_NOT_INSIDE_EMAIL } };
    }
    if (parentKind === null) {
      return { ok: false, res: { ok: false, errorCode: 'UNSUPPORTED_FILE_TYPE', message: STANDALONE_UNSUPPORTED_FILE } };
    }
    const common = {
      sourceType: 'JIRA_ATTACHMENT' as const,
      custodianLabel: `Jira issue ${key}`,
      splitIntoParts: true
    };
    if (source.nestedIndex === undefined) {
      const base = {
        ...common,
        sourceRef: `attachment:${file.id}`,
        sourceTitle: file.filename,
        attachment: { id: file.id, filename: file.filename, mimeType: file.mimeType, size: file.size, sourceIssueKey: key }
      };
      return standalonePrepareFile(
        { filename: file.filename, mimeType: file.mimeType, content: standaloneAttachmentContent(file), ...(file.importRefusal ? { importRefusal: file.importRefusal } : {}) },
        base,
        source.title
      );
    }
    const child = (file.files ?? [])[source.nestedIndex];
    if (!child) return { ok: false, res: { ok: false, errorCode: 'ATTACHMENT_NOT_FOUND', message: STANDALONE_NOT_INSIDE_EMAIL } };
    const base = {
      ...common,
      sourceRef: `attachment:${file.id}:${source.nestedIndex}`,
      sourceTitle: child.filename,
      attachment: {
        id: file.id,
        filename: child.filename,
        mimeType: child.mimeType,
        size: utf8ByteLength(child.content),
        sourceIssueKey: key,
        parentFilename: file.filename,
        nestedIndex: source.nestedIndex
      }
    };
    return standalonePrepareFile(child, base, source.title);
  }
  if (source.type === 'JIRA_ISSUE_THREAD') {
    const srcKey = source.sourceIssueKey.trim().toUpperCase();
    if (!/^[A-Z][A-Z0-9_]+-\d+$/.test(srcKey)) {
      return {
        ok: false,
        res: { ok: false, errorCode: 'INVALID_PAYLOAD', message: 'Invalid sourceIssueKey: expected format like OPS-42.' }
      };
    }
    return plain({
      title: `${srcKey}: Custodian thread export`,
      custodianLabel: `Jira issue ${srcKey}`,
      sourceType: 'JIRA_ISSUE_THREAD',
      sourceRef: srcKey,
      paragraphs: standaloneBlocks(
        [
          `Custodian discussion summary imported from ${srcKey}.`,
          '[Comment by Alex Rivera] Verified responsive inspection memo and contact j.miller@cityworks.example.'
        ].join('\n\n')
      )
    });
  }
  if (!STANDALONE_STATE.confluence.available) {
    return { ok: false, res: { ok: false, errorCode: 'CONFLUENCE_UNAVAILABLE', message: 'Confluence is not connected on this site.' } };
  }
  const page = STANDALONE_PAGES.find((p) => p.id === source.pageId);
  if (!page) {
    return { ok: false, res: { ok: false, errorCode: 'CONFLUENCE_REQUEST_FAILED', message: 'Confluence page not found.' } };
  }
  return plain({ title: page.title, sourceType: 'CONFLUENCE_PAGE', sourceRef: page.id, paragraphs: standaloneBlocks(page.paragraphs.join('\n\n')) });
}

/** The record cap and empty check, applied to the paragraphs exactly as saving would. */
function standaloneCheckRecord(paragraphs: readonly string[]): ResolverResult<never> | null {
  const actualBytes = utf8ByteLength(paragraphs.join('\n\n'));
  if (actualBytes > MAX_RECORD_BYTES) {
    return {
      ok: false,
      errorCode: 'RECORD_EXCEEDS_100KB_LIMIT',
      message: `The record is ${actualBytes} bytes; the limit is ${MAX_RECORD_BYTES} bytes.`,
      details: { actualBytes, maxBytes: MAX_RECORD_BYTES }
    };
  }
  if (paragraphs.length === 0) return { ok: false, errorCode: 'EMPTY_RECORD', message: 'The record has no text to import.' };
  return null;
}

function standaloneViewerRefusal(): ResolverResult<never> | null {
  return readSearchParams().get('viewer') === 'true'
    ? { ok: false, errorCode: 'INSUFFICIENT_PERMISSION', message: 'You do not have the Jira permissions this action needs.' }
    : null;
}

function handleStandaloneResolver<T>(
  key: string,
  payload: Record<string, unknown>
): ResolverResult<T> {
  ensureStandaloneInitialized();
  const nowIso = new Date().toISOString();
  const today = todayIsoUtc();

  switch (key) {
    case 'getWorkspaceBootstrap': {
      const params = readSearchParams();
      const isViewer = params.get('viewer') === 'true';
      const sortedCases = [...STANDALONE_STATE.cases.values()]
        .sort((a, b) => issueSortNumber(a.case.issueKey) - issueSortNumber(b.case.issueKey))
        .map(toSummaryView);
      const bootstrap: WorkspaceBootstrap = {
        projectKey: 'PRR',
        currentUser: { accountId: 'officer-demo-1', displayName: 'Jordan Clerk', timeZone: 'UTC' },
        permissions: { canEdit: !isViewer, canCreate: !isViewer, canManageGate: standaloneCanManageGate() },
        confluence: STANDALONE_STATE.confluence,
        cases: sortedCases,
        demo: {
          seeded: STANDALONE_STATE.demoEntries.length > 0,
          entries: [...STANDALONE_STATE.demoEntries]
        }
      };
      return { ok: true, data: bootstrap as T };
    }

    case 'resolveUserDisplayNames': {
      const ids = Array.isArray(payload.accountIds) ? payload.accountIds : [];
      const users: Record<string, string> = {};
      for (const id of ids) {
        if (id === 'officer-demo-1' || id === 'acct-officer-1') {
          users[id] = 'Jordan Clerk';
        }
      }
      return { ok: true, data: { users } as T };
    }

    case 'getCaseBundle': {
      const issueKey = String(payload.issueKey ?? '');
      const data = STANDALONE_STATE.cases.get(issueKey);
      if (!data) {
        return {
          ok: false,
          errorCode: 'CASE_NOT_FOUND',
          message: 'No public records case is tracked for this issue.'
        };
      }
      return { ok: true, data: toBundleView(data) as T };
    }

    case 'getCaseSummary': {
      const params = readSearchParams();
      if (params.get('tracked') === 'false') {
        const issueKey = String(payload.issueKey ?? '');
        const existing = STANDALONE_STATE.cases.get(issueKey);
        if (!existing) {
          return { ok: true, data: { tracked: false } as T };
        }
      }
      const issueKey = String(payload.issueKey ?? '');
      const data = STANDALONE_STATE.cases.get(issueKey);
      if (!data) {
        return { ok: true, data: { tracked: false } as T };
      }
      return { ok: true, data: toSummaryView(data) as T };
    }

    case 'simulateClosureGate': {
      const issueKey = String(payload.issueKey ?? '');
      const data = STANDALONE_STATE.cases.get(issueKey);
      if (!data) {
        return {
          ok: false,
          errorCode: 'CASE_NOT_FOUND',
          message: 'No public records case is tracked for this issue.'
        };
      }
      return { ok: true, data: evaluateStandaloneGates(data) as T };
    }

    case 'createCase': {
      const mode = String(payload.mode ?? 'CREATE_ISSUE');
      const requestTitle = String(payload.requestTitle ?? '').trim();
      if (!requestTitle) {
        return { ok: false, errorCode: 'INVALID_PAYLOAD', message: 'Request title is required.' };
      }
      const issueKey =
        mode === 'EXISTING_ISSUE'
          ? String(payload.issueKey ?? '').trim().toUpperCase()
          : `PRR-${STANDALONE_STATE.nextIssueNum++}`;
      if (!/^[A-Z][A-Z0-9_]+-\d+$/.test(issueKey)) {
        return {
          ok: false,
          errorCode: 'INVALID_PAYLOAD',
          message: 'Invalid issueKey: expected format like PRR-14.'
        };
      }
      if (STANDALONE_STATE.cases.has(issueKey)) {
        return {
          ok: false,
          errorCode: 'CASE_ALREADY_EXISTS',
          message: 'A public records case already exists for this issue.'
        };
      }
      const receivedOn = typeof payload.receivedOn === 'string' && payload.receivedOn ? payload.receivedOn : today;
      if (receivedOn > today) {
        return {
          ok: false,
          errorCode: 'INVALID_PAYLOAD',
          message: 'Invalid receivedOn: must not be in the future.'
        };
      }
      const baseBusinessDays =
        typeof payload.baseBusinessDays === 'number' ? payload.baseBusinessDays : 20;
      const customHolidays = Array.isArray(payload.customHolidays)
        ? payload.customHolidays.filter((x): x is string => typeof x === 'string')
        : [];
      const requesterLabel =
        typeof payload.requesterLabel === 'string' && payload.requesterLabel.trim().length > 0
          ? payload.requesterLabel.trim()
          : undefined;
      const newCase: PrrCase = {
        issueKey,
        requestTitle,
        ...(requesterLabel ? { requesterLabel } : {}),
        status: 'INTAKE',
        revision: 1,
        timeZone: typeof payload.timeZone === 'string' && payload.timeZone ? payload.timeZone : 'UTC',
        receivedOn,
        baseBusinessDays,
        useFederalHolidays: payload.useFederalHolidays !== false,
        customHolidays,
        holds: [],
        extensions: [],
        records: [],
        noResponsiveRecordsDetermination: null,
        createdAt: nowIso,
        createdBy: 'officer-demo-1',
        finalizedAt: null,
        finalizedOn: null,
        officerAccountId: null,
        isDemo: false,
        demoSeedId: null
      };
      const data: StandaloneCaseData = {
        case: newCase,
        records: [],
        findings: [],
        redactions: [],
        conflicts: [],
        receipt: null
      };
      STANDALONE_STATE.cases.set(issueKey, data);
      return { ok: true, data: toBundleView(data) as T };
    }

    case 'ingestRecord': {
      const issueKey = String(payload.issueKey ?? '');
      const check = checkRevisionAndWritable(issueKey, Number(payload.expectedCaseRevision ?? 0));
      if (!check.ok) return check.res;
      const source = payload.source as IngestSourcePayload | undefined;
      if (!source) {
        return { ok: false, errorCode: 'INVALID_PAYLOAD', message: 'Ingestion source is required.' };
      }

      const viewerRefusal = standaloneViewerRefusal();
      if (viewerRefusal) return viewerRefusal;
      const prep = standalonePrepare(source);
      if (!prep.ok) return prep.res;
      const prepared = prep.prepared;
      const plan = standalonePlan(prepared);
      if (!plan.ok) return plan.res;
      for (const planned of plan.records) {
        const recordCheck = standaloneCheckRecord(planned.paragraphs);
        if (recordCheck) return recordCheck;
      }

      const baseId = `rec-${Date.now().toString(36)}-${check.data.records.length + 1}`;
      const records: ResponsiveRecord[] = plan.records.map((planned) => {
        const recordId = planned.part ? `${baseId}-p${planned.part.index}` : baseId;
        const built = buildRecordFromParagraphs(
          issueKey,
          recordId,
          planned.title || 'Ingested record',
          prepared.custodianLabel,
          prepared.sourceType,
          prepared.sourceRef,
          planned.paragraphs,
          nowIso
        );
        return {
          ...built,
          ...(prepared.sourceTitle ? { sourceTitle: prepared.sourceTitle } : {}),
          ...(prepared.attachment ? { attachment: prepared.attachment } : {}),
          ...(prepared.email ? { email: prepared.email } : {}),
          ...(planned.part ? { part: planned.part } : {})
        };
      });
      const findings = records.flatMap((record) => scanStandalonePii(record));
      check.data.records = [...check.data.records, ...records];
      check.data.findings = [...check.data.findings, ...findings];
      check.data.case = {
        ...check.data.case,
        status: check.data.case.status === 'INTAKE' ? 'GATHERING' : check.data.case.status,
        revision: check.data.case.revision + 1,
        records: [
          ...check.data.case.records,
          ...records.map((record) => ({
            recordId: record.recordId,
            title: record.title,
            sourceType: record.sourceType,
            sourceHash: record.sourceHash,
            paragraphCount: record.paragraphs.length
          }))
        ]
      };
      recomputeStandaloneConflicts(check.data);

      const res: IngestResult = {
        recordId: records[0]!.recordId,
        recordIds: records.map((r) => r.recordId),
        paragraphCount: records.reduce((n, r) => n + r.paragraphs.length, 0),
        findingsCount: findings.length,
        activeConflicts: check.data.conflicts.filter((c) => c.status === 'ACTIVE').length,
        view: toBundleView(check.data)
      };
      return { ok: true, data: res as T };
    }

    case 'previewIngestSource': {
      const viewerRefusal = standaloneViewerRefusal();
      if (viewerRefusal) return viewerRefusal;
      const issueKey = String(payload.issueKey ?? '');
      if (!STANDALONE_STATE.cases.has(issueKey)) {
        return { ok: false, errorCode: 'CASE_NOT_FOUND', message: 'No public records case is tracked for this issue.' };
      }
      const source = payload.source as IngestSourcePayload | undefined;
      if (!source) return { ok: false, errorCode: 'INVALID_PAYLOAD', message: 'Ingestion source is required.' };
      const prep = standalonePrepare(source);
      if (!prep.ok) return prep.res;
      const plan = standalonePlan(prep.prepared);
      if (!plan.ok) return plan.res;
      for (const planned of plan.records) {
        const recordCheck = standaloneCheckRecord(planned.paragraphs);
        if (recordCheck) return recordCheck;
      }
      const bytes = plan.records.map((r) => utf8ByteLength(r.paragraphs.join('\n\n')));
      const preview: IngestPreview = {
        title: prep.prepared.title,
        messages: plan.cards,
        removedRepeatedParagraphs: prep.prepared.removedRepeatedParagraphs,
        removedQuotedLines: prep.prepared.removedQuotedLines,
        normalizedBytes: bytes.reduce((n, b) => n + b, 0),
        paragraphCount: plan.records.reduce((n, r) => n + r.paragraphs.length, 0),
        parts:
          plan.records.length > 1
            ? plan.records.map((r, k) => ({
                index: k + 1,
                total: plan.records.length,
                title: r.title,
                paragraphCount: r.paragraphs.length,
                normalizedBytes: bytes[k]!,
                start: r.start
              }))
            : []
      };
      return { ok: true, data: preview as T };
    }

    case 'listIssueAttachments': {
      const viewerRefusal = standaloneViewerRefusal();
      if (viewerRefusal) return viewerRefusal;
      const sourceKey = String(payload.sourceIssueKey ?? '').trim().toUpperCase();
      if (!/^[A-Z][A-Z0-9_]+-\d+$/.test(sourceKey)) {
        return { ok: false, errorCode: 'INVALID_PAYLOAD', message: 'Invalid sourceIssueKey: malformed.' };
      }
      const items: IssueAttachmentItem[] = STANDALONE_ATTACHMENTS.map(({ content: _content, files, importRefusal: _refusal, ...item }) => ({
        ...item,
        ...(files
          ? {
              children: files.map((f, index) => {
                const supported = standaloneFileKind(f.filename) !== null;
                return {
                  parentId: item.id,
                  index,
                  filename: f.filename,
                  mimeType: f.mimeType,
                  size: f.filename.endsWith('.png') ? 183_220 : utf8ByteLength(f.content),
                  supported,
                  refusal: supported ? null : STANDALONE_UNSUPPORTED_FILE
                };
              })
            }
          : {})
      }));
      return { ok: true, data: { items } as T };
    }

    case 'rescanPii': {
      const issueKey = String(payload.issueKey ?? '');
      const check = checkRevisionAndWritable(issueKey, Number(payload.expectedCaseRevision ?? 0));
      if (!check.ok) return check.res;
      const recordId = String(payload.recordId ?? '');
      const rec = check.data.records.find((r) => r.recordId === recordId);
      if (!rec) {
        return { ok: false, errorCode: 'RECORD_NOT_FOUND', message: 'The record is not part of this case.' };
      }
      const existing = check.data.findings.filter((f) => f.recordId === recordId);
      const fresh = scanStandalonePii(rec);
      const byKey = new Map(existing.map((f) => [`${f.paragraphId}:${f.startOffset}:${f.endOffset}:${f.piiType}`, f]));
      const merged = fresh.map((f) => byKey.get(`${f.paragraphId}:${f.startOffset}:${f.endOffset}:${f.piiType}`) ?? f);
      check.data.findings = [...check.data.findings.filter((f) => f.recordId !== recordId), ...merged];
      check.data.case = { ...check.data.case, revision: check.data.case.revision + 1 };
      return { ok: true, data: toBundleView(check.data) as T };
    }

    case 'resolvePiiFinding': {
      const issueKey = String(payload.issueKey ?? '');
      const check = checkRevisionAndWritable(issueKey, Number(payload.expectedCaseRevision ?? 0));
      if (!check.ok) return check.res;
      const recordId = String(payload.recordId ?? '');
      const findingId = String(payload.findingId ?? '');
      const action = String(payload.action ?? '');
      const finding = check.data.findings.find((f) => f.id === findingId && f.recordId === recordId);
      if (!finding) {
        return { ok: false, errorCode: 'FINDING_NOT_FOUND', message: 'The PII finding is not part of this record.' };
      }
      if (finding.status !== 'DETECTED') {
        return { ok: false, errorCode: 'FINDING_ALREADY_RESOLVED', message: 'This PII finding was already resolved.' };
      }
      const quotes = collectSensitiveQuotes(check.data.redactions, check.data.findings, [finding.exactQuote]);

      if (action === 'CONVERT') {
        const rationale = String(payload.rationale ?? '').trim();
        if (rationale.length < MIN_RATIONALE_LENGTH) {
          return {
            ok: false,
            errorCode: 'RATIONALE_TOO_SHORT',
            message: `Rationale must be at least ${MIN_RATIONALE_LENGTH} characters.`
          };
        }
        if (checkClientQuoteLeak(rationale, quotes).leaked) {
          return {
            ok: false,
            errorCode: 'RATIONALE_CONTAINS_QUOTE',
            message: 'Free text must not reproduce the redacted quote.'
          };
        }
        const exemptionCode = (payload.exemptionCode as ExemptionCode | undefined) ?? finding.suggestedExemptionCode;
        const newItem: RedactionItem = {
          id: `red-pii-${Date.now().toString(36)}-${check.data.redactions.length + 1}`,
          issueKey,
          recordId,
          paragraphId: finding.paragraphId,
          exactQuote: finding.exactQuote,
          startOffset: finding.startOffset,
          endOffset: finding.endOffset,
          exemptionCode,
          rationale,
          source: 'PII_RADAR',
          humanDecision: 'UPHELD',
          proposedBy: 'officer-demo-1',
          proposedAt: nowIso,
          decidedBy: 'officer-demo-1',
          decidedAt: nowIso,
          sourceFindingId: finding.id
        };
        check.data.redactions = [...check.data.redactions, newItem];
        check.data.findings = check.data.findings.map((f) =>
          f.id === finding.id
            ? { ...f, status: 'CONVERTED_TO_REDACTION', resolvedBy: 'officer-demo-1', resolvedAt: nowIso }
            : f
        );
        reconcileStandaloneCoveredSpan(check.data, newItem, nowIso);
      } else {
        const note = String(payload.dismissalNote ?? '').trim();
        if (note.length < MIN_ACK_NOTE_LENGTH) {
          return {
            ok: false,
            errorCode: 'ACK_NOTE_TOO_SHORT',
            message: `Acknowledgment note must be at least ${MIN_ACK_NOTE_LENGTH} characters.`
          };
        }
        if (checkClientQuoteLeak(note, quotes).leaked) {
          return {
            ok: false,
            errorCode: 'RATIONALE_CONTAINS_QUOTE',
            message: 'Free text must not reproduce the redacted quote.'
          };
        }
        check.data.findings = check.data.findings.map((f) =>
          f.id === finding.id
            ? { ...f, status: 'DISMISSED', resolvedBy: 'officer-demo-1', resolvedAt: nowIso, dismissalNote: note }
            : f
        );
      }
      recomputeStandaloneConflicts(check.data);
      check.data.case = { ...check.data.case, revision: check.data.case.revision + 1 };
      return { ok: true, data: toBundleView(check.data) as T };
    }

    case 'createManualRedaction': {
      const issueKey = String(payload.issueKey ?? '');
      const check = checkRevisionAndWritable(issueKey, Number(payload.expectedCaseRevision ?? 0));
      if (!check.ok) return check.res;
      const recordId = String(payload.recordId ?? '');
      const paragraphId = String(payload.paragraphId ?? '');
      const exactQuote = sanitizeText(String(payload.exactQuote ?? ''));
      const exemptionCode = payload.exemptionCode as ExemptionCode;
      const rationale = String(payload.rationale ?? '').trim();
      const record = check.data.records.find((r) => r.recordId === recordId);
      const paragraph = record?.paragraphs.find((p) => p.id === paragraphId);
      if (!record || !paragraph) {
        return { ok: false, errorCode: 'PARAGRAPH_NOT_FOUND', message: 'The paragraph is not part of this record.' };
      }
      if (exactQuote.trim().length === 0) {
        return { ok: false, errorCode: 'EMPTY_QUOTE', message: 'Exact quote cannot be empty.' };
      }
      const firstIndex = paragraph.text.indexOf(exactQuote);
      if (firstIndex === -1) {
        return {
          ok: false,
          errorCode: 'NON_VERBATIM_QUOTE',
          message: 'The quote must be copied exactly from the paragraph text.',
          details: { paragraphId, targetParagraphText: paragraph.text }
        };
      }
      const startOffset =
        typeof payload.startOffset === 'number' &&
        paragraph.text.slice(payload.startOffset, payload.startOffset + exactQuote.length) === exactQuote
          ? payload.startOffset
          : firstIndex;
      if (rationale.length < MIN_RATIONALE_LENGTH) {
        return {
          ok: false,
          errorCode: 'RATIONALE_TOO_SHORT',
          message: `Rationale must be at least ${MIN_RATIONALE_LENGTH} characters.`
        };
      }
      const quotes = collectSensitiveQuotes(check.data.redactions, check.data.findings, [exactQuote]);
      if (checkClientQuoteLeak(rationale, quotes).leaked) {
        return {
          ok: false,
          errorCode: 'RATIONALE_CONTAINS_QUOTE',
          message: 'Free text must not reproduce the redacted quote.'
        };
      }
      const endOffset = startOffset + exactQuote.length;
      if (
        check.data.redactions.some(
          (r) =>
            r.recordId === recordId &&
            r.paragraphId === paragraphId &&
            r.humanDecision === 'UPHELD' &&
            r.startOffset === startOffset &&
            r.endOffset === endOffset
        )
      ) {
        return {
          ok: false,
          errorCode: 'DUPLICATE_REDACTION',
          message: 'An upheld redaction already covers exactly this text.'
        };
      }
      const item: RedactionItem = {
        id: `red-man-${Date.now().toString(36)}-${check.data.redactions.length + 1}`,
        issueKey,
        recordId,
        paragraphId,
        exactQuote,
        startOffset,
        endOffset,
        exemptionCode,
        rationale,
        source: 'OFFICER_MANUAL',
        humanDecision: 'UPHELD',
        proposedBy: 'officer-demo-1',
        proposedAt: nowIso,
        decidedBy: 'officer-demo-1',
        decidedAt: nowIso
      };
      check.data.redactions = [...check.data.redactions, item];
      reconcileStandaloneCoveredSpan(check.data, item, nowIso);
      recomputeStandaloneConflicts(check.data);
      check.data.case = { ...check.data.case, revision: check.data.case.revision + 1 };
      return { ok: true, data: toBundleView(check.data) as T };
    }

    case 'decideRedaction': {
      const issueKey = String(payload.issueKey ?? '');
      const check = checkRevisionAndWritable(issueKey, Number(payload.expectedCaseRevision ?? 0));
      if (!check.ok) return check.res;
      const recordId = String(payload.recordId ?? '');
      const redactionId = String(payload.redactionId ?? '');
      const decision = payload.decision as 'UPHELD' | 'REJECTED';
      const item = check.data.redactions.find((r) => r.id === redactionId && r.recordId === recordId);
      if (!item) {
        return { ok: false, errorCode: 'REDACTION_NOT_FOUND', message: 'The redaction is not part of this record.' };
      }
      if (
        item.humanDecision === 'SUPERSEDED' ||
        (item.humanDecision === 'UPHELD' && decision === 'UPHELD') ||
        (item.humanDecision === 'REJECTED' && decision === 'REJECTED')
      ) {
        return {
          ok: false,
          errorCode: 'INVALID_STATUS_TRANSITION',
          message: `A ${item.humanDecision} redaction cannot be marked ${decision}.`
        };
      }
      const finalCode = (payload.exemptionCode as ExemptionCode | undefined) ?? item.exemptionCode;
      const finalRationale =
        typeof payload.rationale === 'string' ? payload.rationale.trim() : item.rationale;
      const decisionNote =
        typeof payload.decisionNote === 'string' && payload.decisionNote.trim().length > 0
          ? payload.decisionNote.trim()
          : undefined;
      const quotes = collectSensitiveQuotes(check.data.redactions, check.data.findings, [item.exactQuote]);

      if (decision === 'UPHELD') {
        if (finalRationale.length < MIN_RATIONALE_LENGTH) {
          return {
            ok: false,
            errorCode: 'RATIONALE_TOO_SHORT',
            message: `Rationale must be at least ${MIN_RATIONALE_LENGTH} characters.`
          };
        }
        if (checkClientQuoteLeak(finalRationale, quotes).leaked) {
          return {
            ok: false,
            errorCode: 'RATIONALE_CONTAINS_QUOTE',
            message: 'Free text must not reproduce the redacted quote.'
          };
        }
      }
      if (decisionNote && checkClientQuoteLeak(decisionNote, quotes).leaked) {
        return {
          ok: false,
          errorCode: 'RATIONALE_CONTAINS_QUOTE',
          message: 'Free text must not reproduce the redacted quote.'
        };
      }

      const updated: RedactionItem = {
        ...item,
        exemptionCode: finalCode,
        rationale: finalRationale,
        humanDecision: decision,
        decidedBy: 'officer-demo-1',
        decidedAt: nowIso
      };
      if (decisionNote) updated.decisionNote = decisionNote;
      else delete updated.decisionNote;

      check.data.redactions = check.data.redactions.map((r) => (r.id === item.id ? updated : r));
      if (decision === 'UPHELD') {
        reconcileStandaloneCoveredSpan(check.data, updated, nowIso);
      } else if (item.humanDecision === 'UPHELD' && decision === 'REJECTED') {
        reopenStandaloneUncoveredSpan(check.data, updated, nowIso);
      }
      recomputeStandaloneConflicts(check.data);
      check.data.case = { ...check.data.case, revision: check.data.case.revision + 1 };
      return { ok: true, data: toBundleView(check.data) as T };
    }

    case 'acknowledgeConflict': {
      const issueKey = String(payload.issueKey ?? '');
      const check = checkRevisionAndWritable(issueKey, Number(payload.expectedCaseRevision ?? 0));
      if (!check.ok) return check.res;
      const conflictId = String(payload.conflictId ?? '');
      const note = String(payload.note ?? '').trim();
      if (note.length < MIN_ACK_NOTE_LENGTH) {
        return {
          ok: false,
          errorCode: 'ACK_NOTE_TOO_SHORT',
          message: `Acknowledgment note must be at least ${MIN_ACK_NOTE_LENGTH} characters.`
        };
      }
      const quotes = collectSensitiveQuotes(check.data.redactions, check.data.findings);
      if (checkClientQuoteLeak(note, quotes).leaked) {
        return {
          ok: false,
          errorCode: 'RATIONALE_CONTAINS_QUOTE',
          message: 'Free text must not reproduce the redacted quote.'
        };
      }
      const found = check.data.conflicts.find((c) => c.id === conflictId && c.status === 'ACTIVE');
      if (!found) {
        return { ok: false, errorCode: 'CONFLICT_NOT_FOUND', message: 'No active precedent conflict has this id.' };
      }
      check.data.conflicts = check.data.conflicts.map((c) =>
        c.id === conflictId
          ? {
              ...c,
              acknowledged: true,
              acknowledgmentNote: note,
              acknowledgedBy: 'officer-demo-1',
              acknowledgedAt: nowIso
            }
          : c
      );
      check.data.case = { ...check.data.case, revision: check.data.case.revision + 1 };
      return { ok: true, data: toBundleView(check.data) as T };
    }

    case 'pauseHold': {
      const issueKey = String(payload.issueKey ?? '');
      const check = checkRevisionAndWritable(issueKey, Number(payload.expectedCaseRevision ?? 0));
      if (!check.ok) return check.res;
      const reason = String(payload.reason ?? '').trim();
      if (!reason) {
        return { ok: false, errorCode: 'INVALID_PAYLOAD', message: 'Hold reason is required.' };
      }
      if (check.data.case.holds.some((h) => h.resumedOn === null)) {
        return { ok: false, errorCode: 'HOLD_ALREADY_OPEN', message: 'A clarification hold is already open.' };
      }
      const quotes = collectSensitiveQuotes(check.data.redactions, check.data.findings);
      if (checkClientQuoteLeak(reason, quotes).leaked) {
        return {
          ok: false,
          errorCode: 'RATIONALE_CONTAINS_QUOTE',
          message: 'Free text must not reproduce the redacted quote.'
        };
      }
      const hold: HoldInterval = {
        id: `hold-${Date.now().toString(36)}`,
        startedOn: today,
        resumedOn: null,
        reason,
        actorAccountId: 'officer-demo-1'
      };
      check.data.case = {
        ...check.data.case,
        status: 'ON_HOLD',
        revision: check.data.case.revision + 1,
        holds: [...check.data.case.holds, hold]
      };
      return { ok: true, data: toBundleView(check.data) as T };
    }

    case 'resumeHold': {
      const issueKey = String(payload.issueKey ?? '');
      const check = checkRevisionAndWritable(issueKey, Number(payload.expectedCaseRevision ?? 0));
      if (!check.ok) return check.res;
      const open = check.data.case.holds.find((h) => h.resumedOn === null);
      if (!open) {
        return { ok: false, errorCode: 'NO_OPEN_HOLD', message: 'There is no open clarification hold.' };
      }
      check.data.case = {
        ...check.data.case,
        status: check.data.case.status === 'ON_HOLD' ? 'REVIEWING' : check.data.case.status,
        revision: check.data.case.revision + 1,
        holds: check.data.case.holds.map((h) => (h.id === open.id ? { ...h, resumedOn: today } : h))
      };
      return { ok: true, data: toBundleView(check.data) as T };
    }

    case 'grantExtension': {
      const issueKey = String(payload.issueKey ?? '');
      const check = checkRevisionAndWritable(issueKey, Number(payload.expectedCaseRevision ?? 0));
      if (!check.ok) return check.res;
      const days = Number(payload.addedBusinessDays ?? 0);
      const statutoryBasis = String(payload.statutoryBasis ?? '').trim();
      if (!Number.isInteger(days) || days < 1 || days > 60) {
        return { ok: false, errorCode: 'INVALID_PAYLOAD', message: 'addedBusinessDays must be between 1 and 60.' };
      }
      if (statutoryBasis.length < MIN_RATIONALE_LENGTH) {
        return {
          ok: false,
          errorCode: 'INVALID_PAYLOAD',
          message: `Statutory basis must be at least ${MIN_RATIONALE_LENGTH} characters.`
        };
      }
      const quotes = collectSensitiveQuotes(check.data.redactions, check.data.findings);
      if (checkClientQuoteLeak(statutoryBasis, quotes).leaked) {
        return {
          ok: false,
          errorCode: 'RATIONALE_CONTAINS_QUOTE',
          message: 'Free text must not reproduce the redacted quote.'
        };
      }
      check.data.case = {
        ...check.data.case,
        revision: check.data.case.revision + 1,
        extensions: [
          ...check.data.case.extensions,
          {
            id: `ext-${Date.now().toString(36)}`,
            addedBusinessDays: days,
            statutoryBasis,
            grantedOn: today,
            actorAccountId: 'officer-demo-1'
          }
        ]
      };
      return { ok: true, data: toBundleView(check.data) as T };
    }

    case 'signNoResponsiveRecords': {
      const issueKey = String(payload.issueKey ?? '');
      const check = checkRevisionAndWritable(issueKey, Number(payload.expectedCaseRevision ?? 0));
      if (!check.ok) return check.res;
      if (check.data.records.length > 0) {
        return {
          ok: false,
          errorCode: 'RECORDS_ALREADY_INGESTED',
          message: 'Responsive records are already ingested for this case.'
        };
      }
      const rationale = String(payload.rationale ?? '').trim();
      if (rationale.length < MIN_RATIONALE_LENGTH) {
        return {
          ok: false,
          errorCode: 'RATIONALE_TOO_SHORT',
          message: `Rationale must be at least ${MIN_RATIONALE_LENGTH} characters.`
        };
      }
      check.data.case = {
        ...check.data.case,
        revision: check.data.case.revision + 1,
        noResponsiveRecordsDetermination: {
          signed: true,
          rationale,
          officerAccountId: 'officer-demo-1',
          signedAt: nowIso
        }
      };
      return { ok: true, data: toBundleView(check.data) as T };
    }

    case 'transitionCaseStatus': {
      const issueKey = String(payload.issueKey ?? '');
      const to = payload.to as CaseStatus;
      const check = checkRevisionAndWritable(issueKey, Number(payload.expectedCaseRevision ?? 0), true);
      if (!check.ok) return check.res;
      const from = check.data.case.status;
      if (from === 'READY_FOR_RELEASE' && to !== 'REVIEWING') {
        return {
          ok: false,
          errorCode: 'CASE_LOCKED_FOR_RELEASE',
          message: 'This case is locked for release. Move it back to review to make changes.'
        };
      }
      const allowed =
        ((from === 'INTAKE' || from === 'GATHERING') && to === 'REVIEWING') ||
        (from === 'REVIEWING' && to === 'READY_FOR_RELEASE') ||
        (from === 'READY_FOR_RELEASE' && to === 'REVIEWING');
      if (!allowed) {
        return {
          ok: false,
          errorCode: 'INVALID_STATUS_TRANSITION',
          message: `The case cannot move from ${from} to ${to} here.`
        };
      }
      if (to === 'READY_FOR_RELEASE') {
        const gates = evaluateStandaloneGates(check.data);
        if (!gates.preReleasePassed) {
          return {
            ok: false,
            errorCode: 'GATES_NOT_SATISFIED',
            message: 'The case does not yet pass every pre-release gate.',
            details: { failingGates: gates.gates.slice(0, 5).filter((g) => !g.passed).map((g) => g.id) }
          };
        }
      }
      check.data.case = {
        ...check.data.case,
        status: to,
        revision: check.data.case.revision + 1
      };
      return { ok: true, data: toBundleView(check.data) as T };
    }

    case 'listConfluenceSpaces': {
      if (!STANDALONE_STATE.confluence.available) {
        return { ok: true, data: { available: false, items: [], nextCursor: null } as T };
      }
      return { ok: true, data: { available: true, items: STANDALONE_SPACES, nextCursor: null } as T };
    }

    case 'searchConfluencePages': {
      if (!STANDALONE_STATE.confluence.available) {
        return { ok: true, data: { available: false, items: [], nextCursor: null } as T };
      }
      const spaceId = typeof payload.spaceId === 'string' ? payload.spaceId : undefined;
      const titleContains =
        typeof payload.titleContains === 'string' ? payload.titleContains.trim().toLowerCase() : '';
      const filtered = STANDALONE_PAGES.filter(
        (p) =>
          (!spaceId || p.spaceId === spaceId) &&
          (!titleContains || p.title.toLowerCase().includes(titleContains))
      ).map(({ id, title, spaceId: sid }) => ({ id, title, spaceId: sid }));
      return { ok: true, data: { available: true, items: filtered, nextCursor: null } as T };
    }

    case 'listIssueTransitions': {
      return { ok: true, data: { transitions: STANDALONE_TRANSITIONS } as T };
    }

    case 'executeIssueTransition': {
      const issueKey = String(payload.issueKey ?? '');
      const transitionId = String(payload.transitionId ?? '');
      const data = STANDALONE_STATE.cases.get(issueKey);
      if (transitionId === '31' && data) {
        const gates = evaluateStandaloneGates(data);
        if (!gates.passed && !STANDALONE_STATE.gateAttached) {
          // Without the validator Jira lets a blocked case through: the preview records the bypass.
          STANDALONE_STATE.gate = 'MISSING';
          const slipped: ExecuteTransitionResult = { executed: true, caseStatus: data.case.status, gateAttachment: 'MISSING' };
          return { ok: true, data: slipped as T };
        }
        if (!gates.passed) {
          return {
            ok: false,
            errorCode: 'JIRA_TRANSITION_REJECTED',
            message: 'Jira rejected the transition.',
            details: { messages: [`PRR Closure Gate Blocked: ${gates.blockingSummary}`] }
          };
        }
        if (data.case.status === 'RELEASED') {
          data.case = { ...data.case, status: 'CLOSED', revision: data.case.revision + 1 };
        }
      }
      const result: ExecuteTransitionResult = {
        executed: true,
        caseStatus: data ? data.case.status : null,
        gateAttachment: STANDALONE_STATE.gate
      };
      return { ok: true, data: result as T };
    }

    case 'syncCaseClosure': {
      const data = STANDALONE_STATE.cases.get(String(payload.issueKey ?? ''));
      if (!data) {
        return { ok: false, errorCode: 'CASE_NOT_FOUND', message: 'No public records case is tracked for this issue.' };
      }
      return { ok: true, data: { status: data.case.status, changed: false } as T };
    }

    case 'verifyReceiptIntegrity': {
      const data = STANDALONE_STATE.cases.get(String(payload.issueKey ?? ''));
      if (!data) {
        return { ok: false, errorCode: 'CASE_NOT_FOUND', message: 'No public records case is tracked for this issue.' };
      }
      const sha = data.receipt?.sha256 ?? null;
      const result: VerifyReceiptResult = {
        verification: {
          valid: sha !== null,
          storedPayloadIntact: sha !== null,
          stateMatchesReceipt: sha !== null,
          expectedSha256: sha,
          actualSha256: sha
        },
        gates: evaluateStandaloneGates(data),
        checkedAt: nowIso
      };
      return { ok: true, data: result as T };
    }

    case 'getReleasePacket': {
      const data = STANDALONE_STATE.cases.get(String(payload.issueKey ?? ''));
      if (!data || !data.receipt || !isSealedStatus(data.case.status)) {
        return { ok: false, errorCode: 'CASE_NOT_SEALED', message: 'The release packet is available once the case is sealed.' };
      }
      const html = buildStandalonePacket(data, data.receipt.sha256);
      const packet: ReleasePacket = {
        fileName: `PRR-${data.case.issueKey}-Release-Packet.html`,
        html,
        sha256: data.receipt.sha256,
        byteLength: utf8ByteLength(html)
      };
      return { ok: true, data: packet as T };
    }

    case 'finalizeRelease': {
      const issueKey = String(payload.issueKey ?? '');
      const request = payload.delivery as DeliveryRequest | undefined;
      if (!request || (request.channel !== 'JIRA_COMMENT' && request.channel !== 'CONFLUENCE_PAGE')) {
        return { ok: false, errorCode: 'INVALID_PAYLOAD', message: 'Invalid delivery: expected an object.' };
      }
      const existing = STANDALONE_STATE.cases.get(issueKey);
      if (existing && existing.receipt && isSealedStatus(existing.case.status)) {
        const delivery = existing.receipt.delivery ?? standaloneDeliver(existing, request, nowIso);
        const resumed: FinalizeReleaseResult = {
          view: toBundleView(existing),
          sealed: 'ALREADY_SEALED',
          precedentsIndexed: existing.redactions.filter((r) => r.humanDecision === 'UPHELD').length,
          delivery,
          deliveryError: null
        };
        return { ok: true, data: resumed as T };
      }
      const check = checkRevisionAndWritable(issueKey, Number(payload.expectedCaseRevision), true);
      if (!check.ok) return check.res as ResolverResult<T>;
      const data = check.data;
      if (data.case.status !== 'READY_FOR_RELEASE') {
        return { ok: false, errorCode: 'CASE_NOT_READY_FOR_RELEASE', message: 'Mark the case ready for release before finalizing it.' };
      }
      if (!evaluateStandaloneGates(data).preReleasePassed) {
        return { ok: false, errorCode: 'GATES_NOT_SATISFIED', message: 'The case does not yet pass every pre-release gate.' };
      }
      data.case = {
        ...data.case,
        status: 'RELEASED',
        finalizedAt: nowIso,
        finalizedOn: today,
        officerAccountId: 'officer-demo-1',
        revision: data.case.revision + 1
      };
      data.receipt = { sha256: standalonePreviewDigest(`${issueKey}|${nowIso}|${data.redactions.length}`), sealedAt: nowIso };
      const delivery = standaloneDeliver(data, request, nowIso);
      const result: FinalizeReleaseResult = {
        view: toBundleView(data),
        sealed: 'NEWLY_SEALED',
        precedentsIndexed: data.redactions.filter((r) => r.humanDecision === 'UPHELD').length,
        delivery,
        deliveryError: null
      };
      return { ok: true, data: result as T };
    }

    case 'seedRealisticDemo': {
      return { ok: true, data: seedStandaloneCases() as T };
    }

    case 'resetDemo': {
      let removedCases = 0;
      let deletedIssues = 0;
      for (const entry of STANDALONE_STATE.demoEntries) {
        const c = STANDALONE_STATE.cases.get(entry.issueKey);
        if (c && c.case.isDemo) {
          STANDALONE_STATE.cases.delete(entry.issueKey);
          removedCases += 1;
          deletedIssues += 1;
        }
      }
      STANDALONE_STATE.demoEntries = [];
      const res: ResetResult = { removedCases, deletedIssues, archivedIssues: 0 };
      return { ok: true, data: res as T };
    }

    case 'untrackCase': {
      if (readSearchParams().get('viewer') === 'true') {
        return {
          ok: false,
          errorCode: 'INSUFFICIENT_PERMISSION',
          message: 'You do not have the Jira permissions this action needs.'
        };
      }
      const issueKey = String(payload.issueKey ?? '');
      const expected = Number(payload.expectedCaseRevision ?? 0);
      const confirmIssueKey = String(payload.confirmIssueKey ?? '').trim();
      if (!/^[A-Z][A-Z0-9_]+-\d+$/.test(issueKey)) {
        return { ok: false, errorCode: 'INVALID_PAYLOAD', message: 'Invalid issueKey: malformed.' };
      }
      if (!Number.isInteger(expected) || expected < 1) {
        return {
          ok: false,
          errorCode: 'INVALID_PAYLOAD',
          message: 'Invalid expectedCaseRevision: expected a positive integer.'
        };
      }
      if (confirmIssueKey !== issueKey) {
        return {
          ok: false,
          errorCode: 'INVALID_PAYLOAD',
          message: 'Invalid confirmIssueKey: must match the issue key exactly.'
        };
      }
      const data = STANDALONE_STATE.cases.get(issueKey);
      if (!data) {
        return {
          ok: false,
          errorCode: 'CASE_NOT_FOUND',
          message: 'No public records case is tracked for this issue.'
        };
      }
      if (STANDALONE_STATE.conflictOncePending || data.case.revision !== expected) {
        STANDALONE_STATE.conflictOncePending = false;
        return {
          ok: false,
          errorCode: 'KVS_REVISION_CONFLICT',
          message: REVISION_CONFLICT_MESSAGE
        };
      }
      if (isSealedStatus(data.case.status)) {
        return {
          ok: false,
          errorCode: 'CASE_SEALED',
          message: 'Sealed cases cannot be untracked because their receipt is a retention record.'
        };
      }
      if (data.case.isDemo) {
        return {
          ok: false,
          errorCode: 'INVALID_PAYLOAD',
          message: 'Demo cases must be removed with Reset Demo.'
        };
      }
      const deletedKeys = data.records.length * 3 + 3;
      STANDALONE_STATE.cases.delete(issueKey);
      const res: UntrackCaseResult = { issueKey, deletedKeys };
      return { ok: true, data: res as T };
    }

    case 'startAiReview':
      return standaloneAiStart(payload, nowIso) as ResolverResult<T>;

    case 'getAiReviewJob':
      return standaloneAiPoll(payload, nowIso) as ResolverResult<T>;

    case 'getGateAttachPlan':
    case 'attachClosureGate':
    case 'removeClosureGate': {
      if (!standaloneCanManageGate()) {
        return {
          ok: false,
          errorCode: 'INSUFFICIENT_PERMISSION',
          message: 'Only Jira administrators can attach or remove the Closure Gate.'
        };
      }
      const issueKey = String(payload.issueKey ?? '');
      if (key === 'getGateAttachPlan') return { ok: true, data: standaloneGatePlan(issueKey) as T };
      if (Number(payload.versionNumber) !== STANDALONE_STATE.gateVersion) {
        return {
          ok: false,
          errorCode: 'WORKFLOW_CHANGED',
          message: 'The workflow changed since you reviewed it. Review the changes again and confirm.'
        };
      }
      const attach = key === 'attachClosureGate';
      const changed = attach !== STANDALONE_STATE.gateAttached ? 1 : 0;
      STANDALONE_STATE.gateAttached = attach;
      STANDALONE_STATE.gateVersion += changed;
      STANDALONE_STATE.gate = attach ? 'SEEN' : 'NOT_SEEN';
      const res: GateChangeResult = { changedTransitions: changed, gateAttachment: STANDALONE_STATE.gate, plan: standaloneGatePlan(issueKey) };
      return { ok: true, data: res as T };
    }

    default:
      return {
        ok: false,
        errorCode: 'UNKNOWN_RESOLVER',
        message: `Unknown resolver key: ${key}`
      };
  }
}
