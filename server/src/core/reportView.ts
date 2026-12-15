/** Vue simplifiée du rapport de contrôles pour l'utilisateur non technique (vert / orange / rouge). */
import type { CheckReport, CheckResult, ReportStatus } from '../checks/types.ts';

const GROUPS: { label: string; match: (r: CheckResult) => boolean }[] = [
  {
    label: "Aucun accès à Internet",
    match: (r) => ['js.network', 'js.external-url', 'html.external-url', 'html.external-script', 'css.external', 'runtime.network'].includes(r.ruleId),
  },
  {
    label: 'Aucun comportement dangereux',
    match: (r) =>
      ['js.eval', 'js.dynamic-access', 'js.unsafe-html', 'html.inline-handlers', 'html.dangerous-url', 'html.forbidden-elements', 'js.workers', 'js.window-open', 'js.dialogs', 'js.postmessage', 'js.navigation'].includes(
        r.ruleId,
      ),
  },
  { label: 'Vos données restent sur votre poste', match: (r) => ['js.cookies', 'js.storage'].includes(r.ruleId) },
  { label: 'Accès aux dossiers et réglages limités à ce qui est déclaré', match: (r) => r.ruleId === 'caps.declared' },
  { label: 'Uniquement des composants autorisés', match: (r) => ['deps.whitelist', 'csp.injected'].includes(r.ruleId) },
  { label: 'Pas de secret ni de donnée personnelle intégrés', match: (r) => r.ruleId.startsWith('data.') },
  { label: "L'outil se lance correctement", match: (r) => ['runtime.load', 'js.parse', 'js.size'].includes(r.ruleId) || r.category === 'skill' || r.category === 'module' },
  { label: 'Résultat cohérent sur vos fichiers', match: (r) => r.ruleId === 'runtime.coherence' },
  { label: 'Relecture automatique', match: (r) => r.ruleId === 'review.llm' },
];

export interface UserReportLine {
  label: string;
  status: ReportStatus | 'na';
  messages: string[];
}

export function userReport(report: CheckReport | null): { status: ReportStatus; lines: UserReportLine[] } | null {
  if (!report) return null;
  const lines = GROUPS.map((g): UserReportLine => {
    const rs = report.results.filter(g.match);
    const ran = rs.filter((r) => r.verdict !== 'skipped');
    if (!ran.length) return { label: g.label, status: 'na', messages: [] };
    const fails = ran.filter((r) => r.verdict === 'fail');
    const status: ReportStatus = fails.some((r) => r.severity === 'blocking') ? 'red' : fails.length ? 'orange' : 'green';
    return { label: g.label, status, messages: [...new Set(fails.map((r) => r.userMessage).filter((m): m is string => Boolean(m)))] };
  });
  return { status: report.status, lines };
}

/** Message de refus final, rédigé pour un non-technicien. */
export function refusalMessage(failures: CheckResult[]): string {
  // Les messages des règles sont écrits pour la boucle de correction (« Nous allons corriger. ») : on retire cette promesse.
  const msgs = [
    ...new Set(failures.map((f) => f.userMessage?.replace(/\s*Nous allons (corriger|réessayer)\.?/g, '').trim()).filter(Boolean)),
  ].slice(0, 2);
  const internet = failures.some((f) => ['js.network', 'js.external-url', 'html.external-url', 'runtime.network', 'css.external', 'html.external-script'].includes(f.ruleId));
  if (internet) return "Votre demande nécessite un accès à Internet, ce qui n'est pas autorisé. Voulez-vous la reformuler ?";
  return `Nous n'avons pas réussi à produire un outil qui respecte les règles de sécurité. ${msgs.join(' ')} Vous pouvez reformuler votre demande ou la simplifier.`.trim();
}

/**
 * Demande de correction d'un outil d'après ses contrôles en échec (bouton « Tenter de corriger »).
 * Elle devient le message de l'utilisateur dans la discussion : lisible par lui, précise pour l'IA (règle, constat, endroit).
 * null : rien à corriger.
 */
export function fixRequest(report: CheckReport | null, maxLength = 3900): string | null {
  const fails = (report?.results ?? []).filter((r) => r.verdict === 'fail');
  if (!fails.length) return null;
  const ordered = [...fails.filter((r) => r.severity === 'blocking'), ...fails.filter((r) => r.severity !== 'blocking')];
  const head =
    "Corrige cet outil pour qu'il passe les contrôles de sécurité actuels de la Forge, sans changer ce qu'il fait ni son apparence. " +
    'Si une fonction ne peut pas être conservée telle quelle, propose-moi une solution avant de la retirer.\n\nContrôles en échec :';
  const lines: string[] = [];
  let length = head.length;
  for (const r of ordered) {
    const findings = [...new Set(r.findings.map((f) => (f.location ? `${f.message} (${f.location})` : f.message)))];
    const shown = findings.slice(0, 6).map((f) => `  · ${f.length > 220 ? `${f.slice(0, 220)}…` : f}`);
    if (findings.length > shown.length) shown.push(`  · … et ${findings.length - shown.length} autre(s) du même type`);
    const block = [`- ${r.title}${r.severity === 'blocking' ? '' : ' (avertissement)'}`, ...shown].join('\n');
    if (length + block.length + 1 > maxLength) {
      lines.push('- … (autres contrôles en échec non détaillés)');
      break;
    }
    lines.push(block);
    length += block.length + 1;
  }
  return `${head}\n${lines.join('\n')}`;
}
