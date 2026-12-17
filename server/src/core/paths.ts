import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Racine du dépôt (contient config/, skills/, modules/, vendor/). */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const CONFIG_DIR = resolve(ROOT, 'config');
export const SKILLS_DIR = resolve(ROOT, 'skills');
export const PROMPTS_DIR = resolve(ROOT, 'prompts');
export const MODULES_DIR = resolve(ROOT, 'modules');
export const VENDOR_DIR = resolve(ROOT, 'vendor');
