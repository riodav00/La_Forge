/**
 * Workflows de chaque agent (ADR-002) : une fiche, et une version du plan à chaque enregistrement.
 * Un plan peut être enregistré incomplet (brouillon de l'éditeur) : seule l'exécution exige une vérification sans erreur.
 */
import { randomBytes } from 'node:crypto';
import type { User } from '../core/auth.ts';
import { all, json, one, run, tx } from '../core/db.ts';
import { UserError } from '../pipeline/orchestrator.ts';
import { removeAttachmentFiles } from './attachments.ts';
import { PlanSchema, type Plan } from './plan.ts';

export type WorkflowSource = 'manual' | 'assistant' | 'restore' | 'duplicate' | 'import';

export interface WorkflowRow {
  id: string;
  owner_id: number;
  name: string;
  description: string;
  current_version: number;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

export class WorkflowConflict extends Error {}

/** Workflow visible par cet utilisateur (le sien ; tous pour un administrateur), sinon erreur 404. */
export function getWorkflow(id: string, user: User): WorkflowRow {
  const w = one<WorkflowRow>('SELECT * FROM workflows WHERE id = ?', [id]);
  if (!w || (w.owner_id !== user.id && user.role !== 'admin')) throw new UserError('Workflow introuvable.', 404);
  return w;
}

/** Modifier ou exécuter : le propriétaire seulement. */
export function ownWorkflow(id: string, user: User): WorkflowRow {
  const w = getWorkflow(id, user);
  if (w.owner_id !== user.id) throw new UserError("Seul l'auteur de ce workflow peut le modifier ou l'exécuter.", 403);
  return w;
}

export function workflowPlan(id: string, version: number): Plan | null {
  const row = one<{ plan: string }>('SELECT plan FROM workflow_versions WHERE workflow_id = ? AND version = ?', [id, version]);
  if (!row) return null;
  const parsed = PlanSchema.safeParse(json.parse(row.plan, null));
  return parsed.success ? parsed.data : null;
}

/** archived : false (en cours, par défaut), true (archivés) ou 'all' (les deux). */
export function listWorkflows(ownerId: number, opts: { archived?: boolean | 'all' } = {}) {
  return all<WorkflowRow & { last_run_status: string | null; last_run_at: string | null; runs: number }>(
    `SELECT w.*,
            (SELECT status FROM workflow_runs r WHERE r.workflow_id = w.id ORDER BY r.id DESC LIMIT 1) AS last_run_status,
            (SELECT started_at FROM workflow_runs r WHERE r.workflow_id = w.id ORDER BY r.id DESC LIMIT 1) AS last_run_at,
            (SELECT COUNT(*) FROM workflow_runs r WHERE r.workflow_id = w.id) AS runs
       FROM workflows w
      WHERE w.owner_id = ? AND (? OR (w.archived_at IS NULL) = ?)
      ORDER BY w.updated_at DESC`,
    [ownerId, opts.archived === 'all' ? 1 : 0, opts.archived ? 0 : 1],
  );
}

export function workflowVersions(id: string) {
  return all<{ version: number; comment: string | null; source: string; created_at: string; author: string | null }>(
    `SELECT v.version, v.comment, v.source, v.created_at, u.display_name AS author
       FROM workflow_versions v LEFT JOIN users u ON u.id = v.created_by
      WHERE v.workflow_id = ? ORDER BY v.version DESC`,
    [id],
  );
}

export function createWorkflow(plan: Plan, user: User, opts: { comment?: string; source?: WorkflowSource } = {}): { id: string; version: number } {
  const id = randomBytes(9).toString('base64url');
  tx(() => {
    run('INSERT INTO workflows (id, owner_id, name, description, current_version) VALUES (?, ?, ?, ?, 1)', [id, user.id, plan.name, plan.description]);
    run('INSERT INTO workflow_versions (workflow_id, version, plan, comment, source, created_by) VALUES (?, 1, ?, ?, ?, ?)', [
      id,
      JSON.stringify(plan),
      opts.comment ?? null,
      opts.source ?? 'manual',
      user.id,
    ]);
  });
  return { id, version: 1 };
}

/** Nouvelle version ; refusée si quelqu'un a enregistré entre-temps (baseVersion). Sans changement, rien n'est créé. */
export function saveWorkflow(
  id: string,
  plan: Plan,
  user: User,
  opts: { baseVersion: number; comment?: string; source?: WorkflowSource },
): { version: number; changed: boolean } {
  return tx(() => {
    const w = ownWorkflow(id, user);
    if (w.current_version !== opts.baseVersion)
      throw new WorkflowConflict(`Le workflow a été modifié entre-temps (version ${w.current_version}). Rechargez-le avant d'enregistrer.`);
    const current = one<{ plan: string }>('SELECT plan FROM workflow_versions WHERE workflow_id = ? AND version = ?', [id, w.current_version]);
    if (current && current.plan === JSON.stringify(plan)) return { version: w.current_version, changed: false };
    const version = w.current_version + 1;
    run('INSERT INTO workflow_versions (workflow_id, version, plan, comment, source, created_by) VALUES (?, ?, ?, ?, ?, ?)', [
      id,
      version,
      JSON.stringify(plan),
      opts.comment ?? null,
      opts.source ?? 'manual',
      user.id,
    ]);
    run("UPDATE workflows SET current_version = ?, name = ?, description = ?, updated_at = datetime('now') WHERE id = ?", [version, plan.name, plan.description, id]);
    return { version, changed: true };
  });
}

export function setWorkflowArchived(id: string, user: User, archived: boolean): void {
  ownWorkflow(id, user);
  run(`UPDATE workflows SET archived_at = ${archived ? "datetime('now')" : 'NULL'}, updated_at = datetime('now') WHERE id = ?`, [id]);
}

/**
 * Copie d'un workflow (le sien, ou un workflow consulté par un administrateur) : la version courante du plan devient
 * la version 1 d'un nouveau workflow de cet utilisateur. Ni l'historique, ni les exécutions, ni la conversation ne suivent.
 * Les dossiers reliés ne sont repris que pour son propre workflow : un emplacement d'un autre agent reste à relier.
 */
export function duplicateWorkflow(id: string, user: User): { id: string; version: number; name: string; bindings: number } {
  const w = getWorkflow(id, user);
  const plan = workflowPlan(w.id, w.current_version);
  if (!plan) throw new UserError('Version introuvable.', 404);
  const name = copyName(plan.name, user.id);
  const r = createWorkflow({ ...plan, name }, user, { comment: `Copie de « ${plan.name} » (version ${w.current_version})`, source: 'duplicate' });
  {
    const bindings =
      w.owner_id === user.id
        ? Number(
            run(
              `INSERT INTO workflow_bindings (workflow_id, location_id, root_id, folder, updated_by)
               SELECT ?, location_id, root_id, folder, ? FROM workflow_bindings WHERE workflow_id = ?`,
              [r.id, user.id, w.id],
            ).changes,
          )
        : 0;
    return { ...r, name, bindings };
  }
}

/** « Nom (copie) », puis « Nom (copie 2) »… parmi les workflows de l'agent. */
function copyName(name: string, ownerId: number): string {
  const base = name.replace(/ \(copie(?: \d+)?\)$/, '').slice(0, 100);
  const taken = new Set(all<{ name: string }>('SELECT name FROM workflows WHERE owner_id = ?', [ownerId]).map((r) => r.name));
  for (let i = 1; ; i++) {
    const candidate = `${base} (copie${i > 1 ? ` ${i}` : ''})`;
    if (!taken.has(candidate)) return candidate;
  }
}

/**
 * Suppression définitive (l'auteur, ou un administrateur) : versions, exécutions et leur déroulé, conversation avec
 * l'assistant et ses pièces jointes, dossiers reliés. Refusée pendant une exécution ou un traitement de l'assistant. Les traces des appels
 * aux connecteurs (quotas, journal) sont conservées.
 */
export function deleteWorkflow(id: string, user: User): { name: string; versions: number; runs: number } {
  const w = getWorkflow(id, user);
  if (w.owner_id !== user.id && user.role !== 'admin') throw new UserError("Seul l'auteur de ce workflow peut le supprimer.", 403);
  const r = tx(() => {
    if (one('SELECT 1 FROM workflow_runs WHERE workflow_id = ? AND status = ? LIMIT 1', [id, 'running']))
      throw new UserError('Une exécution est en cours : arrêtez-la ou attendez sa fin avant de supprimer le workflow.', 409);
    if (one("SELECT 1 FROM workflow_assistant WHERE workflow_id = ? AND status <> 'idle'", [id]))
      throw new UserError("L'assistant travaille sur ce workflow : arrêtez-le ou attendez sa fin avant de le supprimer.", 409);
    const versions = one<{ n: number }>('SELECT COUNT(*) AS n FROM workflow_versions WHERE workflow_id = ?', [id])!.n;
    const runs = one<{ n: number }>('SELECT COUNT(*) AS n FROM workflow_runs WHERE workflow_id = ?', [id])!.n;
    run('DELETE FROM workflows WHERE id = ?', [id]); // le reste suit (ON DELETE CASCADE)
    return { name: w.name, versions, runs };
  });
  removeAttachmentFiles(id); // pièces jointes de la conversation
  return r;
}

/** Fichier d'export : le plan seul. Il ne contient aucun chemin ; les dossiers reliés et les exécutions restent dans la Forge. */
export const EXPORT_FORMAT = 'forge-workflow';
export function exportWorkflow(id: string, user: User, version?: number) {
  const w = getWorkflow(id, user);
  const v = version ?? w.current_version;
  const plan = workflowPlan(w.id, v);
  if (!plan) throw new UserError('Version introuvable.', 404);
  return { file: { format: EXPORT_FORMAT, formatVersion: 1, exportedAt: new Date().toISOString(), source: { version: v }, plan }, name: plan.name };
}

/** Fichier importé : un export de la Forge, ou un plan seul. */
export function importedPlan(raw: unknown): unknown {
  if (raw && typeof raw === 'object' && (raw as { format?: unknown }).format === EXPORT_FORMAT) return (raw as { plan?: unknown }).plan;
  return raw;
}
