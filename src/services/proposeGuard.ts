/**
 * The one propose guard. Both AI paths (the Rovo propose action and the in-app AI review
 * worker) call it after their own authorization, so "AI cannot invent a quote" is the same
 * code for both.
 *
 * Invariants:
 * - Every stored proposal is PENDING with the caller's source; nothing here sets UPHELD or
 *   REJECTED, touches holds or extensions, or seals a release.
 * - The quote must be a verbatim substring of the target paragraph and the code a valid
 *   exemption code; refusals return a self-correcting payload and never touch the redaction store.
 * - Four refusal codes increment the per-record counter (agent refusals and AI review drops
 *   are counted separately); counting is best effort and never changes the response.
 */
import type { CaseBundle, ExemptionCode, ProposalSource, RedactionItem, RefusalCode, ResponsiveRecord } from '../domain/types';
import { DomainError } from '../domain/types';
import { MIN_RATIONALE_LENGTH, VALID_EXEMPTION_CODES, assertNoQuoteLeak, isValidExemptionCode } from '../domain/exemptions';
import { sanitizeText } from '../domain/normalizer';
import { computeUpheldSpans, verifyVerbatimQuote } from '../domain/redactionEngine';
import { getOrCreateHashKey, listAllPrecedents, loadCaseBundle, recordRefusal } from '../storage/kvsRepository';
import { type CaseChanges, assertWritable, commitChanges, recomputeConflicts, redactionId, sensitiveQuotes } from './caseService';

export type ProposeResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; errorCode: string; message: string; [key: string]: unknown };

export interface ProposeInput {
  issueKey: string;
  recordId: string;
  paragraphId: string;
  /** Raw quote as received (sanitized here). */
  exactQuote: string;
  /** Raw exemption code as received (trimmed and validated here). */
  exemptionCode: string;
  /** Raw rationale as received (sanitized here). */
  rationale: string;
  source: ProposalSource;
  /** Account the proposal is attributed to: the agent's caller, or the person who started the AI review. */
  proposedBy: string;
  nowIso: string;
  /**
   * CHECK runs every check and returns what COMMIT would refuse, without writing anything and
   * without counting. The AI review uses it to give the model one chance to fix a quote.
   */
  mode?: 'COMMIT' | 'CHECK';
}

/** Codes that are counted per record (the same four for both sources). */
export const COUNTED_REFUSAL_CODES: readonly RefusalCode[] = Object.freeze([
  'NON_VERBATIM_QUOTE',
  'EMPTY_QUOTE',
  'INVALID_EXEMPTION_CODE',
  'PARAGRAPH_NOT_FOUND'
]);

const MAX_PROPOSAL_CONFLICT_RETRIES = 2;

const RATIONALE_LEAK_GUIDANCE =
  'Rewrite the legal harm rationale using category-level harm language (for example, ' +
  '"personal privacy identifier", "confidential vendor pricing methodology", or ' +
  '"predecisional staff engineering opinion") without repeating any words or digits from the quoted text.';

function validCodesCopy(): ExemptionCode[] {
  return [...VALID_EXEMPTION_CODES];
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function findRecordInBundle(bundle: CaseBundle, recordId: string): ResponsiveRecord | undefined {
  return bundle.records.find((r) => r.recordId === recordId);
}

function buildProposalId(
  existingForRecord: readonly RedactionItem[],
  parts: {
    issueKey: string;
    recordId: string;
    paragraphId: string;
    start: number;
    end: number;
    exemptionCode: ExemptionCode;
    source: ProposalSource;
    nowIso: string;
  }
): string {
  const baseId = redactionId({
    issueKey: parts.issueKey,
    recordId: parts.recordId,
    paragraphId: parts.paragraphId,
    start: parts.start,
    end: parts.end,
    source: parts.source,
    nowIso: parts.nowIso
  });
  if (!existingForRecord.some((r) => r.id === baseId)) {
    return baseId;
  }
  const slug = parts.exemptionCode.toLowerCase().replace(/[^a-z0-9]+/g, '');
  const withCode = `${baseId}-${slug}`;
  if (!existingForRecord.some((r) => r.id === withCode)) {
    return withCode;
  }
  return `${withCode}-${existingForRecord.length + 1}`;
}

/**
 * Counts a refused proposal on its record, best effort. Reached only after the caller passed
 * its permission check and the case and record were found. A counter failure is logged by
 * error name only and never changes the response; the redaction store is never touched here.
 */
async function countRefusal(issueKey: string, recordId: string, code: RefusalCode, source: ProposalSource): Promise<void> {
  try {
    await recordRefusal(issueKey, recordId, code, source);
  } catch (err) {
    console.error('PRR refusal counter write failed', err instanceof Error ? err.name : typeof err);
  }
}

/**
 * A duplicate is an identical PENDING proposal on the same span and code. The agent matches
 * its own proposals only (unchanged behaviour); the AI review also skips spans any other
 * pending proposal already covers, so a person never sees the same suggestion twice.
 */
function isDuplicate(r: RedactionItem, source: ProposalSource, paragraphId: string, start: number, end: number, code: ExemptionCode): boolean {
  const sameSource = source === 'ROVO_AGENT' ? r.source === 'ROVO_AGENT' : true;
  return (
    sameSource &&
    r.humanDecision === 'PENDING' &&
    r.paragraphId === paragraphId &&
    r.startOffset === start &&
    r.endOffset === end &&
    r.exemptionCode === code
  );
}

/**
 * Runs every propose check and, in COMMIT mode, stores one PENDING proposal. The caller
 * must already have authorized the SENSITIVE tier (or, for the AI review, have done so when
 * the job was started). Sealed or locked cases throw the usual service errors.
 */
export async function proposeRedaction(input: ProposeInput): Promise<ProposeResult> {
  const { issueKey, recordId, paragraphId, source, proposedBy, nowIso } = input;
  const commit = (input.mode ?? 'COMMIT') === 'COMMIT';
  const count = async (code: RefusalCode): Promise<void> => {
    if (commit) await countRefusal(issueKey, recordId, code, source);
  };

  for (let attempt = 0; attempt <= MAX_PROPOSAL_CONFLICT_RETRIES; attempt += 1) {
    const loaded = await loadCaseBundle(issueKey);
    if (loaded === null) {
      return {
        ok: false,
        errorCode: 'CASE_NOT_FOUND',
        message: 'No public records case is tracked for this issue.'
      };
    }

    const { bundle } = loaded;
    assertWritable(bundle.case);

    const record = findRecordInBundle(bundle, recordId);
    if (record === undefined) {
      return {
        ok: false,
        errorCode: 'RECORD_NOT_FOUND',
        message: 'The record is not part of this case.',
        availableRecordIds: bundle.records.map((r) => r.recordId)
      };
    }

    const paragraph = record.paragraphs.find((par) => par.id === paragraphId);
    if (paragraph === undefined) {
      await count('PARAGRAPH_NOT_FOUND');
      return {
        ok: false,
        errorCode: 'PARAGRAPH_NOT_FOUND',
        message: 'The paragraph is not part of this record.',
        availableParagraphIds: record.paragraphs.map((par) => par.id),
        validExemptionCodes: validCodesCopy()
      };
    }

    const sanitizedQuote = sanitizeText(input.exactQuote);
    const verified = verifyVerbatimQuote(paragraph.text, sanitizedQuote);
    if (!verified.ok) {
      const code = verified.errorCode === 'EMPTY_QUOTE' ? 'EMPTY_QUOTE' : 'NON_VERBATIM_QUOTE';
      await count(code);
      return {
        ok: false,
        errorCode: code,
        message:
          code === 'EMPTY_QUOTE'
            ? 'exactQuote must not be empty. Copy an exact substring from targetParagraphText and retry.'
            : 'exactQuote must appear verbatim inside the target paragraph. Copy the exact substring from targetParagraphText and retry.',
        paragraphId: paragraph.id,
        targetParagraphText: paragraph.text,
        validExemptionCodes: validCodesCopy()
      };
    }

    const candidateCode = input.exemptionCode.trim();
    if (!isValidExemptionCode(candidateCode)) {
      await count('INVALID_EXEMPTION_CODE');
      return {
        ok: false,
        errorCode: 'INVALID_EXEMPTION_CODE',
        message: 'exemptionCode must match a valid statutory exemption code from validExemptionCodes.',
        paragraphId: paragraph.id,
        targetParagraphText: paragraph.text,
        validExemptionCodes: validCodesCopy()
      };
    }
    const exemptionCode: ExemptionCode = candidateCode;

    const trimmedRationale = sanitizeText(input.rationale).trim();
    if (trimmedRationale.length < MIN_RATIONALE_LENGTH) {
      return {
        ok: false,
        errorCode: 'RATIONALE_TOO_SHORT',
        message: `rationale must be at least ${MIN_RATIONALE_LENGTH} characters explaining foreseeable statutory harm.`,
        paragraphId: paragraph.id,
        minLength: MIN_RATIONALE_LENGTH,
        actualLength: trimmedRationale.length
      };
    }

    try {
      assertNoQuoteLeak(trimmedRationale, sensitiveQuotes(bundle, [verified.exactQuote]));
    } catch (err) {
      if (err instanceof DomainError && err.code === 'RATIONALE_CONTAINS_QUOTE') {
        return {
          ok: false,
          errorCode: 'RATIONALE_CONTAINS_QUOTE',
          message: 'rationale must not reproduce the redacted quote or any sensitive quote text from this case.',
          paragraphId: paragraph.id,
          exemptionCode,
          guidance: RATIONALE_LEAK_GUIDANCE
        };
      }
      throw err;
    }

    // Already-Upheld Guard: skip redundant PENDING proposal when span is already covered by UPHELD redactions.
    const upheldSpans = computeUpheldSpans(record, bundle.redactions).get(paragraph.id) ?? [];
    const coveringSpans = upheldSpans.filter((s) => s.start <= verified.startOffset && verified.endOffset <= s.end);
    if (coveringSpans.length > 0) {
      const existingCodes = [...new Set(coveringSpans.flatMap((s) => s.exemptionCodes))].sort(compareStrings);
      return {
        ok: true,
        data: {
          alreadyUpheld: true,
          existingCodes,
          requiresHumanApproval: false,
          deduplicated: false,
          message: `The exact text in ${paragraph.id} is already covered by an officer-upheld redaction (${existingCodes.join(', ')}). No new pending proposal was created.`
        }
      };
    }

    // Deduplication Guard: reuse an identical existing PENDING proposal on the same span & code.
    const existingForRecord = bundle.redactions.filter((r) => r.recordId === recordId);
    const duplicate = existingForRecord.find((r) =>
      isDuplicate(r, source, paragraph.id, verified.startOffset, verified.endOffset, exemptionCode)
    );
    if (duplicate !== undefined) {
      const existingConflicts = bundle.conflicts.filter(
        (c) => c.status === 'ACTIVE' && c.recordId === recordId && c.paragraphId === paragraph.id
      );
      return {
        ok: true,
        data: {
          proposal: duplicate,
          conflicts: existingConflicts,
          requiresHumanApproval: true,
          deduplicated: true,
          alreadyUpheld: false,
          message: `An identical PENDING proposal (${duplicate.id}) already exists for ${paragraph.id}. A human public records officer must review and approve it.`
        }
      };
    }

    if (!commit) {
      return { ok: true, data: { checkOnly: true, paragraphId: paragraph.id, exemptionCode } };
    }

    // Constitutional hardcoding: source is the caller's AI path and humanDecision is ALWAYS 'PENDING'.
    const proposal: RedactionItem = {
      id: buildProposalId(existingForRecord, {
        issueKey,
        recordId,
        paragraphId: paragraph.id,
        start: verified.startOffset,
        end: verified.endOffset,
        exemptionCode,
        source,
        nowIso
      }),
      issueKey,
      recordId,
      paragraphId: paragraph.id,
      exactQuote: verified.exactQuote,
      startOffset: verified.startOffset,
      endOffset: verified.endOffset,
      exemptionCode,
      rationale: trimmedRationale,
      source,
      humanDecision: 'PENDING',
      proposedBy,
      proposedAt: nowIso
    };

    const nextForRecord = [...existingForRecord, proposal];
    const allRedactions = [...bundle.redactions.filter((r) => r.recordId !== recordId), ...nextForRecord];
    const hashKey = await getOrCreateHashKey();
    const precedents = await listAllPrecedents();
    const { ledger, changed } = recomputeConflicts({
      issueKey,
      records: bundle.records,
      redactions: allRedactions,
      existing: bundle.conflicts,
      precedents,
      hashKey,
      nowIso
    });

    const changes: CaseChanges = {
      nextCase: bundle.case,
      redactions: new Map([[recordId, nextForRecord]]),
      ...(changed ? { conflicts: ledger } : {})
    };

    try {
      await commitChanges(loaded, changes);
    } catch (err) {
      if (err instanceof DomainError && err.code === 'KVS_REVISION_CONFLICT' && attempt < MAX_PROPOSAL_CONFLICT_RETRIES) {
        continue;
      }
      throw err;
    }

    const activeConflicts = ledger.filter(
      (c) => c.status === 'ACTIVE' && c.recordId === recordId && c.paragraphId === paragraph.id
    );

    return {
      ok: true,
      data: {
        proposal,
        conflicts: activeConflicts,
        requiresHumanApproval: true,
        deduplicated: false,
        alreadyUpheld: false,
        message: `Submitted PENDING ${exemptionCode} redaction proposal (${proposal.id}) in ${paragraph.id} for human officer review.`
      }
    };
  }

  throw new DomainError('KVS_REVISION_CONFLICT', 'Case changed concurrently while submitting redaction proposal.');
}
