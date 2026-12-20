/**
 * Petit orchestrateur de la Forge : lance les workflows planifiés ou déclenchés par l'arrivée de fichiers, pour les
 * éprouver avant de confier leur planification à Rundeck.
 *
 * - Une planification par workflow : à heure fixe (expression cron à 5 champs, celle que Rundeck reprend), ou à
 *   l'arrivée de fichiers dans un emplacement lisible (regardé toutes les N minutes).
 * - Exécution réelle de la version en vigueur, avec les droits du propriétaire ; activée seulement si le workflow est
 *   vérifié sans erreur et qu'une simulation de cette version a réussi.
 * - Garde-fous : jamais deux exécutions du même workflow en même temps (la suivante est sautée et notée), pause
 *   automatique après 3 échecs de suite, plafond de lancements planifiés simultanés, interrupteur général.
 * - Rundeck : un jeton par workflow (révocable, montré une fois) pour POST /api/workflows/:id/trigger, et l'export d'un
 *   job Rundeck (YAML) qui appelle cette route puis suit l'exécution.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { audit } from '../core/audit.ts';
import type { User } from '../core/auth.ts';
import { all, getDb, json, one, run } from '../core/db.ts';
import { UserError } from '../pipeline/orchestrator.ts';
import { ServerFileHost } from './files.ts';
import type { Plan } from './plan.ts';
import { getRun, isRunning, startRun, type RunOrigin } from './runs.ts';
import { workflowSettings } from './settings.ts';
import type { WorkflowRow } from './store.ts';
import { workflowPlan } from './store.ts';
import { verifyPlan } from './verify.ts';

// ------------------------------------------------------------------ Expressions cron (5 champs)

/**
 * Expression cron classique « minute heure jour-du-mois mois jour-de-la-semaine » : nombres, *, listes (1,3),
 * intervalles (1-5) et pas (*\/15, 8-18/2). Jour de la semaine : 0 ou 7 = dimanche. Heure du serveur.
 */
export interface Cron {
  minute: Set<number>;
  hour: Set<number>;
  day: Set<number>;
  month: Set<number>;
  weekday: Set<number>;
  /** Jour du mois et jour de la semaine tous deux restreints : l'un OU l'autre suffit (règle cron). */
  dayOr: boolean;
}

const FIELDS: [string, number, number][] = [
  ['minute', 0, 59],
  ['heure', 0, 23],
  ['jour du mois', 1, 31],
  ['mois', 1, 12],
  ['jour de la semaine', 0, 7],
];

function field(text: string, [label, min, max]: [string, number, number]): Set<number> {
  const out = new Set<number>();
  for (const part of text.split(',')) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new UserError(`Planification : « ${part} » n'est pas valide pour le champ ${label}.`, 400);
    const step = m[4] ? Number(m[4]) : 1;
    const from = m[1] === '*' ? min : Number(m[2]);
    const to = m[1] === '*' ? max : m[3] !== undefined ? Number(m[3]) : m[4] ? max : from;
    if (from < min || to > max || from > to || step < 1) throw new UserError(`Planification : ${label} entre ${min} et ${max}.`, 400);
    for (let v = from; v <= to; v += step) out.add(label === 'jour de la semaine' && v === 7 ? 0 : v);
  }
  return out;
}

export function parseCron(expr: string): Cron {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new UserError('Planification : 5 champs attendus (minute heure jour mois jour-de-la-semaine).', 400);
  const [minute, hour, day, month, weekday] = parts.map((p, i) => field(p, FIELDS[i]));
  return { minute, hour, day, month, weekday, dayOr: parts[2] !== '*' && parts[4] !== '*' };
}

/** Prochaine échéance strictement après « after » (à la minute), dans l'année qui vient ; null sinon. */
export function nextRun(expr: string, after: Date): Date | null {
  const c = parseCron(expr);
  const t = new Date(after.getTime());
  t.setSeconds(0, 0);
  t.setMinutes(t.getMinutes() + 1);
  const limit = after.getTime() + 366 * 24 * 3_600_000;
  while (t.getTime() <= limit) {
    if (!c.month.has(t.getMonth() + 1)) {
      t.setMonth(t.getMonth() + 1, 1);
      t.setHours(0, 0);
      continue;
    }
    const dayOk = c.dayOr ? c.day.has(t.getDate()) || c.weekday.has(t.getDay()) : c.day.has(t.getDate()) && c.weekday.has(t.getDay());
    if (!dayOk) {
      t.setDate(t.getDate() + 1);
      t.setHours(0, 0);
      continue;
    }
    if (!c.hour.has(t.getHours())) {
      t.setHours(t.getHours() + 1, 0);
      continue;
    }
    if (!c.minute.has(t.getMinutes())) {
      t.setMinutes(t.getMinutes() + 1);
      continue;
    }
    return t;
  }
  return null;
}

const DAY_NAMES = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];
const hm = (h: number, m: number) => `${h} h ${String(m).padStart(2, '0')}`;

/** L'expression en mots, pour les formes courantes ; sinon l'expression elle-même. */
export function cronText(expr: string): string {
  const p = expr.trim().split(/\s+/);
  const n = (s: string) => /^\d+$/.test(s);
  if (p.length !== 5) return expr;
  const [mi, h, d, mo, wd] = p;
  if (mo !== '*') return `cron « ${expr} »`;
  if (n(mi) && n(h) && d === '*' && wd === '*') return `chaque jour à ${hm(+h, +mi)}`;
  if (n(mi) && n(h) && d === '*' && wd === '1-5') return `du lundi au vendredi à ${hm(+h, +mi)}`;
  if (n(mi) && n(h) && d === '*' && /^\d(,\d)*$/.test(wd)) return `chaque ${wd.split(',').map((x) => DAY_NAMES[+x % 7]).join(', ')} à ${hm(+h, +mi)}`;
  if (n(mi) && n(h) && n(d) && wd === '*') return `le ${d} de chaque mois à ${hm(+h, +mi)}`;
  if (n(mi) && h === '*' && d === '*' && wd === '*') return `toutes les heures, à la minute ${mi}`;
  const range = /^(\d+)-(\d+)$/.exec(h);
  if (n(mi) && range && d === '*' && (wd === '*' || wd === '1-5'))
    return `toutes les heures de ${range[1]} h à ${range[2]} h${wd === '1-5' ? ', du lundi au vendredi' : ''}, à la minute ${mi}`;
  const every = /^\*\/(\d+)$/.exec(mi);
  if (every && h === '*' && d === '*' && wd === '*') return `toutes les ${every[1]} minutes`;
  return `cron « ${expr} »`;
}

// ------------------------------------------------------------------ Planifications

export const ScheduleInputSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('cron'),
      cron: z.string().trim().min(9).max(100),
      inputs: z.record(z.union([z.string().max(2000), z.number(), z.boolean()])).default({}),
    })
    .strict(),
  z
    .object({
      type: z.literal('files'),
      /** Emplacement du plan, lisible, regardé toutes les « everyMinutes » minutes. */
      location: z.string().min(1).max(40),
      pattern: z.string().trim().max(200).default('*'),
      everyMinutes: z.number().int().min(1).max(1440).default(5),
      inputs: z.record(z.union([z.string().max(2000), z.number(), z.boolean()])).default({}),
    })
    .strict(),
]);
export type ScheduleInput = z.infer<typeof ScheduleInputSchema>;

export interface ScheduleRow {
  workflow_id: string;
  definition: string;
  status: 'active' | 'paused';
  pause_reason: string | null;
  next_at: string | null;
  last_at: string | null;
  last_status: string | null;
  last_run_id: number | null;
  failures: number;
  skipped: number;
  seen: string | null;
  token_hash: string | null;
  token_at: string | null;
  updated_at: string;
}

let migrated: unknown = null;
export function migrateSchedules(): void {
  const d = getDb();
  if (migrated === d) return;
  d.exec(`
CREATE TABLE IF NOT EXISTS workflow_schedules (
  workflow_id TEXT PRIMARY KEY REFERENCES workflows(id) ON DELETE CASCADE,
  definition TEXT NOT NULL,                 -- JSON : ScheduleInput
  status TEXT NOT NULL DEFAULT 'active',    -- active | paused
  pause_reason TEXT,
  next_at TEXT,                             -- prochaine échéance (ISO) ; arrivée de fichiers : prochain regard
  last_at TEXT,
  last_status TEXT,                         -- success | failure | skipped | error…
  last_run_id INTEGER,
  failures INTEGER NOT NULL DEFAULT 0,      -- échecs de suite
  skipped INTEGER NOT NULL DEFAULT 0,       -- lancements sautés (exécution précédente encore en cours)
  seen TEXT,                                -- JSON : empreintes des fichiers déjà traités (arrivée de fichiers)
  token_hash TEXT,                          -- jeton d'appel externe (Rundeck), haché
  token_at TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);`);
  migrated = d;
}

const MAX_FAILURES = 3;
const OWNER_PAUSE = 'Mise en pause par le propriétaire';
/** Mémoire des fichiers d'une planification qui n'a pas encore regardé son emplacement. */
const INITIAL = '__initial__';
const MAX_SEEN = 5000;

function row(workflowId: string): ScheduleRow | undefined {
  migrateSchedules();
  return one<ScheduleRow>('SELECT * FROM workflow_schedules WHERE workflow_id = ?', [workflowId]);
}

/** Ce qu'il faut pour planifier : workflow vérifié sans erreur, simulation réussie de la version en vigueur. */
export function scheduleReadiness(w: WorkflowRow): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (w.archived_at) reasons.push('le workflow est archivé');
  const plan = workflowPlan(w.id, w.current_version);
  if (!plan || !verifyPlan(plan).ok) reasons.push('le workflow doit être vérifié sans erreur');
  const sim = one<{ n: number }>("SELECT COUNT(*) AS n FROM workflow_runs WHERE workflow_id = ? AND version = ? AND mode = 'simulation' AND status = 'success'", [
    w.id,
    w.current_version,
  ]);
  if (!sim?.n) reasons.push(`une simulation de la version ${w.current_version} doit avoir réussi`);
  return { ok: reasons.length === 0, reasons };
}

function checkDefinition(def: ScheduleInput, plan: Plan): void {
  if (def.type === 'cron') {
    parseCron(def.cron);
    // Pas plus d'un lancement toutes les 5 minutes : la Forge n'est pas un ordonnanceur de production.
    const a = nextRun(def.cron, new Date());
    const b = a && nextRun(def.cron, a);
    if (a && b && b.getTime() - a.getTime() < 5 * 60_000) throw new UserError('Planification : un lancement toutes les 5 minutes au plus.', 400);
  } else {
    const loc = plan.locations.find((l) => l.id === def.location);
    if (!loc) throw new UserError(`Emplacement « ${def.location} » absent du workflow.`, 400);
    if (loc.access === 'write') throw new UserError(`L'emplacement « ${loc.label} » n'est pas lisible : choisissez un emplacement en lecture.`, 400);
    if (!plan.trigger.inputs.some((i) => i.name === 'fichiers'))
      throw new UserError('Déclenchement par fichiers : ajoutez au workflow une entrée « fichiers » (texte) ; elle recevra la liste des nouveaux fichiers.', 400);
  }
  const declared = new Set(plan.trigger.inputs.map((i) => i.name));
  const unknown = Object.keys(def.inputs).filter((k) => !declared.has(k));
  if (unknown.length) throw new UserError(`Entrée(s) inconnue(s) : ${unknown.join(', ')}`, 400);
}

function firstNext(def: ScheduleInput, from = new Date()): string | null {
  if (def.type === 'cron') return nextRun(def.cron, from)?.toISOString() ?? null;
  return new Date(from.getTime() + def.everyMinutes * 60_000).toISOString();
}

export function saveSchedule(w: WorkflowRow, user: User, raw: unknown): ScheduleView {
  migrateSchedules();
  const def = ScheduleInputSchema.parse(raw);
  const plan = workflowPlan(w.id, w.current_version);
  if (!plan) throw new UserError('Version introuvable.', 404);
  checkDefinition(def, plan);
  const ready = scheduleReadiness(w);
  if (!ready.ok) throw new UserError(`Planification impossible : ${ready.reasons.join(' ; ')}.`, 409);
  const before = row(w.id);
  // Arrivée de fichiers : les fichiers déjà présents à l'activation ne déclenchent rien (seuls les nouveaux comptent) ;
  // un premier regard, tout de suite, les mémorise. Même emplacement et même motif : la mémoire est gardée.
  const prev = before ? json.parse<ScheduleInput | null>(before.definition, null) : null;
  const sameWatch = prev?.type === 'files' && def.type === 'files' && prev.location === def.location && prev.pattern === def.pattern;
  const seen = def.type === 'files' ? (sameWatch ? before!.seen : INITIAL) : null;
  const next = def.type === 'files' ? new Date().toISOString() : firstNext(def);
  // Le jeton d'appel externe (Rundeck), s'il existe, est gardé.
  run(
    `INSERT INTO workflow_schedules (workflow_id, definition, status, pause_reason, next_at, failures, seen, updated_at)
     VALUES (?, ?, 'active', NULL, ?, 0, ?, datetime('now'))
     ON CONFLICT(workflow_id) DO UPDATE SET definition = excluded.definition, status = 'active', pause_reason = NULL, next_at = excluded.next_at,
       failures = 0, seen = excluded.seen, updated_at = datetime('now')`,
    [w.id, JSON.stringify(def), next, seen],
  );
  audit(user.id, 'workflow.schedule.save', 'workflow', w.id, def);
  return scheduleView(w.id)!;
}

export function setScheduleStatus(w: WorkflowRow, user: User, status: 'active' | 'paused'): ScheduleView {
  const r = row(w.id);
  if (!r || isExternalRow(r)) throw new UserError("Ce workflow n'est pas planifié dans la Forge.", 404);
  if (status === 'active') {
    const ready = scheduleReadiness(w);
    if (!ready.ok) throw new UserError(`Reprise impossible : ${ready.reasons.join(' ; ')}.`, 409);
    const def = json.parse<ScheduleInput>(r.definition, null as never);
    run("UPDATE workflow_schedules SET status = 'active', pause_reason = NULL, failures = 0, next_at = ?, updated_at = datetime('now') WHERE workflow_id = ?", [
      firstNext(def),
      w.id,
    ]);
  } else run("UPDATE workflow_schedules SET status = 'paused', pause_reason = ?, updated_at = datetime('now') WHERE workflow_id = ?", [OWNER_PAUSE, w.id]);
  audit(user.id, `workflow.schedule.${status === 'active' ? 'resume' : 'pause'}`, 'workflow', w.id);
  return scheduleView(w.id)!;
}

export function deleteSchedule(w: WorkflowRow, user: User): void {
  const r = row(w.id);
  if (!r) return;
  // Le jeton Rundeck survit à la planification interne.
  if (r.token_hash)
    run(
      `UPDATE workflow_schedules SET definition = '{"type":"external"}', status = 'paused', pause_reason = NULL, next_at = NULL, seen = NULL,
         failures = 0, updated_at = datetime('now') WHERE workflow_id = ?`,
      [w.id],
    );
  else run('DELETE FROM workflow_schedules WHERE workflow_id = ?', [w.id]);
  audit(user.id, 'workflow.schedule.delete', 'workflow', w.id);
}

export interface ScheduleView {
  definition: ScheduleInput;
  text: string;
  status: 'active' | 'paused';
  pauseReason: string | null;
  nextAt: string | null;
  lastAt: string | null;
  lastStatus: string | null;
  lastRunId: number | null;
  failures: number;
  skipped: number;
  token: { createdAt: string } | null;
}

function describe(def: ScheduleInput, plan: Plan | null): string {
  if ((def as { type: string }).type === 'external') return 'lancé de l’extérieur (Rundeck), avec son jeton';
  if (def.type === 'cron') return cronText(def.cron);
  const loc = plan?.locations.find((l) => l.id === def.location);
  return `à l'arrivée de fichiers ${def.pattern !== '*' ? `« ${def.pattern} » ` : ''}dans « ${loc?.label ?? def.location} » (regardé toutes les ${def.everyMinutes} min)`;
}

export function scheduleView(workflowId: string): ScheduleView | null {
  const r = row(workflowId);
  if (!r) return null;
  const def = json.parse<ScheduleInput>(r.definition, null as never);
  const w = one<{ current_version: number }>('SELECT current_version FROM workflows WHERE id = ?', [workflowId]);
  return {
    definition: def,
    text: describe(def, w ? workflowPlan(workflowId, w.current_version) : null),
    status: r.status,
    pauseReason: r.pause_reason,
    nextAt: r.status === 'active' ? r.next_at : null,
    lastAt: r.last_at,
    lastStatus: r.last_status,
    lastRunId: r.last_run_id,
    failures: r.failures,
    skipped: r.skipped,
    token: r.token_hash ? { createdAt: r.token_at ?? '' } : null,
  };
}

/** Toutes les planifications (administration). */
export function listSchedules() {
  migrateSchedules();
  return all<ScheduleRow & { name: string; owner: string; owner_id: number }>(
    `SELECT s.*, w.name, w.owner_id, u.display_name AS owner FROM workflow_schedules s JOIN workflows w ON w.id = s.workflow_id
       JOIN users u ON u.id = w.owner_id ORDER BY s.status, s.next_at`,
  ).map((r) => ({ workflowId: r.workflow_id, name: r.name, owner: r.owner, ...scheduleView(r.workflow_id)! }));
}

/**
 * Avis au propriétaire : lancements automatiques en échec ou planifications mises en pause par la Forge, des 7
 * derniers jours (l'interface n'affiche que ceux qu'elle n'a pas encore montrés).
 */
export function scheduleAlerts(userId: number) {
  migrateSchedules();
  return all<{ workflow_id: string; name: string; status: string; pause_reason: string | null; last_at: string; last_status: string; last_run_id: number | null }>(
    `SELECT s.workflow_id, w.name, s.status, s.pause_reason, s.last_at, s.last_status, s.last_run_id FROM workflow_schedules s
       JOIN workflows w ON w.id = s.workflow_id
     WHERE w.owner_id = ? AND w.archived_at IS NULL AND s.last_at > datetime('now', '-7 days')
       AND (s.last_status IN ('failure', 'error', 'cancelled') OR (s.status = 'paused' AND s.pause_reason IS NOT NULL AND s.pause_reason <> ?))
     ORDER BY s.last_at DESC LIMIT 20`,
    [userId, OWNER_PAUSE],
  ).map((r) => ({
    workflowId: r.workflow_id,
    name: r.name,
    at: r.last_at,
    paused: r.status === 'paused' ? r.pause_reason : null,
    lastStatus: r.last_status,
    runId: r.last_run_id,
  }));
}

// ------------------------------------------------------------------ Lancement

/** Interrupteur de l'administration : planifications et déclenchements externes coupés. */
function schedulingOn(): boolean {
  const s = workflowSettings();
  return s.enabled && s.scheduling.enabled;
}

function ownerOf(w: WorkflowRow): User | null {
  return one<User>('SELECT id, username, display_name, role, active FROM users WHERE id = ? AND active = 1', [w.owner_id]) ?? null;
}

/** Exécution en cours de ce workflow (toute origine) : la suivante attend la fin de celle-ci. */
function runningRun(workflowId: string): number | null {
  const r = one<{ id: number }>("SELECT id FROM workflow_runs WHERE workflow_id = ? AND status = 'running' ORDER BY id DESC LIMIT 1", [workflowId]);
  return r && isRunning(r.id) ? r.id : null;
}

/** Nombre d'exécutions planifiées ou déclenchées en cours (plafond de l'administration). */
function scheduledRunning(): number {
  return all<{ id: number }>("SELECT id FROM workflow_runs WHERE status = 'running' AND origin <> 'manual'").filter((r) => isRunning(r.id)).length;
}

/**
 * Lance la version en vigueur, en réel, avec les droits du propriétaire. Refusé (sans lancer) si une exécution du
 * même workflow est en cours ou si le plafond des lancements automatiques est atteint.
 */
export function launch(w: WorkflowRow, origin: RunOrigin, inputs: Record<string, unknown>): { runId: number } | { skipped: string } {
  if (!schedulingOn()) throw new UserError("Les planifications et déclenchements sont coupés par l'administration.", 503);
  const owner = ownerOf(w);
  if (!owner) throw new UserError('Le propriétaire de ce workflow est désactivé.', 409);
  const busy = runningRun(w.id);
  if (busy) return { skipped: `exécution n° ${busy} encore en cours` };
  if (scheduledRunning() >= workflowSettings().scheduling.maxConcurrent) return { skipped: 'trop de lancements automatiques en cours' };
  const plan = workflowPlan(w.id, w.current_version);
  if (!plan) throw new UserError('Version introuvable.', 404);
  return { runId: startRun(w, w.current_version, plan, owner, { mode: 'real', inputs, origin }) };
}

/**
 * Lancement hors tour de l'orchestrateur (« Lancer maintenant », appel Rundeck) : noté sur la planification, pour
 * en suivre l'issue comme celle d'un lancement planifié.
 */
export function launchNoted(w: WorkflowRow, origin: RunOrigin, inputs: Record<string, unknown>): { runId: number } | { skipped: string } {
  const res = launch(w, origin, inputs);
  if (row(w.id)) {
    if ('skipped' in res) note(w.id, { last_status: 'skipped', skipped: true });
    else note(w.id, { last_status: 'running', last_run_id: res.runId });
  }
  return res;
}

function note(workflowId: string, fields: Partial<Pick<ScheduleRow, 'last_status' | 'last_run_id' | 'next_at'>> & { skipped?: boolean; failed?: boolean; ok?: boolean; pause?: string }) {
  const sets = ["last_at = datetime('now')", "updated_at = datetime('now')"];
  const args: unknown[] = [];
  if (fields.last_status !== undefined) sets.push('last_status = ?'), args.push(fields.last_status);
  if (fields.last_run_id !== undefined) sets.push('last_run_id = ?'), args.push(fields.last_run_id);
  if (fields.next_at !== undefined) sets.push('next_at = ?'), args.push(fields.next_at);
  if (fields.skipped) sets.push('skipped = skipped + 1');
  if (fields.failed) sets.push('failures = failures + 1');
  if (fields.ok) sets.push('failures = 0');
  if (fields.pause) sets.push("status = 'paused'", 'pause_reason = ?'), args.push(fields.pause);
  run(`UPDATE workflow_schedules SET ${sets.join(', ')} WHERE workflow_id = ?`, [...(args as never[]), workflowId]);
}

/** Issue des exécutions lancées par l'orchestrateur : compte les échecs de suite, met en pause au 3ᵉ. */
function settleFinished(): void {
  for (const s of all<ScheduleRow>("SELECT * FROM workflow_schedules WHERE last_run_id IS NOT NULL AND last_status = 'running'")) {
    const r = getRun(s.last_run_id!);
    if (!r || r.status === 'running') continue;
    const ok = r.status === 'success';
    const failures = ok ? 0 : s.failures + 1;
    const pause = !ok && failures >= MAX_FAILURES && !isExternalRow(s) ? `${MAX_FAILURES} échecs de suite (dernier : ${r.message ?? r.status})` : undefined;
    note(s.workflow_id, { last_status: r.status, ...(ok ? { ok: true } : { failed: true }), ...(pause ? { pause } : {}) });
    if (pause) {
      const w = one<WorkflowRow>('SELECT * FROM workflows WHERE id = ?', [s.workflow_id]);
      if (w) audit(w.owner_id, 'workflow.schedule.paused', 'workflow', w.id, { reason: pause, runId: r.id });
    }
  }
}

/** Nouveaux fichiers d'un emplacement (pas encore vus) ; les fichiers vus sont mémorisés par nom, taille et date. */
async function newFiles(w: WorkflowRow, owner: User, def: Extract<ScheduleInput, { type: 'files' }>, s: ScheduleRow) {
  const plan = workflowPlan(w.id, w.current_version)!;
  const host = ServerFileHost.forRun(w.id, plan, owner, 'simulation');
  const files = await host.list(def.location, { folder: '', pattern: def.pattern === '*' ? null : def.pattern, recursive: false });
  const key = (f: { path: string; size: number; modified: string }) => createHash('sha256').update(`${f.path}|${f.size}|${f.modified}`).digest('hex').slice(0, 24);
  const initial = s.seen === INITIAL;
  const seen = new Set<string>(initial ? [] : json.parse<string[]>(s.seen, []));
  const fresh = initial ? [] : files.filter((f) => !seen.has(key(f)));
  // Mémoire : les fichiers présents (les disparus sont oubliés), bornée.
  const keep = files.map(key).slice(-MAX_SEEN);
  return { fresh, keep };
}

let ticking = false;

/** Un tour de l'orchestrateur : échéances atteintes, emplacements à regarder, issues des exécutions lancées. */
export async function tick(now = new Date()): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    migrateSchedules();
    settleFinished();
    if (!schedulingOn()) return;
    const due = all<ScheduleRow>(
      "SELECT * FROM workflow_schedules WHERE status = 'active' AND next_at IS NOT NULL AND next_at <= ? AND json_extract(definition, '$.type') <> 'external'",
      [now.toISOString()],
    );
    for (const s of due) {
      const def = json.parse<ScheduleInput | null>(s.definition, null);
      const w = one<WorkflowRow>('SELECT * FROM workflows WHERE id = ?', [s.workflow_id]);
      if (!def || !w) continue;
      const next = firstNext(def, now);
      try {
        const owner = ownerOf(w);
        if (!owner) {
          note(w.id, { last_status: 'error', next_at: next, pause: 'Propriétaire désactivé' });
          continue;
        }
        // Version modifiée depuis l'activation (pas encore simulée), workflow archivé… : en pause, à revoir.
        const ready = scheduleReadiness(w);
        if (!ready.ok) {
          note(w.id, { last_status: 'error', next_at: next, pause: `à revoir : ${ready.reasons.join(' ; ')}` });
          audit(w.owner_id, 'workflow.schedule.paused', 'workflow', w.id, { reason: ready.reasons });
          continue;
        }
        let inputs: Record<string, unknown> = { ...def.inputs };
        let origin: RunOrigin = 'schedule';
        let keep: string[] | null = null;
        if (def.type === 'files') {
          const r = await newFiles(w, owner, def, s);
          keep = r.keep;
          if (!r.fresh.length) {
            run("UPDATE workflow_schedules SET next_at = ?, seen = ?, updated_at = datetime('now') WHERE workflow_id = ?", [next, JSON.stringify(keep), w.id]);
            continue;
          }
          inputs = { ...inputs, fichiers: r.fresh.map((f) => f.path).join('\n') };
          origin = 'files';
        }
        const res = launch(w, origin, inputs);
        if ('skipped' in res) {
          // Fichiers : pas mémorisés, ils seront repris au prochain regard.
          note(w.id, { last_status: 'skipped', next_at: next, skipped: true });
          audit(w.owner_id, 'workflow.schedule.skipped', 'workflow', w.id, { reason: res.skipped });
          continue;
        }
        note(w.id, { last_status: 'running', last_run_id: res.runId, next_at: next });
        if (keep) run('UPDATE workflow_schedules SET seen = ? WHERE workflow_id = ?', [JSON.stringify(keep), w.id]);
      } catch (e) {
        const failures = s.failures + 1;
        const message = (e as Error).message;
        note(w.id, {
          last_status: 'error',
          next_at: next,
          failed: true,
          ...(failures >= MAX_FAILURES ? { pause: `${MAX_FAILURES} échecs de suite (dernier : ${message})` } : {}),
        });
        audit(w.owner_id, 'workflow.schedule.error', 'workflow', w.id, { message });
      }
    }
  } finally {
    ticking = false;
  }
}

let timer: NodeJS.Timeout | null = null;
/** Démarre l'orchestrateur (un tour toutes les 30 s) ; sans effet s'il tourne déjà. */
export function startScheduler(): void {
  if (timer) return;
  migrateSchedules();
  timer = setInterval(() => void tick().catch((e) => console.error('[orchestrateur]', e)), 30_000);
  timer.unref();
}
export function stopScheduler(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

// ------------------------------------------------------------------ Déclenchement externe (Rundeck)

const hashToken = (t: string) => createHash('sha256').update(t).digest('hex');

/** Nouveau jeton (l'ancien ne vaut plus) : rendu une seule fois, seul son condensé est gardé. */
export function createTriggerToken(w: WorkflowRow, user: User): string {
  migrateSchedules();
  const token = `fwt_${randomBytes(24).toString('base64url')}`;
  run(
    `INSERT INTO workflow_schedules (workflow_id, definition, status, token_hash, token_at) VALUES (?, ?, 'paused', ?, datetime('now'))
     ON CONFLICT(workflow_id) DO UPDATE SET token_hash = excluded.token_hash, token_at = excluded.token_at, updated_at = datetime('now')`,
    [w.id, JSON.stringify({ type: 'external' }), hashToken(token)],
  );
  audit(user.id, 'workflow.trigger.token', 'workflow', w.id);
  return token;
}

export function revokeTriggerToken(w: WorkflowRow, user: User): void {
  migrateSchedules();
  run("UPDATE workflow_schedules SET token_hash = NULL, token_at = NULL, updated_at = datetime('now') WHERE workflow_id = ?", [w.id]);
  // Planification qui n'existait que pour le jeton : retirée.
  run(`DELETE FROM workflow_schedules WHERE workflow_id = ? AND json_extract(definition, '$.type') = 'external'`, [w.id]);
  audit(user.id, 'workflow.trigger.revoke', 'workflow', w.id);
}

/** Jeton présenté par un appel externe : valable pour ce workflow ? */
export function checkTriggerToken(workflowId: string, token: string | undefined): boolean {
  if (!token) return false;
  const r = row(workflowId);
  if (!r?.token_hash) return false;
  const a = Buffer.from(hashToken(token), 'hex');
  const b = Buffer.from(r.token_hash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Ligne qui ne porte qu'un jeton d'appel externe (pas de planification dans la Forge). */
function isExternalRow(r: ScheduleRow): boolean {
  return json.parse<{ type?: string } | null>(r.definition, null)?.type === 'external';
}

/** Vue sans planification interne (seulement le jeton). */
export function isExternalOnly(v: ScheduleView | null): boolean {
  return (v?.definition as { type?: string } | undefined)?.type === 'external';
}

/** Job Rundeck (format YAML d'import) : appelle la route de déclenchement, puis suit l'exécution jusqu'à sa fin. */
export function rundeckJob(w: WorkflowRow, baseUrl: string): string {
  const v = scheduleView(w.id);
  const def = v && !isExternalOnly(v) ? v.definition : null;
  const cron = def?.type === 'cron' ? def.cron : '0 2 * * *';
  const [mi, h, d, mo, wd] = cron.split(/\s+/);
  // Rundeck (Quartz) : secondes en tête, « ? » pour le jour non contraint, jours de la semaine 1-7 (dimanche = 1).
  const qwd = wd === '*' ? '*' : wd.replace(/\d/g, (x) => String(((Number(x) % 7) + 1)));
  const quartz = `0 ${mi} ${h} ${wd !== '*' ? '?' : d} ${mo} ${wd !== '*' ? qwd : '?'} *`;
  const inputs = def ? def.inputs : {};
  const body = JSON.stringify({ inputs }).replace(/'/g, "'\\''");
  const url = `${baseUrl.replace(/\/+$/, '')}/api/workflows/${w.id}/trigger`;
  const script = [
    'set -eu',
    `RUN=$(curl -sf -X POST '${url}' -H "Authorization: Bearer $RD_OPTION_FORGE_TOKEN" -H 'content-type: application/json' -d '${body}' | sed -n 's/.*"runId":\\([0-9]*\\).*/\\1/p')`,
    'if [ -z "$RUN" ]; then echo "Lancement refusé ou sauté par la Forge"; exit 1; fi',
    'echo "Exécution n° $RUN lancée"',
    'while :; do',
    `  S=$(curl -sf '${url}/'"$RUN" -H "Authorization: Bearer $RD_OPTION_FORGE_TOKEN" | sed -n 's/.*"status":"\\([a-z]*\\)".*/\\1/p')`,
    '  case "$S" in running|"") sleep 15 ;; success) echo "Réussie"; exit 0 ;; *) echo "Terminée : $S"; exit 1 ;; esac',
    'done',
  ];
  const yamlStr = (s: string) => JSON.stringify(s);
  return [
    '# Job Rundeck exporté par la Forge : importez-le (Jobs › Upload Definition, format YAML).',
    '# Renseignez l\'option FORGE_TOKEN (jeton du workflow, à garder dans le Key Storage de Rundeck).',
    `- name: ${yamlStr(`Forge — ${w.name}`)}`,
    `  description: ${yamlStr(`Workflow ${w.id} de la Forge${def?.type === 'cron' ? ` (${cronText(def.cron)})` : ''}`)}`,
    '  loglevel: INFO',
    '  executionEnabled: true',
    `  scheduleEnabled: ${def?.type === 'cron' ? 'true' : 'false'}`,
    '  schedule:',
    `    crontab: ${yamlStr(quartz)}`,
    '  options:',
    '  - name: FORGE_TOKEN',
    '    required: true',
    '    secure: true',
    '    valueExposed: false',
    '    storagePath: keys/forge/' + w.id,
    '  sequence:',
    '    keepgoing: false',
    '    strategy: node-first',
    '    commands:',
    `    - script: ${yamlStr(script.join('\n'))}`,
    '',
  ].join('\n');
}
