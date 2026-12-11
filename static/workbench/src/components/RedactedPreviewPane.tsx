/**
 * Live Black-Bar Redacted Preview Pane.
 *
 * ZERO-LEAKAGE STRUCTURAL BOUNDARY:
 * This component intentionally accepts ONLY `ProjectedRecord` (from
 * `projectRedactedRecord`) and quote-free `SafeRedactionProvenance` metadata.
 * Unredacted source text and `exactQuote` strings are never passed into this
 * component and can never appear anywhere in its DOM, attributes, or inspector.
 */
import React, { useState } from 'react';
import type { ExemptionCode, RedactionSource } from '../types/contracts';
import { getExemptionTitle } from '../types/contracts';
import type { ProjectedRecord } from '../utils/redactionProjection';
import { PrrIcon } from './Icons';
import { SAMPLE_PROPOSAL_LABEL } from '../utils/proposalLabels';

export interface SafeRedactionProvenance {
  readonly id: string;
  readonly paragraphId: string;
  readonly exemptionCode: ExemptionCode;
  readonly rationale: string;
  readonly source: RedactionSource;
  readonly decidedBy?: string;
  readonly decidedAt?: string;
  readonly decisionNote?: string;
}

export interface RedactedPreviewPaneProps {
  recordTitle: string | null;
  projectedRecord: ProjectedRecord | null;
  provenanceById: ReadonlyMap<string, SafeRedactionProvenance>;
  userDisplayNames: Readonly<Record<string, string>>;
  visibleParagraphIds: ReadonlySet<string> | null;
  focusedParagraphId: string | null;
  hiddenOnNarrow: boolean;
  onFocusParagraph: (paragraphId: string, jumpToOriginal?: boolean) => void;
  scrollContainerRef?: React.RefObject<HTMLDivElement>;
  onScrollSync?: () => void;
}

function sourceLabel(source: RedactionSource): string {
  switch (source) {
    case 'OFFICER_MANUAL':
      return 'Officer Manual Selection';
    case 'PII_RADAR':
      return 'Deterministic PII Radar (Officer Converted)';
    case 'ROVO_AGENT':
      return 'Rovo Proposal (Officer Upheld)';
    case 'SAMPLE_PROPOSAL':
      return `${SAMPLE_PROPOSAL_LABEL} (Officer Upheld)`;
    case 'AI_REVIEW':
      return 'AI Review Proposal (Officer Upheld)';
  }
}

export function RedactedPreviewPane({
  recordTitle,
  projectedRecord,
  provenanceById,
  userDisplayNames,
  visibleParagraphIds,
  focusedParagraphId,
  hiddenOnNarrow,
  onFocusParagraph,
  scrollContainerRef,
  onScrollSync
}: RedactedPreviewPaneProps): React.ReactElement {
  const [selectedInspection, setSelectedInspection] = useState<{
    paragraphId: string;
    exemptionCodes: ExemptionCode[];
    redactionIds: string[];
  } | null>(null);

  const handleInspectBlackBar = (
    paragraphId: string,
    exemptionCodes: ExemptionCode[],
    redactionIds: string[]
  ): void => {
    setSelectedInspection({ paragraphId, exemptionCodes, redactionIds });
    onFocusParagraph(paragraphId, false);
  };

  const inspectedItems: SafeRedactionProvenance[] = selectedInspection
    ? selectedInspection.redactionIds
        .map((id) => provenanceById.get(id))
        .filter((item): item is SafeRedactionProvenance => item !== undefined)
    : [];

  return (
    <section
      className="prr-pane"
      data-testid="redacted-preview-pane"
      data-hidden-narrow={hiddenOnNarrow ? 'true' : 'false'}
      aria-labelledby="prr-redacted-pane-heading"
    >
      <div className="prr-pane-header">
        <h2 id="prr-redacted-pane-heading" className="prr-pane-title">
          <PrrIcon name="eye-open" label="" />
          Live Black-Bar Redacted Preview
        </h2>
        <span className="prr-pane-meta">
          {projectedRecord
            ? `${projectedRecord.totalRedactedSpans} upheld black bar${projectedRecord.totalRedactedSpans === 1 ? '' : 's'} · Public disclosure view`
            : 'Public disclosure view'}
        </span>
      </div>

      {!projectedRecord ? (
        <div className="prr-pane-scroll">
          <p className="prr-case-subtitle">
            Select or ingest a responsive record to preview the public-facing redacted disclosure.
          </p>
        </div>
      ) : (
        <>
          <div
            className="prr-pane-scroll"
            ref={scrollContainerRef}
            onScroll={onScrollSync}
          >
            {recordTitle ? (
              <div className="prr-case-subtitle">
                Public disclosure projection for <strong>{recordTitle}</strong>. Only officer-upheld
                redactions become black bars; pending proposals and unresolved PII hits remain
                visible until upheld.
              </div>
            ) : null}

            {projectedRecord.paragraphs
              .filter((p) => visibleParagraphIds === null || visibleParagraphIds.has(p.id))
              .map((paragraph) => (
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
                      onClick={() => onFocusParagraph(paragraph.id, false)}
                      title={`Focus paragraph ${paragraph.id}`}
                    >
                      {paragraph.id}
                    </button>
                    {paragraph.redactedSpanCount > 0 ? (
                      <span className="prr-lozenge prr-lozenge-neutral">
                        {paragraph.redactedSpanCount} redacted
                      </span>
                    ) : (
                      <span className="prr-case-subtitle">Disclosed in full</span>
                    )}
                  </div>

                  <p className="prr-paragraph-body">
                    {paragraph.segments.map((seg, idx) => {
                      if (seg.kind === 'TEXT') {
                        return <React.Fragment key={idx}>{seg.text}</React.Fragment>;
                      }

                      const codesLabel = seg.exemptionCodes.join(', ');
                      const titlesLabel = seg.exemptionCodes
                        .map((code) => `${code}: ${getExemptionTitle(code)}`)
                        .join('; ');

                      return (
                        <mark
                          key={idx}
                          className="prr-black-bar"
                          data-testid="black-bar"
                          role="note"
                          tabIndex={0}
                          aria-label={`Redacted under Exemption ${codesLabel} (${titlesLabel})`}
                          style={{ minWidth: `${seg.widthCh}ch` }}
                          onClick={() =>
                            handleInspectBlackBar(paragraph.id, seg.exemptionCodes, seg.redactionIds)
                          }
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              handleInspectBlackBar(
                                paragraph.id,
                                seg.exemptionCodes,
                                seg.redactionIds
                              );
                            }
                          }}
                        >
                          [{codesLabel}]
                        </mark>
                      );
                    })}
                  </p>
                </article>
              ))}
          </div>

          {selectedInspection ? (
            <aside
              className="prr-provenance-card"
              data-testid="provenance-card"
              aria-label="Redaction Decision Provenance"
            >
              <div className="prr-item-row-head">
                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <PrrIcon name="status-verified" label="" />
                  <strong>
                    Decision Provenance · {selectedInspection.paragraphId} · [
                    {selectedInspection.exemptionCodes.join(', ')}]
                  </strong>
                </div>
                <div className="prr-item-row-actions">
                  <button
                    type="button"
                    className="prr-btn prr-btn-sm"
                    onClick={() => onFocusParagraph(selectedInspection.paragraphId, true)}
                  >
                    <PrrIcon name="arrow-left" label="" />
                    Jump to Original Source
                  </button>
                  <button
                    type="button"
                    className="prr-btn prr-btn-sm prr-btn-subtle"
                    aria-label="Close provenance card"
                    onClick={() => setSelectedInspection(null)}
                  >
                    <PrrIcon name="close" label="Close" />
                  </button>
                </div>
              </div>

              {inspectedItems.length === 0 ? (
                <p className="prr-case-subtitle" style={{ margin: 0 }}>
                  Case-wide leak closure applied from an upheld exemption in this case.
                </p>
              ) : (
                inspectedItems.map((prov) => (
                  <div
                    key={prov.id}
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 4,
                      paddingTop: 6,
                      borderTop: '1px solid var(--ds-border, #091e4214)'
                    }}
                  >
                    <div>
                      <span className="prr-lozenge prr-lozenge-danger prr-mono">
                        {prov.exemptionCode}
                      </span>{' '}
                      <strong>{getExemptionTitle(prov.exemptionCode)}</strong>
                    </div>
                    <div>
                      <strong>Rationale:</strong> {prov.rationale}
                    </div>
                    <div className="prr-case-subtitle">
                      Source: {sourceLabel(prov.source)}
                      {prov.decidedBy
                        ? ` · Decided by ${userDisplayNames[prov.decidedBy] ?? 'an officer'}`
                        : ''}
                      {prov.decidedAt ? ` · ${prov.decidedAt.slice(0, 19).replace('T', ' ')} UTC` : ''}
                    </div>
                    {prov.decisionNote ? (
                      <div className="prr-case-subtitle">
                        <strong>Officer note:</strong> {prov.decisionNote}
                      </div>
                    ) : null}
                  </div>
                ))
              )}
            </aside>
          ) : null}
        </>
      )}
    </section>
  );
}
