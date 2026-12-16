/**
 * Erreurs des outils : signalement (outil publié, essai), masquage des données personnelles, regroupement, débit,
 * résumé pour le concepteur, « Tenter une correction » et diagnostic joint à la demande faite à l'IA.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedUsers, type User } from '../src/core/auth.ts';
import { getDb, one, run } from '../src/core/db.ts';
import { diagnosticsFor, explainError, purgeToolErrors, redact } from '../src/core/toolErrors.ts';
import { loadModules } from '../src/modules/registry.ts';
import { closeBrowser } from '../src/checks/runtime.ts';
import { answerQuestions, confirmPlan, createSession, pendingJob, publish, sessionView } from '../src/pipeline/orchestrator.ts';
import { buildApp } from '../src/http/server.ts';
import { sample } from './helpers.ts';

let alice: User;
let toolId: string;
/** Ligne du code de l'outil lui-même (hors scripts de la plateforme) dans le document servi. */
let L: number;
let app: Awaited<ReturnType<typeof buildApp>>;
const cookies: Record<string, { forge_sid: string }> = {};

beforeAll(async () => {
  getDb();
  seedUsers();
  await loadModules();
  alice = one<User>('SELECT id, username, display_name, role, active FROM users WHERE username = ?', ['alice'])!;
  const id = createSession({ user: alice, cardId: 'excel', description: 'Fusionne les fichiers en dédoublonnant les factures', files: [sample('factures_janvier.xlsx'), sample('factures_fevrier.xlsx')] });
  await pendingJob(id);
  confirmPlan(id, alice);
  await pendingJob(id);
  toolId = publish(id, alice, { name: 'Fusion factures', description: '', visibility: 'public', previewConfirmed: true });
  const content = one<{ content: string }>('SELECT content FROM tool_versions WHERE tool_id = ?', [toolId])!.content;
  // Première ligne du script propre à l'outil (le dernier <script> sans attribut de la plateforme).
  const lines = content.split('\n');
  L = lines.findLastIndex((l) => /<script>\s*$/.test(l)) + 2;
  expect(L).toBeGreaterThan(1);
  app = await buildApp();
  for (const name of ['alice', 'bob', 'admin']) {
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: name, password: name } });
    cookies[name] = { forge_sid: login.cookies.find((c) => c.name === 'forge_sid')!.value };
  }
});
afterAll(() => closeBrowser());

const report = (who: string, error: Record<string, unknown>, version?: number) =>
  app.inject({ method: 'POST', url: `/api/tools/${toolId}/errors`, cookies: cookies[who], payload: { version, error } });

describe('erreurs des outils', () => {
  it('masque les adresses e-mail et les longs numéros ; explique en langage courant', () => {
    expect(redact('Échec pour jean.dupont@exemple.fr, SIRET 123 456 789 00012')).toBe('Échec pour [e-mail], SIRET [numéro]');
    expect(explainError('error', "TypeError: Cannot read properties of null (reading 'addEventListener')")).toMatch(/élément de la page/);
    expect(explainError('error', 'ReferenceError: total is not defined')).toMatch(/n'existe pas dans son programme/);
    expect(explainError('rejection', 'Unexpected token < in JSON at position 0')).toMatch(/donnée/);
    expect(explainError('rejection', "Le service « Annuaire » n'a pas répondu à temps.")).toMatch(/la Forge n'a pas pu répondre.*Annuaire/);
  });

  it('toute personne qui ouvre l’outil signale ; les doublons sont regroupés ; le concepteur voit le résumé', async () => {
    const err = { kind: 'error', message: "TypeError: Cannot read properties of null (reading 'value') pour marc@ex.fr", line: L, column: 7, action: 'Clic sur « Fusionner »' };
    const r1 = await report('bob', err);
    expect(r1.statusCode).toBe(200);
    expect(r1.json()).toMatchObject({ recorded: true, canFix: false });
    expect(r1.json().plain).toMatch(/élément de la page/);
    await report('bob', err);
    await report('alice', err);
    await report('alice', { kind: 'console', message: 'Échec du calcul', line: 0, action: '' });
    const rows = one<{ n: number }>('SELECT COUNT(*) AS n FROM tool_errors WHERE tool_id = ?', [toolId])!.n;
    expect(rows).toBe(3); // bob (2 fois, regroupées), alice, alice console
    expect(one<{ m: string }>('SELECT message AS m FROM tool_errors WHERE tool_id = ? LIMIT 1', [toolId])!.m).toContain('[e-mail]');

    const other = await app.inject({ url: `/api/tools/${toolId}/errors`, cookies: cookies.bob });
    expect(other.statusCode).toBe(403);
    const s = (await app.inject({ url: `/api/tools/${toolId}/errors`, cookies: cookies.alice })).json();
    expect(s.total).toBe(4);
    expect(s.people).toBe(2);
    expect(s.canFix).toBe(true);
    const g = s.groups.find((x: { line: number }) => x.line === L);
    expect(g).toMatchObject({ count: 3, people: 2, action: 'Clic sur « Fusionner »' });
    expect(g.plain).toMatch(/élément de la page/);
    // Page de l'outil : le compteur n'est donné qu'au concepteur.
    expect((await app.inject({ url: `/api/tools/${toolId}`, cookies: cookies.alice })).json().errors).toEqual({ total: 4, people: 2 });
    expect((await app.inject({ url: `/api/tools/${toolId}`, cookies: cookies.bob })).json().errors).toBeUndefined();
    const mine = (await app.inject({ url: '/api/tools?scope=mine', cookies: cookies.alice })).json();
    expect(mine.find((t: { id: string }) => t.id === toolId).errors).toBe(4);
  });

  it('refuse un signalement mal formé et limite le débit par personne', async () => {
    expect((await report('admin', { kind: 'autre', message: 'x' })).statusCode).toBe(400);
    for (let i = 0; i < 30; i++) await report('admin', { kind: 'error', message: `Erreur différente ${'x'.repeat(i)}`, line: i });
    const over = await report('admin', { kind: 'error', message: 'Une de trop', line: 999 });
    expect(over.json().recorded).toBe(false);
    run('DELETE FROM tool_errors WHERE user_id = (SELECT id FROM users WHERE username = ?)', ['admin']);
  });

  it('le diagnostic joint la ligne en cause, les services en échec et les échanges précédents', () => {
    run(
      `INSERT INTO connector_calls (at, tool_id, user_id, connector, operation, ok, http_status, error, duration_ms)
       VALUES (datetime('now'), ?, ?, 'annuaire', 'rechercher', 0, 503, 'Service indisponible pour 0612345678', 12)`,
      [toolId, alice.id],
    );
    const sid = createSession({ user: alice, cardId: 'excel', description: 'Le bouton Fusionner ne fait rien', files: [], baseToolId: toolId, mode: 'version' });
    const d = diagnosticsFor({ id: sid, base_attempt_id: null, base_tool_id: toolId });
    expect(d).toMatch(/^<diagnostic>/);
    expect(d).toMatch(/Cannot read properties of null/);
    expect(d).toMatch(/action : Clic sur « Fusionner »/);
    expect(d).toContain(`ligne ${L} du document servi`);
    expect(d).toMatch(new RegExp(`> ${L} \\| \\S`));
    expect(d).not.toMatch(/script de la plateforme/);
    expect(d).toMatch(/annuaire\.rechercher : HTTP 503/);
    expect(d).not.toMatch(/0612345678/);
    expect(d.match(/<\/diagnostic>/g)).toHaveLength(1);
  });

  it('« Tenter une correction » : réservé au concepteur, ouvre une nouvelle version avec une demande en langage courant', async () => {
    const bob = await app.inject({ method: 'POST', url: `/api/tools/${toolId}/fix-errors`, cookies: cookies.bob, payload: {} });
    expect(bob.statusCode).toBe(403);
    const r = await app.inject({ method: 'POST', url: `/api/tools/${toolId}/fix-errors`, cookies: cookies.alice, payload: {} });
    expect(r.statusCode).toBe(200);
    const s = one<{ mode: string; base_tool_id: string; description: string }>('SELECT mode, base_tool_id, description FROM gen_sessions WHERE id = ?', [r.json().id])!;
    expect(s).toMatchObject({ mode: 'version', base_tool_id: toolId });
    expect(s.description).toMatch(/Clic sur « Fusionner » : l'outil cherche un élément de la page/);
    expect(s.description).not.toMatch(/TypeError/);
  });

  it('essai : signalé par l’auteur de la demande seulement ; purge après 30 jours', async () => {
    const sid = createSession({ user: alice, cardId: 'excel', description: 'Un autre outil de fusion', files: [] });
    const err = { error: { kind: 'error', message: 'ReferenceError: x is not defined', line: 3 } };
    expect((await app.inject({ method: 'POST', url: `/api/sessions/${sid}/errors`, cookies: cookies.bob, payload: err })).statusCode).toBe(404);
    const ok = await app.inject({ method: 'POST', url: `/api/sessions/${sid}/errors`, cookies: cookies.alice, payload: err });
    expect(ok.json().plain).toMatch(/oubli/);
    run("UPDATE tool_errors SET last_at = datetime('now', '-31 days') WHERE session_id = ?", [sid]);
    expect(purgeToolErrors()).toBeGreaterThanOrEqual(1);
    expect(one('SELECT 1 FROM tool_errors WHERE session_id = ?', [sid])).toBeUndefined();
  });

  it("une modification rendue à l'identique par l'IA est refusée, puis refaite", async () => {
    const sid = createSession({ user: alice, cardId: 'excel', description: 'Ajoute un titre [[mock:unchanged]]', files: [], baseToolId: toolId, mode: 'version' });
    await pendingJob(sid);
    let v = sessionView(sid, alice, true, () => "");
    if (v.status === 'questions') {
      answerQuestions(sid, alice, Object.fromEntries((v.questions ?? []).map((q: { id: string }) => [q.id, 'Comme vous voulez'])));
      await pendingJob(sid);
      v = sessionView(sid, alice, true, () => "");
    }
    expect(v.status).toBe('plan');
    confirmPlan(sid, alice);
    await pendingJob(sid);
    v = sessionView(sid, alice, true, () => "");
    expect(v.status).toBe('ready');
    const log = (v.messages.find((m) => m.kind === 'result')!.data!.log as { label: string; state: string }[]).map((st) => `${st.label}:${st.state}`);
    expect(log).toContain('Vérification que le code a bien changé:failed');
    expect(v.attempts.length).toBeGreaterThan(1);
  });
});
