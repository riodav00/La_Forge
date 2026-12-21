/**
 * Fichiers renvoyés par un connecteur (ADR-005) : décodage, reconnaissance du type d'après le CONTENU (jamais d'après le
 * nom ou le type annoncé), refus de ce qui peut agir à l'ouverture, nom du fichier.
 *
 * Acceptés : données (CSV, TSV, texte, JSON, XML), documents bureautiques (Word, Excel, PowerPoint en Office Open XML,
 * OpenDocument) et PDF. Refusés : macros (vbaProject.bin, formats « …m », scripts OpenDocument), objets OLE incorporés,
 * anciens formats binaires d'Office, PDF actifs (JavaScript, lancement, fichiers incorporés), et tout le reste.
 * Lecture des archives : lecteur zip de SheetJS (XLSX.CFB), déjà embarqué par la Forge.
 */
import { inflateSync } from 'node:zlib';
import * as XLSX from 'xlsx';
import type { FileFamily } from '../core/connectors.ts';
import { extractText } from '../pipeline/documents.ts';
import { ConnectorError } from './errors.ts';

export interface ConnectorFile {
  name: string;
  /** Extension reconnue, sans le point (csv, xlsx, pdf…). */
  ext: string;
  mime: string;
  family: FileFamily;
  size: number;
  data: Buffer;
}

export const FILE_TYPES: Record<string, { family: FileFamily; mime: string; label: string }> = {
  csv: { family: 'data', mime: 'text/csv', label: 'CSV' },
  tsv: { family: 'data', mime: 'text/tab-separated-values', label: 'TSV' },
  txt: { family: 'data', mime: 'text/plain', label: 'texte' },
  json: { family: 'data', mime: 'application/json', label: 'JSON' },
  xml: { family: 'data', mime: 'application/xml', label: 'XML' },
  docx: { family: 'office', mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', label: 'Word' },
  xlsx: { family: 'office', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', label: 'Excel' },
  pptx: { family: 'office', mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', label: 'PowerPoint' },
  odt: { family: 'office', mime: 'application/vnd.oasis.opendocument.text', label: 'OpenDocument texte' },
  ods: { family: 'office', mime: 'application/vnd.oasis.opendocument.spreadsheet', label: 'OpenDocument classeur' },
  odp: { family: 'office', mime: 'application/vnd.oasis.opendocument.presentation', label: 'OpenDocument présentation' },
  pdf: { family: 'pdf', mime: 'application/pdf', label: 'PDF' },
};

export const FAMILY_LABEL: Record<FileFamily, string> = {
  data: 'données (CSV, TSV, texte, JSON, XML)',
  office: 'documents bureautiques (Word, Excel, PowerPoint, OpenDocument)',
  pdf: 'PDF',
};

const refuse = (why: string) => new ConnectorError(`Fichier refusé par la Forge : ${why}.`, 502, 'file');

// ------------------------------------------------------------------ Décodage

/** Contenu encodé d'un champ de la réponse (base64 ou base64url, espaces et retours à la ligne tolérés). */
export function decodeFileField(value: unknown, encoding: 'base64' | 'base64url'): Buffer {
  if (typeof value !== 'string') throw new ConnectorError('Réponse du service sans fichier (champ absent ou vide).', 502, 'format');
  const text = value.replace(/\s+/g, '');
  const ok = encoding === 'base64url' ? /^[A-Za-z0-9_+/=-]*$/ : /^[A-Za-z0-9+/=]*$/;
  if (!text || !ok.test(text)) throw new ConnectorError(`Réponse du service illisible : fichier mal encodé (${encoding} attendu).`, 502, 'format');
  return Buffer.from(text, encoding === 'base64url' ? 'base64url' : 'base64');
}

/** Valeur d'un champ « a.b.c » d'une réponse JSON. */
export function fieldAt(data: unknown, path: string): unknown {
  let v: unknown = data;
  for (const k of path.split('.')) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
    v = (v as Record<string, unknown>)[k];
  }
  return v;
}

/** Réponse sans le champ du fichier (le reste — métadonnées — reste disponible). */
export function withoutField(data: unknown, path: string): unknown {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  const [head, ...rest] = path.split('.');
  const copy = { ...(data as Record<string, unknown>) };
  if (!rest.length) delete copy[head];
  else if (head in copy) copy[head] = withoutField(copy[head], rest.join('.'));
  return copy;
}

// ------------------------------------------------------------------ Reconnaissance

interface ZipContainer {
  FullPaths: string[];
}
interface CfbApi {
  read(data: Buffer, opts: { type: 'buffer' }): ZipContainer;
  find(zip: ZipContainer, path: string): { content?: Uint8Array } | null;
}
const CFB = (XLSX as unknown as { CFB: CfbApi }).CFB;

const startsWith = (data: Buffer, sig: number[]) => sig.every((b, i) => data[i] === b);
/** Signature d'un conteneur binaire d'Office (OLE / CFB). */
const OLE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

/** Document bureautique (archive zip) : type, ou motif de refus. */
function inspectZip(data: Buffer): string {
  let zip: ZipContainer;
  try {
    zip = CFB.read(data, { type: 'buffer' });
  } catch {
    throw refuse('archive illisible');
  }
  // Chemins sans la racine (« Root Entry/… » ou « /… »).
  const paths = zip.FullPaths.map((p) => p.replace(/^[^/]*\//, '').replace(/^\/+/, ''));
  const has = (p: string) => paths.some((x) => x.toLowerCase() === p.toLowerCase());
  const entry = (p: string): string | null => {
    const e = CFB.find(zip, `/${p}`);
    return e?.content ? Buffer.from(e.content).toString('utf8') : null;
  };
  // Objet OLE incorporé (macros, paquet exécutable), quel que soit son nom : conteneur binaire d'Office dans l'archive.
  const ole = paths.some((p) => {
    const c = CFB.find(zip, `/${p}`)?.content;
    return Boolean(c && c.length >= 8 && startsWith(Buffer.from(c.subarray(0, 8)), OLE));
  });
  if (has('[Content_Types].xml')) {
    const types = entry('[Content_Types].xml') ?? '';
    // Type « à macros » d'une partie présente : une déclaration par défaut (« Default ») inutilisée ne compte pas
    // (certains logiciels listent tous les types connus).
    const macroType = /macroEnabled|vbaProject/i;
    const declared = [...types.matchAll(/<(Override|Default)\b[^>]*>/gi)].some(([tag]) => {
      if (!macroType.test(tag)) return false;
      const ext = /Extension="([^"]+)"/i.exec(tag)?.[1];
      return !ext || paths.some((x) => x.toLowerCase().endsWith(`.${ext.toLowerCase()}`));
    });
    if (paths.some((p) => /vbaproject\.bin$/i.test(p)) || declared) throw refuse('document Office à macros');
    if (ole || paths.some((p) => /(^|\/)activeX\//i.test(p))) throw refuse('document Office avec des objets incorporés actifs (ActiveX, OLE)');
    if (has('word/document.xml')) return 'docx';
    if (has('xl/workbook.xml')) return 'xlsx';
    if (has('ppt/presentation.xml')) return 'pptx';
    throw refuse('archive Office de type inconnu');
  }
  const mimetype = (entry('mimetype') ?? '').trim();
  const odf: Record<string, string> = {
    'application/vnd.oasis.opendocument.text': 'odt',
    'application/vnd.oasis.opendocument.spreadsheet': 'ods',
    'application/vnd.oasis.opendocument.presentation': 'odp',
  };
  if (odf[mimetype]) {
    if (paths.some((p) => /^(basic|scripts)\//i.test(p))) throw refuse('document OpenDocument avec des macros');
    if (ole) throw refuse('document OpenDocument avec des objets OLE incorporés');
    return odf[mimetype];
  }
  throw refuse('archive (zip) : seuls les documents bureautiques sont acceptés');
}

/** Marqueurs d'un PDF actif (cherchés dans le fichier et dans ses flux compressés). */
const ACTIVE_PDF = /\/(JavaScript|JS|Launch|EmbeddedFiles?|RichMedia)(?![A-Za-z])/;

function inspectPdf(data: Buffer): void {
  const raw = data.toString('latin1');
  if (ACTIVE_PDF.test(raw)) throw refuse('PDF actif (JavaScript, lancement d’application ou fichier incorporé)');
  // Flux compressés (objets regroupés) : décompressés et relus, dans une limite raisonnable.
  let budget = 50 * 1024 * 1024;
  const re = /stream\r?\n/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) && budget > 0) {
    const start = m.index + m[0].length;
    const end = raw.indexOf('endstream', start);
    if (end < 0) break;
    try {
      const out = inflateSync(data.subarray(start, end), { maxOutputLength: Math.min(budget, 20 * 1024 * 1024) });
      budget -= out.byteLength;
      if (ACTIVE_PDF.test(out.toString('latin1'))) throw refuse('PDF actif (JavaScript, lancement d’application ou fichier incorporé)');
    } catch (e) {
      if (e instanceof ConnectorError) throw e;
      /* flux non compressé ou autre filtre : déjà relu en clair */
    }
    re.lastIndex = end;
  }
}

/** Texte : sans caractère de contrôle (hors tabulation et retours à la ligne), en UTF-8 ou en Windows-1252. */
function textKind(data: Buffer, suggestedExt: string): string | null {
  const sample = data.subarray(0, 256 * 1024);
  for (const b of sample) if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d && b !== 0x0c) return null;
  const text = sample.toString('utf8').replace(/^\uFEFF/, '').trim();
  if (/^[[{]/.test(text)) {
    try {
      JSON.parse(data.toString('utf8').replace(/^\uFEFF/, ''));
      return 'json';
    } catch {
      /* pas du JSON : texte */
    }
  }
  if (/^<(\?xml|[A-Za-z_][\w.-]*[\s>/])/.test(text)) return 'xml';
  if (['csv', 'tsv', 'txt'].includes(suggestedExt)) return suggestedExt;
  const lines = text.split(/\r?\n/).slice(0, 20).filter(Boolean);
  if (lines.length >= 2) {
    for (const [sep, ext] of [['\t', 'tsv'], [';', 'csv'], [',', 'csv']] as const) {
      const counts = lines.map((l) => l.split(sep).length - 1);
      if (counts[0] > 0 && counts.every((c) => c === counts[0])) return ext;
    }
  }
  return 'txt';
}

/** Type reconnu d'après le contenu (extension sans point), ou refus motivé. */
export function detectType(data: Buffer, suggestedExt = ''): string {
  if (!data.byteLength) throw refuse('fichier vide');
  if (startsWith(data, [0x50, 0x4b, 0x03, 0x04])) return inspectZip(data);
  if (startsWith(data, OLE)) throw refuse('ancien format Office (.doc, .xls, .ppt), qui peut contenir des macros : demandez le format .docx, .xlsx ou .pptx');
  if (data.subarray(0, 1024).toString('latin1').includes('%PDF-')) {
    inspectPdf(data);
    return 'pdf';
  }
  const text = textKind(data, suggestedExt);
  if (text) return text;
  throw refuse('type de fichier non accepté (seuls les données, documents bureautiques et PDF le sont)');
}

// ------------------------------------------------------------------ Nom et contrôle complet

/** Nom sûr : sans dossier ni caractère réservé, 120 caractères au plus, avec l'extension du type reconnu. */
export function safeFileName(suggested: string | null | undefined, ext: string): string {
  let base = String(suggested ?? '')
    .split(/[\\/]/)
    .pop()!
    .replace(/[\u0000-\u001f\u007f<>:"|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '');
  base = base.replace(/\.[A-Za-z0-9]{1,5}$/, '').trim() || 'fichier';
  return `${base.slice(0, 115)}.${ext}`;
}

/** Extension annoncée par un nom (sans point, en minuscules). */
export const extOfName = (name: string | null | undefined) => (String(name ?? '').toLowerCase().match(/\.([a-z0-9]{1,5})$/) ?? [])[1] ?? '';

/** Contrôle complet d'un fichier renvoyé : taille, type reconnu, famille permise par l'opération, nom. */
export function inspectFile(data: Buffer, opts: { name?: string | null; families?: readonly FileFamily[]; maxKb: number }): ConnectorFile {
  if (data.byteLength > opts.maxKb * 1024) throw refuse(`fichier trop volumineux (${Math.ceil(data.byteLength / 1024)} Ko, ${opts.maxKb} Ko au plus)`);
  const ext = detectType(data, extOfName(opts.name));
  const t = FILE_TYPES[ext];
  if (opts.families && !opts.families.includes(t.family))
    throw refuse(`fichier ${t.label} : cette fonction n'accepte que ${opts.families.map((f) => FAMILY_LABEL[f]).join(', ')}`);
  return { name: safeFileName(opts.name, ext), ext, mime: t.mime, family: t.family, size: data.byteLength, data };
}

// ------------------------------------------------------------------ Texte (agents)

const decodeXml = (t: string) =>
  t
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');

/**
 * Texte d'un fichier renvoyé, pour un agent IA (il ne reçoit jamais le fichier lui-même) : classeurs en CSV par feuille,
 * documents en paragraphes, PDF au mieux (null : texte non extractible, ex. PDF scanné). Borné à maxChars.
 */
export function fileText(f: ConnectorFile, maxChars: number): { text: string | null; truncated: boolean } {
  let text: string | null = null;
  try {
    if (f.family === 'data') text = f.data.toString('utf8').replace(/^\uFEFF/, '');
    else if (f.ext === 'xlsx' || f.ext === 'ods') {
      const wb = XLSX.read(f.data, { type: 'buffer' });
      text = wb.SheetNames.map((n) => `## Feuille « ${n} »\n${XLSX.utils.sheet_to_csv(wb.Sheets[n], { FS: ';' })}`).join('\n\n');
    } else if (f.ext === 'odt' || f.ext === 'odp') {
      const xml = CFB.find(CFB.read(f.data, { type: 'buffer' }), '/content.xml')?.content;
      text = xml
        ? decodeXml(
            Buffer.from(xml)
              .toString('utf8')
              .replace(/<\/text:(p|h)>/g, '\n')
              .replace(/<text:tab\/>/g, '\t')
              .replace(/<[^>]+>/g, ''),
          )
            .replace(/\n{3,}/g, '\n\n')
            .trim()
        : null;
    } else text = extractText(f.data, f.name)?.text ?? null;
  } catch {
    text = null;
  }
  if (text !== null && !text.trim()) text = null;
  const truncated = text !== null && text.length > maxChars;
  return { text: text && truncated ? text.slice(0, maxChars) : text, truncated };
}
