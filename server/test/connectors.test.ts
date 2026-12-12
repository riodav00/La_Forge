/**
 * Connecteurs (ADR-001, phase 2) : catalogue, passerelle (entrées, URL figée, filtrage, quotas, disponibilité, trace),
 * contrôle caps.declared, routes des outils et de la console. L'API est simulée : aucun appel réseau réel.
 */
import { chromium } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { seedUsers, type User } from '../src/core/auth.ts';
import { allowedCapabilities, type Capabilities, type CapabilityKind } from '../src/core/capabilities.ts';
import { getAppConfig, setAppConfig } from '../src/core/config.ts';
import {
  allowedOperations,
  connectorProblems,
  ConnectorsDocSchema,
  currentConnectors,
  findOperation,
  loadConnectorsFromDisk,
  saveConnectors,
  type ConnectorsDoc,
} from '../src/core/connectors.ts';
import { getDb, one, run } from '../src/core/db.ts';
import { currentDependencies, sha256 } from '../src/core/dependencies.ts';
import { currentPolicy, resolveRules } from '../src/core/policy.ts';
import { loadSkillFromDisk } from '../src/core/skills.ts';
import { buildUrl, callOperation, pickFields, validateInput } from '../src/connectors/gateway.ts';
import { runHtmlChecks } from '../src/checks/index.ts';
import { closeBrowser } from '../src/checks/runtime.ts';
import { buildApp } from '../src/http/server.ts';
import { loadModules } from '../src/modules/registry.ts';
import { packageHtml } from '../src/packaging/html.ts';
import { WEB_APP_MANDATORY } from './helpers.ts';

const SEARCH = 'entreprises.rechercher';
const CAPS: Capabilities = { slots: [], settings: false, connectors: [SEARCH] };
const ALL: CapabilityKind[] = ['local-folder', 'settings', 'connector'];
const doc = (script: string) => `<!doctype html><html lang="fr"><head><title>Outil</title></head><body><button id="b">Go</button><script>\n${script}\n</script></body></html>`;
const GOOD = `document.getElementById('b').addEventListener('click', async () => {
  try { const r = await forge.call('entreprises.rechercher', { q: 'la poste', per_page: 5 }); document.title = String(r.total_results); }
  catch (e) { document.title = e.message; }
});`;
const pack = (source: string, caps?: Capabilities) => packageHtml(source, [], currentPolicy().content, 'test', caps);

const API_ANSWER = {
  total_results: 1,
  page: 1,
  per_page: 5,
  total_pages: 1,
  results: [
    {
      siren: '356000000',
      nom_complet: 'LA POSTE',
      dirigeants: [{ nom: 'DUPONT', prenoms: 'JEANNE', date_de_naissance: '1970-01' }],
      siege: { siret: '35600000000048', code_postal: '75015', liste_idcc: ['5516'], coordonnees: '48.8,2.2' },
      complements: { est_ess: false },
    },
  ],
};

let alice: User;
let admin: User;
const fetchMock = vi.fn<typeof fetch>();
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function catalog(patch: (d: ConnectorsDoc) => void = () => undefined) {
  const d = structuredClone(loadConnectorsFromDisk());
  patch(d);
  saveConnectors(d, admin.id, 'test');
}

async function session(username: string) {
  const app = await buildApp();
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: username } });
  const cookies = { forge_sid: login.cookies.find((c) => c.name === 'forge_sid')!.value };
  return (method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, payload?: unknown) =>
    app.inject({ method, url, cookies, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });
}

function insertTool(id: string, content: string) {
  run(`INSERT INTO tools (id, owner_id, name, description, module_id, card_id, status, visibility, current_version) VALUES (?, ?, ?, '', 'web-app', 'mini-app', 'published', 'public', 1)`, [id, alice.id, id]);
  run(
    `INSERT INTO tool_versions (tool_id, version, content, sha256, mime_type, file_name, prompt, provider, model, skill_id, skill_version, policy_version, deps_version, report, created_by)
     VALUES (?, 1, ?, ?, 'text/html', 'outil.html', '{}', 'mock', 'mock', 'html-app-generic', 0, 0, 0, '{}', ?)`,
    [id, content, sha256(content), alice.id],
  );
}

async function check(html: string, ops = allowedOperations(loadSkillFromDisk('html-app-generic'))) {
  const policy = currentPolicy().content;
  const rules = resolveRules(policy, { ...WEB_APP_MANDATORY, 'caps.declared': 'blocking' });
  const { results } = await runHtmlChecks(html, { rules, policy, dependencies: currentDependencies().content, runtime: false }, undefined, ALL, ops);
  return results.find((r) => r.ruleId === 'caps.declared')!;
}

beforeAll(async () => {
  getDb();
  seedUsers();
  await loadModules();
  const u = (name: string) => one<User>('SELECT id, username, display_name, role, active FROM users WHERE username = ?', [name])!;
  alice = u('alice');
  admin = u('admin');
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  fetchMock.mockReset();
  run("DELETE FROM config_versions WHERE kind = 'connectors'");
  run('DELETE FROM connector_calls');
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await closeBrowser();
});

describe('catalogue', () => {
  it('le catalogue du dépôt est valide et ouvert aux skills qui permettent les connecteurs', () => {
    expect(currentConnectors().content.connectors.map((c) => c.id)).toEqual(['entreprises']);
    expect(allowedOperations(loadSkillFromDisk('html-app-generic'))).toEqual(['entreprises.rechercher', 'entreprises.a_proximite']);
    expect(allowedOperations(loadSkillFromDisk('html-import'))).toEqual([]); // outils importés : niveaux N0 et N1 seulement
  });

  it('refuse un catalogue dangereux', () => {
    const base = loadConnectorsFromDisk().connectors[0];
    const bad = (patch: object) => ConnectorsDocSchema.safeParse({ connectors: [{ ...base, ...patch }] }).success;
    expect(bad({ baseUrl: 'http://exemple.fr' })).toBe(false); // HTTPS obligatoire
    expect(bad({ auth: { type: 'api-key', in: 'header', name: 'X-Key', secret: 'FORGE_SECRET' } })).toBe(false); // secret de la plateforme
    expect(bad({ operations: [{ ...base.operations[0], path: '/../admin' }] })).toBe(false);
    expect(bad({ operations: [{ ...base.operations[0], method: 'POST' }] })).toBe(false); // lecture seule à ce stade
    expect(bad({ inconnu: true })).toBe(false);
    expect(bad({})).toBe(true);
  });
});

describe('passerelle', () => {
  const op = () => findOperation(SEARCH)!;

  it("valide les entrées : type, longueur, format, valeurs permises, aucun paramètre en trop", () => {
    const { operation } = op();
    expect([...validateInput(operation, { q: 'la poste', per_page: 5 })]).toEqual([['q', 'la poste'], ['per_page', '5']]);
    expect(() => validateInput(operation, {})).toThrow(/obligatoire/);
    expect(() => validateInput(operation, { q: 'ab' })).toThrow(/3 caractères/);
    expect(() => validateInput(operation, { q: 'abc', code_postal: '75015 OR 1=1' })).toThrow(/format/);
    expect(() => validateInput(operation, { q: 'abc', etat_administratif: 'X' })).toThrow(/valeurs permises/);
    expect(() => validateInput(operation, { q: 'abc', per_page: 500 })).toThrow(/maximum 25/);
    expect(() => validateInput(operation, { q: 'abc', url: 'https://ailleurs.fr' })).toThrow(/inconnu/);
  });

  it("construit l'URL figée du catalogue, paramètres encodés", () => {
    const { connector, operation } = op();
    const url = buildUrl(connector, operation, validateInput(operation, { q: 'a&b=c /?#', page: 2 }));
    expect(url.origin + url.pathname).toBe('https://recherche-entreprises.api.gouv.fr/search');
    expect(url.searchParams.get('q')).toBe('a&b=c /?#');
    expect([...url.searchParams.keys()]).toEqual(['q', 'page']);
  });

  it('restriction facultative (output.pick) : ne garde que les champs listés', () => {
    const pick = ['total_results', 'results[].siren', 'results[].nom_complet', 'results[].sigle', 'results[].siege.siret', 'results[].siege.code_postal'];
    const out = pickFields(API_ANSWER, pick) as { results: Record<string, unknown>[] };
    expect(out.results[0]).toMatchObject({ siren: '356000000', nom_complet: 'LA POSTE', sigle: null, siege: { siret: '35600000000048', code_postal: '75015' } });
    expect(JSON.stringify(out)).not.toMatch(/DUPONT|dirigeants|complements|5516/);
    expect(pickFields({ a: { b: 1 } }, ['a'])).toEqual({ a: null }); // un objet n'est jamais transmis en bloc
    expect(pickFields([1, 2], ['a'])).toBeNull();
  });

  it('appelle sans redirection, trace sans contenu, et relaie le refus du service', async () => {
    fetchMock.mockResolvedValueOnce(json(API_ANSWER));
    const r = await callOperation(SEARCH, { q: 'la poste' }, { userId: alice.id, toolId: 'x', declared: [SEARCH] });
    expect(r.value).toEqual(API_ANSWER); // par défaut, la réponse complète est transmise (lecture)
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('https://recherche-entreprises.api.gouv.fr/search?q=la+poste');
    expect(init).toMatchObject({ method: 'GET', redirect: 'error' });
    const t = one<Record<string, unknown>>('SELECT * FROM connector_calls')!;
    expect(t).toMatchObject({ user_id: alice.id, tool_id: 'x', connector: 'entreprises', operation: 'rechercher', ok: 1, http_status: 200 });
    expect(JSON.stringify(t)).not.toMatch(/la poste|POSTE/);

    fetchMock.mockResolvedValueOnce(json({ erreur: '3 caractères minimum' }, 400));
    await expect(callOperation(SEARCH, { q: 'abc' }, { userId: alice.id, declared: [SEARCH] })).rejects.toThrow(/a refusé la demande : 3 caractères minimum/);
    fetchMock.mockResolvedValueOnce(json({}, 503));
    await expect(callOperation(SEARCH, { q: 'abc' }, { userId: alice.id, declared: [SEARCH] })).rejects.toThrow(/indisponible \(erreur 503\)/);
    fetchMock.mockRejectedValueOnce(Object.assign(new Error('t'), { name: 'TimeoutError' }));
    await expect(callOperation(SEARCH, { q: 'abc' }, { userId: alice.id, declared: [SEARCH] })).rejects.toThrow(/pas répondu à temps/);
  });

  it('la DSI peut restreindre la réponse d\'une opération (output.pick)', async () => {
    catalog((d) => (d.connectors[0].operations[0].output = { pick: ['total_results', 'results[].siren'] }));
    fetchMock.mockResolvedValueOnce(json(API_ANSWER));
    const r = await callOperation(SEARCH, { q: 'abc' }, { userId: alice.id, declared: [SEARCH] });
    expect(r.value).toEqual({ total_results: 1, results: [{ siren: '356000000' }] });
  });

  it('refuse une opération non déclarée, une réponse trop volumineuse, et applique les quotas', async () => {
    await expect(callOperation(SEARCH, { q: 'abc' }, { userId: alice.id, declared: [] })).rejects.toMatchObject({ status: 403 });
    catalog((d) => {
      d.connectors[0].maxResponseKb = 1;
      d.connectors[0].limits.perUserPerMinute = 2;
    });
    fetchMock.mockResolvedValueOnce(json({ results: 'x'.repeat(5000) }));
    await expect(callOperation(SEARCH, { q: 'abc' }, { userId: alice.id, declared: [SEARCH] })).rejects.toThrow(/trop volumineuse/);
    fetchMock.mockResolvedValueOnce(json(API_ANSWER));
    await callOperation(SEARCH, { q: 'abc' }, { userId: alice.id, declared: [SEARCH] });
    await expect(callOperation(SEARCH, { q: 'abc' }, { userId: alice.id, declared: [SEARCH] })).rejects.toMatchObject({ status: 429, message: expect.stringMatching(/2 appels par minute/) });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("connecteur coupé, Entra non configuré, secret absent : indisponible ; la clé d'API reste côté serveur", async () => {
    catalog((d) => (d.connectors[0].status = 'disabled'));
    await expect(callOperation(SEARCH, { q: 'abc' }, { userId: alice.id, declared: [SEARCH] })).rejects.toThrow(/coupé par l'administration/);
    expect(allowedOperations(loadSkillFromDisk('html-app-generic'))).toEqual([]);

    catalog((d) => (d.connectors[0].auth = { type: 'entra-delegated', scopes: ['User.Read'] }));
    await expect(callOperation(SEARCH, { q: 'abc' }, { userId: alice.id, declared: [SEARCH] })).rejects.toThrow(/Entra ID non configurée/);

    catalog((d) => (d.connectors[0].auth = { type: 'api-key', in: 'header', name: 'X-Api-Key', secret: 'CONNECTOR_TEST_KEY' }));
    await expect(callOperation(SEARCH, { q: 'abc' }, { userId: alice.id, declared: [SEARCH] })).rejects.toThrow(/CONNECTOR_TEST_KEY absent/);
    process.env.CONNECTOR_TEST_KEY = 'cle-secrete-123';
    try {
      fetchMock.mockResolvedValueOnce(json(API_ANSWER));
      const r = await callOperation(SEARCH, { q: 'abc' }, { userId: alice.id, declared: [SEARCH] });
      expect((fetchMock.mock.calls[0][1]!.headers as Record<string, string>)['X-Api-Key']).toBe('cle-secrete-123');
      expect(JSON.stringify(r.value)).not.toMatch(/cle-secrete/);
    } finally {
      delete process.env.CONNECTOR_TEST_KEY;
    }
  });

  it("l'interrupteur général et le skill gouvernent les opérations proposées", () => {
    const skill = loadSkillFromDisk('html-app-generic');
    expect(allowedOperations({ ...skill, capabilities: ['settings'] })).toEqual([]);
    catalog((d) => (d.connectors[0].skills = ['excel-processing']));
    expect(allowedOperations(skill)).toEqual([]);
    expect(allowedOperations(loadSkillFromDisk('excel-processing'))).toHaveLength(2);
    const before = getAppConfig().capabilities!;
    setAppConfig({ capabilities: { ...before, connectors: false } });
    try {
      expect(allowedCapabilities(skill)).not.toContain('connector');
      expect(allowedOperations(loadSkillFromDisk('excel-processing'))).toEqual([]);
    } finally {
      setAppConfig({ capabilities: before });
    }
  });
});

describe('contrôle caps.declared', () => {
  it('un outil qui appelle une opération déclarée passe', async () => {
    expect((await check(pack(doc(GOOD), CAPS))).verdict).toBe('pass');
  });

  it.each([
    ['opération non déclarée', `forge.call('entreprises.a_proximite', {});`, /non déclarée/],
    ['opération calculée', `const op = 'entreprises.rechercher'; forge.call(op, {});`, /toutes lettres/],
    ['copie de la fonction', `const c = forge.call; c('entreprises.rechercher', {});`, /indirect/],
  ])('%s : refusé', async (_n, script, message) => {
    const r = await check(pack(doc(script), CAPS));
    expect(r.verdict).toBe('fail');
    expect(r.findings.map((f) => f.message).join(' | ')).toMatch(message);
  });

  it('opération absente du catalogue ou non permise au skill : refusé', async () => {
    const unknown = await check(pack(doc(GOOD), { ...CAPS, connectors: [SEARCH, 'meteo.prevision'] }));
    expect(unknown.findings.map((f) => f.message).join(' | ')).toMatch(/absente du catalogue/);
    const closed = await check(pack(doc(GOOD), CAPS), []);
    expect(closed.findings.map((f) => f.message).join(' | ')).toMatch(/non permise/);
  });

  it('combinaison interdite : lecture de dossier + opération non prévue pour les données de dossier', () => {
    const doc2 = structuredClone(currentConnectors().content);
    doc2.connectors[0].operations[0].withFolderData = false;
    const caps: Capabilities = { slots: [{ id: 'entree', kind: 'local-folder', label: 'Dossier', access: 'read' }], settings: false, connectors: [SEARCH] };
    expect(connectorProblems(caps, [SEARCH], doc2).join()).toMatch(/Combinaison interdite/);
    expect(connectorProblems({ ...caps, slots: [{ ...caps.slots[0], access: 'write' }] }, [SEARCH], doc2)).toEqual([]);
  });

  it("le SDK 1 reste accepté pour les outils sans connecteur, refusé avec des connecteurs", async () => {
    const { readFileSync } = await import('node:fs');
    const v1 = readFileSync(new URL('../src/sdk/forge-sdk-1.js', import.meta.url), 'utf8').replace(/\r\n?/g, '\n');
    const withV1 = (caps: Capabilities) => pack(doc(`forge.settings.get();`), caps).replace(/(<script data-forge-sdk[^>]*>)[\s\S]*?(<\/script>)/, (_m, a: string, b: string) => a + v1 + b);
    expect((await check(withV1({ slots: [], settings: true, connectors: [] }))).verdict).toBe('pass');
    const r = await check(withV1({ slots: [], settings: true, connectors: [SEARCH] }));
    expect(r.findings.map((f) => f.message).join()).toMatch(/version 1 : les connecteurs demandent la version 2/);
  });
});

describe('routes', () => {
  beforeAll(() => {
    insertTool('outil-annuaire', pack(doc(GOOD), CAPS));
    insertTool('outil-sans-service', pack(doc('1;')));
    run(`INSERT INTO gen_sessions (id, user_id, module_id, card_id, skill_id, status, description) VALUES ('sess-annuaire', ?, 'web-app', 'mini-app', 'html-app-generic', 'ready', 'x')`, [alice.id]);
    const aid = Number(run(`INSERT INTO gen_attempts (session_id, attempt, artifact, status) VALUES ('sess-annuaire', 1, ?, 'green')`, [pack(doc(GOOD), CAPS)]).lastInsertRowid);
    run(`UPDATE gen_sessions SET final_attempt_id = ? WHERE id = 'sess-annuaire'`, [aid]);
  });

  it("outil publié : appel permis, opérations lues dans la version servie, jamais dans la demande", async () => {
    const call = await session('bob');
    fetchMock.mockResolvedValueOnce(json(API_ANSWER));
    const ok = await call('POST', '/api/tools/outil-annuaire/connectors/call', { operation: SEARCH, input: { q: 'la poste' } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().value.results[0].siren).toBe('356000000');
    const other = await call('POST', '/api/tools/outil-sans-service/connectors/call', { operation: SEARCH, input: { q: 'la poste' } });
    expect(other.statusCode).toBe(403);
    expect((await call('POST', '/api/tools/outil-annuaire/connectors/call', { operation: SEARCH, input: { q: 'x' } })).json().error).toMatch(/3 caractères/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const desc = (await call('GET', `/api/connectors/describe?ops=${SEARCH},inconnu.op`)).json();
    expect(desc[0]).toMatchObject({ ref: SEARCH, label: 'Rechercher une entreprise', connector: 'Annuaire des entreprises', available: true });
    expect(desc[1]).toMatchObject({ available: false });
  });

  it("essai en création : réservé à l'auteur de la demande", async () => {
    fetchMock.mockResolvedValue(json(API_ANSWER));
    expect((await (await session('alice'))('POST', '/api/sessions/sess-annuaire/connectors/call', { operation: SEARCH, input: { q: 'abc' } })).statusCode).toBe(200);
    expect((await (await session('bob'))('POST', '/api/sessions/sess-annuaire/connectors/call', { operation: SEARCH, input: { q: 'abc' } })).statusCode).toBe(404);
  });

  it('console : état, test, coupure d\'urgence, catalogue invalide refusé', async () => {
    const call = await session('admin');
    expect((await (await session('alice'))('GET', '/api/admin/connectors')).statusCode).toBe(403);
    const state = (await call('GET', '/api/admin/connectors')).json();
    expect(state.connectors[0]).toMatchObject({ id: 'entreprises', available: true, auth: 'none' });
    expect(state.connectors[0].operations[0].tools.map((t: { id: string }) => t.id)).toContain('outil-annuaire');

    fetchMock.mockResolvedValueOnce(json(API_ANSWER));
    const t = (await call('POST', '/api/admin/connectors/test', { operation: SEARCH, input: { q: 'la poste' } })).json();
    expect(t).toMatchObject({ status: 200, value: { total_results: 1 } });

    expect((await call('PUT', '/api/admin/connectors/entreprises/status', { status: 'disabled' })).json()).toMatchObject({ rescanAdvised: true });
    const bob = await session('bob');
    expect((await bob('POST', '/api/tools/outil-annuaire/connectors/call', { operation: SEARCH, input: { q: 'abc' } })).statusCode).toBe(503);

    const bad = await call('PUT', '/api/admin/connectors', { yaml: 'connectors:\n  - id: x\n    baseUrl: http://a.fr\n' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatch(/Catalogue refusé/);
  });
});

describe('hôte et SDK : échange réel dans Chromium', () => {
  it("l'hôte relaie forge.call à la passerelle ; sans la Forge, forge.call échoue proprement", async () => {
    const { build } = await import('esbuild');
    const bundled = await build({
      entryPoints: [new URL('../../web/src/forgeHost.ts', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')],
      bundle: true,
      write: false,
      format: 'iife',
      globalName: 'ForgeHostLib',
      platform: 'browser',
    });
    const tool = pack(doc(`window.go = () => forge.call('entreprises.rechercher', { q: 'la poste' }).then((v) => v, (e) => 'erreur : ' + e.message);`), CAPS);
    const parent = `<!doctype html><html><body><iframe id="f" sandbox="allow-scripts"></iframe><script>${bundled.outputFiles[0].text}</script></body></html>`;
    const channel = getAppConfig().browser.channel;
    const browser = await chromium.launch({ channel: channel === 'chromium' ? undefined : channel, headless: true });
    try {
      const page = await browser.newPage();
      const posted: unknown[] = [];
      await page.route('http://localhost:39998/**', async (r) => {
        const url = r.request().url();
        if (url.includes('/connectors/call')) {
          posted.push(r.request().postDataJSON());
          return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ value: { total_results: 42 } }) });
        }
        if (url.includes('/api/connectors/describe')) return r.fulfill({ contentType: 'application/json', body: '[]' });
        return r.fulfill({ contentType: 'text/html', body: parent });
      });
      await page.goto('http://localhost:39998/');
      await page.evaluate(async ({ caps, html }) => {
        const w = window as unknown as Record<string, unknown>;
        const lib = w.ForgeHostLib as { ForgeHost: new (cfg: unknown, cb: () => void) => { attach(f: unknown): void } };
        const host = new lib.ForgeHost({ capabilities: caps, capHash: 'h', scope: 'session:sess-x', userId: 1, sessionId: 'sess-x' }, () => undefined);
        const f = document.getElementById('f') as HTMLIFrameElement;
        // Cycle de React en développement (StrictMode) : attache, démontage, remontage du même hôte.
        host.attach(f);
        (host as unknown as { dispose(): void }).dispose();
        host.attach(f);
        f.srcdoc = html;
        await new Promise((r) => f.addEventListener('load', r, { once: true }));
      }, { caps: CAPS, html: tool });
      expect(await page.frames()[1].evaluate('window.go()')).toEqual({ total_results: 42 });
      expect(posted).toEqual([{ operation: SEARCH, input: { q: 'la poste' } }]);

      const alone = await browser.newPage();
      await alone.setContent(tool);
      expect(await alone.evaluate('window.go()')).toMatch(/^erreur : .*ouvrez l'outil dans la Forge/);
    } finally {
      await browser.close();
    }
  });
});
