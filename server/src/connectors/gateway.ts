/**
 * Passerelle des connecteurs (ADR-001, phase 2) : le seul point par lequel un outil atteint une API.
 *
 * Pour chaque appel, dans l'ordre :
 * 1. l'opération existe dans le catalogue et figure dans la déclaration de l'outil (lue côté serveur) ;
 * 2. le connecteur est disponible (actif, interrupteur général ouvert, authentification prête) ;
 * 3. les entrées respectent le schéma du catalogue (types, longueurs, motifs, valeurs permises, aucun paramètre en trop) ;
 * 4. quotas par utilisateur (minute, jour) et débit maximal vers le fournisseur ;
 * 5. appel avec l'URL figée du catalogue, sans redirection, avec délai et taille de réponse bornés ; jeton OAuth 2.0
 *    obtenu par la Forge (connectors/oauth.ts), renouvelé une fois si l'API le refuse (401) ;
 * 6. réponse transmise en entier (lecture), sauf si le catalogue la restreint à certains champs (output.pick) ; un
 *    fichier (output.file, ADR-005) est décodé, reconnu d'après son contenu et refusé s'il n'est pas d'un type permis ;
 * 7. trace (connector_calls) : qui, quel outil, quelle opération, résultat, durée, volume — jamais le contenu.
 */
import { all, one, run } from '../core/db.ts';
import { connectorAvailability, connectorRecords, currentConnectors, findOperation, MAX_FILE_KB, PATH_VARIABLE, type Connector, type InputField, type Operation } from '../core/connectors.ts';
import { readSecret } from '../core/secrets.ts';
import { applicationToken, consentMessage, rejectUserAuthorization, userToken } from './oauth.ts';

import { ConnectorError } from './errors.ts';
import { decodeFileField, fieldAt, inspectFile, withoutField, type ConnectorFile } from './files.ts';

export { ConnectorError };

export interface CallContext {
  userId: number | null;
  toolId?: string | null;
  sessionId?: string | null;
  /** Exécution de workflow à l'origine de l'appel (ADR-002). */
  workflowRunId?: number | null;
  /** Opérations déclarées par l'outil (lues côté serveur). null : test depuis la console d'administration. */
  declared: readonly string[] | null;
  /**
   * Essai par l'administrateur (declared null seulement) : définition pas encore enregistrée (assistant, formulaire),
   * ou connecteur coupé avant son activation. L'état et l'interrupteur général sont alors ignorés ; l'authentification non.
   */
  test?: { connector?: Connector };
  /** Réglages d'un appel (carte de workflow) : délai et nouvelles tentatives, à la place de ceux du connecteur. */
  timeoutMs?: number;
  retries?: number;
  /**
   * Modification permise (opération « write ») : l'appelant l'a fait confirmer par l'utilisateur (agent), ou c'est une
   * exécution réelle d'un workflow. Absent : une opération d'écriture est refusée — dernière ligne de défense, quel que
   * soit le chemin (application, simulation, essai d'un agent sans confirmation).
   */
  write?: 'confirmed' | 'workflow' | 'test';
  /** Nom proposé par l'appelant pour un fichier renvoyé (ADR-005) ; l'extension est toujours celle du type reconnu. */
  fileName?: string | null;
}

/** Bornes des réglages par appel (carte de workflow). */
export const CALL_TIMEOUT_MS = { min: 1000, max: 60_000 };
export const CALL_RETRIES_MAX = 3;

/** Panne passagère : une nouvelle tentative a des chances d'aboutir. Un refus (4xx) n'est jamais réessayé. */
function transient(e: ConnectorError & { httpStatus?: number }): boolean {
  if (e.code === 'timeout' || e.code === 'network') return true;
  return e.code === 'upstream' && (e.httpStatus === 429 || (e.httpStatus ?? 0) >= 500);
}

/** Nature d'un échec, pour les workflows qui continuent malgré l'erreur (steps.<id>.error.kind). */
export function errorKind(e: unknown): string {
  if (!(e instanceof ConnectorError)) return 'error';
  const http = (e as { httpStatus?: number }).httpStatus ?? 0;
  if (e.code === 'timeout') return 'timeout';
  if (e.code === 'network') return 'network';
  if (e.code === 'quota_day') return 'daily_quota';
  if (e.code === 'quota' || e.code === 'throttle' || http === 429) return 'quota';
  if (e.code === 'upstream') return http === 404 ? 'not_found' : http >= 500 ? 'unavailable' : 'refused';
  if (e.code === 'size' || e.code === 'format' || e.code === 'file') return 'invalid_response';
  if (e.code === 'input') return 'invalid_input';
  return 'error';
}

export interface CallResult {
  value: unknown;
  status: number;
  durationMs: number;
  bytes: number;
  /** Essais faits (plus de 1 : le service a été réessayé). */
  attempts?: number;
  /** Fichier renvoyé, contrôlé (opération « fichier », ADR-005). value : le reste de la réponse (métadonnées), ou null. */
  file?: ConnectorFile;
}

// ------------------------------------------------------------------ Entrées

export function checkField(name: string, f: InputField, v: unknown): string {
  const bad = (why: string) => new ConnectorError(`Paramètre « ${name} » (${f.label}) : ${why}`, 400, 'input');
  let text: string;
  switch (f.type) {
    case 'string':
      if (typeof v !== 'string') throw bad('texte attendu');
      if (f.minLength !== undefined && v.trim().length < f.minLength) throw bad(`${f.minLength} caractères au minimum`);
      if (v.length > f.maxLength) throw bad(`${f.maxLength} caractères au maximum`);
      if (f.pattern && !new RegExp(`^(?:${f.pattern})$`).test(v)) throw bad('format invalide');
      text = v;
      break;
    case 'integer':
    case 'number':
      if (typeof v !== 'number' || !Number.isFinite(v) || (f.type === 'integer' && !Number.isInteger(v))) throw bad(f.type === 'integer' ? 'nombre entier attendu' : 'nombre attendu');
      if (f.min !== undefined && v < f.min) throw bad(`minimum ${f.min}`);
      if (f.max !== undefined && v > f.max) throw bad(`maximum ${f.max}`);
      text = String(v);
      break;
    case 'boolean':
      if (typeof v !== 'boolean') throw bad('vrai ou faux attendu');
      text = String(v);
      break;
  }
  if (f.enum && !f.enum.map(String).includes(text)) throw bad(`valeurs permises : ${f.enum.join(', ')}`);
  return text;
}

/** Entrées validées, sous forme de texte, par nom d'entrée. Tout paramètre non décrit au catalogue est refusé. */
export function validateInput(op: Operation, raw: unknown): Map<string, string> {
  if (raw === undefined || raw === null) raw = {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new ConnectorError('Paramètres invalides : un objet est attendu.', 400, 'input');
  const input = raw as Record<string, unknown>;
  const unknown = Object.keys(input).filter((k) => !(k in op.input));
  if (unknown.length) throw new ConnectorError(`Paramètre(s) inconnu(s) : ${unknown.join(', ')}`, 400, 'input');
  const out = new Map<string, string>();
  for (const [name, f] of Object.entries(op.input)) {
    const v = input[name];
    if (v === undefined || v === null || v === '') {
      if (f.required) throw new ConnectorError(`Paramètre « ${name} » (${f.label}) obligatoire`, 400, 'input');
      continue;
    }
    out.set(name, checkField(name, f, v));
  }
  return out;
}

/** URL figée du catalogue : chemin (entrées « {nom} » encodées) puis paramètres de requête. */
/** Corps JSON d'une écriture : les entrées marquées « body », avec leur type (nombre, booléen) rétabli. */
export function buildBody(op: Operation, values: Map<string, string>): Record<string, unknown> | null {
  const fields = Object.entries(op.input).filter(([, f]) => f.in === 'body');
  if (!fields.length) return null;
  const body: Record<string, unknown> = {};
  for (const [name, f] of fields) {
    const v = values.get(name);
    if (v === undefined) continue;
    body[f.param ?? name] = f.type === 'string' ? v : f.type === 'boolean' ? v === 'true' : Number(v);
  }
  return body;
}

export function buildUrl(c: Connector, op: Operation, values: Map<string, string>): URL {
  const used = new Set<string>();
  const path = op.path.replace(PATH_VARIABLE, (_m, name: string) => {
    if (!(name in op.input))
      throw new ConnectorError(
        `Fiche du connecteur à corriger : la variable « {${name}} » du chemin de « ${op.label} » ne correspond à aucune entrée (voir la fiche du connecteur, paramètres de l'opération).`,
        500,
        'definition',
      );
    used.add(name);
    return encodeURIComponent(values.get(name) ?? '');
  });
  const url = new URL(c.baseUrl + path);
  if (url.origin !== new URL(c.baseUrl).origin) throw new ConnectorError('URL hors du connecteur', 500, 'url');
  for (const [name, v] of values) if (!used.has(name) && op.input[name].in !== 'body') url.searchParams.set(op.input[name].param ?? name, v);
  return url;
}

// ------------------------------------------------------------------ Réponse

interface PickNode {
  array: boolean;
  children: Map<string, PickNode>;
}

function pickTree(paths: readonly string[]): Map<string, PickNode> {
  const root = new Map<string, PickNode>();
  for (const p of paths) {
    let level = root;
    for (const seg of p.split('.')) {
      const array = seg.endsWith('[]');
      const key = array ? seg.slice(0, -2) : seg;
      let node = level.get(key);
      if (!node) {
        node = { array, children: new Map() };
        level.set(key, node);
      }
      node.array ||= array;
      level = node.children;
    }
  }
  return root;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isScalar = (v: unknown) => v === null || ['string', 'number', 'boolean'].includes(typeof v);

function leaf(v: unknown): unknown {
  if (isScalar(v)) return v;
  if (Array.isArray(v) && v.every(isScalar)) return v;
  return null; // objet non décrit au catalogue : jamais transmis en bloc
}

function applyNode(node: PickNode, v: unknown): unknown {
  const one = (item: unknown) => (node.children.size ? (isRecord(item) ? applyLevel(node.children, item) : null) : leaf(item));
  if (node.array) return Array.isArray(v) ? v.slice(0, 1000).map(one) : null;
  return v === undefined ? null : one(v);
}

function applyLevel(level: Map<string, PickNode>, obj: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, node] of level) out[key] = applyNode(node, obj[key]);
  return out;
}

/** Restriction facultative (output.pick) : ne garde que les champs listés. Un champ absent vaut null. */
export function pickFields(data: unknown, paths: readonly string[]): unknown {
  return isRecord(data) ? applyLevel(pickTree(paths), data) : null;
}

// ------------------------------------------------------------------ Quotas et débit

const nextSlot = new Map<string, number>();

async function throttle(c: Connector): Promise<void> {
  const now = Date.now();
  const at = Math.max(now, nextSlot.get(c.id) ?? 0);
  if (at - now > 5000) throw new ConnectorError(`Le service « ${c.name} » est très sollicité : réessayez dans quelques secondes.`, 429, 'throttle');
  nextSlot.set(c.id, at + Math.ceil(1000 / c.limits.maxPerSecond));
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}

const countCalls = (c: Connector, userId: number, since: string) =>
  one<{ n: number }>(`SELECT COUNT(*) AS n FROM connector_calls WHERE user_id = ? AND connector = ? AND at >= datetime('now', ?)`, [userId, c.id, since])!.n;

/** Message du quota journalier épuisé : il dit d'où vient la limite et quoi faire. */
export function dailyQuotaMessage(c: Pick<Connector, 'name' | 'limits'>): string {
  return `Quota atteint : le service « ${c.name} » accepte ${c.limits.perUserPerDay} appels par jour et par agent (fiche du connecteur). Réessayez demain, ou demandez à l'administration de relever ce quota.`;
}

/**
 * Quotas de l'agent. pace (workflows) : au lieu de refuser, attendre qu'une place se libère dans la minute ;
 * un traitement par lots est ainsi cadencé au rythme permis. Le quota du jour, lui, n'attend jamais.
 */
async function checkQuota(c: Connector, userId: number | null, pace: boolean) {
  if (userId === null) return;
  if (countCalls(c, userId, '-1 day') >= c.limits.perUserPerDay) throw new ConnectorError(dailyQuotaMessage(c), 429, 'quota_day');
  for (;;) {
    if (countCalls(c, userId, '-1 minute') < c.limits.perUserPerMinute) return;
    if (!pace) throw new ConnectorError(`Limite atteinte : ${c.limits.perUserPerMinute} appels par minute au service « ${c.name} ». Patientez un instant.`, 429, 'quota');
    // Le plus ancien appel de la fenêtre en sort dans (60 s - son âge).
    const age = one<{ ms: number | null }>(
      `SELECT (julianday('now') - julianday(MIN(at))) * 86400000 AS ms FROM connector_calls WHERE user_id = ? AND connector = ? AND at >= datetime('now', '-1 minute')`,
      [userId, c.id],
    )!.ms;
    await new Promise((r) => setTimeout(r, Math.min(60_000, Math.max(250, 60_000 - (age ?? 0) + 100))));
  }
}

/** Quotas d'un connecteur pour un agent : fixés par la fiche, et consommés sur les dernières 24 h. */
export interface ConnectorQuota {
  connector: string;
  name: string;
  perUserPerDay: number;
  perUserPerMinute: number;
  usedToday: number;
  remainingToday: number;
}

export function connectorQuota(c: Connector, userId: number): ConnectorQuota {
  const usedToday = countCalls(c, userId, '-1 day');
  return {
    connector: c.id,
    name: c.name,
    perUserPerDay: c.limits.perUserPerDay,
    perUserPerMinute: c.limits.perUserPerMinute,
    usedToday,
    remainingToday: Math.max(0, c.limits.perUserPerDay - usedToday),
  };
}

function trace(ctx: CallContext, c: string, op: string, r: { ok: boolean; status?: number; ms?: number; bytes?: number; error?: string; fileType?: string }) {
  run(
    `INSERT INTO connector_calls (user_id, tool_id, session_id, workflow_run_id, connector, operation, ok, http_status, duration_ms, bytes, error, file_type)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [ctx.userId, ctx.toolId ?? null, ctx.sessionId ?? null, ctx.workflowRunId ?? null, c, op, r.ok ? 1 : 0, r.status ?? null, r.ms ?? null, r.bytes ?? null, r.error?.slice(0, 200) ?? null, r.fileType ?? null],
  );
}

// ------------------------------------------------------------------ Appel

async function readLimited(res: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (declared > maxBytes) throw new ConnectorError('Réponse du service trop volumineuse.', 502, 'size');
  if (!res.body) return new Uint8Array();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new ConnectorError('Réponse du service trop volumineuse.', 502, 'size');
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/** Clés où les API rangent le motif d'un refus, de la plus explicite à la plus vague. */
const REASON_KEYS = ['error_description', 'message', 'detail', 'erreur', 'description', 'faultstring', 'title', 'reason', 'error', 'msg'];
/** Enveloppes d'erreur dans lesquelles chercher plus profond (objet ou liste). */
const ENVELOPE_KEYS = ['error', 'errors', 'erreur', 'erreurs', 'fault', 'problem', 'details', 'error_details'];

/**
 * Motif d'un refus, quelle que soit la forme de la réponse : texte à la racine (« message », « detail »…),
 * enveloppe (« error »: {"message": …}, « errors »: [{"message": …}], « fault »: {"faultstring": …}), RFC 7807
 * (« title » / « detail »), OAuth 2.0 (« error_description »). Recherche en largeur, sur 4 niveaux au plus.
 */
export function upstreamMessage(data: unknown): string | null {
  let level: unknown[] = [data];
  for (let depth = 0; depth < 4 && level.length; depth++) {
    const next: unknown[] = [];
    for (const node of level) {
      if (Array.isArray(node)) {
        next.push(...node.slice(0, 3));
        continue;
      }
      if (!isRecord(node)) continue;
      for (const k of REASON_KEYS) {
        const v = node[k];
        // Un code seul (« invalid_request », « PERMISSION_DENIED ») est moins parlant qu'une phrase : gardé en dernier recours.
        if (typeof v === 'string' && v.trim() && /\s/.test(v.trim())) return clean(v);
      }
      for (const k of ENVELOPE_KEYS) if (node[k] && typeof node[k] === 'object') next.push(node[k]);
    }
    level = next;
  }
  // Pas de phrase : premier code d'erreur trouvé à la racine (ex. {"error": "invalid_grant"}).
  if (isRecord(data)) for (const k of REASON_KEYS) if (typeof data[k] === 'string' && (data[k] as string).trim()) return clean(data[k] as string);
  return null;
}

const clean = (s: string) => s.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240);

export async function callOperation(ref: string, rawInput: unknown, ctx: CallContext): Promise<CallResult> {
  if (ctx.test && ctx.declared !== null) throw new ConnectorError('Essai réservé à la console.', 403, 'undeclared');
  const found = ctx.test
    ? findOperation(ref, { connectors: ctx.test.connector ? [ctx.test.connector] : connectorRecords({ archived: true }).map((r) => r.connector) })
    : findOperation(ref, currentConnectors().content);
  if (!found) throw new ConnectorError(`Opération « ${ref} » inconnue.`, 404, 'unknown');
  const { connector: c, operation: op } = found;
  if (ctx.declared && !ctx.declared.includes(ref)) throw new ConnectorError(`Opération « ${ref} » non déclarée par cet outil.`, 403, 'undeclared');
  const availability = connectorAvailability(c, { test: Boolean(ctx.test) });
  if (!availability.available) throw new ConnectorError(availability.reason ?? 'Connecteur indisponible.', 503, 'unavailable');
  if (op.effect === 'write' && !ctx.write && !ctx.test)
    throw new ConnectorError(`« ${op.label} » modifie des données du service « ${c.name} » : cette modification doit être confirmée par l'utilisateur.`, 403, 'write_not_confirmed');

  const started = Date.now();
  try {
    const values = validateInput(op, rawInput);
    const url = buildUrl(c, op, values);
    const fileOut = op.output.file;
    // Fichier brut : la réponse est le fichier, quel que soit son type annoncé (contrôlé d'après son contenu).
    const rawFile = Boolean(fileOut && !fileOut.field);
    const fileMaxKb = fileOut?.maxKb ?? MAX_FILE_KB;
    // Taille lue : celle du fichier (brut), ou du fichier encodé en base 64 (un tiers de plus) et de ses métadonnées.
    const maxBytes = fileOut ? (rawFile ? fileMaxKb * 1024 : Math.max(c.maxResponseKb * 1024, Math.ceil((fileMaxKb * 1024 * 4) / 3) + 256 * 1024)) : c.maxResponseKb * 1024;
    const headers: Record<string, string> = { Accept: rawFile ? '*/*' : 'application/json', 'User-Agent': 'La-Forge/1.0' };
    const payload = buildBody(op, values);
    if (payload) headers['Content-Type'] = 'application/json';
    if (c.auth.type === 'api-key') {
      const secret = readSecret(c.auth.secret);
      if (c.auth.in === 'header') headers[c.auth.name] = secret;
      else url.searchParams.set(c.auth.name, secret);
    } else if (c.auth.type === 'bearer') {
      headers.Authorization = `Bearer ${readSecret(c.auth.secret)}`;
    }
    /** Jeton OAuth 2.0 : de l'application (Client Credentials) ou de l'utilisateur (Authorization Code). */
    const oauthHeader = async (force: boolean) => {
      if (c.auth.type === 'oauth2-client-credentials') headers.Authorization = `Bearer ${await applicationToken(c, c.auth, force)}`;
      else if (c.auth.type === 'oauth2-authorization-code') {
        if (ctx.userId === null) throw new ConnectorError(consentMessage(c), 401, 'consent_required');
        headers.Authorization = `Bearer ${await userToken(c, ctx.userId, force)}`;
      }
    };
    const oauth = c.auth.type === 'oauth2-client-credentials' || c.auth.type === 'oauth2-authorization-code';
    let tokenRenewed = false;
    const timeoutMs = clamp(ctx.timeoutMs ?? c.timeoutMs, CALL_TIMEOUT_MS.min, CALL_TIMEOUT_MS.max);
    // Une modification n'est jamais renvoyée d'elle-même : un délai dépassé ne dit pas qu'elle n'a pas été faite (doublon).
    const attempts = op.effect === 'write' ? 1 : 1 + clamp(ctx.retries ?? c.retry.attempts, 0, CALL_RETRIES_MAX);

    for (let attempt = 1; ; attempt++) {
      const t0 = Date.now();
      let retryAfterMs: number | null = null;
      try {
        await checkQuota(c, ctx.userId, Boolean(ctx.workflowRunId));
        await throttle(c);
        if (oauth && !headers.Authorization) await oauthHeader(false);
        let res: Response;
        try {
          res = await fetch(url, { method: op.method, headers, ...(payload ? { body: JSON.stringify(payload) } : {}), redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
        } catch (e) {
          const timeout = (e as Error).name === 'TimeoutError' || (e as Error).name === 'AbortError';
          throw new ConnectorError(
            timeout ? `Le service « ${c.name} » n'a pas répondu à temps (${Math.round(timeoutMs / 1000)} s).` : `Service « ${c.name} » injoignable.`,
            504,
            timeout ? 'timeout' : 'network',
          );
        }
        // Jeton refusé (expiré plus tôt qu'annoncé, révoqué) : un seul nouvel essai avec un jeton neuf, sans compter d'essai.
        if (res.status === 401 && oauth) {
          await res.body?.cancel().catch(() => undefined);
          if (!tokenRenewed) {
            tokenRenewed = true;
            await oauthHeader(true);
            attempt--;
            continue;
          }
          if (c.auth.type === 'oauth2-authorization-code' && ctx.userId !== null) throw rejectUserAuthorization(c, ctx.userId);
          throw Object.assign(new ConnectorError(`Le service « ${c.name} » refuse le jeton de la Forge (erreur 401) : vérifiez le client et ses droits.`, 502, 'upstream'), { httpStatus: 401 });
        }
        retryAfterMs = retryAfter(res.headers.get('retry-after'));
        const body = await readLimited(res, maxBytes);
        let data: unknown = null;
        if (!(rawFile && res.ok)) {
          try {
            data = body.byteLength ? JSON.parse(new TextDecoder().decode(body)) : null;
          } catch {
            if (res.ok) throw new ConnectorError(`Réponse illisible du service « ${c.name} ».`, 502, 'format');
          }
        }
        if (!res.ok) {
          const detail = upstreamMessage(data);
          const status = res.status === 429 ? 429 : res.status >= 500 ? 502 : 400;
          throw Object.assign(
            new ConnectorError(
              res.status >= 500 ? `Le service « ${c.name} » est indisponible (erreur ${res.status}).` : `Le service « ${c.name} » a refusé la demande${detail ? ` : ${detail}` : ` (erreur ${res.status})`}.`,
              status,
              'upstream',
            ),
            { httpStatus: res.status },
          );
        }
        if (fileOut) {
          // Fichier (ADR-005) : décodé, reconnu d'après son contenu, refusé s'il n'est pas d'un type permis.
          const bytes = rawFile ? Buffer.from(body) : decodeFileField(fieldAt(data, fileOut.field!), fileOut.encoding!);
          const named = fileOut.nameField ? fieldAt(data, fileOut.nameField) : undefined;
          const file = inspectFile(bytes, { name: typeof named === 'string' && named.trim() ? named : ctx.fileName, families: fileOut.types, maxKb: fileMaxKb });
          const result = { value: rawFile ? null : withoutField(data, fileOut.field!), status: res.status, durationMs: Date.now() - started, bytes: body.byteLength, attempts: attempt, file };
          trace(ctx, c.id, op.id, { ok: true, status: res.status, ms: Date.now() - t0, bytes: result.bytes, fileType: file.ext });
          return result;
        }
        const value = op.output.pick ? pickFields(data, op.output.pick) : data;
        const result = { value, status: res.status, durationMs: Date.now() - started, bytes: body.byteLength, attempts: attempt };
        trace(ctx, c.id, op.id, { ok: true, status: res.status, ms: Date.now() - t0, bytes: result.bytes });
        return result;
      } catch (e) {
        if (!(e instanceof ConnectorError) || !transient(e) || attempt >= attempts) {
          // Échec définitif : après plusieurs essais, le message le dit.
          if (e instanceof ConnectorError && attempt > 1) e.message = `${e.message.replace(/\.$/, '')}, après ${attempt} essais.`;
          throw e;
        }
        // Essai perdu, tracé à part ; puis attente croissante avant le suivant.
        trace(ctx, c.id, op.id, { ok: false, status: (e as { httpStatus?: number }).httpStatus, ms: Date.now() - t0, error: `${e.code}: ${e.message} (essai ${attempt}, nouvel essai)` });
        await new Promise((r) => setTimeout(r, Math.min(10_000, retryAfterMs ?? c.retry.backoffMs * 2 ** (attempt - 1))));
      }
    }
  } catch (e) {
    const err = e instanceof ConnectorError ? e : new ConnectorError((e as Error).message, 500, 'internal');
    // Les refus de quota ne sont pas comptés : ils ne doivent pas prolonger le blocage.
    if (err.code !== 'quota' && err.code !== 'quota_day' && err.code !== 'throttle')
      trace(ctx, c.id, op.id, { ok: false, status: (e as { httpStatus?: number }).httpStatus, ms: Date.now() - started, error: `${err.code}: ${err.message}` });
    throw err;
  }
}

function clamp(n: number, min: number, max: number) {
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** En-tête Retry-After (secondes ou date HTTP), en millisecondes. */
function retryAfter(h: string | null): number | null {
  if (!h) return null;
  const s = Number(h);
  if (Number.isFinite(s)) return Math.max(0, s * 1000);
  const at = Date.parse(h);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}

/** Statistiques des 30 derniers jours, par opération (console d'administration). */
export function connectorStats(): { connector: string; operation: string; calls: number; errors: number; users: number; last: string | null }[] {
  return all(
    `SELECT connector, operation, COUNT(*) AS calls, SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS errors,
            COUNT(DISTINCT user_id) AS users, MAX(at) AS last
       FROM connector_calls WHERE at >= datetime('now', '-30 days') GROUP BY connector, operation`,
  );
}
