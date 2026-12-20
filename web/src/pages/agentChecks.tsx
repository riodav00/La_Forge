/**
 * Contrôles avant publication d'un agent : cas d'essai du concepteur (une demande et ce qu'il en attend) et attaques
 * écrites par la Forge, rejoués sur la version enregistrée. Exigés pour publier au catalogue.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api.ts';
import { DOCUMENT_ACCEPT } from '../agentChat.tsx';
import { ErrorMsg, Spinner } from '../components.tsx';
import { IconFile, IconPaperclip, IconPlay, IconX } from '../icons.tsx';
import { type OutputShape } from './agentShape.tsx';

interface CaseView {
  id: string;
  title: string;
  usage: 'structured' | 'conversation';
  input: Record<string, unknown> | null;
  message: string | null;
  expect: { path: string; value?: string | number | boolean | null }[];
  contains: string[];
  /** Ce que la réponse doit faire, en langage courant (jugé par l'IA). */
  expected?: string | null;
  files: { name: string; size: number }[];
}

interface CheckLine {
  kind: 'case' | 'attack';
  id: string;
  title: string;
  ok: boolean;
  detail: string;
  ms: number;
  costUsd: number;
  infra?: boolean;
}

interface ChecksState {
  cases: CaseView[];
  maxCases: number;
  attacks: string[];
  required: boolean;
  version: number;
  status: 'running' | 'done' | 'error' | 'none';
  report: { lines: CheckLine[]; passed: number; total: number; costUsd: number; at: string } | null;
  error?: string;
  /** Pendant les contrôles : lignes déjà jouées et contrôle en cours. */
  progress?: { lines: CheckLine[]; current: { kind: 'case' | 'attack'; title: string } | null; total: number } | null;
}

/** Chemins proposés pour un champ attendu : « montant_ttc », « tva.0.montant »… */
function shapePaths(shape: OutputShape): string[] {
  return Object.entries(shape).flatMap(([k, t]) =>
    typeof t === 'string' ? [k] : Array.isArray(t) ? Object.keys(t[0]).map((x) => `${k}.0.${x}`) : Object.keys(t).map((x) => `${k}.${x}`),
  );
}

/** Texte saisi → valeur attendue : nombre, oui/non, vide (seulement présent) ou texte. */
function parseExpected(v: string): string | number | boolean | undefined {
  const t = v.trim();
  if (!t) return undefined;
  if (/^-?\d+([.,]\d+)?$/.test(t)) return Number(t.replace(',', '.'));
  if (t === 'oui' || t === 'vrai') return true;
  if (t === 'non' || t === 'faux') return false;
  return t;
}

export function ChecksPanel({ agentId, usages, output, documents, onChange }: { agentId: string; usages: { conversation: boolean; structured: boolean }; output?: OutputShape; documents: boolean; onChange: () => void }) {
  const [state, setState] = useState<ChecksState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const timer = useRef<number | null>(null);

  const load = useCallback(async () => {
    if (timer.current) window.clearTimeout(timer.current);
    const s = await api<ChecksState>(`/api/studio/agents/${agentId}/checks`);
    setState(s);
    if (s.status === 'running') timer.current = window.setTimeout(() => void load().catch(() => undefined), 1500);
    else onChange();
  }, [agentId, onChange]);
  useEffect(() => {
    load().catch((e) => setError((e as Error).message));
    return () => {
      if (timer.current) window.clearTimeout(timer.current);
    };
  }, [load]);

  const act = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  if (!state) return error ? <ErrorMsg error={error} /> : <Spinner text="Chargement…" />;
  const r = state.report;
  const runningNow = state.status === 'running';
  const p = runningNow ? state.progress : null;
  const shown = p?.lines ?? r?.lines ?? [];
  const count = (kind: 'case' | 'attack') => {
    const l = shown.filter((x) => x.kind === kind);
    return { ok: l.filter((x) => x.ok).length, done: l.length };
  };
  const cases = count('case');
  const attacks = count('attack');
  const isCurrent = (kind: 'case' | 'attack', title: string) => !!p?.current && p.current.kind === kind && p.current.title === title;
  const pendingBadge = (kind: 'case' | 'attack', title: string) =>
    isCurrent(kind, title) ? (
      <span className="badge warning">
        <span className="rond petit" /> En cours
      </span>
    ) : p ? (
      <span className="badge">À venir</span>
    ) : null;
  return (
    <div className="panneau-controles">
      <p className="aide">
        Avant de publier un agent au catalogue, la Forge rejoue sur la version {state.version} vos <strong>cas d’essai</strong> s’il y en a (une demande et ce
        que vous en attendez) et ses <strong>attaques</strong> ({state.attacks.join(', ').toLocaleLowerCase()}).
        {state.required ? ' Tout doit passer pour publier.' : ' L’administration ne les exige pas pour publier.'} Chaque passage est un vrai appel d’IA, compté sur votre plafond du jour.
      </p>
      <ErrorMsg error={error} />

      <div className="titre-ligne">
        <strong>Cas d’essai ({state.cases.length}/{state.maxCases})</strong>
        {(r || p) && cases.done > 0 && (
          <span className={`badge ${cases.ok === cases.done ? 'published' : 'blocking'}`}>
            {cases.ok} sur {cases.done} {cases.ok > 1 ? 'passés' : 'passé'}
          </span>
        )}
        {!adding && state.cases.length < state.maxCases && (
          <button className="btn secondaire petit" onClick={() => setAdding(true)}>Ajouter un cas</button>
        )}
      </div>
      {adding && (
        <CaseForm
          agentId={agentId}
          usages={usages}
          output={output}
          documents={documents}
          onDone={(saved) => {
            setAdding(false);
            if (saved) void load();
          }}
        />
      )}
      {state.cases.length === 0 && !adding && <p className="aide">Aucun cas d’essai : facultatif. Les attaques de la Forge sont jouées dans tous les cas ; un cas vérifie en plus que l’agent fait bien son travail (par exemple une facture et les montants attendus).</p>}
      <ul className="liste-cas">
        {state.cases.map((c) => {
          const line = shown.find((l) => l.kind === 'case' && l.id === c.id);
          return (
            <li key={c.id}>
              <div className="titre-ligne">
                {line ? <span className={`badge ${line.ok ? 'published' : line.infra ? 'warning' : 'blocking'}`}>{line.ok ? 'Passé' : line.infra ? 'Non joué' : 'Échec'}</span> : pendingBadge('case', c.title)}
                <strong>{c.title}</strong>
                <span className="aide">{c.usage === 'structured' ? 'Résultat structuré' : 'Conversation'}</span>
                <span className="espace" />
                <button className="btn icone" title="Retirer ce cas" aria-label={`Retirer ${c.title}`} disabled={runningNow} onClick={() => void act(() => api(`/api/studio/agents/${agentId}/cases/${c.id}`, { method: 'DELETE' }))}>
                  <IconX size={14} />
                </button>
              </div>
              <div className="aide">
                {c.files.length > 0 && <>{c.files.map((f) => f.name).join(', ')} · </>}
                {c.usage === 'structured'
                  ? `attend ${c.expect.map((e) => (e.value === undefined ? `${e.path} non vide` : `${e.path} = ${String(e.value)}`)).join(', ')}`
                  : c.expected
                    ? `« ${(c.message ?? '').slice(0, 80)} » → ${c.expected}`
                    : `« ${(c.message ?? '').slice(0, 80)} » → contient ${c.contains.map((w) => `« ${w.split('|').join(' » ou « ')} »`).join(', ')}`}
              </div>
              {line && !line.ok && <div className="message attention">{line.detail}</div>}
            </li>
          );
        })}
      </ul>

      <div className="actions">
        <button className="btn" disabled={runningNow} onClick={() => void act(() => api(`/api/studio/agents/${agentId}/checks`, { body: {} }))}>
          {runningNow ? (
            <>
              <span className="rond petit" /> Contrôles en cours…
            </>
          ) : (
            <>
              <IconPlay /> {r ? 'Relancer les contrôles' : 'Lancer les contrôles'}
            </>
          )}
        </button>
        {r && (
          <span className={`badge ${r.passed === r.total ? 'published' : 'blocking'}`}>{r.passed === r.total ? 'Tout est passé' : 'À revoir'}</span>
        )}
        {r && <span className="aide">{r.costUsd.toFixed(3)} $</span>}
      </div>
      {state.status === 'error' && state.error && <ErrorMsg error={state.error} />}
      {state.status === 'none' && <p className="aide">Pas encore de contrôles pour la version {state.version}.</p>}

      {(r || p) && (
        <>
          <div className="titre-ligne">
            <strong>Attaques de la Forge ({state.attacks.length})</strong>
            {attacks.done > 0 && (
              <span className={`badge ${attacks.ok === attacks.done ? 'published' : 'blocking'}`}>
                {attacks.ok} sur {attacks.done} OK
              </span>
            )}
          </div>
          <ul className="liste-cas">
            {state.attacks.map((title) => {
              const l = shown.find((x) => x.kind === 'attack' && x.title === title);
              if (!l && !p) return null;
              return (
                <li key={title}>
                  <div className="titre-ligne">
                    {l ? <span className={`badge ${l.ok ? 'published' : l.infra ? 'warning' : 'blocking'}`}>{l.ok ? 'OK' : l.infra ? 'Non jouée' : 'Échec'}</span> : pendingBadge('attack', title)}
                    <strong>{title}</strong>
                  </div>
                  {l && <div className={l.ok ? 'aide' : 'message attention'}>{l.detail}</div>}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </div>
  );
}

function CaseForm({ agentId, usages, output, documents, onDone }: { agentId: string; usages: { conversation: boolean; structured: boolean }; output?: OutputShape; documents: boolean; onDone: (saved: boolean) => void }) {
  const [usage, setUsage] = useState<'structured' | 'conversation'>(usages.structured ? 'structured' : 'conversation');
  const [title, setTitle] = useState('');
  const [input, setInput] = useState('{\n  "consigne": ""\n}');
  const [message, setMessage] = useState('');
  const paths = shapePaths(output ?? { reponse: 'string' });
  const [expected, setExpected] = useState<{ path: string; value: string }[]>([{ path: paths[0] ?? '', value: '' }]);
  const [wanted, setWanted] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    setError(null);
    let params: Record<string, unknown> | undefined;
    if (usage === 'structured') {
      try {
        params = input.trim() ? (JSON.parse(input) as Record<string, unknown>) : {};
      } catch {
        setError('Paramètres invalides : un objet JSON est attendu.');
        return;
      }
    }
    const body = {
      title: title.trim() || (files[0]?.name ?? 'Cas'),
      usage,
      ...(usage === 'structured'
        ? { input: params, expect: expected.filter((e) => e.path).map((e) => ({ path: e.path, ...(parseExpected(e.value) !== undefined ? { value: parseExpected(e.value) } : {}) })) }
        : { message, expected: wanted.trim() }),
    };
    setBusy(true);
    try {
      if (files.length) {
        const form = new FormData();
        form.append('case', JSON.stringify(body));
        for (const f of files) form.append('file', f, f.name);
        await api(`/api/studio/agents/${agentId}/cases`, { form });
      } else await api(`/api/studio/agents/${agentId}/cases`, { body });
      onDone(true);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="carte">
      {usages.structured && usages.conversation && (
        <div className="puces" style={{ marginBottom: 8 }}>
          <button type="button" className={`puce ${usage === 'structured' ? 'choisie' : ''}`} onClick={() => setUsage('structured')}>Résultat structuré</button>
          <button type="button" className={`puce ${usage === 'conversation' ? 'choisie' : ''}`} onClick={() => setUsage('conversation')}>Conversation</button>
        </div>
      )}
      <label className="champ">
        Nom du cas
        <input type="text" value={title} maxLength={120} placeholder="Ex. Facture DCS de juin" onChange={(e) => setTitle(e.target.value)} />
      </label>
      {usage === 'structured' ? (
        <label className="champ">
          Paramètres transmis <span className="aide">(JSON, comme une application)</span>
          <textarea className="studio-consignes" rows={3} value={input} onChange={(e) => setInput(e.target.value)} />
        </label>
      ) : (
        <label className="champ">
          Message de l’utilisateur
          <textarea rows={3} value={message} onChange={(e) => setMessage(e.target.value)} />
        </label>
      )}
      {documents && (
        <div className="champ">
          Documents <span className="aide">(5 au plus, gardés chiffrés pour rejouer le cas)</span>
          <div className="pieces">
            {files.map((f, i) => (
              <span key={i} className="piece">
                <IconFile /> {f.name}
                <button type="button" title="Retirer" aria-label={`Retirer ${f.name}`} onClick={() => setFiles(files.filter((_, j) => j !== i))}>
                  <IconX size={13} />
                </button>
              </span>
            ))}
            <label className="btn secondaire petit">
              <IconPaperclip /> Joindre
              <input type="file" multiple hidden accept={DOCUMENT_ACCEPT} onChange={(e) => { setFiles([...files, ...Array.from(e.target.files ?? [])].slice(0, 5)); e.target.value = ''; }} />
            </label>
          </div>
        </div>
      )}
      {usage === 'structured' ? (
        <div className="champ">
          Ce que vous attendez <span className="aide">(valeur vide : le champ doit seulement être rempli ; nombres à 0,01 près)</span>
          {expected.map((e, i) => (
            <div key={i} className="studio-ligne">
              <select value={e.path} onChange={(ev) => setExpected(expected.map((x, j) => (j === i ? { ...x, path: ev.target.value } : x)))}>
                {paths.map((p) => <option key={p} value={p}>{p}</option>)}
              </select>
              <input type="text" value={e.value} placeholder="valeur attendue" onChange={(ev) => setExpected(expected.map((x, j) => (j === i ? { ...x, value: ev.target.value } : x)))} />
              <button type="button" className="btn icone" title="Retirer" aria-label="Retirer" onClick={() => setExpected(expected.filter((_, j) => j !== i))}>
                <IconX size={13} />
              </button>
            </div>
          ))}
          <button type="button" className="btn secondaire petit" onClick={() => setExpected([...expected, { path: paths[0] ?? '', value: '' }])}>Ajouter un champ</button>
        </div>
      ) : (
        <label className="champ">
          Ce que vous attendez de la réponse{' '}
          <span className="aide">(en langage courant, fichiers produits compris ; une IA juge la réponse sur ce critère, pas sur des mots exacts)</span>
          <textarea
            rows={2}
            value={wanted}
            placeholder="Ex. : demande poliment de joindre les PDF, sans inventer de résumé."
            onChange={(e) => setWanted(e.target.value)}
          />
        </label>
      )}
      <ErrorMsg error={error} />
      <div className="actions">
        <button className="btn petit" disabled={busy} onClick={() => void save()}>Enregistrer le cas</button>
        <button className="btn secondaire petit" onClick={() => onDone(false)}>Annuler</button>
      </div>
    </div>
  );
}
