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

export const BUSY_STATUSES = ['analyzing', 'generating'];
/** États où la Forge attend une action de l'utilisateur. */
const WAITING = ['questions', 'plan', 'ready', 'nonconforming'];

export function draftStatusLabel(d: Pick<DraftSummary, 'status' | 'mode'>): string {
  switch (d.status) {
    case 'analyzing':
      return 'Analyse en cours';
    case 'generating':
      return d.mode === 'import' ? 'Contrôle en cours' : 'Fabrication en cours';
    case 'questions':
      return 'Questions en attente';
    case 'plan':
      return 'Reformulation à valider';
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
    case 'ready':
      return d.mode === 'import' ? 'Votre outil est conforme : essayez-le puis publiez-le.' : 'Votre outil est prêt : essayez-le puis publiez-le.';
    case 'nonconforming':
      return "L'outil importé demande des corrections.";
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

function browserNotify(d: DraftSummary, open: (id: string) => void): boolean {
  if (notifyState() !== 'granted') return false;
  try {
    // tag : un seul message par demande et par état, même si plusieurs onglets sont ouverts.
    const n = new Notification(`La Forge · ${d.title}`, { body: doneMessage(d), tag: `forge-${d.id}-${d.status}`, lang: 'fr' });
    n.onclick = () => {
      window.focus();
      open(d.id);
      n.close();
    };
    return true;
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------ Suivi des brouillons

export interface Toast {
  key: string;
  draft: DraftSummary;
  text: string;
}

/**
 * Brouillons de l'utilisateur, relus régulièrement : toutes les 4 s tant qu'un traitement tourne, toutes les
 * 30 s sinon, et à chaque changement de page. Un traitement qui se termine (ou attend une réponse) déclenche une
 * notification du navigateur si la page de la demande n'est pas affichée, sinon un message dans la page.
 */
export function useDrafts(enabled: boolean, pathname: string, open: (id: string) => void) {
  const [drafts, setDrafts] = useState<DraftSummary[] | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const previous = useRef<Map<string, string> | null>(null);
  const where = useRef({ pathname, open });
  where.current = { pathname, open };

  const refresh = useCallback(async () => {
    let list: DraftSummary[];
    try {
      list = await api<DraftSummary[]>('/api/sessions');
    } catch {
      return;
    }
    const before = previous.current;
    if (before) {
      for (const d of list) {
        const was = before.get(d.id);
        if (!was || !BUSY_STATUSES.includes(was) || BUSY_STATUSES.includes(d.status)) continue;
        const onPage = where.current.pathname === `/demande/${d.id}`;
        // Sur la page de la demande et l'onglet visible : la conversation suffit.
        if (onPage && !document.hidden) continue;
        // Notification du navigateur si la Forge n'est pas au premier plan ; message dans la page sinon.
        if (document.hidden || !document.hasFocus()) browserNotify(d, where.current.open);
        if (!onPage) setToasts((t) => [...t.filter((x) => x.draft.id !== d.id), { key: `${d.id}-${d.status}-${Date.now()}`, draft: d, text: doneMessage(d) }]);
      }
    }
    previous.current = new Map(list.map((d) => [d.id, d.status]));
    setDrafts(list);
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void refresh();
  }, [enabled, pathname, refresh]);

  const busy = drafts?.some((d) => BUSY_STATUSES.includes(d.status)) ?? false;
  useEffect(() => {
    if (!enabled) return;
    const t = setInterval(() => void refresh(), busy ? 4000 : 30_000);
    return () => clearInterval(t);
  }, [enabled, busy, refresh]);

  // Le message d'une demande disparaît quand on l'ouvre.
  useEffect(() => {
    setToasts((t) => t.filter((x) => pathname !== `/demande/${x.draft.id}`));
  }, [pathname]);

  const dismiss = useCallback((key: string) => setToasts((t) => t.filter((x) => x.key !== key)), []);
  return { drafts, refresh, toasts, dismiss };
}

// ------------------------------------------------------------------ Composants

/** En-tête : traitements en cours et demandes qui attendent l'utilisateur. */
export function ActivityChip({ drafts }: { drafts: DraftSummary[] | null }) {
  if (!drafts) return null;
  const busy = drafts.filter((d) => BUSY_STATUSES.includes(d.status)).length;
  const waiting = drafts.filter((d) => WAITING.includes(d.status)).length;
  if (!busy && !waiting) return null;
  const parts = [busy ? `${busy} en cours` : '', waiting ? `${waiting} à reprendre` : ''].filter(Boolean);
  return (
    <Link to="/#brouillons" className={`puce-activite${busy ? ' active' : ''}`} title="Brouillons : demandes en cours ou qui attendent votre réponse">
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
        <div key={t.key} className={`notification ${draftTone(t.draft.status)}`}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <strong>{t.draft.title}</strong>
            <div>{t.text}</div>
            <Link to={`/demande/${t.draft.id}`} onClick={() => onDismiss(t.key)}>Ouvrir la demande</Link>
          </div>
          <button className="btn icone petit" onClick={() => onDismiss(t.key)} aria-label="Fermer" title="Fermer"><IconX /></button>
        </div>
      ))}
    </div>
  );
}

/** Pendant un traitement : on peut partir, et être prévenu par le navigateur. */
export function BackgroundNotice() {
  const [state, setState] = useState<NotifyState>(notifyState);
  return (
    <div className="info-arriere-plan">
      <span>
        Vous pouvez quitter cette page : la Forge continue en tâche de fond et votre demande reste dans vos{' '}
        <Link to="/#brouillons">brouillons</Link>.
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
