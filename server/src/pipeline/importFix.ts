/**
 * Correction mécanique d'un outil importé, SANS IA : des transformations sûres, vérifiables et reproductibles,
 * appliquées au texte d'origine aux seuls endroits concernés (le reste du fichier est conservé à l'octet près).
 *
 * - Ressources en ligne (<link> : polices Google, feuilles de style, icônes ; @import en CSS) : retirées.
 *   L'outil s'affiche avec les polices de l'ordinateur.
 * - Bibliothèque chargée depuis Internet et disponible dans la liste blanche (SheetJS, DOMPurify, Chart.js) :
 *   la balise est retirée et la bibliothèque déclarée ; la Forge embarque sa version vérifiée.
 * - Gestionnaires d'événements écrits dans le HTML (onclick="…", y compris dans les morceaux de HTML construits par
 *   le code) : renommés en data-forge-onclick="…" et exécutés par un petit relais ajouté avant le premier script.
 *   Le relais n'évalue jamais de code : il ne comprend que des appels de fonctions de l'outil avec des valeurs simples
 *   (texte, nombre, this.value, event…), vérifiés ici à l'avance ; un gestionnaire plus complexe est laissé tel quel
 *   (il sera corrigé par l'IA, morceau par morceau).
 * - Insertion de HTML construit à partir de données (el.innerHTML = …, +=, outerHTML, insertAdjacentHTML) : remplacée
 *   par __forgeHtml(el, …), qui assainit le HTML avec DOMPurify (bibliothèque de la liste blanche) puis insère des nœuds,
 *   en tenant compte du contexte des tableaux (lignes insérées dans un <tbody>).
 *
 * Tout le reste (stockage dans le navigateur, ouverture de fenêtres, accès réseau…) relève d'une correction ciblée.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import * as acorn from 'acorn';
import { parse } from 'parse5';

export interface MechanicalFix {
  source: string;
  /** Bibliothèques de la liste blanche à déclarer (en plus de celles déjà reconnues). */
  dependencies: string[];
  /** Ce qui a été fait, en français simple (rapport, conversation). */
  changes: string[];
  /** Nombre de modifications élémentaires. */
  edits: number;
}

interface Edit {
  start: number;
  end: number;
  text: string;
}

/** Bibliothèques reconnues d'après l'adresse d'où elles étaient chargées. */
const LIBRARIES: { name: string; label: string; test: RegExp }[] = [
  { name: 'xlsx', label: 'Excel (SheetJS)', test: /(sheetjs|xlsx)[^/]*\.js(\?|$)|\/xlsx\//i },
  { name: 'dompurify', label: 'DOMPurify', test: /purify[^/]*\.js(\?|$)|\/dompurify\//i },
  { name: 'chart.js', label: 'graphiques (Chart.js)', test: /chart(\.umd)?(\.min)?\.js(\?|$)|\/chart\.js\//i },
];

const HTML_PROPS = new Set(['innerHTML', 'outerHTML']);
const SANITIZERS = new Set(['DOMPurify.sanitize']);
const EXTERNAL = /^\s*(https?:)?\/\//i;

function walkHtml(node: any, fn: (n: any) => void) {
  fn(node);
  for (const ch of node.childNodes ?? []) walkHtml(ch, fn);
  if (node.content) walkHtml(node.content, fn);
}
const attrOf = (n: any, name: string): string | undefined => n.attrs?.find((a: any) => a.name === name)?.value;

function walkJs(node: any, parent: any, fn: (n: any, parent: any) => void | false) {
  if (fn(node, parent) === false) return;
  for (const k of Object.keys(node)) {
    if (k === 'loc' || k === 'start' || k === 'end') continue;
    const v = node[k];
    if (Array.isArray(v)) {
      for (const child of v) if (child && typeof child.type === 'string') walkJs(child, node, fn);
    } else if (v && typeof v === 'object' && typeof v.type === 'string') walkJs(v, node, fn);
  }
}

function memberPath(n: any): string | null {
  if (n.type === 'Identifier') return n.name;
  if (n.type === 'MemberExpression' && !n.computed && n.property.type === 'Identifier') {
    const o = memberPath(n.object);
    return o ? `${o}.${n.property.name}` : null;
  }
  return null;
}

/** Même règle que le contrôle « Insertion de HTML non assaini » : littéral statique ou appel à un assainisseur. */
function isSafeHtml(n: any): boolean {
  if (!n) return true;
  if (n.type === 'Literal') return typeof n.value === 'string' || typeof n.value === 'number';
  if (n.type === 'TemplateLiteral') return n.expressions.length === 0;
  if (n.type === 'CallExpression') return SANITIZERS.has(memberPath(n.callee) ?? '');
  if (n.type === 'ConditionalExpression') return isSafeHtml(n.consequent) && isSafeHtml(n.alternate);
  return false;
}

// ------------------------------------------------------------------ Gestionnaires d'événements

/**
 * Un gestionnaire écrit dans le HTML est-il compris par le relais ? Suite d'appels (fonction de l'outil, méthode de
 * this ou d'event), « return false » ; arguments : texte, nombre, booléen, null, this, event, this.x.y, event.x.y,
 * nom d'une variable de l'outil, avec éventuellement « ! » ou « - » devant. Renvoie les noms de l'outil utilisés.
 */
export function handlerNames(code: string): string[] | null {
  let ast: any;
  try {
    ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'script', allowReturnOutsideFunction: true });
  } catch {
    return null;
  }
  const names = new Set<string>();
  const root = (n: any): any => (n.type === 'MemberExpression' ? root(n.object) : n);
  const chain = (n: any): boolean => {
    if (n.type === 'Identifier') return !DENIED_ROOTS.includes(n.name);
    if (n.type === 'ThisExpression') return true;
    return n.type === 'MemberExpression' && !n.computed && n.property.type === 'Identifier' && !DENIED_MEMBERS.includes(n.property.name) && chain(n.object);
  };
  const useName = (n: any) => {
    const r = root(n);
    if (r.type === 'Identifier' && r.name !== 'event' && r.name !== 'undefined') names.add(r.name);
  };
  const arg = (n: any): boolean => {
    if (n.type === 'Literal') return n.regex === undefined && n.bigint === undefined;
    if (n.type === 'UnaryExpression') return (n.operator === '!' || n.operator === '-') && arg(n.argument);
    if (chain(n)) {
      useName(n);
      return true;
    }
    return false;
  };
  const call = (n: any): boolean => {
    if (n.type !== 'CallExpression' || n.optional || !chain(n.callee)) return false;
    if (n.callee.type === 'ThisExpression') return false;
    // Méthode de l'élément ou de l'événement : seulement celles de la liste (pas de this.form.submit()…).
    const r = root(n.callee);
    if ((r.type === 'ThisExpression' || (r.type === 'Identifier' && r.name === 'event')) && !ELEMENT_METHODS.includes(n.callee.property?.name)) return false;
    useName(n.callee);
    return n.arguments.every(arg);
  };
  for (const st of ast.body) {
    if (st.type === 'EmptyStatement') continue;
    if (st.type === 'ReturnStatement' && (!st.argument || (st.argument.type === 'Literal' && typeof st.argument.value === 'boolean'))) continue;
    if (st.type === 'ExpressionStatement' && call(st.expression)) continue;
    return null;
  }
  return [...names];
}

/**
 * Noms jamais confiés au relais : fonctions du navigateur qui exécutent du code, chargent ou naviguent, objets qui
 * donnent accès à la fenêtre. Un gestionnaire qui les utilise reste tel quel (correction ciblée).
 */
export const DENIED_ROOTS = [
  'window', 'self', 'globalThis', 'top', 'parent', 'frames', 'opener', 'document', 'location', 'navigator', 'history',
  'eval', 'Function', 'setTimeout', 'setInterval', 'fetch', 'XMLHttpRequest', 'WebSocket', 'importScripts', 'open',
  'postMessage', 'localStorage', 'sessionStorage', 'indexedDB', 'Worker', 'SharedWorker',
];
/** Propriétés qui mènent de n'importe quel objet à la fenêtre ou au constructeur de fonctions. */
export const DENIED_MEMBERS = [
  'constructor', '__proto__', 'prototype', 'ownerDocument', 'defaultView', 'contentWindow', 'contentDocument', 'opener',
  'parent', 'top', 'frames', 'self', 'window', 'globalThis', 'document', 'location', 'view', 'srcdoc', 'innerHTML',
  'outerHTML', 'insertAdjacentHTML', 'setAttribute', 'eval',
];
/**
 * Méthodes de l'élément (this), de ses voisins ou de l'événement que le relais peut appeler : affichage et focus
 * seulement (classList.toggle, ouverture d'un dialogue…), jamais d'envoi de formulaire ni d'écriture de HTML.
 */
export const ELEMENT_METHODS = [
  'preventDefault', 'stopPropagation', 'stopImmediatePropagation', 'select', 'focus', 'blur', 'click', 'scrollIntoView', 'reset',
  'toggle', 'add', 'remove', 'show', 'showModal', 'close',
];

/** Attribut on…= dans un texte : nom de l'événement et code (entre guillemets). */
const HANDLER_IN_TEXT = /\son([a-z]{3,})\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
/** Occurrence à renommer, dans le texte brut d'une chaîne. */
const HANDLER_NAME = /(\s)on([a-z]{3,})(\s*=)/gi;

// ------------------------------------------------------------------ Relais ajouté à l'outil

/** Lignes, cellules et options : le HTML est analysé dans le contexte de l'élément (sinon <tr> serait perdu). */
const SHIM_HTML = `
const __FORGE_WRAP = { TABLE: ['<table>', '</table>', 1], THEAD: ['<table><tbody>', '</tbody></table>', 2], TBODY: ['<table><tbody>', '</tbody></table>', 2], TFOOT: ['<table><tbody>', '</tbody></table>', 2], TR: ['<table><tbody><tr>', '</tr></tbody></table>', 3], SELECT: ['<select>', '</select>', 1], OPTGROUP: ['<select>', '</select>', 1] };
function __forgeHtml(el, html, mode, position) {
  if (!el) return;
  const where = String(position || '').toLowerCase();
  const outside = mode === 'replace' || where === 'beforebegin' || where === 'afterend';
  const context = outside ? el.parentElement : el;
  const wrap = __FORGE_WRAP[context ? context.tagName : 'DIV'];
  const text = html === null || html === undefined ? '' : String(html);
  const fragment = DOMPurify.sanitize(wrap ? wrap[0] + text + wrap[1] : text, { ADD_ATTR: ['target'], RETURN_DOM_FRAGMENT: true });
  let box = fragment;
  for (let i = 0; wrap && i < wrap[2] && box.firstElementChild; i++) box = box.firstElementChild;
  const nodes = Array.from(box.childNodes);
  if (mode === 'append') el.append(...nodes);
  else if (mode === 'replace') el.replaceWith(...nodes);
  else if (mode === 'adjacent') {
    if (where === 'beforebegin') el.before(...nodes);
    else if (where === 'afterbegin') el.prepend(...nodes);
    else if (where === 'afterend') el.after(...nodes);
    else el.append(...nodes);
  } else el.replaceChildren(...nodes);
}`;

function shimHandlers(names: string[], events: string[]): string {
  const getters = names.map((n) => `  ${JSON.stringify(n)}: () => (typeof ${n} === 'undefined' ? undefined : ${n})`).join(',\n');
  return `
const __FORGE_NAMES = {
${getters}
};
function __forgeTokens(code) {
  const out = [];
  let i = 0;
  while (i < code.length) {
    const c = code[i];
    if (/\\s/.test(c)) { i++; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1, s = '';
      while (j < code.length && code[j] !== c) { if (code[j] === '\\\\' && j + 1 < code.length) { j++; s += ({ n: '\\n', t: '\\t', r: '\\r' })[code[j]] || code[j]; } else s += code[j]; j++; }
      if (j >= code.length) return null;
      out.push({ t: 'str', v: s }); i = j + 1; continue;
    }
    const num = /^(\\d+\\.?\\d*(e[+-]?\\d+)?|\\.\\d+)/i.exec(code.slice(i));
    if (num) { out.push({ t: 'num', v: Number(num[0]) }); i += num[0].length; continue; }
    const id = /^[A-Za-z_$][\\w$]*/.exec(code.slice(i));
    if (id) { out.push({ t: 'id', v: id[0] }); i += id[0].length; continue; }
    if ('(),.;!-'.includes(c)) { out.push({ t: c }); i++; continue; }
    return null;
  }
  return out;
}
const __FORGE_DENIED = ${JSON.stringify(DENIED_MEMBERS)};
const __FORGE_METHODS = ${JSON.stringify(ELEMENT_METHODS)};
function __forgeRun(code, owner0, event) {
  const tokens = __forgeTokens(code);
  if (!tokens) return console.warn('La Forge : gestionnaire non compris', code);
  let p = 0, result;
  const peek = () => tokens[p], take = (t) => (tokens[p] && tokens[p].t === t ? tokens[p++] : null);
  const fail = () => { throw new Error('gestionnaire non compris : ' + code); };
  const chain = () => {
    const first = take('id') || fail();
    const path = [first.v];
    while (peek() && peek().t === '.') { p++; const m = (take('id') || fail()).v; if (__FORGE_DENIED.includes(m)) fail(); path.push(m); }
    return path;
  };
  const rootOf = (name) => {
    if (name === 'this') return owner0;
    if (name === 'event') return event;
    if (name === 'undefined') return undefined;
    if (name === 'true') return true;
    if (name === 'false') return false;
    if (name === 'null') return null;
    const get = __FORGE_NAMES[name];
    if (!get) fail();
    return get();
  };
  const walk = (path) => { let v = rootOf(path[0]); for (let k = 1; k < path.length; k++) v = v == null ? undefined : v[path[k]]; return v; };
  const value = () => {
    if (take('!')) return !value();
    if (take('-')) return -value();
    const t = peek();
    if (t && (t.t === 'str' || t.t === 'num')) { p++; return t.v; }
    return walk(chain());
  };
  const call = (path) => {
    take('(') || fail();
    const args = [];
    if (!take(')')) { do args.push(value()); while (take(',')); take(')') || fail(); }
    if ((path[0] === 'this' || path[0] === 'event') && !(path.length > 1 && __FORGE_METHODS.includes(path[path.length - 1]))) fail();
    const owner = path.length > 1 ? walk(path.slice(0, -1)) : undefined;
    const fn = path.length > 1 ? (owner == null ? undefined : owner[path[path.length - 1]]) : rootOf(path[0]);
    if (typeof fn !== 'function') fail();
    return fn.apply(owner, args);
  };
  try {
    while (p < tokens.length) {
      if (take(';')) continue;
      const t = peek();
      if (t.t === 'id' && t.v === 'return') { p++; const r = peek() && peek().t !== ';' ? value() : undefined; if (r === false && event) event.preventDefault(); result = r; continue; }
      result = call(chain());
    }
  } catch (e) {
    console.warn('La Forge :', e && e.message ? e.message : e);
  }
  return result;
}
const __FORGE_DIRECT = ['focus', 'blur', 'load', 'error', 'mouseenter', 'mouseleave', 'scroll', 'invalid', 'toggle'];
const __FORGE_WINDOW = ['load', 'resize', 'beforeunload', 'hashchange', 'popstate', 'online', 'offline'];
function __forgeDispatch(event, type) {
  const attr = 'data-forge-on' + type;
  if (__FORGE_DIRECT.includes(type)) {
    const t = event.target;
    if (t && t.getAttribute && t.hasAttribute(attr) && t !== document.body) __forgeRun(t.getAttribute(attr), t, event);
    return;
  }
  for (let el = event.target; el && el.getAttribute; el = el.parentElement) {
    if (el.hasAttribute(attr)) __forgeRun(el.getAttribute(attr), el, event);
    if (event.cancelBubble) break;
  }
}
for (const type of ${JSON.stringify(events)}) {
  document.addEventListener(type, (event) => __forgeDispatch(event, type), __FORGE_DIRECT.includes(type));
  if (__FORGE_WINDOW.includes(type)) {
    window.addEventListener(type, (event) => {
      const body = document.body;
      if (body && body.hasAttribute('data-forge-on' + type)) __forgeRun(body.getAttribute('data-forge-on' + type), body, event);
    });
  }
}`;
}

// ------------------------------------------------------------------ Correction

export function mechanicalFix(html: string, allowedLibraries: string[]): MechanicalFix {
  const doc = parse(html, { sourceCodeLocationInfo: true }) as any;
  const edits: Edit[] = [];
  const dependencies = new Set<string>();
  const changes: string[] = [];
  const handlerFns = new Set<string>();
  const events = new Set<string>();
  let fonts = 0;
  let otherLinks = 0;
  let cssImports = 0;
  let renamedHtml = 0;
  let renamedJs = 0;
  let htmlSinks = 0;
  let bodyEnd: number | undefined;
  let firstScript: number | undefined;

  /** Gestionnaires d'un texte de HTML : tous compris ? (noms et événements retenus seulement si oui) */
  const acceptHandlers = (text: string): boolean => {
    const found: { type: string; names: string[] }[] = [];
    let total = 0;
    for (const m of text.matchAll(/\son[a-z]{3,}\s*=/gi)) if (m) total++;
    for (const m of text.matchAll(HANDLER_IN_TEXT)) {
      const names = handlerNames(m[2] ?? m[3] ?? '');
      if (!names) return false;
      found.push({ type: m[1].toLowerCase(), names });
    }
    if (found.length !== total) return false;
    for (const f of found) {
      events.add(f.type);
      for (const n of f.names) handlerFns.add(n);
    }
    return true;
  };

  walkHtml(doc, (n) => {
    const loc = n.sourceCodeLocation;
    if (n.tagName === 'body' && loc?.endTag) bodyEnd = loc.endTag.startOffset;
    if (!n.tagName || !loc) return;
    if (n.tagName === 'script' && firstScript === undefined) firstScript = loc.startOffset;

    // Ressources en ligne : <link> (polices, styles, icônes).
    if (n.tagName === 'link') {
      const href = attrOf(n, 'href') ?? '';
      if (/fonts\.(googleapis|gstatic)\.com/i.test(href)) fonts++;
      else otherLinks++;
      edits.push({ start: loc.startOffset, end: loc.endOffset, text: '' });
      return;
    }
    // Bibliothèque chargée depuis Internet et disponible dans la liste blanche.
    if (n.tagName === 'script' && attrOf(n, 'src') !== undefined) {
      const src = attrOf(n, 'src') ?? '';
      const lib = LIBRARIES.find((l) => l.test.test(src) && allowedLibraries.includes(l.name));
      if (lib && EXTERNAL.test(src)) {
        dependencies.add(lib.name);
        const version = /(\d+\.\d+\.\d+)/.exec(src)?.[1];
        changes.push(
          `Bibliothèque ${lib.label}${version ? ` ${version}` : ''} chargée depuis Internet : remplacée par la version vérifiée par la Forge, embarquée dans l'outil.`,
        );
        edits.push({ start: loc.startOffset, end: loc.endOffset, text: '' });
      }
      return;
    }
    // Gestionnaires d'événements dans le HTML.
    for (const a of n.attrs ?? []) {
      if (!/^on[a-z]{3,}$/i.test(a.name)) continue;
      const names = handlerNames(a.value);
      const at = loc.attrs?.[a.name];
      if (!names || !at) continue;
      events.add(a.name.slice(2).toLowerCase());
      for (const x of names) handlerFns.add(x);
      edits.push({ start: at.startOffset, end: at.startOffset + a.name.length, text: `data-forge-${a.name.toLowerCase()}` });
      renamedHtml++;
    }
    // @import d'une feuille de style en ligne.
    if (n.tagName === 'style') {
      const t = n.childNodes?.[0];
      const tl = t?.sourceCodeLocation;
      if (t && tl) {
        for (const m of String(t.value).matchAll(/@import\s+(url\()?\s*["']?(https?:)?\/\/[^;]*;?/gi)) {
          edits.push({ start: tl.startOffset + (m.index ?? 0), end: tl.startOffset + (m.index ?? 0) + m[0].length, text: '' });
          if (/fonts\.googleapis/i.test(m[0])) fonts++;
          else cssImports++;
        }
      }
    }
    // Scripts écrits dans la page.
    if (n.tagName === 'script' && attrOf(n, 'src') === undefined) {
      const type = (attrOf(n, 'type') ?? '').trim().toLowerCase();
      if (type && !['text/javascript', 'application/javascript', 'module'].includes(type)) return;
      const t = n.childNodes?.[0];
      const tl = t?.sourceCodeLocation;
      if (!t || !tl) return;
      const r = fixScript(String(t.value), type === 'module', tl.startOffset, acceptHandlers);
      edits.push(...r.edits);
      renamedJs += r.renamed;
      htmlSinks += r.sinks;
    }
  });

  if (fonts) changes.push("Polices téléchargées depuis Internet (Google Fonts) retirées : l'outil s'affiche avec les polices de l'ordinateur.");
  if (otherLinks) changes.push(`${otherLinks === 1 ? 'Lien' : `${otherLinks} liens`} vers une ressource externe (feuille de style, icône…) retiré${otherLinks > 1 ? 's' : ''}.`);
  if (cssImports) changes.push(`${cssImports === 1 ? 'Feuille de style importée' : `${cssImports} feuilles de style importées`} depuis Internet retirée${cssImports > 1 ? 's' : ''}.`);
  if (renamedHtml + renamedJs)
    changes.push(
      `${renamedHtml + renamedJs} action${renamedHtml + renamedJs > 1 ? 's' : ''} de bouton ou de champ (onclick, onchange…) confiée${renamedHtml + renamedJs > 1 ? 's' : ''} à un relais sûr de la Forge, sans changer ce qu'elles font.`,
    );
  if (htmlSinks) {
    dependencies.add('dompurify');
    changes.push(
      `${htmlSinks} affichage${htmlSinks > 1 ? 's' : ''} de contenu (tableaux, listes, messages) désormais filtré${htmlSinks > 1 ? 's' : ''} par DOMPurify avant d'être inséré${htmlSinks > 1 ? 's' : ''} dans la page.`,
    );
  }

  const shim = [htmlSinks ? SHIM_HTML : '', events.size ? shimHandlers([...handlerFns].sort(), [...events].sort()) : ''].filter(Boolean).join('\n');
  if (shim) {
    const script = `\n<script>\n/* Ajouté par La Forge lors de l'import : relais des actions et insertion assainie du HTML. */${shim}\n</script>\n`;
    // Avant le premier script de la page : l'outil peut appeler le relais dès son ouverture.
    const at = firstScript ?? bodyEnd ?? html.length;
    edits.push({ start: at, end: at, text: script });
  }

  return { source: applyEdits(html, edits), dependencies: [...dependencies], changes, edits: edits.length };
}

/** Gestionnaires dans les chaînes de HTML, et insertions de HTML, dans un script. */
function fixScript(code: string, isModule: boolean, base: number, acceptHandlers: (text: string) => boolean): { edits: Edit[]; renamed: number; sinks: number } {
  let ast: any;
  try {
    ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType: isModule ? 'module' : 'script', allowHashBang: true });
  } catch {
    return { edits: [], renamed: 0, sinks: 0 };
  }
  const edits: Edit[] = [];
  let renamed = 0;
  let sinks = 0;
  const done = new Set<any>();

  /** Morceaux de texte d'une chaîne, d'un gabarit `…${x}…` ou d'une concaténation 'a' + x + 'b'. */
  const pieces = (n: any, out: { text: string; node?: any }[]) => {
    if (n.type === 'Literal' && typeof n.value === 'string') out.push({ text: n.value, node: n });
    else if (n.type === 'TemplateLiteral') {
      n.quasis.forEach((q: any, i: number) => {
        out.push({ text: q.value.cooked ?? q.value.raw, node: q });
        if (i < n.expressions.length) out.push({ text: '0' });
      });
    } else if (n.type === 'BinaryExpression' && n.operator === '+') {
      pieces(n.left, out);
      pieces(n.right, out);
    } else out.push({ text: '0' });
  };

  walkJs(ast, null, (n, parent) => {
    // Chaînes de HTML : on regarde l'expression entière (concaténation ou gabarit) une seule fois.
    const isString = (n.type === 'Literal' && typeof n.value === 'string') || n.type === 'TemplateLiteral' || (n.type === 'BinaryExpression' && n.operator === '+');
    const inside = parent && parent.type === 'BinaryExpression' && parent.operator === '+';
    if (isString && !inside && !done.has(n)) {
      const parts: { text: string; node?: any }[] = [];
      pieces(n, parts);
      const joined = parts.map((p) => p.text).join('');
      if (/</.test(joined) && /\son[a-z]{3,}\s*=/i.test(joined) && acceptHandlers(joined)) {
        for (const p of parts) {
          if (!p.node) continue;
          const raw = code.slice(p.node.start, p.node.end);
          const next = raw.replace(HANDLER_NAME, (_m, sp, ev, eq) => `${sp}data-forge-on${ev.toLowerCase()}${eq}`);
          if (next !== raw) {
            renamed += (raw.match(HANDLER_NAME) ?? []).length;
            edits.push({ start: base + p.node.start, end: base + p.node.end, text: next });
          }
        }
      }
      if (n.type === 'BinaryExpression') {
        // Les morceaux déjà traités ne sont pas revus individuellement.
        const mark = (x: any) => {
          done.add(x);
          if (x.type === 'BinaryExpression' && x.operator === '+') {
            mark(x.left);
            mark(x.right);
          }
        };
        mark(n);
      }
    }

    // el.innerHTML = … / += … / el.outerHTML = …
    if (n.type === 'AssignmentExpression' && (n.operator === '=' || n.operator === '+=') && n.left.type === 'MemberExpression' && !n.left.computed) {
      const prop = n.left.property.name;
      if (HTML_PROPS.has(prop) && !isSafeHtml(n.right) && !(prop === 'outerHTML' && n.operator === '+=')) {
        const target = code.slice(n.left.object.start, n.left.object.end);
        const mode = prop === 'outerHTML' ? `, 'replace'` : n.operator === '+=' ? `, 'append'` : '';
        edits.push({ start: base + n.start, end: base + n.right.start, text: `__forgeHtml(${target}, ` });
        edits.push({ start: base + n.right.end, end: base + n.end, text: `${mode})` });
        sinks++;
      }
    }
    // el.insertAdjacentHTML(position, …)
    if (
      n.type === 'CallExpression' &&
      n.callee.type === 'MemberExpression' &&
      !n.callee.computed &&
      n.callee.property.name === 'insertAdjacentHTML' &&
      n.arguments.length === 2 &&
      !isSafeHtml(n.arguments[1])
    ) {
      const target = code.slice(n.callee.object.start, n.callee.object.end);
      const position = code.slice(n.arguments[0].start, n.arguments[0].end);
      edits.push({ start: base + n.start, end: base + n.arguments[1].start, text: `__forgeHtml(${target}, ` });
      edits.push({ start: base + n.arguments[1].end, end: base + n.end, text: `, 'adjacent', ${position})` });
      sinks++;
    }
  });
  return { edits: dropNested(edits), renamed, sinks };
}

/**
 * Une modification ne doit jamais en chevaucher une autre. Les insertions de HTML imbriquées sont compatibles
 * (début et fin de l'appel, autour de la valeur) ; une chaîne renommée à l'intérieur d'un morceau déjà remplacé
 * (cible de l'insertion) est rare : on garde alors la première.
 */
function dropNested(edits: Edit[]): Edit[] {
  const sorted = [...edits].sort((a, b) => a.start - b.start || a.end - b.end);
  const out: Edit[] = [];
  for (const e of sorted) {
    const last = out[out.length - 1];
    if (last && e.start < last.end) continue;
    out.push(e);
  }
  return out;
}

function applyEdits(text: string, edits: Edit[]): string {
  const sorted = dropNested(edits).sort((a, b) => b.start - a.start || b.end - a.end);
  let out = text;
  for (const e of sorted) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return out;
}
