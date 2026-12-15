/** Messages d'erreur du service d'IA : cause reconnue, conseil adapté, utilité d'une relance. */
import { describe, expect, it } from 'vitest';
import { classifyLlmError, llmUserMessage, providerDetail } from '../src/llm/explain.ts';
import { callLlm } from '../src/llm/gateway.ts';
import { LlmConfigError, LlmContextError, LlmError, type LlmProvider } from '../src/llm/types.ts';
import { getDb } from '../src/core/db.ts';

// Erreur réelle renvoyée par LiteLLM (Anthropic) pour une demande trop longue.
const REAL =
  'LLM HTTP 400 : {"error":{"message":"litellm.ContextWindowExceededError: litellm.BadRequestError: AnthropicError - {\\"type\\":\\"error\\",\\"error\\":{\\"type\\":\\"invalid_request_error\\",\\"message\\":\\"prompt is too long: 1784988 tokens > 1000000 maximum\\"},\\"request_id\\":\\"req_011\\"}\\nmodel=claude-sonnet-5-5. context_window_fallbacks=None. fallbacks=None.\\n\\nSet \'context_window_fallback\' - https://docs.litellm.ai/docs/routing#fallbacks. Received Model Group=claude-sonnet-5-5\\nAvailable Model Grou';

describe("explication des erreurs du service d'IA", () => {
  it('reconnaît un dépassement de la fenêtre de contexte et en extrait les chiffres', () => {
    const info = classifyLlmError(new LlmError(REAL));
    expect(info).toMatchObject({ kind: 'context', retry: false, tokens: 1784988, limit: 1000000 });
    expect(providerDetail(REAL)).toBe('prompt is too long: 1784988 tokens > 1000000 maximum');
    const msg = llmUserMessage(new LlmError(REAL), "corriger l'outil", 'import');
    expect(msg).toMatch(/dépasse la capacité du modèle/);
    expect(msg).toMatch(/1\s784\s988 tokens/);
    expect(msg).toMatch(/inutile de relancer/);
    expect(msg).toMatch(/Allégez-le/);
    expect(llmUserMessage(new LlmError(REAL), 'analyser votre demande', 'files')).toMatch(/fichiers d'exemple sont trop volumineux/);
  });

  it('reconnaît les autres causes et indique si une relance est utile', () => {
    expect(classifyLlmError(new LlmError('LLM HTTP 429 : {"error":{"message":"Rate limit reached"}}', true))).toMatchObject({ kind: 'rate', retry: true });
    expect(classifyLlmError(new LlmError('LLM HTTP 400 : {"error":{"message":"Budget has been exceeded! Current cost: 12"}}'))).toMatchObject({ kind: 'budget', retry: false });
    expect(classifyLlmError(new LlmError('LLM HTTP 400 : {"error":{"message":"Invalid model name passed in model=foo"}}'))).toMatchObject({ kind: 'model', retry: false });
    expect(classifyLlmError(new LlmError('LLM HTTP 503 : Service Unavailable', true))).toMatchObject({ kind: 'unavailable', retry: true });
    expect(classifyLlmError(new LlmError('Gemini HTTP 400 : {"error":{"message":"The input token count (2000000) exceeds the maximum number of tokens allowed (1048576)."}}'))).toMatchObject({
      kind: 'context',
      tokens: 2000000,
      limit: 1048576,
    });
    expect(classifyLlmError(new LlmError('LLM HTTP 400 : {"error":{"message":"Output blocked by content filtering policy"}}'))).toMatchObject({ kind: 'content' });
    const other = llmUserMessage(new LlmError('LLM HTTP 400 : {"error":{"message":"tools are not supported"}}'), 'analyser votre demande');
    expect(other).toContain('« tools are not supported »');
    expect(llmUserMessage(new LlmConfigError('Aucun modèle choisi.'), 'x')).toBe('Aucun modèle choisi.');
    const spent = new LlmError("L'IA a épuisé la longueur de réponse autorisée sans écrire de texte (90 000 caractères de réflexion), même avec une réflexion limitée.", false);
    expect(classifyLlmError(spent)).toMatchObject({ kind: 'exhausted', retry: false });
    expect(llmUserMessage(spent, "fabriquer l'outil")).toMatch(/^Impossible de fabriquer l'outil : le modèle d'IA a utilisé toute la longueur de réponse autorisée à réfléchir.*Inutile de relancer/);
  });

  it("n'envoie pas une demande manifestement trop longue pour la limite publiée du modèle", async () => {
    getDb();
    let sent = false;
    const provider: LlmProvider = {
      id: 'test',
      model: 'petit-modele',
      capabilities: async () => ({ vision: false, pdf: false, maxInputTokens: 1000 }),
      generate: async () => {
        sent = true;
        return { text: 'ok', provider: 'test', model: 'petit-modele' };
      },
    };
    const err = await callLlm(provider, { purpose: 'generate', system: 's', messages: [{ role: 'user', content: 'x'.repeat(10_000) }] }).catch((e) => e);
    expect(err).toBeInstanceOf(LlmContextError);
    expect(sent).toBe(false);
    expect(llmUserMessage(err, "fabriquer l'outil")).toMatch(/environ 2\s501 tokens, pour une limite de 1\s000/);
    await expect(callLlm(provider, { purpose: 'generate', system: 's', messages: [{ role: 'user', content: 'court' }] })).resolves.toMatchObject({ text: 'ok' });
  });
});
