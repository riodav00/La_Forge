/** Extensibilité : module fictif sans modification du noyau ; fournisseur LLM changé par configuration. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { getDb } from '../src/core/db.ts';
import { getLlmConfig, setLlmConfig, type LlmConfig } from '../src/core/config.ts';
import { callLlm, createProvider } from '../src/llm/gateway.ts';
import { enabledModules, findCard, loadModules, registryStatus } from '../src/modules/registry.ts';

beforeAll(() => getDb());

describe('registre de modules', () => {
  it('le module web-app est le seul module livré, et il est actif', async () => {
    await loadModules();
    const s = registryStatus();
    expect(s.enabled.map((m) => m.id)).toEqual(['web-app']);
    expect(s.disabled).toEqual([]); // les workflows ne sont pas un module générateur (docs/WORKFLOWS.md)
    expect(s.errors).toEqual([]);
  });

  it('un module fictif déposé dans un dossier est découvert sans toucher au noyau', async () => {
    // Dossier de modules temporaire (dans le projet : Vitest ne transforme pas les fichiers hors racine).
    mkdirSync(join(import.meta.dirname, '.tmp'), { recursive: true });
    const dir = mkdtempSync(join(import.meta.dirname, '.tmp', 'modules-'));
    mkdirSync(join(dir, 'fictif'));
    writeFileSync(
      join(dir, 'fictif', 'index.ts'),
      `export default {
        manifest: {
          id: 'fictif', name: 'Module fictif', description: 'Démonstration', version: '0.1.0', enabled: true,
          cards: [{ id: 'carte-fictive', title: 'Outil fictif', description: '...', icon: '🧪', skill: 'html-app-generic' }],
          inputs: { acceptedFiles: [], fields: [] },
          skills: ['html-app-generic'], allowedDependencies: [], mandatoryChecks: {},
          output: { kind: 'texte', mimeType: 'text/plain', extension: '.txt', description: 'Texte' },
        },
        buildGenerationRequest: () => ({ purpose: 'generate', system: '', messages: [] }),
        buildRepairRequest: () => ({ purpose: 'repair', system: '', messages: [] }),
        parseGeneration: (t) => ({ source: t, manifest: { dependencies: [], assertions: [] } }),
        package: (d) => ({ content: d.source, fileName: 'x.txt', mimeType: 'text/plain', sha256: '' }),
        check: async () => ({ results: [] }),
        reviewSource: (a) => a.content,
        serveHeaders: () => ({}),
      };`,
    );
    await loadModules(dir);
    expect(enabledModules().map((m) => m.manifest.id)).toEqual(['fictif']);
    expect(findCard('carte-fictive').module.manifest.name).toBe('Module fictif');
    await loadModules();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('passerelle LLM : changement de fournisseur par configuration', () => {
  const original: LlmConfig = structuredClone(getLlmConfig());
  afterEach(() => {
    setLlmConfig(structuredClone(original));
    vi.unstubAllGlobals();
    delete process.env.TEST_LLM_KEY;
  });

  function stubFetch(body: unknown) {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('gemini : appel generateContent, clé dans un en-tête (jamais dans l\'URL)', async () => {
    process.env.TEST_LLM_KEY = 'cle-test';
    setLlmConfig({ provider: 'g', providers: { g: { type: 'gemini', model: 'gemini-2.5-flash', endpoint: 'https://llm.test/v1beta', apiKeyEnv: 'TEST_LLM_KEY' } } });
    const f = stubFetch({ candidates: [{ content: { parts: [{ text: 'bonjour' }] } }] });
    const r = await callLlm(createProvider(), { purpose: 'analyze', system: 's', messages: [{ role: 'user', content: 'u' }], json: true });
    expect(r.text).toBe('bonjour');
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://llm.test/v1beta/models/gemini-2.5-flash:generateContent');
    expect(url).not.toContain('cle-test');
    expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe('cle-test');
    expect(JSON.parse(init.body as string).generationConfig.responseMimeType).toBe('application/json');
  });

  it('openai-compatible : même code appelant, autre fournisseur', async () => {
    process.env.TEST_LLM_KEY = 'cle-test';
    setLlmConfig({ provider: 'autre', providers: { autre: { type: 'openai-compatible', model: 'mistral-large', endpoint: 'https://autre.test/v1', apiKeyEnv: 'TEST_LLM_KEY' } } });
    const f = stubFetch({ choices: [{ message: { content: 'salut' } }] });
    const r = await callLlm(createProvider(), { purpose: 'generate', system: 's', messages: [{ role: 'user', content: 'u' }] });
    expect(r).toMatchObject({ text: 'salut', provider: 'autre', model: 'mistral-large' });
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://autre.test/v1/chat/completions');
    expect((init.headers as Record<string, string>).authorization).toBe('Bearer cle-test');
  });

  it('une clé absente produit une erreur explicite', async () => {
    setLlmConfig({ provider: 'g', providers: { g: { type: 'gemini', model: 'm', apiKeyEnv: 'CLE_INEXISTANTE' } } });
    await expect(callLlm(createProvider(), { purpose: 'analyze', system: '', messages: [] })).rejects.toThrow(/CLE_INEXISTANTE/);
  });
});
