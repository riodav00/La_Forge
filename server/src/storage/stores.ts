/**
 * Espaces de stockage des outils : ce qu'un outil conserve dans la Forge, d'une utilisation à l'autre.
 *
 * - Un outil DÉCLARE ses espaces dans son manifeste (core/capabilities.ts, « stores ») : type (données ou fichiers),
 *   portée (propre à chaque utilisateur, ou commun à tous ceux qui utilisent l'outil) et, pour un espace commun,
 *   qui peut le modifier (le concepteur seul, ou tous les utilisateurs).
 * - Les droits sont TOUJOURS relus ici, d'après la version servie de l'outil : jamais d'après ce que dit le navigateur.
 * - Données : un enregistrement JSON par ligne (table tool_records), chiffré (AES-256-GCM, clé de la Forge), avec un
 *   numéro de version pour refuser une modification concurrente au lieu d'écraser celle d'un autre.
 * - Fichiers : contenu chiffré sur disque (data/tool-storage/<outil>/<identifiant aléatoire>), avec une clé propre à
 *   chaque fichier, elle-même chiffrée par la clé de la Forge ; métadonnées en base (table tool_files). Le nom donné
 *   par l'utilisateur n'est jamais utilisé sur disque.
 * - Quotas (console d'administration) : taille d'un fichier et d'un enregistrement, nombre d'enregistrements, volume
 *   d'un espace commun et d'un espace personnel.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { audit } from '../core/audit.ts';
import type { User } from '../core/auth.ts';
import { platformCapabilities, WRITE_EXTENSIONS, type Store } from '../core/capabilities.ts';
import { dataDir } from '../core/config.ts';
import { seal, unseal } from '../core/crypto.ts';
import { all, one, run, tx } from '../core/db.ts';
import { canEdit, type ToolRow } from '../catalog/access.ts';

export class StoreError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly code?: string,
  ) {
    super(message);
  }
}

const RECORD_PURPOSE = 'tool-records';
const FILE_KEY_PURPOSE = 'tool-file-key';
export const RECORD_ID = /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,99}$/;
const MB = 1024 * 1024;

/** Accès d'un utilisateur à un espace d'un outil : portée effective et droit d'écriture. */
export interface StoreAccess {
  tool: ToolRow;
  store: Store;
  /** 0 : espace commun ; sinon, l'utilisateur dont c'est l'espace. */
  scopeUser: number;
  canWrite: boolean;
  /** Volume maximal de l'espace (octets). */
  quotaBytes: number;
}

export function storeAccess(tool: ToolRow, stores: readonly Store[] | undefined, storeId: string, user: User): StoreAccess {
  const store = (stores ?? []).find((s) => s.id === storeId);
  if (!store) throw new StoreError(`Espace « ${storeId} » non déclaré par cette version de l'outil.`, 403, 'undeclared');
  const p = platformCapabilities();
  if (!p.storage) throw new StoreError("Les espaces de stockage des outils sont désactivés par l'administration.", 403, 'disabled');
  const shared = store.scope === 'shared';
  return {
    tool,
    store,
    scopeUser: shared ? 0 : user.id,
    canWrite: !shared || store.edit === 'users' || canEdit(tool, user),
    quotaBytes: (shared ? p.storageSharedMaxMb : p.storageUserMaxMb) * MB,
  };
}

export function requireType(a: StoreAccess, type: Store['type']) {
  if (a.store.type !== type)
    throw new StoreError(`L'espace « ${a.store.label} » contient des ${a.store.type === 'data' ? 'données' : 'fichiers'}, pas des ${type === 'data' ? 'données' : 'fichiers'}.`, 400, 'type');
}

export function requireWrite(a: StoreAccess) {
  if (!a.canWrite)
    throw new StoreError(`L'espace « ${a.store.label} » est commun à tous les utilisateurs de l'outil : seul son concepteur peut le modifier.`, 403, 'read_only');
}

/** Volume occupé par un espace (données et fichiers), en octets. */
export function usedBytes(toolId: string, storeId: string, scopeUser: number): number {
  const r = one<{ n: number | null }>('SELECT SUM(size) AS n FROM tool_records WHERE tool_id = ? AND store_id = ? AND scope_user = ?', [toolId, storeId, scopeUser])?.n ?? 0;
  const f = one<{ n: number | null }>('SELECT SUM(size) AS n FROM tool_files WHERE tool_id = ? AND store_id = ? AND scope_user = ?', [toolId, storeId, scopeUser])?.n ?? 0;
  return r + f;
}

export interface StoreUsage {
  records: number;
  files: number;
  bytes: number;
}

export function storeUsage(toolId: string, storeId: string, scopeUser: number): StoreUsage {
  const r = one<{ n: number; b: number | null }>('SELECT COUNT(*) AS n, SUM(size) AS b FROM tool_records WHERE tool_id = ? AND store_id = ? AND scope_user = ?', [toolId, storeId, scopeUser]);
  const f = one<{ n: number; b: number | null }>('SELECT COUNT(*) AS n, SUM(size) AS b FROM tool_files WHERE tool_id = ? AND store_id = ? AND scope_user = ?', [toolId, storeId, scopeUser]);
  return { records: r?.n ?? 0, files: f?.n ?? 0, bytes: (r?.b ?? 0) + (f?.b ?? 0) };
}

const mo = (bytes: number) => `${(bytes / MB).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} Mo`;

function checkQuota(a: StoreAccess, added: number, replaced = 0) {
  const after = usedBytes(a.tool.id, a.store.id, a.scopeUser) - replaced + added;
  if (after > a.quotaBytes)
    throw new StoreError(`Espace « ${a.store.label} » plein : ${mo(a.quotaBytes)} au maximum. Supprimez des éléments, ou demandez à l'administration d'augmenter ce volume.`, 413, 'quota');
}

/** Écriture dans un espace commun : tracée (qui, quoi), jamais le contenu. Les espaces personnels ne sont pas tracés. */
function traceShared(a: StoreAccess, user: User, op: string, target: string) {
  if (a.scopeUser === 0) audit(user.id, `tool.store.${op}`, 'tool', a.tool.id, { store: a.store.id, target });
}

// ------------------------------------------------------------------ Données (enregistrements JSON)

export interface StoredRecord {
  id: string;
  version: number;
  updatedAt: string;
  updatedBy: string | null;
  data: unknown;
}

interface RecordRow {
  record_id: string;
  data: string;
  version: number;
  updated_at: string;
  updated_by_name: string | null;
}

function decode(row: RecordRow): StoredRecord {
  const plain = unseal(RECORD_PURPOSE, row.data);
  if (plain === null) throw new StoreError("Données illisibles (clé de la Forge modifiée ?) : contactez l'administration.", 500, 'unreadable');
  return { id: row.record_id, version: row.version, updatedAt: row.updated_at, updatedBy: row.updated_by_name, data: JSON.parse(plain) };
}

const RECORD_SELECT = `SELECT r.record_id, r.data, r.version, r.updated_at, u.display_name AS updated_by_name
  FROM tool_records r LEFT JOIN users u ON u.id = r.updated_by`;

export function getRecord(a: StoreAccess, recordId: string): StoredRecord | null {
  requireType(a, 'data');
  const row = one<RecordRow>(`${RECORD_SELECT} WHERE r.tool_id = ? AND r.store_id = ? AND r.scope_user = ? AND r.record_id = ?`, [a.tool.id, a.store.id, a.scopeUser, recordId]);
  return row ? decode(row) : null;
}

export type Where = Record<string, string | number | boolean | null>;

/**
 * Enregistrements d'un espace, dans l'ordre de création. Filtre : égalité sur des champs de premier niveau.
 * Les données sont chiffrées : le filtre s'applique après déchiffrement (volumes bornés par le quota).
 */
export function listRecords(a: StoreAccess, opts: { where?: Where; limit?: number; offset?: number } = {}): { items: StoredRecord[]; total: number } {
  requireType(a, 'data');
  const rows = all<RecordRow>(`${RECORD_SELECT} WHERE r.tool_id = ? AND r.store_id = ? AND r.scope_user = ? ORDER BY r.rowid`, [a.tool.id, a.store.id, a.scopeUser]);
  let items = rows.map(decode);
  const where = Object.entries(opts.where ?? {});
  if (where.length)
    items = items.filter((r) => {
      const d = r.data as Record<string, unknown> | null;
      return d !== null && typeof d === 'object' && where.every(([k, v]) => d[k] === v);
    });
  const total = items.length;
  const offset = Math.max(0, opts.offset ?? 0);
  const limit = Math.max(1, opts.limit ?? 1000); // la route plafonne à 1000 ; l'export prend tout
  return { items: items.slice(offset, offset + limit), total };
}

/**
 * Crée ou remplace un enregistrement. expectedVersion : version lue par l'outil ; si l'enregistrement a été modifié
 * entre-temps (par un autre utilisateur d'un espace commun), la modification est refusée au lieu d'écraser l'autre.
 */
export function putRecord(a: StoreAccess, user: User, recordId: string | undefined, data: unknown, expectedVersion?: number): { id: string; version: number } {
  requireType(a, 'data');
  requireWrite(a);
  return tx(() => writeRecord(a, user, recordId, data, expectedVersion, true));
}

/** Nombre maximal d'enregistrements par demande groupée (putMany, replaceAll). */
export const MAX_BATCH = 1000;

/**
 * Enregistrement groupé (SDK 5 : putMany, replaceAll) : une seule transaction, tout ou rien. replace : l'espace est
 * d'abord vidé de ses données (pas de ses fichiers). Mêmes contrôles que put (droits, identifiants, taille, nombre,
 * volume, version attendue) ; un espace commun est tracé une fois pour le lot, pas élément par élément.
 */
export function putRecords(
  a: StoreAccess,
  user: User,
  records: { id?: string; data?: unknown; expectedVersion?: number }[],
  replace: boolean,
): { count: number; items: { id: string; version: number }[] } {
  requireType(a, 'data');
  requireWrite(a);
  if (records.length > MAX_BATCH) throw new StoreError(`Trop d'enregistrements en une fois (${MAX_BATCH} au maximum) : découpez la liste.`, 413, 'too_large');
  return tx(() => {
    let removed = 0;
    if (replace)
      removed = Number(run('DELETE FROM tool_records WHERE tool_id = ? AND store_id = ? AND scope_user = ?', [a.tool.id, a.store.id, a.scopeUser]).changes);
    const items = records.map((r, i) => {
      try {
        return writeRecord(a, user, r.id, r.data, r.expectedVersion, false);
      } catch (e) {
        if (e instanceof StoreError) throw new StoreError(`Élément n° ${i + 1}${r.id ? ` (« ${r.id} »)` : ''} : ${e.message} Rien n'a été enregistré.`, e.status, e.code);
        throw e;
      }
    });
    if (a.scopeUser === 0) audit(user.id, `tool.store.${replace ? 'replace' : 'batch'}`, 'tool', a.tool.id, { store: a.store.id, count: items.length, removed });
    return { count: items.length, items };
  });
}

/** Écriture d'un enregistrement, dans une transaction ouverte par l'appelant. */
function writeRecord(a: StoreAccess, user: User, recordId: string | undefined, data: unknown, expectedVersion: number | undefined, trace: boolean): { id: string; version: number } {
  const id = recordId ?? randomBytes(9).toString('base64url');
  if (!RECORD_ID.test(id)) throw new StoreError('Identifiant d\'enregistrement invalide (lettres, chiffres, « _ . : @ - », 100 caractères au plus).');
  if (data === undefined) throw new StoreError('Enregistrement vide.');
  const text = JSON.stringify(data);
  const p = platformCapabilities();
  if (Buffer.byteLength(text) > p.storageRecordMaxKb * 1024) throw new StoreError(`Enregistrement trop volumineux (${p.storageRecordMaxKb} Ko au maximum).`, 413, 'too_large');
  {
    const cur = one<{ version: number; size: number }>('SELECT version, size FROM tool_records WHERE tool_id = ? AND store_id = ? AND scope_user = ? AND record_id = ?', [
      a.tool.id,
      a.store.id,
      a.scopeUser,
      id,
    ]);
    if (expectedVersion !== undefined && (cur?.version ?? 0) !== expectedVersion)
      throw new StoreError(
        cur ? "Cet élément a été modifié entre-temps (par vous ailleurs ou par un autre utilisateur) : rechargez-le avant de l'enregistrer." : 'Cet élément a été supprimé entre-temps.',
        409,
        'conflict',
      );
    if (!cur) {
      const n = one<{ n: number }>('SELECT COUNT(*) AS n FROM tool_records WHERE tool_id = ? AND store_id = ? AND scope_user = ?', [a.tool.id, a.store.id, a.scopeUser])?.n ?? 0;
      if (n >= p.storageMaxRecords) throw new StoreError(`Espace « ${a.store.label} » plein : ${p.storageMaxRecords} éléments au maximum.`, 413, 'quota');
    }
    const size = Buffer.byteLength(text);
    checkQuota(a, size, cur?.size ?? 0);
    const sealed = seal(RECORD_PURPOSE, text);
    if (cur)
      run(
        "UPDATE tool_records SET data = ?, size = ?, version = version + 1, updated_at = datetime('now'), updated_by = ? WHERE tool_id = ? AND store_id = ? AND scope_user = ? AND record_id = ?",
        [sealed, size, user.id, a.tool.id, a.store.id, a.scopeUser, id],
      );
    else
      run('INSERT INTO tool_records (tool_id, store_id, scope_user, record_id, data, size, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?)', [
        a.tool.id,
        a.store.id,
        a.scopeUser,
        id,
        sealed,
        size,
        user.id,
      ]);
    if (trace) traceShared(a, user, cur ? 'update' : 'create', id);
    return { id, version: (cur?.version ?? 0) + 1 };
  }
}

export function removeRecord(a: StoreAccess, user: User, recordId: string): boolean {
  requireType(a, 'data');
  requireWrite(a);
  const r = run('DELETE FROM tool_records WHERE tool_id = ? AND store_id = ? AND scope_user = ? AND record_id = ?', [a.tool.id, a.store.id, a.scopeUser, recordId]);
  if (Number(r.changes)) traceShared(a, user, 'delete', recordId);
  return Number(r.changes) > 0;
}

// ------------------------------------------------------------------ Fichiers

export interface StoredFile {
  id: string;
  name: string;
  mime: string | null;
  size: number;
  updatedAt: string;
  createdBy: string | null;
}

export function storageDir(toolId?: string): string {
  const base = resolve(dataDir(), 'tool-storage');
  return toolId ? resolve(base, toolId) : base;
}

/** Nom affiché d'un fichier : sans chemin ni caractère réservé, extension acceptée par l'espace et par la Forge. */
export function storeFileName(raw: string, accept: readonly string[] | undefined): string {
  const name = raw
    .split(/[\\/]/)
    .pop()!
    .replace(/[\u0000-\u001f\u007f<>:"|?*]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .slice(0, 150);
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot).toLowerCase() : '';
  if (!name || dot <= 0) throw new StoreError('Nom de fichier invalide : un nom avec son extension est attendu (ex. « guide.pdf »).');
  const allowed = accept?.length ? accept.filter((e) => WRITE_EXTENSIONS.includes(e)) : WRITE_EXTENSIONS;
  if (!allowed.includes(ext)) throw new StoreError(`Type de fichier refusé (${ext || 'sans extension'}) : ${allowed.join(', ')} seulement.`, 415, 'type');
  return name;
}

const FILE_SELECT = `SELECT f.id, f.name, f.mime, f.size, f.updated_at, u.display_name AS created_by_name
  FROM tool_files f LEFT JOIN users u ON u.id = f.created_by`;

export function listFiles(a: StoreAccess): StoredFile[] {
  requireType(a, 'files');
  return all<{ id: string; name: string; mime: string | null; size: number; updated_at: string; created_by_name: string | null }>(
    `${FILE_SELECT} WHERE f.tool_id = ? AND f.store_id = ? AND f.scope_user = ? ORDER BY f.name COLLATE NOCASE`,
    [a.tool.id, a.store.id, a.scopeUser],
  ).map((f) => ({ id: f.id, name: f.name, mime: f.mime, size: f.size, updatedAt: f.updated_at, createdBy: f.created_by_name }));
}

function encrypt(data: Buffer): { blob: Buffer; key: string } {
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(data), c.final()]);
  return { blob: Buffer.concat([iv, c.getAuthTag(), body]), key: seal(FILE_KEY_PURPOSE, key.toString('base64')) };
}

function decrypt(blob: Buffer, wrapped: string): Buffer {
  const k = unseal(FILE_KEY_PURPOSE, wrapped);
  if (k === null) throw new StoreError("Fichier illisible (clé de la Forge modifiée ?) : contactez l'administration.", 500, 'unreadable');
  const d = createDecipheriv('aes-256-gcm', Buffer.from(k, 'base64'), blob.subarray(0, 12));
  d.setAuthTag(blob.subarray(12, 28));
  return Buffer.concat([d.update(blob.subarray(28)), d.final()]);
}

/** Dépose un fichier ; un fichier de même nom dans l'espace est remplacé. */
export function writeFile(a: StoreAccess, user: User, rawName: string, data: Buffer, mime?: string): StoredFile {
  requireType(a, 'files');
  requireWrite(a);
  const name = storeFileName(rawName, a.store.accept);
  const p = platformCapabilities();
  if (data.length > p.storageFileMaxMb * MB) throw new StoreError(`Fichier trop volumineux (${p.storageFileMaxMb} Mo au maximum).`, 413, 'too_large');
  const previous = one<{ id: string; size: number }>('SELECT id, size FROM tool_files WHERE tool_id = ? AND store_id = ? AND scope_user = ? AND name = ?', [
    a.tool.id,
    a.store.id,
    a.scopeUser,
    name,
  ]);
  checkQuota(a, data.length, previous?.size ?? 0);
  const id = randomBytes(16).toString('hex');
  const dir = storageDir(a.tool.id);
  mkdirSync(dir, { recursive: true });
  const { blob, key } = encrypt(data);
  // Écriture atomique : fichier temporaire, renommage, puis la ligne en base.
  const tmp = resolve(dir, `${id}.tmp`);
  writeFileSync(tmp, blob);
  renameSync(tmp, resolve(dir, id));
  const sha = createHash('sha256').update(data).digest('hex');
  const safeMime = mime && /^[\w.+-]+\/[\w.+-]+$/.test(mime) ? mime.slice(0, 100) : null;
  try {
    tx(() => {
      if (previous) run('DELETE FROM tool_files WHERE id = ?', [previous.id]);
      run('INSERT INTO tool_files (id, tool_id, store_id, scope_user, name, mime, size, sha256, file_key, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [
        id,
        a.tool.id,
        a.store.id,
        a.scopeUser,
        name,
        safeMime,
        data.length,
        sha,
        key,
        user.id,
      ]);
    });
  } catch (e) {
    rmSync(resolve(dir, id), { force: true });
    throw e;
  }
  if (previous) rmSync(resolve(dir, previous.id), { force: true });
  traceShared(a, user, previous ? 'replace' : 'upload', name);
  return { id, name, mime: safeMime, size: data.length, updatedAt: new Date().toISOString(), createdBy: user.display_name };
}

/** Fichier d'un espace, par identifiant ou par nom. */
function fileRow(a: StoreAccess, ref: { id?: string; name?: string }) {
  const where = ref.id ? 'id = ?' : 'name = ?';
  return one<{ id: string; name: string; mime: string | null; size: number; sha256: string; file_key: string }>(
    `SELECT id, name, mime, size, sha256, file_key FROM tool_files WHERE tool_id = ? AND store_id = ? AND scope_user = ? AND ${where}`,
    [a.tool.id, a.store.id, a.scopeUser, (ref.id ?? ref.name)!],
  );
}

export function readFile(a: StoreAccess, ref: { id?: string; name?: string }): { name: string; mime: string | null; data: Buffer } {
  requireType(a, 'files');
  const f = fileRow(a, ref);
  if (!f) throw new StoreError('Fichier introuvable dans cet espace.', 404, 'not_found');
  const path = resolve(storageDir(a.tool.id), f.id);
  if (!existsSync(path)) throw new StoreError('Fichier manquant sur le serveur : contactez l\'administration.', 500, 'missing');
  const data = decrypt(readFileSync(path), f.file_key);
  if (createHash('sha256').update(data).digest('hex') !== f.sha256) throw new StoreError('Fichier altéré sur le serveur : contactez l\'administration.', 500, 'altered');
  return { name: f.name, mime: f.mime, data };
}

export function removeFile(a: StoreAccess, user: User, ref: { id?: string; name?: string }): boolean {
  requireType(a, 'files');
  requireWrite(a);
  const f = fileRow(a, ref);
  if (!f) return false;
  run('DELETE FROM tool_files WHERE id = ?', [f.id]);
  rmSync(resolve(storageDir(a.tool.id), f.id), { force: true });
  traceShared(a, user, 'delete', f.name);
  return true;
}

// ------------------------------------------------------------------ Effacement, purge, ménage

/** Vide un espace (données ou fichiers) pour la portée de l'accès. */
export function clearStore(a: StoreAccess, user: User): StoreUsage {
  requireWrite(a);
  const before = storeUsage(a.tool.id, a.store.id, a.scopeUser);
  const files = all<{ id: string }>('SELECT id FROM tool_files WHERE tool_id = ? AND store_id = ? AND scope_user = ?', [a.tool.id, a.store.id, a.scopeUser]);
  tx(() => {
    run('DELETE FROM tool_records WHERE tool_id = ? AND store_id = ? AND scope_user = ?', [a.tool.id, a.store.id, a.scopeUser]);
    run('DELETE FROM tool_files WHERE tool_id = ? AND store_id = ? AND scope_user = ?', [a.tool.id, a.store.id, a.scopeUser]);
  });
  for (const f of files) rmSync(resolve(storageDir(a.tool.id), f.id), { force: true });
  audit(user.id, 'tool.store.clear', 'tool', a.tool.id, { store: a.store.id, shared: a.scopeUser === 0, ...before });
  return before;
}

/** Outil supprimé : toutes ses données et tous ses fichiers. */
export function purgeToolStorage(toolId: string): void {
  run('DELETE FROM tool_records WHERE tool_id = ?', [toolId]);
  run('DELETE FROM tool_files WHERE tool_id = ?', [toolId]);
  rmSync(storageDir(toolId), { recursive: true, force: true });
}

/**
 * Ménage au démarrage : fichiers sur disque sans ligne en base (écriture interrompue, outil supprimé), et fichiers
 * temporaires. Les lignes sans fichier sont seulement comptées (signalées à la lecture).
 */
export function cleanupToolStorage(): { removed: number; missing: number } {
  const base = storageDir();
  if (!existsSync(base)) return { removed: 0, missing: 0 };
  const known = new Set(all<{ id: string }>('SELECT id FROM tool_files').map((f) => f.id));
  let removed = 0;
  for (const toolDir of readdirSync(base, { withFileTypes: true })) {
    const dir = resolve(base, toolDir.name);
    if (!toolDir.isDirectory()) continue;
    for (const f of readdirSync(dir)) {
      if (known.has(f)) continue;
      unlinkSync(resolve(dir, f));
      removed++;
    }
    if (!readdirSync(dir).length) rmSync(dir, { recursive: true, force: true });
  }
  const missing = [...known].filter((id) => {
    const row = one<{ tool_id: string }>('SELECT tool_id FROM tool_files WHERE id = ?', [id]);
    return row && !existsSync(resolve(base, row.tool_id, id));
  }).length;
  return { removed, missing };
}
