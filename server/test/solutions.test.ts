/**
 * Solutions (ADR-004, lot 3) : création depuis l'assistant de conception, ordre de fabrication, suivi des fabriques,
 * épinglage des versions, paramètres injectés, partage de la solution entière, dissolution.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedUsers, type User } from '../src/core/auth.ts';
import type { Capabilities } from '../src/core/capabilities.ts';
import { getDb, one, run } from '../src/core/db.ts';
import { sha256 } from '../src/core/dependencies.ts';
import { currentPolicy } from '../src/core/policy.ts';
import { buildApp } from '../src/http/server.ts';
import { loadModules } from '../src/modules/registry.ts';
import { packageHtml } from '../src/packaging/html.ts';
import { pendingJob } from '../src/pipeline/orchestrator.ts';
import { pendingTriage } from '../src/pipeline/triage.ts';
import { pendingAssistant } from '../src/workflows/assistant.ts';
import { waitForRun } from '../src/workflows/runs.ts';
import { saveStudioSettings, STUDIO_DEFAULTS } from '../src/studio/settings.ts';
import { createAgent, migrateStudio } from '../src/studio/store.ts';
import { AgentSpecSchema } from '../src/studio/spec.ts';

const ref = (path: string) => ({ kind: 'ref' as const, path });
const PLAN = {
  name: 'Regrouper les demandes',
  trigger: { type: 'manual', inputs: [{ name: 'service', label: 'Service', required: true }, { name: 'mois', label: 'Mois' }] },
  steps: [
    { id: 'service', type: 'output', label: 'Service', value: ref('inputs.service') },
    { id: 'mois', type: 'output', label: 'Mois', value: ref('inputs.mois') },
  ],
};

let alice: User;
let base: string;

async function session(username: string) {
  const app = await buildApp();
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: username } });
  const cookies = { forge_sid: login.cookies.find((c) => c.name === 'forge_sid')!.value };
  return (method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, payload?: unknown) => {
    if (url === '/api/triage' && method === 'POST') {
      const b = 'xBOUNDARYx';
      const body = `--${b}\r\nContent-Disposition: form-data; name="message"\r\n\r\n${(payload as { message: string }).message}\r\n--${b}--\r\n`;
      return app.inject({ method, url, cookies, payload: Buffer.from(body), headers: { 'content-type': `multipart/form-data; boundary=${b}` } });
    }
    return app.inject({ method, url, cookies, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });
  };
}

/** Publication simulée d'une demande d'outil (la fabrication réelle est couverte ailleurs). */
function publishSession(sessionId: string, toolId: string, caps: Capabilities) {
  const content = packageHtml(`<!doctype html><html lang="fr"><head><title>A</title></head><body><button id="b">Go</button><script>\ndocument.getElementById('b').onclick = async () => { await forge.solution.settings(); };\n</script></body></html>`, [], currentPolicy().content, 'test', caps);
  run(`INSERT INTO tools (id, owner_id, name, description, module_id, card_id, status, visibility, current_version) VALUES (?, ?, 'Saisie des demandes', '', 'web-app', 'app', 'published', 'private', 1)`, [toolId, alice.id]);
  run(
    `INSERT INTO tool_versions (tool_id, version, content, sha256, mime_type, file_name, prompt, provider, model, skill_id, skill_version, policy_version, deps_version, report, created_by, session_id)
     VALUES (?, 1, ?, ?, 'text/html', 'outil.html', '{}', 'mock', 'mock', 'html-app', 0, 0, 0, '{}', ?, ?)`,
    [toolId, content, sha256(content), alice.id, sessionId],
  );
}

beforeAll(async () => {
  getDb();
  seedUsers();
  await loadModules();
  alice = one<User>("SELECT id, username, display_name, role, active FROM users WHERE username = 'alice'")!;
  base = mkdtempSync(join(tmpdir(), 'forge-sol-'));
  mkdirSync(join(base, 'x'));
  migrateStudio();
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

describe('Solutions', () => {
  let solutionId: string;

  it("l'assistant de conception crée la solution : composants à fabriquer, workflow avant l'application", async () => {
    const as = await session('alice');
    let t = (await as('POST', '/api/triage', { message: 'Une application pour saisir les demandes, et chaque nuit un traitement automatique qui les regroupe dans un fichier' })).json();
    await pendingTriage(t.id);
    t = (await as('GET', `/api/triage/${t.id}`)).json();
    let s = t.proposal.scenarios.find((x: { solution: boolean }) => x.solution);
    // Décision 20 : pas de solution tant que le cahier n'est pas entièrement clair.
    expect(t.unclear.length).toBeGreaterThan(0);
    const blocked = await as('POST', `/api/triage/${t.id}/create`, { scenarioId: s.id });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json()).toMatchObject({ code: 'brief' });
    expect(blocked.json().error).toContain('Reste à clarifier');
    // Une hypothèse se confirme d'un clic ; une section vide demande une réponse.
    const confirmed = (await as('POST', `/api/triage/${t.id}/brief/regles/confirm`, {})).json();
    expect(confirmed.brief.regles).toMatchObject({ state: 'clair', confirmed: true });
    expect((await as('POST', `/api/triage/${t.id}/brief/volumes/confirm`, {})).statusCode).toBe(400);
    await as('POST', `/api/triage/${t.id}/message`, { message: 'Une dizaine de demandes par jour, rien de particulier [[mock:clair]]' });
    await pendingTriage(t.id);
    t = (await as('GET', `/api/triage/${t.id}`)).json();
    expect(t.unclear).toEqual([]);
    s = t.proposal.scenarios.find((x: { solution: boolean }) => x.solution);
    expect(s.flows).toEqual([
      { from: 'user', to: 'c1', what: 'saisit les demandes' },
      { from: 'c1', to: 'c2', what: 'lance le traitement' },
      { from: 'c2', to: 'Dossier Résultats', what: 'dépose les résultats' },
    ]);
    const r = await as('POST', `/api/triage/${t.id}/create`, { scenarioId: s.id });
    expect(r.statusCode).toBe(200);
    expect(r.json().kind).toBe('solution');
    solutionId = r.json().id;
    const v = (await as('GET', `/api/solutions/${solutionId}`)).json();
    expect(v).toMatchObject({ status: 'building', mine: true, name: 'Application de saisie', dissolvable: false });
    expect(v.architecture).toMatchObject({ scenario: 'Une application et un workflow', aiNeed: { needed: false } });
    expect(v.brief.donnees.state).toBe('clair');
    expect(v.components.map((c: { kind: string; status: string; blockedBy: string[] }) => [c.kind, c.status, c.blockedBy])).toEqual([
      ['workflow', 'planned', []],
      ['app', 'planned', ['Traitement']],
    ]);
    expect(v.events[0].text).toContain('Solution créée');
    expect((await as('GET', '/api/solutions')).json()).toEqual([expect.objectContaining({ id: solutionId, components: 2, mine: true })]);
    // Bob ne voit pas la solution.
    expect((await (await session('bob'))('GET', `/api/solutions/${solutionId}`)).statusCode).toBe(404);
  });

  it("fabrication : l'application attend le workflow ; un composant prêt est épinglé ; l'application reçoit son identifiant", async () => {
    const as = await session('alice');
    let v = (await as('GET', `/api/solutions/${solutionId}`)).json();
    const [flow, appC] = v.components;
    const early = await as('POST', `/api/solutions/${solutionId}/components/${appC.id}/build`, {});
    expect(early.statusCode).toBe(409);
    expect(early.json().error).toContain('Fabriquez d\'abord le workflow « Traitement »');

    v = (await as('POST', `/api/solutions/${solutionId}/components/${flow.id}/build`, {})).json();
    const wf = v.components[0].ref as string;
    expect(v.components[0].status).toBe('building');
    expect(v.components[0].draftUrl).toBe(`/workflows/${wf}`);
    await pendingAssistant(wf);
    const first = (await as('GET', `/api/workflows/${wf}/assistant`)).json();
    expect(first.messages[0].text).toContain("Ce composant fait partie d'une solution");
    // Le workflow est validé dans sa conversation habituelle (plan vérifié) : prêt, épinglé à sa version.
    const cur = (await as('GET', `/api/workflows/${wf}`)).json();
    expect((await as('PUT', `/api/workflows/${wf}`, { plan: PLAN, baseVersion: cur.currentVersion })).statusCode).toBe(200);
    v = (await as('GET', `/api/solutions/${solutionId}`)).json();
    expect(v.components[0]).toMatchObject({ status: 'ready', newer: false });
    const pinned = v.components[0].pinnedVersion;
    expect(v.components[1].blockedBy).toEqual([]);

    // L'application est demandée avec l'identifiant du workflow à lancer.
    v = (await as('POST', `/api/solutions/${solutionId}/components/${appC.id}/build`, {})).json();
    const sid = one<{ draft_id: string }>('SELECT draft_id FROM solution_components WHERE id = ?', [appC.id])!.draft_id;
    await pendingJob(sid);
    const desc = one<{ description: string }>('SELECT description FROM gen_sessions WHERE id = ?', [sid])!.description;
    expect(desc).toContain(`lancer le workflow « Traitement » (identifiant ${wf}) avec forge.workflow`);
    publishSession(sid, 't-sol-app', { slots: [], settings: false, connectors: [], workflows: [wf] });
    v = (await as('GET', `/api/solutions/${solutionId}`)).json();
    expect(v.components[1]).toMatchObject({ status: 'ready', ref: 't-sol-app', pinnedVersion: 1 });
    expect(v.events.map((e: { kind: string }) => e.kind)).toEqual(expect.arrayContaining(['ready', 'build']));

    // Lien fort (décision 23) : prêt, le workflow fabriqué par la solution ne se modifie plus directement.
    const now = (await as('GET', `/api/workflows/${wf}`)).json();
    const changed = { ...PLAN, steps: [...PLAN.steps, { id: 'nouveau', type: 'output', label: 'Nouveau', value: ref('inputs.service') }] };
    expect(v.components[0].owned).toBe(true);
    expect((await as('GET', `/api/solutions/owner-of?kind=workflow&id=${wf}`)).json().owner).toMatchObject({ id: solutionId });
    const direct = await as('PUT', `/api/workflows/${wf}`, { plan: changed, baseVersion: now.currentVersion });
    expect(direct.statusCode).toBe(409);
    expect(direct.json()).toMatchObject({ code: 'solution', error: expect.stringContaining('appartient à la solution') });
    expect((await as('POST', `/api/workflows/${wf}/assistant`, { message: 'Ajoute une étape' })).statusCode).toBe(409);
    // Détaché, il vit seul (lien faible) : la solution garde sa version épinglée.
    v = (await as('POST', `/api/solutions/${solutionId}/components/${v.components[0].id}/detach`, {})).json();
    expect(v.components[0].owned).toBe(false);
    expect(v.events[0].text).toContain('détaché');
    // Une nouvelle version du workflow n'est pas prise d'office : l'application lance la version épinglée.
    expect((await as('PUT', `/api/workflows/${wf}`, { plan: changed, baseVersion: now.currentVersion })).statusCode).toBe(200);
    v = (await as('GET', `/api/solutions/${solutionId}`)).json();
    expect(v.components[0]).toMatchObject({ pinnedVersion: pinned, newer: true });

    // Paramètres de la solution : forge.solution.settings() et valeurs de lancement manquantes du workflow.
    v = (await as('PUT', `/api/solutions/${solutionId}/params`, { params: [{ name: 'service', label: 'Service', value: 'Achats' }] })).json();
    expect(v.params).toEqual([{ name: 'service', label: 'Service', value: 'Achats' }]);
    expect((await as('GET', '/api/tools/t-sol-app/solution-settings')).json()).toEqual({ settings: { service: 'Achats' } });
    const r = (await as('POST', `/api/tools/t-sol-app/workflows/${wf}/runs`, { inputs: { mois: '2026-03' } })).json();
    await waitForRun(r.runId);
    const done = (await as('GET', `/api/tools/t-sol-app/workflows/${wf}/runs/${r.runId}`)).json();
    expect(done.outputs).toEqual([
      { label: 'Service', value: 'Achats' },
      { label: 'Mois', value: '2026-03' },
    ]);
    expect(one<{ version: number }>('SELECT version FROM workflow_runs WHERE id = ?', [r.runId])!.version).toBe(pinned);
    // Les résultats des exécutions apparaissent dans le dossier de la solution.
    v = (await as('GET', `/api/solutions/${solutionId}`)).json();
    expect(v.results[0]).toMatchObject({ runId: r.runId, name: 'Regrouper les demandes', status: 'success' });
  });

  it('partage de la solution entière : ses applications et ses agents deviennent utilisables', async () => {
    saveStudioSettings({ ...STUDIO_DEFAULTS, enabled: true });
    try {
      const as = await session('alice');
      const bob = await session('bob');
      expect((await bob('GET', '/api/tools/t-sol-app/context')).statusCode).toBe(404);
      const shared = await as('PUT', `/api/solutions/${solutionId}/shares`, { users: ['bob'] });
      expect(shared.json().sharedWith).toEqual(['bob']);
      expect((await bob('GET', `/api/solutions/${solutionId}`)).json()).toMatchObject({ mine: false, costs: null, sharedWith: [] });
      expect((await bob('GET', '/api/tools/t-sol-app/context')).statusCode).toBe(200);
      // Bob ne modifie pas la solution.
      expect((await bob('PUT', `/api/solutions/${solutionId}/params`, { params: [] })).statusCode).toBe(403);
      // Un agent privé d'Alice, ajouté à la solution, devient utilisable par Bob.
      const agentId = createAgent(alice, AgentSpecSchema.parse({ name: 'Lecteur', instructions: 'Tu lis les demandes.', tools: [] }));
      expect((await bob('GET', `/api/studio/agents/${agentId}`)).statusCode).toBe(404);
      run("INSERT INTO solution_components (solution_id, position, kind, action, name, ref_id, status) VALUES (?, 5, 'agent', 'reuse', 'Lecteur', ?, 'ready')", [solutionId, agentId]);
      expect((await bob('GET', `/api/studio/agents/${agentId}`)).statusCode).toBe(200);
      run("DELETE FROM solution_components WHERE solution_id = ? AND kind = 'agent'", [solutionId]);
    } finally {
      saveStudioSettings({ ...STUDIO_DEFAULTS, enabled: false });
    }
  });

  it('une solution réduite à un composant est proposée à la dissolution ; dissoute, elle ne partage plus rien', async () => {
    const as = await session('alice');
    let v = (await as('GET', `/api/solutions/${solutionId}`)).json();
    expect(v.dissolvable).toBe(false);
    v = (await as('DELETE', `/api/solutions/${solutionId}/components/${v.components[0].id}`)).json();
    expect(v.components).toHaveLength(1);
    expect(v.dissolvable).toBe(true);
    v = (await as('POST', `/api/solutions/${solutionId}/dissolve`, {})).json();
    expect(v.status).toBe('dissolved');
    const bob = await session('bob');
    expect((await bob('GET', `/api/solutions/${solutionId}`)).statusCode).toBe(404);
    expect((await bob('GET', '/api/tools/t-sol-app/context')).statusCode).toBe(404);
    // L'application reste celle d'Alice, hors solution.
    expect((await as('GET', '/api/tools/t-sol-app/solution-settings')).json()).toEqual({ settings: null });
  });
});
