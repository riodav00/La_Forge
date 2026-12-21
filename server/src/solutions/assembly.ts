/**
 * Contrôles d'assemblage, recette et mise en service d'une solution (ADR-004, lot 5 ; décision 25).
 *
 * Les essais vérifient que les composants s'accordent, sans IA :
 * - chaque composant est prêt et utilisable (la sécurité prime sur l'épinglage : quarantaine, retrait, archive) ;
 * - chaque application déclare les workflows et agents de la solution qu'elle utilise, et donne à chaque lancement les
 *   entrées obligatoires du workflow (sinon les paramètres de la solution ou une valeur par défaut doivent les couvrir) ;
 * - chaque workflow, à sa version épinglée, a un plan vérifié et s'exécute en simulation (aucune écriture) ;
 * - chaque agent a passé ses contrôles (cas d'essai et attaques de la Forge).
 * Un écart de contrat bloque la mise en service ; une simulation en échec ou des contrôles d'agent incomplets la
 * laissent possible, signalés.
 */
import { audit } from '../core/audit.ts';
import type { User } from '../core/auth.ts';
import { extractCapabilities } from '../core/capabilities.ts';
import { json, one, run } from '../core/db.ts';
import { getTool } from '../catalog/access.ts';
import { UserError } from '../pipeline/orchestrator.ts';
import { checksPassed } from '../studio/checks.ts';
import { getAgent } from '../studio/store.ts';
import type { TriggerInput } from '../workflows/plan.ts';
import { getRun, startRun, waitForRun } from '../workflows/runs.ts';
import { workflowPlan, type WorkflowRow } from '../workflows/store.ts';
import { verifyPlan } from '../workflows/verify.ts';
import { registerAfterBuild } from './pilot.ts';
import { components, event, registerAssemblyState, registerRecetteView, getSolution, ownSolution, snapshot, solutionParams, syncComponents, type ComponentRow, type SolutionRow } from './solutions.ts';
import type { Brief, BriefKey } from '../pipeline/triage.ts';

export type CheckStatus = 'ok' | 'warning' | 'error';

export interface AssemblyCheck {
  label: string;
  status: CheckStatus;
  detail: string;
  component?: number;
}

export interface AssemblyReport {
  at: string;
  /** Aucun écart bloquant : la solution peut être mise en service. */
  ok: boolean;
  checks: AssemblyCheck[];
}

function getWorkflow(id: string): WorkflowRow | undefined {
  return one<WorkflowRow>('SELECT * FROM workflows WHERE id = ?', [id]);
}

const jobs = new Map<string, Promise<void>>();

export function pendingAssembly(id: string): Promise<void> {
  return jobs.get(id) ?? Promise.resolve();
}

export function assemblyRunning(id: string): boolean {
  return jobs.has(id);
}

export function lastReport(s: Pick<SolutionRow, 'tests'>): AssemblyReport | null {
  return json.parse<AssemblyReport | null>(s.tests, null);
}

/** Lance les essais (bouton « Relancer les essais », ou fin de fabrication pilotée). */
export function startAssembly(id: string, user: User): void {
  const s = ownSolution(id, user);
  if (jobs.has(s.id)) return;
  const p = runAssembly(s.id, user)
    .then(() => undefined)
    .catch((e) => event(s.id, 'failed', `Les contrôles se sont interrompus : ${(e as Error).message}`))
    .finally(() => jobs.delete(s.id));
  jobs.set(s.id, p);
}

/** Valeur d'essai d'une entrée de workflow : paramètre de la solution, valeur par défaut, sinon un exemple. */
function sampleValue(i: TriggerInput, params: Record<string, unknown>): unknown {
  if (params[i.name] !== undefined) return params[i.name];
  if (i.default !== undefined) return i.default;
  return i.type === 'number' ? 1 : i.type === 'boolean' ? true : 'exemple';
}

/** Clés passées par l'application à chaque `forge.workflow('id').run({ … })` (littéraux seulement ; null : inconnues). */
export function runKeys(html: string, workflowId: string): (string[] | null)[] {
  const out: (string[] | null)[] = [];
  const re = new RegExp(`forge\\.workflow\\(\\s*['"\`]${workflowId.replace(/[-]/g, '\\-')}['"\`]\\s*\\)\\s*\\.run\\(\\s*(\\{[^}]*\\})?`, 'g');
  for (const m of html.matchAll(re)) {
    if (!m[1]) {
      out.push([]);
      continue;
    }
    const body = m[1].slice(1, -1);
    // Objet décomposé (`...valeurs`) : clés inconnues à la lecture.
    if (body.includes('...')) out.push(null);
    else out.push([...body.matchAll(/(?:^|,)\s*['"]?([A-Za-z_$][\w$]*)['"]?\s*(?::|,|$)/g)].map((k) => k[1]));
  }
  return out;
}

async function runAssembly(id: string, user: User): Promise<AssemblyReport> {
  const s0 = getSolution(id)!;
  const list = syncComponents(id);
  const params = Object.fromEntries(solutionParams(s0).map((p) => [p.name, p.value]));
  const checks: AssemblyCheck[] = [];
  const add = (c: AssemblyCheck) => checks.push(c);
  const flows = list.filter((c) => c.kind === 'workflow' && c.ref_id);
  const agents = list.filter((c) => c.kind === 'agent' && c.ref_id);

  // 1. Composants prêts et utilisables.
  for (const c of list) {
    if (c.status !== 'ready' || !c.ref_id) {
      add({ label: `« ${c.name} » prêt`, status: 'error', detail: 'Le composant n’est pas encore fabriqué.', component: c.id });
      continue;
    }
    const problem = unusable(c);
    add({ label: `« ${c.name} » utilisable`, status: problem ? 'error' : 'ok', detail: problem ?? `Version épinglée ${c.pinned_version}.`, component: c.id });
  }

  // 2. Applications : déclarations et entrées des lancements.
  for (const c of list.filter((x) => x.kind === 'app' && x.ref_id && x.pinned_version)) {
    const html = one<{ content: string }>('SELECT content FROM tool_versions WHERE tool_id = ? AND version = ?', [c.ref_id, c.pinned_version])?.content ?? '';
    const caps = extractCapabilities(html).capabilities;
    for (const w of flows) {
      if (!(caps.workflows ?? []).includes(w.ref_id!)) {
        add({ label: `« ${c.name} » lance « ${w.name} »`, status: 'error', detail: `L'application ne déclare pas le workflow « ${w.name} » : elle ne peut pas le lancer. Redemandez-lui de l'utiliser.`, component: c.id });
        continue;
      }
      const plan = workflowPlan(w.ref_id!, w.pinned_version ?? getWorkflow(w.ref_id!)?.current_version ?? 0);
      const required = (plan?.trigger.inputs ?? []).filter((i) => i.required && i.default === undefined && params[i.name] === undefined);
      const calls = runKeys(html, w.ref_id!);
      const missing = new Set<string>();
      for (const keys of calls) if (keys) for (const i of required) if (!keys.includes(i.name)) missing.add(i.label);
      if (!calls.length) add({ label: `« ${c.name} » lance « ${w.name} »`, status: 'warning', detail: 'Déclaré, mais aucun lancement lisible dans le code.', component: c.id });
      else if (missing.size)
        add({ label: `Entrées de « ${w.name} »`, status: 'error', detail: `L'application ne donne pas : ${[...missing].join(', ')}. Donnez-les dans l'application ou en paramètre de la solution.`, component: c.id });
      else add({ label: `« ${c.name} » lance « ${w.name} »`, status: 'ok', detail: `${calls.length} lancement${calls.length > 1 ? 's' : ''}, entrées obligatoires fournies.`, component: c.id });
    }
    for (const a of agents)
      add({
        label: `« ${c.name} » utilise « ${a.name} »`,
        status: (caps.agents ?? []).includes(a.ref_id!) ? 'ok' : 'warning',
        detail: (caps.agents ?? []).includes(a.ref_id!) ? 'Agent déclaré.' : "L'application ne déclare pas cet agent (il peut servir à un workflow).",
        component: c.id,
      });
  }

  // 3. Workflows : plan vérifié et simulation.
  for (const w of flows) {
    const row = getWorkflow(w.ref_id!);
    const version = w.pinned_version ?? row?.current_version ?? 0;
    const plan = workflowPlan(w.ref_id!, version);
    if (!row || !plan) continue;
    const v = verifyPlan(plan);
    if (!v.ok) {
      add({ label: `Plan de « ${w.name} »`, status: 'error', detail: `Le plan ne passe pas les contrôles : ${v.issues.filter((i) => i.severity === 'error').map((i) => i.message).slice(0, 3).join(' ; ')}`, component: w.id });
      continue;
    }
    const inputs = Object.fromEntries((plan.trigger.inputs ?? []).map((i) => [i.name, sampleValue(i, params)]));
    try {
      const runId = startRun(row, version, plan, user, { mode: 'simulation', inputs, origin: 'manual' });
      await waitForRun(runId);
      const r = getRun(runId);
      const ok = r?.status === 'success';
      add({
        label: `Simulation de « ${w.name} »`,
        status: ok ? 'ok' : 'warning',
        detail: ok ? `Exécution simulée réussie (aucune écriture), version ${version}.` : `Simulation ${r?.status ?? 'interrompue'}${r?.message ? ` : ${r.message}` : ''}. À rejouer avec de vraies données.`,
        component: w.id,
      });
    } catch (e) {
      add({ label: `Simulation de « ${w.name} »`, status: 'warning', detail: (e as Error).message, component: w.id });
    }
  }

  // 4. Agents : contrôles.
  for (const a of agents) {
    const passed = checksPassed(a.ref_id!);
    add({ label: `Contrôles de « ${a.name} »`, status: passed ? 'ok' : 'warning', detail: passed ? 'Cas d’essai et attaques passés.' : 'Contrôles non joués ou incomplets : lancez-les depuis la page de l’agent.', component: a.id });
  }

  const report: AssemblyReport = { at: new Date().toISOString(), ok: !checks.some((c) => c.status === 'error'), checks };
  run("UPDATE solutions SET tests = ?, updated_at = datetime('now') WHERE id = ?", [JSON.stringify(report), id]);
  const errors = checks.filter((c) => c.status === 'error').length;
  const warnings = checks.filter((c) => c.status === 'warning').length;
  event(
    id,
    report.ok ? 'tests' : 'signal',
    report.ok
      ? `Contrôles réussis (${checks.length} vérifications${warnings ? `, ${warnings} point${warnings > 1 ? 's' : ''} à surveiller` : ''}) : place à la recette, avant la mise en service.`
      : `Contrôles : ${errors} écart${errors > 1 ? 's' : ''} à corriger avant la recette.`,
  );
  return report;
}

/** Essais attendus (montée de version : on rejoue les essais avant de garder la nouvelle version). */
export async function assemble(id: string, user: User): Promise<AssemblyReport> {
  await pendingAssembly(id);
  let report: AssemblyReport | null = null;
  const p = runAssembly(id, user)
    .then((r) => {
      report = r;
    })
    .finally(() => jobs.delete(id));
  jobs.set(id, p);
  await p;
  return report!;
}

/** Raison pour laquelle un composant n'est plus utilisable, quelle que soit sa version épinglée. */
export function unusable(c: ComponentRow): string | null {
  if (c.kind === 'app') {
    const t = getTool(c.ref_id!);
    if (!t) return 'Application supprimée.';
    if (t.status === 'quarantined') return 'Application en quarantaine : la sécurité prime sur la version épinglée.';
    if (t.status === 'revoked') return 'Application retirée.';
    if (t.status === 'archived') return 'Application archivée.';
    return null;
  }
  if (c.kind === 'workflow') {
    const w = getWorkflow(c.ref_id!);
    if (!w) return 'Workflow supprimé.';
    return w.archived_at ? 'Workflow archivé.' : null;
  }
  const a = getAgent(c.ref_id!);
  if (!a) return 'Agent supprimé.';
  return a.archived ? 'Agent archivé.' : null;
}

// ------------------------------------------------------------------ Recette (décision 25)

export interface RecetteItem {
  id: string;
  label: string;
  /** Ce que le cahier du besoin attend. */
  detail: string;
  state: 'todo' | 'ok' | 'ko';
  remark: string;
}

interface Recette {
  /** Versions épinglées recettées : un composant qui change invalide la recette. */
  signature: string;
  items: RecetteItem[];
  at: string | null;
}

/** Sections du cahier qui donnent un point de recette, dans l'ordre où l'on vérifie. */
const RECETTE_SECTIONS: { key: BriefKey; label: string }[] = [
  { key: 'declencheur', label: 'Le déclenchement se passe comme prévu' },
  { key: 'resultats', label: 'Les résultats sont ceux attendus' },
  { key: 'regles', label: 'Les règles de gestion sont respectées' },
  { key: 'cas_particuliers', label: 'Les cas particuliers sont bien traités' },
  { key: 'acces', label: 'Chacun voit ce qu’il doit voir' },
];

function signature(list: ComponentRow[]): string {
  return list.map((c) => `${c.id}:${c.ref_id ?? ''}:${c.pinned_version ?? ''}`).join('|');
}

function freshRecette(s: SolutionRow, list: ComponentRow[]): Recette {
  const brief = json.parse<Brief | null>(s.brief, null);
  const items = RECETTE_SECTIONS.filter((x) => brief?.[x.key]?.text.trim()).map((x) => ({ id: x.key, label: x.label, detail: brief![x.key].text, state: 'todo' as const, remark: '' }));
  return { signature: signature(list), items, at: null };
}

/** Recette en cours : celle enregistrée si elle porte sur les versions épinglées actuelles, sinon une nouvelle. */
function currentRecette(s: SolutionRow, list: ComponentRow[]): Recette {
  const saved = json.parse<Recette | null>(s.recette, null);
  return saved && saved.signature === signature(list) ? saved : freshRecette(s, list);
}

/** Recette prête à être faite : composants prêts et contrôles sans écart bloquant. */
function recetteBlocker(s: SolutionRow, list: ComponentRow[]): string | null {
  if (list.some((c) => c.status !== 'ready')) return 'Tous les composants doivent être prêts.';
  const report = lastReport(s);
  if (!report) return "Les contrôles n'ont pas encore été faits.";
  if (!report.ok) return 'Les contrôles signalent des écarts à corriger.';
  return null;
}

export function recetteView(s: SolutionRow, list: ComponentRow[]) {
  const r = currentRecette(s, list);
  return {
    items: r.items,
    at: r.at,
    blocker: recetteBlocker(s, list),
    /** Tous les points validés : la mise en service est possible. */
    done: r.items.length > 0 && r.items.every((i) => i.state === 'ok'),
  };
}

/** L'utilisateur valide ou refuse un point de recette, après avoir utilisé la solution avec ses fichiers d'exemple. */
export function markRecette(id: string, user: User, itemId: string, state: 'ok' | 'ko' | 'todo', remark: string): void {
  const s = ownSolution(id, user);
  const list = components(s.id);
  const blocker = recetteBlocker(s, list);
  if (blocker) throw new UserError(blocker, 409);
  const r = currentRecette(s, list);
  const item = r.items.find((i) => i.id === itemId);
  if (!item) throw new UserError('Point de recette introuvable.', 404);
  if (state === 'ko' && remark.trim().length < 5) throw new UserError('Dites en une phrase ce qui ne va pas : cette remarque ouvrira une évolution.', 400);
  item.state = state;
  item.remark = remark.trim().slice(0, 1000);
  r.at = new Date().toISOString();
  run("UPDATE solutions SET recette = ?, updated_at = datetime('now') WHERE id = ?", [JSON.stringify(r), s.id]);
  if (state !== 'todo') event(s.id, 'recette', `Recette : « ${item.label} » ${state === 'ok' ? 'validé' : `refusé (${item.remark})`}.`);
  audit(user.id, 'solution.recette', 'solution', s.id, { item: itemId, state });
}

/**
 * Mise en service : contrôles sans écart bloquant ET recette entièrement validée (décision 25). La version de la
 * solution est créée automatiquement, avec la note de l'évolution s'il y en a une.
 */
export function publishSolution(id: string, user: User): number {
  const s = ownSolution(id, user);
  if (jobs.has(s.id)) throw new UserError('Les contrôles sont en cours.', 409);
  const list = components(s.id);
  const blocker = recetteBlocker(s, list);
  if (blocker) throw new UserError(blocker, 409);
  const recette = recetteView(s, list);
  if (!recette.done) throw new UserError('Faites la recette jusqu’au bout : chaque point doit être validé avant la mise en service.', 409, 'recette');
  const evolution = json.parse<{ status: string; summary: string } | null>(s.evolution, null);
  const comment = evolution?.status === 'running' ? `Évolution : ${evolution.summary || 'besoin mis à jour'}` : s.current_version ? 'Remise en service' : 'Mise en service';
  const version = snapshot(s.id, user, comment);
  run("UPDATE solutions SET status = 'active', evolution = NULL, updated_at = datetime('now') WHERE id = ?", [s.id]);
  event(s.id, 'active', `Solution en service (version ${version}).`);
  audit(user.id, 'solution.publish', 'solution', s.id, { version });
  return version;
}

registerAfterBuild((id, user) => {
  const s = getSolution(id);
  if (s && !jobs.has(id)) {
    const p = runAssembly(id, user)
      .then(() => undefined)
      .catch((e) => event(id, 'failed', `Les contrôles se sont interrompus : ${(e as Error).message}`))
      .finally(() => jobs.delete(id));
    jobs.set(id, p);
  }
});

registerAssemblyState(assemblyRunning);
registerRecetteView(recetteView);
