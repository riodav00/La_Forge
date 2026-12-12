/** Évaluation des vérifications de cohérence déclaratives sur le résultat produit par l'outil. */
import { z } from 'zod';
import type { Assertion, Finding } from './types.ts';

const Bound = z.union([z.number(), z.enum(['maxInput', 'minInput', 'sumInputs'])]);
export const AssertionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('rowCount'), min: Bound.optional(), max: Bound.optional() }),
  z.object({ type: z.literal('unique'), column: z.string() }),
  z.object({ type: z.literal('headers'), equals: z.array(z.string()) }),
  z.object({ type: z.literal('columnsPresent'), columns: z.array(z.string()) }),
  z.object({ type: z.literal('noEmptyRows') }),
]);

export function parseAssertions(raw: unknown): Assertion[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((a) => {
    const r = AssertionSchema.safeParse(a);
    return r.success ? [r.data as Assertion] : [];
  });
}

export interface ToolOutput {
  headers: string[];
  rows: unknown[][];
  total: number;
}

const norm = (s: unknown) => String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

function columnIndex(headers: string[], column: string): number {
  const i = headers.findIndex((h) => norm(h) === norm(column));
  if (i >= 0) return i;
  if (/^[A-Z]{1,2}$/.test(column.trim())) {
    return column
      .trim()
      .split('')
      .reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
  }
  return -1;
}

export function describeAssertion(a: Assertion): string {
  switch (a.type) {
    case 'rowCount':
      return `nombre de lignes ${a.min !== undefined ? `≥ ${a.min}` : ''} ${a.max !== undefined ? `≤ ${a.max}` : ''}`.trim();
    case 'unique':
      return `aucun doublon dans « ${a.column} »`;
    case 'headers':
      return `colonnes dans l'ordre : ${a.equals.join(', ')}`;
    case 'columnsPresent':
      return `colonnes présentes : ${a.columns.join(', ')}`;
    case 'noEmptyRows':
      return 'aucune ligne vide';
  }
}

export function evaluateAssertions(assertions: Assertion[], out: ToolOutput, inputRows: number[]): Finding[] {
  const findings: Finding[] = [];
  const resolve = (b: number | string) =>
    typeof b === 'number'
      ? b
      : b === 'sumInputs'
        ? inputRows.reduce((s, n) => s + n, 0)
        : b === 'maxInput'
          ? Math.max(0, ...inputRows)
          : Math.min(...inputRows);

  if (!Array.isArray(out.headers) || out.headers.length === 0) findings.push({ message: 'Le résultat ne contient aucune colonne' });

  for (const a of assertions) {
    const label = describeAssertion(a);
    switch (a.type) {
      case 'rowCount': {
        const n = out.total;
        if (a.min !== undefined && n < resolve(a.min)) findings.push({ message: `${label} : ${n} ligne(s) obtenue(s), minimum ${resolve(a.min)}` });
        if (a.max !== undefined && n > resolve(a.max)) findings.push({ message: `${label} : ${n} ligne(s) obtenue(s), maximum ${resolve(a.max)}` });
        break;
      }
      case 'unique': {
        const i = columnIndex(out.headers, a.column);
        if (i < 0) {
          findings.push({ message: `${label} : colonne introuvable dans le résultat` });
          break;
        }
        const seen = new Map<string, number>();
        for (const r of out.rows) seen.set(norm(r[i]), (seen.get(norm(r[i])) ?? 0) + 1);
        const dups = [...seen].filter(([, c]) => c > 1);
        if (dups.length) findings.push({ message: `${label} : ${dups.length} valeur(s) en double (ex. « ${dups[0][0]} »)` });
        break;
      }
      case 'headers':
        if (a.equals.map(norm).join('|') !== out.headers.slice(0, a.equals.length).map(norm).join('|'))
          findings.push({ message: `${label} : obtenu ${out.headers.join(', ')}` });
        break;
      case 'columnsPresent': {
        const missing = a.columns.filter((c) => columnIndex(out.headers, c) < 0);
        if (missing.length) findings.push({ message: `${label} : absentes ${missing.join(', ')}` });
        break;
      }
      case 'noEmptyRows': {
        const empty = out.rows.filter((r) => r.every((v) => v === null || v === undefined || String(v).trim() === '')).length;
        if (empty) findings.push({ message: `${label} : ${empty} ligne(s) vide(s)` });
        break;
      }
    }
  }
  return findings;
}
