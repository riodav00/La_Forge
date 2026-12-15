/**
 * Connecteurs OAuth 2.0 (RFC 6749) : Client Credentials et Authorization Code + PKCE, avec un faux fournisseur
 * (fetch simulé). Aucun appel réseau réel ; les jetons ne quittent jamais le serveur.
 */
import { createHash } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { seedUsers, type User } from '../src/core/auth.ts';
import { ConnectorSchema, connectorRecord, currentConnectors, oauthRedirectUri, saveConnector, setConnectorStatus } from '../src/core/connectors.ts';
import { getDb, one, run } from '../src/core/db.ts';
import { callOperation } from '../src/connectors/gateway.ts';
import { forgetApplicationTokens } from '../src/connectors/oauth.ts';
import { readOpenApi } from '../src/connectors/openapi.ts';
import { buildApp } from '../src/http/server.ts';
import { loadModules } from '../src/modules/registry.ts';

let alice: User;
let bob: User;
let admin: User;

// ------------------------------------------------------------------ Faux fournisseur

interface Provider {
  tokenCalls: { grant: string; auth: string | null; body: Record<string, string> }[];
  apiCalls: string[];
  issuedCodes: Map<string, { challenge: string; redirect: string }>;
  validRefresh: Set<string>;
  revokedAccess: Set<string>;
  revoked: string[];
  seq: number;
  expiresIn: number;
}
let p: Provider;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const headers = new Headers(init?.headers);
  if (url.href === 'https://auth.test/token') {
    const body = Object.fromEntries(new URLSearchParams(String(init?.body)));
    p.tokenCalls.push({ grant: body.grant_type, auth: headers.get('authorization'), body });
    const n = ++p.seq;
    if (body.grant_type === 'client_credentials') return json({ access_token: `app-${n}`, token_type: 'Bearer', expires_in: p.expiresIn, scope: body.scope });
    if (body.grant_type === 'authorization_code') {
      const issued = p.issuedCodes.get(body.code);
      p.issuedCodes.delete(body.code);
      const challenge = createHash('sha256').update(body.code_verifier ?? '').digest('base64url');
      if (!issued || issued.challenge !== challenge || issued.redirect !== body.redirect_uri) return json({ error: 'invalid_grant' }, 400);
      p.validRefresh.add(`r-${n}`);
      return json({ access_token: `user-${n}`, token_type: 'bearer', expires_in: p.expiresIn, refresh_token: `r-${n}`, scope: 'crm.read' });
    }
    if (body.grant_type === 'refresh_token') {
      if (!p.validRefresh.delete(body.refresh_token)) return json({ error: 'invalid_grant', error_description: 'expired' }, 400);
      p.validRefresh.add(`r-${n}`); // rotation
      return json({ access_token: `user-${n}`, token_type: 'Bearer', expires_in: p.expiresIn, refresh_token: `r-${n}` });
    }
    return json({ error: 'unsupported_grant_type' }, 400);
  }
  if (url.href === 'https://auth.test/revoke') {
    p.revoked.push(Object.fromEntries(new URLSearchParams(String(init?.body))).token);
    return new Response(null, { status: 200 });
  }
  if (url.origin === 'https://api.test') {
    const token = (headers.get('authorization') ?? '').replace(/^Bearer /, '');
    p.apiCalls.push(token);
    if (!token || p.revokedAccess.has(token)) return json({ error: 'invalid_token' }, 401);
    return json({ token_seen: token.split('-')[0], items: [1, 2] });
  }
  throw new Error(`URL inattendue : ${url.href}`);
});

/** Le fournisseur valide l'autorisation : il renvoie l'utilisateur vers la Forge avec un code. */
function approve(location: string): { state: string; code: string } {
  const u = new URL(location);
  const code = `code-${++p.seq}`;
  p.issuedCodes.set(code, { challenge: u.searchParams.get('code_challenge')!, redirect: u.searchParams.get('redirect_uri')! });
  return { state: u.searchParams.get('state')!, code };
}

// ------------------------------------------------------------------ Fiches

const OPS = [{ id: 'lister', label: 'Lister', method: 'GET', path: '/items', input: {}, output: {} }];
const APP = {
  id: 'paie',
  name: 'Paie',
  baseUrl: 'https://api.test',
  auth: { type: 'oauth2-client-credentials', tokenUrl: 'https://auth.test/token', clientId: 'forge-app', clientSecret: 'CONNECTOR_PAIE_SECRET', scopes: ['paie.read'] },
  operations: OPS,
};
const USER = {
  id: 'crm',
  name: 'CRM',
  baseUrl: 'https://api.test',
  auth: {
    type: 'oauth2-authorization-code',
    authorizeUrl: 'https://auth.test/authorize',
    tokenUrl: 'https://auth.test/token',
    revokeUrl: 'https://auth.test/revoke',
    clientId: 'CONNECTOR_CRM_ID',
    clientSecret: 'CONNECTOR_CRM_SECRET',
    clientAuth: 'body',
    scopes: ['crm.read', 'offline_access'],
  },
  operations: OPS,
};

function install(def: object) {
  const c = ConnectorSchema.parse(def);
  const exists = one('SELECT 1 AS x FROM connectors WHERE id = ?', [c.id]);
  saveConnector(c, admin.id, { comment: 'test', create: !exists });
  setConnectorStatus(c.id, 'active');
}

async function session(username: string) {
  const app = await buildApp();
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: username } });
  const sid = login.cookies.find((c) => c.name === 'forge_sid')!.value;
  return { app, cookies: { forge_sid: sid } };
}

/** Parcours complet : démarrage dans la Forge, accord chez le fournisseur, retour. */
async function connect(username: string, connector = 'crm') {
  const { app, cookies } = await session(username);
  const start = await app.inject({ url: `/api/oauth/${connector}/start`, cookies });
  expect(start.statusCode, start.body).toBe(302);
  const flowCookie = start.cookies.find((c) => c.name === 'forge_oauth')!;
  const { state, code } = approve(start.headers.location as string);
  // Retour du fournisseur : le témoin de session (Strict) n'est pas envoyé, seulement celui du parcours (Lax).
  const back = await app.inject({ url: `/api/oauth/callback?code=${code}&state=${state}`, cookies: { forge_oauth: flowCookie.value } });
  return { app, cookies, start, back, flowCookie, state };
}

beforeAll(async () => {
  getDb();
  seedUsers();
  await loadModules();
  const u = (name: string) => one<User>('SELECT id, username, display_name, role, active FROM users WHERE username = ?', [name])!;
  alice = u('alice');
  bob = u('bob');
  admin = u('admin');
  vi.stubGlobal('fetch', fetchMock);
  process.env.CONNECTOR_PAIE_SECRET = 'secret-paie';
  process.env.CONNECTOR_CRM_ID = 'forge-crm';
  process.env.CONNECTOR_CRM_SECRET = 'secret-crm';
  install(APP);
  install(USER);
});
beforeEach(() => {
  p = { tokenCalls: [], apiCalls: [], issuedCodes: new Map(), validRefresh: new Set(), revokedAccess: new Set(), revoked: [], seq: 0, expiresIn: 3600 };
  fetchMock.mockClear();
  forgetApplicationTokens();
});
afterEach(() => run('DELETE FROM connector_tokens'));
afterAll(() => {
  vi.unstubAllGlobals();
  delete process.env.CONNECTOR_PAIE_SECRET;
  delete process.env.CONNECTOR_CRM_ID;
  delete process.env.CONNECTOR_CRM_SECRET;
});

const ctx = (userId: number | null) => ({ userId, declared: null, test: {} });

describe('déclaration', () => {
  it('URL en HTTPS, secrets nommés CONNECTOR_…, identifiant de client en clair permis', () => {
    expect(ConnectorSchema.safeParse(APP).success).toBe(true);
    const bad = (auth: object) => ConnectorSchema.safeParse({ ...APP, auth: { ...APP.auth, ...auth } }).success;
    expect(bad({ tokenUrl: 'http://auth.test/token' })).toBe(false);
    expect(bad({ clientSecret: 'secret-en-clair' })).toBe(false);
    expect(bad({ clientId: 'CONNECTOR_mal_nomme' })).toBe(false);
    expect(bad({ params: { prompt: 'none' } })).toBe(false); // seuls audience et resource
    expect(ConnectorSchema.safeParse({ ...USER, auth: { ...USER.auth, clientSecret: undefined } }).success).toBe(true); // client public + PKCE
  });

  it('indisponible tant que les secrets manquent', async () => {
    const { connectorAvailability } = await import('../src/core/connectors.ts');
    const crm = currentConnectors().content.connectors.find((c) => c.id === 'crm')!;
    delete process.env.CONNECTOR_CRM_SECRET;
    try {
      expect(connectorAvailability(crm).reason).toMatch(/CONNECTOR_CRM_SECRET absent/);
    } finally {
      process.env.CONNECTOR_CRM_SECRET = 'secret-crm';
    }
  });
});

describe('import OpenAPI', () => {
  it('reprend les flux OAuth 2.0 utilisables (OpenAPI 3 et Swagger 2), écarte implicit et password', () => {
    const v3 = readOpenApi({
      openapi: '3.0.0',
      info: { title: 'CRM', version: '1' },
      paths: {},
      components: {
        securitySchemes: {
          oauth: {
            type: 'oauth2',
            flows: {
              clientCredentials: { tokenUrl: 'https://auth.test/token', scopes: { 'crm.read': 'lecture' } },
              authorizationCode: { authorizationUrl: 'https://auth.test/authorize', tokenUrl: 'https://auth.test/token', scopes: { 'crm.read': '', 'crm.write': '' } },
              implicit: { authorizationUrl: 'https://auth.test/authorize', scopes: {} },
            },
          },
        },
      },
    });
    expect(v3.oauth).toEqual([
      { flow: 'client-credentials', tokenUrl: 'https://auth.test/token', scopes: ['crm.read'] },
      { flow: 'authorization-code', tokenUrl: 'https://auth.test/token', authorizeUrl: 'https://auth.test/authorize', scopes: ['crm.read', 'crm.write'] },
    ]);
    expect(v3.security[0]).toMatch(/OAuth 2\.0 — Client Credentials .* Authorization Code/);
    const v2 = readOpenApi({ swagger: '2.0', info: { title: 'x', version: '1' }, paths: {}, securityDefinitions: { o: { type: 'oauth2', flow: 'password', tokenUrl: 'https://a.test/t' } } });
    expect(v2.oauth).toEqual([]);
    expect(v2.security[0]).toMatch(/non pris en charge/);
  });
});

describe('Client Credentials', () => {
  it("jeton de l'application : authentification Basic, étendues, mis en cache jusqu'à expiration", async () => {
    const r1 = await callOperation('paie.lister', {}, ctx(alice.id));
    const r2 = await callOperation('paie.lister', {}, ctx(bob.id));
    expect(r1.value).toMatchObject({ token_seen: 'app' });
    expect(r2.value).toMatchObject({ token_seen: 'app' });
    expect(p.tokenCalls).toHaveLength(1);
    expect(p.tokenCalls[0]).toMatchObject({ grant: 'client_credentials', auth: `Basic ${Buffer.from('forge-app:secret-paie').toString('base64')}`, body: { scope: 'paie.read' } });
    expect(p.tokenCalls[0].body.client_secret).toBeUndefined();
  });

  it('jeton bientôt expiré : renouvelé avant l\'appel ; jeton refusé (401) : un seul nouvel essai', async () => {
    p.expiresIn = 30; // moins que la marge d'une minute
    await callOperation('paie.lister', {}, ctx(alice.id));
    await callOperation('paie.lister', {}, ctx(alice.id));
    expect(p.tokenCalls).toHaveLength(2);

    p.expiresIn = 3600;
    forgetApplicationTokens();
    await callOperation('paie.lister', {}, ctx(alice.id));
    p.revokedAccess.add(p.apiCalls.at(-1)!);
    const r = await callOperation('paie.lister', {}, ctx(alice.id));
    expect(r.value).toMatchObject({ token_seen: 'app' });
    expect(p.tokenCalls).toHaveLength(4);
  });

  it('refus du point de jeton : message explicite, sans secret', async () => {
    fetchMock.mockImplementationOnce(async () => json({ error: 'invalid_client', error_description: 'bad secret' }, 401));
    const e = await callOperation('paie.lister', {}, ctx(alice.id)).catch((x: Error) => x);
    expect((e as Error).message).toBe("Le service d'authentification de « Paie » a refusé la demande de jeton : invalid_client (bad secret).");
    expect((e as Error).message).not.toContain('secret-paie');
  });

  it("console : essai d'obtention d'un jeton, sans jamais le montrer", async () => {
    const { app, cookies } = await session('admin');
    const r = await app.inject({ method: 'POST', url: '/api/admin/connectors/paie/oauth/test-token', cookies });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toEqual({ expiresInS: 3600, scopes: 'paie.read' });
    expect(r.body).not.toContain('app-');
  });
});

describe('Authorization Code + PKCE', () => {
  it("sans connexion : appel refusé avec le code consent_required et l'invitation à se connecter", async () => {
    const e = (await callOperation('crm.lister', {}, ctx(alice.id)).catch((x) => x)) as { code: string; status: number; message: string };
    expect(e).toMatchObject({ code: 'consent_required', status: 401 });
    expect(e.message).toMatch(/Connexion au service « CRM » nécessaire.*Se connecter/);
    expect(p.apiCalls).toHaveLength(0);
  });

  it('parcours : redirection avec état, PKCE S256 et étendues ; retour ; jetons chiffrés ; appel avec le jeton de l\'utilisateur', async () => {
    const { start, back } = await connect('alice');
    const loc = new URL(start.headers.location as string);
    expect(loc.origin + loc.pathname).toBe('https://auth.test/authorize');
    expect(Object.fromEntries(loc.searchParams)).toMatchObject({
      response_type: 'code',
      client_id: 'forge-crm',
      redirect_uri: oauthRedirectUri(),
      code_challenge_method: 'S256',
      scope: 'crm.read offline_access',
    });
    expect(loc.searchParams.get('state')!.length).toBeGreaterThanOrEqual(40);
    expect(start.cookies.find((c) => c.name === 'forge_oauth')).toMatchObject({ httpOnly: true, sameSite: 'Lax', path: '/api/oauth' });

    expect(back.statusCode).toBe(200);
    expect(back.body).toContain('Connexion établie');
    expect(back.headers['content-security-policy']).toMatch(/script-src 'sha256-/);
    expect(back.body).not.toMatch(/user-\d|r-\d/); // aucun jeton dans la page
    // Client authentifié dans le corps (clientAuth: body), avec le code_verifier.
    expect(p.tokenCalls[0]).toMatchObject({ grant: 'authorization_code', auth: null, body: { client_id: 'forge-crm', client_secret: 'secret-crm' } });

    const row = one<{ access_token: string; refresh_token: string }>('SELECT access_token, refresh_token FROM connector_tokens WHERE user_id = ?', [alice.id])!;
    expect(row.access_token).toMatch(/^v1:/);
    expect(row.access_token).not.toContain('user-');

    const r = await callOperation('crm.lister', {}, ctx(alice.id));
    expect(r.value).toMatchObject({ token_seen: 'user' });
    // bob n'en profite pas : chacun son autorisation.
    await expect(callOperation('crm.lister', {}, ctx(bob.id))).rejects.toMatchObject({ code: 'consent_required' });
  });

  it("refuse un retour rejoué, sans le témoin du navigateur, ou après un refus de l'utilisateur", async () => {
    const { app, flowCookie, state, back } = await connect('alice');
    expect(back.body).toContain('Connexion établie');
    const replay = await app.inject({ url: `/api/oauth/callback?code=x&state=${state}`, cookies: { forge_oauth: flowCookie.value } });
    expect(replay.body).toContain('expirée ou inconnue');

    const { cookies } = await session('bob');
    const s2 = await app.inject({ url: '/api/oauth/crm/start', cookies });
    const { state: st2, code } = approve(s2.headers.location as string);
    const noCookie = await app.inject({ url: `/api/oauth/callback?code=${code}&state=${st2}` });
    expect(noCookie.body).toContain("n&#39;a pas été demandée depuis ce navigateur");

    const s3 = await app.inject({ url: '/api/oauth/crm/start', cookies });
    const st3 = new URL(s3.headers.location as string).searchParams.get('state');
    const denied = await app.inject({ url: `/api/oauth/callback?error=access_denied&state=${st3}`, cookies: { forge_oauth: s3.cookies.find((c) => c.name === 'forge_oauth')!.value } });
    expect(denied.body).toContain("vous avez refusé l&#39;autorisation");
    expect(one('SELECT 1 AS x FROM connector_tokens WHERE user_id = ?', [bob.id])).toBeUndefined();
  });

  it('jeton expiré : renouvelé par le jeton de rafraîchissement (rotation) ; rafraîchissement refusé : reconnexion demandée', async () => {
    p.expiresIn = 30;
    await connect('alice');
    await callOperation('crm.lister', {}, ctx(alice.id));
    expect(p.tokenCalls.map((t) => t.grant)).toEqual(['authorization_code', 'refresh_token']);
    const first = p.tokenCalls[1].body.refresh_token;
    await callOperation('crm.lister', {}, ctx(alice.id));
    expect(p.tokenCalls[2].body.refresh_token).not.toBe(first); // le nouveau jeton de rafraîchissement est utilisé

    p.validRefresh.clear();
    await expect(callOperation('crm.lister', {}, ctx(alice.id))).rejects.toMatchObject({ code: 'consent_required', message: expect.stringMatching(/votre connexion a expiré/) });
    expect(one('SELECT 1 AS x FROM connector_tokens WHERE user_id = ?', [alice.id])).toBeUndefined();
  });

  it("autorisation révoquée chez le fournisseur : l'API refuse même un jeton renouvelé, reconnexion demandée", async () => {
    await connect('alice');
    const provider = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => (String(input).startsWith('https://api.test') ? json({ error: 'invalid_token' }, 401) : provider(input, init)));
    try {
      await expect(callOperation('crm.lister', {}, ctx(alice.id))).rejects.toMatchObject({ code: 'consent_required', message: expect.stringMatching(/le service a refusé votre autorisation/) });
      expect(p.tokenCalls.map((t) => t.grant)).toEqual(['authorization_code', 'refresh_token']); // un seul renouvellement tenté
      expect(one('SELECT 1 AS x FROM connector_tokens WHERE user_id = ?', [alice.id])).toBeUndefined();
    } finally {
      fetchMock.mockImplementation(provider);
    }
  });

  it("état des connexions, déconnexion avec révocation, changement de configuration = reconnexion", async () => {
    const { app, cookies } = await connect('alice');
    let st = (await app.inject({ url: '/api/connectors/connections?ids=crm,paie', cookies })).json();
    expect(st).toEqual([expect.objectContaining({ connector: 'crm', name: 'CRM', connected: true, scopes: 'crm.read', available: true })]);
    expect(JSON.stringify(st)).not.toMatch(/user-\d|r-\d/);

    const out = await app.inject({ method: 'POST', url: '/api/connectors/crm/oauth/disconnect', cookies });
    expect(out.json()).toEqual({ revoked: true });
    expect(p.revoked[0]).toMatch(/^r-/);
    st = (await app.inject({ url: '/api/connectors/connections', cookies })).json();
    expect(st[0].connected).toBe(false);

    await connect('alice');
    install({ ...USER, auth: { ...USER.auth, scopes: ['crm.read', 'crm.write', 'offline_access'] } });
    try {
      await expect(callOperation('crm.lister', {}, ctx(alice.id))).rejects.toMatchObject({ code: 'consent_required', message: expect.stringMatching(/configuration du service a changé/) });
    } finally {
      install(USER);
    }
  });

  it('console : nombre de connectés, déconnexion de tous ; un workflow sans utilisateur est refusé', async () => {
    await connect('alice');
    await connect('bob');
    const { app, cookies } = await session('admin');
    expect((await app.inject({ url: '/api/admin/connectors/crm/oauth', cookies })).json()).toEqual({ redirectUri: oauthRedirectUri(), connectedUsers: 2 });
    expect((await app.inject({ method: 'POST', url: '/api/admin/connectors/crm/oauth/disconnect-all', cookies })).json()).toEqual({ disconnected: 2 });
    await expect(callOperation('crm.lister', {}, ctx(null))).rejects.toMatchObject({ code: 'consent_required' });
  });

  it("la console renvoie le code consent_required à l'interface, qui propose « Se connecter »", async () => {
    const { app, cookies } = await session('admin');
    const r = await app.inject({ method: 'POST', url: '/api/admin/connectors/test', cookies, payload: { operation: 'crm.lister', input: {} } });
    expect(r.statusCode).toBe(401);
    expect(r.json()).toMatchObject({ code: 'consent_required', error: expect.stringMatching(/Connexion au service « CRM »/) });
    // Essai de l'administrateur : il se connecte lui-même, puis l'appel passe avec SON jeton.
    await connect('admin');
    const ok = await app.inject({ method: 'POST', url: '/api/admin/connectors/test', cookies, payload: { operation: 'crm.lister', input: {} } });
    expect(ok.json()).toMatchObject({ value: { token_seen: 'user' } });
  });
});

describe("chaîne d'authentification dès la création (fiche non enregistrée)", () => {
  const DRAFT = { ...USER, id: 'crm-neuf', name: 'CRM neuf' };

  it("état : secrets présents ou absents, adresse de retour, connexion de l'administrateur ; réservé à l'administration", async () => {
    const { app, cookies } = await session('admin');
    const missing = { ...DRAFT, auth: { ...DRAFT.auth, clientSecret: 'CONNECTOR_ABSENT_SECRET' } };
    const r1 = (await app.inject({ method: 'POST', url: '/api/admin/connectors/auth/check', cookies, payload: { connector: missing } })).json();
    expect(r1).toMatchObject({ type: 'oauth2-authorization-code', available: false, redirectUri: oauthRedirectUri(), connection: { connected: false } });
    expect(r1.secrets).toEqual([
      { name: 'CONNECTOR_CRM_ID', role: 'identifiant du client', configured: true, reason: null },
      { name: 'CONNECTOR_ABSENT_SECRET', role: 'secret du client', configured: false, reason: expect.any(String) },
    ]);
    expect(JSON.stringify(r1)).not.toContain('secret-crm');
    const alice = await session('alice');
    const forbidden = await alice.app.inject({ method: 'POST', url: '/api/admin/connectors/auth/check', cookies: alice.cookies, payload: { connector: DRAFT } });
    expect(forbidden.statusCode).toBe(403);
  });

  it("Authorization Code : connexion sur la définition affichée, puis essai de l'opération avant enregistrement", async () => {
    const { app, cookies } = await session('admin');
    expect(connectorRecord('crm-neuf')).toBeNull();
    const before = await app.inject({ method: 'POST', url: '/api/admin/connectors/test', cookies, payload: { operation: 'crm-neuf.lister', input: {}, connector: DRAFT } });
    expect(before.json()).toMatchObject({ code: 'consent_required' });

    const start = await app.inject({ method: 'POST', url: '/api/admin/connectors/auth/connect', cookies, payload: { connector: DRAFT } });
    expect(start.statusCode, start.body).toBe(200);
    const flowCookie = start.cookies.find((c) => c.name === 'forge_oauth')!;
    expect(flowCookie).toMatchObject({ httpOnly: true, sameSite: 'Lax', path: '/api/oauth' });
    const { state, code } = approve(start.json().url);
    const back = await app.inject({ url: `/api/oauth/callback?code=${code}&state=${state}`, cookies: { forge_oauth: flowCookie.value } });
    expect(back.body).toContain('Connexion établie');

    const check = (await app.inject({ method: 'POST', url: '/api/admin/connectors/auth/check', cookies, payload: { connector: DRAFT } })).json();
    expect(check.connection).toMatchObject({ connected: true });
    const ok = await app.inject({ method: 'POST', url: '/api/admin/connectors/test', cookies, payload: { operation: 'crm-neuf.lister', input: {}, connector: DRAFT } });
    expect(ok.json()).toMatchObject({ value: { token_seen: 'user' } });

    // Enregistrée telle quelle : la connexion de l'administrateur reste valable.
    install(DRAFT);
    expect((await app.inject({ url: '/api/connectors/connections?ids=crm-neuf', cookies })).json()[0]).toMatchObject({ connected: true });
    const out = await app.inject({ method: 'POST', url: '/api/admin/connectors/auth/disconnect', cookies, payload: { connector: DRAFT } });
    expect(out.json()).toEqual({ revoked: true });
  });

  it('Client Credentials : jeton obtenu sur la définition affichée ; refus clair sans secret', async () => {
    const { app, cookies } = await session('admin');
    const draft = { ...APP, id: 'paie-neuve' };
    const r = await app.inject({ method: 'POST', url: '/api/admin/connectors/auth/token', cookies, payload: { connector: draft } });
    expect(r.json()).toEqual({ expiresInS: 3600, scopes: 'paie.read' });
    const ko = await app.inject({ method: 'POST', url: '/api/admin/connectors/auth/token', cookies, payload: { connector: { ...draft, auth: { ...draft.auth, clientSecret: 'CONNECTOR_ABSENT_SECRET' } } } });
    expect(ko.statusCode).toBe(503);
  });

  it("clé d'API : seul l'état du secret est rendu", async () => {
    const { app, cookies } = await session('admin');
    const draft = { ...APP, id: 'cle', auth: { type: 'api-key', in: 'header', name: 'X-Api-Key', secret: 'CONNECTOR_PAIE_SECRET' } };
    const r = (await app.inject({ method: 'POST', url: '/api/admin/connectors/auth/check', cookies, payload: { connector: draft } })).json();
    expect(r).toEqual({ type: 'api-key', secrets: [{ name: 'CONNECTOR_PAIE_SECRET', role: 'clé', configured: true, reason: null }], available: true, reason: null, redirectUri: null, connection: null });
  });
});
