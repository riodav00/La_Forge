/**
 * Limites des workflows : réglages de l'administration (versionnés), limites propres à un workflow, quotas des
 * connecteurs (journalier : arrêt motivé ; par minute : appels cadencés), et skills des workflows.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { seedUsers, type User } from '../src/core/auth.ts';
import { loadConnectorsFromDisk, saveConnector, setConnectorStatus, type ConnectorsDoc } from '../src/core/connectors.ts';
import { getDb, one, run } from '../src/core/db.ts';
import { callOperation, connectorQuota, errorKind } from '../src/connectors/gateway.ts';
import { buildApp } from '../src/http/server.ts';
import { loadModules } from '../src/modules/registry.ts';
import { workflowSkills } from '../src/workflows/assistant.ts';
import { execute, type EngineLimits } from '../src/workflows/engine.ts';
import { PlanSchema } from '../src/workflows/plan.ts';
import { runLimits } from '../src/workflows/runs.ts';
import { DEFAULTS, effectiveLimits, workflowSettings } from '../src/workflows/settings.ts';
import { verifyPlan } from '../src/workflows/verify.ts';

const SEARCH = 'entreprises.rechercher';
const lit = (value: unknown) => ({ kind: 'literal', value });
const ref = (path: string) => ({ kind: 'ref', path });
const noFiles = {
  list: async () => [],
  read: async () => ({}),
  write: async () => ({}),
  move: async () => ({}),
} as never;
const LIMITS: EngineLimits = { maxIterations: 100, maxStepExecutions: 500, maxConnectorCalls: 50, maxValueKb: 64, maxRows: 1000 };

let alice: User;
let admin: User;
const fetchMock = vi.fn<typeof fetch>();
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function catalog(patch: (d: ConnectorsDoc) => void = () => undefined) {
  const d = structuredClone(loadConnectorsFromDisk());
  patch(d);
  for (const c of d.connectors) {
    saveConnector(c, admin.id, { comment: 'test' });
    setConnectorStatus(c.id, c.status);
  }
}

async function session(username: string) {
  const app = await buildApp();
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: username } });
  const cookies = { forge_sid: login.cookies.find((c) => c.name === 'forge_sid')!.value };
  return (method: 'GET' | 'PUT' | 'POST', url: string, payload?: unknown) =>
    app.inject({ method, url, cookies, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });
}

/** Une boucle qui appelle l'Annuaire une fois par élément. */
const loopPlan = (extra: Record<string, unknown> = {}) =>
  PlanSchema.parse({
    name: 'Boucle',
    trigger: { type: 'manual', inputs: [{ name: 'liste', label: 'Liste', type: 'string' }] },
    ...extra,
    steps: [
      { id: 'boucle', type: 'for_each', items: ref('inputs.liste'), as: 'x', steps: [{ id: 'appel', type: 'connector', operation: SEARCH, input: { q: ref('x') }, on_error: { action: 'continue' } }] },
    ],
  });

beforeAll(async () => {
  getDb();
  seedUsers();
  await loadModules();
  const u = (name: string) => one<User>('SELECT id, username, display_name, role, active FROM users WHERE username = ?', [name])!;
  alice = u('alice');
  admin = u('admin');
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  fetchMock.mockReset();
  run('DELETE FROM connector_calls');
  run("DELETE FROM config_versions WHERE kind IN ('workflows', 'connectors')");
  run('DELETE FROM connector_versions');
  run('DELETE FROM connectors');
  run("DELETE FROM app_settings WHERE key = 'connectors.seeded'");
});
afterAll(() => vi.unstubAllGlobals());

describe("réglages de l'administration", () => {
  it('15 min et 1000 appels par défaut ; modifiables par un administrateur seulement, versionnés, bornés', async () => {
    expect(DEFAULTS.limits).toMatchObject({ timeoutMs: 900_000, maxConnectorCalls: 1000 });
    expect(workflowSettings().limits).toMatchObject({ timeoutMs: 900_000, maxConnectorCalls: 1000 });
    const asAdmin = await session('admin');
    const asAlice = await session('alice');

    const got = (await asAdmin('GET', '/api/admin/workflow-settings')).json();
    expect(got).toMatchObject({ version: 0, settings: { limits: { timeoutMs: 900_000 } } });
    expect(got.quotas.find((q: { id: string }) => q.id === 'entreprises')).toMatchObject({ perUserPerDay: expect.any(Number), perUserPerMinute: expect.any(Number) });
    expect((await asAlice('GET', '/api/admin/workflow-settings')).statusCode).toBe(403);

    const settings = { ...got.settings, limits: { ...got.settings.limits, timeoutMs: 30 * 60_000, maxConnectorCalls: 2000 } };
    const put = await asAdmin('PUT', '/api/admin/workflow-settings', { settings, comment: 'fin de mois' });
    expect(put.json()).toMatchObject({ version: 1, settings: { limits: { timeoutMs: 1_800_000, maxConnectorCalls: 2000 } } });
    expect(workflowSettings().limits.timeoutMs).toBe(1_800_000);
    expect((await asAdmin('GET', '/api/workflows/catalog')).json().limits).toMatchObject({ timeoutMs: 1_800_000, maxConnectorCalls: 2000 });
    expect((await asAdmin('GET', '/api/admin/workflow-settings')).json().versions[0]).toMatchObject({ version: 1, comment: 'fin de mois', author: 'admin' });

    // Hors bornes (5 h) : refusé, rien n'est enregistré.
    const bad = await asAdmin('PUT', '/api/admin/workflow-settings', { settings: { ...settings, limits: { ...settings.limits, timeoutMs: 5 * 3_600_000 } } });
    expect(bad.statusCode).toBe(400);
    expect(workflowSettings().limits.timeoutMs).toBe(1_800_000);
    expect((await asAlice('PUT', '/api/admin/workflow-settings', { settings })).statusCode).toBe(403);
  });
});

describe("limites d'un workflow", () => {
  it('plus basses que les plafonds : elles s’appliquent ; plus hautes : le plafond s’applique, et la vérification le dit', () => {
    catalog();
    const small = loopPlan({ limits: { timeout_min: 5, connector_calls: 30 } });
    expect(effectiveLimits(small)).toMatchObject({ timeoutMs: 300_000, maxConnectorCalls: 30, maxIterations: 1000 });
    expect(verifyPlan(small).issues).toEqual([]);

    const big = loopPlan({ limits: { timeout_min: 60, connector_calls: 5000 } });
    expect(effectiveLimits(big)).toMatchObject({ timeoutMs: 900_000, maxConnectorCalls: 1000 });
    const messages = verifyPlan(big).issues.map((i) => i.message);
    expect(messages).toContain("Durée maximale : 60 min demandées, mais l'administration plafonne une exécution à 15 min ; ce plafond s'appliquera.");
    expect(messages).toContain("Appels de connecteurs : 5000 demandés, mais l'administration plafonne une exécution à 1000 ; ce plafond s'appliquera.");
    expect(verifyPlan(big).ok).toBe(true); // des avertissements, pas des erreurs
    expect(PlanSchema.safeParse({ ...big, limits: { timeout_min: 0 } }).success).toBe(false);
  });

  it('au-dessus du quota journalier, ou trop d’appels pour la durée au rythme par minute : la vérification explique pourquoi', () => {
    catalog((d) => (d.connectors.find((c) => c.id === 'entreprises')!.limits = { perUserPerMinute: 30, perUserPerDay: 500, maxPerSecond: 5 }));
    const messages = verifyPlan(loopPlan({ limits: { connector_calls: 800, timeout_min: 10 } })).issues.map((i) => i.message);
    expect(messages.some((m) => m.includes("n'accepte que 500 appels par jour et par agent (fiche du connecteur) : l'exécution s'arrêtera à ce quota"))).toBe(true);
    expect(messages.some((m) => m.includes('accepte 30 appels par minute : 500 appels demandent au moins 17 min, plus que la durée maximale (10 min)'))).toBe(true);
  });
});

describe('quotas des connecteurs', () => {
  it("au lancement, chaque connecteur reçoit ce qui reste de son quota du jour ; épuisé, le lancement est refusé et motivé", () => {
    catalog((d) => (d.connectors.find((c) => c.id === 'entreprises')!.limits = { perUserPerMinute: 30, perUserPerDay: 5, maxPerSecond: 5 }));
    for (let i = 0; i < 3; i++) run("INSERT INTO connector_calls (user_id, connector, operation, ok) VALUES (?, 'entreprises', 'rechercher', 1)", [alice.id]);
    const c = loadConnectorsFromDisk().connectors.find((x) => x.id === 'entreprises')!;
    expect(connectorQuota({ ...c, limits: { ...c.limits, perUserPerDay: 5 } }, alice.id)).toMatchObject({ usedToday: 3, remainingToday: 2 });
    const l = runLimits(loopPlan(), [SEARCH], alice);
    expect(l.connectorBudgets.entreprises.max).toBe(2);
    expect(l.connectorBudgets.entreprises.reason).toContain('5 appels par jour et par agent (fiche du connecteur), dont 2 restaient au lancement');

    for (let i = 0; i < 2; i++) run("INSERT INTO connector_calls (user_id, connector, operation, ok) VALUES (?, 'entreprises', 'rechercher', 1)", [alice.id]);
    expect(() => runLimits(loopPlan(), [SEARCH], alice)).toThrow(/accepte 5 appels par jour et par agent \(fiche du connecteur\)\. Réessayez demain/);
  });

  it("le budget d'un connecteur arrête l'exécution avec sa raison, même avec « En cas d'erreur : continuer »", async () => {
    const call = vi.fn(async () => ({ ok: true }));
    const r = await execute(loopPlan(), {
      inputs: { liste: ['a', 'b', 'c', 'd'] },
      host: { call, files: noFiles },
      limits: { ...LIMITS, connectorBudgets: { entreprises: { max: 2, reason: 'Quota du service « Annuaire » atteint.' } } },
      mode: 'simulation',
    });
    expect(r).toMatchObject({ status: 'failure', message: 'Quota du service « Annuaire » atteint.', failedStep: 'appel', recovered: 0 });
    expect(call).toHaveBeenCalledTimes(2);

    // Quota du jour refusé par la passerelle : jamais contourné non plus.
    const refused = vi.fn(async () => {
      throw Object.assign(new Error('Quota atteint : …'), { kind: 'daily_quota' });
    });
    const r2 = await execute(loopPlan(), { inputs: { liste: ['a', 'b'] }, host: { call: refused, files: noFiles }, limits: LIMITS, mode: 'simulation' });
    expect(r2).toMatchObject({ status: 'failure', message: 'Quota atteint : …', recovered: 0 });
    expect(refused).toHaveBeenCalledTimes(1);
  });

  it('passerelle : le quota du jour est refusé (sans être compté) ; pour un workflow, le quota par minute est attendu, pas refusé', async () => {
    catalog((d) => (d.connectors.find((c) => c.id === 'entreprises')!.limits = { perUserPerMinute: 1, perUserPerDay: 3, maxPerSecond: 5 }));
    fetchMock.mockImplementation(async () => json({ total_results: 0, results: [] }));
    // Un appel vieux de 59 s occupe la minute : un outil est refusé, un workflow attend qu'il en sorte (~1 s).
    run("INSERT INTO connector_calls (user_id, connector, operation, ok, at) VALUES (?, 'entreprises', 'rechercher', 1, datetime('now', '-59 seconds'))", [alice.id]);
    await expect(callOperation(SEARCH, { q: 'abc' }, { userId: alice.id, declared: [SEARCH] })).rejects.toThrow(/1 appels par minute/);
    const t0 = Date.now();
    await callOperation(SEARCH, { q: 'abc' }, { userId: alice.id, declared: [SEARCH], workflowRunId: 1 });
    expect(Date.now() - t0).toBeGreaterThan(500);
    expect(Date.now() - t0).toBeLessThan(5000);

    run("INSERT INTO connector_calls (user_id, connector, operation, ok) VALUES (?, 'entreprises', 'rechercher', 1)", [alice.id]);
    const n = one<{ n: number }>('SELECT COUNT(*) AS n FROM connector_calls')!.n;
    const e = await callOperation(SEARCH, { q: 'abc' }, { userId: alice.id, declared: [SEARCH], workflowRunId: 1 }).catch((x: unknown) => x);
    expect((e as Error).message).toMatch(/accepte 3 appels par jour et par agent \(fiche du connecteur\)/);
    expect(errorKind(e)).toBe('daily_quota');
    expect(one<{ n: number }>('SELECT COUNT(*) AS n FROM connector_calls')!.n).toBe(n);
  });

  it('le catalogue des workflows donne à chaque agent ses quotas restants', async () => {
    catalog();
    run("INSERT INTO connector_calls (user_id, connector, operation, ok) VALUES (?, 'entreprises', 'rechercher', 1)", [alice.id]);
    const asAlice = await session('alice');
    const q = (await asAlice('GET', '/api/workflows/catalog')).json().quotas.find((x: { connector: string }) => x.connector === 'entreprises');
    expect(q).toMatchObject({ usedToday: 1, remainingToday: q.perUserPerDay - 1 });
  });
});

describe('skills des workflows', () => {
  it("leur savoir-faire est éditable dans la console ; ils n'apparaissent pas parmi les capacités des outils HTML", async () => {
    const skills = workflowSkills();
    expect(skills.map((s) => s.id).sort()).toEqual(['workflow-enrichissement', 'workflow-fichiers']);
    const enrich = skills.find((s) => s.id === 'workflow-enrichissement')!;
    expect(enrich.skill.instructions).toContain('QUOTAS');
    expect(PlanSchema.safeParse(JSON.parse(enrich.skill.examples[0].content)).success).toBe(true);
    const fichiers = skills.find((s) => s.id === 'workflow-fichiers')!;
    expect(verifyPlan(PlanSchema.parse(JSON.parse(fichiers.skill.examples[0].content))).issues.filter((i) => i.severity === 'error')).toEqual([]);

    const asAdmin = await session('admin');
    expect((await asAdmin('GET', '/api/admin/skills')).json().filter((s: { module: string }) => s.module === 'workflows')).toHaveLength(2);
    const caps = (await asAdmin('GET', '/api/admin/capabilities')).json();
    expect(caps.skills.map((s: { id: string }) => s.id)).not.toContain('workflow-fichiers');
  });
});

describe('les workflows parmi les outils', () => {
  it("une carte « Automatiser un traitement » dans « Créer un outil », tant que les workflows sont ouverts ; exemples tirés des skills", async () => {
    const asAdmin = await session('admin');
    const asAlice = await session('alice');
    const card = (await asAlice('GET', '/api/cards')).json().find((c: { kind: string }) => c.kind === 'workflow');
    expect(card).toMatchObject({ id: 'workflow', title: 'Automatiser un traitement', moduleId: 'workflows' });
    expect(card.examples).toContain(workflowSkills().find((s) => s.id === 'workflow-fichiers')!.skill.examples[0].request);
    expect((await asAlice('GET', '/api/cards')).json().filter((c: { kind: string }) => c.kind === 'tool').length).toBeGreaterThan(0);

    const settings = (await asAdmin('GET', '/api/admin/workflow-settings')).json().settings;
    await asAdmin('PUT', '/api/admin/workflow-settings', { settings: { ...settings, enabled: false } });
    expect((await asAlice('GET', '/api/cards')).json().some((c: { kind: string }) => c.kind === 'workflow')).toBe(false);
  });

  it('« Mes outils » liste les workflows en cours et archivés ensemble (archived=all)', async () => {
    const asAlice = await session('alice');
    const plan = { name: 'A', steps: [] };
    const a = (await asAlice('POST', '/api/workflows', { plan })).json().id;
    const b = (await asAlice('POST', '/api/workflows', { plan: { ...plan, name: 'B' } })).json().id;
    await asAlice('PUT', `/api/workflows/${b}/archived`, { archived: true });
    const ids = (q: string) => asAlice('GET', `/api/workflows${q}`).then((r) => r.json().workflows.map((w: { id: string }) => w.id));
    expect(await ids('')).toContain(a);
    expect(await ids('')).not.toContain(b);
    expect(await ids('?archived=1')).toEqual([b]);
    expect(await ids('?archived=all')).toEqual(expect.arrayContaining([a, b]));
  });
});
