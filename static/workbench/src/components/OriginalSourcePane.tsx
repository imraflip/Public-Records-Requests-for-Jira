import React, { useEffect, useState } from 'react';
import type {
  ExemptionCode,
  PiiFinding,
  PrecedentConflict,
  RecordRefusals,
  RedactionItem,
  ResponsiveRecord
} from '../types/contracts';
import {
  EXEMPTION_CATALOG,
  MIN_ACK_NOTE_LENGTH,
  MIN_RATIONALE_LENGTH,
  getExemptionTitle
} from '../types/contracts';
import {
  buildOriginalParagraphSegments,
  checkClientQuoteLeak,
  collectSensitiveQuotes,
  computeUpheldSpans
} from '../utils/redactionProjection';
import { PrrIcon } from './Icons';
import { AI_DISCLAIMER, isAiSuggestion, isSampleProposal, pendingChipLabel, pendingProposalLabel } from '../utils/proposalLabels';
import { aiDroppedLines, refusalNoteLines } from '../utils/refusalNote';
import { recordSourceLabel } from '../utils/emailPreviewText';

export interface NonVerbatimFeedback {
  paragraphId: string;
  targetParagraphText: string;
  message: string;
}

export interface OriginalSourcePaneProps {
  record: ResponsiveRecord | null;
  /** Refused agent suggestions on this record (editor bundle only). */
  refusals?: RecordRefusals | undefined;
  /** Editor on a writable case: show "Review with AI" for this record. */
  canReviewAi?: boolean;
  aiReviewActive?: boolean;
  /** Progress while a review runs, then its outcome. */
  aiReviewStatus?: { tone: 'info' | 'success' | 'warning' | 'danger'; text: string } | null;
  onReviewWithAi?: (recordId: string) => void;
  allCaseRedactions: readonly RedactionItem[];
  recordFindings: readonly PiiFinding[];
  recordRedactions: readonly RedactionItem[];
  recordConflicts: readonly PrecedentConflict[];
  userDisplayNames: Readonly<Record<string, string>>;
  visibleParagraphIds: ReadonlySet<string> | null;
  focusedParagraphId: string | null;
  readOnly: boolean;
  busy: boolean;
  hiddenOnNarrow: boolean;
  nonVerbatimFeedback: NonVerbatimFeedback | null;
  onClearNonVerbatimFeedback: () => void;
  onFocusParagraph: (paragraphId: string) => void;
  onConvertPii: (input: {
    findingId: string;
    exemptionCode: ExemptionCode;
    rationale: string;
  }) => Promise<boolean>;
  onDismissPii: (input: { findingId: string; dismissalNote: string }) => Promise<boolean>;
  onCreateManualRedaction: (input: {
    paragraphId: string;
    exactQuote: string;
    startOffset?: number;
    exemptionCode: ExemptionCode;
    rationale: string;
  }) => Promise<boolean>;
  onDecideRedaction: (input: {
    redactionId: string;
    decision: 'UPHELD' | 'REJECTED';
    exemptionCode?: ExemptionCode;
    rationale?: string;
    decisionNote?: string;
  }) => Promise<boolean>;
  onAcknowledgeConflict: (input: { conflictId: string; note: string }) => Promise<boolean>;
  onViewPrecedentCase: (precedentCaseKey: string) => void;
  scrollContainerRef?: React.RefObject<HTMLDivElement>;
  onScrollSync?: () => void;
}

interface ManualRedactionDraft {
  paragraphId: string;
  exactQuote: string;
  startOffset?: number;
  exemptionCode: ExemptionCode;
  rationale: string;
  fromPrecedent?: string;
}

interface PiiActionDraft {
  findingId: string;
  mode: 'CONVERT' | 'DISMISS';
  exemptionCode: ExemptionCode;
  text: string;
}

interface ProposalActionDraft {
  redactionId: string;
  decision: 'UPHELD' | 'REJECTED';
  exemptionCode: ExemptionCode;
  rationale: string;
  decisionNote: string;
}

interface ConflictAckDraft {
  conflictId: string;
  note: string;
}

function defaultRationaleForPii(piiType: PiiFinding['piiType']): string {
  switch (piiType) {
    case 'SSN':
      return 'Personal taxpayer identifier withheld to prevent unwarranted invasion of personal privacy.';
    case 'PAYMENT_CARD':
      return 'Personal payment card number withheld to prevent unwarranted invasion of personal privacy.';
    case 'EMAIL':
      return 'Personal email address withheld to protect individual privacy interests.';
    case 'PHONE':
      return 'Personal telephone number withheld to prevent unwarranted invasion of privacy.';
    case 'STREET_ADDRESS':
      return 'Residential street address withheld to protect personal privacy and safety.';
    case 'ACCOUNT_NUMBER':
      return 'Confidential financial account identifier withheld under commercial financial exemption.';
  }
}

function formatOfficerName(
  accountId: string | undefined,
  userDisplayNames: Readonly<Record<string, string>>
): string {
  if (!accountId) return 'an officer';
  return userDisplayNames[accountId] ?? 'an officer';
}

export function OriginalSourcePane({
  record,
  refusals,
  canReviewAi = false,
  aiReviewActive = false,
  aiReviewStatus = null,
  onReviewWithAi,
  allCaseRedactions,
  recordFindings,
  recordRedactions,
  recordConflicts,
  userDisplayNames,
  visibleParagraphIds,
  focusedParagraphId,
  readOnly,
  busy,
  hiddenOnNarrow,
  nonVerbatimFeedback,
  onClearNonVerbatimFeedback,
  onFocusParagraph,
  onConvertPii,
  onDismissPii,
  onCreateManualRedaction,
  onDecideRedaction,
  onAcknowledgeConflict,
  onViewPrecedentCase,
  scrollContainerRef,
  onScrollSync
}: OriginalSourcePaneProps): React.ReactElement {
  const [manualDraft, setManualDraft] = useState<ManualRedactionDraft | null>(null);
  const [piiDraft, setPiiDraft] = useState<PiiActionDraft | null>(null);
  const [proposalDraft, setProposalDraft] = useState<ProposalActionDraft | null>(null);
  const [conflictDraft, setConflictDraft] = useState<ConflictAckDraft | null>(null);
  const refusalLines = refusalNoteLines(refusals);
  const aiDropLines = aiDroppedLines(refusals);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        setManualDraft(null);
        setPiiDraft(null);
        setProposalDraft(null);
        setConflictDraft(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Reset open inline drafts when switching records.
  useEffect(() => {
    setManualDraft(null);
    setPiiDraft(null);
    setProposalDraft(null);
    setConflictDraft(null);
  }, [record?.recordId]);

  const upheldByParagraph = record
    ? computeUpheldSpans(record, allCaseRedactions)
    : new Map();
  const baseSensitiveQuotes = collectSensitiveQuotes(allCaseRedactions, recordFindings);

  const handleParagraphSelection = (paragraphId: string, paragraphText: string): void => {
    if (readOnly || busy) return;
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed) return;
    const anchorEl =
      selection.anchorNode instanceof HTMLElement
        ? selection.anchorNode
        : selection.anchorNode?.parentElement ?? null;
    if (anchorEl?.closest('.prr-inline-form')) return;
    const rawSelected = selection.toString();
    if (rawSelected.trim().length < 2) return;
    const trimmedCheck = rawSelected.trim();
    if (!paragraphText.includes(rawSelected) && !paragraphText.includes(trimmedCheck)) {
      return;
    }
    const offset = paragraphText.indexOf(rawSelected);
    onClearNonVerbatimFeedback();
    onFocusParagraph(paragraphId);
    setManualDraft({
      paragraphId,
      exactQuote: rawSelected,
      ...(offset >= 0 ? { startOffset: offset } : {}),
      exemptionCode: 'b(6)',
      rationale: ''
    });
  };

  const openManualForParagraph = (
    paragraphId: string,
    prefillQuote = '',
    prefillCode: ExemptionCode = 'b(6)',
    startOffset?: number,
    fromPrecedent?: string
  ): void => {
    onClearNonVerbatimFeedback();
    onFocusParagraph(paragraphId);
    setManualDraft({
      paragraphId,
      exactQuote: prefillQuote,
      ...(startOffset !== undefined ? { startOffset } : {}),
      exemptionCode: prefillCode,
      rationale: fromPrecedent
        ? `Aligning with prior upheld exemption ${prefillCode} established in ${fromPrecedent}.`
        : '',
      ...(fromPrecedent ? { fromPrecedent } : {})
    });
  };

  const submitManualRedaction = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    if (!manualDraft) return;
    window.getSelection()?.removeAllRanges();
    const ok = await onCreateManualRedaction({
      paragraphId: manualDraft.paragraphId,
      exactQuote: manualDraft.exactQuote,
      ...(manualDraft.startOffset !== undefined ? { startOffset: manualDraft.startOffset } : {}),
      exemptionCode: manualDraft.exemptionCode,
      rationale: manualDraft.rationale
    });
    if (ok) {
      window.getSelection()?.removeAllRanges();
      setManualDraft(null);
    }
  };

  const submitPiiAction = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    if (!piiDraft) return;
    const ok =
      piiDraft.mode === 'CONVERT'
        ? await onConvertPii({
            findingId: piiDraft.findingId,
            exemptionCode: piiDraft.exemptionCode,
            rationale: piiDraft.text
          })
        : await onDismissPii({
            findingId: piiDraft.findingId,
            dismissalNote: piiDraft.text
          });
    if (ok) {
      setPiiDraft(null);
    }
  };

  const submitProposalDecision = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    if (!proposalDraft) return;
    const ok = await onDecideRedaction({
      redactionId: proposalDraft.redactionId,
      decision: proposalDraft.decision,
      exemptionCode: proposalDraft.exemptionCode,
      rationale: proposalDraft.rationale,
      ...(proposalDraft.decisionNote.trim().length > 0
        ? { decisionNote: proposalDraft.decisionNote.trim() }
        : {})
    });
    if (ok) {
      setProposalDraft(null);
    }
  };

  const submitConflictAck = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    if (!conflictDraft) return;
    const ok = await onAcknowledgeConflict({
      conflictId: conflictDraft.conflictId,
      note: conflictDraft.note
    });
    if (ok) {
      setConflictDraft(null);
    }
  };

  return (
    <section
      className="prr-pane"
      data-testid="original-source-pane"
      data-hidden-narrow={hiddenOnNarrow ? 'true' : 'false'}
      aria-labelledby="prr-original-pane-heading"
    >
      <div className="prr-pane-header">
        <h2 id="prr-original-pane-heading" className="prr-pane-title">
          <PrrIcon name="file" label="" />
          Original Source Record
        </h2>
        <span className="prr-pane-meta">
          {record
            ? `${record.paragraphs.length} immutable ${record.paragraphs.length === 1 ? 'paragraph' : 'paragraphs'} · Select text to redact`
            : 'No record selected'}
        </span>
      </div>

      {!record ? (
        <div className="prr-pane-scroll">
          <p className="prr-case-subtitle">
            Ingest a responsive record from Confluence, Jira, or structured paste to review
            numbered paragraphs and apply statutory exemptions.
          </p>
        </div>
      ) : (
        <div
          className="prr-pane-scroll"
          ref={scrollContainerRef}
          onScroll={onScrollSync}
        >
          <div className="prr-case-subtitle" style={{ display: 'flex', flexWrap: 'wrap', gap: 10 }}>
            <span>
              <strong>{record.title}</strong>
            </span>
            {recordSourceLabel(record) ? <span data-testid="record-source-label">{recordSourceLabel(record)}</span> : null}
            {record.custodianLabel ? <span>Custodian: {record.custodianLabel}</span> : null}
            <span className="prr-mono">{record.byteLength.toLocaleString()} bytes</span>
          </div>
          {canReviewAi && onReviewWithAi ? (
            <div className="prr-ai-review-row">
              <button
                type="button"
                className="prr-btn prr-btn-sm"
                data-testid="ai-review-record-btn"
                onClick={() => onReviewWithAi(record.recordId)}
                disabled={busy || aiReviewActive}
                aria-describedby="prr-ai-review-disclaimer"
                title="Ask AI to suggest redactions in this record. Each suggestion waits for a person to approve it."
              >
                <PrrIcon name="ai-agent" label="" />
                Review with AI
              </button>
            </div>
          ) : null}
          {(canReviewAi && onReviewWithAi) || recordRedactions.some((r) => r.humanDecision === 'PENDING' && isAiSuggestion(r.source)) ? (
            <p id="prr-ai-review-disclaimer" className="prr-ai-disclaimer" data-testid="ai-disclaimer-original">
              <PrrIcon name="information" label="" />
              {AI_DISCLAIMER}
            </p>
          ) : null}
          {aiReviewStatus ? (
            <p
              className={`prr-ai-review-status prr-ai-review-status-${aiReviewStatus.tone}`}
              data-testid="ai-review-status"
              data-tone={aiReviewStatus.tone}
              role="status"
              aria-live="polite"
            >
              <PrrIcon
                name={
                  aiReviewStatus.tone === 'success'
                    ? 'success'
                    : aiReviewStatus.tone === 'danger'
                      ? 'error'
                      : aiReviewStatus.tone === 'warning'
                        ? 'warning'
                        : 'clock'
                }
                label=""
              />
              <span>{aiReviewStatus.text}</span>
            </p>
          ) : null}
          {refusalLines.length > 0 ? (
            <p className="prr-refusal-note" data-testid="refusal-note" role="note">
              <PrrIcon name="shield" label="" />
              <span>{refusalLines.join(' ')}</span>
            </p>
          ) : null}
          {aiDropLines.length > 0 ? (
            <p className="prr-refusal-note" data-testid="ai-dropped-note" role="note">
              <PrrIcon name="shield" label="" />
              <span>{aiDropLines.join(' ')}</span>
            </p>
          ) : null}
          <div className="prr-field-hint" data-testid="pii-manual-names-hint">
            PII Radar scans structured identifiers (SSN, payment card, email, phone, street address,
            account number). Personal names require manual review.
          </div>

          {record.paragraphs
            .filter((p) => visibleParagraphIds === null || visibleParagraphIds.has(p.id))
            .map((paragraph) => {
              const pUpheld = upheldByParagraph.get(paragraph.id) ?? [];
              const pFindings = recordFindings.filter(
                (f) => f.paragraphId === paragraph.id && f.status === 'DETECTED'
              );
              const pCoveredFindings = recordFindings.filter(
                (f) => f.paragraphId === paragraph.id && f.status === 'COVERED_BY_REDACTION'
              );
              const pPending = recordRedactions.filter(
                (r) => r.paragraphId === paragraph.id && r.humanDecision === 'PENDING'
              );
              const pUpheldItems = recordRedactions.filter(
                (r) => r.paragraphId === paragraph.id && r.humanDecision === 'UPHELD'
              );
              const pRejectedItems = recordRedactions.filter(
                (r) => r.paragraphId === paragraph.id && r.humanDecision === 'REJECTED'
              );
              const pConflicts = recordConflicts.filter(
                (c) => c.paragraphId === paragraph.id && c.status === 'ACTIVE'
              );

              const segments = buildOriginalParagraphSegments(
                paragraph.text,
                pUpheld,
                pPending,
                pFindings
              );

              const hasManualHere = manualDraft?.paragraphId === paragraph.id;
              const manualHasEdgeSpace =
                hasManualHere &&
                manualDraft.exactQuote !== manualDraft.exactQuote.trim() &&
                manualDraft.exactQuote.trim().length > 0;
              const manualLeak = hasManualHere
                ? checkClientQuoteLeak(manualDraft.rationale, [
                    ...baseSensitiveQuotes,
                    manualDraft.exactQuote
                  ])
                : { leaked: false };
              const manualTrimmedLen = hasManualHere ? manualDraft.rationale.trim().length : 0;
              const manualDisabledReason =
                !hasManualHere || busy
                  ? null
                  : manualDraft.exactQuote.trim().length === 0
                    ? 'Enter or select an exact quote from the paragraph.'
                    : manualTrimmedLen < MIN_RATIONALE_LENGTH
                      ? `Add at least ${MIN_RATIONALE_LENGTH - manualTrimmedLen} more ${
                          MIN_RATIONALE_LENGTH - manualTrimmedLen === 1 ? 'character' : 'characters'
                        } to the legal harm rationale.`
                      : manualLeak.leaked
                        ? 'Remove the redacted text or its digits from the rationale before upholding.'
                        : null;

              const showNonVerbatimHere = nonVerbatimFeedback?.paragraphId === paragraph.id;

              return (
                <article
                  key={paragraph.id}
                  className="prr-paragraph-card"
                  data-paragraph-id={paragraph.id}
                  data-focused={focusedParagraphId === paragraph.id ? 'true' : 'false'}
                >
                  <div className="prr-paragraph-head">
                    <button
                      type="button"
                      className="prr-paragraph-anchor"
                      onClick={() => onFocusParagraph(paragraph.id)}
                      title={`Focus paragraph ${paragraph.id}`}
                    >
                      {paragraph.id}
                    </button>

                    <div className="prr-item-row-actions">
                      {!readOnly ? (
                        <button
                          type="button"
                          className="prr-btn prr-btn-sm"
                          onClick={() => openManualForParagraph(paragraph.id)}
                          disabled={busy}
                        >
                          <PrrIcon name="edit" label="" />
                          Redact Quote
                        </button>
                      ) : null}
                    </div>
                  </div>

                  {/* Immutable paragraph text with three-layer non-overlapping highlights */}
                  <p
                    className="prr-paragraph-body"
                    onMouseUp={() => handleParagraphSelection(paragraph.id, paragraph.text)}
                  >
                    {segments.map((seg, idx) => {
                      if (seg.kind === 'TEXT') {
                        return <React.Fragment key={idx}>{seg.text}</React.Fragment>;
                      }
                      if (seg.kind === 'UPHELD') {
                        return (
                          <span key={idx} className="prr-hl-upheld">
                            {seg.text}
                            <span className="prr-inline-chip prr-inline-chip-upheld">
                              <PrrIcon name="lock-locked" label="" />
                              [UPHELD · {seg.exemptionCodes.join(', ')}]
                            </span>
                          </span>
                        );
                      }
                      if (seg.kind === 'PENDING_PROPOSAL') {
                        return (
                          <span key={idx} className="prr-hl-rovo">
                            {seg.text}
                            <span className="prr-inline-chip prr-inline-chip-rovo">
                              <PrrIcon name={isSampleProposal(seg.redaction.source) ? 'file' : 'ai-agent'} label="" />
                              [{pendingChipLabel(seg.redaction.source)} · {seg.redaction.exemptionCode}]
                            </span>
                          </span>
                        );
                      }
                      return (
                        <span key={idx} className="prr-hl-pii">
                          {seg.text}
                          <span className="prr-inline-chip prr-inline-chip-pii">
                            <PrrIcon name="shield" label="" />
                            [PII · {seg.finding.piiType}]
                          </span>
                        </span>
                      );
                    })}
                  </p>

                  {/* Layer 3: Inline Precedent Conflict Callouts */}
                  {pConflicts.map((conflict) => {
                    const isWaiver = conflict.type === 'WAIVER_WARNING';
                    const isAckOpen = conflictDraft?.conflictId === conflict.id;
                    const ackLeak = isAckOpen
                      ? checkClientQuoteLeak(conflictDraft.note, baseSensitiveQuotes)
                      : { leaked: false };
                    const conflictSlice =
                      conflict.startOffset >= 0 &&
                      conflict.endOffset > conflict.startOffset &&
                      conflict.endOffset <= paragraph.text.length
                        ? paragraph.text.slice(conflict.startOffset, conflict.endOffset)
                        : '';

                    return (
                      <div
                        key={conflict.id}
                        data-testid="conflict-banner"
                        className={`prr-conflict-callout ${
                          isWaiver ? 'prr-conflict-waiver' : 'prr-conflict-consistency'
                        }`}
                        role="alert"
                      >
                        <div className="prr-item-row-head">
                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                            <PrrIcon
                              name={isWaiver ? 'error' : 'warning'}
                              label={isWaiver ? 'Waiver warning' : 'Precedent warning'}
                            />
                            <span className="prr-mono" style={{ fontWeight: 700 }}>
                              [{isWaiver ? 'WAIVER' : 'CONFLICT'}]
                            </span>
                            <strong>
                              {isWaiver
                                ? 'Public-Domain Waiver Warning'
                                : 'Exemption Consistency Conflict'}
                            </strong>
                          </div>
                          {conflict.acknowledged ? (
                            <span className="prr-lozenge prr-lozenge-success">Acknowledged</span>
                          ) : (
                            <span className="prr-lozenge prr-lozenge-danger">Action Required</span>
                          )}
                        </div>

                        <div>
                          {isWaiver ? (
                            <>
                              Exact text was previously released unredacted in{' '}
                              <strong className="prr-mono">{conflict.precedentCaseKey}</strong>.
                              Redacting it may be legally waived unless documented.
                            </>
                          ) : (
                            <>
                              Exemption{' '}
                              <strong className="prr-mono">
                                {conflict.precedentExemptionCode ?? 'b(4)'}
                              </strong>{' '}
                              was previously upheld for matching text in{' '}
                              <strong className="prr-mono">{conflict.precedentCaseKey}</strong>.
                            </>
                          )}
                        </div>

                        {conflict.acknowledged && conflict.acknowledgmentNote ? (
                          <div className="prr-case-subtitle">
                            Acknowledged by{' '}
                            {formatOfficerName(conflict.acknowledgedBy, userDisplayNames)}:{' '}
                            {conflict.acknowledgmentNote}
                          </div>
                        ) : null}

                        <div className="prr-item-row-actions">
                          <button
                            type="button"
                            className="prr-btn prr-btn-sm"
                            onClick={() => onViewPrecedentCase(conflict.precedentCaseKey)}
                          >
                            <PrrIcon name="link-external" label="" />
                            View Precedent Case ({conflict.precedentCaseKey})
                          </button>

                          {!isWaiver && !readOnly && conflictSlice ? (
                            <button
                              type="button"
                              className="prr-btn prr-btn-sm prr-btn-primary"
                              disabled={busy}
                              onClick={() =>
                                openManualForParagraph(
                                  paragraph.id,
                                  conflictSlice,
                                  conflict.precedentExemptionCode ?? 'b(4)',
                                  conflict.startOffset,
                                  conflict.precedentCaseKey
                                )
                              }
                            >
                              <PrrIcon name="check-mark" label="" />
                              Apply Precedent Exemption ({conflict.precedentExemptionCode ?? 'b(4)'})
                            </button>
                          ) : null}

                          {!conflict.acknowledged && !readOnly ? (
                            <button
                              type="button"
                              className="prr-btn prr-btn-sm"
                              disabled={busy}
                              onClick={() =>
                                setConflictDraft({ conflictId: conflict.id, note: '' })
                              }
                            >
                              {isWaiver
                                ? 'Acknowledge Waiver Risk (Note Required)'
                                : 'Acknowledge & Release Anyway (Note Required)'}
                            </button>
                          ) : null}
                        </div>

                        {isAckOpen ? (
                          <form className="prr-inline-form" onSubmit={submitConflictAck}>
                            <div className="prr-field">
                              <label className="prr-field-label" htmlFor={`ack-${conflict.id}`}>
                                Officer Acknowledgment Note (min {MIN_ACK_NOTE_LENGTH} characters,
                                must not repeat redacted quote)
                              </label>
                              <textarea
                                id={`ack-${conflict.id}`}
                                className="prr-textarea"
                                value={conflictDraft.note}
                                onChange={(e) =>
                                  setConflictDraft({ ...conflictDraft, note: e.target.value })
                                }
                                placeholder="Document the statutory or factual basis for acknowledging this precedent conflict..."
                                required
                              />
                              <span className="prr-field-hint">
                                {conflictDraft.note.trim().length} / {MIN_ACK_NOTE_LENGTH} min
                                characters
                              </span>
                              {ackLeak.leaked ? (
                                <div className="prr-field-warning" role="alert">
                                  Warning: This note appears to reproduce a redacted or sensitive
                                  quote and will be rejected by the server leak guard.
                                </div>
                              ) : null}
                            </div>
                            <div className="prr-item-row-actions">
                              <button
                                type="submit"
                                className="prr-btn prr-btn-sm prr-btn-primary"
                                disabled={
                                  busy ||
                                  conflictDraft.note.trim().length < MIN_ACK_NOTE_LENGTH ||
                                  ackLeak.leaked
                                }
                              >
                                Record Acknowledgment
                              </button>
                              <button
                                type="button"
                                className="prr-btn prr-btn-sm"
                                onClick={() => setConflictDraft(null)}
                              >
                                Cancel
                              </button>
                            </div>
                          </form>
                        ) : null}
                      </div>
                    );
                  })}

                  {/* Manual Quote Redaction Form (Selection or Button Triggered) */}
                  {hasManualHere ? (
                    <form
                      className="prr-inline-form"
                      data-testid="manual-redaction-form"
                      onSubmit={submitManualRedaction}
                      onMouseUp={(e) => e.stopPropagation()}
                    >
                      <div className="prr-item-row-head">
                        <strong>
                          Redact Exact Quote in {paragraph.id}
                          {manualDraft.fromPrecedent
                            ? ` (Pre-filled from ${manualDraft.fromPrecedent})`
                            : ''}
                        </strong>
                        <button
                          type="button"
                          className="prr-btn prr-btn-sm prr-btn-subtle"
                          aria-label="Close manual redaction form"
                          onClick={() => setManualDraft(null)}
                        >
                          <PrrIcon name="close" label="Close" />
                        </button>
                      </div>

                      <div className="prr-field">
                        <label className="prr-field-label" htmlFor={`quote-${paragraph.id}`}>
                          Exact Verbatim Quote
                        </label>
                        <input
                          id={`quote-${paragraph.id}`}
                          className="prr-input prr-mono"
                          type="text"
                          value={manualDraft.exactQuote}
                          onChange={(e) => {
                            const nextQuote = e.target.value;
                            const nextStart = paragraph.text.indexOf(nextQuote);
                            setManualDraft({
                              ...manualDraft,
                              exactQuote: nextQuote,
                              ...(nextStart >= 0 ? { startOffset: nextStart } : {})
                            });
                          }}
                          placeholder="Copy an exact verbatim substring from this paragraph"
                          required
                        />
                        {manualHasEdgeSpace ? (
                          <div className="prr-item-row-actions" style={{ marginTop: 4 }}>
                            <span className="prr-field-hint">
                              Selection has leading or trailing whitespace.
                            </span>
                            <button
                              type="button"
                              className="prr-btn prr-btn-sm"
                              onClick={() => {
                                const trimmed = manualDraft.exactQuote.trim();
                                const trimmedStart = paragraph.text.indexOf(trimmed);
                                setManualDraft({
                                  ...manualDraft,
                                  exactQuote: trimmed,
                                  ...(trimmedStart >= 0 ? { startOffset: trimmedStart } : {})
                                });
                              }}
                            >
                              Trim Edge Whitespace
                            </button>
                          </div>
                        ) : null}
                        <span className="prr-field-hint">
                          Case-wide leak closure: upholding this quote blacks out every verbatim
                          occurrence of this exact text across all records in this case.
                        </span>
                      </div>

                      {showNonVerbatimHere ? (
                        <div className="prr-banner prr-banner-danger" role="alert">
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, width: '100%' }}>
                            <strong>{nonVerbatimFeedback.message}</strong>
                            <span className="prr-field-hint">
                              Copy an exact verbatim substring from target paragraph{' '}
                              {nonVerbatimFeedback.paragraphId}:
                            </span>
                            <code
                              className="prr-mono"
                              style={{
                                display: 'block',
                                padding: 8,
                                borderRadius: 4,
                                background: 'var(--ds-surface, #ffffff)',
                                border: '1px solid var(--ds-border, #091e4224)',
                                color: 'var(--ds-text, #172b4d)',
                                whiteSpace: 'pre-wrap'
                              }}
                            >
                              {nonVerbatimFeedback.targetParagraphText}
                            </code>
                          </div>
                        </div>
                      ) : null}

                      <div className="prr-field">
                        <label className="prr-field-label" htmlFor={`code-${paragraph.id}`}>
                          Statutory Exemption Code
                        </label>
                        <select
                          id={`code-${paragraph.id}`}
                          className="prr-select"
                          value={manualDraft.exemptionCode}
                          onChange={(e) =>
                            setManualDraft({
                              ...manualDraft,
                              exemptionCode: e.target.value as ExemptionCode
                            })
                          }
                        >
                          {EXEMPTION_CATALOG.map((ex) => (
                            <option key={ex.code} value={ex.code}>
                              {ex.code} — {ex.title}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div className="prr-field">
                        <label className="prr-field-label" htmlFor={`rat-${paragraph.id}`}>
                          Legal Harm Rationale (min {MIN_RATIONALE_LENGTH} characters; never repeat
                          the redacted text)
                        </label>
                        <textarea
                          id={`rat-${paragraph.id}`}
                          className="prr-textarea"
                          value={manualDraft.rationale}
                          onChange={(e) =>
                            setManualDraft({ ...manualDraft, rationale: e.target.value })
                          }
                          placeholder="Explain the foreseeable statutory harm supporting this exemption..."
                          required
                        />
                        <span className="prr-field-hint">
                          {manualDraft.rationale.trim().length} / {MIN_RATIONALE_LENGTH} min
                          characters
                        </span>
                        {manualLeak.leaked ? (
                          <div className="prr-field-warning" role="alert">
                            Warning: Rationale appears to contain the redacted quote or its digits
                            and will be rejected to prevent public Vaughn log leakage.
                          </div>
                        ) : null}
                      </div>

                      <div className="prr-item-row-actions">
                        <button
                          type="submit"
                          className="prr-btn prr-btn-sm prr-btn-primary"
                          disabled={
                            busy ||
                            manualDraft.exactQuote.trim().length === 0 ||
                            manualTrimmedLen < MIN_RATIONALE_LENGTH ||
                            manualLeak.leaked
                          }
                        >
                          <PrrIcon name="lock-locked" label="" />
                          Uphold Manual Redaction
                        </button>
                        <button
                          type="button"
                          className="prr-btn prr-btn-sm"
                          onClick={() => setManualDraft(null)}
                        >
                          Cancel
                        </button>
                      </div>
                      {manualDisabledReason ? (
                        <span
                          className="prr-field-hint"
                          data-testid="manual-redaction-disabled-hint"
                        >
                          {manualDisabledReason}
                        </span>
                      ) : null}
                    </form>
                  ) : null}

                  {/* Action Tray for PII Hits, Pending Rovo Proposals, Upheld & Rejected Redactions */}
                  {pFindings.length > 0 ||
                  pCoveredFindings.length > 0 ||
                  pPending.length > 0 ||
                  pUpheldItems.length > 0 ||
                  pRejectedItems.length > 0 ? (
                    <div className="prr-action-tray">
                      {/* Auto-resolved PII hits covered by an upheld redaction */}
                      {pCoveredFindings.map((finding) => (
                        <div
                          key={finding.id}
                          className="prr-item-row"
                          data-testid="pii-covered-row"
                          style={{
                            background: 'var(--ds-surface-sunken, #f7f8f9)',
                            border: '1px solid var(--ds-border, #091e4224)'
                          }}
                        >
                          <div className="prr-item-row-head">
                            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                              <PrrIcon name="status-verified" label="Covered by upheld redaction" />
                              <span className="prr-lozenge prr-lozenge-success prr-mono">
                                PII · {finding.piiType}
                              </span>
                              <span className="prr-case-subtitle">
                                Covered by upheld redaction
                              </span>
                            </div>
                          </div>
                        </div>
                      ))}

                      {/* Layer 1: Deterministic PII Radar Hits */}
                      {pFindings.map((finding) => {
                        const isOpen = piiDraft?.findingId === finding.id;
                        const leakCheck = isOpen
                          ? checkClientQuoteLeak(piiDraft.text, [
                              ...baseSensitiveQuotes,
                              finding.exactQuote
                            ])
                          : { leaked: false };
                        const minLen =
                          piiDraft?.mode === 'DISMISS' ? MIN_ACK_NOTE_LENGTH : MIN_RATIONALE_LENGTH;

                        return (
                          <div key={finding.id} className="prr-item-row prr-item-row-pii">
                            <div className="prr-item-row-head">
                              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                                <PrrIcon name="shield" label="PII pre-screen radar" />
                                <span className="prr-lozenge prr-lozenge-warning prr-mono">
                                  PII · {finding.piiType}
                                </span>
                                <span className="prr-mono">{finding.exactQuote}</span>
                                <span className="prr-case-subtitle">
                                  Suggested: {finding.suggestedExemptionCode}
                                </span>
                              </div>
                              {!readOnly ? (
                                <div className="prr-item-row-actions">
                                  <button
                                    type="button"
                                    className="prr-btn prr-btn-sm prr-btn-primary"
                                    disabled={busy}
                                    onClick={() =>
                                      setPiiDraft({
                                        findingId: finding.id,
                                        mode: 'CONVERT',
                                        exemptionCode: finding.suggestedExemptionCode,
                                        text: defaultRationaleForPii(finding.piiType)
                                      })
                                    }
                                  >
                                    <PrrIcon name="lock-locked" label="" />
                                    Convert ({finding.suggestedExemptionCode})
                                  </button>
                                  <button
                                    type="button"
                                    className="prr-btn prr-btn-sm"
                                    disabled={busy}
                                    onClick={() =>
                                      setPiiDraft({
                                        findingId: finding.id,
                                        mode: 'DISMISS',
                                        exemptionCode: finding.suggestedExemptionCode,
                                        text: ''
                                      })
                                    }
                                  >
                                    Dismiss
                                  </button>
                                </div>
                              ) : null}
                            </div>

                            {isOpen ? (
                              <form className="prr-inline-form" onSubmit={submitPiiAction}>
                                {piiDraft.mode === 'CONVERT' ? (
                                  <div className="prr-field">
                                    <label className="prr-field-label" htmlFor={`pii-code-${finding.id}`}>
                                      Exemption Code
                                    </label>
                                    <select
                                      id={`pii-code-${finding.id}`}
                                      className="prr-select"
                                      value={piiDraft.exemptionCode}
                                      onChange={(e) =>
                                        setPiiDraft({
                                          ...piiDraft,
                                          exemptionCode: e.target.value as ExemptionCode
                                        })
                                      }
                                    >
                                      {EXEMPTION_CATALOG.map((ex) => (
                                        <option key={ex.code} value={ex.code}>
                                          {ex.code} — {ex.title}
                                        </option>
                                      ))}
                                    </select>
                                    <span className="prr-field-hint">
                                      Converting upholds this redaction and blacks out every
                                      verbatim occurrence across the entire case.
                                    </span>
                                  </div>
                                ) : null}

                                <div className="prr-field">
                                  <label className="prr-field-label" htmlFor={`pii-txt-${finding.id}`}>
                                    {piiDraft.mode === 'CONVERT'
                                      ? `Legal Harm Rationale (min ${MIN_RATIONALE_LENGTH} chars)`
                                      : `Dismissal Note (min ${MIN_ACK_NOTE_LENGTH} chars)`}
                                  </label>
                                  <textarea
                                    id={`pii-txt-${finding.id}`}
                                    className="prr-textarea"
                                    value={piiDraft.text}
                                    onChange={(e) =>
                                      setPiiDraft({ ...piiDraft, text: e.target.value })
                                    }
                                    placeholder={
                                      piiDraft.mode === 'CONVERT'
                                        ? 'Explain the foreseeable privacy or financial harm without repeating the PII...'
                                        : 'Explain why this detection is a false positive or public record...'
                                    }
                                    required
                                  />
                                  <span className="prr-field-hint">
                                    {piiDraft.text.trim().length} / {minLen} min characters
                                  </span>
                                  {leakCheck.leaked ? (
                                    <div className="prr-field-warning" role="alert">
                                      Warning: Do not repeat the detected PII value in public
                                      rationale or dismissal notes.
                                    </div>
                                  ) : null}
                                </div>

                                <div className="prr-item-row-actions">
                                  <button
                                    type="submit"
                                    className="prr-btn prr-btn-sm prr-btn-primary"
                                    disabled={
                                      busy ||
                                      piiDraft.text.trim().length < minLen ||
                                      leakCheck.leaked
                                    }
                                  >
                                    {piiDraft.mode === 'CONVERT'
                                      ? 'Confirm & Uphold Redaction'
                                      : 'Confirm Dismissal'}
                                  </button>
                                  <button
                                    type="button"
                                    className="prr-btn prr-btn-sm"
                                    onClick={() => setPiiDraft(null)}
                                  >
                                    Cancel
                                  </button>
                                </div>
                              </form>
                            ) : null}
                          </div>
                        );
                      })}

                      {/* Layer 2: Pending Rovo Proposals */}
                      {pPending.map((prop) => {
                        const isOpen = proposalDraft?.redactionId === prop.id;
                        const ratLeak = isOpen
                          ? checkClientQuoteLeak(proposalDraft.rationale, [
                              ...baseSensitiveQuotes,
                              prop.exactQuote
                            ])
                          : { leaked: false };
                        const noteLeak = isOpen
                          ? checkClientQuoteLeak(proposalDraft.decisionNote, [
                              ...baseSensitiveQuotes,
                              prop.exactQuote
                            ])
                          : { leaked: false };

                        return (
                          <div key={prop.id} className="prr-item-row prr-item-row-rovo">
                            <div className="prr-item-row-head">
                              <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                                {isSampleProposal(prop.source) ? (
                                  <PrrIcon name="file" label="Sample data" />
                                ) : (
                                  <PrrIcon name="ai-agent" label={prop.source === 'AI_REVIEW' ? 'AI review' : 'Public Records Officer'} />
                                )}
                                <span
                                  className="prr-lozenge prr-lozenge-discovery prr-mono"
                                  data-testid="proposal-source-pill"
                                >
                                  {pendingProposalLabel(prop.source)} · {prop.exemptionCode}
                                </span>
                                <strong>{getExemptionTitle(prop.exemptionCode)}</strong>
                              </div>

                              {!readOnly ? (
                                <div className="prr-item-row-actions">
                                  <button
                                    type="button"
                                    className="prr-btn prr-btn-sm prr-btn-primary"
                                    disabled={busy}
                                    onClick={() =>
                                      void onDecideRedaction({
                                        redactionId: prop.id,
                                        decision: 'UPHELD'
                                      })
                                    }
                                  >
                                    <PrrIcon name="check-mark" label="" />
                                    Uphold
                                  </button>
                                  <button
                                    type="button"
                                    className="prr-btn prr-btn-sm"
                                    disabled={busy}
                                    onClick={() =>
                                      setProposalDraft({
                                        redactionId: prop.id,
                                        decision: 'UPHELD',
                                        exemptionCode: prop.exemptionCode,
                                        rationale: prop.rationale,
                                        decisionNote: ''
                                      })
                                    }
                                  >
                                    <PrrIcon name="edit" label="" />
                                    Edit Code
                                  </button>
                                  <button
                                    type="button"
                                    className="prr-btn prr-btn-sm"
                                    disabled={busy}
                                    onClick={() =>
                                      setProposalDraft({
                                        redactionId: prop.id,
                                        decision: 'REJECTED',
                                        exemptionCode: prop.exemptionCode,
                                        rationale: prop.rationale,
                                        decisionNote: ''
                                      })
                                    }
                                  >
                                    <PrrIcon name="close" label="" />
                                    Reject
                                  </button>
                                </div>
                              ) : null}
                            </div>

                            <div>
                              <strong>Proposed Rationale:</strong> {prop.rationale}
                            </div>

                            {isOpen ? (
                              <form className="prr-inline-form" onSubmit={submitProposalDecision}>
                                {proposalDraft.decision === 'UPHELD' ? (
                                  <>
                                    <div className="prr-field">
                                      <label
                                        className="prr-field-label"
                                        htmlFor={`prop-code-${prop.id}`}
                                      >
                                        Exemption Code
                                      </label>
                                      <select
                                        id={`prop-code-${prop.id}`}
                                        className="prr-select"
                                        value={proposalDraft.exemptionCode}
                                        onChange={(e) =>
                                          setProposalDraft({
                                            ...proposalDraft,
                                            exemptionCode: e.target.value as ExemptionCode
                                          })
                                        }
                                      >
                                        {EXEMPTION_CATALOG.map((ex) => (
                                          <option key={ex.code} value={ex.code}>
                                            {ex.code} — {ex.title}
                                          </option>
                                        ))}
                                      </select>
                                    </div>
                                    <div className="prr-field">
                                      <label
                                        className="prr-field-label"
                                        htmlFor={`prop-rat-${prop.id}`}
                                      >
                                        Legal Harm Rationale (min {MIN_RATIONALE_LENGTH} chars)
                                      </label>
                                      <textarea
                                        id={`prop-rat-${prop.id}`}
                                        className="prr-textarea"
                                        value={proposalDraft.rationale}
                                        onChange={(e) =>
                                          setProposalDraft({
                                            ...proposalDraft,
                                            rationale: e.target.value
                                          })
                                        }
                                        required
                                      />
                                      <span className="prr-field-hint">
                                        {proposalDraft.rationale.trim().length} /{' '}
                                        {MIN_RATIONALE_LENGTH} min characters · Upholding blacks out
                                        every verbatim occurrence across the case.
                                      </span>
                                      {ratLeak.leaked ? (
                                        <div className="prr-field-warning" role="alert">
                                          Warning: Rationale appears to repeat a redacted quote.
                                        </div>
                                      ) : null}
                                    </div>
                                  </>
                                ) : null}

                                <div className="prr-field">
                                  <label
                                    className="prr-field-label"
                                    htmlFor={`prop-note-${prop.id}`}
                                  >
                                    Officer Decision Note (optional)
                                  </label>
                                  <input
                                    id={`prop-note-${prop.id}`}
                                    className="prr-input"
                                    type="text"
                                    value={proposalDraft.decisionNote}
                                    onChange={(e) =>
                                      setProposalDraft({
                                        ...proposalDraft,
                                        decisionNote: e.target.value
                                      })
                                    }
                                    placeholder="Optional officer audit note..."
                                  />
                                  {noteLeak.leaked ? (
                                    <div className="prr-field-warning" role="alert">
                                      Warning: Officer note must not reproduce the redacted quote.
                                    </div>
                                  ) : null}
                                </div>

                                <div className="prr-item-row-actions">
                                  <button
                                    type="submit"
                                    className={`prr-btn prr-btn-sm ${
                                      proposalDraft.decision === 'UPHELD'
                                        ? 'prr-btn-primary'
                                        : 'prr-btn-danger'
                                    }`}
                                    disabled={
                                      busy ||
                                      noteLeak.leaked ||
                                      (proposalDraft.decision === 'UPHELD' &&
                                        (proposalDraft.rationale.trim().length <
                                          MIN_RATIONALE_LENGTH ||
                                          ratLeak.leaked))
                                    }
                                  >
                                    {proposalDraft.decision === 'UPHELD'
                                      ? 'Confirm & Uphold'
                                      : 'Confirm Rejection'}
                                  </button>
                                  <button
                                    type="button"
                                    className="prr-btn prr-btn-sm"
                                    onClick={() => setProposalDraft(null)}
                                  >
                                    Cancel
                                  </button>
                                </div>
                              </form>
                            ) : null}
                          </div>
                        );
                      })}

                      {/* Upheld Redactions */}
                      {pUpheldItems.map((item) => (
                        <div key={item.id} className="prr-item-row prr-item-row-upheld">
                          <div className="prr-item-row-head">
                            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                              <PrrIcon name="lock-locked" label="" />
                              <span className="prr-lozenge prr-lozenge-danger prr-mono">
                                UPHELD · {item.exemptionCode}
                              </span>
                              <span>{item.rationale}</span>
                            </div>
                            {!readOnly ? (
                              <button
                                type="button"
                                className="prr-btn prr-btn-sm"
                                disabled={busy}
                                onClick={() =>
                                  void onDecideRedaction({
                                    redactionId: item.id,
                                    decision: 'REJECTED',
                                    decisionNote: 'Officer reversed upheld redaction during review.'
                                  })
                                }
                              >
                                <PrrIcon name="undo" label="" />
                                Undo / Reject
                              </button>
                            ) : null}
                          </div>
                        </div>
                      ))}

                      {/* Rejected Redactions */}
                      {pRejectedItems.map((item) => (
                        <div
                          key={item.id}
                          className="prr-item-row"
                          style={{
                            background: 'var(--ds-surface-sunken, #f7f8f9)',
                            border: '1px solid var(--ds-border, #091e4224)'
                          }}
                        >
                          <div className="prr-item-row-head">
                            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                              <span className="prr-lozenge prr-lozenge-neutral prr-mono">
                                REJECTED · {item.exemptionCode}
                              </span>
                              <span className="prr-case-subtitle">{item.rationale}</span>
                            </div>
                            {!readOnly ? (
                              <button
                                type="button"
                                className="prr-btn prr-btn-sm"
                                disabled={busy}
                                onClick={() =>
                                  void onDecideRedaction({
                                    redactionId: item.id,
                                    decision: 'UPHELD'
                                  })
                                }
                              >
                                <PrrIcon name="check-mark" label="" />
                                Re-uphold
                              </button>
                            ) : null}
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </article>
              );
            })}
        </div>
      )}
    </section>
  );
}
