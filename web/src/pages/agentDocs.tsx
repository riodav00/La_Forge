/**
 * Agents du Studio : documentation fonctionnelle et fiche technico-fonctionnelle (onglet « Documentation »), et carte
 * des agents similaires proposée par l'assistant de création, sur le modèle des applications.
 */
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api.ts';
import { ErrorMsg, Spinner } from '../components.tsx';
import { Markdown } from '../documentation.tsx';
import { IconBook, IconRotate } from '../icons.tsx';
import { SpecSheet, type ToolSpec } from '../similar.tsx';

interface AgentDocView {
  version: number;
  status: 'pending' | 'ready' | 'error' | 'missing';
  doc: string | null;
  spec: ToolSpec | null;
  error: string | null;
  canEdit: boolean;
}

/** Documentation (tous ceux qui peuvent utiliser l'agent) ; fiche technico-fonctionnelle (concepteur). */
export function AgentDocPanel({ agentId, compact }: { agentId: string; compact?: boolean }) {
  const [view, setView] = useState<AgentDocView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => api<AgentDocView>(`/api/studio/agents/${agentId}/doc`).then(setView, (e) => setError((e as Error).message)), [agentId]);
  useEffect(() => void load(), [load]);
  useEffect(() => {
    if (view?.status !== 'pending') return;
    const t = setTimeout(() => void load(), 2500);
    return () => clearTimeout(t);
  }, [view, load]);

  const regenerate = async () => {
    if (!confirm("Rédiger à nouveau la documentation et la fiche ? Cela consomme des Tokens sur votre clé.")) return;
    setError(null);
    try {
      await api(`/api/studio/agents/${agentId}/doc`, { method: 'POST' });
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  if (!view) return error ? <ErrorMsg error={error} /> : <Spinner text="Chargement…" />;
  return (
    <div className="fiche-outil">
      <ErrorMsg error={error} />
      {view.status === 'pending' && <Spinner text="Rédaction de la documentation et de la fiche en cours…" />}
      {view.status === 'missing' && <p className="aide">Pas encore de documentation pour la version {view.version}.</p>}
      {view.status === 'error' && <div className="message attention">La rédaction a échoué : {view.error}</div>}
      {view.doc && (
        <div className="doc-catalogue">
          <Markdown text={view.doc} />
        </div>
      )}
      {!compact && view.spec && view.status === 'ready' && (
        <details className="carte">
          <summary>Fiche technico-fonctionnelle <span className="aide">· sert à retrouver cet agent quand quelqu’un en décrit un semblable ; visible par vous et les administrateurs</span></summary>
          <SpecSheet spec={view.spec} />
        </details>
      )}
      {!compact && view.canEdit && view.status !== 'pending' && (
        <div className="actions">
          <button className="btn secondaire petit" onClick={() => void regenerate()}>
            <IconRotate /> {view.status === 'ready' ? 'Rédiger à nouveau' : 'Rédiger la documentation et la fiche'}
          </button>
        </div>
      )}
    </div>
  );
}

export interface SimilarAgent {
  id: string;
  name: string;
  description: string;
  usages: { conversation: boolean; structured: boolean };
  owner: string;
  mine: boolean;
  inCatalog: boolean;
  hasDoc: boolean;
  why: string;
  difference: string;
}

/** Agents existants qui répondent peut-être déjà au besoin : la proposition de l'IA attend « créer quand même ». */
export function SimilarAgentsCard({
  draftId,
  agents,
  waiting,
  dismissed,
  onDone,
}: {
  draftId: string;
  agents: SimilarAgent[];
  waiting: boolean;
  dismissed: boolean;
  onDone: () => void;
}) {
  const [reading, setReading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const choose = async (choice: 'open' | 'doc' | 'dismiss', agentId?: string) => {
    setError(null);
    try {
      await api(`/api/studio/assistant/${draftId}/similar`, { body: { choice, agentId } });
      if (choice === 'dismiss') onDone();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const list = (actions: boolean) => (
    <ul className="liste-similaires">
      {agents.map((a) => (
        <li key={a.id}>
          <div className="titre-similaire">
            <strong>{a.name}</strong>
            <span className="aide">
              {' '}· {[a.usages.conversation ? 'conversation' : '', a.usages.structured ? 'résultat structuré' : ''].filter(Boolean).join(' et ')} · {a.mine ? 'votre agent' : `par ${a.owner}`}
              {a.inCatalog && !a.mine ? ' · au catalogue' : ''}
            </span>
          </div>
          {a.why && <div><span className="etiquette">Pourquoi c'est proche</span> {a.why}</div>}
          {a.difference && <div><span className="etiquette">Ce qui diffère</span> {a.difference}</div>}
          {actions && (
            <>
              <div className="actions-similaire">
                <Link className="btn secondaire petit" to={`/studio/${a.id}`} target="_blank" onClick={() => void choose('open', a.id)}>
                  Ouvrir et l’essayer
                </Link>
                {a.hasDoc && (
                  <button
                    className={`btn lien petit${reading === a.id ? ' actif' : ''}`}
                    onClick={() => {
                      if (reading !== a.id) void choose('doc', a.id);
                      setReading(reading === a.id ? null : a.id);
                    }}
                  >
                    <IconBook /> {reading === a.id ? 'Masquer la documentation' : 'Voir la documentation'}
                  </button>
                )}
              </div>
              {reading === a.id && <AgentDocPanel agentId={a.id} compact />}
            </>
          )}
        </li>
      ))}
    </ul>
  );
  if (!waiting)
    return (
      <details className="carte bloc-bulle similaires">
        <summary>
          {agents.length === 1 ? '1 agent existant proposé' : `${agents.length} agents existants proposés`}
          {dismissed ? ' · vous avez choisi de créer le vôtre' : ''}
        </summary>
        {list(false)}
      </details>
    );
  return (
    <div className="carte bloc-bulle similaires">
      <ErrorMsg error={error} />
      {list(true)}
      <div className="actions-bulle">
        <button className="btn" onClick={() => void choose('dismiss')}>Aucun ne convient : créer quand même</button>
        <span className="aide">La proposition de l’assistant est en attente : prenez le temps de regarder ces agents, rien n’est perdu.</span>
      </div>
    </div>
  );
}
