import { useEffect, useState } from 'react';
import { api } from '../api.ts';
import { ErrorMsg, formatDate, Spinner } from '../components.tsx';
import { applySkin, currentSkin, saveSkin, SKINS, type Skin } from '../skin.ts';
import { closeConnection, connectionStatuses, openConnection, type ConnectionStatus } from '../connections.ts';

interface LlmInfo {
  enabled: boolean;
  hasKey: boolean;
  keyHint: string | null;
  keyUnreadable: boolean;
  model: string | null;
  defaultModel: string | null;
  effectiveModel: string | null;
  /** Option d'essai de l'administration : le choix personnel passe devant celui de la Forge. */
  userChoice: boolean;
  files: { vision: boolean; pdf: boolean } | null;
  shareFiles: 'auto' | 'off';
}

export function PreferencesPage() {
  const [info, setInfo] = useState<LlmInfo | null>(null);
  const [models, setModels] = useState<string[] | null>(null);
  const [choice, setChoice] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [caps, setCaps] = useState<{ vision: boolean; pdf: boolean } | null>(null);

  // Capacités du modèle sélectionné (ou du modèle par défaut), pour expliquer le sort des fichiers d'exemple.
  const selected = choice;
  useEffect(() => {
    setCaps(null);
    if (!info?.enabled || !info.hasKey || !selected) return;
    api<{ vision: boolean; pdf: boolean }>(`/api/me/llm/capabilities?model=${encodeURIComponent(selected)}`).then(setCaps, () => setCaps(null));
  }, [info?.enabled, info?.hasKey, selected]);

  useEffect(() => {
    api<LlmInfo>('/api/me/llm').then(
      (i) => {
        setInfo(i);
        setChoice(i.model ?? '');
        if (i.enabled && i.hasKey && i.userChoice) api<{ models: string[] }>('/api/me/llm/models').then((r) => setModels(r.models), (e) => setError(e.message));
      },
      (e) => setError(e.message),
    );
  }, []);

  const save = async () => {
    setError(null);
    setSaved(null);
    try {
      const i = await api<LlmInfo>('/api/me/llm', { method: 'PUT', body: { model: choice || null } });
      setInfo(i);
      setSaved(i.effectiveModel ? `Modèle enregistré : ${i.effectiveModel}.` : 'Préférence enregistrée.');
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div>
      <h1>Préférences</h1>
      <p className="sous-titre">Réglages personnels.</p>
      <ErrorMsg error={error} />
      {saved && <div className="message ok">{saved}</div>}
      {!info ? (
        <Spinner text="Chargement…" />
      ) : (
        <div className="carte">
          <h2 style={{ marginTop: 0 }}>Modèle d'intelligence artificielle</h2>
          {!info.enabled ? (
            <p className="aide">Le modèle est fixé par la plateforme : aucun choix n'est nécessaire.</p>
          ) : !info.hasKey ? (
            <div className="message attention">
              {info.keyUnreadable
                ? "Votre clé d'accès doit être ressaisie par un administrateur."
                : "Aucune clé d'accès au service d'IA ne vous est attribuée : vous ne pouvez pas encore créer d'outil. Contactez un administrateur."}
            </div>
          ) : (
            <>
              <p className="aide">Clé d'accès attribuée par l'administrateur : {info.keyHint}.</p>
              {!info.userChoice ? (
                <p className="aide">
                  La Forge choisit le modèle selon le travail demandé : un modèle léger pour trier une demande, un modèle plus puissant pour fabriquer un outil, un
                  modèle qui sait produire des fichiers pour les agents qui en ont besoin. Ces choix sont réglés par l'administration.
                </p>
              ) : !models ? (
                <Spinner text="Récupération des modèles disponibles…" />
              ) : models.length === 0 ? (
                <div className="message attention">Aucun modèle n'est autorisé pour votre clé.</div>
              ) : (
                <>
                  <label className="champ">
                    Modèle imposé pour vos demandes (essais)
                    <select value={choice} onChange={(e) => setChoice(e.target.value)}>
                      <option value="">Choisi par la Forge selon l’usage</option>
                      {models.map((m) => <option key={m} value={m}>{m}</option>)}
                    </select>
                  </label>
                  {info.model && !models.includes(info.model) && (
                    <div className="message attention">Le modèle enregistré ({info.model}) n'est plus autorisé pour votre clé : choisissez-en un autre.</div>
                  )}
                  {choice && (
                    <p className="aide">
                      {info.shareFiles === 'off'
                        ? "Fichiers d'exemple : l'administrateur a choisi de ne transmettre qu'un résumé, quel que soit le modèle."
                        : !caps
                          ? 'Vérification des capacités du modèle…'
                          : caps.vision || caps.pdf
                            ? `Ce modèle lit les fichiers : vos fichiers d'exemple lui seront transmis (${[caps.vision && 'images', caps.pdf && 'PDF'].filter(Boolean).join(' et ')} tels quels, texte complet des autres documents).`
                            : "Ce modèle ne lit pas de fichiers : seul un résumé de vos fichiers d'exemple lui sera transmis."}
                    </p>
                  )}
                  <div className="actions">
                    <button className="btn" onClick={save}>Enregistrer</button>
                    <span className="aide">{choice ? `Toutes vos demandes passeront par ${choice}.` : 'La Forge choisit le modèle de chaque demande.'}</span>
                  </div>
                </>
              )}
            </>
          )}
        </div>
      )}
      <SkinChoice />
      <ServiceConnections />
    </div>
  );
}

/** Apparence : quatre skins, appliqués tout de suite. Seul l'habillage change. */
function SkinChoice() {
  const [skin, setSkin] = useState<Skin>(currentSkin);
  const [error, setError] = useState<string | null>(null);
  const choose = async (s: Skin) => {
    setError(null);
    const before = skin;
    setSkin(s);
    try {
      await saveSkin(s);
    } catch (e) {
      applySkin(before);
      setSkin(before);
      setError((e as Error).message);
    }
  };
  return (
    <div className="carte">
      <h2 style={{ marginTop: 0 }}>Apparence</h2>
      <p className="aide">Change seulement l’habillage : les écrans, les boutons et leur place restent les mêmes. Le choix vous suit sur tous vos postes.</p>
      <ErrorMsg error={error} />
      <div className="choix-skins" role="radiogroup" aria-label="Apparence">
        {SKINS.map((s) => (
          <button
            key={s.id}
            type="button"
            role="radio"
            aria-checked={skin === s.id}
            className={`carte carte-choix choix-skin${skin === s.id ? ' choisie' : ''}`}
            onClick={() => void choose(s.id)}
          >
            <span className={`apercu-skin apercu-${s.id}`} aria-hidden="true">
              <i />
              <b />
              <b />
            </span>
            <strong>{s.label}</strong>
            <span className="aide">{s.description}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

/**
 * Connexions personnelles aux services (OAuth 2.0) : les mêmes que dans la zone « Accès » des outils. Utile aux
 * workflows, qui s'exécutent avec la connexion de la personne qui les lance et n'ont pas de zone d'accès.
 */
function ServiceConnections() {
  const [list, setList] = useState<ConnectionStatus[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const load = () => connectionStatuses().then(setList, (e) => setError((e as Error).message));
  useEffect(() => {
    load();
  }, []);
  if (!list) return error ? <ErrorMsg error={error} /> : null;
  const act = (fn: () => Promise<string | null>) => async () => {
    setError(null);
    setInfo(null);
    try {
      setInfo(await fn());
    } catch (e) {
      setError((e as Error).message);
    }
    await load();
  };
  return (
    <div className="carte">
      <h2 style={{ marginTop: 0 }}>Connexions aux services</h2>
      <p className="aide">
        Les services qui demandent votre propre compte s'affichent ici. Une connexion sert à tous vos outils et à vos workflows ;
        la Forge garde l'autorisation sur son serveur, jamais dans les outils.
      </p>
      {list.length === 0 && (
        <p className="aide">
          Aucun service actif du catalogue ne demande votre compte pour l'instant. Les services interrogés avec le compte de la
          Forge (OAuth « Client Credentials », clé d'API) n'ont rien à connecter : leurs identifiants sont gérés par l'administration.
        </p>
      )}
      <ErrorMsg error={error} />
      {info && <div className="message ok">{info}</div>}
      <table>
        <tbody>
          {list.map((c) => (
            <tr key={c.connector}>
              <td>
                <strong>{c.name}</strong>
                {c.provider && <span className="aide"> · {c.provider}</span>}
              </td>
              <td>
                {c.connected ? `Connecté${c.since ? ` depuis le ${formatDate(c.since)}` : ''}` : 'Non connecté'}
                {!c.available && <div className="aide">Indisponible : {c.reason}</div>}
              </td>
              <td style={{ textAlign: 'right' }}>
                {c.connected ? (
                  <button className="btn petit lien" onClick={act(async () => (await closeConnection(c.connector), `Déconnecté de « ${c.name} ».`))}>Se déconnecter</button>
                ) : (
                  <button
                    className="btn petit"
                    disabled={!c.available}
                    onClick={act(async () => {
                      const r = await openConnection(c.connector);
                      const now = (await connectionStatuses([c.connector]))[0];
                      if (!now?.connected) throw new Error(r.message ?? 'Connexion non établie.');
                      return `Connecté à « ${c.name} ».`;
                    })}
                  >
                    Se connecter
                  </button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
