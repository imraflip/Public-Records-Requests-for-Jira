/**
 * Jira workflow validator for the Public Records closure gate.
 *
 * Untracked issues pass immediately. Tracked cases pass only when all six
 * closure gates pass; otherwise the transition is blocked with the failing
 * gate reasons. Storage failures block the transition (fail closed). The
 * validator makes no product calls. Its only write is a small per-project marker
 * recording that the gate ran for a tracked case (at most once a day); a marker
 * failure is logged and never changes the result.
 */
import { getCase, getOrCreateHashKey, loadCaseBundle, recordGateSeen } from '../storage/kvsRepository';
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

const TRANSITION_ID_PATTERN = /^\d{1,10}$/;

function transitionIdOf(event: unknown): string | undefined {
  if (typeof event !== 'object' || event === null) return undefined;
  const transition = (event as { transition?: unknown }).transition;
  if (typeof transition !== 'object' || transition === null) return undefined;
  const id = (transition as { id?: unknown }).id;
  const text = typeof id === 'number' ? String(id) : id;
  return typeof text === 'string' && TRANSITION_ID_PATTERN.test(text) ? text : undefined;
}

async function markGateSeen(issueKey: string, event: unknown): Promise<void> {
  try {
    const transitionId = transitionIdOf(event);
    await recordGateSeen(issueKey.slice(0, issueKey.lastIndexOf('-')), new Date().toISOString(), transitionId === undefined ? {} : { transitionId });
  } catch (err) {
    console.error('PRR closure gate marker write failed', err instanceof Error ? err.name : typeof err);
  }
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

  await markGateSeen(issueKey, event);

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
