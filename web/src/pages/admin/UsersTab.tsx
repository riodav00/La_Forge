import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api } from '../../api.ts';
import { ErrorMsg, Spinner } from '../../components.tsx';

interface U {
  id: number;
  username: string;
  display_name: string;
  role: 'user' | 'admin';
  active: number;
  groups: number[];
  llm: { hasKey: boolean; keyHint: string | null; keyUnreadable: boolean; model: string | null };
}
interface G {
  id: number;
  name: string;
}

export function UsersTab() {
  const [data, setData] = useState<{ users: U[]; groups: G[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const load = useCallback(() => api<{ users: U[]; groups: G[] }>('/api/admin/users').then(setData, (e) => setError(e.message)), []);
  useEffect(() => void load(), [load]);

  const patch = async (id: number, body: Record<string, unknown>) => {
    setError(null);
    try {
      await api(`/api/admin/users/${id}`, { method: 'PATCH', body });
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const putKey = async (u: U, key: string | null) => {
    setError(null);
    setInfo(null);
    try {
      await api(`/api/admin/users/${u.id}/llm-key`, { method: 'PUT', body: { key } });
      setInfo(key ? `Clé LiteLLM enregistrée pour ${u.username}.` : `Clé LiteLLM retirée pour ${u.username}.`);
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const setKey = (u: U) => {
    const key = prompt(`Clé virtuelle LiteLLM de ${u.username} (sk-…) ?`)?.trim();
    if (key) putKey(u, key);
  };
  const removeKey = (u: U) => {
    if (confirm(`Retirer la clé LiteLLM de ${u.username} ? Cette personne ne pourra plus créer d'outil.`)) putKey(u, null);
  };

  const create = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    try {
      await api('/api/admin/users', { body: { username: f.get('username'), displayName: f.get('displayName'), password: f.get('password'), role: f.get('role') } });
      setInfo('Utilisateur créé.');
      e.currentTarget.reset();
      load();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const createGroup = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    try {
      await api('/api/admin/groups', { body: { name: f.get('name') } });
      e.currentTarget.reset();
      load();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  if (!data) return error ? <ErrorMsg error={error} /> : <Spinner text="Chargement…" />;
  return (
    <div>
      <ErrorMsg error={error} />
      {info && <div className="message ok">{info}</div>}
      <div className="carte">
        <h3 style={{ marginTop: 0 }}>Utilisateurs</h3>
        <div className="tableau" style={{ maxHeight: 'none' }}>
          <table>
            <thead><tr><th>Identifiant</th><th>Nom</th><th>Rôle</th><th>Groupes</th><th>Clé LiteLLM</th><th>Actif</th><th /></tr></thead>
            <tbody>
              {data.users.map((u) => (
                <tr key={u.id}>
                  <td className="mono">{u.username}</td>
                  <td>{u.display_name}</td>
                  <td>
                    <select value={u.role} onChange={(e) => patch(u.id, { role: e.target.value })}>
                      <option value="user">Utilisateur</option>
                      <option value="admin">Administrateur</option>
                    </select>
                  </td>
                  <td>
                    {data.groups.map((g) => (
                      <label key={g.id} className="interrupteur" style={{ marginRight: 10 }}>
                        <input
                          type="checkbox"
                          checked={u.groups.includes(g.id)}
                          onChange={(e) => patch(u.id, { groups: e.target.checked ? [...u.groups, g.id] : u.groups.filter((x) => x !== g.id) })}
                        />{' '}
                        {g.name}
                      </label>
                    ))}
                  </td>
                  <td className="court">
                    {u.llm.hasKey ? <span className="mono">{u.llm.keyHint}</span> : u.llm.keyUnreadable ? <span className="badge warning">à ressaisir</span> : <span className="aide">aucune</span>}
                    {u.llm.model && <div className="aide">{u.llm.model}</div>}
                    <div>
                      <button className="btn lien" onClick={() => setKey(u)}>{u.llm.hasKey ? 'remplacer' : 'définir'}</button>
                      {(u.llm.hasKey || u.llm.keyUnreadable) && <> · <button className="btn lien" onClick={() => removeKey(u)}>retirer</button></>}
                    </div>
                  </td>
                  <td><input type="checkbox" checked={Boolean(u.active)} onChange={(e) => patch(u.id, { active: e.target.checked })} /></td>
                  <td>
                    <button className="btn lien" onClick={() => { const pw = prompt(`Nouveau mot de passe pour ${u.username} ?`); if (pw) patch(u.id, { password: pw }); }}>
                      mot de passe
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <div className="deux-colonnes" style={{ marginTop: 16 }}>
        <form className="carte" onSubmit={create}>
          <h3 style={{ marginTop: 0 }}>Nouvel utilisateur</h3>
          <label className="champ">Identifiant<input type="text" name="username" required /></label>
          <label className="champ">Nom affiché<input type="text" name="displayName" required /></label>
          <label className="champ">Mot de passe<input type="password" name="password" required minLength={4} /></label>
          <label className="champ">Rôle<select name="role"><option value="user">Utilisateur</option><option value="admin">Administrateur</option></select></label>
          <button className="btn" type="submit">Créer</button>
        </form>
        <form className="carte" onSubmit={createGroup}>
          <h3 style={{ marginTop: 0 }}>Groupes</h3>
          <ul>{data.groups.map((g) => <li key={g.id}>{g.name}</li>)}</ul>
          <label className="champ">Nouveau groupe<input type="text" name="name" required /></label>
          <button className="btn" type="submit">Créer le groupe</button>
        </form>
      </div>
    </div>
  );
}
