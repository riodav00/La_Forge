/**
 * Exécuteur des workflows (ADR-002, « forge-runner ») : interprète un plan vérifié, étape par étape.
 *
 * Il n'a AUCUN accès propre : tout effet passe par l'hôte (Host), qui applique les règles de la Forge
 * (passerelle des connecteurs, déclaration du plan, quotas, traces). Dans la Forge, l'hôte est le serveur,
 * joint par messages depuis un processus séparé (workflows/runnerProcess.ts) ; sur Rundeck, ce sera la passerelle
 * embarquée. L'exécuteur ne fait pas appel à l'IA : à plan et données identiques, même déroulé.
 *
 * Ce fichier n'importe rien de la Forge (base, configuration) pour pouvoir tourner seul.
 */
import { decodeText, encodeText } from '../formats/text.ts';
import { CalcError } from './calc.ts';
import {
  asText,
  type AgentResultKind,
  evaluateCondition,
  extensionOf,
  FORMAT_READ_EXTENSIONS,
  FORMAT_WRITE_EXTENSIONS,
  resolveValue,
  type Collect,
  type IfExists,
  type Plan,
  type Scope,
  type Step,
  type StepType,
  type TriggerInput,
  walk,
} from './plan.ts';
import { setField, transform, TransformError } from './transform.ts';

export type RunMode = 'simulation' | 'real';

export interface EngineLimits {
  /** Éléments parcourus au plus par une boucle. */
  maxIterations: number;
  /** Étapes exécutées au plus pendant une exécution (boucles comprises). */
  maxStepExecutions: number;
  /** Appels de connecteurs au plus pendant une exécution. */
  maxConnectorCalls: number;
  /** Demandes à des agents du Studio au plus pendant une exécution (chacune coûte des appels d'IA). */
  maxAgentCalls: number;
  /** Taille maximale d'une valeur retenue ou affichée (Ko, en JSON). */
  maxValueKb: number;
  /** Lignes au plus dans une liste traitée (étape « Traiter »), récupérée ou cumulée. */
  maxRows: number;
  /**
   * Taille au plus d'une liste cumulée (« Ajouter à une liste »), en Ko : plus large que maxValueKb, qui borne les
   * autres valeurs. Absent : 50 Mo.
   */
  maxListKb?: number;
  /** Fichiers confiés au plus à un agent en une demande (listes de fichiers comprises). Absent : 20. */
  maxAgentDocuments?: number;
  /**
   * Appels au plus par connecteur (identifiant du connecteur → plafond et sa raison, dite à l'agent) :
   * ce qui reste du quota journalier de la fiche au lancement.
   */
  connectorBudgets?: Record<string, { max: number; reason: string }>;
}

/** Fichier vu par un workflow : chemin relatif à son emplacement, séparateur « / ». */
export interface FileEntry {
  name: string;
  path: string;
  folder: string;
  extension: string;
  size: number;
  modified: string;
}

/** Résultat d'un dépôt ou d'un déplacement ; en simulation, rien n'est fait et simulated vaut true. */
export interface FileChange {
  name: string;
  path: string;
  size?: number;
  from?: string;
  renamed: boolean;
  simulated: boolean;
}

export interface FileHost {
  list(location: string, opts: { folder: string; pattern: string | null; recursive: boolean }): Promise<FileEntry[]>;
  /** Contenu brut, en base 64 : le décodage (texte, CSV, Excel, PDF) se fait dans l'exécuteur, isolé du serveur. */
  read(location: string, path: string): Promise<{ name: string; path: string; size: number; base64: string }>;
  write(location: string, path: string, base64: string, ifExists: IfExists): Promise<FileChange>;
  /**
   * Fichier rempli au fil de l'exécution : ouvert dans un fichier temporaire caché (open), complété (append, contenu
   * en base 64 ajouté tel quel), puis rendu visible sous son nom final, complet (close). Abandonné (exécution arrêtée,
   * étape en échec) : le temporaire est effacé, rien n'apparaît. En simulation, rien n'est écrit.
   * Absent : hôte sans ajout (l'étape échoue).
   */
  appendOpen?(location: string, path: string, ifExists: IfExists): Promise<{ handle: string }>;
  appendWrite?(handle: string, base64: string): Promise<{ size: number }>;
  appendClose?(handle: string, convert: { as: 'csv' | 'excel'; sheet?: string; delimiter?: string } | null): Promise<FileChange>;
  move(from: string, path: string, to: string, folder: string, ifExists: IfExists): Promise<FileChange>;
}

/**
 * Espaces de stockage des outils, avec les droits du propriétaire du workflow. En simulation, les lectures sont
 * réelles et les écritures ne sont pas faites (simulated vaut true).
 */
export interface StoreHost {
  records(tool: string, store: string, where: Record<string, string | number | boolean | null> | null, limit: number | null): Promise<{ items: Record<string, unknown>[]; total: number }>;
  put(tool: string, store: string, recordId: string | null, data: unknown): Promise<{ id: string; version: number | null; simulated: boolean }>;
  list(tool: string, store: string): Promise<{ name: string; size: number; type: string; updatedAt: string }[]>;
  read(tool: string, store: string, name: string): Promise<{ name: string; size: number; base64: string }>;
  write(tool: string, store: string, name: string, base64: string): Promise<{ name: string; size: number; simulated: boolean }>;
}

/** Document confié à un agent : fichier d'un emplacement, lu par l'hôte (jamais par l'exécuteur). */
export interface AgentDocumentRef {
  location: string;
  path: string;
}

export interface Host {
  call(operation: string, input: Record<string, unknown>, opts?: { timeoutMs?: number; retries?: number; saveTo?: { location: string; path: string | null } }): Promise<unknown>;
  /**
   * Demande unique à un agent du Studio (résultat structuré), avec les droits du propriétaire du workflow.
   * Absent : hôte sans Studio (l'étape échoue).
   */
  agent?(agentId: string, input: Record<string, unknown>, documents: AgentDocumentRef[], filesTo?: string | null, result?: AgentResultKind | null, folder?: string | null): Promise<unknown>;
  files: FileHost;
  /** Absent : hôte sans espaces d'outils (les étapes correspondantes échouent). */
  stores?: StoreHost;
}

export interface StepEvent {
  stepId: string;
  type: StepType;
  /** Position dans les boucles englobantes (0 = premier élément), de la plus extérieure à la plus intérieure. */
  iteration: number[];
  /** recovered : l'étape a échoué, mais « En cas d'erreur » a permis de poursuivre. */
  status: 'success' | 'failure' | 'recovered';
  startedAt: string;
  durationMs: number;
  input?: unknown;
  output?: unknown;
  error?: string;
}

export interface RunOutput {
  stepId: string;
  label: string;
  value: unknown;
}

export interface RunResult {
  status: 'success' | 'failure';
  message: string | null;
  outputs: RunOutput[];
  failedStep: string | null;
  stepExecutions: number;
  connectorCalls: number;
  /** Demandes faites à des agents du Studio. */
  agentCalls: number;
  /** Échecs d'étapes contournés (« En cas d'erreur »). */
  recovered: number;
  /**
   * Volume de données traité, en caractères de texte : lu (fichiers lus, réponses des connecteurs) et écrit (contenu
   * des fichiers déposés). Base de l'équivalent IA d'une exécution (usage/usage.ts) ; aucune donnée n'est conservée.
   */
  dataInChars: number;
  dataOutChars: number;
}

/** Taille en texte d'une valeur (comme une IA la recevrait), bornée pour ne pas sérialiser plusieurs fois l'énorme. */
function textSize(v: unknown): number {
  if (v === undefined || v === null) return 0;
  if (typeof v === 'string') return v.length;
  try {
    return JSON.stringify(v)?.length ?? 0;
  } catch {
    return 0;
  }
}

export interface ExecuteOptions {
  inputs: Record<string, unknown>;
  host: Host;
  limits: EngineLimits;
  mode: RunMode;
  emit?: (e: StepEvent) => void;
  signal?: AbortSignal;
}

class StepFailure extends Error {
  constructor(
    message: string,
    readonly stepId: string,
    /** Nature de l'échec (steps.<id>.error.kind) ; fatal : limite ou arrêt, jamais contourné. */
    readonly kind: string = 'error',
    readonly fatal = false,
  ) {
    super(message);
  }
}

/** Nature d'un refus de l'hôte (transmise par le processus parent avec le message). */
const kindOf = (e: unknown, fallback: string) => {
  const k = (e as { kind?: unknown })?.kind;
  return typeof k === 'string' && k ? k : fallback;
};

class Stop {
  constructor(
    readonly outcome: 'success' | 'failure',
    readonly message: string | null,
    readonly stepId: string,
  ) {}
}

/** Erreur d'une étape, dans les mots de l'agent. */
export class EngineError extends Error {}

const kb = (v: unknown) => Buffer.byteLength(JSON.stringify(v ?? null) ?? 'null') / 1024;

/** Valeurs de lancement validées : types, obligations, valeurs par défaut. Toute entrée non déclarée est refusée. */
export function prepareInputs(declared: readonly TriggerInput[], raw: Record<string, unknown> | undefined): Record<string, unknown> {
  const given = raw ?? {};
  const unknown = Object.keys(given).filter((k) => !declared.some((d) => d.name === k));
  if (unknown.length) throw new EngineError(`Entrée(s) inconnue(s) : ${unknown.join(', ')}`);
  const out: Record<string, unknown> = {};
  for (const d of declared) {
    let v = given[d.name];
    if (v === undefined || v === null || v === '') v = d.default;
    if (v === undefined || v === null || v === '') {
      if (d.required) throw new EngineError(`Entrée « ${d.label} » obligatoire`);
      out[d.name] = null;
      continue;
    }
    if (d.type === 'number') {
      const n = typeof v === 'number' ? v : Number(String(v).replace(',', '.'));
      if (!Number.isFinite(n)) throw new EngineError(`Entrée « ${d.label} » : nombre attendu`);
      v = n;
    } else if (d.type === 'boolean') {
      if (typeof v !== 'boolean') {
        if (v === 'true' || v === 'oui') v = true;
        else if (v === 'false' || v === 'non') v = false;
        else throw new EngineError(`Entrée « ${d.label} » : oui ou non attendu`);
      }
    } else if (typeof v !== 'string') {
      v = String(v);
    }
    if (typeof v === 'string' && v.length > 2000) throw new EngineError(`Entrée « ${d.label} » : 2000 caractères au maximum`);
    out[d.name] = v;
  }
  return out;
}

export async function execute(plan: Plan, opts: ExecuteOptions): Promise<RunResult> {
  const { limits, host } = opts;
  const outputs: RunOutput[] = [];
  let stepExecutions = 0;
  let connectorCalls = 0;
  let agentCalls = 0;
  let dataInChars = 0;
  let dataOutChars = 0;
  const callsByConnector = new Map<string, number>();
  const root: Scope = { inputs: opts.inputs, steps: {}, vars: {} };
  const results = root.steps as Record<string, unknown>;
  const vars = root.vars as Record<string, unknown>;

  /** Listes cumulées (« Ajouter à une liste ») : vars.<nom>, avec leur taille tenue à jour (sans resérialiser). */
  const listKb = new Map<string, number>();
  /**
   * Fichiers remplis au fil de l'exécution, par emplacement et nom : plusieurs cartes (la ligne normale, la ligne
   * d'alerte) complètent le même fichier. Rendus visibles à la fin, abandonnés sur échec.
   */
  const appends = new Map<
    string,
    { handle: string; steps: string[]; columns: string[] | null; rows: number; size?: number; location: string; as: 'csv' | 'excel'; sheet?: string; delimiter: string }
  >();

  const checkSize = (step: Step, v: unknown, what: string) => {
    if (kb(v) > limits.maxValueKb) throw new StepFailure(`${what} trop volumineux (plus de ${limits.maxValueKb} Ko)`, step.id, 'error', true);
  };
  let recovered = 0;
  /** Étapes en erreur contournée (« En cas d'erreur ») : citées si un dépôt reste vide à cause d'elles. */
  const recoveredSteps = new Map<string, { title: string | null; message: string }>();

  const storeHost = (step: Step): StoreHost => {
    if (!host.stores) throw new StepFailure("Espaces des outils indisponibles pour cette exécution", step.id, 'unavailable');
    return host.stores;
  };

  /** Effet demandé à l'hôte : son refus devient l'échec de l'étape, avec son message. */
  async function viaHost<T>(step: Step, fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      throw new StepFailure((e as Error).message, step.id, kindOf(e, 'file'));
    }
  }

  async function runStep(step: Step, scope: Scope, iteration: number[]): Promise<void> {
    if (opts.signal?.aborted) throw new StepFailure('Exécution interrompue', step.id, 'error', true);
    if (++stepExecutions > limits.maxStepExecutions)
      throw new StepFailure(`Limite atteinte : ${limits.maxStepExecutions} étapes exécutées au plus par exécution`, step.id, 'error', true);
    const started = Date.now();
    const startedAt = new Date(started).toISOString();
    let input: unknown;
    let output: unknown;
    const done = (status: 'success' | 'failure' | 'recovered', error?: string) =>
      opts.emit?.({ stepId: step.id, type: step.type, iteration, status, startedAt, durationMs: Date.now() - started, input, output, error });

    try {
      switch (step.type) {
        case 'connector': {
          const values: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(step.input)) {
            const r = resolveValue(v, scope);
            if (r !== null && r !== undefined && r !== '') values[k] = r;
          }
          input = values;
          if (++connectorCalls > limits.maxConnectorCalls)
            throw new StepFailure(`Limite atteinte : ${limits.maxConnectorCalls} appels de connecteurs au plus par exécution`, step.id, 'error', true);
          const connectorId = step.operation.split('.')[0];
          const budget = limits.connectorBudgets?.[connectorId];
          const used = (callsByConnector.get(connectorId) ?? 0) + 1;
          if (budget && used > budget.max) throw new StepFailure(budget.reason, step.id, 'daily_quota', true);
          callsByConnector.set(connectorId, used);
          try {
            output = await host.call(step.operation, values, {
              ...(step.timeout_s ? { timeoutMs: step.timeout_s * 1000 } : {}),
              ...(step.retries !== undefined ? { retries: step.retries } : {}),
              // Fichier renvoyé (ADR-005) : déposé par le serveur dans l'emplacement, avec ses règles.
              ...(step.save_to ? { saveTo: { location: step.save_to, path: step.save_path ? asText(resolveValue(step.save_path, scope)).trim() || null : null } } : {}),
            });
          } catch (e) {
            // Quota du jour épuisé : les appels suivants seraient tous refusés, l'exécution s'arrête.
            const kind = kindOf(e, 'error');
            throw new StepFailure((e as Error).message, step.id, kind, kind === 'daily_quota');
          }
          dataInChars += textSize(output);
          results[step.id] = output;
          break;
        }
        case 'agent': {
          const values: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(step.input)) {
            const r = resolveValue(v, scope);
            if (r !== null && r !== undefined && r !== '') values[k] = r;
          }
          // Un fichier par ligne, ou tous les fichiers d'une liste (chemins, ou objets « fichier » avec leur path).
          const documents: { location: string; path: string }[] = [];
          for (const d of step.documents) {
            if (d.path) {
              documents.push({ location: d.location, path: asText(resolveValue(d.path, scope)) });
              continue;
            }
            const items = d.list ? resolveValue(d.list, scope) : null;
            if (items !== null && !Array.isArray(items)) throw new StepFailure(`Documents de « ${d.location} » : une liste de fichiers est attendue`, step.id, 'invalid_input');
            for (const it of (items ?? []) as unknown[]) {
              const path = it && typeof it === 'object' && !Array.isArray(it) ? asText((it as Record<string, unknown>).path) : asText(it);
              documents.push({ location: d.location, path });
            }
          }
          input = { agent: step.agent, parametres: values, documents: documents.map((d) => `${d.location} : ${d.path}`) };
          if (!Object.keys(values).length && !documents.length) throw new StepFailure("Rien à confier à l'agent : paramètres et documents vides", step.id, 'invalid_input');
          const empty = documents.find((d) => !d.path);
          if (empty) throw new StepFailure(`Document sans chemin (emplacement « ${empty.location} »)`, step.id, 'invalid_input');
          const maxDocs = limits.maxAgentDocuments ?? 20;
          if (documents.length > maxDocs)
            throw new StepFailure(
              `${documents.length} fichiers confiés à l'agent, ${maxDocs} au plus par demande : découpez la liste en paquets (calcul « Découper en paquets ») et confiez chaque paquet dans une boucle`,
              step.id,
              'invalid_input',
            );
          if (++agentCalls > limits.maxAgentCalls)
            throw new StepFailure(`Limite atteinte : ${limits.maxAgentCalls} demandes à des agents au plus par exécution`, step.id, 'error', true);
          const agentHost = host.agent?.bind(host);
          if (!agentHost) throw new StepFailure('Agents IA indisponibles pour cette exécution', step.id, 'unavailable');
          try {
            const folder = step.files_to && step.files_folder ? asText(resolveValue(step.files_folder, scope)).trim() || null : null;
            output = await agentHost(step.agent, values, documents, step.files_to ?? null, step.result ?? null, folder);
          } catch (e) {
            // Plafond du jour atteint : les demandes suivantes seraient toutes refusées, l'exécution s'arrête.
            const kind = kindOf(e, 'error');
            throw new StepFailure((e as Error).message, step.id, kind, kind === 'daily_quota');
          }
          checkSize(step, output, "Résultat de l'agent");
          results[step.id] = output;
          break;
        }
        case 'set': {
          const values: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(step.values)) values[k] = resolveValue(v, scope);
          checkSize(step, values, 'Valeur retenue');
          Object.assign(vars, values);
          results[step.id] = values;
          output = values;
          break;
        }
        case 'output': {
          const value = resolveValue(step.value, scope);
          checkSize(step, value, 'Résultat affiché');
          outputs.push({ stepId: step.id, label: step.label, value });
          results[step.id] = value;
          output = value;
          break;
        }
        case 'list_files': {
          const folder = step.folder ? asText(resolveValue(step.folder, scope)) : '';
          input = { emplacement: step.location, dossier: folder, motif: step.pattern ?? null, sous_dossiers: step.recursive };
          output = await viaHost(step, () => host.files.list(step.location, { folder, pattern: step.pattern ?? null, recursive: step.recursive }));
          results[step.id] = output;
          break;
        }
        case 'read_file': {
          const path = asText(resolveValue(step.path, scope));
          const sheet = step.sheet ? asText(resolveValue(step.sheet, scope)) || undefined : undefined;
          input = { emplacement: step.location, fichier: path, format: step.as, ...(sheet ? { feuille: sheet } : {}) };
          const allowed = FORMAT_READ_EXTENSIONS[step.as];
          if (allowed && !allowed.includes(extensionOf(path)))
            throw new StepFailure(`Le format « ${step.as} » ne lit que les fichiers ${allowed.join(', ')} (fichier « ${path} »)`, step.id);
          const file = await viaHost(step, () => host.files.read(step.location, path));
          const bytes = new Uint8Array(Buffer.from(file.base64, 'base64'));
          const head = { name: file.name, path: file.path, size: file.size };
          output = await readFormat(step, bytes, head, sheet, file.path);
          dataInChars += textSize(output);
          results[step.id] = output;
          break;
        }
        case 'write_file': {
          const path = asText(resolveValue(step.path, scope));
          const ext = extensionOf(path);
          if (!FORMAT_WRITE_EXTENSIONS[step.as].includes(ext))
            throw new StepFailure(
              `Le format « ${step.as} » s'écrit dans un fichier ${FORMAT_WRITE_EXTENSIONS[step.as].join(', ')} (fichier « ${path} »)`,
              step.id,
            );
          const value = resolveValue(step.content, scope);
          // Contenu absent (liste jamais remplie, étape en erreur ou sautée) : le dire, plutôt qu'un format inattendu.
          if ((value === undefined || value === null) && step.content.kind === 'ref' && ['csv', 'excel', 'pdf'].includes(step.as))
            throw new StepFailure(emptyContent(step.content.path, recoveredSteps), step.id);
          const heading = step.heading ? asText(resolveValue(step.heading, scope)) : undefined;
          const bytes = await writeFormat(step, value, ext, heading);
          input = { emplacement: step.location, fichier: path, format: step.as, taille: bytes.byteLength };
          output = await viaHost(step, () => host.files.write(step.location, path, Buffer.from(bytes).toString('base64'), step.if_exists));
          dataOutChars += textSize(value) + textSize(heading);
          results[step.id] = output;
          break;
        }
        case 'append': {
          const rows = appendedRows(step, scope);
          const current = vars[step.list];
          if (current !== undefined && current !== null && !Array.isArray(current))
            throw new StepFailure(`« ${step.list} » est déjà une valeur retenue qui n'est pas une liste : choisissez un autre nom`, step.id);
          const list = (current as unknown[] | undefined) ?? [];
          if (list.length + rows.length > limits.maxRows)
            throw new StepFailure(`Liste « ${step.list} » trop longue : plus de ${limits.maxRows} lignes`, step.id, 'error', true);
          const added = kb(rows);
          const total = (listKb.get(step.list) ?? 0) + added;
          const maxKb = limits.maxListKb ?? 50 * 1024;
          if (total > maxKb)
            throw new StepFailure(
              `Liste « ${step.list} » trop volumineuse : plus de ${Math.round(maxKb / 1024)} Mo en mémoire. Pour un gros volume, utilisez « Ajouter à un fichier » (CSV écrit au fur et à mesure)`,
              step.id,
              'error',
              true,
            );
          listKb.set(step.list, total);
          for (const r of rows) list.push(r);
          vars[step.list] = list;
          input = { liste: step.list, ajout: step.add === 'rows' ? `${rows.length} ligne(s)` : '1 ligne' };
          output = { ajoutees: rows.length, total: list.length };
          results[step.id] = output;
          break;
        }
        case 'append_file': {
          const rows = appendedRows(step, scope);
          const path = asText(resolveValue(step.path, scope));
          const key = `${step.location}/${path}`;
          let a = appends.get(key);
          if (a && a.as !== step.as) throw new StepFailure(`Le fichier « ${path} » est déjà rempli au format ${a.as === 'excel' ? 'Excel' : 'CSV'} par une autre carte`, step.id);
          if (!a) {
            if (!host.files.appendOpen) throw new StepFailure('Ajout à un fichier indisponible pour cette exécution', step.id, 'unavailable');
            const ext = extensionOf(path);
            const allowed = step.as === 'excel' ? ['.xlsx'] : ['.csv', '.tsv', '.txt'];
            if (!allowed.includes(ext)) throw new StepFailure(`« Ajouter à un fichier » (${step.as === 'excel' ? 'Excel' : 'CSV'}) écrit un fichier ${allowed.join(', ')} (fichier « ${path} »)`, step.id);
            const { handle } = await viaHost(step, () => host.files.appendOpen!(step.location, path, step.if_exists));
            a = { handle, steps: [], columns: null, rows: 0, location: step.location, as: step.as, sheet: step.sheet, delimiter: step.delimiter ?? (ext === '.tsv' ? '\t' : ';') };
            appends.set(key, a);
          }
          if (!a.steps.includes(step.id)) a.steps.push(step.id);
          if (a.rows + rows.length > limits.maxRows)
            throw new StepFailure(`Fichier trop long : plus de ${limits.maxRows} lignes`, step.id, 'error', true);
          let chunk = '';
          if (a.as === 'excel') {
            // Excel : lignes gardées telles quelles (types compris) dans le temporaire, une par ligne en JSON ; le
            // classeur est écrit à la fin, avec toutes les colonnes rencontrées.
            chunk = rows.map((r) => `${JSON.stringify(r)}\n`).join('');
          } else {
            // CSV : les colonnes sont celles des premières lignes ; une colonne apparue ensuite est refusée (le fichier
            // ne se réécrit pas), une colonne absente reste vide.
            const { columnsOf, csvLines } = await import('../formats/csv.ts');
            if (!a.columns && rows.length) {
              a.columns = columnsOf(rows);
              chunk = csvLines([], a.columns, a.delimiter, true);
            }
            if (a.columns && rows.length) {
              const extra = columnsOf(rows).filter((c) => !a!.columns!.includes(c));
              if (extra.length)
                throw new StepFailure(
                  `Colonne(s) absente(s) des premières lignes du CSV : ${extra.slice(0, 5).join(', ')}. Ajoutez-les dès le premier ajout (valeur vide), ou choisissez Excel`,
                  step.id,
                );
              chunk += csvLines(rows, a.columns, a.delimiter, false);
            }
          }
          input = { fichier: path, ajout: `${rows.length} ligne(s)` };
          // Taille écrite jusqu'ici (fichier temporaire) : l'avancement se suit carte par carte pendant l'exécution.
          const written = chunk ? await viaHost(step, () => host.files.appendWrite!(a!.handle, Buffer.from(chunk, 'utf8').toString('base64'))) : null;
          a.rows += rows.length;
          if (written) a.size = written.size;
          dataOutChars += chunk.length;
          output = { ajoutees: rows.length, total: a.rows, ...(a.size !== undefined ? { taille: a.size } : {}) };
          results[step.id] = output;
          break;
        }
        case 'transform': {
          const items = resolveValue(step.items, scope);
          input = { lignes: Array.isArray(items) ? items.length : null, operations: step.operations.length };
          try {
            output = transform(items, step.operations, step.as, scope, limits.maxRows);
          } catch (e) {
            if (e instanceof TransformError) throw new StepFailure(e.message, step.id);
            throw e;
          }
          results[step.id] = output;
          break;
        }
        case 'move_file': {
          const path = asText(resolveValue(step.path, scope));
          const folder = step.folder ? asText(resolveValue(step.folder, scope)) : '';
          input = { depart: step.from, fichier: path, arrivee: step.to, dossier: folder };
          output = await viaHost(step, () => host.files.move(step.from, path, step.to, folder, step.if_exists));
          results[step.id] = output;
          break;
        }
        case 'read_store': {
          const stores = storeHost(step);
          const base = { outil: step.tool, espace: step.store, lecture: step.read };
          input = base;
          if (step.read === 'records') {
            const where: Record<string, string | number | boolean | null> = {};
            for (const [k, v] of Object.entries(step.where ?? {})) {
              const r = resolveValue(v, scope);
              if (r !== null && typeof r === 'object') throw new StepFailure(`Filtre « ${k} » : une valeur simple est attendue (texte, nombre, oui/non)`, step.id);
              where[k] = (r ?? null) as string | number | boolean | null;
            }
            input = { ...base, filtre: where };
            output = await viaHost(step, () => stores.records(step.tool, step.store, Object.keys(where).length ? where : null, step.limit ?? null));
          } else if (step.read === 'file_list') {
            output = await viaHost(step, () => stores.list(step.tool, step.store));
          } else {
            const path = asText(resolveValue(step.name ?? { kind: 'literal', value: '' }, scope));
            const sheet = step.sheet ? asText(resolveValue(step.sheet, scope)) || undefined : undefined;
            input = { ...base, fichier: path, format: step.as };
            const allowed = FORMAT_READ_EXTENSIONS[step.as];
            if (allowed && !allowed.includes(extensionOf(path)))
              throw new StepFailure(`Le format « ${step.as} » ne lit que les fichiers ${allowed.join(', ')} (fichier « ${path} »)`, step.id);
            const file = await viaHost(step, () => stores.read(step.tool, step.store, path));
            const bytes = new Uint8Array(Buffer.from(file.base64, 'base64'));
            output = await readFormat(step, bytes, { name: file.name, path: file.name, size: file.size }, sheet, file.name);
          }
          dataInChars += textSize(output);
          results[step.id] = output;
          break;
        }
        case 'write_store': {
          const stores = storeHost(step);
          const base = { outil: step.tool, espace: step.store, ecriture: step.write };
          input = base;
          if (step.write === 'record') {
            const base = step.value ? resolveValue(step.value, scope) : {};
            if (!base || typeof base !== 'object' || Array.isArray(base)) throw new StepFailure("L'élément enregistré doit être un objet (des champs et leurs valeurs)", step.id);
            const value: Record<string, unknown> = { ...(base as Record<string, unknown>) };
            for (const [k, v] of Object.entries(step.fields ?? {})) setField(value, k, resolveValue(v, scope));
            checkSize(step, value, 'Élément enregistré');
            const recordId = step.record_id ? asText(resolveValue(step.record_id, scope)) || null : null;
            input = { ...base, identifiant: recordId };
            output = await viaHost(step, () => stores.put(step.tool, step.store, recordId, value));
            dataOutChars += textSize(value);
          } else {
            const path = asText(resolveValue(step.name ?? { kind: 'literal', value: '' }, scope));
            const ext = extensionOf(path);
            if (!FORMAT_WRITE_EXTENSIONS[step.as].includes(ext))
              throw new StepFailure(`Le format « ${step.as} » s'écrit dans un fichier ${FORMAT_WRITE_EXTENSIONS[step.as].join(', ')} (fichier « ${path} »)`, step.id);
            const value = resolveValue(step.content ?? { kind: 'literal', value: null }, scope);
            const heading = step.heading ? asText(resolveValue(step.heading, scope)) : undefined;
            const bytes = await writeFormat(step, value, ext, heading);
            input = { ...base, fichier: path, format: step.as, taille: bytes.byteLength };
            output = await viaHost(step, () => stores.write(step.tool, step.store, path, Buffer.from(bytes).toString('base64')));
            dataOutChars += textSize(value) + textSize(heading);
          }
          results[step.id] = output;
          break;
        }
        case 'stop': {
          const message = step.message ? String(resolveValue(step.message, scope) ?? '') : null;
          output = { outcome: step.outcome, message };
          done('success');
          throw new Stop(step.outcome, message, step.id);
        }
        case 'if': {
          const yes = evaluateCondition(step.condition, scope);
          output = { branch: yes ? 'then' : 'else' };
          results[step.id] = output;
          done('success');
          for (const s of yes ? step.then : step.else) await runStep(s, scope, iteration);
          return;
        }
        case 'for_each': {
          const items = resolveValue(step.items, scope);
          if (items !== null && !Array.isArray(items)) throw new StepFailure("La valeur parcourue n'est pas une liste", step.id);
          const list = (items ?? []) as unknown[];
          if (list.length > limits.maxIterations)
            throw new StepFailure(`Liste trop longue : ${list.length} éléments, ${limits.maxIterations} au plus par boucle`, step.id);
          input = { elements: list.length };
          output = { count: list.length };
          results[step.id] = output;
          done('success');
          const rows: Record<string, unknown>[] | null = step.collect ? [] : null;
          // Les résultats des étapes de la boucle valent pour un passage : une étape sautée (branche d'un « Si »)
          // ne garde pas le résultat du passage précédent. Après la boucle restent ceux du dernier passage.
          const own: string[] = [];
          walk(step.steps, (x) => own.push(x.id));
          for (let i = 0; i < list.length; i++) {
            for (const id of own) delete results[id];
            const inner: Scope = { ...scope, [step.as]: list[i], [`${step.as}_position`]: i + 1 };
            for (const s of step.steps) await runStep(s, inner, [...iteration, i]);
            if (rows && step.collect) {
              if (rows.length >= limits.maxRows) throw new StepFailure(`Trop de lignes récupérées : ${limits.maxRows} au plus`, step.id);
              rows.push(collectRow(step.collect, list[i], inner, i + 1));
            }
          }
          if (rows) {
            results[step.id] = { count: list.length, rows };
            checkSize(step, rows, 'Lignes récupérées');
          }
          return;
        }
      }
      done('success');
    } catch (e) {
      if (e instanceof Stop) throw e;
      const failure = e instanceof StepFailure ? e : new StepFailure(e instanceof CalcError ? e.message : (e as Error).message, step.id);
      // « En cas d'erreur » : l'échec de l'étape elle-même (jamais une limite) devient son résultat, et l'on poursuit.
      const onError = 'on_error' in step ? step.on_error : undefined;
      if (onError && failure.stepId === step.id && !failure.fatal) {
        output = onError.action === 'fallback' && onError.value ? resolveValue(onError.value, scope) : { error: { kind: failure.kind, message: failure.message } };
        results[step.id] = output;
        recovered++;
        recoveredSteps.set(step.id, { title: step.title ?? null, message: failure.message });
        done('recovered', failure.message);
        return;
      }
      if (failure.stepId === step.id) done('failure', failure.message);
      throw failure;
    }
  }

  /**
   * Fin d'exécution : chaque fichier rempli au fil de l'eau devient visible sous son nom final (converti en Excel s'il
   * le faut), ou est abandonné si l'exécution échoue. Le résultat de l'étape porte alors le fichier déposé.
   */
  const closeAppends = async (ok: boolean) => {
    for (const a of appends.values()) {
      if (!ok) {
        await host.files.appendClose?.(a.handle, null).catch(() => undefined);
        continue;
      }
      // Fichier vide (aucune ligne ajoutée) : rien à déposer.
      if (!a.rows) {
        await host.files.appendClose?.(a.handle, null).catch(() => undefined);
        for (const stepId of a.steps) results[stepId] = { ajoutees: 0, total: 0, fichier: null };
        continue;
      }
      const change = await host.files.appendClose!(a.handle, { as: a.as, sheet: a.sheet, delimiter: a.delimiter });
      for (const stepId of a.steps) {
        results[stepId] = { total: a.rows, fichier: change };
        opts.emit?.({ stepId, type: 'append_file', iteration: [], status: 'success', startedAt: new Date().toISOString(), durationMs: 0, input: { fin: true }, output: results[stepId] });
      }
    }
    appends.clear();
  };

  try {
    for (const s of plan.steps) await runStep(s, root, []);
    try {
      await closeAppends(true);
    } catch (e) {
      const stepId = [...appends.values()][0]?.steps[0] ?? null;
      await closeAppends(false);
      return { status: 'failure', message: `Fichier final non déposé : ${(e as Error).message}`, outputs, failedStep: stepId, stepExecutions, connectorCalls, agentCalls, recovered, dataInChars, dataOutChars };
    }
    return { status: 'success', message: recoveredText(recovered), outputs, failedStep: null, stepExecutions, connectorCalls, agentCalls, recovered, dataInChars, dataOutChars };
  } catch (e) {
    // Arrêt en succès : les fichiers sont déposés ; tout autre arrêt les abandonne (jamais de fichier à moitié rempli).
    if (e instanceof Stop && e.outcome === 'success') {
      try {
        await closeAppends(true);
      } catch (err) {
        await closeAppends(false);
        return { status: 'failure', message: `Fichier final non déposé : ${(err as Error).message}`, outputs, failedStep: e.stepId, stepExecutions, connectorCalls, agentCalls, recovered, dataInChars, dataOutChars };
      }
    } else await closeAppends(false);
    if (e instanceof Stop)
      return {
        status: e.outcome,
        message: e.message ?? (e.outcome === 'success' ? recoveredText(recovered) : null),
        outputs,
        failedStep: e.outcome === 'failure' ? e.stepId : null,
        stepExecutions,
        connectorCalls,
        agentCalls,
        recovered,
        dataInChars,
        dataOutChars,
      };
    const f = e as StepFailure;
    return { status: 'failure', message: f.message, outputs, failedStep: f.stepId ?? null, stepExecutions, connectorCalls, agentCalls, recovered, dataInChars, dataOutChars };
  }
}

function recoveredText(n: number): string | null {
  return n ? `Terminé, avec ${n} erreur${n > 1 ? 's' : ''} contournée${n > 1 ? 's' : ''} (« En cas d'erreur : continuer ») : voir les étapes marquées en orange.` : null;
}

/**
 * Lignes ajoutées par « Ajouter à une liste / à un fichier » : une ligne (l'objet « value », ou une valeur simple dans
 * « valeur », complété par les colonnes), ou toutes les lignes de la liste « value », chacune complétée par les colonnes.
 */
function appendedRows(step: Extract<Step, { type: 'append' | 'append_file' }>, scope: Scope): Record<string, unknown>[] {
  const withColumns = (base: unknown): Record<string, unknown> => {
    const row: Record<string, unknown> = {};
    if (base !== null && base !== undefined) {
      if (typeof base === 'object' && !Array.isArray(base)) for (const [k, v] of Object.entries(base)) setField(row, k, v);
      else setField(row, 'valeur', base);
    }
    for (const [column, value] of Object.entries(step.columns)) setField(row, column, resolveValue(value, scope));
    return row;
  };
  if (step.add === 'rows') {
    const items = step.value ? resolveValue(step.value, scope) : null;
    if (items === null || items === undefined) return [];
    if (!Array.isArray(items)) throw new StepFailure("Les lignes à ajouter ne sont pas une liste (ex. le contenu d'un fichier lu : steps.lecture.content)", step.id);
    return items.map(withColumns);
  }
  return [withColumns(step.value ? resolveValue(step.value, scope) : null)];
}

/** Ligne d'un passage de boucle : l'élément (copié, s'il s'agit d'une ligne) puis les colonnes calculées. */
function collectRow(collect: Collect, item: unknown, scope: Scope, position: number): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  if (collect.item && item !== null && typeof item === 'object' && !Array.isArray(item))
    for (const [k, v] of Object.entries(item)) setField(row, k, v);
  else if (collect.item) setField(row, 'valeur', item);
  for (const [column, value] of Object.entries(collect.columns)) {
    try {
      setField(row, column, resolveValue(value, scope));
    } catch (e) {
      if (e instanceof CalcError) throw new CalcError(`Passage ${position}, colonne « ${column} » : ${e.message}`);
      throw e;
    }
  }
  return row;
}

type ReadStep = Pick<Extract<Step, { type: 'read_file' }>, 'id' | 'as' | 'delimiter' | 'header'>;
type WriteStep = Pick<Extract<Step, { type: 'write_file' }>, 'id' | 'as' | 'delimiter' | 'sheet' | 'orientation'>;

/** Contenu d'un fichier lu, selon le format demandé. Les bibliothèques ne sont chargées que si le plan en a besoin. */
async function readFormat(step: ReadStep, bytes: Uint8Array, head: { name: string; path: string; size: number }, sheet: string | undefined, path: string) {
  const fail = (m: string): never => {
    throw new StepFailure(m, step.id);
  };
  switch (step.as) {
    case 'text': {
      const { text, encoding } = decodeText(bytes);
      return { ...head, encoding, content: text };
    }
    case 'json': {
      const { text } = decodeText(bytes);
      try {
        return { ...head, content: JSON.parse(text) as unknown };
      } catch {
        return fail(`Le fichier « ${path} » n'est pas du JSON valide`);
      }
    }
    case 'csv': {
      const { parseCsv, guessDelimiter } = await import('../formats/csv.ts');
      const { text, encoding } = decodeText(bytes);
      const delimiter = step.delimiter ?? guessDelimiter(text);
      const t = parseCsv(text, { delimiter, header: step.header });
      return { ...head, encoding, delimiter, columns: t.columns, rowCount: t.rows.length, content: t.rows };
    }
    case 'excel': {
      const { readWorkbook } = await import('../formats/excel.ts');
      try {
        const w = readWorkbook(bytes, { sheet, header: step.header });
        return { ...head, sheet: w.sheet, sheets: w.sheets, columns: w.columns, rowCount: w.rows.length, content: w.rows };
      } catch (e) {
        return fail(`Classeur « ${path} » illisible : ${(e as Error).message}`);
      }
    }
    case 'pdf': {
      const { readPdf } = await import('../formats/pdf.ts');
      try {
        const p = await readPdf(bytes);
        return { ...head, pageCount: p.pageCount, pages: p.pages, content: p.text };
      } catch (e) {
        return fail(`PDF « ${path} » illisible : ${(e as Error).message}`);
      }
    }
  }
}

/** Octets à déposer, selon le format demandé. */
/** Message d'un dépôt dont le contenu n'existe pas : la valeur en cause, et l'étape en erreur qui l'explique sans doute. */
function emptyContent(path: string, recovered: Map<string, { title: string | null; message: string }>): string {
  const [root, name] = path.split('.');
  const what =
    root === 'vars' ? `la liste « ${name} » n'a reçu aucune ligne (aucune étape « Ajouter à une liste » ne s'est exécutée)` : `la valeur « ${path} » est vide`;
  const last = [...recovered.entries()].at(-1);
  const cause = last ? ` Étape en erreur pendant l'exécution : « ${last[1].title ?? last[0]} » — ${last[1].message.slice(0, 300)}` : '';
  return `Rien à déposer : ${what}.${cause}`;
}

async function writeFormat(step: WriteStep, value: unknown, ext: string, heading: string | undefined): Promise<Uint8Array> {
  const fail = (m: string): never => {
    throw new StepFailure(m, step.id);
  };
  switch (step.as) {
    case 'text':
      return encodeText(asText(value));
    case 'json':
      return encodeText(JSON.stringify(value, null, 2) ?? 'null');
    case 'csv': {
      const { toCsv } = await import('../formats/csv.ts');
      if (!Array.isArray(value)) return fail('Le contenu d’un CSV doit être une liste de lignes');
      return encodeText(toCsv(value, { delimiter: step.delimiter ?? (ext === '.tsv' ? '\t' : ';') }));
    }
    case 'excel': {
      const { writeWorkbook } = await import('../formats/excel.ts');
      try {
        return writeWorkbook(value, ext, { sheet: step.sheet });
      } catch (e) {
        return fail((e as Error).message);
      }
    }
    case 'pdf': {
      const { createPdf } = await import('../formats/pdf.ts');
      try {
        return await createPdf(value, { heading, orientation: step.orientation });
      } catch (e) {
        return fail(`PDF impossible à produire : ${(e as Error).message}`);
      }
    }
  }
}
