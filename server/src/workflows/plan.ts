/**
 * Format d'un plan de workflow (ADR-002) : une description EN DONNÉES, jamais du code.
 *
 * L'IA, l'éditeur en cartes et l'agent produisent ce même objet ; la Forge le vérifie (workflows/verify.ts),
 * puis l'exécuteur (workflows/engine.ts) l'interprète, dans la Forge aujourd'hui, sur un nœud Rundeck demain.
 *
 * Ce fichier n'importe rien de la Forge (base, configuration) : l'exécuteur, lancé dans un processus séparé,
 * doit pouvoir le charger seul.
 *
 * Valeurs : une étape ne contient jamais d'expression libre. Chaque paramètre est
 * - une valeur fixe       { kind: 'literal', value: 12 }
 * - une référence         { kind: 'ref', path: 'steps.recherche.results' }  (pastille dans l'éditeur)
 * - un texte à trous      { kind: 'template', text: 'Bonjour {{inputs.nom}}' }
 * - un calcul             { kind: 'calc', fn: 'round', args: [<valeur>, <valeur>] }  (liste fermée : workflows/calc.ts)
 * - selon les cas         { kind: 'cases', cases: [{ condition, value }], otherwise: <valeur> }  (le premier cas vrai)
 *
 * Racines des références : inputs.<nom> (lancement), steps.<étape> (résultat d'une étape précédente),
 * vars.<nom> (valeur retenue par « Retenir », ou liste cumulée par « Ajouter à une liste »), <élément> et
 * <élément>_position dans une boucle.
 *
 * Fichiers : le plan déclare des EMPLACEMENTS (comme les outils), jamais de chemin. Où qu'il s'exécute, chaque
 * emplacement est relié à un vrai dossier par ailleurs : racine déclarée par l'administrateur côté serveur
 * (workflows/files.ts), plus tard dossier choisi dans le navigateur pour un essai sur le poste.
 */
import { z } from 'zod';
import { asText, CALC_NAMES, compareValues, runCalc, type CalcName } from './calc.ts';

export { asText };

export const PLAN_FORMAT = 1;

/** Identifiant d'une étape, d'une entrée, d'une variable ou d'un élément de boucle. */
export const NAME = /^[a-z][a-z0-9_]{0,31}$/;
/**
 * Chemin d'une référence : une racine puis des segments (clé ou position). Un segment peut contenir espaces et
 * accents (colonne « Montant HT » d'un CSV : ligne.Montant HT), mais ni point, ni accolade, ni crochet ; pour une colonne
 * dont le nom contient un point, le calcul « field » prend le nom en valeur.
 */
const SEGMENT_CHAR = '.{}\\[\\]"`\\\\\\u0000-\\u001f'; // ni point, ni accolade, ni crochet, guillemet, contre-oblique
const SEGMENT = `[^${SEGMENT_CHAR}\\s](?:[^${SEGMENT_CHAR}]{0,62}[^${SEGMENT_CHAR}\\s])?`;
export const REF_PATH = new RegExp(`^[a-z][a-z0-9_]{0,31}(\\.${SEGMENT}){0,12}$`);
const OPERATION = /^[a-z][a-z0-9-]{1,31}\.[a-z][a-z0-9_-]{1,31}$/;
const TEMPLATE_REF = /\{\{\s*([^{}]*?)\s*\}\}/g;

/** Formats de fichier lus et écrits par les workflows (workflows/formats). */
export const FILE_FORMATS = ['text', 'json', 'csv', 'excel', 'pdf'] as const;
export type FileFormat = (typeof FILE_FORMATS)[number];

/** Extensions qu'un format peut écrire : jamais de contenu dont la nature ne correspond pas au nom. */
export const FORMAT_WRITE_EXTENSIONS: Record<FileFormat, string[]> = {
  text: ['.txt', '.md', '.csv', '.tsv', '.json', '.xml'],
  json: ['.json', '.txt'],
  csv: ['.csv', '.tsv', '.txt'],
  excel: ['.xlsx', '.xls', '.ods'],
  pdf: ['.pdf'],
};
/** Extensions qu'un format sait lire. */
export const FORMAT_READ_EXTENSIONS: Partial<Record<FileFormat, string[]>> = {
  excel: ['.xlsx', '.xls', '.ods', '.xlsm', '.csv'],
  pdf: ['.pdf'],
};

export const extensionOf = (path: string) => (path.match(/\.[^./\\]+$/)?.[0] ?? '').toLowerCase();

/** Extensions que la Forge accepte d'ÉCRIRE (mêmes règles que les outils : jamais d'exécutable, de script ni de page web). */
export const WRITE_EXTENSIONS = ['.xlsx', '.xls', '.ods', '.csv', '.tsv', '.txt', '.md', '.json', '.xml', '.pdf', '.docx', '.pptx', '.png', '.jpg', '.jpeg'];

const name = (what: string) => z.string().regex(NAME, `${what} en minuscules, sans espace ni accent (ex. "resultat")`);

export type Value =
  | { kind: 'literal'; value: string | number | boolean | null }
  | { kind: 'ref'; path: string }
  | { kind: 'template'; text: string }
  | { kind: 'calc'; fn: CalcName; args: Value[] }
  | { kind: 'cases'; cases: { condition: Condition; value: Value }[]; otherwise?: Value };

export const COMPARISONS = ['eq', 'ne', 'gt', 'ge', 'lt', 'le', 'contains', 'not_contains', 'starts_with', 'ends_with', 'empty', 'not_empty'] as const;
export type Comparison = (typeof COMPARISONS)[number];
export interface Rule {
  left: Value;
  op: Comparison;
  right?: Value;
}
export interface Condition {
  match: 'all' | 'any';
  rules: Rule[];
}

export const ValueSchema: z.ZodType<Value, z.ZodTypeDef, unknown> = z.lazy(() =>
  z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('literal'), value: z.union([z.string().max(10_000), z.number(), z.boolean(), z.null()]) }).strict(),
    z.object({ kind: z.literal('ref'), path: z.string().regex(REF_PATH, 'référence invalide (ex. "steps.recherche.total")') }).strict(),
    z.object({ kind: z.literal('template'), text: z.string().max(10_000) }).strict(),
    z
      .object({
        kind: z.literal('calc'),
        fn: z.enum(CALC_NAMES, { errorMap: () => ({ message: `calcul inconnu (calculs permis : ${CALC_NAMES.join(', ')})` }) }),
        args: z.array(ValueSchema).max(10).default([]),
      })
      .strict(),
    z
      .object({
        kind: z.literal('cases'),
        cases: z.array(z.object({ condition: ConditionSchema, value: ValueSchema }).strict()).min(1).max(20),
        otherwise: ValueSchema.optional(),
      })
      .strict(),
  ]),
);

/** Comparaisons sans valeur de droite. */
export const UNARY: readonly Comparison[] = ['empty', 'not_empty'];

export const RuleSchema: z.ZodType<Rule, z.ZodTypeDef, unknown> = z.lazy(() =>
  z.object({ left: ValueSchema, op: z.enum(COMPARISONS), right: ValueSchema.optional() }).strict(),
);
export const ConditionSchema: z.ZodType<Condition, z.ZodTypeDef, unknown> = z.lazy(() =>
  z.object({ match: z.enum(['all', 'any']).default('all'), rules: z.array(RuleSchema).min(1).max(10) }).strict(),
);

const extension = z
  .string()
  .transform((x) => x.trim().toLowerCase())
  .pipe(z.string().regex(/^\.[a-z0-9]{1,8}$/, 'extension attendue sous la forme ".csv"'));

/** Emplacement de fichiers déclaré par le plan : un nom et des droits, jamais un chemin. */
export const LocationSchema = z
  .object({
    id: name("Identifiant d'emplacement"),
    label: z.string().trim().min(1).max(80),
    /** read : lister et lire ; write : déposer ; read_write : tout, y compris déplacer des fichiers hors de l'emplacement. */
    access: z.enum(['read', 'write', 'read_write']),
    /** Extensions permises dans cet emplacement (absent : toutes celles que la racine permet). */
    accept: z.array(extension).max(20).optional(),
  })
  .strict();
export type Location = z.infer<typeof LocationSchema>;
export type Access = Location['access'];

export const canRead = (a: Access) => a === 'read' || a === 'read_write';
export const canWrite = (a: Access) => a === 'write' || a === 'read_write';

const base = {
  id: name("Identifiant d'étape"),
  /** Titre affiché sur la carte (facultatif : à défaut, l'éditeur en compose un). */
  title: z.string().max(120).optional(),
};

const OnErrorSchema: z.ZodType<OnError, z.ZodTypeDef, unknown> = z.lazy(() =>
  z
    .object({ action: z.enum(['continue', 'fallback']), value: ValueSchema.optional() })
    .strict()
    .refine((o) => o.action !== 'fallback' || o.value, 'En cas d’erreur : indiquez la valeur de repli'),
);
const recoverable = { on_error: OnErrorSchema.optional() };

/**
 * Que faire si l'étape échoue (connecteur, fichier) ? Absent : arrêter le workflow. continue : le résultat de l'étape
 * devient { error: { kind, message } } et le workflow poursuit ; fallback : le résultat devient la valeur de repli.
 */
export interface OnError {
  action: 'continue' | 'fallback';
  value?: Value;
}

/** Natures d'échec exposées dans steps.<id>.error.kind. */
export const ERROR_KINDS = ['timeout', 'network', 'quota', 'daily_quota', 'not_found', 'refused', 'unavailable', 'invalid_response', 'invalid_input', 'file', 'error'] as const;

/** Étapes dont l'échec peut être contourné (« En cas d'erreur »). */
export const RECOVERABLE_STEPS = ['connector', 'list_files', 'read_file', 'write_file', 'append_file', 'move_file', 'agent'] as const;

export type Step =
  | { id: string; title?: string; type: 'connector'; operation: string; input: Record<string, Value>; timeout_s?: number; retries?: number; save_to?: string; save_path?: Value; on_error?: OnError }
  | { id: string; title?: string; type: 'for_each'; items: Value; as: string; steps: Step[]; collect?: Collect }
  | { id: string; title?: string; type: 'if'; condition: Condition; then: Step[]; else: Step[] }
  | { id: string; title?: string; type: 'set'; values: Record<string, Value> }
  | { id: string; title?: string; type: 'output'; label: string; value: Value }
  | { id: string; title?: string; type: 'stop'; outcome: 'success' | 'failure'; message?: Value }
  | { id: string; title?: string; type: 'list_files'; location: string; folder?: Value; pattern?: string; recursive: boolean; on_error?: OnError }
  | { id: string; title?: string; type: 'read_file'; location: string; path: Value; as: FileFormat; delimiter?: Delimiter; header: boolean; sheet?: Value; on_error?: OnError }
  | {
      id: string;
      title?: string;
      type: 'write_file';
      location: string;
      path: Value;
      content: Value;
      as: FileFormat;
      if_exists: IfExists;
      delimiter?: Delimiter;
      sheet?: string;
      heading?: Value;
      orientation?: 'portrait' | 'landscape';
      on_error?: OnError;
    }
  | { id: string; title?: string; type: 'transform'; items: Value; as: string; operations: Operation[] }
  | { id: string; title?: string; type: 'append'; list: string; add: AppendMode; value?: Value; columns: Record<string, Value> }
  | {
      id: string;
      title?: string;
      type: 'append_file';
      location: string;
      path: Value;
      add: AppendMode;
      value?: Value;
      columns: Record<string, Value>;
      as: AppendFormat;
      delimiter?: Delimiter;
      sheet?: string;
      if_exists: IfExists;
      on_error?: OnError;
    }
  | { id: string; title?: string; type: 'move_file'; from: string; path: Value; to: string; folder?: Value; if_exists: IfExists; on_error?: OnError }
  | {
      id: string;
      title?: string;
      type: 'read_store';
      tool: string;
      store: string;
      read: StoreRead;
      where?: Record<string, Value>;
      limit?: number;
      name?: Value;
      as: FileFormat;
      delimiter?: Delimiter;
      header: boolean;
      sheet?: Value;
      on_error?: OnError;
    }
  | {
      id: string;
      title?: string;
      type: 'write_store';
      tool: string;
      store: string;
      write: StoreWrite;
      record_id?: Value;
      value?: Value;
      fields?: Record<string, Value>;
      name?: Value;
      content?: Value;
      as: FileFormat;
      delimiter?: Delimiter;
      sheet?: string;
      heading?: Value;
      orientation?: 'portrait' | 'landscape';
      on_error?: OnError;
    }
  | { id: string; title?: string; type: 'agent'; agent: string; result?: AgentResultKind; input: Record<string, Value>; documents: AgentDocument[]; files_to?: string; files_folder?: Value; on_error?: OnError };

/**
 * Ce qu'on attend de l'agent : « json » (son résultat structuré, champs réutilisables), « text » (une réponse rédigée,
 * steps.<id>.reponse), « files » (des fichiers produits par l'interpréteur de code, déposés dans files_to).
 * Absent : « json » si l'agent rend un résultat structuré, sinon « text ».
 */
export type AgentResultKind = 'json' | 'text' | 'files';
export const AGENT_RESULT_KINDS = ['json', 'text', 'files'] as const;

/**
 * Document confié à un agent : un fichier d'un emplacement (chemin relatif), lu avec les droits du propriétaire du
 * workflow et transmis tel quel (PDF, image, texte…) ; l'agent en extrait ce que demande sa fiche.
 */
export interface AgentDocument {
  location: string;
  /** Un fichier : son chemin dans l'emplacement (ex. fichier.path). */
  path?: Value;
  /** Plusieurs fichiers : une liste (ex. steps.liste), de chemins ou d'objets « fichier » (champ path). */
  list?: Value;
}

/**
 * Lignes de documents d'une étape agent, au plus. Chaque ligne désigne un fichier, ou une LISTE de fichiers (le
 * résultat de « Lister des fichiers », un paquet découpé…) : le nombre total de fichiers confiés est plafonné à
 * l'exécution (réglage de l'administration, limits.maxAgentDocuments).
 */
export const MAX_AGENT_DOCUMENTS = 5;

/**
 * Ajouter à une liste, ou à un fichier : « row » ajoute une ligne (l'objet « value » s'il y en a un, complété par les
 * colonnes) ; « rows » ajoute toutes les lignes de la liste « value », chacune complétée par les colonnes (ex. la
 * colonne « Source » = le fichier d'origine).
 */
export const APPEND_MODES = ['row', 'rows'] as const;
export type AppendMode = (typeof APPEND_MODES)[number];
/** Fichier rempli au fil de l'exécution : CSV (ajout réel), ou Excel (converti à la fin). */
export const APPEND_FORMATS = ['csv', 'excel'] as const;
export type AppendFormat = (typeof APPEND_FORMATS)[number];

/**
 * Espaces de stockage d'un outil (données ou fichiers), lus ou écrits par un workflow avec les droits de son
 * propriétaire : ses données personnelles dans l'outil, ou les espaces communs.
 * records : éléments d'un espace de données ; file_list / file : fichiers d'un espace de fichiers.
 */
export const STORE_READS = ['records', 'file_list', 'file'] as const;
export type StoreRead = (typeof STORE_READS)[number];
/** record : ajoute ou remplace un élément (espace de données) ; file : dépose un fichier, qui remplace celui du même nom. */
export const STORE_WRITES = ['record', 'file'] as const;
export type StoreWrite = (typeof STORE_WRITES)[number];
const TOOL_ID = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/, "identifiant d'outil invalide");
const AGENT_ID = z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9_-]+$/, "identifiant d'agent invalide");
const STORE_ID = z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/, "identifiant d'espace invalide");

/**
 * Lignes récupérées par une boucle : une par passage, évaluée après les étapes du passage. La ligne part de l'élément
 * parcouru (s'il s'agit d'une ligne) et reçoit les colonnes calculées. Résultat de la boucle : { count, rows }.
 */
export interface Collect {
  item: boolean;
  columns: Record<string, Value>;
}

export const DELIMITERS = [';', ',', '\t', '|'] as const;
export type Delimiter = (typeof DELIMITERS)[number];

/** Nom de colonne d'un tableau (en-tête CSV ou Excel, clé d'un objet) : texte libre, jamais interprété. */
const column = z
  .string()
  .trim()
  .min(1, 'nom de colonne vide')
  .max(64)
  .refine((c) => c !== '__proto__' && c !== 'constructor' && c !== 'prototype', 'nom de colonne réservé');

export const AGGREGATES = ['count', 'count_distinct', 'sum', 'average', 'min', 'max', 'first', 'last', 'join'] as const;
export type Aggregate = (typeof AGGREGATES)[number];

/**
 * Opérations d'une étape « Traiter » : appliquées dans l'ordre à une liste de lignes. Les valeurs et conditions
 * d'une opération voient la ligne en cours sous le nom choisi par l'étape (« ligne » par défaut).
 */
export type Operation =
  | { op: 'filter'; condition: Condition }
  | { op: 'compute'; column: string; value?: Value; cases?: { condition: Condition; value: Value }[]; otherwise?: Value }
  | { op: 'select'; columns: string[] }
  | { op: 'remove'; columns: string[] }
  | { op: 'rename'; columns: { from: string; to: string }[] }
  | { op: 'sort'; by: { column: string; order: 'asc' | 'desc' }[] }
  | { op: 'group'; by: string[]; aggregates: { fn: Aggregate; column?: string; as: string }[] }
  | { op: 'distinct'; columns: string[] }
  | { op: 'limit'; count: number; offset: number };

export const OperationSchema = z.discriminatedUnion('op', [
  z.object({ op: z.literal('filter'), condition: ConditionSchema }).strict(),
  z
    .object({
      op: z.literal('compute'),
      column,
      value: ValueSchema.optional(),
      cases: z.array(z.object({ condition: ConditionSchema, value: ValueSchema }).strict()).min(1).max(20).optional(),
      otherwise: ValueSchema.optional(),
    })
    .strict(),
  z.object({ op: z.literal('select'), columns: z.array(column).min(1).max(100) }).strict(),
  z.object({ op: z.literal('remove'), columns: z.array(column).min(1).max(100) }).strict(),
  z.object({ op: z.literal('rename'), columns: z.array(z.object({ from: column, to: column }).strict()).min(1).max(100) }).strict(),
  z
    .object({ op: z.literal('sort'), by: z.array(z.object({ column, order: z.enum(['asc', 'desc']).default('asc') }).strict()).min(1).max(5) })
    .strict(),
  z
    .object({
      op: z.literal('group'),
      by: z.array(column).max(5).default([]),
      aggregates: z.array(z.object({ fn: z.enum(AGGREGATES), column: column.optional(), as: column }).strict()).max(20).default([]),
    })
    .strict(),
  z.object({ op: z.literal('distinct'), columns: z.array(column).max(20).default([]) }).strict(),
  z.object({ op: z.literal('limit'), count: z.number().int().min(0).max(1_000_000), offset: z.number().int().min(0).default(0) }).strict(),
]).superRefine((o, ctx) => {
  if (o.op === 'compute' && (o.value ? Boolean(o.cases || o.otherwise) : !o.cases))
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Calculer : une valeur, ou des cas (avec éventuellement « sinon »), mais pas les deux' });
}) as z.ZodType<Operation, z.ZodTypeDef, unknown>;

/** Fichier déjà présent à l'arrivée : jamais d'écrasement ; échec, ou nouveau nom (« rapport (2).csv »). */
export type IfExists = 'fail' | 'rename';

export type StepType = Step['type'];

export const StepSchema: z.ZodType<Step, z.ZodTypeDef, unknown> = z.lazy(() =>
  z.discriminatedUnion('type', [
    z
      .object({
        ...base,
        type: z.literal('connector'),
        operation: z.string().regex(OPERATION, 'opération attendue sous la forme "connecteur.operation"'),
        input: z.record(z.string().regex(/^[a-z][a-z0-9_]{0,31}$/), ValueSchema).default({}),
        /** Délai de réponse (secondes) et nouvelles tentatives : à la place des réglages du connecteur. */
        timeout_s: z.number().int().min(1).max(60).optional(),
        retries: z.number().int().min(0).max(3).optional(),
        /**
         * Opération qui renvoie un fichier (ADR-005) : emplacement où le déposer (nouveau nom s'il existe), et chemin
         * facultatif dans l'emplacement (sinon, le nom donné par le service). L'extension est celle du type reconnu.
         */
        save_to: name('Emplacement').optional(),
        save_path: ValueSchema.optional(),
        ...recoverable,
      })
      .strict(),
    z
      .object({
        ...base,
        type: z.literal('for_each'),
        items: ValueSchema,
        as: name("Nom de l'élément"),
        steps: z.array(StepSchema).max(50),
        collect: z
          .object({ item: z.boolean().default(true), columns: z.record(column, ValueSchema).default({}) })
          .strict()
          .refine((c) => c.item || Object.keys(c.columns).length > 0, "Récupérer : partez de l'élément, ou ajoutez au moins une colonne")
          .refine((c) => Object.keys(c.columns).length <= 50, '50 colonnes au plus')
          .optional(),
      })
      .strict(),
    z
      .object({
        ...base,
        type: z.literal('if'),
        condition: ConditionSchema,
        then: z.array(StepSchema).max(50).default([]),
        else: z.array(StepSchema).max(50).default([]),
      })
      .strict(),
    z
      .object({ ...base, type: z.literal('set'), values: z.record(z.string().regex(NAME), ValueSchema).refine((v) => Object.keys(v).length > 0, 'au moins une valeur') })
      .strict(),
    z.object({ ...base, type: z.literal('output'), label: z.string().trim().min(1).max(120), value: ValueSchema }).strict(),
    z.object({ ...base, type: z.literal('stop'), outcome: z.enum(['success', 'failure']).default('success'), message: ValueSchema.optional() }).strict(),
    z
      .object({
        ...base,
        type: z.literal('list_files'),
        location: name("Emplacement"),
        folder: ValueSchema.optional(),
        /** Filtre sur le nom : « * » et « ? », plusieurs motifs séparés par « ; » (ex. "*.csv;*.txt"). */
        pattern: z.string().trim().max(200).regex(/^[^/\\]*$/, 'motif sans dossier (ex. "*.csv")').optional(),
        recursive: z.boolean().default(false),
        ...recoverable,
      })
      .strict(),
    z
      .object({
        ...base,
        type: z.literal('read_file'),
        location: name('Emplacement'),
        path: ValueSchema,
        as: z.enum(FILE_FORMATS).default('text'),
        /** CSV : séparateur (deviné s'il est absent). */
        delimiter: z.enum(DELIMITERS).optional(),
        /** CSV et Excel : la première ligne donne les noms de colonnes. */
        header: z.boolean().default(true),
        /** Excel : feuille lue (la première par défaut). */
        sheet: ValueSchema.optional(),
        ...recoverable,
      })
      .strict(),
    z
      .object({
        ...base,
        type: z.literal('write_file'),
        location: name('Emplacement'),
        path: ValueSchema,
        content: ValueSchema,
        as: z.enum(FILE_FORMATS).default('text'),
        if_exists: z.enum(['fail', 'rename']).default('rename'),
        /** CSV : séparateur (« ; » par défaut, comme Excel en France). */
        delimiter: z.enum(DELIMITERS).optional(),
        /** Excel : nom de la feuille (une seule liste de lignes). */
        sheet: z.string().trim().min(1).max(31).optional(),
        /** PDF : titre en tête du document, et orientation des pages. */
        heading: ValueSchema.optional(),
        orientation: z.enum(['portrait', 'landscape']).optional(),
        ...recoverable,
      })
      .strict(),
    z
      .object({
        ...base,
        type: z.literal('transform'),
        items: ValueSchema,
        /** Nom de la ligne en cours dans les valeurs et conditions des opérations. */
        as: name('Nom de la ligne').default('ligne'),
        operations: z.array(OperationSchema).min(1).max(20),
      })
      .strict(),
    z
      .object({
        ...base,
        type: z.literal('move_file'),
        from: name('Emplacement de départ'),
        path: ValueSchema,
        to: name("Emplacement d'arrivée"),
        folder: ValueSchema.optional(),
        if_exists: z.enum(['fail', 'rename']).default('rename'),
        ...recoverable,
      })
      .strict(),
    z
      .object({
        ...base,
        type: z.literal('read_store'),
        tool: TOOL_ID,
        store: STORE_ID,
        read: z.enum(STORE_READS),
        /** Éléments : filtre d'égalité sur des champs de premier niveau. */
        where: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/), ValueSchema).optional(),
        limit: z.number().int().min(1).max(10_000).optional(),
        /** Fichier lu (par son nom), et son format. */
        name: ValueSchema.optional(),
        as: z.enum(FILE_FORMATS).default('text'),
        delimiter: z.enum(DELIMITERS).optional(),
        header: z.boolean().default(true),
        sheet: ValueSchema.optional(),
        ...recoverable,
      })
      .strict(),
    z
      .object({
        ...base,
        type: z.literal('write_store'),
        tool: TOOL_ID,
        store: STORE_ID,
        write: z.enum(STORE_WRITES),
        /** Élément : identifiant (attribué par la Forge s'il est absent) et contenu (un objet). */
        record_id: ValueSchema.optional(),
        /** Un objet issu du workflow (ex. l'élément d'une boucle), ou des champs un à un ; les deux : les champs complètent. */
        value: ValueSchema.optional(),
        fields: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/), ValueSchema).optional(),
        /** Fichier : nom, contenu et format. */
        name: ValueSchema.optional(),
        content: ValueSchema.optional(),
        as: z.enum(FILE_FORMATS).default('text'),
        delimiter: z.enum(DELIMITERS).optional(),
        sheet: z.string().trim().min(1).max(31).optional(),
        heading: ValueSchema.optional(),
        orientation: z.enum(['portrait', 'landscape']).optional(),
        ...recoverable,
      })
      .strict(),
    z
      .object({
        ...base,
        type: z.literal('append'),
        /** Liste cumulée, lue ensuite dans vars.<list> (créée vide au premier ajout). */
        list: name('Nom de la liste'),
        add: z.enum(APPEND_MODES).default('row'),
        value: ValueSchema.optional(),
        columns: z.record(column, ValueSchema).default({}),
      })
      .strict(),
    z
      .object({
        ...base,
        type: z.literal('append_file'),
        location: name('Emplacement'),
        /** Nom du fichier final (.csv ou .xlsx) ; il n'apparaît qu'à la fin de l'exécution, complet. */
        path: ValueSchema,
        add: z.enum(APPEND_MODES).default('row'),
        value: ValueSchema.optional(),
        columns: z.record(column, ValueSchema).default({}),
        as: z.enum(APPEND_FORMATS).default('csv'),
        delimiter: z.enum(DELIMITERS).optional(),
        sheet: z.string().trim().min(1).max(31).optional(),
        if_exists: z.enum(['fail', 'rename']).default('rename'),
        ...recoverable,
      })
      .strict(),
    z
      .object({
        ...base,
        type: z.literal('agent'),
        /** Agent du Studio, utilisé avec les droits du propriétaire du workflow. */
        agent: AGENT_ID,
        /** Résultat attendu : structuré (json), réponse rédigée (text) ou fichiers produits (files). */
        result: z.enum(AGENT_RESULT_KINDS).optional(),
        /** Paramètres transmis à l'agent (son « contexte ») : valeurs du workflow. */
        input: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,40}$/), ValueSchema).default({}),
        /** Documents joints : fichiers d'emplacements, lus au moment de l'étape. */
        documents: z
          .array(
            z.object({ location: name('Emplacement'), path: ValueSchema.optional(), list: ValueSchema.optional() }).strict(),
          )
          .max(MAX_AGENT_DOCUMENTS, `${MAX_AGENT_DOCUMENTS} lignes de documents au plus par étape`)
          .default([]),
        /**
         * Fichiers produits par l'agent (interpréteur de code : tableau, graphique…) : déposés dans cet emplacement, sous
         * leur nom (nouveau nom s'il existe déjà). Absent : les fichiers produits sont ignorés.
         */
        files_to: name('Emplacement').optional(),
        /** Sous-dossier de « files_to » où déposer les fichiers produits (créé au besoin), ex. un nom horodaté. */
        files_folder: ValueSchema.optional(),
        ...recoverable,
      })
      .strict(),
  ]).superRefine((s, ctx) => {
    const issue = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, message });
    if (s.type === 'append' || s.type === 'append_file') {
      const what = s.type === 'append' ? 'Ajouter à une liste' : 'Ajouter à un fichier';
      const cols = Object.keys(s.columns as Record<string, unknown>).length;
      if (s.add === 'rows' ? !s.value : !s.value && !cols) issue(`${what} : indiquez la ligne (un objet ou des colonnes), ou la liste de lignes à ajouter`);
      if (cols > 50) issue(`${what} : 50 colonnes au plus`);
    }
    if (s.type === 'agent')
      for (const d of s.documents as { path?: unknown; list?: unknown }[])
        if (Boolean(d.path) === Boolean(d.list)) issue('Document confié : un fichier (path) ou une liste de fichiers (list), pas les deux');
  }),
);

export const TriggerInputSchema = z
  .object({
    name: name("Nom de l'entrée"),
    label: z.string().trim().min(1).max(120),
    type: z.enum(['string', 'number', 'boolean']).default('string'),
    required: z.boolean().default(false),
    default: z.union([z.string().max(2000), z.number(), z.boolean()]).optional(),
  })
  .strict();
export type TriggerInput = z.infer<typeof TriggerInputSchema>;

/** Déclencheurs : lancement manuel seulement pour l'instant (planification et événements avec Rundeck). */
export const TriggerSchema = z
  .object({ type: z.literal('manual'), inputs: z.array(TriggerInputSchema).max(20).default([]) })
  .strict();

export const PlanSchema = z
  .object({
    format: z.literal(PLAN_FORMAT).default(PLAN_FORMAT),
    name: z.string().trim().min(1).max(120),
    description: z.string().max(2000).default(''),
    trigger: TriggerSchema.default({ type: 'manual', inputs: [] }),
    locations: z.array(LocationSchema).max(10).default([]),
    steps: z.array(StepSchema).max(50),
    /**
     * Limites propres au workflow (facultatives), sous les plafonds de l'administration : durée (minutes),
     * appels de connecteurs, demandes à des agents, éléments par boucle. Absentes : les plafonds s'appliquent.
     */
    limits: z
      .object({
        timeout_min: z.number().int().min(1).max(240).optional(),
        connector_calls: z.number().int().min(1).max(1_000_000).optional(),
        agent_calls: z.number().int().min(0).max(100_000).optional(),
        iterations: z.number().int().min(1).max(1_000_000).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type Plan = z.infer<typeof PlanSchema>;

// ------------------------------------------------------------------ Parcours

/** Sous-listes d'étapes d'une étape (boucle, branches). */
export function children(step: Step): { key: 'steps' | 'then' | 'else'; steps: Step[] }[] {
  if (step.type === 'for_each') return [{ key: 'steps', steps: step.steps }];
  if (step.type === 'if') return [{ key: 'then', steps: step.then }, { key: 'else', steps: step.else }];
  return [];
}

/** Toutes les étapes, en profondeur, dans l'ordre du plan. */
export function walk(steps: readonly Step[], visit: (s: Step, depth: number) => void, depth = 0): void {
  for (const s of steps) {
    visit(s, depth);
    for (const c of children(s)) walk(c.steps, visit, depth + 1);
  }
}

/** Opérations de connecteurs utilisées par le plan (sa « déclaration »). */
export function planOperations(plan: Pick<Plan, 'steps'>): string[] {
  const ops = new Set<string>();
  walk(plan.steps, (s) => {
    if (s.type === 'connector') ops.add(s.operation);
  });
  return [...ops].sort();
}

/** Agents du Studio sollicités par le plan. */
export function planAgents(plan: Pick<Plan, 'steps'>): string[] {
  const ids = new Set<string>();
  walk(plan.steps, (s) => {
    if (s.type === 'agent') ids.add(s.agent);
  });
  return [...ids].sort();
}

/**
 * Valeurs d'une étape (hors sous-étapes), avec leur emplacement pour les messages ; row : évaluée pour chaque ligne
 * d'un traitement ; afterLoop : évaluée à la fin de chaque passage d'une boucle (elle voit l'élément et les étapes du passage).
 */
export function stepValues(step: Step): { where: string; value: Value; row?: boolean; afterLoop?: boolean }[] {
  const fallback = 'on_error' in step && step.on_error?.value ? [{ where: 'valeur de repli', value: step.on_error.value }] : [];
  return [...ownValues(step), ...fallback];
}

function ownValues(step: Step): { where: string; value: Value; row?: boolean; afterLoop?: boolean }[] {
  switch (step.type) {
    case 'agent':
      return [
        ...Object.entries(step.input).map(([k, value]) => ({ where: `paramètre « ${k} »`, value })),
        ...step.documents.flatMap((d, i) => [d.path, d.list].filter((v): v is Value => Boolean(v)).map((value) => ({ where: `document ${i + 1}`, value }))),
        ...(step.files_folder ? [{ where: 'sous-dossier des fichiers produits', value: step.files_folder }] : []),
      ];
    case 'append':
    case 'append_file':
      return [
        ...(step.type === 'append_file' ? [{ where: 'fichier', value: step.path }] : []),
        ...(step.value ? [{ where: step.add === 'rows' ? 'lignes ajoutées' : 'ligne ajoutée', value: step.value }] : []),
        ...Object.entries(step.columns).map(([k, value]) => ({ where: `colonne « ${k} »`, value })),
      ];
    case 'transform':
      return [
        { where: 'liste traitée', value: step.items },
        ...step.operations.flatMap((o, i) => {
          const where = `opération ${i + 1}`;
          const cond = (c: Condition) => c.rules.flatMap((r) => [r.left, ...(r.right ? [r.right] : [])]).map((value) => ({ where, value, row: true }));
          if (o.op === 'filter') return cond(o.condition);
          if (o.op !== 'compute') return [];
          return [
            ...(o.value ? [{ where, value: o.value, row: true }] : []),
            ...(o.cases ?? []).flatMap((c) => [...cond(c.condition), { where, value: c.value, row: true }]),
            ...(o.otherwise ? [{ where, value: o.otherwise, row: true }] : []),
          ];
        }),
      ];
    case 'connector':
      return Object.entries(step.input).map(([k, v]) => ({ where: `paramètre « ${k} »`, value: v }));
    case 'for_each':
      return [
        { where: 'liste parcourue', value: step.items },
        ...Object.entries(step.collect?.columns ?? {}).map(([k, v]) => ({ where: `colonne récupérée « ${k} »`, value: v, afterLoop: true })),
      ];
    case 'if':
      return step.condition.rules.flatMap((r, i) => [
        { where: `condition ${i + 1}`, value: r.left },
        ...(r.right ? [{ where: `condition ${i + 1}`, value: r.right }] : []),
      ]);
    case 'set':
      return Object.entries(step.values).map(([k, v]) => ({ where: `valeur « ${k} »`, value: v }));
    case 'output':
      return [{ where: 'valeur affichée', value: step.value }];
    case 'stop':
      return step.message ? [{ where: 'message', value: step.message }] : [];
    case 'list_files':
      return step.folder ? [{ where: 'sous-dossier', value: step.folder }] : [];
    case 'read_file':
      return [{ where: 'fichier', value: step.path }, ...(step.sheet ? [{ where: 'feuille', value: step.sheet }] : [])];
    case 'write_file':
      return [
        { where: 'fichier', value: step.path },
        { where: 'contenu', value: step.content },
        ...(step.heading ? [{ where: 'titre du document', value: step.heading }] : []),
      ];
    case 'move_file':
      return [{ where: 'fichier', value: step.path }, ...(step.folder ? [{ where: 'sous-dossier', value: step.folder }] : [])];
    case 'read_store':
      return [
        ...Object.entries(step.where ?? {}).map(([k, value]) => ({ where: `filtre « ${k} »`, value })),
        ...(step.name ? [{ where: 'fichier', value: step.name }] : []),
        ...(step.sheet ? [{ where: 'feuille', value: step.sheet }] : []),
      ];
    case 'write_store':
      return [
        ...(step.record_id ? [{ where: "identifiant de l'élément", value: step.record_id }] : []),
        ...(step.value ? [{ where: 'élément', value: step.value }] : []),
        ...Object.entries(step.fields ?? {}).map(([k, value]) => ({ where: `champ « ${k} »`, value })),
        ...(step.name ? [{ where: 'fichier', value: step.name }] : []),
        ...(step.content ? [{ where: 'contenu', value: step.content }] : []),
        ...(step.heading ? [{ where: 'titre du document', value: step.heading }] : []),
      ];
  }
}

/** Espaces d'outils utilisés par le plan, avec le droit nécessaire (« outil/espace »). */
export function planStores(plan: Pick<Plan, 'steps'>): { read: string[]; write: string[] } {
  const read = new Set<string>();
  const write = new Set<string>();
  walk(plan.steps, (s) => {
    if (s.type === 'read_store') read.add(`${s.tool}/${s.store}`);
    if (s.type === 'write_store') write.add(`${s.tool}/${s.store}`);
  });
  return { read: [...read].sort(), write: [...write].sort() };
}

/** Emplacements utilisés par une étape, avec le droit nécessaire. */
export function stepLocations(step: Step): { location: string; need: 'read' | 'write' | 'read_write' }[] {
  switch (step.type) {
    case 'list_files':
    case 'read_file':
      return [{ location: step.location, need: 'read' }];
    case 'write_file':
    case 'append_file':
      return [{ location: step.location, need: 'write' }];
    case 'connector':
      return step.save_to ? [{ location: step.save_to, need: 'write' }] : [];
    case 'agent':
      return [
        ...[...new Set(step.documents.map((d) => d.location))].map((location) => ({ location, need: 'read' as const })),
        ...(step.files_to ? [{ location: step.files_to, need: 'write' as const }] : []),
      ];
    case 'move_file':
      // Déplacer retire le fichier de son emplacement de départ : il faut pouvoir y lire ET y écrire.
      return [
        { location: step.from, need: 'read_write' },
        { location: step.to, need: 'write' },
      ];
    default:
      return [];
  }
}

/** Chemins référencés par une valeur (une référence, ou les trous d'un texte). */
export function valueRefs(v: Value): string[] {
  if (v.kind === 'ref') return [v.path];
  if (v.kind === 'template') return [...v.text.matchAll(TEMPLATE_REF)].map((m) => m[1]);
  if (v.kind === 'calc') return v.args.flatMap(valueRefs);
  if (v.kind === 'cases')
    return [...v.cases.flatMap((c) => [...conditionValues(c.condition), c.value]), ...(v.otherwise ? [v.otherwise] : [])].flatMap(valueRefs);
  return [];
}

// ------------------------------------------------------------------ Résolution (exécution)

export type Scope = Record<string, unknown>;

/** Valeur d'un chemin dans la portée ; un chemin absent vaut null (comme un champ absent d'une réponse d'API). */
export function lookup(scope: Scope, path: string): unknown {
  let cur: unknown = scope;
  for (const seg of path.split('.')) {
    if (cur === null || cur === undefined) return null;
    if (Array.isArray(cur)) {
      if (seg === 'length') cur = cur.length;
      else if (/^\d+$/.test(seg)) cur = cur[Number(seg)];
      else return null;
    } else if (typeof cur === 'object') {
      cur = Object.prototype.hasOwnProperty.call(cur, seg) ? (cur as Record<string, unknown>)[seg] : null;
    } else return null;
  }
  return cur === undefined ? null : cur;
}

export function resolveValue(v: Value, scope: Scope): unknown {
  switch (v.kind) {
    case 'literal':
      return v.value;
    case 'ref':
      return lookup(scope, v.path);
    case 'template':
      return v.text.replace(TEMPLATE_REF, (_m, path: string) => (REF_PATH.test(path) ? asText(lookup(scope, path)) : ''));
    case 'calc':
      return runCalc(v.fn, v.args.map((a) => resolveValue(a, scope)));
    case 'cases': {
      const hit = v.cases.find((c) => evaluateCondition(c.condition, scope));
      return hit ? resolveValue(hit.value, scope) : v.otherwise ? resolveValue(v.otherwise, scope) : null;
    }
  }
}

/** Valeurs comparées par une condition (gauche et droite de chaque règle). */
export function conditionValues(c: Condition): Value[] {
  return c.rules.flatMap((r) => [r.left, ...(r.right ? [r.right] : [])]);
}

const isEmptyValue = (v: unknown) =>
  v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0) || (typeof v === 'object' && !Array.isArray(v) && Object.keys(v as object).length === 0);

const compare = compareValues;

export function evaluateRule(r: Rule, scope: Scope): boolean {
  const left = resolveValue(r.left, scope);
  const right = r.right ? resolveValue(r.right, scope) : null;
  switch (r.op) {
    case 'empty':
      return isEmptyValue(left);
    case 'not_empty':
      return !isEmptyValue(left);
    case 'eq':
      return compare(left, right) === 0 || JSON.stringify(left) === JSON.stringify(right);
    case 'ne':
      return !(compare(left, right) === 0 || JSON.stringify(left) === JSON.stringify(right));
    case 'gt':
    case 'ge':
    case 'lt':
    case 'le': {
      const c = compare(left, right);
      if (c === null) return false;
      return r.op === 'gt' ? c > 0 : r.op === 'ge' ? c >= 0 : r.op === 'lt' ? c < 0 : c <= 0;
    }
    case 'contains':
    case 'not_contains': {
      const has = Array.isArray(left)
        ? left.some((x) => JSON.stringify(x) === JSON.stringify(right) || (typeof x === 'string' && x === right))
        : asText(left).toLowerCase().includes(asText(right).toLowerCase());
      return r.op === 'contains' ? has : !has;
    }
    case 'starts_with':
      return asText(left).toLowerCase().startsWith(asText(right).toLowerCase());
    case 'ends_with':
      return asText(left).toLowerCase().endsWith(asText(right).toLowerCase());
  }
}

export function evaluateCondition(c: Condition, scope: Scope): boolean {
  return c.match === 'any' ? c.rules.some((r) => evaluateRule(r, scope)) : c.rules.every((r) => evaluateRule(r, scope));
}
