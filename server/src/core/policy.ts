/**
 * Moteur de politiques : charge les règles (YAML puis versions en base) et calcule
 * les règles effectives pour un module et un skill donnés.
 */
import { readYaml } from './config.ts';
import { latestConfig, saveConfig, type ConfigVersion } from './configStore.ts';

export type Severity = 'blocking' | 'warning';

export interface RuleConfig {
  title: string;
  description?: string;
  enabled: boolean;
  severity: Severity;
  userMessage: string;
  [param: string]: unknown;
}

export interface PolicyDoc {
  csp: { directives: Record<string, string>; headerOnly?: Record<string, string> };
  rules: Record<string, RuleConfig>;
}

export interface ResolvedRule extends RuleConfig {
  id: string;
  /** Sévérité minimale imposée par le module ou le skill (si plus stricte que la politique). */
  enforcedBy?: string;
}

export type RuleSet = Map<string, ResolvedRule>;

export function defaultPolicy(): PolicyDoc {
  return readYaml<PolicyDoc>('policies.yaml');
}

export function currentPolicy(): ConfigVersion<PolicyDoc> {
  return latestConfig('policy', 'default', defaultPolicy);
}

export function savePolicy(doc: PolicyDoc, authorId: number, comment?: string): number {
  validatePolicy(doc);
  return saveConfig('policy', 'default', doc, authorId, comment);
}

export function validatePolicy(doc: PolicyDoc): void {
  if (!doc?.rules || typeof doc.rules !== 'object') throw new Error('Politique invalide : "rules" manquant');
  if (!doc.csp?.directives) throw new Error('Politique invalide : "csp.directives" manquant');
  for (const [id, r] of Object.entries(doc.rules)) {
    if (r.severity !== 'blocking' && r.severity !== 'warning') throw new Error(`Règle ${id} : sévérité invalide`);
    if (typeof r.enabled !== 'boolean') throw new Error(`Règle ${id} : "enabled" doit être vrai/faux`);
    for (const key of ['patterns', 'allow']) {
      const list = r[key];
      if (Array.isArray(list)) for (const p of list) compilePattern(String(p));
    }
  }
}

/**
 * Règles effectives : la politique, durcie par les exigences du module (contrôles obligatoires).
 * Une règle obligatoire désactivée dans la politique reste exécutée avec la sévérité du module.
 * La relecture LLM n'est jamais bloquante.
 */
export function resolveRules(policy: PolicyDoc, mandatory: Record<string, Severity> = {}, origin = 'module'): RuleSet {
  const set: RuleSet = new Map();
  for (const [id, cfg] of Object.entries(policy.rules)) {
    const rule: ResolvedRule = { ...cfg, id };
    const min = mandatory[id];
    if (min) {
      if (!rule.enabled) {
        rule.enabled = true;
        rule.severity = min;
        rule.enforcedBy = origin;
      } else if (min === 'blocking' && rule.severity === 'warning') {
        rule.severity = 'blocking';
        rule.enforcedBy = origin;
      }
    }
    if (id === 'review.llm') rule.severity = 'warning';
    set.set(id, rule);
  }
  return set;
}

/** Compile un motif de la politique ; accepte le préfixe "(?i)" pour l'insensibilité à la casse. */
export function compilePattern(p: string, extraFlags = ''): RegExp {
  let flags = extraFlags;
  let src = p;
  if (src.startsWith('(?i)')) {
    src = src.slice(4);
    if (!flags.includes('i')) flags += 'i';
  }
  return new RegExp(src, flags);
}

export function cspString(directives: Record<string, string>): string {
  return Object.entries(directives)
    .map(([k, v]) => `${k} ${v}`.trim())
    .join('; ');
}
