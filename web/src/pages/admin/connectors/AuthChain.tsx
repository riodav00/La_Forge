import { useEffect, useRef, useState } from 'react';
import { api } from '../../../api.ts';
import { ErrorMsg, formatDate } from '../../../components.tsx';
import { AUTH_CHANGED, notifyAuthChanged, openDraftConnection } from '../../../connections.ts';
import type { ConnectorDef } from './types.ts';

interface AuthCheck {
  type: string;
  available: boolean;
  reason: string | null;
  redirectUri: string | null;
  connection: { connected: boolean; since: string | null; scopes: string | null } | null;
}

interface SecretState {
  name: string;
  configured: boolean;
  reason: string | null;
  source: 'forge' | 'env' | null;
  updatedAt: string | null;
  updatedBy: string | null;
}

interface SecretSlot {
  name: string;
  label: string;
  /** Saisie masquée (secret) ou visible (identifiant du client, qui n'est pas un secret). */
  hidden: boolean;
}

const REF = /^CONNECTOR_[A-Z0-9_]{1,60}$/;

/** Valeurs que la fiche désigne par une référence CONNECTOR_… : ce que l'administrateur doit saisir. */
function secretSlots(auth: ConnectorDef['auth']): SecretSlot[] {
  const a = auth as Record<string, unknown>;
  const slots: SecretSlot[] = [];
  if (auth.type === 'api-key' || auth.type === 'bearer') slots.push({ name: String(a.secret ?? ''), label: auth.type === 'api-key' ? 'Clé d’API' : 'Jeton', hidden: true });
  if (auth.type === 'oauth2-client-credentials' || auth.type === 'oauth2-authorization-code') {
    if (typeof a.clientId === 'string' && a.clientId.startsWith('CONNECTOR_')) slots.push({ name: a.clientId, label: 'Client ID', hidden: false });
    if (typeof a.clientSecret === 'string' && a.clientSecret) slots.push({ name: a.clientSecret, label: 'Client secret', hidden: true });
  }
  return slots.filter((s) => REF.test(s.name));
}

/** Connexion de l'administrateur sur la définition affichée (enregistrée ou non), puis avis aux panneaux d'essai. */
export async function connectForTest(connector: ConnectorDef): Promise<string> {
  const r = await openDraftConnection(connector);
  notifyAuthChanged();
  if (!r.ok) throw new Error(r.message ?? 'Connexion non établie (fenêtre fermée).');
  return 'Vous êtes connecté avec votre compte : les essais des opérations utilisent maintenant votre autorisation.';
}

/**
 * Chaîne d'authentification d'un connecteur, de bout en bout, sur la définition telle qu'à l'écran : dès la création,
 * avant tout enregistrement.
 * 1. Identifiants (clé d'API, Client ID / secret) : saisis ici, chiffrés par le serveur ; jamais relus par le navigateur.
 * 2. Selon le type : clé ajoutée aux appels, jeton de la Forge (Client Credentials) ou connexion de l'administrateur
 *    avec son compte (Authorization Code).
 */
export function AuthChain({ connector, invalidReason, intro }: { connector: ConnectorDef; invalidReason?: string | null; intro?: string }) {
  const [check, setCheck] = useState<AuthCheck | null>(null);
  const [secrets, setSecrets] = useState<SecretState[] | null>(null);
  const [editing, setEditing] = useState(false);
  const [values, setValues] = useState<Record<string, string>>({});
  const [info, setInfo] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [tick, setTick] = useState(0);
  const key = invalidReason ? '' : JSON.stringify(connector);
  const current = useRef(connector);
  current.current = connector;
  const slots = secretSlots(connector.auth);
  const names = slots.map((s) => s.name).join(',');

  useEffect(() => {
    const again = () => setTick((n) => n + 1);
    window.addEventListener(AUTH_CHANGED, again);
    return () => window.removeEventListener(AUTH_CHANGED, again);
  }, []);

  // État des identifiants : indépendant de la validité du reste de la fiche.
  useEffect(() => {
    if (!names) return setSecrets([]);
    let live = true;
    api<SecretState[]>(`/api/admin/connectors/secrets?names=${encodeURIComponent(names)}`).then(
      (r) => live && setSecrets(r),
      (e) => live && setError((e as Error).message),
    );
    return () => {
      live = false;
    };
  }, [names, tick]);

  // Reste de la chaîne : relu quand la définition change (après une courte pause de saisie) ou quand l'état change.
  useEffect(() => {
    if (!key) return setCheck(null);
    let live = true;
    const t = window.setTimeout(() => {
      api<AuthCheck>('/api/admin/connectors/auth/check', { body: { connector: current.current } }).then(
        (r) => live && setCheck(r),
        (e) => live && setError((e as Error).message),
      );
    }, 400);
    return () => {
      live = false;
      window.clearTimeout(t);
    };
  }, [key, tick]);

  if (connector.auth.type === 'none') return null;
  const auth = connector.auth as Record<string, unknown> & { type: string };

  const run = (fn: () => Promise<string>) => async () => {
    setError(null);
    setInfo(null);
    setBusy(true);
    try {
      setInfo(await fn());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
      setTick((n) => n + 1);
    }
  };

  const saveSecrets = run(async () => {
    const filled = slots.filter((s) => (values[s.name] ?? '').trim());
    if (!filled.length) throw new Error('Saisissez au moins une valeur.');
    for (const s of filled) await api(`/api/admin/connectors/secrets/${s.name}`, { method: 'PUT', body: { value: values[s.name] } });
    setValues({});
    setEditing(false);
    notifyAuthChanged();
    return `${filled.map((s) => s.label).join(' et ')} enregistré${filled.length > 1 ? 's' : ''}, chiffré${filled.length > 1 ? 's' : ''} sur le serveur.`;
  });

  const state = (name: string) => secrets?.find((s) => s.name === name);
  const secretsReady = slots.every((s) => state(s.name)?.configured);
  const missing = slots.some((s) => secrets && !state(s.name)?.configured);

  return (
    <div className="chaine-auth">
      <div className="titre-section">
        <h4>Chaîne d’authentification</h4>
        <button className="btn lien" disabled={busy} onClick={() => setTick((n) => n + 1)} title="Relire l’état">
          Revérifier
        </button>
      </div>
      <p className="aide">{intro ?? 'Vérifiée sur la définition affichée, avant même d’enregistrer.'}</p>

      {slots.length > 0 && (
        <div className="identifiants">
          <ol className="etapes-auth">
            {slots.map((s) => {
              const st = state(s.name);
              return (
                <li key={s.name} className={!secrets ? 'attente' : st?.configured ? 'ok' : 'ko'}>
                  <span>
                    {s.label} :{' '}
                    {!secrets
                      ? '…'
                      : st?.configured
                        ? st.source === 'forge'
                          ? `enregistré, chiffré${st.updatedAt ? ` le ${formatDate(st.updatedAt)}` : ''}${st.updatedBy ? ` par ${st.updatedBy}` : ''}.`
                          : 'fourni par le fichier .env du serveur.'
                        : !st?.reason || /non renseigné/.test(st.reason) ? 'non renseigné.' : st.reason}
                    {st?.source === 'forge' && !editing && (
                      <button
                        className="btn lien"
                        disabled={busy}
                        onClick={() => {
                          if (!window.confirm(`Effacer « ${s.label} » de ce connecteur ? Les appels échoueront jusqu’à une nouvelle saisie.`)) return;
                          void run(async () => {
                            await api(`/api/admin/connectors/secrets/${s.name}`, { method: 'DELETE' });
                            notifyAuthChanged();
                            return `${s.label} effacé.`;
                          })();
                        }}
                      >
                        Effacer
                      </button>
                    )}
                  </span>
                </li>
              );
            })}
          </ol>
          {editing ? (
            <form
              className="mire"
              autoComplete="off"
              onSubmit={(e) => {
                e.preventDefault();
                void saveSecrets();
              }}
            >
              {slots.map((s) => (
                <label className="champ" key={s.name}>
                  {s.label}
                  <input
                    type={s.hidden ? 'password' : 'text'}
                    autoComplete={s.hidden ? 'new-password' : 'off'}
                    spellCheck={false}
                    value={values[s.name] ?? ''}
                    placeholder={state(s.name)?.configured ? 'inchangé si vide' : ''}
                    onChange={(e) => setValues((v) => ({ ...v, [s.name]: e.target.value }))}
                  />
                </label>
              ))}
              <div className="actions">
                <button className="btn petit" type="submit" disabled={busy}>
                  {busy ? 'Enregistrement…' : 'Enregistrer (chiffré)'}
                </button>
                <button
                  className="btn secondaire petit"
                  type="button"
                  onClick={() => {
                    setEditing(false);
                    setValues({});
                  }}
                >
                  Annuler
                </button>
                <span className="aide">Envoyées une seule fois au serveur, chiffrées en base ; elles ne sont plus jamais affichées.</span>
              </div>
            </form>
          ) : (
            <div className="actions">
              <button className={missing ? 'btn petit' : 'btn secondaire petit'} onClick={() => setEditing(true)}>
                {missing ? 'Saisir les identifiants' : 'Modifier les identifiants'}
              </button>
            </div>
          )}
        </div>
      )}

      {invalidReason ? (
        <p className="aide">{invalidReason}</p>
      ) : !check ? (
        <p className="aide">Vérification…</p>
      ) : (
        <ol className="etapes-auth">
          {auth.type === 'api-key' && (
            <li className={secretsReady ? 'ok' : 'attente'}>
              <span>La clé est ajoutée à chaque appel, {auth.in === 'query' ? 'paramètre' : 'en-tête'} « {String(auth.name ?? '')} ».</span>
            </li>
          )}
          {auth.type === 'bearer' && (
            <li className={secretsReady ? 'ok' : 'attente'}>
              <span>Le jeton est présenté à chaque appel (en-tête Authorization: Bearer).</span>
            </li>
          )}

          {auth.type === 'oauth2-client-credentials' && (
            <li className={secretsReady ? 'attente' : 'ko'}>
              <span>
                Jeton de la Forge auprès de <span className="mono">{String(auth.tokenUrl ?? '')}</span>
                <button
                  className="btn secondaire petit"
                  disabled={busy || !check.available}
                  onClick={run(async () => {
                    const r = await api<{ expiresInS: number | null; scopes: string | null }>('/api/admin/connectors/auth/token', { body: { connector } });
                    return `Jeton obtenu${r.expiresInS ? `, valable ${Math.round(r.expiresInS / 60)} min` : ''}${r.scopes ? ` · étendues accordées : ${r.scopes}` : ''}.`;
                  })}
                >
                  {busy ? 'Demande…' : 'Obtenir un jeton'}
                </button>
              </span>
            </li>
          )}

          {auth.type === 'oauth2-authorization-code' && (
            <>
              <li className="info">
                <span>
                  Adresse de retour à enregistrer chez le fournisseur : <span className="mono">{check.redirectUri}</span>
                </span>
              </li>
              <li className={check.connection?.connected ? 'ok' : secretsReady ? 'attente' : 'ko'}>
                <span>
                  Votre compte :{' '}
                  {check.connection?.connected ? (
                    <>
                      connecté{check.connection.since ? ` depuis le ${formatDate(check.connection.since)}` : ''}
                      {check.connection.scopes ? ` · étendues : ${check.connection.scopes}` : ''}
                      <button
                        className="btn lien"
                        disabled={busy}
                        onClick={run(async () => {
                          const r = await api<{ revoked: boolean }>('/api/admin/connectors/auth/disconnect', { body: { connector } });
                          notifyAuthChanged();
                          return `Déconnecté${r.revoked ? ' (autorisation révoquée chez le fournisseur)' : ''}.`;
                        })}
                      >
                        Me déconnecter
                      </button>
                    </>
                  ) : (
                    <>
                      non connecté
                      <button className="btn petit" disabled={busy || !check.available} onClick={run(() => connectForTest(connector))}>
                        {busy ? 'Connexion…' : 'Me connecter pour essayer'}
                      </button>
                    </>
                  )}
                </span>
              </li>
            </>
          )}

          {!check.available && secretsReady && (
            <li className="ko">
              <span>{check.reason}</span>
            </li>
          )}
          <li className="info">
            <span>Essayez ensuite chaque opération (« Tester l’appel »).</span>
          </li>
        </ol>
      )}
      {info && <div className="message ok">{info}</div>}
      <ErrorMsg error={error} />
    </div>
  );
}
