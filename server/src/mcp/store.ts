/**
 * Serveurs MCP (ADR-003, lot 7) : enregistrés par l'administration, jamais par l'utilisateur ni par l'IA.
 *
 * - HTTP seulement (transport « Streamable HTTP », HTTPS) : aucun serveur local lancé par la Forge ;
 * - revue outil par outil : l'administrateur relit chaque outil (description brute, signaux d'alerte, version nettoyée
 *   transmise au modèle), le classe en lecture ou en modification, et l'ouvre ou non aux agents ;
 * - instantané : la définition revue (empreinte) est gardée ; un outil dont le serveur change la définition ensuite
 *   n'est plus appelé (protection « rug pull ») tant que l'administration ne l'a pas revu ;
 * - authentification : aucune, jeton du serveur (secret CONNECTOR_…), ou OAuth 2.1 au nom de l'utilisateur
 *   (Authorization Code + PKCE, indicateur de ressource RFC 8707), avec le parcours de connexion des connecteurs.
 */
import { z } from 'zod';
import { all, getDb, one, run } from '../core/db.ts';
import { platformCapabilities } from '../core/capabilities.ts';
import { secretStatus } from '../core/secrets.ts';
import type { Connector } from '../core/connectors.ts';
import { descriptionWarnings, sanitizeSchema, sanitizeText, toolHash } from './sanitize.ts';
import type { McpToolInfo } from './client.ts';

const ID = /^[a-z][a-z0-9-]{1,31}$/;
const SECRET_NAME = /^CONNECTOR_[A-Z0-9_]{1,60}$/;
const HttpsUrl = z
  .string()
  .url()
  .max(500)
  .refine((u) => new URL(u).protocol === 'https:', 'HTTPS obligatoire');

export const McpAuthSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('none') }).strict(),
  /** Jeton du serveur (compte de la Forge, mêmes droits pour tous). */
  z.object({ type: z.literal('bearer'), secret: z.string().regex(SECRET_NAME, 'nom de secret CONNECTOR_… attendu') }).strict(),
  /**
   * OAuth 2.1 au nom de l'utilisateur : chacun se connecte avec son compte ; PKCE S256 et indicateur de ressource.
   * Adresses et identifiant du client facultatifs : la Forge les découvre (RFC 9728, RFC 8414) et s'enregistre comme
   * client (RFC 7591) ; ils sont alors remplis par la découverte (mcp/discovery.ts).
   */
  z
    .object({
      type: z.literal('oauth'),
      authorizeUrl: HttpsUrl.optional(),
      tokenUrl: HttpsUrl.optional(),
      clientId: z.string().trim().min(1).max(200).optional(),
      /** Ressource protégée annoncée par le serveur (indicateur RFC 8707) ; par défaut, l'adresse du serveur. */
      resource: HttpsUrl.optional(),
      /** Enregistrement automatique de la Forge comme client (trace). */
      registration: z.object({ endpoint: HttpsUrl, at: z.string().max(40), redirectUri: z.string().max(500) }).strict().optional(),
      clientSecret: z.string().regex(SECRET_NAME, 'nom de secret CONNECTOR_… attendu').optional(),
      clientAuth: z.enum(['basic', 'body']).default('body'),
      scopes: z.array(z.string().trim().min(1).max(200)).max(30).default([]),
      revokeUrl: HttpsUrl.optional(),
    })
    .strict(),
]);
export type McpAuth = z.infer<typeof McpAuthSchema>;

export const McpServerInputSchema = z
  .object({
    id: z.string().regex(ID, 'identifiant en minuscules, sans espace (ex. « tickets »)'),
    name: z.string().trim().min(1).max(80),
    description: z.string().max(500).default(''),
    provider: z.string().max(120).default(''),
    url: HttpsUrl,
    auth: McpAuthSchema.default({ type: 'none' }),
    perUserPerDay: z.number().int().min(1).max(100_000).default(200),
    timeoutS: z.number().int().min(2).max(60).default(20),
    /** Domaines dont les liens, rendus seuls dans un champ, sont transmis aux agents sans être masqués. */
    safeLinkHosts: z
      .array(
        z
          .string()
          .trim()
          .toLowerCase()
          .regex(/^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/, 'domaine, ex. « api.exemple.fr » ou « *.exemple.fr »'),
      )
      .max(10)
      .optional(),
  })
  .strict();
export type McpServerInput = z.infer<typeof McpServerInputSchema>;

/** Outil revu : ce qui est gardé de sa définition, et ce que l'administration a décidé. */
export interface ReviewedTool {
  name: string;
  /** Empreinte de la définition revue (nom, description, schéma, annotations). */
  hash: string;
  enabled: boolean;
  effect: 'read' | 'write';
  /** Libellé et description nettoyés : ce que voit le modèle. */
  label: string;
  description: string;
  schema: Record<string, unknown>;
  /** Description brute, pour la console seulement. */
  rawDescription: string;
  warnings: string[];
  reviewedAt: string;
  /** Le serveur a changé sa définition depuis la revue : appels refusés jusqu'à une nouvelle revue. */
  drift?: { at: string; hash: string | null };
}

/** Outil vu au dernier relevé, en attente de revue. */
export interface ObservedTool {
  name: string;
  hash: string;
  label: string;
  description: string;
  schema: Record<string, unknown>;
  rawDescription: string;
  rawSchema: unknown;
  warnings: string[];
  /** Indice du serveur (annotations) : à vérifier, jamais pris pour acquis. */
  hint: 'read' | 'write' | null;
}

export interface McpServer extends McpServerInput {
  status: 'active' | 'disabled';
  tools: ReviewedTool[];
  observed: { at: string; tools: ObservedTool[] } | null;
  createdAt: string;
  updatedAt: string;
}

let migrated: unknown = null;
export function migrateMcp(): void {
  const d = getDb();
  if (migrated === d) return;
  d.exec(`
CREATE TABLE IF NOT EXISTS mcp_servers (
  id TEXT PRIMARY KEY,
  definition TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'disabled',
  tools TEXT NOT NULL DEFAULT '[]',
  observed TEXT,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS mcp_calls (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  server TEXT NOT NULL,
  tool TEXT NOT NULL,
  agent_id TEXT,
  conversation_id TEXT,
  ok INTEGER NOT NULL,
  duration_ms INTEGER,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_mcp_calls_user ON mcp_calls(user_id, server, at);
`);
  migrated = d;
}

interface Row {
  id: string;
  definition: string;
  status: 'active' | 'disabled';
  tools: string;
  observed: string | null;
  created_at: string;
  updated_at: string;
}

const parse = (r: Row): McpServer => ({
  ...McpServerInputSchema.parse(JSON.parse(r.definition)),
  status: r.status,
  tools: JSON.parse(r.tools) as ReviewedTool[],
  observed: r.observed ? (JSON.parse(r.observed) as McpServer['observed']) : null,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

export function mcpServers(): McpServer[] {
  migrateMcp();
  return all<Row>('SELECT * FROM mcp_servers ORDER BY id').map(parse);
}

export function mcpServer(id: string): McpServer | null {
  migrateMcp();
  if (!ID.test(id)) return null;
  const r = one<Row>('SELECT * FROM mcp_servers WHERE id = ?', [id]);
  return r ? parse(r) : null;
}

export function saveMcpServer(input: McpServerInput, userId: number, opts: { create: boolean }): McpServer {
  migrateMcp();
  const def = McpServerInputSchema.parse(input);
  const exists = Boolean(one('SELECT 1 AS x FROM mcp_servers WHERE id = ?', [def.id]));
  if (opts.create && exists) throw new Error(`Un serveur MCP « ${def.id} » existe déjà.`);
  if (!opts.create && !exists) throw new Error(`Serveur MCP « ${def.id} » introuvable.`);
  if (opts.create) run('INSERT INTO mcp_servers (id, definition, created_by) VALUES (?, ?, ?)', [def.id, JSON.stringify(def), userId]);
  else {
    const before = mcpServer(def.id)!;
    // Autre adresse : les outils revus ne valent plus (ce n'est peut-être plus le même serveur).
    const moved = before.url !== def.url;
    run(`UPDATE mcp_servers SET definition = ?, ${moved ? "tools = '[]', observed = NULL, status = 'disabled'," : ''} updated_at = datetime('now') WHERE id = ?`, [JSON.stringify(def), def.id]);
  }
  return mcpServer(def.id)!;
}

export function setMcpStatus(id: string, status: 'active' | 'disabled') {
  migrateMcp();
  run("UPDATE mcp_servers SET status = ?, updated_at = datetime('now') WHERE id = ?", [status, id]);
}

export function deleteMcpServer(id: string): boolean {
  migrateMcp();
  run('DELETE FROM connector_tokens WHERE connector_id = ?', [mcpConnectorId(id)]);
  return Number(run('DELETE FROM mcp_servers WHERE id = ?', [id]).changes) > 0;
}

/** Relevé des outils annoncés par le serveur : préparés pour la revue (textes nettoyés, signaux, indices). */
export function observeTools(id: string, tools: McpToolInfo[]): ObservedTool[] {
  const observed: ObservedTool[] = tools.slice(0, 100).map((t) => {
    const a = t.annotations ?? {};
    return {
      name: String(t.name).slice(0, 64),
      hash: toolHash(t),
      label: sanitizeText(t.title ?? a.title ?? t.name, 80) || String(t.name).slice(0, 64),
      description: sanitizeText(t.description, 1000),
      schema: sanitizeSchema(t.inputSchema),
      rawDescription: typeof t.description === 'string' ? t.description.slice(0, 4000) : '',
      rawSchema: t.inputSchema ?? null,
      warnings: [...descriptionWarnings(t.description), ...(/^[A-Za-z0-9_.-]{1,64}$/.test(String(t.name)) ? [] : ['nom d’outil inhabituel'])],
      hint: a.readOnlyHint === true ? 'read' : a.destructiveHint === true || a.readOnlyHint === false ? 'write' : null,
    };
  });
  run("UPDATE mcp_servers SET observed = ?, updated_at = datetime('now') WHERE id = ?", [JSON.stringify({ at: new Date().toISOString(), tools: observed }), id]);
  return observed;
}

/** Décisions de l'administration sur le dernier relevé : seuls les outils relevés peuvent être ouverts. */
export function reviewTools(id: string, decisions: { name: string; enabled: boolean; effect: 'read' | 'write' }[]): ReviewedTool[] {
  const s = mcpServer(id);
  if (!s?.observed) throw new Error("Relevez d'abord les outils du serveur.");
  const now = new Date().toISOString();
  const byName = new Map(decisions.map((d) => [d.name, d]));
  const tools: ReviewedTool[] = s.observed.tools
    .filter((t) => byName.has(t.name))
    .map((t) => {
      const d = byName.get(t.name)!;
      return { name: t.name, hash: t.hash, enabled: d.enabled, effect: d.effect, label: t.label, description: t.description, schema: t.schema, rawDescription: t.rawDescription, warnings: t.warnings, reviewedAt: now };
    });
  run("UPDATE mcp_servers SET tools = ?, updated_at = datetime('now') WHERE id = ?", [JSON.stringify(tools), id]);
  return tools;
}

/** Le serveur a changé la définition d'un outil revu : noté, l'outil reste fermé jusqu'à une nouvelle revue. */
export function markDrift(id: string, tool: string, hash: string | null) {
  const s = mcpServer(id);
  if (!s) return;
  const tools = s.tools.map((t) => (t.name === tool && !t.drift ? { ...t, drift: { at: new Date().toISOString(), hash } } : t));
  run("UPDATE mcp_servers SET tools = ?, updated_at = datetime('now') WHERE id = ?", [JSON.stringify(tools), id]);
}

/** Outil d'une fiche (« serveur/outil ») : serveur et outil revu, ou null. */
export function mcpToolInfo(ref: string): { server: McpServer; tool: ReviewedTool } | null {
  const [sid, name] = ref.split('/');
  const server = mcpServer(sid ?? '');
  const tool = server?.tools.find((t) => t.name === name);
  return server && tool ? { server, tool } : null;
}

// ------------------------------------------------------------------ Disponibilité, connexion des utilisateurs

/** Identifiant de la connexion d'un utilisateur à un serveur MCP (table des jetons des connecteurs). */
export const mcpConnectorId = (id: string) => `mcp:${id}`;
export const MCP_CONNECTOR = /^mcp:([a-z][a-z0-9-]{1,31})$/;

export function mcpAvailability(s: McpServer): { available: boolean; reason: string | null } {
  if (!platformCapabilities().connectors) return { available: false, reason: "Accès aux services coupé par l'administration (interrupteur général)." };
  if (s.auth.type === 'oauth' && !oauthReady(s.auth))
    return { available: false, reason: "Connexion du serveur non configurée : utilisez « Découvrir et enregistrer la Forge » (ou saisissez les adresses et l'identifiant du client)." };
  if (s.status !== 'active') return { available: false, reason: "Serveur MCP coupé par l'administration." };
  const names = s.auth.type === 'bearer' ? [s.auth.secret] : s.auth.type === 'oauth' ? [s.auth.clientId, s.auth.clientSecret].filter((x): x is string => Boolean(x && SECRET_NAME.test(x))) : [];
  for (const n of names) {
    const st = secretStatus(n);
    if (!st.ok) return { available: false, reason: st.reason };
  }
  return { available: true, reason: null };
}

/**
 * Connecteur équivalent, pour réutiliser le parcours OAuth des connecteurs (fenêtre de connexion, jetons chiffrés,
 * renouvellement, Préférences). L'indicateur de ressource (RFC 8707) lie le jeton à ce serveur.
 */
export function mcpAsConnector(s: McpServer): Connector | null {
  if (s.auth.type !== 'oauth' || !oauthReady(s.auth)) return null;
  return {
    id: mcpConnectorId(s.id),
    name: s.name,
    description: s.description,
    provider: s.provider,
    baseUrl: new URL(s.url).origin,
    status: s.status,
    auth: {
      type: 'oauth2-authorization-code',
      authorizeUrl: s.auth.authorizeUrl,
      tokenUrl: s.auth.tokenUrl,
      clientId: s.auth.clientId,
      clientAuth: s.auth.clientAuth,
      scopes: s.auth.scopes,
      params: { resource: s.auth.resource ?? s.url },
      ...(s.auth.clientSecret ? { clientSecret: s.auth.clientSecret } : {}),
      ...(s.auth.revokeUrl ? { revokeUrl: s.auth.revokeUrl } : {}),
    },
    timeoutMs: s.timeoutS * 1000,
    retry: { attempts: 0, backoffMs: 1000 },
    maxResponseKb: 2048,
    limits: { perUserPerMinute: 30, perUserPerDay: s.perUserPerDay, maxPerSecond: 5 },
    operations: [{ id: 'outils', label: 'Outils', description: '', method: 'GET', path: '/', effect: 'read', input: {}, output: {}, withFolderData: false }],
  } as Connector;
}

/** Adresses et identifiant du client connus (saisis, ou découverts). */
export function oauthReady(a: McpAuth): a is Extract<McpAuth, { type: 'oauth' }> & { authorizeUrl: string; tokenUrl: string; clientId: string } {
  return a.type === 'oauth' && Boolean(a.authorizeUrl && a.tokenUrl && a.clientId);
}

/** Serveurs qui demandent la connexion de chaque utilisateur, sous forme de connecteurs (Préférences, panneaux). */
export function mcpOAuthConnectors(): Connector[] {
  return mcpServers().flatMap((s) => {
    const c = mcpAsConnector(s);
    return c ? [c] : [];
  });
}

/** Appels du jour d'un utilisateur vers ce serveur. */
export function mcpCallsToday(userId: number, server: string): number {
  migrateMcp();
  return one<{ n: number }>("SELECT COUNT(*) AS n FROM mcp_calls WHERE user_id = ? AND server = ? AND at >= datetime('now', 'start of day')", [userId, server])!.n;
}

export function traceMcp(r: { userId: number | null; server: string; tool: string; agentId?: string | null; conversationId?: string | null; ok: boolean; ms: number; error?: string }) {
  migrateMcp();
  run('INSERT INTO mcp_calls (user_id, server, tool, agent_id, conversation_id, ok, duration_ms, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [
    r.userId,
    r.server,
    r.tool,
    r.agentId ?? null,
    r.conversationId ?? null,
    r.ok ? 1 : 0,
    r.ms,
    r.error?.slice(0, 200) ?? null,
  ]);
}

export function mcpStats(id: string): { calls30d: number; errors30d: number; users30d: number } {
  migrateMcp();
  const r = one<{ calls: number; errors: number | null; users: number }>(
    "SELECT COUNT(*) AS calls, SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS errors, COUNT(DISTINCT user_id) AS users FROM mcp_calls WHERE server = ? AND at >= datetime('now', '-30 days')",
    [id],
  )!;
  return { calls30d: r.calls, errors30d: r.errors ?? 0, users30d: r.users };
}
