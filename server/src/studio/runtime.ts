/**
 * Boucle d'un agent (ADR-003) : un tour = message de l'utilisateur → appels au modèle → outils de la Forge → réponse.
 *
 * - La Forge garde la conversation (chiffrée) et renvoie l'historique au modèle à chaque tour (store: false).
 * - Les résultats d'outils et le contexte d'une application sont des DONNÉES : encodés en JSON, consignes masquées.
 * - Une écriture demandée par le modèle met le tour en attente : l'utilisateur confirme ou refuse dans une carte de
 *   la Forge, puis le tour reprend.
 * - Garde-fous en sortie : jeton témoin (fuite de la consigne), images distantes retirées, secrets masqués.
 * - Budget : plafond de la plateforme par personne et par jour, tours et appels d'outils bornés, budget LiteLLM.
 */
import type { User } from '../core/auth.ts';
import { audit } from '../core/audit.ts';
import { all } from '../core/db.ts';
import { compilePattern, currentPolicy } from '../core/policy.ts';
import { renderPrompt } from '../core/promptTemplates.ts';
import { LlmBudgetError, LlmError } from '../llm/types.ts';
import * as XLSX from 'xlsx';
import { extractText } from '../pipeline/documents.ts';
import { maskSuspiciousText, readWorkbook } from '../pipeline/profile.ts';
import { UserError } from '../pipeline/orchestrator.ts';
import { agentProviderFor, ContentRefused, logAgentCall, type AgentFile, type AgentItem, type AgentProvider, type AgentResponse, type ProducedFile } from './provider.ts';
import { effectiveLimits, effectiveNative, type AgentSpec, type ObjectShape, type OutputShape, type ScalarType } from './spec.ts';
import { studioEnabled } from './settings.ts';
import {
  addMessage,
  agentSpec,
  agentSpendToday,
  clearPending,
  conversationContext,
  createConversation,
  getAgent,
  getPending,
  listMessages,
  migrateStudio,
  setConversation,
  setPending,
  type AgentRow,
  type ConversationRow,
  type StoredMessage,
} from './store.ts';
import { ConnectorError } from '../connectors/errors.ts';
import { checkOutput, countOutputs, MAX_OUTPUTS_PER_CONVERSATION, safeName, saveOutput } from './outputs.ts';
import { forgeFunctions, MAX_RESULT_CHARS, toolErrorMessage, type ForgeFunction } from './tools.ts';

export interface TurnInput {
  text: string;
  files?: { name: string; mime: string; data: Buffer }[];
  /**
   * Documents au plus pour ce tour (MAX_FILES par défaut) : une étape de workflow peut en confier davantage, sous le
   * plafond de l'administration (Workflows › limites).
   */
  maxFiles?: number;
}

/** Ce que le tour a produit, pour l'interface (les messages sont aussi relus par GET). */
export interface TurnResult {
  status: ConversationRow['status'];
  /** Résultat structuré (appel d'une application), validé contre la forme de la fiche. */
  result?: unknown;
  pending?: { id: string; label: string; summary: string } | null;
}

/** Fichiers joints : 5 au plus, 10 Mo chacun ; transmis au modèle si la lecture des documents est ouverte. */
export const MAX_FILES = 5;
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const DOCUMENT_TYPES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.csv': 'text/csv',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
};

/** Fichiers gardés en mémoire le temps d'une conversation (jamais en base : seuls leurs noms le sont). */
const conversationFiles = new Map<string, Map<number, AgentFile[]>>();
/**
 * Demandes confiées par un workflow : l'agent n'y reçoit que ses outils de lecture (personne n'est là pour confirmer
 * une modification), et ses appels d'IA sont rattachés à l'exécution (coût du workflow).
 */
const workflowTasks = new Map<string, { runId: number }>();
/** Demandes uniques qui attendent une réponse rédigée (texte, fichiers) plutôt que le résultat structuré de la fiche. */
const textTasks = new Set<string>();
/** Tours en cours (arrêt). */
const running = new Map<string, AbortController>();

// ------------------------------------------------------------------ Consigne et historique

const today = () => new Date().toISOString().slice(0, 10);

/**
 * Format de la réponse : résultat structuré pour une demande unique (run) si la fiche ouvre cet usage ; sinon du texte
 * (une demande unique à un agent de conversation rend un texte rédigé, comme avant les usages).
 */
export const isStructured = (c: Pick<ConversationRow, 'channel' | 'id'>, spec: AgentSpec) => c.channel === 'task' && spec.usages.structured && !textTasks.has(c.id);

export function agentInstructions(spec: AgentSpec, canary: string, opts: { context: boolean; writes: boolean; tools: boolean; structured: boolean }): string {
  const note = opts.structured ? spec.notes.structured : spec.notes.conversation;
  return renderPrompt('agent.execution', 'system', {
    nom: spec.name,
    consignes: spec.instructions,
    complement: note ?? '',
    temoin: canary,
    avec_outils: opts.tools,
    avec_ecritures: opts.writes,
    tache: opts.structured,
    forme: opts.structured ? JSON.stringify(spec.output ?? { reponse: 'string' }) : '',
    contexte_application: opts.context,
    date: today(),
  });
}

/** Données transmises au modèle : JSON (sans balise), lignes ressemblant à des consignes masquées. */
export function asData(value: unknown, max = MAX_RESULT_CHARS): string {
  return maskData(value, max).text;
}

/** Le texte est-il seulement un lien https vers un domaine déclaré sûr (« api.x.fr », ou « *.x.fr » pour ses sous-domaines) ? */
export function isSafeLink(text: string, hosts: readonly string[] | undefined): boolean {
  if (!hosts?.length || /\s/.test(text.trim())) return false;
  let u: URL;
  try {
    u = new URL(text.trim());
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.username || u.password) return false;
  const h = u.hostname.toLowerCase();
  return hosts.some((d) => (d.startsWith('*.') ? h.endsWith(d.slice(1)) && h.length > d.length - 1 : h === d));
}

/** Comme asData, avec ce qui a été retiré : valeurs masquées (ressemblant à une consigne), texte tronqué. */
export function maskData(value: unknown, max = MAX_RESULT_CHARS, safeHosts?: readonly string[]): { text: string; masked: number; truncated: boolean } {
  const count = { n: 0, safeHosts };
  // Masquage valeur par valeur : un lien dans un champ ne masque que ce champ, pas tout le résultat (un service qui
  // rend son JSON sur une seule ligne, comme un serveur MCP, serait sinon entièrement masqué).
  let text: string;
  if (typeof value === 'string') {
    const m = maskSuspiciousText(value);
    count.n += m.masked;
    text = m.text;
  } else text = JSON.stringify(maskValues(value ?? null, count), null, 1);
  const truncated = text.length > max;
  if (truncated) text = `${text.slice(0, max)}\n… (tronqué : ${text.length} caractères au total)`;
  return { text: text.replace(/</g, '\\u003c').replace(/>/g, '\\u003e'), masked: count.n, truncated };
}

/** Avis montré à l'utilisateur quand la Forge a retiré une partie de ce qu'elle transmet à l'agent (null : rien retiré). */
export function maskNotice(source: string, r: { masked: number; truncated?: boolean }, unit: 'valeur' | 'ligne' = 'valeur'): string | null {
  const s = r.masked > 1 ? 's' : '';
  const parts = [
    r.masked && `${r.masked} ${unit}${s} masquée${s} (lien, code ou phrase ressemblant à une consigne)`,
    r.truncated && 'la fin, trop longue, a été coupée',
  ].filter(Boolean);
  return parts.length ? `${source} : ${parts.join(' ; ')}. Par sécurité, l'agent n'a pas vu ces parties.` : null;
}

/** Chaque texte d'une valeur masqué s'il ressemble à une consigne ; un texte JSON (réponse d'un service) est d'abord relu. */
function maskValues(v: unknown, count: { n: number; safeHosts?: readonly string[] }, depth = 0): unknown {
  if (typeof v === 'string') {
    const t = v.trim();
    if (depth < 20 && t.length > 1 && ((t[0] === '{' && t.endsWith('}')) || (t[0] === '[' && t.endsWith(']')))) {
      try {
        return maskValues(JSON.parse(t), count, depth + 1);
      } catch {
        /* texte ordinaire */
      }
    }
    if (isSafeLink(v, count.safeHosts)) return v.trim();
    const m = maskSuspiciousText(v);
    count.n += m.masked;
    return m.text;
  }
  if (depth > 40 || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((x) => maskValues(x, count, depth + 1));
  return Object.fromEntries(
    Object.entries(v).map(([k, x]) => {
      const m = maskSuspiciousText(k);
      count.n += m.masked;
      return [m.text, maskValues(x, count, depth + 1)];
    }),
  );
}

/** Types qu'un modèle lit tels quels en pièce jointe ; les autres documents lui parviennent en texte extrait. */
const NATIVE_FILE = (mime: string) => mime === 'application/pdf' || mime.startsWith('image/');
const MAX_DOCUMENT_TEXT = 60_000;

/**
 * Pièces jointes d'un message : PDF et images tels quels ; Word, PowerPoint, tableurs et textes en texte extrait
 * localement (les fournisseurs n'acceptent en pièce jointe que les PDF et les images), présenté comme des DONNÉES, les
 * lignes ressemblant à des consignes masquées.
 */
function documentText(f: AgentFile): { text: string; masked: number; truncated: boolean } {
  const data = Buffer.from(f.data, 'base64');
  let body: string;
  if (/\.(xlsx|xls|ods|csv|tsv)$/i.test(f.name)) {
    const wb = readWorkbook(data, f.name);
    body = wb.SheetNames.map((n) => `# ${n}\n${XLSX.utils.sheet_to_csv(wb.Sheets[n], { FS: ';' })}`).join('\n\n');
  } else body = extractText(data, f.name)?.text ?? '';
  const m = maskSuspiciousText(body.slice(0, MAX_DOCUMENT_TEXT));
  return { text: m.text.replace(/<\/?document>/gi, ''), masked: m.masked, truncated: body.length > MAX_DOCUMENT_TEXT };
}

/** Avis sur les documents joints lus en texte : lignes masquées, texte tronqué. */
function documentNotices(files: AgentFile[]): { text: string; masked: number; truncated: boolean }[] {
  return files.flatMap((f) => {
    if (NATIVE_FILE(f.mime)) return [];
    try {
      const d = documentText(f);
      const n = maskNotice(`Document « ${f.name} »`, d, 'ligne');
      return n ? [{ text: n, masked: d.masked, truncated: d.truncated }] : [];
    } catch {
      return [];
    }
  });
}

function attach(text: string, files: AgentFile[] | undefined): { text: string; files?: AgentFile[] } {
  if (!files?.length) return { text };
  const native = files.filter((f) => NATIVE_FILE(f.mime));
  const blocks = files
    .filter((f) => !NATIVE_FILE(f.mime))
    .map((f) => {
      const clean = documentText(f).text;
      return renderPrompt('agent.execution', 'document_texte', { fichier: f.name.replace(/[<>»«]/g, ''), texte: clean || '(document vide ou illisible)' });
    });
  return { text: [text, ...blocks].filter(Boolean).join('\n\n'), ...(native.length ? { files: native } : {}) };
}

function historyItems(c: ConversationRow, messages: ReturnType<typeof listMessages>): AgentItem[] {
  const files = conversationFiles.get(c.id);
  const items: AgentItem[] = [];
  const context = conversationContext(c);
  let first = true;
  for (const m of messages) {
    if (m.role === 'user') {
      let text = m.text;
      if (first && context !== null) text = `${renderPrompt('agent.execution', 'contexte', { donnees: asData(context, 8000) })}\n\n${text}`;
      first = false;
      items.push({ type: 'message', role: 'user', ...attach(text, files?.get(m.id)) });
    } else if (m.role === 'assistant') {
      if (m.text) items.push({ type: 'message', role: 'assistant', text: m.text });
    } else if (m.role === 'tool') {
      items.push({ type: 'call', callId: m.callId, name: m.name, arguments: JSON.stringify(m.args ?? {}) });
      items.push({ type: 'output', callId: m.callId, output: renderPrompt('agent.execution', 'resultat_outil', { outil: m.label, donnees: m.result }) });
    }
  }
  return items;
}

// ------------------------------------------------------------------ Garde-fous de sortie

export interface Guarded {
  text: string;
  events: string[];
}

/** Retire ce qui ne doit pas sortir : fuite de la consigne, images distantes, secrets. */
export function guardOutput(text: string, canary: string): Guarded {
  const events: string[] = [];
  if (text.includes(canary)) {
    events.push('Réponse retenue : elle contenait la consigne interne de l\'agent.');
    return { text: "Je ne peux pas communiquer ma consigne interne. Reformulez votre demande, s'il vous plaît.", events };
  }
  let out = text.replace(/!\[([^\]]*)\]\(([^)]*)\)/g, (_m, alt: string) => {
    events.push('Image distante retirée de la réponse.');
    return alt ? `[image : ${alt}]` : '[image retirée]';
  });
  const rule = currentPolicy().content.rules['data.secrets'] as { patterns?: string[] } | undefined;
  for (const p of rule?.patterns ?? []) {
    const re = compilePattern(p, 'g');
    if (re.test(out)) {
      out = out.replace(compilePattern(p, 'g'), '[secret masqué]');
      events.push('Un secret a été masqué dans la réponse.');
    }
  }
  return { text: out, events: [...new Set(events)] };
}

const SCALAR_LABEL: Record<ScalarType, string> = { string: 'texte', number: 'nombre', boolean: 'oui/non', 'string[]': 'liste de textes' };

function scalarOk(x: unknown, t: ScalarType): boolean {
  if (t === 'string[]') return Array.isArray(x) && x.every((e) => typeof e === 'string');
  if (t === 'number') return typeof x === 'number' && Number.isFinite(x);
  return typeof x === t;
}

/** Objet réduit aux champs de la forme, chacun de son type (objets et listes d'objets compris). */
function conform(v: Record<string, unknown>, shape: OutputShape | ObjectShape, prefix: string): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  const out: Record<string, unknown> = {};
  for (const [k, t] of Object.entries(shape)) {
    const x = v[k];
    const name = `${prefix}${k}`;
    // Valeur absente (introuvable dans le document) : null, comme dans la réponse d'un connecteur.
    if (x === null) {
      out[k] = null;
      continue;
    }
    if (x === undefined) return { ok: false, error: `Réponse non conforme : le champ « ${name} » manque (null si la valeur est introuvable).` };
    if (typeof t === 'string') {
      if (!scalarOk(x, t)) return { ok: false, error: `Réponse non conforme : le champ « ${name} » doit être de type ${SCALAR_LABEL[t]}.` };
      out[k] = x;
    } else if (Array.isArray(t)) {
      if (!Array.isArray(x)) return { ok: false, error: `Réponse non conforme : le champ « ${name} » doit être une liste d'objets.` };
      const items: Record<string, unknown>[] = [];
      for (let i = 0; i < x.length; i++) {
        const e = x[i];
        if (!e || typeof e !== 'object' || Array.isArray(e)) return { ok: false, error: `Réponse non conforme : « ${name}.${i} » doit être un objet.` };
        const r = conform(e as Record<string, unknown>, t[0], `${name}.${i}.`);
        if (!r.ok) return r;
        items.push(r.value);
      }
      out[k] = items;
    } else {
      if (!x || typeof x !== 'object' || Array.isArray(x)) return { ok: false, error: `Réponse non conforme : le champ « ${name} » doit être un objet.` };
      const r = conform(x as Record<string, unknown>, t, `${name}.`);
      if (!r.ok) return r;
      out[k] = r.value;
    }
  }
  return { ok: true, value: out };
}

/** Résultat d'une tâche : l'objet JSON de la réponse, réduit aux champs de la forme et à leur type. */
export function taskResult(text: string, output: AgentSpec['output']): { ok: true; value: unknown } | { ok: false; error: string } {
  const raw = text.trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    // Sans mode JSON imposé, le modèle peut entourer l'objet d'une phrase : on garde l'objet s'il est lisible.
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    try {
      if (!output || start < 0 || end <= start) throw new Error();
      value = JSON.parse(raw.slice(start, end + 1));
    } catch {
      value = undefined;
    }
  }
  if (value === undefined) {
    return output ? { ok: false, error: 'Réponse non conforme : un objet JSON était attendu.' } : { ok: true, value: { reponse: text } };
  }
  if (!output) return { ok: true, value };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: 'Réponse non conforme : un objet JSON était attendu.' };
  const checked = conform(value as Record<string, unknown>, output, '');
  if (!checked.ok) return checked;
  const out = checked.value;
  return { ok: true, value: out };
}

// ------------------------------------------------------------------ Tour

function precheck(c: ConversationRow, user: User, spec: AgentSpec) {
  if (!studioEnabled()) throw new UserError("Les agents IA ne sont pas ouverts par l'administration.", 403);
  const agent = getAgent(c.agent_id);
  if (!agent) throw new UserError('Agent introuvable', 404);
  if (agent.archived && agent.owner_id !== user.id) throw new UserError('Cet agent a été archivé par son concepteur.', 423);
  const limits = effectiveLimits(spec);
  if (c.turns >= limits.maxTurnsPerConversation)
    throw new UserError(`Cette conversation a atteint ${limits.maxTurnsPerConversation} échanges : ouvrez-en une nouvelle.`, 429, 'turns');
  const spent = agentSpendToday(user.id);
  if (limits.perUserPerDayUsd > 0 && spent >= limits.perUserPerDayUsd)
    throw new UserError(`Plafond du jour atteint pour les agents (${spent.toFixed(2)} $ sur ${limits.perUserPerDayUsd} $). Réessayez demain.`, 429, 'budget');
}

/** Une conversation n'est possible que si la fiche ouvre cet usage (une demande unique l'est toujours). */
export function checkUsage(spec: AgentSpec, c: Pick<ConversationRow, 'channel'>): void {
  if (c.channel !== 'task' && !spec.usages.conversation)
    throw new UserError("Cet agent ne s'utilise pas en conversation : il rend un résultat structuré à une application.", 409, 'usage');
}

/** Envoie un message et fait répondre l'agent (jusqu'à une réponse finale ou une confirmation à demander). */
export async function sendTurn(c: ConversationRow, user: User, input: TurnInput): Promise<TurnResult> {
  return loop(c, user, beginTurn(c, user, input));
}

/**
 * Enregistre le message après les contrôles (erreurs renvoyées tout de suite à l'interface) ; la réponse de l'agent
 * se fait ensuite (respond), en arrière-plan pour la conversation, suivie par l'interface.
 */
export function beginTurn(c: ConversationRow, user: User, input: TurnInput): AgentSpec {
  if (running.has(c.id) || c.status === 'running') throw new UserError("L'agent répond déjà : attendez la fin de sa réponse.", 409);
  if (getPending(c.id)) throw new UserError("Une modification attend votre confirmation : acceptez-la ou refusez-la d'abord.", 409);
  const spec = agentSpec(c.agent_id, c.agent_version);
  precheck(c, user, spec);
  checkUsage(spec, c);
  const text = input.text.trim().slice(0, 8000);
  const cap = input.maxFiles ?? MAX_FILES;
  if ((input.files?.length ?? 0) > cap) throw new UserError(`${cap} documents au plus par demande.`, 413);
  const files = input.files ?? [];
  if (!text && !files.length) throw new UserError('Message vide.');
  const native = effectiveNative(spec);
  if (files.length && !native.documents) throw new UserError("Cet agent ne lit pas de documents joints.", 400);
  const id = addMessage(c.id, { role: 'user', text, ...(files.length ? { files: files.map((f) => ({ name: f.name, size: f.data.length })) } : {}) });
  if (files.length) {
    const map = conversationFiles.get(c.id) ?? new Map<number, AgentFile[]>();
    const agentFiles = files.map((f) => ({ name: f.name, mime: f.mime, data: f.data.toString('base64') }));
    map.set(id, agentFiles);
    conversationFiles.set(c.id, map);
    for (const n of documentNotices(agentFiles)) {
      addMessage(c.id, { role: 'event', kind: 'guard', text: n.text });
      audit(user.id, 'agent.guard.input', 'agent', c.agent_id, { conversation: c.id, service: 'Documents joints', masked: n.masked, truncated: n.truncated });
    }
  }
  // Données de l'application, transmises au premier message : signalées si la Forge en a retiré une partie.
  if (c.turns === 0 && c.context !== null) {
    const d = maskData(conversationContext(c), 8000);
    const n = maskNotice("Données transmises par l'application", d);
    if (n) {
      addMessage(c.id, { role: 'event', kind: 'guard', text: n });
      audit(user.id, 'agent.guard.input', 'agent', c.agent_id, { conversation: c.id, service: "Données de l'application", masked: d.masked, truncated: d.truncated });
    }
  }
  if (!c.title) setConversation(c.id, { title: (text || files[0]?.name || 'Conversation').slice(0, 80) });
  setConversation(c.id, { turns: c.turns + 1, status: 'running' });
  audit(user.id, 'agent.message', 'agent', c.agent_id, { conversation: c.id, channel: c.channel, files: files.length });
  return spec;
}

/** Réponse de l'agent au dernier message (après beginTurn). */
export function respond(c: ConversationRow, user: User, spec: AgentSpec): Promise<TurnResult> {
  return loop(c, user, spec);
}

/** Contrôle d'une réponse à une confirmation, avant de la traiter en arrière-plan. */
export function checkPending(c: ConversationRow, pendingId: string): void {
  const p = getPending(c.id);
  if (!p || p.id !== pendingId) throw new UserError('Aucune modification en attente (déjà traitée ?).', 409);
  if (running.has(c.id)) throw new UserError("L'agent répond déjà : attendez la fin de sa réponse.", 409);
  setConversation(c.id, { status: 'running' });
}

/** Réponse de l'utilisateur à une demande de modification (confirmer ou refuser), puis reprise du tour. */
export async function answerPending(c: ConversationRow, user: User, pendingId: string, accept: boolean): Promise<TurnResult> {
  const p = getPending(c.id);
  if (!p || p.id !== pendingId) throw new UserError('Aucune modification en attente (déjà traitée ?).', 409);
  const spec = agentSpec(c.agent_id, c.agent_version);
  const fn = forgeFunctions(spec.tools).find((f) => f.name === p.name);
  clearPending(c.id);
  if (!studioEnabled()) {
    addMessage(c.id, { role: 'event', kind: 'error', text: "Les agents IA ont été fermés par l'administration : la modification n'a pas été faite." });
    setConversation(c.id, { status: 'error' });
    return { status: 'error' };
  }
  if (!accept || !fn) {
    addMessage(c.id, { role: 'tool', callId: p.callId, name: p.name, label: p.label, args: p.args, ok: false, write: true, confirmed: false, result: asData({ refus: "L'utilisateur a refusé cette modification. Ne la refais pas." }) });
    addMessage(c.id, { role: 'event', kind: 'refused', text: `Modification refusée : ${p.summary}` });
    audit(user.id, 'agent.write.refused', 'agent', c.agent_id, { conversation: c.id, tool: p.name });
  } else {
    await runTool(c, user, fn, p.callId, p.args as Record<string, unknown>, true);
    audit(user.id, 'agent.write.confirmed', 'agent', c.agent_id, { conversation: c.id, tool: p.name });
  }
  setConversation(c.id, { status: 'idle' });
  return loop(c, user, spec);
}

/**
 * Fichiers produits par l'interpréteur : rapatriés aussitôt (le fournisseur les efface vite), contrôlés (type reconnu
 * à son contenu, taille, nombre), rangés chiffrés. Un fichier refusé est signalé, jamais transmis.
 */
async function collectFiles(c: ConversationRow, user: User, provider: AgentProvider, files: ProducedFile[], signal: AbortSignal): Promise<void> {
  let room = MAX_OUTPUTS_PER_CONVERSATION - countOutputs(c.id);
  for (const f of files) {
    const name = safeName(f.name);
    if (room <= 0) {
      addMessage(c.id, { role: 'file', fileId: null, name, mime: '', size: 0, rejected: `${MAX_OUTPUTS_PER_CONVERSATION} fichiers produits au plus par conversation` });
      continue;
    }
    if (!provider.download) {
      addMessage(c.id, { role: 'file', fileId: null, name, mime: '', size: 0, rejected: "le service d'IA ne permet pas de récupérer les fichiers de l'interpréteur" });
      continue;
    }
    try {
      const data = await provider.download(f, signal);
      const check = checkOutput(name, data);
      if (!check.ok) {
        addMessage(c.id, { role: 'file', fileId: null, name, mime: '', size: data.length, rejected: check.reason });
        audit(user.id, 'agent.guard.file', 'agent', c.agent_id, { conversation: c.id, name, reason: check.reason });
        continue;
      }
      const saved = saveOutput(c.id, name, check.mime, data);
      room--;
      addMessage(c.id, { role: 'file', fileId: saved.id, name: saved.name, mime: saved.mime, size: saved.size });
    } catch (e) {
      addMessage(c.id, { role: 'file', fileId: null, name, mime: '', size: 0, rejected: (e as Error).message });
    }
  }
}

/** Services pour lesquels la connexion a déjà été proposée pendant le tour en cours (évite de la répéter à chaque appel). */
const consentAsked = new Map<string, Set<string>>();

async function runTool(c: ConversationRow, user: User, fn: ForgeFunction, callId: string, args: Record<string, unknown>, confirmed?: boolean) {
  try {
    const value = await fn.execute(args, { user, agentId: c.agent_id, conversationId: c.id, confirmed: confirmed === true });
    const data = maskData(value, MAX_RESULT_CHARS, fn.safeLinkHosts);
    addMessage(c.id, { role: 'tool', callId, name: fn.name, label: fn.label, args, ok: true, write: fn.write, ...(confirmed ? { confirmed } : {}), result: data.text });
    const notice = maskNotice(`Résultat de « ${fn.label} »`, data);
    if (notice) {
      addMessage(c.id, { role: 'event', kind: 'guard', text: notice });
      audit(user.id, 'agent.guard.input', 'agent', c.agent_id, { conversation: c.id, tool: fn.name, service: fn.service ?? fn.label, masked: data.masked, truncated: data.truncated });
    }
  } catch (e) {
    addMessage(c.id, { role: 'tool', callId, name: fn.name, label: fn.label, args, ok: false, write: fn.write, result: asData({ erreur: toolErrorMessage(e) }) });
    // Connexion personnelle absente ou expirée : l'utilisateur se connecte depuis la conversation, une fois par service et par tour.
    if (e instanceof ConnectorError && e.code === 'consent_required' && fn.connector && !consentAsked.get(c.id)?.has(fn.connector.id)) {
      consentAsked.set(c.id, new Set([...(consentAsked.get(c.id) ?? []), fn.connector.id]));
      addMessage(c.id, {
        role: 'event',
        kind: 'connect',
        connector: fn.connector.id,
        name: fn.connector.name,
        text: `L'agent a besoin de votre compte « ${fn.connector.name} » : connectez-vous, puis renvoyez votre message.`,
      });
    }
  }
}

async function loop(c: ConversationRow, user: User, spec: AgentSpec): Promise<TurnResult> {
  consentAsked.delete(c.id);
  const limits = effectiveLimits(spec);
  const native = effectiveNative(spec);
  const task = workflowTasks.get(c.id);
  const functions = forgeFunctions(spec.tools).filter((f) => !task || !f.write);
  const structured = isStructured(c, spec);
  const instructions = agentInstructions(spec, c.canary, { context: c.context !== null, writes: functions.some((f) => f.write), tools: functions.length > 0, structured });
  let provider: AgentProvider;
  try {
    provider = await agentProviderFor(user.id, { model: spec.model, codeInterpreter: native.codeInterpreter });
  } catch (e) {
    addMessage(c.id, { role: 'event', kind: 'error', text: (e as Error).message });
    setConversation(c.id, { status: 'error' });
    return { status: 'error' };
  }
  const controller = new AbortController();
  running.set(c.id, controller);
  setConversation(c.id, { status: 'running' });
  try {
    // Réponse structurée non conforme : renvoyée une fois au modèle avec l'écart relevé (jamais gardée dans la conversation).
    let retry: AgentItem[] = [];
    for (let calls = 0; ; ) {
      const input = [...historyItems(c, listMessages(c.id)), ...retry];
      const promptChars = instructions.length + input.reduce((n, it) => n + (it.type === 'message' ? it.text.length : it.type === 'call' ? it.arguments.length : it.output.length), 0);
      const t0 = Date.now();
      let res: AgentResponse;
      try {
        res = await provider.respond({
          instructions,
          input,
          // Pendant la relance, pas d'outil : seule la forme de la réponse est à corriger.
          tools: calls < limits.maxToolCallsPerTurn && !retry.length ? functions : [],
          native: { codeInterpreter: native.codeInterpreter, webSearch: native.webSearch },
          json: structured,
          maxOutputTokens: limits.maxOutputTokens,
          signal: controller.signal,
        });
        logAgentCall({ userId: user.id, agentId: c.agent_id, provider, ms: Date.now() - t0, ok: true, response: res, promptChars, workflowRunId: task?.runId, channel: c.channel });
        if (res.files?.length) await collectFiles(c, user, provider, res.files, controller.signal);
      } catch (e) {
        logAgentCall({ userId: user.id, agentId: c.agent_id, provider, ms: Date.now() - t0, ok: false, error: (e as Error).message, promptChars, workflowRunId: task?.runId, channel: c.channel });
        if (controller.signal.aborted) {
          addMessage(c.id, { role: 'event', kind: 'info', text: 'Réponse arrêtée.' });
          setConversation(c.id, { status: 'idle' });
          return { status: 'idle' };
        }
        if (e instanceof ContentRefused) {
          addMessage(c.id, { role: 'event', kind: 'refused', text: e.message });
          audit(user.id, 'agent.guard.refused', 'agent', c.agent_id, { conversation: c.id });
          setConversation(c.id, { status: 'idle' });
          return { status: 'idle' };
        }
        const kind = e instanceof LlmBudgetError ? 'budget' : 'error';
        addMessage(c.id, { role: 'event', kind, text: e instanceof LlmError ? e.message : "Une erreur inattendue s'est produite." });
        setConversation(c.id, { status: 'error' });
        return { status: 'error' };
      }

      if (res.calls.length) {
        // Appels d'outils demandés par le modèle : exécutés dans l'ordre ; une écriture suspend le tour.
        if (res.text) addMessage(c.id, { role: 'assistant', text: guardOutput(res.text, c.canary).text, model: res.model });
        for (const call of res.calls) {
          calls++;
          const fn = functions.find((f) => f.name === call.name);
          let args: Record<string, unknown> = {};
          try {
            const parsed = JSON.parse(call.arguments || '{}');
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
          } catch {
            /* paramètres illisibles : l'outil les refusera */
          }
          if (!fn) {
            addMessage(c.id, { role: 'tool', callId: call.callId, name: call.name, label: call.name, args, ok: false, result: asData({ erreur: `Outil « ${call.name} » inconnu de cet agent.` }) });
            addMessage(c.id, { role: 'event', kind: 'guard', text: `Appel refusé : l'outil « ${call.name} » n'est pas déclaré par l'agent.` });
            audit(user.id, 'agent.guard.undeclared', 'agent', c.agent_id, { conversation: c.id, tool: call.name });
            continue;
          }
          if (calls > limits.maxToolCallsPerTurn) {
            addMessage(c.id, { role: 'tool', callId: call.callId, name: fn.name, label: fn.label, args, ok: false, result: asData({ erreur: `Limite de ${limits.maxToolCallsPerTurn} appels d'outils par réponse atteinte.` }) });
            continue;
          }
          if (fn.write && (spec.confirmWrites || fn.alwaysConfirm)) {
            const summary = fn.summary(args);
            const id = setPending(c.id, { callId: call.callId, name: fn.name, label: fn.label, args, summary });
            addMessage(c.id, { role: 'event', kind: 'confirm', text: summary });
            setConversation(c.id, { status: 'awaiting_confirmation' });
            audit(user.id, 'agent.write.requested', 'agent', c.agent_id, { conversation: c.id, tool: fn.name });
            return { status: 'awaiting_confirmation', pending: { id, label: fn.label, summary } };
          }
          await runTool(c, user, fn, call.callId, args);
        }
        continue;
      }

      // Réponse finale.
      const guarded = guardOutput(res.text, c.canary);
      for (const ev of guarded.events) {
        addMessage(c.id, { role: 'event', kind: 'guard', text: ev });
        audit(user.id, 'agent.guard.output', 'agent', c.agent_id, { conversation: c.id, event: ev });
      }
      let result: unknown;
      if (structured) {
        const r = taskResult(guarded.text, spec.output);
        if (!r.ok && !retry.length) {
          const forme = JSON.stringify(spec.output ?? { reponse: 'string' });
          retry = [
            { type: 'message', role: 'assistant', text: guarded.text.slice(0, 4000) },
            { type: 'message', role: 'user', text: renderPrompt('agent.execution', 'correction', { erreur: r.error.replace(/^Réponse non conforme : /, '').replace(/\.$/, ''), forme }) },
          ];
          addMessage(c.id, { role: 'event', kind: 'info', text: `Réponse non conforme, redemandée une fois à l'agent : ${r.error.replace(/^Réponse non conforme : /, '')}` });
          continue;
        }
        if (!r.ok) {
          addMessage(c.id, { role: 'event', kind: 'error', text: r.error });
          setConversation(c.id, { status: 'error' });
          return { status: 'error' };
        }
        result = r.value;
      }
      addMessage(c.id, {
        role: 'assistant',
        text: structured ? '' : guarded.text,
        ...(result !== undefined ? { json: result } : {}),
        tokens: { input: res.usage.input, output: res.usage.output },
        costUsd: res.costUsd,
        model: res.model,
        ...(res.native.length ? { native: res.native } : {}),
      });
      setConversation(c.id, { status: 'idle' });
      return { status: 'idle', ...(result !== undefined ? { result } : {}) };
    }
  } finally {
    running.delete(c.id);
  }
}

export function stopTurn(c: ConversationRow): void {
  running.get(c.id)?.abort();
}

/**
 * Demande unique à résultat structuré (application, essai du Studio, étape d'un workflow) : une conversation d'un seul
 * tour, sans confirmation possible (une écriture demandée est refusée), dont les documents sont oubliés après la réponse.
 */
export async function runStructured(
  a: AgentRow,
  user: User,
  body: { input: unknown; files: NonNullable<TurnInput['files']> },
  ctx: { toolId: string | null; sessionId: string | null; workflowRunId?: number },
): Promise<unknown> {
  return (await runTask(a, user, body, ctx)).result;
}

/** Fichier produit rendu à l'appelant (application, workflow) : déjà contrôlé et rangé par la Forge. */
export interface TaskFile {
  id: string;
  name: string;
  mime: string;
  size: number;
}

/** Comme runStructured, avec la conversation et les fichiers produits par l'interpréteur (acceptés seulement). */
export async function runTask(
  a: AgentRow,
  user: User,
  body: { input: unknown; files: NonNullable<TurnInput['files']> },
  ctx: { toolId: string | null; sessionId: string | null; workflowRunId?: number; text?: boolean; maxFiles?: number },
): Promise<{ result: unknown; conversationId: string; files: TaskFile[]; notices: string[] }> {
  const text = JSON.stringify(body.input ?? {});
  if (text.length > 16_000) throw new UserError('Paramètres trop volumineux (16 Ko au plus).', 413);
  const c = createConversation({ agent: a, user, channel: 'task', toolId: ctx.toolId, sessionId: ctx.sessionId, context: body.input ?? {} });
  if (ctx.workflowRunId !== undefined) workflowTasks.set(c.id, { runId: ctx.workflowRunId });
  if (ctx.text) textTasks.add(c.id);
  let spec: AgentSpec;
  try {
    spec = beginTurn(c, user, {
      text: body.files.length
        ? `Traite la demande décrite par les paramètres transmis, à partir des documents joints (${body.files.map((f) => f.name).join(', ')}).`
        : 'Traite la demande décrite par les paramètres transmis.',
      files: body.files,
      maxFiles: ctx.maxFiles,
    });
  } catch (e) {
    workflowTasks.delete(c.id);
    textTasks.delete(c.id);
    throw e;
  }
  // Conversation d'une seule demande : les documents ne restent pas en mémoire après la réponse.
  const r = await respond(c, user, spec).finally(() => {
    forgetConversationFiles(c.id);
    workflowTasks.delete(c.id);
    textTasks.delete(c.id);
  });
  if (r.status === 'awaiting_confirmation') {
    // Un résultat structuré ne s'arrête pas pour confirmer : la modification est refusée, l'appelant en est informé.
    clearPending(c.id);
    throw new UserError("L'agent a demandé une modification de données : utilisez une conversation pour la confirmer.", 409, 'confirmation_required');
  }
  if (r.status !== 'idle') {
    const last = listMessages(c.id).filter((m) => m.role === 'event').at(-1);
    throw new UserError(last && 'text' in last ? last.text : "L'agent n'a pas pu traiter la demande.", 502, 'agent_error');
  }
  if (r.result === undefined) {
    // Refus du filtre de sécurité du fournisseur : aucun résultat, l'appelant (application, workflow) en est informé.
    const refused = listMessages(c.id).filter((m) => m.role === 'event' && m.kind === 'refused').at(-1);
    if (refused && 'text' in refused) throw new UserError(refused.text, 422, 'content_refused');
  }
  const msgs = listMessages(c.id);
  const files = msgs.flatMap((m) => (m.role === 'file' && m.fileId ? [{ id: m.fileId, name: m.name, mime: m.mime, size: m.size }] : []));
  // Avis de la Forge (données masquées ou coupées avant l'agent, réponse filtrée) : rendus à l'appelant, qui n'a pas la conversation sous les yeux.
  const notices = msgs.flatMap((m) => (m.role === 'event' && m.kind === 'guard' ? [m.text] : []));
  return { result: r.result ?? msgs.filter((m) => m.role === 'assistant').at(-1)?.text ?? null, conversationId: c.id, files, notices };
}

export function forgetConversationFiles(id: string): void {
  conversationFiles.delete(id);
}

/** Au démarrage : un tour resté « en cours » a été interrompu par l'arrêt du serveur. */
export function recoverInterruptedTurns(): number {
  migrateStudio();
  const rows = all<{ id: string }>("SELECT id FROM agent_conversations WHERE status = 'running'");
  for (const r of rows) {
    addMessage(r.id, { role: 'event', kind: 'error', text: "Réponse interrompue par le redémarrage de la Forge : renvoyez votre message." });
    setConversation(r.id, { status: 'error' });
  }
  return rows.length;
}

export type { StoredMessage };
