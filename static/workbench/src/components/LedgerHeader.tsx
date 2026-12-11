import React from 'react';
import type {
  CaseBundleView,
  CaseStatus,
  CaseSummaryView,
  ClockSnapshot
} from '../types/contracts';
import { isSealedStatus } from '../types/contracts';
import { PrrIcon } from './Icons';
import { AI_DISCLAIMER } from '../utils/proposalLabels';

export interface LedgerHeaderProps {
  projectKey: string | null;
  cases: readonly CaseSummaryView[];
  selectedIssueKey: string | null;
  bundle: CaseBundleView | null;
  busy: boolean;
  demoSeeded: boolean;
  rovoAvailable: boolean;
  /** Editor on a writable case: the in-app AI review may be started. */
  canReviewAi: boolean;
  aiReviewActive: boolean;
  onReviewAllAi: () => void;
  canEdit: boolean;
  canCreate: boolean;
  onSelectCase: (issueKey: string) => void;
  onOpenCreateCase: () => void;
  onTransitionStatus: (to: CaseStatus) => void;
  onSeedDemo: () => void;
  onResetDemo: () => void;
  onOpenRovo: () => void;
  onRefreshCase: () => void;
  onFinalizeRelease: () => void;
  onUntrackCase: () => void;
}

export function statusLozengeClass(status: CaseStatus): string {
  switch (status) {
    case 'RELEASED':
    case 'CLOSED':
      return 'prr-lozenge prr-lozenge-success';
    case 'ON_HOLD':
      return 'prr-lozenge prr-lozenge-info';
    case 'READY_FOR_RELEASE':
      return 'prr-lozenge prr-lozenge-discovery';
    case 'REVIEWING':
      return 'prr-lozenge prr-lozenge-warning';
    case 'INTAKE':
    case 'GATHERING':
      return 'prr-lozenge prr-lozenge-neutral';
  }
}

export function formatStatusLabel(status: CaseStatus): string {
  return status.replace(/_/g, ' ');
}

export function clockPillClass(clock: ClockSnapshot): string {
  switch (clock.status) {
    case 'OVERDUE':
      return 'prr-lozenge prr-lozenge-danger';
    case 'DUE_SOON':
      return 'prr-lozenge prr-lozenge-warning';
    case 'ON_HOLD':
      return 'prr-lozenge prr-lozenge-info';
    case 'COMPLETED':
    case 'ON_TRACK':
      return 'prr-lozenge prr-lozenge-success';
  }
}

export function formatClockPillText(clock: ClockSnapshot): string {
  if (clock.status === 'COMPLETED') {
    return `Completed · Due ${clock.effectiveDueDate}`;
  }
  if (clock.status === 'ON_HOLD') {
    return `Paused on hold · ${clock.remainingBusinessDays}d left`;
  }
  if (clock.remainingBusinessDays < 0) {
    return `Overdue by ${Math.abs(clock.remainingBusinessDays)}d · Due ${clock.effectiveDueDate}`;
  }
  return `${clock.remainingBusinessDays}d left · Due ${clock.effectiveDueDate}`;
}

export function LedgerHeader({
  projectKey,
  cases,
  selectedIssueKey,
  bundle,
  busy,
  demoSeeded,
  rovoAvailable,
  canReviewAi,
  aiReviewActive,
  onReviewAllAi,
  canEdit,
  canCreate,
  onSelectCase,
  onOpenCreateCase,
  onTransitionStatus,
  onSeedDemo,
  onResetDemo,
  onOpenRovo,
  onRefreshCase,
  onFinalizeRelease,
  onUntrackCase
}: LedgerHeaderProps): React.ReactElement {
  const activeCase = bundle?.case ?? null;
  const sealed = activeCase ? isSealedStatus(activeCase.status) : false;
  const lockedForRelease = activeCase?.status === 'READY_FOR_RELEASE';
  const blockingGateCount = bundle ? bundle.gates.gates.filter((g) => !g.passed).length : 0;
  const awaitingFinalSeal = bundle ? !bundle.gates.passed && bundle.gates.preReleasePassed : false;

  return (
    <header className="prr-header">
      <div className="prr-header-row">
        <div className="prr-header-left">
          <span className="prr-brand-mark">
            <PrrIcon name="shield" label="" />
            Public Records Ledger
          </span>
          {projectKey ? (
            <span className="prr-lozenge prr-lozenge-neutral prr-mono">{projectKey}</span>
          ) : null}

          {cases.length > 0 ? (
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <span className="prr-sr-only">Select Public Records Case</span>
              <select
                className="prr-case-selector"
                aria-label="Select Public Records Case"
                value={selectedIssueKey ?? ''}
                onChange={(e) => onSelectCase(e.target.value)}
                disabled={busy}
              >
                {cases.map((c) => (
                  <option key={c.issueKey} value={c.issueKey}>
                    {c.issueKey} · {c.requestTitle} ({formatStatusLabel(c.status)})
                  </option>
                ))}
              </select>
            </label>
          ) : null}
        </div>

        <div className="prr-header-right">
          {canCreate ? (
            <button
              type="button"
              className="prr-btn prr-btn-primary"
              onClick={onOpenCreateCase}
              disabled={busy}
            >
              <PrrIcon name="add" label="" />
              New PRR Case
            </button>
          ) : null}

          {canCreate ? (
            <button
              type="button"
              className="prr-btn"
              onClick={onSeedDemo}
              disabled={busy}
              title="Create or reuse the 3 synthetic public-records demonstration cases"
            >
              <PrrIcon name="refresh" label="" />
              Seed Realistic Demo
            </button>
          ) : null}

          {demoSeeded && canEdit ? (
            <button
              type="button"
              className="prr-btn"
              onClick={onResetDemo}
              disabled={busy}
              title="Remove synthetic demo cases from storage and Jira"
            >
              <PrrIcon name="delete" label="" />
              Reset Demo
            </button>
          ) : null}
        </div>
      </div>

      {bundle && activeCase ? (
        <>
          <div className="prr-header-row">
            <div className="prr-case-title-row">
              <span className="prr-lozenge prr-lozenge-neutral prr-mono">{activeCase.issueKey}</span>
              <h1 className="prr-case-title">{activeCase.requestTitle}</h1>
              <span className={statusLozengeClass(activeCase.status)}>
                {formatStatusLabel(activeCase.status)}
              </span>
              {activeCase.isDemo ? (
                <span className="prr-lozenge prr-lozenge-info">Demo</span>
              ) : null}
              {activeCase.requesterLabel ? (
                <span className="prr-case-subtitle">Requester: {activeCase.requesterLabel}</span>
              ) : null}
            </div>

            <div className="prr-header-right">
              <span className={clockPillClass(bundle.clock)} title={`Received ${bundle.clock.receivedOn} (${activeCase.timeZone})`}>
                <PrrIcon name="clock" label="Statutory clock" />
                {formatClockPillText(bundle.clock)}
              </span>

              <span
                data-testid="header-gate-chip"
                className={
                  bundle.gates.passed
                    ? 'prr-lozenge prr-lozenge-success'
                    : awaitingFinalSeal
                      ? 'prr-lozenge prr-lozenge-neutral'
                      : 'prr-lozenge prr-lozenge-danger'
                }
              >
                <PrrIcon
                  name={bundle.gates.passed ? 'lock-unlocked' : 'lock-locked'}
                  label={
                    bundle.gates.passed
                      ? 'Closure gate passed'
                      : awaitingFinalSeal
                        ? 'Awaiting final seal'
                        : 'Closure gate locked'
                  }
                />
                {bundle.gates.passed
                  ? 'All 6 Gates Passed'
                  : awaitingFinalSeal
                    ? 'Awaiting final seal'
                    : `Gate: ${blockingGateCount} Blocking`}
              </span>

              {rovoAvailable || canReviewAi ? (
                <span className="prr-ask-group">
                  {rovoAvailable ? (
                    <button
                      type="button"
                      className="prr-btn prr-btn-sm"
                      data-testid="ask-rovo-btn"
                      onClick={onOpenRovo}
                      disabled={busy}
                      aria-describedby="prr-ask-disclaimer"
                      title="Open Public Records Officer in Rovo to analyze FOIA exemptions and cross-case precedents"
                    >
                      <PrrIcon name="ai-agent" label="Public Records Officer" />
                      Ask Public Records Officer
                    </button>
                  ) : null}
                  {canReviewAi ? (
                    <button
                      type="button"
                      className="prr-btn prr-btn-sm"
                      data-testid="ai-review-all-btn"
                      onClick={onReviewAllAi}
                      disabled={busy || aiReviewActive}
                      aria-describedby="prr-ask-disclaimer"
                      title="Ask AI to suggest redactions in every record of this case. Each suggestion waits for a person to approve it."
                    >
                      <PrrIcon name="ai-agent" label="" />
                      Review all records
                    </button>
                  ) : null}
                  <span id="prr-ask-disclaimer" className="prr-ask-disclaimer" data-testid="ai-disclaimer-ask">
                    {AI_DISCLAIMER}
                  </span>
                </span>
              ) : null}

              <button
                type="button"
                className="prr-btn prr-btn-sm"
                data-testid="refresh-case-btn"
                onClick={onRefreshCase}
                disabled={busy}
                title="Reload this case to pull in newly proposed Rovo redactions or updates"
              >
                <PrrIcon name="refresh" label="" />
                Refresh Case
              </button>

              {(activeCase.status === 'INTAKE' || activeCase.status === 'GATHERING') && (
                <button
                  type="button"
                  className="prr-btn prr-btn-sm"
                  onClick={() => onTransitionStatus('REVIEWING')}
                  disabled={busy}
                >
                  <PrrIcon name="arrow-right" label="" />
                  Move to Reviewing
                </button>
              )}

              {activeCase.status === 'REVIEWING' && (
                <button
                  type="button"
                  className="prr-btn prr-btn-sm prr-btn-primary"
                  onClick={() => onTransitionStatus('READY_FOR_RELEASE')}
                  disabled={busy || !bundle.gates.preReleasePassed}
                  title={
                    bundle.gates.preReleasePassed
                      ? 'Lock this case for final release sealing'
                      : 'Complete all 5 pre-release compliance gates first'
                  }
                >
                  <PrrIcon name="check-mark" label="" />
                  Mark Ready for Release
                </button>
              )}

              {lockedForRelease && canEdit && (
                <button
                  type="button"
                  className="prr-btn prr-btn-sm prr-btn-primary"
                  data-testid="finalize-release-btn"
                  onClick={onFinalizeRelease}
                  disabled={busy}
                  title="Seal the SHA-256 receipt and deliver the release package"
                >
                  <PrrIcon name="lock-locked" label="" />
                  Finalize Release
                </button>
              )}

              {lockedForRelease && (
                <button
                  type="button"
                  className="prr-btn prr-btn-sm"
                  onClick={() => onTransitionStatus('REVIEWING')}
                  disabled={busy}
                >
                  <PrrIcon name="undo" label="" />
                  Return to Reviewing
                </button>
              )}

              {canEdit && activeCase && !activeCase.isDemo && !sealed ? (
                <button
                  type="button"
                  className="prr-btn prr-btn-sm"
                  data-testid="untrack-case-btn"
                  onClick={onUntrackCase}
                  disabled={busy}
                  title="Remove local compliance storage for this unsealed case without deleting the Jira issue"
                >
                  <PrrIcon name="delete" label="" />
                  Untrack Case
                </button>
              ) : null}
            </div>
          </div>

          {lockedForRelease ? (
            <div className="prr-banner prr-banner-info" role="status">
              <div className="prr-banner-content">
                <PrrIcon name="lock-locked" label="" />
                <span>
                  <strong>Locked for Release:</strong> All 5 pre-release gates passed. Use Finalize
                  Release to seal the receipt and deliver the release package, or return this case to
                  Reviewing to make changes.
                </span>
              </div>
              <button
                type="button"
                className="prr-btn prr-btn-sm"
                onClick={() => onTransitionStatus('REVIEWING')}
                disabled={busy}
              >
                <PrrIcon name="undo" label="" />
                Return to Reviewing
              </button>
            </div>
          ) : null}

          {sealed ? (
            <div className="prr-banner prr-banner-success" role="status">
              <div className="prr-banner-content">
                <PrrIcon name="status-verified" label="Receipt verified" />
                <span>
                  <strong>Sealed Immutable Record ({formatStatusLabel(activeCase.status)}):</strong>{' '}
                  Records, redactions, and holds are permanently read-only.
                  {bundle.receipt ? (
                    <>
                      {' '}
                      Receipt SHA-256:{' '}
                      <code className="prr-mono">{bundle.receipt.sha256.slice(0, 16)}…</code>
                    </>
                  ) : null}
                </span>
              </div>
            </div>
          ) : null}
        </>
      ) : null}
    </header>
  );
}
