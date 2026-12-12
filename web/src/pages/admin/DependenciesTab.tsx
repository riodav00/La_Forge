import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api } from '../../api.ts';
import { ErrorMsg, formatDate, Spinner } from '../../components.tsx';

interface Dep {
  name: string;
  version: string;
  license: string;
  sha256: string;
  file: string;
  global: string;
  description: string;
  status: 'active' | 'revoked';
}
interface Resp {
  version: number;
  content: { dependencies: Dep[] };
  versions: { version: number; comment: string | null; author: string | null; created_at: string }[];
}

export function DependenciesTab() {
  const [r, setR] = useState<Resp | null>(null);
  const [deps, setDeps] = useState<Dep[]>([]);
  const [comment, setComment] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  const load = useCallback(() => {
    api<Resp>('/api/admin/dependencies').then((x) => {
      setR(x);
      setDeps(structuredClone(x.content.dependencies));
    }, (e) => setError(e.message));
  }, []);
  useEffect(load, [load]);

  const save = async () => {
    setError(null);
    try {
      const x = await api<{ version: number }>('/api/admin/dependencies', { method: 'PUT', body: { content: { dependencies: deps }, comment } });
      setInfo(`Liste blanche enregistrée (version ${x.version}). Relancez le rescan pour l'appliquer au catalogue.`);
      setComment('');
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const upload = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError(null);
    try {
      const x = await api<{ version: number; entry: Dep }>('/api/admin/dependencies/upload', { form: new FormData(e.currentTarget) });
      setInfo(`${x.entry.name}@${x.entry.version} ajoutée (empreinte ${x.entry.sha256.slice(0, 16)}…).`);
      e.currentTarget.reset();
      load();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  if (!r) return error ? <ErrorMsg error={error} /> : <Spinner text="Chargement…" />;
  return (
    <div>
      <div className="carte">
        <h3 style={{ marginTop: 0 }}>Bibliothèques autorisées — version {r.version}</h3>
        <p className="aide">
          Les bibliothèques sont embarquées dans chaque outil (jamais chargées depuis Internet) et vérifiées par leur empreinte sha256.
          Toute bibliothèque absente ou révoquée provoque un refus ; pour qu'un type d'outil puisse l'utiliser, déclarez-la aussi dans son skill.
        </p>
        <div className="tableau" style={{ maxHeight: 'none' }}>
          <table>
            <thead><tr><th>Bibliothèque</th><th>Version</th><th>Licence</th><th>Empreinte sha256</th><th>Variable</th><th>Statut</th></tr></thead>
            <tbody>
              {deps.map((d, i) => (
                <tr key={`${d.name}@${d.version}`}>
                  <td><strong>{d.name}</strong><div className="aide">{d.description}</div></td>
                  <td>{d.version}</td>
                  <td>{d.license}</td>
                  <td className="mono" title={d.sha256}>{d.sha256.slice(0, 20)}…</td>
                  <td className="mono">{d.global}</td>
                  <td>
                    <select value={d.status} onChange={(e) => setDeps(deps.map((x, j) => (j === i ? { ...x, status: e.target.value as Dep['status'] } : x)))}>
                      <option value="active">Autorisée</option>
                      <option value="revoked">Révoquée</option>
                    </select>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <label className="champ">
          Commentaire de version
          <input type="text" value={comment} onChange={(e) => setComment(e.target.value)} />
        </label>
        <ErrorMsg error={error} />
        {info && <div className="message ok">{info}</div>}
        <div className="actions"><button className="btn" onClick={save}>Enregistrer une nouvelle version</button></div>
      </div>

      <form className="carte" onSubmit={upload}>
        <h3 style={{ marginTop: 0 }}>Ajouter une bibliothèque</h3>
        <p className="aide">Fichier JavaScript autonome (UMD/minifié). L'empreinte est calculée par la plateforme à partir du fichier déposé.</p>
        <div className="deux-colonnes">
          <label className="champ">Nom<input type="text" name="name" required pattern="[\w.\-]+" /></label>
          <label className="champ">Version exacte<input type="text" name="version" required /></label>
          <label className="champ">Licence<input type="text" name="license" required /></label>
          <label className="champ">Variable globale exposée<input type="text" name="global" /></label>
        </div>
        <label className="champ">Description<input type="text" name="description" /></label>
        <label className="champ">Fichier<input type="file" name="file" accept=".js" required /></label>
        <div className="actions"><button className="btn" type="submit">Ajouter à la liste blanche</button></div>
      </form>

      <div className="carte">
        <h3 style={{ marginTop: 0 }}>Historique</h3>
        <table>
          <tbody>
            {r.versions.map((v) => <tr key={v.version}><td>v{v.version}</td><td>{formatDate(v.created_at)}</td><td>{v.author}</td><td>{v.comment}</td></tr>)}
            <tr><td>v0</td><td>—</td><td>dépôt</td><td>config/dependencies.yaml</td></tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}
