/**
 * Passerelle LLM : choisit le fournisseur d'après config/llm.yaml, journalise chaque appel,
 * réessaie une fois les erreurs transitoires. Ajouter un type de fournisseur = registerProviderType().
 */
import { getLlmConfig, type LlmProviderConfig } from '../core/config.ts';
import { run } from '../core/db.ts';
import { capturePrompt } from './capture.ts';
import { GeminiProvider } from './gemini.ts';
import { MockProvider } from './mock.ts';
import { clearBudgetCache, saveModelPrice, getLiteLlmSettings, liteLlmEnabled, liteLlmProviderFor, routedModel } from './litellm.ts';
import type { ModelUse } from './routing.ts';
import { OpenAiCompatibleProvider } from './openaiCompatible.ts';
import { LlmContextError, LlmError, type LlmCapabilities, type LlmProvider, type LlmRequest, type LlmResponse } from './types.ts';

type Factory = (id: string, cfg: LlmProviderConfig) => LlmProvider;

const factories = new Map<string, Factory>([
  ['gemini', (id, cfg) => new GeminiProvider(id, cfg)],
  ['openai-compatible', (id, cfg) => new OpenAiCompatibleProvider(id, cfg)],
  ['mock', (id, cfg) => new MockProvider(id, cfg)],
]);

export function registerProviderType(type: string, factory: Factory): void {
  factories.set(type, factory);
}

export function createProvider(providerId?: string): LlmProvider {
  const cfg = getLlmConfig();
  const id = providerId ?? cfg.provider;
  const pc = cfg.providers[id];
  if (!pc) throw new LlmError(`Fournisseur LLM "${id}" absent de config/llm.yaml`);
  const factory = factories.get(pc.type);
  if (!factory) throw new LlmError(`Type de fournisseur inconnu : ${pc.type}`);
  return factory(id, pc);
}

/**
 * Fournisseur pour un utilisateur : si le proxy LiteLLM est configuré, sa clé virtuelle et son modèle ;
 * sinon le fournisseur de config/llm.yaml (fonctionnement d'origine, tests, démonstration).
 */
export async function providerForUser(userId: number, use: ModelUse): Promise<LlmProvider> {
  if (!liteLlmEnabled()) return use === 'review' ? reviewProvider() : createProvider();
  return liteLlmProviderFor(userId, await routedModel(userId, use));
}

export function reviewProvider(): LlmProvider {
  const cfg = getLlmConfig();
  return createProvider(cfg.reviewProvider ?? cfg.provider);
}

export function providerInfo(): { provider: string; type: string; model: string; endpoint?: string; keyConfigured: boolean } {
  const lite = getLiteLlmSettings();
  if (lite.endpoint)
    return { provider: 'litellm', type: 'litellm', model: 'choisi par la Forge selon l’usage', endpoint: lite.endpoint, keyConfigured: true };
  const cfg = getLlmConfig();
  const pc = cfg.providers[cfg.provider];
  return {
    provider: cfg.provider,
    type: pc?.type ?? '?',
    model: pc?.model ?? '?',
    endpoint: pc?.endpoint,
    keyConfigured: pc?.apiKeyEnv ? Boolean(process.env[pc.apiKeyEnv]) : true,
  };
}

/** Appel journalisé (table llm_calls : Tokens, coût), avec une nouvelle tentative si l'erreur est transitoire. */
export async function callLlm(provider: LlmProvider, req: LlmRequest, sessionId?: string, userId?: number, workflowId?: string, agentId?: string, solutionId?: string): Promise<LlmResponse> {
  capturePrompt(req);
  const textChars = req.system.length + req.messages.reduce((n, m) => n + m.content.length, 0);
  const promptChars = textChars + (req.attachments ?? []).reduce((n, a) => n + a.data.length, 0);
  // Demande manifestement trop longue pour le modèle (limite publiée par le fournisseur) : on ne l'envoie pas.
  // Estimation volontairement optimiste (4 caractères par token) pour ne bloquer que les cas certains.
  const caps = provider.capabilities ? await provider.capabilities().catch(() => undefined) : undefined;
  const limit = caps?.maxInputTokens;
  const estimated = Math.ceil(textChars / 4);
  if (caps?.pricing) saveModelPrice(provider.model, caps.pricing);
  const base = { sessionId, userId, workflowId, agentId, solutionId, purpose: req.purpose, provider, promptChars, estimatedInput: estimated, pricing: caps?.pricing };
  if (limit && estimated > limit) {
    const e = new LlmContextError(`Demande estimée à ${estimated} tokens, limite du modèle : ${limit}`, estimated, limit);
    log({ ...base, ms: 0, ok: false, error: e.message });
    throw e;
  }
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    const t0 = Date.now();
    try {
      const res = await provider.generate(req);
      log({ ...base, ms: Date.now() - t0, ok: true, response: res });
      return res;
    } catch (e) {
      lastError = e;
      log({ ...base, ms: Date.now() - t0, ok: false, error: (e as Error).message });
      if (!(e instanceof LlmError && e.retryable)) break;
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  throw lastError;
}

interface LogEntry {
  sessionId?: string;
  /** Utilisateur, pour un appel hors demande de fabrication (ex. assistant des connecteurs de la console). */
  userId?: number;
  /** Workflow dont l'assistant a fait l'appel (coût de fabrication du workflow). */
  workflowId?: string;
  /** Agent du Studio concerné (conception, documentation, contrôle) : coût rattaché à son bilan. */
  agentId?: string;
  /** Solution dont l'architecte a fait l'appel (pilotage) : coût de la solution. */
  solutionId?: string;
  purpose: string;
  provider: LlmProvider;
  promptChars: number;
  estimatedInput: number;
  pricing?: LlmCapabilities['pricing'];
  ms: number;
  ok: boolean;
  response?: LlmResponse;
  error?: string;
}

/**
 * Tokens : ceux annoncés par le fournisseur, sinon une estimation (4 caractères par token), signalée comme telle.
 * Coût : celui facturé par LiteLLM, sinon Tokens × prix publiés du modèle, sinon inconnu (NULL).
 * Un appel en échec n'est pas compté (aucun Token facturé).
 */
function log(l: LogEntry) {
  const u = l.response?.usage;
  let input: number | null = null;
  let output: number | null = null;
  let estimated = 0;
  let cost: number | null = null;
  if (l.ok && l.response) {
    input = u?.inputTokens ?? null;
    output = u?.outputTokens ?? null;
    if (input === null) (input = l.estimatedInput), (estimated = 1);
    if (output === null) (output = Math.ceil(l.response.text.length / 4)), (estimated = 1);
    cost = u?.costUsd ?? (l.pricing ? input * l.pricing.input + output * l.pricing.output : null);
    clearBudgetCache();
  }
  run(
    `INSERT INTO llm_calls (session_id, workflow_id, user_id, purpose, provider, model, prompt_chars, response_chars, duration_ms, ok, error, input_tokens, output_tokens, tokens_estimated, cost_usd, agent_id, solution_id)
     VALUES (?, ?, COALESCE(?, (SELECT user_id FROM gen_sessions WHERE id = ?)), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      l.sessionId ?? null,
      l.workflowId ?? null,
      l.userId ?? null,
      l.sessionId ?? null,
      l.purpose,
      l.provider.id,
      l.provider.model,
      l.promptChars,
      l.response?.text.length ?? 0,
      l.ms,
      l.ok ? 1 : 0,
      l.error?.slice(0, 1000) ?? null,
      input,
      output,
      estimated,
      cost,
      l.agentId ?? null,
      l.solutionId ?? null,
    ],
  );
}
