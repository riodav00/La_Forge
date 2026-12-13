import { useEffect, useState } from 'react';
import { api } from '../../api.ts';
import { ErrorMsg, formatCo2, formatTokens, formatUsd, Spinner, STATUS_LABEL } from '../../components.tsx';
import type { Measure } from '../../api.ts';

interface Dashboard {
  sessions: { status: string; n: number }[];
  tools: { status: string; n: number }[];
  totals: Record<string, number>;
  ruleFailures: { rule_id: string; severity: string; total: number; fails: number }[];
  rescanFailures: { rule_id: string; fails: number }[];
  byDay: { day: string; n: number }[];
  usage: { consumption: Measure & { calls: number }; uses: number; workflowRuns?: number; avoided: Measure; saved: Measure };
}

interface Overview {
  modules: { enabled: { id: string; name: string; version: string }[]; disabled: { id: string; name: string }[]; errors: { dir: string; error: string }[] };
  llm: { provider: string; type: string; model: string; endpoint?: string; keyConfigured: boolean };
  policyVersion: number;
  depsVersion: number;
}

const SESSION_LABEL: Record<string, string> = {
  analyzing: 'Analyse en cours',
  questions: 'En attente de réponses',
  plan: 'En attente de validation',
  refused: 'Refusées au cadrage',
  generating: 'En fabrication',
  ready: 'Prêtes à publier',
  failed: 'Refusées par les contrôles',
  published: 'Publiées',
  abandoned: 'Abandonnées',
  error: 'Erreur technique',
};

export function DashboardTab() {
  const [d, setD] = useState<Dashboard | null>(null);
  const [o, setO] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<Dashboard>('/api/admin/dashboard').then(setD, (e) => setError(e.message));
    api<Overview>('/api/admin/overview').then(setO, (e) => setError(e.message));
  }, []);
  if (!d || !o) return error ? <ErrorMsg error={error} /> : <Spinner text="Chargement…" />;
  const t = d.totals;
  return (
    <div>
      <div className="tuiles">
        <Tile value={t.sessions} label="Demandes de génération" />
        <Tile value={t.published} label="Outils publiés" />
        <Tile value={t.refused} label="Demandes refusées" />
        <Tile value={t.attempts} label="Essais de génération" />
        <Tile value={t.firstAttempts ? `${Math.round((t.firstTimeRight / t.firstAttempts) * 100)} %` : '–'} label="Conformes du premier coup" />
        <Tile value={`${t.llmCalls} / ${t.llmErrors}`} label="Appels LLM / erreurs" />
      </div>

      <h3>Consommation de l'IA et économies (tous utilisateurs)</h3>
      <div className="tuiles">
        <Tile value={formatUsd(d.usage.consumption.costUsd)} label={`IA consommée · ${formatTokens(d.usage.consumption.tokens)} Tokens`} />
        <Tile value={d.usage.uses} label="Utilisations d'outils sans IA" />
        <Tile value={d.usage.workflowRuns ?? 0} label="Exécutions de workflows sans IA" />
        <Tile value={formatUsd(d.usage.avoided.costUsd)} label={`IA évitée · ${formatTokens(d.usage.avoided.tokens)} Tokens`} />
        <Tile value={formatUsd(d.usage.saved.costUsd)} label={`Bilan net · ${formatCo2(d.usage.avoided.co2g)} CO2e évités`} />
      </div>

      <div className="deux-colonnes" style={{ marginTop: 16 }}>
        <div className="carte">
          <h3 style={{ marginTop: 0 }}>Demandes par statut</h3>
          <table><tbody>{d.sessions.map((s) => <tr key={s.status}><td>{SESSION_LABEL[s.status] ?? s.status}</td><td>{s.n}</td></tr>)}</tbody></table>
          <h3>Catalogue</h3>
          <table><tbody>{d.tools.map((s) => <tr key={s.status}><td>{STATUS_LABEL[s.status] ?? s.status}</td><td>{s.n}</td></tr>)}</tbody></table>
        </div>
        <div className="carte">
          <h3 style={{ marginTop: 0 }}>Configuration active</h3>
          <table>
            <tbody>
              <tr><td>Fournisseur LLM</td><td>{o.llm.provider} ({o.llm.type}) · {o.llm.model}{!o.llm.keyConfigured && <span className="badge blocking"> clé absente</span>}</td></tr>
              <tr><td>Politique de contrôle</td><td>version {o.policyVersion}</td></tr>
              <tr><td>Liste blanche</td><td>version {o.depsVersion}</td></tr>
              <tr><td>Modules actifs</td><td>{o.modules.enabled.map((m) => `${m.name} (${m.version})`).join(', ')}</td></tr>
              <tr><td>Modules inactifs</td><td>{o.modules.disabled.map((m) => m.name).join(', ') || '—'}</td></tr>
              {o.modules.errors.length > 0 && <tr><td>Erreurs de chargement</td><td>{o.modules.errors.map((e) => `${e.dir} : ${e.error}`).join(' ; ')}</td></tr>}
            </tbody>
          </table>
        </div>
      </div>

      <div className="carte">
        <h3 style={{ marginTop: 0 }}>Taux d'échec par règle (générations)</h3>
        {d.ruleFailures.length === 0 ? <p className="aide">Aucune donnée pour le moment.</p> : (
          <table>
            <thead><tr><th>Règle</th><th>Sévérité</th><th>Échecs / contrôles</th><th style={{ width: '35%' }}>Taux</th></tr></thead>
            <tbody>
              {d.ruleFailures.map((r) => (
                <tr key={`${r.rule_id}-${r.severity}`}>
                  <td className="mono">{r.rule_id}</td>
                  <td><span className={`badge ${r.severity}`}>{r.severity === 'blocking' ? 'bloquant' : 'avertissement'}</span></td>
                  <td>{r.fails} / {r.total}</td>
                  <td><div className="barre"><span style={{ width: `${(r.fails / Math.max(1, r.total)) * 100}%` }} /></div></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {d.rescanFailures.length > 0 && (
          <>
            <h3>Échecs lors des rescans</h3>
            <table><tbody>{d.rescanFailures.map((r) => <tr key={r.rule_id}><td className="mono">{r.rule_id}</td><td>{r.fails}</td></tr>)}</tbody></table>
          </>
        )}
      </div>
    </div>
  );
}

function Tile({ value, label }: { value: number | string; label: string }) {
  return (
    <div className="tuile">
      <div className="valeur">{value}</div>
      <div className="libelle">{label}</div>
    </div>
  );
}
