/**
 * Assistant de conception (ADR-004, lot 1), qui remplace « Aide-moi à choisir ».
 *
 * L'IA tient un cahier du besoin section par section, pose des séries de questions à choix tant que le besoin n'est pas
 * clair, vérifie si l'IA est vraiment nécessaire à l'usage, puis propose 2 ou 3 scénarios avec un indice de confiance.
 * La Forge, sans IA :
 * - calcule le niveau de sobriété de chaque scénario d'après ses composants (jamais d'après ce que l'IA en dit) ;
 * - écarte les scénarios avec un agent quand le test de nécessité conclut que l'IA n'est pas nécessaire ;
 * - ne garde comme réutilisables que les outils réellement proposés à l'IA (liste fermée, droits vérifiés) ;
 * - ne laisse choisir que les scénarios les plus sobres qui répondent au besoin (indice au moins égal au seuil). Pour un
 *   scénario plus lourd, l'utilisateur justifie ; l'IA analyse la justification comme une information sur le besoin et
 *   repondère les scénarios.
 *
 * Le traitement tourne en tâche de fond ; son avancement suit la réponse de l'IA, reçue au fil de l'eau.
 * Noms gardés dans le code et l'API : « triage » (table triage_sessions, routes /api/triage).
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { z } from 'zod';
import { audit } from '../core/audit.ts';
import type { User } from '../core/auth.ts';
import { dataDir, getAppConfig } from '../core/config.ts';
import { all, json, one, run } from '../core/db.ts';
import { renderPrompt } from '../core/promptTemplates.ts';
import { currentSkill } from '../core/skills.ts';
import { canView, getTool } from '../catalog/access.ts';
import { bm25, findSimilar, words } from '../catalog/similar.ts';
import { callLlm, providerForUser } from '../llm/gateway.ts';
import { llmUserMessage } from '../llm/explain.ts';
import { LlmConfigError, type LlmRequest } from '../llm/types.ts';
import { enabledModules } from '../modules/registry.ts';
import type { SampleFile } from '../modules/types.ts';
import { acceptedExtensions } from '../workflows/attachments.ts';
import { createFromDescription, sendAssistantMessage, workflowCard, workflowSkills } from '../workflows/assistant.ts';
import { listWorkflows } from '../workflows/store.ts';
import { agentCard, createAgentDraft, draftForAgent, sendDraftMessage } from '../studio/assistant.ts';
import { findSimilarAgents } from '../studio/docs.ts';
import { canEditAgent, canUseAgent, getAgent } from '../studio/store.ts';
import { createSession, parseJsonObject, sessionRequest, UserError } from './orchestrator.ts';
import { profileFile, type FileProfile } from './profile.ts';
import { closeStep, estimate, openStep, plural, type ProgressStep } from './progress.ts';
import { buildDataBlock, toolPossibilities } from './prompts.ts';

/** Questions au plus dans une série. */
export const TRIAGE_MAX_QUESTIONS = 3;
/** Séries de questions au plus avant une proposition obligatoire (garde-fou : le cadrage n'a pas de limite fixe). */
export const TRIAGE_MAX_ROUNDS = 6;
/** Indice de confiance à partir duquel un scénario est jugé répondre au besoin (config/app.yaml › conception). */
export function confidenceThreshold(): number {
  const v = getAppConfig().conception?.minConfidence;
  return typeof v === 'number' && v >= 0 && v <= 100 ? v : 60;
}

export interface CreationCard {
  id: string;
  kind: 'tool' | 'workflow' | 'agent';
  title: string;
  description: string;
  icon: string;
  skill: string;
  examples: string[];
  moduleId: string;
  acceptedFiles: string[];
  filesRequired: boolean;
  hidden?: boolean;
}

/** Cartes de « Créer un outil » : celles des modules, puis celle des workflows s'ils sont ouverts. */
export function creationCards(): CreationCard[] {
  const cards: CreationCard[] = enabledModules().flatMap((m) =>
    m.manifest.cards.map((c) => ({
      ...c,
      kind: 'tool' as const,
      moduleId: m.manifest.id,
      acceptedFiles: m.manifest.inputs.acceptedFiles,
      filesRequired: m.manifest.inputs.filesRequired,
    })),
  );
  const workflow = workflowCard();
  const agent = agentCard();
  return [...cards, ...(workflow ? [workflow] : []), ...(agent ? [agent] : [])];
}

/** Cartes entre lesquelles l'IA peut orienter (celles que l'utilisateur voit). */
function choices(): CreationCard[] {
  return creationCards().filter((c) => !c.hidden);
}

/** Cadre du type de création : le skill de la carte et ce que la Forge lui permet, ou les skills des workflows. */
function scopeOf(card: CreationCard, userId?: number): string {
  if (card.kind === 'workflow') return workflowSkills().map((s) => s.skill.scope.trim()).join('\n');
  if (card.kind === 'agent') return card.description;
  try {
    const skill = currentSkill(card.skill).content;
    const possible = toolPossibilities(skill, userId);
    return [skill.scope.trim(), possible.length ? renderPrompt('triage', 'possibilites', { possibilites: possible.join(' ; ') }) : ''].filter(Boolean).join('\n');
  } catch {
    return '';
  }
}

// ------------------------------------------------------------------ Cahier du besoin

export const BRIEF_SECTIONS = [
  { key: 'utilisateurs', label: "Qui l'utilise" },
  { key: 'declencheur', label: 'Ce qui déclenche' },
  { key: 'donnees', label: 'Données de départ' },
  { key: 'regles', label: 'Règles de gestion' },
  { key: 'resultats', label: 'Résultats attendus' },
  { key: 'volumes', label: 'Volumes et fréquence' },
  { key: 'cas_particuliers', label: 'Cas particuliers' },
  { key: 'acces', label: 'Qui voit quoi' },
] as const;
export type BriefKey = (typeof BRIEF_SECTIONS)[number]['key'];
export type BriefState = 'clair' | 'hypothese' | 'a_preciser';
export type Brief = Record<BriefKey, { state: BriefState; text: string; /** Hypothèse confirmée par l'utilisateur d'un clic. */ confirmed?: boolean }>;

/** Sections qui ne sont pas « claires » : une solution ne se fabrique pas tant qu'il en reste (décision 20). */
export function unclearSections(b: Brief | null): { key: BriefKey; label: string; state: BriefState; text: string }[] {
  return BRIEF_SECTIONS.map((s) => ({ key: s.key, label: s.label, state: b?.[s.key]?.state ?? 'a_preciser', text: b?.[s.key]?.text ?? '' })).filter((x) => x.state !== 'clair');
}

export function emptyBrief(): Brief {
  return Object.fromEntries(BRIEF_SECTIONS.map((s) => [s.key, { state: 'a_preciser', text: '' }])) as Brief;
}

/** Cahier renvoyé par l'IA, ramené aux 8 sections connues ; une section absente garde sa valeur précédente. */
function mergeBrief(previous: Brief, raw: unknown): Brief {
  const out = { ...previous };
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  for (const s of BRIEF_SECTIONS) {
    const v = obj[s.key];
    if (!v || typeof v !== 'object') continue;
    const r = v as { state?: unknown; text?: unknown };
    const text = typeof r.text === 'string' ? r.text.trim().slice(0, 1500) : out[s.key].text;
    // Une hypothèse confirmée par l'utilisateur reste claire : l'IA peut préciser le texte, pas la rouvrir.
    if (out[s.key].confirmed) {
      out[s.key] = { state: 'clair', text: text || out[s.key].text, confirmed: true };
      continue;
    }
    const state = r.state === 'clair' || r.state === 'hypothese' || r.state === 'a_preciser' ? r.state : out[s.key].state;
    out[s.key] = { state, text };
  }
  return out;
}

function briefText(b: Brief | null): string {
  if (!b) return '';
  return BRIEF_SECTIONS.filter((s) => b[s.key].text || b[s.key].state !== 'a_preciser')
    .map((s) => `- ${s.key} (${b[s.key].confirmed ? 'clair, hypothèse confirmée par l’utilisateur' : b[s.key].state}) : ${b[s.key].text || '(rien encore)'}`)
    .join('\n');
}

// ------------------------------------------------------------------ Outils existants réutilisables

export type ComponentKind = 'app' | 'workflow' | 'agent';

export interface Candidate {
  kind: ComponentKind;
  id: string;
  name: string;
  description: string;
  /** À l'utilisateur : réutilisable, adaptable par une nouvelle version. */
  owned: boolean;
  /** Au catalogue : réutilisable, adaptable par une copie. Sinon (partagé nommément) : réutilisable tel quel seulement. */
  catalog: boolean;
}

/** Outils proches du besoin que l'utilisateur peut ouvrir : applications, agents, ses propres workflows. */
async function gatherCandidates(user: User, need: string): Promise<Candidate[]> {
  const out: Candidate[] = [];
  try {
    const tools = await findSimilar(user, need, { limit: 4 });
    for (const c of tools.candidates) {
      const t = getTool(c.id);
      if (t) out.push({ kind: 'app', id: t.id, name: t.name, description: (c.description || c.sheet).slice(0, 300), owned: t.owner_id === user.id, catalog: t.visibility === 'public' });
    }
  } catch {
    // recherche indisponible : la conception continue sans existant
  }
  if (agentCard()) {
    try {
      const agents = await findSimilarAgents(user, need, 3);
      for (const c of agents.candidates) {
        const a = getAgent(c.id);
        if (a) out.push({ kind: 'agent', id: a.id, name: c.name, description: (c.description || c.sheet).slice(0, 300), owned: a.owner_id === user.id, catalog: a.visibility === 'public' });
      }
    } catch {
      // idem
    }
  }
  if (workflowCard()) {
    const own = listWorkflows(user.id);
    if (own.length) {
      const scores = bm25(
        words(need),
        own.map((w) => words(`${w.name} ${w.description}`)),
      );
      own
        .map((w, i) => ({ w, s: scores[i] }))
        .filter((x) => x.s > 0)
        .sort((a, b) => b.s - a.s)
        .slice(0, 3)
        .forEach(({ w }) => out.push({ kind: 'workflow', id: w.id, name: w.name, description: w.description.slice(0, 300), owned: true, catalog: false }));
    }
  }
  return out;
}

function candidateLine(c: Candidate): string {
  const right = c.owned ? 'le vôtre' : c.catalog ? 'catalogue' : 'partagé avec vous : utilisable tel quel, pas adaptable';
  const what = c.kind === 'app' ? 'application' : c.kind === 'agent' ? 'agent IA' : 'workflow';
  return `- [${c.kind}:${c.id}] ${c.name} (${what}, ${right}) : ${c.description.replace(/\s+/g, ' ').trim() || '(sans description)'}`;
}

// ------------------------------------------------------------------ Scénarios

export interface ScenarioComponent {
  kind: ComponentKind;
  action: 'reuse' | 'adapt' | 'create';
  /** Outil existant (reuse, adapt). */
  ref?: string;
  name: string;
  role: string;
}

/**
 * Échange entre deux éléments d'une solution, pour le schéma dessiné par la Forge (décision 24) : « user » (la personne
 * qui utilise la solution), « c1 » à « c5 » (les composants du scénario, dans l'ordre), ou le nom court d'une source ou
 * d'un dossier (« Boîte mail », « Dossier Factures »).
 */
export interface Flow {
  from: string;
  to: string;
  what: string;
}

export interface Scenario {
  id: string;
  title: string;
  summary: string;
  components: ScenarioComponent[];
  exchanges: string;
  flows: Flow[];
  /** Indice de confiance (0 à 100) : probabilité que le scénario couvre le besoin. */
  confidence: number;
  covers: string[];
  notCovered: string[];
  aiReason: string;
  /** Demande de création, écrite comme par l'utilisateur. */
  request: string;
  /** Niveau de sobriété calculé par la Forge (1 : rien à créer … 6 : solution). */
  level: number;
  /** Plusieurs composants qui s'échangent des données : une solution. */
  solution: boolean;
  /** Un agent IA consomme de l'IA à chaque utilisation. */
  usesAi: boolean;
  /** Choisissable directement ; sinon, il faut justifier. */
  choosable: boolean;
}

export interface Proposal {
  scenarios: Scenario[];
  recommended: string;
  why: string;
  aiNeed: { needed: boolean; reason: string; checks: { question: string; answer: string; pointsToAi: boolean }[] };
  /** Seuil appliqué. */
  threshold: number;
  /** Scénarios écartés par la Forge (agent alors que l'IA n'est pas nécessaire, outil inconnu…), pour information. */
  dropped: { title: string; reason: string }[];
  justificationReview?: { accepted: boolean; reason: string };
}

export const LEVELS: Record<number, string> = {
  1: 'Rien à créer',
  2: 'Adapter un outil existant',
  3: 'Un seul outil, sans IA',
  4: "Un outil qui réutilise l'existant",
  5: 'Un nouvel agent IA',
  6: 'Une solution',
};

/**
 * Niveau de sobriété d'un scénario, calculé d'après ses composants :
 * - solution : au moins deux composants à créer ou adapter, ou une application et un workflow ensemble ;
 * - sinon 5 avec un nouvel agent, 4 si l'on réutilise un agent ou un workflow à côté de ce qu'on crée, 3 si l'on crée
 *   une application ou un workflow, 2 si l'on adapte, 1 si l'on réutilise seulement.
 */
export function scenarioLevel(components: ScenarioComponent[]): { level: number; solution: boolean } {
  const owned = components.filter((c) => c.action !== 'reuse');
  const kinds = new Set(components.map((c) => c.kind));
  const solution = owned.length >= 2 || (kinds.has('app') && kinds.has('workflow'));
  if (solution) return { level: 6, solution };
  if (owned.some((c) => c.kind === 'agent' && c.action === 'create')) return { level: 5, solution };
  if (owned.length && components.some((c) => c.action === 'reuse' && (c.kind === 'agent' || c.kind === 'workflow'))) return { level: 4, solution };
  if (owned.some((c) => c.action === 'create')) return { level: 3, solution };
  if (owned.some((c) => c.action === 'adapt')) return { level: 2, solution };
  return { level: 1, solution };
}

/**
 * Scénarios choisissables : ceux qui répondent au besoin (indice ≥ seuil ; à défaut, le meilleur indice), et parmi eux
 * les plus sobres (plus petit niveau).
 */
export function markChoosable(scenarios: Scenario[], threshold: number): Scenario[] {
  if (!scenarios.length) return scenarios;
  let eligible = scenarios.filter((s) => s.confidence >= threshold);
  if (!eligible.length) {
    const best = Math.max(...scenarios.map((s) => s.confidence));
    eligible = scenarios.filter((s) => s.confidence === best);
  }
  const min = Math.min(...eligible.map((s) => s.level));
  const ok = new Set(eligible.filter((s) => s.level === min).map((s) => s.id));
  return scenarios.map((s) => ({ ...s, choosable: ok.has(s.id) }));
}

// ------------------------------------------------------------------ Conversation

export interface TriageMessage {
  role: 'user' | 'assistant';
  text: string;
  /** Message de l'IA : série de questions, ou proposition de scénarios. Message de l'utilisateur : justification. */
  kind?: 'questions' | 'proposal' | 'justification' | 'brief';
  /** Série de questions (choix proposés). */
  questions?: { question: string; choices: string[] }[];
  /** Justification : scénario visé. */
  scenario?: string;
  /** Fichiers joints au premier message. */
  files?: string[];
}

/** Éléments du schéma : « user », « c1 »… ou un libellé court ; les flux vers un composant inconnu sont écartés. */
export function cleanFlows(raw: { from?: unknown; to?: unknown; what?: unknown }[], components: number): Flow[] {
  const node = (v: unknown): string | null => {
    const t = typeof v === 'string' ? v.trim() : '';
    if (!t) return null;
    if (/^(user|utilisateur|vous)$/i.test(t)) return 'user';
    const m = /^c(\d)$/i.exec(t);
    if (m) return Number(m[1]) >= 1 && Number(m[1]) <= components ? `c${m[1]}` : null;
    return t.slice(0, 40);
  };
  const out: Flow[] = [];
  for (const f of raw.slice(0, 12)) {
    const from = node(f.from);
    const to = node(f.to);
    if (!from || !to || from === to) continue;
    out.push({ from, to, what: typeof f.what === 'string' ? f.what.trim().slice(0, 80) : '' });
  }
  return out;
}

type TriageStatus = 'idle' | 'working' | 'error';

/** Message de l'IA quand la conversation d'une solution a mis le cahier à jour (évolution, décision 21). */
const BRIEF_UPDATED = 'brief';

interface Row {
  id: string;
  user_id: number;
  messages: string;
  files: string;
  profiles: string;
  decision: string | null;
  brief: string | null;
  candidates: string | null;
  status: TriageStatus;
  log: string | null;
  error: string | null;
  solution_id: string | null;
}

const COLUMNS = 'id, user_id, messages, files, profiles, decision, brief, candidates, status, log, error, solution_id';

function triageDir(id: string) {
  return resolve(dataDir(), 'triage', id);
}

function getRow(id: string): Row | undefined {
  return one<Row>(`SELECT ${COLUMNS} FROM triage_sessions WHERE id = ?`, [id]);
}

function ownTriage(id: string, user: User): Row {
  const r = getRow(id);
  if (!r || r.user_id !== user.id) throw new UserError('Conversation introuvable', 404);
  return r;
}

function proposalOf(r: Row): Proposal | null {
  const p = json.parse<Proposal | null>(r.decision, null);
  return p && Array.isArray(p.scenarios) ? p : null;
}

/** Solution rattachée à la conversation (elle n'existe plus, ou est dissoute : null). */
function linkedSolution(r: Row): { id: string; name: string; status: string; brief: Brief | null; evolution: boolean } | null {
  if (!r.solution_id) return null;
  const s = one<{ id: string; name: string; status: string; brief: string | null; evolution: string | null }>('SELECT id, name, status, brief, evolution FROM solutions WHERE id = ?', [r.solution_id]);
  if (!s || s.status === 'dissolved') return null;
  return { id: s.id, name: s.name, status: s.status, brief: json.parse<Brief | null>(s.brief, null), evolution: Boolean(s.evolution) };
}

/** Composants d'une solution, décrits pour l'IA (conversation d'évolution). */
function solutionComponents(solutionId: string): string[] {
  const kinds: Record<string, string> = { app: 'application', workflow: 'workflow', agent: 'agent IA' };
  return all<{ kind: string; name: string; role: string }>('SELECT kind, name, role FROM solution_components WHERE solution_id = ? ORDER BY position', [solutionId]).map(
    (c) => `- ${kinds[c.kind] ?? c.kind} « ${c.name} » : ${c.role}`,
  );
}

function sameBrief(a: Brief | null, b: Brief | null): boolean {
  return BRIEF_SECTIONS.every((s) => (a?.[s.key]?.text ?? '') === (b?.[s.key]?.text ?? '') && (a?.[s.key]?.state ?? '') === (b?.[s.key]?.state ?? ''));
}

export function triageState(id: string, user: User) {
  const r = ownTriage(id, user);
  const candidates = json.parse<Candidate[]>(r.candidates, []);
  const brief = json.parse<Brief | null>(r.brief, null);
  const solution = linkedSolution(r);
  return {
    id: r.id,
    messages: json.parse<TriageMessage[]>(r.messages, []),
    files: json.parse<{ name: string }[]>(r.files, []).map((f) => f.name),
    working: r.status === 'working',
    error: r.status === 'error' ? r.error : null,
    log: json.parse<ProgressStep[]>(r.log, []),
    now: Date.now(),
    brief,
    sections: BRIEF_SECTIONS,
    /** Sections à clarifier avant de fabriquer (ou faire évoluer) une solution. */
    unclear: unclearSections(brief),
    /** Conversation d'une solution : elle met le cahier à jour au lieu de proposer des scénarios. */
    solution: solution && {
      id: solution.id,
      name: solution.name,
      status: solution.status,
      /** Le cahier de la conversation diffère de celui de la solution : une évolution est possible. */
      changed: !sameBrief(brief, solution.brief),
      evolutionPending: solution.evolution,
    },
    levels: LEVELS,
    proposal: proposalOf(r),
    /** Outils existants proposés à l'IA (noms affichés dans les scénarios). */
    candidates: candidates.map((c) => ({ kind: c.kind, id: c.id, name: c.name, owned: c.owned, catalog: c.catalog })),
  };
}

// ------------------------------------------------------------------ Tâche de fond

const jobs = new Map<string, Promise<void>>();

/** Traitement en cours d'un échange (tests : attendre la fin). */
export function pendingTriage(id: string): Promise<void> {
  return jobs.get(id) ?? Promise.resolve();
}

function startTurn(id: string, user: User, firstTurn: boolean) {
  run("UPDATE triage_sessions SET status = 'working', error = NULL, log = '[]' WHERE id = ?", [id]);
  const job = turn(id, user, firstTurn)
    .catch((e) => {
      // Service d'IA non configuré pour cette personne (pas de clé, proxy absent) : le message dit quoi faire.
      const known = e instanceof UserError || e instanceof LlmConfigError;
      if (!known) console.error(`[triage ${id}]`, e);
      const message = known ? (e as Error).message : "Un problème inattendu est survenu. Renvoyez votre message.";
      const log = json.parse<ProgressStep[]>(getRow(id)?.log, []);
      run("UPDATE triage_sessions SET status = 'error', error = ?, log = ? WHERE id = ?", [
        message,
        JSON.stringify(log.length && log.at(-1)!.state === 'running' ? closeStep(log, 'failed') : log),
        id,
      ]);
    })
    .finally(() => jobs.delete(id));
  jobs.set(id, job);
}

export function createTriage(user: User, message: string, files: SampleFile[]) {
  const text = checkMessage(message);
  const cards = choices();
  if (!cards.length) throw new UserError("Aucun type de création n'est ouvert.");
  const cfg = getAppConfig().uploads;
  if (files.length > cfg.maxFiles) throw new UserError(`Vous pouvez joindre au maximum ${cfg.maxFiles} fichiers.`);
  const accepted = [...new Set(cards.flatMap((c) => c.acceptedFiles))];
  const profiles: FileProfile[] = [];
  for (const f of files) {
    if (!accepted.includes(extname(f.name).toLowerCase()))
      throw new UserError(`Le fichier « ${f.name} » n'est pas accepté. Formats possibles : ${accepted.join(', ')}.`);
    if (f.data.length > cfg.maxFileMb * 1024 * 1024) throw new UserError(`Le fichier « ${f.name} » dépasse ${cfg.maxFileMb} Mo.`);
    try {
      profiles.push(profileFile(f.data, f.name));
    } catch {
      throw new UserError(`Le fichier « ${f.name} » n'a pas pu être lu. Vérifiez qu'il n'est pas endommagé ni protégé par un mot de passe.`);
    }
  }
  const id = randomBytes(9).toString('base64url');
  const stored = files.map((f, i) => {
    mkdirSync(triageDir(id), { recursive: true });
    const path = resolve(triageDir(id), `${i}${extname(f.name).toLowerCase()}`);
    writeFileSync(path, f.data);
    return { name: f.name.replace(/[^\w.\- ()À-ÿ]/g, '_'), path };
  });
  const messages: TriageMessage[] = [{ role: 'user', text, ...(stored.length ? { files: stored.map((f) => f.name) } : {}) }];
  run('INSERT INTO triage_sessions (id, user_id, messages, files, profiles) VALUES (?, ?, ?, ?, ?)', [
    id,
    user.id,
    JSON.stringify(messages),
    JSON.stringify(stored),
    JSON.stringify(profiles),
  ]);
  audit(user.id, 'triage.create', 'triage', id, { files: stored.map((f) => f.name) });
  startTurn(id, user, true);
  return triageState(id, user);
}

/**
 * Message de l'utilisateur : réponse, précision, ou justification d'un scénario plus lourd (`scenario`). Il rouvre la
 * proposition : l'IA la revoit avec cette information.
 */
export function sendTriageMessage(id: string, user: User, message: string, opts: { scenario?: string } = {}) {
  const r = ownTriage(id, user);
  if (r.status === 'working') throw new UserError("Patientez : l'IA analyse déjà votre besoin.", 409);
  const text = checkMessage(message);
  let entry: TriageMessage = { role: 'user', text };
  if (opts.scenario) {
    const proposal = proposalOf(r);
    const target = proposal?.scenarios.find((s) => s.id === opts.scenario);
    if (!target) throw new UserError('Scénario introuvable : la proposition a peut-être changé.', 409);
    if (target.choosable) throw new UserError('Ce scénario se choisit directement, sans justification.', 400);
    if (text.length < 15) throw new UserError('Expliquez en une phrase au moins pourquoi les scénarios plus simples ne conviennent pas.');
    entry = { role: 'user', kind: 'justification', scenario: target.title, text };
    audit(user.id, 'triage.justification', 'triage', id, { scenario: target.title, level: target.level });
  }
  const messages = [...json.parse<TriageMessage[]>(r.messages, []), entry];
  run('UPDATE triage_sessions SET messages = ?, decision = NULL WHERE id = ?', [JSON.stringify(messages), id]);
  startTurn(id, user, false);
  return triageState(id, user);
}

/** L'utilisateur confirme une hypothèse du cahier (ou ce qui est écrit dans une section) : elle devient claire. */
export function confirmBriefSection(id: string, user: User, key: string) {
  const r = ownTriage(id, user);
  if (r.status === 'working') throw new UserError("Patientez : l'IA met le cahier à jour.", 409);
  const brief = json.parse<Brief | null>(r.brief, null);
  const section = BRIEF_SECTIONS.find((s) => s.key === key);
  if (!brief || !section) throw new UserError('Section du cahier introuvable.', 404);
  const v = brief[section.key];
  if (!v.text.trim()) throw new UserError('Cette section est vide : répondez plutôt aux questions, ou précisez-la dans un message.', 400);
  brief[section.key] = { state: 'clair', text: v.text, confirmed: true };
  run('UPDATE triage_sessions SET brief = ? WHERE id = ?', [JSON.stringify(brief), id]);
  audit(user.id, 'triage.confirm', 'triage', id, { section: section.key });
  return triageState(id, user);
}

function checkMessage(message: string): string {
  const text = message.trim();
  if (text.length < 2) throw new UserError('Décrivez votre besoin en quelques mots.');
  if (text.length > 4000) throw new UserError('Le message est trop long (4 000 caractères maximum).');
  return text;
}

const ComponentSchema = z.object({
  kind: z.enum(['app', 'workflow', 'agent']),
  action: z.enum(['reuse', 'adapt', 'create']),
  ref: z.string().optional().nullable(),
  name: z.string().default(''),
  role: z.string().default(''),
});

const ReplySchema = z.object({
  status: z.enum(['questions', 'proposal', 'question', 'decision']).transform((s) => (s === 'question' ? 'questions' : s === 'decision' ? 'proposal' : s)),
  brief: z.unknown().optional(),
  questions: z.array(z.object({ question: z.string(), choices: z.array(z.string()).default([]) })).default([]),
  /** Ancienne forme (une seule question). */
  question: z.string().optional(),
  choices: z.array(z.string()).default([]),
  ai_need: z
    .object({
      needed: z.boolean().default(false),
      reason: z.string().default(''),
      checks: z.array(z.object({ question: z.string(), answer: z.string().default(''), points_to_ai: z.boolean().default(false) })).default([]),
    })
    .optional(),
  scenarios: z
    .array(
      z.object({
        id: z.string().optional(),
        title: z.string().default(''),
        summary: z.string().default(''),
        components: z.array(ComponentSchema).default([]),
        exchanges: z.string().default(''),
        flows: z.array(z.object({ from: z.unknown(), to: z.unknown(), what: z.unknown() })).default([]),
        confidence: z.coerce.number().default(0),
        covers: z.array(z.string()).default([]),
        not_covered: z.array(z.string()).default([]),
        ai_reason: z.string().default(''),
        request: z.string().default(''),
      }),
    )
    .default([]),
  recommended: z.string().optional(),
  why: z.string().optional(),
  justification_review: z.object({ accepted: z.boolean(), reason: z.string().default('') }).optional(),
});
type Reply = z.infer<typeof ReplySchema>;

/** Description courte d'un fichier déposé, pour le journal. */
function fileLine(p: FileProfile): string {
  if (p.document) return `${p.fileName} : document`;
  if (p.image) return `${p.fileName} : image`;
  const size = (s: FileProfile['sheets'][number]) => `${plural(s.columns.length, 'colonne')}, ${plural(s.dataRows, 'ligne')}`;
  if (p.sheets.length === 1) return `${p.fileName} : ${size(p.sheets[0])}`;
  const sheets = p.sheets.map((s) => `${s.name} (${size(s)})`);
  return sheets.length ? `${p.fileName} : ${sheets.join(', ')}` : p.fileName;
}

/** Composants possibles : selon ce qui est ouvert (workflows, agents). */
function openKinds(): Set<ComponentKind> {
  const kinds = new Set<ComponentKind>();
  if (choices().some((c) => c.kind === 'tool')) kinds.add('app');
  if (workflowCard()) kinds.add('workflow');
  if (agentCard()) kinds.add('agent');
  return kinds;
}

/**
 * Proposition vérifiée par la Forge : composants permis et outils existants pris dans la liste fermée, agents écartés si
 * l'IA n'est pas nécessaire, niveau de sobriété calculé, scénarios choisissables marqués.
 */
export function checkProposal(reply: Reply, candidates: Candidate[], threshold: number): Proposal {
  const kinds = openKinds();
  const aiNeed = {
    needed: reply.ai_need?.needed ?? false,
    reason: reply.ai_need?.reason.trim() ?? '',
    checks: (reply.ai_need?.checks ?? []).slice(0, 6).map((c) => ({ question: c.question.trim(), answer: c.answer.trim(), pointsToAi: c.points_to_ai })),
  };
  const dropped: Proposal['dropped'] = [];
  const scenarios: Scenario[] = [];
  reply.scenarios.slice(0, 4).forEach((s, i) => {
    const title = s.title.trim() || `Scénario ${i + 1}`;
    const reject = (reason: string) => dropped.push({ title, reason });
    const components: ScenarioComponent[] = [];
    for (const c of s.components.slice(0, 5)) {
      if (!kinds.has(c.kind)) return reject(c.kind === 'agent' ? 'les agents IA ne sont pas ouverts' : c.kind === 'workflow' ? 'les workflows ne sont pas ouverts' : 'les applications ne sont pas ouvertes');
      if (c.action !== 'create') {
        // La liste « Outils existants » écrit [agent:id] : l'identifiant est accepté avec ou sans son type et ses crochets.
        const bare = (c.ref?.trim() ?? '').replace(/^\[|\]$/g, '');
        const ref = bare.startsWith(`${c.kind}:`) ? bare.slice(c.kind.length + 1) : bare;
        const known = candidates.find((k) => k.kind === c.kind && k.id === ref);
        if (!known) return reject(`outil existant inconnu (« ${c.name || ref || '?'} »)`);
        if (c.action === 'adapt' && !known.owned && !known.catalog) return reject(`« ${known.name} » vous est partagé : il s'utilise tel quel, sans adaptation`);
        if (c.action === 'adapt' && c.kind === 'workflow' && !known.owned) return reject(`le workflow « ${known.name} » n'est pas le vôtre`);
        components.push({ kind: c.kind, action: c.action, ref: known.id, name: known.name, role: c.role.trim().slice(0, 300) });
      } else components.push({ kind: c.kind, action: 'create', name: c.name.trim().slice(0, 80) || (c.kind === 'app' ? 'Application' : c.kind === 'workflow' ? 'Workflow' : 'Agent IA'), role: c.role.trim().slice(0, 300) });
    }
    if (components.length !== Math.min(s.components.length, 5)) return;
    if (!components.length) return reject('aucun composant');
    const usesAi = components.some((c) => c.kind === 'agent');
    if (usesAi && !aiNeed.needed) return reject("l'IA n'est pas nécessaire pour ce besoin : des règles suffisent");
    const request = s.request.trim();
    if (components.some((c) => c.action !== 'reuse') && request.length < 10) return reject('demande de création manquante');
    const { level, solution } = scenarioLevel(components);
    scenarios.push({
      id: `s${scenarios.length + 1}`,
      title: title.slice(0, 120),
      summary: s.summary.trim().slice(0, 800),
      components,
      exchanges: s.exchanges.trim().slice(0, 600),
      flows: components.length > 1 ? cleanFlows(s.flows as { from?: unknown; to?: unknown; what?: unknown }[], components.length) : [],
      confidence: Math.max(0, Math.min(100, Math.round(s.confidence))),
      covers: s.covers.map((x) => x.trim()).filter(Boolean).slice(0, 5),
      notCovered: s.not_covered.map((x) => x.trim()).filter(Boolean).slice(0, 5),
      aiReason: usesAi ? s.ai_reason.trim().slice(0, 600) : '',
      request: request.slice(0, 4000),
      level,
      solution,
      usesAi,
      choosable: false,
    });
    // L'identifiant d'origine sert à retrouver la recommandation.
    (scenarios.at(-1) as Scenario & { origin?: string }).origin = s.id ?? '';
  });
  // Du plus sobre au plus lourd (puis par indice décroissant).
  const ordered = markChoosable(
    scenarios.sort((a, b) => a.level - b.level || b.confidence - a.confidence).map((s, i) => ({ ...s, id: `s${i + 1}` })),
    threshold,
  );
  const originOf = (s: Scenario) => (s as Scenario & { origin?: string }).origin;
  const named = ordered.find((s) => originOf(s) === reply.recommended && s.choosable);
  const recommended = named ?? ordered.filter((s) => s.choosable).sort((a, b) => b.confidence - a.confidence)[0];
  return {
    scenarios: ordered.map((s) => {
      const { origin: _o, ...rest } = s as Scenario & { origin?: string };
      return rest;
    }),
    recommended: recommended?.id ?? '',
    why: reply.why?.trim().slice(0, 1200) ?? '',
    aiNeed,
    threshold,
    dropped,
    ...(reply.justification_review ? { justificationReview: { accepted: reply.justification_review.accepted, reason: reply.justification_review.reason.trim().slice(0, 600) } } : {}),
  };
}

async function turn(id: string, user: User, firstTurn: boolean): Promise<void> {
  const r = getRow(id)!;
  const messages = json.parse<TriageMessage[]>(r.messages, []);
  const profiles = json.parse<FileProfile[]>(r.profiles, []);
  const rounds = messages.filter((m) => m.kind === 'questions').length;
  const cards = choices();
  const previous = json.parse<Brief | null>(r.brief, null);
  const last = messages.at(-1);
  const justification = last?.kind === 'justification';
  const solution = linkedSolution(r);

  let log: ProgressStep[] = [];
  const save = () => run('UPDATE triage_sessions SET log = ? WHERE id = ?', [JSON.stringify(log), id]);
  const step = (label: string, estimateMs?: number) => {
    if (log.length && log.at(-1)!.state === 'running') log = closeStep(log);
    log = openStep(log, label, { estimateMs });
    save();
  };
  const done = (details?: string[]) => {
    if (log.length && log.at(-1)!.state === 'running') log = closeStep(log, 'done', details);
    save();
  };

  step(firstTurn ? 'Prise en compte de votre demande' : justification ? 'Prise en compte de votre justification' : 'Prise en compte de votre réponse');
  done(firstTurn && profiles.length ? [`${plural(profiles.length, 'fichier')} joint${profiles.length > 1 ? 's' : ''}`] : undefined);
  if (firstTurn && profiles.length) {
    step('Analyse de vos fichiers');
    done(profiles.map(fileLine));
  }

  // Outils existants proches du besoin : relus à chaque tour (le besoin se précise).
  step("Recherche de ce qui existe déjà");
  const need = messages.filter((m) => m.role === 'user').map((m) => m.text).join('\n');
  const candidates = await gatherCandidates(user, need);
  run('UPDATE triage_sessions SET candidates = ? WHERE id = ?', [JSON.stringify(candidates), id]);
  done(candidates.length ? candidates.map((c) => `${c.kind === 'app' ? 'Application' : c.kind === 'agent' ? 'Agent IA' : 'Workflow'} : ${c.name}`) : ['Aucun outil proche']);

  const provider = await providerForUser(user.id, 'analysis');
  const threshold = confidenceThreshold();
  const req = buildTriageRequest({
    userId: user.id,
    cards,
    messages,
    profiles,
    mustPropose: rounds >= TRIAGE_MAX_ROUNDS,
    brief: previous,
    candidates,
    threshold,
    justification,
    solution: solution ? { name: solution.name, components: solutionComponents(solution.id) } : null,
  });
  step("Réflexion de l'IA sur votre besoin", estimate('analyze', provider.model));
  let phase = 'think' as 'think' | 'questions' | 'scenarios';
  req.onText = (text) => {
    if (phase === 'think' && /"status"\s*:\s*"questions?"/.test(text)) {
      phase = 'questions';
      step('Questions pour préciser votre besoin');
    } else if (phase === 'think' && text.includes('"scenarios"')) {
      phase = 'scenarios';
      step('Scénarios, du plus sobre au plus lourd');
    }
  };

  let reply: Reply;
  try {
    const res = await callLlm(provider, req, undefined, user.id);
    reply = ReplySchema.parse(parseJsonObject(res.text));
  } catch (e) {
    if (e instanceof z.ZodError || e instanceof SyntaxError || (e instanceof Error && e.message.startsWith('Aucun objet JSON')))
      throw new UserError("Le modèle d'IA a répondu dans un format inattendu. Renvoyez votre message.");
    throw new UserError(llmUserMessage(e, 'analyser votre besoin'));
  }
  const brief = mergeBrief(previous ?? emptyBrief(), reply.brief);

  const questions = (reply.questions.length ? reply.questions : reply.question ? [{ question: reply.question, choices: reply.choices }] : [])
    .map((q) => ({ question: q.question.trim(), choices: q.choices.map((c) => c.trim()).filter(Boolean).slice(0, 5) }))
    .filter((q) => q.question)
    .slice(0, TRIAGE_MAX_QUESTIONS);
  // Conversation d'une solution (évolution) : pas de scénarios, le cahier est mis à jour.
  if (solution && !(reply.status === 'questions' && questions.length && rounds < TRIAGE_MAX_ROUNDS)) {
    done();
    const unclear = unclearSections(brief);
    messages.push({
      role: 'assistant',
      kind: BRIEF_UPDATED,
      text: unclear.length
        ? `J'ai mis le cahier à jour. Reste à clarifier : ${unclear.map((u) => u.label.toLowerCase()).join(', ')}. Répondez, ou confirmez les hypothèses dans le cahier.`
        : 'Le cahier est à jour et tout y est clair. Vous pouvez faire évoluer la solution : l’architecte vous dira ce qui change pour chaque composant.',
    });
    run("UPDATE triage_sessions SET messages = ?, brief = ?, status = 'idle' WHERE id = ?", [JSON.stringify(messages), JSON.stringify(brief), id]);
    audit(user.id, 'triage.brief', 'triage', id, { solution: solution.id, unclear: unclear.length });
    return;
  }
  if (reply.status === 'questions' && questions.length && rounds < TRIAGE_MAX_ROUNDS && !justification) {
    if (phase !== 'questions') step('Questions pour préciser votre besoin');
    done([plural(questions.length, 'question')]);
    messages.push({ role: 'assistant', kind: 'questions', text: questions.length > 1 ? 'Quelques questions pour bien comprendre votre besoin :' : questions[0].question, questions });
    run("UPDATE triage_sessions SET messages = ?, brief = ?, status = 'idle' WHERE id = ?", [JSON.stringify(messages), JSON.stringify(brief), id]);
    audit(user.id, 'triage.questions', 'triage', id, { questions: questions.length });
    return;
  }

  if (phase !== 'scenarios') step('Scénarios, du plus sobre au plus lourd');
  const proposal = checkProposal(reply, candidates, threshold);
  if (!proposal.scenarios.length || !proposal.recommended) {
    // Le cahier mis à jour par ce tour est gardé : les réponses de l'utilisateur ne sont pas perdues.
    run('UPDATE triage_sessions SET brief = ? WHERE id = ?', [JSON.stringify(brief), id]);
    const reasons = proposal.dropped.map((d) => `« ${d.title} » : ${d.reason}`);
    throw new UserError(
      `Le modèle d'IA n'a pas su proposer de scénario réalisable${reasons.length ? ` (écartés par la Forge : ${reasons.join(' ; ')})` : ''}. Renvoyez votre message avec une précision, ou choisissez directement le type de création.`,
    );
  }
  const rec = proposal.scenarios.find((s) => s.id === proposal.recommended)!;
  done([...proposal.scenarios.map((s) => `${s.title} : ${s.confidence}/100${s.choosable ? '' : ' (à justifier)'}`), ...proposal.dropped.map((d) => `Écarté : ${d.title} (${d.reason})`)]);
  const text = proposal.justificationReview
    ? `${proposal.justificationReview.accepted ? 'Votre justification change la proposition' : 'Votre justification ne change pas la proposition'} : ${proposal.justificationReview.reason}`
    : proposal.why || rec.summary;
  messages.push({ role: 'assistant', kind: 'proposal', text });
  run("UPDATE triage_sessions SET messages = ?, decision = ?, brief = ?, status = 'idle' WHERE id = ?", [JSON.stringify(messages), JSON.stringify(proposal), JSON.stringify(brief), id]);
  audit(user.id, 'triage.proposal', 'triage', id, {
    recommended: rec.title,
    scenarios: proposal.scenarios.map((s) => `${s.level}:${s.confidence}${s.choosable ? '' : ':locked'}`),
    ai: proposal.aiNeed.needed,
    dropped: proposal.dropped.length,
    ...(proposal.justificationReview ? { justification: proposal.justificationReview.accepted } : {}),
  });
}

// ------------------------------------------------------------------ Passage à la création

/** Fichiers de l'échange acceptés par le type choisi (les autres ne sont pas repris). */
function filesFor(r: Row, accepted: string[]): SampleFile[] {
  return json
    .parse<{ name: string; path: string }[]>(r.files, [])
    .filter((f) => existsSync(f.path) && accepted.includes(extname(f.name).toLowerCase()))
    .map((f) => ({ name: f.name, data: readFileSync(f.path) }));
}

export type CreatedFromTriage =
  | { kind: 'tool' | 'workflow' | 'agent'; id: string }
  | { kind: 'open'; url: string }
  | { kind: 'solution'; id: string };

/** Composants réutilisés tels quels, cités dans la demande de création pour que la fabrique s'en serve. */
function reuseNote(s: Scenario): string {
  const reused = s.components.filter((c) => c.action === 'reuse');
  if (!reused.length) return '';
  const lines = reused.map((c) => `- ${c.kind === 'agent' ? "l'agent IA" : c.kind === 'workflow' ? 'le workflow' : "l'application"} existant « ${c.name} » (identifiant ${c.ref}) : ${c.role}`);
  return `\n\nÀ réutiliser tel quel :\n${lines.join('\n')}`;
}

/** Point d'extension : création d'une solution (lot 3, server/src/solutions). */
let solutionFactory: ((triageId: string, user: User, scenario: Scenario, brief: Brief | null, files: SampleFile[], proposal: Proposal) => string) | null = null;
export function registerSolutionFactory(f: typeof solutionFactory) {
  solutionFactory = f;
}

/**
 * Lance le scénario choisi : il doit être choisissable (le plus sobre qui répond au besoin, ou rendu choisissable par
 * une justification). Un seul composant : la création part comme avant, avec la demande du scénario et les fichiers ;
 * rien à créer : on ouvre l'outil existant ; plusieurs composants : une solution.
 */
export function createFromTriage(id: string, user: User, scenarioId: string): CreatedFromTriage {
  const r = ownTriage(id, user);
  const proposal = proposalOf(r);
  if (r.status === 'working' || !proposal) throw new UserError("Attendez la proposition de l'IA avant de lancer la création.", 409);
  const s = proposal.scenarios.find((x) => x.id === scenarioId);
  if (!s) throw new UserError('Scénario introuvable', 404);
  if (!s.choosable) throw new UserError('Un scénario plus sobre répond à votre besoin : justifiez ce choix pour que l’assistant le réexamine.', 403, 'justify');
  const brief = json.parse<Brief | null>(r.brief, null);
  let created: CreatedFromTriage;
  if (s.solution) {
    if (!solutionFactory) throw new UserError("Les solutions ne sont pas encore ouvertes : choisissez un scénario à un seul composant.", 503);
    if (r.solution_id && linkedSolution(r)) throw new UserError('Cette conversation appartient déjà à une solution : faites-la évoluer depuis son dossier.', 409);
    const unclear = unclearSections(brief);
    if (unclear.length)
      throw new UserError(`Une solution ne se fabrique que sur un besoin clair. Reste à clarifier : ${unclear.map((u) => u.label.toLowerCase()).join(', ')}. Répondez, ou confirmez les hypothèses dans le cahier.`, 409, 'brief');
    created = { kind: 'solution', id: solutionFactory(id, user, s, brief, filesFor(r, acceptedForAll()), proposal) };
    run('UPDATE triage_sessions SET solution_id = ? WHERE id = ?', [created.id, id]);
  } else {
    created = createSingle(r, user, s);
  }
  audit(user.id, 'triage.create-from', 'triage', id, { scenario: s.title, level: s.level, created: 'id' in created ? created.id : created.url });
  return created;
}

function acceptedForAll(): string[] {
  return [...new Set(choices().flatMap((c) => c.acceptedFiles))];
}

function appCard(): CreationCard {
  const card = choices().find((c) => c.kind === 'tool');
  if (!card) throw new UserError("Les applications ne sont pas ouvertes.", 503);
  return card;
}

function createSingle(r: Row, user: User, s: Scenario): CreatedFromTriage {
  const owned = s.components.filter((c) => c.action !== 'reuse');
  return launchComponent(user, owned[0] ?? s.components[0], `${s.request}${reuseNote(s)}`, (accepted) => filesFor(r, accepted));
}

/** Fichiers d'exemple acceptés par un type de composant. */
export function acceptedFilesFor(kind: ComponentKind): string[] {
  if (kind === 'app') return choices().find((c) => c.kind === 'tool')?.acceptedFiles ?? [];
  if (kind === 'workflow') return acceptedExtensions();
  return choices().find((x) => x.kind === 'agent')?.acceptedFiles ?? [];
}

/**
 * Lance la fabrique d'un composant avec la demande donnée : réutiliser (ouvrir l'existant), adapter (nouvelle version
 * du sien, copie d'un composant du catalogue) ou créer. Sert au lancement d'un scénario à un composant et à la
 * fabrication des composants d'une solution. Les fichiers sont filtrés selon le type (filesFor(extensions)).
 */
export function launchComponent(user: User, c: ScenarioComponent, request: string, filesFor: (accepted: string[]) => SampleFile[]): CreatedFromTriage {
  if (c.action === 'reuse') {
    if (c.kind === 'app') {
      const t = getTool(c.ref!);
      if (!t || !canView(t, user)) throw new UserError('Outil introuvable', 404);
      return { kind: 'open', url: `/outils/${t.id}` };
    }
    if (c.kind === 'agent') {
      const a = getAgent(c.ref!);
      if (!a || !canUseAgent(a, user)) throw new UserError('Agent introuvable', 404);
      return { kind: 'open', url: `/studio/${a.id}` };
    }
    return { kind: 'open', url: `/workflows/${c.ref}` };
  }
  if (c.kind === 'app') {
    const card = appCard();
    if (c.action === 'adapt') {
      const t = getTool(c.ref!);
      if (!t || !canView(t, user)) throw new UserError('Outil introuvable', 404);
      const mine = t.owner_id === user.id;
      if (!mine && t.visibility !== 'public') throw new UserError("Seuls vos outils et ceux du catalogue s'adaptent.", 403);
      return { kind: 'tool', id: createSession({ user, cardId: t.card_id, description: request, files: filesFor(card.acceptedFiles), baseToolId: t.id, mode: mine ? 'version' : 'duplicate' }) };
    }
    return { kind: 'tool', id: createSession({ user, cardId: card.id, description: request, files: filesFor(card.acceptedFiles) }) };
  }
  if (c.kind === 'workflow') {
    const files = filesFor(acceptedExtensions());
    if (c.action === 'adapt') {
      sendAssistantMessage(c.ref!, user, request, files);
      return { kind: 'workflow', id: c.ref! };
    }
    return { kind: 'workflow', id: createFromDescription(user, request, files) };
  }
  const files = filesFor(acceptedFilesFor('agent'));
  if (c.action === 'adapt') {
    const a = getAgent(c.ref!);
    if (a && canEditAgent(a, user)) {
      const draft = draftForAgent(a.id, user);
      sendDraftMessage(draft, user, request, files);
      return { kind: 'agent', id: draft };
    }
    // Agent du catalogue : un nouvel agent, inspiré de celui-ci.
    return { kind: 'agent', id: createAgentDraft(user, `${request}\n\nS'inspirer de l'agent du catalogue « ${c.name} » (identifiant ${c.ref}).`, files) };
  }
  return { kind: 'agent', id: createAgentDraft(user, request, files) };
}

/** Filet de bascule : la demande d'application (réponses et fichiers compris) devient la première demande d'un workflow. */
export function sessionToWorkflow(sessionId: string, user: User): { id: string } {
  if (!workflowCard()) throw new UserError('Les workflows ne sont pas ouverts.', 403);
  const { description, files } = sessionRequest(sessionId, user);
  const accepted = acceptedExtensions();
  const id = createFromDescription(user, description, files.filter((f) => accepted.includes(extname(f.name).toLowerCase())));
  audit(user.id, 'session.to-workflow', 'session', sessionId, { workflow: id });
  return { id };
}

// ------------------------------------------------------------------ Consigne

function exchangeLine(m: TriageMessage): string {
  if (m.role === 'user') return m.kind === 'justification' ? `Justification (pour le scénario « ${m.scenario} ») : ${m.text}` : `Utilisateur : ${m.text}`;
  if (m.kind === 'questions' && m.questions?.length)
    return m.questions.map((q) => `Assistant : ${q.question}${q.choices.length ? ` (réponses proposées : ${q.choices.join(' / ')})` : ''}`).join('\n');
  return `Assistant : ${m.text}`;
}

export function buildTriageRequest(args: {
  userId?: number;
  cards: CreationCard[];
  messages: TriageMessage[];
  profiles: FileProfile[];
  mustPropose: boolean;
  brief?: Brief | null;
  candidates?: Candidate[];
  threshold?: number;
  justification?: boolean;
  /** Conversation d'une solution existante : mise à jour du cahier, sans scénarios. */
  solution?: { name: string; components: string[] } | null;
}): LlmRequest {
  // Textes : prompts/triage.yaml.
  const types = args.cards.map((c) => {
    const scope = scopeOf(c, args.userId);
    return renderPrompt('triage', 'type', {
      identifiant: c.id,
      workflow: c.kind === 'workflow',
      agent: c.kind === 'agent',
      titre: c.title,
      description: c.description,
      cadre: scope ? scope.replace(/^/gm, '    ') : '',
    });
  });
  const system = renderPrompt('triage', 'system', {
    types: types.join('\n'),
    questions_max: TRIAGE_MAX_QUESTIONS,
    doit_proposer: args.mustPropose,
    seuil: args.threshold ?? confidenceThreshold(),
    justification: Boolean(args.justification),
    evolution: Boolean(args.solution),
    solution: args.solution ? `« ${args.solution.name} » :\n${args.solution.components.join('\n')}` : '',
  });
  const user = renderPrompt('triage', 'user', {
    cahier: briefText(args.brief ?? null),
    existants: (args.candidates ?? []).map(candidateLine).join('\n'),
    echange: args.messages.map(exchangeLine).join('\n'),
    donnees: buildDataBlock(args.profiles),
  });
  return { purpose: 'triage', system, messages: [{ role: 'user', content: user }], json: true, temperature: 0.1 };
}

/** Au démarrage : échanges interrompus par l'arrêt du serveur, puis suppression de ceux de plus de 24 h et de leurs fichiers. */
export function cleanupTriage(maxAgeHours = 24) {
  run("UPDATE triage_sessions SET status = 'error', error = ? WHERE status = 'working'", ["L'analyse a été interrompue par un redémarrage de la Forge. Renvoyez votre message."]);
  // La conversation d'une solution lui appartient : gardée tant que la solution existe (décision 21).
  const kept = "SELECT triage_id FROM solutions WHERE triage_id IS NOT NULL AND status <> 'dissolved'";
  run(`DELETE FROM triage_sessions WHERE created_at < datetime('now', ?) AND id NOT IN (${kept})`, [`-${maxAgeHours} hours`]);
  const keep = new Set(all<{ triage_id: string }>(kept).map((x) => x.triage_id));
  const root = resolve(dataDir(), 'triage');
  if (!existsSync(root)) return;
  for (const d of readdirSync(root)) {
    const p = resolve(root, d);
    if (!keep.has(d) && Date.now() - statSync(p).mtimeMs > maxAgeHours * 3600_000) rmSync(p, { recursive: true, force: true });
  }
}
