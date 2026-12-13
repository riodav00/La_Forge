import { useCallback, useEffect, useState } from 'react';
import { api } from '../../api.ts';
import { ErrorMsg, formatDate, Spinner } from '../../components.tsx';

interface SkillItem {
  id: string;
  name: string;
  module: string;
  version: number;
  updated: string | null;
  author: string | null;
}
interface SkillResp {
  version: number;
  yaml: string;
  versions: { version: number; comment: string | null; author: string | null; created_at: string }[];
}

export function SkillsTab() {
  const [list, setList] = useState<SkillItem[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [skill, setSkill] = useState<SkillResp | null>(null);
  const [yaml, setYaml] = useState('');
  const [comment, setComment] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [viewing, setViewing] = useState<number | null>(null);

  useEffect(() => {
    api<SkillItem[]>('/api/admin/skills').then((l) => {
      setList(l);
      setSelected((s) => s ?? l[0]?.id ?? null);
    }, (e) => setError(e.message));
  }, [info]);

  const load = useCallback(() => {
    if (!selected) return;
    setViewing(null);
    api<SkillResp>(`/api/admin/skills/${selected}`).then((s) => {
      setSkill(s);
      setYaml(s.yaml);
    }, (e) => setError(e.message));
  }, [selected]);
  useEffect(load, [load]);

  const save = async () => {
    setError(null);
    try {
      const r = await api<{ version: number }>(`/api/admin/skills/${selected}`, { method: 'PUT', body: { yaml, comment } });
      setInfo(`Skill enregistré (version ${r.version}). Il s'applique aux prochaines générations ; relancez le rescan si vous avez modifié ses contrôles.`);
      setComment('');
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const view = async (v: number) => {
    const r = await api<{ yaml: string }>(`/api/admin/skills/${selected}/versions/${v}`);
    setYaml(r.yaml);
    setViewing(v);
  };

  if (!list) return error ? <ErrorMsg error={error} /> : <Spinner text="Chargement…" />;
  return (
    <div>
      <div className="onglets">
        {list.map((s) => (
          <button key={s.id} className={selected === s.id ? 'actif' : ''} onClick={() => setSelected(s.id)}>
            {s.name} <span className="aide">{s.module === 'workflows' ? 'workflow · ' : ''}v{s.version}</span>
          </button>
        ))}
      </div>
      {skill && list.find((s) => s.id === selected)?.module === 'workflows' && (
        <div className="message info">
          Skill de workflow : son cadre (<code>scope</code>), ses bonnes pratiques (<code>instructions</code>) et ses exemples de plans guident l’assistant IA des
          workflows, qui choisit le skill adapté à chaque demande. La liste des cartes, des calculs, des connecteurs et les limites sont fournis par la Forge :
          un skill ne peut pas ajouter de nouvelle sorte de carte, ni lever une limite.
        </div>
      )}
      {skill && (
        <div className="carte">
          <p className="aide">
            Un skill regroupe les consignes données au LLM, des exemples de bonnes sorties, les bibliothèques autorisées pour ce type d'outil
            et des contrôles complémentaires (types : requireDependency, requireGlobal, requireElement, requireCall, forbidIdentifier).
            Les accès aux dossiers et aux réglages (<code>capabilities</code>) se gèrent plus simplement dans l'onglet « Accès des outils ».
          </p>
          {viewing !== null && (
            <div className="message info">
              Vous consultez la version {viewing}. L'enregistrer créera une nouvelle version identique (retour arrière).{' '}
              <button className="btn lien" onClick={load}>Revenir à la version actuelle</button>
            </div>
          )}
          <textarea className="code" value={yaml} onChange={(e) => setYaml(e.target.value)} spellCheck={false} />
          <label className="champ">
            Commentaire de version
            <input type="text" value={comment} onChange={(e) => setComment(e.target.value)} />
          </label>
          <ErrorMsg error={error} />
          {info && <div className="message ok">{info}</div>}
          <div className="actions">
            <button className="btn" onClick={save}>Enregistrer une nouvelle version</button>
            <button className="btn secondaire" onClick={async () => { await api(`/api/admin/skills/${selected}/reset`, { method: 'POST' }); setInfo('Skill réinitialisé depuis le dépôt.'); load(); }}>
              Réinitialiser depuis le dépôt
            </button>
          </div>
          <h3>Historique</h3>
          <table>
            <tbody>
              {skill.versions.map((v) => (
                <tr key={v.version}>
                  <td>v{v.version}</td><td>{formatDate(v.created_at)}</td><td>{v.author}</td><td>{v.comment}</td>
                  <td><button className="btn lien" onClick={() => view(v.version)}>consulter</button></td>
                </tr>
              ))}
              <tr><td>v0</td><td>—</td><td>dépôt</td><td>skills/{selected}/skill.yaml</td><td><button className="btn lien" onClick={() => view(0)}>consulter</button></td></tr>
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
