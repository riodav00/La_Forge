/**
 * « Aide-moi à choisir » : orientation entre outil et workflow (fournisseur simulé) en tâche de fond, avec avancement,
 * notes de chaque type et création directe ; filet de bascule dans l'analyse d'une demande d'outil.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { User } from '../src/core/auth.ts';
import { seedUsers } from '../src/core/auth.ts';
import { all, getDb, one } from '../src/core/db.ts';
import { buildApp } from '../src/http/server.ts';
import { MockProvider } from '../src/llm/mock.ts';
import type { LlmRequest } from '../src/llm/types.ts';
import { loadModules } from '../src/modules/registry.ts';
import { platformCapabilities, savePlatformCapabilities } from '../src/core/capabilities.ts';
import { createSession, pendingJob, sessionView } from '../src/pipeline/orchestrator.ts';
import { pendingTriage, TRIAGE_MAX_QUESTIONS } from '../src/pipeline/triage.ts';
import { pendingAssistant } from '../src/workflows/assistant.ts';
import { saveWorkflowSettings, workflowSettings } from '../src/workflows/settings.ts';

let alice: User;

beforeAll(async () => {
  getDb();
  seedUsers();
  await loadModules();
  alice = one<User>("SELECT id, username, display_name, role, active FROM users WHERE username = 'alice'")!;
});

async function login(username: string) {
  const app = await buildApp();
  const r = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password: username } });
  const cookies = { forge_sid: r.cookies.find((c) => c.name === 'forge_sid')!.value };
  const as = {
    json: (method: 'GET' | 'POST', url: string, payload?: Record<string, unknown>) => app.inject({ method, url, cookies, ...(payload ? { payload } : {}) }),
    form: (url: string, message: string, files: { name: string; content: string }[] = []) => {
      const b = `----forge${Date.now()}`;
      const parts = [`--${b}\r\nContent-Disposition: form-data; name="message"\r\n\r\n${message}\r\n`];
      for (const f of files) parts.push(`--${b}\r\nContent-Disposition: form-data; name="files"; filename="${f.name}"\r\nContent-Type: application/octet-stream\r\n\r\n${f.content}\r\n`);
      parts.push(`--${b}--\r\n`);
      return app.inject({ method: 'POST', url, cookies, payload: Buffer.from(parts.join('')), headers: { 'content-type': `multipart/form-data; boundary=${b}` } });
    },
    /** Premier message, puis état une fois l'analyse terminée. */
    start: async (message: string, files: { name: string; content: string }[] = []) => {
      const r = await as.form('/api/triage', message, files);
      expect(r.statusCode).toBe(200);
      expect(r.json().working).toBe(true);
      await pendingTriage(r.json().id);
      return (await as.json('GET', `/api/triage/${r.json().id}`)).json();
    },
    say: async (id: string, message: string) => {
      const r = await as.json('POST', `/api/triage/${id}/message`, { message });
      expect(r.statusCode).toBe(200);
      await pendingTriage(id);
      return (await as.json('GET', `/api/triage/${id}`)).json();
    },
  };
  return as;
}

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

const labels = (t: { log: { label: string; state: string }[] }) => t.log.map((s) => `${s.label} : ${s.state}`);
const CSV = 'Client;Montant\nDupont;120\nMartin;80\n';

describe('Aide-moi à choisir', () => {
  it("avancement, question qui départage, puis récapitulatif, notes de chaque type et recommandation", async () => {
    const llm = spyLlm();
    const { source: _source, ...caps } = platformCapabilities();
    savePlatformCapabilities({ ...caps, storage: true });
    try {
      const as = await login('alice');
      const t = await as.start('Je reçois des relevés de ventes et je veux le total par client', [{ name: 'ventes.csv', content: CSV }]);
      expect(t).toMatchObject({ working: false, error: null, decision: null, files: ['ventes.csv'] });
      expect(t.messages.at(-1)).toMatchObject({ role: 'assistant', kind: 'question', choices: expect.arrayContaining(['Il doit produire des fichiers tout seul']) });
      expect(labels(t)).toEqual([
        'Prise en compte de votre demande : done',
        'Analyse de vos fichiers : done',
        "Réflexion de l'IA sur votre besoin : done",
        'Question pour préciser votre besoin : done',
      ]);
      expect(t.log[1].details).toEqual(['ventes.csv : 2 colonnes, 2 lignes']);

      // Les types proposés sont les cartes visibles, avec leur cadre et les possibilités de la Forge.
      const system = llm.seen.at(-1)!.system;
      expect(system).toContain('Identifiant : app');
      expect(system).toContain('Identifiant : workflow');
      expect(system).not.toContain('Identifiant : import');
      expect(system).toMatch(/Cadre :\n {4}Pour : lister des fichiers/);
      expect(system).toContain('conserver dans la Forge des données'); // l'outil peut stocker des données partagées
      expect(llm.seen.at(-1)!.messages[0].content).toContain('Client');

      const d = await as.say(t.id, 'Il doit produire des fichiers tout seul');
      expect(labels(d)).toEqual([
        'Prise en compte de votre réponse : done',
        "Réflexion de l'IA sur votre besoin : done",
        'Récapitulatif du besoin : done',
        'Ma recommandation : done',
      ]);
      expect(d.decision).toMatchObject({ cardId: 'workflow', summary: expect.stringContaining('relevés de ventes'), why: expect.any(String) });
      expect(d.decision.scores.map((s: { cardId: string; score: number }) => [s.cardId, s.score])).toEqual([['workflow', 85], ['app', 30]]);
      expect(d.decision.scores[0].pros.length).toBeGreaterThan(0);
      expect(d.options.map((o: { id: string }) => o.id)).toEqual(['workflow', 'app']);
      expect(one<{ n: number }>("SELECT count(*) AS n FROM llm_calls WHERE purpose = 'triage' AND user_id = ?", [alice.id])!.n).toBeGreaterThanOrEqual(2);

      const bob = await login('bob');
      expect((await bob.json('GET', `/api/triage/${t.id}`)).statusCode).toBe(404);
      expect((await bob.json('POST', `/api/triage/${t.id}/create`, { cardId: 'workflow' })).statusCode).toBe(404);
    } finally {
      savePlatformCapabilities(caps);
      llm.restore();
    }
  });

  it('crée directement le workflow choisi, avec le récapitulatif comme demande et les fichiers en pièces jointes', async () => {
    const as = await login('alice');
    const t = await as.start('Chaque mois, faire le total par client des relevés de ventes', [{ name: 'ventes.csv', content: CSV }]);
    expect(t.decision.cardId).toBe('workflow');
    const r = await as.json('POST', `/api/triage/${t.id}/create`, { cardId: 'workflow' });
    expect(r.statusCode).toBe(200);
    expect(r.json().kind).toBe('workflow');
    await pendingAssistant(r.json().id);
    const s = (await as.json('GET', `/api/workflows/${r.json().id}/assistant`)).json();
    expect(s.messages[0]).toMatchObject({ role: 'user', text: t.decision.summary, data: { files: ['ventes.csv'] } });
    expect(s.attachments.map((a: { name: string }) => a.name)).toEqual(['ventes.csv']);
  });

  it("ou l'autre type, au choix de l'utilisateur : la demande d'outil part aussitôt en analyse", async () => {
    const as = await login('alice');
    const t = await as.start('Chaque mois, faire le total par client des relevés de ventes', [{ name: 'ventes.csv', content: CSV }]);
    const r = (await as.json('POST', `/api/triage/${t.id}/create`, { cardId: 'app' })).json();
    expect(r.kind).toBe('tool');
    await pendingJob(r.id);
    const v = sessionView(r.id, alice, false, (n) => `preview/${n}`);
    expect(v.description).toBe(t.decision.summary);
    expect(v.messages[0].data).toMatchObject({ files: ['ventes.csv'] });
    expect(['plan', 'questions']).toContain(v.status);
  });

  it("une précision rouvre la recommandation ; pas de création tant qu'elle n'est pas rendue", async () => {
    const as = await login('alice');
    const t = await as.start('Un formulaire pour saisir les notes de frais et calculer le total');
    expect(t.decision).toMatchObject({ cardId: 'app' });
    const r = await as.json('POST', `/api/triage/${t.id}/message`, { message: 'En fait il doit tourner automatiquement chaque mois sur un dossier [[mock:slow]]' });
    expect((await as.json('POST', `/api/triage/${t.id}/message`, { message: 'Encore' })).statusCode).toBe(409);
    expect((await as.json('POST', `/api/triage/${t.id}/create`, { cardId: 'app' })).statusCode).toBe(409);
    expect(r.json().decision).toBeNull();
    await pendingTriage(t.id);
    const again = (await as.json('GET', `/api/triage/${t.id}`)).json();
    expect(again.messages.filter((m: { role: string }) => m.role === 'user')).toHaveLength(2);
    expect(again.decision).not.toBeNull();
  });

  it(`conclut au plus tard après ${TRIAGE_MAX_QUESTIONS} questions`, async () => {
    // Une IA qui voudrait toujours questionner : la Forge n'enregistre plus de question au-delà de la limite.
    const llm = spyLlm((req) =>
      req.purpose === 'triage' && !req.system.includes('réponds maintenant') ? JSON.stringify({ status: 'question', question: 'Encore une question ?', choices: [] }) : undefined,
    );
    try {
      const as = await login('alice');
      let t = await as.start('Je ne sais pas trop');
      for (let i = 1; i < TRIAGE_MAX_QUESTIONS; i++) t = await as.say(t.id, 'Je ne sais pas');
      expect(t.messages.filter((m: { kind?: string }) => m.kind === 'question')).toHaveLength(TRIAGE_MAX_QUESTIONS);
      t = await as.say(t.id, 'Toujours pas');
      expect(llm.seen.at(-1)!.system).toContain('réponds maintenant par une "decision"');
      expect(t.decision).not.toBeNull();
    } finally {
      llm.restore();
    }
  });

  it("une réponse inexploitable de l'IA est signalée, l'étape en cours marquée en échec", async () => {
    const llm = spyLlm((req) => (req.purpose === 'triage' ? 'pas du JSON' : undefined));
    try {
      const as = await login('alice');
      const t = await as.start('Un calculateur de TVA');
      expect(t.working).toBe(false);
      expect(t.error).toContain('format inattendu');
      expect(labels(t).at(-1)).toBe("Réflexion de l'IA sur votre besoin : failed");
    } finally {
      llm.restore();
    }
  });

  it('refuse un format de fichier accepté par aucun type, et rien à choisir avec un seul type', async () => {
    const as = await login('alice');
    const bad = await as.form('/api/triage', 'Traiter ce programme', [{ name: 'outil.exe', content: 'MZ' }]);
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toContain('outil.exe');

    const admin = one<{ id: number }>("SELECT id FROM users WHERE username = 'admin'")!;
    const before = workflowSettings();
    saveWorkflowSettings({ ...before, enabled: false }, admin.id);
    try {
      expect((await as.form('/api/triage', 'Un calculateur de TVA')).statusCode).toBe(400);
    } finally {
      saveWorkflowSettings(before, admin.id);
    }
  });
});

describe('filet de bascule vers un workflow', () => {
  it("l'analyse signale qu'un workflow conviendrait mieux ; la bascule crée le workflow avec la demande et les fichiers", async () => {
    const llm = spyLlm();
    try {
      const id = createSession({ user: alice, cardId: 'app', description: 'Chaque mois, faire le total par client des fichiers de ventes', files: [{ name: 'ventes.csv', data: Buffer.from(CSV) }] });
      await pendingJob(id);
      const v = sessionView(id, alice, false, (n) => `preview/${n}`);
      expect(v.status).toBe('plan');
      expect(v.plan?.workflow).toContain('workflow');
      expect(v.plan?.steps.length).toBeGreaterThan(0);
      const analyze = llm.seen.find((r) => r.purpose === 'analyze')!;
      expect(analyze.system).toContain('« Automatiser un traitement »');
      expect(analyze.system).toContain('"workflow": "facultatif"');

      const bob = await login('bob');
      expect((await bob.json('POST', `/api/sessions/${id}/to-workflow`)).statusCode).toBe(404);

      const as = await login('alice');
      const r = await as.json('POST', `/api/sessions/${id}/to-workflow`);
      expect(r.statusCode).toBe(200);
      await pendingAssistant(r.json().id);
      const s = (await as.json('GET', `/api/workflows/${r.json().id}/assistant`)).json();
      expect(s.messages[0].text).toBe('Chaque mois, faire le total par client des fichiers de ventes');
      expect(s.attachments.map((a: { name: string }) => a.name)).toEqual(['ventes.csv']);
      // La demande d'outil reste dans les brouillons.
      expect(all<{ status: string }>('SELECT status FROM gen_sessions WHERE id = ?', [id])[0].status).toBe('plan');
    } finally {
      llm.restore();
    }
  });

  it("pas de bascule proposée pour un besoin d'écran, ni quand les workflows sont fermés", async () => {
    const calc = createSession({ user: alice, cardId: 'app', description: 'Un calculateur de prix TTC avec remise et TVA au choix', files: [] });
    await pendingJob(calc);
    expect(sessionView(calc, alice, false, (n) => `preview/${n}`).plan?.workflow).toBeUndefined();

    const llm = spyLlm();
    const admin = one<{ id: number }>("SELECT id FROM users WHERE username = 'admin'")!;
    const before = workflowSettings();
    saveWorkflowSettings({ ...before, enabled: false }, admin.id);
    try {
      const id = createSession({ user: alice, cardId: 'app', description: 'Chaque mois, faire le total par client des fichiers de ventes', files: [] });
      await pendingJob(id);
      expect(sessionView(id, alice, false, (n) => `preview/${n}`).plan?.workflow).toBeUndefined();
      expect(llm.seen.find((r) => r.purpose === 'analyze')!.system).not.toContain('"workflow"');
      const as = await login('alice');
      expect((await as.json('POST', `/api/sessions/${id}/to-workflow`)).statusCode).toBe(403);
    } finally {
      saveWorkflowSettings(before, admin.id);
      llm.restore();
    }
  });
});
