/**
 * Async event consumer for the in-app AI review (queue `prr-ai-review`).
 *
 * Model output, then the shared propose guard, then a person: every candidate goes through
 * services/proposeGuard with source AI_REVIEW, so each stored item is a PENDING proposal with
 * a verbatim quote. This file has no path to humanDecision, holds, extensions or release
 * state. Its own storage writes are the job, the rerun cache and the daily cap (the guard
 * writes proposals and the refusal counter).
 *
 * Delivery is at least once: a finished job is left alone, and a job another delivery is
 * already running is left to it. The handler never throws, so a failed job is not retried.
 */
import type { AsyncEvent } from '@forge/events';
import type { AiCandidate, AiReviewFailureCode, AiReviewJob, Paragraph, RefusalCode, ResponsiveRecord } from '../domain/types';
import { isSealedStatus } from '../domain/types';
import { sha256Hex } from '../domain/normalizer';
import { getAiCache, getAiJob, loadCaseBundle, putAiCache, putAiJob } from '../storage/kvsRepository';
import { COUNTED_REFUSAL_CODES, type ProposeResult, proposeRedaction } from '../services/proposeGuard';
import { AiReviewFailure, callModel, chooseModel, classifyModelError } from './model';
import type { AiReviewEventBody } from './reviewQueue';
import {
  MIN_CONFIDENCE,
  PROMPT_VERSION,
  type ChatMessage,
  buildCorrectionMessages,
  buildShapeRetryMessage,
  buildSystemMessage,
  buildUserMessage,
  groupParagraphs,
  parseCandidates,
  parseCorrection
} from './reviewPrompt';

/** A QUEUED or RUNNING job not updated for this long is treated as dead (function timeout is 15 minutes). */
export const AI_JOB_STALE_AFTER_MS = 16 * 60 * 1000;

const JOB_ID_PATTERN = /^aij-[0-9a-f]{16}$/;
const ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9_]+-\d+$/;

export function isActiveJob(job: AiReviewJob, nowMs: number): boolean {
  if (job.status !== 'QUEUED' && job.status !== 'RUNNING') return false;
  const updated = Date.parse(job.updatedAt);
  return Number.isFinite(updated) && nowMs - updated < AI_JOB_STALE_AFTER_MS;
}

/** Hash of the paragraph anchors and their text hashes: changes whenever the reviewed text changes. */
export function recordContentHash(record: Pick<ResponsiveRecord, 'paragraphs'>): string {
  return sha256Hex(record.paragraphs.map((p) => `${p.id}:${p.textHash}`).join('|'));
}

function nowIso(): string {
  return new Date().toISOString();
}

async function save(job: AiReviewJob): Promise<void> {
  job.updatedAt = nowIso();
  await putAiJob(job);
}

function isCounted(code: string): code is RefusalCode {
  return (COUNTED_REFUSAL_CODES as readonly string[]).includes(code);
}

function guardInput(job: AiReviewJob, recordId: string, c: AiCandidate, mode: 'COMMIT' | 'CHECK') {
  return {
    issueKey: job.issueKey,
    recordId,
    paragraphId: c.paragraphId,
    exactQuote: c.exactQuote,
    exemptionCode: c.exemptionCode,
    rationale: c.rationale,
    source: 'AI_REVIEW' as const,
    proposedBy: job.startedBy,
    nowIso: nowIso(),
    mode
  };
}

/** Stores the final candidates of one group through the guard; returns those it accepted. */
async function commitCandidates(job: AiReviewJob, recordId: string, finals: readonly AiCandidate[]): Promise<AiCandidate[]> {
  const accepted: AiCandidate[] = [];
  for (const c of finals) {
    const res: ProposeResult = await proposeRedaction(guardInput(job, recordId, c, 'COMMIT'));
    if (res.ok) {
      accepted.push(c);
      if (res.data.deduplicated !== true && res.data.alreadyUpheld !== true && res.data.proposal !== undefined) job.proposed += 1;
    } else if (isCounted(res.errorCode)) {
      job.dropped += 1;
    }
  }
  return accepted;
}

/** Asks for candidates on one group; one retry with the validation error, then MODEL_OUTPUT_INVALID. */
async function askForCandidates(modelId: string, record: ResponsiveRecord, group: readonly Paragraph[]): Promise<AiCandidate[]> {
  const messages: ChatMessage[] = [
    { role: 'system', content: buildSystemMessage() },
    { role: 'user', content: buildUserMessage(record.title, group) }
  ];
  const first = await callModel(modelId, messages, nowIso());
  const parsed = parseCandidates(first.text);
  if (parsed.ok) return parsed.value;
  const retry = await callModel(
    modelId,
    [...messages, { role: 'assistant', content: first.text.slice(0, 8000) }, { role: 'user', content: buildShapeRetryMessage(parsed.error) }],
    nowIso()
  );
  const reparsed = parseCandidates(retry.text);
  if (reparsed.ok) return reparsed.value;
  throw new AiReviewFailure('MODEL_OUTPUT_INVALID', 'The model answer did not match the expected shape twice.');
}

/**
 * Phase one runs every model call for the group (candidates, then one quote correction per
 * candidate the guard would refuse for its quote) without writing anything. Phase two stores
 * the survivors. A model failure in phase one therefore leaves nothing partial for the group.
 */
async function reviewGroup(job: AiReviewJob, modelId: string, record: ResponsiveRecord, group: readonly Paragraph[]): Promise<AiCandidate[]> {
  const candidates = (await askForCandidates(modelId, record, group)).filter((c) => c.confidence >= MIN_CONFIDENCE);
  const finals: AiCandidate[] = [];
  for (const c of candidates) {
    const check = await proposeRedaction(guardInput(job, record.recordId, c, 'CHECK'));
    if (check.ok || (check.errorCode !== 'NON_VERBATIM_QUOTE' && check.errorCode !== 'EMPTY_QUOTE')) {
      finals.push(c);
      continue;
    }
    const paragraph = record.paragraphs.find((p) => p.id === c.paragraphId);
    if (paragraph === undefined) {
      finals.push(c);
      continue;
    }
    const reply = await callModel(modelId, buildCorrectionMessages(paragraph, c), nowIso());
    const corrected = parseCorrection(reply.text);
    if (corrected.ok && corrected.value === null) continue; // the model withdrew it: not a refusal
    if (corrected.ok && corrected.value !== null && corrected.value.confidence >= MIN_CONFIDENCE) {
      finals.push({ ...corrected.value, paragraphId: c.paragraphId });
      continue;
    }
    // No usable correction: the original goes to the guard, which refuses and counts it.
    finals.push(c);
  }
  return commitCandidates(job, record.recordId, finals);
}

function failureCodeOf(err: unknown): AiReviewFailureCode {
  if (err instanceof AiReviewFailure) return err.code;
  const code = (err as { code?: unknown } | null)?.code;
  if (code === 'CASE_SEALED' || code === 'CASE_LOCKED_FOR_RELEASE') return 'CASE_LOCKED';
  if (err !== null && typeof err === 'object' && (err as { name?: unknown }).name === 'ForgeLlmAPIError') return classifyModelError(err);
  return 'INTERNAL_ERROR';
}

function validBody(body: unknown): AiReviewEventBody | null {
  const b = body as Partial<AiReviewEventBody> | null;
  if (b === null || typeof b !== 'object') return null;
  if (typeof b.issueKey !== 'string' || !ISSUE_KEY_PATTERN.test(b.issueKey)) return null;
  if (typeof b.jobId !== 'string' || !JOB_ID_PATTERN.test(b.jobId)) return null;
  return { issueKey: b.issueKey, jobId: b.jobId };
}

/** Runs one job to DONE or FAILED. Exported for tests; the queue calls `handler`. */
export async function runAiReviewJob(body: AiReviewEventBody): Promise<void> {
  const job = await getAiJob(body.issueKey, body.jobId);
  if (job === null || job.status === 'DONE' || job.status === 'FAILED') return;
  if (job.status === 'RUNNING' && isActiveJob(job, Date.now())) return; // another delivery is on it

  job.status = 'RUNNING';
  job.groupsDone = 0;
  await save(job);

  try {
    const loaded = await loadCaseBundle(job.issueKey);
    if (loaded === null) throw new AiReviewFailure('INTERNAL_ERROR', 'The case is no longer tracked.');
    const c = loaded.bundle.case;
    if (isSealedStatus(c.status) || c.status === 'READY_FOR_RELEASE') {
      throw new AiReviewFailure('CASE_LOCKED', 'The case was sealed or locked for release.');
    }
    const records = job.recordIds
      .map((id) => loaded.bundle.records.find((r) => r.recordId === id))
      .filter((r): r is ResponsiveRecord => r !== undefined);
    const plans = records.map((record) => ({ record, groups: groupParagraphs(record.paragraphs) }));
    job.groupsTotal = plans.reduce((n, p) => n + p.groups.length, 0);

    let modelId: string | null = null; // chosen once per invocation, only when a model call is needed
    for (const { record, groups } of plans) {
      job.currentRecordId = record.recordId;
      job.paragraphTotal = record.paragraphs.length;
      const contentHash = recordContentHash(record);
      const cache = await getAiCache(job.issueKey, record.recordId);

      if (cache !== null && cache.contentHash === contentHash && cache.promptVersion === PROMPT_VERSION) {
        job.paragraphFrom = record.paragraphs.length > 0 ? 1 : 0;
        job.paragraphTo = record.paragraphs.length;
        await save(job);
        console.info('PRR AI review cache hit', job.jobId);
        await commitCandidates(job, record.recordId, cache.candidates);
        job.modelId = cache.modelId;
        job.cachedRecords += 1;
        job.groupsDone += groups.length;
        await save(job);
        continue;
      }

      const accepted: AiCandidate[] = [];
      for (const group of groups) {
        job.paragraphFrom = group[0]!.index + 1;
        job.paragraphTo = group[group.length - 1]!.index + 1;
        await save(job);
        if (modelId === null) {
          modelId = await chooseModel();
          job.modelId = modelId;
        }
        accepted.push(...(await reviewGroup(job, modelId, record, group)));
        job.groupsDone += 1;
        await save(job);
      }
      if (modelId !== null) {
        await putAiCache(job.issueKey, record.recordId, { contentHash, promptVersion: PROMPT_VERSION, modelId, candidates: accepted });
      }
    }

    job.status = 'DONE';
    await save(job);
  } catch (err) {
    job.status = 'FAILED';
    job.failureCode = failureCodeOf(err);
    console.error('PRR AI review job failed', job.failureCode, err instanceof Error ? err.name : typeof err);
    try {
      await save(job);
    } catch (saveErr) {
      console.error('PRR AI review job state write failed', saveErr instanceof Error ? saveErr.name : typeof saveErr);
    }
  }
}

export async function handler(event: AsyncEvent): Promise<void> {
  const body = validBody(event?.body);
  if (body === null) {
    console.error('PRR AI review event ignored: invalid body');
    return;
  }
  try {
    await runAiReviewJob(body);
  } catch (err) {
    // Reading or claiming the job failed; never rethrow, so the platform does not retry a half-run job.
    console.error('PRR AI review worker failed', err instanceof Error ? err.name : typeof err);
  }
}
