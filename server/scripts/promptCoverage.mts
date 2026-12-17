/**
 * Couverture des prompts du dossier prompts/ par les tests : chaque texte doit être produit au moins une fois, et chaque
 * condition {{#if}} empruntée dans les deux sens (vrai et faux).
 *
 *   FORGE_PROMPT_COVERAGE=<dossier> npx vitest run        (enregistre la couverture, un fichier par processus)
 *   npx tsx scripts/promptCoverage.mts <dossier>           (rapport ; code de sortie 1 s'il manque quelque chose)
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { promptInventory } from '../src/core/promptTemplates.ts';

const dir = process.argv[2];
if (!dir || !existsSync(dir)) {
  console.error('Usage : npx tsx scripts/promptCoverage.mts <dossier de couverture>');
  process.exit(2);
}

const seen = new Set<string>();
for (const f of readdirSync(dir).filter((n) => n.endsWith('.cov')))
  for (const line of readFileSync(resolve(dir, f), 'utf8').split('\n')) if (line) seen.add(line);

const missing: string[] = [];
let branches = 0;
const inventory = promptInventory();
for (const { id, text, ifs } of inventory) {
  if (!seen.has(`${id}\t${text}\t-1\t1`)) {
    missing.push(`${id} › ${text} : jamais produit`);
    continue;
  }
  for (let i = 0; i < ifs; i++)
    for (const b of [1, 0]) {
      branches++;
      if (!seen.has(`${id}\t${text}\t${i}\t${b}`)) missing.push(`${id} › ${text} : condition n°${i + 1} jamais ${b ? 'vraie' : 'fausse'}`);
    }
}

console.log(`${inventory.length} textes, ${branches} branches de conditions.`);
if (missing.length) {
  console.log(`${missing.length} élément(s) non couvert(s) :`);
  for (const m of missing) console.log(`  - ${m}`);
  process.exit(1);
}
console.log('Tout est couvert.');
