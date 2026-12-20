/**
 * Calculs des workflows (ADR-002) : une liste FERMÉE de fonctions, décrites en données ({ fn, args }), jamais
 * de texte interprété. Pas de boucle, pas d'accès à quoi que ce soit hors des valeurs reçues : le même calcul
 * donne toujours le même résultat (seules today et now dépendent de l'horloge).
 *
 * Nombres à la française acceptés partout (« 1 234,56 », « 12,5 % » non : le signe % n'est pas un nombre).
 * Dates : texte ISO (« 2026-03-31 », « 2026-03-31T08:00:00 ») ou « 31/03/2026 ».
 *
 * Ce fichier n'importe rien : l'exécuteur, dans son processus séparé, le charge seul.
 */

export function asText(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : '';
  if (typeof v === 'boolean') return String(v);
  return JSON.stringify(v);
}

/** Nombre lu dans une valeur (« 1 234,56 » → 1234.56) ; null si ce n'en est pas un. */
export function toNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v !== 'string') return null;
  let s = v.trim().replace(/[\s  ]/g, '');
  if (!s || !/^[+-]?[\d.,]+(e[+-]?\d+)?$/i.test(s)) return null;
  const comma = s.lastIndexOf(',');
  const dot = s.lastIndexOf('.');
  if (comma >= 0 && dot >= 0) s = comma > dot ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '');
  else if (comma >= 0) s = (s.match(/,/g)!.length > 1 ? s.replace(/,/g, '') : s.replace(',', '.'));
  else if ((s.match(/\./g) ?? []).length > 1) s = s.replace(/\./g, '');
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

const pad = (n: number, w = 2) => String(n).padStart(w, '0');

/** Date lue dans une valeur (en heure locale pour les dates sans heure) ; null si ce n'en est pas une. */
export function toDate(v: unknown): Date | null {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
  if (typeof v !== 'string') return null;
  const s = v.trim();
  let m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (m) {
    const d = new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]), Number(m[4] ?? 0), Number(m[5] ?? 0), Number(m[6] ?? 0));
    return d.getDate() === Number(m[1]) ? d : null;
  }
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) {
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return d.getDate() === Number(m[3]) ? d : null;
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s)) {
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

/** Date au format demandé : AAAA, MM, JJ, HH, mm, ss (ex. "JJ/MM/AAAA"). */
export function formatDate(d: Date, pattern = 'AAAA-MM-JJ'): string {
  return pattern.replace(/AAAA|YYYY|MM|JJ|DD|HH|mm|ss/g, (t) => {
    switch (t) {
      case 'AAAA':
      case 'YYYY':
        return String(d.getFullYear());
      case 'MM':
        return pad(d.getMonth() + 1);
      case 'JJ':
      case 'DD':
        return pad(d.getDate());
      case 'HH':
        return pad(d.getHours());
      case 'mm':
        return pad(d.getMinutes());
      default:
        return pad(d.getSeconds());
    }
  });
}

const isoDay = (d: Date) => formatDate(d, 'AAAA-MM-JJ');

export class CalcError extends Error {}

const num = (fn: string, v: unknown, pos: number): number => {
  const n = toNumber(v);
  if (n === null) throw new CalcError(`${CALC[fn as CalcName].label} : la valeur ${pos} (« ${asText(v).slice(0, 40)} ») n'est pas un nombre`);
  return n;
};
const date = (fn: string, v: unknown, pos: number): Date => {
  const d = toDate(v);
  if (!d) throw new CalcError(`${CALC[fn as CalcName].label} : la valeur ${pos} (« ${asText(v).slice(0, 40)} ») n'est pas une date`);
  return d;
};
const list = (fn: string, v: unknown): unknown[] => {
  if (v === null || v === undefined) return [];
  if (!Array.isArray(v)) throw new CalcError(`${CALC[fn as CalcName].label} : une liste est attendue`);
  return v;
};
const round = (n: number, decimals: number) => {
  const f = 10 ** decimals;
  return Math.round((n + Number.EPSILON * Math.sign(n)) * f) / f;
};
const isEmpty = (v: unknown) => v === null || v === undefined || v === '' || (Array.isArray(v) && v.length === 0);
/** Valeur d'une colonne d'une ligne (ou la ligne elle-même si aucune colonne n'est donnée). */
export function field(row: unknown, column: unknown): unknown {
  if (column === null || column === undefined || column === '') return row;
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const key = asText(column);
  return Object.prototype.hasOwnProperty.call(row, key) ? (row as Record<string, unknown>)[key] : null;
}
const numbersOf = (fn: string, v: unknown, column: unknown) =>
  list(fn, v)
    .map((r) => field(r, column))
    .filter((x) => !isEmpty(x))
    .map((x, i) => num(fn, x, i + 1));

const MAX_TEXT = 100_000;
const text = (s: string) => {
  if (s.length > MAX_TEXT) throw new CalcError(`Texte trop long (plus de ${MAX_TEXT} caractères)`);
  return s;
};

/**
 * Texte JSON → valeur (objet, liste, nombre…), lisible ensuite par ses champs (vars.facture.fournisseur). Une valeur
 * qui n'est pas un texte est rendue telle quelle (déjà lue) ; un texte vide donne « vide ». Données seulement : le
 * texte n'est jamais exécuté.
 */
function parseJson(v: unknown): unknown {
  if (typeof v !== 'string') return v ?? null;
  const s = v.trim();
  if (!s) return null;
  if (s.length > MAX_TEXT) throw new CalcError(`Lire du JSON : texte trop long (plus de ${MAX_TEXT} caractères)`);
  try {
    return JSON.parse(s) as unknown;
  } catch {
    throw new CalcError(`Lire du JSON : « ${s.slice(0, 40)} » n'est pas du JSON`);
  }
}

interface CalcDef {
  /** Nom affiché dans l'éditeur et le résumé. */
  label: string;
  group: 'nombre' | 'texte' | 'date' | 'liste' | 'autre';
  min: number;
  max: number;
  /** Rôle de chaque valeur, pour l'éditeur et les messages. */
  args: string[];
  run: (a: unknown[], fn: string) => unknown;
}

/** Les fonctions de calcul, et elles seules. */
export const CALC = {
  // ---- Nombres
  add: { label: 'Additionner', group: 'nombre', min: 2, max: 10, args: ['nombre', 'nombre…'], run: (a, f) => a.reduce<number>((s, x, i) => s + num(f, x, i + 1), 0) },
  subtract: { label: 'Soustraire', group: 'nombre', min: 2, max: 2, args: ['nombre', 'à retirer'], run: (a, f) => num(f, a[0], 1) - num(f, a[1], 2) },
  multiply: { label: 'Multiplier', group: 'nombre', min: 2, max: 10, args: ['nombre', 'nombre…'], run: (a, f) => a.reduce<number>((s, x, i) => s * num(f, x, i + 1), 1) },
  divide: {
    label: 'Diviser',
    group: 'nombre',
    min: 2,
    max: 2,
    args: ['nombre', 'diviseur'],
    run: (a, f) => {
      const d = num(f, a[1], 2);
      if (d === 0) throw new CalcError('Diviser : division par zéro');
      return num(f, a[0], 1) / d;
    },
  },
  round: { label: 'Arrondir', group: 'nombre', min: 1, max: 2, args: ['nombre', 'décimales (0 par défaut)'], run: (a, f) => round(num(f, a[0], 1), a[1] === undefined ? 0 : Math.max(0, Math.min(10, Math.trunc(num(f, a[1], 2))))) },
  abs: { label: 'Valeur absolue', group: 'nombre', min: 1, max: 1, args: ['nombre'], run: (a, f) => Math.abs(num(f, a[0], 1)) },
  min: { label: 'Plus petit de', group: 'nombre', min: 1, max: 10, args: ['nombre', 'nombre…'], run: (a, f) => Math.min(...a.map((x, i) => num(f, x, i + 1))) },
  max: { label: 'Plus grand de', group: 'nombre', min: 1, max: 10, args: ['nombre', 'nombre…'], run: (a, f) => Math.max(...a.map((x, i) => num(f, x, i + 1))) },
  number: { label: 'En nombre', group: 'nombre', min: 1, max: 1, args: ['texte'], run: (a) => toNumber(a[0]) },
  format_number: {
    label: 'Nombre écrit',
    group: 'nombre',
    min: 1,
    max: 2,
    args: ['nombre', 'décimales (2 par défaut)'],
    run: (a, f) => {
      const d = a[1] === undefined ? 2 : Math.max(0, Math.min(10, Math.trunc(num(f, a[1], 2))));
      return num(f, a[0], 1).toLocaleString('fr-FR', { minimumFractionDigits: d, maximumFractionDigits: d }).replace(/ | /g, ' ');
    },
  },
  // ---- Texte
  concat: { label: 'Assembler', group: 'texte', min: 1, max: 10, args: ['texte', 'texte…'], run: (a) => text(a.map(asText).join('')) },
  upper: { label: 'En majuscules', group: 'texte', min: 1, max: 1, args: ['texte'], run: (a) => asText(a[0]).toLocaleUpperCase('fr') },
  lower: { label: 'En minuscules', group: 'texte', min: 1, max: 1, args: ['texte'], run: (a) => asText(a[0]).toLocaleLowerCase('fr') },
  trim: { label: 'Sans espaces autour', group: 'texte', min: 1, max: 1, args: ['texte'], run: (a) => asText(a[0]).trim() },
  replace: {
    label: 'Remplacer',
    group: 'texte',
    min: 3,
    max: 3,
    args: ['texte', 'à chercher', 'remplacement'],
    run: (a) => {
      const search = asText(a[1]);
      return search ? text(asText(a[0]).split(search).join(asText(a[2]))) : asText(a[0]);
    },
  },
  substring: {
    label: 'Extraire',
    group: 'texte',
    min: 2,
    max: 3,
    args: ['texte', 'à partir du caractère (1 = premier)', 'nombre de caractères'],
    run: (a, f) => {
      const s = asText(a[0]);
      const start = Math.max(1, Math.trunc(num(f, a[1], 2)));
      const len = a[2] === undefined ? undefined : Math.max(0, Math.trunc(num(f, a[2], 3)));
      return [...s].slice(start - 1, len === undefined ? undefined : start - 1 + len).join('');
    },
  },
  pad_start: {
    label: 'Compléter à gauche',
    group: 'texte',
    min: 2,
    max: 3,
    args: ['texte', 'longueur', 'caractère (« 0 » par défaut)'],
    run: (a, f) => asText(a[0]).padStart(Math.min(1000, Math.trunc(num(f, a[1], 2))), asText(a[2] ?? '0') || '0'),
  },
  split: { label: 'Découper', group: 'texte', min: 2, max: 2, args: ['texte', 'séparateur'], run: (a) => (asText(a[1]) ? asText(a[0]).split(asText(a[1])) : [asText(a[0])]) },
  length: { label: 'Longueur', group: 'texte', min: 1, max: 1, args: ['texte ou liste'], run: (a) => (Array.isArray(a[0]) ? a[0].length : [...asText(a[0])].length) },
  // ---- Dates
  today: { label: "Aujourd'hui", group: 'date', min: 0, max: 0, args: [], run: () => isoDay(new Date()) },
  now: { label: 'Maintenant', group: 'date', min: 0, max: 0, args: [], run: () => formatDate(new Date(), 'AAAA-MM-JJTHH:mm:ss') },
  format_date: { label: 'Date écrite', group: 'date', min: 2, max: 2, args: ['date', 'format (ex. JJ/MM/AAAA)'], run: (a, f) => formatDate(date(f, a[0], 1), asText(a[1]).slice(0, 40)) },
  add_days: {
    label: 'Ajouter des jours',
    group: 'date',
    min: 2,
    max: 2,
    args: ['date', 'jours (négatif : retirer)'],
    run: (a, f) => {
      const d = new Date(date(f, a[0], 1));
      d.setDate(d.getDate() + Math.trunc(num(f, a[1], 2)));
      return isoDay(d);
    },
  },
  add_months: {
    label: 'Ajouter des mois',
    group: 'date',
    min: 2,
    max: 2,
    args: ['date', 'mois (négatif : retirer)'],
    run: (a, f) => {
      const src = date(f, a[0], 1);
      const d = new Date(src.getFullYear(), src.getMonth() + Math.trunc(num(f, a[1], 2)), 1);
      d.setDate(Math.min(src.getDate(), new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate())); // 31 janvier + 1 mois = 28 ou 29 février
      return isoDay(d);
    },
  },
  days_between: {
    label: 'Jours entre',
    group: 'date',
    min: 2,
    max: 2,
    args: ['date de début', 'date de fin'],
    run: (a, f) => {
      const d1 = date(f, a[0], 1);
      const d2 = date(f, a[1], 2);
      return Math.round((Date.UTC(d2.getFullYear(), d2.getMonth(), d2.getDate()) - Date.UTC(d1.getFullYear(), d1.getMonth(), d1.getDate())) / 86_400_000);
    },
  },
  // ---- Listes
  count: { label: 'Nombre d’éléments', group: 'liste', min: 1, max: 1, args: ['liste'], run: (a, f) => list(f, a[0]).length },
  sum: { label: 'Somme', group: 'liste', min: 1, max: 2, args: ['liste', 'colonne (facultatif)'], run: (a, f) => numbersOf(f, a[0], a[1]).reduce((s, x) => s + x, 0) },
  average: {
    label: 'Moyenne',
    group: 'liste',
    min: 1,
    max: 2,
    args: ['liste', 'colonne (facultatif)'],
    run: (a, f) => {
      const n = numbersOf(f, a[0], a[1]);
      return n.length ? n.reduce((s, x) => s + x, 0) / n.length : null;
    },
  },
  join: { label: 'Joindre', group: 'liste', min: 1, max: 3, args: ['liste', 'séparateur (« , » par défaut)', 'colonne (facultatif)'], run: (a, f) => text(list(f, a[0]).map((r) => asText(field(r, a[2]))).join(a[1] === undefined ? ', ' : asText(a[1]))) },
  pick: { label: 'Colonne de chaque élément', group: 'liste', min: 2, max: 2, args: ['liste', 'colonne'], run: (a, f) => list(f, a[0]).map((r) => field(r, a[1])) },
  chunk: {
    label: 'Découper en paquets',
    group: 'liste',
    min: 2,
    max: 2,
    args: ['liste', 'taille d’un paquet'],
    run: (a, f) => {
      const items = list(f, a[0]);
      const size = Math.trunc(num(f, a[1], 2));
      if (size < 1 || size > 10_000) throw new CalcError(`Découper en paquets : la taille d'un paquet va de 1 à 10 000`);
      const out: unknown[][] = [];
      for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
      return out;
    },
  },
  // ---- Autres
  field: { label: 'Valeur de la colonne', group: 'autre', min: 2, max: 2, args: ['ligne', 'nom de colonne'], run: (a) => field(a[0], a[1]) },
  if_empty: { label: 'Première valeur non vide', group: 'autre', min: 2, max: 10, args: ['valeur', 'sinon…'], run: (a) => a.find((x) => !isEmpty(x)) ?? null },
  text: { label: 'En texte', group: 'autre', min: 1, max: 1, args: ['valeur'], run: (a) => asText(a[0]) },
  parse_json: { label: 'Lire du JSON', group: 'autre', min: 1, max: 1, args: ['texte JSON'], run: (a) => parseJson(a[0]) },
} satisfies Record<string, CalcDef>;

export type CalcName = keyof typeof CALC;
export const CALC_NAMES = Object.keys(CALC) as [CalcName, ...CalcName[]];

export function runCalc(fn: CalcName, args: unknown[]): unknown {
  const def: CalcDef = CALC[fn];
  if (!def) throw new CalcError(`Calcul « ${fn} » inconnu`);
  if (args.length < def.min || args.length > def.max) throw new CalcError(`${def.label} : ${arity(def)} attendue(s)`);
  const out = def.run(args, fn);
  return typeof out === 'number' && !Number.isFinite(out) ? null : out;
}

export function arity(def: Pick<CalcDef, 'min' | 'max'>): string {
  return def.min === def.max ? `${def.min} valeur${def.min > 1 ? 's' : ''}` : `${def.min} à ${def.max} valeurs`;
}

// ------------------------------------------------------------------ Comparaisons

/** Comparaison de deux valeurs : nombres (à la française compris), puis dates, puis texte ; null si incomparables. */
export function compareValues(a: unknown, b: unknown): number | null {
  if (typeof a === 'boolean' || typeof b === 'boolean') return a === b ? 0 : null;
  const na = toNumber(a);
  const nb = toNumber(b);
  if (na !== null && nb !== null) return na - nb;
  const da = typeof a === 'string' && /^\d{4}-\d{2}-\d{2}|^\d{1,2}\/\d{1,2}\/\d{4}/.test(a) ? toDate(a) : null;
  const db = typeof b === 'string' && /^\d{4}-\d{2}-\d{2}|^\d{1,2}\/\d{1,2}\/\d{4}/.test(b) ? toDate(b) : null;
  if (da && db) return da.getTime() - db.getTime();
  if (typeof a === 'string' && typeof b === 'string') return a.localeCompare(b, 'fr', { numeric: true });
  return null;
}
