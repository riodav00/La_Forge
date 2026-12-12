import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { currentDependencies, findDependency } from '../src/core/dependencies.ts';
import { ROOT } from '../src/core/paths.ts';
import { currentPolicy, resolveRules } from '../src/core/policy.ts';
import { packageHtml } from '../src/packaging/html.ts';
import { runHtmlChecks } from '../src/checks/index.ts';
import type { Skill } from '../src/core/skills.ts';
import type { SampleFile } from '../src/modules/types.ts';

export const WEB_APP_MANDATORY = {
  'js.eval': 'blocking',
  'js.network': 'blocking',
  'deps.whitelist': 'blocking',
  'csp.injected': 'blocking',
} as const;

export function htmlDoc(opts: { body?: string; script?: string }): string {
  return `<!doctype html><html lang="fr"><head><title>Test</title></head><body><h1>Test</h1>${opts.body ?? ''}${
    opts.script !== undefined ? `<script>\n${opts.script}\n</script>` : ''
  }</body></html>`;
}

/** Packaging + contrôles (comme le pipeline), sans test d'exécution par défaut. */
export async function packageAndCheck(source: string, deps: string[] = [], opts: { runtime?: boolean; skill?: Skill; samples?: SampleFile[] } = {}) {
  const policy = currentPolicy().content;
  const doc = currentDependencies().content;
  const entries = deps.map((d) => findDependency(doc, d)!);
  const html = packageHtml(source, entries, policy, 'test');
  const rules = resolveRules(policy, WEB_APP_MANDATORY);
  const outcome = await runHtmlChecks(html, { rules, policy, dependencies: doc, skill: opts.skill, runtime: Boolean(opts.runtime), samples: opts.samples });
  return { html, ...outcome };
}

export function sample(name: string): SampleFile {
  return { name, data: readFileSync(resolve(ROOT, 'samples', name)) };
}
