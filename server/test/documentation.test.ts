/** Documentation fonctionnelle : rédaction à la publication, relecture, modification, publication sans, rattrapage. */
import { beforeAll, describe, expect, it } from 'vitest';
import { seedUsers, type User } from '../src/core/auth.ts';
import { type Capabilities } from '../src/core/capabilities.ts';
import { getDb, one, run } from '../src/core/db.ts';
import { sha256 } from '../src/core/dependencies.ts';
import { currentPolicy } from '../src/core/policy.ts';
import { summarize } from '../src/checks/types.ts';
import { buildApp } from '../src/http/server.ts';
import { loadModules } from '../src/modules/registry.ts';
import { packageHtml } from '../src/packaging/html.ts';
import { checkDoc, DOC_SECTIONS } from '../src/pipeline/documentation.ts';
import {
  cancelPublish,
  createDocSession,
  pendingJob,
  publishWithoutDoc,
  recoverInterruptedSessions,
  requestPublish,
  resumeSession,
  reviseDoc,
  sendMessage,
  sessionView,
  stopSession,
  toolDoc,
  validateDoc,
} from '../src/pipeline/orchestrator.ts';

const CAPS: Capabilities = {
  slots: [],
  settings: false,
  connectors: [],
  stores: [{ id: 'parametrage', type: 'data', scope: 'shared', edit: 'owner', label: 'Paramétrage', required: true }],
};
const page = `<!doctype html><html lang="fr"><head><title>Outil</title></head><body><button id="b">Calculer</button><script>\nforge.data('parametrage').list();\n</script></body></html>`;
const artifact = () => packageHtml(page, [], currentPolicy().content, 'test', CAPS);
const preview = (id: number) => `preview/${id}`;
const PUBLISH = { name: 'Calcul des primes', description: 'Calcule les primes', visibility: 'public' as const, previewConfirmed: true };

let alice: User;
let bob: User;
let seq = 0;

/** Session « prête à publier » (essai contrôlé), sans passer par la fabrication. */
function readySession(description = 'Calcule les primes des commerciaux'): string {
  const id = `doc-${++seq}`;
  run(
    `INSERT INTO gen_sessions (id, user_id, module_id, card_id, skill_id, status, description, plan, mode)
     VALUES (?, ?, 'web-app', 'mini-app', 'html-app-generic', 'ready', ?, ?, 'new')`,
    [id, alice.id, description, JSON.stringify({ toolName: 'Calcul des primes', summary: 'Calcule les primes à partir du paramétrage.', toolDescription: 'Primes' })],
  );
  const content = artifact();
  const a = run(`INSERT INTO gen_attempts (session_id, attempt, provider, model, draft, artifact, sha256, report, status) VALUES (?, 1, 'mock', 'mock', ?, ?, ?, ?, 'green')`, [
    id,
    page,
    content,
    sha256(content),
    JSON.stringify(summarize([], 1, 1)),
  ]);
  run('UPDATE gen_sessions SET final_attempt_id = ? WHERE id = ?', [Number(a.lastInsertRowid), id]);
  return id;
}

const view = (id: string) => sessionView(id, alice, true, preview);
const docCalls = (id: string) => one<{ n: number }>("SELECT COUNT(*) AS n FROM llm_calls WHERE session_id = ? AND purpose = 'doc'", [id])!.n;

beforeAll(async () => {
  getDb();
  seedUsers();
  await loadModules();
  alice = one<User>("SELECT id, username, display_name, role, active FROM users WHERE username = 'alice'")!;
  bob = one<User>("SELECT id, username, display_name, role, active FROM users WHERE username = 'bob'")!;
});

describe('documentation fonctionnelle', () => {
  it('plan imposé : sections manquantes repérées, bloc ```markdown retiré', () => {
    const ok = checkDoc(['```markdown', '# Outil', ...DOC_SECTIONS.map((s) => `## ${s}\ntexte`), '```'].join('\n'));
    expect(ok.missing).toEqual([]);
    expect(ok.markdown.startsWith('# Outil')).toBe(true);
    expect(checkDoc('# Outil\n## À quoi sert cet outil\nx').missing).toContain('Paramétrages');
  });

  it("publication : rédaction suivie pas à pas, relecture, modification par l'IA, retouche, publication", async () => {
    const id = readySession();
    requestPublish(id, alice, PUBLISH);
    expect(view(id).status).toBe('generating');
    await pendingJob(id);
    let v = view(id);
    expect(v.status).toBe('doc_review');
    expect(v.docStep).toBe(true);
    expect(v.publishRequest).toEqual({ name: 'Calcul des primes', visibility: 'public' });
    for (const s of DOC_SECTIONS) expect(v.doc!.markdown).toContain(`## ${s}`);
    // L'IA a reçu les accès déclarés (espace commun, modifiable par le concepteur seul).
    expect(v.doc!.markdown).toMatch(/Paramétrage.*modifiable par le concepteur seul/);
    const msg = v.messages.at(-1)!;
    expect(msg.kind).toBe('doc');
    const log = msg.data!.log as { label: string; state: string; details?: string[] }[];
    expect(log.map((st) => st.label)).toEqual(["Lecture de l'outil et de ses accès", "Rédaction de la documentation par l'IA", 'Vérification de la documentation']);
    expect(log[1].details!.join(' ')).toMatch(/\d+ mots rédigés/);
    expect(docCalls(id)).toBe(1);
    expect(v.canWrite).toBe(true); // la conversation reste ouverte pour modifier l'outil lui-même

    reviseDoc(id, alice, 'Ajoute un exemple chiffré');
    await pendingJob(id);
    v = view(id);
    expect(v.status).toBe('doc_review');
    expect(v.doc!.markdown).toContain('Modification prise en compte : Ajoute un exemple chiffré');

    const edited = `${v.doc!.markdown}\n\nRetouche du concepteur.`;
    const { toolId } = validateDoc(id, alice, edited);
    expect(view(id).status).toBe('published');
    const d = toolDoc(toolId, bob); // lisible par tous ceux qui voient l'outil
    expect(d.markdown).toBe(edited);
    expect(d.canEdit).toBe(false);
    expect(d.updatedBy).toBe(alice.display_name);
  });

  it('IA en panne : publication sans documentation, puis rattrapage depuis le volet de l’outil', async () => {
    const id = readySession('Calcule les primes [[mock:doc-panne]]');
    requestPublish(id, alice, PUBLISH);
    await pendingJob(id);
    let v = view(id);
    expect(v.status).toBe('error');
    expect(v.docStep).toBe(true);
    expect(v.messages.at(-1)!.data).toMatchObject({ phase: 'doc', retry: true });
    const { toolId } = publishWithoutDoc(id, alice);
    expect(toolDoc(toolId, alice).markdown).toBeNull();

    // Rattrapage : le panne est passée (demande d'origine corrigée), le concepteur lance la rédaction.
    run("UPDATE tool_versions SET prompt = '{}' WHERE tool_id = ?", [toolId]);
    expect(() => createDocSession(toolId, bob)).toThrow(/introuvable/);
    const sid = createDocSession(toolId, alice);
    expect(createDocSession(toolId, alice)).toBe(sid); // une seule demande en cours par version
    expect(toolDoc(toolId, alice).pending).toEqual({ sessionId: sid, status: 'generating' });
    await pendingJob(sid);
    v = sessionView(sid, alice, true, preview);
    expect(v.mode).toBe('doc');
    expect(v.status).toBe('doc_review');
    expect(v.canWrite).toBe(false);
    expect(v.docVersion).toBe(1);
    expect(() => sendMessage(sid, alice, 'change le bouton')).toThrow(/champ prévu/);
    validateDoc(sid, alice);
    expect(toolDoc(toolId, alice).markdown).toContain('## Utilisation pas à pas');
    expect(toolDoc(toolId, alice).pending).toBeNull();

    // Version suivante : l'ancienne documentation est reprise, avec les nouveautés.
    const c = artifact();
    run(
      `INSERT INTO tool_versions (tool_id, version, content, source, sha256, mime_type, file_name, prompt, provider, model, skill_id, skill_version, policy_version, deps_version, report, created_by)
       VALUES (?, 2, ?, ?, ?, 'text/html', 'outil.html', '{}', 'mock', 'mock', 'html-app-generic', 0, 0, 0, '{}', ?)`,
      [toolId, c, page, sha256(c), alice.id],
    );
    run('UPDATE tools SET current_version = 2 WHERE id = ?', [toolId]);
    const s2 = createDocSession(toolId, alice);
    await pendingJob(s2);
    expect(sessionView(s2, alice, true, preview).doc!.markdown).toContain('## Nouveautés de cette version');
  });

  it('format non respecté : un second essai, en signalant les sections manquantes', async () => {
    const id = readySession('Calcule les primes [[mock:doc-format]]');
    requestPublish(id, alice, PUBLISH);
    await pendingJob(id);
    const v = view(id);
    expect(v.status).toBe('doc_review');
    expect(docCalls(id)).toBe(2);
    const log = v.messages.at(-1)!.data!.log as { state: string; details?: string[] }[];
    expect(log.find((st) => st.state === 'warning')!.details![0]).toMatch(/Sections manquantes/);
  });

  it('arrêt, reprise, redémarrage du serveur ; retour à l’essai sans perdre la documentation', async () => {
    const id = readySession('Calcule les primes [[mock:slow]]');
    requestPublish(id, alice, PUBLISH);
    stopSession(id, alice);
    await pendingJob(id);
    let v = view(id);
    expect(v.status).toBe('stopped');
    expect(v.docStep).toBe(true);
    expect(v.messages.at(-1)!.data!.phase).toBe('doc');
    resumeSession(id, alice);
    await pendingJob(id);
    expect(view(id).status).toBe('doc_review');

    // Arrêt du serveur pendant une modification : la reprise relance la même modification.
    reviseDoc(id, alice, 'Plus court');
    await pendingJob(id);
    run("UPDATE gen_sessions SET status = 'generating' WHERE id = ?", [id]);
    recoverInterruptedSessions();
    v = view(id);
    expect(v.status).toBe('stopped');
    expect(v.messages.at(-1)!.data!.phase).toBe('doc');
    resumeSession(id, alice);
    await pendingJob(id);
    expect(view(id).doc!.markdown).toContain('Modification prise en compte : Plus court');

    // Retour à l'essai (changer le nom…) puis nouvelle demande : documentation reprise, sans appel à l'IA.
    const calls = docCalls(id);
    cancelPublish(id, alice);
    expect(view(id).status).toBe('ready');
    requestPublish(id, alice, { ...PUBLISH, name: 'Primes 2027' });
    v = view(id);
    expect(v.status).toBe('doc_review');
    expect(v.publishRequest!.name).toBe('Primes 2027');
    expect(docCalls(id)).toBe(calls);
  });

  it('API : lecture pour tous, retouche et rédaction réservées au concepteur', async () => {
    const id = readySession();
    requestPublish(id, alice, PUBLISH);
    await pendingJob(id);
    const { toolId } = validateDoc(id, alice);
    const app = await buildApp();
    const as = async (username: string) => {
      const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: username } });
      const cookies = { forge_sid: login.cookies.find((c) => c.name === 'forge_sid')!.value };
      return (method: 'GET' | 'PUT' | 'POST', url: string, payload?: Record<string, unknown>) => app.inject({ method, url, cookies, ...(payload ? { payload } : {}) });
    };
    const a = await as('alice');
    const b = await as('bob');
    expect((await b('GET', `/api/tools/${toolId}/doc`)).json().markdown).toContain('# Calcul des primes');
    expect((await b('PUT', `/api/tools/${toolId}/doc`, { version: 1, markdown: 'piraté' })).statusCode).toBe(404);
    expect((await b('POST', `/api/tools/${toolId}/doc/draft`, {})).statusCode).toBe(404);
    const r = await a('PUT', `/api/tools/${toolId}/doc`, { version: 1, markdown: '# Calcul des primes\n\nTexte retouché.' });
    expect(r.statusCode).toBe(200);
    expect(r.json().markdown).toBe('# Calcul des primes\n\nTexte retouché.');
    expect((await a('GET', `/api/tools/${toolId}`)).json().versions[0].hasDoc).toBeTruthy();
  });
});
