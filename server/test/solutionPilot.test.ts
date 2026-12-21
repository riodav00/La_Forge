/**
 * Pilotage d'une solution par son architecte (ADR-004, lot 4) : fabriques lancées dans l'ordre, conversations avancées
 * à la place de l'utilisateur, remontées à arbitrer, enveloppe, reprise en main.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedUsers } from '../src/core/auth.ts';
import { getDb, one, run } from '../src/core/db.ts';
import { buildApp } from '../src/http/server.ts';
import { loadModules } from '../src/modules/registry.ts';
import { pendingTriage } from '../src/pipeline/triage.ts';
import { pendingPilot } from '../src/solutions/pilot.ts';
import { pendingAssembly } from '../src/solutions/assembly.ts';
import { packageHtml } from '../src/packaging/html.ts';
import { currentPolicy } from '../src/core/policy.ts';
import { migrateStudio } from '../src/studio/store.ts';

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

async function newSolution(as: Awaited<ReturnType<typeof session>>, message: string): Promise<string> {
  let t = (await as('POST', '/api/triage', { message: `${message} [[mock:clair]]` })).json();
  await pendingTriage(t.id);
  t = (await as('GET', `/api/triage/${t.id}`)).json();
  const s = t.proposal.scenarios.find((x: { solution: boolean }) => x.solution);
  return (await as('POST', `/api/triage/${t.id}/create`, { scenarioId: s.id })).json().id;
}

beforeAll(async () => {
  getDb();
  seedUsers();
  await loadModules();
  migrateStudio();
});
afterAll(() => undefined);

describe("Pilotage par l'architecte", () => {
  it('fabrique la solution de bout en bout, sans solliciter l’utilisateur', async () => {
    const as = await session('alice');
    const id = await newSolution(as, 'Une application pour saisir les demandes, et chaque nuit un traitement automatique qui les regroupe dans un fichier');
    let v = (await as('POST', `/api/solutions/${id}/pilot`, { budgetUsd: 5 })).json();
    expect(v.piloted).toBe(true);
    await pendingPilot(id);
    v = (await as('GET', `/api/solutions/${id}`)).json();
    const log = v.events.map((e: { text: string }) => e.text).reverse();
    expect(v.components.map((c: { status: string; escalation: unknown }) => [c.status, c.escalation]), log.join('\n')).toEqual([
      ['ready', null],
      ['ready', null],
    ]);
    expect(v.piloted).toBe(false);
    expect(v.status).toBe('testing');
    expect(log.some((t: string) => t.startsWith("L'architecte a publié « Application de saisie »"))).toBe(true);

    // Essais d'assemblage, lancés à la fin de la fabrication : l'application simulée ne déclare pas le workflow.
    await pendingAssembly(id);
    v = (await as('GET', `/api/solutions/${id}`)).json();
    const [flow, app] = v.components;
    expect(v.tests.ok).toBe(false);
    expect(v.tests.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: 'error', detail: expect.stringContaining("L'application ne déclare pas le workflow « Traitement »") }),
        expect.objectContaining({ label: 'Simulation de « Traitement »', status: 'warning', detail: expect.stringContaining('Emplacements à relier') }),
      ]),
    );
    expect((await as('POST', `/api/solutions/${id}/publish`, {})).statusCode).toBe(409);

    // Application corrigée (même version épinglée) : déclaration et lancement avec les entrées obligatoires.
    const plan = (await as('GET', `/api/workflows/${flow.ref}?version=${flow.pinnedVersion}`)).json().plan;
    const required = (plan.trigger.inputs as { name: string; required: boolean }[]).filter((i) => i.required).map((i) => i.name);
    const call = `forge.workflow('${flow.ref}').run({ ${required.map((n) => `${n}: 'x'`).join(', ')} })`;
    const html = packageHtml(`<!doctype html><html lang="fr"><head><title>A</title></head><body><button id="b">Go</button><script>\ndocument.getElementById('b').onclick = async () => { await ${call}; };\n</script></body></html>`, [], currentPolicy().content, 'test', { slots: [], settings: false, connectors: [], workflows: [flow.ref] });
    run('UPDATE tool_versions SET content = ? WHERE tool_id = ? AND version = ?', [html, app.ref, app.pinnedVersion]);
    v = (await as('POST', `/api/solutions/${id}/tests`, {})).json();
    expect(v.testsRunning).toBe(true);
    await pendingAssembly(id);
    v = (await as('GET', `/api/solutions/${id}`)).json();
    expect(v.tests.ok, JSON.stringify(v.tests.checks)).toBe(true);
    // Recette obligatoire (décision 25) : points tirés du cahier, à valider un par un ; un refus demande une remarque.
    expect(v.recette).toMatchObject({ blocker: null, done: false });
    expect(v.recette.items.map((i: { id: string }) => i.id)).toEqual(expect.arrayContaining(['resultats', 'regles']));
    const refused = await as('POST', `/api/solutions/${id}/publish`, {});
    expect(refused.statusCode).toBe(409);
    expect(refused.json().code).toBe('recette');
    expect((await as('PUT', `/api/solutions/${id}/recette/resultats`, { state: 'ko' })).statusCode).toBe(400);
    v = (await as('PUT', `/api/solutions/${id}/recette/resultats`, { state: 'ko', remark: 'Il manque le total général' })).json();
    expect(v.recette.items.find((i: { id: string }) => i.id === 'resultats')).toMatchObject({ state: 'ko', remark: 'Il manque le total général' });
    for (const item of v.recette.items) v = (await as('PUT', `/api/solutions/${id}/recette/${item.id}`, { state: 'ok' })).json();
    expect(v.recette.done).toBe(true);
    v = (await as('POST', `/api/solutions/${id}/publish`, {})).json();
    expect(v).toMatchObject({ status: 'active', versions: [expect.objectContaining({ version: 1, comment: 'Mise en service' })] });

    // La sécurité prime sur l'épinglage : application en quarantaine → écart bloquant.
    run("UPDATE tools SET status = 'quarantined' WHERE id = ?", [app.ref]);
    await as('POST', `/api/solutions/${id}/tests`, {});
    await pendingAssembly(id);
    v = (await as('GET', `/api/solutions/${id}`)).json();
    expect(v.tests.checks).toEqual(expect.arrayContaining([expect.objectContaining({ status: 'error', detail: expect.stringContaining('quarantaine') })]));
    run("UPDATE tools SET status = 'published' WHERE id = ?", [app.ref]);
  });

  it("remonte ce que le cahier ne tranche pas ; l'arbitrage relance le pilotage", async () => {
    const as = await session('alice');
    const id = await newSolution(as, 'Une application pour saisir les demandes, et chaque nuit un traitement automatique qui les range dans un fichier [[mock:arbitrage]]');
    await as('POST', `/api/solutions/${id}/pilot`, { budgetUsd: null });
    await pendingPilot(id);
    let v = (await as('GET', `/api/solutions/${id}`)).json();
    const blocked = v.components.find((c: { escalation: unknown }) => c.escalation);
    expect(blocked, v.events.map((e: { text: string }) => e.text).join('\n')).toBeTruthy();
    expect(blocked.status).toBe('waiting');
    expect((await as('GET', '/api/solutions/alerts')).json().alerts).toEqual(expect.arrayContaining([expect.objectContaining({ solutionId: id, component: blocked.name })]));
    // Pilote de la conversation de fabrique : bandeau.
    const kind = blocked.kind === 'app' ? 'app' : blocked.kind;
    const draft = one<{ draft_id: string }>('SELECT draft_id FROM solution_components WHERE id = ?', [blocked.id])!.draft_id;
    expect((await as('GET', `/api/solutions/pilot-of?kind=${kind}&id=${draft}`)).json().pilot).toMatchObject({ solutionId: id, piloted: true });
    // Bob ne voit pas le bandeau.
    expect((await (await session('bob'))('GET', `/api/solutions/pilot-of?kind=${kind}&id=${draft}`)).json().pilot).toBeNull();

    v = (await as('POST', `/api/solutions/${id}/components/${blocked.id}/arbitrate`, { answer: 'Un fichier par service.' })).json();
    expect(v.components.find((c: { id: number }) => c.id === blocked.id).escalation).toBeNull();
    expect(v.events[0].text).toContain('Vous avez tranché');
    await pendingPilot(id);
    // Reprendre la main.
    v = (await as('POST', `/api/solutions/${id}/pilot/stop`, {})).json();
    expect(v.piloted).toBe(false);
  });

  it("s'arrête à l'enveloppe", async () => {
    const as = await session('alice');
    const id = await newSolution(as, 'Une application pour saisir les demandes, et chaque nuit un traitement automatique qui les regroupe dans un fichier');
    run("INSERT INTO llm_calls (user_id, purpose, provider, model, prompt_chars, response_chars, duration_ms, ok, input_tokens, output_tokens, cost_usd, solution_id) VALUES (1, 'architect', 'mock', 'mock', 1, 1, 1, 1, 1, 1, 0.5, ?)", [id]);
    await as('POST', `/api/solutions/${id}/pilot`, { budgetUsd: 0.4 });
    await pendingPilot(id);
    const v = (await as('GET', `/api/solutions/${id}`)).json();
    expect(v.piloted).toBe(false);
    expect(v.events[0].text).toContain('Enveloppe atteinte');
    expect(v.components.every((c: { status: string }) => c.status === 'planned')).toBe(true);
  });
});
