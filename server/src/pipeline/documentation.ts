/**
 * Documentation fonctionnelle d'un outil (utilisation et paramétrages), rédigée par l'IA au moment de la publication
 * puis relue par le concepteur. Elle est lisible par tous ceux qui peuvent ouvrir l'outil : l'IA ne reçoit donc que
 * le code, la demande validée et les capacités déclarées, jamais les fichiers d'exemple ni le contenu des espaces.
 */
import type { Capabilities } from '../core/capabilities.ts';
import { describeOperation } from '../core/connectors.ts';
import { renderPrompt } from '../core/promptTemplates.ts';
import type { LlmRequest } from '../llm/types.ts';
import { agentBrief, agentNeeds } from '../studio/lookup.ts';

/** Plan imposé, dans l'ordre (titres de niveau 2). */
export const DOC_SECTIONS = [
  'À quoi sert cet outil',
  'Avant de commencer',
  'Utilisation pas à pas',
  'Paramétrages',
  'Données conservées et confidentialité',
  'Messages et problèmes courants',
] as const;
export const NEWS_SECTION = 'Nouveautés de cette version';

/** Taille maximale d'une documentation (caractères). */
export const DOC_MAX_CHARS = 40_000;
const CODE_MAX_CHARS = 120_000;

export interface DocContext {
  toolName: string;
  toolDescription?: string;
  cardTitle: string;
  /** Reformulation validée (plan) et demande à l'origine de l'outil. */
  summary?: string;
  request?: string;
  version: number;
  code?: string;
  capabilities: Capabilities;
  /** Documentation de la version précédente : même texte d'une version à l'autre, et section « Nouveautés ». */
  previous?: { version: number; markdown: string };
}

/** Capacités déclarées, en langage courant (ce que l'utilisateur verra et devra faire). Textes : prompts/app.documentation.yaml. */
export function describeForDoc(c: Capabilities): string[] {
  const text = (name: string, vars = {}) => renderPrompt('app.documentation', name, vars);
  return [
    ...c.slots.map((s) => text('acces_dossier', { libelle: s.label, lecture: s.access === 'read', extensions: s.accept?.join(', ') ?? '' })),
    ...(c.settings ? [text('acces_reglages')] : []),
    ...(c.print ? [text('acces_impression')] : []),
    ...(c.dialogs ? [text('acces_messages')] : []),
    ...(c.agents ?? []).map((id) => {
      const a = agentBrief(id);
      const n = agentNeeds([id])[0];
      const acces = n
        ? [
            ...n.operations.map((o) => `« ${o.label} » (${o.connector}, ${o.effect === 'read' ? 'lecture' : 'modification confirmée par l’utilisateur'}${o.userAuthorization ? ', avec le compte de l’utilisateur' : ''})`),
            ...n.stores.map((st) => `l'espace « ${st.label} » de l'application « ${st.toolName} » (${st.access === 'read' ? 'lecture' : 'lecture et modification confirmée par l’utilisateur'})`),
          ].join(' ; ')
        : '';
      return text('acces_agent', { agent_nom: a ? a.name.replace(/[\r\n]+/g, ' ').slice(0, 80) : id, agent_conversation: a ? a.usages.conversation : true, agent_structure: a ? a.usages.structured : false, agent_acces: acces });
    }),
    ...(c.stores ?? []).map((s) =>
      text('acces_espace', {
        libelle: s.label,
        type_donnees: s.type === 'data',
        personnel: s.scope === 'user',
        modifiable_par_tous: s.edit === 'users',
        a_remplir: Boolean(s.required),
        donnees_personnelles: Boolean(s.personal),
        contenu: s.description ? s.description.replace(/[.\s]+$/, '') : '',
      }),
    ),
    ...(c.connectors ?? []).map((ref) => {
      const d = describeOperation(ref);
      if (!d) return text('acces_operation_inconnue', { operation: ref });
      return text('acces_operation', {
        connecteur: d.connector,
        fournisseur: d.provider ?? '',
        libelle: d.label,
        detail: d.description ?? '',
        lecture_seule: d.effect === 'read',
        autorisation: Boolean(d.userAuthorization),
      });
    }),
  ];
}

const SYSTEM = () =>
  renderPrompt('app.documentation', 'system', {
    sections: DOC_SECTIONS.map((s) => `## ${s}`).join('\n'),
    nouveautes: NEWS_SECTION,
  });

function context(c: DocContext): string {
  const code = c.code && c.code.length > CODE_MAX_CHARS ? `${c.code.slice(0, CODE_MAX_CHARS)}\n… (code tronqué)` : c.code;
  return renderPrompt('app.documentation', 'contexte', {
    nom: c.toolName,
    type: c.cardTitle,
    version: c.version,
    description: c.toolDescription ?? '',
    resume: c.summary?.trim() ?? '',
    demande: c.request ? c.request.trim().slice(0, 8000).replace(/<\/demande>/g, '') : '',
    acces: describeForDoc(c.capabilities)
      .map((l) => `- ${l}`)
      .join('\n'),
    code: code ? code.replace(/<\/code_outil>/g, '') : '',
    ancienne_version: c.previous?.version ?? '',
    ancienne_doc: c.previous ? c.previous.markdown.replace(/<\/ancienne_documentation>/g, '') : '',
  });
}

const missingText = (missing?: string[]) => (missing ?? []).map((m) => `« ${m} »`).join(', ');

/** Première rédaction ; `missing` : sections absentes d'un essai précédent (nouvel essai). */
export function buildDocRequest(c: DocContext, missing?: string[]): LlmRequest {
  const content = renderPrompt('app.documentation', 'redaction', { contexte: context(c), mise_a_jour: Boolean(c.previous), version: c.version, manquantes: missingText(missing) });
  return { purpose: 'doc', system: SYSTEM(), messages: [{ role: 'user', content }], temperature: 0.2, maxOutputTokens: 12000 };
}

/** Modification demandée par le concepteur sur une documentation déjà rédigée (le code de l'outil ne change pas). */
export function buildDocRevisionRequest(c: DocContext, current: string, instruction: string, missing?: string[]): LlmRequest {
  const content = renderPrompt('app.documentation', 'revision', {
    contexte: context(c),
    actuelle: current.replace(/<\/documentation>/g, ''),
    modification: instruction.trim(),
    manquantes: missingText(missing),
  });
  return { purpose: 'doc', system: SYSTEM(), messages: [{ role: 'user', content }], temperature: 0.2, maxOutputTokens: 12000 };
}

const norm = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/gi, ' ')
    .trim()
    .toLowerCase();

/** Nettoie la réponse (bloc ```markdown éventuel) et liste les sections imposées absentes. */
export function checkDoc(raw: string): { markdown: string; missing: string[]; tooLong: boolean } {
  let markdown = raw.trim();
  const fenced = markdown.match(/^```(?:markdown|md)?\s*\n([\s\S]*?)\n```$/i);
  if (fenced) markdown = fenced[1].trim();
  const titles = new Set([...markdown.matchAll(/^#{2,3}\s+(.+?)\s*#*\s*$/gm)].map((m) => norm(m[1])));
  const missing = DOC_SECTIONS.filter((s) => ![...titles].some((t) => t.startsWith(norm(s))));
  return { markdown, missing, tooLong: markdown.length > DOC_MAX_CHARS };
}

/** Nombre de mots (compteur d'avancement). */
export function wordCount(text: string): number {
  return text.match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu)?.length ?? 0;
}
