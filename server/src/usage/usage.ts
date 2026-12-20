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
 *
 * Workflows, même logique :
 * - Coût de fabrication = les appels de son assistant (llm_calls.workflow_id).
 * - Une utilisation = une exécution réelle réussie (les simulations sont des essais).
 * - Équivalent IA d'une exécution = ce qu'une IA aurait dû lire (le plan comme consigne, les données lues dans les
 *   fichiers et les réponses des connecteurs) et produire (les données déposées), à 4 caractères par Token, au prix du
 *   modèle qui a construit le workflow ; multiplié par un facteur réglable en administration.
 * - Économie nette = Σ équivalents IA des exécutions − coût de fabrication.
 */
import { all, json, one, run } from '../core/db.ts';
import { getUserKey, keyBudget, liteLlmEnabled, type KeyBudget } from '../llm/litellm.ts';
import { getRouting, PURPOSE_USE, USE_LABEL, type ModelUse } from '../llm/routing.ts';
import type { LlmPurpose } from '../llm/types.ts';

// ------------------------------------------------------------------ Réglages

export interface UsageSettings {
  /** Grammes de CO2e par millier de Tokens envoyés au modèle. */
  co2InputGPer1k: number;
  /** Grammes de CO2e par millier de Tokens produits par le modèle (l'essentiel de l'énergie). */
  co2OutputGPer1k: number;
  /** Équivalent IA d'une utilisation, en nombre d'appels de génération (1 = un appel comparable à la fabrication). */
  perUseFactor: number;
  /** Équivalent IA d'une exécution de workflow : multiplicateur des Tokens estimés d'après les données traitées. */
  perRunFactor: number;
}

export const USAGE_DEFAULTS: UsageSettings = { co2InputGPer1k: 0.1, co2OutputGPer1k: 1, perUseFactor: 1, perRunFactor: 1 };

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

// ------------------------------------------------------------------ Workflows

export interface WorkflowUsage {
  workflowId: string;
  /** Fabrication : les appels de l'assistant du workflow. */
  creation: Measure & { calls: number; estimated: boolean; costPartial: boolean };
  /** Exécutions réelles réussies. */
  runs: number;
  users: number;
  /** Simulations (essais) : non comptées. */
  simulations: number;
  /** Équivalent IA moyen d'une exécution ; null tant qu'aucune exécution n'est comptée. */
  perRun: Measure | null;
  /** Ce que les exécutions auraient coûté avec l'IA. */
  avoided: Measure;
  /**
   * IA réellement consommée par les étapes « agent » (agents du Studio), simulations comprises : l'agent y répond
   * vraiment. Déduite de l'économie nette ; null si le workflow n'a jamais sollicité d'agent.
   */
  agents: (Measure & { calls: number }) | null;
  /** Économie nette (avoided − creation − agents) ; null tant qu'aucune exécution n'est comptée. */
  saved: Measure | null;
  breakEvenRuns: number | null;
  lastRunAt: string | null;
}

/** Tokens d'une exécution si une IA avait fait le travail : consigne (le plan) et données lues ; données produites. */
const CHARS_PER_TOKEN = 4;
export function runTokens(planChars: number, dataIn: number, dataOut: number): { input: number; output: number } {
  return { input: Math.ceil((planChars + dataIn) / CHARS_PER_TOKEN), output: Math.ceil(dataOut / CHARS_PER_TOKEN) };
}

/** Prix du modèle qui a construit le workflow (dernier appel réussi au prix connu) ; à défaut, null : Tokens seuls. */
function workflowPrices(ids: string[]): Map<string, { input: number; output: number }> {
  const rows = all<{ workflow_id: string; input: number; output: number }>(
    `SELECT c.workflow_id, mp.input_per_token AS input, mp.output_per_token AS output
       FROM llm_calls c JOIN model_prices mp ON mp.model = c.model
      WHERE c.ok = 1 AND c.workflow_id IN (${placeholders(ids.length)}) ORDER BY c.id`,
    ids,
  );
  return new Map(rows.map((r) => [r.workflow_id, { input: r.input, output: r.output }]));
}

/** Équivalent IA d'une exécution (avec le facteur de l'administration). */
export function runEquivalent(workflowId: string, planChars: number, dataIn: number, dataOut: number): Measure {
  const s = getUsageSettings();
  const t = runTokens(planChars, dataIn, dataOut);
  const p = workflowPrices([workflowId]).get(workflowId);
  return scale(measure(t.input, t.output, p ? t.input * p.input + t.output * p.output : null, s), s.perRunFactor);
}

export function workflowsUsage(ids: string[]): Map<string, WorkflowUsage> {
  const out = new Map<string, WorkflowUsage>();
  if (!ids.length) return out;
  const s = getUsageSettings();
  const ph = placeholders(ids.length);
  const calls = all<CallRow & { workflow_id: string }>(
    `SELECT c.workflow_id, c.workflow_id AS tool_id, c.id, c.purpose, c.ok, c.input_tokens, c.output_tokens, c.tokens_estimated, ${COST} AS cost_usd
       FROM llm_calls c ${PRICES} WHERE c.workflow_id IN (${ph}) ORDER BY c.id`,
    ids,
  );
  // Exécutions réelles réussies, avec la taille du plan exécuté (la consigne qu'il aurait fallu donner à une IA).
  const runs = all<{ workflow_id: string; user_id: number | null; plan_chars: number; data_in: number; data_out: number; at: string }>(
    `SELECT r.workflow_id, r.user_id, length(v.plan) AS plan_chars, r.data_in_chars AS data_in, r.data_out_chars AS data_out, r.started_at AS at
       FROM workflow_runs r JOIN workflow_versions v ON v.workflow_id = r.workflow_id AND v.version = r.version
      WHERE r.workflow_id IN (${ph}) AND r.mode = 'real' AND r.status = 'success'`,
    ids,
  );
  const sims = all<{ workflow_id: string; n: number }>(
    `SELECT workflow_id, COUNT(*) AS n FROM workflow_runs WHERE workflow_id IN (${ph}) AND mode = 'simulation' GROUP BY workflow_id`,
    ids,
  );
  const prices = workflowPrices(ids);
  const agentCalls = all<CallRow & { workflow_id: string }>(
    `SELECT r.workflow_id, r.workflow_id AS tool_id, c.id, c.purpose, c.ok, c.input_tokens, c.output_tokens, c.tokens_estimated, ${COST} AS cost_usd
       FROM llm_calls c ${PRICES} JOIN workflow_runs r ON r.id = c.workflow_run_id WHERE r.workflow_id IN (${ph}) AND c.ok = 1`,
    ids,
  );

  for (const id of ids) {
    const own = calls.filter((c) => c.workflow_id === id);
    const okCalls = own.filter((c) => c.ok === 1);
    const priced = okCalls.filter((c) => c.cost_usd !== null);
    const creation = {
      ...measure(
        okCalls.reduce((n, c) => n + (c.input_tokens ?? 0), 0),
        okCalls.reduce((n, c) => n + (c.output_tokens ?? 0), 0),
        priced.length ? priced.reduce((n, c) => n + (c.cost_usd ?? 0), 0) : null,
        s,
      ),
      calls: own.length,
      estimated: okCalls.some((c) => c.tokens_estimated === 1),
      costPartial: priced.length > 0 && priced.length < okCalls.length,
    };
    const mine = runs.filter((r) => r.workflow_id === id);
    const p = prices.get(id);
    const each = mine.map((r) => {
      const t = runTokens(r.plan_chars, r.data_in, r.data_out);
      return scale(measure(t.input, t.output, p ? t.input * p.input + t.output * p.output : null, s), s.perRunFactor);
    });
    const avoided = sum(each);
    const perRun = each.length ? scale(avoided, 1 / each.length) : null;
    const mineAgents = agentCalls.filter((c) => c.workflow_id === id);
    const pricedAgents = mineAgents.filter((c) => c.cost_usd !== null);
    const agents = mineAgents.length
      ? {
          ...measure(
            mineAgents.reduce((n, c) => n + (c.input_tokens ?? 0), 0),
            mineAgents.reduce((n, c) => n + (c.output_tokens ?? 0), 0),
            pricedAgents.length ? pricedAgents.reduce((n, c) => n + (c.cost_usd ?? 0), 0) : null,
            s,
          ),
          calls: mineAgents.length,
        }
      : null;
    const spent = agents ? sum([creation, agents]) : creation;
    out.set(id, {
      workflowId: id,
      creation,
      runs: mine.length,
      users: new Set(mine.map((r) => r.user_id)).size,
      simulations: sims.find((x) => x.workflow_id === id)?.n ?? 0,
      perRun,
      avoided,
      agents,
      saved: each.length ? minus(avoided, spent) : null,
      breakEvenRuns: perRun && perRun.tokens > 0 ? Math.max(1, Math.ceil(creation.tokens / perRun.tokens)) : null,
      lastRunAt: mine.map((r) => r.at).sort().at(-1) ?? null,
    });
  }
  return out;
}

export function workflowUsage(id: string): WorkflowUsage {
  return workflowsUsage([id]).get(id)!;
}

// ------------------------------------------------------------------ Agents du Studio

/** Usage d'un agent : par où passent ses demandes. */
export type AgentUse = 'conversation' | 'application' | 'workflow' | 'controle';

export interface AgentUsage {
  agentId: string;
  /** Conception : assistant de création, documentation, jugement des contrôles par l'IA. */
  design: Measure & { calls: number };
  /** Usage, par canal (conversation d'essai ou d'utilisateur, application, workflow, contrôles avant publication). */
  uses: Record<AgentUse, Measure & { calls: number; users: number }>;
  /** Tout l'usage (hors conception). */
  total: Measure & { calls: number; users: number };
  /** Coût moyen d'une demande (réponse du modèle), hors conception ; null sans demande. */
  perCall: Measure | null;
  /** Usage des 30 derniers jours, jour par jour (dollars et demandes). */
  daily: { day: string; calls: number; costUsd: number | null }[];
  /** Part des appels dont les tokens sont estimés, ou dont le coût est inconnu. */
  estimated: boolean;
  costPartial: boolean;
}

/** Canal d'un appel d'agent → usage affiché. Les anciens appels sans canal : workflow s'ils ont une exécution, sinon conversation. */
const USE_OF_CALL = `CASE
  WHEN c.workflow_run_id IS NOT NULL THEN 'workflow'
  WHEN c.agent_channel = 'check' THEN 'controle'
  WHEN c.agent_channel IN ('tool', 'task') THEN 'application'
  ELSE 'conversation' END`;

export function agentUsage(agentId: string): AgentUsage {
  const s = getUsageSettings();
  const agg = (where: string) =>
    one<Agg & { users: number; estimated: number; unpriced: number }>(
      `SELECT COUNT(*) AS calls, SUM(c.input_tokens) AS input, SUM(c.output_tokens) AS output, SUM(${COST}) AS cost,
              COUNT(DISTINCT c.user_id) AS users, MAX(c.tokens_estimated) AS estimated, SUM(CASE WHEN ${COST} IS NULL THEN 1 ELSE 0 END) AS unpriced
         FROM llm_calls c ${PRICES} WHERE c.agent_id = ? AND c.ok = 1 ${where}`,
      [agentId],
    )!;
  const m = (r: Agg) => measure(r.input ?? 0, r.output ?? 0, r.cost ?? null, s);
  const d = agg("AND c.purpose <> 'agent'");
  const all_ = agg("AND c.purpose = 'agent'");
  const byUse = all<Agg & { use: AgentUse; users: number }>(
    `SELECT ${USE_OF_CALL} AS use, COUNT(*) AS calls, SUM(c.input_tokens) AS input, SUM(c.output_tokens) AS output, SUM(${COST}) AS cost,
            COUNT(DISTINCT c.user_id) AS users
       FROM llm_calls c ${PRICES} WHERE c.agent_id = ? AND c.ok = 1 AND c.purpose = 'agent' GROUP BY use`,
    [agentId],
  );
  const empty = { ...measure(0, 0, null, s), calls: 0, users: 0 };
  const uses = Object.fromEntries((['conversation', 'application', 'workflow', 'controle'] as AgentUse[]).map((u) => [u, empty])) as AgentUsage['uses'];
  for (const r of byUse) uses[r.use] = { ...m(r), calls: r.calls, users: r.users };
  const total = { ...m(all_), calls: all_.calls, users: all_.users };
  const daily = all<{ day: string; calls: number; cost: number | null }>(
    `SELECT date(c.at, 'localtime') AS day, COUNT(*) AS calls, SUM(${COST}) AS cost
       FROM llm_calls c ${PRICES} WHERE c.agent_id = ? AND c.ok = 1 AND c.purpose = 'agent' AND c.at >= datetime('now', '-30 days') GROUP BY day ORDER BY day`,
    [agentId],
  ).map((r) => ({ day: r.day, calls: r.calls, costUsd: r.cost }));
  return {
    agentId,
    design: { ...m(d), calls: d.calls },
    uses,
    total,
    perCall: total.calls ? scale(total, 1 / total.calls) : null,
    daily,
    estimated: Boolean(all_.estimated || d.estimated),
    costPartial: (all_.unpriced + d.unpriced) > 0 && (all_.calls + d.calls) > (all_.unpriced + d.unpriced),
  };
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
  /** Ce que l'IA aurait coûté sans les outils et workflows de l'utilisateur (leurs utilisations par tous). */
  avoided: Measure;
}

/** Indicateur léger (en-tête de l'application) : budget de la clé et consommation du jour et du mois. */
/** IA évitée par les créations de l'utilisateur (même chiffre que le bandeau du tableau de bord). */
function ownAvoided(userId: number): Measure {
  const tools = [...toolsUsage(all<{ id: string }>('SELECT id FROM tools WHERE owner_id = ?', [userId]).map((t) => t.id)).values()];
  const flows = [...workflowsUsage(all<{ id: string }>('SELECT id FROM workflows WHERE owner_id = ?', [userId]).map((w) => w.id)).values()];
  return sum([...tools.filter((u) => u.saved).map((u) => u.avoided!), ...flows.map((u) => u.avoided)]);
}

export async function userBudget(userId: number): Promise<UserBudgetView> {
  const key = liteLlmEnabled() ? getUserKey(userId) : null;
  return {
    budget: key ? await keyBudget(key) : null,
    today: consumption(userId, "AND date(c.at, 'localtime') = date('now', 'localtime')"),
    month: consumption(userId, "AND strftime('%Y-%m', c.at, 'localtime') = strftime('%Y-%m', 'now', 'localtime')"),
    avoided: ownAvoided(userId),
  };
}

export async function userDashboard(userId: number) {
  const s = getUsageSettings();
  const head = await userBudget(userId);
  const total = consumption(userId, '');
  // Essais et abandons : appels qui n'ont produit ni un outil publié, ni un workflow (celui-ci a son propre bilan).
  const unpublished = consumption(userId, `AND c.workflow_id IS NULL AND (c.session_id IS NULL OR c.session_id NOT IN (SELECT sid FROM (${TOOL_SESSIONS})))`);
  const workflowDesign = consumption(userId, 'AND c.workflow_id IS NOT NULL');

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

  // Mes workflows : coût de conception, exécutions réelles, économies.
  const flows = all<{ id: string; name: string; archived_at: string | null; created_at: string }>(
    'SELECT id, name, archived_at, created_at FROM workflows WHERE owner_id = ? ORDER BY updated_at DESC',
    [userId],
  );
  const flowUsage = workflowsUsage(flows.map((w) => w.id));
  const flowRows = flows.map((w) => ({ id: w.id, name: w.name, archived: Boolean(w.archived_at), createdAt: w.created_at, usage: flowUsage.get(w.id)! }));
  const flowMeasured = flowRows.map((w) => w.usage).filter((u) => u.saved);
  const flowDaily = all<{ day: string; n: number }>(
    `SELECT date(r.started_at, 'localtime') AS day, COUNT(*) AS n FROM workflow_runs r JOIN workflows w ON w.id = r.workflow_id
      WHERE w.owner_id = ? AND r.mode = 'real' AND r.status = 'success' AND r.started_at >= datetime('now', '-30 days') GROUP BY day ORDER BY day`,
    [userId],
  );
  return {
    ...head,
    total,
    unpublished,
    workflowDesign,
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
    podiums: leaderboards(userId),
    workflows: flowRows,
    workflowTotals: {
      count: flows.length,
      runs: flowRows.reduce((n, w) => n + w.usage.runs, 0),
      daily: flowDaily,
      creation: sum(flowRows.map((w) => w.usage.creation)),
      avoided: sum(flowRows.map((w) => w.usage.avoided)),
      saved: sum(flowMeasured.map((u) => u.saved!)),
      profitable: flowMeasured.filter((u) => (u.saved?.tokens ?? 0) > 0).length,
    },
  };
}

// ------------------------------------------------------------------ Plateforme (administration)

export function platformUsage() {
  const s = getUsageSettings();
  const r = one<Agg>(`SELECT COUNT(*) AS calls, SUM(c.input_tokens) AS input, SUM(c.output_tokens) AS output, SUM(${COST}) AS cost FROM llm_calls c ${PRICES} WHERE c.ok = 1`);
  const ids = all<{ id: string }>('SELECT id FROM tools').map((t) => t.id);
  const usage = [...toolsUsage(ids).values()];
  const measured = usage.filter((u) => u.saved);
  const flows = [...workflowsUsage(all<{ id: string }>('SELECT id FROM workflows').map((w) => w.id)).values()];
  const flowMeasured = flows.filter((u) => u.saved);
  return {
    consumption: { ...measure(r?.input ?? 0, r?.output ?? 0, r?.cost ?? null, s), calls: r?.calls ?? 0 },
    uses: usage.reduce((n, u) => n + u.uses, 0),
    // Outils et workflows ensemble : l'IA évitée par la Forge.
    avoided: sum([...measured.map((u) => u.avoided!), ...flows.map((u) => u.avoided)]),
    saved: sum([...measured.map((u) => u.saved!), ...flowMeasured.map((u) => u.saved!)]),
    workflowRuns: flows.reduce((n, u) => n + u.runs, 0),
  };
}

// ------------------------------------------------------------------ Modèles par usage (administration)

/** Usage d'un appel : celui du routage, « agents » pour les agents, « embeddings » pour la recherche d'outils similaires. */
export type CallUse = ModelUse | 'embeddings';
export const CALL_USE_LABEL: Record<CallUse, string> = { ...USE_LABEL, agents: 'Agents (conversations et workflows)', embeddings: 'Recherche des outils et agents similaires' };

function callUse(purpose: string): CallUse {
  if (purpose.startsWith('embedding:')) return 'embeddings';
  if (purpose === 'agent') return 'agents';
  return PURPOSE_USE[purpose as LlmPurpose] ?? 'light';
}

export interface ModelUsageRow {
  use: CallUse;
  model: string;
  calls: number;
  failures: number;
  /** Durée moyenne et 90e centile des appels réussis (ms). */
  avgMs: number | null;
  p90Ms: number | null;
  inputTokens: number;
  outputTokens: number;
  /** Coût total des appels réussis (null si aucun prix connu). */
  costUsd: number | null;
  /** Le modèle est coché pour cet usage dans « Modèles et usages ». */
  configured: boolean;
}

/**
 * Coûts et performances des appels à l'IA par usage et par modèle, sur les derniers jours (0 : depuis le début) :
 * de quoi juger les modèles cochés dans « Modèles et usages » et leur ordre.
 */
export function modelUsage(days: number) {
  const since = days > 0 ? `AND c.at >= datetime('now', '-${Math.floor(days)} days')` : '';
  const rows = all<{ purpose: string; model: string; ok: number; duration_ms: number | null; input_tokens: number | null; output_tokens: number | null; cost: number | null }>(
    `SELECT c.purpose, c.model, c.ok, c.duration_ms, c.input_tokens, c.output_tokens, ${COST} AS cost FROM llm_calls c ${PRICES} WHERE 1 = 1 ${since}`,
  );
  const routing = getRouting();
  const groups = new Map<string, { use: CallUse; model: string; calls: number; failures: number; durations: number[]; input: number; output: number; cost: number | null }>();
  for (const r of rows) {
    const use = callUse(r.purpose);
    const key = `${use}\u0000${r.model}`;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { use, model: r.model, calls: 0, failures: 0, durations: [], input: 0, output: 0, cost: null }));
    g.calls++;
    if (!r.ok) {
      g.failures++;
      continue;
    }
    if (r.duration_ms !== null) g.durations.push(r.duration_ms);
    g.input += r.input_tokens ?? 0;
    g.output += r.output_tokens ?? 0;
    g.cost = addCost(g.cost, r.cost);
  }
  const order: CallUse[] = ['light', 'analysis', 'build', 'review', 'agents', 'agents_code', 'embeddings'];
  const result: ModelUsageRow[] = [...groups.values()].map((g) => {
    const d = g.durations.sort((a, b) => a - b);
    return {
      use: g.use,
      model: g.model,
      calls: g.calls,
      failures: g.failures,
      avgMs: d.length ? Math.round(d.reduce((n, x) => n + x, 0) / d.length) : null,
      p90Ms: d.length ? d[Math.min(d.length - 1, Math.ceil(d.length * 0.9) - 1)] : null,
      inputTokens: g.input,
      outputTokens: g.output,
      costUsd: g.cost,
      configured: g.use !== 'embeddings' && routing.models.some((m) => m.model === g.model && (m.uses as string[]).includes(g.use === 'agents_code' ? 'agents' : g.use)),
    };
  });
  result.sort((a, b) => order.indexOf(a.use) - order.indexOf(b.use) || b.calls - a.calls || a.model.localeCompare(b.model));
  return { days, rows: result, labels: CALL_USE_LABEL };
}

// ------------------------------------------------------------------ Podiums (tableau de bord)

/** Période de comparaison pour la progression : 30 derniers jours contre les 30 précédents. */
type Period = 'recent' | 'previous' | 'older';
const periodOf = (at: string): Period => {
  const age = Date.now() - Date.parse(at.replace(' ', 'T') + 'Z');
  const day = 86_400_000;
  return age <= 30 * day ? 'recent' : age <= 60 * day ? 'previous' : 'older';
};

export interface PodiumEntry {
  userId: number;
  name: string;
  rank: number;
  /** Valeur de classement (grammes de CO2e évités, ou nombre d'exécutions). */
  score: number;
  /** IA évitée (podium des usagers) ; nombre de personnes servies (podium des concepteurs). */
  avoided?: Measure;
  executions?: number;
  people?: number;
}

export interface Podium {
  /** Les trois premiers. */
  top: PodiumEntry[];
  /** Nombre de participants classés. */
  count: number;
  /** L'utilisateur en cours : son rang (null s'il n'est pas classé), sa valeur, et celle des 30 jours, comparée aux 30 précédents. */
  me: { rank: number | null; score: number; recent: number; previous: number; entry: PodiumEntry | null };
}

function podium(scores: Map<number, { score: number; recent: number; previous: number } & Partial<PodiumEntry>>, names: Map<number, string>, userId: number): Podium {
  const ranked = [...scores.entries()]
    .filter(([id, v]) => v.score > 0 && names.has(id))
    .sort((a, b) => b[1].score - a[1].score || (names.get(a[0]) ?? '').localeCompare(names.get(b[0]) ?? ''))
    .map(([id, v], i): PodiumEntry & { recent: number; previous: number } => ({
      ...v,
      userId: id,
      name: names.get(id) ?? '?',
      rank: i + 1,
      score: v.score,
      recent: v.recent,
      previous: v.previous,
    }));
  const strip = ({ recent: _r, previous: _p, ...e }: PodiumEntry & { recent: number; previous: number }): PodiumEntry => e;
  const mine = ranked.find((e) => e.userId === userId);
  const own = scores.get(userId);
  return {
    top: ranked.slice(0, 3).map(strip),
    count: ranked.length,
    me: { rank: mine?.rank ?? null, score: own?.score ?? 0, recent: own?.recent ?? 0, previous: own?.previous ?? 0, entry: mine ? strip(mine) : null },
  };
}

/**
 * Deux podiums :
 * - les usagers qui évitent le plus d'IA par leurs utilisations (outils ouverts, de n'importe qui, et exécutions réelles
 *   réussies de leurs workflows), classés en grammes de CO2e évités (toujours connus, contrairement aux dollars) ;
 * - les concepteurs dont les créations servent : classés par nombre total d'exécutions (ouvertures de leurs outils, par
 *   tous, et exécutions réelles réussies de leurs workflows), parmi ceux dont au moins un outil sert à quelqu'un d'autre.
 */
export function leaderboards(userId: number) {
  const s = getUsageSettings();
  const names = new Map(all<{ id: number; display_name: string }>('SELECT id, display_name FROM users WHERE active = 1').map((u) => [u.id, u.display_name]));
  const owners = new Map(all<{ id: string; owner_id: number }>('SELECT id, owner_id FROM tools').map((t) => [t.id, t.owner_id]));
  const usage = toolsUsage([...owners.keys()]);

  // Ouvertures d'outils : au plus une par personne, outil et heure (même règle que le bilan des outils).
  const opens = all<{ user_id: number; tool_id: string; at: string }>(
    `SELECT user_id, target_id AS tool_id, MIN(at) AS at FROM audit_log
      WHERE action = 'tool.open' AND user_id IS NOT NULL GROUP BY user_id, target_id, strftime('%Y-%m-%d %H', at)`,
  );
  // Exécutions réelles réussies des workflows, avec leur équivalent IA.
  const runs = all<{ user_id: number; owner_id: number; workflow_id: string; plan_chars: number; data_in: number; data_out: number; at: string }>(
    `SELECT r.user_id, w.owner_id, r.workflow_id, length(v.plan) AS plan_chars, r.data_in_chars AS data_in, r.data_out_chars AS data_out, r.started_at AS at
       FROM workflow_runs r JOIN workflows w ON w.id = r.workflow_id JOIN workflow_versions v ON v.workflow_id = r.workflow_id AND v.version = r.version
      WHERE r.mode = 'real' AND r.status = 'success' AND r.user_id IS NOT NULL`,
  );
  const prices = runs.length ? workflowPrices([...new Set(runs.map((r) => r.workflow_id))]) : new Map();
  const runMeasure = (r: (typeof runs)[number]) => {
    const t = runTokens(r.plan_chars, r.data_in, r.data_out);
    const p = prices.get(r.workflow_id);
    return scale(measure(t.input, t.output, p ? t.input * p.input + t.output * p.output : null, s), s.perRunFactor);
  };

  // Usagers : IA évitée par leurs propres utilisations.
  const savers = new Map<number, { score: number; recent: number; previous: number; parts: Measure[] }>();
  const addSaving = (uid: number, m: Measure, at: string) => {
    const e = savers.get(uid) ?? { score: 0, recent: 0, previous: 0, parts: [] };
    e.score += m.co2g;
    e.parts.push(m);
    const p = periodOf(at);
    if (p === 'recent') e.recent += m.co2g;
    if (p === 'previous') e.previous += m.co2g;
    savers.set(uid, e);
  };
  for (const o of opens) {
    const perUse = usage.get(o.tool_id)?.perUse;
    if (perUse) addSaving(o.user_id, perUse, o.at);
  }
  for (const r of runs) addSaving(r.user_id, runMeasure(r), r.at);

  // Concepteurs : exécutions de leurs créations, par tous ; classés s'ils servent à au moins une autre personne.
  const makers = new Map<number, { score: number; recent: number; previous: number; people: Set<number>; others: boolean }>();
  const addExecution = (owner: number, uid: number, at: string) => {
    const e = makers.get(owner) ?? { score: 0, recent: 0, previous: 0, people: new Set<number>(), others: false };
    e.score++;
    e.people.add(uid);
    if (uid !== owner) e.others = true;
    const p = periodOf(at);
    if (p === 'recent') e.recent++;
    if (p === 'previous') e.previous++;
    makers.set(owner, e);
  };
  for (const o of opens) {
    const owner = owners.get(o.tool_id);
    if (owner !== undefined) addExecution(owner, o.user_id, o.at);
  }
  for (const r of runs) addExecution(r.owner_id, r.user_id, r.at);

  const saverScores = new Map(
    [...savers.entries()].map(([id, e]) => [id, { score: Math.round(e.score * 1000) / 1000, recent: e.recent, previous: e.previous, avoided: sum(e.parts) }]),
  );
  const makerScores = new Map(
    [...makers.entries()].map(([id, e]) => [id, { score: e.others ? e.score : 0, recent: e.recent, previous: e.previous, executions: e.score, people: e.people.size }]),
  );
  const me = makers.get(userId);
  return {
    savers: podium(saverScores, names, userId),
    makers: { ...podium(makerScores, names, userId), meExecutions: me?.score ?? 0, meServesOthers: me?.others ?? false },
  };
}
