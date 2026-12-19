/**
 * Forme du résultat structuré d'un agent (même format que server/src/studio/spec.ts) : champs simples, objets et
 * listes d'objets, sur un seul niveau d'imbrication. Éditeur de la fiche, description en mots, affichage d'un résultat.
 */

export type ScalarType = 'string' | 'number' | 'boolean' | 'string[]';
export type ObjectShape = Record<string, ScalarType>;
export type FieldType = ScalarType | ObjectShape | [ObjectShape];
export type OutputShape = Record<string, FieldType>;

const SCALAR_LABEL: Record<ScalarType, string> = { string: 'texte', number: 'nombre', boolean: 'oui / non', 'string[]': 'liste de textes' };
type Kind = ScalarType | 'object' | 'list';
const KIND_LABEL: Record<Kind, string> = { ...SCALAR_LABEL, object: 'objet (plusieurs champs)', list: 'liste d’objets (lignes)' };

const kindOf = (t: FieldType): Kind => (typeof t === 'string' ? t : Array.isArray(t) ? 'list' : 'object');
const subOf = (t: FieldType): ObjectShape | null => (typeof t === 'string' ? null : Array.isArray(t) ? t[0] : t);
const cleanName = (raw: string) => raw.replace(/[^A-Za-z0-9_]/g, '').slice(0, 41);

/** « tva (liste de { taux (nombre), montant (nombre) }) ». */
export function shapeText(shape: OutputShape): string {
  const obj = (o: ObjectShape) => `{ ${Object.entries(o).map(([k, t]) => `${k} (${SCALAR_LABEL[t]})`).join(', ')} }`;
  return Object.entries(shape)
    .map(([k, t]) => `${k} (${typeof t === 'string' ? SCALAR_LABEL[t] : Array.isArray(t) ? `liste de ${obj(t[0])}` : `objet ${obj(t)}`})`)
    .join(', ');
}

/** Liste de champs nom → type, éditable (renommer, changer de type, retirer, ajouter). */
function FieldList<T>({
  entries,
  onChange,
  kinds,
  typeOf,
  make,
  render,
  addLabel,
}: {
  entries: [string, T][];
  onChange: (next: [string, T][]) => void;
  kinds: Kind[];
  typeOf: (t: T) => Kind;
  make: (k: Kind, previous: T) => T;
  render?: (name: string, t: T, set: (t: T) => void) => React.ReactNode;
  addLabel: string;
}) {
  return (
    <>
      {entries.map(([name, t], k) => (
        <div key={k}>
          <div className="studio-ligne">
            <input
              type="text"
              className="mono"
              value={name}
              aria-label="Nom du champ"
              onChange={(e) => onChange(entries.map(([n, x], j) => (j === k ? [cleanName(e.target.value), x] : [n, x])))}
            />
            <select value={typeOf(t)} aria-label="Type du champ" onChange={(e) => onChange(entries.map(([n, x], j) => (j === k ? [n, make(e.target.value as Kind, x)] : [n, x])))}>
              {kinds.map((kd) => (
                <option key={kd} value={kd}>
                  {KIND_LABEL[kd]}
                </option>
              ))}
            </select>
            <button type="button" className="btn secondaire petit" onClick={() => onChange(entries.filter((_, j) => j !== k))}>
              Retirer
            </button>
          </div>
          {render?.(name, t, (x) => onChange(entries.map(([n, y], j) => (j === k ? [n, x] : [n, y]))))}
        </div>
      ))}
      <button
        type="button"
        className="btn secondaire petit"
        onClick={() => {
          let i = entries.length + 1;
          while (entries.some(([n]) => n === `champ${i}`)) i++;
          onChange([...entries, [`champ${i}`, make('string', undefined as T)]]);
        }}
      >
        {addLabel}
      </button>
    </>
  );
}

/** Éditeur de la forme : un objet ou une liste d'objets ouvre ses sous-champs (types simples). */
export function ShapeEditor({ shape, onChange }: { shape: OutputShape; onChange: (s: OutputShape) => void }) {
  const make = (k: Kind, previous: FieldType | undefined): FieldType => {
    const sub = previous ? subOf(previous) : null;
    if (k === 'object') return sub ?? { valeur: 'string' };
    if (k === 'list') return [sub ?? { valeur: 'string' }];
    return k;
  };
  return (
    <FieldList<FieldType>
      entries={Object.entries(shape)}
      onChange={(next) => onChange(Object.fromEntries(next))}
      kinds={['string', 'number', 'boolean', 'string[]', 'object', 'list']}
      typeOf={kindOf}
      make={make}
      addLabel="Ajouter un champ"
      render={(name, t, set) => {
        const sub = subOf(t);
        if (!sub) return null;
        return (
          <div className="studio-sous-champs">
            <span className="aide">
              {Array.isArray(t) ? `Champs de chaque élément de « ${name} »` : `Champs de « ${name} »`} (lus ensuite par {Array.isArray(t) ? `${name}.0.champ` : `${name}.champ`})
            </span>
            <FieldList<ScalarType>
              entries={Object.entries(sub)}
              onChange={(next) => {
                const o = Object.fromEntries(next) as ObjectShape;
                if (!Object.keys(o).length) return;
                set(Array.isArray(t) ? [o] : o);
              }}
              kinds={['string', 'number', 'boolean', 'string[]']}
              typeOf={(x) => x}
              make={(k) => k as ScalarType}
              addLabel="Ajouter un sous-champ"
            />
          </div>
        );
      }}
    />
  );
}

/** Valeur d'un champ du résultat, lisible : liste d'objets en tableau, objet en paires. */
export function ResultValue({ value }: { value: unknown }) {
  if (Array.isArray(value) && value.length && value.every((x) => x && typeof x === 'object' && !Array.isArray(x))) {
    const cols = [...new Set(value.flatMap((x) => Object.keys(x as object)))];
    return (
      <table className="tableau-resultat imbrique">
        <thead>
          <tr>{cols.map((c) => <th key={c}>{c}</th>)}</tr>
        </thead>
        <tbody>
          {value.map((row, i) => (
            <tr key={i}>{cols.map((c) => <td key={c}>{show((row as Record<string, unknown>)[c])}</td>)}</tr>
          ))}
        </tbody>
      </table>
    );
  }
  if (value && typeof value === 'object' && !Array.isArray(value))
    return (
      <span>
        {Object.entries(value).map(([k, v], i) => (
          <span key={k}>
            {i > 0 && ' · '}
            <strong>{k}</strong> : {show(v)}
          </span>
        ))}
      </span>
    );
  return <>{show(value)}</>;
}

function show(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (Array.isArray(v)) return v.map((x) => (typeof x === 'object' ? JSON.stringify(x) : String(x))).join(', ');
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}
