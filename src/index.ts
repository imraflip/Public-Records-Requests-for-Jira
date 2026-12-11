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
  transitionCaseStatus
} from './services/caseService';
import { ingestRecord, listConfluenceSpaces, rescanPii, searchConfluencePages } from './services/ingestionService';
import { resetDemo, seedRealisticDemo } from './services/demoSeeder';
import { finalizeRelease, getReleasePacket, syncCaseClosure, verifyReceiptIntegrity } from './services/releaseService';

/**
 * Custom UI resolver entry point. It only builds the caller's context from the
 * trusted runtime and delegates; every resolver answers with the result envelope.
 */
type ServiceFn = (actor: ActorContext, payload: unknown) => unknown;

const SERVICES: Readonly<Record<string, ServiceFn>> = Object.freeze({
  ping: () => ping(),
  getWorkspaceBootstrap,
  resolveUserDisplayNames,
  createCase,
  getCaseBundle,
  getCaseSummary,
  ingestRecord,
  rescanPii,
  searchConfluencePages,
  listConfluenceSpaces,
  resolvePiiFinding,
  createManualRedaction,
  decideRedaction,
  acknowledgeConflict,
  pauseHold,
  resumeHold,
  grantExtension,
  signNoResponsiveRecords,
  transitionCaseStatus,
  simulateClosureGate,
  listIssueTransitions,
  executeIssueTransition,
  seedRealisticDemo,
  resetDemo,
  finalizeRelease,
  verifyReceiptIntegrity,
  getReleasePacket,
  syncCaseClosure
});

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
for (const [key, fn] of Object.entries(SERVICES)) resolver.define(key, wrap(fn));

export const handler = resolver.getDefinitions();
