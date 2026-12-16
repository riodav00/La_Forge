/**
 * Administration des capacités des outils (docs/CAPACITES.md) :
 * - interrupteurs généraux de la plateforme (valeurs de config/app.yaml, remplaçables ici) ;
 * - capacités ouvertes par chaque skill ;
 * - outils qui déclarent des accès, utilisateurs concernés, activité récente ;
 * - remise à zéro des contextes conservés pour un outil.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit } from '../core/audit.ts';
import {
  allowedCapabilities,
  CAPABILITY_KINDS,
  extractCapabilities,
  isEmpty,
  platformCapabilities,
  resetPlatformCapabilities,
  savePlatformCapabilities,
  skillCapabilities,
  STORAGE_DEFAULTS,
} from '../core/capabilities.ts';
import { getAppConfig } from '../core/config.ts';
import { all, one, run } from '../core/db.ts';
import { currentSkill, listSkillIds, saveSkill } from '../core/skills.ts';
import { UserError } from '../pipeline/orchestrator.ts';
import { requireAdmin } from './common.ts';

interface ToolVersionRow {
  id: string;
  name: string;
  status: string;
  current_version: number;
  owner: string | null;
  content: string;
}

function toolsWithCapabilities() {
  const rows = all<ToolVersionRow>(
    `SELECT t.id, t.name, t.status, t.current_version, u.display_name AS owner, v.content
       FROM tools t
       JOIN tool_versions v ON v.tool_id = t.id AND v.version = t.current_version
       LEFT JOIN users u ON u.id = t.owner_id
      WHERE t.status IN ('published', 'quarantined') AND v.content LIKE '%data-forge-capabilities%'
      ORDER BY t.name`,
  );
  const contexts = all<{ tool_id: string; users: number; with_settings: number }>(
    'SELECT tool_id, COUNT(*) AS users, SUM(CASE WHEN settings IS NOT NULL THEN 1 ELSE 0 END) AS with_settings FROM tool_contexts GROUP BY tool_id',
  );
  const activity = all<{ tool_id: string; reads: number; writes: number; last: string }>(
    `SELECT target_id AS tool_id,
            SUM(CASE WHEN action = 'tool.folder.read' THEN 1 ELSE 0 END) AS reads,
            SUM(CASE WHEN action = 'tool.folder.write' THEN 1 ELSE 0 END) AS writes,
            MAX(at) AS last
       FROM audit_log WHERE action LIKE 'tool.folder.%' AND at >= datetime('now', '-30 days') GROUP BY target_id`,
  );
  return rows.flatMap((r) => {
    const { capabilities, error } = extractCapabilities(r.content);
    if (isEmpty(capabilities) && !error) return [];
    const ctx = contexts.find((c) => c.tool_id === r.id);
    const act = activity.find((a) => a.tool_id === r.id);
    return [
      {
        id: r.id,
        name: r.name,
        status: r.status,
        version: r.current_version,
        owner: r.owner,
        slots: capabilities.slots.map((s) => ({ id: s.id, label: s.label, access: s.access, accept: s.accept ?? [] })),
        settings: capabilities.settings,
        error: error ?? null,
        users: ctx?.users ?? 0,
        usersWithSettings: ctx?.with_settings ?? 0,
        reads30d: act?.reads ?? 0,
        writes30d: act?.writes ?? 0,
        lastActivity: act?.last ?? null,
      },
    ];
  });
}

export function capabilityAdminRoutes(app: FastifyInstance) {
  app.get('/api/admin/capabilities', async (req) => {
    requireAdmin(req);
    const platform = platformCapabilities();
    return {
      platform,
      defaults: { localFolders: false, settings: false, settingsMaxKb: 64, connectors: false, ...STORAGE_DEFAULTS, ...getAppConfig().capabilities },
      kinds: CAPABILITY_KINDS,
      // Les capacités concernent les outils HTML : les skills des workflows n'en déclarent pas.
      skills: listSkillIds().filter((id) => currentSkill(id).content.module !== 'workflows').map((id) => {
        const s = currentSkill(id);
        const kinds = skillCapabilities(s.content);
        return {
          id,
          name: s.content.name,
          version: s.version,
          kinds,
          effective: allowedCapabilities(s.content),
        };
      }),
      tools: toolsWithCapabilities(),
    };
  });

  app.put('/api/admin/capabilities', async (req) => {
    const admin = requireAdmin(req);
    // Champ absent : valeur actuelle conservée (un client plus ancien ne coupe pas un accès sans le savoir).
    const patch = z
      .object({
        localFolders: z.boolean().optional(),
        settings: z.boolean().optional(),
        settingsMaxKb: z.number().int().min(1).max(1024).optional(),
        connectors: z.boolean().optional(),
        storage: z.boolean().optional(),
        storageFileMaxMb: z.number().int().min(1).max(100).optional(),
        storageSharedMaxMb: z.number().int().min(1).max(10_000).optional(),
        storageUserMaxMb: z.number().int().min(1).max(10_000).optional(),
        storageMaxRecords: z.number().int().min(10).max(1_000_000).optional(),
        storageRecordMaxKb: z.number().int().min(1).max(4096).optional(),
      })
      .parse(req.body);
    const before = platformCapabilities();
    const body = {
      localFolders: patch.localFolders ?? before.localFolders,
      settings: patch.settings ?? before.settings,
      settingsMaxKb: patch.settingsMaxKb ?? before.settingsMaxKb,
      connectors: patch.connectors ?? before.connectors,
      storage: patch.storage ?? before.storage,
      storageFileMaxMb: patch.storageFileMaxMb ?? before.storageFileMaxMb,
      storageSharedMaxMb: patch.storageSharedMaxMb ?? before.storageSharedMaxMb,
      storageUserMaxMb: patch.storageUserMaxMb ?? before.storageUserMaxMb,
      storageMaxRecords: patch.storageMaxRecords ?? before.storageMaxRecords,
      storageRecordMaxKb: patch.storageRecordMaxKb ?? before.storageRecordMaxKb,
    };
    savePlatformCapabilities(body);
    audit(admin.id, 'capabilities.platform', 'settings', 'capabilities', { before: { ...before, source: undefined }, after: body });
    const cut = (before.localFolders && !body.localFolders) || (before.settings && !body.settings) || (before.connectors && !body.connectors) || (before.storage && !body.storage);
    return { platform: platformCapabilities(), rescanAdvised: cut };
  });

  app.post('/api/admin/capabilities/reset', async (req) => {
    const admin = requireAdmin(req);
    resetPlatformCapabilities();
    audit(admin.id, 'capabilities.platform.reset', 'settings', 'capabilities');
    return { platform: platformCapabilities() };
  });

  /** Capacités ouvertes par un skill : crée une nouvelle version du skill (historique dans l'onglet Skills). */
  app.put('/api/admin/skills/:id/capabilities', async (req) => {
    const admin = requireAdmin(req);
    const id = (req.params as { id: string }).id;
    if (!listSkillIds().includes(id)) throw new UserError('Skill introuvable', 404);
    const body = z.object({ capabilities: z.array(z.enum(CAPABILITY_KINDS)) }).parse(req.body);
    const content = { ...currentSkill(id).content, capabilities: [...new Set(body.capabilities)] };
    const label = body.capabilities.length ? body.capabilities.join(', ') : 'aucune';
    const version = saveSkill(content, admin.id, `Capacités : ${label}`);
    audit(admin.id, 'skill.capabilities', 'skill', id, { version, capabilities: body.capabilities });
    return { version };
  });

  /** Efface les réglages et dossiers mémorisés par la Forge pour tous les utilisateurs d'un outil. */
  app.delete('/api/admin/tools/:id/contexts', async (req) => {
    const admin = requireAdmin(req);
    const id = (req.params as { id: string }).id;
    if (!one('SELECT 1 FROM tools WHERE id = ?', [id])) throw new UserError('Outil introuvable', 404);
    const n = one<{ n: number }>('SELECT COUNT(*) AS n FROM tool_contexts WHERE tool_id = ?', [id])!.n;
    run('DELETE FROM tool_contexts WHERE tool_id = ?', [id]);
    audit(admin.id, 'tool.contexts.reset', 'tool', id, { users: n });
    return { cleared: n };
  });
}
