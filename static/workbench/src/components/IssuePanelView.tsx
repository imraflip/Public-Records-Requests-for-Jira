/**
 * Compact Single-Column Jira Issue Panel (`jira:issuePanel`).
 *
 * Security boundary: reads only `getCaseSummary`, `simulateClosureGate` and
 * `verifyReceiptIntegrity` (browse tier: no record text, no quotes). Never calls
 * `getCaseBundle` and never offers the requester packet. The Jira Transition
 * Helper appears only for editors.
 */
import React, { useCallback, useEffect, useState } from 'react';
import {
  isRovoEnabled,
  navigateToWorkbench,
  openRovoOfficer,
  prrApi,
  type HostContext
} from '../api/bridgeClient';
import type { CaseSummaryResponse, ClosureGateEvaluation } from '../types/contracts';
import { type AnnounceTone, ClosureGatePanel } from './ClosureGatePanel';
import { PrrIcon } from './Icons';
import { ReceiptVerifier } from './ReleaseDeliverablesPanel';
import {
  clockPillClass,
  formatClockPillText,
  formatStatusLabel,
  statusLozengeClass
} from './LedgerHeader';
import { AI_DISCLAIMER } from '../utils/proposalLabels';

export interface IssuePanelViewProps {
  hostContext: HostContext;
}

export function IssuePanelView({ hostContext }: IssuePanelViewProps): React.ReactElement {
  const issueKey = hostContext.issueKey;
  const [summary, setSummary] = useState<CaseSummaryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [rovoAvailable, setRovoAvailable] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [trackTitle, setTrackTitle] = useState('');
  const [showTrackForm, setShowTrackForm] = useState(false);

  const loadSummary = useCallback(async (): Promise<void> => {
    if (!issueKey) {
      setErrorMessage('No Jira issue context was provided.');
      setLoading(false);
      return;
    }
    setLoading(true);
    setErrorMessage(null);
    const res = await prrApi.getCaseSummary(issueKey);
    if (!res.ok) {
      setErrorMessage(res.message);
      setSummary(null);
    } else {
      setSummary(res.data);
    }
    setLoading(false);
  }, [issueKey]);

  useEffect(() => {
    void loadSummary();
  }, [loadSummary]);

  useEffect(() => {
    let active = true;
    void isRovoEnabled().then((enabled) => {
      if (active) setRovoAvailable(enabled);
    });
    return () => {
      active = false;
    };
  }, []);

  const handleOpenRovo = async (): Promise<void> => {
    if (!summary || !summary.tracked) return;
    setErrorMessage(null);
    setStatusMessage(null);
    const prompt = `Review Public Records Request ${summary.issueKey} for statutory FOIA exemptions, cross-case precedent conflicts, and verbatim PENDING redaction proposals.`;
    const res = await openRovoOfficer(prompt);
    if (!res.opened) {
      setErrorMessage(res.message ?? 'Rovo is not enabled on this Jira site.');
    } else if (res.message) {
      setStatusMessage(res.message);
    }
  };

  const handleTrackIssue = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    if (!issueKey) return;
    setBusy(true);
    setErrorMessage(null);
    const res = await prrApi.createCase({
      mode: 'EXISTING_ISSUE',
      issueKey,
      requestTitle: trackTitle.trim() || `Public Records Request (${issueKey})`,
      ...(hostContext.timeZone ? { timeZone: hostContext.timeZone } : {})
    });
    setBusy(false);
    if (!res.ok) {
      setErrorMessage(res.message);
      return;
    }
    setShowTrackForm(false);
    setTrackTitle('');
    await loadSummary();
  };

  const announce = (text: string, tone: AnnounceTone): void => {
    if (tone === 'danger') {
      setStatusMessage(null);
      setErrorMessage(text);
    } else {
      setErrorMessage(null);
      setStatusMessage(text);
    }
  };

  const handleGatesUpdated = (gates: ClosureGateEvaluation): void => {
    setSummary((prev) => (prev && prev.tracked ? { ...prev, gates } : prev));
  };

  if (loading) {
    return (
      <main className="prr-issue-panel">
        <section className="prr-issue-card" aria-label="Public Records Compliance Summary">
          <span className="prr-case-subtitle">Loading Public Records Compliance status...</span>
        </section>
      </main>
    );
  }

  return (
    <main className="prr-issue-panel">
      <div aria-live="polite">
      {errorMessage ? (
        <div className="prr-banner prr-banner-danger" role="alert" style={{ marginBottom: 12 }}>
          <div className="prr-banner-content">
            <PrrIcon name="error" label="" />
            <span>{errorMessage}</span>
          </div>
        </div>
      ) : null}

      {statusMessage ? (
        <div className="prr-banner prr-banner-info" role="status" style={{ marginBottom: 12 }}>
          <div className="prr-banner-content">
            <PrrIcon name="information" label="" />
            <span>{statusMessage}</span>
          </div>
        </div>
      ) : null}
      </div>

      {!summary || !summary.tracked ? (
        <section
          className="prr-issue-card"
          data-testid="issue-panel-empty"
          aria-label="Track issue as Public Records Request"
        >
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <PrrIcon name="shield" label="Public Records Compliance" />
            <strong>Public Records Compliance</strong>
          </div>
          <p className="prr-case-subtitle" style={{ margin: 0 }}>
            {issueKey ? (
              <>
                Issue <span className="prr-mono">{issueKey}</span> is not currently tracked as a
                Public Records Request. Non-PRR issues remain unaffected by compliance gates.
              </>
            ) : (
              'This Jira issue is not tracked as a Public Records Request.'
            )}
          </p>

          {!showTrackForm ? (
            <div>
              <button
                type="button"
                className="prr-btn prr-btn-primary"
                disabled={!issueKey || busy}
                onClick={() => {
                  setTrackTitle(issueKey ? `Public Records Request (${issueKey})` : '');
                  setShowTrackForm(true);
                }}
              >
                <PrrIcon name="add" label="" />
                Track this issue as a Public Records Request
              </button>
            </div>
          ) : (
            <form className="prr-inline-form" onSubmit={handleTrackIssue}>
              <div className="prr-field">
                <label className="prr-field-label" htmlFor="prr-panel-track-title">
                  Public Records Request Title
                </label>
                <input
                  id="prr-panel-track-title"
                  className="prr-input"
                  type="text"
                  value={trackTitle}
                  onChange={(e) => setTrackTitle(e.target.value)}
                  maxLength={255}
                  required
                />
              </div>
              <div className="prr-item-row-actions">
                <button
                  type="submit"
                  className="prr-btn prr-btn-sm prr-btn-primary"
                  disabled={busy || trackTitle.trim().length === 0}
                >
                  {busy ? 'Tracking...' : 'Start Tracking Case'}
                </button>
                <button
                  type="button"
                  className="prr-btn prr-btn-sm"
                  onClick={() => setShowTrackForm(false)}
                >
                  Cancel
                </button>
              </div>
            </form>
          )}
        </section>
      ) : (
        <section
          className="prr-issue-card"
          data-testid="issue-panel-card"
          aria-label="Public Records Compliance Summary"
        >
          {/* Row 1: Status Lozenge + Statutory Clock Meter */}
          <div className="prr-header-row">
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
              <span className="prr-lozenge prr-lozenge-neutral prr-mono">{summary.issueKey}</span>
              <span className={statusLozengeClass(summary.status)}>
                {formatStatusLabel(summary.status)}
              </span>
              {summary.isDemo ? (
                <span className="prr-lozenge prr-lozenge-info">Demo</span>
              ) : null}
              {summary.sealed ? (
                <span className="prr-lozenge prr-lozenge-success">
                  <PrrIcon name="status-verified" label="Receipt verified" />
                  Sealed Receipt
                </span>
              ) : null}
            </div>

            <span className={clockPillClass(summary.clock)}>
              <PrrIcon name="clock" label="Statutory clock" />
              {formatClockPillText(summary.clock)}
            </span>
          </div>

          <div className="prr-case-subtitle">
            <strong>{summary.requestTitle}</strong> · Received{' '}
            <span className="prr-mono">{summary.clock.receivedOn}</span> ·{' '}
            {summary.counts.records} record{summary.counts.records === 1 ? '' : 's'} ingested
          </div>

          {/* Row 2: Three-Layer Readiness Counters */}
          <div className="prr-issue-metrics" role="group" aria-label="Compliance readiness counters">
            <div className="prr-issue-metric-tile">
              <span className="prr-issue-metric-label">PII Unresolved</span>
              <span className="prr-issue-metric-num">{summary.counts.piiUnresolved}</span>
            </div>
            <div className="prr-issue-metric-tile">
              <span className="prr-issue-metric-label">Pending Proposals</span>
              <span className="prr-issue-metric-num">{summary.counts.pendingProposals}</span>
            </div>
            <div className="prr-issue-metric-tile">
              <span className="prr-issue-metric-label">Precedent Conflicts</span>
              <span className="prr-issue-metric-num">{summary.counts.activeConflicts}</span>
            </div>
          </div>

          {/* Row 3: Closure gate simulator, receipt verifier and (editors) transition helper */}
          <div
            className={`prr-issue-gate-block ${
              summary.gates.passed ? 'prr-issue-gate-pass' : summary.gates.preReleasePassed ? 'prr-issue-gate-await' : 'prr-issue-gate-blocked'
            }`}
          >
            <span className="prr-issue-gate-badge">
              <PrrIcon
                name={summary.gates.passed ? 'lock-unlocked' : 'lock-locked'}
                label={summary.gates.passed ? 'Closure gate passed' : 'Closure gate locked'}
              />
              {summary.gates.passed
                ? 'Closure Gate: PASS (6/6)'
                : summary.gates.preReleasePassed
                  ? 'Closure Gate: awaiting final seal (5/6)'
                  : `Closure Gate: BLOCKED (${summary.gates.gates.filter((g) => g.passed).length}/6)`}
            </span>
            <ClosureGatePanel
              issueKey={summary.issueKey}
              gates={summary.gates}
              canTransition={summary.canEdit}
              compact
              busy={busy}
              onGatesUpdated={handleGatesUpdated}
              onAnnounce={announce}
              onTransitionExecuted={() => loadSummary()}
              gateAttachment={summary.gateAttachment}
              canManageGate={summary.canManageGate === true}
              onGateAttachmentChanged={(gateAttachment) =>
                setSummary((prev) => (prev && prev.tracked ? { ...prev, gateAttachment } : prev))
              }
            />
            {summary.sealed ? (
              <ReceiptVerifier
                issueKey={summary.issueKey}
                compact
                busy={busy}
                onAnnounce={announce}
                onVerified={(result) => handleGatesUpdated(result.gates)}
              />
            ) : null}
          </div>

          {/* Row 4: Action Footer */}
          <div className="prr-item-row-actions">
            <button
              type="button"
              className="prr-btn prr-btn-primary"
              onClick={() => void navigateToWorkbench(hostContext.projectKey, summary.issueKey)}
            >
              <PrrIcon name="link-external" label="" />
              Open Full Redaction Workbench
            </button>

            {rovoAvailable ? (
              <span className="prr-ask-group">
                <button
                  type="button"
                  className="prr-btn"
                  data-testid="issue-panel-rovo-btn"
                  disabled={busy}
                  aria-describedby="prr-issue-ask-disclaimer"
                  onClick={() => void handleOpenRovo()}
                >
                  <PrrIcon name="ai-agent" label="Public Records Officer" />
                  Review with Public Records Officer
                </button>
                <span id="prr-issue-ask-disclaimer" className="prr-ask-disclaimer" data-testid="ai-disclaimer-issue-panel">
                  {AI_DISCLAIMER}
                </span>
              </span>
            ) : null}
          </div>
        </section>
      )}
    </main>
  );
}
