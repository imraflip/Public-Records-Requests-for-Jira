/**
 * Canonical JSON and the tamper-evident SHA-256 release receipt.
 * Hashing primitives come exclusively from ./normalizer.
 */
import type {
  CaseBundle,
  ClockSnapshot,
  ReceiptConflictAcknowledgment,
  ReceiptPayload,
  ReceiptRecordEntry,
  ReceiptUpheldRedactionEntry,
  ReleaseReceipt
} from './types';
import { DomainError } from './types';
import { assertHashKey, hmacSha256Hex, sha256Hex } from './normalizer';
import { computeRedactedOutputText } from './redactionEngine';

// ---------------------------------------------------------------------------
// Canonical JSON (prr-canonical-json-v1)
// ---------------------------------------------------------------------------

function unsupported(path: string, what: string): DomainError {
  return new DomainError('CANONICAL_JSON_UNSUPPORTED_VALUE', `Unsupported value at ${path}: ${what}`, { path, what });
}

function isPlainObject(v: object): boolean {
  const proto = Object.getPrototypeOf(v) as unknown;
  return proto === Object.prototype || proto === null;
}

/**
 * Recursively sorts object keys (default UTF-16 code-unit order), preserves
 * array order, omits undefined object properties, and emits compact JSON.
 */
export function canonicalizeJson(value: unknown): string {
  const ancestors = new Set<object>();

  const emit = (v: unknown, path: string): string => {
    if (v === null) return 'null';
    switch (typeof v) {
      case 'string':
      case 'boolean':
        return JSON.stringify(v);
      case 'number':
        if (!Number.isFinite(v)) throw unsupported(path, 'non-finite number');
        return JSON.stringify(v);
      case 'undefined':
        throw unsupported(path, 'undefined');
      case 'bigint':
        throw unsupported(path, 'bigint');
      case 'function':
        throw unsupported(path, 'function');
      case 'symbol':
        throw unsupported(path, 'symbol');
      default:
        break;
    }
    const obj = v as object;
    if (ancestors.has(obj)) throw unsupported(path, 'circular reference');
    ancestors.add(obj);
    try {
      if (Array.isArray(obj)) {
        const parts: string[] = [];
        for (let i = 0; i < obj.length; i += 1) {
          if (!(i in obj)) throw unsupported(`${path}[${i}]`, 'array hole');
          parts.push(emit(obj[i], `${path}[${i}]`));
        }
        return `[${parts.join(',')}]`;
      }
      if (!isPlainObject(obj)) throw unsupported(path, 'non-plain object');
      const record = obj as Record<string, unknown>;
      const parts: string[] = [];
      for (const key of Object.keys(record).sort()) {
        const child = record[key];
        if (child === undefined) continue;
        parts.push(`${JSON.stringify(key)}:${emit(child, `${path}.${key}`)}`);
      }
      return `{${parts.join(',')}}`;
    } finally {
      ancestors.delete(obj);
    }
  };

  return emit(value, '$');
}

// ---------------------------------------------------------------------------
// Receipt payload
// ---------------------------------------------------------------------------

export interface ReceiptMeta {
  finalizedAt: string;
  officerAccountId: string;
  statutoryClockSnapshot: ClockSnapshot;
}

function byString<T>(key: (t: T) => string): (a: T, b: T) => number {
  return (a, b) => {
    const ka = key(a);
    const kb = key(b);
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  };
}

export function buildReceiptPayload(bundle: CaseBundle, meta: ReceiptMeta, hashKey: string): ReceiptPayload {
  assertHashKey(hashKey);
  const recordIds = new Set(bundle.records.map((r) => r.recordId));
  const scopedRedactions = bundle.redactions.filter((r) => recordIds.has(r.recordId));

  const records: ReceiptRecordEntry[] = [...bundle.records].sort(byString((r) => r.recordId)).map((r) => ({
    recordId: r.recordId,
    title: r.title,
    sourceType: r.sourceType,
    // Recomputed from the stored paragraphs so any paragraph mutation (including
    // text inside redacted spans) changes the receipt.
    sourceHash: sha256Hex(r.paragraphs.map((p) => p.text).join('\n\n')),
    paragraphCount: r.paragraphs.length
  }));

  const upheldRedactions: ReceiptUpheldRedactionEntry[] = scopedRedactions
    .filter((r) => r.humanDecision === 'UPHELD')
    .sort(byString((r) => r.id))
    .map((r) => ({
      id: r.id,
      recordId: r.recordId,
      paragraphId: r.paragraphId,
      exemptionCode: r.exemptionCode,
      startOffset: r.startOffset,
      endOffset: r.endOffset,
      quoteHash: hmacSha256Hex(hashKey, r.exactQuote),
      rationale: r.rationale,
      decidedBy: r.decidedBy ?? null,
      decidedAt: r.decidedAt ?? null
    }));

  const conflictAcknowledgments: ReceiptConflictAcknowledgment[] = bundle.conflicts
    .filter((c) => c.acknowledged === true)
    .sort(byString((c) => c.id))
    .map((c) => ({
      conflictId: c.id,
      type: c.type,
      acknowledgedBy: c.acknowledgedBy ?? null,
      acknowledgedAt: c.acknowledgedAt ?? null,
      acknowledgmentNote: c.acknowledgmentNote ?? null
    }));

  return {
    schemaVersion: 1,
    hashAlgorithm: 'SHA-256',
    quoteDigestAlgorithm: 'HMAC-SHA-256',
    canonicalization: 'prr-canonical-json-v1',
    issueKey: bundle.case.issueKey,
    requestTitle: bundle.case.requestTitle,
    receivedOn: bundle.case.receivedOn,
    finalizedAt: meta.finalizedAt,
    officerAccountId: meta.officerAccountId,
    statutoryClockSnapshot: { ...meta.statutoryClockSnapshot },
    records,
    upheldRedactions,
    rejectedRedactionsCount: scopedRedactions.filter((r) => r.humanDecision === 'REJECTED').length,
    conflictAcknowledgments,
    redactedOutputHash: sha256Hex(computeRedactedOutputText(bundle.records, scopedRedactions))
  };
}

export function hashPayload(payload: ReceiptPayload): { canonicalJson: string; sha256: string } {
  const canonicalJson = canonicalizeJson(payload);
  return { canonicalJson, sha256: sha256Hex(canonicalJson) };
}

export function sealReceipt(bundle: CaseBundle, meta: ReceiptMeta, sealedAt: string, hashKey: string): ReleaseReceipt {
  const payload = buildReceiptPayload(bundle, meta, hashKey);
  const { canonicalJson, sha256 } = hashPayload(payload);
  return { issueKey: bundle.case.issueKey, sha256, canonicalJson, payload, sealedAt };
}

export interface ReceiptVerification {
  valid: boolean;
  storedPayloadIntact: boolean;
  stateMatchesReceipt: boolean;
  expectedSha256: string | null;
  actualSha256: string | null;
}

/**
 * storedPayloadIntact: the stored payload (and stored canonical JSON) still hash to the stored digest.
 * stateMatchesReceipt: rebuilding the payload from the current bundle with the
 * stored finalization metadata yields the stored digest.
 */
export function verifyReceipt(bundle: CaseBundle, hashKey: string): ReceiptVerification {
  assertHashKey(hashKey);
  const receipt = bundle.receipt;
  if (receipt === null) {
    return { valid: false, storedPayloadIntact: false, stateMatchesReceipt: false, expectedSha256: null, actualSha256: null };
  }

  let storedPayloadIntact = false;
  try {
    const stored = hashPayload(receipt.payload);
    storedPayloadIntact = stored.sha256 === receipt.sha256 && stored.canonicalJson === receipt.canonicalJson;
  } catch (err) {
    if (!(err instanceof DomainError)) throw err;
  }

  let actualSha256: string | null = null;
  try {
    const rebuilt = buildReceiptPayload(
      bundle,
      {
        finalizedAt: receipt.payload.finalizedAt,
        officerAccountId: receipt.payload.officerAccountId,
        statutoryClockSnapshot: receipt.payload.statutoryClockSnapshot
      },
      hashKey
    );
    actualSha256 = hashPayload(rebuilt).sha256;
  } catch (err) {
    if (!(err instanceof DomainError) || err.code === 'INVALID_HASH_KEY') throw err;
  }
  const stateMatchesReceipt = actualSha256 !== null && actualSha256 === receipt.sha256;

  return {
    valid: storedPayloadIntact && stateMatchesReceipt,
    storedPayloadIntact,
    stateMatchesReceipt,
    expectedSha256: receipt.sha256,
    actualSha256
  };
}
