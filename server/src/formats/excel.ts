/**
 * Excel et classeurs (xlsx, xls, ods) avec SheetJS : la même bibliothèque que les outils HTML (liste blanche) et le serveur.
 * Les dates deviennent du texte ISO (« 2026-03-31 ») ; les nombres restent des nombres.
 */
import * as XLSX from 'xlsx';
import { columnsOf, uniqueColumns, type Row } from './csv.ts';

export interface Sheet {
  sheets: string[];
  sheet: string;
  columns: string[];
  rows: Row[];
}

function isoDate(d: Date): string {
  const iso = d.toISOString();
  return iso.endsWith('T00:00:00.000Z') ? iso.slice(0, 10) : iso.slice(0, 19);
}

export function readWorkbook(bytes: Uint8Array, opts: { sheet?: string; header?: boolean } = {}): Sheet {
  const wb = XLSX.read(bytes, { type: 'array', cellDates: true, dense: true });
  const name = opts.sheet ?? wb.SheetNames[0];
  const ws = name ? wb.Sheets[name] : undefined;
  if (!ws) throw new Error(opts.sheet ? `Feuille « ${opts.sheet} » absente (feuilles : ${wb.SheetNames.join(', ')})` : 'Classeur sans feuille');
  const matrix = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: null, raw: true, blankrows: false });
  const value = (v: unknown) => (v instanceof Date ? isoDate(v) : v);
  const header = opts.header !== false;
  const width = Math.max(0, ...matrix.map((r) => r.length));
  const columns = header && matrix.length ? uniqueColumns(matrix[0]) : Array.from({ length: width }, (_, i) => `Colonne ${i + 1}`);
  while (columns.length < width) columns.push(`Colonne ${columns.length + 1}`);
  const rows = (header ? matrix.slice(1) : matrix).map((r) => Object.fromEntries(columns.map((c, i) => [c, value(r[i] ?? null)])));
  return { sheets: wb.SheetNames, sheet: name, columns, rows };
}

const BOOK_TYPES: Record<string, XLSX.BookType> = { '.xlsx': 'xlsx', '.xls': 'biff8', '.ods': 'ods' };

/**
 * Classeur à partir d'une liste de lignes (une feuille), ou d'un objet { « Nom de feuille » : lignes } (plusieurs feuilles).
 */
export function writeWorkbook(content: unknown, ext: string, opts: { sheet?: string } = {}): Uint8Array {
  const bookType = BOOK_TYPES[ext];
  if (!bookType) throw new Error(`Format de classeur « ${ext} » non pris en charge`);
  const sheets: [string, unknown[]][] = Array.isArray(content)
    ? [[opts.sheet || 'Feuille1', content]]
    : content && typeof content === 'object' && Object.values(content).every(Array.isArray)
      ? Object.entries(content as Record<string, unknown[]>)
      : (() => {
          throw new Error('Contenu attendu : une liste de lignes, ou un objet { "Nom de feuille": lignes }');
        })();
  const wb = XLSX.utils.book_new();
  for (const [name, rows] of sheets) {
    const scalars = rows.every((r) => r === null || typeof r !== 'object');
    const ws = scalars
      ? XLSX.utils.aoa_to_sheet(rows.map((r) => [r]))
      : XLSX.utils.json_to_sheet(rows.map((r) => (r && typeof r === 'object' && !Array.isArray(r) ? r : { valeur: r })), { header: columnsOf(rows) });
    XLSX.utils.book_append_sheet(wb, ws, name.slice(0, 31).replace(/[\\/?*[\]:]/g, '_') || 'Feuille1');
  }
  return XLSX.write(wb, { type: 'buffer', bookType, compression: true }) as Uint8Array;
}
