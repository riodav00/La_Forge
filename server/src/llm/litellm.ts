/**
 * Proxy LiteLLM : l'administrateur renseigne l'URL du proxy et la clé virtuelle de chaque utilisateur ;
 * chaque utilisateur choisit son modèle parmi ceux que sa clé autorise.
 * Les clés sont chiffrées en base (AES-256-GCM, clé dérivée de FORGE_SECRET) et ne sont jamais renvoyées au navigateur.
 */
import { createHash } from 'node:crypto';
import { seal, unseal } from '../core/crypto.ts';
import { one, run } from '../core/db.ts';
import { OpenAiCompatibleProvider } from './openaiCompatible.ts';
import { LlmBudgetError, LlmConfigError, LlmError, NO_FILES, type LlmCapabilities } from './types.ts';

export interface LiteLlmSettings {
  endpoint: string | null;
  defaultModel: string | null;
  timeoutMs: number;
  maxOutputTokens: number;
  /**
   * Transmission des fichiers d'exemple au modèle : 'auto' = si le modèle sait les lire (images, PDF),
   * 'off' = jamais (profil uniquement). S'applique aussi aux fournisseurs de config/llm.yaml.
   */
  shareFiles: 'auto' | 'off';
  /**
   * Réflexion de l'IA avant d'écrire, pour les modèles qui raisonnent : 'auto' = laissée au modèle (rien n'est envoyé).
   * 'low' (par défaut) : réflexion courte, transmise au fil de l'eau par le proxy ; elle laisse la place au code dans la
   * longueur maximale de la réponse. Constaté avec Claude Sonnet via LiteLLM : sans réglage, une demande complexe peut
   * consommer toute la longueur en réflexion, et le proxy ne transmet rien avant la fin.
   */
  reasoningEffort: 'auto' | 'low' | 'medium' | 'high';
}

const DEFAULTS: LiteLlmSettings = { endpoint: null, defaultModel: null, timeoutMs: 240_000, maxOutputTokens: 32_000, shareFiles: 'auto', reasoningEffort: 'low' };

// ------------------------------------------------------------------ Réglages globaux

export function getLiteLlmSettings(): LiteLlmSettings {
  const row = one<{ value: string }>("SELECT value FROM app_settings WHERE key = 'litellm'");
  if (!row) return { ...DEFAULTS };
  try {
    return { ...DEFAULTS, ...(JSON.parse(row.value) as Partial<LiteLlmSettings>) };
  } catch {
    return { ...DEFAULTS };
  }
}

export function saveLiteLlmSettings(s: LiteLlmSettings): void {
  run("INSERT INTO app_settings (key, value) VALUES ('litellm', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')", [
    JSON.stringify(s),
  ]);
}

export function liteLlmEnabled(): boolean {
  return Boolean(getLiteLlmSettings().endpoint);
}

/** Normalise l'URL saisie : sans "/" final ni "/v1" (ajouté par les appels). */
export function normalizeEndpoint(url: string): string {
  const u = new URL(url.trim());
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('URL en http(s) attendue');
  return u.toString().replace(/\/+$/, '').replace(/\/v1$/, '');
}

// ------------------------------------------------------------------ Clés virtuelles (chiffrées)

const encrypt = (plain: string) => seal('litellm-keys', plain);
const decrypt = (stored: string) => unseal('litellm-keys', stored); // null : FORGE_SECRET modifié, la clé doit être ressaisie

interface UserLlmRow {
  user_id: number;
  api_key: string | null;
  key_hint: string | null;
  model: string | null;
}

function userRow(userId: number): UserLlmRow | undefined {
  return one<UserLlmRow>('SELECT user_id, api_key, key_hint, model FROM user_llm WHERE user_id = ?', [userId]);
}

export function setUserKey(userId: number, key: string | null): void {
  const hint = key ? `…${key.slice(-4)}` : null;
  run(
    `INSERT INTO user_llm (user_id, api_key, key_hint) VALUES (?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET api_key = excluded.api_key, key_hint = excluded.key_hint, updated_at = datetime('now')`,
    [userId, key ? encrypt(key) : null, hint],
  );
}

export function setUserModel(userId: number, model: string | null): void {
  run(
    `INSERT INTO user_llm (user_id, model) VALUES (?, ?)
     ON CONFLICT(user_id) DO UPDATE SET model = excluded.model, updated_at = datetime('now')`,
    [userId, model],
  );
}

export function getUserKey(userId: number): string | null {
  const r = userRow(userId);
  return r?.api_key ? decrypt(r.api_key) : null;
}

/** Ce que l'interface peut afficher : jamais la clé elle-même. */
export function userLlmInfo(userId: number) {
  const r = userRow(userId);
  const s = getLiteLlmSettings();
  const hasKey = Boolean(r?.api_key && decrypt(r.api_key));
  return {
    enabled: Boolean(s.endpoint),
    endpoint: s.endpoint,
    hasKey,
    keyHint: hasKey ? r?.key_hint ?? null : null,
    keyUnreadable: Boolean(r?.api_key) && !hasKey,
    model: r?.model ?? null,
    defaultModel: s.defaultModel,
    effectiveModel: r?.model ?? s.defaultModel,
  };
}

// ------------------------------------------------------------------ Appels au proxy

export async function listModels(key: string | null, endpoint = getLiteLlmSettings().endpoint): Promise<string[]> {
  if (!endpoint) throw new LlmConfigError("Le proxy LiteLLM n'est pas configuré (Administration › Service IA).");
  let res: Response;
  try {
    res = await fetch(`${endpoint}/v1/models`, {
      headers: key ? { authorization: `Bearer ${key}` } : {},
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    throw new LlmError(`Proxy LiteLLM injoignable (${endpoint}) : ${(e as Error).message}`, true);
  }
  if (res.status === 401 || res.status === 403) throw new LlmConfigError('Clé virtuelle LiteLLM refusée par le proxy (invalide, expirée ou bloquée).');
  if (!res.ok) throw new LlmError(`LiteLLM HTTP ${res.status} : ${(await res.text()).slice(0, 300)}`, res.status >= 500);
  const data = (await res.json()) as { data?: { id?: string }[] };
  return [...new Set((data.data ?? []).map((m) => m.id).filter((x): x is string => Boolean(x)))].sort((a, b) => a.localeCompare(b));
}

// ------------------------------------------------------------------ Capacités des modèles

const capsCache = new Map<string, { at: number; caps: LlmCapabilities }>();
const CAPS_TTL_MS = 10 * 60_000;

/**
 * Le modèle accepte-t-il images et PDF ? D'après /v1/model/info du proxy (supports_vision, supports_pdf_input).
 * En cas de doute (information absente, proxy muet) : non, et l'on garde le mode « profil seul ».
 */
export async function modelCapabilities(key: string, model: string, endpoint = getLiteLlmSettings().endpoint): Promise<LlmCapabilities> {
  if (!endpoint) return NO_FILES;
  const cacheKey = `${endpoint}|${key.slice(-8)}|${model}`;
  const hit = capsCache.get(cacheKey);
  if (hit && Date.now() - hit.at < CAPS_TTL_MS) return hit.caps;
  let caps = NO_FILES;
  try {
    const res = await fetch(`${endpoint}/v1/model/info`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000) });
    if (res.ok) {
      const data = (await res.json()) as {
        data?: {
          model_name?: string;
          model_info?: {
            supports_vision?: boolean | null;
            supports_pdf_input?: boolean | null;
            max_input_tokens?: number | null;
            input_cost_per_token?: number | null;
            output_cost_per_token?: number | null;
          };
        }[];
      };
      rememberPrices(data.data ?? []);
      const entries = (data.data ?? []).filter((d) => d.model_name === model);
      const limits = entries.map((e) => e.model_info?.max_input_tokens).filter((n): n is number => typeof n === 'number' && n > 0);
      // Plusieurs déploiements du même nom : on retient le plus cher (estimation prudente).
      const price = (k: 'input_cost_per_token' | 'output_cost_per_token') =>
        Math.max(0, ...entries.map((e) => e.model_info?.[k]).filter((n): n is number => typeof n === 'number' && Number.isFinite(n)));
      const pricing = { input: price('input_cost_per_token'), output: price('output_cost_per_token') };
      caps = {
        vision: entries.some((e) => e.model_info?.supports_vision === true),
        pdf: entries.some((e) => e.model_info?.supports_pdf_input === true),
        ...(limits.length ? { maxInputTokens: Math.min(...limits) } : {}),
        ...(pricing.input > 0 || pricing.output > 0 ? { pricing } : {}),
      };
    }
  } catch {
    /* proxy muet : on reste prudent */
  }
  capsCache.set(cacheKey, { at: Date.now(), caps });
  return caps;
}

/** Mémorise le prix de chaque modèle publié par le proxy (le plus cher en cas de déploiements multiples). */
function rememberPrices(entries: { model_name?: string; model_info?: { input_cost_per_token?: number | null; output_cost_per_token?: number | null } }[]): void {
  const best = new Map<string, { input: number; output: number }>();
  for (const e of entries) {
    const i = e.model_info?.input_cost_per_token;
    const o = e.model_info?.output_cost_per_token;
    if (!e.model_name || typeof i !== 'number' || typeof o !== 'number' || (i <= 0 && o <= 0)) continue;
    const cur = best.get(e.model_name);
    best.set(e.model_name, { input: Math.max(i, cur?.input ?? 0), output: Math.max(o, cur?.output ?? 0) });
  }
  for (const [model, p] of best) saveModelPrice(model, p);
}

export function saveModelPrice(model: string, p: { input: number; output: number }): void {
  run(
    `INSERT INTO model_prices (model, input_per_token, output_per_token) VALUES (?, ?, ?)
     ON CONFLICT(model) DO UPDATE SET input_per_token = excluded.input_per_token, output_per_token = excluded.output_per_token, updated_at = datetime('now')`,
    [model, p.input, p.output],
  );
}

export function clearCapabilitiesCache(): void {
  capsCache.clear();
}

/** Fournisseur de l'utilisateur : son modèle, avec sa clé virtuelle. */
export function liteLlmProviderFor(userId: number): OpenAiCompatibleProvider {
  const s = getLiteLlmSettings();
  if (!s.endpoint) throw new LlmConfigError("Le proxy LiteLLM n'est pas configuré.");
  const key = getUserKey(userId);
  if (!key) throw new LlmConfigError("Aucune clé d'accès au service d'intelligence artificielle ne vous est attribuée. Contactez un administrateur.");
  const model = userRow(userId)?.model ?? s.defaultModel;
  if (!model) throw new LlmConfigError("Aucun modèle d'intelligence artificielle n'est choisi : sélectionnez-en un dans vos préférences.");
  const provider = new OpenAiCompatibleProvider('litellm', {
    type: 'openai-compatible',
    model,
    endpoint: `${s.endpoint}/v1`,
    apiKey: key,
    temperature: 0.2,
    maxOutputTokens: s.maxOutputTokens,
    timeoutMs: s.timeoutMs,
    ...(s.reasoningEffort !== 'auto' ? { reasoningEffort: s.reasoningEffort } : {}),
    dropParams: true,
  });
  provider.capabilitiesOverride = () => modelCapabilities(key, model, s.endpoint);
  // Budget épuisé : refus net avant l'appel (aucune requête inutile au modèle) ; refus du proxy complété
  // par la date de renouvellement, que son message ne donne pas.
  const generate = provider.generate.bind(provider);
  provider.generate = async (req) => {
    if ((await keyBudget(key, s.endpoint))?.level === 'exceeded') {
      const fresh = await keyBudget(key, s.endpoint, true); // budget peut-être relevé entre-temps
      if (fresh?.level === 'exceeded') throw budgetError(fresh);
    }
    try {
      return await generate(req);
    } catch (e) {
      if (!(e instanceof LlmBudgetError)) throw e;
      throw budgetError(await keyBudget(key, s.endpoint, true), e);
    }
  };
  return provider;
}

/** Erreur de budget décrite par le budget épuisé de la clé (celui que le proxy a cité, sinon le plus entamé). */
function budgetError(b: KeyBudget | null, refusal?: LlmBudgetError): LlmBudgetError {
  const cited = refusal?.budget.duration;
  const w = b?.windows.find((x) => x.duration === cited) ?? b?.windows.find((x) => x.level === 'exceeded') ?? b?.windows[0];
  const budget = { ...(w ? { spend: w.spend, maxBudget: w.maxBudget, duration: w.duration, resetAt: w.resetAt } : {}), ...(refusal?.budget ?? {}) };
  if (w?.resetAt && !budget.resetAt) budget.resetAt = w.resetAt;
  return new LlmBudgetError(refusal?.message ?? `Budget d'IA épuisé (${budget.spend ?? '?'} $ sur ${budget.maxBudget ?? '?'} $)`, budget);
}

// ------------------------------------------------------------------ Budget de la clé (/key/info)

/** Seuils d'alerte : l'utilisateur est prévenu à 80 % puis à 90 % de son budget. */
export const BUDGET_THRESHOLDS = [0.8, 0.9] as const;

export interface KeyBudget {
  /** Dépense de la période en cours, en dollars (remise à zéro à chaque renouvellement). */
  spend: number;
  /** Budget de la période, en dollars ; null = pas de budget. */
  maxBudget: number | null;
  /** Durée de la période telle que LiteLLM l'exprime : "1d", "7d", "30d", "1mo"… */
  duration: string | null;
  /** Prochaine remise à zéro (ISO). */
  resetAt: string | null;
  /** Part consommée (0 à 1+), null sans budget. */
  ratio: number | null;
  /** ok | warning (≥ 80 %) | critical (≥ 90 %) | exceeded (≥ 100 %) | none (pas de budget). */
  level: 'none' | 'ok' | 'warning' | 'critical' | 'exceeded';
  /**
   * Tous les budgets de la clé (LiteLLM peut en cumuler : par jour, sur 30 jours…), du plus entamé au moins entamé.
   * Les champs ci-dessus décrivent le premier : c'est lui qui bloquera en premier.
   */
  windows: BudgetWindow[];
}

export interface BudgetWindow {
  spend: number;
  maxBudget: number;
  duration: string | null;
  resetAt: string | null;
  ratio: number;
  level: KeyBudget['level'];
}

export function budgetLevel(ratio: number | null): KeyBudget['level'] {
  if (ratio === null) return 'none';
  if (ratio >= 1) return 'exceeded';
  if (ratio >= BUDGET_THRESHOLDS[1]) return 'critical';
  if (ratio >= BUDGET_THRESHOLDS[0]) return 'warning';
  return 'ok';
}

const budgetCache = new Map<string, { at: number; budget: KeyBudget | null }>();
const BUDGET_TTL_MS = 30_000;

const numOrNull = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() && Number.isFinite(Number(v)) ? Number(v) : null);

/**
 * Budget de la clé virtuelle, lu sur le proxy (GET /key/info avec la clé elle-même).
 * Le budget peut être porté par la clé ou par son « budget » LiteLLM associé (litellm_budget_table).
 * null : proxy non configuré, route indisponible ou réponse illisible (on n'affiche alors que la consommation locale).
 */
export async function keyBudget(key: string, endpoint = getLiteLlmSettings().endpoint, fresh = false): Promise<KeyBudget | null> {
  if (!endpoint) return null;
  const cacheKey = `${endpoint}|${createHash('sha256').update(key).digest('hex').slice(0, 16)}`;
  const hit = budgetCache.get(cacheKey);
  if (!fresh && hit && Date.now() - hit.at < BUDGET_TTL_MS) return hit.budget;
  let budget: KeyBudget | null = null;
  try {
    const res = await fetch(`${endpoint}/key/info`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000) });
    if (res.ok) {
      const data = (await res.json()) as { info?: Record<string, unknown> };
      const info = data.info ?? {};
      const table = (info.litellm_budget_table ?? {}) as Record<string, unknown>;
      const spend = numOrNull(info.spend) ?? 0;
      const str = (v: unknown) => (typeof v === 'string' && v ? v : null);
      const duration = str(info.budget_duration) ?? str(table.budget_duration);
      const resetAt = str(info.budget_reset_at);
      const windows: BudgetWindow[] = [];
      const add = (spent: number, max: number | null, d: string | null, at: string | null) => {
        if (max === null || max <= 0) return;
        const ratio = spent / max;
        windows.push({ spend: spent, maxBudget: max, duration: d, resetAt: at, ratio, level: budgetLevel(ratio) });
      };
      // Budget unique (format historique) : porté par la clé ou par son budget LiteLLM associé.
      add(spend, numOrNull(info.max_budget) ?? numOrNull(table.max_budget), duration, resetAt);
      // Budgets multiples (budget_limits) : chacun a sa période ; sa dépense est dans budget_limits_usage[période].
      const usage = (info.budget_limits_usage ?? {}) as Record<string, { current_spend?: unknown } | undefined>;
      for (const l of Array.isArray(info.budget_limits) ? (info.budget_limits as Record<string, unknown>[]) : []) {
        const d = str(l.budget_duration);
        const spent = (d ? numOrNull(usage[d]?.current_spend) : null) ?? (d !== null && d === duration ? spend : null);
        if (spent === null) continue; // dépense de cette période inconnue : pas d'estimation
        if (windows.some((w) => w.duration === d && w.maxBudget === numOrNull(l.max_budget))) continue;
        add(spent, numOrNull(l.max_budget), d, str(l.reset_at));
      }
      windows.sort((a, b) => b.ratio - a.ratio);
      const first = windows[0];
      budget = first
        ? { ...first, windows }
        : { spend, maxBudget: null, duration, resetAt, ratio: null, level: 'none', windows };
    }
  } catch {
    /* proxy muet : pas d'indicateur de budget */
  }
  budgetCache.set(cacheKey, { at: Date.now(), budget });
  return budget;
}

/** Après un appel au modèle, la dépense a changé : relire le budget à la prochaine demande. */
export function clearBudgetCache(): void {
  budgetCache.clear();
}
