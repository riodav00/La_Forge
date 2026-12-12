/** Contrôles complémentaires déclarés par un skill (déclaratifs, éditables par l'administrateur). */
import type { Skill, SkillCheck } from '../core/skills.ts';
import type { HtmlFacts } from './static.ts';
import type { CheckResult } from './types.ts';

function matchesSelector(el: { tag: string; attrs: Record<string, string> }, selector: string): boolean {
  const m = selector.trim().match(/^([a-z0-9-]+|\*)?((?:\[[^\]]+\])*)$/i);
  if (!m) return false;
  if (m[1] && m[1] !== '*' && el.tag !== m[1].toLowerCase()) return false;
  for (const cond of m[2].match(/\[[^\]]+\]/g) ?? []) {
    const [k, v] = cond.slice(1, -1).split('=');
    const key = k.trim().toLowerCase();
    if (!(key in el.attrs)) return false;
    if (v !== undefined && el.attrs[key].toLowerCase() !== v.replace(/["']/g, '').trim().toLowerCase()) return false;
  }
  return true;
}

function evaluate(check: SkillCheck, facts: HtmlFacts): string | null {
  const targets = Array.isArray(check.target) ? check.target : [check.target];
  switch (check.type) {
    case 'requireDependency':
      return targets.every((t) => facts.depScripts.some((d) => d.attr.startsWith(`${t}@`))) ? null : `Bibliothèque requise absente : ${targets.join(', ')}`;
    case 'requireGlobal':
      return targets.some((t) => facts.assignedPaths.has(t)) ? null : `Point d'entrée absent : ${targets.join(' ou ')}`;
    case 'requireCall':
      return targets.some((t) => facts.memberPaths.has(t)) ? null : `Fonction attendue non utilisée : ${targets.join(' ou ')}`;
    case 'requireElement':
      return targets.some((t) => facts.elements.some((e) => matchesSelector(e, t))) ? null : `Élément attendu absent : ${targets.join(' ou ')}`;
    case 'forbidIdentifier': {
      const hit = targets.filter((t) => facts.identifiers.has(t) || [...facts.memberPaths].some((p) => p.endsWith(`.${t}`)));
      return hit.length ? `Usage interdit par le skill : ${hit.join(', ')}` : null;
    }
  }
}

export function skillChecks(skill: Skill | undefined, facts: HtmlFacts): CheckResult[] {
  if (!skill) return [];
  return skill.checks.map((check) => {
    const problem = evaluate(check, facts);
    return {
      ruleId: `skill.${skill.id}.${check.id}`,
      title: check.title,
      category: 'skill',
      severity: check.severity,
      verdict: problem ? 'fail' : 'pass',
      findings: problem ? [{ message: problem }] : [],
      userMessage: problem ? (check.userMessage ?? "L'outil ne respectait pas toutes les consignes. Nous allons corriger.") : undefined,
    } satisfies CheckResult;
  });
}
