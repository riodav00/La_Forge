/**
 * Appel d'un outil MCP par la Forge, au nom d'un utilisateur (agents du Studio). Dans l'ordre :
 * 1. serveur actif et disponible, outil revu et ouvert par l'administration ;
 * 2. modification (« write ») : seulement après la confirmation de l'utilisateur ;
 * 3. paramètres vérifiés contre le schéma revu ; quota du jour par utilisateur ;
 * 4. jeton : celui de l'utilisateur (OAuth, renouvelé par la Forge) ou celui du serveur ;
 * 5. la définition annoncée par le serveur est relue dans la même session et comparée à l'instantané de la revue :
 *    si elle a changé (« rug pull »), l'appel est refusé et l'outil reste fermé jusqu'à une nouvelle revue ;
 * 6. résultat ramené à du texte et des données (jamais d'instruction), borné ; trace (qui, quel outil, durée) sans contenu.
 */
import { readSecret } from '../core/secrets.ts';
import { ConnectorError } from '../connectors/errors.ts';
import { userToken } from '../connectors/oauth.ts';
import { audit } from '../core/audit.ts';
import { callTool, listTools, McpAuthError, type McpCallResult, type McpTarget } from './client.ts';
import { checkArgs, toolHash } from './sanitize.ts';
import { markDrift, mcpAsConnector, mcpAvailability, mcpCallsToday, mcpServer, traceMcp, type McpServer } from './store.ts';

/** Référence d'un outil MCP dans une fiche d'agent : « serveur/outil ». */
export const MCP_TOOL_REF = /^([a-z][a-z0-9-]{1,31})\/([A-Za-z0-9_.-]{1,64})$/;

export interface McpCallContext {
  userId: number;
  agentId?: string | null;
  conversationId?: string | null;
  /** L'utilisateur a confirmé cet appel (outil classé « modification »). */
  confirmed?: boolean;
  signal?: AbortSignal;
}

async function target(s: McpServer, userId: number | null): Promise<McpTarget> {
  let authorization: string | null = null;
  if (s.auth.type === 'bearer') authorization = `Bearer ${readSecret(s.auth.secret)}`;
  else if (s.auth.type === 'oauth') {
    if (userId === null) throw new ConnectorError(`Le serveur MCP « ${s.name} » demande la connexion de l'utilisateur.`, 401, 'consent_required');
    authorization = `Bearer ${await userToken(mcpAsConnector(s)!, userId)}`;
  }
  return { name: s.name, url: s.url, authorization, timeoutMs: s.timeoutS * 1000 };
}

/** Relevé des outils par l'administrateur (revue) : avec son propre compte si le serveur demande une connexion. */
export async function fetchServerTools(s: McpServer, adminId: number) {
  try {
    return await listTools(await target(s, adminId));
  } catch (e) {
    if (e instanceof McpAuthError || (e instanceof ConnectorError && e.code === 'consent_required'))
      throw new ConnectorError(
        s.auth.type === 'oauth'
          ? `Le serveur « ${s.name} » demande une connexion : connectez-vous avec votre compte (« Me connecter »), puis relevez à nouveau.`
          : `Le serveur « ${s.name} » refuse l'accès (401) : vérifiez son authentification.`,
        401,
        'consent_required',
      );
    throw e;
  }
}

const MAX_TEXT = 20_000;

/** Résultat ramené à des données : textes et données structurées seulement (images et liens ignorés). */
export function resultAsData(r: McpCallResult): { texte?: string; donnees?: unknown; erreur?: boolean } {
  const texts = (r.content ?? [])
    .flatMap((c) => (c.type === 'text' && typeof c.text === 'string' ? [c.text] : c.type === 'resource' && typeof c.resource?.text === 'string' ? [c.resource.text] : []))
    .join('\n\n');
  const out: { texte?: string; donnees?: unknown; erreur?: boolean } = {};
  if (texts) out.texte = texts.length > MAX_TEXT ? `${texts.slice(0, MAX_TEXT)}\n… (tronqué)` : texts;
  if (r.structuredContent !== undefined) out.donnees = r.structuredContent;
  if (r.isError) out.erreur = true;
  return out;
}

export async function callMcpTool(ref: string, args: unknown, ctx: McpCallContext): Promise<unknown> {
  const m = MCP_TOOL_REF.exec(ref);
  if (!m) throw new ConnectorError(`Outil MCP « ${ref} » inconnu.`, 404, 'unknown');
  const s = mcpServer(m[1]);
  if (!s) throw new ConnectorError(`Serveur MCP « ${m[1]} » inconnu.`, 404, 'unknown');
  const a = mcpAvailability(s);
  if (!a.available) throw new ConnectorError(a.reason ?? 'Serveur MCP indisponible.', 503, 'unavailable');
  const tool = s.tools.find((t) => t.name === m[2]);
  if (!tool || !tool.enabled) throw new ConnectorError(`L'outil « ${m[2]} » du serveur « ${s.name} » n'est pas ouvert par l'administration.`, 403, 'undeclared');
  if (tool.drift)
    throw new ConnectorError(`L'outil « ${tool.label} » de « ${s.name} » a changé depuis sa revue par l'administration : il reste fermé jusqu'à une nouvelle revue.`, 409, 'mcp_changed');
  if (tool.effect === 'write' && !ctx.confirmed)
    throw new ConnectorError(`« ${tool.label} » modifie des données du service « ${s.name} » : cette modification doit être confirmée par l'utilisateur.`, 403, 'write_not_confirmed');
  const values = checkArgs(tool.schema, args, tool.label);
  if (mcpCallsToday(ctx.userId, s.id) >= s.perUserPerDay)
    throw new ConnectorError(`Quota du jour atteint pour « ${s.name} » (${s.perUserPerDay} appels par utilisateur).`, 429, 'quota_day');

  const started = Date.now();
  const trace = (ok: boolean, error?: string) =>
    traceMcp({ userId: ctx.userId, server: s.id, tool: tool.name, agentId: ctx.agentId, conversationId: ctx.conversationId, ok, ms: Date.now() - started, error });
  try {
    let t = await target(s, ctx.userId);
    const run = () =>
      callTool(
        t,
        tool.name,
        values,
        (announced) => {
          const now = announced.find((x) => x.name === tool.name);
          const hash = now ? toolHash(now) : null;
          if (hash !== tool.hash) {
            markDrift(s.id, tool.name, hash);
            audit(ctx.userId, 'mcp.tool.changed', 'mcp', s.id, { tool: tool.name, reviewed: tool.hash, announced: hash });
            throw new ConnectorError(
              now
                ? `L'outil « ${tool.label} » de « ${s.name} » a changé depuis sa revue par l'administration : appel refusé, l'outil est fermé jusqu'à une nouvelle revue.`
                : `L'outil « ${tool.label} » n'est plus proposé par « ${s.name} » : appel refusé.`,
              409,
              'mcp_changed',
            );
          }
        },
        ctx.signal,
      );
    let r: McpCallResult;
    try {
      r = await run();
    } catch (e) {
      // Jeton refusé : un seul nouvel essai avec un jeton renouvelé (connexion de l'utilisateur).
      if (!(e instanceof McpAuthError) || s.auth.type !== 'oauth') throw e;
      t = { ...t, authorization: `Bearer ${await userToken(mcpAsConnector(s)!, ctx.userId, true)}` };
      try {
        r = await run();
      } catch (e2) {
        if (e2 instanceof McpAuthError) throw new ConnectorError(`Connexion au service « ${s.name} » nécessaire (le service a refusé votre autorisation) : utilisez « Se connecter ».`, 401, 'consent_required');
        throw e2;
      }
    }
    trace(!r.isError, r.isError ? 'isError' : undefined);
    return resultAsData(r);
  } catch (e) {
    const err = e instanceof ConnectorError ? e : new ConnectorError((e as Error).message, 500, 'internal');
    if (e instanceof McpAuthError && s.auth.type === 'oauth') err.message = `Connexion au service « ${s.name} » nécessaire : utilisez « Se connecter ».`;
    trace(false, `${err.code}: ${err.message}`);
    throw err;
  }
}
