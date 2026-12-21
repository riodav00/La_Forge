/**
 * Fichiers renvoyés par un connecteur (ADR-005) : reconnaissance d'après le contenu, refus (macros, OLE, anciens formats
 * Office, PDF actifs, autres types), nom et extension, passerelle (champ base64url, réponse brute), trace, essai de la
 * console, agent (texte extrait), workflow (dépôt dans un emplacement, simulation). API simulée, dossiers temporaires.
 */
import { deflateSync } from 'node:zlib';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as XLSX from 'xlsx';
import { seedUsers, type User } from '../src/core/auth.ts';
import { platformCapabilities, savePlatformCapabilities } from '../src/core/capabilities.ts';
import { compareConnectors, ConnectorSchema, saveConnector, setConnectorStatus } from '../src/core/connectors.ts';
import { alignWithSpec, readOpenApi } from '../src/connectors/openapi.ts';
import { getDb, one, run } from '../src/core/db.ts';
import { detectType, fileText, inspectFile, safeFileName } from '../src/connectors/files.ts';
import { callOperation } from '../src/connectors/gateway.ts';
import { buildApp } from '../src/http/server.ts';
import { loadModules } from '../src/modules/registry.ts';
import { forgeFunctions } from '../src/studio/tools.ts';
import { migrateStudio } from '../src/studio/store.ts';
import { PlanSchema } from '../src/workflows/plan.ts';
import { waitForRun } from '../src/workflows/runs.ts';
import { verifyPlan } from '../src/workflows/verify.ts';

const CFB = (XLSX as unknown as { CFB: { utils: { cfb_new(): unknown; cfb_add(c: unknown, p: string, d: Buffer): void }; write(c: unknown, o: { type: 'buffer'; fileType: 'zip' }): Uint8Array } }).CFB;
function zip(entries: Record<string, string | Buffer>): Buffer {
  const c = CFB.utils.cfb_new();
  for (const [p, d] of Object.entries(entries)) CFB.utils.cfb_add(c, `/${p}`, typeof d === 'string' ? Buffer.from(d) : d);
  return Buffer.from(CFB.write(c, { type: 'buffer', fileType: 'zip' }));
}
const OLE = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(504)]);
const workbook = (bookType: 'xlsx' | 'ods' | 'xls') => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['Fournisseur', 'Montant'], ['ACME', 120]]), 'Factures');
  return Buffer.from(XLSX.write(wb, { type: 'buffer', bookType }));
};
const DOCX = zip({ '[Content_Types].xml': '<Types/>', 'word/document.xml': '<w:document><w:body><w:p><w:r><w:t>Bonjour facture</w:t></w:r></w:p></w:body></w:document>' });
const ODT = zip({
  mimetype: 'application/vnd.oasis.opendocument.text',
  'content.xml': '<office:document-content><office:body><office:text><text:p>Compte rendu</text:p></office:text></office:body></office:document-content>',
});
const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF');
const CSV = Buffer.from('Fournisseur;Montant\nACME;120\nBeta;80\n');

let alice: User;
let admin: User;
let base: string;
const fetchMock = vi.fn<typeof fetch>();
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const lit = (value: string) => ({ kind: 'literal' as const, value });
const ref = (path: string) => ({ kind: 'ref' as const, path });

async function session(username: string) {
  const app = await buildApp();
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: username } });
  const cookies = { forge_sid: login.cookies.find((c) => c.name === 'forge_sid')!.value };
  return (method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, payload?: unknown) =>
    app.inject({ method, url, cookies, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });
}

/** Messagerie simulée : pièce jointe dans un champ base64url (comme Gmail), export brut (la réponse est le fichier). */
function installMail() {
  const c = ConnectorSchema.parse({
    id: 'mail',
    name: 'Messagerie',
    baseUrl: 'https://mail.test',
    auth: { type: 'none' },
    operations: [
      {
        id: 'piece_jointe',
        label: 'Récupérer une pièce jointe',
        path: '/messages/{message_id}/attachments/{id}',
        input: { message_id: { type: 'string', label: 'Message', required: true }, id: { type: 'string', label: 'Pièce jointe', required: true } },
        output: { file: { field: 'data', encoding: 'base64url' } },
      },
      { id: 'export', label: 'Exporter un document', path: '/export', input: {}, output: { file: { types: ['pdf', 'office'] } } },
    ],
  });
  saveConnector(c, admin.id, { comment: 'test', create: !one('SELECT 1 AS x FROM connectors WHERE id = ?', ['mail']) });
  setConnectorStatus('mail', 'active');
}

beforeAll(async () => {
  getDb();
  seedUsers();
  await loadModules();
  migrateStudio();
  savePlatformCapabilities({ ...platformCapabilities(), connectors: true, storage: true });
  const u = (name: string) => one<User>('SELECT id, username, display_name, role, active FROM users WHERE username = ?', [name])!;
  alice = u('alice');
  admin = u('admin');
  vi.stubGlobal('fetch', fetchMock);
});
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'forge-files-'));
  mkdirSync(join(base, 'sortie'));
});
afterEach(() => {
  fetchMock.mockReset();
  rmSync(base, { recursive: true, force: true });
  run('DELETE FROM connector_calls');
});
afterAll(() => {
  vi.unstubAllGlobals();
  run('DELETE FROM workflows');
  run('DELETE FROM file_roots');
});

describe('reconnaissance d’après le contenu', () => {
  it('accepte les données, les documents bureautiques et le PDF', () => {
    expect(detectType(CSV, 'csv')).toBe('csv');
    expect(detectType(Buffer.from('a\tb\n1\t2\n'))).toBe('tsv');
    expect(detectType(Buffer.from('Nom;Ville\nA;Lyon\n'))).toBe('csv');
    expect(detectType(Buffer.from('{"total": 3}'))).toBe('json');
    expect(detectType(Buffer.from('<?xml version="1.0"?><factures/>'))).toBe('xml');
    expect(detectType(Buffer.from('Bonjour,\nvoici le relevé.'))).toBe('txt');
    expect(detectType(workbook('xlsx'))).toBe('xlsx');
    expect(detectType(workbook('ods'))).toBe('ods');
    expect(detectType(DOCX)).toBe('docx');
    expect(detectType(ODT)).toBe('odt');
    expect(detectType(zip({ '[Content_Types].xml': '<Types/>', 'ppt/presentation.xml': '<p/>' }))).toBe('pptx');
    expect(detectType(PDF)).toBe('pdf');
  });

  it('refuse macros, objets OLE, anciens formats Office, PDF actifs, et tout autre type', () => {
    const refused = (data: Buffer, why: RegExp) => expect(() => detectType(data)).toThrow(why);
    refused(zip({ '[Content_Types].xml': '<Types/>', 'xl/workbook.xml': '<w/>', 'xl/vbaProject.bin': OLE }), /macros/);
    refused(zip({ '[Content_Types].xml': '<Types><Override ContentType="application/vnd.ms-excel.sheet.macroEnabled.main+xml"/></Types>', 'xl/workbook.xml': '<w/>' }), /macros/);
    refused(zip({ '[Content_Types].xml': '<Types/>', 'word/document.xml': '<w/>', 'word/embeddings/paquet.dat': OLE }), /objets incorporés/);
    refused(zip({ mimetype: 'application/vnd.oasis.opendocument.text', 'content.xml': '<c/>', 'Basic/Standard/Module1.xml': '<m/>' }), /macros/);
    refused(workbook('xls'), /ancien format Office/);
    refused(Buffer.from('%PDF-1.4\n1 0 obj << /OpenAction << /S /JavaScript /JS (app.alert(1)) >> >> endobj'), /PDF actif/);
    const hidden = deflateSync(Buffer.from('<< /S /Launch /F (cmd.exe) >>'));
    refused(Buffer.concat([Buffer.from('%PDF-1.5\n4 0 obj << /Filter /FlateDecode >>\nstream\n'), hidden, Buffer.from('\nendstream\nendobj\n%%EOF')]), /PDF actif/);
    refused(zip({ 'setup.exe': Buffer.from('MZ') }), /archive/);
    refused(Buffer.concat([Buffer.from('MZ'), Buffer.from([0x90, 0x00, 0x03, 0x00])]), /type de fichier non accepté/);
    refused(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]), /type de fichier non accepté/);
    refused(Buffer.alloc(0), /vide/);
  });

  it("nom sûr, toujours avec l'extension du type reconnu ; familles et taille de l'opération", () => {
    expect(safeFileName('../../Relevé mars.exe', 'csv')).toBe('Relevé mars.csv');
    expect(safeFileName('', 'pdf')).toBe('fichier.pdf');
    expect(inspectFile(CSV, { name: 'facture.exe', maxKb: 10 })).toMatchObject({ name: 'facture.csv', ext: 'csv', mime: 'text/csv', family: 'data' });
    expect(() => inspectFile(CSV, { name: 'a.csv', families: ['pdf'], maxKb: 10 })).toThrow(/n'accepte que PDF/);
    expect(() => inspectFile(Buffer.alloc(3000, 'a'), { maxKb: 2 })).toThrow(/trop volumineux/);
  });

  it('texte pour un agent : classeur en CSV par feuille, document en paragraphes', () => {
    expect(fileText(inspectFile(workbook('xlsx'), { maxKb: 100 }), 1000).text).toContain('ACME;120');
    expect(fileText(inspectFile(DOCX, { maxKb: 100 }), 1000).text).toBe('Bonjour facture');
    expect(fileText(inspectFile(ODT, { maxKb: 100 }), 1000).text).toBe('Compte rendu');
    expect(fileText(inspectFile(CSV, { maxKb: 100 }), 10)).toEqual({ text: 'Fournisseu', truncated: true });
  });
});

describe('catalogue', () => {
  it('un fichier se lit (GET), sans restriction de réponse ; un champ a son encodage', () => {
    const op = (output: unknown, method = 'GET') => ({ id: 'lire', label: 'Lire', method, ...(method === 'GET' ? {} : { effect: 'write' }), path: '/a', input: {}, output });
    const parse = (output: unknown, method?: string) => ConnectorSchema.parse({ id: 'docs', name: 'Docs', baseUrl: 'https://docs.test', operations: [op(output, method)] });
    expect(() => parse({ file: { field: 'data', encoding: 'base64' } })).not.toThrow();
    expect(() => parse({ file: {} })).not.toThrow();
    expect(() => parse({ file: { field: 'data' } })).toThrow(/encodage/);
    expect(() => parse({ file: { encoding: 'base64' } })).toThrow(/brut/);
    expect(() => parse({ file: {}, pick: ['a'] })).toThrow(/pick/);
    expect(() => parse({ file: {} }, 'POST')).toThrow(/lecture \(GET\)/);
  });
});

describe('spécification et évolution', () => {
  it('OpenAPI : une réponse binaire ou un champ base64 rend la fonction utilisable, comme fichier', () => {
    const spec = readOpenApi({
      openapi: '3.0.0',
      info: { title: 'Mail', version: '1' },
      servers: [{ url: 'https://mail.test' }],
      paths: {
        '/export': { get: { responses: { '200': { content: { 'application/pdf': { schema: { type: 'string', format: 'binary' } } } } } } },
        '/att': { get: { responses: { '200': { content: { 'application/json': { schema: { type: 'object', properties: { size: { type: 'integer' }, data: { type: 'string', format: 'byte' } } } } } } } } },
        '/image': { get: { responses: { '200': { content: { 'image/png': {} } } } } },
      },
    });
    const by = (k: string) => spec.operations.find((o) => o.key === k)!;
    expect(by('GET /export')).toMatchObject({ eligible: true, file: {} });
    expect(by('GET /att')).toMatchObject({ eligible: true, file: { field: 'data', encoding: 'base64' } });
    expect(by('GET /image').eligible).toBe(false);
    const op = alignWithSpec({ id: 'pj', label: 'Pièce jointe', output: { file: { nameField: 'filename', types: ['data'] }, pick: ['x'] } } as never, by('GET /att'));
    expect(op.output).toEqual({ file: { field: 'data', encoding: 'base64', nameField: 'filename', types: ['data'] }, fields: ['size (integer)'] });
  });

  it('devenir (ou cesser d’être) une fonction « fichier » casse les outils existants', () => {
    const c = (output: unknown) => ConnectorSchema.parse({ id: 'docs', name: 'Docs', baseUrl: 'https://docs.test', operations: [{ id: 'lire', label: 'Lire', path: '/a', input: {}, output }] });
    expect(compareConnectors(c({}), c({ file: {} })).operations[0].breaking).toContain('renvoie désormais un fichier');
    expect(compareConnectors(c({ file: {} }), c({ file: { types: ['pdf'] } })).operations[0].breaking).toContain('types de fichiers acceptés modifiés');
    expect(compareConnectors(c({ file: { types: ['pdf'] } }), c({ file: {} })).operations[0].details).toContain('types de fichiers acceptés modifiés');
  });
});

describe('passerelle', () => {
  it('pièce jointe en base64url : décodée, reconnue, nommée ; le reste de la réponse suit ; trace du type', async () => {
    installMail();
    fetchMock.mockResolvedValueOnce(json({ size: CSV.byteLength, data: CSV.toString('base64url') }));
    const r = await callOperation('mail.piece_jointe', { message_id: 'm1', id: 'a1' }, { userId: alice.id, declared: ['mail.piece_jointe'], fileName: 'Relevé mars.txt' });
    expect(r.file).toMatchObject({ name: 'Relevé mars.txt', ext: 'txt', size: CSV.byteLength });
    expect(r.file!.data.equals(CSV)).toBe(true);
    expect(r.value).toEqual({ size: CSV.byteLength });
    expect(String(fetchMock.mock.calls[0][0])).toBe('https://mail.test/messages/m1/attachments/a1');
    expect(one<{ ok: number; file_type: string }>('SELECT ok, file_type FROM connector_calls ORDER BY id DESC LIMIT 1')).toEqual({ ok: 1, file_type: 'txt' });
  });

  it('réponse brute : acceptée quel que soit le type annoncé, refusée si le contenu ne convient pas', async () => {
    installMail();
    fetchMock.mockResolvedValueOnce(new Response(new Uint8Array(PDF), { headers: { 'content-type': 'application/octet-stream' } }));
    const r = await callOperation('mail.export', {}, { userId: alice.id, declared: ['mail.export'] });
    expect(r.file).toMatchObject({ name: 'fichier.pdf', mime: 'application/pdf' });
    expect(r.value).toBeNull();
    expect((fetchMock.mock.calls[0][1]?.headers as Record<string, string>).Accept).toBe('*/*');

    // Un CSV n'est pas permis par cette fonction (PDF et documents bureautiques seulement) ; un .xlsm jamais.
    fetchMock.mockResolvedValueOnce(new Response(new Uint8Array(CSV), { headers: { 'content-type': 'application/pdf' } }));
    await expect(callOperation('mail.export', {}, { userId: alice.id, declared: ['mail.export'] })).rejects.toMatchObject({ code: 'file' });
    fetchMock.mockResolvedValueOnce(new Response(new Uint8Array(zip({ '[Content_Types].xml': '<Types/>', 'xl/workbook.xml': '<w/>', 'xl/vbaProject.bin': OLE }))));
    await expect(callOperation('mail.export', {}, { userId: alice.id, declared: ['mail.export'] })).rejects.toThrow(/Fichier refusé par la Forge : document Office à macros/);
    expect(one<{ ok: number; error: string }>('SELECT ok, error FROM connector_calls ORDER BY id DESC LIMIT 1')).toMatchObject({ ok: 0, error: expect.stringContaining('macros') });
  });

  it('champ absent ou mal encodé : réponse illisible', async () => {
    installMail();
    fetchMock.mockResolvedValueOnce(json({ size: 3 }));
    await expect(callOperation('mail.piece_jointe', { message_id: 'm', id: 'a' }, { userId: alice.id, declared: ['mail.piece_jointe'] })).rejects.toThrow(/sans fichier/);
    fetchMock.mockResolvedValueOnce(json({ data: 'pas du base64 !' }));
    await expect(callOperation('mail.piece_jointe', { message_id: 'm', id: 'a' }, { userId: alice.id, declared: ['mail.piece_jointe'] })).rejects.toThrow(/mal encodé/);
  });

  it("essai de la console : description du fichier reconnu, jamais son contenu", async () => {
    installMail();
    fetchMock.mockResolvedValueOnce(new Response(new Uint8Array(DOCX)));
    const as = await session('admin');
    const res = await as('POST', '/api/admin/connectors/test', { operation: 'mail.export', input: {} });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().file).toEqual({ name: 'fichier.docx', type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size: DOCX.byteLength });
    expect(res.body).not.toContain(DOCX.toString('base64'));
  });
});

describe('agent IA', () => {
  it('reçoit la description et le texte extrait, jamais le fichier', async () => {
    installMail();
    const [fn] = forgeFunctions([{ kind: 'connector', operation: 'mail.export' }]);
    fetchMock.mockResolvedValueOnce(new Response(new Uint8Array(DOCX)));
    const out = (await fn.execute({}, { user: alice, agentId: 'a', conversationId: 'c' })) as Record<string, unknown>;
    expect(out).toEqual({ fichier: { nom: 'fichier.docx', type: 'Word', taille_octets: DOCX.byteLength }, texte: 'Bonjour facture' });
    fetchMock.mockResolvedValueOnce(new Response(new Uint8Array(Buffer.from('%PDF-1.4\n%%EOF'))));
    expect(await fn.execute({}, { user: alice, agentId: 'a', conversationId: 'c' })).toMatchObject({ texte: null, note: expect.stringContaining('non extractible') });
  });
});

describe('workflow', () => {
  const plan = (withSave = true) => ({
    name: 'Pièces jointes',
    trigger: { type: 'manual', inputs: [] },
    locations: [{ id: 'sortie', label: 'Pièces jointes', access: 'read_write' }],
    steps: [
      {
        id: 'pj',
        type: 'connector',
        operation: 'mail.piece_jointe',
        input: { message_id: lit('m1'), id: lit('a1') },
        ...(withSave ? { save_to: 'sortie', save_path: lit('releves/mars.csv') } : {}),
      },
      ...(withSave ? [{ id: 'lecture', type: 'read_file', location: 'sortie', path: ref('steps.pj.fichier.chemin'), as: 'csv' }] : []),
    ],
  });

  it('vérification : un fichier renvoyé doit être déposé quelque part', () => {
    installMail();
    expect(verifyPlan(PlanSchema.parse(plan(false))).issues.map((e) => e.message).join(' | ')).toMatch(/renvoie un fichier : choisissez l'emplacement/);
    const v = verifyPlan(PlanSchema.parse(plan()));
    expect(v.issues.filter((i) => i.severity === 'error')).toEqual([]);
    expect(v.summary.map((l) => l.text).join('\n')).toContain('le fichier renvoyé est déposé dans « Pièces jointes »');
  });

  it('dépôt dans l’emplacement (jamais en simulation), puis lecture par la carte suivante', async () => {
    installMail();
    const asAdmin = await session('admin');
    await asAdmin('POST', '/api/admin/file-roots', { id: 'sortie', label: 'sortie', path: join(base, 'sortie'), access: 'read_write', openToAll: true });
    const as = await session('alice');
    const id = (await as('POST', '/api/workflows', { plan: plan() })).json().id as string;
    expect((await as('PUT', `/api/workflows/${id}/bindings/sortie`, { rootId: 'sortie' })).statusCode).toBe(200);
    const launch = async (mode: 'real' | 'simulation') => {
      fetchMock.mockResolvedValueOnce(json({ size: CSV.byteLength, data: CSV.toString('base64url') }));
      const runId = (await as('POST', `/api/workflows/${id}/runs`, { mode, confirm: true })).json().runId as number;
      await waitForRun(runId);
      return (await as('GET', `/api/workflow-runs/${runId}`)).json();
    };

    const sim = await launch('simulation');
    expect(sim.status, JSON.stringify(sim)).toBe('failure'); // rien n'est déposé : la lecture qui suit ne trouve pas le fichier
    expect(existsSync(join(base, 'sortie', 'releves'))).toBe(false);

    const real = await launch('real');
    expect(real.status, JSON.stringify(real)).toBe('success');
    expect(readFileSync(join(base, 'sortie', 'releves', 'mars.csv')).equals(CSV)).toBe(true);
    const step = real.steps.find((s: { stepId: string }) => s.stepId === 'pj');
    expect(step.output).toMatchObject({ fichier: { nom: 'mars.csv', chemin: 'releves/mars.csv', emplacement: 'sortie', type: 'csv', taille: CSV.byteLength, simule: false }, reponse: { size: CSV.byteLength } });
  });
});
