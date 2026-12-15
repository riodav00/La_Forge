/**
 * Correction CIBLÉE d'un outil importé par l'IA : après la correction mécanique (importFix.ts), seuls les morceaux de
 * code encore en cause (la fonction ou l'instruction qui contient chaque problème) sont envoyés au modèle, avec le
 * problème à lever. Le modèle renvoie chaque morceau corrigé ; la Forge le remet à sa place, vérifie qu'il est du code
 * valide, et laisse tout le reste du fichier intact. Jamais de réécriture complète : c'est elle qui tronquait ou
 * abîmait les gros outils.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import * as acorn from 'acorn';
import { parse } from 'parse5';
import { capabilitiesDoc } from '../../../modules/web-app/prompt.ts';
import { staticAnalysis } from '../checks/static.ts';
import type { CheckResult, Finding } from '../checks/types.ts';
import type { RuleSet } from '../core/policy.ts';
import type { LlmRequest } from '../llm/types.ts';
import type { GenerationContext } from '../modules/types.ts';

/** Taille maximale d'un morceau envoyé : au-delà, on descend vers la fonction ou l'instruction plus petite. */
const MAX_FRAGMENT = 6000;
/** Taille maximale de l'ensemble des morceaux d'une demande. */
const MAX_TOTAL = 60_000;

export interface Fragment {
  id: string;
  start: number;
  end: number;
  code: string;
  /** Script de type module (pour vérifier le morceau corrigé). */
  module: boolean;
  /** Morceau de HTML (un élément de la page) plutôt que de JavaScript. */
  html?: boolean;
  /** Problèmes relevés dans ce morceau, en clair. */
  problems: string[];
}

export interface Located {
  fragments: Fragment[];
  /** Problèmes qu'aucun morceau ne permet de cibler (pas d'extrait de code ou extrait introuvable). */
  unlocated: string[];
}

interface Script {
  start: number;
  end: number;
  module: boolean;
  ast: any;
}

interface Element {
  start: number;
  end: number;
}

/** Scripts écrits dans la page (analysés) et éléments HTML situés, hors html/head/body. */
function scan(source: string): { scripts: Script[]; elements: Element[] } {
  const doc = parse(source, { sourceCodeLocationInfo: true }) as any;
  const out: Script[] = [];
  const elements: Element[] = [];
  const visit = (n: any) => {
    const loc = n.sourceCodeLocation;
    if (n.tagName && loc && !['html', 'head', 'body'].includes(n.tagName)) elements.push({ start: loc.startOffset, end: loc.endOffset });
    if (n.tagName === 'script' && !n.attrs.some((a: any) => a.name === 'src')) {
      const type = (n.attrs.find((a: any) => a.name === 'type')?.value ?? '').trim().toLowerCase();
      const t = n.childNodes?.[0];
      if (t?.sourceCodeLocation && (!type || ['text/javascript', 'application/javascript', 'module'].includes(type))) {
        const code = String(t.value);
        try {
          const ast = acorn.parse(code, { ecmaVersion: 'latest', sourceType: type === 'module' ? 'module' : 'script' });
          out.push({ start: t.sourceCodeLocation.startOffset, end: t.sourceCodeLocation.endOffset, module: type === 'module', ast });
        } catch {
          // Script non analysable : signalé par les contrôles, il ne peut pas être ciblé.
        }
      }
    }
    for (const ch of n.childNodes ?? []) visit(ch);
    if (n.content) visit(n.content);
  };
  visit(doc);
  return { scripts: out, elements };
}

const isFunction = (n: any) => ['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression'].includes(n.type);
const isUnit = (n: any) => isFunction(n) || /(Statement|Declaration)$/.test(n.type);

/** Nœud à envoyer pour une position du script : l'unité la plus large possible sous la taille maximale. */
function unitAt(ast: any, pos: number): any | null {
  const chain: any[] = [];
  let node = ast;
  for (;;) {
    let next: any = null;
    for (const k of Object.keys(node)) {
      if (k === 'loc' || k === 'start' || k === 'end') continue;
      const v = node[k];
      const kids = Array.isArray(v) ? v : v && typeof v === 'object' && typeof v.type === 'string' ? [v] : [];
      for (const ch of kids) if (ch && typeof ch.type === 'string' && ch.start <= pos && pos < ch.end) next = ch;
    }
    if (!next) break;
    chain.push(next);
    node = next;
  }
  for (const n of chain) if (isUnit(n) && n.end - n.start <= MAX_FRAGMENT) return n;
  return [...chain].reverse().find(isUnit) ?? null;
}

/** Début de chaque ligne du texte. */
function lineStarts(text: string): number[] {
  const out = [0];
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) out.push(i + 1);
  return out;
}

/**
 * Position d'un problème dans le texte : la ligne indiquée par le contrôle (analyse refaite sur ce texte même),
 * affinée par l'extrait de code quand il figure sur cette ligne ; à défaut, l'extrait seul s'il est assez précis.
 */
function positionsOf(text: string, starts: number[], finding: Finding): number[] {
  const line = Number(/ligne (\d+)/.exec(finding.location ?? '')?.[1]);
  const snippet = finding.snippet ?? '';
  if (line >= 1 && line <= starts.length) {
    const from = starts[line - 1];
    const to = line < starts.length ? starts[line] : text.length;
    const lineText = text.slice(from, to);
    // Repères sur la ligne : l'extrait de code, sinon une adresse ou un texte cité dans le message (« … »).
    const marks = [
      snippet.split('\n')[0].slice(0, 60),
      ...(finding.message.match(/https?:\/\/[^\s«»"'<>]+/g) ?? []),
      ...[...finding.message.matchAll(/« ([^»]{3,}) »/g)].map((m) => m[1]),
    ].filter((m) => m.trim().length >= 3);
    for (const m of marks) {
      const at = lineText.indexOf(m);
      if (at >= 0) return [from + at];
    }
    return [from + Math.max(0, lineText.search(/\S/))];
  }
  for (const s of [snippet, snippet.slice(0, 60)]) {
    if (s.trim().length < 12) continue;
    const out: number[] = [];
    for (let i = text.indexOf(s); i >= 0 && out.length < 20; i = text.indexOf(s, i + 1)) out.push(i);
    if (out.length) return out;
  }
  return [];
}

/**
 * Morceaux de code à corriger pour les règles encore en échec. L'analyse du code est refaite sur le texte à corriger
 * (et non sur l'outil assemblé, dont les lignes diffèrent) pour situer chaque problème exactement. Les échecs qui ne
 * viennent pas de cette analyse (test dans le navigateur, bibliothèques…) ne peuvent pas être situés.
 */
export function locateFragments(source: string, failures: CheckResult[], rules: RuleSet): Located {
  const { scripts: list, elements } = scan(source);
  const starts = lineStarts(source);
  const failing = new Set(failures.map((f) => f.ruleId));
  const fresh = staticAnalysis(source, rules).results.filter((r) => r.verdict === 'fail' && r.severity === 'blocking' && failing.has(r.ruleId));
  const freshIds = new Set(fresh.map((r) => r.ruleId));
  const found = new Map<string, Fragment>();
  const unlocated: string[] = failures
    .filter((f) => !freshIds.has(f.ruleId))
    .flatMap((f) => (f.findings.length ? f.findings : [{ message: f.title }]).map((x) => `${f.title} : ${x.message}`));
  for (const f of fresh) {
    for (const x of f.findings.length ? f.findings : [{ message: f.title }]) {
      const problem = `${f.title} : ${x.message}${x.snippet && x.snippet.length <= 120 ? ` (${x.snippet})` : ''}`;
      let placed = false;
      for (const pos of positionsOf(source, starts, x)) {
        const sc = list.find((s) => s.start <= pos && pos < s.end);
        let range: { start: number; end: number; module: boolean; html?: boolean } | null = null;
        if (sc) {
          const unit = unitAt(sc.ast, pos - sc.start);
          if (unit) range = { start: sc.start + unit.start, end: sc.start + unit.end, module: sc.module };
        } else {
          // Problème dans le HTML lui-même : l'élément le plus petit qui le contient (balise <script src>, lien…).
          const el = elements.filter((e) => e.start <= pos && pos < e.end).sort((a, b) => a.end - a.start - (b.end - b.start))[0];
          if (el && el.end - el.start <= MAX_FRAGMENT) range = { start: el.start, end: el.end, module: false, html: true };
        }
        if (!range) continue;
        const { start, end } = range;
        const key = `${start}:${end}`;
        const fr: Fragment = found.get(key) ?? { id: '', start, end, code: source.slice(start, end), module: range.module, ...(range.html ? { html: true } : {}), problems: [] };
        if (!fr.problems.includes(problem)) fr.problems.push(problem);
        found.set(key, fr);
        placed = true;
      }
      if (!placed) unlocated.push(problem);
    }
  }
  // Morceaux imbriqués : on garde le plus large, qui contient l'autre.
  const sorted = [...found.values()].sort((a, b) => a.start - b.start || b.end - a.end);
  const fragments: Fragment[] = [];
  for (const fr of sorted) {
    const outer = fragments.find((o) => o.start <= fr.start && fr.end <= o.end);
    if (outer) outer.problems.push(...fr.problems.filter((p) => !outer.problems.includes(p)));
    else fragments.push(fr);
  }
  let total = 0;
  const kept = fragments.filter((fr) => (total += fr.code.length) <= MAX_TOTAL);
  for (const fr of fragments.slice(kept.length)) unlocated.push(...fr.problems);
  kept.forEach((fr, i) => (fr.id = `M${i + 1}`));
  return { fragments: kept, unlocated: [...new Set(unlocated)] };
}

// ------------------------------------------------------------------ Demande au modèle

export function buildFragmentRequest(fragments: Fragment[], ctx: GenerationContext, settingsDeclared: boolean): LlmRequest {
  const libraries = ctx.allowedDependencies.map((d) => `${d.name} ${d.version} (${d.global ? `global ${d.global}` : 'module'})`).join(', ');
  const system = [
    "Tu corriges un outil HTML existant pour qu'il respecte les règles de sécurité de La Forge.",
    "On ne t'envoie PAS le fichier entier : seulement des morceaux de son code (une fonction ou une instruction), chacun avec",
    "le problème relevé par les contrôles automatiques. Tu renvoies chaque morceau corrigé, qui remplacera exactement l'original.",
    '',
    'Règles impératives :',
    "- Modifie le moins possible : garde les noms, les paramètres, les textes affichés et le comportement. Le reste de l'outil",
    "  n'est pas modifié et continue d'appeler ces fonctions : ne renomme rien, ne supprime aucune fonction.",
    '- Chaque morceau renvoyé doit être du JavaScript complet et valide à lui seul (même nature que l\'original : une fonction',
    '  reste une fonction du même nom, une instruction reste une instruction).',
    "- Morceau marqué (HTML) : un élément de la page ; renvoie l'élément corrigé, ou une chaîne vide pour le retirer. Jamais de",
    '  <script> dans un morceau HTML. Une bibliothèque chargée depuis Internet et absente de la liste disponible est retirée :',
    "  si l'outil en dépend, signale-le dans « changes ».",
    '- Interdits (contrôlés automatiquement) : eval, new Function, fetch, XMLHttpRequest, WebSocket, cookies, localStorage,',
    '  sessionStorage, indexedDB, window.open, postMessage, changement de location (y compris mailto:), document.write,',
    '  Object.defineProperty sur window, accès à window[...] ou à self/globalThis/top/parent, adresses Internet, iframe.',
    "- Insertion de HTML construit à partir de données : utilise __forgeHtml(element, html) (fourni par la Forge, il assainit",
    '  le HTML avec DOMPurify puis l\'insère) ou createElement + textContent. Jamais innerHTML = …',
    "- Attributs onclick=… dans le HTML produit : écris data-forge-onclick=\"fonction(arguments simples)\" (relais fourni par",
    '  la Forge) ou ajoute un addEventListener.',
    '- Impression : pas de nouvelle fenêtre. Place le contenu à imprimer dans un élément de la page (créé au besoin) et',
    "  imprime avec window.print(), en masquant le reste de la page par une règle @media print ajoutée via un élément <style>",
    '  créé par document.createElement (textContent).',
    '- E-mail : pas de mailto. Copie le texte dans le presse-papiers (navigator.clipboard.writeText) avec un message clair',
    "  invitant à le coller dans la messagerie, ou propose le téléchargement d'un brouillon .eml s'il existe déjà dans l'outil.",
    settingsDeclared || ctx.allowedCapabilities?.includes('settings')
      ? "- Données conservées d'une utilisation à l'autre (localStorage) : remplace par forge.settings.get()/set() (asynchrones) et\n" +
        '  indique "settings": true dans ta réponse. Si les données dépassent 64 Ko ou sont des fichiers, abandonne la conservation\n' +
        "  et explique-le dans « changes ». Si forge est absent (outil hors de la Forge), l'outil doit continuer sans conservation."
      : "- Données conservées dans le navigateur (localStorage) : supprime la conservation ; l'outil repart de zéro à chaque ouverture.",
    ctx.allowedCapabilities?.includes('dialogs')
      ? "- Fenêtres du navigateur : alert('…') → forge.notify('…') ; confirm('…') → await forge.confirm('…') (résultat true/false,\n" +
        '  la fonction devient async : garde son nom et vérifie que ses appels attendent son résultat si elle en renvoie un) ;\n' +
        '  prompt() → un champ de saisie dans la page. Indique alors "dialogs": true dans ta réponse.'
      : "- Fenêtres du navigateur (alert, confirm, prompt) : remplace-les par un message ou un champ dans la page.",
    `- Bibliothèques disponibles : ${libraries || 'aucune'}. Pour en utiliser une, indique son nom dans "dependencies".`,
    '',
    capabilitiesDoc(ctx),
    '',
    'Réponds UNIQUEMENT avec un objet JSON :',
    '{"fragments": [{"id": "M1", "code": "…morceau corrigé…"}], "settings": false, "dialogs": false, "dependencies": [],',
    ' "changes": ["phrase simple, pour un utilisateur non technicien, décrivant ce qui change pour lui"]}',
    'Renvoie tous les morceaux reçus. « changes » : une phrase par changement visible (ex. « Le bouton Imprimer ouvre',
    "désormais l'impression directement, sans nouvelle fenêtre. »), sans jargon.",
  ]
    .filter((l) => l !== undefined)
    .join('\n');
  const user = [
    `Outil : ${ctx.plan.toolName}. ${ctx.plan.summary}`,
    '',
    ...fragments.flatMap((fr) => [`### Morceau ${fr.id}${fr.html ? ' (HTML)' : ''}`, 'Problèmes :', ...fr.problems.map((p) => `- ${p}`), '<code>', fr.code, '</code>', '']),
  ].join('\n');
  return { purpose: 'repair_fragment', system, messages: [{ role: 'user', content: user }], json: true, temperature: 0.1 };
}

// ------------------------------------------------------------------ Réponse

export interface FragmentAnswer {
  source: string;
  settings: boolean;
  /** Messages et questions passés par la Forge (forge.notify, forge.confirm). */
  dialogs: boolean;
  dependencies: string[];
  changes: string[];
  /** Morceaux remis en place. */
  applied: number;
  /** Code des morceaux remis en place (relecture par une seconde IA). */
  codes: string[];
  /** Morceaux rejetés (absents ou code invalide), en clair. */
  rejected: string[];
}

export function applyFragmentAnswer(source: string, fragments: Fragment[], answer: unknown): FragmentAnswer {
  const a = (answer && typeof answer === 'object' ? answer : {}) as Record<string, unknown>;
  const given = new Map<string, string>();
  for (const f of Array.isArray(a.fragments) ? a.fragments : []) {
    if (f && typeof f === 'object' && typeof (f as any).id === 'string' && typeof (f as any).code === 'string') given.set((f as any).id, (f as any).code);
  }
  const rejected: string[] = [];
  const edits: { start: number; end: number; text: string }[] = [];
  for (const fr of fragments) {
    const code = given.get(fr.id);
    if (code === undefined) {
      rejected.push(`Morceau ${fr.id} non renvoyé par l'IA.`);
      continue;
    }
    if (fr.html) {
      // Morceau de HTML : jamais de script ajouté ; il peut être vide (élément retiré).
      if (/<\s*script/i.test(code)) {
        rejected.push(`Morceau ${fr.id} : un morceau de HTML ne peut pas contenir de script.`);
        continue;
      }
      edits.push({ start: fr.start, end: fr.end, text: code });
      continue;
    }
    try {
      acorn.parse(code, { ecmaVersion: 'latest', sourceType: fr.module ? 'module' : 'script', allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true });
    } catch (e) {
      rejected.push(`Morceau ${fr.id} : code invalide (${(e as Error).message}).`);
      continue;
    }
    if (/<\/script/i.test(code)) {
      rejected.push(`Morceau ${fr.id} : contient une fin de script.`);
      continue;
    }
    edits.push({ start: fr.start, end: fr.end, text: code });
  }
  let out = source;
  for (const e of edits.sort((x, y) => y.start - x.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  // Les scripts doivent rester analysables (un morceau valide seul peut casser son contexte, ex. une déclaration en double).
  const broken = brokenScripts(out) - brokenScripts(source);
  if (broken > 0)
    return {
      source,
      settings: false,
      dialogs: false,
      dependencies: [],
      changes: [],
      applied: 0,
      codes: [],
      rejected: [...rejected, 'Code corrigé non analysable une fois remis en place : aucune modification retenue.'],
    };
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').map((x) => x.slice(0, 300)) : []);
  return { source: out, settings: a.settings === true, dialogs: a.dialogs === true, dependencies: strings(a.dependencies), changes: strings(a.changes).slice(0, 20), applied: edits.length, codes: edits.map((e) => e.text).filter(Boolean), rejected };
}

/** Nombre de scripts écrits dans la page qui ne sont pas du JavaScript analysable. */
function brokenScripts(source: string): number {
  const doc = parse(source) as any;
  let n = 0;
  const visit = (node: any) => {
    if (node.tagName === 'script' && !node.attrs.some((a: any) => a.name === 'src')) {
      const type = (node.attrs.find((a: any) => a.name === 'type')?.value ?? '').trim().toLowerCase();
      if (!type || ['text/javascript', 'application/javascript', 'module'].includes(type)) {
        try {
          acorn.parse(String(node.childNodes?.[0]?.value ?? ''), { ecmaVersion: 'latest', sourceType: type === 'module' ? 'module' : 'script' });
        } catch {
          n++;
        }
      }
    }
    for (const ch of node.childNodes ?? []) visit(ch);
    if (node.content) visit(node.content);
  };
  visit(doc);
  return n;
}
