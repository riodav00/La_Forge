import { Fragment, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { api } from '../../api.ts';
import { ErrorMsg, formatDate, Spinner } from '../../components.tsx';

interface PromptView {
  id: string;
  fileName: string;
  title: string;
  description: string;
  usedBy: string;
  notes: string;
  variables: { name: string; meaning: string }[];
  texts: { name: string; note: string; template: string }[];
}
interface Catalog {
  loadedAt: string | null;
  prompts: PromptView[];
}

/** Regroupement d'après l'identifiant du prompt. */
const GROUPS: [string, (id: string) => boolean][] = [
  ['Applications', (id) => id.startsWith('app.')],
  ['Orientation', (id) => id === 'triage'],
  ['Import', (id) => id.startsWith('import.')],
  ['Workflows', (id) => id.startsWith('workflow.')],
  ['Connecteurs', (id) => id.startsWith('connecteur.')],
];
const groupOf = (id: string) => GROUPS.find(([, test]) => test(id))?.[0] ?? 'Commun';
const GROUP_ORDER = [...GROUPS.map(([g]) => g), 'Commun'];

/** Ce qui complète un prompt ailleurs dans l'administration. */
const RELATED: Record<string, { tab: string; label: string; why: string }> = {
  'app.cadrage': { tab: 'skills', label: 'Skills', why: 'règles de cadrage, périmètre et consignes propres à chaque type d’application' },
  'app.fabrication': { tab: 'skills', label: 'Skills', why: 'consignes, exemples et bibliothèques propres à chaque type d’application' },
  'app.capacites': { tab: 'acces', label: 'Accès des outils', why: 'accès ouverts aux applications' },
  'workflow.scenario': { tab: 'skills', label: 'Skills', why: 'savoir-faire des workflows : cadrage et bonnes pratiques' },
  'workflow.construction': { tab: 'skills', label: 'Skills', why: 'savoir-faire des workflows : bonnes pratiques et exemples de plans' },
  'workflow.commun': { tab: 'workflows', label: 'Workflows', why: 'limites des exécutions et dossiers ouverts' },
  'connecteur.assistant': { tab: 'connecteurs', label: 'Connecteurs', why: 'catalogue des connecteurs' },
};

const TAG = /\{\{(?:(#if) ([a-z][a-z0-9_]*)|(else)|(\/if)|([a-z][a-z0-9_]*))\}\}/g;

/** Texte d'un prompt, variables et conditions mises en évidence (même syntaxe que le serveur). */
function Template({ text, meanings }: { text: string; meanings: Map<string, string> }) {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(TAG)) {
    const at = m.index ?? 0;
    if (at > last) parts.push(text.slice(last, at));
    const key = `${at}`;
    if (m[1]) parts.push(<span key={key} className="prompt-condition" title={`Passage gardé si « ${m[2]} » est renseignée : ${meanings.get(m[2]) ?? ''}`}>{m[0]}</span>);
    else if (m[3]) parts.push(<span key={key} className="prompt-condition" title="Sinon">{m[0]}</span>);
    else if (m[4]) parts.push(<span key={key} className="prompt-condition" title="Fin de la condition">{m[0]}</span>);
    else parts.push(<span key={key} className="prompt-variable" title={meanings.get(m[5]) ?? ''}>{m[0]}</span>);
    last = at + m[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return <pre className="code prompt-texte">{parts}</pre>;
}

/** Variables utilisées par un texte. */
function namesIn(text: string): Set<string> {
  const names = new Set<string>();
  for (const m of text.matchAll(TAG)) if (m[2] || m[5]) names.add((m[2] ?? m[5])!);
  return names;
}

export function PromptsTab() {
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [params, setParams] = useSearchParams();

  useEffect(() => {
    api<Catalog>('/api/admin/prompts').then(setCatalog, (e) => setError(e.message));
  }, []);

  const filtered = useMemo(() => {
    const q = search.trim().toLocaleLowerCase('fr');
    if (!catalog) return [];
    if (!q) return catalog.prompts;
    return catalog.prompts.filter((p) =>
      [p.id, p.title, p.description, p.usedBy, p.notes, ...p.texts.map((t) => t.template), ...p.variables.map((v) => `${v.name} ${v.meaning}`)].some((s) =>
        s.toLocaleLowerCase('fr').includes(q),
      ),
    );
  }, [catalog, search]);

  if (!catalog) return error ? <ErrorMsg error={error} /> : <Spinner text="Chargement…" />;
  const selectedId = params.get('prompt');
  const selected = filtered.find((p) => p.id === selectedId) ?? filtered[0] ?? null;
  const select = (id: string) => setParams({ prompt: id }, { replace: true });
  const groups = GROUP_ORDER.map((g) => [g, filtered.filter((p) => groupOf(p.id) === g)] as const).filter(([, l]) => l.length);

  return (
    <div>
      <div className="message info">
        Les textes envoyés à l’IA, tels que le serveur les applique (chargés au démarrage{catalog.loadedAt ? ` le ${formatDate(catalog.loadedAt)}` : ''}). Lecture seule :
        un prompt se modifie dans le fichier <code>prompts/…yaml</code> du dépôt, puis au redémarrage du serveur (voir <code>prompts/LISEZMOI.md</code>). Ce qui
        est propre à un type d’outil se règle dans les <Link to="/admin/skills">Skills</Link>.
      </div>
      <div className="prompts">
        <nav className="prompts-liste" aria-label="Prompts">
          <input type="search" placeholder="Rechercher un mot, une phrase…" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Rechercher dans les prompts" />
          {groups.map(([g, list]) => (
            <Fragment key={g}>
              <h3>{g}</h3>
              {list.map((p) => (
                <button key={p.id} className={selected?.id === p.id ? 'actif' : ''} onClick={() => select(p.id)}>
                  {p.title}
                  <span className="aide">{p.id}</span>
                </button>
              ))}
            </Fragment>
          ))}
          {!filtered.length && <p className="aide">Aucun prompt ne contient « {search.trim()} ».</p>}
        </nav>
        {selected && <PromptDetail key={selected.id} prompt={selected} />}
      </div>
    </div>
  );
}

function PromptDetail({ prompt: p }: { prompt: PromptView }) {
  const meanings = new Map(p.variables.map((v) => [v.name, v.meaning]));
  const usage = new Map(p.variables.map((v) => [v.name, p.texts.filter((t) => namesIn(t.template).has(v.name)).map((t) => t.name)]));
  const related = RELATED[p.id];
  return (
    <div className="carte prompts-detail">
      <h2>{p.title}</h2>
      <p>{p.description}</p>
      <dl className="prompts-infos">
        <dt>Fichier</dt>
        <dd><code>{p.fileName}</code></dd>
        <dt>Utilisé par</dt>
        <dd><code>{p.usedBy}</code></dd>
        {related && (
          <>
            <dt>Complété par</dt>
            <dd>
              <Link to={`/admin/${related.tab}`}>{related.label}</Link> : {related.why}
            </dd>
          </>
        )}
      </dl>
      {p.notes && <div className="message attention">{p.notes}</div>}

      {p.variables.length > 0 && (
        <>
          <h3>Variables fournies par la Forge</h3>
          <table>
            <thead>
              <tr><th>Variable</th><th>Signification</th><th>Textes</th></tr>
            </thead>
            <tbody>
              {p.variables.map((v) => (
                <tr key={v.name}>
                  <td><code>{`{{${v.name}}}`}</code></td>
                  <td>{v.meaning}</td>
                  <td className="aide">{usage.get(v.name)?.join(', ')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}

      <h3>{p.texts.length > 1 ? `Textes (${p.texts.length})` : 'Texte'}</h3>
      <p className="aide">
        <span className="prompt-legende prompt-variable">{'{{variable}}'}</span> remplacée par sa valeur ·{' '}
        <span className="prompt-legende prompt-condition">{'{{#if …}} … {{else}} … {{/if}}'}</span> passage gardé ou non selon la variable. Survolez une balise pour son sens.
      </p>
      {p.texts.map((t) => (
        <section key={t.name} className="prompts-texte">
          <h4>
            <code>{t.name}</code>
            {t.note && <span className="aide"> — {t.note}</span>}
          </h4>
          <Template text={t.template} meanings={meanings} />
        </section>
      ))}
    </div>
  );
}
