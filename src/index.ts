import Resolver from '@forge/resolver';
import {
  type ActorContext,
  type ResolverResult,
  acknowledgeConflict,
  createCase,
  createManualRedaction,
  decideRedaction,
  executeIssueTransition,
  getCaseBundle,
  getCaseSummary,
  getWorkspaceBootstrap,
  grantExtension,
  listIssueTransitions,
  pauseHold,
  ping,
  resolvePiiFinding,
  resolveUserDisplayNames,
  resumeHold,
  signNoResponsiveRecords,
  simulateClosureGate,
  toFailure,
  transitionCaseStatus,
  untrackCase
} from './services/caseService';
import {
  ingestRecord,
  listConfluenceSpaces,
  listIssueAttachments,
  previewIngestSource,
  rescanPii,
  searchConfluencePages
} from './services/ingestionService';
import { resetDemo, seedRealisticDemo } from './services/demoSeeder';
import { getAiReviewJob, startAiReview } from './services/aiReviewService';
import { attachClosureGate, getGateAttachPlan, removeClosureGate } from './services/gateAttachService';
import { finalizeRelease, getReleasePacket, syncCaseClosure, verifyReceiptIntegrity } from './services/releaseService';

/**
 * Custom UI resolver entry point. It only builds the caller's context from the
 * trusted runtime and delegates; every resolver answers with the result envelope.
 */
type ServiceFn = (actor: ActorContext, payload: unknown) => unknown;

interface ResolverRequest {
  payload?: unknown;
  context?: { accountId?: unknown; extension?: { project?: { key?: unknown } } };
}

function wrap(fn: ServiceFn) {
  return async (req: ResolverRequest): Promise<ResolverResult<unknown>> => {
    const accountId = req.context?.accountId;
    if (typeof accountId !== 'string' || accountId.length === 0) {
      return { ok: false, errorCode: 'UNAUTHENTICATED', message: 'Sign in to Jira to use Public Records Requests.' };
    }
    const projectKey = req.context?.extension?.project?.key;
    const actor: ActorContext = {
      accountId,
      nowIso: new Date().toISOString(),
      projectKey: typeof projectKey === 'string' ? projectKey : null
    };
    try {
      return { ok: true, data: await fn(actor, req.payload ?? {}) };
    } catch (e) {
      return toFailure(e);
    }
  };
}

const resolver = new Resolver();
resolver.define('ping', wrap(() => ping()));
resolver.define('getWorkspaceBootstrap', wrap(getWorkspaceBootstrap));
resolver.define('resolveUserDisplayNames', wrap(resolveUserDisplayNames));
resolver.define('createCase', wrap(createCase));
resolver.define('getCaseBundle', wrap(getCaseBundle));
resolver.define('getCaseSummary', wrap(getCaseSummary));
resolver.define('ingestRecord', wrap(ingestRecord));
resolver.define('previewIngestSource', wrap(previewIngestSource));
resolver.define('listIssueAttachments', wrap(listIssueAttachments));
resolver.define('rescanPii', wrap(rescanPii));
resolver.define('searchConfluencePages', wrap(searchConfluencePages));
resolver.define('listConfluenceSpaces', wrap(listConfluenceSpaces));
resolver.define('resolvePiiFinding', wrap(resolvePiiFinding));
resolver.define('createManualRedaction', wrap(createManualRedaction));
resolver.define('decideRedaction', wrap(decideRedaction));
resolver.define('acknowledgeConflict', wrap(acknowledgeConflict));
resolver.define('pauseHold', wrap(pauseHold));
resolver.define('resumeHold', wrap(resumeHold));
resolver.define('grantExtension', wrap(grantExtension));
resolver.define('signNoResponsiveRecords', wrap(signNoResponsiveRecords));
resolver.define('transitionCaseStatus', wrap(transitionCaseStatus));
resolver.define('simulateClosureGate', wrap(simulateClosureGate));
resolver.define('listIssueTransitions', wrap(listIssueTransitions));
resolver.define('executeIssueTransition', wrap(executeIssueTransition));
resolver.define('seedRealisticDemo', wrap(seedRealisticDemo));
resolver.define('resetDemo', wrap(resetDemo));
resolver.define('finalizeRelease', wrap(finalizeRelease));
resolver.define('verifyReceiptIntegrity', wrap(verifyReceiptIntegrity));
resolver.define('getReleasePacket', wrap(getReleasePacket));
resolver.define('syncCaseClosure', wrap(syncCaseClosure));
resolver.define('untrackCase', wrap(untrackCase));
resolver.define('getGateAttachPlan', wrap(getGateAttachPlan));
resolver.define('attachClosureGate', wrap(attachClosureGate));
resolver.define('removeClosureGate', wrap(removeClosureGate));
resolver.define('startAiReview', wrap(startAiReview));
resolver.define('getAiReviewJob', wrap(getAiReviewJob));

export const handler = resolver.getDefinitions();
