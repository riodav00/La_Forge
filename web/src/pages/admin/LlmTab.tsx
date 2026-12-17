import { useEffect, useState, type FormEvent } from 'react';
import { api, type UsageSettings } from '../../api.ts';
import { ErrorMsg, Spinner } from '../../components.tsx';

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
          Modèle par défaut (si l'utilisateur n'en a pas choisi)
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
      <EmbeddingsCard proxy={Boolean(s.endpoint)} models={models} />
      <UsageSettingsCard />
      <div className="message info">
        Les budgets (montant, période) se fixent sur chaque clé virtuelle dans LiteLLM : la Forge les lit (/key/info), les affiche à chaque
        utilisateur et le prévient à 80 % puis à 90 %.
      </div>
      <div className="message info">
        Les clés virtuelles se renseignent pour chaque personne dans l'onglet <strong>Utilisateurs</strong>. Elles sont chiffrées en base et ne sont jamais
        renvoyées au navigateur. Chaque utilisateur choisit ensuite son modèle dans ses <strong>Préférences</strong>.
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
