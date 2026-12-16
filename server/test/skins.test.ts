/**
 * Skins de l'interface : ils ne changent que l'habillage, jamais l'ergonomie.
 * - styles.css n'écrit ses couleurs que dans :root (variables), pour que chaque skin les redéfinisse ;
 * - skins.css n'emploie que des propriétés d'habillage (pas de dimension, marge, disposition, taille de texte) ;
 * - le choix est mémorisé par utilisateur.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { seedUsers } from '../src/core/auth.ts';
import { getDb } from '../src/core/db.ts';
import { ROOT } from '../src/core/paths.ts';
import { buildApp } from '../src/http/server.ts';
import { loadModules } from '../src/modules/registry.ts';

const WEB = resolve(ROOT, 'web', 'src');
const css = (name: string) => readFileSync(resolve(WEB, name), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

interface Rule {
  selector: string;
  decls: [string, string][];
  at: string[];
}

/** Lecture simple d'une feuille de style : règles (avec leurs @media / @keyframes englobants) et déclarations. */
function parse(text: string, at: string[] = []): Rule[] {
  const rules: Rule[] = [];
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf('{', i);
    if (open < 0) break;
    const selector = text.slice(i, open).trim();
    let depth = 1;
    let j = open + 1;
    while (j < text.length && depth) {
      if (text[j] === '{') depth++;
      else if (text[j] === '}') depth--;
      j++;
    }
    const body = text.slice(open + 1, j - 1);
    if (selector.startsWith('@')) rules.push(...parse(body, [...at, selector]));
    else {
      const decls = body
        .split(';')
        .map((d) => d.trim())
        .filter(Boolean)
        .map((d) => [d.slice(0, d.indexOf(':')).trim().toLowerCase(), d.slice(d.indexOf(':') + 1).trim()] as [string, string]);
      rules.push({ selector, decls, at });
    }
    i = j;
  }
  return rules;
}

const COLOR_LITERAL = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?)\(\s*\d|(?<![-\w])(?:white|black|red|green|blue|gray|grey|orange|yellow|purple|pink)(?![-\w])/i;

/**
 * Propriétés d'habillage : elles ne déplacent ni ne redimensionnent rien. Pas de police : une autre police
 * n'a ni la même largeur ni la même hauteur de ligne, et décale la page (mesuré : 8 à 16 px).
 */
const SKIN_PROPS = new Set([
  'color', 'background', 'background-color', 'background-image', 'background-size', 'background-position', 'background-repeat',
  'border-color', 'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color', 'border-radius',
  'box-shadow', 'text-shadow', 'outline-color', 'color-scheme', 'text-decoration-color', 'caret-color', 'accent-color', 'animation',
]);
/** Décor ajouté par un pseudo-élément : hors du flux, il ne reçoit jamais les clics. */
const DECOR_PROPS = new Set(['content', 'position', 'inset', 'pointer-events', 'z-index']);

describe('skins de l’interface', () => {
  it('styles.css n’écrit ses couleurs que dans :root (variables redéfinissables par les skins)', () => {
    const rules = parse(css('styles.css'));
    const literal = rules
      .filter((r) => r.selector !== ':root')
      .flatMap((r) => r.decls.filter(([p, v]) => !p.startsWith('--') && COLOR_LITERAL.test(v)).map(([p, v]) => `${r.selector} { ${p}: ${v} }`));
    expect(literal).toEqual([]);
  });

  it('skins.css ne touche qu’à l’habillage', () => {
    const problems: string[] = [];
    for (const r of parse(css('skins.css'))) {
      if (r.at.some((a) => a.startsWith('@keyframes'))) {
        for (const [p] of r.decls) if (!['visibility', 'opacity', 'color', 'text-shadow', 'box-shadow'].includes(p)) problems.push(`${r.at.join(' ')} ${r.selector} : ${p}`);
        continue;
      }
      const decor = /::(before|after)\s*$/.test(r.selector.split(',').at(-1)!);
      for (const [p, v] of r.decls) {
        if (p.startsWith('--') || SKIN_PROPS.has(p)) continue;
        if (decor && DECOR_PROPS.has(p)) {
          if (p === 'position' && !['fixed', 'absolute'].includes(v)) problems.push(`${r.selector} : position ${v}`);
          if (p === 'pointer-events' && v !== 'none') problems.push(`${r.selector} : pointer-events ${v}`);
          continue;
        }
        problems.push(`${r.selector} : ${p}`);
      }
      // Un décor ajouté ne doit jamais recevoir les clics.
      if (decor && r.decls.some(([p, v]) => p === 'position' && v === 'fixed') && !r.decls.some(([p, v]) => p === 'pointer-events' && v === 'none')) {
        problems.push(`${r.selector} : décor sans pointer-events: none`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('les animations de décor s’arrêtent quand le poste demande moins d’animations', () => {
    const rules = parse(css('skins.css'));
    const animated = rules.filter((r) => !r.at.length && r.decls.some(([p]) => p === 'animation')).map((r) => r.selector);
    const stopped = rules
      .filter((r) => r.at.some((a) => a.includes('prefers-reduced-motion')))
      .filter((r) => r.decls.some(([p, v]) => p === 'animation' && v === 'none'))
      .map((r) => r.selector);
    for (const sel of animated) {
      const target = sel.replace(/:root\[data-skin="[^"]+"\]/, '').trim();
      expect(stopped.some((s) => s.replace(/:root\[data-skin\]/, '').trim() === target), sel).toBe(true);
    }
  });

  describe('choix mémorisé par utilisateur', () => {
    beforeAll(async () => {
      getDb();
      seedUsers();
      await loadModules();
    });

    it('défaut, enregistrement, relecture à la connexion, valeur inconnue refusée', async () => {
      const app = await buildApp();
      const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'bob', password: 'bob' } });
      expect(login.json().skin).toBe('default');
      const cookies = { forge_sid: login.cookies.find((c) => c.name === 'forge_sid')!.value };

      const put = await app.inject({ method: 'PUT', url: '/api/me/skin', cookies, payload: { skin: 'forge98' } });
      expect(put.statusCode).toBe(200);
      expect((await app.inject({ method: 'GET', url: '/api/auth/me', cookies })).json().skin).toBe('forge98');
      const again = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'bob', password: 'bob' } });
      expect(again.json().skin).toBe('forge98');

      expect((await app.inject({ method: 'PUT', url: '/api/me/skin', cookies, payload: { skin: '<script>' } })).statusCode).toBe(400);
      expect((await app.inject({ method: 'PUT', url: '/api/me/skin', payload: { skin: 'dark' } })).statusCode).toBe(401);

      await app.inject({ method: 'PUT', url: '/api/me/skin', cookies, payload: { skin: 'default' } });
      expect((await app.inject({ method: 'GET', url: '/api/auth/me', cookies })).json().skin).toBe('default');
    });
  });
});
