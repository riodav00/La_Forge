import { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { api, type Measure, type ToolSummary } from '../api.ts';
import { useApp } from '../App.tsx';
import { ErrorMsg, formatDate, formatTokens, formatUsd, Spinner, STATUS_LABEL, VISIBILITY_LABEL } from '../components.tsx';
import { CardIcon, IconLeaf, IconPlus, IconUpload } from '../icons.tsx';
import { DraftList } from '../activity.tsx';
import { RunBadge } from './workflows/RunPanel.tsx';
import { WorkflowActions } from './workflows/WorkflowActions.tsx';
import type { RunStatus } from './workflows/model.ts';

interface WorkflowItem {
  id: string;
  name: string;
  description: string;
  version: number;
  archived: boolean;
  updatedAt: string;
  runs: number;
  lastRun: { status: RunStatus; at: string } | null;
  usage?: { tokens: number; costUsd: number | null; estimated: boolean; runs: number; saved: Measure | null };
}

type Kind = 'all' | 'tools' | 'workflows';
const KINDS: [Kind, string][] = [
  ['all', 'Tout'],
  ['tools', 'Outils'],
  ['workflows', 'Workflows'],
];

const Chevron = () => (
  <svg className="ico chevron" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6" /></svg>
);

export function CatalogPage() {
  const { user, drafts, refreshDrafts } = useApp();
  const location = useLocation();
  const [scope, setScope] = useState<'mine' | 'shared' | 'all'>('mine');
  const [tools, setTools] = useState<ToolSummary[] | null>(null);
  const [workflows, setWorkflows] = useState<WorkflowItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>((location.state as { info?: string } | null)?.info ?? null);
  const [params, setParams] = useSearchParams();
  const kind: Kind = (['tools', 'workflows'] as const).find((k) => k === params.get('type')) ?? 'all';
  const archived = params.get('archives') === '1';
  const navigate = useNavigate();
  const setFilter = (key: string, value: string | null) =>
    setParams(
      (p) => {
        const n = new URLSearchParams(p);
        if (value) n.set(key, value);
        else n.delete(key);
        return n;
      },
      { replace: true },
    );

  useEffect(() => {
    setTools(null);
    api<ToolSummary[]>(`/api/tools?scope=${scope}`).then(setTools, (e) => setError(e.message));
  }, [scope]);

  // Les workflows sont personnels (pas de partage pour l'instant) : ils n'apparaissent que dans « Mes outils ».
  useEffect(() => {
    if (scope !== 'mine') return setWorkflows([]);
    setWorkflows(null);
    api<{ workflows: WorkflowItem[] }>('/api/workflows?archived=all').then((r) => setWorkflows(r.workflows), (e) => setError(e.message));
  }, [scope]);

  const shownTools = kind === 'workflows' ? [] : (tools ?? []).filter((t) => archived || t.status !== 'archived');
  const shownFlows = kind === 'tools' ? [] : (workflows ?? []).filter((w) => archived || !w.archived);
  const hiddenArchived = archived
    ? 0
    : (kind === 'workflows' ? 0 : (tools ?? []).filter((t) => t.status === 'archived').length) + (kind === 'tools' ? 0 : (workflows ?? []).filter((w) => w.archived).length);
  const rows = [
    ...shownTools.map((t) => ({ at: t.updated_at, tool: t, flow: null })),
    ...shownFlows.map((w) => ({ at: w.updatedAt, tool: null, flow: w })),
  ].sort((a, b) => b.at.localeCompare(a.at));
  const loading = !tools || !workflows;
  const dropFlow = (w: WorkflowItem, message: string, patch?: Partial<WorkflowItem>) => {
    setWorkflows((list) => (list ?? []).flatMap((x) => (x.id !== w.id ? [x] : patch ? [{ ...x, ...patch }] : [])));
    setError(null);
    setInfo(message);
  };

  // Lien « /#brouillons » (en-tête, notifications) : défile jusqu'à la liste une fois chargée.
  const hasDrafts = !!drafts?.length;
  useEffect(() => {
    if (location.hash === '#brouillons' && hasDrafts) document.getElementById('brouillons')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [location.hash, location.key, hasDrafts]);

  return (
    <div>
      <div className="actions" style={{ marginTop: 0, justifyContent: 'space-between' }}>
        <div>
          <h1>Catalogue d'outils</h1>
          <p className="sous-titre" style={{ margin: 0 }}>
            Les outils publiés fonctionnent sans connexion et sans intelligence artificielle ; les workflows s’exécutent dans la Forge, sans IA non plus.
          </p>
        </div>
        <div className="actions" style={{ marginTop: 0 }}>
          <Link className="btn secondaire" to="/importer"><IconUpload /> Importer un outil</Link>
          <Link className="btn" to="/nouveau"><IconPlus /> Créer un outil</Link>
        </div>
      </div>
      <div className="onglets" style={{ marginTop: 20 }}>
        <button className={scope === 'mine' ? 'actif' : ''} onClick={() => setScope('mine')}>Mes outils</button>
        <button className={scope === 'shared' ? 'actif' : ''} onClick={() => setScope('shared')}>Partagés avec moi</button>
        {user.role === 'admin' && <button className={scope === 'all' ? 'actif' : ''} onClick={() => setScope('all')}>Tous les outils</button>}
      </div>
      {scope === 'mine' && (
        <div className="filtres-catalogue">
          <div className="puces" role="group" aria-label="Type">
            {KINDS.map(([k, label]) => (
              <button key={k} type="button" className={`puce${kind === k ? ' choisie' : ''}`} onClick={() => setFilter('type', k === 'all' ? null : k)}>
                {label}
              </button>
            ))}
          </div>
          <label className="aide">
            <input type="checkbox" checked={archived} onChange={(e) => setFilter('archives', e.target.checked ? '1' : null)} /> Afficher les archivés
            {hiddenArchived > 0 && ` (${hiddenArchived})`}
          </label>
        </div>
      )}
      <ErrorMsg error={error} />
      {info && <div className="message ok">{info}</div>}
      {scope === 'mine' && kind !== 'workflows' && drafts && drafts.length > 0 && <DraftList drafts={drafts} onChange={refreshDrafts} />}
      {scope === 'mine' && kind !== 'workflows' && drafts && drafts.length > 0 && rows.length > 0 && <h2>Outils publiés et workflows</h2>}
      {loading ? (
        <Spinner text="Chargement…" />
      ) : rows.length === 0 ? (
        <div className="carte">
          {scope === 'mine' && kind === 'workflows' ? (
            <p>
              {hiddenArchived ? 'Aucun workflow en cours. ' : 'Vous n’avez pas encore de workflow. '}
              <Link to="/nouveau?carte=workflow">Automatisez un premier traitement</Link> : décrivez-le, l’assistant propose les étapes.
            </p>
          ) : scope === 'mine' && drafts?.length ? (
            <p>Aucun outil publié pour le moment : reprenez un brouillon ci-dessus pour le terminer.</p>
          ) : scope === 'mine' ? (
            <p>
              Vous n'avez pas encore d'outil. <Link to="/nouveau">Créez le premier</Link> en quelques minutes, ou{' '}
              <Link to="/importer">importez un outil HTML existant</Link>.
            </p>
          ) : (
            <p>Aucun outil pour le moment.</p>
          )}
        </div>
      ) : (
        <div className="liste-outils">
          {rows.map(({ tool, flow: w }) => {
            if (w)
              return (
                <div
                  key={`w-${w.id}`}
                  className="carte ligne-outil ligne-workflow"
                  role="link"
                  tabIndex={0}
                  onClick={(e) => !(e.target as HTMLElement).closest('.menu-actions') && navigate(`/workflows/${w.id}`)}
                  onKeyDown={(e) => e.key === 'Enter' && e.target === e.currentTarget && navigate(`/workflows/${w.id}`)}
                >
                  <CardIcon id="workflow" />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="titre">
                      <strong>{w.name}</strong> <span className="badge type-workflow">Workflow</span>
                      {w.archived && <span className="badge archived">archivé</span>}
                      {w.lastRun && <RunBadge status={w.lastRun.status} />}
                    </div>
                    {w.description && <div className="desc">{w.description}</div>}
                    <div className="meta">
                      Version {w.version} · mis à jour le {formatDate(w.updatedAt)} · {w.runs} exécution{w.runs > 1 ? 's' : ''}
                      {w.lastRun && ` · dernière le ${formatDate(w.lastRun.at)}`}
                    </div>
                    {w.usage && w.usage.tokens > 0 && (
                      <div className="meta cout-outil">
                        Conception : {w.usage.estimated ? '≈ ' : ''}{formatTokens(w.usage.tokens)} Tokens · {formatUsd(w.usage.costUsd)}
                        {' · '}{w.usage.runs} exécution{w.usage.runs > 1 ? 's' : ''} sans IA
                        {w.usage.saved && w.usage.saved.tokens > 0 && (
                          <span className="economise"> · <IconLeaf /> {w.usage.saved.costUsd !== null ? formatUsd(w.usage.saved.costUsd) : `${formatTokens(w.usage.saved.tokens)} Tokens`} économisés</span>
                        )}
                      </div>
                    )}
                  </div>
                  <WorkflowActions
                    wf={{ id: w.id, name: w.name, archived: w.archived, versions: w.version, runs: w.runs, canEdit: true, canDelete: true, running: w.lastRun?.status === 'running' }}
                    onError={setError}
                    onChanged={(a) => dropFlow(w, a ? `« ${w.name} » archivé.` : `« ${w.name} » remis dans « En cours ».`, { archived: a })}
                    onDeleted={() => dropFlow(w, `« ${w.name} » a été supprimé.`)}
                  />
                </div>
              );
            if (!tool) return null;
            const t = tool;
            return (
            <Link key={t.id} to={`/outils/${t.id}`} className="carte ligne-outil">
              <CardIcon id={t.card_id} />
              <div style={{ flex: 1 }}>
                <div className="titre">
                  <strong>{t.name}</strong> <span className={`badge ${t.status}`}>{STATUS_LABEL[t.status]}</span>{' '}
                  <span className="badge">{VISIBILITY_LABEL[t.visibility]}</span>
                  {t.errors ? <span className="badge problemes" title="Problèmes rencontrés pendant l'utilisation ces 7 derniers jours : ouvrez l'outil pour les voir et tenter une correction">{t.errors} problème{t.errors > 1 ? 's' : ''}</span> : null}
                </div>
                <div className="desc">{t.description}</div>
                <div className="meta">
                  Version {t.current_version} · {t.owner} · mis à jour le {formatDate(t.updated_at)}
                </div>
                {t.usage && t.usage.tokens > 0 && (
                  <div className="meta cout-outil">
                    Fabrication : {t.usage.estimated ? '≈ ' : ''}{formatTokens(t.usage.tokens)} Tokens · {formatUsd(t.usage.costUsd)}
                    {' · '}{t.usage.uses} utilisation{t.usage.uses > 1 ? 's' : ''} sans IA
                    {t.usage.saved && t.usage.saved.tokens > 0 && (
                      <span className="economise"> · <IconLeaf /> {t.usage.saved.costUsd !== null ? formatUsd(t.usage.saved.costUsd) : `${formatTokens(t.usage.saved.tokens)} Tokens`} économisés</span>
                    )}
                  </div>
                )}
                {t.status === 'quarantined' && <div className="message erreur" style={{ margin: '6px 0 0' }}>{t.status_reason}</div>}
              </div>
              <Chevron />
            </Link>
            );
          })}
        </div>
      )}
    </div>
  );
}
