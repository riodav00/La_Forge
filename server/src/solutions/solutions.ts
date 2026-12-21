/**
 * Solutions (ADR-004, lot 3) : un objet à part entière qui relie des composants restés des objets normaux.
 *
 * - Créée par l'assistant de conception quand le scénario retenu en a besoin (registerSolutionFactory).
 * - Nom, description, cahier du besoin, architecture (scénario, échanges), paramètres, enveloppe, versions.
 * - Composants : applications, workflows, agents, épinglés à une version (cohérence sans copie). Un composant peut
 *   appartenir à plusieurs solutions. Seuls les composants de l'auteur et ceux du catalogue s'intègrent ; un composant
 *   du catalogue à modifier est copié (la fabrique le fait : copie adaptée, nouvel agent inspiré de l'original).
 * - Partage de la solution entière (core/solutionAccess.ts) ; dissolution d'une solution réduite à un composant.
 * - La sécurité prime sur l'épinglage : un composant en quarantaine, retiré ou archivé n'est plus utilisable, quelle
 *   que soit la version épinglée.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { z } from 'zod';
import { audit } from '../core/audit.ts';
import { userGroups, type User } from '../core/auth.ts';
import { dataDir } from '../core/config.ts';
import { all, json, one, run, tx } from '../core/db.ts';
import { canView, getTool, isUsable } from '../catalog/access.ts';
import type { SampleFile } from '../modules/types.ts';
import { UserError } from '../pipeline/orchestrator.ts';
import { acceptedFilesFor, launchComponent, registerSolutionFactory, type Brief, type ComponentKind, type Flow, type Proposal, type Scenario, type ScenarioComponent } from '../pipeline/triage.ts';
import { registerSolutionOwner } from '../core/solutionGuard.ts';
import { getAgent } from '../studio/store.ts';
import { assistantState } from '../workflows/assistant.ts';
import { workflowPlan } from '../workflows/store.ts';
import { verifyPlan } from '../workflows/verify.ts';
import { registerSolutionSettings } from '../http/appWorkflowRoutes.ts';
import { registerWorkflowPin } from '../workflows/appRuns.ts';

export type SolutionStatus = 'building' | 'testing' | 'active' | 'dissolved';
export type ComponentStatus = 'planned' | 'building' | 'waiting' | 'ready' | 'failed';

export interface SolutionRow {
  id: string;
  owner_id: number;
  name: string;
  description: string;
  status: SolutionStatus;
  brief: string | null;
  architecture: string | null;
  params: string;
  budget_usd: number | null;
  current_version: number;
  visibility: 'private' | 'shared';
  triage_id: string | null;
  files: string | null;
  piloted: number;
  tests: string | null;
  /** Évolution proposée ou en cours (décision 22). */
  evolution: string | null;
  /** Recette de l'utilisateur (décision 25). */
  recette: string | null;
  created_at: string;
  updated_at: string;
}

export interface ComponentRow {
  id: number;
  solution_id: string;
  position: number;
  kind: ComponentKind;
  action: 'reuse' | 'adapt' | 'create';
  name: string;
  role: string;
  request: string;
  ref_id: string | null;
  draft_id: string | null;
  pinned_version: number | null;
  status: ComponentStatus;
  note: string | null;
  escalation: string | null;
  /** 1 : fabriqué par la solution (lien fort, décision 23) ; 0 : réemployé ou détaché (lien faible). */
  owned: number;
  /** Évolution en cours : version de départ (le composant est prêt quand une version plus récente existe). */
  base_version: number | null;
  /** Évolution en cours : ce qui change pour ce composant (demande transmise à sa fabrique). */
  change: string | null;
}

export interface SolutionParam {
  name: string;
  label: string;
  value: string | number | boolean;
}

export interface Architecture {
  scenario: string;
  summary: string;
  exchanges: string;
  covers: string[];
  notCovered: string[];
  aiReason: string;
  aiNeed: { needed: boolean; reason: string };
  confidence: number;
  /** Échanges pour le schéma (décision 24) : « user », « c1 »… (composants dans l'ordre de la solution) ou un libellé. */
  flows?: Flow[];
}

const KIND_LABEL: Record<ComponentKind, string> = { app: "l'application", workflow: 'le workflow', agent: "l'agent IA" };

// ------------------------------------------------------------------ Lecture et droits

export function getSolution(id: string): SolutionRow | undefined {
  return one<SolutionRow>('SELECT * FROM solutions WHERE id = ?', [id]);
}

export function canViewSolution(s: SolutionRow, user: User): boolean {
  if (user.role === 'admin' || s.owner_id === user.id) return true;
  if (s.status === 'dissolved' || s.visibility !== 'shared') return false;
  const groups = userGroups(user.id);
  return Boolean(
    one(`SELECT 1 FROM solution_shares WHERE solution_id = ? AND (user_id = ? ${groups.length ? `OR group_id IN (${groups.map(() => '?').join(',')})` : ''})`, [s.id, user.id, ...groups]),
  );
}

export function visibleSolution(id: string, user: User): SolutionRow {
  const s = getSolution(id);
  if (!s || !canViewSolution(s, user)) throw new UserError('Solution introuvable', 404);
  return s;
}

/** Modifier une solution : son concepteur (ou un administrateur). */
export function ownSolution(id: string, user: User): SolutionRow {
  const s = visibleSolution(id, user);
  if (s.owner_id !== user.id && user.role !== 'admin') throw new UserError('Seul le concepteur de cette solution peut la modifier.', 403);
  if (s.status === 'dissolved') throw new UserError('Cette solution est dissoute : ses composants vivent seuls.', 409);
  return s;
}

export function components(solutionId: string): ComponentRow[] {
  return all<ComponentRow>('SELECT * FROM solution_components WHERE solution_id = ? ORDER BY position', [solutionId]);
}

export function event(solutionId: string, kind: string, text: string, data?: unknown) {
  run('INSERT INTO solution_events (solution_id, kind, text, data) VALUES (?, ?, ?, ?)', [solutionId, kind, text, data === undefined ? null : JSON.stringify(data)]);
  run("UPDATE solutions SET updated_at = datetime('now') WHERE id = ?", [solutionId]);
}

export function listSolutions(user: User) {
  const groups = userGroups(user.id);
  return all<SolutionRow & { n: number }>(
    `SELECT s.*, (SELECT COUNT(*) FROM solution_components c WHERE c.solution_id = s.id) AS n FROM solutions s
      WHERE s.owner_id = ? OR (s.visibility = 'shared' AND s.status <> 'dissolved' AND EXISTS (SELECT 1 FROM solution_shares sh WHERE sh.solution_id = s.id AND (sh.user_id = ? ${groups.length ? `OR sh.group_id IN (${groups.map(() => '?').join(',')})` : ''})))
      ORDER BY s.updated_at DESC`,
    [user.id, user.id, ...groups],
  ).map((s) => ({ id: s.id, name: s.name, description: s.description, status: s.status, mine: s.owner_id === user.id, components: s.n, updatedAt: s.updated_at }));
}

// ------------------------------------------------------------------ Création (assistant de conception)

function filesDir(id: string): string {
  return resolve(dataDir(), 'solutions', id);
}

function storeFiles(id: string, files: SampleFile[]): { name: string; path: string }[] {
  if (!files.length) return [];
  const dir = filesDir(id);
  mkdirSync(dir, { recursive: true });
  return files.map((f, i) => {
    const path = resolve(dir, `${i}${extname(f.name).toLowerCase()}`);
    writeFileSync(path, f.data);
    return { name: f.name, path };
  });
}

function solutionFiles(s: SolutionRow, accepted: string[]): SampleFile[] {
  return json
    .parse<{ name: string; path: string }[]>(s.files, [])
    .filter((f) => existsSync(f.path) && accepted.includes(extname(f.name).toLowerCase()))
    .map((f) => ({ name: f.name, data: readFileSync(f.path) }));
}

/** Nom de la solution : le titre du scénario n'en est pas un ; on part du premier composant à créer. */
function solutionName(s: Scenario): string {
  const main = s.components.find((c) => c.kind === 'app') ?? s.components[0];
  return (main?.name || s.title).slice(0, 80);
}

/**
 * Ordre de fabrication : workflows et agents d'abord, applications ensuite (elles déclarent les identifiants des
 * workflows et agents qu'elles utilisent). Les composants réutilisés tels quels sont prêts d'emblée.
 */
function buildOrder(list: ScenarioComponent[]): ScenarioComponent[] {
  const rank = (c: ScenarioComponent) => (c.kind === 'agent' ? 0 : c.kind === 'workflow' ? 1 : 2);
  return [...list].sort((a, b) => rank(a) - rank(b));
}

/** Échanges du scénario renumérotés dans l'ordre de fabrication (« c1 » = premier composant de la solution). */
function reorderFlows(flows: Flow[] | undefined, from: ScenarioComponent[], to: ScenarioComponent[]): Flow[] {
  const map = (n: string) => {
    const m = /^c(\d)$/.exec(n);
    if (!m) return n;
    const pos = to.indexOf(from[Number(m[1]) - 1]);
    return pos < 0 ? n : `c${pos + 1}`;
  };
  return (flows ?? []).map((f) => ({ from: map(f.from), to: map(f.to), what: f.what }));
}

export function createSolution(triageId: string | null, user: User, scenario: Scenario, brief: Brief | null, files: SampleFile[], proposal: Pick<Proposal, 'aiNeed'> | null): string {
  const id = `s_${randomBytes(6).toString('hex')}`;
  const ordered = buildOrder(scenario.components);
  const architecture: Architecture = {
    scenario: scenario.title,
    summary: scenario.summary,
    exchanges: scenario.exchanges,
    covers: scenario.covers,
    notCovered: scenario.notCovered,
    aiReason: scenario.aiReason,
    aiNeed: { needed: proposal?.aiNeed.needed ?? false, reason: proposal?.aiNeed.reason ?? '' },
    confidence: scenario.confidence,
    flows: reorderFlows(scenario.flows, scenario.components, ordered),
  };
  tx(() => {
    run('INSERT INTO solutions (id, owner_id, name, description, brief, architecture, triage_id, files) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [
      id,
      user.id,
      solutionName(scenario),
      scenario.summary || scenario.request.slice(0, 300),
      brief ? JSON.stringify(brief) : null,
      JSON.stringify(architecture),
      triageId,
      JSON.stringify(storeFiles(id, files)),
    ]);
    ordered.forEach((c, i) => {
      run(
        `INSERT INTO solution_components (solution_id, position, kind, action, name, role, request, ref_id, status, pinned_version, owned) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, i, c.kind, c.action, c.name, c.role, componentRequest(scenario, c), c.ref ?? null, c.action === 'reuse' ? 'ready' : 'planned', c.action === 'reuse' ? currentVersion(c.kind, c.ref!) : null, ownedBySolution(c, user) ? 1 : 0],
      );
    });
  });
  event(id, 'created', `Solution créée depuis l'assistant de conception : « ${scenario.title} » (${scenario.components.length} composants).`, { triage: triageId });
  audit(user.id, 'solution.create', 'solution', id, { triage: triageId, components: scenario.components.length });
  return id;
}

/** Demande transmise à la fabrique d'un composant : le besoin, son rôle dans la solution, les échanges. */
function componentRequest(s: Scenario, c: ScenarioComponent): string {
  return [
    `${c.name} : ${c.role}`,
    '',
    `Ce composant fait partie d'une solution : ${s.summary || s.title}`,
    s.exchanges ? `Échanges entre les composants : ${s.exchanges}` : '',
    '',
    `Besoin d'ensemble : ${s.request}`,
  ]
    .filter((l, i, a) => l || a[i - 1])
    .join('\n')
    .trim();
}

/**
 * Lien fort (décision 23) : ce que la solution fabrique lui appartient, une création ou la copie d'un composant qui
 * n'est pas à l'auteur ; l'adaptation de son propre composant (nouvelle version) et le réemploi gardent le lien faible.
 */
function ownedBySolution(c: ScenarioComponent, user: User): boolean {
  if (c.action === 'create') return true;
  if (c.action === 'reuse' || !c.ref) return false;
  if (c.kind === 'app') return getTool(c.ref)?.owner_id !== user.id;
  if (c.kind === 'agent') return getAgent(c.ref)?.owner_id !== user.id;
  return false;
}

function currentVersion(kind: ComponentKind, ref: string): number | null {
  if (kind === 'app') return getTool(ref)?.current_version ?? null;
  if (kind === 'agent') return getAgent(ref)?.current_version ?? null;
  return one<{ current_version: number }>('SELECT current_version FROM workflows WHERE id = ?', [ref])?.current_version ?? null;
}

// ------------------------------------------------------------------ Fabrication des composants

/** Une application attend que les workflows et agents à fabriquer de la solution soient prêts (elle les déclare). */
export function blockedBy(list: ComponentRow[], c: ComponentRow): ComponentRow[] {
  if (c.kind !== 'app') return [];
  return list.filter((x) => x.kind !== 'app' && x.status !== 'ready');
}

/** Ce que l'application doit utiliser : identifiants des workflows et agents de la solution, pour sa déclaration. */
function dependencyNote(list: ComponentRow[], c: ComponentRow): string {
  if (c.kind !== 'app') return '';
  const lines = list
    .filter((x) => x.kind !== 'app' && x.ref_id)
    .map((x) =>
      x.kind === 'workflow'
        ? `- lancer le workflow « ${x.name} » (identifiant ${x.ref_id}) avec forge.workflow : ${x.role}`
        : `- utiliser l'agent IA « ${x.name} » (identifiant ${x.ref_id}) avec forge.agent : ${x.role}`,
    );
  return lines.length ? `\n\nL'application doit :\n${lines.join('\n')}` : '';
}

/**
 * Lance la fabrique d'un composant (mode manuel ; le pilotage du lot 4 l'appelle aussi). La fabrication se suit dans la
 * conversation habituelle du composant, rattachée à la solution.
 */
export function buildComponent(solutionId: string, componentId: number, user: User): ComponentRow {
  const s = ownSolution(solutionId, user);
  const list = components(s.id);
  const c = list.find((x) => x.id === componentId);
  if (!c) throw new UserError('Composant introuvable', 404);
  if (c.status === 'ready') throw new UserError('Ce composant est déjà prêt.', 409);
  // Évolution (décision 22) : la fabrique reprend le composant existant, avec ce qui change.
  if (c.change && c.ref_id) {
    const created = launchComponent(user, { kind: c.kind, action: 'adapt', ref: c.ref_id, name: c.name, role: c.role }, evolutionRequest(s, c, list), (accepted) => solutionFiles(s, accepted));
    if (created.kind === 'tool' || created.kind === 'workflow' || created.kind === 'agent') run("UPDATE solution_components SET draft_id = ?, status = 'building', note = NULL WHERE id = ?", [created.id, c.id]);
    event(s.id, 'build', `Évolution lancée : ${KIND_LABEL[c.kind]} « ${c.name} ».`, { component: c.id, created });
    audit(user.id, 'solution.evolve-component', 'solution', s.id, { component: c.id, kind: c.kind, created });
    return one<ComponentRow>('SELECT * FROM solution_components WHERE id = ?', [c.id])!;
  }
  if (c.draft_id && (c.status === 'building' || c.status === 'waiting')) throw new UserError('La fabrication de ce composant est déjà en cours.', 409);
  const waiting = blockedBy(list, c);
  if (waiting.length) throw new UserError(`Fabriquez d'abord ${waiting.map((x) => `${KIND_LABEL[x.kind]} « ${x.name} »`).join(', ')} : l'application les utilise.`, 409);
  const created = launchComponent(user, { kind: c.kind, action: c.action, ref: c.ref_id ?? undefined, name: c.name, role: c.role }, `${c.request}${dependencyNote(list, c)}`, (accepted) =>
    solutionFiles(s, accepted),
  );
  if (created.kind === 'tool') run("UPDATE solution_components SET draft_id = ?, status = 'building' WHERE id = ?", [created.id, c.id]);
  else if (created.kind === 'workflow') run("UPDATE solution_components SET ref_id = ?, draft_id = ?, status = 'building' WHERE id = ?", [created.id, created.id, c.id]);
  else if (created.kind === 'agent') run("UPDATE solution_components SET draft_id = ?, status = 'building' WHERE id = ?", [created.id, c.id]);
  event(s.id, 'build', `Fabrication lancée : ${KIND_LABEL[c.kind]} « ${c.name} ».`, { component: c.id, created });
  audit(user.id, 'solution.build', 'solution', s.id, { component: c.id, kind: c.kind, created });
  return one<ComponentRow>('SELECT * FROM solution_components WHERE id = ?', [c.id])!;
}

/** Demande d'évolution transmise à la fabrique d'un composant : ce qui change, dans le contexte de la solution. */
function evolutionRequest(s: SolutionRow, c: ComponentRow, list: ComponentRow[]): string {
  const a = json.parse<Architecture | null>(s.architecture, null);
  return [
    `Évolution de « ${c.name} » (${c.role}), qui fait partie de la solution « ${s.name} »${a?.summary ? ` : ${a.summary}` : ''}.`,
    '',
    `Ce qui change : ${c.change}`,
    '',
    'Garde tout le reste à l\'identique (mêmes entrées, mêmes résultats, mêmes échanges avec les autres composants), sauf si le changement l\'exige.',
  ].join('\n') + dependencyNote(list, c);
}

const WAITING_SESSION = ['questions', 'plan', 'ready', 'nonconforming', 'doc_review', 'similar'];
const FAILED_SESSION = ['failed', 'refused', 'error', 'abandoned', 'stopped'];

/**
 * État réel de chaque composant en fabrication, relu dans sa fabrique : application publiée (version de la demande),
 * workflow au plan vérifié, agent créé. Un composant prêt est épinglé à sa version.
 */
export function syncComponents(solutionId: string): ComponentRow[] {
  const list = components(solutionId);
  for (const c of list) {
    if (c.status === 'ready' || !c.draft_id) continue;
    let next: { status: ComponentStatus; ref?: string; version?: number | null; note?: string | null } | null = null;
    if (c.kind === 'app') {
      const v = one<{ tool_id: string; version: number }>('SELECT tool_id, version FROM tool_versions WHERE session_id = ? ORDER BY version DESC LIMIT 1', [c.draft_id]);
      const st = one<{ status: string }>('SELECT status FROM gen_sessions WHERE id = ?', [c.draft_id])?.status;
      if (v) next = { status: 'ready', ref: v.tool_id, version: v.version };
      else if (st && FAILED_SESSION.includes(st)) next = { status: 'failed', note: `Demande d'outil : ${st}` };
      else if (st && WAITING_SESSION.includes(st)) next = { status: 'waiting', note: st };
      else next = { status: 'building', note: null };
    } else if (c.kind === 'workflow') {
      const w = one<{ current_version: number }>('SELECT current_version FROM workflows WHERE id = ?', [c.draft_id]);
      const plan = w ? workflowPlan(c.draft_id, w.current_version) : null;
      const a = assistantState(c.draft_id);
      const ok = Boolean(plan && plan.steps.length && verifyPlan(plan).ok);
      // Évolution : le workflow n'est prêt qu'avec une version plus récente que celle de départ.
      const evolved = c.base_version === null || (w?.current_version ?? 0) > c.base_version;
      if (!w) next = { status: 'failed', note: 'Workflow supprimé' };
      else if (a.working) next = { status: 'building', note: null };
      else if (ok && evolved) next = { status: 'ready', ref: c.draft_id, version: w.current_version };
      else next = { status: 'waiting', note: 'Le workflow attend une réponse ou une validation' };
    } else {
      const d = one<{ agent_id: string | null; status: string }>('SELECT agent_id, status FROM agent_drafts WHERE id = ?', [c.draft_id]);
      const a = d?.agent_id ? getAgent(d.agent_id) : undefined;
      if (!d) next = { status: 'failed', note: 'Conception abandonnée' };
      else if (a && (c.base_version === null || a.current_version > c.base_version)) next = { status: 'ready', ref: a.id, version: a.current_version };
      else next = { status: d.status === 'idle' ? 'waiting' : 'building', note: d.status === 'idle' ? "La conception de l'agent attend une réponse" : null };
    }
    if (next.status === c.status && next.note === c.note && !next.ref) continue;
    // Prêt : l'évolution de ce composant est terminée.
    if (next.status === 'ready') run('UPDATE solution_components SET change = NULL, base_version = NULL WHERE id = ?', [c.id]);
    run('UPDATE solution_components SET status = ?, ref_id = COALESCE(?, ref_id), pinned_version = COALESCE(?, pinned_version), note = ? WHERE id = ?', [
      next.status,
      next.ref ?? null,
      next.version ?? null,
      next.note ?? null,
      c.id,
    ]);
    if (next.status === 'ready') event(solutionId, 'ready', `${KIND_LABEL[c.kind].replace(/^./, (x) => x.toUpperCase())} « ${c.name} » est prêt${c.kind === 'app' ? 'e' : ''} (version ${next.version}).`, { component: c.id });
    if (next.status === 'failed') event(solutionId, 'failed', `La fabrication de « ${c.name} » n'a pas abouti : ${next.note}.`, { component: c.id });
  }
  return components(solutionId);
}

// ------------------------------------------------------------------ Paramètres, épinglage, versions

const ParamSchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_]{0,40}$/, 'nom en minuscules, sans espace (ex. "seuil_alerte")'),
  label: z.string().trim().min(1).max(120),
  value: z.union([z.string().max(2000), z.number(), z.boolean()]),
});

export function solutionParams(s: Pick<SolutionRow, 'params'>): SolutionParam[] {
  return json.parse<SolutionParam[]>(s.params, []);
}

export function saveParams(id: string, user: User, params: unknown): SolutionParam[] {
  const s = ownSolution(id, user);
  const list = z.array(ParamSchema).max(30).parse(params);
  if (new Set(list.map((p) => p.name)).size !== list.length) throw new UserError('Paramètres en double.', 400);
  run("UPDATE solutions SET params = ?, updated_at = datetime('now') WHERE id = ?", [JSON.stringify(list), s.id]);
  event(s.id, 'params', `Paramètres modifiés (${list.length}).`);
  audit(user.id, 'solution.params', 'solution', s.id, { names: list.map((p) => p.name) });
  return list;
}

/** Solutions actives (non dissoutes) qui contiennent ce composant. */
function solutionsOf(kind: ComponentKind, ref: string): (ComponentRow & { owner_id: number; params: string })[] {
  return all<ComponentRow & { owner_id: number; params: string }>(
    `SELECT c.*, s.owner_id, s.params FROM solution_components c JOIN solutions s ON s.id = c.solution_id
      WHERE c.kind = ? AND c.ref_id = ? AND s.status <> 'dissolved' ORDER BY s.updated_at DESC`,
    [kind, ref],
  );
}

/** Paramètres de la solution d'une application (forge.solution.settings) : objet nom → valeur, ou null hors solution. */
export function settingsForTool(toolId: string): Record<string, unknown> | null {
  const s = solutionsOf('app', toolId)[0];
  if (!s) return null;
  return Object.fromEntries(solutionParams(s).map((p) => [p.name, p.value]));
}

/**
 * Version d'un workflow lancé par une application de la même solution : celle épinglée dans la solution (cohérence),
 * sinon la version courante. Les paramètres de la solution complètent les valeurs de lancement manquantes.
 */
export function pinnedWorkflowFor(toolId: string | null, workflowId: string): { version: number | null; params: Record<string, unknown> } {
  if (!toolId) return { version: null, params: {} };
  for (const app of solutionsOf('app', toolId)) {
    const w = one<{ pinned_version: number | null }>(
      "SELECT pinned_version FROM solution_components WHERE solution_id = ? AND kind = 'workflow' AND ref_id = ?",
      [app.solution_id, workflowId],
    );
    if (w) return { version: w.pinned_version, params: Object.fromEntries(solutionParams(app).map((p) => [p.name, p.value])) };
  }
  return { version: null, params: {} };
}

/** Fige une version de la solution : composants et versions épinglées, paramètres. */
export function snapshot(id: string, user: User, comment: string): number {
  const s = ownSolution(id, user);
  const list = syncComponents(s.id);
  const version = s.current_version + 1;
  run('INSERT INTO solution_versions (solution_id, version, components, params, comment, created_by) VALUES (?, ?, ?, ?, ?, ?)', [
    s.id,
    version,
    JSON.stringify(list.map((c) => ({ kind: c.kind, ref: c.ref_id, version: c.pinned_version, name: c.name }))),
    s.params,
    comment,
    user.id,
  ]);
  run("UPDATE solutions SET current_version = ?, updated_at = datetime('now') WHERE id = ?", [version, s.id]);
  event(s.id, 'version', `Version ${version} : ${comment}`);
  return version;
}

// ------------------------------------------------------------------ Partage, dissolution

export function shareSolution(id: string, user: User, usernames: string[]): { users: string[] } {
  const s = ownSolution(id, user);
  const ids = usernames.map((u) => {
    const row = one<{ id: number }>('SELECT id FROM users WHERE username = ? AND active = 1', [u]);
    if (!row) throw new UserError(`Utilisateur « ${u} » introuvable.`, 404);
    return row.id;
  });
  tx(() => {
    run('DELETE FROM solution_shares WHERE solution_id = ?', [s.id]);
    for (const uid of new Set(ids)) if (uid !== s.owner_id) run('INSERT INTO solution_shares (solution_id, user_id) VALUES (?, ?)', [s.id, uid]);
    run("UPDATE solutions SET visibility = ?, updated_at = datetime('now') WHERE id = ?", [ids.length ? 'shared' : 'private', s.id]);
  });
  event(s.id, 'share', ids.length ? `Solution partagée avec ${usernames.join(', ')} : ses applications et ses agents leur sont ouverts.` : 'Partage retiré.');
  audit(user.id, 'solution.share', 'solution', s.id, { users: usernames });
  return { users: sharedWith(s.id) };
}

function sharedWith(id: string): string[] {
  return all<{ username: string }>('SELECT u.username FROM solution_shares sh JOIN users u ON u.id = sh.user_id WHERE sh.solution_id = ? ORDER BY u.username', [id]).map((r) => r.username);
}

/** Une solution réduite à un composant n'a plus lieu d'être : la Forge propose de la dissoudre. */
export function shouldDissolve(list: ComponentRow[]): boolean {
  return list.length <= 1;
}

export function dissolve(id: string, user: User): void {
  const s = ownSolution(id, user);
  tx(() => {
    run("UPDATE solutions SET status = 'dissolved', visibility = 'private', updated_at = datetime('now') WHERE id = ?", [s.id]);
    run('DELETE FROM solution_shares WHERE solution_id = ?', [s.id]);
  });
  event(s.id, 'dissolved', 'Solution dissoute : ses composants restent, chacun avec ses propres réglages et son propre partage.');
  audit(user.id, 'solution.dissolve', 'solution', s.id, {});
}

/** Retirer un composant de la solution (il reste un objet normal). */
export function removeComponent(id: string, componentId: number, user: User): void {
  const s = ownSolution(id, user);
  const c = components(s.id).find((x) => x.id === componentId);
  if (!c) throw new UserError('Composant introuvable', 404);
  run('DELETE FROM solution_components WHERE id = ?', [c.id]);
  event(s.id, 'remove', `Composant retiré de la solution : « ${c.name} » (il reste disponible seul).`);
  audit(user.id, 'solution.remove-component', 'solution', s.id, { component: c.id, kind: c.kind, ref: c.ref_id });
}

/** « Détacher de la solution » : le composant devient indépendant ; la solution le garde comme un composant réemployé. */
export function detachComponent(id: string, componentId: number, user: User): void {
  const s = ownSolution(id, user);
  const c = components(s.id).find((x) => x.id === componentId);
  if (!c) throw new UserError('Composant introuvable', 404);
  if (!c.owned) throw new UserError("Ce composant n'appartient pas à la solution : il vit déjà seul.", 409);
  if (c.status !== 'ready') throw new UserError('Attendez la fin de sa fabrication.', 409);
  run('UPDATE solution_components SET owned = 0 WHERE id = ?', [c.id]);
  event(s.id, 'detach', `« ${c.name} » est détaché de la solution : il se modifie seul ; la solution garde la version ${c.pinned_version} et proposera ses nouvelles versions après analyse d'impact.`, { component: c.id });
  audit(user.id, 'solution.detach', 'solution', s.id, { component: c.id, kind: c.kind, ref: c.ref_id });
}

/** Solution qui possède ce composant prêt (lien fort) : pendant une fabrication ou une évolution, il reste modifiable. */
function owningSolution(kind: ComponentKind, ref: string): { id: string; name: string } | null {
  return (
    one<{ id: string; name: string }>(
      `SELECT s.id, s.name FROM solution_components c JOIN solutions s ON s.id = c.solution_id
        WHERE c.kind = ? AND c.ref_id = ? AND c.owned = 1 AND c.status = 'ready' AND s.status <> 'dissolved' LIMIT 1`,
      [kind, ref],
    ) ?? null
  );
}

// ------------------------------------------------------------------ Vue « Dossier »

/** Coûts d'IA connus : fabrication (conversations des fabriques) et usage (agents sollicités par les exécutions). */
export function costs(s: SolutionRow, list: ComponentRow[]) {
  const sessions = list.filter((c) => c.kind === 'app' && c.draft_id).map((c) => c.draft_id!);
  const flows = list.filter((c) => c.kind === 'workflow' && c.ref_id).map((c) => c.ref_id!);
  const agents = list.filter((c) => c.kind === 'agent' && c.ref_id).map((c) => c.ref_id!);
  const inList = (n: number) => (n ? `(${Array(n).fill('?').join(',')})` : '(NULL)');
  const r = one<{ usd: number | null; n: number }>(
    `SELECT COUNT(*) AS n, SUM(COALESCE(c.cost_usd, c.input_tokens * mp.input_per_token + c.output_tokens * mp.output_per_token)) AS usd
       FROM llm_calls c LEFT JOIN model_prices mp ON mp.model = c.model
      WHERE c.session_id IN ${inList(sessions.length)} OR (c.workflow_id IN ${inList(flows.length)} AND c.workflow_run_id IS NULL) OR (c.agent_id IN ${inList(agents.length)} AND COALESCE(c.agent_channel, '') <> 'task')
         OR c.solution_id = ?`,
    [...sessions, ...flows, ...agents, s.id],
  );
  return { buildUsd: r?.usd ?? 0, calls: r?.n ?? 0, budgetUsd: s.budget_usd };
}

/** Dernières exécutions des workflows de la solution lancées depuis ses applications : leurs résultats. */
function recentResults(list: ComponentRow[], user: User) {
  const apps = list.filter((c) => c.kind === 'app' && c.ref_id).map((c) => c.ref_id!);
  if (!apps.length) return [];
  return all<{ id: number; workflow_id: string; name: string; status: string; outputs: string | null; ended_at: string | null; started_at: string }>(
    `SELECT r.id, r.workflow_id, w.name, r.status, r.outputs, r.ended_at, r.started_at FROM workflow_runs r JOIN workflows w ON w.id = r.workflow_id
      WHERE r.origin = 'app' AND r.user_id = ? AND r.tool_id IN (${apps.map(() => '?').join(',')}) ORDER BY r.id DESC LIMIT 10`,
    [user.id, ...apps],
  ).map((r) => ({ runId: r.id, workflowId: r.workflow_id, name: r.name, status: r.status, outputs: json.parse(r.outputs, []), at: r.ended_at ?? r.started_at }));
}

function componentView(c: ComponentRow, list: ComponentRow[], user: User) {
  let current: number | null = null;
  let available = true;
  let url: string | null = null;
  if (c.ref_id) {
    current = currentVersion(c.kind, c.ref_id);
    if (c.kind === 'app') {
      const t = getTool(c.ref_id);
      available = Boolean(t && isUsable(t) && canView(t, user));
      url = `/outils/${c.ref_id}`;
    } else if (c.kind === 'agent') {
      const a = getAgent(c.ref_id);
      available = Boolean(a && !a.archived);
      url = `/studio/${c.ref_id}`;
    } else {
      available = Boolean(one("SELECT 1 FROM workflows WHERE id = ? AND archived_at IS NULL", [c.ref_id]));
      url = `/workflows/${c.ref_id}`;
    }
  }
  const draftUrl = c.draft_id && c.status !== 'ready' ? (c.kind === 'app' ? `/demande/${c.draft_id}` : c.kind === 'agent' ? `/studio/assistant/${c.draft_id}` : `/workflows/${c.draft_id}`) : null;
  return {
    id: c.id,
    kind: c.kind,
    action: c.action,
    name: c.name,
    role: c.role,
    status: c.status,
    note: c.note,
    ref: c.ref_id,
    pinnedVersion: c.pinned_version,
    currentVersion: current,
    /** Une version plus récente existe : la montée de version passe par une analyse d'impact (lot 6). */
    newer: c.pinned_version !== null && current !== null && current > c.pinned_version,
    available,
    url,
    draftUrl,
    blockedBy: blockedBy(list, c).map((x) => x.name),
    /** Ce que l'architecte remonte à l'utilisateur (pilotage) : le composant attend son arbitrage. */
    escalation: json.parse<{ items: { id: string; question: string; reason: string; why: string }[]; at: string } | null>(c.escalation, null),
    /** Lien fort : le composant ne se modifie que depuis la solution (décision 23). */
    owned: Boolean(c.owned),
    /** Évolution en cours : ce qui change. */
    change: c.change,
  };
}

export function solutionView(id: string, user: User) {
  const s = visibleSolution(id, user);
  const list = s.status === 'dissolved' ? components(s.id) : syncComponents(s.id);
  const fresh = getSolution(s.id)!;
  const mine = fresh.owner_id === user.id || user.role === 'admin';
  return {
    id: fresh.id,
    name: fresh.name,
    description: fresh.description,
    status: fresh.status,
    mine,
    owner: one<{ display_name: string }>('SELECT display_name FROM users WHERE id = ?', [fresh.owner_id])?.display_name ?? '',
    brief: json.parse<Brief | null>(fresh.brief, null),
    architecture: json.parse<Architecture | null>(fresh.architecture, null),
    params: solutionParams(fresh),
    components: list.map((c) => componentView(c, list, user)),
    events: all<{ id: number; at: string; kind: string; text: string }>('SELECT id, at, kind, text FROM solution_events WHERE solution_id = ? ORDER BY id DESC LIMIT 100', [fresh.id]),
    versions: all<{ version: number; comment: string | null; created_at: string }>('SELECT version, comment, created_at FROM solution_versions WHERE solution_id = ? ORDER BY version DESC', [fresh.id]),
    sharedWith: mine ? sharedWith(fresh.id) : [],
    costs: mine ? costs(fresh, list) : null,
    results: recentResults(list, user),
    piloted: Boolean(fresh.piloted),
    /** Conversation de conception, rouverte pour clarifier ou faire évoluer le besoin (décision 21). */
    triageId: fresh.triage_id && one('SELECT 1 FROM triage_sessions WHERE id = ?', [fresh.triage_id]) ? fresh.triage_id : null,
    evolution: json.parse<unknown>(fresh.evolution, null),
    recette: recetteView(fresh, list),
    tests: json.parse<unknown>(fresh.tests, null),
    testsRunning: assemblyState(fresh.id),
    dissolvable: mine && fresh.status !== 'dissolved' && shouldDissolve(list),
    files: json.parse<{ name: string }[]>(fresh.files, []).map((f) => f.name),
    acceptedFiles: { app: acceptedFilesFor('app'), workflow: acceptedFilesFor('workflow'), agent: acceptedFilesFor('agent') },
    createdAt: fresh.created_at,
    updatedAt: fresh.updated_at,
  };
}

export function renameSolution(id: string, user: User, name: string, description: string): void {
  const s = ownSolution(id, user);
  const n = name.trim().slice(0, 80);
  if (!n) throw new UserError('Nom vide.', 400);
  run("UPDATE solutions SET name = ?, description = ?, updated_at = datetime('now') WHERE id = ?", [n, description.trim().slice(0, 600), s.id]);
}

// ------------------------------------------------------------------ Branchements

/** Branché par la recette (décision 25). */
let recetteView: (s: SolutionRow, list: ComponentRow[]) => unknown = () => null;
export function registerRecetteView(f: typeof recetteView) {
  recetteView = f;
}

/** Branché par les essais d'assemblage (lot 5) : essais en cours. */
let assemblyState: (id: string) => boolean = () => false;
export function registerAssemblyState(f: typeof assemblyState) {
  assemblyState = f;
}

registerSolutionFactory((triageId, user, scenario, brief, files, proposal) => createSolution(triageId, user, scenario, brief, files, proposal));
registerSolutionSettings(settingsForTool);
registerWorkflowPin(pinnedWorkflowFor);
registerSolutionOwner(owningSolution);
