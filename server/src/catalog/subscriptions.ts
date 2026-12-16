/**
 * Catalogue et abonnements. Un outil « au catalogue » (visibilité `public`) est ouvrable par tous, mais n'entre dans
 * « Mes outils » que pour ceux qui s'y abonnent : partager avec tout le monde n'encombre plus la liste de chacun.
 * Les partages nommés (visibilité `shared`) arrivent, eux, directement dans « Partagés avec moi ».
 * Une nouvelle version est signalée à l'abonné jusqu'à sa prochaine ouverture de l'outil (`seen_version`).
 */
import { audit } from '../core/audit.ts';
import type { User } from '../core/auth.ts';
import { all, one, run } from '../core/db.ts';
import { UserError } from '../pipeline/orchestrator.ts';
import { getTool, type ToolRow } from './access.ts';

export const inCatalog = (t: Pick<ToolRow, 'visibility' | 'status'>) => t.visibility === 'public' && t.status === 'published';

export function subscribe(toolId: string, user: User): void {
  const tool = getTool(toolId);
  if (!tool || !inCatalog(tool)) throw new UserError("Cet outil n'est pas au catalogue.", 404);
  if (tool.owner_id === user.id) throw new UserError('C’est votre outil : il est déjà dans « Mes outils ».');
  run('INSERT OR IGNORE INTO tool_subscriptions (user_id, tool_id, seen_version) VALUES (?, ?, ?)', [user.id, tool.id, tool.current_version]);
  audit(user.id, 'tool.subscribe', 'tool', tool.id);
}

/** Désabonnement, possible même si l'outil a quitté le catalogue (pour retirer la ligne « retiré du catalogue »). */
export function unsubscribe(toolId: string, user: User): void {
  if (run('DELETE FROM tool_subscriptions WHERE user_id = ? AND tool_id = ?', [user.id, toolId]).changes) audit(user.id, 'tool.unsubscribe', 'tool', toolId);
}

export function subscription(toolId: string, userId: number): { seenVersion: number } | null {
  const r = one<{ seen_version: number }>('SELECT seen_version FROM tool_subscriptions WHERE user_id = ? AND tool_id = ?', [userId, toolId]);
  return r ? { seenVersion: r.seen_version } : null;
}

/** Ouverture de la version actuelle : la nouveauté est vue. */
export function markSeen(tool: ToolRow, userId: number): void {
  run('UPDATE tool_subscriptions SET seen_version = ? WHERE user_id = ? AND tool_id = ? AND seen_version < ?', [tool.current_version, userId, tool.id, tool.current_version]);
}

const LIST = `SELECT t.id, t.name, t.description, t.card_id, t.module_id, t.status, t.status_reason, t.visibility, t.current_version,
                     t.created_at, t.updated_at, t.owner_id, u.display_name AS owner,
                     (SELECT COUNT(*) FROM tool_subscriptions x WHERE x.tool_id = t.id) AS subscribers,
                     (SELECT v.doc IS NOT NULL FROM tool_versions v WHERE v.tool_id = t.id AND v.version = t.current_version) AS hasDoc`;

/** Mes abonnements. Un outil retiré du catalogue (repassé en privé, partage nommé…) reste listé, sans accès. */
export function listSubscriptions(user: User) {
  return all<ToolRow & { seen_version: number; [k: string]: unknown }>(
    `${LIST}, s.seen_version FROM tool_subscriptions s JOIN tools t ON t.id = s.tool_id JOIN users u ON u.id = t.owner_id
      WHERE s.user_id = ? ORDER BY t.updated_at DESC`,
    [user.id],
  ).map(({ seen_version, ...t }) =>
    t.visibility !== 'public'
      ? { id: t.id, name: t.name, card_id: t.card_id, owner: t.owner, removed: true as const }
      : { ...t, subscribed: true, seenVersion: seen_version, updated: t.current_version > seen_version },
  );
}

/** Le catalogue : outils publiés par leur concepteur, avec l'état d'abonnement de l'utilisateur. */
export function listCatalog(user: User) {
  return all<{ id: string; owner_id: number; subscribed: number; [k: string]: unknown }>(
    `${LIST}, EXISTS (SELECT 1 FROM tool_subscriptions s WHERE s.tool_id = t.id AND s.user_id = ?) AS subscribed
       FROM tools t JOIN users u ON u.id = t.owner_id
      WHERE t.visibility = 'public' AND t.status = 'published' ORDER BY t.updated_at DESC`,
    [user.id],
  ).map((t) => ({ ...t, subscribed: !!t.subscribed, hasDoc: !!t.hasDoc, mine: t.owner_id === user.id }));
}
