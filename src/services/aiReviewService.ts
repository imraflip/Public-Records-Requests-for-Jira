/**
 * Resolvers for the in-app AI review. Starting a review needs the SENSITIVE tier (browse and
 * edit) on a writable case; the job then runs in the queue consumer (ai/reviewWorker), which
 * proposes only through the shared guard. Nothing here decides a redaction.
 */
import type { AiReviewJob } from '../domain/types';
import { deleteAiJobs, getAiCapCalls, getAiJob, listAiJobs, loadCaseBundle, newAiJobId, putAiJob } from '../storage/kvsRepository';
import { AI_DAILY_CALL_CAP, chooseModel, utcDay } from '../ai/model';
import { PROMPT_VERSION, groupParagraphs } from '../ai/reviewPrompt';
import { pushAiReviewJob } from '../ai/reviewQueue';
import { isActiveJob } from '../ai/reviewWorker';
import {
  type ActorContext,
  ServiceError,
  assertWritable,
  authorizeIssue,
  caseNotFound,
  idField,
  invalidPayload,
  issueKeyField,
  payloadObject
} from './caseService';

/** Finished jobs kept per case (older ones are pruned when a new review starts). */
const KEEP_FINISHED_JOBS = 10;
const JOB_ID_PATTERN = /^aij-[0-9a-f]{16}$/;

/** A job that stopped reporting is shown, and stored, as failed so the officer can start again. */
async function settleStale(job: AiReviewJob, nowIso: string): Promise<AiReviewJob> {
  if ((job.status === 'QUEUED' || job.status === 'RUNNING') && !isActiveJob(job, Date.parse(nowIso))) {
    const failed: AiReviewJob = { ...job, status: 'FAILED', failureCode: 'JOB_TIMED_OUT', updatedAt: nowIso };
    await putAiJob(failed);
    return failed;
  }
  return job;
}

async function pruneFinished(jobs: readonly AiReviewJob[], issueKey: string): Promise<void> {
  const finished = jobs
    .filter((j) => j.status === 'DONE' || j.status === 'FAILED')
    .sort((a, b) => (a.startedAt < b.startedAt ? 1 : a.startedAt > b.startedAt ? -1 : 0));
  const old = finished.slice(KEEP_FINISHED_JOBS).map((j) => j.jobId);
  if (old.length > 0) await deleteAiJobs(issueKey, old);
}

export async function startAiReview(actor: ActorContext, raw: unknown): Promise<AiReviewJob> {
  const p = payloadObject(raw);
  const issueKey = issueKeyField(p);
  const recordId = p.recordId === undefined || p.recordId === null ? undefined : idField(p, 'recordId');

  await authorizeIssue(issueKey, 'SENSITIVE');
  const loaded = await loadCaseBundle(issueKey);
  if (loaded === null) throw caseNotFound();
  assertWritable(loaded.bundle.case);

  const records =
    recordId === undefined ? loaded.bundle.records : loaded.bundle.records.filter((r) => r.recordId === recordId);
  if (recordId !== undefined && records.length === 0) {
    throw new ServiceError('RECORD_NOT_FOUND', 'The record is not part of this case.');
  }
  if (records.length === 0) {
    throw new ServiceError('RECORD_NOT_FOUND', 'This case has no records to review yet.');
  }

  // One active job per case: a second start returns the running one.
  const existing = await Promise.all((await listAiJobs(issueKey)).map((j) => settleStale(j, actor.nowIso)));
  const active = existing.find((j) => j.status === 'QUEUED' || j.status === 'RUNNING');
  if (active !== undefined) return active;

  if ((await getAiCapCalls(utcDay(actor.nowIso))) >= AI_DAILY_CALL_CAP) {
    throw new ServiceError('AI_DAILY_CAP_REACHED', 'The daily AI review limit for this site is reached. Try again tomorrow.');
  }
  try {
    await chooseModel();
  } catch {
    throw new ServiceError('AI_UNAVAILABLE', 'AI review is not available on this site.');
  }

  await pruneFinished(existing, issueKey);

  const first = records[0]!;
  const firstGroup = groupParagraphs(first.paragraphs)[0] ?? [];
  const job: AiReviewJob = {
    jobId: newAiJobId(),
    issueKey,
    recordIds: records.map((r) => r.recordId),
    status: 'QUEUED',
    groupsTotal: records.reduce((n, r) => n + groupParagraphs(r.paragraphs).length, 0),
    groupsDone: 0,
    currentRecordId: first.recordId,
    paragraphFrom: firstGroup.length > 0 ? firstGroup[0]!.index + 1 : 0,
    paragraphTo: firstGroup.length > 0 ? firstGroup[firstGroup.length - 1]!.index + 1 : 0,
    paragraphTotal: first.paragraphs.length,
    proposed: 0,
    dropped: 0,
    cachedRecords: 0,
    promptVersion: PROMPT_VERSION,
    startedBy: actor.accountId,
    startedAt: actor.nowIso,
    updatedAt: actor.nowIso
  };
  await putAiJob(job);

  try {
    await pushAiReviewJob({ issueKey, jobId: job.jobId });
  } catch (err) {
    console.error('PRR AI review queue push failed', err instanceof Error ? err.name : typeof err);
    await putAiJob({ ...job, status: 'FAILED', failureCode: 'INTERNAL_ERROR', updatedAt: new Date().toISOString() });
    throw new ServiceError('AI_UNAVAILABLE', 'AI review is not available on this site.');
  }
  return job;
}

export async function getAiReviewJob(actor: ActorContext, raw: unknown): Promise<AiReviewJob> {
  const p = payloadObject(raw);
  const issueKey = issueKeyField(p);
  const jobId = p.jobId;
  if (typeof jobId !== 'string' || !JOB_ID_PATTERN.test(jobId)) throw invalidPayload('jobId', 'expected an AI review job id');

  await authorizeIssue(issueKey, 'SENSITIVE');
  const job = await getAiJob(issueKey, jobId);
  if (job === null) throw new ServiceError('AI_JOB_NOT_FOUND', 'This AI review is no longer available.');
  return settleStale(job, actor.nowIso);
}
