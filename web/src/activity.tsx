/**
 * Travaux en arrière-plan : brouillons (demandes ni publiées ni abandonnées), indicateur d'activité dans l'en-tête,
 * notifications du navigateur et messages dans la page quand un traitement se termine ou attend l'utilisateur.
 * La fabrication tourne sur le serveur : quitter la page ne l'interrompt pas.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, type DraftSummary } from './api.ts';
import { formatDate } from './components.tsx';
import { CardIcon, IconTrash, IconX } from './icons.tsx';

export const BUSY_STATUSES = ['analyzing', 'generating', 'building'];

/** Assistant d'un workflow : traitement en cours ou terminé récemment (GET /api/workflows/assistant/activity). */
export interface FlowActivity {
  workflowId: string;
  name: string;
  status: 'idle' | 'analyzing' | 'building';
  lastKind: string | null;
  updatedAt: string;
}

/** L'assistant d'un workflow attend l'agent : scénario à valider ou questions. */
const flowWaiting = (f: FlowActivity) => f.status === 'idle' && (f.lastKind === 'scenario' || f.lastKind === 'questions');

function flowDoneMessage(f: FlowActivity): string {
  switch (f.lastKind) {
    case 'scenario':
      return "L'assistant propose un scénario : validez-le pour construire le workflow.";
    case 'questions':
      return "L'assistant a quelques questions avant de continuer.";
    case 'proposal':
      return "Le workflow est construit et a passé les contrôles : relisez-le, puis testez-le.";
    case 'answer':
      return "L'assistant a répondu.";
    case 'refused':
      return "L'assistant n'a pas pu accepter la demande.";
    case 'error':
      return "Le traitement de l'assistant n'a pas abouti. Ouvrez le workflow pour le relancer.";
    default:
      return "Le traitement de l'assistant est terminé.";
  }
}

function flowTone(f: FlowActivity): string {
  if (f.lastKind === 'proposal') return 'published';
  if (flowWaiting(f)) return 'warning';
  if (f.lastKind === 'error' || f.lastKind === 'refused') return 'blocking';
  return '';
}
/** États où la Forge attend une action de l'utilisateur. */
const WAITING = ['questions', 'plan', 'ready', 'nonconforming', 'doc_review', 'similar'];

export function draftStatusLabel(d: Pick<DraftSummary, 'status' | 'mode'> & { doc?: boolean }): string {
  if (d.doc && d.status === 'generating') return 'Rédaction de la documentation';
  switch (d.status) {
    case 'analyzing':
      return 'Analyse en cours';
    case 'generating':
      return d.mode === 'import' ? 'Contrôle en cours' : 'Fabrication en cours';
    case 'questions':
      return 'Questions en attente';
    case 'plan':
      return 'Reformulation à valider';
    case 'similar':
      return 'Outils existants à regarder';
    case 'ready':
      return d.mode === 'version' ? 'Nouvelle version prête' : 'Prêt à publier';
    case 'nonconforming':
      return 'Corrections nécessaires';
    case 'stopped':
      return 'Arrêté';
    case 'refused':
      return 'Refusé';
    case 'failed':
      return 'Non abouti';
    case 'error':
      return 'Erreur';
    case 'answered':
      return 'Question répondue';
    case 'doc_review':
      return 'Documentation à relire';
    default:
      return d.status;
  }
}

function draftTone(status: string): string {
  if (BUSY_STATUSES.includes(status)) return 'en-cours';
  if (status === 'ready') return 'published';
  if (WAITING.includes(status)) return 'warning';
  if (['failed', 'error', 'refused'].includes(status)) return 'blocking';
  return '';
}

function modeLabel(d: DraftSummary): string {
  if (d.mode === 'version') return d.baseToolName ? `Nouvelle version de « ${d.baseToolName} »` : 'Nouvelle version';
  if (d.mode === 'duplicate') return d.baseToolName ? `Copie adaptée de « ${d.baseToolName} »` : 'Copie adaptée';
  if (d.mode === 'import') return 'Import';
  if (d.mode === 'doc') return d.baseToolName ? `Documentation de « ${d.baseToolName} »` : 'Documentation';
  return 'Nouvel outil';
}

/** Message de fin de traitement : ce que l'utilisateur trouvera en revenant. */
function doneMessage(d: DraftSummary): string {
  if (d.lastKind === 'answer') return 'La Forge a répondu à votre question.';
  switch (d.status) {
    case 'questions':
      return 'La Forge a quelques questions avant de continuer.';
    case 'plan':
      return 'La reformulation est prête : confirmez-la pour lancer la fabrication.';
    case 'similar':
      return 'Des outils existants répondent peut-être déjà à votre besoin : regardez-les avant de créer le vôtre.';
    case 'ready':
      return d.mode === 'import' ? 'Votre outil est conforme : essayez-le puis publiez-le.' : 'Votre outil est prêt : essayez-le puis publiez-le.';
    case 'nonconforming':
      return "L'application importée demande des corrections.";
    case 'doc_review':
      return d.mode === 'doc' ? 'La documentation est rédigée : relisez-la puis enregistrez-la.' : 'La documentation est rédigée : relisez-la pour publier votre outil.';
    case 'refused':
      return "La demande n'a pas pu être acceptée.";
    case 'failed':
    case 'error':
      return "La fabrication n'a pas abouti. Ouvrez la demande pour en savoir plus.";
    case 'stopped':
      return 'Le traitement a été interrompu. Vous pouvez le relancer.';
    default:
      return 'Le traitement est terminé.';
  }
}

// ------------------------------------------------------------------ Notifications du navigateur

export type NotifyState = 'granted' | 'denied' | 'default' | 'unsupported';

export function notifyState(): NotifyState {
  // Les notifications exigent un contexte sécurisé (https, ou localhost).
  if (typeof Notification === 'undefined' || !window.isSecureContext) return 'unsupported';
  return Notification.permission;
}

export async function askNotifyPermission(): Promise<NotifyState> {
  if (notifyState() === 'unsupported') return 'unsupported';
  try {
    return await Notification.requestPermission();
  } catch {
    return notifyState();
  }
}

function browserNotify(t: Omit<Toast, 'key'>, tag: string, open: (href: string) => void): boolean {
  if (notifyState() !== 'granted') return false;
  try {
    // tag : un seul message par demande et par état, même si plusieurs onglets sont ouverts.
    const n = new Notification(`La Forge · ${t.title}`, { body: t.text, tag, lang: 'fr' });
    n.onclick = () => {
      window.focus();
      open(t.href);
      n.close();
    };
    return true;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ Planifications des workflows

/** Échec d'un lancement automatique, ou planification mise en pause par la Forge (GET /api/workflows/schedule-alerts). */
interface ScheduleAlert {
  workflowId: string;
  name: string;
  at: string;
  paused: string | null;
  lastStatus: string;
  runId: number | null;
}

const ALERTS_SEEN = 'forge:avis-planification';
const APP_RUNS_SEEN = 'forge:avis-workflows-applications';

/** Traitement long lancé depuis une application, terminé (GET /api/workflows/app-alerts). */
interface AppRunAlert {
  runId: number;
  workflowId: string;
  name: string;
  toolId: string | null;
  toolName: string | null;
  status: string;
  at: string;
}

/** Arbitrage demandé par l'architecte d'une solution (GET /api/solutions/alerts). */
interface PilotAlert {
  key: string;
  solutionId: string;
  name: string;
  component: string;
  why: string;
  kind?: 'signal';
}
const PILOT_SEEN = 'forge:avis-architecte';

/** Arbitrages pas encore annoncés (même règle que les fins de traitements). */
function unseenPilot(alerts: PilotAlert[]): PilotAlert[] {
  let seen: string[] | null = null;
  try {
    seen = JSON.parse(localStorage.getItem(PILOT_SEEN) ?? 'null');
  } catch {
    seen = null;
  }
  const fresh = seen ? alerts.filter((a) => !seen!.includes(a.key)) : [];
  try {
    localStorage.setItem(PILOT_SEEN, JSON.stringify(alerts.map((a) => a.key)));
  } catch {
    // stockage du navigateur indisponible : l'avis pourra revenir
  }
  return fresh;
}

/** Fins de traitements pas encore annoncées ; au premier passage dans ce navigateur, les existantes sont seulement mémorisées. */
function unseenAppRuns(alerts: AppRunAlert[]): AppRunAlert[] {
  let seen: number[] | null = null;
  try {
    seen = JSON.parse(localStorage.getItem(APP_RUNS_SEEN) ?? 'null');
  } catch {
    seen = null;
  }
  const fresh = seen ? alerts.filter((a) => !seen!.includes(a.runId)) : [];
  try {
    localStorage.setItem(APP_RUNS_SEEN, JSON.stringify(alerts.map((a) => a.runId)));
  } catch {
    // stockage du navigateur indisponible : l'avis pourra revenir
  }
  return fresh;
}

/** Avis pas encore montrés ; au premier passage dans ce navigateur, les avis existants sont seulement mémorisés. */
function unseenAlerts(alerts: ScheduleAlert[]): ScheduleAlert[] {
  const key = (a: ScheduleAlert) => `${a.workflowId}|${a.at}|${a.paused ? 'p' : a.lastStatus}`;
  let seen: string[] | null = null;
  try {
    seen = JSON.parse(localStorage.getItem(ALERTS_SEEN) ?? 'null');
  } catch {
    seen = null;
  }
  const fresh = seen ? alerts.filter((a) => !seen!.includes(key(a))) : [];
  try {
    localStorage.setItem(ALERTS_SEEN, JSON.stringify(alerts.map(key)));
  } catch {
    // stockage du navigateur indisponible : l'avis pourra revenir
  }
  return fresh;
}

// ------------------------------------------------------------------ Suivi des brouillons

export interface Toast {
  key: string;
  title: string;
  text: string;
  /** Page à ouvrir (demande d'outil, workflow). */
  href: string;
  link: string;
  tone: string;
}

/**
 * Brouillons de l'utilisateur, relus régulièrement : toutes les 4 s tant qu'un traitement tourne, toutes les
 * 30 s sinon, et à chaque changement de page. Un traitement qui se termine (ou attend une réponse) déclenche une
 * notification du navigateur si la page de la demande n'est pas affichée, sinon un message dans la page.
 */
export function useDrafts(enabled: boolean, pathname: string, open: (href: string) => void) {
  const [drafts, setDrafts] = useState<DraftSummary[] | null>(null);
  const [flows, setFlows] = useState<FlowActivity[]>([]);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const previous = useRef<Map<string, string> | null>(null);
  const where = useRef({ pathname, open });
  where.current = { pathname, open };

  const refresh = useCallback(async () => {
    let list: DraftSummary[];
    let flowList: FlowActivity[];
    let alerts: ScheduleAlert[];
    let appRuns: AppRunAlert[];
    let pilot: PilotAlert[];
    try {
      [list, flowList, alerts, appRuns, pilot] = await Promise.all([
        api<DraftSummary[]>('/api/sessions'),
        api<FlowActivity[]>('/api/workflows/assistant/activity').catch(() => []),
        api<{ alerts: ScheduleAlert[] }>('/api/workflows/schedule-alerts').then((r) => r.alerts, () => []),
        api<{ alerts: AppRunAlert[] }>('/api/workflows/app-alerts').then((r) => r.alerts, () => []),
        api<{ alerts: PilotAlert[] }>('/api/solutions/alerts').then((r) => r.alerts, () => []),
      ]);
    } catch {
      return;
    }
    // Demandes d'outils et assistants de workflows, suivis de la même façon.
    const items = [
      ...list.map((d) => ({
        id: `s:${d.id}`,
        status: d.status,
        toast: { title: d.title, text: doneMessage(d), href: `/demande/${d.id}`, link: 'Ouvrir la demande', tone: draftTone(d.status) },
      })),
      ...flowList.map((f) => ({
        id: `w:${f.workflowId}`,
        status: f.status,
        toast: { title: f.name, text: flowDoneMessage(f), href: `/workflows/${f.workflowId}`, link: 'Ouvrir le workflow', tone: flowTone(f) },
      })),
    ];
    const before = previous.current;
    if (before) {
      for (const it of items) {
        const was = before.get(it.id);
        if (!was || !BUSY_STATUSES.includes(was) || BUSY_STATUSES.includes(it.status)) continue;
        const onPage = where.current.pathname === it.toast.href;
        // Sur la page concernée et l'onglet visible : la conversation suffit.
        if (onPage && !document.hidden) continue;
        // Notification du navigateur si la Forge n'est pas au premier plan ; message dans la page sinon.
        if (document.hidden || !document.hasFocus()) browserNotify(it.toast, `forge-${it.id}-${it.status}`, where.current.open);
        if (!onPage) setToasts((t) => [...t.filter((x) => x.href !== it.toast.href), { key: `${it.id}-${it.status}-${Date.now()}`, ...it.toast }]);
      }
    }
    previous.current = new Map(items.map((it) => [it.id, it.status]));
    // Planifications : échecs et pauses pas encore montrés (mémorisés dans le navigateur).
    const fresh = unseenAlerts(alerts);
    for (const a of fresh) {
      const toast = {
        title: a.name,
        text: a.paused
          ? `Planification mise en pause : ${a.paused}.`
          : `Lancement automatique ${a.lastStatus === 'error' ? 'impossible' : a.lastStatus === 'cancelled' ? 'arrêté' : 'en échec'}${a.runId ? ` (exécution n° ${a.runId})` : ''}.`,
        href: `/workflows/${a.workflowId}`,
        link: 'Ouvrir le workflow',
        tone: 'blocking',
      };
      if (document.hidden || !document.hasFocus()) browserNotify(toast, `forge-plan-${a.workflowId}-${a.at}`, where.current.open);
      setToasts((t) => [...t.filter((x) => x.href !== toast.href), { key: `plan-${a.workflowId}-${a.at}`, ...toast }]);
    }
    // Traitements longs lancés depuis une application : la Forge prévient à la fin.
    for (const a of unseenAppRuns(appRuns)) {
      const ok = a.status === 'success';
      const toast = {
        title: a.name,
        text: `Le traitement lancé depuis ${a.toolName ? `« ${a.toolName} »` : 'une application'} est ${ok ? 'terminé' : a.status === 'cancelled' ? 'arrêté' : 'en échec'}${ok ? ' : rouvrez l’application pour voir le résultat.' : '.'}`,
        href: a.toolId ? `/outils/${a.toolId}` : `/workflows/${a.workflowId}`,
        link: a.toolId ? 'Ouvrir l’application' : 'Ouvrir le workflow',
        tone: ok ? 'published' : 'blocking',
      };
      if (document.hidden || !document.hasFocus()) browserNotify(toast, `forge-app-run-${a.runId}`, where.current.open);
      setToasts((t) => [...t.filter((x) => x.key !== `app-run-${a.runId}`), { key: `app-run-${a.runId}`, ...toast }]);
    }
    for (const a of unseenPilot(pilot)) {
      const href = `/solutions/${a.solutionId}`;
      if (where.current.pathname === href && !document.hidden) continue;
      const text = a.kind === 'signal' ? `Signal de production sur « ${a.component} » : ${a.why}` : `L'architecte vous demande de trancher pour « ${a.component} » : ${a.why}`;
      const toast = { title: a.name, text, href, link: 'Ouvrir la solution', tone: 'warning' };
      if (document.hidden || !document.hasFocus()) browserNotify(toast, `forge-pilot-${a.key}`, where.current.open);
      setToasts((t) => [...t.filter((x) => x.key !== `pilot-${a.key}`), { key: `pilot-${a.key}`, ...toast }]);
    }
    setDrafts(list);
    setFlows(flowList);
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void refresh();
  }, [enabled, pathname, refresh]);

  const busy = (drafts?.some((d) => BUSY_STATUSES.includes(d.status)) ?? false) || flows.some((f) => f.status !== 'idle');
  useEffect(() => {
    if (!enabled) return;
    const t = setInterval(() => void refresh(), busy ? 4000 : 30_000);
    return () => clearInterval(t);
  }, [enabled, busy, refresh]);

  // Le message disparaît quand on ouvre la page concernée.
  useEffect(() => {
    setToasts((t) => t.filter((x) => pathname !== x.href));
  }, [pathname]);

  const dismiss = useCallback((key: string) => setToasts((t) => t.filter((x) => x.key !== key)), []);
  return { drafts, flows, refresh, toasts, dismiss };
}

// ------------------------------------------------------------------ Composants

/** En-tête : traitements en cours et demandes qui attendent l'utilisateur. */
export function ActivityChip({ drafts, flows = [] }: { drafts: DraftSummary[] | null; flows?: FlowActivity[] }) {
  if (!drafts) return null;
  const busyFlows = flows.filter((f) => f.status !== 'idle');
  const waitingFlows = flows.filter(flowWaiting);
  const busy = drafts.filter((d) => BUSY_STATUSES.includes(d.status)).length + busyFlows.length;
  const waiting = drafts.filter((d) => WAITING.includes(d.status)).length + waitingFlows.length;
  if (!busy && !waiting) return null;
  const parts = [busy ? `${busy} en cours` : '', waiting ? `${waiting} à reprendre` : ''].filter(Boolean);
  // Seuls des workflows sont concernés : on mène à celui-ci (ou à la liste) plutôt qu'aux brouillons d'outils.
  const flowsOnly = busy + waiting === busyFlows.length + waitingFlows.length;
  const only = [...busyFlows, ...waitingFlows];
  const to = flowsOnly ? (new Set(only.map((f) => f.workflowId)).size === 1 ? `/workflows/${only[0].workflowId}` : '/?type=workflows') : '/#brouillons';
  return (
    <Link to={to} className={`puce-activite${busy ? ' active' : ''}`} title="Traitements de l'IA en cours, ou qui attendent votre réponse (outils et workflows)">
      {busy ? <span className="rond" aria-hidden="true" /> : <span className="point" aria-hidden="true" />}
      <span>{parts.join(' · ')}</span>
    </Link>
  );
}

export function Toasts({ toasts, onDismiss }: { toasts: Toast[]; onDismiss: (key: string) => void }) {
  if (!toasts.length) return null;
  return (
    <div className="notifications" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.key} className={`notification ${t.tone}`}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <strong>{t.title}</strong>
            <div>{t.text}</div>
            <Link to={t.href} onClick={() => onDismiss(t.key)}>{t.link}</Link>
          </div>
          <button className="btn icone petit" onClick={() => onDismiss(t.key)} aria-label="Fermer" title="Fermer"><IconX /></button>
        </div>
      ))}
    </div>
  );
}

/** Pendant un traitement : on peut partir, et être prévenu par le navigateur. */
export function BackgroundNotice({ workflow = false }: { /** Assistant d'un workflow (sinon : demande d'outil, dans les brouillons). */ workflow?: boolean }) {
  const [state, setState] = useState<NotifyState>(notifyState);
  return (
    <div className="info-arriere-plan">
      <span>
        {workflow ? (
          <>Vous pouvez quitter cette page : l'assistant continue en tâche de fond, et l'indicateur d'activité en haut de l'écran vous ramène ici.</>
        ) : (
          <>
            Vous pouvez quitter cette page : la Forge continue en tâche de fond et votre demande reste dans vos{' '}
            <Link to="/#brouillons">brouillons</Link>.
          </>
        )}
        {state === 'granted' && ' Une notification vous préviendra quand ce sera prêt.'}
        {state === 'denied' && ' Les notifications sont bloquées pour ce site dans votre navigateur.'}
      </span>
      {state === 'default' && (
        <button className="btn secondaire petit" onClick={async () => setState(await askNotifyPermission())}>Me prévenir par une notification</button>
      )}
    </div>
  );
}

/** Liste des brouillons (catalogue) : reprendre ou abandonner. */
export function DraftList({ drafts, onChange }: { drafts: DraftSummary[]; onChange: () => void }) {
  const [error, setError] = useState<string | null>(null);
  if (!drafts.length) return null;
  const abandon = async (d: DraftSummary) => {
    if (!confirm(`Abandonner la demande « ${d.title} » ? Elle disparaîtra de vos brouillons.`)) return;
    setError(null);
    try {
      await api(`/api/sessions/${d.id}/abandon`, { method: 'POST', body: {} });
      onChange();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <section id="brouillons" className="brouillons">
      <h2>Brouillons <span className="compteur">{drafts.length}</span></h2>
      <p className="aide" style={{ marginTop: -6 }}>Demandes non publiées. La fabrication continue même si vous quittez la page.</p>
      {error && <div className="message erreur">{error}</div>}
      <div className="liste-outils">
        {drafts.map((d) => {
          const busy = BUSY_STATUSES.includes(d.status);
          return (
            <div key={d.id} className="carte ligne-outil brouillon">
              <CardIcon id={d.cardId} />
              <Link to={`/demande/${d.id}`} className="lien-brouillon">
                <div className="titre">
                  <strong>{d.title}</strong>{' '}
                  <span className={`badge ${draftTone(d.status)}`}>{busy && <span className="rond" aria-hidden="true" />}{draftStatusLabel(d)}</span>
                </div>
                <div className="meta">
                  {modeLabel(d)} · {busy && d.progress ? `${d.progress} · ` : ''}mis à jour le {formatDate(d.updatedAt)}
                </div>
              </Link>
              <Link className="btn secondaire petit" to={`/demande/${d.id}`}>{busy ? 'Suivre' : 'Reprendre'}</Link>
              {!busy && (
                <button className="btn icone petit" onClick={() => abandon(d)} title="Abandonner" aria-label={`Abandonner « ${d.title} »`}><IconTrash /></button>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
