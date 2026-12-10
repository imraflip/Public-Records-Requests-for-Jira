import React, { useMemo, useState } from 'react';
import type {
  CaseBundleView,
  ExemptionCode,
  HumanDecision
} from '../types/contracts';
import {
  EXEMPTION_CATALOG,
  MIN_RATIONALE_LENGTH,
  getExemptionTitle
} from '../types/contracts';
import { checkClientQuoteLeak, collectSensitiveQuotes } from '../utils/redactionProjection';
import { PrrIcon } from './Icons';

export type ComplianceTabId = 'vaughn' | 'conflicts' | 'clock' | 'gates';

export interface ComplianceTabsProps {
  bundle: CaseBundleView;
  userDisplayNames: Readonly<Record<string, string>>;
  readOnly: boolean;
  busy: boolean;
  hiddenOnNarrow: boolean;
  onJumpToParagraph: (recordId: string, paragraphId: string) => void;
  onViewPrecedentCase?: (issueKey: string) => void;
  onPauseHold: (reason: string) => Promise<boolean>;
  onResumeHold: () => Promise<boolean>;
  onGrantExtension: (addedBusinessDays: number, statutoryBasis: string) => Promise<boolean>;
  onSignNoResponsiveRecords: (rationale: string) => Promise<boolean>;
  onSimulateGates: () => Promise<void>;
}

function formatOfficerName(
  accountId: string | undefined,
  userDisplayNames: Readonly<Record<string, string>>
): string {
  if (!accountId) return 'an officer';
  return userDisplayNames[accountId] ?? 'an officer';
}

export function ComplianceTabs({
  bundle,
  userDisplayNames,
  readOnly,
  busy,
  hiddenOnNarrow,
  onJumpToParagraph,
  onViewPrecedentCase,
  onPauseHold,
  onResumeHold,
  onGrantExtension,
  onSignNoResponsiveRecords,
  onSimulateGates
}: ComplianceTabsProps): React.ReactElement {
  const [activeTab, setActiveTab] = useState<ComplianceTabId>('vaughn');
  const [decisionFilter, setDecisionFilter] = useState<'ALL' | HumanDecision>('ALL');
  const [codeFilter, setCodeFilter] = useState<'ALL' | ExemptionCode>('ALL');
  const [sortBy, setSortBy] = useState<'paragraph' | 'code'>('paragraph');

  const [holdReason, setHoldReason] = useState('');
  const [extDays, setExtDays] = useState(10);
  const [extBasis, setExtBasis] = useState('');
  const [noRecRationale, setNoRecRationale] = useState('');

  const recordTitleMap = useMemo(
    () => new Map(bundle.records.map((r) => [r.recordId, r.title])),
    [bundle.records]
  );

  const sensitiveQuotes = useMemo(
    () => collectSensitiveQuotes(bundle.redactions, bundle.findings),
    [bundle.redactions, bundle.findings]
  );

  const vaughnRedactions = useMemo(
    () => bundle.redactions.filter((r) => r.humanDecision !== 'SUPERSEDED'),
    [bundle.redactions]
  );

  const filteredRedactions = useMemo(() => {
    const list = vaughnRedactions.filter(
      (r) =>
        (decisionFilter === 'ALL' || r.humanDecision === decisionFilter) &&
        (codeFilter === 'ALL' || r.exemptionCode === codeFilter)
    );
    return [...list].sort((a, b) => {
      if (sortBy === 'code') {
        return a.exemptionCode.localeCompare(b.exemptionCode) || a.paragraphId.localeCompare(b.paragraphId);
      }
      return a.recordId.localeCompare(b.recordId) || a.paragraphId.localeCompare(b.paragraphId);
    });
  }, [vaughnRedactions, decisionFilter, codeFilter, sortBy]);

  const openHold = bundle.case.holds.find((h) => h.resumedOn === null) ?? null;
  const sortedConflicts = useMemo(() => {
    return [...bundle.conflicts].sort((a, b) => {
      if (a.status !== b.status) return a.status === 'ACTIVE' ? -1 : 1;
      if (a.acknowledged !== b.acknowledged) return a.acknowledged ? 1 : -1;
      return a.recordId.localeCompare(b.recordId) || a.paragraphId.localeCompare(b.paragraphId);
    });
  }, [bundle.conflicts]);
  const activeConflictsCount = bundle.conflicts.filter((c) => c.status === 'ACTIVE').length;
  const unacknowledgedConflictsCount = bundle.conflicts.filter(
    (c) => c.status === 'ACTIVE' && !c.acknowledged
  ).length;
  const holdLeak = checkClientQuoteLeak(holdReason, sensitiveQuotes);
  const extLeak = checkClientQuoteLeak(extBasis, sensitiveQuotes);
  const noRecLeak = checkClientQuoteLeak(noRecRationale, sensitiveQuotes);

  const handlePauseHold = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    const ok = await onPauseHold(holdReason.trim());
    if (ok) setHoldReason('');
  };

  const handleGrantExtension = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    const ok = await onGrantExtension(extDays, extBasis.trim());
    if (ok) {
      setExtBasis('');
      setExtDays(10);
    }
  };

  const handleSignNoRecords = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    const ok = await onSignNoResponsiveRecords(noRecRationale.trim());
    if (ok) setNoRecRationale('');
  };

  return (
    <section
      className="prr-compliance-section"
      data-hidden-narrow={hiddenOnNarrow ? 'true' : 'false'}
      aria-label="Compliance Ledger Details"
    >
      <div className="prr-tab-bar" role="tablist" aria-label="Compliance Ledger Sections">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'vaughn'}
          className="prr-tab-btn"
          onClick={() => setActiveTab('vaughn')}
        >
          <PrrIcon name="list-checklist" label="" />
          Vaughn Exemption Log ({vaughnRedactions.length})
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'conflicts'}
          className="prr-tab-btn"
          data-testid="tab-precedent-conflicts"
          onClick={() => setActiveTab('conflicts')}
        >
          <PrrIcon name="warning" label="" />
          Precedent Conflicts ({activeConflictsCount})
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'clock'}
          className="prr-tab-btn"
          onClick={() => setActiveTab('clock')}
        >
          <PrrIcon name="clock" label="" />
          Statutory Clock &amp; Holds
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'gates'}
          className="prr-tab-btn"
          onClick={() => setActiveTab('gates')}
        >
          <PrrIcon name={bundle.gates.passed ? 'lock-unlocked' : 'lock-locked'} label="" />
          Closure Gate Summary ({bundle.gates.gates.filter((g) => g.passed).length}/6)
        </button>
      </div>

      {/* Tab 1: Vaughn Exemption Log */}
      {activeTab === 'vaughn' ? (
        <div className="prr-tab-panel" role="tabpanel" aria-label="Vaughn Exemption Log">
          <div className="prr-header-row">
            <div className="prr-header-left">
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <span className="prr-field-label">Decision:</span>
                <select
                  className="prr-select"
                  style={{ width: 'auto' }}
                  value={decisionFilter}
                  onChange={(e) => setDecisionFilter(e.target.value as 'ALL' | HumanDecision)}
                >
                  <option value="ALL">All ({vaughnRedactions.length})</option>
                  <option value="UPHELD">
                    Upheld ({vaughnRedactions.filter((r) => r.humanDecision === 'UPHELD').length})
                  </option>
                  <option value="PENDING">
                    Pending ({vaughnRedactions.filter((r) => r.humanDecision === 'PENDING').length})
                  </option>
                  <option value="REJECTED">
                    Rejected ({vaughnRedactions.filter((r) => r.humanDecision === 'REJECTED').length})
                  </option>
                </select>
              </label>

              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <span className="prr-field-label">Exemption:</span>
                <select
                  className="prr-select"
                  style={{ width: 'auto' }}
                  value={codeFilter}
                  onChange={(e) => setCodeFilter(e.target.value as 'ALL' | ExemptionCode)}
                >
                  <option value="ALL">All Codes</option>
                  {EXEMPTION_CATALOG.map((ex) => (
                    <option key={ex.code} value={ex.code}>
                      {ex.code}
                    </option>
                  ))}
                </select>
              </label>

              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <span className="prr-field-label">Sort:</span>
                <select
                  className="prr-select"
                  style={{ width: 'auto' }}
                  value={sortBy}
                  onChange={(e) => setSortBy(e.target.value as 'paragraph' | 'code')}
                >
                  <option value="paragraph">Record &amp; Paragraph</option>
                  <option value="code">Exemption Code</option>
                </select>
              </label>
            </div>
            <span className="prr-case-subtitle">
              Vaughn index records legal bases and harm rationales without disclosing withheld text.
            </span>
          </div>

          {filteredRedactions.length === 0 ? (
            <p className="prr-case-subtitle">No exemption determinations match the current filter.</p>
          ) : (
            <div className="prr-table-wrap">
              <table className="prr-table">
                <thead>
                  <tr>
                    <th>Record</th>
                    <th>Paragraph</th>
                    <th>Exemption</th>
                    <th>Legal Harm Rationale</th>
                    <th>Source</th>
                    <th>Decision</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredRedactions.map((item) => (
                    <tr key={item.id}>
                      <td>{recordTitleMap.get(item.recordId) ?? item.recordId}</td>
                      <td>
                        <button
                          type="button"
                          className="prr-paragraph-anchor"
                          onClick={() => onJumpToParagraph(item.recordId, item.paragraphId)}
                        >
                          {item.paragraphId}
                        </button>
                      </td>
                      <td>
                        <span className="prr-lozenge prr-lozenge-neutral prr-mono">
                          {item.exemptionCode}
                        </span>
                        <div className="prr-case-subtitle">{getExemptionTitle(item.exemptionCode)}</div>
                      </td>
                      <td>
                        <div>{item.rationale}</div>
                        {item.decisionNote ? (
                          <div className="prr-case-subtitle">Note: {item.decisionNote}</div>
                        ) : null}
                      </td>
                      <td>
                        <span className="prr-case-subtitle">{item.source.replace(/_/g, ' ')}</span>
                      </td>
                      <td>
                        <span
                          className={
                            item.humanDecision === 'UPHELD'
                              ? 'prr-lozenge prr-lozenge-danger'
                              : item.humanDecision === 'PENDING'
                                ? 'prr-lozenge prr-lozenge-discovery'
                                : 'prr-lozenge prr-lozenge-neutral'
                          }
                        >
                          {item.humanDecision}
                        </span>
                        {item.decidedAt ? (
                          <div className="prr-case-subtitle">
                            {item.decidedAt.slice(0, 10)}
                          </div>
                        ) : null}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ) : null}

      {/* Tab 2: Cross-Case Precedent Conflicts */}
      {activeTab === 'conflicts' ? (
        <div
          className="prr-tab-panel"
          role="tabpanel"
          data-testid="precedent-conflicts-panel"
          aria-label="Precedent Conflicts"
        >
          <div className="prr-header-row">
            <div>
              <strong>
                Cross-Case Precedent Conflicts ({activeConflictsCount} active,{' '}
                {unacknowledgedConflictsCount} awaiting acknowledgment)
              </strong>
              <div className="prr-case-subtitle">
                Every active Public-Domain Waiver or Exemption Consistency warning across all
                records in this case must be resolved or acknowledged by an officer before release.
              </div>
            </div>
          </div>

          {sortedConflicts.length === 0 ? (
            <p className="prr-case-subtitle">
              No cross-case precedent conflicts detected across the records in this case.
            </p>
          ) : (
            <div className="prr-table-wrap">
              <table className="prr-table">
                <thead>
                  <tr>
                    <th>Type</th>
                    <th>Record &amp; Paragraph</th>
                    <th>Prior Precedent</th>
                    <th>Status</th>
                    <th>Officer Acknowledgment</th>
                  </tr>
                </thead>
                <tbody>
                  {sortedConflicts.map((conflict) => {
                    const isWaiver = conflict.type === 'WAIVER_WARNING';
                    return (
                      <tr key={conflict.id}>
                        <td>
                          <span
                            className={`prr-lozenge ${
                              isWaiver ? 'prr-lozenge-danger' : 'prr-lozenge-warning'
                            }`}
                          >
                            <PrrIcon
                              name={isWaiver ? 'error' : 'warning'}
                              label={isWaiver ? 'Waiver warning' : 'Precedent warning'}
                            />
                            {isWaiver
                              ? 'Public-Domain Waiver Warning'
                              : 'Exemption Consistency Conflict'}
                          </span>
                        </td>
                        <td>
                          <div>{recordTitleMap.get(conflict.recordId) ?? conflict.recordId}</div>
                          <button
                            type="button"
                            className="prr-paragraph-anchor"
                            onClick={() =>
                              onJumpToParagraph(conflict.recordId, conflict.paragraphId)
                            }
                          >
                            Jump to {conflict.paragraphId}
                          </button>
                        </td>
                        <td>
                          {onViewPrecedentCase ? (
                            <button
                              type="button"
                              className="prr-btn prr-btn-sm prr-btn-subtle"
                              onClick={() => onViewPrecedentCase(conflict.precedentCaseKey)}
                            >
                              <span className="prr-mono">{conflict.precedentCaseKey}</span>
                            </button>
                          ) : (
                            <span className="prr-mono">{conflict.precedentCaseKey}</span>
                          )}
                          {conflict.precedentExemptionCode ? (
                            <div className="prr-case-subtitle">
                              Prior exemption:{' '}
                              <span className="prr-mono">{conflict.precedentExemptionCode}</span>
                            </div>
                          ) : (
                            <div className="prr-case-subtitle">Previously released unredacted</div>
                          )}
                        </td>
                        <td>
                          <span
                            className={`prr-lozenge ${
                              conflict.status === 'ACTIVE'
                                ? conflict.acknowledged
                                  ? 'prr-lozenge-info'
                                  : 'prr-lozenge-danger'
                                : 'prr-lozenge-success'
                            }`}
                          >
                            {conflict.status}
                          </span>
                        </td>
                        <td>
                          {conflict.acknowledged ? (
                            <div>
                              <span className="prr-lozenge prr-lozenge-success">Acknowledged</span>
                              <div className="prr-case-subtitle">
                                Acknowledged by{' '}
                                {formatOfficerName(conflict.acknowledgedBy, userDisplayNames)}
                                {conflict.acknowledgmentNote ? `: ${conflict.acknowledgmentNote}` : ''}
                              </div>
                            </div>
                          ) : conflict.status === 'ACTIVE' ? (
                            <button
                              type="button"
                              className="prr-btn prr-btn-sm"
                              onClick={() =>
                                onJumpToParagraph(conflict.recordId, conflict.paragraphId)
                              }
                            >
                              Review in {conflict.paragraphId}
                            </button>
                          ) : (
                            <span className="prr-case-subtitle">Resolved via redaction alignment</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ) : null}

      {/* Tab 3: Statutory Clock & Holds */}
      {activeTab === 'clock' ? (
        <div className="prr-tab-panel" role="tabpanel" aria-label="Statutory Clock and Holds">
          <div className="prr-kpi-grid">
            <div className="prr-kpi-card">
              <span className="prr-kpi-label">Received On</span>
              <span className="prr-kpi-value prr-mono">{bundle.clock.receivedOn}</span>
              <span className="prr-case-subtitle">Zone: {bundle.case.timeZone}</span>
            </div>
            <div className="prr-kpi-card">
              <span className="prr-kpi-label">Allowed Business Days</span>
              <span className="prr-kpi-value">{bundle.clock.totalAllowedBusinessDays}d</span>
              <span className="prr-case-subtitle">
                Base {bundle.clock.baseBusinessDays}d + Ext {bundle.clock.extensionBusinessDays}d
              </span>
            </div>
            <div className="prr-kpi-card">
              <span className="prr-kpi-label">Elapsed / Paused</span>
              <span className="prr-kpi-value">
                {bundle.clock.elapsedBusinessDays}d / {bundle.clock.pausedBusinessDays}d
              </span>
              <span className="prr-case-subtitle">As of {bundle.clock.asOfDate}</span>
            </div>
            <div className="prr-kpi-card">
              <span className="prr-kpi-label">Effective Due Date</span>
              <span className="prr-kpi-value prr-mono">{bundle.clock.effectiveDueDate}</span>
              <span className="prr-case-subtitle">
                Remaining: {bundle.clock.remainingBusinessDays}{' '}
                {Math.abs(bundle.clock.remainingBusinessDays) === 1 ? 'business day' : 'business days'}
              </span>
            </div>
          </div>

          <div className="prr-two-col">
            {/* Clarification Hold Control */}
            <div className="prr-inline-form">
              <strong>
                <PrrIcon name={openHold ? 'video-play' : 'video-pause'} label="" /> Clarification
                Hold
              </strong>
              {openHold ? (
                <>
                  <div className="prr-banner prr-banner-info">
                    <span>
                      Active hold started <strong className="prr-mono">{openHold.startedOn}</strong>
                      : {openHold.reason}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="prr-btn prr-btn-primary"
                    disabled={readOnly || busy}
                    onClick={() => void onResumeHold()}
                  >
                    <PrrIcon name="video-play" label="" />
                    Resume Statutory Clock
                  </button>
                </>
              ) : (
                <form onSubmit={handlePauseHold} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div className="prr-field">
                    <label className="prr-field-label" htmlFor="prr-hold-reason">
                      Hold Reason (pauses statutory business-day counter)
                    </label>
                    <input
                      id="prr-hold-reason"
                      className="prr-input"
                      type="text"
                      value={holdReason}
                      onChange={(e) => setHoldReason(e.target.value)}
                      placeholder="e.g., Awaiting requester clarification of date range or custodian scope"
                      disabled={readOnly || busy}
                      required
                    />
                    {holdLeak.leaked ? (
                      <div className="prr-field-warning" role="alert">
                        Warning: Hold reason must not reproduce a redacted quote.
                      </div>
                    ) : null}
                  </div>
                  <button
                    type="submit"
                    className="prr-btn"
                    disabled={readOnly || busy || holdReason.trim().length === 0 || holdLeak.leaked}
                  >
                    <PrrIcon name="video-pause" label="" />
                    Pause Clock (Clarification Hold)
                  </button>
                </form>
              )}
            </div>

            {/* Statutory Extension Control */}
            <form className="prr-inline-form" onSubmit={handleGrantExtension}>
              <strong>
                <PrrIcon name="calendar" label="" /> Grant Statutory Extension
              </strong>
              <div className="prr-field">
                <label className="prr-field-label" htmlFor="prr-ext-days">
                  Additional Business Days (1–60)
                </label>
                <input
                  id="prr-ext-days"
                  className="prr-input"
                  type="number"
                  min={1}
                  max={60}
                  value={extDays}
                  onChange={(e) => setExtDays(Number(e.target.value))}
                  disabled={readOnly || busy}
                  required
                />
              </div>
              <div className="prr-field">
                <label className="prr-field-label" htmlFor="prr-ext-basis">
                  Statutory Basis (min {MIN_RATIONALE_LENGTH} characters)
                </label>
                <input
                  id="prr-ext-basis"
                  className="prr-input"
                  type="text"
                  value={extBasis}
                  onChange={(e) => setExtBasis(e.target.value)}
                  placeholder="e.g., Unusual circumstances requiring multi-division record search"
                  disabled={readOnly || busy}
                  required
                />
                <span className="prr-field-hint">
                  {extBasis.trim().length} / {MIN_RATIONALE_LENGTH} min characters
                </span>
                {extLeak.leaked ? (
                  <div className="prr-field-warning" role="alert">
                    Warning: Statutory basis must not reproduce a redacted quote.
                  </div>
                ) : null}
              </div>
              <button
                type="submit"
                className="prr-btn"
                disabled={
                  readOnly ||
                  busy ||
                  extDays < 1 ||
                  extDays > 60 ||
                  extBasis.trim().length < MIN_RATIONALE_LENGTH ||
                  extLeak.leaked
                }
              >
                <PrrIcon name="add" label="" />
                Record Statutory Extension
              </button>
            </form>
          </div>

          {/* Immutable Audit Trail of Holds & Extensions */}
          <div className="prr-two-col">
            <div>
              <h3 className="prr-pane-title" style={{ marginBottom: 8 }}>
                Hold History ({bundle.case.holds.length})
              </h3>
              {bundle.case.holds.length === 0 ? (
                <p className="prr-case-subtitle">No clarification holds recorded.</p>
              ) : (
                <ul className="prr-issue-gate-list">
                  {bundle.case.holds.map((h) => (
                    <li key={h.id}>
                      <span className="prr-mono">{h.startedOn}</span> →{' '}
                      <span className="prr-mono">{h.resumedOn ?? 'OPEN'}</span>: {h.reason}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div>
              <h3 className="prr-pane-title" style={{ marginBottom: 8 }}>
                Statutory Extensions ({bundle.case.extensions.length})
              </h3>
              {bundle.case.extensions.length === 0 ? (
                <p className="prr-case-subtitle">No statutory extensions granted.</p>
              ) : (
                <ul className="prr-issue-gate-list">
                  {bundle.case.extensions.map((ext) => (
                    <li key={ext.id}>
                      <strong>
                        +{ext.addedBusinessDays}{' '}
                        {ext.addedBusinessDays === 1 ? 'business day' : 'business days'}
                      </strong>{' '}
                      on <span className="prr-mono">{ext.grantedOn}</span>: {ext.statutoryBasis}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>
      ) : null}

      {/* Tab 3: Closure Gate Summary */}
      {activeTab === 'gates' ? (
        <div className="prr-tab-panel" role="tabpanel" aria-label="Closure Gate Summary">
          <div className="prr-header-row">
            <div>
              <strong>
                {bundle.gates.passed
                  ? 'All 6 Statutory Closure Gates Passed'
                  : bundle.gates.preReleasePassed
                    ? 'Pre-Release Gates (1–5) Passed · Awaiting Final Seal'
                    : 'Closure Gate Blocked'}
              </strong>
              {bundle.gates.blockingSummary ? (
                <div className="prr-case-subtitle">{bundle.gates.blockingSummary}</div>
              ) : null}
            </div>

            <button
              type="button"
              className="prr-btn prr-btn-sm"
              disabled={busy}
              onClick={() => void onSimulateGates()}
            >
              <PrrIcon name="refresh" label="" />
              Re-check Closure Gates
            </button>
          </div>

          <div className="prr-gate-list">
            {bundle.gates.gates.map((gate, idx) => (
              <div
                key={gate.id}
                className="prr-gate-card"
                data-passed={gate.passed ? 'true' : 'false'}
              >
                <PrrIcon
                  name={gate.passed ? 'success' : 'error'}
                  label={gate.passed ? 'Compliance check passed' : 'Gate blocked'}
                />
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                  <strong className="prr-mono" style={{ fontSize: 12 }}>
                    Gate {idx + 1}: {gate.id}
                  </strong>
                  <span style={{ fontSize: 12 }}>{gate.reason}</span>
                </div>
              </div>
            ))}
          </div>

          {/* Sign No Responsive Records Determination (when 0 records ingested) */}
          {bundle.records.length === 0 ? (
            <div className="prr-inline-form">
              <strong>No Responsive Records Determination</strong>
              {bundle.case.noResponsiveRecordsDetermination?.signed ? (
                <div className="prr-banner prr-banner-success">
                  <span>
                    Signed by{' '}
                    <strong>
                      {formatOfficerName(
                        bundle.case.noResponsiveRecordsDetermination.officerAccountId,
                        userDisplayNames
                      )}
                    </strong>
                    : {bundle.case.noResponsiveRecordsDetermination.rationale}
                  </span>
                </div>
              ) : (
                <form
                  onSubmit={handleSignNoRecords}
                  style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
                >
                  <div className="prr-field">
                    <label className="prr-field-label" htmlFor="prr-no-rec-rationale">
                      Search Certification Rationale (min {MIN_RATIONALE_LENGTH} characters)
                    </label>
                    <textarea
                      id="prr-no-rec-rationale"
                      className="prr-textarea"
                      value={noRecRationale}
                      onChange={(e) => setNoRecRationale(e.target.value)}
                      placeholder="Certify the custodian repositories searched and confirm no responsive records exist..."
                      disabled={readOnly || busy}
                      required
                    />
                    <span className="prr-field-hint">
                      {noRecRationale.trim().length} / {MIN_RATIONALE_LENGTH} min characters
                    </span>
                    {noRecLeak.leaked ? (
                      <div className="prr-field-warning" role="alert">
                        Warning: Rationale must not reproduce sensitive quote text.
                      </div>
                    ) : null}
                  </div>
                  <button
                    type="submit"
                    className="prr-btn prr-btn-primary"
                    disabled={
                      readOnly ||
                      busy ||
                      noRecRationale.trim().length < MIN_RATIONALE_LENGTH ||
                      noRecLeak.leaked
                    }
                  >
                    <PrrIcon name="check-mark" label="" />
                    Sign No Responsive Records Determination
                  </button>
                </form>
              )}
            </div>
          ) : null}

          {/* Read-only Sealed Receipt Summary Card when receipt exists */}
          {bundle.receipt ? (
            <div className="prr-banner prr-banner-success" role="region" aria-label="Sealed Release Receipt">
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <PrrIcon name="status-verified" label="Receipt verified" />
                  <strong>Tamper-Evident SHA-256 Release Receipt (Read-Only)</strong>
                </div>
                <div className="prr-mono" style={{ fontSize: 12, wordBreak: 'break-all' }}>
                  SHA-256: {bundle.receipt.sha256}
                </div>
                <div className="prr-case-subtitle">
                  Sealed At: {bundle.receipt.sealedAt}
                  {bundle.receipt.deliveryChannel
                    ? ` · Delivery Channel: ${bundle.receipt.deliveryChannel}`
                    : ''}
                  {bundle.receipt.deliveryRef ? ` (${bundle.receipt.deliveryRef})` : ''}
                </div>
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
