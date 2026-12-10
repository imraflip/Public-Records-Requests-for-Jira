import React, { useEffect, useState } from 'react';
import type { CreateCasePayload } from '../types/contracts';
import { PrrIcon } from './Icons';

export interface CreateCaseModalProps {
  open: boolean;
  defaultTimeZone: string | null;
  busy: boolean;
  errorMessage: string | null;
  onClose: () => void;
  onSubmit: (payload: CreateCasePayload) => Promise<boolean>;
}

export function CreateCaseModal({
  open,
  defaultTimeZone,
  busy,
  errorMessage,
  onClose,
  onSubmit
}: CreateCaseModalProps): React.ReactElement | null {
  const [mode, setMode] = useState<'CREATE_ISSUE' | 'EXISTING_ISSUE'>('CREATE_ISSUE');
  const [requestTitle, setRequestTitle] = useState('');
  const [issueKey, setIssueKey] = useState('');
  const [requesterLabel, setRequesterLabel] = useState('');
  const [receivedOn, setReceivedOn] = useState('');
  const [baseBusinessDays, setBaseBusinessDays] = useState(20);
  const [useFederalHolidays, setUseFederalHolidays] = useState(true);
  const [customHolidaysRaw, setCustomHolidaysRaw] = useState('');

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    const customHolidays = customHolidaysRaw
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    const payload: CreateCasePayload = {
      mode,
      requestTitle: requestTitle.trim(),
      baseBusinessDays,
      useFederalHolidays,
      ...(requesterLabel.trim() ? { requesterLabel: requesterLabel.trim() } : {}),
      ...(receivedOn.trim() ? { receivedOn: receivedOn.trim() } : {}),
      ...(defaultTimeZone ? { timeZone: defaultTimeZone } : {}),
      ...(customHolidays.length > 0 ? { customHolidays } : {}),
      ...(mode === 'EXISTING_ISSUE' ? { issueKey: issueKey.trim().toUpperCase() } : {})
    };

    const ok = await onSubmit(payload);
    if (ok) {
      setRequestTitle('');
      setIssueKey('');
      setRequesterLabel('');
      setReceivedOn('');
      setBaseBusinessDays(20);
      setUseFederalHolidays(true);
      setCustomHolidaysRaw('');
      onClose();
    }
  };

  return (
    <div
      className="prr-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="prr-create-case-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="prr-modal">
        <div className="prr-modal-header">
          <h2 id="prr-create-case-title" className="prr-modal-title">
            New Public Records Request Case
          </h2>
          <button
            type="button"
            className="prr-btn prr-btn-sm prr-btn-subtle"
            aria-label="Close modal"
            onClick={onClose}
          >
            <PrrIcon name="close" label="Close" />
          </button>
        </div>

        <form onSubmit={handleSubmit}>
          <div className="prr-modal-body">
            {errorMessage ? (
              <div className="prr-banner prr-banner-danger" role="alert">
                <div className="prr-banner-content">
                  <PrrIcon name="error" label="" />
                  <span>{errorMessage}</span>
                </div>
              </div>
            ) : null}

            <div className="prr-field">
              <span className="prr-field-label">Jira Issue Registration Mode</span>
              <div style={{ display: 'flex', gap: 16 }}>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <input
                    type="radio"
                    name="prr-case-mode"
                    checked={mode === 'CREATE_ISSUE'}
                    onChange={() => setMode('CREATE_ISSUE')}
                  />
                  Create New Jira Issue
                </label>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <input
                    type="radio"
                    name="prr-case-mode"
                    checked={mode === 'EXISTING_ISSUE'}
                    onChange={() => setMode('EXISTING_ISSUE')}
                  />
                  Track Existing Issue Key
                </label>
              </div>
            </div>

            {mode === 'EXISTING_ISSUE' ? (
              <div className="prr-field">
                <label className="prr-field-label" htmlFor="prr-case-issue-key">
                  Existing Jira Issue Key
                </label>
                <input
                  id="prr-case-issue-key"
                  className="prr-input prr-mono"
                  type="text"
                  value={issueKey}
                  onChange={(e) => setIssueKey(e.target.value)}
                  placeholder="e.g., PRR-14"
                  required
                />
              </div>
            ) : null}

            <div className="prr-field">
              <label className="prr-field-label" htmlFor="prr-case-title">
                Request Title
              </label>
              <input
                id="prr-case-title"
                className="prr-input"
                type="text"
                value={requestTitle}
                onChange={(e) => setRequestTitle(e.target.value)}
                placeholder="e.g., Stormwater Inspection Reports & Vendor Contracts"
                maxLength={255}
                required
              />
            </div>

            <div className="prr-field">
              <label className="prr-field-label" htmlFor="prr-case-requester">
                Requester Label (optional)
              </label>
              <input
                id="prr-case-requester"
                className="prr-input"
                type="text"
                value={requesterLabel}
                onChange={(e) => setRequesterLabel(e.target.value)}
                placeholder="e.g., Civic Accountability Watch"
                maxLength={255}
              />
            </div>

            <div className="prr-two-col">
              <div className="prr-field">
                <label className="prr-field-label" htmlFor="prr-case-received">
                  Received Date (optional, defaults to today)
                </label>
                <input
                  id="prr-case-received"
                  className="prr-input prr-mono"
                  type="date"
                  value={receivedOn}
                  onChange={(e) => setReceivedOn(e.target.value)}
                />
              </div>

              <div className="prr-field">
                <label className="prr-field-label" htmlFor="prr-case-days">
                  Base Statutory Window (1–60 business days)
                </label>
                <input
                  id="prr-case-days"
                  className="prr-input"
                  type="number"
                  min={1}
                  max={60}
                  value={baseBusinessDays}
                  onChange={(e) => setBaseBusinessDays(Number(e.target.value))}
                  required
                />
              </div>
            </div>

            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              <input
                type="checkbox"
                checked={useFederalHolidays}
                onChange={(e) => setUseFederalHolidays(e.target.checked)}
              />
              Exclude US Federal Holidays automatically
            </label>

            <div className="prr-field">
              <label className="prr-field-label" htmlFor="prr-case-holidays">
                Custom Municipal Holidays (optional, comma-separated YYYY-MM-DD)
              </label>
              <input
                id="prr-case-holidays"
                className="prr-input prr-mono"
                type="text"
                value={customHolidaysRaw}
                onChange={(e) => setCustomHolidaysRaw(e.target.value)}
                placeholder="YYYY-MM-DD, YYYY-MM-DD"
              />
            </div>
          </div>

          <div className="prr-modal-footer">
            <button type="button" className="prr-btn" onClick={onClose} disabled={busy}>
              Cancel
            </button>
            <button
              type="submit"
              className="prr-btn prr-btn-primary"
              disabled={
                busy ||
                requestTitle.trim().length === 0 ||
                (mode === 'EXISTING_ISSUE' && issueKey.trim().length === 0)
              }
            >
              <PrrIcon name="add" label="" />
              {busy ? 'Creating...' : 'Create PRR Case'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
