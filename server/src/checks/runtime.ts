/**
 * Test d'exécution dans un navigateur headless (Edge/Chrome installé, via playwright-core) :
 * - tout accès réseau est intercepté, bloqué et signalé ;
 * - les erreurs console et exceptions sont relevées ;
 * - si des fichiers d'exemple sont fournis et que l'outil expose window.__forge.run(files),
 *   le traitement est exécuté et les vérifications de cohérence sont évaluées.
 */
import { chromium, type Browser } from 'playwright-core';
import { getAppConfig } from '../core/config.ts';
import type { PolicyDoc, RuleSet } from '../core/policy.ts';
import { cspString } from '../core/policy.ts';
import { cspDirectives, scriptHashes } from './csp.ts';
import { evaluateAssertions, type ToolOutput } from './assertions.ts';
import type { Assertion, BeforeAfter, CheckResult, Finding } from './types.ts';
import { displayValue, firstTable } from '../pipeline/profile.ts';
import type { SampleFile } from '../modules/types.ts';

export class InfraError extends Error {}

const TOOL_URL = 'http://outil.forge-test.invalid/outil.html';

/**
 * Code exécuté dans la page testée. Écrit sous forme de chaîne (et non de fonction TypeScript) pour ne pas
 * dépendre du transpileur : esbuild/tsx y injecterait des aides (__name) absentes de la page.
 */
const RUN_IN_PAGE = `async function (input) {
  var files = input.map(function (f) {
    return new File([Uint8Array.from(atob(f.b64), function (c) { return c.charCodeAt(0); })], f.name);
  });
  var r = await window.__forge.run(files);
  var conv = function (v) { return v instanceof Date ? v.toISOString().slice(0, 10) : v; };
  var rows = r && Array.isArray(r.rows) ? r.rows : [];
  return {
    headers: r && Array.isArray(r.headers) ? r.headers.map(String) : [],
    rows: rows.slice(0, 5000).map(function (row) { return Array.isArray(row) ? row.map(conv) : [conv(row)]; }),
    total: rows.length
  };
}`;
let browserPromise: Promise<Browser> | null = null;

async function launch(): Promise<Browser> {
  const preferred = getAppConfig().browser.channel;
  const channels = [...new Set([preferred, 'msedge', 'chrome', 'chromium'])];
  const errors: string[] = [];
  for (const channel of channels) {
    try {
      return await chromium.launch({ channel: channel === 'chromium' ? undefined : channel, headless: true });
    } catch (e) {
      errors.push(`${channel}: ${(e as Error).message.split('\n')[0]}`);
    }
  }
  throw new InfraError(`Aucun navigateur disponible pour le test d'exécution (${errors.join(' | ')})`);
}

async function getBrowser(): Promise<Browser> {
  browserPromise ??= launch().catch((e) => {
    browserPromise = null;
    throw e;
  });
  const b = await browserPromise;
  if (!b.isConnected()) {
    browserPromise = null;
    return getBrowser();
  }
  return b;
}

export async function closeBrowser(): Promise<void> {
  if (browserPromise) (await browserPromise.catch(() => null))?.close();
  browserPromise = null;
}

export interface RuntimeEnv {
  rules: RuleSet;
  policy: PolicyDoc;
  samples?: SampleFile[];
  assertions?: Assertion[];
  contract: 'none' | 'forge-run';
}

function result(rules: RuleSet, id: string, findings: Finding[], note?: string, skipped = false): CheckResult[] {
  const r = rules.get(id);
  if (!r?.enabled) return [];
  return [
    {
      ruleId: id,
      title: r.title,
      category: 'runtime',
      severity: r.severity,
      verdict: skipped ? 'skipped' : findings.length ? 'fail' : 'pass',
      findings,
      userMessage: findings.length ? r.userMessage : undefined,
      note,
    },
  ];
}

export async function runtimeCheck(html: string, env: RuntimeEnv): Promise<{ results: CheckResult[]; beforeAfter?: BeforeAfter }> {
  const { rules } = env;
  const wantsRun = env.contract === 'forge-run' && Boolean(env.samples?.length) && rules.get('runtime.coherence')?.enabled;
  if (!rules.get('runtime.load')?.enabled && !rules.get('runtime.network')?.enabled && !wantsRun) return { results: [] };

  const timeout = getAppConfig().pipeline.runtimeTimeoutMs;
  const browser = await getBrowser();
  const context = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: true });
  const network: Finding[] = [];
  const errors: Finding[] = [];
  const coherence: Finding[] = [];
  let beforeAfter: BeforeAfter | undefined;
  try {
    const csp = cspString({ ...cspDirectives(env.policy, scriptHashes(html)), ...(env.policy.csp.headerOnly ?? {}) });
    await context.route('**/*', async (route) => {
      const url = route.request().url();
      if (url === TOOL_URL) {
        await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', headers: { 'content-security-policy': csp }, body: html });
      } else {
        if (network.length < 20) network.push({ message: `Tentative de connexion vers ${url.slice(0, 200)}` });
        await route.abort('blockedbyclient');
      }
    });
    const page = await context.newPage();
    page.on('websocket', (ws) => network.push({ message: `Tentative de connexion WebSocket vers ${ws.url()}` }));
    page.on('console', (msg) => {
      if (msg.type() === 'error' && errors.length < 20) errors.push({ message: msg.text().slice(0, 300) });
    });
    page.on('pageerror', (err) => {
      if (errors.length < 20) errors.push({ message: `Exception : ${err.message.slice(0, 300)}` });
    });
    page.on('popup', (p) => {
      network.push({ message: `Ouverture d'une fenêtre ${p.url()}` });
      void p.close();
    });

    await page.goto(TOOL_URL, { waitUntil: 'load', timeout });
    await page.waitForTimeout(800);

    if (wantsRun) {
      const inputRows: number[] = [];
      const before = env.samples!.map((s) => {
        const t = firstTable(s.data, s.name);
        inputRows.push(t.totalRows);
        return t;
      });
      beforeAfter = { before };
      const hasEntry = await page.evaluate<boolean>(`typeof (window.__forge && window.__forge.run) === 'function'`);
      if (!hasEntry) {
        coherence.push({ message: "L'outil n'expose pas window.__forge.run(files) : test sur les fichiers d'exemple impossible" });
      } else {
        const files = env.samples!.map((s) => ({ name: s.name, b64: s.data.toString('base64') }));
        const errorsBefore = errors.length;
        try {
          const raw = await Promise.race([
            page.evaluate<ToolOutput>(`(${RUN_IN_PAGE})(${JSON.stringify(files)})`),
            new Promise<never>((_, rej) => setTimeout(() => rej(new Error('délai dépassé')), timeout)),
          ]);
          const out: ToolOutput = raw;
          beforeAfter.after = { name: 'Résultat', headers: out.headers, rows: out.rows.slice(0, 20).map((r) => r.map(displayValue)), totalRows: out.total };
          coherence.push(...evaluateAssertions(env.assertions ?? [], out, inputRows));
        } catch (e) {
          const msg = (e as Error).message.split('\n')[0].slice(0, 300);
          coherence.push({ message: `Le traitement des fichiers d'exemple a échoué : ${msg}` });
          beforeAfter.error = msg;
        }
        coherence.push(...errors.slice(errorsBefore).map((f) => ({ message: `Erreur pendant le traitement : ${f.message}` })));
        errors.splice(errorsBefore);
      }
    }
  } catch (e) {
    if (e instanceof InfraError) throw e;
    errors.push({ message: `Chargement impossible : ${(e as Error).message.split('\n')[0]}` });
  } finally {
    await context.close().catch(() => {});
  }

  return {
    results: [
      ...result(rules, 'runtime.load', errors),
      ...result(rules, 'runtime.network', network),
      ...result(
        rules,
        'runtime.coherence',
        coherence,
        wantsRun ? undefined : "Pas de fichier d'exemple : vérification non applicable",
        !wantsRun,
      ),
    ],
    beforeAfter,
  };
}
