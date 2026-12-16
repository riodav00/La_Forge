/** Catalogue et abonnements : le catalogue n'encombre plus « Mes outils » ; partages nommés inchangés. */
import { beforeAll, describe, expect, it } from 'vitest';
import { seedUsers, type User } from '../src/core/auth.ts';
import { getDb, one, run } from '../src/core/db.ts';
import { buildApp } from '../src/http/server.ts';
import { loadModules } from '../src/modules/registry.ts';

import { summarize } from '../src/checks/types.ts';

const REPORT = JSON.stringify(summarize([], 1, 1));
let alice: User;
let bob: User;

function insertTool(id: string, visibility: string, version = 1) {
  run(`INSERT INTO tools (id, owner_id, name, description, module_id, card_id, status, visibility, current_version) VALUES (?, ?, ?, 'desc', 'web-app', 'mini-app', 'published', ?, ?)`, [
    id,
    alice.id,
    `Outil ${id}`,
    visibility,
    version,
  ]);
  for (let v = 1; v <= version; v++)
    run(
      `INSERT INTO tool_versions (tool_id, version, content, sha256, mime_type, file_name, prompt, provider, model, skill_id, skill_version, policy_version, deps_version, report, created_by, doc)
       VALUES (?, ?, '<html></html>', 'x', 'text/html', 'o.html', '{}', 'mock', 'mock', 'html-app-generic', 0, 0, 0, ?, ?, ?)`,
      [id, v, REPORT, alice.id, v === 1 ? '# Doc' : null],
    );
}

async function as(username: string) {
  const app = await buildApp();
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: username } });
  const cookies = { forge_sid: login.cookies.find((c) => c.name === 'forge_sid')!.value };
  return (method: 'GET' | 'POST' | 'DELETE' | 'PATCH' | 'PUT', url: string, payload?: Record<string, unknown>) => app.inject({ method, url, cookies, ...(payload ? { payload } : {}) });
}

beforeAll(async () => {
  getDb();
  seedUsers();
  await loadModules();
  alice = one<User>("SELECT id, username, display_name, role, active FROM users WHERE username = 'alice'")!;
  bob = one<User>("SELECT id, username, display_name, role, active FROM users WHERE username = 'bob'")!;
  insertTool('t-cat', 'public');
  insertTool('t-nomme', 'shared');
  run('INSERT INTO tool_shares (tool_id, user_id) VALUES (?, ?)', ['t-nomme', bob.id]);
  insertTool('t-prive', 'private');
});

describe('catalogue et abonnements', () => {
  it("le catalogue n'arrive pas tout seul dans « Partagés avec moi » ; les partages nommés, si", async () => {
    const b = await as('bob');
    const ids = (await b('GET', '/api/tools?scope=shared')).json().map((t: { id: string }) => t.id);
    expect(ids).toContain('t-nomme');
    expect(ids).not.toContain('t-cat');
    const cat = (await b('GET', '/api/tools?scope=catalog')).json();
    expect(cat.map((t: { id: string }) => t.id)).toEqual(['t-cat']);
    expect(cat[0]).toMatchObject({ subscribed: false, subscribers: 0, hasDoc: true, mine: false, owner: alice.display_name });
    // Essayer sans s'abonner : l'outil s'ouvre.
    expect((await b('GET', '/api/tools/t-cat/open')).statusCode).toBe(200);
    expect((await b('POST', '/api/tools/t-prive/subscription')).statusCode).toBe(404);
    expect((await b('POST', '/api/tools/t-nomme/subscription')).statusCode).toBe(404);
    expect((await (await as('alice'))('POST', '/api/tools/t-cat/subscription')).statusCode).toBe(400);
  });

  it('abonnement, nouvelle version signalée jusqu’à l’ouverture, désabonnement', async () => {
    const b = await as('bob');
    expect((await b('POST', '/api/tools/t-cat/subscription')).statusCode).toBe(200);
    let subs = (await b('GET', '/api/tools?scope=subscriptions')).json();
    expect(subs).toHaveLength(1);
    expect(subs[0]).toMatchObject({ id: 't-cat', updated: false, seenVersion: 1 });
    expect((await b('GET', '/api/tools?scope=catalog')).json()[0]).toMatchObject({ subscribed: true, subscribers: 1 });

    run(
      `INSERT INTO tool_versions (tool_id, version, content, sha256, mime_type, file_name, prompt, provider, model, skill_id, skill_version, policy_version, deps_version, report, created_by)
       VALUES ('t-cat', 2, '<html></html>', 'y', 'text/html', 'o.html', '{}', 'mock', 'mock', 'html-app-generic', 0, 0, 0, ?, ?)`,
      [REPORT, alice.id],
    );
    run("UPDATE tools SET current_version = 2 WHERE id = 't-cat'");
    subs = (await b('GET', '/api/tools?scope=subscriptions')).json();
    expect(subs[0]).toMatchObject({ updated: true, seenVersion: 1 });
    expect((await b('GET', '/api/tools/t-cat')).json().subscription).toEqual({ seenVersion: 1 });
    await b('GET', '/api/tools/t-cat/open?version=1'); // ancienne version : la nouveauté reste à voir
    expect((await b('GET', '/api/tools?scope=subscriptions')).json()[0].updated).toBe(true);
    await b('GET', '/api/tools/t-cat/open');
    expect((await b('GET', '/api/tools?scope=subscriptions')).json()[0].updated).toBe(false);

    expect((await b('DELETE', '/api/tools/t-cat/subscription')).statusCode).toBe(200);
    expect((await b('GET', '/api/tools?scope=subscriptions')).json()).toEqual([]);
  });

  it('présentation de « Mes outils » enregistrée dans les préférences', async () => {
    const b = await as('bob');
    expect((await b('GET', '/api/me/layout')).json()).toEqual({ myTools: null });
    const layout = { origins: ['mine', 'subscriptions'], kinds: ['tools'], archived: true, view: 'list' };
    expect((await b('PUT', '/api/me/layout', { myTools: layout })).statusCode).toBe(200);
    expect((await b('GET', '/api/me/layout')).json()).toEqual({ myTools: layout });
    expect((await b('PUT', '/api/me/layout', { myTools: { ...layout, origins: [] } })).statusCode).toBe(400);
    expect((await (await as('alice'))('GET', '/api/me/layout')).json()).toEqual({ myTools: null });
  });

  it("retrait du catalogue (concepteur ou administrateur) : l'abonné perd l'accès et en est informé", async () => {
    const b = await as('bob');
    await b('POST', '/api/tools/t-cat/subscription');
    const admin = await as('admin');
    expect((await admin('PATCH', '/api/tools/t-cat', { visibility: 'private' })).statusCode).toBe(200);
    expect(one("SELECT 1 FROM audit_log WHERE action = 'tool.catalog.withdraw' AND target_id = 't-cat'")).toBeTruthy();
    const subs = (await b('GET', '/api/tools?scope=subscriptions')).json();
    expect(subs[0]).toMatchObject({ id: 't-cat', removed: true });
    expect((await b('GET', '/api/tools/t-cat/open')).statusCode).toBe(404);
    expect((await b('GET', '/api/tools?scope=catalog')).json()).toEqual([]);
    // L'abonné peut retirer la ligne, même sans accès.
    expect((await b('DELETE', '/api/tools/t-cat/subscription')).statusCode).toBe(200);
    expect((await b('GET', '/api/tools?scope=subscriptions')).json()).toEqual([]);
  });
});
