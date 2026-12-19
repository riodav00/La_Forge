/**
 * Lecture minimale des agents pour les contrôles des applications (checks/) et la fabrication : aucune dépendance vers
 * le pipeline (pas d'import circulaire), et sans effet si le Studio n'a jamais été ouvert (tables absentes).
 */
import { all, one } from '../core/db.ts';
import { usagesOf, type AgentUsages } from './spec.ts';

function tablesReady(): boolean {
  return Boolean(one("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agents'"));
}

export interface AgentBrief {
  id: string;
  name: string;
  description: string;
  usages: AgentUsages;
  output?: Record<string, string>;
  ownerId: number;
  archived: boolean;
}

function brief(r: { id: string; owner_id: number; archived: number; spec: string }): AgentBrief {
  const s = JSON.parse(r.spec) as { name: string; description?: string; mode?: unknown; usages?: Partial<AgentUsages>; output?: Record<string, string> };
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
