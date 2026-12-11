/**
 * The only place that talks to Forge LLMs. It picks a model, takes one call from the daily
 * cap before every chat, and maps SDK failures to job failure codes. It never logs prompt or
 * record text, only error names and codes.
 */
import type { AiReviewFailureCode } from '../domain/types';
import { takeAiCapCall } from '../storage/kvsRepository';
import { MAX_COMPLETION_TOKENS, type ChatMessage, contentText } from './reviewPrompt';

/** The LLM SDK builds its client on import, which needs the Forge runtime, so it is loaded on first use. */
async function llmSdk(): Promise<typeof import('@forge/llm')> {
  return import('@forge/llm');
}

/** Model calls per site per UTC day: a stopper for runaway loops or abuse, not a budget. */
export const AI_DAILY_CALL_CAP = 200;

export class AiReviewFailure extends Error {
  readonly code: AiReviewFailureCode;
  constructor(code: AiReviewFailureCode, message: string) {
    super(message);
    this.name = 'AiReviewFailure';
    this.code = code;
  }
}

interface ListedModel {
  model: string;
  status: string;
  class: string;
}

/** Class values from the models API, in order of preference: mid tier, then small tier. */
const MODEL_CLASS_PREFERENCE: readonly string[] = Object.freeze(['sonnet', 'haiku']);

/** Numeric version parts of a model id, ignoring a trailing date stamp (8 digits). */
function versionOf(id: string): number[] {
  return id
    .split(/[^0-9]+/)
    .filter((part) => part.length > 0 && part.length < 8)
    .map(Number);
}

function compareVersions(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * The newest active model of the list's mid tier class, else of its small tier class (the
 * class values the models API returns). Newest is the highest version in the id; for equal
 * versions the later entry in the list wins (the order the API returns).
 */
export function pickModel(models: readonly ListedModel[]): string | null {
  for (const cls of MODEL_CLASS_PREFERENCE) {
    let best: { id: string; version: number[] } | null = null;
    for (const m of models) {
      if (m === null || typeof m !== 'object' || m.status !== 'active' || m.class !== cls || typeof m.model !== 'string') continue;
      const version = versionOf(m.model);
      if (best === null || compareVersions(version, best.version) >= 0) best = { id: m.model, version };
    }
    if (best !== null) return best.id;
  }
  return null;
}

/** Lists models and picks one; any failure means AI review is not available on this site. */
export async function chooseModel(): Promise<string> {
  let models: ListedModel[];
  try {
    const res = await (await llmSdk()).list();
    models = Array.isArray(res?.models) ? (res.models as ListedModel[]) : [];
  } catch (err) {
    console.error('PRR AI model list failed', err instanceof Error ? err.name : typeof err);
    throw new AiReviewFailure('MODEL_UNAVAILABLE', 'No model could be listed.');
  }
  const picked = pickModel(models);
  if (picked === null) throw new AiReviewFailure('MODEL_UNAVAILABLE', 'No active model is available.');
  return picked;
}

const BLOCKED_HINT = /moderat|blocked|acceptable use|content[_ -]?filter|policy|safety/i;

/** Moderation blocks become MODEL_BLOCKED; every other SDK or service failure MODEL_UNAVAILABLE. */
export function classifyModelError(err: unknown): AiReviewFailureCode {
  if (err instanceof AiReviewFailure) return err.code;
  const e = err as { code?: unknown; message?: unknown; status?: unknown } | null;
  const code = typeof e?.code === 'string' ? e.code : '';
  const message = typeof e?.message === 'string' ? e.message : '';
  if (BLOCKED_HINT.test(code) || BLOCKED_HINT.test(message)) return 'MODEL_BLOCKED';
  return 'MODEL_UNAVAILABLE';
}

export function utcDay(nowIso: string): string {
  return nowIso.slice(0, 10);
}

export interface ModelReply {
  text: string;
  finishReason: string;
}

/**
 * One chat call: takes a call from today's cap first (AI_DAILY_CAP_REACHED when none is left),
 * sends neither temperature nor top_p, and returns the assistant text.
 */
export async function callModel(modelId: string, messages: readonly ChatMessage[], nowIso: string): Promise<ModelReply> {
  if (!(await takeAiCapCall(utcDay(nowIso), AI_DAILY_CALL_CAP))) {
    throw new AiReviewFailure('AI_DAILY_CAP_REACHED', 'The daily AI review limit for this site is reached.');
  }
  // One line per call (model id only, never prompt or record text): the evidence trail for usage and the cache.
  console.info('PRR AI model call', modelId);
  let res: Awaited<ReturnType<(typeof import('@forge/llm'))['chat']>>;
  try {
    res = await (await llmSdk()).chat({ model: modelId, messages: [...messages], max_completion_tokens: MAX_COMPLETION_TOKENS });
  } catch (err) {
    const code = classifyModelError(err);
    const e = err as { name?: unknown; code?: unknown; status?: unknown } | null;
    console.error('PRR AI model call failed', typeof e?.name === 'string' ? e.name : typeof err, typeof e?.code === 'string' ? e.code : '', typeof e?.status === 'number' ? e.status : '');
    throw new AiReviewFailure(code, 'The model call failed.');
  }
  const choice = Array.isArray(res?.choices) ? res.choices[0] : undefined;
  const finishReason = typeof choice?.finish_reason === 'string' ? choice.finish_reason : '';
  if (BLOCKED_HINT.test(finishReason)) {
    throw new AiReviewFailure('MODEL_BLOCKED', 'The model response was blocked.');
  }
  const content = (choice?.message as { content?: unknown } | undefined)?.content;
  return { text: contentText(content), finishReason };
}
