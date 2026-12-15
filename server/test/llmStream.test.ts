/** Réponses en flux (SSE) du format « chat/completions » : aucun appel réseau réel. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OpenAiCompatibleProvider } from '../src/llm/openaiCompatible.ts';

afterEach(() => {
  vi.unstubAllGlobals();
});

const provider = (timeoutMs = 60_000) =>
  new OpenAiCompatibleProvider('test', { type: 'openai-compatible', model: 'm', endpoint: 'https://llm.test/v1', apiKey: 'k', timeoutMs });

const req = { purpose: 'generate' as const, system: 's', messages: [{ role: 'user' as const, content: 'u' }] };

/** Flux SSE découpé en morceaux arbitraires (une ligne peut être coupée en deux), avec pauses éventuelles. */
function sse(events: unknown[], { split = 7, pauseMs = 0 } = {}): Response {
  const raw = events.map((e) => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join('');
  const enc = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    async start(ctrl) {
      for (let i = 0; i < raw.length; i += split) {
        if (pauseMs) await new Promise((r) => setTimeout(r, pauseMs));
        ctrl.enqueue(enc.encode(raw.slice(i, i + split)));
      }
      ctrl.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const delta = (content: string, finish: string | null = null) => ({ choices: [{ delta: { content }, finish_reason: finish }] });

describe('flux chat/completions', () => {
  it('demande le flux et assemble le texte, la raison de fin et la consommation', async () => {
    const f = vi.fn(async () =>
      sse([delta('Bonjour '), delta('le '), delta('monde', 'stop'), { choices: [], usage: { prompt_tokens: 12, completion_tokens: 3 } }, '[DONE]']),
    );
    vi.stubGlobal('fetch', f);
    const r = await provider().generate(req);
    expect(r.text).toBe('Bonjour le monde');
    expect(r.truncated).toBeUndefined();
    expect(r.usage).toMatchObject({ inputTokens: 12, outputTokens: 3 });
    const body = JSON.parse((f.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body).toMatchObject({ stream: true, stream_options: { include_usage: true } });
  });

  it('signale une réponse coupée à la limite de longueur', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sse([delta('<html>'), delta('…', 'length'), '[DONE]'])));
    expect((await provider().generate(req)).truncated).toBe(true);
  });

  it('une longue réponse dont le texte arrive régulièrement n’est pas coupée par le délai', async () => {
    const parts = Array.from({ length: 12 }, (_, i) => delta(`p${i} `));
    vi.stubGlobal('fetch', vi.fn(async () => sse([...parts, '[DONE]'], { split: 40, pauseMs: 30 })));
    // Délai de silence de 150 ms, durée totale du flux bien supérieure.
    const r = await provider(150).generate(req);
    expect(r.text).toContain('p11');
  });

  it('un silence prolongé interrompt l’appel avec un message clair', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async (_url: string, init: RequestInit) =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(ctrl) {
                ctrl.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(delta('début'))}\n\n`));
                init.signal?.addEventListener('abort', () => ctrl.error(init.signal?.reason));
              },
            }),
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          ),
      ),
    );
    await expect(provider(80).generate(req)).rejects.toThrow(/Aucune donnée du fournisseur pendant/);
  });

  it('une réponse vide indique la raison de fin', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sse([{ choices: [{ delta: {}, finish_reason: 'content_filter' }] }, '[DONE]'])));
    await expect(provider().generate(req)).rejects.toThrow('Réponse vide du fournisseur (fin signalée : content_filter)');
  });

  it('budget épuisé par la réflexion : nouvel essai unique avec une réflexion limitée (LiteLLM)', async () => {
    const thinking = sse([{ choices: [{ delta: { reasoning_content: 'je réfléchis…'.repeat(50) } }] }, { choices: [{ delta: {}, finish_reason: 'length' }] }, '[DONE]']);
    const f = vi.fn().mockResolvedValueOnce(thinking).mockResolvedValueOnce(sse([delta('<html>ok</html>', 'stop'), '[DONE]']));
    vi.stubGlobal('fetch', f);
    const p = new OpenAiCompatibleProvider('litellm', { type: 'openai-compatible', model: 'm', endpoint: 'https://llm.test/v1', apiKey: 'k', dropParams: true });
    expect((await p.generate(req)).text).toBe('<html>ok</html>');
    const bodies = f.mock.calls.map((c) => JSON.parse((c as unknown as [string, RequestInit])[1].body as string));
    expect(bodies[0].reasoning_effort).toBeUndefined();
    expect(bodies[1].reasoning_effort).toBe('low');
  });

  it('si la réflexion limitée ne suffit pas : erreur explicite, non relançable', async () => {
    const empty = () => sse([{ choices: [{ delta: { reasoning_content: 'xyz' } }] }, { choices: [{ delta: {}, finish_reason: 'length' }] }, '[DONE]']);
    const f = vi.fn(async () => empty());
    vi.stubGlobal('fetch', f);
    const p = new OpenAiCompatibleProvider('litellm', { type: 'openai-compatible', model: 'm', endpoint: 'https://llm.test/v1', apiKey: 'k', dropParams: true });
    await expect(p.generate(req)).rejects.toMatchObject({ retryable: false, message: expect.stringMatching(/épuisé la longueur de réponse autorisée sans écrire de texte \(3 caractères de réflexion\)/) });
    expect(f).toHaveBeenCalledTimes(2);
  });

  it('une erreur transmise dans le flux est remontée', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => sse([delta('a'), { error: { message: 'overloaded' } }])));
    await expect(provider().generate(req)).rejects.toThrow(/overloaded/);
  });

  it('un fournisseur qui ignore le flux répond en JSON classique', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), {
            status: 200,
            headers: { 'content-type': 'application/json', 'x-litellm-response-cost': '0.002' },
          }),
      ),
    );
    const r = await provider().generate(req);
    expect(r).toMatchObject({ text: 'ok', usage: { costUsd: 0.002 } });
  });
});
