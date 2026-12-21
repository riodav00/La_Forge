import { createContext, useContext, useId } from 'react';
import { FolderBinding, type Binding, type RootOption } from './PlanSettings.tsx';
import { IconPlus, IconX } from '../../icons.tsx';
import { ConditionInput, ValueInput, type ValueCtx } from './ValueInput.tsx';
import { connectorTitle } from './ConnectorPalette.tsx';
import {
  AGGREGATE_LABEL,
  agentResultKind,
  type AgentResultKind,
  FORMAT_LABEL,
  OPERATION_LABEL,
  RECOVERABLE,
  lit,
  ref,
  type Aggregate,
  type OnError,
  type Catalog,
  type CatalogStore,
  type FileFormat,
  type Location,
  type Operation,
  type Plan,
  type Step,
  type StepOf,
  type Value,
} from './model.ts';

interface FormProps<T extends Step> {
  step: T;
  plan: Plan;
  catalog: Catalog;
  ctx: ValueCtx;
  /** Contexte des opérations d'un traitement (la ligne en cours est connue). */
  rowCtx?: ValueCtx;
  /** Colonnes connues de la liste traitée (exécution passée). */
  columns?: string[];
  /** Boucle : références visibles à la fin d'un passage (colonnes récupérées). */
  loopEndCtx?: ValueCtx;
  onChange: (s: Step) => void;
}

const Field = ({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) => (
  <div className="champ">
    <span>{label}</span>
    {children}
    {hint && <span className="indication aide">{hint}</span>}
  </div>
);

/** Dossiers réels : de quoi relier, depuis une carte, l'emplacement choisi à un dossier ouvert par l'administration. */
export interface Places {
  workflowId: string;
  bindings: Binding[];
  roots: RootOption[];
  /** Emplacements enregistrés (seuls ceux-là peuvent être reliés). */
  saved: string[];
  onBound: () => void;
  /** Ouvre l'onglet Réglages (créer, renommer un emplacement). */
  openSettings?: () => void;
}
export const PlacesContext = createContext<Places | null>(null);

function LocationSelect({ plan, value, onChange, need }: { plan: Plan; value: string; onChange: (id: string) => void; need: 'read' | 'write' | 'read_write' }) {
  const places = useContext(PlacesContext);
  const fits = (l: Location) => (need === 'read' ? l.access !== 'write' : need === 'write' ? l.access !== 'read' : l.access === 'read_write');
  const location = plan.locations.find((l) => l.id === value);
  return (
    <>
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        {!location && <option value={value}>{value} (non déclaré)</option>}
        {plan.locations.map((l) => (
          <option key={l.id} value={l.id} disabled={!fits(l)}>
            {l.label}{fits(l) ? '' : ' (droits insuffisants)'}
          </option>
        ))}
      </select>
      {location && places && (
        places.saved.includes(location.id) ? (
          <FolderBinding
            key={location.id}
            location={location}
            binding={places.bindings.find((b) => b.location.id === location.id) ?? null}
            roots={places.roots}
            workflowId={places.workflowId}
            onBound={places.onBound}
          />
        ) : (
          <span className="aide">Enregistrez le workflow pour relier cet emplacement à un dossier.</span>
        )
      )}
      {places?.openSettings && (
        <button type="button" className="btn lien petit lien-reglages" onClick={places.openSettings}>
          Créer ou renommer un emplacement (Réglages)
        </button>
      )}
    </>
  );
}

const READ_FORMATS: FileFormat[] = ['text', 'json', 'csv', 'excel', 'pdf'];

/** Formulaire du volet latéral pour l'étape choisie. */
export function StepForm(p: FormProps<Step>) {
  const { step, onChange, ctx } = p;
  const common = (
    <Field label="Titre de la carte" hint={`Identifiant : ${step.id} (sert dans les références steps.${step.id}…)`}>
      <input type="text" value={step.title ?? ''} maxLength={120} placeholder="(titre automatique)" onChange={(e) => onChange({ ...step, title: e.target.value || undefined })} />
    </Field>
  );
  let body: React.ReactNode = null;
  switch (step.type) {
    case 'connector':
      body = <ConnectorForm {...(p as FormProps<StepOf<'connector'>>)} />;
      break;
    case 'for_each':
      body = (
        <>
          <Field label="Liste parcourue" hint="Une référence vers une liste : fichiers listés, lignes lues, résultats d’un connecteur…">
            <ValueInput value={step.items} onChange={(items) => onChange({ ...step, items })} ctx={ctx} kinds={['ref', 'calc']} />
          </Field>
          <Field label="Nom de l’élément" hint={`Dans la boucle : ${step.as}, ${step.as}.champ, ${step.as}_position`}>
            <input type="text" value={step.as} pattern="[a-z][a-z0-9_]{0,31}" onChange={(e) => onChange({ ...step, as: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 32) || 'element' })} />
          </Field>
          <label className="interrupteur">
            <input
              type="checkbox"
              checked={Boolean(step.collect)}
              onChange={(e) => onChange({ ...step, collect: e.target.checked ? { item: true, columns: {} } : undefined })}
            />{' '}
            Récupérer une ligne par passage
          </label>
          {step.collect && (
            <div className="bloc-reglage">
              <label className="interrupteur">
                <input type="checkbox" checked={step.collect.item} onChange={(e) => onChange({ ...step, collect: { ...step.collect!, item: e.target.checked } })} /> Partir de l’élément parcouru (ses colonnes sont gardées)
              </label>
              <Field
                label="Colonnes ajoutées"
                hint={`Calculées à la fin de chaque passage : elles peuvent utiliser « ${step.as} » et les résultats des étapes de la boucle. Résultat : steps.${step.id}.rows, à déposer dans un Excel ou à traiter.`}
              >
                <PairsInput
                  values={step.collect.columns}
                  onChange={(columns) => onChange({ ...step, collect: { ...step.collect!, columns } })}
                  ctx={p.loopEndCtx ?? ctx}
                  columns
                />
              </Field>
            </div>
          )}
        </>
      );
      break;
    case 'if':
      body = (
        <Field label="Condition" hint="Les étapes « oui » s’exécutent si elle est remplie, les étapes « non » sinon.">
          <ConditionInput value={step.condition} onChange={(condition) => onChange({ ...step, condition })} ctx={ctx} />
        </Field>
      );
      break;
    case 'set':
      body = (
        <Field label="Valeurs retenues" hint="Lisibles ensuite par vars.nom ; une nouvelle valeur remplace l’ancienne.">
          <PairsInput values={step.values} onChange={(values) => onChange({ ...step, values })} ctx={ctx} />
        </Field>
      );
      break;
    case 'output':
      body = (
        <>
          <Field label="Libellé">
            <input type="text" value={step.label} maxLength={120} onChange={(e) => onChange({ ...step, label: e.target.value || 'Résultat' })} />
          </Field>
          <Field label="Valeur affichée">
            <ValueInput value={step.value} onChange={(value) => onChange({ ...step, value })} ctx={ctx} multiline />
          </Field>
        </>
      );
      break;
    case 'stop':
      body = (
        <>
          <Field label="Issue">
            <select value={step.outcome} onChange={(e) => onChange({ ...step, outcome: e.target.value as 'success' | 'failure' })}>
              <option value="success">Arrêter en succès</option>
              <option value="failure">Arrêter en échec</option>
            </select>
          </Field>
          <Field label="Message (facultatif)">
            <ValueInput value={step.message} onChange={(message) => onChange({ ...step, message })} ctx={ctx} />
          </Field>
        </>
      );
      break;
    case 'list_files':
      body = (
        <>
          <Field label="Emplacement">
            <LocationSelect plan={p.plan} value={step.location} need="read" onChange={(location) => onChange({ ...step, location })} />
          </Field>
          <Field label="Motif" hint="« * » et « ? », plusieurs motifs séparés par « ; » (ex. *.csv;*.xlsx). Vide : tous les fichiers.">
            <input type="text" value={step.pattern ?? ''} onChange={(e) => onChange({ ...step, pattern: e.target.value.replace(/[\\/]/g, '') || undefined })} />
          </Field>
          <Field label="Sous-dossier (facultatif)">
            <ValueInput value={step.folder} onChange={(folder) => onChange({ ...step, folder })} ctx={ctx} />
          </Field>
          <label className="interrupteur">
            <input type="checkbox" checked={step.recursive} onChange={(e) => onChange({ ...step, recursive: e.target.checked })} /> Inclure les sous-dossiers
          </label>
        </>
      );
      break;
    case 'read_file':
      body = (
        <>
          <Field label="Emplacement">
            <LocationSelect plan={p.plan} value={step.location} need="read" onChange={(location) => onChange({ ...step, location })} />
          </Field>
          <Field label="Fichier" hint="Chemin dans l’emplacement ; dans une boucle sur des fichiers listés : la référence element.path.">
            <ValueInput value={step.path} onChange={(path) => onChange({ ...step, path })} ctx={ctx} />
          </Field>
          <Field label="Format">
            <select value={step.as} onChange={(e) => onChange({ ...step, as: e.target.value as FileFormat, delimiter: undefined, sheet: undefined, header: true })}>
              {READ_FORMATS.map((f) => <option key={f} value={f}>{FORMAT_LABEL[f]}</option>)}
            </select>
          </Field>
          {step.as === 'csv' && (
            <Field label="Séparateur">
              <select value={step.delimiter ?? ''} onChange={(e) => onChange({ ...step, delimiter: e.target.value || undefined })}>
                <option value="">Deviné</option>
                <option value=";">Point-virgule</option>
                <option value=",">Virgule</option>
                <option value={'\t'}>Tabulation</option>
                <option value="|">Barre verticale</option>
              </select>
            </Field>
          )}
          {step.as === 'excel' && (
            <Field label="Feuille (facultatif)" hint="Vide : la première feuille.">
              <ValueInput value={step.sheet} onChange={(sheet) => onChange({ ...step, sheet })} ctx={ctx} />
            </Field>
          )}
          {(step.as === 'csv' || step.as === 'excel') && (
            <label className="interrupteur">
              <input type="checkbox" checked={step.header} onChange={(e) => onChange({ ...step, header: e.target.checked })} /> La première ligne donne les noms de colonnes
            </label>
          )}
          <p className="aide">
            Résultat : steps.{step.id}.content
            {step.as === 'csv' || step.as === 'excel' ? ' (la liste des lignes), .columns, .rowCount' : step.as === 'pdf' ? ' (le texte), .pages, .pageCount' : ''}, .name, .path.
          </p>
        </>
      );
      break;
    case 'write_file':
      body = <WriteForm {...(p as FormProps<StepOf<'write_file'>>)} />;
      break;
    case 'move_file':
      body = (
        <>
          <Field label="Depuis l’emplacement" hint="Il doit être en lecture et écriture.">
            <LocationSelect plan={p.plan} value={step.from} need="read_write" onChange={(from) => onChange({ ...step, from })} />
          </Field>
          <Field label="Fichier">
            <ValueInput value={step.path} onChange={(path) => onChange({ ...step, path })} ctx={ctx} />
          </Field>
          <Field label="Vers l’emplacement">
            <LocationSelect plan={p.plan} value={step.to} need="write" onChange={(to) => onChange({ ...step, to })} />
          </Field>
          <Field label="Sous-dossier d’arrivée (facultatif)">
            <ValueInput value={step.folder} onChange={(folder) => onChange({ ...step, folder })} ctx={ctx} />
          </Field>
          <IfExistsField value={step.if_exists} onChange={(if_exists) => onChange({ ...step, if_exists })} />
        </>
      );
      break;
    case 'transform':
      body = <TransformForm {...(p as FormProps<StepOf<'transform'>>)} />;
      break;
    case 'read_store':
      body = <ReadStoreForm {...(p as FormProps<StepOf<'read_store'>>)} />;
      break;
    case 'write_store':
      body = <WriteStoreForm {...(p as FormProps<StepOf<'write_store'>>)} />;
      break;
    case 'agent':
      body = <AgentForm {...(p as FormProps<StepOf<'agent'>>)} />;
      break;
    case 'append':
      body = (
        <>
          <Field label="Nom de la liste" hint={`Lue ensuite dans vars.${step.list || 'nom'} ; plusieurs cartes peuvent ajouter à la même liste (ex. une ligne normale, une ligne d’alerte).`}>
            <input
              type="text"
              className="mono"
              maxLength={32}
              value={step.list}
              onChange={(e) => onChange({ ...step, list: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '') })}
            />
          </Field>
          <AppendFields step={step} ctx={ctx} onChange={(x) => onChange({ ...step, ...x })} />
          <p className="aide">
            La liste reste en mémoire pendant l’exécution : à la fin, déposez-la en une fois (« Déposer un fichier », contenu vars.{step.list || 'nom'}). Pour de gros volumes, préférez « Ajouter à un fichier ».
          </p>
        </>
      );
      break;
    case 'append_file':
      body = <AppendFileForm {...(p as FormProps<StepOf<'append_file'>>)} />;
      break;
  }
  return (
    <div className="formulaire-etape">
      {common}
      {body}
      {step.type === 'connector' && <CallSettings step={step} catalog={p.catalog} onChange={onChange} />}
      {RECOVERABLE.includes(step.type) && <OnErrorField step={step as RecoverableStep} ctx={ctx} onChange={onChange} />}
    </div>
  );
}

type RecoverableStep = Extract<Step, { on_error?: OnError }>;

/** Délai de réponse et nouvelles tentatives : par défaut ceux du connecteur, réglables pour cette carte. */
function CallSettings({ step, catalog, onChange }: { step: StepOf<'connector'>; catalog: Catalog; onChange: (s: Step) => void }) {
  const op = catalog.operations.find((o) => o.ref === step.operation);
  const num = (raw: string, min: number, max: number) => (raw === '' ? undefined : Math.min(max, Math.max(min, Math.round(Number(raw)))));
  return (
    <div className="bloc-reglage">
      <Field label="Délai de réponse (secondes)" hint={`Vide : réglage du connecteur${op?.timeoutS ? ` (${op.timeoutS} s)` : ''}. De 1 à 60 s.`}>
        <input type="number" min={1} max={60} value={step.timeout_s ?? ''} placeholder={op?.timeoutS ? String(op.timeoutS) : ''} onChange={(e) => onChange({ ...step, timeout_s: num(e.target.value, 1, 60) })} />
      </Field>
      <Field
        label="Nouvelles tentatives"
        hint={`Si le service ne répond pas à temps ou est momentanément indisponible ; jamais pour un refus. Vide : réglage du connecteur${op?.retries !== undefined ? ` (${op.retries})` : ''}.`}
      >
        <input type="number" min={0} max={3} value={step.retries ?? ''} placeholder={op?.retries !== undefined ? String(op.retries) : ''} onChange={(e) => onChange({ ...step, retries: num(e.target.value, 0, 3) })} />
      </Field>
    </div>
  );
}

/** En cas d'erreur : arrêter (par défaut), continuer, ou continuer avec une valeur de repli. */
function OnErrorField({ step, ctx, onChange }: { step: RecoverableStep; ctx: ValueCtx; onChange: (s: Step) => void }) {
  const mode = step.on_error?.action ?? 'stop';
  return (
    <div className="bloc-reglage">
      <Field
        label="En cas d’erreur"
        hint={
          mode === 'continue'
            ? `Le workflow poursuit ; steps.${step.id}.error.message et steps.${step.id}.error.kind (timeout, network, refused…) décrivent l’erreur, sinon steps.${step.id}.error est vide.`
            : mode === 'fallback'
              ? `Le workflow poursuit, et le résultat de l’étape devient la valeur ci-dessous.`
              : 'Le workflow s’arrête en échec. Les limites d’exécution arrêtent toujours le workflow.'
        }
      >
        <select
          value={mode}
          onChange={(e) => {
            const v = e.target.value;
            const { on_error: _drop, ...rest } = step;
            onChange(v === 'stop' ? (rest as Step) : ({ ...rest, on_error: v === 'fallback' ? { action: 'fallback', value: step.on_error?.value ?? lit('') } : { action: 'continue' } } as Step));
          }}
        >
          <option value="stop">Arrêter le workflow</option>
          <option value="continue">Continuer (l’erreur est notée dans le résultat)</option>
          <option value="fallback">Continuer avec une valeur de repli</option>
        </select>
      </Field>
      {mode === 'fallback' && (
        <Field label="Valeur de repli">
          <ValueInput value={step.on_error?.value} onChange={(value) => onChange({ ...step, on_error: { action: 'fallback', value } } as Step)} ctx={ctx} />
        </Field>
      )}
    </div>
  );
}

type AppendPart = Pick<StepOf<'append'>, 'add' | 'value' | 'columns'>;

/** Ce qu'on ajoute : une ligne (colonnes nommées, ou une valeur) ou toutes les lignes d'une liste. */
function AppendFields({ step, ctx, onChange }: { step: AppendPart; ctx: ValueCtx; onChange: (x: Partial<AppendPart>) => void }) {
  return (
    <>
      <Field label="Ajouter">
        <select
          value={step.add}
          onChange={(e) =>
            onChange(e.target.value === 'rows' ? { add: 'rows', value: step.value ?? ref('steps'), columns: {} } : { add: 'row', value: undefined, columns: Object.keys(step.columns).length ? step.columns : { colonne: lit('') } })
          }
        >
          <option value="row">Une ligne (ses colonnes)</option>
          <option value="rows">Toutes les lignes d’une liste</option>
        </select>
      </Field>
      {step.add === 'rows' ? (
        <Field label="Lignes à ajouter" hint="Une liste : lignes lues dans un fichier, résultat d’un traitement, d’un agent…">
          <ValueInput value={step.value} onChange={(value) => onChange({ value })} ctx={ctx} />
        </Field>
      ) : (
        <Field label="Colonnes de la ligne" hint="Une colonne par valeur (nom du fichier, montant…).">
          <PairsInput values={step.columns} onChange={(columns) => onChange({ columns })} ctx={ctx} columns />
        </Field>
      )}
      {step.add === 'rows' && (
        <Field label="Colonnes ajoutées à chaque ligne (facultatif)" hint="Ex. « Source » = le nom du fichier en cours.">
          <PairsInput values={step.columns} onChange={(columns) => onChange({ columns })} ctx={ctx} columns allowEmpty addLabel="colonne" />
        </Field>
      )}
    </>
  );
}

/** « Ajouter à un fichier » : un CSV ou un Excel écrit au fur et à mesure, visible sous son nom à la fin seulement. */
function AppendFileForm({ step, plan, ctx, onChange }: FormProps<StepOf<'append_file'>>) {
  const setFormat = (as: 'csv' | 'excel') => {
    let path = step.path;
    const ext = as === 'excel' ? '.xlsx' : '.csv';
    if (path.kind === 'literal' && typeof path.value === 'string' && !path.value.toLowerCase().endsWith(ext)) path = lit(`${path.value.replace(/\.[^./\\]*$/, '') || 'fusion'}${ext}`);
    onChange({ ...step, as, path, delimiter: undefined, sheet: undefined });
  };
  return (
    <>
      <Field label="Emplacement">
        <LocationSelect plan={plan} value={step.location} need="write" onChange={(location) => onChange({ ...step, location })} />
      </Field>
      <Field label="Format" hint={step.as === 'csv' ? 'Écrit au fil de l’eau : les colonnes sont fixées par les premières lignes.' : 'Construit à la fin de l’exécution : les colonnes peuvent varier d’une ligne à l’autre.'}>
        <select value={step.as} onChange={(e) => setFormat(e.target.value === 'excel' ? 'excel' : 'csv')}>
          <option value="csv">CSV (.csv)</option>
          <option value="excel">Excel (.xlsx)</option>
        </select>
      </Field>
      <Field label="Nom du fichier" hint="Plusieurs cartes qui visent le même fichier y ajoutent toutes leurs lignes.">
        <ValueInput value={step.path} onChange={(path) => onChange({ ...step, path })} ctx={ctx} kinds={['literal', 'template', 'ref', 'calc']} />
      </Field>
      <AppendFields step={step} ctx={ctx} onChange={(x) => onChange({ ...step, ...x })} />
      {step.as === 'csv' && (
        <Field label="Séparateur">
          <select value={step.delimiter ?? ''} onChange={(e) => onChange({ ...step, delimiter: e.target.value || undefined })}>
            <option value="">Point-virgule (Excel en France)</option>
            <option value=",">Virgule</option>
            <option value={'\t'}>Tabulation</option>
            <option value="|">Barre verticale</option>
          </select>
        </Field>
      )}
      {step.as === 'excel' && (
        <Field label="Nom de la feuille (facultatif)">
          <input type="text" maxLength={31} value={step.sheet ?? ''} onChange={(e) => onChange({ ...step, sheet: e.target.value || undefined })} />
        </Field>
      )}
      <IfExistsField value={step.if_exists} onChange={(if_exists) => onChange({ ...step, if_exists })} />
      <p className="aide">
        Le fichier n’apparaît dans l’emplacement qu’à la fin d’une exécution réussie ; en cas d’échec, rien n’est déposé. Résultat : steps.{step.id}.total, .fichier.
      </p>
    </>
  );
}

function IfExistsField({ value, onChange }: { value: 'fail' | 'rename'; onChange: (v: 'fail' | 'rename') => void }) {
  return (
    <Field label="Si un fichier porte déjà ce nom" hint="Jamais d’écrasement.">
      <select value={value} onChange={(e) => onChange(e.target.value as 'fail' | 'rename')}>
        <option value="rename">Nouveau nom (« rapport (2).csv »)</option>
        <option value="fail">Échec de l’étape</option>
      </select>
    </Field>
  );
}

function ConnectorForm({ step, plan, catalog, ctx, onChange }: FormProps<StepOf<'connector'>>) {
  const op = catalog.operations.find((o) => o.ref === step.operation);
  // Un groupe par connecteur, titré « Fournisseur · Nom » comme dans la palette.
  const connectors = [...new Set(catalog.operations.map((o) => o.connectorId))];
  return (
    <>
      <Field label="Opération">
        <select
          value={step.operation}
          onChange={(e) => {
            const next = catalog.operations.find((o) => o.ref === e.target.value);
            const { save_to: _s, save_path: _p, ...rest } = step;
            // Opération qui renvoie un fichier : un emplacement où le déposer est proposé d'emblée.
            const writable = plan.locations.find((l) => l.access !== 'read');
            onChange({ ...rest, operation: e.target.value, input: {}, ...(next?.file ? { save_to: step.save_to ?? writable?.id } : {}) });
          }}
        >
          {!op && <option value={step.operation}>{step.operation} (absente du catalogue)</option>}
          {connectors.map((c) => (
            <optgroup key={c} label={connectorTitle(catalog.operations.find((o) => o.connectorId === c)!)}>
              {catalog.operations.filter((o) => o.connectorId === c).map((o) => (
                <option key={o.ref} value={o.ref} disabled={!o.available}>
                  {o.label}{o.available ? '' : ` — ${o.reason ?? 'indisponible'}`}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
        {op?.description && <span className="indication aide">{op.description}</span>}
      </Field>
      {op &&
        Object.entries(op.input).map(([name, f]) => (
          <Field key={name} label={`${f.label}${f.required ? ' *' : ''}`}>
            <ValueInput
              value={step.input[name]}
              field={f}
              ctx={ctx}
              onChange={(v) => {
                const input = { ...step.input };
                if (v.kind === 'literal' && (v.value === null || v.value === '')) delete input[name];
                else input[name] = v;
                onChange({ ...step, input });
              }}
            />
          </Field>
        ))}
      {op?.file && (
        <>
          <Field
            label="Déposer le fichier dans *"
            hint={`Cette opération renvoie un fichier (${op.file}). La Forge le contrôle (type reconnu d’après son contenu, macros refusées) et le dépose sans jamais écraser. Il est décrit ensuite dans steps.${step.id}.fichier (nom, chemin, type, taille).`}
          >
            <select value={step.save_to ?? ''} onChange={(e) => onChange({ ...step, save_to: e.target.value || undefined })}>
              {!step.save_to && <option value="">Choisissez un emplacement</option>}
              {plan.locations
                .filter((l) => l.access !== 'read')
                .map((l) => (
                  <option key={l.id} value={l.id}>
                    Déposer dans « {l.label} »
                  </option>
                ))}
            </select>
          </Field>
          <Field label="Nom ou chemin du fichier (facultatif)" hint="Dans l’emplacement, par exemple pieces/{{vars.nom}}. Vide : le nom donné par le service. L’extension est toujours celle du type reconnu.">
            <ValueInput value={step.save_path} onChange={(save_path) => onChange({ ...step, save_path })} ctx={ctx} />
          </Field>
        </>
      )}
      {op && !op.file && op.fields.length > 0 && <p className="aide">Champs du résultat : {op.fields.map((f) => `steps.${step.id}.${f}`).join(', ')}</p>}
    </>
  );
}

function WriteForm({ step, plan, catalog, ctx, onChange }: FormProps<StepOf<'write_file'>>) {
  const formats = catalog.formats;
  const setFormat = (as: FileFormat) => {
    const exts = formats.find((f) => f.format === as)?.write ?? [];
    let path = step.path;
    // Nom fixe : son extension suit le format choisi.
    if (path.kind === 'literal' && typeof path.value === 'string' && exts.length && !exts.some((e) => (path as { value: string }).value.toLowerCase().endsWith(e)))
      path = lit(`${path.value.replace(/\.[^./\\]*$/, '') || 'resultat'}${exts[0]}`);
    onChange({ ...step, as, path, delimiter: undefined, sheet: undefined, heading: undefined, orientation: undefined });
  };
  const hint: Record<FileFormat, string> = {
    text: 'Un texte (texte à trous, ou résultat d’une étape).',
    json: 'Une valeur quelconque, écrite en JSON lisible.',
    csv: 'Une liste de lignes (résultat d’un traitement, lignes lues…). Écrit pour Excel : « ; », décimales à virgule.',
    excel: 'Une liste de lignes (une feuille).',
    pdf: 'Un texte, une liste de lignes (tableau), ou un document { title, blocks }.',
  };
  return (
    <>
      <Field label="Emplacement">
        <LocationSelect plan={plan} value={step.location} need="write" onChange={(location) => onChange({ ...step, location })} />
      </Field>
      <Field label="Format">
        <select value={step.as} onChange={(e) => setFormat(e.target.value as FileFormat)}>
          {formats.map((f) => <option key={f.format} value={f.format}>{FORMAT_LABEL[f.format]} ({f.write.join(' ')})</option>)}
        </select>
      </Field>
      <Field label="Nom du fichier" hint="Fixe, ou texte à trous : synthese-{{steps.lecture_1.name}}.xlsx">
        <ValueInput value={step.path} onChange={(path) => onChange({ ...step, path })} ctx={ctx} kinds={['literal', 'template', 'ref', 'calc']} />
      </Field>
      <Field label="Contenu" hint={hint[step.as]}>
        <ValueInput value={step.content} onChange={(content) => onChange({ ...step, content })} ctx={ctx} multiline={step.as === 'text'} />
      </Field>
      {step.as === 'csv' && (
        <Field label="Séparateur">
          <select value={step.delimiter ?? ''} onChange={(e) => onChange({ ...step, delimiter: e.target.value || undefined })}>
            <option value="">Point-virgule (Excel en France)</option>
            <option value=",">Virgule</option>
            <option value={'\t'}>Tabulation</option>
            <option value="|">Barre verticale</option>
          </select>
        </Field>
      )}
      {step.as === 'excel' && (
        <Field label="Nom de la feuille (facultatif)">
          <input type="text" maxLength={31} value={step.sheet ?? ''} onChange={(e) => onChange({ ...step, sheet: e.target.value || undefined })} />
        </Field>
      )}
      {step.as === 'pdf' && (
        <>
          <Field label="Titre du document (facultatif)">
            <ValueInput value={step.heading} onChange={(heading) => onChange({ ...step, heading })} ctx={ctx} />
          </Field>
          <Field label="Orientation">
            <select value={step.orientation ?? 'portrait'} onChange={(e) => onChange({ ...step, orientation: e.target.value === 'landscape' ? 'landscape' : undefined })}>
              <option value="portrait">Portrait</option>
              <option value="landscape">Paysage</option>
            </select>
          </Field>
        </>
      )}
      <IfExistsField value={step.if_exists} onChange={(if_exists) => onChange({ ...step, if_exists })} />
    </>
  );
}

/** Choix de l'espace : outils accessibles à l'agent ; en écriture, seulement ceux où il peut écrire. */
function StoreSelect({ step, catalog, write, onPick }: { step: { tool: string; store: string }; catalog: Catalog; write: boolean; onPick: (st: CatalogStore) => void }) {
  const stores = (catalog.stores ?? []).filter((st) => !write || st.canWrite);
  const key = (st: { tool: string; store: string }) => `${st.tool}/${st.store}`;
  const current = (catalog.stores ?? []).find((st) => key(st) === key(step));
  return (
    <>
      <select value={key(step)} onChange={(e) => onPick(stores.find((st) => key(st) === e.target.value)!)}>
        {!stores.some((st) => key(st) === key(step)) && <option value={key(step)}>{step.store} — outil {step.tool} (inaccessible)</option>}
        {stores.map((st) => (
          <option key={key(st)} value={key(st)}>
            {st.toolName} — {st.label} ({st.type === 'data' ? 'données' : 'fichiers'}, {st.scope === 'user' ? 'personnel' : 'commun'})
          </option>
        ))}
      </select>
      {current && (
        <span className="aide">
          {current.scope === 'user' ? 'Espace personnel : celui du propriétaire du workflow.' : 'Espace commun à tous les utilisateurs de l’outil.'}
          {current.canWrite ? '' : ' Lecture seule pour vous.'}
        </span>
      )}
    </>
  );
}

const RESULT_LABEL: Record<AgentResultKind, string> = { json: 'Champs structurés (JSON)', text: 'Texte rédigé', files: 'Fichiers produits' };
const RESULT_HINT: Record<AgentResultKind, string> = {
  json: 'Les champs de la fiche de l’agent, réutilisables un par un dans les cartes suivantes.',
  text: 'Une réponse rédigée, lue ensuite dans « reponse ».',
  files: 'Les fichiers que l’agent produit avec l’interpréteur de code (Excel, CSV, graphique…), déposés dans un emplacement ; son message dans « reponse ».',
};

/** Étape « Confier à un agent IA » : l'agent, ce qu'on en attend, ses paramètres et les documents à lui confier. */
function AgentForm({ step, plan, catalog, ctx, onChange }: FormProps<StepOf<'agent'>>) {
  const agents = catalog.agents ?? [];
  const agent = agents.find((a) => a.id === step.agent);
  const readable = plan.locations.filter((l) => l.access !== 'write');
  const docs = step.documents;
  const setDoc = (i: number, d: StepOf<'agent'>['documents'][number]) => onChange({ ...step, documents: docs.map((x, j) => (j === i ? d : x)) });
  const kind = agentResultKind(step, agent);
  return (
    <>
      <Field label="Agent IA" hint="Agents IA que vous pouvez utiliser, avec vos droits.">
        <select value={step.agent} onChange={(e) => onChange({ ...step, agent: e.target.value })}>
          {!agent && <option value={step.agent}>{step.agent} (introuvable)</option>}
          {agents.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
        </select>
        {agent?.description && <span className="aide">{agent.description}</span>}
      </Field>
      <Field label="Résultat attendu" hint={RESULT_HINT[kind]}>
        <div className="choix-source" role="radiogroup" aria-label="Résultat attendu">
          {(['json', 'text', 'files'] as const).map((k) => {
            const why = k === 'json' && agent && !agent.structured ? 'Cet agent ne rend pas de résultat structuré (à ouvrir dans sa fiche, onglet Usages).' : k === 'files' && agent && !agent.interpreter ? 'Cet agent n’utilise pas l’interpréteur de code : il ne produit pas de fichier (à activer dans sa fiche).' : null;
            return (
              <label key={k} className={`case${kind === k ? ' choisi' : ''}${why ? ' indisponible' : ''}`} title={why ?? undefined}>
                <input
                  type="radio"
                  name={`resultat-${step.id}`}
                  checked={kind === k}
                  disabled={Boolean(why) && kind !== k}
                  onChange={() => {
                    const writable = plan.locations.find((l) => l.access !== 'read');
                    onChange({ ...step, result: k, ...(k === 'files' && !step.files_to && writable ? { files_to: writable.id } : {}) });
                  }}
                />
                {RESULT_LABEL[k]}
              </label>
            );
          })}
        </div>
        {agent && (!agent.structured || !agent.interpreter) && (
          <span className="aide">
            {[
              !agent.structured && 'Champs structurés : cet agent ne rend pas de résultat structuré (fiche de l’agent › Réglages › Usages).',
              !agent.interpreter && 'Fichiers produits : cet agent ne produit pas de fichier ; activez « Fichiers produits » dans sa fiche (Réglages › Usages).',
            ]
              .filter(Boolean)
              .join(' ')}
          </span>
        )}
      </Field>
      {agent && kind === 'json' && agent.structured && (
        <div className="aide">
          Champs : {agent.shape} — à réutiliser ensuite avec steps.{step.id}.{agent.paths.find((p) => p.includes('.0.')) ?? agent.paths[0]}.
          {agent.paths.some((p) => p.includes('.0.')) && ' Une liste d’objets se parcourt avec « Pour chaque élément » ou se traite avec « Traiter une liste ».'}
        </div>
      )}
      <Field label="Paramètres transmis" hint="Ce que l'agent doit savoir pour cette demande (valeurs du workflow).">
        <PairsInput values={step.input} onChange={(input) => onChange({ ...step, input })} ctx={ctx} allowEmpty addLabel="paramètre" />
      </Field>
      <Field
        label="Documents confiés"
        hint={
          agent && !agent.documents
            ? 'Cet agent ne lit pas de documents.'
            : `${(catalog.agentDocuments ?? []).join(' ')}. Un fichier, ou tous les fichiers d’une liste (fichiers listés : 20 au plus par demande, au-delà découpez la liste avec le calcul « Découper en paquets » et une boucle). Ils sont lus dans un emplacement du workflow au moment de l'étape.`
        }
      >
        {docs.map((d, i) => (
          <div className="paire paire-valeur" key={i}>
            <select value={d.location} onChange={(e) => setDoc(i, { ...d, location: e.target.value })} aria-label="Emplacement">
              {!readable.some((l) => l.id === d.location) && <option value={d.location}>{d.location} (non lisible)</option>}
              {readable.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.label}
                </option>
              ))}
            </select>
            <select
              value={d.list ? 'list' : 'path'}
              aria-label="Un fichier ou une liste"
              onChange={(e) => setDoc(i, e.target.value === 'list' ? { location: d.location, list: d.path?.kind === 'ref' ? d.path : ref('steps') } : { location: d.location, path: lit('') })}
            >
              <option value="path">Un fichier</option>
              <option value="list">Les fichiers d’une liste</option>
            </select>
            {d.list ? (
              <ValueInput value={d.list} onChange={(list) => setDoc(i, { location: d.location, list })} ctx={ctx} />
            ) : (
              <ValueInput value={d.path} onChange={(path) => setDoc(i, { location: d.location, path })} ctx={ctx} />
            )}
            <button type="button" className="btn lien" title="Retirer" onClick={() => onChange({ ...step, documents: docs.filter((_, j) => j !== i) })}>
              <IconX />
            </button>
          </div>
        ))}
        {docs.length < 5 && agent?.documents !== false && (
          <button
            type="button"
            className="btn lien"
            disabled={!readable.length}
            title={readable.length ? undefined : 'Ajoutez d’abord un emplacement lisible (Réglages).'}
            onClick={() => onChange({ ...step, documents: [...docs, { location: readable[0].id, path: lit('') }] })}
          >
            <IconPlus /> document
          </button>
        )}
      </Field>
      {(kind === 'files' || agent?.interpreter || step.files_to) && (
        <Field
          label={kind === 'files' ? 'Déposer les fichiers dans' : 'Fichiers produits par l’agent'}
          hint={`Ses fichiers (tableau, graphique…), contrôlés par la Forge, sont déposés ici sous leur nom (jamais d’écrasement). Ils sont listés ensuite dans steps.${step.id}.fichiers.`}
        >
          <select value={step.files_to ?? ''} onChange={(e) => onChange({ ...step, files_to: e.target.value || undefined })}>
            {kind === 'files' ? !step.files_to && <option value="">Choisissez un emplacement</option> : <option value="">Ne pas les garder</option>}
            {plan.locations
              .filter((l) => l.access !== 'read')
              .map((l) => (
                <option key={l.id} value={l.id}>
                  Déposer dans « {l.label} »
                </option>
              ))}
          </select>
        </Field>
      )}
      {step.files_to && (
        <Field label="Sous-dossier (facultatif)" hint="Créé au besoin, par exemple un nom daté calculé plus haut (vars.dossier).">
          <ValueInput value={step.files_folder} onChange={(files_folder) => onChange({ ...step, files_folder })} ctx={ctx} />
        </Field>
      )}
      <p className="aide">
        Chaque passage sur cette carte est une demande à l’IA (coût compté dans le bilan, simulations comprises). L’agent ne modifie aucune donnée : déposez ou
        enregistrez son résultat avec les cartes suivantes.
      </p>
    </>
  );
}

const DELIMITER_OPTIONS = (
  <>
    <option value=";">Point-virgule</option>
    <option value=",">Virgule</option>
    <option value={'\t'}>Tabulation</option>
    <option value="|">Barre verticale</option>
  </>
);

function ReadStoreForm({ step, catalog, ctx, onChange }: FormProps<StepOf<'read_store'>>) {
  const st = (catalog.stores ?? []).find((x) => x.tool === step.tool && x.store === step.store);
  const pick = (x: CatalogStore) =>
    onChange({ id: step.id, title: step.title, type: 'read_store', tool: x.tool, store: x.store, read: x.type === 'data' ? 'records' : 'file_list', as: 'text', header: true, on_error: step.on_error });
  return (
    <>
      <Field label="Espace">
        <StoreSelect step={step} catalog={catalog} write={false} onPick={pick} />
      </Field>
      {st?.type === 'files' && (
        <Field label="Lire">
          <select value={step.read} onChange={(e) => onChange({ ...step, read: e.target.value as 'file' | 'file_list', name: e.target.value === 'file' ? step.name ?? lit('') : undefined })}>
            <option value="file_list">La liste des fichiers</option>
            <option value="file">Un fichier</option>
          </select>
        </Field>
      )}
      {step.read === 'records' && (
        <>
          <Field label="Filtre (facultatif)" hint="Seuls les éléments dont ces champs ont exactement ces valeurs. Vide : tous les éléments.">
            <PairsInput values={step.where ?? {}} onChange={(where) => onChange({ ...step, where: Object.keys(where).length ? where : undefined })} ctx={ctx} />
          </Field>
          <Field label="Nombre maximal (facultatif)">
            <input type="number" min={1} max={10000} value={step.limit ?? ''} onChange={(e) => onChange({ ...step, limit: e.target.value ? Math.min(10000, Math.max(1, Math.round(Number(e.target.value)))) : undefined })} />
          </Field>
          <p className="aide">Résultat : steps.{step.id}.items (la liste des éléments, avec leur id), steps.{step.id}.total.</p>
        </>
      )}
      {step.read === 'file_list' && <p className="aide">Résultat : la liste des fichiers ({'{'} name, size, type, updatedAt {'}'}).</p>}
      {step.read === 'file' && (
        <>
          <Field label="Fichier" hint="Son nom dans l’espace ; dans une boucle sur la liste des fichiers : element.name.">
            <ValueInput value={step.name} onChange={(name) => onChange({ ...step, name })} ctx={ctx} />
          </Field>
          <Field label="Format">
            <select value={step.as} onChange={(e) => onChange({ ...step, as: e.target.value as FileFormat, delimiter: undefined, sheet: undefined, header: true })}>
              {READ_FORMATS.map((f) => <option key={f} value={f}>{FORMAT_LABEL[f]}</option>)}
            </select>
          </Field>
          {step.as === 'csv' && (
            <Field label="Séparateur">
              <select value={step.delimiter ?? ''} onChange={(e) => onChange({ ...step, delimiter: e.target.value || undefined })}>
                <option value="">Deviné</option>
                {DELIMITER_OPTIONS}
              </select>
            </Field>
          )}
          {step.as === 'excel' && (
            <Field label="Feuille (facultatif)" hint="Vide : la première feuille.">
              <ValueInput value={step.sheet} onChange={(sheet) => onChange({ ...step, sheet })} ctx={ctx} />
            </Field>
          )}
          {(step.as === 'csv' || step.as === 'excel') && (
            <label className="interrupteur">
              <input type="checkbox" checked={step.header} onChange={(e) => onChange({ ...step, header: e.target.checked })} /> La première ligne donne les noms de colonnes
            </label>
          )}
        </>
      )}
    </>
  );
}

function WriteStoreForm({ step, catalog, ctx, onChange }: FormProps<StepOf<'write_store'>>) {
  const st = (catalog.stores ?? []).find((x) => x.tool === step.tool && x.store === step.store);
  const pick = (x: CatalogStore) =>
    onChange(
      x.type === 'data'
        ? { id: step.id, title: step.title, type: 'write_store', tool: x.tool, store: x.store, write: 'record', fields: { nom: lit('') }, as: 'text', on_error: step.on_error }
        : { id: step.id, title: step.title, type: 'write_store', tool: x.tool, store: x.store, write: 'file', name: lit('resultat.txt'), content: lit(''), as: 'text', on_error: step.on_error },
    );
  return (
    <>
      <Field label="Espace">
        <StoreSelect step={step} catalog={catalog} write onPick={pick} />
      </Field>
      {step.write === 'record' ? (
        <>
          <Field label="Identifiant de l’élément (facultatif)" hint="Un élément de même identifiant est remplacé. Vide : un nouvel élément, identifiant attribué par la Forge.">
            <ValueInput value={step.record_id} onChange={(record_id) => onChange({ ...step, record_id })} ctx={ctx} />
          </Field>
          <Field label="Champs" hint="Le contenu de l’élément, champ par champ.">
            <PairsInput values={step.fields ?? {}} onChange={(fields) => onChange({ ...step, fields: Object.keys(fields).length ? fields : undefined })} ctx={ctx} />
          </Field>
          <Field label="À partir d’un objet (facultatif)" hint="Ex. l’élément d’une boucle : ses champs sont repris, complétés par les champs ci-dessus.">
            <ValueInput value={step.value} onChange={(value) => onChange({ ...step, value })} ctx={ctx} kinds={['ref']} />
          </Field>
        </>
      ) : (
        <>
          <Field label="Format">
            <select value={step.as} onChange={(e) => onChange({ ...step, as: e.target.value as FileFormat, delimiter: undefined, sheet: undefined, heading: undefined, orientation: undefined })}>
              {catalog.formats.map((f) => <option key={f.format} value={f.format}>{FORMAT_LABEL[f.format]} ({f.write.join(' ')})</option>)}
            </select>
          </Field>
          <Field label="Nom du fichier" hint={`Un fichier du même nom est remplacé.${st?.accept.length ? ` Types permis : ${st.accept.join(' ')}.` : ''}`}>
            <ValueInput value={step.name} onChange={(name) => onChange({ ...step, name })} ctx={ctx} kinds={['literal', 'template', 'ref', 'calc']} />
          </Field>
          <Field label="Contenu">
            <ValueInput value={step.content} onChange={(content) => onChange({ ...step, content })} ctx={ctx} multiline={step.as === 'text'} />
          </Field>
          {step.as === 'csv' && (
            <Field label="Séparateur">
              <select value={step.delimiter ?? ''} onChange={(e) => onChange({ ...step, delimiter: e.target.value || undefined })}>
                <option value="">Point-virgule (Excel en France)</option>
                <option value=",">Virgule</option>
                <option value={'\t'}>Tabulation</option>
                <option value="|">Barre verticale</option>
              </select>
            </Field>
          )}
          {step.as === 'excel' && (
            <Field label="Nom de la feuille (facultatif)">
              <input type="text" maxLength={31} value={step.sheet ?? ''} onChange={(e) => onChange({ ...step, sheet: e.target.value || undefined })} />
            </Field>
          )}
          {step.as === 'pdf' && (
            <Field label="Titre du document (facultatif)">
              <ValueInput value={step.heading} onChange={(heading) => onChange({ ...step, heading })} ctx={ctx} />
            </Field>
          )}
        </>
      )}
      <p className="aide">En simulation, rien n’est écrit : la carte indique ce qui serait enregistré.</p>
    </>
  );
}

/**
 * Paires nom → valeur. columns : noms de colonnes en texte libre (« Adresse complète »), liste vide permise ;
 * sinon noms techniques (valeurs retenues : minuscules, chiffres, _).
 */
function PairsInput({
  values,
  onChange,
  ctx,
  columns = false,
  allowEmpty = false,
  addLabel,
}: {
  values: Record<string, Value>;
  onChange: (v: Record<string, Value>) => void;
  ctx: ValueCtx;
  columns?: boolean;
  /** La dernière valeur peut être retirée. */
  allowEmpty?: boolean;
  addLabel?: string;
}) {
  const entries = Object.entries(values);
  const RESERVED = ['__proto__', 'constructor', 'prototype'];
  const rename = (from: string, to: string) => {
    const clean = columns ? to.trim().slice(0, 64) : to.toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 32);
    if (!clean || (!columns && !/^[a-z]/.test(clean)) || RESERVED.includes(clean) || (clean !== from && clean in values)) return;
    onChange(Object.fromEntries(entries.map(([k, v]) => [k === from ? clean : k, v])));
  };
  return (
    <div className="paires">
      {entries.map(([k, v]) => (
        <div className="paire paire-valeur" key={k}>
          <input type="text" className="mono" defaultValue={k} onBlur={(e) => rename(k, e.target.value)} aria-label="Nom" />
          <ValueInput value={v} onChange={(x) => onChange({ ...values, [k]: x })} ctx={ctx} />
          {(columns || allowEmpty || entries.length > 1) && (
            <button type="button" className="btn lien" title="Retirer" onClick={() => onChange(Object.fromEntries(entries.filter(([x]) => x !== k)))}>
              <IconX />
            </button>
          )}
        </div>
      ))}
      <button
        type="button"
        className="btn lien"
        onClick={() => {
          let i = entries.length + 1;
          const base = columns ? 'Colonne ' : 'valeur_';
          while (`${base}${i}` in values) i++;
          onChange({ ...values, [`${base}${i}`]: lit('') });
        }}
      >
        <IconPlus /> {addLabel ?? (columns ? 'colonne' : 'valeur')}
      </button>
    </div>
  );
}

// ------------------------------------------------------------------ Traitement

const NEW_OP: Record<Operation['op'], (as: string, cols: string[]) => Operation> = {
  filter: (as) => ({ op: 'filter', condition: { match: 'all', rules: [{ left: ref(as), op: 'not_empty' }] } }),
  compute: (as) => ({ op: 'compute', column: 'Nouvelle colonne', value: ref(as) }),
  select: (_a, c) => ({ op: 'select', columns: c.slice(0, 1).length ? c.slice(0, 1) : ['Colonne'] }),
  remove: (_a, c) => ({ op: 'remove', columns: c.slice(0, 1).length ? c.slice(0, 1) : ['Colonne'] }),
  rename: (_a, c) => ({ op: 'rename', columns: [{ from: c[0] ?? 'Colonne', to: 'Nouveau nom' }] }),
  sort: (_a, c) => ({ op: 'sort', by: [{ column: c[0] ?? 'Colonne', order: 'asc' }] }),
  group: (_a, c) => ({ op: 'group', by: c.slice(0, 1), aggregates: [{ fn: 'count', as: 'Nombre' }] }),
  distinct: () => ({ op: 'distinct', columns: [] }),
  limit: () => ({ op: 'limit', count: 10, offset: 0 }),
};

/** Colonnes connues avant chaque opération : celles de la liste, puis celles que les opérations créent. */
function columnsBefore(initial: string[], ops: Operation[], index: number): string[] {
  let cols = [...initial];
  for (const o of ops.slice(0, index)) {
    if (o.op === 'compute' && !cols.includes(o.column)) cols.push(o.column);
    if (o.op === 'select') cols = [...o.columns];
    if (o.op === 'remove') cols = cols.filter((c) => !o.columns.includes(c));
    if (o.op === 'rename') cols = cols.map((c) => o.columns.find((r) => r.from === c)?.to ?? c);
    if (o.op === 'group') cols = [...o.by, ...o.aggregates.map((a) => a.as)];
  }
  return cols;
}

function ColumnsInput({ value, onChange, listId }: { value: string[]; onChange: (v: string[]) => void; listId: string }) {
  return (
    <div className="colonnes">
      {value.map((c, i) => (
        <span className="colonne" key={i}>
          <input type="text" list={listId} value={c} onChange={(e) => onChange(value.map((x, j) => (j === i ? e.target.value : x)))} />
          {value.length > 1 && (
            <button type="button" className="btn lien" title="Retirer" onClick={() => onChange(value.filter((_, j) => j !== i))}>
              <IconX />
            </button>
          )}
        </span>
      ))}
      <button type="button" className="btn lien" onClick={() => onChange([...value, ''])}>
        <IconPlus />
      </button>
    </div>
  );
}

function TransformForm({ step, ctx, rowCtx, columns = [], onChange, catalog }: FormProps<StepOf<'transform'>>) {
  const listId = useId();
  const setOp = (i: number, o: Operation) => onChange({ ...step, operations: step.operations.map((x, j) => (j === i ? o : x)) });
  const moveOp = (i: number, d: -1 | 1) => {
    const ops = [...step.operations];
    const j = i + d;
    if (j < 0 || j >= ops.length) return;
    [ops[i], ops[j]] = [ops[j], ops[i]];
    onChange({ ...step, operations: ops });
  };
  const rc = rowCtx ?? ctx;
  return (
    <>
      <Field label="Liste traitée" hint="Une liste de lignes : steps.lecture.content (CSV, Excel), résultats d’un connecteur, fichiers listés…">
        <ValueInput value={step.items} onChange={(items) => onChange({ ...step, items })} ctx={ctx} kinds={['ref', 'calc']} />
      </Field>
      <Field label="Nom de la ligne en cours" hint={`Dans les opérations : ${step.as}.Colonne (espaces et accents permis : ${step.as}.Montant HT)`}>
        <input type="text" value={step.as} onChange={(e) => onChange({ ...step, as: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 32) || 'ligne' })} />
      </Field>
      <div className="operations">
        {step.operations.map((o, i) => {
          const cols = columnsBefore(columns, step.operations, i);
          const colList = `${listId}-${i}`;
          return (
            <div className="operation" key={i}>
              <datalist id={colList}>{cols.map((c) => <option key={c} value={c} />)}</datalist>
              <div className="operation-entete">
                <span className="numero">{i + 1}</span>
                <select value={o.op} onChange={(e) => setOp(i, NEW_OP[e.target.value as Operation['op']](step.as, cols))}>
                  {(Object.keys(OPERATION_LABEL) as Operation['op'][]).map((k) => <option key={k} value={k}>{OPERATION_LABEL[k]}</option>)}
                </select>
                <span className="espace" />
                <button type="button" className="btn lien" title="Monter" disabled={i === 0} onClick={() => moveOp(i, -1)}>↑</button>
                <button type="button" className="btn lien" title="Descendre" disabled={i === step.operations.length - 1} onClick={() => moveOp(i, 1)}>↓</button>
                {step.operations.length > 1 && (
                  <button type="button" className="btn lien" title="Retirer l’opération" onClick={() => onChange({ ...step, operations: step.operations.filter((_, j) => j !== i) })}>
                    <IconX />
                  </button>
                )}
              </div>
              {o.op === 'filter' && <ConditionInput value={o.condition} onChange={(condition) => setOp(i, { ...o, condition })} ctx={rc} />}
              {o.op === 'compute' && (
                <>
                  <Field label="Colonne">
                    <input type="text" list={colList} value={o.column} onChange={(e) => setOp(i, { ...o, column: e.target.value })} />
                  </Field>
                  <label className="interrupteur">
                    <input
                      type="checkbox"
                      checked={Boolean(o.cases)}
                      onChange={(e) =>
                        setOp(
                          i,
                          e.target.checked
                            ? { op: 'compute', column: o.column, cases: [{ condition: { match: 'all', rules: [{ left: ref(step.as), op: 'not_empty' }] }, value: lit('') }], otherwise: lit('') }
                            : { op: 'compute', column: o.column, value: lit('') },
                        )
                      }
                    />{' '}
                    Selon des cas (si… alors…)
                  </label>
                  {o.value && <ValueInput value={o.value} onChange={(value) => setOp(i, { ...o, value })} ctx={rc} />}
                  {o.cases?.map((c, k) => (
                    <div className="cas" key={k}>
                      <span className="aide">Si</span>
                      <ConditionInput value={c.condition} onChange={(condition) => setOp(i, { ...o, cases: o.cases!.map((x, j) => (j === k ? { ...x, condition } : x)) })} ctx={rc} />
                      <span className="aide">alors</span>
                      <ValueInput value={c.value} onChange={(value) => setOp(i, { ...o, cases: o.cases!.map((x, j) => (j === k ? { ...x, value } : x)) })} ctx={rc} />
                      {o.cases!.length > 1 && (
                        <button type="button" className="btn lien" onClick={() => setOp(i, { ...o, cases: o.cases!.filter((_, j) => j !== k) })}>
                          <IconX /> retirer ce cas
                        </button>
                      )}
                    </div>
                  ))}
                  {o.cases && (
                    <>
                      <button type="button" className="btn lien" onClick={() => setOp(i, { ...o, cases: [...o.cases!, { condition: o.cases![0].condition, value: lit('') }] })}>
                        <IconPlus /> cas
                      </button>
                      <div className="cas">
                        <span className="aide">Sinon</span>
                        <ValueInput value={o.otherwise} onChange={(otherwise) => setOp(i, { ...o, otherwise })} ctx={rc} />
                      </div>
                    </>
                  )}
                </>
              )}
              {(o.op === 'select' || o.op === 'remove') && <ColumnsInput value={o.columns} onChange={(columns) => setOp(i, { ...o, columns })} listId={colList} />}
              {o.op === 'distinct' && (
                <>
                  <span className="aide">Une seule ligne par valeur de (aucune colonne : lignes identiques) :</span>
                  {o.columns.length ? (
                    <ColumnsInput value={o.columns} onChange={(columns) => setOp(i, { ...o, columns })} listId={colList} />
                  ) : (
                    <button type="button" className="btn lien" onClick={() => setOp(i, { ...o, columns: [cols[0] ?? ''] })}>
                      <IconPlus /> colonne
                    </button>
                  )}
                </>
              )}
              {o.op === 'rename' &&
                o.columns.map((r, k) => (
                  <div className="paire" key={k}>
                    <input type="text" list={colList} value={r.from} onChange={(e) => setOp(i, { ...o, columns: o.columns.map((x, j) => (j === k ? { ...x, from: e.target.value } : x)) })} />
                    <span>→</span>
                    <input type="text" value={r.to} onChange={(e) => setOp(i, { ...o, columns: o.columns.map((x, j) => (j === k ? { ...x, to: e.target.value } : x)) })} />
                    <button type="button" className="btn lien" onClick={() => setOp(i, { ...o, columns: o.columns.length > 1 ? o.columns.filter((_, j) => j !== k) : o.columns })}>
                      <IconX />
                    </button>
                  </div>
                ))}
              {o.op === 'rename' && (
                <button type="button" className="btn lien" onClick={() => setOp(i, { ...o, columns: [...o.columns, { from: cols[0] ?? '', to: '' }] })}>
                  <IconPlus /> colonne
                </button>
              )}
              {o.op === 'sort' && (
                <>
                  {o.by.map((b, k) => (
                    <div className="paire" key={k}>
                      <input type="text" list={colList} value={b.column} onChange={(e) => setOp(i, { ...o, by: o.by.map((x, j) => (j === k ? { ...x, column: e.target.value } : x)) })} />
                      <select value={b.order} onChange={(e) => setOp(i, { ...o, by: o.by.map((x, j) => (j === k ? { ...x, order: e.target.value as 'asc' | 'desc' } : x)) })}>
                        <option value="asc">croissant</option>
                        <option value="desc">décroissant</option>
                      </select>
                      {o.by.length > 1 && (
                        <button type="button" className="btn lien" onClick={() => setOp(i, { ...o, by: o.by.filter((_, j) => j !== k) })}>
                          <IconX />
                        </button>
                      )}
                    </div>
                  ))}
                  {o.by.length < 5 && (
                    <button type="button" className="btn lien" onClick={() => setOp(i, { ...o, by: [...o.by, { column: cols[0] ?? '', order: 'asc' }] })}>
                      <IconPlus /> puis par
                    </button>
                  )}
                </>
              )}
              {o.op === 'group' && (
                <>
                  <span className="aide">Regrouper par (aucune colonne : résumer toute la liste) :</span>
                  {o.by.length ? (
                    <ColumnsInput value={o.by} onChange={(by) => setOp(i, { ...o, by })} listId={colList} />
                  ) : (
                    <button type="button" className="btn lien" onClick={() => setOp(i, { ...o, by: [cols[0] ?? ''] })}>
                      <IconPlus /> colonne
                    </button>
                  )}
                  <span className="aide">Calculs par groupe :</span>
                  {o.aggregates.map((a, k) => (
                    <div className="paire" key={k}>
                      <select
                        value={a.fn}
                        onChange={(e) => setOp(i, { ...o, aggregates: o.aggregates.map((x, j) => (j === k ? { ...x, fn: e.target.value as Aggregate } : x)) })}
                      >
                        {catalog.aggregates.map((f) => <option key={f} value={f}>{AGGREGATE_LABEL[f]}</option>)}
                      </select>
                      <input
                        type="text"
                        list={colList}
                        placeholder={a.fn === 'count' ? '(toutes les lignes)' : 'colonne'}
                        value={a.column ?? ''}
                        onChange={(e) => setOp(i, { ...o, aggregates: o.aggregates.map((x, j) => (j === k ? { ...x, column: e.target.value || undefined } : x)) })}
                      />
                      <span>→</span>
                      <input type="text" value={a.as} onChange={(e) => setOp(i, { ...o, aggregates: o.aggregates.map((x, j) => (j === k ? { ...x, as: e.target.value } : x)) })} />
                      <button type="button" className="btn lien" onClick={() => setOp(i, { ...o, aggregates: o.aggregates.filter((_, j) => j !== k) })}>
                        <IconX />
                      </button>
                    </div>
                  ))}
                  <button type="button" className="btn lien" onClick={() => setOp(i, { ...o, aggregates: [...o.aggregates, { fn: 'sum', column: cols[1] ?? cols[0], as: 'Total' }] })}>
                    <IconPlus /> calcul
                  </button>
                </>
              )}
              {o.op === 'limit' && (
                <div className="paire">
                  <span className="aide">Sauter</span>
                  <input type="number" min={0} value={o.offset} onChange={(e) => setOp(i, { ...o, offset: Math.max(0, Math.trunc(Number(e.target.value) || 0)) })} />
                  <span className="aide">puis garder</span>
                  <input type="number" min={0} value={o.count} onChange={(e) => setOp(i, { ...o, count: Math.max(0, Math.trunc(Number(e.target.value) || 0)) })} />
                  <span className="aide">ligne(s)</span>
                </div>
              )}
            </div>
          );
        })}
      </div>
      {step.operations.length < 20 && (
        <button type="button" className="btn secondaire petit" onClick={() => onChange({ ...step, operations: [...step.operations, NEW_OP.filter(step.as, columns)] })}>
          <IconPlus /> Ajouter une opération
        </button>
      )}
    </>
  );
}
