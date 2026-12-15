/**
 * Les modules générateurs (modules/) partagent les classes du serveur : sous tsx (lancement réel), un refus du packaging
 * doit rester une PackagingError, renvoyée à l'IA comme contrôle en échec. Avant modules/package.json ("type": "module"),
 * tsx chargeait une seconde copie des fichiers serveur et l'erreur devenait « inattendue ». Vitest ne le montre pas :
 * le test lance tsx comme le serveur.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { ROOT } from '../src/core/paths.ts';

it('sous tsx, une PackagingError levée par un module est reconnue par le serveur', () => {
  const dir = mkdtempSync(join(tmpdir(), 'forge-esm-'));
  try {
    const src = (p: string) => pathToFileURL(resolve(ROOT, 'server/src', p)).href;
    const script = join(dir, 'check.mts');
    writeFileSync(
      script,
      `const { loadModules, getModule } = await import(${JSON.stringify(src('modules/registry.ts'))});
const { PackagingError } = await import(${JSON.stringify(src('modules/types.ts'))});
await loadModules();
try {
  getModule('web-app').package({ source: '<!doctype html><html></html>', manifest: { dependencies: ['inconnue'], assertions: [] } }, { policy: {}, dependencies: { dependencies: [] }, skill: { dependencies: [] }, toolName: 'x' });
  console.log('AUCUNE');
} catch (e) { console.log(e instanceof PackagingError ? 'RECONNUE' : 'ETRANGERE'); }
`,
    );
    const tsx = resolve(ROOT, 'node_modules/tsx/dist/cli.mjs');
    const out = execFileSync(process.execPath, [tsx, script], { cwd: resolve(ROOT, 'server'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    expect(out.trim()).toBe('RECONNUE');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
