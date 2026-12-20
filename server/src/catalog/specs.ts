/**
 * Fiche technico-fonctionnelle d'une version publiée, rédigée par l'IA après chaque publication (prompt « app.fiche »).
 * Elle décrit le besoin, les utilisateurs, les entrées et sorties, les fonctions et leurs règles exactes, les données,
 * les limites et les mots du métier : c'est elle que la recherche des outils similaires lit (catalog/similar.ts).
 *
 * Rédigée à partir du code, de la demande validée, des accès déclarés, de la documentation et, pour un outil importé,
 * de l'analyse fonctionnelle validée. Jamais à partir des fichiers d'exemple ni de données réelles.
 * La rédaction ne bloque pas la publication : elle tourne en arrière-plan ; un échec est noté et se relance.
 * Coût : Tokens du concepteur (sa clé), comptés dans la fabrication de l'outil ; vecteur : clé de la plateforme.
 */
import { z } from 'zod';
import { audit } from '../core/audit.ts';
import type { User } from '../core/auth.ts';
import { extractCapabilities } from '../core/capabilities.ts';
import { all, json, one, run } from '../core/db.ts';
import { renderPrompt } from '../core/promptTemplates.ts';
import { callLlm, providerForUser } from '../llm/gateway.ts';
import { embed, embeddingModel, toBlob } from '../llm/embeddings.ts';
import type { LlmRequest } from '../llm/types.ts';
import { findCard } from '../modules/registry.ts';
import { describeForDoc } from '../pipeline/documentation.ts';
import { FeatureSchema, zList, zRequired, zText, type AnalysisState } from '../pipeline/importAssess.ts';
import { getTool } from './access.ts';

const CODE_MAX = 120_000;

export const SpecSchema = z.object({
  summary: zRequired(2000),
  users: zText(1000),
  inputs: zList(500, 20),
  outputs: zList(500, 20),
  features: z
    .array(FeatureSchema.omit({ id: true, essential: true }))
    .min(1)
    .transform((a) => a.slice(0, 10)),
  dataHandled: zList(500, 15),
  limits: zList(500, 15),
  keywords: zList(80, 15),
});
export type ToolSpec = z.infer<typeof SpecSchema>;

export interface SpecContext {
  name: string;
  cardTitle: string;
  version: number;
  description?: string;
  summary?: string;
  steps?: string[];
  request?: string;
  access: string[];
  analysis?: unknown;
  doc?: string;
  code?: string;
}

export function buildSpecRequest(c: SpecContext): LlmRequest {
  const code = c.code && c.code.length > CODE_MAX ? `${c.code.slice(0, CODE_MAX)}\n… (code tronqué)` : c.code;
  const strip = (s: string | undefined, tag: string) => (s ?? '').replaceAll(`</${tag}>`, '').trim();
  const user = renderPrompt('app.fiche', 'user', {
    nom: c.name,
    type: c.cardTitle,
    version: c.version,
    description: c.description?.trim() ?? '',
    resume: c.summary?.trim() ?? '',
    etapes: (c.steps ?? []).map((s) => `- ${s}`).join('\n'),
    demande: strip(c.request?.slice(0, 8000), 'demande'),
    acces: c.access.map((a) => `- ${a}`).join('\n'),
    analyse: c.analysis ? strip(JSON.stringify(c.analysis, null, 1), 'analyse') : '',
    documentation: strip(c.doc, 'documentation'),
    code: strip(code, 'code_outil'),
  });
  return { purpose: 'spec', system: renderPrompt('app.fiche', 'system'), messages: [{ role: 'user', content: user }], json: true, temperature: 0.1 };
}

/** Contexte d'une version publiée. */
function specContext(toolId: string, version: number): { ctx: SpecContext; sessionId: string | null } | null {
  const tool = getTool(toolId);
  const row = one<{ content: string; source: string | null; prompt: string; doc: string | null; session_id: string | null }>(
    'SELECT content, source, prompt, doc, session_id FROM tool_versions WHERE tool_id = ? AND version = ?',
    [toolId, version],
  );
  if (!tool || !row) return null;
  const prompt = json.parse<{ description?: string; plan?: { summary?: string; steps?: string[] } | null }>(row.prompt, {});
  const session = row.session_id ? one<{ import_analysis: string | null }>('SELECT import_analysis FROM gen_sessions WHERE id = ?', [row.session_id]) : undefined;
  const analysis = json.parse<AnalysisState | null>(session?.import_analysis ?? null, null);
  let cardTitle = tool.card_id;
  try {
    cardTitle = findCard(tool.card_id).card.title;
  } catch {
    /* carte retirée : on garde son identifiant */
  }
  return {
    sessionId: row.session_id,
    ctx: {
      name: tool.name,
      cardTitle,
      version,
      description: tool.description || undefined,
      summary: prompt.plan?.summary,
      steps: prompt.plan?.steps,
      request: prompt.description,
      access: describeForDoc(extractCapabilities(row.content).capabilities),
      analysis: analysis?.validated ? analysis.analysis : undefined,
      doc: row.doc ?? undefined,
      code: row.source ?? row.content,
    },
  };
}

/** Texte indexé : ce que la recherche par mots et le vecteur lisent. */
export function specSearchText(name: string, description: string, spec: ToolSpec | null, fallback = ''): string {
  if (!spec) return [name, description, fallback].filter(Boolean).join('\n');
  return [
    name,
    description,
    spec.summary,
    spec.users,
    ...spec.inputs,
    ...spec.outputs,
    ...spec.features.flatMap((f) => [f.title, f.description, ...f.rules]),
    ...spec.dataHandled,
    ...spec.limits,
    spec.keywords.join(', '),
  ]
    .filter(Boolean)
    .join('\n');
}

/** Résumé court donné à l'IA du cadrage (quelques lignes, pas la fiche entière). */
export function specDigest(spec: ToolSpec): string {
  const line = (label: string, items: string[]) => (items.length ? `${label} : ${items.join(' ; ')}` : '');
  return [
    spec.summary,
    spec.users ? `Pour : ${spec.users}` : '',
    line('Entrées', spec.inputs),
    line('Sorties', spec.outputs),
    line('Fonctions', spec.features.map((f) => f.title)),
    line('Limites', spec.limits),
    line('Mots-clés', spec.keywords),
  ]
    .filter(Boolean)
    .join('\n')
    .slice(0, 1500);
}

// ------------------------------------------------------------------ Rédaction

const running = new Map<string, Promise<void>>();
const keyOf = (toolId: string, version: number) => `${toolId}#${version}`;

/** Rédactions en cours (les tests les attendent). */
export function specsSettled(): Promise<unknown> {
  return Promise.allSettled([...running.values()]);
}

/**
 * Lance la rédaction en arrière-plan (sans attendre) avec la clé de `userId`. Une rédaction déjà en cours pour la même
 * version n'est pas relancée.
 */
export function scheduleSpec(toolId: string, version: number, userId: number): void {
  const k = keyOf(toolId, version);
  if (running.has(k)) return;
  run(
    `INSERT INTO tool_specs (tool_id, version, status, created_by) VALUES (?, ?, 'pending', ?)
     ON CONFLICT(tool_id, version) DO UPDATE SET status = 'pending', error = NULL, created_by = excluded.created_by, updated_at = datetime('now')`,
    [toolId, version, userId],
  );
  const p = writeSpec(toolId, version, userId)
    .catch((e) => {
      run("UPDATE tool_specs SET status = 'error', error = ?, updated_at = datetime('now') WHERE tool_id = ? AND version = ?", [(e as Error).message.slice(0, 1000), toolId, version]);
    })
    .finally(() => running.delete(k));
  running.set(k, p);
}

async function writeSpec(toolId: string, version: number, userId: number): Promise<void> {
  const found = specContext(toolId, version);
  if (!found) throw new Error('Version introuvable');
  const provider = await providerForUser(userId, 'light');
  const res = await callLlm(provider, buildSpecRequest(found.ctx), found.sessionId ?? undefined, userId);
  let parsed: unknown;
  try {
    const t = res.text;
    parsed = JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1));
  } catch {
    throw new Error("Fiche illisible : la réponse de l'IA n'est pas un objet JSON.");
  }
  const spec = SpecSchema.safeParse(parsed);
  if (!spec.success) throw new Error(`Fiche incomplète : ${spec.error.issues.map((i) => i.path.join('.') || i.message).join(', ')}`);
  run(
    "UPDATE tool_specs SET status = 'ready', content = ?, error = NULL, model = ?, updated_at = datetime('now'), embedding = NULL, embedding_model = NULL, embedded_at = NULL WHERE tool_id = ? AND version = ?",
    [JSON.stringify(spec.data), res.model, toolId, version],
  );
  // Vecteur : facultatif (sans réglage, la recherche se fait par les mots), et son échec ne compromet pas la fiche.
  if (embeddingModel()) await embedSpecs([{ toolId, version }]).catch(() => undefined);
}

/** Calcule et enregistre les vecteurs des fiches données (texte indexé : fiche + nom + description). */
export async function embedSpecs(list: { toolId: string; version: number }[]): Promise<number> {
  const rows = list
    .map(({ toolId, version }) => {
      const t = getTool(toolId);
      const s = one<{ content: string | null }>("SELECT content FROM tool_specs WHERE tool_id = ? AND version = ? AND status = 'ready'", [toolId, version]);
      const spec = json.parse<ToolSpec | null>(s?.content ?? null, null);
      return t && spec ? { toolId, version, text: specSearchText(t.name, t.description ?? '', spec).slice(0, 24_000) } : null;
    })
    .filter((r): r is { toolId: string; version: number; text: string } => r !== null);
  if (!rows.length) return 0;
  const { model, vectors } = await embed(
    rows.map((r) => r.text),
    'fiche',
  );
  rows.forEach((r, i) =>
    run("UPDATE tool_specs SET embedding = ?, embedding_model = ?, embedded_at = datetime('now') WHERE tool_id = ? AND version = ?", [toBlob(vectors[i]), model, r.toolId, r.version]),
  );
  return rows.length;
}

// ------------------------------------------------------------------ Consultation et administration

export interface SpecView {
  version: number;
  status: 'pending' | 'ready' | 'error' | 'missing';
  spec: ToolSpec | null;
  error: string | null;
  model: string | null;
  updatedAt: string | null;
  indexed: boolean;
}

/** Fiche de la version actuelle d'un outil (lecture : concepteur et administrateurs, vérifié par la route). */
export function toolSpecView(toolId: string, version: number): SpecView {
  const r = one<{ status: SpecView['status']; content: string | null; error: string | null; model: string | null; updated_at: string; embedding_model: string | null }>(
    'SELECT status, content, error, model, updated_at, embedding_model FROM tool_specs WHERE tool_id = ? AND version = ?',
    [toolId, version],
  );
  if (!r) return { version, status: 'missing', spec: null, error: null, model: null, updatedAt: null, indexed: false };
  const current = embeddingModel();
  return {
    version,
    status: running.has(keyOf(toolId, version)) ? 'pending' : r.status === 'pending' ? 'error' : r.status,
    spec: json.parse<ToolSpec | null>(r.content, null),
    error: r.status === 'pending' && !running.has(keyOf(toolId, version)) ? 'Rédaction interrompue (redémarrage du serveur) : relancez-la.' : r.error,
    model: r.model,
    updatedAt: r.updated_at,
    indexed: Boolean(current && r.embedding_model === current),
  };
}

/** Relance par le concepteur ou un administrateur : ses Tokens. */
export function regenerateSpec(toolId: string, user: User): void {
  const tool = getTool(toolId);
  if (!tool) return;
  scheduleSpec(tool.id, tool.current_version, user.id);
  audit(user.id, 'tool.spec', 'tool', tool.id, { version: tool.current_version });
}

/** État des fiches des outils publiés (version actuelle), pour l'administration. */
export function specsOverview() {
  const rows = all<{ status: string | null; embedding_model: string | null }>(
    `SELECT s.status, s.embedding_model FROM tools t LEFT JOIN tool_specs s ON s.tool_id = t.id AND s.version = t.current_version WHERE t.status = 'published'`,
  );
  const model = embeddingModel();
  return {
    published: rows.length,
    ready: rows.filter((r) => r.status === 'ready').length,
    missing: rows.filter((r) => r.status !== 'ready').length,
    running: running.size,
    indexed: model ? rows.filter((r) => r.status === 'ready' && r.embedding_model === model).length : 0,
    embeddingModel: model,
  };
}

/** Rédige les fiches manquantes (ou en échec) des outils publiés, avec la clé de l'administrateur. */
export function generateMissingSpecs(admin: User): number {
  const missing = all<{ id: string; current_version: number }>(
    `SELECT t.id, t.current_version FROM tools t LEFT JOIN tool_specs s ON s.tool_id = t.id AND s.version = t.current_version
      WHERE t.status = 'published' AND (s.status IS NULL OR s.status <> 'ready') ORDER BY t.updated_at DESC`,
  ).filter((t) => !running.has(keyOf(t.id, t.current_version)));
  for (const t of missing) scheduleSpec(t.id, t.current_version, admin.id);
  audit(admin.id, 'specs.generate', 'tool', undefined, { count: missing.length });
  return missing.length;
}

/** Recalcule les vecteurs de toutes les fiches prêtes avec le modèle actuel (après un changement de modèle). */
export async function reindexSpecs(admin: User): Promise<number> {
  const list = all<{ tool_id: string; version: number }>(
    `SELECT s.tool_id, s.version FROM tool_specs s JOIN tools t ON t.id = s.tool_id AND t.current_version = s.version WHERE s.status = 'ready'`,
  ).map((r) => ({ toolId: r.tool_id, version: r.version }));
  let done = 0;
  for (let i = 0; i < list.length; i += 32) done += await embedSpecs(list.slice(i, i + 32));
  audit(admin.id, 'specs.reindex', 'tool', undefined, { count: done, model: embeddingModel() });
  return done;
}
