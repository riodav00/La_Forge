/**
 * Vie d'une solution en service (ADR-004, lot 6).
 *
 * - Signaux de production → diagnostic SANS IA : exécutions en échec lancées depuis les applications de la solution,
 *   erreurs des applications, composants devenus indisponibles, versions plus récentes, contrôles d'agents.
 *   Les nouveaux échecs font l'objet d'un avis à son concepteur.
 * - Analyse par l'IA seulement sur demande, avec son coût estimé affiché avant : elle explique et propose, rien ne change
 *   sans l'accord de l'utilisateur.
 * - Montée de version d'un composant épinglé : analyse d'impact sans IA, puis on rejoue les essais d'assemblage ; en cas
 *   d'écart, l'ancienne version reste épinglée.
 * - Adoption : qui utilise la solution (applications ouvertes, exécutions, conversations).
 */
import { z } from 'zod';
import { audit } from '../core/audit.ts';
import type { User } from '../core/auth.ts';
import { extractCapabilities } from '../core/capabilities.ts';
import { all, json, one, run } from '../core/db.ts';
import { renderPrompt } from '../core/promptTemplates.ts';
import { toolErrorSummary } from '../core/toolErrors.ts';
import { callLlm, providerForUser } from '../llm/gateway.ts';
import type { LlmRequest } from '../llm/types.ts';
import { parseJsonObject, UserError } from '../pipeline/orchestrator.ts';
import { BRIEF_SECTIONS, type Brief } from '../pipeline/triage.ts';
import { checksPassed } from '../studio/checks.ts';
import { agentImpact } from '../studio/impact.ts';
import { agentSpec, getAgent } from '../studio/store.ts';
import { workflowPlan } from '../workflows/store.ts';
import { verifyPlan } from '../workflows/verify.ts';
import { assemble, unusable } from './assembly.ts';
import { components, event, ownSolution, snapshot, visibleSolution, type Architecture, type ComponentRow, type SolutionRow } from './solutions.ts';

export type Severity = 'error' | 'warning' | 'info';

export interface Finding {
  severity: Severity;
  text: string;
  component?: number;
  /** Ce que l'utilisateur peut faire, sans IA. */
  hint?: string;
}

const KIND: Record<ComponentRow['kind'], string> = { app: 'Application', workflow: 'Workflow', agent: 'Agent IA' };
const FAILED = "('failure', 'error', 'timeout')";
const DAYS = 7;

function apps(list: ComponentRow[]): string[] {
  return list.filter((c) => c.kind === 'app' && c.ref_id).map((c) => c.ref_id!);
}

function currentVersion(c: ComponentRow): number | null {
  if (!c.ref_id) return null;
  if (c.kind === 'app') return one<{ v: number }>('SELECT current_version AS v FROM tools WHERE id = ?', [c.ref_id])?.v ?? null;
  if (c.kind === 'agent') return getAgent(c.ref_id)?.current_version ?? null;
  return one<{ v: number }>('SELECT current_version AS v FROM workflows WHERE id = ?', [c.ref_id])?.v ?? null;
}

// ------------------------------------------------------------------ Diagnostic sans IA

export function diagnosis(s: SolutionRow, list: ComponentRow[] = components(s.id)): Finding[] {
  const out: Finding[] = [];
  for (const c of list) {
    if (c.status !== 'ready' || !c.ref_id) continue;
    const problem = unusable(c);
    if (problem) out.push({ severity: 'error', text: `${KIND[c.kind]} « ${c.name} » : ${problem}`, component: c.id, hint: 'Remplacez le composant, ou attendez la levée de la quarantaine.' });
  }
  // Exécutions en échec lancées depuis les applications de la solution, par workflow et étape.
  const ids = apps(list);
  if (ids.length) {
    const rows = all<{ workflow_id: string; name: string; failed_step: string | null; n: number; people: number; message: string | null; last: string }>(
      `SELECT r.workflow_id, w.name, r.failed_step, COUNT(*) AS n, COUNT(DISTINCT r.user_id) AS people, MAX(r.message) AS message, MAX(r.started_at) AS last
         FROM workflow_runs r JOIN workflows w ON w.id = r.workflow_id
        WHERE r.origin = 'app' AND r.mode = 'real' AND r.status IN ${FAILED} AND r.tool_id IN (${ids.map(() => '?').join(',')}) AND r.started_at > datetime('now', '-${DAYS} days')
        GROUP BY r.workflow_id, r.failed_step ORDER BY n DESC`,
      ids,
    );
    for (const r of rows) {
      const total = one<{ n: number }>(`SELECT COUNT(*) AS n FROM workflow_runs WHERE workflow_id = ? AND origin = 'app' AND mode = 'real' AND started_at > datetime('now', '-${DAYS} days')`, [r.workflow_id])!.n;
      const c = list.find((x) => x.kind === 'workflow' && x.ref_id === r.workflow_id);
      out.push({
        severity: r.n * 2 >= total ? 'error' : 'warning',
        text: `« ${r.name} » : ${r.n} exécution${r.n > 1 ? 's' : ''} en échec sur ${total} en ${DAYS} jours (${r.people} personne${r.people > 1 ? 's' : ''})${r.failed_step ? `, à l'étape « ${r.failed_step} »` : ''}${r.message ? ` : ${r.message.slice(0, 200)}` : ''}.`,
        component: c?.id,
        hint: /emplacement|dossier/i.test(r.message ?? '') ? 'Les personnes concernées doivent relier leur dossier dans le volet de l’application.' : 'Ouvrez l’exécution en échec depuis la page du workflow.',
      });
    }
  }
  // Erreurs des applications (version épinglée).
  for (const c of list.filter((x) => x.kind === 'app' && x.ref_id && x.pinned_version)) {
    const e = toolErrorSummary(c.ref_id!, c.pinned_version!);
    if (e.total) out.push({ severity: 'warning', text: `« ${c.name} » : ${e.total} erreur${e.total > 1 ? 's' : ''} chez ${e.people} personne${e.people > 1 ? 's' : ''}${e.groups[0] ? ` (la plus récente : ${e.groups[0].plain})` : ''}.`, component: c.id, hint: 'La page de l’application propose une correction à partir de ces erreurs.' });
  }
  // Versions plus récentes (montée de version possible) et contrôles d'agents.
  for (const c of list) {
    const cur = currentVersion(c);
    if (c.pinned_version !== null && cur !== null && cur > c.pinned_version)
      out.push({ severity: 'info', text: `${KIND[c.kind]} « ${c.name} » : version ${cur} disponible (épinglée : ${c.pinned_version}).`, component: c.id, hint: 'Analysez l’impact de la montée de version.' });
    if (c.kind === 'agent' && c.ref_id && !checksPassed(c.ref_id)) out.push({ severity: 'info', text: `Agent « ${c.name} » : contrôles non joués ou incomplets.`, component: c.id });
  }
  return out;
}

/** Avis de production : nouveaux échecs des solutions en service de l'utilisateur (clé : dernière exécution en échec). */
export function signalAlerts(user: User) {
  const list = all<{ id: string; name: string }>("SELECT id, name FROM solutions WHERE owner_id = ? AND status = 'active'", [user.id]);
  const out: { key: string; kind: 'signal'; solutionId: string; name: string; component: string; why: string; at: string }[] = [];
  for (const s of list) {
    const ids = apps(components(s.id));
    if (!ids.length) continue;
    const r = one<{ id: number; name: string; n: number; at: string }>(
      `SELECT MAX(r.id) AS id, w.name, COUNT(*) AS n, MAX(r.started_at) AS at FROM workflow_runs r JOIN workflows w ON w.id = r.workflow_id
        WHERE r.origin = 'app' AND r.mode = 'real' AND r.status IN ${FAILED} AND r.tool_id IN (${ids.map(() => '?').join(',')}) AND r.started_at > datetime('now', '-1 days')`,
      ids,
    );
    if (r?.id) out.push({ key: `sig:${s.id}:${r.id}`, kind: 'signal', solutionId: s.id, name: s.name, component: r.name, why: `${r.n} exécution${r.n > 1 ? 's' : ''} en échec depuis hier. Diagnostic dans l’onglet « Vie ».`, at: r.at });
  }
  return out;
}

// ------------------------------------------------------------------ Adoption

export function adoption(s: SolutionRow, list: ComponentRow[] = components(s.id)) {
  const shared = one<{ n: number }>('SELECT COUNT(*) AS n FROM solution_shares WHERE solution_id = ?', [s.id])!.n;
  const people = new Set<number>();
  const rows = list.map((c) => {
    if (!c.ref_id) return { component: c.id, name: c.name, kind: c.kind, users: 0, uses: 0 };
    let r: { user_id: number }[] = [];
    let uses = 0;
    if (c.kind === 'app') {
      r = all('SELECT user_id FROM tool_contexts WHERE tool_id = ?', [c.ref_id]);
      uses = r.length;
    } else if (c.kind === 'workflow') {
      r = all(`SELECT DISTINCT user_id FROM workflow_runs WHERE workflow_id = ? AND mode = 'real' AND user_id IS NOT NULL AND started_at > datetime('now', '-30 days')`, [c.ref_id]);
      uses = one<{ n: number }>(`SELECT COUNT(*) AS n FROM workflow_runs WHERE workflow_id = ? AND mode = 'real' AND started_at > datetime('now', '-30 days')`, [c.ref_id])!.n;
    } else {
      r = all(`SELECT DISTINCT user_id FROM agent_conversations WHERE agent_id = ? AND channel <> 'studio' AND created_at > datetime('now', '-30 days')`, [c.ref_id]);
      uses = one<{ n: number }>(`SELECT COUNT(*) AS n FROM agent_conversations WHERE agent_id = ? AND channel <> 'studio' AND created_at > datetime('now', '-30 days')`, [c.ref_id])!.n;
    }
    r.forEach((x) => people.add(x.user_id));
    return { component: c.id, name: c.name, kind: c.kind, users: r.length, uses };
  });
  return { sharedWith: shared, activeUsers: people.size, components: rows };
}

// ------------------------------------------------------------------ Analyse par l'IA (sur demande)

const AnalysisReply = z.object({
  summary: z.string().default(''),
  causes: z.array(z.string()).default([]),
  actions: z.array(z.object({ title: z.string(), detail: z.string().default(''), component: z.string().default('') })).default([]),
});

export function analysisRequest(s: Pick<SolutionRow, 'name' | 'description' | 'brief' | 'architecture'>, list: Pick<ComponentRow, 'kind' | 'name' | 'role' | 'pinned_version'>[], findings: Finding[]): LlmRequest {
  const brief = json.parse<Brief | null>(s.brief, null);
  const a = json.parse<Architecture | null>(s.architecture, null);
  const vars = {
    solution: `${s.name} : ${a?.summary || s.description}`,
    cahier: brief ? BRIEF_SECTIONS.map((b) => `- ${b.label} : ${brief[b.key]?.text || '—'}`).join('\n') : '(pas de cahier)',
    composants: list.map((c) => `- ${KIND[c.kind]} « ${c.name} » (version épinglée ${c.pinned_version ?? '—'}) : ${c.role || '—'}`).join('\n'),
    diagnostic: findings.length ? findings.map((f) => `- [${f.severity}] ${f.text}`).join('\n') : '- [info] Aucun signal.',
  };
  return { purpose: 'architect', system: renderPrompt('conception.diagnostic', 'system', {}), messages: [{ role: 'user', content: renderPrompt('conception.diagnostic', 'user', vars) }], json: true, maxOutputTokens: 1500 };
}

/** Coût estimé de l'analyse, affiché avant de la lancer (Tokens ≈ caractères / 4). */
export async function analysisEstimate(id: string, user: User) {
  const s = ownSolution(id, user);
  const list = components(s.id);
  const req = analysisRequest(s, list, diagnosis(s, list));
  const provider = await providerForUser(user.id, 'analysis');
  const input = Math.ceil((req.system.length + req.messages[0].content.length) / 4);
  const output = 800;
  const p = one<{ i: number; o: number }>('SELECT input_per_token AS i, output_per_token AS o FROM model_prices WHERE model = ?', [provider.model]);
  return { model: provider.model, tokens: input + output, usd: p ? input * p.i + output * p.o : null };
}

export async function analyze(id: string, user: User) {
  const s = ownSolution(id, user);
  const list = components(s.id);
  const findings = diagnosis(s, list);
  const provider = await providerForUser(user.id, 'analysis');
  const res = await callLlm(provider, analysisRequest(s, list, findings), undefined, user.id, undefined, undefined, s.id);
  let reply: z.infer<typeof AnalysisReply>;
  try {
    reply = AnalysisReply.parse(parseJsonObject(res.text));
  } catch {
    throw new UserError("L'analyse a répondu dans un format inattendu. Relancez-la.");
  }
  const cost = res.usage?.costUsd ?? null;
  event(s.id, 'analysis', `Analyse par l'IA : ${reply.summary}`, { ...reply, cost });
  audit(user.id, 'solution.analysis', 'solution', s.id, { findings: findings.length });
  return { ...reply, cost };
}

/** Dernière analyse demandée (onglet « Vie »). */
export function lastAnalysis(solutionId: string) {
  const e = one<{ at: string; data: string | null }>("SELECT at, data FROM solution_events WHERE solution_id = ? AND kind = 'analysis' ORDER BY id DESC LIMIT 1", [solutionId]);
  return e ? { at: e.at, ...json.parse<z.infer<typeof AnalysisReply> & { cost: number | null }>(e.data, { summary: '', causes: [], actions: [], cost: null }) } : null;
}

// ------------------------------------------------------------------ Montée de version

export interface UpgradeImpact {
  component: number;
  name: string;
  from: number;
  to: number;
  changes: string[];
  /** Quelque chose casserait dans la solution (les essais le confirmeront). */
  breaking: boolean;
}

export function upgradeImpact(id: string, componentId: number, user: User): UpgradeImpact {
  const s = visibleSolution(id, user);
  const list = components(s.id);
  const c = list.find((x) => x.id === componentId);
  if (!c?.ref_id || c.pinned_version === null) throw new UserError('Composant introuvable', 404);
  const to = currentVersion(c);
  if (to === null || to <= c.pinned_version) throw new UserError('Aucune version plus récente.', 409);
  const changes: string[] = [];
  let breaking = false;
  if (c.kind === 'workflow') {
    const before = workflowPlan(c.ref_id, c.pinned_version);
    const after = workflowPlan(c.ref_id, to);
    if (!after || !verifyPlan(after).ok) {
      changes.push('La nouvelle version ne passe pas les contrôles du plan.');
      breaking = true;
    }
    const bIn = new Map((before?.trigger.inputs ?? []).map((i) => [i.name, i]));
    const aIn = new Map((after?.trigger.inputs ?? []).map((i) => [i.name, i]));
    for (const [n, i] of aIn) {
      if (!bIn.has(n)) {
        changes.push(`Nouvelle entrée « ${i.label} »${i.required && i.default === undefined ? ' obligatoire : les applications doivent la fournir' : ''}.`);
        if (i.required && i.default === undefined) breaking = true;
      } else if (i.required && !bIn.get(n)!.required && i.default === undefined) {
        changes.push(`L'entrée « ${i.label} » devient obligatoire.`);
        breaking = true;
      }
    }
    for (const [n, i] of bIn) if (!aIn.has(n)) changes.push(`Entrée retirée : « ${i.label} » (les valeurs données par les applications seront ignorées).`);
    const outs = (p: typeof before) => new Set((p?.steps ?? []).filter((x) => x.type === 'output').map((x) => (x as { label?: string }).label ?? ''));
    const bo = outs(before);
    const ao = outs(after);
    for (const l of bo) if (!ao.has(l)) changes.push(`Résultat retiré : « ${l} ».`);
    for (const l of ao) if (!bo.has(l)) changes.push(`Nouveau résultat : « ${l} ».`);
    const bl = (before?.locations ?? []).length;
    const al = (after?.locations ?? []).length;
    if (al > bl) changes.push(`${al - bl} nouvel${al - bl > 1 ? 's' : ''} emplacement${al - bl > 1 ? 's' : ''} de dossier à relier.`);
  } else if (c.kind === 'app') {
    const html = (v: number) => one<{ content: string }>('SELECT content FROM tool_versions WHERE tool_id = ? AND version = ?', [c.ref_id, v])?.content ?? '';
    const b = extractCapabilities(html(c.pinned_version)).capabilities;
    const a = extractCapabilities(html(to)).capabilities;
    for (const w of list.filter((x) => x.kind === 'workflow' && x.ref_id))
      if ((b.workflows ?? []).includes(w.ref_id!) && !(a.workflows ?? []).includes(w.ref_id!)) {
        changes.push(`La nouvelle version ne lance plus le workflow « ${w.name} ».`);
        breaking = true;
      }
    const added = (a.workflows ?? []).filter((w) => !(b.workflows ?? []).includes(w));
    if (added.length) changes.push(`Workflows lancés en plus : ${added.join(', ')}.`);
    if (!changes.length) changes.push('Mêmes échanges avec les autres composants (workflows et agents déclarés).');
  } else {
    const impact = agentImpact(c.ref_id, agentSpec(c.ref_id, c.pinned_version), agentSpec(c.ref_id, to));
    if (impact.shape) {
      if (impact.shape.removed.length) changes.push(`Champs de réponse retirés : ${impact.shape.removed.join(', ')}.`);
      if (impact.shape.retyped.length) changes.push(`Champs de réponse modifiés : ${impact.shape.retyped.map((r) => `${r.path} (${r.from} → ${r.to})`).join(', ')}.`);
      if (impact.shape.added.length) changes.push(`Nouveaux champs de réponse : ${impact.shape.added.join(', ')}.`);
    }
    if (impact.newAccess) changes.push('La nouvelle version a des accès en plus, hérités par ce qui l’utilise.');
    breaking = impact.breaking;
    if (!changes.length) changes.push('Même forme de réponse et mêmes accès.');
  }
  return { component: c.id, name: c.name, from: c.pinned_version, to, changes, breaking };
}

/**
 * Monte un composant à sa dernière version : on rejoue les essais d'assemblage ; en cas d'écart, l'ancienne version
 * reste épinglée. Une solution en service fige alors une nouvelle version.
 */
export async function upgrade(id: string, componentId: number, user: User) {
  const s = ownSolution(id, user);
  const impact = upgradeImpact(s.id, componentId, user);
  run('UPDATE solution_components SET pinned_version = ? WHERE id = ?', [impact.to, componentId]);
  const report = await assemble(s.id, user);
  if (!report.ok) {
    run('UPDATE solution_components SET pinned_version = ? WHERE id = ?', [impact.from, componentId]);
    event(s.id, 'signal', `Montée de « ${impact.name} » en version ${impact.to} annulée : les essais signalent des écarts. La version ${impact.from} reste épinglée.`);
    audit(user.id, 'solution.upgrade', 'solution', s.id, { component: componentId, to: impact.to, kept: false });
    return { upgraded: false, impact, report };
  }
  event(s.id, 'upgrade', `« ${impact.name} » passe en version ${impact.to} (essais d'assemblage réussis).`);
  audit(user.id, 'solution.upgrade', 'solution', s.id, { component: componentId, to: impact.to, kept: true });
  if (s.status === 'active') snapshot(s.id, user, `Montée de « ${impact.name} » en version ${impact.to}`);
  return { upgraded: true, impact, report };
}
