/**
 * Workflows, étape 5 : l'assistant IA, une conversation au même déroulé que la fabrication des outils (fournisseur
 * simulé) : analyse et scénario à valider, puis construction en 3 essais au plus, avec contrôles de cohérence et de
 * sécurité, journal d'avancement, traitement en tâche de fond et lecture du journal des exécutions.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { MockProvider } from '../src/llm/mock.ts';
import { LlmError, type LlmProvider, type LlmRequest } from '../src/llm/types.ts';
import { seedUsers } from '../src/core/auth.ts';
import { getDb, one, run } from '../src/core/db.ts';
import { buildApp } from '../src/http/server.ts';
import { loadModules } from '../src/modules/registry.ts';
import { pendingAssistant, recoverInterruptedAssistants } from '../src/workflows/assistant.ts';
import { PlanSchema } from '../src/workflows/plan.ts';
import { safetyChecks } from '../src/workflows/verify.ts';

async function session(username: string) {
  const app = await buildApp();
  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: username } });
  const cookies = { forge_sid: login.cookies.find((c) => c.name === 'forge_sid')!.value };
  return (method: 'GET' | 'PUT' | 'POST' | 'DELETE', url: string, payload?: unknown) =>
    app.inject({ method, url, cookies, ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });
}

type As = Awaited<ReturnType<typeof session>>;
type Msg = { role: string; kind: string; text: string; data: Record<string, unknown> | null };

const state = async (as: As, id: string) => (await as('GET', `/api/workflows/${id}/assistant`)).json();

async function say(as: As, id: string, message: string) {
  const r = await as('POST', `/api/workflows/${id}/assistant`, { message });
  expect(r.statusCode).toBe(200);
  await pendingAssistant(id);
  return state(as, id);
}

async function confirm(as: As, id: string) {
  const r = await as('POST', `/api/workflows/${id}/assistant/confirm`, {});
  expect(r.statusCode).toBe(200);
  await pendingAssistant(id);
  return state(as, id);
}

async function create(as: As, message: string) {
  const r = await as('POST', '/api/workflows/assistant', { message });
  expect(r.statusCode).toBe(200);
  const { id } = r.json();
  await pendingAssistant(id);
  return id as string;
}

const calls = (purpose: string) => one<{ n: number }>('SELECT count(*) AS n FROM llm_calls WHERE purpose = ?', [purpose])!.n;
const kinds = (s: { messages: Msg[] }) => s.messages.map((m) => `${m.role}:${m.kind}`);
const labels = (m: Msg) => (m.data!.log as { label: string; state: string; group?: string }[]).map((l) => `${l.group ? `[${l.group}] ` : ''}${l.label} : ${l.state}`);

beforeAll(async () => {
  getDb();
  seedUsers();
  await loadModules();
});

describe('Assistant des workflows', () => {
  it("analyse la demande et propose un scénario, construit le plan une fois validé, puis le modifie de la même façon", async () => {
    const as = await session('alice');
    const id = await create(as, 'Chaque mois je reçois des CSV de ventes, je veux un Excel du total par client.');

    // 1. Scénario à valider : rien n'est encore construit.
    let s = await state(as, id);
    expect(s.working).toBe(false);
    expect(kinds(s)).toEqual(['user:message', 'assistant:scenario']);
    const scenario = s.messages[1];
    expect(scenario.data.scenario).toMatchObject({ title: 'Synthèse par client', changes: ['Création du workflow'], assumptions: ["La colonne s'appelle « Client »"] });
    expect(scenario.data.scenario.steps[0]).toContain('*.csv');
    expect(labels(scenario)).toEqual(['Lecture du workflow actuel et de ses dernières exécutions : done', "Analyse de votre demande par l'IA : done"]);
    expect((await as('GET', `/api/workflows/${id}`)).json().currentVersion).toBe(1);

    // 2. Validation : construction, contrôles, enregistrement ; le journal accompagne la proposition.
    s = await confirm(as, id);
    expect(kinds(s).slice(-2)).toEqual(['user:message', 'assistant:proposal']);
    const proposal = s.messages.at(-1);
    expect(proposal.data).toMatchObject({ version: 2, previousVersion: 1, changed: true, errors: 0, corrections: 0 });
    expect(proposal.data.safety.every((c: { ok: boolean }) => c.ok)).toBe(true);
    expect(scenario.data.skill).toMatchObject({ id: 'workflow', name: 'Automatiser un traitement (fichiers et connecteurs)' });
    expect(labels(proposal)).toEqual([
      'Savoir-faire : « Automatiser un traitement (fichiers et connecteurs) » : done',
      "[Essai 1 sur 3] Construction du plan par l'IA : done",
      '[Essai 1 sur 3] Contrôle de cohérence (schéma, références, emplacements, connecteurs) : done',
      '[Essai 1 sur 3] Vérifications de sécurité : done',
      'Enregistrement de la nouvelle version : done',
    ]);
    let w = (await as('GET', `/api/workflows/${id}`)).json();
    expect(w.versions[0]).toMatchObject({ version: 2, source: 'assistant' });
    expect(w.plan.name).toBe('Synthèse par client');
    expect(w.verification.ok).toBe(true);
    expect(w.plan.steps[1].steps.map((x: { type: string }) => x.type)).toEqual(['read_file', 'transform', 'write_file']);

    // 3. Modification : nouveau scénario (les demandes se cumulent), puis la version 3.
    s = await say(as, id, 'Ajoute un archivage des fichiers traités.');
    expect(s.messages.at(-1)).toMatchObject({ kind: 'scenario', data: { scenario: { changes: ['Demande prise en compte : Ajoute un archivage des fichiers traités.'] } } });
    expect(calls('workflow_build')).toBeGreaterThan(0);
    s = await confirm(as, id);
    expect(s.messages.at(-1)).toMatchObject({ kind: 'proposal', data: { version: 3, previousVersion: 2 } });
    w = (await as('GET', `/api/workflows/${id}`)).json();
    expect(w.plan.steps[1].steps.at(-1)).toMatchObject({ type: 'move_file', to: 'archive' });
    expect(w.plan.locations.map((l: { id: string }) => l.id)).toEqual(['entree', 'sortie', 'archive']);
    expect(w.plan.locations[0].accept).toEqual(['.csv']);

    // Rien à valider après la construction ; le retour en arrière est noté dans la conversation.
    expect((await as('POST', `/api/workflows/${id}/assistant/confirm`, {})).statusCode).toBe(409);
    expect((await as('POST', `/api/workflows/${id}/restore`, { version: 2 })).json().version).toBe(4);
    expect((await state(as, id)).messages.at(-1)).toMatchObject({ kind: 'event', text: 'Retour à la version 2 (nouvelle version 4).' });
  });

  it('pose des questions sur une demande vague, répond aux questions, refuse ce qui sort du cadre', async () => {
    const as = await session('alice');
    const id = await create(as, 'Traiter mes fichiers');
    let s = await state(as, id);
    expect(s.messages.at(-1)).toMatchObject({ kind: 'questions' });
    expect(s.messages.at(-1).data.questions).toHaveLength(2);

    s = await say(as, id, 'Comment se lance un workflow ?');
    expect(s.messages.at(-1).kind).toBe('answer');
    s = await say(as, id, 'Envoie le résultat par e-mail à mon chef.');
    expect(s.messages.at(-1).kind).toBe('refused');
    expect((await as('POST', `/api/workflows/${id}/assistant/confirm`, {})).statusCode).toBe(409);
    expect((await as('GET', `/api/workflows/${id}`)).json().currentVersion).toBe(1);
  });

  it("analyse une exécution en échec sans rien construire, et ne propose une correction que si le workflow est en cause", async () => {
    const as = await session('alice');
    const id = await create(as, 'Traiter mes fichiers');
    const ask = async (message: string) => {
      const r = await as('POST', `/api/workflows/${id}/assistant`, { message, diagnose: true });
      expect(r.statusCode).toBe(200);
      await pendingAssistant(id);
      return (await state(as, id)).messages.at(-1);
    };
    const before = calls('workflow_build');
    let m = await ask("Pourquoi l'exécution n°53 n'a-t-elle pas abouti ? Message : Exécution interrompue par un arrêt du serveur.");
    expect(m).toMatchObject({ kind: 'answer', data: { diagnose: true } });
    expect(m.data.fix).toBeUndefined();
    m = await ask("Pourquoi l'exécution n°54 n'a-t-elle pas abouti à l'étape « lire » ?");
    expect(m).toMatchObject({ kind: 'answer', data: { fix: 'Ajouter une valeur de repli à la carte en erreur.' } });
    expect(calls('workflow_build')).toBe(before);
    expect((await as('POST', `/api/workflows/${id}/assistant/confirm`, {})).statusCode).toBe(409);
    expect((await as('GET', `/api/workflows/${id}`)).json().currentVersion).toBe(1);
  });

  it("corrige automatiquement, en 3 essais au plus : plan incohérent, chemin dangereux, réponse coupée", async () => {
    const as = await session('alice');
    for (const [marker, failed] of [
      ['workflow-invalid', 'Contrôle de cohérence (schéma, références, emplacements, connecteurs) : failed'],
      ['workflow-unsafe', 'Vérifications de sécurité : failed'],
      ['workflow-truncated', "Construction du plan par l'IA : failed"],
    ] as const) {
      const id = await create(as, `Des CSV en entrée, un Excel en sortie [[mock:${marker}]]`);
      const before = calls('workflow_build');
      const s = await confirm(as, id);
      expect(calls('workflow_build') - before).toBe(2); // essai, puis correction
      const proposal = s.messages.at(-1);
      expect(proposal).toMatchObject({ kind: 'proposal', data: { errors: 0, corrections: 1 } });
      expect(labels(proposal)).toContain(`[Essai 1 sur 3] ${failed}`);
      expect(labels(proposal)).toContain("[Essai 2 sur 3] Correction du plan par l'IA : done");
      const w = (await as('GET', `/api/workflows/${id}`)).json();
      expect(w.verification.ok).toBe(true);
      expect(JSON.stringify(w.plan)).not.toMatch(/inconnue|\.\.\//);
    }

    // Jamais corrigé : 3 essais, puis la proposition est enregistrée avec ses erreurs signalées.
    const id = await create(as, 'Des CSV en entrée, un Excel en sortie [[mock:workflow-broken]]');
    const before = calls('workflow_build');
    const s = await confirm(as, id);
    expect(calls('workflow_build') - before).toBe(3);
    expect(s.messages.at(-1)).toMatchObject({ kind: 'proposal', data: { version: 2, corrections: 2 } });
    expect(s.messages.at(-1).data.errors).toBeGreaterThan(0);
    expect(s.messages.at(-1).text).toContain('3 essais');
  });

  it("signale une analyse inexploitable après une relance, et relance sur demande", async () => {
    const as = await session('alice');
    const id = await create(as, 'Des CSV en entrée, un Excel en sortie, total par client.');
    const before = calls('workflow');
    let s = await say(as, id, 'Un PDF plutôt [[mock:workflow-garbage]]');
    expect(calls('workflow') - before).toBe(2);
    expect(s.messages.at(-1)).toMatchObject({ kind: 'error', data: { retry: true, phase: 'analyze' } });
    const r = await as('POST', `/api/workflows/${id}/assistant/resume`, {});
    expect(r.statusCode).toBe(200);
    await pendingAssistant(id);
    s = await state(as, id);
    expect(s.messages.at(-1)).toMatchObject({ kind: 'error', data: { phase: 'analyze' } });
    expect(calls('workflow') - before).toBe(4);
  });

  it("lit le journal des exécutions : l'échec de la dernière est diagnostiqué et transmis à l'IA", async () => {
    const as = await session('alice');
    const id = await create(as, 'Des CSV en entrée, un Excel en sortie, total par client.');
    await confirm(as, id);
    const alice = one<{ id: number }>("SELECT id FROM users WHERE username = 'alice'")!;
    const runId = Number(
      run(
        `INSERT INTO workflow_runs (workflow_id, version, user_id, mode, status, message, failed_step, step_count, ended_at)
         VALUES (?, 2, ?, 'simulation', 'failure', 'Colonne « Client » introuvable', 'totaux', 3, datetime('now'))`,
        [id, alice.id],
      ).lastInsertRowid,
    );
    run(`INSERT INTO workflow_run_steps (run_id, step_id, type, iteration, status, started_at, error) VALUES (?, 'totaux', 'transform', '[0]', 'failure', datetime('now'), 'Colonne « Client » introuvable')`, [runId]);
    run(`INSERT INTO workflow_run_steps (run_id, step_id, type, iteration, status, started_at, output) VALUES (?, 'lecture', 'read_file', '[0]', 'success', datetime('now'), '{"columns":["Nom client","Montant"],"rowCount":12}')`, [runId]);

    const s = await say(as, id, 'Corrige le workflow.');
    const last = s.messages.at(-1);
    expect(last.kind).toBe('scenario');
    expect(last.data.diagnosis).toContain('Colonne « Client » introuvable');
    const reading = (last.data.log as { label: string; details?: string[] }[])[0];
    expect(reading.details).toContain("Dernière exécution (simulation) : échec à l'étape « totaux » — Colonne « Client » introuvable.");
    expect(reading.details).toContain("1 étape en erreur dans l'exécution n°" + runId + " : l'IA en tient compte.");
  });

  it('suit le traitement en tâche de fond : état, arrêt, activité et reprise après un redémarrage', async () => {
    const as = await session('alice');
    const id = await create(as, 'Des CSV en entrée, un Excel en sortie, total par client.');
    // Traitement lancé puis arrêté avant la réponse du modèle : la réponse tardive est ignorée.
    expect((await as('POST', `/api/workflows/${id}/assistant`, { message: 'Ajoute un archivage. [[mock:slow]]' })).statusCode).toBe(200);
    const busy = await state(as, id);
    expect(busy).toMatchObject({ working: true, status: 'analyzing' });
    expect(busy.progressLog.length).toBeGreaterThan(0);
    expect((await as('POST', `/api/workflows/${id}/assistant`, { message: 'Autre chose' })).statusCode).toBe(409);
    expect((await as('GET', '/api/workflows/assistant/activity')).json().find((a: { workflowId: string }) => a.workflowId === id)).toMatchObject({ status: 'analyzing' });
    await as('POST', `/api/workflows/${id}/assistant/stop`, {});
    await pendingAssistant(id);
    let s = await state(as, id);
    expect(s.working).toBe(false);
    expect(s.messages.at(-1)).toMatchObject({ kind: 'stopped', data: { phase: 'analyze' } });
    expect((await as('GET', '/api/workflows/assistant/activity')).json().find((a: { workflowId: string }) => a.workflowId === id)).toMatchObject({ status: 'idle', lastKind: 'stopped' });

    // Redémarrage du serveur pendant un traitement : marqué interrompu, à relancer.
    run("UPDATE workflow_assistant SET status = 'building' WHERE workflow_id = ?", [id]);
    expect(recoverInterruptedAssistants()).toBe(1);
    s = await state(as, id);
    expect(s.messages.at(-1)).toMatchObject({ kind: 'error', data: { retry: true, phase: 'build' } });
  });

  it("réserve la conversation au propriétaire et refuse un message vide sans appeler le modèle", async () => {
    const as = await session('alice');
    const id = await create(as, 'Des CSV en entrée, un Excel en sortie, total par client.');
    const bob = await session('bob');
    expect((await bob('GET', `/api/workflows/${id}/assistant`)).statusCode).toBe(404);
    expect((await bob('POST', `/api/workflows/${id}/assistant`, { message: 'Ajoute un PDF' })).statusCode).toBe(404);
    expect((await bob('POST', `/api/workflows/${id}/assistant/confirm`, {})).statusCode).toBe(404);
    expect((await bob('GET', '/api/workflows/assistant/activity')).json().some((a: { workflowId: string }) => a.workflowId === id)).toBe(false);
    const before = calls('workflow');
    expect((await as('POST', `/api/workflows/${id}/assistant`, { message: ' ' })).statusCode).toBe(400);
    expect(calls('workflow')).toBe(before);
  });
});

describe('Vérifications de sécurité d’un plan', () => {
  const lit = (value: unknown) => ({ kind: 'literal', value });
  const plan = (steps: unknown[], locations: unknown[] = [{ id: 'sortie', label: 'Sortie', access: 'write' }]) =>
    PlanSchema.parse({ name: 'T', locations, steps });
  const failed = (p: ReturnType<typeof plan>) => safetyChecks(p).filter((c) => !c.ok).map((c) => `${c.id}: ${c.details.join(' | ')}`);

  it('refuse les chemins qui sortiraient des dossiers ouverts, les emplacements non déclarés et les connecteurs inconnus', () => {
    const write = (path: unknown) => ({ id: 'depot', type: 'write_file', location: 'sortie', path, content: { kind: 'ref', path: 'steps.x' }, as: 'excel' });
    expect(failed(plan([write(lit('ok.xlsx'))]))).toEqual([]);
    expect(failed(plan([write({ kind: 'template', text: '{{inputs.a}}/{{inputs.b}}.xlsx' })]))).toEqual([]);
    for (const bad of ['../secret.xlsx', '/etc/x.xlsx', 'C:\\x.xlsx', '\\\\serveur\\x.xlsx', 'a/../../b.xlsx'])
      expect(failed(plan([write(lit(bad))]))[0]).toMatch(/^paths: /);
    expect(failed(plan([write({ kind: 'template', text: 'a/{{inputs.x}}/../b.xlsx' })]))[0]).toMatch(/^paths: /);
    expect(failed(plan([{ ...write(lit('a.xlsx')), location: 'ailleurs' }]))[0]).toMatch(/^locations: .*non déclaré/);
    expect(failed(plan([write(lit('a.xlsx'))], [{ id: 'sortie', label: 'Sortie', access: 'read' }]))[0]).toMatch(/^locations: .*n'accorde pas/);
    expect(failed(plan([{ id: 'api', type: 'connector', operation: 'inconnu.op', input: {} }]))[0]).toMatch(/^connectors: /);
    const ok = safetyChecks(plan([write(lit('a.xlsx'))]));
    expect(ok.map((c) => c.id)).toEqual(['format', 'connectors', 'locations', 'paths', 'files', 'limits']);
    expect(ok.find((c) => c.id === 'locations')!.details).toEqual(['Sortie : dépôt']);
  });
});

describe('pièces jointes de la conversation (même règle que pour les outils)', () => {
  /** Formulaire multipart : un message et des fichiers. */
  const form = (message: string, files: { name: string; content: string | Buffer }[]) => {
    const b = `----forge${Date.now()}`;
    const parts: Buffer[] = [Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="message"\r\n\r\n${message}\r\n`)];
    for (const f of files)
      parts.push(Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="files"; filename="${f.name}"\r\nContent-Type: application/octet-stream\r\n\r\n`), Buffer.from(f.content), Buffer.from('\r\n'));
    parts.push(Buffer.from(`--${b}--\r\n`));
    return { payload: Buffer.concat(parts), headers: { 'content-type': `multipart/form-data; boundary=${b}` } };
  };
  const CSV = ['Siret;Raison sociale;Code Postal', ...Array.from({ length: 20 }, (_, i) => `1234567890${String(i).padStart(4, '0')};Société ${i};750${String(i).padStart(2, '0')}`)].join('\n');

  async function post(username: string, url: string, message: string, files: { name: string; content: string | Buffer }[]) {
    const app = await buildApp();
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: username } });
    const cookies = { forge_sid: login.cookies.find((c) => c.name === 'forge_sid')!.value };
    return app.inject({ method: 'POST', url, cookies, ...form(message, files) });
  }

  it("à la création : le fichier est rangé, affiché dans la conversation, et l'IA en reçoit le résumé (modèle sans lecture de fichiers)", async () => {
    const seen: LlmRequest[] = [];
    const original = MockProvider.prototype.generate;
    const watch = vi.spyOn(MockProvider.prototype, 'generate').mockImplementation(function (this: MockProvider, req) {
      seen.push(req);
      return original.call(this, req);
    });
    try {
      const r = await post('alice', '/api/workflows/assistant', 'Compléter chaque entreprise du fichier avec l’annuaire', [{ name: 'entreprises.csv', content: CSV }]);
      expect(r.statusCode).toBe(200);
      const id = r.json().id;
      await pendingAssistant(id);
      const as = await session('alice');
      const s = await state(as, id);
      expect(s.attachments).toEqual([expect.objectContaining({ name: 'entreprises.csv', size: Buffer.byteLength(CSV) })]);
      expect(s.uploads.extensions).toContain('.csv');
      expect(s.messages[0]).toMatchObject({ role: 'user', data: { files: ['entreprises.csv'] } });
      expect(s.messages.at(-1).data.log.map((l: { label: string }) => l.label)).toContain('Lecture de vos pièces jointes (1 fichier)');
      const sent = seen.at(-1)!.messages.at(-1)!.content;
      expect(sent).toContain("## Pièces jointes de l'utilisateur (fichiers d'exemple)");
      expect(sent).toContain('Raison sociale');
      expect(sent).toContain('Société 1');
      expect(sent).not.toContain('Société 15'); // résumé : quelques lignes seulement
      expect(seen.at(-1)!.attachments ?? []).toEqual([]);

      // La construction reçoit aussi les pièces jointes.
      const built = await confirm(as, id);
      expect(built.messages.at(-1).kind).toBe('proposal');
      expect(seen.at(-1)!.purpose).toBe('workflow_build');
      expect(seen.at(-1)!.messages.at(-1)!.content).toContain('Raison sociale');

      // Retirée : plus transmise ; supprimée avec le workflow.
      const removed = (await as('DELETE', `/api/workflows/${id}/attachments/${s.attachments[0].id}`)).json();
      expect(removed.attachments).toEqual([]);
      await say(as, id, 'Et sans le fichier ?');
      // Pièce jointe retirée : l'IA sait qu'il n'y a plus de fichier d'exemple (elle peut en redemander un).
      expect(seen.at(-1)!.messages.at(-1)!.content).not.toContain('entreprises.csv');
      expect(seen.at(-1)!.messages.at(-1)!.content).toContain("Aucune : l'agent n'a joint aucun fichier d'exemple.");
    } finally {
      watch.mockRestore();
    }
  });

  it('si le modèle sait lire des fichiers : le contenu complet ; si cet envoi échoue, nouvel essai avec le résumé', async () => {
    const original = MockProvider.prototype.generate;
    const seen: LlmRequest[] = [];
    let refuseFull = false;
    (MockProvider.prototype as LlmProvider).capabilities = async () => ({ vision: true, pdf: true });
    const watch = vi.spyOn(MockProvider.prototype, 'generate').mockImplementation(function (this: MockProvider, req) {
      seen.push(req);
      if (refuseFull && req.messages.at(-1)!.content.includes('Société 15')) throw new LlmError('LLM HTTP 400 : format refusé');
      return original.call(this, req);
    });
    try {
      const r = await post('alice', '/api/workflows/assistant', 'Compléter chaque entreprise du fichier', [{ name: 'entreprises.csv', content: CSV }]);
      const id = r.json().id;
      await pendingAssistant(id);
      expect(seen.at(-1)!.messages.at(-1)!.content).toContain('Société 15');
      const as = await session('alice');
      expect((await state(as, id)).messages.at(-1).data.log.flatMap((l: { details?: string[] }) => l.details ?? [])).toContain('Le modèle sait lire les fichiers : ils lui sont transmis.');

      refuseFull = true;
      const s = await say(as, id, 'Ajoute le code postal');
      expect(s.messages.at(-1).kind).toBe('scenario');
      expect(seen.at(-1)!.messages.at(-1)!.content).not.toContain('Société 15');
      expect(seen.at(-1)!.messages.at(-1)!.content).toContain('Société 1');
    } finally {
      watch.mockRestore();
      delete (MockProvider.prototype as LlmProvider).capabilities;
    }
  });

  it('mêmes contrôles que pour les outils : format, nombre ; un fichier refusé ne crée pas de workflow', async () => {
    const before = one<{ n: number }>('SELECT COUNT(*) AS n FROM workflows')!.n;
    const bad = await post('alice', '/api/workflows/assistant', 'Traiter ce programme', [{ name: 'outil.exe', content: 'MZ' }]);
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatch(/n'est pas accepté/);
    expect(one<{ n: number }>('SELECT COUNT(*) AS n FROM workflows')!.n).toBe(before);
    const six = Array.from({ length: 6 }, (_, i) => ({ name: `f${i}.csv`, content: 'a;b\n1;2' }));
    expect((await post('alice', '/api/workflows/assistant', 'Traiter ces fichiers', six)).json().error).toMatch(/au maximum 5 fichiers/);
  });
});
