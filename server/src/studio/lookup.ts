/**
 * Lecture minimale des agents pour les contrôles des applications (checks/) et la fabrication : aucune dépendance vers
 * le pipeline (pas d'import circulaire), et sans effet si le Studio n'a jamais été ouvert (tables absentes).
 */
import { describeOperation } from '../core/connectors.ts';
import { all, one } from '../core/db.ts';
import { toolStores } from '../workflows/toolStores.ts';
import { usagesOf, type AgentTool, type AgentUsages, type OutputShape } from './spec.ts';
import { mcpAvailability, mcpToolInfo } from '../mcp/store.ts';

function tablesReady(): boolean {
  return Boolean(one("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agents'"));
}

export interface AgentBrief {
  id: string;
  name: string;
  description: string;
  usages: AgentUsages;
  output?: OutputShape;
  ownerId: number;
  archived: boolean;
}

function brief(r: { id: string; owner_id: number; archived: number; spec: string }): AgentBrief {
  const s = JSON.parse(r.spec) as { name: string; description?: string; mode?: unknown; usages?: Partial<AgentUsages>; output?: OutputShape };
  return { id: r.id, name: s.name, description: s.description ?? '', usages: usagesOf(s), ...(s.output ? { output: s.output } : {}), ownerId: r.owner_id, archived: Boolean(r.archived) };
}

export function agentBrief(id: string): AgentBrief | null {
  if (!tablesReady()) return null;
  const r = one<{ id: string; owner_id: number; archived: number; spec: string }>(
    'SELECT a.id, a.owner_id, a.archived, v.spec FROM agents a JOIN agent_versions v ON v.agent_id = a.id AND v.version = a.current_version WHERE a.id = ?',
    [id],
  );
  return r ? brief(r) : null;
}

/** Agents qu'une application de cet auteur peut intégrer : les siens, et ceux publiés au catalogue (non archivés). */
export function agentsForAuthor(userId: number): AgentBrief[] {
  if (!tablesReady()) return [];
  return all<{ id: string; owner_id: number; archived: number; spec: string }>(
    `SELECT a.id, a.owner_id, a.archived, v.spec FROM agents a JOIN agent_versions v ON v.agent_id = a.id AND v.version = a.current_version
      WHERE a.archived = 0 AND (a.owner_id = ? OR a.visibility = 'public') ORDER BY (a.owner_id = ?) DESC, a.updated_at DESC LIMIT 20`,
    [userId, userId],
  ).map(brief);
}

/** Service appelé par un agent, tel que l'utilisateur doit le voir (et le connecter s'il le demande). */
export interface AgentOperationNeed {
  ref: string;
  connector: string;
  connectorId: string;
  provider: string;
  label: string;
  description: string;
  effect: string;
  available: boolean;
  reason: string | null;
  /** Connexion personnelle de l'utilisateur (OAuth 2.0 Authorization Code). */
  userAuthorization: boolean;
}

export interface AgentStoreNeed {
  tool: string;
  toolName: string;
  store: string;
  label: string;
  type: 'data' | 'files';
  scope: string;
  personal: boolean;
  access: 'read' | 'read_write';
  available: boolean;
}

/** Besoins d'accès d'un agent (version en vigueur) : ce qu'hérite une application ou un workflow qui l'utilise. */
export interface AgentNeeds {
  id: string;
  name: string;
  operations: AgentOperationNeed[];
  stores: AgentStoreNeed[];
  /** Connecteurs qui demandent la connexion personnelle de l'utilisateur. */
  userConnectors: string[];
}

export function needsOfTools(tools: AgentTool[]): Omit<AgentNeeds, 'id' | 'name'> {
  const operations: AgentOperationNeed[] = tools.flatMap((t) => {
    // Outil MCP : présenté comme un service (connexion « mcp:<serveur> » si chacun se connecte avec son compte).
    if (t.kind === 'mcp') {
      const m = mcpToolInfo(t.tool);
      const sid = t.tool.split('/')[0];
      if (!m) return [{ ref: t.tool, connector: sid, connectorId: `mcp:${sid}`, provider: '', label: t.tool, description: '', effect: 'read', available: false, reason: 'Outil absent des serveurs MCP.', userAuthorization: false }];
      const a = mcpAvailability(m.server);
      const usable = m.tool.enabled && !m.tool.drift;
      return [{
        ref: t.tool,
        connector: m.server.name,
        connectorId: `mcp:${m.server.id}`,
        provider: m.server.provider,
        label: m.tool.label,
        description: m.tool.description,
        effect: m.tool.effect,
        available: a.available && usable,
        reason: !usable ? "Outil fermé par l'administration (ou modifié par le serveur depuis sa revue)." : a.reason,
        userAuthorization: m.server.auth.type === 'oauth',
      }];
    }
    if (t.kind !== 'connector') return [];
    const d = describeOperation(t.operation);
    const c = t.operation.split('.')[0];
    return [d ?? { ref: t.operation, connector: c, connectorId: c, provider: '', label: t.operation, description: '', effect: 'read', available: false, reason: 'Opération absente du catalogue.', userAuthorization: false }];
  });
  const stores: AgentStoreNeed[] = tools.flatMap((t) => {
    if (t.kind !== 'store') return [];
    const found = toolStores(t.tool);
    const st = found?.stores.find((x) => x.id === t.store);
    return [{ tool: t.tool, toolName: found?.tool.name ?? t.tool, store: t.store, label: st?.label ?? t.store, type: st?.type ?? 'data', scope: st?.scope ?? 'user', personal: st?.personal ?? false, access: t.access, available: Boolean(found && st) }];
  });
  return { operations, stores, userConnectors: [...new Set(operations.filter((o) => o.userAuthorization && o.available).map((o) => o.connectorId))] };
}

/** Besoins des agents donnés (absents ou supprimés : ignorés). */
export function agentNeeds(ids: string[]): AgentNeeds[] {
  if (!tablesReady() || !ids.length) return [];
  return ids.flatMap((id) => {
    const r = one<{ spec: string }>('SELECT v.spec FROM agents a JOIN agent_versions v ON v.agent_id = a.id AND v.version = a.current_version WHERE a.id = ?', [id]);
    if (!r) return [];
    const s = JSON.parse(r.spec) as { name: string; tools?: AgentTool[] };
    return [{ id, name: s.name, ...needsOfTools(s.tools ?? []) }];
  });
}
