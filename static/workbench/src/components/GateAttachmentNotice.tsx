/**
 * Tells the officer whether Jira actually enforces the Closure Gate in this
 * project, with the manual setup steps, and lets a Jira administrator attach
 * or remove the validator after reviewing exactly what will change.
 */
import React, { useEffect, useRef, useState } from 'react';
import { prrApi } from '../api/bridgeClient';
import type { GateAttachment, GateAttachPlan } from '../types/contracts';
import { PrrIcon } from './Icons';
import type { AnnounceTone } from './ClosureGatePanel';

export const GATE_NOT_SEEN_TEXT =
  'The Closure Gate has not run in this project yet. Until it is attached to the workflow, Jira cannot block closing this request.';
export const GATE_MISSING_TEXT =
  'Jira closed this issue although the Closure Gate would block it. The validator is not attached to this workflow.';

export const COMPANY_MANAGED_STEPS: readonly string[] = Object.freeze([
  'Open Space settings, then Workflows.',
  'Select Edit workflow next to the workflow for this work type.',
  'Select the transition into Done.',
  'Select Add rule and choose "Public Records Closure Gate".',
  'Select Update workflow.'
]);

export const TEAM_MANAGED_STEPS: readonly string[] = Object.freeze([
  'Open Space settings, then Work types.',
  'Choose the work type used for requests and select Edit workflow.',
  'Select the transition into Done.',
  'Select Add rule and choose "Public Records Closure Gate".',
  'Select Update workflow.'
]);

export interface GateAttachmentNoticeProps {
  issueKey: string;
  gateAttachment: GateAttachment;
  canManageGate: boolean;
  compact: boolean;
  disabled: boolean;
  onGateAttachmentChanged: (gate: GateAttachment) => void;
  onAnnounce: (text: string, tone: AnnounceTone) => void;
}

type Mode = 'attach' | 'remove';

function ManualSteps({ idPrefix }: { idPrefix: string }): React.ReactElement {
  return (
    <div className="prr-gate-steps" data-testid="gate-manual-steps">
      <div>
        <strong id={`${idPrefix}-cm`}>Company-managed project</strong>
        <ol aria-labelledby={`${idPrefix}-cm`}>
          {COMPANY_MANAGED_STEPS.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ol>
      </div>
      <div>
        <strong id={`${idPrefix}-tm`}>Team-managed project</strong>
        <ol aria-labelledby={`${idPrefix}-tm`}>
          {TEAM_MANAGED_STEPS.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ol>
      </div>
    </div>
  );
}

export function GateAttachmentNotice({
  issueKey,
  gateAttachment,
  canManageGate,
  compact,
  disabled,
  onGateAttachmentChanged,
  onAnnounce
}: GateAttachmentNoticeProps): React.ReactElement | null {
  const [stepsOpen, setStepsOpen] = useState(false);
  const [plan, setPlan] = useState<GateAttachPlan | null>(null);
  const [mode, setMode] = useState<Mode | null>(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<{ message: string; reasons: string[] } | null>(null);
  const liveRef = useRef(true);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const idPrefix = compact ? 'prr-gate-notice-compact' : 'prr-gate-notice';

  useEffect(() => {
    liveRef.current = true;
    return () => {
      liveRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (mode === null) return;
    cancelRef.current?.focus();
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !working) setMode(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mode, working]);

  const openReview = async (next: Mode): Promise<void> => {
    setWorking(true);
    setError(null);
    const res = await prrApi.getGateAttachPlan(issueKey);
    if (!liveRef.current) return;
    setWorking(false);
    if (!res.ok) {
      setError({ message: res.message, reasons: [] });
      setStepsOpen(true);
      return;
    }
    setPlan(res.data);
    if (next === 'attach' && !res.data.attachable && res.data.blockedReason !== null) {
      setError({ message: `The app cannot attach the gate here: ${res.data.blockedReason}`, reasons: [] });
      setStepsOpen(true);
      return;
    }
    setMode(next);
  };

  const confirm = async (): Promise<void> => {
    if (plan === null || mode === null) return;
    setWorking(true);
    setError(null);
    const payload = {
      issueKey,
      workflowId: plan.workflow.id,
      versionId: plan.workflow.versionId,
      versionNumber: plan.workflow.versionNumber
    };
    const res = mode === 'attach' ? await prrApi.attachClosureGate(payload) : await prrApi.removeClosureGate(payload);
    if (!liveRef.current) return;
    setWorking(false);
    if (!res.ok) {
      const reasons = Array.isArray(res.details?.reasons)
        ? (res.details.reasons as unknown[]).filter((r): r is string => typeof r === 'string')
        : [];
      setMode(null);
      setError({ message: res.message, reasons });
      if (res.errorCode === 'GATE_ATTACH_REFUSED') setStepsOpen(true);
      onAnnounce(res.message, 'danger');
      return;
    }
    const done = mode;
    setMode(null);
    setPlan(res.data.plan);
    onGateAttachmentChanged(res.data.gateAttachment);
    onAnnounce(
      done === 'attach' && res.data.changedTransitions === 0
        ? 'The Closure Gate is attached to every transition into Done in this workflow.'
        : done === 'attach'
        ? `Closure Gate attached to ${res.data.changedTransitions} transition${res.data.changedTransitions === 1 ? '' : 's'}. Jira now blocks closing a request until every gate passes.`
        : `Closure Gate removed from ${res.data.changedTransitions} transition${res.data.changedTransitions === 1 ? '' : 's'}.`,
      'success'
    );
  };

  const alreadyAttached = mode === 'attach' && plan !== null && plan.transitions.length > 0 && plan.transitions.every((t) => t.hasGate);

  const errorBanner = error ? (
    <div className="prr-banner prr-banner-danger" role="alert" data-testid="gate-change-error">
      <div className="prr-banner-content">
        <PrrIcon name="error" label="" />
        <div>
          <span>{error.message}</span>
          {error.reasons.length > 0 ? (
            <ul className="prr-issue-gate-list">
              {error.reasons.map((r) => (
                <li key={r}>Jira says: {r}</li>
              ))}
            </ul>
          ) : null}
        </div>
      </div>
    </div>
  ) : null;

  const confirmBody =
    mode !== null && plan !== null ? (
      <>
        <dl className="prr-gate-plan">
          <dt>Project</dt>
          <dd>
            {plan.projectName} <span className="prr-mono">({plan.projectKey})</span>
          </dd>
          <dt>Workflow</dt>
          <dd>{plan.workflow.name}</dd>
          <dt>
            {alreadyAttached ? 'Transitions that already have the gate' : mode === 'attach' ? 'Transitions that get the gate' : 'Transitions that lose the gate'}
          </dt>
          <dd>
            <ul className="prr-issue-gate-list" data-testid="gate-plan-transitions">
              {(mode === 'attach'
                ? plan.transitions.filter((t) => alreadyAttached || !t.hasGate)
                : [...plan.transitions.filter((t) => t.hasGate), ...plan.otherGatedTransitions.map((t) => ({ ...t, toStatusName: '' }))]
              ).map((t) => (
                <li key={t.id}>
                  {t.name}
                  {t.toStatusName ? ` → ${t.toStatusName}` : ''}
                </li>
              ))}
            </ul>
          </dd>
          <dt>Other projects using this workflow</dt>
          <dd data-testid="gate-plan-other-projects">
            {plan.otherProjects.length === 0 && plan.otherProjectsMore === 0 ? (
              'None'
            ) : (
              <ul className="prr-issue-gate-list">
                {plan.otherProjects.map((p) => (
                  <li key={p.key}>
                    {p.name} <span className="prr-mono">({p.key})</span>
                  </li>
                ))}
                {plan.otherProjectsMore > 0 ? <li>{plan.otherProjectsMore} more</li> : null}
              </ul>
            )}
          </dd>
        </dl>
        <p className="prr-field-hint" style={{ margin: 0 }}>
          {alreadyAttached
            ? 'Every transition into Done already has the Closure Gate, so nothing in the workflow changes. Confirm to record it as attached for this project.'
            : mode === 'attach'
            ? 'Every project listed changes too. Only the Closure Gate rule is added; every other rule stays as it is. You can remove it again here.'
            : 'Only the Closure Gate rule is removed; every other rule stays as it is.'}
        </p>
      </>
    ) : null;

  const confirmFooter = (
    <>
      <button ref={cancelRef} type="button" className="prr-btn" disabled={working} onClick={() => setMode(null)}>
        Cancel
      </button>
      <button
        type="button"
        className={mode === 'remove' ? 'prr-btn prr-btn-danger' : 'prr-btn prr-btn-primary'}
        data-testid="confirm-gate-change-btn"
        disabled={working}
        onClick={() => void confirm()}
      >
        <PrrIcon name={mode === 'remove' ? 'delete' : 'lock-locked'} label="" />
        {working ? 'Updating workflow...' : mode === 'remove' ? 'Remove the gate' : alreadyAttached ? 'Record as attached' : 'Attach the gate'}
      </button>
    </>
  );

  const title = mode === 'remove' ? 'Remove the Closure Gate?' : alreadyAttached ? 'The Closure Gate is already attached' : 'Attach the Closure Gate?';
  const confirmView =
    mode === null || plan === null ? null : compact ? (
      <section className="prr-inline-form" role="group" aria-labelledby={`${idPrefix}-confirm-title`} data-testid="gate-confirm">
        <strong id={`${idPrefix}-confirm-title`}>{title}</strong>
        {confirmBody}
        <div className="prr-inline-actions">{confirmFooter}</div>
      </section>
    ) : (
      <div
        className="prr-modal-backdrop"
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${idPrefix}-confirm-title`}
        data-testid="gate-confirm"
        onClick={(e) => {
          if (e.target === e.currentTarget && !working) setMode(null);
        }}
      >
        <div className="prr-modal">
          <div className="prr-modal-header">
            <h2 id={`${idPrefix}-confirm-title`} className="prr-modal-title">
              <PrrIcon name="lock-locked" label="" /> {title}
            </h2>
            <button
              type="button"
              className="prr-btn prr-btn-sm prr-btn-subtle"
              aria-label="Close confirmation dialog"
              disabled={working}
              onClick={() => setMode(null)}
            >
              <PrrIcon name="close" label="Close" />
            </button>
          </div>
          <div className="prr-modal-body">{confirmBody}</div>
          <div className="prr-modal-footer">{confirmFooter}</div>
        </div>
      </div>
    );

  if (gateAttachment === 'SEEN') {
    if (!canManageGate) return null;
    return (
      <div className="prr-gate-attached-line" data-testid="gate-attached-line">
        <span className="prr-field-hint">The Closure Gate runs in this project.</span>
        <button
          type="button"
          className="prr-btn prr-btn-sm prr-btn-subtle"
          data-testid="remove-gate-btn"
          disabled={disabled || working}
          onClick={() => void openReview('remove')}
        >
          {working && mode === null ? 'Reading workflow...' : 'Remove the Closure Gate'}
        </button>
        {errorBanner}
        {confirmView}
      </div>
    );
  }

  const missing = gateAttachment === 'MISSING';
  return (
    <div
      className={`prr-banner ${missing ? 'prr-banner-danger' : 'prr-banner-info'} prr-gate-notice`}
      role={missing ? 'alert' : 'status'}
      data-testid="gate-attachment-notice"
      data-gate={gateAttachment}
    >
      <div className="prr-banner-content">
        <PrrIcon name={missing ? 'error' : 'information'} label="" />
        <div className="prr-gate-notice-body">
          <span>{missing ? GATE_MISSING_TEXT : GATE_NOT_SEEN_TEXT}</span>
          <div className="prr-inline-actions">
            <button
              type="button"
              className="prr-btn prr-btn-sm prr-btn-subtle"
              aria-expanded={stepsOpen}
              aria-controls={`${idPrefix}-steps`}
              data-testid="gate-steps-toggle"
              onClick={() => setStepsOpen((v) => !v)}
            >
              How to attach it
            </button>
            {canManageGate ? (
              <button
                type="button"
                className="prr-btn prr-btn-sm prr-btn-primary"
                data-testid="attach-gate-btn"
                disabled={disabled || working}
                onClick={() => void openReview('attach')}
              >
                <PrrIcon name="lock-locked" label="" />
                {working && mode === null ? 'Reading workflow...' : 'Attach the Closure Gate'}
              </button>
            ) : null}
          </div>
          {errorBanner}
          {stepsOpen ? (
            <div id={`${idPrefix}-steps`}>
              <ManualSteps idPrefix={idPrefix} />
            </div>
          ) : null}
        </div>
      </div>
      {confirmView}
    </div>
  );
}
