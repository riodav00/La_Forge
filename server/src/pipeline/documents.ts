/**
 * Fichiers d'exemple autres que des tableaux : PDF, Word, PowerPoint, texte, JSON, XML, images.
 * Extraction locale, sans dépendance supplémentaire (les .docx/.pptx sont des zip lus avec XLSX.CFB,
 * le texte des PDF est extrait au mieux des flux compressés).
 *  - profil (toujours calculé) : structure + court extrait nettoyé → seul envoi si le modèle n'accepte pas de fichiers ;
 *  - contenu complet (borné) : envoyé quand le modèle choisi accepte les fichiers.
 */
import { inflateSync } from 'node:zlib';
import * as XLSX from 'xlsx';
import { maskSuspiciousText } from './profile.ts';

export type FileKind = 'table' | 'pdf' | 'docx' | 'pptx' | 'text' | 'json' | 'xml' | 'image';

const KINDS: Record<string, FileKind> = {
  '.xlsx': 'table', '.xls': 'table', '.ods': 'table', '.csv': 'table', '.tsv': 'table',
  '.pdf': 'pdf',
  '.docx': 'docx',
  '.pptx': 'pptx',
  '.txt': 'text', '.md': 'text', '.log': 'text',
  '.json': 'json',
  '.xml': 'xml',
  '.png': 'image', '.jpg': 'image', '.jpeg': 'image', '.webp': 'image', '.gif': 'image',
};

export const SUPPORTED_EXTENSIONS = Object.keys(KINDS);

export const MIME: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

export function extOf(name: string): string {
  const m = name.toLowerCase().match(/\.[a-z0-9]+$/);
  return m ? m[0] : '';
}

export function kindOf(name: string): FileKind | undefined {
  return KINDS[extOf(name)];
}

export interface DocumentProfile {
  /** Nombre de pages (PDF) ou de diapositives (PowerPoint). */
  pages?: number;
  chars: number;
  /** Structure résumée (clés JSON, éléments XML…). */
  structure?: string;
  /** Court extrait nettoyé : seul contenu transmis quand le modèle n'accepte pas de fichiers. */
  excerpt: string;
  maskedLines: number;
  /** Le texte n'a pas pu être extrait localement (PDF scanné, polices non standard…). */
  unreadable?: boolean;
}

export interface ImageProfile {
  mimeType: string;
  width?: number;
  height?: number;
}

const EXCERPT_CHARS = 1500;

// ------------------------------------------------------------------ Texte complet

/** Texte intégral (non tronqué) d'un document ; null pour une image. */
export function extractText(data: Buffer, name: string): { text: string; pages?: number } | null {
  switch (kindOf(name)) {
    case 'docx':
      return { text: docxText(data) };
    case 'pptx':
      return pptxText(data);
    case 'pdf':
      return pdfText(data);
    case 'text':
    case 'json':
    case 'xml':
      return { text: data.toString('utf8').replace(/^﻿/, '') };
    default:
      return null;
  }
}

function decodeXml(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');
}

/** Lecteur zip/CFB fourni par SheetJS (non décrit dans ses types). */
interface ZipContainer {
  FullPaths: string[];
}
interface CfbApi {
  read(data: Buffer, opts: { type: 'buffer' }): ZipContainer;
  find(zip: ZipContainer, path: string): { content?: Uint8Array } | null;
}
const CFB = (XLSX as unknown as { CFB: CfbApi }).CFB;

function zipEntry(zip: ZipContainer, path: string): string | null {
  const e = CFB.find(zip, `/${path}`);
  if (!e?.content) return null;
  return Buffer.from(e.content).toString('utf8');
}

/** Paragraphes d'un XML Office : texte des balises <x:t>, un paragraphe par </x:p>. */
function officeParagraphs(xml: string, ns: 'w' | 'a'): string[] {
  return xml
    .split(new RegExp(`</${ns}:p>`))
    .map((p) => [...p.matchAll(new RegExp(`<${ns}:t(?:\\s[^>]*)?>([^<]*)</${ns}:t>`, 'g'))].map((m) => decodeXml(m[1])).join(''))
    .map((t) => t.trim())
    .filter(Boolean);
}

function docxText(data: Buffer): string {
  const zip = CFB.read(data, { type: 'buffer' });
  const xml = zipEntry(zip, 'word/document.xml');
  if (xml === null) throw new Error('document Word illisible');
  return officeParagraphs(xml, 'w').join('\n');
}

function pptxText(data: Buffer): { text: string; pages: number } {
  const zip = CFB.read(data, { type: 'buffer' });
  const slides = zip.FullPaths.map((p) => p.match(/ppt\/slides\/slide(\d+)\.xml$/))
    .filter((m): m is RegExpMatchArray => Boolean(m))
    .sort((a, b) => Number(a[1]) - Number(b[1]));
  if (!slides.length) throw new Error('présentation PowerPoint illisible');
  const text = slides
    .map((m) => `--- Diapositive ${m[1]} ---\n${officeParagraphs(zipEntry(zip, m[0]) ?? '', 'a').join('\n')}`)
    .join('\n\n');
  return { text, pages: slides.length };
}

/** Extraction de texte « au mieux » : opérateurs Tj/TJ des flux (décompressés si FlateDecode). */
function pdfText(data: Buffer): { text: string; pages: number } {
  const raw = data.toString('latin1');
  if (!raw.startsWith('%PDF')) throw new Error('fichier PDF illisible');
  const pages = (raw.match(/\/Type\s*\/Page(?![s\w])/g) ?? []).length;
  const chunks: string[] = [];
  const re = /<<([^]*?)>>\s*stream\r?\n/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw))) {
    const start = m.index + m[0].length;
    const end = raw.indexOf('endstream', start);
    if (end < 0) break;
    let content = data.subarray(start, end);
    if (/\/FlateDecode/.test(m[1])) {
      try {
        content = inflateSync(content);
      } catch {
        continue;
      }
    } else if (/\/Filter/.test(m[1])) continue; // images et autres encodages
    const s = content.toString('latin1');
    if (/\bBT\b/.test(s)) chunks.push(pdfOperators(s));
    re.lastIndex = end;
  }
  return { text: chunks.join('\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim(), pages };
}

function pdfString(s: string): string {
  return s.replace(/\\([nrtbf()\\]|[0-7]{1,3})/g, (_, e: string) =>
    /^[0-7]/.test(e) ? String.fromCharCode(parseInt(e, 8)) : ({ n: '\n', r: '', t: '\t', b: '', f: '', '(': '(', ')': ')', '\\': '\\' } as Record<string, string>)[e],
  );
}

function pdfOperators(s: string): string {
  let out = '';
  // Branches exclusives (« \x » ou un caractère autre que « \ ») : sinon une suite d'échappements sans « TJ » derrière
  // fait essayer au moteur un nombre exponentiel de découpages, et le serveur se fige sur le PDF.
  const re = /\((?:\\.|[^\\)])*\)\s*(?:Tj|'|")|\[((?:\\.|[^\]\\])*)\]\s*TJ|\bT\*|\bET\b|-?\d*\.?\d+\s+-?\d*\.?\d+\s+T[dD]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s))) {
    const tok = m[0];
    if (tok.endsWith('TJ')) {
      for (const part of (m[1] ?? '').matchAll(/\((?:\\.|[^\\)])*\)|-?\d+\.?\d*/g)) {
        if (part[0].startsWith('(')) out += pdfString(part[0].slice(1, -1));
        else if (Number(part[0]) < -200) out += ' ';
      }
    } else if (tok.startsWith('(')) out += pdfString(tok.slice(1, tok.lastIndexOf(')')));
    else out += '\n';
  }
  return out;
}

// ------------------------------------------------------------------ Profil (mode restreint)

function jsonStructure(text: string): string {
  try {
    const describe = (v: unknown, depth: number): string => {
      if (Array.isArray(v)) return `liste de ${v.length} élément(s)${v.length && depth < 2 ? ` de ${describe(v[0], depth + 1)}` : ''}`;
      if (v && typeof v === 'object') {
        const keys = Object.keys(v);
        return `objet {${keys.slice(0, 25).join(', ')}${keys.length > 25 ? ', …' : ''}}`;
      }
      return v === null ? 'null' : typeof v;
    };
    return describe(JSON.parse(text), 0);
  } catch {
    return 'JSON invalide';
  }
}

function xmlStructure(text: string): string {
  const names = [...text.matchAll(/<([A-Za-z_][\w:.-]*)[\s>/]/g)].map((m) => m[1]).filter((n) => !n.startsWith('?'));
  const counts = new Map<string, number>();
  for (const n of names) counts.set(n, (counts.get(n) ?? 0) + 1);
  const list = [...counts].slice(0, 30).map(([n, c]) => `${n}×${c}`);
  return `racine <${names[0] ?? '?'}>, éléments : ${list.join(', ')}${counts.size > 30 ? ', …' : ''}`;
}

export function profileDocument(data: Buffer, name: string): DocumentProfile {
  const kind = kindOf(name);
  const extracted = extractText(data, name) ?? { text: '' };
  const { text, masked } = maskSuspiciousText(extracted.text);
  const excerpt = text.length > EXCERPT_CHARS ? `${text.slice(0, EXCERPT_CHARS)}…` : text;
  return {
    pages: extracted.pages,
    chars: extracted.text.length,
    structure: kind === 'json' ? jsonStructure(extracted.text) : kind === 'xml' ? xmlStructure(extracted.text) : undefined,
    excerpt,
    maskedLines: masked,
    unreadable: kind === 'pdf' && extracted.text.trim().length < 20 ? true : undefined,
  };
}

export function profileImage(data: Buffer, name: string): ImageProfile {
  const mimeType = MIME[extOf(name)] ?? 'application/octet-stream';
  if (data.length > 24 && data.readUInt32BE(0) === 0x89504e47) return { mimeType, width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  if (data[0] === 0xff && data[1] === 0xd8) {
    let i = 2;
    while (i + 9 < data.length) {
      if (data[i] !== 0xff) break;
      const marker = data[i + 1];
      const len = data.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { mimeType, height: data.readUInt16BE(i + 5), width: data.readUInt16BE(i + 7) };
      i += 2 + len;
    }
  }
  if (data.length > 10 && data.toString('ascii', 0, 3) === 'GIF') return { mimeType, width: data.readUInt16LE(6), height: data.readUInt16LE(8) };
  return { mimeType };
}
