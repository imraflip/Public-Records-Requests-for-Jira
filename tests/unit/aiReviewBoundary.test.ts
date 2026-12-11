import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The in-app AI review may only propose. These static checks pin that no file under src/ai/
 * can reach a decision, a hold, an extension or release state, and that the worker's own
 * storage writes are limited to the job, the cache, the cap and (through the guard) the counter.
 */
const ROOT = resolve(__dirname, '../..');
const AI_DIR = join(ROOT, 'src', 'ai');

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

const AI_FILES = readdirSync(AI_DIR)
  .filter((n) => n.slice(-3) === '.ts')
  .map((n) => ({ name: n, text: stripComments(readFileSync(join(AI_DIR, n), 'utf8')) }));

/** Every `import { a, b } from 'x'` (type-only imports excluded) as [spec, names]. */
function valueImports(text: string): Array<{ spec: string; names: string[] }> {
  const out: Array<{ spec: string; names: string[] }> = [];
  for (const m of text.matchAll(/import\s+(type\s+)?\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g)) {
    if (m[1]) continue;
    const names = m[2]!
      .split(',')
      .map((n) => n.trim())
      .filter((n) => n.length > 0 && n.slice(0, 5) !== 'type ')
      .map((n) => n.split(/\s+as\s+/)[0]!.trim());
    out.push({ spec: m[3]!, names });
  }
  return out;
}

const FORBIDDEN_FUNCTIONS = [
  'decideRedaction',
  'createManualRedaction',
  'resolvePiiFinding',
  'pauseHold',
  'resumeHold',
  'grantExtension',
  'signNoResponsiveRecords',
  'transitionCaseStatus',
  'executeIssueTransition',
  'finalizeRelease',
  'syncCaseClosure',
  'commitChanges',
  'putCase',
  'putRedactions',
  'putFindings',
  'putConflicts',
  'putReceipt',
  'markCaseClosed',
  'deleteCaseCascade',
  'acknowledgeConflict'
];

describe('in-app AI review boundary', () => {
  it('scans the AI review sources', () => {
    expect(AI_FILES.map((f) => f.name).sort()).toEqual(['model.ts', 'reviewPrompt.ts', 'reviewQueue.ts', 'reviewWorker.ts']);
  });

  it('imports no function that decides, holds, extends, seals or writes case state directly', () => {
    for (const f of AI_FILES) {
      for (const imp of valueImports(f.text)) {
        for (const name of imp.names) expect(FORBIDDEN_FUNCTIONS, `${f.name} imports ${name}`).not.toContain(name);
      }
      expect(f.text, f.name).not.toMatch(/humanDecision\s*(?::|=(?!=))/);
      expect(f.text, f.name).not.toMatch(/['"](?:UPHELD|REJECTED)['"]/);
      expect(f.text, f.name).not.toMatch(/import\s*\(\s*['"]\.\.\/(?:services|storage|rovo)/);
    }
  });

  it('limits the worker to the guard, the job, the cache and case reads', () => {
    const worker = AI_FILES.find((f) => f.name === 'reviewWorker.ts')!;
    const imports = valueImports(worker.text);
    const fromStorage = imports.filter((i) => i.spec === '../storage/kvsRepository').flatMap((i) => i.names).sort();
    expect(fromStorage).toEqual(['getAiCache', 'getAiJob', 'loadCaseBundle', 'putAiCache', 'putAiJob']);
    const fromServices = imports.filter((i) => i.spec.slice(0, 12) === '../services/');
    expect(fromServices).toEqual([{ spec: '../services/proposeGuard', names: ['COUNTED_REFUSAL_CODES', 'proposeRedaction'] }]);
    expect(worker.text).not.toMatch(/from\s*['"]@forge\/(?:kvs|api)['"]/);
  });

  it('lets the model module write only the daily cap', () => {
    const model = AI_FILES.find((f) => f.name === 'model.ts')!;
    const fromStorage = valueImports(model.text)
      .filter((i) => i.spec === '../storage/kvsRepository')
      .flatMap((i) => i.names);
    expect(fromStorage).toEqual(['takeAiCapCall']);
    expect(model.text).not.toMatch(/\btemperature\b|\btop_p\b/);
  });

  it('keeps the prompt module pure (no storage, no model, no services)', () => {
    const prompt = AI_FILES.find((f) => f.name === 'reviewPrompt.ts')!;
    const specs = valueImports(prompt.text).map((i) => i.spec);
    expect(specs).toEqual(['../domain/exemptions']);
  });

  it('stores AI proposals only as PENDING through the guard', () => {
    const guard = stripComments(readFileSync(join(ROOT, 'src', 'services', 'proposeGuard.ts'), 'utf8'));
    const decisions = [...guard.matchAll(/humanDecision:\s*'([A-Z]+)'/g)].map((m) => m[1]);
    expect(decisions).toEqual(['PENDING']);
    expect(guard).not.toMatch(/humanDecision\s*=(?!=)/);
  });
});
