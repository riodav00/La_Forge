/**
 * Textes des prompts envoyés à l'IA, rangés dans le dossier prompts/ du dépôt (un fichier YAML par prompt, voir
 * prompts/LISEZMOI.md). Le code choisit le texte et fournit les variables ; le fichier dit ce qui est demandé à l'IA.
 *
 * Syntaxe, volontairement minimale :
 *   {{nom}}                          valeur de la variable « nom » (déclarée dans « variables » du fichier)
 *   {{#if nom}}…{{else}}…{{/if}}     passage conservé si la variable est renseignée (texte non vide, vrai, nombre non nul,
 *                                    liste non vide), sinon la partie « else » (facultative) ; imbrication possible
 * Tout autre « {{…} } » (ex. {{fichier.name}}, syntaxe des modèles de workflows citée dans un prompt) reste du texte.
 * Aucun espace ni retour à la ligne n'est ajouté ou retiré autour des balises : le texte produit est exactement celui
 * du fichier, variables remplacées.
 *
 * Contrôles au chargement (et dans les tests) : variable utilisée mais non déclarée, variable déclarée mais jamais
 * utilisée, bloc mal fermé. Au rendu : variable absente de celles fournies par le code.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isMap, isScalar, parse, parseDocument } from 'yaml';
import { z } from 'zod';
import { PROMPTS_DIR } from './paths.ts';

const NAME = '[a-z][a-z0-9_]*';
const TAG = new RegExp(`\\{\\{(?:(#if) (${NAME})|(else)|(/if)|(${NAME}))\\}\\}`, 'g');

const PromptFileSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_.-]*$/),
  title: z.string().min(1),
  /** Comportement de l'IA que ce prompt pilote, en clair. */
  description: z.string().min(1),
  /** Où le code l'utilise (pour s'y retrouver). */
  usedBy: z.string().min(1),
  /** Variables fournies par le code : nom → signification. */
  variables: z.record(z.string().regex(new RegExp(`^${NAME}$`)), z.string()).default({}),
  /** Textes du prompt (ex. system, user, et des passages choisis par le code). */
  texts: z.record(z.string().regex(new RegExp(`^${NAME}$`)), z.string()),
});

export type PromptFile = z.infer<typeof PromptFileSchema>;
export type PromptVars = Record<string, string | number | boolean | null | undefined | readonly unknown[]>;

type Node = { kind: 'text'; value: string } | { kind: 'var'; name: string } | { kind: 'if'; name: string; index: number; then: Node[]; else: Node[] };

interface Compiled {
  file: PromptFile;
  texts: Map<string, Node[]>;
  /** Fichier tel que chargé (commentaires compris), pour la consultation dans l'administration. */
  source?: string;
}

/** Analyse un texte : arbre de passages, variables et conditions ; erreur claire si un bloc est mal formé. */
export function parseTemplate(text: string, where = 'texte'): { nodes: Node[]; names: Set<string> } {
  const names = new Set<string>();
  const root: Node[] = [];
  const stack: { node: Extract<Node, { kind: 'if' }>; inElse: boolean }[] = [];
  let ifCount = 0;
  const target = () => (stack.length ? (stack.at(-1)!.inElse ? stack.at(-1)!.node.else : stack.at(-1)!.node.then) : root);
  let last = 0;
  for (const m of text.matchAll(TAG)) {
    if (m.index > last) target().push({ kind: 'text', value: text.slice(last, m.index) });
    last = m.index + m[0].length;
    const line = text.slice(0, m.index).split('\n').length;
    if (m[1]) {
      names.add(m[2]);
      const node: Extract<Node, { kind: 'if' }> = { kind: 'if', name: m[2], index: ifCount++, then: [], else: [] };
      target().push(node);
      stack.push({ node, inElse: false });
    } else if (m[3]) {
      if (!stack.length || stack.at(-1)!.inElse) throw new Error(`${where}, ligne ${line} : {{else}} sans {{#if}} ouvert`);
      stack.at(-1)!.inElse = true;
    } else if (m[4]) {
      if (!stack.length) throw new Error(`${where}, ligne ${line} : {{/if}} sans {{#if}} ouvert`);
      stack.pop();
    } else {
      names.add(m[5]);
      target().push({ kind: 'var', name: m[5] });
    }
  }
  if (stack.length) throw new Error(`${where} : {{#if ${stack.at(-1)!.node.name}}} jamais fermé par {{/if}}`);
  if (last < text.length) target().push({ kind: 'text', value: text.slice(last) });
  return { nodes: root, names };
}

function compile(file: PromptFile, where: string): Compiled {
  const declared = new Set(Object.keys(file.variables));
  const used = new Set<string>();
  const texts = new Map<string, Node[]>();
  for (const [name, text] of Object.entries(file.texts)) {
    const { nodes, names } = parseTemplate(text, `${where}, texte « ${name} »`);
    for (const n of names) {
      if (!declared.has(n)) throw new Error(`${where}, texte « ${name} » : variable {{${n}}} non déclarée dans « variables »`);
      used.add(n);
    }
    texts.set(name, nodes);
  }
  const unused = [...declared].filter((n) => !used.has(n));
  if (unused.length) throw new Error(`${where} : variable(s) déclarée(s) mais jamais utilisée(s) : ${unused.join(', ')}`);
  return { file, texts };
}

/** Lit et contrôle un fichier de prompts (sans le mettre en cache). */
export function loadPromptFile(path: string): PromptFile {
  const where = `prompts/${path.split(/[\\/]/).pop()}`;
  let raw: unknown;
  try {
    raw = parse(readFileSync(path, 'utf8').replace(/\r\n?/g, '\n'));
  } catch (e) {
    throw new Error(`${where} : YAML illisible — ${(e as Error).message}`);
  }
  const r = PromptFileSchema.safeParse(raw);
  if (!r.success) throw new Error(`${where} : ${r.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join(' ; ')}`);
  const expected = where.slice('prompts/'.length).replace(/\.yaml$/, '');
  if (r.data.id !== expected) throw new Error(`${where} : l'identifiant « ${r.data.id} » doit être le nom du fichier (« ${expected} »)`);
  compile(r.data, where);
  return r.data;
}

let cache: Map<string, Compiled> | null = null;
let loadedAt: string | null = null;

/** Tous les prompts du dépôt, contrôlés ; une erreur arrête le démarrage avec le fichier et la ligne en cause. */
export function loadPrompts(dir = PROMPTS_DIR): Map<string, Compiled> {
  const map = new Map<string, Compiled>();
  if (existsSync(dir))
    for (const f of readdirSync(dir).filter((n) => n.endsWith('.yaml')).sort()) {
      const path = resolve(dir, f);
      const file = loadPromptFile(path);
      map.set(file.id, { ...compile(file, `prompts/${f}`), source: readFileSync(path, 'utf8').replace(/\r\n?/g, '\n') });
    }
  cache = map;
  loadedAt = new Date().toISOString();
  return map;
}

function compiled(id: string): Compiled {
  const c = (cache ?? loadPrompts()).get(id);
  if (!c) throw new Error(`Prompt « ${id} » introuvable dans le dossier prompts/`);
  return c;
}

const truthy = (v: unknown) => (Array.isArray(v) ? v.length > 0 : Boolean(v));

/**
 * Texte d'un prompt, variables remplacées. `vars` doit fournir toutes les variables que le texte utilise (une valeur
 * vide se donne explicitement : '' ou false).
 */
export function renderPrompt(id: string, text: string, vars: PromptVars = {}): string {
  const c = compiled(id);
  const nodes = c.texts.get(text);
  if (!nodes) throw new Error(`Prompt « ${id} » : texte « ${text} » absent du fichier`);
  const out: string[] = [];
  const walk = (list: Node[]) => {
    for (const n of list) {
      if (n.kind === 'text') out.push(n.value);
      else if (n.kind === 'var') {
        if (!(n.name in vars) || vars[n.name] === undefined) throw new Error(`Prompt « ${id} », texte « ${text} » : variable {{${n.name}}} non fournie`);
        const v = vars[n.name];
        out.push(v === null || v === false ? '' : String(v));
      } else {
        if (!(n.name in vars)) throw new Error(`Prompt « ${id} », texte « ${text} » : condition {{#if ${n.name}}} sans valeur fournie`);
        const yes = truthy(vars[n.name]);
        record(id, text, n.index, yes);
        walk(yes ? n.then : n.else);
      }
    }
  };
  record(id, text, -1, true);
  walk(nodes);
  return out.join('');
}

/** Couverture des prompts (tests seulement) : textes produits et branches des conditions empruntées. */
function record(id: string, text: string, index: number, branch: boolean) {
  const dir = process.env.FORGE_PROMPT_COVERAGE;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  appendFileSync(resolve(dir, `${process.pid}.cov`), `${id}\t${text}\t${index}\t${branch ? 1 : 0}\n`);
}

/** Tous les textes et conditions des prompts, pour le contrôle de couverture (scripts/promptCoverage.mts). */
export function promptInventory(dir = PROMPTS_DIR): { id: string; text: string; ifs: number }[] {
  const list: { id: string; text: string; ifs: number }[] = [];
  for (const [id, c] of loadPrompts(dir))
    for (const [text, nodes] of c.texts) {
      let ifs = 0;
      const count = (l: Node[]) => l.forEach((n) => n.kind === 'if' && (ifs++, count(n.then), count(n.else)));
      count(nodes);
      list.push({ id, text, ifs });
    }
  return list;
}

export interface PromptView {
  id: string;
  fileName: string;
  title: string;
  description: string;
  usedBy: string;
  /** Commentaire d'en-tête du fichier (formats lus par le code, précautions). */
  notes: string;
  variables: { name: string; meaning: string }[];
  texts: { name: string; note: string; template: string }[];
}

/** Commentaire YAML mis à plat : les lignes d'un même paragraphe sont rejointes. */
const commentText = (c: string | null | undefined) =>
  (c ?? '')
    .split('\n')
    .map((l) => l.trim())
    .join(' ')
    .trim();

/**
 * Prompts tels que le serveur les applique (chargés au démarrage), pour la consultation en lecture seule dans
 * l'administration : description, variables, textes et commentaires des fichiers.
 */
export function promptCatalog(): { loadedAt: string | null; prompts: PromptView[] } {
  const map = cache ?? loadPrompts();
  const prompts = [...map.values()].map(({ file, source }) => {
    const notes: Record<string, string> = {};
    let header = '';
    if (source) {
      const doc = parseDocument(source);
      if (isMap(doc.contents)) {
        const first = doc.contents.items[0]?.key;
        header = commentText(doc.commentBefore ?? (isScalar(first) ? first.commentBefore : ''));
        const texts = doc.get('texts');
        if (isMap(texts)) for (const it of texts.items) if (isScalar(it.key)) notes[String(it.key.value)] = commentText(it.key.commentBefore);
      }
    }
    return {
      id: file.id,
      fileName: `prompts/${file.id}.yaml`,
      title: file.title,
      description: file.description,
      usedBy: file.usedBy,
      notes: header,
      variables: Object.entries(file.variables).map(([name, meaning]) => ({ name, meaning })),
      texts: Object.entries(file.texts).map(([name, template]) => ({ name, note: notes[name] ?? '', template })),
    };
  });
  return { loadedAt, prompts };
}
