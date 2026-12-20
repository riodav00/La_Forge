import { useEffect, useState, type FormEvent } from 'react';
import { api, type UsageSettings } from '../../api.ts';
import { ErrorMsg, formatDate, formatTokens, formatUsd, Spinner } from '../../components.tsx';

interface Settings {
  endpoint: string | null;
  defaultModel: string | null;
  timeoutMs: number;
  maxOutputTokens: number;
  shareFiles: 'auto' | 'off';
  reasoningEffort: 'auto' | 'low' | 'medium' | 'high';
}

/** Réglage du proxy LiteLLM. Les clés virtuelles se renseignent par utilisateur (onglet Utilisateurs). */
export function LlmTab() {
  const [s, setS] = useState<Settings | null>(null);
  const [active, setActive] = useState<{ provider: string; model: string } | null>(null);
  const [models, setModels] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);

  const load = () =>
    api<{ settings: Settings; active: { provider: string; model: string } }>('/api/admin/llm').then(
      (r) => {
        setS(r.settings);
        setActive(r.active);
      },
      (e) => setError(e.message),
    );
  useEffect(() => void load(), []);

  if (!s) return error ? <ErrorMsg error={error} /> : <Spinner text="Chargement…" />;

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    setInfo(null);
    try {
      await api('/api/admin/llm', { method: 'PUT', body: s });
      setInfo(s.endpoint ? 'Réglages enregistrés : les demandes passent désormais par le proxy LiteLLM.' : 'Proxy désactivé : retour au fournisseur de config/llm.yaml.');
      load();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const test = async () => {
    setError(null);
    setInfo(null);
    setTesting(true);
    try {
      const r = await api<{ message: string; models: string[] }>('/api/admin/llm/test', { body: { endpoint: s.endpoint ?? '' } });
      setInfo(r.message);
      setModels(r.models);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setTesting(false);
    }
  };

  return (
    <div>
      <ErrorMsg error={error} />
      {info && <div className="message ok">{info}</div>}
      <form className="carte" onSubmit={save}>
        <h3 style={{ marginTop: 0 }}>Proxy LiteLLM</h3>
        <p className="aide">
          Actuellement utilisé : <strong>{active?.provider}</strong> · {active?.model}. Laissez l'URL vide pour revenir au fournisseur défini dans
          config/llm.yaml.
        </p>
        <label className="champ">
          URL du proxy
          <input type="text" placeholder="https://litellm.exemple.fr" value={s.endpoint ?? ''} onChange={(e) => setS({ ...s, endpoint: e.target.value || null })} />
          <span className="aide">Sans « /v1 » : il est ajouté automatiquement.</span>
        </label>
        <label className="champ">
          Modèle de dernier recours (si aucun modèle d'un usage n'est réglé)
          <input type="text" list="modeles-litellm" value={s.defaultModel ?? ''} onChange={(e) => setS({ ...s, defaultModel: e.target.value || null })} />
          <datalist id="modeles-litellm">{models.map((m) => <option key={m} value={m} />)}</datalist>
          <span className="aide">Optionnel. « Tester la connexion » propose les modèles autorisés pour votre propre clé.</span>
        </label>
        <div className="deux-colonnes">
          <label className="champ">
            Délai maximal sans réponse de l'IA (secondes)
            <input type="text" inputMode="numeric" value={Math.round(s.timeoutMs / 1000)} onChange={(e) => setS({ ...s, timeoutMs: (Number(e.target.value) || 0) * 1000 })} />
            <span className="aide">Le texte arrive au fil de l'eau : ce délai ne compte que les silences. Une longue rédaction n'est pas interrompue tant que l'IA écrit (20 min au plus).</span>
          </label>
          <label className="champ">
            Longueur maximale d'une réponse (Tokens)
            <input type="text" inputMode="numeric" value={s.maxOutputTokens} onChange={(e) => setS({ ...s, maxOutputTokens: Number(e.target.value) || 0 })} />
            <span className="aide">Réflexion de l'IA comprise. Un outil important (une dizaine de fonctions) peut demander 40 000 tokens ou plus ; seuls les tokens réellement produits sont facturés.</span>
          </label>
        </div>
        <label className="champ">
          Réflexion de l'IA avant d'écrire
          <select value={s.reasoningEffort} onChange={(e) => setS({ ...s, reasoningEffort: e.target.value as Settings['reasoningEffort'] })}>
            <option value="low">Courte (recommandé)</option>
            <option value="medium">Moyenne</option>
            <option value="high">Longue</option>
            <option value="auto">Laissée au modèle</option>
          </select>
          <span className="aide">Pour les modèles qui réfléchissent avant de répondre. La réflexion prend sur la longueur maximale de la réponse ; « Laissée au modèle » peut la consommer entièrement sur une demande complexe, sans rien transmettre pendant plusieurs minutes. Ignoré par les modèles qui ne réfléchissent pas.</span>
        </label>
        <label className="champ">
          Fichiers d'exemple
          <select value={s.shareFiles} onChange={(e) => setS({ ...s, shareFiles: e.target.value as Settings['shareFiles'] })}>
            <option value="auto">Transmis au modèle s'il sait les lire (images, PDF), sinon résumés</option>
            <option value="off">Jamais transmis : résumé uniquement (structure, extraits courts)</option>
          </select>
          <span className="aide">S'applique à tous les fournisseurs. Les capacités de chaque modèle sont lues sur le proxy (/model/info).</span>
        </label>
        <div className="actions">
          <button className="btn" type="submit">Enregistrer</button>
          <button className="btn secondaire" type="button" disabled={testing || !s.endpoint} onClick={test}>{testing ? 'Test…' : 'Tester la connexion'}</button>
        </div>
        {models.length > 0 && <p className="aide">Modèles disponibles avec votre clé : {models.join(', ')}</p>}
      </form>
      {s.endpoint && <RoutingCard />}
      <ModelUsageCard />
      <EmbeddingsCard proxy={Boolean(s.endpoint)} models={models} />
      <UsageSettingsCard />
      <div className="message info">
        Les budgets (montant, période) se fixent sur chaque clé virtuelle dans LiteLLM : la Forge les lit (/key/info), les affiche à chaque
        utilisateur et le prévient à 80 % puis à 90 %.
      </div>
      <div className="message info">
        Les clés virtuelles se renseignent pour chaque personne dans l'onglet <strong>Utilisateurs</strong>. Elles sont chiffrées en base et ne sont jamais
        renvoyées au navigateur. Chaque clé doit ouvrir les modèles choisis par usage (contrôle ci-dessus).
      </div>
    </div>
  );
}


interface EmbeddingsState {
  settings: { model: string | null; hasKey: boolean; keyHint: string | null; keyUnreadable: boolean; simulated: boolean; ready: boolean };
  specs: { published: number; ready: number; missing: number; running: number; indexed: number; embeddingModel: string | null };
}

/**
 * Outils similaires : modèle d'embeddings et clé de la PLATEFORME (le modèle n'a pas à être ouvert sur la clé de chaque
 * utilisateur), état des fiches technico-fonctionnelles, et actions volontaires (elles consomment des Tokens).
 */
function EmbeddingsCard({ proxy, models }: { proxy: boolean; models: string[] }) {
  const [st, setSt] = useState<EmbeddingsState | null>(null);
  const [model, setModel] = useState('');
  const [key, setKey] = useState('');
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const apply = (r: EmbeddingsState) => {
    setSt(r);
    setModel(r.settings.model ?? '');
  };
  const load = () => api<EmbeddingsState>('/api/admin/embeddings').then(apply, (e) => setMsg({ ok: false, text: e.message }));
  useEffect(() => void load(), []);
  // Fiches en cours de rédaction : on suit l'avancement.
  useEffect(() => {
    if (!st?.specs.running) return;
    const t = setTimeout(() => api<EmbeddingsState>('/api/admin/embeddings').then(setSt, () => undefined), 3000);
    return () => clearTimeout(t);
  }, [st]);
  if (!st) return msg ? <ErrorMsg error={msg.text} /> : null;

  const action = async (name: string, run: () => Promise<string>) => {
    setMsg(null);
    setBusy(name);
    try {
      setMsg({ ok: true, text: await run() });
    } catch (err) {
      setMsg({ ok: false, text: (err as Error).message });
    } finally {
      setBusy(null);
    }
  };
  const save = (e: FormEvent) => {
    e.preventDefault();
    void action('save', async () => {
      const r = await api<EmbeddingsState & { modelChanged: boolean }>('/api/admin/embeddings', { method: 'PUT', body: { model: model.trim() || null, ...(key.trim() ? { key } : {}) } });
      apply(r);
      setKey('');
      return r.modelChanged && r.specs.ready > 0
        ? 'Réglages enregistrés. Le modèle a changé : recalculez les vecteurs pour que la recherche par le sens reprenne.'
        : 'Réglages enregistrés.';
    });
  };
  const clearKey = () =>
    action('clear', async () => {
      apply(await api<EmbeddingsState>('/api/admin/embeddings', { method: 'PUT', body: { model: model.trim() || null, clearKey: true } }));
      return 'Clé effacée : la recherche se fait par les mots seuls.';
    });
  const test = () => action('test', async () => (await api<{ message: string }>('/api/admin/embeddings/test', { method: 'POST' })).message);
  const generate = () => {
    if (!confirm(`Rédiger ${st.specs.missing} fiche(s) ? L'IA relit le code de chaque outil : cela consomme des Tokens sur VOTRE clé.`)) return;
    void action('generate', async () => {
      const r = await api<{ started: number; specs: EmbeddingsState['specs'] }>('/api/admin/specs/generate', { method: 'POST' });
      setSt({ ...st, specs: r.specs });
      return `${r.started} fiche(s) en cours de rédaction.`;
    });
  };
  const reindex = () =>
    action('reindex', async () => {
      const r = await api<{ done: number; specs: EmbeddingsState['specs'] }>('/api/admin/specs/reindex', { method: 'POST' });
      setSt({ ...st, specs: r.specs });
      return `${r.done} fiche(s) vectorisée(s) avec ${r.specs.embeddingModel}.`;
    });

  const { settings: cfg, specs } = st;
  return (
    <form className="carte" onSubmit={save}>
      <h3 style={{ marginTop: 0 }}>Outils similaires</h3>
      <p className="aide">
        Avant de créer une application, la Forge cherche les outils existants qui répondent au même besoin, parmi ceux que la personne peut ouvrir. Elle lit
        la fiche technico-fonctionnelle de chaque outil, rédigée par l'IA à la publication. La recherche par les mots fonctionne toujours ; la recherche par
        le sens demande un modèle d'embeddings, appelé avec la clé de la plateforme ci-dessous.
      </p>
      {cfg.simulated && <div className="message info">IA simulée (sans proxy) : des vecteurs simulés sont utilisés.</div>}
      {!proxy && !cfg.simulated && <div className="message info">Renseignez d'abord le proxy LiteLLM ci-dessus.</div>}
      {cfg.keyUnreadable && <div className="message attention">La clé enregistrée ne peut plus être déchiffrée (secret du serveur changé) : saisissez-la à nouveau.</div>}
      <div className="deux-colonnes">
        <label className="champ">
          Modèle d'embeddings
          <input type="text" list="modeles-embeddings" placeholder="ada002" value={model} onChange={(e) => setModel(e.target.value)} />
          <datalist id="modeles-embeddings">{models.map((m) => <option key={m} value={m} />)}</datalist>
          <span className="aide">Les vecteurs ne se comparent qu'au sein d'un même modèle : après un changement, recalculez-les.</span>
        </label>
        <label className="champ">
          Clé de la plateforme
          <input type="password" autoComplete="off" placeholder={cfg.hasKey ? `Enregistrée (${cfg.keyHint}) : laisser vide pour la garder` : 'sk-…'} value={key} onChange={(e) => setKey(e.target.value)} />
          <span className="aide">Clé virtuelle LiteLLM dédiée, autorisée sur ce modèle. Chiffrée en base, jamais renvoyée au navigateur.</span>
        </label>
      </div>
      <div className="actions">
        <button className="btn" type="submit" disabled={busy !== null}>Enregistrer</button>
        <button className="btn secondaire" type="button" disabled={busy !== null || !cfg.ready} onClick={test}>{busy === 'test' ? 'Essai…' : 'Tester'}</button>
        {cfg.hasKey && <button className="btn secondaire" type="button" disabled={busy !== null} onClick={clearKey}>Effacer la clé</button>}
      </div>
      <h4>Fiches des outils publiés</h4>
      <p>
        {specs.ready} / {specs.published} rédigée(s)
        {specs.running > 0 && ` · ${specs.running} en cours`}
        {' · '}
        {cfg.ready ? `${specs.indexed} vectorisée(s) avec ${specs.embeddingModel}` : 'recherche par les mots seuls'}
      </p>
      <div className="actions">
        <button className="btn secondaire" type="button" disabled={busy !== null || specs.missing === 0 || specs.running > 0} onClick={generate}>
          {busy === 'generate' ? 'Lancement…' : `Rédiger les fiches manquantes (${specs.missing})`}
        </button>
        <button className="btn secondaire" type="button" disabled={busy !== null || !cfg.ready || specs.ready === 0} onClick={reindex}>
          {busy === 'reindex' ? 'Calcul…' : 'Recalculer les vecteurs'}
        </button>
      </div>
      <p className="aide">
        Les fiches manquantes sont rédigées avec votre clé (Tokens à votre compte) ; les vecteurs, avec la clé de la plateforme. Chaque nouvelle
        publication rédige sa fiche avec la clé de son concepteur.
      </p>
      {msg && <div className={`message ${msg.ok ? 'ok' : 'erreur'}`}>{msg.text}</div>}
    </form>
  );
}

/** Facteurs utilisés pour estimer les économies (équivalent IA d'une utilisation, CO2). */
function UsageSettingsCard() {
  const [u, setU] = useState<UsageSettings | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    api<UsageSettings>('/api/admin/usage-settings').then(setU, (e) => setMsg({ ok: false, text: e.message }));
  }, []);
  if (!u) return msg ? <ErrorMsg error={msg.text} /> : null;
  const num = (k: keyof UsageSettings) => (e: { target: { value: string } }) => setU({ ...u, [k]: Number(e.target.value.replace(',', '.')) || 0 });
  const save = async (e: FormEvent) => {
    e.preventDefault();
    try {
      setU(await api<UsageSettings>('/api/admin/usage-settings', { method: 'PUT', body: u }));
      setMsg({ ok: true, text: 'Facteurs enregistrés.' });
    } catch (err) {
      setMsg({ ok: false, text: (err as Error).message });
    }
  };
  return (
    <form className="carte" onSubmit={save}>
      <h3 style={{ marginTop: 0 }}>Mesure des économies</h3>
      <p className="aide">
        Les tableaux de bord comparent le coût de fabrication d'un outil (une fois) à ce qu'aurait coûté l'IA à chaque utilisation. Le coût en dollars
        vient de LiteLLM ; les facteurs ci-dessous servent aux estimations.
      </p>
      <div className="deux-colonnes">
        <label className="champ">
          CO2e par millier de Tokens envoyés (g)
          <input type="text" inputMode="decimal" defaultValue={u.co2InputGPer1k} onChange={num('co2InputGPer1k')} />
        </label>
        <label className="champ">
          CO2e par millier de Tokens produits (g)
          <input type="text" inputMode="decimal" defaultValue={u.co2OutputGPer1k} onChange={num('co2OutputGPer1k')} />
        </label>
      </div>
      <label className="champ">
        Équivalent IA d'une utilisation (en générations)
        <input type="text" inputMode="decimal" defaultValue={u.perUseFactor} onChange={num('perUseFactor')} />
        <span className="aide">1 = chaque utilisation aurait demandé un échange comparable à la génération de l'outil. 0,5 = moitié moins.</span>
      </label>
      <label className="champ">
        Équivalent IA d'une exécution de workflow (multiplicateur)
        <input type="text" inputMode="decimal" defaultValue={u.perRunFactor} onChange={num('perRunFactor')} />
        <span className="aide">
          1 = une IA aurait lu le plan et toutes les données traitées par l'exécution (fichiers lus, réponses des connecteurs) et produit les fichiers
          déposés, à 4 caractères par Token. Seules les exécutions réelles réussies comptent.
        </span>
      </label>
      {msg && <div className={`message ${msg.ok ? 'ok' : 'erreur'}`}>{msg.text}</div>}
      <div className="actions"><button className="btn" type="submit">Enregistrer</button></div>
    </form>
  );
}

type Use = 'light' | 'analysis' | 'build' | 'review' | 'agents' | 'agents_code';
type CheckedUse = Exclude<Use, 'agents_code'>;
type Cap = 'documents' | 'code' | 'web';
interface Entry {
  model: string;
  uses: CheckedUse[];
  capabilities: Cap[];
  rank: number;
  refused: Cap[];
}
interface Routing {
  models: Entry[];
  userChoice: boolean;
}
interface ModelRow {
  model: string;
  available: boolean;
  configured: boolean;
  mode: string | null;
  published: { documents: boolean; web: boolean };
}
interface RoutingState {
  routing: Routing;
  saved: boolean;
  labels: Record<Use, string>;
  hints: Record<Use, string>;
  capabilities: Record<Cap, string>;
  models: ModelRow[];
  modelsError: string | null;
  modelsAt: string | null;
  problems: string[];
}
interface KeyCheck {
  userId: number;
  user: string;
  keyHint: string | null;
  error: string | null;
  uses: Record<Use, { model: string | null; fallback: boolean }>;
  missing: string[];
}
const USES: Use[] = ['light', 'analysis', 'build', 'review', 'agents', 'agents_code'];
const CHECKED: CheckedUse[] = ['light', 'analysis', 'build', 'review', 'agents'];
const CAPS: Cap[] = ['documents', 'code', 'web'];
const SHORT: Record<Use, string> = { light: 'Tâches légères', analysis: 'Analyse', build: 'Fabrication', review: 'Relecture', agents: 'Agents', agents_code: 'Agents à fichiers' };
const CAP_SHORT: Record<Cap, string> = { documents: 'PDF, images', code: 'Interpréteur', web: 'Internet' };

/**
 * Catalogue des modèles : ceux de la clé de la Forge (clé de la plateforme), relus à chaque ouverture. Pour chacun,
 * l'administration coche les usages qu'elle lui confie et ses capacités ; un ordre départage les modèles d'un usage.
 * Un modèle réglé qui a disparu de la clé est signalé et n'est plus choisi.
 */
function RoutingCard() {
  const [st, setSt] = useState<RoutingState | null>(null);
  const [r, setR] = useState<Routing | null>(null);
  const [keys, setKeys] = useState<KeyCheck[] | null>(null);
  const [checking, setChecking] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const check = async () => {
    setChecking(true);
    try {
      setKeys((await api<{ keys: KeyCheck[] }>('/api/admin/llm/keys')).keys);
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    } finally {
      setChecking(false);
    }
  };
  const load = () =>
    api<RoutingState>('/api/admin/llm/routing').then(
      (x) => {
        setSt(x);
        setR(x.routing);
      },
      (e) => setMsg({ ok: false, text: e.message }),
    );
  useEffect(() => {
    void load();
    void check();
  }, []);
  if (!st || !r) return msg ? <ErrorMsg error={msg.text} /> : <Spinner text="Lecture des modèles de la clé de la Forge…" />;

  const entry = (m: string) => r.models.find((e) => e.model === m);
  const row = (m: string) => st.models.find((x) => x.model === m);
  /** Modifie un modèle ; il entre au catalogue à la première case cochée (capacités publiées par le proxy proposées). */
  const edit = (m: string, f: (e: Entry) => Entry) => {
    const cur = entry(m) ?? { model: m, uses: [], capabilities: row(m)?.published.documents ? (['documents'] as Cap[]) : [], rank: 50, refused: [] };
    const next = f(cur);
    const empty = !next.uses.length && !next.capabilities.length && next.rank === 50;
    setR({ ...r, models: empty ? r.models.filter((e) => e.model !== m) : entry(m) ? r.models.map((e) => (e.model === m ? next : e)) : [...r.models, next] });
  };
  const toggle = <T,>(list: T[], v: T, on: boolean) => (on ? [...new Set([...list, v])] : list.filter((x) => x !== v));
  const remove = (m: string) => setR({ ...r, models: r.models.filter((e) => e.model !== m) });

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setMsg(null);
    try {
      const x = await api<{ routing: Routing; problems: string[] }>('/api/admin/llm/routing', { method: 'PUT', body: r });
      setR(x.routing);
      setSt({ ...st, routing: x.routing, saved: true, problems: x.problems });
      setMsg({ ok: true, text: 'Modèles enregistrés. Contrôle des clés relancé.' });
      void check();
    } catch (err) {
      setMsg({ ok: false, text: (err as Error).message });
    }
  };

  // Modèles montrés : ceux du catalogue (même indisponibles), puis ceux de la clé de conversation (les autres sur demande).
  const chat = (x: ModelRow) => x.mode === null || x.mode === 'chat' || x.mode === 'responses';
  const shown = st.models.filter((x) => entry(x.model) || showAll || (x.available && chat(x)));
  const hidden = st.models.length - shown.length;
  const problems = (keys ?? []).filter((k) => k.error || USES.some((u) => !k.uses[u].model));
  /** Agents à fichiers : déduit (Agents + Interpréteur, jamais refusé). */
  const codeAgent = (e: Entry | undefined) => Boolean(e && e.uses.includes('agents') && e.capabilities.includes('code') && !e.refused.includes('code'));

  return (
    <form className="carte" onSubmit={save}>
      <h3 style={{ marginTop: 0 }}>Modèles et usages</h3>
      <p className="aide">
        Les modèles sont ceux de la clé de la Forge (carte « Outils similaires »){st.modelsAt ? `, relevés le ${formatDate(st.modelsAt)}` : ''}. Cochez pour chacun les usages
        que la Forge peut lui confier et ce qu’il sait faire. Pour un usage, la Forge prend le premier modèle coché (ordre croissant) ouvert à la clé de
        l’utilisateur, puis le suivant.
      </p>
      {st.modelsError && <div className="message attention">{st.modelsError}</div>}
      {!st.saved && <div className="message info">Rien n’est encore réglé : toutes les demandes passent par le modèle de dernier recours (ci-dessus).</div>}
      {st.problems.length > 0 && (
        <div className="message attention">
          {st.problems.map((p, i) => (
            <div key={i}>{p}</div>
          ))}
        </div>
      )}
      <div className="tableau" style={{ maxHeight: 'none' }}>
        <table className="tableau-modeles">
          <thead>
            <tr>
              <th rowSpan={2}>Modèle</th>
              <th colSpan={CHECKED.length + 1}>Usages</th>
              <th colSpan={CAPS.length}>Capacités</th>
              <th rowSpan={2} title="Le plus petit passe en premier pour un même usage">Ordre</th>
              <th rowSpan={2} />
            </tr>
            <tr>
              {CHECKED.map((u) => (
                <th key={u} title={`${st.labels[u]} — ${st.hints[u]}`}>{SHORT[u]}</th>
              ))}
              <th title={st.hints.agents_code}>{SHORT.agents_code}</th>
              {CAPS.map((c) => (
                <th key={c} title={st.capabilities[c]}>{CAP_SHORT[c]}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {shown.map((x) => {
              const e = entry(x.model);
              return (
                <tr key={x.model} className={x.available ? '' : 'indisponible'}>
                  <td>
                    <span className="mono">{x.model}</span>
                    {!x.available && <span className="badge blocking">indisponible</span>}
                    {x.mode && !chat(x) && <span className="badge">{x.mode}</span>}
                  </td>
                  {CHECKED.map((u) => (
                    <td key={u} className="case">
                      <input
                        type="checkbox"
                        aria-label={`${x.model} : ${st.labels[u]}`}
                        checked={Boolean(e?.uses.includes(u))}
                        disabled={!x.available && !e?.uses.includes(u)}
                        onChange={(ev) => edit(x.model, (c) => ({ ...c, uses: toggle(c.uses, u, ev.target.checked) }))}
                      />
                    </td>
                  ))}
                  <td className="case" title="Déduit : Agents + Interpréteur de code">
                    {codeAgent(e) ? '✓' : ''}
                  </td>
                  {CAPS.map((c) => (
                    <td key={c} className="case">
                      <input
                        type="checkbox"
                        aria-label={`${x.model} : ${st.capabilities[c]}`}
                        checked={Boolean(e?.capabilities.includes(c) && !e.refused.includes(c))}
                        disabled={!x.available && !e?.capabilities.includes(c)}
                        onChange={(ev) =>
                          edit(x.model, (cur) => ({ ...cur, capabilities: toggle(cur.capabilities, c, ev.target.checked), refused: ev.target.checked ? cur.refused.filter((y) => y !== c) : cur.refused }))
                        }
                      />
                      {e?.refused.includes(c) && <div className="badge warning" title="Refusé à l’appel : recochez pour réessayer">refusé</div>}
                      {!e && c !== 'code' && x.published[c] && <div className="aide">publié</div>}
                    </td>
                  ))}
                  <td>
                    <input
                      type="number"
                      min={1}
                      max={99}
                      style={{ width: 56 }}
                      value={e?.rank ?? 50}
                      disabled={!e}
                      onChange={(ev) => edit(x.model, (c) => ({ ...c, rank: Math.min(99, Math.max(1, Number(ev.target.value) || 50)) }))}
                    />
                  </td>
                  <td>
                    {e && !x.available && (
                      <button type="button" className="btn lien petit" onClick={() => remove(x.model)}>
                        Retirer
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {hidden > 0 && (
        <button type="button" className="btn lien petit" onClick={() => setShowAll(true)}>
          Afficher {hidden} autre(s) modèle(s) (embeddings…)
        </button>
      )}
      <p className="aide">
        « PDF, images » et « Internet » sont proposés d’après ce que publie le proxy ; l’interpréteur de code n’y est pas publié : cochez-le pour les modèles qui l’ont.
        Une capacité refusée à l’appel est décochée et marquée « refusé ».
      </p>

      <label className="interrupteur">
        <input type="checkbox" checked={r.userChoice} onChange={(e) => setR({ ...r, userChoice: e.target.checked })} /> Essais : laisser chaque utilisateur imposer son
        modèle (Préférences)
      </label>
      {r.userChoice && <div className="message attention">Le modèle choisi par un utilisateur passe devant ceux de la Forge pour toutes ses demandes.</div>}

      {msg && <div className={`message ${msg.ok ? 'ok' : 'erreur'}`}>{msg.text}</div>}
      <div className="actions">
        <button className="btn" type="submit">Enregistrer</button>
        <button className="btn secondaire" type="button" onClick={() => void load()}>
          Relire les modèles de la clé
        </button>
        <button className="btn secondaire" type="button" disabled={checking} onClick={() => void check()}>
          {checking ? 'Contrôle…' : 'Contrôler les clés'}
        </button>
      </div>

      <h4>Clés virtuelles des utilisateurs</h4>
      {!keys ? (
        <Spinner text="Lecture des modèles de chaque clé…" />
      ) : keys.length === 0 ? (
        <p className="aide">Aucun utilisateur n’a de clé.</p>
      ) : (
        <>
          {problems.length > 0 ? (
            <div className="message attention">
              {problems.length} clé(s) n’ouvrent pas de modèle pour chaque usage : ajoutez les modèles manquants à ces clés dans LiteLLM, ou cochez d’autres modèles.
            </div>
          ) : (
            <div className="message ok">Toutes les clés ouvrent un modèle pour chaque usage.</div>
          )}
          <div className="tableau" style={{ maxHeight: 'none' }}>
            <table>
              <thead>
                <tr>
                  <th>Utilisateur</th>
                  {USES.map((u) => (
                    <th key={u}>{SHORT[u]}</th>
                  ))}
                  <th>Modèles manquants</th>
                </tr>
              </thead>
              <tbody>
                {keys.map((k) => (
                  <tr key={k.userId}>
                    <td>
                      {k.user} <span className="aide">{k.keyHint}</span>
                    </td>
                    {k.error ? (
                      <td colSpan={USES.length + 1} className="aide">
                        {k.error}
                      </td>
                    ) : (
                      <>
                        {USES.map((u) => (
                          <td key={u}>
                            {k.uses[u].model ? (
                              <span className={`badge ${k.uses[u].fallback ? 'warning' : 'published'}`} title={k.uses[u].fallback ? 'Le premier modèle de l’usage n’est pas ouvert à cette clé' : ''}>
                                {k.uses[u].model}
                              </span>
                            ) : (
                              <span className="badge blocking">aucun</span>
                            )}
                          </td>
                        ))}
                        <td className="aide">{k.missing.join(', ') || '—'}</td>
                      </>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </form>
  );
}

interface ModelUsageRow {
  use: string;
  model: string;
  calls: number;
  failures: number;
  avgMs: number | null;
  p90Ms: number | null;
  inputTokens: number;
  outputTokens: number;
  costUsd: number | null;
  configured: boolean;
}

const seconds = (ms: number | null) => (ms === null ? '–' : ms < 10_000 ? `${(ms / 1000).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} s` : `${Math.round(ms / 1000)} s`);

/** Coûts et performances par usage et par modèle : de quoi juger les modèles cochés et leur ordre. */
function ModelUsageCard() {
  const [days, setDays] = useState(30);
  const [data, setData] = useState<{ rows: ModelUsageRow[]; labels: Record<string, string> } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    setData(null);
    api<{ rows: ModelUsageRow[]; labels: Record<string, string> }>(`/api/admin/llm/model-usage?days=${days}`).then(setData, (e: Error) => setError(e.message));
  }, [days]);
  const uses = data ? [...new Set(data.rows.map((r) => r.use))] : [];
  return (
    <div className="carte">
      <h3 style={{ marginTop: 0 }}>Usages par modèle</h3>
      <p className="aide">
        Appels à l’IA de toute la plateforme, regroupés par usage puis par modèle : nombre, échecs, durée (moyenne et 9 appels sur 10 en
        dessous), tokens et coût. Le coût par appel aide à choisir l’ordre des modèles ; « coché » indique le réglage actuel.
      </p>
      <label className="champ" style={{ maxWidth: 240 }}>
        Période
        <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
          <option value={7}>7 derniers jours</option>
          <option value={30}>30 derniers jours</option>
          <option value={90}>90 derniers jours</option>
          <option value={0}>Depuis le début</option>
        </select>
      </label>
      <ErrorMsg error={error} />
      {!data && !error && <Spinner text="Calcul…" />}
      {data && !data.rows.length && <p className="aide">Aucun appel sur la période.</p>}
      {data && data.rows.length > 0 && (
        <div className="tableau" style={{ maxHeight: 'none' }}>
          <table className="tableau-usages">
            <thead>
              <tr>
                <th>Modèle</th>
                <th>Appels</th>
                <th>Échecs</th>
                <th>Durée moy.</th>
                <th>9 sur 10 sous</th>
                <th>Tokens (entrée / sortie)</th>
                <th>Coût</th>
                <th>Coût par appel</th>
              </tr>
            </thead>
            <tbody>
              {uses.map((u) => {
                const rows = data.rows.filter((r) => r.use === u);
                return [
                  <tr key={u} className="groupe">
                    <td colSpan={8}>{data.labels[u] ?? u}</td>
                  </tr>,
                  ...rows.map((r) => {
                    const ok = r.calls - r.failures;
                    const rate = r.calls ? r.failures / r.calls : 0;
                    return (
                      <tr key={`${u}-${r.model}`}>
                        <td>
                          <code>{r.model}</code>
                          {r.configured && <span className="badge ok">coché</span>}
                        </td>
                        <td>{r.calls.toLocaleString('fr-FR')}</td>
                        <td className={rate >= 0.1 ? 'alerte' : ''}>{r.failures ? `${r.failures} (${Math.round(rate * 100)} %)` : '0'}</td>
                        <td>{seconds(r.avgMs)}</td>
                        <td>{seconds(r.p90Ms)}</td>
                        <td>
                          {formatTokens(r.inputTokens)} / {formatTokens(r.outputTokens)}
                        </td>
                        <td>{formatUsd(r.costUsd)}</td>
                        <td>{r.costUsd === null || !ok ? '–' : formatUsd(r.costUsd / ok)}</td>
                      </tr>
                    );
                  }),
                ];
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
