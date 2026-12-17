/**
 * Tests des contrôles de sécurité : le corpus malveillant doit être systématiquement bloqué,
 * les exemples de référence des skills doivent passer.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { currentPolicy } from '../src/core/policy.ts';
import { loadSkillFromDisk, withFiles } from '../src/core/skills.ts';
import { cspCheck } from '../src/checks/csp.ts';
import { resolveRules } from '../src/core/policy.ts';
import { htmlDoc, packageAndCheck, WEB_APP_MANDATORY } from './helpers.ts';

interface Case {
  name: string;
  expect: string;
  body?: string;
  script?: string;
}

const cases = parse(readFileSync(resolve(import.meta.dirname, 'fixtures', 'malicious.yaml'), 'utf8')) as Case[];

describe('corpus malveillant : chaque cas est bloqué', () => {
  it.each(cases.map((c) => [c.name, c] as const))('%s', async (_name, c) => {
    const { results } = await packageAndCheck(htmlDoc(c));
    const hit = results.find((r) => r.ruleId === c.expect);
    expect(hit, `règle ${c.expect} non évaluée`).toBeDefined();
    expect(hit!.verdict, `${c.name} : attendu un échec de ${c.expect}`).toBe('fail');
    expect(hit!.severity).toBe('blocking');
  });
});

describe('exemples de référence des skills', () => {
  it.each([
    ['html-app avec le volet « fichiers »', true, ['xlsx']],
    ['html-app', false, []],
  ] as const)('%s : aucun échec', async (_name, files, deps) => {
    const skill = withFiles(loadSkillFromDisk('html-app'), files);
    const { results } = await packageAndCheck(skill.examples[0].content, [...deps], { skill });
    const failed = results.filter((r) => r.verdict === 'fail');
    expect(failed, JSON.stringify(failed, null, 1)).toEqual([]);
  });
});

describe('politique de sécurité du contenu', () => {
  const policy = currentPolicy().content;
  const rules = resolveRules(policy, WEB_APP_MANDATORY);

  it('le packaging injecte une CSP à empreintes, sans unsafe-inline pour les scripts', async () => {
    const { html } = await packageAndCheck(htmlDoc({ script: 'document.title = "ok";' }));
    const csp = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)"/)?.[1] ?? '';
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toMatch(/script-src 'sha256-[A-Za-z0-9+/=]+'/);
    expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/);
  });

  it('un document sans CSP est refusé', () => {
    const r = cspCheck(htmlDoc({ script: 'document.title = "x";' }), policy, rules);
    expect(r[0].verdict).toBe('fail');
  });

  it('une CSP affaiblie est refusée', async () => {
    const { html } = await packageAndCheck(htmlDoc({ script: 'document.title = "x";' }));
    const weakened = html.replace("connect-src 'none'", 'connect-src *');
    expect(cspCheck(weakened, policy, rules)[0].verdict).toBe('fail');
  });

  it('un script ajouté après packaging invalide la CSP', async () => {
    const { html } = await packageAndCheck(htmlDoc({ script: 'document.title = "x";' }));
    const tampered = html.replace('</body>', '<script>document.title="pirate"</script></body>');
    expect(cspCheck(tampered, policy, rules)[0].verdict).toBe('fail');
  });
});

describe('règles paramétrables', () => {
  it('une règle désactivée par la politique reste appliquée si le module l\'impose', () => {
    const policy = structuredClone(currentPolicy().content);
    policy.rules['js.eval'].enabled = false;
    const rules = resolveRules(policy, { 'js.eval': 'blocking' });
    expect(rules.get('js.eval')).toMatchObject({ enabled: true, severity: 'blocking', enforcedBy: 'module' });
  });

  it('la relecture LLM ne peut jamais être bloquante', () => {
    const policy = structuredClone(currentPolicy().content);
    policy.rules['review.llm'].severity = 'blocking';
    expect(resolveRules(policy).get('review.llm')!.severity).toBe('warning');
  });

  it('le stockage navigateur peut être assoupli en avertissement', async () => {
    const policy = structuredClone(currentPolicy().content);
    policy.rules['js.storage'].severity = 'warning';
    const rules = resolveRules(policy, WEB_APP_MANDATORY);
    expect(rules.get('js.storage')!.severity).toBe('warning');
  });
});
