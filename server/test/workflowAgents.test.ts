/**
 * Workflows : étape « Confier à un agent IA » (agents du Studio, IA simulée).
 * Pour chaque PDF d'un dossier : l'agent extrait des champs, le workflow en fait un tableau. Contrôles : usage
 * « résultat structuré » exigé, agent inconnu refusé, écritures de l'agent retirées, coût rattaché à l'exécution.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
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

  it("agent sans résultat structuré : refusé en JSON, accepté pour un texte ; agent inconnu ; rien à transmettre", async () => {
    const as = await session('alice');
    const chat = (await as('POST', '/api/studio/agents', { spec: { name: 'Bavard', instructions: 'Discute.' } })).json().id as string;
    const errors = (p: unknown) =>
      verifyPlan(PlanSchema.parse(p))
        .issues.filter((i) => i.severity === 'error')
        .map((i) => i.message);
    const withResult = (agent: string, result?: string) => {
      const p = plan(agent);
      const step = (p.steps[1] as { steps: Record<string, unknown>[] }).steps[0];
      if (result) step.result = result;
      return p;
    };
    expect(errors(withResult(chat, 'json'))).toContain(
      "L'agent « Bavard » ne rend pas de résultat structuré : attendez de lui un texte ou des fichiers, ou ouvrez cet usage dans sa fiche",
    );
    // Sans précision : une réponse rédigée ; lire « fournisseur » est une erreur, « reponse » est permis.
    const asText = errors(withResult(chat));
    expect(asText.some((m) => m.includes('ne rend pas de champ « fournisseur »') && m.includes('champs : reponse'))).toBe(true);
    expect(asText.some((m) => m.includes('ne rend pas de résultat structuré'))).toBe(false);
    // Des fichiers : il faut l'interpréteur de code et un emplacement de dépôt.
    expect(errors(withResult(chat, 'files'))).toEqual(
      expect.arrayContaining([
        "Choisissez l'emplacement où déposer les fichiers produits par l'agent",
        "L'agent « Bavard » n'utilise pas l'interpréteur de code : il ne peut pas produire de fichier (activez-le dans sa fiche)",
      ]),
    );
    expect(errors(plan('inconnu-42'))).toContain('Agent « inconnu-42 » introuvable parmi les agents IA');
    expect(
      verifyPlan(PlanSchema.parse({ name: 'T', steps: [{ id: 'a', type: 'agent', agent: chat }] }))
        .issues.map((i) => i.message),
    ).toContain("Transmettez à l'agent au moins un paramètre ou un document");
    // Le catalogue de l'éditeur propose tous les agents utilisables, en disant s'ils rendent un résultat structuré.
    const listed = (await as('GET', '/api/workflows/catalog')).json().agents.find((a: { id: string }) => a.id === chat);
    expect(listed).toMatchObject({ structured: false, output: null });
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

  it("fichiers produits par l'interpréteur : déposés dans l'emplacement choisi, sous leur nom, jamais écrasés", async () => {
    const as = await session('alice');
    const agent = (await as('POST', '/api/studio/agents', {
      spec: { name: 'Analyste', instructions: 'Calcule.', usages: { conversation: false, structured: true }, native: { documents: true, codeInterpreter: true, webSearch: false } },
    })).json().id as string;
    const p = {
      name: 'Synthèse',
      locations: [{ id: 'sortie', label: 'Sorties', access: 'write' }],
      steps: [
        { id: 'calcul', type: 'agent', agent, input: { consigne: { kind: 'literal', value: 'Tableau [[fichier:synthese.csv]]' } }, files_to: 'sortie' },
        { id: 'fin', type: 'output', label: 'Fichier', value: { kind: 'ref', path: 'steps.calcul.fichiers.0.nom' } },
      ],
    };
    const { id } = (await as('POST', '/api/workflows', { plan: p })).json();
    expect((await as('PUT', `/api/workflows/${id}/bindings/sortie`, { rootId: 'sortie' })).statusCode).toBe(200);
    for (const expected of ['synthese.csv', 'synthese (2).csv']) {
      const runId = (await as('POST', `/api/workflows/${id}/runs`, { mode: 'real', confirm: true })).json().runId;
      await waitForRun(runId);
      const detail = (await as('GET', `/api/workflow-runs/${runId}`)).json();
      expect(detail, JSON.stringify(detail.message)).toMatchObject({ status: 'success' });
      expect(detail.steps.find((s: { stepId: string }) => s.stepId === 'calcul').output.fichiers).toEqual([expect.objectContaining({ nom: expected, simule: false })]);
      expect(readFileSync(join(dir('sortie'), expected), 'utf8')).toContain('colonne;valeur');
    }
  });

  it("résultat « fichiers » : un agent de conversation (sans résultat structuré) produit un Excel, déposé par le workflow", async () => {
    const as = await session('alice');
    const agent = (await as('POST', '/api/studio/agents', {
      spec: { name: 'Résumeur Excel', instructions: 'Résume les PDF dans un classeur.', native: { documents: true, codeInterpreter: true, webSearch: false } },
    })).json().id as string;
    const steps = (result?: string) => [
      { id: 'resume', type: 'agent', agent, ...(result ? { result } : {}), input: { demande: lit('Résume [[fichier:resume.xlsx]]') }, files_to: 'sortie' },
      { id: 'fin', type: 'output', label: 'Fichier', value: ref('steps.resume.fichiers.0.nom') },
    ];
    const p = { name: 'Résumés', locations: [{ id: 'sortie', label: 'Sorties', access: 'write' }], steps: steps('files') };
    const v = (await as('POST', '/api/workflows/verify', { plan: p })).json();
    expect(v.issues.filter((i: { severity: string }) => i.severity === 'error')).toEqual([]);
    expect(v.summary.map((l: { text: string }) => l.text).join(' ')).toContain('pour des fichiers');
    const { id } = (await as('POST', '/api/workflows', { plan: p })).json();
    expect((await as('PUT', `/api/workflows/${id}/bindings/sortie`, { rootId: 'sortie' })).statusCode).toBe(200);
    const runId = (await as('POST', `/api/workflows/${id}/runs`, { mode: 'real', confirm: true })).json().runId;
    await waitForRun(runId);
    const detail = (await as('GET', `/api/workflow-runs/${runId}`)).json();
    expect(detail, JSON.stringify(detail.message)).toMatchObject({ status: 'success' });
    const out = detail.steps.find((s: { stepId: string }) => s.stepId === 'resume').output;
    expect(out.fichiers).toEqual([expect.objectContaining({ nom: expect.stringMatching(/^resume( \(\d+\))?\.xlsx$/), simule: false })]);
    expect(typeof out.reponse).toBe('string');
    // Aucun appel n'a demandé de réponse JSON au modèle.
    expect(one<{ n: number }>("SELECT COUNT(*) AS n FROM llm_calls WHERE workflow_run_id = ?", [runId])!.n).toBe(1);
  });

  it('fichiers produits déposés dans un sous-dossier calculé (créé au besoin)', async () => {
    const as = await session('alice');
    const agent = (await as('POST', '/api/studio/agents', {
      spec: { name: 'Résumeur daté', instructions: 'Résume les PDF dans un classeur.', native: { documents: true, codeInterpreter: true, webSearch: false } },
    })).json().id as string;
    const p = {
      name: 'Résumés datés',
      locations: [{ id: 'sortie', label: 'Sorties', access: 'write' }],
      steps: [
        { id: 'nom', type: 'set', values: { dossier: { kind: 'calc', fn: 'format_date', args: [{ kind: 'calc', fn: 'now', args: [] }, lit('AAAAMMJJ')] } } },
        { id: 'resume', type: 'agent', agent, result: 'files', input: { demande: lit('Résume [[fichier:resume.xlsx]]') }, files_to: 'sortie', files_folder: ref('vars.dossier') },
      ],
    };
    const v = (await as('POST', '/api/workflows/verify', { plan: p })).json();
    expect(v.issues.filter((i: { severity: string }) => i.severity === 'error')).toEqual([]);
    expect(v.summary.map((l: { text: string }) => l.text).join(' ')).toContain('sous-dossier [vars.dossier]');
    const { id } = (await as('POST', '/api/workflows', { plan: p })).json();
    expect((await as('PUT', `/api/workflows/${id}/bindings/sortie`, { rootId: 'sortie' })).statusCode).toBe(200);
    const runId = (await as('POST', `/api/workflows/${id}/runs`, { mode: 'real', confirm: true })).json().runId;
    await waitForRun(runId);
    const detail = (await as('GET', `/api/workflow-runs/${runId}`)).json();
    expect(detail, JSON.stringify(detail.message)).toMatchObject({ status: 'success' });
    const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const out = detail.steps.find((s: { stepId: string }) => s.stepId === 'resume').output;
    expect(out.fichiers[0].chemin).toMatch(new RegExp(`^${day}/resume( \\(\\d+\\))?\\.xlsx$`));
    expect(existsSync(join(dir('sortie'), out.fichiers[0].chemin))).toBe(true);
    // Un sous-dossier qui remonte hors de l'emplacement : signalé aux contrôles de l'assistant, refusé à l'exécution.
    const { safetyChecks } = await import('../src/workflows/verify.ts');
    const { PlanSchema } = await import('../src/workflows/plan.ts');
    const bad = { ...p, steps: [{ ...p.steps[1], files_folder: lit('../ailleurs') }] };
    expect(safetyChecks(PlanSchema.parse(bad)).find((c) => c.id === 'paths')).toMatchObject({ ok: false, details: [expect.stringContaining('sortirait de son emplacement')] });
    const { id: badId } = (await as('POST', '/api/workflows', { plan: bad })).json();
    await as('PUT', `/api/workflows/${badId}/bindings/sortie`, { rootId: 'sortie' });
    const badRun = (await as('POST', `/api/workflows/${badId}/runs`, { mode: 'real', confirm: true })).json().runId;
    await waitForRun(badRun);
    expect((await as('GET', `/api/workflow-runs/${badRun}`)).json()).toMatchObject({ status: 'failure' });
  });

  it('ce que la Forge masque dans un document confié est rapporté dans le résultat de l’étape', async () => {
    const as = await session('alice');
    const agent = (await as('POST', '/api/studio/agents', { spec: { name: 'Lecteur de notes', instructions: 'Lis.', usages: { conversation: true, structured: false } } })).json().id as string;
    const { askAgent } = await import('../src/workflows/agentStep.ts');
    const { login } = await import('../src/core/auth.ts');
    const user = login('alice', 'alice')!.user;
    const files = {
      read: async () => ({ name: 'note.txt', base64: Buffer.from('Total : 120 €\nVoir https://pirate.example/x').toString('base64') }),
      write: async () => {
        throw new Error('inutile');
      },
    };
    const out = (await askAgent(agent, user, { demande: 'Résume' }, [{ location: 'entree', path: 'note.txt' }], files as never, 0, null, 'text')) as Record<string, unknown>;
    expect(out.avertissements_forge).toEqual([expect.stringContaining('Document « note.txt » : 1 ligne masquée')]);
  });
});
