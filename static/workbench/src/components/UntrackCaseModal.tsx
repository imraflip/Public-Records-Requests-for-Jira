import React, { useEffect, useRef, useState } from 'react';
import { PrrIcon } from './Icons';

export interface UntrackCaseModalProps {
  open: boolean;
  issueKey: string;
  requestTitle: string;
  busy: boolean;
  onCancel: () => void;
  onConfirm: (confirmIssueKey: string) => Promise<void>;
}

export function UntrackCaseModal({
  open,
  issueKey,
  requestTitle,
  busy,
  onCancel,
  onConfirm
}: UntrackCaseModalProps): React.ReactElement | null {
  const [typedKey, setTypedKey] = useState('');
  const cancelBtnRef = useRef<HTMLButtonElement>(null);
  // Latest busy/onCancel without re-running the reset effect: parent re-renders pass a new
  // onCancel each time, which would otherwise clear the typed key and steal focus.
  const busyRef = useRef(busy);
  const onCancelRef = useRef(onCancel);
  busyRef.current = busy;
  onCancelRef.current = onCancel;

  useEffect(() => {
    setTypedKey('');
    if (!open) return;
    cancelBtnRef.current?.focus();
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !busyRef.current) {
        onCancelRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, issueKey]);

  if (!open) return null;

  const exactMatch = typedKey.trim() === issueKey;

  const handleSubmit = (e: React.FormEvent): void => {
    e.preventDefault();
    if (!exactMatch || busy) return;
    void onConfirm(typedKey.trim());
  };

  return (
    <div
      className="prr-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="prr-untrack-case-title"
      data-testid="untrack-case-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) {
          onCancel();
        }
      }}
    >
      <div className="prr-modal">
        <div className="prr-modal-header">
          <h2 id="prr-untrack-case-title" className="prr-modal-title">
            <PrrIcon name="warning" label="Warning" /> Untrack Public Records Case?
          </h2>
          <button
            type="button"
            className="prr-btn prr-btn-sm prr-btn-subtle"
            aria-label="Close confirmation dialog"
            disabled={busy}
            onClick={onCancel}
          >
            <PrrIcon name="close" label="Close" />
          </button>
        </div>

        <form onSubmit={handleSubmit}>
          <div className="prr-modal-body">
            <div className="prr-banner prr-banner-danger" role="alert">
              <div className="prr-banner-content">
                <PrrIcon name="error" label="" />
                <span>
                  <strong>This removes local compliance data for {issueKey}.</strong> Untracking
                  permanently removes this case&apos;s ingested responsive records, PII Radar
                  findings, redactions, and conflict acknowledgments from Forge storage. The Jira
                  issue <strong className="prr-mono">{issueKey}</strong> itself remains intact and
                  will no longer be governed by the closure gate.
                </span>
              </div>
            </div>

            <div className="prr-case-subtitle">
              Target case: <strong className="prr-mono">{issueKey}</strong> — {requestTitle}
            </div>

            <div className="prr-field">
              <label className="prr-field-label" htmlFor="prr-untrack-confirm-input">
                Type <strong className="prr-mono">{issueKey}</strong> to confirm untracking
              </label>
              <input
                id="prr-untrack-confirm-input"
                data-testid="untrack-confirm-input"
                className="prr-input prr-mono"
                type="text"
                autoComplete="off"
                value={typedKey}
                onChange={(e) => setTypedKey(e.target.value)}
                placeholder={issueKey}
                disabled={busy}
              />
              {!exactMatch ? (
                <span className="prr-field-hint">
                  Enter the exact issue key ({issueKey}) to enable the Untrack Case button.
                </span>
              ) : null}
            </div>
          </div>

          <div className="prr-modal-footer">
            <button
              ref={cancelBtnRef}
              type="button"
              className="prr-btn"
              data-testid="cancel-untrack-case-btn"
              disabled={busy}
              onClick={onCancel}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="prr-btn prr-btn-danger"
              data-testid="confirm-untrack-case-btn"
              disabled={busy || !exactMatch}
            >
              <PrrIcon name="delete" label="" />
              {busy ? 'Untracking...' : 'Untrack Case'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
