/**
 * Petit orchestrateur des workflows : expressions cron, planification (conditions, pause, retrait), lancements par
 * tour (heure fixe, arrivée de fichiers), garde-fous (exécution en cours, échecs de suite, interrupteur), jeton
 * d'appel externe et export Rundeck. Les tours sont joués à la main (tick), sans minuterie.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { seedUsers } from '../src/core/auth.ts';
import { getDb, one, run } from '../src/core/db.ts';
import { buildApp } from '../src/http/server.ts';
import { loadModules } from '../src/modules/registry.ts';
import { waitForRun } from '../src/workflows/runs.ts';
import { cronText, migrateSchedules, nextRun, parseCron, rundeckJob, tick } from '../src/workflows/schedule.ts';
import type { WorkflowRow } from '../src/workflows/store.ts';

const lit = (value: string | number | boolean | null) => ({ kind: 'literal' as const, value });
const ref = (path: string) => ({ kind: 'ref' as const, path });

const SIMPLE = {
  name: 'Bonjour planifié',
  trigger: { type: 'manual', inputs: [{ name: 'qui', label: 'Qui', type: 'string', required: false }] },
  steps: [{ id: 'dire', type: 'output', label: 'Message', value: ref('inputs.qui') }],
};

/** Échoue à chaque exécution : un calcul impossible. */
const FAILING = {
  name: 'Toujours en échec',
  steps: [
    { id: 'x', type: 'read_file', location: 'entree', path: lit('absent.csv') },
    { id: 'fin', type: 'output', label: 'Fin', value: lit(1) },
  ],
  locations: [{ id: 'entree', label: 'Entrée', access: 'read' }],
};

const FILES = {
  name: 'Traiter les arrivées',
  trigger: { type: 'manual', inputs: [{ name: 'fichiers', label: 'Fichiers', type: 'string', required: false }] },
  locations: [{ id: 'entree', label: 'Entrée', access: 'read' }],
  steps: [{ id: 'recu', type: 'output', label: 'Reçus', value: ref('inputs.fichiers') }],
};

let base: string;

async function session(username: string) {
  const app = await buildApp();
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: username } });
  const cookies = { forge_sid: login.cookies.find((c) => c.name === 'forge_sid')!.value };
  const call = (method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, payload?: unknown) =>
    app.inject({ method, url, cookies, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });
  return Object.assign(call, { app });
}
type Session = Awaited<ReturnType<typeof session>>;

/** Workflow créé, relié s'il a un emplacement, et simulé avec succès (condition pour planifier). */
async function ready(as: Session, plan: object, opts: { simulate?: boolean } = {}) {
  const { id } = (await as('POST', '/api/workflows', { plan })).json();
  if ((plan as { locations?: unknown[] }).locations?.length) expect((await as('PUT', `/api/workflows/${id}/bindings/entree`, { rootId: 'entree' })).statusCode).toBe(200);
  if (opts.simulate !== false) {
    const sim = (await as('POST', `/api/workflows/${id}/runs`, {})).json().runId;
    await waitForRun(sim);
  }
  return id as string;
}

const schedule = (id: string) => one<{ status: string; last_status: string | null; last_run_id: number | null; failures: number; skipped: number; pause_reason: string | null }>(
  'SELECT * FROM workflow_schedules WHERE workflow_id = ?',
  [id],
)!;
/** Rend l'échéance atteinte. */
const due = (id: string) => run("UPDATE workflow_schedules SET next_at = '2000-01-01T00:00:00.000Z' WHERE workflow_id = ?", [id]);
const lastRun = (id: string) => one<{ id: number; status: string; origin: string; mode: string; inputs: string }>('SELECT * FROM workflow_runs WHERE workflow_id = ? ORDER BY id DESC LIMIT 1', [id])!;

async function tickAndWait(id: string) {
  await tick();
  const r = schedule(id);
  if (r.last_run_id) await waitForRun(r.last_run_id);
}

let alice: Session;
let admin: Session;

beforeAll(async () => {
  getDb();
  seedUsers();
  migrateSchedules();
  await loadModules();
  alice = await session('alice');
  admin = await session('admin');
});
beforeEach(async () => {
  run('DELETE FROM workflow_schedules');
  run('DELETE FROM workflows');
  run('DELETE FROM file_roots');
  base = mkdtempSync(join(tmpdir(), 'forge-plan-'));
  mkdirSync(join(base, 'entree'));
  expect((await admin('POST', '/api/admin/file-roots', { id: 'entree', label: 'entree', path: join(base, 'entree'), access: 'read', openToAll: true })).statusCode).toBe(200);
});
afterAll(() => {
  run('DELETE FROM workflow_schedules');
  run('DELETE FROM workflows');
  run('DELETE FROM file_roots');
});

describe('expressions cron', () => {
  it('lit les 5 champs, refuse le reste', () => {
    expect(parseCron('*/15 8-18 * * 1-5')).toBeTruthy();
    for (const bad of ['* * * *', '60 * * * *', '* 24 * * *', 'a * * * *', '*/0 * * * *', '5-1 * * * *']) expect(() => parseCron(bad), bad).toThrow();
  });

  it('calcule la prochaine échéance (heure du serveur)', () => {
    const at = (s: string) => new Date(s);
    expect(nextRun('0 2 * * *', at('2026-03-10T10:00:00'))!.getTime()).toBe(at('2026-03-11T02:00:00').getTime());
    expect(nextRun('30 6 * * 1-5', at('2026-03-13T07:00:00'))!.getTime()).toBe(at('2026-03-16T06:30:00').getTime()); // vendredi → lundi
    expect(nextRun('0 9 1 * *', at('2026-03-10T10:00:00'))!.getTime()).toBe(at('2026-04-01T09:00:00').getTime());
    expect(nextRun('0 8 * * 7', at('2026-03-10T10:00:00'))!.getDay()).toBe(0); // 7 = dimanche
    expect(nextRun('0 0 31 2 *', at('2026-03-10T10:00:00'))).toBeNull();
  });

  it('se dit en français', () => {
    expect(cronText('0 2 * * *')).toBe('chaque jour à 2 h 00');
    expect(cronText('30 6 * * 1-5')).toMatch(/lundi au vendredi/);
    expect(cronText('*/15 * * * *')).toMatch(/15 minutes/);
  });
});

describe('planification', () => {
  it('exige un workflow simulé avec succès, et pas plus d’un lancement toutes les 5 minutes', async () => {
    const id = await ready(alice, SIMPLE, { simulate: false });
    const r = await alice('PUT', `/api/workflows/${id}/schedule`, { type: 'cron', cron: '0 2 * * *', inputs: {} });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toMatch(/simulation de la version 1/);
    await waitForRun((await alice('POST', `/api/workflows/${id}/runs`, {})).json().runId);
    expect((await alice('PUT', `/api/workflows/${id}/schedule`, { type: 'cron', cron: '* * * * *', inputs: {} })).json().error).toMatch(/5 minutes/);
    expect((await alice('PUT', `/api/workflows/${id}/schedule`, { type: 'cron', cron: '0 2 * * *', inputs: { inconnu: 'x' } })).json().error).toMatch(/inconnue/);
    const ok = (await alice('PUT', `/api/workflows/${id}/schedule`, { type: 'cron', cron: '0 2 * * *', inputs: { qui: 'Alice' } })).json();
    expect(ok.schedule).toMatchObject({ status: 'active', text: 'chaque jour à 2 h 00' });
    expect(new Date(ok.schedule.nextAt).getHours()).toBe(2);
    // Un autre agent ne planifie pas le workflow d'Alice.
    const bob = await session('bob');
    expect((await bob('PUT', `/api/workflows/${id}/schedule`, { type: 'cron', cron: '0 3 * * *', inputs: {} })).statusCode).toBeGreaterThanOrEqual(403);
  });

  it('lance à l’échéance, en réel, avec les valeurs prévues, et note l’origine', async () => {
    const id = await ready(alice, SIMPLE);
    await alice('PUT', `/api/workflows/${id}/schedule`, { type: 'cron', cron: '0 2 * * *', inputs: { qui: 'Alice' } });
    await tick();
    expect(schedule(id).last_run_id).toBeNull(); // pas encore l'heure
    due(id);
    await tickAndWait(id);
    const r = lastRun(id);
    expect(r).toMatchObject({ mode: 'real', origin: 'schedule', status: 'success' });
    expect(JSON.parse(r.inputs)).toEqual({ qui: 'Alice' });
    await tick(); // issue relevée
    expect(schedule(id)).toMatchObject({ last_status: 'success', failures: 0 });
    const runs = (await alice('GET', `/api/workflows/${id}/runs`)).json().runs;
    expect(runs[0].origin).toBe('schedule');
  });

  it('saute un lancement si une exécution du workflow est en cours', async () => {
    const id = await ready(alice, SIMPLE);
    await alice('PUT', `/api/workflows/${id}/schedule`, { type: 'cron', cron: '0 2 * * *', inputs: {} });
    const busy = (await alice('POST', `/api/workflows/${id}/runs`, {})).json().runId;
    due(id);
    await tick();
    expect(schedule(id)).toMatchObject({ last_status: 'skipped', skipped: 1 });
    await waitForRun(busy);
  });

  it('se met en pause après 3 échecs de suite, et le signale au propriétaire', async () => {
    writeFileSync(join(base, 'entree', 'absent.csv'), 'a');
    const id = await ready(alice, FAILING);
    const sim = lastRun(id);
    expect(sim.status).toBe('success');
    await alice('PUT', `/api/workflows/${id}/schedule`, { type: 'cron', cron: '0 2 * * *', inputs: {} });
    // Le fichier disparaît : chaque exécution échoue désormais.
    run("UPDATE file_roots SET path = ? WHERE id = 'entree'", [join(base, 'vide')]);
    mkdirSync(join(base, 'vide'));
    for (let k = 0; k < 3; k++) {
      due(id);
      await tickAndWait(id);
    }
    await tick();
    expect(schedule(id)).toMatchObject({ status: 'paused', failures: 3 });
    expect(schedule(id).pause_reason).toMatch(/3 échecs de suite/);
    due(id);
    await tick();
    expect(one<{ n: number }>("SELECT COUNT(*) AS n FROM workflow_runs WHERE workflow_id = ? AND origin = 'schedule'", [id])!.n).toBe(3);
    const alerts = (await alice('GET', '/api/workflows/schedule-alerts')).json().alerts;
    expect(alerts[0]).toMatchObject({ workflowId: id, paused: expect.stringMatching(/échecs/) });
    // Reprise par le propriétaire : compteur remis à zéro.
    run("UPDATE file_roots SET path = ? WHERE id = 'entree'", [join(base, 'entree')]);
    const resumed = (await alice('PUT', `/api/workflows/${id}/schedule/status`, { status: 'active' })).json();
    expect(resumed.schedule).toMatchObject({ status: 'active', failures: 0 });
  });

  it('se met en pause si la version en vigueur n’a pas été simulée', async () => {
    const id = await ready(alice, SIMPLE);
    await alice('PUT', `/api/workflows/${id}/schedule`, { type: 'cron', cron: '0 2 * * *', inputs: {} });
    const plan = { ...SIMPLE, name: 'Bonjour modifié' };
    expect((await alice('PUT', `/api/workflows/${id}`, { plan, baseVersion: 1 })).statusCode).toBe(200);
    due(id);
    await tick();
    expect(schedule(id).status).toBe('paused');
    expect(schedule(id).pause_reason).toMatch(/simulation de la version 2/);
    expect(one('SELECT id FROM workflow_runs WHERE workflow_id = ? AND origin <> ?', [id, 'manual'])).toBeUndefined();
  });

  it('l’interrupteur de l’administration coupe les lancements automatiques', async () => {
    const id = await ready(alice, SIMPLE);
    await alice('PUT', `/api/workflows/${id}/schedule`, { type: 'cron', cron: '0 2 * * *', inputs: {} });
    const s = (await admin('GET', '/api/admin/workflow-settings')).json().settings;
    expect((await admin('PUT', '/api/admin/workflow-settings', { settings: { ...s, scheduling: { enabled: false, maxConcurrent: 2 } } })).statusCode).toBe(200);
    try {
      due(id);
      await tick();
      expect(schedule(id).last_run_id).toBeNull();
      expect((await alice('POST', `/api/workflows/${id}/schedule/run-now`)).statusCode).toBe(503);
    } finally {
      await admin('PUT', '/api/admin/workflow-settings', { settings: { ...s, scheduling: { enabled: true, maxConcurrent: 2 } } });
    }
    const list = (await admin('GET', '/api/admin/workflow-schedules')).json().schedules;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ workflowId: id, owner: expect.any(String) });
    expect((await alice('GET', '/api/admin/workflow-schedules')).statusCode).toBe(403);
  });

  it('« Lancer maintenant » lance tout de suite et note le lancement', async () => {
    const id = await ready(alice, SIMPLE);
    await alice('PUT', `/api/workflows/${id}/schedule`, { type: 'cron', cron: '0 2 * * *', inputs: { qui: 'Zoé' } });
    const r = (await alice('POST', `/api/workflows/${id}/schedule/run-now`)).json();
    await waitForRun(r.runId);
    expect(lastRun(id)).toMatchObject({ id: r.runId, origin: 'schedule', mode: 'real' });
    expect(schedule(id).last_run_id).toBe(r.runId);
  });
});

describe('arrivée de fichiers', () => {
  it('ignore les fichiers présents à l’activation, puis lance avec la liste des nouveaux', async () => {
    writeFileSync(join(base, 'entree', 'ancien.pdf'), 'a');
    const id = await ready(alice, FILES);
    const saved = await alice('PUT', `/api/workflows/${id}/schedule`, { type: 'files', location: 'entree', pattern: '*.pdf', everyMinutes: 5, inputs: {} });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().schedule.text).toMatch(/arrivée de fichiers « \*\.pdf » dans « Entrée »/);
    await tick(); // premier regard : mémorise ancien.pdf
    expect(schedule(id).last_run_id).toBeNull();
    writeFileSync(join(base, 'entree', 'nouveau.pdf'), 'b');
    writeFileSync(join(base, 'entree', 'autre.txt'), 'c');
    due(id);
    await tickAndWait(id);
    const r = lastRun(id);
    expect(r.origin).toBe('files');
    expect(JSON.parse(r.inputs).fichiers).toBe('nouveau.pdf');
    // Rien de neuf : pas de lancement.
    due(id);
    await tick();
    expect(lastRun(id).id).toBe(r.id);
  });

  it('exige une valeur « fichiers » et un emplacement lisible', async () => {
    const id = await ready(alice, { ...FILES, trigger: { type: 'manual', inputs: [] } });
    expect((await alice('PUT', `/api/workflows/${id}/schedule`, { type: 'files', location: 'entree', inputs: {} })).json().error).toMatch(/« fichiers »/);
    expect((await alice('PUT', `/api/workflows/${id}/schedule`, { type: 'files', location: 'ailleurs', inputs: {} })).json().error).toMatch(/absent/);
  });
});

describe('déclenchement externe (Rundeck)', () => {
  it('jeton montré une fois, vérifié, révocable ; suivi de l’exécution par le même jeton', async () => {
    const id = await ready(alice, SIMPLE);
    const { token } = (await alice('POST', `/api/workflows/${id}/trigger-token`)).json();
    expect(token).toMatch(/^fwt_[\w-]{32}$/);
    expect(JSON.stringify((await alice('GET', `/api/workflows/${id}/schedule`)).json())).not.toContain(token);
    // Pas de session : le jeton seul ouvre la route.
    const call = (t: string | null, payload: object = {}) =>
      alice.app.inject({ method: 'POST', url: `/api/workflows/${id}/trigger`, headers: t ? { authorization: `Bearer ${t}` } : {}, payload });
    expect((await call(null)).statusCode).toBe(401);
    expect((await call('fwt_faux')).statusCode).toBe(401);
    const res = await call(token, { inputs: { qui: 'Rundeck' } });
    expect(res.statusCode).toBe(202);
    const runId = res.json().runId;
    await waitForRun(runId);
    expect(lastRun(id)).toMatchObject({ origin: 'api', mode: 'real', status: 'success' });
    const status = await alice.app.inject({ method: 'GET', url: `/api/workflows/${id}/trigger/${runId}`, headers: { authorization: `Bearer ${token}` } });
    expect(status.json()).toMatchObject({ runId, status: 'success' });
    expect(status.json().outputs).toBeUndefined();
    // Jeton d'un autre workflow : refusé.
    const other = await ready(alice, { ...SIMPLE, name: 'Autre' });
    expect((await alice.app.inject({ method: 'POST', url: `/api/workflows/${other}/trigger`, headers: { authorization: `Bearer ${token}` }, payload: {} })).statusCode).toBe(401);
    // Le jeton n'apporte pas de planification interne : le tour n'y touche pas.
    await tick();
    expect(lastRun(id).id).toBe(runId);
    // Révocation.
    await alice('DELETE', `/api/workflows/${id}/trigger-token`);
    expect((await call(token)).statusCode).toBe(401);
    expect((await alice('GET', `/api/workflows/${id}/schedule`)).json().schedule).toBeNull();
  });

  it('le jeton survit au retrait de la planification interne', async () => {
    const id = await ready(alice, SIMPLE);
    await alice('PUT', `/api/workflows/${id}/schedule`, { type: 'cron', cron: '0 2 * * *', inputs: {} });
    const { token } = (await alice('POST', `/api/workflows/${id}/trigger-token`)).json();
    await alice('DELETE', `/api/workflows/${id}/schedule`);
    const v = (await alice('GET', `/api/workflows/${id}/schedule`)).json().schedule;
    expect(v.definition).toEqual({ type: 'external' });
    expect(v.token).not.toBeNull();
    const res = await alice.app.inject({ method: 'POST', url: `/api/workflows/${id}/trigger`, headers: { authorization: `Bearer ${token}` }, payload: {} });
    expect(res.statusCode).toBe(202);
    await waitForRun(res.json().runId);
  });

  it('exporte un job Rundeck qui reprend la planification', async () => {
    const id = await ready(alice, SIMPLE);
    await alice('PUT', `/api/workflows/${id}/schedule`, { type: 'cron', cron: '30 6 * * 1-5', inputs: { qui: "l'équipe" } });
    const r = await alice('GET', `/api/workflows/${id}/rundeck`);
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-disposition']).toContain('.rundeck.yaml');
    const y = r.body;
    expect(y).toContain('crontab: "0 30 6 ? * 2-6 *"');
    expect(y).toContain(`/api/workflows/${id}/trigger`);
    expect(y).toContain('scheduleEnabled: true');
    expect(y).toContain('secure: true');
    expect(y).not.toContain('fwt_');
    const w = one<WorkflowRow>('SELECT * FROM workflows WHERE id = ?', [id])!;
    expect(rundeckJob(w, 'https://forge.exemple.test/')).toContain('https://forge.exemple.test/api/workflows/');
  });
});
