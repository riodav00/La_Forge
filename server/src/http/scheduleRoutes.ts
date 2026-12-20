/**
 * Routes du petit orchestrateur : planification d'un workflow, jeton d'appel externe (Rundeck), déclenchement et
 * suivi par ce jeton, export d'un job Rundeck, vue d'administration.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { audit } from '../core/audit.ts';
import { getAppConfig } from '../core/config.ts';
import { one } from '../core/db.ts';
import { UserError } from '../pipeline/orchestrator.ts';
import { getRun } from '../workflows/runs.ts';
import {
  checkTriggerToken,
  createTriggerToken,
  deleteSchedule,
  isExternalOnly,
  launchNoted,
  listSchedules,
  revokeTriggerToken,
  rundeckJob,
  saveSchedule,
  scheduleAlerts,
  scheduleReadiness,
  scheduleView,
  setScheduleStatus,
} from '../workflows/schedule.ts';
import { getWorkflow, ownWorkflow, type WorkflowRow } from '../workflows/store.ts';
import { requireAdmin, requireUser } from './common.ts';

const TriggerBody = z.object({ inputs: z.record(z.string(), z.unknown()).optional() }).strict();

function bearer(req: FastifyRequest): string | undefined {
  const h = req.headers.authorization;
  return typeof h === 'string' && h.startsWith('Bearer ') ? h.slice(7).trim() : undefined;
}

/** Workflow appelé de l'extérieur : seul le jeton du workflow ouvre la route (pas de session). */
function tokenWorkflow(req: FastifyRequest): WorkflowRow {
  const id = (req.params as { id: string }).id;
  const w = one<WorkflowRow>('SELECT * FROM workflows WHERE id = ?', [id]);
  // Même réponse pour un workflow inconnu et un jeton faux : rien à deviner.
  if (!w || !checkTriggerToken(id, bearer(req))) throw new UserError('Jeton absent ou non valable pour ce workflow.', 401);
  if (w.archived_at) throw new UserError('Workflow archivé.', 409);
  return w;
}

/** Adresse de la Forge vue par Rundeck : celle de la requête (derrière un proxy, l'en-tête Host transmis). */
function baseUrl(req: FastifyRequest): string {
  const host = req.headers.host ?? `${getAppConfig().server.host}:${getAppConfig().server.port}`;
  return `${req.protocol}://${host}`;
}

export function scheduleRoutes(app: FastifyInstance) {
  // ---------------------------------------------------------------- Planification (propriétaire)

  /** Échecs et pauses récents des planifications de l'utilisateur (avis dans la Forge). */
  app.get('/api/workflows/schedule-alerts', async (req) => ({ alerts: scheduleAlerts(requireUser(req).id) }));

  app.get('/api/workflows/:id/schedule', async (req) => {
    const user = requireUser(req);
    const w = getWorkflow((req.params as { id: string }).id, user);
    return { schedule: scheduleView(w.id), readiness: scheduleReadiness(w) };
  });

  app.put('/api/workflows/:id/schedule', async (req) => {
    const user = requireUser(req);
    const w = ownWorkflow((req.params as { id: string }).id, user);
    return { schedule: saveSchedule(w, user, req.body), readiness: scheduleReadiness(w) };
  });

  app.put('/api/workflows/:id/schedule/status', async (req) => {
    const user = requireUser(req);
    const w = ownWorkflow((req.params as { id: string }).id, user);
    const body = z.object({ status: z.enum(['active', 'paused']) }).parse(req.body);
    return { schedule: setScheduleStatus(w, user, body.status), readiness: scheduleReadiness(w) };
  });

  app.delete('/api/workflows/:id/schedule', async (req) => {
    const user = requireUser(req);
    const w = ownWorkflow((req.params as { id: string }).id, user);
    deleteSchedule(w, user);
    return { schedule: scheduleView(w.id), readiness: scheduleReadiness(w) };
  });

  /** « Lancer maintenant » : comme un lancement planifié (version en vigueur, réel, mêmes garde-fous). */
  app.post('/api/workflows/:id/schedule/run-now', async (req) => {
    const user = requireUser(req);
    const w = ownWorkflow((req.params as { id: string }).id, user);
    const v = scheduleView(w.id);
    if (!v || isExternalOnly(v)) throw new UserError("Ce workflow n'est pas planifié dans la Forge.", 404);
    const ready = scheduleReadiness(w);
    if (!ready.ok) throw new UserError(`Lancement impossible : ${ready.reasons.join(' ; ')}.`, 409);
    const inputs = { ...v.definition.inputs, ...(v.definition.type === 'files' ? { fichiers: '' } : {}) };
    const r = launchNoted(w, 'schedule', inputs);
    audit(user.id, 'workflow.schedule.run_now', 'workflow', w.id, r);
    return r;
  });

  // ---------------------------------------------------------------- Jeton d'appel externe

  app.post('/api/workflows/:id/trigger-token', async (req) => {
    const user = requireUser(req);
    const w = ownWorkflow((req.params as { id: string }).id, user);
    const ready = scheduleReadiness(w);
    if (!ready.ok) throw new UserError(`Jeton impossible : ${ready.reasons.join(' ; ')}.`, 409);
    return { token: createTriggerToken(w, user), schedule: scheduleView(w.id) };
  });

  app.delete('/api/workflows/:id/trigger-token', async (req) => {
    const user = requireUser(req);
    const w = ownWorkflow((req.params as { id: string }).id, user);
    revokeTriggerToken(w, user);
    return { schedule: scheduleView(w.id) };
  });

  app.get('/api/workflows/:id/rundeck', async (req, reply) => {
    const user = requireUser(req);
    const w = ownWorkflow((req.params as { id: string }).id, user);
    reply.header('content-type', 'application/yaml; charset=utf-8');
    reply.header('content-disposition', `attachment; filename="forge-${w.id}.rundeck.yaml"`);
    return rundeckJob(w, baseUrl(req));
  });

  // ---------------------------------------------------------------- Appels externes (jeton du workflow)

  /** Déclenchement (Rundeck…) : 202 avec le n° d'exécution, 409 si sauté (exécution en cours, plafond). */
  app.post('/api/workflows/:id/trigger', async (req, reply) => {
    const w = tokenWorkflow(req);
    const ready = scheduleReadiness(w);
    if (!ready.ok) throw new UserError(`Lancement impossible : ${ready.reasons.join(' ; ')}.`, 409);
    const body = TriggerBody.parse(req.body ?? {});
    const r = launchNoted(w, 'api', body.inputs ?? {});
    audit(w.owner_id, 'workflow.trigger', 'workflow', w.id, r);
    if ('skipped' in r) return reply.code(409).send(r);
    return reply.code(202).send(r);
  });

  /** Suivi d'une exécution par le même jeton : l'état seulement, pas les données. */
  app.get('/api/workflows/:id/trigger/:runId', async (req) => {
    const w = tokenWorkflow(req);
    const r = getRun(Number((req.params as { runId: string }).runId));
    if (!r || r.workflow_id !== w.id) throw new UserError('Exécution introuvable.', 404);
    return { runId: r.id, status: r.status, message: r.message, startedAt: r.started_at, endedAt: r.ended_at };
  });

  // ---------------------------------------------------------------- Administration

  app.get('/api/admin/workflow-schedules', async (req) => {
    requireAdmin(req);
    return { schedules: listSchedules() };
  });
}
