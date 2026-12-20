/**
 * Conversation avec un agent du Studio (ADR-003), dessinée par la Forge :
 * - dans le Studio (volet d'essai) ;
 * - au-dessus d'une application, à l'emplacement que l'application réserve (forge.agent(id).chat(élément)). L'application
 *   ne voit rien de la conversation : elle ne reçoit que ce que l'utilisateur choisit d'« Envoyer à l'application ».
 * Le serveur répond en arrière-plan : l'interface relit la conversation tant que l'agent travaille.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, ApiError } from './api.ts';
import { Composer, useFileDrop } from './chat.tsx';
import { Markdown } from './documentation.tsx';
import { connectionStatuses, openConnection } from './connections.ts';

/** Une connexion a changé depuis la conversation : le panneau « Accès et données » de l'essai se met à jour. */
export const AGENT_CONNECTION_CHANGED = 'forge-agent-connection';

export type AgentMessage =
  | { id: number; at: string; role: 'user'; text: string; files?: { name: string; size: number }[] }
  | { id: number; at: string; role: 'assistant'; text: string; json?: unknown; costUsd?: number | null; model?: string; native?: string[] }
  | { id: number; at: string; role: 'tool'; label: string; ok: boolean; write: boolean; confirmed: boolean | null }
  | { id: number; at: string; role: 'event'; kind: 'connect'; text: string; connector: string; name: string }
  | { id: number; at: string; role: 'file'; fileId: string | null; name: string; mime: string; size: number; rejected?: string }
  | { id: number; at: string; role: 'event'; kind: 'guard' | 'error' | 'budget' | 'confirm' | 'refused' | 'info'; text: string };

export interface ConversationView {
  id: string;
  agent: { id: string; name: string; welcome: string | null; starters: string[]; usages: { conversation: boolean; structured: boolean }; documents: boolean; version: number };
  status: 'idle' | 'running' | 'awaiting_confirmation' | 'error';
  turns: number;
  maxTurns: number;
  title: string | null;
  messages: AgentMessage[];
  pending: { id: string; label: string; summary: string } | null;
}

export const DOCUMENT_ACCEPT = '.pdf,.docx,.xlsx,.xls,.csv,.txt,.md,.json,.pptx,.png,.jpg,.jpeg';

/** Résumé lisible d'une valeur à envoyer à l'application. */
function sendable(m: Extract<AgentMessage, { role: 'assistant' }>) {
  return { text: m.text, data: m.json ?? null };
}

export function AgentConversation({
  conversationId,
  title,
  onSendToApp,
  compact,
  showCost,
}: {
  conversationId: string;
  title?: string | null;
  /** Présent dans une application : bouton « Envoyer à l'application » sous chaque réponse. */
  onSendToApp?: (value: { text: string; data: unknown; files?: File[] }) => void;
  compact?: boolean;
  /** Volet d'essai du Studio : coût et modèle de chaque réponse. */
  showCost?: boolean;
}) {
  const [view, setView] = useState<ConversationView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState<Set<number>>(new Set());
  const alive = useRef(true);

  const load = useCallback(async () => {
    try {
      const v = await api<ConversationView>(`/api/studio/conversations/${conversationId}`);
      if (alive.current) {
        setView(v);
        setError(null);
      }
    } catch (e) {
      if (alive.current) setError(e instanceof ApiError ? e.message : 'Conversation indisponible.');
    }
  }, [conversationId]);

  useEffect(() => {
    alive.current = true;
    void load();
    return () => {
      alive.current = false;
    };
  }, [load]);

  // L'agent répond en arrière-plan : relecture régulière tant qu'il travaille.
  const running = view?.status === 'running';
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => void load(), 1200);
    return () => clearInterval(t);
  }, [running, load]);

  // Défilement du fil seul (jamais de la page ni de l'application).
  const scroller = useRef<HTMLDivElement>(null);
  const tail = `${view?.messages.length ?? 0}|${view?.status ?? ''}|${view?.pending?.id ?? ''}`;
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [tail]);

  const act = async (path: string, body?: unknown, form?: FormData) => {
    setBusy(true);
    try {
      const v = await api<ConversationView>(`/api/studio/conversations/${conversationId}/${path}`, form ? { form } : { body: body ?? {} });
      if (alive.current && v && typeof v === 'object' && 'messages' in v) setView(v);
      else await load();
      setError(null);
      return true;
    } catch (e) {
      if (alive.current) setError(e instanceof ApiError ? e.message : 'Demande impossible.');
      return false;
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  const send = async (value = text) => {
    if (!value.trim() && !files.length) return;
    let ok: boolean;
    if (files.length) {
      const form = new FormData();
      form.append('text', value);
      for (const f of files) form.append('file', f, f.name);
      ok = await act('messages', undefined, form);
    } else ok = await act('messages', { text: value });
    if (ok) {
      setText('');
      setFiles([]);
    }
  };

  const agentName = view?.agent.name ?? 'Agent';
  const closed = view ? view.turns >= view.maxTurns : false;
  const pending = view?.pending ?? null;
  // Documents glissés sur la conversation (si l'agent les lit) : même geste que la création d'une application.
  const drop = useFileDrop(view?.agent.documents && !closed && !pending ? (list) => setFiles((prev) => [...prev, ...Array.from(list)].slice(0, 5)) : undefined);
  const visible = view?.messages ?? [];

  return (
    <div className={`agent-conv${compact ? ' compacte' : ''}${drop.hover ? ' survol-depot' : ''}`} {...drop.props}>
      {drop.hover && <div className="voile-depot">Déposez les documents à confier à {agentName}</div>}
      <div className="agent-conv-tete">
        <span className="agent-conv-titre">{title || agentName}</span>
        <span className="agent-conv-marque" title="Conversation affichée par la Forge : l'application ne la voit pas.">Forge · agent</span>
      </div>
      <div className="agent-conv-fil" ref={scroller}>
        {!view && !error && <p className="aide">Chargement…</p>}
        {view && view.messages.length === 0 && (
          <div className="agent-conv-accueil">
            <Markdown text={view.agent.welcome || `Bonjour, je suis ${agentName}. Que puis-je faire pour vous ?`} />
            {view.agent.starters.length > 0 && (
              <div className="agent-conv-amorces">
                {view.agent.starters.map((s) => (
                  <button key={s} type="button" className="btn secondaire petit" disabled={busy} onClick={() => void send(s)}>{s}</button>
                ))}
              </div>
            )}
          </div>
        )}
        {visible.map((m) => {
          if (m.role === 'user')
            return (
              <div key={m.id} className="agent-msg utilisateur">
                <div className="bulle">{m.text}</div>
                {m.files && m.files.length > 0 && <div className="aide">{m.files.map((f) => f.name).join(', ')}</div>}
              </div>
            );
          if (m.role === 'assistant')
            return (
              <div key={m.id} className="agent-msg agent">
                <div className="bulle"><Markdown text={m.text || (m.json !== undefined ? '```\n' + JSON.stringify(m.json, null, 2) + '\n```' : '')} /></div>
                <div className="agent-msg-pied">
                  {onSendToApp && (
                    <button
                      type="button"
                      className="btn secondaire petit"
                      disabled={sent.has(m.id)}
                      onClick={() => {
                        onSendToApp(sendable(m));
                        setSent(new Set(sent).add(m.id));
                      }}
                    >
                      {sent.has(m.id) ? 'Envoyé à l’application' : 'Envoyer à l’application'}
                    </button>
                  )}
                  {showCost && (m.model || m.costUsd != null) && (
                    <span className="aide">{[m.model, m.native?.length ? m.native.join(', ') : null, m.costUsd != null ? `${m.costUsd.toFixed(4)} $` : null].filter(Boolean).join(' · ')}</span>
                  )}
                </div>
              </div>
            );
          if (m.role === 'file') return <ProducedFileCard key={m.id} conversationId={conversationId} file={m} onSendToApp={onSendToApp} />;
          if (m.role === 'tool')
            return (
              <div key={m.id} className={`agent-outil${m.ok ? '' : ' echec'}`}>
                {m.write ? '✎' : '⌕'} {m.label}
                {m.write && m.confirmed === true && ' — confirmé'}
                {m.write && m.confirmed === false && ' — refusé'}
                {!m.ok && m.confirmed !== false && ' — échec'}
              </div>
            );
          if (m.kind === 'confirm') return null;
          if (m.kind === 'connect') return <ConnectEvent key={m.id} connector={m.connector} name={m.name} text={m.text} />;
          return (
            <div key={m.id} className={`agent-evenement ${m.kind}`}>{m.text}</div>
          );
        })}
        {pending && (
          <div className="agent-confirmation" role="group" aria-label="Modification à confirmer">
            <div className="agent-confirmation-titre">L'agent demande à modifier des données</div>
            <p><strong>{pending.label}</strong></p>
            <pre className="agent-confirmation-detail">{pending.summary}</pre>
            <div className="actions">
              <button type="button" className="btn" disabled={busy} onClick={() => void act('confirm', { pending: pending.id, accept: true })}>Autoriser</button>
              <button type="button" className="btn secondaire" disabled={busy} onClick={() => void act('confirm', { pending: pending.id, accept: false })}>Refuser</button>
            </div>
          </div>
        )}
        {running && <div className="agent-msg agent"><div className="bulle attente">{agentName} réfléchit…</div></div>}
        {error && <div className="agent-evenement error">{error}</div>}
      </div>
      <Composer
        value={text}
        onChange={setText}
        onSend={() => void send()}
        disabled={!view || closed || Boolean(pending)}
        sending={busy || running}
        onStop={running ? () => void act('stop') : undefined}
        placeholder={closed ? 'Conversation terminée (nombre d’échanges maximal atteint).' : pending ? 'Répondez d’abord à la demande ci-dessus.' : `Écrire à ${agentName}…`}
        minLength={1}
        ready={text.trim().length > 0 || files.length > 0}
        {...(view?.agent.documents
          ? {
              files,
              onFiles: (list: FileList | null) => setFiles([...files, ...Array.from(list ?? [])].slice(0, 5)),
              onRemoveFile: (i: number) => setFiles(files.filter((_, k) => k !== i)),
              accept: DOCUMENT_ACCEPT,
              multiple: true,
              attachLabel: 'Joindre un document',
            }
          : {})}
      />
    </div>
  );
}

/**
 * Un service demande la connexion personnelle de l'utilisateur : « Se connecter » ouvre la fenêtre de la Forge (la même
 * que pour les applications) ; la connexion sert ensuite à tous ses outils et agents.
 */
function ConnectEvent({ connector, name, text }: { connector: string; name: string; text: string }) {
  const [state, setState] = useState<'unknown' | 'todo' | 'done'>('unknown');
  const [problem, setProblem] = useState<string | null>(null);
  const check = useCallback(async () => {
    const [c] = await connectionStatuses([connector]);
    setState(c?.connected ? 'done' : 'todo');
    if (c && !c.available) setProblem(`Service indisponible : ${c.reason}`);
  }, [connector]);
  useEffect(() => {
    void check().catch(() => setState('todo'));
    window.addEventListener(AGENT_CONNECTION_CHANGED, check);
    return () => window.removeEventListener(AGENT_CONNECTION_CHANGED, check);
  }, [check]);
  const connect = async () => {
    setProblem(null);
    try {
      const r = await openConnection(connector);
      await check();
      window.dispatchEvent(new Event(AGENT_CONNECTION_CHANGED));
      if (!r.ok && r.message) setProblem(r.message);
    } catch (e) {
      setProblem((e as Error).message);
    }
  };
  return (
    <div className={`agent-evenement connect${state === 'done' ? ' fait' : ''}`}>
      {state === 'done' ? <>Connecté à « {name} » : renvoyez votre message pour que l'agent reprenne.</> : text}
      {state === 'todo' && (
        <button type="button" className="btn petit" onClick={() => void connect()}>
          Se connecter à « {name} »
        </button>
      )}
      {problem && <div className="aide">{problem}</div>}
    </div>
  );
}

const formatSize = (n: number) => (n < 1024 ? `${n} o` : n < 1024 * 1024 ? `${Math.round(n / 1024)} Ko` : `${(n / 1024 / 1024).toFixed(1)} Mo`);

/**
 * Fichier produit par l'interpréteur de code, rapatrié et contrôlé par la Forge : téléchargement (aperçu pour une
 * image), ou motif du refus. Dans une application : « Envoyer à l'application » lui remet le fichier.
 */
function ProducedFileCard({
  conversationId,
  file,
  onSendToApp,
}: {
  conversationId: string;
  file: Extract<AgentMessage, { role: 'file' }>;
  onSendToApp?: (value: { text: string; data: unknown; files?: File[] }) => void;
}) {
  const [sent, setSent] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  if (!file.fileId)
    return (
      <div className="agent-fichier refuse">
        <strong>{file.name}</strong> — fichier produit par l’agent, refusé par la Forge : {file.rejected}
      </div>
    );
  const url = `/api/studio/conversations/${conversationId}/files/${file.fileId}`;
  const send = async () => {
    setProblem(null);
    try {
      const res = await fetch(url, { credentials: 'same-origin' });
      if (!res.ok) throw new Error(`fichier indisponible (${res.status})`);
      onSendToApp?.({ text: '', data: null, files: [new File([await res.blob()], file.name, { type: file.mime })] });
      setSent(true);
    } catch (e) {
      setProblem((e as Error).message);
    }
  };
  return (
    <div className="agent-fichier">
      {file.mime.startsWith('image/') && <img src={`${url}?apercu=1`} alt={file.name} className="agent-fichier-apercu" />}
      <div className="agent-fichier-ligne">
        <span className="agent-fichier-nom" title="Fichier produit par l’agent, contrôlé par la Forge">
          {file.name} <span className="aide">· {formatSize(file.size)}</span>
        </span>
        <a className="btn secondaire petit" href={url} download={file.name}>
          Télécharger
        </a>
        {onSendToApp && (
          <button type="button" className="btn secondaire petit" disabled={sent} onClick={() => void send()}>
            {sent ? 'Envoyé à l’application' : 'Envoyer à l’application'}
          </button>
        )}
      </div>
      {problem && <div className="aide">{problem}</div>}
    </div>
  );
}
