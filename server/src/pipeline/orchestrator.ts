/**
 * Orchestrateur du pipeline de génération :
 * cadrage → clarification → reformulation → génération → contrôles (+ boucle de correction) → aperçu → publication.
 * Indépendant du type d'outil : toute la partie spécifique est déléguée au module générateur.
 */
import { workflowsForAuthor } from '../workflows/appRuns.ts';
import { renderPrompt } from '../core/promptTemplates.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { z } from 'zod';
import { audit } from '../core/audit.ts';
import type { User } from '../core/auth.ts';
import { dataDir, getAppConfig } from '../core/config.ts';
import { all, json, one, run, tx } from '../core/db.ts';
import { diagnosticsFor } from '../core/toolErrors.ts';
import { currentDependencies, findDependency, type DependenciesDoc } from '../core/dependencies.ts';
import { currentPolicy, resolveRules, type PolicyDoc, type RuleSet } from '../core/policy.ts';
import { currentSkill, withFiles, type Skill } from '../core/skills.ts';
import { allowedCapabilities, extractCapabilities, isEmpty, NO_CAPABILITIES, type Capabilities, type CapabilityKind } from '../core/capabilities.ts';
import { PRINT_UNDECLARED, staticAnalysis } from '../checks/static.ts';
import { allowedOperations, describeOperation } from '../core/connectors.ts';
import { agentNeeds, agentsForAuthor } from '../studio/lookup.ts';
import { refusalMessage, userReport } from '../core/reportView.ts';
import { InfraError } from '../checks/runtime.ts';
import { summarize, type BeforeAfter, type CheckReport, type CheckResult } from '../checks/types.ts';
import { callLlm, providerForUser } from '../llm/gateway.ts';
import { LlmConfigError, LlmError, type LlmProvider, type LlmRequest, type LlmResponse } from '../llm/types.ts';
import { budgetSentence, classifyLlmError, llmUserMessage, providerDetail, type LlmSituation } from '../llm/explain.ts';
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
import { buildDocRequest, buildDocRevisionRequest, checkDoc, describeForDoc, DOC_MAX_CHARS, DOC_SECTIONS, wordCount, type DocContext } from './documentation.ts';
import { decodeImport, fallbackPlan, IMPORT_EXTENSIONS, IMPORT_MAX_BYTES, prepareImport } from './importer.ts';
import { mechanicalFix } from './importFix.ts';
import { applyFragmentAnswer, buildFragmentRequest, locateFragments } from './importRepair.ts';
import { buildSecurityReport, type SecurityReport } from './importReport.ts';
import {
  analysisPdfContent,
  buildEvaluationRequest,
  buildRetroRequest,
  buildRetroUpdateRequest,
  computeMetrics,
  condenseForAnalysis,
  decide,
  EvaluationSchema,
  parseRetro,
  redesignSpec,
  type AnalysisState,
  type Evaluation,
} from './importAssess.ts';
import { canEdit, canView, getTool } from '../catalog/access.ts';
import { findSimilar, type SimilarSearch } from '../catalog/similar.ts';
import { scheduleSpec } from '../catalog/specs.ts';
import { inCatalog, subscribe } from '../catalog/subscriptions.ts';
import { buildAnalyzeRequest, buildAnswerRequest, buildReviewRequest, SIMILAR_MAX } from './prompts.ts';
import { isTable, profileFile, type FileProfile } from './profile.ts';
import { prepareFiles, profileOnly, type SharedFiles } from './sharing.ts';
import { purgeToolStorage } from '../storage/stores.ts';
import { workflowCard, workflowSkills } from '../workflows/assistant.ts';
import { closeStep, estimate, openStep, plural, type ProgressStep, type StepOptions } from './progress.ts';
import { assertNotSolutionOwned } from '../core/solutionGuard.ts';

export class UserError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    /** Code lisible par l'interface (ex. consent_required : proposer « Se connecter »). */
    readonly code?: string,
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
  mode: 'new' | 'version' | 'duplicate' | 'import' | 'doc';
  final_attempt_id: number | null;
  base_attempt_id: number | null;
  import_source: string | null;
  pending_message: string | null;
  import_analysis: string | null;
  import_evaluation: string | null;
  user_message: string | null;
  skill_version: number | null;
  policy_version: number | null;
  deps_version: number | null;
  error_detail: string | null;
  /** Publication demandée (nom, visibilité…), en attente de la documentation ; mode « doc » : version documentée. */
  publish_request: string | null;
  /** Documentation rédigée, en cours de relecture (DocDraft). */
  doc: string | null;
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
type Phase = 'analyze' | 'generate' | 'import' | 'import-fix' | 'retro' | 'evaluate' | 'doc';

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
        unexpectedFailure(id, phase, e);
      }),
    )
    .finally(() => {
      if (jobs.get(id)?.token === token) jobs.delete(id);
      if (promises.get(id) === p) promises.delete(id);
    });
  promises.set(id, p);
}

/**
 * Erreur imprévue d'un traitement en arrière-plan : la conversation dit à quelle étape et pourquoi, et propose de
 * relancer l'étape (une cause passagère ou corrigée entre-temps par un administrateur ne demande rien d'autre).
 */
function unexpectedFailure(id: string, phase: Phase, e: unknown) {
  const step = readLog(id).findLast((x) => x.state === 'running')?.label;
  const reason = String((e as Error)?.message ?? e).replace(/\s+/g, ' ').trim().slice(0, 300);
  const where = step ? ` pendant l'étape « ${step} »` : '';
  setStatus(
    id,
    'error',
    {
      progress: null,
      user_message:
        `La Forge a rencontré un problème imprévu${where}${reason ? ` : ${reason}${/[.!?…]$/.test(reason) ? '' : '.'}` : '.'} ` +
        "Vous pouvez relancer : si le problème revient, signalez-le à l'administrateur de la Forge.",
      error_detail: String((e as Error)?.stack ?? e),
    },
    { phase, retry: true, cause: 'internal' },
  );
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
  const raw = (e as Error)?.message ?? String(e);
  // Cause reconnue : le message du fournisseur, sans son enveloppe JSON ; sinon la réponse brute, pour le diagnostic.
  const detail = info.kind === 'other' ? raw : providerDetail(raw);
  setStatus(id, 'error', { progress: null, user_message: llmUserMessage(e, action, situation), error_detail: detail }, { phase, retry: info.retry, cause: info.kind });
}

function progress(id: string, text: string) {
  checkpoint(id);
  run("UPDATE gen_sessions SET progress = ?, updated_at = datetime('now') WHERE id = ?", [text, id]);
}

// ------------------------------------------------------------------ Journal d'avancement

export type { ProgressStep } from './progress.ts';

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
function startStep(id: string, label: string, opts: StepOptions = {}) {
  writeLog(id, openStep(readLog(id), label, opts));
  progress(id, `${label}…`);
}

/** Clôt l'étape en cours, avec d'éventuels commentaires. */
function endStep(id: string, state: ProgressStep['state'] = 'done', details?: string[]) {
  const log = readLog(id);
  if (!log.some((x) => x.state === 'running')) return;
  writeLog(id, closeStep(log, state, details));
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

/** Le type « workflow », tel que l'analyse d'un outil le présente pour signaler une bascule possible ; null s'ils sont fermés. */
function workflowAlternative(): { title: string; description: string; scope: string } | null {
  const card = workflowCard();
  if (!card) return null;
  return { title: card.title, description: card.description, scope: workflowSkills().map((s) => s.skill.scope.trim()).join('\n') };
}

/** Formats et taille des fichiers d'exemple (à la création comme en réponse aux questions). */
function checkSampleFiles(accepted: string[], files: SampleFile[]) {
  const cfg = getAppConfig().uploads;
  for (const f of files) {
    if (!accepted.includes(extname(f.name).toLowerCase()))
      throw new UserError(`Le fichier « ${f.name} » n'est pas accepté. Formats possibles : ${accepted.join(', ')}.`);
    if (f.data.length > cfg.maxFileMb * 1024 * 1024) throw new UserError(`Le fichier « ${f.name} » dépasse ${cfg.maxFileMb} Mo.`);
  }
}

function profileSamples(files: SampleFile[]): FileProfile[] {
  return files.map((f) => {
    try {
      return profileFile(f.data, f.name);
    } catch {
      throw new UserError(`Le fichier « ${f.name} » n'a pas pu être lu. Vérifiez qu'il n'est pas endommagé ni protégé par un mot de passe.`);
    }
  });
}

/** Range les fichiers d'exemple d'une demande, numérotés à partir de `from` (fichiers déjà joints). */
function storeSamples(id: string, files: SampleFile[], from: number): { name: string; path: string }[] {
  const dir = samplesDir(id);
  return files.map((f, i) => {
    mkdirSync(dir, { recursive: true });
    const path = resolve(dir, `${from + i}${extname(f.name).toLowerCase()}`);
    writeFileSync(path, f.data);
    return { name: f.name.replace(/[^\w.\- ()À-ÿ]/g, '_'), path };
  });
}

/** Séries de questions au plus avant le plan ; ensuite, des hypothèses. */
export const MAX_QUESTION_ROUNDS = 3;

/** Séries de questions auxquelles l'utilisateur a répondu depuis sa dernière demande ou son dernier message. */
function questionRounds(id: string): number {
  return (
    one<{ n: number }>(
      `SELECT count(*) AS n FROM session_messages WHERE session_id = ? AND kind = 'answers'
         AND id > COALESCE((SELECT max(id) FROM session_messages WHERE session_id = ? AND role = 'user' AND kind <> 'answers'), 0)`,
      [id, id],
    )?.n ?? 0
  );
}

/** Demande d'un nouvel outil, avec les réponses et les fichiers d'exemple : reprise telle quelle dans un workflow. */
export function sessionRequest(id: string, user: User): { description: string; files: SampleFile[] } {
  const s = ownSession(id, user);
  if (s.mode !== 'new') throw new UserError('Seule une nouvelle demande peut être reprise dans un workflow.');
  const answers = json.parse<QA[]>(s.answers, []);
  const description = answers.length ? `${s.description}\n\nPrécisions :\n${answers.map((a) => `- ${a.question} → ${a.answer}`).join('\n')}` : s.description;
  return { description: description.slice(0, 4000), files: loadSamples(s) };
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
  checkSampleFiles(module.manifest.inputs.acceptedFiles, args.files);
  const mode = args.mode ?? 'new';
  if (args.baseToolId) {
    const tool = getTool(args.baseToolId);
    if (!tool || !canView(tool, args.user)) throw new UserError('Outil introuvable', 404);
    if (mode === 'version' && !canEdit(tool, args.user)) throw new UserError('Seul le propriétaire peut créer une nouvelle version.', 403);
    if (mode === 'version') assertNotSolutionOwned('app', tool.id);
  }

  // Profilage local : seul envoi au modèle s'il ne sait pas lire de fichiers (voir sharing.ts).
  const profiles = profileSamples(args.files);
  const id = randomBytes(9).toString('base64url');
  const stored = storeSamples(id, args.files, 0);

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
      files: z.boolean().optional(),
      /** Besoin qui relève plutôt d'un workflow : pourquoi (proposition de bascule, l'utilisateur garde le choix). */
      workflow: z.string().optional(),
    })
    .optional(),
  refusal: z.object({ reason: z.string().default('hors-cadre'), message: z.string() }).optional(),
  /** Outils existants qui répondent au même besoin (parmi les candidats fournis) : un champ mal formé est ignoré. */
  similar: z
    .array(z.object({ id: z.coerce.string(), why: z.string().default(''), difference: z.string().default('') }))
    .optional()
    .catch(undefined),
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
  const rounds = pending ? 0 : questionRounds(id);
  const profiles = json.parse<FileProfile[]>(s.profiles, []);
  resetLog(id);
  // Outils existants proches : une fois par demande, à sa première analyse (jamais pour une version, une copie, un import).
  const similar = await searchSimilar(id, s, !pending && !answers.length && rounds === 0);
  const make = (dataBlock: string) =>
    buildAnalyzeRequest({
      userId: s.user_id,
      cardTitle: card.title,
      skill,
      description: pending?.description ?? s.description,
      answers,
      dataBlock,
      rounds,
      maxRounds: MAX_QUESTION_ROUNDS,
      baseToolSummary: baseToolSummary(s),
      lastMessage: pending?.text,
      diagnostics: diagnosticsFor({ id, base_attempt_id: pending ? pending.baseAttempt : s.base_attempt_id, base_tool_id: s.base_tool_id }, 3000) || undefined,
      // Filet : une nouvelle demande qui relève d'un workflow le signale (seulement si les workflows sont ouverts).
      workflow: s.mode === 'new' && !s.base_attempt_id && !pending ? workflowAlternative() : undefined,
      similar: similar?.candidates,
    });
  let parsed: z.infer<typeof AnalyzeSchema>;
  try {
    const provider = await providerForUser(s.user_id, 'analysis');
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
  } else {
    const next: Deferred =
      parsed.status === 'questions' && parsed.questions?.length && rounds < MAX_QUESTION_ROUNDS
        ? { kind: 'questions', questions: parsed.questions.slice(0, 3).map((q, i) => ({ ...q, id: q.id || `q${i + 1}`, choices: q.choices.slice(0, 6) })) }
        : parsed.plan
          ? { kind: 'plan', plan: parsed.plan }
          : { kind: 'error' };
    // Outils existants proposés : la demande s'arrête là, le temps de les regarder. Questions ou plan suivent si
    // l'utilisateur choisit de créer quand même (ou écrit dans la conversation), sans nouvel appel à l'IA.
    if (similar && next.kind !== 'error' && proposeSimilar(id, s.user_id, similar, parsed.similar ?? [], next)) setStatus(id, 'similar', { progress: null });
    else applyOutcome(id, next);
  }
  audit(s.user_id, `session.${parsed.status}`, 'session', id);
}

type Deferred =
  | { kind: 'questions'; questions: { id: string; question: string; choices: string[]; allowFreeText: boolean }[] }
  | { kind: 'plan'; plan: NonNullable<z.infer<typeof AnalyzeSchema>['plan']> }
  | { kind: 'error' };

/** Résultat du cadrage présenté à l'utilisateur : questions, plan à valider, ou demande à préciser. */
function applyOutcome(id: string, next: Deferred) {
  if (next.kind === 'questions') {
    addMessage(id, 'assistant', 'questions', 'Quelques précisions avant de commencer :', { questions: next.questions });
    setStatus(id, 'questions', { progress: null, questions: JSON.stringify(next.questions) });
  } else if (next.kind === 'plan') {
    addMessage(id, 'assistant', 'plan', next.plan.summary, { plan: next.plan });
    setStatus(id, 'plan', { progress: null, plan: JSON.stringify(next.plan) });
  } else {
    setStatus(id, 'error', { progress: null, user_message: "Nous n'avons pas pu reformuler votre demande. Pouvez-vous la préciser ?", error_detail: 'Réponse de cadrage incomplète' });
  }
}

// ------------------------------------------------------------------ Outils similaires

/**
 * Recherche des outils proches pour la première analyse d'une nouvelle demande. Ne bloque jamais : sans résultat ou
 * en cas d'erreur, l'analyse continue sans candidats (l'erreur est journalisée dans l'audit).
 */
async function searchSimilar(id: string, s: SessionRow, first: boolean): Promise<SimilarSearch | null> {
  if (!first || s.mode !== 'new' || s.base_attempt_id) return null;
  if (one('SELECT 1 FROM session_messages WHERE session_id = ? AND kind = ?', [id, 'similar'])) return null;
  const user = one<User>('SELECT * FROM users WHERE id = ?', [s.user_id]);
  if (!user) return null;
  try {
    startStep(id, 'Recherche d’outils existants proches de votre demande');
    const r = await findSimilar(user, s.description);
    endStep(id, 'done', [r.candidates.length ? `${plural(r.candidates.length, 'outil')} à examiner` : 'Aucun outil proche']);
    if (r.degraded) audit(s.user_id, 'session.similar-degraded', 'session', id, { error: r.degraded });
    return r.candidates.length ? r : null;
  } catch (e) {
    if (e instanceof Cancelled) throw e;
    endStep(id, 'done', ['Recherche indisponible : la demande continue sans elle.']);
    audit(s.user_id, 'session.similar-error', 'session', id, { error: (e as Error).message });
    return null;
  }
}

/** Message « outils similaires » : seulement ceux que l'IA a retenus PARMI les candidats (jamais un autre identifiant). */
function proposeSimilar(id: string, userId: number, search: SimilarSearch, chosen: { id: string; why: string; difference: string }[], next: Deferred): boolean {
  const byId = new Map(search.candidates.map((c) => [c.id, c]));
  const seen = new Set<string>();
  const tools = chosen
    .filter((c) => byId.has(c.id) && !seen.has(c.id) && seen.add(c.id))
    .slice(0, SIMILAR_MAX)
    .map((c) => {
      const t = getTool(c.id)!;
      const owner = one<{ display_name: string }>('SELECT display_name FROM users WHERE id = ?', [t.owner_id]);
      const hasDoc = Boolean(one('SELECT 1 FROM tool_versions WHERE tool_id = ? AND version = ? AND doc IS NOT NULL', [t.id, t.current_version]));
      return {
        id: t.id,
        name: t.name,
        description: t.description ?? '',
        cardId: t.card_id,
        version: t.current_version,
        owner: owner?.display_name ?? '',
        mine: t.owner_id === userId,
        inCatalog: inCatalog(t),
        hasDoc,
        why: c.why.trim().slice(0, 400),
        difference: c.difference.trim().slice(0, 400),
      };
    });
  audit(userId, 'session.similar', 'session', id, {
    method: search.method,
    candidates: search.candidates.map((c) => ({ id: c.id, ...c.score })),
    proposed: tools.map((t) => t.id),
  });
  if (!tools.length) return false;
  addMessage(
    id,
    'assistant',
    'similar',
    tools.length === 1 ? 'Un outil existant répond peut-être déjà à votre besoin :' : 'Des outils existants répondent peut-être déjà à votre besoin :',
    { tools, next },
  );
  return true;
}

/** Fin de la pause « outils similaires » : questions ou plan mis de côté, présentés maintenant. */
function resumeAfterSimilar(id: string) {
  const msg = one<{ id: number; data: string | null }>("SELECT id, data FROM session_messages WHERE session_id = ? AND kind = 'similar' ORDER BY id DESC LIMIT 1", [id]);
  const data = json.parse<{ next?: Deferred }>(msg?.data ?? null, {});
  applyOutcome(id, data.next ?? { kind: 'error' });
}

/** essayé (visionneuse), page de l'outil ouverte, abonnement, documentation lue, ou « créer quand même ». */
export type SimilarChoice = 'try' | 'open' | 'subscribe' | 'doc' | 'dismiss';

/** Choix de l'utilisateur devant les outils similaires : audit ; « subscribe » abonne, « dismiss » reprend la demande. */
export function similarChoice(id: string, user: User, choice: SimilarChoice, toolId?: string): void {
  const s = ownSession(id, user);
  const msg = one<{ id: number; data: string | null }>("SELECT id, data FROM session_messages WHERE session_id = ? AND kind = 'similar' ORDER BY id DESC LIMIT 1", [s.id]);
  if (!msg) throw new UserError('Aucun outil similaire proposé pour cette demande.', 404);
  const data = json.parse<{ tools: { id: string }[]; choices?: { choice: string; toolId?: string; at: string }[] }>(msg.data, { tools: [] });
  if (choice !== 'dismiss' && !data.tools.some((t) => t.id === toolId)) throw new UserError('Outil non proposé pour cette demande.', 404);
  if (choice === 'subscribe') subscribe(toolId!, user);
  data.choices = [...(data.choices ?? []), { choice, ...(toolId && choice !== 'dismiss' ? { toolId } : {}), at: new Date().toISOString() }];
  run('UPDATE session_messages SET data = ? WHERE id = ?', [JSON.stringify(data), msg.id]);
  audit(user.id, 'session.similar-choice', 'session', id, { choice, toolId });
  if (choice === 'dismiss' && s.status === 'similar') resumeAfterSimilar(id);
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
    const provider = await providerForUser(s.user_id, 'analysis');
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

/**
 * Réponses à une série de questions, éventuellement avec des fichiers d'exemple (quand l'IA en demande un) : ils
 * rejoignent ceux de la demande. Les réponses s'ajoutent à celles des séries précédentes.
 */
/** Fichiers d'exemple joints en cours de conversation : contrôlés, profilés et ajoutés à ceux de la demande. */
function attachSamples(s: SessionRow, files: SampleFile[]): { name: string; path: string }[] {
  if (!files.length) return [];
  const { module } = findCard(s.card_id);
  const already = json.parse<{ name: string; path: string }[]>(s.sample_files, []);
  const max = getAppConfig().uploads.maxFiles;
  if (already.length + files.length > max) throw new UserError(`Vous pouvez joindre au maximum ${max} fichiers à une demande.`);
  checkSampleFiles(module.manifest.inputs.acceptedFiles, files);
  const profiles = profileSamples(files);
  const added = storeSamples(s.id, files, already.length);
  run('UPDATE gen_sessions SET sample_files = ?, profiles = ? WHERE id = ?', [
    JSON.stringify([...already, ...added]),
    JSON.stringify([...json.parse<FileProfile[]>(s.profiles, []), ...profiles]),
    s.id,
  ]);
  return added;
}

export function answerQuestions(id: string, user: User, answers: Record<string, string>, files: SampleFile[] = []): void {
  const s = ownSession(id, user);
  if (s.status !== 'questions') throw new UserError('Aucune question en attente.');
  const questions = json.parse<{ id: string; question: string }[]>(s.questions, []);
  const qa: QA[] = questions.map((q) => ({ question: q.question, answer: String(answers[q.id] ?? '').slice(0, 500) || '(pas de préférence)' }));
  const added = attachSamples(s, files);
  const all = [...json.parse<QA[]>(s.answers, []), ...qa];
  addMessage(id, 'user', 'answers', qa.map((a) => `${a.question} → ${a.answer}`).join('\n'), { answers: qa, ...(added.length ? { files: added.map((f) => f.name) } : {}) });
  setStatus(id, 'analyzing', { answers: JSON.stringify(all), progress: 'Prise en compte de vos réponses…' });
  if (added.length) audit(user.id, 'session.files', 'session', id, { files: added.map((f) => f.name) });
  background(id, 'analyze', () => analyze(id));
}

export function reviseDescription(id: string, user: User, description: string): void {
  const s = ownSession(id, user);
  if (!['plan', 'questions', 'refused', 'failed', 'error', 'ready', 'answered', 'similar'].includes(s.status)) throw new UserError('La demande ne peut pas être modifiée maintenant.');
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
const WRITABLE = ['plan', 'questions', 'refused', 'failed', 'error', 'ready', 'nonconforming', 'stopped', 'answered', 'doc_review', 'similar'];

/**
 * Message libre dans la conversation. L'analyse dit s'il s'agit d'une simple question (réponse, rien ne change) ou
 * d'une modification : il complète alors la demande au lieu de la remplacer, et si un outil est en cours d'essai, la
 * modification porte sur son code (et non sur une page blanche). D'ici là, le message reste en attente.
 */
export function sendMessage(id: string, user: User, message: string, files: SampleFile[] = []): void {
  let s = ownSession(id, user);
  // Un fichier joint sans texte : le message le dit, pour que l'analyse en tienne compte.
  if (!message.trim() && files.length)
    message = `${files.length > 1 ? 'Voici des fichiers' : 'Voici un fichier'} d'exemple : ${files.map((f) => f.name).join(', ')}.`;
  // Écrire pendant la pause « outils similaires » vaut « créer quand même » : la demande reprend, ce message la complète.
  if (s.status === 'similar' && message.trim().length >= 2) {
    similarChoice(id, user, 'dismiss');
    s = ownSession(id, user);
  }
  if (s.mode === 'doc') throw new UserError('Pour faire modifier la documentation, utilisez le champ prévu sous celle-ci.');
  if (!WRITABLE.includes(s.status)) throw new UserError('Patientez : la Forge traite votre demande.');
  const text = message.trim();
  if (text.length < 2) throw new UserError('Votre message est vide.');
  if (text.length > 4000) throw new UserError('Votre message est trop long (4 000 caractères maximum).');
  if (files.length && s.mode === 'import') throw new UserError('Pour un outil importé, joignez les fichiers dans une nouvelle version.');

  // Analyse fonctionnelle d'un outil importé en attente de validation : le message la corrige (sans renvoyer le code).
  const analysis = json.parse<AnalysisState | null>(s.import_analysis, null);
  const lastAssistant = one<{ kind: string }>("SELECT kind FROM session_messages WHERE session_id = ? AND role = 'assistant' ORDER BY id DESC LIMIT 1", [id]);
  if (s.mode === 'import' && s.status === 'nonconforming' && analysis && !analysis.validated && lastAssistant?.kind === 'retro') {
    answerRetro(id, user, { remark: text });
    return;
  }

  // Import dont l'analyse n'a pas abouti (arrêtée ou en erreur) : on la relance, avec cette précision.
  if (s.mode === 'import' && !s.base_attempt_id && !one('SELECT 1 FROM gen_attempts WHERE session_id = ?', [id])) {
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
  // Pendant la documentation (relecture, rédaction arrêtée ou en erreur), un message modifie l'outil en essai.
  const iterable = status === 'ready' || status === 'nonconforming' || status === 'doc_review' || inDocStep(s);
  const base = previous?.description ?? s.description;
  const parts = base.trim() ? [base] : [];
  const answers = previous ? [] : json.parse<QA[]>(s.answers, []);
  if (answers.length) parts.push(`Précisions apportées :\n${answers.map((a) => `- ${a.question} → ${a.answer}`).join('\n')}`);
  let baseAttempt = previous ? previous.baseAttempt : s.base_attempt_id;
  if (!parts.length) {
    // Première demande après une simple question : ce message devient la demande.
    parts.push(text);
  } else if (iterable && s.final_attempt_id) {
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

  const added = attachSamples(s, files);
  addMessage(id, 'user', 'message', text, added.length ? { files: added.map((f) => f.name) } : undefined);
  if (added.length) audit(user.id, 'session.files', 'session', id, { files: added.map((f) => f.name) });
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

/** Même code, aux espaces près. */
function sameCode(a: string, b: string): boolean {
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
  return norm(a) === norm(b);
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

async function llmReview(source: string, sessionId: string, userId: number, rule: { title: string }, declared: string[]): Promise<CheckResult> {
  const base = { ruleId: 'review.llm', title: rule.title, category: 'review' as const, severity: 'warning' as const };
  try {
    const res = await callLlm(await providerForUser(userId, 'review'), buildReviewRequest(source, declared), sessionId);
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
    const info = classifyLlmError(e);
    const note = info.kind === 'budget' ? `Relecture non faite : ${budgetSentence(info.budget)}` : `Relecture indisponible : ${providerDetail((e as Error).message)}`;
    return { ...base, verdict: 'skipped', findings: [], note };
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
  /**
   * Code soumis à la relecture par une seconde IA : par défaut tout l'outil ; null = pas de relecture (outil importé,
   * dont le code n'est envoyé à aucune IA sans l'accord de l'utilisateur).
   */
  review?: string | null;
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
  const reviewSource = c.review === undefined ? c.module.reviewSource(artifact) : c.review;
  if (reviewSource !== null && getAppConfig().pipeline.llmReview && reviewRule?.enabled && !results.some((r) => r.verdict === 'fail' && r.severity === 'blocking')) {
    let reviewer: LlmProvider | undefined;
    try {
      reviewer = await providerForUser(c.userId, 'review');
    } catch {
      // Pas de service d'IA configuré : la relecture, consultative, est simplement omise.
    }
    if (reviewer) {
      startStep(id, 'Relecture du code par une seconde IA', { group, estimateMs: estimate('review', reviewer.model) });
      // Accès déclarés par l'outil : la relecture ne les confond pas avec une fuite (règles de la plateforme).
      let declared: string[] = [];
      try {
        declared = describeForDoc(extractCapabilities(artifact.content).capabilities);
      } catch {
        // Artefact sans capacités lisibles : relecture sans accès déclaré.
      }
      const review = await llmReview(reviewSource, id, c.userId, reviewRule, declared);
      results.push(review);
      endStep(
        id,
        review.verdict === 'fail' ? 'warning' : review.verdict === 'skipped' ? 'skipped' : 'done',
        [review.verdict === 'fail' ? `${plural(review.findings.length, "point")} signalé${review.findings.length > 1 ? 's' : ''} (avis consultatif, non bloquant).` : review.verdict === 'skipped' ? `${review.note?.startsWith('Relecture non faite') ? review.note : 'Relecture indisponible.'} Avis consultatif : l'outil a passé les contrôles de sécurité.` : 'Aucun problème signalé.'],
      );
    }
  }
  return { results, beforeAfter };
}

/** Accès déclarés par l'outil, en clair pour l'utilisateur (journal d'avancement). */
/**
 * Outil importé qui imprime (window.print) : l'impression est déclarée d'office, sans toucher au code. C'est la seule
 * correction nécessaire, et elle n'ouvre que l'impression du navigateur à cet outil (bac à sable avec allow-modals).
 */
function declarePrint(draft: Draft, rules: RuleSet, kinds: readonly CapabilityKind[]): Draft {
  if (!kinds.includes('print') || draft.manifest.capabilities?.print) return draft;
  const found = staticAnalysis(draft.source, rules).results.find((r) => r.ruleId === 'js.dialogs');
  if (!found?.findings.some((f) => f.message === PRINT_UNDECLARED)) return draft;
  return { ...draft, manifest: { ...draft.manifest, capabilities: { ...(draft.manifest.capabilities ?? NO_CAPABILITIES), print: true } } };
}

function describeCapabilities(c: Capabilities | undefined): string[] {
  if (!c) return [];
  return [
    ...c.slots.map((s) => `Accès déclaré : « ${s.label} » (${s.access === 'read' ? 'lecture' : 'enregistrement, sans écraser de fichier'}), dossier choisi par l'utilisateur.`),
    ...(c.settings ? ["Accès déclaré : réglages de l'utilisateur conservés par la Forge."] : []),
    ...(c.print ? ["Accès déclaré : impression par le navigateur (papier ou PDF)."] : []),
    ...(c.dialogs ? ["Accès déclaré : messages et questions affichés par la Forge, au nom de l'outil."] : []),
    ...(c.stores ?? []).map(
      (s) =>
        `Espace de stockage : « ${s.label} » (${s.type === 'data' ? 'données' : 'fichiers'}, ${s.scope === 'user' ? 'propre à chaque utilisateur' : s.edit === 'users' ? 'commun, modifiable par tous les utilisateurs' : 'commun, modifiable par le concepteur seul'}${s.personal ? ', données personnelles' : ''}), conservé par la Forge.`,
    ),
    ...(c.connectors ?? []).map((ref) => {
      const d = describeOperation(ref);
      return `Accès déclaré : « ${d?.label ?? ref} » (${d?.connector ?? 'connecteur'}), interrogé par la Forge, en lecture.`;
    }),
    // Agents intégrés : ce qu'ils utilisent est hérité par l'outil (lu à chaque ouverture, dans leur version en vigueur).
    ...agentNeeds(c.agents ?? []).flatMap((a) => [
      `Agent intégré : « ${a.name} »${a.operations.length || a.stores.length ? ', qui utilise :' : ', sans service ni espace de stockage.'}`,
      ...a.operations.map(
        (o) =>
          `  · « ${o.label} » (${o.connector}), ${o.effect === 'read' ? 'en lecture' : 'en modification, confirmée par l’utilisateur'}, ${o.userAuthorization ? 'avec le compte de l’utilisateur (connexion demandée)' : 'avec le compte de la Forge'}.`,
      ),
      ...a.stores.map(
        (st) => `  · espace « ${st.label} » de l'application « ${st.toolName} », ${st.access === 'read' ? 'en lecture' : 'en lecture et modification, confirmée par l’utilisateur'}${st.personal ? ', données personnelles' : ''}.`,
      ),
    ]),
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
  const rules = resolveRules(policy.content, module.manifest.mandatoryChecks);
  const cfg = getAppConfig().pipeline;
  const plan = json.parse<Plan>(s.plan, { title: '', summary: s.description, steps: [], toolName: 'Outil', toolDescription: '' });
  const profiles = json.parse<FileProfile[]>(s.profiles, []);
  // Le test d'exécution sur fichiers d'exemple ne porte que sur les tableaux.
  const samples = loadSamples(s).filter((f) => isTable(f.name));
  run('UPDATE gen_sessions SET skill_version = ?, policy_version = ?, deps_version = ? WHERE id = ?', [skillV.version, policy.version, deps.version, id]);

  const allowedDependencies = skillV.content.dependencies.flatMap((d) => {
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
  // Volet « fichiers » du skill (consignes, contrôles, essai sur les fichiers d'exemple) : tableaux d'exemple joints,
  // plan validé qui annonce un traitement de fichiers déposés, ou version de départ qui expose déjà le point d'entrée de test.
  const skill = withFiles(skillV.content, samples.length > 0 || plan.files === true || /window\.__forge\b/.test(baseSource ?? ''));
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
    allowedAgents: allowedCapabilities(skill).includes('agent') ? agentsForAuthor(s.user_id) : [],
    allowedWorkflows: allowedCapabilities(skill).includes('workflow') ? workflowsForAuthor(s.user_id) : [],
    // Modification : erreurs relevées sur la version de départ, services en échec, échanges précédents.
    diagnostics: baseSource ? diagnosticsFor(s) || undefined : undefined,
  };

  let provider: LlmProvider;
  let files: { current: SharedFiles };
  resetLog(id);
  try {
    provider = await providerForUser(s.user_id, 'build');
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
      const answer = await callWithFiles(id, provider, files, make, profiles);
      // Un outil coupé en cours d'écriture est inutilisable, et un nouvel essai serait coupé au même endroit.
      if (answer.truncated) throw new LlmError(`Réponse coupée à la longueur maximale (${answer.usage?.outputTokens ?? '?'} tokens écrits).`, false);
      text = answer.text;
    } catch (e) {
      if (e instanceof Cancelled) throw e;
      const redesign = s.skill_id === 'html-redesign' && !baseSource;
      const situation = s.mode === 'import' && !redesign ? 'import' : baseSource ? 'conversation' : profiles.length ? 'files' : 'request';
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
    // Modification demandée mais code rendu à l'identique : ce n'est pas une correction, on redemande.
    const unchanged = Boolean(draft && baseSource && sameCode(draft.source, baseSource));
    if (unchanged) {
      results = [
        {
          ...failureResult(
            'module.unchanged',
            'Modification effectuée',
            renderPrompt('app.fabrication', 'code_inchange'),
          ),
          userMessage: "L'IA a renvoyé l'outil sans aucun changement : la modification n'a pas pu être faite.",
        },
      ];
      startStep(id, 'Vérification que le code a bien changé', { group });
      endStep(id, 'failed', ["L'IA a renvoyé le code sans aucun changement : nouvel essai."]);
    }
    if (draft && !unchanged) {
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
          : s.mode === 'import' && s.skill_id === 'html-redesign' && !s.base_attempt_id
            ? "Voici votre outil reconstruit à partir de son analyse validée : il a passé les contrôles. Essayez chaque fonction gardée ci-dessous avant de le publier."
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

  // 2. Aucune IA à ce stade : le code n'est envoyé à personne avant que l'utilisateur ait lu le rapport de sécurité.
  const plan = fallbackPlan(prep.title, fileName);
  void note;

  // 3. Mise au format de la Forge puis contrôles, exactement comme pour un outil fabriqué.
  // Outil téléchargé depuis la Forge : sa déclaration de capacités est reprise (le packaging réinsère déclaration et SDK).
  const embedded = extractCapabilities(s.import_source ?? '');
  const capabilities = embedded.error || isEmpty(embedded.capabilities) ? undefined : embedded.capabilities;
  const draft = declarePrint(
    { source: prep.source, manifest: { dependencies: prep.dependencies, assertions: [], ...(capabilities ? { capabilities } : {}) } },
    rules,
    allowedCapabilities(skill),
  );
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
    // Pas de relecture par une IA : le code importé n'est envoyé à aucune IA avant l'accord de l'utilisateur.
    const checked = await checkArtifact({ id, userId: s.user_id, module, rules, policy: policy.content, deps: deps.content, skill, samples: [], review: null }, artifact, draft.manifest);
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
  // 4. Rapport de sécurité, sans IA : ce que la Forge corrigera seule, ce qui demandera l'IA (morceaux ciblés).
  startStep(id, 'Rapport de sécurité (sans IA)');
  const allowedNames = allowed.map((d) => d.name);
  const auto = mechanicalFix(draft.source, allowedNames);
  const autoDraft = withDependencies({ ...draft, source: auto.source }, auto.dependencies);
  const afterAuto = auto.edits ? await staticResults(module, autoDraft, { rules, policy: policy.content, deps: deps.content, skill, toolName: plan.toolName }) : results;
  const remaining = afterAuto.filter((r) => r.verdict === 'fail' && r.severity === 'blocking');
  const located = remaining.length ? locateFragments(autoDraft.source, remaining, rules) : { fragments: [], unlocated: [] };
  const chars = located.fragments.reduce((n, f) => n + f.code.length, 0);
  const security = buildSecurityReport({
    fileName,
    bytes: Buffer.byteLength(s.import_source ?? '', 'utf8'),
    lines: prep.stats.lines,
    original: results,
    afterAuto: auto.edits ? afterAuto : undefined,
    autoChanges: auto.changes,
    ai: { fragments: located.fragments.length, chars, tokens: Math.ceil((chars + 6000) / 4), unlocated: located.unlocated.length },
  });
  endStep(id, 'done', [security.headline]);
  let provider: LlmProvider | undefined;
  try {
    provider = await providerForUser(s.user_id, 'analysis');
  } catch {
    // Pas de service d'IA : seule la correction automatique (sans IA) est possible.
  }
  const failures = codeFailureLines(results);
  // Tout se corrige sans IA : correction directe. Sinon, l'outil est d'abord analysé puis évalué (lots 2 et 3).
  const canFix = security.verdict === 'auto';
  const canAnalyze = security.verdict === 'ai' && !!provider;
  const retroEstimate = canAnalyze ? await aiEstimate(s.user_id, retroInputTokens(condenseForAnalysis(draft.source).code), RETRO_OUTPUT) : null;
  const text =
    `Votre outil ne respecte pas encore ${plural(failures.length, 'règle')} de sécurité bloquante${failures.length > 1 ? 's' : ''}. ` +
    (security.verdict === 'auto'
      ? "Bonne nouvelle : la Forge peut tout corriger seule, sans IA, en ne modifiant que les endroits concernés. Lisez le rapport ci-dessous, puis lancez la correction."
      : !provider
        ? "Une partie de la correction nécessite un service d'intelligence artificielle, qui n'est pas configuré pour vous."
        : "Lisez le rapport ci-dessous. Une partie de la correction demande l'IA : je vous propose d'abord d'analyser le fonctionnement de votre outil. " +
          "Vous validerez cette analyse, puis je vous dirai s'il vaut mieux le corriger ou le reconstruire.");
  addMessage(id, 'assistant', 'import-report', text, { attemptId, failures, about: plan.summary, canFix, canAnalyze, retroEstimate, security, log: readLog(id) });
  setStatus(id, 'nonconforming', { progress: null, plan: JSON.stringify(plan), final_attempt_id: attemptId, base_attempt_id: attemptId, user_message: null });
}

const morceaux = (n: number) => `${n} morceau${n > 1 ? 'x' : ''}`;

/** Ajoute des bibliothèques de la liste blanche au manifeste d'un brouillon. */
function withDependencies(draft: Draft, names: string[]): Draft {
  const dependencies = [...new Set([...draft.manifest.dependencies, ...names])];
  return { source: draft.source, manifest: { ...draft.manifest, dependencies } };
}

/** Contrôles du code seulement (sans test dans le navigateur) : rapide, pour classer les points avant correction. */
async function staticResults(
  module: GeneratorModule,
  draft: Draft,
  c: { rules: RuleSet; policy: PolicyDoc; deps: DependenciesDoc; skill: Skill; toolName: string },
): Promise<CheckResult[]> {
  try {
    const artifact = module.package(draft, { policy: c.policy, dependencies: c.deps, skill: c.skill, toolName: c.toolName });
    const out = await module.check(artifact, { rules: c.rules, policy: c.policy, dependencies: c.deps, skill: c.skill, manifest: draft.manifest, samples: [], runtime: false });
    return out.results;
  } catch (e) {
    if (!(e instanceof PackagingError)) throw e;
    const rule = c.rules.get(e.ruleId);
    return [{ ...failureResult(e.ruleId, rule?.title ?? e.ruleId, e.message, 'dependencies'), userMessage: rule?.userMessage }];
  }
}

/** Rapport de sécurité de la dernière analyse d'un outil importé (téléchargement en PDF). */
export function importSecurityReport(id: string, user: User): SecurityReport {
  ownSession(id, user);
  const m = one<{ data: string | null }>("SELECT data FROM session_messages WHERE session_id = ? AND kind = 'import-report' ORDER BY id DESC LIMIT 1", [id]);
  const security = json.parse<{ security?: SecurityReport }>(m?.data, {}).security;
  if (!security) throw new UserError('Aucun rapport de sécurité pour cette demande.', 404);
  return security;
}

/**
 * Correction d'un outil importé : d'abord les corrections mécaniques de la Forge (sans IA), puis, s'il reste des
 * problèmes, une correction CIBLÉE par l'IA des seuls morceaux de code concernés, autant de fois que permis.
 * Tous les contrôles (dont le test dans le navigateur isolé) sont relancés après chaque étape.
 */
async function importRepair(id: string): Promise<void> {
  const s = getSession(id);
  const module = getModule(s.module_id);
  const policy = currentPolicy();
  const deps = currentDependencies();
  const skillV = currentSkill(s.skill_id);
  const skill = skillV.content;
  const rules = resolveRules(policy.content, module.manifest.mandatoryChecks);
  const cfg = getAppConfig().pipeline;
  const plan = json.parse<Plan>(s.plan, { title: '', summary: s.description, steps: [], toolName: 'Outil', toolDescription: '' });
  run('UPDATE gen_sessions SET skill_version = ?, policy_version = ?, deps_version = ? WHERE id = ?', [skillV.version, policy.version, deps.version, id]);
  const base = one<{ draft: string | null; manifest: string | null; report: string | null }>('SELECT draft, manifest, report FROM gen_attempts WHERE id = ? AND session_id = ?', [
    s.base_attempt_id,
    id,
  ]);
  if (!base?.draft) throw new UserError('Aucune correction à lancer.');
  const allowed = skill.dependencies.flatMap((d) => {
    const e = findDependency(deps.content, d.name, d.version);
    return e && module.manifest.allowedDependencies.includes(d.name) ? [e] : [];
  });
  const initial = json.parse<CheckReport | null>(base.report, null);
  const initialFailures = codeFailureLines(initial?.results.filter((r) => r.verdict === 'fail' && r.severity === 'blocking') ?? []);
  // Relecture par une seconde IA limitée aux morceaux réécrits par l'IA (les corrections mécaniques sont connues).
  const aiCode: string[] = [];
  const checkCtx: CheckContext = { id, userId: s.user_id, module, rules, policy: policy.content, deps: deps.content, skill, samples: [], review: null };
  const ctx: GenerationContext = {
    skill,
    plan,
    description: s.description,
    answers: [],
    profiles: [],
    dataBlock: '',
    allowedDependencies: allowed,
    allowedCapabilities: allowedCapabilities(skill),
    allowedOperations: allowedOperations(skill),
    allowedAgents: allowedCapabilities(skill).includes('agent') ? agentsForAuthor(s.user_id) : [],
    allowedWorkflows: allowedCapabilities(skill).includes('workflow') ? workflowsForAuthor(s.user_id) : [],
  };
  resetLog(id);

  // 1. Corrections mécaniques, sans IA.
  startStep(id, 'Corrections automatiques de la Forge (sans IA)');
  const auto = mechanicalFix(base.draft, allowed.map((d) => d.name));
  let draft = declarePrint(
    withDependencies({ source: auto.source, manifest: json.parse(base.manifest, { dependencies: [], assertions: [] }) }, auto.dependencies),
    rules,
    allowedCapabilities(skill),
  );
  endStep(id, 'done', auto.changes.length ? auto.changes : ['Rien à corriger automatiquement.']);
  const changes = [...auto.changes];

  let provider: LlmProvider | undefined;
  let failures: CheckResult[] = [];
  let aiRounds = 0;
  for (let round = 0; ; round++) {
    const group = round === 0 ? 'Après les corrections automatiques' : `Correction ciblée ${round} sur ${cfg.maxAttempts}`;
    let results: CheckResult[];
    let artifact: PackagedArtifact | undefined;
    let beforeAfter: BeforeAfter | undefined;
    startStep(id, "Assemblage de l'outil (bibliothèques autorisées, politique de sécurité)", { group });
    try {
      artifact = module.package(draft, { policy: policy.content, dependencies: deps.content, skill, toolName: plan.toolName });
      endStep(id, 'done', [
        ...(draft.manifest.dependencies.length ? [`Bibliothèques embarquées : ${draft.manifest.dependencies.join(', ')}.`] : []),
        ...describeCapabilities(draft.manifest.capabilities),
      ]);
    } catch (e) {
      if (!(e instanceof PackagingError)) throw e;
      const rule = rules.get(e.ruleId);
      results = [{ ...failureResult(e.ruleId, rule?.title ?? e.ruleId, e.message, 'dependencies'), userMessage: rule?.userMessage }];
      endStep(id, 'failed', [rule?.title ?? e.message]);
    }
    if (artifact) {
      const checked = await checkArtifact(checkCtx, artifact, draft.manifest, group);
      if (!checked) return;
      results = checked.results;
      beforeAfter = checked.beforeAfter;
    }
    const report = summarize(results!, policy.version, deps.version);
    checkpoint(id);
    const attemptId = Number(
      run(
        `INSERT INTO gen_attempts (session_id, attempt, provider, model, draft, manifest, artifact, sha256, report, status, before_after)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          round + 1,
          round === 0 ? 'forge' : provider!.id,
          round === 0 ? null : provider!.model,
          draft.source,
          JSON.stringify(draft.manifest),
          artifact?.content ?? null,
          artifact?.sha256 ?? null,
          JSON.stringify(report),
          report.status,
          beforeAfter ? JSON.stringify(beforeAfter) : null,
        ],
      ).lastInsertRowid,
    );
    recordResults('generation', attemptId, results!);
    audit(s.user_id, 'import.fix', 'session', id, { round, status: report.status, failed: results!.filter((r) => r.verdict === 'fail').map((r) => r.ruleId) });

    if (report.blockingFailures === 0 && artifact) {
      startStep(id, 'Outil prêt', { group });
      endStep(id, 'done', [
        aiRounds
          ? `Corrigé par la Forge puis par ${plural(aiRounds, 'correction ciblée')} de l'IA : tous les contrôles bloquants sont passés.`
          : "Corrigé par la Forge, sans IA : tous les contrôles bloquants sont passés.",
      ]);
      addMessage(
        id,
        'assistant',
        'result',
        "Voici votre outil corrigé : il passe désormais tous les contrôles bloquants. Essayez-le ci-dessous avant de le publier : vérifiez en particulier les boutons et l'affichage des résultats.",
        { attemptId, status: report.status, corrections: 1 + aiRounds, toolName: plan.toolName, log: readLog(id), fixed: initialFailures, changes },
      );
      setStatus(id, 'ready', { progress: null, final_attempt_id: attemptId, user_message: null });
      return;
    }
    failures = results!.filter((r) => r.verdict === 'fail' && r.severity === 'blocking');
    if (aiRounds >= cfg.maxAttempts) break;

    // 2. Correction ciblée : seuls les morceaux de code en cause partent à l'IA.
    const located = locateFragments(draft.source, failures, rules);
    if (!located.fragments.length) {
      startStep(id, "Correction ciblée par l'IA", { group });
      endStep(id, 'failed', ['Les problèmes restants ne peuvent pas être rattachés à un endroit précis du code.', ...located.unlocated.slice(0, 5)]);
      break;
    }
    if (!provider) {
      try {
        provider = await providerForUser(s.user_id, 'build');
      } catch (e) {
        llmFailed(id, e, "corriger l'outil", 'import', 'import-fix');
        return;
      }
    }
    aiRounds++;
    const chars = located.fragments.reduce((n, f) => n + f.code.length, 0);
    startStep(id, "Correction ciblée par l'IA", {
      group: `Correction ciblée ${aiRounds} sur ${cfg.maxAttempts}`,
      estimateMs: estimate('repair_fragment', provider.model),
      details: [
        `${morceaux(located.fragments.length)} de code envoyé${located.fragments.length > 1 ? 's' : ''} (environ ${Math.ceil(chars / 4).toLocaleString('fr-FR')} tokens), jamais le fichier entier.`,
        `À corriger : ${failureLines(failures).join(' ; ')}`,
      ],
    });
    let answer: ReturnType<typeof applyFragmentAnswer>;
    try {
      const res = await callLlm(provider, buildFragmentRequest(located.fragments, ctx, !!draft.manifest.capabilities?.settings), id);
      answer = applyFragmentAnswer(draft.source, located.fragments, parseJsonObject(res.text));
    } catch (e) {
      if (e instanceof Cancelled) throw e;
      if (e instanceof SyntaxError || e instanceof z.ZodError) {
        endStep(id, 'failed', ["La réponse de l'IA n'était pas exploitable : nouvel essai."]);
        continue;
      }
      llmFailed(id, e, "corriger l'outil", 'import', 'import-fix');
      return;
    }
    endStep(id, answer.applied ? (answer.rejected.length ? 'warning' : 'done') : 'failed', [
      `${morceaux(answer.applied)} remis en place sur ${located.fragments.length}.`,
      ...answer.rejected,
      ...answer.changes,
    ]);
    if (!answer.applied) continue;
    changes.push(...answer.changes);
    aiCode.push(...answer.codes);
    checkCtx.review = aiCode.join('\n\n');
    const kinds = allowedCapabilities(skill);
    const current = draft.manifest.capabilities ?? NO_CAPABILITIES;
    const next = {
      ...current,
      ...(answer.settings && kinds.includes('settings') ? { settings: true } : {}),
      ...(answer.dialogs && kinds.includes('dialogs') ? { dialogs: true } : {}),
    };
    const capabilities = isEmpty(next) ? draft.manifest.capabilities : next;
    const extra = answer.dependencies.filter((d) => allowed.some((a) => a.name === d));
    draft = withDependencies({ source: answer.source, manifest: { ...draft.manifest, ...(capabilities ? { capabilities } : {}) } }, extra);
  }
  setStatus(id, 'failed', { progress: null, user_message: refusalMessage(failures) });
  audit(s.user_id, 'import.fix.refused', 'session', id, { rules: failures.map((f) => f.ruleId) });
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
  const data = json.parse<{ canFix?: boolean; security?: SecurityReport }>(report?.data, {});
  const evaluation = json.parse<Evaluation | null>(s.import_evaluation, null);
  if (data.security?.verdict === 'ai') {
    // Correction avec IA : seulement après l'analyse validée et l'évaluation, et jamais contre un refus.
    if (!evaluation) throw new UserError("Analysez d'abord le fonctionnement de votre outil : la correction vous sera proposée après l'évaluation.");
    if (evaluation.recommendation === 'refus') throw new UserError("L'évaluation déconseille d'importer cet outil : la correction n'est pas proposée.");
  } else if (data.canFix === false) throw new UserError("La correction automatique n'est pas possible pour cet outil (voir le message ci-dessus).");
  addMessage(id, 'user', 'confirm', 'Oui, corrige mon outil.', { fix: true });
  setStatus(id, 'generating', { progress: 'Correction de votre outil…', final_attempt_id: null });
  audit(user.id, 'session.fix', 'session', id);
  background(id, 'import-fix', () => importRepair(id));
}

// ------------------------------------------------------------------ Import : analyse, évaluation, reconception (lots 2, 3, 5)

/** Estimation de ce que coûtera un appel à l'IA : tokens, et dollars si le prix du modèle est connu. */
export interface AiEstimate {
  tokens: number;
  usd: number | null;
}

const RETRO_OUTPUT = 6000;
const EVAL_OUTPUT = 2500;
const retroInputTokens = (code: string) => Math.ceil((code.length + 5000) / 4);

async function aiEstimate(userId: number, input: number, output: number): Promise<AiEstimate | null> {
  let provider: LlmProvider;
  try {
    provider = await providerForUser(userId, 'build');
  } catch {
    return null;
  }
  const pricing = (await provider.capabilities?.().catch(() => undefined))?.pricing;
  return { tokens: Math.round(input + output), usd: pricing ? input * pricing.input + output * pricing.output : null };
}

function importSecurity(id: string): SecurityReport | undefined {
  const m = one<{ data: string | null }>("SELECT data FROM session_messages WHERE session_id = ? AND kind = 'import-report' ORDER BY id DESC LIMIT 1", [id]);
  return json.parse<{ security?: SecurityReport }>(m?.data, {}).security;
}

/** Code de l'outil tel que déposé (bibliothèques reconnues déjà retirées). */
function importedCode(s: SessionRow): string {
  return one<{ draft: string | null }>('SELECT draft FROM gen_attempts WHERE session_id = ? AND attempt = 0 ORDER BY id LIMIT 1', [s.id])?.draft ?? s.import_source ?? '';
}

function requireAssessable(s: SessionRow): void {
  if (s.mode !== 'import' || s.status !== 'nonconforming' || !s.base_attempt_id) throw new UserError("Cette étape n'est pas disponible pour cette demande.");
}

const isFormatError = (e: unknown) => e instanceof SyntaxError || e instanceof z.ZodError || (e as Error)?.message === 'Aucun objet JSON dans la réponse';

/** Réponse de l'IA inexploitable : erreur relançable à l'identique. */
function formatFailed(id: string, phase: Phase, e: unknown, what: string) {
  endStep(id, 'failed', ["La réponse de l'IA n'était pas exploitable."]);
  setStatus(
    id,
    'error',
    { progress: null, user_message: `La réponse de l'IA n'était pas exploitable pour ${what}. Relancez : une nouvelle réponse sera demandée.`, error_detail: String((e as Error)?.message ?? e) },
    { phase, retry: true, cause: 'format' },
  );
}

/** Lot 2 : rétro-ingénierie de l'outil importé par l'IA (avec l'accord de l'utilisateur, coût affiché). */
export function startRetro(id: string, user: User): void {
  const s = ownSession(id, user);
  requireAssessable(s);
  if (importSecurity(id)?.verdict !== 'ai') throw new UserError("Votre outil se corrige sans IA : l'analyse de son fonctionnement n'est pas nécessaire.");
  addMessage(id, 'user', 'confirm', 'Oui, analyse le fonctionnement de mon outil.', { intent: 'retro' });
  setStatus(id, 'generating', { progress: 'Analyse du fonctionnement de votre outil…' });
  audit(user.id, 'import.retro', 'session', id);
  background(id, 'retro', () => retroJob(id, {}));
}

/** Réponses aux questions de l'analyse, ou correction libre : l'analyse est mise à jour (sans renvoyer le code). */
export function answerRetro(id: string, user: User, input: { answers?: Record<string, string>; remark?: string }): void {
  const s = ownSession(id, user);
  requireAssessable(s);
  const state = json.parse<AnalysisState | null>(s.import_analysis, null);
  if (!state || state.validated) throw new UserError("Il n'y a pas d'analyse à compléter.");
  const answers: QA[] = state.analysis.questions.flatMap((q) => {
    const a = String(input.answers?.[q.id] ?? '').trim().slice(0, 1000);
    return a ? [{ question: q.question, answer: a }] : [];
  });
  const remark = String(input.remark ?? '').trim().slice(0, 4000);
  if (!answers.length && !remark) throw new UserError('Répondez au moins à une question, ou décrivez la correction à apporter.');
  addMessage(id, 'user', 'message', [...answers.map((a) => `${a.question} → ${a.answer}`), remark].filter(Boolean).join('\n'), { intent: 'retro', answers, remark });
  setStatus(id, 'generating', { progress: "Mise à jour de l'analyse…" });
  audit(user.id, 'import.retro.answer', 'session', id, { answers: answers.length, remark: !!remark });
  background(id, 'retro', () => retroJob(id, { answers, remark }));
}

/** Analyse validée par l'utilisateur : l'évaluation (lot 3) part aussitôt. */
export function validateRetro(id: string, user: User): void {
  const s = ownSession(id, user);
  requireAssessable(s);
  const state = json.parse<AnalysisState | null>(s.import_analysis, null);
  if (!state) throw new UserError("Il n'y a pas d'analyse à valider.");
  run('UPDATE gen_sessions SET import_analysis = ? WHERE id = ?', [JSON.stringify({ ...state, validated: true }), id]);
  addMessage(id, 'user', 'confirm', "C'est bien ça : évalue mon outil.", { intent: 'evaluate' });
  setStatus(id, 'generating', { progress: 'Évaluation de votre outil…' });
  audit(user.id, 'import.retro.validate', 'session', id, { version: state.version });
  background(id, 'evaluate', () => evaluateJob(id));
}

async function retroJob(id: string, payload: { answers?: QA[]; remark?: string }): Promise<void> {
  const s = getSession(id);
  const security = importSecurity(id);
  const previous = json.parse<AnalysisState | null>(s.import_analysis, null);
  const update = !!previous && !previous.validated && (!!payload.answers?.length || !!payload.remark);
  resetLog(id);
  let provider: LlmProvider;
  try {
    provider = await providerForUser(s.user_id, 'analysis');
  } catch (e) {
    llmFailed(id, e, "analyser l'outil", 'import', 'retro');
    return;
  }
  let state: AnalysisState;
  try {
    if (!update) {
      const { code, removed } = condenseForAnalysis(importedCode(s));
      const request = importRequest(id);
      startStep(id, "Lecture du code de votre outil par l'IA", {
        estimateMs: estimate('import_retro', provider.model),
        details: [
          `Code envoyé : environ ${retroInputTokens(code).toLocaleString('fr-FR')} tokens${removed.length ? `, sans ${removed.join(', ')}` : ''}.`,
          "L'IA décrit ce que fait l'outil ; votre code n'est pas modifié.",
        ],
      });
      const res = await callLlm(provider, buildRetroRequest(code, request.fileName, request.note, security), id);
      const parsed = parseRetro(parseJsonObject(res.text), true);
      state = { analysis: parsed.analysis, notes: parsed.notes!, answers: [], validated: false, version: 1 };
    } else {
      startStep(id, "Mise à jour de l'analyse avec vos précisions", {
        estimateMs: estimate('import_retro', provider.model),
        details: ["Le code n'est pas renvoyé : l'IA reprend l'analyse et vos précisions."],
      });
      const res = await callLlm(provider, buildRetroUpdateRequest(previous!, payload.answers ?? [], payload.remark ?? ''), id);
      const parsed = parseRetro(parseJsonObject(res.text), false);
      state = {
        ...previous!,
        analysis: parsed.analysis,
        answers: [...previous!.answers, ...(payload.answers ?? []), ...(payload.remark ? [{ question: 'Correction apportée', answer: payload.remark }] : [])],
        version: previous!.version + 1,
      };
    }
  } catch (e) {
    if (e instanceof Cancelled) throw e;
    if (isFormatError(e)) formatFailed(id, 'retro', e, "l'analyse de votre outil");
    else llmFailed(id, e, "analyser l'outil", 'import', 'retro');
    return;
  }
  const n = state.analysis.features.length;
  const q = state.analysis.questions.length;
  endStep(id, 'done', [`${plural(n, 'fonction')} décrite${n > 1 ? 's' : ''}${q ? `, ${plural(q, 'question')} pour vous` : ''}.`]);
  checkpoint(id);
  run('UPDATE gen_sessions SET import_analysis = ?, import_evaluation = NULL WHERE id = ?', [JSON.stringify(state), id]);
  const evaluateEstimate = await aiEstimate(s.user_id, Math.ceil((JSON.stringify(state).length + 6000) / 4), EVAL_OUTPUT);
  addMessage(
    id,
    'assistant',
    'retro',
    update
      ? "J'ai mis à jour l'analyse avec vos précisions. Vérifiez-la, puis validez-la ou corrigez encore ce qui ne va pas."
      : "Voici ce que j'ai compris de votre outil. Vérifiez cette analyse : répondez aux questions, corrigez ce qui ne va pas, puis validez-la. Elle servira à évaluer l'outil, et de cahier des charges s'il faut le reconstruire.",
    { analysis: state.analysis, version: state.version, evaluateEstimate, log: readLog(id) },
  );
  setStatus(id, 'nonconforming', { progress: null, user_message: null });
}

async function evaluateJob(id: string): Promise<void> {
  const s = getSession(id);
  const state = json.parse<AnalysisState | null>(s.import_analysis, null);
  if (!state) throw new UserError("Il n'y a pas d'analyse à évaluer.");
  const security = importSecurity(id);
  const code = importedCode(s);
  const metrics = computeMetrics(code);
  resetLog(id);
  let provider: LlmProvider;
  try {
    provider = await providerForUser(s.user_id, 'analysis');
  } catch (e) {
    llmFailed(id, e, "évaluer l'outil", 'import', 'evaluate');
    return;
  }
  let evaluation: Evaluation;
  try {
    startStep(id, "Évaluation de l'outil par l'IA", {
      estimateMs: estimate('import_eval', provider.model),
      details: ["Le code n'est pas renvoyé : l'IA s'appuie sur l'analyse validée, ses observations, les mesures du code et le rapport de sécurité."],
    });
    const res = await callLlm(provider, buildEvaluationRequest(state, metrics, security), id);
    evaluation = decide(EvaluationSchema.parse(parseJsonObject(res.text)), state, metrics, security);
  } catch (e) {
    if (e instanceof Cancelled) throw e;
    if (isFormatError(e)) formatFailed(id, 'evaluate', e, "l'évaluation de votre outil");
    else llmFailed(id, e, "évaluer l'outil", 'import', 'evaluate');
    return;
  }
  endStep(id, 'done', [`Indice de confiance : ${evaluation.confidence} %.`]);
  checkpoint(id);
  run('UPDATE gen_sessions SET import_evaluation = ? WHERE id = ?', [JSON.stringify(evaluation), id]);
  const chars = security?.ai?.chars ?? 0;
  const spec = redesignSpec(state, state.analysis.features.map((f) => f.id)).description;
  const estimates = {
    fix: chars ? await aiEstimate(s.user_id, security!.ai!.tokens, Math.ceil(chars / 3)) : null,
    redesign: await aiEstimate(s.user_id, Math.ceil((spec.length + 12_000) / 4), Math.min(40_000, Math.ceil(code.length / 6) + 4000)),
  };
  const text =
    evaluation.recommendation === 'correction'
      ? `Je vous recommande de corriger votre outil (indice de confiance : ${evaluation.confidence} %). Lisez l'évaluation, puis lancez les travaux si vous êtes d'accord.`
      : evaluation.recommendation === 'refonte'
        ? `Je vous recommande de reconstruire votre outil à partir de son analyse validée (indice de confiance d'une correction : ${evaluation.confidence} %). Choisissez les fonctions à garder, puis lancez les travaux si vous êtes d'accord.`
        : `Je vous déconseille d'importer cet outil dans la Forge : ni sa correction ni sa reconstruction ne sont réalistes (indice de confiance : ${evaluation.confidence} %). Le détail figure ci-dessous.`;
  addMessage(id, 'assistant', 'evaluation', text, { evaluation, features: state.analysis.features, estimates, log: readLog(id) });
  setStatus(id, 'nonconforming', { progress: null, user_message: null });
}

/** Lot 5 : reconstruction à partir de l'analyse validée, limitée aux fonctions gardées par l'utilisateur. */
export function redesignImport(id: string, user: User, keep: string[]): void {
  const s = ownSession(id, user);
  requireAssessable(s);
  const state = json.parse<AnalysisState | null>(s.import_analysis, null);
  const evaluation = json.parse<Evaluation | null>(s.import_evaluation, null);
  if (!state?.validated || !evaluation) throw new UserError("La reconstruction est proposée après l'analyse validée et l'évaluation de votre outil.");
  if (evaluation.recommendation === 'refus') throw new UserError("L'évaluation déconseille d'importer cet outil : la reconstruction n'est pas proposée.");
  const ids = new Set(state.analysis.features.map((f) => f.id));
  const kept = [...new Set(keep.filter((k) => ids.has(k)))];
  if (!kept.length) throw new UserError('Gardez au moins une fonction.');
  const spec = redesignSpec(state, kept);
  const dropped = spec.dropped.length;
  addMessage(
    id,
    'user',
    'confirm',
    `Oui, reconstruis mon outil (${plural(kept.length, 'fonction')} gardée${kept.length > 1 ? 's' : ''}${dropped ? `, ${plural(dropped, 'fonction')} abandonnée${dropped > 1 ? 's' : ''}` : ''}).`,
    { intent: 'redesign', keep: kept },
  );
  // Nouvel outil, fabriqué comme les autres avec un skill dédié : il ne repart pas du code importé.
  run('UPDATE gen_sessions SET skill_id = ?, plan = ?, description = ?, answers = NULL, base_attempt_id = NULL, final_attempt_id = NULL WHERE id = ?', [
    'html-redesign',
    JSON.stringify(spec.plan),
    spec.description,
    id,
  ]);
  setStatus(id, 'generating', { progress: 'Reconstruction de votre outil…' });
  audit(user.id, 'import.redesign', 'session', id, { kept: kept.length, dropped });
  background(id, 'generate', () => generate(id));
}

/** Analyse (et évaluation) d'un outil importé, pour le PDF. */
export function importAnalysisDocument(id: string, user: User): ReturnType<typeof analysisPdfContent> & { fileName: string } {
  const s = ownSession(id, user);
  const state = json.parse<AnalysisState | null>(s.import_analysis, null);
  if (!state) throw new UserError('Aucune analyse pour cette demande.', 404);
  const fileName = importRequest(id).fileName;
  return { ...analysisPdfContent(fileName, state, json.parse<Evaluation | null>(s.import_evaluation, null)), fileName };
}

// ------------------------------------------------------------------ Arrêt et reprise d'un traitement

const STOP_TEXT: Record<Phase, string> = {
  analyze: "C'est arrêté. Précisez ou reformulez votre demande ci-dessous, ou relancez l'analyse telle quelle.",
  generate: "C'est arrêté. La reformulation validée est conservée : relancez la fabrication, ou précisez votre demande ci-dessous.",
  import: "C'est arrêté. Relancez l'analyse de votre outil, ou ajoutez une précision ci-dessous.",
  'import-fix': "C'est arrêté. Votre outil n'a pas été modifié : relancez la correction, ou ajoutez une précision ci-dessous.",
  retro: "C'est arrêté. Votre outil n'a pas été modifié : relancez l'analyse de son fonctionnement.",
  evaluate: "C'est arrêté. L'analyse validée est conservée : relancez l'évaluation.",
  doc: "C'est arrêté. Rien n'a encore été publié : relancez la rédaction de la documentation.",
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
  if (s.status === 'analyzing') return 'analyze';
  if (s.mode === 'doc' || lastIntent(s.id).intent === 'doc') return 'doc';
  if (s.mode !== 'import') return 'generate';
  if (!one('SELECT 1 FROM gen_attempts WHERE session_id = ?', [s.id])) return 'import';
  const intent = lastIntent(s.id).intent;
  return intent === 'fix' ? 'import-fix' : intent === 'retro' ? 'retro' : intent === 'evaluate' ? 'evaluate' : 'generate';
}

/** Dernière demande de l'utilisateur sur un outil importé : correction, analyse, évaluation, reconstruction. */
function lastIntent(id: string): { intent?: string; answers?: QA[]; remark?: string; instruction?: string } {
  const last = one<{ data: string | null }>("SELECT data FROM session_messages WHERE session_id = ? AND role = 'user' ORDER BY id DESC LIMIT 1", [id]);
  const data = json.parse<{ fix?: boolean; intent?: string; answers?: QA[]; remark?: string; instruction?: string }>(last?.data, {});
  return data.fix ? { ...data, intent: 'fix' } : data;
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
  /** La demande en est à la documentation (rédaction, relecture), ou ne porte que sur elle (mode « doc »). */
  doc: boolean;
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
      doc: s.mode === 'doc' || inDocStep(s) || (s.status === 'generating' && lastIntent(s.id).intent === 'doc'),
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
  const previous = lastIntent(id);
  addMessage(
    id,
    'user',
    'confirm',
    phase === 'doc'
      ? 'Relancer la rédaction de la documentation.'
      : phase === 'import-fix'
      ? 'Relancer la correction.'
      : phase === 'evaluate'
        ? "Relancer l'évaluation."
        : phase === 'generate'
          ? 'Relancer la fabrication.'
          : "Relancer l'analyse.",
    phase === 'doc'
      ? { intent: 'doc', ...(previous.instruction ? { instruction: previous.instruction } : {}) }
      : phase === 'import-fix'
      ? { fix: true }
      : phase === 'retro'
        ? { intent: 'retro', answers: previous.answers, remark: previous.remark }
        : phase === 'evaluate'
          ? { intent: 'evaluate' }
          : undefined,
  );
  audit(user.id, 'session.resume', 'session', id, { phase });
  if (phase === 'doc') {
    setStatus(id, 'generating', { progress: 'Rédaction de la documentation…' });
    background(id, 'doc', () => docJob(id, previous.instruction));
  } else if (phase === 'import') {
    const request = importRequest(id);
    setStatus(id, 'generating', { progress: "Analyse de l'outil importé…" });
    background(id, 'import', () => importAnalyze(id, request.fileName, request.note));
  } else if (phase === 'import-fix') {
    setStatus(id, 'generating', { progress: 'Correction de votre outil…', final_attempt_id: null });
    background(id, 'import-fix', () => importRepair(id));
  } else if (phase === 'retro') {
    setStatus(id, 'generating', { progress: 'Analyse du fonctionnement de votre outil…' });
    background(id, 'retro', () => retroJob(id, { answers: previous.answers, remark: previous.remark }));
  } else if (phase === 'evaluate') {
    setStatus(id, 'generating', { progress: 'Évaluation de votre outil…' });
    background(id, 'evaluate', () => evaluateJob(id));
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
    run('DELETE FROM tool_subscriptions WHERE tool_id = ?', [toolId]);
    run('DELETE FROM tool_errors WHERE tool_id = ?', [toolId]);
    run('DELETE FROM tool_contexts WHERE tool_id = ?', [toolId]);
    run('DELETE FROM tool_specs WHERE tool_id = ?', [toolId]);
    run('DELETE FROM tool_versions WHERE tool_id = ?', [toolId]);
    run('DELETE FROM tools WHERE id = ?', [toolId]);
  });
  purgeToolStorage(toolId);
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

/** Contrôles communs à la demande de publication et à la publication elle-même. */
function checkPublishable(s: SessionRow, input: PublishInput): { name: string; attempt: AttemptRow } {
  if (s.mode === 'doc' || !s.final_attempt_id || !(s.status === 'ready' || inDocStep(s))) throw new UserError("L'outil n'est pas prêt à être publié.");
  if (!input.previewConfirmed) throw new UserError("Confirmez d'abord que le résultat de l'aperçu est conforme.");
  const name = input.name?.trim();
  if (!name || name.length > 120) throw new UserError('Donnez un nom à votre outil (120 caractères maximum).');
  if (!['private', 'shared', 'public'].includes(input.visibility)) throw new UserError('Visibilité invalide.');
  const attempt = one<AttemptRow>('SELECT * FROM gen_attempts WHERE id = ?', [s.final_attempt_id])!;
  const report = json.parse<CheckReport | null>(attempt.report, null);
  if (!attempt.artifact || !report || report.blockingFailures > 0) throw new UserError("Cet outil n'a pas passé les contrôles : il ne peut pas être publié.");
  return { name, attempt };
}

/**
 * Publication immédiate, avec la documentation validée par le concepteur (ou sans, si sa rédaction n'a pas abouti).
 * Le parcours de l'interface passe d'abord par requestPublish (rédaction puis relecture de la documentation).
 */
export function publish(id: string, user: User, input: PublishInput, doc: string | null = null): string {
  const s = ownSession(id, user);
  const { name, attempt } = checkPublishable(s, input);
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
                                  policy_version, deps_version, report, manifest, session_id, created_by, doc, doc_updated_at, doc_updated_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${doc ? "datetime('now')" : 'NULL'}, ?)`,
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
        doc,
        doc ? user.id : null,
      ],
    );
    setShares(toolId, input.visibility, input.shareUsers, input.shareGroups);
    addMessage(id, 'event', 'published', `« ${name} » publié dans le catalogue (version ${version})${doc ? ', avec sa documentation' : ''}.`, { toolId, version });
    setStatus(id, 'published', { doc: null });
    return toolId;
  });
  deleteSamples(id);
  audit(user.id, 'tool.publish', 'tool', toolId, { session: id, mode: s.mode, sha256: attempt.sha256, visibility: input.visibility, doc: !!doc });
  // Fiche technico-fonctionnelle (recherche des outils similaires) : en arrière-plan, Tokens du concepteur.
  scheduleSpec(toolId, getTool(toolId)!.current_version, user.id);
  return toolId;
}

// ------------------------------------------------------------------ Documentation fonctionnelle

/** Documentation rédigée par l'IA, en attente de validation. */
interface DocDraft {
  /** Version d'essai documentée (publication) ; null pour une version déjà publiée (mode « doc »). */
  attemptId: number | null;
  markdown: string;
  words: number;
}

/** Mode « doc » : version publiée à documenter. */
interface DocRequest {
  version: number;
}

/** Dernier arrêt ou erreur survenu pendant la rédaction de la documentation. */
function lastStopPhase(id: string): string | undefined {
  const last = one<{ data: string | null }>("SELECT data FROM session_messages WHERE session_id = ? AND kind IN ('stopped', 'error') ORDER BY id DESC LIMIT 1", [id]);
  return json.parse<{ phase?: string }>(last?.data, {}).phase;
}

/** La publication attend la documentation : relecture, ou rédaction arrêtée ou en erreur. */
function inDocStep(s: SessionRow): boolean {
  if (!s.publish_request || s.mode === 'doc') return false;
  if (s.status === 'doc_review') return true;
  return (s.status === 'stopped' || s.status === 'error') && lastStopPhase(s.id) === 'doc';
}

/** Documentation enregistrée la plus récente, avant une version donnée (reprise d'une version à l'autre). */
function previousDoc(toolId: string, before: number): { version: number; markdown: string } | undefined {
  const r = one<{ version: number; doc: string }>('SELECT version, doc FROM tool_versions WHERE tool_id = ? AND version < ? AND doc IS NOT NULL ORDER BY version DESC LIMIT 1', [toolId, before]);
  return r ? { version: r.version, markdown: r.doc } : undefined;
}

/** Ce que l'IA reçoit pour rédiger : code, demande validée, capacités. Jamais les fichiers d'exemple ni les données. */
function docContext(s: SessionRow): DocContext {
  const { card } = findCard(s.card_id);
  if (s.mode === 'doc') {
    const tool = getTool(s.base_tool_id ?? '');
    const { version } = json.parse<DocRequest>(s.publish_request, { version: 0 });
    const row = tool && one<{ content: string; source: string | null; prompt: string }>('SELECT content, source, prompt FROM tool_versions WHERE tool_id = ? AND version = ?', [tool.id, version]);
    if (!tool || !row) throw new UserError('Version introuvable : elle a peut-être été supprimée.', 404);
    const prompt = json.parse<{ description?: string; plan?: Plan | null }>(row.prompt, {});
    return {
      toolName: tool.name,
      toolDescription: tool.description || undefined,
      cardTitle: card.title,
      summary: prompt.plan?.summary,
      request: prompt.description,
      version,
      code: row.source ?? row.content,
      capabilities: extractCapabilities(row.content).capabilities,
      previous: previousDoc(tool.id, version),
    };
  }
  const request = json.parse<PublishInput | null>(s.publish_request, null);
  const attempt = one<AttemptRow>('SELECT * FROM gen_attempts WHERE id = ?', [s.final_attempt_id ?? 0]);
  if (!request || !attempt?.artifact) throw new UserError("L'outil n'est pas prêt à être publié.");
  const plan = json.parse<Plan | null>(s.plan, null);
  const baseTool = s.mode === 'version' && s.base_tool_id ? getTool(s.base_tool_id) : undefined;
  const version = baseTool ? (one<{ v: number }>('SELECT MAX(version) AS v FROM tool_versions WHERE tool_id = ?', [baseTool.id])?.v ?? 0) + 1 : 1;
  return {
    toolName: request.name.trim(),
    toolDescription: request.description?.trim() || plan?.toolDescription,
    cardTitle: card.title,
    summary: plan?.summary,
    request: s.description,
    version,
    code: attempt.draft ?? attempt.artifact,
    capabilities: extractCapabilities(attempt.artifact).capabilities,
    previous: baseTool ? previousDoc(baseTool.id, version) : undefined,
  };
}

/** Détail de l'étape en cours (compteur de mots pendant la rédaction). */
function stepDetails(id: string, details: string[]) {
  const log = readLog(id);
  const st = log.findLast((x) => x.state === 'running');
  if (!st) return;
  st.details = details;
  writeLog(id, log);
}

/**
 * Rédaction (ou modification, avec `instruction`) de la documentation par l'IA, puis relecture par le concepteur.
 * Un résultat hors format donne lieu à un second essai, en signalant les sections manquantes.
 */
async function docJob(id: string, instruction?: string): Promise<void> {
  resetLog(id);
  const s = getSession(id);
  startStep(id, "Lecture de l'outil et de ses accès");
  const ctx = docContext(s);
  const current = instruction ? json.parse<DocDraft | null>(s.doc, null)?.markdown : undefined;
  const accesses = describeForDoc(ctx.capabilities).length;
  endStep(id, 'done', [
    accesses ? `${plural(accesses, 'accès déclaré')}` : 'Aucun accès déclaré : tout se passe dans le navigateur.',
    ...(ctx.previous && !current ? [`Documentation de la version ${ctx.previous.version} reprise et mise à jour.`] : []),
  ]);
  let provider: LlmProvider;
  let result: ReturnType<typeof checkDoc> | undefined;
  let missing: string[] | undefined;
  try {
    provider = await providerForUser(s.user_id, 'light');
    for (let essai = 0; essai < 2; essai++) {
      startStep(id, current ? "Modification de la documentation par l'IA" : "Rédaction de la documentation par l'IA", { estimateMs: estimate('doc', provider.model) });
      const req = current && instruction ? buildDocRevisionRequest(ctx, current, instruction, missing) : buildDocRequest(ctx, missing);
      let shown = 0;
      req.onText = (text) => {
        if (Date.now() - shown < 1000) return;
        shown = Date.now();
        stepDetails(id, [`${wordCount(text)} mots rédigés`]);
      };
      const res = await callLlm(provider, req, id);
      checkpoint(id);
      result = checkDoc(res.text);
      if (!result.markdown) throw new Error("Réponse vide de l'IA");
      missing = result.missing;
      if (result.tooLong || res.truncated) {
        endStep(id, 'failed', [`Documentation trop longue (${wordCount(result.markdown)} mots).`]);
        missing = undefined;
        result = undefined;
        break;
      }
      if (!missing.length) {
        endStep(id, 'done', [`${wordCount(result.markdown)} mots rédigés`]);
        break;
      }
      endStep(id, 'warning', [`Sections manquantes : ${missing.join(', ')}.`, ...(essai === 0 ? ['Nouvel essai.'] : [])]);
    }
  } catch (e) {
    if (e instanceof Cancelled) throw e;
    if (e instanceof LlmError || e instanceof LlmConfigError) llmFailed(id, e, 'rédiger la documentation', 'conversation', 'doc');
    else throw e;
    return;
  }
  if (!result || missing?.length) {
    setStatus(
      id,
      'error',
      {
        progress: null,
        user_message:
          s.mode === 'doc'
            ? "La documentation rédigée par l'IA ne respecte pas le format attendu. Relancez la rédaction."
            : "La documentation rédigée par l'IA ne respecte pas le format attendu. Relancez la rédaction, ou publiez l'outil sans documentation.",
      },
      { phase: 'doc', retry: true },
    );
    return;
  }
  startStep(id, 'Vérification de la documentation');
  const words = wordCount(result.markdown);
  endStep(id, 'done', [`Plan respecté : ${DOC_SECTIONS.length + (ctx.previous ? 1 : 0)} parties attendues.`]);
  const draft: DocDraft = { attemptId: s.mode === 'doc' ? null : s.final_attempt_id, markdown: result.markdown, words };
  checkpoint(id);
  addMessage(
    id,
    'assistant',
    'doc',
    s.mode === 'doc'
      ? `Voici la documentation de la version ${ctx.version}. Relisez-la : vous pouvez l'enregistrer, la retoucher vous-même ou me demander une modification.`
      : "Voici la documentation de l'outil. Relisez-la : vous pouvez publier, la retoucher vous-même ou me demander une modification.",
    { markdown: result.markdown, words, version: ctx.version, log: readLog(id) },
  );
  setStatus(id, 'doc_review', { progress: null, doc: JSON.stringify(draft), user_message: null });
  audit(s.user_id, instruction ? 'session.doc.revise' : 'session.doc', 'session', id, { words });
}

/**
 * Publication demandée : la documentation est rédigée d'abord, puis relue. Une documentation déjà rédigée pour la
 * même version d'essai (relecture annulée pour changer le nom, par exemple) est reprise sans nouvel appel à l'IA.
 */
export function requestPublish(id: string, user: User, input: PublishInput): void {
  const s = ownSession(id, user);
  if (s.status !== 'ready') throw new UserError("L'outil n'est pas prêt à être publié.");
  const { name } = checkPublishable(s, input);
  const request: PublishInput = { ...input, name };
  addMessage(id, 'user', 'confirm', `Publier « ${name} ».`, { intent: 'doc' });
  audit(user.id, 'session.publish.request', 'session', id, { visibility: input.visibility });
  const existing = json.parse<DocDraft | null>(s.doc, null);
  if (existing && existing.attemptId === s.final_attempt_id) {
    addMessage(id, 'assistant', 'doc', "La documentation déjà rédigée pour cette version d'essai est reprise. Relisez-la avant de publier.", {
      markdown: existing.markdown,
      words: existing.words,
    });
    setStatus(id, 'doc_review', { publish_request: JSON.stringify(request), progress: null, user_message: null });
    return;
  }
  setStatus(id, 'generating', { publish_request: JSON.stringify(request), doc: null, user_message: null, progress: 'Rédaction de la documentation…' });
  background(id, 'doc', () => docJob(id));
}

/** Modification de la documentation demandée à l'IA (le texte seulement, jamais le code). */
export function reviseDoc(id: string, user: User, instruction: string): void {
  const s = ownSession(id, user);
  if (s.status !== 'doc_review') throw new UserError("Aucune documentation n'est en cours de relecture.");
  const text = instruction.trim();
  if (text.length < 2) throw new UserError('Décrivez la modification souhaitée.');
  if (text.length > 2000) throw new UserError('Votre demande est trop longue (2 000 caractères maximum).');
  addMessage(id, 'user', 'message', text, { intent: 'doc', instruction: text });
  setStatus(id, 'generating', { progress: 'Modification de la documentation…' });
  background(id, 'doc', () => docJob(id, text));
}

/** Texte final : celui de l'IA, ou celui retouché par le concepteur. */
function finalDoc(s: SessionRow, edited?: string): string {
  const draft = json.parse<DocDraft | null>(s.doc, null);
  const text = (edited ?? draft?.markdown ?? '').trim();
  if (!text) throw new UserError('La documentation est vide.');
  if (text.length > DOC_MAX_CHARS) throw new UserError(`La documentation est trop longue (${DOC_MAX_CHARS.toLocaleString('fr-FR')} caractères maximum).`);
  return text;
}

/** Validation de la documentation : publication de l'outil, ou enregistrement pour une version déjà publiée. */
export function validateDoc(id: string, user: User, edited?: string): { toolId: string } {
  const s = ownSession(id, user);
  if (s.status !== 'doc_review') throw new UserError("Aucune documentation n'est en cours de relecture.");
  const markdown = finalDoc(s, edited);
  const draft = json.parse<DocDraft | null>(s.doc, null);
  if (edited !== undefined && edited.trim() !== draft?.markdown) addMessage(id, 'user', 'message', 'Documentation retouchée à la main.', { intent: 'doc', edited: true });
  if (s.mode !== 'doc') {
    const request = json.parse<PublishInput | null>(s.publish_request, null);
    if (!request) throw new UserError("L'outil n'est pas prêt à être publié.");
    return { toolId: publish(id, user, request, markdown) };
  }
  const { version } = json.parse<DocRequest>(s.publish_request, { version: 0 });
  const toolId = s.base_tool_id ?? '';
  saveToolDoc(toolId, version, markdown, user);
  tx(() => {
    addMessage(id, 'event', 'published', `Documentation de la version ${version} enregistrée.`, { toolId, version, doc: true });
    setStatus(id, 'published', { doc: null });
  });
  return { toolId };
}

/** La rédaction n'a pas abouti (IA en panne…) : publication sans documentation, à rédiger plus tard. */
export function publishWithoutDoc(id: string, user: User): { toolId: string } {
  const s = ownSession(id, user);
  if (!inDocStep(s)) throw new UserError("L'outil n'est pas prêt à être publié.");
  const request = json.parse<PublishInput | null>(s.publish_request, null);
  if (!request) throw new UserError("L'outil n'est pas prêt à être publié.");
  addMessage(id, 'user', 'confirm', 'Publier sans documentation.', { intent: 'publish' });
  return { toolId: publish(id, user, request, null) };
}

/** Retour à l'essai (changer le nom, la visibilité…) : la documentation rédigée est gardée pour la prochaine demande. */
export function cancelPublish(id: string, user: User): void {
  const s = ownSession(id, user);
  if (s.mode === 'doc' || !inDocStep(s)) throw new UserError("Aucune publication n'est en cours.");
  addMessage(id, 'user', 'confirm', 'Revenir à la version d\'essai.', { intent: 'publish' });
  setStatus(id, 'ready', { publish_request: null, progress: null });
}

/** Enregistrement de la documentation d'une version publiée (validation ou retouche du concepteur). */
export function saveToolDoc(toolId: string, version: number, markdown: string, user: User): void {
  const tool = getTool(toolId);
  if (!tool || !canEdit(tool, user)) throw new UserError('Outil introuvable', 404);
  const text = markdown.trim();
  if (!text) throw new UserError('La documentation est vide.');
  if (text.length > DOC_MAX_CHARS) throw new UserError(`La documentation est trop longue (${DOC_MAX_CHARS.toLocaleString('fr-FR')} caractères maximum).`);
  const r = run("UPDATE tool_versions SET doc = ?, doc_updated_at = datetime('now'), doc_updated_by = ? WHERE tool_id = ? AND version = ?", [text, user.id, toolId, version]);
  if (!r.changes) throw new UserError('Version introuvable', 404);
  audit(user.id, 'tool.doc', 'tool', toolId, { version, chars: text.length });
}

/**
 * Rédaction de la documentation d'une version déjà publiée (outils publiés sans documentation, ou à refaire) : une
 * demande dédiée, suivie dans la conversation comme une publication. Une demande en cours pour cette version est reprise.
 */
export function createDocSession(toolId: string, user: User, version?: number): string {
  const tool = getTool(toolId);
  if (!tool || !canEdit(tool, user)) throw new UserError('Outil introuvable', 404);
  const v = version ?? tool.current_version;
  if (!one('SELECT 1 FROM tool_versions WHERE tool_id = ? AND version = ?', [toolId, v])) throw new UserError('Version introuvable', 404);
  const pending = all<{ id: string; publish_request: string | null }>(
    `SELECT id, publish_request FROM gen_sessions WHERE base_tool_id = ? AND mode = 'doc' AND user_id = ? AND status NOT IN ${DRAFT_EXCLUDED} ORDER BY created_at DESC`,
    [toolId, user.id],
  ).find((p) => json.parse<DocRequest>(p.publish_request, { version: 0 }).version === v);
  if (pending) return pending.id;
  const { module, card } = findCard(tool.card_id);
  const id = randomBytes(9).toString('base64url');
  const description = `Documentation de « ${tool.name} » (version ${v})`;
  run(
    `INSERT INTO gen_sessions (id, user_id, module_id, card_id, skill_id, status, progress, description, base_tool_id, mode, publish_request)
     VALUES (?, ?, ?, ?, ?, 'generating', ?, ?, ?, 'doc', ?)`,
    [id, user.id, module.manifest.id, card.id, card.skill, 'Rédaction de la documentation…', description, toolId, JSON.stringify({ version: v } satisfies DocRequest)],
  );
  addMessage(id, 'user', 'request', `Rédiger la documentation de la version ${v}.`, { intent: 'doc' });
  audit(user.id, 'session.create', 'session', id, { mode: 'doc', baseToolId: toolId, version: v });
  background(id, 'doc', () => docJob(id));
  return id;
}

/** Documentation d'une version, pour tous ceux qui peuvent voir l'outil. */
export function toolDoc(toolId: string, user: User, version?: number) {
  const tool = getTool(toolId);
  if (!tool || !canView(tool, user)) throw new UserError('Outil introuvable', 404);
  const v = version ?? tool.current_version;
  const row = one<{ doc: string | null; doc_updated_at: string | null; by: string | null }>(
    'SELECT v.doc, v.doc_updated_at, u.display_name AS by FROM tool_versions v LEFT JOIN users u ON u.id = v.doc_updated_by WHERE v.tool_id = ? AND v.version = ?',
    [toolId, v],
  );
  if (!row) throw new UserError('Version introuvable', 404);
  const editable = canEdit(tool, user);
  const pending = editable
    ? all<{ id: string; status: string; publish_request: string | null }>(
        `SELECT id, status, publish_request FROM gen_sessions WHERE base_tool_id = ? AND mode = 'doc' AND user_id = ? AND status NOT IN ${DRAFT_EXCLUDED} ORDER BY created_at DESC`,
        [toolId, user.id],
      ).find((p) => json.parse<DocRequest>(p.publish_request, { version: 0 }).version === v)
    : undefined;
  return {
    version: v,
    markdown: row.doc,
    updatedAt: row.doc_updated_at,
    updatedBy: row.by,
    canEdit: editable,
    pending: pending ? { sessionId: pending.id, status: pending.status } : null,
  };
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
  const { module, card } = findCard(s.card_id);
  const attempts = all<AttemptRow>('SELECT * FROM gen_attempts WHERE session_id = ? ORDER BY attempt', [id]);
  const final = attempts.find((a) => a.id === s.final_attempt_id) ?? attempts[attempts.length - 1];
  const report = json.parse<CheckReport | null>(final?.report, null);
  const showDetail = advanced || user.role === 'admin';
  const profiles = json.parse<FileProfile[]>(s.profiles, []);
  return {
    messages: sessionMessages(s, attempts),
    iterating: !!s.base_attempt_id,
    canWrite: WRITABLE.includes(s.status) && s.mode !== 'doc',
    progressLog: ['analyzing', 'generating'].includes(s.status) ? readLog(id) : [],
    now: Date.now(),
    id: s.id,
    status: s.status,
    progress: s.progress,
    // Formats des fichiers d'exemple : ceux qu'on peut joindre en répondant aux questions.
    card: { id: card.id, title: card.title, icon: card.icon, acceptedFiles: module.manifest.inputs.acceptedFiles },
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
    // Version d'essai affichée : l'adresse ci-dessus change à chaque lecture (jeton daté), pas la version.
    previewAttempt: s.status === 'ready' ? s.final_attempt_id : null,
    // Documentation : brouillon en relecture, et publication qui l'attend (relecture, rédaction arrêtée ou en erreur).
    doc: s.status === 'doc_review' ? json.parse<DocDraft | null>(s.doc, null) : null,
    docStep: inDocStep(s),
    publishRequest: (() => {
      if (s.mode === 'doc' || !inDocStep(s)) return null;
      const r = json.parse<PublishInput | null>(s.publish_request, null);
      return r ? { name: r.name, visibility: r.visibility } : null;
    })(),
    docVersion: s.mode === 'doc' ? json.parse<DocRequest>(s.publish_request, { version: 0 }).version : null,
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
    // Questions ou plan mis de côté pendant la pause « outils similaires » : présentés seulement après le choix.
    if (m.kind === 'similar' && data) delete data.next;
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
