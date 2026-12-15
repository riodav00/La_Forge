/**
 * Module générateur « web-app » : application web autonome en un seul fichier HTML.
 * Découvert automatiquement par le registre (aucune référence dans le noyau).
 */
import { z } from 'zod';
import { runHtmlChecks } from '../../server/src/checks/index.ts';
import { buildHeaderCsp } from '../../server/src/checks/csp.ts';
import { staticAnalysis } from '../../server/src/checks/static.ts';
import { parseAssertions } from '../../server/src/checks/assertions.ts';
import { findDependency, sha256 } from '../../server/src/core/dependencies.ts';
import { allowedCapabilities, forbiddenCapabilities, isEmpty, parseCapabilities } from '../../server/src/core/capabilities.ts';
import { allowedOperations, connectorProblems } from '../../server/src/core/connectors.ts';
import { packageHtml } from '../../server/src/packaging/html.ts';
import { PackagingError, type Draft, type GeneratorModule, type ModuleManifest } from '../../server/src/modules/types.ts';
import { buildGenerationRequest, buildRepairRequest } from './prompt.ts';
import { SUPPORTED_EXTENSIONS } from '../../server/src/pipeline/documents.ts';

const manifest: ModuleManifest = {
  id: 'web-app',
  name: 'Application web autonome',
  description: 'Petit outil en un seul fichier HTML, qui fonctionne dans le navigateur sans connexion.',
  version: '1.0.0',
  enabled: true,
  cards: [
    {
      id: 'excel',
      title: 'Traiter des fichiers Excel',
      description: 'Fusionner, nettoyer, filtrer ou réorganiser des tableaux Excel ou CSV. Tout se passe sur votre ordinateur.',
      icon: '📊',
      skill: 'excel-processing',
      examples: [
        'Fusionne les fichiers en dédoublonnant les factures, puis inverse les colonnes B et C',
        'Garde uniquement les lignes dont le montant TTC dépasse 1 000 €',
        'Calcule le total TTC par client, trié du plus grand au plus petit',
      ],
    },
    {
      id: 'mini-app',
      title: 'Créer une petite application',
      description: 'Calculateur, formulaire, liste de contrôle, petit graphique… sans connexion à Internet.',
      icon: '🧮',
      skill: 'html-app-generic',
      examples: [
        'Un calculateur de prix TTC avec remise et TVA au choix',
        'Une liste de contrôle pour l\'accueil d\'un nouvel arrivant, imprimable',
        'Un graphique en barres à partir de chiffres que je saisis',
      ],
    },
    {
      // Parcours « Importer un outil » : un fichier HTML existant, contrôlé puis corrigé au besoin.
      id: 'import',
      title: 'Outil importé',
      description: 'Un outil HTML existant, contrôlé par la Forge avant son entrée au catalogue.',
      icon: 'import',
      skill: 'html-import',
      examples: [],
      hidden: true,
    },
  ],
  inputs: {
    // Tableaux, documents, données et images : selon le modèle choisi, transmis en entier ou résumés (pipeline/sharing.ts).
    acceptedFiles: SUPPORTED_EXTENSIONS,
    filesRequired: false,
    fields: [{ id: 'description', label: 'Décrivez ce que l\'outil doit faire', type: 'textarea' }],
  },
  // html-redesign : reconstruction d'un outil importé à partir de son analyse fonctionnelle validée.
  skills: ['excel-processing', 'html-app-generic', 'html-import', 'html-redesign'],
  allowedDependencies: ['xlsx', 'dompurify', 'chart.js'],
  // Ces contrôles restent bloquants même si la politique est assouplie.
  mandatoryChecks: {
    'js.eval': 'blocking',
    'js.network': 'blocking',
    'js.external-url': 'blocking',
    'js.dynamic-access': 'blocking',
    'js.unsafe-html': 'blocking',
    'html.external-url': 'blocking',
    'html.external-script': 'blocking',
    'html.forbidden-elements': 'blocking',
    'css.external': 'blocking',
    'deps.whitelist': 'blocking',
    'csp.injected': 'blocking',
    'caps.declared': 'blocking',
    'runtime.network': 'blocking',
  },
  output: {
    kind: 'single-html',
    mimeType: 'text/html',
    extension: '.html',
    description: 'Un fichier HTML unique, avec ses bibliothèques embarquées et sa politique de sécurité',
  },
};

const ManifestJson = z.object({
  dependencies: z.array(z.string()).default([]),
  assertions: z.unknown().optional(),
  notes: z.string().optional(),
  capabilities: z.unknown().optional(),
});

function stripFence(s: string): string {
  return s
    .trim()
    .replace(/^```[a-z]*\s*\n?/i, '')
    .replace(/\n?```\s*$/, '')
    .trim();
}

export function parseWebAppGeneration(text: string): Draft {
  const m = text.match(/===MANIFESTE===([\s\S]*?)===HTML===([\s\S]*?)(?:===FIN===|$)/);
  let manifestRaw: string | undefined;
  let html: string | undefined;
  if (m) {
    manifestRaw = stripFence(m[1]);
    html = stripFence(m[2]);
  } else {
    // Tolérance : blocs ```json et ```html
    manifestRaw = text.match(/```json\s*\n([\s\S]*?)```/)?.[1];
    html = text.match(/```html\s*\n([\s\S]*?)```/)?.[1];
  }
  if (!html || !/<(html|body|script|!doctype)/i.test(html)) throw new Error('Réponse du LLM sans document HTML exploitable');
  let parsed: z.infer<typeof ManifestJson> = { dependencies: [] };
  if (manifestRaw) {
    try {
      parsed = ManifestJson.parse(JSON.parse(manifestRaw, (_k, v: unknown) => (v === null ? undefined : v)));
    } catch {
      throw new Error('Manifeste JSON illisible dans la réponse du LLM');
    }
  }
  // Déclaration mal formée : erreur explicite, renvoyée au LLM pour correction.
  const capabilities = parseCapabilities(parsed.capabilities);
  return {
    source: html,
    manifest: {
      dependencies: [...new Set(parsed.dependencies)],
      assertions: parseAssertions(parsed.assertions),
      notes: parsed.notes,
      ...(isEmpty(capabilities) ? {} : { capabilities }),
    },
  };
}

function slug(s: string): string {
  return (
    s
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 60) || 'outil'
  );
}

const webApp: GeneratorModule = {
  manifest,
  buildGenerationRequest,
  buildRepairRequest,
  parseGeneration: parseWebAppGeneration,

  package(draft, env) {
    const skillDeps = new Map(env.skill.dependencies.map((d) => [d.name, d.version]));
    const entries = draft.manifest.dependencies.map((name) => {
      if (!manifest.allowedDependencies.includes(name) || !skillDeps.has(name))
        throw new PackagingError('deps.whitelist', `La bibliothèque « ${name} » n'est pas autorisée pour ce type d'outil`);
      const entry = findDependency(env.dependencies, name, skillDeps.get(name));
      if (!entry) throw new PackagingError('deps.whitelist', `La bibliothèque « ${name}@${skillDeps.get(name)} » est absente ou révoquée dans la liste blanche`);
      return entry;
    });
    const capabilities = draft.manifest.capabilities;
    if (capabilities && !isEmpty(capabilities)) {
      const forbidden = forbiddenCapabilities(capabilities, allowedCapabilities(env.skill));
      if (forbidden) throw new PackagingError('caps.declared', forbidden);
      const problems = capabilities.connectors.length ? connectorProblems(capabilities, allowedOperations(env.skill)) : [];
      if (problems.length) throw new PackagingError('caps.declared', problems.join(' ; '));
    }
    const content = packageHtml(
      draft.source,
      entries,
      env.policy,
      `Outil « ${env.toolName} » généré par La Forge (POC). Autonome : fonctionne sans connexion.`,
      capabilities,
    );
    return { content, fileName: `${slug(env.toolName)}.html`, mimeType: 'text/html', sha256: sha256(content) };
  },

  check(artifact, env) {
    return runHtmlChecks(artifact.content, env, manifest.allowedDependencies, allowedCapabilities(env.skill), allowedOperations(env.skill));
  },

  reviewSource(artifact) {
    return staticAnalysis(artifact.content, new Map()).facts.ownText;
  },

  serveHeaders(artifact, policy, frameAncestors) {
    return {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': buildHeaderCsp(policy, artifact.content, frameAncestors),
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'cross-origin-resource-policy': 'same-origin',
      'permissions-policy': 'camera=(), microphone=(), geolocation=(), usb=(), payment=(), clipboard-read=(), display-capture=()',
      'cache-control': 'no-store',
    };
  },
};

export default webApp;
