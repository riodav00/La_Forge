/**
 * Hôte des capacités (ADR-001, niveau N1) : code de confiance de la Forge, hors de l'iframe de l'outil.
 *
 * L'outil (origine opaque, sans réseau) envoie ses demandes par postMessage via le SDK embarqué. L'hôte :
 * - n'accepte que les messages de SON iframe, et ne connaît que les capacités lues côté serveur ;
 * - relie chaque emplacement à un dossier choisi par l'utilisateur (sélecteur du navigateur), mémorisé dans
 *   le navigateur de CE poste (IndexedDB de l'interface, par utilisateur et par outil) ;
 * - lit les fichiers du premier niveau, enregistre sans jamais écraser, avec des extensions autorisées ;
 * - conserve les réglages de l'outil dans la Forge (ils suivent l'utilisateur sur tous ses postes) ;
 * - relaie les appels aux connecteurs vers la passerelle du serveur, qui relit elle-même les opérations déclarées ;
 * - affiche les messages et questions de l'outil (forge.notify, forge.confirm) dans une fenêtre de la Forge, à son nom ;
 * - relaie les espaces de stockage (forge.data, forge.store) vers le serveur, qui relit les droits (en essai : en mémoire) ;
 * - signale chaque opération au serveur (nombre et volume, jamais le contenu).
 * Navigateur sans accès aux dossiers (Firefox, Safari) : le SDK se replie sur le choix de fichiers et le téléchargement.
 */
import { api, ApiError } from './api.ts';
import { closeConnection, connectionStatuses, openConnection, type ConnectionStatus } from './connections.ts';
import { MemoryStores, recordForTool, recordFromTool, ServerStores, type StoreBackend, type StoreDecl, type StoreInfo, type Where } from './storeClient.ts';

export interface Slot {
  id: string;
  kind: 'local-folder';
  label: string;
  access: 'read' | 'write';
  accept?: string[];
}

export interface Capabilities {
  slots: Slot[];
  settings: boolean;
  /** Opérations du catalogue des connecteurs (« connecteur.operation »). */
  connectors?: string[];
  /** Impression par le navigateur : seul cas où l'iframe reçoit allow-modals (comme l'en-tête servi par la Forge). */
  print?: boolean;
  /** Messages et questions affichés par la Forge (forge.notify, forge.confirm). */
  dialogs?: boolean;
  /** Espaces de stockage conservés par la Forge (forge.data, forge.store). */
  stores?: StoreDecl[];
  /** Agents du Studio (forge.agent) : tâche, ou conversation dessinée par la Forge au-dessus de l'outil. */
  agents?: string[];
  /** Workflows lancés par l'outil (forge.workflow), ADR-004 lot 2. */
  workflows?: string[];
}

/** Emplacement réservé par l'outil pour une conversation, dans le repère de son iframe. */
export interface ChatRect {
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
}

/** Conversation avec un agent ouverte par l'outil : la Forge la dessine, l'outil n'en voit rien. */
export interface AgentChat {
  handle: number;
  agent: string;
  conversationId: string;
  title: string | null;
  rect: ChatRect;
}

/** Réponse d'une tâche confiée à un agent : résultat, et fichiers produits (adresse de téléchargement de la Forge). */
interface TaskReply {
  result: unknown;
  /** Avis de la Forge : données masquées ou coupées avant l'agent, réponse filtrée. */
  notices?: string[];
  files?: { id: string; name: string; mime: string; size: number; url: string }[];
}

/** Agent déclaré, tel que décrit par le serveur (GET /api/agents/describe). */
export interface AgentInfo {
  id: string;
  name: string;
  description: string;
  usages: { conversation: boolean; structured: boolean };
  available: boolean;
  /** Ce que l'agent utilise, hérité par l'outil : services (et connexions personnelles), espaces de stockage. */
  needs?: AgentNeeds | null;
}

export interface AgentNeeds {
  operations: { ref: string; connector: string; connectorId: string; label: string; effect: string; available: boolean; reason: string | null; userAuthorization: boolean }[];
  stores: { tool: string; toolName: string; store: string; label: string; type: 'data' | 'files'; scope: string; personal: boolean; access: 'read' | 'read_write'; available: boolean }[];
  userConnectors: string[];
}

/** Message ou question de l'outil, en attente de réponse de l'utilisateur. */
/** Workflow déclaré par l'outil, décrit pour cet utilisateur (GET …/workflows/:wf). */
export interface AppWorkflowInfo {
  id: string;
  name: string;
  description: string;
  inputs: { name: string; label: string; type: string; required: boolean }[];
  mode: 'real' | 'simulation';
  owner: boolean;
  locations: { id: string; label: string; access: string; root: { id: string; label: string } | null; folder: string; personal: boolean; problem: string | null }[];
  roots: { id: string; label: string; access: string }[];
  writes: string[];
  typicalMs: number | null;
  longMs: number;
}

/** Exécution lancée par l'outil, suivie par la Forge (bandeau au-dessus de l'outil). */
export interface AppRunView {
  key: string;
  workflowId: string;
  name: string;
  runId: number;
  status: string;
  message: string | null;
  stepCount: number;
  startedAt: number;
  /** Traitement long : l'outil n'attend plus, l'utilisateur sera prévenu à la fin. */
  background: boolean;
  simulation: boolean;
}

interface AppRunState {
  runId: number;
  status: string;
  message: string | null;
  outputs: { label: string; value: unknown }[];
  stepCount: number;
  durationMs: number | null;
  simulation: boolean;
}

export interface ToolDialog {
  kind: 'notify' | 'confirm';
  message: string;
  ok: string;
  cancel: string;
  /** Question posée par la Forge elle-même (accord avant un lancement), pas par l'outil. */
  forge?: boolean;
}

/** Bac à sable de l'iframe : celui de la politique, plus allow-modals si l'outil déclare l'impression. */
export function frameSandbox(capabilities: Capabilities | undefined): string {
  return capabilities?.print ? 'allow-scripts allow-downloads allow-modals' : 'allow-scripts allow-downloads';
}

/** Description d'une opération (GET /api/connectors/describe). */
export interface OperationInfo {
  ref: string;
  connector: string;
  provider: string;
  label: string;
  description: string;
  available: boolean;
  reason: string | null;
  connectorId: string;
  /** Le service demande à chaque utilisateur de se connecter (OAuth 2.0 Authorization Code). */
  userAuthorization: boolean;
}

export interface SlotMeta {
  folderName?: string;
  at?: string;
}

/** Contexte renvoyé par GET /api/tools/:id/context. */
export interface ToolContext {
  toolId: string;
  version: number;
  capabilities: Capabilities;
  capHash: string;
  settings: unknown;
  meta: Record<string, SlotMeta>;
  capabilitiesChanged: boolean;
  limits: { settingsMaxKb: number };
}

export interface HostConfig {
  capabilities: Capabilities;
  /** Empreinte des capacités : un dossier mémorisé pour d'autres capacités est oublié. */
  capHash: string;
  /** Portée des dossiers mémorisés : « tool:<id> » (outil publié) ou « session:<id> » (essai). */
  scope: string;
  userId: number;
  /** Outil publié : réglages conservés par la Forge, opérations tracées. Absent pendant l'essai. */
  toolId?: string;
  /** Essai pendant la création : les appels aux connecteurs passent par la demande en cours. */
  sessionId?: string;
  version?: number;
  settings?: unknown;
  meta?: Record<string, SlotMeta>;
  capabilitiesChanged?: boolean;
}

export type SlotStatus = 'unsupported' | 'none' | 'prompt' | 'granted';
export interface SlotState {
  status: SlotStatus;
  folderName?: string;
}

/** Extensions que l'hôte accepte d'écrire (mêmes valeurs que server/src/core/capabilities.ts). */
const WRITE_EXTENSIONS = ['.xlsx', '.xls', '.ods', '.csv', '.tsv', '.txt', '.md', '.json', '.xml', '.pdf', '.docx', '.pptx', '.png', '.jpg', '.jpeg'];
const MAX_READ_FILES = 1000;
/** Enregistrements par demande groupée (putMany, replaceAll), comme le serveur. */
const MAX_BATCH = 1000;
const MAX_WRITE_BYTES = 100 * 1024 * 1024;
const MAX_WRITES = 500;
const MAX_DIALOGS = 200;
const MAX_MESSAGE = 2000;

// ------------------------------------------------------------------ API d'accès aux fichiers (Chrome, Edge)

type PermMode = 'read' | 'readwrite';
interface DirHandle {
  kind: 'directory';
  name: string;
  queryPermission(d: { mode: PermMode }): Promise<PermissionState>;
  requestPermission(d: { mode: PermMode }): Promise<PermissionState>;
  entries(): AsyncIterableIterator<[string, { kind: 'file' | 'directory' }]>;
  getFileHandle(name: string, opts?: { create?: boolean }): Promise<FileHandle>;
}
interface FileHandle {
  kind: 'file';
  getFile(): Promise<File>;
  createWritable(): Promise<{ write(data: Blob): Promise<void>; close(): Promise<void> }>;
}
type Picker = (opts: { id?: string; mode?: PermMode; startIn?: string }) => Promise<DirHandle>;

function picker(): Picker | null {
  const w = window as unknown as { showDirectoryPicker?: Picker };
  return window.isSecureContext && typeof w.showDirectoryPicker === 'function' ? w.showDirectoryPicker.bind(window) : null;
}

export const foldersSupported = () => picker() !== null;

// ------------------------------------------------------------------ Dossiers mémorisés (IndexedDB de l'interface)

interface Stored {
  handle: DirHandle;
  capHash: string;
  access: Slot['access'];
}

function idb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('forge-host', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('folders');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function store<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest): Promise<T> {
  const db = await idb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const req = fn(db.transaction('folders', mode).objectStore('folders'));
      req.onsuccess = () => resolve(req.result as T);
      req.onerror = () => reject(req.error);
    });
  } finally {
    db.close();
  }
}

const idbGet = (key: string) => store<Stored | undefined>('readonly', (s) => s.get(key)).catch(() => undefined);
const idbPut = (key: string, v: Stored) => store('readwrite', (s) => s.put(v, key)).catch(() => undefined);
const idbDel = (key: string) => store('readwrite', (s) => s.delete(key)).catch(() => undefined);

// ------------------------------------------------------------------ Aides

class HostError extends Error {}

function matches(name: string, accept: string[]): boolean {
  const lower = name.toLowerCase();
  return !accept.length || accept.some((e) => lower.endsWith(e));
}

/** Nom de fichier sûr : sans chemin, sans caractère interdit sous Windows, extension autorisée, nom réservé évité. */
export function safeFileName(raw: string, accept: string[]): { base: string; ext: string } {
  let name = String(raw).split(/[\\/]/).pop() ?? '';
  name = name.replace(/[\u0000-\u001f<>:"|?*]/g, '_').trim().replace(/[. ]+$/, '');
  const dot = name.lastIndexOf('.');
  if (!name || dot <= 0) throw new HostError('Nom de fichier invalide : une extension est attendue (ex. resultat.xlsx).');
  const ext = name.slice(dot).toLowerCase();
  const allowed = accept.length ? accept.filter((e) => WRITE_EXTENSIONS.includes(e)) : WRITE_EXTENSIONS;
  if (!allowed.includes(ext)) throw new HostError(`Type de fichier non autorisé à l'enregistrement : ${ext}`);
  let base = name.slice(0, dot).slice(0, 120);
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(base)) base = `_${base}`;
  return { base, ext };
}

function pickerId(scope: string, slot: string): string {
  let h = 0;
  for (const c of `${scope}:${slot}`) h = (Math.imul(h, 31) + c.charCodeAt(0)) | 0;
  return `forge${(h >>> 0).toString(36)}`;
}

// ------------------------------------------------------------------ Hôte

/** Demande de l'outil à la Forge, pour le journal de la séance : nature, cible, résultat ; jamais les données. */
export interface HostLogEntry {
  type: string;
  target: string;
  ok: boolean;
  ms: number;
  error?: string;
}

/** Cible lisible d'une demande (opération, espace, emplacement), sans aucune valeur transmise. */
function logTarget(type: string, payload: unknown): string {
  const p = (payload ?? {}) as Record<string, unknown>;
  const s = (v: unknown) => (typeof v === 'string' || typeof v === 'number' ? String(v).slice(0, 80) : '');
  if (type === 'call') return s(p.operation);
  if (type.startsWith('agent.')) return [s(p.agent), Array.isArray(p.files) && p.files.length ? `${p.files.length} document(s)` : ''].filter(Boolean).join(' / ');
  if (type === 'data.putMany' || type === 'data.replaceAll') return `${s(p.store)} / ${Array.isArray(p.records) ? p.records.length : 0} éléments`;
  if (type.startsWith('data.')) return [s(p.store), s(p.id)].filter(Boolean).join(' / ');
  if (type.startsWith('store.')) return [s(p.store), s(p.name)].filter(Boolean).join(' / ');
  if (type === 'files' || type === 'save') return [s(p.slot), s(p.name)].filter(Boolean).join(' / ');
  return '';
}

export class ForgeHost {
  /** Journal de la séance (mode avancé) : appelé pour chaque demande de l'outil. */
  log: ((e: HostLogEntry) => void) | null = null;
  readonly states = new Map<string, SlotState>();
  /** Services interrogés par l'outil, tels que décrits par le serveur (libellé, disponibilité). */
  operations: OperationInfo[] = [];
  /** Connexions de l'utilisateur aux services qui le demandent (une par service, partagée par tous ses outils). */
  connections: ConnectionStatus[] = [];
  /** Services dont un appel vient d'être refusé faute de connexion : la zone d'accès les met en avant. */
  readonly connectionNeeded = new Set<string>();
  private handles = new Map<string, DirHandle>();
  private iframe: HTMLIFrameElement | null = null;
  private memory: unknown = null;
  private writes = 0;
  private disposed = false;
  /** Message ou question affiché (un seul à la fois). */
  dialog: ToolDialog | null = null;
  private dialogResolve: ((value: boolean) => void) | null = null;
  private dialogsShown = 0;
  /** Espaces de stockage : serveur (outil publié) ou mémoire (essai). */
  readonly stores: StoreBackend | null;
  storeInfos: StoreInfo[] = [];
  storesEnabled = true;
  /** Conversations ouvertes par l'outil (au plus 3), par poignée. */
  readonly chats = new Map<number, AgentChat>();
  agentInfos: AgentInfo[] = [];
  /** Workflows déclarés, décrits pour cet utilisateur ; exécutions suivies (les plus récentes d'abord). */
  workflowInfos: AppWorkflowInfo[] = [];
  runs: AppRunView[] = [];
  /** Workflows dont l'utilisateur a accepté les modifications (une fois par ouverture de l'outil). */
  private readonly writesAccepted = new Set<string>();

  constructor(
    readonly cfg: HostConfig,
    private readonly onChange: () => void,
  ) {
    this.memory = cfg.settings ?? null;
    for (const s of cfg.capabilities.slots) this.states.set(s.id, { status: foldersSupported() ? 'none' : 'unsupported' });
    const decls = cfg.capabilities.stores ?? [];
    this.stores = decls.length ? (cfg.toolId ? new ServerStores(cfg.toolId, cfg.version) : new MemoryStores(decls)) : null;
    void this.restore();
    void this.describeOperations();
    void this.refreshStores().catch(() => undefined);
    void this.describeAgents();
    void this.describeWorkflows();
  }

  // ---------------------------------------------------------------- Workflows (ADR-004, lot 2)

  private workflowBase(workflow: unknown): string {
    const id = String(workflow ?? '');
    if (!(this.cfg.capabilities.workflows ?? []).includes(id)) throw new HostError(`Workflow « ${id} » non déclaré par cet outil.`);
    const base = this.cfg.toolId ? `/api/tools/${this.cfg.toolId}` : this.cfg.sessionId ? `/api/sessions/${this.cfg.sessionId}` : null;
    if (!base) throw new HostError('Workflow indisponible dans ce contexte.');
    return `${base}/workflows/${encodeURIComponent(id)}`;
  }

  private versionQuery(): string {
    return this.cfg.toolId && this.cfg.version ? `?version=${this.cfg.version}` : '';
  }

  /** Relit la description des workflows (dossiers à régler pour cet utilisateur). */
  async describeWorkflows() {
    const ids = this.cfg.capabilities.workflows ?? [];
    if (!ids.length) return;
    const infos: AppWorkflowInfo[] = [];
    for (const id of ids) {
      try {
        infos.push(await api<AppWorkflowInfo>(`${this.workflowBase(id)}${this.versionQuery()}`));
      } catch {
        // workflow indisponible : le lancement dira pourquoi
      }
    }
    this.workflowInfos = infos;
    await this.refreshConnections().catch(() => undefined);
    if (!this.disposed) this.onChange();
  }

  /** Dossier choisi par l'utilisateur pour un emplacement du workflow (null : celui de l'auteur). */
  async bindWorkflowLocation(workflowId: string, location: string, rootId: string | null, folder = '') {
    const info = await api<AppWorkflowInfo>(`${this.workflowBase(workflowId)}/locations/${encodeURIComponent(location)}${this.versionQuery()}`, {
      method: 'PUT',
      body: { rootId, folder },
    });
    this.workflowInfos = this.workflowInfos.map((w) => (w.id === workflowId ? info : w));
    if (!this.disposed) this.onChange();
  }

  private runResult(r: AppRunState) {
    return { status: r.status, message: r.message, outputs: r.outputs, runId: r.runId, ...(r.simulation ? { simulation: true } : {}) };
  }

  private trackRun(view: AppRunView, r: AppRunState) {
    view.status = r.status;
    view.message = r.message;
    view.stepCount = r.stepCount;
    if (!this.disposed) this.onChange();
  }

  /** Arrêt demandé depuis le bandeau de suivi. */
  async stopRun(key: string) {
    const v = this.runs.find((x) => x.key === key);
    if (!v || v.status !== 'running') return;
    const r = await api<AppRunState>(`${this.workflowBase(v.workflowId)}/runs/${v.runId}/stop${this.versionQuery()}`, { body: {} });
    this.trackRun(v, r);
  }

  dismissRun(key: string) {
    this.runs = this.runs.filter((x) => x.key !== key);
    if (!this.disposed) this.onChange();
  }

  /**
   * Lancement demandé par l'outil : dossiers vérifiés, accord de l'utilisateur pour ce que le workflow modifie, suivi
   * affiché par la Forge. Un traitement long continue sans l'outil : il reçoit { status: 'running', runId }.
   */
  private async workflowRun(payload: unknown): Promise<unknown> {
    const p = (payload ?? {}) as { workflow?: unknown; inputs?: unknown };
    const base = this.workflowBase(p.workflow);
    const id = String(p.workflow);
    const info = await api<AppWorkflowInfo>(`${base}${this.versionQuery()}`);
    this.workflowInfos = [...this.workflowInfos.filter((w) => w.id !== id), info];
    const missing = info.locations.filter((l) => l.problem);
    if (missing.length) {
      if (!this.disposed) this.onChange();
      throw new HostError(`Dossiers à choisir avant de lancer « ${info.name} » : ${missing.map((l) => l.label).join(', ')}. Ouvrez le panneau « Accès et données ».`);
    }
    if (info.writes.length && info.mode === 'real' && !this.writesAccepted.has(id)) {
      if (this.dialog) throw new HostError('Un message de cet outil est déjà affiché.');
      this.dialog = {
        kind: 'confirm',
        message: `L'outil lance le workflow « ${info.name} », avec vos droits. Il ${info.writes.join(' ; ')}. Lancer ?`,
        ok: 'Lancer',
        cancel: 'Annuler',
        forge: true,
      };
      if (!this.disposed) this.onChange();
      const ok = await new Promise<boolean>((resolve) => (this.dialogResolve = resolve));
      if (!ok) throw new HostError('Lancement annulé par l’utilisateur.');
      this.writesAccepted.add(id);
    }
    const inputs = p.inputs && typeof p.inputs === 'object' && !Array.isArray(p.inputs) ? p.inputs : {};
    const first = await api<AppRunState>(`${base}/runs`, { body: { inputs, ...this.versionBody() } });
    const view: AppRunView = {
      key: `${id}-${first.runId}`,
      workflowId: id,
      name: info.name,
      runId: first.runId,
      status: first.status,
      message: first.message,
      stepCount: first.stepCount,
      startedAt: Date.now(),
      background: false,
      simulation: first.simulation,
    };
    this.runs = [view, ...this.runs].slice(0, 5);
    if (!this.disposed) this.onChange();
    let r = first;
    while (r.status === 'running') {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      if (this.disposed) return { status: 'running', runId: r.runId, message: null, outputs: [] };
      r = await api<AppRunState>(`${base}/runs/${r.runId}${this.versionQuery()}`);
      this.trackRun(view, r);
      if (r.status === 'running' && !view.background && Date.now() - view.startedAt > info.longMs) {
        // Traitement long : l'outil reprend la main, la Forge garde le suivi et prévient à la fin.
        view.background = true;
        void this.followInBackground(view, base);
        return { status: 'running', runId: r.runId, message: 'Traitement long : la Forge vous prévient à la fin.', outputs: [] };
      }
    }
    return this.runResult(r);
  }

  private async followInBackground(view: AppRunView, base: string) {
    while (!this.disposed && view.status === 'running') {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      try {
        this.trackRun(view, await api<AppRunState>(`${base}/runs/${view.runId}${this.versionQuery()}`));
      } catch {
        return;
      }
    }
  }

  /** Paramètres de la solution dont l'outil publié fait partie (null hors solution ou pendant l'essai). */
  private async solutionSettings(): Promise<unknown> {
    if (!this.cfg.toolId) return null;
    return (await api<{ settings: unknown }>(`/api/tools/${this.cfg.toolId}/solution-settings${this.versionQuery()}`)).settings ?? null;
  }

  private async workflowStatus(payload: unknown): Promise<unknown> {
    const p = (payload ?? {}) as { workflow?: unknown; runId?: unknown };
    const runId = Number(p.runId);
    if (!Number.isInteger(runId) || runId < 1) throw new HostError('Numéro d’exécution invalide.');
    return this.runResult(await api<AppRunState>(`${this.workflowBase(p.workflow)}/runs/${runId}${this.versionQuery()}`));
  }

  private async describeAgents() {
    const ids = this.cfg.capabilities.agents ?? [];
    if (!ids.length) return;
    try {
      this.agentInfos = (await api<{ agents: AgentInfo[] }>(`/api/agents/describe?ids=${encodeURIComponent(ids.join(','))}`)).agents;
      // Connexions demandées par les agents : héritées par l'outil (même « Se connecter »).
      await this.refreshConnections().catch(() => undefined);
      if (!this.disposed) this.onChange();
    } catch {
      // description indisponible : les appels restent contrôlés par le serveur
    }
  }

  private agentBase(agent: unknown): string {
    const id = String(agent ?? '');
    if (!(this.cfg.capabilities.agents ?? []).includes(id)) throw new HostError(`Agent « ${id} » non déclaré par cet outil.`);
    const base = this.cfg.toolId ? `/api/tools/${this.cfg.toolId}` : this.cfg.sessionId ? `/api/sessions/${this.cfg.sessionId}` : null;
    if (!base) throw new HostError('Agent indisponible dans ce contexte.');
    return `${base}/agents/${encodeURIComponent(id)}`;
  }

  private versionBody(): Record<string, unknown> {
    return this.cfg.toolId && this.cfg.version ? { version: this.cfg.version } : {};
  }

  /** Tâche confiée à un agent : la réponse (texte, données) revient à l'outil. */
  private async agentRun(payload: unknown): Promise<unknown> {
    const p = (payload ?? {}) as { agent?: unknown; input?: unknown; files?: unknown };
    const url = `${this.agentBase(p.agent)}/run`;
    const raw = Array.isArray(p.files) ? p.files : [];
    if (!raw.length) {
      return this.taskResult(await api<TaskReply>(url, { body: { input: p.input ?? {}, ...this.versionBody() } }));
    }
    // Documents confiés à l'agent : envoyés tels quels (multipart), contrôlés à nouveau par le serveur.
    if (raw.length > 5) throw new HostError('Trop de documents : 5 au plus par demande.');
    const form = new FormData();
    form.append('input', JSON.stringify(p.input ?? {}));
    const version = this.versionBody().version;
    if (version !== undefined) form.append('version', String(version));
    for (const f of raw as { name?: unknown; type?: unknown; blob?: unknown }[]) {
      if (!(f?.blob instanceof Blob)) throw new HostError('Document invalide.');
      if (f.blob.size > 10 * 1024 * 1024) throw new HostError('Document trop volumineux (10 Mo au plus).');
      const name = String(f.name ?? 'document').slice(0, 120);
      // Lu en mémoire avant l'envoi : un fichier illisible (fichier OneDrive non téléchargé, déplacé ou modifié depuis
      // son choix) est signalé clairement, au lieu de l'échec réseau « Failed to fetch » du navigateur.
      let copy: Blob;
      try {
        copy = new Blob([await f.blob.arrayBuffer()], { type: f.blob.type });
      } catch {
        throw new HostError(`Le document « ${name} » n'a pas pu être lu sur votre poste (fichier en ligne non téléchargé, déplacé ou modifié depuis son choix). Ouvrez-le ou téléchargez-le, puis choisissez-le à nouveau.`);
      }
      form.append('file', copy, name);
    }
    return this.taskResult(await api<TaskReply>(url, { form }));
  }

  /**
   * Réponse d'une tâche : texte ou données, et les fichiers produits par l'agent (interpréteur de code), déjà contrôlés
   * par la Forge. L'hôte les télécharge et les remet à l'outil en File : l'outil ne voit jamais d'adresse de la Forge.
   */
  private async taskResult(r: TaskReply): Promise<{ text: string; data: unknown; files?: File[]; notices?: string[] }> {
    const base = {
      ...(typeof r.result === 'string' ? { text: r.result, data: null } : { text: '', data: r.result ?? null }),
      ...(r.notices?.length ? { notices: r.notices } : {}),
    };
    if (!r.files?.length) return base;
    const files: File[] = [];
    for (const f of r.files) {
      const res = await fetch(f.url, { credentials: 'same-origin' });
      if (!res.ok) throw new HostError(`Fichier « ${f.name} » produit par l'agent non récupéré (${res.status}).`);
      files.push(new File([await res.blob()], f.name, { type: f.mime }));
    }
    return { ...base, files };
  }

  private chatRect(v: unknown): ChatRect {
    const r = (v ?? {}) as Record<string, unknown>;
    const n = (x: unknown, max: number) => (typeof x === 'number' && Number.isFinite(x) ? Math.max(-max, Math.min(max, Math.round(x))) : 0);
    return { x: n(r.x, 20000), y: n(r.y, 20000), width: Math.max(0, n(r.width, 4000)), height: Math.max(0, n(r.height, 4000)), visible: r.visible === true };
  }

  private async chatOpen(payload: unknown): Promise<null> {
    const p = (payload ?? {}) as { handle?: unknown; agent?: unknown; context?: unknown; rect?: unknown; title?: unknown };
    const handle = Number(p.handle);
    if (!Number.isInteger(handle) || handle < 1) throw new HostError('Conversation invalide.');
    if (this.chats.has(handle)) throw new HostError('Conversation déjà ouverte.');
    if (this.chats.size >= 3) throw new HostError('Trois conversations au plus à la fois dans un outil.');
    const c = await api<{ id: string }>(`${this.agentBase(p.agent)}/conversations`, { body: { context: p.context ?? null, ...this.versionBody() } });
    if (this.disposed) return null;
    this.chats.set(handle, {
      handle,
      agent: String(p.agent),
      conversationId: c.id,
      title: typeof p.title === 'string' && p.title.trim() ? p.title.trim().slice(0, 80) : null,
      rect: this.chatRect(p.rect),
    });
    this.onChange();
    return null;
  }

  private chatMove(payload: unknown): null {
    const p = (payload ?? {}) as { handle?: unknown; rect?: unknown };
    const c = this.chats.get(Number(p.handle));
    if (!c) return null;
    c.rect = this.chatRect(p.rect);
    if (!this.disposed) this.onChange();
    return null;
  }

  private chatClose(payload: unknown): null {
    if (this.chats.delete(Number((payload as { handle?: unknown })?.handle)) && !this.disposed) this.onChange();
    return null;
  }

  /** « Envoyer à l'application » : seul ce que l'utilisateur choisit d'envoyer sort de la conversation. */
  sendResult(handle: number, value: { text: string; data: unknown; files?: File[] }) {
    const frame = this.iframe?.contentWindow;
    if (!frame || !this.chats.has(handle)) return;
    frame.postMessage({ forge: 1, event: 'agent.result', handle, value }, '*');
  }

  /** Description des espaces pour cet utilisateur (droits, occupation, « à remplir »). */
  async refreshStores() {
    if (!this.stores) return;
    const r = await this.stores.info();
    this.storesEnabled = r.enabled;
    this.storeInfos = r.stores;
    if (!this.disposed) this.onChange();
  }

  /**
   * Réglages qui attendent l'utilisateur : dossier à choisir ou à autoriser, connexion à un service, espace à remplir,
   * accès modifiés par une nouvelle version. Le panneau s'ouvre de lui-même tant qu'il en reste.
   */
  get pendingCount(): number {
    let n = this.cfg.capabilitiesChanged ? 1 : 0;
    for (const st of this.states.values()) if (st.status === 'none' || st.status === 'prompt') n++;
    for (const id of this.userConnectors) {
      const c = this.connections.find((x) => x.connector === id);
      if (c && !c.connected && c.available) n++;
    }
    // Espace à remplir : seulement pour qui peut le remplir (le concepteur, pour un espace commun qu'il gère).
    n += this.storeInfos.filter((s) => s.pending && s.canWrite).length;
    // Dossiers à choisir pour les workflows que l'outil lance.
    for (const w of this.workflowInfos) n += w.locations.filter((l) => l.problem).length;
    return n;
  }

  private storeDecl(id: unknown, type: StoreDecl['type']): StoreDecl {
    const s = (this.cfg.capabilities.stores ?? []).find((x) => x.id === id);
    if (!s || s.type !== type || !this.stores) throw new HostError(`Espace ${type === 'data' ? 'de données' : 'de fichiers'} « ${String(id)} » non déclaré par cet outil.`);
    if (!this.storesEnabled) throw new HostError("Les espaces de stockage des outils sont désactivés par l'administration.");
    return s;
  }

  private async dataOp(type: string, payload: unknown): Promise<unknown> {
    const p = (payload ?? {}) as { store?: unknown; id?: unknown; record?: unknown; where?: unknown; limit?: unknown; offset?: unknown };
    const s = this.storeDecl(p.store, 'data');
    const stores = this.stores!;
    switch (type) {
      case 'data.list': {
        const where = p.where && typeof p.where === 'object' && !Array.isArray(p.where) ? (p.where as Where) : null;
        const limit = typeof p.limit === 'number' ? Math.min(Math.max(1, Math.floor(p.limit)), 1000) : undefined;
        const offset = typeof p.offset === 'number' ? Math.max(0, Math.floor(p.offset)) : undefined;
        const r = await stores.list(s.id, { where, limit, offset });
        return { items: r.items.map(recordForTool), total: r.total };
      }
      case 'data.get': {
        const r = await stores.get(s.id, String(p.id ?? ''));
        return r ? recordForTool(r) : null;
      }
      case 'data.put': {
        const { id, expectedVersion, data } = recordFromTool(p.record);
        const r = await stores.put(s.id, id, data, expectedVersion);
        void this.refreshStores().catch(() => undefined);
        return r;
      }
      case 'data.putMany':
      case 'data.replaceAll': {
        const raw = (payload as { records?: unknown }).records;
        if (!Array.isArray(raw)) throw new HostError("Liste d'enregistrements invalide : un tableau d'objets est attendu.");
        if (raw.length > MAX_BATCH) throw new HostError(`Trop d'enregistrements en une fois (${MAX_BATCH} au maximum) : découpez la liste.`);
        const r = await stores.putMany(s.id, raw.map(recordFromTool), type === 'data.replaceAll');
        void this.refreshStores().catch(() => undefined);
        return r;
      }
      default: {
        await stores.remove(s.id, String(p.id ?? ''));
        void this.refreshStores().catch(() => undefined);
        return null;
      }
    }
  }

  private async fileOp(type: string, payload: unknown): Promise<unknown> {
    const p = (payload ?? {}) as { store?: unknown; name?: unknown; data?: unknown };
    const s = this.storeDecl(p.store, 'files');
    const stores = this.stores!;
    const byName = async (name: unknown) => {
      const f = (await stores.files(s.id)).find((x) => x.name === name);
      if (!f) throw new HostError(`Fichier « ${String(name)} » introuvable dans l'espace « ${s.label} ».`);
      return f;
    };
    switch (type) {
      case 'store.list':
        return (await stores.files(s.id)).map((f) => ({ name: f.name, size: f.size, type: f.mime ?? '', updatedAt: f.updatedAt }));
      case 'store.read': {
        const f = await byName(p.name);
        const blob = await stores.read(s.id, f.id);
        return new File([blob], f.name, { type: f.mime ?? blob.type });
      }
      case 'store.write': {
        if (!(p.data instanceof Blob)) throw new HostError('Contenu à enregistrer invalide.');
        const f = await stores.write(s.id, String(p.name ?? ''), p.data);
        void this.refreshStores().catch(() => undefined);
        return { name: f.name, size: f.size };
      }
      default: {
        const f = await byName(p.name);
        await stores.removeFile(s.id, f.id);
        void this.refreshStores().catch(() => undefined);
        return null;
      }
    }
  }

  private get declaredOperations(): string[] {
    return this.cfg.capabilities.connectors ?? [];
  }

  private async describeOperations() {
    const ops = this.declaredOperations;
    if (!ops.length) return;
    try {
      this.operations = await api<OperationInfo[]>(`/api/connectors/describe?ops=${encodeURIComponent(ops.join(','))}`);
      if (!this.disposed) this.onChange();
      await this.refreshConnections();
    } catch {
      // description indisponible : les appels restent contrôlés par le serveur
    }
  }

  /** Services de l'outil qui demandent une connexion personnelle. */
  get userConnectors(): string[] {
    return [...new Set([...this.operations.filter((o) => o.userAuthorization).map((o) => o.connectorId), ...this.agentInfos.flatMap((a) => a.needs?.userConnectors ?? [])])];
  }

  /** Agents de l'outil qui passent par ce service (connexion héritée). */
  agentsUsing(connectorId: string): string[] {
    return this.agentInfos.filter((a) => a.needs?.userConnectors.includes(connectorId)).map((a) => a.name);
  }

  async refreshConnections() {
    const ids = this.userConnectors;
    if (!ids.length) return;
    this.connections = await connectionStatuses(ids);
    for (const c of this.connections) if (c.connected) this.connectionNeeded.delete(c.connector);
    if (!this.disposed) this.onChange();
  }

  /** « Se connecter » : fenêtre de la Forge, puis relecture de l'état. Une connexion existante (autre outil) est réutilisée. */
  async connect(connectorId: string): Promise<string | null> {
    const r = await openConnection(connectorId);
    await this.refreshConnections();
    const now = this.connections.find((c) => c.connector === connectorId);
    if (now?.connected) return null;
    return r.message ?? 'Connexion non établie.';
  }

  async disconnect(connectorId: string) {
    await closeConnection(connectorId);
    await this.refreshConnections();
  }

  get persistentSettings(): boolean {
    return Boolean(this.cfg.toolId);
  }

  /**
   * Relie l'hôte à l'iframe de l'outil et ouvre l'écoute de ses messages. Appelable à nouveau après dispose()
   * (React peut démonter puis remonter le même composant) : l'écoute est alors rétablie.
   */
  attach(iframe: HTMLIFrameElement | null) {
    this.iframe = iframe;
    this.disposed = false;
    // Outil rechargé : ses conversations sont à rouvrir par lui (il ne les voit pas, il ne les retrouverait pas).
    this.chats.clear();
    window.removeEventListener('message', this.onMessage);
    window.addEventListener('message', this.onMessage);
  }

  dispose() {
    this.answer(false);
    this.disposed = true;
    this.iframe = null;
    this.chats.clear();
    window.removeEventListener('message', this.onMessage);
  }

  /** Réponse de l'utilisateur au message affiché (OK = true ; Annuler, Échap ou fermeture = false). */
  answer(value: boolean) {
    const resolve = this.dialogResolve;
    this.dialog = null;
    this.dialogResolve = null;
    resolve?.(value);
    if (!this.disposed) this.onChange();
  }

  private ask(kind: ToolDialog['kind'], payload: unknown): Promise<boolean> {
    if (!this.cfg.capabilities.dialogs) throw new HostError("Cet outil n'a pas déclaré de messages.");
    if (this.dialog) throw new HostError('Un message de cet outil est déjà affiché.');
    if (this.dialogsShown >= MAX_DIALOGS) throw new HostError("Trop de messages pour cette ouverture de l'outil.");
    const p = (payload ?? {}) as { message?: unknown; ok?: unknown; cancel?: unknown };
    const message = String(p.message ?? '').slice(0, MAX_MESSAGE).trim();
    if (!message) throw new HostError('Message vide.');
    const label = (v: unknown, fallback: string) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 40) : fallback);
    this.dialogsShown++;
    this.dialog = { kind, message, ok: label(p.ok, 'OK'), cancel: label(p.cancel, 'Annuler') };
    if (!this.disposed) this.onChange();
    return new Promise((resolve) => {
      this.dialogResolve = resolve;
    });
  }

  private key(slot: string) {
    return `${this.cfg.userId}|${this.cfg.scope}|${slot}`;
  }

  private slot(id: unknown, access?: Slot['access']): Slot {
    const s = this.cfg.capabilities.slots.find((x) => x.id === id);
    if (!s) throw new HostError(`Emplacement « ${String(id)} » non déclaré par cet outil.`);
    if (access && s.access !== access) throw new HostError(`Opération non permise sur l'emplacement « ${s.label} ».`);
    return s;
  }

  private mode(s: Slot): PermMode {
    return s.access === 'write' ? 'readwrite' : 'read';
  }

  private set(slot: string, state: SlotState) {
    this.states.set(slot, state);
    if (!this.disposed) this.onChange();
  }

  private event(e: { op: 'bind' | 'forget' | 'read' | 'write'; slot: string; folderName?: string; count?: number; bytes?: number }) {
    if (!this.cfg.toolId) return;
    void api(`/api/tools/${this.cfg.toolId}/context/events`, { body: { version: this.cfg.version, events: [e] } }).catch(() => undefined);
  }

  /** Dossiers mémorisés sur ce poste : repris s'ils correspondent aux capacités de cette version. */
  private async restore() {
    if (!foldersSupported()) return;
    for (const s of this.cfg.capabilities.slots) {
      const stored = await idbGet(this.key(s.id));
      if (!stored) continue;
      if (stored.capHash !== this.cfg.capHash || stored.access !== s.access) {
        await idbDel(this.key(s.id));
        continue;
      }
      this.handles.set(s.id, stored.handle);
      const perm = await stored.handle.queryPermission({ mode: this.mode(s) }).catch(() => 'prompt' as PermissionState);
      this.set(s.id, { status: perm === 'granted' ? 'granted' : 'prompt', folderName: stored.handle.name });
    }
  }

  /** Choix du dossier (bouton de l'hôte, ou clic dans l'outil transmis par le SDK). */
  async choose(slotId: string): Promise<DirHandle> {
    const s = this.slot(slotId);
    const pick = picker();
    if (!pick) throw new HostError("Ce navigateur ne donne pas accès aux dossiers : utilisez Chrome ou Edge.");
    let handle: DirHandle;
    try {
      handle = await pick({ id: pickerId(this.cfg.scope, s.id), mode: this.mode(s), startIn: 'documents' });
    } catch (e) {
      const name = (e as DOMException).name;
      if (name === 'AbortError') throw new HostError('Aucun dossier choisi.');
      if (name === 'SecurityError' || name === 'NotAllowedError')
        throw new HostError(`Choisissez le dossier « ${s.label} » avec le bouton au-dessus de l'outil, puis recommencez.`);
      throw new HostError(`Dossier inaccessible : ${(e as Error).message}`);
    }
    this.handles.set(s.id, handle);
    await idbPut(this.key(s.id), { handle, capHash: this.cfg.capHash, access: s.access });
    this.set(s.id, { status: 'granted', folderName: handle.name });
    this.event({ op: 'bind', slot: s.id, folderName: handle.name });
    return handle;
  }

  /** Renouvellement de l'autorisation (le navigateur la redemande à chaque session). */
  async authorize(slotId: string): Promise<void> {
    const s = this.slot(slotId);
    const handle = this.handles.get(s.id);
    if (!handle) return void (await this.choose(slotId));
    const perm = await handle.requestPermission({ mode: this.mode(s) }).catch(() => 'denied' as PermissionState);
    this.set(s.id, { status: perm === 'granted' ? 'granted' : 'prompt', folderName: handle.name });
    if (perm !== 'granted') throw new HostError(`Accès au dossier « ${handle.name} » non autorisé.`);
  }

  async forget(slotId: string): Promise<void> {
    const s = this.slot(slotId);
    this.handles.delete(s.id);
    await idbDel(this.key(s.id));
    this.set(s.id, { status: foldersSupported() ? 'none' : 'unsupported' });
    this.event({ op: 'forget', slot: s.id });
  }

  /** « Effacer mes réglages » : réglages et dossiers mémorisés par la Forge pour cet outil. */
  async resetSettings(): Promise<void> {
    this.memory = null;
    if (this.cfg.toolId) await api(`/api/tools/${this.cfg.toolId}/context`, { method: 'DELETE' });
  }

  private async ready(s: Slot): Promise<DirHandle> {
    const handle = this.handles.get(s.id) ?? (await this.choose(s.id));
    let perm = await handle.queryPermission({ mode: this.mode(s) });
    // Le clic dans l'outil vaut geste de l'utilisateur pour l'interface : la demande d'autorisation est tentée directement.
    if (perm !== 'granted') perm = await handle.requestPermission({ mode: this.mode(s) }).catch(() => 'prompt' as PermissionState);
    this.set(s.id, { status: perm === 'granted' ? 'granted' : 'prompt', folderName: handle.name });
    if (perm !== 'granted') throw new HostError(`Autorisez l'accès au dossier « ${handle.name} » (bouton au-dessus de l'outil), puis recommencez.`);
    return handle;
  }

  private async files(payload: unknown): Promise<File[]> {
    const s = this.slot((payload as { slot?: unknown })?.slot, 'read');
    const dir = await this.ready(s);
    const out: File[] = [];
    for await (const [name, h] of dir.entries()) {
      if (h.kind !== 'file' || name.startsWith('.') || name.startsWith('~$') || !matches(name, s.accept ?? [])) continue;
      if (out.length >= MAX_READ_FILES) throw new HostError(`Trop de fichiers dans le dossier (${MAX_READ_FILES} au maximum).`);
      out.push(await (h as unknown as FileHandle).getFile());
    }
    out.sort((a, b) => a.name.localeCompare(b.name, 'fr'));
    this.event({ op: 'read', slot: s.id, count: out.length, bytes: out.reduce((n, f) => n + f.size, 0) });
    return out;
  }

  private async save(payload: unknown): Promise<{ name: string; where: 'folder' }> {
    const p = (payload ?? {}) as { slot?: unknown; name?: unknown; data?: unknown };
    const s = this.slot(p.slot, 'write');
    if (!(p.data instanceof Blob)) throw new HostError('Contenu à enregistrer invalide.');
    if (p.data.size > MAX_WRITE_BYTES) throw new HostError('Fichier trop volumineux (100 Mo au maximum).');
    if (this.writes >= MAX_WRITES) throw new HostError("Trop d'enregistrements pour cette ouverture de l'outil.");
    const { base, ext } = safeFileName(String(p.name ?? ''), s.accept ?? []);
    const dir = await this.ready(s);
    // Jamais d'écrasement : « nom (2).ext », « nom (3).ext »… si le fichier existe déjà.
    let name = `${base}${ext}`;
    for (let i = 2; ; i++) {
      try {
        await dir.getFileHandle(name);
      } catch (e) {
        if ((e as DOMException).name === 'NotFoundError') break;
        throw new HostError(`Dossier inaccessible : ${(e as Error).message}`);
      }
      if (i > 999) throw new HostError('Trop de fichiers portant ce nom dans le dossier.');
      name = `${base} (${i})${ext}`;
    }
    const fh = await dir.getFileHandle(name, { create: true });
    const w = await fh.createWritable();
    await w.write(p.data);
    await w.close();
    this.writes++;
    this.event({ op: 'write', slot: s.id, count: 1, bytes: p.data.size });
    return { name, where: 'folder' };
  }

  private async settingsGet(): Promise<unknown> {
    if (!this.cfg.capabilities.settings) throw new HostError("Cet outil n'a pas déclaré de réglages.");
    if (!this.cfg.toolId) return this.memory;
    const q = this.cfg.version ? `?version=${this.cfg.version}` : '';
    return (await api<ToolContext>(`/api/tools/${this.cfg.toolId}/context${q}`)).settings;
  }

  private async settingsSet(value: unknown): Promise<null> {
    if (!this.cfg.capabilities.settings) throw new HostError("Cet outil n'a pas déclaré de réglages.");
    if (!this.cfg.toolId) {
      this.memory = value ?? null;
      return null;
    }
    await api(`/api/tools/${this.cfg.toolId}/context/settings`, { method: 'PUT', body: { value: value ?? null, version: this.cfg.version } });
    return null;
  }

  /** Appel d'un connecteur : relayé à la passerelle, qui relit les opérations déclarées côté serveur. */
  private async call(payload: unknown): Promise<unknown> {
    const p = (payload ?? {}) as { operation?: unknown; input?: unknown };
    const operation = String(p.operation ?? '');
    if (!this.declaredOperations.includes(operation)) throw new HostError(`Opération « ${operation} » non déclarée par cet outil.`);
    const url = this.cfg.toolId
      ? `/api/tools/${this.cfg.toolId}/connectors/call`
      : this.cfg.sessionId
        ? `/api/sessions/${this.cfg.sessionId}/connectors/call`
        : null;
    if (!url) throw new HostError('Service indisponible dans ce contexte.');
    try {
      const r = await api<{ value: unknown; file?: { name: string; type: string; size: number; data: string } }>(url, {
        body: { operation, input: p.input ?? {}, ...(this.cfg.toolId ? { version: this.cfg.version } : {}) },
      });
      // Opération qui renvoie un fichier (ADR-005) : contrôlé par la Forge, remis à l'outil comme un fichier lu dans un dossier.
      if (r.file) {
        const bin = atob(r.file.data);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return new File([bytes], r.file.name, { type: r.file.type });
      }
      return r.value;
    } catch (e) {
      // Connexion au service absente ou expirée : la panneau « Accès et données » de l’outil propose « Se connecter ».
      if (e instanceof ApiError && e.code === 'consent_required') {
        this.connectionNeeded.add(operation.split('.')[0]);
        void this.refreshConnections().catch(() => undefined);
        throw new HostError(e.message);
      }
      throw e;
    }
  }

  private async handle(type: string, payload: unknown): Promise<unknown> {
    switch (type) {
      case 'call':
        return this.call(payload);
      case 'hello':
        return {
          folders: foldersSupported() ? 'native' : 'browser',
          settings: this.cfg.toolId ? 'server' : 'memory',
          ...(this.cfg.capabilities.dialogs ? { dialogs: 'host' } : {}),
          ...(this.stores ? { stores: this.stores.persistent ? 'server' : 'memory' } : {}),
        };
      case 'data.list':
      case 'data.get':
      case 'data.put':
      case 'data.putMany':
      case 'data.replaceAll':
      case 'data.remove':
        return this.dataOp(type, payload);
      case 'store.list':
      case 'store.read':
      case 'store.write':
      case 'store.remove':
        return this.fileOp(type, payload);
      case 'agent.run':
        return this.agentRun(payload);
      case 'agent.chat.open':
        return this.chatOpen(payload);
      case 'agent.chat.rect':
        return this.chatMove(payload);
      case 'agent.chat.close':
        return this.chatClose(payload);
      case 'workflow.run':
        return this.workflowRun(payload);
      case 'workflow.status':
        return this.workflowStatus(payload);
      case 'solution.settings':
        return this.solutionSettings();
      case 'notify':
        return this.ask('notify', payload).then(() => null);
      case 'confirm':
        return this.ask('confirm', payload);
      case 'files':
        return this.files(payload);
      case 'save':
        return this.save(payload);
      case 'settings.get':
        return this.settingsGet();
      case 'settings.set':
        return this.settingsSet(payload);
      default:
        throw new HostError('Demande inconnue.');
    }
  }

  private onMessage = async (e: MessageEvent) => {
    const frame = this.iframe?.contentWindow;
    // Seule l'iframe de cet outil (origine opaque : sandbox sans allow-same-origin) est écoutée.
    if (!frame || e.source !== frame || e.origin !== 'null') return;
    const m = e.data as { forge?: unknown; id?: unknown; type?: unknown; payload?: unknown } | null;
    if (!m || m.forge !== 1 || typeof m.id !== 'number' || typeof m.type !== 'string') return;
    let reply: Record<string, unknown>;
    const start = performance.now();
    try {
      reply = { ok: true, value: await this.handle(m.type, m.payload) };
    } catch (err) {
      reply = { ok: false, error: err instanceof HostError || err instanceof Error ? err.message : 'Opération impossible.' };
    }
    try {
      this.log?.({ type: m.type, target: logTarget(m.type, m.payload), ok: reply.ok === true, ms: Math.round(performance.now() - start), error: reply.ok ? undefined : String(reply.error) });
    } catch {
      /* le journal ne doit jamais gêner l'outil */
    }
    // Origine opaque : seule la cible « * » est possible ; la fenêtre visée est celle de l'iframe vérifiée ci-dessus.
    frame.postMessage({ forge: 1, re: m.id, ...reply }, '*');
  };
}
