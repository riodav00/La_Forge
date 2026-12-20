/**
 * Écritures par les connecteurs (ADR-003, lot 7) : une opération « write » part seulement avec un contexte d'écriture
 * (confirmation de l'utilisateur dans un agent, exécution réelle d'un workflow), jamais rejouée, jamais ouverte aux
 * applications ; « usableBy » ouvre un connecteur aux applications, workflows ou agents. API simulée, IA simulée.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { seedUsers, type User } from '../src/core/auth.ts';
import { platformCapabilities, savePlatformCapabilities } from '../src/core/capabilities.ts';
import { allowedOperations, ConnectorSchema, connectorUsableBy, saveConnector, setConnectorStatus } from '../src/core/connectors.ts';
import { getDb, one, run } from '../src/core/db.ts';
import { callOperation } from '../src/connectors/gateway.ts';
import { buildApp } from '../src/http/server.ts';
import { loadModules } from '../src/modules/registry.ts';
import { saveStudioSettings, STUDIO_DEFAULTS } from '../src/studio/settings.ts';
import { migrateStudio } from '../src/studio/store.ts';
import { waitForRun } from '../src/workflows/runs.ts';
import { PlanSchema } from '../src/workflows/plan.ts';
import { verifyPlan } from '../src/workflows/verify.ts';

const fetchMock = vi.fn<typeof fetch>();
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
let alice: User;
let admin: User;

async function session(username: string) {
  const app = await buildApp();
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: username } });
  const cookies = { forge_sid: login.cookies.find((c) => c.name === 'forge_sid')!.value };
  return (method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, payload?: unknown) =>
    app.inject({ method, url, cookies, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });
}

/** Un service de tickets : lire la liste, créer un ticket (corps JSON). */
function installTickets(usableBy?: ('apps' | 'workflows' | 'agents')[]) {
  const c = ConnectorSchema.parse({
    id: 'tickets',
    name: 'Tickets',
    baseUrl: 'https://tickets.test',
    auth: { type: 'none' },
    ...(usableBy ? { usableBy } : {}),
    operations: [
      { id: 'lister', label: 'Lister les tickets', method: 'GET', path: '/tickets', input: {}, output: {} },
      {
        id: 'creer',
        label: 'Créer un ticket',
        method: 'POST',
        effect: 'write',
        path: '/tickets',
        input: {
          titre: { type: 'string', label: 'Titre', required: true, in: 'body', param: 'title' },
          priorite: { type: 'integer', label: 'Priorité', in: 'body', param: 'priority' },
          projet: { type: 'string', label: 'Projet' },
        },
        output: {},
      },
    ],
  });
  saveConnector(c, admin.id, { comment: 'test', create: !one('SELECT 1 AS x FROM connectors WHERE id = ?', ['tickets']) });
  setConnectorStatus('tickets', 'active');
}

beforeAll(async () => {
  getDb();
  seedUsers();
  await loadModules();
  migrateStudio();
  savePlatformCapabilities({ ...platformCapabilities(), connectors: true, storage: true });
  saveStudioSettings({ ...STUDIO_DEFAULTS, enabled: true });
  const u = (name: string) => one<User>('SELECT id, username, display_name, role, active FROM users WHERE username = ?', [name])!;
  alice = u('alice');
  admin = u('admin');
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => fetchMock.mockReset());
afterAll(() => {
  vi.unstubAllGlobals();
  run('DELETE FROM workflows');
  saveStudioSettings({ ...STUDIO_DEFAULTS });
});

describe('définition', () => {
  it('GET lit, les autres méthodes modifient ; pas de corps pour une lecture', () => {
    const base = { id: 'x', name: 'X', baseUrl: 'https://x.test', auth: { type: 'none' } };
    expect(() => ConnectorSchema.parse({ ...base, operations: [{ id: 'a', label: 'A', method: 'POST', path: '/a', input: {}, output: {} }] })).toThrow(/écriture|write|modifi/i);
    expect(() => ConnectorSchema.parse({ ...base, operations: [{ id: 'a', label: 'A', method: 'GET', effect: 'write', path: '/a', input: {}, output: {} }] })).toThrow();
    expect(() =>
      ConnectorSchema.parse({ ...base, operations: [{ id: 'a', label: 'A', path: '/a', input: { q: { type: 'string', label: 'Q', in: 'body' } }, output: {} }] }),
    ).toThrow();
  });
});

describe('passerelle', () => {
  it('sans contexte d’écriture : refus, aucun appel ; avec : corps JSON, adresse sans les champs du corps, un seul essai', async () => {
    installTickets();
    await expect(callOperation('tickets.creer', { titre: 'Panne' }, { userId: alice.id, declared: ['tickets.creer'] })).rejects.toMatchObject({ code: 'write_not_confirmed' });
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockResolvedValueOnce(json({ id: 42 }, 201));
    const r = await callOperation('tickets.creer', { titre: 'Panne', priorite: 2, projet: 'it' }, { userId: alice.id, declared: ['tickets.creer'], write: 'confirmed' });
    expect(r.value).toEqual({ id: 42 });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('https://tickets.test/tickets?projet=it');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({ title: 'Panne', priority: 2 });
    expect((init?.headers as Record<string, string>)['Content-Type']).toBe('application/json');

    // Échec réseau : une modification n'est jamais renvoyée d'elle-même (doublon possible).
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(json({ message: 'service en maintenance' }, 503));
    await expect(callOperation('tickets.creer', { titre: 'Panne' }, { userId: alice.id, declared: ['tickets.creer'], write: 'confirmed', retries: 3 })).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('une application ne peut déclarer que des lectures', () => {
    installTickets();
    const ops = allowedOperations({ id: 'html-app', capabilities: ['connector'] } as never);
    expect(ops).toContain('tickets.lister');
    expect(ops).not.toContain('tickets.creer');
  });

  it('usableBy ouvre le connecteur à certains outils ; sinon, règle historique des skills', () => {
    expect(connectorUsableBy({ usableBy: ['agents'] }, 'agents')).toBe(true);
    expect(connectorUsableBy({ usableBy: ['agents'] }, 'workflows')).toBe(false);
    expect(connectorUsableBy({ usableBy: ['agents'] }, 'apps', 'html-app')).toBe(false);
    expect(connectorUsableBy({ skills: ['workflows'] }, 'workflows')).toBe(true);
    expect(connectorUsableBy({ skills: ['html-app'] }, 'agents')).toBe(false);
    expect(connectorUsableBy({}, 'agents')).toBe(true);
  });
});

describe('agent', () => {
  it('écriture par un service : confirmée par l’utilisateur même si la fiche ne demande pas de confirmer, puis envoyée', async () => {
    installTickets(['agents']);
    const as = await session('alice');
    const spec = { name: 'Support', instructions: 'Crée les tickets.', confirmWrites: false, tools: [{ kind: 'connector', operation: 'tickets.creer' }] };
    const created = await as('POST', '/api/studio/agents', { spec });
    expect(created.statusCode).toBe(200);
    const conv = (await as('POST', `/api/studio/agents/${created.json().id}/conversations`, {})).json();
    await as('POST', `/api/studio/conversations/${conv.id}/messages`, { text: '[[outil:api_tickets__creer {"titre":"Imprimante en panne"}]]' });
    let v = (await as('GET', `/api/studio/conversations/${conv.id}`)).json();
    expect(v.status).toBe('awaiting_confirmation');
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockResolvedValueOnce(json({ id: 7 }, 201));
    await as('POST', `/api/studio/conversations/${conv.id}/confirm`, { pending: v.pending.id, accept: true });
    v = (await as('GET', `/api/studio/conversations/${conv.id}`)).json();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({ title: 'Imprimante en panne' });
    expect(v.messages.find((m: { role: string }) => m.role === 'tool')).toMatchObject({ ok: true, write: true, confirmed: true });
  });

  it('connecteur réservé aux workflows : refusé à un agent', async () => {
    installTickets(['workflows']);
    const as = await session('alice');
    const id = (await as('POST', '/api/studio/agents', { spec: { name: 'Support', instructions: 'x', tools: [{ kind: 'connector', operation: 'tickets.creer' }] } })).json().id;
    const issues = (await as('GET', `/api/studio/agents/${id}`)).json().issues as { level: string; message: string }[];
    expect(issues).toContainEqual({ level: 'error', message: expect.stringContaining("n'est pas ouvert aux agents") });
    installTickets();
  });
});

describe('workflow', () => {
  const plan = {
    name: 'Ticket du jour',
    trigger: { type: 'manual', inputs: [] },
    locations: [],
    steps: [{ id: 'ticket', type: 'connector', operation: 'tickets.creer', input: { titre: { kind: 'literal', value: 'Relevé quotidien' } } }],
  };

  it('vérification : opération listée parmi les modifications ; simulation sans appel ; réel avec appel unique', async () => {
    installTickets();
    const v = verifyPlan(PlanSchema.parse(plan));
    expect(v.effects.write).toContain('operation:tickets.creer');
    expect(v.effects.read).not.toContain('tickets.creer');
    expect(v.summary.map((l) => l.text).join('\n')).toContain('non faite en simulation');

    const as = await session('alice');
    const id = (await as('POST', '/api/workflows', { plan })).json().id as string;

    const sim = (await as('POST', `/api/workflows/${id}/runs`, { mode: 'simulation' })).json().runId as number;
    await waitForRun(sim);
    const simDetail = (await as('GET', `/api/workflow-runs/${sim}`)).json();
    expect(simDetail.status).toBe('success');
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockResolvedValueOnce(json({ id: 99 }, 201));
    const real = (await as('POST', `/api/workflows/${id}/runs`, { mode: 'real', confirm: true })).json().runId as number;
    await waitForRun(real);
    expect((await as('GET', `/api/workflow-runs/${real}`)).json().status).toBe('success');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
