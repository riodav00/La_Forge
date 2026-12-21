export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** Code renvoyé par le serveur (ex. consent_required : l'utilisateur doit se connecter au service). */
    readonly code?: string,
  ) {
    super(message);
  }
}

let advanced = false;
export function setAdvancedHeader(on: boolean) {
  advanced = on;
}

// Version de l'interface : si le serveur en sert une autre que celle chargée dans cet onglet (mise à jour), on le signale.
let loadedBuild: string | null = null;
export const BUILD_CHANGED = 'forge:nouvelle-version';
function noteBuild(build: string | null) {
  if (!build) return;
  if (!loadedBuild) loadedBuild = build;
  else if (build !== loadedBuild) window.dispatchEvent(new Event(BUILD_CHANGED));
}

export async function api<T = unknown>(path: string, opts: { method?: string; body?: unknown; form?: FormData } = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (advanced) headers['x-forge-advanced'] = '1';
  let body: BodyInit | undefined;
  if (opts.form) body = opts.form;
  else if (opts.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(opts.body);
  }
  let res: Response;
  try {
    res = await fetch(path, { method: opts.method ?? (body ? 'POST' : 'GET'), headers, body, credentials: 'same-origin' });
  } catch {
    // Échec réseau (« Failed to fetch ») : la demande n'a pas atteint la Forge.
    throw new ApiError(
      opts.form
        ? "La demande n'a pas pu être envoyée à la Forge : un fichier joint est peut-être illisible sur votre poste (fichier en ligne non téléchargé, déplacé ou modifié), ou la connexion a été coupée. Réessayez."
        : "La Forge ne répond pas (connexion coupée ou serveur en cours de redémarrage). Réessayez dans un instant.",
      0,
    );
  }
  noteBuild(res.headers.get('x-forge-build'));
  const text = await res.text();
  const data = text ? (() => { try { return JSON.parse(text); } catch { return text; } })() : null;
  if (!res.ok) throw new ApiError((data && (data as { error?: string }).error) || `Erreur ${res.status}`, res.status, (data as { code?: string } | null)?.code);
  return data as T;
}

export interface User {
  id: number;
  username: string;
  display_name: string;
  role: 'user' | 'admin';
}

export interface Card {
  id: string;
  /** « tool » : un outil HTML fabriqué par un module ; « workflow » : un workflow exécuté par la Forge. */
  kind?: 'tool' | 'workflow' | 'agent';
  title: string;
  description: string;
  icon: string;
  skill: string;
  examples: string[];
  moduleId: string;
  acceptedFiles: string[];
  filesRequired: boolean;
  /** Carte réservée à un parcours particulier (import) : absente du choix « Créer un outil ». */
  hidden?: boolean;
}

export type Light = 'green' | 'orange' | 'red' | 'na';

export interface UserReport {
  status: 'green' | 'orange' | 'red';
  lines: { label: string; status: Light; messages: string[] }[];
}

export interface CheckResult {
  ruleId: string;
  title: string;
  category: string;
  severity: 'blocking' | 'warning';
  verdict: 'pass' | 'fail' | 'skipped';
  findings: { message: string; location?: string; snippet?: string }[];
  note?: string;
}

export interface CheckReport {
  status: 'green' | 'orange' | 'red';
  blockingFailures: number;
  warnings: number;
  results: CheckResult[];
  policyVersion: number;
  depsVersion: number;
}

export interface TablePreview {
  name: string;
  headers: string[];
  rows: unknown[][];
  totalRows: number;
}

export interface FileProfile {
  fileName: string;
  kind?: 'table' | 'pdf' | 'docx' | 'pptx' | 'text' | 'json' | 'xml' | 'image';
  maskedCells: number;
  document?: { pages?: number; chars: number; structure?: string; excerpt: string; maskedLines: number; unreadable?: boolean };
  image?: { mimeType: string; width?: number; height?: number };
  sheets: { name: string; dataRows: number; columns: { letter: string; header: string; type: string }[]; sampleRows: string[][] }[];
}

export interface Plan {
  title: string;
  summary: string;
  steps: string[];
  toolName: string;
  toolDescription: string;
  /** L'analyse estime que le besoin relève plutôt d'un workflow : pourquoi. */
  workflow?: string;
}

export type BriefState = 'clair' | 'hypothese' | 'a_preciser';
/** Section du cahier du besoin ; `confirmed` : hypothèse confirmée par l'utilisateur. */
export type BriefSection = { state: BriefState; text: string; confirmed?: boolean };
/** Échange pour le schéma d'une solution : « user », « c1 »… (composants dans l'ordre) ou un libellé. */
export interface Flow {
  from: string;
  to: string;
  what: string;
}
export type ComponentKind = 'app' | 'workflow' | 'agent';

export interface TriageScenario {
  id: string;
  title: string;
  summary: string;
  components: { kind: ComponentKind; action: 'reuse' | 'adapt' | 'create'; ref?: string; name: string; role: string }[];
  exchanges: string;
  flows: Flow[];
  /** Indice de confiance (0 à 100) : probabilité que le scénario couvre le besoin. */
  confidence: number;
  covers: string[];
  notCovered: string[];
  aiReason: string;
  request: string;
  /** Niveau de sobriété calculé par la Forge (1 : rien à créer … 6 : solution). */
  level: number;
  solution: boolean;
  usesAi: boolean;
  /** Choisissable directement ; sinon, il faut justifier. */
  choosable: boolean;
}

/** Assistant de conception (ancien « Aide-moi à choisir ») : cahier du besoin, questions, scénarios. */
export interface Triage {
  id: string;
  messages: {
    role: 'user' | 'assistant';
    kind?: 'questions' | 'proposal' | 'justification' | 'brief';
    text: string;
    questions?: { question: string; choices: string[] }[];
    scenario?: string;
    files?: string[];
  }[];
  files: string[];
  /** L'IA analyse le besoin (tâche de fond) : avancement dans `log`. */
  working: boolean;
  error: string | null;
  log: ProgressStep[];
  /** Heure du serveur, pour caler les durées affichées. */
  now: number;
  brief: Record<string, BriefSection> | null;
  sections: { key: string; label: string }[];
  /** Sections à clarifier avant de fabriquer (ou faire évoluer) une solution. */
  unclear: { key: string; label: string; state: BriefState; text: string }[];
  /** Conversation d'une solution : elle met le cahier à jour, sans scénarios. */
  solution: { id: string; name: string; status: string; changed: boolean; evolutionPending: boolean } | null;
  levels: Record<number, string>;
  proposal: {
    scenarios: TriageScenario[];
    recommended: string;
    why: string;
    aiNeed: { needed: boolean; reason: string; checks: { question: string; answer: string; pointsToAi: boolean }[] };
    threshold: number;
    dropped: { title: string; reason: string }[];
    justificationReview?: { accepted: boolean; reason: string };
  } | null;
  candidates: { kind: ComponentKind; id: string; name: string; owned: boolean; catalog: boolean }[];
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'event';
  kind: string;
  text: string;
  data: Record<string, unknown> | null;
  at: string;
}

export interface ConversationSession {
  id: string;
  mode: 'new' | 'version' | 'duplicate' | 'import' | 'doc';
  status: string;
  version: number | null;
  createdAt: string;
  messages: ChatMessage[];
}

export interface ProgressStep {
  label: string;
  state: 'running' | 'done' | 'failed' | 'warning' | 'skipped';
  startedAt: number;
  endedAt?: number;
  estimateMs?: number;
  group?: string;
  details?: string[];
}

/** Brouillon : demande ni publiée ni abandonnée (éventuellement en cours de traitement sur le serveur). */
export interface DraftSummary {
  id: string;
  mode: 'new' | 'version' | 'duplicate' | 'import' | 'doc';
  status: string;
  title: string;
  cardId: string;
  /** La demande en est à la documentation, ou ne porte que sur elle. */
  doc?: boolean;
  baseToolId: string | null;
  baseToolName: string | null;
  progress: string | null;
  lastKind: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SessionView {
  /** Étapes du traitement en cours (vide hors traitement). */
  progressLog: ProgressStep[];
  /** Heure du serveur (ms), pour calculer les durées sans dépendre de l'horloge du poste. */
  now: number;
  messages: ChatMessage[];
  /** Une modification est en cours sur la version d'essai précédente. */
  iterating: boolean;
  /** L'utilisateur peut écrire dans la conversation (décidé par le serveur). */
  canWrite?: boolean;
  id: string;
  status: string;
  progress: string | null;
  card: { id: string; title: string; icon: string; acceptedFiles?: string[] };
  mode: 'new' | 'version' | 'duplicate' | 'import' | 'doc';
  baseToolId: string | null;
  description: string;
  questions: { id: string; question: string; choices: string[]; allowFreeText: boolean }[] | null;
  answers: { question: string; answer: string }[];
  plan: Plan | null;
  userMessage: string | null;
  errorDetail: string | null;
  profiles: FileProfile[];
  /** Ce qui a été transmis au modèle : contenu complet, profil seul, ou profil après échec de l'envoi complet. */
  filesShared: 'full' | 'profile' | 'profile-fallback' | null;
  attempts: { attempt: number; status: string }[];
  report: UserReport | null;
  reportDetail: CheckReport | null;
  code: string | null;
  manifest: { dependencies: string[]; assertions: unknown[]; capabilities?: import('./forgeHost.ts').Capabilities } | null;
  beforeAfter: { before: TablePreview[]; after?: TablePreview; error?: string } | null;
  previewUrl: string | null;
  /** Version d'essai affichée (l'adresse change à chaque lecture, pas elle). */
  previewAttempt: number | null;
  /** Documentation en cours de relecture. */
  doc: { attemptId: number | null; markdown: string; words: number } | null;
  /** La publication attend la documentation (relecture, rédaction arrêtée ou en erreur). */
  docStep: boolean;
  publishRequest: { name: string; visibility: 'private' | 'shared' | 'public' } | null;
  /** Demande de documentation d'une version publiée (mode « doc ») : la version concernée. */
  docVersion: number | null;
}

export interface ToolSummary {
  id: string;
  name: string;
  description: string;
  card_id: string;
  status: 'published' | 'archived' | 'revoked' | 'quarantined';
  status_reason: string | null;
  visibility: 'private' | 'shared' | 'public';
  current_version: number;
  created_at: string;
  updated_at: string;
  owner: string;
  owner_id: number;
  /** Coût de fabrication et bilan d'utilisation. */
  usage?: { tokens: number; costUsd: number | null; estimated: boolean; uses: number; saved: Measure | null };
  /** « Mes outils » : erreurs relevées sur la version actuelle ces 7 derniers jours. */
  errors?: number;
  /** Catalogue et abonnements. */
  subscribers?: number;
  subscribed?: boolean;
  hasDoc?: boolean | number;
  mine?: boolean;
  /** Abonnement : version vue à la dernière ouverture ; une plus récente est signalée. */
  seenVersion?: number;
  updated?: boolean;
  /** Abonnement à un outil retiré du catalogue (plus d'accès). */
  removed?: boolean;
}

// ------------------------------------------------------------------ Consommation de l'IA et économies

export interface Measure {
  inputTokens: number;
  outputTokens: number;
  tokens: number;
  /** Dollars ; null si le coût n'est pas connu. */
  costUsd: number | null;
  co2g: number;
}

export interface KeyBudget {
  spend: number;
  maxBudget: number | null;
  duration: string | null;
  resetAt: string | null;
  ratio: number | null;
  level: 'none' | 'ok' | 'warning' | 'critical' | 'exceeded';
  /** Tous les budgets de la clé (par jour, sur 30 jours…), du plus entamé au moins entamé ; les champs ci-dessus = le premier. */
  windows?: { spend: number; maxBudget: number; duration: string | null; resetAt: string | null; ratio: number; level: KeyBudget['level'] }[];
}

export interface BudgetView {
  budget: KeyBudget | null;
  today: Measure & { calls: number };
  month: Measure & { calls: number };
  /** IA évitée grâce aux outils et workflows de l'utilisateur. */
  avoided?: Measure;
}

export interface PodiumEntry {
  userId: number;
  name: string;
  rank: number;
  score: number;
  avoided?: Measure;
  executions?: number;
  people?: number;
}

export interface Podium {
  top: PodiumEntry[];
  count: number;
  me: { rank: number | null; score: number; recent: number; previous: number; entry: PodiumEntry | null };
}

export interface ToolUsage {
  toolId: string;
  creation: Measure & { calls: number; estimated: boolean; costPartial: boolean };
  perUse: Measure | null;
  uses: number;
  users: number;
  downloads: number;
  avoided: Measure | null;
  saved: Measure | null;
  breakEvenUses: number | null;
  lastUsedAt: string | null;
}

export interface UsageSettings {
  co2InputGPer1k: number;
  co2OutputGPer1k: number;
  perUseFactor: number;
  perRunFactor: number;
}

/** Bilan IA d'un workflow : conception (une fois), exécutions réelles réussies, IA évitée. */
export interface WorkflowUsage {
  workflowId: string;
  creation: Measure & { calls: number; estimated: boolean; costPartial: boolean };
  runs: number;
  users: number;
  simulations: number;
  perRun: Measure | null;
  avoided: Measure;
  /** IA consommée par les étapes « agent » (simulations comprises), déduite de l'économie ; null si aucun agent sollicité. */
  agents?: (Measure & { calls: number }) | null;
  saved: Measure | null;
  breakEvenRuns: number | null;
  lastRunAt: string | null;
}

export interface UsageDashboard extends BudgetView {
  total: Measure & { calls: number };
  unpublished: Measure & { calls: number };
  workflowDesign: Measure & { calls: number };
  podiums: { savers: Podium; makers: Podium & { meExecutions: number; meServesOthers: boolean } };
  daily: (Measure & { day: string; calls: number })[];
  settings: UsageSettings;
  workflows: { id: string; name: string; archived: boolean; createdAt: string; usage: WorkflowUsage }[];
  workflowTotals: { count: number; runs: number; daily: { day: string; n: number }[]; creation: Measure; avoided: Measure; saved: Measure; profitable: number };
  tools: { id: string; name: string; card_id: string; status: string; visibility: string; created_at: string; usage: ToolUsage }[];
  toolTotals: { count: number; published: number; uses: number; creation: Measure; avoided: Measure; saved: Measure; profitable: number };
  runs: {
    total: number;
    daily: { day: string; n: number }[];
    tools: { id: string; name: string; owner: string; mine: boolean; uses: number; last: string }[];
    avoided: Measure;
  };
}

// ------------------------------------------------------------------ Solutions (ADR-004)

export type SolutionComponentStatus = 'planned' | 'building' | 'waiting' | 'ready' | 'failed';

export interface SolutionComponent {
  id: number;
  kind: ComponentKind;
  action: 'reuse' | 'adapt' | 'create';
  name: string;
  role: string;
  status: SolutionComponentStatus;
  note: string | null;
  ref: string | null;
  pinnedVersion: number | null;
  currentVersion: number | null;
  newer: boolean;
  available: boolean;
  url: string | null;
  draftUrl: string | null;
  blockedBy: string[];
  escalation: { items: { id: string; question: string; reason: string; why: string }[]; at: string } | null;
  /** Lien fort : le composant ne se modifie que depuis la solution. */
  owned: boolean;
  /** Évolution en cours : ce qui change. */
  change: string | null;
}

export interface SolutionEvolution {
  status: 'proposed' | 'running';
  summary: string;
  changes: { componentId: number; name: string; kind: ComponentKind; change: string }[];
  blocked: { name: string; why: string }[];
  at: string;
  cost: number | null;
}

export interface RecetteItem {
  id: string;
  label: string;
  detail: string;
  state: 'todo' | 'ok' | 'ko';
  remark: string;
}

export interface SolutionSummary {
  id: string;
  name: string;
  description: string;
  status: 'building' | 'testing' | 'active' | 'dissolved';
  mine: boolean;
  components: number;
  updatedAt: string;
}

export interface Solution {
  id: string;
  name: string;
  description: string;
  status: SolutionSummary['status'];
  mine: boolean;
  owner: string;
  brief: Record<string, BriefSection> | null;
  architecture: {
    scenario: string;
    summary: string;
    exchanges: string;
    covers: string[];
    notCovered: string[];
    aiReason: string;
    aiNeed: { needed: boolean; reason: string };
    confidence: number;
    flows?: Flow[];
  } | null;
  params: { name: string; label: string; value: string | number | boolean }[];
  components: SolutionComponent[];
  events: { id: number; at: string; kind: string; text: string }[];
  versions: { version: number; comment: string | null; created_at: string }[];
  sharedWith: string[];
  costs: { buildUsd: number; calls: number; budgetUsd: number | null } | null;
  results: { runId: number; workflowId: string; name: string; status: string; outputs: { label: string; value: unknown }[]; at: string }[];
  piloted: boolean;
  tests: { at: string; ok: boolean; checks: { label: string; status: 'ok' | 'warning' | 'error'; detail: string; component?: number }[] } | null;
  testsRunning: boolean;
  dissolvable: boolean;
  /** Conversation de conception, rouverte pour clarifier ou faire évoluer le besoin. */
  triageId: string | null;
  evolution: SolutionEvolution | null;
  recette: { items: RecetteItem[]; at: string | null; blocker: string | null; done: boolean };
  files: string[];
  createdAt: string;
  updatedAt: string;
}
