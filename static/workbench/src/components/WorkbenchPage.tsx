import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  consumePreferredIssueKey,
  isRovoEnabled,
  openRovoOfficer,
  prrApi,
  type HostContext
} from '../api/bridgeClient';
import type {
  AiReviewJob,
  CaseBundleView,
  CaseStatus,
  CaseSummaryView,
  ClosureGateEvaluation,
  CreateCasePayload,
  DeliveryRequest,
  ExecuteTransitionResult,
  GateAttachment,
  ExemptionCode,
  FinalizeReleaseResult,
  IngestSourcePayload,
  WorkspaceBootstrap
} from '../types/contracts';
import { isSealedStatus } from '../types/contracts';
import {
  AI_REVIEW_POLL_MS,
  aiDoneText,
  aiFailedText,
  aiProgressText,
  aiStartErrorText,
  isAiJobActive
} from '../utils/aiReviewText';
import {
  computeUpheldSpans,
  projectRedactedRecord
} from '../utils/redactionProjection';
import { type AnnounceTone, ClosureGatePanel } from './ClosureGatePanel';
import { ComplianceTabs } from './ComplianceTabs';
import { FinalizeReleaseModal } from './FinalizeReleaseModal';
import { ReceiptVerifier } from './ReleaseDeliverablesPanel';
import { CreateCaseModal } from './CreateCaseModal';
import { PrrIcon } from './Icons';
import { IngestRecordModal } from './IngestRecordModal';
import {
  LedgerHeader,
  clockPillClass,
  formatClockPillText,
  formatStatusLabel,
  statusLozengeClass
} from './LedgerHeader';
import {
  OriginalSourcePane,
  type NonVerbatimFeedback
} from './OriginalSourcePane';
import { RecordStrip, type TriageFilter } from './RecordStrip';
import {
  RedactedPreviewPane,
  type SafeRedactionProvenance
} from './RedactedPreviewPane';
import { ResetDemoModal, type ResetDemoEntryItem } from './ResetDemoModal';
import { UntrackCaseModal } from './UntrackCaseModal';

type NarrowTab = 'original' | 'redacted' | 'compliance';

interface FeedbackBanner {
  tone: 'info' | 'success' | 'warning' | 'danger';
  text: string;
}

interface AiReviewNotice {
  tone: 'info' | 'success' | 'warning' | 'danger';
  text: string;
}

interface PendingJump {
  recordId: string;
  paragraphId: string;
  nonce: number;
}

function pluralize(count: number, singular: string, plural?: string): string {
  return `${count} ${count === 1 ? singular : (plural ?? `${singular}s`)}`;
}

export interface WorkbenchPageProps {
  hostContext: HostContext;
}

export function WorkbenchPage({ hostContext }: WorkbenchPageProps): React.ReactElement {
  const [bootstrap, setBootstrap] = useState<WorkspaceBootstrap | null>(null);
  const [selectedIssueKey, setSelectedIssueKey] = useState<string | null>(null);
  const [bundle, setBundle] = useState<CaseBundleView | null>(null);
  const [readOnlySummary, setReadOnlySummary] = useState<CaseSummaryView | null>(null);
  const [userDisplayNames, setUserDisplayNames] = useState<Record<string, string>>({});
  const [activeRecordId, setActiveRecordId] = useState<string | null>(null);
  const [focusedParagraphId, setFocusedParagraphId] = useState<string | null>(null);
  const [pendingJump, setPendingJump] = useState<PendingJump | null>(null);
  const [triageFilter, setTriageFilter] = useState<TriageFilter>('ALL');
  const [narrowTab, setNarrowTab] = useState<NarrowTab>('original');

  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [rovoAvailable, setRovoAvailable] = useState(false);
  const [feedback, setFeedback] = useState<FeedbackBanner | null>(null);
  const [nonVerbatimFeedback, setNonVerbatimFeedback] = useState<NonVerbatimFeedback | null>(null);

  const [ingestOpen, setIngestOpen] = useState(false);
  // Shown after a successful Seed; dismissing it lasts for this session only.
  const [sampleBannerVisible, setSampleBannerVisible] = useState(false);
  const [ingestError, setIngestError] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [resetDemoOpen, setResetDemoOpen] = useState(false);
  const [untrackOpen, setUntrackOpen] = useState(false);
  const [finalizeMode, setFinalizeMode] = useState<'finalize' | 'retry' | null>(null);
  const closureSyncedRef = useRef<Set<string>>(new Set());
  const [aiJob, setAiJob] = useState<AiReviewJob | null>(null);
  const [aiNotice, setAiNotice] = useState<AiReviewNotice | null>(null);

  const originalScrollRef = useRef<HTMLDivElement>(null);
  const redactedScrollRef = useRef<HTMLDivElement>(null);
  const isSyncingScrollRef = useRef(false);
  const requestedUserIdsRef = useRef<Set<string>>(new Set());

  const showFeedback = useCallback((next: FeedbackBanner | null): void => {
    setFeedback((prev) => {
      if (next === null) return null;
      if (prev && prev.tone === next.tone && prev.text === next.text) return prev;
      return next;
    });
  }, []);

  const canEdit = bootstrap?.permissions.canEdit ?? false;
  const canCreate = bootstrap?.permissions.canCreate ?? false;

  const loadReadOnlySummary = useCallback(
    async (issueKey: string, fallbackList?: readonly CaseSummaryView[]): Promise<CaseSummaryView | null> => {
      const res = await prrApi.getCaseSummary(issueKey);
      if (res.ok && res.data.tracked) {
        setBundle(null);
        setReadOnlySummary(res.data);
        setSelectedIssueKey(res.data.issueKey);
        return res.data;
      }
      const fallback = fallbackList?.find((c) => c.issueKey === issueKey) ?? null;
      if (fallback) {
        setBundle(null);
        setReadOnlySummary(fallback);
        setSelectedIssueKey(fallback.issueKey);
        return fallback;
      }
      setBundle(null);
      setReadOnlySummary(null);
      if (!res.ok) {
        showFeedback({ tone: 'danger', text: res.message });
      }
      return null;
    },
    [showFeedback]
  );

  const loadBundle = useCallback(
    async (
      issueKey: string,
      opts?: { allowEdit?: boolean; summaryFallback?: readonly CaseSummaryView[] }
    ): Promise<CaseBundleView | null> => {
      const mayEdit = opts?.allowEdit ?? canEdit;
      if (!mayEdit) {
        await loadReadOnlySummary(issueKey, opts?.summaryFallback ?? bootstrap?.cases);
        return null;
      }
      const res = await prrApi.getCaseBundle(issueKey);
      if (!res.ok) {
        if (res.errorCode === 'INSUFFICIENT_PERMISSION') {
          await loadReadOnlySummary(issueKey, opts?.summaryFallback ?? bootstrap?.cases);
          return null;
        }
        setBundle(null);
        setReadOnlySummary(null);
        showFeedback({ tone: 'danger', text: res.message });
        return null;
      }
      setReadOnlySummary(null);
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
    },
    [activeRecordId, bootstrap?.cases, canEdit, loadReadOnlySummary, showFeedback]
  );

  const loadBundleRef = useRef(loadBundle);
  loadBundleRef.current = loadBundle;

  // Poll the AI review job every 2 seconds while it runs; stop on DONE, FAILED, case change or unmount.
  useEffect(() => {
    if (aiJob === null || !isAiJobActive(aiJob)) return undefined;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void (async () => {
        const res = await prrApi.getAiReviewJob(aiJob.issueKey, aiJob.jobId);
        if (cancelled) return;
        if (!res.ok) {
          setAiJob(null);
          setAiNotice({ tone: 'danger', text: res.message });
          return;
        }
        const next = res.data;
        if (next.status === 'DONE' || next.status === 'FAILED') {
          setAiNotice(
            next.status === 'DONE'
              ? { tone: 'success', text: aiDoneText(next) }
              : { tone: next.failureCode === 'AI_DAILY_CAP_REACHED' ? 'warning' : 'danger', text: aiFailedText(next) }
          );
          await loadBundleRef.current(next.issueKey);
          if (cancelled) return;
        }
        setAiJob(next);
      })();
    }, AI_REVIEW_POLL_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [aiJob]);

  useEffect(() => {
    if (aiJob !== null && aiJob.issueKey !== selectedIssueKey) {
      setAiJob(null);
      setAiNotice(null);
    }
  }, [aiJob, selectedIssueKey]);

  const loadWorkspace = useCallback(
    async (preferredKey?: string | null): Promise<void> => {
      const bootRes = await prrApi.getWorkspaceBootstrap();
      if (!bootRes.ok) {
        showFeedback({ tone: 'danger', text: bootRes.message });
        setLoading(false);
        return;
      }
      setBootstrap(bootRes.data);
      if (bootRes.data.currentUser.displayName) {
        const { accountId, displayName } = bootRes.data.currentUser;
        setUserDisplayNames((prev) => (prev[accountId] === displayName ? prev : { ...prev, [accountId]: displayName }));
      }

      const cases = bootRes.data.cases;
      if (cases.length === 0) {
        setSelectedIssueKey(null);
        setBundle(null);
        setReadOnlySummary(null);
        setActiveRecordId(null);
        setLoading(false);
        return;
      }

      const candidate =
        preferredKey && cases.some((c) => c.issueKey === preferredKey)
          ? preferredKey
          : cases.find((c) => c.status === 'REVIEWING')?.issueKey ?? cases[0]!.issueKey;

      await loadBundle(candidate, {
        allowEdit: bootRes.data.permissions.canEdit,
        summaryFallback: cases
      });
      setLoading(false);
    },
    [loadBundle, showFeedback]
  );

  // Resolve Jira display names for officer account IDs referenced in the active bundle.
  useEffect(() => {
    if (!bundle) return;
    const ids = new Set<string>();
    for (const c of bundle.conflicts) {
      if (c.acknowledgedBy) ids.add(c.acknowledgedBy);
    }
    if (bundle.case.noResponsiveRecordsDetermination?.officerAccountId) {
      ids.add(bundle.case.noResponsiveRecordsDetermination.officerAccountId);
    }
    for (const r of bundle.redactions) {
      if (r.decidedBy) ids.add(r.decidedBy);
    }
    const toFetch = [...ids].filter(
      (id) => !userDisplayNames[id] && !requestedUserIdsRef.current.has(id)
    );
    if (toFetch.length === 0) return;
    for (const id of toFetch) requestedUserIdsRef.current.add(id);

    let active = true;
    void prrApi.resolveUserDisplayNames(toFetch.slice(0, 25)).then((res) => {
      if (!active || !res.ok) return;
      if (Object.keys(res.data.users).length > 0) {
        setUserDisplayNames((prev) => ({ ...prev, ...res.data.users }));
      }
    });
    return () => {
      active = false;
    };
  }, [bundle, userDisplayNames]);

  useEffect(() => {
    const preferred = consumePreferredIssueKey() ?? hostContext.issueKey;
    void loadWorkspace(preferred);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    let active = true;
    void isRovoEnabled().then((enabled) => {
      if (active) setRovoAvailable(enabled);
    });
    return () => {
      active = false;
    };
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
      const containerRect = container.getBoundingClientRect();
      const elRect = el.getBoundingClientRect();
      const targetTop = container.scrollTop + (elRect.top - containerRect.top) - 8;
      container.scrollTo({ top: Math.max(0, targetTop), behavior: 'auto' });
    }
  };

  const scrollBothPanesToParagraph = useCallback((paragraphId: string): void => {
    isSyncingScrollRef.current = true;
    scrollPaneToParagraph(originalScrollRef.current, paragraphId);
    scrollPaneToParagraph(redactedScrollRef.current, paragraphId);
    requestAnimationFrame(() => {
      isSyncingScrollRef.current = false;
    });
  }, []);

  const handleFocusParagraph = useCallback(
    (paragraphId: string, jumpToOriginal = false): void => {
      setFocusedParagraphId(paragraphId);
      if (jumpToOriginal) {
        setNarrowTab('original');
      }
      requestAnimationFrame(() => {
        scrollBothPanesToParagraph(paragraphId);
      });
    },
    [scrollBothPanesToParagraph]
  );

  useEffect(() => {
    if (!pendingJump) return;
    if (activeRecord?.recordId !== pendingJump.recordId) return;
    const { paragraphId, nonce } = pendingJump;
    const rafId = requestAnimationFrame(() => {
      scrollBothPanesToParagraph(paragraphId);
      setPendingJump((current) => (current && current.nonce === nonce ? null : current));
    });
    return () => cancelAnimationFrame(rafId);
  }, [activeRecord?.recordId, pendingJump, scrollBothPanesToParagraph]);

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

  const canReviewAi = canEdit && bundle !== null && !readOnly;
  const aiReviewActive = isAiJobActive(aiJob);
  const aiStatus: AiReviewNotice | null =
    aiJob !== null && aiReviewActive
      ? {
          tone: 'info',
          text: aiProgressText(aiJob, bundle?.records.find((r) => r.recordId === aiJob.currentRecordId)?.title ?? null)
        }
      : aiNotice;

  const handleStartAiReview = async (recordId?: string): Promise<void> => {
    if (!bundle || !canReviewAi || aiReviewActive) return;
    setAiNotice(null);
    const res = await prrApi.startAiReview(bundle.case.issueKey, recordId);
    if (!res.ok) {
      const soft = res.errorCode === 'AI_DAILY_CAP_REACHED' || res.errorCode === 'AI_UNAVAILABLE';
      setAiNotice({ tone: soft ? 'warning' : 'danger', text: aiStartErrorText(res.errorCode, res.message) });
      return;
    }
    setAiJob(res.data);
  };

  const handleSelectCase = async (issueKey: string): Promise<void> => {
    if (!issueKey) return;
    setBusy(true);
    setPendingJump(null);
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
      text: `${(res.data.recordIds?.length ?? 1) > 1 ? `Saved ${res.data.recordIds.length} records` : 'Ingested record'} (${pluralize(res.data.paragraphCount, 'paragraph')}, ${pluralize(res.data.findingsCount, 'PII hit')} detected, ${pluralize(res.data.activeConflicts, 'active conflict')}).`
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
    const priorItem = bundle.redactions.find(
      (r) => r.recordId === activeRecord.recordId && r.id === input.redactionId
    );
    const wasPending = priorItem?.humanDecision === 'PENDING';
    const priorDetectedCount = bundle.findings.filter(
      (f) => f.recordId === activeRecord.recordId && f.status === 'DETECTED'
    ).length;
    const priorPendingCount = bundle.redactions.filter(
      (r) => r.recordId === activeRecord.recordId && r.humanDecision === 'PENDING'
    ).length;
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
    let successMessage = 'Redaction upheld and projected into live redacted preview.';
    if (input.decision === 'REJECTED') {
      if (wasPending) {
        successMessage = 'Proposal rejected.';
      } else if (res.ok) {
        const nextDetectedCount = res.data.findings.filter(
          (f) => f.recordId === activeRecord.recordId && f.status === 'DETECTED'
        ).length;
        const nextPendingCount = res.data.redactions.filter(
          (r) => r.recordId === activeRecord.recordId && r.humanDecision === 'PENDING'
        ).length;
        const reopenedPii = Math.max(0, nextDetectedCount - priorDetectedCount);
        const reopenedProposals = Math.max(0, nextPendingCount - priorPendingCount);
        const parts: string[] = [];
        if (reopenedPii > 0) parts.push(pluralize(reopenedPii, 'PII hit'));
        if (reopenedProposals > 0) parts.push(pluralize(reopenedProposals, 'proposal'));
        successMessage =
          parts.length > 0
            ? `Redaction rejected; ${parts.join(' and ')} reopened.`
            : 'Redaction rejected and removed from redacted preview.';
      } else {
        successMessage = 'Redaction rejected and removed from redacted preview.';
      }
    }
    const ok = await handleMutationResult(res, successMessage);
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

  const announce = useCallback(
    (text: string, tone: AnnounceTone): void => {
      showFeedback({ tone, text });
    },
    [showFeedback]
  );

  const handleGatesUpdated = useCallback((gates: ClosureGateEvaluation): void => {
    setBundle((prev) => (prev ? { ...prev, gates } : prev));
    setReadOnlySummary((prev) => (prev ? { ...prev, gates } : prev));
  }, []);

  const handleGateAttachmentChanged = useCallback((gateAttachment: GateAttachment): void => {
    setBundle((prev) => (prev ? { ...prev, gateAttachment } : prev));
    setReadOnlySummary((prev) => (prev ? { ...prev, gateAttachment } : prev));
  }, []);

  const handleTransitionExecuted = async (result: ExecuteTransitionResult): Promise<void> => {
    const key = bundle?.case.issueKey ?? readOnlySummary?.issueKey;
    if (!key) return;
    if (bundle) {
      await loadBundle(key);
    } else {
      await loadReadOnlySummary(key);
    }
    await refreshBootstrapSilent();
    if (result.caseStatus === 'CLOSED') {
      showFeedback({ tone: 'success', text: `${key} is closed. Its sealed receipt still verifies.` });
    }
  };

  const handleConfirmFinalize = async (request: DeliveryRequest): Promise<FinalizeReleaseResult | null> => {
    if (!bundle || finalizeMode === null) return null;
    setBusy(true);
    const res = await prrApi.finalizeRelease({
      issueKey: bundle.case.issueKey,
      ...(finalizeMode === 'finalize' ? { expectedCaseRevision: bundle.revision } : {}),
      delivery: request
    });
    setBusy(false);
    if (!res.ok) {
      setFinalizeMode(null);
      if (res.errorCode === 'KVS_REVISION_CONFLICT') {
        await loadBundle(bundle.case.issueKey);
        showFeedback({ tone: 'warning', text: res.message });
      } else {
        showFeedback({ tone: 'danger', text: res.message });
      }
      return null;
    }
    setBundle(res.data.view);
    await refreshBootstrapSilent();
    showFeedback(
      res.data.delivery
        ? {
            tone: res.data.delivery.fallbackReason && res.data.delivery.fallbackReason !== 'OFFICER_SELECTED_JIRA' ? 'info' : 'success',
            text:
              `${res.data.sealed === 'NEWLY_SEALED' ? 'Release sealed' : 'Release delivery completed'} for ${bundle.case.issueKey}. ` +
              (res.data.delivery.channel === 'CONFLUENCE_PAGE'
                ? 'The release package was published to Confluence.'
                : `The release package was posted as Jira comment #${res.data.delivery.ref}.`)
          }
        : {
            tone: 'warning',
            text: `Release sealed for ${bundle.case.issueKey}, but delivery did not complete: ${res.data.deliveryError?.message ?? 'unknown error'}`
          }
    );
    return res.data;
  };

  // A released case whose Jira issue was closed elsewhere moves to CLOSED when an editor opens it.
  useEffect(() => {
    if (!bundle || !canEdit || bundle.case.status !== 'RELEASED') return;
    const key = bundle.case.issueKey;
    if (closureSyncedRef.current.has(key)) return;
    closureSyncedRef.current.add(key);
    let active = true;
    void prrApi.syncCaseClosure(key).then(async (res) => {
      if (!active || !res.ok || !res.data.changed) return;
      await loadBundle(key);
      await refreshBootstrapSilent();
      showFeedback({ tone: 'info', text: `${key} was closed in Jira, so the released case is now closed.` });
    });
    return () => {
      active = false;
    };
  }, [bundle, canEdit, loadBundle, refreshBootstrapSilent, showFeedback]);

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
    setSampleBannerVisible(true);
    setFeedback({
      tone: 'success',
      text: `Realistic demo ready — Created: ${res.data.created}, Reused: ${res.data.reused}, Rebuilt: ${res.data.rebuilt}.`
    });
    setBusy(false);
  };

  const handleConfirmResetDemo = async (): Promise<void> => {
    setBusy(true);
    const res = await prrApi.resetDemo();
    if (!res.ok) {
      setResetDemoOpen(false);
      showFeedback({ tone: 'danger', text: res.message });
      setBusy(false);
      return;
    }
    setResetDemoOpen(false);
    setSampleBannerVisible(false);
    await loadWorkspace(null);
    showFeedback({
      tone: 'info',
      text: `Demo reset complete — Removed cases: ${res.data.removedCases}, Deleted issues: ${res.data.deletedIssues}, Archived issues: ${res.data.archivedIssues}.`
    });
    setBusy(false);
  };

  const handleConfirmUntrackCase = async (confirmIssueKey: string): Promise<void> => {
    if (!bundle) return;
    const targetKey = bundle.case.issueKey;
    setBusy(true);
    const res = await prrApi.untrackCase({
      issueKey: targetKey,
      expectedCaseRevision: bundle.revision,
      confirmIssueKey
    });
    if (!res.ok) {
      setUntrackOpen(false);
      if (res.errorCode === 'KVS_REVISION_CONFLICT') {
        await loadBundle(targetKey);
        await refreshBootstrapSilent();
        showFeedback({ tone: 'warning', text: res.message });
      } else {
        showFeedback({ tone: 'danger', text: res.message });
      }
      setBusy(false);
      return;
    }
    setUntrackOpen(false);
    await loadWorkspace(null);
    showFeedback({
      tone: 'info',
      text: `Untracked ${res.data.issueKey} from local compliance storage. The Jira issue remains intact.`
    });
    setBusy(false);
  };

  const resetDemoEntries = useMemo<ResetDemoEntryItem[]>(() => {
    const entries = bootstrap?.demo.entries ?? [];
    const titleByKey = new Map((bootstrap?.cases ?? []).map((c) => [c.issueKey, c.requestTitle] as const));
    return entries.map((e) => {
      const title = titleByKey.get(e.issueKey);
      return title ? { issueKey: e.issueKey, requestTitle: title } : { issueKey: e.issueKey };
    });
  }, [bootstrap]);

  const handleJumpToParagraph = (recordId: string, paragraphId: string): void => {
    setActiveRecordId(recordId);
    setTriageFilter('ALL');
    setFocusedParagraphId(paragraphId);
    setNarrowTab('original');
    setPendingJump((prev) => ({ recordId, paragraphId, nonce: (prev?.nonce ?? 0) + 1 }));
  };

  const handleOpenRovo = async (): Promise<void> => {
    if (!bundle) return;
    const recordHint = activeRecord ? ` starting with record ${activeRecord.recordId}` : '';
    const prompt = `Review Public Records Request ${bundle.case.issueKey}${recordHint} for statutory FOIA exemptions, cross-case precedent conflicts, and verbatim PENDING redaction proposals.`;
    const res = await openRovoOfficer(prompt);
    if (!res.opened) {
      showFeedback({ tone: 'warning', text: res.message ?? 'Rovo is not enabled on this Jira site.' });
    } else if (res.message) {
      showFeedback({ tone: 'info', text: res.message });
    }
  };

  const handleRefreshCase = async (): Promise<void> => {
    if (!bundle) return;
    setBusy(true);
    // Lets a released case pick up a Jira closure made elsewhere since it was opened.
    closureSyncedRef.current.delete(bundle.case.issueKey);
    const reloaded = await loadBundle(bundle.case.issueKey);
    await refreshBootstrapSilent();
    if (reloaded) {
      const pendingCount = reloaded.redactions.filter((r) => r.humanDecision === 'PENDING').length;
      const activeConflictCount = reloaded.conflicts.filter((c) => c.status === 'ACTIVE').length;
      showFeedback({
        tone: 'info',
        text: `Reloaded ${reloaded.case.issueKey} (${pluralize(pendingCount, 'pending proposal')}, ${pluralize(activeConflictCount, 'active conflict')}).`
      });
    }
    setBusy(false);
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
        rovoAvailable={rovoAvailable}
        canReviewAi={canReviewAi}
        aiReviewActive={aiReviewActive}
        onReviewAllAi={() => void handleStartAiReview()}
        canEdit={canEdit}
        canCreate={canCreate}
        onSelectCase={(key) => {
          showFeedback(null);
          void handleSelectCase(key);
        }}
        onOpenCreateCase={() => {
          showFeedback(null);
          setCreateError(null);
          setCreateOpen(true);
        }}
        onTransitionStatus={(to) => void handleTransitionStatus(to)}
        onSeedDemo={() => void handleSeedDemo()}
        onResetDemo={() => setResetDemoOpen(true)}
        onOpenRovo={() => void handleOpenRovo()}
        onRefreshCase={() => void handleRefreshCase()}
        onFinalizeRelease={() => setFinalizeMode('finalize')}
        onUntrackCase={() => setUntrackOpen(true)}
      />

      {/* Live Feedback & Status Announcements */}
      <div className="prr-feedback-stack" aria-live="polite">
        {sampleBannerVisible && bootstrap?.demo.seeded ? (
          <div className="prr-banner prr-banner-info" role="status" data-testid="sample-data-banner">
            <div className="prr-banner-content">
              <PrrIcon name="information" label="" />
              <span>These are sample requests. Import your own record to try it on real content.</span>
            </div>
            <div className="prr-inline-actions">
              {bundle && canEdit && !readOnly ? (
                <button
                  type="button"
                  className="prr-btn prr-btn-sm"
                  data-testid="sample-banner-import-btn"
                  disabled={busy}
                  onClick={() => {
                    setIngestError(null);
                    setIngestOpen(true);
                  }}
                >
                  <PrrIcon name="add" label="" />
                  Import a record
                </button>
              ) : null}
              <button
                type="button"
                className="prr-btn prr-btn-sm prr-btn-subtle"
                aria-label="Dismiss sample data message"
                data-testid="sample-banner-dismiss-btn"
                onClick={() => setSampleBannerVisible(false)}
              >
                <PrrIcon name="close" label="Dismiss" />
              </button>
            </div>
          </div>
        ) : null}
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
            {canCreate ? (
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
                    showFeedback(null);
                    setCreateError(null);
                    setCreateOpen(true);
                  }}
                >
                  <PrrIcon name="add" label="" />
                  Create New PRR Case
                </button>
              </div>
            ) : (
              <div className="prr-banner prr-banner-info" role="status">
                <div className="prr-banner-content">
                  <PrrIcon name="information" label="" />
                  <span>
                    No public records cases are tracked in this project yet. Ask an editor for
                    access to create or review cases.
                  </span>
                </div>
              </div>
            )}
          </section>
        </main>
      ) : !bundle && readOnlySummary ? (
        <main className="prr-main">
          <section
            className="prr-issue-card"
            data-testid="readonly-case-summary"
            aria-label="Read-Only Case Summary"
          >
            <div className="prr-banner prr-banner-info" role="status">
              <div className="prr-banner-content">
                <PrrIcon name="information" label="" />
                <span>
                  You can view this case&apos;s status. Ask an editor for redaction access.
                </span>
              </div>
            </div>

            <div className="prr-header-row">
              <div className="prr-case-title-row">
                <span className="prr-lozenge prr-lozenge-neutral prr-mono">
                  {readOnlySummary.issueKey}
                </span>
                <h1 className="prr-case-title">{readOnlySummary.requestTitle}</h1>
                <span className={statusLozengeClass(readOnlySummary.status)}>
                  {formatStatusLabel(readOnlySummary.status)}
                </span>
                {readOnlySummary.isDemo ? (
                  <span className="prr-lozenge prr-lozenge-info">Demo</span>
                ) : null}
                {readOnlySummary.sealed ? (
                  <span className="prr-lozenge prr-lozenge-success">
                    <PrrIcon name="status-verified" label="Receipt verified" />
                    Sealed Receipt
                  </span>
                ) : null}
              </div>

              <span className={clockPillClass(readOnlySummary.clock)}>
                <PrrIcon name="clock" label="Statutory clock" />
                {formatClockPillText(readOnlySummary.clock)}
              </span>
            </div>

            <div className="prr-case-subtitle">
              Received <span className="prr-mono">{readOnlySummary.clock.receivedOn}</span> ·{' '}
              {pluralize(readOnlySummary.counts.records, 'responsive record')} ingested
            </div>

            <div className="prr-kpi-grid" role="group" aria-label="Case readiness summary">
              <div className="prr-kpi-card">
                <span className="prr-kpi-label">Responsive Records</span>
                <span className="prr-kpi-value">{readOnlySummary.counts.records}</span>
              </div>
              <div className="prr-kpi-card">
                <span className="prr-kpi-label">PII Unresolved</span>
                <span className="prr-kpi-value">{readOnlySummary.counts.piiUnresolved}</span>
              </div>
              <div className="prr-kpi-card">
                <span className="prr-kpi-label">Pending Proposals</span>
                <span className="prr-kpi-value">{readOnlySummary.counts.pendingProposals}</span>
              </div>
              <div className="prr-kpi-card">
                <span className="prr-kpi-label">Active Conflicts</span>
                <span className="prr-kpi-value">{readOnlySummary.counts.activeConflicts}</span>
              </div>
            </div>

            <ClosureGatePanel
              issueKey={readOnlySummary.issueKey}
              gates={readOnlySummary.gates}
              canTransition={readOnlySummary.canEdit}
              busy={busy}
              onGatesUpdated={handleGatesUpdated}
              onAnnounce={announce}
              onTransitionExecuted={handleTransitionExecuted}
              gateAttachment={readOnlySummary.gateAttachment}
              canManageGate={readOnlySummary.canManageGate === true}
              onGateAttachmentChanged={handleGateAttachmentChanged}
            />

            {readOnlySummary.sealed ? (
              <ReceiptVerifier
                issueKey={readOnlySummary.issueKey}
                busy={busy}
                onAnnounce={announce}
                onVerified={(result) => handleGatesUpdated(result.gates)}
              />
            ) : null}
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
                refusals={activeRecord ? bundle.refusals?.[activeRecord.recordId] : undefined}
                canReviewAi={canReviewAi}
                aiReviewActive={aiReviewActive}
                aiReviewStatus={aiStatus}
                onReviewWithAi={(recordId) => void handleStartAiReview(recordId)}
                allCaseRedactions={bundle.redactions}
                recordFindings={recordFindings}
                recordRedactions={recordRedactions}
                recordConflicts={recordConflicts}
                userDisplayNames={userDisplayNames}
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
                userDisplayNames={userDisplayNames}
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
              userDisplayNames={userDisplayNames}
              readOnly={readOnly}
              busy={busy}
              hiddenOnNarrow={narrowTab !== 'compliance'}
              onJumpToParagraph={handleJumpToParagraph}
              onViewPrecedentCase={(key) => void handleSelectCase(key)}
              onPauseHold={handlePauseHold}
              onResumeHold={handleResumeHold}
              onGrantExtension={handleGrantExtension}
              onSignNoResponsiveRecords={handleSignNoRecords}
              canEdit={canEdit}
              onAnnounce={announce}
              onGatesUpdated={handleGatesUpdated}
              canManageGate={bootstrap?.permissions.canManageGate === true}
              onGateAttachmentChanged={handleGateAttachmentChanged}
              onTransitionExecuted={handleTransitionExecuted}
              onRetryDelivery={() => setFinalizeMode('retry')}
            />
          </main>
        </>
      ) : null}

      <IngestRecordModal
        open={ingestOpen}
        caseIssueKey={bundle?.case.issueKey ?? ''}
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

      {bundle ? (
        <FinalizeReleaseModal
          open={finalizeMode !== null}
          mode={finalizeMode ?? 'finalize'}
          issueKey={bundle.case.issueKey}
          isDemo={bundle.case.isDemo}
          confluence={bootstrap?.confluence ?? { available: false, reason: 'NOT_INSTALLED' }}
          busy={busy}
          onClose={() => setFinalizeMode(null)}
          onConfirm={handleConfirmFinalize}
        />
      ) : null}

      <ResetDemoModal
        open={resetDemoOpen}
        entries={resetDemoEntries}
        busy={busy}
        onCancel={() => setResetDemoOpen(false)}
        onConfirm={handleConfirmResetDemo}
      />

      {bundle ? (
        <UntrackCaseModal
          open={untrackOpen}
          issueKey={bundle.case.issueKey}
          requestTitle={bundle.case.requestTitle}
          busy={busy}
          onCancel={() => setUntrackOpen(false)}
          onConfirm={handleConfirmUntrackCase}
        />
      ) : null}
    </div>
  );
}
