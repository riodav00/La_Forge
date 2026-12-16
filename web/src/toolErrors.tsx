/**
 * Erreurs des outils : la surveillance insérée par la Forge dans chaque outil (server/src/sdk/forge-watch.js) signale
 * ses erreurs à l'interface ; ToolFrame les transmet au serveur, qui les conserve 30 jours et en donne la cause
 * probable en langage courant. Le concepteur voit le résumé et peut demander une version corrigée.
 */
import { useEffect, useState } from 'react';
import { api } from './api.ts';
import { ErrorMsg, formatDate, Spinner } from './components.tsx';
import { IconWrench } from './icons.tsx';

export interface ReportedError {
  kind: 'error' | 'rejection' | 'console';
  message: string;
  line: number;
  column: number;
  action: string;
  /** Cause probable en langage courant (calculée par le serveur). */
  plain?: string;
}

/** Destination des signalements : outil publié (et sa version affichée) ou essai d'une demande. */
export type ErrorTarget = { toolId: string; version?: number } | { sessionId: string };

/** Message de la surveillance d'un outil, ou null. Le contenu vient de l'outil : simple donnée, vérifiée ici. */
export function parseWatchMessage(data: unknown): ReportedError | null {
  const d = data as { forgeWatch?: unknown; error?: Record<string, unknown> } | null;
  if (!d || d.forgeWatch !== 1 || !d.error || typeof d.error !== 'object') return null;
  const e = d.error;
  const kind = e.kind === 'rejection' || e.kind === 'console' ? e.kind : 'error';
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
  const str = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : '');
  const message = str(e.message, 500);
  if (!message) return null;
  return { kind, message, line: num(e.line), column: num(e.column), action: str(e.action, 120) };
}

/** Action de l'utilisateur relevée par la surveillance (journal de la séance), ou null. */
export function parseWatchAction(data: unknown): string | null {
  const d = data as { forgeWatch?: unknown; action?: unknown } | null;
  return d && d.forgeWatch === 1 && typeof d.action === 'string' && d.action ? d.action.slice(0, 120) : null;
}

export async function reportToolError(target: ErrorTarget, error: ReportedError): Promise<ReportedError> {
  const url = 'toolId' in target ? `/api/tools/${target.toolId}/errors` : `/api/sessions/${target.sessionId}/errors`;
  const body = 'toolId' in target ? { version: target.version, error } : { error };
  try {
    const r = await api<{ plain: string | null }>(url, { body });
    return { ...error, plain: r.plain ?? undefined };
  } catch {
    return error;
  }
}

const plainOf = (e: { plain?: string }) => e.plain ?? "une erreur s'est produite dans le programme de l'outil";

/** « Clic sur « Rechercher » : l'outil cherche un élément… » */
export function describe(e: { action: string; plain?: string }): string {
  const cause = plainOf(e);
  return e.action ? `${e.action} : ${cause}` : cause.charAt(0).toUpperCase() + cause.slice(1);
}

/** Ajoute une erreur à une liste, sans doublon. */
export function addError(list: ReportedError[], e: ReportedError): ReportedError[] {
  return list.some((x) => x.message === e.message && x.action === e.action) ? list : [...list, e].slice(-10);
}

function TechnicalDetail({ items }: { items: { kind: string; message: string; line: number | null }[] }) {
  return (
    <details className="detail-technique">
      <summary>Détail technique</summary>
      <ul>
        {items.map((e, i) => (
          <li key={i}>
            <code>{e.message}</code>
            {e.line ? <span className="aide"> · ligne {e.line}</span> : null}
          </li>
        ))}
      </ul>
    </details>
  );
}

interface Summary {
  version: number;
  total: number;
  people: number;
  canFix: boolean;
  groups: { kind: string; message: string; plain: string; action: string; line: number | null; count: number; people: number; lastAt: string }[];
}

/**
 * Volet « Problèmes » d'un outil publié : ce qui vient de se passer (pour tous), et pour le concepteur, le résumé des
 * 30 derniers jours avec « Tenter une correction ».
 */
export function ToolProblemsPanel(props: { toolId: string; canEdit: boolean; live: ReportedError[]; onFix: (sessionId: string) => void }) {
  const [summary, setSummary] = useState<Summary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fixing, setFixing] = useState(false);
  const liveCount = props.live.length;
  useEffect(() => {
    if (!props.canEdit) return;
    // Relu quand une nouvelle erreur arrive (elle vient d'être enregistrée).
    const t = setTimeout(() => api<Summary>(`/api/tools/${props.toolId}/errors`).then(setSummary, (e) => setError((e as Error).message)), liveCount ? 400 : 0);
    return () => clearTimeout(t);
  }, [props.toolId, props.canEdit, liveCount]);

  const fix = async () => {
    setFixing(true);
    setError(null);
    try {
      const r = await api<{ id: string }>(`/api/tools/${props.toolId}/fix-errors`, { method: 'POST', body: {} });
      props.onFix(r.id);
    } catch (e) {
      setError((e as Error).message);
      setFixing(false);
    }
  };

  return (
    <div className="problemes-outil">
      {props.live.length > 0 && (
        <div className="message attention">
          <strong>L'outil vient de rencontrer un problème.</strong>
          <ul>
            {props.live.map((e, i) => (
              <li key={i}>{describe(e)}</li>
            ))}
          </ul>
          {!props.canEdit && <span>Ce n'est pas une erreur de votre part : le concepteur de l'outil en est informé automatiquement.</span>}
          <TechnicalDetail items={props.live} />
        </div>
      )}
      {props.canEdit && <ErrorMsg error={error} />}
      {props.canEdit &&
        (!summary ? (
          !error && <Spinner text="Chargement…" />
        ) : summary.total === 0 ? (
          props.live.length === 0 && <p className="aide">Aucun problème relevé sur la version actuelle ces 30 derniers jours.</p>
        ) : (
          <>
            <h3 style={{ marginTop: props.live.length ? 16 : 0 }}>Problèmes relevés sur la version {summary.version}</h3>
            <p className="aide">
              {summary.total} problème{summary.total > 1 ? 's' : ''} ces 30 derniers jours
              {summary.people > 1 ? `, rencontré${summary.total > 1 ? 's' : ''} par ${summary.people} personnes` : ''}. Les noms des personnes ne sont pas affichés.
            </p>
            <ul className="liste-problemes">
              {summary.groups.map((g, i) => (
                <li key={i}>
                  <div>{describe(g)}</div>
                  <div className="aide">
                    {g.count} fois{g.people > 1 ? ` · ${g.people} personnes` : ''} · dernière fois le {formatDate(g.lastAt)}
                  </div>
                </li>
              ))}
            </ul>
            <TechnicalDetail items={summary.groups} />
            {summary.canFix && (
              <div className="actions">
                <button className="btn" disabled={fixing} onClick={fix}>
                  <IconWrench /> {fixing ? 'Ouverture de la discussion…' : 'Tenter une correction'}
                </button>
              </div>
            )}
            {summary.canFix && (
              <p className="aide">
                La Forge prépare une nouvelle version en s'appuyant sur le détail technique de ces erreurs. Vous l'essayez avant de la publier ; l'outil actuel reste inchangé d'ici là.
              </p>
            )}
          </>
        ))}
    </div>
  );
}

/** Erreurs survenues pendant l'essai d'une demande, avec « Demander la correction ». */
export function TrialErrors({ errors, onAskFix }: { errors: ReportedError[]; onAskFix: (message: string) => void }) {
  if (!errors.length) return null;
  const ask = () =>
    onAskFix(
      `L'outil ne fonctionne pas correctement pendant l'essai :\n${errors.map((e) => `- ${describe(e)}`).join('\n')}\nCorrige ce problème (le détail technique est joint par la Forge).`,
    );
  return (
    <div className="message attention erreurs-essai" role="status">
      <strong>Pendant l'essai, l'outil a rencontré un problème.</strong>
      <ul>
        {errors.map((e, i) => (
          <li key={i}>{describe(e)}</li>
        ))}
      </ul>
      <TechnicalDetail items={errors} />
      <div className="actions" style={{ marginTop: 8 }}>
        <button className="btn petit" onClick={ask}>
          <IconWrench /> Demander la correction
        </button>
        <span className="aide">La Forge joint le détail technique à votre demande.</span>
      </div>
    </div>
  );
}
