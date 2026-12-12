/**
 * Secrets des connecteurs (clés d'API, jetons applicatifs). Ils restent sur le serveur : jamais dans le catalogue,
 * jamais dans la base, jamais envoyés au navigateur ni à l'outil.
 *
 * Fournisseurs :
 * - env            : variables d'environnement (.env sur le poste du développeur). Seuls les noms CONNECTOR_… sont lus,
 *                    pour qu'un connecteur ne puisse jamais emporter une clé de la plateforme (FORGE_SECRET, clés LLM).
 * - azure-keyvault : prévu. L'accès au coffre se fera avec l'identité de la Forge dans Entra ID (identité managée ou
 *                    application enregistrée), qui n'existe pas encore : le fournisseur répond « non configuré ».
 */
import { getAppConfig } from './config.ts';

const NAME = /^CONNECTOR_[A-Z0-9_]{1,60}$/;

export type SecretStatus = { ok: true } | { ok: false; reason: string };

function provider(): 'env' | 'azure-keyvault' {
  return getAppConfig().secrets?.provider ?? 'env';
}

export function secretsProviderInfo(): { provider: string; ready: boolean; detail: string } {
  if (provider() === 'azure-keyvault')
    return { provider: 'azure-keyvault', ready: false, detail: "Azure Key Vault : en attente de l'enregistrement de la Forge dans Entra ID." };
  return { provider: 'env', ready: true, detail: 'Variables d\'environnement CONNECTOR_… (fichier .env du serveur).' };
}

export function secretStatus(name: string): SecretStatus {
  if (!NAME.test(name)) return { ok: false, reason: `Nom de secret refusé : ${name} (CONNECTOR_… attendu).` };
  if (provider() === 'azure-keyvault') return { ok: false, reason: 'Secret dans Azure Key Vault : coffre non configuré (enregistrement Entra ID requis).' };
  return process.env[name] ? { ok: true } : { ok: false, reason: `Secret ${name} absent de l'environnement du serveur.` };
}

/** Valeur du secret, ou erreur explicite. À n'utiliser que par la passerelle, au moment de l'appel. */
export function readSecret(name: string): string {
  const s = secretStatus(name);
  if (!s.ok) throw new Error(s.reason);
  return process.env[name] as string;
}
