import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api } from './api.ts';

/**
 * Bandeau d'une conversation de fabrique pilotée par l'architecte d'une solution (ADR-004, lot 4) : l'utilisateur sait
 * que l'architecte y répond à sa place, et peut reprendre la main.
 */
export function PilotBanner({ kind, param }: { kind: 'app' | 'workflow' | 'agent'; param: 'id' | 'draftId' }) {
  const params = useParams();
  const id = params[param];
  const [pilot, setPilot] = useState<{ solutionId: string; name: string; piloted: boolean } | null>(null);
  const load = () => {
    if (id) void api<{ pilot: typeof pilot }>(`/api/solutions/pilot-of?kind=${kind}&id=${encodeURIComponent(id)}`).then((r) => setPilot(r.pilot), () => setPilot(null));
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(load, [kind, id]);
  if (!pilot) return null;
  const stop = () => void api(`/api/solutions/${pilot.solutionId}/pilot/stop`, { body: {} }).then(load, load);
  return (
    <div className={`message ${pilot.piloted ? 'attention' : 'info'} bandeau-pilote`}>
      {pilot.piloted ? (
        <>
          L'architecte de la solution <Link to={`/solutions/${pilot.solutionId}`}>« {pilot.name} »</Link> pilote cette conversation : il répond d'après le cahier du besoin et vous remonte ce qui doit être tranché.{' '}
          <button className="btn petit secondaire" onClick={stop}>Reprendre la main</button>
        </>
      ) : (
        <>
          Ce composant fait partie de la solution <Link to={`/solutions/${pilot.solutionId}`}>« {pilot.name} »</Link>.
        </>
      )}
    </div>
  );
}

/**
 * Bandeau d'un composant qui appartient à une solution (ADR-004, décision 23) : il ne se modifie que depuis elle ; on
 * peut l'utiliser, le réemployer ou le copier.
 */
export function OwnerBanner({ kind }: { kind: 'app' | 'workflow' | 'agent' }) {
  const { id } = useParams();
  const [owner, setOwner] = useState<{ id: string; name: string } | null>(null);
  useEffect(() => {
    if (id) void api<{ owner: typeof owner }>(`/api/solutions/owner-of?kind=${kind}&id=${encodeURIComponent(id)}`).then((r) => setOwner(r.owner), () => setOwner(null));
  }, [kind, id]);
  if (!owner) return null;
  return (
    <div className="message info bandeau-pilote">
      {kind === 'app' ? 'Cette application appartient' : kind === 'workflow' ? 'Ce workflow appartient' : 'Cet agent IA appartient'} à la solution{' '}
      <Link to={`/solutions/${owner.id}`}>« {owner.name} »</Link> : {kind === 'app' ? 'elle' : 'il'} se modifie depuis son dossier (onglet Besoin, « Clarifier ou
      faire évoluer le besoin »), ou après l'en avoir détaché{kind === 'app' ? 'e' : ''}. Vous pouvez toujours l'utiliser, le réemployer ou le copier.
    </div>
  );
}
