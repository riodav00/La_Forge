import { one } from '../core/db.ts';
import { userGroups, type User } from '../core/auth.ts';
import { sharedThroughSolution } from '../core/solutionAccess.ts';

export interface ToolRow {
  id: string;
  owner_id: number;
  name: string;
  description: string;
  module_id: string;
  card_id: string;
  status: 'published' | 'archived' | 'revoked' | 'quarantined';
  visibility: 'private' | 'shared' | 'public';
  status_reason: string | null;
  current_version: number;
  duplicated_from: string | null;
  last_check: string | null;
  created_at: string;
  updated_at: string;
}

export function getTool(id: string): ToolRow | undefined {
  return one<ToolRow>('SELECT * FROM tools WHERE id = ?', [id]);
}

export function canView(tool: ToolRow, user: User): boolean {
  if (user.role === 'admin' || tool.owner_id === user.id) return true;
  if (tool.status !== 'published') return false;
  if (tool.visibility === 'public') return true;
  // Partagé avec une solution qui le contient (ADR-004) : utilisable par ceux qui reçoivent la solution.
  if (sharedThroughSolution('app', tool.id, user.id)) return true;
  if (tool.visibility !== 'shared') return false;
  const groups = userGroups(user.id);
  const placeholders = groups.length ? `OR group_id IN (${groups.map(() => '?').join(',')})` : '';
  return Boolean(one(`SELECT 1 FROM tool_shares WHERE tool_id = ? AND (user_id = ? ${placeholders})`, [tool.id, user.id, ...groups]));
}

export function canEdit(tool: ToolRow, user: User): boolean {
  return user.role === 'admin' || tool.owner_id === user.id;
}

/** Un outil en quarantaine ou révoqué n'est ni ouvrable ni téléchargeable. */
export function isUsable(tool: ToolRow): boolean {
  return tool.status === 'published' || tool.status === 'archived';
}
