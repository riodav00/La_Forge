import type { LlmProviderConfig } from '../core/config.ts';
import { LlmConfigError, LlmError, type LlmCapabilities, type LlmMessage, type LlmProvider, type LlmRequest, type LlmResponse } from './types.ts';

/** Tout service exposant /chat/completions (OpenAI, Azure OpenAI, Mistral, vLLM, Ollama...). */
export class OpenAiCompatibleProvider implements LlmProvider {
  readonly id: string;
  readonly model: string;

  constructor(
    id: string,
    private readonly cfg: LlmProviderConfig,
  ) {
    this.id = id;
    this.model = cfg.model;
  }

  /** Surchargé pour LiteLLM (interrogation du proxy) ; sinon d'après la configuration. */
  capabilitiesOverride?: () => Promise<LlmCapabilities>;

  async capabilities(): Promise<LlmCapabilities> {
    if (this.capabilitiesOverride) return this.capabilitiesOverride();
    return { vision: Boolean(this.cfg.supportsVision), pdf: Boolean(this.cfg.supportsPdf), ...configPricing(this.cfg) };
  }

  private post(body: Record<string, unknown>, key: string | undefined): Promise<Response> {
    return fetch(`${this.cfg.endpoint ?? 'https://api.openai.com/v1'}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.cfg.timeoutMs ?? 240_000),
    });
  }

  async generate(req: LlmRequest): Promise<LlmResponse> {
    const key = typeof this.cfg.apiKey === 'string' ? this.cfg.apiKey : this.cfg.apiKeyEnv ? process.env[this.cfg.apiKeyEnv] : undefined;
    if (this.cfg.apiKeyEnv && !key) throw new LlmError(`Clé API absente : renseigner ${this.cfg.apiKeyEnv} dans le fichier .env`);
    const body: Record<string, unknown> = {
      model: this.model,
      messages: [{ role: 'system', content: req.system }, ...withAttachments(req)],
      temperature: req.temperature ?? this.cfg.temperature ?? 0.2,
      max_tokens: req.maxOutputTokens ?? this.cfg.maxOutputTokens,
      ...(req.json ? { response_format: { type: 'json_object' } } : {}),
      // LiteLLM : ignore les paramètres que le modèle choisi ne supporte pas (au lieu d'une erreur 400).
      ...(this.cfg.dropParams ? { drop_params: true } : {}),
    };
    let res = await this.post(body, key);
    if (res.status === 400) {
      const detail = await res.text();
      // Certains modèles (ex. raisonnement) n'acceptent que leur température par défaut : on réessaie sans.
      if (!/temperature/i.test(detail)) throw new LlmError(`LLM HTTP 400 : ${detail.slice(0, 500)}`);
      delete body.temperature;
      res = await this.post(body, key);
    }
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 500);
      if (res.status === 401 || res.status === 403) throw new LlmConfigError("Votre clé d'accès au service d'intelligence artificielle a été refusée (invalide, expirée ou budget atteint). Contactez un administrateur.");
      throw new LlmError(`LLM HTTP ${res.status} : ${detail}`, res.status === 429 || res.status >= 500);
    }
    const data = (await res.json()) as {
      choices?: { message?: { content?: string }; finish_reason?: string }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const text = data.choices?.[0]?.message?.content ?? '';
    if (!text) throw new LlmError('Réponse vide du fournisseur', true);
    // LiteLLM indique le coût réellement imputé à la clé virtuelle.
    const cost = Number(res.headers.get('x-litellm-response-cost'));
    return {
      text,
      provider: this.id,
      model: this.model,
      ...(data.choices?.[0]?.finish_reason === 'length' ? { truncated: true } : {}),
      usage: {
        inputTokens: data.usage?.prompt_tokens,
        outputTokens: data.usage?.completion_tokens,
        ...(res.headers.has('x-litellm-response-cost') && Number.isFinite(cost) && cost >= 0 ? { costUsd: cost } : {}),
      },
    };
  }
}

/** Prix déclarés dans config/llm.yaml (dollars par million de tokens), convertis en dollars par token. */
export function configPricing(cfg: LlmProviderConfig): { pricing?: { input: number; output: number } } {
  const i = Number(cfg.inputCostPer1M);
  const o = Number(cfg.outputCostPer1M);
  return Number.isFinite(i) && Number.isFinite(o) && (i > 0 || o > 0) ? { pricing: { input: i / 1e6, output: o / 1e6 } } : {};
}

/** Format « chat/completions » : images en image_url, PDF en bloc file (format accepté par LiteLLM et OpenAI). */
function withAttachments(req: LlmRequest): unknown[] {
  const files = req.attachments ?? [];
  const firstUser = req.messages.findIndex((m) => m.role === 'user');
  return req.messages.map((m: LlmMessage, i) => {
    if (i !== firstUser || !files.length) return m;
    return {
      role: m.role,
      content: [
        { type: 'text', text: m.content },
        ...files.map((f) => {
          const url = `data:${f.mimeType};base64,${f.data}`;
          return f.mimeType.startsWith('image/')
            ? { type: 'image_url', image_url: { url } }
            : { type: 'file', file: { filename: f.name, file_data: url } };
        }),
      ],
    };
  });
}
