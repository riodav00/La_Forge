/**
 * Rapport de sécurité d'un outil importé, SANS IA : il traduit en langage simple le résultat des contrôles
 * automatiques sur le fichier tel qu'il a été déposé, et dit pour chaque point ce que la Forge en fera :
 * correction automatique sans IA, correction ciblée par l'IA, ou rien à faire. Téléchargeable en PDF.
 */
import type { CheckResult } from '../checks/types.ts';

export type Treatment = 'auto' | 'ai' | 'none';

export interface ReportPoint {
  ruleId: string;
  title: string;
  level: 'bloquant' | 'attention';
  /** Pourquoi c'est un risque, en mots simples. */
  why: string;
  occurrences: number;
  /** Endroits restant pour l'IA quand la Forge en corrige une partie seule. */
  remaining?: number;
  /** Quelques emplacements (ligne du fichier). */
  where: string[];
  treatment: Treatment;
}

export interface SecurityReport {
  fileName: string;
  createdAt: string;
  bytes: number;
  lines: number;
  /** conforme : rien à corriger ; auto : la Forge corrige seule, sans IA ; ai : une partie demande l'IA. */
  verdict: 'conforme' | 'auto' | 'ai';
  headline: string;
  points: ReportPoint[];
  /** Corrections automatiques prévues (sans IA), en clair. */
  autoChanges: string[];
  /** Correction ciblée par l'IA : nombre de morceaux, taille envoyée. */
  ai?: { fragments: number; chars: number; tokens: number; unlocated: number };
  /** Avertissements sur ce qui serait envoyé à l'IA. */
  dataWarnings: string[];
}

/** Explication de chaque règle pour un utilisateur non technicien. */
const WHY: Record<string, string> = {
  'js.eval': "L'outil fabrique et exécute du code pendant son utilisation : on ne peut plus savoir à l'avance ce qu'il fera.",
  'js.network': "L'outil peut envoyer ou recevoir des données par Internet : vos fichiers pourraient sortir de votre poste.",
  'js.workers': "L'outil lance des traitements cachés en arrière-plan, que les contrôles ne peuvent pas suivre.",
  'js.unsafe-html':
    "L'outil affiche du contenu (par exemple les cellules d'un fichier) sans le filtrer. Un fichier piégé pourrait alors faire exécuter du code à votre insu.",
  'js.cookies': "L'outil lit les cookies du navigateur, qui peuvent contenir des informations de connexion.",
  'js.storage':
    "L'outil conserve des données dans le navigateur. Elles y restent après fermeture, sans contrôle, et d'autres pages pourraient les lire.",
  'js.window-open': "L'outil ouvre d'autres fenêtres, qui échappent au cadre de sécurité de la Forge.",
  'js.dialogs':
    "L'outil affiche des messages ou des questions avec les fenêtres du navigateur, ou lance une impression sans l'avoir déclarée : dans la Forge, ces fenêtres sont bloquées et les boutons concernés ne feraient rien.",
  'js.postmessage': "L'outil échange des messages avec d'autres pages : des données pourraient leur être transmises.",
  'js.navigation': "L'outil change de page ou lance une autre application (par exemple la messagerie) sans passer par la Forge.",
  'js.dynamic-access': "L'outil utilise une astuce qui permet de contourner les contrôles automatiques.",
  'js.external-url': "Le code contient des adresses Internet : l'outil pourrait chercher à s'y connecter.",
  'js.size': "L'outil est plus volumineux que la moyenne : il est plus long à vérifier et à corriger.",
  'js.parse': "Une partie du code ne peut pas être lue par les contrôles : elle ne peut donc pas être vérifiée.",
  'html.external-url':
    "La page télécharge des éléments depuis Internet (polices, images, styles…). Votre poste se connecte alors à ces sites à chaque ouverture.",
  'html.dangerous-url': 'La page contient des liens qui exécutent du code au lieu d\'ouvrir une adresse.',
  'html.forbidden-elements': 'La page intègre des éléments extérieurs (cadres, liens vers des ressources en ligne…).',
  'html.external-script':
    "La page télécharge un programme depuis Internet à chaque ouverture : s'il était modifié sur ce site, l'outil changerait sans que personne le sache.",
  'html.inline-handlers':
    "Les actions des boutons sont écrites dans le texte de la page, une forme que le cadre de sécurité de la Forge bloque : en l'état, ces boutons ne fonctionneraient pas.",
  'css.external': 'La mise en forme télécharge des éléments depuis Internet.',
  'data.secrets': 'Le fichier contient ce qui ressemble à un mot de passe ou à une clé secrète.',
  'data.personal': 'Le fichier contient ce qui ressemble à des données personnelles (e-mails, téléphones, IBAN…).',
  'data.large-literal': 'Le fichier contient beaucoup de données recopiées dans le code.',
  'deps.whitelist': "L'outil a besoin d'un composant qui ne fait pas partie de la liste des composants vérifiés par la Forge.",
  'caps.declared': "L'outil utilise un accès (dossier, réglages, messages) qu'il n'a pas déclaré.",
  'csp.injected': "Le cadre de sécurité de la Forge n'a pas pu être appliqué à la page.",
  'runtime.load': "L'outil ne s'ouvre pas sans erreur dans le navigateur de test.",
  'runtime.network': "Pendant le test, l'outil a tenté de se connecter à Internet.",
};

const MAX_WHERE = 5;

export interface ReportInput {
  fileName: string;
  bytes: number;
  lines: number;
  /** Contrôles du fichier tel quel. */
  original: CheckResult[];
  /** Contrôles après correction mécanique (absent si le fichier est conforme). */
  afterAuto?: CheckResult[];
  autoChanges: string[];
  ai?: SecurityReport['ai'];
}

const failing = (list: CheckResult[]) => list.filter((r) => r.verdict === 'fail');

export function buildSecurityReport(input: ReportInput, now = new Date()): SecurityReport {
  const remaining = new Map(failing(input.afterAuto ?? input.original).map((r) => [r.ruleId, r]));
  const points: ReportPoint[] = failing(input.original).map((r) => {
    const blocking = r.severity === 'blocking';
    const after = remaining.get(r.ruleId);
    const treatment: Treatment = !blocking ? 'none' : !input.afterAuto ? 'ai' : after && after.severity === 'blocking' ? 'ai' : 'auto';
    const left = input.afterAuto && after ? Math.max(1, after.findings.length) : undefined;
    const occurrences = Math.max(1, r.findings.length);
    return {
      ...(treatment === 'ai' && left !== undefined && left < occurrences ? { remaining: left } : {}),
      ruleId: r.ruleId,
      title: r.title,
      level: blocking ? 'bloquant' : 'attention',
      why: WHY[r.ruleId] ?? r.userMessage ?? r.title,
      occurrences,
      where: [...new Set(r.findings.map((f) => f.location).filter((l): l is string => !!l))].slice(0, MAX_WHERE),
      treatment,
    };
  });
  // Points apparus après la correction automatique (rare : par exemple un contrôle masqué par un autre).
  for (const r of remaining.values()) {
    if (r.severity !== 'blocking' || points.some((p) => p.ruleId === r.ruleId)) continue;
    points.push({ ruleId: r.ruleId, title: r.title, level: 'bloquant', why: WHY[r.ruleId] ?? r.userMessage ?? r.title, occurrences: Math.max(1, r.findings.length), where: [], treatment: 'ai' });
  }
  points.sort((a, b) => (a.level === b.level ? 0 : a.level === 'bloquant' ? -1 : 1));
  const blocking = points.filter((p) => p.level === 'bloquant');
  const verdict: SecurityReport['verdict'] = !blocking.length ? 'conforme' : blocking.some((p) => p.treatment === 'ai') ? 'ai' : 'auto';

  const dataWarnings: string[] = [];
  const has = (id: string) => input.original.some((r) => r.ruleId === id && r.verdict === 'fail');
  if (verdict === 'ai') {
    if (has('data.personal')) dataWarnings.push("Le code contient des données qui ressemblent à des données personnelles : si elles figurent dans un morceau à corriger, elles seront transmises à l'IA.");
    if (has('data.secrets')) dataWarnings.push("Le code contient ce qui ressemble à un secret : il devra être retiré. Ne réutilisez plus ce mot de passe ou cette clé.");
  }
  const headline =
    verdict === 'conforme'
      ? "Votre outil respecte toutes les règles de sécurité bloquantes de la Forge."
      : verdict === 'auto'
        ? `${blocking.length === 1 ? 'Un point bloquant' : `${blocking.length} points bloquants`} : la Forge peut ${blocking.length === 1 ? 'le' : 'les'} corriger seule, sans IA et sans changer le fonctionnement de l'outil.`
        : `${blocking.length === 1 ? 'Un point bloquant' : `${blocking.length} points bloquants`} : la Forge en corrige une partie seule, sans IA ; le reste demande une correction ciblée par l'IA, limitée aux morceaux de code concernés.`;
  return {
    fileName: input.fileName,
    createdAt: now.toISOString(),
    bytes: input.bytes,
    lines: input.lines,
    verdict,
    headline,
    points,
    autoChanges: input.autoChanges,
    ai: verdict === 'ai' ? input.ai : undefined,
    dataWarnings,
  };
}

const TREATMENT: Record<Treatment, string> = {
  auto: 'Corrigé automatiquement par la Forge (sans IA)',
  ai: "Correction ciblée par l'IA",
  none: 'Pour information (non bloquant)',
};

/** Contenu du PDF (format de server/src/formats/pdf.ts). */
export function reportPdfContent(r: SecurityReport): { title: string; blocks: unknown[] } {
  const date = new Date(r.createdAt).toLocaleString('fr-FR', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Europe/Paris' });
  const blocks: unknown[] = [
    { text: `Fichier : ${r.fileName} — ${Math.round(r.bytes / 1024)} Ko, ${r.lines.toLocaleString('fr-FR')} lignes. Rapport établi le ${date}, sans IA.` },
    { heading: 'En résumé' },
    { text: r.headline, bold: true },
  ];
  if (r.points.length) {
    blocks.push({ heading: 'Points relevés' });
    for (const p of r.points) {
      blocks.push({ text: `${p.title} — ${p.level}${p.occurrences > 1 ? `, ${p.occurrences >= 25 ? '25 endroits ou plus' : `${p.occurrences} endroits`}` : ''}`, bold: true });
      const what = p.remaining ? `corrigé en grande partie par la Forge, sans IA ; correction ciblée par l'IA pour ${p.remaining >= 25 ? 'les 25 endroits restants ou plus' : `les ${p.remaining} endroits restants`}` : TREATMENT[p.treatment];
      blocks.push({ list: [`Pourquoi c'est important : ${p.why}`, `Ce que fera la Forge : ${what}.`, ...(p.where.length ? [`Où : ${p.where.join(', ')}${p.occurrences > p.where.length ? '…' : ''}`] : [])] });
    }
  }
  if (r.autoChanges.length) blocks.push({ heading: 'Corrections automatiques prévues (sans IA)' }, { list: r.autoChanges });
  if (r.ai) {
    blocks.push(
      { heading: "Correction ciblée par l'IA" },
      {
        list: [
          `${r.ai.fragments} morceau${r.ai.fragments > 1 ? 'x' : ''} de code (environ ${r.ai.tokens.toLocaleString('fr-FR')} tokens) seront envoyés à l'IA, avec le problème à corriger.`,
          ...(r.ai.unlocated ? [`${r.ai.unlocated} point${r.ai.unlocated > 1 ? 's' : ''} ne peu${r.ai.unlocated > 1 ? 'vent' : 't'} pas être rattaché${r.ai.unlocated > 1 ? 's' : ''} à un morceau précis : ${r.ai.unlocated > 1 ? 'ils' : 'il'} pourrai${r.ai.unlocated > 1 ? 'ent' : 't'} empêcher la correction.`] : []),
          "Jamais le fichier entier, ni vos fichiers de données. Le reste de l'outil n'est pas modifié. Tous les contrôles sont relancés après la correction.",
        ],
      },
    );
  }
  if (r.dataWarnings.length) blocks.push({ heading: 'Vos données' }, { list: r.dataWarnings });
  blocks.push(
    { heading: 'Comment lire ce rapport' },
    {
      text:
        "Les contrôles de la Forge vérifient qu'un outil ne peut ni envoyer vos données sur Internet, ni exécuter du code imprévu, ni sortir du cadre de sécurité de la page. " +
        "Un point « bloquant » empêche la publication tant qu'il n'est pas corrigé ; un point « attention » est signalé sans bloquer.",
    },
  );
  return { title: `La Forge — rapport de sécurité : ${r.fileName}`, blocks };
}
