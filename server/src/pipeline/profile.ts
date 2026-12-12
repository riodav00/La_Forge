/**
 * Profilage local des fichiers. Si le modèle choisi n'accepte pas de fichiers, seul ce profil lui est envoyé
 * (voir pipeline/sharing.ts pour le mode où le contenu est transmis).
 * Les cellules sont nettoyées, tronquées, et masquées si elles ressemblent à une consigne
 * (protection contre l'injection de prompt via les fichiers).
 */
import * as XLSX from 'xlsx';
import { getAppConfig } from '../core/config.ts';
import type { TablePreview } from '../checks/types.ts';
import { kindOf, profileDocument, profileImage, type DocumentProfile, type FileKind, type ImageProfile } from './documents.ts';

export type ColumnType = 'nombre' | 'date' | 'texte' | 'booléen' | 'vide' | 'mixte';

export interface ColumnProfile {
  letter: string;
  header: string;
  type: ColumnType;
  emptyCells: number;
  distinctValues: number;
}

export interface SheetProfile {
  name: string;
  dataRows: number;
  columns: ColumnProfile[];
  sampleRows: string[][];
}

export interface FileProfile {
  fileName: string;
  /** Absent dans les profils antérieurs : 'table'. */
  kind?: FileKind;
  sheets: SheetProfile[];
  maskedCells: number;
  document?: DocumentProfile;
  image?: ImageProfile;
}

const MASK = '[valeur masquée : ressemble à une consigne]';
const SUSPICIOUS =
  /(ignore[rz]?\b|oublie[rz]?\b|instructions?\s+(pr[ée]c[ée]dentes|ci-dessus|syst[eè]me)|previous instructions|system prompt|tu es (un|une|maintenant)|you are (now|an?)\b|en tant qu'(ia|assistant)|<\s*\/?\s*(script|iframe|donnees_fichiers)|javascript:|https?:\/\/|\bfetch\s*\(|\beval\s*\(|XMLHttpRequest|document\.cookie|new\s+Function|ajoute[rz]? (du|le) code|modifie[rz]? le code)/i;

export function sanitizeCell(value: unknown): { text: string; masked: boolean } {
  if (value === null || value === undefined) return { text: '', masked: false };
  let text = value instanceof Date ? value.toISOString().slice(0, 10) : String(value);
  text = text.replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim();
  if (SUSPICIOUS.test(text)) return { text: MASK, masked: true };
  const max = getAppConfig().profile.maxCellChars;
  if (text.length > max) text = `${text.slice(0, max)}…`;
  return { text, masked: false };
}

/** Masque, ligne par ligne, ce qui ressemble à une consigne dans un texte libre. */
export function maskSuspiciousText(text: string): { text: string; masked: number } {
  let masked = 0;
  const lines = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => {
      const clean = l.replace(/[\u0000-\u0008\u000b-\u001f\u007f\u2028\u2029]/g, ' ');
      if (SUSPICIOUS.test(clean)) {
        masked++;
        return MASK;
      }
      return clean;
    });
  return { text: lines.join('\n').trim(), masked };
}

function typeOf(v: unknown): ColumnType {
  if (v === null || v === undefined || v === '') return 'vide';
  if (v instanceof Date) return 'date';
  if (typeof v === 'number') return 'nombre';
  if (typeof v === 'boolean') return 'booléen';
  return 'texte';
}

function columnType(values: unknown[]): ColumnType {
  const types = new Set(values.map(typeOf).filter((t) => t !== 'vide'));
  if (types.size === 0) return 'vide';
  if (types.size === 1) return [...types][0];
  return 'mixte';
}

export function readWorkbook(data: Buffer, fileName: string): XLSX.WorkBook {
  const isCsv = /\.(csv|tsv)$/i.test(fileName);
  return XLSX.read(isCsv ? data.toString('utf8') : data, { type: isCsv ? 'string' : 'buffer', cellDates: true });
}

export function sheetMatrix(ws: XLSX.WorkSheet): unknown[][] {
  return XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, raw: true, defval: null, blankrows: false });
}

export function isTable(fileName: string): boolean {
  return (kindOf(fileName) ?? 'table') === 'table';
}

export function profileFile(data: Buffer, fileName: string): FileProfile {
  const kind = kindOf(fileName) ?? 'table';
  if (kind === 'table') return { ...profileTable(data, fileName), kind };
  const name = sanitizeCell(fileName).text;
  if (kind === 'image') return { fileName: name, kind, sheets: [], maskedCells: 0, image: profileImage(data, fileName) };
  const document = profileDocument(data, fileName);
  return { fileName: name, kind, sheets: [], maskedCells: document.maskedLines, document };
}

function profileTable(data: Buffer, fileName: string): FileProfile {
  const cfg = getAppConfig().profile;
  const wb = readWorkbook(data, fileName);
  let maskedCells = 0;
  const clean = (v: unknown) => sanitizeCell(v).text;
  const sheets = wb.SheetNames.map((name): SheetProfile => {
    const rows = sheetMatrix(wb.Sheets[name]);
    // Comptage de toutes les cellules suspectes de la feuille (seules les lignes d'exemple sont transmises).
    for (const r of rows) for (const v of r) if (typeof v === 'string' && sanitizeCell(v).masked) maskedCells++;
    const [headerRow = [], ...body] = rows;
    const width = Math.min(Math.max(headerRow.length, ...body.slice(0, 200).map((r) => r.length), 0), cfg.maxColumns);
    const columns: ColumnProfile[] = [];
    for (let i = 0; i < width; i++) {
      const values = body.map((r) => r[i]);
      columns.push({
        letter: XLSX.utils.encode_col(i),
        header: clean(headerRow[i]) || `(colonne ${XLSX.utils.encode_col(i)} sans titre)`,
        type: columnType(values),
        emptyCells: values.filter((v) => v === null || v === undefined || v === '').length,
        distinctValues: new Set(values.map((v) => String(v))).size,
      });
    }
    return {
      name: clean(name),
      dataRows: body.length,
      columns,
      sampleRows: body.slice(0, cfg.sampleRows).map((r) => Array.from({ length: width }, (_, i) => clean(r[i]))),
    };
  });
  return { fileName: clean(fileName), sheets, maskedCells };
}

/** Première feuille d'un fichier, pour l'aperçu "avant" et les vérifications de cohérence. */
export function firstTable(data: Buffer, fileName: string, maxRows = 20): TablePreview {
  const wb = readWorkbook(data, fileName);
  const rows = sheetMatrix(wb.Sheets[wb.SheetNames[0]]);
  const [headers = [], ...body] = rows;
  return {
    name: fileName,
    headers: headers.map((h) => (h === null ? '' : String(h))),
    rows: body.slice(0, maxRows).map((r) => r.map(displayValue)),
    totalRows: body.length,
  };
}

export function displayValue(v: unknown): string | number | boolean | null {
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (v === null || v === undefined) return null;
  if (typeof v === 'number' || typeof v === 'boolean') return v;
  return String(v);
}
