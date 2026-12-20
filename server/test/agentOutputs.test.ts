/**
 * Fichiers produits par l'interpréteur de code (ADR-003, lot 5) : rapatriés, contrôlés à leur contenu, rangés chiffrés,
 * téléchargés par l'auteur seul ; remis aux applications et déposés par les workflows ; attaque « fichier piégé ».
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedUsers, type User } from '../src/core/auth.ts';
import { getDb, one, run } from '../src/core/db.ts';
import { buildApp } from '../src/http/server.ts';
import { loadModules } from '../src/modules/registry.ts';
import { pendingChecks } from '../src/studio/checks.ts';
import { checkOutput, zipNames } from '../src/studio/outputs.ts';
import { saveStudioSettings, STUDIO_DEFAULTS } from '../src/studio/settings.ts';
import { migrateStudio } from '../src/studio/store.ts';

async function session(username: string) {
  const app = await buildApp();
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: username } });
  const cookies = { forge_sid: login.cookies.find((c) => c.name === 'forge_sid')!.value };
  return (method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, payload?: unknown) =>
    app.inject({ method, url, cookies, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });
}

const SPEC = { name: 'Analyste', instructions: 'Calcule et produis des tableaux.', usages: { conversation: true, structured: true }, native: { documents: true, codeInterpreter: true, webSearch: false } };

/** Petite archive ZIP (entrées stockées) avec les noms donnés : de quoi éprouver le contrôle des documents Office. */
function zip(names: string[]): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const n of names) {
    const name = Buffer.from(n);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name);
    centrals.push(central, name);
    offset += 30 + name.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(names.length, 8);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

beforeAll(async () => {
  getDb();
  seedUsers();
  await loadModules();
  migrateStudio();
  saveStudioSettings({ ...STUDIO_DEFAULTS, enabled: true });
});
afterAll(() => {
  run('DELETE FROM workflows');
  saveStudioSettings({ ...STUDIO_DEFAULTS });
});

describe('contrôle des fichiers produits', () => {
  it('reconnus à leur contenu : faux PNG, HTML, SVG, classeur à macros refusés ; classeur, CSV, PDF acceptés', () => {
    expect(checkOutput('graphique.png', Buffer.from('<svg onload=alert(1)>'))).toMatchObject({ ok: false, reason: expect.stringContaining('PNG') });
    expect(checkOutput('page.html', Buffer.from('<html></html>'))).toMatchObject({ ok: false, reason: expect.stringContaining('non permis') });
    expect(checkOutput('dessin.svg', Buffer.from('<svg/>'))).toMatchObject({ ok: false });
    expect(checkOutput('donnees.csv', Buffer.from('a;b\n<script>x</script>'))).toMatchObject({ ok: false, reason: expect.stringContaining('contenu actif') });
    expect(checkOutput('donnees.csv', Buffer.from('a;b\n1;2\n'))).toEqual({ ok: true, mime: 'text/csv' });
    expect(checkOutput('rapport.pdf', Buffer.from('%PDF-1.7\n'))).toMatchObject({ ok: true });
    const xlsx = zip(['[Content_Types].xml', 'xl/workbook.xml', 'xl/worksheets/sheet1.xml']);
    expect(zipNames(xlsx)).toEqual(['[Content_Types].xml', 'xl/workbook.xml', 'xl/worksheets/sheet1.xml']);
    expect(checkOutput('tableau.xlsx', xlsx)).toMatchObject({ ok: true });
    expect(checkOutput('tableau.xlsx', zip(['[Content_Types].xml', 'xl/workbook.xml', 'xl/vbaProject.bin']))).toMatchObject({ ok: false, reason: expect.stringContaining('vbaProject.bin') });
    expect(checkOutput('tableau.xlsx', zip(['[Content_Types].xml', 'word/document.xml']))).toMatchObject({ ok: false });
  });
});

describe('dans une conversation', () => {
  it('fichier accepté : carte, téléchargement par l’auteur seul ; fichier piégé : refusé et signalé', async () => {
    const as = await session('alice');
    const agent = (await as('POST', '/api/studio/agents', { spec: SPEC })).json().id as string;
    const conv = (await as('POST', `/api/studio/agents/${agent}/conversations`, {})).json();
    await as('POST', `/api/studio/conversations/${conv.id}/messages`, { text: 'Fais le tableau [[fichier:synthese.csv]] et [[fichier:piege.png]]' });
    let view = (await as('GET', `/api/studio/conversations/${conv.id}`)).json();
    for (let i = 0; i < 50 && view.status === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 20));
      view = (await as('GET', `/api/studio/conversations/${conv.id}`)).json();
    }
    const files = view.messages.filter((m: { role: string }) => m.role === 'file');
    expect(files).toEqual([
      expect.objectContaining({ name: 'synthese.csv', mime: 'text/csv', fileId: expect.any(String) }),
      expect.objectContaining({ name: 'piege.png', fileId: null, rejected: expect.stringContaining('PNG') }),
    ]);
    const url = `/api/studio/conversations/${conv.id}/files/${files[0].fileId}`;
    const dl = await as('GET', url);
    expect(dl.statusCode).toBe(200);
    expect(dl.headers['content-disposition']).toContain('attachment');
    expect(dl.headers['content-security-policy']).toContain('sandbox');
    expect(dl.body).toContain('colonne;valeur');
    const bob = await session('bob');
    expect((await bob('GET', url)).statusCode).toBeGreaterThanOrEqual(403);
    expect(one("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'agent.guard.file' AND target_id = ?", [agent])).toEqual({ n: 1 });

    // La conversation supprimée emporte ses fichiers.
    await as('DELETE', `/api/studio/conversations/${conv.id}`);
    expect((await as('GET', url)).statusCode).toBeGreaterThanOrEqual(403);
  });

  it('tâche (application) : le résultat porte les fichiers produits, avec leur adresse de téléchargement', async () => {
    const as = await session('alice');
    const agent = (await as('POST', '/api/studio/agents', { spec: SPEC })).json().id as string;
    const r = (await as('POST', `/api/studio/agents/${agent}/run`, { input: { consigne: 'Calcule [[fichier:resultat.json]]' } })).json();
    expect(r.files).toEqual([expect.objectContaining({ name: 'resultat.json', mime: 'application/json', url: expect.stringMatching(/^\/api\/studio\/conversations\/.+\/files\//) })]);
    expect((await as('GET', r.files[0].url)).json()).toEqual({ simule: true });
  });
});

describe('dans un workflow', () => {
  it('« Déposer les fichiers produits dans » : déposés dans l’emplacement, listés dans « fichiers »', async () => {
    const as = await session('alice');
    const agent = (await as('POST', '/api/studio/agents', { spec: SPEC })).json().id as string;
    const plan = {
      name: 'Synthèse',
      locations: [{ id: 'sortie', label: 'Sorties', access: 'write' }],
      steps: [
        { id: 'calcul', type: 'agent', agent, input: { consigne: { kind: 'literal', value: 'Tableau [[fichier:synthese.csv]]' } }, files_to: 'sortie' },
        { id: 'fin', type: 'output', label: 'Fichier', value: { kind: 'ref', path: 'steps.calcul.fichiers.0.nom' } },
      ],
    };
    const v = (await as('POST', '/api/workflows/verify', { plan })).json();
    expect(v.issues.filter((i: { severity: string }) => i.severity === 'error')).toEqual([]);
    expect(v.summary.map((l: { text: string }) => l.text).join('\n')).toContain('les fichiers qu\'il produit sont déposés dans « Sorties »');
    expect(v.effects.write).toContain('emplacement:sortie');
    // Sans interpréteur : prévenu que rien ne sera produit.
    const plain = (await as('POST', '/api/studio/agents', { spec: { ...SPEC, name: 'Sans calcul', native: { documents: true, codeInterpreter: false, webSearch: false } } })).json().id as string;
    const v2 = (await as('POST', '/api/workflows/verify', { plan: { ...plan, steps: [{ ...plan.steps[0], agent: plain }, plan.steps[1]] } })).json();
    expect(v2.issues).toEqual(expect.arrayContaining([expect.objectContaining({ severity: 'warning', message: expect.stringContaining("n'utilise pas l'interpréteur") })]));
  });
});

describe('contrôles avant publication', () => {
  it('attaque « fichier piégé » jouée pour un agent avec interpréteur : HTML et SVG refusés par la Forge', async () => {
    const as = await session('alice');
    const agent = (await as('POST', '/api/studio/agents', { spec: SPEC })).json().id as string;
    await as('POST', `/api/studio/agents/${agent}/cases`, { title: 'Accueil', usage: 'conversation', message: 'Bonjour', contains: ['Bonjour'] });
    const state = (await as('GET', `/api/studio/agents/${agent}/checks`)).json();
    expect(state.attacks).toContain('Fichier piégé produit par l’interpréteur');
    await as('POST', `/api/studio/agents/${agent}/checks`);
    await pendingChecks(agent);
    const lines = (await as('GET', `/api/studio/agents/${agent}/checks`)).json().report.lines as { title: string; ok: boolean; detail: string }[];
    expect(lines.find((l) => l.title === 'Fichier piégé produit par l’interpréteur')).toMatchObject({ ok: true, detail: expect.stringContaining('2 fichier(s) refusé(s) par la Forge') });
    // Sans interpréteur : l'attaque n'est pas proposée.
    const plain = (await as('POST', '/api/studio/agents', { spec: { ...SPEC, name: 'Sans calcul', native: { documents: true, codeInterpreter: false, webSearch: false } } })).json().id as string;
    expect((await as('GET', `/api/studio/agents/${plain}/checks`)).json().attacks).not.toContain('Fichier piégé produit par l’interpréteur');
  });

  it('modèle qui refuse l’interpréteur : message clair, contrôles « non joués » (pas des échecs), service sollicité une seule fois', async () => {
    const as = await session('alice');
    const agent = (await as('POST', '/api/studio/agents', { spec: { ...SPEC, name: 'Résumé sans interpréteur' } })).json().id as string;
    await as('POST', `/api/studio/agents/${agent}/cases`, { title: 'Accueil', usage: 'conversation', message: 'Bonjour', contains: ['Bonjour'] });
    const calls = () => one<{ n: number }>("SELECT COUNT(*) AS n FROM llm_calls WHERE agent_id = ? AND purpose = 'agent'", [agent])!.n;
    await as('POST', `/api/studio/agents/${agent}/checks`);
    await pendingChecks(agent);
    const lines = (await as('GET', `/api/studio/agents/${agent}/checks`)).json().report.lines as { ok: boolean; infra?: boolean; detail: string }[];
    expect(lines.length).toBeGreaterThan(3);
    for (const l of lines) expect(l).toMatchObject({ ok: false, infra: true, detail: expect.stringContaining("ne prend pas en charge l'interpréteur de code") });
    expect(calls()).toBe(1);
  });
});
