/** Liste blanche versionnée des bibliothèques embarquables. */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { dataDir, readYaml } from './config.ts';
import { latestConfig, saveConfig, type ConfigVersion } from './configStore.ts';
import { VENDOR_DIR } from './paths.ts';

export interface DependencyEntry {
  name: string;
  version: string;
  license: string;
  sha256: string;
  file: string;
  global: string;
  description: string;
  status: 'active' | 'revoked';
}

export interface DependenciesDoc {
  dependencies: DependencyEntry[];
}

export function defaultDependencies(): DependenciesDoc {
  const doc = readYaml<DependenciesDoc & { _comment?: string }>('dependencies.yaml');
  return { dependencies: doc.dependencies };
}

export function currentDependencies(): ConfigVersion<DependenciesDoc> {
  return latestConfig('dependencies', 'default', defaultDependencies);
}

export function saveDependencies(doc: DependenciesDoc, authorId: number, comment?: string): number {
  for (const d of doc.dependencies) {
    if (!d.name || !d.version || !d.sha256 || !d.file || !d.license) throw new Error(`Entrée incomplète : ${d.name ?? '?'}`);
    if (!/^[0-9a-f]{64}$/.test(d.sha256)) throw new Error(`Empreinte invalide pour ${d.name}`);
    if (!/^[\w.@-]+$/.test(d.file)) throw new Error(`Nom de fichier invalide pour ${d.name}`);
  }
  return saveConfig('dependencies', 'default', doc, authorId, comment);
}

export function sha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}

function extraVendorDir(): string {
  return resolve(dataDir(), 'vendor');
}

/** Contenu du fichier d'une dépendance, vérifié par empreinte. */
export function readDependencyFile(entry: DependencyEntry): string {
  const candidates = [resolve(VENDOR_DIR, entry.file), resolve(extraVendorDir(), entry.file)];
  const file = candidates.find((f) => existsSync(f));
  if (!file) throw new Error(`Fichier introuvable pour ${entry.name}@${entry.version}`);
  const content = readFileSync(file, 'utf8').replace(/\r\n?/g, '\n');
  const actual = sha256(content);
  if (actual !== entry.sha256) throw new Error(`Empreinte invalide pour ${entry.name}@${entry.version}`);
  return content;
}

/** Ajout d'une bibliothèque par l'administrateur : le fichier est stocké, l'empreinte calculée. */
export function storeDependencyFile(fileName: string, content: Buffer): string {
  if (!/^[\w.@-]+$/.test(fileName)) throw new Error('Nom de fichier invalide');
  mkdirSync(extraVendorDir(), { recursive: true });
  const normalized = content.toString('utf8').replace(/\r\n?/g, '\n');
  assertEmbeddable(normalized);
  writeFileSync(resolve(extraVendorDir(), fileName), normalized, 'utf8');
  return sha256(normalized);
}

/**
 * Une bibliothèque est insérée telle quelle dans une balise <script> : elle ne doit pas contenir
 * de séquence capable de fermer la balise ou de changer l'état du parseur HTML.
 */
export function assertEmbeddable(content: string): void {
  if (/<\/script/i.test(content)) throw new Error('La bibliothèque contient "</script" : intégration impossible');
  if (/<!--/.test(content) && /<script/i.test(content))
    throw new Error('La bibliothèque contient "<!--" et "<script" : intégration impossible');
}

export function findDependency(doc: DependenciesDoc, name: string, version?: string): DependencyEntry | undefined {
  return doc.dependencies.find((d) => d.name === name && (!version || d.version === version) && d.status === 'active');
}
