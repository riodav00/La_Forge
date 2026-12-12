import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../../api.ts';
import { ErrorMsg, formatDate, Spinner } from '../../components.tsx';

interface OperationView {
  ref: string;
  label: string;
  description: string;
  path: string;
  input: { name: string; label: string; type: string; required: boolean }[];
  pick: string[] | null;
  fields: string[];
  withFolderData: boolean;
  example: Record<string, unknown>;
  calls30d: number;
  errors30d: number;
  users30d: number;
  lastCall: string | null;
  tools: { id: string; name: string }[];
}
interface ConnectorView {
  id: string;
  name: string;
  provider: string;
  description: string;
  baseUrl: string;
  status: 'active' | 'disabled';
  auth: string;
  skills: string[] | null;
  limits: { perUserPerMinute: number; perUserPerDay: number; maxPerSecond: number };
  available: boolean;
  reason: string | null;
  operations: OperationView[];
}
interface Resp {
  version: number;
  yaml: string;
  versions: { version: number; comment: string | null; author: string | null; created_at: string }[];
  secrets: { provider: string; ready: boolean; detail: string };
  connectors: ConnectorView[];
}

const AUTH_LABEL: Record<string, string> = {
  none: 'aucune (API publique)',
  'api-key': 'clé d’API (secret CONNECTOR_…)',
  bearer: 'jeton applicatif (secret CONNECTOR_…)',
  'entra-delegated': 'Entra ID, droits délégués de l’utilisateur',
};

/** Catalogue des connecteurs (ADR-001, phase 2) : référencés par la DSI, jamais par l'utilisateur. */
export function ConnectorsTab() {
  const [data, setData] = useState<Resp | null>(null);
  const [yaml, setYaml] = useState('');
  const [comment, setComment] = useState('');
  const [viewing, setViewing] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [rescanAdvised, setRescanAdvised] = useState(false);

  const load = useCallback(() => {
    setViewing(null);
    api<Resp>('/api/admin/connectors').then((d) => {
      setData(d);
      setYaml(d.yaml);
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

  const setStatus = (c: ConnectorView, status: 'active' | 'disabled') =>
    run(async () => {
      const r = await api<{ version: number; rescanAdvised: boolean }>(`/api/admin/connectors/${c.id}/status`, { method: 'PUT', body: { status } });
      setRescanAdvised(r.rescanAdvised);
      return `${c.name} ${status === 'active' ? 'réactivé' : 'coupé pour tous les outils'} (catalogue v${r.version}).`;
    });

  const save = () =>
    run(async () => {
      const r = await api<{ version: number }>('/api/admin/connectors', { method: 'PUT', body: { yaml, comment } });
      setComment('');
      setRescanAdvised(true);
      return `Catalogue enregistré (version ${r.version}). Il s'applique immédiatement aux appels ; relancez le rescan pour recontrôler les outils publiés.`;
    });

  const view = async (v: number) => {
    const r = await api<{ yaml: string }>(`/api/admin/connectors/versions/${v}`);
    setYaml(r.yaml);
    setViewing(v);
  };

  if (!data) return error ? <ErrorMsg error={error} /> : <Spinner text="Chargement…" />;
  return (
    <div>
      <p className="aide">
        Les outils n’accèdent jamais au réseau. Ils appellent <code>forge.call('connecteur.operation', {'{…}'})</code> et c’est la Forge qui interroge
        l’API : adresse figée ici, paramètres contrôlés, réponse transmise en lecture (complète, ou restreinte si vous le décidez), quotas, trace de chaque appel (sans le contenu). Un connecteur
        n’est proposé que si l’accès « Connecteurs du catalogue » est ouvert (onglet <Link to="/admin/acces">Accès des outils</Link>) pour le skill de l’outil.
      </p>
      <div className={`message ${data.secrets.ready ? 'info' : 'attention'}`}>
        Secrets des connecteurs : {data.secrets.detail}
      </div>
      <ErrorMsg error={error} />
      {info && <div className="message ok">{info}</div>}
      {rescanAdvised && (
        <div className="message attention">
          Les outils publiés ne sont recontrôlés qu’au rescan : <Link to="/admin/regles">lancer le rescan</Link> pour mettre en quarantaine ceux qui utilisent
          un connecteur coupé ou retiré. Les appels, eux, sont refusés immédiatement.
        </div>
      )}

      {data.connectors.length === 0 && <div className="carte"><p className="aide">Aucun connecteur au catalogue.</p></div>}
      {data.connectors.map((c) => (
        <div className="carte" key={c.id}>
          <div className="acces-titre" style={{ justifyContent: 'space-between' }}>
            <h3 style={{ margin: 0 }}>
              {c.name} <span className="aide mono">{c.id}</span>{' '}
              <span className={`badge ${c.available ? 'published' : c.status === 'disabled' ? 'revoked' : 'warning'}`}>
                {c.available ? 'disponible' : c.status === 'disabled' ? 'coupé' : 'indisponible'}
              </span>
            </h3>
            {c.status === 'active' ? (
              <button className="btn secondaire petit" onClick={() => setStatus(c, 'disabled')}>Couper pour tous les outils</button>
            ) : (
              <button className="btn petit" onClick={() => setStatus(c, 'active')}>Réactiver</button>
            )}
          </div>
          {c.description && <p>{c.description}</p>}
          {!c.available && c.reason && <div className="message attention">{c.reason}</div>}
          <p className="aide">
            {c.provider && <>Fournisseur : {c.provider} · </>}Adresse : <span className="mono">{c.baseUrl}</span> · Authentification : {AUTH_LABEL[c.auth] ?? c.auth}
            {' · '}Limites : {c.limits.perUserPerMinute}/min et {c.limits.perUserPerDay}/jour par utilisateur, {c.limits.maxPerSecond}/s vers le service
            {c.skills && <> · Skills : {c.skills.join(', ')}</>}
          </p>
          {c.operations.map((o) => <OperationCard key={o.ref} op={o} disabled={!c.available} />)}
        </div>
      ))}

      <div className="carte">
        <h3 style={{ marginTop: 0 }}>Catalogue — version {data.version}</h3>
        <p className="aide">
          Référence complète des champs dans <code>docs/CONNECTEURS.md</code>. Les secrets ne s’écrivent jamais ici : seulement leur nom (CONNECTOR_…).
        </p>
        {viewing !== null && (
          <div className="message info">
            Vous consultez la version {viewing}. L’enregistrer créera une nouvelle version identique (retour arrière).{' '}
            <button className="btn lien" onClick={load}>Revenir à la version actuelle</button>
          </div>
        )}
        <textarea className="code" value={yaml} onChange={(e) => setYaml(e.target.value)} spellCheck={false} />
        <label className="champ">
          Commentaire de version
          <input type="text" value={comment} onChange={(e) => setComment(e.target.value)} />
        </label>
        <div className="actions">
          <button className="btn" onClick={save}>Enregistrer une nouvelle version</button>
          <button className="btn secondaire" onClick={() => run(async () => { await api('/api/admin/connectors/reset', { method: 'POST' }); return 'Catalogue réinitialisé depuis config/connectors.yaml.'; })}>
            Réinitialiser depuis le dépôt
          </button>
        </div>
        <h3>Historique</h3>
        <table>
          <tbody>
            {data.versions.map((v) => (
              <tr key={v.version}>
                <td>v{v.version}</td><td>{formatDate(v.created_at)}</td><td>{v.author}</td><td>{v.comment}</td>
                <td><button className="btn lien" onClick={() => view(v.version)}>consulter</button></td>
              </tr>
            ))}
            <tr><td>v0</td><td>—</td><td>dépôt</td><td>config/connectors.yaml</td><td><button className="btn lien" onClick={() => view(0)}>consulter</button></td></tr>
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** Une opération : entrées, champs renvoyés, usage, et essai réel par l'administrateur. */
function OperationCard({ op, disabled }: { op: OperationView; disabled: boolean }) {
  const [input, setInput] = useState(JSON.stringify(op.example, null, 2));
  const [result, setResult] = useState<{ value: unknown; status: number; durationMs: number; bytes: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);

  const test = async () => {
    setError(null);
    setResult(null);
    setBusy(true);
    try {
      setResult(await api('/api/admin/connectors/test', { body: { operation: op.ref, input: JSON.parse(input || '{}') } }));
    } catch (e) {
      setError(e instanceof SyntaxError ? 'Paramètres : JSON invalide.' : (e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="carte" style={{ background: 'var(--fond)', boxShadow: 'none' }}>
      <div className="acces-titre" style={{ justifyContent: 'space-between' }}>
        <div>
          <strong>{op.label}</strong> <span className="mono aide">{op.ref}</span> <span className="badge info">lecture</span>{' '}
          {op.withFolderData ? <span className="badge warning">utilisable avec un dossier lu</span> : null}
        </div>
        <button className="btn lien" onClick={() => setOpen(!open)}>{open ? 'Masquer' : 'Détail et test'}</button>
      </div>
      <p className="aide">
        30 derniers jours : {op.calls30d} appel(s), {op.errors30d} erreur(s), {op.users30d} utilisateur(s)
        {op.lastCall && <> · dernier : {formatDate(op.lastCall)}</>}
        {' · '}Outils : {op.tools.length ? op.tools.map((t, i) => <span key={t.id}>{i ? ', ' : ''}<Link to={`/outils/${t.id}`}>{t.name}</Link></span>) : 'aucun'}
      </p>
      {open && (
        <>
          {op.description && <p>{op.description}</p>}
          <p className="aide">
            <span className="mono">GET {op.path}</span> · Paramètres :{' '}
            {op.input.map((f) => `${f.name}${f.required ? '*' : ''} (${f.type}) ${f.label}`).join(' ; ') || 'aucun'}
          </p>
          <p className="aide">
            Réponse transmise à l’outil :{' '}
            {op.pick ? <>restreinte à <span className="mono">{op.pick.join(', ')}</span></> : 'complète (aucune restriction)'}
          </p>
          {op.fields.length > 0 && <p className="aide">Champs décrits pour l’IA : {op.fields.join(' ; ')}</p>}
          <label className="champ">
            Paramètres d’essai (JSON)
            <textarea className="code" style={{ minHeight: 90 }} value={input} onChange={(e) => setInput(e.target.value)} spellCheck={false} />
          </label>
          <div className="actions">
            <button className="btn petit" disabled={busy || disabled} onClick={test}>{busy ? 'Appel en cours…' : 'Tester l’appel'}</button>
            {disabled && <span className="aide">Connecteur indisponible : test impossible.</span>}
          </div>
          <ErrorMsg error={error} />
          {result && (
            <>
              <div className="message ok">
                Réponse HTTP {result.status} en {result.durationMs} ms ({Math.round(result.bytes / 1024)} Ko reçus) ; voici exactement ce que l’outil reçoit :
              </div>
              <pre className="code" style={{ maxHeight: 320, overflow: 'auto' }}>{JSON.stringify(result.value, null, 2)}</pre>
            </>
          )}
        </>
      )}
    </div>
  );
}
