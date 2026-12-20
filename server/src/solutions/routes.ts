/** Routes des solutions (ADR-004, lot 3) : liste, dossier, fabrication des composants, paramètres, partage, dissolution. */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireUser } from '../http/common.ts';
import { buildComponent, dissolve, listSolutions, removeComponent, renameSolution, saveParams, shareSolution, snapshot, solutionView } from './solutions.ts';

export function solutionRoutes(app: FastifyInstance) {
  app.get('/api/solutions', async (req) => listSolutions(requireUser(req)));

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

  app.post('/api/solutions/:id/dissolve', async (req) => {
    const user = requireUser(req);
    const id = (req.params as { id: string }).id;
    dissolve(id, user);
    return solutionView(id, user);
  });
}
