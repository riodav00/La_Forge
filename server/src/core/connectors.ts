/**
 * Catalogue des connecteurs (ADR-001, phase 2) : les API que les outils peuvent interroger, PAR LA FORGE.
 *
 * Même logique que la liste blanche des bibliothèques : la DSI référence chaque opération (URL figée, entrées typées,
 * champs renvoyés), jamais l'utilisateur ni le code généré. L'outil reste sans réseau (connect-src 'none') : il
 * appelle forge.call('connecteur.operation', {…}) et c'est le serveur de la Forge (connectors/gateway.ts) qui
 * vérifie, appelle l'API, filtre la réponse et trace.
 *
 * Valeur initiale : config/connectors.yaml ; chaque modification par la console crée une version en base.
 * Authentification par connecteur : aucune, clé d'API ou jeton (secret lu par core/secrets.ts), ou Entra ID délégué
 * (déclarable, mais indisponible tant que l'application n'est pas enregistrée dans Entra).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { allowedCapabilities, platformCapabilities, type Capabilities } from './capabilities.ts';
import { CONFIG_DIR } from './paths.ts';
import { latestConfig, saveConfig, type ConfigVersion } from './configStore.ts';
import { secretStatus } from './secrets.ts';
import type { Skill } from './skills.ts';

const ID = /^[a-z][a-z0-9-]{1,31}$/;
const OP_ID = /^[a-z][a-z0-9_-]{1,31}$/;
/** Référence d'une opération dans un manifeste et dans le code : « connecteur.operation ». */
export const OPERATION_REF = /^[a-z][a-z0-9-]{1,31}\.[a-z][a-z0-9_-]{1,31}$/;

const InputFieldSchema = z
  .object({
    type: z.enum(['string', 'integer', 'number', 'boolean']),
    label: z.string().min(1).max(120),
    required: z.boolean().default(false),
    /** Nom du paramètre envoyé à l'API, s'il diffère du nom vu par l'outil. */
    param: z.string().regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/).optional(),
    minLength: z.number().int().min(0).optional(),
    maxLength: z.number().int().min(1).max(2000).default(200),
    pattern: z.string().max(200).optional(),
    enum: z.array(z.union([z.string(), z.number()])).max(100).optional(),
    min: z.number().optional(),
    max: z.number().optional(),
  })
  .strict();

const OperationSchema = z
  .object({
    id: z.string().regex(OP_ID, 'identifiant en minuscules, sans espace (ex. "lire_fiche")'),
    label: z.string().min(1).max(120),
    description: z.string().max(1000).default(''),
    method: z.literal('GET'),
    /** Chemin relatif à baseUrl ; « {nom} » est remplacé par l'entrée de même nom (encodée). */
    path: z
      .string()
      .regex(/^\/[A-Za-z0-9/_.{}-]*$/, 'chemin commençant par « / »')
      .refine((p) => !p.includes('..'), 'chemin sans « .. »'),
    /** Seule la lecture existe à ce stade : la création et l'envoi demanderont une confirmation par l'utilisateur. */
    effect: z.literal('read').default('read'),
    input: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,31}$/), InputFieldSchema).default({}),
    /**
     * Réponse transmise à l'outil. Par défaut : la réponse complète de l'API (lecture).
     * - pick (facultatif) : restreint la réponse à ces champs, si la DSI le décide (ex. « total », « items[].code », « items[].adresse.ville »).
     * - fields (facultatif) : description des champs utiles, pour l'IA qui écrit l'outil ; ne filtre rien.
     */
    output: z
      .object({
        pick: z.array(z.string().regex(/^[A-Za-z0-9_]+(\[\])?(\.[A-Za-z0-9_]+(\[\])?)*$/)).min(1).max(300).optional(),
        fields: z.array(z.string().min(1).max(300)).max(200).optional(),
      })
      .strict()
      .default({}),
    /** Utilisable par un outil qui lit aussi un dossier (les données de l'utilisateur peuvent alors partir vers l'API). */
    withFolderData: z.boolean().default(false),
    /** Entrée d'exemple : documentation de l'IA et bouton « Tester » de la console. */
    example: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

const AuthSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('none') }).strict(),
  z.object({ type: z.literal('api-key'), in: z.enum(['header', 'query']), name: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), secret: z.string() }).strict(),
  z.object({ type: z.literal('bearer'), secret: z.string() }).strict(),
  z.object({ type: z.literal('entra-delegated'), scopes: z.array(z.string().min(1)).min(1) }).strict(),
]);

const ConnectorSchema = z
  .object({
    id: z.string().regex(ID, 'identifiant en minuscules, sans espace (ex. "annuaire")'),
    name: z.string().min(1).max(120),
    description: z.string().max(1000).default(''),
    /** Fournisseur affiché à l'utilisateur (ex. le nom du service ou de l'éditeur). */
    provider: z.string().max(120).default(''),
    baseUrl: z
      .string()
      .url()
      .refine((u) => new URL(u).protocol === 'https:', 'HTTPS obligatoire')
      .transform((u) => u.replace(/\/+$/, '')),
    status: z.enum(['active', 'disabled']).default('active'),
    auth: AuthSchema.default({ type: 'none' }),
    /** Skills autorisés à utiliser ce connecteur (absent : tous ceux qui ouvrent l'accès « connector »). */
    skills: z.array(z.string()).optional(),
    timeoutMs: z.number().int().min(1000).max(60_000).default(10_000),
    maxResponseKb: z.number().int().min(1).max(10_240).default(1024),
    limits: z
      .object({
        perUserPerMinute: z.number().int().min(1).max(600).default(30),
        perUserPerDay: z.number().int().min(1).max(100_000).default(500),
        /** Débit maximal vers l'API, tous utilisateurs confondus (respect des limites du fournisseur). */
        maxPerSecond: z.number().int().min(1).max(100).default(5),
      })
      .strict()
      .default({}),
    operations: z.array(OperationSchema).min(1).max(30),
  })
  .strict()
  .superRefine((c, ctx) => {
    const ids = c.operations.map((o) => o.id);
    if (new Set(ids).size !== ids.length) ctx.addIssue({ code: 'custom', message: `${c.id} : opérations en double` });
    if ((c.auth.type === 'api-key' || c.auth.type === 'bearer') && !/^CONNECTOR_[A-Z0-9_]{1,60}$/.test(c.auth.secret))
      ctx.addIssue({ code: 'custom', message: `${c.id} : le nom du secret doit commencer par CONNECTOR_ (ex. CONNECTOR_ANNUAIRE_KEY)` });
    for (const o of c.operations) {
      for (const m of o.path.matchAll(/\{([a-z][a-z0-9_]*)\}/g)) {
        if (!o.input[m[1]]?.required) ctx.addIssue({ code: 'custom', message: `${c.id}.${o.id} : « {${m[1]}} » doit être une entrée obligatoire` });
      }
      for (const [name, f] of Object.entries(o.input)) {
        if (f.pattern) {
          try {
            new RegExp(f.pattern);
          } catch {
            ctx.addIssue({ code: 'custom', message: `${c.id}.${o.id}.${name} : motif invalide` });
          }
        }
      }
    }
  });

export const ConnectorsDocSchema = z
  .object({ connectors: z.array(ConnectorSchema).max(50).default([]) })
  .strict()
  .superRefine((d, ctx) => {
    const ids = d.connectors.map((c) => c.id);
    if (new Set(ids).size !== ids.length) ctx.addIssue({ code: 'custom', message: 'identifiants de connecteurs en double' });
  });

export type ConnectorsDoc = z.infer<typeof ConnectorsDocSchema>;
export type Connector = ConnectorsDoc['connectors'][number];
export type Operation = Connector['operations'][number];
export type InputField = Operation['input'][string];

// ------------------------------------------------------------------ Catalogue versionné

export function loadConnectorsFromDisk(): ConnectorsDoc {
  try {
    return ConnectorsDocSchema.parse(parseYaml(readFileSync(resolve(CONFIG_DIR, 'connectors.yaml'), 'utf8')) ?? {});
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { connectors: [] };
    throw e;
  }
}

/** Catalogue en vigueur (dernière version enregistrée, sinon le fichier du dépôt), relu par le schéma (valeurs par défaut). */
export function currentConnectors(): ConfigVersion<ConnectorsDoc> {
  const v = latestConfig<unknown>('connectors', 'default', loadConnectorsFromDisk);
  return { ...v, content: ConnectorsDocSchema.parse(v.content) };
}

export function saveConnectors(doc: unknown, authorId: number, comment?: string): number {
  return saveConfig('connectors', 'default', ConnectorsDocSchema.parse(doc), authorId, comment);
}

export function findOperation(ref: string, doc: ConnectorsDoc = currentConnectors().content): { connector: Connector; operation: Operation } | null {
  const [cid, oid] = ref.split('.');
  const connector = doc.connectors.find((c) => c.id === cid);
  const operation = connector?.operations.find((o) => o.id === oid);
  return connector && operation ? { connector, operation } : null;
}

// ------------------------------------------------------------------ Disponibilité et gouvernance

/** Un connecteur est utilisable s'il est actif, si l'accès « connecteurs » est ouvert et si son authentification est prête. */
export function connectorAvailability(c: Connector): { available: boolean; reason: string | null } {
  if (!platformCapabilities().connectors) return { available: false, reason: "Accès aux connecteurs coupé par l'administration (interrupteur général)." };
  if (c.status !== 'active') return { available: false, reason: "Connecteur coupé par l'administration." };
  if (c.auth.type === 'entra-delegated') return { available: false, reason: "Connexion Entra ID non configurée : l'application de la Forge n'est pas encore enregistrée." };
  if (c.auth.type === 'api-key' || c.auth.type === 'bearer') {
    const s = secretStatus(c.auth.secret);
    if (!s.ok) return { available: false, reason: s.reason };
  }
  return { available: true, reason: null };
}

/** Opérations qu'un outil de ce skill peut déclarer : accès « connector » ouvert, connecteur disponible et permis au skill. */
export function allowedOperations(skill: Pick<Skill, 'id' | 'capabilities'> | undefined, doc: ConnectorsDoc = currentConnectors().content): string[] {
  if (!skill || !allowedCapabilities(skill).includes('connector')) return [];
  return doc.connectors
    .filter((c) => (!c.skills || c.skills.includes(skill.id)) && connectorAvailability(c).available)
    .flatMap((c) => c.operations.map((o) => `${c.id}.${o.id}`));
}

/**
 * Problèmes d'une déclaration d'opérations (packaging, contrôle caps.declared, rescan) :
 * opération inconnue ou non permise, et combinaison interdite avec la lecture d'un dossier.
 */
export function connectorProblems(caps: Capabilities, allowed: readonly string[], doc: ConnectorsDoc = currentConnectors().content): string[] {
  const out: string[] = [];
  const readsFolder = caps.slots.some((s) => s.access === 'read');
  for (const ref of caps.connectors) {
    const found = findOperation(ref, doc);
    if (!found) {
      out.push(`Opération « ${ref} » absente du catalogue des connecteurs`);
      continue;
    }
    if (!allowed.includes(ref)) {
      const why = connectorAvailability(found.connector).reason;
      out.push(`Opération « ${ref} » non permise pour ce type d'outil${why ? ` (${why})` : ''}`);
    }
    if (readsFolder && !found.operation.withFolderData)
      out.push(`Combinaison interdite : « ${ref} » ne peut pas être utilisée par un outil qui lit un dossier (les données lues pourraient partir vers l'API)`);
  }
  return out;
}

// ------------------------------------------------------------------ Description (interface, prompt)

export interface OperationInfo {
  ref: string;
  connector: string;
  provider: string;
  label: string;
  description: string;
  effect: 'read';
  available: boolean;
  reason: string | null;
}

export function describeOperation(ref: string, doc: ConnectorsDoc = currentConnectors().content): OperationInfo | null {
  const found = findOperation(ref, doc);
  if (!found) return null;
  const { connector: c, operation: o } = found;
  const a = connectorAvailability(c);
  return { ref, connector: c.name, provider: c.provider, label: o.label, description: o.description, effect: o.effect, available: a.available, reason: a.reason };
}

function fieldDoc(name: string, f: InputField): string {
  const rules = [
    f.type,
    f.required ? 'obligatoire' : 'facultatif',
    f.enum ? `valeurs : ${f.enum.join(' | ')}` : '',
    f.pattern ? `format : ${f.pattern}` : '',
    f.minLength ? `${f.minLength} caractères min.` : '',
    f.min !== undefined ? `min ${f.min}` : '',
    f.max !== undefined ? `max ${f.max}` : '',
  ].filter(Boolean);
  return `${name} (${rules.join(', ')}) : ${f.label}`;
}

/** Documentation d'une opération pour le LLM : entrées, champs renvoyés, exemple. */
export function operationPromptDoc(ref: string, doc: ConnectorsDoc = currentConnectors().content): string {
  const found = findOperation(ref, doc);
  if (!found) return '';
  const { connector: c, operation: o } = found;
  return [
    `- forge.call('${ref}', {…}) — ${o.label} (${c.name}${c.provider ? `, ${c.provider}` : ''})${o.description ? ` : ${o.description}` : ''}`,
    `  Entrées : ${Object.entries(o.input).map(([n, f]) => fieldDoc(n, f)).join(' ; ') || 'aucune'}`,
    o.output.pick
      ? `  Réponse (seuls ces champs sont transmis, valeurs éventuellement nulles) : ${o.output.pick.join(', ')}`
      : `  Réponse : le JSON complet renvoyé par le service${o.output.fields?.length ? `. Champs utiles : ${o.output.fields.join(' ; ')}` : ''}. Un champ peut être absent ou null : teste-le avant usage.`,
    o.example ? `  Exemple : await forge.call('${ref}', ${JSON.stringify(o.example)})` : '',
    o.withFolderData ? '' : "  Interdit dans un outil qui lit un dossier (déclaration refusée).",
  ]
    .filter(Boolean)
    .join('\n');
}
