import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api } from '../../api.ts';
import { ErrorMsg, formatDate, Spinner } from '../../components.tsx';
import { FileRootsTab } from './FileRootsTab.tsx';

interface Settings {
  enabled: boolean;
  maxSteps: number;
  maxDepth: number;
  limits: {
    timeoutMs: number;
    memoryMb: number;
    maxIterations: number;
    maxStepExecutions: number;
    maxConnectorCalls: number;
    maxAgentCalls: number;
    maxAgentDocuments?: number;
    maxListKb?: number;
    maxValueKb: number;
    maxRows: number;
  };
  files: { maxReadMb: number; maxWriteMb: number; maxListEntries: number };
  concurrentPerUser: number;
  concurrentTotal: number;
  previewKb: number;
  retentionDays: number;
  scheduling?: { enabled: boolean; maxConcurrent: number };
}
interface Quota {
  id: string;
  name: string;
  status: string;
  perUserPerDay: number;
  perUserPerMinute: number;
}
interface Payload {
  settings: Settings;
  defaults: Settings;
  version: number;
  author: string | null;
  created_at: string | null;
  versions: { version: number; comment: string | null; author: string | null; created_at: string }[];
  quotas: Quota[];
}

/** Champ numérique : la valeur affichée peut être convertie (minutes ↔ millisecondes). */
function Num({
  label,
  hint,
  value,
  onChange,
  unit,
}: {
  label: string;
  hint?: string;
  value: number;
  onChange: (n: number) => void;
  unit?: string;
}) {
  return (
    <label className="champ">
      {label}
      <span className="paire">
        <input type="text" inputMode="numeric" value={Number.isFinite(value) ? String(value) : ''} onChange={(e) => onChange(Number(e.target.value.replace(/\s/g, '').replace(',', '.')))} />
        {unit && <span className="aide">{unit}</span>}
      </span>
      {hint && <span className="aide">{hint}</span>}
    </label>
  );
}

/**
 * Onglet « Workflows » : interrupteur général, plafonds d'une exécution (chaque workflow peut se donner des limites
 * plus basses), simultanéité, conservation, puis les dossiers ouverts aux workflows.
 */
export function WorkflowsAdminTab() {
  const [data, setData] = useState<Payload | null>(null);
  const [s, setS] = useState<Settings | null>(null);
  const [comment, setComment] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(() => {
    api<Payload>('/api/admin/workflow-settings').then(
      (d) => {
        setData(d);
        setS(d.settings);
      },
      (e: Error) => setError(e.message),
    );
  }, []);
  useEffect(load, [load]);

  if (!s || !data) return error ? <ErrorMsg error={error} /> : <Spinner text="Chargement…" />;
  const lim = (patch: Partial<Settings['limits']>) => setS({ ...s, limits: { ...s.limits, ...patch } });
  const files = (patch: Partial<Settings['files']>) => setS({ ...s, files: { ...s.files, ...patch } });
  const minutes = Math.round((s.limits.timeoutMs / 60_000) * 10) / 10;

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setInfo(null);
    setSaving(true);
    try {
      const r = await api<{ version: number }>('/api/admin/workflow-settings', { method: 'PUT', body: { settings: s, comment: comment || undefined } });
      setInfo(`Réglages enregistrés (version ${r.version}). Ils s'appliquent aux prochaines exécutions.`);
      setComment('');
      load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  // Quotas des connecteurs : un workflow ne peut pas dépasser ce qui reste du quota journalier de l'agent.
  const tight = data.quotas.filter((q) => q.perUserPerDay < s.limits.maxConnectorCalls || (s.limits.maxConnectorCalls / q.perUserPerMinute) * 60_000 > s.limits.timeoutMs);

  return (
    <div>
      <ErrorMsg error={error} />
      {info && <div className="message ok">{info}</div>}
      <form className="carte" onSubmit={save}>
        <h3 style={{ marginTop: 0 }}>Réglages des workflows</h3>
        <p className="aide">
          Version {data.version || 'initiale (config/app.yaml)'}
          {data.author ? `, par ${data.author}` : ''}
          {data.created_at ? ` le ${new Date(`${data.created_at}Z`).toLocaleString('fr-FR')}` : ''}. Chaque enregistrement crée une version, tracée dans le journal.
        </p>
        <label className="interrupteur">
          <input type="checkbox" checked={s.enabled} onChange={(e) => setS({ ...s, enabled: e.target.checked })} /> Exécution des workflows ouverte
        </label>
        {!s.enabled && <div className="message attention">Aucun workflow ne s'exécutera ; la conception reste possible.</div>}

        <h4>Plafonds d'une exécution</h4>
        <p className="aide">
          Ce sont des maximums : chaque workflow peut se donner des limites plus basses (onglet « Réglages » du workflow), et l'assistant IA en propose à la
          création. Un plafond protège la Forge d'une exécution qui s'emballe.
        </p>
        <div className="deux-colonnes">
          <Num label="Durée maximale" unit="minutes" value={minutes} onChange={(n) => lim({ timeoutMs: Math.round(n * 60_000) })} hint="Au-delà, l'exécution est arrêtée." />
          <Num
            label="Appels de connecteurs"
            unit="par exécution"
            value={s.limits.maxConnectorCalls}
            onChange={(n) => lim({ maxConnectorCalls: n })}
            hint="Et jamais plus que ce qui reste du quota journalier de chaque connecteur appelé."
          />
          <Num
            label="Demandes à des agents IA"
            unit="par exécution"
            value={s.limits.maxAgentCalls ?? 100}
            onChange={(n) => lim({ maxAgentCalls: n })}
            hint="Étapes « Confier à un agent IA » : chacune coûte de l'IA. Et jamais au-delà du plafond du jour des agents (Studio)."
          />
          <Num label="Éléments par boucle" value={s.limits.maxIterations} onChange={(n) => lim({ maxIterations: n })} />
          <Num label="Étapes exécutées" unit="par exécution, boucles comprises" value={s.limits.maxStepExecutions} onChange={(n) => lim({ maxStepExecutions: n })} />
          <Num label="Lignes d'une liste" unit="lignes" value={s.limits.maxRows} onChange={(n) => lim({ maxRows: n })} hint="Liste traitée ou récupérée par une boucle." />
          <Num label="Taille d'une valeur" unit="Ko" value={s.limits.maxValueKb} onChange={(n) => lim({ maxValueKb: n })} hint="Valeur retenue ou affichée." />
          <Num
            label="Taille d'une liste cumulée"
            unit="Ko"
            value={s.limits.maxListKb ?? 51200}
            onChange={(n) => lim({ maxListKb: n })}
            hint="Carte « Ajouter à une liste » (en mémoire). Au-delà, l'exécution s'arrête : « Ajouter à un fichier » convient aux gros volumes."
          />
          <Num
            label="Fichiers confiés à un agent"
            unit="par demande"
            value={s.limits.maxAgentDocuments ?? 20}
            onChange={(n) => lim({ maxAgentDocuments: n })}
            hint="Documents d'une liste confiés en une demande (100 au plus, 50 Mo en tout). Au-delà : « Découper en paquets »."
          />
          <Num label="Mémoire du processus" unit="Mo" value={s.limits.memoryMb} onChange={(n) => lim({ memoryMb: n })} />
        </div>

        {data.quotas.length > 0 && (
          <>
            <h4>Quotas des connecteurs</h4>
            <p className="aide">
              Fixés sur chaque fiche de connecteur (onglet « Connecteurs ») : une exécution s'arrête quand le quota journalier de l'agent est atteint, et ses
              appels sont cadencés au rythme permis par minute.
            </p>
            <div className="tableau"><table>
              <thead>
                <tr>
                  <th>Connecteur</th>
                  <th>Par jour et par agent</th>
                  <th>Par minute</th>
                  <th>Durée minimale pour {s.limits.maxConnectorCalls} appels</th>
                </tr>
              </thead>
              <tbody>
                {data.quotas.map((q) => {
                  const calls = Math.min(q.perUserPerDay, s.limits.maxConnectorCalls);
                  const need = Math.ceil(calls / q.perUserPerMinute);
                  return (
                    <tr key={q.id}>
                      <td>{q.name}</td>
                      <td>{q.perUserPerDay}{q.perUserPerDay < s.limits.maxConnectorCalls ? ' (sous le plafond)' : ''}</td>
                      <td>{q.perUserPerMinute}</td>
                      <td>{need} min{need > minutes ? ' (plus que la durée maximale)' : ''}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table></div>
            {tight.length > 0 && (
              <div className="message attention">
                Pour {tight.map((q) => `« ${q.name} »`).join(', ')}, le quota de la fiche limite une exécution avant les plafonds ci-dessus. C'est voulu si le
                fournisseur l'impose ; sinon, relevez le quota sur la fiche du connecteur.
              </div>
            )}
          </>
        )}

        <h4>Plans</h4>
        <div className="deux-colonnes">
          <Num label="Étapes au plus dans un plan" value={s.maxSteps} onChange={(n) => setS({ ...s, maxSteps: n })} />
          <Num label="Niveaux d'imbrication" value={s.maxDepth} onChange={(n) => setS({ ...s, maxDepth: n })} hint="Boucles et conditions imbriquées." />
        </div>

        <h4>Fichiers</h4>
        <div className="deux-colonnes">
          <Num label="Taille d'un fichier lu" unit="Mo" value={s.files.maxReadMb} onChange={(n) => files({ maxReadMb: n })} />
          <Num label="Taille d'un fichier déposé" unit="Mo" value={s.files.maxWriteMb} onChange={(n) => files({ maxWriteMb: n })} />
          <Num label="Fichiers dans une liste" value={s.files.maxListEntries} onChange={(n) => files({ maxListEntries: n })} />
        </div>

        <h4>Simultanéité et historique</h4>
        <div className="deux-colonnes">
          <Num label="Exécutions simultanées par agent" value={s.concurrentPerUser} onChange={(n) => setS({ ...s, concurrentPerUser: n })} />
          <Num
            label="Exécutions simultanées pour la Forge"
            value={s.concurrentTotal}
            onChange={(n) => setS({ ...s, concurrentTotal: n })}
            hint="Chacune occupe un processus pendant toute sa durée."
          />
          <Num label="Conservation de l'historique" unit="jours" value={s.retentionDays} onChange={(n) => setS({ ...s, retentionDays: n })} />
          <Num label="Aperçu gardé par étape" unit="Ko" value={s.previewKb} onChange={(n) => setS({ ...s, previewKb: n })} />
        </div>

        <h4>Planifications et déclenchements (orchestrateur, Rundeck)</h4>
        <label className="interrupteur">
          <input
            type="checkbox"
            checked={s.scheduling?.enabled ?? true}
            onChange={(e) => setS({ ...s, scheduling: { maxConcurrent: 2, ...s.scheduling, enabled: e.target.checked } })}
          />{' '}
          Lancements automatiques ouverts
        </label>
        {s.scheduling?.enabled === false && (
          <div className="message attention">Aucun workflow planifié ni appelé par Rundeck ne sera lancé ; les lancements à la main restent possibles.</div>
        )}
        <div className="deux-colonnes">
          <Num
            label="Lancements automatiques simultanés"
            value={s.scheduling?.maxConcurrent ?? 2}
            onChange={(n) => setS({ ...s, scheduling: { enabled: true, ...s.scheduling, maxConcurrent: n } })}
            hint="Au-delà, le lancement est sauté et noté."
          />
        </div>

        <label className="champ">
          Commentaire (facultatif)
          <input type="text" value={comment} maxLength={300} onChange={(e) => setComment(e.target.value)} placeholder="Ex. : durée relevée pour les traitements de fin de mois" />
        </label>
        <div className="actions">
          <button className="btn" type="submit" disabled={saving}>{saving ? 'Enregistrement…' : 'Enregistrer'}</button>
          <button className="btn secondaire" type="button" onClick={() => setS(data.settings)}>Annuler les modifications</button>
          <button className="btn secondaire" type="button" onClick={() => setS(data.defaults)} title="Valeurs proposées par la Forge (à enregistrer ensuite)">
            Valeurs par défaut
          </button>
        </div>
        {data.versions.length > 0 && (
          <details>
            <summary>Versions précédentes ({data.versions.length})</summary>
            <ul className="versions">
              {data.versions.map((v) => (
                <li key={v.version}>
                  v{v.version} · {v.author ?? '—'} · {new Date(`${v.created_at}Z`).toLocaleString('fr-FR')}
                  {v.comment ? ` — ${v.comment}` : ''}
                </li>
              ))}
            </ul>
          </details>
        )}
      </form>

      <h3>Workflows planifiés</h3>
      <SchedulesList />

      <h3>Dossiers ouverts aux workflows</h3>
      <FileRootsTab />
    </div>
  );
}

interface ScheduleItem {
  workflowId: string;
  name: string;
  owner: string;
  text: string;
  status: 'active' | 'paused';
  definition: { type: string };
  pauseReason: string | null;
  nextAt: string | null;
  lastAt: string | null;
  lastStatus: string | null;
  failures: number;
  token: { createdAt: string } | null;
}

/** Toutes les planifications de la Forge (orchestrateur) et les jetons Rundeck. */
function SchedulesList() {
  const [items, setItems] = useState<ScheduleItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<{ schedules: ScheduleItem[] }>('/api/admin/workflow-schedules').then((r) => setItems(r.schedules), (e) => setError(e.message));
  }, []);
  if (error) return <ErrorMsg error={error} />;
  if (!items) return <Spinner text="Chargement…" />;
  if (!items.length) return <p className="aide">Aucun workflow planifié ni appelé de l’extérieur.</p>;
  return (
    <div className="tableau" style={{ maxHeight: 'none' }}>
      <table>
        <thead>
          <tr>
            <th>Workflow</th>
            <th>Propriétaire</th>
            <th>Lancement</th>
            <th>État</th>
            <th>Prochain</th>
            <th>Dernier</th>
            <th>Rundeck</th>
          </tr>
        </thead>
        <tbody>
          {items.map((i) => {
            const external = i.definition.type === 'external';
            return (
              <tr key={i.workflowId}>
                <td>
                  <a href={`/workflows/${i.workflowId}`}>{i.name}</a>
                </td>
                <td>{i.owner}</td>
                <td>{external ? '—' : i.text}</td>
                <td>
                  {external ? '—' : <span className={`badge ${i.status === 'active' ? 'published' : 'warning'}`}>{i.status === 'active' ? 'Active' : 'En pause'}</span>}
                  {i.pauseReason && <div className="aide">{i.pauseReason}</div>}
                </td>
                <td>{formatDate(i.nextAt)}</td>
                <td>
                  {formatDate(i.lastAt)}
                  {i.lastStatus && (
                    <div className="aide">
                      {i.lastStatus}
                      {i.failures ? ` · ${i.failures} échec(s) de suite` : ''}
                    </div>
                  )}
                </td>
                <td>{i.token ? `jeton du ${formatDate(i.token.createdAt)}` : '—'}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
