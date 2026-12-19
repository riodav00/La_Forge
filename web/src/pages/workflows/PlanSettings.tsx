import { useEffect, useState } from 'react';
import { api } from '../../api.ts';
import { IconPlus, IconX } from '../../icons.tsx';
import { ACCESS_LABEL, minutesText, runBudget, walk, type Access, type Catalog, type Location, type Plan, type PlanLimits, type TriggerInput } from './model.ts';

export interface Binding {
  location: Location;
  root: { id: string; label: string; path: string; access: Access } | null;
  folder: string;
  problem: string | null;
}
export interface RootOption {
  id: string;
  label: string;
  description: string;
  path: string;
  access: Access;
  accept: string[] | null;
}

const slug = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^[^a-z]+/, '')
    .slice(0, 32);

/** Réglages du workflow (volet latéral quand aucune carte n'est choisie). */
export function PlanSettings({
  plan,
  onChange,
  workflowId,
  savedLocations,
  bindings,
  roots,
  onBound,
  usedLocations,
  catalog,
}: {
  plan: Plan;
  onChange: (p: Plan) => void;
  workflowId: string | null;
  /** Emplacements de la version enregistrée : seuls ceux-là peuvent être reliés. */
  savedLocations: string[];
  bindings: Binding[];
  roots: RootOption[];
  onBound: () => void;
  usedLocations: Set<string>;
  catalog: Catalog | null;
}) {
  const setInput = (i: number, patch: Partial<TriggerInput>) =>
    onChange({ ...plan, trigger: { ...plan.trigger, inputs: plan.trigger.inputs.map((x, j) => (j === i ? { ...x, ...patch } : x)) } });
  const setLoc = (i: number, patch: Partial<Location>) => onChange({ ...plan, locations: plan.locations.map((x, j) => (j === i ? { ...x, ...patch } : x)) });

  return (
    <div className="formulaire-etape">
      <div className="champ">
        <span>Nom du workflow</span>
        <input type="text" value={plan.name} maxLength={120} onChange={(e) => onChange({ ...plan, name: e.target.value })} />
      </div>
      <div className="champ">
        <span>Description</span>
        <textarea rows={2} value={plan.description} maxLength={2000} onChange={(e) => onChange({ ...plan, description: e.target.value })} />
      </div>

      <h3>Valeurs demandées au lancement</h3>
      {plan.trigger.inputs.length === 0 && <p className="aide">Aucune : le workflow se lance sans rien demander.</p>}
      {plan.trigger.inputs.map((inp, i) => (
        <div className="bloc-reglage" key={i}>
          <div className="paire">
            <input type="text" value={inp.label} placeholder="Libellé" onChange={(e) => setInput(i, { label: e.target.value })} />
            <select value={inp.type} onChange={(e) => setInput(i, { type: e.target.value as TriggerInput['type'], default: undefined })}>
              <option value="string">Texte</option>
              <option value="number">Nombre</option>
              <option value="boolean">Oui / non</option>
            </select>
            <button
              type="button"
              className="btn lien"
              title="Retirer"
              onClick={() => onChange({ ...plan, trigger: { ...plan.trigger, inputs: plan.trigger.inputs.filter((_, j) => j !== i) } })}
            >
              <IconX />
            </button>
          </div>
          <div className="paire">
            <span className="aide mono">inputs.{inp.name}</span>
            <label className="interrupteur">
              <input type="checkbox" checked={inp.required} onChange={(e) => setInput(i, { required: e.target.checked })} /> obligatoire
            </label>
          </div>
          <label className="champ">
            <span>Valeur par défaut</span>
            {inp.type === 'boolean' ? (
              <select
                value={inp.default === undefined ? '' : String(inp.default)}
                onChange={(e) => setInput(i, { default: e.target.value === '' ? undefined : e.target.value === 'true' })}
              >
                <option value="">— aucune —</option>
                <option value="true">Oui</option>
                <option value="false">Non</option>
              </select>
            ) : (
              <input
                type={inp.type === 'number' ? 'number' : 'text'}
                value={inp.default === undefined ? '' : String(inp.default)}
                maxLength={2000}
                placeholder="aucune"
                onChange={(e) => {
                  const v = e.target.value;
                  setInput(i, { default: v === '' ? undefined : inp.type === 'number' ? (Number.isFinite(Number(v)) ? Number(v) : undefined) : v });
                }}
              />
            )}
            <span className="indication aide">Proposée au lancement ; utilisée si le champ est laissé vide.</span>
          </label>
        </div>
      ))}
      <button
        type="button"
        className="btn lien"
        onClick={() => {
          let n = plan.trigger.inputs.length + 1;
          while (plan.trigger.inputs.some((x) => x.name === `valeur_${n}`)) n++;
          onChange({ ...plan, trigger: { ...plan.trigger, inputs: [...plan.trigger.inputs, { name: `valeur_${n}`, label: `Valeur ${n}`, type: 'string', required: false }] } });
        }}
      >
        <IconPlus /> valeur demandée
      </button>

      <h3>Emplacements de fichiers</h3>
      <p className="aide">
        Le workflow ne contient jamais de chemin : il nomme des emplacements, que vous reliez ci-dessous aux dossiers ouverts par l’administration.
      </p>
      {plan.locations.map((l, i) => (
        <LocationRow
          key={l.id}
          location={l}
          used={usedLocations.has(l.id)}
          onChange={(patch) => setLoc(i, patch)}
          onRemove={() => onChange({ ...plan, locations: plan.locations.filter((_, j) => j !== i) })}
          binding={bindings.find((b) => b.location.id === l.id) ?? null}
          canBind={Boolean(workflowId) && savedLocations.includes(l.id)}
          roots={roots}
          workflowId={workflowId}
          onBound={onBound}
        />
      ))}
      {plan.locations.length < 10 && (
        <button
          type="button"
          className="btn lien"
          onClick={() => {
            let n = plan.locations.length + 1;
            while (plan.locations.some((x) => x.id === `emplacement_${n}`)) n++;
            onChange({ ...plan, locations: [...plan.locations, { id: `emplacement_${n}`, label: `Emplacement ${n}`, access: 'read' }] });
          }}
        >
          <IconPlus /> emplacement
        </button>
      )}
      <LimitsSettings plan={plan} onChange={onChange} catalog={catalog} />
    </div>
  );
}

function LocationRow({
  location: l,
  used,
  onChange,
  onRemove,
  binding,
  canBind,
  roots,
  workflowId,
  onBound,
}: {
  location: Location;
  used: boolean;
  onChange: (p: Partial<Location>) => void;
  onRemove: () => void;
  binding: Binding | null;
  canBind: boolean;
  roots: RootOption[];
  workflowId: string | null;
  onBound: () => void;
}) {
  return (
    <div className="bloc-reglage">
      <div className="paire">
        <input type="text" value={l.label} maxLength={80} onChange={(e) => onChange({ label: e.target.value })} aria-label="Nom de l’emplacement" />
        <select value={l.access} onChange={(e) => onChange({ access: e.target.value as Access })}>
          {(Object.keys(ACCESS_LABEL) as Access[]).map((a) => <option key={a} value={a}>{ACCESS_LABEL[a]}</option>)}
        </select>
        {!used && (
          <button type="button" className="btn lien" title="Retirer l’emplacement" onClick={onRemove}>
            <IconX />
          </button>
        )}
      </div>
      <div className="paire">
        <span className="aide mono">{l.id}</span>
        <input
          type="text"
          placeholder="extensions permises : .csv .xlsx (vide : toutes)"
          defaultValue={(l.accept ?? []).join(' ')}
          onBlur={(e) => {
            const accept = e.target.value
              .split(/[\s,;]+/)
              .filter(Boolean)
              .map((x) => (x.startsWith('.') ? x : `.${x}`).toLowerCase())
              .filter((x) => /^\.[a-z0-9]{1,8}$/.test(x));
            onChange({ accept: accept.length ? accept : undefined });
          }}
        />
      </div>
      {canBind && workflowId ? (
        <FolderBinding location={l} binding={binding} roots={roots} workflowId={workflowId} onBound={onBound} />
      ) : (
        <p className="aide">{workflowId ? 'Enregistrez le workflow pour relier cet emplacement à un dossier.' : 'Enregistrez le workflow pour relier ses emplacements à des dossiers.'}</p>
      )}
    </div>
  );
}

/**
 * Dossier réel relié à un emplacement (racine ouverte par l'administration, sous-dossier facultatif).
 * Utilisé dans les réglages du workflow et dans les cartes de fichiers.
 */
export function FolderBinding({
  location: l,
  binding,
  roots,
  workflowId,
  onBound,
}: {
  location: Location;
  binding: Binding | null;
  roots: RootOption[];
  workflowId: string;
  onBound: () => void;
}) {
  const [folder, setFolder] = useState(binding?.folder ?? '');
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const t = window.setTimeout(() => setDone(false), 4000);
    return () => window.clearTimeout(t);
  }, [done]);
  const bind = async (rootId: string | null, f = folder) => {
    setError(null);
    setDone(false);
    try {
      await api(`/api/workflows/${workflowId}/bindings/${l.id}`, { method: 'PUT', body: { rootId, folder: f } });
      setDone(true);
      onBound();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const compatible = (r: RootOption) =>
    (l.access === 'write' || r.access !== 'write') && (l.access === 'read' || r.access !== 'read');
  return (
    <div className="liaison">
      <span className="aide" title="Le dossier réel du serveur, ouvert par l’administration, où se trouvent les fichiers de cet emplacement.">
        Relié au dossier :
      </span>
      <select value={binding?.root?.id ?? ''} onChange={(e) => bind(e.target.value || null)} aria-label={`Dossier réel de l’emplacement ${l.label}`}>
        <option value="">— à relier —</option>
        {roots.map((r) => (
          <option key={r.id} value={r.id} disabled={!compatible(r)}>
            {r.label} ({ACCESS_LABEL[r.access].toLowerCase()}){compatible(r) ? '' : ' — droits insuffisants'}
          </option>
        ))}
      </select>
      {binding?.root && (
        <input type="text" placeholder="sous-dossier (facultatif)" value={folder} onChange={(e) => setFolder(e.target.value)} onBlur={() => folder !== binding.folder && bind(binding.root!.id, folder)} />
      )}
      {binding?.root && (
        <span className="aide chemin-liaison" title={`Sur le serveur : ${binding.root.path}${binding.folder ? `\\${binding.folder}` : ''}`}>
          {l.label} → <span className="mono">{binding.root.label}{binding.folder ? `\\${binding.folder}` : ''}</span>
        </span>
      )}
      {done && <span className="aide ok-liaison">✓ Dossier enregistré (ne crée pas de version)</span>}
      {binding?.problem && <span className="badge warning">{binding.problem}</span>}
      {!roots.length && <span className="aide">Aucun dossier ne vous est ouvert : demandez-le à l’administration.</span>}
      {error && <div className="message erreur">{error}</div>}
    </div>
  );
}

export { slug };

/**
 * Limites de ce workflow : plus basses que les plafonds de l'administration si le traitement est petit (une boucle qui
 * s'emballe s'arrête vite). Les quotas des connecteurs appelés bornent aussi les appels : on dit pourquoi.
 */
function hasAgentStep(plan: Plan): boolean {
  let found = false;
  walk(plan.steps, (s) => {
    if (s.type === 'agent') found = true;
  });
  return found;
}

function LimitsSettings({ plan, onChange, catalog }: { plan: Plan; onChange: (p: Plan) => void; catalog: Catalog | null }) {
  const budget = runBudget(plan, catalog);
  if (!catalog || !budget) return null;
  const c = catalog.limits;
  const l = plan.limits ?? {};
  const set = (patch: Partial<PlanLimits>) => {
    const next = { ...l, ...patch };
    for (const k of Object.keys(next) as (keyof PlanLimits)[]) if (next[k] === undefined) delete next[k];
    const { limits: _old, ...rest } = plan;
    onChange(Object.keys(next).length ? { ...rest, limits: next } : rest);
  };
  const num = (raw: string, max: number) => (raw.trim() === '' ? undefined : Math.max(1, Math.min(max, Math.round(Number(raw)) || 1)));
  const ceilingMin = Math.round(c.timeoutMs / 60_000);
  return (
    <>
      <h3>Limites de ce workflow</h3>
      <p className="aide">
        Vides : les plafonds de l’administration s’appliquent. Une limite plus basse arrête plus tôt une exécution qui s’emballe ; l’assistant en propose
        d’après le traitement et les exécutions passées.
      </p>
      <div className="bloc-reglage">
        <label className="champ">
          <span>Durée maximale (minutes)</span>
          <input type="number" min={1} max={ceilingMin} value={l.timeout_min ?? ''} placeholder={String(ceilingMin)} onChange={(e) => set({ timeout_min: num(e.target.value, 240) })} />
          <span className="aide">Plafond de l’administration : {ceilingMin} min.</span>
        </label>
        <label className="champ">
          <span>Appels de connecteurs</span>
          <input type="number" min={1} max={c.maxConnectorCalls} value={l.connector_calls ?? ''} placeholder={String(c.maxConnectorCalls)} onChange={(e) => set({ connector_calls: num(e.target.value, 1_000_000) })} />
          <span className="aide">Plafond de l’administration : {c.maxConnectorCalls} par exécution.</span>
        </label>
        {hasAgentStep(plan) && (
          <label className="champ">
            <span>Demandes à des agents IA</span>
            <input
              type="number"
              min={0}
              max={c.maxAgentCalls}
              value={l.agent_calls ?? ''}
              placeholder={String(c.maxAgentCalls ?? '')}
              onChange={(e) => set({ agent_calls: e.target.value.trim() === '' ? undefined : Math.max(0, Math.min(100_000, Math.round(Number(e.target.value)) || 0)) })}
            />
            <span className="aide">Chaque demande coûte de l’IA. Plafond de l’administration : {c.maxAgentCalls} par exécution.</span>
          </label>
        )}
        <label className="champ">
          <span>Éléments par boucle</span>
          <input type="number" min={1} max={c.maxIterations} value={l.iterations ?? ''} placeholder={String(c.maxIterations)} onChange={(e) => set({ iterations: num(e.target.value, 1_000_000) })} />
          <span className="aide">Plafond de l’administration : {c.maxIterations}.</span>
        </label>
      </div>
      <QuotaNotes budget={budget} />
    </>
  );
}

/** Pourquoi une exécution peut s'arrêter avant ses limites : quota journalier et rythme par minute de chaque connecteur. */
export function QuotaNotes({ budget }: { budget: NonNullable<ReturnType<typeof runBudget>> }) {
  if (!budget.connectors.length) return null;
  return (
    <ul className="notes-quotas">
      {budget.connectors.map((q) => (
        <li key={q.connector} className={q.remainingToday < budget.connectorCalls || q.minMinutes * 60_000 > budget.timeoutMs ? 'attention' : ''}>
          <strong>« {q.name} »</strong> accepte {q.perUserPerDay} appels par jour et {q.perUserPerMinute} par minute par agent (fiche du connecteur).{' '}
          {q.remainingToday < budget.connectorCalls
            ? `Il vous en reste ${q.remainingToday} aujourd’hui : une exécution s’arrêtera à ce nombre d’appels, pour ne pas dépasser le quota.`
            : `Il vous en reste ${q.remainingToday} aujourd’hui.`}{' '}
          {q.minMinutes * 60_000 > budget.timeoutMs
            ? `Au rythme permis, ${Math.min(budget.connectorCalls, q.remainingToday)} appels demandent au moins ${q.minMinutes} min, plus que la durée maximale (${minutesText(budget.timeoutMs)}).`
            : q.minMinutes > 1
              ? `Les appels sont cadencés : ${Math.min(budget.connectorCalls, q.remainingToday)} appels prennent au moins ${q.minMinutes} min.`
              : ''}
        </li>
      ))}
    </ul>
  );
}
