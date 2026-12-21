/**
 * Connecteurs (ADR-001, phase 2) : appels des outils par la passerelle, description pour l'interface, console de la DSI.
 * Les opérations permises à un outil sont TOUJOURS relues côté serveur (version publiée ou essai en cours),
 * jamais prises dans la demande du navigateur.
 */
import type { FastifyInstance } from 'fastify';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';
import { audit } from '../core/audit.ts';
import { extractCapabilities } from '../core/capabilities.ts';
import {
  compareConnectors,
  connectorAvailability,
  ConnectorConflict,
  connectorRecord,
  connectorRecords,
  ConnectorDefinitionSchema,
  connectorVersion,
  connectorVersions,
  currentConnectors,
  deleteConnector,
  describeOperation,
  OPERATION_REF,
  saveConnector,
  setConnectorArchived,
  setConnectorStatus,
  type Connector,
  type ConnectorDeletion,
  type VersionSource,
} from '../core/connectors.ts';
import { all, one } from '../core/db.ts';
import { secretsProviderInfo } from '../core/secrets.ts';
import { analyzeDocumentation, buildConnector, deleteDraft, getDraft, listDrafts } from '../connectors/assistant.ts';
import { callOperation, ConnectorError, connectorStats, type CallContext, type CallResult } from '../connectors/gateway.ts';
import { forgetApplicationTokens } from '../connectors/oauth.ts';
import { UserError } from '../pipeline/orchestrator.ts';
import { planOperations, type Plan } from '../workflows/plan.ts';
import { requireAdmin, requireUser } from './common.ts';
import { usableCapabilities, usableTool } from './contextRoutes.ts';

const CallBody = z.object({
  operation: z.string().regex(OPERATION_REF),
  input: z.unknown().optional(),
  version: z.number().int().positive().optional(),
});

/** Identifiants réservés aux routes de la console. */
const RESERVED_IDS = new Set(['assistant', 'test', 'validate', 'nouveau']);

/** Outils publiés (ou en quarantaine) qui déclarent des opérations de connecteurs. */
function toolsUsingConnectors(): { id: string; name: string; operations: string[] }[] {
  return all<{ id: string; name: string; content: string }>(
    `SELECT t.id, t.name, v.content FROM tools t JOIN tool_versions v ON v.tool_id = t.id AND v.version = t.current_version
      WHERE t.status IN ('published', 'quarantined') AND v.content LIKE '%"connectors":["%'`,
  ).map((t) => ({ id: t.id, name: t.name, operations: extractCapabilities(t.content).capabilities.connectors }));
}

/**
 * Ce qui utilise encore un connecteur : outils publiés ou en quarantaine (version en vigueur) et workflows non archivés.
 * Bloquent sa suppression définitive : les outils publiés et les workflows. Un outil en quarantaine est déjà
 * inutilisable : il est seulement signalé.
 */
function connectorDependents(id: string) {
  const uses = (ops: string[]) => ops.some((o) => o.startsWith(`${id}.`));
  const tools = all<{ id: string; name: string; status: string; owner: string | null; content: string }>(
    `SELECT t.id, t.name, t.status, u.display_name AS owner, v.content FROM tools t
       JOIN tool_versions v ON v.tool_id = t.id AND v.version = t.current_version
       LEFT JOIN users u ON u.id = t.owner_id
      WHERE t.status IN ('published', 'quarantined') AND v.content LIKE ?`,
    [`%${id}.%`],
  )
    .filter((t) => uses(extractCapabilities(t.content).capabilities.connectors))
    .map((t) => ({ id: t.id, name: t.name, owner: t.owner, status: t.status as 'published' | 'quarantined' }));
  const workflows = all<{ id: string; name: string; owner: string | null; plan: string }>(
    `SELECT w.id, w.name, u.display_name AS owner, v.plan FROM workflows w
       JOIN workflow_versions v ON v.workflow_id = w.id AND v.version = w.current_version
       LEFT JOIN users u ON u.id = w.owner_id
      WHERE w.archived_at IS NULL AND v.plan LIKE ?`,
    [`%${id}.%`],
  )
    .filter((w) => {
      try {
        return uses(planOperations(JSON.parse(w.plan) as Plan));
      } catch {
        return true; // plan illisible : prudence, on le compte
      }
    })
    .map((w) => ({ id: w.id, name: w.name, owner: w.owner }));
  const blocking = tools.some((t) => t.status === 'published') || workflows.length > 0;
  return { tools, workflows, blocking };
}

/** Définition envoyée par la console : objet (formulaire) ou YAML (mode expert). */
function definitionOf(body: { connector?: unknown; yaml?: string }): unknown {
  if (body.yaml !== undefined) {
    try {
      return parseYaml(body.yaml) ?? {};
    } catch (e) {
      throw new UserError(`YAML invalide : ${(e as Error).message.split('\n')[0]}`);
    }
  }
  return body.connector;
}

function issues(e: unknown): string[] {
  if (e instanceof z.ZodError) return e.issues.map((i) => `${i.path.join('.') || 'connecteur'} : ${i.message}`);
  return [(e as Error).message];
}

export function parseDefinition(def: unknown): Connector {
  const r = ConnectorDefinitionSchema.safeParse(def);
  if (!r.success) throw new UserError(`Connecteur refusé : ${issues(r.error).join(' ; ')}`);
  return r.data;
}

/** Ce qu'une nouvelle définition change, et les outils publiés touchés par un changement qui peut les casser. */
function impactOf(before: Connector | null, after: Connector) {
  const diff = compareConnectors(before, after);
  const tools = toolsUsingConnectors();
  return {
    ...diff,
    operations: diff.operations.map((o) => ({
      ...o,
      tools: o.breaking.length ? tools.filter((t) => t.operations.includes(`${after.id}.${o.id}`)).map((t) => ({ id: t.id, name: t.name })) : [],
    })),
  };
}

function stripStatus(c: Connector): Omit<Connector, 'status'> {
  const { status: _s, ...rest } = c;
  return rest;
}

async function gatewayCall(ref: string, input: unknown, ctx: CallContext) {
  try {
    return await callOperation(ref, input, ctx);
  } catch (e) {
    if (e instanceof ConnectorError) {
      // Essai de la console : l'administrateur se connecte depuis la console, pas depuis la zone d'accès d'un outil.
      const message = ctx.test && e.code === 'consent_required' ? `${e.message.replace(/ : utilisez .*$/, '')} : connectez-vous avec votre compte (« Me connecter pour essayer »), puis relancez l'essai.` : e.message;
      throw new UserError(message, e.status, e.code);
    }
    throw e;
  }
}

/** Réponse à un outil : la valeur, et le fichier contrôlé (ADR-005), en base 64, dont l'interface fait un objet File. */
function callReply(r: CallResult) {
  return { value: r.value, ...(r.file ? { file: { name: r.file.name, type: r.file.mime, size: r.file.size, data: r.file.data.toString('base64') } } : {}) };
}

export function connectorRoutes(app: FastifyInstance) {
  /** Description des opérations (libellé, service, disponibilité), pour le panneau « Accès et données ». */
  app.get('/api/connectors/describe', async (req) => {
    requireUser(req);
    const q = z.object({ ops: z.string().max(1000).default('') }).parse(req.query);
    const doc = currentConnectors().content;
    return q.ops
      .split(',')
      .filter((r) => OPERATION_REF.test(r))
      .slice(0, 20)
      .map((ref) => describeOperation(ref, doc) ?? { ref, connector: ref.split('.')[0], provider: '', label: ref, description: '', effect: 'read', available: false, reason: 'Opération absente du catalogue.' });
  });

  /** Appel depuis un outil publié : opérations lues dans la version servie. */
  app.post('/api/tools/:id/connectors/call', async (req) => {
    const user = requireUser(req);
    const tool = usableTool(req, user);
    const body = CallBody.parse(req.body);
    const { capabilities } = usableCapabilities(tool, user, body.version);
    const r = await gatewayCall(body.operation, body.input, { userId: user.id, toolId: tool.id, declared: capabilities.connectors });
    return callReply(r);
  });

  /** Appel pendant l'essai d'un outil en création : opérations lues dans l'essai final de la demande, réservé à son auteur. */
  app.post('/api/sessions/:id/connectors/call', async (req) => {
    const user = requireUser(req);
    const id = (req.params as { id: string }).id;
    const row = one<{ artifact: string | null }>(
      `SELECT a.artifact FROM gen_sessions s JOIN gen_attempts a ON a.id = s.final_attempt_id
        WHERE s.id = ? AND s.user_id = ? AND s.status = 'ready'`,
      [id, user.id],
    );
    if (!row?.artifact) throw new UserError('Essai introuvable', 404);
    const body = CallBody.parse(req.body);
    const { capabilities } = extractCapabilities(row.artifact);
    const r = await gatewayCall(body.operation, body.input, { userId: user.id, sessionId: id, declared: capabilities.connectors });
    return callReply(r);
  });

  // ---------------------------------------------------------------- Console de la DSI : catalogue

  /** Liste compacte du catalogue (recherche et filtres côté interface). */
  app.get('/api/admin/connectors', async (req) => {
    requireAdmin(req);
    const stats = connectorStats();
    const tools = toolsUsingConnectors();
    return {
      secrets: secretsProviderInfo(),
      connectors: connectorRecords({ archived: true }).map(({ connector: c, version, archived, updatedAt }) => {
        const s = stats.filter((x) => x.connector === c.id);
        return {
          id: c.id,
          name: c.name,
          provider: c.provider,
          description: c.description,
          apiVersion: c.apiVersion ?? null,
          version,
          status: c.status,
          archived,
          updatedAt,
          auth: c.auth.type,
          operations: c.operations.length,
          ...connectorAvailability(c),
          calls30d: s.reduce((n, x) => n + x.calls, 0),
          errors30d: s.reduce((n, x) => n + x.errors, 0),
          tools: tools.filter((t) => t.operations.some((o) => o.startsWith(`${c.id}.`))).length,
        };
      }),
    };
  });

  /** Fiche d'un connecteur : définition en vigueur, état, historique, usage par opération. */
  app.get('/api/admin/connectors/:id', async (req) => {
    requireAdmin(req);
    const id = (req.params as { id: string }).id;
    const rec = connectorRecord(id);
    if (!rec) throw new UserError('Connecteur introuvable', 404);
    const c = rec.connector;
    const stats = connectorStats();
    const tools = toolsUsingConnectors();
    return {
      connector: stripStatus(c),
      yaml: stringifyYaml(stripStatus(c), { lineWidth: 0 }),
      status: c.status,
      archived: rec.archived,
      version: rec.version,
      updatedAt: rec.updatedAt,
      ...connectorAvailability(c),
      testable: connectorAvailability(c, { test: true }),
      secrets: secretsProviderInfo(),
      versions: connectorVersions(id),
      usage: c.operations.map((o) => {
        const ref = `${c.id}.${o.id}`;
        const s = stats.find((x) => x.connector === c.id && x.operation === o.id);
        return {
          id: o.id,
          calls30d: s?.calls ?? 0,
          errors30d: s?.errors ?? 0,
          users30d: s?.users ?? 0,
          lastCall: s?.last ?? null,
          tools: tools.filter((t) => t.operations.includes(ref)).map((t) => ({ id: t.id, name: t.name })),
        };
      }),
    };
  });

  app.get('/api/admin/connectors/:id/versions/:v', async (req) => {
    requireAdmin(req);
    const { id, v } = req.params as { id: string; v: string };
    const c = connectorVersion(id, Number(v));
    if (!c) throw new UserError('Version introuvable', 404);
    return { version: Number(v), connector: stripStatus(c), yaml: stringifyYaml(stripStatus(c), { lineWidth: 0 }) };
  });

  const SaveBody = z.object({
    connector: z.unknown().optional(),
    yaml: z.string().max(200_000).optional(),
    comment: z.string().max(300).optional(),
    source: z.enum(['manual', 'assistant', 'expert']).default('manual'),
    baseVersion: z.number().int().positive().optional(),
    draftId: z.string().max(40).optional(),
  });

  /** Vérifie une définition sans l'enregistrer : problèmes, YAML équivalent, impact sur la version en vigueur. */
  app.post('/api/admin/connectors/validate', async (req) => {
    requireAdmin(req);
    const body = SaveBody.parse(req.body);
    const def = definitionOf(body);
    const r = ConnectorDefinitionSchema.safeParse(def);
    if (!r.success) return { ok: false, problems: issues(r.error) };
    const current = connectorRecord(r.data.id);
    return {
      ok: true,
      problems: [],
      connector: stripStatus(r.data),
      yaml: stringifyYaml(stripStatus(r.data), { lineWidth: 0 }),
      exists: Boolean(current),
      impact: current ? impactOf(current.connector, r.data) : null,
    };
  });

  /** Création (formulaire, assistant, YAML) : le connecteur est enregistré COUPÉ, à activer après essai. */
  app.post('/api/admin/connectors', async (req) => {
    const admin = requireAdmin(req);
    const body = SaveBody.parse(req.body);
    const c = parseDefinition(definitionOf(body));
    if (RESERVED_IDS.has(c.id)) throw new UserError(`Identifiant « ${c.id} » réservé : choisissez-en un autre.`);
    try {
      const r = saveConnector(c, admin.id, { comment: body.comment ?? 'Création', source: body.source, create: true });
      if (body.draftId) deleteDraft(body.draftId, admin.id);
      audit(admin.id, 'connectors.create', 'connector', c.id, { version: r.version, source: body.source, apiVersion: c.apiVersion });
      return r;
    } catch (e) {
      if (e instanceof ConnectorConflict) throw new UserError(e.message, 409);
      throw e;
    }
  });

  /** Nouvelle version d'un connecteur existant. */
  app.put('/api/admin/connectors/:id', async (req) => {
    const admin = requireAdmin(req);
    const id = (req.params as { id: string }).id;
    const body = SaveBody.parse(req.body);
    const c = parseDefinition(definitionOf(body));
    if (c.id !== id) throw new UserError("L'identifiant d'un connecteur ne change pas (les outils l'utilisent) : créez plutôt un nouveau connecteur.");
    const before = connectorRecord(id);
    if (!before) throw new UserError('Connecteur introuvable', 404);
    try {
      const r = saveConnector(c, admin.id, { comment: body.comment, source: body.source, baseVersion: body.baseVersion });
      if (body.draftId) deleteDraft(body.draftId, admin.id);
      const impact = impactOf(before.connector, c);
      audit(admin.id, 'connectors.update', 'connector', id, { version: r.version, source: body.source, comment: body.comment, apiVersion: c.apiVersion });
      return { ...r, impact, rescanAdvised: impact.operations.some((o) => o.tools.length > 0) };
    } catch (e) {
      if (e instanceof ConnectorConflict) throw new UserError(e.message, 409);
      throw e;
    }
  });

  /** Retour à une version antérieure : nouvelle version identique à l'ancienne. */
  app.post('/api/admin/connectors/:id/restore', async (req) => {
    const admin = requireAdmin(req);
    const id = (req.params as { id: string }).id;
    const { version } = z.object({ version: z.number().int().positive() }).parse(req.body);
    const old = connectorVersion(id, version);
    const before = connectorRecord(id);
    if (!old || !before) throw new UserError('Version introuvable', 404);
    const r = saveConnector(old, admin.id, { comment: `Retour à la version ${version}`, source: 'restore' });
    const impact = impactOf(before.connector, old);
    audit(admin.id, 'connectors.restore', 'connector', id, { version: r.version, from: version });
    return { ...r, impact, rescanAdvised: impact.operations.some((o) => o.tools.length > 0) };
  });

  /** Interrupteur d'urgence : coupé pour tous les outils d'un coup (sans nouvelle version de la définition). */
  app.put('/api/admin/connectors/:id/status', async (req) => {
    const admin = requireAdmin(req);
    const id = (req.params as { id: string }).id;
    const { status } = z.object({ status: z.enum(['active', 'disabled']) }).parse(req.body);
    const rec = connectorRecord(id);
    if (!rec) throw new UserError('Connecteur introuvable', 404);
    if (rec.archived && status === 'active') throw new UserError("Connecteur retiré du catalogue : remettez-le d'abord au catalogue.");
    setConnectorStatus(id, status);
    audit(admin.id, status === 'active' ? 'connectors.enable' : 'connectors.disable', 'connector', id);
    return { status, rescanAdvised: status === 'disabled' };
  });

  /** Retrait du catalogue (restaurable) ou remise au catalogue (coupé, à réactiver). */
  app.put('/api/admin/connectors/:id/archived', async (req) => {
    const admin = requireAdmin(req);
    const id = (req.params as { id: string }).id;
    const { archived } = z.object({ archived: z.boolean() }).parse(req.body);
    if (!setConnectorArchived(id, archived)) throw new UserError('Connecteur introuvable', 404);
    audit(admin.id, archived ? 'connectors.archive' : 'connectors.unarchive', 'connector', id);
    return { archived, rescanAdvised: archived };
  });

  /** Outils et workflows qui utilisent encore ce connecteur (préalables à sa suppression définitive). */
  app.get('/api/admin/connectors/:id/dependents', async (req) => {
    requireAdmin(req);
    const id = (req.params as { id: string }).id;
    if (!connectorRecord(id)) throw new UserError('Connecteur introuvable', 404);
    return connectorDependents(id);
  });

  /**
   * Suppression définitive d'un connecteur retiré du catalogue (irréversible ; l'audit en garde la trace).
   * Refusée tant qu'un outil publié ou un workflow non archivé l'utilise.
   */
  app.delete('/api/admin/connectors/:id', async (req) => {
    const admin = requireAdmin(req);
    const id = (req.params as { id: string }).id;
    if (connectorRecord(id)) {
      const dep = connectorDependents(id);
      if (dep.blocking) {
        const names = [
          ...dep.tools.filter((t) => t.status === 'published').map((t) => `outil « ${t.name} »`),
          ...dep.workflows.map((w) => `workflow « ${w.name} »`),
        ];
        throw new UserError(
          `Suppression impossible : ce connecteur est encore utilisé par ${names.slice(0, 5).join(', ')}${names.length > 5 ? ` et ${names.length - 5} autre(s)` : ''}. ` +
            'Lancez le rescan (les outils publiés passent en quarantaine) et faites modifier ou archiver les workflows concernés.',
          409,
          'in_use',
        );
      }
    }
    let r: ConnectorDeletion | null;
    try {
      r = deleteConnector(id);
    } catch (e) {
      if (e instanceof ConnectorConflict) throw new UserError(e.message, 409);
      throw e;
    }
    if (!r) throw new UserError('Connecteur introuvable', 404);
    forgetApplicationTokens(id);
    const tools = toolsUsingConnectors().filter((t) => t.operations.some((o) => o.startsWith(`${id}.`)));
    audit(admin.id, 'connectors.delete', 'connector', id, { ...r, quarantinedTools: tools.map((t) => t.id) });
    return { ...r, tools: tools.map((t) => ({ id: t.id, name: t.name })) };
  });

  /**
   * Essai d'une opération par l'administrateur (bouton « Tester ») : mêmes contrôles qu'un outil, sans outil.
   * Avec « connector » : essai d'une définition pas encore enregistrée (assistant, formulaire en cours de modification).
   */
  app.post('/api/admin/connectors/test', async (req) => {
    const admin = requireAdmin(req);
    const body = z.object({ operation: z.string().regex(OPERATION_REF), input: z.unknown().optional(), connector: z.unknown().optional() }).parse(req.body);
    const draft = body.connector !== undefined ? parseDefinition(body.connector) : undefined;
    if (draft && body.operation.split('.')[0] !== draft.id) throw new UserError('Opération étrangère à la définition essayée.');
    const r = await gatewayCall(body.operation, body.input, { userId: admin.id, declared: null, test: { connector: draft } });
    audit(admin.id, 'connectors.test', 'connector', body.operation, { status: r.status, ms: r.durationMs, draft: Boolean(draft) });
    // Essai de la console : description du fichier reconnu, pas son contenu.
    return { value: r.value, status: r.status, durationMs: r.durationMs, bytes: r.bytes, ...(r.file ? { file: { name: r.file.name, type: r.file.mime, size: r.file.size } } : {}) };
  });

  // ---------------------------------------------------------------- Console de la DSI : assistant IA

  app.get('/api/admin/connector-assistant', async (req) => listDrafts(requireAdmin(req).id));

  /** Analyse d'une documentation (lien, fichier ou texte) ; « connectorId » : mise à jour d'un connecteur existant. */
  app.post('/api/admin/connector-assistant', async (req) => {
    const admin = requireAdmin(req);
    const fields: Record<string, string> = {};
    let file: { name: string; data: Buffer } | undefined;
    if (req.isMultipart()) {
      for await (const part of req.parts()) {
        if (part.type === 'file') {
          const data = await part.toBuffer();
          if (part.filename && !file) file = { name: part.filename, data };
        } else fields[part.fieldname] = String(part.value);
      }
    } else Object.assign(fields, z.record(z.string(), z.string()).parse(req.body ?? {}));
    const url = fields.url?.trim() || undefined;
    const text = fields.text?.trim() || undefined;
    if ([url, file, text].filter(Boolean).length !== 1) throw new UserError('Fournissez un seul élément : un lien, un fichier ou un texte.');
    const draft = await analyzeDocumentation({ url, file, text }, admin.id, fields.connectorId || undefined);
    audit(admin.id, 'connectors.assistant.analyze', 'connector', fields.connectorId || draft.inventory.connector.id, {
      source: draft.sourceLabel,
      kind: draft.sourceKind,
      operations: draft.inventory.operations.length,
    });
    return draft;
  });

  app.get('/api/admin/connector-assistant/:id', async (req) => getDraft((req.params as { id: string }).id, requireAdmin(req).id));

  app.post('/api/admin/connector-assistant/:id/build', async (req) => {
    const admin = requireAdmin(req);
    const id = (req.params as { id: string }).id;
    const body = z
      .object({
        operations: z.array(z.string().max(300)).max(200),
        answers: z.record(z.string(), z.string().max(2000)).optional(),
        instructions: z.string().max(4000).optional(),
      })
      .parse(req.body);
    const draft = await buildConnector(id, admin.id, body);
    audit(admin.id, 'connectors.assistant.build', 'connector', draft.inventory.connector.id, { operations: body.operations.length, problems: draft.proposal?.problems.length ?? 0 });
    return draft;
  });

  app.delete('/api/admin/connector-assistant/:id', async (req) => {
    deleteDraft((req.params as { id: string }).id, requireAdmin(req).id);
    return { ok: true };
  });
}
