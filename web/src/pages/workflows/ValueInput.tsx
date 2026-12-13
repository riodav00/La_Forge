import { useId } from 'react';
import { IconPlus, IconX } from '../../icons.tsx';
import { OP_LABEL, UNARY, lit, type Calculation, type Comparison, type Condition, type InputField, type RefOption, type Value } from './model.ts';

export interface ValueCtx {
  options: RefOption[];
  calcs: Calculation[];
}

const KIND_LABEL: Record<Value['kind'], string> = {
  literal: 'Valeur fixe',
  ref: 'Référence',
  template: 'Texte à trous',
  calc: 'Calcul',
  cases: 'Selon les cas',
};

/** Liste des références proposées (datalist partagée par les champs d'un même endroit). */
function RefList({ id, options }: { id: string; options: RefOption[] }) {
  return (
    <datalist id={id}>
      {options.map((o) => (
        <option key={o.path} value={o.path}>{`${o.group} — ${o.label}`}</option>
      ))}
    </datalist>
  );
}

function convert(v: Value, kind: Value['kind'], ctx: ValueCtx): Value {
  if (v.kind === kind) return v;
  const text = v.kind === 'literal' ? (v.value === null ? '' : String(v.value)) : v.kind === 'template' ? v.text : v.kind === 'ref' ? `{{${v.path}}}` : '';
  switch (kind) {
    case 'literal':
      return lit(v.kind === 'template' ? v.text : '');
    case 'template':
      return { kind: 'template', text };
    case 'ref':
      return { kind: 'ref', path: v.kind === 'calc' ? ctx.options[0]?.path ?? 'inputs' : ctx.options[0]?.path ?? 'inputs' };
    case 'calc':
      return { kind: 'calc', fn: 'concat', args: [v] };
    case 'cases':
      return { kind: 'cases', cases: [{ condition: { match: 'all', rules: [{ left: ctx.options[0] ? { kind: 'ref', path: ctx.options[0].path } : lit(''), op: 'not_empty' }] }, value: v }], otherwise: lit('') };
  }
}

/**
 * Saisie d'une valeur d'étape : valeur fixe, référence (pastille), texte à trous ou calcul.
 * field : type attendu par un paramètre de connecteur (nombre, oui/non, liste de choix).
 */
export function ValueInput({
  value,
  onChange,
  ctx,
  field,
  placeholder,
  kinds = ['literal', 'ref', 'template', 'calc', 'cases'],
  multiline,
}: {
  value: Value | undefined;
  onChange: (v: Value) => void;
  ctx: ValueCtx;
  field?: InputField;
  placeholder?: string;
  kinds?: Value['kind'][];
  multiline?: boolean;
}) {
  const listId = useId();
  const v: Value = value ?? lit('');
  return (
    <div className={`valeur valeur-${v.kind}`}>
      <select className="valeur-sorte" value={v.kind} onChange={(e) => onChange(convert(v, e.target.value as Value['kind'], ctx))} aria-label="Sorte de valeur" title="Sorte de valeur">
        {kinds.map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
      </select>
      <div className="valeur-saisie">
        {v.kind === 'literal' && <LiteralInput value={v.value} onChange={(x) => onChange(lit(x))} field={field} placeholder={placeholder} multiline={multiline} />}
        {v.kind === 'ref' && (
          <>
            <input className="pastille-ref" type="text" list={listId} value={v.path} spellCheck={false} onChange={(e) => onChange({ kind: 'ref', path: e.target.value })} placeholder="steps.etape.champ" />
            <RefList id={listId} options={ctx.options} />
          </>
        )}
        {v.kind === 'template' && (
          <>
            {multiline ? (
              <textarea rows={3} value={v.text} onChange={(e) => onChange({ kind: 'template', text: e.target.value })} placeholder="Bonjour {{inputs.nom}}" />
            ) : (
              <input type="text" value={v.text} onChange={(e) => onChange({ kind: 'template', text: e.target.value })} placeholder="rapport-{{steps.etape.name}}.csv" />
            )}
            <select
              className="inserer"
              value=""
              onChange={(e) => e.target.value && onChange({ kind: 'template', text: `${v.text}{{${e.target.value}}}` })}
              aria-label="Insérer une référence"
            >
              <option value="">+ insérer…</option>
              {ctx.options.map((o) => <option key={o.path} value={o.path}>{o.path} — {o.label}</option>)}
            </select>
          </>
        )}
        {v.kind === 'calc' && <CalcInput value={v} onChange={onChange} ctx={ctx} />}
        {v.kind === 'cases' && <CasesInput value={v} onChange={onChange} ctx={ctx} />}
      </div>
    </div>
  );
}

function LiteralInput({
  value,
  onChange,
  field,
  placeholder,
  multiline,
}: {
  value: string | number | boolean | null;
  onChange: (v: string | number | boolean | null) => void;
  field?: InputField;
  placeholder?: string;
  multiline?: boolean;
}) {
  if (field?.type === 'boolean')
    return (
      <select value={value === true ? 'oui' : value === false ? 'non' : ''} onChange={(e) => onChange(e.target.value === '' ? null : e.target.value === 'oui')}>
        <option value="">—</option>
        <option value="oui">Oui</option>
        <option value="non">Non</option>
      </select>
    );
  if (field?.enum)
    return (
      <select value={value === null ? '' : String(value)} onChange={(e) => onChange(e.target.value === '' ? null : field.enum!.find((x) => String(x) === e.target.value) ?? e.target.value)}>
        <option value="">—</option>
        {field.enum.map((x) => <option key={String(x)} value={String(x)}>{String(x)}</option>)}
      </select>
    );
  if (field && (field.type === 'integer' || field.type === 'number'))
    return (
      <input
        type="number"
        value={value === null || value === '' ? '' : String(value)}
        min={field.min}
        max={field.max}
        step={field.type === 'integer' ? 1 : 'any'}
        onChange={(e) => onChange(e.target.value === '' ? null : Number(e.target.value))}
      />
    );
  const text = value === null ? '' : String(value);
  return multiline ? (
    <textarea rows={3} value={text} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />
  ) : (
    <input type="text" value={text} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />
  );
}

const GROUP_LABEL: Record<Calculation['group'], string> = { nombre: 'Nombres', texte: 'Texte', date: 'Dates', liste: 'Listes', autre: 'Autres' };

function CalcInput({ value, onChange, ctx }: { value: Extract<Value, { kind: 'calc' }>; onChange: (v: Value) => void; ctx: ValueCtx }) {
  const def = ctx.calcs.find((c) => c.fn === value.fn);
  const setFn = (fn: string) => {
    const d = ctx.calcs.find((c) => c.fn === fn)!;
    const args = value.args.slice(0, d.max);
    while (args.length < d.min) args.push(lit(''));
    onChange({ kind: 'calc', fn, args });
  };
  const setArg = (i: number, a: Value) => onChange({ ...value, args: value.args.map((x, j) => (j === i ? a : x)) });
  const groups = [...new Set(ctx.calcs.map((c) => c.group))];
  const argLabel = (i: number) => def?.args[Math.min(i, def.args.length - 1)]?.replace('…', '') ?? `valeur ${i + 1}`;
  return (
    <div className="calcul">
      <select value={value.fn} onChange={(e) => setFn(e.target.value)} aria-label="Calcul">
        {groups.map((g) => (
          <optgroup key={g} label={GROUP_LABEL[g]}>
            {ctx.calcs.filter((c) => c.group === g).map((c) => <option key={c.fn} value={c.fn}>{c.label}</option>)}
          </optgroup>
        ))}
      </select>
      {value.args.map((a, i) => (
        <div className="calcul-arg" key={i}>
          <span className="aide">{argLabel(i)}</span>
          <ValueInput value={a} onChange={(x) => setArg(i, x)} ctx={ctx} />
          {def && value.args.length > def.min && (
            <button type="button" className="btn lien" title="Retirer cette valeur" onClick={() => onChange({ ...value, args: value.args.filter((_, j) => j !== i) })}>
              <IconX />
            </button>
          )}
        </div>
      ))}
      {def && value.args.length < def.max && (
        <button type="button" className="btn lien" onClick={() => onChange({ ...value, args: [...value.args, lit('')] })}>
          <IconPlus /> valeur
        </button>
      )}
    </div>
  );
}

/** Selon les cas : la valeur du premier cas dont la condition est vraie, sinon la valeur « sinon ». */
function CasesInput({ value, onChange, ctx }: { value: Extract<Value, { kind: 'cases' }>; onChange: (v: Value) => void; ctx: ValueCtx }) {
  const setCase = (k: number, patch: Partial<(typeof value.cases)[number]>) => onChange({ ...value, cases: value.cases.map((c, j) => (j === k ? { ...c, ...patch } : c)) });
  return (
    <div className="calcul">
      {value.cases.map((c, k) => (
        <div className="cas" key={k}>
          <span className="aide">{k ? 'Sinon, si' : 'Si'}</span>
          <ConditionInput value={c.condition} onChange={(condition) => setCase(k, { condition })} ctx={ctx} />
          <span className="aide">alors</span>
          <ValueInput value={c.value} onChange={(v) => setCase(k, { value: v })} ctx={ctx} />
          {value.cases.length > 1 && (
            <button type="button" className="btn lien" onClick={() => onChange({ ...value, cases: value.cases.filter((_, j) => j !== k) })}>
              <IconX /> retirer ce cas
            </button>
          )}
        </div>
      ))}
      {value.cases.length < 20 && (
        <button type="button" className="btn lien" onClick={() => onChange({ ...value, cases: [...value.cases, { condition: value.cases[0].condition, value: lit('') }] })}>
          <IconPlus /> cas
        </button>
      )}
      <div className="cas">
        <span className="aide">Sinon</span>
        <ValueInput value={value.otherwise} onChange={(otherwise) => onChange({ ...value, otherwise })} ctx={ctx} />
      </div>
    </div>
  );
}

export function ConditionInput({ value, onChange, ctx }: { value: Condition; onChange: (c: Condition) => void; ctx: ValueCtx }) {
  const setRule = (i: number, patch: Partial<Condition['rules'][number]>) =>
    onChange({ ...value, rules: value.rules.map((r, j) => (j === i ? { ...r, ...patch } : r)) });
  return (
    <div className="condition">
      {value.rules.length > 1 && (
        <select value={value.match} onChange={(e) => onChange({ ...value, match: e.target.value as Condition['match'] })}>
          <option value="all">Toutes les règles</option>
          <option value="any">L’une des règles</option>
        </select>
      )}
      {value.rules.map((r, i) => (
        <div className="regle" key={i}>
          <ValueInput value={r.left} onChange={(left) => setRule(i, { left })} ctx={ctx} />
          <div className="regle-op">
            <select
              value={r.op}
              onChange={(e) => {
                const op = e.target.value as Comparison;
                setRule(i, UNARY.includes(op) ? { op, right: undefined } : { op, right: r.right ?? lit('') });
              }}
            >
              {(Object.keys(OP_LABEL) as Comparison[]).map((o) => <option key={o} value={o}>{OP_LABEL[o]}</option>)}
            </select>
            {value.rules.length > 1 && (
              <button type="button" className="btn lien" title="Retirer la règle" onClick={() => onChange({ ...value, rules: value.rules.filter((_, j) => j !== i) })}>
                <IconX />
              </button>
            )}
          </div>
          {!UNARY.includes(r.op) && <ValueInput value={r.right} onChange={(right) => setRule(i, { right })} ctx={ctx} />}
        </div>
      ))}
      {value.rules.length < 10 && (
        <button type="button" className="btn lien" onClick={() => onChange({ ...value, rules: [...value.rules, { left: value.rules[0]?.left ?? lit(''), op: 'eq', right: lit('') }] })}>
          <IconPlus /> règle
        </button>
      )}
    </div>
  );
}
