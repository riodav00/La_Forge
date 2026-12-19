/** Briques de l'interface conversationnelle : fil de messages, bulles, zone de saisie. */
import { useEffect, useLayoutEffect, useRef, useState, type DragEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import type { ChatMessage, ConversationSession, Plan, ProgressStep, UserReport } from './api.ts';
import { Feu, formatDate } from './components.tsx';
import { IconAlert, IconArrowUp, IconCheck, IconFile, IconPaperclip, IconSquare, IconX, Logo } from './icons.tsx';

/** Rendu d'un message ; `children` accueille les éléments interactifs du dernier message (boutons, formulaire…). */
export function Message({ m, children }: { m: ChatMessage; children?: ReactNode }) {
  if (m.role === 'event') {
    const toolId = m.data?.toolId as string | undefined;
    return (
      <div className="evenement">
        <span>
          {m.text}
          {toolId && m.kind === 'published' && <> · <Link to={`/outils/${toolId}`}>ouvrir</Link></>}
        </span>
      </div>
    );
  }
  if (m.role === 'user') {
    const files = (m.data?.files as string[] | undefined) ?? [];
    return (
      <div className="msg user">
        <div className="contenu">
          <div className="bulle">{m.text}</div>
          {files.length > 0 && (
            <div className="pieces">
              {files.map((f) => (
                <span key={f} className="piece"><IconFile /> {f}</span>
              ))}
            </div>
          )}
        </div>
      </div>
    );
  }
  const plan = m.kind === 'plan' ? (m.data?.plan as Plan | undefined) : undefined;
  const questions = m.kind === 'questions' ? (m.data?.questions as { id: string; question: string }[] | undefined) : undefined;
  const report = m.kind === 'result' || m.kind === 'import-report' ? (m.data?.report as UserReport | null | undefined) : undefined;
  const tone = ['failed', 'refused', 'error', 'import-report'].includes(m.kind) ? ' attention' : '';
  const about = m.data?.about as string | undefined;
  const fixed = m.data?.fixed as string[] | undefined;
  const changes = m.kind === 'result' ? (m.data?.changes as string[] | undefined) : undefined;
  const failures = m.kind === 'import-report' ? (m.data?.failures as string[] | undefined) : undefined;
  const log = m.data?.log as ProgressStep[] | undefined;
  return (
    <div className="msg assistant">
      <span className="avatar"><Logo /></span>
      <div className="contenu">
        <div className={`bulle${tone}`}>
          {plan ? (
            <>
              <div className="etiquette">Voici ce que je vais fabriquer</div>
              <div>{plan.summary}</div>
              {plan.steps.length > 0 && (
                <ol className="etapes-plan">
                  {plan.steps.map((st) => (
                    <li key={st}>{st}</li>
                  ))}
                </ol>
              )}
            </>
          ) : (
            <div>{m.text}</div>
          )}
          {about && (
            <div className="apropos"><span className="etiquette">Ce que fait l'outil</span>{about}</div>
          )}
          {failures && failures.length > 0 && !children && (
            <ul className="liste-bulle">
              {failures.map((f) => (
                <li key={f}>{f}</li>
              ))}
            </ul>
          )}
          {changes && changes.length > 0 && (
            <div className="apropos">
              <span className="etiquette">Ce qui a été modifié dans votre outil</span>
              <ul className="liste-bulle">
                {changes.map((c) => (
                  <li key={c}>{c}</li>
                ))}
              </ul>
            </div>
          )}
          {fixed && fixed.length > 0 && (
            <div className="apropos">
              <span className="etiquette">Problèmes corrigés</span>
              <ul className="liste-bulle">
                {fixed.map((f) => (
                  <li key={f}>{f}</li>
                ))}
              </ul>
            </div>
          )}
          {questions && !children && (
            <ul className="questions-passees">
              {questions.map((q) => (
                <li key={q.id}>{q.question}</li>
              ))}
            </ul>
          )}
          {report && !children && (
            <div className="resume-controles">
              <Feu status={report.status} /> Contrôles {report.status === 'green' ? 'au vert' : report.status === 'orange' ? "réussis avec des points d'attention" : 'en échec'}
            </div>
          )}
        </div>
        {log && log.length > 0 && <LogSummary log={log} title={m.kind === 'doc' || m.data?.phase === 'doc' ? 'Détail de la rédaction' : undefined} />}
        {children}
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ Avancement des traitements

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  return `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`;
}

function StepIcon({ state }: { state: ProgressStep['state'] }) {
  if (state === 'running') return <span className="rond etape-rond" />;
  if (state === 'done') return <span className="etape-ico ok"><IconCheck size={12} strokeWidth={2.4} /></span>;
  if (state === 'failed') return <span className="etape-ico ko"><IconX size={12} strokeWidth={2.4} /></span>;
  if (state === 'warning') return <span className="etape-ico attention"><IconAlert size={12} strokeWidth={2.2} /></span>;
  return <span className="etape-ico neutre">–</span>;
}

/** Liste des étapes ; `now` (heure serveur) anime l'étape en cours. */
export function StepList({ log, now }: { log: ProgressStep[]; now?: number }) {
  let group: string | undefined;
  return (
    <ol className="journal">
      {log.map((st, i) => {
        const header = st.group && st.group !== group ? st.group : null;
        group = st.group ?? group;
        const elapsed = (st.endedAt ?? now ?? st.startedAt) - st.startedAt;
        const running = st.state === 'running';
        const ratio = running && st.estimateMs ? Math.min(0.95, elapsed / st.estimateMs) : null;
        return (
          <li key={i} className={`etape-journal ${st.state}`}>
            {header && <div className="groupe-journal">{header}</div>}
            <div className="ligne-journal">
              <StepIcon state={st.state} />
              <span className="libelle-journal">{st.label}</span>
              <span className="duree-journal">{running || elapsed >= 1000 ? formatDuration(elapsed) : ''}</span>
            </div>
            {ratio !== null && (
              <div className="estimation">
                <div className="barre-progression"><span style={{ width: `${Math.round(ratio * 100)}%` }} /></div>
                <span className="aide">
                  {elapsed > st.estimateMs! * 1.3 ? "Un peu plus long que d'habitude, l'IA travaille toujours…" : `Habituellement environ ${formatDuration(st.estimateMs!)}`}
                </span>
              </div>
            )}
            {st.details && st.details.length > 0 && (
              <ul className="details-journal">
                {st.details.map((d, j) => (
                  <li key={j}>{d}</li>
                ))}
              </ul>
            )}
          </li>
        );
      })}
    </ol>
  );
}

/** Panneau d'avancement en direct, dans le fil. `offset` = heure serveur − heure locale. */
export function ProgressPanel({ log, offset, fallback, onStop }: { log: ProgressStep[]; offset: number; fallback: string; onStop?: () => void }) {
  const [now, setNow] = useState(() => Date.now() + offset);
  useEffect(() => {
    setNow(Date.now() + offset);
    const t = setInterval(() => setNow(Date.now() + offset), 1000);
    return () => clearInterval(t);
  }, [offset]);
  const stop = onStop && (
    <button type="button" className="btn secondaire petit" onClick={onStop} title="Arrêter le traitement">
      <IconSquare size={12} /> Arrêter
    </button>
  );
  if (!log.length) return <Typing text={fallback} action={stop} />;
  const current = [...log].reverse().find((st) => st.state === 'running') ?? log[log.length - 1];
  const total = now - log[0].startedAt;
  return (
    <div className="msg assistant">
      <span className="avatar"><Logo /></span>
      <div className="contenu">
        <div className="bulle avancement" role="status" aria-live="polite">
          <div className="entete-avancement">
            <span className="points"><i /><i /><i /></span>
            <strong>{current.label}…</strong>
            <span className="espace" />
            <span className="aide">{formatDuration(total)}</span>
            {stop}
          </div>
          <StepList log={log} now={now} />
        </div>
      </div>
    </div>
  );
}

/** Journal replié, attaché au message de résultat. */
export function LogSummary({ log, work = 'fabrication', title }: { log: ProgressStep[]; /** Ce que les essais produisent (« fabrication », « construction »). */ work?: string; title?: string }) {
  const end = Math.max(...log.map((st) => st.endedAt ?? st.startedAt));
  const attempts = new Set(log.map((st) => st.group).filter(Boolean)).size;
  return (
    <details className="carte bloc-bulle journal-replie">
      <summary>
        {title ?? (attempts ? `Détail de la ${work}` : "Détail de l'analyse")} <span className="aide">· {formatDuration(end - log[0].startedAt)}{attempts > 1 ? ` · ${attempts} essais` : ''}</span>
      </summary>
      <StepList log={log} />
    </details>
  );
}

/** Indicateur « la Forge travaille ». */
export function Typing({ text, action }: { text: string; action?: ReactNode }) {
  return (
    <div className="msg assistant">
      <span className="avatar"><Logo /></span>
      <div className="contenu">
        <div className="bulle saisie-en-cours" role="status">
          <span className="points"><i /><i /><i /></span>
          {text}
          {action && <span className="espace" />}
          {action}
        </div>
      </div>
    </div>
  );
}

function sessionLabel(s: ConversationSession, index: number): string {
  const date = formatDate(s.createdAt);
  if (s.version) return `${index === 0 && s.mode !== 'version' ? (s.mode === 'import' ? 'Import' : 'Création') : 'Adaptation'} · version ${s.version} · ${date}`;
  return `Adaptation en cours · ${date}`;
}

/** Conversations précédentes d'un outil, affichées au-dessus de la conversation courante. */
export function History({ sessions, exclude }: { sessions: ConversationSession[]; exclude?: string }) {
  const list = sessions.filter((s) => s.id !== exclude);
  if (!list.length) return null;
  return (
    <div className="historique">
      {list.map((s, i) => (
        <div key={s.id} className="session-passee">
          <div className="separateur-session"><span>{sessionLabel(s, i)}</span></div>
          {s.messages.map((m) => (
            <Message key={m.id} m={m} />
          ))}
          {s.version === null && s.status !== 'published' && (
            <div className="evenement"><span><Link to={`/demande/${s.id}`}>Reprendre cette conversation</Link></span></div>
          )}
        </div>
      ))}
    </div>
  );
}

/** Fait défiler la fenêtre jusqu'au bas du fil quand son contenu change. */
export function useScrollToBottom(dep: unknown) {
  const first = useRef(true);
  useLayoutEffect(() => {
    const behavior: ScrollBehavior = first.current ? 'auto' : 'smooth';
    first.current = false;
    window.scrollTo({ top: document.documentElement.scrollHeight, behavior });
  }, [dep]);
}

export type ClarifyingQuestion = { id: string; question: string; choices: string[]; allowFreeText?: boolean };

/**
 * Questions de l'IA, même présentation pour les applications et les workflows : un choix se met en surbrillance, ou
 * l'on répond avec ses mots ; un fichier d'exemple peut accompagner les réponses (formats `accepted`).
 */
export function QuestionsForm({
  questions,
  accepted = [],
  disabled,
  onSubmit,
}: {
  questions: ClarifyingQuestion[];
  accepted?: string[];
  disabled?: boolean;
  onSubmit: (answers: Record<string, string>, files: File[]) => void;
}) {
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [files, setFiles] = useState<File[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const add = (list: FileList | null) => {
    if (!list) return;
    // Copie avant de vider le champ : la FileList est vidée avec lui, et la mise à jour de l'état peut être différée.
    const picked = Array.from(list).filter((f) => accepted.some((ext) => f.name.toLowerCase().endsWith(ext)));
    setFiles((prev) => [...prev, ...picked].slice(0, 5));
    if (input.current) input.current.value = '';
  };
  return (
    <div className="carte bloc-bulle">
      {questions.map((q) => (
        <div key={q.id} className="question">
          <div className="intitule">{q.question}</div>
          {q.choices.length > 0 && (
            <div className="puces">
              {q.choices.map((c) => (
                <button key={c} type="button" className={`puce ${answers[q.id] === c ? 'choisie' : ''}`} onClick={() => setAnswers({ ...answers, [q.id]: c })}>
                  {c}
                </button>
              ))}
            </div>
          )}
          {q.allowFreeText !== false && (
            <input
              type="text"
              placeholder="Ou répondez avec vos mots…"
              value={q.choices.includes(answers[q.id]) ? '' : (answers[q.id] ?? '')}
              onChange={(e) => setAnswers({ ...answers, [q.id]: e.target.value })}
            />
          )}
        </div>
      ))}
      {files.length > 0 && (
        <div className="pieces">
          {files.map((f, i) => (
            <span key={`${f.name}-${i}`} className="piece">
              <IconFile /> {f.name}
              <button type="button" className="btn lien petit" aria-label={`Retirer ${f.name}`} onClick={() => setFiles(files.filter((_, j) => j !== i))}><IconX size={12} /></button>
            </span>
          ))}
        </div>
      )}
      <div className="actions" style={{ marginTop: 4 }}>
        <button className="btn" disabled={disabled} onClick={() => onSubmit(answers, files)}>Valider mes réponses</button>
        {accepted.length > 0 && (
          <>
            <button type="button" className="btn secondaire" disabled={disabled} onClick={() => input.current?.click()} title={`Formats : ${accepted.join(', ')} · données fictives uniquement`}>
              <IconPaperclip /> Joindre un fichier
            </button>
            <input ref={input} type="file" multiple hidden accept={accepted.join(',')} onChange={(e) => add(e.target.files)} />
          </>
        )}
      </div>
    </div>
  );
}

/**
 * Glisser-déposer de fichiers sur une conversation (même geste partout : création d'application, de workflow, d'agent).
 * À étaler sur le conteneur ; `hover` affiche le voile « Déposez… ». Sans `onFiles`, rien n'est accepté.
 */
export function useFileDrop(onFiles: ((list: FileList) => void) | undefined) {
  const [hover, setHover] = useState(false);
  const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer.types).includes('Files');
  const props = onFiles
    ? {
        onDragOver: (e: DragEvent) => {
          if (!hasFiles(e)) return;
          e.preventDefault();
          setHover(true);
        },
        onDragLeave: (e: DragEvent) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setHover(false);
        },
        onDrop: (e: DragEvent) => {
          if (!hasFiles(e)) return;
          e.preventDefault();
          setHover(false);
          onFiles(e.dataTransfer.files);
        },
      }
    : {};
  return { hover, props };
}

/** Garde les fichiers dont l'extension est acceptée ; `onRefused` reçoit le message à afficher (ou null). */
export function acceptFiles(list: FileList | null, accepted: string[], onRefused: (msg: string | null) => void): File[] {
  if (!list) return [];
  const ok = Array.from(list).filter((f) => accepted.some((ext) => f.name.toLowerCase().endsWith(ext.toLowerCase())));
  onRefused(ok.length < list.length ? `Seuls les fichiers ${accepted.join(', ')} sont acceptés.` : null);
  return ok;
}

export function Composer(p: {
  value: string;
  onChange: (v: string) => void;
  onSend: () => void;
  disabled?: boolean;
  sending?: boolean;
  placeholder: string;
  hint?: ReactNode;
  files?: File[];
  onFiles?: (list: FileList | null) => void;
  onRemoveFile?: (index: number) => void;
  accept?: string;
  minLength?: number;
  /** Envoi possible sans texte (ex. un fichier joint suffit). */
  ready?: boolean;
  multiple?: boolean;
  attachLabel?: string;
  /** Traitement en cours : le bouton d'envoi devient un bouton d'arrêt. */
  onStop?: () => void;
}) {
  const area = useRef<HTMLTextAreaElement>(null);
  const input = useRef<HTMLInputElement>(null);

  // Hauteur ajustée au contenu.
  useEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [p.value]);

  useEffect(() => {
    if (!p.disabled) area.current?.focus();
  }, [p.disabled]);

  const canSend = !p.disabled && !p.sending && (p.ready ?? p.value.trim().length >= (p.minLength ?? 2));
  return (
    <div className="composer">
      <div className={`boite${p.disabled ? ' inactive' : ''}`}>
        {p.files && p.files.length > 0 && (
          <div className="pieces">
            {p.files.map((f, i) => (
              <span key={i} className="piece">
                <IconFile /> {f.name} <span className="aide">{Math.ceil(f.size / 1024)} Ko</span>
                {p.onRemoveFile && (
                  <button type="button" title="Retirer" aria-label={`Retirer ${f.name}`} onClick={() => p.onRemoveFile!(i)}><IconX size={13} /></button>
                )}
              </span>
            ))}
          </div>
        )}
        <textarea
          ref={area}
          rows={1}
          value={p.value}
          disabled={p.disabled}
          placeholder={p.placeholder}
          onChange={(e) => p.onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (canSend) p.onSend();
            }
          }}
        />
        <div className="barre-saisie">
          {p.onFiles && (
            <>
              <button type="button" className="btn icone" title={p.attachLabel ?? "Joindre des fichiers d'exemple"} aria-label={p.attachLabel ?? "Joindre des fichiers d'exemple"} onClick={() => input.current?.click()} disabled={p.disabled}>
                <IconPaperclip />
              </button>
              <input ref={input} type="file" multiple={p.multiple ?? true} hidden accept={p.accept} onChange={(e) => { p.onFiles!(e.target.files); e.target.value = ''; }} />
            </>
          )}
          <span className="aide">{p.hint ?? 'Entrée pour envoyer · Maj+Entrée pour aller à la ligne'}</span>
          <span className="espace" />
          {p.onStop ? (
            <button type="button" className="btn envoyer" title="Arrêter le traitement" aria-label="Arrêter le traitement" onClick={p.onStop}>
              <IconSquare size={14} />
            </button>
          ) : (
            <button type="button" className="btn envoyer" title="Envoyer" aria-label="Envoyer" disabled={!canSend} onClick={p.onSend}>
              {p.sending ? <span className="rond petit" /> : <IconArrowUp />}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
