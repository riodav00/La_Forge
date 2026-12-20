/** Moteur des fichiers de prompts (core/promptTemplates.ts) et contrôle des fichiers du dépôt (dossier prompts/). */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PROMPTS_DIR, ROOT } from '../src/core/paths.ts';
import { seedUsers } from '../src/core/auth.ts';
import { getDb } from '../src/core/db.ts';
import { buildApp } from '../src/http/server.ts';
import { afterAll, describe, expect, it } from 'vitest';
import { loadPromptFile, loadPrompts, parseTemplate, promptInventory, renderPrompt } from '../src/core/promptTemplates.ts';

const dir = mkdtempSync(join(tmpdir(), 'forge-prompts-'));
function file(name: string, body: string) {
  const path = join(dir, `${name}.yaml`);
  writeFileSync(path, body);
  return path;
}

afterAll(() => loadPrompts()); // rend le cache du dépôt aux autres tests du fichier

describe('syntaxe', () => {
  it('variables, conditions imbriquées avec « else », texte exact (espaces et lignes vides conservés)', () => {
    const d = mkdtempSync(join(tmpdir(), 'forge-prompts-'));
    writeFileSync(
      join(d, 't.yaml'),
      [
        'id: t',
        'title: Test',
        'description: Test du moteur.',
        'usedBy: test',
        'variables:',
        '  nom: un nom',
        '  a: condition a',
        '  b: condition b',
        'texts:',
        '  system: |-',
        '    Bonjour {{nom}} !',
        '      indenté {{nom}}',
        '',
        '    {{#if a}}A{{#if b}} et B{{else}} sans B{{/if}}{{else}}ni A{{/if}}',
        '    {{#if b}}ligne B{{/if}}',
        '    fin   ',
      ].join('\n'),
    );
    loadPrompts(d);
    expect(renderPrompt('t', 'system', { nom: 'Léa', a: true, b: '' })).toBe('Bonjour Léa !\n  indenté Léa\n\nA sans B\n\nfin   ');
    expect(renderPrompt('t', 'system', { nom: 3, a: ['x'], b: 'oui' })).toBe('Bonjour 3 !\n  indenté 3\n\nA et B\nligne B\nfin   ');
    expect(renderPrompt('t', 'system', { nom: '', a: [], b: 0 })).toBe('Bonjour  !\n  indenté \n\nni A\n\nfin   ');
  });

  it('« {{…} } » qui n’est pas une variable reste du texte (modèles des workflows cités dans un prompt)', () => {
    const { nodes, names } = parseTemplate('Rapport {{inputs.annee}} - {{fichier.name}} {{ nom }} {{Nom}} {{#each x}}');
    expect([...names]).toEqual([]);
    expect(nodes).toEqual([{ kind: 'text', value: 'Rapport {{inputs.annee}} - {{fichier.name}} {{ nom }} {{Nom}} {{#each x}}' }]);
  });

  it('une valeur n’est jamais réinterprétée (une variable qui contient « {{x}} » reste telle quelle)', () => {
    const d = mkdtempSync(join(tmpdir(), 'forge-prompts-'));
    writeFileSync(join(d, 'v.yaml'), 'id: v\ntitle: T\ndescription: D\nusedBy: test\nvariables:\n  x: x\ntexts:\n  system: "<{{x}}>"\n');
    loadPrompts(d);
    expect(renderPrompt('v', 'system', { x: '{{x}} {{#if x}}' })).toBe('<{{x}} {{#if x}}>');
  });
});

describe('erreurs détectées', () => {
  const head = 'title: T\ndescription: D\nusedBy: test\n';
  it.each([
    ['inconnue', `id: inconnue\n${head}variables: {}\ntexts:\n  system: "{{nom}}"\n`, /variable \{\{nom\}\} non déclarée/],
    ['inutilisee', `id: inutilisee\n${head}variables:\n  nom: x\ntexts:\n  system: "rien"\n`, /jamais utilisée\(s\) : nom/],
    ['ouvert', `id: ouvert\n${head}variables:\n  a: x\ntexts:\n  system: "{{#if a}}A"\n`, /jamais fermé/],
    ['ferme', `id: ferme\n${head}texts:\n  system: "A{{/if}}"\n`, /\{\{\/if\}\} sans \{\{#if\}\} ouvert/],
    ['sinon', `id: sinon\n${head}texts:\n  system: "A{{else}}"\n`, /\{\{else\}\} sans \{\{#if\}\} ouvert/],
    ['autre-nom', `id: pas-le-nom\n${head}texts:\n  system: "A"\n`, /doit être le nom du fichier/],
    ['incomplet', 'id: incomplet\ntexts:\n  system: "A"\n', /title/],
    ['illisible', 'id: [\n', /YAML illisible/],
  ])('%s', (name, body, error) => {
    expect(() => loadPromptFile(file(name, body))).toThrow(error);
  });

  it('au rendu : variable ou condition non fournie, texte ou prompt absent', () => {
    const d = mkdtempSync(join(tmpdir(), 'forge-prompts-'));
    writeFileSync(join(d, 'r.yaml'), `id: r\n${head}variables:\n  a: x\n  b: y\ntexts:\n  system: "{{#if a}}{{b}}{{/if}}"\n`);
    loadPrompts(d);
    expect(() => renderPrompt('r', 'system', { b: 'x' })).toThrow(/condition \{\{#if a\}\} sans valeur/);
    expect(() => renderPrompt('r', 'system', { a: true })).toThrow(/variable \{\{b\}\} non fournie/);
    expect(renderPrompt('r', 'system', { a: false })).toBe('');
    expect(() => renderPrompt('r', 'user', {})).toThrow(/texte « user » absent/);
    expect(() => renderPrompt('absent', 'system', {})).toThrow(/introuvable/);
  });
});

describe('fichiers du dépôt', () => {
  it('tous se chargent et sont cohérents (variables déclarées et utilisées, blocs fermés)', () => {
    const all = loadPrompts();
    expect(all.size).toBeGreaterThan(0);
    for (const [id, c] of all) {
      expect(c.file.description.length, id).toBeGreaterThan(20);
      expect(Object.keys(c.file.texts).length, id).toBeGreaterThan(0);
    }
    expect(promptInventory().length).toBeGreaterThan(0);
  });

  it('« usedBy » désigne un fichier qui utilise bien le prompt, et LISEZMOI.md le présente', () => {
    const readme = readFileSync(join(PROMPTS_DIR, 'LISEZMOI.md'), 'utf8');
    for (const [id, c] of loadPrompts()) {
      const source = resolve(ROOT, c.file.usedBy.split(/[\s,(]/)[0]);
      expect(existsSync(source), `${id} : ${source}`).toBe(true);
      expect(readFileSync(source, 'utf8'), `${id} : renderPrompt('${id}', …) dans ${source}`).toContain(`renderPrompt('${id}'`);
      expect(readme, `${id} absent du tableau de LISEZMOI.md`).toContain(`| \`${id}.yaml\` |`);
    }
  });
});

describe('consultation dans l’administration (lecture seule)', () => {
  async function session(username: string) {
    getDb();
    seedUsers();
    const app = await buildApp();
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: username } });
    const cookies = { forge_sid: login.cookies.find((c) => c.name === 'forge_sid')!.value };
    return (method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string) => app.inject({ method, url, cookies });
  }

  it('réservée aux administrateurs ; aucune modification possible', async () => {
    const alice = await session('alice');
    expect((await alice('GET', '/api/admin/prompts')).statusCode).toBe(403);
    const admin = await session('admin');
    for (const method of ['PUT', 'POST', 'DELETE'] as const) expect((await admin(method, '/api/admin/prompts')).statusCode).toBe(404);
  });

  it('chaque prompt tel que chargé : description, variables, textes, commentaires du fichier', async () => {
    const admin = await session('admin');
    const r = await admin('GET', '/api/admin/prompts');
    expect(r.statusCode).toBe(200);
    const body = r.json() as { loadedAt: string | null; prompts: { id: string; fileName: string; notes: string; variables: { name: string }[]; texts: { name: string; note: string; template: string }[] }[] };
    const loaded = loadPrompts();
    expect(body.prompts.map((p) => p.id).sort()).toEqual([...loaded.keys()].sort());
    for (const p of body.prompts) {
      const c = loaded.get(p.id)!;
      expect(p.fileName).toBe(`prompts/${p.id}.yaml`);
      expect(p.variables.map((v) => v.name)).toEqual(Object.keys(c.file.variables));
      expect(Object.fromEntries(p.texts.map((t) => [t.name, t.template]))).toEqual(c.file.texts);
      expect(p.notes.length, `${p.id} : commentaire d'en-tête`).toBeGreaterThan(20);
    }
    const fabrication = body.prompts.find((p) => p.id === 'app.fabrication')!;
    expect(fabrication.notes).toContain('===MANIFESTE===');
    expect(fabrication.texts.find((t) => t.name === 'bibliotheque')!.note).toBe('Une bibliothèque disponible (règle 6).');
  });
});

describe('relances (textes autrefois écrits dans le code)', () => {
  it('rendent exactement les phrases attendues', () => {
    expect(renderPrompt('workflow.commun', 'relance_analyse', { coupee: true, detail: '' })).toBe('Ta réponse a été coupée : elle était trop longue. Reste bref (le plan détaillé viendra après).');
    expect(renderPrompt('workflow.commun', 'relance_analyse', { coupee: false, detail: 'x' })).toBe("Ta réponse n'était pas un JSON conforme (x).");
    expect(renderPrompt('workflow.commun', 'relance_plan', { coupee: false, detail: 'x' })).toBe(`Ta réponse n'était pas un JSON exploitable (x). Renvoie UNIQUEMENT {"plan": {…}}.`);
    expect(renderPrompt('workflow.commun', 'relance_controles', { points: '- a\n- b' })).toBe(
      'Le plan proposé ne passe pas les contrôles de la Forge :\n- a\n- b\n\nCorrige ces points sans rien changer d\'autre et renvoie le plan COMPLET, au même format : {"plan": {…}}.',
    );
    expect(renderPrompt('workflow.commun', 'correction', { detail: 'p' })).toBe("\n\n## CORRECTION\np\nRéponds UNIQUEMENT par l'objet JSON demandé.");
    expect(renderPrompt('workflow.commun', 'correction_rejouee', { detail: 'p' })).toBe('CORRECTION — p');
    expect(renderPrompt('agent.conception', 'correction', { probleme: 'p' })).toBe('\n\nTa réponse précédente était invalide (p). Corrige-la en respectant exactement le format JSON demandé.');
    expect(renderPrompt('connecteur.assistant', 'correction', { erreurs: 'e1\ne2' })).toBe('CORRECTION — la définition est refusée par le catalogue :\ne1\ne2\nRenvoie la définition complète corrigée (JSON).');
    expect(renderPrompt('app.fabrication', 'code_inchange')).toMatch(/^Le code renvoyé est identique/);
  });
});
