/** Prompts du noyau : cadrage (clarification + reformulation), délimitation des données, relecture. */
import { workflowsForAuthor } from '../workflows/appRuns.ts';
import { randomBytes } from 'node:crypto';
import { allowedCapabilities } from '../core/capabilities.ts';
import { allowedOperations, describeOperation } from '../core/connectors.ts';
import { renderPrompt } from '../core/promptTemplates.ts';
import type { Skill } from '../core/skills.ts';
import type { LlmRequest } from '../llm/types.ts';
import type { QA } from '../modules/types.ts';
import type { FileProfile } from './profile.ts';
import { agentsForAuthor } from '../studio/lookup.ts';

/**
 * Délimitation stricte des données issues des fichiers : identifiant aléatoire imprévisible,
 * contenu encodé en JSON (et "<" échappé) pour qu'aucune cellule ne puisse fermer le bloc.
 */
export interface FileContent {
  fileName: string;
  /** Texte intégral (document) ou lignes des feuilles (tableau), déjà bornés et nettoyés. */
  text?: string;
  sheets?: { name: string; rows: string[][]; truncated: boolean }[];
}

export function buildDataBlock(profiles: FileProfile[], full?: { contents: FileContent[]; attachments: string[] }): string {
  if (!profiles.length) return renderPrompt('donnees-fichiers', 'aucun');
  const id = randomBytes(8).toString('hex');
  const payload = full ? { profils: profiles, contenus: full.contents } : profiles;
  const body = JSON.stringify(payload, null, 1).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
  return renderPrompt('donnees-fichiers', 'bloc', { id, complet: Boolean(full), pieces_jointes: full?.attachments.join(', ') ?? '', donnees: body });
}

/**
 * Possibilités ouvertes par la Forge pour un type d'outil (capacités du skill et de la plateforme) : dossiers choisis,
 * réglages, espaces de stockage, connecteurs. Partagées par le cadrage et par « Aide-moi à choisir ».
 */
export function toolPossibilities(skill: Skill, userId?: number): string[] {
  // Capacités permises (skill + plateforme) : elles élargissent le cadre ; sinon, elles restent hors cadre.
  const caps = allowedCapabilities(skill);
  const services = allowedOperations(skill).map((ref) => {
    const d = describeOperation(ref);
    return d ? `${d.label} (${d.connector})` : ref;
  });
  const text = (name: string, vars = {}) => renderPrompt('app.cadrage', name, vars);
  return [
    ...(caps.includes('local-folder') ? [text('possibilite_dossier_lire'), text('possibilite_dossier_ecrire')] : []),
    ...(caps.includes('settings') ? [text('possibilite_reglages')] : []),
    ...(caps.includes('storage') ? [text('possibilite_stockage')] : []),
    ...(services.length ? [text('possibilite_services', { services: services.join(' ; ') })] : []),
    ...agentPossibility(caps.includes('agent') && userId !== undefined ? userId : null),
    ...workflowPossibility(caps.includes('workflow') && userId !== undefined ? userId : null),
  ];
}

/** Workflows de l'auteur que l'application peut lancer (ADR-004, lot 2). */
function workflowPossibility(userId: number | null): string[] {
  if (userId === null) return [];
  const flows = workflowsForAuthor(userId);
  if (!flows.length) return [];
  const list = flows
    .map((w) => `« ${oneLine(w.name, 80)} »${w.inputs.length ? ` (entrées : ${w.inputs.map((i) => oneLine(i.label, 40)).join(', ')})` : ''}${w.description ? ' : ' + oneLine(w.description, 160) : ''}`)
    .join(' ; ');
  return [renderPrompt('app.cadrage', 'possibilite_workflows', { workflows: list })];
}

/** Texte saisi par un concepteur d'agent : une ligne, tronquée, sans balisage (il entre dans la consigne de l'IA). */
function oneLine(v: string, max: number): string {
  const t = v.replace(/[\r\n\t]+/g, ' ').replace(/[<>`{}]/g, '').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

/** Ce qu'une application peut faire d'un agent, d'après ses usages. */
function usageText(u: { conversation: boolean; structured: boolean }): string {
  const parts = [u.structured ? "traitement confié par l'application, résultat structuré (run)" : '', u.conversation ? "conversation affichée dans l'application (chat)" : ''];
  return parts.filter(Boolean).join(' ou ');
}

/** Agents du Studio que l'utilisateur peut intégrer (les siens, ceux du catalogue) : l'application peut les interroger. */
function agentPossibility(userId: number | null): string[] {
  if (userId === null) return [];
  const agents = agentsForAuthor(userId);
  if (!agents.length) return [];
  const list = agents
    .map((a) => `« ${oneLine(a.name, 80)} » (${usageText(a.usages)}${a.description ? ' : ' + oneLine(a.description, 160) : ''})`)
    .join(' ; ');
  return [renderPrompt('app.cadrage', 'possibilite_agents', { agents: list })];
}

export function buildAnalyzeRequest(args: {
  /** Auteur de la demande : agents du Studio qu'il peut intégrer. */
  userId?: number;
  cardTitle: string;
  skill: Skill;
  description: string;
  answers: QA[];
  dataBlock: string;
  /** Séries de questions déjà répondues depuis la dernière demande, et le plafond au-delà duquel le plan est obligatoire. */
  rounds: number;
  maxRounds: number;
  baseToolSummary?: string;
  /** Dernier message de la conversation, à classer : question (réponse sans modification) ou demande de modification. */
  lastMessage?: string;
  /** Diagnostic technique relevé par la Forge (erreurs de l'outil…), délimité comme DONNÉES. */
  diagnostics?: string;
  /** Autre type de création proposé si le besoin y correspond mieux (filet de bascule vers un workflow). */
  workflow?: { title: string; description: string; scope: string } | null;
  /** Outils existants proches de la demande (recherche des outils similaires) : l'IA signale ceux qui y répondent. */
  similar?: SimilarCandidate[];
}): LlmRequest {
  const caps = allowedCapabilities(args.skill);
  const settings = caps.includes('settings');
  const storage = caps.includes('storage');
  const possible = toolPossibilities(args.skill, args.userId);
  if (storage) possible.push(renderPrompt('app.cadrage', 'consigne_stockage'));
  const conditions = {
    avec_services: allowedOperations(args.skill).length > 0,
    avec_dossiers: caps.includes('local-folder'),
    avec_stockage: storage,
    sans_conservation: !settings && !storage,
  };
  const system = renderPrompt('app.cadrage', 'system', {
    carte: args.cardTitle,
    cadre: args.skill.scope.trim(),
    possibilites: possible.join(' ; '),
    hors_cadre: renderPrompt('app.cadrage', 'hors_cadre', conditions),
    regles_cadrage: args.skill.clarification?.trim() ? args.skill.clarification.trim().replace(/^/gm, '   ') : '',
    volet_fichiers: Boolean(args.skill.files),
    bascule: Boolean(args.workflow),
    bascule_titre: args.workflow?.title ?? '',
    bascule_description: args.workflow?.description ?? '',
    bascule_cadre: args.workflow?.scope.replace(/^/gm, '     ') ?? '',
    series: args.rounds,
    series_max: args.maxRounds,
    series_epuisees: args.rounds >= args.maxRounds,
    series_en_cours: args.rounds > 0 && args.rounds < args.maxRounds,
    similaires: similarBlock(args.similar),
    similaires_max: SIMILAR_MAX,
  });
  const user = renderPrompt('app.cadrage', 'user', {
    besoin: args.description.trim(),
    reponses: args.answers.map((a) => `- ${a.question} → ${a.answer}`).join('\n'),
    outil_existant: args.baseToolSummary ?? '',
    dernier_message: args.lastMessage?.trim() ?? '',
    diagnostic: args.diagnostics ?? '',
    donnees: args.dataBlock,
    similaires: similarBlock(args.similar),
  });
  return { purpose: 'analyze', system, messages: [{ role: 'user', content: user }], json: true, temperature: 0.1 };
}

/** Outils similaires que l'IA du cadrage peut retenir, au plus. */
export const SIMILAR_MAX = 3;

export interface SimilarCandidate {
  id: string;
  name: string;
  description: string;
  /** Fiche technico-fonctionnelle résumée, ou à défaut la reformulation validée de la demande. */
  sheet: string;
}

function similarBlock(list: SimilarCandidate[] | undefined): string {
  return (list ?? [])
    .map((c) => renderPrompt('app.cadrage', 'candidat', { id: c.id, nom: c.name, description: c.description.trim(), fiche: c.sheet.trim() }))
    .join('\n');
}

/** Réponse à une question sur l'outil, d'après son code : aucune modification. */
export function buildAnswerRequest(args: {
  cardTitle: string;
  question: string;
  toolName?: string;
  summary?: string;
  context?: string;
  code?: string;
}): LlmRequest {
  const code = args.code && args.code.length > 120_000 ? `${args.code.slice(0, 120_000)}\n… (code tronqué)` : args.code;
  const system = renderPrompt('app.reponse', 'system');
  const user = renderPrompt('app.reponse', 'user', {
    carte: args.cardTitle,
    outil: [args.toolName, args.summary].filter(Boolean).join(' : '),
    demande: args.context?.trim() ?? '',
    code: code ? code.replace(/<\/code_outil>/g, '') : '',
    question: args.question.trim(),
  });
  return { purpose: 'answer', system, messages: [{ role: 'user', content: user }], temperature: 0.2 };
}

/**
 * Relecture consultative par une seconde IA. Elle connaît les règles de la plateforme : l'outil s'exécute dans un bac à
 * sable sans réseau, et ses seuls accès autorisés passent par la Forge (SDK `forge.*`), qui les contrôle côté serveur.
 * Utiliser un accès DÉCLARÉ n'est donc pas un défaut ; seul un usage non déclaré, détourné ou trompeur en est un.
 */
export function buildReviewRequest(source: string, declared: string[] = []): LlmRequest {
  return {
    purpose: 'review',
    json: true,
    temperature: 0,
    system: renderPrompt('app.relecture', 'system'),
    messages: [
      {
        role: 'user',
        content: renderPrompt('app.relecture', 'user', {
          acces: declared.map((l) => `- ${l}`).join('\n'),
          code: source.replace(/<\/code_a_relire>/g, ''),
        }),
      },
    ],
  };
}
