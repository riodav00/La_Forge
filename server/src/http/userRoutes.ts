import { confirmBriefSection, createFromTriage, createTriage, creationCards, sendTriageMessage, sessionToWorkflow, triageState } from '../pipeline/triage.ts';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit } from '../core/audit.ts';
import { login, logout, signToken } from '../core/auth.ts';
import { toolsOriginUrl } from '../core/config.ts';
import { all, json, one, run } from '../core/db.ts';
import { fixRequest, userReport } from '../core/reportView.ts';
import type { CheckReport } from '../checks/types.ts';
import { canEdit, canView, getTool, isUsable } from '../catalog/access.ts';
import { regenerateSpec, toolSpecView } from '../catalog/specs.ts';
import { inCatalog, listCatalog, listSubscriptions, markSeen, subscribe, subscription, unsubscribe } from '../catalog/subscriptions.ts';
import {
  abandon,
  answerQuestions,
  confirmPlan,
  similarChoice,
  createImport,
  createSession,
  deleteTool,
  fixImport,
  importSecurityReport,
  startRetro,
  answerRetro,
  validateRetro,
  redesignImport,
  importAnalysisDocument,
  listDrafts,
  resumeSession,
  stopSession,
  cancelPublish,
  createDocSession,
  publishWithoutDoc,
  requestPublish,
  reviseDescription,
  reviseDoc,
  saveToolDoc,
  toolDoc,
  validateDoc,
  sendMessage,
  sessionView,
  setShares,
  toolConversation,
  UserError,
} from '../pipeline/orchestrator.ts';
import type { SampleFile } from '../modules/types.ts';
import { createPdf } from '../formats/pdf.ts';
import { reportPdfContent } from '../pipeline/importReport.ts';
import { COOKIE, isAdvanced, requireUser } from './common.ts';
import { userGroups } from '../core/auth.ts';
import { toolsUsage, toolUsage, userBudget, userDashboard } from '../usage/usage.ts';
import { errorCounts, toolErrorSummary } from '../core/toolErrors.ts';
import { getLiteLlmSettings, getUserKey, listModels, modelCapabilities, setUserModel, userLlmInfo } from '../llm/litellm.ts';
import { getRouting } from '../llm/routing.ts';

const previewUrl = (attemptId: number) => `${toolsOriginUrl()}/p/${signToken({ k: 'attempt', aid: attemptId }, 3600)}`;

/** Skins proposés (web/src/skins.css). */
const SKINS = ['default', 'dark', 'terminal', 'forge98'] as const;
type Skin = (typeof SKINS)[number];

function userSkin(userId: number): Skin {
  const s = one<{ skin: string | null }>('SELECT skin FROM users WHERE id = ?', [userId])?.skin;
  return (SKINS as readonly string[]).includes(s ?? '') ? (s as Skin) : 'default';
}

export function userRoutes(app: FastifyInstance) {
  // ---------------------------------------------------------------- Authentification
  app.post('/api/auth/login', async (req, reply) => {
    const body = z.object({ username: z.string(), password: z.string() }).parse(req.body);
    const r = login(body.username.trim(), body.password);
    if (!r) {
      audit(null, 'auth.failure', 'user', body.username);
      throw new UserError('Identifiant ou mot de passe incorrect.', 401);
    }
    audit(r.user.id, 'auth.login', 'user', r.user.id);
    reply.setCookie(COOKIE, r.token, { path: '/', httpOnly: true, sameSite: 'strict' });
    return { user: r.user, skin: userSkin(r.user.id) };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    const token = req.cookies[COOKIE];
    if (token) logout(token);
    reply.clearCookie(COOKIE, { path: '/' });
    return { ok: true };
  });

  app.get('/api/auth/me', async (req) => ({ user: req.user, skin: req.user ? userSkin(req.user.id) : 'default' }));

  // ---------------------------------------------------------------- Préférences : apparence (skin)
  // Habillage seulement (web/src/skins.css) : aucun effet sur les droits ni sur le comportement.
  // ---------------------------------------------------------------- Préférences : présentation des pages
  // « Mes outils » : filtres cochés et affichage (vignettes ou liste). Simple confort : aucun effet sur les droits.
  const MyToolsLayout = z.object({
    origins: z.array(z.enum(['mine', 'shared', 'subscriptions', 'others'])).min(1).max(4),
    kinds: z.array(z.enum(['tools', 'workflows', 'agents'])).min(1).max(3),
    archived: z.boolean(),
    view: z.enum(['cards', 'list']),
  });
  app.get('/api/me/layout', async (req) => {
    const user = requireUser(req);
    const all = json.parse<Record<string, unknown>>(one<{ layouts: string | null }>('SELECT layouts FROM users WHERE id = ?', [user.id])?.layouts, {});
    const myTools = MyToolsLayout.safeParse(all.myTools);
    return { myTools: myTools.success ? myTools.data : null };
  });
  app.put('/api/me/layout', async (req) => {
    const user = requireUser(req);
    const body = z.object({ myTools: MyToolsLayout }).parse(req.body);
    run('UPDATE users SET layouts = ? WHERE id = ?', [JSON.stringify(body), user.id]);
    return body;
  });

  app.put('/api/me/skin', async (req) => {
    const user = requireUser(req);
    const { skin } = z.object({ skin: z.enum(SKINS) }).parse(req.body);
    run('UPDATE users SET skin = ? WHERE id = ?', [skin === 'default' ? null : skin, user.id]);
    return { skin };
  });

  // ---------------------------------------------------------------- Préférences : modèle d'IA
  app.get('/api/me/llm', async (req) => {
    const user = requireUser(req);
    const info = userLlmInfo(user.id);
    const key = info.hasKey ? getUserKey(user.id) : null;
    const files = key && info.effectiveModel ? await modelCapabilities(key, info.effectiveModel) : null;
    return { ...info, files, shareFiles: getLiteLlmSettings().shareFiles };
  });

  app.get('/api/me/llm/capabilities', async (req) => {
    const user = requireUser(req);
    const model = z.object({ model: z.string().min(1) }).parse(req.query).model;
    const key = getUserKey(user.id);
    return key ? modelCapabilities(key, model) : { vision: false, pdf: false };
  });

  const modelsFor = async (userId: number): Promise<string[]> => {
    const key = getUserKey(userId);
    if (!key) throw new UserError("Aucune clé d'accès au service d'IA ne vous est attribuée. Contactez un administrateur.");
    try {
      return await listModels(key);
    } catch (e) {
      throw new UserError((e as Error).message, 502);
    }
  };

  app.get('/api/me/llm/models', async (req) => {
    return { models: await modelsFor(requireUser(req).id) };
  });

  app.put('/api/me/llm', async (req) => {
    const user = requireUser(req);
    const body = z.object({ model: z.string().trim().min(1).nullable() }).parse(req.body);
    if (body.model && !getRouting().userChoice) throw new UserError("La Forge choisit le modèle selon l'usage : le choix personnel n'est pas ouvert (Administration › Service IA).", 403);
    if (body.model) {
      const models = await modelsFor(user.id);
      if (!models.includes(body.model)) throw new UserError("Ce modèle n'est pas autorisé pour votre clé.");
    }
    setUserModel(user.id, body.model);
    audit(user.id, 'user.llm_model', 'user', user.id, { model: body.model });
    return userLlmInfo(user.id);
  });

  // ---------------------------------------------------------------- Consommation et budget
  /** Indicateur de l'en-tête : budget de la clé LiteLLM (/key/info) et consommation du jour et du mois. */
  app.get('/api/me/budget', async (req) => userBudget(requireUser(req).id));

  /** Tableau de bord personnel : consommation, outils, utilisations, économies. */
  app.get('/api/me/usage', async (req) => userDashboard(requireUser(req).id));

  app.get('/api/directory', async (req) => {
    requireUser(req);
    return {
      users: all('SELECT id, display_name FROM users WHERE active = 1 ORDER BY display_name'),
      groups: all('SELECT id, name FROM groups ORDER BY name'),
    };
  });

  // ---------------------------------------------------------------- Cartes (types d'outils)
  app.get('/api/cards', async (req) => {
    requireUser(req);
    // Cartes des modules, puis celle des workflows (exécutés par la Forge, pas un module générateur) s'ils sont ouverts.
    return creationCards();
  });

  // ---------------------------------------------------------------- Assistant de conception (ADR-004)
  app.post('/api/triage', async (req) => {
    const user = requireUser(req);
    let message = '';
    const files: SampleFile[] = [];
    for await (const part of req.parts()) {
      if (part.type === 'file') {
        const data = await part.toBuffer();
        if (part.filename) files.push({ name: part.filename, data });
      } else if (part.fieldname === 'message') message = String(part.value);
    }
    return createTriage(user, message, files);
  });

  app.get('/api/triage/:id', async (req) => triageState((req.params as { id: string }).id, requireUser(req)));

  app.post('/api/triage/:id/message', async (req) => {
    const user = requireUser(req);
    // scenario : justification du choix d'un scénario plus lourd que ceux qui se choisissent directement.
    const { message, scenario } = z.object({ message: z.string().max(4000), scenario: z.string().max(10).optional() }).parse(req.body);
    return sendTriageMessage((req.params as { id: string }).id, user, message, { scenario });
  });

  /** L'utilisateur confirme une hypothèse du cahier : la section devient claire (décision 20). */
  app.post('/api/triage/:id/brief/:key/confirm', async (req) => {
    const { id, key } = req.params as { id: string; key: string };
    return confirmBriefSection(id, requireUser(req), key);
  });

  /** Lancement du scénario choisi (création d'un composant, ouverture d'un outil existant ou solution). */
  app.post('/api/triage/:id/create', async (req) => {
    const user = requireUser(req);
    const { scenarioId } = z.object({ scenarioId: z.string().max(10) }).parse(req.body);
    return createFromTriage((req.params as { id: string }).id, user, scenarioId);
  });

  // ---------------------------------------------------------------- Sessions de génération
  app.post('/api/sessions', async (req) => {
    const user = requireUser(req);
    const fields: Record<string, string> = {};
    const files: SampleFile[] = [];
    for await (const part of req.parts()) {
      if (part.type === 'file') {
        if (!part.filename) {
          await part.toBuffer();
          continue;
        }
        files.push({ name: part.filename, data: await part.toBuffer() });
      } else fields[part.fieldname] = String(part.value);
    }
    const mode = (['new', 'version', 'duplicate'] as const).find((m) => m === fields.mode) ?? 'new';
    const id = createSession({ user, cardId: fields.cardId ?? '', description: fields.description ?? '', files, baseToolId: fields.baseToolId || undefined, mode });
    return { id };
  });

  // Import d'un outil HTML existant (un fichier, une précision facultative).
  app.post('/api/sessions/import', async (req) => {
    const user = requireUser(req);
    let file: SampleFile | undefined;
    let note = '';
    for await (const part of req.parts()) {
      if (part.type === 'file') {
        const data = await part.toBuffer();
        if (part.filename && !file) file = { name: part.filename, data };
      } else if (part.fieldname === 'note') note = String(part.value);
    }
    return { id: createImport({ user, file, note }) };
  });

  // Brouillons : demandes ni publiées ni abandonnées (dont celles qui tournent en arrière-plan).
  app.get('/api/sessions', async (req) => listDrafts(requireUser(req)));

  app.post('/api/sessions/:id/stop', async (req) => {
    const user = requireUser(req);
    stopSession((req.params as { id: string }).id, user);
    return { ok: true };
  });

  app.post('/api/sessions/:id/resume', async (req) => {
    const user = requireUser(req);
    resumeSession((req.params as { id: string }).id, user);
    return { ok: true };
  });

  app.post('/api/sessions/:id/fix', async (req) => {
    const user = requireUser(req);
    fixImport((req.params as { id: string }).id, user);
    return { ok: true };
  });

  // Outil importé : analyse de son fonctionnement par l'IA, réponses et corrections, validation (suivie de l'évaluation).
  app.post('/api/sessions/:id/retro', async (req) => {
    startRetro((req.params as { id: string }).id, requireUser(req));
    return { ok: true };
  });
  app.post('/api/sessions/:id/retro/answers', async (req) => {
    const body = z
      .object({ answers: z.record(z.string().max(1000)).optional(), remark: z.string().max(4000).optional() })
      .parse(req.body ?? {});
    answerRetro((req.params as { id: string }).id, requireUser(req), body);
    return { ok: true };
  });
  app.post('/api/sessions/:id/retro/validate', async (req) => {
    validateRetro((req.params as { id: string }).id, requireUser(req));
    return { ok: true };
  });
  // Reconstruction de l'outil importé à partir de son analyse validée, avec les fonctions gardées.
  app.post('/api/sessions/:id/redesign', async (req) => {
    const body = z.object({ keep: z.array(z.string().max(40)).max(100) }).parse(req.body ?? {});
    redesignImport((req.params as { id: string }).id, requireUser(req), body.keep);
    return { ok: true };
  });
  // Analyse de l'outil importé (et son évaluation), en PDF.
  app.get('/api/sessions/:id/analysis.pdf', async (req, reply) => {
    const doc = importAnalysisDocument((req.params as { id: string }).id, requireUser(req));
    const pdf = await createPdf({ title: doc.title, blocks: doc.blocks } as Parameters<typeof createPdf>[0]);
    const name = `analyse-${doc.fileName.replace(/\.html?$/i, '').replace(/[^\w\-]+/g, '_').slice(0, 60)}.pdf`;
    return reply.header('content-type', 'application/pdf').header('content-disposition', `attachment; filename="${name}"`).send(Buffer.from(pdf));
  });

  // Rapport de sécurité d'un outil importé, en PDF (établi sans IA).
  app.get('/api/sessions/:id/security-report.pdf', async (req, reply) => {
    const user = requireUser(req);
    const report = importSecurityReport((req.params as { id: string }).id, user);
    const pdf = await createPdf(reportPdfContent(report));
    const name = `rapport-securite-${report.fileName.replace(/\.html?$/i, '').replace(/[^\w\-]+/g, '_').slice(0, 60)}.pdf`;
    return reply.header('content-type', 'application/pdf').header('content-disposition', `attachment; filename="${name}"`).send(Buffer.from(pdf));
  });

  /** Bascule d'une demande d'outil vers un workflow : demande, réponses et fichiers repris, envoyés directement à l'assistant. */
  app.post('/api/sessions/:id/to-workflow', async (req) => sessionToWorkflow((req.params as { id: string }).id, requireUser(req)));

  app.get('/api/sessions/:id', async (req) => {
    const user = requireUser(req);
    return sessionView((req.params as { id: string }).id, user, isAdvanced(req), previewUrl);
  });

  app.post('/api/sessions/:id/answers', async (req) => {
    const user = requireUser(req);
    // JSON, ou formulaire quand des fichiers d'exemple accompagnent les réponses (champ « answers » en JSON).
    if (!req.isMultipart()) {
      const body = z.object({ answers: z.record(z.string()) }).parse(req.body);
      answerQuestions((req.params as { id: string }).id, user, body.answers);
      return { ok: true };
    }
    let answers: Record<string, string> = {};
    const files: SampleFile[] = [];
    for await (const part of req.parts()) {
      if (part.type === 'file') {
        const data = await part.toBuffer();
        if (part.filename) files.push({ name: part.filename, data });
      } else if (part.fieldname === 'answers') answers = z.record(z.string()).parse(JSON.parse(String(part.value)));
    }
    answerQuestions((req.params as { id: string }).id, user, answers, files);
    return { ok: true };
  });

  app.post('/api/sessions/:id/revise', async (req) => {
    const user = requireUser(req);
    const body = z.object({ description: z.string() }).parse(req.body);
    reviseDescription((req.params as { id: string }).id, user, body.description);
    return { ok: true };
  });

  app.post('/api/sessions/:id/message', async (req) => {
    const user = requireUser(req);
    // JSON, ou formulaire quand des fichiers d'exemple accompagnent le message.
    if (!req.isMultipart()) {
      const body = z.object({ message: z.string() }).parse(req.body);
      sendMessage((req.params as { id: string }).id, user, body.message);
      return { ok: true };
    }
    let message = '';
    const files: SampleFile[] = [];
    for await (const part of req.parts()) {
      if (part.type === 'file') {
        const data = await part.toBuffer();
        if (part.filename) files.push({ name: part.filename, data });
      } else if (part.fieldname === 'message') message = z.string().max(8000).parse(String(part.value));
    }
    sendMessage((req.params as { id: string }).id, user, message, files);
    return { ok: true };
  });

  app.get('/api/tools/:id/conversation', async (req) => {
    const user = requireUser(req);
    return toolConversation((req.params as { id: string }).id, user);
  });

  /** Choix devant les outils similaires proposés au cadrage (audit ; « subscribe » abonne réellement). */
  app.post('/api/sessions/:id/similar', async (req) => {
    const user = requireUser(req);
    const body = z.object({ choice: z.enum(['try', 'open', 'subscribe', 'doc', 'dismiss']), toolId: z.string().max(64).optional() }).parse(req.body);
    similarChoice((req.params as { id: string }).id, user, body.choice, body.toolId);
    return { ok: true };
  });

  /** Fiche technico-fonctionnelle de la version actuelle : concepteur et administrateurs. */
  app.get('/api/tools/:id/spec', async (req) => {
    const user = requireUser(req);
    const tool = getTool((req.params as { id: string }).id);
    if (!tool || !canEdit(tool, user)) throw new UserError('Outil introuvable', 404);
    return toolSpecView(tool.id, tool.current_version);
  });

  /** Nouvelle rédaction de la fiche (Tokens de la personne qui la demande). */
  app.post('/api/tools/:id/spec', async (req) => {
    const user = requireUser(req);
    const tool = getTool((req.params as { id: string }).id);
    if (!tool || !canEdit(tool, user)) throw new UserError('Outil introuvable', 404);
    if (tool.status !== 'published') throw new UserError('Seul un outil publié a une fiche.');
    regenerateSpec(tool.id, user);
    return toolSpecView(tool.id, tool.current_version);
  });

  app.post('/api/sessions/:id/confirm', async (req) => {
    const user = requireUser(req);
    confirmPlan((req.params as { id: string }).id, user);
    return { ok: true };
  });

  app.post('/api/sessions/:id/publish', async (req) => {
    const user = requireUser(req);
    const body = z
      .object({
        name: z.string(),
        description: z.string().default(''),
        visibility: z.enum(['private', 'shared', 'public']),
        shareUsers: z.array(z.number()).default([]),
        shareGroups: z.array(z.number()).default([]),
        previewConfirmed: z.boolean(),
      })
      .parse(req.body);
    // La publication attend la documentation : rédaction par l'IA, puis relecture (voir /doc/*).
    requestPublish((req.params as { id: string }).id, user, body);
    return { ok: true };
  });

  app.post('/api/sessions/:id/doc/validate', async (req) => {
    const user = requireUser(req);
    const body = z.object({ markdown: z.string().max(200_000).optional() }).parse(req.body ?? {});
    return validateDoc((req.params as { id: string }).id, user, body.markdown);
  });

  app.post('/api/sessions/:id/doc/revise', async (req) => {
    const user = requireUser(req);
    const body = z.object({ instruction: z.string().max(4000) }).parse(req.body);
    reviseDoc((req.params as { id: string }).id, user, body.instruction);
    return { ok: true };
  });

  app.post('/api/sessions/:id/doc/skip', async (req) => {
    const user = requireUser(req);
    return publishWithoutDoc((req.params as { id: string }).id, user);
  });

  app.post('/api/sessions/:id/doc/cancel', async (req) => {
    const user = requireUser(req);
    cancelPublish((req.params as { id: string }).id, user);
    return { ok: true };
  });

  // ---------------------------------------------------------------- Documentation d'un outil publié
  const docVersion = z.object({ version: z.coerce.number().int().positive().optional() });

  app.get('/api/tools/:id/doc', async (req) => {
    const user = requireUser(req);
    return toolDoc((req.params as { id: string }).id, user, docVersion.parse(req.query).version);
  });

  /** Retouche manuelle par le concepteur (sans IA). */
  app.put('/api/tools/:id/doc', async (req) => {
    const user = requireUser(req);
    const body = z.object({ version: z.number().int().positive(), markdown: z.string().max(200_000) }).parse(req.body);
    saveToolDoc((req.params as { id: string }).id, body.version, body.markdown, user);
    return toolDoc((req.params as { id: string }).id, user, body.version);
  });

  /** Rédaction par l'IA de la documentation d'une version déjà publiée : demande suivie dans la conversation. */
  app.post('/api/tools/:id/doc/draft', async (req) => {
    const user = requireUser(req);
    const body = docVersion.parse(req.body ?? {});
    return { sessionId: createDocSession((req.params as { id: string }).id, user, body.version) };
  });

  app.post('/api/sessions/:id/abandon', async (req) => {
    const user = requireUser(req);
    abandon((req.params as { id: string }).id, user);
    return { ok: true };
  });

  // ---------------------------------------------------------------- Catalogue
  app.get('/api/tools', async (req) => {
    const user = requireUser(req);
    const scope = (req.query as { scope?: string }).scope ?? 'mine';
    const groups = userGroups(user.id);
    const base = `SELECT t.id, t.name, t.description, t.card_id, t.module_id, t.status, t.status_reason, t.visibility, t.current_version,
                         t.created_at, t.updated_at, t.owner_id, u.display_name AS owner
                    FROM tools t JOIN users u ON u.id = t.owner_id`;
    let rows: unknown[];
    if (scope === 'mine') rows = all(`${base} WHERE t.owner_id = ? ORDER BY t.updated_at DESC`, [user.id]);
    // Partages nommés seulement : les outils du catalogue n'arrivent dans « Mes outils » que par abonnement.
    else if (scope === 'shared')
      rows = all(
        `${base} WHERE t.status = 'published' AND t.owner_id <> ? AND t.visibility = 'shared' AND EXISTS (
           SELECT 1 FROM tool_shares s WHERE s.tool_id = t.id AND (s.user_id = ?${groups.length ? ` OR s.group_id IN (${groups.map(() => '?').join(',')})` : ''}))
         ORDER BY t.updated_at DESC`,
        [user.id, user.id, ...groups],
      );
    else if (scope === 'subscriptions') rows = listSubscriptions(user);
    else if (scope === 'catalog') rows = listCatalog(user);
    else if (scope === 'all' && user.role === 'admin') rows = all(`${base} ORDER BY t.updated_at DESC`);
    else throw new UserError('Portée inconnue');
    // Coût de fabrication et économies de chaque outil (affichés dans le catalogue).
    const usage = toolsUsage((rows as { id: string }[]).map((r) => r.id));
    // Erreurs récentes (7 jours) de la version actuelle : signalées au concepteur dans « Mes outils ».
    const errors = scope === 'mine' ? errorCounts((rows as { id: string; current_version: number }[]).map((r) => ({ id: r.id, version: r.current_version }))) : new Map<string, number>();
    return (rows as { id: string }[]).map((r) => {
      const u = usage.get(r.id)!;
      return { ...r, errors: errors.get(r.id) ?? 0, usage: { tokens: u.creation.tokens, costUsd: u.creation.costUsd, estimated: u.creation.estimated, uses: u.uses, saved: u.saved } };
    });
  });

  app.get('/api/tools/:id', async (req) => {
    const user = requireUser(req);
    const tool = getTool((req.params as { id: string }).id);
    if (!tool || !canView(tool, user)) throw new UserError('Outil introuvable', 404);
    const detail = (isAdvanced(req) && canEdit(tool, user)) || user.role === 'admin';
    const versions = all<{ version: number; report: string; prompt: string; [k: string]: unknown }>(
      `SELECT v.version, v.sha256, v.provider, v.model, v.skill_id, v.skill_version, v.policy_version, v.deps_version,
              v.created_at, u.display_name AS created_by, v.report, v.prompt, v.file_name, (v.doc IS NOT NULL) AS hasDoc
         FROM tool_versions v JOIN users u ON u.id = v.created_by WHERE v.tool_id = ? ORDER BY v.version DESC`,
      [tool.id],
    );
    const owner = one<{ display_name: string }>('SELECT display_name FROM users WHERE id = ?', [tool.owner_id]);
    const shares = all<{ user_id: number | null; group_id: number | null }>('SELECT user_id, group_id FROM tool_shares WHERE tool_id = ?', [tool.id]);
    // Dernier rescan : contrôles de la version actuelle avec les règles d'aujourd'hui. Il prime sur le rapport de publication.
    const lastCheck = json.parse<CheckReport | null>(tool.last_check, null);
    return {
      ...tool,
      last_check: detail ? lastCheck : undefined,
      lastCheck: lastCheck ? { at: lastCheck.at, policyVersion: lastCheck.policyVersion, depsVersion: lastCheck.depsVersion, report: userReport(lastCheck) } : null,
      canFix: canEdit(tool, user) && tool.status !== 'revoked' && fixRequest(lastCheck) !== null && lastCheck!.status === 'red',
      owner: owner?.display_name,
      canEdit: canEdit(tool, user),
      // Erreurs relevées sur la version actuelle (30 jours) : pour le concepteur seulement.
      errors: canEdit(tool, user) ? (({ total, people }) => ({ total, people }))(toolErrorSummary(tool.id, tool.current_version)) : undefined,
      usable: isUsable(tool),
      shareUsers: shares.filter((s) => s.user_id).map((s) => s.user_id),
      shareGroups: shares.filter((s) => s.group_id).map((s) => s.group_id),
      // Catalogue : abonnement de l'utilisateur (nouvelle version depuis sa dernière ouverture).
      inCatalog: inCatalog(tool),
      subscription: subscription(tool.id, user.id),
      versions: versions.map(({ report, prompt, ...v }) => {
        const r = json.parse<CheckReport | null>(report, null);
        const p = json.parse<{ description?: string; plan?: { summary: string } }>(prompt, {});
        return {
          ...v,
          request: p.description,
          planSummary: p.plan?.summary,
          report: userReport(r),
          reportDetail: detail ? r : undefined,
          prompt: detail ? json.parse(prompt, null) : undefined,
        };
      }),
    };
  });

  /** Bilan IA de l'outil : coût de fabrication, utilisations, économies (Tokens, dollars, CO2). */
  app.get('/api/tools/:id/usage', async (req) => {
    const user = requireUser(req);
    const tool = getTool((req.params as { id: string }).id);
    if (!tool || !canView(tool, user)) throw new UserError('Outil introuvable', 404);
    return toolUsage(tool.id);
  });

  app.get('/api/tools/:id/versions/:version/code', async (req) => {
    const user = requireUser(req);
    const { id, version } = req.params as { id: string; version: string };
    const tool = getTool(id);
    if (!tool || !canView(tool, user) || !(canEdit(tool, user) || user.role === 'admin')) throw new UserError('Outil introuvable', 404);
    const v = one<{ source: string | null; content: string }>('SELECT source, content FROM tool_versions WHERE tool_id = ? AND version = ?', [id, Number(version)]);
    if (!v) throw new UserError('Version introuvable', 404);
    return { source: v.source, packaged: v.content };
  });

  function versionRow(id: string, version: number | undefined) {
    const tool = getTool(id)!;
    return one<{ id: number; content: string; file_name: string; version: number }>('SELECT id, content, file_name, version FROM tool_versions WHERE tool_id = ? AND version = ?', [
      id,
      version ?? tool.current_version,
    ]);
  }

  function usableTool(req: { params: unknown }, user: ReturnType<typeof requireUser>) {
    const tool = getTool((req.params as { id: string }).id);
    if (!tool || !canView(tool, user)) throw new UserError('Outil introuvable', 404);
    if (!isUsable(tool))
      throw new UserError(
        tool.status === 'quarantined' ? `Cet outil est en quarantaine : ${tool.status_reason ?? ''}` : 'Cet outil a été retiré par un administrateur.',
        423,
      );
    return tool;
  }

  app.get('/api/tools/:id/open', async (req) => {
    const user = requireUser(req);
    const tool = usableTool(req, user);
    const q = req.query as { version?: string };
    const v = versionRow(tool.id, q.version ? Number(q.version) : undefined);
    if (!v) throw new UserError('Version introuvable', 404);
    audit(user.id, 'tool.open', 'tool', tool.id, { version: v.version });
    if (v.version === tool.current_version) markSeen(tool, user.id);
    return { url: `${toolsOriginUrl()}/t/${signToken({ k: 'tool', vid: v.id }, 600)}` };
  });

  app.get('/api/tools/:id/download', async (req, reply) => {
    const user = requireUser(req);
    const tool = usableTool(req, user);
    const q = req.query as { version?: string };
    const v = versionRow(tool.id, q.version ? Number(q.version) : undefined);
    if (!v) throw new UserError('Version introuvable', 404);
    audit(user.id, 'tool.download', 'tool', tool.id, { version: v.version });
    reply
      .header('content-type', 'application/octet-stream')
      .header('content-disposition', `attachment; filename="${v.file_name}"`)
      .header('x-content-type-options', 'nosniff');
    return reply.send(v.content);
  });

  app.post('/api/tools/:id/subscription', async (req) => {
    const user = requireUser(req);
    subscribe((req.params as { id: string }).id, user);
    return { ok: true };
  });

  app.delete('/api/tools/:id/subscription', async (req) => {
    const user = requireUser(req);
    unsubscribe((req.params as { id: string }).id, user);
    return { ok: true };
  });

  app.patch('/api/tools/:id', async (req) => {
    const user = requireUser(req);
    const tool = getTool((req.params as { id: string }).id);
    if (!tool || !canEdit(tool, user)) throw new UserError('Outil introuvable', 404);
    const body = z
      .object({
        name: z.string().min(1).max(120).optional(),
        description: z.string().max(500).optional(),
        visibility: z.enum(['private', 'shared', 'public']).optional(),
        shareUsers: z.array(z.number()).optional(),
        shareGroups: z.array(z.number()).optional(),
      })
      .parse(req.body);
    run(`UPDATE tools SET name = COALESCE(?, name), description = COALESCE(?, description), visibility = COALESCE(?, visibility), updated_at = datetime('now') WHERE id = ?`, [
      body.name ?? null,
      body.description ?? null,
      body.visibility ?? null,
      tool.id,
    ]);
    if (body.visibility || body.shareUsers || body.shareGroups) setShares(tool.id, body.visibility ?? tool.visibility, body.shareUsers, body.shareGroups);
    audit(user.id, 'tool.update', 'tool', tool.id, body);
    // Retrait du catalogue par un administrateur (outil d'un autre concepteur) : tracé à part.
    if (tool.visibility === 'public' && body.visibility && body.visibility !== 'public' && tool.owner_id !== user.id) audit(user.id, 'tool.catalog.withdraw', 'tool', tool.id);
    return { ok: true };
  });

  // Suppression définitive (propriétaire ou administrateur) : versions et partages ; les conversations restent.
  app.delete('/api/tools/:id', async (req) => {
    const user = requireUser(req);
    const tool = getTool((req.params as { id: string }).id);
    if (!tool || !canEdit(tool, user)) throw new UserError('Outil introuvable', 404);
    deleteTool(tool.id, user);
    return { ok: true };
  });

  // « Tenter de corriger » : nouvelle version demandée à l'IA d'après les contrôles en échec du dernier rescan.
  app.post('/api/tools/:id/fix', async (req) => {
    const user = requireUser(req);
    const tool = getTool((req.params as { id: string }).id);
    if (!tool || !canView(tool, user)) throw new UserError('Outil introuvable', 404);
    if (!canEdit(tool, user)) throw new UserError('Seul le propriétaire peut corriger cet outil.', 403);
    if (tool.status === 'revoked') throw new UserError('Cet outil a été révoqué par un administrateur : il ne peut pas être corrigé.');
    const description = fixRequest(json.parse<CheckReport | null>(tool.last_check, null));
    if (!description) throw new UserError("Aucun contrôle en échec : il n'y a rien à corriger.");
    const id = createSession({ user, cardId: tool.card_id, description, files: [], baseToolId: tool.id, mode: 'version' });
    audit(user.id, 'tool.fix', 'tool', tool.id, { session: id });
    return { id };
  });

  app.post('/api/tools/:id/archive', async (req) => {
    const user = requireUser(req);
    const tool = getTool((req.params as { id: string }).id);
    if (!tool || !canEdit(tool, user)) throw new UserError('Outil introuvable', 404);
    const archive = (req.body as { archived?: boolean } | undefined)?.archived !== false;
    if (archive && tool.status === 'published') run("UPDATE tools SET status = 'archived', updated_at = datetime('now') WHERE id = ?", [tool.id]);
    else if (!archive && tool.status === 'archived') run("UPDATE tools SET status = 'published', updated_at = datetime('now') WHERE id = ?", [tool.id]);
    else throw new UserError("Cette action n'est pas possible pour cet outil.");
    audit(user.id, archive ? 'tool.archive' : 'tool.unarchive', 'tool', tool.id);
    return { ok: true };
  });
}
