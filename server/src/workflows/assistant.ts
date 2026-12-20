/**
 * Assistant IA des workflows (ADR-002, étape 5) : une conversation, avec le même déroulé que la fabrication des outils.
 *
 * 1. Analyse : l'IA lit la demande, le workflow actuel et ses dernières exécutions (erreurs comprises). Elle répond
 *    par un scénario en français à valider, par des questions, par une simple réponse, ou par un refus.
 * 2. Construction, une fois le scénario validé : l'IA écrit le plan (des données, jamais du code). La Forge le
 *    contrôle (cohérence : schéma, références, emplacements, connecteurs ; sécurité : ce qu'il peut atteindre et ce
 *    qu'il s'interdit) et le fait corriger, en 3 essais au plus. Le plan retenu devient une nouvelle version
 *    (source « assistant ») ; rien ne s'exécute.
 *
 * Le traitement tourne en tâche de fond : son état et ses étapes sont rangés en base (on peut quitter la page). Un
 * redémarrage du serveur le marque interrompu, à relancer. L'IA n'intervient qu'à la conception : l'exécution reste
 * déterministe (aucun appel au modèle).
 */
import { z } from 'zod';
import { audit } from '../core/audit.ts';
import { getAppConfig } from '../core/config.ts';
import { currentSkill, listSkillIds, skillAtVersion, type Skill } from '../core/skills.ts';
import { connectorQuota } from '../connectors/gateway.ts';
import { connectorAvailability, currentConnectors, connectorUsableBy } from '../core/connectors.ts';
import { all, json, one, run } from '../core/db.ts';
import type { User } from '../core/auth.ts';
import { callLlm, providerForUser } from '../llm/gateway.ts';
import { classifyLlmError, llmUserMessage } from '../llm/explain.ts';
import { LlmConfigError, LlmError, type LlmMessage, type LlmProvider, type LlmRequest, type LlmResponse } from '../llm/types.ts';
import type { SampleFile } from '../modules/types.ts';
import type { FileProfile } from '../pipeline/profile.ts';
import { profileOnly, type SharedFiles } from '../pipeline/sharing.ts';
import { acceptedExtensions, addAttachments, attachmentsForModel, checkAttachments, listAttachments } from './attachments.ts';
import { parseJsonObject, UserError } from '../pipeline/orchestrator.ts';
import { closeAll, closeStep, estimate, openStep, plural, type ProgressStep, type StepOptions } from '../pipeline/progress.ts';
import { CALC } from './calc.ts';
import { AGGREGATES, COMPARISONS, ERROR_KINDS, FORMAT_WRITE_EXTENSIONS, FILE_FORMATS, walk, type Plan } from './plan.ts';
import { durationText, getRun, listRuns, runDetail } from './runs.ts';
import { effectiveLimits, workflowSettings } from './settings.ts';
import { createWorkflow, ownWorkflow, saveWorkflow, WorkflowConflict, workflowPlan } from './store.ts';
import { safetyChecks, verifyRaw, type Issue, type SafetyCheck } from './verify.ts';
import { toolStoresFor } from './toolStores.ts';
import { workflowAgents } from './agentStep.ts';
import { platformCapabilities } from '../core/capabilities.ts';
import { renderPrompt } from '../core/promptTemplates.ts';

// ------------------------------------------------------------------ Fil de conversation

export type AssistantKind = 'message' | 'scenario' | 'proposal' | 'questions' | 'answer' | 'refused' | 'error' | 'stopped' | 'event';
export type Phase = 'analyze' | 'build';
export type AssistantStatus = 'idle' | 'analyzing' | 'building';

export interface AssistantMessage {
  id: number;
  role: 'user' | 'assistant';
  kind: AssistantKind;
  text: string;
  data: Record<string, unknown> | null;
  createdAt: string;
}

interface MessageRow {
  id: number;
  role: 'user' | 'assistant';
  kind: AssistantKind;
  text: string;
  data: string | null;
  created_at: string;
}

export function listMessages(workflowId: string): AssistantMessage[] {
  return all<MessageRow>('SELECT * FROM workflow_messages WHERE workflow_id = ? ORDER BY id', [workflowId]).map((m) => ({
    id: m.id,
    role: m.role,
    kind: m.kind,
    text: m.text,
    data: json.parse<Record<string, unknown> | null>(m.data, null),
    createdAt: m.created_at,
  }));
}

function addMessage(workflowId: string, role: 'user' | 'assistant', kind: AssistantKind, text: string, data?: unknown) {
  run('INSERT INTO workflow_messages (workflow_id, role, kind, text, data) VALUES (?, ?, ?, ?, ?)', [
    workflowId,
    role,
    kind,
    text,
    data === undefined ? null : JSON.stringify(data),
  ]);
}

// ------------------------------------------------------------------ État et traitement en cours

interface StateRow {
  workflow_id: string;
  user_id: number;
  status: AssistantStatus;
  progress_log: string | null;
  updated_at: string;
}

function stateRow(workflowId: string): StateRow | undefined {
  return one<StateRow>('SELECT * FROM workflow_assistant WHERE workflow_id = ?', [workflowId]);
}

function setStatus(workflowId: string, userId: number, status: AssistantStatus, log?: ProgressStep[] | null) {
  run(
    `INSERT INTO workflow_assistant (workflow_id, user_id, status, progress_log, updated_at) VALUES (?, ?, ?, ?, datetime('now'))
     ON CONFLICT(workflow_id) DO UPDATE SET status = excluded.status, user_id = excluded.user_id, updated_at = excluded.updated_at,
       progress_log = CASE WHEN ? THEN excluded.progress_log ELSE workflow_assistant.progress_log END`,
    [workflowId, userId, status, log ? JSON.stringify(log) : null, log !== undefined ? 1 : 0],
  );
}

function readLog(workflowId: string): ProgressStep[] {
  return json.parse<ProgressStep[]>(stateRow(workflowId)?.progress_log, []);
}

function writeLog(workflowId: string, log: ProgressStep[]) {
  run("UPDATE workflow_assistant SET progress_log = ?, updated_at = datetime('now') WHERE workflow_id = ?", [JSON.stringify(log), workflowId]);
}

/**
 * Un traitement par workflow. Arrêter retire le jeton : la réponse tardive du modèle est alors ignorée et le journal
 * n'est plus modifié (même logique que les demandes d'outils).
 */
const jobs = new Map<string, number>();
const promises = new Map<string, Promise<void>>();
let tokenSeq = 0;

class Cancelled extends Error {}

/** Attendre la fin du traitement en cours (tests). */
export function pendingAssistant(workflowId: string): Promise<void> {
  return promises.get(workflowId) ?? Promise.resolve();
}

export function assistantState(workflowId: string) {
  const row = stateRow(workflowId);
  const status: AssistantStatus = row && jobs.has(workflowId) ? row.status : 'idle';
  const log = status === 'idle' ? [] : json.parse<ProgressStep[]>(row?.progress_log, []);
  const current = [...log].reverse().find((s) => s.state === 'running');
  return {
    messages: listMessages(workflowId),
    attachments: listAttachments(workflowId),
    /** Pièces jointes acceptées : les règles des outils (config/app.yaml, uploads). */
    uploads: { extensions: acceptedExtensions(), maxFiles: getAppConfig().uploads.maxFiles, maxFileMb: getAppConfig().uploads.maxFileMb },
    status,
    working: status !== 'idle',
    progress: current ? `${current.label}…` : null,
    progressLog: log,
    /** Heure du serveur (ms), pour les durées affichées. */
    now: Date.now(),
  };
}

interface Job {
  workflowId: string;
  user: User;
  /** Lève Cancelled si le traitement a été arrêté. */
  check: () => void;
  start: (label: string, opts?: StepOptions) => void;
  end: (state?: ProgressStep['state'], details?: string[]) => void;
}

/** Lance un traitement en tâche de fond ; l'interface interroge assistantState(). */
function launch(workflowId: string, user: User, phase: Phase, work: (job: Job) => Promise<void>): void {
  const token = ++tokenSeq;
  jobs.set(workflowId, token);
  setStatus(workflowId, user.id, phase === 'analyze' ? 'analyzing' : 'building', []);
  const alive = () => jobs.get(workflowId) === token;
  const check = () => {
    if (!alive()) throw new Cancelled();
  };
  const job: Job = {
    workflowId,
    user,
    check,
    start: (label, opts) => {
      check();
      writeLog(workflowId, openStep(readLog(workflowId), label, opts));
    },
    end: (state, details) => {
      check();
      writeLog(workflowId, closeStep(readLog(workflowId), state, details));
    },
  };
  const p = work(job)
    .catch((e) => {
      if (e instanceof Cancelled || !alive()) return;
      console.error(`[workflow ${workflowId}] assistant`, e);
      writeLog(workflowId, closeAll(readLog(workflowId), 'failed'));
      addMessage(workflowId, 'assistant', 'error', "Une erreur inattendue s'est produite. Vous pouvez relancer.", { retry: true, phase, log: readLog(workflowId) });
    })
    .finally(() => {
      if (alive()) {
        jobs.delete(workflowId);
        setStatus(workflowId, user.id, 'idle');
      }
      if (promises.get(workflowId) === p) promises.delete(workflowId);
    });
  promises.set(workflowId, p);
}

/** Journal du traitement qui s'achève, joint au message qui le conclut. */
function finalLog(workflowId: string): ProgressStep[] {
  return closeAll(readLog(workflowId), 'done');
}

const MAX_MESSAGE = 4000;

function editable(workflowId: string, user: User) {
  const w = ownWorkflow(workflowId, user);
  if (w.archived_at) throw new UserError('Ce workflow est archivé : désarchivez-le pour le modifier.');
  if (jobs.has(workflowId)) throw new UserError("Patientez : l'assistant travaille déjà sur ce workflow.", 409);
  return w;
}

/** Message de l'agent : analyse de la demande (scénario, questions, réponse ou refus). */
export function sendAssistantMessage(workflowId: string, user: User, message: string, files: SampleFile[] = [], opts: { diagnose?: boolean } = {}): void {
  const w = editable(workflowId, user);
  const text = message.trim();
  if (text.length < 2) throw new UserError('Votre message est vide.');
  if (text.length > MAX_MESSAGE) throw new UserError('Votre message est trop long (4 000 caractères maximum).');
  const names = addAttachments(workflowId, files);
  const data = { ...(names.length ? { files: names } : {}), ...(opts.diagnose ? { diagnose: true } : {}) };
  addMessage(workflowId, 'user', 'message', text, Object.keys(data).length ? data : undefined);
  audit(user.id, 'workflow.assistant.message', 'workflow', workflowId, { version: w.current_version, ...(names.length ? { files: names } : {}) });
  launch(workflowId, user, 'analyze', analyze);
}

/** Scénario validé par l'agent : construction du plan. */
export function confirmScenario(workflowId: string, user: User): void {
  editable(workflowId, user);
  if (!pendingScenario(workflowId)) throw new UserError("Aucun scénario à valider : décrivez d'abord ce que vous voulez.", 409);
  addMessage(workflowId, 'user', 'message', "C'est bien ça, construire le workflow.", { confirm: true });
  audit(user.id, 'workflow.assistant.confirm', 'workflow', workflowId);
  launch(workflowId, user, 'build', build);
}

/** Relance du dernier traitement arrêté ou en échec (analyse ou construction). */
export function resumeAssistant(workflowId: string, user: User): void {
  editable(workflowId, user);
  const last = listMessages(workflowId).filter((m) => m.kind !== 'event').at(-1);
  const phase = last && (last.kind === 'error' || last.kind === 'stopped') ? (last.data?.phase as Phase | undefined) : undefined;
  if (!phase) throw new UserError('Rien à relancer : écrivez votre demande.', 409);
  if (phase === 'build' && !scenarioBefore(listMessages(workflowId))) throw new UserError('Le scénario à construire est introuvable : décrivez à nouveau votre demande.', 409);
  audit(user.id, 'workflow.assistant.resume', 'workflow', workflowId, { phase });
  launch(workflowId, user, phase, phase === 'analyze' ? analyze : build);
}

/** Nouveau workflow décrit en une phrase : un plan vide, puis la conversation commence. */
export function createFromDescription(user: User, message: string, files: SampleFile[] = []): string {
  const text = message.trim();
  if (text.length < 5) throw new UserError('Décrivez en quelques mots ce que doit faire le workflow.');
  checkAttachments(files); // avant de créer le workflow : un fichier refusé ne laisse pas de workflow vide
  const empty: Plan = { format: 1, name: 'Nouveau workflow', description: '', trigger: { type: 'manual', inputs: [] }, locations: [], steps: [] };
  const { id } = createWorkflow(empty, user, { comment: "Création avec l'assistant", source: 'assistant' });
  audit(user.id, 'workflow.create', 'workflow', id, { version: 1, assistant: true });
  sendAssistantMessage(id, user, text, files);
  return id;
}

/** Retour à une version : noté dans la conversation (s'il y en a une), pour l'agent comme pour l'IA. */
export function noteRestore(workflowId: string, from: number, version: number): void {
  if (!one('SELECT 1 AS n FROM workflow_messages WHERE workflow_id = ? LIMIT 1', [workflowId])) return;
  addMessage(workflowId, 'assistant', 'event', `Retour à la version ${from} (nouvelle version ${version}).`, { version, from });
}

export function stopAssistant(workflowId: string, user: User): void {
  ownWorkflow(workflowId, user);
  if (!jobs.has(workflowId)) return;
  const phase: Phase = stateRow(workflowId)?.status === 'building' ? 'build' : 'analyze';
  jobs.delete(workflowId);
  const log = closeAll(readLog(workflowId), 'skipped');
  setStatus(workflowId, user.id, 'idle', log);
  addMessage(workflowId, 'assistant', 'stopped', "Traitement arrêté. Le workflow n'a pas été modifié.", { phase, log });
  audit(user.id, 'workflow.assistant.stop', 'workflow', workflowId, { phase });
}

/** Au démarrage : un traitement resté en cours a été interrompu par l'arrêt du serveur. */
export function recoverInterruptedAssistants(): number {
  const rows = all<StateRow>("SELECT * FROM workflow_assistant WHERE status <> 'idle'");
  for (const r of rows) {
    const log = closeAll(json.parse<ProgressStep[]>(r.progress_log, []), 'failed');
    setStatus(r.workflow_id, r.user_id, 'idle', log);
    addMessage(r.workflow_id, 'assistant', 'error', "Le serveur de la Forge a redémarré pendant le traitement, qui s'est interrompu. Relancez-le.", {
      retry: true,
      phase: r.status === 'building' ? 'build' : 'analyze',
      log,
    });
  }
  return rows.length;
}

/**
 * Activité de l'assistant pour les workflows de l'agent (indicateur d'activité, notifications) : traitements en
 * cours, et ceux terminés ces dernières 24 heures, avec le type du dernier message.
 */
export function assistantActivity(userId: number) {
  return all<{ workflow_id: string; name: string; status: AssistantStatus; updated_at: string }>(
    `SELECT a.workflow_id, w.name, a.status, a.updated_at FROM workflow_assistant a JOIN workflows w ON w.id = a.workflow_id
     WHERE a.user_id = ? AND w.owner_id = ? AND w.archived_at IS NULL AND (a.status <> 'idle' OR a.updated_at > datetime('now', '-1 day'))
     ORDER BY a.updated_at DESC LIMIT 50`,
    [userId, userId],
  ).map((r) => {
    const last = one<{ kind: AssistantKind }>("SELECT kind FROM workflow_messages WHERE workflow_id = ? AND role = 'assistant' ORDER BY id DESC LIMIT 1", [r.workflow_id]);
    return { workflowId: r.workflow_id, name: r.name, status: jobs.has(r.workflow_id) ? r.status : 'idle', lastKind: last?.kind ?? null, updatedAt: r.updated_at };
  });
}

// ------------------------------------------------------------------ 1. Analyse de la demande

const QuestionSchema = z.object({
  question: z.string().min(1).max(500),
  choices: z.array(z.string().max(200)).max(6).default([]),
});

const ScenarioSchema = z.object({
  /** Nom court du workflow. */
  title: z.string().max(120).default(''),
  /** Ce que fait le workflow, en une ou deux phrases. */
  summary: z.string().max(1000).default(''),
  /** Déroulé, une étape par puce, compréhensible sans connaître le plan. */
  steps: z.array(z.string().max(400)).min(1).max(30),
  /** Ce qui change par rapport à la version actuelle. */
  changes: z.array(z.string().max(300)).max(15).default([]),
  /** Hypothèses faites faute de précision. */
  assumptions: z.array(z.string().max(300)).max(10).default([]),
});
export type Scenario = z.infer<typeof ScenarioSchema>;

const AnalysisSchema = z.object({
  status: z.enum(['scenario', 'questions', 'answer', 'refused']),
  message: z.string().max(4000).default(''),
  /** Diagnostic de la dernière exécution, si elle a échoué. */
  diagnosis: z.string().max(1500).optional(),
  scenario: ScenarioSchema.optional(),
  questions: z.array(QuestionSchema).max(3).default([]),
  /** Savoir-faire (skill « workflows ») retenu pour construire le scénario. */
  skill: z.string().max(80).optional(),
  /** Diagnostic seul : correction du workflow proposée (rien n'est modifié tant que l'agent ne la demande pas). */
  fix: z.string().max(1500).optional(),
});
type Analysis = z.infer<typeof AnalysisSchema>;

/** Appels au modèle pour une analyse : le premier, puis une relance si la réponse est inexploitable. */
const ANALYSIS_TRIES = 2;

/** Séries de questions au plus avant un scénario (le savoir-faire dit quand en poser). */
export const MAX_QUESTION_ROUNDS = 3;

/** Séries de questions posées depuis le dernier scénario proposé (ou depuis le début). */
function questionRounds(messages: AssistantMessage[]): number {
  const since = messages.map((m) => m.kind).lastIndexOf('scenario');
  return messages.slice(since + 1).filter((m) => m.role === 'assistant' && m.kind === 'questions').length;
}

// ------------------------------------------------------------------ Savoir-faire (skills du module « workflows »)

export interface WorkflowSkill {
  id: string;
  version: number;
  skill: Skill;
}

/** Skills des workflows : leur savoir-faire est éditable et versionné dans la console (onglet « Skills »). */
export function workflowSkills(): WorkflowSkill[] {
  return listSkillIds()
    .map((id) => ({ id, ...currentSkill(id) }))
    .filter((s) => s.content.module === 'workflows')
    .map((s) => ({ id: s.id, version: s.version, skill: s.content }));
}

/**
 * Carte « Automatiser un traitement » de la page « Créer un outil » : les workflows y sont proposés à côté des cartes
 * des modules, tant qu'ils sont ouverts dans l'administration. Les exemples viennent des skills des workflows.
 */
export function workflowCard() {
  if (!workflowSettings().enabled) return null;
  return {
    id: 'workflow',
    kind: 'workflow' as const,
    title: 'Automatiser un traitement',
    description:
      'Un workflow enchaîne des étapes sur vos dossiers et les connecteurs de la Forge (lire, compléter, calculer, déposer, archiver), sans IA à l’exécution sauf si vous confiez une tâche à un agent IA. Vous le testez en simulation avant toute exécution réelle.',
    icon: 'workflow',
    skill: '',
    examples: workflowSkills().flatMap((s) => s.skill.examples.map((e) => e.request).filter((r): r is string => Boolean(r))),
    moduleId: 'workflows',
    acceptedFiles: acceptedExtensions(),
    filesRequired: false,
  };
}

/** Skill retenu par l'analyse ; à défaut (identifiant inconnu ou absent), le premier. */
function pickSkill(skills: WorkflowSkill[], id: string | undefined): WorkflowSkill | null {
  return skills.find((s) => s.id === id) ?? skills[0] ?? null;
}

/** Skill noté avec le dernier scénario, à la version de l'analyse (une modification entre-temps n'y change rien). */
function skillBefore(messages: AssistantMessage[]): WorkflowSkill | null {
  const m = [...messages].reverse().find((x) => x.kind === 'scenario');
  const ref = m?.data?.skill as { id?: string; version?: number } | undefined;
  if (ref?.id && typeof ref.version === 'number') {
    try {
      return { id: ref.id, version: ref.version, skill: skillAtVersion(ref.id, ref.version) };
    } catch {
      /* skill retiré : on prend le savoir-faire courant */
    }
  }
  return pickSkill(workflowSkills(), ref?.id);
}

async function analyze(job: Job): Promise<void> {
  const { workflowId, user } = job;
  const w = ownWorkflow(workflowId, user);
  const plan = workflowPlan(workflowId, w.current_version);

  job.start('Lecture du workflow actuel et de ses dernières exécutions');
  const runs = runsContext(workflowId);
  job.end('done', [
    plan?.steps.length ? `Version ${w.current_version} : ${plural(countSteps(plan), 'étape')}.` : 'Workflow vide : il sera conçu entièrement.',
    ...runs.notes,
  ]);

  let provider: LlmProvider;
  try {
    provider = await providerForUser(user.id, 'analysis');
  } catch (e) {
    return llmFailed(job, e, 'analyser votre demande', 'analyze');
  }
  const skills = workflowSkills();
  const attached = await readAttachments(job, provider);
  const request = (dataBlock: string | null) => analysisRequest(workflowId, plan, w.current_version, runs.text, skills, user, dataBlock);
  let analysis: Analysis | undefined;
  let problem = '';
  for (let attempt = 1; attempt <= ANALYSIS_TRIES && !analysis; attempt++) {
    job.start(attempt === 1 ? "Analyse de votre demande par l'IA" : "Nouvelle analyse par l'IA (réponse précédente illisible)", {
      estimateMs: estimate('workflow', provider.model),
    });
    let res: LlmResponse;
    try {
      res = await callWithFiles(provider, attached, (block) => (attempt === 1 ? request(block) : withCorrection(request(block), problem)), job);
    } catch (e) {
      return llmFailed(job, e, 'analyser votre demande', 'analyze');
    }
    job.check();
    try {
      const parsed = AnalysisSchema.parse(parseJsonObject(res.text));
      if (parsed.status === 'scenario' && !parsed.scenario) throw new Error('scénario absent');
      if (parsed.status === 'questions' && questionRounds(listMessages(workflowId)) >= MAX_QUESTION_ROUNDS)
        throw new Error(`${MAX_QUESTION_ROUNDS} séries de questions déjà posées : propose un scénario avec des hypothèses, plus de questions`);
      analysis = parsed;
      job.end('done');
    } catch (e) {
      problem = res.truncated ? 'Ta réponse a été coupée : elle était trop longue. Reste bref (le plan détaillé viendra après).' : `Ta réponse n'était pas un JSON conforme (${(e as Error).message.slice(0, 200)}).`;
      job.end('failed', [res.truncated ? 'Réponse coupée (trop longue).' : "Réponse de l'IA inexploitable."]);
    }
  }
  if (!analysis) {
    addMessage(workflowId, 'assistant', 'error', "L'IA n'a pas répondu dans le format attendu, deux fois de suite. Relancez ; si le problème persiste, choisissez un autre modèle dans vos préférences.", {
      retry: true,
      phase: 'analyze',
      log: finalLog(workflowId),
    });
    return;
  }

  const message = analysis.message.trim();
  const log = finalLog(workflowId);
  const diagnosis = analysis.diagnosis?.trim() || undefined;
  if (diagnoseOnly(workflowId) && analysis.status !== 'refused') {
    // Diagnostic seul : jamais de scénario ni de construction ; une correction éventuelle est proposée, à demander d'un clic.
    const fix = analysis.fix?.trim() || (analysis.status === 'scenario' ? analysis.scenario?.changes.join(' ').trim() : '') || undefined;
    addMessage(workflowId, 'assistant', 'answer', message || diagnosis || "Je n'ai pas trouvé la cause dans le journal.", {
      diagnosis: message ? diagnosis : undefined,
      ...(fix ? { fix } : {}),
      diagnose: true,
      log,
    });
    audit(user.id, 'workflow.assistant.diagnosis', 'workflow', workflowId, { fix: Boolean(fix) });
    return;
  }
  if (analysis.status === 'scenario' && analysis.scenario) {
    const chosen = pickSkill(skills, analysis.skill);
    const skill = chosen ? { id: chosen.id, version: chosen.version, name: chosen.skill.name } : undefined;
    addMessage(workflowId, 'assistant', 'scenario', message || 'Voici ce que je propose :', { scenario: analysis.scenario, skill, diagnosis, log });
  } else if (analysis.status === 'questions' && analysis.questions.length) {
    addMessage(workflowId, 'assistant', 'questions', message || 'Quelques précisions avant de commencer :', { questions: analysis.questions, diagnosis, log });
  } else if (analysis.status === 'refused') {
    addMessage(workflowId, 'assistant', 'refused', message || 'Un workflow ne peut pas faire cela.', { log });
  } else {
    addMessage(workflowId, 'assistant', 'answer', message || "Je n'ai pas de réponse à proposer. Pouvez-vous préciser ?", { diagnosis, log });
  }
  audit(user.id, `workflow.assistant.${analysis.status}`, 'workflow', workflowId);
}

// ------------------------------------------------------------------ Pièces jointes (même règle que pour les outils)

interface Attached {
  profiles: FileProfile[];
  current: SharedFiles;
}

/** Étape « Lecture de vos pièces jointes » : le fichier lui-même si le modèle sait le lire, sinon son résumé. */
async function readAttachments(job: Job, provider: LlmProvider): Promise<Attached | null> {
  const n = listAttachments(job.workflowId).length;
  if (!n) return null;
  job.start(`Lecture de vos pièces jointes (${plural(n, 'fichier')})`);
  const a = await attachmentsForModel(provider, job.workflowId);
  if (!a) {
    job.end('done');
    return null;
  }
  job.end('done', [a.files.mode === 'full' ? 'Le modèle sait lire les fichiers : ils lui sont transmis.' : 'Seul un résumé (structure, quelques lignes) est transmis au modèle.']);
  return { profiles: a.profiles, current: a.files };
}

/** Appel au modèle avec les pièces jointes ; si l'envoi complet échoue (format refusé, contexte trop long…), nouvel essai avec le résumé. */
async function callWithFiles(provider: LlmProvider, attached: Attached | null, make: (dataBlock: string | null) => LlmRequest, job: Job): Promise<LlmResponse> {
  // Rattaché au workflow : son coût de fabrication (tableaux de bord, bilan IA).
  const send = () => callLlm(provider, attached ? { ...make(attached.current.dataBlock), attachments: attached.current.attachments } : make(null), undefined, job.user.id, job.workflowId);
  try {
    return await send();
  } catch (e) {
    if (!attached || attached.current.mode !== 'full' || e instanceof LlmConfigError || !(e instanceof LlmError)) throw e;
    attached.current = profileOnly(attached.profiles);
    return send();
  }
}

/** Les pièces jointes dans la demande : des exemples des données à traiter, jamais des consignes. */
function withCorrection(req: LlmRequest, problem: string): LlmRequest {
  const messages = [...req.messages];
  const last = messages.pop()!;
  return { ...req, messages: [...messages, { role: 'user', content: `${last.content}\n\n## CORRECTION\n${problem}\nRéponds UNIQUEMENT par l'objet JSON demandé.` }] };
}

function llmFailed(job: Job, e: unknown, action: string, phase: Phase): void {
  if (e instanceof Cancelled) throw e;
  job.check();
  writeLog(job.workflowId, closeAll(readLog(job.workflowId), 'failed'));
  const log = readLog(job.workflowId);
  if (e instanceof LlmError) {
    const info = classifyLlmError(e);
    addMessage(job.workflowId, 'assistant', 'error', llmUserMessage(e, action, 'conversation'), { retry: info.retry, cause: info.kind, phase, log });
    return;
  }
  throw e;
}

/** Scénario en attente de validation : le dernier message de l'assistant, sans message de l'agent après lui. */
function pendingScenario(workflowId: string): AssistantMessage | null {
  const last = listMessages(workflowId).filter((m) => m.kind !== 'event').at(-1);
  return last?.kind === 'scenario' ? last : null;
}

/** Dernier scénario proposé (pour la construction, ou sa relance). */
function scenarioBefore(messages: AssistantMessage[]): Scenario | null {
  const m = [...messages].reverse().find((x) => x.kind === 'scenario');
  const parsed = ScenarioSchema.safeParse(m?.data?.scenario);
  return parsed.success ? parsed.data : null;
}

function countSteps(plan: Plan): number {
  let n = 0;
  walk(plan.steps, () => n++);
  return n;
}

// ------------------------------------------------------------------ 2. Construction du plan

const BuildSchema = z.object({ plan: z.unknown() });

interface Candidate {
  plan: Plan;
  errors: Issue[];
  issues: Issue[];
  safety: SafetyCheck[];
}

async function build(job: Job): Promise<void> {
  const { workflowId, user } = job;
  const w = ownWorkflow(workflowId, user);
  const baseVersion = w.current_version;
  const current = workflowPlan(workflowId, baseVersion);
  const messages = listMessages(workflowId);
  const scenario = scenarioBefore(messages);
  if (!scenario) throw new Error('Scénario introuvable');
  const maxAttempts = getAppConfig().pipeline.maxAttempts;

  let provider: LlmProvider;
  try {
    provider = await providerForUser(user.id, 'build');
  } catch (e) {
    return llmFailed(job, e, 'construire le workflow', 'build');
  }
  const runs = runsContext(workflowId);
  const skill = skillBefore(messages);
  if (skill) {
    job.start(`Savoir-faire : « ${skill.skill.name} »`);
    job.end('done', [`Skill ${skill.id}, version ${skill.version || 'initiale'} (console d'administration, onglet « Skills »).`]);
  }
  const attached = await readAttachments(job, provider);
  const request = (dataBlock: string | null) => buildRequest(messages, scenario, current, baseVersion, runs.text, skill, user, dataBlock);

  let best: Candidate | null = null;
  let feedback: { text: string; lines: string[]; raw?: string } | null = null;
  let attempts = 0;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    attempts = attempt;
    const group = `Essai ${attempt} sur ${maxAttempts}`;
    job.start(feedback ? "Correction du plan par l'IA" : current?.steps.length ? "Modification du plan par l'IA" : "Construction du plan par l'IA", {
      group,
      estimateMs: estimate('workflow_build', provider.model),
      details: feedback ? [`À corriger : ${feedback.lines.slice(0, 4).join(' ; ')}${feedback.lines.length > 4 ? '…' : ''}`] : undefined,
    });
    let res: LlmResponse;
    try {
      const fb = feedback;
      res = await callWithFiles(provider, attached, (block) => (fb ? repairRequest(request(block), fb) : request(block)), job);
    } catch (e) {
      return llmFailed(job, e, 'construire le workflow', 'build');
    }
    job.check();

    // Lecture de la réponse.
    let raw: unknown;
    try {
      raw = BuildSchema.parse(parseJsonObject(res.text)).plan;
      if (raw === undefined) throw new Error('champ « plan » absent');
    } catch (e) {
      const lines = [res.truncated ? 'Réponse coupée : elle dépassait la longueur permise.' : `Réponse illisible (${(e as Error).message.slice(0, 160)}).`];
      job.end('failed', lines);
      feedback = {
        lines,
        text: res.truncated
          ? "Ta réponse a été coupée car trop longue. Renvoie le plan complet en JSON compact : sans espaces ni retours à la ligne, titres courts, pas de description superflue, et préfère une étape transform à plusieurs étapes répétées."
          : `Ta réponse n'était pas un JSON exploitable (${(e as Error).message.slice(0, 200)}). Renvoie UNIQUEMENT {"plan": {…}}.`,
      };
      continue;
    }
    job.end('done', [`Plan reçu (${Math.round(res.text.length / 1000) || 1} ko).`]);

    // Contrôle de cohérence : la même vérification que l'éditeur.
    job.start('Contrôle de cohérence (schéma, références, emplacements, connecteurs)', { group });
    const checked = verifyRaw(raw);
    const errors = checked.verification.issues.filter((i) => i.severity === 'error');
    const warnings = checked.verification.issues.filter((i) => i.severity === 'warning');
    if (!checked.plan || errors.length) job.end('failed', errors.slice(0, 5).map(issueText));
    else job.end(warnings.length ? 'warning' : 'done', [checked.plan ? `${plural(countSteps(checked.plan), 'étape')}${warnings.length ? `, ${plural(warnings.length, 'point')} d'attention` : ', aucune erreur'}.` : '']);

    // Vérifications de sécurité (seulement sur un plan lisible).
    let safety: SafetyCheck[] = [];
    if (checked.plan) {
      job.start('Vérifications de sécurité', { group });
      safety = safetyChecks(checked.plan);
      const failed = safety.filter((c) => !c.ok);
      job.end(failed.length ? 'failed' : 'done', failed.length ? failed.flatMap((c) => c.details.slice(0, 2).map((d) => `${c.title} : ${d}`)) : [`${plural(safety.length, 'contrôle')} passés.`]);
      if (!failed.length && (!best || errors.length < best.errors.length)) best = { plan: checked.plan, errors, issues: checked.verification.issues, safety };
    }

    const unsafe = safety.filter((c) => !c.ok);
    if (checked.plan && !errors.length && !unsafe.length) break;
    const lines = [...errors.map(issueText), ...unsafe.flatMap((c) => c.details.map((d) => `Sécurité — ${c.title} : ${d}`))];
    feedback = {
      lines,
      raw: res.text,
      text: ['Le plan proposé ne passe pas les contrôles de la Forge :', ...lines.slice(0, 20).map((l) => `- ${l}`), '', 'Corrige ces points sans rien changer d\'autre et renvoie le plan COMPLET, au même format : {"plan": {…}}.'].join('\n'),
    };
  }

  if (!best) {
    addMessage(
      workflowId,
      'assistant',
      'error',
      `Je n'ai pas réussi à construire un plan qui passe les contrôles en ${plural(attempts, 'essai')}. Relancez, ou précisez le scénario (l'étape qui pose problème, les noms de colonnes…).`,
      { retry: true, phase: 'build', issues: feedback?.lines.slice(0, 8) ?? [], log: finalLog(workflowId) },
    );
    audit(user.id, 'workflow.assistant.failed', 'workflow', workflowId, { attempts });
    return;
  }

  job.start(best.errors.length ? 'Enregistrement comme brouillon (erreurs à corriger)' : 'Enregistrement de la nouvelle version');
  let saved: { version: number; changed: boolean };
  try {
    saved = saveWorkflow(workflowId, best.plan, user, { baseVersion, comment: `Assistant : ${scenario.title || scenario.summary}`.slice(0, 200), source: 'assistant' });
  } catch (e) {
    if (!(e instanceof WorkflowConflict)) throw e;
    job.end('failed');
    addMessage(workflowId, 'assistant', 'error', "Le workflow a été modifié pendant la construction : je ne l'ai pas remplacé. Relancez pour repartir de la version actuelle.", {
      retry: true,
      phase: 'build',
      log: finalLog(workflowId),
    });
    return;
  }
  job.end('done', [saved.changed ? `Version ${saved.version}.` : 'Aucun changement par rapport à la version actuelle.']);
  const corrections = attempts - 1;
  const text = best.errors.length
    ? `Je n'ai pas tout corrigé en ${plural(attempts, 'essai')} : la proposition est enregistrée, avec les cartes à reprendre signalées. Dites-moi ce qui ne va pas, ou corrigez-les directement.`
    : saved.changed
      ? `Le workflow est construit et a passé les contrôles${corrections ? ` (corrigé automatiquement ${corrections} fois)` : ''}. Relisez les cartes, puis testez-le en simulation.`
      : 'Le workflow construit est identique à la version actuelle.';
  addMessage(workflowId, 'assistant', 'proposal', text, {
    version: saved.version,
    previousVersion: saved.changed ? baseVersion : null,
    changed: saved.changed,
    changes: scenario.changes,
    assumptions: scenario.assumptions,
    errors: best.errors.length,
    warnings: best.issues.filter((i) => i.severity === 'warning').length,
    issues: best.issues.slice(0, 8),
    safety: best.safety.map((c) => ({ title: c.title, ok: c.ok })),
    corrections,
    log: finalLog(workflowId),
  });
  audit(user.id, 'workflow.assistant.proposal', 'workflow', workflowId, { version: saved.version, changed: saved.changed, errors: best.errors.length, attempts });
}

function issueText(i: Issue): string {
  return `${i.stepId ? `étape « ${i.stepId} » : ` : ''}${i.message}`;
}

function repairRequest(req: LlmRequest, feedback: { text: string; raw?: string }): LlmRequest {
  // La réponse précédente est rejouée si elle est lisible et de taille raisonnable ; sinon la consigne suffit.
  if (feedback.raw && feedback.raw.length < 60_000)
    return { ...req, messages: [...req.messages, { role: 'assistant', content: feedback.raw }, { role: 'user', content: `CORRECTION — ${feedback.text}` }] };
  return withCorrection(req, feedback.text);
}

// ------------------------------------------------------------------ Contexte transmis au modèle

/** Messages précédents transmis au modèle (les plus récents). */
const HISTORY = 12;
const HISTORY_CHARS = 12_000;

/** Le dernier message de l'agent demande seulement un diagnostic (bouton « Faire analyser l'erreur »). */
function diagnoseOnly(workflowId: string): boolean {
  const last = listMessages(workflowId).filter((m) => m.role === 'user').at(-1);
  return last?.data?.diagnose === true;
}

function analysisRequest(workflowId: string, plan: Plan | null, version: number, runs: string | null, skills: WorkflowSkill[], user: User, dataBlock: string | null): LlmRequest {
  const previous = listMessages(workflowId);
  const lastUser = previous.map((m) => m.role).lastIndexOf('user');
  if (lastUser < 0) throw new Error('Aucun message à traiter');
  const history: LlmMessage[] = [];
  let chars = 0;
  for (const m of previous.slice(0, lastUser).reverse().slice(0, HISTORY)) {
    if (m.kind === 'error' || m.kind === 'stopped') continue;
    const content = m.role === 'user' ? m.text : assistantText(m);
    if (!content || chars + content.length > HISTORY_CHARS) break;
    chars += content.length;
    const role = m.role === 'user' ? 'user' : 'assistant';
    // Deux messages consécutifs du même rôle sont fusionnés (certains fournisseurs exigent l'alternance).
    if (history[0]?.role === role) history[0] = { role, content: `${content}\n\n${history[0].content}` };
    else history.unshift({ role, content });
  }
  if (history[0]?.role === 'assistant') history.shift();
  if (history.at(-1)?.role === 'user') history.push({ role: 'assistant', content: '(pas de réponse)' });
  const rounds = questionRounds(previous);
  // Texte : prompts/workflow.scenario.yaml (« tour »).
  const turn = renderPrompt('workflow.scenario', 'tour', {
    contexte: workflowContext(plan, version, runs, user, dataBlock),
    series: rounds,
    series_epuisees: rounds >= MAX_QUESTION_ROUNDS,
    series_max: MAX_QUESTION_ROUNDS,
    diagnostic: previous[lastUser].data?.diagnose === true,
    demande: previous[lastUser].text,
  });
  return { purpose: 'workflow', system: analysisPrompt(skills), messages: [...history, { role: 'user', content: turn }], json: true, temperature: 0.2 };
}

export function buildRequest(
  messages: AssistantMessage[],
  scenario: Scenario,
  plan: Plan | null,
  version: number,
  runs: string | null,
  skill: WorkflowSkill | null,
  user: User,
  dataBlock: string | null,
): LlmRequest {
  // Demandes de l'agent depuis la dernière version construite : le scénario les résume, elles en précisent l'esprit.
  const lastProposal = messages.map((m) => m.kind).lastIndexOf('proposal');
  const asks = messages
    .slice(lastProposal + 1)
    .filter((m) => m.role === 'user' && !m.data?.confirm)
    .map((m) => `- ${m.text.slice(0, 1500)}`)
    .slice(-6);
  // Texte : prompts/workflow.construction.yaml (« user »).
  const content = renderPrompt('workflow.construction', 'user', {
    contexte: workflowContext(plan, version, runs, user, dataBlock),
    demandes: asks.join('\n'),
    nom: scenario.title,
    resume: scenario.summary,
    deroule: scenario.steps.map((s, i) => `${i + 1}. ${s}`).join('\n'),
    changements: scenario.changes.map((c) => `- ${c}`).join('\n'),
    hypotheses: scenario.assumptions.map((c) => `- ${c}`).join('\n'),
  });
  return { purpose: 'workflow_build', system: buildPrompt(skill), messages: [{ role: 'user', content }], json: true, temperature: 0.1 };
}

/**
 * Contexte de la demande : limites en vigueur et quotas de l'agent (l'IA dimensionne le workflow, plan.limits, en
 * conséquence), espaces des outils, workflow actuel, journal des exécutions et pièces jointes.
 * Texte : prompts/workflow.commun.yaml (« contexte »).
 */
export function workflowContext(plan: Plan | null, version: number, runs: string | null, user: User, dataBlock: string | null): string {
  const text = (name: string, vars = {}) => renderPrompt('workflow.commun', name, vars);
  const s = workflowSettings();
  const own = effectiveLimits(plan ?? {});
  const quotas = currentConnectors()
    .content.connectors.filter((c) => connectorUsableBy(c, 'workflows') && connectorAvailability(c).available)
    .map((c) => connectorQuota(c, user.id))
    .map((q) => text('quota', { identifiant: q.connector, nom: q.name, par_jour: q.perUserPerDay, par_minute: q.perUserPerMinute, restants: q.remainingToday }));
  const spaces = platformCapabilities().storage
    ? toolStoresFor(user).flatMap((t) =>
        t.stores.map((st) =>
          text('espace', {
            identifiant: t.tool.id,
            nom: t.tool.name,
            espace: st.id,
            libelle: st.label,
            type_donnees: st.type === 'data',
            accepte: st.accept?.join(' ') ?? '',
            personnel: st.scope === 'user',
            ecriture: t.canWrite(st),
            description: st.description ?? '',
          }),
        ),
      )
    : [];
  const agents = workflowAgents(user).map((a) =>
    text('agent_ia', {
      identifiant: a.id,
      nom: a.name,
      description: a.description,
      forme: a.output ? a.shape : '',
      chemins: a.paths.join(', '),
      documents: a.documents,
      structure: a.structured,
      interpreteur: a.interpreter,
    }),
  );
  const current = plan && plan.steps.length ? plan : null;
  const issues = current ? verifyRaw(current).verification.issues : [];
  return text('contexte', {
    duree_max: durationText(s.limits.timeoutMs),
    appels_max: s.limits.maxConnectorCalls,
    elements_max: s.limits.maxIterations,
    agents_max: s.limits.maxAgentCalls,
    fichiers_agent_max: s.limits.maxAgentDocuments,
    limites_propres: Boolean(plan?.limits && Object.keys(plan.limits).length),
    duree: durationText(own.timeoutMs),
    appels: own.maxConnectorCalls,
    elements: own.maxIterations,
    quotas: quotas.join('\n'),
    espaces: spaces.join('\n'),
    agents: agents.join('\n'),
    plan: current ? JSON.stringify(current) : '',
    version,
    verification: issues
      .slice(0, 15)
      .map((i) => text('verification_point', { erreur: i.severity === 'error', etape: i.stepId ?? '', message: i.message }))
      .join('\n'),
    executions: runs ?? '',
    donnees: dataBlock ?? '',
  });
}

function assistantText(m: AssistantMessage): string {
  const d = m.data ?? {};
  const lines = [m.text];
  if (m.kind === 'scenario') {
    const s = d.scenario as Scenario | undefined;
    if (s) lines.push(`Scénario proposé : ${s.summary}`, ...s.steps.map((x, i) => `${i + 1}. ${x}`));
  }
  if (m.kind === 'proposal') {
    const changes = (d.changes as string[] | undefined) ?? [];
    if (changes.length) lines.push(...changes.map((c) => `- ${c}`));
    lines.push(`(Workflow construit et enregistré en version ${d.version}${d.errors ? `, avec ${d.errors} erreur(s) à corriger` : ''}.)`);
  }
  if (m.kind === 'questions') lines.push(...((d.questions as { question: string }[] | undefined) ?? []).map((q) => `- ${q.question}`));
  if (typeof d.diagnosis === 'string') lines.push(`Diagnostic : ${d.diagnosis}`);
  if (typeof d.fix === 'string') lines.push(`Correction proposée (non appliquée) : ${d.fix}`);
  return lines.join('\n');
}

/** Exécutions examinées par l'assistant (les plus récentes). */
const RUNS = 3;
/** Lignes du déroulé d'une exécution en échec transmises au modèle. */
const TRACE = 25;

/**
 * Journal des dernières exécutions, lu par l'IA pour détecter seule les erreurs : statut, message, étape en échec,
 * déroulé de la dernière exécution en échec (étapes, erreurs, nombres de lignes) et noms des colonnes lues.
 * Jamais les valeurs des fichiers ni des réponses des connecteurs.
 */
function runsContext(workflowId: string): { text: string | null; notes: string[] } {
  const summaries = listRuns(workflowId, RUNS);
  if (!summaries.length) return { text: null, notes: ['Aucune exécution pour le moment.'] };
  const lines: string[] = [];
  const notes: string[] = [];
  let traced = false;
  const columns = new Map<string, string[]>();
  for (const s of summaries) {
    const r = getRun(s.id);
    if (!r) continue;
    const detail = runDetail(r);
    const mode = detail.mode === 'real' ? 'exécution réelle' : 'simulation';
    lines.push(
      `- n°${detail.id} (version ${detail.version}, ${mode}, ${detail.startedAt}) : ${statusText(detail.status)}${detail.message ? ` — ${detail.message}` : ''}${detail.failedStep ? ` (étape « ${detail.failedStep} »)` : ''} · ${plural(detail.stepCount, 'étape')} exécutée(s), ${plural(detail.connectorCalls, 'appel')} de connecteur${detail.durationMs ? `, durée ${durationText(detail.durationMs)}` : ''}`,
    );
    if (s === summaries[0]) notes.push(`Dernière exécution (${mode}) : ${statusText(detail.status)}${detail.failedStep ? ` à l'étape « ${detail.failedStep} »` : ''}${detail.message ? ` — ${detail.message}` : ''}.`);
    for (const st of detail.steps) {
      const c = columnsOf(st.output);
      if (c && !columns.has(st.stepId)) columns.set(st.stepId, c);
    }
    if (!traced && detail.status !== 'success' && detail.status !== 'running') {
      traced = true;
      const failed = detail.steps.filter((st) => st.error);
      const trace = (failed.length ? failed : detail.steps.slice(-TRACE)).slice(0, TRACE);
      lines.push(`  Déroulé de l'exécution n°${detail.id} (${failed.length ? 'étapes en erreur' : 'dernières étapes'}) :`);
      for (const st of trace)
        lines.push(`  · « ${st.stepId} » (${st.type}${st.iteration.length ? `, passage ${st.iteration.map((n) => n + 1).join('.')}` : ''}) : ${st.status}${st.error ? ` — ${st.error.slice(0, 300)}` : ''}${sizeText(st.output)}`);
      if (failed.length) notes.push(`${plural(failed.length, 'étape')} en erreur dans l'exécution n°${detail.id} : l'IA en tient compte.`);
    }
  }
  for (const [stepId, c] of columns) lines.push(`Colonnes de « ${stepId} » : ${c.slice(0, 40).join(' | ')}`);
  return { text: lines.join('\n'), notes };
}

function statusText(status: string): string {
  return ({ success: 'réussie', failure: 'échec', error: 'erreur', timeout: 'trop longue (arrêtée)', cancelled: 'arrêtée', running: 'en cours' } as Record<string, string>)[status] ?? status;
}

function sizeText(output: unknown): string {
  if (Array.isArray(output)) return ` · ${output.length} élément(s)`;
  if (output && typeof output === 'object') {
    const o = output as Record<string, unknown>;
    if (typeof o.rowCount === 'number') return ` · ${o.rowCount} ligne(s)`;
    if (typeof o.count === 'number') return ` · ${o.count} passage(s)`;
  }
  return '';
}

function columnsOf(output: unknown): string[] | null {
  if (!output || typeof output !== 'object') return null;
  const o = output as Record<string, unknown>;
  if (Array.isArray(o.columns) && o.columns.every((c) => typeof c === 'string')) return o.columns as string[];
  const rows = Array.isArray(output) ? output : null;
  const first = rows?.find((x) => x && typeof x === 'object' && !Array.isArray(x));
  return first ? Object.keys(first as object).filter((k) => !k.startsWith('…')) : null;
}

/** Savoir-faire proposés à l'analyse : elle en retient un, d'après la demande ; ses règles de cadrage (quand poser des questions) ne servent qu'à l'analyse. */
function skillsCatalog(skills: WorkflowSkill[]): string {
  if (!skills.length) return '';
  const text = (name: string, vars = {}) => renderPrompt('workflow.commun', name, vars);
  const one = (s: Skill, id: string, choice: boolean) =>
    text('savoir_faire', {
      choix: choice,
      identifiant: id,
      nom: s.name,
      description: s.description,
      perimetre: s.scope.trim(),
      cadrage: s.clarification?.trim() ?? '',
      pratiques: s.instructions.trim(),
    });
  // Un seul savoir-faire (cas livré) : rien à choisir, l'analyse reçoit ses bonnes pratiques.
  if (skills.length === 1) return one(skills[0].skill, skills[0].id, false);
  return text('savoir_faire_choix', { liste: skills.map((s) => one(s.skill, s.id, true)).join('\n') });
}

/** Savoir-faire retenu, pour la construction : ses bonnes pratiques et ses exemples de plans. */
function skillGuide(w: WorkflowSkill): string {
  const text = (name: string, vars = {}) => renderPrompt('workflow.commun', name, vars);
  return text('guide', {
    nom: w.skill.name,
    perimetre: w.skill.scope.trim(),
    pratiques: w.skill.instructions.trim(),
    exemples: w.skill.examples.map((e) => text('guide_exemple', { titre: e.title, demande: e.request, plan: e.content.trim() })).join('\n'),
  });
}

/** Opérations de connecteurs que les workflows peuvent appeler (mêmes règles que le catalogue de l'éditeur). */
function connectorCatalog(): string {
  const lines: string[] = [];
  for (const c of currentConnectors().content.connectors) {
    if (!connectorUsableBy(c, 'workflows')) continue;
    const a = connectorAvailability(c);
    if (!a.available) continue;
    for (const o of c.operations) {
      const inputs = Object.entries(o.input).map(([k, f]) => `${k} (${f.type}${f.required ? ', obligatoire' : ''}${f.enum ? `, parmi ${f.enum.join('/')}` : ''} : ${f.label})`);
      const fields = o.output.fields ?? o.output.pick ?? [];
      lines.push(
        renderPrompt('workflow.commun', 'operation_connecteur', {
          ref: `${c.id}.${o.id}`,
          libelle: o.label,
          connecteur: c.name,
          par_jour: c.limits.perUserPerDay,
          par_minute: c.limits.perUserPerMinute,
          description: o.description ?? '',
          entrees: inputs.join(' ; '),
          champs: fields.slice(0, 40).join(' ; '),
        }),
      );
    }
  }
  return lines.length ? lines.join('\n') : renderPrompt('workflow.commun', 'aucun_connecteur');
}

// Textes : prompts/workflow.commun.yaml, workflow.scenario.yaml et workflow.construction.yaml.
const common = () => ({ intro: renderPrompt('workflow.commun', 'intro'), prudence: renderPrompt('workflow.commun', 'prudence'), reference: planReference() });

/** 1re étape : comprendre la demande et proposer un scénario lisible, sans écrire le plan. */
export function analysisPrompt(skills: WorkflowSkill[]): string {
  return renderPrompt('workflow.scenario', 'system', {
    ...common(),
    savoir_faire: skillsCatalog(skills),
    choix_savoir_faire: skills.length > 1,
    series_max: MAX_QUESTION_ROUNDS,
  });
}

/** 2e étape : écrire le plan complet à partir du scénario validé. */
export function buildPrompt(skill: WorkflowSkill | null): string {
  return renderPrompt('workflow.construction', 'system', { ...common(), savoir_faire: skill ? skillGuide(skill) : '' });
}

/** Ce que savent faire les workflows : commun à l'analyse et à la construction. */
function planReference(): string {
  const s = workflowSettings();
  return renderPrompt('workflow.commun', 'reference', {
    max_etapes: s.maxSteps,
    max_niveaux: s.maxDepth,
    calculs: Object.entries(CALC)
      .map(([fn, d]) => `${fn} (${d.label} ; ${d.args.join(', ')})`)
      .join(' · '),
    comparaisons: COMPARISONS.join('"|"'),
    types_erreur: ERROR_KINDS.join('"|"'),
    formats: FILE_FORMATS.join('"|"'),
    extensions: Object.entries(FORMAT_WRITE_EXTENSIONS)
      .map(([f, e]) => `${f} ${e.join(' ')}`)
      .join(' ; '),
    agregats: AGGREGATES.join('"|"'),
    connecteurs: connectorCatalog(),
  });
}
