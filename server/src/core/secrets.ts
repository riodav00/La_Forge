/**
 * Secrets des connecteurs (clés d'API, identifiant et secret du client OAuth). Ils restent sur le serveur : jamais
 * dans le catalogue (qui ne porte que leur nom CONNECTOR_…), jamais renvoyés au navigateur ni à l'outil.
 *
 * Sources, dans l'ordre :
 * - Forge          : saisis par l'administrateur dans la console, chiffrés en base (table connector_secrets).
 * Puis le fournisseur configuré :
 * - env            : variables d'environnement (.env sur le poste du développeur). Seuls les noms CONNECTOR_… sont lus,
 *                    pour qu'un connecteur ne puisse jamais emporter une clé de la plateforme (FORGE_SECRET, clés LLM).
 *                    Le fichier .env est relu quand il change (pour ces seuls noms) : un secret ajouté par
 *                    l'administrateur sert sans redémarrer le serveur. Une valeur du .env prime sur l'environnement.
 * - azure-keyvault : prévu. L'accès au coffre se fera avec l'identité de la Forge dans Entra ID (identité managée ou
 *                    application enregistrée), qui n'existe pas encore : le fournisseur répond « non configuré ».
 */
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { parse as parseEnv } from 'dotenv';
import { getAppConfig } from './config.ts';
import { seal, unseal } from './crypto.ts';
import { one, run } from './db.ts';
import { ROOT } from './paths.ts';

const NAME = /^CONNECTOR_[A-Z0-9_]{1,60}$/;

export type SecretStatus = { ok: true } | { ok: false; reason: string };

const PURPOSE = 'connector-secrets';
const MAX_VALUE = 8192;

/** Secret saisi dans la console : présence et date (jamais la valeur). */
export function storedSecretInfo(name: string): { updatedAt: string; updatedBy: string | null } | null {
  const r = one<{ updated_at: string; who: string | null }>(
    'SELECT s.updated_at, u.display_name AS who FROM connector_secrets s LEFT JOIN users u ON u.id = s.updated_by WHERE s.name = ?',
    [name],
  );
  return r ? { updatedAt: r.updated_at, updatedBy: r.who } : null;
}

function storedSecret(name: string): string | null {
  const r = one<{ value: string }>('SELECT value FROM connector_secrets WHERE name = ?', [name]);
  return r ? unseal(PURPOSE, r.value) : null;
}

/** Enregistre (ou remplace) un secret saisi dans la console, chiffré. */
export function setStoredSecret(name: string, value: string, userId: number) {
  if (!NAME.test(name)) throw new Error(`Nom de secret refusé : ${name} (CONNECTOR_… attendu).`);
  const v = value.trim();
  if (!v || v.length > MAX_VALUE) throw new Error('Valeur vide ou trop longue.');
  run(
    `INSERT INTO connector_secrets (name, value, updated_by) VALUES (?, ?, ?)
     ON CONFLICT (name) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = datetime('now')`,
    [name, seal(PURPOSE, v), userId],
  );
}

export function deleteStoredSecret(name: string): boolean {
  return run('DELETE FROM connector_secrets WHERE name = ?', [name]).changes > 0;
}

/** D'où vient la valeur utilisée : saisie dans la Forge, ou environnement du serveur (.env). */
export function secretSource(name: string): 'forge' | 'env' | null {
  if (!NAME.test(name)) return null;
  if (storedSecretInfo(name)) return 'forge';
  return provider() === 'env' && envValue(name) ? 'env' : null;
}

function provider(): 'env' | 'azure-keyvault' {
  return getAppConfig().secrets?.provider ?? 'env';
}

/** Fichier .env du serveur (FORGE_ENV_FILE : autre fichier, pour les tests). */
const envFilePath = () => process.env.FORGE_ENV_FILE || resolve(ROOT, '.env');
const RECHECK_MS = 1000;
let envFile = { mtime: -1, checkedAt: 0, values: new Map<string, string>() };

/** Variables CONNECTOR_… du fichier .env, relu seulement s'il a changé (au plus une vérification par seconde). */
function envFileValues(): Map<string, string> {
  const now = Date.now();
  if (now - envFile.checkedAt < RECHECK_MS) return envFile.values;
  envFile.checkedAt = now;
  let mtime: number;
  try {
    mtime = statSync(envFilePath()).mtimeMs;
  } catch {
    envFile = { mtime: -1, checkedAt: now, values: new Map() };
    return envFile.values;
  }
  if (mtime !== envFile.mtime) {
    const parsed = parseEnv(readFileSync(envFilePath()));
    envFile = { mtime, checkedAt: now, values: new Map(Object.entries(parsed).filter(([k, v]) => NAME.test(k) && v !== '')) };
  }
  return envFile.values;
}

const envValue = (name: string): string | undefined => envFileValues().get(name) ?? (process.env[name] || undefined);

export function secretsProviderInfo(): { provider: string; ready: boolean; detail: string } {
  if (provider() === 'azure-keyvault')
    return { provider: 'azure-keyvault', ready: false, detail: "Azure Key Vault : en attente de l'enregistrement de la Forge dans Entra ID." };
  return { provider: 'env', ready: true, detail: 'Variables d\'environnement CONNECTOR_… (fichier .env du serveur).' };
}

export function secretStatus(name: string): SecretStatus {
  if (!NAME.test(name)) return { ok: false, reason: `Nom de secret refusé : ${name} (CONNECTOR_… attendu).` };
  if (one('SELECT 1 AS x FROM connector_secrets WHERE name = ?', [name])) {
    return storedSecret(name) !== null ? { ok: true } : { ok: false, reason: `Secret ${name} illisible (FORGE_SECRET modifié) : ressaisissez-le dans la console.` };
  }
  if (provider() === 'azure-keyvault') return { ok: false, reason: 'Secret dans Azure Key Vault : coffre non configuré (enregistrement Entra ID requis).' };
  return envValue(name) ? { ok: true } : { ok: false, reason: `Secret ${name} non renseigné : saisissez-le dans la chaîne d'authentification du connecteur (console).` };
}

/** Valeur du secret, ou erreur explicite. À n'utiliser que par la passerelle, au moment de l'appel. */
export function readSecret(name: string): string {
  const s = secretStatus(name);
  if (!s.ok) throw new Error(s.reason);
  return storedSecret(name) ?? (envValue(name) as string);
}
