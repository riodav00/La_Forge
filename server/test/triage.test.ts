/**
 * Assistant de conception (ADR-004, lot 1) : cahier du besoin, questions, test de nécessité de l'IA, scénarios vérifiés
 * par la Forge, justification ; filet de bascule dans l'analyse d'une demande d'outil.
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
import { checkProposal, markChoosable, pendingTriage, scenarioLevel, TRIAGE_MAX_ROUNDS } from '../src/pipeline/triage.ts';
import { saveStudioSettings, STUDIO_DEFAULTS } from '../src/studio/settings.ts';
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
    say: async (id: string, message: string, scenario?: string) => {
      const r = await as.json('POST', `/api/triage/${id}/message`, { message, ...(scenario ? { scenario } : {}) });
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
type S = { id: string; title: string; level: number; confidence: number; choosable: boolean; solution: boolean; usesAi: boolean; components: { kind: string; action: string }[] };

describe('Assistant de conception', () => {
  it('cahier du besoin, série de questions, puis scénarios du plus sobre au plus lourd', async () => {
    const llm = spyLlm();
    const { source: _source, ...caps } = platformCapabilities();
    savePlatformCapabilities({ ...caps, storage: true });
    try {
      const as = await login('alice');
      const t = await as.start('Je reçois des relevés de ventes et je veux le total par client', [{ name: 'ventes.csv', content: CSV }]);
      expect(t).toMatchObject({ working: false, error: null, proposal: null, files: ['ventes.csv'] });
      const q = t.messages.at(-1);
      expect(q).toMatchObject({ role: 'assistant', kind: 'questions' });
      expect(q.questions).toHaveLength(2);
      expect(q.questions[0].choices).toContain('Il doit produire des fichiers tout seul');
      expect(labels(t)).toEqual([
        'Prise en compte de votre demande : done',
        'Analyse de vos fichiers : done',
        'Recherche de ce qui existe déjà : done',
        "Réflexion de l'IA sur votre besoin : done",
        'Questions pour préciser votre besoin : done',
      ]);
      expect(t.log[1].details).toEqual(['ventes.csv : 2 colonnes, 2 lignes']);
      // Cahier du besoin : 8 sections, chacune avec son état.
      expect(t.sections.map((s: { key: string }) => s.key)).toEqual(['utilisateurs', 'declencheur', 'donnees', 'regles', 'resultats', 'volumes', 'cas_particuliers', 'acces']);
      expect(t.brief.donnees).toMatchObject({ state: 'clair', text: expect.stringContaining('relevés') });

      // Les types proposés sont les cartes visibles, avec leur cadre et les possibilités de la Forge ; le cahier est relu.
      const system = llm.seen.at(-1)!.system;
      expect(system).toContain('Identifiant : app');
      expect(system).toContain('Identifiant : workflow');
      expect(system).not.toContain('Identifiant : import');
      expect(system).toMatch(/Cadre :\n {4}Pour : lister des fichiers/);
      expect(system).toContain('Test de nécessité de l');
      expect(system).toContain('Au-dessus de 60');

      const d = await as.say(t.id, 'Il doit produire des fichiers tout seul');
      expect(llm.seen.at(-1)!.messages[0].content).toContain('- donnees (clair)');
      expect(d.proposal.aiNeed.needed).toBe(false);
      const scenarios: S[] = d.proposal.scenarios;
      expect(scenarios[0]).toMatchObject({ title: 'Un workflow seul', level: 3, confidence: 85, choosable: true, solution: false, usesAi: false });
      expect(d.proposal.recommended).toBe(scenarios[0].id);
      expect(labels(d).at(-1)).toBe('Scénarios, du plus sobre au plus lourd : done');
      expect(one<{ n: number }>("SELECT count(*) AS n FROM llm_calls WHERE purpose = 'triage' AND user_id = ?", [alice.id])!.n).toBeGreaterThanOrEqual(2);

      const bob = await login('bob');
      expect((await bob.json('GET', `/api/triage/${t.id}`)).statusCode).toBe(404);
      expect((await bob.json('POST', `/api/triage/${t.id}/create`, { scenarioId: 's1' })).statusCode).toBe(404);
    } finally {
      savePlatformCapabilities(caps);
      llm.restore();
    }
  });

  it('lance le scénario choisi : le workflow est créé avec la demande du scénario et les fichiers en pièces jointes', async () => {
    const as = await login('alice');
    const t = await as.start('Chaque mois, faire le total par client des relevés de ventes', [{ name: 'ventes.csv', content: CSV }]);
    const s = t.proposal.scenarios[0];
    expect(s.components).toEqual([expect.objectContaining({ kind: 'workflow', action: 'create' })]);
    const r = await as.json('POST', `/api/triage/${t.id}/create`, { scenarioId: s.id });
    expect(r.statusCode).toBe(200);
    expect(r.json().kind).toBe('workflow');
    await pendingAssistant(r.json().id);
    const w = (await as.json('GET', `/api/workflows/${r.json().id}/assistant`)).json();
    expect(w.messages[0]).toMatchObject({ role: 'user', text: s.request ?? expect.any(String), data: { files: ['ventes.csv'] } });
    expect(w.attachments.map((a: { name: string }) => a.name)).toEqual(['ventes.csv']);
  });

  it("une application quand quelqu'un utilise un écran : la demande d'outil part aussitôt en analyse", async () => {
    const as = await login('alice');
    const t = await as.start('Un formulaire pour saisir les notes de frais et calculer le total');
    const s = t.proposal.scenarios[0];
    expect(s).toMatchObject({ title: 'Une application seule', choosable: true });
    const r = (await as.json('POST', `/api/triage/${t.id}/create`, { scenarioId: s.id })).json();
    expect(r.kind).toBe('tool');
    await pendingJob(r.id);
    const v = sessionView(r.id, alice, false, (n) => `preview/${n}`);
    expect(v.description).toContain('Un formulaire pour saisir les notes de frais');
    expect(['plan', 'questions']).toContain(v.status);
  });

  it("un agent demandé alors que des règles suffisent est écarté ; une justification qui apporte un fait le rend possible", async () => {
    saveStudioSettings({ ...STUDIO_DEFAULTS, enabled: true });
    try {
      const as = await login('alice');
      const t = await as.start('Chaque mois, totaliser les fichiers Excel de ventes du dossier, je veux un agent IA');
      // Le test de nécessité conclut que des règles suffisent : le scénario avec agent est écarté par la Forge.
      expect(t.proposal.aiNeed.needed).toBe(false);
      expect(t.proposal.scenarios.some((s: S) => s.usesAi)).toBe(false);
      expect(t.proposal.dropped).toEqual([expect.objectContaining({ title: 'Avec un agent IA', reason: expect.stringContaining('des règles suffisent') })]);

      // Factures de plusieurs fournisseurs : l'IA devient nécessaire ; le scénario sans IA ne répond plus au besoin (50 < 60).
      // Un workflow et le nouvel agent qu'il sollicite, à créer ensemble : une solution.
      const v = await as.say(t.id, 'Ce sont des factures de plusieurs fournisseurs, en PDF');
      const scenarios: S[] = v.proposal.scenarios;
      expect(v.proposal.aiNeed.needed).toBe(true);
      expect(scenarios.map((s) => [s.title, s.level, s.choosable])).toEqual([
        ['Un workflow seul', 3, false],
        ['Avec un agent IA', 6, true],
      ]);
      // Un scénario plus sobre qui ne répond pas au besoin (50 < 60) n'est pas choisissable ; le plus sobre qui répond l'est.
      const locked = scenarios.find((s) => !s.choosable)!;
      const r = await as.json('POST', `/api/triage/${t.id}/create`, { scenarioId: locked.id });
      expect(r.statusCode).toBe(403);
      expect(r.json().code).toBe('justify');
      // Justifier un scénario déjà choisissable est inutile ; une justification trop courte est refusée.
      expect((await as.json('POST', `/api/triage/${t.id}/message`, { message: 'Parce que', scenario: scenarios[1].id })).statusCode).toBe(400);
    } finally {
      saveStudioSettings({ ...STUDIO_DEFAULTS, enabled: false });
    }
  });

  it('justification : analysée comme une information sur le besoin, les scénarios sont repondérés', async () => {
    saveStudioSettings({ ...STUDIO_DEFAULTS, enabled: true });
    try {
      const as = await login('alice');
      // Simulation : un besoin d'agent un peu juste (70) face à un workflow sans IA qui répond (85).
      const llm = spyLlm((req) => {
        if (req.purpose !== 'triage') return undefined;
        const just = req.messages[0].content.includes('Justification');
        const accepted = /changent/.test(req.messages[0].content);
        return JSON.stringify({
          status: 'proposal',
          brief: {},
          ai_need: { needed: true, reason: 'Documents variés', checks: [] },
          scenarios: [
            { id: 'a', title: 'Sans IA', components: [{ kind: 'workflow', action: 'create', name: 'W', role: 'r' }], confidence: accepted ? 30 : 85, request: 'Je voudrais un workflow' },
            { id: 'b', title: 'Avec agent', components: [{ kind: 'workflow', action: 'create', name: 'W', role: 'r' }, { kind: 'agent', action: 'reuse', ref: 'inconnu', name: 'X', role: 'r' }], confidence: 90, request: 'Je voudrais un workflow et un agent' },
            { id: 'c', title: 'Nouvel agent', components: [{ kind: 'agent', action: 'create', name: 'A', role: 'r' }], confidence: 90, ai_reason: 'Mises en page variées', request: 'Je voudrais un agent' },
          ],
          recommended: 'c',
          why: 'Le plus simple',
          ...(just ? { justification_review: { accepted, reason: accepted ? 'Les formats changent' : 'Rien ne change' } } : {}),
        });
      });
      try {
        const t = await as.start('Traiter mes documents chaque mois');
        // Un outil existant inconnu de la liste fermée : scénario écarté. Le choix va au plus sobre qui répond.
        expect(t.proposal.dropped.map((d: { title: string }) => d.title)).toEqual(['Avec agent']);
        expect(t.proposal.scenarios.map((s: S) => [s.title, s.choosable])).toEqual([['Sans IA', true], ['Nouvel agent', false]]);
        expect(t.proposal.recommended).toBe('s1');
        const locked = t.proposal.scenarios[1];
        const j = await as.say(t.id, 'Les fichiers changent de format chaque mois, un tableau fixe ne suffit pas', locked.id);
        expect(j.messages.at(-2)).toMatchObject({ role: 'user', kind: 'justification', scenario: 'Nouvel agent' });
        expect(llm.seen.at(-1)!.system).toContain('## Justification de l');
        expect(llm.seen.at(-1)!.messages[0].content).toContain('Justification (pour le scénario « Nouvel agent ») : Les fichiers changent');
        expect(j.proposal.justificationReview).toEqual({ accepted: true, reason: 'Les formats changent' });
        expect(j.proposal.scenarios.map((s: S) => [s.title, s.choosable])).toEqual([['Sans IA', false], ['Nouvel agent', true]]);
        expect(j.messages.at(-1).text).toContain('Votre justification change la proposition');
        expect(one<{ n: number }>("SELECT count(*) AS n FROM audit_log WHERE action = 'triage.justification' AND target_id = ?", [t.id])!.n).toBe(1);
      } finally {
        llm.restore();
      }
    } finally {
      saveStudioSettings({ ...STUDIO_DEFAULTS, enabled: false });
    }
  });

  it("outil existant : l'identifiant est reconnu avec ou sans type ni crochets, comme dans la liste « Outils existants »", () => {
    const candidates = [{ kind: 'app' as const, id: 't_abc', name: 'Tableau', description: '', owned: true, catalog: false }];
    const scenario = (ref: string) => ({ id: ref, title: ref, summary: '', components: [{ kind: 'app' as const, action: 'reuse' as const, ref, name: '', role: 'r' }], exchanges: '', flows: [], confidence: 80, covers: [], not_covered: [], ai_reason: '', request: '' });
    const p = checkProposal(
      { status: 'proposal', questions: [], choices: [], scenarios: ['app:t_abc', '[app:t_abc]', 'agent:t_abc', 't_zzz'].map(scenario), recommended: 'app:t_abc' },
      candidates,
      60,
    );
    expect(p.scenarios.map((s) => s.title)).toEqual(['app:t_abc', '[app:t_abc]']);
    expect(p.dropped.map((d) => d.title)).toEqual(['agent:t_abc', 't_zzz']);
  });

  it("un écran et un traitement automatique : la solution est le seul scénario qui répond au besoin", async () => {
    const as = await login('alice');
    const t = await as.start('Une application pour saisir les demandes, et chaque nuit un traitement automatique qui les regroupe dans un fichier');
    const scenarios: S[] = t.proposal.scenarios;
    expect(scenarios.map((s) => [s.title, s.level, s.solution, s.choosable])).toEqual([
      ['Une application seule', 3, false, false],
      ['Une application et un workflow', 6, true, true],
    ]);
  });

  it("conclut au plus tard après la dernière série de questions", async () => {
    const llm = spyLlm((req) =>
      req.purpose === 'triage' && !req.system.includes('réponds maintenant') ? JSON.stringify({ status: 'questions', questions: [{ question: 'Encore une question ?', choices: [] }] }) : undefined,
    );
    try {
      const as = await login('alice');
      let t = await as.start('Je ne sais pas trop');
      for (let i = 1; i < TRIAGE_MAX_ROUNDS; i++) t = await as.say(t.id, 'Je ne sais pas');
      expect(t.messages.filter((m: { kind?: string }) => m.kind === 'questions')).toHaveLength(TRIAGE_MAX_ROUNDS);
      t = await as.say(t.id, 'Toujours pas');
      expect(llm.seen.at(-1)!.system).toContain('réponds maintenant par une "proposal"');
      expect(t.proposal).not.toBeNull();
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

  it('refuse un format de fichier accepté par aucun type ; une précision rouvre la proposition', async () => {
    const as = await login('alice');
    const bad = await as.form('/api/triage', 'Traiter ce programme', [{ name: 'outil.exe', content: 'MZ' }]);
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toContain('outil.exe');

    const t = await as.start('Un formulaire pour saisir les notes de frais et calculer le total');
    const r = await as.json('POST', `/api/triage/${t.id}/message`, { message: 'En fait il doit tourner automatiquement chaque mois sur un dossier [[mock:slow]]' });
    expect((await as.json('POST', `/api/triage/${t.id}/message`, { message: 'Encore' })).statusCode).toBe(409);
    expect((await as.json('POST', `/api/triage/${t.id}/create`, { scenarioId: 's1' })).statusCode).toBe(409);
    expect(r.json().proposal).toBeNull();
    await pendingTriage(t.id);
    expect((await as.json('GET', `/api/triage/${t.id}`)).json().proposal).not.toBeNull();
  });
});

describe('niveaux de sobriété et choix (sans IA)', () => {
  const c = (kind: 'app' | 'workflow' | 'agent', action: 'reuse' | 'adapt' | 'create') => ({ kind, action, name: 'x', role: 'r' });
  it('niveau calculé d’après les composants', () => {
    expect(scenarioLevel([c('app', 'reuse')])).toEqual({ level: 1, solution: false });
    expect(scenarioLevel([c('app', 'adapt')])).toEqual({ level: 2, solution: false });
    expect(scenarioLevel([c('workflow', 'create')])).toEqual({ level: 3, solution: false });
    expect(scenarioLevel([c('app', 'create'), c('agent', 'reuse')])).toEqual({ level: 4, solution: false });
    expect(scenarioLevel([c('agent', 'create')])).toEqual({ level: 5, solution: false });
    expect(scenarioLevel([c('app', 'create'), c('workflow', 'reuse')])).toEqual({ level: 6, solution: true });
    expect(scenarioLevel([c('app', 'create'), c('agent', 'create')])).toEqual({ level: 6, solution: true });
  });
  it('seuls les plus sobres qui répondent au besoin se choisissent ; à défaut, le meilleur indice', () => {
    const s = (id: string, level: number, confidence: number) => ({ id, level, confidence }) as never;
    const ids = (list: { id: string; choosable: boolean }[]) => list.filter((x) => x.choosable).map((x) => x.id);
    expect(ids(markChoosable([s('a', 3, 80), s('b', 3, 70), s('c', 6, 95)], 60))).toEqual(['a', 'b']);
    expect(ids(markChoosable([s('a', 3, 40), s('c', 6, 95)], 60))).toEqual(['c']);
    expect(ids(markChoosable([s('a', 3, 40), s('c', 6, 50)], 60))).toEqual(['c']);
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
