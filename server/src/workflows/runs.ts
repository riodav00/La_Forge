/**
 * Exécutions de workflows dans la Forge (ADR-002, première version : à la demande de l'agent, sans planification).
 *
 * Chaque exécution tourne dans un PROCESSUS SÉPARÉ (workflows/runnerProcess.ts) : un plan qui boucle ou consomme
 * trop de mémoire n'affecte pas le serveur, et il est arrêté au-delà de la durée permise. Le processus n'a ni secret
 * ni base : il demande chaque appel de connecteur au serveur, qui le fait passer par la passerelle avec la
 * déclaration du plan vérifié (opérations permises), les quotas de l'agent et la trace habituelle.
 */
import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { audit } from '../core/audit.ts';
import type { User } from '../core/auth.ts';
import { all, json, one, run } from '../core/db.ts';
import { ROOT } from '../core/paths.ts';
import { CALL_RETRIES_MAX, CALL_TIMEOUT_MS, callOperation, connectorQuota, dailyQuotaMessage, errorKind } from '../connectors/gateway.ts';
import { currentConnectors, findOperation } from '../core/connectors.ts';
import { UserError } from '../pipeline/orchestrator.ts';
import { EngineError, prepareInputs, type EngineLimits, type RunMode, type RunResult, type StepEvent } from './engine.ts';
import { AGENT_RESULT_KINDS, planAgents, type Plan } from './plan.ts';
import { askAgent, agentErrorKind } from './agentStep.ts';
import { ServerFileHost } from './files.ts';
import { ServerStoreHost } from './toolStores.ts';
import type { FromRunner, ToRunner } from './runnerProcess.ts';
import { effectiveLimits, workflowSettings } from './settings.ts';
import type { WorkflowRow } from './store.ts';
import { verifyPlan } from './verify.ts';
import { requireConnections } from './connections.ts';

const text = z.string().max(2000);
const ifExists = z.enum(['fail', 'rename']);
/** Forme des demandes de l'exécuteur, revérifiée côté serveur. */
const HostArgs = {
  call: z.tuple([
    z.string().max(80),
    z.unknown(),
    z
      .object({
        timeoutMs: z.number().int().min(CALL_TIMEOUT_MS.min).max(CALL_TIMEOUT_MS.max).optional(),
        retries: z.number().int().min(0).max(CALL_RETRIES_MAX).optional(),
        /** Fichier renvoyé (ADR-005) : emplacement et chemin où le déposer. */
        saveTo: z.object({ location: text, path: text.nullable() }).strict().optional(),
      })
      .strict()
      .default({}),
  ]),
  list: z.tuple([text, z.object({ folder: text, pattern: text.nullable(), recursive: z.boolean() }).strict()]),
  read: z.tuple([text, text]),
  write: z.tuple([text, text, z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/, 'contenu en base 64 attendu'), ifExists]),
  move: z.tuple([text, text, text, text, ifExists]),
  appendOpen: z.tuple([text, text, ifExists]),
  appendWrite: z.tuple([z.string().regex(/^[a-f0-9]{24}$/), z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/, 'contenu en base 64 attendu')]),
  appendClose: z.tuple([
    z.string().regex(/^[a-f0-9]{24}$/),
    z.object({ as: z.enum(['csv', 'excel']), sheet: z.string().max(31).optional(), delimiter: z.string().max(1).optional() }).strict().nullable(),
  ]),
  records: z.tuple([text, text, z.record(z.string().max(64), z.union([z.string().max(1000), z.number(), z.boolean(), z.null()])).nullable(), z.number().int().min(1).max(10_000).nullable()]),
  put: z.tuple([text, text, text.nullable(), z.unknown()]),
  storeFile: z.tuple([text, text, text]),
  storeList: z.tuple([text, text]),
  storeWrite: z.tuple([text, text, text, z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/, 'contenu en base 64 attendu')]),
  agent: z.tuple([
    z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    z.record(z.string().max(41), z.unknown()),
    z.array(z.object({ location: text, path: text }).strict()).max(100),
    text.nullable().default(null),
    z.enum(AGENT_RESULT_KINDS).nullable().default(null),
    text.nullable().default(null),
  ]),
};

const RUNNER = fileURLToPath(new URL('./runnerProcess.ts', import.meta.url));

export type RunStatus = 'running' | 'success' | 'failure' | 'cancelled' | 'timeout' | 'error';

interface Active {
  userId: number;
  child: ChildProcess;
  finish: (status: RunStatus, data?: Partial<RunResult>) => void;
  done: Promise<void>;
}
const active = new Map<number, Active>();

/** Aperçu borné d'une valeur (affichage du déroulé) : la valeur elle-même si elle est petite, sinon son début. */
export function preview(v: unknown, maxKb = workflowSettings().previewKb): unknown {
  if (v === undefined) return null;
  const text = JSON.stringify(v) ?? 'null';
  if (text.length <= maxKb * 1024) return v;
  return { tronque: true, taille: text.length, debut: text.slice(0, maxKb * 1024) };
}

/** Variables d'environnement transmises au processus : de quoi démarrer Node, aucun secret (CONNECTOR_…, FORGE_…). */
function runnerEnv(): NodeJS.ProcessEnv {
  const keep = ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'LANG'];
  return Object.fromEntries(keep.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]]));
}

/** Supprime l'historique au-delà de la durée de conservation (le déroulé des étapes suit, par cascade). */
export function purgeRuns(): number {
  const days = workflowSettings().retentionDays;
  return Number(run(`DELETE FROM workflow_runs WHERE started_at < datetime('now', ?) AND status <> 'running'`, [`-${days} days`]).changes);
}

/** Au démarrage du serveur : les exécutions en cours ont été interrompues par l'arrêt. */
export function recoverInterruptedRuns(): number {
  return Number(
    run(
      `UPDATE workflow_runs SET status = 'error', message = 'Exécution interrompue par un arrêt du serveur.', ended_at = datetime('now') WHERE status = 'running'`,
    ).changes,
  );
}

/** « 15 min », « 1 min 30 s », « 45 s ». */
export function durationText(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  return `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ''}`;
}

/**
 * Limites d'une exécution : celles du workflow sous les plafonds de l'administration, et pour chaque connecteur
 * appelé, ce qui reste du quota journalier de l'agent (fiche du connecteur). Un quota déjà épuisé refuse le lancement.
 */
export function runLimits(plan: Plan, operations: readonly string[], user: User) {
  const limits = effectiveLimits(plan);
  const budgets: NonNullable<EngineLimits['connectorBudgets']> = {};
  const doc = currentConnectors().content;
  for (const id of new Set(operations.map((o) => o.split('.')[0]))) {
    const c = doc.connectors.find((x) => x.id === id);
    if (!c) continue;
    const q = connectorQuota(c, user.id);
    if (q.remainingToday <= 0) throw new UserError(dailyQuotaMessage(c), 429);
    budgets[id] = {
      max: q.remainingToday,
      reason: `Quota du service « ${c.name} » atteint : ${q.perUserPerDay} appels par jour et par agent (fiche du connecteur), dont ${q.remainingToday} restaient au lancement. L'exécution s'arrête pour ne pas le dépasser : relancez la suite demain, ou demandez à l'administration de relever ce quota.`,
    };
  }
  return { ...limits, connectorBudgets: budgets };
}

/** D'où vient une exécution : bouton, planification de la Forge, arrivée de fichiers, appel externe (Rundeck). */
export type RunOrigin = 'manual' | 'schedule' | 'files' | 'api' | 'app';

export interface StartOptions {
  mode: RunMode;
  inputs?: Record<string, unknown>;
  origin?: RunOrigin;
  /** Application d'où part l'exécution (origin 'app'). */
  toolId?: string;
}

export function startRun(w: WorkflowRow, version: number, plan: Plan, user: User, opts: StartOptions): number {
  const settings = workflowSettings();
  if (!settings.enabled) throw new UserError("L'exécution des workflows est coupée par l'administration.", 503);
  if (w.archived_at) throw new UserError('Ce workflow est archivé : restaurez-le avant de l\'exécuter.', 409);
  const verification = verifyPlan(plan);
  if (!verification.ok) {
    const first = verification.issues.filter((i) => i.severity === 'error').slice(0, 3).map((i) => i.message);
    throw new UserError(`Le workflow ne peut pas être exécuté : ${first.join(' ; ')}`, 400);
  }
  let inputs: Record<string, unknown>;
  try {
    inputs = prepareInputs(plan.trigger.inputs, opts.inputs);
  } catch (e) {
    if (e instanceof EngineError) throw new UserError(e.message, 400);
    throw e;
  }
  // Connexions personnelles demandées par ses services et ceux de ses agents : faites avant de lancer.
  requireConnections(plan, user);
  // Emplacements de fichiers : tous reliés à un dossier ouvert à l'agent, avec les bons droits.
  const files = ServerFileHost.forRun(w.id, plan, user, opts.mode);
  const stores = new ServerStoreHost(user, opts.mode);
  const mine = [...active.values()].filter((a) => a.userId === user.id).length;
  if (mine >= settings.concurrentPerUser) throw new UserError(`Vous avez déjà ${mine} exécution(s) en cours : attendez qu'elles se terminent.`, 429);
  if (active.size >= settings.concurrentTotal) throw new UserError('La Forge exécute déjà le maximum de workflows simultanés : réessayez dans un instant.', 429);
  purgeRuns();
  const limits = runLimits(plan, verification.operations, user);
  const agents = planAgents(plan);

  const runId = Number(
    run(`INSERT INTO workflow_runs (workflow_id, version, user_id, mode, status, inputs, origin, tool_id) VALUES (?, ?, ?, ?, 'running', ?, ?, ?)`, [
      w.id,
      version,
      user.id,
      opts.mode,
      JSON.stringify(inputs),
      opts.origin ?? 'manual',
      opts.toolId ?? null,
    ]).lastInsertRowid,
  );
  audit(user.id, 'workflow.run', 'workflow', w.id, { runId, version, mode: opts.mode, origin: opts.origin ?? 'manual', ...(opts.toolId ? { tool: opts.toolId } : {}) });

  const started = Date.now();
  const child = fork(RUNNER, [], {
    cwd: ROOT,
    env: runnerEnv(),
    execArgv: ['--import', 'tsx', `--max-old-space-size=${settings.limits.memoryMb}`],
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  let stderr = '';
  child.stderr?.on('data', (d: Buffer) => {
    if (stderr.length < 4000) stderr += d.toString();
  });

  let ended = false;
  let resolveDone!: () => void;
  const done = new Promise<void>((r) => (resolveDone = r));
  const finish = (status: RunStatus, data: Partial<RunResult> = {}) => {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    active.delete(runId);
    // Fichiers remplis au fil de l'exécution et jamais terminés (arrêt, durée dépassée, plantage) : abandonnés.
    void files.discardAppends();
    run(
      `UPDATE workflow_runs SET status = ?, message = ?, failed_step = ?, outputs = ?, step_count = ?, connector_calls = ?, agent_calls = ?,
              data_in_chars = ?, data_out_chars = ?, ended_at = datetime('now'), duration_ms = ? WHERE id = ?`,
      [
        status,
        data.message?.slice(0, 1000) ?? null,
        data.failedStep ?? null,
        JSON.stringify((data.outputs ?? []).map((o) => ({ ...o, value: preview(o.value, settings.limits.maxValueKb) }))),
        data.stepExecutions ?? 0,
        data.connectorCalls ?? 0,
        data.agentCalls ?? 0,
        Math.max(0, Math.trunc(data.dataInChars ?? 0)),
        Math.max(0, Math.trunc(data.dataOutChars ?? 0)),
        Date.now() - started,
        runId,
      ],
    );
    if (child.exitCode === null && !child.killed) child.kill();
    resolveDone();
  };
  const timer = setTimeout(
    () => finish('timeout', { message: `Durée maximale dépassée (${durationText(limits.timeoutMs)}) : exécution arrêtée.` }),
    limits.timeoutMs,
  );
  active.set(runId, { userId: user.id, child, finish, done });

  /** Effets demandés par l'exécuteur, revalidés puis appliqués ici avec les règles de la Forge. */
  const hostCall = async (method: string, args: unknown[]): Promise<unknown> => {
    switch (method) {
      case 'call': {
        // Seules les opérations du plan vérifié sont permises (déclaration relue côté serveur, jamais celle du processus).
        const [operation, input, { saveTo, ...callOpts }] = HostArgs.call.parse(args);
        // Opération qui renvoie un fichier (ADR-005) : contrôlé par la passerelle, déposé ici avec les règles de l'emplacement.
        if (findOperation(operation)?.operation.output.file) {
          if (!saveTo) throw new Error("Cette opération renvoie un fichier : choisissez l'emplacement où le déposer");
          if (!plan.locations.some((l) => l.id === saveTo.location)) throw new Error(`Emplacement « ${saveTo.location} » absent du workflow vérifié`);
          const wanted = saveTo.path ? saveTo.path.replace(/\\/g, '/') : null;
          const r = await callOperation(operation, input, { userId: user.id, declared: verification.operations, workflowRunId: runId, ...callOpts, fileName: wanted?.split('/').pop() ?? null });
          const file = r.file!;
          const folder = wanted && wanted.includes('/') ? wanted.slice(0, wanted.lastIndexOf('/') + 1) : '';
          const change = await files.write(saveTo.location, `${folder}${file.name}`, file.data.toString('base64'), 'rename');
          return {
            fichier: { nom: change.name, chemin: change.path, emplacement: saveTo.location, type: file.ext, taille: file.size, simule: change.simulated },
            ...(r.value && typeof r.value === 'object' && Object.keys(r.value).length ? { reponse: r.value } : {}),
          };
        }
        // Modification d'un service externe : jamais faite en simulation, signalée à la passerelle en réel (jamais rejouée).
        if (findOperation(operation)?.operation.effect === 'write') {
          if (opts.mode === 'simulation') return { simule: true, operation, message: "Modification non faite : exécution en simulation" };
          return (await callOperation(operation, input, { userId: user.id, declared: verification.operations, workflowRunId: runId, ...callOpts, write: 'workflow' })).value;
        }
        return (await callOperation(operation, input, { userId: user.id, declared: verification.operations, workflowRunId: runId, ...callOpts })).value;
      }
      case 'files.list':
        return files.list(...HostArgs.list.parse(args));
      case 'files.read':
        return files.read(...HostArgs.read.parse(args));
      case 'files.write':
        return files.write(...HostArgs.write.parse(args));
      case 'files.move':
        return files.move(...HostArgs.move.parse(args));
      case 'files.appendOpen':
        return files.appendOpen(...HostArgs.appendOpen.parse(args));
      case 'files.appendWrite':
        return files.appendWrite(...HostArgs.appendWrite.parse(args));
      case 'files.appendClose':
        return files.appendClose(...HostArgs.appendClose.parse(args));
      case 'stores.records':
        return stores.records(...HostArgs.records.parse(args));
      case 'stores.put':
        return stores.put(...HostArgs.put.parse(args));
      case 'stores.list':
        return stores.list(...HostArgs.storeList.parse(args));
      case 'stores.read':
        return stores.read(...HostArgs.storeFile.parse(args));
      case 'stores.write':
        return stores.write(...HostArgs.storeWrite.parse(args));
      case 'agent': {
        // Seuls les agents du plan vérifié sont permis ; les documents sont lus ici, avec les droits des emplacements.
        const [agentId, input, documents, filesTo, result, folder] = HostArgs.agent.parse(args);
        if (!agents.includes(agentId)) throw new Error(`Agent « ${agentId} » absent du workflow vérifié`);
        // Fichiers produits : déposés dans l'emplacement que le plan vérifié désigne (droits et extensions de l'emplacement).
        if (filesTo !== null && !plan.locations.some((l) => l.id === filesTo)) throw new Error(`Emplacement « ${filesTo} » absent du workflow vérifié`);
        if (documents.length > (limits.maxAgentDocuments ?? 20)) throw new Error(`${documents.length} fichiers confiés à l'agent, ${limits.maxAgentDocuments ?? 20} au plus par demande`);
        return askAgent(agentId, user, input, documents, files, runId, filesTo, result, limits.maxAgentDocuments ?? 20, folder);
      }
      default:
        throw new Error(`Demande inconnue : ${method}`);
    }
  };

  const reply = (m: ToRunner) => {
    if (!ended && child.connected) child.send(m);
  };

  child.on('message', (m: FromRunner) => {
    if (ended) return;
    switch (m.type) {
      case 'host': {
        hostCall(m.method, m.args)
          .then((value) => reply({ type: 'reply', id: m.id, ok: true, value }))
          .catch((e: Error) =>
            reply({ type: 'reply', id: m.id, ok: false, error: e.message, kind: m.method === 'call' ? errorKind(e) : m.method === 'agent' ? agentErrorKind(e) : 'file' }),
          );
        break;
      }
      case 'step':
        recordStep(runId, m.event, settings.previewKb);
        break;
      case 'done':
        finish(m.result.status, m.result);
        break;
      case 'crash':
        finish('error', { message: `Exécution impossible : ${m.message}` });
        break;
    }
  });
  child.on('error', (e) => finish('error', { message: `Exécution impossible : ${e.message}` }));
  child.on('exit', (code) => {
    if (ended) return;
    const memory = /heap out of memory|Allocation failed/i.test(stderr);
    finish('error', {
      message: memory
        ? `Mémoire insuffisante : l'exécution dépasse ${settings.limits.memoryMb} Mo et a été arrêtée.`
        : `L'exécution s'est arrêtée de façon inattendue (code ${code ?? 'inconnu'}).`,
    });
  });

  child.send({ type: 'start', plan, inputs, limits, mode: opts.mode } satisfies ToRunner);
  return runId;
}

function recordStep(runId: number, e: StepEvent, previewKb: number) {
  run(
    `INSERT INTO workflow_run_steps (run_id, step_id, type, iteration, status, started_at, duration_ms, input, output, error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      runId,
      e.stepId,
      e.type,
      JSON.stringify(e.iteration),
      e.status,
      e.startedAt,
      e.durationMs,
      e.input === undefined ? null : JSON.stringify(preview(e.input, previewKb)),
      e.output === undefined ? null : JSON.stringify(preview(e.output, previewKb)),
      e.error?.slice(0, 1000) ?? null,
    ],
  );
}

/** Attend la fin d'une exécution (tests, arrêt du serveur). */
export function waitForRun(runId: number): Promise<void> {
  return active.get(runId)?.done ?? Promise.resolve();
}

export function isRunning(runId: number): boolean {
  return active.has(runId);
}

export function cancelRun(runId: number): boolean {
  const a = active.get(runId);
  if (!a) return false;
  a.finish('cancelled', { message: "Exécution arrêtée à la demande de l'agent." });
  return true;
}

/** Arrêt du serveur : toutes les exécutions en cours sont interrompues et notées comme telles. */
export function stopAllRuns(): void {
  for (const a of active.values()) a.finish('error', { message: 'Exécution interrompue par un arrêt du serveur.' });
}

// ------------------------------------------------------------------ Consultation

export interface RunRow {
  origin?: RunOrigin;
  tool_id?: string | null;
  id: number;
  workflow_id: string;
  version: number;
  user_id: number | null;
  mode: RunMode;
  status: RunStatus;
  inputs: string | null;
  outputs: string | null;
  message: string | null;
  failed_step: string | null;
  step_count: number;
  connector_calls: number;
  agent_calls: number;
  data_in_chars: number;
  data_out_chars: number;
  started_at: string;
  ended_at: string | null;
  duration_ms: number | null;
}

export function runSummary(r: RunRow) {
  return {
    id: r.id,
    workflowId: r.workflow_id,
    version: r.version,
    mode: r.mode,
    status: r.status,
    message: r.message,
    failedStep: r.failed_step,
    stepCount: r.step_count,
    connectorCalls: r.connector_calls,
    agentCalls: r.agent_calls ?? 0,
    origin: r.origin ?? 'manual',
    startedAt: r.started_at,
    endedAt: r.ended_at,
    durationMs: r.duration_ms,
  };
}

export function getRun(runId: number): RunRow | undefined {
  return one<RunRow>('SELECT * FROM workflow_runs WHERE id = ?', [runId]);
}

export function countRuns(workflowId: string): number {
  return all<{ n: number }>('SELECT COUNT(*) AS n FROM workflow_runs WHERE workflow_id = ?', [workflowId])[0].n;
}

export function listRuns(workflowId: string, limit = 50) {
  return all<RunRow>('SELECT * FROM workflow_runs WHERE workflow_id = ? ORDER BY id DESC LIMIT ?', [workflowId, limit]).map(runSummary);
}

/** Coût d'IA des agents sollicités par une exécution (dollars connus ; null : aucune demande). */
export function runAgentCost(runId: number): number | null {
  const r = one<{ n: number; usd: number | null }>(
    `SELECT COUNT(*) AS n, SUM(COALESCE(c.cost_usd, c.input_tokens * mp.input_per_token + c.output_tokens * mp.output_per_token)) AS usd
       FROM llm_calls c LEFT JOIN model_prices mp ON mp.model = c.model WHERE c.workflow_run_id = ?`,
    [runId],
  );
  return r && r.n ? (r.usd ?? 0) : null;
}

export function runDetail(r: RunRow) {
  const steps = all<{
    step_id: string;
    type: string;
    iteration: string;
    status: string;
    started_at: string;
    duration_ms: number | null;
    input: string | null;
    output: string | null;
    error: string | null;
  }>('SELECT * FROM workflow_run_steps WHERE run_id = ? ORDER BY id', [r.id]);
  return {
    ...runSummary(r),
    agentCostUsd: runAgentCost(r.id),
    inputs: json.parse(r.inputs, {}),
    outputs: json.parse(r.outputs, []),
    steps: steps.map((s) => ({
      stepId: s.step_id,
      type: s.type,
      iteration: json.parse<number[]>(s.iteration, []),
      status: s.status,
      startedAt: s.started_at,
      durationMs: s.duration_ms,
      input: json.parse(s.input, null),
      output: json.parse(s.output, null),
      error: s.error,
    })),
  };
}
