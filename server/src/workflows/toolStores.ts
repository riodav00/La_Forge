/**
 * Espaces de stockage des outils vus par un workflow (étapes « Lire dans un espace d'outil », « Écrire dans un espace
 * d'outil ») : mêmes règles que dans l'outil, avec les droits du propriétaire du workflow.
 *
 * - l'outil doit être visible et utilisable par lui ; l'espace, déclaré par la version courante de l'outil ;
 * - un espace personnel est le sien ; un espace commun n'est modifiable que par le concepteur de l'outil, sauf s'il
 *   est ouvert à tous ;
 * - en simulation, les lectures sont réelles ; les écritures sont contrôlées (droits, nom) mais pas faites.
 */
import type { User } from '../core/auth.ts';
import { extractCapabilities, type Store } from '../core/capabilities.ts';
import { all, one } from '../core/db.ts';
import { canEdit, canView, getTool, isUsable, type ToolRow } from '../catalog/access.ts';
import {
  listFiles,
  listRecords,
  putRecord,
  readFile,
  RECORD_ID,
  requireType,
  requireWrite,
  storeAccess,
  storeFileName,
  StoreError,
  writeFile,
  type StoreAccess,
  type Where,
} from '../storage/stores.ts';
import type { RunMode, StoreHost } from './engine.ts';

/** Outil et espaces déclarés par sa version courante (null si l'outil n'existe pas). */
export function toolStores(toolId: string): { tool: ToolRow; stores: Store[] } | null {
  const tool = getTool(toolId);
  if (!tool) return null;
  const row = one<{ content: string }>('SELECT content FROM tool_versions WHERE tool_id = ? AND version = ?', [tool.id, tool.current_version]);
  return { tool, stores: row ? (extractCapabilities(row.content).capabilities.stores ?? []) : [] };
}

export class ServerStoreHost implements StoreHost {
  constructor(
    private readonly user: User,
    private readonly mode: RunMode,
  ) {}

  private access(toolId: string, storeId: string): StoreAccess {
    const found = toolStores(toolId);
    if (!found || !canView(found.tool, this.user)) throw new StoreError(`Outil « ${toolId} » introuvable.`, 404, 'not_found');
    if (!isUsable(found.tool)) throw new StoreError(`L'outil « ${found.tool.name} » est indisponible (quarantaine ou retrait).`, 423, 'unavailable');
    return storeAccess(found.tool, found.stores, storeId, this.user);
  }

  async records(tool: string, store: string, where: Where | null, limit: number | null) {
    const a = this.access(tool, store);
    const r = listRecords(a, { where: where ?? undefined, limit: limit ?? 10_000 });
    return {
      total: r.total,
      items: r.items.map((x) => {
        const data = x.data && typeof x.data === 'object' && !Array.isArray(x.data) ? (x.data as Record<string, unknown>) : { valeur: x.data };
        return { ...data, id: x.id, _version: x.version, _updatedAt: x.updatedAt, _updatedBy: x.updatedBy };
      }),
    };
  }

  async put(tool: string, store: string, recordId: string | null, data: unknown) {
    const a = this.access(tool, store);
    if (data && typeof data === 'object' && !Array.isArray(data)) {
      // Champs ajoutés par la Forge à la lecture : jamais réenregistrés.
      const clean = { ...(data as Record<string, unknown>) };
      for (const k of ['_version', '_updatedAt', '_updatedBy']) delete clean[k];
      if (!recordId && typeof clean.id === 'string' && clean.id) recordId = clean.id;
      data = clean;
    }
    if (this.mode === 'simulation') {
      requireType(a, 'data');
      requireWrite(a);
      if (recordId && !RECORD_ID.test(recordId)) throw new StoreError(`Identifiant d'élément invalide : « ${recordId} ».`, 400, 'invalid');
      return { id: recordId ?? '(attribué à l’exécution)', version: null, simulated: true };
    }
    const r = putRecord(a, this.user, recordId ?? undefined, data);
    return { ...r, simulated: false };
  }

  async list(tool: string, store: string) {
    return listFiles(this.access(tool, store)).map((f) => ({ name: f.name, size: f.size, type: f.mime ?? '', updatedAt: f.updatedAt }));
  }

  async read(tool: string, store: string, name: string) {
    const f = readFile(this.access(tool, store), { name });
    return { name: f.name, size: f.data.length, base64: f.data.toString('base64') };
  }

  async write(tool: string, store: string, name: string, base64: string) {
    const a = this.access(tool, store);
    const data = Buffer.from(base64, 'base64');
    if (this.mode === 'simulation') {
      requireType(a, 'files');
      requireWrite(a);
      return { name: storeFileName(name, a.store.accept), size: data.length, simulated: true };
    }
    const f = writeFile(a, this.user, name, data);
    return { name: f.name, size: f.size, simulated: false };
  }
}

/** Outils utilisables par cet utilisateur qui déclarent des espaces (pour l'assistant de création des workflows). */
export function toolStoresFor(user: User, max = 40): { tool: ToolRow; stores: Store[]; canWrite: (s: Store) => boolean }[] {
  const out: { tool: ToolRow; stores: Store[]; canWrite: (s: Store) => boolean }[] = [];
  const rows = all<{ id: string }>(`SELECT id FROM tools WHERE status = 'published' ORDER BY updated_at DESC LIMIT 500`);
  for (const { id } of rows) {
    if (out.length >= max) break;
    const found = toolStores(id);
    if (!found || !found.stores.length || !canView(found.tool, user)) continue;
    out.push({ ...found, canWrite: (s) => s.scope === 'user' || s.edit === 'users' || canEdit(found.tool, user) });
  }
  return out;
}
