/**
 * Registre de modules : découverte automatique de modules/<id>/index.ts.
 * Un module dont le manifeste indique enabled: false est chargé mais non proposé.
 */
import { existsSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MODULES_DIR } from '../core/paths.ts';
import { ManifestSchema, type GeneratorModule } from './types.ts';

const modules = new Map<string, GeneratorModule>();
const disabled = new Map<string, GeneratorModule>();
const loadErrors: { dir: string; error: string }[] = [];

export async function loadModules(dir = process.env.FORGE_MODULES_DIR ?? MODULES_DIR): Promise<void> {
  modules.clear();
  disabled.clear();
  loadErrors.length = 0;
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const index = ['index.ts', 'index.js'].map((f) => resolve(dir, entry.name, f)).find(existsSync);
    if (!index) continue;
    try {
      const mod = (await import(pathToFileURL(index).href)).default as GeneratorModule;
      mod.manifest = ManifestSchema.parse(mod.manifest);
      (mod.manifest.enabled ? modules : disabled).set(mod.manifest.id, mod);
    } catch (e) {
      loadErrors.push({ dir: entry.name, error: (e as Error).message });
      console.error(`[modules] échec de chargement de ${entry.name} :`, (e as Error).message);
    }
  }
}

export function getModule(id: string): GeneratorModule {
  const m = modules.get(id);
  if (!m) throw new Error(`Module inconnu ou désactivé : ${id}`);
  return m;
}

export function enabledModules(): GeneratorModule[] {
  return [...modules.values()];
}

export function registryStatus() {
  return {
    enabled: [...modules.values()].map((m) => ({ id: m.manifest.id, name: m.manifest.name, version: m.manifest.version })),
    disabled: [...disabled.values()].map((m) => ({ id: m.manifest.id, name: m.manifest.name, version: m.manifest.version })),
    errors: loadErrors,
  };
}

export function findCard(cardId: string) {
  for (const m of modules.values()) {
    const card = m.manifest.cards.find((c) => c.id === cardId);
    if (card) return { module: m, card };
  }
  throw new Error(`Type d'outil inconnu : ${cardId}`);
}
