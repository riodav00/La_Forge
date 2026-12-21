import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError } from '../../../api.ts';
import { ErrorMsg } from '../../../components.tsx';
import { HostsInput } from '../McpTab.tsx';
import {
  emptyOperation,
  FILE_FAMILIES,
  type AuthDef,
  type FileOutput,
  type ConnectorDef,
  type Impact,
  type InputDef,
  type InputType,
  type OperationDef,
  type TestResult,
  type Validation,
} from './types.ts';
import { AuthChain, connectForTest } from './AuthChain.tsx';

interface SkillInfo {
  id: string;
  name: string;
}

/**
 * Formulaire d'un connecteur : création, modification, relecture d'une proposition de l'assistant.
 * La définition est vérifiée en continu par le serveur (mêmes règles que l'enregistrement) ; chaque opération
 * peut être essayée telle qu'elle est à l'écran, avant enregistrement. Mode expert : YAML de ce seul connecteur.
 */
export function ConnectorEditor(props: {
  initial: ConnectorDef;
  mode: 'create' | 'update';
  baseVersion?: number;
  source?: 'manual' | 'assistant';
  draftId?: string;
  onSaved: (r: { id: string; version: number; rescanAdvised?: boolean }) => void;
  onCancel?: () => void;
}) {
  const [value, setValue] = useState<ConnectorDef>(props.initial);
  const [validation, setValidation] = useState<Validation | null>(null);
  const [expert, setExpert] = useState(false);
  const [yaml, setYaml] = useState('');
  const [comment, setComment] = useState(props.source === 'assistant' ? 'Proposé par l’assistant IA, relu' : '');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => {
    api<{ skills: SkillInfo[] }>('/api/admin/capabilities').then((d) => setSkills(d.skills), () => undefined);
  }, []);

  // Vérification continue (même schéma que l'enregistrement), et impact sur la version en vigueur.
  useEffect(() => {
    if (expert) return;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      api<Validation>('/api/admin/connectors/validate', { body: { connector: value } }).then(setValidation, (e) => setValidation({ ok: false, problems: [(e as Error).message] }));
    }, 500);
    return () => window.clearTimeout(timer.current);
  }, [value, expert]);

  const set = (patch: Partial<ConnectorDef>) => setValue((v) => ({ ...v, ...patch }));
  // Les références des identifiants suivent l'identifiant du connecteur tant qu'elles portent le nom par défaut.
  const renameId = (id: string) =>
    setValue((v) => {
      const from = refPrefix(v.id);
      const to = refPrefix(id);
      const auth = Object.fromEntries(
        Object.entries(v.auth).map(([k, x]) => [k, typeof x === 'string' && x.startsWith(`${from}_`) ? `${to}${x.slice(from.length)}` : x]),
      ) as AuthDef;
      return { ...v, id, auth };
    });
  const setOp = (i: number, op: OperationDef) => setValue((v) => ({ ...v, operations: v.operations.map((o, j) => (j === i ? op : o)) }));

  const openExpert = async () => {
    setError(null);
    const r = await api<Validation>('/api/admin/connectors/validate', { body: { connector: value } });
    setYaml(r.yaml ?? JSON.stringify(value, null, 2));
    setExpert(true);
  };
  const applyYaml = async () => {
    setError(null);
    const r = await api<Validation>('/api/admin/connectors/validate', { body: { yaml } });
    if (!r.ok || !r.connector) {
      setValidation(r);
      return;
    }
    setValue(r.connector);
    setExpert(false);
  };

  const save = async () => {
    setError(null);
    setSaving(true);
    try {
      const source = expert ? 'expert' : (props.source ?? 'manual');
      const body = expert ? { yaml, comment, source, draftId: props.draftId } : { connector: value, comment, source, draftId: props.draftId };
      const r =
        props.mode === 'create'
          ? await api<{ id: string; version: number }>('/api/admin/connectors', { body })
          : await api<{ id: string; version: number; rescanAdvised: boolean }>(`/api/admin/connectors/${value.id}`, { method: 'PUT', body: { ...body, baseVersion: props.baseVersion } });
      props.onSaved(r);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const problems = validation?.problems ?? [];
  return (
    <div className="editeur-connecteur">
      <div className="actions" style={{ justifyContent: 'flex-end', marginTop: 0 }}>
        {expert ? (
          <>
            <span className="aide">Mode expert : YAML de ce seul connecteur (même contenu que le formulaire).</span>
            <button className="btn secondaire petit" onClick={applyYaml}>Revenir au formulaire</button>
          </>
        ) : (
          <button className="btn lien" onClick={openExpert}>Modifier en YAML (expert)</button>
        )}
      </div>

      {expert ? (
        <textarea className="code" value={yaml} onChange={(e) => setYaml(e.target.value)} spellCheck={false} />
      ) : (
        <>
          <section className="carte">
            <h3>Identité</h3>
            <div className="grille-champs">
              <Field label="Identifiant" hint={props.mode === 'update' ? 'Ne change plus : les outils l’utilisent.' : 'minuscules et tirets, ex. « geocodage »'}>
                <input type="text" value={value.id} disabled={props.mode === 'update'} onChange={(e) => renameId(e.target.value.trim())} />
              </Field>
              <Field label="Nom affiché">
                <input type="text" value={value.name} onChange={(e) => set({ name: e.target.value })} />
              </Field>
              <Field label="Fournisseur" hint="éditeur du service, affiché aux utilisateurs">
                <input type="text" value={value.provider ?? ''} onChange={(e) => set({ provider: e.target.value })} />
              </Field>
              <Field label="Types de service" hint="mots-clés séparés par des virgules, ex. « Mail, Messagerie » : on retrouve le connecteur en les cherchant">
                <ListInput value={value.serviceTypes ?? []} onChange={(serviceTypes) => set({ serviceTypes: serviceTypes.length ? serviceTypes : undefined })} />
              </Field>
              <Field label="Version de l’API" hint="ex. 1.0.0, v2 : repère quand le fournisseur fait évoluer son service">
                <input type="text" value={value.apiVersion ?? ''} onChange={(e) => set({ apiVersion: e.target.value || undefined })} />
              </Field>
            </div>
            <Field label="Description">
              <textarea style={{ minHeight: 60 }} value={value.description ?? ''} onChange={(e) => set({ description: e.target.value })} />
            </Field>
            <Field label="Documentation de référence" hint="lien Swagger ou page du fournisseur">
              <input type="text" value={value.docsUrl ?? ''} onChange={(e) => set({ docsUrl: e.target.value || undefined })} />
            </Field>
          </section>

          <section className="carte">
            <h3>Accès au service</h3>
            <Field label="Adresse de base (HTTPS)">
              <input type="text" value={value.baseUrl} onChange={(e) => set({ baseUrl: e.target.value.trim() })} />
            </Field>
            <AuthEditor auth={value.auth} connectorId={value.id} onChange={(auth) => set({ auth })} />
            <AuthChain
              connector={value}
              invalidReason={
                !validation ? 'Vérification de la définition…' : validation.ok ? null : 'Complétez ou corrigez d’abord la définition (problèmes signalés en bas de page) : la chaîne sera alors vérifiée.'
              }
            />
            <div className="grille-champs">
              <Field label="Délai maximal (ms)">
                <NumberInput value={value.timeoutMs} onChange={(timeoutMs) => set({ timeoutMs })} />
              </Field>
              <Field label="Nouvelles tentatives (0 à 3)" hint="si le service ne répond pas à temps, est injoignable ou momentanément indisponible ; jamais sur un refus">
                <NumberInput value={value.retry?.attempts} onChange={(attempts) => set({ retry: { ...value.retry, attempts } })} />
              </Field>
              <Field label="Attente avant nouvel essai (ms)" hint="doublée à chaque essai ; l'attente demandée par le service (Retry-After) prime">
                <NumberInput value={value.retry?.backoffMs} onChange={(backoffMs) => set({ retry: { ...value.retry, backoffMs } })} />
              </Field>
              <Field label="Taille maximale de réponse (Ko)">
                <NumberInput value={value.maxResponseKb} onChange={(maxResponseKb) => set({ maxResponseKb })} />
              </Field>
              <Field label="Liens sûrs pour les agents (facultatif)" hint="domaines séparés par des virgules (ex. « api.exemple.fr, *.exemple.fr ») : un lien vers eux, seul dans un champ de réponse, parvient aux agents au lieu d’être masqué">
                <HostsInput value={value.safeLinkHosts} onChange={(safeLinkHosts) => set({ safeLinkHosts })} />
              </Field>
              <Field label="Appels par minute et par utilisateur">
                <NumberInput value={value.limits?.perUserPerMinute} onChange={(n) => set({ limits: { ...value.limits, perUserPerMinute: n } })} />
              </Field>
              <Field label="Appels par jour et par utilisateur">
                <NumberInput value={value.limits?.perUserPerDay} onChange={(n) => set({ limits: { ...value.limits, perUserPerDay: n } })} />
              </Field>
              <Field label="Appels par seconde vers le service" hint="tous utilisateurs confondus : respectez la limite du fournisseur">
                <NumberInput value={value.limits?.maxPerSecond} onChange={(n) => set({ limits: { ...value.limits, maxPerSecond: n } })} />
              </Field>
            </div>
            <div className="champ">
              Utilisable par
              <label className="case">
                <input type="checkbox" checked={!value.usableBy} onChange={(e) => set({ usableBy: e.target.checked ? undefined : ['apps', 'workflows', 'agents'] })} />
                Règle des skills ci-dessous (les valeurs « workflows » et « agents » ouvrent le connecteur à ces outils)
              </label>
              {value.usableBy && (
                <div className="cases">
                  {([['apps', 'Applications (lectures seulement)'], ['workflows', 'Workflows'], ['agents', 'Agents IA']] as const).map(([k, label]) => (
                    <label className="case" key={k}>
                      <input
                        type="checkbox"
                        checked={value.usableBy!.includes(k)}
                        disabled={value.usableBy!.length === 1 && value.usableBy!.includes(k)}
                        onChange={(e) => set({ usableBy: e.target.checked ? [...value.usableBy!, k] : value.usableBy!.filter((x) => x !== k) })}
                      />
                      {label}
                    </label>
                  ))}
                </div>
              )}
            </div>
            <div className="champ">
              Skills autorisés
              <label className="case">
                <input type="checkbox" checked={!value.skills} onChange={(e) => set({ skills: e.target.checked ? undefined : skills.map((s) => s.id) })} />
                Tous les skills qui ouvrent l’accès « Connecteurs du catalogue » (<Link to="/admin/acces">Accès des outils</Link>)
              </label>
              {value.skills && (
                <div className="cases">
                  {skills.map((s) => (
                    <label className="case" key={s.id}>
                      <input
                        type="checkbox"
                        checked={value.skills!.includes(s.id)}
                        onChange={(e) => set({ skills: e.target.checked ? [...value.skills!, s.id] : value.skills!.filter((x) => x !== s.id) })}
                      />
                      {s.name}
                    </label>
                  ))}
                </div>
              )}
            </div>
          </section>

          <section className="carte">
            <div className="titre-section">
              <h3>Opérations ({value.operations.length})</h3>
              <button className="btn secondaire petit" onClick={() => set({ operations: [...value.operations, emptyOperation(value.operations.length + 1)] })}>
                Ajouter une opération
              </button>
            </div>
            <p className="aide">
              Lecture seule (GET). Chaque opération devient « {value.id || 'connecteur'}.identifiant » dans le code des outils. Sans restriction, l’outil reçoit la
              réponse complète du service.
            </p>
            {value.operations.map((op, i) => (
              <OperationEditor
                key={i}
                op={op}
                connector={value}
                valid={Boolean(validation?.ok)}
                onChange={(o) => setOp(i, o)}
                onRemove={value.operations.length > 1 ? () => set({ operations: value.operations.filter((_, j) => j !== i) }) : undefined}
              />
            ))}
          </section>
        </>
      )}

      <section className="carte barre-enregistrement">
        {problems.length > 0 ? (
          <div className="message attention">
            <strong>À corriger avant d’enregistrer :</strong>
            <ul>{problems.map((p) => <li key={p}>{p}</li>)}</ul>
          </div>
        ) : validation?.ok ? (
          <div className="message ok">Définition valide.</div>
        ) : null}
        {validation?.impact && <ImpactView impact={validation.impact} />}
        <Field label="Commentaire de version">
          <input type="text" value={comment} onChange={(e) => setComment(e.target.value)} placeholder="ex. passage à la version 2 de l’API" />
        </Field>
        <ErrorMsg error={error} />
        <div className="actions">
          <button className="btn" disabled={saving || (!expert && !validation?.ok)} onClick={save}>
            {saving ? 'Enregistrement…' : props.mode === 'create' ? 'Créer le connecteur (coupé)' : 'Enregistrer une nouvelle version'}
          </button>
          {props.onCancel && <button className="btn secondaire" onClick={props.onCancel}>Annuler</button>}
          {props.mode === 'create' && <span className="aide">Il restera coupé jusqu’à ce que vous l’activiez, après l’avoir essayé.</span>}
        </div>
      </section>
    </div>
  );
}

export function ImpactView({ impact }: { impact: Impact }) {
  const changes = impact.operations;
  if (!impact.connector.length && !changes.length) return <div className="message info">Aucun changement par rapport à la version en vigueur.</div>;
  const breaking = changes.filter((c) => c.breaking.length);
  const tools = new Map(breaking.flatMap((c) => c.tools ?? []).map((t) => [t.id, t]));
  return (
    <div className={`message ${breaking.length ? 'attention' : 'info'}`}>
      <strong>Changements par rapport à la version en vigueur</strong>
      <ul>
        {impact.connector.map((c) => <li key={c}>{c}</li>)}
        {changes.map((c) => (
          <li key={`${c.kind}-${c.id}`}>
            <span className="mono">{c.id}</span>{' '}
            {c.kind === 'added' ? <span className="badge published">ajoutée</span> : c.kind === 'removed' ? <span className="badge revoked">retirée</span> : <span className="badge info">modifiée</span>}
            {c.breaking.length > 0 && <> — <strong>peut casser les outils :</strong> {c.breaking.join(' ; ')}</>}
            {c.details.length > 0 && <span className="aide"> — {c.details.join(' ; ')}</span>}
          </li>
        ))}
      </ul>
      {tools.size > 0 && (
        <p style={{ margin: '6px 0 0' }}>
          Outils publiés concernés : {[...tools.values()].map((t, i) => <span key={t.id}>{i ? ', ' : ''}<Link to={`/outils/${t.id}`}>{t.name}</Link></span>)}. Après
          enregistrement, relancez le <Link to="/admin/regles">rescan</Link> : ils seront recontrôlés et, si besoin, mis en quarantaine.
        </p>
      )}
    </div>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="champ">
      <span>{label}</span>
      {children}
      {hint && <span className="aide indication">{hint}</span>}
    </label>
  );
}

function NumberInput({ value, onChange, placeholder }: { value: number | undefined; onChange: (n: number | undefined) => void; placeholder?: string }) {
  return (
    <input
      type="number"
      value={value ?? ''}
      placeholder={placeholder}
      onChange={(e) => onChange(e.target.value === '' ? undefined : Number(e.target.value))}
    />
  );
}

/**
 * Liste saisie comme du texte séparé par des virgules. Le texte reste tel quel pendant la frappe
 * (sinon la virgule tout juste tapée disparaît) ; la liste suit à chaque changement.
 */
function ListInput({ value, onChange }: { value: string[]; onChange: (v: string[]) => void }) {
  const [text, setText] = useState(value.join(', '));
  const parse = (t: string) => t.split(',').map((s) => s.trim()).filter(Boolean);
  // Valeur changée ailleurs (mode expert, assistant) : on reprend son texte.
  useEffect(() => {
    if (parse(text).join('|') !== value.join('|')) setText(value.join(', '));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value.join('|')]);
  return (
    <input
      type="text"
      value={text}
      onChange={(e) => {
        setText(e.target.value);
        onChange(parse(e.target.value));
      }}
    />
  );
}

const refPrefix = (connectorId: string) => `CONNECTOR_${(connectorId || 'API').toUpperCase().replace(/[^A-Z0-9]/g, '_')}`.slice(0, 50);

function AuthEditor({ auth, connectorId, onChange }: { auth: AuthDef; connectorId: string; onChange: (a: AuthDef) => void }) {
  const prefix = refPrefix(connectorId);
  const secret = `${prefix}_KEY`;
  const oauth = { tokenUrl: 'https://', clientId: `${prefix}_CLIENT_ID`, clientAuth: 'basic' as const, scopes: [] as string[] };
  const change = (type: AuthDef['type']) =>
    onChange(
      type === 'api-key'
        ? { type, in: 'header', name: 'X-Api-Key', secret }
        : type === 'bearer'
          ? { type, secret }
          : type === 'oauth2-client-credentials'
            ? { type, ...oauth, clientSecret: `${prefix}_CLIENT_SECRET` }
            : type === 'oauth2-authorization-code'
              ? { type, ...oauth, authorizeUrl: 'https://', clientSecret: `${prefix}_CLIENT_SECRET` }
              : type === 'entra-delegated'
                ? { type, scopes: ['User.Read'] }
                : { type: 'none' },
    );
  return (
    <div className="grille-champs">
      <Field label="Authentification">
        <select value={auth.type} onChange={(e) => change(e.target.value as AuthDef['type'])}>
          <option value="none">Aucune (API publique)</option>
          <option value="api-key">Clé d’API</option>
          <option value="bearer">Jeton applicatif (Bearer)</option>
          <option value="oauth2-client-credentials">OAuth 2.0 — compte de la Forge (Client Credentials)</option>
          <option value="oauth2-authorization-code">OAuth 2.0 — compte de chaque utilisateur (Authorization Code)</option>
          <option value="entra-delegated">Entra ID, droits délégués (pas encore opérationnel)</option>
        </select>
      </Field>
      {auth.type === 'api-key' && (
        <>
          <Field label="Transmise dans">
            <select value={auth.in} onChange={(e) => onChange({ ...auth, in: e.target.value as 'header' | 'query' })}>
              <option value="header">un en-tête</option>
              <option value="query">un paramètre de l’adresse</option>
            </select>
          </Field>
          <Field label={auth.in === 'header' ? 'Nom de l’en-tête' : 'Nom du paramètre'}>
            <input type="text" value={auth.name} onChange={(e) => onChange({ ...auth, name: e.target.value })} />
          </Field>
        </>
      )}
      {(auth.type === 'oauth2-client-credentials' || auth.type === 'oauth2-authorization-code') && <OAuthEditor auth={auth} prefix={prefix} onChange={onChange} />}
      {auth.type === 'entra-delegated' && (
        <Field label="Étendues (scopes)" hint="séparées par des virgules">
          <ListInput value={auth.scopes} onChange={(scopes) => onChange({ ...auth, scopes })} />
        </Field>
      )}
    </div>
  );
}

type OAuthDef = Extract<AuthDef, { type: 'oauth2-client-credentials' | 'oauth2-authorization-code' }>;

/**
 * OAuth 2.0 : adresses du fournisseur, présentation du client, étendues. L'identifiant et le secret du client ne sont
 * pas saisis ici : la fiche ne porte que leur référence ; leurs valeurs se saisissent dans la chaîne d'authentification,
 * qui les fait chiffrer par le serveur.
 */
function OAuthEditor({ auth, prefix, onChange }: { auth: OAuthDef; prefix: string; onChange: (a: AuthDef) => void }) {
  const code = auth.type === 'oauth2-authorization-code';
  const set = (patch: Partial<OAuthDef>) => onChange({ ...auth, ...patch } as AuthDef);
  const opt = (v: string) => (v.trim() ? v.trim() : undefined);
  return (
    <>
      {code && (
        <Field label="Adresse d’autorisation" hint="page du fournisseur où l’utilisateur se connecte (HTTPS)">
          <input type="text" inputMode="url" value={auth.authorizeUrl} onChange={(e) => set({ authorizeUrl: e.target.value.trim() })} />
        </Field>
      )}
      <Field label="Adresse du jeton" hint="point de jeton du fournisseur (HTTPS)">
        <input type="text" inputMode="url" value={auth.tokenUrl} onChange={(e) => set({ tokenUrl: e.target.value.trim() })} />
      </Field>
      {!auth.clientId.startsWith('CONNECTOR_') && (
        <Field label="Identifiant du client (en clair dans la fiche)" hint="ancienne saisie : préférez la saisie chiffrée">
          <div className="actions" style={{ marginTop: 0 }}>
            <input type="text" value={auth.clientId} onChange={(e) => set({ clientId: e.target.value.trim() })} />
            <button className="btn lien" type="button" onClick={() => set({ clientId: `${prefix}_CLIENT_ID` })}>
              Le saisir chiffré
            </button>
          </div>
        </Field>
      )}
      {code && (
        <Field label="Type de client" hint="un client public n’a pas de secret : seul PKCE le protège">
          <select
            value={auth.clientSecret ? 'confidentiel' : 'public'}
            onChange={(e) => set({ clientSecret: e.target.value === 'public' ? undefined : `${prefix}_CLIENT_SECRET` })}
          >
            <option value="confidentiel">confidentiel (Client ID + Client secret)</option>
            <option value="public">public (Client ID seul)</option>
          </select>
        </Field>
      )}
      <Field label="Présentation du client">
        <select value={auth.clientAuth ?? 'basic'} onChange={(e) => set({ clientAuth: e.target.value as 'basic' | 'body' })}>
          <option value="basic">en-tête Authorization (Basic, recommandé)</option>
          <option value="body">dans le corps de la demande</option>
        </select>
      </Field>
      <Field label="Étendues (scopes)" hint="séparées par des virgules ; demandez la lecture seule">
        <ListInput value={auth.scopes} onChange={(scopes) => set({ scopes })} />
      </Field>
      <Field label="Audience" hint="facultatif, si le fournisseur l’exige">
        <input type="text" value={auth.params?.audience ?? ''} onChange={(e) => set({ params: clean({ ...auth.params, audience: opt(e.target.value) }) })} />
      </Field>
      <Field label="Ressource (RFC 8707)" hint="facultatif">
        <input type="text" value={auth.params?.resource ?? ''} onChange={(e) => set({ params: clean({ ...auth.params, resource: opt(e.target.value) }) })} />
      </Field>
      {code && (
        <Field label="Adresse de révocation (RFC 7009)" hint="facultatif : à la déconnexion, l’autorisation est aussi retirée chez le fournisseur">
          <input type="text" inputMode="url" value={auth.revokeUrl ?? ''} onChange={(e) => set({ revokeUrl: opt(e.target.value) })} />
        </Field>
      )}
    </>
  );
}

function clean(p: { audience?: string; resource?: string }) {
  const out = Object.fromEntries(Object.entries(p).filter(([, v]) => v));
  return Object.keys(out).length ? out : undefined;
}

const TYPES: { value: InputType; label: string }[] = [
  { value: 'string', label: 'texte' },
  { value: 'integer', label: 'entier' },
  { value: 'number', label: 'nombre' },
  { value: 'boolean', label: 'oui/non' },
];

function OperationEditor(props: { op: OperationDef; connector: ConnectorDef; valid: boolean; onChange: (o: OperationDef) => void; onRemove?: () => void }) {
  const { op, onChange } = props;
  const [open, setOpen] = useState(false);
  const set = (patch: Partial<OperationDef>) => onChange({ ...op, ...patch });
  const inputs = Object.entries(op.input);
  const setInputs = (rows: [string, InputDef][]) => set({ input: Object.fromEntries(rows) });
  const setInput = (i: number, name: string, def: InputDef) => setInputs(inputs.map((r, j) => (j === i ? [name, def] : r)));
  const lines = (s: string) => s.split('\n').map((l) => l.trim()).filter(Boolean);
  const [example, setExample] = useState(JSON.stringify(op.example ?? {}, null, 2));
  const [exampleError, setExampleError] = useState(false);

  return (
    <div className="op-editeur">
      <div className="titre-section" onClick={() => setOpen(!open)} style={{ cursor: 'pointer' }}>
        <div>
          <strong>{op.label || 'Nouvelle opération'}</strong> <span className="mono aide">{props.connector.id}.{op.id}</span>{' '}
          <span className="mono aide">{op.method ?? 'GET'} {op.path}</span>
          {op.effect === 'write' && <> <span className="badge warning">modifie le service</span></>}
          {op.withFolderData && <> <span className="badge warning">utilisable avec un dossier lu</span></>}
        </div>
        <span className="aide">{inputs.length} entrée(s) · {open ? 'replier' : 'modifier'}</span>
      </div>
      {open && (
        <>
          <div className="grille-champs">
            <Field label="Identifiant" hint="minuscules, chiffres, « _ »">
              <input type="text" value={op.id} onChange={(e) => set({ id: e.target.value.trim() })} />
            </Field>
            <Field label="Libellé">
              <input type="text" value={op.label} onChange={(e) => set({ label: e.target.value })} />
            </Field>
            <Field label="Chemin" hint="relatif à l’adresse de base ; « {nom} » = entrée obligatoire">
              <input type="text" value={op.path} onChange={(e) => set({ path: e.target.value.trim() })} />
            </Field>
            <Field label="Méthode" hint="GET lit ; les autres modifient le service">
              <select
                value={op.method ?? 'GET'}
                onChange={(e) => {
                  const method = e.target.value as NonNullable<OperationDef['method']>;
                  // GET lit, les autres modifient : l'effet suit la méthode, et les entrées d'une lecture repartent dans l'adresse.
                  set(method === 'GET'
                    ? { method, effect: 'read', input: Object.fromEntries(Object.entries(op.input).map(([k, d]) => [k, { ...d, in: undefined }])) }
                    : { method, effect: 'write' });
                }}
              >
                {(['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const).map((m) => <option key={m} value={m}>{m}</option>)}
              </select>
            </Field>
          </div>
          {op.effect === 'write' && (
            <div className="message attention">
              Opération qui modifie le service : jamais ouverte aux applications ; dans un agent, l’utilisateur confirme chaque appel ; dans un workflow, elle n’est pas faite en simulation et n’est jamais rejouée en cas d’échec.
            </div>
          )}
          <Field label="Description" hint="ce que fait la fonction et ce qu’elle renvoie (lue par l’IA qui écrit les outils)">
            <textarea style={{ minHeight: 60 }} value={op.description ?? ''} onChange={(e) => set({ description: e.target.value })} />
          </Field>
          <label className="case">
            <input type="checkbox" checked={Boolean(op.withFolderData)} onChange={(e) => set({ withFolderData: e.target.checked })} />
            Utilisable par un outil qui lit aussi un dossier de l’utilisateur (des données lues pourront partir vers ce service)
          </label>

          <h4>Entrées acceptées</h4>
          <p className="aide">Tout autre paramètre sera refusé. « Paramètre envoyé » : nom attendu par l’API, s’il diffère.</p>
          <div className="tableau" style={{ maxHeight: 'none' }}>
            <table className="table-entrees">
              <thead>
                <tr>
                  <th>Nom</th><th>Type</th><th>Libellé</th><th>Oblig.</th><th>Paramètre envoyé</th>{op.effect === 'write' && <th>Envoyé dans</th>}<th>Contraintes</th><th />
                </tr>
              </thead>
              <tbody>
                {inputs.map(([name, def], i) => (
                  <InputRow key={i} name={name} def={def} write={op.effect === 'write'} onChange={(n, d) => setInput(i, n, d)} onRemove={() => setInputs(inputs.filter((_, j) => j !== i))} />
                ))}
              </tbody>
            </table>
          </div>
          <button className="btn lien" onClick={() => setInputs([...inputs, [`entree_${inputs.length + 1}`, { type: 'string', label: '', required: false }]])}>
            + Ajouter une entrée
          </button>

          <FileOutputFields op={op} set={set} />
          <div className="deux-colonnes">
            <Field label="Champs utiles de la réponse" hint="un par ligne, avec leur signification ; documentation pour l’IA, ne filtre rien">
              <textarea style={{ minHeight: 120 }} value={(op.output.fields ?? []).join('\n')} onChange={(e) => set({ output: { ...op.output, fields: lines(e.target.value).length ? lines(e.target.value) : undefined } })} />
            </Field>
            <Field label="Restreindre la réponse (facultatif)" hint={op.output.file ? 'sans objet pour une fonction qui renvoie un fichier' : 'un chemin par ligne, ex. results[].siren ; vide = réponse complète'}>
              <textarea style={{ minHeight: 120 }} className="mono" value={(op.output.pick ?? []).join('\n')} onChange={(e) => set({ output: { ...op.output, pick: lines(e.target.value).length ? lines(e.target.value) : undefined } })} />
            </Field>
          </div>
          <Field label="Exemple d’appel (JSON)" hint="documentation pour l’IA et valeur du bouton « Tester »">
            <textarea
              className="mono"
              style={{ minHeight: 70 }}
              value={example}
              onChange={(e) => {
                setExample(e.target.value);
                try {
                  const v = JSON.parse(e.target.value || '{}') as Record<string, unknown>;
                  setExampleError(false);
                  set({ example: Object.keys(v).length ? v : undefined });
                } catch {
                  setExampleError(true);
                }
              }}
            />
          </Field>
          {exampleError && <div className="message attention">Exemple : JSON invalide.</div>}
          <TestPanel
            operation={`${props.connector.id}.${op.id}`}
            example={op.example}
            connector={props.valid ? props.connector : undefined}
            definition={props.valid ? props.connector : undefined}
            disabledReason={props.valid ? null : 'Corrigez d’abord la définition.'}
          />
          {props.onRemove && (
            <div className="actions">
              <button className="btn secondaire petit" onClick={props.onRemove}>Retirer cette opération</button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function InputRow({ name, def, write, onChange, onRemove }: { name: string; def: InputDef; write: boolean; onChange: (n: string, d: InputDef) => void; onRemove: () => void }) {
  const set = (patch: Partial<InputDef>) => onChange(name, { ...def, ...patch });
  const num = (v: string) => (v === '' ? undefined : Number(v));
  const isText = def.type === 'string';
  const isNum = def.type === 'integer' || def.type === 'number';
  return (
    <tr>
      <td><input type="text" className="mono" value={name} onChange={(e) => onChange(e.target.value.trim(), def)} /></td>
      <td>
        <select value={def.type} onChange={(e) => set({ type: e.target.value as InputType })}>
          {TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
        </select>
      </td>
      <td><input type="text" value={def.label} onChange={(e) => set({ label: e.target.value })} /></td>
      <td><input type="checkbox" checked={Boolean(def.required)} onChange={(e) => set({ required: e.target.checked })} /></td>
      <td><input type="text" className="mono" value={def.param ?? ''} placeholder={name} onChange={(e) => set({ param: e.target.value.trim() || undefined })} /></td>
      {write && (
        <td>
          <select value={def.in ?? 'query'} onChange={(e) => set({ in: e.target.value === 'body' ? 'body' : undefined })}>
            <option value="query">l’adresse</option>
            <option value="body">le corps JSON</option>
          </select>
        </td>
      )}
      <td className="contraintes">
        {isText && (
          <>
            <input type="number" title="longueur minimale" placeholder="min." value={def.minLength ?? ''} onChange={(e) => set({ minLength: num(e.target.value) })} />
            <input type="number" title="longueur maximale" placeholder="max. (200)" value={def.maxLength ?? ''} onChange={(e) => set({ maxLength: num(e.target.value) })} />
            <input type="text" className="mono" title="format (expression régulière)" placeholder="format" value={def.pattern ?? ''} onChange={(e) => set({ pattern: e.target.value || undefined })} />
          </>
        )}
        {isNum && (
          <>
            <input type="number" title="minimum" placeholder="min." value={def.min ?? ''} onChange={(e) => set({ min: num(e.target.value) })} />
            <input type="number" title="maximum" placeholder="max." value={def.max ?? ''} onChange={(e) => set({ max: num(e.target.value) })} />
          </>
        )}
        {def.type !== 'boolean' && (
          <input
            type="text"
            title="valeurs permises, séparées par des virgules"
            placeholder="valeurs permises"
            value={(def.enum ?? []).join(', ')}
            onChange={(e) => {
              const vals = e.target.value.split(',').map((s) => s.trim()).filter(Boolean);
              set({ enum: vals.length ? vals.map((v) => (isNum && !Number.isNaN(Number(v)) ? Number(v) : v)) : undefined });
            }}
          />
        )}
      </td>
      <td><button className="btn lien" title="Retirer cette entrée" onClick={onRemove}>✕</button></td>
    </tr>
  );
}

/**
 * Essai réel d'une opération ; avec « connector » : définition telle qu'à l'écran, pas encore enregistrée.
 * « definition » : celle sur laquelle l'administrateur se connecte quand le service demande son compte.
 */
export function TestPanel(props: {
  operation: string;
  example?: Record<string, unknown>;
  connector?: ConnectorDef;
  definition?: ConnectorDef;
  disabledReason?: string | null;
}) {
  const [input, setInput] = useState(JSON.stringify(props.example ?? {}, null, 2));
  const [result, setResult] = useState<TestResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [needsLogin, setNeedsLogin] = useState(false);
  const [needsSetup, setNeedsSetup] = useState(false);
  const [busy, setBusy] = useState(false);
  const exampleKey = JSON.stringify(props.example ?? {});
  useEffect(() => setInput(JSON.stringify(props.example ?? {}, null, 2)), [exampleKey]);

  const test = async () => {
    setError(null);
    setResult(null);
    setNeedsLogin(false);
    setNeedsSetup(false);
    setBusy(true);
    try {
      setResult(await api('/api/admin/connectors/test', { body: { operation: props.operation, input: JSON.parse(input || '{}'), ...(props.connector ? { connector: props.connector } : {}) } }));
    } catch (e) {
      setError(e instanceof SyntaxError ? 'Paramètres : JSON invalide.' : (e as Error).message);
      setNeedsLogin(e instanceof ApiError && e.code === 'consent_required' && Boolean(props.definition));
      setNeedsSetup(e instanceof ApiError && e.code === 'unavailable' && Boolean(props.definition) && props.definition!.auth.type !== 'none');
    } finally {
      setBusy(false);
    }
  };
  // Le service demande le compte de l'administrateur : connexion dans une fenêtre, puis le même essai est relancé.
  const loginAndRetry = async () => {
    setError(null);
    setBusy(true);
    try {
      await connectForTest(props.definition!);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
      return;
    }
    setBusy(false);
    await test();
  };

  return (
    <div className="essai-operation">
      <label className="champ">
        Paramètres d’essai (JSON)
        <textarea className="code" style={{ minHeight: 80 }} value={input} onChange={(e) => setInput(e.target.value)} spellCheck={false} />
      </label>
      <div className="actions">
        <button className="btn petit" disabled={busy || Boolean(props.disabledReason)} onClick={test}>{busy ? 'Appel en cours…' : 'Tester l’appel'}</button>
        {props.disabledReason && <span className="aide">{props.disabledReason}</span>}
        {props.connector && !props.disabledReason && <span className="aide">Essai de la définition affichée, avant enregistrement.</span>}
      </div>
      <ErrorMsg error={error} />
      {needsSetup && props.definition && (
        <AuthChain connector={props.definition} intro="L’essai demande d’abord une authentification complète : voici ce qui manque." />
      )}
      {needsLogin && (
        <div className="actions">
          <button className="btn petit" disabled={busy} onClick={loginAndRetry}>Me connecter et relancer l’essai</button>
          <span className="aide">Ce service demande votre propre compte : la connexion sert ensuite à tous vos essais et outils.</span>
        </div>
      )}
      {result && (
        <>
          {result.file ? (
            <div className="message ok">
              Réponse HTTP {result.status} en {result.durationMs} ms : fichier accepté par la Forge, « {result.file.name} » ({result.file.type}, {Math.max(1, Math.round(result.file.size / 1024))} Ko).
              L’outil le reçoit comme un fichier{result.value !== null ? ', avec ces autres informations :' : '.'}
            </div>
          ) : (
            <div className="message ok">
              Réponse HTTP {result.status} en {result.durationMs} ms ({Math.round(result.bytes / 1024)} Ko reçus) ; voici exactement ce que l’outil reçoit :
            </div>
          )}
          {(!result.file || result.value !== null) && <pre className="code" style={{ maxHeight: 320 }}>{JSON.stringify(result.value, null, 2)}</pre>}
        </>
      )}
    </div>
  );
}

/** Fonction qui renvoie un fichier (ADR-005) : où le trouver dans la réponse, types acceptés, taille. */
function FileOutputFields({ op, set }: { op: OperationDef; set: (patch: Partial<OperationDef>) => void }) {
  const f = op.output.file;
  const setFile = (file: FileOutput | undefined) => {
    const { file: _old, pick: _pick, ...rest } = op.output;
    set({ output: { ...rest, ...(file ? { file } : op.output.pick ? { pick: op.output.pick } : {}) } });
  };
  const types = f?.types ?? FILE_FAMILIES.map(([k]) => k);
  return (
    <div className="bloc-reglage">
      <label className="case">
        <input type="checkbox" checked={Boolean(f)} disabled={op.method !== 'GET'} onChange={(e) => setFile(e.target.checked ? { field: 'data', encoding: 'base64url' } : undefined)} />
        Renvoie un fichier (pièce jointe, export, document) : la Forge le contrôle d’après son contenu — macros, PDF actifs et autres types refusés
      </label>
      {f && (
        <>
          <div className="deux-colonnes">
            <Field label="Où est le fichier" hint="dans un champ de la réponse JSON, encodé ; ou la réponse elle-même (contenu brut)">
              <select value={f.field !== undefined ? 'field' : 'raw'} onChange={(e) => setFile(e.target.value === 'raw' ? { types: f.types, maxKb: f.maxKb } : { ...f, field: 'data', encoding: 'base64url' })}>
                <option value="field">Dans un champ de la réponse JSON</option>
                <option value="raw">La réponse est le fichier</option>
              </select>
            </Field>
            {f.field !== undefined && (
              <Field label="Encodage">
                <select value={f.encoding ?? 'base64url'} onChange={(e) => setFile({ ...f, encoding: e.target.value as FileOutput['encoding'] })}>
                  <option value="base64url">base64url (Gmail, Google…)</option>
                  <option value="base64">base64</option>
                </select>
              </Field>
            )}
          </div>
          {f.field !== undefined && (
            <div className="deux-colonnes">
              <Field label="Champ du fichier" hint="chemin, ex. data ou contenu.fichier">
                <input className="mono" value={f.field} onChange={(e) => setFile({ ...f, field: e.target.value.trim() })} />
              </Field>
              <Field label="Champ du nom (facultatif)" hint="sinon, le nom proposé par l’outil, ou « fichier »">
                <input className="mono" value={f.nameField ?? ''} onChange={(e) => setFile({ ...f, nameField: e.target.value.trim() || undefined })} />
              </Field>
            </div>
          )}
          <Field label="Types acceptés">
            <div>
              {FILE_FAMILIES.map(([k, label]) => (
                <label key={k} className="case">
                  <input
                    type="checkbox"
                    checked={types.includes(k)}
                    onChange={(e) => {
                      const next = e.target.checked ? [...types, k] : types.filter((t) => t !== k);
                      if (!next.length) return;
                      setFile({ ...f, types: next.length === FILE_FAMILIES.length ? undefined : next });
                    }}
                  />
                  {label}
                </label>
              ))}
            </div>
          </Field>
          <Field label="Taille maximale du fichier (Ko)" hint="10 240 Ko (10 Mo) au plus et par défaut">
            <input type="number" min={1} max={10240} value={f.maxKb ?? ''} placeholder="10240" onChange={(e) => setFile({ ...f, maxKb: e.target.value ? Math.min(10240, Math.max(1, Math.round(Number(e.target.value)))) : undefined })} />
          </Field>
        </>
      )}
    </div>
  );
}
