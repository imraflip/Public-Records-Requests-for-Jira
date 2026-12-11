/**
 * Finalize Release dialog: choose the delivery channel, confirm the irreversible
 * seal, then show where the release package was delivered. In retry mode the
 * same dialog re-delivers an already sealed release without re-sealing it.
 */
import React, { useEffect, useRef, useState } from 'react';
import { prrApi } from '../api/bridgeClient';
import type {
  ConfluenceAvailability,
  ConfluenceSpace,
  DeliveryRequest,
  FinalizeReleaseResult
} from '../types/contracts';
import { PrrIcon } from './Icons';
import { describeDelivery } from './ReleaseDeliverablesPanel';

export interface FinalizeReleaseModalProps {
  open: boolean;
  mode: 'finalize' | 'retry';
  issueKey: string;
  isDemo: boolean;
  confluence: ConfluenceAvailability;
  busy: boolean;
  onClose: () => void;
  /** Resolves with the result, or null when the request failed (the page shows the error). */
  onConfirm: (request: DeliveryRequest) => Promise<FinalizeReleaseResult | null>;
}

type Channel = 'CONFLUENCE_PAGE' | 'JIRA_COMMENT';

const FOCUSABLE = 'button:not([disabled]), select:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';

export function FinalizeReleaseModal({
  open,
  mode,
  issueKey,
  isDemo,
  confluence,
  busy,
  onClose,
  onConfirm
}: FinalizeReleaseModalProps): React.ReactElement | null {
  const dialogRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [channel, setChannel] = useState<Channel>('JIRA_COMMENT');
  const [spaces, setSpaces] = useState<ConfluenceSpace[]>([]);
  const [spaceId, setSpaceId] = useState('');
  const [spacesState, setSpacesState] = useState<'idle' | 'loading' | 'ready' | 'unavailable'>('idle');
  const [result, setResult] = useState<FinalizeReleaseResult | null>(null);

  const confluenceAvailable = confluence.available;

  useEffect(() => {
    if (!open) return;
    setResult(null);
    setChannel(confluenceAvailable && !isDemo ? 'CONFLUENCE_PAGE' : 'JIRA_COMMENT');
    if (!confluenceAvailable) {
      setSpacesState('unavailable');
      return;
    }
    let active = true;
    setSpacesState('loading');
    void prrApi.listConfluenceSpaces().then((res) => {
      if (!active) return;
      if (!res.ok || !res.data.available) {
        setSpaces([]);
        setSpacesState('unavailable');
        setChannel('JIRA_COMMENT');
        return;
      }
      setSpaces(res.data.items);
      setSpaceId((prev) => (res.data.items.some((s) => s.id === prev) ? prev : (res.data.items[0]?.id ?? '')));
      setSpacesState('ready');
    });
    return () => {
      active = false;
    };
  }, [open, confluenceAvailable, isDemo]);

  useEffect(() => {
    if (!open) return;
    cancelRef.current?.focus();
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key !== 'Tab' || !dialogRef.current) return;
      const items = [...dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
      if (items.length === 0) return;
      const first = items[0]!;
      const last = items[items.length - 1]!;
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      } else if (!dialogRef.current.contains(document.activeElement)) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, busy, onClose]);

  useEffect(() => {
    if (result) cancelRef.current?.focus();
  }, [result]);

  if (!open) return null;

  const confluenceSelectable = spacesState === 'ready' && spaces.length > 0;
  const canConfirm = !busy && (channel === 'JIRA_COMMENT' || (confluenceSelectable && spaceId !== ''));

  const handleConfirm = async (): Promise<void> => {
    const request: DeliveryRequest = channel === 'CONFLUENCE_PAGE' ? { channel: 'CONFLUENCE_PAGE', spaceId } : { channel: 'JIRA_COMMENT' };
    const res = await onConfirm(request);
    if (res) setResult(res);
  };

  const title = mode === 'retry' ? 'Retry release delivery' : 'Finalize release';

  return (
    <div
      className="prr-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="prr-finalize-title"
      data-testid="finalize-release-modal"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div className="prr-modal prr-modal-release" ref={dialogRef}>
        <div className="prr-modal-header">
          <h2 id="prr-finalize-title" className="prr-modal-title">
            <PrrIcon name="lock-locked" label="" /> {title} · <span className="prr-mono">{issueKey}</span>
          </h2>
          <button type="button" className="prr-btn prr-btn-sm prr-btn-subtle" aria-label="Close dialog" disabled={busy} onClick={onClose}>
            <PrrIcon name="close" label="Close" />
          </button>
        </div>

        {result ? (
          <div className="prr-modal-body" data-testid="finalize-result">
            <div className="prr-banner prr-banner-success" role="status">
              <div className="prr-banner-content">
                <PrrIcon name="status-verified" label="Receipt sealed" />
                <span>
                  {result.sealed === 'NEWLY_SEALED' ? 'Release sealed.' : 'Release was already sealed.'} Receipt SHA-256{' '}
                  <code className="prr-mono">{result.view.receipt?.sha256.slice(0, 16)}…</code> ·{' '}
                  {result.precedentsIndexed} precedent {result.precedentsIndexed === 1 ? 'entry' : 'entries'} indexed.
                </span>
              </div>
            </div>
            {result.delivery ? (
              <div className={`prr-banner ${result.delivery.fallbackReason && result.delivery.fallbackReason !== 'OFFICER_SELECTED_JIRA' ? 'prr-banner-info' : 'prr-banner-success'}`} role="status">
                <div className="prr-banner-content">
                  <PrrIcon name={result.delivery.channel === 'CONFLUENCE_PAGE' ? 'page' : 'comment'} label="" />
                  <span>{describeDelivery(result.delivery)}</span>
                </div>
              </div>
            ) : (
              <div className="prr-banner prr-banner-warning" role="alert">
                <div className="prr-banner-content">
                  <PrrIcon name="warning" label="" />
                  <span>
                    <strong>Delivery did not complete.</strong> {result.deliveryError?.message ?? ''} The case stays sealed; use Retry Delivery
                    on the Release tab.
                  </span>
                </div>
              </div>
            )}
          </div>
        ) : (
          <div className="prr-modal-body">
            {mode === 'finalize' ? (
              <div className="prr-banner prr-banner-danger" role="note">
                <div className="prr-banner-content">
                  <PrrIcon name="warning" label="" />
                  <span>
                    <strong>This cannot be undone.</strong> Finalizing seals the records, redaction decisions and statutory clock under a
                    SHA-256 receipt. The case becomes read-only and its released text is indexed as a precedent.
                  </span>
                </div>
              </div>
            ) : (
              <p className="prr-case-subtitle" style={{ margin: 0 }}>
                The release is sealed. This publishes the release package without changing the receipt.
              </p>
            )}

            <fieldset className="prr-radio-group">
              <legend className="prr-field-label">Deliver the release package to</legend>
              <label className="prr-radio-option" data-disabled={confluenceSelectable ? 'false' : 'true'}>
                <input
                  type="radio"
                  name="prr-delivery-channel"
                  value="CONFLUENCE_PAGE"
                  checked={channel === 'CONFLUENCE_PAGE'}
                  disabled={!confluenceSelectable || busy}
                  onChange={() => setChannel('CONFLUENCE_PAGE')}
                />
                <span>
                  <span className="prr-radio-title">
                    <PrrIcon name="page" label="" /> Publish Confluence Release Package
                  </span>
                  <span className="prr-field-hint">
                    {spacesState === 'loading'
                      ? 'Loading Confluence spaces…'
                      : spacesState === 'unavailable'
                        ? 'Confluence is not connected on this site or you cannot reach it. The package will be posted as a Jira comment instead.'
                        : spaces.length === 0
                          ? 'No Confluence spaces are available to you.'
                          : 'Creates a page with the determination summary, Vaughn log, redacted preview and receipt.'}
                  </span>
                </span>
              </label>
              {channel === 'CONFLUENCE_PAGE' && confluenceSelectable ? (
                <div className="prr-field prr-radio-nested">
                  <label className="prr-field-label" htmlFor="prr-release-space">
                    Confluence space
                  </label>
                  <select id="prr-release-space" className="prr-select" value={spaceId} disabled={busy} onChange={(e) => setSpaceId(e.target.value)}>
                    {spaces.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name || s.key} {s.key ? `(${s.key})` : ''}
                      </option>
                    ))}
                  </select>
                </div>
              ) : null}
              <label className="prr-radio-option">
                <input
                  type="radio"
                  name="prr-delivery-channel"
                  value="JIRA_COMMENT"
                  checked={channel === 'JIRA_COMMENT'}
                  disabled={busy}
                  onChange={() => setChannel('JIRA_COMMENT')}
                />
                <span>
                  <span className="prr-radio-title">
                    <PrrIcon name="comment" label="" /> Post to Jira issue comment
                  </span>
                  <span className="prr-field-hint">Adds the determination summary, Vaughn log and receipt digest as a comment on {issueKey}.</span>
                </span>
              </label>
            </fieldset>

            {isDemo ? (
              <p className="prr-field-hint" style={{ margin: 0 }}>
                Demo case: Reset Demo removes its Jira issue and comments, but Confluence pages published from demo releases stay in
                Confluence.
              </p>
            ) : null}
            {mode === 'finalize' ? (
              <p className="prr-field-hint" style={{ margin: 0 }}>
                Exemption rationales and precedent acknowledgment notes appear in the public certification.
              </p>
            ) : null}
          </div>
        )}

        <div className="prr-modal-footer">
          {result ? (
            <button ref={cancelRef} type="button" className="prr-btn prr-btn-primary" onClick={onClose}>
              Done
            </button>
          ) : (
            <>
              <button ref={cancelRef} type="button" className="prr-btn" disabled={busy} onClick={onClose}>
                Cancel
              </button>
              <button
                type="button"
                className="prr-btn prr-btn-primary"
                data-testid="confirm-finalize-btn"
                disabled={!canConfirm}
                onClick={() => void handleConfirm()}
              >
                <PrrIcon name={mode === 'retry' ? 'refresh' : 'lock-locked'} label="" />
                {busy ? (mode === 'retry' ? 'Delivering…' : 'Sealing…') : mode === 'retry' ? 'Retry Delivery' : 'Seal and Release'}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
