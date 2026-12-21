/**
 * Texte exact des demandes envoyées à l'IA, branche par branche : chaque constructeur de prompt est appelé dans des
 * configurations qui couvrent ses variantes (capacités ouvertes, contrat de test, réponses, documentation précédente…),
 * et le résultat est comparé à test/__prompts__/. Les skills et le catalogue utilisés sont des données de test : modifier
 * un skill du dépôt ne change pas ces textes.
 *
 * Après une modification VOLONTAIRE d'un prompt (dossier prompts/ ou code) : `npx vitest run test/promptsGolden.test.ts -u`,
 * puis relire la différence dans test/__prompts__/ avant de commiter.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { buildGenerationRequest, buildRepairRequest, capabilitiesDoc } from '../../modules/web-app/prompt.ts';
import type { CheckResult } from '../src/checks/types.ts';
import { seedUsers, type User } from '../src/core/auth.ts';
import { platformCapabilities, savePlatformCapabilities, type Capabilities, type CapabilityKind } from '../src/core/capabilities.ts';
import { saveConfig } from '../src/core/configStore.ts';
import { ConnectorDefinitionSchema, currentConnectors, operationPromptDoc, saveConnector, setConnectorStatus, type ConnectorsDoc } from '../src/core/connectors.ts';
import { getDb, one, run } from '../src/core/db.ts';
import { sha256, type DependencyEntry } from '../src/core/dependencies.ts';
import { currentPolicy } from '../src/core/policy.ts';
import { renderPrompt } from '../src/core/promptTemplates.ts';
import type { Skill } from '../src/core/skills.ts';
import { buildRequest as connectorDefinitionRequest, fromSpec, fromText, inventoryRequest, type Inventory } from '../src/connectors/assistant.ts';
import type { LlmRequest } from '../src/llm/types.ts';
import type { GenerationContext } from '../src/modules/types.ts';
import { packageHtml } from '../src/packaging/html.ts';
import { buildDocRequest, buildDocRevisionRequest, type DocContext } from '../src/pipeline/documentation.ts';
import { buildSpecRequest } from '../src/catalog/specs.ts';
import { buildAgentDocRequest, buildAgentSpecRequest } from '../src/studio/docs.ts';
import { designRequest, type AgentCatalog } from '../src/studio/design.ts';
import { AgentSpecSchema } from '../src/studio/spec.ts';
import { saveStudioSettings, STUDIO_DEFAULTS } from '../src/studio/settings.ts';
import { createAgent } from '../src/studio/store.ts';
import { buildEvaluationRequest, buildRetroRequest, buildRetroUpdateRequest, type AnalysisState, type Metrics } from '../src/pipeline/importAssess.ts';
import { buildDescribeRequest } from '../src/pipeline/importer.ts';
import type { SecurityReport } from '../src/pipeline/importReport.ts';
import { buildFragmentRequest, type Fragment } from '../src/pipeline/importRepair.ts';
import { profileFile } from '../src/pipeline/profile.ts';
import { buildAnalyzeRequest, buildAnswerRequest, buildDataBlock, buildReviewRequest, type FileContent } from '../src/pipeline/prompts.ts';
import { architectRequest } from '../src/solutions/pilot.ts';
import { analysisRequest } from '../src/solutions/life.ts';
import { evolutionRequest } from '../src/solutions/evolution.ts';
import { buildTriageRequest, emptyBrief, type Candidate, type CreationCard } from '../src/pipeline/triage.ts';
import { analysisPrompt, buildPrompt, buildRequest as buildWorkflowRequest, workflowContext, type WorkflowSkill } from '../src/workflows/assistant.ts';
import type { Plan } from '../src/workflows/plan.ts';

/** Demande mise à plat ; l'identifiant aléatoire des blocs de données est neutralisé. */
function flat(req: LlmRequest | { purpose: string; system: string; messages: { role: string; content: string }[]; json?: boolean }): string {
  const r = req as LlmRequest;
  const head = `purpose: ${r.purpose} · json: ${r.json ?? false} · temperature: ${r.temperature ?? '-'} · maxOutputTokens: ${r.maxOutputTokens ?? '-'}`;
  const parts = [head, '=== system ===', r.system, ...r.messages.flatMap((m) => [`=== ${m.role} ===`, m.content])];
  return `${parts.join('\n').replace(/\b[0-9a-f]{16}\b/g, '<id>')}\n`;
}

const golden = (name: string) => `./__prompts__/${name}.txt`;

const ALL_CAPS: CapabilityKind[] = ['local-folder', 'settings', 'connector', 'print', 'dialogs', 'storage'];

function setPlatform(open: boolean) {
  const { source: _s, ...p } = platformCapabilities();
  savePlatformCapabilities({ ...p, localFolders: open, settings: open, connectors: open, storage: open });
}

const baseSkill: Skill = {
  id: 'app-test',
  name: 'Application de test',
  module: 'web-app',
  description: 'Petites applications de test.',
  scope: 'Peut : calculer, afficher.\nNe peut pas : accéder à Internet.',
  instructions: '- Interface simple.\n- Libellés explicites.',
  examples: [],
  dependencies: [],
  contract: 'none',
  capabilities: [],
  checks: [],
};

const richSkill: Skill = {
  ...baseSkill,
  id: 'app-riche',
  capabilities: ALL_CAPS,
  contract: 'forge-run',
  examples: [
    { title: 'Ex 1', request: 'Fusionner deux fichiers', content: '<!doctype html><p>un</p>' },
    { title: 'Ex 2', request: 'Calculer un total', content: '<!doctype html><p>deux</p>' },
  ],
  files: { contract: 'forge-run', instructions: 'Lire les fichiers.', examples: [], checks: [] },
  clarification: 'Pose une question si le calcul manque.\n- ligne 2 du cadrage',
};

const csv = profileFile(Buffer.from('Client;Montant\nDupont;120\nMartin;80\n'), 'ventes.csv');

const deps: DependencyEntry[] = [
  { name: 'xlsx', version: '0.20.3', license: 'Apache-2.0', sha256: 'x', file: 'x.js', global: 'XLSX', description: 'lecture Excel', status: 'active' },
  { name: 'chart.js', version: '4.4.0', license: 'MIT', sha256: 'y', file: 'y.js', global: 'Chart', description: 'graphiques', status: 'active' },
];

function genCtx(over: Partial<GenerationContext> = {}): GenerationContext {
  return {
    skill: baseSkill,
    plan: { title: 'Titre', summary: 'Résumé du plan.', steps: ['Étape A', 'Étape B'], toolName: 'Mon outil', toolDescription: 'Une phrase.' },
    description: '  Calculer un total  ',
    answers: [],
    profiles: [],
    dataBlock: buildDataBlock([]),
    allowedDependencies: [],
    ...over,
  };
}

beforeAll(() => {
  getDb();
  seedUsers();
  // Skills de test pour « Aide-moi à choisir » et les workflows (versions enregistrées : elles priment sur le dépôt).
  saveConfig('skill', 'html-app', { ...richSkill, id: 'html-app', name: 'Application autonome' }, null, 'test');
  saveConfig('skill', 'workflow', { ...baseSkill, id: 'workflow', module: 'workflows', name: 'Automatiser', scope: 'Peut : lire des fichiers.', clarification: 'Demande les traitements.' }, null, 'test');
});

describe('données des fichiers', () => {
  it('bloc de données : aucun fichier, profils, contenus complets avec et sans pièces jointes', async () => {
    const content: FileContent = { fileName: 'ventes.csv', sheets: [{ name: 'Feuille1', rows: [['a<b', 'c>d']], truncated: false }] };
    const text = [
      buildDataBlock([]),
      buildDataBlock([csv]),
      buildDataBlock([csv], { contents: [content], attachments: [] }),
      buildDataBlock([csv], { contents: [content], attachments: ['maquette.png', 'cdc.pdf'] }),
    ].join('\n\n-----\n\n');
    await expect(`${text.replace(/\b[0-9a-f]{16}\b/g, '<id>')}\n`).toMatchFileSnapshot(golden('donnees-fichiers'));
  });
});

describe('cadrage d’une application', () => {
  it('minimal : aucune capacité, aucun volet fichiers, première analyse', async () => {
    setPlatform(false);
    const req = buildAnalyzeRequest({ cardTitle: 'Créer une application', skill: baseSkill, description: '  Un calculateur  ', answers: [], dataBlock: buildDataBlock([]), rounds: 0, maxRounds: 3 });
    await expect(flat(req)).toMatchFileSnapshot(golden('app-cadrage-minimal'));
  });

  it('complet : toutes capacités, cadrage, volet fichiers, bascule workflow, réponses, outil existant, dernier message, diagnostic', async () => {
    setPlatform(true);
    const req = buildAnalyzeRequest({
      cardTitle: 'Créer une application',
      skill: richSkill,
      description: 'Traiter mes ventes',
      answers: [{ question: 'Quel calcul ?', answer: 'Total' }, { question: 'Format ?', answer: 'Excel' }],
      dataBlock: buildDataBlock([csv]),
      rounds: 1,
      maxRounds: 3,
      baseToolSummary: 'Outil des ventes v2',
      lastMessage: '  Ajoute une colonne  ',
      diagnostics: 'Erreur ligne 12',
      workflow: { title: 'Automatiser un traitement', description: 'Workflow sans écran.', scope: 'Peut : lire.\nNe peut pas : écrire.' },
    });
    await expect(flat(req)).toMatchFileSnapshot(golden('app-cadrage-complet'));
  });

  it('séries de questions épuisées : plan obligatoire ; capacités sans stockage ni connecteur', async () => {
    setPlatform(true);
    const skill: Skill = { ...baseSkill, capabilities: ['settings', 'local-folder'] };
    const req = buildAnalyzeRequest({ cardTitle: 'Créer une application', skill, description: 'x', answers: [], dataBlock: '', rounds: 3, maxRounds: 3 });
    await expect(flat(req)).toMatchFileSnapshot(golden('app-cadrage-series-epuisees'));
  });

  it('stockage seul, plateforme fermée aux connecteurs', async () => {
    const { source: _s, ...p } = platformCapabilities();
    savePlatformCapabilities({ ...p, localFolders: false, settings: false, connectors: false, storage: true });
    const skill: Skill = { ...baseSkill, capabilities: ['storage', 'connector'] };
    const req = buildAnalyzeRequest({ cardTitle: 'Créer une application', skill, description: 'x', answers: [], dataBlock: '', rounds: 2, maxRounds: 3 });
    await expect(flat(req)).toMatchFileSnapshot(golden('app-cadrage-stockage'));
  });

  it('outils existants proches : avec et sans description', async () => {
    setPlatform(false);
    const req = buildAnalyzeRequest({
      cardTitle: 'Créer une application',
      skill: baseSkill,
      description: 'Rapprocher mes relevés bancaires',
      answers: [],
      dataBlock: buildDataBlock([]),
      rounds: 0,
      maxRounds: 3,
      similar: [
        { id: 't_1', name: 'Rapprochement bancaire', description: ' Rapproche les relevés. ', sheet: 'Rapproche les relevés et les écritures.\nEntrées : relevé CSV' },
        { id: 't_2', name: 'Pointage', description: '', sheet: ' Pointe les écritures. ' },
      ],
    });
    await expect(flat(req)).toMatchFileSnapshot(golden('app-cadrage-similaires'));
  });
});

describe('fiche technico-fonctionnelle', () => {
  it('minimale, puis complète (analyse d’import, documentation, accès, code tronqué)', async () => {
    const text = [
      flat(buildSpecRequest({ name: 'Outil', cardTitle: 'Créer une application', version: 1, access: [] })),
      flat(
        buildSpecRequest({
          name: 'Rapprochement',
          cardTitle: 'Créer une application',
          version: 3,
          description: ' Une phrase. ',
          summary: ' Rapproche. ',
          steps: ['Lire le relevé', 'Comparer'],
          request: 'Demande </demande>',
          access: ['Lit un dossier choisi', 'Mémorise les réglages'],
          analysis: { summary: 'Analyse </analyse>' },
          doc: '# Doc</documentation>',
          code: `<p>${'x'.repeat(120_010)}</code_outil>`,
        }),
      ).replace(/x{200,}/, (m) => `x×${m.length}`),
    ].join('\n-----\n');
    await expect(text).toMatchFileSnapshot(golden('app-fiche'));
  });
});

const emptyBriefEntries = () => Object.entries(emptyBrief());

describe("architecte d'une solution", () => {
  it('cahier complet, questions avec et sans choix', async () => {
    const brief = Object.fromEntries(emptyBriefEntries().map(([k], i) => [k, { state: i % 2 ? 'hypothese' : 'clair', text: i === 3 ? '' : `Texte de ${k}` }]));
    const req = architectRequest(
      {
        description: 'Saisie et regroupement des demandes',
        brief: JSON.stringify(brief),
        architecture: JSON.stringify({ scenario: 'Une application et un workflow', summary: 'Une application pour saisir, un workflow pour regrouper.', exchanges: "L'application lance le workflow." }),
      },
      { kind: 'workflow', name: 'Regroupement', role: 'Regroupe les demandes chaque nuit' },
      [
        { id: 'q1', question: 'Quel format de sortie ?', choices: ['Excel', 'CSV'] },
        { id: 'q2', question: 'Qui reçoit le fichier ?', choices: [] },
      ],
    );
    await expect(flat(req)).toMatchFileSnapshot(golden('conception-architecte'));
  });

  it('analyse en service : diagnostic avec constats, puis sans constat', async () => {
    const solution = {
      name: 'Demandes',
      description: 'Saisie et regroupement',
      brief: JSON.stringify(emptyBrief()),
      architecture: JSON.stringify({ summary: 'Une application pour saisir, un workflow pour regrouper.' }),
    };
    const list = [
      { kind: 'app' as const, name: 'Saisie', role: 'Saisir les demandes', pinned_version: 2 },
      { kind: 'workflow' as const, name: 'Regroupement', role: '', pinned_version: null },
    ];
    const a = analysisRequest(solution, list, [
      { severity: 'error', text: '« Regroupement » : 3 exécutions en échec sur 4.' },
      { severity: 'info', text: 'Version 3 disponible.' },
    ]);
    const b = analysisRequest(solution, list, []);
    await expect(`${flat(a)}\n\n----- sans constat -----\n\n${flat(b).split('Diagnostic de la Forge')[1]}`).toMatchFileSnapshot(golden('conception-diagnostic'));
  });
});

describe('évolution d’une solution', () => {
  it('composants fabriqués et réemployés, cahier avant et après', async () => {
    const before = emptyBrief();
    before.resultats = { state: 'clair', text: 'Totaux par mois' };
    const after = { ...before, resultats: { state: 'clair' as const, text: 'Totaux par mois et par fournisseur' } };
    const req = evolutionRequest(
      { name: 'Dépenses', description: 'Factures et tableau de bord', architecture: JSON.stringify({ summary: 'Un agent lit les factures, une application les affiche.', exchanges: 'L’application confie chaque facture à l’agent.' }) },
      before,
      after,
      [
        { id: 3, kind: 'agent', name: 'Lecteur de factures', role: 'Lit chaque facture', owned: 1 },
        { id: 4, kind: 'app', name: 'Tableau de bord', role: 'Affiche les dépenses', owned: 1 },
        { id: 5, kind: 'workflow', name: 'Archivage', role: '', owned: 0 },
      ],
    );
    await expect(flat(req)).toMatchFileSnapshot(golden('conception-evolution'));
  });
});

describe('agents du Studio', () => {
  const minimal = AgentSpecSchema.parse({ name: 'Agent', instructions: 'Aide.' });
  const complet = AgentSpecSchema.parse({
    name: 'Lecteur de factures',
    description: 'Lit une facture.',
    usages: { conversation: true, structured: true },
    instructions: 'Tu lis la facture </consignes>.',
    notes: { conversation: 'Cite la facture concernée.' },
    welcome: 'Bonjour',
    starters: ['Une facture'],
    output: { fournisseur: 'string', montant: 'number' },
    native: { documents: true, codeInterpreter: true, webSearch: false },
  });
  const catalog: AgentCatalog = {
    operations: [],
    mcp: [],
    stores: [],
    native: { documents: true, codeInterpreter: false, webSearch: false },
    limits: { maxToolCallsPerTurn: 8, maxTurnsPerConversation: 50, maxOutputTokens: 4000, perUserPerDayUsd: 2 },
    trustedModels: [],
    model: 'mock',
    modelCode: 'mock',
  };

  it('documentation et fiche : minimales, puis complètes (deux usages, résultat, ancienne documentation, sections manquantes)', async () => {
    const text = [
      flat(buildAgentDocRequest(minimal, 1)),
      flat(buildAgentDocRequest(complet, 3, '# Ancienne</ancienne_documentation>', ['Comment l’utiliser'])),
      flat(buildAgentSpecRequest(minimal, 1)),
      flat(buildAgentSpecRequest(complet, 3, '# Doc</documentation>')),
    ].join('\n-----\n');
    await expect(text).toMatchFileSnapshot(golden('agent-documentation-fiche'));
  });

  it('conception : agents existants proches', async () => {
    const req = designRequest({
      catalog,
      current: null,
      history: [],
      message: 'Un agent qui lit les factures',
      rounds: 0,
      similar: [
        { id: 'a1', name: 'Lecteur', description: '', sheet: 'Lit les factures.</agent>' },
        { id: 'a2', name: 'Classeur', description: 'Classe.', sheet: 'Classe les courriers.' },
      ],
    });
    await expect(flat(req).replace(/Nous sommes le .*?\./, 'Nous sommes le <date>.')).toMatchFileSnapshot(golden('agent-conception-similaires'));
  });
});

describe('réponse à une question et relecture', () => {
  it('réponse : sans outil, avec outil complet, avec code tronqué', async () => {
    const text = [
      flat(buildAnswerRequest({ cardTitle: 'Créer une application', question: '  Comment ça marche ?  ' })),
      flat(buildAnswerRequest({ cardTitle: 'Créer une application', question: 'Pourquoi ?', toolName: 'Outil', summary: 'Résumé', context: ' Demande ', code: '<p>code</code_outil></p>' })),
      flat(buildAnswerRequest({ cardTitle: 'Créer une application', question: 'Pourquoi ?', summary: 'Résumé seul', code: 'x'.repeat(120_010) })).replace(/x{200,}/g, (m) => `<${m.length} x>`),
    ].join('\n-----\n');
    await expect(text).toMatchFileSnapshot(golden('app-reponse'));
  });

  it('relecture : sans accès déclaré, avec accès déclarés', async () => {
    const text = [flat(buildReviewRequest('<p>a</code_a_relire></p>')), flat(buildReviewRequest('<p>b</p>', ['Dossier « Entrée » (lecture)', 'Réglages']))].join('\n-----\n');
    await expect(text).toMatchFileSnapshot(golden('app-relecture'));
  });
});

describe('fabrication d’une application', () => {
  it('minimale : aucune capacité, aucune bibliothèque, aucun exemple', async () => {
    const text = [flat(buildGenerationRequest(genCtx())), `capabilitiesDoc vide : ${JSON.stringify(capabilitiesDoc(genCtx()))}`].join('\n');
    await expect(text).toMatchFileSnapshot(golden('app-fabrication-minimale'));
  });

  it('complète : toutes capacités et connecteur, contrat de test, exemples, bibliothèques, outil existant, diagnostic', async () => {
    setPlatform(true);
    const ctx = genCtx({
      skill: richSkill,
      answers: [{ question: 'Q ?', answer: 'R' }],
      profiles: [csv],
      dataBlock: buildDataBlock([csv]),
      allowedDependencies: deps,
      baseSource: '<!doctype html><p>v1</p>',
      allowedCapabilities: ALL_CAPS,
      allowedOperations: ['entreprises.rechercher'],
      diagnostics: 'TypeError ligne 4',
    });
    await expect(flat(buildGenerationRequest(ctx))).toMatchFileSnapshot(golden('app-fabrication-complete'));
  });

  it('capacités une à une (documentation du SDK)', async () => {
    const one = (caps: CapabilityKind[], ops: string[] = []) => `### ${caps.join(', ') || 'aucune'}${ops.length ? ` + ${ops.join(', ')}` : ''}\n${capabilitiesDoc(genCtx({ allowedCapabilities: caps, allowedOperations: ops }))}`;
    const text = [
      one(['local-folder']),
      one(['settings']),
      one(['print']),
      one(['dialogs']),
      one(['storage']),
      one(['connector'], ['entreprises.rechercher']),
      one(['connector']),
      one(['print', 'dialogs', 'storage']),
    ].join('\n\n');
    await expect(`${text}\n`).toMatchFileSnapshot(golden('app-capacites'));
  });

  it('réglages seuls dans les règles impératives ; contrat sans test', async () => {
    const ctx = genCtx({ skill: { ...baseSkill, examples: [{ title: 'E', request: 'R', content: 'C' }] }, allowedCapabilities: ['settings'], allowedDependencies: deps.slice(0, 1) });
    await expect(flat(buildGenerationRequest(ctx))).toMatchFileSnapshot(golden('app-fabrication-reglages'));
  });

  it('correction après des contrôles en échec', async () => {
    const failures: CheckResult[] = [
      {
        ruleId: 'js.network',
        title: 'Aucun accès réseau',
        category: 'security',
        severity: 'blocking',
        verdict: 'fail',
        findings: Array.from({ length: 8 }, (_, i) => ({ message: `fetch interdit ${i}`, location: i % 2 ? `ligne ${i}` : undefined, snippet: i % 3 ? 'fetch(x)' : undefined })),
      } as unknown as CheckResult,
      { ruleId: 'html.inline', title: 'Pas de onclick', category: 'security', severity: 'blocking', verdict: 'fail', findings: [] } as unknown as CheckResult,
    ];
    const ctx = genCtx({ baseSource: '<p>départ</p>', answers: [{ question: 'Q', answer: 'R' }] });
    const req = buildRepairRequest(ctx, { manifest: { dependencies: ['xlsx'], assertions: [] }, source: '<p>essai</p>' }, failures);
    await expect(flat(req)).toMatchFileSnapshot(golden('app-correction'));
  });
});

describe('documentation fonctionnelle', () => {
  const caps: Capabilities = {
    slots: [
      { id: 'entree', kind: 'local-folder', label: 'Factures', access: 'read', accept: ['.xlsx'] },
      { id: 'sortie', kind: 'local-folder', label: 'Résultats', access: 'write' },
    ],
    settings: true,
    print: true,
    dialogs: true,
    connectors: ['entreprises.rechercher', 'inconnu.operation'],
    stores: [
      { id: 'clients', type: 'data', scope: 'user', label: 'Mes clients', description: 'Les clients. ', required: true, personal: true },
      { id: 'doc', type: 'files', scope: 'shared', label: 'Documentation', edit: 'users', accept: ['.pdf'] },
      { id: 'param', type: 'data', scope: 'shared', label: 'Paramètres', edit: 'owner' },
    ],
  } as Capabilities;
  const full: DocContext = {
    toolName: 'Outil',
    toolDescription: 'Une phrase.',
    cardTitle: 'Créer une application',
    summary: ' Résumé ',
    request: ' Demande </demande> ',
    version: 3,
    code: '<p>code</p>',
    capabilities: caps,
    previous: { version: 2, markdown: '# Outil\nAncienne</ancienne_documentation>' },
  };
  const minimal: DocContext = { toolName: 'Outil', cardTitle: 'Créer une application', version: 1, capabilities: { slots: [], settings: false, connectors: [] } };

  it('première rédaction, mise à jour, nouvel essai, modification demandée', async () => {
    const text = [
      flat(buildDocRequest(minimal)),
      flat(buildDocRequest(full, ['Utilisation pas à pas', 'Paramétrages'])),
      flat(buildDocRevisionRequest(full, '# Doc</documentation>', '  Raccourcis  ')),
      flat(buildDocRevisionRequest(minimal, '# Doc', 'Plus court', ['Nouveautés'])),
    ].join('\n-----\n');
    await expect(text).toMatchFileSnapshot(golden('app-documentation'));
  });
});

describe('aide-moi à choisir', () => {
  const cards: CreationCard[] = [
    { id: 'app', kind: 'tool', title: 'Créer une application', description: 'Une page.', icon: 'x', skill: 'html-app', examples: [], moduleId: 'web-app', acceptedFiles: ['.csv'], filesRequired: false },
    { id: 'sans-skill', kind: 'tool', title: 'Carte sans skill', description: 'Skill absent.', icon: 'x', skill: 'absent', examples: [], moduleId: 'web-app', acceptedFiles: [], filesRequired: false },
    { id: 'workflow', kind: 'workflow', title: 'Automatiser', description: 'Sans écran.', icon: 'x', skill: 'workflow', examples: [], moduleId: 'workflows', acceptedFiles: ['.csv'], filesRequired: false },
  ];
  it('premier tour, série de questions, proposition obligatoire, justification', async () => {
    setPlatform(true);
    const brief = { ...emptyBrief(), utilisateurs: { state: 'clair' as const, text: 'Le service comptable' }, volumes: { state: 'hypothese' as const, text: 'Une centaine de lignes par mois' } };
    const candidates: Candidate[] = [
      { kind: 'app', id: 't_ventes', name: 'Totaux des ventes', description: 'Total par client', owned: false, catalog: true },
      { kind: 'workflow', id: 'w_mensuel', name: 'Relevés mensuels', description: '', owned: true, catalog: false },
      { kind: 'agent', id: 'a_lecteur', name: 'Lecteur de factures', description: 'Extrait les montants', owned: false, catalog: false },
    ];
    const text = [
      flat(buildTriageRequest({ cards, messages: [{ role: 'user', text: 'Je veux traiter mes ventes', files: ['ventes.csv'] }], profiles: [csv], mustPropose: false, threshold: 60 })),
      flat(
        buildTriageRequest({
          cards,
          messages: [
            { role: 'user', text: 'Je veux traiter mes ventes' },
            { role: 'assistant', text: 'Quelques questions', kind: 'questions', questions: [{ question: 'Chaque mois ?', choices: ['Oui', 'Non'] }, { question: 'Un écran ?', choices: [] }] },
            { role: 'user', text: 'Oui' },
          ],
          profiles: [],
          mustPropose: true,
          brief,
          candidates,
          threshold: 70,
        }),
      ),
      flat(
        buildTriageRequest({
          cards,
          messages: [
            { role: 'user', text: 'Je veux traiter mes ventes' },
            { role: 'assistant', text: 'Le plus simple suffit', kind: 'proposal' },
            { role: 'user', kind: 'justification', scenario: 'Avec un agent IA', text: 'Les fichiers changent de format chaque mois' },
          ],
          profiles: [],
          mustPropose: false,
          brief,
          candidates,
          threshold: 60,
          justification: true,
        }),
      ),
      // Conversation d'une solution existante (décision 21) : mise à jour du cahier, sans scénarios ; hypothèse confirmée.
      flat(
        buildTriageRequest({
          cards,
          messages: [{ role: 'user', text: 'Je veux aussi la répartition par fournisseur' }],
          profiles: [],
          mustPropose: false,
          brief: { ...brief, regles: { state: 'clair', text: 'Montants hors taxes', confirmed: true } },
          threshold: 60,
          solution: { name: 'Tableau de bord des dépenses', components: ['- application « Tableau de bord » : affiche les dépenses', '- agent IA « Lecteur de factures » : lit chaque facture'] },
        }),
      ),
    ].join('\n-----\n');
    await expect(text).toMatchFileSnapshot(golden('triage'));
  });
});

describe('import d’une application', () => {
  const security: SecurityReport = {
    fileName: 'outil.html',
    createdAt: '2026-01-01',
    bytes: 10,
    lines: 2,
    verdict: 'ai',
    headline: 'x',
    points: [
      { ruleId: 'a', title: 'Accès réseau', level: 'bloquant', why: 'x', occurrences: 3, where: [], treatment: 'auto' },
      { ruleId: 'b', title: 'innerHTML', level: 'bloquant', why: 'x', occurrences: 30, remaining: 4, where: [], treatment: 'ai' },
      { ruleId: 'c', title: 'Info', level: 'attention', why: 'x', occurrences: 1, where: [], treatment: 'info' },
      { ruleId: 'd', title: 'Sans reste', level: 'attention', why: 'x', occurrences: 2, where: [], treatment: 'ai' },
    ],
    autoChanges: [],
    ai: { fragments: 3, chars: 100, tokens: 25, unlocated: 1 },
  } as unknown as SecurityReport;
  const state: AnalysisState = {
    analysis: { toolName: 'Outil', summary: 'Résumé', users: 'Tous', inputs: [], outputs: [], features: [], dataHandled: [], questions: [] },
    notes: { structure: 'simple', concerns: [], complexity: 'faible' },
    answers: [],
    validated: true,
    version: 1,
  } as AnalysisState;
  const metrics: Metrics = { lines: 10, scripts: 1, functions: 2, longestFunction: 5, globals: 1, inlineHandlers: 0, htmlInsertions: 1 };

  it('présentation, rétro-analyse, mise à jour, évaluation', async () => {
    const text = [
      flat(buildDescribeRequest('<p>code</code_outil></p>', 'outil.html', '')),
      flat(buildDescribeRequest('y'.repeat(60_005), 'outil.html', 'Mon outil de caisse')).replace(/y{200,}/g, (m) => `<${m.length} y>`),
      flat(buildRetroRequest('<p>code</p>', 'outil.html', '', undefined)),
      flat(buildRetroRequest('<p>code</p>', 'outil.html', 'Pour la caisse', security)),
      flat(buildRetroUpdateRequest(state, [], '')),
      flat(buildRetroUpdateRequest(state, [{ question: 'Q ?', answer: 'R' }], 'Le total est TTC')),
      flat(buildEvaluationRequest(state, metrics, security)),
      flat(buildEvaluationRequest(state, metrics, undefined)),
    ].join('\n-----\n');
    await expect(text).toMatchFileSnapshot(golden('import'));
  });

  it('correction ciblée des morceaux : avec et sans réglages, messages, bibliothèques', async () => {
    const fragments: Fragment[] = [
      { id: 'M1', start: 0, end: 1, code: 'function a(){ eval(x) }', module: false, problems: ['eval interdit'] },
      { id: 'M2', start: 2, end: 3, code: '<button onclick="a()">A</button>', module: false, html: true, problems: ['onclick', 'autre'] },
    ];
    const text = [
      flat(buildFragmentRequest(fragments, genCtx(), false)),
      flat(buildFragmentRequest(fragments, genCtx({ allowedDependencies: deps, allowedCapabilities: ['settings', 'dialogs'] }), true)),
      flat(buildFragmentRequest(fragments.slice(0, 1), genCtx({ allowedCapabilities: ['dialogs'] }), true)),
    ].join('\n-----\n');
    await expect(text).toMatchFileSnapshot(golden('import-correction'));
  });
});

describe('workflows', () => {
  const skill = (id: string, extra: Partial<Skill> = {}): WorkflowSkill => ({
    id,
    version: 1,
    skill: {
      ...baseSkill,
      id,
      module: 'workflows',
      name: `Savoir-faire ${id}`,
      examples: [
        { title: 'Plan type', request: 'Totaux', content: ' {"format":1} ' },
        { title: 'Sans plan', request: 'Vide', content: '' },
      ],
      ...extra,
    },
  });
  it('analyse : sans savoir-faire, un seul (avec cadrage), plusieurs', async () => {
    setPlatform(true);
    const text = [analysisPrompt([]), analysisPrompt([skill('workflow', { clarification: 'Demande les traitements.' })]), analysisPrompt([skill('a'), skill('b', { clarification: 'Cadrage b.' })])].join(
      '\n-----\n',
    );
    await expect(`${text}\n`).toMatchFileSnapshot(golden('workflow-scenario'));
  });

  it('construction : sans savoir-faire, avec savoir-faire et exemples', async () => {
    setPlatform(true);
    const text = [buildPrompt(null), buildPrompt(skill('workflow'))].join('\n-----\n');
    await expect(`${text}\n`).toMatchFileSnapshot(golden('workflow-construction'));
  });
});

describe('assistant des connecteurs', () => {
  const spec = fromSpec(
    {
      openapi: '3.0.0',
      info: { title: 'API test', version: '1.2', description: 'Une API.' },
      servers: [{ url: 'https://api.example.test' }],
      paths: {
        '/search': { get: { summary: 'Rechercher', parameters: [{ name: 'q', in: 'query', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'ok', content: { 'application/json': {} } } } } },
        '/items': { post: { summary: 'Créer', responses: { 201: { description: 'ok' } } } },
      },
    },
    'spec.json',
    'https://api.example.test/openapi.json',
  );
  const text = fromText('Documentation libre de l’API.\nGET /v1/x', 'doc.txt');
  const inventory: Inventory = {
    connector: { id: 'api-test', name: 'API test', description: 'd', provider: 'p', baseUrl: 'https://api.example.test', auth: { type: 'none' } },
    operations: [],
    missing: [],
    questions: [{ id: 'q1', question: 'Combien de résultats ?' }, { id: 'q2', question: 'Sans réponse' }],
    notes: [],
  } as unknown as Inventory;
  const selected = [{ key: 'GET /search', id: 'rechercher', label: 'Rechercher' }] as Inventory['operations'];
  const existing = { id: 'api-test', name: 'API test', status: 'active', operations: [] } as never;

  it('inventaire et définition, avec et sans spécification, avec et sans connecteur existant', async () => {
    const out = [
      flat(inventoryRequest(text, null)),
      flat(inventoryRequest(spec, existing)),
      flat(connectorDefinitionRequest(text, inventory, selected, {}, '  ', null)),
      flat(connectorDefinitionRequest(spec, inventory, selected, { q1: ' 20 ', q2: ' ' }, ' Peu de champs ', existing)),
    ].join('\n-----\n');
    await expect(out).toMatchFileSnapshot(golden('connecteur'));
  });
});

/**
 * Cas limites : listes vides, opérations de connecteurs minimales, espaces des outils, workflow avec limites propres et
 * problèmes relevés, aucun connecteur disponible. Placés en dernier : ils modifient le catalogue et les outils publiés.
 */
describe('cas limites', () => {
  let alice: User;
  /** Connecteur réduit au minimum : ni fournisseur, ni description, ni entrées, ni champs décrits. */
  const MINI = {
    id: 'mini',
    name: 'Mini',
    baseUrl: 'https://mini.example.test',
    auth: { type: 'none' },
    operations: [
      { id: 'filtree', label: 'Réponse filtrée', method: 'GET', path: '/a', output: { pick: ['total', 'items[].code'] }, withFolderData: true },
      { id: 'nue', label: 'Réponse complète', method: 'GET', path: '/b' },
    ],
  };
  beforeAll(() => {
    alice = one<User>('SELECT id, username, display_name, role, active FROM users WHERE username = ?', ['alice'])!;
  });

  it('application : opérations de connecteur minimales, plan sans étape, import et correction sans contenu, orientation vide', async () => {
    const doc = {
      connectors: [
        {
          ...ConnectorDefinitionSchema.parse(MINI),
          status: 'active',
        },
      ],
    } as unknown as ConnectorsDoc;
    const text = [
      operationPromptDoc('mini.filtree', doc),
      operationPromptDoc('mini.nue', doc),
      // Une opération qui modifie des données n'existe pas encore au catalogue (lecture seule) : texte produit directement.
      renderPrompt('app.documentation', 'acces_operation', { connecteur: 'Mini', fournisseur: '', libelle: 'Écrire', detail: '', lecture_seule: false, autorisation: true }),
      flat(buildGenerationRequest(genCtx({ plan: { title: 'T', summary: 'Sans étape.', steps: [], toolName: 'Outil', toolDescription: '' } }))),
      flat(buildDescribeRequest('', 'vide.html', '')),
      flat(buildRetroRequest('', 'vide.html', '', undefined)),
      flat(buildFragmentRequest([], genCtx(), false)),
      flat(buildFragmentRequest([{ id: 'M1', start: 0, end: 1, code: '<p>x</p>', module: false, html: true, problems: [] }], genCtx(), false)),
      flat(buildTriageRequest({ cards: [], messages: [], profiles: [], mustPropose: false, threshold: 60 })),
    ].join('\n-----\n');
    await expect(`${text}\n`).toMatchFileSnapshot(golden('cas-limites-application'));
  });

  it('workflow : limites propres, problèmes relevés, espaces des outils, aucune demande, scénario vide, savoir-faire sans exemple', async () => {
    setPlatform(true);
    const caps: Capabilities = {
      slots: [],
      settings: false,
      connectors: [],
      stores: [
        { id: 'clients', type: 'data', scope: 'user', label: 'Mes clients', description: 'Les clients suivis' },
        { id: 'docs', type: 'files', scope: 'shared', edit: 'owner', label: 'Documentation', accept: ['.pdf', '.txt'] },
        { id: 'pieces', type: 'files', scope: 'shared', edit: 'users', label: 'Pièces' },
      ],
    };
    const content = packageHtml('<!doctype html><html lang="fr"><head><title>Outil</title></head><body><p>x</p></body></html>', [], currentPolicy().content, 'test', caps);
    run(`INSERT INTO tools (id, owner_id, name, description, module_id, card_id, status, visibility, current_version) VALUES ('t-golden', ?, 'Outil à espaces', '', 'web-app', 'app', 'published', 'public', 1)`, [alice.id]);
    run(
      `INSERT INTO tool_versions (tool_id, version, content, sha256, mime_type, file_name, prompt, provider, model, skill_id, skill_version, policy_version, deps_version, report, created_by)
       VALUES ('t-golden', 1, ?, ?, 'text/html', 'outil.html', '{}', 'mock', 'mock', 'html-app', 0, 0, 0, '{}', ?)`,
      [content, sha256(content), alice.id],
    );
    saveConnector(MINI, alice.id, { create: true });
    setConnectorStatus('mini', 'active');
    const bob = one<User>('SELECT id, username, display_name, role, active FROM users WHERE username = ?', ['bob'])!;
    // Agents IA utilisables par bob : un avec forme de résultat et documents, un sans forme ni documents ; un de
    // conversation seule (absent de la liste).
    saveStudioSettings({ ...STUDIO_DEFAULTS, enabled: true });
    const agent = (spec: unknown) => createAgent(bob, AgentSpecSchema.parse(spec));
    agent({ name: 'Lecteur de factures', description: 'Lit une facture.', instructions: 'Lis.', usages: { conversation: false, structured: true }, output: { fournisseur: 'string', ttc: 'number', adresse: { ville: 'string' }, tva: [{ taux: 'number', montant: 'number' }] } });
    agent({ name: 'Résumeur', instructions: 'Résume.', usages: { conversation: true, structured: true }, native: { documents: false } });
    agent({ name: 'Bavard', instructions: 'Discute.' });
    const plan = {
      format: 1,
      name: 'Avec limites',
      trigger: { type: 'manual' },
      locations: [{ id: 'archive', label: 'Archive', access: 'write' }],
      steps: [{ id: 'lire', type: 'list_files', location: 'absent' }],
      limits: { timeout_min: 5, connector_calls: 50, iterations: 20 },
    } as unknown as Plan;
    const scenario = { title: 'Vide', summary: 'Rien à faire.', steps: [], changes: [], assumptions: [] };
    const sansExemple: WorkflowSkill = { id: 'workflow', version: 1, skill: { ...baseSkill, module: 'workflows', name: 'Sans exemple', examples: [] } };
    const text = [
      workflowContext(plan, 2, 'n°1 : échec', bob, null),
      flat(buildWorkflowRequest([], scenario, plan, 2, null, sansExemple, alice, buildDataBlock([csv]))),
    ].join('\n-----\n');
    try {
      await expect(`${text}\n`.replace(/\b[0-9a-f]{16}\b/g, '<id>').replace(/agent "[A-Za-z0-9_-]+"/g, 'agent "<id>"')).toMatchFileSnapshot(golden('cas-limites-workflow'));
    } finally {
      saveStudioSettings({ ...STUDIO_DEFAULTS, enabled: false });
    }
  });

  it('workflow : aucun connecteur disponible', async () => {
    const active = currentConnectors().content.connectors.filter((c) => c.status === 'active').map((c) => c.id);
    for (const id of active) setConnectorStatus(id, 'disabled');
    try {
      const text = [workflowContext(null, 0, null, alice, null), analysisPrompt([])].join('\n-----\n');
      await expect(`${text}\n`).toMatchFileSnapshot(golden('cas-limites-sans-connecteur'));
    } finally {
      for (const id of active) setConnectorStatus(id, 'active');
    }
  });
});
