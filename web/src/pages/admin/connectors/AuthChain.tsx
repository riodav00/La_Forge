import { useEffect, useRef, useState } from 'react';
import { api } from '../../../api.ts';
import { ErrorMsg, formatDate } from '../../../components.tsx';
import { AUTH_CHANGED, notifyAuthChanged, openDraftConnection } from '../../../connections.ts';
import type { ConnectorDef } from './types.ts';

interface AuthCheck {
  type: string;
  secrets: { name: string; role: string; configured: boolean; reason: string | null }[];
  available: boolean;
  reason: string | null;
  redirectUri: string | null;
  connection: { connected: boolean; since: string | null; scopes: string | null } | null;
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
 * avant tout enregistrement. Secrets présents sur le serveur, puis selon le type : clé ajoutée aux appels, jeton de la
 * Forge (Client Credentials) ou connexion de l'administrateur avec son compte (Authorization Code). Aucun secret
 * ni jeton n'arrive dans le navigateur : seulement leur état.
 */
export function AuthChain({ connector, invalidReason, intro }: { connector: ConnectorDef; invalidReason?: string | null; intro?: string }) {
  const [check, setCheck] = useState<AuthCheck | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [tick, setTick] = useState(0);
  const key = invalidReason ? '' : JSON.stringify(connector);
  const current = useRef(connector);
  current.current = connector;

  useEffect(() => {
    const again = () => setTick((n) => n + 1);
    window.addEventListener(AUTH_CHANGED, again);
    return () => window.removeEventListener(AUTH_CHANGED, again);
  }, []);

  // Relue quand la définition change (après une courte pause de saisie) ou quand une connexion change.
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

  const secretsReady = check ? check.secrets.every((s) => s.configured) : false;
  return (
    <div className="chaine-auth">
      <div className="titre-section">
        <h4>Chaîne d’authentification</h4>
        {!invalidReason && (
          <button className="btn lien" disabled={busy} onClick={() => setTick((n) => n + 1)} title="Relire l’état, par exemple après avoir complété le fichier .env du serveur">
            Revérifier
          </button>
        )}
      </div>
      <p className="aide">
        {intro ?? 'Vérifiée sur la définition affichée, avant même d’enregistrer.'} Les secrets et les jetons restent sur le serveur : seul leur état est
        montré ; un secret ajouté au fichier .env du serveur est pris en compte sans redémarrer.
      </p>
      {invalidReason ? (
        <p className="aide">{invalidReason}</p>
      ) : !check ? (
        <p className="aide">Vérification…</p>
      ) : (
        <ol className="etapes-auth">
          {check.secrets.map((s) => (
            <li key={s.name} className={s.configured ? 'ok' : 'ko'}>
              <span>
                {s.role[0].toUpperCase() + s.role.slice(1)} <span className="mono">{s.name}</span> :{' '}
                {s.configured ? 'présent sur le serveur.' : <>absent du serveur : ajoutez la ligne <span className="mono">{s.name}=…</span> au fichier .env du serveur, puis « Revérifier ».</>}
                {!s.configured && s.role === 'identifiant du client' && (
                  <span className="aide"> L’identifiant du client n’est pas un secret : vous pouvez aussi le saisir en clair dans « Identifiant du client ».</span>
                )}
                {!s.configured && s.reason && !/absent/i.test(s.reason) && <span className="aide"> ({s.reason})</span>}
              </span>
            </li>
          ))}

          {auth.type === 'api-key' && (
            <li className={secretsReady ? 'ok' : 'attente'}><span>
              La clé est ajoutée à chaque appel, {auth.in === 'query' ? 'paramètre' : 'en-tête'} « {String(auth.name ?? '')} ».
            </span></li>
          )}
          {auth.type === 'bearer' && <li className={secretsReady ? 'ok' : 'attente'}><span>Le jeton est présenté à chaque appel (en-tête Authorization: Bearer).</span></li>}

          {auth.type === 'oauth2-client-credentials' && (
            <li className={secretsReady ? 'attente' : 'ko'}><span>
              Jeton de la Forge auprès de <span className="mono">{String(auth.tokenUrl ?? '')}</span>{' '}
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
            </span></li>
          )}

          {auth.type === 'oauth2-authorization-code' && (
            <>
              <li className="info"><span>
                Adresse de retour à enregistrer chez le fournisseur : <span className="mono">{check.redirectUri}</span>
              </span></li>
              <li className={check.connection?.connected ? 'ok' : secretsReady ? 'attente' : 'ko'}><span>
                Votre compte :{' '}
                {check.connection?.connected ? (
                  <>
                    connecté{check.connection.since ? ` depuis le ${formatDate(check.connection.since)}` : ''}
                    {check.connection.scopes ? ` · étendues : ${check.connection.scopes}` : ''}{' '}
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
                    non connecté{' '}
                    <button className="btn petit" disabled={busy || !check.available} onClick={run(() => connectForTest(connector))}>
                      {busy ? 'Connexion…' : 'Me connecter pour essayer'}
                    </button>
                  </>
                )}
              </span></li>
            </>
          )}

          {!check.available && check.secrets.every((s) => s.configured) && <li className="ko"><span>{check.reason}</span></li>}
          <li className="info"><span>Essayez ensuite chaque opération (« Tester l’appel »).</span></li>
        </ol>
      )}
      {info && <div className="message ok">{info}</div>}
      <ErrorMsg error={error} />
    </div>
  );
}
