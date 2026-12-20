/** Routes des solutions (ADR-004, lot 3) : liste, dossier, fabrication des composants, paramètres, partage, dissolution. */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireUser } from '../http/common.ts';
import { publishSolution, startAssembly } from './assembly.ts';
import { adoption, analysisEstimate, analyze, diagnosis, lastAnalysis, signalAlerts, upgrade, upgradeImpact } from './life.ts';
import { components, ownSolution } from './solutions.ts';
import { arbitrate, pilotAlerts, pilotOf, startPilot, stopPilot } from './pilot.ts';
import { buildComponent, dissolve, listSolutions, removeComponent, renameSolution, saveParams, shareSolution, snapshot, solutionView } from './solutions.ts';

export function solutionRoutes(app: FastifyInstance) {
  app.get('/api/solutions', async (req) => listSolutions(requireUser(req)));

  app.get('/api/solutions/alerts', async (req) => {
    const user = requireUser(req);
    return { alerts: [...pilotAlerts(user), ...signalAlerts(user)] };
  });

  /** Vie de la solution : diagnostic sans IA, adoption, dernière analyse, coût estimé d'une nouvelle analyse. */
  app.get('/api/solutions/:id/life', async (req) => {
    const user = requireUser(req);
    const s = ownSolution((req.params as { id: string }).id, user);
    const list = components(s.id);
    return { findings: diagnosis(s, list), adoption: adoption(s, list), analysis: lastAnalysis(s.id), estimate: await analysisEstimate(s.id, user) };
  });

  app.post('/api/solutions/:id/analysis', async (req) => analyze((req.params as { id: string }).id, requireUser(req)));

  app.get('/api/solutions/:id/components/:cid/upgrade', async (req) => {
    const { id, cid } = req.params as { id: string; cid: string };
    return upgradeImpact(id, Number(cid), requireUser(req));
  });

  app.post('/api/solutions/:id/components/:cid/upgrade', async (req) => {
    const user = requireUser(req);
    const { id, cid } = req.params as { id: string; cid: string };
    const r = await upgrade(id, Number(cid), user);
    return { upgraded: r.upgraded, impact: r.impact, solution: solutionView(id, user) };
  });

  app.get('/api/solutions/pilot-of', async (req) => {
    const q = z.object({ kind: z.enum(['app', 'workflow', 'agent']), id: z.string().max(80) }).parse(req.query);
    return { pilot: pilotOf(q.kind, q.id, requireUser(req)) };
  });

  app.post('/api/solutions/:id/pilot', async (req) => {
    const user = requireUser(req);
    const id = (req.params as { id: string }).id;
    const body = z.object({ budgetUsd: z.number().positive().max(10000).nullable().default(null) }).parse(req.body ?? {});
    startPilot(id, user, body.budgetUsd);
    return solutionView(id, user);
  });

  app.post('/api/solutions/:id/pilot/stop', async (req) => {
    const user = requireUser(req);
    const id = (req.params as { id: string }).id;
    stopPilot(id, user);
    return solutionView(id, user);
  });

  app.post('/api/solutions/:id/components/:cid/arbitrate', async (req) => {
    const user = requireUser(req);
    const { id, cid } = req.params as { id: string; cid: string };
    const body = z.object({ answer: z.string().max(2000) }).parse(req.body ?? {});
    arbitrate(id, Number(cid), user, body.answer);
    return solutionView(id, user);
  });

  app.get('/api/solutions/:id', async (req) => solutionView((req.params as { id: string }).id, requireUser(req)));

  app.put('/api/solutions/:id', async (req) => {
    const user = requireUser(req);
    const id = (req.params as { id: string }).id;
    const body = z.object({ name: z.string().max(80), description: z.string().max(600).default('') }).parse(req.body ?? {});
    renameSolution(id, user, body.name, body.description);
    return solutionView(id, user);
  });

  app.post('/api/solutions/:id/components/:cid/build', async (req) => {
    const user = requireUser(req);
    const { id, cid } = req.params as { id: string; cid: string };
    buildComponent(id, Number(cid), user);
    return solutionView(id, user);
  });

  app.delete('/api/solutions/:id/components/:cid', async (req) => {
    const user = requireUser(req);
    const { id, cid } = req.params as { id: string; cid: string };
    removeComponent(id, Number(cid), user);
    return solutionView(id, user);
  });

  app.put('/api/solutions/:id/params', async (req) => {
    const user = requireUser(req);
    const id = (req.params as { id: string }).id;
    saveParams(id, user, (req.body as { params?: unknown } | null)?.params ?? []);
    return solutionView(id, user);
  });

  app.put('/api/solutions/:id/shares', async (req) => {
    const user = requireUser(req);
    const id = (req.params as { id: string }).id;
    const body = z.object({ users: z.array(z.string().max(80)).max(50) }).parse(req.body ?? {});
    shareSolution(id, user, body.users);
    return solutionView(id, user);
  });

  app.post('/api/solutions/:id/versions', async (req) => {
    const user = requireUser(req);
    const id = (req.params as { id: string }).id;
    const body = z.object({ comment: z.string().trim().min(1).max(300) }).parse(req.body ?? {});
    snapshot(id, user, body.comment);
    return solutionView(id, user);
  });

  app.post('/api/solutions/:id/tests', async (req) => {
    const user = requireUser(req);
    const id = (req.params as { id: string }).id;
    startAssembly(id, user);
    return solutionView(id, user);
  });

  app.post('/api/solutions/:id/publish', async (req) => {
    const user = requireUser(req);
    const id = (req.params as { id: string }).id;
    const body = z.object({ comment: z.string().trim().max(300).default('') }).parse(req.body ?? {});
    publishSolution(id, user, body.comment);
    return solutionView(id, user);
  });

  app.post('/api/solutions/:id/dissolve', async (req) => {
    const user = requireUser(req);
    const id = (req.params as { id: string }).id;
    dissolve(id, user);
    return solutionView(id, user);
  });
}
