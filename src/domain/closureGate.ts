/**
 * Pure six-gate closure evaluator shared by the workflow validator and the in-app simulator.
 */
import type { CaseBundle, ClosureGateEvaluation, GateCheckResult, PiiFinding, RedactionItem } from './types';
import { verifyReceipt } from './receiptEngine';

function plural(n: number, singular: string, pluralForm: string): string {
  return `${n} ${n === 1 ? singular : pluralForm}`;
}

/**
 * A finding marked as covered or converted counts as resolved only while an
 * UPHELD redaction in the same record and paragraph still spans it.
 */
function isCoveredByUpheld(f: PiiFinding, redactions: readonly RedactionItem[]): boolean {
  return redactions.some(
    (r) =>
      r.humanDecision === 'UPHELD' &&
      r.recordId === f.recordId &&
      r.paragraphId === f.paragraphId &&
      r.startOffset <= f.startOffset &&
      r.endOffset >= f.endOffset
  );
}

export function evaluateClosureGates(bundle: CaseBundle, hashKey: string): ClosureGateEvaluation {
  const recordCount = bundle.records.length;
  const determinationSigned = bundle.case.noResponsiveRecordsDetermination?.signed === true;
  const openFindings = bundle.findings.filter((f) => f.status === 'DETECTED').length;
  const staleCoverage = bundle.findings.filter(
    (f) => (f.status === 'COVERED_BY_REDACTION' || f.status === 'CONVERTED_TO_REDACTION') && !isCoveredByUpheld(f, bundle.redactions)
  ).length;
  const detectedFindings = openFindings + staleCoverage;
  const pendingProposals = bundle.redactions.filter((r) => r.humanDecision === 'PENDING').length;
  const unacknowledgedConflicts = bundle.conflicts.filter((c) => c.status === 'ACTIVE' && c.acknowledged !== true).length;
  const openHolds = bundle.case.holds.filter((h) => h.resumedOn === null).length;
  const receiptValid = bundle.receipt !== null && verifyReceipt(bundle, hashKey).valid;

  const gates: GateCheckResult[] = [
    recordCount > 0 || determinationSigned
      ? {
          id: 'RECORDS_OR_DETERMINATION',
          passed: true,
          reason:
            recordCount > 0
              ? `${plural(recordCount, 'responsive record', 'responsive records')} ingested`
              : 'Signed no-responsive-records determination on file',
          blockingCount: 0
        }
      : {
          id: 'RECORDS_OR_DETERMINATION',
          passed: false,
          reason: 'No responsive records ingested and no signed no-responsive-records determination',
          blockingCount: 1
        },
    {
      id: 'PII_RADAR_RESOLVED',
      passed: detectedFindings === 0,
      reason:
        detectedFindings === 0
          ? 'All PII Radar findings resolved'
          : staleCoverage === 0
            ? `${plural(detectedFindings, 'PII Radar finding', 'PII Radar findings')} unresolved`
            : `${plural(detectedFindings, 'PII Radar finding', 'PII Radar findings')} unresolved (${staleCoverage} ${
                staleCoverage === 1 ? 'claims a redaction that no longer covers it' : 'claim redactions that no longer cover them'
              })`,
      blockingCount: detectedFindings
    },
    {
      id: 'PROPOSALS_DECIDED',
      passed: pendingProposals === 0,
      reason:
        pendingProposals === 0
          ? 'All redaction proposals decided'
          : `${plural(pendingProposals, 'redaction proposal', 'redaction proposals')} pending officer decision`,
      blockingCount: pendingProposals
    },
    {
      id: 'CONFLICTS_ACKNOWLEDGED',
      passed: unacknowledgedConflicts === 0,
      reason:
        unacknowledgedConflicts === 0
          ? 'No unacknowledged precedent conflicts'
          : `${plural(unacknowledgedConflicts, 'precedent conflict', 'precedent conflicts')} unacknowledged`,
      blockingCount: unacknowledgedConflicts
    },
    {
      id: 'NO_ACTIVE_HOLD',
      passed: openHolds === 0,
      reason: openHolds === 0 ? 'No active clarification hold' : `${plural(openHolds, 'clarification hold', 'clarification holds')} active`,
      blockingCount: openHolds
    },
    receiptValid
      ? { id: 'RECEIPT_SEALED_AND_VALID', passed: true, reason: 'Release receipt sealed and verified', blockingCount: 0 }
      : {
          id: 'RECEIPT_SEALED_AND_VALID',
          passed: false,
          reason: bundle.receipt === null ? 'No sealed release receipt' : 'Release receipt failed integrity verification',
          blockingCount: 1
        }
  ];

  const preReleasePassed = gates.slice(0, 5).every((g) => g.passed);
  const passed = gates.every((g) => g.passed);
  return {
    passed,
    preReleasePassed,
    gates,
    blockingSummary: gates
      .filter((g) => !g.passed)
      .map((g) => g.reason)
      .join('; ')
  };
}
