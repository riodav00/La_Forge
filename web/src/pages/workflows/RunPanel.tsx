import { useCallback, useEffect, useState } from 'react';
import { api } from '../../api.ts';
import { openConnection } from '../../connections.ts';
import { formatCo2, formatDate, formatTokens, formatUsd } from '../../components.tsx';
import { IconLeaf, IconPlay, IconSparkles, IconSquare } from '../../icons.tsx';
import { RUN_STATUS, minutesText, preview, type Plan, type RunBudget, type RunDetail, type RunStep, type RunSummary, type Verification } from './model.ts';
import { QuotaNotes } from './PlanSettings.tsx';

export function RunBadge({ status }: { status: RunSummary['status'] }) {
  const s = RUN_STATUS[status];
  return <span className={`badge exec-${s.tone}`}>{s.label}</span>;
}

const duration = (ms: number | null) => (ms === null ? '' : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1).replace('.', ',')} s`);

/** Une valeur d'exécution : tableau pour une liste de lignes, texte, sinon JSON lisible. */
export function ValueView({ value }: { value: unknown }) {
  if (value === null || value === undefined) return <span className="aide">rien</span>;
  if (typeof value === 'string') return <pre className="valeur-vue">{value.length > 4000 ? `${value.slice(0, 4000)}…` : value}</pre>;
  if (typeof value === 'number' || typeof value === 'boolean') return <strong>{String(value).replace('.', ',')}</strong>;
  if (value && typeof value === 'object' && (value as { tronque?: boolean }).tronque)
    return <pre className="valeur-vue">{(value as { debut: string }).debut}… (aperçu tronqué)</pre>;
  if (Array.isArray(value) && value.length && value.every((r) => r && typeof r === 'object' && !Array.isArray(r))) {
    const cols = [...new Set(value.flatMap((r) => Object.keys(r as object)))].slice(0, 12);
    return (
      <div className="tableau petit">
        <table>
          <thead>
            <tr>{cols.map((c) => <th key={c}>{c}</th>)}</tr>
          </thead>
          <tbody>
            {value.slice(0, 20).map((r, i) => (
              <tr key={i}>{cols.map((c) => <td key={c}>{preview((r as Record<string, unknown>)[c], 60)}</td>)}</tr>
            ))}
          </tbody>
        </table>
        {value.length > 20 && <div className="aide">… {value.length} lignes en tout</div>}
      </div>
    );
  }
  return <pre className="valeur-vue">{JSON.stringify(value, null, 2).slice(0, 4000)}</pre>;
}

/**
 * Limites d'une exécution, toujours visibles (celles du workflow, ou les plafonds de l'administration), les quotas des
 * connecteurs appelés, et une mise en garde si la dernière exécution les a atteintes ou frôlées (plus de 70 %).
 */
function LimitsNotice({ budget, ownLimits, lastRun }: { budget: RunBudget | null; ownLimits: boolean; lastRun?: RunSummary }) {
  if (!budget) return null;
  const share = (n: number | null | undefined, max: number) => (n && max ? n / max : 0);
  const warn = lastRun
    ? lastRun.status === 'timeout'
      ? `La dernière exécution a été arrêtée au bout de ${minutesText(budget.timeoutMs)}.`
      : lastRun.message?.startsWith('Limite atteinte') || lastRun.message?.startsWith('Quota')
        ? `La dernière exécution s'est arrêtée sur une limite : ${lastRun.message}`
        : share(lastRun.durationMs, budget.timeoutMs) > 0.7
          ? `La dernière exécution a duré ${minutesText(lastRun.durationMs ?? 0)}, près de la limite de ${minutesText(budget.timeoutMs)}.`
          : share(lastRun.connectorCalls, budget.connectorCalls) > 0.7
            ? `La dernière exécution a fait ${lastRun.connectorCalls} appels de connecteurs, près de la limite de ${budget.connectorCalls}.`
            : null
    : null;
  const text = `Une exécution dure ${minutesText(budget.timeoutMs)} au plus et fait ${budget.connectorCalls} appels de connecteurs au plus (${ownLimits ? 'limites de ce workflow' : "plafonds de l'administration"}).`;
  return (
    <div className="limites-execution">
      {warn ? (
        <div className="message attention">
          <strong>{warn}</strong> {text} Réduisez la liste traitée (filtre, limite de lignes), ou ajustez les limites dans l’onglet « Réglages » (dans les plafonds de
          l’administration).
        </div>
      ) : (
        <p className="aide">{text}</p>
      )}
      <QuotaNotes budget={budget} />
    </div>
  );
}

/** Lancer : valeurs demandées, simulation (par défaut) ou exécution réelle confirmée. */
export function RunLauncher({
  plan,
  verification,
  disabled,
  running,
  budget,
  ownLimits,
  lastRun,
  onRun,
  onCancel,
}: {
  plan: Plan;
  verification: Verification | null;
  disabled: string | null;
  running: boolean;
  /** Ce que permettra l'exécution : limites du workflow sous les plafonds, quotas des connecteurs appelés. */
  budget: RunBudget | null;
  /** Le workflow a ses propres limites (sinon : plafonds de l'administration). */
  ownLimits: boolean;
  /** Dernière exécution terminée de ce workflow, pour prévenir d'un dépassement probable. */
  lastRun?: RunSummary;
  onRun: (mode: 'simulation' | 'real', inputs: Record<string, unknown>) => void;
  onCancel: () => void;
}) {
  const [inputs, setInputs] = useState<Record<string, unknown>>({});
  const [confirming, setConfirming] = useState(false);
  const { connections, connect, problem } = useConnections(plan);
  const missing = connections.filter((c) => !c.connected && c.available);
  const blocked = disabled ?? (missing.length ? `Connectez-vous d’abord à ${missing.map((c) => `« ${c.name} »`).join(', ')}.` : null);
  // Valeur affichée : celle saisie, sinon la valeur par défaut du plan (appliquée aussi par le serveur si le champ est vide).
  const shown = (i: (typeof plan.trigger.inputs)[number]) => (i.name in inputs ? inputs[i.name] : i.default);
  const values = () => Object.fromEntries(plan.trigger.inputs.map((i) => [i.name, shown(i)]));
  const writes = verification?.effects.write ?? [];
  const label = (e: string) =>
    e.startsWith('emplacement:')
      ? `dépôts et déplacements dans « ${plan.locations.find((l) => `emplacement:${l.id}` === e)?.label ?? e} »`
      : e.startsWith('operation:')
        ? `modification par le service « ${e.slice('operation:'.length)} » (non faite en simulation)`
        : e;
  return (
    <div className="lanceur">
      {plan.trigger.inputs.map((i) => (
        <label className="champ" key={i.name}>
          <span>
            {i.label}
            {i.required ? ' *' : ''}
          </span>
          {i.type === 'boolean' ? (
            <select value={shown(i) === undefined ? '' : String(shown(i))} onChange={(e) => setInputs({ ...inputs, [i.name]: e.target.value === '' ? undefined : e.target.value === 'true' })}>
              <option value="">—</option>
              <option value="true">Oui</option>
              <option value="false">Non</option>
            </select>
          ) : (
            <input type={i.type === 'number' ? 'number' : 'text'} value={String(shown(i) ?? '')} onChange={(e) => setInputs({ ...inputs, [i.name]: e.target.value })} />
          )}
          {i.default !== undefined && (
            <span className="indication aide">Par défaut : {i.type === 'boolean' ? (i.default ? 'Oui' : 'Non') : String(i.default)} (utilisée si le champ est vide)</span>
          )}
        </label>
      ))}
      {disabled && <div className="message attention">{disabled}</div>}
      {connections.length > 0 && (
        <div className="connexions-wf">
          <div className="etiquette">Connexions nécessaires</div>
          {connections.map((c) => (
            <div key={c.connector} className={`acces-ligne${!c.connected && c.available ? ' a-faire' : ''}`}>
              <span className={`badge ${c.connected ? 'info' : 'warning'}`}>Connexion</span>
              <span className="acces-libelle">Votre compte « {c.name} »</span>
              <span className={`acces-etat ${c.connected ? 'granted' : 'prompt'}`}>
                {c.connected ? 'connecté' : c.available ? 'à faire avant de lancer' : `indisponible : ${c.reason}`}
                <span className="aide">
                  {' · '}
                  {[c.direct ? 'appels de services du workflow' : '', c.agents.length ? `agent ${c.agents.map((n) => `« ${n} »`).join(', ')}` : ''].filter(Boolean).join(' et ')}
                </span>
              </span>
              {!c.connected && c.available && (
                <span className="acces-actions">
                  <button className="btn petit" onClick={() => void connect(c.connector)}>Se connecter</button>
                </span>
              )}
            </div>
          ))}
          {problem && <div className="message erreur">{problem}</div>}
        </div>
      )}
      <LimitsNotice budget={budget} ownLimits={ownLimits} lastRun={lastRun} />
      <div className="lanceur-boutons">
        {running ? (
          <button className="btn danger" onClick={onCancel}>
            <IconSquare /> Arrêter
          </button>
        ) : (
          <>
            <button className="btn" disabled={Boolean(blocked)} onClick={() => onRun('simulation', values())} title={blocked ?? "Lit pour de vrai, mais ne dépose et ne déplace rien"}>
              <IconPlay /> Tester (simulation)
            </button>
            <button className="btn secondaire" disabled={Boolean(blocked)} title={blocked ?? undefined} onClick={() => setConfirming(true)}>
              Exécuter pour de vrai…
            </button>
          </>
        )}
      </div>
      {confirming && (
        <div className="message attention">
          <strong>Exécution réelle.</strong> {writes.length ? `Elle fera : ${writes.map(label).join(', ')}.` : 'Ce workflow ne modifie rien.'} Rien n’est jamais écrasé ni supprimé.
          <div className="lanceur-boutons">
            <button
              className="btn"
              onClick={() => {
                setConfirming(false);
                onRun('real', values());
              }}
            >
              Confirmer et exécuter
            </button>
            <button className="btn secondaire" onClick={() => setConfirming(false)}>Annuler</button>
          </div>
        </div>
      )}
    </div>
  );
}

interface WorkflowConnection {
  connector: string;
  name: string;
  connected: boolean;
  available: boolean;
  reason: string | null;
  direct: boolean;
  agents: string[];
}

/** Connexions personnelles du plan affiché (services du workflow et de ses agents), relues quand il change. */
function useConnections(plan: Plan) {
  const [connections, setConnections] = useState<WorkflowConnection[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const key = JSON.stringify(plan.steps);
  const load = useCallback(
    () => api<WorkflowConnection[]>('/api/workflows/connections', { body: { plan } }).then(setConnections, () => undefined),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key],
  );
  useEffect(() => {
    const t = window.setTimeout(() => void load(), 300);
    return () => window.clearTimeout(t);
  }, [load]);
  const connect = async (id: string) => {
    setProblem(null);
    try {
      const r = await openConnection(id);
      await load();
      if (!r.ok && r.message) setProblem(r.message);
    } catch (e) {
      setProblem((e as Error).message);
    }
  };
  return { connections, connect, problem };
}

/** Bilan d'une exécution : statut, message, résultats affichés. */
export function RunResult({ run, onFocusStep, onAskAssistant }: { run: RunDetail; onFocusStep: (id: string) => void; /** Exécution en échec : la faire analyser par l'assistant. */ onAskAssistant?: () => void }) {
  return (
    <div className="bilan-exec">
      <div className="paire">
        <RunBadge status={run.status} />
        <span className="badge">{run.mode === 'simulation' ? 'simulation' : 'réelle'}</span>
        <span className="aide">
          v{run.version} · {formatDate(run.startedAt)} · {run.stepCount} étape(s){run.durationMs !== null ? ` · ${duration(run.durationMs)}` : ''}
          {run.agentCalls ? ` · ${run.agentCalls} demande${run.agentCalls > 1 ? 's' : ''} à des agents IA` : ''}
        </span>
      </div>
      {run.message && (
        <div className={`message ${run.status === 'success' ? 'info' : 'erreur'}`}>
          {run.failedStep && (
            <button className="btn lien" onClick={() => onFocusStep(run.failedStep!)}>
              Étape {run.failedStep} :
            </button>
          )}{' '}
          {run.message}
        </div>
      )}
      {onAskAssistant && run.status !== 'success' && run.status !== 'running' && (
        <div className="actions">
          <button className="btn secondaire petit" onClick={onAskAssistant}>Faire analyser l’erreur par l’assistant</button>
          <span className="aide">Il lit le journal de l’exécution, explique la cause et propose une correction à valider.</span>
        </div>
      )}
      {run.outputs.map((o, i) => (
        <div className="resultat-exec" key={i}>
          <div className="aide">{o.label}</div>
          <ValueView value={o.value} />
        </div>
      ))}
      {run.status === 'success' && !run.outputs.length && <p className="aide">Aucun résultat affiché (ajoutez une carte « Afficher un résultat »).</p>}
      {run.agentCostUsd !== undefined && run.agentCostUsd !== null && (
        <p className="aide">
          <IconSparkles /> Agents IA sollicités : {formatUsd(run.agentCostUsd)} d’IA consommée{run.mode === 'simulation' ? ' (comptée même en simulation : l’agent répond vraiment)' : ''}, déduite du bilan.
        </p>
      )}
      {run.aiEquivalent && (
        <p className="aide economie-exec">
          <IconLeaf />{' '}
          {run.aiEquivalent.counted ? 'Sans IA : ' : 'En réel, cette exécution éviterait '}≈ {formatTokens(run.aiEquivalent.measure.tokens)} Tokens
          {run.aiEquivalent.measure.costUsd !== null && ` · ${formatUsd(run.aiEquivalent.measure.costUsd)}`} · {formatCo2(run.aiEquivalent.measure.co2g)} CO2e
          {run.aiEquivalent.counted ? ' évités, ajoutés au bilan du workflow.' : ' (une simulation ne compte pas dans le bilan).'}
        </p>
      )}
    </div>
  );
}

/** Passages d'une étape dans une exécution, avec navigation entre les itérations des boucles. */
export function StepRuns({ runs }: { runs: RunStep[] }) {
  const [i, setI] = useState(0);
  if (!runs.length) return <p className="aide">Cette étape ne s’est pas exécutée lors de cette exécution.</p>;
  const k = Math.min(i, runs.length - 1);
  const r = runs[k];
  return (
    <div className="passages">
      {runs.length > 1 && (
        <div className="paire">
          <button className="btn lien" disabled={k === 0} onClick={() => setI(k - 1)}>‹</button>
          <span>
            Passage {k + 1} / {runs.length}
            {r.iteration.length ? ` · élément ${r.iteration.map((n) => n + 1).join(' › ')}` : ''}
          </span>
          <button className="btn lien" disabled={k === runs.length - 1} onClick={() => setI(k + 1)}>›</button>
          {runs.some((x) => x.status !== 'success') && (
            <button className="btn lien" onClick={() => setI(runs.findIndex((x, j) => x.status !== 'success' && j > k) >= 0 ? runs.findIndex((x, j) => x.status !== 'success' && j > k) : runs.findIndex((x) => x.status !== 'success'))}>
              {runs.some((x) => x.status === 'failure') ? 'aller à l’échec' : `erreur contournée suivante (${runs.filter((x) => x.status === 'recovered').length})`}
            </button>
          )}
        </div>
      )}
      <div className="paire">
        <span className={`badge ${STEP_BADGE[r.status].cls}`}>{STEP_BADGE[r.status].label}</span>
        <span className="aide">{duration(r.durationMs)}</span>
      </div>
      {r.error && <div className={`message ${r.status === 'recovered' ? 'attention' : 'erreur'}`}>{r.error}</div>}
      {r.input !== null && r.input !== undefined && (
        <details>
          <summary>Entrée</summary>
          <ValueView value={r.input} />
        </details>
      )}
      <div className="aide">Résultat</div>
      <ValueView value={r.output} />
    </div>
  );
}

const STEP_BADGE = {
  success: { cls: 'exec-ok', label: 'réussie' },
  failure: { cls: 'exec-ko', label: 'en échec' },
  recovered: { cls: 'warning', label: 'erreur contournée' },
} as const;

const ORIGIN_LABEL: Record<string, string> = { schedule: 'planifiée', files: 'arrivée de fichiers', api: 'Rundeck' };

export function RunHistory({ runs, current, onOpen }: { runs: RunSummary[]; current: number | null; onOpen: (id: number) => void }) {
  if (!runs.length) return <p className="aide">Aucune exécution pour l’instant.</p>;
  return (
    <ul className="versions">
      {runs.map((r) => (
        <li key={r.id} className={r.id === current ? 'affichee' : ''} onClick={() => onOpen(r.id)} style={{ cursor: 'pointer' }}>
          <div className="paire">
            <RunBadge status={r.status} />
            <span className="badge">{r.mode === 'simulation' ? 'simulation' : 'réelle'}</span>
            {r.origin && r.origin !== 'manual' && <span className="badge info">{ORIGIN_LABEL[r.origin]}</span>}
            <span className="aide">v{r.version}</span>
            <span className="espace" />
            <span className="aide">{formatDate(r.startedAt)}</span>
          </div>
          {r.message && <div className="aide">{preview(r.message, 140)}</div>}
        </li>
      ))}
    </ul>
  );
}
