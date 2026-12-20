import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { api, type Measure, type ToolSummary, type SolutionSummary } from '../api.ts';
import { SOLUTION_STATUS } from './SolutionPage.tsx';
import { useApp } from '../App.tsx';
import { ErrorMsg, formatDate, formatTokens, formatUsd, Spinner, STATUS_LABEL, VISIBILITY_LABEL } from '../components.tsx';
import { CardIcon, IconApp, IconCheck, IconChevronDown, IconGrid, IconList, IconStore, IconLeaf, IconPlus, IconUpload, IconWorkflow } from '../icons.tsx';
import { DraftList } from '../activity.tsx';
import { TrustBadge, usageLabel, type AgentSummary } from './StudioPage.tsx';
import { RunBadge } from './workflows/RunPanel.tsx';
import { useWorkflowImport, WorkflowActions } from './workflows/WorkflowActions.tsx';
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

/** Filtres de « Mes outils » : provenance et type, cumulables (tout coché par défaut). */
type Origin = 'mine' | 'shared' | 'subscriptions' | 'others';
type Kind = 'tools' | 'workflows' | 'agents';
const ORIGINS: [Origin, string][] = [
  ['mine', 'Mes conceptions'],
  ['shared', 'Partagés avec moi'],
  ['subscriptions', 'Mes abonnements'],
];
const KINDS: [Kind, string][] = [
  ['tools', 'Applications'],
  ['workflows', 'Workflows'],
  ['agents', 'Agents IA'],
];
const DEFAULT_ORIGINS: Origin[] = ['mine', 'shared', 'subscriptions'];
const DEFAULT_KINDS: Kind[] = ['tools', 'workflows', 'agents'];
const fold = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

type ListedTool = ToolSummary & { origin: Origin };
/** Agent du Studio, rangé comme les applications : les miens, ceux qu'on m'a partagés ou mis au catalogue, les autres (admin). */
type ListedAgent = AgentSummary & { origin: Origin };
const agentOrigin = (a: AgentSummary, isAdmin: boolean): Origin => (a.mine ? 'mine' : isAdmin && a.visibility === 'private' ? 'others' : 'shared');
/** Affichage : vignettes sur deux colonnes, ou liste compacte (une ligne par outil). */
type View = 'cards' | 'list';

/** « Importer » : une application (fichier HTML, contrôlé puis corrigé) ou un workflow (plan exporté d'une Forge), si les workflows sont ouverts. */
function ImportMenu({ onError }: { onError: (message: string) => void }) {
  const [open, setOpen] = useState(false);
  const [workflows, setWorkflows] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const plan = useWorkflowImport(onError);
  useEffect(() => {
    api<{ kind?: string }[]>('/api/cards').then((cs) => setWorkflows(cs.some((c) => c.kind === 'workflow')), () => setWorkflows(false));
  }, []);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);
  return (
    <div className="menu-actions" ref={box}>
      <button type="button" className="btn secondaire" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <IconUpload /> Importer <IconChevronDown size={14} />
      </button>
      {open && (
        <div className="menu-actions-liste" role="menu">
          <button type="button" role="menuitem" onClick={() => { setOpen(false); navigate('/importer'); }}>
            <IconApp /> Une application
            <span className="aide">Un fichier HTML existant, contrôlé par la Forge (et corrigé si besoin) avant son entrée au catalogue.</span>
          </button>
          {workflows && (
            <button type="button" role="menuitem" onClick={() => { setOpen(false); plan.open(); }}>
              <IconWorkflow /> Un workflow
              <span className="aide">Un plan exporté d’une Forge (« Exporter le plan ») : il s’ouvre dans l’éditeur, emplacements à relier.</span>
            </button>
          )}
        </div>
      )}
      {plan.input}
    </div>
  );
}
interface Layout {
  origins: Origin[];
  kinds: Kind[];
  archived: boolean;
  view: View;
}
const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));
const sameLayout = (a: Layout, b: Layout) => sameSet(a.origins, b.origins) && sameSet(a.kinds, b.kinds) && a.archived === b.archived && a.view === b.view;

const Chevron = () => (
  <svg className="ico chevron" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6" /></svg>
);

export function CatalogPage() {
  const { user, drafts, refreshDrafts } = useApp();
  const location = useLocation();
  const [tools, setTools] = useState<ListedTool[] | null>(null);
  const [workflows, setWorkflows] = useState<WorkflowItem[] | null>(null);
  const [agents, setAgents] = useState<ListedAgent[] | null>(null);
  const [solutions, setSolutions] = useState<SolutionSummary[] | null>(null);
  const [studioOpen, setStudioOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>((location.state as { info?: string } | null)?.info ?? null);
  const [query, setQuery] = useState('');
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  // Sélections dans l'adresse (liens « ?type=workflows », « ?origine=subscriptions ») ; absentes : tout est coché.
  const list = <T extends string>(key: string, allowed: readonly T[], fallback: T[]): T[] => {
    const v = (params.get(key) ?? '').split(',').filter((x): x is T => (allowed as readonly string[]).includes(x));
    return v.length ? v : fallback;
  };
  const allowedOrigins: Origin[] = user.role === 'admin' ? [...DEFAULT_ORIGINS, 'others'] : DEFAULT_ORIGINS;
  const origins = list<Origin>('origine', allowedOrigins, DEFAULT_ORIGINS);
  const kinds = list<Kind>('type', ['tools', 'workflows', 'agents'], DEFAULT_KINDS);
  const archived = params.get('archives') === '1';
  const view: View = params.get('affichage') === 'list' ? 'list' : 'cards';
  const current: Layout = { origins, kinds, archived, view };

  // Présentation enregistrée (préférences) : appliquée à l'arrivée, sauf si l'adresse impose déjà des filtres.
  const [saved, setSaved] = useState<Layout | null | undefined>(undefined);
  const [savedNote, setSavedNote] = useState(false);
  useEffect(() => {
    api<{ myTools: Layout | null }>('/api/me/layout').then(
      (r) => {
        setSaved(r.myTools);
        const l = r.myTools;
        if (!l || ['origine', 'type', 'archives', 'affichage'].some((k) => params.has(k))) return;
        setParams(
          (p) => {
            const n = new URLSearchParams(p);
            const put = (k: string, v: string | null) => (v ? n.set(k, v) : n.delete(k));
            put('origine', sameSet(l.origins, DEFAULT_ORIGINS) ? null : l.origins.join(','));
            put('type', sameSet(l.kinds, DEFAULT_KINDS) ? null : l.kinds.join(','));
            put('archives', l.archived ? '1' : null);
            put('affichage', l.view === 'list' ? 'list' : null);
            return n;
          },
          { replace: true },
        );
      },
      () => setSaved(null),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const saveLayout = async () => {
    try {
      await api('/api/me/layout', { method: 'PUT', body: { myTools: current } });
      setSaved(current);
      setSavedNote(true);
      setTimeout(() => setSavedNote(false), 2500);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const setParam = (key: string, value: string | null) =>
    setParams(
      (p) => {
        const n = new URLSearchParams(p);
        if (value) n.set(key, value);
        else n.delete(key);
        return n;
      },
      { replace: true },
    );
  /** Coche ou décoche un filtre ; le dernier coché d'un groupe le reste (une liste vide n'aurait pas de sens). */
  const toggle = <T extends string>(key: string, current: T[], value: T, fallback: T[]) => {
    const next = current.includes(value) ? current.filter((x) => x !== value) : [...current, value];
    if (!next.length) return;
    const same = next.length === fallback.length && fallback.every((x) => next.includes(x));
    setParam(key, same ? null : next.join(','));
  };

  // Tout est chargé d'un coup : les filtres ne font que trier ce qui est affiché.
  const isAdmin = user.role === 'admin';
  useEffect(() => {
    const scope = (s: string, origin: Origin) => api<ToolSummary[]>(`/api/tools?scope=${s}`).then((l) => l.map((t) => ({ ...t, origin })));
    Promise.all([scope('mine', 'mine'), scope('shared', 'shared'), scope('subscriptions', 'subscriptions'), isAdmin ? scope('all', 'others') : Promise.resolve([])]).then(
      ([mine, shared, subs, all]) => {
        const seen = new Set([...mine, ...shared, ...subs].map((t) => t.id));
        setTools([...mine, ...shared, ...subs, ...all.filter((t) => !seen.has(t.id))]);
      },
      (e) => setError(e.message),
    );
    api<{ workflows: WorkflowItem[] }>('/api/workflows?archived=all').then((r) => setWorkflows(r.workflows), (e) => setError(e.message));
    api<SolutionSummary[]>('/api/solutions').then((l) => setSolutions(l.filter((s) => s.status !== 'dissolved')), () => setSolutions([]));
    api<{ enabled: boolean }>('/api/studio/status').then((r) => setStudioOpen(r.enabled), () => setStudioOpen(false));
    // Agents : seulement si le Studio est ouvert par l'administration (sinon la liste reste vide).
    api<{ agents: AgentSummary[] }>('/api/studio/agents?archived=1').then(
      (r) => setAgents(r.agents.map((a) => ({ ...a, origin: agentOrigin(a, isAdmin) }))),
      () => setAgents([]),
    );
  }, [isAdmin]);

  const q = fold(query.trim());
  const matches = (name: string, description: string) => !q || fold(`${name} ${description}`).includes(q);
  const toolsShown = kinds.includes('tools') ? (tools ?? []).filter((t) => origins.includes(t.origin) && matches(t.name, t.description ?? '')) : [];
  // Les workflows sont personnels (pas de partage pour l'instant) : ils relèvent de « Mes conceptions ».
  const flowsShown = kinds.includes('workflows') && origins.includes('mine') ? (workflows ?? []).filter((w) => matches(w.name, w.description)) : [];
  const agentsShown = kinds.includes('agents') ? (agents ?? []).filter((a) => origins.includes(a.origin) && matches(a.name, a.description)) : [];
  const shownAgents = agentsShown.filter((a) => archived || !a.archived);
  const shownTools = toolsShown.filter((t) => archived || t.status !== 'archived');
  const shownFlows = flowsShown.filter((w) => archived || !w.archived);
  const hiddenArchived = archived ? 0 : toolsShown.length - shownTools.length + flowsShown.length - shownFlows.length + agentsShown.length - shownAgents.length;
  const rows = [
    ...shownTools.map((t) => ({ at: t.updated_at, tool: t, flow: null, agent: null })),
    ...shownFlows.map((w) => ({ at: w.updatedAt, tool: null, flow: w, agent: null })),
    ...shownAgents.map((a) => ({ at: a.updatedAt, tool: null, flow: null, agent: a })),
  ].sort((a, b) => b.at.localeCompare(a.at));
  const loading = !tools || !workflows || !agents;
  // Le filtre « Agents IA » n'apparaît que si le Studio est ouvert (ou si l'on a déjà des agents).
  const kindsOffered = KINDS.filter(([k]) => k !== 'agents' || (agents?.length ?? 0) > 0 || studioOpen);
  const showDrafts = origins.includes('mine') && kinds.includes('tools') && !q && !!drafts?.length;
  const onlyMine = origins.length === 1 && origins[0] === 'mine';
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
          <h1>Mes outils</h1>
          <p className="sous-titre" style={{ margin: 0 }}>
            Les applications publiées fonctionnent sans connexion et sans intelligence artificielle ; les workflows s’exécutent dans la Forge, sans IA non plus ; les agents IA sont des assistants que vous décrivez, contrôlés par la Forge.
          </p>
        </div>
        <div className="actions" style={{ marginTop: 0 }}>
          <Link className="btn secondaire" to="/catalogue" title="Découvrir les outils partagés par vos collègues et vous y abonner"><IconStore /> Parcourir le catalogue</Link>
          <ImportMenu onError={setError} />
          <Link className="btn" to="/nouveau"><IconPlus /> Créer un outil</Link>
        </div>
      </div>
      <div className="barre-mes-outils">
        <div className="ligne-filtres">
          <input type="search" className="recherche-catalogue" placeholder="Rechercher dans les titres et les descriptions…" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Rechercher" />
          <span className="espace" />
        {savedNote ? (
          <span className="aide"><IconCheck /> Présentation enregistrée</span>
        ) : (
          saved !== undefined &&
          !(saved && sameLayout(saved, current)) && (
            <button type="button" className="btn lien petit" onClick={saveLayout} title="Retrouver ces filtres et cet affichage à chaque visite">
              Enregistrer ma présentation
            </button>
          )
        )}
          <div className="bascule-affichage" role="group" aria-label="Affichage">
            <button type="button" aria-pressed={view === 'cards'} className={view === 'cards' ? 'actif' : ''} onClick={() => setParam('affichage', null)} title="Vignettes sur deux colonnes">
              <IconGrid /> Vignettes
            </button>
            <button type="button" aria-pressed={view === 'list'} className={view === 'list' ? 'actif' : ''} onClick={() => setParam('affichage', 'list')} title="Liste compacte, une ligne par outil">
              <IconList /> Liste
            </button>
          </div>
        </div>
        <div className="ligne-filtres">
        <span className="etiquette-filtre">Provenance</span>
        <div className="puces" role="group" aria-label="Provenance">
          {ORIGINS.concat(isAdmin ? [['others', 'Autres outils (admin)']] : []).map(([o, label]) => (
            <button key={o} type="button" aria-pressed={origins.includes(o)} className={`puce${origins.includes(o) ? ' choisie' : ''}`} onClick={() => toggle('origine', origins, o, DEFAULT_ORIGINS)}>
              {label}
            </button>
          ))}
        </div>
        <span className="etiquette-filtre">Type</span>
        <div className="puces" role="group" aria-label="Type">
          {kindsOffered.map(([k, label]) => (
            <button key={k} type="button" aria-pressed={kinds.includes(k)} className={`puce${kinds.includes(k) ? ' choisie' : ''}`} onClick={() => toggle('type', kinds, k, DEFAULT_KINDS)}>
              {label}
            </button>
          ))}
        </div>
        <label className="aide">
          <input type="checkbox" checked={archived} onChange={(e) => setParam('archives', e.target.checked ? '1' : null)} /> Afficher les archivés
          {hiddenArchived > 0 && ` (${hiddenArchived})`}
        </label>
        </div>
      </div>
      <ErrorMsg error={error} />
      {info && <div className="message ok">{info}</div>}
      {solutions && solutions.length > 0 && !q && (
        <section className="bande-solutions">
          <h2>Solutions</h2>
          <div className="grille-solutions">
            {solutions.map((s) => (
              <Link key={s.id} to={`/solutions/${s.id}`} className="carte carte-solution">
                <div className="etiquette">Solution · {SOLUTION_STATUS[s.status]}{s.mine ? '' : ' · partagée avec vous'}</div>
                <strong>{s.name}</strong>
                <div className="aide">{s.components} composants · {s.description}</div>
              </Link>
            ))}
          </div>
        </section>
      )}
      {showDrafts && <DraftList drafts={drafts!} onChange={refreshDrafts} />}
      {showDrafts && rows.length > 0 && <h2>Applications publiées, workflows et agents</h2>}
      {loading ? (
        <Spinner text="Chargement…" />
      ) : rows.length === 0 ? (
        <div className="carte">
          {q ? (
            <p>Aucun outil ne correspond à « {query.trim()} » avec ces filtres.</p>
          ) : onlyMine && kinds.length === 1 && kinds[0] === 'agents' ? (
            <p>
              {hiddenArchived ? 'Aucun agent en cours. ' : 'Vous n’avez pas encore d’agent IA. '}
              <Link to="/nouveau?carte=agent">Créez le premier</Link> : décrivez-le, l’assistant vous propose un agent à essayer.
            </p>
          ) : onlyMine && kinds.length === 1 && kinds[0] === 'workflows' ? (
            <p>
              {hiddenArchived ? 'Aucun workflow en cours. ' : 'Vous n’avez pas encore de workflow. '}
              <Link to="/nouveau?carte=workflow">Automatisez un premier traitement</Link> : décrivez-le, l’assistant propose les étapes.
            </p>
          ) : showDrafts ? (
            <p>Aucun outil publié pour le moment : reprenez un brouillon ci-dessus pour le terminer.</p>
          ) : onlyMine ? (
            <p>
              Vous n'avez pas encore d'outil. <Link to="/nouveau">Créez le premier</Link> en quelques minutes, ou{' '}
              <Link to="/importer">importez une application HTML existante</Link>.
            </p>
          ) : (
            <p>
              Aucun outil avec ces filtres. <Link to="/nouveau">Créez un outil</Link>, ou parcourez le <Link to="/catalogue">Catalogue</Link> : essayez les outils
              partagés par vos collègues et abonnez-vous à ceux qui vous servent.
            </p>
          )}
        </div>
      ) : (
        <div className={`liste-outils ${view === 'list' ? 'affichage-liste' : 'affichage-vignettes'}`}>
          {rows.map(({ tool, flow: w, agent: a }) => {
            if (a)
              return (
                <Link key={`a-${a.id}`} to={`/studio/${a.id}`} className="carte ligne-outil ligne-agent">
                  <CardIcon id="agent" />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="titre">
                      <strong>{a.name}</strong> <span className="badge type-agent">Agent IA</span> <span className="badge">{usageLabel(a.usages)}</span>{' '}
                      <TrustBadge trust={a.trust} />{' '}
                      <span className="badge">{a.origin === 'shared' ? (a.visibility === 'public' ? 'Catalogue' : 'Partagé avec moi') : VISIBILITY_LABEL[a.visibility]}</span>
                      {a.archived && <span className="badge archived">archivé</span>}
                    </div>
                    <div className="desc">{a.description || usageLabel(a.usages)}</div>
                    <div className="meta">
                      Version {a.version}{a.owner ? ` · ${a.owner}` : ''} · mis à jour le {formatDate(a.updatedAt)}
                    </div>
                  </div>
                  <Chevron />
                </Link>
              );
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
            if (t.removed)
              return (
                <div key={t.id} className="carte ligne-outil retire">
                  <CardIcon id={t.card_id} />
                  <div style={{ flex: 1 }}>
                    <div className="titre"><strong>{t.name}</strong> <span className="badge">Retiré du catalogue</span></div>
                    <div className="desc">{t.owner} a retiré cet outil du catalogue : vous n'y avez plus accès.</div>
                  </div>
                  <button
                    className="btn secondaire petit"
                    onClick={async () => {
                      try {
                        await api(`/api/tools/${t.id}/subscription`, { method: 'DELETE' });
                        setTools((l) => (l ?? []).filter((x) => x.id !== t.id));
                      } catch (e) {
                        setError((e as Error).message);
                      }
                    }}
                  >
                    Retirer de mes abonnements
                  </button>
                </div>
              );
            return (
            <Link key={t.id} to={`/outils/${t.id}`} className="carte ligne-outil">
              <CardIcon id={t.card_id} />
              <div style={{ flex: 1 }}>
                <div className="titre">
                  <strong>{t.name}</strong> <span className={`badge ${t.status}`}>{STATUS_LABEL[t.status]}</span>{' '}
                  <span className="badge">{t.origin === 'shared' ? 'Partagé avec moi' : t.origin === 'subscriptions' ? 'Abonnement' : VISIBILITY_LABEL[t.visibility]}</span>
                  {t.updated && <span className="badge warning" title="Nouvelle version depuis votre dernière ouverture : voyez les nouveautés dans sa documentation">Mis à jour · v{t.current_version}</span>}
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
