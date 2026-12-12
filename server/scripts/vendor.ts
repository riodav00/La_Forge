/**
 * Copie les bibliothèques autorisées dans /vendor et vérifie / produit leur empreinte sha256.
 * - Si config/dependencies.yaml n'existe pas : il est créé (liste blanche par défaut).
 * - S'il existe : chaque fichier vendor est comparé à l'empreinte déclarée (échec si divergence).
 */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stringify, parse } from 'yaml';
import { ROOT } from '../src/core/paths.ts';

const SOURCES = [
  {
    name: 'xlsx',
    version: '0.20.3',
    license: 'Apache-2.0',
    global: 'XLSX',
    description: 'SheetJS : lecture et écriture de fichiers Excel/CSV dans le navigateur',
    from: 'node_modules/xlsx/dist/xlsx.full.min.js',
    file: 'xlsx-0.20.3.full.min.js',
  },
  {
    name: 'dompurify',
    version: '3.5.1',
    license: 'MPL-2.0 OR Apache-2.0',
    global: 'DOMPurify',
    description: 'Assainissement de contenu HTML avant insertion dans la page',
    from: 'node_modules/dompurify/dist/purify.min.js',
    file: 'dompurify-3.5.1.min.js',
  },
  {
    name: 'chart.js',
    version: '4.6.3',
    license: 'MIT',
    global: 'Chart',
    description: 'Graphiques (barres, courbes, secteurs) dessinés localement',
    from: 'node_modules/chart.js/dist/chart.umd.min.js',
    file: 'chart.js-4.6.3.umd.min.js',
  },
];

const vendorDir = join(ROOT, 'vendor');
const depsFile = join(ROOT, 'config', 'dependencies.yaml');
mkdirSync(vendorDir, { recursive: true });

const entries = SOURCES.map((s) => {
  const src = join(ROOT, s.from);
  const dst = join(vendorDir, s.file);
  if (!existsSync(dst)) {
    if (!existsSync(src)) throw new Error(`Source introuvable : ${src} (lancer npm install)`);
    copyFileSync(src, dst);
  }
  const sha256 = createHash('sha256').update(readFileSync(dst)).digest('hex');
  const { from: _from, ...rest } = s;
  return { ...rest, sha256, status: 'active' };
});

if (!existsSync(depsFile)) {
  const doc = {
    _comment:
      'Liste blanche par défaut. Les modifications faites dans la console sont versionnées en base ; ce fichier sert de valeur initiale.',
    dependencies: entries,
  };
  writeFileSync(depsFile, stringify(doc));
  console.log(`Créé : ${depsFile}`);
} else {
  const declared = parse(readFileSync(depsFile, 'utf8')).dependencies as { name: string; sha256: string; file: string }[];
  let ok = true;
  for (const e of entries) {
    const d = declared.find((x) => x.file === e.file);
    if (!d) continue;
    if (d.sha256 !== e.sha256) {
      ok = false;
      console.error(`EMPREINTE DIFFÉRENTE pour ${e.file} : attendu ${d.sha256}, trouvé ${e.sha256}`);
    }
  }
  if (!ok) process.exit(1);
}
for (const e of entries) console.log(`${e.name}@${e.version}  sha256=${e.sha256}`);
