/**
 * Capacités des outils (ADR-001, niveau N1) : déclaration, SDK embarqué, contrôle caps.declared,
 * fonctionnement du SDK sans hôte et contexte utilisateur conservé par la Forge.
 */
import { chromium } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedUsers, type User } from '../src/core/auth.ts';
import { capabilitiesHash, extractCapabilities, parseCapabilities, type Capabilities, type CapabilityKind } from '../src/core/capabilities.ts';
import { getAppConfig, setAppConfig } from '../src/core/config.ts';
import { getDb, one, run } from '../src/core/db.ts';
import { currentDependencies, sha256 } from '../src/core/dependencies.ts';
import { currentPolicy, resolveRules } from '../src/core/policy.ts';
import { loadSkillFromDisk } from '../src/core/skills.ts';
import { acceptedWatchVersion, forgeSdk, forgeWatch } from '../src/core/sdk.ts';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ROOT } from '../src/core/paths.ts';
import { runHtmlChecks } from '../src/checks/index.ts';
import { closeBrowser } from '../src/checks/runtime.ts';
import { buildApp } from '../src/http/server.ts';
import { loadModules } from '../src/modules/registry.ts';
import { packageHtml } from '../src/packaging/html.ts';
import { parseWebAppGeneration } from '../../modules/web-app/index.ts';
import { WEB_APP_MANDATORY } from './helpers.ts';

const CAPS: Capabilities = {
  slots: [
    { id: 'entree', kind: 'local-folder', label: 'Dossier des factures', access: 'read', accept: ['.xlsx'] },
    { id: 'sortie', kind: 'local-folder', label: 'Dossier des résultats', access: 'write', accept: ['.csv'] },
  ],
  settings: true,
  connectors: [],
};
const ALL: CapabilityKind[] = ['local-folder', 'settings'];

const doc = (script: string) =>
  `<!doctype html><html lang="fr"><head><title>Outil</title></head><body><button id="b">Go</button><script>\n${script}\n</script></body></html>`;

const GOOD = `document.getElementById('b').addEventListener('click', async () => {
  try {
    const fichiers = await forge.files('entree');
    const r = await forge.save('sortie', 'resultat.csv', 'a;b\\n' + fichiers.length);
    const reglages = (await forge.settings.get()) || {};
    await forge.settings.set({ ...reglages, dernier: r.name });
  } catch (e) { document.title = e.message; }
});
if (typeof forge !== 'undefined') document.body.dataset.sdk = '1';`;

function pack(source: string, caps?: Capabilities) {
  return packageHtml(source, [], currentPolicy().content, 'test', caps);
}

async function check(html: string, allowed: CapabilityKind[] = ALL, runtime = false) {
  const policy = currentPolicy().content;
  const rules = resolveRules(policy, { ...WEB_APP_MANDATORY, 'caps.declared': 'blocking' });
  const { results } = await runHtmlChecks(html, { rules, policy, dependencies: currentDependencies().content, runtime }, undefined, allowed);
  return results;
}

const caps = (results: Awaited<ReturnType<typeof check>>) => results.find((r) => r.ruleId === 'caps.declared')!;

beforeAll(async () => {
  getDb();
  seedUsers();
  await loadModules();
});
afterAll(() => closeBrowser());

describe('déclaration des capacités', () => {
  it('normalise et valide la déclaration proposée par le LLM', () => {
    const c = parseCapabilities({ slots: [{ id: 'entree', kind: 'local-folder', label: ' Factures ', access: 'read', accept: ['.XLSX'] }] });
    expect(c).toEqual({ slots: [{ id: 'entree', kind: 'local-folder', label: 'Factures', access: 'read', accept: ['.xlsx'] }], settings: false, connectors: [] });
    expect(() => parseCapabilities({ slots: [{ id: 'Entrée', kind: 'local-folder', label: 'x', access: 'read' }] })).toThrow(/identifiant/);
    expect(() => parseCapabilities({ slots: [{ id: 'a', kind: 'local-folder', label: 'x', access: 'write', accept: ['.exe'] }] })).toThrow(/\.exe/);
    expect(() => parseCapabilities({ slots: [{ id: 'a', kind: 'connector', label: 'x', access: 'read' }] })).toThrow();
    expect(() => parseCapabilities({ slots: [CAPS.slots[0], CAPS.slots[0]] })).toThrow(/double/);
  });

  it('le manifeste du LLM porte les capacités ; une déclaration invalide est renvoyée en correction', () => {
    const text = `===MANIFESTE===\n${JSON.stringify({ dependencies: [], capabilities: CAPS })}\n===HTML===\n${doc(GOOD)}\n===FIN===`;
    expect(parseWebAppGeneration(text).manifest.capabilities).toEqual(CAPS);
    const none = `===MANIFESTE===\n{"dependencies": []}\n===HTML===\n${doc('1;')}\n===FIN===`;
    expect(parseWebAppGeneration(none).manifest.capabilities).toBeUndefined();
    const bad = `===MANIFESTE===\n${JSON.stringify({ capabilities: { slots: [{ id: 'x' }] } })}\n===HTML===\n${doc('1;')}\n===FIN===`;
    expect(() => parseWebAppGeneration(bad)).toThrow(/capacités invalide/);
  });

  it('le packaging insère la déclaration et le SDK (empreinte dans la CSP), et retire ceux proposés par le LLM', () => {
    const forged = doc(GOOD).replace(
      '<title>Outil</title>',
      `<title>Outil</title><script type="application/json" data-forge-capabilities>{"slots":[{"id":"entree","kind":"local-folder","label":"Tout","access":"write"}],"settings":true}</script><script data-forge-sdk="1">window.forge = {};</script>`,
    );
    const html = pack(forged, CAPS);
    const embedded = extractCapabilities(html);
    expect(embedded.count).toBe(1);
    expect(embedded.capabilities).toEqual(CAPS);
    expect(html.split('data-forge-sdk=').length - 1).toBe(1);
    expect(html).toContain(forgeSdk().content.slice(0, 60));
    const csp = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)"/)![1];
    expect(csp).toContain(`'sha256-${Buffer.from(sha256(forgeSdk().content), 'hex').toString('base64')}'`);
    expect(csp).toContain("connect-src 'none'");
  });

  it('sans capacité déclarée, ni déclaration ni SDK', () => {
    const html = pack(doc('document.title = "x";'));
    expect(extractCapabilities(html).count).toBe(0);
    expect(html).not.toContain('data-forge-sdk');
  });
});

describe('contrôle caps.declared', () => {
  it('un outil qui respecte ses déclarations passe tous les contrôles', async () => {
    const results = await check(pack(doc(GOOD), CAPS));
    expect(results.filter((r) => r.verdict === 'fail')).toEqual([]);
  });

  it('se charge sans erreur dans un navigateur sans réseau (SDK sans hôte)', async () => {
    const results = await check(pack(doc(GOOD), CAPS), ALL, true);
    expect(results.filter((r) => r.verdict === 'fail')).toEqual([]);
    expect(results.find((r) => r.ruleId === 'runtime.load')?.verdict).toBe('pass');
  });

  it.each([
    ['emplacement non déclaré', `forge.files('autre');`, /non déclaré/],
    ['mauvais mode d\'accès', `forge.save('entree', 'a.csv', 'x');`, /lecture/],
    ['identifiant calculé', `const id = 'entree'; forge.files(id);`, /toutes lettres/],
    ['copie de forge', `const f = forge; f.files('entree');`, /indirect/],
    ['copie d\'une fonction', `const lire = forge.files; lire('entree');`, /indirect/],
    ['accès calculé', `forge['files']('entree');`, /indirect|toutes lettres/],
    ['window.forge', `window.forge.files('entree');`, /indirect/],
    ['affectation', `forge.files = null;`, /indirect/],
    ['méthode inconnue', `forge.fetch('x');`, /n'existe pas/],
  ])('%s : refusé', async (_name, script, message) => {
    const r = caps(await check(pack(doc(script), CAPS)));
    expect(r.verdict).toBe('fail');
    expect(r.severity).toBe('blocking');
    expect(r.findings.map((f) => f.message).join(' | ')).toMatch(message);
  });

  it('réglages utilisés sans être déclarés : refusé', async () => {
    const r = caps(await check(pack(doc(`forge.settings.set({});`), { ...CAPS, settings: false })));
    expect(r.verdict).toBe('fail');
    expect(r.findings[0].message).toMatch(/réglages non déclarés/);
  });

  it('capacité non permise par le skill ou coupée par la plateforme : refusé', async () => {
    const r = caps(await check(pack(doc(GOOD), CAPS), ['settings']));
    expect(r.verdict).toBe('fail');
    expect(r.findings[0].message).toMatch(/dossiers choisis/);
  });

  it('SDK modifié après packaging : refusé', async () => {
    const html = pack(doc(GOOD), CAPS).replace('var caps = { slots: []', 'window.x = 1; var caps = { slots: []');
    const r = caps(await check(html));
    expect(r.findings.map((f) => f.message).join(' | ')).toMatch(/SDK de la Forge modifié/);
  });

  it('surveillance des erreurs : insérée en tête de chaque outil, refusée si modifiée', async () => {
    const plain = pack(doc(`document.title = 'ok';`));
    expect(plain.indexOf('data-forge-watch')).toBeGreaterThan(-1);
    expect(plain.indexOf('data-forge-watch')).toBeLessThan(plain.indexOf("document.title = 'ok'"));
    expect(caps(await check(plain)).verdict).toBe('pass');
    // Une version précédente de la surveillance reste acceptée (outils publiés avant sa mise à jour).
    const v1 = readFileSync(resolve(ROOT, 'server', 'src', 'sdk', 'forge-watch-1.js'), 'utf8').replace(/\r\n?/g, '\n');
    const current = forgeWatch().content;
    expect(v1).not.toBe(current);
    expect(acceptedWatchVersion(sha256(v1))).toBe(1);
    expect(caps(await check(plain.replace(current, () => v1))).verdict).toBe('pass');
    const v2 = readFileSync(resolve(ROOT, 'server', 'src', 'sdk', 'forge-watch-2.js'), 'utf8').replace(/\r\n?/g, '\n');
    expect(acceptedWatchVersion(sha256(v2))).toBe(2);
    const tampered = plain.replace('var MAX = 20;', 'var MAX = 20; window.y = 1;');
    expect(caps(await check(tampered)).findings.map((f) => f.message).join(' | ')).toMatch(/Surveillance des erreurs de la Forge modifiée/);
  });

  it("formulaires : le bac à sable bloque l'envoi avant « submit », la surveillance le rejoue (bouton, Entrée, requestSubmit)", async () => {
    const tool = pack(
      doc(`document.body.innerHTML = '<form id="a"><input id="q" required><button id="go">Rechercher</button><button type="button" id="other">Autre</button></form>'
        + '<form id="b"><input id="seul"></form>';
      window.seen = [];
      for (const id of ['a', 'b']) document.getElementById(id).addEventListener('submit', (e) => { e.preventDefault(); window.seen.push(id + ':' + (e.submitter ? e.submitter.id : '-')); });`),
    );
    const parent = `<!doctype html><html><body><iframe id="f" sandbox="allow-scripts allow-downloads"></iframe></body></html>`;
    const channel = getAppConfig().browser.channel;
    const browser = await chromium.launch({ channel: channel === 'chromium' ? undefined : channel, headless: true });
    try {
      const page = await browser.newPage();
      await page.route('http://localhost:39998/**', (r) => r.fulfill({ contentType: 'text/html', body: parent }));
      await page.goto('http://localhost:39998/');
      await page.evaluate(async (html) => {
        const f = document.getElementById('f') as HTMLIFrameElement;
        f.srcdoc = html;
        await new Promise((r) => f.addEventListener('load', r, { once: true }));
      }, tool);
      const frame = page.frames()[1];
      await frame.click('#go'); // champ obligatoire vide : la validation arrête l'envoi
      await frame.click('#other'); // bouton ordinaire : pas d'envoi
      await frame.fill('#q', 'factures');
      await frame.click('#go');
      await frame.press('#q', 'Enter');
      await frame.press('#seul', 'Enter');
      await frame.evaluate(`document.getElementById('b').requestSubmit()`);
      await frame.waitForTimeout(100);
      expect(await frame.evaluate('window.seen')).toEqual(['a:go', 'a:go', 'b:-', 'b:-']);
    } finally {
      await browser.close();
    }
  }, 60_000);

  it('appel au SDK sans capacité déclarée : refusé ; un objet « forge » propre à l\'outil reste permis', async () => {
    expect(caps(await check(pack(doc(`forge.files('entree');`)))).verdict).toBe('fail');
    const own = caps(await check(pack(doc(`const forge = { total: 0 }; forge.total += 1; document.title = String(forge.total);`))));
    expect(own.verdict).toBe('pass');
  });

  it('la règle reste exécutée et bloquante même absente ou désactivée dans la politique', async () => {
    const policy = structuredClone(currentPolicy().content);
    delete policy.rules['caps.declared'];
    const rules = resolveRules(policy, WEB_APP_MANDATORY);
    const { results } = await runHtmlChecks(pack(doc(`forge.files('x');`), CAPS), { rules, policy, dependencies: currentDependencies().content, runtime: false }, undefined, ALL);
    expect(caps(results)).toMatchObject({ verdict: 'fail', severity: 'blocking' });
  });

  it('le module refuse au packaging une capacité que le skill ne permet pas', async () => {
    const { getModule } = await import('../src/modules/registry.ts');
    const skill = { ...loadSkillFromDisk('html-app'), capabilities: [] };
    const draft = { source: doc(GOOD), manifest: { dependencies: [], assertions: [], capabilities: CAPS } };
    expect(() =>
      getModule('web-app').package(draft, { policy: currentPolicy().content, dependencies: currentDependencies().content, skill, toolName: 'T' }),
    ).toThrow(/non autorisées/);
  });
});

describe('SDK sans hôte (outil téléchargé, navigateur sans accès aux dossiers)', () => {
  it('réglages en mémoire, emplacements lisibles, objet forge non modifiable', async () => {
    const channel = getAppConfig().browser.channel;
    const browser = await chromium.launch({ channel: channel === 'chromium' ? undefined : channel, headless: true });
    try {
      const page = await browser.newPage();
      await page.setContent(pack(doc('document.title = "ok";'), CAPS));
      const out = await page.evaluate(`(async () => {
        const mode = await forge.ready();
        await forge.settings.set({ remise: 10 });
        const settings = await forge.settings.get();
        let refused = null;
        try { await forge.files('sortie'); } catch (e) { refused = e.message; }
        try { window.forge = null; } catch (e) {}
        return { mode, settings, slot: forge.slot('entree'), refused, still: typeof window.forge.files };
      })()`);
      expect(out).toEqual({
        mode: { hosted: false, folders: 'browser', settings: 'memory', dialogs: 'browser' },
        settings: { remise: 10 },
        slot: { id: 'entree', label: 'Dossier des factures', access: 'read', accept: ['.xlsx'] },
        refused: 'Emplacement de lecture « sortie » non déclaré.',
        still: 'function',
      });
    } finally {
      await browser.close();
    }
  });
});

describe('contexte utilisateur conservé par la Forge', () => {
  let alice: User;
  const toolId = 'outil-capacites';
  const plainId = 'outil-sans-capacites';

  const insertTool = (id: string, content: string) => {
    run(`INSERT INTO tools (id, owner_id, name, description, module_id, card_id, status, visibility, current_version) VALUES (?, ?, ?, '', 'web-app', 'app', 'published', 'public', 1)`, [
      id,
      alice.id,
      id,
    ]);
    run(
      `INSERT INTO tool_versions (tool_id, version, content, sha256, mime_type, file_name, prompt, provider, model, skill_id, skill_version, policy_version, deps_version, report, created_by)
       VALUES (?, 1, ?, ?, 'text/html', 'outil.html', '{}', 'mock', 'mock', 'html-app', 0, 0, 0, '{}', ?)`,
      [id, content, sha256(content), alice.id],
    );
  };

  beforeAll(() => {
    alice = one<User>('SELECT id, username, display_name, role, active FROM users WHERE username = ?', ['alice'])!;
    insertTool(toolId, pack(doc(GOOD), CAPS));
    insertTool(plainId, pack(doc('document.title = "x";')));
  });

  async function session(username: string) {
    const app = await buildApp();
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: username } });
    const cookies = { forge_sid: login.cookies.find((c) => c.name === 'forge_sid')!.value };
    const call = (method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, payload?: unknown) =>
      app.inject({ method, url, cookies, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });
    return call;
  }

  it('sert les capacités lues dans la version de l\'outil, et rien pour un outil sans capacité', async () => {
    const call = await session('alice');
    const res = await call('GET', `/api/tools/${toolId}/context`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ version: 1, capabilities: CAPS, capHash: capabilitiesHash(CAPS), settings: null, meta: {}, capabilitiesChanged: false });
    const plain = (await call('GET', `/api/tools/${plainId}/context`)).json();
    expect(plain.capabilities).toEqual({ slots: [], settings: false, connectors: [] });
  });

  it('les réglages suivent l\'utilisateur et restent propres à chacun', async () => {
    const alice = await session('alice');
    expect((await alice('PUT', `/api/tools/${toolId}/context/settings`, { value: { remise: 12, clients: ['A', 'B'] } })).statusCode).toBe(200);
    expect((await alice('GET', `/api/tools/${toolId}/context`)).json().settings).toEqual({ remise: 12, clients: ['A', 'B'] });
    const bob = await session('bob');
    expect((await bob('GET', `/api/tools/${toolId}/context`)).json().settings).toBeNull();
  });

  it('refuse des réglages non déclarés, trop volumineux ou contenant un secret', async () => {
    const call = await session('alice');
    expect((await call('PUT', `/api/tools/${plainId}/context/settings`, { value: { a: 1 } })).statusCode).toBe(403);
    const max = getAppConfig().capabilities!.settingsMaxKb;
    expect((await call('PUT', `/api/tools/${toolId}/context/settings`, { value: 'x'.repeat(max * 1024 + 10) })).statusCode).toBe(413);
    const secret = await call('PUT', `/api/tools/${toolId}/context/settings`, { value: { note: 'password = "Sup3rS3cret!"' } });
    expect(secret.statusCode).toBe(400);
    expect(secret.json().error).toMatch(/mot de passe/);
  });

  it('mémorise le nom du dernier dossier choisi (jamais de chemin) et trace les opérations', async () => {
    const call = await session('alice');
    const ok = await call('POST', `/api/tools/${toolId}/context/events`, {
      events: [
        { op: 'bind', slot: 'entree', folderName: 'Factures 2026' },
        { op: 'read', slot: 'entree', count: 3, bytes: 1200 },
        { op: 'write', slot: 'sortie', count: 1, bytes: 40 },
      ],
    });
    expect(ok.statusCode).toBe(200);
    expect((await call('GET', `/api/tools/${toolId}/context`)).json().meta.entree.folderName).toBe('Factures 2026');
    const logged = one<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action LIKE 'tool.folder.%' AND target_id = ?", [toolId])!;
    expect(logged.n).toBe(3);
    expect((await call('POST', `/api/tools/${toolId}/context/events`, { events: [{ op: 'write', slot: 'entree' }] })).statusCode).toBe(403);
    expect((await call('POST', `/api/tools/${toolId}/context/events`, { events: [{ op: 'read', slot: 'inconnu' }] })).statusCode).toBe(403);
  });

  it('une nouvelle version aux accès différents demande une revalidation ; « oublier » efface tout', async () => {
    const call = await session('alice');
    const v2 = pack(doc(GOOD), { ...CAPS, slots: [CAPS.slots[0], { ...CAPS.slots[1], accept: ['.csv', '.xlsx'] }] });
    run(
      `INSERT INTO tool_versions (tool_id, version, content, sha256, mime_type, file_name, prompt, provider, model, skill_id, skill_version, policy_version, deps_version, report, created_by)
       VALUES (?, 2, ?, ?, 'text/html', 'outil.html', '{}', 'mock', 'mock', 'html-app', 0, 0, 0, '{}', ?)`,
      [toolId, v2, sha256(v2), alice.id],
    );
    run('UPDATE tools SET current_version = 2 WHERE id = ?', [toolId]);
    const ctx = (await call('GET', `/api/tools/${toolId}/context`)).json();
    expect(ctx.capabilitiesChanged).toBe(true);
    expect(ctx.settings).toEqual({ remise: 12, clients: ['A', 'B'] });
    expect((await call('DELETE', `/api/tools/${toolId}/context`)).statusCode).toBe(200);
    const after = (await call('GET', `/api/tools/${toolId}/context`)).json();
    expect(after).toMatchObject({ settings: null, meta: {}, capabilitiesChanged: false });
  });

  it('l\'interrupteur général coupe une capacité : les outils qui l\'utilisent ne passent plus les contrôles', async () => {
    const before = getAppConfig().capabilities!;
    setAppConfig({ capabilities: { ...before, localFolders: false } });
    try {
      const { allowedCapabilities } = await import('../src/core/capabilities.ts');
      const allowed = allowedCapabilities(loadSkillFromDisk('html-app'));
      // Impression et messages n'ont pas d'interrupteur général : ils ne dépendent que du skill.
      expect(allowed).toEqual(['settings', 'connector', 'print', 'dialogs', 'workflow']);
      expect(caps(await check(pack(doc(GOOD), CAPS), allowed)).verdict).toBe('fail');
    } finally {
      setAppConfig({ capabilities: before });
    }
  });
});

describe('hôte de la Forge et SDK : échange réel dans Chromium', () => {
  it('lit le dossier choisi, enregistre sans écraser, conserve les réglages, refuse ce qui n\'est pas déclaré', async () => {
    // L'hôte de l'interface (web/src/forgeHost.ts) est compilé tel quel ; le dossier « choisi » est un dossier OPFS réel.
    const { build } = await import('esbuild');
    const bundled = await build({
      entryPoints: [new URL('../../web/src/forgeHost.ts', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')],
      bundle: true,
      write: false,
      format: 'iife',
      globalName: 'ForgeHostLib',
      platform: 'browser',
    });
    const tool = pack(
      doc(`window.go = async () => {
        const lus = await forge.files('entree');
        const a = await forge.save('sortie', 'resultat.csv', 'x;y');
        const b = await forge.save('sortie', 'resultat.csv', 'x;y');
        await forge.settings.set({ remise: 7 });
        const reglages = await forge.settings.get();
        let refus = null;
        try { await forge.save('sortie', 'virus.exe', 'x'); } catch (e) { refus = e.message; }
        return { mode: await forge.ready(), lus: lus.map((f) => f.name), noms: [a.name, b.name], reglages, refus };
      };`),
      CAPS,
    );
    const parent = `<!doctype html><html><body><iframe id="f" sandbox="allow-scripts allow-downloads"></iframe>
      <script>${bundled.outputFiles[0].text}</script></body></html>`;
    const channel = getAppConfig().browser.channel;
    const browser = await chromium.launch({ channel: channel === 'chromium' ? undefined : channel, headless: true });
    try {
      const page = await browser.newPage();
      await page.route('http://localhost:39999/**', (r) => r.fulfill({ contentType: 'text/html', body: parent }));
      await page.goto('http://localhost:39999/');
      await page.evaluate(async ({ caps, html }) => {
        const root = await navigator.storage.getDirectory();
        const write = async (dir: FileSystemDirectoryHandle, name: string) => {
          const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
          await w.write('contenu');
          await w.close();
        };
        const entree = await root.getDirectoryHandle('entree', { create: true });
        for (const n of ['b.xlsx', 'a.xlsx', 'notes.txt', '~$a.xlsx']) await write(entree, n);
        const sortie = await root.getDirectoryHandle('sortie', { create: true });
        const w = window as unknown as Record<string, unknown>;
        w.showDirectoryPicker = async ({ mode }: { mode: string }) => (mode === 'read' ? entree : sortie);
        const lib = w.ForgeHostLib as { ForgeHost: new (cfg: unknown, cb: () => void) => { attach(f: unknown): void } };
        const host = new lib.ForgeHost({ capabilities: caps, capHash: 'h', scope: 'session:test', userId: 1 }, () => undefined);
        const f = document.getElementById('f') as HTMLIFrameElement;
        host.attach(f);
        f.srcdoc = html;
        await new Promise((r) => f.addEventListener('load', r, { once: true }));
      }, { caps: CAPS, html: tool });
      const frame = page.frames()[1];
      const out = await frame.evaluate('window.go()');
      expect(out).toEqual({
        mode: { hosted: true, folders: 'native', settings: 'memory', dialogs: 'browser' },
        lus: ['a.xlsx', 'b.xlsx'],
        noms: ['resultat.csv', 'resultat (2).csv'],
        reglages: { remise: 7 },
        refus: "Type de fichier non autorisé à l'enregistrement : .exe",
      });
      // Une autre page (iframe non reliée à l'hôte) n'obtient rien : ses messages sont ignorés.
      const ignored = await page.evaluate(
        () =>
          new Promise((resolve) => {
            window.addEventListener('message', (e) => (e.data as { re?: number })?.re === 999 && resolve('répondu'));
            window.postMessage({ forge: 1, id: 999, type: 'hello' }, '*');
            setTimeout(() => resolve('ignoré'), 300);
          }),
      );
      expect(ignored).toBe('ignoré');
    } finally {
      await browser.close();
    }
  });
});

describe('administration des accès', () => {
  async function adminCall() {
    const app = await buildApp();
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'admin', password: 'admin' } });
    const cookies = { forge_sid: login.cookies.find((c) => c.name === 'forge_sid')!.value };
    return (method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, payload?: unknown) =>
      app.inject({ method, url, cookies, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });
  }

  it('seules les capacités écrites dans la version courante du skill s\'appliquent', async () => {
    const { saveSkill, currentSkill } = await import('../src/core/skills.ts');
    const { allowedCapabilities, skillCapabilities } = await import('../src/core/capabilities.ts');
    const admin = one<User>("SELECT id FROM users WHERE username = 'admin'")!;
    const old = { ...loadSkillFromDisk('html-app') } as Record<string, unknown>;
    delete old.capabilities;
    // Version enregistrée « à l'ancienne » : JSON sans champ capabilities.
    run("INSERT INTO config_versions (kind, key, version, content, author_id) VALUES ('skill', 'html-app', 900, ?, ?)", [JSON.stringify(old), admin.id]);
    expect(skillCapabilities(currentSkill('html-app').content)).toEqual([]);
    saveSkill({ ...old, capabilities: ['settings'] }, admin.id, 'réglages seulement');
    expect(allowedCapabilities(currentSkill('html-app').content)).toEqual(['settings']);
    run("DELETE FROM config_versions WHERE kind = 'skill' AND key = 'html-app'");
  });

  it('la clarification ne présente plus le dossier comme impossible quand il est ouvert', async () => {
    const { buildAnalyzeRequest } = await import('../src/pipeline/prompts.ts');
    const skill = loadSkillFromDisk('html-app');
    const req = buildAnalyzeRequest({ cardTitle: 'Mini-app', skill, description: 'x', answers: [], dataBlock: '', rounds: 0, maxRounds: 3 });
    expect(req.system).toMatch(/Possibilités ouvertes par la Forge/);
    expect(req.system).toMatch(/le choisit une fois/);
    const closed = buildAnalyzeRequest({ cardTitle: 'Mini-app', skill: { ...skill, capabilities: [] }, description: 'x', answers: [], dataBlock: '', rounds: 0, maxRounds: 3 });
    expect(closed.system).not.toMatch(/Possibilités ouvertes/);
    expect(closed.system).toMatch(/dossiers partagés/);
  });

  it('console : interrupteurs, accès par skill, outils concernés, remise à zéro des contextes', async () => {
    const call = await adminCall();
    const before = (await call('GET', '/api/admin/capabilities')).json();
    expect(before.platform).toMatchObject({ localFolders: true, settings: true, source: 'app.yaml' });
    expect(before.skills.find((s: { id: string }) => s.id === 'html-import')).toMatchObject({ kinds: ['local-folder', 'settings', 'print', 'dialogs'] });
    expect(before.tools.find((t: { id: string }) => t.id === 'outil-capacites')).toMatchObject({ settings: true, users: expect.any(Number) });

    const off = await call('PUT', '/api/admin/capabilities', { localFolders: false, settings: true, settingsMaxKb: 16 });
    expect(off.json()).toMatchObject({ rescanAdvised: true, platform: { localFolders: false, settingsMaxKb: 16, source: 'console' } });
    const { allowedCapabilities } = await import('../src/core/capabilities.ts');
    expect(allowedCapabilities(loadSkillFromDisk('html-import'))).toEqual(['settings', 'print', 'dialogs']);
    await call('POST', '/api/admin/capabilities/reset');
    expect(allowedCapabilities(loadSkillFromDisk('html-import'))).toEqual(['local-folder', 'settings', 'print', 'dialogs']);

    expect((await call('PUT', '/api/admin/skills/html-import/capabilities', { capabilities: ['settings'] })).statusCode).toBe(200);
    const after = (await call('GET', '/api/admin/capabilities')).json();
    expect(after.skills.find((s: { id: string }) => s.id === 'html-import')).toMatchObject({ kinds: ['settings'], effective: ['settings'] });
    expect((await call('PUT', '/api/admin/skills/html-import/capabilities', { capabilities: null })).statusCode).toBe(400);

    run("INSERT OR REPLACE INTO tool_contexts (user_id, tool_id, settings) SELECT id, 'outil-capacites', '{}' FROM users WHERE username IN ('alice', 'bob')");
    expect((await call('DELETE', '/api/tools/outil-capacites/contexts'.replace('/api/', '/api/admin/'))).json()).toEqual({ cleared: 2 });
  });
});
