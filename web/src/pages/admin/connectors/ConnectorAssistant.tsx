import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { api } from '../../../api.ts';
import { ErrorMsg, formatDate, Spinner } from '../../../components.tsx';
import { ConnectorEditor } from './ConnectorEditor.tsx';
import { AUTH_LABEL, type ConnectorDef } from './types.ts';

interface InventoryOperation {
  key: string;
  method: string;
  path: string;
  id: string;
  label: string;
  description: string;
  eligible: boolean;
  reason?: string;
  recommended: boolean;
  why?: string;
  tags?: string[];
  deprecated?: boolean;
  params: string[];
  existingId?: string;
}

interface Draft {
  id: string;
  connectorId: string | null;
  sourceLabel: string;
  sourceKind: 'openapi' | 'document';
  createdAt: string;
  inventory: {
    connector: { id: string; name: string; description: string; provider: string; baseUrl: string; apiVersion?: string; docsUrl?: string; auth: { type: string; note?: string }; rateLimit?: string };
    operations: InventoryOperation[];
    missing: { id: string; label: string; path: string }[];
    questions: { id: string; question: string; choices?: string[] }[];
    notes: string[];
  };
  proposal: { connector: ConnectorDef; problems: string[]; notes: string[] } | null;
}

interface DraftSummary {
  id: string;
  connectorId: string | null;
  sourceLabel: string;
  name: string;
  createdAt: string;
  built: boolean;
}

const ACCEPT = '.json,.yaml,.yml,.pdf,.docx,.pptx,.txt,.md,.xml,.html,.htm';

/**
 * Assistant de création (ou de mise à jour) d'un connecteur : documentation → fonctions à ouvrir → relecture et essai.
 * Rien n'est enregistré avant la dernière étape ; un connecteur créé reste coupé jusqu'à son activation.
 */
export function ConnectorAssistant() {
  const { id: connectorId } = useParams();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const draftId = params.get('analyse');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [step3, setStep3] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [baseVersion, setBaseVersion] = useState<number | undefined>();

  useEffect(() => {
    if (!draftId) {
      setDraft(null);
      return;
    }
    api<Draft>(`/api/admin/connector-assistant/${draftId}`).then(
      (d) => {
        setDraft(d);
        setStep3(Boolean(d.proposal));
      },
      (e) => {
        setError((e as Error).message);
        setParams({});
      },
    );
  }, [draftId]);

  useEffect(() => {
    if (connectorId) api<{ version: number }>(`/api/admin/connectors/${connectorId}`).then((d) => setBaseVersion(d.version), (e) => setError(e.message));
  }, [connectorId]);

  const step = !draft ? 1 : step3 && draft.proposal ? 3 : 2;
  const update = Boolean(connectorId);

  return (
    <div>
      <p className="aide">
        <Link to={update ? `/admin/connecteurs/${connectorId}` : '/admin/connecteurs'}>← {update ? 'Retour au connecteur' : 'Catalogue des connecteurs'}</Link>
      </p>
      <h2 style={{ marginTop: 0 }}>{update ? `Mettre à jour « ${connectorId} » depuis la documentation` : 'Ajouter un connecteur avec l’assistant IA'}</h2>
      <ol className="etapes-assistant">
        {['Documentation', 'Fonctions à ouvrir', 'Relecture et essai'].map((label, i) => (
          <li key={label} className={step === i + 1 ? 'actif' : step > i + 1 ? 'fait' : ''}>
            <span className="numero">{i + 1}</span> {label}
          </li>
        ))}
      </ol>
      <ErrorMsg error={error} />

      {step === 1 && (
        <SourceStep
          connectorId={connectorId}
          onError={setError}
          onDraft={(d) => {
            setError(null);
            setDraft(d);
            setParams({ analyse: d.id });
          }}
        />
      )}
      {step === 2 && draft && (
        <ChoiceStep
          draft={draft}
          update={update}
          onBack={() => setParams({})}
          onError={setError}
          onBuilt={(d) => {
            setError(null);
            setDraft(d);
            setStep3(true);
          }}
        />
      )}
      {step === 3 && draft?.proposal && (
        <>
          <div className="actions" style={{ marginTop: 0 }}>
            <button className="btn lien" onClick={() => setStep3(false)}>← Revenir au choix des fonctions</button>
          </div>
          {draft.proposal.problems.length > 0 && (
            <div className="message attention">L’IA n’a pas tout résolu : les points signalés en bas de page sont à corriger dans le formulaire avant d’enregistrer.</div>
          )}
          {draft.proposal.notes.length > 0 && (
            <div className="message info">
              <ul>{draft.proposal.notes.map((n) => <li key={n}>{n}</li>)}</ul>
            </div>
          )}
          <div className="message info">
            Relisez la proposition et essayez chaque opération (bouton « Tester l’appel » dans le détail de chaque opération) : l’essai interroge réellement le
            service, avec la définition affichée, avant tout enregistrement.
          </div>
          <ConnectorEditor
            key={draft.id + draft.createdAt + JSON.stringify(draft.proposal.connector).length}
            initial={draft.proposal.connector}
            mode={update ? 'update' : 'create'}
            baseVersion={baseVersion}
            source="assistant"
            draftId={draft.id}
            onSaved={(r) => navigate(`/admin/connecteurs/${r.id}`)}
          />
        </>
      )}
    </div>
  );
}

function SourceStep({ connectorId, onDraft, onError }: { connectorId?: string; onDraft: (d: Draft) => void; onError: (e: string | null) => void }) {
  const [kind, setKind] = useState<'url' | 'file' | 'text'>('url');
  const [url, setUrl] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [recent, setRecent] = useState<DraftSummary[]>([]);
  const navigate = useNavigate();

  const loadRecent = () => api<DraftSummary[]>('/api/admin/connector-assistant').then((r) => setRecent(r.filter((d) => (d.connectorId ?? undefined) === connectorId)), () => undefined);
  useEffect(() => {
    void loadRecent();
  }, [connectorId]);

  const analyze = async () => {
    onError(null);
    setBusy(true);
    try {
      const form = new FormData();
      if (connectorId) form.append('connectorId', connectorId);
      if (kind === 'url') form.append('url', url);
      else if (kind === 'text') form.append('text', text);
      else if (file) form.append('file', file, file.name);
      onDraft(await api<Draft>('/api/admin/connector-assistant', { form }));
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const ready = kind === 'url' ? /^https?:\/\/\S+$/.test(url.trim()) : kind === 'file' ? Boolean(file) : text.trim().length > 20;
  return (
    <>
      <div className="carte">
        <p style={{ marginTop: 0 }}>
          Donnez la documentation de l’API. La Forge la lit et suit le lien d’une page Swagger vers sa spécification. L’IA dresse ensuite la liste des fonctions, et vous
          choisissez celles à ouvrir aux outils. Rien n’est enregistré à cette étape.
        </p>
        <div className="choix-source">
          {([['url', 'Lien'], ['file', 'Fichier'], ['text', 'Texte collé']] as const).map(([k, label]) => (
            <label key={k} className={`case ${kind === k ? 'choisi' : ''}`}>
              <input type="radio" name="source" checked={kind === k} onChange={() => setKind(k)} /> {label}
            </label>
          ))}
        </div>
        {kind === 'url' && (
          <label className="champ">
            Adresse de la documentation
            <input type="text" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://… (page Swagger, spécification OpenAPI JSON/YAML, page de documentation)" />
          </label>
        )}
        {kind === 'file' && (
          <label className="champ">
            Fichier : spécification OpenAPI/Swagger (JSON, YAML), PDF, Word, PowerPoint, texte, XML, HTML
            <input type="file" accept={ACCEPT} onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          </label>
        )}
        {kind === 'text' && (
          <label className="champ">
            Documentation (texte, JSON ou YAML)
            <textarea className="code" style={{ minHeight: 220 }} value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} />
          </label>
        )}
        <div className="actions">
          <button className="btn" disabled={!ready || busy} onClick={analyze}>{busy ? 'Analyse en cours…' : 'Analyser la documentation'}</button>
          {!connectorId && <button className="btn lien" onClick={() => navigate('/admin/connecteurs/nouveau/manuel')}>Créer sans assistant</button>}
        </div>
        {busy && <Spinner text="Lecture de la documentation et analyse par l’IA (jusqu’à une ou deux minutes pour une grande API)…" />}
      </div>
      {recent.length > 0 && (
        <div className="carte">
          <h3>Analyses à reprendre</h3>
          <p className="aide">Conservées 7 jours, visibles de vous seul.</p>
          <table>
            <tbody>
              {recent.map((d) => (
                <tr key={d.id}>
                  <td><strong>{d.name}</strong> <span className="aide">{d.sourceLabel}</span></td>
                  <td className="court">{formatDate(d.createdAt)}</td>
                  <td className="court">{d.built ? 'proposition prête' : 'fonctions à choisir'}</td>
                  <td className="court">
                    <Link to={`?analyse=${d.id}`}>reprendre</Link> ·{' '}
                    <button className="btn lien" onClick={async () => { await api(`/api/admin/connector-assistant/${d.id}`, { method: 'DELETE' }); void loadRecent(); }}>supprimer</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

function ChoiceStep({ draft, update, onBack, onBuilt, onError }: { draft: Draft; update: boolean; onBack: () => void; onBuilt: (d: Draft) => void; onError: (e: string | null) => void }) {
  const inv = draft.inventory;
  const eligible = inv.operations.filter((o) => o.eligible);
  const other = inv.operations.filter((o) => !o.eligible);
  const [chosen, setChosen] = useState<Set<string>>(() => new Set(eligible.filter((o) => o.recommended).map((o) => o.key)));
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [instructions, setInstructions] = useState('');
  const [filter, setFilter] = useState('');
  const [busy, setBusy] = useState(false);

  const shown = useMemo(() => {
    const f = filter.trim().toLowerCase();
    return f ? eligible.filter((o) => `${o.key} ${o.label} ${o.description} ${(o.tags ?? []).join(' ')}`.toLowerCase().includes(f)) : eligible;
  }, [filter, eligible]);
  // Regroupement par thème (tags de la spécification) quand il y en a.
  const groups = useMemo(() => {
    const m = new Map<string, InventoryOperation[]>();
    for (const o of shown) {
      const g = o.tags?.[0] ?? '';
      m.set(g, [...(m.get(g) ?? []), o]);
    }
    return [...m.entries()];
  }, [shown]);

  const toggle = (key: string, on: boolean) => setChosen((s) => {
    const n = new Set(s);
    if (on) n.add(key);
    else n.delete(key);
    return n;
  });

  const build = async () => {
    onError(null);
    setBusy(true);
    try {
      onBuilt(await api<Draft>(`/api/admin/connector-assistant/${draft.id}/build`, { body: { operations: [...chosen], answers, instructions } }));
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const c = inv.connector;
  return (
    <>
      <div className="carte">
        <div className="titre-section">
          <h3 style={{ margin: 0 }}>{c.name}</h3>
          <button className="btn lien" onClick={onBack}>Changer de documentation</button>
        </div>
        <p className="aide" style={{ marginBottom: 0 }}>
          Source : {draft.sourceLabel} ({draft.sourceKind === 'openapi' ? 'spécification OpenAPI : méthodes, chemins et paramètres en sont repris tels quels' : 'documentation libre, interprétée par l’IA'})
        </p>
        {c.description && <p>{c.description}</p>}
        <p className="aide">
          Adresse : <span className="mono">{c.baseUrl || '— (à préciser)'}</span>
          {c.apiVersion && <> · version de l’API : {c.apiVersion}</>} · authentification : {AUTH_LABEL[c.auth.type] ?? c.auth.type}
          {c.rateLimit && <> · limite annoncée : {c.rateLimit}</>}
        </p>
        {c.auth.note && <div className="message info">{c.auth.note}</div>}
        {inv.notes.length > 0 && (
          <div className="message attention">
            <ul>{inv.notes.map((n) => <li key={n}>{n}</li>)}</ul>
          </div>
        )}
        {inv.missing.length > 0 && (
          <div className="message attention">
            Fonctions ouvertes aujourd’hui mais absentes de cette documentation (elles seront retirées si vous enregistrez) :{' '}
            {inv.missing.map((m) => `${m.label} (${m.id}, ${m.path})`).join(' ; ')}.
          </div>
        )}
      </div>

      <div className="carte">
        <div className="titre-section">
          <h3 style={{ margin: 0 }}>Fonctions à ouvrir aux outils ({chosen.size} sur {eligible.length})</h3>
          <div className="actions" style={{ marginTop: 0 }}>
            <button className="btn lien" onClick={() => setChosen(new Set(eligible.filter((o) => o.recommended).map((o) => o.key)))}>recommandées</button>
            <button className="btn lien" onClick={() => setChosen(new Set(eligible.map((o) => o.key)))}>toutes</button>
            <button className="btn lien" onClick={() => setChosen(new Set())}>aucune</button>
          </div>
        </div>
        {eligible.length > 8 && <input type="search" placeholder="Filtrer les fonctions…" value={filter} onChange={(e) => setFilter(e.target.value)} style={{ marginTop: 10 }} />}
        {eligible.length === 0 && <p className="aide">Aucune fonction utilisable par la Forge dans cette documentation.</p>}
        {groups.map(([group, ops]) => (
          <div key={group}>
            {group && <h4 className="groupe-fonctions">{group}</h4>}
            {ops.map((o) => (
              <label key={o.key} className={`fonction ${chosen.has(o.key) ? 'choisie' : ''}`}>
                <input type="checkbox" checked={chosen.has(o.key)} onChange={(e) => toggle(o.key, e.target.checked)} />
                <span>
                  <strong>{o.label}</strong> <span className="mono aide">{o.key}</span>{' '}
                  {o.recommended && <span className="badge published" title={o.why}>recommandée</span>}{' '}
                  {o.existingId && <span className="badge info">déjà ouverte ({o.existingId})</span>}{' '}
                  {o.deprecated && <span className="badge warning">obsolète</span>}
                  {o.description && <span className="desc">{o.description}</span>}
                  {(o.why || o.params.length > 0) && (
                    <span className="aide desc">
                      {o.why}
                      {o.why && o.params.length > 0 && ' · '}
                      {o.params.length > 0 && <>paramètres : {o.params.join(', ')}</>}
                    </span>
                  )}
                </span>
              </label>
            ))}
          </div>
        ))}
        {other.length > 0 && (
          <details style={{ marginTop: 12 }}>
            <summary>Fonctions que la Forge ne sait pas utiliser ({other.length})</summary>
            <ul className="aide">
              {other.map((o) => <li key={o.key}><span className="mono">{o.key}</span> {o.label !== o.key && `— ${o.label}`} : {o.reason}</li>)}
            </ul>
          </details>
        )}
      </div>

      {inv.questions.length > 0 && (
        <div className="carte">
          <h3>Questions de l’assistant</h3>
          {inv.questions.map((q) => (
            <div className="question" key={q.id}>
              <div className="intitule">{q.question}</div>
              {q.choices?.length ? (
                <div className="cases">
                  {q.choices.map((ch) => (
                    <label className="case" key={ch}>
                      <input type="radio" name={q.id} checked={answers[q.id] === ch} onChange={() => setAnswers({ ...answers, [q.id]: ch })} /> {ch}
                    </label>
                  ))}
                </div>
              ) : null}
              <input
                type="text"
                placeholder={q.choices?.length ? 'ou votre réponse' : 'votre réponse (facultatif)'}
                value={q.choices?.includes(answers[q.id]) ? '' : (answers[q.id] ?? '')}
                onChange={(e) => setAnswers({ ...answers, [q.id]: e.target.value })}
              />
            </div>
          ))}
        </div>
      )}

      <div className="carte">
        <label className="champ" style={{ marginTop: 0 }}>
          Consignes pour l’IA (facultatif)
          <textarea style={{ minHeight: 70 }} value={instructions} onChange={(e) => setInstructions(e.target.value)} placeholder="ex. limiter à 10 résultats, ne garder que la recherche d’adresses, nommer le connecteur « geocodage »" />
        </label>
        <div className="actions">
          <button className="btn" disabled={!chosen.size || busy} onClick={build}>
            {busy ? 'Rédaction en cours…' : `${update ? 'Préparer la nouvelle version' : 'Rédiger le connecteur'} (${chosen.size} fonction${chosen.size > 1 ? 's' : ''})`}
          </button>
        </div>
        {busy && <Spinner text="L’IA rédige la définition ; la Forge la vérifie et reprend la technique de la spécification…" />}
      </div>
    </>
  );
}
