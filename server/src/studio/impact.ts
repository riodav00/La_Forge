/**
 * Ce qui utilise un agent, et ce qu'un changement de sa fiche casserait (comme l'impact d'une nouvelle version d'un
 * connecteur sur les outils publiés) :
 *
 * - workflows non archivés (version en vigueur) : chaque champ lu dans le résultat de l'agent est confronté à la
 *   nouvelle forme ; un champ disparu ou de type changé est signalé avec l'étape qui le lit ;
 * - applications publiées (ou en quarantaine) qui déclarent l'agent : leur code JavaScript n'est pas analysable de
 *   façon sûre ; on signale les champs retirés qui apparaissent dans le code (« montant_tva », « resultats »).
 *
 * Usages coupés : une application ou un workflow qui demande un résultat structuré à un agent qui n'en rend plus,
 * ou qui ouvre une conversation avec un agent qui ne converse plus, est signalé aussi.
 */
import { all } from '../core/db.ts';
import { extractCapabilities } from '../core/capabilities.ts';
import { agentResultRefs, refReadable } from '../workflows/agentRefs.ts';
import { walk, type Plan } from '../workflows/plan.ts';
import { agentResultKind } from '../workflows/agentStep.ts';
import { needsOfTools } from './lookup.ts';
import { compareShapes, effectiveShape, shapeHasPath, type AgentSpec, type AgentTool } from './spec.ts';

export interface WorkflowImpact {
  id: string;
  name: string;
  owner: string | null;
  /** Champs lus que la nouvelle forme ne rend plus : « Statut (colonne récupérée) ← resultats.0 ». */
  broken: { stepId: string; where: string; path: string }[];
  /** Le workflow demande un résultat structuré à l'agent : usage coupé. */
  usageCut: boolean;
}

export interface ToolImpact {
  id: string;
  name: string;
  owner: string | null;
  /** Champs retirés ou changés qui figurent dans le code de l'application. */
  mentions: string[];
  usageCut: string | null;
}

/**
 * Accès nouveaux de la version : hérités aussitôt par les applications et workflows qui utilisent l'agent (leurs
 * utilisateurs verront une connexion de plus à faire, un service ou un espace de plus touché).
 */
export interface NewAccess {
  /** Libellés lisibles : « Rechercher des messages (Gmail), avec le compte de l'utilisateur ». */
  operations: string[];
  stores: string[];
  /** Connexions personnelles nouvellement demandées (nom du service). */
  connections: string[];
  /** Qui en hérite : applications et workflows (un workflow n'hérite que des lectures). */
  tools: { id: string; name: string }[];
  workflows: { id: string; name: string }[];
}

export interface AgentImpact {
  shape: ReturnType<typeof compareShapes> | null;
  workflows: WorkflowImpact[];
  tools: ToolImpact[];
  /** Quelque chose casserait : l'enregistrement demande une confirmation. */
  breaking: boolean;
  /** Accès ajoutés, hérités par ce qui utilise l'agent (null : rien de nouveau, ou personne ne l'utilise). */
  newAccess: NewAccess | null;
}

/** Accès gagnés en passant de « before » à « after », et qui en hérite. */
function newAccessOf(agentId: string, before: AgentSpec | null, after: AgentSpec): NewAccess | null {
  const key = (t: AgentTool) => (t.kind === 'connector' ? t.operation : t.kind === 'mcp' ? `mcp:${t.tool}` : `${t.tool}/${t.store}/${t.access}`);
  const had = new Set((before?.tools ?? []).map(key));
  const added = after.tools.filter((t) => !had.has(key(t)));
  if (!added.length) return null;
  const now = needsOfTools(added);
  const old = new Set(needsOfTools(before?.tools ?? []).userConnectors);
  const tools = toolsUsing(agentId).map((t) => ({ id: t.id, name: t.name }));
  // Un workflow ne fait faire que des lectures à un agent : il n'hérite que des services lus.
  const reads = now.operations.some((o) => o.effect === 'read') || now.stores.length > 0;
  const workflows = reads ? workflowsUsing(agentId).map((w) => ({ id: w.id, name: w.name })) : [];
  if (!tools.length && !workflows.length) return null;
  return {
    operations: now.operations.map((o) => `${o.label} (${o.connector}), ${o.effect === 'read' ? 'en lecture' : 'en modification'}${o.userAuthorization ? ", avec le compte de l'utilisateur" : ''}`),
    stores: now.stores.map((st) => `« ${st.label} » de l'application « ${st.toolName} », ${st.access === 'read' ? 'en lecture' : 'en lecture et modification'}`),
    connections: [...new Set(now.operations.filter((o) => o.userAuthorization && !old.has(o.connectorId)).map((o) => o.connector))],
    tools,
    workflows,
  };
}

function workflowsUsing(agentId: string) {
  return all<{ id: string; name: string; owner: string | null; plan: string }>(
    `SELECT w.id, w.name, u.display_name AS owner, v.plan FROM workflows w
       JOIN workflow_versions v ON v.workflow_id = w.id AND v.version = w.current_version
       LEFT JOIN users u ON u.id = w.owner_id
      WHERE w.archived_at IS NULL AND v.plan LIKE ?`,
    [`%"agent":"${agentId}"%`],
  );
}

function toolsUsing(agentId: string) {
  return all<{ id: string; name: string; owner: string | null; content: string }>(
    `SELECT t.id, t.name, u.display_name AS owner, v.content FROM tools t
       JOIN tool_versions v ON v.tool_id = t.id AND v.version = t.current_version
       LEFT JOIN users u ON u.id = t.owner_id
      WHERE t.status IN ('published', 'quarantined') AND v.content LIKE ?`,
    [`%${agentId}%`],
  ).filter((t) => (extractCapabilities(t.content).capabilities.agents ?? []).includes(agentId));
}

/** Dernier segment d'un chemin, hors positions de liste : « tva.0.montant_tva » → « montant_tva ». */
const leaf = (path: string) => path.split('.').filter((x) => !/^\d+$/.test(x)).at(-1) ?? path;

/** Impact du passage de la fiche « before » à la fiche « after » d'un agent (before null : aucune comparaison de forme). */
export function agentImpact(agentId: string, before: AgentSpec | null, after: AgentSpec): AgentImpact {
  const oldShape = before?.usages.structured ? effectiveShape(before.output) : null;
  const newShape = after.usages.structured ? effectiveShape(after.output) : null;
  const shape = oldShape && newShape ? compareShapes(oldShape, newShape) : null;

  const workflows: WorkflowImpact[] = [];
  for (const w of workflowsUsing(agentId)) {
    let plan: Plan;
    try {
      plan = JSON.parse(w.plan) as Plan;
    } catch {
      continue;
    }
    // Étapes qui attendent le résultat structuré de l'agent (les autres attendent un texte ou des fichiers : la forme ne les concerne pas).
    const jsonSteps = new Set<string>();
    walk(plan.steps ?? [], (s) => {
      if (s.type === 'agent' && s.agent === agentId && agentResultKind(before ?? after, s.result) === 'json') jsonSteps.add(s.id);
    });
    const refs = agentResultRefs(plan).filter((r) => r.agent === agentId && jsonSteps.has(r.agentStep));
    const broken = newShape ? refs.filter((r) => !refReadable(r, (p) => shapeHasPath(newShape, p))) : [];
    const uniq = new Map(broken.map((r) => [`${r.stepId}|${r.path}`, { stepId: r.stepId, where: r.where, path: r.path }]));
    const usageCut = jsonSteps.size > 0 && !after.usages.structured;
    if (uniq.size || usageCut) workflows.push({ id: w.id, name: w.name, owner: w.owner, broken: [...uniq.values()], usageCut });
  }

  const gone = shape ? [...shape.removed, ...shape.retyped.map((r) => r.path)] : [];
  const words = [...new Set(gone.map(leaf))];
  const tools: ToolImpact[] = [];
  for (const t of toolsUsing(agentId)) {
    const mentions = words.filter((w) => new RegExp(`["'.\\[]${w}\\b|\\b${w}["']`).test(t.content));
    const callsRun = /\.run\s*\(/.test(t.content);
    const callsChat = /\.chat\s*\(/.test(t.content);
    const usageCut =
      callsRun && before?.usages.structured && !after.usages.structured
        ? "l'application demande un résultat structuré"
        : callsChat && before?.usages.conversation && !after.usages.conversation
          ? "l'application ouvre une conversation"
          : null;
    if (mentions.length || usageCut) tools.push({ id: t.id, name: t.name, owner: t.owner, mentions, usageCut });
  }
  return { shape, workflows, tools, breaking: workflows.length > 0 || tools.length > 0, newAccess: newAccessOf(agentId, before, after) };
}

/** Ce qui utilise l'agent aujourd'hui (onglet « Utilisé par »), sans comparaison. */
export function agentUsers(agentId: string): { workflows: { id: string; name: string; owner: string | null }[]; tools: { id: string; name: string; owner: string | null }[] } {
  return {
    workflows: workflowsUsing(agentId).map((w) => ({ id: w.id, name: w.name, owner: w.owner })),
    tools: toolsUsing(agentId).map((t) => ({ id: t.id, name: t.name, owner: t.owner })),
  };
}
