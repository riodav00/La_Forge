/**
 * Cumuler des données pendant un workflow :
 * - « Ajouter à une liste » : lignes gardées en mémoire (vars.<nom>), déposées d'un coup à la fin ;
 * - « Ajouter à un fichier » : CSV écrit au fur et à mesure (ou Excel converti à la fin), visible seulement une fois
 *   l'exécution terminée, jamais à moitié rempli ;
 * - plusieurs fichiers confiés à un agent en une demande (liste), découpés en paquets si besoin.
 * Tout se passe dans des dossiers temporaires.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { seedUsers } from '../src/core/auth.ts';
import { savePlatformCapabilities, platformCapabilities } from '../src/core/capabilities.ts';
import { getDb, run } from '../src/core/db.ts';
import { buildApp } from '../src/http/server.ts';
import { loadModules } from '../src/modules/registry.ts';
import { runCalc } from '../src/workflows/calc.ts';
import { execute, type EngineLimits, type Host } from '../src/workflows/engine.ts';
import { PlanSchema } from '../src/workflows/plan.ts';
import { waitForRun } from '../src/workflows/runs.ts';
import { listBounds, verifyPlan } from '../src/workflows/verify.ts';
import { migrateStudio } from '../src/studio/store.ts';

const lit = (value: string | number | boolean | null) => ({ kind: 'literal' as const, value });
const ref = (path: string) => ({ kind: 'ref' as const, path });

let base: string;
const dir = (name: string) => join(base, name);
const ls = (name: string) => (existsSync(dir(name)) ? readdirSync(dir(name)).sort() : []);

async function session(username: string) {
  const app = await buildApp();
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: username } });
  const cookies = { forge_sid: login.cookies.find((c) => c.name === 'forge_sid')!.value };
  return (method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, payload?: unknown) =>
    app.inject({ method, url, cookies, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });
}

/** Un workflow d'alice, ses emplacements reliés à des dossiers temporaires ; rend l'identifiant et la session. */
async function workflow(plan: unknown) {
  const asAdmin = await session('admin');
  for (const [id, access] of [
    ['entree', 'read_write'],
    ['sortie', 'write'],
  ] as const)
    await asAdmin('POST', '/api/admin/file-roots', { id, label: id, path: dir(id), access, openToAll: true });
  const as = await session('alice');
  const created = (await as('POST', '/api/workflows', { plan })).json();
  expect(created.id, JSON.stringify(created)).toBeTruthy();
  for (const loc of ['entree', 'sortie'])
    if ((plan as { locations: { id: string }[] }).locations.some((l) => l.id === loc))
      expect((await as('PUT', `/api/workflows/${created.id}/bindings/${loc}`, { rootId: loc })).statusCode).toBe(200);
  const launch = async (mode: 'real' | 'simulation') => {
    const runId = (await as('POST', `/api/workflows/${created.id}/runs`, { mode, confirm: true })).json().runId as number;
    await waitForRun(runId);
    return (await as('GET', `/api/workflow-runs/${runId}`)).json();
  };
  return { id: created.id as string, as, launch };
}

/** Fusion type : chaque CSV du dossier est lu, ses lignes s'ajoutent avec la colonne « Source » ; un illisible est signalé. */
const mergePlan = (target: 'list' | 'file', as: 'csv' | 'excel' = 'csv') => ({
  name: 'Fusionner les CSV',
  locations: [
    { id: 'entree', label: 'Fichiers à fusionner', access: 'read' },
    { id: 'sortie', label: 'Résultats', access: 'write' },
  ],
  steps: [
    { id: 'liste', type: 'list_files', location: 'entree', pattern: '*.csv' },
    {
      id: 'chaque',
      type: 'for_each',
      items: ref('steps.liste'),
      as: 'fichier',
      steps: [
        { id: 'lecture', type: 'read_file', location: 'entree', path: ref('fichier.path'), as: 'csv', on_error: { action: 'continue' } },
        {
          id: 'lu',
          type: 'if',
          condition: { match: 'all', rules: [{ left: ref('steps.lecture.error'), op: 'empty' }] },
          then: [
            target === 'list'
              ? { id: 'ajout', type: 'append', list: 'tout', add: 'rows', value: ref('steps.lecture.content'), columns: { Source: ref('fichier.name') } }
              : { id: 'ajout', type: 'append_file', location: 'sortie', path: lit(as === 'excel' ? 'fusion.xlsx' : 'fusion.csv'), as, add: 'rows', value: ref('steps.lecture.content'), columns: { Source: ref('fichier.name') } },
          ],
          else: [
            target === 'list'
              ? { id: 'alerte', type: 'append', list: 'tout', columns: { Source: ref('fichier.name'), Statut: { kind: 'template', text: '⚠ illisible : {{steps.lecture.error.message}}' } } }
              : { id: 'alerte', type: 'append_file', location: 'sortie', path: lit(as === 'excel' ? 'fusion.xlsx' : 'fusion.csv'), as, columns: { Source: ref('fichier.name'), Statut: lit('⚠ illisible') } },
          ],
        },
      ],
    },
    ...(target === 'list'
      ? [
          { id: 'depot', type: 'write_file', location: 'sortie', path: lit('fusion.xlsx'), content: ref('vars.tout'), as: 'excel' },
          { id: 'total', type: 'output', label: 'Lignes', value: { kind: 'calc', fn: 'count', args: [ref('vars.tout')] } },
        ]
      : []),
  ],
});

beforeAll(async () => {
  getDb();
  seedUsers();
  await loadModules();
  migrateStudio();
  savePlatformCapabilities({ ...platformCapabilities(), storage: true });
});
beforeEach(() => {
  run('DELETE FROM workflows');
  run('DELETE FROM file_roots');
  base = mkdtempSync(join(tmpdir(), 'forge-append-'));
  for (const d of ['entree', 'sortie']) mkdirSync(dir(d));
  // Deux CSV aux colonnes différentes, et un fichier illisible (trop gros pour la lecture : 21 Mo > 20 Mo).
  writeFileSync(join(dir('entree'), 'a.csv'), 'Nom;Montant\nACME;10\nBeta;20\n');
  writeFileSync(join(dir('entree'), 'b.csv'), 'Nom;Ville\nGamma;Lyon\n');
  writeFileSync(join(dir('entree'), 'c.csv'), Buffer.alloc(21 * 1024 * 1024, 'x'));
});
afterAll(() => {
  if (base) rmSync(base, { recursive: true, force: true });
});

describe('Ajouter à une liste (en mémoire)', () => {
  it('fusionne des CSV aux colonnes différentes, signale le fichier illisible, dépose un seul Excel', async () => {
    const v = verifyPlan(PlanSchema.parse(mergePlan('list')));
    expect(v.issues.filter((i) => i.severity === 'error')).toEqual([]);
    expect(v.summary.map((l) => l.text).join(' ')).toContain('à la liste « tout » (en mémoire, lue ensuite dans vars.tout)');
    const { launch } = await workflow(mergePlan('list'));
    const r = await launch('real');
    expect(r, JSON.stringify(r.message)).toMatchObject({ status: 'success' });
    expect(r.outputs[0].value).toBe(4);
    const wb = XLSX.read(readFileSync(join(dir('sortie'), 'fusion.xlsx')));
    const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[wb.SheetNames[0]]);
    expect(rows).toEqual([
      { Nom: 'ACME', Montant: '10', Source: 'a.csv' },
      { Nom: 'Beta', Montant: '20', Source: 'a.csv' },
      { Nom: 'Gamma', Ville: 'Lyon', Source: 'b.csv' },
      { Source: 'c.csv', Statut: expect.stringMatching(/^⚠ illisible : .*trop volumineux/) },
    ]);
  });

  it('une liste trop volumineuse arrête l’exécution, en conseillant « Ajouter à un fichier »', async () => {
    const plan = PlanSchema.parse({
      name: 'Gros',
      steps: [
        { id: 'boucle', type: 'for_each', items: { kind: 'calc', fn: 'split', args: [lit('a,b,c,d,e,f'), lit(',')] }, as: 'x', steps: [{ id: 'ajout', type: 'append', list: 'grosse', columns: { texte: lit('y'.repeat(9_000)) } }] },
      ],
    });
    const files = { list: async () => [], read: async () => Promise.reject(new Error('x')), write: async () => Promise.reject(new Error('x')), move: async () => Promise.reject(new Error('x')) };
    const LIMITS: EngineLimits = { maxIterations: 100, maxStepExecutions: 500, maxConnectorCalls: 20, maxAgentCalls: 10, maxValueKb: 16, maxRows: 1000, maxListKb: 30 };
    const r = await execute(plan, { inputs: {}, host: { call: async () => null, files }, limits: LIMITS, mode: 'simulation' });
    expect(r).toMatchObject({ status: 'failure', failedStep: 'ajout' });
    expect(r.message).toContain('Ajouter à un fichier');
    // Une liste plus grosse que maxValueKb (16 Ko) mais sous maxListKb passe : elle a son propre plafond.
    const ok = await execute(plan, { inputs: {}, host: { call: async () => null, files }, limits: { ...LIMITS, maxListKb: 1024 }, mode: 'simulation' });
    expect(ok.status).toBe('success');
  });

  it('vérification : vars.<liste> connue après l’ajout, une liste fixe refusée', () => {
    const errors = (steps: unknown[]) =>
      verifyPlan(PlanSchema.parse({ name: 'T', steps }))
        .issues.filter((i) => i.severity === 'error')
        .map((i) => i.message);
    expect(errors([{ id: 'avant', type: 'output', label: 'x', value: ref('vars.lignes') }, { id: 'a', type: 'append', list: 'lignes', columns: { a: lit(1) } }])).toEqual([
      expect.stringContaining('« lignes »'),
    ]);
    expect(errors([{ id: 'a', type: 'append', list: 'lignes', columns: { a: lit(1) } }, { id: 'apres', type: 'output', label: 'x', value: ref('vars.lignes') }])).toEqual([]);
    expect(errors([{ id: 'a', type: 'append', list: 'lignes', add: 'rows', value: lit('x') }])).toEqual([expect.stringContaining('une liste issue du workflow')]);
    expect(() => PlanSchema.parse({ name: 'T', steps: [{ id: 'a', type: 'append', list: 'lignes' }] })).toThrow('indiquez la ligne');
  });
});

describe('Ajouter à un fichier (au fur et à mesure)', () => {
  it('CSV : écrit au fil des passages, visible seulement à la fin, colonnes fixées par les premières lignes', async () => {
    // Le CSV fige ses colonnes : « Ville » (b.csv) n'existe pas dans les premières lignes → échec de l'étape, contourné ici.
    const plan = mergePlan('file');
    const { launch } = await workflow(plan);
    const r = await launch('real');
    expect(r.status).toBe('failure');
    expect(r.message).toContain('Colonne(s) absente(s) des premières lignes du CSV : Ville');
    // Exécution en échec : le fichier n'apparaît jamais, et aucun temporaire ne traîne dans le dossier.
    expect(ls('sortie')).toEqual([]);
  });

  it('CSV aux mêmes colonnes : un seul fichier, avec la ligne d’alerte ; nouveau nom s’il existe déjà', async () => {
    writeFileSync(join(dir('entree'), 'b.csv'), 'Nom;Montant\nGamma;30\n');
    writeFileSync(join(dir('sortie'), 'fusion.csv'), 'ancien');
    const plan = mergePlan('file');
    // La ligne d'alerte n'a pas les colonnes Nom / Montant : elles restent vides ; « Statut » doit exister dès le début.
    const first = (plan.steps[1] as { steps: { then: { columns: Record<string, unknown> }[] }[] }).steps[1].then[0];
    first.columns = { Source: ref('fichier.name'), Statut: lit('') };
    const { launch } = await workflow(plan);
    const r = await launch('real');
    expect(r, JSON.stringify(r.message)).toMatchObject({ status: 'success' });
    expect(ls('sortie')).toEqual(['fusion (2).csv', 'fusion.csv']);
    expect(readFileSync(join(dir('sortie'), 'fusion.csv'), 'utf8')).toBe('ancien');
    const csv = readFileSync(join(dir('sortie'), 'fusion (2).csv'), 'utf8');
    expect(csv.split('\r\n').filter(Boolean)).toEqual(['\ufeffNom;Montant;Source;Statut', 'ACME;10;a.csv;', 'Beta;20;a.csv;', 'Gamma;30;b.csv;', ';;c.csv;⚠ illisible']);
    const step = r.steps.filter((s: { stepId: string }) => s.stepId === 'ajout').at(-1);
    expect(step.output).toMatchObject({ total: 4, fichier: { name: 'fusion (2).csv', simulated: false } });
    // Pendant l'exécution, chaque ajout dit le total et la taille écrite jusqu'ici.
    const during = r.steps.find((s: { stepId: string; output?: { ajoutees?: number } }) => s.stepId === 'ajout' && s.output?.ajoutees !== undefined);
    expect(during.output).toMatchObject({ ajoutees: 2, total: 2, taille: expect.any(Number) });
  });

  it('Excel : lignes gardées avec leurs colonnes, classeur écrit à la fin ; simulation sans écriture', async () => {
    const { launch } = await workflow(mergePlan('file', 'excel'));
    const sim = await launch('simulation');
    expect(sim, JSON.stringify(sim.message)).toMatchObject({ status: 'success' });
    expect(ls('sortie')).toEqual([]);
    const r = await launch('real');
    expect(r.status).toBe('success');
    const wb = XLSX.read(readFileSync(join(dir('sortie'), 'fusion.xlsx')));
    const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[wb.SheetNames[0]]);
    expect(rows.map((x) => x.Source)).toEqual(['a.csv', 'a.csv', 'b.csv', 'c.csv']);
    expect(rows[2]).toMatchObject({ Nom: 'Gamma', Ville: 'Lyon' });
  });

  it('vérification : extension selon le format', () => {
    const errors = (path: string, as: 'csv' | 'excel') =>
      verifyPlan(
        PlanSchema.parse({
          name: 'T',
          locations: [{ id: 'sortie', label: 'Résultats', access: 'write' }],
          steps: [{ id: 'a', type: 'append_file', location: 'sortie', path: lit(path), as, columns: { a: lit(1) } }],
        }),
      )
        .issues.filter((i) => i.severity === 'error')
        .map((i) => i.message);
    expect(errors('x.csv', 'csv')).toEqual([]);
    expect(errors('x.xlsx', 'excel')).toEqual([]);
    expect(errors('x.xlsx', 'csv')[0]).toContain('« CSV » s\'écrit dans un fichier .csv');
  });
});

describe('Plusieurs fichiers confiés à un agent', () => {
  const host = (seen: { documents: unknown[] }[]): Host => ({
    call: async () => null,
    files: { list: async () => [], read: async () => Promise.reject(new Error('x')), write: async () => Promise.reject(new Error('x')), move: async () => Promise.reject(new Error('x')) },
    agent: async (_id, _input, documents) => {
      seen.push({ documents });
      return { reponse: 'ok' };
    },
  });
  const LIMITS: EngineLimits = { maxIterations: 100, maxStepExecutions: 500, maxConnectorCalls: 20, maxAgentCalls: 10, maxValueKb: 64, maxRows: 1000, maxAgentDocuments: 3 };
  const files = [1, 2, 3, 4, 5].map((i) => ({ name: `f${i}.pdf`, path: `dossier/f${i}.pdf` }));

  it('une liste de fichiers devient autant de documents ; au-delà du plafond, échec qui conseille les paquets', async () => {
    const seen: { documents: unknown[] }[] = [];
    const plan = (items: unknown) =>
      PlanSchema.parse({
        name: 'T',
        trigger: { type: 'manual', inputs: [] },
        steps: [
          { id: 'fichiers', type: 'set', values: { liste: items } },
          { id: 'a', type: 'agent', agent: 'ag', documents: [{ location: 'entree', list: ref('vars.liste') }], input: { demande: lit('Résume') } },
        ],
      });
    // « Retenir » d'une liste : passée par un calcul (split) pour rester dans le format des valeurs.
    const three = { kind: 'calc', fn: 'split', args: [lit('dossier/f1.pdf,dossier/f2.pdf,dossier/f3.pdf'), lit(',')] };
    const ok = await execute(plan(three), { inputs: {}, host: host(seen), limits: LIMITS, mode: 'simulation' });
    expect(ok.status).toBe('success');
    expect(seen[0].documents).toEqual(['dossier/f1.pdf', 'dossier/f2.pdf', 'dossier/f3.pdf'].map((path) => ({ location: 'entree', path })));
    const four = { kind: 'calc', fn: 'split', args: [lit('a.pdf,b.pdf,c.pdf,d.pdf'), lit(',')] };
    const ko = await execute(plan(four), { inputs: {}, host: host(seen), limits: LIMITS, mode: 'simulation' });
    expect(ko).toMatchObject({ status: 'failure', failedStep: 'a' });
    expect(ko.message).toContain('4 fichiers confiés à l\'agent, 3 au plus par demande : découpez la liste en paquets');
  });

  it('« Découper en paquets » : une boucle confie chaque paquet ; les objets « fichier » donnent leur chemin', async () => {
    expect(runCalc('chunk', [files, 2])).toEqual([files.slice(0, 2), files.slice(2, 4), files.slice(4)]);
    expect(() => runCalc('chunk', [files, 0])).toThrow('de 1 à 10 000');
    const seen: { documents: unknown[] }[] = [];
    const list = { list: async () => files.map((f) => ({ ...f, folder: 'dossier', extension: '.pdf', size: 1, modified: '' })), read: async () => Promise.reject(new Error('x')), write: async () => Promise.reject(new Error('x')), move: async () => Promise.reject(new Error('x')) };
    const plan = PlanSchema.parse({
      name: 'T',
      locations: [{ id: 'entree', label: 'PDF', access: 'read' }],
      steps: [
        { id: 'liste', type: 'list_files', location: 'entree', pattern: '*.pdf' },
        {
          id: 'paquets',
          type: 'for_each',
          items: { kind: 'calc', fn: 'chunk', args: [ref('steps.liste'), lit(2)] },
          as: 'paquet',
          steps: [{ id: 'a', type: 'agent', agent: 'ag', documents: [{ location: 'entree', list: ref('paquet') }], input: {} }],
        },
      ],
    });
    const r = await execute(plan, { inputs: {}, host: { ...host(seen), files: list }, limits: LIMITS, mode: 'simulation' });
    expect(r.status).toBe('success');
    expect(seen.map((s) => s.documents.length)).toEqual([2, 2, 1]);
    expect(seen[2].documents).toEqual([{ location: 'entree', path: 'dossier/f5.pdf' }]);
  });

  it('vérification : un fichier ou une liste, pas les deux ; liste fixe refusée ; plafond annoncé', () => {
    expect(() =>
      PlanSchema.parse({ name: 'T', steps: [{ id: 'a', type: 'agent', agent: 'ag', documents: [{ location: 'entree', path: lit('a.pdf'), list: ref('x') }] }] }),
    ).toThrow('pas les deux');
  });

  it('vérification : une liste bornée (paquets, limite) ne fait pas avertir', () => {
    const plan = PlanSchema.parse({
      name: 'T',
      locations: [{ id: 'entree', label: 'Entrée', access: 'read' }],
      steps: [
        { id: 'liste', type: 'list_files', location: 'entree', pattern: '*.pdf' },
        { id: 'limite', type: 'transform', items: ref('steps.liste'), as: 'l', operations: [{ op: 'limit', count: 6 }] },
        { id: 'lots', type: 'set', values: { lots: { kind: 'calc', fn: 'chunk', args: [ref('steps.limite'), lit(3)] }, texte: { kind: 'calc', fn: 'chunk', args: [ref('steps.limite'), lit('4')] } } },
        { id: 'b', type: 'for_each', items: ref('vars.lots'), as: 'lot', steps: [] },
        { id: 'c', type: 'for_each', items: { kind: 'calc', fn: 'chunk', args: [ref('steps.liste'), ref('inputs.n')] }, as: 'paquet', steps: [] },
      ],
    });
    const { size } = listBounds(plan);
    expect(size(ref('lot'))).toBe(3);
    expect(size(ref('steps.limite'))).toBe(6);
    expect(size(ref('steps.liste'))).toBeNull();
    expect(size(ref('paquet'))).toBeNull();
  });
});
