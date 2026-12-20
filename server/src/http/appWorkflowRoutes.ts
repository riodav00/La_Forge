/**
 * Workflows lancés depuis une application (ADR-004, lot 2) : appels de l'hôte de la Forge pour forge.workflow('id').
 * Les déclarations sont relues côté serveur (outil packagé ou essai de la demande), jamais celles du navigateur.
 *
 * - /api/tools/:id/workflows/:wf… : application publiée, exécution réelle avec les droits de l'utilisateur ;
 * - /api/sessions/:id/workflows/:wf… : essai d'une demande en cours, en simulation (rien n'est écrit).
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { audit } from '../core/audit.ts';
import type { User } from '../core/auth.ts';
import { extractCapabilities } from '../core/capabilities.ts';
import { one } from '../core/db.ts';
import { UserError } from '../pipeline/orchestrator.ts';
import { appRunAlerts, appRunState, appWorkflow, describeAppWorkflow, startAppRun, stopAppRun, type AppWorkflowContext } from '../workflows/appRuns.ts';
import { bindPersonalLocation, bindLocation } from '../workflows/files.ts';
import { requireUser } from './common.ts';

/** Branché par les solutions (lot 3) : paramètres de la solution d'un outil. */
let solutionSettingsForTool: (toolId: string) => unknown = () => null;
export function registerSolutionSettings(f: (toolId: string) => unknown) {
  solutionSettingsForTool = f;
}
import { usableCapabilities, usableTool } from './contextRoutes.ts';

function appContext(req: FastifyRequest, user: User, kind: 'tools' | 'sessions', version?: number): AppWorkflowContext {
  const id = (req.params as { id: string }).id;
  if (kind === 'tools') {
    const tool = usableTool(req, user);
    const { capabilities } = usableCapabilities(tool, user, version);
    return { toolId: tool.id, sessionId: null, ownerId: tool.owner_id, workflows: capabilities.workflows ?? [], mode: 'real' };
  }
  const row = one<{ artifact: string | null; user_id: number }>(
    `SELECT a.artifact, s.user_id FROM gen_sessions s JOIN gen_attempts a ON a.id = s.final_attempt_id WHERE s.id = ? AND s.user_id = ? AND s.status = 'ready'`,
    [id, user.id],
  );
  if (!row?.artifact) throw new UserError('Essai introuvable', 404);
  return { toolId: null, sessionId: id, ownerId: row.user_id, workflows: extractCapabilities(row.artifact).capabilities.workflows ?? [], mode: 'simulation' };
}

const versionQuery = (req: FastifyRequest) => {
  const v = Number((req.query as { version?: string }).version);
  return Number.isInteger(v) && v > 0 ? v : undefined;
};

export function appWorkflowRoutes(app: FastifyInstance) {
  /** Traitements longs lancés depuis une application et terminés : avis dans l'en-tête de la Forge. */
  app.get('/api/workflows/app-alerts', async (req) => ({ alerts: appRunAlerts(requireUser(req).id) }));

  /** Paramètres de la solution dont l'outil fait partie (forge.solution.settings) : null hors solution. */
  app.get('/api/tools/:id/solution-settings', async (req) => {
    usableTool(req, requireUser(req));
    return { settings: solutionSettingsForTool((req.params as { id: string }).id) };
  });

  for (const kind of ['tools', 'sessions'] as const) {
    const base = `/api/${kind}/:id/workflows/:wf`;

    app.get(base, async (req) => {
      const user = requireUser(req);
      const ctx = appContext(req, user, kind, versionQuery(req));
      return describeAppWorkflow(ctx, (req.params as { wf: string }).wf, user);
    });

    app.post(`${base}/runs`, async (req) => {
      const user = requireUser(req);
      const body = z
        .object({ inputs: z.record(z.string().max(64), z.union([z.string().max(2000), z.number(), z.boolean(), z.null()])).default({}), version: z.number().int().optional() })
        .parse(req.body ?? {});
      const ctx = appContext(req, user, kind, body.version);
      const wf = (req.params as { wf: string }).wf;
      const inputs = Object.fromEntries(Object.entries(body.inputs).filter(([, v]) => v !== null));
      const runId = startAppRun(ctx, wf, user, inputs);
      audit(user.id, 'workflow.app-run', 'workflow', wf, { runId, tool: ctx.toolId, session: ctx.sessionId, mode: ctx.mode });
      return appRunState(ctx, wf, runId, user);
    });

    app.get(`${base}/runs/:run`, async (req) => {
      const user = requireUser(req);
      const ctx = appContext(req, user, kind, versionQuery(req));
      const { wf, run } = req.params as { wf: string; run: string };
      return appRunState(ctx, wf, Number(run), user);
    });

    app.post(`${base}/runs/:run/stop`, async (req) => {
      const user = requireUser(req);
      const ctx = appContext(req, user, kind, versionQuery(req));
      const { wf, run } = req.params as { wf: string; run: string };
      stopAppRun(ctx, wf, Number(run), user);
      return appRunState(ctx, wf, Number(run), user);
    });

    /**
     * Dossier d'un emplacement pour cet utilisateur : l'auteur du workflow règle celui de son workflow ; les autres
     * utilisateurs choisissent leurs propres dossiers (rootId null : revenir à celui de l'auteur).
     */
    app.put(`${base}/locations/:location`, async (req) => {
      const user = requireUser(req);
      const body = z.object({ rootId: z.string().max(80).nullable(), folder: z.string().max(500).default('') }).parse(req.body ?? {});
      const ctx = appContext(req, user, kind, versionQuery(req));
      const { wf, location } = req.params as { wf: string; location: string };
      const { w, plan } = appWorkflow(ctx, wf);
      if (w.owner_id === user.id) bindLocation(w.id, plan, user, location, body.rootId, body.folder);
      else bindPersonalLocation(w.id, plan, user, location, body.rootId, body.folder);
      audit(user.id, 'workflow.app-binding', 'workflow', w.id, { location, root: body.rootId, personal: w.owner_id !== user.id });
      return describeAppWorkflow(ctx, wf, user);
    });
  }
}
