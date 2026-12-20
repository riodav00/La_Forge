/**
 * Partage par solution (ADR-004, lot 3) : on partage une solution TOUT ENTIÈRE, avec ses composants cohérents. Qui
 * reçoit la solution peut utiliser ses applications et ses agents, même s'ils ne lui sont pas partagés un par un.
 * Une solution dissoute ne partage plus rien. Module de bas niveau : lu par les contrôles d'accès des outils et des agents.
 */
import { userGroups } from './auth.ts';
import { one } from './db.ts';

export function sharedThroughSolution(kind: 'app' | 'workflow' | 'agent', refId: string, userId: number): boolean {
  const groups = userGroups(userId);
  const inGroups = groups.length ? `OR sh.group_id IN (${groups.map(() => '?').join(',')})` : '';
  return Boolean(
    one(
      `SELECT 1 FROM solution_components c JOIN solutions s ON s.id = c.solution_id JOIN solution_shares sh ON sh.solution_id = s.id
        WHERE c.kind = ? AND c.ref_id = ? AND s.status <> 'dissolved' AND s.visibility = 'shared' AND (sh.user_id = ? ${inGroups}) LIMIT 1`,
      [kind, refId, userId, ...groups],
    ),
  );
}
