/**
 * Choix du modèle par la Forge, selon l'usage (ADR : le modèle n'est plus choisi par l'utilisateur).
 *
 * - Chaque appel à l'IA appartient à un usage (tri, analyse, fabrication, relecture, agents) ; l'administration fixe pour
 *   chacun des modèles cochés, dans un ordre de préférence (Administration › Service IA).
 * - Les modèles sont ceux de la clé de la Forge (clé de la plateforme). Pour chacun, l'administration coche les usages
 *   qu'elle lui confie et ses capacités (documents, interpréteur, recherche web), proposées d'après le proxy (/model/info) ;
 *   l'interpréteur n'y est pas publié : il se coche, et la Forge le retire d'un modèle qui le refuse.
 * - Un modèle du catalogue qui disparaît de la clé de la Forge est signalé « indisponible » et n'est plus choisi.
 * - Chaque clé virtuelle doit ouvrir les modèles choisis : la Forge lit les modèles d'une clé sur le proxy (/v1/models,
 *   mis en cache), choisit le principal s'il est ouvert, sinon le repli, sinon refuse avec un message clair.
 * - Option d'essai (désactivée par défaut) : l'utilisateur garde le choix de son modèle dans ses préférences.
 */
import { z } from 'zod';
import { all, one, run } from '../core/db.ts';
import type { LlmPurpose } from './types.ts';
import { LlmConfigError } from './types.ts';

export type ModelUse = 'light' | 'analysis' | 'build' | 'review' | 'agents' | 'agents_code';

export const USE_LABEL: Record<ModelUse, string> = {
  light: 'Tâches légères',
  analysis: 'Analyse des demandes',
  build: 'Fabrication (code des outils, plans de workflow)',
  review: 'Relecture et contrôles',
  agents: 'Agents IA',
  agents_code: 'Agents qui produisent des fichiers (interpréteur de code)',
};

/** Libellé d'un usage en minuscules, dans une phrase (« IA » garde sa casse). */
function lowerLabel(u: ModelUse): string {
  return USE_LABEL[u].split(' (')[0].replace(/^./, (c) => c.toLowerCase());
}

export const USE_HINT: Record<ModelUse, string> = {
  light: "Réponses aux questions sur une application, documentation et fiche des applications à leur publication et des agents à chaque version. Rien n'y est fabriqué ni décidé d'important.",
  analysis: 'Assistant de conception (cahier du besoin, scénarios), analyse d’une demande d’outil ou de workflow, questions, scénario, conception d’un agent. Décide de ce qui est faisable : un modèle trop léger refuse à tort.',
  build: 'Génération et réparation du code des outils, construction des plans de workflow, connecteurs.',
  review: 'Relecture du code produit, juge des cas de test des agents. De préférence un autre modèle que celui de la fabrication.',
  agents: 'Conversations avec les agents et cartes « agent » des workflows, sans interpréteur de code.',
  agents_code: 'Agents qui calculent ou produisent des fichiers (Excel, graphiques) : le modèle doit proposer l’interpréteur de code.',
};

/** Usage de chaque appel au modèle (journal des appels : purpose). */
export const PURPOSE_USE: Record<LlmPurpose, ModelUse> = {
  triage: 'analysis',
  doc: 'light',
  spec: 'light',
  agent_doc: 'light',
  agent_spec: 'light',
  answer: 'light',
  analyze: 'analysis',
  workflow: 'analysis',
  agent_design: 'analysis',
  architect: 'analysis',
  import_eval: 'analysis',
  import_retro: 'analysis',
  generate: 'build',
  repair: 'build',
  repair_fragment: 'build',
  workflow_build: 'build',
  connector: 'build',
  review: 'review',
  agent_check: 'review',
};

/** Ce qu'un modèle sait faire, pour les agents (en plus des usages). */
export type ModelCapability = 'documents' | 'code' | 'web';
export const CAPABILITY_LABEL: Record<ModelCapability, string> = {
  documents: 'Lit les PDF et images',
  code: 'Interpréteur de code',
  web: 'Recherche sur Internet',
};

/**
 * Un modèle du catalogue de la Forge : les usages qu'on lui confie et ses capacités, cochés par l'administration.
 * « rank » ordonne les modèles d'un même usage (le plus petit d'abord). « refused » : capacités que le modèle a refusées à
 * l'appel (constaté par la Forge). « available » : présent sur la clé de la Forge au dernier relevé.
 */
const CatalogEntry = z
  .object({
    model: z.string().trim().min(1).max(120),
    uses: z.array(z.enum(['light', 'analysis', 'build', 'review', 'agents'])).max(5).default([]),
    capabilities: z.array(z.enum(['documents', 'code', 'web'])).max(3).default([]),
    rank: z.number().int().min(1).max(99).default(50),
    refused: z.array(z.enum(['documents', 'code', 'web'])).max(3).default([]),
  })
  .strict();
export type CatalogEntry = z.infer<typeof CatalogEntry>;

export const RoutingSchema = z
  .object({
    models: z.array(CatalogEntry).max(60).default([]),
    /** Essais : l'utilisateur peut imposer son modèle (préférences) à la place du choix de la Forge. */
    userChoice: z.boolean().default(false),
  })
  .strict();
export type Routing = z.infer<typeof RoutingSchema>;

/**
 * Ce qui ne va pas dans le catalogue : usages sans modèle disponible, modèles du catalogue disparus de la clé de la
 * Forge (avec les usages qu'ils servaient). Affiché dans l'administration et contrôlé au démarrage.
 */
export function routingProblems(defaultModel: string | null): string[] {
  const out: string[] = [];
  const r = getRouting();
  for (const m of unavailableModels()) {
    const e = r.models.find((x) => x.model === m)!;
    const used = e.uses.map((u) => lowerLabel(u));
    out.push(`Le modèle « ${m} » n'est plus sur la clé de la Forge${used.length ? ` : il servait à ${used.join(', ')}` : ''}. Retirez-le, ou rouvrez-le dans LiteLLM.`);
  }
  for (const use of Object.keys(USE_LABEL) as ModelUse[]) {
    if (!candidates(use, defaultModel).length)
      out.push(
        use === 'agents_code'
          ? `Aucun modèle disponible pour les agents qui produisent des fichiers : cochez « Agents » et « Interpréteur de code » sur un modèle.`
          : `Aucun modèle disponible pour « ${USE_LABEL[use]} » : cochez cet usage sur un modèle.`,
      );
  }
  return out;
}

/** Usages qui se cochent sur un modèle (les agents à interpréteur se déduisent : agents + interpréteur). */
export const CHECKED_USES = ['light', 'analysis', 'build', 'review', 'agents'] as const;

/**
 * Sans réglage enregistré : tant que l'administration n'a pas rempli le tableau, chaque usage passe par le modèle de
 * dernier recours (comportement d'avant) — rien n'est supposé sur les noms des modèles.
 */
export function getRouting(): Routing {
  const row = one<{ value: string }>("SELECT value FROM app_settings WHERE key = 'llm_routing'");
  if (!row) return RoutingSchema.parse({});
  try {
    return RoutingSchema.parse(JSON.parse(row.value));
  } catch {
    return RoutingSchema.parse({});
  }
}

/** Réglages enregistrés par l'administration. */
export function routingSaved(): boolean {
  return Boolean(one("SELECT 1 FROM app_settings WHERE key = 'llm_routing'"));
}

export function saveRouting(raw: unknown): Routing {
  const r = RoutingSchema.parse(raw);
  const seen = new Set<string>();
  r.models = r.models.filter((m) => !seen.has(m.model) && seen.add(m.model));
  run("INSERT INTO app_settings (key, value) VALUES ('llm_routing', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')", [
    JSON.stringify(r),
  ]);
  return r;
}

// ------------------------------------------------------------------ Modèles de la clé de la Forge

/** Modèles de la clé de la Forge au dernier relevé (null : jamais relevés, proxy muet) ; gardés en base. */
export function forgeModels(): { models: string[]; at: string } | null {
  const row = one<{ value: string; updated_at: string }>("SELECT value, updated_at FROM app_settings WHERE key = 'llm_forge_models'");
  if (!row) return null;
  try {
    return { models: JSON.parse(row.value) as string[], at: row.updated_at };
  } catch {
    return null;
  }
}

export function saveForgeModels(models: string[]): void {
  run("INSERT INTO app_settings (key, value) VALUES ('llm_forge_models', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')", [
    JSON.stringify([...new Set(models)].sort()),
  ]);
}

/** Le modèle est-il encore sur la clé de la Forge ? (sans relevé : oui, on ne sait pas). */
export function forgeHas(model: string): boolean {
  const f = forgeModels();
  return !f || f.models.includes(model);
}

/** Modèles du catalogue qui ont disparu de la clé de la Forge : signalés, jamais choisis. */
export function unavailableModels(): string[] {
  const f = forgeModels();
  if (!f) return [];
  return getRouting().models.filter((m) => !f.models.includes(m.model)).map((m) => m.model);
}

const usable = (e: CatalogEntry) => forgeHas(e.model);
const byRank = (a: CatalogEntry, b: CatalogEntry) => a.rank - b.rank || a.model.localeCompare(b.model);

/** Le modèle a-t-il la capacité (cochée et jamais refusée) ? Modèle absent du catalogue : non. */
export function hasCapability(model: string, cap: ModelCapability): boolean {
  const e = getRouting().models.find((m) => m.model === model);
  return Boolean(e && e.capabilities.includes(cap) && !e.refused.includes(cap));
}
export const hasCodeInterpreter = (model: string) => hasCapability(model, 'code');

/**
 * Modèles d'un usage, dans l'ordre d'essai : ceux du catalogue cochés pour l'usage, disponibles sur la clé de la Forge,
 * par rang ; « agents_code » = modèles des agents qui ont l'interpréteur. Le modèle par défaut du proxy en dernier recours
 * (sauf pour l'interpréteur, qu'il faut avoir coché).
 */
export function candidates(use: ModelUse, defaultModel: string | null): string[] {
  const models = getRouting().models.filter(usable).sort(byRank);
  const list =
    use === 'agents_code'
      ? models.filter((m) => m.uses.includes('agents') && m.capabilities.includes('code') && !m.refused.includes('code')).map((m) => m.model)
      : models.filter((m) => m.uses.includes(use)).map((m) => m.model);
  // Dernier recours : le modèle par défaut du proxy ; pour l'interpréteur, seulement tant que le catalogue est vide
  // (comportement d'avant), puisqu'il faut sinon l'avoir coché.
  if (defaultModel && forgeHas(defaultModel) && (use !== 'agents_code' || !getRouting().models.length)) list.push(defaultModel);
  return [...new Set(list)];
}

/** Capacité refusée à l'appel : retirée du modèle (l'administration le voit, et peut la recocher). */
export function dropCapability(model: string, cap: ModelCapability): void {
  const r = getRouting();
  const e = r.models.find((m) => m.model === model);
  if (!e || e.refused.includes(cap)) return;
  saveRouting({ ...r, models: r.models.map((m) => (m.model === model ? { ...m, refused: [...m.refused, cap] } : m)) });
}
export const dropCodeInterpreter = (model: string) => dropCapability(model, 'code');

/** Modèle que la Forge donnerait à un agent (sans regarder la clé de l'utilisateur) : score de confiance, affichage. */
export function agentModel(spec: { model?: string; native: { codeInterpreter: boolean } }, defaultModel: string | null): string | null {
  if (spec.model) return spec.model;
  return candidates(spec.native.codeInterpreter ? 'agents_code' : 'agents', defaultModel)[0] ?? null;
}

/**
 * Proposition pour un modèle qui arrive au catalogue, d'après ce que le proxy publie (/model/info) : documents si le
 * modèle lit images ou PDF, recherche web si annoncée. L'interpréteur n'est pas publié : à cocher. Usages : aucun (à cocher).
 */
export function proposedEntry(model: string, info: { vision?: boolean; pdf?: boolean; web?: boolean } | undefined): CatalogEntry {
  return CatalogEntry.parse({
    model,
    capabilities: [...(info?.vision || info?.pdf ? ['documents'] : []), ...(info?.web ? ['web'] : [])],
  });
}

// ------------------------------------------------------------------ Modèles ouverts à chaque clé (cache)

const keyModels = new Map<string, { at: number; models: string[] }>();
const KEY_TTL_MS = 10 * 60_000;

/** Mémorise les modèles d'une clé (lus sur le proxy par l'appelant). */
export function rememberKeyModels(key: string, models: string[]): void {
  keyModels.set(key, { at: Date.now(), models });
}

/** Modèles connus d'une clé (null : pas encore lus, ou trop anciens). */
export function knownKeyModels(key: string): string[] | null {
  const hit = keyModels.get(key);
  return hit && Date.now() - hit.at < KEY_TTL_MS ? hit.models : null;
}

export function clearKeyModels(): void {
  keyModels.clear();
}

/**
 * Premier modèle de la liste ouvert à la clé. Modèles de la clé inconnus (proxy pas encore interrogé) : le premier de la
 * liste, le proxy dira s'il refuse.
 */
export function pickModel(use: ModelUse, list: string[], open: string[] | null): string {
  if (!list.length) throw new LlmConfigError(`Aucun modèle n'est choisi pour l'usage « ${USE_LABEL[use]} » : à régler dans Administration › Service IA.`);
  if (!open) return list[0];
  const ok = list.find((m) => open.includes(m));
  if (ok) return ok;
  throw new LlmConfigError(
    `Votre clé d'accès à l'IA n'ouvre pas ${list.length > 1 ? 'les modèles' : 'le modèle'} ${list.map((m) => `« ${m} »`).join(' ni ')}, ${
      list.length > 1 ? 'nécessaires' : 'nécessaire'
    } pour : ${lowerLabel(use)}. Contactez un administrateur.`,
  );
}

// ------------------------------------------------------------------ Contrôle des clés (administration)

export interface KeyCheck {
  userId: number;
  user: string;
  keyHint: string | null;
  /** Lecture des modèles de la clé impossible (clé refusée, proxy injoignable). */
  error: string | null;
  /** Par usage : modèle retenu, ou null si aucun n'est ouvert à la clé. */
  uses: Record<ModelUse, { model: string | null; fallback: boolean }>;
  missing: string[];
}

/** Utilisateurs actifs avec une clé : à contrôler. */
export function keyHolders(): { id: number; name: string; hint: string | null }[] {
  return all<{ id: number; name: string; hint: string | null }>(
    'SELECT u.id, u.display_name AS name, l.key_hint AS hint FROM user_llm l JOIN users u ON u.id = l.user_id WHERE u.active = 1 AND l.api_key IS NOT NULL ORDER BY u.display_name',
  );
}

/** Ce que donne la clé pour chaque usage (modèles de la clé déjà lus). */
export function checkKey(open: string[], defaultModel: string | null): { uses: KeyCheck['uses']; missing: string[] } {
  const uses = {} as KeyCheck['uses'];
  const missing = new Set<string>();
  for (const use of Object.keys(USE_LABEL) as ModelUse[]) {
    const list = candidates(use, defaultModel);
    const model = list.find((m) => open.includes(m)) ?? null;
    uses[use] = { model, fallback: Boolean(model && model !== list[0]) };
    for (const m of list) if (!open.includes(m)) missing.add(m);
  }
  return { uses, missing: [...missing].sort() };
}
