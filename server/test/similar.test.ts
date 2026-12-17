/**
 * Outils similaires : fiche technico-fonctionnelle rédigée après publication, vecteurs (clé de la plateforme),
 * recherche hybride sous contrôle des droits, proposition au cadrage et choix de l'utilisateur.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { seedUsers, type User } from '../src/core/auth.ts';
import { all, getDb, one, run } from '../src/core/db.ts';
import { summarize } from '../src/checks/types.ts';
import { buildApp } from '../src/http/server.ts';
import { loadModules } from '../src/modules/registry.ts';
import { embed, embeddingInfo, embeddingModel, saveEmbeddingSettings } from '../src/llm/embeddings.ts';
import { saveLiteLlmSettings } from '../src/llm/litellm.ts';
import { bm25, findSimilar, words } from '../src/catalog/similar.ts';
import { embedSpecs, regenerateSpec, scheduleSpec, specsSettled, toolSpecView } from '../src/catalog/specs.ts';
import { createSession, pendingJob, reviseDescription, sendMessage, sessionView, similarChoice } from '../src/pipeline/orchestrator.ts';

const REPORT = JSON.stringify(summarize([], 1, 1));
let alice: User;
let bob: User;
let admin: User;
const userOf = (name: string) => one<User>('SELECT id, username, display_name, role, active FROM users WHERE username = ?', [name])!;

function insertTool(id: string, owner: User, name: string, summary: string, opts: { visibility?: string; status?: string } = {}) {
  run(`INSERT INTO tools (id, owner_id, name, description, module_id, card_id, status, visibility, current_version) VALUES (?, ?, ?, ?, 'web-app', 'app', ?, ?, 1)`, [
    id,
    owner.id,
    name,
    summary,
    opts.status ?? 'published',
    opts.visibility ?? 'public',
  ]);
  run(
    `INSERT INTO tool_versions (tool_id, version, content, sha256, mime_type, file_name, prompt, provider, model, skill_id, skill_version, policy_version, deps_version, report, created_by)
     VALUES (?, 1, '<html><body>outil</body></html>', 'x', 'text/html', 'o.html', ?, 'mock', 'mock', 'html-app', 0, 0, 0, ?, ?)`,
    [id, JSON.stringify({ description: summary, plan: { summary, steps: [summary] } }), REPORT, owner.id],
  );
}

const BANQUE = 'Rapproche les relevés bancaires avec les écritures comptables et liste les écarts de pointage';
const DEMANDE = 'Je voudrais rapprocher mes relevés bancaires avec les écritures comptables du mois et voir les écarts';

async function as(username: string) {
  const app = await buildApp();
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: username } });
  const cookies = { forge_sid: login.cookies.find((c) => c.name === 'forge_sid')!.value };
  return (method: 'GET' | 'POST' | 'PUT', url: string, payload?: Record<string, unknown>) => app.inject({ method, url, cookies, ...(payload ? { payload } : {}) });
}

beforeAll(async () => {
  getDb();
  seedUsers();
  await loadModules();
  alice = userOf('alice');
  bob = userOf('bob');
  admin = userOf('admin');
  insertTool('t-banque', bob, 'Rapprochement bancaire', BANQUE);
  insertTool('t-prive', bob, 'Rapprochement bancaire (brouillon)', BANQUE, { visibility: 'private' });
  insertTool('t-archive', bob, 'Ancien rapprochement bancaire', BANQUE, { status: 'archived' });
  insertTool('t-partage', bob, 'Pointage des relevés', 'Pointe les relevés bancaires et les écritures comptables', { visibility: 'shared' });
  run('INSERT INTO tool_shares (tool_id, user_id) VALUES (?, ?)', ['t-partage', alice.id]);
  insertTool('t-conges', alice, 'Calcul des congés payés', 'Calcule les jours de congés payés acquis par salarié', { visibility: 'private' });
  for (const id of ['t-banque', 't-prive', 't-archive', 't-partage', 't-conges']) scheduleSpec(id, 1, id === 't-conges' ? alice.id : bob.id);
  await specsSettled();
});

afterAll(() => vi.unstubAllGlobals());

describe('fiche technico-fonctionnelle', () => {
  it("rédigée par l'IA après publication, avec la clé du concepteur, puis vectorisée", () => {
    const v = toolSpecView('t-banque', 1);
    expect(v.status).toBe('ready');
    expect(v.spec!.summary).toContain('Rapproche les relevés bancaires');
    expect(v.spec!.features.length).toBeGreaterThan(0);
    expect(v.indexed).toBe(true);
    const call = one<{ user_id: number; purpose: string }>("SELECT user_id, purpose FROM llm_calls WHERE purpose = 'spec' ORDER BY id LIMIT 1");
    expect(call).toMatchObject({ user_id: bob.id, purpose: 'spec' });
    const row = one<{ embedding_model: string; n: number }>("SELECT embedding_model, length(embedding) AS n FROM tool_specs WHERE tool_id = 't-banque'");
    expect(row).toMatchObject({ embedding_model: 'simulation' });
    expect(row!.n).toBeGreaterThan(0);
  });

  it('une rédaction en échec est notée, et se relance', async () => {
    insertTool('t-panne', alice, 'Outil [[mock:fiche-panne]]', 'Résumé quelconque');
    scheduleSpec('t-panne', 1, alice.id);
    await specsSettled();
    expect(toolSpecView('t-panne', 1)).toMatchObject({ status: 'error', spec: null });
    expect(toolSpecView('t-panne', 1).error).toMatch(/illisible/);
    run("UPDATE tools SET name = 'Outil réparé' WHERE id = 't-panne'");
    regenerateSpec('t-panne', alice);
    expect(toolSpecView('t-panne', 1).status).toBe('pending');
    await specsSettled();
    expect(toolSpecView('t-panne', 1).status).toBe('ready');
    expect(one("SELECT 1 FROM audit_log WHERE action = 'tool.spec' AND target_id = 't-panne'")).toBeTruthy();
  });

  it('consultable par le concepteur et les administrateurs seulement', async () => {
    expect((await (await as('alice'))('GET', '/api/tools/t-banque/spec')).statusCode).toBe(404);
    expect((await (await as('bob'))('GET', '/api/tools/t-banque/spec')).json()).toMatchObject({ status: 'ready', version: 1 });
    expect((await (await as('admin'))('GET', '/api/tools/t-banque/spec')).statusCode).toBe(200);
  });
});

describe('recherche des outils proches', () => {
  it('mots sans accents ni pluriels, BM25', () => {
    expect(words('Relevés bancaires')).toEqual(words('releve bancaire'));
    expect(words('les outils pour une application')).toEqual([]);
    const s = bm25(words('relevés bancaires'), [words('pointage des relevés bancaires'), words('congés payés')]);
    expect(s[0]).toBeGreaterThan(0);
    expect(s[1]).toBe(0);
  });

  it("droits d'abord : jamais l'outil privé d'un autre, ni un outil archivé", async () => {
    const ids = (u: User) => findSimilar(u, DEMANDE).then((r) => r.candidates.map((c) => c.id));
    const forAlice = await ids(alice);
    expect(forAlice).toContain('t-banque');
    expect(forAlice).toContain('t-partage');
    expect(forAlice).not.toContain('t-prive');
    expect(forAlice).not.toContain('t-archive');
    // Un administrateur voit tout, mais ne se voit proposer que ce qu'un membre pourrait ouvrir.
    expect(await ids(admin)).not.toContain('t-prive');
    // Ses propres outils, même privés, sont proposés à leur concepteur.
    expect(await ids(bob)).toContain('t-prive');
  });

  it('mots et sens combinés ; sans vecteurs, la recherche se fait par les mots seuls', async () => {
    const both = await findSimilar(alice, DEMANDE);
    expect(both.method).toBe('mots+sens');
    expect(both.candidates[0].score.meaning).not.toBeNull();
    run('UPDATE tool_specs SET embedding = NULL, embedding_model = NULL');
    const lexical = await findSimilar(alice, DEMANDE);
    expect(lexical.method).toBe('mots');
    expect(lexical.candidates.map((c) => c.id)).toContain('t-banque');
    expect(lexical.candidates[0].score.meaning).toBeNull();
    const ready = all<{ tool_id: string; version: number }>("SELECT tool_id, version FROM tool_specs WHERE status = 'ready'");
    await embedSpecs(ready.map((r) => ({ toolId: r.tool_id, version: r.version })));
    expect((await findSimilar(alice, DEMANDE)).method).toBe('mots+sens');
  });

  it("à défaut de fiche, la demande validée de l'outil sert de texte", async () => {
    insertTool('t-sans-fiche', bob, 'Export des immobilisations', "Exporte le tableau des immobilisations et des amortissements");
    const r = await findSimilar(alice, 'tableau des immobilisations avec les amortissements');
    const c = r.candidates.find((x) => x.id === 't-sans-fiche');
    expect(c?.sheet).toContain('Exporte le tableau des immobilisations');
  });
});

describe('proposition au cadrage', () => {
  const kinds = (id: string) => sessionView(id, alice, true, () => '').messages.map((m) => m.kind);
  const similarOf = (id: string) =>
    sessionView(id, alice, true, () => '').messages.find((m) => m.kind === 'similar')?.data as { tools: { id: string; why: string; inCatalog: boolean; mine: boolean }[] } | undefined;

  it("à la première analyse, l'IA signale les outils qui répondent au même besoin ; la demande attend le choix", async () => {
    const id = createSession({ user: alice, cardId: 'app', description: DEMANDE, files: [] });
    await pendingJob(id);
    const view = sessionView(id, alice, true, () => '');
    expect(view.status).toBe('similar');
    expect(kinds(id)).toEqual(['request', 'similar']);
    expect(view.plan).toBeNull();
    // Le plan mis de côté n'est pas envoyé au navigateur.
    expect(JSON.stringify(view.messages)).not.toContain('"next"');
    const tools = similarOf(id)!.tools;
    expect(tools.map((t) => t.id)).toContain('t-banque');
    expect(tools.every((t) => ['t-banque', 't-partage'].includes(t.id))).toBe(true);
    expect(tools.find((t) => t.id === 't-banque')).toMatchObject({ inCatalog: true, mine: false });
    const a = one<{ details: string }>("SELECT details FROM audit_log WHERE action = 'session.similar' AND target_id = ?", [id]);
    expect(JSON.parse(a!.details)).toMatchObject({ method: 'mots+sens', proposed: expect.arrayContaining(['t-banque']) });

    // « Créer quand même » : le plan mis de côté apparaît, sans nouvel appel à l'IA.
    const calls = () => one<{ n: number }>("SELECT COUNT(*) AS n FROM llm_calls WHERE session_id = ? AND purpose = 'analyze'", [id])!.n;
    const before = calls();
    similarChoice(id, alice, 'dismiss');
    expect(sessionView(id, alice, true, () => '').status).toBe('plan');
    expect(kinds(id)).toEqual(['request', 'similar', 'plan']);
    expect(calls()).toBe(before);

    // Une seule fois par demande : une demande reformulée ne repropose rien.
    reviseDescription(id, alice, `${DEMANDE}, avec un export Excel`);
    await pendingJob(id);
    expect(kinds(id).filter((x) => x === 'similar')).toHaveLength(1);
  });

  it("un identifiant inventé par l'IA est ignoré ; aucun outil retenu : pas de message", async () => {
    const id = createSession({ user: alice, cardId: 'app', description: `${DEMANDE} [[mock:similaire-inconnu]]`, files: [] });
    await pendingJob(id);
    expect(similarOf(id)!.tools.map((t) => t.id)).not.toContain('t_inconnu');

    const none = createSession({ user: alice, cardId: 'app', description: `${DEMANDE} [[mock:pas-similaire]]`, files: [] });
    await pendingJob(none);
    expect(kinds(none)).not.toContain('similar');
    const a = one<{ details: string }>("SELECT details FROM audit_log WHERE action = 'session.similar' AND target_id = ?", [none]);
    expect(JSON.parse(a!.details).proposed).toEqual([]);
  });

  it('écrire pendant la pause vaut « créer quand même » : le message complète la demande', async () => {
    const id = createSession({ user: alice, cardId: 'app', description: DEMANDE, files: [] });
    await pendingJob(id);
    expect(sessionView(id, alice, true, () => '').status).toBe('similar');
    sendMessage(id, alice, 'Il me faut aussi un export Excel des écarts');
    await pendingJob(id);
    expect(kinds(id)).toEqual(['request', 'similar', 'plan', 'message', 'plan']);
    expect(sessionView(id, alice, true, () => '').messages.find((m) => m.kind === 'similar')!.data).toMatchObject({ choices: [{ choice: 'dismiss' }] });
  });

  it('une demande sans rapport ne propose rien', async () => {
    const id = createSession({ user: alice, cardId: 'app', description: 'Un petit calculateur de TVA pour préparer mes devis clients', files: [] });
    await pendingJob(id);
    expect(kinds(id)).not.toContain('similar');
  });

  it("choix de l'utilisateur : s'abonner, ouvrir, créer quand même (audit) ; jamais un outil non proposé", async () => {
    const id = createSession({ user: alice, cardId: 'app', description: DEMANDE, files: [] });
    await pendingJob(id);
    const a = await as('alice');
    expect((await a('POST', `/api/sessions/${id}/similar`, { choice: 'subscribe', toolId: 't-prive' })).statusCode).toBe(404);
    expect((await a('POST', `/api/sessions/${id}/similar`, { choice: 'subscribe', toolId: 't-banque' })).statusCode).toBe(200);
    expect(one('SELECT 1 FROM tool_subscriptions WHERE user_id = ? AND tool_id = ?', [alice.id, 't-banque'])).toBeTruthy();
    // S'abonner ne relance pas la demande : elle attend toujours.
    expect(sessionView(id, alice, true, () => '').status).toBe('similar');
    // Essai dans la visionneuse et documentation lue : notés, la demande attend toujours.
    expect((await a('POST', `/api/sessions/${id}/similar`, { choice: 'try', toolId: 't-banque' })).statusCode).toBe(200);
    expect((await a('POST', `/api/sessions/${id}/similar`, { choice: 'doc', toolId: 't-banque' })).statusCode).toBe(200);
    expect(sessionView(id, alice, true, () => '').status).toBe('similar');
    expect((await a('POST', `/api/sessions/${id}/similar`, { choice: 'dismiss' })).statusCode).toBe(200);
    expect(similarOf(id)).toMatchObject({ choices: [{ choice: 'subscribe', toolId: 't-banque' }, { choice: 'try' }, { choice: 'doc' }, { choice: 'dismiss' }] });
    expect(all("SELECT 1 FROM audit_log WHERE action = 'session.similar-choice' AND target_id = ?", [id])).toHaveLength(4);
    // La demande d'un autre utilisateur.
    expect((await (await as('bob'))('POST', `/api/sessions/${id}/similar`, { choice: 'dismiss' })).statusCode).toBe(404);
  });
});

describe('vecteurs : clé de la plateforme', () => {
  it("réglages réservés à l'administration ; la clé est chiffrée et jamais renvoyée", async () => {
    expect((await (await as('alice'))('GET', '/api/admin/embeddings')).statusCode).toBe(403);
    const ad = await as('admin');
    const put = await ad('PUT', '/api/admin/embeddings', { model: 'ada002', key: 'sk-plateforme-9876' });
    expect(put.statusCode).toBe(200);
    expect(put.body).not.toContain('sk-plateforme');
    const got = (await ad('GET', '/api/admin/embeddings')).json();
    expect(got.settings).toMatchObject({ model: 'ada002', hasKey: true, keyHint: '…9876' });
    expect(JSON.stringify(got)).not.toContain('sk-plateforme');
    expect(one<{ value: string }>("SELECT value FROM app_settings WHERE key = 'embeddings'")!.value).not.toContain('sk-plateforme');
    // Modèle changé sans retoucher la clé : elle est gardée.
    await ad('PUT', '/api/admin/embeddings', { model: 'ada002' });
    expect(embeddingInfo()).toMatchObject({ hasKey: true });
  });

  it('administration : fiches manquantes rédigées à la demande, vecteurs recalculés', async () => {
    const ad = await as('admin');
    const before = (await ad('GET', '/api/admin/embeddings')).json().specs;
    expect(before.missing).toBeGreaterThan(0);
    expect((await (await as('alice'))('POST', '/api/admin/specs/generate')).statusCode).toBe(403);
    const r = (await ad('POST', '/api/admin/specs/generate')).json();
    expect(r.started).toBe(before.missing);
    await specsSettled();
    const after = (await ad('GET', '/api/admin/embeddings')).json().specs;
    expect(after).toMatchObject({ missing: 0, ready: after.published, indexed: after.published });
    // Rédigées avec la clé de l'administrateur.
    expect(one("SELECT 1 FROM llm_calls WHERE purpose = 'spec' AND user_id = ?", [admin.id])).toBeTruthy();
    run('UPDATE tool_specs SET embedding = NULL, embedding_model = NULL');
    // Toutes les fiches prêtes, celles des outils archivés comprises (un outil désarchivé redevient trouvable).
    const re = (await ad('POST', '/api/admin/specs/reindex')).json();
    expect(re.done).toBe(after.published + 1);
    expect(re.specs.indexed).toBe(after.published);
    expect(one("SELECT 1 FROM audit_log WHERE action = 'specs.reindex'")).toBeTruthy();
  });

  it("avec le proxy : /v1/embeddings avec la clé de la plateforme, consommation au nom de la plateforme", async () => {
    saveLiteLlmSettings({ endpoint: 'https://litellm.test', defaultModel: null, timeoutMs: 60_000, maxOutputTokens: 8000, shareFiles: 'auto', reasoningEffort: 'auto' });
    saveEmbeddingSettings({ model: 'ada002', key: 'sk-plateforme-9876' });
    const f = vi.fn(async (url: string) =>
      url.endsWith('/embeddings')
        ? new Response(JSON.stringify({ data: [{ index: 1, embedding: [0, 2] }, { index: 0, embedding: [3, 4] }], usage: { prompt_tokens: 7 } }), { status: 200 })
        : new Response('{}', { status: 404 }),
    );
    vi.stubGlobal('fetch', f);
    const r = await embed(['a', 'b'], 'essai');
    expect(r.model).toBe('ada002');
    expect([...r.vectors[0]].map((x) => Math.round(x * 10) / 10)).toEqual([0.6, 0.8]);
    expect([...r.vectors[1]]).toEqual([0, 1]);
    const [url, init] = (f.mock.calls as unknown as [string, RequestInit][]).find(([u]) => u.endsWith('/embeddings'))!;
    expect(url).toBe('https://litellm.test/v1/embeddings');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer sk-plateforme-9876');
    expect(JSON.parse(init.body as string)).toEqual({ model: 'ada002', input: ['a', 'b'] });
    const log = one<{ user_id: number | null; provider: string; input_tokens: number }>("SELECT user_id, provider, input_tokens FROM llm_calls WHERE purpose = 'embedding:essai'");
    expect(log).toEqual({ user_id: null, provider: 'litellm-plateforme', input_tokens: 7 });

    // Clé refusée : erreur explicite, appel journalisé en échec.
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"error":"no"}', { status: 401 })));
    await expect(embed(['a'], 'essai')).rejects.toThrow(/Clé de la plateforme refusée/);

    // Sans clé : pas de vecteurs, la recherche continue par les mots (aucun outil n'a de vecteur « ada002 »).
    saveEmbeddingSettings({ model: 'ada002', key: null });
    expect(embeddingModel()).toBeNull();
    expect((await findSimilar(alice, DEMANDE)).method).toBe('mots');
    run("DELETE FROM app_settings WHERE key IN ('litellm', 'embeddings')");
    vi.unstubAllGlobals();
  });
});
