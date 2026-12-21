/**
 * Complément ADR-004 (décisions 21, 22, 25) : la conversation de conception reste rattachée à la solution ; rouverte,
 * elle met le cahier à jour sans proposer de scénarios ; l'architecte propose les composants à reprendre ; validé, le
 * pilotage les refabrique ; contrôles, recette, puis nouvelle version de la solution créée automatiquement.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { seedUsers } from '../src/core/auth.ts';
import { getDb, one, run } from '../src/core/db.ts';
import { currentPolicy } from '../src/core/policy.ts';
import { buildApp } from '../src/http/server.ts';
import { loadModules } from '../src/modules/registry.ts';
import { packageHtml } from '../src/packaging/html.ts';
import { cleanupTriage, pendingTriage } from '../src/pipeline/triage.ts';
import { pendingAssembly } from '../src/solutions/assembly.ts';
import { pendingPilot } from '../src/solutions/pilot.ts';
import { migrateStudio } from '../src/studio/store.ts';

type Call = (method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, payload?: unknown) => Promise<import('light-my-request').Response>;

async function session(username: string): Promise<Call> {
  const app = await buildApp();
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: username } });
  const cookies = { forge_sid: login.cookies.find((c) => c.name === 'forge_sid')!.value };
  return (method, url, payload) => {
    if (url === '/api/triage' && method === 'POST') {
      const b = 'xBOUNDARYx';
      const body = `--${b}\r\nContent-Disposition: form-data; name="message"\r\n\r\n${(payload as { message: string }).message}\r\n--${b}--\r\n`;
      return app.inject({ method, url, cookies, payload: Buffer.from(body), headers: { 'content-type': `multipart/form-data; boundary=${b}` } });
    }
    return app.inject({ method, url, cookies, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });
  };
}

let as: Call;
let id: string;
let triageId: string;

/** L'application simulée ne déclare pas le workflow : on la corrige (version donnée) pour que les contrôles passent. */
async function fixApp(v: { components: { kind: string; ref: string; pinnedVersion: number }[] }) {
  const flow = v.components.find((c) => c.kind === 'workflow')!;
  const app = v.components.find((c) => c.kind === 'app')!;
  const plan = (await as('GET', `/api/workflows/${flow.ref}?version=${flow.pinnedVersion}`)).json().plan;
  const required = (plan.trigger.inputs as { name: string; required: boolean }[]).filter((i) => i.required).map((i) => i.name);
  const call = `forge.workflow('${flow.ref}').run({ ${required.map((n) => `${n}: 'x'`).join(', ')} })`;
  const html = packageHtml(`<!doctype html><html lang="fr"><head><title>A</title></head><body><button id="b">Go</button><script>\ndocument.getElementById('b').onclick = async () => { await ${call}; };\n</script></body></html>`, [], currentPolicy().content, 'test', { slots: [], settings: false, connectors: [], workflows: [flow.ref] });
  run('UPDATE tool_versions SET content = ? WHERE tool_id = ? AND version = ?', [html, app.ref, app.pinnedVersion]);
}

async function controlsAndRecette() {
  await as('POST', `/api/solutions/${id}/tests`, {});
  await pendingAssembly(id);
  let v = (await as('GET', `/api/solutions/${id}`)).json();
  expect(v.tests.ok, JSON.stringify(v.tests.checks)).toBe(true);
  for (const item of v.recette.items) v = (await as('PUT', `/api/solutions/${id}/recette/${item.id}`, { state: 'ok' })).json();
  expect(v.recette.done).toBe(true);
  return v;
}

beforeAll(async () => {
  getDb();
  seedUsers();
  await loadModules();
  migrateStudio();
  as = await session('alice');
  let t = (await as('POST', '/api/triage', { message: 'Une application pour consulter les dépenses, et chaque nuit un traitement automatique qui range les factures du dossier [[mock:clair]]' })).json();
  await pendingTriage(t.id);
  t = (await as('GET', `/api/triage/${t.id}`)).json();
  triageId = t.id;
  const sc = t.proposal.scenarios.find((x: { solution: boolean }) => x.solution);
  id = (await as('POST', `/api/triage/${t.id}/create`, { scenarioId: sc.id })).json().id;
  await as('POST', `/api/solutions/${id}/pilot`, { budgetUsd: null });
  await pendingPilot(id);
  await pendingAssembly(id);
  await fixApp((await as('GET', `/api/solutions/${id}`)).json());
  await controlsAndRecette();
  expect((await as('POST', `/api/solutions/${id}/publish`, {})).json()).toMatchObject({ status: 'active' });
});

describe("Évolution d'une solution", () => {
  it('la conversation reste rattachée à la solution, même après la purge des conversations', async () => {
    run("UPDATE triage_sessions SET created_at = datetime('now', '-3 days') WHERE id = ?", [triageId]);
    cleanupTriage();
    const v = (await as('GET', `/api/solutions/${id}`)).json();
    expect(v.triageId).toBe(triageId);
    expect(v.architecture.flows.length).toBeGreaterThan(0);
    const t = (await as('GET', `/api/triage/${triageId}`)).json();
    expect(t.solution).toMatchObject({ id, changed: false, evolutionPending: false });
    // Pas une deuxième solution depuis la même conversation.
    const again = await as('POST', `/api/triage/${triageId}/create`, { scenarioId: t.proposal.scenarios.find((x: { solution: boolean }) => x.solution).id });
    expect(again.statusCode).toBe(409);
  });

  it("rouverte, elle met le cahier à jour sans scénarios ; l'architecte propose ; validé, le pilotage refabrique ; nouvelle version", async () => {
    await as('POST', `/api/triage/${triageId}/message`, { message: 'Je veux aussi la répartition par fournisseur' });
    await pendingTriage(triageId);
    const t = (await as('GET', `/api/triage/${triageId}`)).json();
    expect(t.messages.at(-1)).toMatchObject({ role: 'assistant', kind: 'brief', text: expect.stringContaining('Le cahier est à jour') });
    expect(t.brief.resultats.text).toContain('répartition par fournisseur');
    expect(t.solution.changed).toBe(true);

    let v = (await as('POST', `/api/solutions/${id}/evolution`, {})).json();
    const app = v.components.find((c: { kind: string }) => c.kind === 'app');
    expect(v.evolution).toMatchObject({ status: 'proposed', changes: [expect.objectContaining({ componentId: app.id, change: expect.stringContaining('fournisseur') })] });
    // Rien ne change avant la validation.
    expect(v.brief.resultats.text).not.toContain('fournisseur');
    expect(v.status).toBe('active');

    v = (await as('POST', `/api/solutions/${id}/evolution/confirm`, {})).json();
    expect(v).toMatchObject({ status: 'building', piloted: true, evolution: { status: 'running' } });
    expect(v.brief.resultats.text).toContain('fournisseur');
    expect(v.components.find((c: { id: number }) => c.id === app.id)).toMatchObject({ change: expect.stringContaining('fournisseur') });
    await pendingPilot(id);
    v = (await as('GET', `/api/solutions/${id}`)).json();
    const after = v.components.find((c: { id: number }) => c.id === app.id);
    expect(after, v.events.map((e: { text: string }) => e.text).join('\n')).toMatchObject({ status: 'ready', ref: app.ref, change: null });
    expect(after.pinnedVersion).toBeGreaterThan(app.pinnedVersion);
    const desc = one<{ description: string }>('SELECT description FROM gen_sessions WHERE id = (SELECT draft_id FROM solution_components WHERE id = ?)', [app.id])!.description;
    expect(desc).toContain('Ce qui change : Ajouter la répartition par fournisseur');

    // La recette porte sur les nouvelles versions : à refaire.
    await pendingAssembly(id);
    await fixApp(v);
    expect((await as('GET', `/api/solutions/${id}`)).json().recette.done).toBe(false);
    await controlsAndRecette();
    v = (await as('POST', `/api/solutions/${id}/publish`, {})).json();
    expect(v.status).toBe('active');
    expect(v.evolution).toBeNull();
    expect(v.versions[0]).toMatchObject({ version: 2, comment: expect.stringContaining('Évolution : Le tableau de bord ajoute la répartition par fournisseur') });
  });
});
