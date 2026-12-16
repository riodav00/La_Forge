/**
 * Espaces de stockage d'un outil, côté interface : accès au serveur (outil publié) ou en mémoire (essai pendant la
 * création : rien n'est conservé). Utilisé par l'hôte des capacités (forge.data, forge.store) et par le panneau
 * « Accès et données » (dépôt de fichiers, saisie des données, export, effacement).
 */
import { api } from './api.ts';

export interface StoreDecl {
  id: string;
  type: 'data' | 'files';
  scope: 'user' | 'shared';
  edit?: 'owner' | 'users';
  label: string;
  description?: string;
  accept?: string[];
  required?: boolean;
  personal?: boolean;
}

export interface StoreInfo extends StoreDecl {
  canWrite: boolean;
  quotaBytes: number;
  usage: { records: number; files: number; bytes: number };
  pending: boolean;
}

export interface StoredRecord {
  id: string;
  version: number;
  updatedAt: string;
  updatedBy: string | null;
  data: unknown;
}

export interface StoredFile {
  id: string;
  name: string;
  mime: string | null;
  size: number;
  updatedAt: string;
  createdBy: string | null;
}

export type Where = Record<string, string | number | boolean | null>;

export interface StoreBackend {
  /** Conservé par la Forge (outil publié) ; sinon essai, en mémoire. */
  readonly persistent: boolean;
  info(): Promise<{ enabled: boolean; stores: StoreInfo[] }>;
  list(store: string, opts?: { where?: Where | null; limit?: number; offset?: number }): Promise<{ items: StoredRecord[]; total: number }>;
  get(store: string, id: string): Promise<StoredRecord | null>;
  put(store: string, id: string | undefined, data: unknown, expectedVersion?: number): Promise<{ id: string; version: number }>;
  remove(store: string, id: string): Promise<boolean>;
  /** Enregistrement groupé (replace : l'espace est d'abord vidé de ses données) ; tout ou rien. */
  putMany(store: string, records: BatchRecord[], replace: boolean): Promise<BatchResult>;
  files(store: string): Promise<StoredFile[]>;
  read(store: string, fileId: string): Promise<Blob>;
  write(store: string, name: string, blob: Blob): Promise<StoredFile>;
  removeFile(store: string, fileId: string): Promise<boolean>;
  clear(store: string): Promise<void>;
  /** Adresse de l'export JSON (téléchargement), ou null en essai. */
  exportUrl(store: string): string | null;
}

export interface BatchRecord {
  id?: string;
  expectedVersion?: number;
  data: unknown;
}
export interface BatchResult {
  count: number;
  items: { id: string; version: number }[];
}

export class ServerStores implements StoreBackend {
  readonly persistent = true;
  constructor(
    private readonly toolId: string,
    private readonly version?: number,
  ) {}

  private url(path: string, query: Record<string, string | number | undefined> = {}) {
    const q = new URLSearchParams();
    if (this.version) q.set('version', String(this.version));
    for (const [k, v] of Object.entries(query)) if (v !== undefined) q.set(k, String(v));
    const s = q.toString();
    return `/api/tools/${encodeURIComponent(this.toolId)}/stores${path}${s ? `?${s}` : ''}`;
  }

  info() {
    return api<{ enabled: boolean; stores: StoreInfo[] }>(this.url(''));
  }
  list(store: string, opts: { where?: Where | null; limit?: number; offset?: number } = {}) {
    return api<{ items: StoredRecord[]; total: number }>(
      this.url(`/${store}/records`, { where: opts.where ? JSON.stringify(opts.where) : undefined, limit: opts.limit, offset: opts.offset }),
    );
  }
  async get(store: string, id: string) {
    return (await api<{ record: StoredRecord | null }>(this.url(`/${store}/records/${encodeURIComponent(id)}`))).record;
  }
  put(store: string, id: string | undefined, data: unknown, expectedVersion?: number) {
    return id
      ? api<{ id: string; version: number }>(this.url(`/${store}/records/${encodeURIComponent(id)}`), { method: 'PUT', body: { data, expectedVersion } })
      : api<{ id: string; version: number }>(this.url(`/${store}/records`), { body: { data } });
  }
  async remove(store: string, id: string) {
    return (await api<{ removed: boolean }>(this.url(`/${store}/records/${encodeURIComponent(id)}`), { method: 'DELETE' })).removed;
  }
  putMany(store: string, records: BatchRecord[], replace: boolean) {
    return api<BatchResult>(this.url(`/${store}/records/batch`), { body: { records, replace } });
  }
  async files(store: string) {
    return (await api<{ files: StoredFile[] }>(this.url(`/${store}/files`))).files;
  }
  async read(store: string, fileId: string) {
    const res = await fetch(this.url(`/${store}/files/${encodeURIComponent(fileId)}`), { credentials: 'same-origin' });
    if (!res.ok) {
      const text = await res.text();
      let message = `Erreur ${res.status}`;
      try {
        message = (JSON.parse(text) as { error?: string }).error ?? message;
      } catch {
        /* réponse non JSON */
      }
      throw new Error(message);
    }
    return res.blob();
  }
  async write(store: string, name: string, blob: Blob) {
    const form = new FormData();
    form.append('name', name);
    form.append('file', blob, name);
    return (await api<{ file: StoredFile }>(this.url(`/${store}/files`), { form })).file;
  }
  async removeFile(store: string, fileId: string) {
    return (await api<{ removed: boolean }>(this.url(`/${store}/files/${encodeURIComponent(fileId)}`), { method: 'DELETE' })).removed;
  }
  async clear(store: string) {
    await api(this.url(`/${store}`), { method: 'DELETE' });
  }
  exportUrl(store: string) {
    return this.url(`/${store}/export`);
  }
}

/** Essai : espaces en mémoire, perdus à la fermeture. Les droits sont ceux du concepteur (il essaie son outil). */
export class MemoryStores implements StoreBackend {
  readonly persistent = false;
  private records = new Map<string, Map<string, StoredRecord>>();
  private blobs = new Map<string, Map<string, { file: StoredFile; blob: Blob }>>();
  private seq = 0;
  constructor(private readonly decls: StoreDecl[]) {}

  private recs(store: string) {
    if (!this.records.has(store)) this.records.set(store, new Map());
    return this.records.get(store)!;
  }
  private fls(store: string) {
    if (!this.blobs.has(store)) this.blobs.set(store, new Map());
    return this.blobs.get(store)!;
  }

  async info() {
    return {
      enabled: true,
      stores: this.decls.map((d) => {
        const files = [...this.fls(d.id).values()];
        const records = [...this.recs(d.id).values()];
        const bytes = files.reduce((n, f) => n + f.file.size, 0) + records.reduce((n, r) => n + JSON.stringify(r.data).length, 0);
        return { ...d, canWrite: true, quotaBytes: 0, usage: { records: records.length, files: files.length, bytes }, pending: Boolean(d.required) && records.length + files.length === 0 };
      }),
    };
  }
  async list(store: string, opts: { where?: Where | null; limit?: number; offset?: number } = {}) {
    let items = [...this.recs(store).values()];
    const where = Object.entries(opts.where ?? {});
    if (where.length) items = items.filter((r) => r.data && typeof r.data === 'object' && where.every(([k, v]) => (r.data as Record<string, unknown>)[k] === v));
    const offset = opts.offset ?? 0;
    return { items: items.slice(offset, offset + (opts.limit ?? 1000)), total: items.length };
  }
  async get(store: string, id: string) {
    return this.recs(store).get(id) ?? null;
  }
  async put(store: string, id: string | undefined, data: unknown, expectedVersion?: number) {
    const key = id ?? `essai-${++this.seq}`;
    const cur = this.recs(store).get(key);
    if (expectedVersion !== undefined && (cur?.version ?? 0) !== expectedVersion) throw new Error('Cet élément a été modifié entre-temps : rechargez-le avant de l’enregistrer.');
    const version = (cur?.version ?? 0) + 1;
    this.recs(store).set(key, { id: key, version, updatedAt: new Date().toISOString(), updatedBy: null, data: JSON.parse(JSON.stringify(data)) });
    return { id: key, version };
  }
  async remove(store: string, id: string) {
    return this.recs(store).delete(id);
  }
  async putMany(store: string, records: BatchRecord[], replace: boolean) {
    // Tout ou rien, comme sur le serveur : les versions attendues sont vérifiées avant toute écriture.
    const base = replace ? new Map<string, StoredRecord>() : new Map(this.recs(store));
    records.forEach((r, i) => {
      if (r.expectedVersion !== undefined && r.id && (base.get(r.id)?.version ?? 0) !== r.expectedVersion)
        throw new Error(`Élément n° ${i + 1} (« ${r.id} ») : modifié entre-temps. Rien n'a été enregistré.`);
    });
    const saved = this.records;
    this.records = new Map(saved).set(store, base);
    try {
      const items = [];
      for (const r of records) items.push(await this.put(store, r.id, r.data));
      return { count: items.length, items };
    } catch (e) {
      this.records = saved;
      throw e;
    }
  }
  async files(store: string) {
    return [...this.fls(store).values()].map((f) => f.file).sort((a, b) => a.name.localeCompare(b.name, 'fr'));
  }
  async read(store: string, fileId: string) {
    const f = this.fls(store).get(fileId);
    if (!f) throw new Error('Fichier introuvable dans cet espace.');
    return f.blob;
  }
  async write(store: string, name: string, blob: Blob) {
    for (const [id, f] of this.fls(store)) if (f.file.name === name) this.fls(store).delete(id);
    const file: StoredFile = { id: `essai-${++this.seq}`, name, mime: blob.type || null, size: blob.size, updatedAt: new Date().toISOString(), createdBy: null };
    this.fls(store).set(file.id, { file, blob });
    return file;
  }
  async removeFile(store: string, fileId: string) {
    return this.fls(store).delete(fileId);
  }
  async clear(store: string) {
    this.recs(store).clear();
    this.fls(store).clear();
  }
  exportUrl() {
    return null;
  }
}

/** Champs ajoutés par la Forge aux enregistrements lus par l'outil (jamais enregistrés). */
const META = ['_version', '_updatedAt', '_updatedBy'];

/** Enregistrement tel que l'outil le reçoit : ses champs, son « id » et ceux de la Forge (_version…). */
export function recordForTool(r: StoredRecord): Record<string, unknown> {
  const data = r.data && typeof r.data === 'object' && !Array.isArray(r.data) ? (r.data as Record<string, unknown>) : { valeur: r.data };
  return { ...data, id: r.id, _version: r.version, _updatedAt: r.updatedAt, _updatedBy: r.updatedBy };
}

/** Enregistrement envoyé par l'outil : identifiant, version attendue et données (sans les champs de la Forge). */
export function recordFromTool(raw: unknown): { id?: string; expectedVersion?: number; data: Record<string, unknown> } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Enregistrement invalide : un objet est attendu.');
  const data = { ...(raw as Record<string, unknown>) };
  const expectedVersion = typeof data._version === 'number' ? data._version : undefined;
  for (const k of META) delete data[k];
  const id = typeof data.id === 'string' && data.id ? data.id : undefined;
  return { id, expectedVersion, data };
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} o`;
  if (n < 1024 * 1024) return `${(n / 1024).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} Ko`;
  return `${(n / 1024 / 1024).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} Mo`;
}
