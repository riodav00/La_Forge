/** Rapport de sécurité d'un outil importé (établi sans IA), affiché dans la conversation et téléchargeable en PDF. */
import { Feu } from './components.tsx';
import { IconDownload } from './icons.tsx';

export interface SecurityReport {
  fileName: string;
  createdAt: string;
  bytes: number;
  lines: number;
  verdict: 'conforme' | 'auto' | 'ai';
  headline: string;
  points: {
    ruleId: string;
    title: string;
    level: 'bloquant' | 'attention';
    why: string;
    occurrences: number;
    remaining?: number;
    where: string[];
    treatment: 'auto' | 'ai' | 'none';
  }[];
  autoChanges: string[];
  ai?: { fragments: number; chars: number; tokens: number; unlocated: number };
  dataWarnings: string[];
}

const TREATMENT = {
  auto: { label: 'corrigé par la Forge, sans IA', className: 'published' },
  ai: { label: "correction ciblée par l'IA", className: 'warning' },
  none: { label: 'pour information', className: '' },
} as const;

export function PdfLink({ sessionId }: { sessionId: string }) {
  return (
    <a className="btn secondaire" href={`/api/sessions/${sessionId}/security-report.pdf`}>
      <IconDownload /> Télécharger le rapport (PDF)
    </a>
  );
}

export function SecurityReportCard({ report, sessionId }: { report: SecurityReport; sessionId: string }) {
  const s = (n: number, one: string, many: string) => `${n} ${n > 1 ? many : one}`;
  return (
    <div className="rapport-securite">
      <div className="bilan">
        <Feu status={report.verdict === 'conforme' ? 'green' : report.verdict === 'auto' ? 'orange' : 'red'} /> Rapport de sécurité
      </div>
      <p className="chapeau">{report.headline}</p>
      {report.points.length > 0 && (
        <ul className="points-securite">
          {report.points.map((p) => (
            <li key={p.ruleId}>
              <div className="titre-point">
                <strong>{p.title}</strong>
                <span className={`badge ${p.level === 'bloquant' ? 'blocking' : ''}`}>{p.level}</span>
                {p.occurrences > 1 && <span className="aide">{p.occurrences >= 25 ? '25 endroits ou plus' : `${p.occurrences} endroits`}</span>}
                {p.remaining ? (
                  <>
                    <span className="badge published">en grande partie corrigé par la Forge, sans IA</span>
                    <span className="badge warning">{p.remaining >= 25 ? '25 ou plus' : p.remaining} pour l'IA</span>
                  </>
                ) : (
                  <span className={`badge ${TREATMENT[p.treatment].className}`}>{TREATMENT[p.treatment].label}</span>
                )}
              </div>
              <div className="aide">{p.why}</div>
            </li>
          ))}
        </ul>
      )}
      {report.autoChanges.length > 0 && (
        <details className="bloc-rapport">
          <summary>Ce que la Forge corrige seule, sans IA ({report.autoChanges.length})</summary>
          <ul className="liste-bulle">
            {report.autoChanges.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
        </details>
      )}
      {report.ai && report.ai.fragments > 0 && (
        <div className="bloc-rapport">
          <span className="etiquette">Ce qui sera envoyé à l'IA</span>
          <div>
            Uniquement {s(report.ai.fragments, 'morceau', 'morceaux')} de code (environ {report.ai.tokens.toLocaleString('fr-FR')} tokens), avec le problème à
            corriger : jamais le fichier entier, ni vos données. Le reste de l'outil n'est pas modifié.
          </div>
          {report.ai.unlocated > 0 && (
            <div className="aide">
              {s(report.ai.unlocated, 'point ne peut', 'points ne peuvent')} pas être rattaché{report.ai.unlocated > 1 ? 's' : ''} à un endroit précis du code : la
              correction pourrait ne pas aboutir.
            </div>
          )}
        </div>
      )}
      {report.dataWarnings.length > 0 && (
        <ul className="liste-bulle">
          {report.dataWarnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      )}
      <div className="actions-rapport">
        <PdfLink sessionId={sessionId} />
      </div>
    </div>
  );
}
