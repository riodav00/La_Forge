/**
 * Étape « Traiter » (ADR-002) : filtrer, calculer, choisir, renommer, trier, regrouper, dédoublonner, limiter
 * une liste de lignes. Opérations décrites en données (workflows/plan.ts), appliquées dans l'ordre ; la liste
 * d'origine n'est jamais modifiée.
 *
 * Ce fichier n'importe rien de la Forge : l'exécuteur, dans son processus séparé, le charge seul.
 */
import { asText, CalcError, compareValues, toNumber } from './calc.ts';
import { evaluateCondition, resolveValue, type Aggregate, type Operation, type Scope } from './plan.ts';

export type Row = Record<string, unknown>;

export class TransformError extends Error {}

const OP_LABEL: Record<Operation['op'], string> = {
  filter: 'Garder',
  compute: 'Calculer',
  select: 'Choisir les colonnes',
  remove: 'Retirer des colonnes',
  rename: 'Renommer',
  sort: 'Trier',
  group: 'Regrouper',
  distinct: 'Dédoublonner',
  limit: 'Limiter',
};

const isRow = (r: unknown): r is Row => r !== null && typeof r === 'object' && !Array.isArray(r);
const isEmpty = (v: unknown) => v === null || v === undefined || v === '';

/** Ajoute ou remplace une colonne sans jamais toucher au prototype (colonne « __proto__ » d'un CSV comprise). */
export function setField(row: Row, key: string, value: unknown) {
  Object.defineProperty(row, key, { value, enumerable: true, writable: true, configurable: true });
}
const copy = (r: Row): Row => {
  const out: Row = {};
  for (const [k, v] of Object.entries(r)) setField(out, k, v);
  return out;
};
const get = (r: unknown, column: string) => (isRow(r) && Object.prototype.hasOwnProperty.call(r, column) ? r[column] : null);

function aggregate(fn: Aggregate, rows: unknown[], column: string | undefined, label: string): unknown {
  const values = column === undefined ? rows : rows.map((r) => get(r, column));
  const present = values.filter((v) => !isEmpty(v));
  const numbers = () =>
    present.map((v) => {
      const n = toNumber(v);
      if (n === null) throw new TransformError(`${label} : « ${asText(v).slice(0, 40)} » n'est pas un nombre (colonne « ${column} »)`);
      return n;
    });
  switch (fn) {
    case 'count':
      return column === undefined ? rows.length : present.length;
    case 'count_distinct':
      return new Set(present.map((v) => JSON.stringify(v))).size;
    case 'sum':
      return numbers().reduce((s, x) => s + x, 0);
    case 'average': {
      const n = numbers();
      return n.length ? n.reduce((s, x) => s + x, 0) / n.length : null;
    }
    case 'min':
    case 'max': {
      if (!present.length) return null;
      return present.reduce((best, v) => {
        const c = compareValues(v, best);
        return c !== null && (fn === 'min' ? c < 0 : c > 0) ? v : best;
      });
    }
    case 'first':
      return values[0] ?? null;
    case 'last':
      return values[values.length - 1] ?? null;
    case 'join':
      return present.map(asText).join(', ');
  }
}

/** Applique les opérations, dans l'ordre. scope : portée de l'étape (entrées, étapes, valeurs retenues, boucles). */
export function transform(items: unknown, operations: readonly Operation[], as: string, scope: Scope, maxRows: number): unknown[] {
  if (items === null || items === undefined) return [];
  if (!Array.isArray(items)) throw new TransformError("La valeur traitée n'est pas une liste");
  if (items.length > maxRows) throw new TransformError(`Liste trop longue : ${items.length} lignes, ${maxRows} au plus`);
  let rows: unknown[] = items;

  operations.forEach((o, i) => {
    const label = `Opération ${i + 1} (${OP_LABEL[o.op]})`;
    const rowScope = (r: unknown, n: number): Scope => ({ ...scope, [as]: r, [`${as}_position`]: n + 1 });
    /** Erreur de calcul sur une ligne : le message dit laquelle. */
    const perRow = <T>(n: number, fn: () => T): T => {
      try {
        return fn();
      } catch (e) {
        if (e instanceof CalcError) throw new TransformError(`${label}, ligne ${n + 1} : ${e.message}`);
        throw e;
      }
    };
    const needRows = () => {
      const bad = rows.findIndex((r) => !isRow(r));
      if (bad >= 0) throw new TransformError(`${label} : la ligne ${bad + 1} n'a pas de colonnes (valeur « ${asText(rows[bad]).slice(0, 40)} »)`);
      return rows as Row[];
    };
    try {
      switch (o.op) {
        case 'filter':
          rows = rows.filter((r, n) => perRow(n, () => evaluateCondition(o.condition, rowScope(r, n))));
          break;
        case 'compute':
          rows = needRows().map((r, n) => perRow(n, () => {
            const sc = rowScope(r, n);
            const value = o.value ? resolveValue(o.value, sc) : (() => {
              const hit = o.cases!.find((c) => evaluateCondition(c.condition, sc));
              return hit ? resolveValue(hit.value, sc) : o.otherwise ? resolveValue(o.otherwise, sc) : null;
            })();
            const out = copy(r);
            setField(out, o.column, value);
            return out;
          }));
          break;
        case 'select':
          rows = needRows().map((r) => {
            const out: Row = {};
            for (const c of o.columns) setField(out, c, get(r, c));
            return out;
          });
          break;
        case 'remove':
          rows = needRows().map((r) => {
            const out = copy(r);
            for (const c of o.columns) delete out[c];
            return out;
          });
          break;
        case 'rename':
          rows = needRows().map((r) => {
            const out: Row = {};
            for (const [k, v] of Object.entries(r)) setField(out, o.columns.find((c) => c.from === k)?.to ?? k, v);
            return out;
          });
          break;
        case 'sort':
          rows = [...rows].sort((a, b) => {
            for (const { column, order } of o.by) {
              const va = get(a, column);
              const vb = get(b, column);
              // Les valeurs vides vont toujours à la fin, quel que soit l'ordre.
              if (isEmpty(va) || isEmpty(vb)) {
                if (isEmpty(va) && isEmpty(vb)) continue;
                return isEmpty(va) ? 1 : -1;
              }
              const c = compareValues(va, vb) ?? asText(va).localeCompare(asText(vb), 'fr', { numeric: true });
              if (c !== 0) return order === 'desc' ? -c : c;
            }
            return 0;
          });
          break;
        case 'group': {
          const groups = new Map<string, unknown[]>();
          for (const r of o.by.length ? needRows() : rows) {
            const key = JSON.stringify(o.by.map((c) => get(r, c)));
            const g = groups.get(key);
            if (g) g.push(r);
            else groups.set(key, [r]);
          }
          if (!o.by.length && !groups.size) groups.set('[]', []);
          rows = [...groups.values()].map((g) => {
            const out: Row = {};
            for (const c of o.by) setField(out, c, get(g[0], c));
            for (const a of o.aggregates) setField(out, a.as, aggregate(a.fn, g, a.column, label));
            return out;
          });
          break;
        }
        case 'distinct': {
          const seen = new Set<string>();
          rows = rows.filter((r) => {
            const key = JSON.stringify(o.columns.length ? o.columns.map((c) => get(r, c)) : r);
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
          });
          break;
        }
        case 'limit':
          rows = rows.slice(o.offset, o.offset + o.count);
          break;
      }
    } catch (e) {
      if (e instanceof TransformError) throw e;
      if (e instanceof CalcError) throw new TransformError(`${label} : ${e.message}`);
      throw e;
    }
  });
  return rows;
}
