/**
 * Lecture déterministe d'une spécification OpenAPI 3 ou Swagger 2 (JSON ou YAML), pour l'assistant des connecteurs.
 *
 * La spécification fait foi pour la technique (méthode, chemin, paramètres et leurs contraintes, type de réponse) ;
 * l'IA n'apporte que la présentation (libellés en français, description, exemple, choix des paramètres utiles).
 * Aucune référence externe n'est suivie ($ref limité au document lui-même).
 */
import type { Connector, InputField, Operation } from '../core/connectors.ts';

export interface SpecParam {
  name: string;
  in: 'query' | 'path' | 'header' | 'cookie';
  required: boolean;
  type: 'string' | 'integer' | 'number' | 'boolean' | 'array' | 'object';
  description?: string;
  enum?: (string | number)[];
  min?: number;
  max?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  default?: unknown;
  example?: unknown;
}

export interface SpecOperation {
  /** Clé stable : « GET /search ». */
  key: string;
  method: string;
  path: string;
  operationId?: string;
  summary?: string;
  description?: string;
  tags?: string[];
  deprecated?: boolean;
  params: SpecParam[];
  /** Corps de requête attendu (non pris en charge : lecture par paramètres d'URL seulement). */
  body: boolean;
  /** Types de contenu de la réponse 2xx. */
  responseTypes: string[];
  /** Champs de la réponse JSON : « features[].properties.label (string) : libellé complet ». */
  responseFields: string[];
  /**
   * Fonction qui renvoie un fichier (ADR-005) : réponse non JSON d'un type de fichier, ou champ JSON encodé en base 64
   * (« format: byte »). La Forge contrôlera le fichier d'après son contenu.
   */
  file?: { field?: string; encoding?: 'base64' };
  /** Utilisable par la Forge, sinon pourquoi. */
  eligible: boolean;
  reason?: string;
}

export interface SpecInfo {
  format: 'openapi3' | 'swagger2';
  title: string;
  version: string;
  description: string;
  servers: string[];
  /** Schémas d'authentification déclarés, en clair (« apiKey dans l'en-tête X-Api-Key », « jeton Bearer », « OAuth2 »). */
  security: string[];
  /** Flux OAuth 2.0 déclarés et utilisables par la Forge (Client Credentials, Authorization Code), repris tels quels. */
  oauth: SpecOAuthFlow[];
  operations: SpecOperation[];
}

export interface SpecOAuthFlow {
  flow: 'client-credentials' | 'authorization-code';
  tokenUrl: string;
  authorizeUrl?: string;
  scopes: string[];
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, max = 600): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().replace(/\s+/g, ' ').slice(0, max) : undefined);

export function isOpenApi(doc: unknown): doc is Obj {
  return isObj(doc) && (typeof doc.openapi === 'string' || typeof doc.swagger === 'string') && isObj(doc.paths);
}

/** Résout « #/components/schemas/X » dans le document (jamais de référence externe). */
function deref(root: Obj, v: unknown, depth = 0): unknown {
  if (!isObj(v) || typeof v.$ref !== 'string' || depth > 20) return v;
  if (!v.$ref.startsWith('#/')) return {};
  let cur: unknown = root;
  for (const part of v.$ref.slice(2).split('/')) {
    const key = part.replace(/~1/g, '/').replace(/~0/g, '~');
    cur = isObj(cur) ? cur[key] : undefined;
  }
  return deref(root, cur, depth + 1);
}

/** Fusion d'un allOf / oneOf / anyOf en un schéma simple (propriétés réunies). */
function simplify(root: Obj, s: unknown, depth = 0): Obj {
  const v = deref(root, s);
  if (!isObj(v) || depth > 8) return {};
  const parts = (['allOf', 'oneOf', 'anyOf'] as const).flatMap((k) => (Array.isArray(v[k]) ? (v[k] as unknown[]) : []));
  if (!parts.length) return v;
  const merged: Obj = { ...v, properties: { ...(isObj(v.properties) ? v.properties : {}) } };
  for (const p of parts) {
    const ps = simplify(root, p, depth + 1);
    // Variantes (adresse, parcelle, lieu…) : une même propriété décrite plusieurs fois est réunie, pas écrasée.
    if (isObj(ps.properties))
      for (const [k, v] of Object.entries(ps.properties)) {
        const props = merged.properties as Obj;
        props[k] = k in props && props[k] !== v ? { anyOf: [props[k], v] } : v;
      }
    if (!merged.type && ps.type) merged.type = ps.type;
    if (merged.items && ps.items && merged.items !== ps.items) merged.items = { anyOf: [merged.items, ps.items] };
    else if (!merged.items && ps.items) merged.items = ps.items;
    if (!merged.enum && ps.enum) merged.enum = ps.enum;
  }
  return merged;
}

function typeOf(s: Obj): SpecParam['type'] {
  const t = Array.isArray(s.type) ? (s.type as unknown[]).find((x) => x !== 'null') : s.type;
  if (t === 'integer' || t === 'number' || t === 'boolean' || t === 'array' || t === 'object') return t;
  if (!t && isObj(s.properties)) return 'object';
  return 'string';
}

/** Champs d'une réponse JSON, à plat (profondeur et nombre bornés). */
function flatten(root: Obj, schema: unknown, prefix: string, out: string[], depth: number, seen: Set<unknown>): void {
  if (out.length >= 120 || depth > 6) return;
  const s = simplify(root, schema);
  if (seen.has(s)) return;
  const t = typeOf(s);
  if (t === 'array') {
    const inner = simplify(root, s.items);
    const it = typeOf(inner);
    if (it === 'object') flatten(root, inner, `${prefix}[]`, out, depth + 1, new Set([...seen, s]));
    else if (prefix) out.push(`${prefix}[] (${it})${str(s.description, 120) ? ` : ${str(s.description, 120)}` : ''}`);
    return;
  }
  if (t === 'object' && isObj(s.properties)) {
    const next = new Set([...seen, s]);
    for (const [k, p] of Object.entries(s.properties)) {
      const child = simplify(root, p);
      const ct = typeOf(child);
      const name = prefix ? `${prefix}.${k}` : k;
      if (ct === 'object' && isObj(child.properties)) flatten(root, child, name, out, depth + 1, next);
      else if (ct === 'array' && typeOf(simplify(root, child.items)) === 'object') flatten(root, child, name, out, depth + 1, next);
      else out.push(`${name} (${ct === 'array' ? `${typeOf(simplify(root, child.items))}[]` : ct})${str(child.description, 120) ? ` : ${str(child.description, 120)}` : ''}`);
      if (out.length >= 120) return;
    }
    return;
  }
  if (prefix) out.push(`${prefix} (${t})`);
}

function readParam(root: Obj, raw: unknown, swagger2: boolean): SpecParam | 'body' | null {
  const p = deref(root, raw);
  if (!isObj(p) || typeof p.name !== 'string') return null;
  if (p.in === 'body' || p.in === 'formData') return 'body';
  if (p.in !== 'query' && p.in !== 'path' && p.in !== 'header' && p.in !== 'cookie') return null;
  const s = swagger2 ? p : simplify(root, p.schema);
  const type = typeOf(s);
  const items = type === 'array' ? simplify(root, s.items) : null;
  const num = (v: unknown) => (typeof v === 'number' ? v : undefined);
  const en = Array.isArray(s.enum) ? s.enum : Array.isArray(items?.enum) ? items.enum : undefined;
  return {
    name: p.name,
    in: p.in,
    required: p.in === 'path' || p.required === true,
    type,
    description: str(p.description) ?? str(s.description),
    enum: en?.filter((x): x is string | number => typeof x === 'string' || typeof x === 'number').slice(0, 100),
    min: num(s.minimum),
    max: num(s.maximum),
    minLength: num(s.minLength),
    maxLength: num(s.maxLength),
    pattern: typeof s.pattern === 'string' ? s.pattern : undefined,
    default: s.default,
    example: p.example ?? s.example,
  };
}

const JSON_TYPE = /json/i;
/** Réponses qui peuvent être un fichier accepté (données, documents bureautiques, PDF) : contrôlé ensuite d'après son contenu. */
const FILE_TYPE = /^(application\/(octet-stream|pdf|xml|vnd\.openxmlformats|vnd\.oasis\.opendocument)|text\/(csv|plain|xml|tab-separated-values)|\*\/\*)/i;

/** Premier champ texte encodé en base 64 (« format: byte » ou « contentEncoding: base64 ») d'un schéma JSON, 3 niveaux au plus. */
function base64Field(root: Obj, schema: unknown, prefix: string, depth: number): string | undefined {
  const s = simplify(root, schema);
  if (depth > 3 || typeOf(s) !== 'object' || !isObj(s.properties)) return undefined;
  for (const [k, p] of Object.entries(s.properties)) {
    const child = simplify(root, p);
    const name = prefix ? `${prefix}.${k}` : k;
    if (typeOf(child) === 'string' && (child.format === 'byte' || child.contentEncoding === 'base64')) return name;
    const deeper = base64Field(root, child, name, depth + 1);
    if (deeper) return deeper;
  }
  return undefined;
}

/** Lit une spécification OpenAPI 3 / Swagger 2 ; source : adresse d'où elle vient (pour les serveurs relatifs). */
export function readOpenApi(doc: Obj, source?: string): SpecInfo {
  const swagger2 = typeof doc.swagger === 'string';
  const info = isObj(doc.info) ? doc.info : {};
  const servers: string[] = [];
  if (swagger2) {
    const schemes = Array.isArray(doc.schemes) && doc.schemes.length ? (doc.schemes as string[]) : ['https'];
    if (typeof doc.host === 'string') servers.push(`${schemes.includes('https') ? 'https' : schemes[0]}://${doc.host}${typeof doc.basePath === 'string' ? doc.basePath : ''}`);
    else if (source) servers.push(new URL(typeof doc.basePath === 'string' ? doc.basePath : '/', source).href);
  } else if (Array.isArray(doc.servers)) {
    for (const s of doc.servers) {
      if (!isObj(s) || typeof s.url !== 'string') continue;
      let url = s.url;
      if (isObj(s.variables)) for (const [k, v] of Object.entries(s.variables)) if (isObj(v) && typeof v.default === 'string') url = url.replace(`{${k}}`, v.default);
      try {
        servers.push(new URL(url, source ?? 'https://exemple.invalid/').href.replace(/\/+$/, ''));
      } catch {
        // adresse inexploitable
      }
    }
  }

  const security: string[] = [];
  const oauth: SpecOAuthFlow[] = [];
  const schemes = swagger2 ? doc.securityDefinitions : isObj(doc.components) ? doc.components.securitySchemes : undefined;
  if (isObj(schemes)) {
    for (const [name, raw] of Object.entries(schemes)) {
      const s = deref(doc, raw);
      if (!isObj(s)) continue;
      if (s.type === 'apiKey') security.push(`${name} : clé d'API dans ${s.in === 'query' ? 'le paramètre' : s.in === 'cookie' ? 'le cookie' : "l'en-tête"} « ${String(s.name)} »`);
      else if (s.type === 'http' && String(s.scheme).toLowerCase() === 'bearer') security.push(`${name} : jeton Bearer`);
      else if (s.type === 'http') security.push(`${name} : authentification HTTP ${String(s.scheme)}`);
      else if (s.type === 'oauth2') {
        const flows = oauthFlows(s);
        oauth.push(...flows);
        security.push(
          flows.length
            ? `${name} : OAuth 2.0 — ${flows.map((f) => `${f.flow === 'client-credentials' ? 'Client Credentials' : 'Authorization Code'} (jeton : ${f.tokenUrl}${f.authorizeUrl ? ` ; autorisation : ${f.authorizeUrl}` : ''}${f.scopes.length ? ` ; étendues : ${f.scopes.slice(0, 20).join(', ')}` : ''})`).join(' ; ')}`
            : `${name} : OAuth 2.0 (flux non pris en charge par la Forge : implicit ou password)`,
        );
      } else if (s.type === 'openIdConnect') security.push(`${name} : OpenID Connect (${String(s.openIdConnectUrl ?? 'adresse de découverte non indiquée')})`);
      else if (s.type === 'basic') security.push(`${name} : authentification HTTP basic`);
    }
  }

  const operations: SpecOperation[] = [];
  for (const [path, rawItem] of Object.entries(doc.paths as Obj)) {
    const item = deref(doc, rawItem);
    if (!isObj(item)) continue;
    const shared = Array.isArray(item.parameters) ? item.parameters : [];
    for (const method of ['get', 'post', 'put', 'patch', 'delete', 'head']) {
      const op = deref(doc, item[method]);
      if (!isObj(op)) continue;
      const byName = new Map<string, SpecParam>();
      let body = !swagger2 && op.requestBody !== undefined;
      for (const raw of [...shared, ...(Array.isArray(op.parameters) ? op.parameters : [])]) {
        const p = readParam(doc, raw, swagger2);
        if (p === 'body') body = true;
        else if (p) byName.set(`${p.in}:${p.name}`, p);
      }
      const params = [...byName.values()];
      const responses = isObj(op.responses) ? op.responses : {};
      const okKey = Object.keys(responses).find((k) => /^2\d\d$/.test(k)) ?? (responses.default ? 'default' : undefined);
      const ok = okKey ? deref(doc, responses[okKey]) : undefined;
      let responseTypes: string[] = [];
      let schema: unknown;
      if (isObj(ok)) {
        if (swagger2) {
          responseTypes = Array.isArray(op.produces) ? (op.produces as string[]) : Array.isArray(doc.produces) ? (doc.produces as string[]) : ['application/json'];
          schema = ok.schema;
        } else if (isObj(ok.content)) {
          responseTypes = Object.keys(ok.content);
          const jsonType = responseTypes.find((t) => JSON_TYPE.test(t));
          const media = jsonType ? (ok.content as Obj)[jsonType] : undefined;
          schema = isObj(media) ? media.schema : undefined;
        }
      }
      const responseFields: string[] = [];
      if (schema) flatten(doc, schema, '', responseFields, 0, new Set());
      const json = !responseTypes.length || responseTypes.some((t) => JSON_TYPE.test(t));
      const byteField = schema && json ? base64Field(doc, schema, '', 0) : undefined;
      const file = !json && responseTypes.some((t) => FILE_TYPE.test(t)) ? {} : byteField ? { field: byteField, encoding: 'base64' as const } : undefined;
      const M = method.toUpperCase();
      const unsupportedParam = params.find((p) => p.in === 'header' || p.in === 'cookie');
      const reason =
        M !== 'GET'
          ? `${M} : écriture ou envoi de données, non pris en charge (lecture seule à ce stade)`
          : body
            ? 'corps de requête attendu, non pris en charge'
            : !json && !file
              ? `réponse ${responseTypes.join(', ')} : seuls le JSON et les fichiers de données, documents bureautiques et PDF sont pris en charge`
              : unsupportedParam?.required
                ? `paramètre obligatoire « ${unsupportedParam.name} » dans ${unsupportedParam.in === 'header' ? "l'en-tête" : 'un cookie'}, non pris en charge`
                : undefined;
      operations.push({
        key: `${M} ${path}`,
        method: M,
        path,
        operationId: str(op.operationId, 80),
        summary: str(op.summary, 200),
        description: str(op.description, 800),
        tags: Array.isArray(op.tags) ? (op.tags as unknown[]).filter((t): t is string => typeof t === 'string') : undefined,
        deprecated: op.deprecated === true || undefined,
        params,
        body,
        responseTypes,
        responseFields,
        ...(file ? { file } : {}),
        eligible: !reason,
        reason,
      });
    }
  }
  return {
    format: swagger2 ? 'swagger2' : 'openapi3',
    title: str(info.title, 200) ?? 'API',
    version: str(info.version, 40) ?? '',
    description: str(info.description, 2000) ?? '',
    servers,
    security,
    oauth,
    operations,
  };
}

// ------------------------------------------------------------------ Conversion vers le catalogue

/** Nom d'entrée vu par l'outil : minuscules, chiffres et « _ » (« projectId » → « project_id »). */
export function inputName(param: string): string {
  const n = param
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 32);
  return /^[a-z]/.test(n) ? n : `p_${n}`.slice(0, 32);
}

/** Identifiant d'opération dérivé de l'operationId ou du chemin (« GET /search/{id} » → « search_id »). */
export function operationIdFor(op: SpecOperation): string {
  const base = op.operationId ?? op.path.replace(/[{}]/g, '').split('/').filter(Boolean).join('_');
  return (inputName(base || op.method.toLowerCase()).replace(/_+/g, '_') || 'operation').slice(0, 32);
}

/** Entrée du catalogue tirée d'un paramètre de la spécification (contraintes de la spécification, libellé fourni ou dérivé). */
export function inputFromParam(p: SpecParam, label?: string): [string, InputField] {
  const name = inputName(p.name);
  const field: InputField = {
    type: p.type === 'integer' || p.type === 'number' || p.type === 'boolean' ? p.type : 'string',
    label: (label ?? p.description ?? p.name).slice(0, 120),
    required: p.required,
    maxLength: p.type === 'array' || p.type === 'object' ? 2000 : Math.min(Math.max(p.maxLength ?? 200, 1), 2000),
  };
  if (name !== p.name) field.param = p.name;
  if (p.minLength !== undefined && field.type === 'string') field.minLength = p.minLength;
  if (p.pattern && field.type === 'string') field.pattern = p.pattern;
  if (p.enum?.length && p.type !== 'array') field.enum = p.enum;
  if (p.min !== undefined && (field.type === 'integer' || field.type === 'number')) field.min = p.min;
  if (p.max !== undefined && (field.type === 'integer' || field.type === 'number')) field.max = p.max;
  if (p.type === 'array' && !label) field.label = `${field.label} (valeurs séparées par des virgules)`.slice(0, 120);
  if (p.type === 'object' && !label) field.label = `${field.label} (JSON)`.slice(0, 120);
  return [name, field];
}

/**
 * Remet la technique de la spécification dans une opération proposée par l'IA : méthode, chemin (variables renommées
 * comme les entrées), paramètres et contraintes. L'IA garde : identifiant, libellés, description, choix des paramètres
 * facultatifs, exemple, champs décrits.
 */
/** Opération telle que proposée par l'IA (incomplète, non vérifiée). */
export type ProposedOperation = Omit<Partial<Operation>, 'input'> & { input?: Record<string, Partial<InputField>> };

export function alignWithSpec(proposed: ProposedOperation, spec: SpecOperation): Operation {
  const kept = proposed.input ?? {};
  const keptByParam = new Map(Object.entries(kept).map(([n, f]) => [f.param ?? n, f]));
  const input: Record<string, InputField> = {};
  let path = spec.path;
  for (const p of spec.params) {
    if (p.in === 'header' || p.in === 'cookie') continue;
    const chosen = keptByParam.get(p.name) ?? kept[inputName(p.name)];
    if (!p.required && !chosen) continue; // paramètre facultatif écarté par l'IA ou l'administrateur
    const [name, field] = inputFromParam(p, typeof chosen?.label === 'string' ? chosen.label : undefined);
    input[name] = field;
    if (p.in === 'path') {
      path = path.replace(`{${p.name}}`, `{${name}}`);
      delete input[name].param;
    }
  }
  const example = proposed.example && typeof proposed.example === 'object' ? Object.fromEntries(Object.entries(proposed.example).filter(([k]) => k in input)) : undefined;
  return {
    id: proposed.id ?? operationIdFor(spec),
    label: (proposed.label ?? spec.summary ?? spec.key).slice(0, 120),
    description: (proposed.description ?? spec.description ?? '').slice(0, 1000),
    method: 'GET',
    path,
    effect: 'read',
    input,
    output: fileOutput(proposed, spec) ?? {
      ...(proposed.output?.fields?.length ? { fields: proposed.output.fields.slice(0, 200) } : spec.responseFields.length ? { fields: spec.responseFields.slice(0, 60) } : {}),
      ...(proposed.output?.pick ? { pick: proposed.output.pick } : {}),
    },
    withFolderData: proposed.withFolderData ?? false,
    ...(example && Object.keys(example).length ? { example } : {}),
  };
}

/**
 * Sortie d'une fonction qui renvoie un fichier : la forme vient de la spécification (réponse binaire, champ base 64) ;
 * l'IA n'apporte que le champ du nom, les familles acceptées et la taille. null : pas un fichier.
 */
function fileOutput(proposed: ProposedOperation, spec: SpecOperation): Operation['output'] | null {
  if (!spec.file) return null;
  const p = proposed.output?.file;
  const nameField = typeof p?.nameField === 'string' && /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/.test(p.nameField) && spec.file.field ? p.nameField : undefined;
  const fields = spec.responseFields.filter((f) => !spec.file?.field || !f.startsWith(`${spec.file.field} `)).slice(0, 60);
  return {
    file: {
      ...(spec.file.field ? { field: spec.file.field, encoding: spec.file.encoding ?? 'base64' } : {}),
      ...(nameField ? { nameField } : {}),
      ...(Array.isArray(p?.types) && p.types.length ? { types: p.types } : {}),
      ...(typeof p?.maxKb === 'number' ? { maxKb: p.maxKb } : {}),
    },
    ...(fields.length ? { fields } : {}),
  };
}

const httpsUrl = (v: unknown): string | undefined => (typeof v === 'string' && /^https:\/\/\S+$/.test(v) ? v : undefined);

/** Flux OAuth 2.0 d'un schéma : OpenAPI 3 (flows) ou Swagger 2 (flow application / accessCode). */
function oauthFlows(s: Obj): SpecOAuthFlow[] {
  const scopes = (v: unknown) => (isObj(v) ? Object.keys(v).slice(0, 50) : []);
  const out: SpecOAuthFlow[] = [];
  if (isObj(s.flows)) {
    const cc = s.flows.clientCredentials;
    if (isObj(cc) && httpsUrl(cc.tokenUrl)) out.push({ flow: 'client-credentials', tokenUrl: httpsUrl(cc.tokenUrl)!, scopes: scopes(cc.scopes) });
    const ac = s.flows.authorizationCode;
    if (isObj(ac) && httpsUrl(ac.tokenUrl) && httpsUrl(ac.authorizationUrl))
      out.push({ flow: 'authorization-code', tokenUrl: httpsUrl(ac.tokenUrl)!, authorizeUrl: httpsUrl(ac.authorizationUrl), scopes: scopes(ac.scopes) });
  } else if (s.flow === 'application' && httpsUrl(s.tokenUrl)) out.push({ flow: 'client-credentials', tokenUrl: httpsUrl(s.tokenUrl)!, scopes: scopes(s.scopes) });
  else if (s.flow === 'accessCode' && httpsUrl(s.tokenUrl) && httpsUrl(s.authorizationUrl))
    out.push({ flow: 'authorization-code', tokenUrl: httpsUrl(s.tokenUrl)!, authorizeUrl: httpsUrl(s.authorizationUrl), scopes: scopes(s.scopes) });
  return out;
}

/** Connecteur déduit de la seule spécification (sans IA) : base du fournisseur simulé et filet de sécurité. */
export function connectorFromSpec(spec: SpecInfo, keys: string[], base: Partial<Connector> = {}): Partial<Connector> {
  const ops = spec.operations.filter((o) => keys.includes(o.key) && o.eligible);
  const id = base.id ?? (inputName(spec.title).replace(/_/g, '-').replace(/-+/g, '-').slice(0, 32) || 'api');
  return {
    id: /^[a-z][a-z0-9-]{1,31}$/.test(id) ? id : 'api',
    name: base.name ?? spec.title,
    description: base.description ?? spec.description.slice(0, 1000),
    provider: base.provider ?? '',
    baseUrl: base.baseUrl ?? spec.servers[0] ?? '',
    apiVersion: base.apiVersion ?? (spec.version || undefined),
    auth: base.auth ?? { type: 'none' },
    operations: ops.map((o) => {
      // Sans IA : tous les paramètres d'URL sont repris ; l'administrateur retire ensuite ceux qui sont inutiles.
      const params = Object.fromEntries(o.params.filter((p) => p.in === 'query' || p.in === 'path').map((p) => [inputName(p.name), { param: p.name }]));
      return alignWithSpec({ id: operationIdFor(o), input: params }, o);
    }),
  };
}
