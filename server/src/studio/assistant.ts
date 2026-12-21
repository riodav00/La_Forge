/**
 * Assistant de création des agents (ADR-003) : même déroulé que pour les applications et les workflows.
 *
 * 1. Analyse : l'IA lit la demande, les fichiers d'exemple (ce que l'agent recevra : une facture, un courrier…) et la
 *    fiche actuelle. Elle pose des questions, refuse, répond, ou propose un agent.
 * 2. Validation : l'utilisateur lit la proposition (ce que fait l'agent, ses accès, son score de confiance), la valide
 *    ou demande un changement.
 * 3. Création et sécurité : la Forge revérifie la fiche sans IA (schéma, accès restreints à ce qui est ouvert,
 *    écritures confirmées, pas de secret dans les consignes, score de confiance), puis crée l'agent ou sa nouvelle
 *    version.
 *
 * Le traitement tourne en tâche de fond : son état et ses étapes sont rangés en base (on peut quitter la page), avec
 * une durée estimée d'après les derniers appels. Un brouillon (conversation de conception) accompagne l'agent une
 * fois créé : on continue d'en discuter depuis son éditeur.
 */
import { renderPrompt } from '../core/promptTemplates.ts';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { z } from 'zod';
import { audit } from '../core/audit.ts';
import type { User } from '../core/auth.ts';
import { dataDir, getAppConfig } from '../core/config.ts';
import { all, getDb, json, one, run } from '../core/db.ts';
import { callLlm, providerForUser } from '../llm/gateway.ts';
import { classifyLlmError, llmUserMessage } from '../llm/explain.ts';
import { LlmError, type LlmProvider, type LlmResponse } from '../llm/types.ts';
import type { SampleFile } from '../modules/types.ts';
import { parseJsonObject, UserError } from '../pipeline/orchestrator.ts';
import type { FileProfile } from '../pipeline/profile.ts';
import { closeAll, closeStep, estimate, openStep, plural, type ProgressStep, type StepOptions } from '../pipeline/progress.ts';
import { prepareFiles, profileOnly, type SharedFiles } from '../pipeline/sharing.ts';
import { acceptedExtensions, checkAttachments } from '../workflows/attachments.ts';
import { agentCatalog, DesignAnswer, DesignCase, designRequest, MAX_DESIGN_ROUNDS, restrictToCatalog, SIMILAR_AGENTS_MAX, type DesignTurn } from './design.ts';
import { findSimilarAgents, scheduleAgentDocs, similarAgentView, type SimilarAgentCandidate } from './docs.ts';
import { AgentSpecSchema, effectiveShape, shapeHasPath, verifySpec, type AgentSpec } from './spec.ts';
import { addCase, checkState, pendingChecks, startChecks } from './checks.ts';
import { createAgent, editableAgent, getAgent, migrateStudio, newId, saveAgent, agentSpec } from './store.ts';
import { studioSettings } from './settings.ts';
import { trustScore } from './trust.ts';
import { agentImpact } from './impact.ts';
import { assertNotSolutionOwned } from '../core/solutionGuard.ts';

// ------------------------------------------------------------------ Tables

let migrated: unknown = null;

function migrate(): void {
  migrateStudio();
  const d = getDb();
  if (migrated === d) return;
  d.exec(`
CREATE TABLE IF NOT EXISTS agent_drafts (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  -- agent créé (ou modifié) par cette conversation ; vide tant que la première proposition n'est pas validée
  agent_id TEXT REFERENCES agents(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'idle',      -- idle | analyzing | building
  progress_log TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_agent_drafts_agent ON agent_drafts(agent_id, user_id);
CREATE TABLE IF NOT EXISTS agent_draft_messages (
  id INTEGER PRIMARY KEY,
  draft_id TEXT NOT NULL REFERENCES agent_drafts(id) ON DELETE CASCADE,
  role TEXT NOT NULL,                       -- user | assistant
  kind TEXT NOT NULL,                       -- message | questions | proposal | created | answer | refused | error | stopped
  text TEXT NOT NULL,
  data TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_agent_draft_messages ON agent_draft_messages(draft_id, id);
CREATE TABLE IF NOT EXISTS agent_draft_files (
  id INTEGER PRIMARY KEY,
  draft_id TEXT NOT NULL REFERENCES agent_drafts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  size INTEGER NOT NULL,
  profile TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);
  migrated = d;
}

// ------------------------------------------------------------------ Brouillons et messages

export type DraftKind = 'message' | 'questions' | 'proposal' | 'created' | 'answer' | 'refused' | 'error' | 'stopped' | 'similar';
export type Phase = 'analyze' | 'build';
type Status = 'idle' | 'analyzing' | 'building';

interface DraftRow {
  id: string;
  user_id: number;
  agent_id: string | null;
  status: Status;
  progress_log: string | null;
  created_at: string;
  updated_at: string;
}

export interface DraftMessage {
  id: number;
  role: 'user' | 'assistant';
  kind: DraftKind;
  text: string;
  data: Record<string, unknown> | null;
  createdAt: string;
}

function draftRow(id: string): DraftRow | undefined {
  migrate();
  return one<DraftRow>('SELECT * FROM agent_drafts WHERE id = ?', [id]);
}

/** Brouillon de cet utilisateur (sinon 404) ; s'il accompagne un agent, l'agent doit être modifiable par lui. */
function ownDraft(id: string, user: User): DraftRow {
  const d = draftRow(id);
  if (!d || d.user_id !== user.id) throw new UserError('Conversation de conception introuvable', 404);
  if (d.agent_id) editableAgent(d.agent_id, user);
  return d;
}

export function listMessages(draftId: string): DraftMessage[] {
  return all<{ id: number; role: 'user' | 'assistant'; kind: DraftKind; text: string; data: string | null; created_at: string }>(
    'SELECT * FROM agent_draft_messages WHERE draft_id = ? ORDER BY id',
    [draftId],
  ).map((m) => ({ id: m.id, role: m.role, kind: m.kind, text: m.text, data: json.parse(m.data, null), createdAt: m.created_at }));
}

function addMessage(draftId: string, role: 'user' | 'assistant', kind: DraftKind, text: string, data?: unknown) {
  run('INSERT INTO agent_draft_messages (draft_id, role, kind, text, data) VALUES (?, ?, ?, ?, ?)', [draftId, role, kind, text, data === undefined ? null : JSON.stringify(data)]);
  run("UPDATE agent_drafts SET updated_at = datetime('now') WHERE id = ?", [draftId]);
}

// ------------------------------------------------------------------ Fichiers d'exemple

export interface DraftFile {
  id: number;
  name: string;
  size: number;
  createdAt: string;
}

function filesDir(draftId: string) {
  return resolve(dataDir(), 'studio-files', draftId);
}

function fileRows(draftId: string) {
  return all<{ id: number; name: string; path: string; size: number; profile: string; created_at: string }>('SELECT * FROM agent_draft_files WHERE draft_id = ? ORDER BY id', [draftId]);
}

/** Mêmes règles que pour les applications et les workflows (config/app.yaml, uploads). */
function addFiles(draftId: string, files: SampleFile[]): string[] {
  if (!files.length) return [];
  const already = fileRows(draftId).length;
  const max = getAppConfig().uploads.maxFiles;
  if (already + files.length > max)
    throw new UserError(already ? `Cette conversation a déjà ${plural(already, 'fichier')} d'exemple (${max} au plus) : retirez-en avant d'en ajouter.` : `Vous pouvez joindre au maximum ${max} fichiers.`);
  const profiles = checkAttachments(files);
  const dir = filesDir(draftId);
  mkdirSync(dir, { recursive: true });
  return files.map((f, i) => {
    const name = f.name.replace(/[^\w.\- ()À-ÿ]/g, '_').slice(0, 120);
    const id = Number(run('INSERT INTO agent_draft_files (draft_id, name, path, size, profile) VALUES (?, ?, ?, ?, ?)', [draftId, name, '', f.data.length, JSON.stringify(profiles[i])]).lastInsertRowid);
    const path = resolve(dir, `${id}${extname(f.name).toLowerCase()}`);
    writeFileSync(path, f.data);
    run('UPDATE agent_draft_files SET path = ? WHERE id = ?', [path, id]);
    return name;
  });
}

export function removeDraftFile(draftId: string, user: User, fileId: number): string {
  const d = ownDraft(draftId, user);
  if (jobs.has(d.id)) throw new UserError("Patientez : l'assistant travaille.", 409);
  const r = one<{ id: number; name: string; path: string }>('SELECT id, name, path FROM agent_draft_files WHERE id = ? AND draft_id = ?', [fileId, d.id]);
  if (!r) throw new UserError('Fichier introuvable.', 404);
  rmSync(r.path, { force: true });
  run('DELETE FROM agent_draft_files WHERE id = ?', [r.id]);
  audit(user.id, 'agent.assistant.file-remove', 'agent', d.agent_id ?? d.id, { name: r.name });
  return r.name;
}

/** Fichiers d'un agent supprimé (ses brouillons partent avec lui, ON DELETE CASCADE). */
export function removeAgentDraftFiles(agentId: string): void {
  migrate();
  for (const d of all<{ id: string }>('SELECT id FROM agent_drafts WHERE agent_id = ?', [agentId])) rmSync(filesDir(d.id), { recursive: true, force: true });
}

// ------------------------------------------------------------------ Carte de « Créer un outil »

/** Carte « Créer un agent IA », proposée à côté des applications et des workflows tant que le Studio est ouvert. */
export function agentCard() {
  if (!studioSettings().enabled) return null;
  return {
    id: 'agent',
    kind: 'agent' as const,
    title: 'Créer un agent IA',
    description:
      'Un assistant IA que vous décrivez : il discute avec les utilisateurs, ou traite pour une application les documents et demandes qu’elle lui confie (lire une facture, classer un courrier…). Il ne consulte ou ne modifie que les données que vous lui ouvrez, toujours avec confirmation.',
    icon: 'agent',
    skill: '',
    examples: [
      'Un agent qui lit une facture PDF et rend le fournisseur, la date, le montant HT, la TVA et le montant TTC',
      'Un assistant qui aide mon équipe à répondre aux réclamations clients, poliment et sans rien promettre',
      'Un agent qui classe les demandes reçues par catégorie et urgence, et les résume en une phrase',
    ],
    moduleId: 'studio',
    acceptedFiles: acceptedExtensions(),
    filesRequired: false,
  };
}

// ------------------------------------------------------------------ État et traitement en tâche de fond

function setStatus(draftId: string, status: Status, log?: ProgressStep[]) {
  if (log !== undefined) run("UPDATE agent_drafts SET status = ?, progress_log = ?, updated_at = datetime('now') WHERE id = ?", [status, JSON.stringify(log), draftId]);
  else run("UPDATE agent_drafts SET status = ?, updated_at = datetime('now') WHERE id = ?", [status, draftId]);
}

function readLog(draftId: string): ProgressStep[] {
  return json.parse<ProgressStep[]>(draftRow(draftId)?.progress_log, []);
}

function writeLog(draftId: string, log: ProgressStep[]) {
  run("UPDATE agent_drafts SET progress_log = ?, updated_at = datetime('now') WHERE id = ?", [JSON.stringify(log), draftId]);
}

const jobs = new Map<string, number>();
const promises = new Map<string, Promise<void>>();
let tokenSeq = 0;
class Cancelled extends Error {}

/** Attendre la fin du traitement en cours (tests). */
export function pendingAgentAssistant(draftId: string): Promise<void> {
  return promises.get(draftId) ?? Promise.resolve();
}

interface Job {
  draftId: string;
  user: User;
  check: () => void;
  start: (label: string, opts?: StepOptions) => void;
  end: (state?: ProgressStep['state'], details?: string[]) => void;
}

function launch(draftId: string, user: User, phase: Phase, work: (job: Job) => Promise<void>): void {
  const token = ++tokenSeq;
  jobs.set(draftId, token);
  setStatus(draftId, phase === 'analyze' ? 'analyzing' : 'building', []);
  const alive = () => jobs.get(draftId) === token;
  const check = () => {
    if (!alive()) throw new Cancelled();
  };
  const job: Job = {
    draftId,
    user,
    check,
    start: (label, opts) => {
      check();
      writeLog(draftId, openStep(readLog(draftId), label, opts));
    },
    end: (state, details) => {
      check();
      writeLog(draftId, closeStep(readLog(draftId), state, details));
    },
  };
  const p = work(job)
    .catch((e) => {
      if (e instanceof Cancelled || !alive()) return;
      console.error(`[agent ${draftId}] assistant`, e);
      writeLog(draftId, closeAll(readLog(draftId), 'failed'));
      addMessage(draftId, 'assistant', 'error', e instanceof UserError ? e.message : "Une erreur inattendue s'est produite. Vous pouvez relancer.", { retry: true, phase, log: readLog(draftId) });
    })
    .finally(() => {
      if (alive()) {
        jobs.delete(draftId);
        setStatus(draftId, 'idle');
      }
      if (promises.get(draftId) === p) promises.delete(draftId);
    });
  promises.set(draftId, p);
}

function finalLog(draftId: string): ProgressStep[] {
  return closeAll(readLog(draftId), 'done');
}

export function agentAssistantState(draftId: string) {
  const d = draftRow(draftId)!;
  const status: Status = jobs.has(draftId) ? d.status : 'idle';
  const log = status === 'idle' ? [] : json.parse<ProgressStep[]>(d.progress_log, []);
  const current = [...log].reverse().find((s) => s.state === 'running');
  const agent = d.agent_id ? getAgent(d.agent_id) : undefined;
  return {
    id: d.id,
    agentId: d.agent_id,
    agentVersion: agent?.current_version ?? null,
    messages: listMessages(draftId),
    attachments: fileRows(draftId).map((r): DraftFile => ({ id: r.id, name: r.name, size: r.size, createdAt: r.created_at })),
    uploads: { extensions: acceptedExtensions(), maxFiles: getAppConfig().uploads.maxFiles, maxFileMb: getAppConfig().uploads.maxFileMb },
    status,
    working: status !== 'idle',
    progress: current ? `${current.label}…` : null,
    progressLog: log,
    now: Date.now(),
  };
}

const MAX_MESSAGE = 4000;

function idle(d: DraftRow) {
  if (jobs.has(d.id)) throw new UserError("Patientez : l'assistant travaille déjà sur cet agent.", 409);
}

/** Nouvel agent décrit en quelques mots (et ses fichiers d'exemple) : l'assistant l'analyse aussitôt. */
export function createAgentDraft(user: User, message: string, files: SampleFile[] = []): string {
  migrate();
  if (message.trim().length < 5) throw new UserError("Décrivez en quelques mots ce que doit faire l'agent.");
  checkAttachments(files); // avant de créer le brouillon : un fichier refusé ne laisse pas de conversation vide
  const id = newId();
  run('INSERT INTO agent_drafts (id, user_id) VALUES (?, ?)', [id, user.id]);
  audit(user.id, 'agent.assistant.create', 'agent-draft', id);
  sendDraftMessage(id, user, message, files);
  return id;
}

/** Conversation de conception d'un agent existant (créée au besoin) : « Modifier en discutant ». */
export function draftForAgent(agentId: string, user: User): string {
  migrate();
  editableAgent(agentId, user);
  assertNotSolutionOwned('agent', agentId);
  const found = one<{ id: string }>('SELECT id FROM agent_drafts WHERE agent_id = ? AND user_id = ? ORDER BY updated_at DESC LIMIT 1', [agentId, user.id]);
  if (found) return found.id;
  const id = newId();
  run('INSERT INTO agent_drafts (id, user_id, agent_id) VALUES (?, ?, ?)', [id, user.id, agentId]);
  return id;
}

export function draftState(draftId: string, user: User) {
  ownDraft(draftId, user);
  return agentAssistantState(draftId);
}

export function sendDraftMessage(draftId: string, user: User, message: string, files: SampleFile[] = []): void {
  const d = ownDraft(draftId, user);
  idle(d);
  const text = message.trim();
  if (text.length < 2) throw new UserError('Votre message est vide.');
  if (text.length > MAX_MESSAGE) throw new UserError('Votre message est trop long (4 000 caractères maximum).');
  if (pendingSimilar(d.id)) similarAgentChoice(d.id, user, 'dismiss');
  const names = addFiles(d.id, files);
  addMessage(d.id, 'user', 'message', text, names.length ? { files: names } : undefined);
  audit(user.id, 'agent.assistant.message', 'agent', d.agent_id ?? d.id, names.length ? { files: names } : undefined);
  launch(d.id, user, 'analyze', analyze);
}

/** Proposition validée : contrôles de la Forge, puis création de l'agent (ou de sa nouvelle version). */
export function confirmProposal(draftId: string, user: User): void {
  const d = ownDraft(draftId, user);
  idle(d);
  if (!pendingProposal(d.id)) throw new UserError("Aucune proposition à valider : décrivez d'abord ce que vous voulez.", 409);
  addMessage(d.id, 'user', 'message', d.agent_id ? "C'est bien ça, enregistrer cette version." : "C'est bien ça, créer l'agent.", { confirm: true });
  audit(user.id, 'agent.assistant.confirm', 'agent', d.agent_id ?? d.id);
  launch(d.id, user, 'build', build);
}

export function resumeDraft(draftId: string, user: User): void {
  const d = ownDraft(draftId, user);
  idle(d);
  const last = listMessages(d.id).at(-1);
  const phase = last && (last.kind === 'error' || last.kind === 'stopped') ? (last.data?.phase as Phase | undefined) : undefined;
  if (!phase) throw new UserError('Rien à relancer : écrivez votre demande.', 409);
  if (phase === 'build' && !proposalBefore(listMessages(d.id))) throw new UserError('La proposition à créer est introuvable : décrivez à nouveau votre demande.', 409);
  launch(d.id, user, phase, phase === 'analyze' ? analyze : build);
}

export function stopDraft(draftId: string, user: User): void {
  const d = ownDraft(draftId, user);
  if (!jobs.has(d.id)) return;
  const phase: Phase = d.status === 'building' ? 'build' : 'analyze';
  jobs.delete(d.id);
  const log = closeAll(readLog(d.id), 'skipped');
  setStatus(d.id, 'idle', log);
  addMessage(d.id, 'assistant', 'stopped', "Traitement arrêté. L'agent n'a pas été modifié.", { phase, log });
}

/** Au démarrage : traitements interrompus par l'arrêt du serveur ; brouillons jamais aboutis de plus de 30 jours. */
export function recoverAgentAssistants(): number {
  migrate();
  const rows = all<DraftRow>("SELECT * FROM agent_drafts WHERE status <> 'idle'");
  for (const r of rows) {
    const log = closeAll(json.parse<ProgressStep[]>(r.progress_log, []), 'failed');
    setStatus(r.id, 'idle', log);
    addMessage(r.id, 'assistant', 'error', "Le serveur de la Forge a redémarré pendant le traitement, qui s'est interrompu. Relancez-le.", { retry: true, phase: r.status === 'building' ? 'build' : 'analyze', log });
  }
  for (const old of all<{ id: string }>("SELECT id FROM agent_drafts WHERE agent_id IS NULL AND updated_at < datetime('now', '-30 days')")) {
    rmSync(filesDir(old.id), { recursive: true, force: true });
    run('DELETE FROM agent_drafts WHERE id = ?', [old.id]);
  }
  return rows.length;
}

// ------------------------------------------------------------------ 1. Analyse

const ProposalSchema = z.object({
  spec: AgentSpecSchema,
  summary: z.string(),
  changes: z.array(z.string()).default([]),
  baseVersion: z.number().int().nullable().default(null),
  cases: z.array(DesignCase).default([]),
});

/** Cas proposés gardés : champs attendus présents dans la forme, usage ouvert, fichier connu de la conversation. */
function usableCases(cases: DesignCase[], spec: AgentSpec, files: string[]): DesignCase[] {
  const shape = effectiveShape(spec.output);
  return cases
    .filter((c) => (c.usage === 'structured' ? spec.usages.structured && c.expect.length > 0 && c.expect.every((e) => shapeHasPath(shape, e.path)) : spec.usages.conversation && (!!c.expected || c.contains.length > 0)))
    .map((c) => (c.file && !files.includes(c.file) ? { ...c, file: undefined } : c))
    .filter((c) => c.usage === 'conversation' || c.file || Object.keys(c.input ?? {}).length > 0 || !spec.native.documents);
}

/** Proposition en attente de validation : le dernier message de l'assistant. */
function pendingProposal(draftId: string): DraftMessage | null {
  const last = listMessages(draftId).at(-1);
  return last?.kind === 'proposal' ? last : null;
}

function proposalBefore(messages: DraftMessage[]): z.infer<typeof ProposalSchema> | null {
  const m = [...messages].reverse().find((x) => x.kind === 'proposal');
  const parsed = ProposalSchema.safeParse(m?.data);
  return parsed.success ? parsed.data : null;
}

/** Fil renvoyé à l'IA : depuis la dernière création (la fiche enregistrée résume ce qui précède). */
function sinceLastCreation(messages: DraftMessage[]): DraftMessage[] {
  const i = messages.map((m) => m.kind).lastIndexOf('created');
  return messages.slice(i + 1);
}

function turnText(m: DraftMessage): string {
  if (m.kind === 'questions') {
    const qs = (m.data?.questions as { question: string; choices?: string[] }[] | undefined) ?? [];
    return [m.text, ...qs.map((q) => `${q.question}${q.choices?.length ? ` (${q.choices.join(' / ')})` : ''}`)].filter(Boolean).join(' ');
  }
  if (m.kind === 'proposal') return `Fiche proposée : ${m.text}`;
  return m.text;
}

interface Attached {
  profiles: FileProfile[];
  current: SharedFiles;
}

async function readFiles(job: Job, provider: LlmProvider): Promise<Attached | null> {
  const rows = fileRows(job.draftId);
  if (!rows.length) return null;
  job.start(`Lecture de vos fichiers d'exemple (${plural(rows.length, 'fichier')})`);
  const profiles = rows.map((r) => json.parse<FileProfile>(r.profile, null as unknown as FileProfile));
  const samples = rows.map((r) => (existsSync(r.path) ? { name: r.name, data: readFileSync(r.path) } : undefined));
  const current = await prepareFiles(provider, profiles, samples);
  job.end('done', [current.mode === 'full' ? 'Le modèle sait lire les fichiers : ils lui sont transmis.' : 'Seul un résumé (structure, quelques lignes) est transmis au modèle.']);
  return { profiles, current };
}

function llmFailed(job: Job, e: unknown, phase: Phase): void {
  if (e instanceof Cancelled) throw e;
  job.check();
  writeLog(job.draftId, closeAll(readLog(job.draftId), 'failed'));
  const log = readLog(job.draftId);
  if (e instanceof LlmError) {
    const info = classifyLlmError(e);
    addMessage(job.draftId, 'assistant', 'error', llmUserMessage(e, "concevoir l'agent", 'conversation'), { retry: info.retry, cause: info.kind, phase, log });
    return;
  }
  throw e;
}

async function analyze(job: Job): Promise<void> {
  const { draftId, user } = job;
  const d = draftRow(draftId)!;
  const all = listMessages(draftId);
  const thread = sinceLastCreation(all);
  const last = [...thread].reverse().find((m) => m.role === 'user' && m.kind === 'message');
  if (!last) throw new UserError('Rien à analyser : écrivez votre demande.');
  const history: DesignTurn[] = thread
    .slice(0, thread.lastIndexOf(last))
    .filter((m) => ['message', 'questions', 'proposal', 'answer', 'refused'].includes(m.kind))
    .slice(-30)
    .map((m) => ({ role: m.role, text: turnText(m).slice(0, 8000), questions: m.kind === 'questions' }));
  const rounds = history.filter((t) => t.questions).length;
  // Fiche de départ : la dernière proposition (pas encore validée), sinon la version enregistrée de l'agent.
  const pending = proposalBefore(thread);
  const agent = d.agent_id ? getAgent(d.agent_id) : undefined;
  const current: AgentSpec | null = pending?.spec ?? (agent ? agentSpec(agent.id) : null);

  job.start("Lecture de ce que la Forge ouvre aux agents");
  const catalog = agentCatalog(user);
  job.end('done', [
    `${plural(catalog.operations.filter((o) => o.available).length, 'service')} et ${plural(catalog.stores.length, 'espace')} de stockage accessibles.`,
    current ? `Fiche de départ : ${pending ? 'la dernière proposition' : `version ${agent!.current_version}`}.` : 'Nouvel agent.',
  ]);

  let provider: LlmProvider;
  try {
    provider = await providerForUser(user.id, 'analysis');
  } catch (e) {
    return llmFailed(job, e, 'analyze');
  }
  // Agents existants proches : une fois, à la première analyse d'un nouvel agent (comme pour les applications).
  const similar = !d.agent_id && !history.length && !all.some((m) => m.kind === 'similar') ? await searchSimilar(job, last.text) : [];
  const attached = await readFiles(job, provider);
  const request = (block: string | null, problem: string) => {
    const req = designRequest({ catalog, current, history, message: last.text, rounds, dataBlock: block, similar });
    if (!problem) return req;
    return { ...req, messages: [{ role: 'user' as const, content: `${req.messages[0].content}${renderPrompt('agent.conception', 'correction', { probleme: problem })}` }] };
  };
  const send = async (problem: string): Promise<LlmResponse> => {
    const call = () => callLlm(provider, { ...request(attached?.current.dataBlock ?? null, problem), ...(attached ? { attachments: attached.current.attachments } : {}) }, undefined, user.id, undefined, d.agent_id ?? undefined);
    try {
      return await call();
    } catch (e) {
      // Fichiers refusés par le modèle (format, longueur) : nouvel essai avec leur résumé.
      if (!attached || attached.current.mode !== 'full' || !(e instanceof LlmError)) throw e;
      attached.current = profileOnly(attached.profiles);
      return call();
    }
  };

  let answer: z.infer<typeof DesignAnswer> | null = null;
  let spec: AgentSpec | null = null;
  let problem = '';
  for (let attempt = 1; attempt <= 2 && !spec && !answer; attempt++) {
    job.start(attempt === 1 ? "Analyse de votre demande par l'IA" : "Nouvel essai de l'IA (réponse précédente inexploitable)", { estimateMs: estimate('agent_design', provider.model) });
    let res: LlmResponse;
    try {
      res = await send(problem);
    } catch (e) {
      return llmFailed(job, e, 'analyze');
    }
    job.check();
    try {
      const a = DesignAnswer.parse(parseJsonObject(res.text));
      if (a.status === 'proposal' || (a.status === 'questions' && (!a.questions.length || rounds >= MAX_DESIGN_ROUNDS))) {
        const parsed = AgentSpecSchema.safeParse(a.spec);
        if (!parsed.success) throw new Error(`fiche invalide : ${parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.')} ${i.message}`).join(' ; ')}`);
        spec = parsed.data;
        answer = { ...a, status: 'proposal' };
      } else answer = a;
      job.end('done');
    } catch (e) {
      problem = res.truncated ? 'réponse coupée, trop longue' : (e as Error).message.slice(0, 200);
      job.end('failed', [res.truncated ? 'Réponse coupée (trop longue).' : "Réponse de l'IA inexploitable."]);
    }
  }
  if (!answer) {
    addMessage(draftId, 'assistant', 'error', "L'IA n'a pas répondu dans le format attendu, deux fois de suite. Relancez ; si le problème persiste, choisissez un autre modèle dans vos préférences.", {
      retry: true,
      phase: 'analyze',
      log: finalLog(draftId),
    });
    return;
  }

  // Le résultat de l'analyse, présenté tout de suite, ou mis de côté le temps de regarder les agents similaires.
  let outcome: Outcome;
  if (answer.status === 'proposal' && spec) {
    job.start('Contrôle de la proposition par la Forge (sans IA)');
    const restricted = restrictToCatalog(spec, catalog);
    const issues = verifySpec(restricted.spec, user);
    const trust = trustScore(restricted.spec, { model: catalog.model, audience: agent?.visibility });
    job.end(issues.some((i) => i.level === 'error') ? 'warning' : 'done', [
      ...restricted.removed.map((r) => `Retiré : ${r}`),
      `Score de confiance : ${trust.score}/100.`,
    ]);
    outcome = {
      kind: 'proposal',
      text: answer.summary || 'Voici la fiche proposée.',
      data: {
        spec: restricted.spec,
        summary: answer.summary,
        changes: current ? answer.changes : [],
        baseVersion: agent?.current_version ?? null,
        issues,
        trust,
        removed: restricted.removed,
        // Workflows et applications que cette version casserait : affichés dans la proposition, avant de valider.
        ...(agent ? { impact: agentImpact(agent.id, agentSpec(agent.id), restricted.spec) } : {}),
        // Cas d'essai proposés par l'IA (d'après les fichiers d'exemple) : enregistrés à la création, puis rejoués.
        cases: usableCases(answer.cases ?? [], restricted.spec, fileRows(draftId).map((f) => f.name)),
      },
    };
  } else if (answer.status === 'questions') {
    outcome = {
      kind: 'questions',
      text: answer.message || 'Quelques précisions avant de commencer :',
      data: { questions: answer.questions.map((q, i) => ({ id: q.id ?? `q${i + 1}`, question: q.question, choices: q.choices })) },
    };
  } else outcome = { kind: answer.status, text: answer.message || "Je n'ai pas de réponse à proposer. Pouvez-vous préciser ?", data: {} };
  const log = finalLog(draftId);
  if (!proposeSimilar(draftId, user, similar, answer.similar ?? [], outcome, log)) addMessage(draftId, 'assistant', outcome.kind, outcome.text, { ...outcome.data, log });
  audit(user.id, `agent.assistant.${answer.status}`, 'agent', d.agent_id ?? draftId);
}

// ------------------------------------------------------------------ Agents similaires

interface Outcome {
  kind: 'proposal' | 'questions' | 'answer' | 'refused';
  text: string;
  data: Record<string, unknown>;
}

async function searchSimilar(job: Job, request: string): Promise<SimilarAgentCandidate[]> {
  job.start('Recherche d’agents existants proches de votre demande');
  try {
    const r = await findSimilarAgents(job.user, request);
    job.end('done', [r.candidates.length ? `${plural(r.candidates.length, 'agent')} à examiner` : 'Aucun agent proche']);
    return r.candidates;
  } catch (e) {
    if (e instanceof Cancelled) throw e;
    job.end('done', ['Recherche indisponible : la conception continue sans elle.']);
    audit(job.user.id, 'agent.assistant.similar-error', 'agent-draft', job.draftId, { error: (e as Error).message });
    return [];
  }
}

/** Message « agents similaires » : seulement ceux que l'IA a retenus PARMI les candidats ; le résultat attend à côté. */
function proposeSimilar(draftId: string, user: User, candidates: SimilarAgentCandidate[], chosen: { id: string; why: string; difference: string }[], next: Outcome, log: ProgressStep[]): boolean {
  const ids = new Set(candidates.map((c) => c.id));
  const seen = new Set<string>();
  const agents = chosen
    .filter((c) => ids.has(c.id) && !seen.has(c.id) && seen.add(c.id))
    .slice(0, SIMILAR_AGENTS_MAX)
    .map((c) => similarAgentView(c.id, user, c.why, c.difference))
    .filter((a): a is NonNullable<typeof a> => a !== null);
  if (candidates.length) audit(user.id, 'agent.assistant.similar', 'agent-draft', draftId, { candidates: candidates.map((c) => c.id), proposed: agents.map((a) => a.id) });
  if (!agents.length) return false;
  addMessage(
    draftId,
    'assistant',
    'similar',
    agents.length === 1 ? 'Un agent existant répond peut-être déjà à votre besoin :' : 'Des agents existants répondent peut-être déjà à votre besoin :',
    { agents, next, log },
  );
  return true;
}

/** Agents similaires en attente d'une réponse (dernier message, sans « créer quand même »). */
function pendingSimilar(draftId: string): DraftMessage | null {
  const last = listMessages(draftId).at(-1);
  return last?.kind === 'similar' && !(last.data?.choices as { choice: string }[] | undefined)?.some((c) => c.choice === 'dismiss') ? last : null;
}

export type SimilarAgentChoice = 'open' | 'doc' | 'dismiss';

/** Choix devant les agents similaires (audit) ; « créer quand même » présente le résultat mis de côté. */
export function similarAgentChoice(draftId: string, user: User, choice: SimilarAgentChoice, agentId?: string): void {
  const d = ownDraft(draftId, user);
  const msg = [...listMessages(d.id)].reverse().find((m) => m.kind === 'similar');
  if (!msg) throw new UserError('Aucun agent similaire proposé.', 404);
  const data = msg.data ?? {};
  if (choice !== 'dismiss' && !((data.agents as { id: string }[] | undefined) ?? []).some((a) => a.id === agentId)) throw new UserError('Agent non proposé.', 404);
  const waiting = pendingSimilar(d.id)?.id === msg.id;
  data.choices = [...((data.choices as unknown[]) ?? []), { choice, ...(agentId && choice !== 'dismiss' ? { agentId } : {}), at: new Date().toISOString() }];
  run('UPDATE agent_draft_messages SET data = ? WHERE id = ?', [JSON.stringify(data), msg.id]);
  audit(user.id, 'agent.assistant.similar-choice', 'agent-draft', d.id, { choice, agentId });
  if (choice === 'dismiss' && waiting) {
    const next = data.next as Outcome | undefined;
    if (next) addMessage(d.id, 'assistant', next.kind, next.text, next.data);
  }
}

// ------------------------------------------------------------------ 2. Création et contrôles de sécurité

export interface SafetyCheck {
  title: string;
  ok: boolean;
  detail?: string;
}

/** Secrets écrits dans les consignes (mot de passe, clé) : jamais dans une fiche, que d'autres peuvent lire. */
const SECRET = /(mot de passe|password|passwd|api[_ -]?key|secret|token)\s*[:=]\s*\S{6,}|\b(sk|pk|ghp|xox[bp])-[A-Za-z0-9_-]{12,}/i;

async function build(job: Job): Promise<void> {
  const { draftId, user } = job;
  const d = draftRow(draftId)!;
  const proposal = proposalBefore(listMessages(draftId));
  if (!proposal) throw new UserError('La proposition à créer est introuvable : décrivez à nouveau votre demande.');

  job.start('Vérification de la fiche (format, limites)');
  const parsed = AgentSpecSchema.safeParse(proposal.spec);
  if (!parsed.success) throw new UserError("La fiche proposée n'est plus valide : demandez une nouvelle proposition.");
  job.end('done');

  job.start('Contrôles de sécurité (sans IA)');
  const catalog = agentCatalog(user);
  const { spec, removed } = restrictToCatalog(parsed.data, catalog);
  const issues = verifySpec(spec, user);
  const errors = issues.filter((i) => i.level === 'error');
  const agent = d.agent_id ? getAgent(d.agent_id) : undefined;
  const trust = trustScore(spec, { model: catalog.model, audience: agent?.visibility });
  const writes = spec.tools.filter((t) => t.kind === 'store' && t.access === 'read_write').length;
  const safety: SafetyCheck[] = [
    { title: "Accès limités à ce que la Forge ouvre aux agents", ok: true, detail: removed.length ? `Retiré : ${removed.join(' ')}` : `${plural(spec.tools.length, 'accès')} aux données, tous ouverts.` },
    { title: 'Modifications de données confirmées par l’utilisateur', ok: spec.confirmWrites, detail: writes ? `${plural(writes, 'espace')} en modification, chaque écriture confirmée.` : 'Aucune modification de données.' },
    { title: 'Services et espaces accessibles avec vos droits', ok: errors.length === 0, detail: errors.map((e) => e.message).join(' ') || undefined },
    { title: 'Aucun mot de passe ni clé dans les consignes', ok: !SECRET.test(`${spec.instructions}\n${spec.welcome ?? ''}`) },
    { title: `Score de confiance : ${trust.score}/100`, ok: trust.level !== 'red', detail: trust.level === 'red' ? 'Confiance faible : l’agent reste privé tant que le score n’est pas relevé.' : undefined },
  ];
  const blocking = safety.filter((c, i) => !c.ok && i < 4);
  job.end(blocking.length ? 'failed' : 'done', safety.map((c) => `${c.ok ? '✓' : '✗'} ${c.title}${c.detail ? ` — ${c.detail}` : ''}`));
  if (blocking.length) {
    addMessage(draftId, 'assistant', 'error', `La Forge refuse cette fiche : ${blocking.map((c) => c.title.toLowerCase()).join(' ; ')}. Demandez une correction ci-dessous.`, {
      retry: false,
      phase: 'build',
      safety,
      log: finalLog(draftId),
    });
    return;
  }

  let agentId: string;
  let version: number;
  if (agent) {
    job.start(`Enregistrement de la version ${agent.current_version + 1}`);
    const a = editableAgent(agent.id, user);
    if (proposal.baseVersion !== null && proposal.baseVersion !== a.current_version)
      throw new UserError(`L'agent a été modifié entre-temps (version ${a.current_version}) : demandez une nouvelle proposition.`);
    version = saveAgent(a, user, spec, a.current_version, (proposal.summary || 'Modification avec l’assistant').slice(0, 200));
    scheduleAgentDocs(a.id, version, user.id);
    agentId = a.id;
    audit(user.id, 'agent.update', 'agent', a.id, { version, assistant: true });
  } else {
    job.start("Création de l'agent");
    agentId = createAgent(user, spec, 'Création avec l’assistant');
    scheduleAgentDocs(agentId, 1, user.id);
    version = 1;
    run('UPDATE agent_drafts SET agent_id = ? WHERE id = ?', [agentId, draftId]);
    // Coût de conception : les appels de l'assistant faits avant la création reviennent au nouvel agent.
    run("UPDATE llm_calls SET agent_id = ? WHERE agent_id IS NULL AND purpose = 'agent_design' AND user_id = ? AND at >= (SELECT created_at FROM agent_drafts WHERE id = ?)", [agentId, user.id, draftId]);
    audit(user.id, 'agent.create', 'agent', agentId, { assistant: true });
  }
  job.end('done');

  // Essais : les cas proposés (fichiers d'exemple compris) deviennent les contrôles de l'agent, rejoués aussitôt, avec
  // les attaques de la Forge : une étape par cas et par attaque, visible pendant qu'elle se joue.
  let trial: { passed: number; total: number; lines: { kind: 'case' | 'attack'; title: string; ok: boolean; detail: string; infra?: boolean }[] } | null = null;
  if (proposal.cases.length) {
    const saved = getAgent(agentId)!;
    const files = fileRows(draftId);
    for (const c of proposal.cases) {
      const f = c.file ? files.find((x) => x.name === c.file) : undefined;
      try {
        addCase(saved, user, { title: c.title, usage: c.usage, input: c.input, message: c.message, expect: c.expect, contains: c.contains, expected: c.expected }, f ? [{ name: f.name, data: readFileSync(f.path) }] : []);
      } catch {
        /* cas devenu invalide (limite, fichier) : ignoré, l'utilisateur pourra en ajouter */
      }
    }
    try {
      startChecks(saved, user, {
        start: (kind, title) => job.start(kind === 'case' ? `Essai : ${title}` : `Attaque : ${title}`, { estimateMs: kind === 'case' ? 15_000 : 6_000 }),
        end: (l) => job.end(l.ok ? 'done' : l.infra ? 'warning' : 'failed', [l.detail]),
      });
      await pendingChecks(agentId);
      const r = checkState(agentId).report;
      const lines = r?.lines ?? [];
      trial = { passed: lines.filter((l) => l.ok).length, total: lines.length, lines: lines.map((l) => ({ kind: l.kind, title: l.title, ok: l.ok, detail: l.detail, ...(l.infra ? { infra: true } : {}) })) };
    } catch (e) {
      if (e instanceof Cancelled) throw e;
      job.start('Essais de l’agent');
      job.end('warning', [`Essais non joués : ${(e as Error).message}`]);
    }
  }
  // Message fidèle aux essais : contrôles de sécurité de la fiche passés, mais essais et attaques réussis, ratés ou non joués.
  const ran = trial?.lines ?? [];
  const failed = ran.filter((l) => !l.ok && !l.infra).length;
  const skipped = ran.filter((l) => !l.ok && l.infra);
  const skippedWhy = skipped[0]?.detail.replace(/^(Attaque non jouée|Non joué) : /, '');
  const trialText = !trial
    ? ''
    : skipped.length === ran.length
      ? ` Ses essais n'ont pas pu être joués : ${skippedWhy}`
      : failed || skipped.length
        ? ` Essais et attaques : ${trial.passed} sur ${trial.total} réussis${failed ? `, ${failed} à revoir` : ''}${skipped.length ? `, ${skipped.length} non joués (${skippedWhy})` : ''}.`
        : ` Ses ${trial.total} essais et attaques sont réussis.`;
  addMessage(
    draftId,
    'assistant',
    'created',
    agent
      ? `Version ${version} enregistrée.${trialText} Essayez-la au centre de la page. Sa documentation et sa fiche sont rédigées en arrière-plan.`
      : `L'agent « ${spec.name} » est créé ; sa fiche a passé les contrôles de sécurité.${trialText} Essayez-le, puis intégrez-le à une application ou partagez-le. Sa documentation et sa fiche technico-fonctionnelle sont rédigées en arrière-plan (onglet « Documentation »).`,
    { agentId, version, safety, trust: { score: trust.score, level: trust.level, factors: trust.factors }, ...(trial ? { trial } : {}), log: finalLog(draftId) },
  );
}
