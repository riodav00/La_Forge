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
import { configVersion, listConfigVersions } from '../core/configStore.ts';
import {
  connectorAvailability,
  ConnectorsDocSchema,
  currentConnectors,
  describeOperation,
  loadConnectorsFromDisk,
  OPERATION_REF,
  saveConnectors,
} from '../core/connectors.ts';
import { all, one } from '../core/db.ts';
import { secretsProviderInfo } from '../core/secrets.ts';
import { callOperation, ConnectorError, connectorStats, type CallContext } from '../connectors/gateway.ts';
import { UserError } from '../pipeline/orchestrator.ts';
import { requireAdmin, requireUser } from './common.ts';
import { usableTool, versionCapabilities } from './contextRoutes.ts';

const CallBody = z.object({
  operation: z.string().regex(OPERATION_REF),
  input: z.unknown().optional(),
  version: z.number().int().positive().optional(),
});

async function gatewayCall(ref: string, input: unknown, ctx: CallContext) {
  try {
    return await callOperation(ref, input, ctx);
  } catch (e) {
    if (e instanceof ConnectorError) throw new UserError(e.message, e.status);
    throw e;
  }
}

export function connectorRoutes(app: FastifyInstance) {
  /** Description des opérations (libellé, service, disponibilité), pour le panneau « Accès de cet outil ». */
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
    const { capabilities } = versionCapabilities(tool, body.version);
    const r = await gatewayCall(body.operation, body.input, { userId: user.id, toolId: tool.id, declared: capabilities.connectors });
    return { value: r.value };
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
    return { value: r.value };
  });

  // ---------------------------------------------------------------- Console de la DSI

  app.get('/api/admin/connectors', async (req) => {
    requireAdmin(req);
    const current = currentConnectors();
    const stats = connectorStats();
    const tools = all<{ id: string; name: string; content: string }>(
      `SELECT t.id, t.name, v.content FROM tools t JOIN tool_versions v ON v.tool_id = t.id AND v.version = t.current_version
        WHERE t.status IN ('published', 'quarantined') AND v.content LIKE '%"connectors":["%'`,
    ).map((t) => ({ id: t.id, name: t.name, operations: extractCapabilities(t.content).capabilities.connectors }));
    return {
      version: current.version,
      yaml: stringifyYaml(current.content, { lineWidth: 0 }),
      versions: listConfigVersions('connectors', 'default'),
      secrets: secretsProviderInfo(),
      connectors: current.content.connectors.map((c) => ({
        id: c.id,
        name: c.name,
        provider: c.provider,
        description: c.description,
        baseUrl: c.baseUrl,
        status: c.status,
        auth: c.auth.type,
        skills: c.skills ?? null,
        limits: c.limits,
        ...connectorAvailability(c),
        operations: c.operations.map((o) => {
          const ref = `${c.id}.${o.id}`;
          const s = stats.find((x) => x.connector === c.id && x.operation === o.id);
          return {
            ref,
            label: o.label,
            description: o.description,
            path: o.path,
            input: Object.entries(o.input).map(([name, f]) => ({ name, label: f.label, type: f.type, required: f.required })),
            pick: o.output.pick ?? null,
            fields: o.output.fields ?? [],
            withFolderData: o.withFolderData,
            example: o.example ?? {},
            calls30d: s?.calls ?? 0,
            errors30d: s?.errors ?? 0,
            users30d: s?.users ?? 0,
            lastCall: s?.last ?? null,
            tools: tools.filter((t) => t.operations.includes(ref)).map((t) => ({ id: t.id, name: t.name })),
          };
        }),
      })),
    };
  });

  app.get('/api/admin/connectors/versions/:v', async (req) => {
    requireAdmin(req);
    const v = Number((req.params as { v: string }).v);
    const content = v === 0 ? loadConnectorsFromDisk() : configVersion('connectors', 'default', v);
    if (!content) throw new UserError('Version introuvable', 404);
    return { version: v, yaml: stringifyYaml(content, { lineWidth: 0 }) };
  });

  app.put('/api/admin/connectors', async (req) => {
    const admin = requireAdmin(req);
    const body = z.object({ yaml: z.string().max(500_000), comment: z.string().max(300).optional() }).parse(req.body);
    let version: number;
    try {
      version = saveConnectors(parseYaml(body.yaml) ?? {}, admin.id, body.comment);
    } catch (e) {
      const issues = e instanceof z.ZodError ? e.issues.map((i) => `${i.path.join('.')} : ${i.message}`).join(' ; ') : (e as Error).message;
      throw new UserError(`Catalogue refusé : ${issues}`);
    }
    audit(admin.id, 'connectors.update', 'connectors', version, { comment: body.comment });
    return { version };
  });

  app.post('/api/admin/connectors/reset', async (req) => {
    const admin = requireAdmin(req);
    const version = saveConnectors(loadConnectorsFromDisk(), admin.id, 'Réinitialisation depuis le dépôt');
    audit(admin.id, 'connectors.reset', 'connectors', version);
    return { version };
  });

  /** Interrupteur d'urgence d'un connecteur : coupé pour tous les outils d'un coup (nouvelle version du catalogue). */
  app.put('/api/admin/connectors/:id/status', async (req) => {
    const admin = requireAdmin(req);
    const id = (req.params as { id: string }).id;
    const { status } = z.object({ status: z.enum(['active', 'disabled']) }).parse(req.body);
    const doc = ConnectorsDocSchema.parse(structuredClone(currentConnectors().content));
    const c = doc.connectors.find((x) => x.id === id);
    if (!c) throw new UserError('Connecteur introuvable', 404);
    c.status = status;
    const version = saveConnectors(doc, admin.id, `${c.name} : ${status === 'active' ? 'réactivé' : 'coupé'}`);
    audit(admin.id, status === 'active' ? 'connectors.enable' : 'connectors.disable', 'connector', id, { version });
    return { version, rescanAdvised: status === 'disabled' };
  });

  /** Essai d'une opération par l'administrateur (bouton « Tester ») : mêmes contrôles, sans outil. */
  app.post('/api/admin/connectors/test', async (req) => {
    const admin = requireAdmin(req);
    const body = z.object({ operation: z.string().regex(OPERATION_REF), input: z.unknown().optional() }).parse(req.body);
    const r = await gatewayCall(body.operation, body.input, { userId: admin.id, declared: null });
    audit(admin.id, 'connectors.test', 'connector', body.operation, { status: r.status, ms: r.durationMs });
    return { value: r.value, status: r.status, durationMs: r.durationMs, bytes: r.bytes };
  });
}
