/**
 * Chiffrement des secrets que la Forge doit conserver en base : clés virtuelles LiteLLM, jetons OAuth 2.0 des utilisateurs,
 * secrets des connecteurs saisis dans la console.
 * AES-256-GCM, clé dérivée de FORGE_SECRET et de l'usage (une clé par usage). Changer FORGE_SECRET les rend illisibles :
 * ils doivent alors être ressaisis (clés) ou les utilisateurs se reconnecter (jetons).
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { forgeSecret } from './config.ts';

function cipherKey(purpose: string): Buffer {
  return createHash('sha256').update(`${forgeSecret()}:${purpose}`).digest();
}

export function seal(purpose: string, plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', cipherKey(purpose), iv);
  const data = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), data.toString('base64')].join(':');
}

/** Texte déchiffré, ou null si illisible (FORGE_SECRET modifié, donnée altérée). */
export function unseal(purpose: string, stored: string): string | null {
  const [v, iv, tag, data] = stored.split(':');
  if (v !== 'v1' || !iv || !tag || !data) return null;
  try {
    const d = createDecipheriv('aes-256-gcm', cipherKey(purpose), Buffer.from(iv, 'base64'));
    d.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(data, 'base64')), d.final()]).toString('utf8');
  } catch {
    return null;
  }
}
