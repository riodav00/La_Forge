/**
 * Fichiers produits par l'interpréteur de code du fournisseur (ADR-003, lot 5) : un tableau Excel, un graphique, un CSV…
 *
 * Le fournisseur les garde quelques minutes dans le conteneur de l'interpréteur ; la Forge les rapatrie aussitôt la
 * réponse reçue, les contrôle, puis les range sous data/studio-outputs/<conversation>/ (chiffrés). Seuls sortent :
 * - les types permis (OUTPUT_TYPES), reconnus à leur contenu et non à leur seul nom (un « .png » doit être une image
 *   PNG, un « .xlsx » un classeur sans macro) ; HTML, SVG, scripts et exécutables sont refusés ;
 * - dans la limite de taille et de nombre par conversation.
 * Un fichier refusé est signalé dans la conversation, jamais transmis.
 *
 * Les fichiers suivent la conversation : effacés avec elle, et au plus tard après OUTPUT_RETENTION_DAYS jours.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { dataDir } from '../core/config.ts';
import { seal, unseal } from '../core/crypto.ts';

/** Types permis : extension → type MIME et contrôle du contenu. */
export const OUTPUT_TYPES: Record<string, { mime: string; check: (b: Buffer) => string | null }> = {
  '.png': { mime: 'image/png', check: (b) => (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ? null : "ce n'est pas une image PNG") },
  '.jpg': { mime: 'image/jpeg', check: jpeg },
  '.jpeg': { mime: 'image/jpeg', check: jpeg },
  '.gif': { mime: 'image/gif', check: (b) => (/^GIF8[79]a/.test(b.subarray(0, 6).toString('latin1')) ? null : "ce n'est pas une image GIF") },
  '.webp': { mime: 'image/webp', check: (b) => (b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP' ? null : "ce n'est pas une image WebP") },
  '.pdf': { mime: 'application/pdf', check: (b) => (b.subarray(0, 5).toString('latin1') === '%PDF-' ? null : "ce n'est pas un PDF") },
  '.xlsx': { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', check: (b) => office(b, 'xl/') },
  '.docx': { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', check: (b) => office(b, 'word/') },
  '.pptx': { mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', check: (b) => office(b, 'ppt/') },
  '.csv': { mime: 'text/csv', check: text },
  '.tsv': { mime: 'text/tab-separated-values', check: text },
  '.txt': { mime: 'text/plain', check: text },
  '.md': { mime: 'text/markdown', check: text },
  '.json': { mime: 'application/json', check: (b) => text(b) ?? (isJson(b) ? null : "ce n'est pas du JSON valide") },
};

export const MAX_OUTPUT_BYTES = 20 * 1024 * 1024;
export const MAX_OUTPUTS_PER_CONVERSATION = 20;
export const OUTPUT_RETENTION_DAYS = 7;
const PURPOSE = 'studio-output';

function jpeg(b: Buffer): string | null {
  return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff ? null : "ce n'est pas une image JPEG";
}

/** Texte : UTF-8 lisible, sans octet nul ni balise de script ou de page (ouvert par erreur dans un navigateur). */
function text(b: Buffer): string | null {
  if (b.includes(0)) return "ce n'est pas un fichier texte";
  const s = b.subarray(0, 64 * 1024).toString('utf8');
  if (/<\s*(script|html|iframe|object|embed)\b|javascript:/i.test(s)) return 'contenu actif (HTML ou script) refusé';
  return null;
}

function isJson(b: Buffer): boolean {
  try {
    JSON.parse(b.toString('utf8'));
    return true;
  } catch {
    return false;
  }
}

/**
 * Document Office (OOXML) : une archive ZIP qui contient le dossier attendu, sans macro (vbaProject.bin), sans objet
 * incorporé exécutable ni ActiveX. Les noms des entrées sont lus dans le répertoire central (sans décompresser).
 */
function office(b: Buffer, folder: string): string | null {
  if (!(b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04)) return "ce n'est pas un document Office";
  const names = zipNames(b);
  if (!names) return 'archive illisible';
  if (!names.includes('[Content_Types].xml') || !names.some((n) => n.startsWith(folder))) return "ce n'est pas le document Office annoncé";
  const bad = names.find((n) => /vbaProject\.bin$|\/activeX\/|\/embeddings\/.*\.(bin|exe|dll|bat|cmd|js|vbs|ps1)$/i.test(n));
  if (bad) return `contenu actif refusé (${bad.split('/').at(-1)})`;
  return null;
}

/** Noms des entrées d'une archive ZIP, d'après son répertoire central ; null si l'archive est illisible. */
export function zipNames(b: Buffer): string[] | null {
  // Fin du répertoire central : signature 0x06054b50, cherchée depuis la fin (commentaire de 64 Ko au plus).
  let end = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 22 - 65_535); i--) {
    if (b.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) return null;
  const count = b.readUInt16LE(end + 10);
  let p = b.readUInt32LE(end + 16);
  const names: string[] = [];
  for (let k = 0; k < count && k < 10_000; k++) {
    if (p + 46 > b.length || b.readUInt32LE(p) !== 0x02014b50) return null;
    const nameLen = b.readUInt16LE(p + 28);
    const extraLen = b.readUInt16LE(p + 30);
    const commentLen = b.readUInt16LE(p + 32);
    names.push(b.subarray(p + 46, p + 46 + nameLen).toString('utf8'));
    p += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

/** Nom sûr pour l'utilisateur : sans chemin ni caractère réservé, 120 caractères au plus. */
export function safeName(name: string): string {
  const base = name.split(/[\\/]/).at(-1) ?? 'fichier';
  return (
    base
      .replace(/[\u0000-\u001f<>:"|?*]/g, '_')
      .replace(/^\.+/, '')
      .slice(-120) || 'fichier'
  );
}

const extOf = (name: string) => (/\.[a-z0-9]{1,5}$/i.exec(name)?.[0] ?? '').toLowerCase();

/** Contrôle d'un fichier produit : type permis, reconnu à son contenu, taille. Message d'erreur, ou null. */
export function checkOutput(name: string, data: Buffer): { ok: true; mime: string } | { ok: false; reason: string } {
  const t = OUTPUT_TYPES[extOf(name)];
  if (!t) return { ok: false, reason: `type de fichier non permis (${extOf(name) || 'sans extension'})` };
  if (!data.length) return { ok: false, reason: 'fichier vide' };
  if (data.length > MAX_OUTPUT_BYTES) return { ok: false, reason: `trop volumineux (${Math.round(data.length / 1024 / 1024)} Mo, ${MAX_OUTPUT_BYTES / 1024 / 1024} Mo au plus)` };
  const problem = t.check(data);
  return problem ? { ok: false, reason: problem } : { ok: true, mime: t.mime };
}

// ------------------------------------------------------------------ Rangement

export interface StoredOutput {
  id: string;
  name: string;
  mime: string;
  size: number;
}

function dirOf(conversationId: string): string {
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(conversationId)) throw new Error('conversation invalide');
  return resolve(dataDir(), 'studio-outputs', conversationId);
}

export function saveOutput(conversationId: string, name: string, mime: string, data: Buffer): StoredOutput {
  const dir = dirOf(conversationId);
  mkdirSync(dir, { recursive: true });
  const id = randomBytes(9).toString('base64url');
  const meta: StoredOutput = { id, name: safeName(name), mime, size: data.length };
  writeFileSync(resolve(dir, `${id}.bin`), seal(PURPOSE, data.toString('base64')));
  writeFileSync(resolve(dir, `${id}.json`), JSON.stringify(meta));
  return meta;
}

export function countOutputs(conversationId: string): number {
  const dir = dirOf(conversationId);
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')).length : 0;
}

export function readOutput(conversationId: string, id: string): (StoredOutput & { data: Buffer }) | null {
  if (!/^[A-Za-z0-9_-]{6,32}$/.test(id)) return null;
  const dir = dirOf(conversationId);
  const metaPath = resolve(dir, `${id}.json`);
  if (!existsSync(metaPath)) return null;
  const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as StoredOutput;
  const plain = unseal(PURPOSE, readFileSync(resolve(dir, `${id}.bin`), 'utf8'));
  return plain === null ? null : { ...meta, data: Buffer.from(plain, 'base64') };
}

export function removeOutputs(conversationId: string): void {
  try {
    rmSync(dirOf(conversationId), { recursive: true, force: true });
  } catch {
    /* identifiant invalide : rien à effacer */
  }
}

/** Ménage : fichiers produits plus vieux que la durée de conservation. */
export function purgeOutputs(now = Date.now()): number {
  const root = resolve(dataDir(), 'studio-outputs');
  if (!existsSync(root)) return 0;
  let n = 0;
  for (const conv of readdirSync(root)) {
    const dir = resolve(root, conv);
    for (const f of readdirSync(dir).filter((x) => x.endsWith('.json'))) {
      if (now - statSync(resolve(dir, f)).mtimeMs < OUTPUT_RETENTION_DAYS * 86_400_000) continue;
      rmSync(resolve(dir, f), { force: true });
      rmSync(resolve(dir, f.replace(/\.json$/, '.bin')), { force: true });
      n++;
    }
    if (!readdirSync(dir).length) rmSync(dir, { recursive: true, force: true });
  }
  return n;
}
