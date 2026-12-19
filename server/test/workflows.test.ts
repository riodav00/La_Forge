/**
 * Workflows (ADR-002, première version) : format du plan, vérification déterministe, exécuteur,
 * exécution dans un processus séparé, routes et droits. L'API des connecteurs est simulée : aucun appel réseau réel.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { seedUsers, type User } from '../src/core/auth.ts';
import { getAppConfig, setAppConfig } from '../src/core/config.ts';
import { loadConnectorsFromDisk, saveConnector, setConnectorStatus } from '../src/core/connectors.ts';
import { all, getDb, one, run } from '../src/core/db.ts';
import { buildApp } from '../src/http/server.ts';
import { loadModules } from '../src/modules/registry.ts';
import { execute, prepareInputs, type EngineLimits, type StepEvent } from '../src/workflows/engine.ts';
import { PlanSchema, type Plan } from '../src/workflows/plan.ts';
import { purgeRuns, waitForRun } from '../src/workflows/runs.ts';
import { verifyPlan, verifyRaw } from '../src/workflows/verify.ts';

const fetchMock = vi.fn<typeof fetch>();
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const lit = (value: string | number | boolean | null) => ({ kind: 'literal' as const, value });
const ref = (path: string) => ({ kind: 'ref' as const, path });
const noFiles = {
  list: async () => [],
  read: async () => Promise.reject(new Error('aucun fichier')),
  write: async () => Promise.reject(new Error('aucun fichier')),
  move: async () => Promise.reject(new Error('aucun fichier')),
};
const LIMITS: EngineLimits = { maxIterations: 100, maxStepExecutions: 500, maxConnectorCalls: 20, maxAgentCalls: 10, maxValueKb: 64, maxRows: 1000 };

/** Recherche d'entreprises, puis, pour chaque résultat, un affichage conditionnel : le cas type de l'éditeur. */
const SEARCH_PLAN = {
  name: 'Entreprises actives',
  description: 'Liste les entreprises actives correspondant à un nom',
  trigger: { type: 'manual', inputs: [{ name: 'nom', label: "Nom de l'entreprise", required: true }] },
  steps: [
    { id: 'recherche', type: 'connector', operation: 'entreprises.rechercher', input: { q: ref('inputs.nom'), per_page: lit(5) } },
    { id: 'total', type: 'set', values: { nombre: ref('steps.recherche.total_results') } },
    {
      id: 'boucle',
      type: 'for_each',
      items: ref('steps.recherche.results'),
      as: 'entreprise',
      steps: [
        {
          id: 'active',
          type: 'if',
          condition: { match: 'all', rules: [{ left: ref('entreprise.etat_administratif'), op: 'eq', right: lit('A') }] },
          then: [{ id: 'montrer', type: 'output', label: 'Entreprise', value: { kind: 'template', text: '{{entreprise_position}}. {{entreprise.nom_complet}} ({{entreprise.siren}})' } }],
          else: [],
        },
      ],
    },
    { id: 'bilan', type: 'output', label: 'Total', value: ref('vars.nombre') },
  ],
};

const API_ANSWER = {
  total_results: 2,
  results: [
    { siren: '356000000', nom_complet: 'LA POSTE', etat_administratif: 'A' },
    { siren: '111111111', nom_complet: 'ANCIENNE POSTE', etat_administratif: 'C' },
  ],
};

let alice: User;
let bob: User;
let admin: User;

function catalog() {
  for (const c of loadConnectorsFromDisk().connectors) {
    saveConnector(c, admin.id, { comment: 'test' });
    setConnectorStatus(c.id, c.status);
  }
}

async function session(username: string) {
  const app = await buildApp();
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: username } });
  const cookies = { forge_sid: login.cookies.find((c) => c.name === 'forge_sid')!.value };
  return (method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, payload?: unknown) =>
    app.inject({ method, url, cookies, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });
}

const baseConfig = getAppConfig().workflows;

beforeAll(async () => {
  getDb();
  seedUsers();
  await loadModules();
  const u = (name: string) => one<User>('SELECT id, username, display_name, role, active FROM users WHERE username = ?', [name])!;
  alice = u('alice');
  bob = u('bob');
  admin = u('admin');
  vi.stubGlobal('fetch', fetchMock);
  catalog();
});
afterEach(() => {
  fetchMock.mockReset();
  setAppConfig({ workflows: baseConfig });
});
afterAll(() => {
  vi.unstubAllGlobals();
  run('DELETE FROM workflows');
  run('DELETE FROM connector_calls');
});

describe('format du plan', () => {
  it('accepte le plan type et refuse ce qui ressemblerait à du code', () => {
    expect(PlanSchema.safeParse(SEARCH_PLAN).success).toBe(true);
    const bad = (patch: object) => PlanSchema.safeParse({ ...SEARCH_PLAN, ...patch }).success;
    expect(bad({ steps: [{ id: 'x', type: 'code', source: 'require("fs")' }] })).toBe(false); // aucune étape « code »
    expect(bad({ steps: [{ id: 'x', type: 'output', label: 'a', value: { kind: 'expression', text: '1+1' } }] })).toBe(false);
    expect(bad({ steps: [{ id: 'x', type: 'output', label: 'a', value: ref('process.env["X"]') }] })).toBe(false);
    expect(bad({ steps: [{ id: 'Mauvais Id', type: 'output', label: 'a', value: lit(1) }] })).toBe(false);
    expect(bad({ inconnu: true })).toBe(false);
  });
});

describe('vérification', () => {
  const plan = (steps: unknown[], inputs: unknown[] = []) => PlanSchema.parse({ name: 'T', trigger: { type: 'manual', inputs }, steps });
  const errors = (p: Plan) => verifyPlan(p).issues.filter((i) => i.severity === 'error').map((i) => `${i.stepId}: ${i.message}`);

  it('le plan type est valide, avec ses effets et son résumé en français', () => {
    const v = verifyPlan(PlanSchema.parse(SEARCH_PLAN));
    expect(v.issues).toEqual([]);
    expect(v.ok).toBe(true);
    expect(v.operations).toEqual(['entreprises.rechercher']);
    expect(v.effects).toEqual({ read: ['entreprises.rechercher'], write: [] });
    expect(v.summary).toEqual([
      { depth: 0, text: "Lancement manuel, en demandant : Nom de l'entreprise." },
      { depth: 0, text: 'Interroger « Rechercher une entreprise » (Annuaire des entreprises) avec q = [inputs.nom], per_page = 5.' },
      { depth: 0, text: 'Retenir nombre = [steps.recherche.total_results].' },
      { depth: 0, text: 'Pour chaque élément « entreprise » de [steps.recherche.results] :' },
      { depth: 1, text: 'Si [entreprise.etat_administratif] est égal à « A » :' },
      { depth: 2, text: 'Afficher « Entreprise » : « {{entreprise_position}}. {{entreprise.nom_complet}} ({{entreprise.siren}}) ».' },
      { depth: 0, text: 'Afficher « Total » : [vars.nombre].' },
    ]);
  });

  it('contrôle les opérations et leurs paramètres contre le catalogue', () => {
    expect(errors(plan([{ id: 'a', type: 'connector', operation: 'inconnu.op', input: {} }]))).toEqual([
      'a: Opération « inconnu.op » absente du catalogue des connecteurs',
    ]);
    expect(errors(plan([{ id: 'a', type: 'connector', operation: 'entreprises.rechercher', input: { per_page: lit(5) } }]))).toEqual([
      'a: Paramètre « Nom, SIREN, SIRET ou adresse » obligatoire',
    ]);
    expect(errors(plan([{ id: 'a', type: 'connector', operation: 'entreprises.rechercher', input: { q: lit('la poste'), pirate: lit(1), per_page: lit(99) } }]))).toEqual([
      "a: Paramètre « pirate » inconnu de l'opération « Rechercher une entreprise »",
      'a: Paramètre « per_page » (Résultats par page) : maximum 25',
    ]);
    // Connecteur coupé : la conception reste possible, l'exécution non.
    setConnectorStatus('entreprises', 'disabled');
    try {
      expect(errors(plan([{ id: 'a', type: 'connector', operation: 'entreprises.rechercher', input: { q: lit('la poste') } }]))).toEqual([
        "a: Connecteur « Annuaire des entreprises » indisponible : Connecteur coupé par l'administration.",
      ]);
    } finally {
      setConnectorStatus('entreprises', 'active');
    }
  });

  it('chaque référence désigne une valeur qui existe à cet endroit', () => {
    const out = (value: unknown, id = 'o') => ({ id, type: 'output', label: 'x', value });
    expect(errors(plan([out(ref('inputs.absent'))], [{ name: 'nom', label: 'Nom' }]))).toEqual(["o: valeur affichée : l'entrée « absent » n'est pas déclarée au lancement"]);
    expect(errors(plan([out(ref('steps.plus_tard')), out(lit(1), 'plus_tard')]))).toEqual(["o: valeur affichée : l'étape « plus_tard » n'existe pas avant celle-ci"]);
    expect(errors(plan([out(ref('vars.total'))]))).toEqual(['o: valeur affichée : aucune étape « Retenir » ne définit « total » avant celle-ci']);
    expect(
      errors(
        plan([
          { id: 'l', type: 'for_each', items: ref('inputs.liste'), as: 'ligne', steps: [out(ref('ligne_position'), 'dedans')] },
          out(ref('ligne.nom'), 'dehors'),
          out({ kind: 'template', text: 'Total : {{steps.l.count}} {{process.env}}' }, 'texte'),
        ], [{ name: 'liste', label: 'Liste' }]),
      ),
    ).toEqual([
      "dehors: valeur affichée : « ligne » n'est pas connu ici (hors de la boucle qui le définit ?)",
      "texte: valeur affichée : « process » n'est pas connu ici (hors de la boucle qui le définit ?)",
    ]);
  });

  it('identifiants, profondeur, conditions et étapes inaccessibles', () => {
    const o = (id: string) => ({ id, type: 'output', label: 'x', value: lit(1) });
    expect(errors(plan([o('a'), o('a')]))).toEqual(["a: Identifiant d'étape « a » utilisé plusieurs fois"]);
    const nest = (depth: number): unknown =>
      depth === 0 ? o('fond') : { id: `n${depth}`, type: 'if', condition: { rules: [{ left: lit(1), op: 'eq', right: lit(1) }] }, then: [nest(depth - 1)] };
    expect(errors(plan([nest(4)]))).toEqual(['null: Trop d\'imbrications (boucles et conditions) : 5 niveaux, 4 au plus']);
    expect(errors(plan([{ id: 'c', type: 'if', condition: { rules: [{ left: lit(1), op: 'gt' }] }, then: [o('x')] }]))).toEqual(['c: Condition 1 : valeur de comparaison manquante']);
    const v = verifyPlan(plan([{ id: 'fin', type: 'stop', outcome: 'success' }, o('apres')]));
    expect(v.ok).toBe(true);
    expect(v.issues).toEqual([{ stepId: 'apres', severity: 'warning', message: 'Étape jamais exécutée : elle suit une étape « Arrêter »' }]);
    expect(verifyRaw({ name: 'T', steps: [{ id: 'a', type: 'inconnu' }] }).plan).toBeNull();
  });
});

describe('exécuteur', () => {
  const host = { call: vi.fn(async (_op: string, _input: Record<string, unknown>): Promise<unknown> => API_ANSWER), files: noFiles };

  it('déroule boucles, conditions, valeurs retenues et résultats affichés', async () => {
    const events: StepEvent[] = [];
    const r = await execute(PlanSchema.parse(SEARCH_PLAN), { inputs: { nom: 'poste' }, host, limits: LIMITS, mode: 'simulation', emit: (e) => events.push(e) });
    expect(r).toMatchObject({ status: 'success', message: null, failedStep: null, connectorCalls: 1 });
    expect(r.outputs).toEqual([
      { stepId: 'montrer', label: 'Entreprise', value: '1. LA POSTE (356000000)' },
      { stepId: 'bilan', label: 'Total', value: 2 },
    ]);
    expect(host.call).toHaveBeenCalledWith('entreprises.rechercher', { q: 'poste', per_page: 5 }, {});
    expect(events.map((e) => `${e.stepId}${JSON.stringify(e.iteration)}`)).toEqual([
      'recherche[]',
      'total[]',
      'boucle[]',
      'active[0]',
      'montrer[0]',
      'active[1]',
      'bilan[]',
    ]);
    expect(events.find((e) => e.stepId === 'active' && e.iteration[0] === 1)?.output).toEqual({ branch: 'else' });
  });

  it("s'arrête à la première erreur, sur une étape « Arrêter » ou à une limite", async () => {
    const failing = { call: async () => Promise.reject(new Error('Le service est indisponible.')), files: noFiles };
    const r = await execute(PlanSchema.parse(SEARCH_PLAN), { inputs: { nom: 'poste' }, host: failing, limits: LIMITS, mode: 'simulation' });
    expect(r).toMatchObject({ status: 'failure', message: 'Le service est indisponible.', failedStep: 'recherche', outputs: [] });

    const stop = PlanSchema.parse({
      name: 'T',
      steps: [{ id: 'fin', type: 'stop', outcome: 'failure', message: { kind: 'template', text: 'Rien à faire' } }, { id: 'jamais', type: 'output', label: 'x', value: lit(1) }],
    });
    expect(await execute(stop, { inputs: {}, host, limits: LIMITS, mode: 'simulation' })).toMatchObject({ status: 'failure', message: 'Rien à faire', failedStep: 'fin', outputs: [] });

    const many = { call: async () => ({ results: Array.from({ length: 101 }, (_, i) => i) }), files: noFiles };
    const loop = PlanSchema.parse({
      name: 'T',
      steps: [
        { id: 'liste', type: 'connector', operation: 'entreprises.rechercher', input: { q: lit('abc') } },
        { id: 'boucle', type: 'for_each', items: ref('steps.liste.results'), as: 'x', steps: [] },
      ],
    });
    expect(await execute(loop, { inputs: {}, host: many, limits: LIMITS, mode: 'simulation' })).toMatchObject({
      status: 'failure',
      failedStep: 'boucle',
      message: 'Liste trop longue : 101 éléments, 100 au plus par boucle',
    });
    const calls = PlanSchema.parse({
      name: 'T',
      steps: [
        { id: 'liste', type: 'connector', operation: 'entreprises.rechercher', input: { q: lit('abc') } },
        { id: 'boucle', type: 'for_each', items: ref('steps.liste.results'), as: 'x', steps: [{ id: 'appel', type: 'connector', operation: 'entreprises.rechercher', input: { q: lit('abc') } }] },
      ],
    });
    expect(await execute(calls, { inputs: {}, host: { call: async () => ({ results: Array.from({ length: 50 }, (_, i) => i) }), files: noFiles }, limits: LIMITS, mode: 'simulation' })).toMatchObject({
      status: 'failure',
      failedStep: 'appel',
      message: 'Limite atteinte : 20 appels de connecteurs au plus par exécution',
    });
  });

  it('valide les valeurs de lancement', () => {
    const declared = PlanSchema.parse({
      name: 'T',
      trigger: { type: 'manual', inputs: [{ name: 'n', label: 'Nombre', type: 'number', required: true }, { name: 'b', label: 'Actif', type: 'boolean', default: true }] },
      steps: [],
    }).trigger.inputs;
    expect(prepareInputs(declared, { n: '3,5' })).toEqual({ n: 3.5, b: true });
    expect(() => prepareInputs(declared, {})).toThrow('Entrée « Nombre » obligatoire');
    expect(() => prepareInputs(declared, { n: 'abc' })).toThrow('nombre attendu');
    expect(() => prepareInputs(declared, { n: 1, autre: 2 })).toThrow('Entrée(s) inconnue(s) : autre');
  });
});

describe('routes et exécution dans un processus séparé', () => {
  it('crée, vérifie, versionne et exécute un workflow, avec le déroulé étape par étape', async () => {
    const as = await session('alice');
    const created = await as('POST', '/api/workflows', { plan: SEARCH_PLAN, comment: 'première version' });
    expect(created.statusCode).toBe(200);
    const { id, verification } = created.json();
    expect(verification.ok).toBe(true);

    // Enregistrement concurrent : refusé ; même plan : aucune nouvelle version.
    expect((await as('PUT', `/api/workflows/${id}`, { plan: SEARCH_PLAN, baseVersion: 1 })).json()).toMatchObject({ version: 1, changed: false });
    expect((await as('PUT', `/api/workflows/${id}`, { plan: { ...SEARCH_PLAN, description: 'v2' }, baseVersion: 1 })).json()).toMatchObject({ version: 2, changed: true });
    expect((await as('PUT', `/api/workflows/${id}`, { plan: SEARCH_PLAN, baseVersion: 1 })).statusCode).toBe(409);

    // Exécution réelle : confirmation obligatoire.
    expect((await as('POST', `/api/workflows/${id}/runs`, { mode: 'real', inputs: { nom: 'poste' } })).statusCode).toBe(400);
    expect((await as('POST', `/api/workflows/${id}/runs`, { inputs: {} })).json().error).toBe('Entrée « Nom de l\'entreprise » obligatoire');

    fetchMock.mockResolvedValueOnce(json(API_ANSWER));
    const started = await as('POST', `/api/workflows/${id}/runs`, { mode: 'simulation', inputs: { nom: 'la poste' } });
    expect(started.statusCode).toBe(200);
    const { runId } = started.json();
    await waitForRun(runId);

    const detail = (await as('GET', `/api/workflow-runs/${runId}`)).json();
    expect(detail).toMatchObject({ status: 'success', mode: 'simulation', version: 2, stepCount: 7, connectorCalls: 1, inputs: { nom: 'la poste' } });
    expect(detail.outputs).toEqual([
      { stepId: 'montrer', label: 'Entreprise', value: '1. LA POSTE (356000000)' },
      { stepId: 'bilan', label: 'Total', value: 2 },
    ]);
    expect(detail.steps[0]).toMatchObject({ stepId: 'recherche', status: 'success', input: { q: 'la poste', per_page: 5 }, output: API_ANSWER });
    expect(String(fetchMock.mock.calls[0][0])).toBe('https://recherche-entreprises.api.gouv.fr/search?q=la+poste&per_page=5');
    // L'appel passe par la passerelle : trace rattachée à l'exécution, jamais le contenu.
    expect(one('SELECT connector, operation, ok, workflow_run_id FROM connector_calls WHERE workflow_run_id = ?', [runId])).toEqual({
      connector: 'entreprises',
      operation: 'rechercher',
      ok: 1,
      workflow_run_id: runId,
    });

    const page = (await as('GET', `/api/workflows/${id}`)).json();
    expect(page).toMatchObject({ currentVersion: 2, editable: true, verification: { ok: true } });
    expect(page.runs[0]).toMatchObject({ id: runId, status: 'success' });
    expect((await as('GET', '/api/workflows')).json().workflows[0]).toMatchObject({ id, name: 'Entreprises actives', runs: 1, lastRun: { status: 'success' } });
  });

  it("l'échec d'une étape est noté avec son message, et le workflow d'un autre agent reste invisible", async () => {
    const as = await session('alice');
    const { id } = (await as('POST', '/api/workflows', { plan: SEARCH_PLAN })).json();
    // Service indisponible : une nouvelle tentative (réglage par défaut du connecteur), puis l'échec.
    fetchMock.mockResolvedValueOnce(json({}, 503)).mockResolvedValueOnce(json({}, 503));
    const { runId } = (await as('POST', `/api/workflows/${id}/runs`, { inputs: { nom: 'la poste' } })).json();
    await waitForRun(runId);
    const detail = (await as('GET', `/api/workflow-runs/${runId}`)).json();
    expect(detail).toMatchObject({ status: 'failure', failedStep: 'recherche', message: 'Le service « Annuaire des entreprises » est indisponible (erreur 503), après 2 essais.' });
    expect(detail.steps).toEqual([expect.objectContaining({ stepId: 'recherche', status: 'failure' })]);

    const asBob = await session('bob');
    expect((await asBob('GET', `/api/workflows/${id}`)).statusCode).toBe(404);
    expect((await asBob('GET', `/api/workflow-runs/${runId}`)).statusCode).toBe(404);
    expect((await asBob('POST', `/api/workflows/${id}/runs`, {})).statusCode).toBe(404);
    expect(bob.id).not.toBe(alice.id);
  });

  it('arrête une exécution trop longue, ou sur demande, et respecte l’interrupteur général', async () => {
    setAppConfig({ workflows: { ...baseConfig, limits: { ...baseConfig?.limits, timeoutMs: 1500 } } });
    const as = await session('alice');
    const { id } = (await as('POST', '/api/workflows', { plan: SEARCH_PLAN })).json();
    fetchMock.mockImplementation(() => new Promise<Response>(() => undefined)); // le service ne répond jamais
    const { runId } = (await as('POST', `/api/workflows/${id}/runs`, { inputs: { nom: 'la poste' } })).json();
    await waitForRun(runId);
    expect((await as('GET', `/api/workflow-runs/${runId}`)).json()).toMatchObject({ status: 'timeout', message: 'Durée maximale dépassée (2 s) : exécution arrêtée.' });

    setAppConfig({ workflows: baseConfig });
    const second = (await as('POST', `/api/workflows/${id}/runs`, { inputs: { nom: 'la poste' } })).json().runId;
    expect((await as('POST', `/api/workflow-runs/${second}/cancel`)).json()).toMatchObject({ status: 'cancelled' });
    await waitForRun(second);

    setAppConfig({ workflows: { ...baseConfig, enabled: false } });
    expect((await as('POST', `/api/workflows/${id}/runs`, { inputs: { nom: 'la poste' } })).statusCode).toBe(503);
  });

  it("refuse d'exécuter un plan qui ne passe pas la vérification, mais l'enregistre comme brouillon", async () => {
    const as = await session('alice');
    const draft = { name: 'Brouillon', steps: [{ id: 'a', type: 'connector', operation: 'entreprises.rechercher', input: {} }] };
    const created = (await as('POST', '/api/workflows', { plan: draft })).json();
    expect(created.verification.ok).toBe(false);
    const r = await as('POST', `/api/workflows/${created.id}/runs`, {});
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe('Le workflow ne peut pas être exécuté : Paramètre « Nom, SIREN, SIRET ou adresse » obligatoire');
    expect((await as('POST', '/api/workflows', { plan: { name: 'x', steps: [{ type: 'inconnu' }] } })).statusCode).toBe(400);
  });

  it("purge l'historique au-delà de la durée de conservation", async () => {
    const as = await session('alice');
    const { id } = (await as('POST', '/api/workflows', { plan: SEARCH_PLAN })).json();
    run(`INSERT INTO workflow_runs (workflow_id, version, user_id, mode, status, started_at) VALUES (?, 1, ?, 'simulation', 'success', datetime('now', '-120 days'))`, [id, alice.id]);
    run(`INSERT INTO workflow_runs (workflow_id, version, user_id, mode, status) VALUES (?, 1, ?, 'simulation', 'success')`, [id, alice.id]);
    expect(purgeRuns()).toBe(1);
    expect(all('SELECT id FROM workflow_runs WHERE workflow_id = ?', [id])).toHaveLength(1);
  });
});

describe('boucle qui récupère une ligne par passage', () => {
  /** Le cas type : compléter chaque ligne avec la réponse d'un connecteur, puis déposer les lignes complétées. */
  const ENRICH = {
    name: 'Compléter',
    steps: [
      { id: 'recherche', type: 'connector', operation: 'entreprises.rechercher', input: { q: lit('poste') } },
      {
        id: 'lignes',
        type: 'for_each',
        items: ref('steps.recherche.results'),
        as: 'ligne',
        steps: [{ id: 'detail', type: 'connector', operation: 'entreprises.rechercher', input: { q: ref('ligne.siren') } }],
        collect: { item: true, columns: { 'Nom trouvé': ref('steps.detail.results.0.nom_complet'), Rang: ref('ligne_position') } },
      },
      { id: 'bilan', type: 'output', label: 'Lignes', value: ref('steps.lignes.rows') },
    ],
  };

  it("rend { count, rows } : l'élément complété des colonnes calculées après les étapes du passage", async () => {
    let n = 0;
    const answers = { call: async (_op: string, input: Record<string, unknown>) => (input.q === 'poste' ? { results: [{ siren: 'A' }, { siren: 'B', __proto__: { x: 1 } }] } : { results: [{ nom_complet: `Société ${input.q} (${++n})` }] }), files: noFiles };
    const r = await execute(PlanSchema.parse(ENRICH), { inputs: {}, host: answers, limits: LIMITS, mode: 'simulation' });
    expect(r.status).toBe('success');
    expect(r.outputs[0].value).toEqual([
      { siren: 'A', 'Nom trouvé': 'Société A (1)', Rang: 1 },
      { siren: 'B', 'Nom trouvé': 'Société B (2)', Rang: 2 },
    ]);
    // Sans l'élément : seulement les colonnes données ; au-delà de maxRows, l'étape échoue.
    const only = PlanSchema.parse({ ...ENRICH, steps: [ENRICH.steps[0], { ...ENRICH.steps[1], collect: { item: false, columns: { Rang: ref('ligne_position') } } }, ENRICH.steps[2]] });
    expect((await execute(only, { inputs: {}, host: answers, limits: LIMITS, mode: 'simulation' })).outputs[0].value).toEqual([{ Rang: 1 }, { Rang: 2 }]);
    expect(await execute(PlanSchema.parse(ENRICH), { inputs: {}, host: answers, limits: { ...LIMITS, maxRows: 1 }, mode: 'simulation' })).toMatchObject({
      status: 'failure',
      failedStep: 'lignes',
      message: 'Trop de lignes récupérées : 1 au plus',
    });
  });

  it('vérifie les colonnes récupérées dans la portée de fin de passage, et le décrit', () => {
    const v = verifyPlan(PlanSchema.parse(ENRICH));
    expect(v.issues.filter((i) => i.severity === 'error')).toEqual([]);
    expect(v.summary.map((l) => l.text)).toContain(
      'Puis récupérer une ligne : « ligne » complété de Nom trouvé = [steps.detail.results.0.nom_complet], Rang = [ligne_position] (résultat : steps.lignes.rows).',
    );
    const wrong = PlanSchema.parse({ ...ENRICH, steps: [ENRICH.steps[0], { ...ENRICH.steps[1], collect: { item: true, columns: { X: ref('steps.ailleurs.nom') } } }] });
    expect(verifyPlan(wrong).issues.map((i) => i.message)).toContain("colonne récupérée « X » : l'étape « ailleurs » n'existe pas avant celle-ci");
    // Ni élément ni colonne : refusé dès le format.
    expect(PlanSchema.safeParse({ ...ENRICH, steps: [ENRICH.steps[0], { ...ENRICH.steps[1], collect: { item: false, columns: {} } }] }).success).toBe(false);
  });
});

describe("en cas d'erreur, selon les cas, première valeur non vide", () => {
  const geo = (onError?: unknown, extra: Record<string, unknown> = {}) => ({
    name: 'Géocoder',
    steps: [
      { id: 'liste', type: 'connector', operation: 'entreprises.rechercher', input: { q: lit('poste') } },
      {
        id: 'lignes',
        type: 'for_each',
        items: ref('steps.liste.results'),
        as: 'ligne',
        steps: [{ id: 'geo', type: 'connector', operation: 'entreprises.rechercher', input: { q: ref('ligne.siren') }, ...(onError ? { on_error: onError } : {}), ...extra }],
        collect: {
          item: true,
          columns: {
            Nom: { kind: 'calc', fn: 'if_empty', args: [ref('steps.geo.results.0.nom_complet'), ref('ligne.nom'), lit('inconnu')] },
            Statut: {
              kind: 'cases',
              cases: [
                { condition: { match: 'all', rules: [{ left: ref('steps.geo.error.kind'), op: 'eq', right: lit('timeout') }] }, value: lit('service trop lent') },
                { condition: { match: 'all', rules: [{ left: ref('steps.geo.error'), op: 'not_empty' }] }, value: ref('steps.geo.error.message') },
              ],
              otherwise: lit('ok'),
            },
          },
        },
      },
      { id: 'bilan', type: 'output', label: 'Lignes', value: ref('steps.lignes.rows') },
    ],
  });
  // B dépasse le délai ; C est refusé ; A répond.
  const calls: { op: string; input: Record<string, unknown>; opts: unknown }[] = [];
  const flaky = {
    call: async (op: string, input: Record<string, unknown>, opts?: unknown) => {
      calls.push({ op, input, opts });
      if (input.q === 'poste') return { results: [{ siren: 'A' }, { siren: 'B', nom: 'Bêta' }, { siren: 'C' }] };
      if (input.q === 'B') throw Object.assign(new Error('Le service n’a pas répondu à temps (10 s).'), { kind: 'timeout' });
      if (input.q === 'C') throw Object.assign(new Error('Le service a refusé la demande : Failed parsing query.'), { kind: 'refused' });
      return { results: [{ nom_complet: `Société ${input.q}` }] };
    },
    files: noFiles,
  };

  it("continue malgré l'erreur : le résultat de la carte devient { error: { kind, message } }, et l'exécution réussit", async () => {
    const events: StepEvent[] = [];
    const r = await execute(PlanSchema.parse(geo({ action: 'continue' })), { inputs: {}, host: flaky, limits: LIMITS, mode: 'simulation', emit: (e) => events.push(e) });
    expect(r).toMatchObject({ status: 'success', recovered: 2 });
    expect(r.message).toMatch(/2 erreurs contournées/);
    expect(r.outputs[0].value).toEqual([
      { siren: 'A', Nom: 'Société A', Statut: 'ok' },
      { siren: 'B', nom: 'Bêta', Nom: 'Bêta', Statut: 'service trop lent' },
      { siren: 'C', Nom: 'inconnu', Statut: 'Le service a refusé la demande : Failed parsing query.' },
    ]);
    expect(events.filter((e) => e.stepId === 'geo').map((e) => e.status)).toEqual(['success', 'recovered', 'recovered']);

    // Sans « En cas d'erreur » : la première erreur arrête tout, comme avant.
    expect(await execute(PlanSchema.parse(geo()), { inputs: {}, host: flaky, limits: LIMITS, mode: 'simulation' })).toMatchObject({ status: 'failure', failedStep: 'geo', recovered: 0 });
  });

  it('continue avec une valeur de repli ; transmet le délai et les essais de la carte ; ne contourne jamais une limite', async () => {
    calls.length = 0;
    const plan = PlanSchema.parse(geo({ action: 'fallback', value: { kind: 'literal', value: null } }, { timeout_s: 20, retries: 2 }));
    const r = await execute(plan, { inputs: {}, host: flaky, limits: LIMITS, mode: 'simulation' });
    expect((r.outputs[0].value as { Statut: string }[]).map((x) => x.Statut)).toEqual(['ok', 'ok', 'ok']);
    expect(calls.find((c) => c.input.q === 'A')!.opts).toEqual({ timeoutMs: 20_000, retries: 2 });
    // Limite d'appels atteinte : l'échec n'est pas contourné.
    expect(await execute(plan, { inputs: {}, host: flaky, limits: { ...LIMITS, maxConnectorCalls: 2 }, mode: 'simulation' })).toMatchObject({
      status: 'failure',
      message: 'Limite atteinte : 2 appels de connecteurs au plus par exécution',
    });
  });

  it('vérifie et décrit les cas, les réglages et la valeur de repli ; refuse un repli sans valeur', () => {
    const v = verifyPlan(PlanSchema.parse(geo({ action: 'fallback', value: ref('ligne.nom') }, { timeout_s: 20, retries: 2 })));
    expect(v.issues.filter((i) => i.severity === 'error')).toEqual([]);
    expect(v.summary.map((l) => l.text).find((t) => t.includes('[ligne.siren]'))).toMatch(/\(délai 20 s, 2 nouvelle\(s\) tentative\(s\), en cas d'erreur, continuer avec \[ligne\.nom\]\)\.$/);
    expect(v.summary.map((l) => l.text).join('\n')).toContain('selon les cas (si [steps.geo.error.kind] est égal à « timeout » : « service trop lent »');
    const bad = PlanSchema.parse(geo({ action: 'fallback', value: ref('steps.ailleurs') }));
    expect(verifyPlan(bad).issues.map((i) => i.message)).toContain("valeur de repli : l'étape « ailleurs » n'existe pas avant celle-ci");
    expect(PlanSchema.safeParse(geo({ action: 'fallback' })).success).toBe(false);
    expect(PlanSchema.safeParse(geo(undefined, { timeout_s: 120 })).success).toBe(false);
    // Une règle sans valeur de comparaison dans un cas est signalée comme dans une carte « Si ».
    const noRight = geo();
    (noRight.steps[1] as { collect: { columns: Record<string, unknown> } }).collect.columns.Statut = {
      kind: 'cases',
      cases: [{ condition: { match: 'all', rules: [{ left: ref('ligne.siren'), op: 'eq' }] }, value: lit('x') }],
    };
    expect(verifyPlan(PlanSchema.parse(noRight)).issues.map((i) => i.message)).toContain('colonne récupérée « Statut », cas 1 : condition 1 : valeur de comparaison manquante');
  });
});

describe('boucles : résultats par passage', () => {
  it("une étape sautée dans un passage ne garde pas le résultat du passage précédent ; après la boucle, reste le dernier passage", async () => {
    const plan = PlanSchema.parse({
      name: 'Par passage',
      steps: [
        {
          id: 'boucle',
          type: 'for_each',
          items: { kind: 'literal', value: null },
          as: 'n',
          steps: [
            { id: 'si', type: 'if', condition: { match: 'all', rules: [{ left: ref('n'), op: 'eq', right: lit('a') }] }, then: [{ id: 'trouve', type: 'set', values: { v: ref('n') } }], else: [] },
          ],
          collect: { item: true, columns: { Trouvé: { kind: 'calc', fn: 'if_empty', args: [ref('steps.trouve.v'), lit('non')] } } },
        },
        { id: 'apres', type: 'output', label: 'Après', value: ref('steps.si.branch') },
      ],
    });
    (plan.steps[0] as { items: unknown }).items = { kind: 'ref', path: 'inputs.liste' };
    const r = await execute(plan, { inputs: { liste: ['a', 'b'] }, host: { call: vi.fn(), files: noFiles }, limits: LIMITS, mode: 'simulation' });
    expect(r.status).toBe('success');
    const rows = (await execute(PlanSchema.parse({ ...plan, steps: [plan.steps[0], { id: 'out', type: 'output', label: 'L', value: ref('steps.boucle.rows') }] }), { inputs: { liste: ['a', 'b'] }, host: { call: vi.fn(), files: noFiles }, limits: LIMITS, mode: 'simulation' })).outputs[0].value;
    expect(rows).toEqual([{ valeur: 'a', Trouvé: 'a' }, { valeur: 'b', Trouvé: 'non' }]);
    expect(r.outputs[0].value).toBe('else');
  });
});
