/**
 * OAuth 2.0 (RFC 6749) pour les connecteurs : la passerelle obtient le jeton, l'outil ne le voit jamais.
 *
 * - Client Credentials (§4.4) : jeton de l'application, gardé en mémoire seulement, renouvelé avant expiration
 *   ou après un refus 401 ; une seule demande à la fois par connecteur.
 * - Authorization Code (§4.1) + PKCE S256 (RFC 7636) : chaque utilisateur autorise la Forge avec son compte, une fois
 *   par connecteur ; l'autorisation sert à tous ses outils et à ses workflows. Jetons chiffrés en base
 *   (table connector_tokens, core/crypto.ts), renouvelés par le jeton de rafraîchissement (rotation prise en compte).
 *
 * Le parcours d'autorisation : /api/oauth/:connecteur/start (fenêtre de la Forge) → fournisseur → /api/oauth/callback.
 * L'état (state) est aléatoire, à usage unique, valable 10 minutes et lié à l'utilisateur ; un témoin propre au parcours
 * (SameSite=Lax : le témoin de session, Strict, n'accompagne pas le retour du fournisseur) le lie en plus au navigateur.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { all, one, run } from '../core/db.ts';
import { seal, unseal } from '../core/crypto.ts';
import { readSecret } from '../core/secrets.ts';
import { connectorAvailability, connectorRecord, oauthRedirectUri, type Connector, type OAuthAuth } from '../core/connectors.ts';
import { ConnectorError } from './errors.ts';
import { MCP_CONNECTOR, mcpAsConnector, mcpServer } from '../mcp/store.ts';

const PURPOSE = 'connector-tokens';
const TOKEN_TIMEOUT_MS = 15_000;
const TOKEN_MAX_BYTES = 64 * 1024;
/** Marge avant expiration : un jeton qui expire dans moins d'une minute est renouvelé avant l'appel. */
const EARLY_MS = 60_000;
const FLOW_TTL_MS = 10 * 60_000;

type CodeAuth = Extract<OAuthAuth, { type: 'oauth2-authorization-code' }>;

// ------------------------------------------------------------------ Demande de jeton (§3.2, §5)

export interface TokenResponse {
  accessToken: string;
  refreshToken: string | null;
  /** ms depuis 1970 ; null : le fournisseur ne l'a pas indiquée. */
  expiresAt: number | null;
  scopes: string | null;
}

/** Erreur renvoyée par le point de jeton (§5.2) : code OAuth (invalid_grant, invalid_client…). */
export class OAuthError extends ConnectorError {
  constructor(
    message: string,
    readonly oauthCode: string,
  ) {
    super(message, 502, 'auth');
  }
}

/** Empreinte de la configuration d'authentification : une autorisation ne vaut que pour celle-ci. */
export function authBinding(auth: OAuthAuth): string {
  const key = {
    tokenUrl: auth.tokenUrl,
    authorizeUrl: auth.type === 'oauth2-authorization-code' ? auth.authorizeUrl : null,
    clientId: auth.clientId,
    scopes: [...auth.scopes].sort(),
    params: auth.params ?? null,
  };
  return createHash('sha256').update(JSON.stringify(key)).digest('hex').slice(0, 16);
}

const clientId = (auth: OAuthAuth) => (auth.clientId.startsWith('CONNECTOR_') ? readSecret(auth.clientId) : auth.clientId);

/** Encodage application/x-www-form-urlencoded des identifiants du client (§2.3.1). */
const formEncode = (s: string) => encodeURIComponent(s).replace(/%20/g, '+');

export async function requestToken(c: Pick<Connector, 'name'>, auth: OAuthAuth, grant: Record<string, string>): Promise<TokenResponse> {
  const body = new URLSearchParams(grant);
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'Content-Type': 'application/x-www-form-urlencoded',
    'User-Agent': 'La-Forge/1.0',
  };
  const id = clientId(auth);
  const secret = auth.clientSecret ? readSecret(auth.clientSecret) : null;
  if (secret && auth.clientAuth === 'basic') headers.Authorization = `Basic ${Buffer.from(`${formEncode(id)}:${formEncode(secret)}`).toString('base64')}`;
  else {
    body.set('client_id', id);
    if (secret) body.set('client_secret', secret);
  }

  let res: Response;
  try {
    res = await fetch(auth.tokenUrl, { method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS) });
  } catch (e) {
    const timeout = (e as Error).name === 'TimeoutError' || (e as Error).name === 'AbortError';
    throw new ConnectorError(
      timeout ? `Le service d'authentification de « ${c.name} » n'a pas répondu à temps.` : `Service d'authentification de « ${c.name} » injoignable.`,
      504,
      timeout ? 'timeout' : 'network',
    );
  }
  const text = await readText(res, c.name);
  let data: Record<string, unknown> = {};
  try {
    const parsed = text ? JSON.parse(text) : {};
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed as Record<string, unknown>;
  } catch {
    if (res.ok) throw new ConnectorError(`Réponse illisible du service d'authentification de « ${c.name} ».`, 502, 'auth');
  }
  if (!res.ok) {
    const code = typeof data.error === 'string' ? data.error.slice(0, 60) : `http_${res.status}`;
    const detail = typeof data.error_description === 'string' ? ` (${data.error_description.slice(0, 200)})` : '';
    const hint =
      code === 'unsupported_grant_type'
        ? auth.type === 'oauth2-client-credentials'
          ? " Ce fournisseur n'accepte pas « Client Credentials » (compte de la Forge) : choisissez « Authorization Code » (compte de chaque utilisateur) si sa documentation le prévoit."
          : " Ce fournisseur n'accepte pas ce type de demande : vérifiez l'adresse du jeton et le flux prévu par sa documentation."
        : code === 'invalid_client' || code === 'unauthorized_client'
          ? " Vérifiez l'identifiant et le secret du client saisis dans la chaîne d'authentification, et la présentation du client (Basic ou corps)."
          : '';
    throw new OAuthError(`Le service d'authentification de « ${c.name} » a refusé la demande de jeton : ${code}${detail}.${hint}`, code);
  }
  if (typeof data.access_token !== 'string' || !data.access_token)
    throw new ConnectorError(`Le service d'authentification de « ${c.name} » n'a pas fourni de jeton d'accès.`, 502, 'auth');
  // §5.1 : token_type obligatoire ; la Forge ne sait présenter qu'un jeton « Bearer » (RFC 6750).
  if (typeof data.token_type === 'string' && data.token_type.toLowerCase() !== 'bearer')
    throw new ConnectorError(`Jeton de type « ${data.token_type.slice(0, 30)} » non pris en charge (Bearer attendu) pour « ${c.name} ».`, 502, 'auth');
  const expiresIn = Number(data.expires_in);
  return {
    accessToken: data.access_token,
    refreshToken: typeof data.refresh_token === 'string' && data.refresh_token ? data.refresh_token : null,
    expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? Date.now() + expiresIn * 1000 : null,
    scopes: typeof data.scope === 'string' ? data.scope.slice(0, 1000) : null,
  };
}

async function readText(res: Response, name: string): Promise<string> {
  if (Number(res.headers.get('content-length') ?? 0) > TOKEN_MAX_BYTES) throw new ConnectorError(`Réponse d'authentification de « ${name} » trop volumineuse.`, 502, 'auth');
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength > TOKEN_MAX_BYTES) throw new ConnectorError(`Réponse d'authentification de « ${name} » trop volumineuse.`, 502, 'auth');
  return new TextDecoder().decode(buf);
}

const extraParams = (auth: OAuthAuth): Record<string, string> =>
  Object.fromEntries(Object.entries(auth.params ?? {}).filter((e): e is [string, string] => typeof e[1] === 'string' && e[1] !== ''));

/** Indicateur de ressource (RFC 8707) : aussi dans les demandes de jeton, pour un jeton limité à ce service. */
const resourceParam = (auth: OAuthAuth): Record<string, string> => (auth.params?.resource ? { resource: auth.params.resource } : {});

// ------------------------------------------------------------------ Client Credentials (§4.4)

const appTokens = new Map<string, { token: string; expiresAt: number | null }>();
const appInflight = new Map<string, Promise<string>>();

/** Jeton de l'application pour ce connecteur. force : le précédent a été refusé (401), en demander un autre. */
export async function applicationToken(c: Connector, auth: Extract<OAuthAuth, { type: 'oauth2-client-credentials' }>, force = false): Promise<string> {
  const key = `${c.id}:${authBinding(auth)}`;
  const cached = appTokens.get(key);
  if (!force && cached && (cached.expiresAt === null || cached.expiresAt - EARLY_MS > Date.now())) return cached.token;
  const pending = appInflight.get(key);
  if (pending) return pending;
  const p = requestToken(c, auth, { grant_type: 'client_credentials', ...(auth.scopes.length ? { scope: auth.scopes.join(' ') } : {}), ...extraParams(auth) })
    .then((t) => {
      appTokens.set(key, { token: t.accessToken, expiresAt: t.expiresAt });
      return t.accessToken;
    })
    .finally(() => appInflight.delete(key));
  appInflight.set(key, p);
  return p;
}

/** Essai depuis la console : obtenir un jeton, sans jamais le montrer. */
export async function testApplicationToken(c: Connector): Promise<{ expiresInS: number | null; scopes: string | null }> {
  if (c.auth.type !== 'oauth2-client-credentials') throw new ConnectorError("Ce connecteur n'utilise pas Client Credentials.", 400, 'input');
  const t = await requestToken(c, c.auth, { grant_type: 'client_credentials', ...(c.auth.scopes.length ? { scope: c.auth.scopes.join(' ') } : {}), ...extraParams(c.auth) });
  appTokens.set(`${c.id}:${authBinding(c.auth)}`, { token: t.accessToken, expiresAt: t.expiresAt });
  return { expiresInS: t.expiresAt ? Math.round((t.expiresAt - Date.now()) / 1000) : null, scopes: t.scopes };
}

/** Oublier les jetons d'application (fiche modifiée, tests). */
export function forgetApplicationTokens(connectorId?: string) {
  for (const k of [...appTokens.keys()]) if (!connectorId || k.startsWith(`${connectorId}:`)) appTokens.delete(k);
}

// ------------------------------------------------------------------ Authorization Code (§4.1) + PKCE

interface PendingFlow {
  userId: number;
  connectorId: string;
  binding: string;
  verifier: string;
  nonce: string;
  expires: number;
  /** Essai depuis la console d'une définition pas encore enregistrée : c'est elle qui sert au retour. */
  draft?: Connector;
}

const flows = new Map<string, PendingFlow>();
const b64url = (b: Buffer) => b.toString('base64url');

/** Connecteur, ou serveur MCP (« mcp:<id> »), auquel un utilisateur peut connecter son compte. */
export function oauthTarget(id: string): Connector | null {
  const m = MCP_CONNECTOR.exec(id);
  if (m) {
    const s = mcpServer(m[1]);
    return s ? mcpAsConnector(s) : null;
  }
  return connectorRecord(id)?.connector ?? null;
}

/** Message affiché quand l'utilisateur doit (re)connecter la Forge au service. */
export function consentMessage(c: Pick<Connector, 'name'>, why = ''): string {
  return `Connexion au service « ${c.name} » nécessaire${why ? ` (${why})` : ''} : utilisez « Se connecter » dans la panneau « Accès et données » de l’outil, ou dans vos Préférences.`;
}

function codeAuth(c: Connector): CodeAuth {
  if (c.auth.type !== 'oauth2-authorization-code') throw new ConnectorError(`Le service « ${c.name} » ne demande pas de connexion personnelle.`, 400, 'input');
  return c.auth;
}

/**
 * Début du parcours : adresse du fournisseur où envoyer l'utilisateur, et témoin à poser sur son navigateur.
 * test : essai de l'administrateur sur un connecteur encore coupé.
 */
export function startAuthorization(c: Connector, userId: number, opts: { test?: boolean; draft?: boolean } = {}): { url: string; nonce: string } {
  const auth = codeAuth(c);
  const a = connectorAvailability(c, { test: opts.test });
  if (!a.available) throw new ConnectorError(a.reason ?? 'Connecteur indisponible.', 503, 'unavailable');
  const now = Date.now();
  for (const [k, f] of flows) if (f.expires < now) flows.delete(k);
  if (flows.size > 5000) throw new ConnectorError("Trop de connexions en cours : réessayez dans quelques minutes.", 429, 'throttle');

  const state = b64url(randomBytes(32));
  const verifier = b64url(randomBytes(48));
  const nonce = b64url(randomBytes(24));
  flows.set(state, { userId, connectorId: c.id, binding: authBinding(auth), verifier, nonce, expires: now + FLOW_TTL_MS, ...(opts.draft ? { draft: c } : {}) });

  const url = new URL(auth.authorizeUrl);
  const q: Record<string, string> = {
    response_type: 'code',
    client_id: clientId(auth),
    redirect_uri: oauthRedirectUri(),
    state,
    code_challenge: b64url(createHash('sha256').update(verifier).digest()),
    code_challenge_method: 'S256',
    ...(auth.scopes.length ? { scope: auth.scopes.join(' ') } : {}),
    ...extraParams(auth),
  };
  for (const [k, v] of Object.entries(q)) url.searchParams.set(k, v);
  return { url: url.href, nonce };
}

export interface CallbackResult {
  userId: number;
  connectorId: string;
  connectorName: string;
}

/** Erreur du parcours d'autorisation, montrée telle quelle dans la fenêtre de retour. */
export class AuthorizationFlowError extends Error {
  constructor(
    message: string,
    readonly connectorId: string | null = null,
  ) {
    super(message);
  }
}

const sameText = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Retour du fournisseur (§4.1.2) : vérifie l'état et le témoin, échange le code (§4.1.3) et enregistre l'autorisation. */
export async function completeAuthorization(q: { state?: string; code?: string; error?: string; error_description?: string }, nonce: string | undefined): Promise<CallbackResult> {
  const flow = q.state ? flows.get(q.state) : undefined;
  if (q.state) flows.delete(q.state); // usage unique, même en cas d'échec
  if (!flow || flow.expires < Date.now()) throw new AuthorizationFlowError('Demande de connexion expirée ou inconnue : recommencez depuis la Forge.');
  if (!nonce || !sameText(nonce, flow.nonce)) throw new AuthorizationFlowError("Cette connexion n'a pas été demandée depuis ce navigateur : recommencez depuis la Forge.", flow.connectorId);
  const c = flow.draft ?? oauthTarget(flow.connectorId);
  if (!c || c.auth.type !== 'oauth2-authorization-code') throw new AuthorizationFlowError('Connecteur introuvable.', flow.connectorId);
  const auth = codeAuth(c);
  if (q.error) {
    const why = q.error === 'access_denied' ? 'vous avez refusé l\'autorisation' : `${q.error.slice(0, 60)}${q.error_description ? ` — ${q.error_description.slice(0, 200)}` : ''}`;
    throw new AuthorizationFlowError(`Connexion au service « ${c.name} » non établie : ${why}.`, c.id);
  }
  if (!q.code) throw new AuthorizationFlowError(`Connexion au service « ${c.name} » non établie : aucun code reçu.`, c.id);
  if (authBinding(auth) !== flow.binding) throw new AuthorizationFlowError(`La configuration du service « ${c.name} » a changé pendant la connexion : recommencez.`, c.id);
  let t: TokenResponse;
  try {
    t = await requestToken(c, auth, { grant_type: 'authorization_code', code: q.code, redirect_uri: oauthRedirectUri(), code_verifier: flow.verifier, ...resourceParam(auth) });
  } catch (e) {
    throw new AuthorizationFlowError((e as Error).message, c.id);
  }
  saveTokens(flow.userId, c.id, flow.binding, t, null);
  return { userId: flow.userId, connectorId: c.id, connectorName: c.name };
}

interface TokenRow {
  binding: string;
  access_token: string;
  refresh_token: string | null;
  expires_at: number | null;
  scopes: string | null;
  created_at: string;
  updated_at: string;
}

function saveTokens(userId: number, connectorId: string, binding: string, t: TokenResponse, previousRefresh: string | null) {
  const refresh = t.refreshToken ?? previousRefresh; // §6 : sans nouveau jeton de rafraîchissement, l'ancien reste valable
  run(
    `INSERT INTO connector_tokens (user_id, connector_id, binding, access_token, refresh_token, expires_at, scopes)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (user_id, connector_id) DO UPDATE SET binding = excluded.binding, access_token = excluded.access_token,
       refresh_token = excluded.refresh_token, expires_at = excluded.expires_at, scopes = COALESCE(excluded.scopes, connector_tokens.scopes),
       updated_at = datetime('now')`,
    [userId, connectorId, binding, seal(PURPOSE, t.accessToken), refresh ? seal(PURPOSE, refresh) : null, t.expiresAt, t.scopes],
  );
}

const dropTokens = (userId: number, connectorId: string) => run('DELETE FROM connector_tokens WHERE user_id = ? AND connector_id = ?', [userId, connectorId]);

const userInflight = new Map<string, Promise<string>>();

/**
 * Jeton de l'utilisateur pour ce connecteur, renouvelé si besoin. force : l'API a refusé le jeton (401).
 * Sans autorisation valable : ConnectorError consent_required (401), que l'interface transforme en « Se connecter ».
 */
export async function userToken(c: Connector, userId: number, force = false): Promise<string> {
  const auth = codeAuth(c);
  const binding = authBinding(auth);
  const row = one<TokenRow>('SELECT * FROM connector_tokens WHERE user_id = ? AND connector_id = ?', [userId, c.id]);
  if (!row) throw new ConnectorError(consentMessage(c), 401, 'consent_required');
  if (row.binding !== binding) {
    dropTokens(userId, c.id);
    throw new ConnectorError(consentMessage(c, "la configuration du service a changé depuis votre connexion"), 401, 'consent_required');
  }
  const access = unseal(PURPOSE, row.access_token);
  if (access && !force && (row.expires_at === null || row.expires_at - EARLY_MS > Date.now())) {
    run("UPDATE connector_tokens SET last_used_at = datetime('now') WHERE user_id = ? AND connector_id = ?", [userId, c.id]);
    return access;
  }
  const refresh = row.refresh_token ? unseal(PURPOSE, row.refresh_token) : null;
  if (!refresh) {
    dropTokens(userId, c.id);
    throw new ConnectorError(consentMessage(c, force ? 'le service a refusé votre autorisation' : 'votre connexion a expiré'), 401, 'consent_required');
  }
  const key = `${userId}:${c.id}`;
  const pending = userInflight.get(key);
  if (pending) return pending;
  const p = (async () => {
    try {
      const t = await requestToken(c, auth, { grant_type: 'refresh_token', refresh_token: refresh, ...resourceParam(auth) });
      saveTokens(userId, c.id, binding, t, refresh);
      run("UPDATE connector_tokens SET last_used_at = datetime('now') WHERE user_id = ? AND connector_id = ?", [userId, c.id]);
      return t.accessToken;
    } catch (e) {
      // §5.2 : invalid_grant = jeton de rafraîchissement expiré ou révoqué ; il faut se reconnecter.
      if (e instanceof OAuthError && (e.oauthCode === 'invalid_grant' || e.oauthCode === 'unauthorized_client')) {
        dropTokens(userId, c.id);
        throw new ConnectorError(consentMessage(c, 'votre connexion a expiré'), 401, 'consent_required');
      }
      throw e;
    } finally {
      userInflight.delete(key);
    }
  })();
  userInflight.set(key, p);
  return p;
}

/** L'API refuse encore un jeton tout juste renouvelé : l'autorisation ne vaut plus, l'utilisateur doit se reconnecter. */
export function rejectUserAuthorization(c: Connector, userId: number): ConnectorError {
  dropTokens(userId, c.id);
  return new ConnectorError(consentMessage(c, 'le service a refusé votre autorisation'), 401, 'consent_required');
}

export interface ConnectionStatus {
  connector: string;
  name: string;
  provider: string;
  connected: boolean;
  since: string | null;
  scopes: string | null;
  available: boolean;
  reason: string | null;
}

/** État des connexions de l'utilisateur aux connecteurs demandés (panneau « Accès et données » de l’outil, Préférences). */
export function connectionStatuses(userId: number, connectors: Connector[]): ConnectionStatus[] {
  const rows = new Map(
    all<TokenRow & { connector_id: string }>('SELECT * FROM connector_tokens WHERE user_id = ?', [userId]).map((r) => [r.connector_id, r]),
  );
  return connectors
    .filter((c) => c.auth.type === 'oauth2-authorization-code')
    .map((c) => {
      const r = rows.get(c.id);
      const valid = Boolean(r && r.binding === authBinding(c.auth as CodeAuth) && (r.refresh_token || r.expires_at === null || r.expires_at > Date.now()));
      const a = connectorAvailability(c);
      return { connector: c.id, name: c.name, provider: c.provider, connected: valid, since: valid ? r!.created_at : null, scopes: valid ? r!.scopes : null, ...a };
    });
}

/** Déconnexion : révocation chez le fournisseur si elle est prévue (RFC 7009, au mieux), puis effacement. */
export async function disconnect(c: Connector, userId: number): Promise<{ revoked: boolean }> {
  const row = one<TokenRow>('SELECT * FROM connector_tokens WHERE user_id = ? AND connector_id = ?', [userId, c.id]);
  dropTokens(userId, c.id);
  if (!row || c.auth.type !== 'oauth2-authorization-code' || !c.auth.revokeUrl) return { revoked: false };
  const refresh = row.refresh_token ? unseal(PURPOSE, row.refresh_token) : null;
  const token = refresh ?? unseal(PURPOSE, row.access_token);
  if (!token) return { revoked: false };
  try {
    const body = new URLSearchParams({ token, token_type_hint: refresh ? 'refresh_token' : 'access_token' });
    const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'La-Forge/1.0' };
    const secret = c.auth.clientSecret ? readSecret(c.auth.clientSecret) : null;
    if (secret && c.auth.clientAuth === 'basic') headers.Authorization = `Basic ${Buffer.from(`${formEncode(clientId(c.auth))}:${formEncode(secret)}`).toString('base64')}`;
    else {
      body.set('client_id', clientId(c.auth));
      if (secret) body.set('client_secret', secret);
    }
    const res = await fetch(c.auth.revokeUrl, { method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS) });
    await res.arrayBuffer().catch(() => undefined);
    return { revoked: res.ok };
  } catch {
    return { revoked: false };
  }
}

/** Console : nombre d'utilisateurs connectés, et déconnexion de tous (sans révocation individuelle). */
export function connectedUsers(connectorId: string): number {
  return one<{ n: number }>('SELECT COUNT(*) AS n FROM connector_tokens WHERE connector_id = ?', [connectorId])!.n;
}

export function disconnectAll(connectorId: string): number {
  return Number(run('DELETE FROM connector_tokens WHERE connector_id = ?', [connectorId]).changes);
}
