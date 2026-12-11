import React, { useEffect, useRef, useState } from 'react';
import { prrApi } from '../api/bridgeClient';
import type {
  ConfluenceAvailability,
  ConfluencePageRef,
  ConfluenceSpace,
  IngestPreview,
  IngestSourcePayload,
  IssueAttachmentItem
} from '../types/contracts';
import { MAX_BROWSER_SEND_BYTES, MAX_RECORD_BYTES, MAX_SOURCE_FILE_BYTES } from '../types/contracts';
import { utf8ByteLength } from '../utils/redactionProjection';
import { fileSizeLabel, removedQuotedLinesLine, removedRepeatsLine } from '../utils/emailPreviewText';
import { PrrIcon } from './Icons';

export interface IngestRecordModalProps {
  open: boolean;
  /** The case issue: previews run against it and the attachment picker starts on it. */
  caseIssueKey: string;
  confluence: ConfluenceAvailability;
  busy: boolean;
  errorMessage: string | null;
  onClose: () => void;
  onSubmit: (source: IngestSourcePayload) => Promise<boolean>;
}

type IngestTab = 'STRUCTURED_PASTE' | 'EMAIL_PASTE' | 'JIRA_ISSUE_THREAD' | 'JIRA_ATTACHMENT' | 'CONFLUENCE_PAGE';

const FILE_TOO_LARGE = 'This file is larger than 2 MB.';
const TOO_LARGE_TO_SEND =
  'This is too large to send from the browser. Attach the file to a Jira issue and import it with Jira attachment.';
const ONLY_EML = 'Only .eml files can be dropped here. Use Jira attachment for other files.';

/** Radio value for an attachment, or for a file inside an email attachment. */
function attachmentChoice(id: string, nestedIndex?: number): string {
  return nestedIndex === undefined ? id : `${id}:${nestedIndex}`;
}

function parseChoice(choice: string): { attachmentId: string; nestedIndex?: number } {
  const colon = choice.indexOf(':');
  return colon === -1 ? { attachmentId: choice } : { attachmentId: choice.slice(0, colon), nestedIndex: Number(choice.slice(colon + 1)) };
}

function PartMarker({ index, total }: { index: number; total: number }): React.ReactElement {
  return (
    <span className="prr-part-marker" data-testid="part-marker">
      Part {index} of {total}
    </span>
  );
}

/** Bytes the text takes inside a resolver request (JSON escaping included). */
function sendBytes(text: string): number {
  return utf8ByteLength(JSON.stringify(text));
}

function PreviewCards({ preview }: { preview: IngestPreview }): React.ReactElement {
  const repeats = removedRepeatsLine(preview.removedRepeatedParagraphs);
  const quoted = removedQuotedLinesLine(preview.removedQuotedLines);
  const total = preview.parts.length;
  const partAt = (card: number, paragraph: number): number | null => {
    const found = preview.parts.find((p) => p.start.card === card && p.start.paragraph === paragraph);
    return found ? found.index : null;
  };
  const marker = (card: number, paragraph: number): React.ReactElement | null => {
    const index = partAt(card, paragraph);
    return index === null ? null : <PartMarker index={index} total={total} />;
  };
  return (
    <div className="prr-ingest-preview" data-testid="ingest-preview">
      {total > 1 ? (
        <p className="prr-ingest-parts" role="status" data-testid="ingest-parts">
          This file will be saved as {total} records.
        </p>
      ) : null}
      {repeats || quoted ? (
        <div className="prr-ingest-removed" data-testid="ingest-removed" role="status">
          {repeats ? <p data-testid="ingest-removed-repeats">{repeats}</p> : null}
          {quoted ? <p data-testid="ingest-removed-quoted">{quoted}</p> : null}
        </div>
      ) : null}
      <p className="prr-field-hint">
        {preview.paragraphCount === 1 ? '1 paragraph' : `${preview.paragraphCount} paragraphs`} will be saved (
        {preview.normalizedBytes.toLocaleString()} bytes).
      </p>
      {preview.messages.map((m, idx) => (
        <React.Fragment key={idx}>
        {marker(idx, -1)}
        <article className="prr-email-card" data-testid="email-card" aria-label={m.headerParagraph === null ? 'File text' : `Message ${idx + 1}`}>
          <header className="prr-email-card-header">
            <strong>{m.headerParagraph === null ? 'File text' : `Message ${idx + 1}`}</strong>
            {m.headerParagraph !== null ? (
              <dl className="prr-email-card-fields">
                {m.from ? (
                  <>
                    <dt>From</dt>
                    <dd data-testid="email-card-from">{m.from}</dd>
                  </>
                ) : null}
                {m.to ? (
                  <>
                    <dt>To</dt>
                    <dd>{m.to}</dd>
                  </>
                ) : null}
                {m.cc ? (
                  <>
                    <dt>Cc</dt>
                    <dd>{m.cc}</dd>
                  </>
                ) : null}
                {m.sent ? (
                  <>
                    <dt>Sent</dt>
                    <dd>{m.sent}</dd>
                  </>
                ) : null}
                {m.subject ? (
                  <>
                    <dt>Subject</dt>
                    <dd>{m.subject}</dd>
                  </>
                ) : null}
              </dl>
            ) : null}
          </header>
          <div className="prr-email-card-body">
            {m.paragraphs.map((p, i) => (
              <React.Fragment key={i}>
                {marker(idx, i)}
                <p>{p}</p>
              </React.Fragment>
            ))}
          </div>
        </article>
        </React.Fragment>
      ))}
    </div>
  );
}

export function IngestRecordModal({
  open,
  caseIssueKey,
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

  // Paste an email fields
  const [emailText, setEmailText] = useState('');
  const [emlFile, setEmlFile] = useState<{ name: string; text: string } | null>(null);
  const [fileNote, setFileNote] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Jira Thread fields
  const [sourceIssueKey, setSourceIssueKey] = useState('');

  // Jira attachment fields
  const [attachIssueKey, setAttachIssueKey] = useState(caseIssueKey);
  const [attachments, setAttachments] = useState<IssueAttachmentItem[] | null>(null);
  const [attachLoading, setAttachLoading] = useState(false);
  const [attachNote, setAttachNote] = useState<string | null>(null);
  const [selectedAttachmentId, setSelectedAttachmentId] = useState('');

  // Preview step (Paste an email and Jira attachment)
  const [preview, setPreview] = useState<IngestPreview | null>(null);
  const [previewSource, setPreviewSource] = useState<IngestSourcePayload | null>(null);
  const [previewTitle, setPreviewTitle] = useState('');
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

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
    setAttachIssueKey(caseIssueKey);
    setAttachments(null);
    setSelectedAttachmentId('');
  }, [caseIssueKey]);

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
  const emailTooLarge = emlFile === null && sendBytes(emailText) > MAX_BROWSER_SEND_BYTES;
  const previewMode = tab === 'EMAIL_PASTE' || tab === 'JIRA_ATTACHMENT';

  const clearPreview = (): void => {
    setPreview(null);
    setPreviewSource(null);
    setPreviewTitle('');
    setPreviewError(null);
  };

  const switchTab = (next: IngestTab): void => {
    setTab(next);
    clearPreview();
  };

  const runPreview = async (source: IngestSourcePayload): Promise<void> => {
    setPreviewBusy(true);
    setPreviewError(null);
    const res = await prrApi.previewIngestSource({ issueKey: caseIssueKey, source });
    setPreviewBusy(false);
    if (!res.ok) {
      setPreview(null);
      setPreviewSource(null);
      setPreviewError(res.message);
      return;
    }
    setPreview(res.data);
    setPreviewSource(source);
    setPreviewTitle(res.data.title);
  };

  const currentPreviewSource = (): IngestSourcePayload | null => {
    if (tab === 'EMAIL_PASTE') {
      if (emlFile !== null) return { type: 'EMAIL_PASTE', rawText: emlFile.text, format: 'EML', filename: emlFile.name };
      return emailText.trim().length > 0 && !emailTooLarge ? { type: 'EMAIL_PASTE', rawText: emailText, format: 'PASTE' } : null;
    }
    if (tab === 'JIRA_ATTACHMENT' && selectedAttachmentId !== '') {
      return { type: 'JIRA_ATTACHMENT', sourceIssueKey: attachIssueKey.trim().toUpperCase(), ...parseChoice(selectedAttachmentId) };
    }
    return null;
  };

  const acceptFile = async (file: File | undefined): Promise<void> => {
    setFileNote(null);
    clearPreview();
    if (!file) return;
    if (!/\.eml$/i.test(file.name)) {
      setFileNote(ONLY_EML);
      return;
    }
    if (file.size > MAX_SOURCE_FILE_BYTES) {
      setFileNote(FILE_TOO_LARGE);
      return;
    }
    const text = await file.text();
    if (sendBytes(text) > MAX_BROWSER_SEND_BYTES) {
      setFileNote(TOO_LARGE_TO_SEND);
      return;
    }
    const loaded = { name: file.name, text };
    setEmlFile(loaded);
    setEmailText('');
    await runPreview({ type: 'EMAIL_PASTE', rawText: loaded.text, format: 'EML', filename: loaded.name });
  };

  const loadAttachments = async (): Promise<void> => {
    clearPreview();
    setAttachLoading(true);
    setAttachNote(null);
    setSelectedAttachmentId('');
    const res = await prrApi.listIssueAttachments({ caseIssueKey, sourceIssueKey: attachIssueKey.trim().toUpperCase() });
    setAttachLoading(false);
    if (!res.ok) {
      setAttachments(null);
      setAttachNote(res.message);
      return;
    }
    setAttachments(res.data.items);
    if (res.data.items.length === 0) setAttachNote('This issue has no attachments.');
  };

  const resetFields = (): void => {
    setTitle('');
    setCustodianLabel('');
    setRawText('');
    setSourceIssueKey('');
    setSelectedPageId('');
    setEmailText('');
    setEmlFile(null);
    setFileNote(null);
    setSelectedAttachmentId('');
    clearPreview();
  };

  const handleSubmit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    if (previewMode) {
      if (preview === null || previewSource === null) {
        const source = currentPreviewSource();
        if (source !== null) await runPreview(source);
        return;
      }
      const titled: IngestSourcePayload =
        previewSource.type === 'EMAIL_PASTE' || previewSource.type === 'JIRA_ATTACHMENT'
          ? { ...previewSource, title: previewTitle.trim() }
          : previewSource;
      if (await onSubmit(titled)) {
        resetFields();
        onClose();
      }
      return;
    }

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
      resetFields();
      onClose();
    }
  };

  const attachmentRow = (row: {
    choice: string;
    filename: string;
    detail: string;
    supported: boolean;
    refusal: string | null;
    nested: boolean;
  }): React.ReactElement => {
    const disabled = row.refusal !== null;
    return (
      <label
        key={row.choice}
        className={`prr-attachment-item${row.nested ? ' prr-attachment-nested' : ''}${disabled ? ' prr-attachment-item-disabled' : ''}`}
        data-testid={row.nested ? 'attachment-child' : 'attachment-item'}
        data-supported={row.supported ? 'true' : 'false'}
      >
        <input
          type="radio"
          name="prr-attachment"
          value={row.choice}
          checked={selectedAttachmentId === row.choice}
          disabled={disabled}
          onChange={() => {
            setSelectedAttachmentId(row.choice);
            clearPreview();
          }}
        />
        <span className="prr-attachment-text">
          <span className="prr-attachment-name">{row.filename}</span>
          <span className="prr-field-hint">{row.detail}</span>
          {row.refusal ? (
            <span className="prr-field-hint" data-testid="attachment-refusal">
              {row.refusal}
            </span>
          ) : null}
        </span>
      </label>
    );
  };

  const tabButton = (id: IngestTab, label: string, extra: { disabled?: boolean; title?: string } = {}): React.ReactElement => (
    <button
      type="button"
      role="tab"
      aria-selected={tab === id}
      className="prr-tab-btn"
      data-testid={`ingest-tab-${id}`}
      disabled={extra.disabled}
      title={extra.title}
      onClick={() => switchTab(id)}
    >
      {label}
    </button>
  );

  const primaryDisabled =
    busy ||
    previewBusy ||
    (tab === 'STRUCTURED_PASTE' && (title.trim().length === 0 || rawText.trim().length === 0 || exceedsLimit)) ||
    (tab === 'JIRA_ISSUE_THREAD' && sourceIssueKey.trim().length === 0) ||
    (tab === 'CONFLUENCE_PAGE' && (!confluence.available || selectedPageId === '')) ||
    (previewMode && preview === null && currentPreviewSource() === null) ||
    (previewMode && preview !== null && previewTitle.trim().length === 0);

  const primaryLabel = previewMode
    ? preview === null
      ? previewBusy
        ? 'Preparing preview...'
        : 'Preview'
      : busy
        ? 'Saving...'
        : 'Save record'
    : busy
      ? 'Ingesting...'
      : 'Ingest & Scan Record';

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
      <div className="prr-modal prr-modal-wide">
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
              {tabButton('STRUCTURED_PASTE', 'Structured Paste')}
              {tabButton('EMAIL_PASTE', 'Paste an email')}
              {tabButton('JIRA_ISSUE_THREAD', 'Jira Issue Thread')}
              {tabButton('JIRA_ATTACHMENT', 'Jira attachment')}
              {tabButton('CONFLUENCE_PAGE', `Confluence Page${!confluence.available ? ' (Unavailable)' : ''}`, {
                disabled: !confluence.available,
                title: confluence.available ? 'Import a live Confluence Cloud page' : 'Confluence is not connected on this site'
              })}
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

            {errorMessage || previewError ? (
              <div className="prr-banner prr-banner-danger" role="alert" data-testid="ingest-error">
                <div className="prr-banner-content">
                  <PrrIcon name="error" label="" />
                  <span>{previewError ?? errorMessage}</span>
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

            {tab === 'EMAIL_PASTE' && preview === null ? (
              <>
                <div className="prr-field">
                  <label className="prr-field-label" htmlFor="prr-email-body">
                    Email thread
                  </label>
                  <textarea
                    id="prr-email-body"
                    className="prr-textarea"
                    style={{ minHeight: 160 }}
                    value={emailText}
                    data-testid="email-paste-text"
                    onChange={(e) => {
                      setEmailText(e.target.value);
                      setEmlFile(null);
                      setFileNote(null);
                      clearPreview();
                    }}
                    placeholder="Paste the whole thread, newest message first, as your mail client shows it."
                  />
                  {emailTooLarge ? (
                    <span className="prr-field-error">{TOO_LARGE_TO_SEND}</span>
                  ) : (
                    <span className="prr-field-hint">
                      Messages are split at header blocks and &quot;On ..., ... wrote:&quot; lines. Lines starting
                      with &gt; and paragraphs repeated from older messages are removed.
                    </span>
                  )}
                </div>
                <div
                  className={`prr-drop-zone${dragOver ? ' prr-drop-zone-active' : ''}`}
                  data-testid="eml-drop-zone"
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDragOver(true);
                  }}
                  onDragLeave={() => setDragOver(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragOver(false);
                    void acceptFile(e.dataTransfer.files[0]);
                  }}
                >
                  <PrrIcon name="file" label="" />
                  <span>{emlFile ? `Loaded ${emlFile.name}` : 'Drop an .eml file here'}</span>
                  <button type="button" className="prr-btn prr-btn-sm" onClick={() => fileInputRef.current?.click()}>
                    Choose file
                  </button>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".eml,message/rfc822"
                    data-testid="eml-file-input"
                    className="prr-sr-only"
                    onChange={(e) => {
                      void acceptFile(e.target.files?.[0]);
                      e.target.value = '';
                    }}
                  />
                </div>
                {fileNote ? (
                  <span className="prr-field-error" data-testid="eml-file-note">
                    {fileNote}
                  </span>
                ) : (
                  <span className="prr-field-hint">The file is read in your browser and sent only to this app.</span>
                )}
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

            {tab === 'JIRA_ATTACHMENT' && preview === null ? (
              <>
                <div className="prr-field">
                  <label className="prr-field-label" htmlFor="prr-attach-key">
                    Jira issue key
                  </label>
                  <div className="prr-inline-row">
                    <input
                      id="prr-attach-key"
                      className="prr-input prr-mono"
                      type="text"
                      value={attachIssueKey}
                      data-testid="attachment-issue-key"
                      onChange={(e) => {
                        setAttachIssueKey(e.target.value);
                        setAttachments(null);
                        setSelectedAttachmentId('');
                        clearPreview();
                      }}
                    />
                    <button
                      type="button"
                      className="prr-btn"
                      data-testid="load-attachments"
                      disabled={attachLoading || attachIssueKey.trim().length === 0}
                      onClick={() => void loadAttachments()}
                    >
                      {attachLoading ? 'Loading...' : 'Load attachments'}
                    </button>
                  </div>
                  <span className="prr-field-hint">
                    .eml, .msg, .pdf, .docx, .txt and .html files up to 2 MB, read with your Jira permissions. Files
                    inside an email are listed under it. A file with more than 100 KB of text is saved as numbered
                    records.
                  </span>
                </div>
                {attachNote ? <div className="prr-banner prr-banner-warning">{attachNote}</div> : null}
                {attachments && attachments.length > 0 ? (
                  <div className="prr-attachment-list" role="radiogroup" aria-label="Attachments" data-testid="attachment-list">
                    {attachments.map((a) => (
                      <React.Fragment key={a.id}>
                        {attachmentRow({
                          choice: attachmentChoice(a.id),
                          filename: a.filename,
                          detail: `${fileSizeLabel(a.size)} · ${a.authorDisplayName}`,
                          supported: a.supported,
                          refusal: a.refusal,
                          nested: false
                        })}
                        {(a.children ?? []).map((c) =>
                          attachmentRow({
                            choice: attachmentChoice(a.id, c.index),
                            filename: c.filename,
                            detail: `${fileSizeLabel(c.size)} · inside ${a.filename}`,
                            supported: c.supported,
                            refusal: c.refusal,
                            nested: true
                          })
                        )}
                        {a.childrenNote ? (
                          <p className="prr-field-hint prr-attachment-nested" data-testid="attachment-children-note">
                            {a.childrenNote}
                          </p>
                        ) : null}
                      </React.Fragment>
                    ))}
                  </div>
                ) : null}
              </>
            ) : null}

            {previewMode && preview !== null ? (
              <>
                <div className="prr-field">
                  <label className="prr-field-label" htmlFor="prr-preview-title">
                    Record title
                  </label>
                  <input
                    id="prr-preview-title"
                    className="prr-input"
                    type="text"
                    value={previewTitle}
                    data-testid="preview-title"
                    onChange={(e) => setPreviewTitle(e.target.value)}
                    maxLength={255}
                    required
                  />
                </div>
                <PreviewCards preview={preview} />
              </>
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
            {previewMode && preview !== null ? (
              <button type="button" className="prr-btn" data-testid="preview-back" onClick={clearPreview} disabled={busy}>
                <PrrIcon name="arrow-left" label="" />
                Back
              </button>
            ) : null}
            <button type="button" className="prr-btn" onClick={onClose} disabled={busy}>
              Cancel
            </button>
            <button type="submit" className="prr-btn prr-btn-primary" data-testid="ingest-primary" disabled={primaryDisabled}>
              <PrrIcon name={previewMode && preview === null ? 'eye-open' : 'add'} label="" />
              {primaryLabel}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
