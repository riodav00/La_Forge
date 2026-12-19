import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../api.ts';
import { ErrorMsg, formatDate, Spinner } from '../../components.tsx';

type Kind = 'local-folder' | 'settings' | 'connector' | 'print' | 'dialogs' | 'storage' | 'agent';
interface Platform {
  localFolders: boolean;
  settings: boolean;
  settingsMaxKb: number;
  connectors: boolean;
  storage: boolean;
  storageFileMaxMb: number;
  storageSharedMaxMb: number;
  storageUserMaxMb: number;
  storageMaxRecords: number;
  storageRecordMaxKb: number;
  source: 'console' | 'app.yaml';
}
interface SkillCaps {
  id: string;
  name: string;
  version: number;
  kinds: Kind[];
  effective: Kind[];
}
interface ToolCaps {
  id: string;
  name: string;
  status: string;
  version: number;
  owner: string | null;
  slots: { id: string; label: string; access: 'read' | 'write'; accept: string[] }[];
  settings: boolean;
  error: string | null;
  users: number;
  usersWithSettings: number;
  reads30d: number;
  writes30d: number;
  lastActivity: string | null;
}
interface Resp {
  platform: Platform;
  defaults: Omit<Platform, 'source'>;
  skills: SkillCaps[];
  tools: ToolCaps[];
}

const KIND_LABEL: Record<Kind, string> = {
  'local-folder': 'Dossiers choisis par l’utilisateur',
  settings: 'Réglages conservés par la Forge',
  connector: 'Connecteurs du catalogue',
  print: 'Impression (navigateur)',
  dialogs: 'Messages et questions affichés par la Forge',
  storage: 'Espaces de stockage (données et fichiers)',
  agent: 'Agents IA du Studio (si le Studio est activé)',
};

/** Quotas des espaces de stockage : libellé, unité, bornes. */
const STORAGE_LIMITS: { key: 'storageFileMaxMb' | 'storageSharedMaxMb' | 'storageUserMaxMb' | 'storageMaxRecords' | 'storageRecordMaxKb'; label: string; min: number; max: number }[] = [
  { key: 'storageFileMaxMb', label: 'Taille maximale d’un fichier (Mo)', min: 1, max: 100 },
  { key: 'storageSharedMaxMb', label: 'Volume d’un espace commun (Mo)', min: 1, max: 10_000 },
  { key: 'storageUserMaxMb', label: 'Volume d’un espace personnel, par outil (Mo)', min: 1, max: 10_000 },
  { key: 'storageMaxRecords', label: 'Éléments par espace de données', min: 10, max: 1_000_000 },
  { key: 'storageRecordMaxKb', label: 'Taille maximale d’un élément (Ko)', min: 1, max: 4096 },
];

/** Accès étendus des outils (ADR-001, niveau N1) : interrupteurs généraux, ouverture par skill, outils concernés. */
export function CapabilitiesTab() {
  const [data, setData] = useState<Resp | null>(null);
  const [form, setForm] = useState<Omit<Platform, 'source'> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [rescanAdvised, setRescanAdvised] = useState(false);

  const load = useCallback(() => {
    api<Resp>('/api/admin/capabilities').then((d) => {
      setData(d);
      const { source: _s, ...platform } = d.platform;
      setForm(platform);
    }, (e) => setError(e.message));
  }, []);
  useEffect(load, [load]);

  const run = async (fn: () => Promise<string | void>) => {
    setError(null);
    setInfo(null);
    try {
      const msg = await fn();
      if (msg) setInfo(msg);
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const savePlatform = () =>
    run(async () => {
      const r = await api<{ rescanAdvised: boolean }>('/api/admin/capabilities', { method: 'PUT', body: form });
      setRescanAdvised(r.rescanAdvised);
      return 'Interrupteurs enregistrés. Ils s’appliquent immédiatement aux nouvelles générations et aux ouvertures d’outils.';
    });

  const setSkill = (s: SkillCaps, kind: Kind, on: boolean) =>
    run(async () => {
      const next = on ? [...s.kinds, kind] : s.kinds.filter((k) => k !== kind);
      const r = await api<{ version: number }>(`/api/admin/skills/${s.id}/capabilities`, { method: 'PUT', body: { capabilities: next } });
      if (!on) setRescanAdvised(true);
      return `Skill « ${s.name} » : nouvelle version ${r.version}.`;
    });

  const resetContexts = (t: ToolCaps) =>
    run(async () => {
      if (!window.confirm(`Effacer les réglages et les noms de dossiers conservés pour les ${t.users} utilisateur(s) de « ${t.name} » ?`)) return;
      const r = await api<{ cleared: number }>(`/api/admin/tools/${t.id}/contexts`, { method: 'DELETE' });
      return `${r.cleared} contexte(s) effacé(s) pour « ${t.name} ». Les dossiers reliés dans les navigateurs devront être confirmés à nouveau.`;
    });

  if (!data || !form) return error ? <ErrorMsg error={error} /> : <Spinner text="Chargement…" />;
  const p = data.platform;
  const dirty = (Object.keys(form) as (keyof typeof form)[]).some((k) => form[k] !== p[k]);

  return (
    <div>
      <p className="aide">
        Par défaut, un outil n’a accès à rien. Ici, vous ouvrez des accès facultatifs, toujours déclarés par l’outil, contrôlés à la publication et
        tracés : lire ou enregistrer dans un dossier <strong>que l’utilisateur choisit lui-même</strong>, et conserver ses réglages. Un accès n’est
        possible que s’il est ouvert à la fois ici (interrupteur général) et pour le skill de l’outil. Documentation : <code>docs/CAPACITES.md</code>.
      </p>
      <ErrorMsg error={error} />
      {info && <div className="message ok">{info}</div>}
      {rescanAdvised && (
        <div className="message attention">
          Vous avez fermé un accès. Les outils publiés qui l’utilisent restent ouverts tant que le catalogue n’a pas été recontrôlé :{' '}
          <Link to="/admin/regles">lancer le rescan</Link> pour les mettre en quarantaine.
        </div>
      )}

      <div className="carte">
        <h3 style={{ marginTop: 0 }}>Interrupteurs généraux</h3>
        <p className="aide">
          {p.source === 'console' ? 'Valeurs enregistrées dans la console.' : 'Valeurs de config/app.yaml.'} Couper un accès le retire à tous les
          outils, quel que soit leur skill.
        </p>
        <label className="interrupteur">
          <input type="checkbox" checked={form.localFolders} onChange={(e) => setForm({ ...form, localFolders: e.target.checked })} /> {KIND_LABEL['local-folder']}
          <span className="aide"> — lecture et enregistrement sans écrasement, Chrome et Edge</span>
        </label>
        <label className="interrupteur">
          <input type="checkbox" checked={form.settings} onChange={(e) => setForm({ ...form, settings: e.target.checked })} /> {KIND_LABEL.settings}
          <span className="aide"> — par utilisateur et par outil, sur tous ses postes</span>
        </label>
        <label className="interrupteur">
          <input type="checkbox" checked={form.connectors} onChange={(e) => setForm({ ...form, connectors: e.target.checked })} /> {KIND_LABEL.connector}
          <span className="aide"> — API interrogées par la Forge, en lecture (catalogue : onglet « Connecteurs »)</span>
        </label>
        <label className="interrupteur">
          <input type="checkbox" checked={form.storage} onChange={(e) => setForm({ ...form, storage: e.target.checked })} /> {KIND_LABEL.storage}
          <span className="aide"> — données (JSON) et fichiers conservés par la Forge, chiffrés, propres à chaque utilisateur ou communs à l’outil</span>
        </label>
        {form.storage && (
          <div className="grille-quotas">
            {STORAGE_LIMITS.map((l) => (
              <label className="champ" key={l.key}>
                {l.label}
                <input type="number" min={l.min} max={l.max} value={form[l.key]} onChange={(e) => setForm({ ...form, [l.key]: Number(e.target.value) })} />
              </label>
            ))}
          </div>
        )}
        <label className="champ" style={{ maxWidth: 260 }}>
          Taille maximale des réglages (Ko)
          <input type="number" min={1} max={1024} value={form.settingsMaxKb} onChange={(e) => setForm({ ...form, settingsMaxKb: Number(e.target.value) })} />
        </label>
        <div className="actions">
          <button className="btn" disabled={!dirty} onClick={savePlatform}>Enregistrer</button>
          {p.source === 'console' && (
            <button className="btn secondaire" onClick={() => run(async () => { await api('/api/admin/capabilities/reset', { method: 'POST' }); return 'Retour aux valeurs de config/app.yaml.'; })}>
              Revenir aux valeurs de app.yaml
            </button>
          )}
        </div>
      </div>

      <div className="carte">
        <h3 style={{ marginTop: 0 }}>Accès ouverts par skill</h3>
        <p className="aide">
          L’IA ne propose ces accès que pour les skills cochés. Chaque modification crée une nouvelle version du skill (historique dans l’onglet Skills).
        </p>
        <p className="aide">
          Impression et messages n’ont pas d’interrupteur général : ils ne donnent accès à aucune donnée. Seule l’impression élargit le bac à sable de l’outil qui la déclare (fenêtre d’impression du navigateur).
        </p>
        <table>
          <thead>
            <tr>
              <th>Skill</th>
              {(Object.keys(KIND_LABEL) as Kind[]).map((k) => <th key={k}>{KIND_LABEL[k]}</th>)}
            </tr>
          </thead>
          <tbody>
            {data.skills.map((s) => (
              <tr key={s.id}>
                <td>{s.name} <span className="aide">v{s.version}</span></td>
                {(Object.keys(KIND_LABEL) as Kind[]).map((k) => (
                  <td key={k}>
                    <input type="checkbox" checked={s.kinds.includes(k)} onChange={(e) => setSkill(s, k, e.target.checked)} aria-label={`${KIND_LABEL[k]} pour ${s.name}`} />
                    {s.kinds.includes(k) && !s.effective.includes(k) && <span className="aide"> coupé par l’interrupteur général</span>}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="carte">
        <h3 style={{ marginTop: 0 }}>Outils qui déclarent des accès</h3>
        {!data.tools.length ? (
          <p className="aide">Aucun outil publié ne déclare d’accès pour l’instant.</p>
        ) : (
          <div className="tableau">
            <table>
              <thead>
                <tr><th>Outil</th><th>Accès déclarés</th><th>Utilisateurs</th><th>Activité (30 j)</th><th /></tr>
              </thead>
              <tbody>
                {data.tools.map((t) => (
                  <tr key={t.id}>
                    <td>
                      <Link to={`/outils/${t.id}`}>{t.name}</Link> <span className="aide">v{t.version}{t.owner ? ` · ${t.owner}` : ''}</span>
                      {t.status !== 'published' && <> <span className="badge quarantined">{t.status === 'quarantined' ? 'quarantaine' : t.status}</span></>}
                    </td>
                    <td>
                      {t.slots.map((s) => (
                        <div key={s.id}>
                          <span className={`badge ${s.access === 'read' ? 'info' : 'warning'}`}>{s.access === 'read' ? 'Lecture' : 'Enregistrement'}</span> {s.label}
                          {s.accept.length > 0 && <span className="aide"> ({s.accept.join(' ')})</span>}
                        </div>
                      ))}
                      {t.settings && <div><span className="badge info">Réglages</span></div>}
                      {t.error && <div className="aide">Déclaration illisible : {t.error}</div>}
                    </td>
                    <td>{t.users}{t.usersWithSettings ? <span className="aide"> · {t.usersWithSettings} avec réglages</span> : null}</td>
                    <td>
                      {t.reads30d} lecture(s), {t.writes30d} enregistrement(s)
                      {t.lastActivity && <div className="aide">dernière : {formatDate(t.lastActivity)}</div>}
                    </td>
                    <td>{t.users > 0 && <button className="btn lien" onClick={() => resetContexts(t)}>Effacer les contextes</button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="aide">Le détail des opérations (qui, quel outil, combien de fichiers, sans leur contenu) figure dans le journal d’audit, filtre « Accès aux dossiers ».</p>
      </div>
    </div>
  );
}
