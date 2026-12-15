/**
 * Impression et messages (capacités « print » et « dialogs ») : règle js.dialogs, bac à sable avec allow-modals pour
 * les seuls outils qui déclarent l'impression, forge.notify / forge.confirm servis par l'hôte de la Forge, SDK 3.
 */
import { chromium } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedUsers } from '../src/core/auth.ts';
import { capabilitiesHash, parseCapabilities, type Capabilities, type CapabilityKind } from '../src/core/capabilities.ts';
import { getAppConfig } from '../src/core/config.ts';
import { getDb } from '../src/core/db.ts';
import { currentDependencies, sha256 } from '../src/core/dependencies.ts';
import { currentPolicy, resolveRules } from '../src/core/policy.ts';
import { acceptedSdkVersion } from '../src/core/sdk.ts';
import { buildHeaderCsp } from '../src/checks/csp.ts';
import { runHtmlChecks } from '../src/checks/index.ts';
import { closeBrowser } from '../src/checks/runtime.ts';
import { loadModules } from '../src/modules/registry.ts';
import { packageHtml } from '../src/packaging/html.ts';
import { readFileSync } from 'node:fs';
import { WEB_APP_MANDATORY } from './helpers.ts';

const ALL: CapabilityKind[] = ['local-folder', 'settings', 'print', 'dialogs'];
const NONE: Capabilities = { slots: [], settings: false, connectors: [] };

const doc = (script: string) =>
  `<!doctype html><html lang="fr"><head><title>Outil</title></head><body><button id="b">Go</button><script>\n${script}\n</script></body></html>`;

const pack = (source: string, caps?: Capabilities) => packageHtml(source, [], currentPolicy().content, 'test', caps);

async function check(html: string, allowed: CapabilityKind[] = ALL) {
  const policy = currentPolicy().content;
  const rules = resolveRules(policy, { ...WEB_APP_MANDATORY, 'caps.declared': 'blocking' });
  const { results } = await runHtmlChecks(html, { rules, policy, dependencies: currentDependencies().content, runtime: false }, undefined, allowed);
  return results;
}
const rule = (results: Awaited<ReturnType<typeof check>>, id: string) => results.find((r) => r.ruleId === id)!;

beforeAll(async () => {
  getDb();
  seedUsers();
  await loadModules();
});
afterAll(() => closeBrowser());

describe('règle js.dialogs', () => {
  it('relève alert, confirm et prompt, avec le remplacement à faire', async () => {
    const r = rule(await check(pack(doc(`alert('a'); if (window.confirm('b')) {} const v = prompt('c');`))), 'js.dialogs');
    expect(r).toMatchObject({ verdict: 'fail', severity: 'blocking' });
    const messages = r.findings.map((f) => f.message).join('\n');
    expect(messages).toMatch(/alert\(\) : remplacer par forge\.notify/);
    expect(messages).toMatch(/confirm\(\) : remplacer par await forge\.confirm/);
    expect(messages).toMatch(/prompt\(\) interdit/);
  });

  it("ne relève pas une fonction, une variable ou un paramètre de l'outil portant le même nom", async () => {
    const r = rule(await check(pack(doc(`function confirm(x) { return x; } const print = (p) => p; function f(alert) { return alert; } confirm(1); print(2); f(3);`))), 'js.dialogs');
    expect(r.verdict).toBe('pass');
  });

  it("l'impression doit être déclarée ; déclarée, elle passe", async () => {
    const source = doc(`document.getElementById('b').addEventListener('click', () => window.print());`);
    const undeclared = rule(await check(pack(source)), 'js.dialogs');
    expect(undeclared.verdict).toBe('fail');
    expect(undeclared.findings[0].message).toMatch(/Impression non déclarée/);
    const declared = await check(pack(source, { ...NONE, print: true }));
    expect(rule(declared, 'js.dialogs').verdict).toBe('pass');
    expect(rule(declared, 'caps.declared').verdict).toBe('pass');
    // Le skill doit permettre l'impression.
    expect(rule(await check(pack(source, { ...NONE, print: true }), ['settings']), 'caps.declared').verdict).toBe('fail');
  });
});

describe('forge.notify et forge.confirm', () => {
  const ASK = `document.getElementById('b').addEventListener('click', async () => {
    if (await forge.confirm('Remplacer ?', { ok: 'Remplacer' })) await forge.notify('Remplacé.');
  });`;

  it('demandent la déclaration « dialogs »', async () => {
    expect(rule(await check(pack(doc(ASK), { ...NONE, dialogs: true })), 'caps.declared').verdict).toBe('pass');
    const missing = rule(await check(pack(doc(ASK), { ...NONE, settings: true })), 'caps.declared');
    expect(missing.verdict).toBe('fail');
    expect(missing.findings.map((f) => f.message).join('\n')).toMatch(/forge\.confirm\(\) : messages non déclarés/);
  });

  it('demandent le SDK 3 ; les SDK 1 et 2 restent acceptés pour les outils qui ne déclarent pas de messages', async () => {
    const sdk2 = readFileSync(new URL('../src/sdk/forge-sdk-2.js', import.meta.url), 'utf8').replace(/\r\n?/g, '\n');
    expect(acceptedSdkVersion(sha256(sdk2))).toBe(2);
    const current = pack(doc(ASK), { ...NONE, dialogs: true });
    const withSdk2 = current.replace(/(<script[^>]*data-forge-sdk[^>]*>)[\s\S]*?(<\/script>)/, (_m, open: string, close: string) => `${open}${sdk2}${close}`);
    expect(withSdk2).not.toBe(current);
    const r = rule(await check(withSdk2), 'caps.declared');
    expect(r.findings.map((f) => f.message).join('\n')).toMatch(/SDK de la Forge version 2 : les messages demandent la version 3/);
  });
});

describe('bac à sable', () => {
  it("allow-modals seulement pour un outil qui déclare l'impression", () => {
    const policy = currentPolicy().content;
    const plain = buildHeaderCsp(policy, pack(doc('1;'), { ...NONE, settings: true }), []);
    const printing = buildHeaderCsp(policy, pack(doc('1;'), { ...NONE, print: true }), []);
    const dialogsOnly = buildHeaderCsp(policy, pack(doc('1;'), { ...NONE, dialogs: true }), []);
    expect(plain).toMatch(/sandbox allow-scripts allow-downloads;/);
    expect(dialogsOnly).not.toContain('allow-modals');
    expect(printing).toMatch(/sandbox allow-scripts allow-downloads allow-modals;/);
  });

  it("l'empreinte des capacités des outils existants ne change pas", () => {
    const c = parseCapabilities({ slots: [], settings: true });
    expect(c).toEqual({ slots: [], settings: true, connectors: [] });
    expect(capabilitiesHash(c)).toBe(sha256(JSON.stringify({ slots: [], settings: true })).slice(0, 16));
    expect(capabilitiesHash({ ...c, print: true })).not.toBe(capabilitiesHash(c));
  });
});

describe('hôte de la Forge : messages dans Chromium', () => {
  it("affiche la question au nom de l'outil et lui rend la réponse ; refuse sans déclaration", async () => {
    const { build } = await import('esbuild');
    const bundled = await build({
      entryPoints: [new URL('../../web/src/forgeHost.ts', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')],
      bundle: true,
      write: false,
      format: 'iife',
      globalName: 'ForgeHostLib',
      platform: 'browser',
    });
    const script = `window.go = async () => {
      const mode = await forge.ready();
      const oui = await forge.confirm('Remplacer le diagnostic en cours ?', { ok: 'Remplacer', cancel: 'Garder' });
      const non = await forge.confirm('Effacer tout ?');
      await forge.notify('Terminé.');
      let vide = null;
      try { await forge.notify('   '); } catch (e) { vide = e.message; }
      return { mode: mode.dialogs, oui, non, vide };
    };`;
    const declared = pack(doc(script), { ...NONE, dialogs: true });
    const parent = `<!doctype html><html><body><iframe id="f" sandbox="allow-scripts allow-downloads"></iframe>
      <script>${bundled.outputFiles[0].text}</script></body></html>`;
    const channel = getAppConfig().browser.channel;
    const browser = await chromium.launch({ channel: channel === 'chromium' ? undefined : channel, headless: true });
    try {
      const page = await browser.newPage();
      await page.route('http://localhost:39998/**', (r) => r.fulfill({ contentType: 'text/html', body: parent }));
      await page.goto('http://localhost:39998/');
      await page.evaluate(async ({ html }) => {
        const w = window as unknown as Record<string, unknown>;
        const shown: unknown[] = [];
        w.shown = shown;
        const lib = w.ForgeHostLib as {
          ForgeHost: new (cfg: unknown, cb: () => void) => { attach(f: unknown): void; dialog: { message: string; ok: string; kind: string } | null; answer(v: boolean): void };
        };
        // L'« utilisateur » répond OK à la première question, Annuler à la deuxième, ferme le message.
        const host: InstanceType<typeof lib.ForgeHost> = new lib.ForgeHost({ capabilities: { slots: [], settings: false, connectors: [], dialogs: true }, capHash: 'h', scope: 'session:t', userId: 1 }, () => {
          const d = host.dialog;
          if (!d) return;
          shown.push({ ...d });
          setTimeout(() => host.answer(shown.length === 1));
        });
        const f = document.getElementById('f') as HTMLIFrameElement;
        host.attach(f);
        f.srcdoc = html;
        await new Promise((r) => f.addEventListener('load', r, { once: true }));
      }, { html: declared });
      const out = await page.frames()[1].evaluate('window.go()');
      expect(out).toEqual({ mode: 'host', oui: true, non: false, vide: 'Message vide.' });
      expect(await page.evaluate('window.shown')).toEqual([
        { kind: 'confirm', message: 'Remplacer le diagnostic en cours ?', ok: 'Remplacer', cancel: 'Garder' },
        { kind: 'confirm', message: 'Effacer tout ?', ok: 'OK', cancel: 'Annuler' },
        { kind: 'notify', message: 'Terminé.', ok: 'OK', cancel: 'Annuler' },
      ]);

      // Sans déclaration, le SDK refuse avant même de solliciter la Forge.
      const page2 = await browser.newPage();
      await page2.setContent(pack(doc(`window.go = () => forge.confirm('?').then(() => 'ok', (e) => e.message);`), { ...NONE, settings: true }));
      expect(await page2.evaluate('window.go()')).toMatch(/n'a pas déclaré de messages/);
    } finally {
      await browser.close();
    }
  });
});
