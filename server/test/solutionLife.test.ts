/**
 * Vie d'une solution (ADR-004, lot 6) : diagnostic sans IA et avis, analyse par l'IA à la demande (coût annoncé),
 * montée de version avec analyse d'impact et essais rejoués, adoption.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { seedUsers } from '../src/core/auth.ts';
import { getDb, one, run } from '../src/core/db.ts';
import { currentPolicy } from '../src/core/policy.ts';
import { buildApp } from '../src/http/server.ts';
import { loadModules } from '../src/modules/registry.ts';
import { packageHtml } from '../src/packaging/html.ts';
import { pendingTriage } from '../src/pipeline/triage.ts';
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
let flow: { id: number; ref: string; pinnedVersion: number };
let appRef: string;

beforeAll(async () => {
  getDb();
  seedUsers();
  await loadModules();
  migrateStudio();
  as = await session('alice');
  let t = (await as('POST', '/api/triage', { message: 'Une application pour saisir les demandes, et chaque nuit un traitement automatique qui les regroupe dans un fichier [[mock:clair]]' })).json();
  await pendingTriage(t.id);
  t = (await as('GET', `/api/triage/${t.id}`)).json();
  const sc = t.proposal.scenarios.find((x: { solution: boolean }) => x.solution);
  id = (await as('POST', `/api/triage/${t.id}/create`, { scenarioId: sc.id })).json().id;
  await as('POST', `/api/solutions/${id}/pilot`, { budgetUsd: null });
  await pendingPilot(id);
  await pendingAssembly(id);
  const v = (await as('GET', `/api/solutions/${id}`)).json();
  flow = v.components[0];
  appRef = v.components[1].ref;
  // Application corrigée : elle déclare et lance le workflow avec ses entrées obligatoires.
  const plan = (await as('GET', `/api/workflows/${flow.ref}?version=${flow.pinnedVersion}`)).json().plan;
  const required = (plan.trigger.inputs as { name: string; required: boolean }[]).filter((i) => i.required).map((i) => i.name);
  const call = `forge.workflow('${flow.ref}').run({ ${required.map((n) => `${n}: 'x'`).join(', ')} })`;
  const html = packageHtml(`<!doctype html><html lang="fr"><head><title>A</title></head><body><button id="b">Go</button><script>\ndocument.getElementById('b').onclick = async () => { await ${call}; };\n</script></body></html>`, [], currentPolicy().content, 'test', { slots: [], settings: false, connectors: [], workflows: [flow.ref] });
  run('UPDATE tool_versions SET content = ? WHERE tool_id = ?', [html, appRef]);
  await as('POST', `/api/solutions/${id}/tests`, {});
  await pendingAssembly(id);
  // Recette (décision 25) : chaque point validé avant la mise en service.
  for (const item of (await as('GET', `/api/solutions/${id}`)).json().recette.items) await as('PUT', `/api/solutions/${id}/recette/${item.id}`, { state: 'ok' });
  expect((await as('POST', `/api/solutions/${id}/publish`, {})).json().status).toBe('active');
});

describe("Vie d'une solution", () => {
  it('diagnostic sans IA des échecs de production, avis au concepteur, adoption', async () => {
    const bob = one<{ id: number }>("SELECT id FROM users WHERE username = 'bob'")!.id;
    for (let i = 0; i < 3; i++)
      run(
        `INSERT INTO workflow_runs (workflow_id, version, user_id, mode, status, message, failed_step, origin, tool_id, started_at)
         VALUES (?, ?, ?, 'real', 'failure', 'Emplacements à relier avant d''exécuter : Entrée', 'lire', 'app', ?, datetime('now'))`,
        [flow.ref, flow.pinnedVersion, bob, appRef],
      );
    run("INSERT OR IGNORE INTO tool_contexts (user_id, tool_id) VALUES (?, ?)", [bob, appRef]);
    const life = (await as('GET', `/api/solutions/${id}/life`)).json();
    expect(life.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ severity: 'error', text: expect.stringContaining('3 exécutions en échec sur 3'), hint: expect.stringContaining('relier leur dossier') }),
      ]),
    );
    expect(life.adoption.activeUsers).toBeGreaterThanOrEqual(1);
    expect(life.adoption.components.find((c: { kind: string }) => c.kind === 'app').users).toBe(1);
    expect(life.analysis).toBeNull();
    expect(life.estimate.tokens).toBeGreaterThan(100);
    const alerts = (await as('GET', '/api/solutions/alerts')).json().alerts;
    expect(alerts).toEqual(expect.arrayContaining([expect.objectContaining({ kind: 'signal', solutionId: id, why: expect.stringContaining('3 exécutions en échec') })]));
  });

  it("analyse par l'IA seulement sur demande, rattachée au coût de la solution", async () => {
    const before = one<{ n: number }>('SELECT COUNT(*) AS n FROM llm_calls WHERE solution_id = ?', [id])!.n;
    await as('GET', `/api/solutions/${id}/life`);
    expect(one<{ n: number }>('SELECT COUNT(*) AS n FROM llm_calls WHERE solution_id = ?', [id])!.n).toBe(before);
    const r = (await as('POST', `/api/solutions/${id}/analysis`, {})).json();
    expect(r.summary).toContain('Analyse simulée');
    expect(r.actions[0].title).toBe('Relier les dossiers');
    expect(one<{ n: number }>('SELECT COUNT(*) AS n FROM llm_calls WHERE solution_id = ?', [id])!.n).toBe(before + 1);
    expect((await as('GET', `/api/solutions/${id}/life`)).json().analysis.summary).toContain('Analyse simulée');
  });

  it("montée de version : impact sans IA, essais rejoués, ancienne version gardée en cas d'écart", async () => {
    // Le workflow fabriqué par la solution est détaché pour évoluer seul (lien faible : montée de version).
    await as('POST', `/api/solutions/${id}/components/${flow.id}/detach`, {});
    const cur = (await as('GET', `/api/workflows/${flow.ref}`)).json();
    // Nouvelle entrée obligatoire : l'application ne la donne pas → montée refusée par les essais.
    const breaking = { ...cur.plan, trigger: { type: 'manual', inputs: [...cur.plan.trigger.inputs, { name: 'service_cible', label: 'Service cible', required: true }] } };
    expect((await as('PUT', `/api/workflows/${flow.ref}`, { plan: breaking, baseVersion: cur.currentVersion })).statusCode).toBe(200);
    const impact = (await as('GET', `/api/solutions/${id}/components/${flow.id}/upgrade`)).json();
    expect(impact).toMatchObject({ from: flow.pinnedVersion, breaking: true, changes: expect.arrayContaining([expect.stringContaining('Nouvelle entrée « Service cible » obligatoire')]) });
    let r = (await as('POST', `/api/solutions/${id}/components/${flow.id}/upgrade`, {})).json();
    expect(r.upgraded).toBe(false);
    expect(r.solution.components[0].pinnedVersion).toBe(flow.pinnedVersion);
    expect(r.solution.events[0].text).toContain('annulée');

    // Version compatible (nouveau résultat seulement) : montée gardée, nouvelle version de la solution.
    const again = (await as('GET', `/api/workflows/${flow.ref}`)).json();
    const ok = { ...cur.plan, steps: [...cur.plan.steps, { id: 'en_plus', type: 'output', label: 'En plus', value: { kind: 'literal', value: 'x' } }] };
    expect((await as('PUT', `/api/workflows/${flow.ref}`, { plan: ok, baseVersion: again.currentVersion })).statusCode).toBe(200);
    const i2 = (await as('GET', `/api/solutions/${id}/components/${flow.id}/upgrade`)).json();
    expect(i2).toMatchObject({ breaking: false, changes: expect.arrayContaining(['Nouveau résultat : « En plus ».']) });
    r = (await as('POST', `/api/solutions/${id}/components/${flow.id}/upgrade`, {})).json();
    expect(r.upgraded, JSON.stringify(r.solution.tests)).toBe(true);
    expect(r.solution.components[0].pinnedVersion).toBe(i2.to);
    expect(r.solution.versions[0]).toMatchObject({ version: 2, comment: expect.stringContaining('Montée de « Traitement »') });
  });
});
