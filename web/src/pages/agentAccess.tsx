/**
 * Panneau « Accès et données » de l'essai d'un agent, à droite de la conversation : le même que pour un outil.
 * Il montre les services que l'agent appelle, les connexions personnelles qu'ils demandent (« Se connecter » ici même,
 * connexion partagée ensuite par tous les outils et agents de l'utilisateur) et les espaces de stockage d'applications.
 *
 * Replié, il ne garde qu'une fine barre ; il s'ouvre de lui-même quand une connexion manque.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api.ts';
import { useApp } from '../App.tsx';
import { AGENT_CONNECTION_CHANGED } from '../agentChat.tsx';
import { formatDate } from '../components.tsx';
import { closeConnection, connectionStatuses, openConnection, type ConnectionStatus } from '../connections.ts';
import { IconAlert, IconChevronRight, IconPanelRight } from '../icons.tsx';

interface AgentAccess {
  operations: { ref: string; connector: string; connectorId: string; label: string; effect: string; available: boolean; reason: string | null; userAuthorization: boolean }[];
  stores: { tool: string; toolName: string; store: string; label: string; type: 'data' | 'files'; scope: string; personal: boolean; access: 'read' | 'read_write'; available: boolean }[];
}

function readPref(key: string): boolean | null {
  try {
    const v = localStorage.getItem(key);
    return v === null ? null : v === '1';
  } catch {
    return null;
  }
}

export function AgentAccessPanel({ agentId, version }: { agentId: string; version: number }) {
  const { user } = useApp();
  const key = `forge.volet.${user.id}.agent.${agentId}`;
  const [access, setAccess] = useState<AgentAccess | null>(null);
  const [connections, setConnections] = useState<ConnectionStatus[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [open, setOpen] = useState<boolean>(() => readPref(key) ?? false);

  const userConnectors = [...new Set((access?.operations ?? []).filter((o) => o.userAuthorization).map((o) => o.connectorId))];
  const refresh = useCallback(async (ids: string[]) => {
    if (ids.length) setConnections(await connectionStatuses(ids));
  }, []);

  useEffect(() => {
    api<AgentAccess>(`/api/studio/agents/${agentId}/access`).then(
      (a) => {
        setAccess(a);
        void refresh([...new Set(a.operations.filter((o) => o.userAuthorization).map((o) => o.connectorId))]).catch(() => undefined);
      },
      (e) => setError((e as Error).message),
    );
  }, [agentId, version, refresh]);

  // Connexion faite depuis la conversation : l'état se met à jour ici aussi.
  const ids = userConnectors.join(',');
  useEffect(() => {
    const onChange = () => void refresh(ids ? ids.split(',') : []).catch(() => undefined);
    window.addEventListener(AGENT_CONNECTION_CHANGED, onChange);
    return () => window.removeEventListener(AGENT_CONNECTION_CHANGED, onChange);
  }, [ids, refresh]);

  const pending = connections.filter((c) => !c.connected && c.available).length;
  // Nouvelle connexion manquante : le panneau s'ouvre, même si l'utilisateur l'avait replié.
  const seen = useRef(0);
  useEffect(() => {
    if (pending > seen.current) setOpen(true);
    seen.current = pending;
  }, [pending]);

  const toggle = (value: boolean) => {
    setOpen(value);
    try {
      localStorage.setItem(key, value ? '1' : '0');
    } catch {
      /* stockage indisponible : préférence non conservée */
    }
  };

  if (!access || (!access.operations.length && !access.stores.length)) return null;

  if (!open)
    return (
      <aside className={`volet-acces replie${pending ? ' en-attente' : ''}`} aria-label="Accès et données de l'agent">
        <button className="volet-acces-rail" onClick={() => toggle(true)} title={pending ? `${pending} connexion(s) à faire : ouvrir le panneau` : 'Accès et données de l’agent'}>
          <IconPanelRight size={18} />
          {pending > 0 && <span className="pastille-attente">{pending}</span>}
          <span className="volet-acces-vertical">{pending ? `${pending} à régler` : 'Accès et données'}</span>
        </button>
      </aside>
    );

  const act = (fn: () => Promise<unknown>, done?: string) => async () => {
    setError(null);
    setInfo(null);
    try {
      await fn();
      await refresh(userConnectors);
      window.dispatchEvent(new Event(AGENT_CONNECTION_CHANGED));
      if (done) setInfo(done);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <aside className="volet-acces" aria-label="Accès et données de l'agent">
      <div className="volet-acces-entete">
        <strong>Accès et données</strong>
        {pending > 0 && (
          <span className="badge warning">
            <IconAlert size={12} /> {pending} à régler
          </span>
        )}
        <span className="espace" />
        <button className="btn icone" onClick={() => toggle(false)} title="Replier le panneau" aria-label="Replier le panneau">
          <IconChevronRight />
        </button>
      </div>
      <p className="aide volet-acces-intro">L’agent n’accède qu’à ce qui est listé ici.</p>

      {userConnectors.length > 0 && (
        <section className="volet-section">
          <h4>Connexions</h4>
          {userConnectors.map((id) => {
            const c = connections.find((x) => x.connector === id);
            const name = c?.name ?? access.operations.find((o) => o.connectorId === id)?.connector ?? id;
            const needed = Boolean(c && !c.connected && c.available);
            return (
              <div className={`acces-ligne${needed ? ' a-faire' : ''}`} key={id}>
                <span className={`badge ${c?.connected ? 'info' : 'warning'}`}>Connexion</span>
                <span className="acces-libelle">Votre compte « {name} »</span>
                <span className={`acces-etat ${c?.connected ? 'granted' : 'prompt'}`}>
                  {!c ? 'vérification…' : c.connected ? `connecté${c.since ? ` depuis le ${formatDate(c.since)}` : ''} · utilisé par tous vos outils et agents` : "connexion nécessaire pour que l'agent interroge ce service"}
                  {c && !c.available && <span className="aide"> · indisponible : {c.reason}</span>}
                </span>
                {c && (
                  <span className="acces-actions">
                    {c.connected ? (
                      <button className="btn petit lien" onClick={act(() => closeConnection(id), `Déconnecté de « ${name} ».`)}>
                        Se déconnecter
                      </button>
                    ) : (
                      <button
                        className="btn petit"
                        disabled={!c.available}
                        onClick={act(async () => {
                          await openConnection(id);
                          const [now] = await connectionStatuses([id]);
                          if (!now?.connected) throw new Error('Connexion non établie.');
                        }, `Connecté à « ${name} ».`)}
                      >
                        Se connecter
                      </button>
                    )}
                  </span>
                )}
              </div>
            );
          })}
        </section>
      )}

      {access.operations.length > 0 && (
        <section className="volet-section">
          <h4>Services</h4>
          {access.operations.map((o) => (
            <div className="acces-ligne" key={o.ref}>
              <span className={`badge ${o.effect === 'read' ? 'info' : 'warning'}`}>{o.effect === 'read' ? 'Lecture' : 'Modification'}</span>
              <span className="acces-libelle">
                {o.label} — {o.connector}
              </span>
              <span className={`acces-etat ${o.available ? 'granted' : 'prompt'}`}>
                {!o.available
                  ? `indisponible : ${o.reason}`
                  : o.userAuthorization
                    ? 'avec votre compte'
                    : 'avec le compte de la Forge'}
                {o.effect !== 'read' && o.available && ' · chaque modification vous est demandée'}
              </span>
            </div>
          ))}
        </section>
      )}

      {access.stores.length > 0 && (
        <section className="volet-section">
          <h4>Données et fichiers</h4>
          {access.stores.map((s) => (
            <div className="acces-ligne" key={`${s.tool}/${s.store}`}>
              <span className={`badge ${s.access === 'read' ? 'info' : 'warning'}`}>{s.access === 'read' ? 'Lecture' : 'Lecture et modification'}</span>
              <span className="acces-libelle">
                {s.label} — <a href={`/outils/${s.tool}`}>{s.toolName}</a>
              </span>
              <span className={`acces-etat ${s.available ? 'granted' : 'prompt'}`}>
                {!s.available ? 'espace introuvable' : s.scope === 'shared' ? 'commun à tous les utilisateurs' : 'vos données'}
                {s.personal && ' · données personnelles'}
              </span>
            </div>
          ))}
          <div className="aide">Le contenu se consulte et se remplit depuis l’application, dans son propre panneau « Accès et données ».</div>
        </section>
      )}

      {error && <div className="message erreur">{error}</div>}
      {info && <div className="message ok">{info}</div>}
    </aside>
  );
}
