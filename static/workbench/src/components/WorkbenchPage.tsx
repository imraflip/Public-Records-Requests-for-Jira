import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  consumePreferredIssueKey,
  prrApi,
  type HostContext
} from '../api/bridgeClient';
import type {
  CaseBundleView,
  CaseStatus,
  CreateCasePayload,
  ExemptionCode,
  IngestSourcePayload,
  WorkspaceBootstrap
} from '../types/contracts';
import { isSealedStatus } from '../types/contracts';
import {
  computeUpheldSpans,
  projectRedactedRecord
} from '../utils/redactionProjection';
import { ComplianceTabs } from './ComplianceTabs';
import { CreateCaseModal } from './CreateCaseModal';
import { PrrIcon } from './Icons';
import { IngestRecordModal } from './IngestRecordModal';
import { LedgerHeader } from './LedgerHeader';
import {
  OriginalSourcePane,
  type NonVerbatimFeedback
} from './OriginalSourcePane';
import { RecordStrip, type TriageFilter } from './RecordStrip';
import {
  RedactedPreviewPane,
  type SafeRedactionProvenance
} from './RedactedPreviewPane';

type NarrowTab = 'original' | 'redacted' | 'compliance';

interface FeedbackBanner {
  tone: 'info' | 'success' | 'warning' | 'danger';
  text: string;
}

export interface WorkbenchPageProps {
  hostContext: HostContext;
}

export function WorkbenchPage({ hostContext }: WorkbenchPageProps): React.ReactElement {
  const [bootstrap, setBootstrap] = useState<WorkspaceBootstrap | null>(null);
  const [selectedIssueKey, setSelectedIssueKey] = useState<string | null>(null);
  const [bundle, setBundle] = useState<CaseBundleView | null>(null);
  const [activeRecordId, setActiveRecordId] = useState<string | null>(null);
  const [focusedParagraphId, setFocusedParagraphId] = useState<string | null>(null);
  const [triageFilter, setTriageFilter] = useState<TriageFilter>('ALL');
  const [narrowTab, setNarrowTab] = useState<NarrowTab>('original');

  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<FeedbackBanner | null>(null);
  const [nonVerbatimFeedback, setNonVerbatimFeedback] = useState<NonVerbatimFeedback | null>(null);

  const [ingestOpen, setIngestOpen] = useState(false);
  const [ingestError, setIngestError] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const originalScrollRef = useRef<HTMLDivElement>(null);
  const redactedScrollRef = useRef<HTMLDivElement>(null);
  const isSyncingScrollRef = useRef(false);

  const loadBundle = useCallback(async (issueKey: string): Promise<CaseBundleView | null> => {
    const res = await prrApi.getCaseBundle(issueKey);
    if (!res.ok) {
      setBundle(null);
      setFeedback({ tone: 'danger', text: res.message });
      return null;
    }
    setBundle(res.data);
    setSelectedIssueKey(res.data.case.issueKey);
    setActiveRecordId((prev) =>
      prev && res.data.records.some((r) => r.recordId === prev)
        ? prev
        : res.data.records[0]?.recordId ?? null
    );
    setFocusedParagraphId((prev) => {
      const targetRec =
        res.data.records.find((r) => r.recordId === activeRecordId) ?? res.data.records[0];
      if (prev && targetRec?.paragraphs.some((p) => p.id === prev)) {
        return prev;
      }
      return targetRec?.paragraphs[0]?.id ?? null;
    });
    return res.data;
  }, [activeRecordId]);

  const loadWorkspace = useCallback(
    async (preferredKey?: string | null): Promise<void> => {
      const bootRes = await prrApi.getWorkspaceBootstrap();
      if (!bootRes.ok) {
        setFeedback({ tone: 'danger', text: bootRes.message });
        setLoading(false);
        return;
      }
      setBootstrap(bootRes.data);

      const cases = bootRes.data.cases;
      if (cases.length === 0) {
        setSelectedIssueKey(null);
        setBundle(null);
        setActiveRecordId(null);
        setLoading(false);
        return;
      }

      const candidate =
        preferredKey && cases.some((c) => c.issueKey === preferredKey)
          ? preferredKey
          : cases.find((c) => c.status === 'REVIEWING')?.issueKey ?? cases[0]!.issueKey;

      await loadBundle(candidate);
      setLoading(false);
    },
    [loadBundle]
  );

  useEffect(() => {
    const preferred = consumePreferredIssueKey() ?? hostContext.issueKey;
    void loadWorkspace(preferred);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const refreshBootstrapSilent = useCallback(async (): Promise<void> => {
    const res = await prrApi.getWorkspaceBootstrap();
    if (res.ok) {
      setBootstrap(res.data);
    }
  }, []);

  const handleMutationResult = useCallback(
    async (
      res: Awaited<ReturnType<typeof prrApi.getCaseBundle>>,
      successMessage: string
    ): Promise<boolean> => {
      if (res.ok) {
        setBundle(res.data);
        setActiveRecordId((prev) =>
          prev && res.data.records.some((r) => r.recordId === prev)
            ? prev
            : res.data.records[0]?.recordId ?? null
        );
        setNonVerbatimFeedback(null);
        setFeedback({ tone: 'success', text: successMessage });
        await refreshBootstrapSilent();
        return true;
      }

      if (res.errorCode === 'KVS_REVISION_CONFLICT') {
        const keyToReload = bundle?.case.issueKey ?? selectedIssueKey;
        if (keyToReload) {
          await loadBundle(keyToReload);
        }
        await refreshBootstrapSilent();
        setFeedback({ tone: 'warning', text: res.message });
        return false;
      }

      if (
        res.errorCode === 'NON_VERBATIM_QUOTE' &&
        typeof res.details?.targetParagraphText === 'string' &&
        typeof res.details?.paragraphId === 'string'
      ) {
        setNonVerbatimFeedback({
          paragraphId: res.details.paragraphId,
          targetParagraphText: res.details.targetParagraphText,
          message: res.message
        });
        setFeedback({ tone: 'danger', text: res.message });
        return false;
      }

      setFeedback({ tone: 'danger', text: res.message });
      return false;
    },
    [bundle?.case.issueKey, loadBundle, refreshBootstrapSilent, selectedIssueKey]
  );

  const activeRecord = useMemo(
    () => bundle?.records.find((r) => r.recordId === activeRecordId) ?? bundle?.records[0] ?? null,
    [bundle, activeRecordId]
  );

  const recordFindings = useMemo(
    () =>
      activeRecord && bundle
        ? bundle.findings.filter((f) => f.recordId === activeRecord.recordId)
        : [],
    [activeRecord, bundle]
  );

  const recordRedactions = useMemo(
    () =>
      activeRecord && bundle
        ? bundle.redactions.filter((r) => r.recordId === activeRecord.recordId)
        : [],
    [activeRecord, bundle]
  );

  const recordConflicts = useMemo(
    () =>
      activeRecord && bundle
        ? bundle.conflicts.filter((c) => c.recordId === activeRecord.recordId)
        : [],
    [activeRecord, bundle]
  );

  // Leak-free projection consumed exclusively by RedactedPreviewPane
  const projectedRecord = useMemo(
    () =>
      activeRecord && bundle
        ? projectRedactedRecord(activeRecord, bundle.redactions)
        : null,
    [activeRecord, bundle]
  );

  // Quote-free decision provenance map for RedactedPreviewPane inspector
  const provenanceById = useMemo(() => {
    const map = new Map<string, SafeRedactionProvenance>();
    if (!bundle) return map;
    for (const item of bundle.redactions) {
      if (item.humanDecision !== 'UPHELD') continue;
      map.set(item.id, {
        id: item.id,
        paragraphId: item.paragraphId,
        exemptionCode: item.exemptionCode,
        rationale: item.rationale,
        source: item.source,
        ...(item.decidedBy ? { decidedBy: item.decidedBy } : {}),
        ...(item.decidedAt ? { decidedAt: item.decidedAt } : {}),
        ...(item.decisionNote ? { decisionNote: item.decisionNote } : {})
      });
    }
    return map;
  }, [bundle]);

  const upheldByParagraph = useMemo(
    () =>
      activeRecord && bundle
        ? computeUpheldSpans(activeRecord, bundle.redactions)
        : new Map(),
    [activeRecord, bundle]
  );

  const stripCounts = useMemo(() => {
    const piiDetected = recordFindings.filter((f) => f.status === 'DETECTED').length;
    const pendingProposals = recordRedactions.filter((r) => r.humanDecision === 'PENDING').length;
    const activeConflicts = recordConflicts.filter((c) => c.status === 'ACTIVE').length;
    const upheldRedactions = projectedRecord?.totalRedactedSpans ?? 0;
    return {
      totalParagraphs: activeRecord?.paragraphs.length ?? 0,
      piiDetected,
      pendingProposals,
      activeConflicts,
      upheldRedactions
    };
  }, [activeRecord, projectedRecord, recordConflicts, recordFindings, recordRedactions]);

  const visibleParagraphIds = useMemo<ReadonlySet<string> | null>(() => {
    if (!activeRecord || triageFilter === 'ALL') return null;
    const ids = new Set<string>();
    for (const p of activeRecord.paragraphs) {
      if (
        triageFilter === 'PII' &&
        recordFindings.some((f) => f.paragraphId === p.id && f.status === 'DETECTED')
      ) {
        ids.add(p.id);
      } else if (
        triageFilter === 'PROPOSALS' &&
        recordRedactions.some((r) => r.paragraphId === p.id && r.humanDecision === 'PENDING')
      ) {
        ids.add(p.id);
      } else if (
        triageFilter === 'CONFLICTS' &&
        recordConflicts.some((c) => c.paragraphId === p.id && c.status === 'ACTIVE')
      ) {
        ids.add(p.id);
      } else if (
        triageFilter === 'UPHELD' &&
        (upheldByParagraph.get(p.id)?.length ?? 0) > 0
      ) {
        ids.add(p.id);
      }
    }
    return ids;
  }, [activeRecord, recordConflicts, recordFindings, recordRedactions, triageFilter, upheldByParagraph]);

  const scrollPaneToParagraph = (
    container: HTMLDivElement | null,
    paragraphId: string
  ): void => {
    if (!container) return;
    const el = container.querySelector(`[data-paragraph-id="${paragraphId}"]`);
    if (el instanceof HTMLElement) {
      el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  };

  const handleFocusParagraph = useCallback(
    (paragraphId: string, jumpToOriginal = false): void => {
      setFocusedParagraphId(paragraphId);
      if (jumpToOriginal) {
        setNarrowTab('original');
      }
      requestAnimationFrame(() => {
        scrollPaneToParagraph(originalScrollRef.current, paragraphId);
        scrollPaneToParagraph(redactedScrollRef.current, paragraphId);
      });
    },
    []
  );

  const handleSelectNarrowTab = (next: NarrowTab): void => {
    setNarrowTab(next);
    if (focusedParagraphId && (next === 'original' || next === 'redacted')) {
      requestAnimationFrame(() => {
        scrollPaneToParagraph(
          next === 'original' ? originalScrollRef.current : redactedScrollRef.current,
          focusedParagraphId
        );
      });
    }
  };

  const syncScroll = (source: 'original' | 'redacted'): void => {
    if (isSyncingScrollRef.current) return;
    const fromEl = source === 'original' ? originalScrollRef.current : redactedScrollRef.current;
    const toEl = source === 'original' ? redactedScrollRef.current : originalScrollRef.current;
    if (!fromEl || !toEl) return;
    const maxFrom = fromEl.scrollHeight - fromEl.clientHeight;
    const maxTo = toEl.scrollHeight - toEl.clientHeight;
    if (maxFrom <= 0 || maxTo <= 0) return;

    isSyncingScrollRef.current = true;
    toEl.scrollTop = (fromEl.scrollTop / maxFrom) * maxTo;
    requestAnimationFrame(() => {
      isSyncingScrollRef.current = false;
    });
  };

  const handleSelectTriageFilter = (next: TriageFilter): void => {
    setTriageFilter(next);
    if (!activeRecord) return;
    if (next === 'ALL') return;
    const firstMatch = activeRecord.paragraphs.find((p) => {
      if (next === 'PII') return recordFindings.some((f) => f.paragraphId === p.id && f.status === 'DETECTED');
      if (next === 'PROPOSALS') return recordRedactions.some((r) => r.paragraphId === p.id && r.humanDecision === 'PENDING');
      if (next === 'CONFLICTS') return recordConflicts.some((c) => c.paragraphId === p.id && c.status === 'ACTIVE');
      if (next === 'UPHELD') return (upheldByParagraph.get(p.id)?.length ?? 0) > 0;
      return false;
    });
    if (firstMatch) {
      handleFocusParagraph(firstMatch.id, false);
    }
  };

  // -------------------------------------------------------------------------
  // Case & Record Mutation Handlers
  // -------------------------------------------------------------------------

  const readOnly = bundle
    ? isSealedStatus(bundle.case.status) || bundle.case.status === 'READY_FOR_RELEASE'
    : true;

  const handleSelectCase = async (issueKey: string): Promise<void> => {
    if (!issueKey) return;
    setBusy(true);
    setTriageFilter('ALL');
    setNonVerbatimFeedback(null);
    await loadBundle(issueKey);
    setBusy(false);
  };

  const handleCreateCase = async (payload: CreateCasePayload): Promise<boolean> => {
    setBusy(true);
    setCreateError(null);
    const res = await prrApi.createCase(payload);
    setBusy(false);
    if (!res.ok) {
      setCreateError(res.message);
      return false;
    }
    setBundle(res.data);
    setSelectedIssueKey(res.data.case.issueKey);
    setActiveRecordId(null);
    setFeedback({ tone: 'success', text: `Tracked new PRR case ${res.data.case.issueKey}.` });
    await refreshBootstrapSilent();
    return true;
  };

  const handleIngestRecord = async (source: IngestSourcePayload): Promise<boolean> => {
    if (!bundle) return false;
    setBusy(true);
    setIngestError(null);
    const res = await prrApi.ingestRecord({
      issueKey: bundle.case.issueKey,
      expectedCaseRevision: bundle.revision,
      source
    });
    setBusy(false);

    if (!res.ok) {
      if (res.errorCode === 'KVS_REVISION_CONFLICT') {
        await loadBundle(bundle.case.issueKey);
        await refreshBootstrapSilent();
        setIngestError(res.message);
        setFeedback({ tone: 'warning', text: res.message });
        return false;
      }
      setIngestError(res.message);
      return false;
    }

    setBundle(res.data.view);
    setActiveRecordId(res.data.recordId);
    setFocusedParagraphId('P-01');
    setTriageFilter('ALL');
    setFeedback({
      tone: 'success',
      text: `Ingested record (${res.data.paragraphCount} paragraphs, ${res.data.findingsCount} PII hits detected, ${res.data.activeConflicts} active conflicts).`
    });
    await refreshBootstrapSilent();
    return true;
  };

  const handleRescanPii = async (): Promise<void> => {
    if (!bundle || !activeRecord) return;
    setBusy(true);
    const res = await prrApi.rescanPii({
      issueKey: bundle.case.issueKey,
      expectedCaseRevision: bundle.revision,
      recordId: activeRecord.recordId
    });
    await handleMutationResult(res, 'Deterministic PII Radar rescan completed.');
    setBusy(false);
  };

  const handleConvertPii = async (input: {
    findingId: string;
    exemptionCode: ExemptionCode;
    rationale: string;
  }): Promise<boolean> => {
    if (!bundle || !activeRecord) return false;
    setBusy(true);
    const res = await prrApi.resolvePiiFinding({
      issueKey: bundle.case.issueKey,
      expectedCaseRevision: bundle.revision,
      recordId: activeRecord.recordId,
      findingId: input.findingId,
      action: 'CONVERT',
      exemptionCode: input.exemptionCode,
      rationale: input.rationale
    });
    const ok = await handleMutationResult(
      res,
      `Converted PII hit to upheld ${input.exemptionCode} redaction.`
    );
    setBusy(false);
    return ok;
  };

  const handleDismissPii = async (input: {
    findingId: string;
    dismissalNote: string;
  }): Promise<boolean> => {
    if (!bundle || !activeRecord) return false;
    setBusy(true);
    const res = await prrApi.resolvePiiFinding({
      issueKey: bundle.case.issueKey,
      expectedCaseRevision: bundle.revision,
      recordId: activeRecord.recordId,
      findingId: input.findingId,
      action: 'DISMISS',
      dismissalNote: input.dismissalNote
    });
    const ok = await handleMutationResult(res, 'Dismissed PII finding with officer audit note.');
    setBusy(false);
    return ok;
  };

  const handleCreateManualRedaction = async (input: {
    paragraphId: string;
    exactQuote: string;
    startOffset?: number;
    exemptionCode: ExemptionCode;
    rationale: string;
  }): Promise<boolean> => {
    if (!bundle || !activeRecord) return false;
    setBusy(true);
    const res = await prrApi.createManualRedaction({
      issueKey: bundle.case.issueKey,
      expectedCaseRevision: bundle.revision,
      recordId: activeRecord.recordId,
      paragraphId: input.paragraphId,
      exactQuote: input.exactQuote,
      ...(input.startOffset !== undefined ? { startOffset: input.startOffset } : {}),
      exemptionCode: input.exemptionCode,
      rationale: input.rationale
    });
    const ok = await handleMutationResult(
      res,
      `Upheld manual ${input.exemptionCode} redaction in ${input.paragraphId}.`
    );
    setBusy(false);
    return ok;
  };

  const handleDecideRedaction = async (input: {
    redactionId: string;
    decision: 'UPHELD' | 'REJECTED';
    exemptionCode?: ExemptionCode;
    rationale?: string;
    decisionNote?: string;
  }): Promise<boolean> => {
    if (!bundle || !activeRecord) return false;
    setBusy(true);
    const res = await prrApi.decideRedaction({
      issueKey: bundle.case.issueKey,
      expectedCaseRevision: bundle.revision,
      recordId: activeRecord.recordId,
      redactionId: input.redactionId,
      decision: input.decision,
      ...(input.exemptionCode ? { exemptionCode: input.exemptionCode } : {}),
      ...(input.rationale !== undefined ? { rationale: input.rationale } : {}),
      ...(input.decisionNote !== undefined ? { decisionNote: input.decisionNote } : {})
    });
    const ok = await handleMutationResult(
      res,
      input.decision === 'UPHELD'
        ? 'Redaction upheld and projected into live redacted preview.'
        : 'Redaction rejected and removed from redacted preview.'
    );
    setBusy(false);
    return ok;
  };

  const handleAcknowledgeConflict = async (input: {
    conflictId: string;
    note: string;
  }): Promise<boolean> => {
    if (!bundle) return false;
    setBusy(true);
    const res = await prrApi.acknowledgeConflict({
      issueKey: bundle.case.issueKey,
      expectedCaseRevision: bundle.revision,
      conflictId: input.conflictId,
      note: input.note
    });
    const ok = await handleMutationResult(res, 'Precedent conflict acknowledgment recorded.');
    setBusy(false);
    return ok;
  };

  const handlePauseHold = async (reason: string): Promise<boolean> => {
    if (!bundle) return false;
    setBusy(true);
    const res = await prrApi.pauseHold({
      issueKey: bundle.case.issueKey,
      expectedCaseRevision: bundle.revision,
      reason
    });
    const ok = await handleMutationResult(res, 'Clarification hold opened; statutory clock paused.');
    setBusy(false);
    return ok;
  };

  const handleResumeHold = async (): Promise<boolean> => {
    if (!bundle) return false;
    setBusy(true);
    const res = await prrApi.resumeHold({
      issueKey: bundle.case.issueKey,
      expectedCaseRevision: bundle.revision
    });
    const ok = await handleMutationResult(res, 'Clarification hold closed; statutory clock resumed.');
    setBusy(false);
    return ok;
  };

  const handleGrantExtension = async (
    addedBusinessDays: number,
    statutoryBasis: string
  ): Promise<boolean> => {
    if (!bundle) return false;
    setBusy(true);
    const res = await prrApi.grantExtension({
      issueKey: bundle.case.issueKey,
      expectedCaseRevision: bundle.revision,
      addedBusinessDays,
      statutoryBasis
    });
    const ok = await handleMutationResult(
      res,
      `Recorded +${addedBusinessDays} business-day statutory extension.`
    );
    setBusy(false);
    return ok;
  };

  const handleSignNoRecords = async (rationale: string): Promise<boolean> => {
    if (!bundle) return false;
    setBusy(true);
    const res = await prrApi.signNoResponsiveRecords({
      issueKey: bundle.case.issueKey,
      expectedCaseRevision: bundle.revision,
      rationale
    });
    const ok = await handleMutationResult(res, 'Signed No Responsive Records determination.');
    setBusy(false);
    return ok;
  };

  const handleTransitionStatus = async (to: CaseStatus): Promise<void> => {
    if (!bundle) return;
    setBusy(true);
    const res = await prrApi.transitionCaseStatus({
      issueKey: bundle.case.issueKey,
      expectedCaseRevision: bundle.revision,
      to
    });
    await handleMutationResult(res, `Case status updated to ${to.replace(/_/g, ' ')}.`);
    setBusy(false);
  };

  const handleSimulateGates = async (): Promise<void> => {
    if (!bundle) return;
    setBusy(true);
    const res = await prrApi.simulateClosureGate(bundle.case.issueKey);
    setBusy(false);
    if (!res.ok) {
      setFeedback({ tone: 'danger', text: res.message });
      return;
    }
    setBundle((prev) => (prev ? { ...prev, gates: res.data } : prev));
    setFeedback({
      tone: res.data.passed ? 'success' : 'info',
      text: res.data.passed
        ? 'Live closure gate evaluation passed all 6 compliance checks.'
        : `Closure gate evaluation: ${res.data.blockingSummary}`
    });
  };

  const handleSeedDemo = async (): Promise<void> => {
    setBusy(true);
    const res = await prrApi.seedRealisticDemo();
    if (!res.ok) {
      setFeedback({ tone: 'danger', text: res.message });
      setBusy(false);
      return;
    }
    const preferred =
      res.data.entries.find((e) => e.demoSeedId === 'demo-bridge-inspection')?.issueKey ??
      res.data.entries[0]?.issueKey ??
      null;
    await loadWorkspace(preferred);
    setFeedback({
      tone: 'success',
      text: `Realistic demo ready — Created: ${res.data.created}, Reused: ${res.data.reused}, Rebuilt: ${res.data.rebuilt}.`
    });
    setBusy(false);
  };

  const handleResetDemo = async (): Promise<void> => {
    setBusy(true);
    const res = await prrApi.resetDemo();
    if (!res.ok) {
      setFeedback({ tone: 'danger', text: res.message });
      setBusy(false);
      return;
    }
    await loadWorkspace(null);
    setFeedback({
      tone: 'info',
      text: `Demo reset complete — Removed cases: ${res.data.removedCases}, Deleted issues: ${res.data.deletedIssues}, Archived issues: ${res.data.archivedIssues}.`
    });
    setBusy(false);
  };

  const handleJumpToParagraph = (recordId: string, paragraphId: string): void => {
    setActiveRecordId(recordId);
    setTriageFilter('ALL');
    handleFocusParagraph(paragraphId, true);
  };

  return (
    <div className="prr-workbench">
      <LedgerHeader
        projectKey={bootstrap?.projectKey ?? hostContext.projectKey}
        cases={bootstrap?.cases ?? []}
        selectedIssueKey={selectedIssueKey}
        bundle={bundle}
        busy={busy}
        demoSeeded={bootstrap?.demo.seeded ?? false}
        onSelectCase={(key) => void handleSelectCase(key)}
        onOpenCreateCase={() => {
          setCreateError(null);
          setCreateOpen(true);
        }}
        onTransitionStatus={(to) => void handleTransitionStatus(to)}
        onSeedDemo={() => void handleSeedDemo()}
        onResetDemo={() => void handleResetDemo()}
      />

      {/* Live Feedback & Status Announcements */}
      <div className="prr-feedback-stack" aria-live="polite">
        {feedback ? (
          <div className={`prr-banner prr-banner-${feedback.tone}`} role="status">
            <div className="prr-banner-content">
              <PrrIcon
                name={
                  feedback.tone === 'danger'
                    ? 'error'
                    : feedback.tone === 'warning'
                      ? 'warning'
                      : feedback.tone === 'success'
                        ? 'success'
                        : 'information'
                }
                label=""
              />
              <span>{feedback.text}</span>
            </div>
            <button
              type="button"
              className="prr-btn prr-btn-sm prr-btn-subtle"
              aria-label="Dismiss status message"
              onClick={() => setFeedback(null)}
            >
              <PrrIcon name="close" label="Dismiss" />
            </button>
          </div>
        ) : null}
      </div>

      {loading ? (
        <main className="prr-main">
          <div className="prr-onboarding">
            <h1>Loading Public Records Compliance Ledger...</h1>
            <p>Verifying Jira permissions and loading tracked statutory requests.</p>
          </div>
        </main>
      ) : !bundle && (bootstrap?.cases.length ?? 0) === 0 ? (
        <main className="prr-main">
          <section
            className="prr-onboarding"
            data-testid="empty-workspace-onboarding"
            aria-label="Empty Workspace Onboarding"
          >
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              <PrrIcon name="shield" label="Public Records Compliance" />
              <span className="prr-lozenge prr-lozenge-info">Zero-Egress Municipal Workbench</span>
            </div>
            <h1>Welcome to Public Records Requests for Jira</h1>
            <p>
              Track FOIA and Sunshine public-disclosure requests directly on Jira issues with
              deterministic PII pre-screening, live tactile black-bar redaction previews,
              cross-case precedent conflict warnings, and statutory clock tracking.
            </p>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
              <button
                type="button"
                className="prr-btn prr-btn-primary"
                disabled={busy}
                onClick={() => void handleSeedDemo()}
              >
                <PrrIcon name="refresh" label="" />
                Seed Realistic Demo (3 Scenarios)
              </button>
              <button
                type="button"
                className="prr-btn"
                disabled={busy}
                onClick={() => {
                  setCreateError(null);
                  setCreateOpen(true);
                }}
              >
                <PrrIcon name="add" label="" />
                Create New PRR Case
              </button>
            </div>
          </section>
        </main>
      ) : bundle ? (
        <>
          <RecordStrip
            records={bundle.records}
            activeRecordId={activeRecord?.recordId ?? null}
            triageFilter={triageFilter}
            counts={stripCounts}
            readOnly={readOnly}
            busy={busy}
            onSelectRecord={(recId) => {
              setActiveRecordId(recId);
              setTriageFilter('ALL');
              const rec = bundle.records.find((r) => r.recordId === recId);
              setFocusedParagraphId(rec?.paragraphs[0]?.id ?? null);
            }}
            onOpenIngestModal={() => {
              setIngestError(null);
              setIngestOpen(true);
            }}
            onRescanPii={() => void handleRescanPii()}
            onSelectTriageFilter={handleSelectTriageFilter}
          />

          <main className="prr-main">
            {/* Narrow-viewport (< 1080px) Segmented View Toggle */}
            <div
              className="prr-segmented-tabs"
              data-testid="segmented-tabs"
              role="tablist"
              aria-label="Workbench Viewport Mode"
            >
              <button
                type="button"
                role="tab"
                aria-selected={narrowTab === 'original'}
                className="prr-segmented-tab"
                onClick={() => handleSelectNarrowTab('original')}
              >
                <PrrIcon name="file" label="" />
                Original Source
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={narrowTab === 'redacted'}
                className="prr-segmented-tab"
                onClick={() => handleSelectNarrowTab('redacted')}
              >
                <PrrIcon name="eye-open" label="" />
                Live Redacted Preview ({stripCounts.upheldRedactions})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={narrowTab === 'compliance'}
                className="prr-segmented-tab"
                onClick={() => handleSelectNarrowTab('compliance')}
              >
                <PrrIcon name="list-checklist" label="" />
                Vaughn Log &amp; Gate
              </button>
            </div>

            {/* Wide (>= 1080px) 50/50 Synchronized Split-Pane / Narrow Tabbed Views */}
            <div className="prr-split-grid">
              <OriginalSourcePane
                record={activeRecord}
                allCaseRedactions={bundle.redactions}
                recordFindings={recordFindings}
                recordRedactions={recordRedactions}
                recordConflicts={recordConflicts}
                visibleParagraphIds={visibleParagraphIds}
                focusedParagraphId={focusedParagraphId}
                readOnly={readOnly}
                busy={busy}
                hiddenOnNarrow={narrowTab !== 'original'}
                nonVerbatimFeedback={nonVerbatimFeedback}
                onClearNonVerbatimFeedback={() => setNonVerbatimFeedback(null)}
                onFocusParagraph={(pid) => handleFocusParagraph(pid, false)}
                onConvertPii={handleConvertPii}
                onDismissPii={handleDismissPii}
                onCreateManualRedaction={handleCreateManualRedaction}
                onDecideRedaction={handleDecideRedaction}
                onAcknowledgeConflict={handleAcknowledgeConflict}
                onViewPrecedentCase={(key) => void handleSelectCase(key)}
                scrollContainerRef={originalScrollRef}
                onScrollSync={() => syncScroll('original')}
              />

              <RedactedPreviewPane
                recordTitle={activeRecord?.title ?? null}
                projectedRecord={projectedRecord}
                provenanceById={provenanceById}
                visibleParagraphIds={visibleParagraphIds}
                focusedParagraphId={focusedParagraphId}
                hiddenOnNarrow={narrowTab !== 'redacted'}
                onFocusParagraph={handleFocusParagraph}
                scrollContainerRef={redactedScrollRef}
                onScrollSync={() => syncScroll('redacted')}
              />
            </div>

            {/* Bottom Compliance Tabs */}
            <ComplianceTabs
              bundle={bundle}
              readOnly={readOnly}
              busy={busy}
              hiddenOnNarrow={narrowTab !== 'compliance'}
              onJumpToParagraph={handleJumpToParagraph}
              onPauseHold={handlePauseHold}
              onResumeHold={handleResumeHold}
              onGrantExtension={handleGrantExtension}
              onSignNoResponsiveRecords={handleSignNoRecords}
              onSimulateGates={handleSimulateGates}
            />
          </main>
        </>
      ) : null}

      <IngestRecordModal
        open={ingestOpen}
        confluence={bootstrap?.confluence ?? { available: false, reason: 'NOT_INSTALLED' }}
        busy={busy}
        errorMessage={ingestError}
        onClose={() => setIngestOpen(false)}
        onSubmit={handleIngestRecord}
      />

      <CreateCaseModal
        open={createOpen}
        defaultTimeZone={bootstrap?.currentUser.timeZone ?? hostContext.timeZone}
        busy={busy}
        errorMessage={createError}
        onClose={() => setCreateOpen(false)}
        onSubmit={handleCreateCase}
      />
    </div>
  );
}
