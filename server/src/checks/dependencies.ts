/** Contrôle des bibliothèques embarquées : liste blanche, version exacte, empreinte. */
import { sha256, type DependenciesDoc } from '../core/dependencies.ts';
import type { RuleSet } from '../core/policy.ts';
import type { HtmlFacts } from './static.ts';
import type { CheckResult, Finding } from './types.ts';

/** Bandeaux de licence typiques d'une bibliothèque recopiée dans le code produit (au lieu d'être embarquée). */
const LIBRARY_BANNERS = [/@license\b/i, /\/\*!\s*[\w.-]+\s+v?\d+\.\d+/i, /jQuery v\d/i, /lodash\.com/i, /\bUMD\b.*\bfactory\b/];

export function dependencyCheck(facts: HtmlFacts, deps: DependenciesDoc, rules: RuleSet, allowedNames?: string[]): CheckResult[] {
  const rule = rules.get('deps.whitelist');
  if (!rule?.enabled) return [];
  const findings: Finding[] = [];
  for (const s of facts.depScripts) {
    const [name, version] = s.attr.split(/@(?=[^@]*$)/);
    const where = s.line ? `ligne ${s.line}` : undefined;
    const entry = deps.dependencies.find((d) => d.name === name && d.version === version);
    if (!entry) {
      findings.push({ message: `Bibliothèque « ${s.attr} » absente de la liste blanche`, location: where });
      continue;
    }
    if (entry.status !== 'active') findings.push({ message: `Bibliothèque « ${s.attr} » révoquée`, location: where });
    if (allowedNames && !allowedNames.includes(name)) findings.push({ message: `Bibliothèque « ${name} » non autorisée pour ce type d'outil`, location: where });
    const actual = sha256(s.content);
    if (actual !== entry.sha256) findings.push({ message: `Empreinte de « ${s.attr} » invalide (contenu modifié)`, location: where });
  }
  for (const code of facts.ownScripts) {
    if (LIBRARY_BANNERS.some((re) => re.test(code.slice(0, 2000))))
      findings.push({ message: 'Une bibliothèque semble recopiée dans le code au lieu d\'être déclarée' });
  }
  return [
    {
      ruleId: 'deps.whitelist',
      title: rule.title,
      category: 'dependencies',
      severity: rule.severity,
      verdict: findings.length ? 'fail' : 'pass',
      findings,
      userMessage: findings.length ? rule.userMessage : undefined,
    },
  ];
}
