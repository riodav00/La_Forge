import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, type ConversationSession, type SessionView } from '../api.ts';
import { useApp } from '../App.tsx';
import { DataTable, DetailedReport, ErrorMsg, Feu, SimpleReport, Spinner, ToolFrame } from '../components.tsx';
import { addError, TrialErrors, type ReportedError } from '../toolErrors.tsx';
import { JournalCount, JournalStore, SessionJournal } from '../journal.tsx';
import { acceptFiles, Composer, History, Message, ProgressPanel, QuestionsForm, useFileDrop, useScrollToBottom } from '../chat.tsx';
import { BackgroundNotice } from '../activity.tsx';
import { PdfLink, SecurityReportCard, type SecurityReport } from '../securityReport.tsx';
import { EvaluationCard, RetroCard, RetroOffer, type AiEstimate, type Evaluation, type Feature, type FunctionalAnalysis } from '../importAssess.tsx';
import { DocRetry, DocReview, Markdown } from '../documentation.tsx';
import { SimilarCard, type SimilarTool } from '../similar.tsx';
import { CardIcon, IconCheck, IconLock, IconPaperclip, IconPencil, IconRotate, IconWrench } from '../icons.tsx';

const BUSY = ['analyzing', 'generating'];
const CAN_WRITE = ['plan', 'questions', 'refused', 'failed', 'error', 'ready', 'nonconforming', 'stopped', 'answered', 'similar'];

function placeholderFor(s: SessionView): string {
  switch (s.status) {
    case 'ready':
      return 'Posez une question sur cet outil ou décrivez une modification…';
    case 'answered':
      return 'Posez une autre question, ou décrivez une modification à apporter…';
    case 'stopped':
      return 'Précisez ou corrigez votre demande…';
    case 'nonconforming':
      if (s.mode === 'import' && s.messages.at(-1)?.kind === 'retro') return "Une erreur ou un oubli dans l'analyse ? Écrivez-le ici…";
      return 'Ou décrivez vous-même la correction souhaitée…';
    case 'plan':
      return 'Quelque chose à corriger ou à préciser ? Écrivez-le ici…';
    case 'similar':
      return 'Aucun ne convient ? Vous pouvez aussi préciser votre besoin ici : la demande reprendra…';
    case 'questions':
      return 'Répondez ci-dessus, ou précisez votre besoin ici…';
    case 'refused':
    case 'failed':
    case 'error':
      return 'Reformulez ou précisez votre demande…';
    case 'published':
      return s.mode === 'doc' ? 'Documentation enregistrée.' : 'Outil publié : adaptez-le depuis sa page pour créer une nouvelle version.';
    case 'doc_review':
      return "Pour modifier l'outil lui-même (et non sa documentation), décrivez la modification ici…";
    case 'abandoned':
      return 'Demande abandonnée.';
    default:
      return 'La Forge travaille… Le bouton carré permet de l\'arrêter.';
  }
}

export function SessionPage() {
  const { id } = useParams();
  const { user, advanced, refreshDrafts } = useApp();
  const navigate = useNavigate();
  const [s, setS] = useState<SessionView | null>(null);
  const [history, setHistory] = useState<ConversationSession[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [offset, setOffset] = useState(0);

  const load = useCallback(() => {
    api<SessionView>(`/api/sessions/${id}`).then((v) => {
      setOffset(v.now - Date.now());
      setS(v);
    }, (e) => setError(e.message));
  }, [id]);

  useEffect(load, [load, advanced]);
  useEffect(() => {
    if (!s || !BUSY.includes(s.status)) return;
    const t = setTimeout(load, 1200);
    return () => clearTimeout(t);
  }, [s, load]);

  // Adaptation d'un outil : on affiche les conversations des versions précédentes.
  const baseToolId = s?.mode === 'version' ? s.baseToolId : null;
  useEffect(() => {
    if (!baseToolId) return;
    api<{ sessions: ConversationSession[] }>(`/api/tools/${baseToolId}/conversation`).then((r) => setHistory(r.sessions), () => setHistory([]));
  }, [baseToolId]);

  useScrollToBottom(`${s?.messages.length ?? 0}-${s?.status}-${history.length}-${s?.progressLog.length ?? 0}`);

  const act = async (path: string, body?: unknown) => {
    setError(null);
    try {
      await api(`/api/sessions/${id}/${path}`, { method: 'POST', body: body ?? {} });
      load();
      refreshDrafts();
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    }
  };

  /** Réponses aux questions ; avec des fichiers d'exemple, envoyées en formulaire (ils rejoignent la demande). */
  const answer = async (answers: Record<string, string>, files: File[]) => {
    if (!files.length) return act('answers', { answers });
    setError(null);
    try {
      const form = new FormData();
      form.append('answers', JSON.stringify(answers));
      for (const f of files) form.append('files', f, f.name);
      await api(`/api/sessions/${id}/answers`, { form });
      load();
      refreshDrafts();
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    }
  };

  /** Filet de bascule : la demande part directement à l'assistant des workflows. */
  const toWorkflow = async () => {
    setError(null);
    try {
      const r = await api<{ id: string }>(`/api/sessions/${id}/to-workflow`, { method: 'POST', body: {} });
      navigate(`/workflows/${r.id}`);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const stop = () => {
    if (confirm("Arrêter le traitement en cours ? Vous pourrez le relancer ou préciser votre demande.")) act('stop');
  };

  // Fichiers d'exemple joints à un message, à tout moment de la conversation (comme au premier message).
  const accepted = s?.mode === 'new' || s?.mode === 'version' || s?.mode === 'duplicate' ? (s.card.acceptedFiles ?? []) : [];
  const addFiles = accepted.length ? (list: FileList | null) => setFiles((prev) => [...prev, ...acceptFiles(list, accepted, setError)].slice(0, 5)) : undefined;
  const drop = useFileDrop(addFiles);

  const send = async () => {
    setSending(true);
    if (!files.length) {
      if (await act('message', { message: draft })) setDraft('');
    } else {
      setError(null);
      try {
        const form = new FormData();
        form.append('message', draft);
        for (const f of files) form.append('files', f, f.name);
        await api(`/api/sessions/${id}/message`, { form });
        setDraft('');
        setFiles([]);
        load();
        refreshDrafts();
      } catch (e) {
        setError((e as Error).message);
      }
    }
    setSending(false);
  };

  if (!s) return error ? <ErrorMsg error={error} /> : <Spinner text="Chargement…" />;
  const showDetail = advanced || user.role === 'admin';
  // Message qui porte les actions en cours (confirmer, publier, relancer…) : le dernier, en sautant les questions
  // posées entre-temps et leurs réponses, qui ne changent rien à la demande.
  const last = (() => {
    let i = s.messages.length - 1;
    // Publication annulée (retour à l'essai) : les échanges sur la documentation ne portent plus d'action.
    const docExchange = (m: (typeof s.messages)[number]) =>
      s.status === 'ready' && (m.kind === 'doc' || m.data?.intent === 'doc' || m.data?.intent === 'publish' || ((m.kind === 'stopped' || m.kind === 'error') && m.data?.phase === 'doc'));
    while (i >= 0 && (s.messages[i].kind === 'answer' || docExchange(s.messages[i]))) i -= s.messages[i].kind === 'answer' && s.messages[i - 1]?.role === 'user' ? 2 : 1;
    return s.messages[i];
  })();
  const busy = BUSY.includes(s.status);
  const active = (kind: string) => !busy && last?.kind === kind;
  // Dernière demande sur un outil importé : correction, analyse, évaluation ou reconstruction en cours.
  const lastUser = [...s.messages].reverse().find((m) => m.role === 'user')?.data;
  const intent = s.mode !== 'import' ? null : lastUser?.fix === true ? 'fix' : (lastUser?.intent as string | undefined) ?? null;
  const fixing = intent === 'fix';
  const assessing = intent === 'retro' || intent === 'evaluate';
  // Rédaction de la documentation (publication, ou version déjà publiée).
  const documenting = s.mode === 'doc' || lastUser?.intent === 'doc';

  return (
    <div className={`chat${drop.hover ? ' survol-depot' : ''}`} {...drop.props}>
      <div className="chat-entete">
        <CardIcon id={s.card.id} icon={s.card.icon} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <h1>{s.mode === 'doc' ? "Documentation de l'outil" : s.plan?.toolName ?? (s.mode === 'version' ? 'Adapter mon outil' : s.mode === 'import' ? 'Importer une application' : s.card.title)}</h1>
          <div className="aide">
            {s.mode === 'doc' ? s.description : s.mode === 'version' ? 'Nouvelle version d\'un outil' : s.mode === 'duplicate' ? 'Copie adaptée d\'un outil' : s.mode === 'import' ? 'Import d\'une application existante' : s.card.title}
            {s.iterating && s.mode !== 'import' && ' · modification de la version d\'essai'}
          </div>
        </div>
        {!['published', 'abandoned'].includes(s.status) && !busy && (
          <button className="btn secondaire petit" onClick={async () => { if (confirm('Abandonner cette demande ?') && (await act('abandon'))) navigate('/'); }}>Abandonner</button>
        )}
        {(s.mode === 'version' || s.mode === 'doc') && s.baseToolId && <Link className="btn secondaire petit" to={`/outils/${s.baseToolId}`}>Voir l'outil</Link>}
      </div>

      <div className="fil">
        <History sessions={history} exclude={s.id} />
        {history.length > 0 && <div className="separateur-session courant"><span>Conversation en cours</span></div>}

        {s.messages.map((m) => {
          const isLast = m === last;
          let extra = null;
          if (isLast && m.kind === 'questions' && active('questions') && s.questions) extra = <QuestionsForm questions={s.questions} accepted={s.card.acceptedFiles} onSubmit={answer} />;
          else if (isLast && m.kind === 'plan' && active('plan'))
            extra = (
              <>
                {s.plan?.workflow && s.mode === 'new' && (
                  <div className="message attention">
                    <strong>Un workflow conviendrait peut-être mieux.</strong> {s.plan.workflow}{' '}
                    <button type="button" className="btn secondaire petit" onClick={toWorkflow}>Créer un workflow à la place</button>
                    <span className="aide"> Votre demande, vos réponses et vos fichiers lui sont envoyés directement ; cette demande d'application reste dans vos brouillons.</span>
                  </div>
                )}
                <div className="actions-bulle">
                  <button className="btn" onClick={() => act('confirm')}><IconCheck /> C'est bien ça, fabriquer l'outil</button>
                  <span className="aide">ou écrivez ci-dessous ce qu'il faut changer</span>
                </div>
              </>
            );
          else if (m.kind === 'similar' && Array.isArray(m.data?.tools))
            extra = (
              <SimilarCard
                sessionId={s.id}
                tools={m.data.tools as SimilarTool[]}
                choices={(m.data.choices as { choice: 'dismiss'; toolId?: string }[]) ?? []}
                waiting={s.status === 'similar'}
                onResume={load}
              />
            );
          else if (isLast && m.kind === 'result' && s.status === 'ready')
            extra = <ReadyStep s={s} onAskFix={(message) => act('message', { message })} onPublishRequested={() => { load(); refreshDrafts(); }} />;
          else if (m.kind === 'doc' && isLast && s.status === 'doc_review') extra = <DocReview s={s} act={act} />;
          else if (m.kind === 'doc' && typeof m.data?.markdown === 'string')
            extra = (
              <details className="carte bloc-bulle">
                <summary>Documentation proposée ({Number(m.data.words ?? 0).toLocaleString('fr-FR')} mots)</summary>
                <Markdown text={m.data.markdown} />
              </details>
            );
          else if (isLast && (m.kind === 'stopped' || m.kind === 'error') && m.data?.phase === 'doc' && (s.status === 'stopped' || s.status === 'error'))
            extra = <DocRetry s={s} act={act} canRetry={s.status === 'stopped' || m.data?.retry === true} budget={m.data?.cause === 'budget'} />;
          else if (isLast && m.kind === 'error' && s.status === 'error' && m.data?.cause === 'budget')
            extra = (
              <div className="actions-bulle">
                <Link className="btn secondaire" to="/tableau-de-bord">Voir ma consommation</Link>
              </div>
            );
          else if (isLast && m.kind === 'error' && s.status === 'error' && m.data?.retry === true && m.data?.phase)
            extra = (
              <div className="actions-bulle">
                <button className="btn secondaire" onClick={() => act('resume')}><IconRotate /> Relancer</button>
                <span className="aide">ou modifiez votre demande ci-dessous</span>
              </div>
            );
          else if (isLast && m.kind === 'stopped' && s.status === 'stopped')
            extra = (
              <div className="actions-bulle">
                <button className="btn secondaire" onClick={() => act('resume')}>
                  <IconRotate />{' '}
                  {m.data?.phase === 'import-fix'
                    ? 'Relancer la correction'
                    : m.data?.phase === 'evaluate'
                      ? "Relancer l'évaluation"
                      : m.data?.phase === 'generate'
                        ? 'Relancer la fabrication'
                        : "Relancer l'analyse"}
                </button>
                <span className="aide">ou écrivez ci-dessous ce qu'il faut préciser</span>
              </div>
            );
          else if (isLast && m.kind === 'import-report' && active('import-report')) {
            const security = m.data?.security as SecurityReport | undefined;
            extra = (
              <>
                {security ? (
                  <div className="carte bloc-bulle"><SecurityReportCard report={security} sessionId={s.id} /></div>
                ) : (
                  s.report && <div className="carte bloc-bulle"><SimpleReport report={s.report} /></div>
                )}
                {m.data?.canAnalyze === true && <RetroOffer estimate={(m.data.retroEstimate as AiEstimate | null) ?? null} onStart={() => act('retro')} />}
                {m.data?.canFix !== false && !m.data?.canAnalyze && !(security?.verdict === 'ai') && (
                  <div className="actions-bulle">
                    <button className="btn" onClick={() => act('fix')}>
                      <IconWrench /> {security?.verdict === 'auto' ? 'Corriger (sans IA)' : security ? 'Lancer la correction' : 'Corriger automatiquement'}
                    </button>
                    <span className="aide">ou décrivez ci-dessous la correction que vous souhaitez</span>
                  </div>
                )}
              </>
            );
          } else if (m.kind === 'retro' && m.data?.analysis)
            extra = (
              <div className="carte bloc-bulle">
                <RetroCard
                  analysis={m.data.analysis as FunctionalAnalysis}
                  sessionId={s.id}
                  active={isLast && active('retro') && s.status === 'nonconforming'}
                  evaluateEstimate={(m.data.evaluateEstimate as AiEstimate | null) ?? null}
                  onAnswer={(answers, remark) => act('retro/answers', { answers, remark })}
                  onValidate={() => act('retro/validate')}
                />
              </div>
            );
          else if (m.kind === 'evaluation' && m.data?.evaluation)
            extra = (
              <div className="carte bloc-bulle">
                <EvaluationCard
                  evaluation={m.data.evaluation as Evaluation}
                  features={(m.data.features as Feature[]) ?? []}
                  estimates={(m.data.estimates as { fix: AiEstimate | null; redesign: AiEstimate | null }) ?? { fix: null, redesign: null }}
                  sessionId={s.id}
                  active={isLast && active('evaluation') && s.status === 'nonconforming'}
                  onFix={() => act('fix')}
                  onRedesign={(keep) => act('redesign', { keep })}
                />
              </div>
            );
          else if (m.kind === 'import-report' && m.data?.security)
            extra = (
              <div className="actions-bulle">
                <PdfLink sessionId={s.id} />
              </div>
            );
          else if (isLast && m.kind === 'failed' && s.report && !busy)
            extra = <div className="carte bloc-bulle"><SimpleReport report={s.report} /></div>;
          return (
            <Message key={m.id} m={m}>
              {extra}
            </Message>
          );
        })}

        {busy && <ProgressPanel log={s.progressLog} offset={offset} fallback={s.progress ?? 'Traitement en cours…'} onStop={stop} />}
        {busy && <BackgroundNotice />}
        {busy && s.status === 'generating' && s.mode === 'import' && s.attempts.length === 0 && (
          <p className="aide note-fil">
            La Forge analyse votre outil et le soumet aux mêmes contrôles que les outils qu'elle fabrique : analyse du code, puis essai dans un
            navigateur isolé, sans réseau. Votre code n'est pas modifié à cette étape.
          </p>
        )}
        {busy && s.status === 'generating' && assessing && (
          <p className="aide note-fil">
            {intent === 'retro'
              ? "L'IA décrit ce que fait votre outil, sans le modifier. Vous pourrez corriger cette analyse et répondre à ses questions avant de la valider."
              : "L'IA évalue votre outil à partir de l'analyse validée, sans relire son code. La Forge en tire un indice de confiance et une recommandation ; rien ne sera lancé sans votre accord."}
          </p>
        )}
        {busy && s.status === 'generating' && fixing && (
          <p className="aide note-fil">
            La Forge corrige d'abord votre outil seule, sans IA, aux seuls endroits concernés. S'il reste des problèmes, elle envoie à l'IA uniquement
            les morceaux de code en cause, jamais le fichier entier. Tous les contrôles sont relancés après chaque étape.
          </p>
        )}
        {busy && s.status === 'generating' && documenting && (
          <p className="aide note-fil">
            L'IA rédige la documentation à partir du code de l'outil et de ses accès déclarés, jamais de vos fichiers ni de vos données. Rien n'est publié
            avant votre relecture : vous pourrez la retoucher ou demander une modification.
          </p>
        )}
        {busy && s.status === 'generating' && !(s.mode === 'import' && s.attempts.length === 0) && !fixing && !assessing && !documenting && (
          <p className="aide note-fil">
            La Forge fabrique l'outil, vérifie qu'il respecte les règles de sécurité puis l'essaie dans un navigateur isolé. En cas de problème, elle le
            corrige automatiquement (3 essais au maximum). Si c'est trop long ou si vous voulez préciser votre demande, arrêtez-le.
          </p>
        )}
        {showDetail && s.errorDetail && ['failed', 'error'].includes(s.status) && (
          <details className="carte">
            <summary>Détail technique de l'erreur</summary>
            <pre className="code">{s.errorDetail}</pre>
          </details>
        )}

        {(s.profiles.length > 0 || (showDetail && (s.reportDetail || s.code))) && (
          <div className="details-fil">
            {s.profiles.length > 0 && <ProfilePanel s={s} />}
            {showDetail && s.reportDetail && (
              <details className="carte">
                <summary>Détail technique des contrôles (dernier essai)</summary>
                <p className="aide">
                  Politique v{s.reportDetail.policyVersion} · Liste blanche v{s.reportDetail.depsVersion} · Essais :{' '}
                  {s.attempts.map((a, i) => (
                    <span key={i}>{i > 0 && ' · '}n°{a.attempt} <Feu status={a.status === 'red' ? 'red' : a.status === 'orange' ? 'orange' : 'green'} /></span>
                  ))}
                </p>
                <DetailedReport report={s.reportDetail} />
                {s.manifest && <pre className="code">{JSON.stringify(s.manifest, null, 2)}</pre>}
              </details>
            )}
            {showDetail && s.code && (
              <details className="carte">
                <summary>{s.mode === 'import' && s.attempts.length <= 1 ? "Code de l'application importée" : "Code produit par l'IA"} (avant ajout des bibliothèques et de la politique de sécurité)</summary>
                <pre className="code">{s.code}</pre>
              </details>
            )}
          </div>
        )}
      </div>

      <ErrorMsg error={error} />
      <Composer
        value={draft}
        onChange={setDraft}
        onSend={send}
        sending={sending}
        disabled={!(s.canWrite ?? CAN_WRITE.includes(s.status))}
        placeholder={placeholderFor(s)}
        onStop={busy ? stop : undefined}
        files={addFiles ? files : undefined}
        onFiles={addFiles}
        onRemoveFile={(i) => setFiles(files.filter((_, j) => j !== i))}
        accept={accepted.join(',')}
        ready={files.length > 0 || undefined}
        hint={files.length ? 'Les fichiers rejoignent ceux de la demande · Entrée pour envoyer' : s.status === 'ready' ? 'Une question reçoit une réponse sans rien changer ; une modification est appliquée à la version d\'essai, puis contrôlée à nouveau.' : s.status === 'answered' ? 'Une question reçoit une réponse sans rien changer ; une modification lance la fabrication d\'une nouvelle version.' : undefined}
      />
      {drop.hover && <div className="voile-depot">Déposez vos fichiers d'exemple</div>}
    </div>
  );
}

function ReadyStep({ s, onAskFix, onPublishRequested }: { s: SessionView; onAskFix: (message: string) => void; onPublishRequested: () => void }) {
  const navigate = useNavigate();
  const { user, advanced } = useApp();
  const [wide, setWide] = useState(false);
  // Erreurs relevées par la surveillance pendant l'essai de cette version (remises à zéro à chaque nouvelle version).
  const [trialErrors, setTrialErrors] = useState<ReportedError[]>([]);
  // Journal de l'essai (mode avancé) : repart de zéro à chaque nouvelle version d'essai.
  const journal = useMemo(() => new JournalStore(), []);
  useEffect(() => () => journal.dispose(), [journal]);
  useEffect(() => {
    setTrialErrors([]);
    journal.clear();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.previewAttempt]);
  // L'adresse de l'essai change à chaque relecture de la demande (jeton daté, par exemple en activant le mode
  // avancé) : on garde la première pour une même version d'essai, sinon l'outil serait rechargé et son état perdu.
  const shown = useRef<{ attempt: number | null; url: string | null }>({ attempt: null, url: null });
  if (shown.current.attempt !== s.previewAttempt || !shown.current.url) shown.current = { attempt: s.previewAttempt, url: s.previewUrl };
  const previewUrl = shown.current.url;
  // Essai agrandi : Échap le réduit (quand le focus est dans la page de la Forge, pas dans l'outil).
  useEffect(() => {
    if (!wide) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setWide(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [wide]);
  const [publishing, setPublishing] = useState(false);
  const [name, setName] = useState(s.plan?.toolName ?? '');
  const [description, setDescription] = useState(s.plan?.toolDescription ?? '');
  const [visibility, setVisibility] = useState<'private' | 'shared' | 'public'>('private');
  const [shareUsers, setShareUsers] = useState<number[]>([]);
  const [shareGroups, setShareGroups] = useState<number[]>([]);
  const [error, setError] = useState<string | null>(null);

  const publish = async () => {
    setError(null);
    try {
      // La Forge rédige d'abord la documentation, relue avant la publication (suivie dans la conversation).
      await api(`/api/sessions/${s.id}/publish`, {
        body: { name, description, visibility, shareUsers, shareGroups, previewConfirmed: true },
      });
      onPublishRequested();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className="bloc-resultat">
      {s.report && (
        <details className="carte bloc-bulle">
          <summary>
            <Feu status={s.report.status} />
            {s.report.status === 'green' ? 'Tous les contrôles sont au vert' : "Contrôles réussis, avec des points d'attention"}
            {s.attempts.length > 1 && <span className="aide"> · corrigé automatiquement {s.attempts.length - 1} fois</span>}
          </summary>
          <SimpleReport report={s.report} />
        </details>
      )}

      {s.beforeAfter && (
        <details className="carte bloc-bulle">
          <summary>Aperçu avant / après sur vos fichiers d'exemple</summary>
          {s.beforeAfter.error && <div className="message erreur">{s.beforeAfter.error}</div>}
          <h3>Avant</h3>
          <div className="deux-colonnes">
            {s.beforeAfter.before.map((t) => (
              <DataTable key={t.name} table={t} max={8} />
            ))}
          </div>
          {s.beforeAfter.after && (
            <>
              <h3>Après</h3>
              <DataTable table={s.beforeAfter.after} />
            </>
          )}
        </details>
      )}

      {previewUrl && (
        // Agrandir ne change que la classe : l'iframe reste montée, l'outil garde son état (fichiers chargés, saisie).
        <div className={wide ? 'essai essai-large' : 'essai'}>
          <div className="essai-entete">
            <span className="point-live" /> Essai de l'outil <span className="aide">· fonctionne ici exactement comme après publication, sans connexion</span>
            <button type="button" className="btn secondaire petit essai-agrandir" onClick={() => setWide((w) => !w)}>
              {wide ? 'Réduire (Échap)' : 'Agrandir'}
            </button>
          </div>
          <ToolFrame
            url={previewUrl}
            title="Essai de l'outil"
            host={
              s.manifest?.capabilities
                ? { capabilities: s.manifest.capabilities, capHash: JSON.stringify(s.manifest.capabilities), scope: `session:${s.id}`, userId: user.id, sessionId: s.id }
                : undefined
            }
            report={{ sessionId: s.id }}
            onToolError={(e) => setTrialErrors((l) => addError(l, e))}
            onJournal={journal.push}
          />
        </div>
      )}
      {previewUrl && advanced && (
        <details className="carte bloc-bulle">
          <summary>Journal de l'essai (<JournalCount store={journal} />)</summary>
          <SessionJournal store={journal} title={s.plan?.toolName ?? "Essai de l'outil"} />
        </details>
      )}
      <TrialErrors errors={trialErrors} onAskFix={onAskFix} />

      <div className="carte bloc-bulle publication">
        {!publishing ? (
          <div className="actions" style={{ marginTop: 0 }}>
            <button className="btn" onClick={() => setPublishing(true)}><IconCheck /> Le résultat me convient, publier</button>
            <span className="aide"><IconPencil /> Sinon, décrivez la modification ci-dessous.</span>
          </div>
        ) : (
          <>
            <div className="etiquette">Publier dans le catalogue</div>
            <label className="champ">
              Nom de l'outil
              <input type="text" value={name} onChange={(e) => setName(e.target.value)} maxLength={120} />
            </label>
            <label className="champ">
              Description
              <input type="text" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={500} />
            </label>
            <VisibilityPicker visibility={visibility} setVisibility={setVisibility} users={shareUsers} setUsers={setShareUsers} groups={shareGroups} setGroups={setShareGroups} />
            <p className="aide">En publiant, vous confirmez avoir vérifié que le résultat de l'essai est conforme à ce que vous attendiez.</p>
            <p className="aide">La Forge rédige d'abord la documentation de l'outil (utilisation et paramétrages) : vous la relirez avant la publication.</p>
            <ErrorMsg error={error} />
            <div className="actions">
              <button className="btn" disabled={!name.trim()} onClick={publish}>Publier l'outil</button>
              <button className="btn secondaire" onClick={() => setPublishing(false)}>Annuler</button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

export function VisibilityPicker(p: {
  visibility: 'private' | 'shared' | 'public';
  setVisibility: (v: 'private' | 'shared' | 'public') => void;
  users: number[];
  setUsers: (u: number[]) => void;
  groups: number[];
  setGroups: (g: number[]) => void;
  /** Ce qui est partagé : « l'outil » par défaut. */
  subject?: string;
}) {
  const subject = p.subject ?? "l'outil";
  const Subject = subject.charAt(0).toUpperCase() + subject.slice(1);
  const [dir, setDir] = useState<{ users: { id: number; display_name: string }[]; groups: { id: number; name: string }[] } | null>(null);
  useEffect(() => {
    if (p.visibility === 'shared' && !dir) api<typeof dir>('/api/directory').then(setDir);
  }, [p.visibility, dir]);
  const toggle = (list: number[], set: (l: number[]) => void, id: number) => set(list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
  return (
    <div>
      <div className="champ" style={{ marginBottom: 4 }}>Qui peut utiliser {subject} ?</div>
      <div className="puces">
        {(
          [
            ['private', 'Moi uniquement'],
            ['shared', 'Des personnes ou groupes'],
            ['public', 'Publier au catalogue'],
          ] as const
        ).map(([v, l]) => (
          <button key={v} type="button" className={`puce ${p.visibility === v ? 'choisie' : ''}`} onClick={() => p.setVisibility(v)}>{l}</button>
        ))}
      </div>
      {p.visibility === 'shared' && <p className="aide" style={{ margin: '6px 0 0' }}>{Subject} arrive directement dans « Mes outils » des personnes choisies (rubrique « Partagés avec moi »).</p>}
      {p.visibility === 'public' && (
        <p className="aide" style={{ margin: '6px 0 0' }}>
          {Subject} apparaît dans le Catalogue, avec sa description et sa documentation : chacun peut l'essayer, et s'y abonner pour le retrouver dans « Mes outils ».
        </p>
      )}
      {p.visibility === 'shared' && dir && (
        <div className="deux-colonnes" style={{ marginTop: 8 }}>
          <div>
            <div className="aide">Groupes</div>
            {dir.groups.map((g) => (
              <label key={g.id} className="interrupteur" style={{ display: 'flex' }}>
                <input type="checkbox" checked={p.groups.includes(g.id)} onChange={() => toggle(p.groups, p.setGroups, g.id)} /> {g.name}
              </label>
            ))}
          </div>
          <div>
            <div className="aide">Personnes</div>
            {dir.users.map((u) => (
              <label key={u.id} className="interrupteur" style={{ display: 'flex' }}>
                <input type="checkbox" checked={p.users.includes(u.id)} onChange={() => toggle(p.users, p.setUsers, u.id)} /> {u.display_name}
              </label>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

const KIND_LABEL: Record<string, string> = { pdf: 'PDF', docx: 'Word', pptx: 'PowerPoint', text: 'Texte', json: 'JSON', xml: 'XML', image: 'Image' };

function ProfilePanel({ s }: { s: SessionView }) {
  const masked = s.profiles.reduce((n, p) => n + p.maskedCells, 0);
  const full = s.filesShared === 'full';
  return (
    <details className="carte">
      <summary>{full ? <IconPaperclip /> : <IconLock />} Ce que l'intelligence artificielle a vu de vos fichiers</summary>
      {full ? (
        <p className="aide">
          Le modèle choisi sait lire des fichiers : vos fichiers lui ont été transmis (images et PDF tels quels si le modèle les accepte, texte complet
          des autres documents, jusqu'à 200 lignes par feuille de tableau). Ci-dessous, le résumé calculé localement.
        </p>
      ) : (
        <p className="aide">
          Seul un résumé a été transmis : structure des tableaux et quelques lignes d'exemple, court extrait des documents, dimensions des images.
          {s.filesShared === 'profile-fallback' && " (L'envoi complet a été refusé par le service : repli automatique sur le résumé.)"}
        </p>
      )}
      {masked > 0 && <p className="aide">{masked} cellule(s) ou ligne(s) ressemblant à des consignes ont été masquées par précaution.</p>}
      {s.profiles
        .filter((p) => p.kind && p.kind !== 'table')
        .map((p) => (
          <div key={p.fileName} style={{ marginBottom: 12 }}>
            <strong>{p.fileName}</strong> <span className="badge">{KIND_LABEL[p.kind!] ?? p.kind}</span>{' '}
            <span className="aide">
              {p.image && `${p.image.width ?? '?'} × ${p.image.height ?? '?'} px`}
              {p.document?.pages !== undefined && `${p.document.pages} page(s) · `}
              {p.document && `${p.document.chars.toLocaleString('fr-FR')} caractères`}
              {p.document?.structure && ` · ${p.document.structure}`}
            </span>
            {p.document?.unreadable && <div className="aide">Texte non extractible localement (document scanné ?).{full ? ' Le modèle a lu le fichier directement.' : ''}</div>}
            {p.document?.excerpt && <pre className="extrait">{p.document.excerpt}</pre>}
          </div>
        ))}
      {s.profiles.map((p) =>
        p.sheets.map((sh) => (
          <div key={`${p.fileName}-${sh.name}`} style={{ marginBottom: 12 }}>
            <DataTable
              table={{ name: `${p.fileName} › ${sh.name} (types : ${sh.columns.map((c) => c.type).join(', ')})`, headers: sh.columns.map((c) => `${c.letter} · ${c.header}`), rows: sh.sampleRows, totalRows: sh.dataRows }}
              max={5}
            />
          </div>
        )),
      )}
    </details>
  );
}
