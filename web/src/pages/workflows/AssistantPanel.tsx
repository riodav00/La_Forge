/**
 * Assistant IA d'un workflow : une conversation, avec le même déroulé que la fabrication des outils.
 * L'IA analyse la demande (et le journal des exécutions) et propose un scénario ; une fois validé, elle construit le
 * plan, que la Forge contrôle (cohérence, sécurité) et fait corriger, en 3 essais au plus. L'avancement s'affiche
 * étape par étape, avec une durée estimée ; le traitement continue si l'on quitte la page.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, type ProgressStep } from '../../api.ts';
import { useApp } from '../../App.tsx';
import { BackgroundNotice } from '../../activity.tsx';
import { Composer, LogSummary, ProgressPanel, QuestionsForm, useFileDrop, type ClarifyingQuestion } from '../../chat.tsx';
import { IconCheck, IconFile, IconRotate, IconX, Logo } from '../../icons.tsx';

export interface AssistantMessage {
  id: number;
  role: 'user' | 'assistant';
  kind: 'message' | 'scenario' | 'proposal' | 'questions' | 'answer' | 'refused' | 'error' | 'stopped' | 'event';
  text: string;
  data: Record<string, unknown> | null;
  createdAt: string;
}

interface AssistantState {
  messages: AssistantMessage[];
  status: 'idle' | 'analyzing' | 'building';
  working: boolean;
  progress: string | null;
  progressLog: ProgressStep[];
  now: number;
  currentVersion: number;
  /** Fichiers d'exemple joints à la conversation (transmis à l'IA selon la règle des outils). */
  attachments: { id: number; name: string; size: number; createdAt: string }[];
  uploads: { extensions: string[]; maxFiles: number; maxFileMb: number };
}

interface Scenario {
  title: string;
  summary: string;
  steps: string[];
  changes: string[];
  assumptions: string[];
}

interface Issue {
  stepId: string | null;
  severity: 'error' | 'warning';
  message: string;
}

export function AssistantPanel(p: {
  workflowId: string;
  editable: boolean;
  currentVersion: number;
  /** Enregistre les modifications en cours avant d'envoyer un message (l'IA part de la version enregistrée). */
  beforeSend: () => Promise<boolean>;
  /** Une proposition a créé une nouvelle version : l'éditeur la recharge. */
  onVersion: () => void;
  onRestore: (version: number) => void;
  onWorking: (working: boolean) => void;
  onFocusStep: (stepId: string) => void;
  /** Message envoyé depuis un autre panneau (ex. « analyser cette exécution ») ; key change à chaque demande. */
  ask?: { key: number; text: string; diagnose?: boolean } | null;
}) {
  const [state, setState] = useState<AssistantState | null>(null);
  const [text, setText] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [offset, setOffset] = useState(0);
  const thread = useRef<HTMLDivElement>(null);
  const timer = useRef<number | null>(null);
  const { onVersion, onWorking, currentVersion } = p;
  // Référence stable : la fonction du contexte change à chaque rendu de l'application.
  const refreshActivity = useRef(useApp().refreshDrafts);
  refreshActivity.current = useApp().refreshDrafts;
  const wasWorking = useRef<boolean | null>(null);

  const refresh = useCallback(async () => {
    if (timer.current) window.clearTimeout(timer.current);
    const s = await api<AssistantState>(`/api/workflows/${p.workflowId}/assistant`);
    setOffset(s.now - Date.now());
    setState(s);
    onWorking(s.working);
    // Début ou fin d'un traitement : l'indicateur d'activité de l'en-tête suit aussitôt.
    if (wasWorking.current !== null && wasWorking.current !== s.working) refreshActivity.current();
    wasWorking.current = s.working;
    // Une proposition a créé une version que l'éditeur n'a pas encore : il recharge le plan.
    if (!s.working && s.currentVersion > currentVersion) onVersion();
    if (s.working) timer.current = window.setTimeout(() => void refresh().catch(() => undefined), 1000);
  }, [p.workflowId, onVersion, onWorking, currentVersion]);

  useEffect(() => {
    refresh().catch((e) => setError((e as Error).message));
    return () => {
      if (timer.current) window.clearTimeout(timer.current);
    };
  }, [refresh]);

  // Le fil défile jusqu'au dernier message (et suit le journal pendant le traitement).
  useLayoutEffect(() => {
    const el = thread.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [state?.messages.length, state?.working, state?.progressLog.length]);

  const act = async (path: string, body: unknown = {}) => {
    setSending(true);
    setError(null);
    try {
      if (!(await p.beforeSend())) return false;
      await api(`/api/workflows/${p.workflowId}/assistant${path}`, body instanceof FormData ? { form: body } : { body });
      await refresh();
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setSending(false);
    }
  };

  const send = async (message = text, joined: File[] = files, diagnose = false) => {
    if (!message.trim()) return;
    let body: unknown = diagnose ? { message, diagnose } : { message };
    if (joined.length) {
      const form = new FormData();
      form.append('message', message);
      for (const f of joined) form.append('files', f, f.name);
      body = form;
    }
    if (await act('', body)) {
      setText('');
      setFiles([]);
    }
  };

  /** Réponses aux questions de l'assistant : envoyées comme un message (« question → réponse »), avec les fichiers joints. */
  const answer = (questions: ClarifyingQuestion[], answers: Record<string, string>, joined: File[]) =>
    void send(questions.map((q) => `${q.question} → ${answers[q.id]?.trim() || '(pas de préférence)'}`).join('\n'), [...files, ...joined]);

  /** Mêmes règles que pour les outils : formats, nombre (pièces déjà jointes comprises) et taille. */
  const addFiles = (list: FileList | null) => {
    if (!list || !state) return;
    const { extensions, maxFiles, maxFileMb } = state.uploads;
    const picked = Array.from(list);
    const ok = picked.filter((f) => extensions.some((ext) => f.name.toLowerCase().endsWith(ext)) && f.size <= maxFileMb * 1024 * 1024);
    const room = Math.max(0, maxFiles - state.attachments.length - files.length);
    if (ok.length < picked.length) setError(`Formats acceptés : ${extensions.join(', ')} · ${maxFileMb} Mo au plus par fichier.`);
    else if (ok.length > room) setError(`${maxFiles} pièces jointes au plus pour ce workflow : retirez-en pour en ajouter.`);
    else setError(null);
    setFiles((prev) => [...prev, ...ok.slice(0, room)]);
  };

  const drop = useFileDrop(p.editable && state && !state.working ? addFiles : undefined);

  const removeAttachment = async (id: number) => {
    try {
      setState({ ...(await api<AssistantState>(`/api/workflows/${p.workflowId}/attachments/${id}`, { method: 'DELETE' })), currentVersion: state!.currentVersion });
    } catch (e) {
      setError((e as Error).message);
    }
  };

  // Demande venue d'un autre panneau : envoyée une fois.
  const asked = useRef<number | null>(null);
  useEffect(() => {
    if (!p.ask || asked.current === p.ask.key || !state || state.working) return;
    asked.current = p.ask.key;
    void send(p.ask.text, [], Boolean(p.ask.diagnose));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.ask, state]);


  const stop = async () => {
    if (!confirm('Arrêter le traitement en cours ? Le workflow ne sera pas modifié ; vous pourrez le relancer.')) return;
    await api(`/api/workflows/${p.workflowId}/assistant/stop`, { method: 'POST' }).catch(() => undefined);
    await refresh().catch(() => undefined);
  };

  if (!state) return <p className="aide">Chargement de la conversation…</p>;
  const busy = state.working;
  const lastProposal = [...state.messages].reverse().find((m) => m.kind === 'proposal' && m.data?.changed);
  const last = [...state.messages].reverse().find((m) => m.kind !== 'event');
  const canAct = p.editable && !busy && !sending;

  const actions = (m: AssistantMessage) => {
    if (m !== last || !canAct) return null;
    if (m.kind === 'questions') {
      const questions = questionsOf(m);
      return questions.length ? (
        <QuestionsForm questions={questions} accepted={state.uploads.extensions} onSubmit={(a, f) => answer(questions, a, f)} />
      ) : null;
    }
    if (m.kind === 'scenario')
      return (
        <div className="actions-bulle">
          <button className="btn" onClick={() => void act('/confirm')}><IconCheck /> C'est bien ça, construire le workflow</button>
          <span className="aide">ou écrivez ci-dessous ce qu'il faut changer</span>
        </div>
      );
    if (m.kind === 'answer' && typeof m.data?.fix === 'string')
      return (
        <div className="actions-bulle">
          <button className="btn" onClick={() => void send(`Applique la correction proposée : ${m.data!.fix as string}`)}>Appliquer cette correction</button>
          <span className="aide">l’assistant vous montrera d’abord ce qu’il va changer</span>
        </div>
      );
    if ((m.kind === 'error' || m.kind === 'stopped') && m.data?.phase && m.data?.retry !== false)
      return (
        <div className="actions-bulle">
          <button className="btn secondaire" onClick={() => void act('/resume')}>
            <IconRotate /> {m.data.phase === 'build' ? 'Relancer la construction' : "Relancer l'analyse"}
          </button>
          <span className="aide">ou précisez votre demande ci-dessous</span>
        </div>
      );
    return null;
  };

  return (
    <div className={`assistant-wf${drop.hover ? ' survol-depot' : ''}`} {...drop.props}>
      {drop.hover && <div className="voile-depot">Déposez vos pièces jointes</div>}
      <div className="fil-wf" ref={thread}>
        {state.messages.length === 0 && (
          <div className="accueil-assistant">
            <p>
              Décrivez ce que le workflow doit faire, avec vos mots : d’où viennent les fichiers ou les données, ce qu’il faut
              calculer, ce qu’il faut produire et où le déposer.
            </p>
            <p className="aide">
              L’IA vous propose d’abord un scénario à valider, puis construit les cartes ; la Forge les contrôle (cohérence et
              sécurité). Elle lit aussi le journal des exécutions pour repérer les erreurs. Rien ne s’exécute sans vous.
            </p>
          </div>
        )}
        {state.messages.map((m) => (
          <Bubble
            key={m.id}
            m={m}
            undo={
              p.editable && !busy && m === lastProposal && m.data?.version === p.currentVersion && typeof m.data?.previousVersion === 'number'
                ? () => p.onRestore(m.data!.previousVersion as number)
                : undefined
            }
            answering={canAct && m === last}
            onFocusStep={p.onFocusStep}
          >
            {actions(m)}
          </Bubble>
        ))}
        {busy && (
          <>
            <ProgressPanel
              log={state.progressLog}
              offset={offset}
              fallback={state.status === 'building' ? 'Construction du workflow…' : 'Analyse de votre demande…'}
            />
            <BackgroundNotice workflow />
            <p className="aide note-fil">
              {state.status === 'building'
                ? "L'IA écrit les cartes ; la Forge contrôle leur cohérence et leur sécurité, et les fait corriger automatiquement si besoin (3 essais au maximum)."
                : "L'IA lit votre demande, le workflow actuel et le journal de ses dernières exécutions, puis vous propose un scénario à valider."}
            </p>
          </>
        )}
      </div>
      {error && <div className="message erreur">{error}</div>}
      {state.attachments.length > 0 && (
        <div className="pieces-wf">
          <span className="aide" title="Selon le modèle choisi dans vos préférences, les fichiers sont transmis à l'IA ou seulement résumés (structure et quelques lignes).">
            Pièces jointes lues par l’IA :
          </span>
          {state.attachments.map((a) => (
            <span key={a.id} className="piece">
              <IconFile /> {a.name}
              {p.editable && !busy && (
                <button type="button" className="btn lien" title="Retirer : elle ne sera plus transmise à l'IA" onClick={() => void removeAttachment(a.id)}>
                  <IconX />
                </button>
              )}
            </span>
          ))}
        </div>
      )}
      {p.editable && (
        <Composer
          files={files}
          onFiles={addFiles}
          onRemoveFile={(i) => setFiles(files.filter((_, j) => j !== i))}
          accept={state.uploads.extensions.join(',')}
          value={text}
          onChange={setText}
          onSend={() => void send()}
          disabled={busy}
          sending={sending}
          onStop={busy ? () => void stop() : undefined}
          placeholder={
            busy
              ? 'L’assistant travaille… Le bouton carré permet de l’arrêter.'
              : last?.kind === 'scenario'
                ? 'Quelque chose à changer dans le scénario ? Écrivez-le ici…'
                : state.messages.length
                  ? 'Demandez une modification, ou posez une question…'
                  : 'Ex. : chaque mois, prendre les CSV de ventes, faire le total par client dans un Excel, puis archiver les CSV.'
          }
          hint="Entrée pour envoyer · trombone : fichiers d'exemple (données fictives de préférence)"
        />
      )}
    </div>
  );
}

function questionsOf(m: AssistantMessage): ClarifyingQuestion[] {
  const list = (m.data?.questions as { question: string; choices?: string[] }[] | undefined) ?? [];
  return list.map((q, i) => ({ id: String(i), question: q.question, choices: q.choices ?? [] }));
}

function Bubble({
  m,
  undo,
  answering,
  onFocusStep,
  children,
}: {
  m: AssistantMessage;
  undo?: () => void;
  /** Les questions s'affichent dans le formulaire de réponse (enfants) plutôt que dans la bulle. */
  answering?: boolean;
  onFocusStep: (id: string) => void;
  children?: React.ReactNode;
}) {
  if (m.kind === 'event')
    return (
      <div className="evenement">
        <span>{m.text}</span>
      </div>
    );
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
  const tone = m.kind === 'error' || m.kind === 'refused' ? ' attention' : '';
  const list = (k: string) => (Array.isArray(d[k]) ? (d[k] as string[]) : []);
  const issues = (Array.isArray(d.issues) ? d.issues : []) as (Issue | string)[];
  const errors = Number(d.errors ?? 0);
  const scenario = m.kind === 'scenario' ? (d.scenario as Scenario | undefined) : undefined;
  const safety = Array.isArray(d.safety) ? (d.safety as { title: string; ok: boolean }[]) : [];
  const log = Array.isArray(d.log) ? (d.log as ProgressStep[]) : [];
  const changes = scenario?.changes ?? list('changes');
  const assumptions = scenario?.assumptions ?? list('assumptions');
  return (
    <div className="msg assistant">
      <span className="avatar"><Logo /></span>
      <div className="contenu">
        <div className={`bulle${tone}`}>
          {m.kind === 'proposal' && <div className="etiquette">{d.changed ? `Version ${d.version} construite` : 'Workflow inchangé'}</div>}
          <div>{m.text}</div>
          {typeof d.diagnosis === 'string' && (
            <div className="apropos">
              <span className="etiquette">Diagnostic de la dernière exécution</span>
              {d.diagnosis}
            </div>
          )}
          {typeof d.fix === 'string' && (
            <div className="apropos">
              <span className="etiquette">Correction proposée (rien n’est modifié)</span>
              {d.fix}
            </div>
          )}
          {scenario && (
            <>
              <div className="etiquette">Voici ce que je vais construire{scenario.title ? ` : ${scenario.title}` : ''}</div>
              {scenario.summary && <div>{scenario.summary}</div>}
              <ol className="etapes-plan">
                {scenario.steps.map((st, i) => (
                  <li key={i}>{st}</li>
                ))}
              </ol>
              {typeof (d.skill as { name?: unknown } | undefined)?.name === 'string' && (
                <div className="aide">Savoir-faire appliqué : « {(d.skill as { name: string }).name} »</div>
              )}
            </>
          )}
          {changes.length > 0 && (
            <>
              <div className="etiquette">Ce qui change</div>
              <ul className="puces-wf">{changes.map((c, i) => <li key={i}>{c}</li>)}</ul>
            </>
          )}
          {assumptions.length > 0 && (
            <>
              <div className="etiquette">Hypothèses, à vérifier</div>
              <ul className="puces-wf">{assumptions.map((c, i) => <li key={i}>{c}</li>)}</ul>
            </>
          )}
          {m.kind === 'questions' && !answering && (
            <ul className="puces-wf">
              {questionsOf(m).map((q) => (
                <li key={q.id}>{q.question}</li>
              ))}
            </ul>
          )}
          {m.kind === 'proposal' && safety.length > 0 && (
            <div className="resume-controles">
              <IconCheck /> Contrôles de sécurité : {safety.filter((c) => c.ok).length} sur {safety.length} passés
              {Number(d.corrections) > 0 && <span className="aide"> · corrigé automatiquement {String(d.corrections)} fois</span>}
            </div>
          )}
          {issues.length > 0 && (
            <div className="verif-wf">
              <div className="etiquette">{m.kind === 'proposal' ? (errors ? `${errors} erreur(s) à corriger dans les cartes` : 'Points à vérifier') : 'Problèmes relevés au dernier essai'}</div>
              <ul className="puces-wf">
                {issues.map((i, k) =>
                  typeof i === 'string' ? (
                    <li key={k}>{i}</li>
                  ) : (
                    <li key={k} className={i.severity === 'error' ? 'erreur' : ''}>
                      {i.stepId ? <button type="button" className="btn lien" onClick={() => onFocusStep(i.stepId!)}>{i.stepId}</button> : null}
                      {i.stepId ? ' : ' : ''}
                      {i.message}
                    </li>
                  ),
                )}
              </ul>
            </div>
          )}
        </div>
        {log.length > 0 && <LogSummary log={log} work="construction" />}
        {undo && (
          <div className="actions-bulle">
            <button type="button" className="btn lien" onClick={undo}>Annuler cette modification (revenir à la version {String(d.previousVersion)})</button>
          </div>
        )}
        {children}
      </div>
    </div>
  );
}
