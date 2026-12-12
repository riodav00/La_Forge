import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../api.ts';
import { ErrorMsg, formatDate, Spinner } from '../../components.tsx';
import { IconCheckCircle, IconLock } from '../../icons.tsx';

interface Rule {
  title: string;
  description?: string;
  enabled: boolean;
  severity: 'blocking' | 'warning';
  userMessage: string;
  [k: string]: unknown;
}
interface PolicyDoc {
  csp: { directives: Record<string, string>; headerOnly?: Record<string, string> };
  rules: Record<string, Rule>;
}
interface PolicyResp {
  version: number;
  content: PolicyDoc;
  yaml: string;
  versions: { version: number; comment: string | null; author: string | null; created_at: string }[];
}
interface RescanSummary {
  scanned: number;
  quarantined: { id: string; name: string; reasons: string[] }[];
  restored: { id: string; name: string }[];
  stillCompliant: number;
  policyVersion: number;
  depsVersion: number;
}

const FIXED_KEYS = ['title', 'description', 'enabled', 'severity', 'userMessage'];

export function RulesTab() {
  const [p, setP] = useState<PolicyResp | null>(null);
  const [draft, setDraft] = useState<PolicyDoc | null>(null);
  const [yamlMode, setYamlMode] = useState(false);
  const [yaml, setYaml] = useState('');
  const [comment, setComment] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [rescan, setRescan] = useState<RescanSummary | null>(null);
  const [scanning, setScanning] = useState(false);
  const [runtime, setRuntime] = useState(false);

  const load = useCallback(() => {
    api<PolicyResp>('/api/admin/policy').then((r) => {
      setP(r);
      setDraft(structuredClone(r.content));
      setYaml(r.yaml);
    }, (e) => setError(e.message));
  }, []);
  useEffect(load, [load]);

  if (!p || !draft) return error ? <ErrorMsg error={error} /> : <Spinner text="Chargement…" />;

  const setRule = (id: string, patch: Partial<Rule>) => setDraft({ ...draft, rules: { ...draft.rules, [id]: { ...draft.rules[id], ...patch } } });

  const save = async () => {
    setError(null);
    setInfo(null);
    try {
      const r = await api<{ version: number }>('/api/admin/policy', { method: 'PUT', body: yamlMode ? { yaml, comment } : { content: draft, comment } });
      setInfo(`Politique enregistrée (version ${r.version}). Pensez à relancer le rescan du catalogue pour l'appliquer aux outils existants.`);
      setComment('');
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const doRescan = async () => {
    setScanning(true);
    setError(null);
    try {
      setRescan(await api<RescanSummary>('/api/admin/rescan', { body: { runtime } }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setScanning(false);
    }
  };

  const groups = new Map<string, string[]>();
  for (const id of Object.keys(draft.rules)) {
    const g = id.split('.')[0];
    groups.set(g, [...(groups.get(g) ?? []), id]);
  }
  const GROUP_LABEL: Record<string, string> = {
    js: 'Analyse du code JavaScript (AST)',
    html: 'Structure HTML',
    css: 'Feuilles de style',
    data: 'Données en dur',
    deps: 'Bibliothèques',
    csp: 'Politique de sécurité du contenu',
    runtime: 'Test d\'exécution (navigateur sans réseau)',
    review: 'Relecture par un second LLM',
  };

  return (
    <div>
      <div className="carte">
        <h3 style={{ marginTop: 0 }}>Rescan du catalogue</h3>
        <p className="aide">
          Rejoue les contrôles sur la version courante de chaque outil avec la politique, la liste blanche et les skills actuels.
          Les outils devenus non conformes passent en quarantaine (inaccessibles), avec le motif.
        </p>
        <div className="actions">
          <button className="btn" disabled={scanning} onClick={doRescan}>{scanning ? 'Rescan en cours…' : 'Relancer les contrôles sur tout le catalogue'}</button>
          <label className="interrupteur"><input type="checkbox" checked={runtime} onChange={(e) => setRuntime(e.target.checked)} /> inclure le test d'exécution (plus long)</label>
        </div>
        {rescan && (
          <div className={`message ${rescan.quarantined.length ? 'attention' : 'ok'}`}>
            {rescan.scanned} outil(s) contrôlé(s) avec la politique v{rescan.policyVersion} et la liste blanche v{rescan.depsVersion} :{' '}
            {rescan.quarantined.length} mis en quarantaine, {rescan.restored.length} rétabli(s), {rescan.stillCompliant} toujours conforme(s).
            {rescan.quarantined.map((q) => (
              <div key={q.id} style={{ marginTop: 6 }}>
                <IconLock /> <Link to={`/outils/${q.id}`}>{q.name}</Link> : {q.reasons.join(' ; ')}
              </div>
            ))}
            {rescan.restored.map((q) => <div key={q.id}><IconCheckCircle /> <Link to={`/outils/${q.id}`}>{q.name}</Link> rétabli</div>)}
          </div>
        )}
      </div>

      <div className="carte">
        <div className="actions" style={{ marginTop: 0, justifyContent: 'space-between' }}>
          <h3 style={{ margin: 0 }}>Politique de contrôle — version {p.version}</h3>
          <label className="interrupteur"><input type="checkbox" checked={yamlMode} onChange={(e) => setYamlMode(e.target.checked)} /> éditer en YAML</label>
        </div>
        <p className="aide">
          Les contrôles marqués « imposé par le module » restent bloquants même si vous les assouplissez ici. La relecture LLM n'est jamais bloquante.
        </p>

        {yamlMode ? (
          <textarea className="code" value={yaml} onChange={(e) => setYaml(e.target.value)} spellCheck={false} />
        ) : (
          [...groups].map(([g, ids]) => (
            <div key={g}>
              <h3>{GROUP_LABEL[g] ?? g}</h3>
              <div className="tableau" style={{ maxHeight: 'none' }}>
                <table>
                  <thead><tr><th style={{ width: 70 }}>Active</th><th>Règle</th><th style={{ width: 150 }}>Sévérité</th><th>Paramètres</th></tr></thead>
                  <tbody>
                    {ids.map((id) => {
                      const r = draft.rules[id];
                      const params = Object.keys(r).filter((k) => !FIXED_KEYS.includes(k));
                      return (
                        <tr key={id}>
                          <td><input type="checkbox" checked={r.enabled} onChange={(e) => setRule(id, { enabled: e.target.checked })} /></td>
                          <td>
                            <strong>{r.title}</strong> <span className="mono aide">{id}</span>
                            {r.description && <div className="aide">{r.description}</div>}
                            <details>
                              <summary className="aide">Message affiché à l'utilisateur</summary>
                              <input type="text" value={r.userMessage} onChange={(e) => setRule(id, { userMessage: e.target.value })} />
                            </details>
                          </td>
                          <td>
                            <select value={r.severity} onChange={(e) => setRule(id, { severity: e.target.value as Rule['severity'] })}>
                              <option value="blocking">Bloquant</option>
                              <option value="warning">Avertissement</option>
                            </select>
                          </td>
                          <td>
                            {params.map((k) => (
                              <ParamEditor key={k} name={k} value={r[k]} onChange={(v) => setRule(id, { [k]: v })} />
                            ))}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          ))
        )}
        <label className="champ">
          Commentaire de version
          <input type="text" value={comment} onChange={(e) => setComment(e.target.value)} placeholder="Ex. : interdiction du stockage navigateur assouplie" />
        </label>
        <ErrorMsg error={error} />
        {info && <div className="message ok">{info}</div>}
        <div className="actions">
          <button className="btn" onClick={save}>Enregistrer une nouvelle version</button>
          <button className="btn secondaire" onClick={async () => { await api('/api/admin/policy/reset', { method: 'POST' }); setInfo('Politique réinitialisée aux valeurs par défaut.'); load(); }}>
            Réinitialiser aux valeurs par défaut
          </button>
        </div>
      </div>

      <div className="carte">
        <h3 style={{ marginTop: 0 }}>Historique des versions</h3>
        <table>
          <thead><tr><th>Version</th><th>Date</th><th>Auteur</th><th>Commentaire</th></tr></thead>
          <tbody>
            {p.versions.map((v) => <tr key={v.version}><td>v{v.version}</td><td>{formatDate(v.created_at)}</td><td>{v.author}</td><td>{v.comment}</td></tr>)}
            <tr><td>v0</td><td>—</td><td>dépôt</td><td>Valeurs par défaut (config/policies.yaml)</td></tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}

function ParamEditor({ name, value, onChange }: { name: string; value: unknown; onChange: (v: unknown) => void }) {
  if (Array.isArray(value))
    return (
      <label className="champ" style={{ margin: '4px 0', fontWeight: 400 }}>
        <span className="aide">{name} (un motif par ligne)</span>
        <textarea className="mono" style={{ minHeight: 60 }} value={value.join('\n')} onChange={(e) => onChange(e.target.value.split('\n').map((s) => s.trim()).filter(Boolean))} />
      </label>
    );
  if (typeof value === 'number')
    return (
      <label className="champ" style={{ margin: '4px 0', fontWeight: 400 }}>
        <span className="aide">{name}</span>
        <input type="text" value={value} onChange={(e) => onChange(Number(e.target.value) || 0)} />
      </label>
    );
  if (typeof value === 'boolean')
    return <label className="interrupteur"><input type="checkbox" checked={value} onChange={(e) => onChange(e.target.checked)} /> {name}</label>;
  return <div className="aide">{name} : {JSON.stringify(value)}</div>;
}
