/**
 * Release & tamper-evident receipt: the sealed receipt card, Verify Receipt
 * Integrity, requester packet download/print and delivery status with retry.
 * Also exports the compact receipt verifier used by the Issue Panel.
 */
import React, { useEffect, useRef, useState } from 'react';
import { openProductUrl, prrApi } from '../api/bridgeClient';
import type { CaseBundleView, ReleaseDelivery, VerifyReceiptResult } from '../types/contracts';
import { downloadPacket, printPacket } from '../utils/packetDelivery';
import type { AnnounceTone } from './ClosureGatePanel';
import { PrrIcon } from './Icons';

const FALLBACK_TEXT: Record<NonNullable<ReleaseDelivery['fallbackReason']>, string> = {
  CONFLUENCE_UNAVAILABLE: 'Confluence was not available, so the package was posted as a Jira comment instead.',
  CONFLUENCE_PUBLISH_FAILED: 'Confluence could not create the page, so the package was posted as a Jira comment instead.',
  OFFICER_SELECTED_JIRA: 'Posted as a Jira comment, as selected.'
};

export function describeDelivery(delivery: ReleaseDelivery): string {
  if (delivery.channel === 'CONFLUENCE_PAGE') {
    return `Release package published to Confluence (page ${delivery.ref}).`;
  }
  const reason = delivery.fallbackReason ? FALLBACK_TEXT[delivery.fallbackReason] : 'Posted as a Jira comment.';
  return `Release package delivered as Jira comment #${delivery.ref}. ${reason}`;
}

// ---------------------------------------------------------------------------
// Receipt verifier (shared)
// ---------------------------------------------------------------------------

export interface ReceiptVerifierProps {
  issueKey: string;
  compact?: boolean;
  busy?: boolean;
  onAnnounce: (text: string, tone: AnnounceTone) => void;
  onVerified?: (result: VerifyReceiptResult) => void;
}

/**
 * Keyed by issue key, so switching cases remounts the verifier: a verdict and
 * digests shown here always belong to the case on screen, never a prior one.
 */
export function ReceiptVerifier(props: ReceiptVerifierProps): React.ReactElement {
  return <ReceiptVerifierBody key={props.issueKey} {...props} />;
}

function ReceiptVerifierBody({ issueKey, compact = false, busy = false, onAnnounce, onVerified }: ReceiptVerifierProps): React.ReactElement {
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<VerifyReceiptResult | null>(null);
  // False once this case's verifier is gone: a late verdict is dropped rather
  // than shown under, or applied to, a different case.
  const liveRef = useRef(true);
  useEffect(() => {
    liveRef.current = true;
    return () => {
      liveRef.current = false;
    };
  }, []);

  const handleVerify = async (): Promise<void> => {
    setChecking(true);
    const res = await prrApi.verifyReceiptIntegrity(issueKey);
    if (!liveRef.current) return;
    setChecking(false);
    if (!res.ok) {
      onAnnounce(res.message, 'danger');
      return;
    }
    setResult(res.data);
    onVerified?.(res.data);
    onAnnounce(
      res.data.verification.valid
        ? `Receipt integrity verified for ${issueKey}: VALID. The stored case matches its sealed SHA-256 digest.`
        : `Receipt integrity check for ${issueKey}: TAMPERED. The stored case no longer matches its sealed digest.`,
      res.data.verification.valid ? 'success' : 'danger'
    );
  };

  const v = result?.verification;
  return (
    <div className={`prr-verifier${compact ? ' prr-verifier-compact' : ''}`} data-testid={compact ? 'receipt-verifier-compact' : 'receipt-verifier'}>
      <button type="button" className="prr-btn prr-btn-sm" data-testid="verify-receipt-btn" disabled={busy || checking} onClick={() => void handleVerify()}>
        <PrrIcon name="status-verified" label="" />
        {checking ? 'Verifying…' : 'Verify Receipt Integrity'}
      </button>
      {v ? (
        <div className={`prr-verify-result ${v.valid ? 'prr-verify-valid' : 'prr-verify-tampered'}`} data-testid="verify-result" data-valid={v.valid ? 'true' : 'false'}>
          <span className={`prr-lozenge ${v.valid ? 'prr-lozenge-success' : 'prr-lozenge-danger'}`}>
            <PrrIcon name={v.valid ? 'status-verified' : 'error'} label="" />
            {v.valid ? 'VALID' : 'TAMPERED'}
          </span>
          {!compact ? (
            <dl className="prr-verify-grid">
              <dt>Stored digest</dt>
              <dd className="prr-mono">{v.expectedSha256 ?? '—'}</dd>
              <dt>Recomputed digest</dt>
              <dd className="prr-mono">{v.actualSha256 ?? 'Could not be recomputed'}</dd>
              <dt>Stored payload intact</dt>
              <dd>{v.storedPayloadIntact ? 'Yes' : 'No'}</dd>
              <dt>Current state matches receipt</dt>
              <dd>{v.stateMatchesReceipt ? 'Yes' : 'No'}</dd>
            </dl>
          ) : (
            <span className="prr-case-subtitle">
              Payload intact: {v.storedPayloadIntact ? 'yes' : 'no'} · State matches: {v.stateMatchesReceipt ? 'yes' : 'no'}
            </span>
          )}
        </div>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Workbench release tab
// ---------------------------------------------------------------------------

export interface ReleaseDeliverablesPanelProps {
  bundle: CaseBundleView;
  canEdit: boolean;
  busy: boolean;
  onAnnounce: (text: string, tone: AnnounceTone) => void;
  onRetryDelivery: () => void;
  onVerified?: (result: VerifyReceiptResult) => void;
}

function legacyDelivery(bundle: CaseBundleView): ReleaseDelivery | null {
  const r = bundle.receipt;
  if (!r) return null;
  if (r.delivery) return r.delivery;
  if (r.deliveryChannel && r.deliveryRef) {
    return { channel: r.deliveryChannel, ref: r.deliveryRef, url: null, deliveredAt: r.sealedAt, deliveredBy: '', fallbackReason: null };
  }
  return null;
}

/** Keyed by issue key for the same reason as the verifier: no state crosses cases. */
export function ReleaseDeliverablesPanel(props: ReleaseDeliverablesPanelProps): React.ReactElement {
  return <ReleaseDeliverablesPanelBody key={props.bundle.case.issueKey} {...props} />;
}

function ReleaseDeliverablesPanelBody({
  bundle,
  canEdit,
  busy,
  onAnnounce,
  onRetryDelivery,
  onVerified
}: ReleaseDeliverablesPanelProps): React.ReactElement {
  const [packetWork, setPacketWork] = useState<'download' | 'print' | null>(null);
  const liveRef = useRef(true);
  useEffect(() => {
    liveRef.current = true;
    return () => {
      liveRef.current = false;
    };
  }, []);
  const receipt = bundle.receipt;
  const issueKey = bundle.case.issueKey;

  if (!receipt) {
    return (
      <div className="prr-release-panel" data-testid="release-panel-unsealed">
        <div className="prr-banner prr-banner-info" role="note">
          <div className="prr-banner-content">
            <PrrIcon name="information" label="" />
            <span>
              No release receipt yet. When every pre-release gate passes, mark the case Ready for Release and use{' '}
              <strong>Finalize Release</strong> to seal it and deliver the release package.
            </span>
          </div>
        </div>
      </div>
    );
  }

  const delivery = legacyDelivery(bundle);

  const fetchPacket = async (kind: 'download' | 'print'): Promise<void> => {
    setPacketWork(kind);
    const res = await prrApi.getReleasePacket(issueKey);
    if (!liveRef.current) {
      // The officer switched cases while the packet was prepared: never hand
      // over or print one case's packet while another case is on screen.
      if (res.ok) onAnnounce(`The ${issueKey} packet was not ${kind === 'download' ? 'downloaded' : 'printed'} because another case was opened.`, 'info');
      return;
    }
    if (!res.ok) {
      setPacketWork(null);
      onAnnounce(res.message, 'danger');
      return;
    }
    try {
      if (kind === 'download') {
        downloadPacket(res.data.fileName, res.data.html);
        onAnnounce(`Downloaded ${res.data.fileName} (${Math.ceil(res.data.byteLength / 1024)} KB).`, 'success');
      } else {
        await printPacket(res.data.html);
        onAnnounce('Opened the print dialog for the release packet. Enable background graphics to print the black bars.', 'info');
      }
    } catch (err) {
      onAnnounce(err instanceof Error ? err.message : 'The packet could not be delivered in this browser.', 'danger');
    } finally {
      setPacketWork(null);
    }
  };

  const handleOpenPage = async (url: string): Promise<void> => {
    const res = await openProductUrl(url);
    if (!res.opened && res.message) onAnnounce(res.message, 'info');
  };

  return (
    <div className="prr-release-panel" data-testid="release-panel">
      <div className="prr-receipt-card" role="region" aria-label="Sealed release receipt">
        <div className="prr-receipt-head">
          <PrrIcon name="status-verified" label="" />
          <strong>Tamper-Evident SHA-256 Release Receipt</strong>
          <span className="prr-lozenge prr-lozenge-success">Sealed</span>
        </div>
        <div className="prr-receipt-digest prr-mono" data-testid="receipt-sha256">
          {receipt.sha256}
        </div>
        <div className="prr-case-subtitle">
          Sealed <span className="prr-mono">{receipt.sealedAt}</span> · {bundle.case.status === 'CLOSED' ? 'Case closed' : 'Case released'}
        </div>
      </div>

      <section className="prr-release-block" aria-labelledby="prr-delivery-heading">
        <strong id="prr-delivery-heading">Release package delivery</strong>
        {delivery ? (
          <div className="prr-release-row" data-testid="delivery-status">
            <PrrIcon name={delivery.channel === 'CONFLUENCE_PAGE' ? 'page' : 'comment'} label="" />
            <span>{describeDelivery(delivery)}</span>
            {delivery.channel === 'CONFLUENCE_PAGE' && delivery.url ? (
              <button type="button" className="prr-btn prr-btn-sm" onClick={() => void handleOpenPage(delivery.url!)}>
                <PrrIcon name="link-external" label="" />
                Open in Confluence
              </button>
            ) : null}
          </div>
        ) : (
          <div className="prr-banner prr-banner-warning" role="status" data-testid="delivery-missing">
            <div className="prr-banner-content">
              <PrrIcon name="warning" label="" />
              <span>The release is sealed but the release package has not been delivered yet.</span>
            </div>
            {canEdit ? (
              <button type="button" className="prr-btn prr-btn-sm prr-btn-primary" data-testid="retry-delivery-btn" disabled={busy} onClick={onRetryDelivery}>
                <PrrIcon name="refresh" label="" />
                Retry Delivery
              </button>
            ) : null}
          </div>
        )}
      </section>

      <section className="prr-release-block" aria-labelledby="prr-verify-heading">
        <strong id="prr-verify-heading">Receipt integrity</strong>
        <p className="prr-field-hint" style={{ margin: 0 }}>
          Recomputes the SHA-256 digest from the case as stored now and compares it with the sealed receipt.
        </p>
        <ReceiptVerifier issueKey={issueKey} busy={busy} onAnnounce={onAnnounce} {...(onVerified ? { onVerified } : {})} />
      </section>

      {canEdit ? (
        <section className="prr-release-block" aria-labelledby="prr-packet-heading">
          <strong id="prr-packet-heading">External requester packet</strong>
          <p className="prr-field-hint" style={{ margin: 0 }}>
            A self-contained HTML file with the determination letter, redacted records, Vaughn index and SHA-256 certification. It
            loads no external resources.
          </p>
          <div className="prr-item-row-actions">
            <button type="button" className="prr-btn prr-btn-sm" data-testid="download-packet-btn" disabled={busy || packetWork !== null} onClick={() => void fetchPacket('download')}>
              <PrrIcon name="download" label="" />
              {packetWork === 'download' ? 'Preparing…' : 'Download Packet'}
            </button>
            <button type="button" className="prr-btn prr-btn-sm" data-testid="print-packet-btn" disabled={busy || packetWork !== null} onClick={() => void fetchPacket('print')}>
              <PrrIcon name="printer" label="" />
              {packetWork === 'print' ? 'Preparing…' : 'Print Packet'}
            </button>
          </div>
        </section>
      ) : null}
    </div>
  );
}
