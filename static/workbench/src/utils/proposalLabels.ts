/**
 * Labels that keep seeded sample proposals apart from proposals the agent or the in-app AI review made,
 * plus the decision-support sentence shown wherever AI output is offered.
 */
import type { RedactionSource } from '../types/contracts';

export const AI_DISCLAIMER = 'Decision support, not legal advice. A person approves every redaction.';

export const SAMPLE_PROPOSAL_LABEL = 'Sample proposal (seeded)';

export function isSampleProposal(source: RedactionSource): boolean {
  return source === 'SAMPLE_PROPOSAL';
}

/** Text for a pending proposal's source pill and inline chip. */
export const AI_REVIEW_PROPOSAL_LABEL = 'AI REVIEW PROPOSAL';

export function pendingProposalLabel(source: RedactionSource): string {
  if (isSampleProposal(source)) return SAMPLE_PROPOSAL_LABEL;
  return source === 'AI_REVIEW' ? AI_REVIEW_PROPOSAL_LABEL : 'ROVO PROPOSAL';
}

/** Short inline chip prefix placed inside the record text. */
export function pendingChipLabel(source: RedactionSource): string {
  if (isSampleProposal(source)) return SAMPLE_PROPOSAL_LABEL;
  return source === 'AI_REVIEW' ? 'AI REVIEW' : 'ROVO';
}

/** Sources whose pending items are AI suggestions (or seeded samples of them) and carry the disclaimer. */
export function isAiSuggestion(source: RedactionSource): boolean {
  return source === 'ROVO_AGENT' || source === 'AI_REVIEW' || source === 'SAMPLE_PROPOSAL';
}

/** Plain source name for logs and provenance. */
export function sourceDisplayName(source: RedactionSource): string {
  switch (source) {
    case 'OFFICER_MANUAL':
      return 'Officer manual selection';
    case 'PII_RADAR':
      return 'PII Radar';
    case 'ROVO_AGENT':
      return 'Rovo agent';
    case 'SAMPLE_PROPOSAL':
      return SAMPLE_PROPOSAL_LABEL;
    case 'AI_REVIEW':
      return 'AI review';
  }
}
