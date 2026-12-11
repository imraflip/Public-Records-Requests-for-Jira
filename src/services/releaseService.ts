/**
 * Release orchestration: sealing, precedent indexing, deliverable delivery,
 * requester packet generation, receipt verification and closure sync.
 *
 * The sealed case bundle is read only here; the pure builders receive a
 * projection that carries no withheld quote, and every serialized deliverable
 * is checked against every upheld quote before it leaves this module.
 */
import type {
  GateAttachment,
  CaseBundle,
  CaseStatus,
  ClosureGateEvaluation,
  GateId,
  PrrCase,
  ReleaseDelivery,
  ReleaseReceipt
} from '../domain/types';
import { DomainError, isSealedStatus } from '../domain/types';
import { evaluateClosureGates } from '../domain/closureGate';
import { getExemptionDefinition } from '../domain/exemptions';
import { buildPrecedentEntries } from '../domain/precedentEngine';
import { type ReceiptVerification, sealReceipt, verifyReceipt } from '../domain/receiptEngine';
import { projectRedactedRecord } from '../domain/redactionEngine';
import {
  MAX_DELIVERABLE_BYTES,
  type ReleaseDocumentInput,
  type VaughnRow,
  buildConfluenceStorageBody,
  buildJiraCommentAdf,
  buildReleasePacketHtml,
  confluencePageTitle,
  findArtifactLeaks,
  findRedactedOutputLeaks
} from '../domain/releaseDocuments';
import {
  appendPrecedents,
  claimReceiptDelivery,
  commitSeal,
  getOrCreateHashKey,
  loadCaseBundle,
  recordReceiptDelivery,
  releaseReceiptDeliveryClaim
} from '../storage/kvsRepository';
import { IntegrationError, addAdfComment, getUserDisplayNames } from '../integrations/jiraClient';
import { createStoragePage, detectConfluenceAvailability } from '../integrations/confluenceClient';
import {
  type ActorContext,
  type CaseBundleView,
  ServiceError,
  authorizeIssue,
  caseNotFound,
  detectGateBypassSafely,
  computeCaseClock,
  freshCaseView,
  invalidPayload,
  issueKeyField,
  loadForMutation,
  payloadObject,
  receiptDelivery,
  revisionField,
  syncReleasedClosure,
  todayFor
} from './caseService';

// ---------------------------------------------------------------------------
// Contracts
// ---------------------------------------------------------------------------

export type DeliveryRequest = { channel: 'CONFLUENCE_PAGE'; spaceId: string } | { channel: 'JIRA_COMMENT' };

export interface DeliveryError {
  errorCode: string;
  message: string;
}

export interface FinalizeReleaseResult {
  view: CaseBundleView;
  sealed: 'NEWLY_SEALED' | 'ALREADY_SEALED';
  precedentsIndexed: number;
  delivery: ReleaseDelivery | null;
  deliveryError: DeliveryError | null;
}

export interface ReleasePacket {
  fileName: string;
  html: string;
  /** Digest of the sealed release receipt the packet certifies. */
  sha256: string;
  byteLength: number;
}

const SPACE_ID_PATTERN = /^[0-9]{1,20}$/;

function deliveryField(p: Record<string, unknown>): DeliveryRequest {
  const d = p.delivery;
  if (typeof d !== 'object' || d === null || Array.isArray(d)) throw invalidPayload('delivery', 'expected an object');
  const rec = d as Record<string, unknown>;
  if (rec.channel === 'JIRA_COMMENT') return { channel: 'JIRA_COMMENT' };
  if (rec.channel === 'CONFLUENCE_PAGE') {
    if (typeof rec.spaceId !== 'string' || !SPACE_ID_PATTERN.test(rec.spaceId)) throw invalidPayload('delivery.spaceId', 'malformed');
    return { channel: 'CONFLUENCE_PAGE', spaceId: rec.spaceId };
  }
  throw invalidPayload('delivery.channel', 'expected CONFLUENCE_PAGE or JIRA_COMMENT');
}

// ---------------------------------------------------------------------------
// Deliverable input (the only place the sealed bundle is read for documents)
// ---------------------------------------------------------------------------

function paragraphNumber(id: string): number {
  const n = Number(id.slice(id.indexOf('-') + 1));
  return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
}

async function displayNames(bundle: CaseBundle, receipt: ReleaseReceipt): Promise<Record<string, string>> {
  const ids = [receipt.payload.officerAccountId, ...bundle.redactions.filter((r) => r.humanDecision === 'UPHELD').map((r) => r.decidedBy ?? '')];
  try {
    return await getUserDisplayNames(ids.filter((id) => id.length > 0));
  } catch {
    return {};
  }
}

export function buildDocumentInput(bundle: CaseBundle, receipt: ReleaseReceipt, names: Readonly<Record<string, string>>): ReleaseDocumentInput {
  const c = bundle.case;
  const order = new Map(bundle.records.map((r, i) => [r.recordId, i] as const));
  const titles = new Map(bundle.records.map((r) => [r.recordId, r.title] as const));
  const nameOf = (id: string | undefined): string | null => (id === undefined ? null : (names[id] ?? id));

  const vaughn: VaughnRow[] = bundle.redactions
    .filter((r) => r.humanDecision === 'UPHELD' && order.has(r.recordId))
    .sort(
      (a, b) =>
        (order.get(a.recordId) ?? 0) - (order.get(b.recordId) ?? 0) ||
        paragraphNumber(a.paragraphId) - paragraphNumber(b.paragraphId) ||
        a.startOffset - b.startOffset ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    )
    .map((r) => ({
      recordTitle: titles.get(r.recordId) ?? r.recordId,
      paragraphId: r.paragraphId,
      exemptionCode: r.exemptionCode,
      statutoryTitle: getExemptionDefinition(r.exemptionCode).title,
      rationale: r.rationale,
      decidedBy: nameOf(r.decidedBy),
      decidedAt: r.decidedAt ?? null
    }));

  const determination = c.noResponsiveRecordsDetermination;
  return {
    issueKey: c.issueKey,
    requestTitle: c.requestTitle,
    requesterLabel: c.requesterLabel ?? null,
    timeZone: c.timeZone,
    receivedOn: c.receivedOn,
    finalizedAt: receipt.payload.finalizedAt,
    clock: receipt.payload.statutoryClockSnapshot,
    holds: c.holds,
    extensions: c.extensions,
    records: bundle.records.map((r) => ({
      recordId: r.recordId,
      title: r.title,
      sourceType: r.sourceType,
      paragraphs: projectRedactedRecord(r, bundle.redactions).paragraphs,
      ...(r.attachment !== undefined
        ? { attachment: { filename: r.attachment.filename, ...(r.attachment.parentFilename !== undefined ? { parentFilename: r.attachment.parentFilename } : {}) } }
        : {}),
      ...(r.part !== undefined ? { part: { index: r.part.index, total: r.part.total } } : {})
    })),
    vaughn,
    receipt: {
      sha256: receipt.sha256,
      canonicalJson: receipt.canonicalJson,
      sealedAt: receipt.sealedAt,
      redactedOutputHash: receipt.payload.redactedOutputHash
    },
    noResponsiveRecordsDetermination:
      determination !== null && determination.signed === true ? { rationale: determination.rationale, signedAt: determination.signedAt } : null,
    officerDisplayName: nameOf(receipt.payload.officerAccountId)
  };
}

function leakError(redactionIds: readonly string[]): ServiceError {
  return new ServiceError(
    'REDACTED_OUTPUT_LEAK',
    'A withheld passage would still appear in the release. Redact every copy of it, or correct the title that repeats it, before releasing.',
    { redactionIds: [...redactionIds] }
  );
}

/** Throws REDACTED_OUTPUT_LEAK when any artifact still carries an upheld quote (raw or escaped). */
function assertArtifactsClean(bundle: CaseBundle, artifacts: readonly string[]): void {
  const hits = new Set<string>();
  for (const a of artifacts) for (const id of findArtifactLeaks(a, bundle.redactions)) hits.add(id);
  if (hits.size > 0) throw leakError([...hits].sort());
}

interface BuiltDeliverables {
  packetHtml: string;
  storageBody: string;
  pageTitle: string;
  adf: ReturnType<typeof buildJiraCommentAdf>;
}

function buildDeliverables(bundle: CaseBundle, receipt: ReleaseReceipt, names: Readonly<Record<string, string>>): BuiltDeliverables {
  const input = buildDocumentInput(bundle, receipt, names);
  const built: BuiltDeliverables = {
    packetHtml: buildReleasePacketHtml(input),
    storageBody: buildConfluenceStorageBody(input),
    pageTitle: confluencePageTitle(bundle.case.issueKey, receipt.sha256),
    adf: buildJiraCommentAdf(input)
  };
  assertArtifactsClean(bundle, [built.packetHtml, built.storageBody, built.pageTitle, JSON.stringify(built.adf)]);
  return built;
}

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

function errorOf(err: unknown, fallbackCode: string, fallbackMessage: string): DeliveryError {
  if (err instanceof ServiceError || err instanceof IntegrationError) return { errorCode: err.code, message: err.message };
  return { errorCode: fallbackCode, message: fallbackMessage };
}

async function postFallbackComment(
  issueKey: string,
  built: BuiltDeliverables,
  actor: ActorContext,
  fallbackReason: NonNullable<ReleaseDelivery['fallbackReason']>
): Promise<ReleaseDelivery> {
  const comment = await addAdfComment(issueKey, built.adf);
  return { channel: 'JIRA_COMMENT_FALLBACK', ref: comment.id, url: null, deliveredAt: actor.nowIso, deliveredBy: actor.accountId, fallbackReason };
}

async function attemptDelivery(
  issueKey: string,
  request: DeliveryRequest,
  built: BuiltDeliverables,
  actor: ActorContext
): Promise<{ delivery: ReleaseDelivery | null; error: DeliveryError | null }> {
  let fallbackReason: NonNullable<ReleaseDelivery['fallbackReason']> = 'OFFICER_SELECTED_JIRA';
  if (request.channel === 'CONFLUENCE_PAGE') {
    const availability = await detectConfluenceAvailability();
    if (!availability.available) {
      fallbackReason = 'CONFLUENCE_UNAVAILABLE';
    } else {
      try {
        const page = await createStoragePage({ spaceId: request.spaceId, title: built.pageTitle, storageXhtml: built.storageBody });
        return {
          delivery: { channel: 'CONFLUENCE_PAGE', ref: page.id, url: page.url, deliveredAt: actor.nowIso, deliveredBy: actor.accountId, fallbackReason: null },
          error: null
        };
      } catch (err) {
        console.error('PRR release page publish failed', err instanceof Error ? err.name : typeof err);
        fallbackReason = 'CONFLUENCE_PUBLISH_FAILED';
      }
    }
  }
  try {
    return { delivery: await postFallbackComment(issueKey, built, actor, fallbackReason), error: null };
  } catch (err) {
    console.error('PRR release comment failed', err instanceof Error ? err.name : typeof err);
    return {
      delivery: null,
      error: errorOf(err, 'DELIVERY_FAILED', 'The release package could not be delivered. The case is sealed; retry delivery.')
    };
  }
}

/** Delivers once per receipt: a recorded delivery is returned as is, a fresh claim by someone else defers. */
async function deliverOnce(
  bundle: CaseBundle,
  receipt: ReleaseReceipt,
  request: DeliveryRequest,
  actor: ActorContext,
  prebuilt: BuiltDeliverables | null
): Promise<{ delivery: ReleaseDelivery | null; error: DeliveryError | null }> {
  const existing = receiptDelivery(receipt);
  if (existing !== null) return { delivery: existing, error: null };
  const issueKey = bundle.case.issueKey;

  let built: BuiltDeliverables;
  if (prebuilt !== null) {
    built = prebuilt;
  } else {
    try {
      built = buildDeliverables(bundle, receipt, await displayNames(bundle, receipt));
    } catch (err) {
      return { delivery: null, error: errorOf(err, 'DELIVERY_FAILED', 'The release package could not be built.') };
    }
  }

  const claim = await claimReceiptDelivery(issueKey, actor.accountId, actor.nowIso);
  if (!claim.claimed) {
    if (claim.reason === 'ALREADY_DELIVERED') return { delivery: claim.delivery, error: null };
    return {
      delivery: null,
      error: { errorCode: 'DELIVERY_IN_PROGRESS', message: 'Another release delivery for this case is in progress. Reload in a minute.' }
    };
  }

  const attempt = await attemptDelivery(issueKey, request, built, actor);
  if (attempt.delivery === null) {
    await releaseReceiptDeliveryClaim(issueKey, claim.token);
    return attempt;
  }
  return { delivery: await recordReceiptDelivery(issueKey, attempt.delivery), error: null };
}

// ---------------------------------------------------------------------------
// Resolvers
// ---------------------------------------------------------------------------

function sealedState(loaded: { bundle: CaseBundle } | null): { bundle: CaseBundle; receipt: ReleaseReceipt } | null {
  if (loaded === null) return null;
  const receipt = loaded.bundle.receipt;
  return isSealedStatus(loaded.bundle.case.status) && receipt !== null ? { bundle: loaded.bundle, receipt } : null;
}

/**
 * Seals a READY_FOR_RELEASE case (case RELEASED + receipt in one transaction),
 * indexes its precedents and delivers the release package. On a case that is
 * already sealed it resumes from indexing, so it doubles as Retry Delivery.
 * Nothing is written before the seal; delivery failures never undo the seal.
 */
export async function finalizeRelease(actor: ActorContext, raw: unknown): Promise<FinalizeReleaseResult> {
  const p = payloadObject(raw);
  const issueKey = issueKeyField(p);
  const request = deliveryField(p);
  // Optional on the resume path (an already sealed case); required to seal.
  const expectedRevision = p.expectedCaseRevision === undefined ? null : revisionField(p);
  await authorizeIssue(issueKey, 'SENSITIVE');
  const hashKey = await getOrCreateHashKey();

  const initial = await loadCaseBundle(issueKey);
  if (initial === null) throw caseNotFound();

  let sealed: FinalizeReleaseResult['sealed'] = 'ALREADY_SEALED';
  let state = sealedState(initial);
  // Built before a fresh seal and reused for its delivery; the commit changes
  // only the case revision, which no deliverable renders.
  let prebuilt: BuiltDeliverables | null = null;

  if (state === null) {
    const loaded = await loadForMutation(issueKey, expectedRevision ?? revisionField(p));
    const current = loaded.bundle.case;
    if (current.status !== 'READY_FOR_RELEASE') {
      throw new ServiceError('CASE_NOT_READY_FOR_RELEASE', 'Mark the case ready for release before finalizing it.', { status: current.status });
    }
    const gates = evaluateClosureGates(loaded.bundle, hashKey);
    if (!gates.preReleasePassed) {
      const failingGates: GateId[] = gates.gates
        .slice(0, 5)
        .filter((g) => !g.passed)
        .map((g) => g.id);
      throw new ServiceError('GATES_NOT_SATISFIED', 'The case does not yet pass every pre-release gate.', { failingGates });
    }
    const leaks = findRedactedOutputLeaks(loaded.bundle.records, loaded.bundle.redactions);
    if (leaks.length > 0) {
      throw new ServiceError(
        'REDACTED_OUTPUT_LEAK',
        'A withheld passage would still appear in the release. Redact every copy of it, or correct the title that repeats it, before releasing.',
        { occurrences: leaks }
      );
    }

    const sealedCase: PrrCase = {
      ...current,
      status: 'RELEASED',
      finalizedAt: actor.nowIso,
      finalizedOn: todayFor(current, actor.nowIso),
      officerAccountId: actor.accountId
    };
    const sealedBundle: CaseBundle = { ...loaded.bundle, case: sealedCase };
    const receipt = sealReceipt(
      sealedBundle,
      { finalizedAt: actor.nowIso, officerAccountId: actor.accountId, statutoryClockSnapshot: computeCaseClock(sealedCase, actor.nowIso) },
      actor.nowIso,
      hashKey
    );
    // Every deliverable is built and leak-checked before anything is written.
    const built = buildDeliverables({ ...sealedBundle, receipt }, receipt, await displayNames(sealedBundle, receipt));

    try {
      const committed = await commitSeal({ caseRecord: sealedCase, expectedCaseRevision: loaded.revisions.case, receipt });
      state = { bundle: { ...sealedBundle, case: committed, receipt }, receipt };
      sealed = 'NEWLY_SEALED';
      prebuilt = built;
    } catch (err) {
      if (!(err instanceof DomainError && err.code === 'KVS_KEY_ALREADY_EXISTS')) throw err;
      state = sealedState(await loadCaseBundle(issueKey));
      if (state === null) throw err;
    }
  }

  const { bundle, receipt } = state;
  const verification = verifyReceipt(bundle, hashKey);
  let precedentsIndexed = 0;
  let delivery: ReleaseDelivery | null = receiptDelivery(receipt);
  let deliveryError: DeliveryError | null = null;

  if (!verification.valid) {
    deliveryError = {
      errorCode: 'RECEIPT_INTEGRITY_FAILED',
      message: 'The stored case no longer matches its sealed receipt, so nothing was indexed or delivered.'
    };
  } else {
    const entries = buildPrecedentEntries({
      caseKey: issueKey,
      releasedAt: receipt.payload.finalizedAt,
      records: bundle.records,
      redactions: bundle.redactions,
      hashKey
    });
    await appendPrecedents(entries);
    precedentsIndexed = entries.length;
    const outcome = await deliverOnce(bundle, receipt, request, actor, prebuilt);
    delivery = outcome.delivery;
    deliveryError = outcome.error;
  }

  return { view: await freshCaseView(issueKey, hashKey, actor.nowIso), sealed, precedentsIndexed, delivery, deliveryError };
}

export async function verifyReceiptIntegrity(
  actor: ActorContext,
  raw: unknown
): Promise<{ verification: ReceiptVerification; gates: ClosureGateEvaluation; checkedAt: string }> {
  const issueKey = issueKeyField(payloadObject(raw));
  await authorizeIssue(issueKey, 'SUMMARY');
  const loaded = await loadCaseBundle(issueKey);
  if (loaded === null) throw caseNotFound();
  const hashKey = await getOrCreateHashKey();
  const v = verifyReceipt(loaded.bundle, hashKey);
  return {
    verification: {
      valid: v.valid,
      storedPayloadIntact: v.storedPayloadIntact,
      stateMatchesReceipt: v.stateMatchesReceipt,
      expectedSha256: v.expectedSha256,
      actualSha256: v.actualSha256
    },
    gates: evaluateClosureGates(loaded.bundle, hashKey),
    checkedAt: actor.nowIso
  };
}

/** Regenerated on demand from sealed state; never stored. */
export async function getReleasePacket(_actor: ActorContext, raw: unknown): Promise<ReleasePacket> {
  const issueKey = issueKeyField(payloadObject(raw));
  await authorizeIssue(issueKey, 'SENSITIVE');
  const state = sealedState(await loadCaseBundle(issueKey));
  if (state === null) throw new ServiceError('CASE_NOT_SEALED', 'The release packet is available once the case is sealed.');
  const hashKey = await getOrCreateHashKey();
  if (!verifyReceipt(state.bundle, hashKey).valid) {
    throw new ServiceError(
      'RECEIPT_INTEGRITY_FAILED',
      'The stored case no longer matches its sealed receipt, so the packet cannot be generated. Run Verify Receipt Integrity for details.'
    );
  }
  const built = buildDeliverables(state.bundle, state.receipt, await displayNames(state.bundle, state.receipt));
  const byteLength = Buffer.byteLength(built.packetHtml, 'utf8');
  if (byteLength > MAX_DELIVERABLE_BYTES) {
    throw new ServiceError('PACKET_TOO_LARGE', 'The release packet is too large to download from Jira.', { byteLength, maxBytes: MAX_DELIVERABLE_BYTES });
  }
  return { fileName: `PRR-${issueKey}-Release-Packet.html`, html: built.packetHtml, sha256: state.receipt.sha256, byteLength };
}

export async function syncCaseClosure(
  actor: ActorContext,
  raw: unknown
): Promise<{ status: CaseStatus; changed: boolean; gateAttachment?: GateAttachment }> {
  const issueKey = issueKeyField(payloadObject(raw));
  await authorizeIssue(issueKey, 'SENSITIVE');
  const result = await syncReleasedClosure(issueKey, actor.nowIso);
  if (result === null) throw caseNotFound();
  const gate = await detectGateBypassSafely(issueKey, actor.nowIso);
  return gate === undefined ? result : { ...result, gateAttachment: gate };
}
