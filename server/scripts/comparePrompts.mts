/**
 * Compare deux enregistrements des demandes envoyées à l'IA (voir src/llm/capture.ts) :
 *   npx tsx scripts/comparePrompts.mts <dossier avant> <dossier après>
 * Les demandes sont comparées comme des ensembles (l'ordre d'exécution des tests varie), après neutralisation de ce qui
 * change d'une exécution à l'autre : identifiants aléatoires, dates, chemins temporaires, durées mesurées.
 * Code de sortie 0 si les deux ensembles sont identiques, 1 sinon (avec les premières différences).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export function normalize(text: string): string {
  return text
    .replace(/\b[0-9a-f]{16}\b/g, '<id>')
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z?\b/g, '<date>')
    .replace(/forge-test-[A-Za-z0-9]+/g, 'forge-test-<tmp>')
    .replace(/\b\d+(\.\d+)? ?ms\b/g, '<ms>');
}

function load(dir: string): string[] {
  const out: string[] = [];
  for (const f of readdirSync(dir).filter((n) => n.endsWith('.jsonl')))
    for (const line of readFileSync(resolve(dir, f), 'utf8').split('\n'))
      if (line.trim()) out.push(normalize(line));
  return out.sort();
}

function count(list: string[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const x of list) m.set(x, (m.get(x) ?? 0) + 1);
  return m;
}

function preview(entry: string): string {
  const e = JSON.parse(entry) as { purpose: string; system: string; messages: { content: string }[] };
  return `[${e.purpose}] ${e.system.slice(0, 120).replace(/\n/g, ' ')}… / ${e.messages.at(-1)?.content.slice(0, 120).replace(/\n/g, ' ')}…`;
}

const [a, b] = process.argv.slice(2);
if (!a || !b) {
  console.error('Usage : npx tsx scripts/comparePrompts.mts <dossier avant> <dossier après>');
  process.exit(2);
}
const before = count(load(a));
const after = count(load(b));
const onlyBefore: string[] = [];
const onlyAfter: string[] = [];
for (const [k, n] of before) for (let i = after.get(k) ?? 0; i < n; i++) onlyBefore.push(k);
for (const [k, n] of after) for (let i = before.get(k) ?? 0; i < n; i++) onlyAfter.push(k);
const total = [...before.values()].reduce((s, n) => s + n, 0);
console.log(`${total} demandes avant, ${[...after.values()].reduce((s, n) => s + n, 0)} après ; ${before.size} textes distincts.`);
if (!onlyBefore.length && !onlyAfter.length) {
  console.log('Identiques.');
  process.exit(0);
}
console.log(`${onlyBefore.length} seulement avant, ${onlyAfter.length} seulement après.`);
for (const x of onlyBefore.slice(0, 5)) console.log(`- avant : ${preview(x)}`);
for (const x of onlyAfter.slice(0, 5)) console.log(`+ après : ${preview(x)}`);
process.exit(1);
