/**
 * Espaces de stockage des outils (storage/stores.ts) : API utilisée par l'hôte des capacités (forge.data, forge.store)
 * et par le panneau « Accès et données » de l'outil. Les droits sont relus d'après la version servie de l'outil.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { User } from '../core/auth.ts';
import { platformCapabilities } from '../core/capabilities.ts';
import { UserError } from '../pipeline/orchestrator.ts';
import {
  clearStore,
  getRecord,
  listFiles,
  listRecords,
  MAX_BATCH,
  putRecord,
  putRecords,
  readFile,
  removeFile,
  removeRecord,
  RECORD_ID,
  storeAccess,
  StoreError,
  storeUsage,
  writeFile,
  type StoreAccess,
} from '../storage/stores.ts';
import { requireUser } from './common.ts';
import { usableCapabilities, usableTool } from './contextRoutes.ts';

const versionQuery = z.object({ version: z.coerce.number().int().positive().optional() });
const WhereSchema = z.record(z.string().max(64), z.union([z.string().max(1000), z.number(), z.boolean(), z.null()]));

/** Erreur du stockage → erreur HTTP (message pour l'utilisateur, code pour l'interface). */
async function guarded<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof StoreError) throw new UserError(e.message, e.status, e.code);
    throw e;
  }
}

function access(req: FastifyRequest, user: User): StoreAccess {
  const tool = usableTool(req, user);
  const { capabilities } = usableCapabilities(tool, user, versionQuery.parse(req.query).version);
  const storeId = (req.params as { store: string }).store;
  try {
    return storeAccess(tool, capabilities.stores, storeId, user);
  } catch (e) {
    if (e instanceof StoreError) throw new UserError(e.message, e.status, e.code);
    throw e;
  }
}

/** En-tête Content-Disposition sûr pour un nom quelconque (RFC 6266 / 5987). */
function attachment(reply: FastifyReply, name: string, mime: string | null) {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  reply
    .header('content-type', mime ?? 'application/octet-stream')
    .header('content-disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`)
    .header('x-content-type-options', 'nosniff')
    .header('cache-control', 'private, no-store');
}

export function storeRoutes(app: FastifyInstance) {
  /** Espaces de l'outil pour cet utilisateur : description, droits, occupation, « à régler ». */
  app.get('/api/tools/:id/stores', async (req) => {
    const user = requireUser(req);
    const tool = usableTool(req, user);
    const { capabilities } = usableCapabilities(tool, user, versionQuery.parse(req.query).version);
    const p = platformCapabilities();
    const stores = (capabilities.stores ?? []).map((s) => {
      const a = p.storage ? storeAccess(tool, capabilities.stores, s.id, user) : null;
      const usage = a ? storeUsage(tool.id, s.id, a.scopeUser) : { records: 0, files: 0, bytes: 0 };
      return {
        ...s,
        canWrite: a?.canWrite ?? false,
        quotaBytes: a?.quotaBytes ?? 0,
        usage,
        pending: Boolean(s.required) && usage.records + usage.files === 0,
      };
    });
    return { enabled: p.storage, stores, limits: { fileMaxMb: p.storageFileMaxMb, recordMaxKb: p.storageRecordMaxKb, maxRecords: p.storageMaxRecords } };
  });

  // ---------------------------------------------------------------- Données
  app.get('/api/tools/:id/stores/:store/records', async (req) => {
    const user = requireUser(req);
    const a = access(req, user);
    const q = z
      .object({ where: z.string().max(10_000).optional(), limit: z.coerce.number().int().min(1).max(1000).optional(), offset: z.coerce.number().int().min(0).optional() })
      .parse(req.query);
    let where: z.infer<typeof WhereSchema> | undefined;
    if (q.where) {
      try {
        where = WhereSchema.parse(JSON.parse(q.where));
      } catch {
        throw new UserError('Filtre invalide : un objet { champ: valeur } (texte, nombre, booléen) est attendu.');
      }
    }
    return guarded(() => listRecords(a, { where, limit: q.limit, offset: q.offset }));
  });

  app.get('/api/tools/:id/stores/:store/records/:rid', async (req) => {
    const user = requireUser(req);
    const a = access(req, user);
    return { record: await guarded(() => getRecord(a, (req.params as { rid: string }).rid)) };
  });

  const PutBody = z.object({ data: z.unknown(), expectedVersion: z.number().int().min(0).optional() });

  app.put('/api/tools/:id/stores/:store/records/:rid', async (req) => {
    const user = requireUser(req);
    const a = access(req, user);
    const rid = (req.params as { rid: string }).rid;
    if (!RECORD_ID.test(rid)) throw new UserError("Identifiant d'enregistrement invalide.");
    const body = PutBody.parse(req.body);
    return guarded(() => putRecord(a, user, rid, body.data, body.expectedVersion));
  });

  app.post('/api/tools/:id/stores/:store/records', async (req) => {
    const user = requireUser(req);
    const a = access(req, user);
    const body = PutBody.parse(req.body);
    return guarded(() => putRecord(a, user, undefined, body.data));
  });

  /** Enregistrement groupé (SDK 5 : putMany, replaceAll) : une seule demande, tout ou rien. */
  const BatchBody = z.object({
    records: z.array(PutBody.extend({ id: z.string().optional() })).max(MAX_BATCH),
    replace: z.boolean().default(false),
  });
  app.post('/api/tools/:id/stores/:store/records/batch', { bodyLimit: 64 * 1024 * 1024 }, async (req) => {
    const user = requireUser(req);
    const a = access(req, user);
    const body = BatchBody.parse(req.body);
    return guarded(() => putRecords(a, user, body.records, body.replace));
  });

  app.delete('/api/tools/:id/stores/:store/records/:rid', async (req) => {
    const user = requireUser(req);
    const a = access(req, user);
    return { removed: await guarded(() => removeRecord(a, user, (req.params as { rid: string }).rid)) };
  });

  // ---------------------------------------------------------------- Fichiers
  app.get('/api/tools/:id/stores/:store/files', async (req) => {
    const user = requireUser(req);
    const a = access(req, user);
    return { files: await guarded(() => listFiles(a)) };
  });

  /** Contenu d'un fichier (déchiffré), toujours en téléchargement : jamais affiché comme une page de la Forge. */
  app.get('/api/tools/:id/stores/:store/files/:fid', async (req, reply) => {
    const user = requireUser(req);
    const a = access(req, user);
    const f = await guarded(() => readFile(a, { id: (req.params as { fid: string }).fid }));
    attachment(reply, f.name, f.mime);
    return reply.send(f.data);
  });

  /** Dépôt d'un fichier (multipart : « file », et facultativement « name ») ; un fichier de même nom est remplacé. */
  app.post('/api/tools/:id/stores/:store/files', async (req) => {
    const user = requireUser(req);
    const a = access(req, user);
    const maxBytes = platformCapabilities().storageFileMaxMb * 1024 * 1024;
    let file: { name: string; mime: string; data: Buffer } | undefined;
    let name: string | undefined;
    try {
      for await (const part of req.parts({ limits: { fileSize: maxBytes, files: 1 } })) {
        if (part.type === 'file') {
          const data = await part.toBuffer();
          if (part.file.truncated) throw new StoreError(`Fichier trop volumineux (${platformCapabilities().storageFileMaxMb} Mo au maximum).`, 413, 'too_large');
          file = { name: part.filename, mime: part.mimetype, data };
        } else if (part.fieldname === 'name') name = String(part.value);
      }
    } catch (e) {
      if (e instanceof StoreError) throw new UserError(e.message, e.status, e.code);
      if ((e as { code?: string }).code === 'FST_REQ_FILE_TOO_LARGE')
        throw new UserError(`Fichier trop volumineux (${platformCapabilities().storageFileMaxMb} Mo au maximum).`, 413, 'too_large');
      throw e;
    }
    if (!file) throw new UserError('Fichier manquant.');
    const f = file;
    return { file: await guarded(() => writeFile(a, user, name ?? f.name, f.data, f.mime)) };
  });

  app.delete('/api/tools/:id/stores/:store/files/:fid', async (req) => {
    const user = requireUser(req);
    const a = access(req, user);
    return { removed: await guarded(() => removeFile(a, user, { id: (req.params as { fid: string }).fid })) };
  });

  // ---------------------------------------------------------------- Export et effacement
  /** Export des données d'un espace (JSON), pour l'utilisateur (ses données) ou le concepteur (espace commun). */
  app.get('/api/tools/:id/stores/:store/export', async (req, reply) => {
    const user = requireUser(req);
    const a = access(req, user);
    const content =
      a.store.type === 'data'
        ? { store: a.store.id, label: a.store.label, exportedAt: new Date().toISOString(), records: (await guarded(() => listRecords(a, { limit: Number.MAX_SAFE_INTEGER }))).items }
        : { store: a.store.id, label: a.store.label, exportedAt: new Date().toISOString(), files: await guarded(() => listFiles(a)) };
    attachment(reply, `${a.tool.name.replace(/[^\p{L}\p{N} _-]+/gu, '').trim() || 'outil'} - ${a.store.label}.json`, 'application/json');
    return reply.send(JSON.stringify(content, null, 2));
  });

  /** Vide un espace : le sien (espace personnel) ou l'espace commun (concepteur, ou tous si l'espace le permet). */
  app.delete('/api/tools/:id/stores/:store', async (req) => {
    const user = requireUser(req);
    const a = access(req, user);
    return { cleared: await guarded(() => clearStore(a, user)) };
  });
}
