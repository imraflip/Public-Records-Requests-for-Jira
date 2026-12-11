/**
 * Wording for the in-app AI review: progress, the summary when it finishes, and every
 * failure state. The model id stored on a job is data and is never shown here.
 */
import type { AiReviewJob } from '../types/contracts';

export const AI_REVIEW_POLL_MS = 2000;

export const AI_CAP_REACHED_TEXT = 'The daily AI review limit for this site is reached. Try again tomorrow.';
export const AI_UNAVAILABLE_TEXT = 'AI review is not available on this site.';

export function isAiJobActive(job: AiReviewJob | null | undefined): boolean {
  return job?.status === 'QUEUED' || job?.status === 'RUNNING';
}

/** "Reviewing paragraphs 13 to 24 of 40", with the record title first when the whole case is reviewed. */
export function aiProgressText(job: AiReviewJob, recordTitle?: string | null): string {
  const range =
    job.paragraphTotal > 0
      ? `Reviewing paragraphs ${job.paragraphFrom} to ${job.paragraphTo} of ${job.paragraphTotal}`
      : 'Reviewing the record';
  return job.recordIds.length > 1 && recordTitle ? `${recordTitle}: ${range}` : range;
}

export function aiDoneText(job: AiReviewJob): string {
  if (job.proposed <= 0) return 'AI review found nothing to propose.';
  return job.proposed === 1
    ? 'AI review added 1 proposal for a person to review.'
    : `AI review added ${job.proposed} proposals for a person to review.`;
}

export function aiFailedText(job: AiReviewJob): string {
  if (job.failureCode === 'AI_DAILY_CAP_REACHED') return AI_CAP_REACHED_TEXT;
  return job.proposed > 0
    ? 'The AI review could not finish. Proposals it already added are listed below. Try again.'
    : 'The AI review could not finish. Nothing was changed. Try again.';
}

/** Text for a refused start (the resolver's own message for anything else, such as a sealed case). */
export function aiStartErrorText(errorCode: string, message: string): string {
  if (errorCode === 'AI_DAILY_CAP_REACHED') return AI_CAP_REACHED_TEXT;
  if (errorCode === 'AI_UNAVAILABLE') return AI_UNAVAILABLE_TEXT;
  return message;
}
