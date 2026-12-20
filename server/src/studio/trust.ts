/**
 * Score de confiance d'un agent (ADR-003, décision 2) : calculé SANS IA, d'après ce que l'agent fait. Chaque point
 * perdu est expliqué en langage simple, avec ce qui permettrait de le regagner. Recalculé à chaque version.
 */
import { getLiteLlmSettings } from '../llm/litellm.ts';
import { agentModel } from '../llm/routing.ts';
import { findOperation } from '../core/connectors.ts';
import { toolStores } from '../workflows/toolStores.ts';
import { effectiveNative, type AgentSpec } from './spec.ts';
import { isTrustedModel, studioSettings } from './settings.ts';
import { mcpToolInfo } from '../mcp/store.ts';

export interface TrustFactor {
  points: number;
  label: string;
  advice?: string;
}

export interface TrustScore {
  score: number;
  level: 'green' | 'orange' | 'red';
  factors: TrustFactor[];
  /** Publication au catalogue permise (score au moins égal au seuil de l'administration). */
  publishable: boolean;
}

export function trustScore(spec: AgentSpec, opts: { model?: string | null; audience?: 'private' | 'shared' | 'public' } = {}): TrustScore {
  const factors: TrustFactor[] = [];
  const add = (points: number, label: string, advice?: string) => factors.push({ points, label, ...(advice ? { advice } : {}) });
  const native = effectiveNative(spec);

  // Données lues : espaces personnels, espaces déclarés « données personnelles ».
  let personal = false;
  let writes = 0;
  let forgeAccount = 0;
  let readsSi = 0;
  for (const t of spec.tools) {
    if (t.kind === 'store') {
      const s = toolStores(t.tool)?.stores.find((x) => x.id === t.store);
      if (s?.personal) personal = true;
      if (t.access === 'read_write') writes++;
      readsSi++;
    } else if (t.kind === 'mcp') {
      const m = mcpToolInfo(t.tool);
      readsSi++;
      if (m?.tool.effect === 'write') writes++;
      if (m && m.server.auth.type !== 'oauth') forgeAccount++;
    } else {
      const found = findOperation(t.operation);
      readsSi++;
      if (found && found.operation.effect !== 'read') writes++;
      const auth = found?.connector.auth.type;
      if (auth === 'oauth2-client-credentials' || auth === 'api-key' || auth === 'bearer') forgeAccount++;
    }
  }
  if (personal) add(-15, "L'agent lit des données personnelles (espace marqué « données personnelles »).", 'Ne lui donner que les espaces nécessaires.');
  if (readsSi > 6) add(-5, `L'agent a accès à ${readsSi} sources de la Forge.`, 'Limiter les outils à ceux dont il a besoin.');

  // Écritures.
  if (writes) {
    if (spec.confirmWrites) add(-10, `L'agent peut modifier des données (${writes} accès en écriture), avec confirmation de l'utilisateur.`);
    else add(-30, `L'agent peut modifier des données SANS confirmation de l'utilisateur (${writes} accès en écriture).`, 'Exiger la confirmation avant chaque écriture.');
  }

  // Compte utilisé.
  if (forgeAccount) add(-10, `${forgeAccount} service(s) interrogé(s) avec le compte de la Forge : mêmes droits pour tous les utilisateurs.`, "Préférer un connecteur qui agit avec les droits de l'utilisateur.");

  // Contenu non sûr et sortie : recherche web.
  if (native.webSearch) {
    add(-15, "Recherche web : l'agent lit des pages non maîtrisées (risque d'instructions cachées).", 'Couper la recherche web si elle n\'est pas indispensable.');
    if (personal || writes) add(-20, 'Combinaison dangereuse : contenu du web + données internes ou écriture dans le même agent.', 'Séparer en deux agents, ou couper la recherche web.');
  }
  if (native.codeInterpreter) add(-5, "Interpréteur de code : le modèle exécute du code chez le fournisseur (sans accès à vos systèmes).");

  // Modèle.
  const model = spec.model ?? agentModel(spec, getLiteLlmSettings().defaultModel) ?? opts.model ?? null;
  if (!studioSettings().trustedModels.length) add(-10, "Aucun modèle n'est désigné « de confiance » par l'administration.", 'Demander à l\'administration de désigner les modèles couverts par un contrat.');
  else if (model && !isTrustedModel(model)) add(-25, `Le modèle « ${model} » n'est pas désigné « de confiance ».`, 'Choisir un modèle de confiance pour cet agent.');

  // Audience.
  if (opts.audience === 'shared') add(-5, "L'agent est partagé avec d'autres personnes.");
  if (opts.audience === 'public') add(-10, "L'agent est publié au catalogue.");

  // Garde-fous en place.
  if (spec.limits.maxToolCallsPerTurn && spec.limits.maxToolCallsPerTurn <= 4) add(5, "Nombre d'appels d'outils par réponse limité.");
  if (!spec.tools.length && !native.webSearch) add(5, "L'agent n'a accès à aucune donnée de la Forge.");

  const score = Math.max(0, Math.min(100, 100 + factors.reduce((n, f) => n + f.points, 0)));
  const level = score >= 70 ? 'green' : score >= 40 ? 'orange' : 'red';
  return { score, level, factors, publishable: score >= studioSettings().minPublishScore };
}
