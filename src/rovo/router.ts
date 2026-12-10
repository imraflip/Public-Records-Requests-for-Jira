/**
 * Single shared Forge function (`rovo-action-router`) dispatching strictly among
 * the 5 constitutional read/propose-only Public Records Officer Rovo actions.
 *
 * Security invariants:
 * - Action key is resolved from trusted runtime context first and validated against
 *   a frozen 5-key allowlist (Object.hasOwn); unknown/missing keys fail closed with zero I/O.
 * - Actor accountId is extracted strictly from trusted Forge runtime context objects
 *   (NEVER from payload or payload.context); missing/blank accountId fails closed with zero I/O.
 * - Every thrown error is mapped through caseService.toFailure without leaking stacks or secrets.
 */
import { toFailure } from '../services/caseService';
import {
  type RovoActionResult,
  type RovoActorContext,
  handleDraftRequesterResponse,
  handleGetCaseContext,
  handleProposeRedaction,
  handleReadRecordParagraphs,
  handleSearchPrecedents
} from './handlers';

type RovoActionFn = (actor: RovoActorContext, payload: unknown) => Promise<RovoActionResult>;

export const ROVO_ACTION_KEYS = Object.freeze([
  'prr-get-case-context',
  'prr-read-record-paragraphs',
  'prr-search-precedents',
  'prr-propose-redaction',
  'prr-draft-requester-response'
] as const);

export type RovoActionKey = (typeof ROVO_ACTION_KEYS)[number];

const ROVO_ACTION_HANDLERS: Readonly<Record<RovoActionKey, RovoActionFn>> = Object.freeze({
  'prr-get-case-context': handleGetCaseContext,
  'prr-read-record-paragraphs': handleReadRecordParagraphs,
  'prr-search-precedents': handleSearchPrecedents,
  'prr-propose-redaction': handleProposeRedaction,
  'prr-draft-requester-response': handleDraftRequesterResponse
});

const PROJECT_KEY_PATTERN = /^[A-Z][A-Z0-9_]+$/;
const ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9_]+-\d+$/;

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function nonEmptyString(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readNested(obj: Record<string, unknown> | null, path: readonly string[]): unknown {
  let cursor: unknown = obj;
  for (const key of path) {
    const rec = asRecord(cursor);
    if (rec === null) return undefined;
    cursor = rec[key];
  }
  return cursor;
}

function resolveActionKey(payloadObj: Record<string, unknown> | null, contextObj: Record<string, unknown> | null): string | null {
  const trustedCandidates: unknown[] = [
    readNested(contextObj, ['moduleKey']),
    readNested(payloadObj, ['context', 'moduleKey']),
    readNested(contextObj, ['actionKey']),
    readNested(payloadObj, ['context', 'actionKey'])
  ];
  for (const candidate of trustedCandidates) {
    const value = nonEmptyString(candidate);
    if (value !== null) return value;
  }
  // Fallback to payload.actionKey ONLY when no runtime context key is present.
  return nonEmptyString(readNested(payloadObj, ['actionKey']));
}

function extractTrustedAccountId(
  contextObj: Record<string, unknown> | null
): string | null {
  // Extract identity strictly from Forge runtime context (NEVER from payload or payload.context).
  const candidates: unknown[] = [
    readNested(contextObj, ['principal', 'accountId']),
    readNested(contextObj, ['accountId'])
  ];
  for (const candidate of candidates) {
    const value = nonEmptyString(candidate);
    if (value !== null) return value;
  }
  return null;
}

function extractTrustedKey(
  payloadObj: Record<string, unknown> | null,
  contextObj: Record<string, unknown> | null,
  paths: readonly (readonly string[])[],
  pattern: RegExp
): string | null {
  const roots = [contextObj, asRecord(readNested(payloadObj, ['context']))];
  for (const root of roots) {
    if (root === null) continue;
    for (const path of paths) {
      const value = nonEmptyString(readNested(root, path));
      if (value !== null && pattern.test(value)) return value;
    }
  }
  return null;
}

const CONTEXT_PROJECT_PATHS: readonly (readonly string[])[] = Object.freeze([
  Object.freeze(['extension', 'project', 'key']),
  Object.freeze(['jira', 'projectKey']),
  Object.freeze(['project', 'key']),
  Object.freeze(['projectKey'])
]);

const CONTEXT_ISSUE_PATHS: readonly (readonly string[])[] = Object.freeze([
  Object.freeze(['extension', 'issue', 'key']),
  Object.freeze(['jira', 'issueKey']),
  Object.freeze(['issue', 'key']),
  Object.freeze(['issueKey'])
]);

export async function handler(payload: unknown, context?: unknown): Promise<RovoActionResult> {
  const payloadObj = asRecord(payload);
  const contextObj = asRecord(context);

  const actionKey = resolveActionKey(payloadObj, contextObj);
  if (actionKey === null || !Object.hasOwn(ROVO_ACTION_HANDLERS, actionKey)) {
    return {
      ok: false,
      errorCode: 'UNKNOWN_ROVO_ACTION',
      message: 'Unknown or unsupported Rovo action.'
    };
  }

  const accountId = extractTrustedAccountId(contextObj);
  if (accountId === null) {
    return {
      ok: false,
      errorCode: 'UNAUTHENTICATED',
      message: 'Sign in to Jira to invoke Public Records Officer actions.'
    };
  }

  const projectKey = extractTrustedKey(payloadObj, contextObj, CONTEXT_PROJECT_PATHS, PROJECT_KEY_PATTERN);
  const contextIssueKey = extractTrustedKey(payloadObj, contextObj, CONTEXT_ISSUE_PATHS, ISSUE_KEY_PATTERN);

  const actor: RovoActorContext = {
    accountId,
    nowIso: new Date().toISOString(),
    projectKey,
    contextIssueKey
  };

  const fn = ROVO_ACTION_HANDLERS[actionKey as RovoActionKey];
  try {
    return await fn(actor, payloadObj ?? {});
  } catch (err) {
    return toFailure(err);
  }
}
