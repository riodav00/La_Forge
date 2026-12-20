/** Espaces de stockage des outils : portée, droits, concurrence, quotas, chiffrement, purge. */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedUsers, type User } from '../src/core/auth.ts';
import { platformCapabilities, savePlatformCapabilities, type Capabilities, type CapabilityKind } from '../src/core/capabilities.ts';
import { getDb, one, run } from '../src/core/db.ts';
import { currentDependencies, sha256 } from '../src/core/dependencies.ts';
import { currentPolicy, resolveRules } from '../src/core/policy.ts';
import { runHtmlChecks } from '../src/checks/index.ts';
import { closeBrowser } from '../src/checks/runtime.ts';
import { buildApp } from '../src/http/server.ts';
import { loadModules } from '../src/modules/registry.ts';
import { packageHtml } from '../src/packaging/html.ts';
import { deleteTool } from '../src/pipeline/orchestrator.ts';
import { cleanupToolStorage, storageDir } from '../src/storage/stores.ts';
import { acceptedSdkVersion } from '../src/core/sdk.ts';
import { usableCapabilities } from '../src/http/contextRoutes.ts';
import type { ToolRow } from '../src/catalog/access.ts';
import { WEB_APP_MANDATORY } from './helpers.ts';
import { execute, type EngineLimits, type Host } from '../src/workflows/engine.ts';
import { PlanSchema } from '../src/workflows/plan.ts';
import { ServerStoreHost } from '../src/workflows/toolStores.ts';
import { verifyPlan } from '../src/workflows/verify.ts';

const CAPS: Capabilities = {
  slots: [],
  settings: false,
  connectors: [],
  stores: [
    { id: 'parametrage', type: 'data', scope: 'shared', edit: 'owner', label: 'Paramétrage', required: true },
    { id: 'equipe', type: 'data', scope: 'shared', edit: 'users', label: 'Liste de l’équipe' },
    { id: 'clients', type: 'data', scope: 'user', label: 'Mes clients', personal: true },
    { id: 'documentation', type: 'files', scope: 'shared', edit: 'owner', label: 'Documentation', accept: ['.pdf', '.txt'] },
    { id: 'pieces', type: 'files', scope: 'user', label: 'Mes pièces' },
  ],
};

const doc = (script: string) => `<!doctype html><html lang="fr"><head><title>Outil</title></head><body><button id="b">Go</button><script>\n${script}\n</script></body></html>`;
const pack = (source: string, caps?: Capabilities) => packageHtml(source, [], currentPolicy().content, 'test', caps);

let alice: User;
const TOOL = 't-espaces';
const base = `/api/tools/${TOOL}/stores`;

async function session(username: string) {
  const app = await buildApp();
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: username } });
  const cookies = { forge_sid: login.cookies.find((c) => c.name === 'forge_sid')!.value };
  const call = (method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, payload?: unknown) =>
    app.inject({ method, url, cookies, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });
  const upload = (url: string, name: string, content: string | Buffer, type = 'application/octet-stream') => {
    const boundary = '----forge' + Math.random().toString(16).slice(2);
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`),
      Buffer.isBuffer(content) ? content : Buffer.from(content),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    return app.inject({ method: 'POST', url, cookies, payload: body, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } });
  };
  return { call, upload };
}

function insertTool(id: string, content: string) {
  run(`INSERT INTO tools (id, owner_id, name, description, module_id, card_id, status, visibility, current_version) VALUES (?, ?, ?, '', 'web-app', 'app', 'published', 'public', 1)`, [
    id,
    alice.id,
    'Outil à espaces',
  ]);
  run(
    `INSERT INTO tool_versions (tool_id, version, content, sha256, mime_type, file_name, prompt, provider, model, skill_id, skill_version, policy_version, deps_version, report, created_by)
     VALUES (?, 1, ?, ?, 'text/html', 'outil.html', '{}', 'mock', 'mock', 'html-app', 0, 0, 0, '{}', ?)`,
    [id, content, sha256(content), alice.id],
  );
}

beforeAll(async () => {
  getDb();
  seedUsers();
  await loadModules();
  alice = one<User>('SELECT id, username, display_name, role, active FROM users WHERE username = ?', ['alice'])!;
  insertTool(TOOL, pack(doc("document.getElementById('b').onclick = async () => { await forge.data('clients').list(); };"), CAPS));
  savePlatformCapabilities({ ...platformCapabilities(), storage: true });
});
afterAll(() => closeBrowser());

describe('espaces de stockage', () => {
  it('coupés par l’administration : refusés', async () => {
    savePlatformCapabilities({ ...platformCapabilities(), storage: false });
    const { call } = await session('alice');
    const r = await call('GET', `${base}/clients/records`);
    expect(r.statusCode).toBe(403);
    expect(r.json().code).toBe('disabled');
    savePlatformCapabilities({ ...platformCapabilities(), storage: true });
  });

  it('portée : chacun ses données personnelles, un seul espace commun', async () => {
    const a = await session('alice');
    const b = await session('bob');
    expect((await a.call('PUT', `${base}/clients/records/c1`, { data: { id: 'c1', nom: 'Dupont', ville: 'Nantes' } })).json()).toEqual({ id: 'c1', version: 1 });
    expect((await b.call('PUT', `${base}/clients/records/c1`, { data: { id: 'c1', nom: 'Martin', ville: 'Lyon' } })).statusCode).toBe(200);
    expect((await a.call('GET', `${base}/clients/records/c1`)).json().record.data.nom).toBe('Dupont');
    expect((await b.call('GET', `${base}/clients/records/c1`)).json().record.data.nom).toBe('Martin');
    // Filtre d'égalité sur les champs de premier niveau.
    await a.call('POST', `${base}/clients/records`, { data: { nom: 'Durand', ville: 'Lyon' } });
    const lyon = (await a.call('GET', `${base}/clients/records?where=${encodeURIComponent(JSON.stringify({ ville: 'Lyon' }))}`)).json();
    expect(lyon.total).toBe(1);
    expect(lyon.items[0].data.nom).toBe('Durand');
    // Espace commun modifiable par tous : bob écrit, alice lit.
    expect((await b.call('PUT', `${base}/equipe/records/bob`, { data: { nom: 'Bob' } })).statusCode).toBe(200);
    expect((await a.call('GET', `${base}/equipe/records`)).json().items.map((r: { id: string }) => r.id)).toEqual(['bob']);
  });

  it('espace commun réservé au concepteur : lecture pour tous, écriture refusée aux autres', async () => {
    const a = await session('alice');
    const b = await session('bob');
    const before = (await b.call('GET', base)).json().stores.find((s: { id: string }) => s.id === 'parametrage');
    expect(before).toMatchObject({ canWrite: false, pending: true });
    const refused = await b.call('PUT', `${base}/parametrage/records/config`, { data: { taux: 20 } });
    expect(refused.statusCode).toBe(403);
    expect(refused.json().code).toBe('read_only');
    expect((await a.call('PUT', `${base}/parametrage/records/config`, { data: { taux: 20 } })).statusCode).toBe(200);
    expect((await b.call('GET', `${base}/parametrage/records/config`)).json().record).toMatchObject({ data: { taux: 20 }, version: 1, updatedBy: alice.display_name });
    expect((await b.call('GET', base)).json().stores.find((s: { id: string }) => s.id === 'parametrage').pending).toBe(false);
    // Écriture tracée (jamais le contenu).
    const trace = one<{ details: string }>("SELECT details FROM audit_log WHERE action = 'tool.store.create' AND target_id = ? ORDER BY id DESC", [TOOL]);
    expect(JSON.parse(trace!.details)).toEqual({ store: 'parametrage', target: 'config' });
  });

  it('modification concurrente refusée au lieu d’écraser', async () => {
    const a = await session('alice');
    await a.call('PUT', `${base}/equipe/records/x`, { data: { v: 1 } });
    expect((await a.call('PUT', `${base}/equipe/records/x`, { data: { v: 2 }, expectedVersion: 1 })).json()).toEqual({ id: 'x', version: 2 });
    const late = await a.call('PUT', `${base}/equipe/records/x`, { data: { v: 3 }, expectedVersion: 1 });
    expect(late.statusCode).toBe(409);
    expect(late.json().code).toBe('conflict');
  });

  it('enregistrement groupé (SDK 5) : putMany, replaceAll, tout ou rien, droits et limite de lot', async () => {
    const a = await session('alice');
    const b = await session('bob');
    const batch = `${base}/equipe/records/batch`;
    const liste = Array.from({ length: 350 }, (_, i) => ({ id: `t${i}`, data: { id: `t${i}`, nom: `Tâche ${i}` } }));
    const r = await a.call('POST', batch, { records: liste });
    expect(r.statusCode).toBe(200);
    expect(r.json().count).toBe(350);
    expect((await a.call('GET', `${base}/equipe/records?limit=1000`)).json().total).toBeGreaterThanOrEqual(350);
    // Remplacement : l'espace ne contient plus que la nouvelle liste.
    const rep = await a.call('POST', batch, { records: [{ id: 'n1', data: { nom: 'Nouvelle' } }, { data: { nom: 'Sans identifiant' } }], replace: true });
    expect(rep.json().count).toBe(2);
    const after = (await a.call('GET', `${base}/equipe/records`)).json();
    expect(after.total).toBe(2);
    expect(after.items.map((x: { data: { nom: string } }) => x.data.nom)).toEqual(['Nouvelle', 'Sans identifiant']);
    // Tout ou rien : un identifiant invalide annule tout le lot, y compris le vidage.
    const bad = await a.call('POST', batch, { records: [{ id: 'ok', data: { v: 1 } }, { id: 'mauvais id!', data: { v: 2 } }], replace: true });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatch(/Élément n° 2.*Rien n'a été enregistré/);
    expect((await a.call('GET', `${base}/equipe/records`)).json().total).toBe(2);
    // Une version attendue dépassée refuse le lot.
    const late = await a.call('POST', batch, { records: [{ id: 'n1', data: { nom: 'x' }, expectedVersion: 7 }] });
    expect(late.statusCode).toBe(409);
    // Mêmes droits que put : espace commun réservé au concepteur.
    const refused = await b.call('POST', `${base}/parametrage/records/batch`, { records: [{ id: 'config', data: { taux: 1 } }], replace: true });
    expect(refused.statusCode).toBe(403);
    expect((await b.call('GET', `${base}/parametrage/records/config`)).json().record.data).toEqual({ taux: 20 });
    // Limite de lot ; espace commun tracé une seule fois pour le lot.
    expect((await a.call('POST', batch, { records: Array.from({ length: 1001 }, () => ({ data: {} })) })).statusCode).toBe(400);
    const trace = one<{ details: string }>("SELECT details FROM audit_log WHERE action = 'tool.store.replace' AND target_id = ? ORDER BY id DESC", [TOOL]);
    expect(JSON.parse(trace!.details)).toMatchObject({ store: 'equipe', count: 2 });
    // Le nombre maximal d'éléments s'applique au lot.
    savePlatformCapabilities({ ...platformCapabilities(), storageMaxRecords: 3 });
    const full = await a.call('POST', batch, { records: Array.from({ length: 4 }, (_, i) => ({ id: `q${i}`, data: {} })), replace: true });
    expect(full.statusCode).toBe(413);
    savePlatformCapabilities({ ...platformCapabilities(), storageMaxRecords: 10000 });
    expect((await a.call('GET', `${base}/equipe/records`)).json().total).toBe(2);
  });

  it('ancienne version demandée par le navigateur : jamais plus que la version actuelle (sauf concepteur)', async () => {
    const T = 't-versions';
    const v1: Capabilities = {
      slots: [],
      settings: false,
      connectors: ['annuaire.rechercher', 'annuaire.supprimer'],
      stores: [
        { id: 'notes', type: 'data', scope: 'shared', edit: 'users', label: 'Notes' },
        { id: 'retire', type: 'data', scope: 'shared', edit: 'users', label: 'Espace retiré' },
      ],
    };
    const v2: Capabilities = { slots: [], settings: false, connectors: ['annuaire.rechercher'], stores: [{ id: 'notes', type: 'data', scope: 'shared', edit: 'owner', label: 'Notes' }] };
    insertTool(T, pack(doc("forge.data('notes').list(); forge.data('retire').list();"), v1));
    const c2 = pack(doc("forge.data('notes').list();"), v2);
    run(
      `INSERT INTO tool_versions (tool_id, version, content, sha256, mime_type, file_name, prompt, provider, model, skill_id, skill_version, policy_version, deps_version, report, created_by)
       VALUES (?, 2, ?, ?, 'text/html', 'outil.html', '{}', 'mock', 'mock', 'html-app', 0, 0, 0, '{}', ?)`,
      [T, c2, sha256(c2), alice.id],
    );
    run('UPDATE tools SET current_version = 2 WHERE id = ?', [T]);
    const a = await session('alice');
    const b = await session('bob');
    const url = (store: string, v?: number) => `/api/tools/${T}/stores/${store}/records${v ? `?version=${v}` : ''}`;
    // Bob : l'espace retiré en version 2 est refusé, même en demandant la version 1.
    expect((await b.call('GET', url('retire', 1))).statusCode).toBe(403);
    // Bob : « notes » est devenu « modifiable par le concepteur seul » : la règle actuelle s'applique à la version 1.
    const w = await b.call('POST', url('notes', 1), { data: { t: 'x' } });
    expect(w.statusCode).toBe(403);
    expect(w.json().code).toBe('read_only');
    expect((await b.call('GET', url('notes', 1))).statusCode).toBe(200);
    expect((await b.call('GET', `/api/tools/${T}/stores?version=1`)).json().stores.map((s: { id: string }) => s.id)).toEqual(['notes']);
    // La conceptrice garde l'accès complet à ses anciennes versions.
    expect((await a.call('GET', url('retire', 1))).statusCode).toBe(200);
    // Connecteurs : une opération retirée en version 2 n'est plus déclarée pour bob, même en version 1.
    const tool = one<ToolRow>('SELECT * FROM tools WHERE id = ?', [T])!;
    const bob = one<User>('SELECT id, username, display_name, role, active FROM users WHERE username = ?', ['bob'])!;
    expect(usableCapabilities(tool, bob, 1).capabilities.connectors).toEqual(['annuaire.rechercher']);
    expect(usableCapabilities(tool, alice, 1).capabilities.connectors).toEqual(['annuaire.rechercher', 'annuaire.supprimer']);
    expect(usableCapabilities(tool, bob).capabilities.connectors).toEqual(['annuaire.rechercher']);
  });

  it('SDK 5 : putMany et replaceAll ; les outils publiés avec le SDK 4 restent acceptés', () => {
    const sdk = (f: string) => readFileSync(resolve(import.meta.dirname, '..', 'src', 'sdk', f), 'utf8').replace(/\r\n?/g, '\n');
    expect(acceptedSdkVersion(sha256(sdk('forge-sdk-4.js')))).toBe(4);
    expect(acceptedSdkVersion(sha256(sdk('forge-sdk.js')))).toBe(9);
    expect(acceptedSdkVersion(sha256(sdk('forge-sdk-7.js')))).toBe(7);
    expect(acceptedSdkVersion(sha256(sdk('forge-sdk-8.js')))).toBe(8);
    expect(sdk('forge-sdk.js')).toMatch(/putMany: function[\s\S]*replaceAll: function/);
    expect(sdk('forge-sdk-4.js')).not.toMatch(/putMany/);
  });

  it('données chiffrées en base ; quotas ; espace non déclaré refusé', async () => {
    const a = await session('alice');
    const row = one<{ data: string }>("SELECT data FROM tool_records WHERE tool_id = ? AND record_id = 'c1' AND scope_user = ?", [TOOL, alice.id]);
    expect(row!.data).not.toContain('Dupont');
    savePlatformCapabilities({ ...platformCapabilities(), storageRecordMaxKb: 1 });
    expect((await a.call('PUT', `${base}/clients/records/gros`, { data: { t: 'x'.repeat(2000) } })).statusCode).toBe(413);
    savePlatformCapabilities({ ...platformCapabilities(), storageRecordMaxKb: 256 });
    expect((await a.call('GET', `${base}/inconnu/records`)).statusCode).toBe(403);
    expect((await a.call('GET', `${base}/documentation/records`)).json().code).toBe('type');
  });

  it('fichiers : dépôt, liste, lecture, remplacement, types, chiffrement sur disque', async () => {
    const a = await session('alice');
    const b = await session('bob');
    const up = await a.upload(`${base}/documentation/files`, 'Guide utilisateur.pdf', '%PDF-1.4 contenu du guide', 'application/pdf');
    expect(up.statusCode, up.body).toBe(200);
    const file = up.json().file;
    expect(file).toMatchObject({ name: 'Guide utilisateur.pdf', size: 25 });
    // Sur disque : identifiant aléatoire, contenu chiffré.
    const onDisk = readdirSync(storageDir(TOOL));
    expect(onDisk).toEqual([file.id]);
    expect(readFileSync(resolve(storageDir(TOOL), file.id)).toString('latin1')).not.toContain('contenu du guide');
    // Lecture par un autre utilisateur (espace commun), en téléchargement.
    const dl = await b.call('GET', `${base}/documentation/files/${file.id}`);
    expect(dl.body).toBe('%PDF-1.4 contenu du guide');
    expect(dl.headers['content-disposition']).toMatch(/^attachment; .*Guide/);
    expect((await b.upload(`${base}/documentation/files`, 'autre.pdf', 'x')).statusCode).toBe(403);
    // Même nom : remplacé ; type refusé ; nom avec chemin neutralisé.
    const again = (await a.upload(`${base}/documentation/files`, 'Guide utilisateur.pdf', 'v2')).json().file;
    expect((await a.call('GET', `${base}/documentation/files`)).json().files.map((f: { name: string; size: number }) => [f.name, f.size])).toEqual([['Guide utilisateur.pdf', 2]]);
    expect(readdirSync(storageDir(TOOL))).toEqual([again.id]);
    expect((await a.upload(`${base}/documentation/files`, 'script.html', '<script>')).statusCode).toBe(415);
    expect((await a.upload(`${base}/pieces/files`, '../../evil.txt', 'ok')).json().file.name).toBe('evil.txt');
    // Effacer ses données personnelles.
    expect((await a.call('DELETE', `${base}/pieces`)).json().cleared).toMatchObject({ files: 1 });
    expect((await a.call('GET', `${base}/pieces/files`)).json().files).toEqual([]);
  });

  it('ménage au démarrage et purge à la suppression de l’outil', async () => {
    writeFileSync(resolve(storageDir(TOOL), 'orphelin'), 'x');
    expect(cleanupToolStorage().removed).toBe(1);
    deleteTool(TOOL, alice);
    expect(existsSync(storageDir(TOOL))).toBe(false);
    expect(one<{ n: number }>('SELECT COUNT(*) AS n FROM tool_records WHERE tool_id = ?', [TOOL])!.n).toBe(0);
  });
});

describe('contrôle : espaces déclarés et bien utilisés', () => {
  const check = async (script: string, caps: Capabilities, allowed: CapabilityKind[] = ['storage']) => {
    const policy = currentPolicy().content;
    const rules = resolveRules(policy, { ...WEB_APP_MANDATORY, 'caps.declared': 'blocking' });
    const { results } = await runHtmlChecks(pack(doc(script), caps), { rules, policy, dependencies: currentDependencies().content, runtime: false }, undefined, allowed);
    return results.find((r) => r.ruleId === 'caps.declared')!;
  };

  it('accepte forge.data / forge.store sur un espace déclaré du bon type, refuse le reste', async () => {
    const ok = await check("const c = forge.data('clients'); c.list(); forge.store('documentation').list();", CAPS);
    expect(ok.verdict, JSON.stringify(ok.findings)).toBe('pass');
    const bad = await check("forge.data('documentation'); forge.store('inconnu'); const id = 'x'; forge.data(id);", CAPS);
    expect(bad.findings.map((f) => f.message).join('\n')).toMatch(/déclaré pour des fichiers[\s\S]*non déclaré[\s\S]*en toutes lettres/);
    const forbidden = await check("forge.data('clients').list();", CAPS, []);
    expect(forbidden.findings.map((f) => f.message).join('\n')).toMatch(/espaces de stockage/);
  });
});

describe('espaces des outils dans les workflows', () => {
  const LIMITS: EngineLimits = { maxIterations: 100, maxStepExecutions: 500, maxConnectorCalls: 20, maxAgentCalls: 10, maxValueKb: 64, maxRows: 1000 };
  const user = (name: string) => one<User>('SELECT id, username, display_name, role, active FROM users WHERE username = ?', [name])!;
  const host = (u: User, mode: 'real' | 'simulation'): Host => ({
    call: async () => {
      throw new Error('aucun connecteur');
    },
    files: undefined as never,
    stores: new ServerStoreHost(u, mode),
  });
  const plan = (steps: unknown[]) =>
    PlanSchema.parse({ format: 1, name: 'Espaces', description: '', trigger: { type: 'manual', inputs: [] }, locations: [], steps });
  const lit = (value: unknown) => ({ kind: 'literal', value });
  // Outil propre à ces tests (celui des tests précédents est supprimé par le test de purge).
  const WF = 't-wf-espaces';
  beforeAll(() => insertTool(WF, pack(doc("document.getElementById('b').onclick = async () => { await forge.data('clients').list(); };"), CAPS)));

  it('vérification : outil, espace déclaré, type et champs utiles', () => {
    const v = verifyPlan(
      plan([
        { id: 'a', type: 'read_store', tool: WF, store: 'inconnu', read: 'records' },
        { id: 'b', type: 'read_store', tool: WF, store: 'documentation', read: 'records' },
        { id: 'c', type: 'write_store', tool: WF, store: 'pieces', write: 'file', name: lit('note.exe'), content: lit('x') },
        { id: 'd', type: 'read_store', tool: 'absent', store: 'clients', read: 'records' },
        { id: 'e', type: 'write_store', tool: WF, store: 'clients', write: 'record' },
      ]),
    );
    const msg = (id: string) => v.issues.filter((i) => i.stepId === id && i.severity === 'error').map((i) => i.message).join(' | ');
    expect(msg('a')).toMatch(/ne déclare pas d'espace « inconnu »/);
    expect(msg('b')).toMatch(/contient des fichiers/);
    expect(msg('c')).toMatch(/jamais permise/);
    expect(msg('d')).toMatch(/introuvable/);
    expect(msg('e')).toMatch(/élément à enregistrer/);
    const ok = verifyPlan(plan([{ id: 'lire', type: 'read_store', tool: WF, store: 'clients', read: 'records' }]));
    expect(ok.ok).toBe(true);
    expect(ok.effects.read).toContain(`espace:${WF}/clients`);
    expect(ok.summary.map((l) => l.text).join('\n')).toMatch(/Lire les éléments de l'espace « Mes clients — Outil à espaces »/);
  });

  it("exécution : écrit et relit avec les droits du propriétaire du workflow ; rien n'est écrit en simulation", async () => {
    const steps = [
      { id: 'ecrire', type: 'write_store', tool: WF, store: 'clients', write: 'record', record_id: lit('wf-1'), fields: { nom: lit('Durand'), ville: lit('Lyon') } },
      { id: 'fichier', type: 'write_store', tool: WF, store: 'pieces', write: 'file', name: lit('liste.csv'), content: { kind: 'ref', path: 'steps.lire.items' }, as: 'csv' },
      { id: 'lire', type: 'read_store', tool: WF, store: 'clients', read: 'records', where: { ville: lit('Lyon') } },
      { id: 'relire', type: 'read_store', tool: WF, store: 'pieces', read: 'file', name: lit('liste.csv'), as: 'csv' },
    ];
    // L'ordre compte : la lecture précède le dépôt du fichier.
    const p = plan([steps[0], steps[2], steps[1], steps[3]]);
    expect(verifyPlan(p).ok).toBe(true);

    const bob = user('bob');
    const sim = await execute(p, { inputs: {}, host: host(bob, 'simulation'), limits: LIMITS, mode: 'simulation' });
    expect(sim.status).toBe('failure'); // le fichier n'a pas été déposé : sa relecture échoue
    expect(one<{ n: number }>('SELECT COUNT(*) AS n FROM tool_records WHERE tool_id = ? AND scope_user = ? AND record_id = ?', [WF, bob.id, 'wf-1'])!.n).toBe(0);

    const real = await execute(p, { inputs: {}, host: host(bob, 'real'), limits: LIMITS, mode: 'real' });
    expect(real.status).toBe('success');
    const rows = one<{ n: number }>('SELECT COUNT(*) AS n FROM tool_records WHERE tool_id = ? AND scope_user = ? AND record_id = ?', [WF, bob.id, 'wf-1'])!;
    expect(rows.n).toBe(1);

    // Espace commun réservé au concepteur : bob ne peut pas y écrire, même par un workflow.
    const shared = plan([{ id: 'w', type: 'write_store', tool: WF, store: 'parametrage', write: 'record', fields: { taux: lit(20) } }]);
    const refused = await execute(shared, { inputs: {}, host: host(bob, 'real'), limits: LIMITS, mode: 'real' });
    expect(refused).toMatchObject({ status: 'failure', failedStep: 'w' });
    expect(refused.message).toMatch(/seul son concepteur/);
  });
});
