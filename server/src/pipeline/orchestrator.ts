/**
 * Orchestrateur du pipeline de génération :
 * cadrage → clarification → reformulation → génération → contrôles (+ boucle de correction) → aperçu → publication.
 * Indépendant du type d'outil : toute la partie spécifique est déléguée au module générateur.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { z } from 'zod';
import { audit } from '../core/audit.ts';
import type { User } from '../core/auth.ts';
import { dataDir, getAppConfig } from '../core/config.ts';
import { all, json, one, run, tx } from '../core/db.ts';
import { currentDependencies, findDependency, type DependenciesDoc } from '../core/dependencies.ts';
import { currentPolicy, resolveRules, type PolicyDoc, type RuleSet } from '../core/policy.ts';
import { currentSkill, type Skill } from '../core/skills.ts';
import { allowedCapabilities, extractCapabilities, isEmpty, type Capabilities } from '../core/capabilities.ts';
import { allowedOperations, describeOperation } from '../core/connectors.ts';
import { refusalMessage, userReport } from '../core/reportView.ts';
import { InfraError } from '../checks/runtime.ts';
import { summarize, type BeforeAfter, type CheckReport, type CheckResult } from '../checks/types.ts';
import { callLlm, providerForUser, reviewProviderForUser } from '../llm/gateway.ts';
import { LlmConfigError, LlmError, type LlmProvider, type LlmRequest, type LlmResponse } from '../llm/types.ts';
import { classifyLlmError, llmUserMessage, providerDetail, type LlmSituation } from '../llm/explain.ts';
import { findCard, getModule } from '../modules/registry.ts';
import {
  PackagingError,
  type Draft,
  type DraftManifest,
  type GenerationContext,
  type GeneratorModule,
  type PackagedArtifact,
  type Plan,
  type QA,
  type SampleFile,
} from '../modules/types.ts';
import { buildDescribeRequest, decodeImport, fallbackPlan, IMPORT_EXTENSIONS, IMPORT_MAX_BYTES, parseDescription, prepareImport } from './importer.ts';
import { canEdit, canView, getTool } from '../catalog/access.ts';
import { buildAnalyzeRequest, buildAnswerRequest, buildReviewRequest } from './prompts.ts';
import { isTable, profileFile, type FileProfile } from './profile.ts';
import { prepareFiles, profileOnly, type SharedFiles } from './sharing.ts';

export class UserError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

interface SessionRow {
  id: string;
  user_id: number;
  module_id: string;
  card_id: string;
  skill_id: string;
  status: string;
  progress: string | null;
  description: string;
  answers: string | null;
  questions: string | null;
  plan: string | null;
  refusal: string | null;
  profiles: string | null;
  sample_files: string | null;
  files_shared: string | null;
  base_tool_id: string | null;
  mode: 'new' | 'version' | 'duplicate' | 'import';
  final_attempt_id: number | null;
  base_attempt_id: number | null;
  import_source: string | null;
  pending_message: string | null;
  user_message: string | null;
  skill_version: number | null;
  policy_version: number | null;
  deps_version: number | null;
  error_detail: string | null;
  created_at: string;
}

export interface AttemptRow {
  id: number;
  session_id: string;
  attempt: number;
  provider: string | null;
  model: string | null;
  draft: string | null;
  manifest: string | null;
  artifact: string | null;
  sha256: string | null;
  report: string | null;
  status: string;
  before_after: string | null;
  error: string | null;
  created_at: string;
}

/** Phase d'un traitement en arrière-plan (pour le relancer après un arrêt). */
type Phase = 'analyze' | 'generate' | 'import';

/**
 * Traitements en cours. Chacun porte un jeton : l'arrêt demandé par l'utilisateur retire le jeton, et toute
 * écriture ultérieure du traitement abandonné (réponse tardive de l'IA, fin d'un test…) est ignorée.
 */
const jobs = new Map<string, { token: number; phase: Phase }>();
const promises = new Map<string, Promise<void>>();
const runContext = new AsyncLocalStorage<{ id: string; token: number }>();
let tokenSeq = 0;

class Cancelled extends Error {}

/** Lève Cancelled si le traitement courant a été arrêté (sans effet hors traitement en arrière-plan). */
function checkpoint(id: string) {
  const ctx = runContext.getStore();
  if (ctx && ctx.id === id && jobs.get(id)?.token !== ctx.token) throw new Cancelled();
}

/** Attendre la fin du traitement en arrière-plan d'une session (tests), y compris un traitement arrêté. */
export function pendingJob(id: string): Promise<void> {
  return promises.get(id) ?? Promise.resolve();
}

function background(id: string, phase: Phase, fn: () => Promise<void>) {
  const token = ++tokenSeq;
  jobs.set(id, { token, phase });
  const p = runContext
    .run({ id, token }, () =>
      fn().catch((e) => {
        if (e instanceof Cancelled || jobs.get(id)?.token !== token) return;
        console.error(`[session ${id}]`, e);
        setStatus(id, 'error', { user_message: "Une erreur inattendue s'est produite. Vous pouvez réessayer.", error_detail: String((e as Error).stack ?? e) });
      }),
    )
    .finally(() => {
      if (jobs.get(id)?.token === token) jobs.delete(id);
      if (promises.get(id) === p) promises.delete(id);
    });
  promises.set(id, p);
}

function getSession(id: string): SessionRow {
  const s = one<SessionRow>('SELECT * FROM gen_sessions WHERE id = ?', [id]);
  if (!s) throw new UserError('Demande introuvable', 404);
  return s;
}

function ownSession(id: string, user: User): SessionRow {
  const s = getSession(id);
  if (s.user_id !== user.id && user.role !== 'admin') throw new UserError('Demande introuvable', 404);
  return s;
}

// ------------------------------------------------------------------ Fil de conversation

export type MessageRole = 'user' | 'assistant' | 'event';

export interface MessageRow {
  id: number;
  session_id: string;
  role: MessageRole;
  kind: string;
  text: string;
  data: string | null;
  created_at: string;
}

function addMessage(sessionId: string, role: MessageRole, kind: string, text: string, data?: unknown) {
  checkpoint(sessionId);
  run('INSERT INTO session_messages (session_id, role, kind, text, data) VALUES (?, ?, ?, ?, ?)', [
    sessionId,
    role,
    kind,
    text,
    data === undefined ? null : JSON.stringify(data),
  ]);
}

/** Les erreurs de traitement apparaissent aussi dans la conversation. */
const STATUS_MESSAGES: Record<string, string> = { error: 'error', failed: 'failed', refused: 'refused' };

function setStatus(id: string, status: string, fields: Record<string, string | number | null> = {}, messageData?: Record<string, unknown>) {
  checkpoint(id);
  const kind = STATUS_MESSAGES[status];
  if (kind && typeof fields.user_message === 'string') {
    // Une étape encore ouverte est marquée en échec ; le journal accompagne le message.
    if (status !== 'refused') endStep(id, 'failed');
    const log = readLog(id);
    const data = { ...(log.length && status !== 'refused' ? { log } : {}), ...messageData };
    addMessage(id, 'assistant', kind, fields.user_message, Object.keys(data).length ? data : undefined);
  }
  const keys = Object.keys(fields);
  run(`UPDATE gen_sessions SET status = ?, updated_at = datetime('now')${keys.map((k) => `, ${k} = ?`).join('')} WHERE id = ?`, [
    status,
    ...keys.map((k) => fields[k]),
    id,
  ]);
}

/**
 * Échec d'un appel au service d'IA : message explicite (cause, et s'il est utile de relancer).
 * `phase` permet le bouton « Relancer » quand l'erreur est passagère.
 */
function llmFailed(id: string, e: unknown, action: string, situation: LlmSituation, phase: Phase) {
  const info = classifyLlmError(e);
  setStatus(id, 'error', { progress: null, user_message: llmUserMessage(e, action, situation), error_detail: (e as Error)?.message ?? String(e) }, { phase, retry: info.retry, cause: info.kind });
}

function progress(id: string, text: string) {
  checkpoint(id);
  run("UPDATE gen_sessions SET progress = ?, updated_at = datetime('now') WHERE id = ?", [text, id]);
}

// ------------------------------------------------------------------ Journal d'avancement

export interface ProgressStep {
  label: string;
  state: 'running' | 'done' | 'failed' | 'warning' | 'skipped';
  startedAt: number;
  endedAt?: number;
  /** Durée habituelle de l'étape (moyenne des derniers appels au même modèle). */
  estimateMs?: number;
  /** Regroupement (« Essai 2 ») et commentaires affichés sous l'étape. */
  group?: string;
  details?: string[];
}

function readLog(id: string): ProgressStep[] {
  return json.parse<ProgressStep[]>(one<{ progress_log: string | null }>('SELECT progress_log FROM gen_sessions WHERE id = ?', [id])?.progress_log, []);
}

function writeLog(id: string, log: ProgressStep[]) {
  checkpoint(id);
  run('UPDATE gen_sessions SET progress_log = ? WHERE id = ?', [JSON.stringify(log), id]);
}

function resetLog(id: string) {
  checkpoint(id);
  run('UPDATE gen_sessions SET progress_log = NULL WHERE id = ?', [id]);
}

/** Ouvre une étape (et clôt celle en cours). */
function startStep(id: string, label: string, opts: { estimateMs?: number; group?: string; details?: string[] } = {}) {
  const log = readLog(id);
  const now = Date.now();
  for (const st of log) if (st.state === 'running') Object.assign(st, { state: 'done', endedAt: now });
  log.push({ label, state: 'running', startedAt: now, ...opts });
  writeLog(id, log);
  progress(id, `${label}…`);
}

/** Clôt l'étape en cours, avec d'éventuels commentaires. */
function endStep(id: string, state: ProgressStep['state'] = 'done', details?: string[]) {
  const log = readLog(id);
  const st = [...log].reverse().find((x) => x.state === 'running');
  if (!st) return;
  st.state = state;
  st.endedAt = Date.now();
  if (details?.length) st.details = [...(st.details ?? []), ...details];
  writeLog(id, log);
}

/** Durée moyenne des 10 derniers appels réussis pour cet usage et ce modèle. */
function estimate(purpose: string, model: string | undefined): number | undefined {
  if (!model) return undefined;
  const r = one<{ avg: number | null; n: number }>(
    `SELECT AVG(duration_ms) AS avg, COUNT(*) AS n FROM (
       SELECT duration_ms FROM llm_calls WHERE purpose = ? AND model = ? AND ok = 1 ORDER BY id DESC LIMIT 10)`,
    [purpose, model],
  );
  return r?.avg && r.n >= 1 ? Math.round(r.avg) : undefined;
}

function failureLines(results: CheckResult[]): string[] {
  return results
    .filter((r) => r.verdict === 'fail' && r.severity === 'blocking')
    .map((r) => (r.userMessage && r.userMessage !== r.title ? `${r.title} — ${r.userMessage}` : r.title));
}

/** Problèmes bloquants décrits sur le code de l'utilisateur (outil importé) : règle et premier constat. */
function codeFailureLines(results: CheckResult[]): string[] {
  return results
    .filter((r) => r.verdict === 'fail' && r.severity === 'blocking')
    .map((r) => {
      const f = r.findings[0];
      const more = r.findings.length > 1 ? ` (et ${r.findings.length - 1} autre${r.findings.length > 2 ? 's' : ''})` : '';
      return f ? `${r.title} : ${f.message}${f.location ? `, ${f.location}` : ''}${more}` : r.title;
    });
}

function plural(n: number, word: string) {
  return `${n} ${word}${n > 1 ? 's' : ''}`;
}

function samplesDir(id: string) {
  return resolve(dataDir(), 'tmp', id);
}

function loadSamples(s: SessionRow): SampleFile[] {
  return json.parse<{ name: string; path: string }[]>(s.sample_files, []).flatMap((f) => (existsSync(f.path) ? [{ name: f.name, data: readFileSync(f.path) }] : []));
}

/** Fichiers d'exemple dans l'ordre des profils (undefined si purgé). */
function loadSampleSlots(s: SessionRow): (SampleFile | undefined)[] {
  return json.parse<{ name: string; path: string }[]>(s.sample_files, []).map((f) => (existsSync(f.path) ? { name: f.name, data: readFileSync(f.path) } : undefined));
}

/**
 * Appel au modèle avec les fichiers d'exemple : contenu complet si le modèle sait lire des fichiers,
 * sinon profil seul. Si l'envoi complet échoue (format refusé, contexte trop long…), on réessaie une fois avec le profil.
 */
async function callWithFiles(id: string, provider: LlmProvider, files: { current: SharedFiles }, make: (dataBlock: string) => LlmRequest, profiles: FileProfile[]): Promise<LlmResponse> {
  const send = () => callLlm(provider, { ...make(files.current.dataBlock), attachments: files.current.attachments }, id);
  run('UPDATE gen_sessions SET files_shared = ? WHERE id = ?', [profiles.length ? files.current.mode : null, id]);
  try {
    return await send();
  } catch (e) {
    if (files.current.mode !== 'full' || e instanceof LlmConfigError) throw e;
    files.current = profileOnly(profiles);
    run('UPDATE gen_sessions SET files_shared = ? WHERE id = ?', ['profile-fallback', id]);
    return send();
  }
}

function deleteSamples(id: string) {
  rmSync(samplesDir(id), { recursive: true, force: true });
}

/**
 * Suppression des fichiers d'exemple oubliés (au démarrage). Ceux d'un brouillon (demande ni publiée ni abandonnée)
 * sont gardés plus longtemps, pour pouvoir le reprendre ou le relancer.
 */
export function cleanupSamples(maxAgeHours = 24, draftMaxAgeDays = 30) {
  const root = resolve(dataDir(), 'tmp');
  if (!existsSync(root)) return;
  for (const d of readdirSync(root)) {
    const p = resolve(root, d);
    const draft = one(`SELECT 1 FROM gen_sessions WHERE id = ? AND status NOT IN ${DRAFT_EXCLUDED}`, [d]);
    const maxMs = draft ? draftMaxAgeDays * 86_400_000 : maxAgeHours * 3600_000;
    if (Date.now() - statSync(p).mtimeMs > maxMs) rmSync(p, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------ 1. Cadrage

export function createSession(args: {
  user: User;
  cardId: string;
  description: string;
  files: SampleFile[];
  baseToolId?: string;
  mode?: 'new' | 'version' | 'duplicate';
}): string {
  const { module, card } = findCard(args.cardId);
  const cfg = getAppConfig().uploads;
  const description = args.description.trim();
  if (description.length < 5) throw new UserError('Décrivez en quelques mots ce que doit faire l\'outil.');
  if (description.length > 4000) throw new UserError('La description est trop longue (4 000 caractères maximum).');
  if (args.files.length > cfg.maxFiles) throw new UserError(`Vous pouvez joindre au maximum ${cfg.maxFiles} fichiers.`);
  if (module.manifest.inputs.filesRequired && !args.files.length) throw new UserError('Joignez au moins un fichier d\'exemple.');
  const accepted = module.manifest.inputs.acceptedFiles;
  for (const f of args.files) {
    if (!accepted.includes(extname(f.name).toLowerCase()))
      throw new UserError(`Le fichier « ${f.name} » n'est pas accepté. Formats possibles : ${accepted.join(', ')}.`);
    if (f.data.length > cfg.maxFileMb * 1024 * 1024) throw new UserError(`Le fichier « ${f.name} » dépasse ${cfg.maxFileMb} Mo.`);
  }
  const mode = args.mode ?? 'new';
  if (args.baseToolId) {
    const tool = getTool(args.baseToolId);
    if (!tool || !canView(tool, args.user)) throw new UserError('Outil introuvable', 404);
    if (mode === 'version' && !canEdit(tool, args.user)) throw new UserError('Seul le propriétaire peut créer une nouvelle version.', 403);
  }

  // Profilage local : seul envoi au modèle s'il ne sait pas lire de fichiers (voir sharing.ts).
  const profiles: FileProfile[] = [];
  for (const f of args.files) {
    try {
      profiles.push(profileFile(f.data, f.name));
    } catch {
      throw new UserError(`Le fichier « ${f.name} » n'a pas pu être lu. Vérifiez qu'il n'est pas endommagé ni protégé par un mot de passe.`);
    }
  }

  const id = randomBytes(9).toString('base64url');
  const dir = samplesDir(id);
  const stored = args.files.map((f, i) => {
    mkdirSync(dir, { recursive: true });
    const path = resolve(dir, `${i}${extname(f.name).toLowerCase()}`);
    writeFileSync(path, f.data);
    return { name: f.name.replace(/[^\w.\- ()À-ÿ]/g, '_'), path };
  });

  run(
    `INSERT INTO gen_sessions (id, user_id, module_id, card_id, skill_id, status, progress, description, profiles, sample_files, base_tool_id, mode)
     VALUES (?, ?, ?, ?, ?, 'analyzing', ?, ?, ?, ?, ?, ?)`,
    [id, args.user.id, module.manifest.id, card.id, card.skill, 'Analyse de votre demande…', description, JSON.stringify(profiles), JSON.stringify(stored), args.baseToolId ?? null, mode],
  );
  addMessage(id, 'user', 'request', description, args.files.length ? { files: stored.map((f) => f.name) } : undefined);
  audit(args.user.id, 'session.create', 'session', id, { card: card.id, files: args.files.map((f) => f.name), mode, baseToolId: args.baseToolId });
  background(id, 'analyze', () => analyze(id));
  return id;
}

// ------------------------------------------------------------------ 2-3. Clarification et reformulation

const AnalyzeSchema = z.object({
  status: z.enum(['questions', 'plan', 'refused', 'answer']),
  questions: z
    .array(
      z.object({
        id: z.string().default(''),
        question: z.string(),
        choices: z.array(z.string()).default([]),
        allowFreeText: z.boolean().default(true),
      }),
    )
    .optional(),
  plan: z
    .object({
      title: z.string().default(''),
      summary: z.string(),
      steps: z.array(z.string()).default([]),
      toolName: z.string(),
      toolDescription: z.string().default(''),
    })
    .optional(),
  refusal: z.object({ reason: z.string().default('hors-cadre'), message: z.string() }).optional(),
});

export function parseJsonObject(text: string): unknown {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error('Aucun objet JSON dans la réponse');
  // Les LLM écrivent souvent "champ": null pour un champ absent : on le traite comme non renseigné.
  return JSON.parse(text.slice(start, end + 1), (_k, v: unknown) => (v === null ? undefined : v));
}

function baseToolSummary(s: SessionRow): string | undefined {
  if (!s.base_tool_id) return undefined;
  const t = getTool(s.base_tool_id);
  if (!t) return undefined;
  const v = one<{ prompt: string }>('SELECT prompt FROM tool_versions WHERE tool_id = ? AND version = ?', [t.id, t.current_version]);
  const prompt = json.parse<{ plan?: Plan }>(v?.prompt, {});
  return `${t.name} : ${t.description}${prompt.plan ? `\nCe que fait la version actuelle : ${prompt.plan.summary}` : ''}`;
}

/**
 * Message de la conversation en attente d'analyse. Il n'est appliqué à la demande (description, version de départ)
 * que si l'analyse y voit une modification ; une simple question reçoit une réponse et laisse tout en l'état.
 */
interface PendingMessage {
  text: string;
  /** Demande complétée par ce message, si c'est une modification. */
  description: string;
  baseAttempt: number | null;
  /** État de la session avant le message, rétabli après une réponse. */
  prevStatus: string;
}

async function analyze(id: string): Promise<void> {
  const s = getSession(id);
  const { card } = findCard(s.card_id);
  const skill = currentSkill(s.skill_id).content;
  const pending = json.parse<PendingMessage | null>(s.pending_message, null);
  const answers = pending ? [] : json.parse<QA[]>(s.answers, []);
  const profiles = json.parse<FileProfile[]>(s.profiles, []);
  const make = (dataBlock: string) =>
    buildAnalyzeRequest({
      cardTitle: card.title,
      skill,
      description: pending?.description ?? s.description,
      answers,
      dataBlock,
      mustPlan: answers.length > 0,
      baseToolSummary: baseToolSummary(s),
      lastMessage: pending?.text,
    });
  let parsed: z.infer<typeof AnalyzeSchema>;
  resetLog(id);
  try {
    const provider = providerForUser(s.user_id);
    if (profiles.length) startStep(id, `Lecture de vos fichiers d'exemple (${plural(profiles.length, 'fichier')})`);
    const files = { current: await prepareFiles(provider, profiles, loadSampleSlots(s)) };
    if (profiles.length) endStep(id, 'done', [files.current.mode === 'full' ? "Le modèle sait lire les fichiers : ils lui sont transmis." : 'Seul un résumé (structure, quelques lignes) est transmis au modèle.']);
    startStep(id, answers.length ? "Prise en compte de vos réponses par l'IA" : pending ? "Analyse de votre message par l'IA" : "Analyse de votre demande par l'IA", {
      estimateMs: estimate('analyze', provider.model),
    });
    const res = await callWithFiles(id, provider, files, make, profiles);
    parsed = AnalyzeSchema.parse(parseJsonObject(res.text));
    endStep(id, 'done');
  } catch (e) {
    if (e instanceof Cancelled) throw e;
    if (e instanceof LlmError) llmFailed(id, e, 'analyser votre demande', profiles.length ? 'files' : s.base_attempt_id ? 'conversation' : 'request', 'analyze');
    else
      // Réponse reçue mais inexploitable (JSON invalide, champs manquants).
      setStatus(
        id,
        'error',
        { progress: null, user_message: "Le modèle d'IA a répondu dans un format inattendu. Relancez l'analyse ; si le problème persiste, choisissez un autre modèle dans vos préférences.", error_detail: (e as Error).message },
        { phase: 'analyze', retry: true },
      );
    return;
  }
  if (parsed.status === 'answer') {
    await answerQuestion(id, s, pending);
    return;
  }
  if (pending) {
    // Le message demande une modification : il complète la demande, qui repart du code en cours d'essai.
    checkpoint(id);
    run(
      `UPDATE gen_sessions SET description = ?, base_attempt_id = ?, answers = NULL, questions = NULL, plan = NULL, refusal = NULL,
         user_message = NULL, final_attempt_id = NULL, pending_message = NULL WHERE id = ?`,
      [pending.description, pending.baseAttempt, id],
    );
  }
  if (parsed.status === 'refused' && parsed.refusal) {
    setStatus(id, 'refused', { progress: null, refusal: JSON.stringify(parsed.refusal), user_message: parsed.refusal.message });
  } else if (parsed.status === 'questions' && parsed.questions?.length && answers.length === 0) {
    const questions = parsed.questions.slice(0, 3).map((q, i) => ({ ...q, id: q.id || `q${i + 1}`, choices: q.choices.slice(0, 6) }));
    addMessage(id, 'assistant', 'questions', 'Quelques précisions avant de commencer :', { questions });
    setStatus(id, 'questions', { progress: null, questions: JSON.stringify(questions) });
  } else if (parsed.plan) {
    addMessage(id, 'assistant', 'plan', parsed.plan.summary, { plan: parsed.plan });
    setStatus(id, 'plan', { progress: null, plan: JSON.stringify(parsed.plan) });
  } else {
    setStatus(id, 'error', { progress: null, user_message: "Nous n'avons pas pu reformuler votre demande. Pouvez-vous la préciser ?", error_detail: 'Réponse de cadrage incomplète' });
  }
  audit(s.user_id, `session.${parsed.status}`, 'session', id);
}

/** Code sur lequel porte une question : version d'essai en cours, sinon version de départ, sinon outil publié. */
function currentCode(s: SessionRow): string | undefined {
  for (const attemptId of [s.final_attempt_id, s.base_attempt_id]) {
    if (!attemptId) continue;
    const a = one<{ draft: string | null }>('SELECT draft FROM gen_attempts WHERE id = ? AND session_id = ?', [attemptId, s.id]);
    if (a?.draft) return a.draft;
  }
  if (s.base_tool_id) {
    const t = getTool(s.base_tool_id);
    return one<{ source: string | null }>('SELECT source FROM tool_versions WHERE tool_id = ? AND version = ?', [s.base_tool_id, t?.current_version ?? 0])
      ?.source ?? undefined;
  }
  return undefined;
}

/**
 * Simple question : réponse d'après le code de l'outil, sans rien modifier. La session retrouve son état d'avant
 * le message ; une première demande qui n'était qu'une question laisse la conversation ouverte (« answered »).
 */
async function answerQuestion(id: string, s: SessionRow, pending: PendingMessage | null): Promise<void> {
  const { card } = findCard(s.card_id);
  const question = pending?.text ?? s.description;
  const plan = json.parse<Plan | null>(s.plan, null);
  const baseTool = s.base_tool_id ? getTool(s.base_tool_id) : undefined;
  let text: string;
  try {
    const provider = providerForUser(s.user_id);
    startStep(id, "Réponse à votre question d'après le code de l'outil", { estimateMs: estimate('answer', provider.model) });
    const res = await callLlm(
      provider,
      buildAnswerRequest({
        cardTitle: card.title,
        question,
        toolName: plan?.toolName ?? baseTool?.name,
        summary: plan?.summary ?? baseTool?.description,
        context: pending ? s.description : undefined,
        code: currentCode(s),
      }),
      id,
    );
    text = res.text.trim();
    if (!text) throw new Error('Réponse vide');
    endStep(id, 'done');
  } catch (e) {
    if (e instanceof Cancelled) throw e;
    if (e instanceof LlmError) llmFailed(id, e, 'répondre à votre question', 'conversation', 'analyze');
    else setStatus(id, 'error', { progress: null, user_message: "Je n'ai pas pu répondre à votre question. Relancez-la, ou reformulez-la.", error_detail: (e as Error).message }, { phase: 'analyze', retry: true });
    return;
  }
  checkpoint(id);
  addMessage(id, 'assistant', 'answer', text, { question: true });
  if (pending) setStatus(id, pending.prevStatus, { progress: null, pending_message: null });
  else setStatus(id, 'answered', { progress: null, description: '' });
  audit(s.user_id, 'session.answer', 'session', id);
}

export function answerQuestions(id: string, user: User, answers: Record<string, string>): void {
  const s = ownSession(id, user);
  if (s.status !== 'questions') throw new UserError('Aucune question en attente.');
  const questions = json.parse<{ id: string; question: string }[]>(s.questions, []);
  const qa: QA[] = questions.map((q) => ({ question: q.question, answer: String(answers[q.id] ?? '').slice(0, 500) || '(pas de préférence)' }));
  addMessage(id, 'user', 'answers', qa.map((a) => `${a.question} → ${a.answer}`).join('\n'), { answers: qa });
  setStatus(id, 'analyzing', { answers: JSON.stringify(qa), progress: 'Prise en compte de vos réponses…' });
  background(id, 'analyze', () => analyze(id));
}

export function reviseDescription(id: string, user: User, description: string): void {
  const s = ownSession(id, user);
  if (!['plan', 'questions', 'refused', 'failed', 'error', 'ready', 'answered'].includes(s.status)) throw new UserError('La demande ne peut pas être modifiée maintenant.');
  if (description.trim().length < 5) throw new UserError('Décrivez en quelques mots ce que doit faire l\'outil.');
  setStatus(id, 'analyzing', {
    description: description.trim().slice(0, 4000),
    answers: null,
    questions: null,
    plan: null,
    refusal: null,
    user_message: null,
    final_attempt_id: null,
    pending_message: null,
    progress: 'Analyse de votre demande…',
  });
  addMessage(id, 'user', 'message', description.trim().slice(0, 4000), { replaces: true });
  audit(user.id, 'session.revise', 'session', id);
  background(id, 'analyze', () => analyze(id));
}

const MAX_CONTEXT = 16000;

/** États où l'utilisateur peut écrire dans la conversation (l'interface s'aligne sur cette liste). */
const WRITABLE = ['plan', 'questions', 'refused', 'failed', 'error', 'ready', 'nonconforming', 'stopped', 'answered'];

/**
 * Message libre dans la conversation. L'analyse dit s'il s'agit d'une simple question (réponse, rien ne change) ou
 * d'une modification : il complète alors la demande au lieu de la remplacer, et si un outil est en cours d'essai, la
 * modification porte sur son code (et non sur une page blanche). D'ici là, le message reste en attente.
 */
export function sendMessage(id: string, user: User, message: string): void {
  const s = ownSession(id, user);
  if (!WRITABLE.includes(s.status)) throw new UserError('Patientez : la Forge traite votre demande.');
  const text = message.trim();
  if (text.length < 2) throw new UserError('Votre message est vide.');
  if (text.length > 4000) throw new UserError('Votre message est trop long (4 000 caractères maximum).');

  // Import dont l'analyse n'a pas abouti (arrêtée ou en erreur) : on la relance, avec cette précision.
  if (s.mode === 'import' && !s.base_attempt_id) {
    const request = importRequest(id);
    const note = [request.note, text].filter(Boolean).join('\n').slice(0, 2000);
    addMessage(id, 'user', 'message', text);
    setStatus(id, 'generating', { description: `${s.description}\n\nPrécision de l'utilisateur : ${text}`.slice(0, MAX_CONTEXT), user_message: null, progress: "Analyse de l'outil importé…" });
    audit(user.id, 'session.message', 'session', id, { import: true });
    background(id, 'import', () => importAnalyze(id, request.fileName, note));
    return;
  }

  // Un message précédent encore en attente (analyse arrêtée) : le nouveau le complète.
  const previous = json.parse<PendingMessage | null>(s.pending_message, null);
  const status = previous?.prevStatus ?? s.status;
  const base = previous?.description ?? s.description;
  const parts = base.trim() ? [base] : [];
  const answers = previous ? [] : json.parse<QA[]>(s.answers, []);
  if (answers.length) parts.push(`Précisions apportées :\n${answers.map((a) => `- ${a.question} → ${a.answer}`).join('\n')}`);
  let baseAttempt = previous ? previous.baseAttempt : s.base_attempt_id;
  if (!parts.length) {
    // Première demande après une simple question : ce message devient la demande.
    parts.push(text);
  } else if ((status === 'ready' || status === 'nonconforming') && s.final_attempt_id) {
    const plan = json.parse<Plan | null>(s.plan, null);
    if (plan && !previous) parts.push(`${status === 'nonconforming' ? 'Outil importé' : 'Version actuellement proposée'} : ${plan.summary}`);
    parts.push(`Modification demandée sur cette version : ${text}`);
    baseAttempt = s.final_attempt_id;
  } else {
    parts.push(`Précision de l'utilisateur : ${text}`);
  }
  const description = parts.join('\n\n');
  if (description.length > MAX_CONTEXT)
    throw new UserError('La conversation est devenue trop longue : publiez cette version, puis demandez la suite dans une nouvelle version.');

  addMessage(id, 'user', 'message', text);
  const pending: PendingMessage = { text: previous ? `${previous.text}\n${text}` : text, description, baseAttempt, prevStatus: status };
  setStatus(id, 'analyzing', { pending_message: JSON.stringify(pending), progress: 'Prise en compte de votre message…' });
  audit(user.id, 'session.message', 'session', id, { iterate: baseAttempt !== s.base_attempt_id });
  background(id, 'analyze', () => analyze(id));
}

// ------------------------------------------------------------------ 4-5. Génération, contrôles, correction

export function confirmPlan(id: string, user: User): void {
  const s = ownSession(id, user);
  if (s.status !== 'plan') throw new UserError('Aucune reformulation à confirmer.');
  addMessage(id, 'user', 'confirm', "C'est bien ça, fabriquer l'outil.");
  setStatus(id, 'generating', { progress: 'Fabrication de votre outil…' });
  audit(user.id, 'session.confirm', 'session', id);
  background(id, 'generate', () => generate(id));
}

function failureResult(ruleId: string, title: string, message: string, category: CheckResult['category'] = 'module'): CheckResult {
  return {
    ruleId,
    title,
    category,
    severity: 'blocking',
    verdict: 'fail',
    findings: [{ message }],
    userMessage: "L'outil produit n'était pas exploitable. Nous allons réessayer.",
  };
}

async function llmReview(source: string, sessionId: string, userId: number, rule: { title: string }): Promise<CheckResult> {
  const base = { ruleId: 'review.llm', title: rule.title, category: 'review' as const, severity: 'warning' as const };
  try {
    const res = await callLlm(reviewProviderForUser(userId), buildReviewRequest(source), sessionId);
    const parsed = z
      .object({ concerns: z.array(z.object({ severity: z.string().default('medium'), message: z.string() })).default([]) })
      .parse(parseJsonObject(res.text));
    const concerns = parsed.concerns.filter((c) => c.severity !== 'low');
    return {
      ...base,
      verdict: concerns.length ? 'fail' : 'pass',
      findings: concerns.map((c) => ({ message: `[${c.severity}] ${c.message}` })),
      userMessage: concerns.length ? "Une relecture automatique a signalé un point d'attention." : undefined,
      note: 'Avis consultatif : jamais bloquant',
    };
  } catch (e) {
    return { ...base, verdict: 'skipped', findings: [], note: `Relecture indisponible : ${providerDetail((e as Error).message)}` };
  }
}

interface CheckContext {
  id: string;
  userId: number;
  module: GeneratorModule;
  rules: RuleSet;
  policy: PolicyDoc;
  deps: DependenciesDoc;
  skill: Skill;
  samples: SampleFile[];
}

/**
 * Contrôles d'un outil packagé (analyse du code, test en navigateur isolé, relecture par une seconde IA),
 * avec leur journal d'avancement. Commun à la fabrication et à l'import.
 * null : service de test indisponible (le statut d'erreur est déjà positionné).
 */
async function checkArtifact(c: CheckContext, artifact: PackagedArtifact, manifest: DraftManifest, group?: string): Promise<{ results: CheckResult[]; beforeAfter?: BeforeAfter } | null> {
  const { id } = c;
  startStep(id, 'Contrôles de sécurité du code', { group });
  const staticVerdict = (list: CheckResult[]) => {
    const checked = list.filter((r) => r.verdict !== 'skipped');
    const blocking = failureLines(list);
    const warnings = checked.filter((r) => r.verdict === 'fail' && r.severity === 'warning').length;
    endStep(id, blocking.length ? 'failed' : warnings ? 'warning' : 'done', [
      `${plural(checked.length, 'règle')} vérifiée${checked.length > 1 ? 's' : ''}${warnings ? `, ${plural(warnings, "point")} d'attention` : ''}.`,
      ...blocking.map((b) => `Bloquant : ${b}`),
    ]);
  };
  let results: CheckResult[];
  let beforeAfter: BeforeAfter | undefined;
  try {
    const outcome = await c.module.check(artifact, {
      onProgress: (_phase, staticResults) => {
        staticVerdict(staticResults);
        startStep(id, c.samples.length ? "Test dans un navigateur isolé, sans réseau, sur vos fichiers d'exemple" : 'Test dans un navigateur isolé, sans réseau', { group });
      },
      rules: c.rules,
      policy: c.policy,
      dependencies: c.deps,
      skill: c.skill,
      manifest,
      samples: c.samples,
      runtime: true,
    });
    results = outcome.results;
    beforeAfter = outcome.beforeAfter;
    const runtime = results.filter((r) => r.category === 'runtime');
    if (runtime.some((r) => r.verdict !== 'skipped')) {
      const blocking = failureLines(runtime);
      const after = outcome.beforeAfter?.after;
      endStep(id, blocking.length ? 'failed' : 'done', [
        ...(after ? [`Résultat obtenu : ${plural(after.totalRows, 'ligne')}.`] : []),
        ...(outcome.beforeAfter?.error ? [outcome.beforeAfter.error] : []),
        ...blocking.map((b) => `Bloquant : ${b}`),
        ...(!blocking.length ? ["L'outil se charge et fonctionne sans aucun accès réseau."] : []),
      ]);
    } else {
      // Test non lancé (contrôle statique bloquant) : on clôt l'étape statique.
      staticVerdict(results);
    }
  } catch (e) {
    if (e instanceof InfraError) {
      setStatus(id, 'error', { progress: null, user_message: 'Le service de test des outils est indisponible. Réessayez plus tard.', error_detail: e.message });
      return null;
    }
    throw e;
  }
  const reviewRule = c.rules.get('review.llm');
  if (getAppConfig().pipeline.llmReview && reviewRule?.enabled && !results.some((r) => r.verdict === 'fail' && r.severity === 'blocking')) {
    let reviewer: LlmProvider | undefined;
    try {
      reviewer = reviewProviderForUser(c.userId);
    } catch {
      // Pas de service d'IA configuré : la relecture, consultative, est simplement omise.
    }
    if (reviewer) {
      startStep(id, 'Relecture du code par une seconde IA', { group, estimateMs: estimate('review', reviewer.model) });
      const review = await llmReview(c.module.reviewSource(artifact), id, c.userId, reviewRule);
      results.push(review);
      endStep(
        id,
        review.verdict === 'fail' ? 'warning' : review.verdict === 'skipped' ? 'skipped' : 'done',
        [review.verdict === 'fail' ? `${plural(review.findings.length, "point")} signalé${review.findings.length > 1 ? 's' : ''} (avis consultatif, non bloquant).` : review.verdict === 'skipped' ? 'Relecture indisponible.' : 'Aucun problème signalé.'],
      );
    }
  }
  return { results, beforeAfter };
}

/** Accès déclarés par l'outil, en clair pour l'utilisateur (journal d'avancement). */
function describeCapabilities(c: Capabilities | undefined): string[] {
  if (!c) return [];
  return [
    ...c.slots.map((s) => `Accès déclaré : « ${s.label} » (${s.access === 'read' ? 'lecture' : 'enregistrement, sans écraser de fichier'}), dossier choisi par l'utilisateur.`),
    ...(c.settings ? ["Accès déclaré : réglages de l'utilisateur conservés par la Forge."] : []),
    ...(c.connectors ?? []).map((ref) => {
      const d = describeOperation(ref);
      return `Accès déclaré : « ${d?.label ?? ref} » (${d?.connector ?? 'connecteur'}), interrogé par la Forge, en lecture.`;
    }),
  ];
}

function recordResults(context: 'generation' | 'rescan', refId: string | number, results: CheckResult[]) {
  for (const r of results) {
    if (r.verdict === 'skipped') continue;
    run('INSERT INTO check_results (context, ref_id, rule_id, severity, verdict) VALUES (?, ?, ?, ?, ?)', [context, String(refId), r.ruleId, r.severity, r.verdict]);
  }
}

async function generate(id: string): Promise<void> {
  const s = getSession(id);
  const module = getModule(s.module_id);
  const policy = currentPolicy();
  const deps = currentDependencies();
  const skillV = currentSkill(s.skill_id);
  const skill = skillV.content;
  const rules = resolveRules(policy.content, module.manifest.mandatoryChecks);
  const cfg = getAppConfig().pipeline;
  const plan = json.parse<Plan>(s.plan, { title: '', summary: s.description, steps: [], toolName: 'Outil', toolDescription: '' });
  const profiles = json.parse<FileProfile[]>(s.profiles, []);
  // Le test d'exécution sur fichiers d'exemple ne porte que sur les tableaux.
  const samples = loadSamples(s).filter((f) => isTable(f.name));
  run('UPDATE gen_sessions SET skill_version = ?, policy_version = ?, deps_version = ? WHERE id = ?', [skillV.version, policy.version, deps.version, id]);

  const allowedDependencies = skill.dependencies.flatMap((d) => {
    const e = findDependency(deps.content, d.name, d.version);
    return e && module.manifest.allowedDependencies.includes(d.name) ? [e] : [];
  });
  let baseSource: string | undefined;
  let previous: Draft | undefined;
  let failures: CheckResult[] = [];
  if (s.base_attempt_id) {
    // Itération dans la conversation : on repart du code de l'essai précédent.
    const base = one<{ draft: string | null; manifest: string | null; report: string | null }>('SELECT draft, manifest, report FROM gen_attempts WHERE id = ? AND session_id = ?', [
      s.base_attempt_id,
      id,
    ]);
    baseSource = base?.draft ?? undefined;
    // Essai de départ non conforme (outil importé) : le premier appel est directement une correction,
    // avec les problèmes relevés par les contrôles.
    const baseReport = json.parse<CheckReport | null>(base?.report, null);
    if (baseSource && baseReport && baseReport.blockingFailures > 0) {
      previous = { source: baseSource, manifest: json.parse(base?.manifest, { dependencies: [], assertions: [] }) };
      failures = baseReport.results.filter((r) => r.verdict === 'fail' && r.severity === 'blocking');
    }
  }
  const initialFailures = codeFailureLines(failures);
  if (!baseSource && s.base_tool_id) {
    const t = getTool(s.base_tool_id);
    baseSource = one<{ source: string | null }>('SELECT source FROM tool_versions WHERE tool_id = ? AND version = ?', [s.base_tool_id, t?.current_version ?? 0])?.source ?? undefined;
  }
  const ctx: GenerationContext = {
    skill,
    plan,
    description: s.description,
    answers: json.parse<QA[]>(s.answers, []),
    profiles,
    dataBlock: '',
    allowedDependencies,
    baseSource,
    allowedCapabilities: allowedCapabilities(skill),
    allowedOperations: allowedOperations(skill),
  };

  let provider: LlmProvider;
  let files: { current: SharedFiles };
  resetLog(id);
  try {
    provider = providerForUser(s.user_id);
    if (profiles.length) startStep(id, "Préparation de vos fichiers d'exemple");
    files = { current: await prepareFiles(provider, profiles, loadSampleSlots(s)) };
    if (profiles.length) endStep(id, 'done', samples.length ? [`${plural(samples.length, 'tableau')} serviront à tester l'outil.`] : undefined);
  } catch (e) {
    if (e instanceof Cancelled) throw e;
    llmFailed(id, e, "préparer vos fichiers d'exemple", 'files', 'generate');
    return;
  }

  const checkCtx: CheckContext = { id, userId: s.user_id, module, rules, policy: policy.content, deps: deps.content, skill, samples };
  const fromImport = s.mode === 'import' && !!previous;
  for (let attempt = 1; attempt <= cfg.maxAttempts; attempt++) {
    const group = `Essai ${attempt} sur ${cfg.maxAttempts}`;
    startStep(
      id,
      previous ? "Correction automatique du code par l'IA" : baseSource ? "Modification du code par l'IA" : "Rédaction du code par l'IA",
      {
        group,
        estimateMs: estimate(previous ? 'repair' : 'generate', provider.model),
        details: previous
          ? [
              ...(attempt === 1 && fromImport ? ['Je repars du code de votre outil et je ne modifie que ce qui pose problème.'] : []),
              `À corriger : ${failureLines(failures).join(' ; ') || 'réponse inexploitable'}`,
            ]
          : baseSource
            ? [s.base_attempt_id ? "Je repars du code de la version d'essai précédente." : "Je repars du code de la version publiée de l'outil."]
            : undefined,
      },
    );
    const prev = previous;
    const make = (dataBlock: string) => (prev ? module.buildRepairRequest({ ...ctx, dataBlock }, prev, failures) : module.buildGenerationRequest({ ...ctx, dataBlock }));
    let text: string;
    try {
      text = (await callWithFiles(id, provider, files, make, profiles)).text;
    } catch (e) {
      if (e instanceof Cancelled) throw e;
      const situation = s.mode === 'import' ? 'import' : baseSource ? 'conversation' : profiles.length ? 'files' : 'request';
      llmFailed(id, e, prev ? "corriger l'outil" : baseSource ? "modifier l'outil" : "fabriquer l'outil", situation, 'generate');
      return;
    }

    let results: CheckResult[] = [];
    let draft: Draft | undefined;
    let artifact: ReturnType<typeof module.package> | undefined;
    let beforeAfter: BeforeAfter | undefined;
    try {
      draft = module.parseGeneration(text);
      endStep(id, 'done', [`Code reçu : environ ${plural(draft.source.split('\n').length, 'ligne')}.`]);
    } catch (e) {
      results = [failureResult('module.format', 'Réponse exploitable', (e as Error).message)];
      endStep(id, 'failed', ["La réponse de l'IA n'était pas exploitable : nouvel essai."]);
    }
    if (draft) {
      startStep(id, "Assemblage de l'outil (bibliothèques autorisées, politique de sécurité)", { group });
      try {
        artifact = module.package(draft, { policy: policy.content, dependencies: deps.content, skill, toolName: plan.toolName });
        const packed = [
          ...(draft.manifest.dependencies.length ? [`Bibliothèques embarquées : ${draft.manifest.dependencies.join(', ')}.`] : []),
          ...describeCapabilities(draft.manifest.capabilities),
        ];
        endStep(id, 'done', packed.length ? packed : undefined);
      } catch (e) {
        if (e instanceof PackagingError) {
          const rule = rules.get(e.ruleId);
          results = [{ ...failureResult(e.ruleId, rule?.title ?? e.ruleId, e.message, 'dependencies'), userMessage: rule?.userMessage }];
          endStep(id, 'failed', [rule?.title ?? e.message]);
        } else throw e;
      }
    }
    if (artifact) {
      const checked = await checkArtifact(checkCtx, artifact, draft!.manifest, group);
      if (!checked) return;
      results = checked.results;
      beforeAfter = checked.beforeAfter;
    }

    const report = summarize(results, policy.version, deps.version);
    checkpoint(id);
    const attemptId = Number(
      run(
        `INSERT INTO gen_attempts (session_id, attempt, provider, model, draft, manifest, artifact, sha256, report, status, before_after)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          attempt,
          provider.id,
          provider.model,
          draft?.source ?? text.slice(0, 200_000),
          draft ? JSON.stringify(draft.manifest) : null,
          artifact?.content ?? null,
          artifact?.sha256 ?? null,
          JSON.stringify(report),
          report.status,
          beforeAfter ? JSON.stringify(beforeAfter) : null,
        ],
      ).lastInsertRowid,
    );
    recordResults('generation', attemptId, results);
    audit(s.user_id, 'generation.attempt', 'session', id, { attempt, status: report.status, failed: results.filter((r) => r.verdict === 'fail').map((r) => r.ruleId) });

    if (report.blockingFailures === 0 && artifact) {
      startStep(id, 'Outil prêt', { group });
      const corrections = attempt - 1 + (initialFailures.length ? 1 : 0);
      endStep(id, 'done', [corrections ? `Corrigé automatiquement ${corrections} fois, puis tous les contrôles bloquants sont passés.` : 'Tous les contrôles bloquants sont passés.']);
      addMessage(
        id,
        'assistant',
        'result',
        fromImport
          ? 'Voici votre outil corrigé : il passe désormais tous les contrôles bloquants. Essayez-le ci-dessous avant de le publier.'
          : s.base_attempt_id
            ? 'Voici la version modifiée. Essayez-la ci-dessous.'
            : 'Votre outil est prêt et a passé les contrôles. Essayez-le ci-dessous.',
        { attemptId, status: report.status, corrections, toolName: plan.toolName, log: readLog(id), ...(initialFailures.length ? { fixed: initialFailures } : {}) },
      );
      setStatus(id, 'ready', { progress: null, final_attempt_id: attemptId, user_message: null });
      return;
    }
    failures = results.filter((r) => r.verdict === 'fail' && r.severity === 'blocking');
    previous = draft ?? { source: text, manifest: { dependencies: [], assertions: [] } };
  }
  setStatus(id, 'failed', { progress: null, user_message: refusalMessage(failures) });
  audit(s.user_id, 'generation.refused', 'session', id, { rules: failures.map((f) => f.ruleId) });
}

// ------------------------------------------------------------------ Import d'un outil existant

/**
 * Import d'un fichier HTML existant : mêmes contrôles qu'un outil fabriqué. Conforme → essai puis publication ;
 * non conforme → l'utilisateur choisit la correction automatique (boucle de correction habituelle) ou décrit
 * lui-même la modification dans la conversation.
 */
export function createImport(args: { user: User; file?: SampleFile; note: string }): string {
  const { file } = args;
  if (!file) throw new UserError("Joignez le fichier HTML de l'outil à importer.");
  if (!IMPORT_EXTENSIONS.includes(extname(file.name).toLowerCase())) throw new UserError(`Le fichier « ${file.name} » n'est pas une page HTML (.html ou .htm).`);
  if (file.data.length > IMPORT_MAX_BYTES) throw new UserError(`Le fichier « ${file.name} » dépasse ${IMPORT_MAX_BYTES / 1024 / 1024} Mo.`);
  let source: string;
  try {
    source = decodeImport(file.data);
  } catch (e) {
    throw new UserError(`Le fichier « ${file.name} » ne peut pas être importé : ${(e as Error).message}`);
  }
  let found: ReturnType<typeof findCard>;
  try {
    found = findCard('import');
  } catch {
    throw new UserError("L'import d'outils n'est pas disponible.");
  }
  const note = args.note.trim().slice(0, 2000);
  const fileName = file.name.replace(/[^\w.\- ()À-ÿ]/g, '_');
  const description = [`Outil existant importé depuis le fichier « ${fileName} ».`, note ? `Précision de l'utilisateur : ${note}` : ''].filter(Boolean).join('\n\n');
  const id = randomBytes(9).toString('base64url');
  run(
    `INSERT INTO gen_sessions (id, user_id, module_id, card_id, skill_id, status, progress, description, profiles, sample_files, mode, import_source)
     VALUES (?, ?, ?, ?, ?, 'generating', ?, ?, '[]', '[]', 'import', ?)`,
    [id, args.user.id, found.module.manifest.id, found.card.id, found.card.skill, "Analyse de l'outil importé…", description, source],
  );
  addMessage(id, 'user', 'request', note || "Je souhaite ajouter cet outil au catalogue.", { files: [fileName], note });
  audit(args.user.id, 'session.import', 'session', id, { file: fileName, bytes: file.data.length });
  background(id, 'import', () => importAnalyze(id, fileName, note));
  return id;
}

async function importAnalyze(id: string, fileName: string, note: string): Promise<void> {
  const s = getSession(id);
  const module = getModule(s.module_id);
  const policy = currentPolicy();
  const deps = currentDependencies();
  const skillV = currentSkill(s.skill_id);
  const skill = skillV.content;
  const rules = resolveRules(policy.content, module.manifest.mandatoryChecks);
  run('UPDATE gen_sessions SET skill_version = ?, policy_version = ?, deps_version = ? WHERE id = ?', [skillV.version, policy.version, deps.version, id]);
  resetLog(id);

  // 1. Lecture : bibliothèques déjà embarquées et identiques à la liste blanche.
  startStep(id, 'Lecture de votre fichier');
  const allowed = skill.dependencies.flatMap((d) => {
    const e = findDependency(deps.content, d.name, d.version);
    return e && module.manifest.allowedDependencies.includes(d.name) ? [e] : [];
  });
  const prep = prepareImport(s.import_source ?? '', allowed);
  endStep(id, 'done', [`${plural(prep.stats.lines, 'ligne')}, ${plural(prep.stats.scripts, 'script')}.`, ...prep.notes]);

  // 2. Description de l'outil par l'IA (facultative : les contrôles n'en dépendent pas).
  let plan = fallbackPlan(prep.title, fileName);
  let provider: LlmProvider | undefined;
  try {
    provider = providerForUser(s.user_id);
  } catch {
    // Pas de service d'IA : l'outil est tout de même contrôlé ; seule la correction automatique sera indisponible.
  }
  if (provider) {
    startStep(id, "Analyse du fonctionnement de l'outil par l'IA", { estimateMs: estimate('analyze', provider.model) });
    try {
      const res = await callLlm(provider, buildDescribeRequest(prep.source, fileName, note), id);
      plan = parseDescription(parseJsonObject(res.text));
      endStep(id, 'done', [plan.summary]);
    } catch {
      endStep(id, 'skipped', ['Description automatique indisponible : le nom est repris du titre de la page.']);
    }
  }

  // 3. Mise au format de la Forge puis contrôles, exactement comme pour un outil fabriqué.
  // Outil téléchargé depuis la Forge : sa déclaration de capacités est reprise (le packaging réinsère déclaration et SDK).
  const embedded = extractCapabilities(s.import_source ?? '');
  const capabilities = embedded.error || isEmpty(embedded.capabilities) ? undefined : embedded.capabilities;
  const draft: Draft = { source: prep.source, manifest: { dependencies: prep.dependencies, assertions: [], ...(capabilities ? { capabilities } : {}) } };
  let artifact: PackagedArtifact | undefined;
  let results: CheckResult[] = [];
  let beforeAfter: BeforeAfter | undefined;
  startStep(id, 'Mise au format de la Forge (bibliothèques autorisées, politique de sécurité)');
  try {
    artifact = module.package(draft, { policy: policy.content, dependencies: deps.content, skill, toolName: plan.toolName });
    const packed = [...(prep.dependencies.length ? [`Bibliothèques embarquées : ${prep.dependencies.join(', ')}.`] : []), ...describeCapabilities(capabilities)];
    endStep(id, 'done', packed.length ? packed : undefined);
  } catch (e) {
    if (!(e instanceof PackagingError)) throw e;
    const rule = rules.get(e.ruleId);
    results = [{ ...failureResult(e.ruleId, rule?.title ?? e.ruleId, e.message, 'dependencies'), userMessage: rule?.userMessage }];
    endStep(id, 'failed', [rule?.title ?? e.message]);
  }
  if (artifact) {
    const checked = await checkArtifact({ id, userId: s.user_id, module, rules, policy: policy.content, deps: deps.content, skill, samples: [] }, artifact, draft.manifest);
    if (!checked) return;
    results = checked.results;
    beforeAfter = checked.beforeAfter;
  }

  const report = summarize(results, policy.version, deps.version);
  checkpoint(id);
  const attemptId = Number(
    run(
      `INSERT INTO gen_attempts (session_id, attempt, provider, model, draft, manifest, artifact, sha256, report, status, before_after)
       VALUES (?, 0, 'import', NULL, ?, ?, ?, ?, ?, ?, ?)`,
      [id, draft.source, JSON.stringify(draft.manifest), artifact?.content ?? null, artifact?.sha256 ?? null, JSON.stringify(report), report.status, beforeAfter ? JSON.stringify(beforeAfter) : null],
    ).lastInsertRowid,
  );
  recordResults('generation', attemptId, results);
  audit(s.user_id, 'import.check', 'session', id, { status: report.status, failed: results.filter((r) => r.verdict === 'fail').map((r) => r.ruleId) });

  if (report.blockingFailures === 0 && artifact) {
    startStep(id, 'Outil conforme');
    endStep(id, 'done', ['Tous les contrôles bloquants sont passés, sans aucune modification de votre code.']);
    addMessage(
      id,
      'assistant',
      'result',
      `Bonne nouvelle : votre outil respecte les règles de sécurité de la Forge${report.status === 'orange' ? " (avec quelques points d'attention)" : ''}. Essayez-le ci-dessous, puis publiez-le dans le catalogue.`,
      { attemptId, status: report.status, corrections: 0, toolName: plan.toolName, about: plan.summary, log: readLog(id) },
    );
    setStatus(id, 'ready', { progress: null, plan: JSON.stringify(plan), final_attempt_id: attemptId, user_message: null });
    return;
  }
  const failures = codeFailureLines(results);
  // La correction transmet tout le code au modèle : si la limite publiée par le fournisseur est dépassée,
  // on le dit tout de suite plutôt que d'échouer après un appel inutile.
  let tooLarge: string | undefined;
  if (provider) {
    const limit = (await provider.capabilities?.().catch(() => undefined))?.maxInputTokens;
    const estimated = Math.ceil((prep.source.length + 30_000) / 4);
    if (limit && estimated > limit)
      tooLarge =
        `La correction automatique est impossible avec le modèle d'IA choisi : votre outil représente environ ${estimated.toLocaleString('fr-FR')} tokens, ` +
        `au-delà de sa capacité (${limit.toLocaleString('fr-FR')}). Allégez le fichier (bibliothèques recopiées, données ou images intégrées…) puis importez-le à nouveau, ` +
        "ou choisissez dans vos préférences un modèle qui accepte des contenus plus longs.";
  }
  addMessage(
    id,
    'assistant',
    'import-report',
    `Votre outil ne respecte pas encore ${plural(failures.length, 'règle')} de sécurité bloquante${failures.length > 1 ? 's' : ''}. ` +
      (!provider
        ? "La correction automatique nécessite un service d'intelligence artificielle, qui n'est pas configuré pour vous."
        : tooLarge ?? 'Je peux le corriger automatiquement : je modifie uniquement ce qui pose problème, puis je relance tous les contrôles.'),
    { attemptId, failures, about: plan.summary, canFix: !!provider && !tooLarge, log: readLog(id) },
  );
  setStatus(id, 'nonconforming', { progress: null, plan: JSON.stringify(plan), final_attempt_id: attemptId, base_attempt_id: attemptId, user_message: null });
}

/** Nom du fichier importé et précision initiale (premier message de la session). */
function importRequest(id: string): { fileName: string; note: string } {
  const first = one<{ data: string | null }>("SELECT data FROM session_messages WHERE session_id = ? AND kind = 'request' ORDER BY id LIMIT 1", [id]);
  const data = json.parse<{ files?: string[]; note?: string }>(first?.data, {});
  return { fileName: data.files?.[0] ?? 'outil.html', note: data.note ?? '' };
}

/** Correction automatique d'un outil importé non conforme : boucle de correction habituelle, depuis son code. */
export function fixImport(id: string, user: User): void {
  const s = ownSession(id, user);
  if (s.status !== 'nonconforming' || !s.base_attempt_id) throw new UserError('Aucune correction à lancer.');
  const report = one<{ data: string | null }>("SELECT data FROM session_messages WHERE session_id = ? AND kind = 'import-report' ORDER BY id DESC LIMIT 1", [id]);
  if (json.parse<{ canFix?: boolean }>(report?.data, {}).canFix === false) throw new UserError("La correction automatique n'est pas possible pour cet outil (voir le message ci-dessus).");
  addMessage(id, 'user', 'confirm', 'Oui, corrige mon outil.');
  setStatus(id, 'generating', { progress: 'Correction de votre outil…', final_attempt_id: null });
  audit(user.id, 'session.fix', 'session', id);
  background(id, 'generate', () => generate(id));
}

// ------------------------------------------------------------------ Arrêt et reprise d'un traitement

const STOP_TEXT: Record<Phase, string> = {
  analyze: "C'est arrêté. Précisez ou reformulez votre demande ci-dessous, ou relancez l'analyse telle quelle.",
  generate: "C'est arrêté. La reformulation validée est conservée : relancez la fabrication, ou précisez votre demande ci-dessous.",
  import: "C'est arrêté. Relancez l'analyse de votre outil, ou ajoutez une précision ci-dessous.",
};

/**
 * Arrêt demandé par l'utilisateur. Un appel à l'IA déjà parti ne peut pas être interrompu : sa réponse sera
 * simplement ignorée. Sert aussi à débloquer une session restée « en cours » après un redémarrage du serveur.
 */
export function stopSession(id: string, user: User): void {
  const s = ownSession(id, user);
  if (!['analyzing', 'generating'].includes(s.status)) throw new UserError("Aucun traitement n'est en cours.");
  const phase: Phase = jobs.get(id)?.phase ?? interruptedPhase(s);
  halt(id, phase, STOP_TEXT[phase], 'Arrêté à votre demande.');
  audit(user.id, 'session.stop', 'session', id, { phase });
}

function interruptedPhase(s: SessionRow): Phase {
  return s.status === 'analyzing' ? 'analyze' : s.mode === 'import' && !one('SELECT 1 FROM gen_attempts WHERE session_id = ?', [s.id]) ? 'import' : 'generate';
}

function halt(id: string, phase: Phase, text: string, note: string) {
  jobs.delete(id);
  endStep(id, 'skipped', [note]);
  const log = readLog(id);
  addMessage(id, 'assistant', 'stopped', text, { phase, ...(log.length ? { log } : {}) });
  setStatus(id, 'stopped', { progress: null });
}

/**
 * Au démarrage : un traitement resté « en cours » a été interrompu par l'arrêt du serveur. La session passe à
 * « arrêtée », avec le bouton « Relancer » : la demande, les réponses et la reformulation sont conservées.
 */
export function recoverInterruptedSessions(): number {
  const rows = all<SessionRow>("SELECT * FROM gen_sessions WHERE status IN ('analyzing', 'generating')");
  for (const s of rows) {
    if (jobs.has(s.id)) continue;
    halt(s.id, interruptedPhase(s), "Le serveur de la Forge a redémarré pendant le traitement, qui s'est interrompu. Votre demande est conservée : relancez-la.", 'Interrompu par un redémarrage du serveur.');
    audit(s.user_id, 'session.interrupted', 'session', s.id);
  }
  return rows.length;
}

// ------------------------------------------------------------------ Brouillons

const DRAFT_EXCLUDED = "('published', 'abandoned')";

export interface DraftSummary {
  id: string;
  mode: SessionRow['mode'];
  status: string;
  title: string;
  cardId: string;
  baseToolId: string | null;
  baseToolName: string | null;
  progress: string | null;
  /** Nature du dernier message (ex. « answer » : la Forge vient de répondre à une question). */
  lastKind: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * Brouillons de l'utilisateur : toute demande (création, modification, import) ni publiée ni abandonnée.
 * Elle existe dès sa création et se reprend à tout moment, y compris pendant ou après un traitement en arrière-plan.
 */
export function listDrafts(user: User): DraftSummary[] {
  const rows = all<SessionRow & { updated_at: string; base_tool_name: string | null; last_kind: string | null }>(
    `SELECT s.*, t.name AS base_tool_name,
       (SELECT m.kind FROM session_messages m WHERE m.session_id = s.id ORDER BY m.id DESC LIMIT 1) AS last_kind
      FROM gen_sessions s LEFT JOIN tools t ON t.id = s.base_tool_id
      WHERE s.user_id = ? AND s.status NOT IN ${DRAFT_EXCLUDED} ORDER BY s.updated_at DESC, s.created_at DESC LIMIT 100`,
    [user.id],
  );
  return rows.map((s) => {
    const plan = json.parse<{ toolName?: string } | null>(s.plan, null);
    const firstLine = s.description.split('\n').find((l) => l.trim())?.trim() ?? '';
    const title =
      plan?.toolName ||
      (s.mode === 'import' ? importRequest(s.id).fileName : firstLine.length > 90 ? `${firstLine.slice(0, 89)}…` : firstLine) ||
      (s.base_tool_name ? `Question sur « ${s.base_tool_name} »` : 'Nouvelle demande');
    return {
      id: s.id,
      mode: s.mode,
      status: s.status,
      title,
      cardId: s.card_id,
      baseToolId: s.base_tool_id,
      baseToolName: s.base_tool_name,
      progress: s.progress,
      lastKind: s.last_kind,
      createdAt: s.created_at,
      updatedAt: s.updated_at,
    };
  });
}

/** Relance du traitement arrêté, à l'identique. */
export function resumeSession(id: string, user: User): void {
  const s = ownSession(id, user);
  if (s.status !== 'stopped' && s.status !== 'error') throw new UserError("Il n'y a rien à relancer.");
  const last = one<{ kind: string; data: string | null }>(
    "SELECT kind, data FROM session_messages WHERE session_id = ? AND kind IN ('stopped', 'error') ORDER BY id DESC LIMIT 1",
    [id],
  );
  const lastData = json.parse<{ phase?: Phase; retry?: boolean }>(last?.data, {});
  // Après une erreur, seule une erreur passagère se relance à l'identique (sinon, il faut changer quelque chose).
  if (s.status === 'error' && !(last?.kind === 'error' && lastData.phase && lastData.retry)) throw new UserError("Relancer à l'identique ne résoudrait pas le problème.");
  let phase = lastData.phase ?? 'analyze';
  if (phase === 'generate' && !s.plan) phase = 'analyze';
  if (phase === 'import' && s.base_attempt_id) phase = 'generate';
  addMessage(id, 'user', 'confirm', phase === 'generate' ? 'Relancer la fabrication.' : "Relancer l'analyse.");
  audit(user.id, 'session.resume', 'session', id, { phase });
  if (phase === 'import') {
    const request = importRequest(id);
    setStatus(id, 'generating', { progress: "Analyse de l'outil importé…" });
    background(id, 'import', () => importAnalyze(id, request.fileName, request.note));
  } else if (phase === 'generate') {
    setStatus(id, 'generating', { progress: 'Fabrication de votre outil…' });
    background(id, 'generate', () => generate(id));
  } else {
    setStatus(id, 'analyzing', { progress: 'Analyse de votre demande…' });
    background(id, 'analyze', () => analyze(id));
  }
}

// ------------------------------------------------------------------ Suppression d'un outil

/**
 * Suppression définitive d'un outil (propriétaire ou administrateur) : versions et partages.
 * Les conversations sont conservées (historique, audit) ; une adaptation en cours est close.
 */
export function deleteTool(toolId: string, user: User): void {
  const tool = getTool(toolId);
  if (!tool || !canEdit(tool, user)) throw new UserError('Outil introuvable', 404);
  const versions = one<{ n: number }>('SELECT COUNT(*) AS n FROM tool_versions WHERE tool_id = ?', [toolId])?.n ?? 0;
  const pending = all<{ id: string }>("SELECT id FROM gen_sessions WHERE base_tool_id = ? AND status NOT IN ('published', 'abandoned')", [toolId]);
  tx(() => {
    for (const p of pending) {
      jobs.delete(p.id);
      addMessage(p.id, 'event', 'abandoned', "L'outil a été supprimé : cette demande est close.");
      run("UPDATE gen_sessions SET status = 'abandoned', progress = NULL, updated_at = datetime('now') WHERE id = ?", [p.id]);
    }
    run('DELETE FROM tool_shares WHERE tool_id = ?', [toolId]);
    run('DELETE FROM tool_contexts WHERE tool_id = ?', [toolId]);
    run('DELETE FROM tool_versions WHERE tool_id = ?', [toolId]);
    run('DELETE FROM tools WHERE id = ?', [toolId]);
  });
  for (const p of pending) deleteSamples(p.id);
  audit(user.id, 'tool.delete', 'tool', toolId, { name: tool.name, owner: tool.owner_id, versions });
}

// ------------------------------------------------------------------ 6-7. Aperçu, publication

export interface PublishInput {
  name: string;
  description: string;
  visibility: 'private' | 'shared' | 'public';
  shareUsers?: number[];
  shareGroups?: number[];
  previewConfirmed: boolean;
}

export function publish(id: string, user: User, input: PublishInput): string {
  const s = ownSession(id, user);
  if (s.status !== 'ready' || !s.final_attempt_id) throw new UserError("L'outil n'est pas prêt à être publié.");
  if (!input.previewConfirmed) throw new UserError("Confirmez d'abord que le résultat de l'aperçu est conforme.");
  const name = input.name?.trim();
  if (!name || name.length > 120) throw new UserError('Donnez un nom à votre outil (120 caractères maximum).');
  if (!['private', 'shared', 'public'].includes(input.visibility)) throw new UserError('Visibilité invalide.');
  const attempt = one<AttemptRow>('SELECT * FROM gen_attempts WHERE id = ?', [s.final_attempt_id])!;
  const report = json.parse<CheckReport | null>(attempt.report, null);
  if (!attempt.artifact || !report || report.blockingFailures > 0) throw new UserError("Cet outil n'a pas passé les contrôles : il ne peut pas être publié.");
  const module = getModule(s.module_id);
  const plan = json.parse<Plan | null>(s.plan, null);
  const prompt = JSON.stringify({ description: s.description, answers: json.parse(s.answers, []), plan, profiles: json.parse(s.profiles, []) });
  const description = (input.description ?? plan?.toolDescription ?? '').trim().slice(0, 500);

  const toolId = tx(() => {
    let toolId: string;
    let version: number;
    if (s.mode === 'version' && s.base_tool_id) {
      const tool = getTool(s.base_tool_id);
      if (!tool || !canEdit(tool, user)) throw new UserError('Outil introuvable', 404);
      toolId = tool.id;
      version = (one<{ v: number }>('SELECT MAX(version) AS v FROM tool_versions WHERE tool_id = ?', [toolId])?.v ?? 0) + 1;
      run(
        `UPDATE tools SET name = ?, description = ?, visibility = ?, current_version = ?, status = 'published', status_reason = NULL, last_check = NULL, updated_at = datetime('now') WHERE id = ?`,
        [name, description, input.visibility, version, toolId],
      );
    } else {
      toolId = `t_${randomBytes(6).toString('hex')}`;
      version = 1;
      run(
        `INSERT INTO tools (id, owner_id, name, description, module_id, card_id, status, visibility, current_version, duplicated_from)
         VALUES (?, ?, ?, ?, ?, ?, 'published', ?, 1, ?)`,
        [toolId, user.id, name, description, s.module_id, s.card_id, input.visibility, s.mode === 'duplicate' ? s.base_tool_id : null],
      );
    }
    run(
      `INSERT INTO tool_versions (tool_id, version, content, source, sha256, mime_type, file_name, prompt, provider, model, skill_id, skill_version,
                                  policy_version, deps_version, report, manifest, session_id, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        toolId,
        version,
        attempt.artifact!,
        attempt.draft,
        attempt.sha256!,
        module.manifest.output.mimeType,
        `${name.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\w-]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'outil'}${module.manifest.output.extension}`,
        prompt,
        attempt.provider ?? '?',
        attempt.model ?? '?',
        s.skill_id,
        s.skill_version ?? 0,
        s.policy_version ?? 0,
        s.deps_version ?? 0,
        attempt.report!,
        attempt.manifest,
        s.id,
        user.id,
      ],
    );
    setShares(toolId, input.visibility, input.shareUsers, input.shareGroups);
    addMessage(id, 'event', 'published', `« ${name} » publié dans le catalogue (version ${version}).`, { toolId, version });
    setStatus(id, 'published');
    return toolId;
  });
  deleteSamples(id);
  audit(user.id, 'tool.publish', 'tool', toolId, { session: id, mode: s.mode, sha256: attempt.sha256, visibility: input.visibility });
  return toolId;
}

export function setShares(toolId: string, visibility: string, users: number[] = [], groups: number[] = []) {
  run('DELETE FROM tool_shares WHERE tool_id = ?', [toolId]);
  if (visibility !== 'shared') return;
  for (const u of users) run('INSERT INTO tool_shares (tool_id, user_id) VALUES (?, ?)', [toolId, Number(u)]);
  for (const g of groups) run('INSERT INTO tool_shares (tool_id, group_id) VALUES (?, ?)', [toolId, Number(g)]);
}

export function abandon(id: string, user: User): void {
  const s = ownSession(id, user);
  if (s.status === 'published') return;
  jobs.delete(id); // un traitement encore en cours n'écrira plus rien
  setStatus(id, 'abandoned', { progress: null });
  addMessage(id, 'event', 'abandoned', 'Demande abandonnée.');
  deleteSamples(id);
  audit(user.id, 'session.abandon', 'session', id);
}

// ------------------------------------------------------------------ Vue pour l'interface

export function sessionView(id: string, user: User, advanced: boolean, previewUrl: (attemptId: number) => string) {
  const s = ownSession(id, user);
  const { card } = findCard(s.card_id);
  const attempts = all<AttemptRow>('SELECT * FROM gen_attempts WHERE session_id = ? ORDER BY attempt', [id]);
  const final = attempts.find((a) => a.id === s.final_attempt_id) ?? attempts[attempts.length - 1];
  const report = json.parse<CheckReport | null>(final?.report, null);
  const showDetail = advanced || user.role === 'admin';
  const profiles = json.parse<FileProfile[]>(s.profiles, []);
  return {
    messages: sessionMessages(s, attempts),
    iterating: !!s.base_attempt_id,
    canWrite: WRITABLE.includes(s.status),
    progressLog: ['analyzing', 'generating'].includes(s.status) ? readLog(id) : [],
    now: Date.now(),
    id: s.id,
    status: s.status,
    progress: s.progress,
    card: { id: card.id, title: card.title, icon: card.icon },
    mode: s.mode,
    baseToolId: s.base_tool_id,
    description: s.description,
    questions: json.parse<{ id: string; question: string; choices: string[]; allowFreeText: boolean }[] | null>(s.questions, null),
    answers: json.parse<QA[]>(s.answers, []),
    plan: json.parse<Plan | null>(s.plan, null),
    userMessage: s.user_message,
    errorDetail: showDetail ? s.error_detail : null,
    profiles,
    filesShared: s.files_shared,
    attempts: attempts.map((a) => ({ attempt: a.attempt, status: a.status })),
    report: userReport(report),
    reportDetail: showDetail ? report : null,
    code: showDetail && final ? final.draft : null,
    manifest: final?.manifest ? json.parse(final.manifest, null) : null,
    beforeAfter: final?.before_after ? json.parse<BeforeAfter | null>(final.before_after, null) : null,
    previewUrl: s.status === 'ready' && s.final_attempt_id ? previewUrl(s.final_attempt_id) : null,
  };
}

export interface ChatMessage {
  id: string;
  role: MessageRole;
  kind: string;
  text: string;
  data: Record<string, unknown> | null;
  at: string;
}

/** Messages d'une session, enrichis du résumé des contrôles ; reconstitués pour les sessions antérieures au fil de conversation. */
function sessionMessages(s: SessionRow, attempts?: AttemptRow[]): ChatMessage[] {
  const rows = all<MessageRow>('SELECT * FROM session_messages WHERE session_id = ? ORDER BY id', [s.id]);
  if (!rows.length) return legacyMessages(s);
  const list = attempts ?? all<AttemptRow>('SELECT id, report, status FROM gen_attempts WHERE session_id = ?', [s.id]);
  return rows.map((m) => {
    const data = json.parse<Record<string, unknown> | null>(m.data, null);
    if ((m.kind === 'result' || m.kind === 'import-report') && data && typeof data.attemptId === 'number') {
      const a = list.find((x) => x.id === data.attemptId);
      data.report = userReport(json.parse<CheckReport | null>(a?.report, null));
    }
    return { id: `${s.id}-${m.id}`, role: m.role, kind: m.kind, text: m.text, data, at: m.created_at };
  });
}

function legacyMessages(s: SessionRow): ChatMessage[] {
  const out: ChatMessage[] = [];
  const push = (role: MessageRole, kind: string, text: string, data: Record<string, unknown> | null = null) =>
    out.push({ id: `${s.id}-l${out.length}`, role, kind, text, data, at: s.created_at });
  push('user', 'request', s.description);
  const answers = json.parse<QA[]>(s.answers, []);
  if (answers.length) push('user', 'answers', answers.map((a) => `${a.question} → ${a.answer}`).join('\n'), { answers });
  const plan = json.parse<Plan | null>(s.plan, null);
  if (plan) push('assistant', 'plan', plan.summary, { plan });
  if (s.status === 'published') {
    const v = one<{ tool_id: string; version: number }>('SELECT tool_id, version FROM tool_versions WHERE session_id = ?', [s.id]);
    push('event', 'published', v ? `Publié dans le catalogue (version ${v.version}).` : 'Publié dans le catalogue.', v ? { toolId: v.tool_id, version: v.version } : null);
  } else if (s.user_message && ['refused', 'failed', 'error'].includes(s.status)) push('assistant', s.status, s.user_message);
  return out;
}

/** Historique complet d'un outil : la session de création puis celles de chaque adaptation, dans l'ordre. */
export function toolConversation(toolId: string, user: User) {
  const tool = getTool(toolId);
  if (!tool || !canView(tool, user)) throw new UserError('Outil introuvable', 404);
  if (!canEdit(tool, user) && user.role !== 'admin') return { sessions: [] };
  const sessions = all<SessionRow & { version: number | null }>(
    `SELECT s.*, v.version FROM gen_sessions s LEFT JOIN tool_versions v ON v.session_id = s.id AND v.tool_id = ?
      WHERE v.tool_id IS NOT NULL OR (s.base_tool_id = ? AND s.mode = 'version' AND s.status <> 'abandoned')
      ORDER BY s.created_at, s.rowid`,
    [toolId, toolId],
  );
  return {
    sessions: sessions.map((s) => ({ id: s.id, mode: s.mode, status: s.status, version: s.version, createdAt: s.created_at, messages: sessionMessages(s) })),
  };
}

export function getAttempt(id: number): AttemptRow | undefined {
  return one<AttemptRow>('SELECT * FROM gen_attempts WHERE id = ?', [id]);
}
