import { describe, expect, it } from 'vitest';
import type { AiReviewJob } from '../../static/workbench/src/types/contracts';
import { aiDoneText, aiFailedText, aiProgressText, aiStartErrorText, isAiJobActive } from '../../static/workbench/src/utils/aiReviewText';
import { aiDroppedLines, refusalNoteLines } from '../../static/workbench/src/utils/refusalNote';
import { pendingProposalLabel } from '../../static/workbench/src/utils/proposalLabels';

function job(over: Partial<AiReviewJob> = {}): AiReviewJob {
  return {
    jobId: 'aij-0000000000000001',
    issueKey: 'PRR-1',
    recordIds: ['rec-1'],
    status: 'RUNNING',
    groupsTotal: 4,
    groupsDone: 1,
    currentRecordId: 'rec-1',
    paragraphFrom: 13,
    paragraphTo: 24,
    paragraphTotal: 40,
    proposed: 0,
    dropped: 0,
    cachedRecords: 0,
    promptVersion: 1,
    startedBy: 'acct',
    startedAt: 'now',
    updatedAt: 'now',
    ...over
  };
}

describe('AI review wording', () => {
  it('shows paragraph progress, with the record title when reviewing all records', () => {
    expect(aiProgressText(job())).toBe('Reviewing paragraphs 13 to 24 of 40');
    expect(aiProgressText(job({ recordIds: ['rec-1', 'rec-2'] }), 'Bridge file')).toBe('Bridge file: Reviewing paragraphs 13 to 24 of 40');
    expect(isAiJobActive(job({ status: 'QUEUED' }))).toBe(true);
    expect(isAiJobActive(job({ status: 'DONE' }))).toBe(false);
    expect(isAiJobActive(null)).toBe(false);
  });

  it('summarizes a finished review in singular and plural', () => {
    expect(aiDoneText(job({ status: 'DONE', proposed: 0 }))).toBe('AI review found nothing to propose.');
    expect(aiDoneText(job({ status: 'DONE', proposed: 1 }))).toBe('AI review added 1 proposal for a person to review.');
    expect(aiDoneText(job({ status: 'DONE', proposed: 3 }))).toBe('AI review added 3 proposals for a person to review.');
  });

  it('states the failure, cap and unavailable texts', () => {
    expect(aiFailedText(job({ status: 'FAILED', failureCode: 'MODEL_BLOCKED' }))).toBe('The AI review could not finish. Nothing was changed. Try again.');
    expect(aiFailedText(job({ status: 'FAILED', failureCode: 'MODEL_UNAVAILABLE', proposed: 2 }))).toBe(
      'The AI review could not finish. Proposals it already added are listed below. Try again.'
    );
    expect(aiFailedText(job({ status: 'FAILED', failureCode: 'AI_DAILY_CAP_REACHED' }))).toBe('The daily AI review limit for this site is reached. Try again tomorrow.');
    expect(aiStartErrorText('AI_DAILY_CAP_REACHED', 'x')).toBe('The daily AI review limit for this site is reached. Try again tomorrow.');
    expect(aiStartErrorText('AI_UNAVAILABLE', 'x')).toBe('AI review is not available on this site.');
    expect(aiStartErrorText('CASE_SEALED', 'This case is sealed and can no longer change.')).toBe('This case is sealed and can no longer change.');
  });

  it('keeps AI review drops on their own lines, apart from the agent lines', () => {
    expect(aiDroppedLines({ quote: 2, other: 0, aiQuote: 1 })).toEqual([
      '1 AI review suggestion was dropped because the quoted text was not found in the record.'
    ]);
    expect(aiDroppedLines({ quote: 0, other: 0, aiQuote: 2, aiOther: 3 })).toEqual([
      '2 AI review suggestions were dropped because the quoted text was not found in the record.',
      '3 AI review suggestions were dropped for a wrong paragraph or exemption code.'
    ]);
    expect(aiDroppedLines({ quote: 0, other: 0, aiOther: 1 })).toEqual(['1 AI review suggestion was dropped for a wrong paragraph or exemption code.']);
    expect(aiDroppedLines({ quote: 1, other: 1 })).toEqual([]);
    expect(refusalNoteLines({ quote: 0, other: 0, aiQuote: 4 })).toEqual([]);
  });

  it('labels AI review proposals', () => {
    expect(pendingProposalLabel('AI_REVIEW')).toBe('AI REVIEW PROPOSAL');
    expect(pendingProposalLabel('ROVO_AGENT')).toBe('ROVO PROPOSAL');
  });

  it('uses no long dashes in AI review wording', () => {
    const texts = [
      aiProgressText(job()),
      aiDoneText(job({ proposed: 2 })),
      aiFailedText(job({ proposed: 1 })),
      aiFailedText(job()),
      ...aiDroppedLines({ quote: 0, other: 0, aiQuote: 2, aiOther: 2 })
    ];
    for (const t of texts) expect(t).not.toContain('\u2014');
  });
});
