/**
 * Workflows : étape « Confier à un agent IA » (agents du Studio, IA simulée).
 * Pour chaque PDF d'un dossier : l'agent extrait des champs, le workflow en fait un tableau. Contrôles : usage
 * « résultat structuré » exigé, agent inconnu refusé, écritures de l'agent retirées, coût rattaché à l'exécution.
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedUsers } from '../src/core/auth.ts';
import { platformCapabilities, savePlatformCapabilities } from '../src/core/capabilities.ts';
import { getDb, one, run } from '../src/core/db.ts';
import { buildApp } from '../src/http/server.ts';
import { loadModules } from '../src/modules/registry.ts';
import { saveStudioSettings, STUDIO_DEFAULTS } from '../src/studio/settings.ts';
import { migrateStudio } from '../src/studio/store.ts';
import { execute, type EngineLimits } from '../src/workflows/engine.ts';
import { PlanSchema } from '../src/workflows/plan.ts';
import { waitForRun } from '../src/workflows/runs.ts';
import { verifyPlan } from '../src/workflows/verify.ts';

const lit = (value: string | number | boolean | null) => ({ kind: 'literal' as const, value });
const ref = (path: string) => ({ kind: 'ref' as const, path });
const LIMITS: EngineLimits = { maxIterations: 100, maxStepExecutions: 500, maxConnectorCalls: 20, maxAgentCalls: 10, maxValueKb: 64, maxRows: 1000 };

let base: string;
const dir = (name: string) => join(base, name);

async function session(username: string) {
  const app = await buildApp();
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: username } });
  const cookies = { forge_sid: login.cookies.find((c) => c.name === 'forge_sid')!.value };
  return (method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, payload?: unknown) =>
    app.inject({ method, url, cookies, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });
}

/** Pour chaque PDF : l'agent extrait fournisseur et montant ; une ligne par facture, déposée en CSV. */
const plan = (agent: string) => ({
  name: 'Factures du dossier',
  locations: [
    { id: 'entree', label: 'Factures', access: 'read' },
    { id: 'sortie', label: 'Résultats', access: 'write' },
  ],
  steps: [
    { id: 'liste', type: 'list_files', location: 'entree', pattern: '*.pdf' },
    {
      id: 'chaque',
      type: 'for_each',
      items: ref('steps.liste'),
      as: 'fichier',
      steps: [
        {
          id: 'extraire',
          type: 'agent',
          agent,
          input: { consigne: lit('Extrais le fournisseur et le montant TTC') },
          documents: [{ location: 'entree', path: ref('fichier.path') }],
          on_error: { action: 'continue' },
        },
      ],
      collect: {
        item: false,
        columns: { Fichier: ref('fichier.name'), Fournisseur: ref('steps.extraire.fournisseur'), TTC: ref('steps.extraire.ttc'), TVA: ref('steps.extraire.tva.0.montant') },
      },
    },
    { id: 'depot', type: 'write_file', location: 'sortie', path: lit('factures.csv'), content: ref('steps.chaque.rows'), as: 'csv' },
  ],
});

beforeAll(async () => {
  getDb();
  seedUsers();
  await loadModules();
  migrateStudio();
  savePlatformCapabilities({ ...platformCapabilities(), storage: true });
  saveStudioSettings({ ...STUDIO_DEFAULTS, enabled: true });
  base = mkdtempSync(join(tmpdir(), 'forge-wf-agent-'));
  for (const d of ['entree', 'sortie']) mkdirSync(dir(d));
  writeFileSync(join(dir('entree'), 'f1.pdf'), '%PDF-1.4 facture 1');
  writeFileSync(join(dir('entree'), 'f2.pdf'), '%PDF-1.4 facture 2');
});
afterAll(() => {
  run('DELETE FROM workflows');
  run('DELETE FROM file_roots');
});

describe('étape « Confier à un agent IA »', () => {
  it("chaque PDF est confié à l'agent, ses champs remplissent le tableau ; le coût est rattaché à l'exécution", async () => {
    const as = await session('alice');
    const asAdmin = await session('admin');
    const agent = (await as('POST', '/api/studio/agents', {
      spec: {
        name: 'Lecteur de factures',
        instructions: 'Lis la facture.',
        usages: { conversation: false, structured: true },
        output: { fournisseur: 'string', ttc: 'number', tva: [{ taux: 'number', montant: 'number' }] },
      },
    })).json().id as string;

    // Le catalogue de l'éditeur propose l'agent, avec la forme de son résultat.
    const catalog = (await as('GET', '/api/workflows/catalog')).json();
    expect(catalog.agents).toContainEqual(
      expect.objectContaining({ id: agent, name: 'Lecteur de factures', documents: true, paths: ['fournisseur', 'ttc', 'tva', 'tva.0.taux', 'tva.0.montant'] }),
    );

    const v = verifyPlan(PlanSchema.parse(plan(agent)));
    expect(v.issues.filter((i) => i.severity === 'error')).toEqual([]);
    expect(v.effects.read).toContain(`agent:${agent}`);
    expect(v.summary.map((l) => l.text).join('\n')).toContain("Confier à l'agent IA « Lecteur de factures »");

    for (const id of ['entree', 'sortie'])
      expect((await asAdmin('POST', '/api/admin/file-roots', { id, label: id, path: dir(id), access: id === 'entree' ? 'read' : 'write', openToAll: true })).statusCode).toBe(200);
    const { id } = (await as('POST', '/api/workflows', { plan: plan(agent) })).json();
    for (const loc of ['entree', 'sortie']) expect((await as('PUT', `/api/workflows/${id}/bindings/${loc}`, { rootId: loc })).statusCode).toBe(200);

    const runId = (await as('POST', `/api/workflows/${id}/runs`, { mode: 'real', confirm: true })).json().runId;
    await waitForRun(runId);
    const detail = (await as('GET', `/api/workflow-runs/${runId}`)).json();
    expect(detail).toMatchObject({ status: 'success', agentCalls: 2 });
    expect(detail.agentCostUsd).toBeGreaterThan(0);
    const extract = detail.steps.filter((s: { stepId: string }) => s.stepId === 'extraire');
    expect(extract).toHaveLength(2);
    // Liste d'objets : lue directement par ses champs, comme la réponse d'un connecteur.
    expect(extract[0].output).toEqual({ fournisseur: expect.any(String), ttc: 42, tva: [{ taux: 42, montant: 42 }] });
    expect(readFileSync(join(dir('sortie'), 'factures.csv'), 'utf8')).toMatch(/Fichier;Fournisseur;TTC;TVA[\s\S]*f1\.pdf;[^;]+;42;42/);
    // Appels d'IA rattachés à l'exécution, et déduits du bilan du workflow.
    expect(one<{ n: number }>('SELECT COUNT(*) AS n FROM llm_calls WHERE workflow_run_id = ?', [runId])!.n).toBe(2);
    const usage = (await as('GET', `/api/workflows/${id}/usage`)).json();
    expect(usage.agents).toMatchObject({ calls: 2 });
  });

  it('refuse un agent sans résultat structuré, inconnu, ou sans rien à lui transmettre', async () => {
    const as = await session('alice');
    const chat = (await as('POST', '/api/studio/agents', { spec: { name: 'Bavard', instructions: 'Discute.' } })).json().id as string;
    const errors = (agent: string) =>
      verifyPlan(PlanSchema.parse(plan(agent)))
        .issues.filter((i) => i.severity === 'error')
        .map((i) => i.message);
    expect(errors(chat)).toContain("L'agent « Bavard » ne rend pas de résultat structuré : ouvrez cet usage dans sa fiche");
    expect(errors('inconnu-42')).toContain('Agent « inconnu-42 » introuvable dans le Studio');
    expect(
      verifyPlan(PlanSchema.parse({ name: 'T', steps: [{ id: 'a', type: 'agent', agent: chat }] }))
        .issues.map((i) => i.message),
    ).toContain("Transmettez à l'agent au moins un paramètre ou un document");
    // Le catalogue de l'éditeur ne propose que les agents à résultat structuré.
    expect((await as('GET', '/api/workflows/catalog')).json().agents.map((a: { id: string }) => a.id)).not.toContain(chat);
  });

  it("moteur : limite de demandes, hôte sans Studio, échec contourné par « En cas d'erreur »", async () => {
    const p = PlanSchema.parse({
      name: 'T',
      steps: [
        { id: 'boucle', type: 'for_each', items: lit(null), as: 'x', steps: [] },
        { id: 'a', type: 'agent', agent: 'ag', input: { texte: lit('bonjour') }, on_error: { action: 'continue' } },
        { id: 'b', type: 'agent', agent: 'ag', input: { texte: lit('encore') } },
      ],
    });
    const files = { list: async () => [], read: async () => Promise.reject(new Error('x')), write: async () => Promise.reject(new Error('x')), move: async () => Promise.reject(new Error('x')) };
    const calls: unknown[] = [];
    const host = { call: async () => null, files, agent: async (id: string, input: Record<string, unknown>) => (calls.push([id, input]), { ok: true }) };
    const ok = await execute(p, { inputs: {}, host, limits: LIMITS, mode: 'simulation' });
    expect(ok).toMatchObject({ status: 'success', agentCalls: 2 });
    expect(calls).toEqual([['ag', { texte: 'bonjour' }], ['ag', { texte: 'encore' }]]);

    const limited = await execute(p, { inputs: {}, host, limits: { ...LIMITS, maxAgentCalls: 1 }, mode: 'simulation' });
    expect(limited).toMatchObject({ status: 'failure', failedStep: 'b' });
    expect(limited.message).toContain('1 demandes à des agents au plus');

    const noStudio = await execute(p, { inputs: {}, host: { call: async () => null, files }, limits: LIMITS, mode: 'simulation' });
    expect(noStudio).toMatchObject({ status: 'failure', failedStep: 'b', recovered: 1 });

    // Résultat dont un champ est un texte JSON (forme limitée aux champs simples) : relu par « Lire du JSON ».
    const nested = PlanSchema.parse({
      name: 'T',
      steps: [
        { id: 'a', type: 'agent', agent: 'ag', input: { texte: lit('f') } },
        { id: 'lire', type: 'set', values: { facture: { kind: 'calc', fn: 'parse_json', args: [ref('steps.a.resultats.0')] } } },
        { id: 'montrer', type: 'output', label: 'Fournisseur', value: ref('vars.facture.fournisseur') },
        { id: 'tva', type: 'output', label: 'TVA', value: ref('vars.facture.tva.0.montant_tva') },
      ],
    });
    const json = '{"fournisseur":"DCS EASYWARE","tva":[{"taux":20,"montant_tva":1295.4}]}';
    const parsed = await execute(nested, { inputs: {}, host: { call: async () => null, files, agent: async () => ({ resultats: [json] }) }, limits: LIMITS, mode: 'simulation' });
    expect(parsed.outputs.map((o) => o.value)).toEqual(['DCS EASYWARE', 1295.4]);
    const broken = await execute(nested, { inputs: {}, host: { call: async () => null, files, agent: async () => ({ resultats: ['pas du json'] }) }, limits: LIMITS, mode: 'simulation' });
    expect(broken).toMatchObject({ status: 'failure', failedStep: 'lire' });
    expect(broken.message).toContain("n'est pas du JSON");

    const budget = Object.assign(new Error('Plafond du jour atteint'), { kind: 'daily_quota' });
    const capped = await execute(p, { inputs: {}, host: { call: async () => null, files, agent: async () => Promise.reject(budget) }, limits: LIMITS, mode: 'simulation' });
    // Plafond du jour : jamais contourné, l'exécution s'arrête dès la première demande.
    expect(capped).toMatchObject({ status: 'failure', failedStep: 'a', recovered: 0 });
  });
});
