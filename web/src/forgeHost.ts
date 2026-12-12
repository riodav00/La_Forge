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
 * - signale chaque opération au serveur (nombre et volume, jamais le contenu).
 * Navigateur sans accès aux dossiers (Firefox, Safari) : le SDK se replie sur le choix de fichiers et le téléchargement.
 */
import { api } from './api.ts';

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
const MAX_WRITE_BYTES = 100 * 1024 * 1024;
const MAX_WRITES = 500;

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

export class ForgeHost {
  readonly states = new Map<string, SlotState>();
  /** Services interrogés par l'outil, tels que décrits par le serveur (libellé, disponibilité). */
  operations: OperationInfo[] = [];
  private handles = new Map<string, DirHandle>();
  private iframe: HTMLIFrameElement | null = null;
  private memory: unknown = null;
  private writes = 0;
  private disposed = false;

  constructor(
    readonly cfg: HostConfig,
    private readonly onChange: () => void,
  ) {
    this.memory = cfg.settings ?? null;
    for (const s of cfg.capabilities.slots) this.states.set(s.id, { status: foldersSupported() ? 'none' : 'unsupported' });
    void this.restore();
    void this.describeOperations();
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
    } catch {
      // description indisponible : les appels restent contrôlés par le serveur
    }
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
    window.removeEventListener('message', this.onMessage);
    window.addEventListener('message', this.onMessage);
  }

  dispose() {
    this.disposed = true;
    this.iframe = null;
    window.removeEventListener('message', this.onMessage);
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
    const r = await api<{ value: unknown }>(url, { body: { operation, input: p.input ?? {}, ...(this.cfg.toolId ? { version: this.cfg.version } : {}) } });
    return r.value;
  }

  private async handle(type: string, payload: unknown): Promise<unknown> {
    switch (type) {
      case 'call':
        return this.call(payload);
      case 'hello':
        return { folders: foldersSupported() ? 'native' : 'browser', settings: this.cfg.toolId ? 'server' : 'memory' };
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
    try {
      reply = { ok: true, value: await this.handle(m.type, m.payload) };
    } catch (err) {
      reply = { ok: false, error: err instanceof HostError || err instanceof Error ? err.message : 'Opération impossible.' };
    }
    // Origine opaque : seule la cible « * » est possible ; la fenêtre visée est celle de l'iframe vérifiée ci-dessus.
    frame.postMessage({ forge: 1, re: m.id, ...reply }, '*');
  };
}
