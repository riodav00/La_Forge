import { describe, expect, it } from 'vitest';
import {
  analysisPdfContent,
  buildEvaluationRequest,
  buildRetroRequest,
  computeMetrics,
  condenseForAnalysis,
  decide,
  parseRetro,
  redesignSpec,
  type AiEvaluation,
  type AnalysisState,
} from '../src/pipeline/importAssess.ts';
import { createPdf } from '../src/formats/pdf.ts';
import type { SecurityReport } from '../src/pipeline/importReport.ts';

const state = (over: Partial<AnalysisState> = {}): AnalysisState => ({
  analysis: {
    toolName: 'Contrôle du grand-livre',
    summary: 'Contrôle les écritures.',
    users: 'Comptables',
    inputs: ['Fichier Excel du grand-livre'],
    outputs: ['Tableau des anomalies'],
    features: [
      { id: 'F1', title: 'Import du fichier', description: 'Lit le fichier.', rules: ['Colonnes Date, Compte, Débit, Crédit'], essential: true },
      { id: 'F2', title: 'Contrôle des montants', description: '', rules: ['Écart toléré : 0,01 €'], essential: true },
      { id: 'F3', title: 'Envoi par e-mail', description: 'Prépare un e-mail.', rules: [], essential: false },
    ],
    dataHandled: ['Écritures comptables'],
    questions: [],
  },
  notes: { structure: 'Un script', concerns: [], complexity: 'moyenne' },
  answers: [],
  validated: true,
  version: 1,
  ...over,
});

const ai = (confidence: number, feasible = true): AiEvaluation => ({
  security: { level: 2, explanation: 'x' },
  design: { level: 3, explanation: 'x', strengths: [], weaknesses: [] },
  effort: { level: 'moyen', explanation: 'x' },
  confidence,
  redesign: { feasible, explanation: feasible ? '' : 'Règles trop floues.' },
  summary: 'x',
});

const security = (fragments: number, unlocated = 0): SecurityReport => ({
  fileName: 'a.html',
  createdAt: '',
  bytes: 1,
  lines: 1,
  verdict: 'ai',
  headline: '',
  points: [{ ruleId: 'js.network', title: 'Accès à Internet', level: 'bloquant', why: '', occurrences: 2, where: [], treatment: 'ai' }],
  autoChanges: [],
  ai: { fragments, chars: 1000, tokens: 500, unlocated },
  dataWarnings: [],
});

const metrics = computeMetrics('<script>function a(){}</script>');

describe('import : code allégé pour la rétro-ingénierie', () => {
  it('retire les styles, raccourcit les longs textes, les listes de données et les images, garde la logique', () => {
    const css = `.a{color:red}\n`.repeat(40);
    const long = 'x'.repeat(2000);
    const data = Array.from({ length: 100 }, (_, i) => i).join(',');
    const html = `<html><head><style>${css}</style></head><body><img src="data:image/png;base64,${'A'.repeat(500)}">
<script>const TEXTE = '${long}'; const L = [${data}]; function calcul(x){ return x * 2; }</script></body></html>`;
    const { code, removed } = condenseForAnalysis(html);
    expect(code).not.toContain('color:red');
    expect(code).toContain('[2000 caractères]');
    expect(code).toContain('95 éléments de plus');
    expect(code).toContain('data:…');
    expect(code).toContain('function calcul(x){ return x * 2; }');
    expect(code.length).toBeLessThan(html.length / 3);
    expect(removed.join(' ')).toMatch(/styles.*texte.*liste.*image/);
  });

  it('mesure le code sans IA', () => {
    const m = computeMetrics(`<button onclick="go()">x</button><script>var a = 1; function go(){ el.innerHTML = a; }\nconst f = () => {\n};</script>`);
    expect(m).toMatchObject({ scripts: 1, functions: 2, globals: 3, inlineHandlers: 1, htmlInsertions: 1 });
  });
});

describe('import : analyse et évaluation', () => {
  it("la demande d'analyse encadre le code comme une donnée et ne transmet que le code allégé", () => {
    const req = buildRetroRequest('<p>code</p>', 'outil.html', 'Pour la paie', security(2));
    expect(req.purpose).toBe('import_retro');
    expect(req.system).toMatch(/DONNÉE/);
    expect(req.messages[0].content).toContain('<code_outil>\n<p>code</p>\n</code_outil>');
    expect(req.messages[0].content).toContain('Accès à Internet');
  });

  it('renumérote les identifiants en double et lit les observations techniques', () => {
    const raw = { analysis: { ...state().analysis, features: [state().analysis.features[0], state().analysis.features[0]], questions: [{ id: 'x', question: 'Q ?', choices: [] }] }, notes: { complexity: 'élevée' } };
    const r = parseRetro(raw, true);
    expect(r.analysis.features.map((f) => f.id)).toEqual(['F1', 'F2']);
    expect(r.analysis.questions[0].id).toBe('Q1');
    expect(r.notes!.complexity).toBe('élevée');
    expect(() => parseRetro({ analysis: { toolName: 'x' } }, true)).toThrow();
  });

  it("l'évaluation ne renvoie pas le code", () => {
    const req = buildEvaluationRequest(state(), metrics, security(3));
    expect(req.purpose).toBe('import_eval');
    expect(req.messages[0].content).not.toContain('<code_outil>');
    expect(req.messages[0].content).toContain('Morceaux de code à confier à l\'IA : 3');
  });

  it("recommande la correction quand l'indice est élevé", () => {
    const e = decide(ai(85), state(), metrics, security(3));
    expect(e).toMatchObject({ confidence: 85, recommendation: 'correction', factors: [] });
  });

  it('ajuste l\'estimation de l\'IA par des règles fixes, affichées', () => {
    const e = decide(ai(85), state({ notes: { structure: '', concerns: [], complexity: 'élevée' } }), { ...metrics, longestFunction: 500 }, security(40, 1));
    expect(e.factors.map((f) => f.delta)).toEqual([-20, -20, -10, -5]);
    expect(e.confidence).toBe(30);
    expect(e.recommendation).toBe('refonte');
  });

  it('le refus reste exceptionnel : correction très incertaine ET reconstruction irréaliste', () => {
    expect(decide(ai(10, true), state(), metrics, security(3)).recommendation).toBe('refonte');
    expect(decide(ai(40, false), state(), metrics, security(3)).recommendation).toBe('correction');
    const refus = decide(ai(10, false), state(), metrics, security(3));
    expect(refus.recommendation).toBe('refus');
    expect(refus.reasons).toContain('Règles trop floues.');
  });

  it('tout corriger sans IA donne une confiance élevée', () => {
    expect(decide(ai(50), state(), metrics, { ...security(0), verdict: 'auto' }).confidence).toBe(90);
  });
});

describe('import : reconception et PDF', () => {
  it('le cahier des charges ne garde que les fonctions choisies et cite celles abandonnées', () => {
    const spec = redesignSpec(state({ answers: [{ question: 'Qui ?', answer: 'Le service compta' }] }), ['F1', 'F2']);
    expect(spec.plan).toMatchObject({ toolName: 'Contrôle du grand-livre', steps: ['Import du fichier', 'Contrôle des montants'] });
    expect(spec.description).toContain('Écart toléré : 0,01 €');
    expect(spec.description).toMatch(/abandonnées \(ne pas les réaliser\) : Envoi par e-mail/);
    expect(spec.description).toContain('Qui ? → Le service compta');
    expect(spec.dropped.map((f) => f.id)).toEqual(['F3']);
  });

  it("produit le PDF de l'analyse et de l'évaluation", async () => {
    const content = analysisPdfContent('gl.html', state(), decide(ai(85), state(), metrics, security(3)));
    expect(JSON.stringify(content.blocks)).toMatch(/Indice de confiance : 85 %/);
    const pdf = await createPdf(content);
    expect(Buffer.from(pdf).subarray(0, 5).toString()).toBe('%PDF-');
  });
});

describe("import : réponses de l'IA lues avec tolérance", () => {
  it('raccourcit les textes et listes trop longs au lieu de refuser la réponse', () => {
    const base = state().analysis;
    const r = parseRetro(
      {
        analysis: {
          ...base,
          users: 'u'.repeat(3000),
          inputs: [...Array(40).keys()].map(String),
          features: [{ ...base.features[0], id: '', rules: ['r'.repeat(5000)], essential: 'false' }, ...base.features],
          questions: null,
        },
        notes: { complexity: 'modérée' },
      },
      true,
    );
    expect(r.analysis.users).toHaveLength(1000);
    expect(r.analysis.users.endsWith('…')).toBe(true);
    expect(r.analysis.inputs).toHaveLength(20);
    expect(r.analysis.features[0]).toMatchObject({ id: 'F1', essential: false });
    expect(new Set(r.analysis.features.map((f) => f.id)).size).toBe(4);
    expect(r.analysis.features[0].rules[0]).toHaveLength(800);
    expect(r.analysis.questions).toEqual([]);
    expect(r.notes!.complexity).toBe('moyenne');
  });

  it("borne l'évaluation au lieu de la refuser", async () => {
    const { EvaluationSchema } = await import('../src/pipeline/importAssess.ts');
    const e = EvaluationSchema.parse({ ...ai(140), security: { level: 7, explanation: 'x'.repeat(5000) }, effort: { level: 'modéré', explanation: 'x' } });
    expect(e.confidence).toBe(100);
    expect(e.security.level).toBe(5);
    expect(e.effort.level).toBe('moyen');
    expect(e.security.explanation).toHaveLength(2000);
  });
});
