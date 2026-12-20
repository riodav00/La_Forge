/**
 * Fiche d'un agent (ADR-003) : décrite en DONNÉES, jamais en code, vérifiée par la Forge sans IA, versionnée.
 *
 * Le modèle raisonne avec ses outils natifs (lecture de documents, interpréteur de code chez le fournisseur) ; la Forge
 * exécute elle-même les outils qui touchent au SI (connecteurs, espaces de stockage) après avoir revalidé chaque appel.
 */
import { z } from 'zod';
import { findOperation, OPERATION_REF, connectorUsableBy } from '../core/connectors.ts';
import { connectorAvailability } from '../core/connectors.ts';
import { toolStores } from '../workflows/toolStores.ts';
import { canEdit, canView, isUsable } from '../catalog/access.ts';
import type { User } from '../core/auth.ts';
import { studioSettings } from './settings.ts';
import { forgeHas, getRouting, hasCodeInterpreter } from '../llm/routing.ts';
import { mcpAvailability, mcpServer } from '../mcp/store.ts';

const ID = /^[a-z][a-z0-9_-]{0,31}$/;

export const AgentToolSchema = z.discriminatedUnion('kind', [
  /** Opération du catalogue des connecteurs, appelée par la passerelle (droits de l'utilisateur ou compte de la Forge). */
  z.object({ kind: z.literal('connector'), operation: z.string().regex(OPERATION_REF, 'opération attendue sous la forme "connecteur.operation"') }).strict(),
  /** Outil d'un serveur MCP enregistré et revu par l'administration (« serveur/outil »), appelé par la Forge. */
  z.object({ kind: z.literal('mcp'), tool: z.string().regex(/^[a-z][a-z0-9-]{1,31}\/[A-Za-z0-9_.-]{1,64}$/, 'outil attendu sous la forme "serveur/outil"') }).strict(),
  /** Espace de stockage d'une application : lecture, ou lecture et écriture (écritures confirmées par l'utilisateur). */
  z
    .object({
      kind: z.literal('store'),
      tool: z.string().min(1).max(64),
      store: z.string().regex(ID),
      access: z.enum(['read', 'read_write']),
    })
    .strict(),
]);
export type AgentTool = z.infer<typeof AgentToolSchema>;

// ------------------------------------------------------------------ Forme du résultat structuré

/** Types simples d'un champ du résultat. */
export const SCALAR_TYPES = ['string', 'number', 'boolean', 'string[]'] as const;
export type ScalarType = (typeof SCALAR_TYPES)[number];
/** Sous-champs d'un objet : types simples seulement (un seul niveau d'imbrication). */
export type ObjectShape = Record<string, ScalarType>;
/**
 * Type d'un champ : simple, objet ({ ville: "string" }) ou liste d'objets ([{ taux: "number", montant: "number" }]).
 * Un seul niveau d'imbrication : de quoi rendre une facture et ses lignes de TVA, lisibles ensuite par leurs champs
 * (steps.extraction.tva.0.montant) comme la réponse d'un connecteur.
 */
export type FieldType = ScalarType | ObjectShape | [ObjectShape];
export type OutputShape = Record<string, FieldType>;

const FIELD_NAME = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,40}$/, 'nom de champ : lettres, chiffres et _, sans espace');
const ObjectShapeSchema = z
  .record(FIELD_NAME, z.enum(SCALAR_TYPES))
  .refine((o) => Object.keys(o).length > 0, 'un objet a au moins un champ')
  .refine((o) => Object.keys(o).length <= 30, '30 champs au plus par objet');
const FieldTypeSchema: z.ZodType<FieldType> = z.union([z.enum(SCALAR_TYPES), ObjectShapeSchema, z.tuple([ObjectShapeSchema])]);
export const OutputShapeSchema = z
  .record(FIELD_NAME, FieldTypeSchema)
  .refine((o) => Object.keys(o).length <= 40, '40 champs au plus');

/** « date (texte), tva (liste de { taux (nombre), montant (nombre) }) » : la forme en mots, pour les écrans et les consignes. */
export function shapeText(shape: OutputShape): string {
  const scalar: Record<ScalarType, string> = { string: 'texte', number: 'nombre', boolean: 'oui/non', 'string[]': 'liste de textes' };
  const obj = (o: ObjectShape) => `{ ${Object.entries(o).map(([k, t]) => `${k} (${scalar[t]})`).join(', ')} }`;
  return Object.entries(shape)
    .map(([k, t]) => `${k} (${typeof t === 'string' ? scalar[t] : Array.isArray(t) ? `liste de ${obj(t[0])}` : `objet ${obj(t)}`})`)
    .join(', ');
}

/** Chemins lisibles d'un résultat : « date », « tva », « tva.0.taux »… (références d'un workflow). */
export function shapePaths(shape: OutputShape): string[] {
  return Object.entries(shape).flatMap(([k, t]) =>
    typeof t === 'string' ? [k] : Array.isArray(t) ? [k, ...Object.keys(t[0]).map((x) => `${k}.0.${x}`)] : [k, ...Object.keys(t).map((x) => `${k}.${x}`)],
  );
}

/** Forme effective d'un résultat structuré : sans forme déclarée, la réponse arrive dans un champ « reponse ». */
export const effectiveShape = (shape: OutputShape | undefined): OutputShape => shape ?? { reponse: 'string' };

/**
 * Un chemin lu dans un résultat (« tva.0.montant », « tva.3 », « adresse.ville ») existe-t-il dans cette forme ?
 * Les positions de liste sont libres (0, 1, 2…). Sert à vérifier les workflows et à mesurer l'impact d'un changement.
 */
export function shapeHasPath(shape: OutputShape, path: string): boolean {
  const [field, second, third, ...rest] = path.split('.');
  const t = shape[field];
  if (t === undefined) return false;
  if (second === undefined) return true;
  const index = /^\d+$/.test(second);
  if (typeof t === 'string') return t === 'string[]' && index && third === undefined;
  if (Array.isArray(t)) return index && (third === undefined || (third in t[0] && !rest.length));
  return second in t && third === undefined;
}

/** Type lisible d'un champ à un chemin (pour comparer deux versions d'une forme). */
function typeAt(shape: OutputShape, path: string): string | null {
  const [field, , sub] = path.split('.');
  const t = shape[field];
  if (t === undefined) return null;
  if (typeof t === 'string') return path.includes('.') ? null : t;
  if (Array.isArray(t)) return sub === undefined ? 'liste' : (t[0][sub] ?? null);
  const second = path.split('.')[1];
  return second === undefined ? 'objet' : (t[second] ?? null);
}

/** Ce qu'une nouvelle forme retire ou change de type, par rapport à l'ancienne (chemins de shapePaths). */
export function compareShapes(before: OutputShape, after: OutputShape): { removed: string[]; retyped: { path: string; from: string; to: string }[]; added: string[] } {
  const old = shapePaths(before);
  const now = shapePaths(after);
  const removed = old.filter((p) => !now.includes(p));
  const retyped = old
    .filter((p) => now.includes(p))
    .map((p) => ({ path: p, from: typeAt(before, p) ?? '', to: typeAt(after, p) ?? '' }))
    .filter((x) => x.from !== x.to);
  return { removed, retyped, added: now.filter((p) => !old.includes(p)) };
}

/** Usages d'un agent, cumulables : conversation avec une personne, résultat structuré pour une application. */
export interface AgentUsages {
  conversation: boolean;
  structured: boolean;
}

/**
 * Usages d'une fiche enregistrée, y compris d'avant leur introduction (champ « mode » : « task » = résultat structuré
 * seul, sinon conversation seule).
 */
export function usagesOf(raw: { usages?: Partial<AgentUsages>; mode?: unknown }): AgentUsages {
  if (raw.usages && typeof raw.usages === 'object') return { conversation: raw.usages.conversation === true, structured: raw.usages.structured === true };
  return raw.mode === 'task' ? { conversation: false, structured: true } : { conversation: true, structured: false };
}

const UsagesSchema = z.object({ conversation: z.boolean(), structured: z.boolean() }).strict();

const AgentSpecObject = z
  .object({
    name: z.string().trim().min(1).max(80),
    description: z.string().trim().max(400).default(''),
    /**
     * Usages, cumulables : « conversation » (une personne dialogue avec l'agent : essai, fenêtre dans une application)
     * et « structured » (une application lui confie des paramètres et des documents, et reçoit un résultat JSON de la
     * forme « output »). C'est l'appel qui choisit le format, dans la limite des usages ouverts.
     */
    usages: UsagesSchema.default({ conversation: true, structured: false }),
    /** Consignes du concepteur : une section bornée de la consigne système, jamais à la place de celle de la plateforme. */
    instructions: z.string().trim().min(1).max(8000),
    /** Compléments propres à un usage (ex. « en conversation, cite le fichier concerné »), ajoutés aux consignes. */
    notes: z
      .object({ conversation: z.string().trim().max(2000).optional(), structured: z.string().trim().max(2000).optional() })
      .strict()
      .default({}),
    /** Message d'accueil affiché à l'ouverture de la conversation. */
    welcome: z.string().trim().max(400).optional(),
    /** Questions proposées en un clic à l'ouverture (au plus 4). */
    starters: z.array(z.string().trim().min(1).max(120)).max(4).default([]),
    /** Outils de la Forge (exécutés par la Forge). */
    tools: z.array(AgentToolSchema).max(12).default([]),
    /** Outils natifs du modèle (exécutés chez le fournisseur, dans la limite de ce que permet l'administration). */
    native: z.object({ documents: z.boolean().default(true), codeInterpreter: z.boolean().default(false), webSearch: z.boolean().default(false) }).default({}),
    /** Résultat structuré : forme du résultat (objet JSON, champs simples). */
    output: OutputShapeSchema.optional(),
    /** Modèle imposé (sinon celui de l'utilisateur). */
    model: z.string().trim().max(120).optional(),
    limits: z
      .object({
        maxToolCallsPerTurn: z.number().int().min(1).max(50).optional(),
        maxTurnsPerConversation: z.number().int().min(1).max(500).optional(),
        maxOutputTokens: z.number().int().min(256).max(64_000).optional(),
      })
      .default({}),
    /** Écritures sans confirmation de l'utilisateur : jamais par défaut ; baisse fortement le score de confiance. */
    confirmWrites: z.boolean().default(true),
  })
  .strict()
  .refine((s) => s.usages.conversation || s.usages.structured, { message: 'Choisissez au moins un usage : conversation ou résultat structuré.', path: ['usages'] });

/** Fiche d'un agent ; une fiche d'avant les usages (champ « mode ») est convertie à la lecture. */
export const AgentSpecSchema = z.preprocess((raw) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !('mode' in raw)) return raw;
  const { mode, ...rest } = raw as Record<string, unknown>;
  return 'usages' in rest ? rest : { ...rest, usages: usagesOf({ mode }) };
}, AgentSpecObject);
export type AgentSpec = z.infer<typeof AgentSpecObject>;

export interface SpecIssue {
  level: 'error' | 'warning';
  message: string;
}

/** Plafonds effectifs : les plus bas de l'agent et de la plateforme. */
export function effectiveLimits(spec: AgentSpec) {
  const p = studioSettings().limits;
  return {
    maxToolCallsPerTurn: Math.min(spec.limits.maxToolCallsPerTurn ?? p.maxToolCallsPerTurn, p.maxToolCallsPerTurn),
    maxTurnsPerConversation: Math.min(spec.limits.maxTurnsPerConversation ?? p.maxTurnsPerConversation, p.maxTurnsPerConversation),
    maxOutputTokens: Math.min(spec.limits.maxOutputTokens ?? p.maxOutputTokens, p.maxOutputTokens),
    perUserPerDayUsd: p.perUserPerDayUsd,
  };
}

/** Outils natifs effectivement ouverts : ceux de la fiche, si l'administration les permet. */
export function effectiveNative(spec: AgentSpec) {
  const p = studioSettings().native;
  return { documents: spec.native.documents && p.documents, codeInterpreter: spec.native.codeInterpreter && p.codeInterpreter, webSearch: spec.native.webSearch && p.webSearch };
}

/**
 * Vérification déterministe d'une fiche, pour son auteur : outils existants et permis, espaces accessibles avec les
 * droits demandés, combinaisons signalées. Erreurs = l'agent ne répond pas ; avertissements = affichés.
 */
export function verifySpec(spec: AgentSpec, owner: User): SpecIssue[] {
  const issues: SpecIssue[] = [];
  const err = (message: string) => issues.push({ level: 'error', message });
  const warn = (message: string) => issues.push({ level: 'warning', message });
  const seen = new Set<string>();
  // Modèle imposé : il doit rester sur la clé de la Forge, et savoir faire ce que demande l'agent.
  if (spec.model) {
    if (!forgeHas(spec.model)) err(`Le modèle imposé « ${spec.model} » n'est plus disponible : videz le champ pour laisser la Forge choisir.`);
    else if (effectiveNative(spec).codeInterpreter && getRouting().models.some((m) => m.model === spec.model) && !hasCodeInterpreter(spec.model))
      warn(`Le modèle imposé « ${spec.model} » n'est pas déclaré avec l'interpréteur de code : l'agent risque de ne produire aucun fichier.`);
  }
  for (const t of spec.tools) {
    const key = t.kind === 'connector' ? t.operation : t.kind === 'mcp' ? `mcp:${t.tool}` : `${t.tool}/${t.store}`;
    if (seen.has(key)) err(`Outil en double : ${key}`);
    seen.add(key);
    if (t.kind === 'connector') {
      const found = findOperation(t.operation);
      if (!found) {
        err(`Opération « ${t.operation} » absente du catalogue des connecteurs`);
        continue;
      }
      const avail = connectorAvailability(found.connector);
      if (!avail.available) warn(`« ${found.connector.name} » indisponible : ${avail.reason ?? 'coupé'}`);
      // Portée du connecteur (« usableBy », ou l'ancien champ « skills ») : « agents » ouvre le connecteur aux agents.
      if (!connectorUsableBy(found.connector, 'agents')) err(`Le connecteur « ${found.connector.name} » n'est pas ouvert aux agents`);
    } else if (t.kind === 'mcp') {
      const [sid, name] = t.tool.split('/');
      const s = mcpServer(sid);
      const tool = s?.tools.find((x) => x.name === name);
      if (!s || !tool) err(`Outil MCP « ${t.tool} » inconnu`);
      else if (!tool.enabled) err(`L'outil « ${tool.label} » de « ${s.name} » n'est pas ouvert par l'administration`);
      else {
        const avail = mcpAvailability(s);
        if (!avail.available) warn(`« ${s.name} » indisponible : ${avail.reason ?? 'coupé'}`);
        if (tool.drift) warn(`L'outil « ${tool.label} » de « ${s.name} » a changé depuis sa revue : fermé jusqu'à une nouvelle revue par l'administration`);
      }
    } else {
      const found = toolStores(t.tool);
      if (!found || !canView(found.tool, owner)) {
        err(`Application « ${t.tool} » introuvable`);
        continue;
      }
      if (!isUsable(found.tool)) warn(`L'application « ${found.tool.name} » est indisponible (quarantaine ou retrait)`);
      const s = found.stores.find((x) => x.id === t.store);
      if (!s) {
        err(`L'application « ${found.tool.name} » ne déclare pas l'espace « ${t.store} »`);
        continue;
      }
      if (t.access === 'read_write' && s.scope === 'shared' && s.edit !== 'users' && !canEdit(found.tool, owner))
        err(`Espace « ${s.label} » : seul le concepteur de « ${found.tool.name} » peut le modifier`);
    }
  }
  if (spec.usages.structured && !spec.output) warn('Résultat structuré sans forme de résultat : la réponse sera rendue dans un champ « reponse ».');
  if (!spec.usages.conversation && (spec.welcome || spec.starters.length || spec.notes.conversation))
    warn("L'accueil, les questions proposées et le complément de conversation ne servent qu'à l'usage « conversation ».");
  const asked = spec.native;
  const allowed = studioSettings().native;
  if (asked.codeInterpreter && !allowed.codeInterpreter) warn("L'interpréteur de code n'est pas ouvert par l'administration : il ne sera pas proposé au modèle.");
  if (asked.webSearch && !allowed.webSearch) warn("La recherche web n'est pas ouverte par l'administration : elle ne sera pas proposée au modèle.");
  if (asked.documents && !allowed.documents) warn("La lecture des documents par le modèle n'est pas ouverte par l'administration.");
  return issues;
}

export function parseSpec(raw: unknown): AgentSpec {
  return AgentSpecSchema.parse(raw);
}
