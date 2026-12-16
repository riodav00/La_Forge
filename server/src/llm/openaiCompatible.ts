import type { LlmProviderConfig } from '../core/config.ts';
import { LlmConfigError, LlmBudgetError, LlmError, type LlmCapabilities, type LlmMessage, type LlmProvider, type LlmRequest, type LlmResponse } from './types.ts';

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

  /**
   * Réponse en flux (SSE) : le délai `timeoutMs` ne court que pendant les silences, pas sur toute la durée.
   * Une longue rédaction (reconstruction d'un outil) n'est donc plus coupée tant que le texte arrive ;
   * MAX_TOTAL_MS borne malgré tout la durée totale.
   */
  private async post(body: Record<string, unknown>, key: string | undefined): Promise<{ res: Response; idle: IdleTimer }> {
    const idle = new IdleTimer(this.cfg.timeoutMs ?? 240_000);
    let res: Response;
    try {
      res = await fetch(`${this.cfg.endpoint ?? 'https://api.openai.com/v1'}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
        body: JSON.stringify(body),
        signal: idle.signal,
      });
    } catch (e) {
      idle.stop();
      if (idle.expired) throw new LlmError(idle.message(), true);
      throw e;
    }
    idle.touch();
    return { res, idle };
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
      ...(this.cfg.reasoningEffort ? { reasoning_effort: this.cfg.reasoningEffort } : {}),
      stream: true,
      stream_options: { include_usage: true },
      // LiteLLM : ignore les paramètres que le modèle choisi ne supporte pas (au lieu d'une erreur 400).
      ...(this.cfg.dropParams ? { drop_params: true } : {}),
    };
    let r = await this.send(body, key, req.onText);
    // Réponse vide coupée à la limite de longueur : tout le budget est parti dans la réflexion interne du modèle
    // (raisonnement activé sur le proxy). Nouvel essai unique en demandant une réflexion courte ; LiteLLM ignore
    // ce paramètre si le modèle ne le connaît pas.
    if (!r.out.text && r.out.finish === 'length' && this.cfg.dropParams && body.reasoning_effort === undefined) {
      body.reasoning_effort = 'low';
      r = await this.send(body, key, req.onText);
    }
    const { out, streamed, cost } = r;
    if (!out.text) {
      if (out.finish === 'length') {
        const tokens = out.usage?.completion_tokens_details?.reasoning_tokens ?? 0;
        const thought = tokens
          ? ` (${tokens.toLocaleString('fr-FR')} tokens de réflexion)`
          : out.reasoningChars
            ? ` (${out.reasoningChars.toLocaleString('fr-FR')} caractères de réflexion)`
            : '';
        throw new LlmError(`L'IA a épuisé la longueur de réponse autorisée sans écrire de texte${thought}, même avec une réflexion limitée.`, false);
      }
      const why = out.finish ? ` (fin signalée : ${out.finish})` : '';
      throw new LlmError(`Réponse vide du fournisseur${why}`, true);
    }
    return {
      text: out.text,
      provider: this.id,
      model: this.model,
      ...(out.finish === 'length' ? { truncated: true } : {}),
      usage: {
        inputTokens: out.usage?.prompt_tokens,
        outputTokens: out.usage?.completion_tokens,
        ...(!streamed && cost !== null ? { costUsd: cost } : {}),
      },
    };
  }

  /** Un appel : réponse en flux ou classique, assemblée. */
  private async send(body: Record<string, unknown>, key: string | undefined, onText?: (text: string) => void): Promise<{ out: Completion; streamed: boolean; cost: number | null }> {
    let { res, idle } = await this.post(body, key);
    try {
      if (res.status === 400) {
        const detail = await res.text();
        // Certains modèles (ex. raisonnement) n'acceptent que leur température par défaut : on réessaie sans.
        if (!/temperature/i.test(detail)) throw new LlmError(`LLM HTTP 400 : ${detail.slice(0, 500)}`);
        delete body.temperature;
        idle.stop();
        ({ res, idle } = await this.post(body, key));
      }
      if (!res.ok) {
        const detail = (await res.text()).slice(0, 500);
        if (res.status === 401 || res.status === 403) throw new LlmConfigError("Votre clé d'accès au service d'intelligence artificielle a été refusée (invalide, expirée ou budget atteint). Contactez un administrateur.");
        if (isBudgetRefusal(detail)) throw new LlmBudgetError(`LLM HTTP ${res.status} : ${detail}`, budgetFromRefusal(detail));
        throw new LlmError(`LLM HTTP ${res.status} : ${detail}`, res.status === 429 || res.status >= 500);
      }
      const streamed = /text\/event-stream/i.test(res.headers.get('content-type') ?? '');
      const out = streamed ? await readStream(res, idle, onText) : readJson(await res.text());
      // LiteLLM indique le coût réellement imputé à la clé virtuelle (connu seulement hors flux).
      const cost = Number(res.headers.get('x-litellm-response-cost'));
      return { out, streamed, cost: res.headers.has('x-litellm-response-cost') && Number.isFinite(cost) && cost >= 0 ? cost : null };
    } catch (e) {
      if (idle.expired) throw new LlmError(idle.message(), true);
      throw e;
    } finally {
      idle.stop();
    }
  }
}

/** Durée totale maximale d'un appel en flux, même si le texte continue d'arriver. */
const MAX_TOTAL_MS = 20 * 60_000;

/** Interrompt la requête après `ms` sans aucune donnée reçue, ou après MAX_TOTAL_MS au total. */
class IdleTimer {
  private readonly ctrl = new AbortController();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly total: ReturnType<typeof setTimeout>;
  private reason: 'idle' | 'total' | null = null;
  readonly signal = this.ctrl.signal;

  constructor(private readonly ms: number) {
    this.total = setTimeout(() => this.abort('total'), MAX_TOTAL_MS);
    this.touch();
  }

  get expired(): boolean {
    return this.reason !== null;
  }

  message(): string {
    return this.reason === 'total'
      ? `Délai total dépassé (${Math.round(MAX_TOTAL_MS / 60_000)} min) : la réponse du fournisseur était trop longue.`
      : `Aucune donnée du fournisseur pendant ${Math.round(this.ms / 1000)} s : l'appel a été interrompu (timeout).`;
  }

  touch(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.abort('idle'), this.ms);
  }

  stop(): void {
    clearTimeout(this.timer);
    clearTimeout(this.total);
  }

  private abort(reason: 'idle' | 'total'): void {
    this.reason = reason;
    this.stop();
    this.ctrl.abort(new Error('timeout'));
  }
}

interface Usage {
  prompt_tokens?: number;
  completion_tokens?: number;
  /** Part de la réponse consacrée à la réflexion interne (même quand son texte n'est pas transmis). */
  completion_tokens_details?: { reasoning_tokens?: number | null } | null;
}

interface Completion {
  text: string;
  finish?: string;
  /** Longueur de la réflexion interne renvoyée à part (reasoning_content), si le proxy la transmet. */
  reasoningChars?: number;
  usage?: Usage;
}

/** Réponse classique (fournisseur qui ignore le flux). */
function readJson(raw: string): Completion {
  let data: { choices?: { message?: { content?: string; reasoning_content?: string | null }; finish_reason?: string }[]; usage?: Usage };
  try {
    data = JSON.parse(raw);
  } catch {
    throw new LlmError(`Réponse illisible du fournisseur : ${raw.slice(0, 200)}`, true);
  }
  const m = data.choices?.[0]?.message;
  return { text: m?.content ?? '', finish: data.choices?.[0]?.finish_reason ?? undefined, usage: data.usage, reasoningChars: m?.reasoning_content?.length ?? 0 };
}

/** Flux SSE « chat/completions » : assemble les morceaux de texte, la raison de fin et la consommation. */
async function readStream(res: Response, idle: IdleTimer, onText?: (text: string) => void): Promise<Completion> {
  if (!res.body) return { text: '' };
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let finish: string | undefined;
  let reasoningChars = 0;
  let usage: Usage | undefined;
  let buffer = '';
  let received = '';
  const handle = (line: string): void => {
    const t = line.trim();
    if (!t.startsWith('data:')) return;
    const payload = t.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    let chunk: { choices?: { delta?: { content?: string | null; reasoning_content?: string | null }; finish_reason?: string | null }[]; usage?: Usage | null; error?: { message?: string } };
    try {
      chunk = JSON.parse(payload);
    } catch {
      return;
    }
    if (chunk.error) throw new LlmError(`Erreur du fournisseur pendant la réponse : ${String(chunk.error.message ?? '').slice(0, 300)}`, true);
    const c = chunk.choices?.[0];
    if (c?.delta?.content) {
      parts.push(c.delta.content);
      if (onText) onText((received += c.delta.content));
    }
    if (c?.delta?.reasoning_content) reasoningChars += c.delta.reasoning_content.length;
    if (c?.finish_reason) finish = c.finish_reason;
    if (chunk.usage) usage = chunk.usage;
  };
  for await (const bytes of res.body as unknown as AsyncIterable<Uint8Array>) {
    idle.touch();
    buffer += decoder.decode(bytes, { stream: true });
    let i: number;
    while ((i = buffer.indexOf('\n')) >= 0) {
      handle(buffer.slice(0, i));
      buffer = buffer.slice(i + 1);
    }
  }
  handle(buffer + decoder.decode());
  return { text: parts.join(''), finish, usage, reasoningChars };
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

/** Refus de budget du proxy LiteLLM (« budget_exceeded », « ExceededBudget ») ou d'un fournisseur (crédit épuisé). */
export function isBudgetRefusal(detail: string): boolean {
  return /budget_exceeded|ExceededBudget|over (its |the )?\S* ?budget|insufficient.?(funds|credit|quota)|credit balance/i.test(detail);
}

/** « Key over 30d budget. Spend=$20.1040, Limit=$20.00 » → dépense, plafond et période. */
export function budgetFromRefusal(detail: string): { spend?: number; maxBudget?: number; duration?: string | null } {
  const spend = detail.match(/Spend\s*=\s*\$?\s*([\d.]+)/i)?.[1];
  const limit = detail.match(/(?:Limit|Max(?:imum)?[ _]?budget|Budget)\s*=\s*\$?\s*([\d.]+)/i)?.[1];
  const duration = detail.match(/over (\d+(?:s|m|h|d|w|mo))\b budget/i)?.[1] ?? null;
  return { ...(spend ? { spend: Number(spend) } : {}), ...(limit ? { maxBudget: Number(limit) } : {}), duration };
}
