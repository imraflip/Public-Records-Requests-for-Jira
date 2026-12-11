/**
 * Pushes one AI review job onto the async event queue consumed by ai/reviewWorker. The
 * events SDK is loaded on first use so nothing touches the Forge runtime at import time.
 */
export const AI_REVIEW_QUEUE = 'prr-ai-review';

/** At most two reviews run at once per installation. */
const CONCURRENCY = Object.freeze({ key: 'prr-ai-review', limit: 2 });

export interface AiReviewEventBody {
  issueKey: string;
  jobId: string;
}

export async function pushAiReviewJob(body: AiReviewEventBody): Promise<void> {
  const { Queue } = await import('@forge/events');
  const queue = new Queue({ key: AI_REVIEW_QUEUE });
  await queue.push({ body: { issueKey: body.issueKey, jobId: body.jobId }, concurrency: { ...CONCURRENCY } });
}
