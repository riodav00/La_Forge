import type { FastifyInstance } from 'fastify';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';
import { audit } from '../core/audit.ts';
import { createUser, hashPassword } from '../core/auth.ts';
import { all, json, one, run } from '../core/db.ts';
import { listConfigVersions, configVersion } from '../core/configStore.ts';
import { currentDependencies, saveDependencies, storeDependencyFile, type DependenciesDoc, type DependencyEntry } from '../core/dependencies.ts';
import { currentPolicy, defaultPolicy, savePolicy, type PolicyDoc } from '../core/policy.ts';
import { promptCatalog } from '../core/promptTemplates.ts';
import { currentSkill, listSkillIds, loadSkillFromDisk, saveSkill, skillAtVersion } from '../core/skills.ts';
import { providerInfo } from '../llm/gateway.ts';
import { embed, embeddingInfo, saveEmbeddingSettings } from '../llm/embeddings.ts';
import { generateMissingSpecs, reindexSpecs, specsOverview } from '../catalog/specs.ts';
import { generateMissingAgentDocs } from '../studio/docs.ts';
import { checkKeys, refreshForgeModels, getLiteLlmSettings, getUserKey, listModels, normalizeEndpoint, saveLiteLlmSettings, setUserKey, userLlmInfo } from '../llm/litellm.ts';
import { CAPABILITY_LABEL, clearKeyModels, getRouting, PURPOSE_USE, routingProblems, routingSaved, saveRouting, USE_HINT, USE_LABEL } from '../llm/routing.ts';
import { getUsageSettings, modelUsage, platformUsage, saveUsageSettings } from '../usage/usage.ts';
import { registryStatus } from '../modules/registry.ts';
import { rescanCatalog } from '../catalog/rescan.ts';
import { getTool } from '../catalog/access.ts';
import { UserError } from '../pipeline/orchestrator.ts';
import { requireAdmin } from './common.ts';

export function adminRoutes(app: FastifyInstance) {
  app.get('/api/admin/overview', async (req) => {
    requireAdmin(req);
    return { modules: registryStatus(), llm: providerInfo(), policyVersion: currentPolicy().version, depsVersion: currentDependencies().version };
  });

  // ---------------------------------------------------------------- Service IA (proxy LiteLLM)
  app.get('/api/admin/llm', async (req) => {
    requireAdmin(req);
    return { settings: getLiteLlmSettings(), active: providerInfo() };
  });

  app.put('/api/admin/llm', async (req) => {
    const admin = requireAdmin(req);
    const body = z
      .object({
        endpoint: z.string().nullable(),
        defaultModel: z.string().trim().nullable().optional(),
        timeoutMs: z.number().int().min(10_000).max(900_000).optional(),
        maxOutputTokens: z.number().int().min(256).max(1_000_000).optional(),
        shareFiles: z.enum(['auto', 'off']).optional(),
        reasoningEffort: z.enum(['auto', 'low', 'medium', 'high']).optional(),
      })
      .parse(req.body);
    let endpoint: string | null = null;
    if (body.endpoint?.trim()) {
      try {
        endpoint = normalizeEndpoint(body.endpoint);
      } catch {
        throw new UserError('URL du proxy invalide (exemple : https://litellm.exemple.fr).');
      }
    }
    const current = getLiteLlmSettings();
    const next = {
      endpoint,
      defaultModel: body.defaultModel || null,
      timeoutMs: body.timeoutMs ?? current.timeoutMs,
      maxOutputTokens: body.maxOutputTokens ?? current.maxOutputTokens,
      shareFiles: body.shareFiles ?? current.shareFiles,
      reasoningEffort: body.reasoningEffort ?? current.reasoningEffort,
    };
    saveLiteLlmSettings(next);
    audit(admin.id, 'llm.settings', 'settings', 'litellm', next);
    return { settings: next };
  });

  // ---------------------------------------------------------------- Modèles par usage (choisis par la Forge)
  app.get('/api/admin/llm/routing', async (req) => {
    requireAdmin(req);
    const purposes = Object.entries(PURPOSE_USE).reduce<Record<string, string[]>>((a, [p, u]) => ((a[u] ??= []).push(p), a), {});
    // Modèles relus sur la clé de la Forge à chaque ouverture : un modèle retiré du proxy apparaît « indisponible ».
    const forge = await refreshForgeModels();
    return {
      routing: getRouting(),
      saved: routingSaved(),
      labels: USE_LABEL,
      hints: USE_HINT,
      capabilities: CAPABILITY_LABEL,
      purposes,
      models: forge.rows,
      modelsError: forge.error,
      modelsAt: forge.at,
      problems: routingProblems(getLiteLlmSettings().defaultModel),
    };
  });

  app.put('/api/admin/llm/routing', async (req) => {
    const admin = requireAdmin(req);
    const routing = saveRouting(req.body);
    clearKeyModels();
    audit(admin.id, 'llm.routing', 'settings', 'llm_routing', routing);
    return { routing, problems: routingProblems(getLiteLlmSettings().defaultModel) };
  });

  /** Modèles ouverts à chaque clé virtuelle, face aux modèles choisis par usage (relus sur le proxy). */
  app.get('/api/admin/llm/keys', async (req) => {
    requireAdmin(req);
    if (!getLiteLlmSettings().endpoint) return { keys: [], enabled: false };
    return { keys: await checkKeys(), enabled: true };
  });

  // ---------------------------------------------------------------- Outils similaires : vecteurs (clé de la plateforme) et fiches
  app.get('/api/admin/embeddings', async (req) => {
    requireAdmin(req);
    return { settings: embeddingInfo(), specs: specsOverview() };
  });

  /** Modèle et clé de la plateforme. La clé n'est jamais renvoyée : `key` absent la garde, `clearKey` l'efface. */
  app.put('/api/admin/embeddings', async (req) => {
    const admin = requireAdmin(req);
    const body = z.object({ model: z.string().trim().max(200).nullable(), key: z.string().max(500).optional(), clearKey: z.boolean().optional() }).parse(req.body);
    const before = embeddingInfo().model;
    saveEmbeddingSettings({ model: body.model, key: body.clearKey ? null : body.key });
    const after = embeddingInfo();
    audit(admin.id, 'embeddings.settings', 'settings', 'embeddings', { model: after.model, keyChanged: Boolean(body.key?.trim()) || Boolean(body.clearKey) });
    return { settings: after, specs: specsOverview(), modelChanged: before !== after.model };
  });

  /** Essai : un vecteur pour un petit texte, avec la clé de la plateforme. */
  app.post('/api/admin/embeddings/test', async (req) => {
    requireAdmin(req);
    try {
      const t0 = Date.now();
      const { model, vectors } = await embed(['Essai de la Forge : fusion de fichiers Excel'], 'essai');
      return { message: `Modèle ${model} : vecteur de ${vectors[0].length} dimensions reçu en ${Date.now() - t0} ms.` };
    } catch (e) {
      throw new UserError((e as Error).message);
    }
  });

  /** Rédige les fiches manquantes des outils publiés : Tokens de l'administrateur (action volontaire). */
  app.post('/api/admin/specs/generate', async (req) => {
    const admin = requireAdmin(req);
    // Les agents du Studio aussi : documentation et fiche de leur version actuelle.
    return { started: generateMissingSpecs(admin) + generateMissingAgentDocs(admin), specs: specsOverview() };
  });

  /** Recalcule les vecteurs de toutes les fiches (après un changement de modèle). */
  app.post('/api/admin/specs/reindex', async (req) => {
    const admin = requireAdmin(req);
    if (!embeddingInfo().ready) throw new UserError('Renseignez d’abord le modèle d’embeddings et la clé de la plateforme.');
    try {
      const done = await reindexSpecs(admin);
      return { done, specs: specsOverview() };
    } catch (e) {
      throw new UserError((e as Error).message);
    }
  });

  /** Teste le proxy avec la clé de l'administrateur connecté (ou sans clé : vérifie seulement qu'il répond). */
  app.post('/api/admin/llm/test', async (req) => {
    const admin = requireAdmin(req);
    const body = z.object({ endpoint: z.string().optional() }).parse(req.body ?? {});
    let endpoint: string | null;
    try {
      endpoint = body.endpoint?.trim() ? normalizeEndpoint(body.endpoint) : getLiteLlmSettings().endpoint;
    } catch {
      throw new UserError('URL du proxy invalide.');
    }
    if (!endpoint) throw new UserError("Renseignez d'abord l'URL du proxy.");
    const key = getUserKey(admin.id);
    if (!key) {
      try {
        const res = await fetch(`${endpoint}/v1/models`, { signal: AbortSignal.timeout(10_000) });
        return { ok: true, message: `Le proxy répond (HTTP ${res.status}). Attribuez-vous une clé pour lister les modèles.`, models: [] };
      } catch (e) {
        throw new UserError(`Proxy injoignable : ${(e as Error).message}`);
      }
    }
    try {
      const models = await listModels(key, endpoint);
      return { ok: true, message: `Connexion réussie avec votre clé : ${models.length} modèle(s) disponible(s).`, models };
    } catch (e) {
      throw new UserError((e as Error).message);
    }
  });

  // ---------------------------------------------------------------- Mesure des économies (facteurs CO2, équivalent IA)
  /** Coûts et performances des appels à l'IA par usage et par modèle (jours : 7, 30, 90 ; 0 = depuis le début). */
  app.get('/api/admin/llm/model-usage', async (req) => {
    requireAdmin(req);
    const { days } = z.object({ days: z.coerce.number().int().min(0).max(3650).default(30) }).parse(req.query);
    return modelUsage(days);
  });

  app.get('/api/admin/usage-settings', async (req) => {
    requireAdmin(req);
    return getUsageSettings();
  });

  app.put('/api/admin/usage-settings', async (req) => {
    const admin = requireAdmin(req);
    const body = z
      .object({
        co2InputGPer1k: z.number().min(0).max(1000),
        co2OutputGPer1k: z.number().min(0).max(1000),
        perUseFactor: z.number().min(0.01).max(100),
        perRunFactor: z.number().min(0.01).max(100).default(1),
      })
      .parse(req.body);
    saveUsageSettings(body);
    audit(admin.id, 'usage.settings', 'settings', 'usage', body);
    return body;
  });

  app.put('/api/admin/users/:id/llm-key', async (req) => {
    const admin = requireAdmin(req);
    const id = Number((req.params as { id: string }).id);
    const body = z.object({ key: z.string().trim().min(8).max(500).nullable() }).parse(req.body);
    if (!one('SELECT 1 FROM users WHERE id = ?', [id])) throw new UserError('Utilisateur introuvable', 404);
    setUserKey(id, body.key);
    audit(admin.id, body.key ? 'user.llm_key.set' : 'user.llm_key.remove', 'user', id);
    return userLlmInfo(id);
  });

  // ---------------------------------------------------------------- Politique de contrôle
  app.get('/api/admin/policy', async (req) => {
    requireAdmin(req);
    const p = currentPolicy();
    return { ...p, yaml: stringifyYaml(p.content), versions: listConfigVersions('policy', 'default') };
  });

  app.get('/api/admin/policy/versions/:v', async (req) => {
    requireAdmin(req);
    const v = Number((req.params as { v: string }).v);
    const content = v === 0 ? defaultPolicy() : configVersion<PolicyDoc>('policy', 'default', v);
    if (!content) throw new UserError('Version introuvable', 404);
    return { version: v, content, yaml: stringifyYaml(content) };
  });

  app.put('/api/admin/policy', async (req) => {
    const user = requireAdmin(req);
    const body = z.object({ content: z.unknown().optional(), yaml: z.string().optional(), comment: z.string().optional() }).parse(req.body);
    const doc = (body.yaml !== undefined ? parseYaml(body.yaml) : body.content) as PolicyDoc;
    let version: number;
    try {
      version = savePolicy(doc, user.id, body.comment);
    } catch (e) {
      throw new UserError(`Politique refusée : ${(e as Error).message}`);
    }
    audit(user.id, 'policy.update', 'policy', version, { comment: body.comment });
    return { version };
  });

  app.post('/api/admin/policy/reset', async (req) => {
    const user = requireAdmin(req);
    const version = savePolicy(defaultPolicy(), user.id, 'Réinitialisation aux valeurs par défaut');
    audit(user.id, 'policy.reset', 'policy', version);
    return { version };
  });

  // ---------------------------------------------------------------- Liste blanche de dépendances
  app.get('/api/admin/dependencies', async (req) => {
    requireAdmin(req);
    return { ...currentDependencies(), versions: listConfigVersions('dependencies', 'default') };
  });

  app.put('/api/admin/dependencies', async (req) => {
    const user = requireAdmin(req);
    const body = z.object({ content: z.object({ dependencies: z.array(z.any()) }), comment: z.string().optional() }).parse(req.body);
    let version: number;
    try {
      version = saveDependencies(body.content as DependenciesDoc, user.id, body.comment);
    } catch (e) {
      throw new UserError((e as Error).message);
    }
    audit(user.id, 'dependencies.update', 'dependencies', version, { comment: body.comment });
    return { version };
  });

  app.post('/api/admin/dependencies/upload', async (req) => {
    const user = requireAdmin(req);
    const fields: Record<string, string> = {};
    let file: { name: string; data: Buffer } | undefined;
    for await (const part of req.parts()) {
      if (part.type === 'file') file = { name: part.filename, data: await part.toBuffer() };
      else fields[part.fieldname] = String(part.value);
    }
    const meta = z.object({ name: z.string().regex(/^[\w.-]+$/), version: z.string().regex(/^[\w.-]+$/), license: z.string().min(1), global: z.string().default(''), description: z.string().default('') }).parse(fields);
    if (!file) throw new UserError('Fichier manquant');
    const fileName = `${meta.name}-${meta.version}.js`;
    let sha: string;
    try {
      sha = storeDependencyFile(fileName, file.data);
    } catch (e) {
      throw new UserError((e as Error).message);
    }
    const current = currentDependencies().content;
    const entry: DependencyEntry = { ...meta, file: fileName, sha256: sha, status: 'active' };
    const doc = { dependencies: [...current.dependencies.filter((d) => !(d.name === meta.name && d.version === meta.version)), entry] };
    const version = saveDependencies(doc, user.id, `Ajout de ${meta.name}@${meta.version}`);
    audit(user.id, 'dependencies.add', 'dependencies', version, { name: meta.name, version: meta.version, sha256: sha });
    return { version, entry };
  });

  // ---------------------------------------------------------------- Prompts (lecture seule : ils se modifient dans le dépôt)
  app.get('/api/admin/prompts', async (req) => {
    requireAdmin(req);
    return promptCatalog();
  });

  // ---------------------------------------------------------------- Skills
  app.get('/api/admin/skills', async (req) => {
    requireAdmin(req);
    return listSkillIds().map((id) => {
      const s = currentSkill(id);
      return { id, name: s.content.name, module: s.content.module, version: s.version, updated: s.created_at, author: s.author };
    });
  });

  app.get('/api/admin/skills/:id', async (req) => {
    requireAdmin(req);
    const id = (req.params as { id: string }).id;
    if (!listSkillIds().includes(id)) throw new UserError('Skill introuvable', 404);
    const s = currentSkill(id);
    return { ...s, yaml: stringifyYaml(s.content, { lineWidth: 0 }), versions: listConfigVersions('skill', id) };
  });

  app.get('/api/admin/skills/:id/versions/:v', async (req) => {
    requireAdmin(req);
    const { id, v } = req.params as { id: string; v: string };
    const content = skillAtVersion(id, Number(v));
    return { version: Number(v), content, yaml: stringifyYaml(content, { lineWidth: 0 }) };
  });

  app.put('/api/admin/skills/:id', async (req) => {
    const user = requireAdmin(req);
    const id = (req.params as { id: string }).id;
    const body = z.object({ yaml: z.string(), comment: z.string().optional() }).parse(req.body);
    let version: number;
    try {
      const doc = parseYaml(body.yaml) as { id?: string };
      if (doc?.id !== id) throw new Error(`L'identifiant doit rester « ${id} »`);
      version = saveSkill(doc, user.id, body.comment);
    } catch (e) {
      throw new UserError(`Skill refusé : ${(e as Error).message}`);
    }
    audit(user.id, 'skill.update', 'skill', id, { version, comment: body.comment });
    return { version };
  });

  app.post('/api/admin/skills/:id/reset', async (req) => {
    const user = requireAdmin(req);
    const id = (req.params as { id: string }).id;
    const version = saveSkill(loadSkillFromDisk(id), user.id, 'Réinitialisation depuis le dépôt');
    audit(user.id, 'skill.reset', 'skill', id, { version });
    return { version };
  });

  // ---------------------------------------------------------------- Utilisateurs et groupes
  app.get('/api/admin/users', async (req) => {
    requireAdmin(req);
    const users = all<{ id: number }>('SELECT id, username, display_name, role, active, created_at FROM users ORDER BY username');
    const members = all<{ user_id: number; group_id: number }>('SELECT user_id, group_id FROM group_members');
    return {
      users: users.map((u) => {
        const llm = userLlmInfo(u.id);
        return { ...u, groups: members.filter((m) => m.user_id === u.id).map((m) => m.group_id), llm: { hasKey: llm.hasKey, keyHint: llm.keyHint, keyUnreadable: llm.keyUnreadable, model: llm.model } };
      }),
      groups: all('SELECT id, name FROM groups ORDER BY name'),
    };
  });

  app.post('/api/admin/users', async (req) => {
    const admin = requireAdmin(req);
    const body = z
      .object({ username: z.string().regex(/^[\w.-]{2,40}$/), displayName: z.string().min(1), password: z.string().min(4), role: z.enum(['user', 'admin']) })
      .parse(req.body);
    if (one('SELECT 1 FROM users WHERE username = ?', [body.username])) throw new UserError('Cet identifiant existe déjà.');
    const id = createUser(body.username, body.displayName, body.password, body.role);
    audit(admin.id, 'user.create', 'user', id, { username: body.username, role: body.role });
    return { id };
  });

  app.patch('/api/admin/users/:id', async (req) => {
    const admin = requireAdmin(req);
    const id = Number((req.params as { id: string }).id);
    const body = z
      .object({ displayName: z.string().optional(), role: z.enum(['user', 'admin']).optional(), active: z.boolean().optional(), password: z.string().min(4).optional(), groups: z.array(z.number()).optional() })
      .parse(req.body);
    if (id === admin.id && (body.role === 'user' || body.active === false)) throw new UserError('Vous ne pouvez pas retirer vos propres droits.');
    run('UPDATE users SET display_name = COALESCE(?, display_name), role = COALESCE(?, role), active = COALESCE(?, active) WHERE id = ?', [
      body.displayName ?? null,
      body.role ?? null,
      body.active === undefined ? null : body.active ? 1 : 0,
      id,
    ]);
    if (body.password) run('UPDATE users SET password_hash = ? WHERE id = ?', [hashPassword(body.password), id]);
    if (body.active === false) run('DELETE FROM auth_sessions WHERE user_id = ?', [id]);
    if (body.groups) {
      run('DELETE FROM group_members WHERE user_id = ?', [id]);
      for (const g of body.groups) run('INSERT INTO group_members (group_id, user_id) VALUES (?, ?)', [g, id]);
    }
    audit(admin.id, 'user.update', 'user', id, { ...body, password: body.password ? '***' : undefined });
    return { ok: true };
  });

  app.post('/api/admin/groups', async (req) => {
    const admin = requireAdmin(req);
    const body = z.object({ name: z.string().min(1).max(60) }).parse(req.body);
    if (one('SELECT 1 FROM groups WHERE name = ?', [body.name])) throw new UserError('Ce groupe existe déjà.');
    const id = Number(run('INSERT INTO groups (name) VALUES (?)', [body.name]).lastInsertRowid);
    audit(admin.id, 'group.create', 'group', id, body);
    return { id };
  });

  // ---------------------------------------------------------------- Catalogue (administration)
  app.post('/api/admin/rescan', async (req) => {
    const user = requireAdmin(req);
    const body = z.object({ runtime: z.boolean().default(false) }).parse(req.body ?? {});
    return rescanCatalog(user.id, { runtime: body.runtime });
  });

  app.post('/api/admin/tools/:id/revoke', async (req) => {
    const user = requireAdmin(req);
    const tool = getTool((req.params as { id: string }).id);
    if (!tool) throw new UserError('Outil introuvable', 404);
    const body = z.object({ reason: z.string().min(3), revoked: z.boolean().default(true) }).parse(req.body);
    if (body.revoked) run("UPDATE tools SET status = 'revoked', status_reason = ?, updated_at = datetime('now') WHERE id = ?", [`Révoqué par un administrateur : ${body.reason}`, tool.id]);
    else run("UPDATE tools SET status = 'published', status_reason = NULL, updated_at = datetime('now') WHERE id = ?", [tool.id]);
    audit(user.id, body.revoked ? 'tool.revoke' : 'tool.reinstate', 'tool', tool.id, { reason: body.reason });
    return { ok: true };
  });

  // ---------------------------------------------------------------- Journal d'audit et tableau de bord
  app.get('/api/admin/audit', async (req) => {
    requireAdmin(req);
    const q = req.query as { limit?: string; action?: string; user?: string };
    const limit = Math.min(Number(q.limit ?? 200), 1000);
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (q.action) {
      where.push('a.action LIKE ?');
      params.push(`${q.action}%`);
    }
    if (q.user) {
      where.push('u.username = ?');
      params.push(q.user);
    }
    return all(
      `SELECT a.id, a.at, u.username, a.action, a.target_type, a.target_id, a.details
         FROM audit_log a LEFT JOIN users u ON u.id = a.user_id ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY a.id DESC LIMIT ${limit}`,
      params,
    ).map((r) => ({ ...(r as object), details: json.parse((r as { details: string | null }).details, null) }));
  });

  app.get('/api/admin/generations', async (req) => {
    requireAdmin(req);
    return all(
      `SELECT s.id, s.created_at, u.username, s.card_id, s.status, s.description, s.skill_id, s.skill_version, s.policy_version,
              (SELECT COUNT(*) FROM gen_attempts a WHERE a.session_id = s.id) AS attempts,
              (SELECT a.status FROM gen_attempts a WHERE a.session_id = s.id ORDER BY a.attempt DESC LIMIT 1) AS last_report,
              s.error_detail
         FROM gen_sessions s JOIN users u ON u.id = s.user_id ORDER BY s.created_at DESC LIMIT 200`,
    );
  });

  app.get('/api/admin/generations/:id/attempts', async (req) => {
    requireAdmin(req);
    return all<{ report: string; manifest: string | null }>(
      'SELECT id, attempt, provider, model, status, report, manifest, draft, created_at FROM gen_attempts WHERE session_id = ? ORDER BY attempt',
      [(req.params as { id: string }).id],
    ).map((a) => ({ ...a, report: json.parse(a.report, null), manifest: json.parse(a.manifest, null) }));
  });

  app.get('/api/admin/dashboard', async (req) => {
    requireAdmin(req);
    const count = (sql: string, p: (string | number)[] = []) => one<{ n: number }>(sql, p)?.n ?? 0;
    return {
      sessions: all('SELECT status, COUNT(*) AS n FROM gen_sessions GROUP BY status ORDER BY n DESC'),
      tools: all('SELECT status, COUNT(*) AS n FROM tools GROUP BY status ORDER BY n DESC'),
      totals: {
        sessions: count('SELECT COUNT(*) AS n FROM gen_sessions'),
        attempts: count('SELECT COUNT(*) AS n FROM gen_attempts'),
        published: count("SELECT COUNT(*) AS n FROM gen_sessions WHERE status = 'published'"),
        refused: count("SELECT COUNT(*) AS n FROM gen_sessions WHERE status IN ('failed', 'refused')"),
        llmCalls: count('SELECT COUNT(*) AS n FROM llm_calls'),
        llmErrors: count('SELECT COUNT(*) AS n FROM llm_calls WHERE ok = 0'),
        firstAttempts: count('SELECT COUNT(*) AS n FROM gen_attempts WHERE attempt = 1'),
        firstTimeRight: count("SELECT COUNT(*) AS n FROM gen_attempts WHERE attempt = 1 AND status IN ('green','orange')"),
      },
      ruleFailures: all(
        `SELECT rule_id, severity, COUNT(*) AS total, SUM(CASE WHEN verdict = 'fail' THEN 1 ELSE 0 END) AS fails
           FROM check_results WHERE context = 'generation' GROUP BY rule_id, severity ORDER BY fails DESC, rule_id`,
      ),
      rescanFailures: all(
        `SELECT rule_id, COUNT(*) AS fails FROM check_results WHERE context = 'rescan' AND verdict = 'fail' GROUP BY rule_id ORDER BY fails DESC`,
      ),
      byDay: all(`SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS n FROM gen_sessions GROUP BY day ORDER BY day DESC LIMIT 14`),
      usage: platformUsage(),
    };
  });
}
