/** Administration du Studio d'agents (ADR-003) : ouverture, outils natifs permis, plafonds, modèles de confiance. */
import { useCallback, useEffect, useState } from 'react';
import { api } from '../../api.ts';
import { ErrorMsg, formatUsd, Spinner } from '../../components.tsx';

interface StudioSettings {
  enabled: boolean;
  trustedModels: string[];
  native: { documents: boolean; codeInterpreter: boolean; webSearch: boolean };
  limits: { maxToolCallsPerTurn: number; maxTurnsPerConversation: number; maxOutputTokens: number; perUserPerDayUsd: number };
  minPublishScore: number;
  requireChecks: boolean;
  recheckDays: number;
}

interface RecheckSummary {
  checked: number;
  withdrawn: { id: string; name: string; reasons: string[] }[];
  unplayed: { id: string; name: string; reason: string }[];
  stillCompliant: number;
}

interface AdminStudio {
  settings: StudioSettings;
  defaults: StudioSettings;
  stats: { agents: number; conversations: number; spend30d: number };
}

const LIMITS: { key: keyof StudioSettings['limits']; label: string; min: number; max: number; step?: number }[] = [
  { key: 'maxToolCallsPerTurn', label: "Appels d'outils par réponse", min: 1, max: 50 },
  { key: 'maxTurnsPerConversation', label: 'Échanges par conversation', min: 1, max: 500 },
  { key: 'maxOutputTokens', label: 'Tokens de sortie par réponse', min: 256, max: 64000 },
  { key: 'perUserPerDayUsd', label: 'Dépense par utilisateur et par jour ($)', min: 0, max: 1000, step: 0.5 },
];

export function StudioTab() {
  const [data, setData] = useState<AdminStudio | null>(null);
  const [form, setForm] = useState<StudioSettings | null>(null);
  const [models, setModels] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [recheck, setRecheck] = useState<RecheckSummary | null>(null);
  const [rechecking, setRechecking] = useState(false);
  const doRecheck = async () => {
    setRechecking(true);
    setError(null);
    try {
      setRecheck(await api<RecheckSummary>('/api/admin/studio/recheck', { body: {} }));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setRechecking(false);
    }
  };

  const load = useCallback(async () => {
    try {
      const d = await api<AdminStudio>('/api/admin/studio');
      setData(d);
      setForm(d.settings);
      setModels(d.settings.trustedModels.join('\n'));
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);
  useEffect(() => void load(), [load]);

  if (!data || !form) return error ? <ErrorMsg error={error} /> : <Spinner text="Chargement…" />;

  const save = async () => {
    setError(null);
    setInfo(null);
    try {
      const trustedModels = models.split(/[\n,]/).map((m) => m.trim()).filter(Boolean);
      await api('/api/admin/studio', { method: 'PUT', body: { ...form, trustedModels } });
      setInfo('Réglages du Studio enregistrés.');
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div>
      <p className="aide">
        Le Studio permet de créer des agents IA : des assistants qui raisonnent avec le modèle de l’utilisateur et agissent avec les accès ouverts par
        la Forge (connecteurs, espaces de stockage des applications). La Forge contrôle les droits, les écritures (confirmées par l’utilisateur),
        les plafonds, la dépense et la trace. Décisions : <code>docs/ADR-003-STUDIO.md</code>.
      </p>
      <ErrorMsg error={error} />
      {info && <div className="message ok">{info}</div>}

      <div className="carte">
        <h3 style={{ marginTop: 0 }}>Ouverture</h3>
        <label className="interrupteur">
          <input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} /> Studio ouvert aux
          utilisateurs
          <span className="aide"> — carte « Créer un agent IA », agents dans « Mes outils », intégrables aux applications (accès « Agents IA du Studio »)</span>
        </label>
        <p className="aide">
          {data.stats.agents} agent(s), {data.stats.conversations} conversation(s), {formatUsd(data.stats.spend30d)} dépensés sur 30 jours.
        </p>
      </div>

      <div className="carte">
        <h3 style={{ marginTop: 0 }}>Outils natifs du modèle</h3>
        <p className="aide">Exécutés chez le fournisseur du modèle (aucun code n’est exécuté par la Forge). Un agent ne peut utiliser que ceux permis ici.</p>
        <label className="interrupteur">
          <input type="checkbox" checked={form.native.documents} onChange={(e) => setForm({ ...form, native: { ...form.native, documents: e.target.checked } })} /> Lecture
          des documents joints
        </label>
        <label className="interrupteur">
          <input type="checkbox" checked={form.native.codeInterpreter} onChange={(e) => setForm({ ...form, native: { ...form.native, codeInterpreter: e.target.checked } })} />{' '}
          Interpréteur de code du fournisseur
        </label>
        <label className="interrupteur">
          <input type="checkbox" checked={form.native.webSearch} onChange={(e) => setForm({ ...form, native: { ...form.native, webSearch: e.target.checked } })} /> Recherche
          sur le web <span className="aide"> — source d’injection de consignes : baisse le score de confiance</span>
        </label>
      </div>

      <div className="carte">
        <h3 style={{ marginTop: 0 }}>Plafonds</h3>
        <div className="grille-quotas">
          {LIMITS.map((l) => (
            <label className="champ" key={l.key}>
              {l.label}
              <input
                type="number"
                min={l.min}
                max={l.max}
                step={l.step ?? 1}
                value={form.limits[l.key]}
                onChange={(e) => setForm({ ...form, limits: { ...form.limits, [l.key]: Number(e.target.value) } })}
              />
            </label>
          ))}
        </div>
        <label className="champ" style={{ maxWidth: 320 }}>
          Score de confiance minimal pour publier au catalogue
          <input type="number" min={0} max={100} value={form.minPublishScore} onChange={(e) => setForm({ ...form, minPublishScore: Number(e.target.value) })} />
        </label>
        <label className="interrupteur">
          <input type="checkbox" checked={form.requireChecks} onChange={(e) => setForm({ ...form, requireChecks: e.target.checked })} /> Exiger les contrôles (cas
          d’essai du concepteur et attaques de la Forge) passés sur la version en vigueur pour publier un agent au catalogue
        </label>
      </div>

      <div className="carte">
        <h3 style={{ marginTop: 0 }}>Rejeu des contrôles des agents publiés</h3>
        <p className="aide">
          Comme le rescan des applications : les cas d’essai et les attaques de chaque agent publié au catalogue sont rejoués, au nom de son
          concepteur (coût sur son plafond du jour). Un échec retire l’agent du catalogue (il redevient privé, la raison s’affiche dans sa page) ;
          une panne du service IA le laisse publié, il sera rejoué au passage suivant.
        </p>
        <label className="champ" style={{ maxWidth: 320 }}>
          Rejouer automatiquement tous les … jours (0 : jamais)
          <input type="number" min={0} max={365} value={form.recheckDays} onChange={(e) => setForm({ ...form, recheckDays: Number(e.target.value) })} />
        </label>
        <div className="actions">
          <button className="btn secondaire" disabled={rechecking || !form.enabled} onClick={() => void doRecheck()}>
            {rechecking ? 'Rejeu en cours…' : 'Rejouer maintenant'}
          </button>
        </div>
        {recheck && (
          <div className={`message ${recheck.withdrawn.length ? 'attention' : 'ok'}`}>
            {recheck.checked} agent(s) rejoué(s) : {recheck.stillCompliant} conforme(s), {recheck.withdrawn.length} retiré(s) du catalogue, {recheck.unplayed.length} non joué(s).
            {recheck.withdrawn.map((w) => (
              <div key={w.id}>
                <a href={`/studio/${w.id}`}>{w.name}</a> retiré : {w.reasons.join(' ; ')}
              </div>
            ))}
            {recheck.unplayed.map((w) => (
              <div key={w.id}>
                <a href={`/studio/${w.id}`}>{w.name}</a> non joué : {w.reason}
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="carte">
        <h3 style={{ marginTop: 0 }}>Modèles de confiance</h3>
        <p className="aide">
          Modèles couverts par un contrat (données non conservées, non réutilisées). Un agent servi par un autre modèle perd des points de confiance.
          Un nom par ligne, tel qu’il est connu du service IA.
        </p>
        <textarea rows={4} value={models} onChange={(e) => setModels(e.target.value)} style={{ width: '100%', fontFamily: 'monospace' }} />
      </div>

      <div className="actions">
        <button className="btn" onClick={() => void save()}>Enregistrer</button>
      </div>
    </div>
  );
}
