/**
 * Connexions personnelles qu'un workflow demande à qui le lance : celles de ses étapes « Appeler un service », et
 * celles héritées de ses agents (leurs services en lecture : un agent ne modifie rien dans un workflow).
 *
 * Contrôlées avant de lancer : sans elles, le workflow s'arrêterait en cours de route sur une étape en erreur.
 */
import type { User } from '../core/auth.ts';
import { currentConnectors, needsUserAuthorization } from '../core/connectors.ts';
import { connectionStatuses } from '../connectors/oauth.ts';
import { mcpOAuthConnectors } from '../mcp/store.ts';
import { UserError } from '../pipeline/orchestrator.ts';
import { agentNeeds } from '../studio/lookup.ts';
import { planAgents, planOperations, type Plan } from './plan.ts';

export interface WorkflowConnection {
  connector: string;
  name: string;
  connected: boolean;
  available: boolean;
  reason: string | null;
  /** Étapes « Appeler un service » qui l'utilisent directement. */
  direct: boolean;
  /** Agents du workflow qui en ont besoin. */
  agents: string[];
}

export function workflowConnections(plan: Pick<Plan, 'steps'>, user: Pick<User, 'id'>): WorkflowConnection[] {
  const doc = currentConnectors().content;
  const wanted = new Map<string, { direct: boolean; agents: Set<string> }>();
  const add = (id: string) => wanted.get(id) ?? wanted.set(id, { direct: false, agents: new Set() }).get(id)!;
  for (const ref of planOperations(plan)) {
    const c = doc.connectors.find((x) => x.id === ref.split('.')[0]);
    if (c && needsUserAuthorization(c.auth)) add(c.id).direct = true;
  }
  for (const a of agentNeeds(planAgents(plan)))
    for (const o of a.operations) if (o.userAuthorization && o.effect === 'read') add(o.connectorId).agents.add(a.name);
  if (!wanted.size) return [];
  // Serveurs MCP d'un agent (« mcp:<id> ») : même parcours de connexion que les connecteurs.
  const connectors = [...doc.connectors, ...mcpOAuthConnectors()].filter((c) => wanted.has(c.id));
  return connectionStatuses(user.id, connectors).map((s) => {
    const w = wanted.get(s.connector)!;
    return { connector: s.connector, name: s.name, connected: s.connected, available: s.available, reason: s.reason, direct: w.direct, agents: [...w.agents] };
  });
}

/** Avant de lancer : toutes les connexions demandées sont faites (sinon, message qui dit lesquelles et où se connecter). */
export function requireConnections(plan: Pick<Plan, 'steps'>, user: Pick<User, 'id'>): void {
  const missing = workflowConnections(plan, user).filter((c) => !c.connected && c.available);
  if (!missing.length) return;
  const names = missing.map((c) => `« ${c.name} »${c.agents.length && !c.direct ? ` (pour l'agent ${c.agents.map((n) => `« ${n} »`).join(', ')})` : ''}`);
  throw new UserError(`Connectez-vous d'abord à ${names.join(', ')} : « Se connecter » dans le panneau de lancement, ou dans vos Préférences.`, 409, 'connection_required');
}
