/**
 * Journal d'avancement d'un traitement par l'IA, commun à la fabrication des outils et à l'assistant des workflows :
 * des étapes (en cours, faites, en échec…), regroupées par essai, avec une durée estimée d'après les appels passés.
 * Le journal est une simple liste, rangée par l'appelant (session de fabrication, conversation d'un workflow).
 */
import { one } from '../core/db.ts';

export interface ProgressStep {
  label: string;
  state: 'running' | 'done' | 'failed' | 'warning' | 'skipped';
  startedAt: number;
  endedAt?: number;
  /** Durée habituelle de l'étape (moyenne des derniers appels au même modèle). */
  estimateMs?: number;
  /** Regroupement (« Essai 2 sur 3 ») et commentaires affichés sous l'étape. */
  group?: string;
  details?: string[];
}

export interface StepOptions {
  estimateMs?: number;
  group?: string;
  details?: string[];
}

/** Ouvre une étape dans le journal (et clôt celle en cours). */
export function openStep(log: ProgressStep[], label: string, opts: StepOptions = {}, now = Date.now()): ProgressStep[] {
  for (const st of log) if (st.state === 'running') Object.assign(st, { state: 'done', endedAt: now });
  log.push({ label, state: 'running', startedAt: now, ...opts });
  return log;
}

/** Clôt l'étape en cours, avec d'éventuels commentaires. */
export function closeStep(log: ProgressStep[], state: ProgressStep['state'] = 'done', details?: string[], now = Date.now()): ProgressStep[] {
  const st = [...log].reverse().find((x) => x.state === 'running');
  if (!st) return log;
  st.state = state;
  st.endedAt = now;
  if (details?.length) st.details = [...(st.details ?? []), ...details];
  return log;
}

/** Clôt toute étape restée en cours (traitement arrêté ou interrompu). */
export function closeAll(log: ProgressStep[], state: ProgressStep['state'] = 'skipped', now = Date.now()): ProgressStep[] {
  for (const st of log) if (st.state === 'running') Object.assign(st, { state, endedAt: now });
  return log;
}

/** Durée moyenne des 10 derniers appels réussis pour cet usage et ce modèle. */
export function estimate(purpose: string, model: string | undefined): number | undefined {
  if (!model) return undefined;
  const r = one<{ avg: number | null; n: number }>(
    `SELECT AVG(duration_ms) AS avg, COUNT(*) AS n FROM (
       SELECT duration_ms FROM llm_calls WHERE purpose = ? AND model = ? AND ok = 1 ORDER BY id DESC LIMIT 10)`,
    [purpose, model],
  );
  return r?.avg && r.n >= 1 ? Math.round(r.avg) : undefined;
}

export function plural(n: number, word: string) {
  return `${n} ${word}${n > 1 ? 's' : ''}`;
}
