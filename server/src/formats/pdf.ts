/**
 * PDF des workflows (et plus tard des outils, ADR-002) :
 * - lecture du texte, page par page, avec pdfjs-dist (Mozilla, Apache 2.0) : ni formulaire XFA, ni police système, ni réseau ;
 * - création avec pdfmake (MIT) à partir d'une description EN DONNÉES (texte, titres, tableaux, listes), traduite ici :
 *   jamais de définition pdfmake fournie telle quelle, donc ni image, ni lien, ni fichier local, ni adresse web.
 *
 * Aucune dépendance à la Forge : chargé par l'exécuteur dans son processus séparé.
 */
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';

const require = createRequire(import.meta.url);

// ------------------------------------------------------------------ Lecture

export interface PdfText {
  pageCount: number;
  pages: string[];
  text: string;
}

export async function readPdf(bytes: Uint8Array, maxPages = 2000): Promise<PdfText> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = pdfjs.getDocument({
    data: new Uint8Array(bytes), // pdfjs s'approprie le tampon
    enableXfa: false,
    disableFontFace: true,
    useSystemFonts: false,
    stopAtErrors: false,
    verbosity: 0,
  });
  try {
    const doc = await task.promise;
    if (doc.numPages > maxPages) throw new Error(`PDF trop long : ${doc.numPages} pages, ${maxPages} au plus`);
    const pages: string[] = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      let text = '';
      for (const item of content.items) {
        if (!('str' in item)) continue;
        text += item.str + (item.hasEOL ? '\n' : '');
      }
      pages.push(text.replace(/[ \t]+\n/g, '\n').trim());
      page.cleanup();
    }
    return { pageCount: doc.numPages, pages, text: pages.join('\n\n') };
  } catch (e) {
    const name = (e as Error).name;
    if (name === 'PasswordException') throw new Error('PDF protégé par un mot de passe : il ne peut pas être lu');
    if (name === 'InvalidPDFException') throw new Error("Ce fichier n'est pas un PDF valide");
    throw e;
  } finally {
    await task.destroy();
  }
}

// ------------------------------------------------------------------ Création

/**
 * Contenu d'un PDF :
 * - un texte ;
 * - une liste de lignes (objets) → un tableau ; une liste de valeurs → une liste à puces ;
 * - un document { title?, blocks: [...] } dont chaque bloc est un texte, { heading }, { text, bold? },
 *   { table: lignes, columns? }, { list: valeurs }, { page_break: true }, ou une liste (tableau ou puces).
 */
export interface PdfOptions {
  heading?: string;
  orientation?: 'portrait' | 'landscape';
}

const MAX_CELL = 2000;
const MAX_ROWS = 20_000;
const MAX_COLUMNS = 30;

type Node = Record<string, unknown> | string;

const isRow = (r: unknown): r is Record<string, unknown> => r !== null && typeof r === 'object' && !Array.isArray(r);

function cell(v: unknown): Node {
  if (typeof v === 'number' && Number.isFinite(v))
    return { text: v.toLocaleString('fr-FR', { maximumFractionDigits: 10 }).replace(/ | /g, ' '), alignment: 'right' };
  const t = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
  return { text: t.length > MAX_CELL ? `${t.slice(0, MAX_CELL)}…` : t };
}

function table(rows: unknown[], columns?: unknown): Node {
  if (rows.length > MAX_ROWS) throw new Error(`Tableau trop long pour un PDF : ${rows.length} lignes, ${MAX_ROWS} au plus`);
  const cols: string[] = Array.isArray(columns)
    ? columns.map(String)
    : [...new Set(rows.flatMap((r) => (isRow(r) ? Object.keys(r) : [])))];
  if (cols.length > MAX_COLUMNS) throw new Error(`Tableau trop large pour un PDF : ${cols.length} colonnes, ${MAX_COLUMNS} au plus`);
  if (!cols.length) return { text: '(tableau vide)', italics: true };
  return {
    table: {
      headerRows: 1,
      widths: cols.map(() => (cols.length > 6 ? '*' : 'auto')),
      body: [cols.map((c) => ({ text: c, bold: true, fillColor: '#eeeeee' })), ...rows.map((r) => cols.map((c) => cell(isRow(r) ? r[c] : null)))],
    },
    layout: 'lightHorizontalLines',
    fontSize: cols.length > 8 ? 7 : 9,
    margin: [0, 4, 0, 10],
  };
}

function list(values: unknown[]): Node {
  return { ul: values.map((v) => cell(v)), margin: [0, 2, 0, 8] };
}

function fromArray(a: unknown[]): Node {
  return a.length && a.every(isRow) ? table(a) : list(a);
}

function block(b: unknown, n: number): Node | Node[] {
  if (b === null || b === undefined) return [];
  if (typeof b === 'string' || typeof b === 'number' || typeof b === 'boolean') return { text: String(b), margin: [0, 0, 0, 6] };
  if (Array.isArray(b)) return fromArray(b);
  const o = b as Record<string, unknown>;
  if ('heading' in o) return { text: String(o.heading ?? ''), style: 'h2' };
  if ('text' in o) return { text: String(o.text ?? ''), bold: o.bold === true, margin: [0, 0, 0, 6] };
  if ('table' in o) return Array.isArray(o.table) ? table(o.table, o.columns) : [];
  if ('list' in o) return Array.isArray(o.list) ? list(o.list) : [];
  if (o.page_break === true) return { text: '', pageBreak: 'after' };
  throw new Error(`Bloc ${n} du PDF non reconnu (attendu : texte, heading, text, table, list ou page_break)`);
}

/** Définition pdfmake construite ici, champ par champ, depuis des données. */
export function pdfDefinition(content: unknown, opts: PdfOptions = {}): Record<string, unknown> {
  const body: Node[] = [];
  let title = opts.heading?.trim() || '';
  if (isRow(content) && Array.isArray(content.blocks)) {
    if (!title && typeof content.title === 'string') title = content.title.trim();
    content.blocks.forEach((b, i) => body.push(...[block(b, i + 1)].flat()));
  } else if (Array.isArray(content)) body.push(fromArray(content));
  else if (isRow(content)) body.push(table(Object.entries(content).map(([k, v]) => ({ Clé: k, Valeur: v }))));
  else if (content !== null && content !== undefined) body.push({ text: String(content) });
  if (title) body.unshift({ text: title, style: 'h1' });
  return {
    info: { title: title || 'Document', creator: 'La Forge', producer: 'La Forge' },
    pageSize: 'A4',
    pageOrientation: opts.orientation ?? 'portrait',
    pageMargins: [40, 40, 40, 50],
    content: body,
    defaultStyle: { font: 'Roboto', fontSize: 10, lineHeight: 1.15 },
    styles: { h1: { fontSize: 16, bold: true, margin: [0, 0, 0, 12] }, h2: { fontSize: 13, bold: true, margin: [0, 8, 0, 6] } },
    footer: (page: number, pages: number) => ({ text: `${page} / ${pages}`, alignment: 'center', fontSize: 8, color: '#777777' }),
  };
}

interface PdfMake {
  setFonts(f: unknown): void;
  setUrlAccessPolicy(f: (url: string) => boolean): void;
  setLocalAccessPolicy(f: (path: string) => boolean): void;
  createPdf(def: unknown): { getBuffer(): Promise<Buffer> };
}

let maker: PdfMake | null = null;
function pdfmake(): PdfMake {
  if (maker) return maker;
  const m = require('pdfmake') as PdfMake;
  const fonts = require('pdfmake/fonts/Roboto.js') as { Roboto: Record<string, string> };
  const allowed = new Set(Object.values(fonts.Roboto).map((p) => resolve(p)));
  const fontDir = resolve(dirname(require.resolve('pdfmake/fonts/Roboto.js')), 'Roboto');
  m.setFonts(fonts);
  m.setUrlAccessPolicy(() => false); // aucune ressource distante
  m.setLocalAccessPolicy((p) => allowed.has(resolve(p)) && resolve(p).startsWith(fontDir)); // les polices, rien d'autre
  maker = m;
  return m;
}

export async function createPdf(content: unknown, opts: PdfOptions = {}): Promise<Uint8Array> {
  return new Uint8Array(await pdfmake().createPdf(pdfDefinition(content, opts)).getBuffer());
}
