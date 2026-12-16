/**
 * Skills : instructions LLM + exemples + dépendances autorisées + contrôles complémentaires.
 * Valeur initiale : dossier skills/<id>/ du dépôt ; versions suivantes : console d'administration.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { latestConfig, saveConfig, configVersion, type ConfigVersion } from './configStore.ts';
import { SKILLS_DIR } from './paths.ts';

const SkillCheckSchema = z.object({
  id: z.string().regex(/^[\w.-]+$/),
  title: z.string(),
  type: z.enum(['requireDependency', 'requireGlobal', 'requireElement', 'requireCall', 'forbidIdentifier']),
  /** requireDependency : nom ; requireGlobal/requireCall : chemin (ex. window.__forge, XLSX.writeFile) ;
   *  requireElement : sélecteur simple (ex. input[type=file]) ; forbidIdentifier : identifiant. */
  target: z.union([z.string(), z.array(z.string())]),
  severity: z.enum(['blocking', 'warning']),
  userMessage: z.string().optional(),
});

export const SkillSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string(),
  module: z.string(),
  description: z.string(),
  scope: z.string(),
  instructions: z.string(),
  examples: z
    .array(z.object({ title: z.string(), request: z.string(), file: z.string().optional(), content: z.string() }))
    .default([]),
  dependencies: z.array(z.object({ name: z.string(), version: z.string() })).default([]),
  /** "forge-run" : l'outil expose window.__forge.run(files) pour le test sur les fichiers d'exemple. */
  contract: z.enum(['none', 'forge-run']).default('none'),
  /** Capacités que les outils de ce skill peuvent déclarer (voir core/capabilities.ts, CAPABILITY_KINDS : même liste). Absent = aucune. */
  capabilities: z.array(z.enum(['local-folder', 'settings', 'connector', 'print', 'dialogs', 'storage'])).default([]),
  checks: z.array(SkillCheckSchema).default([]),
});

export type Skill = z.infer<typeof SkillSchema>;
export type SkillCheck = z.infer<typeof SkillCheckSchema>;

export function listSkillIds(): string[] {
  if (!existsSync(SKILLS_DIR)) return [];
  return readdirSync(SKILLS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(resolve(SKILLS_DIR, d.name, 'skill.yaml')))
    .map((d) => d.name);
}

export function loadSkillFromDisk(id: string): Skill {
  const dir = resolve(SKILLS_DIR, id);
  const raw = parse(readFileSync(resolve(dir, 'skill.yaml'), 'utf8')) as Record<string, unknown>;
  const examples = ((raw.examples as { title: string; request: string; file?: string }[]) ?? []).map((e) => ({
    ...e,
    content: e.file ? readFileSync(resolve(dir, e.file), 'utf8').replace(/\r\n?/g, '\n') : '',
  }));
  return SkillSchema.parse({ ...raw, examples });
}

export function currentSkill(id: string): ConfigVersion<Skill> {
  return latestConfig('skill', id, () => loadSkillFromDisk(id));
}

export function skillAtVersion(id: string, version: number): Skill {
  if (version === 0) return loadSkillFromDisk(id);
  const s = configVersion<Skill>('skill', id, version);
  if (!s) throw new Error(`Skill ${id} v${version} introuvable`);
  return s;
}

export function saveSkill(skill: unknown, authorId: number, comment?: string): number {
  const parsed = SkillSchema.parse(skill);
  return saveConfig('skill', parsed.id, parsed, authorId, comment);
}
