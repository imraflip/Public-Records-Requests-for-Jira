import React from 'react';
import type { ResponsiveRecord } from '../types/contracts';
import { PrrIcon } from './Icons';

export type TriageFilter = 'ALL' | 'PII' | 'PROPOSALS' | 'CONFLICTS' | 'UPHELD';

export interface RecordStripCounts {
  totalParagraphs: number;
  piiDetected: number;
  pendingProposals: number;
  activeConflicts: number;
  upheldRedactions: number;
}

export interface RecordStripProps {
  records: readonly ResponsiveRecord[];
  activeRecordId: string | null;
  triageFilter: TriageFilter;
  counts: RecordStripCounts;
  readOnly: boolean;
  busy: boolean;
  onSelectRecord: (recordId: string) => void;
  onOpenIngestModal: () => void;
  onRescanPii: () => void;
  onSelectTriageFilter: (filter: TriageFilter) => void;
}

function sourceTypeLabel(type: ResponsiveRecord['sourceType']): string {
  switch (type) {
    case 'CONFLUENCE_PAGE':
      return 'Confluence';
    case 'JIRA_ISSUE_THREAD':
      return 'Jira Thread';
    case 'STRUCTURED_PASTE':
      return 'Paste';
    case 'EMAIL_PASTE':
      return 'Email';
    case 'JIRA_ATTACHMENT':
      return 'Attachment';
  }
}

export function RecordStrip({
  records,
  activeRecordId,
  triageFilter,
  counts,
  readOnly,
  busy,
  onSelectRecord,
  onOpenIngestModal,
  onRescanPii,
  onSelectTriageFilter
}: RecordStripProps): React.ReactElement {
  return (
    <nav className="prr-record-strip" aria-label="Responsive records and triage filters">
      <div className="prr-record-tabs-row">
        <div className="prr-record-tabs" role="tablist" aria-label="Ingested responsive records">
          {records.length === 0 ? (
            <span className="prr-case-subtitle">
              No responsive records ingested yet. Ingest a Confluence page, Jira thread, or pasted
              record to begin redaction review.
            </span>
          ) : (
            records.map((rec, idx) => {
              const selected = rec.recordId === activeRecordId;
              return (
                <button
                  key={rec.recordId}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  className="prr-record-tab"
                  onClick={() => onSelectRecord(rec.recordId)}
                >
                  <PrrIcon name="file" label="" />
                  <span>
                    Record {idx + 1}: {rec.title}
                  </span>
                  <span className="prr-lozenge prr-lozenge-neutral">
                    {sourceTypeLabel(rec.sourceType)} · {rec.paragraphs.length}P
                  </span>
                </button>
              );
            })
          )}
        </div>

        <div className="prr-header-right">
          {activeRecordId ? (
            <button
              type="button"
              className="prr-btn prr-btn-sm"
              onClick={onRescanPii}
              disabled={readOnly || busy}
              title="Re-run deterministic PII Radar across this record"
            >
              <PrrIcon name="shield" label="" />
              Rescan PII
            </button>
          ) : null}

          <button
            type="button"
            className="prr-btn prr-btn-sm prr-btn-primary"
            onClick={onOpenIngestModal}
            disabled={readOnly || busy}
          >
            <PrrIcon name="add" label="" />
            Ingest Record
          </button>
        </div>
      </div>

      {records.length > 0 ? (
        <div className="prr-triage-row" role="group" aria-label="Triage paragraph filters">
          <span className="prr-case-subtitle" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <PrrIcon name="filter" label="" />
            Triage:
          </span>

          <button
            type="button"
            className="prr-triage-pill"
            aria-pressed={triageFilter === 'ALL'}
            onClick={() => onSelectTriageFilter('ALL')}
          >
            All Paragraphs ({counts.totalParagraphs})
          </button>

          <button
            type="button"
            className="prr-triage-pill"
            aria-pressed={triageFilter === 'PII'}
            onClick={() => onSelectTriageFilter('PII')}
          >
            <PrrIcon name="shield" label="" />
            PII Radar Hits ({counts.piiDetected})
          </button>

          <button
            type="button"
            className="prr-triage-pill"
            aria-pressed={triageFilter === 'PROPOSALS'}
            onClick={() => onSelectTriageFilter('PROPOSALS')}
          >
            <PrrIcon name="ai-agent" label="" />
            Pending Proposals ({counts.pendingProposals})
          </button>

          <button
            type="button"
            className="prr-triage-pill"
            aria-pressed={triageFilter === 'CONFLICTS'}
            onClick={() => onSelectTriageFilter('CONFLICTS')}
          >
            <PrrIcon name="warning" label="" />
            Precedent Conflicts ({counts.activeConflicts})
          </button>

          <button
            type="button"
            className="prr-triage-pill"
            aria-pressed={triageFilter === 'UPHELD'}
            onClick={() => onSelectTriageFilter('UPHELD')}
          >
            <PrrIcon name="lock-locked" label="" />
            Upheld Redactions ({counts.upheldRedactions})
          </button>
        </div>
      ) : null}
    </nav>
  );
}
