/**
 * Workflows, étape 3 : calculs, étape « Traiter » et formats (texte, JSON, CSV, Excel, PDF).
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedUsers } from '../src/core/auth.ts';
import { getDb, run } from '../src/core/db.ts';
import { parseCsv, toCsv } from '../src/formats/csv.ts';
import { readWorkbook, writeWorkbook } from '../src/formats/excel.ts';
import { createPdf, readPdf } from '../src/formats/pdf.ts';
import { decodeText } from '../src/formats/text.ts';
import { buildApp } from '../src/http/server.ts';
import { loadModules } from '../src/modules/registry.ts';
import { CalcError, runCalc, toNumber } from '../src/workflows/calc.ts';
import { PlanSchema, type Operation } from '../src/workflows/plan.ts';
import { waitForRun } from '../src/workflows/runs.ts';
import { transform } from '../src/workflows/transform.ts';
import { verifyPlan } from '../src/workflows/verify.ts';

const lit = (value: string | number | boolean | null) => ({ kind: 'literal' as const, value });
const ref = (path: string) => ({ kind: 'ref' as const, path });
const tpl = (text: string) => ({ kind: 'template' as const, text });
const calc = (fn: string, ...args: unknown[]) => ({ kind: 'calc' as const, fn, args });
const ops = (o: unknown[]) => o as Operation[];

describe('calculs', () => {
  it('lit les nombres à la française et calcule sans surprise', () => {
    expect(['1 234,56', '1234.56', '1.234,56', '1,234.56', ' 12 ', '-3,5', '1\u202f000']).toEqual(['1 234,56', '1234.56', '1.234,56', '1,234.56', ' 12 ', '-3,5', '1\u202f000']);
    expect(['1 234,56', '1234.56', '1.234,56', '1,234.56', ' 12 ', '-3,5', '1\u202f000'].map(toNumber)).toEqual([1234.56, 1234.56, 1234.56, 1234.56, 12, -3.5, 1000]);
    expect(['', 'abc', '12 €', '1,2,3x', null, {}].map(toNumber)).toEqual([null, null, null, null, null, null]);
    expect(runCalc('round', [2.675, 2])).toBe(2.68);
    expect(runCalc('multiply', ['10,5', 2])).toBe(21);
    expect(runCalc('format_number', [1234.5])).toBe('1 234,50');
    expect(runCalc('add_months', ['2026-01-31', 1])).toBe('2026-02-28');
    expect(runCalc('add_days', ['31/12/2026', 1])).toBe('2027-01-01');
    expect(runCalc('days_between', ['2026-03-01', '2026-03-31'])).toBe(30);
    expect(runCalc('format_date', ['2026-03-05', 'JJ/MM/AAAA'])).toBe('05/03/2026');
    expect(runCalc('replace', ['a.b.c', '.', '-'])).toBe('a-b-c'); // texte, jamais une expression régulière
    expect(runCalc('substring', ['Forgé', 2, 3])).toBe('org');
    expect(runCalc('sum', [[{ m: '1,5' }, { m: 2 }, { m: '' }], 'm'])).toBe(3.5);
    expect(runCalc('if_empty', ['', null, 'x'])).toBe('x');
    expect(runCalc('field', [{ 'N°. client': 7 }, 'N°. client'])).toBe(7);
    expect(() => runCalc('divide', [1, 0])).toThrow('division par zéro');
    expect(() => runCalc('add', [1, 'douze'])).toThrow(CalcError);
    expect(() => runCalc('round', [])).toThrow('1 à 2 valeurs');
  });
});

describe('étape « Traiter »', () => {
  const ventes = [
    { Région: 'Ouest', 'Montant HT': '1 200,50', Client: 'A' },
    { Région: 'Est', 'Montant HT': '300', Client: 'B' },
    { Région: 'Ouest', 'Montant HT': '99,5', Client: 'C' },
    { Région: '', 'Montant HT': '10', Client: 'D' },
  ];

  it('filtre, calcule, regroupe et trie, sans toucher à la liste d’origine', () => {
    const before = JSON.stringify(ventes);
    const out = transform(
      ventes,
      ops([
        { op: 'filter', condition: { match: 'all', rules: [{ left: ref('ligne.Montant HT'), op: 'ge', right: lit(50) }] } },
        { op: 'compute', column: 'TTC', value: calc('round', calc('multiply', ref('ligne.Montant HT'), lit(1.2)), lit(2)) },
        {
          op: 'compute',
          column: 'Taille',
          cases: [{ condition: { match: 'all', rules: [{ left: ref('ligne.TTC'), op: 'gt', right: lit(1000) }] }, value: lit('grosse') }],
          otherwise: lit('petite'),
        },
        { op: 'group', by: ['Région'], aggregates: [{ fn: 'count', as: 'Ventes' }, { fn: 'sum', column: 'TTC', as: 'Total TTC' }, { fn: 'join', column: 'Taille', as: 'Tailles' }] },
        { op: 'sort', by: [{ column: 'Total TTC', order: 'desc' }] },
      ]),
      'ligne',
      {},
      1000,
    );
    expect(out).toEqual([
      { Région: 'Ouest', Ventes: 2, 'Total TTC': 1440.6 + 119.4, Tailles: 'grosse, petite' },
      { Région: 'Est', Ventes: 1, 'Total TTC': 360, Tailles: 'petite' },
    ]);
    expect(JSON.stringify(ventes)).toBe(before);
  });

  it('choisit, renomme, dédoublonne, limite ; vides en fin de tri ; erreurs situées', () => {
    expect(
      transform(ventes, ops([{ op: 'sort', by: [{ column: 'Région', order: 'asc' }] }, { op: 'select', columns: ['Région'] }, { op: 'distinct', columns: [] }]), 'ligne', {}, 1000),
    ).toEqual([{ Région: 'Est' }, { Région: 'Ouest' }, { Région: '' }]);
    expect(transform(ventes, ops([{ op: 'rename', columns: [{ from: 'Client', to: 'Code' }] }, { op: 'remove', columns: ['Montant HT', 'Région'] }, { op: 'limit', count: 2, offset: 1 }]), 'ligne', {}, 1000)).toEqual([
      { Code: 'B' },
      { Code: 'C' },
    ]);
    expect(transform(ventes, ops([{ op: 'group', by: [], aggregates: [{ fn: 'average', column: 'Montant HT', as: 'Moyenne' }] }]), 'ligne', {}, 1000)).toEqual([{ Moyenne: 402.5 }]);
    expect(() => transform(ventes, ops([{ op: 'compute', column: 'x', value: calc('add', ref('ligne.Client'), lit(1)) }]), 'ligne', {}, 1000)).toThrow(
      'Opération 1 (Calculer), ligne 1 : Additionner : la valeur 1 (« A ») n\'est pas un nombre',
    );
    expect(() => transform(['a'], ops([{ op: 'select', columns: ['x'] }]), 'ligne', {}, 1000)).toThrow("la ligne 1 n'a pas de colonnes");
    expect(() => transform(ventes, ops([{ op: 'limit', count: 1, offset: 0 }]), 'ligne', {}, 3)).toThrow('Liste trop longue');
  });

  it("une colonne « __proto__ » venue d'un fichier reste une simple colonne", () => {
    const { rows } = parseCsv('__proto__;b\n{"x":1};2\n');
    const out = transform(rows, ops([{ op: 'compute', column: 'c', value: lit(1) }]), 'ligne', {}, 10) as Record<string, unknown>[];
    expect(Object.getPrototypeOf(out[0])).toBe(Object.prototype);
    expect(Object.keys(out[0])).toEqual(['__proto__', 'b', 'c']);
    expect(({} as Record<string, unknown>).x).toBeUndefined();
  });
});

describe('formats', () => {
  it('CSV : guillemets, retours à la ligne, séparateur deviné, encodage Windows ; écriture lisible par Excel', () => {
    const t = parseCsv('Nom,Note\r\n"Dupont, Jean","ligne 1\nligne 2"\r\n"Il dit ""oui""",3\r\n');
    expect(t).toEqual({ columns: ['Nom', 'Note'], rows: [{ Nom: 'Dupont, Jean', Note: 'ligne 1\nligne 2' }, { Nom: 'Il dit "oui"', Note: '3' }] });
    expect(parseCsv('a;a;\n1;2;3', {}).columns).toEqual(['a', 'a (2)', 'Colonne 3']);
    expect(decodeText(new Uint8Array([0x43, 0x61, 0x66, 0xe9]))).toEqual({ text: 'Café', encoding: 'windows-1252' });
    expect(decodeText(new Uint8Array([0xef, 0xbb, 0xbf, 0x43, 0xc3, 0xa9]))).toEqual({ text: 'Cé', encoding: 'utf-8' });
    expect(toCsv([{ a: 1.5, b: 'x;y' }, { a: 2, c: null }])).toBe('\uFEFFa;b;c\r\n1,5;"x;y";\r\n2;;\r\n');
  });

  it('Excel : aller-retour avec SheetJS, plusieurs feuilles, dates en texte ISO', () => {
    const bytes = writeWorkbook({ Ventes: [{ Nom: 'A', Montant: 12.5 }], Vide: [] }, '.xlsx');
    const w = readWorkbook(bytes);
    expect(w).toMatchObject({ sheets: ['Ventes', 'Vide'], sheet: 'Ventes', columns: ['Nom', 'Montant'], rows: [{ Nom: 'A', Montant: 12.5 }] });
    expect(() => readWorkbook(bytes, { sheet: 'Absente' })).toThrow('Feuille « Absente » absente (feuilles : Ventes, Vide)');
    expect(() => writeWorkbook('texte', '.xlsx')).toThrow('Contenu attendu');
  });

  it('PDF : création depuis des données, puis lecture du texte', async () => {
    const bytes = await createPdf(
      { blocks: [{ heading: 'Synthèse' }, 'Paragraphe accentué : été.', [{ Région: 'Ouest', Total: 1560 }], { list: ['un', 'deux'] }] },
      { heading: 'Rapport mensuel' },
    );
    expect(Buffer.from(bytes.subarray(0, 5)).toString()).toBe('%PDF-');
    const text = await readPdf(bytes);
    expect(text.pageCount).toBe(1);
    for (const piece of ['Rapport mensuel', 'Synthèse', 'Paragraphe accentué : été.', 'Région', 'Ouest', '1 560', 'un', 'deux']) expect(text.text).toContain(piece);
    await expect(readPdf(new TextEncoder().encode('pas un pdf'))).rejects.toThrow();
    await expect(createPdf({ blocks: [{ image: 'file:///C:/Windows/win.ini' }] })).rejects.toThrow('Bloc 1 du PDF non reconnu');
  });
});

describe('vérification des traitements et des formats', () => {
  const locations = [
    { id: 'in', label: 'Entrée', access: 'read' },
    { id: 'out', label: 'Sortie', access: 'write' },
  ];
  const verify = (steps: unknown[]) => verifyPlan(PlanSchema.parse({ name: 'T', locations, steps }));
  const errors = (steps: unknown[]) => verify(steps).issues.filter((i) => i.severity === 'error').map((i) => i.message);
  const read = { id: 'lire', type: 'read_file', location: 'in', path: lit('ventes.csv'), as: 'csv' };

  it('portée de la ligne, calculs, regroupements', () => {
    expect(errors([read, { id: 't', type: 'transform', items: ref('steps.lire.content'), operations: [{ op: 'compute', column: 'x', value: ref('ligne.Montant HT') }] }])).toEqual([]);
    expect(errors([read, { id: 'o', type: 'output', label: 'x', value: ref('ligne.Montant') }])).toEqual([
      "valeur affichée : « ligne » n'est pas connu ici (hors de la boucle qui le définit ?)",
    ]);
    expect(errors([read, { id: 'o', type: 'output', label: 'x', value: calc('round') }])).toEqual(['valeur affichée : « Arrondir » prend 1 à 2 valeurs, 0 donnée(s)']);
    expect(PlanSchema.safeParse({ name: 'T', steps: [{ id: 'o', type: 'output', label: 'x', value: calc('eval', lit('1')) }] }).success).toBe(false);
    expect(
      errors([read, { id: 't', type: 'transform', items: ref('steps.lire.content'), operations: [{ op: 'group', by: ['a'], aggregates: [{ fn: 'sum', as: 'a' }] }] }]),
    ).toEqual(['Opération 1 (regrouper), « somme » demande une colonne', 'Opération 1 (regrouper), deux colonnes du résultat portent le même nom']);
    expect(
      PlanSchema.safeParse({ name: 'T', steps: [{ id: 't', type: 'transform', items: ref('inputs.x'), operations: [{ op: 'compute', column: 'x', value: lit(1), otherwise: lit(2) }] }] })
        .success,
    ).toBe(false);
  });

  it('formats et extensions', () => {
    const write = (as: string, path: string, extra = {}) => ({ id: 'w', type: 'write_file', location: 'out', path: lit(path), content: ref('steps.lire.content'), as, ...extra });
    expect(errors([read, write('excel', 'r.xlsx'), { ...write('pdf', 'r.pdf'), id: 'p' }, { ...write('csv', 'r.csv'), id: 'c' }])).toEqual([]);
    expect(errors([read, write('excel', 'r.csv')])).toEqual(["Le format « Excel » s'écrit dans un fichier .xlsx, .xls, .ods, pas « .csv »"]);
    expect(errors([read, write('text', 'r.pdf')])).toEqual(["Le format « texte » s'écrit dans un fichier .txt, .md, .csv, .tsv, .json, .xml, pas « .pdf »"]);
    expect(errors([{ ...read, as: 'pdf' }])).toEqual(['Le format « PDF » ne lit que les fichiers .pdf']);
    expect(verify([read, write('pdf', 'r.pdf', { delimiter: ';' })]).issues).toEqual([{ stepId: 'w', severity: 'warning', message: 'Option « séparateur » sans effet pour le format « pdf »' }]);
  });

  it('résumé en français', () => {
    const v = verify([
      read,
      {
        id: 't',
        type: 'transform',
        items: ref('steps.lire.content'),
        operations: [
          { op: 'filter', condition: { rules: [{ left: ref('ligne.Montant'), op: 'gt', right: lit(0) }] } },
          { op: 'group', by: ['Région'], aggregates: [{ fn: 'sum', column: 'Montant', as: 'Total' }] },
          { op: 'sort', by: [{ column: 'Total', order: 'desc' }] },
        ],
      },
      { id: 'w', type: 'write_file', location: 'out', path: tpl('synthese-{{steps.lire.name}}.xlsx'), content: ref('steps.t'), as: 'excel' },
    ]);
    expect(v.summary.slice(1).map((l) => `${l.depth} ${l.text}`)).toEqual([
      '0 Lire le fichier « ventes.csv » de « Entrée » (CSV).',
      '0 Traiter la liste [steps.lire.content] (chaque ligne : « ligne ») :',
      '1 Garder les lignes où [ligne.Montant] est supérieur à 0.',
      '1 Regrouper par « Région » avec somme de « Montant » → « Total ».',
      '1 Trier par « Total » (décroissant).',
      "0 Déposer [steps.t] dans le fichier « synthese-{{steps.lire.name}}.xlsx » de « Sortie » (Excel) (nouveau nom s'il existe déjà).",
    ]);
  });
});

describe('parcours complet dans le processus d’exécution', () => {
  let base: string;
  beforeAll(async () => {
    getDb();
    seedUsers();
    await loadModules();
    run('DELETE FROM workflows');
    run('DELETE FROM file_roots');
    base = mkdtempSync(join(tmpdir(), 'forge-wf3-'));
    mkdirSync(join(base, 'entree'));
    mkdirSync(join(base, 'sortie'));
    // CSV « Excel Windows » : Windows-1252, point-virgule, décimales à virgule.
    writeFileSync(join(base, 'entree', 'ventes.csv'), Buffer.from('Région;Montant HT\r\nOuest;1 200,50\r\nEst;300\r\nOuest;99,50\r\n', 'latin1'));
  });
  afterAll(() => {
    run('DELETE FROM workflows');
    run('DELETE FROM file_roots');
    rmSync(base, { recursive: true, force: true });
  });

  it('lit un CSV, le synthétise, et dépose un classeur, un PDF et un CSV', async () => {
    const app = await buildApp();
    const login = async (u: string) => {
      const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: u, password: u } });
      const cookies = { forge_sid: r.cookies.find((c) => c.name === 'forge_sid')!.value };
      return (method: 'GET' | 'PUT' | 'POST', url: string, payload?: object) => app.inject({ method, url, cookies, ...(payload ? { payload } : {}) });
    };
    const admin = await login('admin');
    for (const [id, access] of [['entree', 'read'], ['sortie', 'write']])
      expect((await admin('POST', '/api/admin/file-roots', { id, label: id, path: join(base, id), access, openToAll: true })).statusCode).toBe(200);
    const alice = await login('alice');
    const plan = {
      name: 'Synthèse des ventes',
      locations: [
        { id: 'entree', label: 'Entrée', access: 'read' },
        { id: 'sortie', label: 'Sortie', access: 'write' },
      ],
      steps: [
        { id: 'lire', type: 'read_file', location: 'entree', path: lit('ventes.csv'), as: 'csv' },
        {
          id: 'synthese',
          type: 'transform',
          items: ref('steps.lire.content'),
          operations: [
            { op: 'group', by: ['Région'], aggregates: [{ fn: 'sum', column: 'Montant HT', as: 'Total HT' }, { fn: 'count', as: 'Ventes' }] },
            { op: 'sort', by: [{ column: 'Total HT', order: 'desc' }] },
          ],
        },
        { id: 'classeur', type: 'write_file', location: 'sortie', path: lit('synthese.xlsx'), content: ref('steps.synthese'), as: 'excel', sheet: 'Synthèse' },
        { id: 'rapport', type: 'write_file', location: 'sortie', path: lit('synthese.pdf'), content: ref('steps.synthese'), as: 'pdf', heading: tpl('Ventes ({{steps.lire.rowCount}} lignes)') },
        { id: 'csv', type: 'write_file', location: 'sortie', path: lit('synthese.csv'), content: ref('steps.synthese'), as: 'csv' },
        { id: 'total', type: 'output', label: 'Total HT', value: calc('sum', ref('steps.synthese'), lit('Total HT')) },
      ],
    };
    const created = await alice('POST', '/api/workflows', { plan });
    expect(created.json().verification.issues).toEqual([]);
    const id = created.json().id;
    for (const loc of ['entree', 'sortie']) expect((await alice('PUT', `/api/workflows/${id}/bindings/${loc}`, { rootId: loc })).statusCode).toBe(200);

    const runId = (await alice('POST', `/api/workflows/${id}/runs`, { mode: 'real', confirm: true })).json().runId;
    await waitForRun(runId);
    const detail = (await alice('GET', `/api/workflow-runs/${runId}`)).json();
    expect(detail).toMatchObject({ status: 'success', outputs: [{ label: 'Total HT', value: 1600 }] });
    expect(detail.steps.find((s: { stepId: string }) => s.stepId === 'lire').output).toMatchObject({ encoding: 'windows-1252', delimiter: ';', columns: ['Région', 'Montant HT'], rowCount: 3 });

    const wb = readWorkbook(readFileSync(join(base, 'sortie', 'synthese.xlsx')));
    expect(wb).toMatchObject({ sheet: 'Synthèse', rows: [{ Région: 'Ouest', 'Total HT': 1300, Ventes: 2 }, { Région: 'Est', 'Total HT': 300, Ventes: 1 }] });
    const pdf = await readPdf(readFileSync(join(base, 'sortie', 'synthese.pdf')));
    expect(pdf.text).toContain('Ventes (3 lignes)');
    expect(pdf.text).toContain('1 300');
    expect(readFileSync(join(base, 'sortie', 'synthese.csv'), 'utf8')).toBe('\uFEFFRégion;Total HT;Ventes\r\nOuest;1300;2\r\nEst;300;1\r\n');
  });
});
