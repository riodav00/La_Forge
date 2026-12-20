import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, type Solution, type SolutionComponent } from '../api.ts';
import { ErrorMsg, formatDate, formatUsd, Spinner } from '../components.tsx';
import { CardIcon } from '../icons.tsx';

/**
 * Dossier d'une solution (ADR-004) : le besoin, l'architecture, l'avancement de la fabrication, les essais, les coûts
 * et les réglages (paramètres, partage, dissolution). Les composants restent des objets normaux : chacun s'ouvre dans
 * sa propre page ; la solution les relie, épinglés à une version.
 */

type Tab = 'avancement' | 'besoin' | 'architecture' | 'essais' | 'vie' | 'couts' | 'reglages';
const TABS: [Tab, string][] = [
  ['avancement', 'Avancement'],
  ['besoin', 'Besoin'],
  ['architecture', 'Architecture'],
  ['essais', 'Essais'],
  ['vie', 'Vie'],
  ['couts', 'Coûts'],
  ['reglages', 'Réglages'],
];

export const SOLUTION_STATUS: Record<Solution['status'], string> = {
  building: 'En fabrication',
  testing: 'En essai',
  active: 'En service',
  dissolved: 'Dissoute',
};

const KIND: Record<SolutionComponent['kind'], string> = { app: 'Application', workflow: 'Workflow', agent: 'Agent IA' };
const CARD: Record<SolutionComponent['kind'], string> = { app: 'app', workflow: 'workflow', agent: 'agent' };
const ACTION: Record<SolutionComponent['action'], string> = { reuse: 'réutilisé tel quel', adapt: 'adapté', create: 'à créer' };
const STATUS: Record<SolutionComponent['status'], [string, string]> = {
  planned: ['À fabriquer', ''],
  building: ['En fabrication', 'en-cours'],
  waiting: ['Attend votre réponse', 'warning'],
  ready: ['Prêt', 'published'],
  failed: ['Non abouti', 'blocking'],
};
const BRIEF_LABELS: [string, string][] = [
  ['utilisateurs', 'Qui l’utilise'],
  ['declencheur', 'Ce qui déclenche'],
  ['donnees', 'Données de départ'],
  ['regles', 'Règles de gestion'],
  ['resultats', 'Résultats attendus'],
  ['volumes', 'Volumes et fréquence'],
  ['cas_particuliers', 'Cas particuliers'],
  ['acces', 'Qui voit quoi'],
];
const STATE_LABEL = { clair: 'Clair', hypothese: 'Hypothèse', a_preciser: 'À préciser' } as const;

export function SolutionPage() {
  const { id } = useParams<{ id: string }>();
  const [s, setS] = useState<Solution | null>(null);
  const [tab, setTab] = useState<Tab>('avancement');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => api<Solution>(`/api/solutions/${id}`).then(setS, (e) => setError(e.message)), [id]);
  useEffect(() => {
    void load();
  }, [load]);
  // Fabrication en cours : relue régulièrement (les fabriques tournent sur le serveur).
  const active = (s?.piloted || s?.testsRunning || s?.components.some((c) => c.status === 'building')) ?? false;
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => void load(), 4000);
    return () => clearInterval(t);
  }, [active, load]);

  const act = async (fn: () => Promise<Solution>) => {
    setBusy(true);
    setError(null);
    try {
      setS(await fn());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (!s) return error ? <ErrorMsg error={error} /> : <Spinner text="Chargement…" />;
  const ready = s.components.filter((c) => c.status === 'ready').length;

  return (
    <div className="dossier-solution">
      <div className="actions" style={{ marginTop: 0, justifyContent: 'space-between', alignItems: 'flex-start' }}>
        <div>
          <div className="etiquette">Solution · {SOLUTION_STATUS[s.status]}{s.mine ? '' : ` · de ${s.owner}`}</div>
          <h1 style={{ marginBottom: 4 }}>{s.name}</h1>
          <p className="sous-titre" style={{ margin: 0 }}>{s.description}</p>
        </div>
        <div className="aide" style={{ textAlign: 'right' }}>
          {ready}/{s.components.length} composants prêts
          {s.versions[0] && <div>Version {s.versions[0].version}</div>}
        </div>
      </div>

      {s.dissolvable && (
        <div className="message attention">
          Cette solution ne relie plus qu'un composant : elle n'a plus lieu d'être. Dissolvez-la, le composant reste disponible seul.{' '}
          <button className="btn petit" disabled={busy} onClick={() => void act(() => api<Solution>(`/api/solutions/${s.id}/dissolve`, { body: {} }))}>Dissoudre</button>
        </div>
      )}
      <ErrorMsg error={error} />

      <nav className="onglets">
        {TABS.filter(([t]) => (t !== 'reglages' && t !== 'vie') || s.mine).map(([t, label]) => (
          <button key={t} className={tab === t ? 'actif' : ''} onClick={() => setTab(t)}>{label}</button>
        ))}
      </nav>

      {tab === 'avancement' && <Pilot s={s} busy={busy} act={act} />}
      {tab === 'avancement' && <Progress s={s} busy={busy} act={act} />}
      {tab === 'besoin' && <Need s={s} />}
      {tab === 'architecture' && <Architecture s={s} />}
      {tab === 'essais' && <Tests s={s} busy={busy} act={act} />}
      {tab === 'vie' && s.mine && <Life s={s} setS={setS} />}
      {tab === 'couts' && <Costs s={s} />}
      {tab === 'reglages' && s.mine && <Settings s={s} busy={busy} act={act} />}
    </div>
  );
}

function ComponentCard({ c, s, busy, act }: { c: SolutionComponent; s: Solution; busy: boolean; act: (fn: () => Promise<Solution>) => Promise<void> }) {
  const [label, tone] = STATUS[c.status];
  return (
    <div className={`carte composant-solution ${c.status}`}>
      <div className="composant-entete">
        <CardIcon id={CARD[c.kind]} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div className="etiquette">{KIND[c.kind]} · {c.status === 'ready' && c.action === 'create' ? 'créé pour la solution' : ACTION[c.action]}</div>
          <strong>{c.name}</strong>
          <div className="aide">{c.role}</div>
        </div>
        <span className={`badge ${tone}`}>{label}</span>
      </div>
      {c.escalation && (
        <Arbitrage c={c} s={s} busy={busy} act={act} />
      )}
      <div className="composant-pied">
        {c.pinnedVersion !== null && <span className="aide">Version épinglée : {c.pinnedVersion}{c.newer ? ` · version ${c.currentVersion} disponible` : ''}</span>}
        {!c.available && c.ref && <span className="badge blocking">Indisponible</span>}
        {c.note && c.status !== 'ready' && <span className="aide">{c.note}</span>}
        {c.blockedBy.length > 0 && <span className="aide">Attend : {c.blockedBy.join(', ')}</span>}
        <span className="espace" />
        {c.draftUrl && <Link className="btn petit secondaire" to={c.draftUrl}>Ouvrir la conversation</Link>}
        {c.url && c.status === 'ready' && <Link className="btn petit secondaire" to={c.url}>Ouvrir</Link>}
        {s.mine && s.status !== 'dissolved' && (c.status === 'planned' || c.status === 'failed') && (
          <button className="btn petit" disabled={busy || c.blockedBy.length > 0} onClick={() => void act(() => api<Solution>(`/api/solutions/${s.id}/components/${c.id}/build`, { body: {} }))}>
            {c.status === 'failed' ? 'Relancer la fabrication' : 'Fabriquer'}
          </button>
        )}
      </div>
    </div>
  );
}

/** Pilotage : l'architecte fait avancer les fabriques ; l'utilisateur peut reprendre la main à tout moment. */
function Pilot({ s, busy, act }: { s: Solution; busy: boolean; act: (fn: () => Promise<Solution>) => Promise<void> }) {
  const [budget, setBudget] = useState(s.costs?.budgetUsd ? String(s.costs.budgetUsd) : '');
  if (!s.mine || s.status === 'dissolved' || s.components.every((c) => c.status === 'ready')) return null;
  if (s.piloted)
    return (
      <div className="carte bandeau-pilotage">
        <div>
          <strong>L'architecte pilote la fabrication.</strong>
          <div className="aide">
            Il lance les fabriques dans l'ordre, répond à leurs questions d'après le cahier du besoin et ne vous remonte que ce qui doit être tranché
            {s.costs?.budgetUsd ? ` (enveloppe : ${formatUsd(s.costs.budgetUsd)}, dépensé : ${formatUsd(s.costs.buildUsd)})` : ''}.
          </div>
        </div>
        <button className="btn secondaire" disabled={busy} onClick={() => void act(() => api<Solution>(`/api/solutions/${s.id}/pilot/stop`, { body: {} }))}>Reprendre la main</button>
      </div>
    );
  const value = budget.trim() ? Number(budget.replace(',', '.')) : null;
  return (
    <div className="carte bandeau-pilotage">
      <div>
        <strong>Confier la fabrication à l'architecte</strong>
        <div className="aide">Vous n'arbitrez que les écarts au besoin, les hypothèses nouvelles, les droits, les données sensibles et les dépassements d'enveloppe.</div>
      </div>
      <label className="aide">
        Enveloppe ($)
        <input type="number" min="0.1" step="0.5" value={budget} placeholder="sans limite" onChange={(e) => setBudget(e.target.value)} style={{ width: 90, marginLeft: 6 }} />
      </label>
      <button className="btn" disabled={busy || (value !== null && !(value > 0))} onClick={() => void act(() => api<Solution>(`/api/solutions/${s.id}/pilot`, { body: { budgetUsd: value } }))}>Lancer</button>
    </div>
  );
}

function Arbitrage({ c, s, busy, act }: { c: SolutionComponent; s: Solution; busy: boolean; act: (fn: () => Promise<Solution>) => Promise<void> }) {
  const [answer, setAnswer] = useState('');
  return (
    <div className="arbitrage">
      <div className="etiquette">À trancher</div>
      <ul>
        {c.escalation!.items.map((i) => (
          <li key={i.id}>{i.why}</li>
        ))}
      </ul>
      {s.mine && (
        <div className="actions" style={{ marginTop: 6 }}>
          <input value={answer} onChange={(e) => setAnswer(e.target.value)} placeholder="Votre décision" aria-label="Votre décision" style={{ flex: 1 }} />
          <button className="btn petit" disabled={busy || answer.trim().length < 2} onClick={() => void act(() => api<Solution>(`/api/solutions/${s.id}/components/${c.id}/arbitrate`, { body: { answer } }))}>Trancher</button>
        </div>
      )}
    </div>
  );
}

function Progress({ s, busy, act }: { s: Solution; busy: boolean; act: (fn: () => Promise<Solution>) => Promise<void> }) {
  return (
    <div className="grille-dossier">
      <div>
        <h2>Composants</h2>
        <p className="aide">Fabriqués dans l'ordre : les workflows et les agents d'abord, puis l'application qui les utilise.</p>
        {s.components.map((c) => (
          <ComponentCard key={c.id} c={c} s={s} busy={busy} act={act} />
        ))}
        {s.results.length > 0 && (
          <>
            <h2>Résultats récents</h2>
            <div className="carte">
              {s.results.map((r) => (
                <div key={r.runId} className="resultat-solution">
                  <strong>{r.name}</strong> · {r.status === 'success' ? 'terminé' : r.status} · {formatDate(r.at)}
                  {r.outputs.length > 0 && (
                    <ul>
                      {r.outputs.map((o, i) => (
                        <li key={i}>{o.label} : {typeof o.value === 'object' ? JSON.stringify(o.value) : String(o.value)}</li>
                      ))}
                    </ul>
                  )}
                </div>
              ))}
            </div>
          </>
        )}
      </div>
      <aside>
        <h2>Journal</h2>
        <ol className="journal-solution">
          {s.events.map((e) => (
            <li key={e.id} className={e.kind}>
              <span className="aide">{formatDate(e.at)}</span>
              <div>{e.text}</div>
            </li>
          ))}
        </ol>
      </aside>
    </div>
  );
}

function Need({ s }: { s: Solution }) {
  if (!s.brief) return <p className="aide">Le cahier du besoin n'a pas été conservé.</p>;
  return (
    <div className="carte">
      <dl className="cahier-dossier">
        {BRIEF_LABELS.map(([k, label]) => {
          const v = s.brief![k];
          if (!v) return null;
          return (
            <div key={k} className={`section-cahier ${v.state}`}>
              <dt>{label} <span className={`etat-cahier ${v.state}`}>{STATE_LABEL[v.state]}</span></dt>
              <dd>{v.text || '—'}</dd>
            </div>
          );
        })}
      </dl>
      {s.files.length > 0 && <p className="aide">Fichiers d'exemple : {s.files.join(', ')}</p>}
    </div>
  );
}

function Architecture({ s }: { s: Solution }) {
  const a = s.architecture;
  if (!a) return null;
  return (
    <div className="carte">
      <h3 style={{ marginTop: 0 }}>{a.scenario}</h3>
      <p>{a.summary}</p>
      {a.exchanges && <p><strong>Échanges entre les composants :</strong> {a.exchanges}</p>}
      <ul className="arguments">
        {a.covers.map((p) => <li key={`+${p}`} className="pour"><span className="signe">+</span>{p}</li>)}
        {a.notCovered.map((p) => <li key={`-${p}`} className="contre"><span className="signe">−</span>{p}</li>)}
      </ul>
      <p className="aide">
        IA à l'usage : {a.aiNeed.needed ? `oui${a.aiReason ? ` — ${a.aiReason}` : ''}` : 'non, des règles suffisent'} · Indice de confiance du scénario : {a.confidence}/100
      </p>
      <h3>Composants</h3>
      <ul>
        {s.components.map((c) => (
          <li key={c.id}><strong>{KIND[c.kind]} « {c.name} »</strong> ({ACTION[c.action]}) — {c.role}</li>
        ))}
      </ul>
    </div>
  );
}

const CHECK: Record<'ok' | 'warning' | 'error', [string, string]> = { ok: ['Réussi', 'published'], warning: ['À surveiller', 'warning'], error: ['Écart', 'blocking'] };

/** Essais d'assemblage (sans IA) et mise en service. */
function Tests({ s, busy, act }: { s: Solution; busy: boolean; act: (fn: () => Promise<Solution>) => Promise<void> }) {
  const [comment, setComment] = useState('');
  const allReady = s.components.every((c) => c.status === 'ready');
  const t = s.tests;
  return (
    <div className="carte">
      <p className="aide" style={{ marginTop: 0 }}>
        Les essais vérifient, sans IA, que les composants s'accordent : chacun est prêt et utilisable (la sécurité prime sur la version épinglée), chaque
        application déclare les workflows qu'elle lance et leur donne les entrées obligatoires, chaque workflow passe ses contrôles et s'exécute en simulation,
        chaque agent a passé ses contrôles.
      </p>
      {s.testsRunning ? (
        <Spinner text="Essais en cours…" />
      ) : t ? (
        <>
          <p>
            <strong>{t.ok ? 'Aucun écart bloquant.' : 'Des écarts sont à corriger.'}</strong> <span className="aide">Essais du {formatDate(t.at)}</span>
          </p>
          <ul className="essais-solution">
            {t.checks.map((c, i) => (
              <li key={i} className={c.status}>
                <span className={`badge ${CHECK[c.status][1]}`}>{CHECK[c.status][0]}</span> <strong>{c.label}</strong>
                <div className="aide">{c.detail}</div>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <p className="aide">{allReady ? 'Aucun essai pour le moment.' : 'Ils se lancent quand tous les composants sont prêts.'}</p>
      )}
      {s.mine && s.status !== 'dissolved' && (
        <div className="actions">
          <button className="btn secondaire" disabled={busy || s.testsRunning || !allReady} onClick={() => void act(() => api<Solution>(`/api/solutions/${s.id}/tests`, { body: {} }))}>
            {t ? 'Relancer les essais' : 'Lancer les essais'}
          </button>
          {t?.ok && !s.testsRunning && (
            <>
              <input value={comment} onChange={(e) => setComment(e.target.value)} placeholder={s.status === 'active' ? 'Ce qui change' : 'Mise en service'} aria-label="Commentaire de version" />
              <button className="btn" disabled={busy} onClick={() => void act(() => api<Solution>(`/api/solutions/${s.id}/publish`, { body: { comment } }))}>
                {s.status === 'active' ? 'Publier une nouvelle version' : 'Mettre en service'}
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}

interface LifeView {
  findings: { severity: 'error' | 'warning' | 'info'; text: string; component?: number; hint?: string }[];
  adoption: { sharedWith: number; activeUsers: number; components: { component: number; name: string; kind: SolutionComponent['kind']; users: number; uses: number }[] };
  analysis: { at: string; summary: string; causes: string[]; actions: { title: string; detail: string; component: string }[]; cost: number | null } | null;
  estimate: { model: string; tokens: number; usd: number | null };
}
interface Impact {
  component: number;
  name: string;
  from: number;
  to: number;
  changes: string[];
  breaking: boolean;
}
const SEVERITY: Record<LifeView['findings'][number]['severity'], [string, string]> = { error: ['À traiter', 'blocking'], warning: ['À surveiller', 'warning'], info: ['Info', 'info'] };

/** Vie de la solution : diagnostic sans IA, adoption, analyse par l'IA sur demande, montée de version. */
function Life({ s, setS }: { s: Solution; setS: (s: Solution) => void }) {
  const [life, setLife] = useState<LifeView | null>(null);
  const [impact, setImpact] = useState<Impact | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => api<LifeView>(`/api/solutions/${s.id}/life`).then(setLife, (e) => setError(e.message)), [s.id]);
  useEffect(() => {
    void load();
  }, [load]);
  const step = async (what: string, fn: () => Promise<void>) => {
    setBusy(what);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };
  if (!life) return error ? <ErrorMsg error={error} /> : <Spinner text="Diagnostic…" />;
  const newer = s.components.filter((c) => c.newer);
  return (
    <div className="grille-dossier">
      <div>
        <ErrorMsg error={error} />
        <h2 style={{ marginTop: 0 }}>Diagnostic</h2>
        <p className="aide">Établi par la Forge, sans IA, à partir des signaux des 7 derniers jours : exécutions en échec, erreurs des applications, composants indisponibles, versions plus récentes.</p>
        {life.findings.length === 0 ? (
          <div className="carte"><p style={{ margin: 0 }}>Aucun signal : la solution fonctionne normalement.</p></div>
        ) : (
          <ul className="essais-solution carte">
            {life.findings.map((f, i) => (
              <li key={i}>
                <span className={`badge ${SEVERITY[f.severity][1]}`}>{SEVERITY[f.severity][0]}</span> {f.text}
                {f.hint && <div className="aide">{f.hint}</div>}
              </li>
            ))}
          </ul>
        )}

        <h2>Analyse par l'IA</h2>
        <div className="carte">
          <p className="aide" style={{ marginTop: 0 }}>
            Sur demande seulement : l'IA explique le diagnostic et propose des actions. Rien ne change sans votre accord. Coût estimé :{' '}
            {life.estimate.usd !== null ? `≈ ${formatUsd(life.estimate.usd)}` : `≈ ${life.estimate.tokens} Tokens`} ({life.estimate.model}).
          </p>
          {life.analysis && (
            <div className="analyse-solution">
              <p><strong>{life.analysis.summary}</strong> <span className="aide">{formatDate(life.analysis.at)}{life.analysis.cost !== null ? ` · ${formatUsd(life.analysis.cost)}` : ''}</span></p>
              {life.analysis.causes.length > 0 && <ul>{life.analysis.causes.map((c, i) => <li key={i}>{c}</li>)}</ul>}
              {life.analysis.actions.map((a, i) => (
                <div key={i} className="action-proposee"><strong>{a.title}</strong>{a.component && ` · ${a.component}`}<div className="aide">{a.detail}</div></div>
              ))}
            </div>
          )}
          <div className="actions">
            <button className="btn secondaire" disabled={!!busy} onClick={() => void step('analyse', async () => { await api(`/api/solutions/${s.id}/analysis`, { body: {} }); await load(); })}>
              {busy === 'analyse' ? 'Analyse en cours…' : life.analysis ? 'Relancer l’analyse' : 'Analyser avec l’IA'}
            </button>
          </div>
        </div>

        <h2>Montées de version</h2>
        {newer.length === 0 ? (
          <p className="aide">Tous les composants sont à leur dernière version.</p>
        ) : (
          newer.map((c) => (
            <div key={c.id} className="carte">
              <strong>{KIND[c.kind]} « {c.name} »</strong> : version {c.currentVersion} disponible (épinglée : {c.pinnedVersion}).
              {impact?.component === c.id ? (
                <>
                  <ul>{impact.changes.map((x, i) => <li key={i}>{x}</li>)}</ul>
                  <p className={impact.breaking ? 'message attention' : 'aide'}>
                    {impact.breaking ? 'Cette version casserait un échange de la solution : les essais le confirmeront, et la version actuelle restera épinglée.' : 'Aucun échange cassé détecté. Les essais d’assemblage seront rejoués avant de garder la nouvelle version.'}
                  </p>
                  <div className="actions">
                    <button className="btn" disabled={!!busy} onClick={() => void step('montee', async () => {
                      const r = await api<{ upgraded: boolean; solution: Solution }>(`/api/solutions/${s.id}/components/${c.id}/upgrade`, { body: {} });
                      setS(r.solution);
                      setImpact(null);
                      if (!r.upgraded) setError('Montée annulée : les essais signalent des écarts (voir l’onglet « Essais »).');
                      await load();
                    })}>{busy === 'montee' ? 'Essais en cours…' : `Monter en version ${impact.to}`}</button>
                  </div>
                </>
              ) : (
                <div className="actions">
                  <button className="btn secondaire petit" disabled={!!busy} onClick={() => void step('impact', async () => setImpact(await api<Impact>(`/api/solutions/${s.id}/components/${c.id}/upgrade`)))}>Analyser l’impact</button>
                </div>
              )}
            </div>
          ))
        )}
      </div>
      <aside>
        <h2 style={{ marginTop: 0 }}>Adoption</h2>
        <div className="carte">
          <p style={{ marginTop: 0 }}>
            <strong>{life.adoption.activeUsers}</strong> {life.adoption.activeUsers > 1 ? 'personnes utilisent' : 'personne utilise'} la solution · partagée avec {life.adoption.sharedWith} personne{life.adoption.sharedWith > 1 ? 's' : ''}.
          </p>
          <ul className="aide">
            {life.adoption.components.map((c) => (
              <li key={c.component}>
                {c.name} : {c.users} utilisateur{c.users > 1 ? 's' : ''}
                {c.kind !== 'app' && `, ${c.uses} ${c.kind === 'workflow' ? 'exécution' : 'conversation'}${c.uses > 1 ? 's' : ''} sur 30 jours`}
              </li>
            ))}
          </ul>
        </div>
      </aside>
    </div>
  );
}

function Costs({ s }: { s: Solution }) {
  if (!s.costs) return <p className="aide">Les coûts sont visibles du concepteur de la solution.</p>;
  return (
    <div className="carte">
      <p>
        Fabrication : <strong>{formatUsd(s.costs.buildUsd)}</strong> ({s.costs.calls} appels à l'IA)
        {s.costs.budgetUsd !== null && <> sur une enveloppe de {formatUsd(s.costs.budgetUsd)}</>}.
      </p>
      <p className="aide">
        À l'usage : {s.architecture?.aiNeed.needed ? "les agents IA consomment de l'IA à chaque utilisation (bilan de chaque agent)." : "aucune IA : les applications et les workflows s'exécutent sans IA."}
      </p>
    </div>
  );
}

function Settings({ s, busy, act }: { s: Solution; busy: boolean; act: (fn: () => Promise<Solution>) => Promise<void> }) {
  const [params, setParams] = useState(s.params);
  const [users, setUsers] = useState(s.sharedWith.join(', '));
  const [name, setName] = useState(s.name);
  const [description, setDescription] = useState(s.description);
  const [comment, setComment] = useState('');
  const disabled = busy || s.status === 'dissolved';
  return (
    <div className="grille-reglages">
      <section className="carte">
        <h3 style={{ marginTop: 0 }}>Nom et description</h3>
        <input value={name} onChange={(e) => setName(e.target.value)} aria-label="Nom de la solution" />
        <textarea rows={3} value={description} onChange={(e) => setDescription(e.target.value)} aria-label="Description" />
        <div className="actions"><button className="btn secondaire" disabled={disabled} onClick={() => void act(() => api<Solution>(`/api/solutions/${s.id}`, { method: 'PUT', body: { name, description } }))}>Enregistrer</button></div>
      </section>
      <section className="carte">
        <h3 style={{ marginTop: 0 }}>Paramètres de la solution</h3>
        <p className="aide">Communs à tous les composants : les applications les lisent (forge.solution.settings()), les workflows les reçoivent comme valeurs de lancement quand le nom correspond à une entrée.</p>
        {params.map((p, i) => (
          <div key={i} className="ligne-parametre">
            <input value={p.name} placeholder="nom" aria-label="Nom" onChange={(e) => setParams(params.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
            <input value={p.label} placeholder="Libellé" aria-label="Libellé" onChange={(e) => setParams(params.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))} />
            <input value={String(p.value)} placeholder="Valeur" aria-label="Valeur" onChange={(e) => setParams(params.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))} />
            <button className="btn icone petit" aria-label="Retirer" onClick={() => setParams(params.filter((_, j) => j !== i))}>×</button>
          </div>
        ))}
        <div className="actions">
          <button className="btn lien petit" onClick={() => setParams([...params, { name: '', label: '', value: '' }])}>Ajouter un paramètre</button>
          <button className="btn secondaire" disabled={disabled} onClick={() => void act(() => api<Solution>(`/api/solutions/${s.id}/params`, { method: 'PUT', body: { params } }))}>Enregistrer les paramètres</button>
        </div>
      </section>
      <section className="carte">
        <h3 style={{ marginTop: 0 }}>Partage</h3>
        <p className="aide">On partage la solution entière : ses applications et ses agents deviennent utilisables par les personnes choisies, chacune avec ses propres droits (ses dossiers, ses connexions).</p>
        <input value={users} placeholder="Identifiants séparés par des virgules" aria-label="Partager avec" onChange={(e) => setUsers(e.target.value)} />
        <div className="actions">
          <button className="btn secondaire" disabled={disabled} onClick={() => void act(() => api<Solution>(`/api/solutions/${s.id}/shares`, { method: 'PUT', body: { users: users.split(',').map((u) => u.trim()).filter(Boolean) } }))}>Enregistrer le partage</button>
        </div>
      </section>
      <section className="carte">
        <h3 style={{ marginTop: 0 }}>Versions</h3>
        <p className="aide">Une version fige les composants et leurs versions épinglées, avec les paramètres.</p>
        <ul>{s.versions.map((v) => <li key={v.version}>Version {v.version} · {formatDate(v.created_at)} · {v.comment}</li>)}</ul>
        <input value={comment} placeholder="Ce qui change" aria-label="Commentaire de version" onChange={(e) => setComment(e.target.value)} />
        <div className="actions"><button className="btn secondaire" disabled={disabled || !comment.trim()} onClick={() => void act(() => api<Solution>(`/api/solutions/${s.id}/versions`, { body: { comment } }))}>Figer une version</button></div>
      </section>
      {s.status !== 'dissolved' && (
        <section className="carte">
          <h3 style={{ marginTop: 0 }}>Dissoudre</h3>
          <p className="aide">Les composants restent, chacun avec ses propres réglages et son propre partage ; la solution ne les relie plus.</p>
          <button className="btn danger" disabled={busy} onClick={() => { if (window.confirm('Dissoudre cette solution ?')) void act(() => api<Solution>(`/api/solutions/${s.id}/dissolve`, { body: {} })); }}>Dissoudre la solution</button>
        </section>
      )}
    </div>
  );
}
