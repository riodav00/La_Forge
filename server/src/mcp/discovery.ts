/**
 * Autorisation d'un serveur MCP sans identifiants saisis (spécification MCP, « Authorization ») :
 * 1. le serveur répond 401 avec WWW-Authenticate « resource_metadata » (RFC 9728), sinon adresse bien connue ;
 * 2. métadonnées de la ressource protégée : ressource, serveurs d'autorisation, étendues ;
 * 3. métadonnées du serveur d'autorisation (RFC 8414, à défaut OpenID Connect Discovery) : adresses d'autorisation,
 *    de jeton, d'enregistrement ; PKCE S256 exigé ;
 * 4. enregistrement dynamique de la Forge comme client (RFC 7591) : client public (PKCE seul) si le service l'accepte,
 *    sinon secret du client gardé chiffré par la Forge (jamais affiché).
 *
 * Toutes les adresses sont en HTTPS, sans redirection, avec délai et taille bornés.
 */
import { setStoredSecret } from '../core/secrets.ts';
import { oauthRedirectUri } from '../core/connectors.ts';
import { ConnectorError } from '../connectors/errors.ts';
import { MCP_PROTOCOL_VERSION } from './client.ts';

const TIMEOUT_MS = 15_000;
const MAX_BYTES = 256 * 1024;

export interface DiscoveredAuth {
  type: 'oauth';
  authorizeUrl: string;
  tokenUrl: string;
  clientId: string;
  clientSecret?: string;
  clientAuth: 'basic' | 'body';
  scopes: string[];
  resource: string;
  registration: { endpoint: string; at: string; redirectUri: string };
}

const https = (u: unknown, what: string): string => {
  if (typeof u !== 'string') throw new ConnectorError(`Découverte : ${what} absente.`, 502, 'format');
  let url: URL;
  try {
    url = new URL(u);
  } catch {
    throw new ConnectorError(`Découverte : ${what} illisible.`, 502, 'format');
  }
  if (url.protocol !== 'https:') throw new ConnectorError(`Découverte : ${what} doit être en HTTPS (${url.origin}).`, 502, 'format');
  return url.href;
};

async function readJson(res: Response): Promise<Record<string, unknown> | null> {
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength > MAX_BYTES) throw new ConnectorError('Découverte : réponse trop volumineuse.', 502, 'size');
  try {
    const v = JSON.parse(new TextDecoder().decode(buf)) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function getJson(url: string): Promise<Record<string, unknown> | null> {
  let res: Response;
  try {
    res = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'La-Forge/1.0', 'MCP-Protocol-Version': MCP_PROTOCOL_VERSION }, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    return null;
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  return readJson(res);
}

/** Paramètre resource_metadata d'un en-tête WWW-Authenticate (RFC 9728 §5.1). */
export function resourceMetadataUrl(header: string | null): string | null {
  const m = header?.match(/resource_metadata="([^"]+)"/i);
  return m ? m[1] : null;
}

/** Adresses bien connues : insertion après l'origine (RFC 8414 §3.1, RFC 9728 §3.1), puis à la racine. */
const wellKnown = (base: string, name: string): string[] => {
  const u = new URL(base);
  const path = u.pathname.replace(/\/+$/, '');
  return [...new Set([path && path !== '/' ? `${u.origin}/.well-known/${name}${path}` : null, `${u.origin}/.well-known/${name}`].filter((x): x is string => Boolean(x)))];
};

/** Métadonnées de la ressource protégée : celles qu'annonce le 401, sinon les adresses bien connues. */
async function protectedResource(serverUrl: string): Promise<{ resource: string; servers: string[]; scopes: string[] }> {
  let hinted: string | null = null;
  try {
    const res = await fetch(serverUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'User-Agent': 'La-Forge/1.0', 'MCP-Protocol-Version': MCP_PROTOCOL_VERSION },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'la-forge', version: '1.0' } } }),
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    await res.body?.cancel().catch(() => undefined);
    if (res.status !== 401) throw new ConnectorError(`Le serveur ne demande pas de connexion (réponse ${res.status}) : choisissez « Sans authentification ».`, 400, 'input');
    hinted = resourceMetadataUrl(res.headers.get('www-authenticate'));
  } catch (e) {
    if (e instanceof ConnectorError) throw e;
    throw new ConnectorError('Serveur MCP injoignable pendant la découverte.', 504, 'network');
  }
  for (const url of hinted ? [https(hinted, 'adresse des métadonnées')] : wellKnown(serverUrl, 'oauth-protected-resource')) {
    const doc = await getJson(url);
    if (!doc) continue;
    const servers = Array.isArray(doc.authorization_servers) ? doc.authorization_servers.filter((x): x is string => typeof x === 'string') : [];
    if (!servers.length) continue;
    return {
      resource: typeof doc.resource === 'string' ? https(doc.resource, 'ressource') : serverUrl,
      servers,
      scopes: Array.isArray(doc.scopes_supported) ? doc.scopes_supported.filter((x): x is string => typeof x === 'string').slice(0, 30) : [],
    };
  }
  throw new ConnectorError("Le serveur ne publie pas ses métadonnées d'autorisation (RFC 9728) : saisissez les adresses et l'identifiant du client.", 502, 'format');
}

async function authorizationServer(issuer: string): Promise<Record<string, unknown>> {
  const base = https(issuer, 'serveur d’autorisation');
  for (const url of [...wellKnown(base, 'oauth-authorization-server'), ...wellKnown(base, 'openid-configuration')]) {
    const doc = await getJson(url);
    if (doc && typeof doc.authorization_endpoint === 'string' && typeof doc.token_endpoint === 'string') return doc;
  }
  throw new ConnectorError(`Le serveur d'autorisation ${new URL(base).origin} ne publie pas ses métadonnées (RFC 8414).`, 502, 'format');
}

/**
 * Découvre le service d'autorisation d'un serveur MCP et y enregistre la Forge. adminId : auteur du secret du client
 * éventuel (gardé chiffré sous le nom CONNECTOR_MCP_<ID>_CLIENT_SECRET).
 */
export async function discoverAndRegister(server: { id: string; name: string; url: string }, adminId: number, scopes: string[] = []): Promise<DiscoveredAuth> {
  const pr = await protectedResource(https(server.url, 'adresse du serveur'));
  const as = await authorizationServer(pr.servers[0]);
  const methods = Array.isArray(as.code_challenge_methods_supported) ? as.code_challenge_methods_supported : null;
  if (methods && !methods.includes('S256')) throw new ConnectorError("Le serveur d'autorisation n'accepte pas PKCE S256 : la Forge ne peut pas s'y connecter.", 400, 'input');
  if (typeof as.registration_endpoint !== 'string')
    throw new ConnectorError("Le serveur d'autorisation ne permet pas l'enregistrement automatique (RFC 7591) : saisissez l'identifiant du client fourni par l'éditeur.", 400, 'input');
  const registrationEndpoint = https(as.registration_endpoint, 'adresse d’enregistrement');
  const authMethods = Array.isArray(as.token_endpoint_auth_methods_supported) ? (as.token_endpoint_auth_methods_supported as unknown[]) : ['client_secret_basic'];
  const method = authMethods.includes('none') ? 'none' : authMethods.includes('client_secret_post') ? 'client_secret_post' : 'client_secret_basic';
  const wanted = scopes.length ? scopes : pr.scopes;
  const redirectUri = oauthRedirectUri();

  let res: Response;
  try {
    res = await fetch(registrationEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'La-Forge/1.0' },
      body: JSON.stringify({
        client_name: 'La Forge',
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: method,
        ...(wanted.length ? { scope: wanted.join(' ') } : {}),
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new ConnectorError("Service d'enregistrement du client injoignable.", 504, 'network');
  }
  const reg = await readJson(res);
  if (!res.ok || !reg || typeof reg.client_id !== 'string' || !reg.client_id) {
    const why = reg && typeof reg.error_description === 'string' ? ` : ${reg.error_description.slice(0, 200)}` : reg && typeof reg.error === 'string' ? ` : ${reg.error.slice(0, 60)}` : ` (erreur ${res.status})`;
    throw new ConnectorError(`Enregistrement de la Forge refusé par le serveur d'autorisation${why}.`, 502, 'auth');
  }
  let clientSecret: string | undefined;
  if (typeof reg.client_secret === 'string' && reg.client_secret) {
    clientSecret = `CONNECTOR_MCP_${server.id.toUpperCase().replace(/-/g, '_')}_CLIENT_SECRET`.slice(0, 70);
    setStoredSecret(clientSecret, reg.client_secret, adminId);
  }
  return {
    type: 'oauth',
    authorizeUrl: https(as.authorization_endpoint, 'adresse d’autorisation'),
    tokenUrl: https(as.token_endpoint, 'adresse du jeton'),
    clientId: reg.client_id.slice(0, 200),
    ...(clientSecret ? { clientSecret } : {}),
    clientAuth: method === 'client_secret_basic' ? 'basic' : 'body',
    scopes: wanted,
    resource: pr.resource,
    registration: { endpoint: registrationEndpoint, at: new Date().toISOString(), redirectUri },
  };
}
