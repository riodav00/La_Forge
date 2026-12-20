/**
 * Clé de la plateforme (« clé de la Forge ») : saisie dans Administration › Service IA (carte « Outils similaires »),
 * chiffrée en base. Elle sert aux embeddings et au relevé des modèles proposés aux usages.
 */
import { unseal } from '../core/crypto.ts';
import { one } from '../core/db.ts';

export const PLATFORM_KEY_PURPOSE = 'platform-embedding-key';

export function platformKey(): string | null {
  const row = one<{ value: string }>("SELECT value FROM app_settings WHERE key = 'embeddings'");
  if (!row) return null;
  try {
    const k = (JSON.parse(row.value) as { key?: string | null }).key;
    return k ? unseal(PLATFORM_KEY_PURPOSE, k) : null;
  } catch {
    return null;
  }
}
