/** Rescan du catalogue : une règle durcie met en quarantaine, la réinitialisation restaure. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedUsers, type User } from '../src/core/auth.ts';
import { getDb, one } from '../src/core/db.ts';
import { currentDependencies, saveDependencies } from '../src/core/dependencies.ts';
import { currentPolicy, defaultPolicy, savePolicy } from '../src/core/policy.ts';
import { loadModules } from '../src/modules/registry.ts';
import { closeBrowser } from '../src/checks/runtime.ts';
import { rescanCatalog } from '../src/catalog/rescan.ts';
import { confirmPlan, createSession, pendingJob, publish } from '../src/pipeline/orchestrator.ts';
import { buildApp } from '../src/http/server.ts';
import { sample } from './helpers.ts';

let alice: User;
let admin: User;
let toolId: string;

beforeAll(async () => {
  getDb();
  seedUsers();
  await loadModules();
  const u = (name: string) => one<User>('SELECT id, username, display_name, role, active FROM users WHERE username = ?', [name])!;
  alice = u('alice');
  admin = u('admin');
  const id = createSession({
    user: alice,
    cardId: 'excel',
    description: 'Fusionne les fichiers en dédoublonnant les factures, puis inverse les colonnes B et C',
    files: [sample('factures_janvier.xlsx'), sample('factures_fevrier.xlsx')],
  });
  await pendingJob(id);
  confirmPlan(id, alice);
  await pendingJob(id);
  toolId = publish(id, alice, { name: 'Fusion factures', description: '', visibility: 'public', previewConfirmed: true });
});
afterAll(() => closeBrowser());

const status = () => one<{ status: string; status_reason: string | null }>('SELECT status, status_reason FROM tools WHERE id = ?', [toolId])!;

describe('rescan du catalogue', () => {
  it('un outil conforme reste publié', async () => {
    const r = await rescanCatalog(admin.id);
    expect(r.scanned).toBe(1);
    expect(r.quarantined).toHaveLength(0);
    expect(status().status).toBe('published');
  });

  it('durcir une règle met l\'outil en quarantaine, avec le motif', async () => {
    const policy = structuredClone(currentPolicy().content);
    policy.rules['js.size'] = { ...policy.rules['js.size'], severity: 'blocking', maxKb: 1 };
    savePolicy(policy, admin.id, 'Test : code limité à 1 Ko');
    const r = await rescanCatalog(admin.id);
    expect(r.quarantined.map((q) => q.id)).toEqual([toolId]);
    expect(status().status).toBe('quarantined');
    expect(status().status_reason).toMatch(/Taille du code/);
  });

  it('un outil en quarantaine n\'est plus accessible', async () => {
    const app = await buildApp();
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'bob', password: 'bob' } });
    const cookie = login.cookies.find((c) => c.name === 'forge_sid')!;
    const res = await app.inject({ url: `/api/tools/${toolId}/open`, cookies: { forge_sid: cookie.value } });
    expect(res.statusCode).toBe(404); // bob ne voit plus l'outil public : il n'est plus publié
    const own = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'alice', password: 'alice' } });
    const res2 = await app.inject({ url: `/api/tools/${toolId}/download`, cookies: { forge_sid: own.cookies.find((c) => c.name === 'forge_sid')!.value } });
    expect(res2.statusCode).toBe(423);
    expect(res2.json().error).toMatch(/quarantaine/);
  });

  it('revenir à la politique par défaut puis relancer le rescan restaure l\'outil', async () => {
    savePolicy(defaultPolicy(), admin.id, 'Réinitialisation');
    const r = await rescanCatalog(admin.id);
    expect(r.restored.map((x) => x.id)).toEqual([toolId]);
    expect(status().status).toBe('published');
  });

  it('révoquer une bibliothèque de la liste blanche met en quarantaine les outils qui l\'embarquent', async () => {
    const deps = structuredClone(currentDependencies().content);
    deps.dependencies.find((d) => d.name === 'xlsx')!.status = 'revoked';
    saveDependencies(deps, admin.id, 'Test : SheetJS révoqué');
    const r = await rescanCatalog(admin.id);
    expect(r.quarantined[0].reasons.join(' ')).toMatch(/révoquée/);
  });
});
