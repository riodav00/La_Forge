/**
 * Modèle de l'éditeur de workflows : le plan (même format que le serveur, server/src/workflows/plan.ts),
 * les opérations sur l'arbre des cartes, les références proposées à chaque endroit et les libellés.
 * L'éditeur ne produit que des plans de forme valide ; la vérification complète reste celle du serveur.
 */

export type Value =
  | { kind: 'literal'; value: string | number | boolean | null }
  | { kind: 'ref'; path: string }
  | { kind: 'template'; text: string }
  | { kind: 'calc'; fn: string; args: Value[] }
  | { kind: 'cases'; cases: { condition: Condition; value: Value }[]; otherwise?: Value };

export type Comparison = 'eq' | 'ne' | 'gt' | 'ge' | 'lt' | 'le' | 'contains' | 'not_contains' | 'starts_with' | 'ends_with' | 'empty' | 'not_empty';
export interface Rule {
  left: Value;
  op: Comparison;
  right?: Value;
}
export interface Condition {
  match: 'all' | 'any';
  rules: Rule[];
}

export type FileFormat = 'text' | 'json' | 'csv' | 'excel' | 'pdf';
export type IfExists = 'fail' | 'rename';
export type Aggregate = 'count' | 'count_distinct' | 'sum' | 'average' | 'min' | 'max' | 'first' | 'last' | 'join';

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

interface Base {
  id: string;
  title?: string;
}
/** En cas d'erreur (connecteur, fichier) : absent, le workflow s'arrête. */
export interface OnError {
  action: 'continue' | 'fallback';
  value?: Value;
}
/** Cartes dont l'échec peut être contourné. */
export const RECOVERABLE: StepType[] = ['connector', 'list_files', 'read_file', 'write_file', 'move_file', 'read_store', 'write_store', 'agent', 'append_file'];

/** Ajout : une ligne (valeur ou colonnes) ou toutes les lignes d'une liste. */
export type AppendMode = 'row' | 'rows';
/** Document confié à un agent : un fichier (path) ou tous les fichiers d'une liste (list). */
export interface AgentDocument {
  location: string;
  path?: Value;
  list?: Value;
}

export type Step = Base &
  (
    | { type: 'connector'; operation: string; input: Record<string, Value>; timeout_s?: number; retries?: number; save_to?: string; save_path?: Value; on_error?: OnError }
    | { type: 'for_each'; items: Value; as: string; steps: Step[]; collect?: { item: boolean; columns: Record<string, Value> } }
    | { type: 'if'; condition: Condition; then: Step[]; else: Step[] }
    | { type: 'set'; values: Record<string, Value> }
    | { type: 'output'; label: string; value: Value }
    | { type: 'stop'; outcome: 'success' | 'failure'; message?: Value }
    | { type: 'list_files'; location: string; folder?: Value; pattern?: string; recursive: boolean; on_error?: OnError }
    | { type: 'read_file'; location: string; path: Value; as: FileFormat; delimiter?: string; header: boolean; sheet?: Value; on_error?: OnError }
    | {
        type: 'write_file';
        location: string;
        path: Value;
        content: Value;
        as: FileFormat;
        if_exists: IfExists;
        delimiter?: string;
        sheet?: string;
        heading?: Value;
        orientation?: 'portrait' | 'landscape';
        on_error?: OnError;
      }
    | { type: 'move_file'; from: string; path: Value; to: string; folder?: Value; if_exists: IfExists; on_error?: OnError }
    | { type: 'transform'; items: Value; as: string; operations: Operation[] }
    | {
        type: 'read_store';
        tool: string;
        store: string;
        read: 'records' | 'file_list' | 'file';
        where?: Record<string, Value>;
        limit?: number;
        name?: Value;
        as: FileFormat;
        delimiter?: string;
        header: boolean;
        sheet?: Value;
        on_error?: OnError;
      }
    | {
        type: 'write_store';
        tool: string;
        store: string;
        write: 'record' | 'file';
        record_id?: Value;
        value?: Value;
        fields?: Record<string, Value>;
        name?: Value;
        content?: Value;
        as: FileFormat;
        delimiter?: string;
        sheet?: string;
        heading?: Value;
        orientation?: 'portrait' | 'landscape';
        on_error?: OnError;
      }
    | { type: 'agent'; agent: string; result?: AgentResultKind; input: Record<string, Value>; documents: AgentDocument[]; files_to?: string; files_folder?: Value; on_error?: OnError }
    | { type: 'append'; list: string; add: AppendMode; value?: Value; columns: Record<string, Value> }
    | {
        type: 'append_file';
        location: string;
        path: Value;
        add: AppendMode;
        value?: Value;
        columns: Record<string, Value>;
        as: 'csv' | 'excel';
        delimiter?: string;
        sheet?: string;
        if_exists: IfExists;
        on_error?: OnError;
      }
  );

/** Ce qu'on attend de l'agent : résultat structuré, réponse rédigée, ou fichiers produits. */
export type AgentResultKind = 'json' | 'text' | 'files';

/** Résultat attendu d'une étape agent : celui de la carte, sinon structuré si l'agent l'ouvre, sinon une réponse rédigée. */
export function agentResultKind(step: { result?: AgentResultKind }, agent: CatalogAgent | undefined): AgentResultKind {
  return step.result ?? (agent && !agent.structured ? 'text' : 'json');
}

/** Champs lisibles du résultat d'une étape agent, selon le résultat attendu. */
export function agentStepPaths(step: { result?: AgentResultKind; files_to?: string }, agent: CatalogAgent | undefined): string[] {
  const kind = agentResultKind(step, agent);
  const files = step.files_to ? ['fichiers', 'fichiers.0.nom', 'fichiers.0.chemin'] : [];
  return [...(kind === 'json' ? (agent?.paths ?? []) : ['reponse']), ...files, 'avertissements_forge'];
}

/** Agent IA du Studio qu'un workflow peut solliciter. */
export interface CatalogAgent {
  id: string;
  name: string;
  description: string;
  /** L'agent rend un résultat structuré (sinon : réponse rédigée ou fichiers seulement). */
  structured?: boolean;
  /** Forme du résultat (champ → type, objets et listes d'objets compris) ; null : la réponse arrive dans « reponse ». */
  output: Record<string, unknown> | null;
  /** La forme en mots, et les chemins lisibles du résultat (« tva », « tva.0.taux »…). */
  shape: string;
  paths: string[];
  /** L'agent lit les documents joints. */
  documents: boolean;
  /** L'agent calcule avec l'interpréteur de code : il peut produire des fichiers. */
  interpreter?: boolean;
}

/** Espace de stockage d'un outil, que l'agent peut lire (et écrire si canWrite) depuis un workflow. */
export interface CatalogStore {
  tool: string;
  toolName: string;
  store: string;
  label: string;
  type: 'data' | 'files';
  scope: 'user' | 'shared';
  accept: string[];
  canWrite: boolean;
}
export type StepType = Step['type'];
export type StepOf<T extends StepType> = Extract<Step, { type: T }>;

export type Access = 'read' | 'write' | 'read_write';
export interface Location {
  id: string;
  label: string;
  access: Access;
  accept?: string[];
}
export interface TriggerInput {
  name: string;
  label: string;
  type: 'string' | 'number' | 'boolean';
  required: boolean;
  default?: string | number | boolean;
}
export interface Plan {
  format: 1;
  name: string;
  description: string;
  trigger: { type: 'manual'; inputs: TriggerInput[] };
  locations: Location[];
  steps: Step[];
  /** Limites propres au workflow, sous les plafonds de l'administration. */
  limits?: PlanLimits;
}
export interface PlanLimits {
  timeout_min?: number;
  connector_calls?: number;
  agent_calls?: number;
  iterations?: number;
}

// ------------------------------------------------------------------ Catalogue (GET /api/workflows/catalog)

export interface InputField {
  type: 'string' | 'integer' | 'number' | 'boolean';
  label: string;
  required?: boolean;
  enum?: (string | number)[];
  min?: number;
  max?: number;
}
export interface CatalogOperation {
  ref: string;
  connectorId: string;
  connector: string;
  provider: string;
  /** Types de service du connecteur (« Mail », « Annuaire »…), pour la recherche de la palette. */
  serviceTypes?: string[];
  label: string;
  description: string;
  effect: string;
  input: Record<string, InputField>;
  fields: string[];
  /** L'opération renvoie un fichier (ADR-005) : types en clair ; absent sinon. */
  file?: string | null;
  /** Délai (s) et nouvelles tentatives par défaut du connecteur. */
  timeoutS?: number;
  retries?: number;
  available: boolean;
  reason: string | null;
}
export interface Calculation {
  fn: string;
  label: string;
  group: 'nombre' | 'texte' | 'date' | 'liste' | 'autre';
  args: string[];
  min: number;
  max: number;
}
export interface Catalog {
  enabled: boolean;
  limits: Record<string, number>;
  /** Quotas de l'agent par connecteur (fiche du connecteur), consommés sur les dernières 24 h. */
  quotas: ConnectorQuota[];
  operations: CatalogOperation[];
  calculations: Calculation[];
  aggregates: Aggregate[];
  formats: { format: FileFormat; read: string[] | null; write: string[] }[];
  stores?: CatalogStore[];
  agents?: CatalogAgent[];
  /** Extensions des documents lus par les agents. */
  agentDocuments?: string[];
}

export interface ConnectorQuota {
  connector: string;
  name: string;
  perUserPerDay: number;
  perUserPerMinute: number;
  usedToday: number;
  remainingToday: number;
}

/** Ce qu'une exécution de ce plan pourra faire : ses limites sous les plafonds, et ce que permettent les quotas. */
export interface RunBudget {
  timeoutMs: number;
  connectorCalls: number;
  iterations: number;
  connectors: (ConnectorQuota & { minMinutes: number })[];
}

export function runBudget(plan: Plan, catalog: Catalog | null): RunBudget | null {
  if (!catalog?.limits?.timeoutMs) return null;
  const c = catalog.limits;
  const l = plan.limits ?? {};
  const min = (own: number | undefined, ceiling: number) => (own === undefined ? ceiling : Math.min(own, ceiling));
  const connectorCalls = min(l.connector_calls, c.maxConnectorCalls);
  const used = new Set<string>();
  const visit = (steps: Step[]) =>
    steps.forEach((s) => {
      if (s.type === 'connector') {
        const op = catalog.operations.find((o) => o.ref === s.operation);
        used.add(op?.connectorId ?? s.operation.split('.')[0]);
      }
      if (s.type === 'for_each') visit(s.steps);
      if (s.type === 'if') {
        visit(s.then);
        visit(s.else);
      }
    });
  visit(plan.steps);
  return {
    timeoutMs: min(l.timeout_min === undefined ? undefined : l.timeout_min * 60_000, c.timeoutMs),
    connectorCalls,
    iterations: min(l.iterations, c.maxIterations),
    connectors: (catalog.quotas ?? [])
      .filter((q) => used.has(q.connector))
      .map((q) => ({ ...q, minMinutes: Math.ceil(Math.min(connectorCalls, q.remainingToday) / q.perUserPerMinute) })),
  };
}

export const minutesText = (ms: number) => {
  const m = Math.round(ms / 60_000);
  return m >= 1 ? `${m} min` : `${Math.round(ms / 1000)} s`;
};

export interface Issue {
  stepId: string | null;
  severity: 'error' | 'warning';
  message: string;
}
export interface Verification {
  ok: boolean;
  issues: Issue[];
  operations: string[];
  effects: { read: string[]; write: string[] };
  summary: { depth: number; text: string }[];
}

// ------------------------------------------------------------------ Exécutions

export type RunStatus = 'running' | 'success' | 'failure' | 'cancelled' | 'timeout' | 'error';
export interface RunSummary {
  id: number;
  version: number;
  mode: 'simulation' | 'real';
  status: RunStatus;
  message: string | null;
  failedStep: string | null;
  stepCount: number;
  connectorCalls: number;
  /** Demandes faites à des agents IA. */
  agentCalls?: number;
  /** Lancée à la main, par la planification, à l'arrivée de fichiers ou par un appel externe (Rundeck). */
  origin?: 'manual' | 'schedule' | 'files' | 'api';
  startedAt: string;
  endedAt: string | null;
  durationMs: number | null;
}
export interface RunStep {
  stepId: string;
  type: StepType;
  iteration: number[];
  /** recovered : erreur contournée (« En cas d'erreur »). */
  status: 'success' | 'failure' | 'recovered';
  startedAt: string;
  durationMs: number | null;
  input: unknown;
  output: unknown;
  error: string | null;
}
export interface RunDetail extends RunSummary {
  /** Exécution réussie : ce qu'elle aurait demandé à une IA (comptée dans le bilan si elle est réelle). */
  aiEquivalent?: { counted: boolean; measure: { tokens: number; costUsd: number | null; co2g: number } } | null;
  /** IA consommée par les agents sollicités (dollars connus) ; null si aucun agent n'a été sollicité. */
  agentCostUsd?: number | null;
  inputs: Record<string, unknown>;
  outputs: { stepId: string; label: string; value: unknown }[];
  steps: RunStep[];
}

export const RUN_STATUS: Record<RunStatus, { label: string; tone: 'ok' | 'ko' | 'neutre' | 'encours' }> = {
  running: { label: 'en cours', tone: 'encours' },
  success: { label: 'réussie', tone: 'ok' },
  failure: { label: 'en échec', tone: 'ko' },
  cancelled: { label: 'arrêtée', tone: 'neutre' },
  timeout: { label: 'trop longue', tone: 'ko' },
  error: { label: 'impossible', tone: 'ko' },
};

// ------------------------------------------------------------------ Briques (palette)

export interface Brick {
  type: StepType;
  label: string;
  group: 'Données' | 'IA' | 'Fichiers' | 'Espaces des outils' | 'Logique' | 'Résultat';
  help: string;
  /** Préfixe des identifiants d'étape. */
  prefix: string;
}

export const BRICKS: Brick[] = [
  { type: 'connector', label: 'Interroger un connecteur', group: 'Données', help: 'Appelle une opération d’un connecteur de la Forge.', prefix: 'appel' },
  { type: 'transform', label: 'Traiter une liste', group: 'Données', help: 'Filtrer, calculer, regrouper, trier les lignes d’une liste.', prefix: 'traitement' },
  { type: 'append', label: 'Ajouter à une liste', group: 'Données', help: 'Accumule des lignes au fil des étapes (vars.nom), pour tout écrire en une fois ensuite.', prefix: 'ajout' },
  { type: 'set', label: 'Retenir des valeurs', group: 'Données', help: 'Garde des valeurs pour la suite (vars.nom).', prefix: 'retenir' },
  { type: 'agent', label: 'Confier à un agent IA', group: 'IA', help: 'Un agent IA extrait, classe ou résume (documents, texte) et rend des champs réutilisables.', prefix: 'agent' },
  { type: 'list_files', label: 'Lister des fichiers', group: 'Fichiers', help: 'Les fichiers d’un emplacement, avec un motif (*.csv).', prefix: 'liste' },
  { type: 'read_file', label: 'Lire un fichier', group: 'Fichiers', help: 'Texte, JSON, CSV, Excel ou PDF.', prefix: 'lecture' },
  { type: 'write_file', label: 'Déposer un fichier', group: 'Fichiers', help: 'Texte, JSON, CSV, Excel ou PDF ; jamais d’écrasement.', prefix: 'depot' },
  { type: 'append_file', label: 'Ajouter à un fichier', group: 'Fichiers', help: 'CSV ou Excel écrit au fur et à mesure (gros volumes) ; visible à la fin de l’exécution.', prefix: 'ajout_fichier' },
  { type: 'move_file', label: 'Déplacer un fichier', group: 'Fichiers', help: 'D’un emplacement à un autre (archivage).', prefix: 'deplacement' },
  { type: 'read_store', label: 'Lire un espace d’outil', group: 'Espaces des outils', help: 'Données ou fichiers conservés par un outil de la Forge.', prefix: 'espace' },
  { type: 'write_store', label: 'Écrire dans un espace d’outil', group: 'Espaces des outils', help: 'Enregistre un élément ou dépose un fichier dans un espace d’outil.', prefix: 'enregistrement' },
  { type: 'for_each', label: 'Pour chaque élément', group: 'Logique', help: 'Répète des étapes pour chaque élément d’une liste.', prefix: 'boucle' },
  { type: 'if', label: 'Si… sinon', group: 'Logique', help: 'Exécute des étapes selon une condition.', prefix: 'condition' },
  { type: 'stop', label: 'Arrêter', group: 'Logique', help: 'Termine l’exécution, en succès ou en échec.', prefix: 'arret' },
  { type: 'output', label: 'Afficher un résultat', group: 'Résultat', help: 'Montre une valeur à la fin de l’exécution.', prefix: 'resultat' },
];
export const brick = (t: StepType) => BRICKS.find((b) => b.type === t)!;

export const lit = (value: string | number | boolean | null): Value => ({ kind: 'literal', value });
export const ref = (path: string): Value => ({ kind: 'ref', path });

/** Nouvelle étape, de forme valide (les emplacements manquants sont ajoutés au plan par l'appelant). */
export function newStep(
  type: StepType,
  id: string,
  ctx: { operation?: string; readLocation?: string; writeLocation?: string; moveFrom?: string; store?: CatalogStore; agent?: CatalogAgent },
): Step {
  switch (type) {
    case 'agent':
      return { id, type, agent: ctx.agent!.id, input: { demande: lit('') }, documents: [] };
    case 'connector':
      return { id, type, operation: ctx.operation!, input: {} };
    case 'transform':
      return { id, type, items: ref('steps'), as: 'ligne', operations: [{ op: 'filter', condition: { match: 'all', rules: [{ left: ref('ligne'), op: 'not_empty' }] } }] };
    case 'set':
      return { id, type, values: { valeur: lit('') } };
    case 'list_files':
      return { id, type, location: ctx.readLocation!, pattern: '*.csv', recursive: false };
    case 'read_file':
      return { id, type, location: ctx.readLocation!, path: lit(''), as: 'text', header: true };
    case 'write_file':
      return { id, type, location: ctx.writeLocation!, path: lit('resultat.txt'), content: lit(''), as: 'text', if_exists: 'rename' };
    case 'append':
      return { id, type, list: 'lignes', add: 'row', columns: { colonne: lit('') } };
    case 'append_file':
      return { id, type, location: ctx.writeLocation!, path: lit('fusion.csv'), add: 'rows', value: ref('steps'), columns: {}, as: 'csv', if_exists: 'rename' };
    case 'move_file':
      return { id, type, from: ctx.moveFrom!, path: lit(''), to: ctx.writeLocation!, if_exists: 'rename' };
    case 'for_each':
      return { id, type, items: ref('steps'), as: 'element', steps: [] };
    case 'if':
      return { id, type, condition: { match: 'all', rules: [{ left: ref('steps'), op: 'not_empty' }] }, then: [], else: [] };
    case 'stop':
      return { id, type, outcome: 'success' };
    case 'output':
      return { id, type, label: 'Résultat', value: lit('') };
    case 'read_store': {
      const st = ctx.store!;
      return { id, type, tool: st.tool, store: st.store, read: st.type === 'data' ? 'records' : 'file_list', as: 'text', header: true };
    }
    case 'write_store': {
      const st = ctx.store!;
      return st.type === 'data'
        ? { id, type, tool: st.tool, store: st.store, write: 'record', fields: { nom: lit('') }, as: 'text' }
        : { id, type, tool: st.tool, store: st.store, write: 'file', name: lit(`resultat${st.accept.find((e) => ['.txt', '.csv', '.json'].includes(e)) ?? '.txt'}`), content: lit(''), as: 'text' };
    }
  }
}

// ------------------------------------------------------------------ Arbre des étapes

export type ListKey = 'steps' | 'then' | 'else';
/** Une liste d'étapes : la racine (parentId null) ou une sous-liste d'une boucle ou d'une condition. */
export interface ListRef {
  parentId: string | null;
  key: ListKey;
}
export interface Target extends ListRef {
  index: number;
}

export function children(s: Step): { key: ListKey; steps: Step[] }[] {
  if (s.type === 'for_each') return [{ key: 'steps', steps: s.steps }];
  if (s.type === 'if') return [{ key: 'then', steps: s.then }, { key: 'else', steps: s.else }];
  return [];
}

export function walk(steps: readonly Step[], visit: (s: Step, depth: number, parent: ListRef, index: number) => void, parent: ListRef = { parentId: null, key: 'steps' }, depth = 0) {
  steps.forEach((s, i) => {
    visit(s, depth, parent, i);
    for (const c of children(s)) walk(c.steps, visit, { parentId: s.id, key: c.key }, depth + 1);
  });
}

export function allIds(plan: Plan): Set<string> {
  const ids = new Set<string>();
  walk(plan.steps, (s) => ids.add(s.id));
  return ids;
}

export function findStep(plan: Plan, id: string): Step | null {
  let found: Step | null = null;
  walk(plan.steps, (s) => {
    if (s.id === id) found = s;
  });
  return found;
}

export function locate(plan: Plan, id: string): Target | null {
  let t: Target | null = null;
  walk(plan.steps, (s, _d, parent, index) => {
    if (s.id === id) t = { ...parent, index };
  });
  return t;
}

/** Applique fn à la liste désignée (copie de l'arbre le long du chemin). */
function mapList(steps: Step[], list: ListRef, fn: (l: Step[]) => Step[]): Step[] {
  if (list.parentId === null) return fn(steps);
  return steps.map((s) => {
    if (s.id === list.parentId) {
      if (s.type === 'for_each' && list.key === 'steps') return { ...s, steps: fn(s.steps) };
      if (s.type === 'if' && (list.key === 'then' || list.key === 'else')) return { ...s, [list.key]: fn(s[list.key]) };
      return s;
    }
    if (s.type === 'for_each') return { ...s, steps: mapList(s.steps, list, fn) };
    if (s.type === 'if') return { ...s, then: mapList(s.then, list, fn), else: mapList(s.else, list, fn) };
    return s;
  });
}

export function insertStep(plan: Plan, target: Target, step: Step): Plan {
  return { ...plan, steps: mapList(plan.steps, target, (l) => [...l.slice(0, target.index), step, ...l.slice(target.index)]) };
}

export function updateStep(plan: Plan, id: string, fn: (s: Step) => Step): Plan {
  const rec = (steps: Step[]): Step[] =>
    steps.map((s) => {
      if (s.id === id) return fn(s);
      if (s.type === 'for_each') return { ...s, steps: rec(s.steps) };
      if (s.type === 'if') return { ...s, then: rec(s.then), else: rec(s.else) };
      return s;
    });
  return { ...plan, steps: rec(plan.steps) };
}

export function removeStep(plan: Plan, id: string): Plan {
  const rec = (steps: Step[]): Step[] =>
    steps
      .filter((s) => s.id !== id)
      .map((s) => (s.type === 'for_each' ? { ...s, steps: rec(s.steps) } : s.type === 'if' ? { ...s, then: rec(s.then), else: rec(s.else) } : s));
  return { ...plan, steps: rec(plan.steps) };
}

/** Monte ou descend une étape dans sa liste. */
export function moveStep(plan: Plan, id: string, delta: -1 | 1): Plan {
  const t = locate(plan, id);
  if (!t) return plan;
  return {
    ...plan,
    steps: mapList(plan.steps, t, (l) => {
      const j = t.index + delta;
      if (j < 0 || j >= l.length) return l;
      const copy = [...l];
      [copy[t.index], copy[j]] = [copy[j], copy[t.index]];
      return copy;
    }),
  };
}

export function uniqueId(plan: Plan, prefix: string): string {
  const ids = allIds(plan);
  for (let i = 1; ; i++) {
    const id = `${prefix}_${i}`;
    if (!ids.has(id)) return id;
  }
}

/** Copie d'une étape (et de ses sous-étapes) avec de nouveaux identifiants. */
export function duplicate(plan: Plan, step: Step): Step {
  const taken = allIds(plan);
  const fresh = (id: string) => {
    const base = id.replace(/_\d+$/, '');
    for (let i = 1; ; i++) {
      const n = `${base}_${i}`.slice(0, 32);
      if (!taken.has(n)) {
        taken.add(n);
        return n;
      }
    }
  };
  const rec = (s: Step): Step => {
    const c = { ...structuredClone(s), id: fresh(s.id) } as Step;
    if (c.type === 'for_each') c.steps = c.steps.map(rec);
    if (c.type === 'if') {
      c.then = c.then.map(rec);
      c.else = c.else.map(rec);
    }
    return c;
  };
  return rec(step);
}

// ------------------------------------------------------------------ Références proposées

export interface RefOption {
  path: string;
  label: string;
  group: string;
}

const FILE_FIELDS = ['name', 'path', 'folder', 'extension', 'size', 'modified'];

/** Champs connus du résultat d'une étape (pour proposer steps.<id>.<champ>). */
function stepFields(s: Step, catalog: Catalog | null): string[] {
  // « En cas d'erreur : continuer » : la carte en échec rend { error: { kind, message } }.
  const errors = 'on_error' in s && s.on_error?.action === 'continue' ? ['error', 'error.message', 'error.kind'] : [];
  return [...ownFields(s, catalog), ...errors];
}

function ownFields(s: Step, catalog: Catalog | null): string[] {
  switch (s.type) {
    case 'connector': {
      const op = catalog?.operations.find((o) => o.ref === s.operation);
      if (op?.file) return ['fichier', 'fichier.nom', 'fichier.chemin', 'fichier.emplacement', 'fichier.type', 'fichier.taille', 'fichier.simule', 'reponse'];
      return op?.fields ?? [];
    }
    case 'read_file':
      return ['content', 'name', 'path', 'size', ...(s.as === 'csv' || s.as === 'excel' ? ['columns', 'rowCount'] : []), ...(s.as === 'excel' ? ['sheet', 'sheets'] : []), ...(s.as === 'pdf' ? ['pages', 'pageCount'] : [])];
    case 'write_file':
    case 'move_file':
      return ['name', 'path', 'renamed', 'simulated'];
    case 'read_store':
      if (s.read === 'records') return ['items', 'total'];
      if (s.read === 'file') return ['content', 'name', 'size', ...(s.as === 'csv' || s.as === 'excel' ? ['columns', 'rowCount'] : []), ...(s.as === 'pdf' ? ['pages', 'pageCount'] : [])];
      return [];
    case 'write_store':
      return s.write === 'record' ? ['id', 'version', 'simulated'] : ['name', 'size', 'simulated'];
    case 'for_each':
      return s.collect ? ['count', 'rows'] : ['count'];
    case 'if':
      return ['branch'];
    case 'set':
      return Object.keys(s.values);
    case 'append':
      return ['ajoutees', 'total'];
    case 'append_file':
      return ['total', 'fichier', 'fichier.name'];
    case 'agent':
      return agentStepPaths(s, catalog?.agents?.find((x) => x.id === s.agent));
    default:
      return [];
  }
}

/** Champs d'un élément de la liste parcourue, d'après la liste (fichiers listés) ou une exécution passée. */
function itemFields(items: Value, plan: Plan, sample: Map<string, unknown>, catalog: Catalog | null = null): string[] {
  if (items.kind !== 'ref') return [];
  const [root, id, ...rest] = items.path.split('.');
  if (root !== 'steps' || !id) return [];
  const s = findStep(plan, id);
  if (s?.type === 'list_files' && !rest.length) return FILE_FIELDS;
  // Lignes récupérées par une boucle : colonnes de l'élément (si gardé) et colonnes ajoutées.
  if (s?.type === 'for_each' && s.collect && rest.join('.') === 'rows')
    return [...new Set([...(s.collect.item ? itemFields(s.items, plan, sample, catalog) : []), ...Object.keys(s.collect.columns)])];
  // Liste d'objets rendue par un agent (forme de sa fiche) : les champs de chaque élément.
  if (s?.type === 'agent' && rest.length === 1 && agentResultKind(s, catalog?.agents?.find((a) => a.id === s.agent)) === 'json') {
    const prefix = `${rest[0]}.0.`;
    const fields = catalog?.agents?.find((a) => a.id === s.agent)?.paths.filter((p) => p.startsWith(prefix)).map((p) => p.slice(prefix.length)) ?? [];
    if (fields.length) return fields;
  }
  let v = sample.get(id);
  for (const k of rest) v = v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined;
  const first = Array.isArray(v) ? v.find((x) => x && typeof x === 'object' && !Array.isArray(x)) : undefined;
  return first ? Object.keys(first as object).slice(0, 40) : [];
}

/**
 * Ce qui précède une étape dans l'ordre du plan (étapes déjà rencontrées, y compris dans des branches plus haut)
 * et les boucles qui l'englobent. stepId null : tout le plan.
 */
export function scopeOf(plan: Plan, stepId: string | null): { before: Step[]; loops: StepOf<'for_each'>[] } {
  const before: Step[] = [];
  const loops: StepOf<'for_each'>[] = [];
  if (stepId === null) {
    walk(plan.steps, (s) => before.push(s));
    return { before, loops };
  }
  let found = false;
  const rec = (steps: Step[], chain: StepOf<'for_each'>[]) => {
    for (const s of steps) {
      if (found) return;
      if (s.id === stepId) {
        found = true;
        loops.push(...chain);
        return;
      }
      before.push(s);
      if (s.type === 'for_each') rec(s.steps, [...chain, s]);
      if (s.type === 'if') {
        rec(s.then, chain);
        rec(s.else, chain);
      }
    }
  };
  rec(plan.steps, []);
  return { before, loops };
}

/** Liste la plus probable à traiter ou parcourir à cet endroit (dernière liste produite avant l'étape). */
export function likelyList(plan: Plan, stepId: string): string | null {
  const { before, loops } = scopeOf(plan, stepId);
  for (let i = before.length - 1; i >= 0; i--) {
    const s = before[i];
    if (s.type === 'list_files' || s.type === 'transform' || s.type === 'connector') return `steps.${s.id}`;
    if (s.type === 'for_each' && s.collect) return `steps.${s.id}.rows`;
    if (s.type === 'read_file' && (s.as === 'csv' || s.as === 'excel' || s.as === 'json')) return `steps.${s.id}.content`;
  }
  const loop = loops[loops.length - 1];
  return loop ? loop.as : null;
}

/** Fichier en cours si l'étape est dans une boucle sur des fichiers listés (element.path). */
export function loopFile(plan: Plan, stepId: string): string | null {
  return loopFileSource(plan, stepId)?.path ?? null;
}

/** Fichier en cours d'une boucle sur des fichiers listés, avec l'emplacement où ils ont été listés. */
export function loopFileSource(plan: Plan, stepId: string): { path: string; location: string } | null {
  const { loops } = scopeOf(plan, stepId);
  for (let i = loops.length - 1; i >= 0; i--) {
    const l = loops[i];
    if (l.items.kind === 'ref') {
      const listed = findStep(plan, l.items.path.split('.')[1]);
      if (listed?.type === 'list_files') return { path: `${l.as}.path`, location: listed.location };
    }
  }
  return null;
}

/**
 * Références utilisables dans une étape : entrées, étapes précédentes (ordre du plan), valeurs retenues plus haut,
 * éléments des boucles englobantes, et la ligne en cours pour les opérations d'un traitement (rowOf).
 * sample : sorties d'une exécution passée, par étape, pour proposer les colonnes réellement vues.
 */
export function refOptions(plan: Plan, stepId: string | null, catalog: Catalog | null, sample: Map<string, unknown>, rowOf?: StepOf<'transform'>): RefOption[] {
  const out: RefOption[] = plan.trigger.inputs.map((i) => ({ path: `inputs.${i.name}`, label: i.label, group: 'Valeurs demandées au lancement' }));
  const { before, loops } = scopeOf(plan, stepId);
  for (const l of loops) out.push(...loopOptions(l, plan, sample, catalog));
  if (rowOf) {
    out.push({ path: rowOf.as, label: 'Ligne en cours', group: 'Ligne traitée' });
    out.push({ path: `${rowOf.as}_position`, label: 'Position de la ligne', group: 'Ligne traitée' });
    for (const f of itemFields(rowOf.items, plan, sample, catalog)) out.push({ path: `${rowOf.as}.${f}`, label: f, group: 'Ligne traitée' });
  }
  for (const s of before) out.push(...stepOptions(s, catalog, 'Étapes précédentes'));
  return out;
}

function loopOptions(l: StepOf<'for_each'>, plan: Plan, sample: Map<string, unknown>, catalog: Catalog | null): RefOption[] {
  return [
    { path: l.as, label: `Élément en cours (${brick('for_each').label.toLowerCase()} « ${l.title || l.id} »)`, group: 'Boucle' },
    { path: `${l.as}_position`, label: 'Position de l’élément (1, 2…)', group: 'Boucle' },
    ...itemFields(l.items, plan, sample, catalog).map((f) => ({ path: `${l.as}.${f}`, label: f, group: 'Boucle' })),
  ];
}

function stepOptions(s: Step, catalog: Catalog | null, group: string): RefOption[] {
  const name = s.title || s.id;
  const out: RefOption[] = [];
  if (s.type === 'set') for (const k of Object.keys(s.values)) out.push({ path: `vars.${k}`, label: `Valeur retenue « ${k} »`, group: 'Valeurs retenues' });
  if (s.type === 'append' && s.list) out.push({ path: `vars.${s.list}`, label: `Liste « ${s.list} » (lignes ajoutées)`, group: 'Valeurs retenues' });
  if (s.type === 'stop') return out;
  out.push({ path: `steps.${s.id}`, label: `Résultat de « ${name} »`, group });
  for (const f of stepFields(s, catalog)) out.push({ path: `steps.${s.id}.${f}`, label: `${name} › ${f}`, group });
  return out;
}

/**
 * Références des colonnes récupérées par une boucle : évaluées à la fin de chaque passage, elles voient l'élément et
 * les étapes du passage, en plus de ce qui précède la boucle.
 */
export function loopEndOptions(plan: Plan, loop: StepOf<'for_each'>, catalog: Catalog | null, sample: Map<string, unknown>): RefOption[] {
  const inner: Step[] = [];
  walk(loop.steps, (s) => inner.push(s));
  return [...loopOptions(loop, plan, sample, catalog), ...inner.flatMap((s) => stepOptions(s, catalog, 'Étapes du passage')), ...refOptions(plan, loop.id, catalog, sample)];
}

// ------------------------------------------------------------------ Libellés

export const OP_LABEL: Record<Comparison, string> = {
  eq: 'est égal à',
  ne: 'est différent de',
  gt: 'est supérieur à',
  ge: 'est supérieur ou égal à',
  lt: 'est inférieur à',
  le: 'est inférieur ou égal à',
  contains: 'contient',
  not_contains: 'ne contient pas',
  starts_with: 'commence par',
  ends_with: 'se termine par',
  empty: 'est vide',
  not_empty: "n'est pas vide",
};
export const UNARY: Comparison[] = ['empty', 'not_empty'];

export const FORMAT_LABEL: Record<FileFormat, string> = { text: 'Texte', json: 'JSON', csv: 'CSV', excel: 'Excel', pdf: 'PDF' };
export const ACCESS_LABEL: Record<Access, string> = { read: 'Lecture', write: 'Dépôt', read_write: 'Lecture et écriture' };

export const OPERATION_LABEL: Record<Operation['op'], string> = {
  filter: 'Garder les lignes',
  compute: 'Calculer une colonne',
  select: 'Choisir les colonnes',
  remove: 'Retirer des colonnes',
  rename: 'Renommer des colonnes',
  sort: 'Trier',
  group: 'Regrouper',
  distinct: 'Dédoublonner',
  limit: 'Limiter',
};
export const AGGREGATE_LABEL: Record<Aggregate, string> = {
  count: 'Nombre de lignes',
  count_distinct: 'Nombre de valeurs différentes',
  sum: 'Somme',
  average: 'Moyenne',
  min: 'Plus petite valeur',
  max: 'Plus grande valeur',
  first: 'Première valeur',
  last: 'Dernière valeur',
  join: 'Liste des valeurs',
};

export function valueText(v: Value | undefined, calcs?: Calculation[]): string {
  if (!v) return '—';
  if (v.kind === 'literal') return v.value === null || v.value === '' ? '(vide)' : typeof v.value === 'string' ? `« ${v.value} »` : String(v.value);
  if (v.kind === 'ref') return v.path;
  if (v.kind === 'calc') return `${calcs?.find((c) => c.fn === v.fn)?.label ?? v.fn}(${v.args.map((a) => valueText(a, calcs)).join(' ; ')})`;
  if (v.kind === 'cases') return `selon ${v.cases.length} cas${v.otherwise ? `, sinon ${valueText(v.otherwise, calcs)}` : ''}`;
  return `« ${v.text} »`;
}

/** Sous-titre d'une carte : ce que fait l'étape, en peu de mots. */
export function stepSubtitle(s: Step, plan: Plan, catalog: Catalog | null): string {
  const loc = (id: string) => plan.locations.find((l) => l.id === id)?.label ?? id;
  const c = catalog?.calculations;
  switch (s.type) {
    case 'connector': {
      const op = catalog?.operations.find((o) => o.ref === s.operation);
      return op ? `${op.label} (${op.connector})` : s.operation;
    }
    case 'for_each':
      return `chaque « ${s.as} » de ${valueText(s.items, c)}${s.collect ? ' · récupère une ligne par passage' : ''}`;
    case 'if':
      return s.condition.rules.map((r) => `${valueText(r.left, c)} ${OP_LABEL[r.op]}${UNARY.includes(r.op) ? '' : ` ${valueText(r.right, c)}`}`).join(s.condition.match === 'any' ? ' ou ' : ' et ');
    case 'set':
      return Object.entries(s.values).map(([k, v]) => `${k} = ${valueText(v, c)}`).join(', ');
    case 'output':
      return `${s.label} : ${valueText(s.value, c)}`;
    case 'stop':
      return s.outcome === 'failure' ? 'en échec' : 'en succès';
    case 'list_files':
      return `${loc(s.location)}${s.pattern ? ` · ${s.pattern}` : ''}${s.recursive ? ' · sous-dossiers compris' : ''}`;
    case 'read_file':
      return `${valueText(s.path, c)} de ${loc(s.location)} · ${FORMAT_LABEL[s.as]}`;
    case 'write_file':
      return `${valueText(s.path, c)} dans ${loc(s.location)} · ${FORMAT_LABEL[s.as]}`;
    case 'move_file':
      return `${valueText(s.path, c)} : ${loc(s.from)} → ${loc(s.to)}`;
    case 'append': {
      const what = s.add === 'rows' ? `lignes de ${s.value ? valueText(s.value, c) : '?'}` : Object.keys(s.columns).length ? Object.keys(s.columns).join(', ') : s.value ? valueText(s.value, c) : '?';
      return `${what} → liste « ${s.list} »`;
    }
    case 'append_file': {
      const what = s.add === 'rows' ? `lignes de ${s.value ? valueText(s.value, c) : '?'}` : Object.keys(s.columns).length ? Object.keys(s.columns).join(', ') : s.value ? valueText(s.value, c) : '?';
      return `${what} → ${valueText(s.path, c)} dans ${loc(s.location)} · ${s.as === 'excel' ? 'Excel' : 'CSV'}`;
    }
    case 'read_store': {
      const st = storeLabel(s.tool, s.store, catalog);
      return s.read === 'records' ? `éléments de ${st}` : s.read === 'file_list' ? `fichiers de ${st}` : `${valueText(s.name, c)} de ${st} · ${FORMAT_LABEL[s.as]}`;
    }
    case 'write_store': {
      const st = storeLabel(s.tool, s.store, catalog);
      return s.write === 'record' ? `élément dans ${st}` : `${valueText(s.name, c)} dans ${st} · ${FORMAT_LABEL[s.as]}`;
    }
    case 'agent': {
      const a = catalog?.agents?.find((x) => x.id === s.agent);
      const d0 = s.documents[0];
      const docs = s.documents.length
        ? ` · ${s.documents.length > 1 ? `${s.documents.length} documents` : d0.list ? `fichiers de ${valueText(d0.list, c)}` : `document ${d0.path ? valueText(d0.path, c) : '?'}`}`
        : '';
      const kind = agentResultKind(s, a);
      const result = kind === 'files' ? ' → fichiers' : kind === 'text' ? ' → texte' : a?.output ? ` → ${Object.keys(a.output).join(', ')}` : '';
      return `${a?.name ?? s.agent}${docs}${result}`;
    }
    case 'transform':
      return `${valueText(s.items, c)} · ${s.operations.map((o) => OPERATION_LABEL[o.op].toLowerCase()).join(', ')}`;
  }
}

/** « Paramétrage (Mon outil) » d'après le catalogue, ou les identifiants. */
export function storeLabel(tool: string, store: string, catalog: Catalog | null): string {
  const st = catalog?.stores?.find((x) => x.tool === tool && x.store === store);
  return st ? `« ${st.label} » (${st.toolName})` : `« ${store} » (outil ${tool})`;
}

export function emptyPlan(name = 'Nouveau workflow'): Plan {
  return { format: 1, name, description: '', trigger: { type: 'manual', inputs: [] }, locations: [], steps: [] };
}

/** Valeur affichée en résumé (aperçu d'une entrée ou d'une sortie d'étape). */
export function preview(v: unknown, max = 160): string {
  if (v === null || v === undefined) return '—';
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s.length > max ? `${s.slice(0, max)}…` : s;
}
