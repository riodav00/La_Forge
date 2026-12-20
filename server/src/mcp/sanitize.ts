/**
 * Ce qu'un serveur MCP annonce est NON FIABLE : descriptions et schémas peuvent porter des consignes cachées pour l'IA
 * (« tool poisoning »). La Forge ne transmet au modèle que des textes nettoyés (caractères invisibles et balises
 * retirés, lignes ressemblant à des consignes masquées, longueur bornée) et un schéma d'entrée réduit à l'essentiel.
 * L'administrateur voit les textes bruts et les signaux d'alerte lors de la revue.
 */
import { createHash } from 'node:crypto';
import { maskSuspiciousText } from '../pipeline/profile.ts';
import { ConnectorError } from '../connectors/errors.ts';
import type { McpToolInfo } from './client.ts';

/** Caractères invisibles ou de contrôle de direction : servent à cacher du texte à un lecteur humain. */
const INVISIBLE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;
const TAG = /<\/?[A-Za-z][^>]{0,200}>/g;

export function sanitizeText(raw: unknown, max: number): string {
  const s = typeof raw === 'string' ? raw : '';
  const cleaned = s.replace(INVISIBLE, '').replace(TAG, ' ').replace(/[<>]/g, ' ').replace(/[ \t]+/g, ' ');
  const masked = maskSuspiciousText(cleaned).text.replace(/\n{3,}/g, '\n\n').trim();
  return masked.length > max ? `${masked.slice(0, max - 1)}…` : masked;
}

/** Signaux d'alerte d'une description, pour l'administrateur qui la relit. */
export function descriptionWarnings(raw: unknown): string[] {
  const s = typeof raw === 'string' ? raw : '';
  const out: string[] = [];
  if (INVISIBLE.test(s)) out.push('caractères invisibles');
  INVISIBLE.lastIndex = 0;
  if (TAG.test(s)) out.push('balises (<…>) : texte souvent destiné à l’IA');
  TAG.lastIndex = 0;
  if (maskSuspiciousText(s.replace(INVISIBLE, '')).masked) out.push('lignes qui ressemblent à des consignes pour l’IA (masquées)');
  if (s.length > 1500) out.push(`description très longue (${s.length} caractères)`);
  return out;
}

const PROP = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const TYPES = new Set(['string', 'number', 'integer', 'boolean', 'array', 'object']);

/** Schéma JSON réduit : types, descriptions nettoyées, bornes et valeurs permises ; rien d'autre. */
export function sanitizeSchema(raw: unknown, depth = 0): Record<string, unknown> {
  const s = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const type = typeof s.type === 'string' && TYPES.has(s.type) ? s.type : depth === 0 ? 'object' : 'string';
  const out: Record<string, unknown> = { type };
  if (typeof s.description === 'string' && s.description.trim()) out.description = sanitizeText(s.description, 200);
  if (Array.isArray(s.enum)) out.enum = s.enum.filter((v) => ['string', 'number', 'boolean'].includes(typeof v)).slice(0, 50).map((v) => (typeof v === 'string' ? v.slice(0, 100) : v));
  for (const k of ['minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems'] as const) if (typeof s[k] === 'number' && Number.isFinite(s[k])) out[k] = s[k];
  if (typeof s.format === 'string' && /^[a-z-]{1,20}$/.test(s.format)) out.format = s.format;
  if (type === 'object') {
    const props = s.properties && typeof s.properties === 'object' ? Object.entries(s.properties as Record<string, unknown>).filter(([k]) => PROP.test(k)).slice(0, 40) : [];
    if (depth < 3) out.properties = Object.fromEntries(props.map(([k, v]) => [k, sanitizeSchema(v, depth + 1)]));
    const names = new Set(props.map(([k]) => k));
    const required = Array.isArray(s.required) ? s.required.filter((r): r is string => typeof r === 'string' && names.has(r)) : [];
    if (required.length) out.required = required;
    out.additionalProperties = false;
  }
  if (type === 'array' && depth < 3) out.items = sanitizeSchema(s.items ?? {}, depth + 1);
  return out;
}

/** Empreinte d'une définition d'outil telle que le serveur l'annonce (nom, description, schéma, annotations). */
export function toolHash(t: McpToolInfo): string {
  const canon = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])])) : v;
  const key = { name: t.name, title: t.title ?? null, description: t.description ?? '', inputSchema: t.inputSchema ?? {}, annotations: t.annotations ?? null };
  return createHash('sha256').update(JSON.stringify(canon(key))).digest('hex').slice(0, 32);
}

const MAX_ARGS_CHARS = 16_000;

/** Paramètres demandés par le modèle, vérifiés contre le schéma relu (premier niveau : noms, présence, types). */
export function checkArgs(schema: Record<string, unknown>, args: unknown, label: string): Record<string, unknown> {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new ConnectorError(`« ${label} » : paramètres attendus sous forme d'objet.`, 400, 'input');
  const a = args as Record<string, unknown>;
  if (JSON.stringify(a).length > MAX_ARGS_CHARS) throw new ConnectorError(`« ${label} » : paramètres trop volumineux.`, 400, 'input');
  const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  for (const k of Object.keys(a)) if (!(k in props)) throw new ConnectorError(`« ${label} » : paramètre « ${k.slice(0, 64)} » inconnu.`, 400, 'input');
  for (const r of (schema.required as string[] | undefined) ?? []) if (a[r] === undefined || a[r] === null) throw new ConnectorError(`« ${label} » : paramètre « ${r} » obligatoire.`, 400, 'input');
  for (const [k, v] of Object.entries(a)) {
    if (v === null || v === undefined) continue;
    const p = props[k];
    const ok =
      p.type === 'string' ? typeof v === 'string' :
      p.type === 'integer' ? Number.isInteger(v) :
      p.type === 'number' ? typeof v === 'number' && Number.isFinite(v) :
      p.type === 'boolean' ? typeof v === 'boolean' :
      p.type === 'array' ? Array.isArray(v) :
      p.type === 'object' ? typeof v === 'object' && !Array.isArray(v) : true;
    if (!ok) throw new ConnectorError(`« ${label} » : paramètre « ${k} » de type ${String(p.type)} attendu.`, 400, 'input');
    if (Array.isArray(p.enum) && !p.enum.includes(v as never)) throw new ConnectorError(`« ${label} » : valeur de « ${k} » non permise.`, 400, 'input');
    if (typeof v === 'string' && typeof p.maxLength === 'number' && v.length > p.maxLength) throw new ConnectorError(`« ${label} » : « ${k} » trop long.`, 400, 'input');
  }
  return a;
}
