/**
 * Labels that keep seeded sample proposals apart from proposals the agent made,
 * plus the decision-support sentence shown wherever AI output is offered.
 */
import type { RedactionSource } from '../types/contracts';

export const AI_DISCLAIMER = 'Decision support, not legal advice. A person approves every redaction.';

export const SAMPLE_PROPOSAL_LABEL = 'Sample proposal (seeded)';

export function isSampleProposal(source: RedactionSource): boolean {
  return source === 'SAMPLE_PROPOSAL';
}

/** Text for a pending proposal's source pill and inline chip. */
export function pendingProposalLabel(source: RedactionSource): string {
  return isSampleProposal(source) ? SAMPLE_PROPOSAL_LABEL : 'ROVO PROPOSAL';
}

/** Short inline chip prefix placed inside the record text. */
export function pendingChipLabel(source: RedactionSource): string {
  return isSampleProposal(source) ? SAMPLE_PROPOSAL_LABEL : 'ROVO';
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
  }
}
