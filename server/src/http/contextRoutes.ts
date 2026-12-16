/**
 * Contexte d'un utilisateur pour un outil (ADR-001) : ce que la Forge conserve pour lui, d'un poste à l'autre.
 * - réglages enregistrés par l'outil (forge.settings), si sa version les déclare ;
 * - nom affiché du dernier dossier choisi pour chaque emplacement (jamais de chemin : le navigateur n'en donne pas) ;
 * - trace des opérations sur les dossiers (nombre de fichiers et volume, jamais leur contenu ni leur nom).
 * Les capacités sont lues dans la version servie de l'outil : c'est elle qui fait foi, pas ce que dit le navigateur.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { audit } from '../core/audit.ts';
import type { User } from '../core/auth.ts';
import { capabilitiesHash, extractCapabilities, platformCapabilities, type Capabilities } from '../core/capabilities.ts';
import { json, one, run } from '../core/db.ts';
import { compilePattern, currentPolicy } from '../core/policy.ts';
import { canEdit, canView, getTool, isUsable, type ToolRow } from '../catalog/access.ts';
import { UserError } from '../pipeline/orchestrator.ts';
import { requireUser } from './common.ts';

interface ContextRow {
  settings: string | null;
  cap_hash: string | null;
  meta: string | null;
  updated_at: string;
}

export interface SlotMeta {
  folderName?: string;
  at?: string;
}

export function usableTool(req: FastifyRequest, user: User): ToolRow {
  const tool = getTool((req.params as { id: string }).id);
  if (!tool || !canView(tool, user)) throw new UserError('Outil introuvable', 404);
  if (!isUsable(tool)) throw new UserError('Cet outil est indisponible (quarantaine ou retrait).', 423);
  return tool;
}

/** Capacités de la version demandée (par défaut la version courante), lues dans l'outil packagé. */
export function versionCapabilities(tool: ToolRow, version?: number): { version: number; capabilities: Capabilities; hash: string } {
  const v = version ?? tool.current_version;
  const row = one<{ content: string }>('SELECT content FROM tool_versions WHERE tool_id = ? AND version = ?', [tool.id, v]);
  if (!row) throw new UserError('Version introuvable', 404);
  const { capabilities } = extractCapabilities(row.content);
  return { version: v, capabilities, hash: capabilitiesHash(capabilities) };
}

/**
 * Capacités utilisables pour une version demandée par le navigateur (espaces de stockage, connecteurs). La version vient
 * du client : une ancienne version ne doit jamais donner plus que la version actuelle. Pour qui n'est ni concepteur ni
 * administrateur, une version antérieure n'a donc droit qu'aux espaces et opérations que la version actuelle déclare
 * encore, avec les règles ACTUELLES (portée, « modifiable par le concepteur seul »). Le concepteur garde l'accès complet
 * à ses anciennes versions (il peut de toute façon republier).
 */
export function usableCapabilities(tool: ToolRow, user: User, version?: number): { version: number; capabilities: Capabilities } {
  const requested = versionCapabilities(tool, version);
  if (requested.version === tool.current_version || canEdit(tool, user)) return requested;
  const current = versionCapabilities(tool).capabilities;
  const kept = new Set((requested.capabilities.stores ?? []).map((s) => `${s.id}|${s.type}`));
  const operations = new Set(current.connectors ?? []);
  return {
    version: requested.version,
    capabilities: {
      ...requested.capabilities,
      stores: (current.stores ?? []).filter((s) => kept.has(`${s.id}|${s.type}`)),
      connectors: (requested.capabilities.connectors ?? []).filter((c) => operations.has(c)),
    },
  };
}

function readContext(userId: number, toolId: string): ContextRow | undefined {
  return one<ContextRow>('SELECT settings, cap_hash, meta, updated_at FROM tool_contexts WHERE user_id = ? AND tool_id = ?', [userId, toolId]);
}

function upsert(userId: number, toolId: string, fields: { settings?: string | null; cap_hash?: string; meta?: string }) {
  run(
    `INSERT INTO tool_contexts (user_id, tool_id, settings, cap_hash, meta) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (user_id, tool_id) DO UPDATE SET
       settings = CASE WHEN ? THEN excluded.settings ELSE tool_contexts.settings END,
       cap_hash = COALESCE(excluded.cap_hash, tool_contexts.cap_hash),
       meta = COALESCE(excluded.meta, tool_contexts.meta),
       updated_at = datetime('now')`,
    [userId, toolId, fields.settings ?? null, fields.cap_hash ?? null, fields.meta ?? null, fields.settings !== undefined ? 1 : 0],
  );
}

/** Les réglages ne doivent contenir ni mot de passe ni clé : mêmes motifs que le contrôle data.secrets. */
function looksSecret(text: string): boolean {
  const rule = currentPolicy().content.rules['data.secrets'];
  const patterns = Array.isArray(rule?.patterns) ? (rule.patterns as unknown[]).map(String) : [];
  // Le JSON échappe les guillemets des chaînes (\") : on les rétablit pour que les motifs « clé = "valeur" » s'appliquent.
  const plain = text.replace(/\\"/g, '"');
  return patterns.some((p) => compilePattern(p).test(text) || compilePattern(p).test(plain));
}

const versionQuery = z.object({ version: z.coerce.number().int().positive().optional() });

export function contextRoutes(app: FastifyInstance) {
  app.get('/api/tools/:id/context', async (req) => {
    const user = requireUser(req);
    const tool = usableTool(req, user);
    const { version, capabilities, hash } = versionCapabilities(tool, versionQuery.parse(req.query).version);
    const ctx = readContext(user.id, tool.id);
    return {
      toolId: tool.id,
      version,
      capabilities,
      capHash: hash,
      // Les réglages suivent l'utilisateur d'une version à l'autre ; ils ne sont servis que si la version les déclare.
      settings: capabilities.settings ? json.parse<unknown>(ctx?.settings, null) : null,
      meta: json.parse<Record<string, SlotMeta>>(ctx?.meta, {}),
      // Version dont les accès diffèrent de la dernière utilisée : l'hôte redemande le choix des dossiers.
      capabilitiesChanged: Boolean(ctx?.cap_hash && ctx.cap_hash !== hash),
      limits: { settingsMaxKb: platformCapabilities().settingsMaxKb },
    };
  });

  app.put('/api/tools/:id/context/settings', async (req) => {
    const user = requireUser(req);
    const tool = usableTool(req, user);
    const body = z.object({ value: z.unknown(), version: z.number().int().positive().optional() }).parse(req.body);
    const { capabilities, hash } = versionCapabilities(tool, body.version);
    if (!capabilities.settings) throw new UserError("Cet outil n'a pas déclaré de réglages.", 403);
    const text = JSON.stringify(body.value ?? null);
    const maxKb = platformCapabilities().settingsMaxKb;
    if (text.length > maxKb * 1024) throw new UserError(`Réglages trop volumineux (${maxKb} Ko au maximum).`, 413);
    if (looksSecret(text)) throw new UserError('Les réglages contiennent ce qui ressemble à un mot de passe ou à une clé : ils ne sont pas enregistrés.');
    upsert(user.id, tool.id, { settings: text, cap_hash: hash });
    return { ok: true };
  });

  const EventSchema = z.object({
    op: z.enum(['bind', 'forget', 'read', 'write']),
    slot: z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
    folderName: z.string().max(120).optional(),
    count: z.number().int().min(0).max(100_000).optional(),
    bytes: z.number().int().min(0).optional(),
  });

  /** Événements de l'hôte : dossier relié ou oublié (nom affiché), lecture ou enregistrement (nombre et volume). */
  app.post('/api/tools/:id/context/events', async (req) => {
    const user = requireUser(req);
    const tool = usableTool(req, user);
    const body = z.object({ version: z.number().int().positive().optional(), events: z.array(EventSchema).min(1).max(20) }).parse(req.body);
    const { capabilities, hash, version } = versionCapabilities(tool, body.version);
    const meta = json.parse<Record<string, SlotMeta>>(readContext(user.id, tool.id)?.meta, {});
    for (const e of body.events) {
      const slot = capabilities.slots.find((s) => s.id === e.slot);
      if (!slot) throw new UserError(`Emplacement « ${e.slot} » non déclaré par cet outil.`, 403);
      if ((e.op === 'read' && slot.access !== 'read') || (e.op === 'write' && slot.access !== 'write'))
        throw new UserError(`Opération non permise sur l'emplacement « ${e.slot} ».`, 403);
      if (e.op === 'bind') meta[e.slot] = { folderName: e.folderName, at: new Date().toISOString() };
      if (e.op === 'forget') delete meta[e.slot];
      audit(user.id, `tool.folder.${e.op}`, 'tool', tool.id, { version, slot: e.slot, count: e.count, bytes: e.bytes });
    }
    upsert(user.id, tool.id, { cap_hash: hash, meta: JSON.stringify(meta) });
    return { ok: true };
  });

  /** « Oublier mes réglages » : supprime tout ce que la Forge conserve pour cet utilisateur et cet outil. */
  app.delete('/api/tools/:id/context', async (req) => {
    const user = requireUser(req);
    const tool = getTool((req.params as { id: string }).id);
    if (!tool || !canView(tool, user)) throw new UserError('Outil introuvable', 404);
    run('DELETE FROM tool_contexts WHERE user_id = ? AND tool_id = ?', [user.id, tool.id]);
    audit(user.id, 'tool.context.reset', 'tool', tool.id);
    return { ok: true };
  });
}
