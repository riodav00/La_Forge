/** Consommation de l'IA, budget LiteLLM (/key/info) et économies réalisées grâce aux outils. Aucun appel réseau réel. */
import { clearKeyModels, saveRouting } from '../src/llm/routing.ts';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createUser } from '../src/core/auth.ts';
import { getDb, one, run } from '../src/core/db.ts';
import { callLlm, providerForUser } from '../src/llm/gateway.ts';
import { llmUserMessage } from '../src/llm/explain.ts';
import { LlmBudgetError } from '../src/llm/types.ts';
import { budgetLevel, clearBudgetCache, keyBudget, saveLiteLlmSettings, setUserKey } from '../src/llm/litellm.ts';
import { leaderboards, modelUsage, saveUsageSettings, toolUsage, USAGE_DEFAULTS, userBudget, userDashboard } from '../src/usage/usage.ts';

let alice: number;
let bob: number;

beforeAll(() => {
  getDb();
  alice = createUser('usage-alice', 'Alice', 'pass', 'user');
  bob = createUser('usage-bob', 'Bob', 'pass', 'user');
});

afterEach(() => {
  run("DELETE FROM app_settings WHERE key IN ('litellm', 'usage', 'llm_routing')");
  clearKeyModels();
  run('DELETE FROM user_llm');
  clearBudgetCache();
  vi.unstubAllGlobals();
});

const enable = () => saveLiteLlmSettings({ endpoint: 'https://litellm.test', defaultModel: 'm', timeoutMs: 60_000, maxOutputTokens: 8000, shareFiles: 'auto', reasoningEffort: 'auto' });

function session(id: string, userId: number, extra: { mode?: string; base?: string } = {}) {
  run(
    "INSERT INTO gen_sessions (id, user_id, module_id, card_id, skill_id, status, description, mode, base_tool_id) VALUES (?, ?, 'web-app', 'c', 's', 'published', 'd', ?, ?)",
    [id, userId, extra.mode ?? 'new', extra.base ?? null],
  );
}

function call(sessionId: string, userId: number, purpose: string, input: number, output: number, cost: number | null) {
  run('INSERT INTO llm_calls (session_id, user_id, purpose, provider, model, ok, input_tokens, output_tokens, cost_usd) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)', [
    sessionId,
    userId,
    purpose,
    'litellm',
    'm',
    input,
    output,
    cost,
  ]);
}

function tool(id: string, ownerId: number, sessionId: string) {
  run("INSERT INTO tools (id, owner_id, name, description, module_id, card_id, status, visibility, current_version) VALUES (?, ?, ?, '', 'web-app', 'c', 'published', 'public', 1)", [
    id,
    ownerId,
    `Outil ${id}`,
  ]);
  run(
    `INSERT INTO tool_versions (tool_id, version, content, sha256, mime_type, file_name, prompt, provider, model, skill_id, skill_version, policy_version, deps_version, report, session_id, created_by)
     VALUES (?, 1, '<html>', 'x', 'text/html', 'o.html', '{}', 'litellm', 'm', 's', 1, 1, 1, '{}', ?, ?)`,
    [id, sessionId, ownerId],
  );
}

const open = (toolId: string, userId: number, at: string) =>
  run("INSERT INTO audit_log (user_id, action, target_type, target_id, at) VALUES (?, 'tool.open', 'tool', ?, ?)", [userId, toolId, at]);

describe('Journalisation de la consommation', () => {
  it('enregistre Tokens, coût LiteLLM et utilisateur de chaque appel', async () => {
    enable();
    setUserKey(alice, 'sk-alice-usage');
    saveRouting({ models: [{ model: 'gpt-x', uses: ['build'], rank: 50 }] });
    session('s-log', alice);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        String(url).endsWith('/model/info')
          ? new Response(JSON.stringify({ data: [] }), { status: 200 })
          : new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 1200, completion_tokens: 300 } }), {
              status: 200,
              headers: { 'x-litellm-response-cost': '0.0042' },
            }),
      ),
    );
    await callLlm((await providerForUser(alice, 'build')), { purpose: 'generate', system: 's', messages: [{ role: 'user', content: 'u' }] }, 's-log');
    const row = one<Record<string, unknown>>('SELECT user_id, input_tokens, output_tokens, cost_usd, tokens_estimated FROM llm_calls WHERE session_id = ?', ['s-log']);
    expect(row).toMatchObject({ user_id: alice, input_tokens: 1200, output_tokens: 300, cost_usd: 0.0042, tokens_estimated: 0 });
  });

  it('sans usage annoncé, estime les Tokens et calcule le coût avec les prix du modèle', async () => {
    enable();
    setUserKey(alice, 'sk-alice-usage');
    saveRouting({ models: [{ model: 'gpt-prix', uses: ['build'], rank: 50 }] });
    session('s-est', alice);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        String(url).endsWith('/model/info')
          ? new Response(JSON.stringify({ data: [{ model_name: 'gpt-prix', model_info: { input_cost_per_token: 0.000001, output_cost_per_token: 0.00001 } }] }), { status: 200 })
          : new Response(JSON.stringify({ choices: [{ message: { content: 'x'.repeat(400) } }] }), { status: 200 }),
      ),
    );
    await callLlm((await providerForUser(alice, 'build')), { purpose: 'generate', system: 'y'.repeat(4000), messages: [{ role: 'user', content: '' }] }, 's-est');
    const row = one<{ input_tokens: number; output_tokens: number; cost_usd: number; tokens_estimated: number }>('SELECT * FROM llm_calls WHERE session_id = ?', ['s-est'])!;
    expect(row).toMatchObject({ input_tokens: 1000, output_tokens: 100, tokens_estimated: 1 });
    expect(row.cost_usd).toBeCloseTo(1000 * 0.000001 + 100 * 0.00001, 10);
  });
});

describe('Budget LiteLLM (/key/info)', () => {
  it('niveaux d’alerte à 80 % et 90 %', () => {
    expect(budgetLevel(null)).toBe('none');
    expect(budgetLevel(0.5)).toBe('ok');
    expect(budgetLevel(0.8)).toBe('warning');
    expect(budgetLevel(0.93)).toBe('critical');
    expect(budgetLevel(1.02)).toBe('exceeded');
  });

  it('lit dépense, budget, période et date de renouvellement de la clé', async () => {
    enable();
    const f = vi.fn(async () =>
      new Response(JSON.stringify({ key: 'k', info: { spend: 8.5, max_budget: 10, budget_duration: '30d', budget_reset_at: '2027-01-01T00:00:00Z' } }), { status: 200 }),
    );
    vi.stubGlobal('fetch', f);
    const b = await keyBudget('sk-budget');
    expect(b).toMatchObject({ spend: 8.5, maxBudget: 10, duration: '30d', resetAt: '2027-01-01T00:00:00Z', level: 'warning' });
    expect(b?.ratio).toBeCloseTo(0.85);
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://litellm.test/key/info');
    expect(init.headers).toMatchObject({ authorization: 'Bearer sk-budget' });
  });

  it('budgets multiples (budget_limits) : retient celui qui bloquera en premier', async () => {
    enable();
    setUserKey(bob, 'sk-bob-multi');
    const info = {
      spend: 6.92,
      max_budget: null,
      budget_duration: '24h',
      budget_reset_at: '2026-12-16T00:00:00+00:00',
      budget_limits: [
        { reset_at: '2026-12-16T00:00:00+00:00', max_budget: 20, budget_duration: '24h' },
        { reset_at: '2027-01-01T00:00:00+00:00', max_budget: 20, budget_duration: '30d' },
      ],
      budget_limits_usage: { '24h': { current_spend: 4.9862 }, '30d': { current_spend: 16.5 } },
    };
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ info }), { status: 200 })));
    const b = (await userBudget(bob)).budget!;
    expect(b).toMatchObject({ spend: 16.5, maxBudget: 20, duration: '30d', resetAt: '2027-01-01T00:00:00+00:00', level: 'warning' });
    expect(b.windows.map((w) => [w.duration, w.level])).toEqual([
      ['30d', 'warning'],
      ['24h', 'ok'],
    ]);
  });

  it('sans budget : consommation seule ; route indisponible : pas d’indicateur', async () => {
    enable();
    setUserKey(bob, 'sk-bob-sans-budget');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ info: { spend: 1.2, max_budget: null } }), { status: 200 })));
    expect((await userBudget(bob)).budget).toMatchObject({ spend: 1.2, maxBudget: null, level: 'none' });
    clearBudgetCache();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('interdit', { status: 403 })));
    expect((await userBudget(bob)).budget).toBeNull();
  });
});

describe('Budget épuisé : refus net', () => {
  const REFUS = JSON.stringify({ error: { message: 'ExceededBudget: Key over 30d budget. Spend=$20.1040, Limit=$20.00', type: 'budget_exceeded', code: '429' } });
  const info = (spent30d: number) => ({
    info: {
      spend: 4,
      max_budget: null,
      budget_limits: [
        { reset_at: '2026-12-16T00:00:00+00:00', max_budget: 20, budget_duration: '24h' },
        { reset_at: '2027-01-01T00:00:00+00:00', max_budget: 20, budget_duration: '30d' },
      ],
      budget_limits_usage: { '24h': { current_spend: 4 }, '30d': { current_spend: spent30d } },
    },
  });
  const stub = (spent30d: () => number) => {
    const completions = vi.fn(async () => new Response(REFUS, { status: 429 }));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/key/info')) return new Response(JSON.stringify(info(spent30d())), { status: 200 });
        if (url.includes('/chat/completions')) return completions();
        return new Response('{}', { status: 404 });
      }),
    );
    return completions;
  };
  const req = { system: 's', messages: [{ role: 'user' as const, content: 'x' }], purpose: 'analyze' as const };

  it('refus du proxy : jamais relancé, message avec montants, période et date de renouvellement', async () => {
    enable();
    setUserKey(alice, 'sk-alice-budget');
    saveRouting({ models: [{ model: 'm', uses: ['build'], rank: 50 }] });
    const completions = stub(() => 19.9); // l'indicateur n'a pas encore vu le dépassement
    const err = await callLlm((await providerForUser(alice, 'build')), req, undefined, alice).catch((e) => e);
    expect(err).toBeInstanceOf(LlmBudgetError);
    expect(completions).toHaveBeenCalledTimes(1);
    expect(err.budget).toMatchObject({ spend: 20.104, maxBudget: 20, duration: '30d', resetAt: '2027-01-01T00:00:00+00:00' });
    const msg = llmUserMessage(err, 'analyser votre demande');
    expect(msg).toContain('votre budget d\'IA est épuisé (20,10 $ dépensés sur 20,00 $ sur 30 jours)');
    expect(msg).toContain('1 janvier 2027');
    expect(msg).not.toMatch(/ExceededBudget|\{/);
  });

  it('budget déjà épuisé : aucun appel au modèle ; budget relevé : l’appel repart aussitôt', async () => {
    enable();
    setUserKey(alice, 'sk-alice-budget-2');
    saveRouting({ models: [{ model: 'm', uses: ['build'], rank: 50 }] });
    let spent = 20.5;
    const completions = stub(() => spent);
    const err = await callLlm((await providerForUser(alice, 'build')), req, undefined, alice).catch((e) => e);
    expect(err).toBeInstanceOf(LlmBudgetError);
    expect(completions).not.toHaveBeenCalled();
    spent = 3; // relevé par l'administrateur : le cache ne bloque pas
    await callLlm((await providerForUser(alice, 'build')), req, undefined, alice).catch(() => undefined);
    expect(completions).toHaveBeenCalledTimes(1);
  });
});

describe('Économies réalisées grâce aux outils', () => {
  it('coût de fabrication, utilisations dédoublonnées par heure, économie nette et seuil de rentabilité', () => {
    saveUsageSettings(USAGE_DEFAULTS);
    session('s-t1', alice);
    call('s-t1', alice, 'analyze', 2000, 500, 0.001);
    call('s-t1', alice, 'generate', 8000, 4000, 0.01);
    call('s-t1', alice, 'review', 3000, 200, 0.002);
    tool('t-eco', alice, 's-t1');
    // Demande de modification abandonnée : comptée dans le coût de l'outil.
    session('s-t1-v', alice, { mode: 'version', base: 't-eco' });
    call('s-t1-v', alice, 'analyze', 1000, 0, 0.0005);

    open('t-eco', alice, '2026-12-01 10:05:00');
    open('t-eco', alice, '2026-12-01 10:40:00'); // même heure : une seule utilisation
    open('t-eco', bob, '2026-12-01 10:41:00');
    open('t-eco', bob, '2026-12-02 09:00:00');

    const u = toolUsage('t-eco');
    expect(u.creation).toMatchObject({ calls: 4, tokens: 18_700 });
    expect(u.creation.costUsd).toBeCloseTo(0.0135);
    expect(u.perUse).toMatchObject({ tokens: 12_000 });
    expect(u.perUse?.costUsd).toBeCloseTo(0.01);
    expect(u).toMatchObject({ uses: 3, users: 2, breakEvenUses: 2 });
    expect(u.saved?.tokens).toBe(3 * 12_000 - 18_700);
    expect(u.saved?.costUsd).toBeCloseTo(0.03 - 0.0135);
    // CO2 : 0,1 g / 1000 Tokens en entrée, 1 g / 1000 en sortie.
    expect(u.perUse?.co2g).toBeCloseTo(0.8 + 4);
  });

  it('un appel sans coût facturé est valorisé au prix mémorisé du modèle', () => {
    saveUsageSettings(USAGE_DEFAULTS);
    run("INSERT INTO model_prices (model, input_per_token, output_per_token) VALUES ('m-hist', 0.000002, 0.00001)");
    session('s-hist', alice);
    run("INSERT INTO llm_calls (session_id, user_id, purpose, provider, model, ok, input_tokens, output_tokens) VALUES ('s-hist', ?, 'generate', 'litellm', 'm-hist', 1, 1000, 500)", [alice]);
    tool('t-hist', alice, 's-hist');
    expect(toolUsage('t-hist').creation.costUsd).toBeCloseTo(0.002 + 0.005);
  });

  it('le facteur d’équivalence réglé en administration s’applique', () => {
    saveUsageSettings({ ...USAGE_DEFAULTS, perUseFactor: 0.5 });
    expect(toolUsage('t-eco').perUse?.tokens).toBe(6000);
  });

  it('tableau de bord : consommation, outils, exécutions', async () => {
    saveUsageSettings(USAGE_DEFAULTS);
    const d = await userDashboard(alice);
    expect(d.tools.map((t) => t.id)).toContain('t-eco');
    expect(d.toolTotals.uses).toBeGreaterThanOrEqual(3);
    expect(d.total.calls).toBeGreaterThanOrEqual(4);
    expect(d.runs.tools.find((t) => t.id === 't-eco')).toMatchObject({ mine: true, uses: 1 });
    const db = await userDashboard(bob);
    expect(db.runs.tools.find((t) => t.id === 't-eco')).toMatchObject({ mine: false, uses: 2 });
    expect(db.runs.avoided.tokens).toBe(24_000);
  });
});

describe('Podiums du tableau de bord', () => {
  it('classe les usagers par CO2e évité et les concepteurs par exécutions de leurs créations utilisées par d’autres', async () => {
    const maker = createUser('podium-maker', 'Marie', 'pass', 'user');
    const solo = createUser('podium-solo', 'Sam', 'pass', 'user');
    const fan = createUser('podium-fan', 'Fanny', 'pass', 'user');
    const casual = createUser('podium-casual', 'Paul', 'pass', 'user');
    session('s-pod-1', maker);
    call('s-pod-1', maker, 'generate', 10_000, 2000, 0.05);
    tool('t-pod-1', maker, 's-pod-1');
    session('s-pod-2', solo);
    call('s-pod-2', solo, 'generate', 5000, 1000, 0.02);
    tool('t-pod-2', solo, 's-pod-2');

    const ago = (days: number, hour = 0) => new Date(Date.now() - days * 86_400_000 - hour * 3_600_000).toISOString().replace('T', ' ').slice(0, 19);
    // Fanny ouvre 3 fois l'outil de Marie ce mois-ci (heures différentes), et 1 fois le mois précédent ; Paul une fois.
    for (const h of [1, 3, 5]) open('t-pod-1', fan, ago(2, h));
    open('t-pod-1', fan, ago(40));
    open('t-pod-1', casual, ago(1));
    // Sam n'utilise que son propre outil : il n'est pas classé parmi les concepteurs.
    open('t-pod-2', solo, ago(1));
    open('t-pod-2', solo, ago(3));

    const perUse = toolUsage('t-pod-1').perUse!;
    const forFan = leaderboards(fan);
    expect(forFan.savers.me.score).toBeCloseTo(4 * perUse.co2g, 3);
    expect(forFan.savers.me.recent).toBeCloseTo(3 * perUse.co2g, 3);
    expect(forFan.savers.me.previous).toBeCloseTo(perUse.co2g, 3);
    expect(forFan.savers.me.entry?.avoided?.costUsd).toBeCloseTo(4 * perUse.costUsd!, 6);
    const rank = (uid: number) => leaderboards(uid).savers.me.rank!;
    expect(rank(fan)).toBeLessThan(rank(casual));
    expect(forFan.savers.top.length).toBeLessThanOrEqual(3);

    const forMaker = leaderboards(maker);
    expect(forMaker.makers.me).toMatchObject({ score: 5, recent: 4, previous: 1 });
    expect(forMaker.makers.me.entry).toMatchObject({ name: 'Marie', executions: 5, people: 2 });
    expect(forMaker.makers.meServesOthers).toBe(true);
    const forSolo = leaderboards(solo);
    expect(forSolo.makers.me.rank).toBeNull();
    expect(forSolo.makers).toMatchObject({ meExecutions: 2, meServesOthers: false });

    // L'en-tête : IA évitée grâce aux créations de Marie (5 utilisations de son outil).
    const head = await userBudget(maker);
    expect(head.avoided.tokens).toBe(5 * perUse.tokens);
    expect((await userDashboard(maker)).podiums.makers.me.rank).toBe(forMaker.makers.me.rank);
  });
});

describe('Usages par modèle (administration)', () => {
  it('regroupe par usage et par modèle : appels, échecs, durées, coût, modèle coché', () => {
    run("DELETE FROM llm_calls WHERE model LIKE 'mu-%'");
    const add = (purpose: string, model: string, ok: number, ms: number, cost: number | null, at = "datetime('now')") =>
      run(`INSERT INTO llm_calls (purpose, provider, model, ok, duration_ms, input_tokens, output_tokens, cost_usd, at) VALUES (?, 'litellm', ?, ?, ?, 100, 50, ?, ${at})`, [purpose, model, ok, ms, cost]);
    add('generate', 'mu-a', 1, 1000, 0.01);
    add('repair', 'mu-a', 1, 3000, 0.03);
    add('generate', 'mu-a', 0, 9000, null);
    add('triage', 'mu-b', 1, 500, null);
    add('agent', 'mu-b', 1, 2000, 0.002);
    add('embedding:fiche', 'mu-c', 1, 300, 0.0001);
    add('generate', 'mu-a', 1, 1000, 1, "datetime('now', '-40 days')");
    saveRouting({ models: [{ model: 'mu-a', uses: ['build'], rank: 10 }] });

    const rows = modelUsage(30).rows.filter((r) => r.model.startsWith('mu-'));
    const build = rows.find((r) => r.use === 'build' && r.model === 'mu-a')!;
    expect(build).toMatchObject({ calls: 3, failures: 1, avgMs: 2000, p90Ms: 3000, inputTokens: 200, outputTokens: 100, configured: true });
    expect(build.costUsd).toBeCloseTo(0.04);
    expect(rows.find((r) => r.use === 'light' && r.model === 'mu-b')).toMatchObject({ calls: 1, costUsd: null, configured: false });
    expect(rows.find((r) => r.use === 'agents')?.model).toBe('mu-b');
    expect(rows.find((r) => r.use === 'embeddings')?.model).toBe('mu-c');
    expect(modelUsage(0).rows.find((r) => r.use === 'build' && r.model === 'mu-a')!.calls).toBe(4);
  });
});
