/**
 * Évolution d'une solution (ADR-004, décision 22).
 *
 * 1. L'utilisateur rouvre la conversation de conception de la solution (décision 21) et fait évoluer le cahier jusqu'à
 *    ce qu'il soit entièrement clair.
 * 2. « Faire évoluer la solution » : l'architecte (IA) compare les cahiers et dit quels composants fabriqués par la
 *    solution changent, et quoi pour chacun ; les composants réemployés ne sont jamais modifiés (signalés).
 * 3. L'utilisateur valide ce plan : les fabriques reprennent ces composants (nouvelle version), pilotées comme à la
 *    création ; puis contrôles, recette, et mise en service d'une nouvelle version de la solution.
 */
import { z } from 'zod';
import { audit } from '../core/audit.ts';
import type { User } from '../core/auth.ts';
import { json, one, run, tx } from '../core/db.ts';
import { renderPrompt } from '../core/promptTemplates.ts';
import { callLlm, providerForUser } from '../llm/gateway.ts';
import type { LlmRequest } from '../llm/types.ts';
import { parseJsonObject, UserError } from '../pipeline/orchestrator.ts';
import { BRIEF_SECTIONS, unclearSections, type Brief } from '../pipeline/triage.ts';
import { launch } from './pilot.ts';
import { components, event, ownSolution, snapshot, type Architecture, type ComponentRow, type SolutionRow } from './solutions.ts';

export interface Evolution {
  status: 'proposed' | 'running';
  summary: string;
  /** Cahier après l'évolution (repris de la conversation). */
  brief: Brief;
  changes: { componentId: number; name: string; kind: ComponentRow['kind']; change: string }[];
  /** Composants réemployés qui devraient changer : la solution ne les modifie pas. */
  blocked: { name: string; why: string }[];
  at: string;
  cost: number | null;
}

const KIND: Record<string, string> = { app: 'application', workflow: 'workflow', agent: 'agent IA' };

const Reply = z.object({
  summary: z.string().default(''),
  changes: z.array(z.object({ id: z.coerce.string(), change: z.string() })).default([]),
  blocked: z.array(z.object({ id: z.coerce.string(), why: z.string().default('') })).default([]),
});

function briefLines(b: Brief | null): string {
  if (!b) return '(pas de cahier)';
  return BRIEF_SECTIONS.map((s) => `- ${s.label} : ${b[s.key]?.text || '—'}`).join('\n');
}

/** Demande à l'architecte (exportée pour les tests de référence des prompts). */
export function evolutionRequest(s: Pick<SolutionRow, 'name' | 'description' | 'architecture'>, before: Brief | null, after: Brief, list: Pick<ComponentRow, 'id' | 'kind' | 'name' | 'role' | 'owned'>[]): LlmRequest {
  const a = json.parse<Architecture | null>(s.architecture, null);
  const vars = {
    solution: `${s.name} : ${a?.summary || s.description}${a?.exchanges ? ` (échanges : ${a.exchanges})` : ''}`,
    avant: briefLines(before),
    apres: briefLines(after),
    composants: list.map((c) => `- [${c.id}] ${KIND[c.kind]} « ${c.name} » (${c.owned ? 'fabriqué par la solution' : 'réemployé'}) : ${c.role || '—'}`).join('\n'),
  };
  return { purpose: 'architect', system: renderPrompt('conception.evolution', 'system', {}), messages: [{ role: 'user', content: renderPrompt('conception.evolution', 'user', vars) }], json: true, maxOutputTokens: 1500 };
}

export function evolutionOf(s: Pick<SolutionRow, 'evolution'>): Evolution | null {
  return json.parse<Evolution | null>(s.evolution, null);
}

/** Cahier de la conversation de conception rattachée à la solution. */
function conversationBrief(s: SolutionRow): Brief | null {
  if (!s.triage_id) return null;
  return json.parse<Brief | null>(one<{ brief: string | null }>('SELECT brief FROM triage_sessions WHERE id = ?', [s.triage_id])?.brief, null);
}

/** L'architecte propose le plan d'évolution d'après le nouveau cahier ; rien ne part sans l'accord de l'utilisateur. */
export async function proposeEvolution(id: string, user: User): Promise<Evolution> {
  const s = ownSolution(id, user);
  const current = evolutionOf(s);
  if (current?.status === 'running') throw new UserError('Une évolution est déjà en cours : attendez la mise en service.', 409);
  if (s.status === 'building') throw new UserError('La solution est en cours de fabrication : faites-la évoluer une fois mise en service, ou après les contrôles.', 409);
  const after = conversationBrief(s);
  if (!after) throw new UserError('Clarifiez d’abord le besoin dans la conversation de la solution.', 409);
  const unclear = unclearSections(after);
  if (unclear.length) throw new UserError(`Le cahier n'est pas encore clair : ${unclear.map((u) => u.label.toLowerCase()).join(', ')}.`, 409, 'brief');
  const before = json.parse<Brief | null>(s.brief, null);
  const list = components(s.id);
  const provider = await providerForUser(user.id, 'analysis');
  const res = await callLlm(provider, evolutionRequest(s, before, after, list), undefined, user.id, undefined, undefined, s.id);
  let reply: z.infer<typeof Reply>;
  try {
    reply = Reply.parse(parseJsonObject(res.text));
  } catch {
    throw new UserError("L'architecte a répondu dans un format inattendu. Relancez.", 502);
  }
  const byId = new Map(list.map((c) => [String(c.id), c]));
  const changes: Evolution['changes'] = [];
  const blocked: Evolution['blocked'] = [];
  for (const x of reply.changes) {
    const c = byId.get(x.id);
    if (!c || !x.change.trim()) continue;
    // Un composant réemployé n'est jamais modifié par la solution (décision 22) : il est signalé.
    if (!c.owned) blocked.push({ name: c.name, why: x.change.trim().slice(0, 500) });
    else if (!changes.some((y) => y.componentId === c.id)) changes.push({ componentId: c.id, name: c.name, kind: c.kind, change: x.change.trim().slice(0, 1000) });
  }
  for (const x of reply.blocked) {
    const c = byId.get(x.id);
    if (c && !blocked.some((b) => b.name === c.name)) blocked.push({ name: c.name, why: x.why.trim().slice(0, 500) });
  }
  const evolution: Evolution = { status: 'proposed', summary: reply.summary.trim().slice(0, 800), brief: after, changes, blocked, at: new Date().toISOString(), cost: res.usage?.costUsd ?? null };
  run("UPDATE solutions SET evolution = ?, updated_at = datetime('now') WHERE id = ?", [JSON.stringify(evolution), s.id]);
  event(s.id, 'evolution', `Évolution proposée par l'architecte : ${evolution.summary || 'le cahier du besoin change'} (${changes.length} composant${changes.length > 1 ? 's' : ''} à reprendre).`);
  audit(user.id, 'solution.evolution.propose', 'solution', s.id, { changes: changes.length, blocked: blocked.length });
  return evolution;
}

/**
 * L'utilisateur valide le plan : le cahier de la solution devient le nouveau, les composants touchés repartent en
 * fabrique (pilotée), les contrôles et la recette sont à refaire. Sans composant à reprendre, seul le cahier change.
 */
export function confirmEvolution(id: string, user: User): void {
  const s = ownSolution(id, user);
  const e = evolutionOf(s);
  if (e?.status !== 'proposed') throw new UserError("Aucune évolution à valider.", 409);
  if (!e.changes.length) {
    run("UPDATE solutions SET brief = ?, evolution = NULL, updated_at = datetime('now') WHERE id = ?", [JSON.stringify(e.brief), s.id]);
    event(s.id, 'evolution', 'Cahier du besoin mis à jour : aucun composant à reprendre.');
    if (s.status === 'active') snapshot(s.id, user, `Besoin mis à jour : ${e.summary || 'sans changement de composant'}`);
    audit(user.id, 'solution.evolution.confirm', 'solution', s.id, { changes: 0 });
    return;
  }
  tx(() => {
    for (const c of e.changes)
      run("UPDATE solution_components SET status = 'planned', change = ?, base_version = pinned_version, draft_id = NULL, escalation = NULL, note = NULL WHERE id = ? AND solution_id = ?", [c.change, c.componentId, s.id]);
    run(
      "UPDATE solutions SET brief = ?, evolution = ?, status = 'building', tests = NULL, recette = NULL, piloted = 1, updated_at = datetime('now') WHERE id = ?",
      [JSON.stringify(e.brief), JSON.stringify({ ...e, status: 'running' }), s.id],
    );
  });
  event(s.id, 'evolution', `Évolution lancée : ${e.changes.map((c) => `« ${c.name} »`).join(', ')} ${e.changes.length > 1 ? 'reprennent leur' : 'reprend sa'} fabrication, pilotée par l'architecte. Contrôles et recette suivront.`);
  audit(user.id, 'solution.evolution.confirm', 'solution', s.id, { changes: e.changes.length });
  launch(s.id);
}

export function cancelEvolution(id: string, user: User): void {
  const s = ownSolution(id, user);
  if (evolutionOf(s)?.status !== 'proposed') throw new UserError("Aucune évolution proposée à abandonner.", 409);
  run("UPDATE solutions SET evolution = NULL, updated_at = datetime('now') WHERE id = ?", [s.id]);
  event(s.id, 'evolution', 'Évolution abandonnée : la solution reste telle quelle.');
}
