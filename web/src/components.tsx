import { useEffect, useMemo, useRef, useState } from 'react';
import type { CheckReport, Light, TablePreview, UserReport } from './api.ts';
import { ForgeHost, foldersSupported, frameSandbox, type HostConfig, type SlotState, type ToolDialog } from './forgeHost.ts';

export const STATUS_LABEL: Record<string, string> = {
  published: 'Publié',
  archived: 'Archivé',
  revoked: 'Révoqué',
  quarantined: 'En quarantaine',
};

export const VISIBILITY_LABEL: Record<string, string> = {
  private: 'Privé',
  shared: 'Partagé',
  public: 'Visible par tous',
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
export function ToolFrame({ url, title, host }: { url: string; title: string; host?: HostConfig }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [, setTick] = useState(0);
  const caps = host?.capabilities;
  const hasCaps = Boolean(caps && (caps.slots.length || caps.settings || caps.connectors?.length || caps.print || caps.dialogs));
  const hostKey = host ? `${host.userId}|${host.scope}|${host.capHash}|${host.toolId ?? ''}|${host.version ?? ''}|${host.sessionId ?? ''}` : '';
  // Un nouvel hôte seulement si l'outil, sa version ou ses capacités changent (hostKey résume la configuration).
  const forgeHost = useMemo(() => (host && hasCaps ? new ForgeHost(host, () => setTick((t) => t + 1)) : null), [hostKey, hasCaps]);
  useEffect(() => {
    forgeHost?.attach(frame.current);
    return () => forgeHost?.dispose();
  }, [forgeHost]);
  const iframe = <iframe ref={frame} className="cadre-outil" src={url} title={title} sandbox={frameSandbox(caps)} referrerPolicy="no-referrer" allow="" />;
  if (!forgeHost || !host) return iframe;
  return (
    <div className="cadre-avec-acces">
      <AccessPanel host={forgeHost} config={host} />
      {iframe}
      {forgeHost.dialog && <ToolDialogBox dialog={forgeHost.dialog} toolName={title} onAnswer={(v) => forgeHost.answer(v)} />}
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
          {question ? 'Question' : 'Message'} de l'outil « {toolName} »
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

const STATUS_TEXT: Record<SlotState['status'], string> = {
  unsupported: 'Choix des fichiers à chaque utilisation',
  none: 'Aucun dossier choisi',
  prompt: 'accès à confirmer',
  granted: 'prêt',
};

/** Panneau « Accès de cet outil » : dossiers reliés sur ce poste, réglages conservés par la Forge. */
function AccessPanel({ host, config }: { host: ForgeHost; config: HostConfig }) {
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const act = (fn: () => Promise<unknown>, done?: string) => async () => {
    setError(null);
    setInfo(null);
    try {
      await fn();
      if (done) setInfo(done);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const supported = foldersSupported();
  return (
    <div className="acces-outil" aria-label="Accès de cet outil">
      <div className="acces-titre">
        <strong>Accès de cet outil</strong>
        <span className="aide">L'outil n'accède qu'à ce qui est listé ici ; vous choisissez vous-même les dossiers.</span>
      </div>
      {config.capabilitiesChanged && <div className="message attention">Cette version de l'outil demande des accès différents : choisissez à nouveau les dossiers.</div>}
      {!supported && config.capabilities.slots.length > 0 && (
        <div className="aide">Ce navigateur ne donne pas accès aux dossiers : l'outil vous demandera les fichiers à chaque fois. Chrome ou Edge permettent de mémoriser les dossiers.</div>
      )}
      {config.capabilities.slots.map((s) => {
        const st = host.states.get(s.id) ?? { status: 'none' };
        const remote = config.meta?.[s.id]?.folderName;
        return (
          <div className="acces-ligne" key={s.id}>
            <span className={`badge ${s.access === 'read' ? 'info' : 'warning'}`}>{s.access === 'read' ? 'Lecture' : 'Enregistrement'}</span>
            <span className="acces-libelle">{s.label}</span>
            <span className={`acces-etat ${st.status}`}>
              {st.folderName ? `« ${st.folderName} » — ${STATUS_TEXT[st.status]}` : STATUS_TEXT[st.status]}
              {st.status === 'none' && remote && <span className="aide"> (sur un autre poste : « {remote} »)</span>}
            </span>
            {supported && (
              <span className="acces-actions">
                {st.status === 'prompt' && <button className="btn petit" onClick={act(() => host.authorize(s.id))}>Autoriser</button>}
                <button className={`btn petit${st.status === 'none' ? '' : ' secondaire'}`} onClick={act(() => host.choose(s.id))}>
                  {st.status === 'none' ? 'Choisir le dossier' : 'Changer'}
                </button>
                {st.status !== 'none' && <button className="btn petit lien" onClick={act(() => host.forget(s.id))}>Oublier</button>}
              </span>
            )}
          </div>
        );
      })}
      {(config.capabilities.connectors ?? []).map((ref) => {
        const op = host.operations.find((o) => o.ref === ref);
        return (
          <div className="acces-ligne" key={ref}>
            <span className="badge info">Service</span>
            <span className="acces-libelle">{op ? `${op.label} — ${op.connector}` : ref}</span>
            <span className={`acces-etat ${op && !op.available ? 'prompt' : 'granted'}`}>
              {op && !op.available ? `indisponible : ${op.reason}` : 'interrogé par la Forge, en lecture'}
              {op?.provider && <span className="aide"> · source : {op.provider}</span>}
            </span>
          </div>
        );
      })}
      {host.userConnectors.map((id) => {
        const c = host.connections.find((x) => x.connector === id);
        const name = c?.name ?? host.operations.find((o) => o.connectorId === id)?.connector ?? id;
        const needed = host.connectionNeeded.has(id) && !c?.connected;
        return (
          <div className={`acces-ligne${needed ? ' a-faire' : ''}`} key={`connexion-${id}`}>
            <span className={`badge ${c?.connected ? 'info' : 'warning'}`}>Connexion</span>
            <span className="acces-libelle">Votre compte « {name} »</span>
            <span className={`acces-etat ${c?.connected ? 'granted' : 'prompt'}`}>
              {!c ? 'vérification…' : c.connected ? `connecté${c.since ? ` depuis le ${formatDate(c.since)}` : ''} · utilisé par tous vos outils` : needed ? "connexion nécessaire pour que l'outil interroge ce service" : 'non connecté'}
              {c && !c.available && <span className="aide"> · indisponible : {c.reason}</span>}
            </span>
            {c && (
              <span className="acces-actions">
                {c.connected ? (
                  <button className="btn petit lien" onClick={act(() => host.disconnect(id), `Déconnecté de « ${name} » : vos outils ne peuvent plus l'interroger avec votre compte.`)}>
                    Se déconnecter
                  </button>
                ) : (
                  <button
                    className="btn petit"
                    disabled={!c.available}
                    onClick={act(async () => {
                      const problem = await host.connect(id);
                      if (problem) throw new Error(problem);
                    }, `Connecté à « ${name} ». Relancez l'action dans l'outil.`)}
                  >
                    Se connecter
                  </button>
                )}
              </span>
            )}
          </div>
        );
      })}
      {config.capabilities.print && (
        <div className="acces-ligne">
          <span className="badge info">Impression</span>
          <span className="acces-libelle">L'outil peut ouvrir l'impression de votre navigateur (sur papier ou en PDF).</span>
        </div>
      )}
      {config.capabilities.dialogs && (
        <div className="acces-ligne">
          <span className="badge info">Messages</span>
          <span className="acces-libelle">Les messages et questions de l'outil s'affichent dans une fenêtre de la Forge, à son nom.</span>
        </div>
      )}
      {config.capabilities.settings && (
        <div className="acces-ligne">
          <span className="badge info">Réglages</span>
          <span className="acces-libelle">
            {host.persistentSettings
              ? "Vos réglages sont conservés par la Forge et vous suivent sur tous vos postes."
              : "Essai : les réglages ne sont pas conservés."}
          </span>
          {host.persistentSettings && (
            <span className="acces-actions">
              <button className="btn petit lien" onClick={act(() => host.resetSettings(), 'Réglages effacés. Rouvrez l\'outil pour repartir de zéro.')}>Effacer mes réglages</button>
            </span>
          )}
        </div>
      )}
      {error && <div className="message erreur">{error}</div>}
      {info && <div className="message ok">{info}</div>}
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
