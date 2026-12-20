/**
 * Conception assistée d'un agent (ADR-003) : même parcours que pour les applications. L'utilisateur décrit ce qu'il
 * veut ; l'IA pose des questions ou propose une fiche complète. La Forge valide la fiche (schéma), retire ce qui
 * n'est pas ouvert (outils, capacités du modèle), la vérifie et la note sans IA, puis la montre à l'utilisateur, qui
 * l'accepte (création ou nouvelle version) ou continue d'en discuter.
 * Le traitement (en tâche de fond, étapes et contrôles) est dans studio/assistant.ts ; ici : catalogue et consigne.
 */
import { getLiteLlmSettings } from '../llm/litellm.ts';
import { agentModel } from '../llm/routing.ts';
import { z } from 'zod';
import type { User } from '../core/auth.ts';
import { renderPrompt } from '../core/promptTemplates.ts';
import { connectorAvailability, connectorUsableBy, currentConnectors } from '../core/connectors.ts';
import { mcpAvailability, mcpServers } from '../mcp/store.ts';
import type { LlmRequest } from '../llm/types.ts';
import { toolStoresFor } from '../workflows/toolStores.ts';
import { studioSettings } from './settings.ts';
import type { AgentSpec, AgentTool } from './spec.ts';
import type { SimilarAgentCandidate } from './docs.ts';

/** Séries de questions avant que la proposition devienne obligatoire. */
export const MAX_DESIGN_ROUNDS = 2;

/** Ce que la Forge ouvre aux agents de cet utilisateur : opérations de connecteurs et espaces des applications. */
export function agentCatalog(user: User) {
  const s = studioSettings();
  const operations = currentConnectors().content.connectors.flatMap((c) => {
    if (!connectorUsableBy(c, 'agents')) return [];
    const a = connectorAvailability(c);
    return c.operations.map((o) => ({ ref: `${c.id}.${o.id}`, label: o.label, connector: c.name, provider: c.provider ?? '', available: a.available, reason: a.reason, effect: o.effect }));
  });
  const stores = toolStoresFor(user).flatMap(({ tool, stores, canWrite }) =>
    stores.map((st) => ({ tool: tool.id, toolName: tool.name, store: st.id, label: st.label, type: st.type, scope: st.scope, personal: Boolean(st.personal), canWrite: canWrite(st) })),
  );
  // Outils des serveurs MCP revus et ouverts par l'administration (jamais ceux qui ont changé depuis la revue).
  const mcp = mcpServers().flatMap((srv) => {
    const a = mcpAvailability(srv);
    return srv.tools
      .filter((t) => t.enabled && !t.drift)
      .map((t) => ({ ref: `${srv.id}/${t.name}`, label: t.label, server: srv.name, description: t.description.slice(0, 300), available: a.available, reason: a.reason, effect: t.effect, userAuthorization: srv.auth.type === 'oauth' }));
  });
  return { operations, mcp, stores, native: s.native, limits: s.limits, trustedModels: s.trustedModels, model: agentModel({ native: { codeInterpreter: false } }, getLiteLlmSettings().defaultModel), modelCode: agentModel({ native: { codeInterpreter: true } }, getLiteLlmSettings().defaultModel) };
}
export type AgentCatalog = ReturnType<typeof agentCatalog>;

/** Tour d'échange renvoyé à l'IA ; `questions` : tour de l'assistant qui posait des questions (compte les séries). */
export interface DesignTurn {
  role: 'user' | 'assistant';
  text: string;
  questions?: boolean;
}

/** Agents similaires que l'IA peut retenir, au plus. */
export const SIMILAR_AGENTS_MAX = 3;

/** Réponse attendue de l'IA (prompt agent.conception). */
export const DesignAnswer = z.object({
  /** Agents existants qui répondent au même besoin (parmi les candidats fournis) : un champ mal formé est ignoré. */
  similar: z
    .array(z.object({ id: z.coerce.string(), why: z.string().default(''), difference: z.string().default('') }))
    .optional()
    .catch(undefined),
  status: z.enum(['questions', 'proposal', 'refused', 'answer']),
  message: z.string().max(4000).optional().default(''),
  questions: z
    .array(z.object({ id: z.string().max(20).optional(), question: z.string().max(400), choices: z.array(z.string().max(200)).max(6).optional().default([]) }))
    .max(3)
    .optional()
    .default([]),
  summary: z.string().max(1000).optional().default(''),
  changes: z.array(z.string().max(300)).max(12).optional().default([]),
  spec: z.unknown().optional(),
  /**
   * Cas d'essai proposés avec la fiche (rejoués par les contrôles avant publication) : une demande, ce qu'on en attend,
   * et le fichier d'exemple joint s'il y en a un. Un cas mal formé est écarté, sans faire échouer la proposition.
   */
  cases: z
    .array(z.unknown())
    .max(10)
    .optional()
    .catch(undefined)
    .transform((list) => (list ?? []).flatMap((c) => {
      const r = DesignCase.safeParse(c);
      return r.success ? [r.data] : [];
    }).slice(0, 3)),
});

export const DesignCase = z.object({
  title: z.string().trim().min(1).max(120),
  usage: z.enum(['structured', 'conversation']),
  input: z.record(z.unknown()).optional(),
  message: z.string().max(2000).optional(),
  expect: z.array(z.object({ path: z.string().min(1).max(120), value: z.union([z.string().max(500), z.number(), z.boolean(), z.null()]).optional() }).strict()).max(30).default([]),
  contains: z.array(z.string().trim().min(1).max(200)).max(10).default([]),
  /** Ce que la réponse doit faire, en langage courant (jugé par l'IA). */
  expected: z.string().trim().max(1000).optional(),
  /** Nom d'un fichier d'exemple de la conversation, joint au cas. */
  file: z.string().max(200).optional(),
});
export type DesignCase = z.infer<typeof DesignCase>;

const oneLine = (v: string, max: number) => {
  const t = v.replace(/[\r\n\t]+/g, ' ').replace(/[<>`{}]/g, '').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
};

export function designRequest(args: { catalog: AgentCatalog; current: AgentSpec | null; history: DesignTurn[]; message: string; rounds: number; /** Fichiers d'exemple (prompt « donnees-fichiers »). */ dataBlock?: string | null; /** Agents existants proches. */ similar?: SimilarAgentCandidate[] }): LlmRequest {
  const similaires = (args.similar ?? [])
    .map((c) => renderPrompt('agent.conception', 'candidat', { id: c.id, nom: oneLine(c.name, 80), description: oneLine(c.description, 400), resume: c.sheet.replace(/<\/?agent/gi, '').trim() }))
    .join('\n');
  const { catalog } = args;
  const text = (name: string, vars = {}) => renderPrompt('agent.conception', name, vars);
  const natifs = [
    catalog.native.documents ? 'lire les documents joints par l\'utilisateur' : '',
    catalog.native.codeInterpreter
      ? 'calculer et analyser avec du code chez le fournisseur du modèle, et PRODUIRE DES FICHIERS que l\'utilisateur télécharge (Excel, Word, PowerPoint, CSV, PDF, images, texte ; jamais de page web ni de script)'
      : '',
    catalog.native.webSearch ? 'chercher sur Internet' : '',
  ].filter(Boolean);
  const operations = catalog.operations.filter((o) => o.available);
  const mcp = catalog.mcp.filter((o) => o.available);
  const system = text('system', {
    date: new Date().toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' }),
    natifs: natifs.join(' ; '),
    avec_operations: operations.length > 0,
    operations: operations.map((o) => `    - ${o.ref} : ${oneLine(o.label, 100)} (${oneLine(o.connector, 60)}), ${o.effect === 'read' ? 'lecture' : 'modification'}`).join('\n'),
    avec_mcp: mcp.length > 0,
    mcp: mcp.map((o) => `    - ${o.ref} : ${oneLine(o.label, 100)} (${oneLine(o.server, 60)}), ${o.effect === 'read' ? 'lecture' : 'modification'}`).join('\n'),
    avec_espaces: catalog.stores.length > 0,
    espaces: catalog.stores
      .map((s) => `    - tool "${s.tool}" / store "${s.store}" : ${oneLine(s.label, 80)}, application « ${oneLine(s.toolName, 80)} », ${s.type === 'data' ? 'données' : 'fichiers'}, ${s.scope === 'shared' ? 'commun' : 'propre à chaque utilisateur'}${s.personal ? ', données personnelles' : ''}${s.canWrite ? ', modification possible' : ', lecture seule'}`)
      .join('\n'),
    fiche_existante: Boolean(args.current),
    fiche: '',
    series: args.rounds,
    series_max: MAX_DESIGN_ROUNDS,
    series_epuisees: args.rounds >= MAX_DESIGN_ROUNDS,
    echanges: '',
    message: '',
    donnees: '',
    similaires,
    similaires_max: SIMILAR_AGENTS_MAX,
  });
  const user = text('user', {
    date: '',
    natifs: '',
    avec_operations: false,
    operations: '',
    avec_mcp: false,
    mcp: '',
    avec_espaces: false,
    espaces: '',
    fiche_existante: Boolean(args.current),
    // Données : balisage neutralisé pour qu'aucun texte ne ferme le bloc.
    fiche: args.current ? JSON.stringify(args.current, null, 1).replace(/</g, '\\u003c').replace(/>/g, '\\u003e') : '',
    series: args.rounds,
    series_max: MAX_DESIGN_ROUNDS,
    series_epuisees: false,
    echanges: args.history.map((t) => `${t.role === 'user' ? 'Utilisateur' : 'Assistant'} : ${t.text.replace(/\n+/g, ' ').slice(0, 1500)}`).join('\n'),
    message: args.message.trim(),
    donnees: args.dataBlock ?? '',
    similaires,
    similaires_max: SIMILAR_AGENTS_MAX,
  });
  return { purpose: 'agent_design', system, messages: [{ role: 'user', content: user }], json: true, temperature: 0.2 };
}

/** Ne garde que ce que la Forge ouvre à cet utilisateur ; renvoie ce qui a été retiré, en clair. */
export function restrictToCatalog(spec: AgentSpec, catalog: AgentCatalog): { spec: AgentSpec; removed: string[] } {
  const removed: string[] = [];
  const tools: AgentTool[] = [];
  for (const t of spec.tools) {
    if (t.kind === 'connector') {
      const op = catalog.operations.find((o) => o.ref === t.operation);
      if (!op || !op.available) removed.push(`Service « ${t.operation} » : non ouvert aux agents.`);
      else if (!tools.some((x) => x.kind === 'connector' && x.operation === t.operation)) tools.push(t);
      continue;
    }
    if (t.kind === 'mcp') {
      const m = catalog.mcp.find((x) => x.ref === t.tool);
      if (!m || !m.available) removed.push(`Outil « ${t.tool} » : non ouvert aux agents.`);
      else if (!tools.some((x) => x.kind === 'mcp' && x.tool === t.tool)) tools.push(t);
      continue;
    }
    const s = catalog.stores.find((x) => x.tool === t.tool && x.store === t.store);
    if (!s) {
      removed.push(`Espace « ${t.store} » : inaccessible.`);
      continue;
    }
    if (tools.some((x) => x.kind === 'store' && x.tool === t.tool && x.store === t.store)) continue;
    if (t.access === 'read_write' && !s.canWrite) {
      removed.push(`Espace « ${s.label} » : modification non permise, accès en lecture seulement.`);
      tools.push({ ...t, access: 'read' });
    } else tools.push(t);
  }
  const native = { ...spec.native };
  for (const k of ['documents', 'codeInterpreter', 'webSearch'] as const) {
    if (native[k] && !catalog.native[k]) {
      native[k] = false;
      removed.push(`${k === 'documents' ? 'Lecture des documents' : k === 'codeInterpreter' ? 'Calcul avec du code' : 'Recherche sur Internet'} : fermé par l'administration.`);
    }
  }
  return { spec: { ...spec, tools, native, confirmWrites: true }, removed };
}
