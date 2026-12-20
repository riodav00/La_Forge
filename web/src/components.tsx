import { useEffect, useMemo, useRef, useState } from 'react';
import type { CheckReport, Light, TablePreview, UserReport } from './api.ts';
import { ForgeHost, frameSandbox, type AgentChat, type HostConfig, type ToolDialog } from './forgeHost.ts';
import { AgentConversation } from './agentChat.tsx';
import { ToolSidePanel } from './toolPanel.tsx';
import { hostEntry, type JournalInput } from './journal.tsx';
import { parseWatchAction, parseWatchMessage, reportToolError, type ErrorTarget, type ReportedError } from './toolErrors.tsx';

export const STATUS_LABEL: Record<string, string> = {
  published: 'Publié',
  archived: 'Archivé',
  revoked: 'Révoqué',
  quarantined: 'En quarantaine',
};

export const VISIBILITY_LABEL: Record<string, string> = {
  private: 'Privé',
  shared: 'Partagé',
  public: 'Au catalogue',
};

const LIGHT_LABEL: Record<Light, string> = { green: 'Conforme', orange: 'Point d\'attention', red: 'Bloquant', na: 'Non applicable' };

export function Feu({ status }: { status: Light }) {
  return <span className={`feu ${status}`} title={LIGHT_LABEL[status]} aria-label={LIGHT_LABEL[status]} />;
}

export function Spinner({ text }: { text: string }) {
  return (
    <div className="chargement" role="status">
      <span className="rond" />
      <span>{text}</span>
    </div>
  );
}

export function ErrorMsg({ error }: { error: string | null | undefined }) {
  return error ? <div className="message erreur">{error}</div> : null;
}

export function SimpleReport({ report }: { report: UserReport }) {
  const titre =
    report.status === 'green'
      ? 'Tous les contrôles sont au vert'
      : report.status === 'orange'
        ? 'Contrôles réussis, avec des points d\'attention'
        : 'Des contrôles ont échoué';
  return (
    <div>
      <div className="bilan">
        <Feu status={report.status} /> {titre}
      </div>
      <ul className="rapport" style={{ marginTop: 12 }}>
        {report.lines.map((l) => (
          <li key={l.label}>
            <Feu status={l.status} />
            <div>
              <div>{l.label}</div>
              {l.messages.map((m) => (
                <div className="msg" key={m}>{m}</div>
              ))}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function DetailedReport({ report }: { report: CheckReport }) {
  return (
    <div className="tableau" style={{ maxHeight: 520 }}>
      <table>
        <thead>
          <tr>
            <th>Résultat</th>
            <th>Règle</th>
            <th>Sévérité</th>
            <th>Détail</th>
          </tr>
        </thead>
        <tbody>
          {report.results.map((r) => (
            <tr key={r.ruleId}>
              <td className="court">
                <Feu status={r.verdict === 'skipped' ? 'na' : r.verdict === 'pass' ? 'green' : r.severity === 'blocking' ? 'red' : 'orange'} />{' '}
                {r.verdict === 'pass' ? 'OK' : r.verdict === 'fail' ? 'Échec' : 'Non exécuté'}
              </td>
              <td>
                {r.title}
                <div className="mono aide">{r.ruleId}</div>
              </td>
              <td><span className={`badge ${r.severity}`}>{r.severity === 'blocking' ? 'bloquant' : 'avertissement'}</span></td>
              <td>
                {r.note && <div className="aide">{r.note}</div>}
                {r.findings.map((f, i) => (
                  <div key={i}>
                    {f.message}
                    {f.location && <span className="aide"> ({f.location})</span>}
                    {f.snippet && <div className="mono aide">{f.snippet}</div>}
                  </div>
                ))}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function cell(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'number') return v.toLocaleString('fr-FR');
  return String(v);
}

export function DataTable({ table, max = 20 }: { table: TablePreview; max?: number }) {
  return (
    <div>
      <div className="aide" style={{ marginBottom: 6 }}>
        <strong>{table.name}</strong> — {table.totalRows} ligne(s){table.totalRows > max ? `, ${max} premières affichées` : ''}
      </div>
      <div className="tableau">
        <table>
          <thead>
            <tr>
              {table.headers.map((h, i) => (
                <th key={i}>{h}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {table.rows.slice(0, max).map((r, i) => (
              <tr key={i}>
                {table.headers.map((_, j) => (
                  <td key={j} className="court">{cell(r[j])}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function formatDate(s: string | null | undefined): string {
  if (!s) return '';
  const d = new Date(s.includes('T') ? s : `${s.replace(' ', 'T')}Z`);
  return d.toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' });
}

/**
 * Outil affiché dans une iframe sandbox : scripts autorisés, origine opaque, aucune autre permission (sauf allow-modals
 * pour un outil qui déclare l'impression). S'il déclare des capacités (dossiers, réglages, messages…), l'hôte de la Forge
 * les sert, avec un panneau au-dessus de l'outil ; ses messages et questions s'affichent dans une fenêtre de la Forge.
 */
export function ToolFrame({
  url,
  title,
  host,
  report,
  onToolError,
  onJournal,
}: {
  url: string;
  title: string;
  host?: HostConfig;
  /** Où signaler les erreurs relevées par la surveillance de l'outil (outil publié ou essai). */
  report?: ErrorTarget;
  onToolError?: (e: ReportedError) => void;
  /** Journal de la séance (mode avancé) : actions, demandes à la Forge, erreurs ; rien n'est conservé. */
  onJournal?: (e: JournalInput) => void;
}) {
  const frame = useRef<HTMLIFrameElement>(null);
  // Surveillance des erreurs (insérée par la Forge dans chaque outil) : écoutée pour tout outil, avec ou sans capacités.
  const onErrorRef = useRef(onToolError);
  onErrorRef.current = onToolError;
  const onJournalRef = useRef(onJournal);
  onJournalRef.current = onJournal;
  const reportKey = report ? JSON.stringify(report) : '';
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (!frame.current || e.source !== frame.current.contentWindow || e.origin !== 'null') return;
      const action = parseWatchAction(e.data);
      if (action) onJournalRef.current?.({ kind: 'action', text: action });
      const err = parseWatchMessage(e.data);
      if (!err) return;
      const kind = err.kind === 'rejection' ? 'Promesse rejetée' : err.kind === 'console' ? 'console.error' : 'Exception';
      onJournalRef.current?.({ kind: 'error', text: `${kind}${err.line ? ` (ligne ${err.line})` : ''}`, detail: err.message });
      if (report) void reportToolError(report, err).then((r) => onErrorRef.current?.(r));
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reportKey]);
  const [, setTick] = useState(0);
  const caps = host?.capabilities;
  const hasCaps = Boolean(caps && (caps.slots.length || caps.settings || caps.connectors?.length || caps.print || caps.dialogs || caps.stores?.length || caps.agents?.length || caps.workflows?.length));
  const hostKey = host ? `${host.userId}|${host.scope}|${host.capHash}|${host.toolId ?? ''}|${host.version ?? ''}|${host.sessionId ?? ''}` : '';
  // Un nouvel hôte seulement si l'outil, sa version ou ses capacités changent (hostKey résume la configuration).
  const forgeHost = useMemo(() => (host && hasCaps ? new ForgeHost(host, () => setTick((t) => t + 1)) : null), [hostKey, hasCaps]);
  useEffect(() => {
    if (forgeHost) forgeHost.log = (e) => onJournalRef.current?.(hostEntry(e));
    forgeHost?.attach(frame.current);
    return () => forgeHost?.dispose();
  }, [forgeHost]);
  // Rechargement de l'outil après une modification de ses données depuis le panneau (il relit ses espaces au démarrage).
  const [reload, setReload] = useState(0);
  const iframe = (
    <iframe
      key={reload}
      ref={frame}
      className="cadre-outil"
      src={url}
      title={title}
      sandbox={frameSandbox(caps)}
      referrerPolicy="no-referrer"
      allow=""
      onLoad={() => onJournalRef.current?.({ kind: 'info', text: 'Outil chargé' })}
    />
  );
  useEffect(() => {
    if (reload) forgeHost?.attach(frame.current);
  }, [reload, forgeHost]);
  if (!forgeHost || !host) return iframe;
  return (
    <div className="cadre-avec-acces">
      <div className="cadre-et-dialogue">
        {iframe}
        {[...forgeHost.chats.values()].map((c) => (
          <AgentChatOverlay key={c.handle} chat={c} frame={frame.current} onSend={(v) => forgeHost.sendResult(c.handle, v)} />
        ))}
        {forgeHost.runs.length > 0 && <WorkflowRunsBand host={forgeHost} />}
        {forgeHost.dialog && <ToolDialogBox dialog={forgeHost.dialog} toolName={title} onAnswer={(v) => forgeHost.answer(v)} />}
      </div>
      <ToolSidePanel host={forgeHost} config={host} onReloadTool={() => setReload((n) => n + 1)} />
    </div>
  );
}

/**
 * Conversation avec un agent, dessinée par la Forge au-dessus de l'emplacement réservé par l'outil (repère de l'iframe,
 * rognée à ses bords). Elle n'est pas dans l'iframe : l'outil ne peut ni la lire ni la modifier.
 */
function AgentChatOverlay({ chat, frame, onSend }: { chat: AgentChat; frame: HTMLIFrameElement | null; onSend: (v: { text: string; data: unknown; files?: File[] }) => void }) {
  if (!frame) return null;
  const left0 = frame.offsetLeft + frame.clientLeft;
  const top0 = frame.offsetTop + frame.clientTop;
  const x = Math.max(0, chat.rect.x);
  const y = Math.max(0, chat.rect.y);
  const width = Math.min(chat.rect.x + chat.rect.width, frame.clientWidth) - x;
  const height = Math.min(chat.rect.y + chat.rect.height, frame.clientHeight) - y;
  // Trop petit ou hors de la partie visible de l'outil : masqué, sans perdre la saisie en cours (l'outil défile).
  const hidden = !chat.rect.visible || width < 220 || height < 160;
  return (
    <div className="agent-superpose" hidden={hidden} style={{ left: left0 + x, top: top0 + y, width: Math.max(0, width), height: Math.max(0, height) }}>
      <AgentConversation conversationId={chat.conversationId} title={chat.title} onSendToApp={onSend} compact />
    </div>
  );
}

const RUN_STATUS: Record<string, string> = {
  running: 'en cours',
  success: 'terminé',
  failure: 'en échec',
  cancelled: 'arrêté',
  timeout: 'durée dépassée',
  error: 'erreur',
};

/**
 * Suivi des workflows lancés par l'outil (ADR-004, lot 2), dessiné par la Forge au bas de l'outil : l'outil ne le voit
 * pas. Un traitement long continue après que l'outil a repris la main ; la Forge prévient à la fin.
 */
function WorkflowRunsBand({ host }: { host: ForgeHost }) {
  const [, tick] = useState(0);
  const running = host.runs.some((r) => r.status === 'running');
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [running]);
  return (
    <div className="suivi-workflows" role="status" aria-live="polite">
      {host.runs.map((r) => {
        const s = Math.round((Date.now() - r.startedAt) / 1000);
        const done = r.status !== 'running';
        return (
          <div key={r.key} className={`suivi-workflow ${done ? (r.status === 'success' ? 'ok' : 'ko') : 'en-cours'}`}>
            {!done && <span className="spinner petit" aria-hidden />}
            <span>
              Workflow <strong>« {r.name} »</strong> {RUN_STATUS[r.status] ?? r.status}
              {r.simulation ? ' (essai : simulation, rien n’est écrit)' : ''}
              {!done && ` · ${r.stepCount} étape${r.stepCount > 1 ? 's' : ''} · ${s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`}`}
              {!done && r.background && ' · vous serez prévenu à la fin'}
              {done && r.message && <span className="aide"> — {r.message}</span>}
            </span>
            <span className="espace" />
            {!done ? (
              <button className="btn petit lien" onClick={() => void host.stopRun(r.key)}>Arrêter</button>
            ) : (
              <button className="btn icone petit" aria-label="Fermer" onClick={() => host.dismissRun(r.key)}>×</button>
            )}
          </div>
        );
      })}
    </div>
  );
}

/**
 * Message ou question d'un outil, affiché par la Forge : le texte (jamais du HTML) est clairement attribué à l'outil,
 * pour qu'on ne le confonde pas avec un message de la Forge ou du navigateur.
 */
function ToolDialogBox({ dialog, toolName, onAnswer }: { dialog: ToolDialog; toolName: string; onAnswer: (value: boolean) => void }) {
  const ok = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    ok.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onAnswer(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [dialog, onAnswer]);
  const question = dialog.kind === 'confirm';
  return (
    <div className="dialogue-outil-fond">
      <div className="dialogue-outil" role="alertdialog" aria-modal="true" aria-labelledby="dialogue-outil-titre" aria-describedby="dialogue-outil-texte">
        <div className="dialogue-outil-titre" id="dialogue-outil-titre">
          {dialog.forge ? 'Question de la Forge' : `${question ? 'Question' : 'Message'} de l'outil « ${toolName} »`}
        </div>
        <p className="dialogue-outil-texte" id="dialogue-outil-texte">{dialog.message}</p>
        <div className="actions">
          <button ref={ok} className="btn" onClick={() => onAnswer(true)}>{dialog.ok}</button>
          {question && <button className="btn secondaire" onClick={() => onAnswer(false)}>{dialog.cancel}</button>}
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ Tokens, dollars, CO2

/** 1 234 → « 1,2 k », 2 500 000 → « 2,5 M ». */
export function formatTokens(n: number): string {
  const a = Math.abs(n);
  const sign = n < 0 ? '−' : '';
  if (a >= 1e6) return `${sign}${(a / 1e6).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} M`;
  if (a >= 1e3) return `${sign}${(a / 1e3).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} k`;
  return `${sign}${Math.round(a).toLocaleString('fr-FR')}`;
}

/** Dollars, avec assez de décimales pour les petits montants. null → « – ». */
export function formatUsd(n: number | null | undefined): string {
  if (n === null || n === undefined) return '–';
  const a = Math.abs(n);
  const digits = a === 0 ? 2 : a < 0.01 ? 4 : a < 1 ? 3 : 2;
  return `${n < 0 ? '−' : ''}${a.toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: digits })} $`;
}

/** Grammes de CO2e : « 850 g », « 1,2 kg ». */
export function formatCo2(g: number): string {
  const a = Math.abs(g);
  const sign = g < 0 ? '−' : '';
  if (a >= 1000) return `${sign}${(a / 1000).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} kg`;
  return `${sign}${a.toLocaleString('fr-FR', { maximumFractionDigits: a < 10 ? 1 : 0 })} g`;
}
