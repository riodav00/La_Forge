/** Relecture par une seconde IA : elle connaît les règles de la plateforme et les accès déclarés par l'outil. */
import { describe, expect, it } from 'vitest';
import { describeForDoc } from '../src/pipeline/documentation.ts';
import { buildReviewRequest } from '../src/pipeline/prompts.ts';

describe('consigne de relecture', () => {
  it("un espace déclaré, même partagé, est un usage normal ; l'accès non déclaré reste à signaler", () => {
    const declared = describeForDoc({ slots: [], settings: false, connectors: [], stores: [{ id: 'taches', type: 'data', scope: 'shared', edit: 'users', label: 'Tâches' }] });
    const req = buildReviewRequest("forge.data('taches').putMany([]);", declared);
    expect(req.system).toMatch(/espace DÉCLARÉ, y compris partagé, est donc un usage normal/);
    expect(req.system).not.toMatch(/sans aucun accès réseau\. Signale/);
    expect(req.messages[0].content).toMatch(/Espace de stockage « Tâches » : données, commun à tous les utilisateurs, modifiable par tous/);
    expect(buildReviewRequest('x').messages[0].content).toMatch(/Aucun : l'outil ne doit utiliser aucune fonction/);
  });
});
