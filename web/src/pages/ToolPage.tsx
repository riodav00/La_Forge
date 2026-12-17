import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api, type CheckReport, type ConversationSession, type UserReport } from '../api.ts';
import { History } from '../chat.tsx';
import { useApp } from '../App.tsx';
import { DetailedReport, ErrorMsg, formatDate, SimpleReport, Spinner, STATUS_LABEL, ToolFrame, VISIBILITY_LABEL } from '../components.tsx';
import { VisibilityPicker } from './SessionPage.tsx';
import { ToolUsagePanel } from '../usage.tsx';
import type { HostConfig, ToolContext } from '../forgeHost.ts';
import { addError, ToolProblemsPanel, type ReportedError } from '../toolErrors.tsx';
import { JournalStore, SessionJournal } from '../journal.tsx';
import { ToolDocPanel } from '../documentation.tsx';
import { ToolSpecPanel } from '../similar.tsx';
import { IconAlert, IconBook, IconCheck, IconPlus, IconList, IconLeaf, IconMessage, IconArchive, IconTrash, IconArrowLeft, IconCopy, IconDownload, IconHistory, IconMaximize, IconMinimize, IconMore, IconUsers, IconX } from '../icons.tsx';

interface ToolDetail {
  id: string;
  name: string;
  description: string;
  card_id: string;
  status: string;
  status_reason: string | null;
  visibility: 'private' | 'shared' | 'public';
  current_version: number;
  owner: string;
  created_at: string;
  updated_at: string;
  duplicated_from: string | null;
  canEdit: boolean;
  usable: boolean;
  owner_id: number;
  /** Catalogue : l'outil y est publié ; abonnement de l'utilisateur (version vue à sa dernière ouverture). */
  inCatalog: boolean;
  subscription: { seenVersion: number } | null;
  shareUsers: number[];
  shareGroups: number[];
  last_check?: CheckReport | null;
  /** Dernier rescan (règles actuelles) : prime sur le rapport de publication de la version. */
  lastCheck: { at: string; policyVersion: number; depsVersion: number; report: UserReport | null } | null;
  canFix: boolean;
  /** Erreurs relevées sur la version actuelle (30 jours) : pour le concepteur seulement. */
  errors?: { total: number; people: number };
  versions: {
    version: number;
    sha256: string;
    provider: string;
    model: string;
    skill_id: string;
    skill_version: number;
    policy_version: number;
    deps_version: number;
    created_at: string;
    created_by: string;
    file_name: string;
    request?: string;
    planSummary?: string;
    /** La version a une documentation fonctionnelle. */
    hasDoc?: number | boolean;
    report: UserReport | null;
    reportDetail?: CheckReport;
    prompt?: unknown;
  }[];
}

type Panel = 'infos' | 'controles' | 'versions' | 'conversation' | 'bilan' | 'problemes' | 'journal' | 'documentation' | 'fiche';

export function ToolPage() {
  const { id } = useParams();
  const { user, advanced } = useApp();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  // Arrivée depuis une demande en pause (outils similaires) : le retour y ramène.
  const fromRequest = searchParams.get('demande');
  const [tool, setTool] = useState<ToolDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [frame, setFrame] = useState<{ url: string; version: number; host?: HostConfig } | null>(null);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [sharing, setSharing] = useState(false);
  const [code, setCode] = useState<{ version: number; source: string | null; packaged: string } | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const zone = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState<number>(600);
  const [fixing, setFixing] = useState(false);
  const [newsSeen, setNewsSeen] = useState(false);
  // Erreurs survenues pendant cette visite (surveillance de l'outil) : le volet « Problèmes » s'ouvre à la première.
  const [live, setLive] = useState<ReportedError[]>([]);
  const problemsShown = useRef(false);
  // Journal de la séance (mode avancé) : tenu même mode avancé désactivé, pour qu'il soit complet quand on l'active.
  // Magasin à part : écrire dans le journal ne redessine pas la page (seul le journal affiché l'écoute).
  const journal = useMemo(() => new JournalStore(), []);
  useEffect(() => () => journal.dispose(), [journal]);
  const onToolError = useCallback((e: ReportedError) => {
    setLive((l) => addError(l, e));
    if (!problemsShown.current) {
      problemsShown.current = true;
      setPanel('problemes');
    }
  }, []);

  // Changement d'outil (lien « dupliqué de ») : repartir d'une page vierge.
  useEffect(() => {
    setTool(null);
    setFrame(null);
    // « ?volet=documentation » : lien « Voir la documentation » (outils similaires proposés à la création).
    setPanel(searchParams.get('volet') === 'documentation' ? 'documentation' : null);
    setCode(null);
    setSharing(false);
    setLive([]);
    setNewsSeen(false);
    journal.clear();
    problemsShown.current = false;
  }, [id]);

  const load = useCallback(() => {
    api<ToolDetail>(`/api/tools/${id}`).then(setTool, (e) => setError(e.message));
  }, [id]);
  useEffect(load, [load, advanced]);

  const open = useCallback(
    async (version?: number) => {
      if (!id) return;
      setError(null);
      try {
        const q = version ? `?version=${version}` : '';
        const r = await api<{ url: string }>(`/api/tools/${id}/open${q}`);
        // Capacités de la version ouverte et contexte de l'utilisateur (réglages, derniers dossiers) : lus côté serveur.
        // Indisponibles : l'outil s'ouvre sans hôte, son SDK se replie sur le choix de fichiers et le téléchargement.
        const ctx = await api<ToolContext>(`/api/tools/${id}/context${q}`).catch(() => null);
        const host: HostConfig | undefined = ctx
          ? {
              capabilities: ctx.capabilities,
              capHash: ctx.capHash,
              scope: `tool:${id}`,
              userId: user.id,
              toolId: id,
              version: ctx.version,
              settings: ctx.settings,
              meta: ctx.meta,
              capabilitiesChanged: ctx.capabilitiesChanged,
            }
          : undefined;
        setFrame({ url: r.url, version: version ?? 0, host });
      } catch (e) {
        setError((e as Error).message);
      }
    },
    [id, user.id],
  );

  // L'outil s'ouvre directement : la page sert d'abord à l'utiliser.
  const usable = tool?.usable ?? false;
  useEffect(() => {
    if (usable && !frame) open();
  }, [usable, frame, open]);

  // L'espace de l'outil occupe toute la hauteur restante de la fenêtre.
  useLayoutEffect(() => {
    const resize = () => {
      if (zone.current) setHeight(Math.max(360, window.innerHeight - zone.current.getBoundingClientRect().top - window.scrollY));
    };
    resize();
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, [tool, error]);

  useEffect(() => {
    const onChange = () => setFullscreen(document.fullscreenElement === zone.current);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPanel(null);
    };
    document.addEventListener('fullscreenchange', onChange);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('fullscreenchange', onChange);
      document.removeEventListener('keydown', onKey);
    };
  }, []);

  const toggleFullscreen = () => {
    if (document.fullscreenElement) document.exitFullscreen();
    else zone.current?.requestFullscreen().catch(() => setError("Le plein écran n'est pas autorisé par ce navigateur."));
  };

  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  /** « Tenter de corriger » : la Forge ouvre une nouvelle version avec la demande de correction déjà envoyée. */
  const fix = async () => {
    if (!tool) return;
    setFixing(true);
    setError(null);
    try {
      const r = await api<{ id: string }>(`/api/tools/${tool.id}/fix`, { method: 'POST' });
      navigate(`/demande/${r.id}`);
    } catch (e) {
      setError((e as Error).message);
      setFixing(false);
    }
  };
  const fixButton = (secondary = false) =>
    tool?.canFix && (
      <button className={`btn${secondary ? ' secondaire' : ''}`} disabled={fixing} onClick={fix} title="Demander à la Forge une nouvelle version qui corrige les contrôles en échec">
        {fixing ? 'Ouverture de la discussion…' : 'Tenter de corriger'}
      </button>
    );

  if (!tool) return <div className="page">{error ? <ErrorMsg error={error} /> : <Spinner text="Chargement…" />}</div>;
  const current = tool.versions.find((v) => v.version === tool.current_version) ?? tool.versions[0];
  // Le feu et le volet montrent d'abord l'état de l'outil avec les règles actuelles (dernier rescan).
  const effective = tool.lastCheck?.report ?? current?.report ?? null;
  const showDetail = advanced || user.role === 'admin';
  const shownVersion = frame?.version || tool.current_version;
  const togglePanel = (p: Panel) => setPanel(panel === p ? null : p);
  const problems = live.length + (tool.errors?.total ?? 0);

  return (
    <div ref={zone} className={`espace-outil${fullscreen ? ' plein-ecran' : ''}`} style={fullscreen ? undefined : { height }}>
      <div className="barre-outil">
        {!fullscreen && (fromRequest ? (
          <Link to={`/demande/${fromRequest}`} className="retour-demande" title="Revenir à ma demande"><IconArrowLeft /> Revenir à ma demande</Link>
        ) : (
          <Link to="/" title="Retour au catalogue"><IconArrowLeft /></Link>
        ))}
        <strong className="nom">{tool.name}</strong>
        {tool.status !== 'published' && <span className={`badge ${tool.status}`}>{STATUS_LABEL[tool.status]}</span>}
        {tool.subscription && tool.subscription.seenVersion < tool.current_version && !newsSeen && (
          <span className="badge warning">
            Nouvelle version {tool.current_version} ·{' '}
            <button className="btn lien" onClick={() => { setNewsSeen(true); setPanel('documentation'); }}>voir les nouveautés</button>
          </span>
        )}
        {shownVersion !== tool.current_version && (
          <span className="badge warning">
            Version {shownVersion} affichée · <button className="btn lien" onClick={() => open()}>revenir à la version actuelle</button>
          </span>
        )}
        <span className="espace" />
        {effective && (
          <button className="btn icone" title="Contrôles de sécurité et de qualité" onClick={() => togglePanel('controles')}>
            <span className={`feu ${effective.status}`} />
          </button>
        )}
        {problems > 0 && (
          <button
            className={`btn icone bouton-problemes${panel === 'problemes' ? ' actif' : ''}`}
            title={tool.canEdit ? 'Problèmes rencontrés pendant l’utilisation de l’outil' : 'L’outil a rencontré un problème'}
            onClick={() => togglePanel('problemes')}
          >
            <IconAlert />
            <span className="compteur-problemes">{problems > 99 ? '99+' : problems}</span>
          </button>
        )}
        {advanced && tool.usable && (
          <button className={`btn icone${panel === 'journal' ? ' actif' : ''}`} title="Journal de la séance (actions, demandes à la Forge, erreurs)" onClick={() => togglePanel('journal')}>
            <IconList />
          </button>
        )}
        {tool.inCatalog && tool.owner_id !== user.id && (
          <button
            className={`btn petit ${tool.subscription ? 'secondaire' : ''}`}
            title={tool.subscription ? 'Retirer cet outil de « Mes outils »' : 'Retrouver cet outil dans « Mes outils »'}
            onClick={() => run(() => api(`/api/tools/${tool.id}/subscription`, { method: tool.subscription ? 'DELETE' : 'POST' }))}
          >
            {tool.subscription ? <><IconCheck /> Abonné</> : <><IconPlus /> S'abonner</>}
          </button>
        )}
        <button className={`btn icone${panel === 'documentation' ? ' actif' : ''}`} title="Documentation : utilisation et paramétrages" onClick={() => togglePanel('documentation')}><IconBook /></button>
        {tool.canEdit && (
          <button className={`btn icone${panel === 'conversation' ? ' actif' : ''}`} title="Conversation avec la Forge (historique et modifications)" onClick={() => togglePanel('conversation')}><IconMessage /></button>
        )}
        <button className={`btn icone${panel === 'bilan' ? ' actif' : ''}`} title="Bilan IA : coût de fabrication et économies" onClick={() => togglePanel('bilan')}><IconLeaf /></button>
        <button className={`btn icone${panel === 'versions' ? ' actif' : ''}`} title="Historique des versions" onClick={() => togglePanel('versions')}><IconHistory /></button>
        <button className={`btn icone${panel === 'infos' ? ' actif' : ''}`} title="Informations et options (télécharger, adapter, dupliquer…)" onClick={() => togglePanel('infos')}><IconMore /></button>
        {tool.usable && (
          <button className="btn icone" title={fullscreen ? 'Quitter le plein écran (Échap)' : 'Plein écran'} onClick={toggleFullscreen}>
            {fullscreen ? <IconMinimize /> : <IconMaximize />}
          </button>
        )}
      </div>

      <div className="corps-outil">
        <div className="zone-cadre">
          {error && <div style={{ padding: '0 16px' }}><ErrorMsg error={error} /></div>}
          {frame ? (
            <ToolFrame url={frame.url} title={tool.name} host={frame.host} report={{ toolId: tool.id, version: frame.version || tool.current_version }} onToolError={onToolError} onJournal={journal.push} />
          ) : tool.usable ? (
            <Spinner text="Ouverture de l'outil…" />
          ) : (
            <div className="carte" style={{ margin: 24 }}>
              <p style={{ marginTop: 0 }}>Cet outil n'est pas utilisable pour le moment ({STATUS_LABEL[tool.status].toLowerCase()}).</p>
              {tool.status_reason && <div className="message erreur">{tool.status_reason}</div>}
              <div className="actions">
                {fixButton()}
                <button className="btn secondaire" onClick={() => setPanel('controles')}>Voir les contrôles</button>
              </div>
              {tool.canFix && (
                <p className="aide" style={{ marginBottom: 0 }}>
                  « Tenter de corriger » ouvre une discussion avec la Forge, qui prépare une nouvelle version d'après les contrôles en échec. Vous l'essayez avant de la publier ; l'outil actuel reste inchangé d'ici là.
                </p>
              )}
            </div>
          )}
        </div>

        {panel && (
          <aside className="volet" aria-label="Détails de l'outil">
            <div className="onglets" style={{ marginBottom: 12 }}>
              <button className={panel === 'documentation' ? 'actif' : ''} onClick={() => setPanel('documentation')}>Documentation</button>
              <button className={panel === 'infos' ? 'actif' : ''} onClick={() => setPanel('infos')}>Infos</button>
              <button className={panel === 'controles' ? 'actif' : ''} onClick={() => setPanel('controles')}>Contrôles</button>
              <button className={panel === 'versions' ? 'actif' : ''} onClick={() => setPanel('versions')}>Versions</button>
              <button className={panel === 'bilan' ? 'actif' : ''} onClick={() => setPanel('bilan')}>Bilan</button>
              {tool.canEdit && <button className={panel === 'conversation' ? 'actif' : ''} onClick={() => setPanel('conversation')}>Conversation</button>}
              {tool.canEdit && <button className={panel === 'fiche' ? 'actif' : ''} title="Fiche technico-fonctionnelle" onClick={() => setPanel('fiche')}>Fiche</button>}
              {problems > 0 && <button className={panel === 'problemes' ? 'actif' : ''} onClick={() => setPanel('problemes')}>Problèmes</button>}
              {advanced && tool.usable && <button className={panel === 'journal' ? 'actif' : ''} onClick={() => setPanel('journal')}>Journal</button>}
              <span className="espace" />
              <button title="Fermer (Échap)" aria-label="Fermer" onClick={() => setPanel(null)}><IconX /></button>
            </div>

            {panel === 'infos' && (
              <>
                {tool.description && <p style={{ marginTop: 0 }}>{tool.description}</p>}
                <div className="puces">
                  <span className={`badge ${tool.status}`}>{STATUS_LABEL[tool.status]}</span>
                  <span className="badge">{VISIBILITY_LABEL[tool.visibility]}</span>
                </div>
                <p className="aide">
                  Version {tool.current_version} · propriétaire : {tool.owner}
                  <br />Créé le {formatDate(tool.created_at)} · mis à jour le {formatDate(tool.updated_at)}
                  {tool.duplicated_from && <><br />Dupliqué de <Link to={`/outils/${tool.duplicated_from}`}>un autre outil</Link></>}
                </p>
                <p className="aide">L'outil fonctionne entièrement dans votre navigateur, isolé du reste de la plateforme et sans accès à Internet.</p>
                <div className="liste-actions">
                  {tool.usable && <a className="btn secondaire" href={`/api/tools/${tool.id}/download`}><IconDownload /> Télécharger (fichier HTML)</a>}
                  {tool.canEdit && <button className="btn secondaire" onClick={() => navigate(`/nouveau?base=${tool.id}&mode=version&carte=${tool.card_id}`)}><IconMessage /> Poser une question ou modifier</button>}
                  <button className="btn secondaire" onClick={() => navigate(`/nouveau?base=${tool.id}&mode=duplicate&carte=${tool.card_id}`)}><IconCopy /> Dupliquer pour adapter</button>
                  {tool.canEdit && <button className="btn secondaire" onClick={() => setSharing(!sharing)}><IconUsers /> Partage</button>}
                  {sharing && <SharingEditor tool={tool} onSaved={() => { setSharing(false); load(); }} />}
                  {tool.canEdit && tool.status === 'published' && <button className="btn secondaire" onClick={() => run(() => api(`/api/tools/${tool.id}/archive`, { body: { archived: true } }))}><IconArchive /> Archiver</button>}
                  {tool.canEdit && tool.status === 'archived' && <button className="btn secondaire" onClick={() => run(() => api(`/api/tools/${tool.id}/archive`, { body: { archived: false } }))}><IconArchive /> Désarchiver</button>}
                  {user.role === 'admin' && tool.status !== 'revoked' && (
                    <button
                      className="btn danger"
                      onClick={() => {
                        const reason = prompt('Motif de la révocation ?');
                        if (reason) run(() => api(`/api/admin/tools/${tool.id}/revoke`, { body: { reason, revoked: true } }));
                      }}
                    >
                      Révoquer
                    </button>
                  )}
                  {user.role === 'admin' && tool.status === 'revoked' && (
                    <button className="btn secondaire" onClick={() => run(() => api(`/api/admin/tools/${tool.id}/revoke`, { body: { reason: 'Rétabli', revoked: false } }))}>Rétablir</button>
                  )}
                  {tool.canEdit && (
                    <button
                      className="btn danger"
                      onClick={async () => {
                        const versions = tool.versions.length;
                        if (!confirm(`Supprimer définitivement « ${tool.name} »${versions > 1 ? ` et ses ${versions} versions` : ''} ?\n\nL'outil disparaîtra du catalogue pour tous les utilisateurs avec qui il est partagé. Cette action est irréversible.`)) return;
                        try {
                          await api(`/api/tools/${tool.id}`, { method: 'DELETE' });
                          navigate('/');
                        } catch (e) {
                          setError((e as Error).message);
                        }
                      }}
                    >
                      <IconTrash /> Supprimer l'outil
                    </button>
                  )}
                </div>
              </>
            )}

            {panel === 'controles' && (
              <>
                {tool.status_reason && <div className="message erreur">{tool.status_reason}</div>}
                {tool.lastCheck?.report ? (
                  <>
                    <h3 style={{ marginTop: 0 }}>Contrôles avec les règles actuelles</h3>
                    <p className="aide" style={{ marginTop: 0 }}>Version {tool.current_version} recontrôlée le {formatDate(tool.lastCheck.at)}.</p>
                    <SimpleReport report={tool.lastCheck.report} />
                    {tool.canFix && <div className="actions">{fixButton()}</div>}
                    {current?.report && (
                      <details>
                        <summary>Contrôles à la publication de la version {current.version}</summary>
                        <SimpleReport report={current.report} />
                      </details>
                    )}
                  </>
                ) : current?.report ? (
                  <>
                    <h3 style={{ marginTop: 0 }}>Contrôles de la version {current.version}</h3>
                    <SimpleReport report={current.report} />
                  </>
                ) : (
                  <p className="aide">Aucun rapport de contrôle.</p>
                )}
                {showDetail && current?.reportDetail && (
                  <details>
                    <summary>Détail des contrôles à la publication (v{current.version})</summary>
                    <DetailedReport report={current.reportDetail} />
                    {current.prompt !== undefined && <pre className="code">{JSON.stringify(current.prompt, null, 2)}</pre>}
                  </details>
                )}
                {showDetail && tool.last_check && (
                  <details>
                    <summary>Détail du dernier rescan (politique v{tool.last_check.policyVersion}, liste blanche v{tool.last_check.depsVersion})</summary>
                    <DetailedReport report={tool.last_check} />
                  </details>
                )}
              </>
            )}

            {panel === 'bilan' && <ToolUsagePanel toolId={tool.id} />}

            {panel === 'fiche' && <ToolSpecPanel toolId={tool.id} published={tool.status === 'published'} />}
            {panel === 'documentation' && <ToolDocPanel toolId={tool.id} toolName={tool.name} version={shownVersion} />}

            {panel === 'journal' && advanced && <SessionJournal store={journal} title={tool.name} />}

            {panel === 'problemes' && <ToolProblemsPanel toolId={tool.id} canEdit={tool.canEdit} live={live} onFix={(sid) => navigate(`/demande/${sid}`)} />}

            {panel === 'conversation' && <ConversationPanel toolId={tool.id} onModify={() => navigate(`/nouveau?base=${tool.id}&mode=version&carte=${tool.card_id}`)} />}

            {panel === 'versions' && (
              <>
                <ul className="versions">
                  {tool.versions.map((v) => (
                    <li key={v.version} className={v.version === shownVersion ? 'affichee' : ''}>
                      <div className="actions" style={{ marginTop: 0, justifyContent: 'space-between' }}>
                        <span>
                          {v.report && <span className={`feu ${v.report.status}`} />} <strong>v{v.version}</strong>
                          {v.version === tool.current_version && <span className="aide"> (actuelle)</span>}
                          {!v.hasDoc && tool.canEdit && <span className="aide"> · sans documentation</span>}
                        </span>
                        <span className="court">
                          {tool.usable && v.version !== shownVersion && <button className="btn lien" onClick={() => open(v.version === tool.current_version ? undefined : v.version)}>ouvrir</button>}{' '}
                          {showDetail && tool.canEdit && (
                            <button className="btn lien" onClick={async () => setCode({ version: v.version, ...(await api<{ source: string | null; packaged: string }>(`/api/tools/${tool.id}/versions/${v.version}/code`)) })}>
                              code
                            </button>
                          )}
                        </span>
                      </div>
                      <div className="aide">{formatDate(v.created_at)} · {v.created_by}</div>
                      {v.request && <div>{v.request}</div>}
                      {v.planSummary && <div className="aide">{v.planSummary}</div>}
                      {showDetail && (
                        <div className="mono aide">
                          {v.provider}/{v.model} · skill {v.skill_id} v{v.skill_version} · politique v{v.policy_version} · deps v{v.deps_version} · sha256 {v.sha256.slice(0, 16)}…
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
                {code && (
                  <div style={{ marginTop: 16 }}>
                    <div className="actions" style={{ marginTop: 0, justifyContent: 'space-between' }}>
                      <strong>Code de la version {code.version}</strong>
                      <button className="btn lien" onClick={() => setCode(null)}>Fermer</button>
                    </div>
                    <h3>Code produit par l'IA</h3>
                    <pre className="code">{code.source ?? '(non disponible)'}</pre>
                    <details>
                      <summary>Fichier final (avec bibliothèques embarquées et politique de sécurité) — {Math.round(code.packaged.length / 1024)} Ko</summary>
                      <pre className="code">{code.packaged.slice(0, 4000)}{code.packaged.length > 4000 ? '\n…' : ''}</pre>
                    </details>
                  </div>
                )}
              </>
            )}
          </aside>
        )}
      </div>
    </div>
  );
}

function SharingEditor({ tool, onSaved }: { tool: ToolDetail; onSaved: () => void }) {
  const [visibility, setVisibility] = useState(tool.visibility);
  const [users, setUsers] = useState(tool.shareUsers);
  const [groups, setGroups] = useState(tool.shareGroups);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    try {
      await api(`/api/tools/${tool.id}`, { method: 'PATCH', body: { visibility, shareUsers: users, shareGroups: groups } });
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <div className="carte">
      <VisibilityPicker visibility={visibility} setVisibility={setVisibility} users={users} setUsers={setUsers} groups={groups} setGroups={setGroups} />
      <ErrorMsg error={error} />
      <div className="actions"><button className="btn" onClick={save}>Enregistrer</button></div>
    </div>
  );
}

function ConversationPanel({ toolId, onModify }: { toolId: string; onModify: () => void }) {
  const [sessions, setSessions] = useState<ConversationSession[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    api<{ sessions: ConversationSession[] }>(`/api/tools/${toolId}/conversation`).then((r) => setSessions(r.sessions), (e) => setError(e.message));
  }, [toolId]);
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' });
  }, [sessions]);
  const pending = sessions?.find((s) => s.version === null && !['published', 'abandoned'].includes(s.status));
  return (
    <div className="fil compact">
      <ErrorMsg error={error} />
      {!sessions ? <Spinner text="Chargement…" /> : sessions.length === 0 ? <p className="aide">Aucune conversation enregistrée pour cet outil.</p> : <History sessions={sessions} />}
      <div ref={end} />
      <div className="actions barre-volet">
        {pending ? (
          <Link className="btn" to={`/demande/${pending.id}`}><IconMessage /> {pending.status === 'answered' ? 'Reprendre la conversation' : "Reprendre l'adaptation en cours"}</Link>
        ) : (
          <button className="btn" onClick={onModify}><IconMessage /> Poser une question ou demander une modification</button>
        )}
      </div>
    </div>
  );
}
