/**
 * Pilotage d'une solution par son architecte (ADR-004, lot 4).
 *
 * En mode piloté, l'architecte lance les fabriques dans l'ordre et fait avancer leurs conversations à la place de
 * l'utilisateur : il valide les reformulations et les scénarios, répond aux questions à partir du cahier du besoin et
 * du contrat de la solution, et publie en privé les applications prêtes. Il ne remonte à l'utilisateur que les écarts au
 * contrat, les nouvelles hypothèses, les droits, les données sensibles et les coûts hors enveloppe : le composant
 * concerné attend alors son arbitrage, les autres continuent.
 *
 * L'utilisateur peut « reprendre la main » à tout moment : le pilotage s'arrête, les conversations restent les siennes.
 */
import { z } from 'zod';
import { audit } from '../core/audit.ts';
import type { User } from '../core/auth.ts';
import { all, json, one, run } from '../core/db.ts';
import { renderPrompt } from '../core/promptTemplates.ts';
import { callLlm, providerForUser } from '../llm/gateway.ts';
import type { LlmRequest } from '../llm/types.ts';
import { answerQuestions, confirmPlan, parseJsonObject, pendingJob, publish, UserError } from '../pipeline/orchestrator.ts';
import { BRIEF_SECTIONS, type Brief } from '../pipeline/triage.ts';
import { confirmProposal, listMessages as agentMessages, pendingAgentAssistant, sendDraftMessage } from '../studio/assistant.ts';
import { confirmScenario, listMessages as flowMessages, pendingAssistant, sendAssistantMessage } from '../workflows/assistant.ts';
import { blockedBy, buildComponent, components, costs, event, getSolution, ownSolution, syncComponents, type Architecture, type ComponentRow, type SolutionRow } from './solutions.ts';

export type EscalationReason = 'contrat' | 'hypothese' | 'droits' | 'donnees_sensibles' | 'cout' | 'fabrique';

export interface Escalation {
  /** Ce que l'utilisateur doit trancher. */
  items: { id: string; question: string; reason: EscalationReason; why: string }[];
  at: string;
}

const REASON_LABEL: Record<EscalationReason, string> = {
  contrat: 'écart au contrat de la solution',
  hypothese: 'hypothèse nouvelle',
  droits: 'droits',
  donnees_sensibles: 'données sensibles',
  cout: 'coût',
  fabrique: 'la fabrique attend votre décision',
};

/** Questions d'une fabrique, sous une forme commune. */
export interface Question {
  id: string;
  question: string;
  choices: string[];
}

const jobs = new Map<string, Promise<void>>();

/** Promesse du pilotage en cours (tests, arrêt propre). */
export function pendingPilot(id: string): Promise<void> {
  return jobs.get(id) ?? Promise.resolve();
}

function owner(s: SolutionRow): User {
  return one<User>('SELECT id, username, display_name, role, active FROM users WHERE id = ?', [s.owner_id])!;
}

// ------------------------------------------------------------------ Commandes

/** Confie la fabrication à l'architecte, avec une enveloppe (facultative) pour la fabrication. */
export function startPilot(id: string, user: User, budgetUsd: number | null): void {
  const s = ownSolution(id, user);
  if (budgetUsd !== null && !(budgetUsd > 0 && budgetUsd < 10000)) throw new UserError('Enveloppe invalide.', 400);
  run("UPDATE solutions SET piloted = 1, budget_usd = ?, updated_at = datetime('now') WHERE id = ?", [budgetUsd, s.id]);
  event(s.id, 'pilot', `Fabrication confiée à l'architecte${budgetUsd !== null ? `, dans une enveloppe de ${budgetUsd.toFixed(2)} $` : ''}. Il vous remontera ce qui doit être tranché.`);
  audit(user.id, 'solution.pilot', 'solution', s.id, { budgetUsd });
  launch(s.id);
}

/** « Reprendre la main » : le pilotage s'arrête, chaque conversation se poursuit avec l'utilisateur. */
export function stopPilot(id: string, user: User): void {
  const s = ownSolution(id, user);
  if (!s.piloted) return;
  run("UPDATE solutions SET piloted = 0, updated_at = datetime('now') WHERE id = ?", [s.id]);
  event(s.id, 'pilot', "Vous avez repris la main : l'architecte ne fait plus avancer les fabriques.");
  audit(user.id, 'solution.pilot.stop', 'solution', s.id, {});
}

/**
 * Arbitrage de l'utilisateur sur ce que l'architecte a remonté : sa réponse est transmise à la fabrique, comme une
 * réponse aux questions, et le pilotage reprend.
 */
export function arbitrate(id: string, componentId: number, user: User, answer: string): void {
  const s = ownSolution(id, user);
  const c = components(s.id).find((x) => x.id === componentId);
  if (!c?.escalation) throw new UserError('Rien à arbitrer pour ce composant.', 409);
  const text = answer.trim();
  if (text.length < 2) throw new UserError('Votre réponse est vide.', 400);
  const esc = json.parse<Escalation | null>(c.escalation, null);
  run('UPDATE solution_components SET escalation = NULL WHERE id = ?', [c.id]);
  event(s.id, 'arbitrage', `Vous avez tranché pour « ${c.name} » : ${text.slice(0, 300)}`);
  audit(user.id, 'solution.arbitrate', 'solution', s.id, { component: c.id });
  // Questions de la fabrique en attente : la réponse de l'utilisateur leur est transmise (les autres réponses de
  // l'architecte suivront au prochain tour du pilotage).
  const questions = (esc?.items ?? []).filter((i) => i.reason !== 'fabrique' && i.reason !== 'cout');
  if (questions.length) forward(c, user, Object.fromEntries(questions.map((q) => [q.id, text])), pendingQuestions(c) ?? []);
  else if (esc?.items.some((i) => i.reason === 'cout')) {
    const v = Number(text.replace(',', '.').match(/\d+(\.\d+)?/)?.[0]);
    if (v > 0) run('UPDATE solutions SET budget_usd = ? WHERE id = ?', [v, s.id]);
  }
  if (s.piloted) launch(s.id);
}

/** Relance le pilotage (au démarrage du serveur, ou après un arbitrage). */
export function launch(id: string): void {
  if (jobs.has(id)) return;
  const p = loop(id)
    .catch((e) => {
      event(id, 'failed', `Le pilotage s'est interrompu : ${(e as Error).message}`);
    })
    .finally(() => jobs.delete(id));
  jobs.set(id, p);
}

export function recoverPilots(): number {
  const rows = all<{ id: string }>("SELECT id FROM solutions WHERE piloted = 1 AND status <> 'dissolved'");
  rows.forEach((r) => launch(r.id));
  return rows.length;
}

// ------------------------------------------------------------------ Boucle

function pendingOf(c: ComponentRow): Promise<void> {
  if (!c.draft_id) return Promise.resolve();
  if (c.kind === 'app') return pendingJob(c.draft_id);
  if (c.kind === 'workflow') return pendingAssistant(c.draft_id);
  return pendingAgentAssistant(c.draft_id);
}

function overBudget(s: SolutionRow): { spent: number; budget: number } | null {
  if (s.budget_usd === null) return null;
  const spent = costs(s, components(s.id)).buildUsd;
  return spent >= s.budget_usd ? { spent, budget: s.budget_usd } : null;
}

async function loop(id: string): Promise<void> {
  let idle = 0;
  for (let turn = 0; turn < 60; turn++) {
    const s = getSolution(id);
    if (!s || !s.piloted || s.status === 'dissolved') return;
    const user = owner(s);
    const budget = overBudget(s);
    if (budget) {
      run("UPDATE solutions SET piloted = 0 WHERE id = ?", [s.id]);
      event(s.id, 'escalation', `Enveloppe atteinte (${budget.spent.toFixed(2)} $ sur ${budget.budget.toFixed(2)} $) : l'architecte s'arrête. Relevez l'enveloppe pour qu'il reprenne, ou poursuivez vous-même.`);
      return;
    }
    const list = syncComponents(s.id);
    if (list.every((c) => c.status === 'ready')) {
      run("UPDATE solutions SET piloted = 0, status = CASE WHEN status = 'building' THEN 'testing' ELSE status END WHERE id = ?", [s.id]);
      event(s.id, 'pilot', 'Tous les composants sont prêts : place aux contrôles, puis à la recette.');
      afterBuild(s.id, user);
      return;
    }
    let acted = false;
    const waits: Promise<void>[] = [];
    for (const c of list) {
      if (c.status === 'ready' || c.escalation) continue;
      if (c.status === 'planned' || c.status === 'failed') {
        if (blockedBy(list, c).length) continue;
        if (c.status === 'failed' && c.draft_id) {
          escalate(s, c, [{ id: 'fabrique', question: c.note ?? 'La fabrication n’a pas abouti.', reason: 'fabrique', why: `La fabrication de « ${c.name} » n'a pas abouti : relancez-la ou reprenez la main.` }]);
          continue;
        }
        const built = buildComponent(s.id, c.id, user);
        waits.push(pendingOf(built));
        acted = true;
        continue;
      }
      if (c.status === 'building') {
        waits.push(pendingOf(c));
        continue;
      }
      if (await advance(s, c, user)) {
        acted = true;
        waits.push(pendingOf(getComponent(c.id)));
      }
    }
    await Promise.all(waits);
    if (acted || waits.length) idle = 0;
    else if (++idle >= 2) return; // plus rien à faire seul : les arbitrages attendent l'utilisateur
  }
}

function getComponent(id: number): ComponentRow {
  return one<ComponentRow>('SELECT * FROM solution_components WHERE id = ?', [id])!;
}

/** Branché par les essais d'assemblage (lot 5) : lancés quand tous les composants sont prêts. */
let afterBuild: (id: string, user: User) => void = () => {};
export function registerAfterBuild(f: typeof afterBuild) {
  afterBuild = f;
}

function escalate(s: SolutionRow, c: ComponentRow, items: Escalation['items']): void {
  const esc: Escalation = { items, at: new Date().toISOString() };
  run("UPDATE solution_components SET escalation = ?, status = CASE WHEN status = 'ready' THEN status ELSE 'waiting' END WHERE id = ?", [JSON.stringify(esc), c.id]);
  event(s.id, 'escalation', `À trancher pour « ${c.name} » (${[...new Set(items.map((i) => REASON_LABEL[i.reason]))].join(', ')}) : ${items.map((i) => i.why).join(' ')}`, { component: c.id });
}

/** Questions en attente dans la fabrique du composant, s'il y en a. */
function pendingQuestions(c: ComponentRow): Question[] | null {
  if (!c.draft_id) return null;
  const norm = (list: { id?: string; question: string; choices?: string[] }[]) => list.map((q, i) => ({ id: q.id ?? `q${i + 1}`, question: q.question, choices: q.choices ?? [] }));
  if (c.kind === 'app') {
    const s = one<{ status: string; questions: string | null }>('SELECT status, questions FROM gen_sessions WHERE id = ?', [c.draft_id]);
    return s?.status === 'questions' ? norm(json.parse(s.questions, [])) : null;
  }
  const last = (c.kind === 'workflow' ? flowMessages(c.draft_id).filter((m) => m.kind !== 'event') : agentMessages(c.draft_id)).at(-1);
  if (last?.role !== 'assistant' || last.kind !== 'questions') return null;
  return norm(((last.data?.questions as { id?: string; question: string; choices?: string[] }[]) ?? []));
}

/** Transmet des réponses à la fabrique, dans sa forme : réponses par question (outil) ou message (workflow, agent). */
function forward(c: ComponentRow, user: User, answers: Record<string, string>, questions: Question[]): void {
  if (!c.draft_id) return;
  if (c.kind === 'app') {
    answerQuestions(c.draft_id, user, answers);
    return;
  }
  const text = questions.length
    ? questions.map((q) => `${q.question} → ${answers[q.id] ?? '(pas de préférence)'}`).join('\n')
    : Object.values(answers).join('\n');
  if (c.kind === 'workflow') sendAssistantMessage(c.draft_id, user, text);
  else sendDraftMessage(c.draft_id, user, text);
}

/** Fait avancer une fabrique qui attend : vrai si l'architecte a agi. */
async function advance(s: SolutionRow, c: ComponentRow, user: User): Promise<boolean> {
  if (!c.draft_id) return false;
  const questions = pendingQuestions(c);
  if (questions?.length) {
    let reply: Awaited<ReturnType<typeof architect>>;
    try {
      reply = await architect(s, c, questions, user);
    } catch (e) {
      escalate(s, c, questions.map((q) => ({ ...q, reason: 'fabrique' as const, why: `L'architecte n'a pas pu répondre (${(e as Error).message}) : répondez à sa place.` })));
      return false;
    }
    if (reply.escalate.length) {
      escalate(s, c, reply.escalate);
      return false;
    }
    event(s.id, 'architect', `L'architecte a répondu à ${questions.length} question${questions.length > 1 ? 's' : ''} pour « ${c.name} ».`, { component: c.id, answers: reply.answers });
    forward(c, user, reply.answers, questions);
    return true;
  }
  if (c.kind === 'app') {
    const st = one<{ status: string; plan: string | null }>('SELECT status, plan FROM gen_sessions WHERE id = ?', [c.draft_id])?.status;
    if (st === 'plan') {
      confirmPlan(c.draft_id, user);
      event(s.id, 'architect', `L'architecte a validé la reformulation de « ${c.name} » : fabrication.`, { component: c.id });
      return true;
    }
    if (st === 'ready') {
      publish(c.draft_id, user, { name: c.name, description: c.role, visibility: 'private', previewConfirmed: true });
      event(s.id, 'architect', `L'architecte a publié « ${c.name} » (privée : on partage la solution entière).`, { component: c.id });
      return true;
    }
    escalate(s, c, [{ id: 'fabrique', question: c.note ?? st ?? '', reason: 'fabrique', why: `La demande « ${c.name} » attend une décision (${c.note ?? st}) : ouvrez-la.` }]);
    return false;
  }
  if (c.kind === 'workflow') {
    const last = flowMessages(c.draft_id).filter((m) => m.kind !== 'event').at(-1);
    if (last?.role === 'assistant' && last.kind === 'scenario') {
      confirmScenario(c.draft_id, user);
      event(s.id, 'architect', `L'architecte a validé le scénario du workflow « ${c.name} » : construction du plan.`, { component: c.id });
      return true;
    }
    escalate(s, c, [{ id: 'fabrique', question: last?.text ?? '', reason: 'fabrique', why: `Le workflow « ${c.name} » attend une décision : ${(last?.text ?? '').slice(0, 200)}` }]);
    return false;
  }
  const last = agentMessages(c.draft_id).at(-1);
  if (last?.role === 'assistant' && last.kind === 'proposal') {
    confirmProposal(c.draft_id, user);
    event(s.id, 'architect', `L'architecte a validé la fiche de l'agent « ${c.name} » : création.`, { component: c.id });
    return true;
  }
  escalate(s, c, [{ id: 'fabrique', question: last?.text ?? '', reason: 'fabrique', why: `La conception de l'agent « ${c.name} » attend une décision : ${(last?.text ?? '').slice(0, 200)}` }]);
  return false;
}

// ------------------------------------------------------------------ Architecte (IA)

const ArchitectReply = z.object({
  answers: z.array(z.object({ id: z.string(), answer: z.string() })).default([]),
  escalate: z
    .array(z.object({ id: z.string(), reason: z.enum(['contrat', 'hypothese', 'droits', 'donnees_sensibles', 'cout']).catch('hypothese'), why: z.string() }))
    .default([]),
});

function briefLines(brief: Brief | null): string {
  if (!brief) return '(pas de cahier)';
  return BRIEF_SECTIONS.map((b) => `- ${b.label} (${brief[b.key]?.state ?? 'a_preciser'}) : ${brief[b.key]?.text || '—'}`).join('\n');
}

/** Demande à l'architecte (exportée pour les tests de référence des prompts). */
export function architectRequest(
  s: Pick<SolutionRow, 'architecture' | 'brief' | 'description'>,
  c: Pick<ComponentRow, 'kind' | 'name' | 'role'>,
  questions: Question[],
): LlmRequest {
  const a = json.parse<Architecture | null>(s.architecture, null);
  const kind = c.kind === 'app' ? 'Application' : c.kind === 'workflow' ? 'Workflow' : 'Agent IA';
  const vars = {
    cahier: briefLines(json.parse<Brief | null>(s.brief, null)),
    solution: a?.summary || a?.scenario || s.description,
    echanges: a?.exchanges || '—',
    composant: `${kind} « ${c.name} »`,
    role: c.role || '—',
    questions: questions.map((q) => `- [${q.id}] ${q.question}${q.choices.length ? ` (choix : ${q.choices.join(' | ')})` : ''}`).join('\n'),
  };
  return { purpose: 'architect', system: renderPrompt('conception.architecte', 'system', {}), messages: [{ role: 'user', content: renderPrompt('conception.architecte', 'user', vars) }], json: true, maxOutputTokens: 2000 };
}

async function architect(s: SolutionRow, c: ComponentRow, questions: Question[], user: User) {
  const provider = await providerForUser(user.id, 'analysis');
  const res = await callLlm(provider, architectRequest(s, c, questions), undefined, user.id, undefined, undefined, s.id);
  const reply = ArchitectReply.parse(parseJsonObject(res.text));
  const byId = new Map(questions.map((q) => [q.id, q]));
  const answers = Object.fromEntries(reply.answers.filter((x) => byId.has(x.id)).map((x) => [x.id, x.answer.slice(0, 500)]));
  const escalated = reply.escalate.filter((x) => byId.has(x.id)).map((x) => ({ id: x.id, question: byId.get(x.id)!.question, reason: x.reason, why: x.why.slice(0, 400) }));
  // Une question sans réponse ni remontée est remontée : rien n'est supposé en silence.
  for (const q of questions) if (!(q.id in answers) && !escalated.some((e) => e.id === q.id)) escalated.push({ id: q.id, question: q.question, reason: 'hypothese', why: `Sans réponse de l'architecte : ${q.question}` });
  return { answers, escalate: escalated };
}

// ------------------------------------------------------------------ Vues

/** Solution qui pilote cette conversation de fabrique (bandeau « piloté par l'architecte »). */
export function pilotOf(kind: 'app' | 'workflow' | 'agent', draftId: string, user: User) {
  const r = one<{ id: string; name: string; piloted: number; owner_id: number }>(
    `SELECT s.id, s.name, s.piloted, s.owner_id FROM solution_components c JOIN solutions s ON s.id = c.solution_id
      WHERE c.kind = ? AND c.draft_id = ? AND s.status <> 'dissolved' LIMIT 1`,
    [kind, draftId],
  );
  if (!r || (r.owner_id !== user.id && user.role !== 'admin')) return null;
  return { solutionId: r.id, name: r.name, piloted: Boolean(r.piloted) };
}

/** Arbitrages en attente, pour les avis de l'utilisateur. */
export function pilotAlerts(user: User) {
  return all<{ solution_id: string; name: string; component: string; escalation: string; cid: number }>(
    `SELECT s.id AS solution_id, s.name, c.name AS component, c.escalation, c.id AS cid FROM solution_components c JOIN solutions s ON s.id = c.solution_id
      WHERE s.owner_id = ? AND s.status <> 'dissolved' AND c.escalation IS NOT NULL ORDER BY c.id`,
    [user.id],
  ).map((r) => {
    const e = json.parse<Escalation | null>(r.escalation, null);
    return { key: `${r.cid}:${e?.at ?? ''}`, solutionId: r.solution_id, name: r.name, component: r.component, why: e?.items.map((i) => i.why).join(' ') ?? '', at: e?.at ?? '' };
  });
}

export { REASON_LABEL };
