/**
 * Routes du Studio (ADR-003).
 *
 * - /api/studio/agents… : conception (liste, fiche, versions, score de confiance, partage) ;
 * - /api/studio/conversations… : conversation de l'utilisateur avec un agent (volet d'essai du Studio, composant de
 *   conversation d'une application). Personne d'autre que l'utilisateur ne lit sa conversation ;
 * - /api/tools/:id/agents/… et /api/sessions/:id/agents/… : appels d'une application (forge.agent), relus contre la
 *   déclaration de l'outil côté serveur ;
 * - /api/admin/studio : réglages de l'administration.
 */
import { extname } from 'node:path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { audit } from '../core/audit.ts';
import type { User } from '../core/auth.ts';
import { extractCapabilities } from '../core/capabilities.ts';
import { all, one, run } from '../core/db.ts';
import { agentUsage } from '../usage/usage.ts';
import { requireAdmin, requireUser } from '../http/common.ts';
import { usableCapabilities, usableTool } from '../http/contextRoutes.ts';
import { userLlmInfo } from '../llm/litellm.ts';
import { UserError } from '../pipeline/orchestrator.ts';
import { AgentSpecSchema, effectiveLimits, effectiveNative, verifySpec } from './spec.ts';
import type { SampleFile } from '../modules/types.ts';
import { agentDocView, regenerateAgentDocs, scheduleAgentDocs } from './docs.ts';
import { agentImpact, agentUsers } from './impact.ts';
import { addCase, attackTitlesFor, CaseInput, checksPassed, checkState, listCases, MAX_CASES, recheckPublished, removeAgentChecks, removeCase, startChecks } from './checks.ts';
import { confirmProposal, similarAgentChoice, createAgentDraft, draftForAgent, draftState, removeAgentDraftFiles, removeDraftFile, resumeDraft, sendDraftMessage, stopDraft } from './assistant.ts';
import { saveStudioSettings, studioSettings, StudioSettingsSchema, STUDIO_DEFAULTS } from './settings.ts';
import {
  agentSpec,
  agentVersions,
  canEditAgent,
  clearPending,
  createAgent,
  createConversation,
  deleteAgent,
  deleteConversation,
  editableAgent,
  getPending,
  listAgents,
  listConversations,
  listMessages,
  migrateStudio,
  ownConversation,
  saveAgent,
  setVisibility,
  usableAgent,
  type AgentRow,
  type ConversationRow,
} from './store.ts';
import { answerPending, beginTurn, checkPending, DOCUMENT_TYPES, forgetConversationFiles, MAX_FILE_BYTES, MAX_FILES, respond, runTask, stopTurn, type TurnInput } from './runtime.ts';
import { trustScore } from './trust.ts';
import { agentCatalog } from './design.ts';
import { forgeFunctions } from './tools.ts';
import { agentBrief, agentNeeds, needsOfTools } from './lookup.ts';
import { readOutput } from './outputs.ts';
import { assertNotSolutionOwned } from '../core/solutionGuard.ts';

function requireStudio() {
  if (!studioSettings().enabled) throw new UserError("Les agents IA ne sont pas ouverts par l'administration.", 403, 'studio_disabled');
}

function agentView(a: AgentRow & { owner?: string | null }, user: User) {
  const spec = agentSpec(a.id);
  const trust = trustScore(spec, { model: userLlmInfo(user.id).effectiveModel, audience: a.visibility });
  return {
    id: a.id,
    name: a.name,
    description: spec.description,
    usages: spec.usages,
    version: a.current_version,
    visibility: a.visibility,
    archived: Boolean(a.archived),
    owner: a.owner ?? null,
    mine: a.owner_id === user.id,
    canEdit: canEditAgent(a, user),
    updatedAt: a.updated_at,
    trust: { score: trust.score, level: trust.level },
    // Retiré du catalogue par le rejeu des contrôles : la raison, pour le concepteur.
    statusReason: canEditAgent(a, user) ? (a.status_reason ?? null) : null,
  };
}

/** Fichiers joints (multipart) et texte d'un message. */
async function messageInput(req: FastifyRequest): Promise<TurnInput> {
  if (!req.isMultipart()) {
    const body = z.object({ text: z.string().max(8000).default('') }).parse(req.body ?? {});
    return { text: body.text };
  }
  let text = '';
  const files: NonNullable<TurnInput['files']> = [];
  for await (const part of req.parts()) {
    if (part.type === 'file') {
      const data = await part.toBuffer();
      if (!part.filename) continue;
      const ext = extname(part.filename).toLowerCase();
      const mime = DOCUMENT_TYPES[ext];
      if (!mime) throw new UserError(`Le fichier « ${part.filename} » n'est pas accepté. Formats possibles : ${Object.keys(DOCUMENT_TYPES).join(', ')}.`);
      if (data.length > MAX_FILE_BYTES) throw new UserError(`Le fichier « ${part.filename} » dépasse ${MAX_FILE_BYTES / 1024 / 1024} Mo.`);
      if (files.length >= MAX_FILES) throw new UserError(`${MAX_FILES} fichiers au plus par message.`);
      files.push({ name: part.filename.slice(0, 120), mime, data });
    } else if (part.fieldname === 'text') text = String(part.value).slice(0, 8000);
  }
  return { text, files };
}

/**
 * Paramètres d'une tâche confiée par une application : JSON, ou multipart (paramètres « input » en JSON, version,
 * documents « file »). Les documents sont contrôlés comme ceux d'une conversation (types, taille, nombre).
 */
async function runInput(req: FastifyRequest): Promise<{ input: unknown; version?: number; files: NonNullable<TurnInput['files']> }> {
  if (!req.isMultipart()) {
    const b = z.object({ input: z.unknown(), version: z.number().int().optional() }).parse(req.body ?? {});
    return { input: b.input, version: b.version, files: [] };
  }
  let input: unknown = {};
  let version: number | undefined;
  const files: NonNullable<TurnInput['files']> = [];
  for await (const part of req.parts()) {
    if (part.type === 'file') {
      const data = await part.toBuffer();
      if (!part.filename) continue;
      const ext = extname(part.filename).toLowerCase();
      const mime = DOCUMENT_TYPES[ext];
      if (!mime) throw new UserError(`Le document « ${part.filename} » n'est pas accepté. Formats possibles : ${Object.keys(DOCUMENT_TYPES).join(', ')}.`);
      if (!data.length) throw new UserError(`Le document « ${part.filename} » est vide.`);
      if (data.length > MAX_FILE_BYTES) throw new UserError(`Le document « ${part.filename} » dépasse ${MAX_FILE_BYTES / 1024 / 1024} Mo.`, 413);
      if (files.length >= MAX_FILES) throw new UserError(`${MAX_FILES} documents au plus par demande.`);
      files.push({ name: part.filename.slice(0, 120), mime, data });
    } else if (part.fieldname === 'input') {
      try {
        input = JSON.parse(String(part.value));
      } catch {
        throw new UserError('Paramètres invalides (JSON attendu).');
      }
    } else if (part.fieldname === 'version' && /^\d+$/.test(String(part.value))) version = Number(part.value);
  }
  return { input, version, files };
}

/** Message et fichiers d'exemple de l'assistant de création (mêmes règles que les applications : contrôlés ensuite). */
async function designInput(req: FastifyRequest): Promise<{ message: string; files: SampleFile[] }> {
  if (!req.isMultipart()) return { message: z.object({ message: z.string().max(4000).default('') }).parse(req.body ?? {}).message, files: [] };
  let message = '';
  const files: SampleFile[] = [];
  for await (const part of req.parts()) {
    if (part.type === 'file') {
      const data = await part.toBuffer();
      if (part.filename) files.push({ name: part.filename, data });
    } else if (part.fieldname === 'message') message = String(part.value).slice(0, 4000);
  }
  return { message, files };
}

/**
 * Résultat structuré : une demande unique (paramètres et documents), un objet JSON de la forme de la fiche en retour.
 * Appelé par une application (forge.agent(id).run) ou par l'essai du Studio.
 */
/** Vue d'une conversation : messages lisibles (les résultats d'outils restent résumés), confirmation en attente. */
export function conversationView(c: ConversationRow, user: User) {
  const a = usableAgent(c.agent_id, user);
  const spec = agentSpec(c.agent_id, c.agent_version);
  const pending = getPending(c.id);
  return {
    id: c.id,
    agent: { id: a.id, name: spec.name, welcome: spec.welcome ?? null, starters: spec.starters, usages: spec.usages, documents: effectiveNative(spec).documents, version: c.agent_version },
    status: c.status,
    turns: c.turns,
    maxTurns: effectiveLimits(spec).maxTurnsPerConversation,
    title: c.title,
    messages: listMessages(c.id).map((m) =>
      m.role === 'tool'
        ? { id: m.id, at: m.at, role: 'tool' as const, label: m.label, ok: m.ok, write: Boolean(m.write), confirmed: m.confirmed ?? null }
        : m,
    ),
    pending: pending ? { id: pending.id, label: pending.label, summary: pending.summary } : null,
  };
}

/** Lance la réponse de l'agent en arrière-plan (l'interface relit la conversation). */
function background(c: ConversationRow, user: User, work: () => Promise<unknown>) {
  void work().catch((e) => {
    console.error('[studio]', c.id, e);
  });
}

/** Agents qu'une application déclare (lu côté serveur dans la version servie). */
function declaredAgents(html: string | null | undefined): string[] {
  if (!html) return [];
  return extractCapabilities(html).capabilities.agents ?? [];
}

export function studioRoutes(app: FastifyInstance) {
  // ---------------------------------------------------------------- Conception
  app.get('/api/studio/status', async (req) => {
    requireUser(req);
    const s = studioSettings();
    return { enabled: s.enabled };
  });

  app.get('/api/studio/agents', async (req) => {
    const user = requireUser(req);
    requireStudio();
    const q = z.object({ archived: z.coerce.boolean().optional() }).parse(req.query);
    return { agents: listAgents(user, { archived: q.archived }).map((a) => agentView(a, user)) };
  });

  /** Ce que l'éditeur peut proposer : opérations ouvertes aux agents, espaces accessibles, outils natifs permis. */
  app.get('/api/studio/catalog', async (req) => {
    const user = requireUser(req);
    requireStudio();
    return agentCatalog(user);
  });

  app.post('/api/studio/agents', async (req) => {
    const user = requireUser(req);
    requireStudio();
    const body = z.object({ spec: z.unknown() }).parse(req.body);
    const spec = AgentSpecSchema.parse(body.spec);
    const id = createAgent(user, spec);
    scheduleAgentDocs(id, 1, user.id);
    audit(user.id, 'agent.create', 'agent', id);
    return { id };
  });

  app.get('/api/studio/agents/:id', async (req) => {
    const user = requireUser(req);
    requireStudio();
    const a = usableAgent((req.params as { id: string }).id, user);
    const q = z.object({ version: z.coerce.number().int().optional() }).parse(req.query);
    const spec = agentSpec(a.id, q.version);
    const owner = one<User>('SELECT id, username, display_name, role FROM users WHERE id = ?', [a.owner_id]);
    const canEdit = canEditAgent(a, user);
    return {
      ...agentView(a, user),
      // Les consignes et les outils ne sont montrés qu'au concepteur (et à l'administration).
      spec: canEdit ? spec : { name: spec.name, description: spec.description, usages: spec.usages, welcome: spec.welcome, starters: spec.starters, output: spec.output },
      issues: canEdit && owner ? verifySpec(spec, owner) : [],
      trust: trustScore(spec, { model: userLlmInfo(user.id).effectiveModel, audience: a.visibility }),
      functions: canEdit ? forgeFunctions(spec.tools).map((f) => ({ name: f.name, label: f.label, write: f.write })) : [],
      versions: canEdit ? agentVersions(a.id) : [],
      shares: canEdit ? all<{ user_id: number | null; group_id: number | null }>('SELECT user_id, group_id FROM agent_shares WHERE agent_id = ?', [a.id]) : [],
      // Publication au catalogue : contrôles de la version en vigueur passés (si l'administration les exige).
      checks: canEdit ? { required: studioSettings().requireChecks, passed: checksPassed(a.id) } : null,
    };
  });

  /**
   * Accès et données de l'agent, pour le panneau de l'essai : services appelés (et ceux qui demandent la connexion
   * personnelle de l'utilisateur), espaces de stockage des applications. Les connexions se gèrent comme pour un outil.
   */
  app.get('/api/studio/agents/:id/access', async (req) => {
    const user = requireUser(req);
    requireStudio();
    const a = usableAgent((req.params as { id: string }).id, user);
    return needsOfTools(agentSpec(a.id).tools);
  });

  // ---------------------------------------------------------------- Assistant de création (pleine page, en tâche de fond)

  /** Nouvel agent décrit en quelques mots, avec ses fichiers d'exemple : l'assistant l'analyse aussitôt. */
  app.post('/api/studio/assistant', async (req) => {
    const user = requireUser(req);
    requireStudio();
    const { message, files } = await designInput(req);
    return { id: createAgentDraft(user, message, files) };
  });

  /** Conversation de conception d'un agent existant (« Modifier en discutant »). */
  app.post('/api/studio/agents/:id/assistant', async (req) => {
    const user = requireUser(req);
    requireStudio();
    return { id: draftForAgent((req.params as { id: string }).id, user) };
  });

  app.get('/api/studio/assistant/:did', async (req) => {
    const user = requireUser(req);
    requireStudio();
    return draftState((req.params as { did: string }).did, user);
  });

  app.post('/api/studio/assistant/:did/messages', async (req) => {
    const user = requireUser(req);
    requireStudio();
    const did = (req.params as { did: string }).did;
    const { message, files } = await designInput(req);
    sendDraftMessage(did, user, message, files);
    return draftState(did, user);
  });

  /** Proposition validée : contrôles de sécurité de la Forge, puis création de l'agent ou de sa nouvelle version. */
  app.post('/api/studio/assistant/:did/confirm', async (req) => {
    const user = requireUser(req);
    requireStudio();
    const did = (req.params as { did: string }).did;
    confirmProposal(did, user);
    return draftState(did, user);
  });

  app.post('/api/studio/assistant/:did/resume', async (req) => {
    const user = requireUser(req);
    requireStudio();
    const did = (req.params as { did: string }).did;
    resumeDraft(did, user);
    return draftState(did, user);
  });

  app.post('/api/studio/assistant/:did/stop', async (req) => {
    const user = requireUser(req);
    requireStudio();
    const did = (req.params as { did: string }).did;
    stopDraft(did, user);
    return draftState(did, user);
  });

  /** Agents similaires : ouvert, documentation lue, ou « créer quand même » (le résultat mis de côté s'affiche). */
  app.post('/api/studio/assistant/:did/similar', async (req) => {
    const user = requireUser(req);
    requireStudio();
    const did = (req.params as { did: string }).did;
    const body = z.object({ choice: z.enum(['open', 'doc', 'dismiss']), agentId: z.string().max(40).optional() }).parse(req.body ?? {});
    similarAgentChoice(did, user, body.choice, body.agentId);
    return draftState(did, user);
  });

  /** Documentation fonctionnelle et fiche technico-fonctionnelle (la fiche : concepteur et administrateurs). */
  app.get('/api/studio/agents/:id/doc', async (req) => {
    const user = requireUser(req);
    requireStudio();
    const a = usableAgent((req.params as { id: string }).id, user);
    const v = agentDocView(a.id, a.current_version);
    return { ...v, spec: canEditAgent(a, user) ? v.spec : null, canEdit: canEditAgent(a, user) };
  });

  app.post('/api/studio/agents/:id/doc', async (req) => {
    const user = requireUser(req);
    requireStudio();
    const a = editableAgent((req.params as { id: string }).id, user);
    regenerateAgentDocs(a, user);
    return agentDocView(a.id, a.current_version);
  });

  app.delete('/api/studio/assistant/:did/files/:fid', async (req) => {
    const user = requireUser(req);
    requireStudio();
    const { did, fid } = req.params as { did: string; fid: string };
    removeDraftFile(did, user, Number(fid));
    return draftState(did, user);
  });

  /** Vérification et score sans enregistrement (éditeur, à chaque modification). */
  app.post('/api/studio/verify', async (req) => {
    const user = requireUser(req);
    requireStudio();
    const r = AgentSpecSchema.safeParse((req.body as { spec?: unknown })?.spec);
    if (!r.success) return { valid: false, issues: r.error.issues.map((i) => ({ level: 'error', message: `${i.path.join('.') || 'fiche'} : ${i.message}` })), trust: null };
    return { valid: true, issues: verifySpec(r.data, user), trust: trustScore(r.data, { model: userLlmInfo(user.id).effectiveModel }) };
  });

  /** Impact d'une fiche modifiée (sans l'enregistrer) : workflows et applications qui cesseraient de fonctionner. */
  app.post('/api/studio/agents/:id/impact', async (req) => {
    const user = requireUser(req);
    requireStudio();
    const a = editableAgent((req.params as { id: string }).id, user);
    const r = AgentSpecSchema.safeParse((req.body as { spec?: unknown })?.spec);
    if (!r.success) return { impact: null };
    return { impact: agentImpact(a.id, agentSpec(a.id), r.data) };
  });

  /** Ce qui utilise l'agent : workflows et applications publiées (onglet « Infos »). */
  app.get('/api/studio/agents/:id/users', async (req) => {
    const user = requireUser(req);
    requireStudio();
    const a = editableAgent((req.params as { id: string }).id, user);
    return agentUsers(a.id);
  });

  app.put('/api/studio/agents/:id', async (req, reply) => {
    const user = requireUser(req);
    requireStudio();
    const a = editableAgent((req.params as { id: string }).id, user);
    assertNotSolutionOwned('agent', a.id);
    const body = z
      .object({ spec: z.unknown(), baseVersion: z.number().int(), comment: z.string().max(200).optional(), confirmImpact: z.boolean().optional() })
      .parse(req.body);
    const spec = AgentSpecSchema.parse(body.spec);
    // Workflows et applications que la nouvelle fiche casserait : on le dit avant d'enregistrer.
    const impact = agentImpact(a.id, agentSpec(a.id), spec);
    if ((impact.breaking || impact.newAccess) && !body.confirmImpact)
      return reply.status(409).send({
        error: impact.breaking ? 'Cette modification casserait des workflows ou des applications qui utilisent l’agent.' : 'Cette modification donne de nouveaux accès à l’agent, hérités par les applications et workflows qui l’utilisent.',
        code: 'impact',
        impact,
      });
    const version = saveAgent(a, user, spec, body.baseVersion, body.comment);
    if (impact.breaking || impact.newAccess)
      audit(user.id, 'agent.impact-confirmed', 'agent', a.id, { version, workflows: impact.workflows.map((w) => w.id), tools: impact.tools.map((t) => t.id), newAccess: impact.newAccess ?? undefined });
    scheduleAgentDocs(a.id, version, user.id);
    audit(user.id, 'agent.update', 'agent', a.id, { version });
    return { version };
  });

  // ---------------------------------------------------------------- Contrôles avant publication (cas d'essai, attaques)

  /**
   * Ce que la Forge a masqué ou coupé avant l'agent, sur les 30 derniers jours, par service : pour que le concepteur
   * repère un service dont les résultats sont souvent amputés (liens inoffensifs à déclarer sûrs, par exemple).
   */
  /** Bilan IA de l'agent : conception, usage par canal (conversation, application, workflow, contrôles), 30 derniers jours. */
  app.get('/api/studio/agents/:id/usage', async (req) => {
    const user = requireUser(req);
    requireStudio();
    const a = editableAgent((req.params as { id: string }).id, user);
    return agentUsage(a.id);
  });

  app.get('/api/studio/agents/:id/masking', async (req) => {
    const user = requireUser(req);
    requireStudio();
    const a = editableAgent((req.params as { id: string }).id, user);
    const rows = all<{ service: string | null; n: number; masked: number | null; truncated: number | null; last: string }>(
      `SELECT json_extract(details, '$.service') AS service, COUNT(*) AS n, SUM(json_extract(details, '$.masked')) AS masked,
              SUM(CASE WHEN json_extract(details, '$.truncated') THEN 1 ELSE 0 END) AS truncated, MAX(at) AS last
         FROM audit_log WHERE action = 'agent.guard.input' AND target_id = ? AND at >= datetime('now', '-30 days')
        GROUP BY service ORDER BY masked DESC`,
      [a.id],
    );
    return {
      days: 30,
      services: rows.map((r) => ({ service: r.service ?? 'Outil', calls: r.n, masked: r.masked ?? 0, truncated: r.truncated ?? 0, last: r.last })),
    };
  });

  app.get('/api/studio/agents/:id/checks', async (req) => {
    const user = requireUser(req);
    requireStudio();
    const a = editableAgent((req.params as { id: string }).id, user);
    return { cases: listCases(a.id), maxCases: MAX_CASES, attacks: attackTitlesFor(agentSpec(a.id)), required: studioSettings().requireChecks, ...checkState(a.id) };
  });

  /** Nouveau cas : JSON, ou multipart (« case » en JSON, documents « file »). */
  app.post('/api/studio/agents/:id/cases', async (req) => {
    const user = requireUser(req);
    requireStudio();
    const a = editableAgent((req.params as { id: string }).id, user);
    let raw: unknown = req.body;
    const files: { name: string; data: Buffer }[] = [];
    if (req.isMultipart()) {
      raw = {};
      for await (const part of req.parts()) {
        if (part.type === 'file') {
          if (part.filename) files.push({ name: part.filename.slice(0, 120), data: await part.toBuffer() });
        } else if (part.fieldname === 'case') raw = JSON.parse(String(part.value));
      }
    }
    return { id: addCase(a, user, CaseInput.parse(raw), files) };
  });

  app.delete('/api/studio/agents/:id/cases/:case', async (req) => {
    const user = requireUser(req);
    requireStudio();
    const a = editableAgent((req.params as { id: string }).id, user);
    removeCase(a, user, (req.params as { case: string }).case);
    return { ok: true };
  });

  app.post('/api/studio/agents/:id/checks', async (req) => {
    const user = requireUser(req);
    requireStudio();
    const a = editableAgent((req.params as { id: string }).id, user);
    startChecks(a, user);
    return checkState(a.id);
  });

  app.put('/api/studio/agents/:id/visibility', async (req) => {
    const user = requireUser(req);
    requireStudio();
    const a = editableAgent((req.params as { id: string }).id, user);
    const body = z.object({ visibility: z.enum(['private', 'shared', 'public']), users: z.array(z.number().int()).default([]), groups: z.array(z.number().int()).default([]) }).parse(req.body);
    if (body.visibility === 'shared' && !body.users.length && !body.groups.length) throw new UserError('Choisissez au moins une personne ou un groupe avec qui partager.', 400);
    if (body.visibility === 'public') {
      const t = trustScore(agentSpec(a.id), { model: userLlmInfo(user.id).effectiveModel, audience: 'public' });
      if (!t.publishable) throw new UserError(`Score de confiance trop bas pour publier au catalogue (${t.score} ; il faut au moins ${studioSettings().minPublishScore}).`, 422);
      if (studioSettings().requireChecks && a.visibility !== 'public' && !checksPassed(a.id))
        throw new UserError(`Avant de publier au catalogue, passez les contrôles de la version ${a.current_version} : les attaques de la Forge, et vos cas d'essai s'il y en a (onglet « Contrôles »).`, 422);
    }
    setVisibility(a, body.visibility, body.users, body.groups);
    audit(user.id, 'agent.visibility', 'agent', a.id, { visibility: body.visibility });
    return { ok: true };
  });

  app.put('/api/studio/agents/:id/archived', async (req) => {
    const user = requireUser(req);
    requireStudio();
    const a = editableAgent((req.params as { id: string }).id, user);
    const { archived } = z.object({ archived: z.boolean() }).parse(req.body);
    run("UPDATE agents SET archived = ?, updated_at = datetime('now') WHERE id = ?", [archived ? 1 : 0, a.id]);
    audit(user.id, archived ? 'agent.archive' : 'agent.unarchive', 'agent', a.id);
    return { ok: true };
  });

  app.delete('/api/studio/agents/:id', async (req) => {
    const user = requireUser(req);
    requireStudio();
    const a = editableAgent((req.params as { id: string }).id, user);
    removeAgentDraftFiles(a.id);
    removeAgentChecks(a.id);
    deleteAgent(a);
    audit(user.id, 'agent.delete', 'agent', a.id, { name: a.name });
    return { ok: true };
  });

  // ---------------------------------------------------------------- Conversations (Studio et composant des applications)

  /** Ouvre une conversation dans le volet d'essai du Studio. */
  app.post('/api/studio/agents/:id/conversations', async (req) => {
    const user = requireUser(req);
    requireStudio();
    const a = usableAgent((req.params as { id: string }).id, user);
    if (!agentSpec(a.id).usages.conversation) throw new UserError("Cet agent ne s'utilise pas en conversation : essayez son résultat structuré.", 409, 'usage');
    const c = createConversation({ agent: a, user, channel: 'studio' });
    return conversationView(c, user);
  });

  /**
   * Essai du résultat structuré dans le Studio : exactement ce que recevra une application (paramètres, documents),
   * sans application. Rien n'est conservé hors du journal des appels.
   */
  app.post('/api/studio/agents/:id/run', async (req) => {
    const user = requireUser(req);
    requireStudio();
    const body = await runInput(req);
    const a = usableAgent((req.params as { id: string }).id, user);
    const r = await runTask(a, user, body, { toolId: null, sessionId: null });
    return { result: r.result, ...(r.notices.length ? { notices: r.notices } : {}), ...(r.files.length ? { files: r.files.map((f) => ({ ...f, url: `/api/studio/conversations/${r.conversationId}/files/${f.id}` })) } : {}) };
  });

  app.get('/api/studio/agents/:id/conversations', async (req) => {
    const user = requireUser(req);
    requireStudio();
    const a = usableAgent((req.params as { id: string }).id, user);
    return { conversations: listConversations(user, a.id) };
  });

  app.get('/api/studio/conversations/:cid', async (req) => {
    const user = requireUser(req);
    const c = ownConversation((req.params as { cid: string }).cid, user);
    return conversationView(c, user);
  });

  /** Fichier produit par l'interpréteur : téléchargé par l'auteur de la conversation (jamais affiché en page). */
  app.get('/api/studio/conversations/:cid/files/:fid', async (req, reply) => {
    const user = requireUser(req);
    const p = req.params as { cid: string; fid: string };
    const c = ownConversation(p.cid, user);
    const f = readOutput(c.id, p.fid);
    if (!f) throw new UserError('Fichier introuvable (supprimé après quelques jours, ou avec la conversation).', 404);
    const inline = (req.query as { apercu?: string }).apercu === '1' && f.mime.startsWith('image/');
    return reply
      .header('content-type', f.mime)
      .header('content-length', String(f.data.length))
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; sandbox")
      .header('cache-control', 'private, no-store')
      .header('content-disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name)}`)
      .send(f.data);
  });

  app.post('/api/studio/conversations/:cid/messages', async (req) => {
    const user = requireUser(req);
    requireStudio();
    const c = ownConversation((req.params as { cid: string }).cid, user);
    const input = await messageInput(req);
    const spec = beginTurn(c, user, input);
    background(c, user, () => respond(c, user, spec));
    return conversationView(ownConversation(c.id, user), user);
  });

  app.post('/api/studio/conversations/:cid/confirm', async (req) => {
    const user = requireUser(req);
    requireStudio();
    const c = ownConversation((req.params as { cid: string }).cid, user);
    const body = z.object({ pending: z.string(), accept: z.boolean() }).parse(req.body);
    checkPending(c, body.pending);
    background(c, user, () => answerPending(c, user, body.pending, body.accept));
    return conversationView(ownConversation(c.id, user), user);
  });

  app.post('/api/studio/conversations/:cid/stop', async (req) => {
    const user = requireUser(req);
    const c = ownConversation((req.params as { cid: string }).cid, user);
    stopTurn(c);
    return { ok: true };
  });

  app.delete('/api/studio/conversations/:cid', async (req) => {
    const user = requireUser(req);
    const c = ownConversation((req.params as { cid: string }).cid, user);
    clearPending(c.id);
    forgetConversationFiles(c.id);
    deleteConversation(c);
    return { ok: true };
  });

  // ---------------------------------------------------------------- Applications (forge.agent)

  /** Version servie de l'outil (publié) ou essai de la demande en cours : agents déclarés. */
  function appContext(req: FastifyRequest, user: User, kind: 'tools' | 'sessions', version?: number): { toolId: string | null; sessionId: string | null; agents: string[] } {
    const id = (req.params as { id: string }).id;
    if (kind === 'tools') {
      const tool = usableTool(req, user);
      const { capabilities } = usableCapabilities(tool, user, version);
      return { toolId: tool.id, sessionId: null, agents: capabilities.agents ?? [] };
    }
    const row = one<{ artifact: string | null }>(
      `SELECT a.artifact FROM gen_sessions s JOIN gen_attempts a ON a.id = s.final_attempt_id WHERE s.id = ? AND s.user_id = ? AND s.status = 'ready'`,
      [id, user.id],
    );
    if (!row?.artifact) throw new UserError('Essai introuvable', 404);
    return { toolId: null, sessionId: id, agents: declaredAgents(row.artifact) };
  }

  for (const kind of ['tools', 'sessions'] as const) {
    /** Ouvre une conversation pour le composant de l'application ; le contexte transmis est gardé chiffré. */
    app.post(`/api/${kind}/:id/agents/:agent/conversations`, async (req) => {
      const user = requireUser(req);
      requireStudio();
      const body = z.object({ context: z.unknown().optional(), version: z.number().int().optional() }).parse(req.body ?? {});
      const ctx = appContext(req, user, kind, body.version);
      const agentId = (req.params as { agent: string }).agent;
      if (!ctx.agents.includes(agentId)) throw new UserError(`Agent « ${agentId} » non déclaré par cette application.`, 403, 'undeclared');
      const a = usableAgent(agentId, user);
      if (body.context !== undefined && JSON.stringify(body.context).length > 16_000) throw new UserError('Contexte trop volumineux (16 Ko au plus).', 413);
      const context = body.context;
      const c = createConversation({ agent: a, user, channel: 'tool', toolId: ctx.toolId, sessionId: ctx.sessionId, context });
      audit(user.id, 'agent.conversation.tool', 'agent', a.id, { tool: ctx.toolId, session: ctx.sessionId });
      return conversationView(c, user);
    });

    /** Tâche : l'application passe des paramètres et reçoit un résultat JSON (forge.agent('id').run). */
    app.post(`/api/${kind}/:id/agents/:agent/run`, async (req) => {
      const user = requireUser(req);
      requireStudio();
      const body = await runInput(req);
      const ctx = appContext(req, user, kind, body.version);
      const agentId = (req.params as { agent: string }).agent;
      if (!ctx.agents.includes(agentId)) throw new UserError(`Agent « ${agentId} » non déclaré par cette application.`, 403, 'undeclared');
      const a = usableAgent(agentId, user);
      const r = await runTask(a, user, body, ctx);
      // Fichiers produits : l'hôte de la Forge les télécharge et les remet à l'application (jamais d'adresse dans l'outil).
      return { result: r.result, ...(r.notices.length ? { notices: r.notices } : {}), ...(r.files.length ? { files: r.files.map((f) => ({ ...f, url: `/api/studio/conversations/${r.conversationId}/files/${f.id}` })) } : {}) };
    });
  }

  /** Description des agents déclarés par une application (panneau « Accès et données », composant). */
  app.get('/api/agents/describe', async (req) => {
    requireUser(req);
    const ids = z.object({ ids: z.string().max(400) }).parse(req.query).ids.split(',').filter(Boolean).slice(0, 10);
    return {
      enabled: studioSettings().enabled,
      agents: ids.map((id) => {
        const b = agentBrief(id);
        return b
          ? { id, name: b.name, description: b.description, usages: b.usages, available: !b.archived, needs: agentNeeds([id])[0] ?? null }
          : { id, name: id, description: '', usages: { conversation: true, structured: false }, available: false };
      }),
    };
  });

  // ---------------------------------------------------------------- Administration

  /** Rejoue maintenant les contrôles de tous les agents publiés au catalogue. */
  app.post('/api/admin/studio/recheck', async (req) => {
    const admin = requireAdmin(req);
    requireStudio();
    return recheckPublished(admin.id);
  });

  app.get('/api/admin/studio', async (req) => {
    requireAdmin(req);
    migrateStudio();
    const stats = one<{ agents: number; conversations: number }>(
      'SELECT (SELECT COUNT(*) FROM agents) AS agents, (SELECT COUNT(*) FROM agent_conversations) AS conversations',
    );
    const spend = one<{ n: number | null }>(
      `SELECT SUM(COALESCE(c.cost_usd, c.input_tokens * mp.input_per_token + c.output_tokens * mp.output_per_token)) AS n
         FROM llm_calls c LEFT JOIN model_prices mp ON mp.model = c.model WHERE c.purpose = 'agent' AND c.ok = 1 AND c.at >= datetime('now', '-30 days')`,
    );
    return { settings: studioSettings(), defaults: STUDIO_DEFAULTS, stats: { ...stats, spend30d: spend?.n ?? 0 } };
  });

  app.put('/api/admin/studio', async (req) => {
    const admin = requireAdmin(req);
    const s = StudioSettingsSchema.parse(req.body);
    saveStudioSettings(s);
    audit(admin.id, 'studio.settings', 'studio', 'settings', s);
    return { ok: true };
  });
}
