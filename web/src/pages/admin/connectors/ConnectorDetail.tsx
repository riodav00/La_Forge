import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api } from '../../../api.ts';
import { ErrorMsg, formatDate, Spinner } from '../../../components.tsx';
import { ConnectorEditor, ImpactView, TestPanel } from './ConnectorEditor.tsx';
import { AUTH_LABEL, FILE_FAMILIES, SOURCE_LABEL, type ConnectorDef, type Impact } from './types.ts';
import { AuthChain } from './AuthChain.tsx';
import { AUTH_CHANGED, notifyAuthChanged } from '../../../connections.ts';

interface Dependents {
  tools: { id: string; name: string; owner: string | null; status: 'published' | 'quarantined' }[];
  workflows: { id: string; name: string; owner: string | null }[];
  blocking: boolean;
}

interface Detail {
  connector: ConnectorDef;
  yaml: string;
  status: 'active' | 'disabled';
  archived: boolean;
  version: number;
  updatedAt: string;
  available: boolean;
  reason: string | null;
  testable: { available: boolean; reason: string | null };
  secrets: { provider: string; ready: boolean; detail: string };
  versions: { version: number; apiVersion: string | null; comment: string | null; source: string; author: string | null; createdAt: string; operations: number }[];
  usage: { id: string; calls30d: number; errors30d: number; users30d: number; lastCall: string | null; tools: { id: string; name: string }[] }[];
}

type Tab = 'operations' | 'parametres' | 'historique';

/** Fiche d'un connecteur : opérations (usage, essai), paramètres (formulaire ou YAML), historique des versions. */
export function ConnectorDetail() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const [d, setD] = useState<Detail | null>(null);
  const [tab, setTab] = useState<Tab>('operations');
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [rescan, setRescan] = useState(false);
  const [impact, setImpact] = useState<Impact | null>(null);
  const [dependents, setDependents] = useState<Dependents | null>(null);

  const load = useCallback(() => {
    api<Detail>(`/api/admin/connectors/${id}`).then(setD, (e) => setError(e.message));
  }, [id]);
  useEffect(load, [load]);
  // Fiche retirée : ce qui l'utilise encore, préalable à sa suppression définitive.
  const archived = d?.archived ?? false;
  useEffect(() => {
    if (!archived) return setDependents(null);
    api<Dependents>(`/api/admin/connectors/${id}/dependents`).then(setDependents, (e) => setError((e as Error).message));
  }, [id, archived]);
  // Identifiants saisis ou connexion faite dans la chaîne d'authentification : disponibilité à relire.
  useEffect(() => {
    window.addEventListener(AUTH_CHANGED, load);
    return () => window.removeEventListener(AUTH_CHANGED, load);
  }, [load]);

  // Irréversible : confirmation qui dit ce qui disparaît et ce qui reste (journal d'audit).
  const deleteForever = async () => {
    if (!d) return;
    const tools = (dependents?.tools ?? []).map((t) => t.name);
    const message =
      `Supprimer définitivement « ${d.connector.name} » (${d.connector.id}) ?\n\n` +
      `Seront effacés : ses ${d.versions.length} version(s), les connexions des utilisateurs, ses identifiants saisis dans la Forge, ` +
      `les brouillons de l’assistant et son historique d’appels. Le journal d’audit garde la trace de la suppression.\n` +
      (tools.length ? `\nOutils en quarantaine qui le déclarent encore (ils ne pourront plus être corrigés avec ce connecteur) : ${tools.join(', ')}.\n` : '') +
      `\nCette action est irréversible. L’identifiant « ${d.connector.id} » redeviendra libre.`;
    if (!window.confirm(message)) return;
    setError(null);
    try {
      await api(`/api/admin/connectors/${id}`, { method: 'DELETE' });
      navigate('/admin/connecteurs');
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const act = async (fn: () => Promise<string>) => {
    setError(null);
    setInfo(null);
    try {
      setInfo(await fn());
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  if (!d) return error ? <ErrorMsg error={error} /> : <Spinner text="Chargement…" />;
  const c = d.connector;
  const badge = d.archived ? ['archived', 'retiré du catalogue'] : d.available ? ['published', 'actif'] : d.status === 'disabled' ? ['revoked', 'coupé'] : ['warning', 'indisponible'];

  return (
    <div>
      <p className="aide"><Link to="/admin/connecteurs">← Catalogue des connecteurs</Link></p>
      <div className="titre-section">
        <div>
          <h2 style={{ margin: 0 }}>
            {c.name} <span className={`badge ${badge[0]}`}>{badge[1]}</span>
          </h2>
          <p className="aide" style={{ margin: '4px 0 0' }}>
            <span className="mono">{c.id}</span> · version {d.version}
            {c.apiVersion && <> · API {c.apiVersion}</>}
            {c.provider && <> · {c.provider}</>} · modifié le {formatDate(d.updatedAt)}
          </p>
        </div>
        <div className="actions" style={{ marginTop: 0 }}>
          {!d.archived &&
            (d.status === 'active' ? (
              <button className="btn secondaire petit" onClick={() => act(async () => {
                const r = await api<{ rescanAdvised: boolean }>(`/api/admin/connectors/${id}/status`, { method: 'PUT', body: { status: 'disabled' } });
                setRescan(r.rescanAdvised);
                return 'Connecteur coupé pour tous les outils : les appels sont refusés dès maintenant.';
              })}>Couper pour tous les outils</button>
            ) : (
              <button className="btn petit" onClick={() => act(async () => {
                await api(`/api/admin/connectors/${id}/status`, { method: 'PUT', body: { status: 'active' } });
                return 'Connecteur actif : les outils peuvent l’utiliser, et l’IA le propose aux skills autorisés.';
              })}>{d.versions.length === 1 && d.versions[0].source !== 'seed' ? 'Activer' : 'Réactiver'}</button>
            ))}
          {!d.archived && <Link className="btn secondaire petit" to={`/admin/connecteurs/${id}/mise-a-jour`}>Mettre à jour depuis la documentation</Link>}
          <button className="btn lien" onClick={() => act(async () => {
            const r = await api<{ rescanAdvised: boolean }>(`/api/admin/connectors/${id}/archived`, { method: 'PUT', body: { archived: !d.archived } });
            setRescan(r.rescanAdvised);
            return d.archived ? 'Connecteur remis au catalogue, coupé : réactivez-le quand vous le souhaitez.' : 'Connecteur retiré du catalogue (restaurable).';
          })}>{d.archived ? 'Remettre au catalogue' : 'Retirer du catalogue'}</button>
          {d.archived && (
            <button
              className="btn danger petit"
              disabled={!dependents || dependents.blocking}
              title={dependents?.blocking ? 'Encore utilisé : voir « Avant de supprimer »' : undefined}
              onClick={deleteForever}
            >
              Supprimer définitivement
            </button>
          )}
        </div>
      </div>

      {dependents && (dependents.blocking || dependents.tools.length > 0) && (
        <div className={dependents.blocking ? 'message attention' : 'message info'}>
          <strong>Avant de supprimer</strong>
          {dependents.blocking ? ' : ce connecteur est encore utilisé ; la suppression définitive reste impossible tant que ces éléments en dépendent.' : ''}
          <ul style={{ margin: '6px 0 0' }}>
            {dependents.tools.map((t) => (
              <li key={t.id}>
                Outil <Link to={`/outils/${t.id}`}>{t.name}</Link>
                {t.owner ? ` (${t.owner})` : ''} —{' '}
                {t.status === 'published' ? (
                  <>publié : lancez le <Link to="/admin/regles">rescan</Link>, il passera en quarantaine.</>
                ) : (
                  'en quarantaine : ne bloque pas, mais ne pourra plus être corrigé avec ce connecteur.'
                )}
              </li>
            ))}
            {dependents.workflows.map((w) => (
              <li key={w.id}>
                Workflow <Link to={`/workflows/${w.id}`}>{w.name}</Link>
                {w.owner ? ` (${w.owner})` : ''} — à modifier ou archiver par son propriétaire.
              </li>
            ))}
          </ul>
        </div>
      )}

      {c.description && <p>{c.description}</p>}
      {!d.available && d.reason && !d.archived && <div className="message attention">{d.reason}</div>}
      <ErrorMsg error={error} />
      {info && <div className="message ok">{info}</div>}
      {impact && <ImpactView impact={impact} />}
      {rescan && (
        <div className="message attention">
          Les outils publiés ne sont recontrôlés qu’au rescan : <Link to="/admin/regles">lancer le rescan</Link> pour mettre en quarantaine ceux qui utilisent une
          opération coupée, retirée ou modifiée. Les appels, eux, suivent immédiatement le catalogue.
        </div>
      )}

      <nav className="onglets sous-onglets">
        {([['operations', `Opérations (${c.operations.length})`], ['parametres', 'Paramètres'], ['historique', `Historique (${d.versions.length})`]] as [Tab, string][]).map(([t, label]) => (
          <button key={t} className={tab === t ? 'actif' : ''} onClick={() => setTab(t)}>{label}</button>
        ))}
      </nav>

      {tab === 'operations' && (
        <>
          <p className="aide">
            Adresse : <span className="mono">{c.baseUrl}</span> · Authentification : {AUTH_LABEL[c.auth.type]}
            {' '}· Limites : {c.limits?.perUserPerMinute}/min et {c.limits?.perUserPerDay}/jour par utilisateur,{' '}
            {c.limits?.maxPerSecond}/s vers le service{c.skills && <> · Skills : {c.skills.join(', ')}</>}
            {c.docsUrl && <> · <a href={c.docsUrl} target="_blank" rel="noreferrer">documentation</a></>}
          </p>
          {c.auth.type !== 'none' && (
            <div className="carte">
              <AuthChain connector={c} />
            </div>
          )}
          {c.auth.type === 'oauth2-authorization-code' && (
            <OAuthPanel connector={c} onDone={(m) => { setInfo(m); setError(null); }} onError={(m) => { setError(m); setInfo(null); }} />
          )}
          {c.operations.map((o) => {
            const u = d.usage.find((x) => x.id === o.id);
            return (
              <details className="carte op-carte" key={o.id}>
                <summary>
                  <span>
                    <strong>{o.label}</strong> <span className="mono aide">{c.id}.{o.id}</span>{' '}
                    {o.withFolderData && <span className="badge warning">utilisable avec un dossier lu</span>}
                    <span className="aide" style={{ display: 'block', fontWeight: 400 }}>
                      {u?.calls30d ?? 0} appel(s) en 30 jours, {u?.errors30d ?? 0} erreur(s), {u?.users30d ?? 0} utilisateur(s)
                      {u?.lastCall && <> · dernier : {formatDate(u.lastCall)}</>} · {u?.tools.length ?? 0} outil(s)
                    </span>
                  </span>
                </summary>
                {o.description && <p>{o.description}</p>}
                <p className="aide">
                  <span className="mono">GET {o.path}</span> · Entrées :{' '}
                  {Object.entries(o.input).map(([n, f]) => `${n}${f.required ? '*' : ''} (${f.type}) ${f.label}`).join(' ; ') || 'aucune'}
                </p>
                <p className="aide">
                  Réponse transmise :{' '}
                  {o.output.file ? (
                    <>un fichier, contrôlé par la Forge ({(o.output.file.types ?? FILE_FAMILIES.map(([k]) => k)).map((k) => FILE_FAMILIES.find(([f]) => f === k)![1].replace(/ \(.*\)$/, '').toLowerCase()).join(', ')})</>
                  ) : o.output.pick ? (
                    <>restreinte à <span className="mono">{o.output.pick.join(', ')}</span></>
                  ) : (
                    'complète'
                  )}
                  {o.output.fields?.length ? <> · champs décrits pour l’IA : {o.output.fields.length}</> : null}
                </p>
                {u && u.tools.length > 0 && (
                  <p className="aide">Outils : {u.tools.map((t, i) => <span key={t.id}>{i ? ', ' : ''}<Link to={`/outils/${t.id}`}>{t.name}</Link></span>)}</p>
                )}
                <TestPanel operation={`${c.id}.${o.id}`} example={o.example} definition={c} disabledReason={d.testable.available ? null : d.testable.reason} />
              </details>
            );
          })}
        </>
      )}

      {tab === 'parametres' && (
        <ConnectorEditor
          key={d.version}
          initial={c}
          mode="update"
          baseVersion={d.version}
          onSaved={(r) => {
            setRescan(Boolean(r.rescanAdvised));
            setInfo(`Version ${r.version} enregistrée : elle s’applique immédiatement aux appels.`);
            setTab('operations');
            load();
          }}
        />
      )}

      {tab === 'historique' && (
        <Versions
          id={id}
          detail={d}
          onRestored={(r) => {
            setImpact(r.impact);
            setRescan(r.rescanAdvised);
            setInfo(`Version ${r.version} enregistrée (retour arrière).`);
            load();
          }}
          onError={setError}
          onOpenNew={() => navigate(`/admin/connecteurs/${id}/mise-a-jour`)}
        />
      )}
    </div>
  );
}

function Versions(props: {
  id: string;
  detail: Detail;
  onRestored: (r: { version: number; impact: Impact; rescanAdvised: boolean }) => void;
  onError: (e: string) => void;
  onOpenNew: () => void;
}) {
  const [shown, setShown] = useState<{ version: number; yaml: string } | null>(null);
  const view = async (v: number) => {
    try {
      setShown(await api<{ version: number; yaml: string }>(`/api/admin/connectors/${props.id}/versions/${v}`));
    } catch (e) {
      props.onError((e as Error).message);
    }
  };
  const restore = async (v: number) => {
    try {
      props.onRestored(await api(`/api/admin/connectors/${props.id}/restore`, { body: { version: v } }));
      setShown(null);
    } catch (e) {
      props.onError((e as Error).message);
    }
  };
  return (
    <div className="carte">
      <p className="aide">
        Chaque enregistrement crée une version ; l’état (actif, coupé) n’en crée pas. Quand le fournisseur publie une nouvelle version de son API,{' '}
        <button className="btn lien" onClick={props.onOpenNew}>mettez à jour depuis sa documentation</button> : l’assistant compare avec la version en vigueur.
      </p>
      <table>
        <thead>
          <tr><th>Version</th><th>API</th><th>Date</th><th>Auteur</th><th>Origine</th><th>Opérations</th><th>Commentaire</th><th /></tr>
        </thead>
        <tbody>
          {props.detail.versions.map((v) => (
            <tr key={v.version}>
              <td className="court">v{v.version}{v.version === props.detail.version && <> <span className="badge published">en vigueur</span></>}</td>
              <td className="court">{v.apiVersion ?? '—'}</td>
              <td className="court">{formatDate(v.createdAt)}</td>
              <td>{v.author ?? '—'}</td>
              <td>{SOURCE_LABEL[v.source] ?? v.source}</td>
              <td>{v.operations}</td>
              <td>{v.comment}</td>
              <td className="court">
                <button className="btn lien" onClick={() => view(v.version)}>consulter</button>
                {v.version !== props.detail.version && <> · <button className="btn lien" onClick={() => restore(v.version)}>revenir à cette version</button></>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {shown && (
        <>
          <h4>Version {shown.version}</h4>
          <pre className="code">{shown.yaml}</pre>
        </>
      )}
    </div>
  );
}

/** Authorization Code : connexions de tous les utilisateurs (la connexion de l'administrateur est dans la chaîne). */
function OAuthPanel({ connector: c, onDone, onError }: { connector: ConnectorDef; onDone: (m: string) => void; onError: (m: string) => void }) {
  const [count, setCount] = useState<number | null>(null);
  const report = useRef(onError);
  report.current = onError;
  // Dépend du seul connecteur : les rappels du parent changent à chaque affichage.
  const load = useCallback(() => {
    api<{ redirectUri: string; connectedUsers: number }>(`/api/admin/connectors/${c.id}/oauth`).then((o) => setCount(o.connectedUsers), (e) => report.current((e as Error).message));
  }, [c.id]);
  useEffect(load, [load]);
  if (count === null) return null;
  return (
    <div className="carte">
      <h3 style={{ marginTop: 0 }}>Connexions des utilisateurs</h3>
      <p className="aide">Chaque utilisateur se connecte une fois avec son compte (zone « Accès » de l’outil, ou ses Préférences) ; la connexion sert à tous ses outils et workflows.</p>
      <div className="actions">
        <span className="aide">{count} utilisateur(s) connecté(s)</span>
        {count > 0 && (
          <button
            className="btn lien"
            onClick={async () => {
              if (!window.confirm(`Déconnecter les ${count} utilisateur(s) de « ${c.name} » ? Ils devront se reconnecter ; les autorisations ne sont pas révoquées chez le fournisseur.`)) return;
              try {
                const r = await api<{ disconnected: number }>(`/api/admin/connectors/${c.id}/oauth/disconnect-all`, { method: 'POST' });
                onDone(`${r.disconnected} utilisateur(s) déconnecté(s).`);
                notifyAuthChanged();
              } catch (e) {
                onError((e as Error).message);
              }
              load();
            }}
          >
            Déconnecter tout le monde
          </button>
        )}
      </div>
    </div>
  );
}
