/**
 * Import d'un outil existant : correction mécanique (sans IA), relais des actions dans un vrai navigateur,
 * correction ciblée par morceaux et rapport de sécurité.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, type Browser } from 'playwright-core';
import { getAppConfig } from '../src/core/config.ts';
import { currentDependencies, findDependency } from '../src/core/dependencies.ts';
import { currentPolicy, resolveRules } from '../src/core/policy.ts';
import { getDb } from '../src/core/db.ts';
import { packageHtml } from '../src/packaging/html.ts';
import { handlerNames, mechanicalFix } from '../src/pipeline/importFix.ts';
import { applyFragmentAnswer, locateFragments } from '../src/pipeline/importRepair.ts';
import { buildSecurityReport, reportPdfContent } from '../src/pipeline/importReport.ts';
import { createPdf } from '../src/formats/pdf.ts';
import { packageAndCheck, WEB_APP_MANDATORY } from './helpers.ts';

const LIBS = ['xlsx', 'dompurify', 'chart.js'];
const page = (head: string, body: string, script = '') =>
  `<!doctype html><html lang="fr"><head><title>Outil</title>${head}</head><body>${body}${script ? `<script>\n${script}\n</script>` : ''}</body></html>`;

beforeAll(() => {
  getDb();
});

describe('gestionnaires compris par le relais', () => {
  it('accepte des appels de fonctions de l\'outil avec des valeurs simples', () => {
    expect(handlerNames('goToStep(1)')).toEqual(['goToStep']);
    expect(handlerNames("setFilter('crit', this.value, -1, !true)")).toEqual(['setFilter']);
    expect(handlerNames('event.stopPropagation(); closeTab(id, event); return false;')!.sort()).toEqual(['closeTab', 'id']);
    expect(handlerNames('app.render()')).toEqual(['app']);
    expect(handlerNames("this.parentNode.classList.toggle('open')")).toEqual([]);
  });

  it('refuse ce qui n\'est pas un simple appel, ou qui mène à la fenêtre', () => {
    for (const code of [
      'x = 1',
      'a[b]()',
      'f(1 + 2)',
      '(function () {})()',
      "eval('1')",
      "setTimeout('go()', 10)",
      'window.go()',
      'this.ownerDocument.defaultView.go()',
      'this.form.submit()',
      'f(this.constructor)',
      'f(',
    ])
      expect(handlerNames(code), code).toBeNull();
  });
});

describe('correction mécanique', () => {
  it('ne touche pas un fichier déjà conforme', () => {
    const src = page('', '<p id="x">Bonjour</p>', "document.getElementById('x').textContent = 'ok';");
    const r = mechanicalFix(src, LIBS);
    expect(r.edits).toBe(0);
    expect(r.source).toBe(src);
    expect(r.changes).toEqual([]);
  });

  it('retire les polices en ligne et remplace une bibliothèque de la liste blanche chargée depuis Internet', () => {
    const src = page(
      '<link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Inter" rel="stylesheet">' +
        '<script src="https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js"></script>' +
        '<script src="https://example.com/inconnue.js"></script><style>@import url("https://fonts.googleapis.com/css?family=X"); p { color: red }</style>',
      '<p>x</p>',
    );
    const r = mechanicalFix(src, LIBS);
    expect(r.source).not.toMatch(/googleapis|cdnjs/);
    expect(r.source).toContain('https://example.com/inconnue.js'); // bibliothèque inconnue : laissée à la correction ciblée
    expect(r.source).toContain('p { color: red }');
    expect(r.dependencies).toEqual(['xlsx']);
    expect(r.changes.join(' ')).toMatch(/SheetJS.*0\.18\.5.*version vérifiée/);
    expect(r.changes.join(' ')).toMatch(/Google Fonts/);
  });

  it('confie les actions au relais, dans le HTML comme dans le HTML construit par le code', () => {
    const src = page(
      '',
      '<button onclick="go(1)">Go</button><input onchange="pick(this.value)"><button onclick="x = 1">Complexe</button>',
      [
        "function render(list) {",
        "  const el = document.getElementById('out');",
        "  el.innerHTML = list.map(i => `<li onclick=\"show('${i}')\">${i}</li>`).join('');",
        "  el.innerHTML += '<b onclick=\"go(' + list.length + ')\">' + list.length + '</b>';",
        "  el.insertAdjacentHTML('beforeend', '<i>' + list[0] + '</i>');",
        "  el.innerHTML = '<p>statique</p>';",
        '}',
      ].join('\n'),
    );
    const r = mechanicalFix(src, LIBS);
    expect(r.source).toContain('<button data-forge-onclick="go(1)">');
    expect(r.source).toContain('<input data-forge-onchange="pick(this.value)">');
    expect(r.source).toContain('<button onclick="x = 1">'); // non compris : laissé tel quel
    expect(r.source).toContain('`<li data-forge-onclick="show(\'${i}\')">${i}</li>`');
    expect(r.source).toContain('\'<b data-forge-onclick="go(\' + list.length + \')">\'');
    expect(r.source).toContain("__forgeHtml(el, list.map(");
    expect(r.source).toMatch(/__forgeHtml\(el, '<b [^;]*, 'append'\)/);
    expect(r.source).toContain("__forgeHtml(el, '<i>' + list[0] + '</i>', 'adjacent', 'beforeend')");
    expect(r.source).toContain("el.innerHTML = '<p>statique</p>'"); // littéral statique : déjà sûr
    expect(r.dependencies).toEqual(['dompurify']);
    // Relais placé avant le premier script de la page, avec les seules fonctions vues dans les gestionnaires.
    expect(r.source.indexOf('function __forgeRun')).toBeLessThan(r.source.indexOf('function render'));
    expect(r.source).toMatch(/"go": \(\) =>/);
    expect(r.source).toMatch(/"show": \(\) =>/);
    expect(r.source).not.toMatch(/"x": \(\) =>/);
  });

  it('le résultat passe les contrôles bloquants concernés', async () => {
    const src = page(
      '<link href="https://fonts.googleapis.com/css2?family=Inter" rel="stylesheet">',
      '<button onclick="go()">Go</button><div id="out"></div>',
      "function go() { document.getElementById('out').innerHTML = '<span onclick=\"go()\">' + new Date() + '</span>'; }",
    );
    const r = mechanicalFix(src, LIBS);
    const { results } = await packageAndCheck(r.source, r.dependencies);
    const failed = results.filter((x) => x.verdict === 'fail' && x.severity === 'blocking').map((x) => x.ruleId);
    expect(failed).toEqual([]);
  });
});

describe('relais et insertion assainie, dans un navigateur', () => {
  let browser: Browser;
  beforeAll(async () => {
    const channel = getAppConfig().browser.channel;
    browser = await chromium.launch({ channel: channel === 'chromium' ? undefined : channel, headless: true }).catch(() => chromium.launch({ headless: true }));
  });
  afterAll(() => browser?.close());

  async function open(source: string, dependencies: string[]) {
    const policy = currentPolicy().content;
    const doc = currentDependencies().content;
    const html = packageHtml(source, dependencies.map((d) => findDependency(doc, d)!), policy, 'test');
    const p = await browser.newPage();
    const errors: string[] = [];
    p.on('pageerror', (e) => errors.push(e.message));
    await p.setContent(html);
    return { p, errors };
  }

  it('exécute les actions de l\'outil, et elles seules', async () => {
    const src = page(
      '',
      // Données « piégées » (comme une cellule d'un fichier) : lues par le code, jamais modifiées par la correction.
      '<table><tbody id="rows"></tbody></table><div id="log"></div><input id="champ" value="abc" onchange="note(this.value)"><button id="b" onclick="build(2)">Construire</button>' +
        '<div id="donnees" hidden data-cellule="&lt;img src=x onerror=&quot;note(1)&quot;&gt;piège"></div>',
      [
        "const journal = [];",
        "function note(v) { journal.push(v); document.getElementById('log').textContent = journal.join('|'); }",
        "function build(n) {",
        "  let h = '';",
        "  for (let i = 1; i <= n; i++) h += `<tr><td>${i}</td><td><button class=\"ligne\" onclick=\"note('ligne ${i}'); event.stopPropagation()\">Voir</button></td></tr>`;",
        "  const cellule = document.getElementById('donnees').dataset.cellule;",
        "  document.getElementById('rows').innerHTML = h + '<tr><td>' + cellule + '</td></tr>';",
        '}',
      ].join('\n'),
    );
    const r = mechanicalFix(src, LIBS);
    const { p, errors } = await open(r.source, r.dependencies);
    await p.click('#b');
    // Lignes de tableau insérées dans le <tbody> (contexte respecté), contenu assaini (onerror retiré).
    expect(await p.locator('#rows tr').count()).toBe(3);
    expect(await p.locator('#rows img').count()).toBe(1);
    expect(await p.locator('#rows img[onerror]').count()).toBe(0);
    await p.click('#rows tr:nth-child(2) button.ligne');
    await p.fill('#champ', 'xyz');
    await p.press('#champ', 'Tab'); // l'événement change part quand le champ perd le focus
    expect(await p.textContent('#log')).toBe('ligne 2|xyz');
    // Une action injectée qui vise la fenêtre est ignorée.
    await p.evaluate(() => {
      const b = document.createElement('button');
      b.id = 'piege';
      b.setAttribute('data-forge-onclick', "this.ownerDocument.defaultView.note('piégé'); note.constructor('x')");
      document.body.append(b);
    });
    await p.click('#piege');
    expect(await p.textContent('#log')).toBe('ligne 2|xyz');
    expect(errors).toEqual([]);
    await p.close();
  });
});

describe('correction ciblée', () => {
  const rules = () => resolveRules(currentPolicy().content, WEB_APP_MANDATORY);

  it('envoie seulement la fonction en cause, et la remet à sa place', async () => {
    const src = page(
      '<script src="https://example.com/inconnue.js"></script>',
      '<p id="x"></p>',
      ['function a() { return 1; }', "function sauver(v) {\n  localStorage.setItem('k', v);\n}", 'function b() { return 2; }'].join('\n'),
    );
    const { results } = await packageAndCheck(src);
    const failing = results.filter((r) => r.verdict === 'fail' && r.severity === 'blocking');
    const located = locateFragments(src, failing, rules());
    const js = located.fragments.find((f) => !f.html)!;
    expect(js.code).toBe("function sauver(v) {\n  localStorage.setItem('k', v);\n}");
    expect(js.problems.join(' ')).toMatch(/localStorage/);
    const html = located.fragments.find((f) => f.html)!;
    expect(html.code).toBe('<script src="https://example.com/inconnue.js"></script>');

    const answer = applyFragmentAnswer(src, located.fragments, {
      fragments: [
        { id: js.id, code: 'function sauver(v) {\n  /* conservation retirée */\n}' },
        { id: html.id, code: '' },
      ],
      changes: ["L'outil ne conserve plus vos saisies d'une ouverture à l'autre."],
    });
    expect(answer.applied).toBe(2);
    expect(answer.source).toContain('function a() { return 1; }');
    expect(answer.source).toContain('function b() { return 2; }');
    expect(answer.source).not.toMatch(/localStorage|example\.com/);
    expect(answer.changes).toHaveLength(1);
  });

  it('rejette un morceau invalide ou qui casse le script, sans rien modifier', () => {
    const src = page('', '<p></p>', "function f() { localStorage.clear(); }\nfunction g() {}");
    const fr = { id: 'M1', start: src.indexOf('function f'), end: src.indexOf('\nfunction g'), code: 'function f() { localStorage.clear(); }', module: false, problems: [] };
    expect(applyFragmentAnswer(src, [fr], { fragments: [{ id: 'M1', code: 'function f( {' }] })).toMatchObject({ applied: 0, source: src });
    expect(applyFragmentAnswer(src, [fr], { fragments: [{ id: 'M1', code: 'function f() {}</script><script>alert(1)' }] }).applied).toBe(0);
    expect(applyFragmentAnswer(src, [fr], { fragments: [] }).rejected[0]).toMatch(/non renvoyé/);
    // Valide seul, mais une déclaration en double casse le script entier : rien n'est retenu.
    const dup = applyFragmentAnswer(src, [fr], { fragments: [{ id: 'M1', code: 'const g = 1;' }] });
    expect(dup).toMatchObject({ applied: 0, source: src });
  });
});

describe('rapport de sécurité', () => {
  it('classe chaque point et se télécharge en PDF', async () => {
    const src = page(
      '<link href="https://fonts.googleapis.com/css2?family=Inter" rel="stylesheet">',
      '<button onclick="go()">Go</button>',
      "function go() { localStorage.setItem('a', '1'); }",
    );
    const before = await packageAndCheck(src);
    const fix = mechanicalFix(src, LIBS);
    const after = await packageAndCheck(fix.source, fix.dependencies);
    const report = buildSecurityReport({ fileName: 'outil.html', bytes: src.length, lines: 1, original: before.results, afterAuto: after.results, autoChanges: fix.changes, ai: { fragments: 1, chars: 50, tokens: 1500, unlocated: 0 } });
    expect(report.verdict).toBe('ai');
    const treatment = Object.fromEntries(report.points.map((p) => [p.ruleId, p.treatment]));
    expect(treatment).toMatchObject({ 'html.external-url': 'auto', 'html.inline-handlers': 'auto', 'js.storage': 'ai' });
    expect(report.points.every((p) => p.why.length > 20)).toBe(true);
    const pdf = await createPdf(reportPdfContent(report));
    expect(Buffer.from(pdf.slice(0, 5)).toString()).toBe('%PDF-');
  });
});
