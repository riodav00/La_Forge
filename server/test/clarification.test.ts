/**
 * Cadrage : les règles « quand poser des questions » viennent des skills (bloc `clarification`) ; le code fixe le
 * mécanisme (3 questions par série, 3 séries au plus) et permet de joindre un fichier d'exemple en répondant.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { User } from '../src/core/auth.ts';
import { seedUsers } from '../src/core/auth.ts';
import { getDb, json, one } from '../src/core/db.ts';
import { loadSkillFromDisk } from '../src/core/skills.ts';
import { buildApp } from '../src/http/server.ts';
import { MockProvider } from '../src/llm/mock.ts';
import type { LlmRequest } from '../src/llm/types.ts';
import { loadModules } from '../src/modules/registry.ts';
import { answerQuestions, createSession, MAX_QUESTION_ROUNDS, pendingJob, sessionView } from '../src/pipeline/orchestrator.ts';
import { pendingAssistant } from '../src/workflows/assistant.ts';

let alice: User;

beforeAll(async () => {
  getDb();
  seedUsers();
  await loadModules();
  alice = one<User>("SELECT id, username, display_name, role, active FROM users WHERE username = 'alice'")!;
});

function spyLlm(fake?: (req: LlmRequest) => string | undefined) {
  const seen: LlmRequest[] = [];
  const original = MockProvider.prototype.generate;
  const spy = vi.spyOn(MockProvider.prototype, 'generate').mockImplementation(function (this: MockProvider, req) {
    seen.push(req);
    const text = fake?.(req);
    return text !== undefined ? Promise.resolve({ text, provider: 'mock', model: 'mock' }) : original.call(this, req);
  });
  return { seen, restore: () => spy.mockRestore() };
}

async function login(username: string) {
  const app = await buildApp();
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: username } });
  const cookies = { forge_sid: r.cookies.find((c) => c.name === 'forge_sid')!.value };
  return { app, cookies };
}

const preview = (n: number) => `preview/${n}`;
const CSV = 'Client;Montant\nDupont;120\nMartin;80\n';

describe('règles de cadrage dans les skills', () => {
  it('les deux skills livrés portent leurs règles, données à l’analyse (pas à la fabrication)', async () => {
    expect(loadSkillFromDisk('html-app').clarification).toContain("aucun fichier d'exemple n'est joint");
    expect(loadSkillFromDisk('workflow').clarification).toContain('les traitements ne sont pas décrits');

    const llm = spyLlm();
    try {
      const id = createSession({ user: alice, cardId: 'app', description: 'Un calculateur de prix TTC avec remise et TVA au choix', files: [] });
      await pendingJob(id);
      const analyze = llm.seen.find((r) => r.purpose === 'analyze')!.system;
      expect(analyze).toContain('Règles de cadrage de ce type d\'outil');
      expect(analyze).toContain('Un calculateur, un formulaire ou une liste de contrôle décrits clairement');
      expect(analyze).toContain('« Joindre un fichier »');
      // Une demande claire va droit au plan : le cadrage ne dénature pas les applications.
      expect(sessionView(id, alice, false, preview).status).toBe('plan');
    } finally {
      llm.restore();
    }
  });
});

describe('workflows : demande vague', () => {
  it('demande les traitements et un fichier d’exemple, puis propose le scénario', async () => {
    const llm = spyLlm();
    try {
      const { app, cookies } = await login('alice');
      const r = await app.inject({ method: 'POST', url: '/api/workflows/assistant', cookies, payload: { message: 'Le fichier présent dans le dossier doit être lu et transformé' } });
      const id = r.json().id as string;
      await pendingAssistant(id);
      const system = llm.seen.find((q) => q.purpose === 'workflow')!.system;
      expect(system).toContain('Règles de cadrage (quand poser des questions)');
      expect(system).toContain('« le fichier doit être lu et transformé »');
      expect(system).not.toContain('Préfère proposer avec des hypothèses raisonnables plutôt que poser des questions');
      expect(llm.seen.at(-1)!.messages.at(-1)!.content).toContain("Aucune : l'agent n'a joint aucun fichier d'exemple.");

      let s = (await app.inject({ method: 'GET', url: `/api/workflows/${id}/assistant`, cookies })).json();
      const q = s.messages.at(-1);
      expect(q.kind).toBe('questions');
      expect(q.data.questions.map((x: { question: string }) => x.question)).toEqual([
        'Quels traitements faut-il appliquer au fichier ?',
        'Avez-vous un fichier d’exemple ? Joignez-le avec le bouton « Joindre un fichier » ci-dessous.',
      ]);

      await app.inject({ method: 'POST', url: `/api/workflows/${id}/assistant`, cookies, payload: { message: 'Calculer des totaux par client ; je n’en ai pas, continuez avec des hypothèses' } });
      await pendingAssistant(id);
      s = (await app.inject({ method: 'GET', url: `/api/workflows/${id}/assistant`, cookies })).json();
      expect(s.messages.at(-1).kind).toBe('scenario');
      expect(llm.seen.at(-1)!.messages.at(-1)!.content).toContain("L'agent a répondu à 1 série(s) de questions (3 au plus)");
    } finally {
      llm.restore();
    }
  });

  it(`au plus ${MAX_QUESTION_ROUNDS} séries de questions : ensuite, un scénario est exigé`, async () => {
    // Une IA qui questionnerait sans fin : la 4e série est refusée et redemandée comme scénario.
    const llm = spyLlm((req) =>
      req.purpose === 'workflow' && !req.messages.at(-1)!.content.includes('## CORRECTION')
        ? JSON.stringify({ status: 'questions', message: 'Encore une précision :', questions: [{ question: 'Quel format ?', choices: ['Excel', 'CSV'] }] })
        : undefined,
    );
    try {
      const { app, cookies } = await login('alice');
      const id = (await app.inject({ method: 'POST', url: '/api/workflows/assistant', cookies, payload: { message: 'Faire la synthèse des ventes par client' } })).json().id as string;
      await pendingAssistant(id);
      for (let i = 1; i < MAX_QUESTION_ROUNDS; i++) {
        await app.inject({ method: 'POST', url: `/api/workflows/${id}/assistant`, cookies, payload: { message: 'Excel' } });
        await pendingAssistant(id);
      }
      let s = (await app.inject({ method: 'GET', url: `/api/workflows/${id}/assistant`, cookies })).json();
      expect(s.messages.filter((m: { kind: string }) => m.kind === 'questions')).toHaveLength(MAX_QUESTION_ROUNDS);
      await app.inject({ method: 'POST', url: `/api/workflows/${id}/assistant`, cookies, payload: { message: 'Excel, déposé dans Sortie' } });
      await pendingAssistant(id);
      s = (await app.inject({ method: 'GET', url: `/api/workflows/${id}/assistant`, cookies })).json();
      expect(s.messages.filter((m: { kind: string }) => m.kind === 'questions')).toHaveLength(MAX_QUESTION_ROUNDS);
      expect(s.messages.at(-1).kind).toBe('scenario');
      const tries = llm.seen.filter((r) => r.purpose === 'workflow').slice(-2);
      expect(tries[0].messages.at(-1)!.content).toContain('propose maintenant un scénario');
      expect(tries[1].messages.at(-1)!.content).toContain('séries de questions déjà posées');
    } finally {
      llm.restore();
    }
  });
});

describe('applications : plusieurs séries de questions, fichier joint en répondant', () => {
  it(`jusqu’à ${MAX_QUESTION_ROUNDS} séries, réponses cumulées, puis plan obligatoire`, async () => {
    const llm = spyLlm((req) =>
      req.purpose === 'analyze' && !req.system.includes('tu dois maintenant produire un "plan"')
        ? JSON.stringify({ status: 'questions', questions: [{ id: 'q1', question: 'Quel calcul ?', choices: ['Total', 'Moyenne'] }] })
        : undefined,
    );
    try {
      const id = createSession({ user: alice, cardId: 'app', description: 'Un outil pour mes factures du mois', files: [] });
      await pendingJob(id);
      for (let i = 1; i <= MAX_QUESTION_ROUNDS; i++) {
        expect(sessionView(id, alice, false, preview).status).toBe('questions');
        answerQuestions(id, alice, { q1: `Réponse ${i}` });
        await pendingJob(id);
      }
      const v = sessionView(id, alice, false, preview);
      expect(v.status).toBe('plan');
      expect(v.answers.map((a) => a.answer)).toEqual(['Réponse 1', 'Réponse 2', 'Réponse 3']);
      const systems = llm.seen.filter((r) => r.purpose === 'analyze').map((r) => r.system);
      expect(systems[1]).toContain('déjà répondu à 1 série(s) de questions (3 au plus)');
      expect(systems.at(-1)).toContain('déjà répondu à 3 séries de questions : tu dois maintenant produire un "plan"');
    } finally {
      llm.restore();
    }
  });

  it("un fichier d'exemple joint avec les réponses rejoint la demande et l'analyse suivante", async () => {
    const llm = spyLlm((req) =>
      req.purpose === 'analyze' && !req.messages[0].content.includes('Montant')
        ? JSON.stringify({ status: 'questions', questions: [{ id: 'q1', question: 'Avez-vous un fichier d’exemple ?', choices: ['Je n’en ai pas, continuez sans'] }] })
        : undefined,
    );
    try {
      const id = createSession({ user: alice, cardId: 'app', description: 'Traiter mon fichier de ventes chaque semaine', files: [] });
      await pendingJob(id);
      expect(sessionView(id, alice, false, preview).status).toBe('questions');

      const { app, cookies } = await login('alice');
      const b = `----forge${Date.now()}`;
      const body = [
        `--${b}\r\nContent-Disposition: form-data; name="answers"\r\n\r\n${JSON.stringify({ q1: 'Le voici' })}\r\n`,
        `--${b}\r\nContent-Disposition: form-data; name="files"; filename="ventes.csv"\r\nContent-Type: text/csv\r\n\r\n${CSV}\r\n`,
        `--${b}--\r\n`,
      ].join('');
      const bad = await (await login('bob')).app.inject({ method: 'POST', url: `/api/sessions/${id}/answers`, cookies: (await login('bob')).cookies, payload: Buffer.from(body), headers: { 'content-type': `multipart/form-data; boundary=${b}` } });
      expect(bad.statusCode).toBe(404);
      const r = await app.inject({ method: 'POST', url: `/api/sessions/${id}/answers`, cookies, payload: Buffer.from(body), headers: { 'content-type': `multipart/form-data; boundary=${b}` } });
      expect(r.statusCode).toBe(200);
      await pendingJob(id);

      const v = sessionView(id, alice, false, preview);
      expect(v.status).toBe('plan');
      expect(v.messages.find((m) => m.kind === 'answers')!.data).toMatchObject({ files: ['ventes.csv'] });
      const row = one<{ sample_files: string; profiles: string }>('SELECT sample_files, profiles FROM gen_sessions WHERE id = ?', [id])!;
      expect(json.parse<{ name: string }[]>(row.sample_files, []).map((f) => f.name)).toEqual(['ventes.csv']);
      expect(json.parse<unknown[]>(row.profiles, [])).toHaveLength(1);
      expect(llm.seen.filter((q) => q.purpose === 'analyze').at(-1)!.messages[0].content).toContain('Montant');

      // Un format refusé est signalé, sans rien enregistrer.
      const exe = createSession({ user: alice, cardId: 'app', description: 'Traiter mon fichier de ventes chaque semaine', files: [] });
      await pendingJob(exe);
      expect(() => answerQuestions(exe, alice, { q1: 'Le voici' }, [{ name: 'outil.exe', data: Buffer.from('MZ') }])).toThrow(/outil\.exe/);
      expect(sessionView(exe, alice, false, preview).status).toBe('questions');
    } finally {
      llm.restore();
    }
  });

  it("un fichier d'exemple peut aussi accompagner un message libre, après le premier échange", async () => {
    const llm = spyLlm((req) =>
      req.purpose === 'analyze' && !req.messages[0].content.includes('Montant')
        ? JSON.stringify({ status: 'questions', questions: [{ id: 'q1', question: 'Quel format ?', choices: ['CSV'] }] })
        : undefined,
    );
    try {
      const id = createSession({ user: alice, cardId: 'app', description: 'Traiter mon fichier de ventes chaque semaine', files: [] });
      await pendingJob(id);
      answerQuestions(id, alice, { q1: 'CSV' });
      await pendingJob(id);
      expect(sessionView(id, alice, false, preview).status).toBe('questions');

      const { app, cookies } = await login('alice');
      const b = `----forge${Date.now()}`;
      const body = [
        `--${b}\r\nContent-Disposition: form-data; name="message"\r\n\r\nVoici mon fichier\r\n`,
        `--${b}\r\nContent-Disposition: form-data; name="files"; filename="ventes.csv"\r\nContent-Type: text/csv\r\n\r\n${CSV}\r\n`,
        `--${b}--\r\n`,
      ].join('');
      const r = await app.inject({ method: 'POST', url: `/api/sessions/${id}/message`, cookies, payload: Buffer.from(body), headers: { 'content-type': `multipart/form-data; boundary=${b}` } });
      expect(r.statusCode).toBe(200);
      await pendingJob(id);

      const v = sessionView(id, alice, false, preview);
      expect(v.messages.filter((m) => m.role === 'user').at(-1)!.data).toMatchObject({ files: ['ventes.csv'] });
      const row = one<{ sample_files: string }>('SELECT sample_files FROM gen_sessions WHERE id = ?', [id])!;
      expect(json.parse<{ name: string }[]>(row.sample_files, []).map((f) => f.name)).toEqual(['ventes.csv']);
      expect(llm.seen.filter((q) => q.purpose === 'analyze').at(-1)!.messages[0].content).toContain('Montant');
    } finally {
      llm.restore();
    }
  });
});
