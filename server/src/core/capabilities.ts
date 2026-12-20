/**
 * Capacités d'un outil (ADR-001, niveau N1) : ce que l'outil DÉCLARE avoir besoin de faire hors de son iframe.
 *
 * - Un manifeste déclare des EMPLACEMENTS (« slots »), jamais des valeurs : pas de chemin, pas d'adresse.
 *   L'utilisateur relie lui-même chaque emplacement à un dossier, à l'exécution, sur son poste.
 * - L'outil ne touche à rien lui-même : il appelle le SDK embarqué (objet global `forge`), qui transmet la demande
 *   à l'hôte (l'interface de la Forge). L'hôte vérifie la demande contre la déclaration lue CÔTÉ SERVEUR.
 * - Sans hôte (outil téléchargé, navigateur sans accès aux dossiers), le SDK se replie sur le choix de fichiers
 *   et le téléchargement : l'outil fonctionne toujours, sans aucun accès supplémentaire.
 *
 * Types d'emplacements disponibles : « local-folder » (dossier du poste ou lecteur réseau monté).
 * Connecteurs : opérations du catalogue (core/connectors.ts), appelées par la passerelle côté serveur.
 * Impression (« print ») : la Forge ouvre l'impression du navigateur à CET outil (bac à sable avec allow-modals).
 * Messages (« dialogs ») : forge.confirm / forge.notify, affichés par la Forge au nom de l'outil (jamais alert/confirm/prompt).
 * Espaces de stockage (« stores ») : données (enregistrements JSON) ou fichiers conservés par la Forge, propres à chaque
 * utilisateur (« user ») ou communs à tous ceux qui utilisent l'outil (« shared ») ; voir storage/stores.ts.
 */
import { parse } from 'parse5';
import { z } from 'zod';
import { getAppConfig } from './config.ts';
import { json, one, run } from './db.ts';
import { sha256 } from './dependencies.ts';
import type { Skill } from './skills.ts';

/** Capacités qu'un skill (et la plateforme) peut autoriser. */
export const CAPABILITY_KINDS = ['local-folder', 'settings', 'connector', 'print', 'dialogs', 'storage', 'agent', 'workflow'] as const;
export type CapabilityKind = (typeof CAPABILITY_KINDS)[number];

export const CAPABILITY_LABELS: Record<CapabilityKind, string> = {
  'local-folder': 'dossiers choisis par l\'utilisateur',
  settings: 'réglages conservés par la Forge',
  connector: 'connecteurs du catalogue (API interrogées par la Forge)',
  print: "impression par le navigateur",
  dialogs: 'messages et questions affichés par la Forge',
  storage: 'espaces de stockage conservés par la Forge (données et fichiers)',
  agent: 'agents IA (conversation affichée par la Forge, tâches)',
  workflow: 'workflows lancés par l\'application (avec les droits de son utilisateur)',
};

/** Capacités sans interrupteur général : sans accès à des données, elles ne dépendent que du skill. */
const ALWAYS_PERMITTED: readonly CapabilityKind[] = ['print', 'dialogs'];

/** Extensions que l'hôte accepte d'ÉCRIRE dans un dossier (jamais d'exécutable, de script ni de page web) : mêmes règles pour les workflows. */
export { WRITE_EXTENSIONS } from '../workflows/plan.ts';
import { WRITE_EXTENSIONS } from '../workflows/plan.ts';
import { workflowSettings } from '../workflows/settings.ts';

const ext = z
  .string()
  .transform((s) => s.trim().toLowerCase())
  .pipe(z.string().regex(/^\.[a-z0-9]{1,8}$/, 'extension attendue sous la forme ".xlsx"'));

export const SlotSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/, 'identifiant en minuscules, sans espace (ex. "entree")'),
  kind: z.literal('local-folder'),
  label: z.string().trim().min(1).max(80),
  access: z.enum(['read', 'write']),
  accept: z.array(ext).max(20).optional(),
});

/**
 * Espace de stockage déclaré par l'outil. Portée « user » : un espace par utilisateur ; « shared » : un seul espace,
 * commun à tous ceux qui utilisent l'outil, modifiable par le concepteur seul (edit « owner ») ou par tous (« users »).
 */
export const StoreSchema = z
  .object({
    id: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/, 'identifiant en minuscules, sans espace (ex. "clients")'),
    type: z.enum(['data', 'files']),
    scope: z.enum(['user', 'shared']),
    edit: z.enum(['owner', 'users']).optional(),
    label: z.string().trim().min(1).max(80),
    /** Aide affichée à l'utilisateur et au concepteur (ce que contient l'espace, quoi y mettre). */
    description: z.string().trim().max(300).optional(),
    /** Fichiers : extensions acceptées (parmi celles que la Forge accepte d'enregistrer). */
    accept: z.array(ext).max(20).optional(),
    /** À remplir avant d'utiliser l'outil (ex. paramétrage) : signalé « à régler » tant qu'il est vide. */
    required: z.boolean().optional(),
    /** Contient des données personnelles (RGPD) : affiché dans le rapport de l'outil et à l'utilisateur. */
    personal: z.boolean().optional(),
  })
  .strict();

export const CapabilitiesSchema = z
  .object({
    slots: z.array(SlotSchema).max(6).default([]),
    settings: z.boolean().default(false),
    /** Opérations du catalogue des connecteurs, sous la forme « connecteur.operation ». */
    connectors: z
      .array(z.string().regex(/^[a-z][a-z0-9-]{1,31}\.[a-z][a-z0-9_-]{1,31}$/, 'opération attendue sous la forme "connecteur.operation"'))
      .max(10)
      .default([]),
    /** Impression par le navigateur (window.print) : seule capacité qui élargit le bac à sable (allow-modals). */
    print: z.boolean().optional(),
    /** Messages et questions (forge.notify, forge.confirm), affichés par la Forge. */
    dialogs: z.boolean().optional(),
    /** Espaces de stockage conservés par la Forge (forge.data, forge.store). */
    stores: z.array(StoreSchema).max(6).optional(),
    /** Agents du Studio utilisés par l'outil (forge.agent('id')), par leur identifiant (ADR-003). */
    agents: z.array(z.string().regex(/^[A-Za-z0-9_-]{6,40}$/, 'identifiant d\'agent invalide')).max(5).optional(),
    /** Workflows lancés par l'outil (forge.workflow('id')), par leur identifiant (ADR-004, lot 2). */
    workflows: z.array(z.string().regex(/^[A-Za-z0-9_-]{6,40}$/, 'identifiant de workflow invalide')).max(5).optional(),
  })
  .superRefine((c, ctx) => {
    if (c.agents && new Set(c.agents).size !== c.agents.length) ctx.addIssue({ code: 'custom', message: 'agents en double' });
    if (c.workflows && new Set(c.workflows).size !== c.workflows.length) ctx.addIssue({ code: 'custom', message: 'workflows en double' });
    if (new Set(c.connectors).size !== c.connectors.length) ctx.addIssue({ code: 'custom', message: 'opérations de connecteurs en double' });
    const ids = c.slots.map((s) => s.id);
    if (new Set(ids).size !== ids.length) ctx.addIssue({ code: 'custom', message: 'identifiants d\'emplacements en double' });
    for (const s of c.slots) {
      if (s.access !== 'write') continue;
      const bad = (s.accept ?? []).filter((e) => !WRITE_EXTENSIONS.includes(e));
      if (bad.length) ctx.addIssue({ code: 'custom', message: `extensions non autorisées en écriture : ${bad.join(', ')}` });
    }
    const stores = c.stores ?? [];
    if (new Set(stores.map((s) => s.id)).size !== stores.length) ctx.addIssue({ code: 'custom', message: "identifiants d'espaces de stockage en double" });
    for (const s of stores) {
      if (s.type === 'data' && s.accept?.length) ctx.addIssue({ code: 'custom', message: `espace « ${s.id} » : « accept » ne concerne que les espaces de fichiers` });
      if (s.scope === 'user' && s.edit) ctx.addIssue({ code: 'custom', message: `espace « ${s.id} » : « edit » ne concerne que les espaces communs (scope "shared")` });
      const bad = (s.accept ?? []).filter((e) => !WRITE_EXTENSIONS.includes(e));
      if (bad.length) ctx.addIssue({ code: 'custom', message: `espace « ${s.id} » : extensions non autorisées : ${bad.join(', ')}` });
    }
  });

export type Slot = z.infer<typeof SlotSchema>;
export type Store = z.infer<typeof StoreSchema>;
export type Capabilities = z.infer<typeof CapabilitiesSchema>;

export const NO_CAPABILITIES: Capabilities = { slots: [], settings: false, connectors: [] };

export function isEmpty(c: Capabilities | undefined | null): boolean {
  return !c || (!c.slots.length && !c.settings && !c.connectors?.length && !c.print && !c.dialogs && !c.stores?.length && !c.agents?.length && !c.workflows?.length);
}

/** Forme canonique (ordre des clés fixe) : sert à l'empreinte et à l'insertion dans l'outil. */
export function canonical(c: Capabilities): Capabilities {
  return {
    slots: c.slots.map((s) => ({ id: s.id, kind: s.kind, label: s.label, access: s.access, ...(s.accept?.length ? { accept: [...s.accept] } : {}) })),
    settings: c.settings,
    connectors: [...(c.connectors ?? [])].sort(),
    // Écrits seulement s'ils sont déclarés : la déclaration des outils antérieurs reste identique.
    ...(c.print ? { print: true } : {}),
    ...(c.dialogs ? { dialogs: true } : {}),
    ...(c.stores?.length ? { stores: c.stores.map(canonicalStore) } : {}),
    ...(c.agents?.length ? { agents: [...c.agents].sort() } : {}),
    ...(c.workflows?.length ? { workflows: [...c.workflows].sort() } : {}),
  };
}

function canonicalStore(s: Store): Store {
  return {
    id: s.id,
    type: s.type,
    scope: s.scope,
    ...(s.scope === 'shared' ? { edit: s.edit ?? 'owner' } : {}),
    label: s.label,
    ...(s.description ? { description: s.description } : {}),
    ...(s.type === 'files' && s.accept?.length ? { accept: [...s.accept] } : {}),
    ...(s.required ? { required: true } : {}),
    ...(s.personal ? { personal: true } : {}),
  };
}

/**
 * Empreinte des capacités : un contexte utilisateur est lié à une empreinte (changement = revalidation).
 * Sans connecteur, la liste est omise ; impression et messages ne comptent que s'ils sont déclarés : l'empreinte
 * des outils antérieurs à ces capacités reste la même (leurs dossiers mémorisés sont conservés).
 */
export function capabilitiesHash(c: Capabilities): string {
  const { connectors, ...rest } = canonical(c);
  return sha256(JSON.stringify(connectors.length ? { ...rest, connectors } : rest)).slice(0, 16);
}

/** Lecture tolérante de la déclaration proposée par le LLM. Erreur explicite si elle est mal formée. */
export function parseCapabilities(raw: unknown): Capabilities {
  if (raw === undefined || raw === null) return NO_CAPABILITIES;
  const r = CapabilitiesSchema.safeParse(raw);
  if (!r.success) throw new Error(`Déclaration des capacités invalide : ${r.error.issues.map((i) => `${i.path.join('.') || 'capabilities'} ${i.message}`).join(' ; ')}`);
  return canonical(r.data);
}

/** Kinds utilisés par une déclaration. */
export function usedKinds(c: Capabilities): CapabilityKind[] {
  const out = new Set<CapabilityKind>();
  for (const s of c.slots) out.add(s.kind);
  if (c.settings) out.add('settings');
  if (c.connectors?.length) out.add('connector');
  if (c.print) out.add('print');
  if (c.dialogs) out.add('dialogs');
  if (c.stores?.length) out.add('storage');
  if (c.agents?.length) out.add('agent');
  if (c.workflows?.length) out.add('workflow');
  return [...out];
}

// ------------------------------------------------------------------ Gouvernance : plateforme puis skill

export interface PlatformCapabilities {
  localFolders: boolean;
  settings: boolean;
  settingsMaxKb: number;
  connectors: boolean;
  /** Espaces de stockage des outils (données et fichiers conservés par la Forge). */
  storage: boolean;
  /** Taille maximale d'un fichier déposé dans un espace (Mo). */
  storageFileMaxMb: number;
  /** Volume maximal d'un espace commun (Mo, données et fichiers). */
  storageSharedMaxMb: number;
  /** Volume maximal d'un espace propre à un utilisateur, par outil et par espace (Mo). */
  storageUserMaxMb: number;
  /** Nombre maximal d'enregistrements par espace de données. */
  storageMaxRecords: number;
  /** Taille maximale d'un enregistrement (Ko). */
  storageRecordMaxKb: number;
}

export const STORAGE_DEFAULTS = { storage: false, storageFileMaxMb: 10, storageSharedMaxMb: 50, storageUserMaxMb: 20, storageMaxRecords: 10_000, storageRecordMaxKb: 256 };

/** Interrupteurs généraux : valeurs de config/app.yaml, remplacées par celles enregistrées dans la console d'administration. */
export function platformCapabilities(): PlatformCapabilities & { source: 'console' | 'app.yaml' } {
  const base: PlatformCapabilities = { localFolders: false, settings: false, settingsMaxKb: 64, connectors: false, ...STORAGE_DEFAULTS, ...getAppConfig().capabilities };
  const row = one<{ value: string }>("SELECT value FROM app_settings WHERE key = 'capabilities'");
  if (!row) return { ...base, source: 'app.yaml' };
  return { ...base, ...json.parse<Partial<PlatformCapabilities>>(row.value, {}), source: 'console' };
}

export function savePlatformCapabilities(p: PlatformCapabilities): void {
  run(
    "INSERT INTO app_settings (key, value) VALUES ('capabilities', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')",
    [JSON.stringify(p)],
  );
}

/** Retour aux valeurs de config/app.yaml. */
export function resetPlatformCapabilities(): void {
  run("DELETE FROM app_settings WHERE key = 'capabilities'");
}

/**
 * Capacités ouvertes par le skill : uniquement celles écrites dans sa version courante.
 * Une version enregistrée sans le champ (antérieure aux capacités) n'en ouvre aucune : l'admin les ajoute explicitement.
 */
export function skillCapabilities(skill: Pick<Skill, 'capabilities'> | undefined): CapabilityKind[] {
  return [...(skill?.capabilities ?? [])];
}

/** Capacités effectivement permises : celles du skill, si la plateforme ne les a pas coupées (interrupteur général). */
export function allowedCapabilities(skill: Pick<Skill, 'capabilities'> | undefined): CapabilityKind[] {
  const platform = platformCapabilities();
  return skillCapabilities(skill).filter((k) =>
    ALWAYS_PERMITTED.includes(k)
      ? true
      : k === 'local-folder'
        ? platform.localFolders
        : k === 'settings'
          ? platform.settings
          : k === 'storage'
            ? platform.storage
            : k === 'agent'
              ? studioOpen()
              : k === 'workflow'
                ? workflowSettings().enabled
                : platform.connectors,
  );
}

/**
 * Studio ouvert (ADR-003) : lu directement dans les réglages, sans dépendre du module studio/ (ce fichier est au cœur
 * des contrôles). Fermé par défaut ; `studio.enabled` de config/app.yaml, remplacé par la console.
 */
function studioOpen(): boolean {
  const row = one<{ value: string }>("SELECT value FROM app_settings WHERE key = 'studio'");
  if (row) return json.parse<{ enabled?: boolean }>(row.value, {}).enabled === true;
  return (getAppConfig() as { studio?: { enabled?: boolean } }).studio?.enabled === true;
}

/** Capacités demandées mais non permises (message prêt à afficher, ou null). */
export function forbiddenCapabilities(c: Capabilities, allowed: readonly CapabilityKind[]): string | null {
  const bad = usedKinds(c).filter((k) => !allowed.includes(k));
  return bad.length ? `Capacités non autorisées pour ce type d'outil : ${bad.map((k) => CAPABILITY_LABELS[k]).join(', ')}` : null;
}

// ------------------------------------------------------------------ Bloc embarqué dans l'outil

export const CAPS_ATTR = 'data-forge-capabilities';

/** Balise insérée par le packaging. Le JSON est échappé pour ne jamais pouvoir fermer la balise. */
export function capabilitiesTag(c: Capabilities): string {
  return JSON.stringify(canonical(c)).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function walk(node: any, fn: (n: any) => void) {
  fn(node);
  for (const ch of node.childNodes ?? []) walk(ch, fn);
  if (node.content) walk(node.content, fn);
}

export interface EmbeddedCapabilities {
  /** Nombre de blocs trouvés (0 = outil sans capacités ; plus d'un = anomalie). */
  count: number;
  capabilities: Capabilities;
  error?: string;
}

/** Déclaration lue dans un outil packagé : c'est elle qui fait foi (catalogue, hôte, contrôles, rescan). */
export function extractCapabilities(html: string): EmbeddedCapabilities {
  const blocks: string[] = [];
  walk(parse(html), (n) => {
    if (n.tagName === 'script' && n.attrs?.some((a: any) => a.name === CAPS_ATTR)) blocks.push(n.childNodes?.[0]?.value ?? '');
  });
  if (!blocks.length) return { count: 0, capabilities: NO_CAPABILITIES };
  try {
    return { count: blocks.length, capabilities: parseCapabilities(JSON.parse(blocks[0])) };
  } catch (e) {
    return { count: blocks.length, capabilities: NO_CAPABILITIES, error: (e as Error).message };
  }
}
