/**
 * Connexion des utilisateurs aux services OAuth 2.0 (Authorization Code) et outils de la console pour ces connecteurs.
 *
 * - GET  /api/connectors/connections?ids=a,b     état des connexions de l'utilisateur (sans jeton)
 * - GET  /api/oauth/:connector/start             ouvert dans une fenêtre de la Forge : redirige vers le fournisseur
 * - GET  /api/oauth/callback                     retour du fournisseur : page qui prévient l'interface puis se ferme
 * - POST /api/connectors/:id/oauth/disconnect    déconnexion de l'utilisateur (révocation si prévue)
 * - Console : nombre de connectés, déconnexion de tous, essai d'obtention d'un jeton (Client Credentials).
 * - Console, sur la définition affichée (enregistrée ou non, dès la création) : chaîne d'authentification
 *   POST /api/admin/connectors/auth/{check,token,connect,disconnect}  { connector }
 * - Console, secrets des connecteurs saisis dans la Forge (chiffrés en base, jamais relus par le navigateur) :
 *   GET /api/admin/connectors/secrets?names=  ·  PUT|DELETE /api/admin/connectors/secrets/:name
 */
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { audit } from '../core/audit.ts';
import { getAppConfig } from '../core/config.ts';
import {
  authSecrets,
  connectorAvailability,
  connectorRecord,
  currentConnectors,
  needsUserAuthorization,
  oauthRedirectUri,
  type Connector,
} from '../core/connectors.ts';
import { deleteStoredSecret, secretSource, secretStatus, setStoredSecret, storedSecretInfo } from '../core/secrets.ts';
import {
  AuthorizationFlowError,
  completeAuthorization,
  connectedUsers,
  connectionStatuses,
  disconnect,
  disconnectAll,
  forgetApplicationTokens,
  oauthTarget,
  startAuthorization,
  testApplicationToken,
} from '../connectors/oauth.ts';
import { MCP_CONNECTOR, mcpOAuthConnectors, mcpServer } from '../mcp/store.ts';
import { ConnectorError } from '../connectors/errors.ts';
import { UserError } from '../pipeline/orchestrator.ts';
import { requireAdmin, requireUser } from './common.ts';
import { parseDefinition } from './connectorRoutes.ts';

const FLOW_COOKIE = 'forge_oauth';
const ID = /^[a-z][a-z0-9-]{1,31}$/;

/** Témoin qui lie le parcours d'autorisation au navigateur qui l'a demandé. */
function setFlowCookie(reply: FastifyReply, nonce: string) {
  reply.setCookie(FLOW_COOKIE, nonce, {
    path: '/api/oauth',
    httpOnly: true,
    sameSite: 'lax', // le retour du fournisseur est une navigation venue d'un autre site
    secure: oauthRedirectUri().startsWith('https:'),
    maxAge: 600,
  });
}

const SECRET_NAME = /^CONNECTOR_[A-Z0-9_]{1,60}$/;

/** État d'un secret pour la console : présent ou non, d'où il vient, quand il a été saisi. Jamais sa valeur. */
function secretState(name: string) {
  const s = secretStatus(name);
  const stored = storedSecretInfo(name);
  return { name, configured: s.ok, reason: s.ok ? null : s.reason, source: secretSource(name), updatedAt: stored?.updatedAt ?? null, updatedBy: stored?.updatedBy ?? null };
}

const SECRET_ROLE: Record<string, string> = { secret: 'clé', clientId: 'identifiant du client', clientSecret: 'secret du client' };

/** Chaîne d'authentification d'une définition, vue par l'administrateur qui l'essaie : rien de secret n'en sort. */
function authCheck(c: Connector, userId: number) {
  const a = c.auth as Record<string, unknown>;
  const names = new Set(authSecrets(c.auth));
  const secrets = Object.entries(SECRET_ROLE)
    .filter(([k]) => typeof a[k] === 'string' && names.has(a[k] as string))
    .map(([k, role]) => ({ ...secretState(a[k] as string), role }));
  const own = c.auth.type === 'oauth2-authorization-code' ? connectionStatuses(userId, [c])[0] : null;
  return {
    type: c.auth.type,
    secrets,
    ...connectorAvailability(c, { test: true }),
    redirectUri: c.auth.type === 'oauth2-authorization-code' ? oauthRedirectUri() : null,
    connection: own ? { connected: own.connected, since: own.since, scopes: own.scopes } : null,
  };
}

const draftBody = (body: unknown) => parseDefinition(z.object({ connector: z.unknown() }).parse(body).connector);

function toUserError(e: unknown): never {
  if (e instanceof ConnectorError) throw new UserError(e.message, e.status, e.code);
  throw e;
}

/** Origines de l'interface de la Forge, seules destinataires du message de la fenêtre de retour. */
function interfaceOrigins(): string[] {
  const cfg = getAppConfig();
  const origins = new Set<string>(cfg.appOrigins);
  origins.add(new URL(oauthRedirectUri()).origin);
  return [...origins];
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

/** Page de fin de connexion : message lisible, puis avis à la fenêtre de la Forge qui l'a ouverte, et fermeture. */
function callbackPage(reply: FastifyReply, result: { ok: boolean; connector: string | null; message: string }) {
  const payload = JSON.stringify({ type: 'forge-oauth', ok: result.ok, connector: result.connector, message: result.message }).replace(/</g, '\\u003c');
  const script = `(function(){var m=${payload};var o=${JSON.stringify(interfaceOrigins())};try{if(window.opener){for(var i=0;i<o.length;i++){try{window.opener.postMessage(m,o[i]);}catch(e){}}}}catch(e){}${result.ok ? 'setTimeout(function(){window.close();},1200);' : ''}})();`;
  const hash = createHash('sha256').update(script).digest('base64');
  const html = `<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>La Forge — connexion au service</title>
<style>body{font-family:system-ui,sans-serif;margin:40px auto;max-width:520px;color:#1f2937}h1{font-size:18px}.ok{color:#047857}.ko{color:#b91c1c}</style></head>
<body><h1 class="${result.ok ? 'ok' : 'ko'}">${result.ok ? 'Connexion établie' : 'Connexion non établie'}</h1><p>${escapeHtml(result.message)}</p>
<p>Vous pouvez fermer cette fenêtre.</p><script>${script}</script></body></html>`;
  return reply
    .header('content-type', 'text/html; charset=utf-8')
    .header('cache-control', 'no-store')
    .header('content-security-policy', `default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${hash}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`)
    .send(html);
}

export function oauthRoutes(app: FastifyInstance) {
  /** État des connexions de l'utilisateur ; sans ids : tous les connecteurs actifs qui demandent une connexion personnelle. */
  app.get('/api/connectors/connections', async (req) => {
    const user = requireUser(req);
    const q = z.object({ ids: z.string().max(1000).default('') }).parse(req.query);
    const ids = q.ids.split(',').filter((x) => ID.test(x) || MCP_CONNECTOR.test(x));
    // Serveurs MCP à connexion personnelle compris (« mcp:<id> ») : même parcours, mêmes Préférences.
    const all = [...currentConnectors().content.connectors.filter((c) => needsUserAuthorization(c.auth)), ...mcpOAuthConnectors()];
    return connectionStatuses(user.id, ids.length ? all.filter((c) => ids.includes(c.id)) : all);
  });

  /** Début de la connexion, dans une fenêtre de la Forge (jamais dans l'outil, qui ne peut pas ouvrir de fenêtre). */
  app.get('/api/oauth/:connector/start', async (req, reply) => {
    const user = requireUser(req);
    const id = (req.params as { connector: string }).connector;
    const test = (req.query as { test?: string }).test === '1' && user.role === 'admin';
    const mcp = MCP_CONNECTOR.exec(id);
    const rec = ID.test(id) ? connectorRecord(id) : null;
    const target = mcp ? oauthTarget(id) : rec && (!rec.archived || test) ? rec.connector : null;
    if (!target) throw new UserError('Connecteur introuvable', 404);
    // Serveur MCP coupé : l'administrateur peut s'y connecter pour relever ses outils avant de l'ouvrir.
    const testMcp = Boolean(mcp && user.role === 'admin' && mcpServer(mcp[1])?.status !== 'active');
    let started: { url: string; nonce: string };
    try {
      started = startAuthorization(target, user.id, { test: test || testMcp });
    } catch (e) {
      return callbackPage(reply, { ok: false, connector: id, message: (e as Error).message });
    }
    setFlowCookie(reply, started.nonce);
    audit(user.id, 'connector.oauth.start', 'connector', id);
    return reply.header('cache-control', 'no-store').redirect(started.url, 302);
  });

  /** Retour du fournisseur (§4.1.2). Le témoin de session (SameSite=Strict) n'y est pas : l'état identifie l'utilisateur. */
  app.get('/api/oauth/callback', async (req, reply) => {
    const q = z
      .object({ state: z.string().max(200).optional(), code: z.string().max(4000).optional(), error: z.string().max(200).optional(), error_description: z.string().max(1000).optional() })
      .parse(req.query);
    const nonce = req.cookies?.[FLOW_COOKIE];
    reply.clearCookie(FLOW_COOKIE, { path: '/api/oauth' });
    try {
      const r = await completeAuthorization(q, nonce);
      audit(r.userId, 'connector.oauth.connect', 'connector', r.connectorId);
      return callbackPage(reply, { ok: true, connector: r.connectorId, message: `La Forge peut maintenant interroger « ${r.connectorName} » avec votre compte, pour tous vos outils.` });
    } catch (e) {
      const message = e instanceof AuthorizationFlowError || e instanceof ConnectorError ? e.message : "Une erreur inattendue s'est produite pendant la connexion.";
      if (!(e instanceof AuthorizationFlowError)) console.error('[oauth callback]', e);
      return callbackPage(reply, { ok: false, connector: e instanceof AuthorizationFlowError ? e.connectorId : null, message });
    }
  });

  app.post('/api/connectors/:id/oauth/disconnect', async (req) => {
    const user = requireUser(req);
    const id = (req.params as { id: string }).id;
    const target = ID.test(id) || MCP_CONNECTOR.test(id) ? oauthTarget(id) : null;
    if (!target) throw new UserError('Connecteur introuvable', 404);
    const r = await disconnect(target, user.id).catch(toUserError);
    audit(user.id, 'connector.oauth.disconnect', 'connector', id, { revoked: r.revoked });
    return r;
  });

  // ---------------------------------------------------------------- Console : chaîne d'authentification de la définition affichée

  /** Secrets présents, adresse de retour, connexion de l'administrateur : de quoi essayer avant même d'enregistrer. */
  app.post('/api/admin/connectors/auth/check', async (req) => authCheck(draftBody(req.body), requireAdmin(req).id));

  /** Client Credentials : obtenir un jeton (durée et étendues accordées, jamais le jeton). */
  app.post('/api/admin/connectors/auth/token', async (req) => {
    const admin = requireAdmin(req);
    const c = draftBody(req.body);
    const a = connectorAvailability(c, { test: true });
    if (!a.available) throw new UserError(a.reason ?? 'Connecteur indisponible.', 503, 'unavailable');
    const r = await testApplicationToken(c).catch(toUserError);
    audit(admin.id, 'connector.oauth.test-token', 'connector', c.id, { draft: true });
    return r;
  });

  /**
   * Authorization Code : l'administrateur se connecte avec son compte sur la définition affichée. Répond l'adresse du
   * fournisseur, que l'interface charge dans la fenêtre qu'elle vient d'ouvrir ; le témoin du parcours est posé ici.
   */
  app.post('/api/admin/connectors/auth/connect', async (req, reply) => {
    const admin = requireAdmin(req);
    const c = draftBody(req.body);
    let started: { url: string; nonce: string };
    try {
      started = startAuthorization(c, admin.id, { test: true, draft: true });
    } catch (e) {
      toUserError(e);
    }
    setFlowCookie(reply, started.nonce);
    audit(admin.id, 'connector.oauth.start', 'connector', c.id, { draft: true });
    return reply.header('cache-control', 'no-store').send({ url: started.url });
  });

  app.post('/api/admin/connectors/auth/disconnect', async (req) => {
    const admin = requireAdmin(req);
    const c = draftBody(req.body);
    const r = await disconnect(c, admin.id).catch(toUserError);
    audit(admin.id, 'connector.oauth.disconnect', 'connector', c.id, { revoked: r.revoked, draft: true });
    return r;
  });

  // ---------------------------------------------------------------- Console : secrets saisis dans la Forge

  app.get('/api/admin/connectors/secrets', async (req) => {
    requireAdmin(req);
    const q = z.object({ names: z.string().max(2000).default('') }).parse(req.query);
    return q.names.split(',').filter((n) => SECRET_NAME.test(n)).slice(0, 20).map(secretState);
  });

  /** Saisie (ou remplacement) d'un secret : chiffré en base ; la réponse ne rend que son état. */
  app.put('/api/admin/connectors/secrets/:name', async (req) => {
    const admin = requireAdmin(req);
    const name = (req.params as { name: string }).name;
    if (!SECRET_NAME.test(name)) throw new UserError('Nom de secret refusé (CONNECTOR_… attendu).');
    const body = z.object({ value: z.string().min(1).max(8192) }).parse(req.body);
    if (!body.value.trim()) throw new UserError('Valeur vide.');
    setStoredSecret(name, body.value, admin.id);
    forgetApplicationTokens(); // un jeton obtenu avec l'ancienne valeur ne doit plus servir
    audit(admin.id, 'connector.secret.set', 'secret', name);
    return secretState(name);
  });

  app.delete('/api/admin/connectors/secrets/:name', async (req) => {
    const admin = requireAdmin(req);
    const name = (req.params as { name: string }).name;
    if (!SECRET_NAME.test(name)) throw new UserError('Nom de secret refusé (CONNECTOR_… attendu).');
    const removed = deleteStoredSecret(name);
    forgetApplicationTokens();
    if (removed) audit(admin.id, 'connector.secret.delete', 'secret', name);
    return secretState(name);
  });

  // ---------------------------------------------------------------- Console

  app.get('/api/admin/connectors/:id/oauth', async (req) => {
    requireAdmin(req);
    const id = (req.params as { id: string }).id;
    const rec = connectorRecord(id);
    if (!rec) throw new UserError('Connecteur introuvable', 404);
    return { redirectUri: oauthRedirectUri(), connectedUsers: connectedUsers(id) };
  });

  app.post('/api/admin/connectors/:id/oauth/disconnect-all', async (req) => {
    const admin = requireAdmin(req);
    const id = (req.params as { id: string }).id;
    if (!connectorRecord(id)) throw new UserError('Connecteur introuvable', 404);
    const n = disconnectAll(id);
    forgetApplicationTokens(id);
    audit(admin.id, 'connector.oauth.disconnect-all', 'connector', id, { users: n });
    return { disconnected: n };
  });

  /** Essai d'obtention d'un jeton d'application : durée et étendues accordées, jamais le jeton. */
  app.post('/api/admin/connectors/:id/oauth/test-token', async (req) => {
    const admin = requireAdmin(req);
    const id = (req.params as { id: string }).id;
    const rec = connectorRecord(id);
    if (!rec) throw new UserError('Connecteur introuvable', 404);
    const r = await testApplicationToken(rec.connector).catch(toUserError);
    audit(admin.id, 'connector.oauth.test-token', 'connector', id);
    return r;
  });
}
