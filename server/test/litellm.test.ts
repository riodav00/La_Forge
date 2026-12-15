/** Proxy LiteLLM : clé virtuelle par utilisateur (chiffrée), modèle choisi par l'utilisateur. Aucun appel réseau réel. */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createUser } from '../src/core/auth.ts';
import { getDb, one, run } from '../src/core/db.ts';
import { callLlm, providerForUser } from '../src/llm/gateway.ts';
import { listModels, normalizeEndpoint, saveLiteLlmSettings, setUserKey, setUserModel, userLlmInfo } from '../src/llm/litellm.ts';
import { LlmConfigError } from '../src/llm/types.ts';

let alice: number;
let bob: number;

beforeAll(() => {
  getDb();
  alice = createUser('lite-alice', 'Alice', 'pass', 'user');
  bob = createUser('lite-bob', 'Bob', 'pass', 'user');
});

afterEach(() => {
  run("DELETE FROM app_settings WHERE key = 'litellm'");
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
    setUserModel(alice, 'm');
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
    await providerForUser(alice).generate(req);
    enable();
    await providerForUser(alice).generate(req);
    expect(bodies[0].reasoning_effort).toBe('low');
    expect('reasoning_effort' in bodies[1]).toBe(false);
  });

  it("normalise l'URL du proxy", () => {
    expect(normalizeEndpoint('https://litellm.test/v1/')).toBe('https://litellm.test');
    expect(normalizeEndpoint(' https://litellm.test ')).toBe('https://litellm.test');
    expect(() => normalizeEndpoint('ftp://x')).toThrow();
  });

  it('sans proxy configuré, le fournisseur de config/llm.yaml reste utilisé', () => {
    expect(providerForUser(alice).id).toBe('mock');
  });

  it('la clé est chiffrée en base et jamais exposée', () => {
    setUserKey(alice, 'sk-virtuelle-alice-1234');
    const row = one<{ api_key: string }>('SELECT api_key FROM user_llm WHERE user_id = ?', [alice]);
    expect(row?.api_key).not.toContain('sk-virtuelle');
    const info = userLlmInfo(alice);
    expect(info).toMatchObject({ hasKey: true, keyHint: '…1234' });
    expect(JSON.stringify(info)).not.toContain('sk-virtuelle');
  });

  it("utilise la clé et le modèle de l'utilisateur", async () => {
    enable('modele-defaut');
    setUserKey(alice, 'sk-alice-0000');
    setUserModel(alice, 'gpt-4.1');
    const f = stubFetch({ choices: [{ message: { content: 'ok' } }] });
    const r = await callLlm(providerForUser(alice), { purpose: 'generate', system: 's', messages: [{ role: 'user', content: 'u' }] });
    expect(r).toMatchObject({ provider: 'litellm', model: 'gpt-4.1' });
    // Un appel /model/info (limite du modèle, mis en cache) peut précéder la génération.
    const calls = f.mock.calls as unknown as [string, RequestInit][];
    const [url, init] = calls.find(([u]) => u.endsWith('/chat/completions'))!;
    expect(url).toBe('https://litellm.test/v1/chat/completions');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer sk-alice-0000');
    expect(JSON.parse(init.body as string).model).toBe('gpt-4.1');
  });

  it("à défaut de choix, le modèle par défaut de l'administrateur", () => {
    enable('modele-defaut');
    setUserKey(bob, 'sk-bob-1111');
    expect(providerForUser(bob).model).toBe('modele-defaut');
  });

  it('erreurs explicites : pas de clé, pas de modèle, clé refusée', async () => {
    enable();
    expect(() => providerForUser(bob)).toThrow(LlmConfigError);
    setUserKey(bob, 'sk-bob-1111');
    expect(() => providerForUser(bob)).toThrow(/préférences/);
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
    const r = await callLlm(providerForUser(alice), { purpose: 'analyze', system: 's', messages: [{ role: 'user', content: 'u' }], json: true });
    expect(r.text).toBe('ok');
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toMatchObject({ drop_params: true, temperature: 0.2 });
    expect(bodies[1]).not.toHaveProperty('temperature');
  });
});
