/**
 * Connexions personnelles aux services OAuth 2.0 (Authorization Code) : une par utilisateur et par connecteur,
 * partagée par tous ses outils et ses workflows. Les jetons restent sur le serveur ; l'interface ne voit que l'état.
 */
import { api } from './api.ts';

export interface ConnectionStatus {
  connector: string;
  name: string;
  provider: string;
  connected: boolean;
  since: string | null;
  scopes: string | null;
  available: boolean;
  reason: string | null;
}

export function connectionStatuses(ids?: string[]): Promise<ConnectionStatus[]> {
  return api<ConnectionStatus[]>(`/api/connectors/connections${ids?.length ? `?ids=${encodeURIComponent(ids.join(','))}` : ''}`);
}

const BLOCKED = 'La fenêtre de connexion a été bloquée par le navigateur : autorisez les fenêtres pour la Forge, puis réessayez.';
const POPUP_FEATURES = 'popup,width=560,height=720';

/**
 * Ouvre la fenêtre de connexion de la Forge (jamais depuis l'outil, qui ne peut pas ouvrir de fenêtre) et attend
 * qu'elle se ferme ou annonce le résultat. Le résultat définitif est relu ensuite avec connectionStatuses().
 */
export function openConnection(connectorId: string, opts: { test?: boolean } = {}): Promise<{ ok: boolean; message: string | null }> {
  const url = `/api/oauth/${encodeURIComponent(connectorId)}/start${opts.test ? '?test=1' : ''}`;
  const popup = window.open(url, `forge-oauth-${connectorId}`, POPUP_FEATURES);
  if (!popup) return Promise.reject(new Error(BLOCKED));
  return watchPopup(popup, connectorId);
}

/**
 * Console : connexion de l'administrateur sur une définition affichée, enregistrée ou non (essai dès la création).
 * La fenêtre est ouverte tout de suite (sinon le navigateur la bloque), puis reçoit l'adresse du fournisseur.
 */
export async function openDraftConnection(connector: { id: string }): Promise<{ ok: boolean; message: string | null }> {
  const popup = window.open('', `forge-oauth-${connector.id}`, POPUP_FEATURES);
  if (!popup) throw new Error(BLOCKED);
  try {
    const { url } = await api<{ url: string }>('/api/admin/connectors/auth/connect', { body: { connector } });
    popup.location.href = url;
  } catch (e) {
    popup.close();
    throw e;
  }
  return watchPopup(popup, connector.id);
}

/** Prévient les panneaux de la console qu'une connexion a changé (chaîne d'authentification, essais). */
export const AUTH_CHANGED = 'forge-connector-auth';
export const notifyAuthChanged = () => window.dispatchEvent(new Event(AUTH_CHANGED));

function watchPopup(popup: Window, connectorId: string): Promise<{ ok: boolean; message: string | null }> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (r: { ok: boolean; message: string | null }) => {
      if (done) return;
      done = true;
      window.removeEventListener('message', onMessage);
      clearInterval(timer);
      resolve(r);
    };
    const onMessage = (e: MessageEvent) => {
      const d = e.data as { type?: string; connector?: string; ok?: boolean; message?: string } | null;
      if (e.source !== popup || d?.type !== 'forge-oauth' || d.connector !== connectorId) return;
      finish({ ok: d.ok === true, message: typeof d.message === 'string' ? d.message : null });
    };
    window.addEventListener('message', onMessage);
    const timer = setInterval(() => {
      if (popup.closed) finish({ ok: false, message: null });
    }, 500);
  });
}

export async function closeConnection(connectorId: string): Promise<{ revoked: boolean }> {
  return api<{ revoked: boolean }>(`/api/connectors/${encodeURIComponent(connectorId)}/oauth/disconnect`, { method: 'POST' });
}
