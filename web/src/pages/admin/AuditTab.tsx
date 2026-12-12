import { Fragment, useEffect, useState } from 'react';
import { api, type CheckReport } from '../../api.ts';
import { DetailedReport, ErrorMsg, formatDate, Spinner } from '../../components.tsx';
import { IconAlert } from '../../icons.tsx';

interface AuditRow {
  id: number;
  at: string;
  username: string | null;
  action: string;
  target_type: string | null;
  target_id: string | null;
  details: unknown;
}
interface Gen {
  id: string;
  created_at: string;
  username: string;
  card_id: string;
  status: string;
  description: string;
  skill_id: string;
  skill_version: number | null;
  policy_version: number | null;
  attempts: number;
  last_report: string | null;
  error_detail: string | null;
}
interface Attempt {
  id: number;
  attempt: number;
  provider: string;
  model: string;
  status: string;
  report: CheckReport | null;
  draft: string | null;
}

export function AuditTab() {
  const [view, setView] = useState<'generations' | 'audit'>('generations');
  const [rows, setRows] = useState<AuditRow[] | null>(null);
  const [gens, setGens] = useState<Gen[] | null>(null);
  const [filter, setFilter] = useState('');
  const [open, setOpen] = useState<{ id: string; attempts: Attempt[] } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (view === 'audit') api<AuditRow[]>(`/api/admin/audit?limit=300${filter ? `&action=${encodeURIComponent(filter)}` : ''}`).then(setRows, (e) => setError(e.message));
    else api<Gen[]>('/api/admin/generations').then(setGens, (e) => setError(e.message));
  }, [view, filter]);

  const showAttempts = async (id: string) => {
    if (open?.id === id) return setOpen(null);
    setOpen({ id, attempts: await api<Attempt[]>(`/api/admin/generations/${id}/attempts`) });
  };

  return (
    <div>
      <div className="onglets">
        <button className={view === 'generations' ? 'actif' : ''} onClick={() => setView('generations')}>Générations</button>
        <button className={view === 'audit' ? 'actif' : ''} onClick={() => setView('audit')}>Journal complet</button>
      </div>
      <ErrorMsg error={error} />
      {view === 'generations' &&
        (!gens ? <Spinner text="Chargement…" /> : (
          <div className="tableau" style={{ maxHeight: 'none' }}>
            <table>
              <thead><tr><th>Date</th><th>Qui</th><th>Demande</th><th>Skill / politique</th><th>Essais</th><th>Résultat</th><th /></tr></thead>
              <tbody>
                {gens.map((g) => (
                  <Fragment key={g.id}>
                    <tr>
                      <td className="court">{formatDate(g.created_at)}</td>
                      <td>{g.username}</td>
                      <td>{g.description}{g.error_detail && <div className="aide"><IconAlert /> {g.error_detail.slice(0, 200)}</div>}</td>
                      <td className="mono aide">{g.skill_id}{g.skill_version !== null && ` v${g.skill_version}`}{g.policy_version !== null && ` · pol. v${g.policy_version}`}</td>
                      <td>{g.attempts}</td>
                      <td>{g.last_report && <span className={`feu ${g.last_report}`} />} {g.status}</td>
                      <td>{g.attempts > 0 && <button className="btn lien" onClick={() => showAttempts(g.id)}>détail</button>}</td>
                    </tr>
                    {open?.id === g.id && (
                      <tr key={`${g.id}-d`}>
                        <td colSpan={7}>
                          {open.attempts.map((a) => (
                            <details key={a.id} open={a.attempt === open.attempts.length}>
                              <summary>Essai {a.attempt} — {a.provider}/{a.model} — <span className={`feu ${a.status}`} /></summary>
                              {a.report && <DetailedReport report={a.report} />}
                              {a.draft && <details><summary>Code proposé</summary><pre className="code">{a.draft}</pre></details>}
                            </details>
                          ))}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        ))}
      {view === 'audit' && (
        <>
          <label className="champ" style={{ maxWidth: 360 }}>
            Filtrer par action
            <select value={filter} onChange={(e) => setFilter(e.target.value)}>
              <option value="">Toutes</option>
              <option value="auth">Connexions</option>
              <option value="session">Demandes</option>
              <option value="generation">Générations</option>
              <option value="tool">Outils</option>
              <option value="tool.folder">Accès aux dossiers</option>
              <option value="capabilities">Interrupteurs d'accès</option>
              <option value="connectors">Catalogue des connecteurs</option>
              <option value="policy">Politique</option>
              <option value="dependencies">Liste blanche</option>
              <option value="skill">Skills</option>
              <option value="catalog">Rescans</option>
              <option value="user">Utilisateurs</option>
            </select>
          </label>
          {!rows ? <Spinner text="Chargement…" /> : (
            <div className="tableau" style={{ maxHeight: 640 }}>
              <table>
                <thead><tr><th>Date</th><th>Qui</th><th>Action</th><th>Cible</th><th>Détails</th></tr></thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.id}>
                      <td className="court">{formatDate(r.at)}</td>
                      <td>{r.username ?? '—'}</td>
                      <td className="mono">{r.action}</td>
                      <td className="mono aide">{r.target_type} {r.target_id}</td>
                      <td className="mono aide">{r.details ? JSON.stringify(r.details).slice(0, 300) : ''}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}
