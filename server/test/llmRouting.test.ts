/**
 * Choix du modèle par la Forge : usage de chaque appel, principal puis repli selon la clé, agents à interpréteur,
 * modèle qui refuse l'interpréteur écarté, contrôle des clés pour l'administration. Et deux messages clairs des
 * workflows (dépôt sans contenu, format de date). Aucun appel réseau réel.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createUser } from '../src/core/auth.ts';
import { getDb, run } from '../src/core/db.ts';
import { checkKeys, refreshForgeModels, saveLiteLlmSettings, setUserKey } from '../src/llm/litellm.ts';
import { agentModel, candidates, clearKeyModels, dropCodeInterpreter, getRouting, hasCodeInterpreter, PURPOSE_USE, routingProblems, saveForgeModels, saveRouting, unavailableModels } from '../src/llm/routing.ts';
import { saveEmbeddingSettings } from '../src/llm/embeddings.ts';
import { agentProviderFor } from '../src/studio/provider.ts';
import { execute, type EngineLimits } from '../src/workflows/engine.ts';
import { PlanSchema } from '../src/workflows/plan.ts';
import { verifyPlan } from '../src/workflows/verify.ts';

let alice: number;
let bob: number;
beforeAll(() => {
  getDb();
  alice = createUser('route-alice', 'Alice Routage', 'pass', 'user');
  bob = createUser('route-bob', 'Bob Routage', 'pass', 'user');
});
afterEach(() => {
  run("DELETE FROM app_settings WHERE key IN ('litellm', 'llm_routing', 'llm_forge_models', 'embeddings')");
  run('DELETE FROM user_llm');
  clearKeyModels();
  vi.unstubAllGlobals();
});
const enable = () => saveLiteLlmSettings({ endpoint: 'https://litellm.test', defaultModel: 'secours', timeoutMs: 60_000, maxOutputTokens: 8000, shareFiles: 'auto', reasoningEffort: 'auto' });
const savePlatformKey = (key: string) => saveEmbeddingSettings({ model: null, key });
/** Le proxy : chaque clé ouvre les modèles donnés. */
function proxy(open: Record<string, string[]>) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init?: RequestInit) => {
      const key = String((init?.headers as Record<string, string>)?.authorization ?? '').replace('Bearer ', '');
      return new Response(JSON.stringify({ data: (open[key] ?? []).map((id) => ({ id })) }), { status: 200 });
    }),
  );
}

describe('modèles par usage', () => {
  it('chaque appel a un usage ; sans réglage, le modèle de dernier recours (rien de supposé sur les noms)', () => {
    expect(PURPOSE_USE.triage).toBe('light');
    expect(PURPOSE_USE.workflow).toBe('analysis');
    expect(PURPOSE_USE.generate).toBe('build');
    expect(PURPOSE_USE.review).toBe('review');
    expect(getRouting().models).toEqual([]);
    expect(candidates('light', 'secours')).toEqual(['secours']);
    expect(candidates('agents_code', 'secours')).toEqual(['secours']);
  });

  it('usages cochés par modèle, dans l’ordre ; l’interpréteur se déduit (agents + capacité)', () => {
    saveRouting({
      models: [
        { model: 'sonnet', uses: ['analysis', 'build', 'agents'], capabilities: ['documents'], rank: 1 },
        { model: 'luna', uses: ['build', 'agents', 'review'], capabilities: ['documents', 'code'], rank: 2 },
        { model: 'haiku', uses: ['light'] },
      ],
    });
    expect(candidates('build', null)).toEqual(['sonnet', 'luna']);
    expect(candidates('agents_code', 'secours')).toEqual(['luna']);
    expect(candidates('light', 'secours')).toEqual(['haiku', 'secours']);
    expect(hasCodeInterpreter('luna')).toBe(true);
    expect(hasCodeInterpreter('sonnet')).toBe(false);
    expect(agentModel({ native: { codeInterpreter: true } }, null)).toBe('luna');
  });

  it('agents : modèle qui sait produire des fichiers quand l’agent a l’interpréteur ; modèle imposé', async () => {
    enable();
    saveRouting({
      models: [
        { model: 'claude-sonnet-5-5', uses: ['agents'], rank: 1 },
        { model: 'gpt-6-luna', uses: ['agents'], capabilities: ['code'], rank: 2 },
      ],
    });
    setUserKey(alice, 'k-alice');
    proxy({ 'k-alice': ['claude-sonnet-5-5', 'gpt-6-luna'] });
    expect((await agentProviderFor(alice, {})).model).toBe('claude-sonnet-5-5');
    expect((await agentProviderFor(alice, { codeInterpreter: true })).model).toBe('gpt-6-luna');
    expect((await agentProviderFor(alice, { model: 'claude-sonnet-5-5', codeInterpreter: true })).model).toBe('claude-sonnet-5-5');
    await expect(agentProviderFor(alice, { model: 'claude-opus-5-5' })).rejects.toThrow(/n'ouvre pas le modèle « claude-opus-5-5 »/);
  });

  it('une capacité refusée à l’appel est retirée du modèle', async () => {
    enable();
    saveRouting({ models: [{ model: 'claude-sonnet-5-5', uses: ['agents'], capabilities: ['code'], rank: 1 }, { model: 'gpt-6-luna', uses: ['agents'], capabilities: ['code'], rank: 2 }] });
    setUserKey(alice, 'k-alice');
    proxy({ 'k-alice': ['claude-sonnet-5-5', 'gpt-6-luna'] });
    expect((await agentProviderFor(alice, { codeInterpreter: true })).model).toBe('claude-sonnet-5-5');
    dropCodeInterpreter('claude-sonnet-5-5');
    expect(hasCodeInterpreter('claude-sonnet-5-5')).toBe(false);
    expect((await agentProviderFor(alice, { codeInterpreter: true })).model).toBe('gpt-6-luna');
    expect(getRouting().models.find((m) => m.model === 'claude-sonnet-5-5')!.refused).toEqual(['code']);
  });

  it('modèle disparu de la clé de la Forge : signalé, plus choisi ; modèle imposé disparu : le choix de la Forge prend le relais', async () => {
    enable();
    saveRouting({ models: [{ model: 'ancien', uses: ['build', 'agents'], rank: 1 }, { model: 'nouveau', uses: ['build', 'agents'], rank: 2 }] });
    saveForgeModels(['nouveau']);
    expect(unavailableModels()).toEqual(['ancien']);
    expect(candidates('build', null)).toEqual(['nouveau']);
    const problems = routingProblems(null);
    expect(problems[0]).toMatch(/« ancien » n'est plus sur la clé de la Forge : il servait à fabrication, agents du studio/);
    expect(problems).toContainEqual(expect.stringMatching(/Aucun modèle disponible pour « Tri et tâches légères »/));
    expect(problems).toContainEqual(expect.stringMatching(/agents qui produisent des fichiers/));
    expect(problems.some((p) => /Fabrication/.test(p))).toBe(false);
    setUserKey(alice, 'k-alice');
    proxy({ 'k-alice': ['ancien', 'nouveau'] });
    expect((await agentProviderFor(alice, { model: 'ancien' })).model).toBe('nouveau');
  });

  it('relevé des modèles de la clé de la Forge : catalogue fusionné, capacités publiées, indisponibles', async () => {
    enable();
    savePlatformKey('k-forge');
    saveRouting({ models: [{ model: 'parti', uses: ['light'] }] });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url.endsWith('/v1/models')
          ? new Response(JSON.stringify({ data: [{ id: 'luna' }, { id: 'ada' }] }), { status: 200 })
          : new Response(
              JSON.stringify({ data: [{ model_name: 'luna', model_info: { mode: 'chat', supports_pdf_input: true, supports_web_search: true } }, { model_name: 'ada', model_info: { mode: 'embedding' } }] }),
              { status: 200 },
            ),
      ),
    );
    const r = await refreshForgeModels();
    expect(r.error).toBeNull();
    expect(r.rows).toEqual([
      { model: 'ada', available: true, configured: false, mode: 'embedding', published: { documents: false, web: false } },
      { model: 'luna', available: true, configured: false, mode: 'chat', published: { documents: true, web: true } },
      { model: 'parti', available: false, configured: true, mode: null, published: { documents: false, web: false } },
    ]);
  });

  it('contrôle des clés : modèle retenu par usage, repli signalé, modèles manquants', async () => {
    enable();
    saveRouting({
      models: [
        { model: 'haiku', uses: ['light'], rank: 1 },
        { model: 'sonnet', uses: ['light', 'analysis', 'build'], rank: 2 },
        { model: 'luna', uses: ['review', 'agents'], capabilities: ['code'], rank: 3 },
      ],
    });
    setUserKey(alice, 'k-alice');
    setUserKey(bob, 'k-bob');
    proxy({ 'k-alice': ['haiku', 'sonnet', 'luna', 'secours'], 'k-bob': ['sonnet'] });
    const keys = await checkKeys();
    const a = keys.find((k) => k.userId === alice)!;
    const b = keys.find((k) => k.userId === bob)!;
    expect(a.missing).toEqual([]);
    expect(a.uses.light).toEqual({ model: 'haiku', fallback: false });
    expect(b.uses.light).toEqual({ model: 'sonnet', fallback: true });
    expect(b.uses.agents_code.model).toBeNull();
    expect(b.missing).toEqual(['haiku', 'luna', 'secours']);
  });
});

describe('workflows : messages clairs', () => {
  const LIMITS: EngineLimits = { maxIterations: 100, maxStepExecutions: 500, maxConnectorCalls: 20, maxAgentCalls: 10, maxValueKb: 64, maxRows: 1000 };
  const files = {
    list: async () => [],
    read: async () => {
      throw new Error('absent');
    },
    write: async () => ({ name: 'x', path: 'x', size: 0, renamed: false, simulated: true }),
    move: async () => ({}),
  };

  it('dépôt d’une liste jamais remplie : dit laquelle, et l’étape en erreur qui l’explique', async () => {
    const plan = PlanSchema.parse({
      name: 'T',
      locations: [{ id: 'e', label: 'Entrée', access: 'read_write' }],
      steps: [
        { id: 'lire', title: 'Lire le classeur', type: 'read_file', location: 'e', path: { kind: 'literal', value: 'a.xlsx' }, as: 'excel', on_error: { action: 'continue' } },
        { id: 'depot', type: 'write_file', location: 'e', path: { kind: 'literal', value: 'r.xlsx' }, content: { kind: 'ref', path: 'vars.lignes' }, as: 'excel' },
      ],
    });
    const r = await execute(plan, { inputs: {}, host: { call: async () => null, files: files as never }, limits: LIMITS, mode: 'simulation' });
    expect(r.status).toBe('failure');
    expect(r.message).toMatch(/Rien à déposer : la liste « lignes » n'a reçu aucune ligne.*« Lire le classeur » — absent/);
  });

  it('format de date : « HHMM » signalé (mois à la place des minutes)', () => {
    const v = verifyPlan(
      PlanSchema.parse({
        name: 'T',
        steps: [{ id: 'nom', type: 'set', values: { d: { kind: 'calc', fn: 'format_date', args: [{ kind: 'calc', fn: 'now', args: [] }, { kind: 'literal', value: 'AAAAMMJJHHMMSS' }] } } }],
      }),
    );
    expect(v.issues.map((i) => i.message).join(' ')).toMatch(/« MM » est le mois/);
  });
});
