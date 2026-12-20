/**
 * Documentation fonctionnelle et fiche technico-fonctionnelle des agents du Studio, sur le modèle des applications :
 * rédigées par l'IA à chaque version (prompts « agent.documentation » puis « agent.fiche », même format de fiche que
 * les applications), vectorisées avec la clé de la plateforme, puis lues par la recherche des agents similaires
 * proposée avant toute nouvelle création.
 *
 * La rédaction ne bloque rien : elle tourne en arrière-plan avec la clé de l'auteur de la version ; un échec est noté
 * et se relance. Elle ne lit que la fiche de l'agent (jamais ses conversations ni les fichiers d'exemple).
 */
import type { User } from '../core/auth.ts';
import { audit } from '../core/audit.ts';
import { describeOperation } from '../core/connectors.ts';
import { all, getDb, json, one, run } from '../core/db.ts';
import { renderPrompt } from '../core/promptTemplates.ts';
import { bm25, words } from '../catalog/similar.ts';
import { SpecSchema, specDigest, specSearchText, type ToolSpec } from '../catalog/specs.ts';
import { cosine, embed, embeddingModel, fromBlob, toBlob } from '../llm/embeddings.ts';
import { callLlm, providerForUser } from '../llm/gateway.ts';
import type { LlmRequest } from '../llm/types.ts';
import { parseJsonObject } from '../pipeline/orchestrator.ts';
import { toolStores } from '../workflows/toolStores.ts';
import { effectiveNative, type AgentSpec, shapeText } from './spec.ts';
import { agentSpec, canUseAgent, getAgent, migrateStudio, type AgentRow } from './store.ts';
import { mcpToolInfo } from '../mcp/store.ts';

/** Plan imposé de la documentation d'un agent (titres de niveau 2), vérifié dans la réponse. */
export const AGENT_DOC_SECTIONS = [
  'À quoi sert cet agent',
  'Comment l’utiliser',
  'Ce qu’il peut consulter ou modifier',
  'Limites et bonnes pratiques',
  'Données conservées et confidentialité',
] as const;
const DOC_MAX = 30_000;

let migrated: unknown = null;
function migrate(): void {
  migrateStudio();
  const d = getDb();
  if (migrated === d) return;
  d.exec(`
CREATE TABLE IF NOT EXISTS agent_docs (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  status TEXT NOT NULL,                     -- pending | ready | error
  doc TEXT,                                 -- documentation fonctionnelle (Markdown)
  spec TEXT,                                -- fiche technico-fonctionnelle (JSON, format de catalog/specs.ts)
  error TEXT,
  model TEXT,
  embedding BLOB,
  embedding_model TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (agent_id, version)
);
`);
  migrated = d;
}

// ------------------------------------------------------------------ Consignes

const oneLine = (v: string, max: number) => {
  const t = v.replace(/[\r\n\t]+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
};

/** Données et services d'un agent, en langage courant. */
function accessLines(spec: AgentSpec): string[] {
  return spec.tools.map((t) => {
    if (t.kind === 'connector') {
      const d = describeOperation(t.operation);
      return d ? `- ${d.label} (service « ${d.connector} »), ${d.effect === 'read' ? 'consultation' : 'modification, confirmée par l’utilisateur'}` : `- Service ${t.operation}`;
    }
    if (t.kind === 'mcp') {
      const m = mcpToolInfo(t.tool);
      return m ? `- ${m.tool.label} (serveur « ${m.server.name} »), ${m.tool.effect === 'read' ? 'consultation' : 'modification, confirmée par l’utilisateur'}` : `- Outil ${t.tool}`;
    }
    const found = toolStores(t.tool);
    const s = found?.stores.find((x) => x.id === t.store);
    return `- Espace « ${s?.label ?? t.store} » de l'application « ${found?.tool.name ?? t.tool} », ${t.access === 'read' ? 'consultation' : 'consultation et modification, confirmée par l’utilisateur'}`;
  });
}

function contextText(spec: AgentSpec, version: number, previousDoc?: string): string {
  const native = effectiveNative(spec);
  return renderPrompt('agent.documentation', 'contexte', {
    nom: oneLine(spec.name, 80),
    version,
    description: oneLine(spec.description, 400),
    conversation: spec.usages.conversation,
    structure: spec.usages.structured,
    resultat: spec.output ? shapeText(spec.output) : '',
    accueil: oneLine(spec.welcome ?? '', 400),
    amorces: spec.starters.map((s) => oneLine(s, 120)).join(' ; '),
    acces: accessLines(spec).join('\n'),
    capacites: [native.documents ? 'lire les documents joints' : '', native.codeInterpreter ? 'calculer avec du code' : '', native.webSearch ? 'chercher sur Internet' : ''].filter(Boolean).join(' ; '),
    consignes: spec.instructions.replaceAll('</consignes>', ''),
    ancienne_doc: (previousDoc ?? '').replaceAll('</ancienne_documentation>', ''),
  });
}

export function buildAgentDocRequest(spec: AgentSpec, version: number, previousDoc?: string, missing: string[] = []): LlmRequest {
  const system = renderPrompt('agent.documentation', 'system', { sections: AGENT_DOC_SECTIONS.map((s) => `## ${s}`).join('\n') });
  const user = renderPrompt('agent.documentation', 'user', {
    contexte: contextText(spec, version, previousDoc),
    version,
    ancienne_doc: previousDoc ?? '',
    manquantes: missing.map((m) => `« ${m} »`).join(', '),
  });
  return { purpose: 'agent_doc', system, messages: [{ role: 'user', content: user }], temperature: 0.2 };
}

export function buildAgentSpecRequest(spec: AgentSpec, version: number, doc?: string): LlmRequest {
  const user = renderPrompt('agent.fiche', 'user', { contexte: contextText(spec, version), documentation: (doc ?? '').replaceAll('</documentation>', '') });
  return { purpose: 'agent_spec', system: renderPrompt('agent.fiche', 'system'), messages: [{ role: 'user', content: user }], json: true, temperature: 0.1 };
}

const norm = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[’']/g, "'").toLowerCase().trim();

export function checkAgentDoc(raw: string): { markdown: string; missing: string[] } {
  let markdown = raw.trim();
  const fenced = markdown.match(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```$/i);
  if (fenced) markdown = fenced[1].trim();
  const titles = [...markdown.matchAll(/^#{2,3}\s+(.+?)\s*#*\s*$/gm)].map((m) => norm(m[1]));
  return { markdown: markdown.slice(0, DOC_MAX), missing: AGENT_DOC_SECTIONS.filter((s) => !titles.some((t) => t.startsWith(norm(s)))) };
}

// ------------------------------------------------------------------ Rédaction en arrière-plan

const running = new Map<string, Promise<void>>();
const keyOf = (agentId: string, version: number) => `${agentId}#${version}`;

/** Rédactions en cours (tests). */
export function agentDocsSettled(): Promise<unknown> {
  return Promise.allSettled([...running.values()]);
}

/** Documentation puis fiche de cette version, avec la clé de `userId` (sans attendre). */
export function scheduleAgentDocs(agentId: string, version: number, userId: number): void {
  migrate();
  const k = keyOf(agentId, version);
  if (running.has(k)) return;
  run(
    `INSERT INTO agent_docs (agent_id, version, status) VALUES (?, ?, 'pending')
     ON CONFLICT(agent_id, version) DO UPDATE SET status = 'pending', error = NULL, updated_at = datetime('now')`,
    [agentId, version],
  );
  const p = writeDocs(agentId, version, userId)
    .catch((e) => {
      run("UPDATE agent_docs SET status = 'error', error = ?, updated_at = datetime('now') WHERE agent_id = ? AND version = ?", [(e as Error).message.slice(0, 1000), agentId, version]);
    })
    .finally(() => running.delete(k));
  running.set(k, p);
}

async function writeDocs(agentId: string, version: number, userId: number): Promise<void> {
  const spec = agentSpec(agentId, version);
  const previous = one<{ doc: string | null }>("SELECT doc FROM agent_docs WHERE agent_id = ? AND version < ? AND doc IS NOT NULL ORDER BY version DESC LIMIT 1", [agentId, version])?.doc ?? undefined;
  const provider = await providerForUser(userId, 'light');

  // 1. Documentation fonctionnelle (un nouvel essai si des sections manquent).
  let doc = checkAgentDoc((await callLlm(provider, buildAgentDocRequest(spec, version, previous), undefined, userId, undefined, agentId)).text);
  if (doc.missing.length) doc = checkAgentDoc((await callLlm(provider, buildAgentDocRequest(spec, version, previous, doc.missing), undefined, userId, undefined, agentId)).text);
  if (doc.missing.length) throw new Error(`Documentation incomplète : ${doc.missing.join(', ')}`);
  run("UPDATE agent_docs SET doc = ?, updated_at = datetime('now') WHERE agent_id = ? AND version = ?", [doc.markdown, agentId, version]);

  // 2. Fiche technico-fonctionnelle (même format que les applications).
  const res = await callLlm(provider, buildAgentSpecRequest(spec, version, doc.markdown), undefined, userId, undefined, agentId);
  let parsed: unknown;
  try {
    parsed = parseJsonObject(res.text);
  } catch {
    throw new Error("Fiche illisible : la réponse de l'IA n'est pas un objet JSON.");
  }
  const sheet = SpecSchema.safeParse(parsed);
  if (!sheet.success) throw new Error(`Fiche incomplète : ${sheet.error.issues.map((i) => i.path.join('.') || i.message).join(', ')}`);
  run(
    "UPDATE agent_docs SET status = 'ready', spec = ?, error = NULL, model = ?, embedding = NULL, embedding_model = NULL, updated_at = datetime('now') WHERE agent_id = ? AND version = ?",
    [JSON.stringify(sheet.data), res.model, agentId, version],
  );

  // 3. Vecteur (facultatif : sans réglage, la recherche se fait par les mots).
  if (embeddingModel())
    await embed([specSearchText(spec.name, spec.description, sheet.data).slice(0, 24_000)], 'fiche-agent')
      .then(({ model, vectors }) => run('UPDATE agent_docs SET embedding = ?, embedding_model = ? WHERE agent_id = ? AND version = ?', [toBlob(vectors[0]), model, agentId, version]))
      .catch(() => undefined);
}

export interface AgentDocView {
  version: number;
  status: 'pending' | 'ready' | 'error' | 'missing';
  doc: string | null;
  spec: ToolSpec | null;
  error: string | null;
}

export function agentDocView(agentId: string, version: number): AgentDocView {
  migrate();
  const r = one<{ status: string; doc: string | null; spec: string | null; error: string | null }>('SELECT status, doc, spec, error FROM agent_docs WHERE agent_id = ? AND version = ?', [agentId, version]);
  if (!r) return { version, status: 'missing', doc: null, spec: null, error: null };
  const live = running.has(keyOf(agentId, version));
  return {
    version,
    status: live ? 'pending' : r.status === 'pending' ? 'error' : (r.status as AgentDocView['status']),
    doc: r.doc,
    spec: json.parse<ToolSpec | null>(r.spec, null),
    error: !live && r.status === 'pending' ? 'Rédaction interrompue (redémarrage du serveur) : relancez-la.' : r.error,
  };
}

/** Relance par le concepteur : ses Tokens. */
export function regenerateAgentDocs(a: AgentRow, user: User): void {
  scheduleAgentDocs(a.id, a.current_version, user.id);
  audit(user.id, 'agent.docs', 'agent', a.id, { version: a.current_version });
}

/** Agents (non archivés) dont la version actuelle n'a pas de fiche prête : rédigées avec la clé de l'administrateur. */
export function generateMissingAgentDocs(admin: User): number {
  if (!one("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agents'")) return 0;
  migrate();
  const missing = all<{ id: string; current_version: number }>(
    `SELECT a.id, a.current_version FROM agents a LEFT JOIN agent_docs d ON d.agent_id = a.id AND d.version = a.current_version
      WHERE a.archived = 0 AND (d.status IS NULL OR d.status <> 'ready')`,
  ).filter((a) => !running.has(keyOf(a.id, a.current_version)));
  for (const a of missing) scheduleAgentDocs(a.id, a.current_version, admin.id);
  if (missing.length) audit(admin.id, 'agents.docs.generate', 'agent', undefined, { count: missing.length });
  return missing.length;
}

// ------------------------------------------------------------------ Agents similaires

export interface SimilarAgentCandidate {
  id: string;
  name: string;
  description: string;
  /** Fiche résumée, ou à défaut description et début des consignes. */
  sheet: string;
}

/**
 * Agents proches d'une demande, parmi ceux que l'utilisateur peut utiliser (les siens, ceux partagés avec lui, ceux
 * du catalogue ; jamais un agent archivé). Mots (BM25) et sens (cosinus) fusionnés par rang réciproque, comme pour
 * les applications ; l'IA de conception juge ensuite s'ils répondent vraiment au même besoin.
 */
export async function findSimilarAgents(user: User, request: string, limit = 6): Promise<{ candidates: SimilarAgentCandidate[]; method: 'mots' | 'mots+sens' }> {
  migrate();
  const member: User = { ...user, role: 'user' };
  const rows = all<AgentRow & { spec_json: string; sheet: string | null; embedding: Uint8Array | null; embedding_model: string | null }>(
    `SELECT a.*, v.spec AS spec_json, d.spec AS sheet, d.embedding, d.embedding_model
       FROM agents a JOIN agent_versions v ON v.agent_id = a.id AND v.version = a.current_version
       LEFT JOIN agent_docs d ON d.agent_id = a.id AND d.version = a.current_version AND d.status = 'ready'
      WHERE a.archived = 0`,
  ).filter((a) => canUseAgent(a, member));
  if (!rows.length) return { candidates: [], method: 'mots' };
  const items = rows.map((a) => {
    const spec = json.parse<AgentSpec>(a.spec_json, { name: a.name, description: '', instructions: '' } as AgentSpec);
    const sheet = json.parse<ToolSpec | null>(a.sheet, null);
    const fallback = [spec.description, spec.instructions.slice(0, 1500)].filter(Boolean).join('\n');
    return { a, spec, sheet, fallback, text: specSearchText(spec.name, spec.description, sheet, fallback) };
  });
  const lexical = bm25(
    words(request),
    items.map((i) => words(i.text)),
  );
  let meaning: (number | null)[] = items.map(() => null);
  let method: 'mots' | 'mots+sens' = 'mots';
  const model = embeddingModel();
  if (model && items.some((i) => i.a.embedding && i.a.embedding_model === model)) {
    try {
      const { vectors } = await embed([request.slice(0, 8000)], 'recherche-agent');
      meaning = items.map((i) => (i.a.embedding && i.a.embedding_model === model ? cosine(vectors[0], fromBlob(i.a.embedding)) : null));
      method = 'mots+sens';
    } catch {
      /* recherche par les mots seuls */
    }
  }
  const rank = (scores: (number | null)[]) => {
    const r = new Map<number, number>();
    scores
      .map((s, i) => ({ s, i }))
      .filter((x): x is { s: number; i: number } => x.s !== null && x.s > 0)
      .sort((x, y) => y.s - x.s)
      .forEach((x, k) => r.set(x.i, k + 1));
    return r;
  };
  const rl = rank(lexical);
  const rm = rank(meaning);
  const candidates = items
    .map((it, i) => ({ it, score: (rl.has(i) ? 1 / (60 + rl.get(i)!) : 0) + (rm.has(i) ? 1 / (60 + rm.get(i)!) : 0) }))
    .filter((x) => x.score > 0)
    .sort((x, y) => y.score - x.score)
    .slice(0, limit)
    .map(({ it }) => ({ id: it.a.id, name: it.spec.name, description: it.spec.description, sheet: it.sheet ? specDigest(it.sheet) : it.fallback.slice(0, 1500) }));
  return { candidates, method };
}

/** Ce que l'interface montre d'un agent proposé comme similaire. */
export function similarAgentView(id: string, user: User, why: string, difference: string) {
  const a = getAgent(id);
  if (!a) return null;
  const spec = agentSpec(a.id);
  const owner = one<{ display_name: string }>('SELECT display_name FROM users WHERE id = ?', [a.owner_id]);
  return {
    id: a.id,
    name: spec.name,
    description: spec.description,
    usages: spec.usages,
    version: a.current_version,
    owner: owner?.display_name ?? '',
    mine: a.owner_id === user.id,
    inCatalog: a.visibility === 'public',
    hasDoc: agentDocView(a.id, a.current_version).doc !== null,
    why: why.trim().slice(0, 400),
    difference: difference.trim().slice(0, 400),
  };
}
