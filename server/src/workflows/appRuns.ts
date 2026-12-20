/**
 * Workflows lancés depuis une application (ADR-004, lot 2) : forge.workflow('id').run(valeurs).
 *
 * - L'application déclare ses workflows ("workflows" du manifeste) ; seuls ceux de son concepteur sont permis.
 * - L'exécution tourne avec les droits de celui qui utilise l'application : ses dossiers (les siens s'il en a choisi,
 *   sinon ceux de l'auteur s'ils lui sont ouverts), ses connexions, ses quotas. Jamais plus que ce qu'il a lui-même.
 * - Pendant l'essai d'une application (demande en cours), le workflow tourne en simulation : rien n'est écrit.
 * - Un traitement long continue sans l'application : la Forge prévient l'utilisateur à la fin (appRunAlerts).
 */
import type { User } from '../core/auth.ts';
import { all, json, one } from '../core/db.ts';
import { findOperation } from '../core/connectors.ts';
import { UserError } from '../pipeline/orchestrator.ts';
import type { RunMode } from './engine.ts';
import { rootsFor, workflowBindings } from './files.ts';
import { canWrite } from './plan.ts';
import { cancelRun, getRun, startRun, type RunStatus } from './runs.ts';
import { workflowPlan, type WorkflowRow } from './store.ts';
import { verifyPlan } from './verify.ts';

/** Au-delà, un traitement est « long » : l'application n'attend plus, la Forge prévient l'utilisateur à la fin. */
export const LONG_RUN_MS = 60_000;

/** D'où part la demande : application publiée (exécution réelle) ou essai d'une demande en cours (simulation). */
export interface AppWorkflowContext {
  toolId: string | null;
  sessionId: string | null;
  /** Concepteur de l'application : seuls ses workflows peuvent être déclarés. */
  ownerId: number;
  workflows: string[];
  mode: RunMode;
}

/**
 * Branché par les solutions (lot 3) : version épinglée du workflow dans la solution de l'application, et paramètres de
 * la solution (valeurs de lancement manquantes).
 */
let pinFor: (toolId: string | null, workflowId: string) => { version: number | null; params: Record<string, unknown> } = () => ({ version: null, params: {} });
export function registerWorkflowPin(f: typeof pinFor) {
  pinFor = f;
}

/** Workflow déclaré par l'application, à son concepteur, avec son plan (version épinglée par la solution, sinon courante). */
export function appWorkflow(ctx: AppWorkflowContext, workflowId: string): { w: WorkflowRow; version: number; plan: NonNullable<ReturnType<typeof workflowPlan>>; params: Record<string, unknown> } {
  if (!ctx.workflows.includes(workflowId)) throw new UserError(`Workflow « ${workflowId} » non déclaré par cette application.`, 403, 'undeclared');
  const w = one<WorkflowRow>('SELECT * FROM workflows WHERE id = ?', [workflowId]);
  if (!w) throw new UserError('Workflow introuvable.', 404);
  if (w.owner_id !== ctx.ownerId) throw new UserError("Ce workflow n'appartient pas au concepteur de l'application.", 403);
  if (w.archived_at) throw new UserError(`Le workflow « ${w.name} » est archivé : l'application ne peut plus le lancer.`, 409);
  const pin = pinFor(ctx.toolId, w.id);
  const version = pin.version ?? w.current_version;
  const plan = workflowPlan(w.id, version);
  if (!plan) throw new UserError(`Le workflow « ${w.name} » n'a pas de plan exécutable.`, 409);
  return { w, version, plan, params: pin.params };
}

/** Workflow que l'application d'un auteur peut lancer : entrées et résultats, pour la fabrication et le cadrage. */
export interface AppWorkflowBrief {
  id: string;
  name: string;
  description: string;
  inputs: { name: string; label: string; type: string; required: boolean }[];
  outputs: string[];
  writes: boolean;
}

/** Workflows de l'auteur (non archivés, plan vérifié) : ceux que ses applications peuvent déclarer. */
export function workflowsForAuthor(userId: number): AppWorkflowBrief[] {
  const rows = all<WorkflowRow>('SELECT * FROM workflows WHERE owner_id = ? AND archived_at IS NULL ORDER BY updated_at DESC LIMIT 30', [userId]);
  const out: AppWorkflowBrief[] = [];
  for (const w of rows) {
    const plan = workflowPlan(w.id, w.current_version);
    if (!plan || !verifyPlan(plan).ok) continue;
    const outputs: string[] = [];
    const visit = (steps: unknown[]) => {
      for (const s of steps as { type: string; label?: string; steps?: unknown[]; then?: unknown[]; else?: unknown[] }[]) {
        if (s.type === 'output' && s.label) outputs.push(s.label);
        for (const k of ['steps', 'then', 'else'] as const) if (Array.isArray(s[k])) visit(s[k]!);
      }
    };
    visit(plan.steps as unknown[]);
    out.push({
      id: w.id,
      name: w.name,
      description: w.description,
      inputs: (plan.trigger.inputs ?? []).map((i) => ({ name: i.name, label: i.label, type: i.type, required: i.required })),
      outputs,
      writes: writesOf(plan).length > 0,
    });
  }
  return out;
}

/** Durée habituelle (moyenne des 10 dernières exécutions réussies), ou null. */
export function typicalDurationMs(workflowId: string): number | null {
  const r = one<{ avg: number | null; n: number }>(
    `SELECT AVG(duration_ms) AS avg, COUNT(*) AS n FROM (SELECT duration_ms FROM workflow_runs WHERE workflow_id = ? AND status = 'success' AND duration_ms IS NOT NULL ORDER BY id DESC LIMIT 10)`,
    [workflowId],
  );
  return r && r.n ? Math.round(r.avg ?? 0) : null;
}

/** Ce que le workflow modifie, en clair (confirmation demandée à l'utilisateur avant le premier lancement). */
function writesOf(plan: NonNullable<ReturnType<typeof workflowPlan>>): string[] {
  const out: string[] = [];
  for (const l of plan.locations) if (canWrite(l.access)) out.push(`enregistre des fichiers dans « ${l.label} »`);
  const v = verifyPlan(plan);
  for (const ref of new Set(v.operations)) {
    const op = findOperation(ref);
    if (op?.operation.effect === 'write') out.push(`modifie des données du service « ${op.connector.name} » (${op.operation.label ?? ref})`);
  }
  return out;
}

/** Description pour l'hôte : entrées, dossiers à régler pour cet utilisateur, ce qui sera modifié, durée habituelle. */
export function describeAppWorkflow(ctx: AppWorkflowContext, workflowId: string, user: User) {
  const { w, plan } = appWorkflow(ctx, workflowId);
  const personal = new Set(
    all<{ location_id: string }>('SELECT location_id FROM workflow_user_bindings WHERE workflow_id = ? AND user_id = ?', [w.id, user.id]).map((r) => r.location_id),
  );
  const owner = user.id === w.owner_id;
  return {
    id: w.id,
    name: w.name,
    description: w.description,
    inputs: plan.trigger.inputs ?? [],
    mode: ctx.mode,
    owner,
    locations: workflowBindings(w.id, plan, user.id).map((b) => ({
      id: b.location.id,
      label: b.location.label,
      access: b.location.access,
      root: b.root ? { id: b.root.id, label: b.root.label } : null,
      folder: b.folder,
      personal: personal.has(b.location.id),
      problem: b.problem,
    })),
    roots: rootsFor(user.id).map((r) => ({ id: r.id, label: r.label, access: r.access })),
    writes: writesOf(plan),
    typicalMs: typicalDurationMs(w.id),
    longMs: LONG_RUN_MS,
  };
}

export function startAppRun(ctx: AppWorkflowContext, workflowId: string, user: User, inputs: Record<string, unknown>): number {
  const { w, version, plan, params } = appWorkflow(ctx, workflowId);
  // Paramètres de la solution : ils complètent les valeurs que l'application ne donne pas (mêmes noms que les entrées).
  const names = new Set((plan.trigger.inputs ?? []).map((i) => i.name));
  const fromSolution = Object.fromEntries(Object.entries(params).filter(([k]) => names.has(k) && inputs[k] === undefined));
  return startRun(w, version, plan, user, { mode: ctx.mode, inputs: { ...fromSolution, ...inputs }, origin: 'app', toolId: ctx.toolId ?? undefined });
}

/** Exécution lancée par cet utilisateur depuis une application, pour ce workflow. */
function ownAppRun(workflowId: string, runId: number, user: User) {
  const r = getRun(runId);
  if (!r || r.workflow_id !== workflowId || r.user_id !== user.id || r.origin !== 'app') throw new UserError('Exécution introuvable.', 404);
  return r;
}

export interface AppRunState {
  runId: number;
  status: RunStatus;
  message: string | null;
  /** Résultats des étapes « output » : libellé et valeur (aperçu borné). */
  outputs: { label: string; value: unknown }[];
  stepCount: number;
  durationMs: number | null;
  startedAt: string;
  simulation: boolean;
}

export function appRunState(ctx: AppWorkflowContext, workflowId: string, runId: number, user: User): AppRunState {
  if (!ctx.workflows.includes(workflowId)) throw new UserError(`Workflow « ${workflowId} » non déclaré par cette application.`, 403, 'undeclared');
  const r = ownAppRun(workflowId, runId, user);
  const steps = one<{ n: number }>('SELECT COUNT(*) AS n FROM workflow_run_steps WHERE run_id = ?', [runId])?.n ?? 0;
  return {
    runId: r.id,
    status: r.status,
    message: r.message,
    outputs: json.parse<{ label: string; value: unknown }[]>(r.outputs, []).map((o) => ({ label: o.label, value: o.value })),
    stepCount: r.status === 'running' ? steps : r.step_count,
    durationMs: r.duration_ms,
    startedAt: r.started_at,
    simulation: r.mode === 'simulation',
  };
}

export function stopAppRun(ctx: AppWorkflowContext, workflowId: string, runId: number, user: User): boolean {
  if (!ctx.workflows.includes(workflowId)) throw new UserError(`Workflow « ${workflowId} » non déclaré par cette application.`, 403, 'undeclared');
  ownAppRun(workflowId, runId, user);
  return cancelRun(runId);
}

/** Traitements longs lancés depuis une application et terminés depuis peu : l'utilisateur est prévenu (en-tête de la Forge). */
export function appRunAlerts(userId: number) {
  return all<{ id: number; workflow_id: string; name: string; tool_id: string | null; tool_name: string | null; status: string; ended_at: string }>(
    `SELECT r.id, r.workflow_id, w.name, r.tool_id, t.name AS tool_name, r.status, r.ended_at
       FROM workflow_runs r JOIN workflows w ON w.id = r.workflow_id LEFT JOIN tools t ON t.id = r.tool_id
      WHERE r.user_id = ? AND r.origin = 'app' AND r.status <> 'running' AND r.duration_ms >= ? AND r.ended_at > datetime('now', '-2 days')
      ORDER BY r.id DESC LIMIT 20`,
    [userId, LONG_RUN_MS],
  ).map((r) => ({ runId: r.id, workflowId: r.workflow_id, name: r.name, toolId: r.tool_id, toolName: r.tool_name, status: r.status, at: r.ended_at }));
}
