/**
 * Embeddings (vecteurs de sens) pour la recherche des outils similaires. Ils sont calculés par la plateforme, avec SA
 * clé et UN modèle choisis par l'administrateur (Administration › Service IA) : des vecteurs ne se comparent que s'ils
 * viennent du même modèle, et le modèle n'a pas à être ouvert sur la clé de chaque utilisateur.
 *
 * Appel standard /v1/embeddings du proxy LiteLLM (rien de propre à un fournisseur). Sans proxy, avec le fournisseur
 * simulé de config/llm.yaml (tests, démonstration), des vecteurs simulés déterministes sont produits. Sinon, la
 * recherche se fait sans vecteurs (mots du texte seulement).
 *
 * La clé est chiffrée en base (comme les clés virtuelles des utilisateurs) et n'est jamais renvoyée au navigateur.
 */
import { createHash } from 'node:crypto';
import { getLlmConfig } from '../core/config.ts';
import { seal, unseal } from '../core/crypto.ts';
import { one, run } from '../core/db.ts';
import { getLiteLlmSettings, liteLlmEnabled, modelCapabilities } from './litellm.ts';
import { LlmConfigError, LlmError } from './types.ts';

interface Stored {
  model: string | null;
  key: string | null;
  keyHint: string | null;
}

const PURPOSE = 'platform-embedding-key';
export const MOCK_EMBEDDING_MODEL = 'simulation';
const MOCK_DIMS = 256;
/** Textes par appel au proxy. */
const BATCH = 32;

function stored(): Stored {
  const row = one<{ value: string }>("SELECT value FROM app_settings WHERE key = 'embeddings'");
  const empty: Stored = { model: null, key: null, keyHint: null };
  if (!row) return empty;
  try {
    return { ...empty, ...(JSON.parse(row.value) as Partial<Stored>) };
  } catch {
    return empty;
  }
}

function save(s: Stored) {
  run("INSERT INTO app_settings (key, value) VALUES ('embeddings', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')", [JSON.stringify(s)]);
}

/** Modèle, et clé : `undefined` la garde, `null` l'efface, un texte la remplace. */
export function saveEmbeddingSettings(input: { model: string | null; key?: string | null }): void {
  const s = stored();
  const model = input.model?.trim() || null;
  let { key, keyHint } = s;
  if (input.key === null) (key = null), (keyHint = null);
  else if (typeof input.key === 'string' && input.key.trim()) {
    const k = input.key.trim();
    key = seal(PURPOSE, k);
    keyHint = `…${k.slice(-4)}`;
  }
  save({ model, key, keyHint });
}

function platformKey(): string | null {
  const s = stored();
  return s.key ? unseal(PURPOSE, s.key) : null;
}

/** Simulation : pas de proxy, fournisseur simulé de config/llm.yaml. */
function simulated(): boolean {
  if (liteLlmEnabled()) return false;
  const cfg = getLlmConfig();
  return cfg.providers[cfg.provider]?.type === 'mock';
}

/** Ce que l'administration affiche : jamais la clé. */
export function embeddingInfo() {
  const s = stored();
  const keyReadable = Boolean(s.key && platformKey());
  return {
    model: s.model,
    hasKey: keyReadable,
    keyHint: keyReadable ? s.keyHint : null,
    keyUnreadable: Boolean(s.key) && !keyReadable,
    proxy: getLiteLlmSettings().endpoint,
    simulated: simulated(),
    ready: embeddingModel() !== null,
  };
}

/** Modèle des vecteurs utilisables maintenant ; null : recherche sans vecteurs. */
export function embeddingModel(): string | null {
  if (simulated()) return MOCK_EMBEDDING_MODEL;
  const s = stored();
  return liteLlmEnabled() && s.model && platformKey() ? s.model : null;
}

/** Vecteurs des textes, dans l'ordre. Erreur explicite si les vecteurs ne sont pas configurés ou si le proxy échoue. */
export async function embed(texts: string[], why: string): Promise<{ model: string; vectors: Float32Array[] }> {
  if (!texts.length) return { model: embeddingModel() ?? '', vectors: [] };
  if (simulated()) return { model: MOCK_EMBEDDING_MODEL, vectors: texts.map(mockVector) };
  const s = stored();
  const key = platformKey();
  const endpoint = getLiteLlmSettings().endpoint;
  if (!endpoint || !s.model || !key)
    throw new LlmConfigError('Recherche par le sens non configurée : renseignez le modèle d’embeddings et la clé de la plateforme (Administration › Service IA).');
  const vectors: Float32Array[] = [];
  for (let i = 0; i < texts.length; i += BATCH) vectors.push(...(await callProxy(endpoint, key, s.model, texts.slice(i, i + BATCH), why)));
  return { model: s.model, vectors };
}

async function callProxy(endpoint: string, key: string, model: string, input: string[], why: string): Promise<Float32Array[]> {
  const t0 = Date.now();
  const chars = input.reduce((n, t) => n + t.length, 0);
  const fail = (message: string, retryable = false): never => {
    logCall({ model, chars, ms: Date.now() - t0, ok: false, error: message, why });
    throw new LlmError(message, retryable);
  };
  let res: Response;
  try {
    res = await fetch(`${endpoint}/v1/embeddings`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, input }),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    return fail(`Proxy LiteLLM injoignable pour les embeddings : ${(e as Error).message}`, true);
  }
  if (res.status === 401 || res.status === 403) return fail('Clé de la plateforme refusée par le proxy pour les embeddings (invalide, expirée, ou modèle non autorisé).');
  if (!res.ok) return fail(`Embeddings : LiteLLM HTTP ${res.status} : ${(await res.text()).slice(0, 300)}`, res.status >= 500);
  const body = (await res.json()) as { data?: { index?: number; embedding?: number[] }[]; usage?: { prompt_tokens?: number } };
  const data = [...(body.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  if (data.length !== input.length || data.some((d) => !Array.isArray(d.embedding) || !d.embedding.length)) return fail('Embeddings : réponse du proxy incomplète.');
  const header = Number(res.headers.get('x-litellm-response-cost'));
  let cost = res.headers.has('x-litellm-response-cost') && Number.isFinite(header) && header >= 0 ? header : null;
  const tokens = body.usage?.prompt_tokens ?? null;
  if (cost === null && tokens !== null) {
    const caps = await modelCapabilities(key, model, endpoint).catch(() => undefined);
    if (caps?.pricing) cost = tokens * caps.pricing.input;
  }
  logCall({ model, chars, ms: Date.now() - t0, ok: true, tokens, cost, why });
  return data.map((d) => normalize(Float32Array.from(d.embedding!)));
}

/** Consommation journalisée comme les autres appels à l'IA, au nom de la plateforme (aucun utilisateur). */
function logCall(c: { model: string; chars: number; ms: number; ok: boolean; error?: string; tokens?: number | null; cost?: number | null; why: string }) {
  run(
    `INSERT INTO llm_calls (purpose, provider, model, prompt_chars, response_chars, duration_ms, ok, error, input_tokens, output_tokens, tokens_estimated, cost_usd)
     VALUES (?, 'litellm-plateforme', ?, ?, 0, ?, ?, ?, ?, 0, ?, ?)`,
    [
      `embedding:${c.why}`,
      c.model,
      c.chars,
      c.ms,
      c.ok ? 1 : 0,
      c.error?.slice(0, 1000) ?? null,
      c.ok ? (c.tokens ?? Math.ceil(c.chars / 4)) : null,
      c.ok && (c.tokens === null || c.tokens === undefined) ? 1 : 0,
      c.ok ? (c.cost ?? null) : null,
    ],
  );
}

// ------------------------------------------------------------------ Vecteurs

function normalize(v: Float32Array): Float32Array {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= n;
  return v;
}

/** Proximité de deux vecteurs normalisés (cosinus), de -1 à 1 ; 0 si les dimensions diffèrent. */
export function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return 0;
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

export function toBlob(v: Float32Array): Uint8Array {
  return new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));
}

export function fromBlob(b: Uint8Array): Float32Array {
  const copy = new Uint8Array(b);
  return new Float32Array(copy.buffer, 0, Math.floor(copy.byteLength / 4));
}

/**
 * Vecteur simulé : chaque mot (sans accents, en minuscules) est réparti sur quelques dimensions par une empreinte.
 * Deux textes qui partagent des mots sont donc proches ; il ne comprend pas les synonymes (c'est une simulation).
 */
function mockVector(text: string): Float32Array {
  const v = new Float32Array(MOCK_DIMS);
  const words = text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 2);
  for (const w of words) {
    const h = createHash('sha256').update(w).digest();
    for (let k = 0; k < 3; k++) v[h[k] % MOCK_DIMS] += h[k + 3] & 1 ? 1 : -1;
  }
  return normalize(v);
}
