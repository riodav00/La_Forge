/**
 * Documentation fonctionnelle des outils : lecteur Markdown (sans HTML ni script : le texte vient de l'IA et se traite
 * comme une donnée), relecture avant publication, et volet « Documentation » de la page d'un outil.
 */
import { Fragment, useCallback, useEffect, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { api, type SessionView } from './api.ts';
import { ErrorMsg, formatDate, Spinner } from './components.tsx';
import { IconCheck, IconDownload, IconPencil, IconRotate, IconSparkles } from './icons.tsx';

// ------------------------------------------------------------------ Lecteur Markdown

/** Mise en forme dans une ligne : code, gras, italique, liens (affichés en texte, jamais cliquables). */
function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /`([^`]+)`|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*\s][^*]*)\*|_([^_\s][^_]*)_|\[([^\]]+)\]\(([^)\s]+)\)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const k = out.length;
    if (m[1] !== undefined) out.push(<code key={k}>{m[1]}</code>);
    else if (m[2] !== undefined || m[3] !== undefined) out.push(<strong key={k}>{inline(m[2] ?? m[3])}</strong>);
    else if (m[4] !== undefined || m[5] !== undefined) out.push(<em key={k}>{inline(m[4] ?? m[5])}</em>);
    else out.push(<Fragment key={k}>{inline(m[6])} <span className="aide">({m[7]})</span></Fragment>);
    last = re.lastIndex;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const cells = (line: string) => line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
const LIST = /^\s*(?:[-*+]|(\d+)[.)])\s+(.*)$/;

export function Markdown({ text }: { text: string }) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const k = blocks.length;
    if (!line.trim()) {
      i++;
      continue;
    }
    if (/^```/.test(line)) {
      const body: string[] = [];
      for (i++; i < lines.length && !/^```/.test(lines[i]); i++) body.push(lines[i]);
      i++;
      blocks.push(<pre key={k} className="code">{body.join('\n')}</pre>);
      continue;
    }
    const h = line.match(/^(#{1,4})\s+(.*?)\s*#*\s*$/);
    if (h) {
      const level = Math.min(4, h[1].length + 1);
      const Tag = `h${level}` as 'h2' | 'h3' | 'h4';
      blocks.push(<Tag key={k}>{inline(h[2])}</Tag>);
      i++;
      continue;
    }
    if (/^\s*([-*_])\s*(\1\s*){2,}$/.test(line)) {
      blocks.push(<hr key={k} />);
      i++;
      continue;
    }
    if (line.trim().startsWith('|') && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1] ?? '')) {
      const head = cells(line);
      const rows: string[][] = [];
      for (i += 2; i < lines.length && lines[i].trim().startsWith('|'); i++) rows.push(cells(lines[i]));
      blocks.push(
        <div key={k} className="tableau doc-tableau">
          <table>
            <thead><tr>{head.map((c, j) => <th key={j}>{inline(c)}</th>)}</tr></thead>
            <tbody>{rows.map((r, n) => <tr key={n}>{head.map((_, j) => <td key={j}>{inline(r[j] ?? '')}</td>)}</tr>)}</tbody>
          </table>
        </div>,
      );
      continue;
    }
    if (/^\s*>/.test(line)) {
      const body: string[] = [];
      for (; i < lines.length && /^\s*>/.test(lines[i]); i++) body.push(lines[i].replace(/^\s*>\s?/, ''));
      blocks.push(<blockquote key={k}>{inline(body.join(' '))}</blockquote>);
      continue;
    }
    const first = line.match(LIST);
    if (first) {
      const ordered = first[1] !== undefined;
      const items: ReactNode[] = [];
      for (; i < lines.length; i++) {
        const it = lines[i].match(LIST);
        if (it) items.push(<li key={items.length}>{inline(it[2])}</li>);
        else if (lines[i].trim() && /^\s{2,}/.test(lines[i]) && items.length) items[items.length - 1] = <li key={items.length - 1}>{(items[items.length - 1] as { props: { children: ReactNode } }).props.children} {inline(lines[i].trim())}</li>;
        else break;
      }
      blocks.push(ordered ? <ol key={k} start={Number(first[1]) || 1}>{items}</ol> : <ul key={k}>{items}</ul>);
      continue;
    }
    const para: string[] = [];
    for (; i < lines.length && lines[i].trim() && !/^(#{1,4}\s|```|\s*>|\s*\|)/.test(lines[i]) && !LIST.test(lines[i]); i++) para.push(lines[i].trim());
    if (!para.length) {
      para.push(line.trim());
      i++;
    }
    blocks.push(<p key={k}>{inline(para.join(' '))}</p>);
  }
  return <div className="markdown">{blocks}</div>;
}

/** Téléchargement du texte Markdown (fichier .md). */
export function downloadMarkdown(name: string, markdown: string) {
  const file = `${name.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\w-]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'outil'}-documentation.md`;
  const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = file;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const MAX_CHARS = 40_000;

/** Éditeur du texte (retouche manuelle, sans IA), avec aperçu. */
function DocEditor({ initial, saveLabel, onSave, onCancel }: { initial: string; saveLabel: string; onSave: (text: string) => Promise<void>; onCancel: () => void }) {
  const [text, setText] = useState(initial);
  const [preview, setPreview] = useState(false);
  const [busy, setBusy] = useState(false);
  return (
    <div className="doc-editeur">
      <div className="onglets petits">
        <button type="button" className={!preview ? 'actif' : ''} onClick={() => setPreview(false)}>Texte</button>
        <button type="button" className={preview ? 'actif' : ''} onClick={() => setPreview(true)}>Aperçu</button>
      </div>
      {preview ? <div className="doc-texte"><Markdown text={text} /></div> : <textarea value={text} onChange={(e) => setText(e.target.value)} rows={18} maxLength={MAX_CHARS} spellCheck />}
      <p className="aide">Mise en forme : « # » titre, « ## » partie, « - » liste, « 1. » étape, **gras**.</p>
      <div className="actions">
        <button
          className="btn"
          disabled={busy || !text.trim()}
          onClick={async () => {
            setBusy(true);
            try {
              await onSave(text);
            } finally {
              setBusy(false);
            }
          }}
        >
          <IconCheck /> {saveLabel}
        </button>
        <button className="btn secondaire" onClick={onCancel}>Annuler</button>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ Relecture avant publication (conversation)

/**
 * Documentation rédigée, à relire : publier (ou enregistrer, pour une version déjà publiée), la retoucher soi-même
 * ou demander une modification à l'IA (le texte seulement : la conversation, elle, modifie l'outil).
 */
export function DocReview({ s, act }: { s: SessionView; act: (path: string, body?: unknown) => Promise<boolean> }) {
  const navigate = useNavigate();
  const [editing, setEditing] = useState(false);
  const [instruction, setInstruction] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const doc = s.doc;
  if (!doc) return null;
  const toolMode = s.mode === 'doc';
  const name = s.publishRequest?.name ?? s.plan?.toolName ?? 'outil';

  const validate = async (markdown?: string) => {
    setError(null);
    setBusy(true);
    try {
      const r = await api<{ toolId: string }>(`/api/sessions/${s.id}/doc/validate`, { body: markdown === undefined ? {} : { markdown } });
      navigate(`/outils/${r.toolId}`);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <div className="carte bloc-bulle doc-relecture">
      {editing ? (
        <DocEditor initial={doc.markdown} saveLabel={toolMode ? 'Enregistrer cette documentation' : 'Publier avec cette documentation'} onSave={(t) => validate(t)} onCancel={() => setEditing(false)} />
      ) : (
        <>
          <div className="doc-texte"><Markdown text={doc.markdown} /></div>
          <p className="aide">{doc.words.toLocaleString('fr-FR')} mots{!toolMode && s.publishRequest && <> · sera publié sous le nom « {name} »</>}</p>
          <ErrorMsg error={error} />
          <div className="actions">
            <button className="btn" disabled={busy} onClick={() => validate()}>
              <IconCheck /> {toolMode ? 'Enregistrer la documentation' : 'Valider et publier'}
            </button>
            <button className="btn secondaire" disabled={busy} onClick={() => setEditing(true)}><IconPencil /> Retoucher le texte</button>
            <button className="btn secondaire" disabled={busy} onClick={() => downloadMarkdown(name, doc.markdown)}><IconDownload /> .md</button>
            {!toolMode && (
              <button className="btn lien" disabled={busy} onClick={() => act('doc/cancel')} title="Changer le nom, la visibilité, ou essayer encore l'outil">
                Revenir à l'essai
              </button>
            )}
          </div>
          <div className="doc-demande">
            <label className="champ">
              Demander une modification de la documentation à l'IA
              <div className="ligne-champ">
                <input
                  type="text"
                  value={instruction}
                  maxLength={2000}
                  placeholder="Ex. : détaille la partie paramétrage, ajoute un exemple…"
                  onChange={(e) => setInstruction(e.target.value)}
                  onKeyDown={async (e) => {
                    if (e.key === 'Enter' && instruction.trim() && (await act('doc/revise', { instruction }))) setInstruction('');
                  }}
                />
                <button className="btn secondaire" disabled={!instruction.trim()} onClick={async () => (await act('doc/revise', { instruction })) && setInstruction('')}>
                  <IconSparkles /> Modifier
                </button>
              </div>
            </label>
            {!toolMode && <p className="aide">Pour modifier l'outil lui-même, écrivez dans la conversation ci-dessous : une nouvelle version d'essai sera fabriquée.</p>}
          </div>
        </>
      )}
    </div>
  );
}

/** Rédaction arrêtée ou en erreur : relancer, ou publier sans documentation (à rédiger plus tard depuis l'outil). */
export function DocRetry(p: { s: SessionView; act: (path: string, body?: unknown) => Promise<boolean>; canRetry: boolean; budget: boolean }) {
  const { s, act } = p;
  const navigate = useNavigate();
  const [error, setError] = useState<string | null>(null);
  const skip = async () => {
    setError(null);
    try {
      const r = await api<{ toolId: string }>(`/api/sessions/${s.id}/doc/skip`, { body: {} });
      navigate(`/outils/${r.toolId}`);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <>
      <div className="actions-bulle">
        {p.canRetry && <button className="btn secondaire" onClick={() => act('resume')}><IconRotate /> Relancer la rédaction</button>}
        {p.budget && <Link className="btn secondaire" to="/tableau-de-bord">Voir ma consommation</Link>}
        {s.docStep && <button className="btn secondaire" onClick={skip}>Publier sans documentation</button>}
        {s.docStep && <button className="btn lien" onClick={() => act('doc/cancel')}>Revenir à l'essai</button>}
      </div>
      {s.docStep && <p className="aide note-fil">Sans documentation, l'outil est publié tout de suite ; vous pourrez la faire rédiger plus tard depuis sa page (volet « Documentation »).</p>}
      <ErrorMsg error={error} />
    </>
  );
}

// ------------------------------------------------------------------ Volet « Documentation » d'un outil

interface ToolDocView {
  version: number;
  markdown: string | null;
  updatedAt: string | null;
  updatedBy: string | null;
  canEdit: boolean;
  pending: { sessionId: string; status: string } | null;
}

/** `version` absente : version actuelle de l'outil. */
export function ToolDocPanel({ toolId, toolName, version }: { toolId: string; toolName: string; version?: number }) {
  const navigate = useNavigate();
  const [doc, setDoc] = useState<ToolDocView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [starting, setStarting] = useState(false);

  const load = useCallback(() => {
    api<ToolDocView>(`/api/tools/${toolId}/doc${version ? `?version=${version}` : ''}`).then(setDoc, (e) => setError(e.message));
  }, [toolId, version]);
  useEffect(() => {
    setDoc(null);
    setEditing(false);
    load();
  }, [load]);

  const draft = async () => {
    setStarting(true);
    setError(null);
    try {
      const r = await api<{ sessionId: string }>(`/api/tools/${toolId}/doc/draft`, { body: { version } });
      navigate(`/demande/${r.sessionId}`);
    } catch (e) {
      setError((e as Error).message);
      setStarting(false);
    }
  };

  if (!doc) return error ? <ErrorMsg error={error} /> : <Spinner text="Chargement…" />;
  const pending = doc.pending && (
    <p className="aide">
      {doc.pending.status === 'doc_review' ? 'Une nouvelle documentation attend votre relecture. ' : 'Une rédaction est en cours. '}
      <button className="btn lien" onClick={() => navigate(`/demande/${doc.pending!.sessionId}`)}>
        {doc.pending.status === 'doc_review' ? 'La relire' : 'Suivre la rédaction'}
      </button>
    </p>
  );

  if (editing && doc.markdown !== null)
    return (
      <>
        <DocEditor
          initial={doc.markdown}
          saveLabel="Enregistrer"
          onSave={async (markdown) => {
            try {
              setDoc(await api<ToolDocView>(`/api/tools/${toolId}/doc`, { method: 'PUT', body: { version, markdown } }));
              setEditing(false);
            } catch (e) {
              setError((e as Error).message);
            }
          }}
          onCancel={() => setEditing(false)}
        />
        <ErrorMsg error={error} />
      </>
    );

  if (doc.markdown === null)
    return (
      <div>
        <p style={{ marginTop: 0 }}>La version {doc.version} n'a pas encore de documentation.</p>
        {doc.canEdit ? (
          pending || (
            <>
              <p className="aide">
                L'IA la rédige à partir du code de l'outil et de ses accès (jamais vos données). Vous la relirez, et pourrez la retoucher ou la faire modifier,
                avant de l'enregistrer.
              </p>
              <button className="btn" disabled={starting} onClick={draft}><IconSparkles /> {starting ? 'Ouverture…' : 'Rédiger la documentation'}</button>
            </>
          )
        ) : (
          <p className="aide">Son concepteur ne l'a pas encore rédigée.</p>
        )}
        <ErrorMsg error={error} />
      </div>
    );

  return (
    <div>
      <div className="actions" style={{ marginTop: 0, marginBottom: 12 }}>
        <button className="btn secondaire petit" onClick={() => downloadMarkdown(toolName, doc.markdown!)}><IconDownload /> Télécharger (.md)</button>
        {doc.canEdit && <button className="btn secondaire petit" onClick={() => setEditing(true)}><IconPencil /> Retoucher</button>}
      </div>
      {pending}
      <div className="doc-texte"><Markdown text={doc.markdown} /></div>
      {doc.updatedAt && <p className="aide">Version {doc.version} · mise à jour le {formatDate(doc.updatedAt)}{doc.updatedBy ? ` par ${doc.updatedBy}` : ''}</p>}
      <ErrorMsg error={error} />
    </div>
  );
}
