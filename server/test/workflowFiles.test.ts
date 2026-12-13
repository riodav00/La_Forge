/**
 * Workflows, étape 2 : emplacements de fichiers reliés à des dossiers ouverts par l'administration.
 * Chemins hors de l'emplacement, droits, extensions, jamais d'écrasement, simulation qui ne touche à rien.
 * Tout se passe dans des dossiers temporaires.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { seedUsers, type User } from '../src/core/auth.ts';
import { getDb, one, run } from '../src/core/db.ts';
import { buildApp } from '../src/http/server.ts';
import { loadModules } from '../src/modules/registry.ts';
import { relativeSegments } from '../src/workflows/files.ts';
import { PlanSchema } from '../src/workflows/plan.ts';
import { waitForRun } from '../src/workflows/runs.ts';
import { verifyPlan } from '../src/workflows/verify.ts';

const lit = (value: string | number | boolean | null) => ({ kind: 'literal' as const, value });
const ref = (path: string) => ({ kind: 'ref' as const, path });
const tpl = (text: string) => ({ kind: 'template' as const, text });

/** Le cas type : prendre les CSV d'un dossier, produire un compte rendu par fichier, archiver les originaux. */
const PLAN = {
  name: 'Traiter les CSV',
  locations: [
    { id: 'entree', label: 'Entrée', access: 'read_write', accept: ['.csv'] },
    { id: 'sortie', label: 'Sortie', access: 'write' },
    { id: 'archive', label: 'Archive', access: 'write' },
  ],
  steps: [
    { id: 'liste', type: 'list_files', location: 'entree', pattern: '*.csv' },
    {
      id: 'chaque',
      type: 'for_each',
      items: ref('steps.liste'),
      as: 'fichier',
      steps: [
        { id: 'lire', type: 'read_file', location: 'entree', path: ref('fichier.path') },
        { id: 'compte_rendu', type: 'write_file', location: 'sortie', path: tpl('{{fichier.name}}.txt'), content: tpl('{{fichier.name}} : {{steps.lire.size}} octets\n{{steps.lire.content}}') },
        { id: 'archiver', type: 'move_file', from: 'entree', path: ref('fichier.path'), to: 'archive', folder: lit('traites') },
      ],
    },
    { id: 'bilan', type: 'output', label: 'Fichiers traités', value: ref('steps.chaque.count') },
  ],
};

let alice: User;
let base: string;
const dir = (name: string) => join(base, name);
const ls = (name: string) => (existsSync(dir(name)) ? readdirSync(dir(name), { recursive: true }).map(String).sort() : []);

async function session(username: string) {
  const app = await buildApp();
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: username } });
  const cookies = { forge_sid: login.cookies.find((c) => c.name === 'forge_sid')!.value };
  return (method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, payload?: unknown) =>
    app.inject({ method, url, cookies, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });
}

async function setup() {
  const asAdmin = await session('admin');
  const root = (id: string, access: string, extra: object = {}) =>
    asAdmin('POST', '/api/admin/file-roots', { id, label: id, path: dir(id), access, openToAll: true, ...extra });
  expect((await root('entree', 'read_write', { accept: ['.csv', '.txt'] })).statusCode).toBe(200);
  expect((await root('sortie', 'write')).statusCode).toBe(200);
  expect((await root('archive', 'write')).statusCode).toBe(200);
  const as = await session('alice');
  const { id } = (await as('POST', '/api/workflows', { plan: PLAN })).json();
  for (const loc of ['entree', 'sortie', 'archive']) expect((await as('PUT', `/api/workflows/${id}/bindings/${loc}`, { rootId: loc })).statusCode).toBe(200);
  return { as, asAdmin, id };
}

beforeAll(async () => {
  getDb();
  seedUsers();
  await loadModules();
  alice = one<User>("SELECT id, username, display_name, role, active FROM users WHERE username = 'alice'")!;
});
beforeEach(() => {
  run('DELETE FROM workflows');
  run('DELETE FROM file_roots');
  base = mkdtempSync(join(tmpdir(), 'forge-wf-'));
  for (const d of ['entree', 'sortie', 'archive', 'dehors']) mkdirSync(dir(d));
  writeFileSync(join(dir('entree'), 'a.csv'), 'x;y\n1;2\n');
  writeFileSync(join(dir('entree'), 'b.csv'), 'x;y\n3;4\n');
  writeFileSync(join(dir('entree'), 'notes.txt'), 'pas un csv');
  writeFileSync(join(dir('dehors'), 'secret.csv'), 'confidentiel');
});
afterAll(() => {
  run('DELETE FROM workflows');
  run('DELETE FROM file_roots');
});

describe('chemins venus des workflows', () => {
  it("refuse tout chemin qui pourrait sortir de l'emplacement", () => {
    expect(relativeSegments('sous/dossier\\fichier.csv')).toEqual(['sous', 'dossier', 'fichier.csv']);
    expect(relativeSegments('')).toEqual([]);
    for (const bad of ['../dehors/secret.csv', 'a/../../b', 'C:\\Windows\\win.ini', 'c:fichier', '/etc/passwd', '\\\\serveur\\partage', 'con.txt', 'a:b.csv', 'fin.', 'x/*.csv'])
      expect(() => relativeSegments(bad), bad).toThrow();
  });
});

describe('vérification des emplacements', () => {
  const steps = (s: unknown[], locations: unknown[] = PLAN.locations) => verifyPlan(PlanSchema.parse({ name: 'T', locations, steps: s }));
  const errors = (v: ReturnType<typeof steps>) => v.issues.filter((i) => i.severity === 'error').map((i) => i.message);

  it('le cas type est valide, avec ses effets de lecture et d’écriture', () => {
    const v = verifyPlan(PlanSchema.parse(PLAN));
    expect(v.issues).toEqual([]);
    expect(v.effects).toEqual({ read: ['emplacement:entree'], write: ['emplacement:archive', 'emplacement:entree', 'emplacement:sortie'] });
    expect(v.summary.map((l) => l.text)).toContain('Déplacer le fichier [fichier.path] de « Entrée » vers « Archive », sous-dossier « traites ».');
  });

  it('droits et extensions de chaque emplacement', () => {
    expect(errors(steps([{ id: 'x', type: 'read_file', location: 'inconnu', path: lit('a.csv') }]))).toEqual(['Emplacement « inconnu » non déclaré par le workflow']);
    expect(errors(steps([{ id: 'x', type: 'list_files', location: 'sortie' }]))).toEqual(["L'emplacement « Sortie » est en écriture seule : il ne peut pas être lu"]);
    expect(errors(steps([{ id: 'x', type: 'move_file', from: 'sortie', path: lit('a.csv'), to: 'archive' }]))).toEqual([
      'Déplacer un fichier hors de « Sortie » exige un emplacement en lecture et écriture',
    ]);
    expect(errors(steps([{ id: 'x', type: 'write_file', location: 'sortie', path: lit('script.ps1'), content: lit('') }]))).toEqual(['Extension « .ps1 » jamais permise en écriture']);
    expect(errors(steps([{ id: 'x', type: 'write_file', location: 'entree', path: lit('r.txt'), content: lit('') }]))).toEqual(["Extension « .txt » non permise dans l'emplacement « Entrée »"]);
  });
});

describe('exécution sur des dossiers réels', () => {
  it('la simulation lit pour de vrai mais ne dépose ni ne déplace rien ; l’exécution réelle le fait, sans jamais écraser', async () => {
    const { as, id } = await setup();
    const before = { entree: ls('entree'), sortie: ls('sortie'), archive: ls('archive') };

    const sim = (await as('POST', `/api/workflows/${id}/runs`, {})).json().runId;
    await waitForRun(sim);
    const simDetail = (await as('GET', `/api/workflow-runs/${sim}`)).json();
    expect(simDetail).toMatchObject({ status: 'success', mode: 'simulation', outputs: [{ label: 'Fichiers traités', value: 2 }] });
    expect(simDetail.steps.find((s: { stepId: string }) => s.stepId === 'lire').output).toMatchObject({ name: 'a.csv', content: 'x;y\n1;2\n' });
    expect(simDetail.steps.find((s: { stepId: string }) => s.stepId === 'archiver').output).toEqual({
      name: 'a.csv',
      path: 'traites/a.csv',
      from: 'a.csv',
      renamed: false,
      simulated: true,
    });
    expect({ entree: ls('entree'), sortie: ls('sortie'), archive: ls('archive') }).toEqual(before);

    expect((await as('POST', `/api/workflows/${id}/runs`, { mode: 'real' })).statusCode).toBe(400); // confirmation obligatoire
    const real = (await as('POST', `/api/workflows/${id}/runs`, { mode: 'real', confirm: true })).json().runId;
    await waitForRun(real);
    expect((await as('GET', `/api/workflow-runs/${real}`)).json()).toMatchObject({ status: 'success', mode: 'real' });
    expect(ls('entree')).toEqual(['notes.txt']);
    expect(ls('archive')).toEqual(['traites', join('traites', 'a.csv'), join('traites', 'b.csv')]);
    expect(ls('sortie')).toEqual(['a.csv.txt', 'b.csv.txt']);
    expect(readFileSync(join(dir('sortie'), 'a.csv.txt'), 'utf8')).toBe('a.csv : 8 octets\nx;y\n1;2\n');

    // Deuxième passage avec les mêmes noms : nouveaux noms, rien n'est écrasé.
    writeFileSync(join(dir('entree'), 'a.csv'), 'nouveau');
    const again = (await as('POST', `/api/workflows/${id}/runs`, { mode: 'real', confirm: true })).json().runId;
    await waitForRun(again);
    expect(ls('sortie')).toEqual(['a.csv (2).txt', 'a.csv.txt', 'b.csv.txt']);
    expect(ls('archive')).toContain(join('traites', 'a (2).csv'));
    expect(readFileSync(join(dir('archive'), 'traites', 'a.csv'), 'utf8')).toBe('x;y\n1;2\n');
  });

  it("refuse les chemins hors de l'emplacement, liens compris, et note l'échec de l'étape", async () => {
    const { as, id } = await setup();
    const plan = {
      name: 'Évasion',
      locations: [{ id: 'entree', label: 'Entrée', access: 'read' }],
      trigger: { type: 'manual', inputs: [{ name: 'chemin', label: 'Chemin', required: true }] },
      steps: [{ id: 'lire', type: 'read_file', location: 'entree', path: ref('inputs.chemin') }],
    };
    const put = await as('PUT', `/api/workflows/${id}`, { plan, baseVersion: 1 });
    expect(put.statusCode).toBe(200);
    const runWith = async (chemin: string) => {
      const r = await as('POST', `/api/workflows/${id}/runs`, { inputs: { chemin } });
      await waitForRun(r.json().runId);
      return (await as('GET', `/api/workflow-runs/${r.json().runId}`)).json();
    };
    expect(await runWith('../dehors/secret.csv')).toMatchObject({ status: 'failure', failedStep: 'lire', message: 'Fichier « ../dehors/secret.csv » : « .. » interdit' });
    expect((await runWith(join(dir('dehors'), 'secret.csv'))).message).toMatch(/seul un chemin relatif/);
    expect((await runWith('notes.txt')).status).toBe('success');
    expect((await runWith('absent.csv')).message).toBe('Fichier « absent.csv » introuvable dans « Entrée »');

    // Un lien (jonction) posé dans l'emplacement vers un autre dossier ne permet pas d'en sortir.
    symlinkSync(dir('dehors'), join(dir('entree'), 'lien'), 'junction');
    expect((await runWith('lien/secret.csv')).message).toBe("Fichier hors de l'emplacement (lien)");
  });

  it("n'exécute pas tant qu'un emplacement n'est pas relié à un dossier ouvert à l'agent et compatible", async () => {
    const { as, asAdmin, id } = await setup();
    expect((await as('PUT', `/api/workflows/${id}/bindings/sortie`, { rootId: null })).statusCode).toBe(200);
    const r = await as('POST', `/api/workflows/${id}/runs`, {});
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe("Emplacements à relier avant d'exécuter : Sortie : Emplacement à relier à un dossier");

    // Emplacement en lecture et écriture relié à un dossier en écriture seule : refusé.
    expect((await as('PUT', `/api/workflows/${id}/bindings/entree`, { rootId: 'archive' })).json().error).toBe('Le dossier « archive » ne permet pas la lecture');
    // Sous-dossier hors de la racine : refusé.
    expect((await as('PUT', `/api/workflows/${id}/bindings/sortie`, { rootId: 'sortie', folder: '../dehors' })).statusCode).toBe(400);

    // Dossier réservé à un groupe dont l'agent ne fait pas partie, puis dossier coupé.
    expect((await asAdmin('PUT', '/api/admin/file-roots/sortie', { label: 'sortie', path: dir('sortie'), access: 'write', openToAll: false })).statusCode).toBe(200);
    expect((await as('PUT', `/api/workflows/${id}/bindings/sortie`, { rootId: 'sortie' })).statusCode).toBe(404);
    expect((await as('GET', '/api/workflows/file-roots')).json().roots.map((r: { id: string }) => r.id)).toEqual(['archive', 'entree']);
    expect((await asAdmin('PUT', '/api/admin/file-roots/archive', { label: 'archive', path: dir('archive'), access: 'write', openToAll: true, enabled: false })).statusCode).toBe(200);
    const page = (await as('GET', `/api/workflows/${id}`)).json();
    expect(page.bindings.find((b: { location: { id: string } }) => b.location.id === 'archive').problem).toBe("Dossier « archive » coupé par l'administration");
    expect(alice.id).toBeGreaterThan(0);
  });

  it("console : réservée aux administrateurs, chemin absolu, pas de suppression d'un dossier utilisé", async () => {
    const { as, asAdmin } = await setup();
    expect((await as('GET', '/api/admin/file-roots')).statusCode).toBe(403);
    expect((await asAdmin('POST', '/api/admin/file-roots', { id: 'relatif', label: 'x', path: 'dossier', access: 'read' })).statusCode).toBe(400);
    expect((await asAdmin('POST', '/api/admin/file-roots', { id: 'exe', label: 'x', path: dir('sortie'), access: 'write', accept: ['.exe'] })).json().error).toBe(
      'Extensions jamais permises en écriture : .exe',
    );
    const absent = (await asAdmin('POST', '/api/admin/file-roots', { id: 'absent', label: 'x', path: join(base, 'nexiste-pas'), access: 'read' })).json();
    expect(absent.reachable).toEqual({ ok: false, detail: 'Dossier introuvable depuis le serveur.' });
    const list = (await asAdmin('GET', '/api/admin/file-roots')).json();
    expect(list.roots.find((r: { id: string }) => r.id === 'entree')).toMatchObject({ usage: 1, reachable: { ok: true } });
    expect((await asAdmin('DELETE', '/api/admin/file-roots/entree')).statusCode).toBe(409);
    expect((await asAdmin('DELETE', '/api/admin/file-roots/absent')).statusCode).toBe(200);
  });
});

afterAll(() => {
  if (base) rmSync(base, { recursive: true, force: true });
});

describe('opérations sur un workflow : dupliquer, exporter, importer, supprimer', () => {
  it('la copie reprend le plan et ses dossiers reliés, sans historique ni exécutions ; un administrateur copie sans les dossiers', async () => {
    const { as, asAdmin, id } = await setup();
    await as('PUT', `/api/workflows/${id}`, { plan: { ...PLAN, description: 'v2' }, baseVersion: 1 });
    const runR = await as('POST', `/api/workflows/${id}/runs`, { mode: 'simulation' });
    await waitForRun(runR.json().runId);

    const copy = (await as('POST', `/api/workflows/${id}/duplicate`, {})).json();
    expect(copy).toMatchObject({ version: 1, name: `${PLAN.name} (copie)`, bindings: 3 });
    const got = (await as('GET', `/api/workflows/${copy.id}`)).json();
    expect(got).toMatchObject({ currentVersion: 1, runCount: 0, plan: { description: 'v2', steps: PLAN.steps } });
    expect(got.versions[0].comment).toBe(`Copie de « ${PLAN.name} » (version 2)`);
    expect(got.bindings.every((b: { root: unknown; problem: unknown }) => b.root && !b.problem)).toBe(true);
    expect((await as('POST', `/api/workflows/${id}/duplicate`, {})).json().name).toBe(`${PLAN.name} (copie 2)`);

    const adminCopy = (await asAdmin('POST', `/api/workflows/${id}/duplicate`, {})).json();
    expect(adminCopy.bindings).toBe(0);
    expect((await as('GET', `/api/workflows/${adminCopy.id}`)).statusCode).toBe(404); // c'est le workflow de l'administrateur
    const bob = await session('bob');
    expect((await bob('POST', `/api/workflows/${id}/duplicate`, {})).statusCode).toBe(404);
  });

  it("l'export est le plan seul ; l'import le recrée, vérifié", async () => {
    const { as, id } = await setup();
    const exp = await as('GET', `/api/workflows/${id}/export`);
    expect(exp.headers['content-disposition']).toMatch(/attachment; filename=".+\.workflow\.json"/);
    const file = exp.json();
    expect(file).toMatchObject({ format: 'forge-workflow', formatVersion: 1, source: { version: 1 }, plan: { name: PLAN.name } });
    expect(exp.body).not.toContain(base); // aucun chemin de dossier
    const imp = (await as('POST', '/api/workflows/import', { file })).json();
    expect((await as('GET', `/api/workflows/${imp.id}`)).json()).toMatchObject({ plan: { steps: PLAN.steps }, versions: [{ comment: 'Importé depuis un fichier' }] });
    expect((await as('POST', '/api/workflows/import', { file: PLAN })).statusCode).toBe(200); // un plan seul convient aussi
    const bad = await as('POST', '/api/workflows/import', { file: { format: 'forge-workflow', plan: { name: 'x', steps: [{ id: 'a', type: 'code', js: 'alert(1)' }] } } });
    expect(bad.statusCode).toBe(400);
  });

  it('la suppression emporte versions, exécutions et dossiers reliés ; refusée à un autre agent', async () => {
    const { as, id } = await setup();
    const runR = await as('POST', `/api/workflows/${id}/runs`, { mode: 'simulation' });
    await waitForRun(runR.json().runId);
    const bob = await session('bob');
    expect((await bob('DELETE', `/api/workflows/${id}`)).statusCode).toBe(404);
    const del = await as('DELETE', `/api/workflows/${id}`);
    expect(del.json()).toMatchObject({ ok: true, versions: 1, runs: 1 });
    expect((await as('GET', `/api/workflows/${id}`)).statusCode).toBe(404);
    for (const t of ['workflow_versions', 'workflow_runs', 'workflow_bindings']) expect(one<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t} WHERE workflow_id = ?`, [id])!.n).toBe(0);
    expect(one<{ n: number }>('SELECT COUNT(*) AS n FROM workflow_run_steps')!.n).toBe(0);
    expect(one("SELECT 1 FROM audit_log WHERE action = 'workflow.delete' AND target_id = ?", [id])).toBeTruthy();
  });

  it("refuse de supprimer pendant une exécution ou un traitement de l'assistant", async () => {
    const { as, id } = await setup();
    run("INSERT INTO workflow_runs (workflow_id, version, user_id, mode, status) VALUES (?, 1, ?, 'simulation', 'running')", [id, alice.id]);
    expect((await as('DELETE', `/api/workflows/${id}`)).json().error).toMatch(/exécution est en cours/);
    run("UPDATE workflow_runs SET status = 'success' WHERE workflow_id = ?", [id]);
    run("INSERT INTO workflow_assistant (workflow_id, user_id, status) VALUES (?, ?, 'building')", [id, alice.id]);
    expect((await as('DELETE', `/api/workflows/${id}`)).statusCode).toBe(409);
  });
});

describe("bilan IA d'un workflow (même logique que pour les outils)", () => {
  it("chaque exécution réelle réussie compte l'IA évitée ; les simulations non ; le bilan suit à chaque exécution", async () => {
    const { as, id } = await setup();
    // Conception : deux appels de l'assistant rattachés au workflow, au prix connu du modèle.
    run("INSERT OR REPLACE INTO model_prices (model, input_per_token, output_per_token) VALUES ('modele-test', 0.000003, 0.000015)");
    for (const [i, o] of [[4000, 800], [6000, 2000]])
      run("INSERT INTO llm_calls (workflow_id, user_id, purpose, provider, model, prompt_chars, response_chars, duration_ms, ok, input_tokens, output_tokens, cost_usd) VALUES (?, ?, 'workflow_build', 'p', 'modele-test', 0, 0, 1, 1, ?, ?, ?)", [id, alice.id, i, o, i * 0.000003 + o * 0.000015]);

    const sim = (await as('POST', `/api/workflows/${id}/runs`, { mode: 'simulation' })).json().runId;
    await waitForRun(sim);
    const simDetail = (await as('GET', `/api/workflow-runs/${sim}`)).json();
    expect(simDetail.aiEquivalent).toMatchObject({ counted: false, measure: { tokens: expect.any(Number) } });
    let u = (await as('GET', `/api/workflows/${id}/usage`)).json();
    expect(u).toMatchObject({ runs: 0, simulations: 1, saved: null, perRun: null, creation: { calls: 2, tokens: 12_800 } });
    expect(u.creation.costUsd).toBeCloseTo(0.000003 * 10_000 + 0.000015 * 2800);

    const real = (await as('POST', `/api/workflows/${id}/runs`, { mode: 'real', confirm: true })).json().runId;
    await waitForRun(real);
    const row = one<{ data_in_chars: number; data_out_chars: number; status: string }>('SELECT data_in_chars, data_out_chars, status FROM workflow_runs WHERE id = ?', [real])!;
    expect(row.status).toBe('success');
    expect(row.data_in_chars).toBeGreaterThan(0); // fichiers lus
    expect(row.data_out_chars).toBeGreaterThan(0); // comptes rendus déposés
    const detail = (await as('GET', `/api/workflow-runs/${real}`)).json();
    expect(detail.aiEquivalent.counted).toBe(true);
    const planChars = one<{ n: number }>('SELECT length(plan) AS n FROM workflow_versions WHERE workflow_id = ?', [id])!.n;
    const tokens = Math.ceil((planChars + row.data_in_chars) / 4) + Math.ceil(row.data_out_chars / 4);
    expect(detail.aiEquivalent.measure.tokens).toBe(tokens);

    u = (await as('GET', `/api/workflows/${id}/usage`)).json();
    expect(u).toMatchObject({ runs: 1, users: 1, simulations: 1, perRun: { tokens }, avoided: { tokens } });
    expect(u.saved.tokens).toBe(tokens - 12_800);
    expect(u.breakEvenRuns).toBe(Math.ceil(12_800 / tokens));
    expect(u.avoided.costUsd).toBeGreaterThan(0);

    // Une 2ᵉ exécution réelle augmente l'économie.
    await waitForRun((await as('POST', `/api/workflows/${id}/runs`, { mode: 'real', confirm: true })).json().runId);
    const u2 = (await as('GET', `/api/workflows/${id}/usage`)).json();
    expect(u2.runs).toBe(2);
    expect(u2.saved.tokens).toBeGreaterThan(u.saved.tokens);

    // « Mes outils » et le tableau de bord.
    const item = (await as('GET', '/api/workflows')).json().workflows.find((w: { id: string }) => w.id === id);
    expect(item.usage).toMatchObject({ tokens: 12_800, runs: 2, saved: { tokens: u2.saved.tokens } });
    const dash = (await as('GET', '/api/me/usage')).json();
    expect(dash.workflowTotals).toMatchObject({ count: 1, runs: 2, creation: { tokens: 12_800 }, saved: { tokens: u2.saved.tokens } });
    expect(dash.workflows[0]).toMatchObject({ id, usage: { runs: 2 } });
    expect(dash.workflowDesign.tokens).toBe(12_800);
    expect(dash.unpublished.tokens).toBe(0); // la conception d'un workflow n'est pas un essai abandonné
  });

  it("le facteur de l'administration s'applique à l'équivalent d'une exécution", async () => {
    const { as, id } = await setup();
    await waitForRun((await as('POST', `/api/workflows/${id}/runs`, { mode: 'real', confirm: true })).json().runId);
    const base = (await as('GET', `/api/workflows/${id}/usage`)).json().avoided.tokens;
    const asAdmin = await session('admin');
    const s = (await asAdmin('GET', '/api/admin/usage-settings')).json();
    expect(s.perRunFactor).toBe(1);
    await asAdmin('PUT', '/api/admin/usage-settings', { ...s, perRunFactor: 2 });
    expect((await as('GET', `/api/workflows/${id}/usage`)).json().avoided.tokens).toBe(base * 2);
    await asAdmin('PUT', '/api/admin/usage-settings', s);
  });
});
