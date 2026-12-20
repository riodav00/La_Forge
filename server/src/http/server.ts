import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance } from 'fastify';
import { verifyToken } from '../core/auth.ts';
import { getAppConfig } from '../core/config.ts';
import { one, json } from '../core/db.ts';
import { ROOT } from '../core/paths.ts';
import { currentPolicy } from '../core/policy.ts';
import { getModule } from '../modules/registry.ts';
import { getAttempt } from '../pipeline/orchestrator.ts';
import type { CheckReport } from '../checks/types.ts';
import { adminRoutes } from './adminRoutes.ts';
import { attachUser, sendError } from './common.ts';
import { contextRoutes } from './contextRoutes.ts';
import { storeRoutes } from './storeRoutes.ts';
import { toolErrorRoutes } from './toolErrorRoutes.ts';
import { capabilityAdminRoutes } from './capabilityAdminRoutes.ts';
import { connectorRoutes } from './connectorRoutes.ts';
import { oauthRoutes } from './oauthRoutes.ts';
import { mcpRoutes } from './mcpRoutes.ts';
import { userRoutes } from './userRoutes.ts';
import { workflowRoutes } from './workflowRoutes.ts';
import { studioRoutes } from '../studio/routes.ts';
import { appWorkflowRoutes } from './appWorkflowRoutes.ts';
import { solutionRoutes } from '../solutions/routes.ts';
import { scheduleRoutes } from './scheduleRoutes.ts';

/** Application principale : API + interface (web/dist si construite). */
export async function buildApp(): Promise<FastifyInstance> {
  const cfg = getAppConfig();
  const app = Fastify({ logger: false, bodyLimit: 2 * 1024 * 1024 });
  await app.register(cookie);
  await app.register(multipart, { limits: { fileSize: cfg.uploads.maxFileMb * 1024 * 1024, files: cfg.uploads.maxFiles + 1 } });
  app.decorateRequest('user', null);
  app.addHook('onRequest', attachUser);
  // Version de l'interface servie (empreinte de web/dist/index.html, qui référence les fichiers JS/CSS du build) :
  // un onglet ouvert avant une mise à jour le détecte et propose de recharger la page.
  const index = resolve(ROOT, 'web', 'dist', 'index.html');
  const build = existsSync(index) ? createHash('sha256').update(readFileSync(index)).digest('hex').slice(0, 12) : null;
  app.addHook('onSend', async (req, reply) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('referrer-policy', 'same-origin');
    if (build && req.url.startsWith('/api/')) reply.header('x-forge-build', build);
  });
  app.setErrorHandler((e, _req, reply) => sendError(reply, e));

  userRoutes(app);
  contextRoutes(app);
  storeRoutes(app);
  toolErrorRoutes(app);
  adminRoutes(app);
  capabilityAdminRoutes(app);
  connectorRoutes(app);
  oauthRoutes(app);
  mcpRoutes(app);
  workflowRoutes(app);
  scheduleRoutes(app);
  // Studio (ADR-003) : routes toujours déclarées, inactives tant que l'administration ne l'ouvre pas.
  studioRoutes(app);
  appWorkflowRoutes(app);
  solutionRoutes(app);

  const dist = resolve(ROOT, 'web', 'dist');
  if (existsSync(dist)) {
    await app.register(fastifyStatic, { root: dist });
    app.setNotFoundHandler((req, reply) => {
      if (req.method === 'GET' && !req.url.startsWith('/api/')) return reply.sendFile('index.html');
      return reply.status(404).send({ error: 'Introuvable' });
    });
  }
  return app;
}

/**
 * Origine séparée qui sert les outils (hôte/port différents de l'interface) :
 * pas de cookie partagé, en-tête CSP strict (dont sandbox et frame-ancestors), accès par jeton signé et court.
 */
export async function buildToolsApp(): Promise<FastifyInstance> {
  // Les jetons signés dépassent la longueur de paramètre par défaut de Fastify (100).
  const app = Fastify({ logger: false, maxParamLength: 2000 });
  const frameAncestors = getAppConfig().appOrigins;
  const refuse = (reply: import('fastify').FastifyReply, code: number, msg: string) =>
    reply.status(code).header('content-type', 'text/plain; charset=utf-8').header('content-security-policy', "default-src 'none'").send(msg);

  app.get('/t/:token', async (req, reply) => {
    const payload = verifyToken<{ k: string; vid: number }>((req.params as { token: string }).token);
    if (!payload || payload.k !== 'tool') return refuse(reply, 403, 'Lien expiré ou invalide. Rouvrez l\'outil depuis le catalogue.');
    const row = one<{ content: string; sha256: string; file_name: string; mime_type: string; status: string; module_id: string }>(
      `SELECT v.content, v.sha256, v.file_name, v.mime_type, t.status, t.module_id
         FROM tool_versions v JOIN tools t ON t.id = v.tool_id WHERE v.id = ?`,
      [payload.vid],
    );
    if (!row) return refuse(reply, 404, 'Outil introuvable.');
    if (row.status === 'quarantined' || row.status === 'revoked') return refuse(reply, 423, 'Cet outil est actuellement indisponible (quarantaine ou retrait).');
    const headers = getModule(row.module_id).serveHeaders(
      { content: row.content, sha256: row.sha256, fileName: row.file_name, mimeType: row.mime_type },
      currentPolicy().content,
      frameAncestors,
    );
    return reply.headers(headers).send(row.content);
  });

  app.get('/p/:token', async (req, reply) => {
    const payload = verifyToken<{ k: string; aid: number }>((req.params as { token: string }).token);
    if (!payload || payload.k !== 'attempt') return refuse(reply, 403, 'Lien expiré ou invalide.');
    const a = getAttempt(payload.aid);
    const report = json.parse<CheckReport | null>(a?.report, null);
    if (!a?.artifact || !report || report.blockingFailures > 0) return refuse(reply, 404, 'Aperçu indisponible.');
    const s = one<{ module_id: string }>('SELECT module_id FROM gen_sessions WHERE id = ?', [a.session_id])!;
    const headers = getModule(s.module_id).serveHeaders(
      { content: a.artifact, sha256: a.sha256 ?? '', fileName: 'apercu.html', mimeType: 'text/html' },
      currentPolicy().content,
      frameAncestors,
    );
    return reply.headers(headers).send(a.artifact);
  });

  app.setNotFoundHandler((_req, reply) => refuse(reply, 404, 'Introuvable.'));
  return app;
}
