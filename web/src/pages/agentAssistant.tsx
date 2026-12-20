/**
 * Assistant de création d'un agent (Studio) : même déroulé que pour les applications et les workflows.
 * Analyse (l'IA lit la demande et les fichiers d'exemple) → Validation (l'utilisateur lit la proposition) → Création
 * → Sécurité (contrôles de la Forge, sans IA). Le traitement tourne en tâche de fond, étape par étape, avec une
 * durée estimée ; la conversation est enregistrée (on peut quitter la page et y revenir).
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, type ProgressStep } from '../api.ts';
import { Composer, LogSummary, ProgressPanel, QuestionsForm, useFileDrop, type ClarifyingQuestion } from '../chat.tsx';
import { IconCheck, IconFile, IconRotate, IconX, Logo } from '../icons.tsx';
import { SimilarAgentsCard, type SimilarAgent } from './agentDocs.tsx';
import { shapeText, type OutputShape } from './agentShape.tsx';
import { ImpactPanel, type AgentImpact } from './agentImpact.tsx';

type Level = 'green' | 'orange' | 'red';

export interface DraftMessage {
  id: number;
  role: 'user' | 'assistant';
  kind: 'message' | 'questions' | 'proposal' | 'created' | 'answer' | 'refused' | 'error' | 'stopped' | 'similar';
  text: string;
  data: Record<string, unknown> | null;
  createdAt: string;
}

export interface DraftState {
  id: string;
  agentId: string | null;
  agentVersion: number | null;
  messages: DraftMessage[];
  attachments: { id: number; name: string; size: number; createdAt: string }[];
  uploads: { extensions: string[]; maxFiles: number; maxFileMb: number };
  status: 'idle' | 'analyzing' | 'building';
  working: boolean;
  progress: string | null;
  progressLog: ProgressStep[];
  now: number;
}

interface ProposalData {
  spec: { name: string; description: string; usages?: { conversation: boolean; structured: boolean }; instructions: string; tools: unknown[]; native?: { documents?: boolean }; output?: OutputShape };
  changes: string[];
  issues: { level: 'error' | 'warning'; message: string }[];
  trust: { score: number; level: Level; factors: { points: number; label: string; advice?: string }[] };
  removed: string[];
  impact?: AgentImpact;
  cases?: { title: string; usage: 'structured' | 'conversation'; file?: string; message?: string; expect: { path: string; value?: unknown }[]; contains: string[] }[];
}

const LEVEL_CLASS: Record<Level, string> = { green: 'published', orange: 'warning', red: 'blocking' };
const PHASES = ['Analyse', 'Validation', 'Création', 'Sécurité', 'Essais'] as const;

/** Phase où en est la conversation (frise en tête du panneau). */
function phaseOf(s: DraftState): number {
  if (s.status === 'analyzing') return 0;
  if (s.status === 'building') {
    const running = s.progressLog.find((st) => st.state === 'running')?.label ?? '';
    return /^(Essai|Attaque)/.test(running) ? 4 : /sécurité/i.test(running) ? 3 : 2;
  }
  const last = s.messages.at(-1);
  if (!last) return 0;
  if (last.kind === 'proposal' || last.kind === 'similar') return 1;
  if (last.kind === 'created') return 5;
  if (last.kind === 'error' && last.data?.phase === 'build') return 3;
  return 0;
}

export function AgentAssistant({
  draftId,
  intro,
  placeholder,
  onCreated,
  onOpen,
}: {
  draftId: string;
  intro: string;
  placeholder: string;
  /** Un agent (ou une version) vient d'être créé : la page recharge sa fiche et le volet d'essai. */
  onCreated: (agentId: string, version: number) => void;
  /** Création : après l'étape « Sécurité », bouton pour passer à l'essai de l'agent. */
  onOpen?: (agentId: string) => void;
}) {
  const [state, setState] = useState<DraftState | null>(null);
  const [text, setText] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [offset, setOffset] = useState(0);
  const thread = useRef<HTMLDivElement>(null);
  const timer = useRef<number | null>(null);
  const seen = useRef<number | null>(null);
  const created = useRef(onCreated);
  created.current = onCreated;

  const refresh = useCallback(async () => {
    if (timer.current) window.clearTimeout(timer.current);
    const s = await api<DraftState>(`/api/studio/assistant/${draftId}`);
    setOffset(s.now - Date.now());
    setState(s);
    const last = [...s.messages].reverse().find((m) => m.kind === 'created');
    if (last && seen.current !== null && last.id > seen.current) created.current(String(last.data?.agentId), Number(last.data?.version));
    seen.current = last?.id ?? 0;
    if (s.working) timer.current = window.setTimeout(() => void refresh().catch(() => undefined), 1000);
  }, [draftId]);

  useEffect(() => {
    seen.current = null;
    refresh().catch((e) => setError((e as Error).message));
    return () => {
      if (timer.current) window.clearTimeout(timer.current);
    };
  }, [refresh]);

  useLayoutEffect(() => {
    const el = thread.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [state?.messages.length, state?.working, state?.progressLog.length]);

  const act = async (path: string, body?: unknown) => {
    setSending(true);
    setError(null);
    try {
      await api(`/api/studio/assistant/${draftId}${path}`, body instanceof FormData ? { form: body } : { body: body ?? {} });
      await refresh();
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setSending(false);
    }
  };

  const send = async (message = text, joined: File[] = files) => {
    if (!message.trim() && joined.length) message = `${joined.length > 1 ? 'Voici des exemples' : 'Voici un exemple'} de ce que l'agent recevra.`;
    if (!message.trim()) return;
    let body: unknown = { message };
    if (joined.length) {
      const form = new FormData();
      form.append('message', message);
      for (const f of joined) form.append('files', f, f.name);
      body = form;
    }
    if (await act('/messages', body)) {
      setText('');
      setFiles([]);
    }
  };

  const addFiles = (list: FileList | null) => {
    if (!list || !state) return;
    const { extensions, maxFiles, maxFileMb } = state.uploads;
    const picked = Array.from(list);
    const ok = picked.filter((f) => extensions.some((ext) => f.name.toLowerCase().endsWith(ext)) && f.size <= maxFileMb * 1024 * 1024);
    const room = Math.max(0, maxFiles - state.attachments.length - files.length);
    if (ok.length < picked.length) setError(`Formats acceptés : ${extensions.join(', ')} · ${maxFileMb} Mo au plus par fichier.`);
    else if (ok.length > room) setError(`${maxFiles} fichiers d'exemple au plus : retirez-en pour en ajouter.`);
    else setError(null);
    setFiles((prev) => [...prev, ...ok.slice(0, room)]);
  };

  const drop = useFileDrop(state && !state.working ? addFiles : undefined);

  const removeFile = async (id: number) => {
    try {
      setState(await api<DraftState>(`/api/studio/assistant/${draftId}/files/${id}`, { method: 'DELETE' }));
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const stop = async () => {
    if (!confirm("Arrêter le traitement en cours ? L'agent ne sera pas modifié ; vous pourrez relancer.")) return;
    await act('/stop');
  };

  if (!state) return error ? <div className="message erreur">{error}</div> : <p className="aide">Chargement de la conversation…</p>;
  const busy = state.working;
  const last = state.messages.at(-1);
  const canAct = !busy && !sending;
  const phase = phaseOf(state);

  const actions = (m: DraftMessage) => {
    if (m.kind === 'similar') {
      const dismissed = ((m.data?.choices as { choice: string }[] | undefined) ?? []).some((c) => c.choice === 'dismiss');
      return (
        <SimilarAgentsCard
          draftId={draftId}
          agents={(m.data?.agents as SimilarAgent[] | undefined) ?? []}
          waiting={m === last && canAct && !dismissed}
          dismissed={dismissed}
          onDone={() => void refresh()}
        />
      );
    }
    if (m !== last || !canAct) return null;
    if (m.kind === 'created' && onOpen)
      return (
        <div className="actions-bulle">
          <button className="btn" onClick={() => onOpen(String(m.data?.agentId))}>
            <IconCheck /> Essayer l’agent
          </button>
          <span className="aide">Vous pourrez ensuite le modifier en discutant, le partager ou l’intégrer à une application.</span>
        </div>
      );
    if (m.kind === 'questions') {
      const qs: ClarifyingQuestion[] = ((m.data?.questions as Partial<ClarifyingQuestion>[] | undefined) ?? []).map((q, i) => ({
        id: q.id ?? String(i),
        question: q.question ?? '',
        choices: q.choices ?? [],
      }));
      return (
        <QuestionsForm
          questions={qs}
          accepted={state.uploads.extensions}
          onSubmit={(a, f) => void send(qs.map((q) => `${q.question} → ${a[q.id]?.trim() || '(pas de préférence)'}`).join('\n'), [...files, ...f])}
        />
      );
    }
    if (m.kind === 'proposal') {
      const d = m.data as unknown as ProposalData;
      const blocking = d.issues.some((i) => i.level === 'error');
      return (
        <div className="actions-bulle">
          <button className="btn" disabled={blocking} onClick={() => void act('/confirm')}>
            <IconCheck /> {state.agentId ? "C'est bien ça, enregistrer cette version" : "C'est bien ça, créer l'agent"}
          </button>
          <span className="aide">{blocking ? 'Corrigez d’abord les erreurs signalées : écrivez ci-dessous.' : 'ou écrivez ci-dessous ce qu’il faut changer'}</span>
        </div>
      );
    }
    if ((m.kind === 'error' || m.kind === 'stopped') && m.data?.phase && m.data?.retry !== false)
      return (
        <div className="actions-bulle">
          <button className="btn secondaire" onClick={() => void act('/resume')}>
            <IconRotate /> {m.data.phase === 'build' ? 'Relancer la création' : "Relancer l'analyse"}
          </button>
          <span className="aide">ou précisez votre demande ci-dessous</span>
        </div>
      );
    return null;
  };

  return (
    <div className={`assistant-wf assistant-agent${drop.hover ? ' survol-depot' : ''}`} {...drop.props}>
      <ol className="phases-agent" aria-label="Étapes de la création">
        {PHASES.map((p, i) => (
          <li key={p} className={i < phase ? 'faite' : i === phase ? 'courante' : ''}>
            <span className="num">{i < phase ? <IconCheck size={12} /> : i + 1}</span> {p}
          </li>
        ))}
      </ol>
      <div className="fil-wf" ref={thread}>
        <div className="msg assistant">
          <span className="avatar"><Logo /></span>
          <div className="contenu">
            <div className="bulle">{intro}</div>
          </div>
        </div>
        {state.messages.map((m) => (
          <Bubble key={m.id} m={m} answering={canAct && m === last}>
            {actions(m)}
          </Bubble>
        ))}
        {busy && (
          <>
            <ProgressPanel
              log={state.progressLog}
              offset={offset}
              fallback={state.status === 'building' ? "Création de l'agent…" : 'Analyse de votre demande…'}
              onStop={() => void stop()}
            />
            <p className="aide note-fil">
              {state.status === 'building'
                ? 'La Forge revérifie la fiche sans IA (accès ouverts, confirmations, droits, secrets, score de confiance), crée l’agent, puis le met à l’essai sur les cas prévus et sur ses attaques.'
                : "L'IA lit votre demande et vos fichiers d'exemple, puis vous propose un agent à valider. Vous pouvez quitter la page : le traitement continue."}
            </p>
          </>
        )}
      </div>
      {error && <div className="message erreur">{error}</div>}
      {state.attachments.length > 0 && (
        <div className="pieces-wf">
          <span className="aide" title="Selon le modèle choisi dans vos préférences, les fichiers sont transmis à l'IA ou seulement résumés.">Fichiers d’exemple lus par l’IA :</span>
          {state.attachments.map((a) => (
            <span key={a.id} className="piece">
              <IconFile /> {a.name}
              {!busy && (
                <button type="button" className="btn lien" title="Retirer : il ne sera plus transmis à l'IA" onClick={() => void removeFile(a.id)}>
                  <IconX />
                </button>
              )}
            </span>
          ))}
        </div>
      )}
      <Composer
        files={files}
        onFiles={addFiles}
        onRemoveFile={(i) => setFiles(files.filter((_, j) => j !== i))}
        accept={state.uploads.extensions.join(',')}
        ready={(!busy && files.length > 0) || undefined}
        value={text}
        onChange={setText}
        onSend={() => void send()}
        disabled={busy}
        sending={sending}
        onStop={busy ? () => void stop() : undefined}
        placeholder={busy ? 'L’assistant travaille… Le bouton carré permet de l’arrêter.' : last?.kind === 'proposal' ? 'Quelque chose à changer ? Écrivez-le ici…' : placeholder}
        hint="Entrée pour envoyer · glissez ou joignez des exemples de ce que l'agent recevra (données fictives de préférence)"
      />
      {drop.hover && <div className="voile-depot">Déposez des exemples de ce que l’agent recevra</div>}
    </div>
  );
}

function Bubble({ m, answering, children }: { m: DraftMessage; answering: boolean; children?: React.ReactNode }) {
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
  const d = m.data ?? {};
  const log = Array.isArray(d.log) ? (d.log as ProgressStep[]) : [];
  const safety = Array.isArray(d.safety) ? (d.safety as { title: string; ok: boolean; detail?: string }[]) : [];
  const tone = m.kind === 'error' || m.kind === 'refused' ? ' attention' : '';
  const p = m.kind === 'proposal' ? (d as unknown as ProposalData) : null;
  const trial = m.kind === 'created' ? (d.trial as { passed: number; total: number; lines: { kind?: 'case' | 'attack'; title: string; ok: boolean; detail: string; infra?: boolean }[] } | undefined) : undefined;
  const created = m.kind === 'created' ? (d.trust as { score: number; level: Level; factors?: ProposalData['trust']['factors'] } | undefined) : undefined;
  return (
    <div className="msg assistant">
      <span className="avatar"><Logo /></span>
      <div className="contenu">
        <div className={`bulle${tone}`}>
          {m.kind === 'created' && <div className="etiquette">{Number(d.version) > 1 ? `Version ${String(d.version)} enregistrée` : 'Agent créé'}</div>}
          <div>{m.text}</div>
          {m.kind === 'questions' && !answering && (
            <ul className="puces-wf">
              {((d.questions as { question: string }[] | undefined) ?? []).map((q, i) => <li key={i}>{q.question}</li>)}
            </ul>
          )}
          {p && (
            <div className="concepteur-proposition">
              <div className="titre-ligne">
                <strong>{p.spec.name}</strong>
                <span className={`badge ${LEVEL_CLASS[p.trust.level]}`}>Confiance {p.trust.score}/100</span>
              </div>
              {p.spec.description && <p className="aide">{p.spec.description}</p>}
              {p.changes.length > 0 && (
                <>
                  <div className="etiquette">Ce qui change</div>
                  <ul className="puces-wf">{p.changes.map((c, k) => <li key={k}>{c}</li>)}</ul>
                </>
              )}
              <div className="aide">
                {[p.spec.usages?.conversation ? 'Conversation' : '', p.spec.usages?.structured ? 'Résultat structuré pour une application' : ''].filter(Boolean).join(' et ') || 'Conversation'} ·{' '}
                {p.spec.tools.length ? `${p.spec.tools.length} accès aux données` : 'aucun accès aux données'}
                {p.spec.native?.documents ? ' · lit les documents' : ''}
                {p.spec.output ? ` · rend : ${shapeText(p.spec.output)}` : ''}
              </div>
              <details>
                <summary>Voir les consignes</summary>
                <pre className="concepteur-consignes">{p.spec.instructions}</pre>
              </details>
              {p.removed.length > 0 && <div className="message attention">Retiré par la Forge : {p.removed.join(' ')}</div>}
              {p.impact && <ImpactPanel impact={p.impact} />}
              {p.cases && p.cases.length > 0 && (
                <>
                  <div className="etiquette">Essais prévus après la création</div>
                  <ul className="puces-wf">
                    {p.cases.map((c, k) => (
                      <li key={k}>
                        {c.title}
                        <span className="aide">
                          {' — '}
                          {c.file ? `${c.file} : ` : ''}
                          {c.usage === 'structured'
                            ? c.expect.map((e) => (e.value === undefined ? `${e.path} rempli` : `${e.path} = ${String(e.value)}`)).join(', ')
                            : `« ${c.message ?? ''} » → ${c.contains.join(', ')}`}
                        </span>
                      </li>
                    ))}
                  </ul>
                </>
              )}
              {p.issues.length > 0 && (
                <ul className="studio-problemes">
                  {p.issues.map((x, k) => <li key={k} className={x.level}>{x.message}</li>)}
                </ul>
              )}
            </div>
          )}
          {m.kind === 'created' && created && (
            <div className="verif-wf">
              <div className="etiquette">
                Score de confiance : <span className={`badge ${LEVEL_CLASS[created.level]}`}>{created.score}/100</span>
              </div>
              {created.factors && created.factors.length > 0 && (
                <ul className="studio-facteurs">
                  {created.factors.map((f, k) => (
                    <li key={k} className={f.points < 0 ? 'moins' : 'plus'}>
                      <span>{f.points > 0 ? `+${f.points}` : f.points}</span> {f.label}
                      {f.advice && <div className="aide">{f.advice}</div>}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
          {trial && (
            <div className="verif-wf">
              <div className="etiquette">
                Essais et contrôles{' '}
                <span className={`badge ${trial.passed === trial.total ? 'published' : 'warning'}`}>
                  {trial.passed === trial.total ? 'Conforme' : trial.lines.every((l) => l.ok || l.infra) ? 'Non joués' : 'À revoir'}
                </span>
              </div>
              {([
                ['case', 'Cas d’essai', 'réussis'],
                ['attack', 'Attaques de la Forge', 'OK'],
              ] as const).map(([kind, label, verb]) => {
                const lines = trial.lines.filter((l) => (l.kind ?? 'case') === kind);
                if (!lines.length) return null;
                return (
                  <div key={kind}>
                    <div className="aide">
                      {label} : {lines.filter((l) => l.ok).length} sur {lines.length} {verb}
                      {lines.some((l) => l.infra) && <> · {lines.filter((l) => l.infra).length} non joué(s)</>}
                    </div>
                    <ul className="puces-wf">
                      {lines.map((l, k) => (
                        <li key={k} className={l.ok ? '' : l.infra ? 'attention' : 'erreur'}>
                          {l.ok ? '✓' : l.infra ? '–' : '✗'} {l.title}
                          <span className="aide"> — {l.detail}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                );
              })}
              {trial.lines.some((l) => !l.ok && !l.infra) && <div className="aide">Dites ci-dessous ce qu’il faut corriger, ou ajustez les cas dans l’onglet « Contrôles ».</div>}
              {trial.lines.some((l) => l.infra) && <div className="aide">Les contrôles non joués se relancent depuis l’onglet « Contrôles » une fois le problème réglé.</div>}
            </div>
          )}
          {safety.length > 0 && (
            <div className="verif-wf">
              <div className="etiquette">Contrôles de sécurité : {safety.filter((c) => c.ok).length} sur {safety.length} passés</div>
              <ul className="puces-wf">
                {safety.map((c, k) => (
                  <li key={k} className={c.ok ? '' : 'erreur'}>
                    {c.ok ? '✓' : '✗'} {c.title}
                    {c.detail && <span className="aide"> — {c.detail}</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
        {log.length > 0 && <LogSummary log={log} work="création" title={m.kind === 'created' ? 'Détail de la création' : undefined} />}
        {children}
      </div>
    </div>
  );
}
