import type { FastifyReply, FastifyRequest } from 'fastify';
import { userFromToken, type User } from '../core/auth.ts';
import { UserError } from '../pipeline/orchestrator.ts';

export const COOKIE = 'forge_sid';

declare module 'fastify' {
  interface FastifyRequest {
    user: User | null;
  }
}

export function requireUser(req: FastifyRequest): User {
  if (!req.user) throw new UserError('Veuillez vous connecter.', 401);
  return req.user;
}

export function requireAdmin(req: FastifyRequest): User {
  const u = requireUser(req);
  if (u.role !== 'admin') throw new UserError('Accès réservé aux administrateurs.', 403);
  return u;
}

export async function attachUser(req: FastifyRequest): Promise<void> {
  req.user = userFromToken(req.cookies?.[COOKIE]);
}

/** Mode avancé : affichage du code et du détail des contrôles (demandé par l'en-tête x-forge-advanced). */
export function isAdvanced(req: FastifyRequest): boolean {
  return req.headers['x-forge-advanced'] === '1';
}

export function sendError(reply: FastifyReply, e: unknown) {
  if (e instanceof UserError) return reply.status(e.status).send({ error: e.message });
  const err = e as { statusCode?: number; message?: string; name?: string; issues?: unknown };
  if (err?.name === 'ZodError') return reply.status(400).send({ error: 'Données invalides', details: err.issues });
  if (err?.statusCode && err.statusCode < 500) return reply.status(err.statusCode).send({ error: err.message });
  console.error(e);
  return reply.status(500).send({ error: "Une erreur inattendue s'est produite." });
}
