/** Proxy LiteLLM : clé virtuelle par utilisateur (chiffrée), modèle choisi par la Forge selon l'usage. Aucun appel réseau réel. */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createUser } from '../src/core/auth.ts';
import { getDb, one, run } from '../src/core/db.ts';
import { callLlm, providerForUser } from '../src/llm/gateway.ts';
import { listModels, normalizeEndpoint, saveLiteLlmSettings, setUserKey, setUserModel, userLlmInfo } from '../src/llm/litellm.ts';
import { clearKeyModels, saveRouting } from '../src/llm/routing.ts';
import { LlmConfigError } from '../src/llm/types.ts';

let alice: number;
let bob: number;

beforeAll(() => {
  getDb();
  alice = createUser('lite-alice', 'Alice', 'pass', 'user');
  bob = createUser('lite-bob', 'Bob', 'pass', 'user');
});

afterEach(() => {
  run("DELETE FROM app_settings WHERE key IN ('litellm', 'llm_routing')");
  clearKeyModels();
  run('DELETE FROM user_llm');
  vi.unstubAllGlobals();
});

function stubFetch(body: unknown, status = 200) {
  const f = vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } }));
  vi.stubGlobal('fetch', f);
  return f;
}

const enable = (defaultModel: string | null = null) =>
  saveLiteLlmSettings({ endpoint: 'https://litellm.test', defaultModel, timeoutMs: 60_000, maxOutputTokens: 8000, shareFiles: 'auto', reasoningEffort: 'auto' });

describe('LiteLLM', () => {
  it('réflexion de l’IA : courte par défaut, envoyée au proxy ; « auto » n’envoie rien', async () => {
    run("DELETE FROM app_settings WHERE key = 'litellm'");
    const { getLiteLlmSettings } = await import('../src/llm/litellm.ts');
    expect(getLiteLlmSettings().reasoningEffort).toBe('low');
    setUserKey(alice, 'sk-alice-0000');
    saveRouting({ models: [{ model: 'm', uses: ['build'], rank: 50 }] });
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith('/chat/completions')) bodies.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }),
    );
    const req = { purpose: 'generate' as const, system: 's', messages: [{ role: 'user' as const, content: 'u' }] };
    saveLiteLlmSettings({ endpoint: 'https://litellm.test', defaultModel: null, timeoutMs: 60_000, maxOutputTokens: 8000, shareFiles: 'auto', reasoningEffort: 'low' });
    await (await providerForUser(alice, 'build')).generate(req);
    enable();
    await (await providerForUser(alice, 'build')).generate(req);
    expect(bodies[0].reasoning_effort).toBe('low');
    expect('reasoning_effort' in bodies[1]).toBe(false);
  });

  it("normalise l'URL du proxy", () => {
    expect(normalizeEndpoint('https://litellm.test/v1/')).toBe('https://litellm.test');
    expect(normalizeEndpoint(' https://litellm.test ')).toBe('https://litellm.test');
    expect(() => normalizeEndpoint('ftp://x')).toThrow();
  });

  it('sans proxy configuré, le fournisseur de config/llm.yaml reste utilisé', async () => {
    expect((await providerForUser(alice, 'build')).id).toBe('mock');
  });

  it('la clé est chiffrée en base et jamais exposée', () => {
    setUserKey(alice, 'sk-virtuelle-alice-1234');
    const row = one<{ api_key: string }>('SELECT api_key FROM user_llm WHERE user_id = ?', [alice]);
    expect(row?.api_key).not.toContain('sk-virtuelle');
    const info = userLlmInfo(alice);
    expect(info).toMatchObject({ hasKey: true, keyHint: '…1234' });
    expect(JSON.stringify(info)).not.toContain('sk-virtuelle');
  });

  it("utilise la clé de l'utilisateur et le modèle choisi par la Forge pour l'usage", async () => {
    enable('modele-defaut');
    saveRouting({ models: [{ model: 'gpt-4.1', uses: ['build'], rank: 50 }] });
    setUserKey(alice, 'sk-alice-0000');
    setUserModel(alice, 'mistral-large'); // ignoré : le choix personnel n'est pas ouvert
    const f = vi.fn(async (url: string) =>
      url.endsWith('/v1/models')
        ? new Response(JSON.stringify({ data: [{ id: 'gpt-4.1' }, { id: 'mistral-large' }] }), { status: 200 })
        : new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200, headers: { 'content-type': 'application/json' } }),
    );
    vi.stubGlobal('fetch', f);
    const r = await callLlm(await providerForUser(alice, 'build'), { purpose: 'generate', system: 's', messages: [{ role: 'user', content: 'u' }] });
    expect(r).toMatchObject({ provider: 'litellm', model: 'gpt-4.1' });
    const calls = f.mock.calls as unknown as [string, RequestInit][];
    const [url, init] = calls.find(([u]) => u.endsWith('/chat/completions'))!;
    expect(url).toBe('https://litellm.test/v1/chat/completions');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer sk-alice-0000');
    expect(JSON.parse(init.body as string).model).toBe('gpt-4.1');
  });

  it('modèle principal fermé à la clé : le repli ; aucun ouvert : message qui nomme les modèles et l’usage', async () => {
    enable();
    saveRouting({ models: [{ model: 'claude-haiku-5-5', uses: ['light'], rank: 1 }, { model: 'claude-sonnet-5-5', uses: ['light'], rank: 2 }, { model: 'claude-opus-5-5', uses: ['build'] }] });
    setUserKey(bob, 'sk-bob-1111');
    stubFetch({ data: [{ id: 'claude-sonnet-5-5' }] });
    expect((await providerForUser(bob, 'light')).model).toBe('claude-sonnet-5-5');
    await expect(providerForUser(bob, 'build')).rejects.toThrow(/n'ouvre pas le modèle « claude-opus-5-5 », nécessaire pour : fabrication/);
  });

  it('option d’essai : le modèle choisi par l’utilisateur passe devant', async () => {
    enable();
    saveRouting({ models: [{ model: 'gpt-4.1', uses: ['build'], rank: 50 }], userChoice: true });
    setUserKey(alice, 'sk-alice-0000');
    setUserModel(alice, 'mistral-large');
    stubFetch({ data: [{ id: 'gpt-4.1' }, { id: 'mistral-large' }] });
    expect((await providerForUser(alice, 'build')).model).toBe('mistral-large');
  });

  it('erreurs explicites : pas de clé, aucun modèle réglé, clé refusée', async () => {
    enable();
    saveRouting({ models: [] });
    await expect(providerForUser(bob, 'build')).rejects.toThrow(LlmConfigError);
    setUserKey(bob, 'sk-bob-1111');
    stubFetch({ data: [{ id: 'x' }] });
    await expect(providerForUser(bob, 'build')).rejects.toThrow(/Administration › Service IA/);
    stubFetch({ error: 'invalid key' }, 401);
    await expect(listModels('sk-bob-1111')).rejects.toThrow(LlmConfigError);
  });

  it('liste les modèles autorisés pour la clé', async () => {
    enable();
    const f = stubFetch({ data: [{ id: 'mistral-large' }, { id: 'gpt-4.1' }, { id: 'gpt-4.1' }] });
    expect(await listModels('sk-x-12345678')).toEqual(['gpt-4.1', 'mistral-large']);
    expect((f.mock.calls[0] as unknown as [string])[0]).toBe('https://litellm.test/v1/models');
  });

  it('modèle qui refuse la température : drop_params envoyé, puis nouvel essai sans température', async () => {
    enable('claude-sonnet-5-5');
    setUserKey(alice, 'sk-alice-0000');
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        const b = JSON.parse(init.body as string);
        bodies.push(b);
        if ('temperature' in b)
          return new Response(JSON.stringify({ error: { message: 'UnsupportedParamsError: does not support temperature=0.2' } }), { status: 400 });
        return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 });
      }),
    );
    const r = await callLlm(await providerForUser(alice, 'analysis'), { purpose: 'analyze', system: 's', messages: [{ role: 'user', content: 'u' }], json: true });
    expect(r.text).toBe('ok');
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toMatchObject({ drop_params: true, temperature: 0.2 });
    expect(bodies[1]).not.toHaveProperty('temperature');
  });
});
