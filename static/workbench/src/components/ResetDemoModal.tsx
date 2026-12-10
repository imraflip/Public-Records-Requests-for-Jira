import React, { useEffect, useRef } from 'react';
import { PrrIcon } from './Icons';

export interface ResetDemoEntryItem {
  issueKey: string;
  requestTitle?: string;
}

export interface ResetDemoModalProps {
  open: boolean;
  entries: readonly ResetDemoEntryItem[];
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => Promise<void>;
}

export function ResetDemoModal({
  open,
  entries,
  busy,
  onCancel,
  onConfirm
}: ResetDemoModalProps): React.ReactElement | null {
  const cancelBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    cancelBtnRef.current?.focus();
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !busy) {
        onCancel();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, busy, onCancel]);

  if (!open) return null;

  return (
    <div
      className="prr-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="prr-reset-demo-title"
      data-testid="reset-demo-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) {
          onCancel();
        }
      }}
    >
      <div className="prr-modal">
        <div className="prr-modal-header">
          <h2 id="prr-reset-demo-title" className="prr-modal-title">
            <PrrIcon name="warning" label="Warning" /> Delete synthetic demo cases?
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

        <div className="prr-modal-body">
          <div className="prr-banner prr-banner-danger" role="alert">
            <div className="prr-banner-content">
              <PrrIcon name="error" label="" />
              <span>
                <strong>This action is permanent and cannot be undone.</strong> Resetting the demo
                will permanently delete the synthetic demo cases and their Jira issues below,
                including any comments or edits added to them.
              </span>
            </div>
          </div>

          <div className="prr-field">
            <span className="prr-field-label">
              Demo cases and Jira issues to be permanently deleted ({entries.length})
            </span>
            {entries.length === 0 ? (
              <p className="prr-case-subtitle" style={{ margin: 0 }}>
                All indexed synthetic demo cases will be removed from storage and Jira.
              </p>
            ) : (
              <ul className="prr-issue-gate-list" style={{ margin: 0 }}>
                {entries.map((entry) => (
                  <li key={entry.issueKey}>
                    <strong className="prr-mono">{entry.issueKey}</strong>
                    {entry.requestTitle ? ` — ${entry.requestTitle}` : ''}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>

        <div className="prr-modal-footer">
          <button
            ref={cancelBtnRef}
            type="button"
            className="prr-btn"
            data-testid="cancel-reset-demo-btn"
            disabled={busy}
            onClick={onCancel}
          >
            Cancel
          </button>
          <button
            type="button"
            className="prr-btn prr-btn-danger"
            data-testid="confirm-reset-demo-btn"
            disabled={busy}
            onClick={() => void onConfirm()}
          >
            <PrrIcon name="delete" label="" />
            {busy ? 'Deleting...' : 'Delete demo cases'}
          </button>
        </div>
      </div>
    </div>
  );
}
