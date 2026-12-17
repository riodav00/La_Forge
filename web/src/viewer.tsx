/**
 * Visionneuse : essayer un outil par-dessus la page en cours (outils similaires proposés à la création, catalogue),
 * sans la quitter. L'outil s'ouvre comme sur sa page (même cadre isolé, mêmes accès) ; Fermer ou Échap ramène
 * exactement où l'on était.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { api } from './api.ts';
import { useApp } from './App.tsx';
import { ErrorMsg, Spinner, ToolFrame } from './components.tsx';
import type { HostConfig, ToolContext } from './forgeHost.ts';
import { IconX } from './icons.tsx';

export function ToolViewer({
  toolId,
  name,
  version,
  pageUrl,
  actions,
  onClose,
  onOpenPage,
}: {
  toolId: string;
  name: string;
  /** Version actuelle (erreurs relevées pendant l'essai). */
  version: number;
  /** Page complète de l'outil (versions, contrôles…). */
  pageUrl: string;
  /** Boutons propres à l'appelant (S'abonner…). */
  actions?: ReactNode;
  onClose: () => void;
  onOpenPage?: () => void;
}) {
  const { user } = useApp();
  const [frame, setFrame] = useState<{ url: string; version: number; host?: HostConfig } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const r = await api<{ url: string }>(`/api/tools/${toolId}/open`);
        const ctx = await api<ToolContext>(`/api/tools/${toolId}/context`).catch(() => null);
        const host: HostConfig | undefined = ctx
          ? {
              capabilities: ctx.capabilities,
              capHash: ctx.capHash,
              scope: `tool:${toolId}`,
              userId: user.id,
              toolId,
              version: ctx.version,
              settings: ctx.settings,
              meta: ctx.meta,
              capabilitiesChanged: ctx.capabilitiesChanged,
            }
          : undefined;
        if (live) setFrame({ url: r.url, version: ctx?.version ?? 0, host });
      } catch (e) {
        if (live) setError((e as Error).message);
      }
    })();
    return () => {
      live = false;
    };
  }, [toolId, user.id]);

  // Échap ferme la visionneuse (sauf si l'outil affiche une question : elle se ferme d'abord).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !document.querySelector('.dialogue-outil')) onClose();
    };
    window.addEventListener('keydown', onKey);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = overflow;
    };
  }, [onClose]);

  return (
    <div className="visionneuse-fond" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="visionneuse" role="dialog" aria-modal="true" aria-label={`Essai de l'outil « ${name} »`}>
        <div className="visionneuse-entete">
          <strong className="nom">{name}</strong>
          <span className="aide">Essai : l'outil fonctionne pour de vrai (ce que vous y enregistrez est conservé).</span>
          <span className="espace" />
          {actions}
          <Link className="btn secondaire petit" to={pageUrl} onClick={onOpenPage}>Ouvrir la page de l'outil</Link>
          <button className="btn secondaire petit" onClick={onClose} title="Fermer (Échap)"><IconX /> Fermer</button>
        </div>
        <div className="visionneuse-corps zone-cadre">
          {error ? (
            <div style={{ padding: 16 }}><ErrorMsg error={error} /></div>
          ) : frame ? (
            <ToolFrame url={frame.url} title={name} host={frame.host} report={{ toolId, version: frame.version || version }} />
          ) : (
            <Spinner text="Ouverture de l'outil…" />
          )}
        </div>
      </div>
    </div>
  );
}
