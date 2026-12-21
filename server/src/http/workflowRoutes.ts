/**
 * Workflows (ADR-002) : conception, vérification, versions et exécutions à la demande, pour l'agent connecté.
 * Pas encore de planification ni de déclencheur : l'exécution se lance depuis la Forge (Rundeck viendra ensuite).
 */
import { connectorQuota } from '../connectors/gateway.ts';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { SampleFile } from '../modules/types.ts';
import { removeAttachment } from '../workflows/attachments.ts';
import { getUsageSettings, runEquivalent, workflowsUsage, workflowUsage, type WorkflowUsage } from '../usage/usage.ts';
import type { RunRow } from '../workflows/runs.ts';
import { one } from '../core/db.ts';

/** Résumé pour « Mes outils » (comme pour un outil : fabrication, utilisations sans IA, économie). */
function summaryOf(u: WorkflowUsage) {
  return { tokens: u.creation.tokens, costUsd: u.creation.costUsd, estimated: u.creation.estimated, runs: u.runs, saved: u.saved };
}

/**
 * Ce qu'aurait demandé à une IA cette exécution réussie (le plan exécuté, les données lues et produites). Seule une
 * exécution réelle compte dans le bilan ; pour une simulation, c'est ce qu'elle éviterait en réel.
 */
function runAiEquivalent(r: RunRow) {
  if (r.status !== 'success') return null;
  const planChars = one<{ n: number }>('SELECT length(plan) AS n FROM workflow_versions WHERE workflow_id = ? AND version = ?', [r.workflow_id, r.version])?.n ?? 0;
  return { counted: r.mode === 'real', measure: runEquivalent(r.workflow_id, planChars, r.data_in_chars, r.data_out_chars) };
}
import { z } from 'zod';
import { audit } from '../core/audit.ts';
import { connectorAvailability, connectorUsableBy, currentConnectors, fileTypesText } from '../core/connectors.ts';
import { UserError } from '../pipeline/orchestrator.ts';
import { CALC } from '../workflows/calc.ts';
import { AGGREGATES, FILE_FORMATS, FORMAT_READ_EXTENSIONS, FORMAT_WRITE_EXTENSIONS, WRITE_EXTENSIONS } from '../workflows/plan.ts';
import { cancelRun, getRun, countRuns, listRuns, runDetail, runSummary, startRun } from '../workflows/runs.ts';
import { configVersion } from '../core/configStore.ts';
import { DEFAULTS, initialWorkflowSettings, saveWorkflowSettings, workflowSettings, workflowSettingsVersion } from '../workflows/settings.ts';
import {
  createWorkflow,
  deleteWorkflow,
  duplicateWorkflow,
  exportWorkflow,
  importedPlan,
  getWorkflow,
  listWorkflows,
  ownWorkflow,
  saveWorkflow,
  setWorkflowArchived,
  WorkflowConflict,
  workflowPlan,
  workflowVersions,
} from '../workflows/store.ts';
import { verifyRaw } from '../workflows/verify.ts';
import { workflowConnections } from '../workflows/connections.ts';
import { toolStoresFor } from '../workflows/toolStores.ts';
import { workflowAgents } from '../workflows/agentStep.ts';
import { DOCUMENT_TYPES } from '../studio/runtime.ts';
import { platformCapabilities } from '../core/capabilities.ts';
import { assistantActivity, assistantState, confirmScenario, createFromDescription, noteRestore, resumeAssistant, sendAssistantMessage, stopAssistant } from '../workflows/assistant.ts';
import { requireAdmin, requireUser } from './common.ts';
import { bindLocation, deleteFileRoot, fileRoot, fileRoots, rootReachable, rootsFor, rootUsage, saveFileRoot, workflowBindings } from '../workflows/files.ts';
import { assertNotSolutionOwned } from '../core/solutionGuard.ts';

const SaveBody = z.object({
  plan: z.unknown(),
  comment: z.string().max(500).optional(),
  baseVersion: z.number().int().positive().optional(),
});

const RunBody = z.object({
  mode: z.enum(['simulation', 'real']).default('simulation'),
  /** L'exécution réelle demande une confirmation explicite de l'agent. */
  confirm: z.boolean().optional(),
  inputs: z.record(z.string(), z.unknown()).optional(),
  version: z.number().int().positive().optional(),
});

/** Un plan reçu du navigateur : il doit avoir la forme attendue pour être enregistré (même incomplet). */
function parsePlan(raw: unknown) {
  const { plan, verification } = verifyRaw(raw);
  if (!plan) throw Object.assign(new UserError(`Plan invalide : ${verification.issues.map((i) => i.message).slice(0, 3).join(' ; ')}`, 400), { verification });
  return { plan, verification };
}

export function workflowRoutes(app: FastifyInstance) {
  /** Ce que l'éditeur peut proposer : opérations des connecteurs ouverts aux workflows, réglages utiles. */
  app.get('/api/workflows/catalog', async (req) => {
    const user = requireUser(req);
    const s = workflowSettings();
    const open = currentConnectors().content.connectors.filter((c) => connectorUsableBy(c, 'workflows'));
    // Quotas de l'agent par connecteur (fiche du connecteur) : une exécution ne peut pas aller au-delà.
    const quotas = open.map((c) => connectorQuota(c, user.id));
    const operations = open
      .flatMap((c) => {
        const a = connectorAvailability(c);
        return c.operations.map((o) => ({
          ref: `${c.id}.${o.id}`,
          connectorId: c.id,
          connector: c.name,
          provider: c.provider,
          serviceTypes: c.serviceTypes ?? [],
          label: o.label,
          description: o.description,
          effect: o.effect,
          input: o.input,
          fields: o.output.fields ?? o.output.pick ?? [],
          file: o.output.file ? fileTypesText(o) : null,
          available: a.available,
          reason: a.reason,
          /** Réglages par défaut de l'appel (une carte peut les changer). */
          timeoutS: Math.round(c.timeoutMs / 1000),
          retries: c.retry.attempts,
        }));
      });
    // Briques de calcul et formats : la liste fermée que l'éditeur propose et que la vérification accepte.
    const calculations = Object.entries(CALC).map(([fn, d]) => ({ fn, label: d.label, group: d.group, args: d.args, min: d.min, max: d.max }));
    return {
      enabled: s.enabled,
      limits: { ...s.limits, maxSteps: s.maxSteps, maxDepth: s.maxDepth },
      quotas,
      operations,
      calculations,
      aggregates: AGGREGATES,
      // Espaces des outils que l'agent peut lire ou écrire (étapes « Lire / Écrire dans un espace d'outil »).
      stores: platformCapabilities().storage
        ? toolStoresFor(user).flatMap((t) =>
            t.stores.map((st) => ({
              tool: t.tool.id,
              toolName: t.tool.name,
              store: st.id,
              label: st.label,
              type: st.type,
              scope: st.scope,
              accept: st.accept ?? [],
              canWrite: t.canWrite(st),
            })),
          )
        : [],
      formats: FILE_FORMATS.map((f) => ({ format: f, read: FORMAT_READ_EXTENSIONS[f] ?? null, write: FORMAT_WRITE_EXTENSIONS[f] })),
      // Agents IA du Studio qu'un workflow de l'agent peut solliciter (résultat structuré), et documents qu'ils lisent.
      agents: workflowAgents(user),
      agentDocuments: Object.keys(DOCUMENT_TYPES),
    };
  });

  /** Connexions demandées par un plan (affiché, enregistré ou non) : à faire avant de lancer. */
  app.post('/api/workflows/connections', async (req) => {
    const user = requireUser(req);
    const body = z.object({ plan: z.unknown() }).parse(req.body);
    const { plan } = verifyRaw(body.plan);
    return plan ? workflowConnections(plan, user) : [];
  });

  app.post('/api/workflows/verify', async (req) => {
    requireUser(req);
    const body = z.object({ plan: z.unknown() }).parse(req.body);
    return verifyRaw(body.plan).verification;
  });

  app.get('/api/workflows', async (req) => {
    const user = requireUser(req);
    const q = (req.query as { archived?: string }).archived;
    const archived = q === 'all' ? ('all' as const) : q === '1';
    const list = listWorkflows(user.id, { archived });
    const usage = workflowsUsage(list.map((w) => w.id));
    return {
      workflows: list.map((w) => ({
        id: w.id,
        name: w.name,
        description: w.description,
        version: w.current_version,
        archived: Boolean(w.archived_at),
        updatedAt: w.updated_at,
        runs: w.runs,
        lastRun: w.last_run_status ? { status: w.last_run_status, at: w.last_run_at } : null,
        usage: summaryOf(usage.get(w.id)!),
      })),
    };
  });

  app.post('/api/workflows', async (req) => {
    const user = requireUser(req);
    const body = SaveBody.parse(req.body);
    const { plan, verification } = parsePlan(body.plan);
    const r = createWorkflow(plan, user, { comment: body.comment });
    audit(user.id, 'workflow.create', 'workflow', r.id, { version: 1 });
    return { ...r, verification };
  });

  app.get('/api/workflows/:id', async (req) => {
    const user = requireUser(req);
    const w = getWorkflow((req.params as { id: string }).id, user);
    const version = Number((req.query as { version?: string }).version) || w.current_version;
    const plan = workflowPlan(w.id, version);
    if (!plan) throw new UserError('Version introuvable.', 404);
    return {
      id: w.id,
      name: w.name,
      version,
      currentVersion: w.current_version,
      archived: Boolean(w.archived_at),
      editable: w.owner_id === user.id,
      deletable: w.owner_id === user.id || user.role === 'admin',
      plan,
      verification: verifyRaw(plan).verification,
      bindings: workflowBindings(w.id, plan, w.owner_id),
      // Connexions personnelles demandées à qui lance (services du workflow et de ses agents).
      connections: workflowConnections(plan, user),
      versions: workflowVersions(w.id),
      runs: listRuns(w.id, 20),
      runCount: countRuns(w.id),
    };
  });

  app.put('/api/workflows/:id', async (req, reply) => {
    const user = requireUser(req);
    const id = (req.params as { id: string }).id;
    const body = SaveBody.extend({ baseVersion: z.number().int().positive() }).parse(req.body);
    assertNotSolutionOwned('workflow', id);
    const { plan, verification } = parsePlan(body.plan);
    try {
      const r = saveWorkflow(id, plan, user, { baseVersion: body.baseVersion, comment: body.comment });
      if (r.changed) audit(user.id, 'workflow.update', 'workflow', id, { version: r.version });
      return { id, ...r, verification };
    } catch (e) {
      if (e instanceof WorkflowConflict) return reply.status(409).send({ error: e.message });
      throw e;
    }
  });

  // ---------------------------------------------------------------- Assistant IA (conversation)

  /** Message et pièces jointes : JSON {message}, ou formulaire (champ message, fichiers). */
  async function messageAndFiles(req: FastifyRequest): Promise<{ message: string; files: SampleFile[]; diagnose?: boolean }> {
    if (!req.isMultipart()) return { ...z.object({ message: z.string().max(4000), diagnose: z.boolean().optional() }).parse(req.body), files: [] };
    let message = '';
    const files: SampleFile[] = [];
    for await (const part of req.parts()) {
      if (part.type === 'file') {
        const data = await part.toBuffer();
        if (part.filename) files.push({ name: part.filename, data });
      } else if (part.fieldname === 'message') message = String(part.value);
    }
    return { message: message.slice(0, 4000), files };
  }

  /** Nouveau workflow décrit en une phrase (et ses fichiers d'exemple) : l'assistant propose le premier plan. */
  app.post('/api/workflows/assistant', async (req) => {
    const user = requireUser(req);
    const { message, files } = await messageAndFiles(req);
    return { id: createFromDescription(user, message, files) };
  });

  /** Activité de l'assistant sur les workflows de l'agent (indicateur d'activité, notifications). */
  app.get('/api/workflows/assistant/activity', async (req) => assistantActivity(requireUser(req).id));

  app.get('/api/workflows/:id/assistant', async (req) => {
    const user = requireUser(req);
    const w = getWorkflow((req.params as { id: string }).id, user);
    return { ...assistantState(w.id), currentVersion: w.current_version };
  });

  app.post('/api/workflows/:id/assistant', async (req) => {
    const user = requireUser(req);
    const id = (req.params as { id: string }).id;
    const { message, files, diagnose } = await messageAndFiles(req);
    sendAssistantMessage(id, user, message, files, { diagnose });
    return assistantState(id);
  });

  /** Retirer une pièce jointe : elle n'est plus transmise à l'IA. */
  app.delete('/api/workflows/:id/attachments/:attachmentId', async (req) => {
    const user = requireUser(req);
    const { id, attachmentId } = req.params as { id: string; attachmentId: string };
    ownWorkflow(id, user);
    if (assistantState(id).working) throw new UserError("Patientez : l'assistant travaille sur ce workflow.", 409);
    const name = removeAttachment(id, Number(attachmentId));
    audit(user.id, 'workflow.attachment.remove', 'workflow', id, { name });
    return assistantState(id);
  });

  app.post('/api/workflows/:id/assistant/stop', async (req) => {
    const user = requireUser(req);
    const id = (req.params as { id: string }).id;
    stopAssistant(id, user);
    return assistantState(id);
  });

  /** Scénario validé : construction du plan (jusqu'à 3 essais, contrôles de cohérence et de sécurité). */
  app.post('/api/workflows/:id/assistant/confirm', async (req) => {
    const user = requireUser(req);
    const id = (req.params as { id: string }).id;
    confirmScenario(id, user);
    return assistantState(id);
  });

  /** Relance du traitement arrêté ou en échec. */
  app.post('/api/workflows/:id/assistant/resume', async (req) => {
    const user = requireUser(req);
    const id = (req.params as { id: string }).id;
    resumeAssistant(id, user);
    return assistantState(id);
  });

  app.post('/api/workflows/:id/restore', async (req) => {
    const user = requireUser(req);
    const id = (req.params as { id: string }).id;
    const body = z.object({ version: z.number().int().positive() }).parse(req.body);
    const w = ownWorkflow(id, user);
    assertNotSolutionOwned('workflow', id);
    const plan = workflowPlan(id, body.version);
    if (!plan) throw new UserError('Version introuvable.', 404);
    const r = saveWorkflow(id, plan, user, { baseVersion: w.current_version, comment: `Retour à la version ${body.version}`, source: 'restore' });
    audit(user.id, 'workflow.restore', 'workflow', id, { from: body.version, version: r.version });
    if (r.changed) noteRestore(id, body.version, r.version);
    return { id, ...r };
  });

  app.put('/api/workflows/:id/archived', async (req) => {
    const user = requireUser(req);
    const id = (req.params as { id: string }).id;
    const body = z.object({ archived: z.boolean() }).parse(req.body);
    setWorkflowArchived(id, user, body.archived);
    audit(user.id, body.archived ? 'workflow.archive' : 'workflow.unarchive', 'workflow', id);
    return { ok: true };
  });

  // ---------------------------------------------------------------- Opérations sur un workflow

  /** Copie : un nouveau workflow de l'agent, à partir de la version courante. */
  app.post('/api/workflows/:id/duplicate', async (req) => {
    const user = requireUser(req);
    const id = (req.params as { id: string }).id;
    const r = duplicateWorkflow(id, user);
    audit(user.id, 'workflow.duplicate', 'workflow', r.id, { from: id, bindings: r.bindings });
    return r;
  });

  app.delete('/api/workflows/:id', async (req) => {
    const user = requireUser(req);
    const id = (req.params as { id: string }).id;
    const r = deleteWorkflow(id, user);
    audit(user.id, 'workflow.delete', 'workflow', id, r);
    return { ok: true, ...r };
  });

  /** Le plan en fichier JSON (sans chemin ni donnée d'exécution), pour le garder ou le confier à un collègue. */
  app.get('/api/workflows/:id/export', async (req, reply) => {
    const user = requireUser(req);
    const id = (req.params as { id: string }).id;
    const v = Number((req.query as { version?: string }).version) || undefined;
    const { file, name } = exportWorkflow(id, user, v);
    audit(user.id, 'workflow.export', 'workflow', id, { version: file.source.version });
    const slug = name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'workflow';
    reply.header('content-type', 'application/json; charset=utf-8').header('content-disposition', `attachment; filename="${slug}.workflow.json"`);
    return JSON.stringify(file, null, 2);
  });

  /** Un fichier exporté (ou un plan seul) devient un nouveau workflow de l'agent, vérifié comme tout plan reçu. */
  app.post('/api/workflows/import', async (req) => {
    const user = requireUser(req);
    const body = z.object({ file: z.unknown() }).parse(req.body);
    const { plan, verification } = parsePlan(importedPlan(body.file));
    const r = createWorkflow(plan, user, { comment: 'Importé depuis un fichier', source: 'import' });
    audit(user.id, 'workflow.import', 'workflow', r.id, { version: 1 });
    return { ...r, verification };
  });

  // ---------------------------------------------------------------- Emplacements de fichiers

  /** Dossiers que l'agent peut relier aux emplacements de ses workflows. */
  app.get('/api/workflows/file-roots', async (req) => {
    const user = requireUser(req);
    return {
      roots: rootsFor(user.id).map((r) => ({ id: r.id, label: r.label, description: r.description, path: r.path, access: r.access, accept: r.accept })),
    };
  });

  app.put('/api/workflows/:id/bindings/:location', async (req) => {
    const user = requireUser(req);
    const { id, location } = req.params as { id: string; location: string };
    const body = z.object({ rootId: z.string().nullable(), folder: z.string().max(400).default('') }).parse(req.body);
    const w = ownWorkflow(id, user);
    const plan = workflowPlan(w.id, w.current_version);
    if (!plan) throw new UserError('Version introuvable.', 404);
    const binding = bindLocation(w.id, plan, user, location, body.rootId, body.folder);
    audit(user.id, 'workflow.bind', 'workflow', w.id, { location, rootId: body.rootId, folder: binding.folder });
    return binding;
  });

  // ---------------------------------------------------------------- Dossiers ouverts aux workflows (administration)

  const RootBody = z.object({
    label: z.string().trim().min(1).max(80),
    description: z.string().max(500).default(''),
    path: z.string().trim().min(2).max(500),
    access: z.enum(['read', 'write', 'read_write']),
    accept: z
      .array(z.string().trim().toLowerCase().regex(/^\.[a-z0-9]{1,8}$/, 'extension attendue sous la forme ".csv"'))
      .max(30)
      .nullable()
      .default(null),
    openToAll: z.boolean().default(false),
    enabled: z.boolean().default(true),
    users: z.array(z.number().int()).max(500).default([]),
    groups: z.array(z.number().int()).max(200).default([]),
  });

  // ---- Réglages des workflows (console, onglet « Workflows ») : versionnés, comme les autres réglages.
  app.get('/api/admin/workflow-settings', async (req) => {
    requireAdmin(req);
    const quotas = currentConnectors().content.connectors
      .filter((c) => connectorUsableBy(c, 'workflows'))
      .map((c) => ({ id: c.id, name: c.name, status: c.status, perUserPerDay: c.limits.perUserPerDay, perUserPerMinute: c.limits.perUserPerMinute }));
    return { settings: workflowSettings(), initial: initialWorkflowSettings(), defaults: DEFAULTS, ...workflowSettingsVersion(), quotas };
  });

  app.get('/api/admin/workflow-settings/versions/:v', async (req) => {
    requireAdmin(req);
    const v = Number((req.params as { v: string }).v);
    const content = configVersion('workflows', 'default', v);
    if (!content) throw new UserError('Version introuvable', 404);
    return { version: v, settings: content };
  });

  app.put('/api/admin/workflow-settings', async (req) => {
    const admin = requireAdmin(req);
    const body = z.object({ settings: z.unknown(), comment: z.string().max(300).optional() }).parse(req.body);
    const version = saveWorkflowSettings(body.settings, admin.id, body.comment);
    audit(admin.id, 'workflow.settings', 'settings', 'workflows', { version });
    return { version, settings: workflowSettings() };
  });

  app.get('/api/admin/file-roots', async (req) => {
    requireAdmin(req);
    const roots = await Promise.all(fileRoots().map(async (r) => ({ ...r, reachable: await rootReachable(r.path), usage: rootUsage(r.id) })));
    return { roots, writeExtensions: WRITE_EXTENSIONS };
  });

  app.post('/api/admin/file-roots', async (req) => {
    const admin = requireAdmin(req);
    const body = RootBody.extend({ id: z.string().regex(/^[a-z][a-z0-9-]{1,31}$/, 'identifiant en minuscules, sans espace (ex. "compta-entree")') }).parse(req.body);
    saveFileRoot(body, admin.id, true);
    audit(admin.id, 'fileroot.create', 'file_root', body.id, { path: body.path, access: body.access });
    return { root: fileRoot(body.id), reachable: await rootReachable(fileRoot(body.id)!.path) };
  });

  app.put('/api/admin/file-roots/:id', async (req) => {
    const admin = requireAdmin(req);
    const id = (req.params as { id: string }).id;
    const body = RootBody.parse(req.body);
    saveFileRoot({ ...body, id }, admin.id, false);
    audit(admin.id, 'fileroot.update', 'file_root', id, { path: body.path, access: body.access, enabled: body.enabled });
    return { root: fileRoot(id), reachable: await rootReachable(fileRoot(id)!.path) };
  });

  app.delete('/api/admin/file-roots/:id', async (req) => {
    const admin = requireAdmin(req);
    const id = (req.params as { id: string }).id;
    deleteFileRoot(id);
    audit(admin.id, 'fileroot.delete', 'file_root', id);
    return { ok: true };
  });

  // ---------------------------------------------------------------- Exécutions

  app.post('/api/workflows/:id/runs', async (req) => {
    const user = requireUser(req);
    const w = ownWorkflow((req.params as { id: string }).id, user);
    const body = RunBody.parse(req.body ?? {});
    if (body.mode === 'real' && body.confirm !== true)
      throw new UserError("L'exécution réelle doit être confirmée : elle peut modifier des données.", 400);
    const version = body.version ?? w.current_version;
    const plan = workflowPlan(w.id, version);
    if (!plan) throw new UserError('Version introuvable.', 404);
    const runId = startRun(w, version, plan, user, { mode: body.mode, inputs: body.inputs });
    return { runId };
  });

  app.get('/api/workflows/:id/runs', async (req) => {
    const user = requireUser(req);
    const w = getWorkflow((req.params as { id: string }).id, user);
    return { runs: listRuns(w.id) };
  });

  app.get('/api/workflow-runs/:runId', async (req) => {
    const user = requireUser(req);
    const r = getRun(Number((req.params as { runId: string }).runId));
    if (!r) throw new UserError('Exécution introuvable.', 404);
    getWorkflow(r.workflow_id, user);
    return { ...runDetail(r), aiEquivalent: runAiEquivalent(r) };
  });

  /** Bilan IA d'un workflow : coût de conception, exécutions réelles, IA évitée, économie nette. */
  app.get('/api/workflows/:id/usage', async (req) => {
    const user = requireUser(req);
    const w = getWorkflow((req.params as { id: string }).id, user);
    return { ...workflowUsage(w.id), settings: getUsageSettings() };
  });

  app.post('/api/workflow-runs/:runId/cancel', async (req) => {
    const user = requireUser(req);
    const r = getRun(Number((req.params as { runId: string }).runId));
    if (!r) throw new UserError('Exécution introuvable.', 404);
    ownWorkflow(r.workflow_id, user);
    const stopped = cancelRun(r.id);
    if (stopped) audit(user.id, 'workflow.cancel', 'workflow', r.workflow_id, { runId: r.id });
    return runSummary(getRun(r.id)!);
  });
}
