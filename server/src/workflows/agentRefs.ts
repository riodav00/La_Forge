/**
 * Lectures du résultat d'un agent dans un plan : « steps.extraction.montant_ttc », et les champs des lignes d'une
 * liste de l'agent parcourue par une boucle ou un traitement (« ligne.taux » sur steps.extraction.tva).
 *
 * Sert à la vérification du plan (un champ que l'agent ne rend pas est une erreur, pas un vide silencieux) et à
 * l'impact d'un changement de forme sur les workflows qui utilisent l'agent. Ne lit que le plan (aucune base).
 */
import { children, stepValues, valueRefs, type Plan, type Step, type Value } from './plan.ts';

export interface AgentResultRef {
  /** Étape qui lit le résultat. */
  stepId: string;
  where: string;
  /** Étape « Confier à un agent » lue, et l'agent qu'elle appelle. */
  agentStep: string;
  agent: string;
  /** Chemin dans le résultat : « montant_ttc », « tva.0.montant », « error.message ». */
  path: string;
  /**
   * En cas d'erreur, l'étape agent continue (« error » fait partie du résultat), ou prend une valeur de repli (le
   * résultat peut alors avoir une autre forme : le chemin n'est pas contrôlé).
   */
  onError: 'continue' | 'fallback' | null;
}

interface AgentStepInfo {
  agent: string;
  onError: AgentResultRef['onError'];
}

/** Liste de l'agent parcourue sous un autre nom (élément de boucle, ligne d'un traitement). */
interface Alias {
  agentStep: string;
  field: string;
}

/** « steps.<étape agent>.<champ> » exactement : une liste du résultat, parcourue ligne à ligne. */
function listOf(v: Value, agents: Map<string, AgentStepInfo>): Alias | null {
  if (v.kind !== 'ref') return null;
  const [root, step, field, ...rest] = v.path.split('.');
  if (root !== 'steps' || !agents.has(step) || !field || rest.length) return null;
  return { agentStep: step, field };
}

export function agentResultRefs(plan: Pick<Plan, 'steps'>): AgentResultRef[] {
  const out: AgentResultRef[] = [];
  const agents = new Map<string, AgentStepInfo>();

  const read = (s: Step, where: string, value: Value, aliases: Map<string, Alias>) => {
    for (const ref of valueRefs(value)) {
      const parts = ref.split('.');
      let agentStep: string;
      let path: string;
      if (parts[0] === 'steps' && agents.has(parts[1])) {
        if (parts.length < 3) continue; // le résultat entier
        agentStep = parts[1];
        path = parts.slice(2).join('.');
      } else if (aliases.has(parts[0]) && parts.length > 1) {
        const a = aliases.get(parts[0])!;
        agentStep = a.agentStep;
        path = `${a.field}.0.${parts.slice(1).join('.')}`;
      } else continue;
      const info = agents.get(agentStep)!;
      out.push({ stepId: s.id, where, agentStep, agent: info.agent, path, onError: info.onError });
    }
  };

  const visit = (steps: readonly Step[], aliases: Map<string, Alias>) => {
    for (const s of steps) {
      const own = new Map(aliases);
      if (s.type === 'for_each' || s.type === 'transform') {
        const list = listOf(s.items, agents);
        if (list) own.set(s.as, list);
      }
      const values = stepValues(s);
      // Lignes d'un traitement : la ligne parcourue est connue.
      for (const { where, value, row, afterLoop } of values) if (!afterLoop) read(s, where, value, row ? own : aliases);
      if (s.type === 'agent') agents.set(s.id, { agent: s.agent, onError: s.on_error?.action ?? null });
      for (const c of children(s)) visit(c.steps, s.type === 'for_each' ? own : aliases);
      // Colonnes récupérées par une boucle : évaluées après chaque passage (étapes du passage et élément connus).
      for (const { where, value, afterLoop } of values) if (afterLoop) read(s, where, value, own);
    }
  };
  visit(plan.steps, new Map());
  return out;
}

/** Le chemin est-il lisible dans un résultat de cette forme ? (« error.kind/message » si l'étape continue en cas d'erreur.) */
export function refReadable(ref: AgentResultRef, has: (path: string) => boolean): boolean {
  if (ref.onError === 'fallback') return true;
  if (ref.onError === 'continue' && /^error(\.(kind|message))?$/.test(ref.path)) return true;
  // Avis de la Forge (données masquées avant l'agent) : toujours lisibles, vides s'il n'y en a pas.
  if (/^avertissements_forge(\.\d+)?$/.test(ref.path)) return true;
  return has(ref.path);
}
