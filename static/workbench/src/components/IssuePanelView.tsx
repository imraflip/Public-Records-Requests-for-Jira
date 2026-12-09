/**
 * Compact Single-Column Jira Issue Panel (`jira:issuePanel`).
 *
 * Security boundary: Calls ONLY `getCaseSummary` (BROWSE permission tier,
 * zero record text, zero quotes). Never calls `getCaseBundle`.
 */
import React, { useCallback, useEffect, useState } from 'react';
import {
  navigateToWorkbench,
  prrApi,
  type HostContext
} from '../api/bridgeClient';
import type { CaseSummaryResponse } from '../types/contracts';
import { PrrIcon } from './Icons';
import {
  clockPillClass,
  formatClockPillText,
  formatStatusLabel,
  statusLozengeClass
} from './LedgerHeader';

export interface IssuePanelViewProps {
  hostContext: HostContext;
}

export function IssuePanelView({ hostContext }: IssuePanelViewProps): React.ReactElement {
  const issueKey = hostContext.issueKey;
  const [summary, setSummary] = useState<CaseSummaryResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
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

  const handleRecheckGates = async (): Promise<void> => {
    if (!issueKey || !summary || !summary.tracked) return;
    setBusy(true);
    setErrorMessage(null);
    const res = await prrApi.simulateClosureGate(issueKey);
    setBusy(false);
    if (!res.ok) {
      setErrorMessage(res.message);
      return;
    }
    setSummary((prev) => (prev && prev.tracked ? { ...prev, gates: res.data } : prev));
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
      {errorMessage ? (
        <div className="prr-banner prr-banner-danger" role="alert" style={{ marginBottom: 12 }}>
          <div className="prr-banner-content">
            <PrrIcon name="error" label="" />
            <span>{errorMessage}</span>
          </div>
        </div>
      ) : null}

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

          {/* Row 3: 6-Gate Closure Summary */}
          <div
            className={`prr-banner ${summary.gates.passed ? 'prr-banner-success' : 'prr-banner-danger'}`}
            style={{ flexDirection: 'column', alignItems: 'stretch' }}
          >
            <div className="prr-header-row">
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 700 }}>
                <PrrIcon
                  name={summary.gates.passed ? 'lock-unlocked' : 'lock-locked'}
                  label={summary.gates.passed ? 'Closure gate passed' : 'Closure gate locked'}
                />
                {summary.gates.passed
                  ? 'Closure Gate: PASS (6/6)'
                  : `Closure Gate: BLOCKED (${summary.gates.gates.filter((g) => g.passed).length}/6 passed)`}
              </span>
              <button
                type="button"
                className="prr-btn prr-btn-sm"
                disabled={busy}
                onClick={() => void handleRecheckGates()}
              >
                <PrrIcon name="refresh" label="" />
                Re-check
              </button>
            </div>

            {!summary.gates.passed ? (
              <ul className="prr-issue-gate-list">
                {summary.gates.gates
                  .filter((g) => !g.passed)
                  .map((g) => (
                    <li key={g.id}>
                      <strong className="prr-mono">{g.id}:</strong> {g.reason}
                    </li>
                  ))}
              </ul>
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
          </div>
        </section>
      )}
    </main>
  );
}
