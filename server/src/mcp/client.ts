/**
 * Client MCP (Model Context Protocol, transport « Streamable HTTP ») : c'est TOUJOURS la Forge qui parle au serveur,
 * jamais le fournisseur du modèle (les outils MCP lui sont présentés comme des fonctions ordinaires ; il ne fait que
 * demander un appel, que la Forge revalide).
 *
 * - HTTPS seulement, sans redirection, délai et taille de réponse bornés ;
 * - réponse JSON ou flux SSE (text/event-stream) : seule la réponse portant l'identifiant de la demande est retenue ;
 * - une session par appel (initialize → notifications/initialized → demande), refermée ensuite : rien ne reste ouvert ;
 * - jeton éventuel fourni par l'appelant (jeton de l'utilisateur obtenu par la Forge, ou secret du serveur).
 */
import { ConnectorError } from '../connectors/errors.ts';

export const MCP_PROTOCOL_VERSION = '2025-06-18';
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export const MCP_TIMEOUT_MS = 20_000;

export interface McpTarget {
  /** Nom lisible du serveur (messages). */
  name: string;
  url: string;
  /** En-tête Authorization, s'il y en a un. */
  authorization?: string | null;
  timeoutMs?: number;
}

/** Outil annoncé par un serveur (tools/list). */
export interface McpToolInfo {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean; title?: string };
}

/** Résultat d'un outil (tools/call). */
export interface McpCallResult {
  content?: { type: string; text?: string; resource?: { uri?: string; text?: string; mimeType?: string } }[];
  structuredContent?: unknown;
  isError?: boolean;
}

/** Refus d'authentification (401) : WWW-Authenticate gardé pour la découverte (RFC 9728). */
export class McpAuthError extends ConnectorError {
  constructor(
    message: string,
    readonly wwwAuthenticate: string | null,
  ) {
    super(message, 401, 'consent_required');
  }
}

let nextId = 1;

async function readLimited(res: Response, name: string): Promise<string> {
  if (Number(res.headers.get('content-length') ?? 0) > MAX_RESPONSE_BYTES) throw new ConnectorError(`Réponse du serveur MCP « ${name} » trop volumineuse.`, 502, 'size');
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new ConnectorError(`Réponse du serveur MCP « ${name} » trop volumineuse.`, 502, 'size');
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** Messages JSON-RPC d'une réponse : JSON (un objet ou un lot) ou flux SSE (événements « data: »). */
export function rpcMessages(contentType: string, text: string): unknown[] {
  if (contentType.includes('text/event-stream')) {
    const out: unknown[] = [];
    for (const event of text.replace(/\r\n?/g, '\n').split('\n\n')) {
      const data = event
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).replace(/^ /, ''))
        .join('\n');
      if (!data.trim()) continue;
      try {
        out.push(JSON.parse(data));
      } catch {
        /* événement illisible : ignoré */
      }
    }
    return out;
  }
  if (!text.trim()) return [];
  const parsed = JSON.parse(text) as unknown;
  return Array.isArray(parsed) ? parsed : [parsed];
}

function checkUrl(t: McpTarget): URL {
  const u = new URL(t.url);
  if (u.protocol !== 'https:') throw new ConnectorError(`Serveur MCP « ${t.name} » : adresse HTTPS obligatoire.`, 400, 'input');
  return u;
}

interface Session {
  id: string | null;
  protocol: string;
}

async function post(t: McpTarget, session: Session | null, body: Record<string, unknown>, signal?: AbortSignal): Promise<{ res: Response; messages: unknown[] }> {
  const headers: Record<string, string> = {
    Accept: 'application/json, text/event-stream',
    'Content-Type': 'application/json',
    'User-Agent': 'La-Forge/1.0',
    'MCP-Protocol-Version': session?.protocol ?? MCP_PROTOCOL_VERSION,
  };
  if (session?.id) headers['Mcp-Session-Id'] = session.id;
  if (t.authorization) headers.Authorization = t.authorization;
  const timeout = AbortSignal.timeout(t.timeoutMs ?? MCP_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(checkUrl(t), { method: 'POST', headers, body: JSON.stringify(body), redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  } catch (e) {
    const late = (e as Error).name === 'TimeoutError' || (e as Error).name === 'AbortError';
    throw new ConnectorError(late ? `Le serveur MCP « ${t.name} » n'a pas répondu à temps.` : `Serveur MCP « ${t.name} » injoignable.`, 504, late ? 'timeout' : 'network');
  }
  if (res.status === 401) {
    await res.body?.cancel().catch(() => undefined);
    throw new McpAuthError(`Le serveur MCP « ${t.name} » demande une connexion.`, res.headers.get('www-authenticate'));
  }
  if (res.status === 202) {
    await res.body?.cancel().catch(() => undefined);
    return { res, messages: [] };
  }
  const text = await readLimited(res, t.name);
  if (!res.ok) throw Object.assign(new ConnectorError(`Le serveur MCP « ${t.name} » a refusé la demande (erreur ${res.status}).`, res.status >= 500 ? 502 : 400, 'upstream'), { httpStatus: res.status });
  try {
    return { res, messages: rpcMessages(res.headers.get('content-type') ?? '', text) };
  } catch {
    throw new ConnectorError(`Réponse illisible du serveur MCP « ${t.name} ».`, 502, 'format');
  }
}

async function request<T>(t: McpTarget, session: Session | null, method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<{ result: T; res: Response }> {
  const id = nextId++;
  const { res, messages } = await post(t, session, { jsonrpc: '2.0', id, method, params }, signal);
  const reply = messages.find((m): m is { id: number; result?: T; error?: { code: number; message: string } } => typeof m === 'object' && m !== null && (m as { id?: unknown }).id === id);
  if (!reply) throw new ConnectorError(`Le serveur MCP « ${t.name} » n'a pas répondu à la demande « ${method} ».`, 502, 'format');
  if (reply.error) throw new ConnectorError(`Le serveur MCP « ${t.name} » a refusé « ${method} » : ${String(reply.error.message ?? '').slice(0, 200)}`, 502, 'upstream');
  return { result: reply.result as T, res };
}

/** Ouvre une session, exécute fn, puis la referme (au mieux). */
async function withSession<T>(t: McpTarget, fn: (s: Session) => Promise<T>, signal?: AbortSignal): Promise<T> {
  const init = await request<{ protocolVersion?: string; capabilities?: { tools?: unknown } }>(
    t,
    null,
    'initialize',
    { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'la-forge', version: '1.0' } },
    signal,
  );
  const session: Session = { id: init.res.headers.get('mcp-session-id'), protocol: typeof init.result?.protocolVersion === 'string' ? init.result.protocolVersion.slice(0, 20) : MCP_PROTOCOL_VERSION };
  if (init.result && typeof init.result === 'object' && init.result.capabilities && !init.result.capabilities.tools)
    throw new ConnectorError(`Le serveur MCP « ${t.name} » ne propose pas d'outils.`, 400, 'input');
  await post(t, session, { jsonrpc: '2.0', method: 'notifications/initialized' }, signal);
  try {
    return await fn(session);
  } finally {
    if (session.id) {
      const headers: Record<string, string> = { 'Mcp-Session-Id': session.id, 'MCP-Protocol-Version': session.protocol, 'User-Agent': 'La-Forge/1.0' };
      if (t.authorization) headers.Authorization = t.authorization;
      void fetch(checkUrl(t), { method: 'DELETE', headers, redirect: 'error', signal: AbortSignal.timeout(5000) })
        .then((r) => r.body?.cancel())
        .catch(() => undefined);
    }
  }
}

/** Outils du serveur (toutes les pages, 200 au plus). */
export async function listTools(t: McpTarget, signal?: AbortSignal): Promise<McpToolInfo[]> {
  return withSession(
    t,
    async (s) => {
      const out: McpToolInfo[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 10; page++) {
        const { result } = await request<{ tools?: McpToolInfo[]; nextCursor?: string }>(t, s, 'tools/list', cursor ? { cursor } : {}, signal);
        for (const tool of result?.tools ?? []) if (tool && typeof tool.name === 'string') out.push(tool);
        cursor = typeof result?.nextCursor === 'string' && result.nextCursor ? result.nextCursor : undefined;
        if (!cursor || out.length >= 200) break;
      }
      return out.slice(0, 200);
    },
    signal,
  );
}

/**
 * Appel d'un outil. check : relu juste avant l'appel, dans la même session (liste des outils) — la Forge refuse
 * d'appeler un outil dont la définition a changé depuis la revue (protection « rug pull »).
 */
export async function callTool(
  t: McpTarget,
  name: string,
  args: Record<string, unknown>,
  check: (tools: McpToolInfo[]) => void,
  signal?: AbortSignal,
): Promise<McpCallResult> {
  return withSession(
    t,
    async (s) => {
      const tools: McpToolInfo[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 10; page++) {
        const { result } = await request<{ tools?: McpToolInfo[]; nextCursor?: string }>(t, s, 'tools/list', cursor ? { cursor } : {}, signal);
        tools.push(...(result?.tools ?? []).filter((x) => x && typeof x.name === 'string'));
        cursor = typeof result?.nextCursor === 'string' && result.nextCursor ? result.nextCursor : undefined;
        if (!cursor || tools.length >= 200) break;
      }
      check(tools);
      const { result } = await request<McpCallResult>(t, s, 'tools/call', { name, arguments: args }, signal);
      return result ?? {};
    },
    signal,
  );
}
