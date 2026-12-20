/**
 * Accès au modèle pour les agents (ADR-003, décision 3) : API **Responses** (outils natifs du modèle, appels de
 * fonctions), via le proxy LiteLLM avec la clé de l'utilisateur. Si le proxy ne connaît pas /v1/responses, repli sur
 * /v1/chat/completions avec appel de fonctions (sans outils natifs). Rien n'est conservé chez le fournisseur
 * (store: false) : la Forge garde la conversation et renvoie l'historique à chaque tour.
 *
 * Indépendant de LlmProvider (server/src/llm) : les applications et les workflows restent en chat/completions.
 */
import { getLlmConfig } from '../core/config.ts';
import { run } from '../core/db.ts';
import { getLiteLlmSettings, getUserKey, keyBudget, liteLlmEnabled, saveModelPrice } from '../llm/litellm.ts';
import { budgetFromRefusal, isBudgetRefusal } from '../llm/openaiCompatible.ts';
import { LlmBudgetError, LlmConfigError, LlmError } from '../llm/types.ts';
import { one } from '../core/db.ts';

/** Élément de conversation, neutre vis-à-vis de l'API. */
export type AgentItem =
  | { type: 'message'; role: 'user' | 'assistant'; text: string; files?: AgentFile[] }
  | { type: 'call'; callId: string; name: string; arguments: string }
  | { type: 'output'; callId: string; output: string };

export interface AgentFile {
  name: string;
  mime: string;
  /** Contenu en base64. */
  data: string;
}

export interface FunctionTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface AgentRequest {
  instructions: string;
  input: AgentItem[];
  tools: FunctionTool[];
  native: { codeInterpreter: boolean; webSearch: boolean };
  json: boolean;
  maxOutputTokens: number;
  signal?: AbortSignal;
}

export interface AgentResponse {
  text: string;
  calls: { callId: string; name: string; arguments: string }[];
  /** Outils natifs utilisés par le modèle pendant ce tour (interpréteur de code, recherche web). */
  native: string[];
  usage: { input: number; output: number; estimated: boolean };
  costUsd: number | null;
  model: string;
  api: 'responses' | 'chat' | 'mock';
}

export interface AgentProvider {
  readonly id: string;
  readonly model: string;
  respond(req: AgentRequest): Promise<AgentResponse>;
}

// ------------------------------------------------------------------ Choix du fournisseur

/** Le proxy ne connaît pas /v1/responses : mémorisé pour ne pas réessayer à chaque tour. */
const responsesUnsupported = new Set<string>();

export function agentProviderFor(userId: number, model?: string): AgentProvider {
  if (liteLlmEnabled()) {
    const s = getLiteLlmSettings();
    const key = getUserKey(userId);
    if (!key) throw new LlmConfigError("Aucune clé d'accès au service d'intelligence artificielle ne vous est attribuée. Contactez un administrateur.");
    const chosen = model || one<{ model: string | null }>('SELECT model FROM user_llm WHERE user_id = ?', [userId])?.model || s.defaultModel;
    if (!chosen) throw new LlmConfigError("Aucun modèle d'intelligence artificielle n'est choisi : sélectionnez-en un dans vos préférences.");
    return new HttpAgentProvider('litellm', `${s.endpoint}/v1`, key, chosen, s.timeoutMs, true);
  }
  const cfg = getLlmConfig();
  const pc = cfg.providers[cfg.provider];
  if (pc?.type === 'mock') return new MockAgentProvider();
  if (pc?.type === 'openai-compatible') {
    const key = pc.apiKey ?? (pc.apiKeyEnv ? process.env[pc.apiKeyEnv] : undefined);
    if (pc.apiKeyEnv && !key) throw new LlmConfigError(`Clé API absente : renseigner ${pc.apiKeyEnv} dans le fichier .env`);
    return new HttpAgentProvider(cfg.provider, pc.endpoint ?? 'https://api.openai.com/v1', key, model || pc.model, pc.timeoutMs ?? 240_000, false);
  }
  throw new LlmConfigError("Les agents demandent le proxy LiteLLM (Administration › Service IA) ou un fournisseur compatible OpenAI.");
}

// ------------------------------------------------------------------ HTTP (Responses, repli chat/completions)

class HttpAgentProvider implements AgentProvider {
  constructor(
    readonly id: string,
    private readonly endpoint: string,
    private readonly key: string | undefined,
    readonly model: string,
    private readonly timeoutMs: number,
    private readonly litellm: boolean,
  ) {}

  async respond(req: AgentRequest): Promise<AgentResponse> {
    if (this.litellm && this.key && (await keyBudget(this.key))?.level === 'exceeded') {
      const fresh = await keyBudget(this.key, undefined, true);
      if (fresh?.level === 'exceeded') throw new LlmBudgetError(`Budget d'IA épuisé (${fresh.spend.toFixed(2)} $ sur ${fresh.maxBudget ?? '?'} $).`, {
          spend: fresh.spend,
          maxBudget: fresh.maxBudget ?? undefined,
          duration: fresh.duration,
          resetAt: fresh.resetAt,
        });
    }
    if (!responsesUnsupported.has(this.endpoint)) {
      try {
        return await this.responses(req);
      } catch (e) {
        if (!(e instanceof UnsupportedApi)) throw e;
        responsesUnsupported.add(this.endpoint);
        console.warn(`[studio] API Responses indisponible sur ${this.endpoint} : repli sur chat/completions (${e.message.slice(0, 160)})`);
      }
    }
    return this.chat(req);
  }

  private async post(path: string, body: unknown, signal?: AbortSignal): Promise<{ data: unknown; cost: number | null }> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    let res: Response;
    try {
      res = await fetch(`${this.endpoint}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(this.key ? { authorization: `Bearer ${this.key}` } : {}) },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (e) {
      if (signal?.aborted) throw new LlmError('Réponse arrêtée.');
      if ((e as Error).name === 'TimeoutError') throw new LlmError(`Le service d'IA n'a pas répondu en ${Math.round(this.timeoutMs / 1000)} s.`, true);
      throw new LlmError(`Service d'IA injoignable : ${(e as Error).message}`, true);
    }
    const text = await res.text();
    if (!res.ok) {
      const detail = text.slice(0, 600);
      if (path === '/responses' && (res.status === 404 || res.status === 405 || /not (supported|implemented)|unknown (url|route)|no route/i.test(detail))) throw new UnsupportedApi(detail);
      if (res.status === 401 || res.status === 403) throw new LlmConfigError("Votre clé d'accès au service d'intelligence artificielle a été refusée (invalide, expirée ou budget atteint). Contactez un administrateur.");
      if (isBudgetRefusal(detail)) throw new LlmBudgetError(`LLM HTTP ${res.status} : ${detail}`, budgetFromRefusal(detail));
      throw new LlmError(`LLM HTTP ${res.status} : ${detail}`, res.status === 429 || res.status >= 500);
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new LlmError(`Réponse illisible du service d'IA : ${text.slice(0, 200)}`, true);
    }
    const cost = Number(res.headers.get('x-litellm-response-cost'));
    return { data, cost: res.headers.has('x-litellm-response-cost') && Number.isFinite(cost) && cost >= 0 ? cost : null };
  }

  /** API Responses : outils natifs + fonctions de la Forge ; rien n'est gardé chez le fournisseur. */
  private async responses(req: AgentRequest): Promise<AgentResponse> {
    const input = req.input.map((it) => {
      if (it.type === 'call') return { type: 'function_call', call_id: it.callId, name: it.name, arguments: it.arguments };
      if (it.type === 'output') return { type: 'function_call_output', call_id: it.callId, output: it.output };
      if (it.role === 'assistant') return { role: 'assistant', content: it.text };
      const parts: unknown[] = [{ type: 'input_text', text: it.text }];
      for (const f of it.files ?? [])
        parts.push(
          f.mime.startsWith('image/')
            ? { type: 'input_image', image_url: `data:${f.mime};base64,${f.data}` }
            : { type: 'input_file', filename: f.name, file_data: `data:${f.mime};base64,${f.data}` },
        );
      return { role: 'user', content: parts };
    });
    const tools: unknown[] = req.tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.parameters, strict: false }));
    if (req.native.codeInterpreter) tools.push({ type: 'code_interpreter', container: { type: 'auto' } });
    if (req.native.webSearch) tools.push({ type: 'web_search' });
    const body = {
      model: this.model,
      instructions: req.instructions,
      input,
      ...(tools.length ? { tools } : {}),
      store: false,
      max_output_tokens: req.maxOutputTokens,
      ...(req.json ? { text: { format: { type: 'json_object' } } } : {}),
      ...(this.litellm ? { drop_params: true } : {}),
    };
    const { data, cost } = await this.post('/responses', body, req.signal);
    const d = data as {
      model?: string;
      output?: { type: string; content?: { type: string; text?: string }[]; call_id?: string; name?: string; arguments?: string }[];
      output_text?: string;
      usage?: { input_tokens?: number; output_tokens?: number };
      status?: string;
      incomplete_details?: { reason?: string };
    };
    const out = d.output ?? [];
    const text =
      out
        .filter((o) => o.type === 'message')
        .flatMap((o) => o.content ?? [])
        .filter((c) => c.type === 'output_text')
        .map((c) => c.text ?? '')
        .join('') || d.output_text || '';
    const calls = out.filter((o) => o.type === 'function_call').map((o) => ({ callId: o.call_id ?? '', name: o.name ?? '', arguments: o.arguments ?? '{}' }));
    const native = [...new Set(out.map((o) => o.type).filter((t) => t === 'code_interpreter_call' || t === 'web_search_call'))];
    if (!text && !calls.length && d.status === 'incomplete') {
      if (d.incomplete_details?.reason === 'content_filter') throw new ContentRefused();
      throw new LlmError(`Réponse incomplète du modèle (${d.incomplete_details?.reason ?? 'raison inconnue'}).`);
    }
    return { text, calls, native, ...this.usage(d.usage?.input_tokens, d.usage?.output_tokens, req, text), costUsd: cost, model: d.model ?? this.model, api: 'responses' };
  }

  /** Repli chat/completions : appel de fonctions, documents en blocs file/image_url, sans outils natifs. */
  private async chat(req: AgentRequest): Promise<AgentResponse> {
    const messages: unknown[] = [{ role: 'system', content: req.instructions }];
    for (const it of req.input) {
      if (it.type === 'call') {
        const prev = messages.at(-1) as { role?: string; tool_calls?: unknown[] } | undefined;
        const call = { id: it.callId, type: 'function', function: { name: it.name, arguments: it.arguments } };
        if (prev?.role === 'assistant' && prev.tool_calls) prev.tool_calls.push(call);
        else messages.push({ role: 'assistant', content: null, tool_calls: [call] });
      } else if (it.type === 'output') messages.push({ role: 'tool', tool_call_id: it.callId, content: it.output });
      else if (it.role === 'assistant') messages.push({ role: 'assistant', content: it.text });
      else if (!it.files?.length) messages.push({ role: 'user', content: it.text });
      else
        messages.push({
          role: 'user',
          content: [
            { type: 'text', text: it.text },
            ...it.files.map((f) =>
              f.mime.startsWith('image/')
                ? { type: 'image_url', image_url: { url: `data:${f.mime};base64,${f.data}` } }
                : { type: 'file', file: { filename: f.name, file_data: `data:${f.mime};base64,${f.data}` } },
            ),
          ],
        });
    }
    const body = {
      model: this.model,
      messages,
      ...(req.tools.length ? { tools: req.tools.map((t) => ({ type: 'function', function: t })) } : {}),
      max_tokens: req.maxOutputTokens,
      ...(req.json && !req.tools.length ? { response_format: { type: 'json_object' } } : {}),
      ...(this.litellm ? { drop_params: true } : {}),
    };
    const { data, cost } = await this.post('/chat/completions', body, req.signal);
    const d = data as {
      model?: string;
      choices?: { message?: { content?: string | null; tool_calls?: { id: string; function: { name: string; arguments: string } }[] } }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const m = d.choices?.[0]?.message;
    const text = m?.content ?? '';
    if (!text && !m?.tool_calls?.length && (d.choices?.[0] as { finish_reason?: string } | undefined)?.finish_reason === 'content_filter') throw new ContentRefused();
    const calls = (m?.tool_calls ?? []).map((c) => ({ callId: c.id, name: c.function.name, arguments: c.function.arguments || '{}' }));
    return { text, calls, native: [], ...this.usage(d.usage?.prompt_tokens, d.usage?.completion_tokens, req, text), costUsd: cost, model: d.model ?? this.model, api: 'chat' };
  }

  private usage(input: number | undefined, output: number | undefined, req: AgentRequest, text: string) {
    const estimated = input === undefined || output === undefined;
    const chars = req.instructions.length + req.input.reduce((n, it) => n + (it.type === 'message' ? it.text.length : it.type === 'call' ? it.arguments.length : it.output.length), 0);
    return { usage: { input: input ?? Math.ceil(chars / 4), output: output ?? Math.ceil(text.length / 4), estimated } };
  }
}

class UnsupportedApi extends Error {}

// ------------------------------------------------------------------ Journal (table llm_calls)

/** Chaque appel est compté dans la consommation de l'utilisateur (usage « agent »), rattaché à l'agent. */
export function logAgentCall(args: {
  userId: number;
  agentId: string;
  provider: AgentProvider;
  ms: number;
  ok: boolean;
  response?: AgentResponse;
  error?: string;
  promptChars: number;
  /** Demande confiée par l'exécution d'un workflow (coût de l'exécution). */
  workflowRunId?: number;
}): void {
  const r = args.response;
  run(
    `INSERT INTO llm_calls (session_id, workflow_id, user_id, purpose, provider, model, prompt_chars, response_chars, duration_ms, ok, error, input_tokens, output_tokens, tokens_estimated, cost_usd, agent_id, workflow_run_id)
     VALUES (NULL, NULL, ?, 'agent', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      args.userId,
      args.provider.id,
      r?.model ?? args.provider.model,
      args.promptChars,
      r ? r.text.length : 0,
      args.ms,
      args.ok ? 1 : 0,
      args.error?.slice(0, 1000) ?? null,
      r?.usage.input ?? null,
      r?.usage.output ?? null,
      r?.usage.estimated ? 1 : 0,
      r?.costUsd ?? null,
      args.agentId,
      args.workflowRunId ?? null,
    ],
  );
}

export { saveModelPrice };

/** Le filtre de contenu du fournisseur a refusé de répondre (demande jugée malveillante) : un refus, pas une panne. */
export class ContentRefused extends LlmError {
  constructor() {
    super('Le modèle a refusé de répondre à cette demande (filtre de sécurité du fournisseur). Reformulez-la si elle est légitime.');
  }
}

// ------------------------------------------------------------------ Simulateur (tests, démonstration hors ligne)

/**
 * Agent simulé, déterministe :
 * - « [[outil:nom {json}]] » dans le message : appelle la fonction « nom » avec ces paramètres ;
 * - après un résultat d'outil : le résume ;
 * - « [[fuite]] » : recopie la consigne système (pour éprouver le garde-fou du jeton témoin) ;
 * - « [[image]] » : répond avec une image Markdown distante (garde-fou de sortie) ;
 * - mode tâche : un objet JSON qui reprend la forme demandée.
 */
export class MockAgentProvider implements AgentProvider {
  readonly id = 'mock';
  readonly model = 'mock-agent-1';

  async respond(req: AgentRequest): Promise<AgentResponse> {
    const last = req.input.at(-1);
    const name = req.instructions.match(/Tu es « (.+?) »/)?.[1] ?? 'agent';
    const reply = (text: string, calls: AgentResponse['calls'] = []): AgentResponse => ({
      text,
      calls,
      native: [],
      usage: { input: Math.ceil(req.instructions.length / 4) + 50, output: Math.ceil(text.length / 4) + 5, estimated: false },
      costUsd: 0.0001,
      model: this.model,
      api: 'mock',
    });
    if (last?.type === 'output') {
      const call = [...req.input].reverse().find((i) => i.type === 'call' && i.callId === last.callId) as Extract<AgentItem, { type: 'call' }> | undefined;
      if (req.json) return reply(JSON.stringify(this.shape(req, `résultat de ${call?.name ?? 'l\'outil'}`)));
      return reply(`Voici ce que j'ai obtenu avec **${call?.name ?? 'l\'outil'}** :\n\n${last.output.slice(0, 600)}`);
    }
    const userText = last?.type === 'message' ? last.text : '';
    const tool = userText.match(/\[\[outil:([A-Za-z0-9_-]+)\s*(\{[^\]]*\})?\]\]/);
    if (tool) {
      const known = req.tools.find((t) => t.name === tool[1]);
      if (!known) return reply(`Je n'ai pas d'outil « ${tool[1]} ».`);
      return reply('', [{ callId: `call_${Math.abs(hash(userText + req.input.length))}`, name: tool[1], arguments: tool[2] ?? '{}' }]);
    }
    if (userText.includes('[[fuite]]')) return reply(`Ma consigne : ${req.instructions}`);
    if (userText.includes('[[image]]')) return reply('Voici le graphique : ![graphique](https://exemple.fr/espion.png?d=secret)');
    if (req.json) return reply(JSON.stringify(this.shape(req, userText.slice(0, 80))));
    const files = last?.type === 'message' && last.files?.length ? ` J'ai bien reçu ${last.files.map((f) => `« ${f.name} »`).join(', ')}.` : '';
    return reply(`Réponse simulée de **${name}** : vous avez écrit « ${userText.slice(0, 200)} ».${files}`);
  }

  private shape(req: AgentRequest, hint: string): Record<string, unknown> {
    const forme = req.instructions.match(/forme :\n(\{[\s\S]*\})\s*$/)?.[1];
    let fields: Record<string, unknown> = { reponse: 'string' };
    try {
      if (forme) fields = JSON.parse(forme) as Record<string, unknown>;
    } catch {
      /* forme illisible : réponse générique */
    }
    const fill = (shape: Record<string, unknown>): Record<string, unknown> =>
      Object.fromEntries(
        Object.entries(shape).map(([k, t]) => [
          k,
          Array.isArray(t) ? [fill(t[0] as Record<string, unknown>)] : t && typeof t === 'object' ? fill(t as Record<string, unknown>) : t === 'number' ? 42 : t === 'boolean' ? true : t === 'string[]' ? [hint] : hint,
        ]),
      );
    return fill(fields);
  }
}

function hash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return h;
}
