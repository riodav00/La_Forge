/**
 * Analyse statique d'un document HTML autonome (cœur des contrôles).
 * - HTML : parse5 (même algorithme de parsing qu'un navigateur)
 * - JavaScript : acorn (AST ESTree), analyse de chaque script inline
 * - CSS : css-tree (feuilles <style> et attributs style)
 * Les bibliothèques embarquées par la plateforme (script[data-forge-dep]) ne sont pas analysées ici :
 * elles sont vérifiées par empreinte (checks/dependencies.ts). Idem pour le SDK des capacités (script[data-forge-sdk],
 * checks/capabilities.ts), dont les usages par le code de l'outil (forge.files…) sont relevés ici.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import * as acorn from 'acorn';
import * as csstree from 'css-tree';
import { parse as parseHtml } from 'parse5';
import { compilePattern, type ResolvedRule, type RuleSet } from '../core/policy.ts';
import { extractCapabilities } from '../core/capabilities.ts';
import type { CheckResult, Finding } from './types.ts';

export interface DepScript {
  attr: string;
  declaredSha?: string;
  content: string;
  line?: number;
}

/** Usage de l'objet `forge` (SDK des capacités) par le code de l'outil. */
export interface ForgeUse {
  /** call : appel direct forge.x(...) ; indirect : référence sans appel (copie, alias, accès calculé, affectation). */
  kind: 'call' | 'indirect';
  /** Chemin appelé (ex. forge.files, forge.settings.get) ou description de l'usage indirect. */
  path: string;
  /** Premier argument : texte littéral, null s'il est calculé, undefined s'il est absent. */
  slot?: string | null;
  line?: string;
}

export interface HtmlFacts {
  elements: { tag: string; attrs: Record<string, string> }[];
  depScripts: DepScript[];
  /** SDK des capacités embarqué par la plateforme (contenu, pour vérification d'empreinte). */
  sdkScripts: DepScript[];
  /** Surveillance des erreurs insérée par la plateforme (vérifiée par empreinte). */
  watchScripts: DepScript[];
  forgeUses: ForgeUse[];
  /** Chemins de membres référencés (ex. XLSX.writeFile, window.__forge). */
  memberPaths: Set<string>;
  /** Chemins affectés (ex. window.__forge). */
  assignedPaths: Set<string>;
  identifiers: Set<string>;
  /** Document sans le contenu des bibliothèques embarquées (code produit par le LLM). */
  ownText: string;
  ownScripts: string[];
  jsBytes: number;
}

/** Remplacement proposé pour chaque fenêtre du navigateur (règle js.dialogs). */
const DIALOG_MESSAGES: Record<string, string> = {
  alert: `alert() : remplacer par forge.notify('…') (messages déclarés : "dialogs": true) ou par un message dans la page`,
  confirm: `confirm() : remplacer par await forge.confirm('…') (messages déclarés : "dialogs": true)`,
  prompt: 'prompt() interdit : demander la valeur dans un champ de la page',
  print: `Impression non déclarée : ajouter "print": true aux capacités du manifeste`,
};

/** Message relevé pour une impression non déclarée : l'import déclare alors l'impression d'office. */
export const PRINT_UNDECLARED = DIALOG_MESSAGES.print;

const WINDOW_LIKE = new Set(['window', 'self', 'globalThis', 'top', 'parent', 'frames']);
const JS_TYPES = new Set(['', 'text/javascript', 'application/javascript', 'module', 'text/ecmascript', 'application/ecmascript']);
const DATA_TYPES = new Set(['application/json', 'application/ld+json', 'text/plain', 'text/template', 'text/x-template']);
const STATIC_PREFIXES = ['js.', 'html.', 'css.', 'data.'];
const EXTERNAL_URL = /^\s*(?:(?:https?|ftp|wss?|file):)?\/\/[^/\s]/i;

class Collector {
  readonly findings = new Map<string, Finding[]>();
  /** L'outil déclare l'impression ("print": true) : window.print() est alors permis. */
  printDeclared = false;
  constructor(readonly rules: RuleSet) {}
  enabled(id: string): ResolvedRule | undefined {
    const r = this.rules.get(id);
    return r?.enabled ? r : undefined;
  }
  add(id: string, message: string, location?: string, snippet?: string) {
    if (!this.enabled(id)) return;
    const list = this.findings.get(id) ?? [];
    if (list.length < 25) list.push({ message, location, snippet: snippet?.slice(0, 160) });
    this.findings.set(id, list);
  }
  list(id: string, key: string): string[] {
    const v = this.rules.get(id)?.[key];
    return Array.isArray(v) ? v.map(String) : [];
  }
}

export function staticAnalysis(html: string, rules: RuleSet): { results: CheckResult[]; facts: HtmlFacts } {
  const c = new Collector(rules);
  c.printDeclared = Boolean(extractCapabilities(html).capabilities.print);
  const facts: HtmlFacts = {
    elements: [],
    depScripts: [],
    sdkScripts: [],
    watchScripts: [],
    forgeUses: [],
    memberPaths: new Set(),
    assignedPaths: new Set(),
    identifiers: new Set(),
    ownText: html,
    ownScripts: [],
    jsBytes: 0,
  };
  const doc = parseHtml(html, { sourceCodeLocationInfo: true }) as any;
  const cuts: [number, number][] = [];

  const visit = (node: any) => {
    if (node.tagName) visitElement(node, c, facts, cuts);
    for (const child of node.childNodes ?? []) visit(child);
    if (node.content) visit(node.content); // <template>
  };
  visit(doc);

  // Texte "propre" = document moins le contenu des bibliothèques embarquées.
  let own = html;
  for (const [s, e] of cuts.sort((a, b) => b[0] - a[0])) own = own.slice(0, s) + own.slice(e);
  facts.ownText = own;

  scanData(own, c);
  const maxKb = Number(rules.get('js.size')?.maxKb ?? 300);
  if (facts.jsBytes > maxKb * 1024) c.add('js.size', `Code de ${Math.round(facts.jsBytes / 1024)} Ko (limite ${maxKb} Ko)`);

  const results: CheckResult[] = [];
  for (const [id, rule] of rules) {
    if (!STATIC_PREFIXES.some((p) => id.startsWith(p)) || !rule.enabled) continue;
    const findings = c.findings.get(id) ?? [];
    results.push({
      ruleId: id,
      title: rule.title,
      category: 'static',
      severity: rule.severity,
      verdict: findings.length ? 'fail' : 'pass',
      findings,
      userMessage: findings.length ? rule.userMessage : undefined,
    });
  }
  return { results, facts };
}

function loc(node: any): string | undefined {
  const l = node?.sourceCodeLocation;
  return l ? `ligne ${l.startLine}` : undefined;
}

function attrName(a: { name: string; prefix?: string }): string {
  return (a.prefix ? `${a.prefix}:${a.name}` : a.name).toLowerCase();
}

function visitElement(node: any, c: Collector, facts: HtmlFacts, cuts: [number, number][]) {
  const tag = String(node.tagName).toLowerCase();
  const attrs: Record<string, string> = {};
  for (const a of node.attrs ?? []) attrs[attrName(a)] = a.value;
  facts.elements.push({ tag, attrs });
  const where = loc(node);

  if (c.list('html.forbidden-elements', 'elements').includes(tag)) c.add('html.forbidden-elements', `Élément <${tag}> interdit`, where);
  if (tag === 'meta') {
    const eq = (attrs['http-equiv'] ?? '').toLowerCase();
    if (eq === 'refresh' || eq === 'set-cookie') c.add('html.forbidden-elements', `<meta http-equiv="${eq}"> interdit`, where);
  }

  const urlAttrs = c.list('html.external-url', 'attributes');
  for (const [name, value] of Object.entries(attrs)) {
    if (name.startsWith('on')) c.add('html.inline-handlers', `Attribut ${name} (utiliser addEventListener)`, where, value);
    if (urlAttrs.includes(name) || name === 'href' || name === 'src') {
      const values = name === 'srcset' || name === 'imagesrcset' ? value.split(',').map((v) => v.trim().split(/\s+/)[0]) : [value];
      for (const v of values) checkUrlValue(v, c, `attribut ${name} de <${tag}>`, where);
    }
    if (name === 'style') analyzeCss(value, 'declarationList', c, where);
  }

  if (tag === 'script') {
    const text: string = node.childNodes?.[0]?.value ?? '';
    if (attrs.src !== undefined) c.add('html.external-script', `Script chargé depuis « ${attrs.src} »`, where);
    if (attrs['data-forge-dep'] !== undefined) {
      facts.depScripts.push({ attr: attrs['data-forge-dep'], declaredSha: attrs['data-forge-sha256'], content: text, line: node.sourceCodeLocation?.startLine });
      const tl = node.childNodes?.[0]?.sourceCodeLocation;
      if (tl) cuts.push([tl.startOffset, tl.endOffset]);
      return;
    }
    if (attrs['data-forge-watch'] !== undefined) {
      facts.watchScripts.push({ attr: attrs['data-forge-watch'], declaredSha: attrs['data-forge-sha256'], content: text, line: node.sourceCodeLocation?.startLine });
      const tl = node.childNodes?.[0]?.sourceCodeLocation;
      if (tl) cuts.push([tl.startOffset, tl.endOffset]);
      return;
    }
    if (attrs['data-forge-sdk'] !== undefined) {
      facts.sdkScripts.push({ attr: attrs['data-forge-sdk'], declaredSha: attrs['data-forge-sha256'], content: text, line: node.sourceCodeLocation?.startLine });
      const tl = node.childNodes?.[0]?.sourceCodeLocation;
      if (tl) cuts.push([tl.startOffset, tl.endOffset]);
      return;
    }
    const type = (attrs.type ?? '').trim().toLowerCase();
    if (type === 'importmap' || type === 'speculationrules') {
      c.add('html.forbidden-elements', `<script type="${type}"> interdit`, where);
      return;
    }
    if (!JS_TYPES.has(type)) {
      if (!DATA_TYPES.has(type)) c.add('html.forbidden-elements', `Type de script non autorisé : ${type}`, where);
      scanStringValue(text, c, where);
      return;
    }
    const baseLine = node.childNodes?.[0]?.sourceCodeLocation?.startLine ?? 1;
    facts.ownScripts.push(text);
    facts.jsBytes += text.length;
    analyzeJs(text, type === 'module', baseLine, c, facts);
  }
  if (tag === 'style') {
    const text: string = node.childNodes?.[0]?.value ?? '';
    analyzeCss(text, 'stylesheet', c, where);
  }
}

/** URL dans un attribut HTML : externe ou schéma exécutable. */
function checkUrlValue(value: string, c: Collector, what: string, where?: string) {
  const v = value.replace(/[\u0000- ]/g, '').toLowerCase();
  if (EXTERNAL_URL.test(value)) c.add('html.external-url', `Adresse externe dans ${what} : ${value}`, where);
  for (const s of c.list('html.dangerous-url', 'schemes')) if (v.startsWith(s)) c.add('html.dangerous-url', `Adresse « ${s} » dans ${what}`, where);
}

/** Chaîne littérale (JS ou données) : URL externe, schéma dangereux, HTML actif. */
function scanStringValue(value: string, c: Collector, where?: string) {
  if (!value) return;
  const allow = c.list('js.external-url', 'allow').map((p) => compilePattern(p));
  const urls = [...value.matchAll(/\b(?:https?|ftp|wss?):\/\/[^\s'"`<>)]+/gi)].map((m) => m[0]);
  // URL relative au protocole ("//cdn.exemple.com/x.js") : seulement si la chaîne entière en est une
  if (/^\s*\/\/[\w-]+(?:\.[\w-]+)+/.test(value)) urls.push(value.trim());
  for (const u of urls) {
    if (allow.some((r) => r.test(u))) continue;
    c.add('js.external-url', `Adresse externe : ${u}`, where);
  }
  const v = value.replace(/[\u0000- ]/g, '').toLowerCase();
  for (const s of c.list('html.dangerous-url', 'schemes')) if (v.startsWith(s)) c.add('html.dangerous-url', `Chaîne commençant par « ${s} »`, where);
  if (/<\s*(script|iframe|object|embed|frame|base|link|meta)\b/i.test(value) || /<[^>]+\son[a-z]+\s*=/i.test(value))
    c.add('js.unsafe-html', 'Fragment HTML actif (script, iframe, gestionnaire on…) dans une chaîne', where, value);
}

// ------------------------------------------------------------------ JavaScript

function propName(m: any): string | null {
  if (!m.computed) return m.property.type === 'Identifier' ? m.property.name : null;
  const p = m.property;
  if (p.type === 'Literal' && (typeof p.value === 'string' || typeof p.value === 'number')) return String(p.value);
  if (p.type === 'TemplateLiteral' && p.expressions.length === 0) return p.quasis[0].value.cooked;
  return null;
}

function memberPath(n: any): string | null {
  if (n.type === 'Identifier') return n.name;
  if (n.type === 'ThisExpression') return 'this';
  if (n.type === 'MemberExpression') {
    const name = propName(n);
    const obj = memberPath(n.object);
    return name !== null && obj !== null ? `${obj}.${name}` : null;
  }
  if (n.type === 'ChainExpression') return memberPath(n.expression);
  return null;
}

function isReference(node: any, parent: any, key: string): boolean {
  if (!parent) return true;
  if (parent.type === 'MemberExpression' && key === 'property' && !parent.computed) return false;
  if ((parent.type === 'Property' || parent.type === 'PropertyDefinition' || parent.type === 'MethodDefinition') && key === 'key' && !parent.computed)
    return parent.type === 'Property' && parent.shorthand && parent.value === node;
  if (['LabeledStatement', 'BreakStatement', 'ContinueStatement'].includes(parent.type)) return false;
  if (parent.type === 'MetaProperty') return false;
  return true;
}

function isLocationLike(n: any): boolean {
  if (n.type === 'Identifier') return n.name === 'location';
  if (n.type === 'MemberExpression') return propName(n) === 'location';
  return false;
}

function isFunctionLike(n: any): boolean {
  return ['FunctionExpression', 'ArrowFunctionExpression', 'Identifier', 'MemberExpression'].includes(n?.type);
}

/** Valeur insérée comme HTML considérée sûre : littéral statique ou appel à un assainisseur autorisé. */
function isSafeHtmlValue(n: any, sanitizers: string[]): boolean {
  if (!n) return true;
  if (n.type === 'Literal') return typeof n.value === 'string' || typeof n.value === 'number';
  if (n.type === 'TemplateLiteral') return n.expressions.length === 0;
  if (n.type === 'CallExpression') {
    const p = memberPath(n.callee);
    return p !== null && sanitizers.includes(p);
  }
  if (n.type === 'ConditionalExpression') return isSafeHtmlValue(n.consequent, sanitizers) && isSafeHtmlValue(n.alternate, sanitizers);
  return false;
}

function walk(node: any, parent: any, key: string, fn: (n: any, p: any, k: string) => void) {
  fn(node, parent, key);
  for (const k of Object.keys(node)) {
    if (k === 'loc' || k === 'start' || k === 'end' || k === 'range') continue;
    const v = node[k];
    if (Array.isArray(v)) {
      for (const child of v) if (child && typeof child.type === 'string') walk(child, node, k, fn);
    } else if (v && typeof v === 'object' && typeof v.type === 'string') walk(v, node, k, fn);
  }
}

function analyzeJs(code: string, isModule: boolean, baseLine: number, c: Collector, facts: HtmlFacts) {
  let ast: any;
  try {
    ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType: isModule ? 'module' : 'script', locations: true });
  } catch (e) {
    const err = e as Error & { loc?: { line: number } };
    c.add('js.parse', `Code non analysable : ${err.message}`, err.loc ? `ligne ${baseLine + err.loc.line - 1}` : undefined);
    return;
  }
  const at = (n: any) => (n.loc ? `ligne ${baseLine + n.loc.start.line - 1}` : undefined);
  const snip = (n: any) => code.slice(n.start, Math.min(n.end, n.start + 120));

  const idRules = ['js.eval', 'js.network', 'js.workers', 'js.cookies', 'js.storage', 'js.postmessage'];
  const ruleIds = new Map(idRules.map((r) => [r, new Set(c.list(r, 'identifiers'))]));
  const ruleMembers = new Map(idRules.map((r) => [r, new Set(c.list(r, 'members'))]));
  const globals = new Set(c.list('js.dynamic-access', 'globals'));
  const timers = new Set(c.list('js.eval', 'stringTimers'));
  const htmlProps = new Set(c.list('js.unsafe-html', 'properties'));
  const htmlMethods = new Set(c.list('js.unsafe-html', 'methods'));
  const sanitizers = c.list('js.unsafe-html', 'sanitizers');
  const openGlobals = new Set(c.list('js.window-open', 'globalMembers'));
  const openIds = new Set(c.list('js.window-open', 'identifiers'));
  const maxArray = Number(c.rules.get('data.large-literal')?.maxArrayElements ?? 200);
  // Fenêtres du navigateur : une fonction, une variable ou un paramètre de l'outil portant le même nom n'est pas relevé.
  const dialogIds = new Set(c.list('js.dialogs', 'identifiers'));
  const ownNames = new Set<string>();
  if (dialogIds.size)
    walk(ast, null, '', (n) => {
      if ((n.type === 'FunctionDeclaration' || n.type === 'ClassDeclaration') && n.id) ownNames.add(n.id.name);
      if (n.type === 'VariableDeclarator' && n.id?.type === 'Identifier') ownNames.add(n.id.name);
      if (/Function/.test(n.type)) for (const p of n.params ?? []) if (p.type === 'Identifier') ownNames.add(p.name);
    });
  const dialog = (name: string, n: any) => {
    if (name === 'print' && c.printDeclared) return;
    c.add('js.dialogs', DIALOG_MESSAGES[name] ?? `${name}()`, at(n), snip(n));
  };
  const net = c.rules.get('js.network');

  const flagName = (name: string, n: any, how: string) => {
    for (const [rule, set] of ruleIds) if (set.has(name)) c.add(rule, `${how} « ${name} »`, at(n), snip(n));
  };

  walk(ast, null, '', (n, parent, key) => {
    switch (n.type) {
      case 'Identifier': {
        if (!isReference(n, parent, key)) break;
        facts.identifiers.add(n.name);
        // « typeof forge » sert à détecter la présence du SDK : seul usage du nom hors appel direct qui reste permis.
        if (n.name === 'forge' && !(parent?.type === 'MemberExpression' && key === 'object' && !parent.computed) && !(parent?.type === 'UnaryExpression' && parent.operator === 'typeof'))
          facts.forgeUses.push({ kind: 'indirect', path: parent?.type === 'MemberExpression' && key === 'object' ? 'forge[...]' : 'forge', line: at(n) });
        flagName(n.name, n, 'Utilisation de');
        if (openIds.has(n.name) && parent?.type === 'CallExpression' && parent.callee === n) c.add('js.window-open', `Appel à ${n.name}()`, at(n), snip(parent));
        if (dialogIds.has(n.name) && !ownNames.has(n.name)) dialog(n.name, parent?.type === 'CallExpression' && parent.callee === n ? parent : n);
        if (globals.has(n.name)) {
          const aliasing =
            (parent?.type === 'VariableDeclarator' && key === 'init') ||
            (parent?.type === 'AssignmentExpression' && key === 'right') ||
            ((parent?.type === 'CallExpression' || parent?.type === 'NewExpression') && key === 'arguments') ||
            (parent?.type === 'Property' && key === 'value') ||
            parent?.type === 'ArrayExpression' ||
            parent?.type === 'SequenceExpression' ||
            parent?.type === 'ReturnStatement' ||
            parent?.type === 'ConditionalExpression' ||
            parent?.type === 'LogicalExpression' ||
            parent?.type === 'SpreadElement';
          if (aliasing) c.add('js.dynamic-access', `Copie ou transmission de l'objet global « ${n.name} »`, at(n), snip(parent));
        }
        break;
      }
      case 'MemberExpression': {
        const name = propName(n);
        const path = memberPath(n);
        if (path) facts.memberPaths.add(path);
        if (path && /^(?:(?:window|self|globalThis|top|parent|frames)\.)forge(?:\.|$)/.test(path))
          facts.forgeUses.push({ kind: 'indirect', path, line: at(n) });
        else if (path?.startsWith('forge.')) {
          const called = parent?.type === 'CallExpression' && key === 'callee';
          const intermediate = parent?.type === 'MemberExpression' && key === 'object';
          const written = (parent?.type === 'AssignmentExpression' && key === 'left') || parent?.type === 'UpdateExpression' || (parent?.type === 'UnaryExpression' && parent.operator === 'delete');
          if (written || (!called && !intermediate)) facts.forgeUses.push({ kind: 'indirect', path, line: at(n) });
        }
        const obj = n.object;
        const onGlobal = (obj.type === 'Identifier' && WINDOW_LIKE.has(obj.name)) || obj.type === 'ThisExpression';
        if (name !== null) {
          for (const [rule, set] of ruleMembers) if (set.has(name)) c.add(rule, `Accès à « .${name} »`, at(n), snip(n));
          if (onGlobal) flagName(name, n, 'Accès à');
          if (dialogIds.has(name) && obj.type === 'Identifier' && WINDOW_LIKE.has(obj.name)) dialog(name, n);
          if (openGlobals.has(name) && obj.type === 'Identifier' && (WINDOW_LIKE.has(obj.name) || obj.name === 'document'))
            c.add('js.window-open', `Appel à ${obj.name}.${name}`, at(n), snip(n));
          // write / writeln : seulement sur document (XLSX.write est légitime)
        } else if (obj.type === 'Identifier' && globals.has(obj.name)) {
          c.add('js.dynamic-access', `Accès calculé ${obj.name}[...]`, at(n), snip(n));
        }
        break;
      }
      case 'CallExpression': {
        const callee = n.callee.type === 'ChainExpression' ? n.callee.expression : n.callee;
        const path = memberPath(callee);
        if (path) facts.memberPaths.add(path);
        if (path?.startsWith('forge.')) {
          const a0 = n.arguments[0];
          const slot = a0 === undefined ? undefined : a0.type === 'Literal' && typeof a0.value === 'string' ? a0.value : a0.type === 'TemplateLiteral' && a0.expressions.length === 0 ? a0.quasis[0].value.cooked : null;
          facts.forgeUses.push({ kind: 'call', path, slot, line: at(n) });
        }
        const fname = callee.type === 'Identifier' ? callee.name : callee.type === 'MemberExpression' ? propName(callee) : null;
        const calleeOnGlobal =
          callee.type === 'Identifier' || (callee.type === 'MemberExpression' && callee.object.type === 'Identifier' && WINDOW_LIKE.has(callee.object.name));
        if (fname && timers.has(fname) && calleeOnGlobal && n.arguments.length && !isFunctionLike(n.arguments[0]))
          c.add('js.eval', `${fname} appelé avec du code sous forme de texte`, at(n), snip(n));
        if (callee.type === 'MemberExpression' && fname) {
          const objPath = memberPath(callee.object) ?? '';
          const isDocument = objPath === 'document' || objPath.endsWith('.document');
          if (htmlMethods.has(fname) && (fname !== 'write' && fname !== 'writeln' ? true : isDocument)) {
            const args = fname === 'insertAdjacentHTML' ? [n.arguments[1]] : n.arguments;
            if (!args.every((a: any) => isSafeHtmlValue(a, sanitizers)))
              c.add('js.unsafe-html', `${fname}() avec un contenu non assaini (utiliser textContent ou DOMPurify.sanitize)`, at(n), snip(n));
          }
          if (fname === 'setAttribute' || fname === 'setAttributeNS') {
            const nameArg = n.arguments[fname === 'setAttribute' ? 0 : 1];
            const attr = nameArg?.type === 'Literal' && typeof nameArg.value === 'string' ? nameArg.value.toLowerCase() : null;
            if (attr === null) c.add('js.unsafe-html', 'setAttribute avec un nom d\'attribut calculé', at(n), snip(n));
            else if (attr.startsWith('on')) c.add('html.inline-handlers', `setAttribute("${attr}") : utiliser addEventListener`, at(n), snip(n));
            else if (attr === 'srcdoc') c.add('js.unsafe-html', 'setAttribute("srcdoc")', at(n), snip(n));
          }
          if ((fname === 'assign' || fname === 'replace') && isLocationLike(callee.object))
            c.add('js.navigation', `location.${fname}()`, at(n), snip(n));
          if (fname === 'createElement' || fname === 'createElementNS') {
            const arg = n.arguments[fname === 'createElement' ? 0 : 1];
            const el = arg?.type === 'Literal' && typeof arg.value === 'string' ? arg.value.toLowerCase() : null;
            const forbidden = c.list('html.forbidden-elements', 'elements');
            if (el === null) c.add('html.forbidden-elements', 'Création d\'un élément dont le nom est calculé', at(n), snip(n));
            else if (el === 'script') c.add('js.eval', 'Création dynamique d\'un élément <script>', at(n), snip(n));
            else if (forbidden.includes(el)) c.add('html.forbidden-elements', `Création d'un élément <${el}>`, at(n), snip(n));
          }
        }
        break;
      }
      case 'AssignmentExpression': {
        const left = n.left;
        const lpath = memberPath(left);
        if (lpath) facts.assignedPaths.add(lpath);
        if (left.type === 'MemberExpression') {
          const name = propName(left);
          if (name && htmlProps.has(name) && !isSafeHtmlValue(n.right, sanitizers))
            c.add('js.unsafe-html', `Affectation de .${name} avec un contenu non assaini (utiliser textContent ou DOMPurify.sanitize)`, at(n), snip(n));
          if (name === 'location' || isLocationLike(left.object)) c.add('js.navigation', 'Modification de location', at(n), snip(n));
        } else if (left.type === 'Identifier' && left.name === 'location') {
          c.add('js.navigation', 'Modification de location', at(n), snip(n));
        }
        break;
      }
      case 'Property': {
        const k = !n.computed && n.key.type === 'Identifier' ? n.key.name : n.key.type === 'Literal' ? String(n.key.value) : null;
        if (k && htmlProps.has(k) && parent?.type === 'ObjectExpression' && !isSafeHtmlValue(n.value, sanitizers))
          c.add('js.unsafe-html', `Propriété ${k} avec un contenu non assaini`, at(n), snip(n));
        break;
      }
      case 'ImportExpression':
        if (net?.dynamicImport !== false) c.add('js.network', 'Import dynamique import()', at(n), snip(n));
        break;
      case 'ImportDeclaration':
      case 'ExportAllDeclaration':
        if (net?.staticImport !== false) c.add('js.network', 'Import de module', at(n), snip(n));
        break;
      case 'ExportNamedDeclaration':
        if (n.source && net?.staticImport !== false) c.add('js.network', 'Import de module', at(n), snip(n));
        break;
      case 'WithStatement':
        c.add('js.dynamic-access', 'Instruction with', at(n), snip(n));
        break;
      case 'Literal':
        if (typeof n.value === 'string') scanStringValue(n.value, c, at(n));
        break;
      case 'TemplateElement':
        scanStringValue(n.value.cooked ?? n.value.raw, c, at(n));
        break;
      case 'ArrayExpression':
        if (n.elements.length > maxArray) c.add('data.large-literal', `Tableau de ${n.elements.length} éléments en dur`, at(n));
        break;
    }
  });
}

// ------------------------------------------------------------------ CSS

function analyzeCss(text: string, context: 'stylesheet' | 'declarationList', c: Collector, where?: string) {
  let ast: csstree.CssNode;
  try {
    ast = csstree.parse(text, { context, positions: false, onParseError: () => {} });
  } catch {
    c.add('css.external', 'Feuille de style non analysable', where);
    return;
  }
  csstree.walk(ast, (node) => {
    if (node.type === 'Atrule' && node.name.toLowerCase() === 'import') c.add('css.external', 'Règle @import', where);
    if (node.type === 'Url') {
      const v = node.value;
      if (EXTERNAL_URL.test(v)) c.add('css.external', `url() externe : ${v}`, where);
      if (/^\s*javascript:/i.test(v)) c.add('html.dangerous-url', `url(javascript:...)`, where);
    }
    if (node.type === 'String' && EXTERNAL_URL.test(node.value)) c.add('css.external', `Adresse externe dans le CSS : ${node.value}`, where);
  });
}

// ------------------------------------------------------------------ Données en dur

function scanData(text: string, c: Collector) {
  for (const id of ['data.secrets', 'data.personal']) {
    if (!c.enabled(id)) continue;
    for (const p of c.list(id, 'patterns')) {
      const re = compilePattern(p, 'g');
      for (const m of text.matchAll(re)) {
        const line = text.slice(0, m.index).split('\n').length;
        const masked = m[0].length > 8 ? `${m[0].slice(0, 4)}…${m[0].slice(-2)}` : '…';
        c.add(id, `Valeur suspecte détectée (${masked})`, `ligne ${line}`);
      }
    }
  }
}
