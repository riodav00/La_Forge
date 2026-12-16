/**
 * Erreurs des outils (core/toolErrors.ts) : signalées par l'interface quand la surveillance d'un outil en relève une,
 * pendant l'essai d'une demande ou l'utilisation d'un outil publié ; consultées par le concepteur, qui peut demander
 * à la Forge une version corrigée.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit } from '../core/audit.ts';
import { one } from '../core/db.ts';
import { fixDescription, recordToolError, ToolErrorInput, toolErrorSummary } from '../core/toolErrors.ts';
import { canEdit, canView, getTool, isUsable } from '../catalog/access.ts';
import { createSession, UserError } from '../pipeline/orchestrator.ts';
import { requireUser } from './common.ts';

const ToolReport = z.object({ version: z.number().int().min(1).optional(), error: ToolErrorInput });
const SessionReport = z.object({ error: ToolErrorInput });

export function toolErrorRoutes(app: FastifyInstance) {
  /** Erreur relevée pendant l'utilisation d'un outil publié (par toute personne qui peut l'ouvrir). */
  app.post('/api/tools/:id/errors', async (req) => {
    const user = requireUser(req);
    const tool = getTool((req.params as { id: string }).id);
    if (!tool || !canView(tool, user) || !isUsable(tool)) throw new UserError('Outil introuvable', 404);
    const body = ToolReport.parse(req.body);
    const version =
      body.version && one('SELECT 1 FROM tool_versions WHERE tool_id = ? AND version = ?', [tool.id, body.version]) ? body.version : tool.current_version;
    const r = recordToolError({ toolId: tool.id, version }, user.id, body.error);
    return { recorded: Boolean(r), plain: r?.plain ?? null, canFix: canEdit(tool, user) && tool.status !== 'revoked' };
  });

  /** Erreur relevée pendant l'essai d'une demande (réservé à son auteur) : rattachée à la version d'essai affichée. */
  app.post('/api/sessions/:id/errors', async (req) => {
    const user = requireUser(req);
    const id = (req.params as { id: string }).id;
    const s = one<{ final_attempt_id: number | null }>('SELECT final_attempt_id FROM gen_sessions WHERE id = ? AND user_id = ?', [id, user.id]);
    if (!s) throw new UserError('Demande introuvable', 404);
    const body = SessionReport.parse(req.body);
    const r = recordToolError({ sessionId: id, attemptId: s.final_attempt_id }, user.id, body.error);
    return { recorded: Boolean(r), plain: r?.plain ?? null };
  });

  /** Résumé des erreurs de la version actuelle : concepteur (et personnes qui peuvent modifier) ou administration. */
  app.get('/api/tools/:id/errors', async (req) => {
    const user = requireUser(req);
    const tool = getTool((req.params as { id: string }).id);
    if (!tool || !canView(tool, user)) throw new UserError('Outil introuvable', 404);
    if (!canEdit(tool, user) && user.role !== 'admin') throw new UserError('Réservé au concepteur de l’outil.', 403);
    return { version: tool.current_version, ...toolErrorSummary(tool.id, tool.current_version), canFix: canEdit(tool, user) && tool.status !== 'revoked' };
  });

  /** « Tenter une correction » : nouvelle version demandée à la Forge d'après les erreurs relevées (diagnostic joint). */
  app.post('/api/tools/:id/fix-errors', async (req) => {
    const user = requireUser(req);
    const tool = getTool((req.params as { id: string }).id);
    if (!tool || !canView(tool, user)) throw new UserError('Outil introuvable', 404);
    if (!canEdit(tool, user)) throw new UserError('Seul le concepteur peut corriger cet outil.', 403);
    if (tool.status === 'revoked') throw new UserError('Cet outil a été révoqué par un administrateur : il ne peut pas être corrigé.');
    const summary = toolErrorSummary(tool.id, tool.current_version);
    if (!summary.groups.length) throw new UserError("Aucune erreur récente sur la version actuelle : il n'y a rien à corriger.");
    const id = createSession({ user, cardId: tool.card_id, description: fixDescription(summary), files: [], baseToolId: tool.id, mode: 'version' });
    audit(user.id, 'tool.fix_errors', 'tool', tool.id, { session: id, errors: summary.total });
    return { id };
  });
}
