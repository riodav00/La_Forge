/**
 * Consommation de l'IA et valeur de la Forge : indicateur de budget (en-tête), alertes à 80 % et 90 %,
 * bilan d'un outil (fabrication une fois, puis utilisations sans IA), graphique de consommation.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { api, type BudgetView, type KeyBudget, type Measure, type ToolUsage, type UsageSettings, type WorkflowUsage } from './api.ts';
import { formatCo2, formatDate, formatTokens, formatUsd } from './components.tsx';

const dateOnly = (s: string) => new Date(s).toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric' });
import { IconAlert, IconGauge, IconLeaf, IconX } from './icons.tsx';

// ------------------------------------------------------------------ Budget

/** Période du budget LiteLLM (« 30d », « 1mo », « 1d »…) en français. */
export function periodLabel(duration: string | null): string {
  if (!duration) return 'sur la période';
  const m = /^(\d+)\s*(s|m|h|d|w|mo)$/i.exec(duration.trim());
  if (!m) return `sur la période (${duration})`;
  const n = Number(m[1]);
  const unit = m[2].toLowerCase();
  if ((unit === 'd' && n === 1) || (unit === 'h' && n === 24)) return 'aujourd’hui';
  if ((unit === 'd' && n === 7) || (unit === 'w' && n === 1)) return 'cette semaine';
  if ((unit === 'd' && n >= 28 && n <= 31) || (unit === 'mo' && n === 1)) return 'ce mois-ci';
  const label: Record<string, string> = { s: 'secondes', m: 'minutes', h: 'heures', d: 'jours', w: 'semaines', mo: 'mois' };
  return `sur ${n} ${label[unit]}`;
}

const pct = (r: number) => `${Math.round(r * 100)} %`;

const LEVEL_TEXT: Record<'warning' | 'critical' | 'exceeded', string> = {
  warning: 'Vous avez utilisé plus de 80 % de votre budget d’IA',
  critical: 'Vous avez utilisé plus de 90 % de votre budget d’IA',
  exceeded: 'Votre budget d’IA est épuisé',
};

/** Jauge du budget : remplissage neutre, orange à 80 %, rouge à 90 %. */
export { dateOnly };

export function BudgetGauge({ budget, large }: { budget: KeyBudget; large?: boolean }) {
  if (budget.ratio === null || budget.maxBudget === null) return null;
  return (
    <div className={`jauge ${budget.level}${large ? ' grande' : ''}`} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(budget.ratio * 100)} aria-label="Budget d'IA consommé">
      <span style={{ width: `${Math.min(100, budget.ratio * 100)}%` }} />
    </div>
  );
}

/** Indicateur de l'en-tête : part du budget (si la clé en a un), sinon consommation du jour. */
export function BudgetChip({ view }: { view: BudgetView | null }) {
  if (!view) return null;
  const b = view.budget;
  if (b && b.maxBudget !== null && b.ratio !== null) {
    const windows = b.windows?.length ? b.windows : [{ spend: b.spend, maxBudget: b.maxBudget, duration: b.duration, resetAt: b.resetAt, ratio: b.ratio }];
    const title = windows
      .map((w) => `${pct(w.ratio)} : ${formatUsd(w.spend)} sur ${formatUsd(w.maxBudget)} ${periodLabel(w.duration)}${w.resetAt ? ` — renouvelé le ${dateOnly(w.resetAt)}` : ''}`)
      .join('\n');
    return (
      <Link to="/tableau-de-bord" className={`puce-budget ${b.level}`} title={title}>
        {b.level === 'ok' ? <IconGauge /> : <IconAlert />}
        <span>{pct(b.ratio)}</span>
        <BudgetGauge budget={b} />
      </Link>
    );
  }
  const t = view.today;
  return (
    <Link to="/tableau-de-bord" className="puce-budget" title={`Consommation de l'IA aujourd'hui : ${formatTokens(t.tokens)} Tokens · ce mois-ci : ${formatUsd(view.month.costUsd)} (${formatTokens(view.month.tokens)} Tokens)`}>
      <IconGauge />
      <span>{t.costUsd !== null ? formatUsd(t.costUsd) : `${formatTokens(t.tokens)} Tokens`}</span>
    </Link>
  );
}

/** En-tête : ce que vos outils et workflows ont évité comme IA, en dollars et en CO2e (mis en évidence, en vert). */
export function SavingsChip({ view }: { view: BudgetView | null }) {
  const a = view?.avoided;
  if (!a || a.tokens <= 0) return null;
  const money = a.costUsd !== null ? formatUsd(a.costUsd) : `${formatTokens(a.tokens)} Tokens`;
  return (
    <Link
      to="/tableau-de-bord"
      className="puce-economie"
      title={`IA évitée grâce à vos outils et workflows : ${money} et ${formatCo2(a.co2g)} de CO2e (${formatTokens(a.tokens)} Tokens non consommés)`}
    >
      <IconLeaf />
      <strong>{money}</strong>
      <span className="sep">·</span>
      <strong>{formatCo2(a.co2g)}</strong>
      <span className="unite">CO2e</span>
    </Link>
  );
}

const SEEN_KEY = 'forge.budget.alerte';

/**
 * Alerte affichée en haut de page quand le budget atteint 80 %, puis 90 %, puis 100 %.
 * Une fois fermée, elle ne revient qu'au seuil suivant ou à la période suivante.
 */
export function BudgetAlert({ view }: { view: BudgetView | null }) {
  const b = view?.budget;
  const level = b && (b.level === 'warning' || b.level === 'critical' || b.level === 'exceeded') ? b.level : null;
  const stamp = b && level ? `${b.resetAt ?? b.duration ?? ''}|${level}` : null;
  const [seen, setSeen] = useState<string | null>(() => {
    try {
      return localStorage.getItem(SEEN_KEY);
    } catch {
      return null;
    }
  });
  if (!b || !level || !stamp || seen === stamp) return null;
  const dismiss = () => {
    setSeen(stamp);
    try {
      localStorage.setItem(SEEN_KEY, stamp);
    } catch {
      /* stockage indisponible : l'alerte reviendra au prochain chargement */
    }
  };
  return (
    <div className={`alerte-budget ${level}`} role="alert">
      <IconAlert size={18} />
      <div>
        <strong>{LEVEL_TEXT[level]}</strong> ({formatUsd(b.spend)} sur {formatUsd(b.maxBudget)} {periodLabel(b.duration)}
        {b.resetAt ? `, renouvelé le ${dateOnly(b.resetAt)}` : ''}).{' '}
        {level === 'exceeded'
          ? 'Les nouvelles demandes de fabrication seront refusées jusqu’au renouvellement. Vos outils déjà publiés restent utilisables : ils n’ont pas besoin de l’IA.'
          : 'Vos outils publiés restent utilisables sans consommer de budget : réutilisez-les plutôt que de refaire une demande.'}{' '}
        <Link to="/tableau-de-bord">Voir ma consommation</Link>
      </div>
      <button className="btn icone" onClick={dismiss} title="Fermer" aria-label="Fermer l'alerte"><IconX /></button>
    </div>
  );
}

// ------------------------------------------------------------------ Mesures

/** Somme de mesures (coût inconnu seulement si aucun n'est connu). */
export function sum(ms: Measure[]): Measure {
  const known = ms.filter((m) => m.costUsd !== null);
  return {
    inputTokens: ms.reduce((n, m) => n + m.inputTokens, 0),
    outputTokens: ms.reduce((n, m) => n + m.outputTokens, 0),
    tokens: ms.reduce((n, m) => n + m.tokens, 0),
    costUsd: known.length ? known.reduce((n, m) => n + (m.costUsd ?? 0), 0) : null,
    co2g: ms.reduce((n, m) => n + m.co2g, 0),
  };
}

export function MeasureLine({ m, signed }: { m: Measure; signed?: boolean }) {
  const plus = signed && m.tokens > 0 ? '+' : '';
  return (
    <span className="mesure">
      {plus}{formatTokens(m.tokens)} Tokens · {m.costUsd !== null ? `${plus}${formatUsd(m.costUsd)}` : 'coût inconnu'} · {plus}{formatCo2(m.co2g)} CO2e
    </span>
  );
}

export function Tile({ value, label, detail, tone }: { value: ReactNode; label: string; detail?: ReactNode; tone?: 'positif' | 'negatif' }) {
  return (
    <div className={`tuile${tone ? ` ${tone}` : ''}`}>
      <div className="valeur">{value}</div>
      <div className="libelle">{label}</div>
      {detail && <div className="detail">{detail}</div>}
    </div>
  );
}

/** Bilan d'un outil : coût de fabrication (une fois) face à l'IA à chaque utilisation. */
export function ToolUsagePanel({ toolId }: { toolId: string }) {
  const [u, setU] = useState<ToolUsage | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<ToolUsage>(`/api/tools/${toolId}/usage`).then(setU, (e) => setError(e.message));
  }, [toolId]);
  if (error) return <div className="message erreur">{error}</div>;
  if (!u) return <p className="aide">Chargement…</p>;
  const c = u.creation;
  const saved = u.saved;
  const positive = saved ? saved.tokens > 0 : false;
  const progress = u.breakEvenUses ? Math.min(1, u.uses / u.breakEvenUses) : 0;
  return (
    <div className="bilan-ia">
      <h3 style={{ marginTop: 0 }}><IconLeaf /> Bilan IA de l'outil</h3>
      <p className="aide" style={{ marginTop: 0 }}>
        L'IA n'a servi qu'à fabriquer l'outil. Chaque utilisation se fait ensuite dans votre navigateur, sans IA.
      </p>
      <dl className="chiffres">
        <dt>Fabrication (une fois)</dt>
        <dd>
          <strong>{formatTokens(c.tokens)} Tokens</strong> · <strong>{formatUsd(c.costUsd)}</strong>
          <div className="aide">
            {c.calls} appel{c.calls > 1 ? 's' : ''} à l'IA · {formatCo2(c.co2g)} CO2e
            {c.estimated && ' · Tokens en partie estimés'}
            {c.costPartial && ' · coût partiel'}
          </div>
        </dd>
        <dt>Utilisations</dt>
        <dd>
          <strong>{u.uses}</strong> par {u.users} personne{u.users > 1 ? 's' : ''}
          {u.downloads > 0 && <span className="aide"> · {u.downloads} téléchargement{u.downloads > 1 ? 's' : ''} (non comptés)</span>}
          {u.lastUsedAt && <div className="aide">Dernière le {formatDate(u.lastUsedAt)}</div>}
        </dd>
        {u.perUse && (
          <>
            <dt>Avec l'IA à chaque fois</dt>
            <dd>
              ≈ {formatTokens(u.perUse.tokens)} Tokens · {formatUsd(u.perUse.costUsd)} · {formatCo2(u.perUse.co2g)} par utilisation
            </dd>
          </>
        )}
      </dl>
      {saved && u.perUse ? (
        <>
          <div className={`economie ${positive ? 'positif' : 'attente'}`}>
            <div className="libelle">{positive ? 'Économisé grâce à la Forge' : 'Pas encore rentabilisé'}</div>
            <MeasureLine m={saved} signed />
          </div>
          {u.breakEvenUses !== null && (
            <div style={{ marginTop: 10 }}>
              <div className="aide">
                {positive
                  ? `Rentabilisé dès la ${u.breakEvenUses}ᵉ utilisation.`
                  : `Rentabilisé à partir de ${u.breakEvenUses} utilisation${u.breakEvenUses > 1 ? 's' : ''} (${u.uses} pour l'instant).`}
              </div>
              <div className="jauge ok" aria-hidden="true"><span style={{ width: `${progress * 100}%` }} /></div>
            </div>
          )}
        </>
      ) : (
        <p className="aide">Économies non estimables : aucun appel de génération enregistré pour cet outil (outil ancien ou importé).</p>
      )}
      <p className="aide note">
        Estimation : une utilisation = une ouverture de l'outil (au plus une par personne et par heure). Équivalent IA d'une utilisation = la dernière
        génération de l'outil (demande, données d'exemple et résultat). CO2 : ordre de grandeur.
      </p>
    </div>
  );
}

/** Bilan IA d'un workflow : l'IA sert à le concevoir ; chaque exécution réelle se fait ensuite sans elle. */
export function WorkflowUsagePanel({ workflowId, refresh }: { workflowId: string; /** Change à chaque exécution terminée. */ refresh?: unknown }) {
  const [u, setU] = useState<(WorkflowUsage & { settings: UsageSettings }) | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<WorkflowUsage & { settings: UsageSettings }>(`/api/workflows/${workflowId}/usage`).then(setU, (e) => setError(e.message));
  }, [workflowId, refresh]);
  if (error) return <div className="message erreur">{error}</div>;
  if (!u) return <p className="aide">Chargement…</p>;
  const c = u.creation;
  const saved = u.saved;
  const positive = saved ? saved.tokens > 0 : false;
  const progress = u.breakEvenRuns ? Math.min(1, u.runs / u.breakEvenRuns) : 0;
  return (
    <div className="bilan-ia">
      <h3 style={{ marginTop: 0 }}><IconLeaf /> Bilan IA du workflow</h3>
      <p className="aide" style={{ marginTop: 0 }}>
        {u.agents
          ? "L'IA a servi à concevoir le workflow, et ses étapes « Confier à un agent IA » la sollicitent à chaque passage. Le reste s'exécute sur le serveur de la Forge, sans IA."
          : "L'IA n'a servi qu'à concevoir le workflow. Chaque exécution se fait ensuite sur le serveur de la Forge, sans IA."}
      </p>
      <dl className="chiffres">
        <dt>Conception (une fois)</dt>
        <dd>
          <strong>{formatTokens(c.tokens)} Tokens</strong> · <strong>{formatUsd(c.costUsd)}</strong>
          <div className="aide">
            {c.calls} appel{c.calls > 1 ? 's' : ''} à l'IA · {formatCo2(c.co2g)} CO2e
            {c.estimated && ' · Tokens en partie estimés'}
            {c.costPartial && ' · coût partiel'}
          </div>
        </dd>
        <dt>Exécutions réelles réussies</dt>
        <dd>
          <strong>{u.runs}</strong> par {u.users} personne{u.users > 1 ? 's' : ''}
          {u.simulations > 0 && <span className="aide"> · {u.simulations} simulation{u.simulations > 1 ? 's' : ''} (non comptées)</span>}
          {u.lastRunAt && <div className="aide">Dernière le {formatDate(u.lastRunAt)}</div>}
        </dd>
        {u.agents && (
          <>
            <dt>Agents IA sollicités</dt>
            <dd>
              <strong>{formatTokens(u.agents.tokens)} Tokens</strong> · <strong>{formatUsd(u.agents.costUsd)}</strong>
              <div className="aide">
                {u.agents.calls} appel{u.agents.calls > 1 ? 's' : ''} à l'IA, simulations comprises · {formatCo2(u.agents.co2g)} CO2e · déduits de l'économie
              </div>
            </dd>
          </>
        )}
        {u.perRun && (
          <>
            <dt>Avec l'IA à chaque fois</dt>
            <dd>≈ {formatTokens(u.perRun.tokens)} Tokens · {formatUsd(u.perRun.costUsd)} · {formatCo2(u.perRun.co2g)} par exécution (en moyenne)</dd>
          </>
        )}
      </dl>
      {saved ? (
        <>
          <div className={`economie ${positive ? 'positif' : 'attente'}`}>
            <div className="libelle">{positive ? 'Économisé grâce à la Forge' : 'Pas encore rentabilisé'}</div>
            <MeasureLine m={saved} signed />
          </div>
          {u.breakEvenRuns !== null && (
            <div style={{ marginTop: 10 }}>
              <div className="aide">
                {positive
                  ? `Rentabilisé dès la ${u.breakEvenRuns}ᵉ exécution.`
                  : `Rentabilisé à partir de ${u.breakEvenRuns} exécution${u.breakEvenRuns > 1 ? 's' : ''} (${u.runs} pour l'instant).`}
              </div>
              <div className="jauge ok" aria-hidden="true"><span style={{ width: `${progress * 100}%` }} /></div>
            </div>
          )}
        </>
      ) : (
        <p className="aide">L'économie s'affichera après la première exécution réelle réussie : chacune l'augmente.</p>
      )}
      <p className="aide note">
        Estimation : une exécution comptée = une exécution réelle réussie. Équivalent IA d'une exécution = ce qu'une IA aurait dû lire (la consigne,
        c'est-à-dire le plan, et les données lues dans les fichiers et les réponses des connecteurs) et produire (les fichiers déposés), à raison de 4
        caractères par Token, au prix du modèle qui a conçu le workflow{u.settings.perRunFactor !== 1 ? `, × ${u.settings.perRunFactor}` : ''}. CO2 : ordre de grandeur.
      </p>
    </div>
  );
}

// ------------------------------------------------------------------ Bilan d'un agent du Studio

type AgentUse = 'conversation' | 'application' | 'workflow' | 'controle';
interface AgentUsageView {
  design: Measure & { calls: number };
  uses: Record<AgentUse, Measure & { calls: number; users: number }>;
  total: Measure & { calls: number; users: number };
  perCall: Measure | null;
  daily: { day: string; calls: number; costUsd: number | null }[];
  estimated: boolean;
  costPartial: boolean;
}

const USE_LABEL: Record<AgentUse, [string, string]> = {
  conversation: ['Conversations', 'essais du concepteur et conversations des utilisateurs'],
  application: ['Applications', 'demandes et fenêtres de conversation dans les applications'],
  workflow: ['Workflows', 'étapes « Confier à un agent IA », simulations comprises'],
  controle: ['Contrôles', 'cas d’essai et attaques rejoués avant publication'],
};

/**
 * Bilan IA d'un agent : contrairement à une application ou un workflow, un agent sollicite l'IA à chaque demande.
 * Le bilan montre donc ce qu'il coûte, et par où (conversation, application, workflow, contrôles), pour repérer un
 * agent coûteux ou un usage qui ne sert pas.
 */
export function AgentUsagePanel({ agentId }: { agentId: string }) {
  const [u, setU] = useState<AgentUsageView | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<AgentUsageView>(`/api/studio/agents/${agentId}/usage`).then(setU, (e) => setError(e.message));
  }, [agentId]);
  if (error) return <div className="message erreur">{error}</div>;
  if (!u) return <p className="aide">Chargement…</p>;
  const byDay = new Map(u.daily.map((d) => [d.day, d]));
  const points = last30Days().map((day) => ({ day, value: byDay.get(day)?.costUsd ?? 0, label: `${byDay.get(day)?.calls ?? 0} demande(s)` }));
  const uses = (Object.keys(USE_LABEL) as AgentUse[]).filter((k) => u.uses[k].calls > 0);
  return (
    <div className="bilan-ia">
      <h3 style={{ marginTop: 0 }}><IconLeaf /> Bilan IA de l’agent</h3>
      <p className="aide" style={{ marginTop: 0 }}>
        Un agent sollicite l’IA à chaque demande : ce bilan montre ce qu’il coûte et par où, pour repérer un usage coûteux ou inutile.
      </p>
      <dl className="chiffres">
        <dt>Conception</dt>
        <dd>
          <strong>{formatTokens(u.design.tokens)} Tokens</strong> · <strong>{formatUsd(u.design.costUsd)}</strong>
          <div className="aide">{u.design.calls} appel{u.design.calls > 1 ? 's' : ''} à l’IA (assistant, documentation, jugement des essais) · {formatCo2(u.design.co2g)} CO2e</div>
        </dd>
        <dt>Usage</dt>
        <dd>
          <strong>{u.total.calls} demande{u.total.calls > 1 ? 's' : ''}</strong> · <strong>{formatUsd(u.total.costUsd)}</strong> · {u.total.users} personne{u.total.users > 1 ? 's' : ''}
          <div className="aide">
            {formatTokens(u.total.tokens)} Tokens · {formatCo2(u.total.co2g)} CO2e
            {u.perCall && ` · ${formatUsd(u.perCall.costUsd)} par demande en moyenne`}
            {u.estimated && ' · Tokens en partie estimés'}
            {u.costPartial && ' · coût partiel'}
          </div>
        </dd>
      </dl>
      {uses.length > 0 ? (
        <table className="tableau-bilan">
          <thead>
            <tr>
              <th>Par où</th>
              <th>Demandes</th>
              <th>Coût</th>
              <th>Part</th>
            </tr>
          </thead>
          <tbody>
            {uses.map((k) => {
              const x = u.uses[k];
              const share = u.total.costUsd ? ((x.costUsd ?? 0) / u.total.costUsd) * 100 : u.total.calls ? (x.calls / u.total.calls) * 100 : 0;
              return (
                <tr key={k}>
                  <td>
                    {USE_LABEL[k][0]}
                    <div className="aide">{USE_LABEL[k][1]}{x.users > 1 ? ` · ${x.users} personnes` : ''}</div>
                  </td>
                  <td>{x.calls}</td>
                  <td>{formatUsd(x.costUsd)}</td>
                  <td>{Math.round(share)} %</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : (
        <p className="aide">Aucune demande pour l’instant.</p>
      )}
      {u.daily.length > 0 && <DailyBars points={points} title="Coût de l’usage, 30 derniers jours" unit="$" />}
      <p className="aide note">
        Coût : celui facturé par le service d’IA, sinon les Tokens au prix publié du modèle. Les contrôles avant publication comptent : ils rejouent l’agent
        à chaque version. Le coût d’un agent sollicité par un workflow est aussi déduit du bilan de ce workflow. CO2 : ordre de grandeur.
      </p>
    </div>
  );
}

// ------------------------------------------------------------------ Graphique : consommation par jour

interface DayPoint {
  day: string;
  value: number;
  label: string;
}

/** Barres verticales, une série : consommation des 30 derniers jours (jours sans appel à zéro). */
export function DailyBars({ points, title, unit }: { points: DayPoint[]; title: string; unit: string }) {
  const [hover, setHover] = useState<number | null>(null);
  const max = Math.max(...points.map((p) => p.value), 0);
  const W = 600;
  const H = 140;
  const gap = 2;
  const bw = W / points.length;
  const shown = hover !== null ? points[hover] : null;
  const total = points.reduce((n, p) => n + p.value, 0);
  const dayFmt = (d: string) => new Date(`${d}T12:00:00`).toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' });
  return (
    <figure className="graphique">
      <figcaption>
        <strong>{title}</strong>
        <span className="aide">{shown ? `${dayFmt(shown.day)} : ${shown.label}` : `Survolez une barre · maximum : ${max ? points.find((p) => p.value === max)?.label : '0'}`}</span>
      </figcaption>
      {total === 0 ? (
        <p className="aide">Aucune consommation sur la période.</p>
      ) : (
        <svg viewBox={`0 0 ${W} ${H + 18}`} width="100%" role="img" aria-label={title} onMouseLeave={() => setHover(null)}>
          <line x1={0} x2={W} y1={H} y2={H} className="axe" />
          {points.map((p, i) => {
            const h = max ? Math.max(p.value > 0 ? 2 : 0, (p.value / max) * (H - 8)) : 0;
            const x = i * bw + gap / 2;
            const w = Math.max(1, bw - gap);
            const r = Math.min(4, w / 2, h);
            return (
              <g key={p.day} onMouseEnter={() => setHover(i)}>
                <rect x={i * bw} y={0} width={bw} height={H} fill="transparent" />
                {h > 0 && (
                  <path
                    className={`barre-jour${hover === i ? ' survol' : ''}`}
                    d={`M${x},${H} V${H - h + r} Q${x},${H - h} ${x + r},${H - h} H${x + w - r} Q${x + w},${H - h} ${x + w},${H - h + r} V${H} Z`}
                  />
                )}
              </g>
            );
          })}
          <text x={0} y={H + 14} className="graduation">{dayFmt(points[0].day)}</text>
          <text x={W} y={H + 14} className="graduation" textAnchor="end">{dayFmt(points[points.length - 1].day)}</text>
        </svg>
      )}
      <details>
        <summary className="aide">Voir le tableau</summary>
        <table>
          <thead><tr><th>Jour</th><th>{unit}</th></tr></thead>
          <tbody>{points.filter((p) => p.value > 0).map((p) => <tr key={p.day}><td>{dayFmt(p.day)}</td><td>{p.label}</td></tr>)}</tbody>
        </table>
      </details>
    </figure>
  );
}

/** Les 30 derniers jours, y compris ceux sans donnée. */
export function last30Days(): string[] {
  const days: string[] = [];
  const d = new Date();
  for (let i = 29; i >= 0; i--) {
    const x = new Date(d.getFullYear(), d.getMonth(), d.getDate() - i);
    days.push(`${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`);
  }
  return days;
}
