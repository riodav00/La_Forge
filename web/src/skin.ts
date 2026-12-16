/**
 * Skin de l'interface : habillage seulement (couleurs, police, décor), jamais l'ergonomie.
 * Mémorisé dans le profil (serveur) ; une copie locale l'applique avant le premier affichage
 * (public/skin-init.js), pour éviter un flash de l'apparence par défaut.
 */
import { api } from './api.ts';

export type Skin = 'default' | 'dark' | 'terminal' | 'forge98';

export const SKINS: { id: Skin; label: string; description: string }[] = [
  { id: 'default', label: 'Défaut', description: 'L’apparence habituelle, claire et sobre.' },
  { id: 'dark', label: 'Sombre', description: 'La même interface, en sombre : plus reposant le soir.' },
  { id: 'terminal', label: 'Terminal', description: 'Écran phosphore vert d’un vieux terminal, avec son curseur.' },
  { id: 'forge98', label: 'Forge 98', description: 'Fenêtres grises en relief et bureau sarcelle, façon 1998.' },
];

const KEY = 'forge.skin';

export function applySkin(skin: string | undefined | null): Skin {
  const s: Skin = SKINS.some((k) => k.id === skin) ? (skin as Skin) : 'default';
  if (s === 'default') document.documentElement.removeAttribute('data-skin');
  else document.documentElement.setAttribute('data-skin', s);
  try {
    if (s === 'default') localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, s);
  } catch {
    // stockage local indisponible : le skin s'applique quand même pour cette page
  }
  return s;
}

export function currentSkin(): Skin {
  return (document.documentElement.getAttribute('data-skin') as Skin | null) ?? 'default';
}

export async function saveSkin(skin: Skin): Promise<Skin> {
  applySkin(skin);
  const r = await api<{ skin: Skin }>('/api/me/skin', { method: 'PUT', body: { skin } });
  return r.skin;
}
