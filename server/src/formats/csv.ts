/**
 * CSV : lecture tolérante (séparateur deviné, guillemets, retours à la ligne dans une cellule) et écriture compatible Excel.
 * Les valeurs restent du texte : les calculs convertissent eux-mêmes (« 12,5 » vaut 12,5).
 */

export type Row = Record<string, unknown>;

export interface Table {
  columns: string[];
  rows: Row[];
}

const CANDIDATES = [';', ',', '\t', '|'];

/** Séparateur le plus fréquent sur la première ligne (hors guillemets). */
export function guessDelimiter(text: string): string {
  const firstLine: string[] = [];
  let quoted = false;
  for (const ch of text) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && (ch === '\n' || ch === '\r')) break;
    firstLine.push(quoted ? '' : ch);
  }
  const counts = CANDIDATES.map((d) => firstLine.filter((c) => c === d).length);
  const best = counts.indexOf(Math.max(...counts));
  return counts[best] > 0 ? CANDIDATES[best] : ';';
}

/** Lignes brutes (tableaux de cellules). */
export function parseCells(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += ch;
      continue;
    }
    if (ch === '"' && cell === '') quoted = true;
    else if (ch === delimiter) {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => !(r.length === 1 && r[0] === ''));
}

/** Noms de colonnes uniques et non vides (« Colonne 3 », « Montant (2) »). */
export function uniqueColumns(raw: unknown[]): string[] {
  const seen = new Map<string, number>();
  return raw.map((h, i) => {
    let name = String(h ?? '').trim() || `Colonne ${i + 1}`;
    const n = seen.get(name) ?? 0;
    seen.set(name, n + 1);
    if (n) name = `${name} (${n + 1})`;
    return name;
  });
}

export function parseCsv(text: string, opts: { delimiter?: string; header?: boolean } = {}): Table {
  const delimiter = opts.delimiter || guessDelimiter(text);
  const cells = parseCells(text, delimiter);
  const header = opts.header !== false;
  const width = Math.max(0, ...cells.map((r) => r.length));
  const columns = header && cells.length ? uniqueColumns(cells[0]) : Array.from({ length: width }, (_, i) => `Colonne ${i + 1}`);
  while (columns.length < width) columns.push(`Colonne ${columns.length + 1}`);
  const rows = (header ? cells.slice(1) : cells).map((r) => Object.fromEntries(columns.map((c, i) => [c, r[i] ?? ''])));
  return { columns, rows };
}

function cellText(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return String(v).replace('.', ','); // décimales à la française, comme Excel en France
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

/** Colonnes d'une liste de lignes : celles de la première ligne, puis les nouvelles, dans l'ordre d'apparition. */
export function columnsOf(rows: readonly unknown[]): string[] {
  const cols: string[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    if (r && typeof r === 'object' && !Array.isArray(r))
      for (const k of Object.keys(r)) {
        if (!seen.has(k)) {
          seen.add(k);
          cols.push(k);
        }
      }
  }
  return cols;
}

/**
 * Lignes CSV pour des colonnes fixées (fichier rempli au fil de l'exécution) : l'en-tête (avec le BOM UTF-8 attendu
 * par Excel) si header, sinon les lignes de données. Chaque ligne se termine par CRLF.
 */
export function csvLines(rows: readonly unknown[], columns: readonly string[], delimiter = ';', header = false): string {
  const quote = (s: string) => (s.includes(delimiter) || /["\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  if (header) return `\ufeff${columns.map(quote).join(delimiter)}\r\n`;
  return rows.map((r) => `${columns.map((c) => quote(cellText(r && typeof r === 'object' && !Array.isArray(r) ? (r as Row)[c] : null))).join(delimiter)}\r\n`).join('');
}

/** CSV lisible par Excel (UTF-8 avec BOM, « ; », décimales avec virgule). */
export function toCsv(rows: readonly unknown[], opts: { delimiter?: string } = {}): string {
  const d = opts.delimiter || ';';
  const quote = (s: string) => (s.includes(d) || /["\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  const scalars = rows.every((r) => r === null || typeof r !== 'object');
  const lines = scalars
    ? rows.map((r) => quote(cellText(r)))
    : (() => {
        const cols = columnsOf(rows);
        return [
          cols.map(quote).join(d),
          ...rows.map((r) => cols.map((c) => quote(cellText(Array.isArray(r) ? null : (r as Row)?.[c]))).join(d)),
        ];
      })();
  return `﻿${lines.join('\r\n')}\r\n`;
}
