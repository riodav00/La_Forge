/**
 * Outils similaires : la carte proposée dans la conversation avant de créer une application, et la fiche
 * technico-fonctionnelle d'un outil (panneau « Fiche » de la page de l'outil, concepteur et administrateurs).
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { api } from './api.ts';
import { ErrorMsg, formatDate, Spinner } from './components.tsx';
import { ToolDocPanel } from './documentation.tsx';
import { IconBook, IconCheck, IconPlay, IconRotate, IconStore } from './icons.tsx';
import { ToolViewer } from './viewer.tsx';

export interface SimilarTool {
  id: string;
  name: string;
  description: string;
  owner: string;
  mine: boolean;
  inCatalog: boolean;
  hasDoc: boolean;
  /** Version actuelle au moment de la proposition (absente des anciennes propositions). */
  version?: number;
  why: string;
  difference: string;
}

type Choice = 'try' | 'open' | 'subscribe' | 'doc' | 'dismiss';

/** Outils existants qui répondent peut-être déjà au besoin. Rien n'est bloqué : la demande continue sous la carte. */
export function SimilarCard({
  sessionId,
  tools,
  choices,
  waiting,
  onResume,
}: {
  sessionId: string;
  tools: SimilarTool[];
  choices: { choice: Choice; toolId?: string }[];
  /** La demande attend le choix de l'utilisateur (questions ou plan mis de côté). */
  waiting: boolean;
  /** « Créer quand même » : la demande reprend (questions ou plan affichés). */
  onResume: () => void;
}) {
  const [done, setDone] = useState(choices);
  const [trying, setTrying] = useState<SimilarTool | null>(null);
  const [reading, setReading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const dismissed = done.some((c) => c.choice === 'dismiss') || !waiting;
  const subscribed = (id: string) => done.some((c) => c.choice === 'subscribe' && c.toolId === id);

  const choose = async (choice: Choice, toolId?: string) => {
    setError(null);
    try {
      await api(`/api/sessions/${sessionId}/similar`, { body: { choice, toolId } });
      setDone((d) => [...d, { choice, toolId }]);
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    }
  };
  // Essai dans la visionneuse et documentation dépliée : la demande reste à l'écran. L'audit note la première fois.
  const tried = (id: string, choice: 'try' | 'doc') => done.some((c) => c.choice === choice && c.toolId === id);
  const tryTool = (t: SimilarTool) => {
    setTrying(t);
    if (!tried(t.id, 'try')) void choose('try', t.id);
  };
  const toggleDoc = (t: SimilarTool) => {
    setReading(reading === t.id ? null : t.id);
    if (reading !== t.id && !tried(t.id, 'doc')) void choose('doc', t.id);
  };
  const subscribeButton = (t: SimilarTool) =>
    t.inCatalog && !t.mine ? (
      subscribed(t.id) ? (
        <span className="aide abonne"><IconCheck /> Abonné : il est dans « Mes outils »</span>
      ) : (
        <button className="btn secondaire petit" onClick={() => choose('subscribe', t.id)}><IconStore /> S'abonner</button>
      )
    ) : null;

  if (dismissed)
    return (
      <details className="carte bloc-bulle similaires">
        <summary>{tools.length === 1 ? '1 outil existant proposé' : `${tools.length} outils existants proposés`}{done.some((c) => c.choice === 'dismiss') ? ' · vous avez choisi de créer le vôtre' : ''}</summary>
        <SimilarList tools={tools} />
      </details>
    );

  return (
    <div className="carte bloc-bulle similaires">
      <ErrorMsg error={error} />
      <SimilarList
        tools={tools}
        actions={(t) => (
          <>
            <div className="actions-similaire">
              <button className="btn secondaire petit" onClick={() => tryTool(t)}><IconPlay /> Essayer</button>
              {subscribeButton(t)}
              {t.hasDoc && (
                <button className={`btn lien petit${reading === t.id ? ' actif' : ''}`} onClick={() => toggleDoc(t)} aria-expanded={reading === t.id}>
                  <IconBook /> {reading === t.id ? 'Masquer la documentation' : 'Voir la documentation'}
                </button>
              )}
            </div>
            {reading === t.id && (
              <div className="doc-catalogue">
                <ToolDocPanel toolId={t.id} toolName={t.name} version={t.version} />
              </div>
            )}
          </>
        )}
      />
      {trying && (
        <ToolViewer
          toolId={trying.id}
          name={trying.name}
          version={trying.version ?? 0}
          pageUrl={`/outils/${trying.id}?demande=${sessionId}`}
          actions={subscribeButton(trying)}
          onOpenPage={() => void choose('open', trying.id)}
          onClose={() => setTrying(null)}
        />
      )}
      <div className="actions-bulle">
        <button className="btn" onClick={async () => { if (await choose('dismiss')) onResume(); }}>Aucun ne convient : créer quand même</button>
        <span className="aide">Votre demande est en attente : prenez le temps de regarder ces outils, rien n'est perdu.</span>
      </div>
    </div>
  );
}

function SimilarList({ tools, actions }: { tools: SimilarTool[]; actions?: (t: SimilarTool) => ReactNode }) {
  return (
    <ul className="liste-similaires">
      {tools.map((t) => (
        <li key={t.id}>
          <div className="titre-similaire">
            <strong>{t.name}</strong>
            <span className="aide"> · {t.mine ? 'votre outil' : `par ${t.owner}`}{t.inCatalog && !t.mine ? ' · au catalogue' : ''}</span>
          </div>
          {t.why && <div><span className="etiquette">Pourquoi c'est proche</span> {t.why}</div>}
          {t.difference && <div><span className="etiquette">Ce qui diffère</span> {t.difference}</div>}
          {actions?.(t)}
        </li>
      ))}
    </ul>
  );
}

// ------------------------------------------------------------------ Fiche technico-fonctionnelle

export interface ToolSpec {
  summary: string;
  users: string;
  inputs: string[];
  outputs: string[];
  features: { title: string; description: string; rules: string[] }[];
  dataHandled: string[];
  limits: string[];
  keywords: string[];
}

interface SpecView {
  version: number;
  status: 'pending' | 'ready' | 'error' | 'missing';
  spec: ToolSpec | null;
  error: string | null;
  model: string | null;
  updatedAt: string | null;
  indexed: boolean;
}

export function ToolSpecPanel({ toolId, published }: { toolId: string; published: boolean }) {
  const [view, setView] = useState<SpecView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => api<SpecView>(`/api/tools/${toolId}/spec`).then(setView, (e) => setError(e.message)), [toolId]);
  useEffect(() => void load(), [load]);
  // Rédaction en cours : on suit son avancement.
  useEffect(() => {
    if (view?.status !== 'pending') return;
    const t = setTimeout(load, 3000);
    return () => clearTimeout(t);
  }, [view, load]);

  const regenerate = async () => {
    if (!confirm("Rédiger à nouveau la fiche ? L'IA relit le code de l'outil : cela consomme des Tokens sur votre clé.")) return;
    setError(null);
    try {
      setView(await api<SpecView>(`/api/tools/${toolId}/spec`, { method: 'POST' }));
    } catch (e) {
      setError((e as Error).message);
    }
  };

  if (!view) return error ? <ErrorMsg error={error} /> : <Spinner text="Chargement…" />;
  const s = view.spec;
  return (
    <div className="fiche-outil">
      <ErrorMsg error={error} />
      <p className="aide" style={{ marginTop: 0 }}>
        Rédigée par l'IA à chaque publication, la fiche sert à retrouver cet outil quand quelqu'un exprime un besoin semblable. Visible par vous et les
        administrateurs.
      </p>
      {view.status === 'pending' && <Spinner text="Rédaction de la fiche en cours…" />}
      {view.status === 'missing' && <p>Pas encore de fiche pour la version {view.version}.</p>}
      {view.status === 'error' && <div className="message attention">La rédaction de la fiche a échoué : {view.error}</div>}
      {s && view.status !== 'pending' && (
        <>
          <SpecSheet spec={s} />
          <p className="aide">
            Version {view.version} · {formatDate(view.updatedAt)}{view.model ? ` · ${view.model}` : ''} · {view.indexed ? 'recherche par le sens et par les mots' : 'recherche par les mots'}
          </p>
        </>
      )}
      {published && view.status !== 'pending' && (
        <div className="actions">
          <button className="btn secondaire petit" onClick={regenerate}><IconRotate /> {view.status === 'ready' ? 'Rédiger à nouveau' : 'Rédiger la fiche'}</button>
        </div>
      )}
      {!published && <p className="aide">Un outil archivé n'est proposé à personne ; sa fiche est conservée.</p>}
    </div>
  );
}

/** Contenu d'une fiche technico-fonctionnelle (outils et agents : même format). */
export function SpecSheet({ spec: s }: { spec: ToolSpec }) {
  const list = (title: string, items: string[]) =>
    items.length > 0 && (
      <>
        <h4>{title}</h4>
        <ul>{items.map((x) => <li key={x}>{x}</li>)}</ul>
      </>
    );
  return (
    <>
      <p>{s.summary}</p>
      {s.users && <p><span className="etiquette">Pour qui</span> {s.users}</p>}
      {list('Entrées', s.inputs)}
      {list('Sorties', s.outputs)}
      <h4>Fonctions</h4>
      <ul>
        {s.features.map((f) => (
          <li key={f.title}>
            <strong>{f.title}</strong>
            {f.description && <> : {f.description}</>}
            {f.rules.length > 0 && <ul>{f.rules.map((r) => <li key={r}>{r}</li>)}</ul>}
          </li>
        ))}
      </ul>
      {list('Données manipulées', s.dataHandled)}
      {list('Limites', s.limits)}
      {s.keywords.length > 0 && <p><span className="etiquette">Mots-clés</span> {s.keywords.join(', ')}</p>}
    </>
  );
}
