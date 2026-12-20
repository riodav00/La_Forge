/**
 * Workflows lancés depuis une application (ADR-004, lot 2) : forge.workflow('id').run(valeurs).
 * Déclaration relue côté serveur, workflows du concepteur seulement, droits de l'utilisateur (ses dossiers), essai en
 * simulation, suivi de l'exécution, avis de fin pour les traitements longs, contrôles de la fabrication.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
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
import { workflowsForAuthor } from '../src/workflows/appRuns.ts';
import { waitForRun } from '../src/workflows/runs.ts';
import { WEB_APP_MANDATORY } from './helpers.ts';
import { runHtmlChecks } from '../src/checks/index.ts';
import { currentDependencies } from '../src/core/dependencies.ts';
import { resolveRules } from '../src/core/policy.ts';
import type { CapabilityKind } from '../src/core/capabilities.ts';

const lit = (value: string | number | boolean | null) => ({ kind: 'literal' as const, value });
const ref = (path: string) => ({ kind: 'ref' as const, path });
const tpl = (text: string) => ({ kind: 'template' as const, text });

/** Bilan du mois : un fichier écrit dans « Sortie », un résultat rendu à l'application. */
const PLAN = {
  name: 'Bilan du mois',
  description: 'Écrit le bilan du mois demandé',
  trigger: { type: 'manual', inputs: [{ name: 'mois', label: 'Mois', required: true }] },
  locations: [{ id: 'sortie', label: 'Sortie', access: 'write' }],
  steps: [
    { id: 'ecrire', type: 'write_file', location: 'sortie', path: tpl('bilan-{{inputs.mois}}.txt'), content: tpl('Bilan {{inputs.mois}}') },
    { id: 'resultat', type: 'output', label: 'Fichier écrit', value: ref('steps.ecrire.name') },
    { id: 'mois', type: 'output', label: 'Mois', value: ref('inputs.mois') },
    { id: 'fin', type: 'output', label: 'Statut', value: lit('ok') },
  ],
};

const doc = (script: string) => `<!doctype html><html lang="fr"><head><title>Outil</title></head><body><button id="b">Go</button><script>\n${script}\n</script></body></html>`;
const pack = (source: string, caps?: Capabilities) => packageHtml(source, [], currentPolicy().content, 'test', caps);

let alice: User;
let bob: User;
let base: string;
const dir = (name: string) => join(base, name);
const ls = (name: string) => (existsSync(dir(name)) ? readdirSync(dir(name)).map(String).sort() : []);

async function session(username: string) {
  const app = await buildApp();
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: username } });
  const cookies = { forge_sid: login.cookies.find((c) => c.name === 'forge_sid')!.value };
  return (method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, payload?: unknown) =>
    app.inject({ method, url, cookies, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });
}

function insertTool(id: string, ownerId: number, content: string) {
  run(`INSERT INTO tools (id, owner_id, name, description, module_id, card_id, status, visibility, current_version) VALUES (?, ?, ?, '', 'web-app', 'app', 'published', 'public', 1)`, [
    id,
    ownerId,
    'Application de bilan',
  ]);
  run(
    `INSERT INTO tool_versions (tool_id, version, content, sha256, mime_type, file_name, prompt, provider, model, skill_id, skill_version, policy_version, deps_version, report, created_by)
     VALUES (?, 1, ?, ?, 'text/html', 'outil.html', '{}', 'mock', 'mock', 'html-app', 0, 0, 0, '{}', ?)`,
    [id, content, sha256(content), ownerId],
  );
}

async function settle(call: Awaited<ReturnType<typeof session>>, url: string, runId: number) {
  await waitForRun(runId);
  return (await call('GET', `${url}/runs/${runId}`)).json();
}

let wf: string;
let otherWf: string;

beforeAll(async () => {
  getDb();
  seedUsers();
  await loadModules();
  alice = one<User>("SELECT id, username, display_name, role, active FROM users WHERE username = 'alice'")!;
  bob = one<User>("SELECT id, username, display_name, role, active FROM users WHERE username = 'bob'")!;
  base = mkdtempSync(join(tmpdir(), 'forge-appwf-'));
  for (const d of ['alice', 'commune']) mkdirSync(dir(d));
  const asAdmin = await session('admin');
  // « sortie-alice » n'est ouvert qu'à Alice ; « sortie-commune » à tous.
  expect((await asAdmin('POST', '/api/admin/file-roots', { id: 'sortie-alice', label: 'Sortie d’Alice', path: dir('alice'), access: 'write', openToAll: false, users: [alice.id] })).statusCode).toBe(200);
  expect((await asAdmin('POST', '/api/admin/file-roots', { id: 'sortie-commune', label: 'Sortie commune', path: dir('commune'), access: 'write', openToAll: true })).statusCode).toBe(200);
  const as = await session('alice');
  wf = (await as('POST', '/api/workflows', { plan: PLAN })).json().id;
  expect((await as('PUT', `/api/workflows/${wf}/bindings/sortie`, { rootId: 'sortie-alice' })).statusCode).toBe(200);
  const asBob = await session('bob');
  otherWf = (await asBob('POST', '/api/workflows', { plan: { ...PLAN, name: 'Workflow de Bob' } })).json().id;
  insertTool('t-bilan', alice.id, pack(doc(`document.getElementById('b').onclick = async () => { await forge.workflow('${wf}').run({ mois: '2026-01' }); };`), { slots: [], settings: false, connectors: [], workflows: [wf, otherWf] }));
});

afterAll(() => rmSync(base, { recursive: true, force: true }));

describe('Workflows lancés depuis une application', () => {
  it("l'auteur lance son workflow : exécution réelle, résultats rendus à l'application, fichier écrit dans son dossier", async () => {
    const as = await session('alice');
    const url = `/api/tools/t-bilan/workflows/${wf}`;
    const info = (await as('GET', url)).json();
    expect(info).toMatchObject({ name: 'Bilan du mois', mode: 'real', owner: true, inputs: [expect.objectContaining({ name: 'mois', required: true })] });
    expect(info.locations).toEqual([expect.objectContaining({ id: 'sortie', root: { id: 'sortie-alice', label: 'Sortie d’Alice' }, problem: null, personal: false })]);
    expect(info.writes).toEqual(['enregistre des fichiers dans « Sortie »']);

    // Une entrée obligatoire manquante est refusée avant tout lancement.
    expect((await as('POST', `${url}/runs`, { inputs: {} })).statusCode).toBe(400);
    const r = await as('POST', `${url}/runs`, { inputs: { mois: '2026-01' } });
    expect(r.statusCode).toBe(200);
    const done = await settle(as, url, r.json().runId);
    expect(done.message).toBeNull();
    expect(done).toMatchObject({ status: 'success', simulation: false });
    expect(done.outputs).toEqual([
      { label: 'Fichier écrit', value: 'bilan-2026-01.txt' },
      { label: 'Mois', value: '2026-01' },
      { label: 'Statut', value: 'ok' },
    ]);
    expect(ls('alice')).toEqual(['bilan-2026-01.txt']);
    const row = one<{ origin: string; tool_id: string; user_id: number }>('SELECT origin, tool_id, user_id FROM workflow_runs WHERE id = ?', [done.runId])!;
    expect(row).toEqual({ origin: 'app', tool_id: 't-bilan', user_id: alice.id });
  });

  it("un autre utilisateur tourne avec SES droits : le dossier de l'auteur ne lui est pas ouvert, il choisit le sien", async () => {
    const asBob = await session('bob');
    const url = `/api/tools/t-bilan/workflows/${wf}`;
    const info = (await asBob('GET', url)).json();
    expect(info.owner).toBe(false);
    expect(info.locations[0].problem).toContain('non ouvert');
    expect(info.roots.map((r: { id: string }) => r.id)).toEqual(['sortie-commune']);
    const refused = await asBob('POST', `${url}/runs`, { inputs: { mois: '2026-02' } });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error).toContain('Emplacements à relier');
    // Bob ne peut pas choisir un dossier qui ne lui est pas ouvert.
    expect((await asBob('PUT', `${url}/locations/sortie`, { rootId: 'sortie-alice' })).statusCode).toBe(404);
    const bound = (await asBob('PUT', `${url}/locations/sortie`, { rootId: 'sortie-commune' })).json();
    expect(bound.locations[0]).toMatchObject({ personal: true, problem: null, root: { id: 'sortie-commune' } });
    const r = (await asBob('POST', `${url}/runs`, { inputs: { mois: '2026-02' } })).json();
    expect((await settle(asBob, url, r.runId)).status).toBe('success');
    expect(ls('commune')).toEqual(['bilan-2026-02.txt']);
    expect(ls('alice')).toEqual(['bilan-2026-01.txt']);
    // Le choix de Bob ne change rien pour Alice.
    const as = await session('alice');
    expect((await as('GET', url)).json().locations[0].root.id).toBe('sortie-alice');
    // Alice ne lit pas l'exécution de Bob ; Bob ne lance pas le workflow hors de l'application.
    expect((await as('GET', `${url}/runs/${r.runId}`)).statusCode).toBe(404);
    expect((await asBob('POST', `/api/workflows/${wf}/runs`, { mode: 'real', inputs: { mois: '2026-03' } })).statusCode).toBe(404);
  });

  it("seuls les workflows déclarés et appartenant au concepteur de l'application", async () => {
    const as = await session('alice');
    // Déclaré mais à Bob : refusé, même s'il est dans le manifeste.
    const other = await as('POST', `/api/tools/t-bilan/workflows/${otherWf}/runs`, { inputs: { mois: '2026-01' } });
    expect(other.statusCode).toBe(403);
    expect(other.json().error).toContain("n'appartient pas au concepteur");
    // Non déclaré : refusé.
    const asBob = await session('bob');
    const own = (await asBob('POST', '/api/workflows', { plan: { ...PLAN, name: 'Autre' } })).json().id;
    expect((await asBob('POST', `/api/tools/t-bilan/workflows/${own}/runs`, { inputs: { mois: '1' } })).json().code).toBe('undeclared');
  });

  it("un traitement long est annoncé à la fin ; l'arrêt depuis l'application est possible", async () => {
    const as = await session('alice');
    const url = `/api/tools/t-bilan/workflows/${wf}`;
    const r = (await as('POST', `${url}/runs`, { inputs: { mois: '2026-04' } })).json();
    await waitForRun(r.runId);
    run('UPDATE workflow_runs SET duration_ms = 120000 WHERE id = ?', [r.runId]);
    const alerts = (await as('GET', '/api/workflows/app-alerts')).json().alerts;
    expect(alerts[0]).toMatchObject({ runId: r.runId, name: 'Bilan du mois', toolId: 't-bilan', toolName: 'Application de bilan', status: 'success' });
    expect((await (await session('bob'))('GET', '/api/workflows/app-alerts')).json().alerts.some((a: { runId: number }) => a.runId === r.runId)).toBe(false);
    // Arrêt : une exécution terminée n'est plus arrêtable, l'état est simplement relu.
    expect((await as('POST', `${url}/runs/${r.runId}/stop`, {})).json().status).toBe('success');
  });
});

describe('Fabrication : déclaration et usage de forge.workflow', () => {
  it("les appels sont contrôlés : identifiant écrit en toutes lettres, workflow déclaré, connu, capacité permise", async () => {
    const check = async (html: string, allowed: CapabilityKind[]) => {
      const policy = currentPolicy().content;
      const rules = resolveRules(policy, { ...WEB_APP_MANDATORY, 'caps.declared': 'blocking' });
      const { results } = await runHtmlChecks(html, { rules, policy, dependencies: currentDependencies().content, runtime: false }, undefined, allowed);
      return results.find((r) => r.ruleId === 'caps.declared')!;
    };
    const good = pack(doc(`document.getElementById('b').onclick = async () => { await forge.workflow('${wf}').run({ mois: '1' }); };`), { slots: [], settings: false, connectors: [], workflows: [wf] });
    expect(good).toContain(`"workflows":["${wf}"]`);
    expect((await check(good, ['workflow'])).verdict).toBe('pass');
    // Capacité non permise par le skill ou coupée par l'administration.
    expect((await check(good, [])).findings.map((f) => f.message).join(' ')).toContain('workflows lancés par l');
    const bad = pack(
      doc(`const id = 'x'; document.getElementById('b').onclick = async () => { await forge.workflow(id).run({}); await forge.workflow('inconnu123').run({}); };`),
      { slots: [], settings: false, connectors: [], workflows: [wf, 'absent99'] },
    );
    const messages = (await check(bad, ['workflow'])).findings.map((f) => f.message);
    expect(messages).toEqual(
      expect.arrayContaining([
        expect.stringContaining('forge.workflow() doit recevoir'),
        "forge.workflow('inconnu123') : workflow non déclaré dans le manifeste (\"workflows\")",
        'Workflow « absent99 » inconnu',
      ]),
    );
  });

  it("les workflows de l'auteur (plan vérifié) sont proposés à la fabrication, avec entrées et résultats", () => {
    const list = workflowsForAuthor(alice.id);
    expect(list.find((w) => w.id === wf)).toEqual({
      id: wf,
      name: 'Bilan du mois',
      description: 'Écrit le bilan du mois demandé',
      inputs: [{ name: 'mois', label: 'Mois', type: 'string', required: true }],
      outputs: ['Fichier écrit', 'Mois', 'Statut'],
      writes: true,
    });
    expect(workflowsForAuthor(alice.id).some((w) => w.id === otherWf)).toBe(false);
  });
});
