/**
 * Catalogue des connecteurs (ADR-001, phase 2) : les API que les outils peuvent interroger, PAR LA FORGE.
 *
 * Même logique que la liste blanche des bibliothèques : la DSI référence chaque opération (URL figée, entrées typées,
 * champs renvoyés), jamais l'utilisateur ni le code généré. L'outil reste sans réseau (connect-src 'none') : il
 * appelle forge.call('connecteur.operation', {…}) et c'est le serveur de la Forge (connectors/gateway.ts) qui
 * vérifie, appelle l'API, filtre la réponse et trace.
 *
 * Stockage : une fiche par connecteur (table connectors : état, retrait) et ses versions (table connector_versions).
 * Valeur initiale : config/connectors.yaml, importé au premier démarrage. Création assistée par l'IA : connectors/assistant.ts.
 * Authentification par connecteur : aucune, clé d'API ou jeton (secret lu par core/secrets.ts), OAuth 2.0 (RFC 6749 :
 * Client Credentials pour l'application, Authorization Code + PKCE pour les droits de chaque utilisateur,
 * connectors/oauth.ts), ou Entra ID délégué (déclarable, indisponible tant que l'application n'est pas enregistrée).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { allowedCapabilities, platformCapabilities, type Capabilities } from './capabilities.ts';
import { renderPrompt } from './promptTemplates.ts';
import { CONFIG_DIR } from './paths.ts';
import { latestConfig } from './configStore.ts';
import { all, one, run, tx as transaction } from './db.ts';
import { getAppConfig } from './config.ts';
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
    /** Où l'entrée est envoyée (écriture) : chemin ou requête (par défaut), ou champ du corps JSON. */
    in: z.enum(['query', 'body']).optional(),
    minLength: z.number().int().min(0).optional(),
    maxLength: z.number().int().min(1).max(2000).default(200),
    pattern: z.string().max(200).optional(),
    enum: z.array(z.union([z.string(), z.number()])).max(100).optional(),
    min: z.number().optional(),
    max: z.number().optional(),
  })
  .strict();

/** Familles de fichiers qu'une opération peut renvoyer (ADR-005) ; contrôlées d'après le contenu (connectors/files.ts). */
export const FILE_FAMILIES = ['data', 'office', 'pdf'] as const;
export type FileFamily = (typeof FILE_FAMILIES)[number];
/** Taille maximale d'un fichier renvoyé (Ko). */
export const MAX_FILE_KB = 10_240;

const FieldPath = z.string().regex(/^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/, 'chemin de champ (ex. « data » ou « fichier.contenu »)');

/**
 * Opération qui renvoie un fichier (ADR-005). field : champ de la réponse JSON qui contient le fichier encodé ; absent,
 * la réponse est le fichier lui-même. nameField : champ qui donne son nom. types : familles acceptées (toutes par défaut).
 */
const FileOutputSchema = z
  .object({
    field: FieldPath.optional(),
    encoding: z.enum(['base64', 'base64url']).optional(),
    nameField: FieldPath.optional(),
    types: z.array(z.enum(FILE_FAMILIES)).min(1).max(FILE_FAMILIES.length).optional(),
    maxKb: z.number().int().min(1).max(MAX_FILE_KB).optional(),
  })
  .strict()
  .refine((f) => !f.field || f.encoding, { message: 'fichier dans un champ : précisez son encodage (base64 ou base64url)' })
  .refine((f) => f.field || (!f.encoding && !f.nameField), { message: 'fichier brut (sans champ) : ni encodage, ni champ de nom' });

const OperationSchema = z
  .object({
    id: z.string().regex(OP_ID, 'identifiant en minuscules, sans espace (ex. "lire_fiche")'),
    label: z.string().min(1).max(120),
    description: z.string().max(1000).default(''),
    /** GET : lecture ; POST, PUT, PATCH, DELETE : modification (effect « write »), confirmée par l'utilisateur. */
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).default('GET'),
    /** Chemin relatif à baseUrl ; « {nom} » est remplacé par l'entrée de même nom (encodée). */
    path: z
      .string()
      .regex(/^\/[A-Za-z0-9/_.{}-]*$/, 'chemin commençant par « / »')
      .refine((p) => !p.includes('..'), 'chemin sans « .. »'),
    /**
     * read : consultation ; write : modifie des données du service (création, envoi, suppression). Une écriture est
     * toujours confirmée par l'utilisateur (agent), jamais faite en simulation (workflow), jamais ouverte aux applications.
     * Doit correspondre à la méthode (GET ⇔ read).
     */
    effect: z.enum(['read', 'write']).default('read'),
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
        /** La réponse est (ou contient) un fichier : contrôlé et remis comme un fichier (ADR-005). */
        file: FileOutputSchema.optional(),
      })
      .strict()
      .default({}),
    /** Utilisable par un outil qui lit aussi un dossier (les données de l'utilisateur peuvent alors partir vers l'API). */
    withFolderData: z.boolean().default(false),
    /** Entrée d'exemple : documentation de l'IA et bouton « Tester » de la console. */
    example: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

const SECRET_NAME = /^CONNECTOR_[A-Z0-9_]{1,60}$/;
const HttpsUrl = z
  .string()
  .url()
  .max(500)
  .refine((u) => new URL(u).protocol === 'https:', 'HTTPS obligatoire');

/**
 * OAuth 2.0 (RFC 6749). clientId : en clair (un identifiant de client n'est pas un secret) ou nom CONNECTOR_… ;
 * clientSecret : toujours un nom CONNECTOR_… ; clientAuth : basic (§2.3.1, recommandé) ou dans le corps de la requête.
 * params : paramètres supplémentaires de la demande de jeton, limités à ceux que les fournisseurs utilisent couramment.
 */
const OAuthCommon = {
  tokenUrl: HttpsUrl,
  clientId: z.string().trim().min(1).max(200),
  clientAuth: z.enum(['basic', 'body']).default('basic'),
  scopes: z.array(z.string().trim().min(1).max(200)).max(30).default([]),
  params: z.object({ audience: z.string().max(500).optional(), resource: z.string().max(500).optional() }).strict().optional(),
};

const AuthSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('none') }).strict(),
  z.object({ type: z.literal('api-key'), in: z.enum(['header', 'query']), name: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), secret: z.string() }).strict(),
  z.object({ type: z.literal('bearer'), secret: z.string() }).strict(),
  /** §4.4 : la Forge s'authentifie elle-même ; mêmes droits pour tous les utilisateurs. */
  z.object({ type: z.literal('oauth2-client-credentials'), ...OAuthCommon, clientSecret: z.string() }).strict(),
  /** §4.1 + PKCE S256 (RFC 7636) : chaque utilisateur autorise la Forge avec son propre compte. */
  z
    .object({
      type: z.literal('oauth2-authorization-code'),
      ...OAuthCommon,
      authorizeUrl: HttpsUrl,
      /** Facultatif : client public (PKCE seul). */
      clientSecret: z.string().optional(),
      /** Facultatif : révocation chez le fournisseur à la déconnexion (RFC 7009). */
      revokeUrl: HttpsUrl.optional(),
    })
    .strict(),
  z.object({ type: z.literal('entra-delegated'), scopes: z.array(z.string().min(1)).min(1) }).strict(),
]);

export type ConnectorAuth = z.infer<typeof AuthSchema>;
export type OAuthAuth = Extract<ConnectorAuth, { type: 'oauth2-client-credentials' | 'oauth2-authorization-code' }>;

export const isOAuth = (a: ConnectorAuth): a is OAuthAuth => a.type === 'oauth2-client-credentials' || a.type === 'oauth2-authorization-code';
/** L'utilisateur doit se connecter lui-même au service (droits délégués). */
export const needsUserAuthorization = (a: ConnectorAuth) => a.type === 'oauth2-authorization-code';

/** Noms de secrets d'une authentification (variables CONNECTOR_… à renseigner sur le serveur). */
export function authSecrets(a: ConnectorAuth): string[] {
  if (a.type === 'api-key' || a.type === 'bearer') return [a.secret];
  if (!isOAuth(a)) return [];
  return [...(a.clientId.startsWith('CONNECTOR_') ? [a.clientId] : []), ...(a.clientSecret ? [a.clientSecret] : [])];
}

const ConnectorSchema = z
  .object({
    id: z.string().regex(ID, 'identifiant en minuscules, sans espace (ex. "annuaire")'),
    name: z.string().min(1).max(120),
    description: z.string().max(1000).default(''),
    /** Fournisseur affiché à l'utilisateur (ex. le nom du service ou de l'éditeur). */
    provider: z.string().max(120).default(''),
    /**
     * Types de service (mots-clés : « Mail », « Messagerie », « Annuaire »…) : servent à retrouver le connecteur
     * par ce qu'il fait, dans la palette des workflows. Sans effet sur les appels.
     */
    serviceTypes: z
      .array(z.string().trim().min(1).max(40))
      .max(10)
      .transform((a) => [...new Set(a)])
      .optional(),
    baseUrl: z
      .string()
      .url()
      .refine((u) => new URL(u).protocol === 'https:', 'HTTPS obligatoire')
      .transform((u) => u.replace(/\/+$/, '')),
    /** État : géré par la console (table connectors) ; ici seulement pour la valeur initiale du dépôt. */
    status: z.enum(['active', 'disabled']).default('active'),
    /** Version de l'API décrite (ex. « 1.0.0 », « v2 ») : repère quand le fournisseur fait évoluer son service. */
    apiVersion: z.string().max(40).optional(),
    /** Documentation de référence (lien Swagger, page du fournisseur). */
    docsUrl: z.string().url().max(500).optional(),
    auth: AuthSchema.default({ type: 'none' }),
    /** Skills autorisés à utiliser ce connecteur (absent : tous ceux qui ouvrent l'accès « connector »). */
    skills: z.array(z.string()).optional(),
    /**
     * Où le connecteur est utilisable : applications, workflows, agents (absent : partout, sauf restriction par
     * « skills »). Les opérations d'écriture ne sont jamais ouvertes aux applications.
     */
    usableBy: z.array(z.enum(['apps', 'workflows', 'agents'])).min(1).max(3).optional(),
    timeoutMs: z.number().int().min(1000).max(60_000).default(10_000),
    /**
     * Nouvelles tentatives après un délai dépassé, une coupure réseau, un service saturé (429) ou en erreur (5xx) ;
     * jamais après un refus (4xx). L'attente double à chaque essai (respecte Retry-After, 10 s au plus).
     */
    retry: z
      .object({
        attempts: z.number().int().min(0).max(3).default(1),
        backoffMs: z.number().int().min(100).max(10_000).default(1000),
      })
      .strict()
      .default({}),
    maxResponseKb: z.number().int().min(1).max(10_240).default(1024),
    /** Domaines dont les liens, rendus seuls dans un champ, sont transmis aux agents sans être masqués. */
    safeLinkHosts: z
      .array(
        z
          .string()
          .trim()
          .toLowerCase()
          .regex(/^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/, 'domaine, ex. « api.exemple.fr » ou « *.exemple.fr »'),
      )
      .max(10)
      .optional(),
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
    for (const name of authSecrets(c.auth))
      if (!SECRET_NAME.test(name))
        ctx.addIssue({ code: 'custom', message: `${c.id} : le nom du secret doit commencer par CONNECTOR_ (ex. CONNECTOR_ANNUAIRE_KEY), reçu « ${name} »` });
    for (const o of c.operations) {
      if ((o.method === 'GET') !== (o.effect === 'read'))
        ctx.addIssue({ code: 'custom', message: `${c.id}.${o.id} : ${o.method === 'GET' ? 'une lecture (GET) a l’effet « read »' : `une modification (${o.method}) a l’effet « write »`}` });
      if (o.output.file && o.method !== 'GET') ctx.addIssue({ code: 'custom', message: `${c.id}.${o.id} : une opération qui renvoie un fichier est une lecture (GET)` });
      if (o.output.file && o.output.pick) ctx.addIssue({ code: 'custom', message: `${c.id}.${o.id} : une opération qui renvoie un fichier ne restreint pas sa réponse (pick)` });
      for (const [name, f] of Object.entries(o.input))
        if (f.in === 'body' && o.method === 'GET') ctx.addIssue({ code: 'custom', message: `${c.id}.${o.id}.${name} : pas de corps pour une lecture (GET)` });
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

export { ConnectorSchema };

/** Toute variable « {…} » d'un chemin, quelle que soit son écriture (« {id} », « {userId} », « {user-id} »). */
export const PATH_VARIABLE = /\{([^{}/]*)\}/g;

/**
 * Variables du chemin qui ne correspondent à aucune entrée obligatoire : l'appel partirait avec « {…} » en clair.
 * Contrôlé à l'enregistrement et à l'essai d'une définition (pas au chargement : une fiche déjà enregistrée reste lisible,
 * la passerelle refusant de toute façon l'appel).
 */
export function pathProblems(c: Pick<Connector, 'id' | 'operations'>): string[] {
  const out: string[] = [];
  for (const o of c.operations)
    for (const m of o.path.matchAll(PATH_VARIABLE))
      if (!/^[a-z][a-z0-9_]*$/.test(m[1]))
        out.push(
          `${c.id}.${o.id} : la variable « {${m[1]}} » du chemin ne correspond à aucune entrée (noms en minuscules, chiffres et « _ »). ` +
            `Renommez-la comme une entrée obligatoire (ex. « {${m[1].replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^A-Za-z0-9_]/g, '_').toLowerCase() || 'valeur'}} »), ` +
            "ou, si la documentation donne une valeur fixe pour ce paramètre (valeur désignant l'utilisateur connecté, version…), écrivez-la directement dans le chemin.",
        );
  return out;
}

/** Schéma d'une définition soumise (formulaire, YAML, assistant) : celui du catalogue, plus le contrôle des variables du chemin. */
export const ConnectorDefinitionSchema = ConnectorSchema.superRefine((c, ctx) => {
  for (const message of pathProblems(c)) ctx.addIssue({ code: 'custom', message });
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

// ------------------------------------------------------------------ Catalogue : fiches et versions

export function loadConnectorsFromDisk(): ConnectorsDoc {
  try {
    return ConnectorsDocSchema.parse(parseYaml(readFileSync(resolve(CONFIG_DIR, 'connectors.yaml'), 'utf8')) ?? {});
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { connectors: [] };
    throw e;
  }
}

/** Définition enregistrée dans une version : tout sauf l'état (géré à part). */
function stored(c: Connector): Omit<Connector, 'status'> {
  const { status: _status, ...rest } = c;
  return rest;
}

/**
 * Premier accès : la base est remplie depuis l'ancien catalogue unique s'il a été modifié en console
 * (config_versions), sinon depuis config/connectors.yaml. Une seule fois : ensuite, la base fait foi.
 */
function ensureSeeded(): void {
  if (one<{ n: number }>('SELECT count(*) AS n FROM connectors')!.n > 0) return;
  if (one<{ v: string }>("SELECT value AS v FROM app_settings WHERE key = 'connectors.seeded'")) return;
  const legacy = latestConfig<unknown>('connectors', 'default', loadConnectorsFromDisk);
  const doc = ConnectorsDocSchema.parse(legacy.content);
  transaction(() => {
    for (const c of doc.connectors) {
      run('INSERT INTO connectors (id, status, current_version) VALUES (?, ?, 1)', [c.id, c.status]);
      run(
        `INSERT INTO connector_versions (connector_id, version, content, api_version, comment, source) VALUES (?, 1, ?, ?, ?, 'seed')`,
        [c.id, JSON.stringify(stored(c)), c.apiVersion ?? null, legacy.version ? `Repris du catalogue v${legacy.version}` : 'Valeur initiale (config/connectors.yaml)'],
      );
    }
    run("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('connectors.seeded', ?)", [new Date().toISOString()]);
  });
}

interface Row {
  id: string;
  status: 'active' | 'disabled';
  current_version: number;
  archived_at: string | null;
  updated_at: string;
  content: string;
  api_version: string | null;
}

function parseRow(r: Row): Connector {
  return ConnectorSchema.parse({ ...JSON.parse(r.content), status: r.status });
}

export interface ConnectorRecord {
  connector: Connector;
  version: number;
  archived: boolean;
  updatedAt: string;
}

/** Fiches du catalogue (version en vigueur de chacune), retirées comprises si demandé. */
export function connectorRecords(opts: { archived?: boolean } = {}): ConnectorRecord[] {
  ensureSeeded();
  return all<Row>(
    `SELECT c.id, c.status, c.current_version, c.archived_at, c.updated_at, v.content, v.api_version
       FROM connectors c JOIN connector_versions v ON v.connector_id = c.id AND v.version = c.current_version
      ${opts.archived ? '' : 'WHERE c.archived_at IS NULL'} ORDER BY c.id`,
  ).map((r) => ({ connector: parseRow(r), version: r.current_version, archived: Boolean(r.archived_at), updatedAt: r.updated_at }));
}

export function connectorRecord(id: string): ConnectorRecord | null {
  return connectorRecords({ archived: true }).find((r) => r.connector.id === id) ?? null;
}

/** Catalogue en vigueur : connecteurs non retirés, état compris. */
export function currentConnectors(): { content: ConnectorsDoc } {
  return { content: { connectors: connectorRecords().map((r) => r.connector) } };
}

export type VersionSource = 'manual' | 'assistant' | 'expert' | 'restore' | 'seed';

/**
 * Enregistre une version d'un connecteur (création si l'identifiant est nouveau : connecteur coupé jusqu'à son activation).
 * baseVersion : version sur laquelle l'administrateur a travaillé (refus si quelqu'un a enregistré entre-temps).
 */
export function saveConnector(
  input: unknown,
  authorId: number,
  opts: { comment?: string; source?: VersionSource; baseVersion?: number; create?: boolean } = {},
): { id: string; version: number; created: boolean } {
  ensureSeeded();
  const c = ConnectorDefinitionSchema.parse(input);
  const existing = one<{ current_version: number }>('SELECT current_version FROM connectors WHERE id = ?', [c.id]);
  if (opts.create && existing) throw new ConnectorConflict(`Un connecteur « ${c.id} » existe déjà (éventuellement retiré du catalogue) : choisissez un autre identifiant.`);
  if (!opts.create && !existing) throw new ConnectorConflict(`Connecteur « ${c.id} » introuvable.`);
  if (existing && opts.baseVersion !== undefined && opts.baseVersion !== existing.current_version)
    throw new ConnectorConflict(`Le connecteur a été modifié entre-temps (version ${existing.current_version}) : rechargez la page.`);
  const version = (existing?.current_version ?? 0) + 1;
  transaction(() => {
    if (!existing) run("INSERT INTO connectors (id, status, current_version, created_by) VALUES (?, 'disabled', ?, ?)", [c.id, version, authorId]);
    run(
      `INSERT INTO connector_versions (connector_id, version, content, api_version, comment, source, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [c.id, version, JSON.stringify(stored(c)), c.apiVersion ?? null, opts.comment ?? null, opts.source ?? 'manual', authorId],
    );
    if (existing) run("UPDATE connectors SET current_version = ?, updated_at = datetime('now') WHERE id = ?", [version, c.id]);
  });
  return { id: c.id, version, created: !existing };
}

export class ConnectorConflict extends Error {}

export function setConnectorStatus(id: string, status: 'active' | 'disabled'): boolean {
  ensureSeeded();
  return run("UPDATE connectors SET status = ?, updated_at = datetime('now') WHERE id = ?", [status, id]).changes > 0;
}

/** Retrait du catalogue (restaurable) : les appels sont refusés, les outils qui l'utilisent tombent au rescan. */
export function setConnectorArchived(id: string, archived: boolean): boolean {
  ensureSeeded();
  return (
    run(
      `UPDATE connectors SET archived_at = ${archived ? "datetime('now')" : 'NULL'}, status = CASE WHEN ? THEN 'disabled' ELSE status END, updated_at = datetime('now') WHERE id = ?`,
      [archived ? 1 : 0, id],
    ).changes > 0
  );
}

export interface ConnectorDeletion {
  versions: number;
  connections: number;
  secrets: string[];
  drafts: number;
  calls: number;
}

/**
 * Suppression définitive d'un connecteur déjà retiré du catalogue : fiche et versions, connexions des utilisateurs,
 * identifiants saisis dans la console qu'aucun autre connecteur ne désigne, brouillons de l'assistant, historique
 * d'appels. L'identifiant redevient libre. Le journal d'audit, lui, garde la trace.
 */
export function deleteConnector(id: string): ConnectorDeletion | null {
  ensureSeeded();
  const row = one<{ archived_at: string | null }>('SELECT archived_at FROM connectors WHERE id = ?', [id]);
  if (!row) return null;
  if (!row.archived_at) throw new ConnectorConflict('Retirez d’abord le connecteur du catalogue : seule une fiche retirée peut être supprimée définitivement.');
  const refs = (sql: string, params: unknown[]) => {
    const names = new Set<string>();
    for (const r of all<{ content: string }>(sql, params as never)) {
      const auth = (JSON.parse(r.content) as { auth?: ConnectorAuth }).auth;
      if (auth) for (const n of authSecrets(auth)) names.add(n);
    }
    return names;
  };
  const mine = refs('SELECT content FROM connector_versions WHERE connector_id = ?', [id]);
  const others = refs('SELECT content FROM connector_versions WHERE connector_id <> ?', [id]);
  const secrets = [...mine].filter((n) => !others.has(n));
  let out: ConnectorDeletion = { versions: 0, connections: 0, secrets: [], drafts: 0, calls: 0 };
  transaction(() => {
    out = {
      versions: Number(run('DELETE FROM connector_versions WHERE connector_id = ?', [id]).changes),
      connections: Number(run('DELETE FROM connector_tokens WHERE connector_id = ?', [id]).changes),
      secrets: secrets.filter((n) => Number(run('DELETE FROM connector_secrets WHERE name = ?', [n]).changes) > 0),
      drafts: Number(run('DELETE FROM connector_drafts WHERE connector_id = ?', [id]).changes),
      calls: Number(run('DELETE FROM connector_calls WHERE connector = ?', [id]).changes),
    };
    run('DELETE FROM connectors WHERE id = ?', [id]);
    // Catalogue vidé : ne pas le réinitialiser depuis config/connectors.yaml au prochain démarrage.
    run("INSERT OR IGNORE INTO app_settings (key, value) VALUES ('connectors.seeded', ?)", [new Date().toISOString()]);
  });
  return out;
}

export interface ConnectorVersionInfo {
  version: number;
  apiVersion: string | null;
  comment: string | null;
  source: VersionSource;
  author: string | null;
  createdAt: string;
  operations: number;
}

export function connectorVersions(id: string): ConnectorVersionInfo[] {
  return all<{ version: number; api_version: string | null; comment: string | null; source: VersionSource; author: string | null; created_at: string; content: string }>(
    `SELECT v.version, v.api_version, v.comment, v.source, u.display_name AS author, v.created_at, v.content
       FROM connector_versions v LEFT JOIN users u ON u.id = v.created_by WHERE v.connector_id = ? ORDER BY v.version DESC`,
    [id],
  ).map((r) => ({
    version: r.version,
    apiVersion: r.api_version,
    comment: r.comment,
    source: r.source,
    author: r.author,
    createdAt: r.created_at,
    operations: (JSON.parse(r.content) as { operations?: unknown[] }).operations?.length ?? 0,
  }));
}

export function connectorVersion(id: string, version: number): Connector | null {
  const r = one<{ content: string; status: 'active' | 'disabled' }>(
    'SELECT v.content, c.status FROM connector_versions v JOIN connectors c ON c.id = v.connector_id WHERE v.connector_id = ? AND v.version = ?',
    [id, version],
  );
  return r ? ConnectorSchema.parse({ ...JSON.parse(r.content), status: r.status }) : null;
}

// ------------------------------------------------------------------ Évolution : ce qui change d'une version à l'autre

export interface OperationChange {
  id: string;
  kind: 'added' | 'removed' | 'changed';
  /** Changements qui peuvent casser un outil existant (chemin, entrée retirée ou devenue obligatoire, réponse restreinte…). */
  breaking: string[];
  /** Autres changements (libellés, description, nouvelle entrée facultative…). */
  details: string[];
}

/** Différences entre deux définitions d'un connecteur, opération par opération. */
export function compareConnectors(before: Connector | null, after: Connector): { connector: string[]; operations: OperationChange[] } {
  const connector: string[] = [];
  if (before) {
    if (before.baseUrl !== after.baseUrl) connector.push(`Adresse : ${before.baseUrl} → ${after.baseUrl}`);
    if ((before.apiVersion ?? '') !== (after.apiVersion ?? '')) connector.push(`Version de l'API : ${before.apiVersion ?? '—'} → ${after.apiVersion ?? '—'}`);
    if (JSON.stringify(before.auth) !== JSON.stringify(after.auth)) connector.push(`Authentification : ${before.auth.type} → ${after.auth.type}`);
    if (JSON.stringify(before.limits) !== JSON.stringify(after.limits)) connector.push('Limites modifiées');
    if (JSON.stringify(before.skills ?? null) !== JSON.stringify(after.skills ?? null)) connector.push('Skills autorisés modifiés');
    if (before.name !== after.name || before.description !== after.description || before.provider !== after.provider || (before.serviceTypes ?? []).join('|') !== (after.serviceTypes ?? []).join('|')) connector.push('Présentation modifiée');
  }
  const operations: OperationChange[] = [];
  const old = new Map((before?.operations ?? []).map((o) => [o.id, o]));
  for (const o of after.operations) {
    const p = old.get(o.id);
    old.delete(o.id);
    if (!p) {
      if (before) operations.push({ id: o.id, kind: 'added', breaking: [], details: [o.label] });
      continue;
    }
    const breaking: string[] = [];
    const details: string[] = [];
    if (p.path !== o.path) breaking.push(`chemin ${p.path} → ${o.path}`);
    for (const [name, f] of Object.entries(p.input)) {
      const n = o.input[name];
      if (!n) breaking.push(`entrée « ${name} » retirée`);
      else {
        if (n.type !== f.type) breaking.push(`entrée « ${name} » : type ${f.type} → ${n.type}`);
        if (n.required && !f.required) breaking.push(`entrée « ${name} » devenue obligatoire`);
        if ((n.param ?? name) !== (f.param ?? name)) details.push(`entrée « ${name} » : paramètre envoyé ${f.param ?? name} → ${n.param ?? name}`);
        if (JSON.stringify([n.enum, n.pattern, n.min, n.max, n.minLength, n.maxLength]) !== JSON.stringify([f.enum, f.pattern, f.min, f.max, f.minLength, f.maxLength]))
          details.push(`entrée « ${name} » : contraintes modifiées`);
      }
    }
    for (const [name, n] of Object.entries(o.input)) {
      if (!p.input[name]) (n.required ? breaking : details).push(`entrée « ${name} » ajoutée${n.required ? ' (obligatoire)' : ''}`);
    }
    if (JSON.stringify(p.output.pick ?? null) !== JSON.stringify(o.output.pick ?? null))
      (o.output.pick ? breaking : details).push(o.output.pick ? 'réponse restreinte à certains champs' : 'réponse complète (restriction retirée)');
    // Fichier (ADR-005) : la forme de la réponse change du tout au tout (objet File, dépôt dans un emplacement).
    if (Boolean(p.output.file) !== Boolean(o.output.file)) breaking.push(o.output.file ? 'renvoie désormais un fichier' : 'ne renvoie plus de fichier');
    else if (p.output.file && o.output.file && JSON.stringify(p.output.file.types ?? null) !== JSON.stringify(o.output.file.types ?? null))
      (o.output.file.types && (!p.output.file.types || p.output.file.types.some((t) => !o.output.file!.types!.includes(t))) ? breaking : details).push('types de fichiers acceptés modifiés');
    if (JSON.stringify(p.output.fields ?? []) !== JSON.stringify(o.output.fields ?? [])) details.push('description des champs de la réponse');
    if (p.withFolderData && !o.withFolderData) breaking.push("n'est plus utilisable avec un dossier lu");
    if (!p.withFolderData && o.withFolderData) details.push('utilisable avec un dossier lu');
    if (p.label !== o.label || p.description !== o.description) details.push('libellé ou description');
    if (JSON.stringify(p.example ?? null) !== JSON.stringify(o.example ?? null)) details.push('exemple');
    if (breaking.length || details.length) operations.push({ id: o.id, kind: 'changed', breaking, details });
  }
  for (const o of old.values()) operations.push({ id: o.id, kind: 'removed', breaking: ['opération retirée'], details: [o.label] });
  return { connector, operations };
}

export function findOperation(ref: string, doc: ConnectorsDoc = currentConnectors().content): { connector: Connector; operation: Operation } | null {
  const [cid, oid] = ref.split('.');
  const connector = doc.connectors.find((c) => c.id === cid);
  const operation = connector?.operations.find((o) => o.id === oid);
  return connector && operation ? { connector, operation } : null;
}

// ------------------------------------------------------------------ Disponibilité et gouvernance

/** Un connecteur est utilisable s'il est actif, si l'accès « connecteurs » est ouvert et si son authentification est prête. */
export function connectorAvailability(c: Connector, opts: { test?: boolean } = {}): { available: boolean; reason: string | null } {
  if (!opts.test) {
    if (!platformCapabilities().connectors) return { available: false, reason: "Accès aux connecteurs coupé par l'administration (interrupteur général)." };
    if (c.status !== 'active') return { available: false, reason: "Connecteur coupé par l'administration." };
  }
  if (c.auth.type === 'entra-delegated') return { available: false, reason: "Connexion Entra ID non configurée : l'application de la Forge n'est pas encore enregistrée." };
  for (const name of authSecrets(c.auth)) {
    const s = secretStatus(name);
    if (!s.ok) return { available: false, reason: s.reason };
  }
  return { available: true, reason: null };
}

/**
 * Le connecteur est-il ouvert à cet usage ? « usableBy » s'il est renseigné ; sinon l'ancien champ « skills » (qui
 * nommait « workflows » et « agents » comme des skills) ; sinon partout.
 */
export function connectorUsableBy(c: Pick<Connector, 'usableBy' | 'skills'>, use: 'apps' | 'workflows' | 'agents', skillId?: string): boolean {
  if (c.usableBy) return c.usableBy.includes(use);
  if (!c.skills) return true;
  return use === 'apps' ? (skillId ? c.skills.includes(skillId) : true) : c.skills.includes(use);
}

/** Opérations qu'un outil de ce skill peut déclarer : accès « connector » ouvert, connecteur disponible et permis au skill. */
export function allowedOperations(skill: Pick<Skill, 'id' | 'capabilities'> | undefined, doc: ConnectorsDoc = currentConnectors().content): string[] {
  if (!skill || !allowedCapabilities(skill).includes('connector')) return [];
  return doc.connectors
    .filter((c) => connectorUsableBy(c, 'apps', skill.id) && connectorAvailability(c).available)
    // Une application ne modifie jamais un service : seules les lectures lui sont ouvertes.
    .flatMap((c) => c.operations.filter((o) => o.effect === 'read').map((o) => `${c.id}.${o.id}`));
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
  effect: 'read' | 'write';
  available: boolean;
  reason: string | null;
  /** Identifiant du connecteur, et s'il demande à chaque utilisateur de se connecter (OAuth 2.0 Authorization Code). */
  connectorId: string;
  userAuthorization: boolean;
  /** L'opération renvoie un fichier (ADR-005). */
  file?: boolean;
}

export function describeOperation(ref: string, doc: ConnectorsDoc = currentConnectors().content): OperationInfo | null {
  const found = findOperation(ref, doc);
  if (!found) return null;
  const { connector: c, operation: o } = found;
  const a = connectorAvailability(c);
  return {
    ref,
    connector: c.name,
    provider: c.provider,
    label: o.label,
    description: o.description,
    effect: o.effect,
    available: a.available,
    reason: a.reason,
    connectorId: c.id,
    userAuthorization: needsUserAuthorization(c.auth),
    file: Boolean(o.output.file),
  };
}

/** Types de fichiers qu'une opération peut renvoyer, en clair (vide si elle ne renvoie pas de fichier). */
export function fileTypesText(o: Operation): string {
  if (!o.output.file) return '';
  const labels: Record<FileFamily, string> = { data: 'données (CSV, TSV, texte, JSON, XML)', office: 'document bureautique (Word, Excel, PowerPoint, OpenDocument)', pdf: 'PDF' };
  return (o.output.file.types ?? FILE_FAMILIES).map((f) => labels[f]).join(', ');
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
  // Texte : prompts/app.capacites.yaml (« operation »).
  return renderPrompt('app.capacites', 'operation', {
    ref,
    libelle: o.label,
    connecteur: c.name,
    fournisseur: c.provider ?? '',
    description: o.description ?? '',
    entrees: Object.entries(o.input)
      .map(([n, f]) => fieldDoc(n, f))
      .join(' ; '),
    reponse_filtree: Boolean(o.output.pick),
    champs_transmis: o.output.pick?.join(', ') ?? '',
    champs_utiles: o.output.fields?.join(' ; ') ?? '',
    exemple: o.example ? JSON.stringify(o.example) : '',
    interdit_dossier: !o.withFolderData,
    fichier: Boolean(o.output.file),
    types_fichier: fileTypesText(o),
  });
}

/** Adresse de retour OAuth 2.0 de la Forge, à enregistrer chez le fournisseur (identique pour tous les connecteurs). */
export function oauthRedirectUri(): string {
  const cfg = getAppConfig();
  const base = (cfg.publicUrl ?? `http://${cfg.server.host}:${cfg.server.port}`).replace(/\/+$/, '');
  return `${base}/api/oauth/callback`;
}
