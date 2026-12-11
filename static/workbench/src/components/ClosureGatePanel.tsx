/**
 * Live Closure Gate Simulator plus the Jira Transition Helper.
 *
 * The simulator evaluates the same six gates the workflow validator enforces.
 * The helper runs a real Jira transition as the signed-in user, so a transition
 * guarded by the validator shows Jira's own rejection message here verbatim.
 * Shared by the Workbench and the compact Issue Panel.
 */
import React, { useEffect, useRef, useState } from 'react';
import { prrApi } from '../api/bridgeClient';
import type { ClosureGateEvaluation, ExecuteTransitionResult, GateAttachment, IssueTransition } from '../types/contracts';
import { GateAttachmentNotice } from './GateAttachmentNotice';
import { PrrIcon } from './Icons';

export type AnnounceTone = 'success' | 'info' | 'warning' | 'danger';

export interface ClosureGatePanelProps {
  issueKey: string;
  gates: ClosureGateEvaluation;
  /** Shows the Jira Transition Helper (editors only). */
  canTransition: boolean;
  compact?: boolean;
  busy?: boolean;
  onGatesUpdated: (gates: ClosureGateEvaluation) => void;
  onAnnounce: (text: string, tone: AnnounceTone) => void;
  onTransitionExecuted?: (result: ExecuteTransitionResult) => void | Promise<void>;
  /** Whether Jira is known to run the gate in this project; absent means unknown (no notice). */
  gateAttachment?: GateAttachment;
  /** Jira administrators see the attach and remove actions. */
  canManageGate?: boolean;
  onGateAttachmentChanged?: (gate: GateAttachment) => void;
}

const GATE_LABELS: Record<string, string> = {
  RECORDS_OR_DETERMINATION: 'Records or determination',
  PII_RADAR_RESOLVED: 'PII Radar resolved',
  PROPOSALS_DECIDED: 'Proposals decided',
  CONFLICTS_ACKNOWLEDGED: 'Conflicts acknowledged',
  NO_ACTIVE_HOLD: 'No active hold',
  RECEIPT_SEALED_AND_VALID: 'Receipt sealed and valid'
};

/**
 * Keyed by issue key, so switching cases remounts the panel: loaded
 * transitions, the selected transition and any rejection or error banner
 * always belong to the case on screen.
 */
export function ClosureGatePanel(props: ClosureGatePanelProps): React.ReactElement {
  return <ClosureGatePanelBody key={props.issueKey} {...props} />;
}

function ClosureGatePanelBody({
  issueKey,
  gates,
  canTransition,
  compact = false,
  busy = false,
  onGatesUpdated,
  onAnnounce,
  onTransitionExecuted,
  gateAttachment,
  canManageGate = false,
  onGateAttachmentChanged
}: ClosureGatePanelProps): React.ReactElement {
  const [gate, setGate] = useState<GateAttachment | undefined>(gateAttachment);
  useEffect(() => {
    setGate(gateAttachment);
  }, [gateAttachment]);
  const updateGate = (next: GateAttachment): void => {
    setGate(next);
    onGateAttachmentChanged?.(next);
  };
  const [simulating, setSimulating] = useState(false);
  const [transitions, setTransitions] = useState<IssueTransition[] | null>(null);
  const [selectedTransition, setSelectedTransition] = useState('');
  const [loadingTransitions, setLoadingTransitions] = useState(false);
  const [runningTransition, setRunningTransition] = useState(false);
  const [rejection, setRejection] = useState<string[] | null>(null);
  const [helperError, setHelperError] = useState<string | null>(null);
  // False once this case's panel is gone: late responses for it are dropped
  // rather than applied to whichever case is now on screen.
  const liveRef = useRef(true);
  useEffect(() => {
    liveRef.current = true;
    return () => {
      liveRef.current = false;
    };
  }, []);

  const passedCount = gates.gates.filter((g) => g.passed).length;
  const working = busy || simulating || loadingTransitions || runningTransition;
  const idPrefix = compact ? 'prr-gate-compact' : 'prr-gate';

  const handleSimulate = async (): Promise<void> => {
    setSimulating(true);
    const res = await prrApi.simulateClosureGate(issueKey);
    if (!liveRef.current) return;
    setSimulating(false);
    if (!res.ok) {
      onAnnounce(res.message, 'danger');
      return;
    }
    onGatesUpdated(res.data);
    onAnnounce(
      res.data.passed
        ? 'Closure gate simulation: all 6 gates pass. Jira will allow the guarded transition.'
        : `Closure gate simulation: blocked. ${res.data.blockingSummary}`,
      res.data.passed ? 'success' : 'info'
    );
  };

  const handleLoadTransitions = async (): Promise<void> => {
    setLoadingTransitions(true);
    setHelperError(null);
    const res = await prrApi.listIssueTransitions(issueKey);
    if (!liveRef.current) return;
    setLoadingTransitions(false);
    if (!res.ok) {
      setHelperError(res.message);
      return;
    }
    setTransitions(res.data.transitions);
    setSelectedTransition(res.data.transitions[0]?.id ?? '');
    onAnnounce(
      res.data.transitions.length === 0
        ? `No Jira transitions are available for ${issueKey} right now.`
        : `Loaded ${res.data.transitions.length} Jira transition${res.data.transitions.length === 1 ? '' : 's'} for ${issueKey}.`,
      'info'
    );
  };

  const handleRunTransition = async (): Promise<void> => {
    const target = transitions?.find((t) => t.id === selectedTransition);
    if (!target) return;
    setRunningTransition(true);
    setRejection(null);
    setHelperError(null);
    const res = await prrApi.executeIssueTransition({ issueKey, transitionId: target.id });
    if (!liveRef.current) {
      // The officer switched cases mid-request. The Jira transition is real, so
      // report its outcome by issue key, but leave the new case's view alone.
      onAnnounce(
        res.ok
          ? `Jira moved ${issueKey} through “${target.name}”. Reopen ${issueKey} to see its current status.`
          : `Jira did not move ${issueKey} through “${target.name}”: ${res.message}`,
        res.ok ? 'info' : 'danger'
      );
      return;
    }
    setRunningTransition(false);
    if (!res.ok) {
      const messages = Array.isArray(res.details?.messages)
        ? (res.details.messages as unknown[]).filter((m): m is string => typeof m === 'string')
        : [];
      if (res.errorCode === 'JIRA_TRANSITION_REJECTED') {
        setRejection(messages.length > 0 ? messages : [res.message]);
        onAnnounce(`Jira blocked “${target.name}”: ${messages.join(' ') || res.message}`, 'danger');
      } else {
        setHelperError(res.message);
        onAnnounce(res.message, 'danger');
      }
      return;
    }
    setTransitions(null);
    setSelectedTransition('');
    if (res.data.gateAttachment !== undefined) updateGate(res.data.gateAttachment);
    onAnnounce(
      `Jira moved ${issueKey} through “${target.name}” to ${target.toStatusName || 'the next status'}.` +
        (res.data.caseStatus === 'CLOSED' ? ' The released case is now closed.' : ''),
      'success'
    );
    await onTransitionExecuted?.(res.data);
  };

  return (
    <div className={`prr-gate-panel${compact ? ' prr-gate-panel-compact' : ''}`} data-testid={compact ? 'closure-gate-panel-compact' : 'closure-gate-panel'}>
      <div className="prr-header-row">
        <div>
          <strong id={`${idPrefix}-heading`}>
            {gates.passed
              ? 'All 6 closure gates pass'
              : gates.preReleasePassed
                ? 'Pre-release gates pass (5/6) · awaiting the sealed receipt'
                : `Closure gate blocked (${passedCount}/6 pass)`}
          </strong>
          {gates.blockingSummary ? <div className="prr-case-subtitle">{gates.blockingSummary}</div> : null}
        </div>
        <button
          type="button"
          className="prr-btn prr-btn-sm"
          data-testid="run-gate-simulation-btn"
          disabled={working}
          onClick={() => void handleSimulate()}
        >
          <PrrIcon name="refresh" label="" />
          {simulating ? 'Simulating…' : 'Run Simulation'}
        </button>
      </div>

      {gate !== undefined ? (
        <GateAttachmentNotice
          issueKey={issueKey}
          gateAttachment={gate}
          canManageGate={canManageGate}
          compact={compact}
          disabled={working}
          onGateAttachmentChanged={updateGate}
          onAnnounce={onAnnounce}
        />
      ) : null}

      {gate === 'NOT_SEEN' || gate === 'MISSING' ? (
        <strong className="prr-gate-sim-heading" data-testid="gate-sim-heading">
          What Jira will enforce once the gate is attached
        </strong>
      ) : null}

      <ul className="prr-gate-list prr-gate-list-plain" aria-labelledby={`${idPrefix}-heading`}>
        {gates.gates.map((gate, idx) => (
          <li key={gate.id} className="prr-gate-card" data-passed={gate.passed ? 'true' : 'false'}>
            <PrrIcon name={gate.passed ? 'success' : 'error'} label="" />
            <div className="prr-gate-text">
              <span className="prr-gate-title">
                <span className={`prr-gate-status ${gate.passed ? 'prr-gate-status-pass' : 'prr-gate-status-fail'}`}>
                  {gate.passed ? 'Pass' : 'Blocked'}
                </span>
                <span>
                  Gate {idx + 1} · {GATE_LABELS[gate.id] ?? gate.id}
                </span>
              </span>
              <span className="prr-gate-reason">{gate.reason}</span>
            </div>
          </li>
        ))}
      </ul>

      {canTransition ? (
        <section className="prr-transition-helper" aria-labelledby={`${idPrefix}-transition-heading`}>
          <div className="prr-header-row">
            <strong id={`${idPrefix}-transition-heading`}>Jira Transition Helper</strong>
            <button
              type="button"
              className="prr-btn prr-btn-sm"
              data-testid="load-transitions-btn"
              disabled={working}
              onClick={() => void handleLoadTransitions()}
            >
              <PrrIcon name="arrow-right" label="" />
              {loadingTransitions ? 'Loading…' : transitions ? 'Reload Transitions' : 'Load Transitions'}
            </button>
          </div>
          <p className="prr-field-hint" style={{ margin: 0 }}>
            The Public Records Closure Gate validator must be added to the transition into Done in this project&apos;s
            workflow. Attach it only to transitions into the Done category: it blocks any transition it guards.
          </p>

          {transitions ? (
            transitions.length === 0 ? (
              <p className="prr-case-subtitle" style={{ margin: 0 }}>
                No transitions are available for this issue.
              </p>
            ) : (
              <div className="prr-transition-row">
                <label className="prr-field-label" htmlFor={`${idPrefix}-transition-select`}>
                  Transition
                </label>
                <select
                  id={`${idPrefix}-transition-select`}
                  className="prr-select"
                  value={selectedTransition}
                  disabled={working}
                  onChange={(e) => setSelectedTransition(e.target.value)}
                >
                  {transitions.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                      {t.toStatusName ? ` → ${t.toStatusName}` : ''}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="prr-btn prr-btn-sm prr-btn-primary"
                  data-testid="run-transition-btn"
                  disabled={working || selectedTransition === ''}
                  onClick={() => void handleRunTransition()}
                >
                  <PrrIcon name="arrow-right" label="" />
                  {runningTransition ? 'Running…' : 'Run Transition'}
                </button>
              </div>
            )
          ) : null}

          {rejection ? (
            <div className="prr-banner prr-banner-danger" role="alert" data-testid="transition-rejected">
              <div className="prr-banner-content">
                <PrrIcon name="lock-locked" label="Closure gate locked" />
                <div>
                  <strong>Jira blocked the transition:</strong>
                  <ul className="prr-issue-gate-list">
                    {rejection.map((m, i) => (
                      <li key={i}>{m}</li>
                    ))}
                  </ul>
                </div>
              </div>
            </div>
          ) : null}
          {helperError ? (
            <div className="prr-banner prr-banner-danger" role="alert">
              <div className="prr-banner-content">
                <PrrIcon name="error" label="" />
                <span>{helperError}</span>
              </div>
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
