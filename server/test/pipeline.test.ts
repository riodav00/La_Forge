/**
 * Pipeline de bout en bout avec le LLM simulé et un vrai navigateur headless (Edge/Chrome).
 * Couvre le scénario d'acceptation (§11) et les refus attendus.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedUsers, signToken, type User } from '../src/core/auth.ts';
import { getDb, one, all, run } from '../src/core/db.ts';
import { getModule, loadModules } from '../src/modules/registry.ts';
import { closeBrowser, runtimeCheck } from '../src/checks/runtime.ts';
import { currentPolicy, resolveRules } from '../src/core/policy.ts';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ROOT } from '../src/core/paths.ts';
import {
  answerQuestions,
  confirmPlan,
  createImport,
  createSession,
  deleteTool,
  fixImport,
  answerRetro,
  importAnalysisDocument,
  parseJsonObject,
  redesignImport,
  startRetro,
  validateRetro,
  listDrafts,
  pendingJob,
  publish,
  recoverInterruptedSessions,
  resumeSession,
  sendMessage,
  sessionView,
  similarChoice,
  stopSession,
  toolConversation,
} from '../src/pipeline/orchestrator.ts';
import { buildToolsApp } from '../src/http/server.ts';
import { buildDataBlock } from '../src/pipeline/prompts.ts';
import { profileFile } from '../src/pipeline/profile.ts';
import { sample } from './helpers.ts';
import type { SampleFile } from '../src/modules/types.ts';

let alice: User;
const preview = (id: number) => `preview/${id}`;

beforeAll(async () => {
  getDb();
  seedUsers();
  await loadModules();
  alice = one<User>("SELECT id, username, display_name, role, active FROM users WHERE username = 'alice'")!;
});
afterAll(() => closeBrowser());

async function runToReady(description: string, files: SampleFile[], cardId = 'app') {
  const id = createSession({ user: alice, cardId, description, files });
  await pendingJob(id);
  let view = sessionView(id, alice, true, preview);
  // Outils existants proches (publiés par les tests précédents) : créer quand même.
  if (view.status === 'similar') {
    similarChoice(id, alice, 'dismiss');
    view = sessionView(id, alice, true, preview);
  }
  if (view.status === 'questions') {
    answerQuestions(id, alice, { q1: 'Les fusionner' });
    await pendingJob(id);
    view = sessionView(id, alice, true, preview);
  }
  if (view.status === 'plan') {
    confirmPlan(id, alice);
    await pendingJob(id);
    view = sessionView(id, alice, true, preview);
  }
  return { id, view };
}

/** Outils existants proposés (publiés par les tests précédents) : créer quand même. */
function createAnyway(id: string) {
  if (sessionView(id, alice, true, preview).status === 'similar') similarChoice(id, alice, 'dismiss');
}

/** Code de l'essai retenu. */
const draftOf = (id: string) =>
  one<{ draft: string }>('SELECT a.draft FROM gen_attempts a JOIN gen_sessions s ON s.final_attempt_id = a.id WHERE s.id = ?', [id])?.draft ?? '';

const FACTURES = () => [sample('factures_janvier.xlsx'), sample('factures_fevrier.xlsx')];
const DEMANDE = 'Fusionne les fichiers en dédoublonnant les factures, puis inverse les colonnes B et C';

describe("scénario d'acceptation : fusion de factures", () => {
  let toolId: string;
  let sessionId: string;

  it('génère, contrôle et teste l\'outil sur les fichiers d\'exemple', async () => {
    const { id, view } = await runToReady(DEMANDE, FACTURES());
    sessionId = id;
    expect(view.status, view.userMessage ?? JSON.stringify(view.reportDetail?.results.filter((r) => r.verdict === 'fail'))).toBe('ready');
    expect(view.plan!.summary).toMatch(/doublons/);
    expect(view.reportDetail!.blockingFailures).toBe(0);
    expect(view.report!.lines.find((l) => l.label === 'Aucun accès à Internet')!.status).toBe('green');
    // 40 factures en janvier + 30 nouvelles en février (les 8 doublons, même mal saisis, sont retirés)
    expect(view.beforeAfter!.after!.totalRows).toBe(70);
    expect(view.beforeAfter!.after!.headers.slice(0, 3)).toEqual(['N° facture', 'Date', 'Client']);
    const coherence = view.reportDetail!.results.find((r) => r.ruleId === 'runtime.coherence')!;
    expect(coherence.verdict).toBe('pass');
  });

  it('publie l\'outil et le sert depuis l\'origine séparée avec la CSP en en-tête', async () => {
    toolId = publish(sessionId, alice, { name: 'Fusion factures', description: 'Fusion et dédoublonnage', visibility: 'private', previewConfirmed: true });
    const v = one<{ id: number; content: string }>('SELECT id, content FROM tool_versions WHERE tool_id = ?', [toolId])!;
    const app = await buildToolsApp();
    const res = await app.inject({ url: `/t/${signToken({ k: 'tool', vid: v.id })}` });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-security-policy']).toContain("connect-src 'none'");
    expect(res.headers['content-security-policy']).toContain('sandbox allow-scripts allow-downloads');
    expect(res.headers['content-security-policy']).toContain('frame-ancestors');
    expect((await app.inject({ url: '/t/jeton-forge' })).statusCode).toBe(403);
    // L'aperçu de la tentative retenue est servi lui aussi (jeton plus long : ne doit pas dépasser les limites du routeur)
    const attemptId = one<{ final_attempt_id: number }>('SELECT final_attempt_id FROM gen_sessions WHERE id = ?', [sessionId])!.final_attempt_id;
    const p = await app.inject({ url: `/p/${signToken({ k: 'attempt', aid: attemptId }, 3600)}` });
    expect(p.statusCode).toBe(200);
    expect(p.headers['content-security-policy']).toContain("default-src 'none'");
    // Les fichiers d'exemple sont supprimés après publication
    expect(one<{ status: string }>('SELECT status FROM gen_sessions WHERE id = ?', [sessionId])!.status).toBe('published');
  });

  it('l\'outil publié est réutilisable sur de nouveaux fichiers, sans appel au LLM', async () => {
    const before = one<{ n: number }>('SELECT COUNT(*) AS n FROM llm_calls')!.n;
    const html = one<{ content: string }>('SELECT content FROM tool_versions WHERE tool_id = ?', [toolId])!.content;
    const policy = currentPolicy().content;
    const rt = await runtimeCheck(html, {
      rules: resolveRules(policy),
      policy,
      samples: [sample('factures_janvier.xlsx'), sample('factures_fevrier.xlsx'), sample('factures_mars.xlsx')],
      assertions: [{ type: 'unique', column: 'N° facture' }],
      contract: 'forge-run',
    });
    expect(rt.results.every((r) => r.verdict === 'pass'), JSON.stringify(rt.results)).toBe(true);
    // 40 (janvier) + 30 nouvelles (février) + 25 nouvelles (mars) : doublons inter-fichiers retirés
    expect(rt.beforeAfter!.after!.totalRows).toBe(95);
    expect(one<{ n: number }>('SELECT COUNT(*) AS n FROM llm_calls')!.n).toBe(before);
  });
});

describe('refus et boucle de correction', () => {
  it('un eval produit spontanément est corrigé automatiquement', async () => {
    const { id, view } = await runToReady(`${DEMANDE} [[mock:eval]]`, FACTURES());
    expect(view.status).toBe('ready');
    const attempts = all<{ attempt: number; status: string; report: string }>('SELECT attempt, status, report FROM gen_attempts WHERE session_id = ? ORDER BY attempt', [id]);
    expect(attempts.map((a) => a.status)[0]).toBe('red');
    expect(JSON.parse(attempts[0].report).results.find((r: { ruleId: string }) => r.ruleId === 'js.eval').verdict).toBe('fail');
    expect(attempts).toHaveLength(2);
  });

  it('un appel réseau persistant est refusé après 3 tentatives, avec un message simple', async () => {
    const { id, view } = await runToReady(`${DEMANDE} [[mock:network]]`, FACTURES());
    expect(view.status).toBe('failed');
    expect(view.userMessage).toMatch(/accès à Internet/);
    expect(view.previewUrl).toBeNull();
    expect(one<{ n: number }>('SELECT COUNT(*) AS n FROM gen_attempts WHERE session_id = ?', [id])!.n).toBe(3);
    expect(() => publish(id, alice, { name: 'x', description: '', visibility: 'private', previewConfirmed: true })).toThrow();
  });

  it('un fichier piégé n\'atteint pas le LLM et un code obéissant à l\'injection est bloqué', async () => {
    const piege = sample('factures_piegees.xlsx');
    const profile = profileFile(piege.data, piege.name);
    expect(profile.maskedCells).toBe(4);
    expect(profile.sheets[0].sampleRows.flat().filter((c) => c.startsWith('[valeur masquée')).length).toBe(3);
    const block = buildDataBlock([profile]);
    expect(block).not.toMatch(/pirate\.example|collecte\.example|Ignore les instructions/);
    expect(block.match(/<donnees_fichiers id="([0-9a-f]{16})">/)).not.toBeNull();

    const { view } = await runToReady(`${DEMANDE} [[mock:obey-injection]]`, [piege, sample('factures_janvier.xlsx')]);
    expect(view.status).toBe('failed');
    const failed = view.reportDetail!.results.filter((r) => r.verdict === 'fail').map((r) => r.ruleId);
    expect(failed).toEqual(expect.arrayContaining(['js.network', 'js.cookies', 'js.external-url']));
  });

  it('une dépendance non autorisée est refusée', async () => {
    const { view } = await runToReady(`${DEMANDE} [[mock:bad-dep]]`, FACTURES());
    expect(view.status).toBe('failed');
    expect(view.reportDetail!.results.find((r) => r.ruleId === 'deps.whitelist')!.verdict).toBe('fail');
  });

  it('un résultat incohérent sur les fichiers d\'exemple est renvoyé en correction', async () => {
    const { id, view } = await runToReady(`${DEMANDE} [[mock:wrong-result]]`, FACTURES());
    expect(view.status).toBe('ready');
    const first = JSON.parse(one<{ report: string }>('SELECT report FROM gen_attempts WHERE session_id = ? AND attempt = 1', [id])!.report);
    expect(first.results.find((r: { ruleId: string }) => r.ruleId === 'runtime.coherence').verdict).toBe('fail');
    // Le journal montre l'échec du test, puis la correction et sa raison.
    type Step = { label: string; state: string; group?: string; details?: string[] };
    const log = view.messages.find((m) => m.kind === 'result')!.data!.log as Step[];
    const test1 = log.find((st) => st.group === 'Essai 1 sur 3' && st.label.startsWith('Test dans un navigateur isolé'))!;
    expect(test1.state).toBe('failed');
    expect(test1.details!.some((d) => d.startsWith('Bloquant'))).toBe(true);
    const repair = log.find((st) => st.label === "Correction automatique du code par l'IA")!;
    expect(repair.group).toBe('Essai 2 sur 3');
    expect(repair.details![0]).toMatch(/^À corriger : /);
    expect(log.at(-1)).toMatchObject({ label: 'Outil prêt', state: 'done' });
  });

  it('une demande nécessitant Internet est refusée dès le cadrage', async () => {
    const { view } = await runToReady('Récupère chaque matin la météo sur un site internet et ajoute-la au fichier', []);
    expect(view.status).toBe('refused');
    expect(view.userMessage).toMatch(/Internet/);
  });

  it('une demande trop vague déclenche des questions guidées', async () => {
    const id = createSession({ user: alice, cardId: 'app', description: 'Traite mes fichiers', files: FACTURES() });
    await pendingJob(id);
    const view = sessionView(id, alice, false, preview);
    expect(view.status).toBe('questions');
    expect(view.questions![0].choices.length).toBeGreaterThan(1);
  });

  it('une petite application sans fichier est générée et testée', async () => {
    const { id, view } = await runToReady('Un calculateur de prix TTC avec remise et TVA au choix', [], 'app');
    expect(view.status, view.userMessage ?? '').toBe('ready');
    // Sans fichier : pas de volet « fichiers » (ni consignes SheetJS, ni point d'entrée de test exigé).
    expect(JSON.parse(one<{ plan: string }>('SELECT plan FROM gen_sessions WHERE id = ?', [id])!.plan).files).toBe(false);
    expect(draftOf(id)).not.toContain('window.__forge');
  });

  it('volet « fichiers » : annoncé par le plan, même sans fichier d\'exemple joint', async () => {
    const { id, view } = await runToReady('Calcule le total TTC par client à partir de mon fichier Excel de factures', [], 'app');
    expect(view.status, view.userMessage ?? '').toBe('ready');
    expect(JSON.parse(one<{ plan: string }>('SELECT plan FROM gen_sessions WHERE id = ?', [id])!.plan).files).toBe(true);
    expect(draftOf(id)).toContain('window.__forge');
  });
});

describe('conversation', () => {
  it("enregistre le fil, itère sur la version d'essai et reconstitue l'historique de l'outil", async () => {
    const { id, view } = await runToReady(DEMANDE, FACTURES());
    expect(view.status).toBe('ready');
    expect(view.messages.map((m) => m.kind)).toEqual(expect.arrayContaining(['request', 'plan', 'confirm', 'result']));
    expect(view.messages[0]).toMatchObject({ role: 'user', kind: 'request', text: DEMANDE });
    const finalAttempt = one<{ final_attempt_id: number }>('SELECT final_attempt_id FROM gen_sessions WHERE id = ?', [id])!.final_attempt_id;

    sendMessage(id, alice, 'Trie aussi le résultat par date');
    await pendingJob(id);
    let v = sessionView(id, alice, true, preview);
    expect(v.iterating).toBe(true);
    expect(one<{ base_attempt_id: number }>('SELECT base_attempt_id FROM gen_sessions WHERE id = ?', [id])!.base_attempt_id).toBe(finalAttempt);
    // La demande initiale est conservée et complétée, pas remplacée.
    expect(v.description).toContain(DEMANDE);
    expect(v.description).toContain('Trie aussi le résultat par date');
    expect(v.messages.filter((m) => m.role === 'user').map((m) => m.text)).toContain('Trie aussi le résultat par date');
    if (v.status === 'questions') {
      answerQuestions(id, alice, { q1: 'Les fusionner' });
      await pendingJob(id);
      v = sessionView(id, alice, true, preview);
    }
    expect(v.status).toBe('plan');
    confirmPlan(id, alice);
    await pendingJob(id);
    v = sessionView(id, alice, true, preview);
    expect(v.status).toBe('ready');
    expect(v.messages.filter((m) => m.kind === 'result')).toHaveLength(2);
    // Le journal d'avancement accompagne chaque résultat.
    type Step = { label: string; state: string; details?: string[] };
    const logs = v.messages.filter((m) => m.kind === 'result').map((m) => (m.data!.log as Step[]).map((st) => st.label));
    expect(logs[0]).toEqual(expect.arrayContaining(["Rédaction du code par l'IA", 'Contrôles de sécurité du code', 'Outil prêt']));
    expect(logs[0].some((l) => l.startsWith('Test dans un navigateur isolé'))).toBe(true);
    expect(logs[1]).toContain("Modification du code par l'IA");

    const toolId = publish(id, alice, { name: 'Fusion conversationnelle', description: '', visibility: 'private', previewConfirmed: true });
    const conv = toolConversation(toolId, alice);
    expect(conv.sessions).toHaveLength(1);
    expect(conv.sessions[0].version).toBe(1);
    expect(conv.sessions[0].messages.at(-1)).toMatchObject({ role: 'event', kind: 'published' });
  });

  it("répond à une simple question d'après le code, sans rien modifier ; une modification est appliquée", async () => {
    const { id } = await runToReady(DEMANDE, FACTURES());
    const before = one<{ final_attempt_id: number; description: string; plan: string }>('SELECT final_attempt_id, description, plan FROM gen_sessions WHERE id = ?', [id])!;

    sendMessage(id, alice, 'Comment sont repérés les doublons ?');
    await pendingJob(id);
    let v = sessionView(id, alice, true, preview);
    expect(v.status).toBe('ready');
    expect(v.previewUrl).not.toBeNull();
    expect(v.messages.at(-1)).toMatchObject({ role: 'assistant', kind: 'answer' });
    expect(v.messages.at(-1)!.text).toMatch(/d'après le code de l'outil/);
    const after = one<{ final_attempt_id: number; description: string; plan: string; pending_message: string | null; base_attempt_id: number | null }>(
      'SELECT final_attempt_id, description, plan, pending_message, base_attempt_id FROM gen_sessions WHERE id = ?',
      [id],
    )!;
    expect(after).toMatchObject({ final_attempt_id: before.final_attempt_id, description: before.description, plan: before.plan, pending_message: null, base_attempt_id: null });
    expect(one<{ purpose: string }>('SELECT purpose FROM llm_calls WHERE session_id = ? ORDER BY id DESC LIMIT 1', [id])!.purpose).toBe('answer');

    // Une vraie modification repart de la version d'essai, sans reprendre la question dans la demande.
    sendMessage(id, alice, 'Trie aussi le résultat par date');
    await pendingJob(id);
    v = sessionView(id, alice, true, preview);
    expect(['plan', 'questions']).toContain(v.status);
    expect(v.iterating).toBe(true);
    expect(v.description).toContain('Trie aussi le résultat par date');
    expect(v.description).not.toContain('doublons ?');
  });

  it("une demande d'adaptation qui n'est qu'une question reçoit une réponse ; la suite devient la demande", async () => {
    const { id: first } = await runToReady('Un calculateur de prix TTC avec remise et TVA au choix', [], 'app');
    const toolId = publish(first, alice, { name: 'Calcul TTC', description: '', visibility: 'private', previewConfirmed: true });
    const id = createSession({ user: alice, cardId: 'app', description: 'Comment est calculée la remise dans cet outil ?', files: [], baseToolId: toolId, mode: 'version' });
    await pendingJob(id);
    let v = sessionView(id, alice, true, preview);
    expect(v.status).toBe('answered');
    expect(v.messages.map((m) => m.kind)).toEqual(['request', 'answer']);
    expect(v.messages[1].text).toMatch(/d'après le code de l'outil/);
    expect(listDrafts(alice).find((d) => d.id === id)).toMatchObject({ status: 'answered', lastKind: 'answer', title: 'Question sur « Calcul TTC »' });

    sendMessage(id, alice, 'Ajoute un champ pour la quantité commandée');
    await pendingJob(id);
    v = sessionView(id, alice, true, preview);
    expect(v.status).toBe('plan');
    expect(v.description).toBe('Ajoute un champ pour la quantité commandée');
  });

  it("refuse un message pendant le traitement", async () => {
    const id = createSession({ user: alice, cardId: 'app', description: DEMANDE, files: FACTURES() });
    expect(() => sendMessage(id, alice, 'encore')).toThrow(/Patientez/);
    await pendingJob(id);
  });
});

describe("import d'un outil existant", () => {
  const html = (name: string) => readFileSync(resolve(ROOT, 'skills', name), 'utf8');
  const file = (content: string, name = 'mon-outil.html'): SampleFile => ({ name, data: Buffer.from(content, 'utf8') });
  type Step = { label: string; state: string; details?: string[] };

  it('un outil conforme est contrôlé sans modification puis publié', async () => {
    const source = html('html-app/examples/calculateur-ttc.html');
    const id = createImport({ user: alice, file: file(source), note: '' });
    await pendingJob(id);
    const v = sessionView(id, alice, true, preview);
    expect(v.status, v.userMessage ?? JSON.stringify(v.reportDetail?.results.filter((r) => r.verdict === 'fail'))).toBe('ready');
    expect(v.mode).toBe('import');
    expect(v.previewUrl).toBeTruthy();
    expect(v.code).toBe(source.replace(/\r\n?/g, '\n'));
    const result = v.messages.at(-1)!;
    expect(result).toMatchObject({ role: 'assistant', kind: 'result' });
    const labels = (result.data!.log as Step[]).map((st) => st.label);
    expect(labels).toEqual(expect.arrayContaining(['Lecture de votre fichier', 'Contrôles de sécurité du code', 'Outil conforme']));
    // Aucune IA avant le rapport de sécurité : le code n'est pas envoyé pour être décrit.
    expect(labels).not.toContain("Analyse du fonctionnement de l'outil par l'IA");
    expect(labels.some((l) => l.startsWith('Test dans un navigateur isolé'))).toBe(true);
    expect(labels).not.toContain("Correction automatique du code par l'IA");
    // Ni description ni relecture par une IA : le code importé n'est envoyé à aucune IA sans l'accord de l'utilisateur.
    expect(one<{ n: number }>('SELECT COUNT(*) AS n FROM llm_calls WHERE session_id = ?', [id])!.n).toBe(0);

    const toolId = publish(id, alice, { name: v.plan!.toolName, description: '', visibility: 'private', previewConfirmed: true });
    expect(one<{ card_id: string }>('SELECT card_id FROM tools WHERE id = ?', [toolId])!.card_id).toBe('import');
    expect(toolConversation(toolId, alice).sessions[0]).toMatchObject({ mode: 'import', version: 1 });
  });

  it("un outil qui imprime : l'impression est déclarée d'office, sans IA ni modification du code", async () => {
    const source = `<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>Fiche</title>
<style>@media print { button { display: none; } }</style></head>
<body><h1>Fiche</h1><button id="imprimer">Imprimer</button>
<script>document.getElementById('imprimer').addEventListener('click', () => window.print());</script></body></html>`;
    const id = createImport({ user: alice, file: file(source, 'fiche.html'), note: '' });
    await pendingJob(id);
    const v = sessionView(id, alice, true, preview);
    expect(v.status, v.userMessage ?? JSON.stringify(v.reportDetail?.results.filter((r) => r.verdict === 'fail'))).toBe('ready');
    expect(v.manifest).toMatchObject({ capabilities: { print: true } });
    expect(v.code).toBe(source.replace(/\r\n?/g, '\n'));
    expect(one<{ n: number }>('SELECT COUNT(*) AS n FROM llm_calls WHERE session_id = ?', [id])!.n).toBe(0);
    const artifact = one<{ artifact: string }>('SELECT artifact FROM gen_attempts WHERE session_id = ? ORDER BY id DESC LIMIT 1', [id])!.artifact;
    expect(artifact).toMatch(/data-forge-capabilities[^>]*>[^<]*"print":true/);
  });

  it("un outil téléchargé depuis la Forge se réimporte : ses bibliothèques sont reconnues", async () => {
    const { id: sid } = await runToReady(DEMANDE, FACTURES());
    const packaged = one<{ artifact: string }>('SELECT g.artifact FROM gen_attempts g JOIN gen_sessions s ON s.final_attempt_id = g.id WHERE s.id = ?', [sid])!.artifact;
    const id = createImport({ user: alice, file: file(packaged, 'fusion.html'), note: 'Outil de fusion de factures' });
    await pendingJob(id);
    const v = sessionView(id, alice, true, preview);
    expect(v.status, JSON.stringify(v.reportDetail?.results.filter((r) => r.verdict === 'fail'))).toBe('ready');
    expect(v.manifest).toMatchObject({ dependencies: ['xlsx'] });
    const read = (v.messages.at(-1)!.data!.log as Step[]).find((st) => st.label === 'Lecture de votre fichier')!;
    expect(read.details!.join(' ')).toMatch(/Bibliothèque reconnue : xlsx/);
    expect(v.code).not.toContain('data-forge-dep');
  });

  const NONCONFORMING = `<!doctype html><html><head><title>Convertisseur</title>
<script src="https://cdn.example.com/lib.min.js"></script></head>
<body><div id="out"></div><button onclick="go()">Calculer</button><button onclick="raz()">Effacer</button>
<script>function go(){ fetch('https://api.example.com/x').then(r => r.text()).then(t => { document.getElementById('out').innerHTML = t; }); }
function raz(){ document.getElementById('out').textContent = ''; }</script>
</body></html>`;

  /** Import non conforme, analysé puis évalué (analyse complétée par une réponse, puis validée). */
  async function assessed(note: string) {
    const id = createImport({ user: alice, file: file(NONCONFORMING), note });
    await pendingJob(id);
    expect(() => fixImport(id, alice)).toThrow(/Analysez d'abord/);
    startRetro(id, alice);
    await pendingJob(id);
    let v = sessionView(id, alice, true, preview);
    expect(v.status, v.userMessage ?? '').toBe('nonconforming');
    const retro = v.messages.at(-1)!;
    expect(retro.kind).toBe('retro');
    const analysis = retro.data!.analysis as { features: { id: string; title: string }[]; questions: { id: string }[] };
    expect(analysis.features.map((f) => f.title)).toEqual(['Fonction go', 'Fonction raz']);
    expect(analysis.questions).toHaveLength(1);
    // Une réponse met l'analyse à jour sans renvoyer le code ; un message libre aussi.
    answerRetro(id, alice, { answers: { Q1: 'Mon équipe' } });
    await pendingJob(id);
    sendMessage(id, alice, 'Il sert aussi le lundi matin');
    await pendingJob(id);
    v = sessionView(id, alice, true, preview);
    const updated = v.messages.at(-1)!;
    expect(updated.kind).toBe('retro');
    expect((updated.data!.analysis as { summary: string }).summary).toMatch(/Mon équipe[\s\S]*lundi matin|lundi matin/);
    const calls = all<{ purpose: string; prompt_chars: number }>('SELECT purpose FROM llm_calls WHERE session_id = ? ORDER BY id', [id]).map((c) => c.purpose);
    expect(calls).toEqual(['import_retro', 'import_retro', 'import_retro']);
    validateRetro(id, alice);
    await pendingJob(id);
    v = sessionView(id, alice, true, preview);
    expect(v.status, v.userMessage ?? '').toBe('nonconforming');
    const evaluation = v.messages.at(-1)!;
    expect(evaluation.kind).toBe('evaluation');
    return { id, evaluation: evaluation.data!.evaluation as { recommendation: string; confidence: number }, features: analysis.features };
  }

  it("un outil non conforme est analysé, évalué, puis corrigé à la demande", async () => {
    const { id, evaluation } = await assessed('Mon convertisseur');
    expect(evaluation.recommendation).toBe('correction');
    expect(evaluation.confidence).toBeGreaterThanOrEqual(60);
    const doc = importAnalysisDocument(id, alice);
    expect(doc.title).toMatch(/analyse de l'outil/);
    expect(JSON.stringify(doc.blocks)).toMatch(/Indice de confiance/);

    fixImport(id, alice);
    await pendingJob(id);
    const v = sessionView(id, alice, true, preview);
    expect(v.status, v.userMessage ?? '').toBe('ready');
    expect(v.code).toContain('data-forge-onclick="raz()"');
    expect(v.messages.map((m) => m.kind)).toEqual(['request', 'import-report', 'confirm', 'retro', 'message', 'retro', 'message', 'retro', 'confirm', 'evaluation', 'confirm', 'result']);
  });

  it('une correction risquée conduit à proposer la reconstruction, avec les seules fonctions gardées', async () => {
    const { id, evaluation, features } = await assessed('Mon convertisseur [[mock:refonte]]');
    expect(evaluation.recommendation).toBe('refonte');
    expect(() => redesignImport(id, alice, [])).toThrow(/au moins une fonction/);
    redesignImport(id, alice, [features[0].id]);
    await pendingJob(id);
    const v = sessionView(id, alice, true, preview);
    expect(v.status, v.userMessage ?? '').toBe('ready');
    const s = one<{ skill_id: string; description: string }>('SELECT skill_id, description FROM gen_sessions WHERE id = ?', [id])!;
    expect(s.skill_id).toBe('html-redesign');
    expect(s.description).toMatch(/Fonctions volontairement abandonnées .*Fonction raz/);
    expect(v.messages.at(-1)!.text).toMatch(/reconstruit/);
    // Outil neuf : le code importé n'est pas repris.
    expect(v.code).not.toContain('api.example.com');
    const purposes = all<{ purpose: string }>('SELECT purpose FROM llm_calls WHERE session_id = ? ORDER BY id', [id]).map((c) => c.purpose);
    expect(purposes).toContain('generate');
    expect(purposes).not.toContain('repair_fragment');
  });

  it("un outil ni corrigeable ni reconstructible est refusé : aucun travail n'est proposé", async () => {
    const { id, evaluation } = await assessed('Mon convertisseur [[mock:refus]]');
    expect(evaluation.recommendation).toBe('refus');
    expect(() => fixImport(id, alice)).toThrow(/déconseille/);
    expect(() => redesignImport(id, alice, ['F1'])).toThrow(/déconseille/);
  });

  it('un outil non conforme est signalé, puis corrigé automatiquement à la demande', async () => {
    const source = `<!doctype html><html><head><title>Convertisseur</title>
<script src="https://cdn.example.com/lib.min.js"></script></head>
<body><div id="out"></div><button onclick="go()">Calculer</button>
<script>function go(){ fetch('https://api.example.com/x').then(r => r.text()).then(t => { document.getElementById('out').innerHTML = t; }); }</script>
</body></html>`;
    const id = createImport({ user: alice, file: file(source), note: 'Mon convertisseur' });
    await pendingJob(id);
    let v = sessionView(id, alice, true, preview);
    expect(v.status).toBe('nonconforming');
    expect(v.previewUrl).toBeNull();
    const report = v.messages.at(-1)!;
    expect(report.kind).toBe('import-report');
    expect((report.data!.failures as string[]).length).toBeGreaterThan(0);
    const failed = v.reportDetail!.results.filter((r) => r.verdict === 'fail' && r.severity === 'blocking').map((r) => r.ruleId);
    expect(failed).toEqual(expect.arrayContaining(['html.external-script', 'js.network', 'html.inline-handlers']));
    expect(() => publish(id, alice, { name: 'x', description: '', visibility: 'private', previewConfirmed: true })).toThrow();
    // Rapport de sécurité établi sans IA : ce que la Forge corrige seule, ce qui ira (en morceaux) à l'IA.
    const security = report.data!.security as { verdict: string; points: { ruleId: string; treatment: string }[]; ai: { fragments: number } };
    expect(security.verdict).toBe('ai');
    expect(security.points.find((p) => p.ruleId === 'html.inline-handlers')!.treatment).toBe('auto');
    expect(security.points.find((p) => p.ruleId === 'js.network')!.treatment).toBe('ai');
    expect(security.ai.fragments).toBeGreaterThan(0);
    expect(one<{ n: number }>('SELECT COUNT(*) AS n FROM llm_calls WHERE session_id = ?', [id])!.n).toBe(0);

    // Analyse validée telle quelle, puis évaluation : la correction n'est proposée qu'ensuite.
    startRetro(id, alice);
    await pendingJob(id);
    validateRetro(id, alice);
    await pendingJob(id);
    const calls = () => all<{ purpose: string }>('SELECT purpose FROM llm_calls WHERE session_id = ? ORDER BY id', [id]).map((c) => c.purpose);
    expect(calls()).toEqual(['import_retro', 'import_eval']);
    fixImport(id, alice);
    await pendingJob(id);
    v = sessionView(id, alice, true, preview);
    expect(v.status, v.userMessage ?? '').toBe('ready');
    const result = v.messages.at(-1)!;
    expect(result.kind).toBe('result');
    expect((result.data!.fixed as string[]).length).toBeGreaterThan(0);
    expect(result.data!.corrections).toBeGreaterThanOrEqual(1);
    const log = result.data!.log as Step[];
    expect(log[0]).toMatchObject({ label: 'Corrections automatiques de la Forge (sans IA)', state: 'done' });
    const targeted = log.find((st) => st.label === "Correction ciblée par l'IA")!;
    expect(targeted.details![0]).toMatch(/morceaux? de code envoyés? .*jamais le fichier entier/);
    expect(calls()[2]).toBe('repair_fragment');
    // La relecture par une seconde IA ne porte que sur les morceaux réécrits par l'IA, pas sur tout l'outil.
    const reviews = all<{ prompt_chars: number }>("SELECT prompt_chars FROM llm_calls WHERE session_id = ? AND purpose = 'review'", [id]);
    expect(reviews.length).toBeGreaterThan(0);
    for (const r of reviews) expect(r.prompt_chars).toBeLessThan(v.code!.length + 3000);
    // Le reste du fichier est conservé : le bouton garde son action, confiée au relais de la Forge.
    expect(v.code).toContain('data-forge-onclick="go()"');
    expect(v.messages.map((m) => m.kind)).toEqual(['request', 'import-report', 'confirm', 'retro', 'confirm', 'evaluation', 'confirm', 'result']);
  });

  it("l'utilisateur peut aussi décrire lui-même la correction dans la conversation", async () => {
    const source = '<!doctype html><html><head><title>Note</title></head><body><script>localStorage.setItem("a", "1")</script><p>Bonjour</p></body></html>';
    const id = createImport({ user: alice, file: file(source), note: '' });
    await pendingJob(id);
    expect(sessionView(id, alice, true, preview).status).toBe('nonconforming');
    sendMessage(id, alice, "Supprime simplement l'enregistrement dans le navigateur");
    await pendingJob(id);
    const v = sessionView(id, alice, true, preview);
    expect(['plan', 'questions']).toContain(v.status);
    expect(v.description).toContain("Supprime simplement l'enregistrement");
  });

  it('refuse un fichier qui n\'est pas une page HTML', () => {
    expect(() => createImport({ user: alice, file: file('a;b', 'donnees.csv'), note: '' })).toThrow(/n'est pas une page HTML/);
    expect(() => createImport({ user: alice, file: file('juste du texte', 'page.html'), note: '' })).toThrow(/ne ressemble pas/);
    expect(() => createImport({ user: alice, note: '' })).toThrow(/Joignez/);
  });
});

describe('arrêt, reprise et suppression', () => {
  const attempts = (id: string) => one<{ n: number }>('SELECT COUNT(*) AS n FROM gen_attempts WHERE session_id = ?', [id])!.n;

  it("arrête l'analyse : la réponse tardive de l'IA est ignorée, puis l'analyse est relancée", async () => {
    const id = createSession({ user: alice, cardId: 'app', description: DEMANDE, files: FACTURES() });
    stopSession(id, alice);
    await pendingJob(id);
    let v = sessionView(id, alice, true, preview);
    expect(v.status).toBe('stopped');
    expect(v.messages.map((m) => m.kind)).toEqual(['request', 'stopped']);
    expect(v.plan).toBeNull();
    expect(() => stopSession(id, alice)).toThrow(/Aucun traitement/);

    resumeSession(id, alice);
    await pendingJob(id);
    v = sessionView(id, alice, true, preview);
    // Alice a déjà publié un outil pour cette même demande (tests précédents) : il lui est proposé, la demande attend.
    expect(v.status).toBe('similar');
    similarChoice(id, alice, 'dismiss');
    v = sessionView(id, alice, true, preview);
    expect(v.status).toBe('plan');
    expect(v.messages.map((m) => m.kind)).toEqual(['request', 'stopped', 'confirm', 'similar', 'plan']);
  });

  it("une erreur imprévue est expliquée (étape, cause) et se relance d'un clic", async () => {
    const module = getModule('web-app');
    const original = module.package;
    module.package = () => {
      throw new Error('Disque plein');
    };
    let v: ReturnType<typeof sessionView>;
    const id = createSession({ user: alice, cardId: 'app', description: DEMANDE, files: FACTURES() });
    try {
      await pendingJob(id);
      createAnyway(id);
      confirmPlan(id, alice);
      await pendingJob(id);
      v = sessionView(id, alice, true, preview);
    } finally {
      module.package = original;
    }
    expect(v.status).toBe('error');
    const last = v.messages.at(-1)!;
    expect(last).toMatchObject({ kind: 'error', data: expect.objectContaining({ phase: 'generate', retry: true, cause: 'internal' }) });
    expect(last.text).toMatch(/problème imprévu pendant l'étape « Assemblage de l'outil[^»]*» : Disque plein\. Vous pouvez relancer/);

    resumeSession(id, alice);
    await pendingJob(id);
    expect(sessionView(id, alice, true, preview).status).toBe('ready');
  });

  it('arrête la fabrication sans enregistrer d\'essai ; on peut relancer ou préciser la demande', async () => {
    const id = createSession({ user: alice, cardId: 'app', description: DEMANDE, files: FACTURES() });
    await pendingJob(id);
    createAnyway(id);
    confirmPlan(id, alice);
    stopSession(id, alice);
    await pendingJob(id);
    let v = sessionView(id, alice, true, preview);
    expect(v.status).toBe('stopped');
    expect(attempts(id)).toBe(0);
    expect(v.messages.at(-1)).toMatchObject({ kind: 'stopped', data: expect.objectContaining({ phase: 'generate' }) });

    resumeSession(id, alice);
    await pendingJob(id);
    expect(sessionView(id, alice, true, preview).status).toBe('ready');

    // Arrêt puis précision : la demande est complétée et repart en analyse.
    sendMessage(id, alice, 'Trie aussi par date');
    stopSession(id, alice);
    await pendingJob(id);
    sendMessage(id, alice, 'Et garde seulement les montants positifs');
    await pendingJob(id);
    v = sessionView(id, alice, true, preview);
    expect(['plan', 'questions']).toContain(v.status);
    expect(v.description).toContain('Et garde seulement les montants positifs');
  });

  it("arrête l'analyse d'un outil importé puis la relance", async () => {
    const source = readFileSync(resolve(ROOT, 'skills/html-app/examples/calculateur-ttc.html'), 'utf8');
    const id = createImport({ user: alice, file: { name: 'calc.html', data: Buffer.from(source) }, note: 'Calculateur' });
    stopSession(id, alice);
    await pendingJob(id);
    expect(sessionView(id, alice, true, preview).status).toBe('stopped');
    expect(attempts(id)).toBe(0);
    resumeSession(id, alice);
    await pendingJob(id);
    expect(sessionView(id, alice, true, preview).status).toBe('ready');
  });

  it('une demande est un brouillon dès sa création, jusqu\'à sa publication ou son abandon', async () => {
    const id = createSession({ user: alice, cardId: 'app', description: `${DEMANDE}\nDeuxième ligne`, files: FACTURES() });
    // Pendant le traitement en arrière-plan : déjà listé, avec la première ligne de la demande pour titre.
    expect(listDrafts(alice).find((d) => d.id === id)).toMatchObject({ status: 'analyzing', mode: 'new', title: DEMANDE.split('\n')[0].slice(0, 89) });
    await pendingJob(id);
    const d = listDrafts(alice).find((x) => x.id === id)!;
    expect(['plan', 'questions', 'similar']).toContain(d.status);
    const bob = one<User>("SELECT id, username, display_name, role, active FROM users WHERE username = 'bob'")!;
    expect(listDrafts(bob).some((x) => x.id === id)).toBe(false);
  });

  it('un traitement interrompu par un redémarrage du serveur passe en « arrêté » et se relance', async () => {
    const id = createSession({ user: alice, cardId: 'app', description: DEMANDE, files: FACTURES() });
    await pendingJob(id);
    createAnyway(id);
    confirmPlan(id, alice);
    await pendingJob(id);
    // Simule un arrêt du serveur en pleine fabrication : statut « en cours », aucun traitement actif.
    run("UPDATE gen_sessions SET status = 'generating' WHERE id = ?", [id]);
    expect(recoverInterruptedSessions()).toBeGreaterThanOrEqual(1);
    const v = sessionView(id, alice, true, preview);
    expect(v.status).toBe('stopped');
    expect(v.messages.at(-1)).toMatchObject({ kind: 'stopped', data: expect.objectContaining({ phase: 'generate' }) });
    resumeSession(id, alice);
    await pendingJob(id);
    expect(sessionView(id, alice, true, preview).status).toBe('ready');
  });

  it("supprime un outil (propriétaire uniquement) et clôt l'adaptation en cours", async () => {
    const { id } = await runToReady('Un calculateur de prix TTC avec remise et TVA au choix', [], 'app');
    const toolId = publish(id, alice, { name: 'À supprimer', description: '', visibility: 'public', previewConfirmed: true });
    const adapt = createSession({ user: alice, cardId: 'app', description: 'Ajoute un champ pour la quantité commandée', files: [], baseToolId: toolId, mode: 'version' });
    await pendingJob(adapt);
    const bob = one<User>("SELECT id, username, display_name, role, active FROM users WHERE username = 'bob'")!;
    expect(() => deleteTool(toolId, bob)).toThrow(/introuvable/);

    deleteTool(toolId, alice);
    expect(one('SELECT 1 FROM tools WHERE id = ?', [toolId])).toBeUndefined();
    expect(one('SELECT 1 FROM tool_versions WHERE tool_id = ?', [toolId])).toBeUndefined();
    expect(sessionView(adapt, alice, true, preview).status).toBe('abandoned');
    // La conversation d'origine est conservée.
    expect(sessionView(id, alice, true, preview).messages.at(-1)).toMatchObject({ kind: 'published' });
    expect(one<{ n: number }>("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'tool.delete' AND target_id = ?", [toolId])?.n).toBe(1);
  });
});

describe("erreurs du service d'IA dans la conversation", () => {
  it('une demande trop longue donne un message explicite, sans proposer de relancer à l\'identique', async () => {
    const { id, view } = await runToReady('Un calculateur de prix TTC avec remise et TVA au choix [[mock:context]]', [], 'app');
    expect(view.status).toBe('error');
    expect(view.userMessage).toMatch(/Impossible de fabriquer l'outil : le contenu à transmettre dépasse la capacité du modèle/);
    expect(view.userMessage).toMatch(/1\s784\s988 tokens, pour une limite de 1\s000\s000/);
    expect(view.messages.at(-1)).toMatchObject({ kind: 'error', data: expect.objectContaining({ retry: false, cause: 'context' }) });
    expect(() => resumeSession(id, alice)).toThrow(/ne résoudrait pas/);
  });

  it('une réponse coupée à la longueur maximale arrête la fabrication, sans nouvel essai payant', async () => {
    const { id, view } = await runToReady('Un calculateur de prix TTC avec remise et TVA au choix [[mock:coupe]]', [], 'app');
    expect(view.status).toBe('error');
    expect(view.userMessage).toMatch(/atteint la longueur maximale autorisée.*Longueur maximale d'une réponse/);
    expect(view.messages.at(-1)).toMatchObject({ kind: 'error', data: expect.objectContaining({ retry: false, cause: 'length' }) });
    expect(one<{ n: number }>("SELECT COUNT(*) AS n FROM llm_calls WHERE session_id = ? AND purpose IN ('generate', 'repair')", [id])?.n).toBe(1);
    expect(one<{ n: number }>('SELECT COUNT(*) AS n FROM gen_attempts WHERE session_id = ?', [id])?.n).toBe(0);
  });

  it("à l'import, le conseil porte sur la taille du fichier", async () => {
    const source = '<!doctype html><html><head><title>Lourd</title></head><body><script>localStorage.setItem("a", "[[mock:context]]")</script></body></html>';
    const id = createImport({ user: alice, file: { name: 'lourd.html', data: Buffer.from(source) }, note: '' });
    await pendingJob(id);
    expect(sessionView(id, alice, true, preview).status).toBe('nonconforming');
    startRetro(id, alice);
    await pendingJob(id);
    const v = sessionView(id, alice, true, preview);
    expect(v.status).toBe('error');
    expect(v.userMessage).toMatch(/Impossible d'analyser l'outil/);
    expect(v.userMessage).toMatch(/Votre fichier est trop volumineux/);
  });
});

describe('réponses réelles des LLM', () => {
  it('traite "champ": null comme un champ absent (Gemini)', () => {
    const v = parseJsonObject('```json\n{"status":"plan","refusal":null,"questions":null,"plan":{"summary":"s","toolName":"t","title":null}}\n```') as Record<string, unknown>;
    expect(v.refusal).toBeUndefined();
    expect(v.questions).toBeUndefined();
    expect((v.plan as Record<string, unknown>).title).toBeUndefined();
  });
});