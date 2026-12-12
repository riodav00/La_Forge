/**
 * Valeur de la Forge : ce que coûte la fabrication d'un outil (une fois) face à ce qu'aurait coûté l'IA
 * à chaque besoin (à chaque utilisation de l'outil).
 *
 * - Coût de fabrication d'un outil = tous les appels au modèle de ses sessions (création, corrections, relectures,
 *   modifications demandées ensuite, y compris abandonnées).
 * - Équivalent IA d'une utilisation = le dernier appel de génération réussi de l'outil (la demande, les données
 *   d'exemple et le résultat produit), multiplié par un facteur réglable en administration.
 * - Une utilisation = une ouverture de l'outil, comptée au plus une fois par personne et par heure (estimation prudente :
 *   les copies téléchargées et utilisées hors de la Forge ne sont pas comptées).
 * - Économie nette = utilisations × équivalent IA − coût de fabrication (négative tant que l'outil n'est pas rentabilisé).
 * - CO2 : ordre de grandeur, d'après des facteurs par millier de Tokens réglables en administration. L'exécution d'un outil
 *   dans le navigateur est considérée comme négligeable.
 */
import { all, json, one, run } from '../core/db.ts';
import { getUserKey, keyBudget, liteLlmEnabled, type KeyBudget } from '../llm/litellm.ts';

// ------------------------------------------------------------------ Réglages

export interface UsageSettings {
  /** Grammes de CO2e par millier de Tokens envoyés au modèle. */
  co2InputGPer1k: number;
  /** Grammes de CO2e par millier de Tokens produits par le modèle (l'essentiel de l'énergie). */
  co2OutputGPer1k: number;
  /** Équivalent IA d'une utilisation, en nombre d'appels de génération (1 = un appel comparable à la fabrication). */
  perUseFactor: number;
}

export const USAGE_DEFAULTS: UsageSettings = { co2InputGPer1k: 0.1, co2OutputGPer1k: 1, perUseFactor: 1 };

export function getUsageSettings(): UsageSettings {
  const row = one<{ value: string }>("SELECT value FROM app_settings WHERE key = 'usage'");
  return { ...USAGE_DEFAULTS, ...json.parse<Partial<UsageSettings>>(row?.value, {}) };
}

export function saveUsageSettings(s: UsageSettings): void {
  run("INSERT INTO app_settings (key, value) VALUES ('usage', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')", [JSON.stringify(s)]);
}

// ------------------------------------------------------------------ Mesures

export interface Measure {
  inputTokens: number;
  outputTokens: number;
  tokens: number;
  /** Dollars ; null si aucun appel n'a de coût connu. */
  costUsd: number | null;
  co2g: number;
}

export const ZERO: Measure = { inputTokens: 0, outputTokens: 0, tokens: 0, costUsd: null, co2g: 0 };

function measure(input: number, output: number, cost: number | null, s: UsageSettings): Measure {
  return { inputTokens: input, outputTokens: output, tokens: input + output, costUsd: cost, co2g: (input / 1000) * s.co2InputGPer1k + (output / 1000) * s.co2OutputGPer1k };
}

const addCost = (a: number | null, b: number | null) => (a === null && b === null ? null : (a ?? 0) + (b ?? 0));

function scale(m: Measure, k: number): Measure {
  return { inputTokens: m.inputTokens * k, outputTokens: m.outputTokens * k, tokens: m.tokens * k, costUsd: m.costUsd === null ? null : m.costUsd * k, co2g: m.co2g * k };
}

function minus(a: Measure, b: Measure): Measure {
  return {
    inputTokens: a.inputTokens - b.inputTokens,
    outputTokens: a.outputTokens - b.outputTokens,
    tokens: a.tokens - b.tokens,
    costUsd: a.costUsd === null ? null : a.costUsd - (b.costUsd ?? 0),
    co2g: a.co2g - b.co2g,
  };
}

function sum(list: Measure[]): Measure {
  return list.reduce(
    (t, m) => ({
      inputTokens: t.inputTokens + m.inputTokens,
      outputTokens: t.outputTokens + m.outputTokens,
      tokens: t.tokens + m.tokens,
      costUsd: addCost(t.costUsd, m.costUsd),
      co2g: t.co2g + m.co2g,
    }),
    ZERO,
  );
}

// ------------------------------------------------------------------ Outils

export interface ToolUsage {
  toolId: string;
  /** Fabrication : tous les appels au modèle liés à l'outil. */
  creation: Measure & { calls: number; estimated: boolean; costPartial: boolean };
  /** Ce qu'aurait coûté l'IA pour une utilisation ; null si aucun appel de référence. */
  perUse: Measure | null;
  uses: number;
  users: number;
  downloads: number;
  /** Ce que les utilisations auraient coûté avec l'IA. */
  avoided: Measure | null;
  /** Économie nette (avoided − creation). */
  saved: Measure | null;
  /** Nombre d'utilisations à partir duquel l'outil est rentabilisé. */
  breakEvenUses: number | null;
  lastUsedAt: string | null;
}

/** Sessions d'un outil : celles qui ont produit une version, et les demandes de modification (même abandonnées). */
const TOOL_SESSIONS = `
  SELECT session_id AS sid, tool_id FROM tool_versions WHERE session_id IS NOT NULL
  UNION
  SELECT id, base_tool_id FROM gen_sessions WHERE mode = 'version' AND base_tool_id IS NOT NULL`;

interface CallRow {
  tool_id: string;
  id: number;
  purpose: string;
  ok: number;
  input_tokens: number | null;
  output_tokens: number | null;
  tokens_estimated: number;
  cost_usd: number | null;
}

/** Coût d'un appel : celui facturé, sinon ses Tokens au prix mémorisé du modèle (alias c, prix mp). */
const COST = `COALESCE(c.cost_usd, c.input_tokens * mp.input_per_token + c.output_tokens * mp.output_per_token)`;
const PRICES = 'LEFT JOIN model_prices mp ON mp.model = c.model';

const placeholders = (n: number) => Array.from({ length: n }, () => '?').join(',');

export function toolsUsage(toolIds: string[]): Map<string, ToolUsage> {
  const out = new Map<string, ToolUsage>();
  if (!toolIds.length) return out;
  const s = getUsageSettings();
  const ph = placeholders(toolIds.length);
  const calls = all<CallRow>(
    `SELECT ts.tool_id, c.id, c.purpose, c.ok, c.input_tokens, c.output_tokens, c.tokens_estimated, ${COST} AS cost_usd
       FROM (${TOOL_SESSIONS}) ts JOIN llm_calls c ON c.session_id = ts.sid ${PRICES}
      WHERE ts.tool_id IN (${ph}) ORDER BY c.id`,
    toolIds,
  );
  const uses = all<{ tool_id: string; uses: number; users: number; last: string }>(
    `SELECT target_id AS tool_id, COUNT(DISTINCT COALESCE(user_id, 0) || '|' || strftime('%Y-%m-%d %H', at)) AS uses,
            COUNT(DISTINCT user_id) AS users, MAX(at) AS last
       FROM audit_log WHERE action = 'tool.open' AND target_id IN (${ph}) GROUP BY target_id`,
    toolIds,
  );
  const downloads = all<{ tool_id: string; n: number }>(
    `SELECT target_id AS tool_id, COUNT(*) AS n FROM audit_log WHERE action = 'tool.download' AND target_id IN (${ph}) GROUP BY target_id`,
    toolIds,
  );

  for (const id of toolIds) {
    const own = calls.filter((c) => c.tool_id === id);
    const okCalls = own.filter((c) => c.ok === 1);
    const input = okCalls.reduce((n, c) => n + (c.input_tokens ?? 0), 0);
    const output = okCalls.reduce((n, c) => n + (c.output_tokens ?? 0), 0);
    const priced = okCalls.filter((c) => c.cost_usd !== null);
    const creation = {
      ...measure(input, output, priced.length ? priced.reduce((n, c) => n + (c.cost_usd ?? 0), 0) : null, s),
      calls: own.length,
      estimated: okCalls.some((c) => c.tokens_estimated === 1),
      costPartial: priced.length > 0 && priced.length < okCalls.length,
    };
    // Appel de référence : la dernière génération réussie, à défaut l'appel réussi le plus volumineux.
    const ref =
      okCalls.filter((c) => c.purpose === 'generate' || c.purpose === 'repair').at(-1) ??
      [...okCalls].sort((a, b) => (b.input_tokens ?? 0) + (b.output_tokens ?? 0) - ((a.input_tokens ?? 0) + (a.output_tokens ?? 0)))[0];
    const perUse = ref ? scale(measure(ref.input_tokens ?? 0, ref.output_tokens ?? 0, ref.cost_usd, s), s.perUseFactor) : null;
    const u = uses.find((x) => x.tool_id === id);
    const n = u?.uses ?? 0;
    const avoided = perUse ? scale(perUse, n) : null;
    out.set(id, {
      toolId: id,
      creation,
      perUse,
      uses: n,
      users: u?.users ?? 0,
      downloads: downloads.find((d) => d.tool_id === id)?.n ?? 0,
      avoided,
      saved: avoided ? minus(avoided, creation) : null,
      breakEvenUses: perUse && perUse.tokens > 0 ? Math.max(1, Math.ceil(creation.tokens / perUse.tokens)) : null,
      lastUsedAt: u?.last ?? null,
    });
  }
  return out;
}

export function toolUsage(toolId: string): ToolUsage {
  return toolsUsage([toolId]).get(toolId)!;
}

// ------------------------------------------------------------------ Utilisateur

interface Agg {
  calls: number;
  input: number | null;
  output: number | null;
  cost: number | null;
}

function consumption(userId: number, where: string, params: (string | number)[] = []): Measure & { calls: number } {
  const r = one<Agg>(
    `SELECT COUNT(*) AS calls, SUM(c.input_tokens) AS input, SUM(c.output_tokens) AS output, SUM(${COST}) AS cost
       FROM llm_calls c ${PRICES} WHERE c.user_id = ? AND c.ok = 1 ${where}`,
    [userId, ...params],
  );
  return { ...measure(r?.input ?? 0, r?.output ?? 0, r?.cost ?? null, getUsageSettings()), calls: r?.calls ?? 0 };
}

export interface UserBudgetView {
  /** Budget LiteLLM de la clé de l'utilisateur ; null s'il n'y en a pas ou s'il est illisible. */
  budget: KeyBudget | null;
  today: Measure & { calls: number };
  month: Measure & { calls: number };
}

/** Indicateur léger (en-tête de l'application) : budget de la clé et consommation du jour et du mois. */
export async function userBudget(userId: number): Promise<UserBudgetView> {
  const key = liteLlmEnabled() ? getUserKey(userId) : null;
  return {
    budget: key ? await keyBudget(key) : null,
    today: consumption(userId, "AND date(c.at, 'localtime') = date('now', 'localtime')"),
    month: consumption(userId, "AND strftime('%Y-%m', c.at, 'localtime') = strftime('%Y-%m', 'now', 'localtime')"),
  };
}

export async function userDashboard(userId: number) {
  const s = getUsageSettings();
  const head = await userBudget(userId);
  const total = consumption(userId, '');
  const unpublished = consumption(userId, `AND (c.session_id IS NULL OR c.session_id NOT IN (SELECT sid FROM (${TOOL_SESSIONS})))`);

  const daily = all<{ day: string; calls: number; input: number; output: number; cost: number | null }>(
    `SELECT date(c.at, 'localtime') AS day, COUNT(*) AS calls, SUM(c.input_tokens) AS input, SUM(c.output_tokens) AS output, SUM(${COST}) AS cost
       FROM llm_calls c ${PRICES} WHERE c.user_id = ? AND c.ok = 1 AND c.at >= datetime('now', '-30 days') GROUP BY day ORDER BY day`,
    [userId],
  ).map((d) => ({ day: d.day, calls: d.calls, ...measure(d.input ?? 0, d.output ?? 0, d.cost, s) }));

  // Mes outils : coût de fabrication, utilisations (par tous), économies.
  const tools = all<{ id: string; name: string; card_id: string; status: string; visibility: string; created_at: string }>(
    'SELECT id, name, card_id, status, visibility, created_at FROM tools WHERE owner_id = ? ORDER BY updated_at DESC',
    [userId],
  );
  const usage = toolsUsage(tools.map((t) => t.id));
  const toolRows = tools.map((t) => ({ ...t, usage: usage.get(t.id)! }));

  // Mes exécutions : ouvertures d'outils (les miens et ceux partagés avec moi), au plus une par outil et par heure.
  const runs = all<{ day: string; n: number }>(
    `SELECT day, COUNT(*) AS n FROM (
       SELECT DISTINCT date(at, 'localtime') AS day, target_id, strftime('%Y-%m-%d %H', at) AS h
         FROM audit_log WHERE action = 'tool.open' AND user_id = ? AND at >= datetime('now', '-30 days'))
      GROUP BY day ORDER BY day`,
    [userId],
  );
  const used = all<{ id: string; name: string; owner: string; mine: number; uses: number; last: string }>(
    `SELECT t.id, t.name, u.display_name AS owner, t.owner_id = ? AS mine,
            COUNT(DISTINCT strftime('%Y-%m-%d %H', a.at)) AS uses, MAX(a.at) AS last
       FROM audit_log a JOIN tools t ON t.id = a.target_id JOIN users u ON u.id = t.owner_id
      WHERE a.action = 'tool.open' AND a.user_id = ?
      GROUP BY t.id ORDER BY uses DESC, last DESC LIMIT 10`,
    [userId, userId],
  );
  const myRuns = one<{ n: number }>(
    `SELECT COUNT(*) AS n FROM (SELECT DISTINCT target_id, strftime('%Y-%m-%d %H', at) FROM audit_log WHERE action = 'tool.open' AND user_id = ?)`,
    [userId],
  )?.n ?? 0;

  // Ce que mes propres utilisations auraient coûté avec l'IA (outils de n'importe qui).
  const usedUsage = toolsUsage(used.map((u) => u.id));
  const myAvoided = sum(used.map((u) => (usedUsage.get(u.id)?.perUse ? scale(usedUsage.get(u.id)!.perUse!, u.uses) : ZERO)));

  const measured = toolRows.map((t) => t.usage).filter((u) => u.saved);
  return {
    ...head,
    total,
    unpublished,
    daily,
    settings: s,
    tools: toolRows,
    toolTotals: {
      count: tools.length,
      published: tools.filter((t) => t.status === 'published').length,
      uses: toolRows.reduce((n, t) => n + t.usage.uses, 0),
      creation: sum(toolRows.map((t) => t.usage.creation)),
      avoided: sum(measured.map((u) => u.avoided!)),
      saved: sum(measured.map((u) => u.saved!)),
      profitable: measured.filter((u) => (u.saved?.tokens ?? 0) > 0).length,
    },
    runs: { total: myRuns, daily: runs, tools: used.map((u) => ({ ...u, mine: Boolean(u.mine) })), avoided: myAvoided },
  };
}

// ------------------------------------------------------------------ Plateforme (administration)

export function platformUsage() {
  const s = getUsageSettings();
  const r = one<Agg>(`SELECT COUNT(*) AS calls, SUM(c.input_tokens) AS input, SUM(c.output_tokens) AS output, SUM(${COST}) AS cost FROM llm_calls c ${PRICES} WHERE c.ok = 1`);
  const ids = all<{ id: string }>('SELECT id FROM tools').map((t) => t.id);
  const usage = [...toolsUsage(ids).values()];
  const measured = usage.filter((u) => u.saved);
  return {
    consumption: { ...measure(r?.input ?? 0, r?.output ?? 0, r?.cost ?? null, s), calls: r?.calls ?? 0 },
    uses: usage.reduce((n, u) => n + u.uses, 0),
    avoided: sum(measured.map((u) => u.avoided!)),
    saved: sum(measured.map((u) => u.saved!)),
  };
}
