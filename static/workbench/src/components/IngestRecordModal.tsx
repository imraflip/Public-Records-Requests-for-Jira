import React, { useEffect, useState } from 'react';
import { prrApi } from '../api/bridgeClient';
import type {
  ConfluenceAvailability,
  ConfluencePageRef,
  ConfluenceSpace,
  IngestSourcePayload
} from '../types/contracts';
import { MAX_RECORD_BYTES } from '../types/contracts';
import { utf8ByteLength } from '../utils/redactionProjection';
import { PrrIcon } from './Icons';

export interface IngestRecordModalProps {
  open: boolean;
  confluence: ConfluenceAvailability;
  busy: boolean;
  errorMessage: string | null;
  onClose: () => void;
  onSubmit: (source: IngestSourcePayload) => Promise<boolean>;
}

type IngestTab = 'STRUCTURED_PASTE' | 'JIRA_ISSUE_THREAD' | 'CONFLUENCE_PAGE';

export function IngestRecordModal({
  open,
  confluence,
  busy,
  errorMessage,
  onClose,
  onSubmit
}: IngestRecordModalProps): React.ReactElement | null {
  const [tab, setTab] = useState<IngestTab>('STRUCTURED_PASTE');

  // Structured Paste fields
  const [title, setTitle] = useState('');
  const [custodianLabel, setCustodianLabel] = useState('');
  const [rawText, setRawText] = useState('');

  // Jira Thread fields
  const [sourceIssueKey, setSourceIssueKey] = useState('');

  // Confluence picker fields
  const [spaces, setSpaces] = useState<ConfluenceSpace[]>([]);
  const [selectedSpaceId, setSelectedSpaceId] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  const [pages, setPages] = useState<ConfluencePageRef[]>([]);
  const [selectedPageId, setSelectedPageId] = useState('');
  const [loadingConfluence, setLoadingConfluence] = useState(false);
  const [confluenceNote, setConfluenceNote] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  useEffect(() => {
    if (!open || !confluence.available || tab !== 'CONFLUENCE_PAGE') return;
    let active = true;
    setLoadingConfluence(true);
    setConfluenceNote(null);

    void (async () => {
      const [spacesRes, pagesRes] = await Promise.all([
        prrApi.listConfluenceSpaces(),
        prrApi.searchConfluencePages({
          ...(selectedSpaceId ? { spaceId: selectedSpaceId } : {}),
          ...(searchTerm.trim() ? { titleContains: searchTerm.trim() } : {})
        })
      ]);
      if (!active) return;
      if (spacesRes.ok && spacesRes.data.available) {
        setSpaces(spacesRes.data.items);
      }
      if (pagesRes.ok) {
        if (!pagesRes.data.available) {
          setPages([]);
          setConfluenceNote('Confluence is not connected or accessible for this account.');
        } else {
          setPages(pagesRes.data.items);
        }
      } else {
        setConfluenceNote(pagesRes.message);
      }
      setLoadingConfluence(false);
    })();

    return () => {
      active = false;
    };
  }, [open, confluence.available, tab, selectedSpaceId, searchTerm]);

  if (!open) return null;

  const byteCount = utf8ByteLength(rawText);
  const exceedsLimit = byteCount > MAX_RECORD_BYTES;

  const handleSubmit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    let payload: IngestSourcePayload;
    if (tab === 'STRUCTURED_PASTE') {
      payload = {
        type: 'STRUCTURED_PASTE',
        title: title.trim(),
        ...(custodianLabel.trim() ? { custodianLabel: custodianLabel.trim() } : {}),
        rawText
      };
    } else if (tab === 'JIRA_ISSUE_THREAD') {
      payload = {
        type: 'JIRA_ISSUE_THREAD',
        sourceIssueKey: sourceIssueKey.trim().toUpperCase()
      };
    } else {
      payload = {
        type: 'CONFLUENCE_PAGE',
        pageId: selectedPageId
      };
    }

    const ok = await onSubmit(payload);
    if (ok) {
      setTitle('');
      setCustodianLabel('');
      setRawText('');
      setSourceIssueKey('');
      setSelectedPageId('');
      onClose();
    }
  };

  return (
    <div
      className="prr-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="prr-ingest-modal-title"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="prr-modal">
        <div className="prr-modal-header">
          <h2 id="prr-ingest-modal-title" className="prr-modal-title">
            Ingest Responsive Record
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
            <div className="prr-tab-bar" role="tablist" aria-label="Ingestion Source Type">
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'STRUCTURED_PASTE'}
                className="prr-tab-btn"
                onClick={() => setTab('STRUCTURED_PASTE')}
              >
                Structured Paste
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'JIRA_ISSUE_THREAD'}
                className="prr-tab-btn"
                onClick={() => setTab('JIRA_ISSUE_THREAD')}
              >
                Jira Issue Thread
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'CONFLUENCE_PAGE'}
                className="prr-tab-btn"
                disabled={!confluence.available}
                title={
                  confluence.available
                    ? 'Import a live Confluence Cloud page'
                    : 'Confluence is not connected on this site'
                }
                onClick={() => setTab('CONFLUENCE_PAGE')}
              >
                Confluence Page {!confluence.available ? '(Unavailable)' : ''}
              </button>
            </div>

            {!confluence.available ? (
              <div className="prr-banner prr-banner-info" role="status">
                <div className="prr-banner-content">
                  <PrrIcon name="information" label="" />
                  <span>
                    Confluence is not connected on this site — Jira Issue Thread and Structured
                    Paste ingestion remain fully available.
                  </span>
                </div>
              </div>
            ) : null}

            {errorMessage ? (
              <div className="prr-banner prr-banner-danger" role="alert">
                <div className="prr-banner-content">
                  <PrrIcon name="error" label="" />
                  <span>{errorMessage}</span>
                </div>
              </div>
            ) : null}

            {tab === 'STRUCTURED_PASTE' ? (
              <>
                <div className="prr-field">
                  <label className="prr-field-label" htmlFor="prr-paste-title">
                    Record Title
                  </label>
                  <input
                    id="prr-paste-title"
                    className="prr-input"
                    type="text"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder="e.g., Public Works Inspection Memo"
                    maxLength={255}
                    required
                  />
                </div>

                <div className="prr-field">
                  <label className="prr-field-label" htmlFor="prr-paste-custodian">
                    Custodian Label (optional)
                  </label>
                  <input
                    id="prr-paste-custodian"
                    className="prr-input"
                    type="text"
                    value={custodianLabel}
                    onChange={(e) => setCustodianLabel(e.target.value)}
                    placeholder="e.g., Bridge Maintenance Division"
                    maxLength={255}
                  />
                </div>

                <div className="prr-field">
                  <label className="prr-field-label" htmlFor="prr-paste-body">
                    Record Text (separate paragraphs with blank lines; immutable P-01..P-NN anchors
                    assigned automatically)
                  </label>
                  <textarea
                    id="prr-paste-body"
                    className="prr-textarea"
                    style={{ minHeight: 160 }}
                    value={rawText}
                    onChange={(e) => setRawText(e.target.value)}
                    placeholder="Paste responsive text here..."
                    required
                  />
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center'
                    }}
                  >
                    <span className={exceedsLimit ? 'prr-field-error' : 'prr-field-hint'}>
                      UTF-8 size: {byteCount.toLocaleString()} / {MAX_RECORD_BYTES.toLocaleString()}{' '}
                      bytes (100 KB limit)
                    </span>
                    {exceedsLimit ? (
                      <span className="prr-field-error">
                        Exceeds 100 KB record cap — split into smaller records.
                      </span>
                    ) : null}
                  </div>
                </div>
              </>
            ) : null}

            {tab === 'JIRA_ISSUE_THREAD' ? (
              <div className="prr-field">
                <label className="prr-field-label" htmlFor="prr-jira-key">
                  Source Jira Issue Key
                </label>
                <input
                  id="prr-jira-key"
                  className="prr-input prr-mono"
                  type="text"
                  value={sourceIssueKey}
                  onChange={(e) => setSourceIssueKey(e.target.value)}
                  placeholder="e.g., OPS-42"
                  required
                />
                <span className="prr-field-hint">
                  Imports the issue summary, description, and comment thread as immutable numbered
                  paragraphs using your Jira permissions.
                </span>
              </div>
            ) : null}

            {tab === 'CONFLUENCE_PAGE' && confluence.available ? (
              <>
                <div className="prr-two-col">
                  <div className="prr-field">
                    <label className="prr-field-label" htmlFor="prr-conf-space">
                      Confluence Space
                    </label>
                    <select
                      id="prr-conf-space"
                      className="prr-select"
                      value={selectedSpaceId}
                      onChange={(e) => setSelectedSpaceId(e.target.value)}
                    >
                      <option value="">All Accessible Spaces</option>
                      {spaces.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name} ({s.key})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="prr-field">
                    <label className="prr-field-label" htmlFor="prr-conf-search">
                      Filter Pages by Title
                    </label>
                    <input
                      id="prr-conf-search"
                      className="prr-input"
                      type="text"
                      value={searchTerm}
                      onChange={(e) => setSearchTerm(e.target.value)}
                      placeholder="Search Confluence page title..."
                    />
                  </div>
                </div>

                {confluenceNote ? (
                  <div className="prr-banner prr-banner-warning">{confluenceNote}</div>
                ) : null}

                <div className="prr-field">
                  <label className="prr-field-label" htmlFor="prr-conf-page">
                    Select Confluence Page {loadingConfluence ? '(Loading...)' : `(${pages.length})`}
                  </label>
                  <select
                    id="prr-conf-page"
                    className="prr-select"
                    value={selectedPageId}
                    onChange={(e) => setSelectedPageId(e.target.value)}
                    required
                  >
                    <option value="">-- Choose a page --</option>
                    {pages.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.title} (ID: {p.id})
                      </option>
                    ))}
                  </select>
                  <span className="prr-field-hint">
                    Storage XHTML is converted into immutable numbered paragraphs and automatically
                    scanned by the deterministic PII Radar.
                  </span>
                </div>
              </>
            ) : null}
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
                (tab === 'STRUCTURED_PASTE' &&
                  (title.trim().length === 0 || rawText.trim().length === 0 || exceedsLimit)) ||
                (tab === 'JIRA_ISSUE_THREAD' && sourceIssueKey.trim().length === 0) ||
                (tab === 'CONFLUENCE_PAGE' && (!confluence.available || selectedPageId === ''))
              }
            >
              <PrrIcon name="add" label="" />
              {busy ? 'Ingesting...' : 'Ingest & Scan Record'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
