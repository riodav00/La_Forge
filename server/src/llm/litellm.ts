/**
 * Proxy LiteLLM : l'administrateur renseigne l'URL du proxy et la clé virtuelle de chaque utilisateur ;
 * chaque utilisateur choisit son modèle parmi ceux que sa clé autorise.
 * Les clés sont chiffrées en base (AES-256-GCM, clé dérivée de FORGE_SECRET) et ne sont jamais renvoyées au navigateur.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { forgeSecret } from '../core/config.ts';
import { one, run } from '../core/db.ts';
import { OpenAiCompatibleProvider } from './openaiCompatible.ts';
import { LlmConfigError, LlmError, NO_FILES, type LlmCapabilities } from './types.ts';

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
}

const DEFAULTS: LiteLlmSettings = { endpoint: null, defaultModel: null, timeoutMs: 240_000, maxOutputTokens: 32_000, shareFiles: 'auto' };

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

function cipherKey(): Buffer {
  return createHash('sha256').update(`${forgeSecret()}:litellm-keys`).digest();
}

function encrypt(plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', cipherKey(), iv);
  const data = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), data.toString('base64')].join(':');
}

function decrypt(stored: string): string | null {
  const [v, iv, tag, data] = stored.split(':');
  if (v !== 'v1' || !iv || !tag || !data) return null;
  try {
    const d = createDecipheriv('aes-256-gcm', cipherKey(), Buffer.from(iv, 'base64'));
    d.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8');
  } catch {
    return null; // FORGE_SECRET modifié : la clé doit être ressaisie
  }
}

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
    dropParams: true,
  });
  provider.capabilitiesOverride = () => modelCapabilities(key, model, s.endpoint);
  return provider;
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
export async function keyBudget(key: string, endpoint = getLiteLlmSettings().endpoint): Promise<KeyBudget | null> {
  if (!endpoint) return null;
  const cacheKey = `${endpoint}|${createHash('sha256').update(key).digest('hex').slice(0, 16)}`;
  const hit = budgetCache.get(cacheKey);
  if (hit && Date.now() - hit.at < BUDGET_TTL_MS) return hit.budget;
  let budget: KeyBudget | null = null;
  try {
    const res = await fetch(`${endpoint}/key/info`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000) });
    if (res.ok) {
      const data = (await res.json()) as { info?: Record<string, unknown> };
      const info = data.info ?? {};
      const table = (info.litellm_budget_table ?? {}) as Record<string, unknown>;
      const spend = numOrNull(info.spend) ?? 0;
      const maxBudget = numOrNull(info.max_budget) ?? numOrNull(table.max_budget);
      const ratio = maxBudget && maxBudget > 0 ? spend / maxBudget : null;
      budget = {
        spend,
        maxBudget: maxBudget && maxBudget > 0 ? maxBudget : null,
        duration: (typeof info.budget_duration === 'string' && info.budget_duration) || (typeof table.budget_duration === 'string' && table.budget_duration) || null,
        resetAt: typeof info.budget_reset_at === 'string' ? info.budget_reset_at : null,
        ratio,
        level: budgetLevel(ratio),
      };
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
