/**
 * Serveurs MCP, console d'administration (ADR-003, lot 7) :
 * - GET    /api/admin/mcp                      liste (état, outils ouverts, appels des 30 derniers jours)
 * - POST   /api/admin/mcp                      enregistrer un serveur (coupé tant qu'il n'est pas revu et ouvert)
 * - GET    /api/admin/mcp/:id                  fiche, outils revus, dernier relevé, connexion de l'administrateur
 * - PUT    /api/admin/mcp/:id                  modifier (une autre adresse efface la revue)
 * - DELETE /api/admin/mcp/:id
 * - POST   /api/admin/mcp/:id/refresh          relever les outils annoncés (avec le compte de l'administrateur si OAuth)
 * - PUT    /api/admin/mcp/:id/review           décisions outil par outil : ouvert ou non, lecture ou modification
 * - PUT    /api/admin/mcp/:id/status           ouvrir ou couper le serveur
 * - POST   /api/admin/mcp/:id/discover         OAuth : découvrir le serveur d'autorisation et y enregistrer la Forge
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit } from '../core/audit.ts';
import { oauthRedirectUri } from '../core/connectors.ts';
import { connectionStatuses } from '../connectors/oauth.ts';
import { ConnectorError } from '../connectors/errors.ts';
import { fetchServerTools } from '../mcp/gateway.ts';
import { discoverAndRegister } from '../mcp/discovery.ts';
import {
  deleteMcpServer,
  mcpAsConnector,
  mcpAvailability,
  mcpServer,
  mcpServers,
  mcpStats,
  McpServerInputSchema,
  observeTools,
  reviewTools,
  saveMcpServer,
  setMcpStatus,
  type McpServer,
} from '../mcp/store.ts';
import { UserError } from '../pipeline/orchestrator.ts';
import { requireAdmin } from './common.ts';

function found(id: string): McpServer {
  const s = mcpServer(id);
  if (!s) throw new UserError('Serveur MCP introuvable', 404);
  return s;
}

function parseInput(body: unknown) {
  const r = McpServerInputSchema.safeParse(body);
  if (!r.success) throw new UserError(r.error.issues.map((i) => `${i.path.join('.') || 'serveur'} : ${i.message}`).join(' ; '), 400);
  return r.data;
}

/** Découverte OAuth (RFC 9728, 8414) et enregistrement de la Forge (RFC 7591), enregistrés dans la fiche. */
async function discover(s: McpServer, adminId: number): Promise<McpServer> {
  if (s.auth.type !== 'oauth') throw new UserError("Ce serveur n'utilise pas OAuth.", 400);
  let auth;
  try {
    auth = await discoverAndRegister(s, adminId, s.auth.scopes);
  } catch (e) {
    if (e instanceof ConnectorError) throw new UserError(e.message, e.status, e.code);
    throw e;
  }
  saveMcpServer({ ...pickInput(s), auth: { ...auth, ...(s.auth.revokeUrl ? { revokeUrl: s.auth.revokeUrl } : {}) } }, adminId, { create: false });
  audit(adminId, 'mcp.oauth.register', 'mcp', s.id, { authorizationServer: new URL(auth.tokenUrl).origin, clientId: auth.clientId, publicClient: !auth.clientSecret });
  return found(s.id);
}

const pickInput = (s: McpServer) => ({ id: s.id, name: s.name, description: s.description, provider: s.provider, url: s.url, auth: s.auth, perUserPerDay: s.perUserPerDay, timeoutS: s.timeoutS });

function view(s: McpServer, adminId: number) {
  const c = mcpAsConnector(s);
  const own = c ? connectionStatuses(adminId, [c])[0] : null;
  return {
    ...s,
    ...mcpAvailability(s),
    ...mcpStats(s.id),
    redirectUri: s.auth.type === 'oauth' ? oauthRedirectUri() : null,
    connection: own ? { connected: own.connected, since: own.since } : null,
  };
}

export function mcpRoutes(app: FastifyInstance) {
  app.get('/api/admin/mcp', async (req) => {
    requireAdmin(req);
    return mcpServers().map((s) => ({
      id: s.id,
      name: s.name,
      provider: s.provider,
      url: s.url,
      auth: s.auth.type,
      status: s.status,
      tools: s.tools.filter((t) => t.enabled).length,
      changed: s.tools.filter((t) => t.drift).length,
      ...mcpAvailability(s),
      ...mcpStats(s.id),
    }));
  });

  app.post('/api/admin/mcp', async (req) => {
    const admin = requireAdmin(req);
    const input = parseInput(req.body);
    try {
      saveMcpServer(input, admin.id, { create: true });
    } catch (e) {
      throw new UserError((e as Error).message, 409);
    }
    audit(admin.id, 'mcp.create', 'mcp', input.id, { url: input.url, auth: input.auth.type });
    // OAuth sans identifiant de client : la Forge découvre le service d'autorisation et s'y enregistre elle-même.
    if (input.auth.type === 'oauth' && !input.auth.clientId) {
      try {
        await discover(found(input.id), admin.id);
      } catch (e) {
        return { id: input.id, discoveryError: (e as Error).message };
      }
    }
    return { id: input.id };
  });

  app.get('/api/admin/mcp/:id', async (req) => {
    const admin = requireAdmin(req);
    return view(found((req.params as { id: string }).id), admin.id);
  });

  app.put('/api/admin/mcp/:id', async (req) => {
    const admin = requireAdmin(req);
    const id = (req.params as { id: string }).id;
    const before = found(id);
    const input = parseInput({ ...(req.body as object), id });
    saveMcpServer(input, admin.id, { create: false });
    audit(admin.id, 'mcp.update', 'mcp', id, { url: input.url, auth: input.auth.type, reviewReset: before.url !== input.url });
    return view(found(id), admin.id);
  });

  app.delete('/api/admin/mcp/:id', async (req) => {
    const admin = requireAdmin(req);
    const id = (req.params as { id: string }).id;
    found(id);
    deleteMcpServer(id);
    audit(admin.id, 'mcp.delete', 'mcp', id);
    return { ok: true };
  });

  /** Relevé des outils : la Forge interroge le serveur ; rien n'est ouvert tant que l'administration n'a pas revu. */
  app.post('/api/admin/mcp/:id/refresh', async (req) => {
    const admin = requireAdmin(req);
    const s = found((req.params as { id: string }).id);
    let tools;
    try {
      tools = await fetchServerTools(s, admin.id);
    } catch (e) {
      if (e instanceof ConnectorError) throw new UserError(e.message, e.status, e.code);
      throw e;
    }
    const observed = observeTools(s.id, tools);
    // Outils revus dont la définition a changé, ou qui ont disparu : signalés (ils restent fermés aux agents).
    const reviewed = new Map(s.tools.map((t) => [t.name, t.hash]));
    const changed = observed.filter((t) => reviewed.has(t.name) && reviewed.get(t.name) !== t.hash).map((t) => t.name);
    const gone = s.tools.filter((t) => !observed.some((o) => o.name === t.name)).map((t) => t.name);
    audit(admin.id, 'mcp.refresh', 'mcp', s.id, { tools: observed.length, changed, gone });
    return { ...view(found(s.id), admin.id), changed, gone };
  });

  app.put('/api/admin/mcp/:id/review', async (req) => {
    const admin = requireAdmin(req);
    const s = found((req.params as { id: string }).id);
    const body = z
      .object({ tools: z.array(z.object({ name: z.string().max(64), enabled: z.boolean(), effect: z.enum(['read', 'write']) }).strict()).max(100) })
      .strict()
      .parse(req.body);
    try {
      reviewTools(s.id, body.tools);
    } catch (e) {
      throw new UserError((e as Error).message, 409);
    }
    audit(admin.id, 'mcp.review', 'mcp', s.id, { enabled: body.tools.filter((t) => t.enabled).map((t) => `${t.name}:${t.effect}`) });
    return view(found(s.id), admin.id);
  });

  app.post('/api/admin/mcp/:id/discover', async (req) => {
    const admin = requireAdmin(req);
    return view(await discover(found((req.params as { id: string }).id), admin.id), admin.id);
  });

  app.put('/api/admin/mcp/:id/status', async (req) => {
    const admin = requireAdmin(req);
    const s = found((req.params as { id: string }).id);
    const { status } = z.object({ status: z.enum(['active', 'disabled']) }).parse(req.body);
    if (status === 'active' && !s.tools.some((t) => t.enabled)) throw new UserError("Ouvrez d'abord au moins un outil (revue des outils).", 409);
    setMcpStatus(s.id, status);
    audit(admin.id, status === 'active' ? 'mcp.enable' : 'mcp.disable', 'mcp', s.id);
    return view(found(s.id), admin.id);
  });
}
