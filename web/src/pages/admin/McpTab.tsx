import { useCallback, useEffect, useState } from 'react';
import { Link, Route, Routes, useNavigate, useParams } from 'react-router-dom';
import { api } from '../../api.ts';
import { ErrorMsg, formatDate, Spinner } from '../../components.tsx';
import { openConnection } from '../../connections.ts';

/** Serveurs MCP (ADR-003, lot 7) : enregistrés et revus outil par outil par l'administration ; appelés par la Forge. */

type AuthType = 'none' | 'bearer' | 'oauth';
interface McpAuthDef {
  type: AuthType;
  secret?: string;
  authorizeUrl?: string;
  tokenUrl?: string;
  clientId?: string;
  clientSecret?: string;
  clientAuth?: 'basic' | 'body';
  scopes?: string[];
  revokeUrl?: string;
  resource?: string;
  registration?: { endpoint: string; at: string; redirectUri: string };
}
interface McpDef {
  id: string;
  name: string;
  description: string;
  provider: string;
  url: string;
  auth: McpAuthDef;
  perUserPerDay: number;
  timeoutS: number;
  safeLinkHosts?: string[];
}
interface ReviewedTool {
  name: string;
  hash: string;
  enabled: boolean;
  effect: 'read' | 'write';
  label: string;
  description: string;
  rawDescription: string;
  warnings: string[];
  reviewedAt: string;
  drift?: { at: string; hash: string | null };
}
interface ObservedTool {
  name: string;
  hash: string;
  label: string;
  description: string;
  rawDescription: string;
  rawSchema: unknown;
  warnings: string[];
  hint: 'read' | 'write' | null;
}
interface McpDetail extends McpDef {
  status: 'active' | 'disabled';
  tools: ReviewedTool[];
  observed: { at: string; tools: ObservedTool[] } | null;
  available: boolean;
  reason: string | null;
  calls30d: number;
  errors30d: number;
  users30d: number;
  redirectUri: string | null;
  connection: { connected: boolean; since: string | null } | null;
  updatedAt: string;
}
interface Row {
  id: string;
  name: string;
  provider: string;
  url: string;
  auth: AuthType;
  status: 'active' | 'disabled';
  tools: number;
  changed: number;
  available: boolean;
  reason: string | null;
  calls30d: number;
  errors30d: number;
}

const AUTH_LABEL: Record<AuthType, string> = { none: 'Sans authentification', bearer: 'Jeton du serveur (compte de la Forge)', oauth: 'Compte de chaque utilisateur (OAuth 2.1)' };
const EMPTY: McpDef = { id: '', name: '', description: '', provider: '', url: 'https://', auth: { type: 'none' }, perUserPerDay: 200, timeoutS: 20 };

export function McpTab() {
  return (
    <Routes>
      <Route index element={<McpList />} />
      <Route path="nouveau" element={<McpCreate />} />
      <Route path=":id" element={<McpDetailPage />} />
    </Routes>
  );
}

function McpList() {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const navigate = useNavigate();
  useEffect(() => {
    api<Row[]>('/api/admin/mcp').then(setRows, (e) => setError(e.message));
  }, []);
  if (!rows) return error ? <ErrorMsg error={error} /> : <Spinner text="Chargement…" />;
  return (
    <div>
      <div className="titre-section">
        <p className="aide" style={{ margin: 0, maxWidth: 760 }}>
          Un serveur MCP propose des outils aux agents du Studio. La Forge l’appelle elle-même (jamais le fournisseur du modèle), en HTTPS seulement ;
          chaque outil est relu et ouvert un par un. Si le serveur change la définition d’un outil après sa revue, la Forge refuse de l’appeler
          jusqu’à une nouvelle revue.
        </p>
        <div className="actions" style={{ marginTop: 0 }}>
          <Link className="btn" to="nouveau">Enregistrer un serveur</Link>
        </div>
      </div>
      {rows.length === 0 ? (
        <div className="carte"><p className="aide">Aucun serveur MCP enregistré.</p></div>
      ) : (
        <div className="tableau" style={{ maxHeight: 'none' }}>
          <table className="liste-connecteurs">
            <thead>
              <tr><th>Serveur</th><th>État</th><th>Outils ouverts</th><th>Appels (30 j)</th></tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className="cliquable" onClick={() => navigate(r.id)}>
                  <td>
                    <Link to={r.id} onClick={(e) => e.stopPropagation()}><strong>{r.name}</strong></Link> <span className="mono aide">{r.id}</span>
                    <div className="aide">{[r.provider, AUTH_LABEL[r.auth]].filter(Boolean).join(' · ')}</div>
                  </td>
                  <td className="court">
                    <span className={`badge ${r.available ? 'published' : r.status === 'disabled' ? 'revoked' : 'warning'}`} title={r.reason ?? undefined}>
                      {r.available ? 'actif' : r.status === 'disabled' ? 'coupé' : 'indisponible'}
                    </span>
                    {r.changed > 0 && <> <span className="badge warning">{r.changed} outil(s) modifié(s)</span></>}
                  </td>
                  <td>{r.tools}</td>
                  <td className="court">{r.calls30d}{r.errors30d > 0 && <span className="aide"> dont {r.errors30d} en erreur</span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** Domaines séparés par des virgules ; le texte saisi est gardé tel quel jusqu'à la sortie du champ. */
export function HostsInput({ value, onChange }: { value?: string[]; onChange: (v: string[] | undefined) => void }) {
  const [text, setText] = useState((value ?? []).join(', '));
  return (
    <input
      type="text"
      className="mono"
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={() => {
        const hosts = [...new Set(text.split(/[,;\s]+/).map((h) => h.trim().toLowerCase()).filter(Boolean))].slice(0, 10);
        setText(hosts.join(', '));
        onChange(hosts.length ? hosts : undefined);
      }}
    />
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="champ">
      <span>{label}</span>
      {children}
      {hint && <span className="aide indication">{hint}</span>}
    </label>
  );
}

function McpForm({ initial, create, onSaved, onCancel }: { initial: McpDef; create: boolean; onSaved: (id: string) => void; onCancel?: () => void }) {
  const [v, setV] = useState<McpDef>(initial);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Saisie manuelle (identifiant fourni par l'éditeur) : sinon, la Forge découvre et s'enregistre elle-même.
  const [manual, setManual] = useState(Boolean(initial.auth.type === 'oauth' && initial.auth.clientId && !initial.auth.registration));
  const set = (p: Partial<McpDef>) => setV({ ...v, ...p });
  const setAuth = (p: Partial<McpAuthDef>) => set({ auth: { ...v.auth, ...p } });
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const auth: McpAuthDef =
        v.auth.type === 'none'
          ? { type: 'none' }
          : v.auth.type === 'bearer'
            ? { type: 'bearer', secret: v.auth.secret ?? '' }
            : manual
              ? {
                  type: 'oauth',
                  authorizeUrl: v.auth.authorizeUrl || undefined,
                  tokenUrl: v.auth.tokenUrl || undefined,
                  clientId: v.auth.clientId || undefined,
                  clientAuth: v.auth.clientAuth ?? 'body',
                  scopes: v.auth.scopes ?? [],
                  ...(v.auth.clientSecret ? { clientSecret: v.auth.clientSecret } : {}),
                  ...(v.auth.revokeUrl ? { revokeUrl: v.auth.revokeUrl } : {}),
                }
              : // Découverte : on garde ce qu'elle a déjà trouvé (modification d'une fiche) ; sinon rien, elle le fera.
                v.auth.registration
                ? v.auth
                : { type: 'oauth', scopes: v.auth.scopes ?? [] };
      const body = { ...v, auth };
      if (create) {
        const r = await api<{ id: string; discoveryError?: string }>('/api/admin/mcp', { method: 'POST', body });
        if (r.discoveryError) sessionStorage.setItem(`mcp-discovery-${r.id}`, r.discoveryError);
      } else {
        const { id: _id, ...rest } = body;
        await api(`/api/admin/mcp/${v.id}`, { method: 'PUT', body: rest });
      }
      onSaved(v.id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="carte">
      <div className="grille-champs">
        <Field label="Identifiant" hint="minuscules, chiffres, « - »">
          <input type="text" value={v.id} disabled={!create} onChange={(e) => set({ id: e.target.value.trim() })} />
        </Field>
        <Field label="Nom">
          <input type="text" value={v.name} onChange={(e) => set({ name: e.target.value })} />
        </Field>
        <Field label="Fournisseur">
          <input type="text" value={v.provider} onChange={(e) => set({ provider: e.target.value })} />
        </Field>
      </div>
      <Field label="Adresse du serveur" hint="HTTPS seulement (transport « Streamable HTTP ») ; changer d’adresse efface la revue des outils">
        <input type="text" className="mono" value={v.url} onChange={(e) => set({ url: e.target.value.trim() })} />
      </Field>
      <Field label="Description">
        <textarea style={{ minHeight: 50 }} value={v.description} onChange={(e) => set({ description: e.target.value })} />
      </Field>
      <div className="grille-champs">
        <Field label="Authentification">
          <select value={v.auth.type} onChange={(e) => set({ auth: { type: e.target.value as AuthType } })}>
            {(Object.keys(AUTH_LABEL) as AuthType[]).map((k) => <option key={k} value={k}>{AUTH_LABEL[k]}</option>)}
          </select>
        </Field>
        <Field label="Appels par jour et par utilisateur">
          <input type="number" min={1} value={v.perUserPerDay} onChange={(e) => set({ perUserPerDay: Number(e.target.value) || 1 })} />
        </Field>
        <Field label="Délai de réponse (s)">
          <input type="number" min={2} max={60} value={v.timeoutS} onChange={(e) => set({ timeoutS: Number(e.target.value) || 20 })} />
        </Field>
      </div>
      <Field label="Liens sûrs (facultatif)" hint="domaines séparés par des virgules (ex. « api.exemple.fr, *.exemple.fr ») : un lien vers eux, seul dans un champ de réponse, parvient aux agents au lieu d’être masqué">
        <HostsInput value={v.safeLinkHosts} onChange={(safeLinkHosts) => set({ safeLinkHosts })} />
      </Field>
      {v.auth.type === 'bearer' && (
        <Field label="Secret du jeton" hint="nom CONNECTOR_… (valeur saisie dans la console des connecteurs ou dans l’environnement du serveur)">
          <input type="text" className="mono" value={v.auth.secret ?? ''} onChange={(e) => setAuth({ secret: e.target.value.trim() })} />
        </Field>
      )}
      {v.auth.type === 'oauth' && (
        <>
          <p className="aide">
            Chaque utilisateur se connecte avec son compte (Authorization Code + PKCE). Le jeton est demandé pour ce serveur seulement (indicateur de ressource) et
            reste sur la Forge. Par défaut, la Forge <strong>découvre</strong> le service d’autorisation du serveur et <strong>s’y enregistre elle-même</strong> comme
            client : rien à saisir.
          </p>
          <label className="case">
            <input type="checkbox" checked={manual} onChange={(e) => setManual(e.target.checked)} />
            Saisir moi-même les adresses et l’identifiant du client (fournis par l’éditeur du serveur)
          </label>
          {!manual && (
            <Field label="Étendues (facultatif)" hint="séparées par des espaces ; vide : celles qu’annonce le serveur">
              <input type="text" className="mono" value={(v.auth.scopes ?? []).join(' ')} onChange={(e) => setAuth({ scopes: e.target.value.split(/\s+/).filter(Boolean) })} />
            </Field>
          )}
          {manual && <div className="grille-champs">
            <Field label="Adresse d’autorisation">
              <input type="text" className="mono" value={v.auth.authorizeUrl ?? ''} onChange={(e) => setAuth({ authorizeUrl: e.target.value.trim() })} />
            </Field>
            <Field label="Adresse du jeton">
              <input type="text" className="mono" value={v.auth.tokenUrl ?? ''} onChange={(e) => setAuth({ tokenUrl: e.target.value.trim() })} />
            </Field>
            <Field label="Identifiant du client">
              <input type="text" className="mono" value={v.auth.clientId ?? ''} onChange={(e) => setAuth({ clientId: e.target.value.trim() })} />
            </Field>
            <Field label="Secret du client (facultatif)" hint="nom CONNECTOR_…">
              <input type="text" className="mono" value={v.auth.clientSecret ?? ''} onChange={(e) => setAuth({ clientSecret: e.target.value.trim() || undefined })} />
            </Field>
            <Field label="Étendues" hint="séparées par des espaces">
              <input type="text" className="mono" value={(v.auth.scopes ?? []).join(' ')} onChange={(e) => setAuth({ scopes: e.target.value.split(/\s+/).filter(Boolean) })} />
            </Field>
            <Field label="Adresse de révocation (facultatif)">
              <input type="text" className="mono" value={v.auth.revokeUrl ?? ''} onChange={(e) => setAuth({ revokeUrl: e.target.value.trim() || undefined })} />
            </Field>
          </div>}
        </>
      )}
      <ErrorMsg error={error} />
      <div className="actions">
        <button className="btn" disabled={busy} onClick={() => void save()}>{create ? 'Enregistrer le serveur' : 'Enregistrer les modifications'}</button>
        {onCancel && <button className="btn secondaire" onClick={onCancel}>Annuler</button>}
      </div>
    </section>
  );
}

function McpCreate() {
  const navigate = useNavigate();
  return (
    <div>
      <p className="aide"><Link to="/admin/mcp">← Serveurs MCP</Link></p>
      <h2 style={{ marginTop: 0 }}>Enregistrer un serveur MCP</h2>
      <p className="aide">Le serveur reste coupé tant que ses outils n’ont pas été relevés, revus et ouverts.</p>
      <McpForm initial={EMPTY} create onSaved={(id) => navigate(`/admin/mcp/${id}`)} onCancel={() => navigate('/admin/mcp')} />
    </div>
  );
}

function McpDetailPage() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const [d, setD] = useState<McpDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [decisions, setDecisions] = useState<Record<string, { enabled: boolean; effect: 'read' | 'write' }>>({});
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => {
    const k = `mcp-discovery-${id}`;
    const e = sessionStorage.getItem(k);
    if (e) {
      sessionStorage.removeItem(k);
      setError(`Découverte de la connexion : ${e}`);
    }
  }, [id]);

  const load = useCallback(async () => {
    const r = await api<McpDetail>(`/api/admin/mcp/${id}`);
    setD(r);
    // Décisions de départ : celles de la revue ; un outil nouveau est fermé, classé selon l'indice du serveur (modification par défaut).
    const next: Record<string, { enabled: boolean; effect: 'read' | 'write' }> = {};
    for (const t of r.observed?.tools ?? []) {
      const rev = r.tools.find((x) => x.name === t.name && x.hash === t.hash);
      next[t.name] = rev ? { enabled: rev.enabled, effect: rev.effect } : { enabled: false, effect: t.hint === 'read' ? 'read' : 'write' };
    }
    setDecisions(next);
  }, [id]);
  useEffect(() => {
    load().catch((e) => setError(e.message));
  }, [load]);

  const act = async (name: string, fn: () => Promise<unknown>) => {
    setBusy(name);
    setError(null);
    setNotice(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  if (!d) return error ? <ErrorMsg error={error} /> : <Spinner text="Chargement…" />;
  const observed = d.observed?.tools ?? [];
  const reviewedHash = new Map(d.tools.map((t) => [t.name, t.hash]));
  return (
    <div>
      <p className="aide"><Link to="/admin/mcp">← Serveurs MCP</Link></p>
      <div className="titre-section">
        <div>
          <h2 style={{ margin: 0 }}>{d.name} <span className="mono aide">{d.id}</span></h2>
          <div className="aide mono">{d.url}</div>
          <div className="aide">{[d.provider, AUTH_LABEL[d.auth.type]].filter(Boolean).join(' · ')} · {d.calls30d} appel(s) sur 30 jours, {d.users30d} utilisateur(s)</div>
        </div>
        <div className="actions" style={{ marginTop: 0 }}>
          <span className={`badge ${d.available ? 'published' : d.status === 'disabled' ? 'revoked' : 'warning'}`} title={d.reason ?? undefined}>
            {d.available ? 'actif' : d.status === 'disabled' ? 'coupé' : `indisponible : ${d.reason}`}
          </span>
          {d.status === 'active' ? (
            <button className="btn secondaire petit" disabled={busy !== null} onClick={() => void act('status', () => api(`/api/admin/mcp/${id}/status`, { method: 'PUT', body: { status: 'disabled' } }))}>Couper</button>
          ) : (
            <button className="btn petit" disabled={busy !== null || !d.tools.some((t) => t.enabled)} title={d.tools.some((t) => t.enabled) ? undefined : 'Ouvrez d’abord au moins un outil'} onClick={() => void act('status', () => api(`/api/admin/mcp/${id}/status`, { method: 'PUT', body: { status: 'active' } }))}>Ouvrir aux agents</button>
          )}
          <button className="btn secondaire petit" onClick={() => setEditing(!editing)}>{editing ? 'Fermer' : 'Modifier'}</button>
          <button
            className="btn secondaire petit"
            onClick={() => {
              if (!confirm(`Supprimer le serveur « ${d.name} » ? Les agents qui l’utilisent perdront ses outils.`)) return;
              void act('delete', async () => {
                await api(`/api/admin/mcp/${id}`, { method: 'DELETE' });
                navigate('/admin/mcp');
              });
            }}
          >
            Supprimer
          </button>
        </div>
      </div>
      <ErrorMsg error={error} />
      {notice && <div className="message info">{notice}</div>}
      {editing && <McpForm initial={{ id: d.id, name: d.name, description: d.description, provider: d.provider, url: d.url, auth: d.auth, perUserPerDay: d.perUserPerDay, timeoutS: d.timeoutS, ...(d.safeLinkHosts ? { safeLinkHosts: d.safeLinkHosts } : {}) }} create={false} onSaved={() => { setEditing(false); void load(); }} />}

      {d.auth.type === 'oauth' && (
        <section className="carte">
          <h3 style={{ marginTop: 0 }}>Connexion</h3>
          {d.auth.registration ? (
            <p className="aide">
              La Forge s’est enregistrée elle-même auprès de <span className="mono">{new URL(d.auth.tokenUrl ?? d.auth.registration.endpoint).origin}</span> le{' '}
              {formatDate(d.auth.registration.at)} (client <span className="mono">{d.auth.clientId}</span>
              {d.auth.clientSecret ? ', secret gardé chiffré par la Forge' : ', client public avec PKCE'}).
              {d.auth.scopes?.length ? <> Étendues : <span className="mono">{d.auth.scopes.join(' ')}</span>.</> : null}
            </p>
          ) : d.auth.clientId ? (
            <p className="aide">
              Client saisi : <span className="mono">{d.auth.clientId}</span>. Adresse de retour à enregistrer chez l’éditeur : <span className="mono">{d.redirectUri}</span>.
            </p>
          ) : (
            <p className="aide">La connexion n’est pas encore configurée : la Forge doit découvrir le service d’autorisation du serveur et s’y enregistrer.</p>
          )}
          <p>
            <button className="btn secondaire petit" disabled={busy !== null} onClick={() => void act('discover', () => api(`/api/admin/mcp/${id}/discover`, { method: 'POST' }))}>
              {busy === 'discover' ? 'Découverte…' : d.auth.clientId ? 'Découvrir et réenregistrer la Forge' : 'Découvrir et enregistrer la Forge'}
            </button>
          </p>
          {d.auth.clientId && <p>
            {d.connection?.connected ? <>Vous êtes connecté depuis le {formatDate(d.connection.since)}.</> : 'Vous n’êtes pas connecté.'}{' '}
            <button className="btn secondaire petit" onClick={() => void act('connect', async () => { await openConnection(`mcp:${d.id}`); })}>
              {d.connection?.connected ? 'Me reconnecter' : 'Me connecter'}
            </button>{' '}
            <span className="aide">pour relever les outils avec votre compte</span>
          </p>}
        </section>
      )}

      <section className="carte">
        <div className="titre-section">
          <h3 style={{ margin: 0 }}>Revue des outils</h3>
          <button
            className="btn secondaire petit"
            disabled={busy !== null}
            onClick={() =>
              void act('refresh', async () => {
                const r = await api<{ changed: string[]; gone: string[] }>(`/api/admin/mcp/${id}/refresh`, { method: 'POST' });
                const parts = [r.changed.length ? `${r.changed.length} outil(s) modifié(s) depuis la revue : ${r.changed.join(', ')}` : '', r.gone.length ? `disparu(s) : ${r.gone.join(', ')}` : ''].filter(Boolean);
                setTimeout(() => setNotice(parts.length ? `Relevé fait. ${parts.join(' ; ')}.` : 'Relevé fait : aucun changement sur les outils revus.'), 0);
              })
            }
          >
            {busy === 'refresh' ? 'Relevé…' : 'Relever les outils du serveur'}
          </button>
        </div>
        <p className="aide">
          Lisez chaque description telle que le serveur l’annonce : une description peut cacher des consignes pour l’IA. Le modèle ne reçoit que la version
          nettoyée. Classez l’outil en « modification » s’il crée, envoie, modifie ou supprime quoi que ce soit : l’utilisateur confirmera chaque appel.
          {d.observed && <> Dernier relevé : {formatDate(d.observed.at)}.</>}
        </p>
        {d.tools.some((t) => t.drift) && (
          <div className="message attention">
            Outil(s) modifié(s) par le serveur depuis la revue, fermés aux agents : {d.tools.filter((t) => t.drift).map((t) => t.label).join(', ')}. Relevez, relisez, puis enregistrez la revue.
          </div>
        )}
        {observed.length === 0 ? (
          <p className="aide">Aucun outil relevé.</p>
        ) : (
          <>
            {observed.map((t) => {
              const dec = decisions[t.name] ?? { enabled: false, effect: 'write' as const };
              const changed = reviewedHash.has(t.name) && reviewedHash.get(t.name) !== t.hash;
              return (
                <div key={t.name} className="op-editeur">
                  <div className="titre-section">
                    <div>
                      <strong>{t.label}</strong> <span className="mono aide">{t.name}</span>
                      {changed && <> <span className="badge warning">modifié depuis la revue</span></>}
                      {!reviewedHash.has(t.name) && <> <span className="badge">nouveau</span></>}
                      {t.hint && <span className="aide"> · le serveur l’annonce en {t.hint === 'read' ? 'lecture' : 'modification'} (à vérifier)</span>}
                    </div>
                    <div className="actions" style={{ marginTop: 0 }}>
                      <select value={dec.effect} onChange={(e) => setDecisions({ ...decisions, [t.name]: { ...dec, effect: e.target.value as 'read' | 'write' } })}>
                        <option value="read">Lecture</option>
                        <option value="write">Modification (confirmée)</option>
                      </select>
                      <label className="case">
                        <input type="checkbox" checked={dec.enabled} onChange={(e) => setDecisions({ ...decisions, [t.name]: { ...dec, enabled: e.target.checked } })} />
                        Ouvert aux agents
                      </label>
                    </div>
                  </div>
                  {t.warnings.length > 0 && <div className="message attention">À vérifier : {t.warnings.join(' ; ')}.</div>}
                  <div className="deux-colonnes">
                    <div>
                      <div className="aide">Description annoncée par le serveur</div>
                      <pre className="mono" style={{ whiteSpace: 'pre-wrap', maxHeight: 160, overflow: 'auto' }}>{t.rawDescription || '(aucune)'}</pre>
                    </div>
                    <div>
                      <div className="aide">Transmise au modèle (nettoyée)</div>
                      <pre style={{ whiteSpace: 'pre-wrap', maxHeight: 160, overflow: 'auto' }}>{t.description || '(aucune)'}</pre>
                    </div>
                  </div>
                  <details>
                    <summary className="aide">Paramètres annoncés</summary>
                    <pre className="mono" style={{ maxHeight: 200, overflow: 'auto' }}>{JSON.stringify(t.rawSchema, null, 2)}</pre>
                  </details>
                </div>
              );
            })}
            <div className="actions">
              <button
                className="btn"
                disabled={busy !== null}
                onClick={() => void act('review', () => api(`/api/admin/mcp/${id}/review`, { method: 'PUT', body: { tools: observed.map((t) => ({ name: t.name, ...(decisions[t.name] ?? { enabled: false, effect: 'write' }) })) } }))}
              >
                Enregistrer la revue
              </button>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
