/**
 * Lien fort entre une solution et les composants qu'elle a fabriqués (ADR-004, décision 23).
 *
 * Un composant créé par une solution (ou copié du catalogue pour elle) ne se modifie que depuis elle : ses assistants
 * refusent une modification directe une fois qu'il est prêt. Pendant sa fabrication ou une évolution de la solution,
 * sa conversation de fabrique reste ouverte (c'est le chemin de la solution). « Détacher de la solution » le rend
 * indépendant. L'exécution, les contrôles et le réemploi ne sont pas concernés.
 *
 * Module neutre : branché par server/src/solutions (registerSolutionOwner), appelé par les fabriques.
 */
import { UserError } from '../pipeline/orchestrator.ts';

export type OwnedKind = 'app' | 'workflow' | 'agent';

let owner: (kind: OwnedKind, ref: string) => { id: string; name: string } | null = () => null;

export function registerSolutionOwner(f: typeof owner) {
  owner = f;
}

/** Solution qui possède ce composant prêt (lien fort), ou null. */
export function solutionOwner(kind: OwnedKind, ref: string): { id: string; name: string } | null {
  return owner(kind, ref);
}

const WHAT: Record<OwnedKind, string> = { app: 'Cette application', workflow: 'Ce workflow', agent: 'Cet agent IA' };

/** Refuse une modification directe d'un composant qui appartient à une solution. */
export function assertNotSolutionOwned(kind: OwnedKind, ref: string): void {
  const s = owner(kind, ref);
  if (s)
    throw new UserError(
      `${WHAT[kind]} appartient à la solution « ${s.name} » : modifiez-le depuis son dossier (onglet Besoin, « Clarifier ou faire évoluer le besoin »), ou détachez-le de la solution pour le faire vivre seul.`,
      409,
      'solution',
    );
}
