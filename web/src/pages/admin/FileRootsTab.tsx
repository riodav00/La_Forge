import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api } from '../../api.ts';
import { ErrorMsg, Spinner } from '../../components.tsx';

type Access = 'read' | 'write' | 'read_write';

interface Root {
  id: string;
  label: string;
  description: string;
  path: string;
  access: Access;
  accept: string[] | null;
  openToAll: boolean;
  enabled: boolean;
  users: number[];
  groups: number[];
  reachable: { ok: boolean; detail: string | null };
  usage: number;
}
interface Person {
  id: number;
  username: string;
  display_name: string;
}
interface Group {
  id: number;
  name: string;
}

const ACCESS_LABEL: Record<Access, string> = {
  read: 'Lecture',
  write: 'Dépôt (écriture)',
  read_write: 'Lecture et écriture',
};

/** Identifiant saisi : minuscules sans accent, espaces et soulignés changés en tirets (la règle du serveur). */
const slug = (v: string) =>
  v
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .slice(0, 32);

const EMPTY = { id: '', label: '', description: '', path: '', access: 'read' as Access, accept: '', openToAll: true, enabled: true, users: [] as number[], groups: [] as number[] };
type Draft = typeof EMPTY;

/** Dossiers ouverts aux workflows (ADR-002) : un plan ne contient jamais de chemin, ses emplacements sont reliés à ces dossiers. */
export function FileRootsTab() {
  const [data, setData] = useState<{ roots: Root[]; writeExtensions: string[] } | null>(null);
  const [people, setPeople] = useState<{ users: Person[]; groups: Group[] }>({ users: [], groups: [] });
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editing, setEditing] = useState<string | null>(null);

  const load = useCallback(() => api<{ roots: Root[]; writeExtensions: string[] }>('/api/admin/file-roots').then(setData, (e) => setError(e.message)), []);
  useEffect(() => {
    void load();
    api<{ users: Person[]; groups: Group[] }>('/api/admin/users').then(setPeople, () => undefined);
  }, [load]);

  const edit = (r: Root) => {
    setEditing(r.id);
    setDraft({ ...r, accept: (r.accept ?? []).join(' ') });
    setInfo(null);
    setError(null);
  };
  const create = () => {
    setEditing(null);
    setDraft({ ...EMPTY });
    setInfo(null);
    setError(null);
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!draft) return;
    setError(null);
    const accept = draft.accept
      .split(/[\s,;]+/)
      .map((x) => x.trim().toLowerCase())
      .filter(Boolean)
      .map((x) => (x.startsWith('.') ? x : `.${x}`));
    const body = { ...draft, accept: accept.length ? accept : null };
    try {
      const r = await api<{ reachable: { ok: boolean; detail: string | null } }>(editing ? `/api/admin/file-roots/${editing}` : '/api/admin/file-roots', {
        method: editing ? 'PUT' : 'POST',
        body,
      });
      setInfo(`Dossier « ${draft.label} » enregistré.${r.reachable.ok ? '' : ` Attention : ${r.reachable.detail}`}`);
      setDraft(null);
      setEditing(null);
      void load();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const remove = async (r: Root) => {
    if (!confirm(`Supprimer le dossier « ${r.label} » de la liste ? Le dossier lui-même et ses fichiers ne sont pas touchés.`)) return;
    try {
      await api(`/api/admin/file-roots/${r.id}`, { method: 'DELETE' });
      void load();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const toggle = async (r: Root) => {
    try {
      await api(`/api/admin/file-roots/${r.id}`, { method: 'PUT', body: { ...r, enabled: !r.enabled } });
      void load();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  if (!data) return error ? <ErrorMsg error={error} /> : <Spinner text="Chargement…" />;
  const audience = (r: Root) => {
    if (r.openToAll) return 'Tous les agents';
    const names = [
      ...r.groups.map((g) => people.groups.find((x) => x.id === g)?.name ?? `groupe ${g}`),
      ...r.users.map((u) => people.users.find((x) => x.id === u)?.display_name ?? `agent ${u}`),
    ];
    return names.length ? names.join(', ') : 'Personne';
  };

  return (
    <div>
      <div className="titre-section">
        <p className="aide" style={{ margin: 0, maxWidth: 760 }}>
          Un workflow ne contient jamais de chemin : il déclare des <strong>emplacements</strong> (« Entrée », « Archive »…) que son auteur relie à l’un des dossiers
          ci-dessous. Un dossier est vu <strong>par le serveur de la Forge</strong> (dossier local ou partage réseau). Jamais d’écrasement ni de suppression ; les
          extensions écrites sont limitées à la liste blanche ({data.writeExtensions.join(' ')}).
        </p>
        <button className="btn" onClick={create}>Nouveau dossier</button>
      </div>
      <ErrorMsg error={error} />
      {info && <div className="message ok">{info}</div>}

      {draft && (
        <form className="carte" onSubmit={save} style={{ marginBottom: 16 }}>
          <h3 style={{ marginTop: 0 }}>{editing ? `Modifier « ${draft.label} »` : 'Nouveau dossier'}</h3>
          <div className="deux-colonnes">
            <div>
              <label className="champ">
                Identifiant
                <input type="text" value={draft.id} disabled={Boolean(editing)} required pattern="[a-z][a-z0-9-]{1,31}" onChange={(e) => setDraft({ ...draft, id: slug(e.target.value) })} />
                <span className="indication">En minuscules, sans espace (ex. compta-entree). Ne change plus ensuite.</span>
              </label>
              <label className="champ">
                Nom affiché
                <input type="text" value={draft.label} required maxLength={80} onChange={(e) => setDraft({ ...draft, label: e.target.value })} />
              </label>
              <label className="champ">
                Chemin vu par le serveur
                <input type="text" className="mono" value={draft.path} required placeholder="D:\Echanges\Entree ou \\serveur\partage\dossier" onChange={(e) => setDraft({ ...draft, path: e.target.value })} />
              </label>
              <label className="champ">
                Description
                <input type="text" value={draft.description} maxLength={500} onChange={(e) => setDraft({ ...draft, description: e.target.value })} />
              </label>
            </div>
            <div>
              <label className="champ">
                Droits
                <select value={draft.access} onChange={(e) => setDraft({ ...draft, access: e.target.value as Access })}>
                  {Object.entries(ACCESS_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                </select>
                <span className="indication">Déplacer un fichier hors d’un dossier exige « Lecture et écriture ».</span>
              </label>
              <label className="champ">
                Extensions permises
                <input type="text" value={draft.accept} placeholder=".csv .xlsx (vide : toutes en lecture, liste blanche en écriture)" onChange={(e) => setDraft({ ...draft, accept: e.target.value })} />
              </label>
              <label className="interrupteur">
                <input type="checkbox" checked={draft.openToAll} onChange={(e) => setDraft({ ...draft, openToAll: e.target.checked })} /> Ouvert à tous les agents
              </label>
              {!draft.openToAll && (
                <div className="champ">
                  Ouvert aux groupes
                  <div>
                    {people.groups.map((g) => (
                      <label key={g.id} className="interrupteur" style={{ marginRight: 10 }}>
                        <input type="checkbox" checked={draft.groups.includes(g.id)} onChange={(e) => setDraft({ ...draft, groups: e.target.checked ? [...draft.groups, g.id] : draft.groups.filter((x) => x !== g.id) })} /> {g.name}
                      </label>
                    ))}
                    {!people.groups.length && <span className="aide">Aucun groupe (onglet Utilisateurs).</span>}
                  </div>
                  Et aux agents
                  <div>
                    {people.users.map((u) => (
                      <label key={u.id} className="interrupteur" style={{ marginRight: 10 }}>
                        <input type="checkbox" checked={draft.users.includes(u.id)} onChange={(e) => setDraft({ ...draft, users: e.target.checked ? [...draft.users, u.id] : draft.users.filter((x) => x !== u.id) })} /> {u.display_name}
                      </label>
                    ))}
                  </div>
                </div>
              )}
              <label className="interrupteur" style={{ display: 'block', marginTop: 8 }}>
                <input type="checkbox" checked={draft.enabled} onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })} /> Actif
              </label>
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
            <button className="btn" type="submit">Enregistrer</button>
            <button className="btn secondaire" type="button" onClick={() => setDraft(null)}>Annuler</button>
          </div>
        </form>
      )}

      <div className="carte">
        {data.roots.length === 0 ? (
          <p className="aide" style={{ margin: 0 }}>Aucun dossier n’est encore ouvert aux workflows.</p>
        ) : (
          <div className="tableau" style={{ maxHeight: 'none' }}>
            <table>
              <thead>
                <tr><th>Dossier</th><th>Chemin</th><th>Droits</th><th>Extensions</th><th>Ouvert à</th><th>État</th><th>Utilisé par</th><th /></tr>
              </thead>
              <tbody>
                {data.roots.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <strong>{r.label}</strong>
                      <div className="aide mono">{r.id}</div>
                      {r.description && <div className="aide">{r.description}</div>}
                    </td>
                    <td className="mono">
                      {r.path}
                      {!r.reachable.ok && <div><span className="badge warning">{r.reachable.detail}</span></div>}
                    </td>
                    <td>{ACCESS_LABEL[r.access]}</td>
                    <td className="mono">{r.accept?.join(' ') ?? <span className="aide">toutes</span>}</td>
                    <td>{audience(r)}</td>
                    <td>{r.enabled ? <span className="badge published">actif</span> : <span className="badge revoked">coupé</span>}</td>
                    <td>{r.usage ? `${r.usage} emplacement(s)` : <span className="aide">aucun</span>}</td>
                    <td className="court">
                      <button className="btn lien" onClick={() => edit(r)}>modifier</button> ·{' '}
                      <button className="btn lien" onClick={() => toggle(r)}>{r.enabled ? 'couper' : 'réactiver'}</button>
                      {!r.usage && <> · <button className="btn lien" onClick={() => remove(r)}>supprimer</button></>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
