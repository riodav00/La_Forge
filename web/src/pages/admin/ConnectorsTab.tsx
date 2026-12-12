import { useEffect, useMemo, useState } from 'react';
import { Link, Route, Routes, useNavigate } from 'react-router-dom';
import { api } from '../../api.ts';
import { ErrorMsg, formatDate, Spinner } from '../../components.tsx';
import { ConnectorAssistant } from './connectors/ConnectorAssistant.tsx';
import { ConnectorDetail } from './connectors/ConnectorDetail.tsx';
import { ConnectorEditor } from './connectors/ConnectorEditor.tsx';
import { AUTH_LABEL, emptyConnector } from './connectors/types.ts';

interface Row {
  id: string;
  name: string;
  provider: string;
  description: string;
  apiVersion: string | null;
  version: number;
  status: 'active' | 'disabled';
  archived: boolean;
  updatedAt: string;
  auth: string;
  operations: number;
  available: boolean;
  reason: string | null;
  calls30d: number;
  errors30d: number;
  tools: number;
}

/** Catalogue des connecteurs (ADR-001) : référencés par la DSI, jamais par l'utilisateur. */
export function ConnectorsTab() {
  return (
    <Routes>
      <Route index element={<ConnectorList />} />
      <Route path="nouveau" element={<ConnectorAssistant />} />
      <Route path="nouveau/manuel" element={<ManualCreate />} />
      <Route path=":id" element={<ConnectorDetail />} />
      <Route path=":id/mise-a-jour" element={<ConnectorAssistant />} />
    </Routes>
  );
}

type Filter = 'tous' | 'actifs' | 'coupes' | 'indisponibles' | 'retires';

function stateOf(c: Row): { key: Filter; badge: string; label: string } {
  if (c.archived) return { key: 'retires', badge: 'archived', label: 'retiré' };
  if (c.available) return { key: 'actifs', badge: 'published', label: 'actif' };
  if (c.status === 'disabled') return { key: 'coupes', badge: 'revoked', label: 'coupé' };
  return { key: 'indisponibles', badge: 'warning', label: 'indisponible' };
}

function ConnectorList() {
  const [data, setData] = useState<{ secrets: { ready: boolean; detail: string }; connectors: Row[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('tous');
  const navigate = useNavigate();

  useEffect(() => {
    api<{ secrets: { ready: boolean; detail: string }; connectors: Row[] }>('/api/admin/connectors').then(setData, (e) => setError(e.message));
  }, []);

  const rows = useMemo(() => {
    if (!data) return [];
    const q = query.trim().toLowerCase();
    return data.connectors
      .filter((c) => (filter === 'tous' ? !c.archived : stateOf(c).key === filter))
      .filter((c) => !q || `${c.name} ${c.id} ${c.provider} ${c.description}`.toLowerCase().includes(q))
      .sort((a, b) => a.name.localeCompare(b.name, 'fr'));
  }, [data, query, filter]);

  if (!data) return error ? <ErrorMsg error={error} /> : <Spinner text="Chargement…" />;
  const count = (f: Filter) => data.connectors.filter((c) => (f === 'tous' ? !c.archived : stateOf(c).key === f)).length;

  return (
    <div>
      <div className="titre-section">
        <p className="aide" style={{ margin: 0, maxWidth: 760 }}>
          Les outils n’accèdent jamais au réseau : ils appellent <code>forge.call('connecteur.operation', {'{…}'})</code> et c’est la Forge qui interroge l’API (adresse
          figée, entrées contrôlées, quotas, trace). Un connecteur n’est proposé que s’il est actif et que l’accès « Connecteurs du catalogue » est ouvert pour le skill
          (<Link to="/admin/acces">Accès des outils</Link>).
        </p>
        <div className="actions" style={{ marginTop: 0 }}>
          <Link className="btn" to="nouveau">Ajouter avec l’assistant IA</Link>
          <Link className="btn secondaire" to="nouveau/manuel">Créer sans assistant</Link>
        </div>
      </div>
      {!data.secrets.ready && <div className="message attention">Secrets des connecteurs : {data.secrets.detail}</div>}

      <div className="barre-filtres">
        <input type="search" placeholder="Rechercher un connecteur (nom, fournisseur, identifiant)…" value={query} onChange={(e) => setQuery(e.target.value)} />
        <div className="filtres">
          {([['tous', 'Tous'], ['actifs', 'Actifs'], ['coupes', 'Coupés'], ['indisponibles', 'Indisponibles'], ['retires', 'Retirés']] as [Filter, string][]).map(([f, label]) => (
            <button key={f} className={`filtre ${filter === f ? 'actif' : ''}`} onClick={() => setFilter(f)}>
              {label} <span className="compte">{count(f)}</span>
            </button>
          ))}
        </div>
      </div>

      {rows.length === 0 ? (
        <div className="carte"><p className="aide">{data.connectors.length ? 'Aucun connecteur ne correspond.' : 'Aucun connecteur au catalogue : ajoutez-en un avec l’assistant.'}</p></div>
      ) : (
        <div className="tableau" style={{ maxHeight: 'none' }}>
          <table className="liste-connecteurs">
            <thead>
              <tr>
                <th>Connecteur</th><th>État</th><th>API</th><th>Opérations</th><th>Appels (30 j)</th><th>Outils</th><th>Modifié</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((c) => {
                const s = stateOf(c);
                return (
                  <tr key={c.id} onClick={() => navigate(c.id)} className="cliquable">
                    <td>
                      <Link to={c.id} onClick={(e) => e.stopPropagation()}><strong>{c.name}</strong></Link> <span className="mono aide">{c.id}</span>
                      <div className="aide">{[c.provider, AUTH_LABEL[c.auth] ?? c.auth].filter(Boolean).join(' · ')}</div>
                    </td>
                    <td className="court">
                      <span className={`badge ${s.badge}`} title={c.reason ?? undefined}>{s.label}</span>
                    </td>
                    <td className="court">{c.apiVersion ?? '—'} <span className="aide">(v{c.version})</span></td>
                    <td>{c.operations}</td>
                    <td className="court">{c.calls30d}{c.errors30d > 0 && <span className="aide"> dont {c.errors30d} en erreur</span>}</td>
                    <td>{c.tools}</td>
                    <td className="court aide">{formatDate(c.updatedAt)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function ManualCreate() {
  const navigate = useNavigate();
  return (
    <div>
      <p className="aide"><Link to="/admin/connecteurs">← Catalogue des connecteurs</Link></p>
      <h2 style={{ marginTop: 0 }}>Créer un connecteur sans assistant</h2>
      <p className="aide">
        Plus rapide avec la documentation de l’API : <Link to="/admin/connecteurs/nouveau">l’assistant IA</Link> remplit ce formulaire pour vous.
      </p>
      <ConnectorEditor initial={emptyConnector()} mode="create" onSaved={(r) => navigate(`/admin/connecteurs/${r.id}`)} onCancel={() => navigate('/admin/connecteurs')} />
    </div>
  );
}
