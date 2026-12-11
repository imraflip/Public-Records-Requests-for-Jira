/**
 * Jira workflow validator for the Public Records closure gate.
 *
 * Untracked issues pass immediately. Tracked cases pass only when all six
 * closure gates pass; otherwise the transition is blocked with the failing
 * gate reasons. Storage failures block the transition (fail closed). The
 * validator reads storage only: no product calls and no writes.
 */
import { getCase, getOrCreateHashKey, loadCaseBundle } from '../storage/kvsRepository';
import { evaluateClosureGates } from '../domain/closureGate';
import type { PrrCase } from '../domain/types';

export interface ValidatorResult {
  result: boolean;
  errorMessage?: string;
}

export const BLOCKED_PREFIX = 'PRR Closure Gate Blocked: ';
export const FAIL_CLOSED_MESSAGE = 'PRR Closure Gate could not verify this request. Try the transition again.';
export const MAX_ERROR_MESSAGE_LENGTH = 1000;

const ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9_]+-\d+$/;

function issueKeyOf(event: unknown): string | null {
  if (typeof event !== 'object' || event === null) return null;
  const issue = (event as { issue?: unknown }).issue;
  if (typeof issue !== 'object' || issue === null) return null;
  const key = (issue as { key?: unknown }).key;
  return typeof key === 'string' && ISSUE_KEY_PATTERN.test(key) ? key : null;
}

function failClosed(err: unknown): ValidatorResult {
  console.error('PRR closure gate validator failure', err instanceof Error ? err.name : typeof err);
  return { result: false, errorMessage: FAIL_CLOSED_MESSAGE };
}

export async function run(event: unknown): Promise<ValidatorResult> {
  const issueKey = issueKeyOf(event);
  if (issueKey === null) return { result: true };

  let tracked: PrrCase | null;
  try {
    tracked = await getCase(issueKey);
  } catch (err) {
    return failClosed(err);
  }
  if (tracked === null) return { result: true };

  try {
    const loaded = await loadCaseBundle(issueKey);
    if (loaded === null) return failClosed(new Error('CaseVanished'));
    const evaluation = evaluateClosureGates(loaded.bundle, await getOrCreateHashKey());
    if (evaluation.passed) return { result: true };
    return { result: false, errorMessage: (BLOCKED_PREFIX + evaluation.blockingSummary).slice(0, MAX_ERROR_MESSAGE_LENGTH) };
  } catch (err) {
    return failClosed(err);
  }
}
