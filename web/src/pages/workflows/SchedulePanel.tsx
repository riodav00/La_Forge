import { useCallback, useEffect, useState } from 'react';
import { api } from '../../api.ts';
import { ErrorMsg, formatDate } from '../../components.tsx';
import type { Plan } from './model.ts';

type InputValue = string | number | boolean;
type Definition =
  | { type: 'cron'; cron: string; inputs: Record<string, InputValue> }
  | {
      type: 'files';
      location: string;
      pattern: string;
      everyMinutes: number;
      inputs: Record<string, InputValue>;
    }
  | { type: 'external' };

export interface ScheduleView {
  definition: Definition;
  text: string;
  status: 'active' | 'paused';
  pauseReason: string | null;
  nextAt: string | null;
  lastAt: string | null;
  lastStatus: string | null;
  lastRunId: number | null;
  failures: number;
  skipped: number;
  token: { createdAt: string } | null;
}
interface State {
  schedule: ScheduleView | null;
  readiness: { ok: boolean; reasons: string[] };
}

const LAST_STATUS: Record<string, string> = {
  running: 'en cours',
  success: 'réussie',
  failure: 'en échec',
  cancelled: 'arrêtée',
  skipped: 'sautée (exécution précédente encore en cours)',
  error: 'lancement impossible',
};

/** Préréglages simples : traduits en expression cron (celle que Rundeck reprend). */
type Preset = 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'hourly' | 'every' | 'custom';
const WEEKDAYS = ['dimanche', 'lundi', 'mardi', 'mercredi', 'jeudi', 'vendredi', 'samedi'];

interface CronForm {
  preset: Preset;
  time: string;
  weekday: number;
  monthday: number;
  minutes: number;
  custom: string;
}

function toCron(f: CronForm): string {
  const [h, m] = f.time.split(':').map((x) => Number(x) || 0);
  switch (f.preset) {
    case 'daily':
      return `${m} ${h} * * *`;
    case 'weekdays':
      return `${m} ${h} * * 1-5`;
    case 'weekly':
      return `${m} ${h} * * ${f.weekday}`;
    case 'monthly':
      return `${m} ${h} ${f.monthday} * *`;
    case 'hourly':
      return `${m} * * * *`;
    case 'every':
      return `*/${f.minutes} * * * *`;
    default:
      return f.custom.trim();
  }
}

/** Relit une expression en préréglage quand c'est possible (sinon : personnalisé). */
function fromCron(cron: string): CronForm {
  const base: CronForm = {
    preset: 'custom',
    time: '02:00',
    weekday: 1,
    monthday: 1,
    minutes: 15,
    custom: cron,
  };
  const p = cron.trim().split(/\s+/);
  if (p.length !== 5) return base;
  const [mi, h, d, mo, wd] = p;
  const num = (s: string) => /^\d+$/.test(s);
  const time = num(mi) && num(h) ? `${h.padStart(2, '0')}:${mi.padStart(2, '0')}` : base.time;
  if (mo !== '*') return base;
  if (num(mi) && num(h) && d === '*' && wd === '*') return { ...base, preset: 'daily', time };
  if (num(mi) && num(h) && d === '*' && wd === '1-5') return { ...base, preset: 'weekdays', time };
  if (num(mi) && num(h) && d === '*' && num(wd)) return { ...base, preset: 'weekly', time, weekday: Number(wd) % 7 };
  if (num(mi) && num(h) && num(d) && wd === '*') return { ...base, preset: 'monthly', time, monthday: Number(d) };
  if (num(mi) && h === '*' && d === '*' && wd === '*') return { ...base, preset: 'hourly', time: `00:${mi.padStart(2, '0')}` };
  const every = /^\*\/(\d+)$/.exec(mi);
  if (every && h === '*' && d === '*' && wd === '*') return { ...base, preset: 'every', minutes: Number(every[1]) };
  return base;
}

/**
 * Planification d'un workflow par le petit orchestrateur de la Forge (à heure fixe ou à l'arrivée de fichiers), et
 * jeton d'appel pour Rundeck. Porte sur la version enregistrée en vigueur.
 */
export function SchedulePanel({
  workflowId,
  plan,
  editable,
  dirty,
  onLaunched,
}: {
  workflowId: string;
  plan: Plan;
  editable: boolean;
  dirty: boolean;
  onLaunched: (runId: number) => void;
}) {
  const [state, setState] = useState<State | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [kind, setKind] = useState<'cron' | 'files'>('cron');
  const [cron, setCron] = useState<CronForm>(fromCron('0 2 * * *'));
  const readable = plan.locations.filter((l) => l.access !== 'write');
  const [files, setFiles] = useState({
    location: readable[0]?.id ?? '',
    pattern: '*',
    everyMinutes: 5,
  });
  const [inputs, setInputs] = useState<Record<string, InputValue>>({});

  const load = useCallback(async () => {
    try {
      setState(await api<State>(`/api/workflows/${workflowId}/schedule`));
    } catch (e) {
      setError((e as Error).message);
    }
  }, [workflowId]);
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 20_000);
    return () => clearInterval(t);
  }, [load]);

  const startEdit = () => {
    const d = state?.schedule?.definition;
    if (d?.type === 'cron') {
      setKind('cron');
      setCron(fromCron(d.cron));
      setInputs(d.inputs);
    } else if (d?.type === 'files') {
      setKind('files');
      setFiles({
        location: d.location,
        pattern: d.pattern,
        everyMinutes: d.everyMinutes,
      });
      setInputs(d.inputs);
    } else {
      const defaults: Record<string, InputValue> = {};
      for (const i of plan.trigger.inputs) if (i.default !== undefined) defaults[i.name] = i.default;
      setInputs(defaults);
    }
    setEditing(true);
    setInfo(null);
  };

  const call = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setInfo(null);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const save = () =>
    call(async () => {
      const own = Object.fromEntries(Object.entries(inputs).filter(([k, v]) => v !== '' && !(kind === 'files' && k === 'fichiers')));
      const body = kind === 'cron' ? { type: 'cron', cron: toCron(cron), inputs: own } : { type: 'files', ...files, inputs: own };
      setState(
        await api<State>(`/api/workflows/${workflowId}/schedule`, {
          method: 'PUT',
          body,
        }),
      );
      setEditing(false);
      setInfo('Planification enregistrée et active.');
    });

  const s = state?.schedule ?? null;
  const planned =
    s && s.definition.type !== 'external'
      ? (s as ScheduleView & {
          definition: Exclude<Definition, { type: 'external' }>;
        })
      : null;
  const ready = state?.readiness;
  const fileInput = plan.trigger.inputs.some((i) => i.name === 'fichiers');

  if (!state) return error ? <ErrorMsg error={error} /> : <p className="aide">Chargement…</p>;

  return (
    <div className="planification">
      <p className="aide">
        La Forge peut lancer ce workflow seule, à heure fixe ou à l’arrivée de fichiers : exécution réelle de la version enregistrée en vigueur, avec vos
        droits. Pour éprouver un traitement avant de le confier à Rundeck.
      </p>
      {dirty && <div className="message attention">Modifications non enregistrées : la planification lance la version enregistrée.</div>}
      {ready && !ready.ok && <div className="message attention">Avant de planifier : {ready.reasons.join(' ; ')}.</div>}
      <ErrorMsg error={error} />
      {info && <div className="message ok">{info}</div>}

      <h3>Lancement par la Forge</h3>
      {planned && !editing && (
        <div className="bloc-reglage">
          <div className="paire">
            <span className={`badge ${planned.status === 'active' ? 'published' : 'warning'}`}>{planned.status === 'active' ? 'Active' : 'En pause'}</span>
            <strong>{planned.text}</strong>
          </div>
          {planned.pauseReason && <div className="aide">Pause : {planned.pauseReason}</div>}
          {planned.nextAt && (
            <div className="aide">
              {planned.definition.type === 'files' ? 'Prochain regard' : 'Prochain lancement'} : {formatDate(planned.nextAt)}
            </div>
          )}
          {planned.lastAt && (
            <div className="aide">
              Dernier lancement : {formatDate(planned.lastAt)} — {LAST_STATUS[planned.lastStatus ?? ''] ?? planned.lastStatus}
              {planned.lastRunId && (
                <>
                  {' '}
                  (
                  <button type="button" className="btn lien petit" onClick={() => onLaunched(planned.lastRunId!)}>
                    exécution n° {planned.lastRunId}
                  </button>
                  )
                </>
              )}
            </div>
          )}
          {planned.failures > 0 && <div className="aide">Échecs de suite : {planned.failures} (pause automatique au 3ᵉ)</div>}
          {planned.skipped > 0 && <div className="aide">Lancements sautés : {planned.skipped}</div>}
          {Object.keys(planned.definition.inputs).length > 0 && (
            <div className="aide">
              Valeurs :{' '}
              {Object.entries(planned.definition.inputs)
                .map(([k, v]) => `${plan.trigger.inputs.find((i) => i.name === k)?.label ?? k} = ${String(v)}`)
                .join(' · ')}
            </div>
          )}
          {editable && (
            <div className="paire">
              <button type="button" className="btn secondaire petit" disabled={busy} onClick={startEdit}>
                Modifier
              </button>
              {planned.status === 'active' ? (
                <button
                  type="button"
                  className="btn secondaire petit"
                  disabled={busy}
                  onClick={() =>
                    call(async () => setState(await api<State>(`/api/workflows/${workflowId}/schedule/status`, { method: 'PUT', body: { status: 'paused' } })))
                  }
                >
                  Mettre en pause
                </button>
              ) : (
                <button
                  type="button"
                  className="btn secondaire petit"
                  disabled={busy || !ready?.ok}
                  onClick={() =>
                    call(async () => setState(await api<State>(`/api/workflows/${workflowId}/schedule/status`, { method: 'PUT', body: { status: 'active' } })))
                  }
                >
                  Reprendre
                </button>
              )}
              <button
                type="button"
                className="btn secondaire petit"
                disabled={busy || !ready?.ok}
                title="Exécution réelle immédiate, avec les valeurs de la planification"
                onClick={() =>
                  call(async () => {
                    const r = await api<{ runId?: number; skipped?: string }>(`/api/workflows/${workflowId}/schedule/run-now`, { method: 'POST' });
                    await load();
                    if (r.runId) onLaunched(r.runId);
                    else setInfo(`Lancement sauté : ${r.skipped}.`);
                  })
                }
              >
                Lancer maintenant
              </button>
              <span className="espace" />
              <button
                type="button"
                className="btn lien petit"
                disabled={busy}
                onClick={() =>
                  call(async () => {
                    if (!confirm('Retirer la planification ? Le workflow ne sera plus lancé par la Forge.')) return;
                    setState(await api<State>(`/api/workflows/${workflowId}/schedule`, { method: 'DELETE' }));
                  })
                }
              >
                Retirer
              </button>
            </div>
          )}
        </div>
      )}
      {!planned && !editing && (
        <>
          <p className="aide">Pas de planification dans la Forge.</p>
          {editable && (
            <button type="button" className="btn secondaire petit" disabled={!ready?.ok} onClick={startEdit}>
              Planifier
            </button>
          )}
        </>
      )}

      {editing && (
        <fieldset disabled={busy} className="bloc-reglage sans-cadre">
          <div className="paire">
            <label className="interrupteur">
              <input type="radio" checked={kind === 'cron'} onChange={() => setKind('cron')} /> À heure fixe
            </label>
            <label className="interrupteur">
              <input type="radio" checked={kind === 'files'} onChange={() => setKind('files')} /> À l’arrivée de fichiers
            </label>
          </div>
          {kind === 'cron' ? (
            <>
              <label className="champ">
                <span>Quand</span>
                <select
                  value={cron.preset}
                  onChange={(e) =>
                    setCron({
                      ...cron,
                      preset: e.target.value as Preset,
                      custom: cron.preset === 'custom' ? cron.custom : toCron(cron),
                    })
                  }
                >
                  <option value="daily">Chaque jour</option>
                  <option value="weekdays">Du lundi au vendredi</option>
                  <option value="weekly">Chaque semaine</option>
                  <option value="monthly">Chaque mois</option>
                  <option value="hourly">Chaque heure</option>
                  <option value="every">Toutes les N minutes</option>
                  <option value="custom">Expression cron (avancé)</option>
                </select>
              </label>
              {cron.preset === 'weekly' && (
                <label className="champ">
                  <span>Jour</span>
                  <select value={cron.weekday} onChange={(e) => setCron({ ...cron, weekday: Number(e.target.value) })}>
                    {[1, 2, 3, 4, 5, 6, 0].map((d) => (
                      <option key={d} value={d}>
                        {WEEKDAYS[d]}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {cron.preset === 'monthly' && (
                <label className="champ">
                  <span>Jour du mois</span>
                  <input
                    type="number"
                    min={1}
                    max={28}
                    value={cron.monthday}
                    onChange={(e) =>
                      setCron({
                        ...cron,
                        monthday: Math.min(28, Math.max(1, Number(e.target.value) || 1)),
                      })
                    }
                  />
                </label>
              )}
              {['daily', 'weekdays', 'weekly', 'monthly'].includes(cron.preset) && (
                <label className="champ">
                  <span>Heure</span>
                  <input type="time" value={cron.time} onChange={(e) => setCron({ ...cron, time: e.target.value })} />
                </label>
              )}
              {cron.preset === 'hourly' && (
                <label className="champ">
                  <span>À la minute</span>
                  <input
                    type="number"
                    min={0}
                    max={59}
                    value={Number(cron.time.split(':')[1])}
                    onChange={(e) =>
                      setCron({
                        ...cron,
                        time: `00:${String(Math.min(59, Math.max(0, Number(e.target.value) || 0))).padStart(2, '0')}`,
                      })
                    }
                  />
                </label>
              )}
              {cron.preset === 'every' && (
                <label className="champ">
                  <span>Toutes les</span>
                  <select value={cron.minutes} onChange={(e) => setCron({ ...cron, minutes: Number(e.target.value) })}>
                    {[5, 10, 15, 20, 30].map((n) => (
                      <option key={n} value={n}>
                        {n} minutes
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {cron.preset === 'custom' && (
                <label className="champ">
                  <span>Expression cron</span>
                  <input
                    type="text"
                    className="mono"
                    value={cron.custom}
                    maxLength={100}
                    placeholder="minute heure jour mois jour-semaine"
                    onChange={(e) => setCron({ ...cron, custom: e.target.value })}
                  />
                  <span className="indication aide">
                    5 champs, heure du serveur. Exemple : 30 6 * * 1-5 (6 h 30 en semaine). Au plus un lancement toutes les 5 minutes.
                  </span>
                </label>
              )}
              <p className="aide mono">cron : {toCron(cron)}</p>
            </>
          ) : (
            <>
              {!fileInput && (
                <div className="message attention">
                  Ajoutez d’abord au workflow une valeur demandée au lancement nommée « fichiers » (texte) : elle recevra la liste des nouveaux fichiers, un
                  chemin par ligne.
                </div>
              )}
              <label className="champ">
                <span>Emplacement regardé</span>
                <select value={files.location} onChange={(e) => setFiles({ ...files, location: e.target.value })}>
                  {readable.length === 0 && <option value="">— aucun emplacement lisible —</option>}
                  {readable.map((l) => (
                    <option key={l.id} value={l.id}>
                      {l.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="champ">
                <span>Fichiers concernés</span>
                <input type="text" value={files.pattern} maxLength={200} onChange={(e) => setFiles({ ...files, pattern: e.target.value })} />
                <span className="indication aide">
                  Motif, par exemple *.pdf ou facture_*.xlsx ; * pour tous. Les fichiers déjà présents à l’activation ne déclenchent rien.
                </span>
              </label>
              <label className="champ">
                <span>Regarder toutes les</span>
                <select value={files.everyMinutes} onChange={(e) => setFiles({ ...files, everyMinutes: Number(e.target.value) })}>
                  {[1, 5, 15, 30, 60, 240, 1440].map((n) => (
                    <option key={n} value={n}>
                      {n < 60 ? `${n} min` : n === 1440 ? '24 h' : `${n / 60} h`}
                    </option>
                  ))}
                </select>
              </label>
            </>
          )}
          {plan.trigger.inputs.filter((i) => !(kind === 'files' && i.name === 'fichiers')).length > 0 && <h4>Valeurs utilisées à chaque lancement</h4>}
          {plan.trigger.inputs
            .filter((i) => !(kind === 'files' && i.name === 'fichiers'))
            .map((i) => (
              <label className="champ" key={i.name}>
                <span>
                  {i.label}
                  {i.required ? ' *' : ''}
                </span>
                {i.type === 'boolean' ? (
                  <select
                    value={inputs[i.name] === undefined ? '' : String(inputs[i.name])}
                    onChange={(e) =>
                      setInputs({
                        ...inputs,
                        [i.name]: e.target.value === '' ? '' : e.target.value === 'true',
                      })
                    }
                  >
                    <option value="">—</option>
                    <option value="true">Oui</option>
                    <option value="false">Non</option>
                  </select>
                ) : (
                  <input
                    type={i.type === 'number' ? 'number' : 'text'}
                    value={inputs[i.name] === undefined ? '' : String(inputs[i.name])}
                    maxLength={2000}
                    onChange={(e) =>
                      setInputs({
                        ...inputs,
                        [i.name]: i.type === 'number' && e.target.value !== '' ? Number(e.target.value) : e.target.value,
                      })
                    }
                  />
                )}
              </label>
            ))}
          <div className="paire">
            <button type="button" className="btn petit" onClick={() => void save()} disabled={kind === 'files' && (!fileInput || !files.location)}>
              Enregistrer et activer
            </button>
            <button type="button" className="btn lien petit" onClick={() => setEditing(false)}>
              Annuler
            </button>
          </div>
        </fieldset>
      )}

      <h3>Rundeck</h3>
      <p className="aide">
        Pour la production, Rundeck lance le workflow par un appel à la Forge, avec un jeton propre à ce workflow. Le job exporté reprend la planification
        ci-dessus (ou 2 h chaque nuit par défaut) et suit l’exécution jusqu’à sa fin. Pensez à mettre la planification de la Forge en pause quand Rundeck prend
        le relais.
      </p>
      {token && (
        <div className="message ok">
          Jeton à copier maintenant (il ne sera plus affiché) : <code className="mono">{token}</code>{' '}
          <button type="button" className="btn lien petit" onClick={() => void navigator.clipboard?.writeText(token)}>
            Copier
          </button>
        </div>
      )}
      <div className="paire">
        {s?.token ? <span className="aide">Jeton créé le {formatDate(s.token.createdAt)}.</span> : <span className="aide">Pas de jeton.</span>}
        <span className="espace" />
        {editable && (
          <>
            <button
              type="button"
              className="btn secondaire petit"
              disabled={busy || !ready?.ok}
              onClick={() =>
                call(async () => {
                  if (s?.token && !confirm('Créer un nouveau jeton ? L’ancien ne vaudra plus : mettez Rundeck à jour.')) return;
                  const r = await api<{ token: string }>(`/api/workflows/${workflowId}/trigger-token`, { method: 'POST' });
                  setToken(r.token);
                  await load();
                })
              }
            >
              {s?.token ? 'Nouveau jeton' : 'Créer un jeton'}
            </button>
            {s?.token && (
              <button
                type="button"
                className="btn lien petit"
                disabled={busy}
                onClick={() =>
                  call(async () => {
                    if (!confirm('Révoquer le jeton ? Rundeck ne pourra plus lancer ce workflow.')) return;
                    await api(`/api/workflows/${workflowId}/trigger-token`, {
                      method: 'DELETE',
                    });
                    setToken(null);
                    await load();
                  })
                }
              >
                Révoquer
              </button>
            )}
            <a className="btn secondaire petit" href={`/api/workflows/${workflowId}/rundeck`} download>
              Exporter pour Rundeck
            </a>
          </>
        )}
      </div>
    </div>
  );
}

const SHORT_STATUS: Record<string, { label: string; tone: string }> = {
  running: { label: 'en cours', tone: 'en-cours' },
  success: { label: 'réussie', tone: 'published' },
  failure: { label: 'en échec', tone: 'blocking' },
  timeout: { label: 'trop longue', tone: 'blocking' },
  error: { label: 'impossible', tone: 'blocking' },
  cancelled: { label: 'arrêtée', tone: '' },
  skipped: { label: 'sautée', tone: 'warning' },
};

/**
 * Récapitulatif de la planification à côté du départ du workflow : état, prochaine exécution, issue de la dernière,
 * et pause / reprise en un clic. Rien si le workflow n'est pas planifié dans la Forge.
 */
export function ScheduleChip({ workflowId, editable, refreshKey, onOpen }: { workflowId: string; editable: boolean; refreshKey: unknown; onOpen: () => void }) {
  const [s, setS] = useState<ScheduleView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setS((await api<State>(`/api/workflows/${workflowId}/schedule`)).schedule);
    } catch {
      setS(null);
    }
  }, [workflowId]);
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 30_000);
    return () => clearInterval(t);
  }, [load, refreshKey]);

  if (!s || s.definition.type === 'external') return null;
  const active = s.status === 'active';
  const last = s.lastStatus ? (SHORT_STATUS[s.lastStatus] ?? { label: s.lastStatus, tone: '' }) : null;
  const toggle = async () => {
    setBusy(true);
    setError(null);
    try {
      setS((await api<State>(`/api/workflows/${workflowId}/schedule/status`, { method: 'PUT', body: { status: active ? 'paused' : 'active' } })).schedule);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={`recap-planif${active ? '' : ' en-pause'}`} title={s.pauseReason ? `Pause : ${s.pauseReason}` : s.text}>
      <button type="button" className="btn lien petit" onClick={onOpen}>
        Planifié : {s.text}
      </button>
      {active ? (
        <span className="aide">Prochaine : {s.nextAt ? formatDate(s.nextAt) : '—'}</span>
      ) : (
        <span className="badge warning">En pause</span>
      )}
      {last && (
        <span className="aide">
          Dernière : <span className={`badge ${last.tone}`}>{last.label}</span>
        </span>
      )}
      {editable && (
        <button type="button" className="btn secondaire petit" disabled={busy} onClick={() => void toggle()}>
          {active ? 'Pause' : 'Reprendre'}
        </button>
      )}
      {error && <span className="aide erreur-texte">{error}</span>}
    </div>
  );
}
