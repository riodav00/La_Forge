import type { LlmProviderConfig } from '../core/config.ts';
import { configPricing } from './openaiCompatible.ts';
import { LlmError, type LlmCapabilities, type LlmProvider, type LlmRequest, type LlmResponse } from './types.ts';

/** Google Gemini (API generateContent). */
export class GeminiProvider implements LlmProvider {
  readonly id: string;
  readonly model: string;

  constructor(
    id: string,
    private readonly cfg: LlmProviderConfig,
  ) {
    this.id = id;
    this.model = cfg.model;
  }

  async capabilities(): Promise<LlmCapabilities> {
    return { vision: this.cfg.supportsVision ?? true, pdf: this.cfg.supportsPdf ?? true, ...configPricing(this.cfg) };
  }

  async generate(req: LlmRequest): Promise<LlmResponse> {
    const key = process.env[this.cfg.apiKeyEnv ?? 'GEMINI_API_KEY'];
    if (!key) throw new LlmError(`Clé API absente : renseigner ${this.cfg.apiKeyEnv} dans le fichier .env`);
    const endpoint = this.cfg.endpoint ?? 'https://generativelanguage.googleapis.com/v1beta';
    const url = `${endpoint}/models/${encodeURIComponent(this.model)}:generateContent`;
    const body = {
      systemInstruction: { parts: [{ text: req.system }] },
      contents: req.messages.map((m, i) => ({
        role: m.role === 'assistant' ? 'model' : 'user',
        parts: [
          { text: m.content },
          // Images et PDF joints au premier message (Gemini les lit nativement).
          ...(i === req.messages.findIndex((x) => x.role === 'user') ? (req.attachments ?? []).map((f) => ({ inline_data: { mime_type: f.mimeType, data: f.data } })) : []),
        ],
      })),
      generationConfig: {
        temperature: req.temperature ?? this.cfg.temperature ?? 0.2,
        maxOutputTokens: req.maxOutputTokens ?? this.cfg.maxOutputTokens ?? 65536,
        ...(req.json ? { responseMimeType: 'application/json' } : {}),
      },
    };
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.cfg.timeoutMs ?? 240_000),
    });
    if (!res.ok) {
      const detail = (await res.text()).slice(0, 500);
      throw new LlmError(`Gemini HTTP ${res.status} : ${detail}`, res.status === 429 || res.status >= 500);
    }
    const data = (await res.json()) as {
      candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] }; finishReason?: string }[];
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
      promptFeedback?: { blockReason?: string };
    };
    const cand = data.candidates?.[0];
    const text = (cand?.content?.parts ?? [])
      .filter((p) => !p.thought && typeof p.text === 'string')
      .map((p) => p.text)
      .join('');
    if (!text) {
      throw new LlmError(
        `Réponse Gemini vide (finishReason=${cand?.finishReason ?? '?'}, blockReason=${data.promptFeedback?.blockReason ?? '-'})`,
        true,
      );
    }
    return {
      text,
      provider: this.id,
      model: this.model,
      ...(cand?.finishReason === 'MAX_TOKENS' ? { truncated: true } : {}),
      usage: { inputTokens: data.usageMetadata?.promptTokenCount, outputTokens: data.usageMetadata?.candidatesTokenCount },
    };
  }
}
