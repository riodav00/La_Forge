import { useEffect, useState, type DragEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, type Card, type ComponentKind, type Triage, type TriageScenario } from '../api.ts';
import { ErrorMsg, Spinner } from '../components.tsx';
import { Composer, LogSummary, ProgressPanel, QuestionsForm, Typing, useScrollToBottom } from '../chat.tsx';
import { CardIcon, IconFile, IconLock, Logo } from '../icons.tsx';

const STATE_LABEL = { clair: 'Clair', hypothese: 'Hypothèse', a_preciser: 'À préciser' } as const;
const KIND_LABEL: Record<ComponentKind, string> = { app: 'Application', workflow: 'Workflow', agent: 'Agent IA' };

function componentLine(c: TriageScenario['components'][number]): string {
  const what = KIND_LABEL[c.kind];
  if (c.action === 'reuse') return `${what} existant${c.kind === 'app' ? 'e' : ''} « ${c.name} », réutilisé${c.kind === 'app' ? 'e' : ''} tel${c.kind === 'app' ? 'le' : ''} quel${c.kind === 'app' ? 'le' : ''}`;
  if (c.action === 'adapt') return `${what} « ${c.name} », adapté${c.kind === 'app' ? 'e' : ''}`;
  return `${what} à créer : ${c.name}`;
}

/**
 * Assistant de conception (ADR-004) : l'IA tient le cahier du besoin, pose des séries de questions, vérifie si l'IA est
 * nécessaire, puis propose des scénarios du plus sobre au plus lourd. Seuls les plus sobres qui répondent au besoin se
 * lancent directement ; les autres demandent une justification, que l'IA analyse.
 */
export function TriagePage() {
  const [cards, setCards] = useState<Card[] | null>(null);
  const [triage, setTriage] = useState<Triage | null>(null);
  const [offset, setOffset] = useState(0);
  const [message, setMessage] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [hover, setHover] = useState(false);
  const [sending, setSending] = useState(false);
  /** Message en cours d'envoi, affiché tout de suite. */
  const [pending, setPending] = useState<string | null>(null);
  const [creating, setCreating] = useState<string | null>(null);
  /** Scénario dont on rédige la justification. */
  const [justifying, setJustifying] = useState<string | null>(null);
  const [justification, setJustification] = useState('');
  const [error, setError] = useState<string | null>(null);
  const navigate = useNavigate();

  useEffect(() => {
    api<Card[]>('/api/cards').then(setCards, (e) => setError(e.message));
  }, []);

  const receive = (t: Triage) => {
    setTriage(t);
    setOffset(t.now - Date.now());
  };

  // Analyse en tâche de fond : l'avancement est relu jusqu'à la réponse.
  const working = triage?.working ?? false;
  useEffect(() => {
    if (!triage || !working) return;
    const timer = setInterval(() => {
      api<Triage>(`/api/triage/${triage.id}`).then(receive, (e) => setError(e.message));
    }, 700);
    return () => clearInterval(timer);
  }, [triage?.id, working]);

  useScrollToBottom(`${triage?.messages.length}-${working}-${triage?.log.length}-${pending}`);

  // Formats acceptés : ceux de l'un au moins des types proposés.
  const accepted = [...new Set((cards ?? []).filter((c) => !c.hidden).flatMap((c) => c.acceptedFiles))];

  const addFiles = (list: FileList | null) => {
    if (!list || triage) return;
    const ok = Array.from(list).filter((f) => accepted.some((ext) => f.name.toLowerCase().endsWith(ext)));
    setError(ok.length < list.length ? `Seuls les fichiers ${accepted.join(', ')} sont acceptés.` : null);
    setFiles((prev) => [...prev, ...ok].slice(0, 5));
  };

  const send = async (text = message, scenario?: string) => {
    if (sending || working || text.trim().length < 2) return;
    setSending(true);
    setPending(text.trim());
    setError(null);
    try {
      if (!triage) {
        const form = new FormData();
        form.append('message', text);
        for (const f of files) form.append('files', f, f.name);
        receive(await api<Triage>('/api/triage', { form }));
        setFiles([]);
      } else receive(await api<Triage>(`/api/triage/${triage.id}/message`, { body: { message: text, ...(scenario ? { scenario } : {}) } }));
      if (scenario) {
        setJustifying(null);
        setJustification('');
      } else setMessage('');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSending(false);
      setPending(null);
    }
  };

  /** Réponses à une série de questions : une ligne par question. */
  const answer = (questions: { question: string; choices: string[] }[], answers: Record<string, string>) => {
    const lines = questions.map((q, i) => (answers[`q${i}`]?.trim() ? `${q.question} → ${answers[`q${i}`].trim()}` : '')).filter(Boolean);
    if (!lines.length) return setError('Répondez à au moins une question.');
    void send(lines.join('\n'));
  };

  /** Lancement du scénario choisi : création d'un composant, ouverture de l'outil existant, ou solution. */
  const create = async (scenarioId: string) => {
    if (!triage || creating) return;
    setCreating(scenarioId);
    setError(null);
    try {
      const r = await api<{ kind: 'tool' | 'workflow' | 'agent' | 'solution' | 'open'; id?: string; url?: string }>(`/api/triage/${triage.id}/create`, { body: { scenarioId } });
      navigate(
        r.kind === 'open'
          ? r.url!
          : r.kind === 'workflow'
            ? `/workflows/${r.id}`
            : r.kind === 'agent'
              ? `/studio/assistant/${r.id}`
              : r.kind === 'solution'
                ? `/solutions/${r.id}`
                : `/demande/${r.id}`,
      );
    } catch (e) {
      setError((e as Error).message);
      setCreating(null);
    }
  };

  if (!cards) return error ? <ErrorMsg error={error} /> : <Spinner text="Chargement…" />;

  const messages = triage?.messages ?? [];
  const last = messages.at(-1);
  const proposal = working ? null : triage?.proposal ?? null;
  const busy = sending || working;

  return (
    <div className="conception">
      <div
        className={`chat${hover ? ' survol-depot' : ''}`}
        onDragOver={(e: DragEvent) => { if (!triage) { e.preventDefault(); setHover(true); } }}
        onDragLeave={(e) => { if (e.currentTarget === e.target) setHover(false); }}
        onDrop={(e: DragEvent) => { e.preventDefault(); setHover(false); addFiles(e.dataTransfer.files); }}
      >
        <div className="chat-entete">
          <CardIcon id="triage" />
          <div style={{ flex: 1, minWidth: 0 }}>
            <h1>Assistant de conception</h1>
            <div className="aide">Je comprends votre besoin et vous propose la réponse la plus simple qui le couvre</div>
          </div>
          <button className="btn secondaire petit" onClick={() => navigate('/nouveau')}>Choisir moi-même</button>
        </div>

        <div className="fil">
          <div className="msg assistant">
            <span className="avatar"><Logo /></span>
            <div className="contenu">
              <div className="bulle">
                Bonjour ! Décrivez ce que vous voulez faire, avec vos mots : de quoi vous partez, ce qu'il faut en faire, ce que vous
                voulez obtenir, qui s'en servira. Je tiens le cahier de votre besoin au fil de l'échange et vous pose des questions
                tant qu'il n'est pas clair. Puis je vous propose des scénarios, du plus simple au plus complet : réutiliser un outil
                existant, une application ou un workflow, et seulement si c'est indispensable un agent IA ou une solution qui les
                assemble.
              </div>
              {accepted.length > 0 && !triage && (
                <p className="aide note-bulle">
                  <IconLock /> Vous pouvez joindre un fichier d'exemple (données fictives uniquement) : je vérifie sa structure, et il
                  sera repris pour la création.
                </p>
              )}
            </div>
          </div>

          {messages.map((m, i) =>
            m.role === 'user' ? (
              <div key={i} className="msg user">
                <div className="contenu">
                  <div className="bulle" style={{ whiteSpace: 'pre-wrap' }}>
                    {m.kind === 'justification' && <div className="etiquette">Justification pour « {m.scenario} »</div>}
                    {m.text}
                  </div>
                  {m.files && m.files.length > 0 && (
                    <div className="pieces">
                      {m.files.map((f) => (
                        <span key={f} className="piece"><IconFile /> {f}</span>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            ) : m === last && proposal ? null : (
              <div key={i} className="msg assistant">
                <span className="avatar"><Logo /></span>
                <div className="contenu">
                  <div className="bulle">{m.kind === 'proposal' ? `Ma proposition précédente : ${m.text}` : m.text}</div>
                  {m === last && !busy && m.kind === 'questions' && m.questions && m.questions.length > 0 && (
                    <QuestionsForm
                      questions={m.questions.map((q, j) => ({ id: `q${j}`, question: q.question, choices: q.choices }))}
                      disabled={busy}
                      onSubmit={(answers) => answer(m.questions!, answers)}
                    />
                  )}
                  {m === last && !busy && triage && triage.log.length > 0 && <LogSummary log={triage.log} />}
                </div>
              </div>
            ),
          )}

          {pending && (
            <div className="msg user">
              <div className="contenu">
                <div className="bulle">{pending}</div>
              </div>
            </div>
          )}

          {proposal && triage && (
            <div className="msg assistant">
              <span className="avatar"><Logo /></span>
              <div className="contenu">
                <div className="bulle recommandation">
                  {proposal.justificationReview && (
                    <div className={`revue-justification ${proposal.justificationReview.accepted ? 'acceptee' : 'refusee'}`}>
                      <strong>{proposal.justificationReview.accepted ? 'Votre justification change la proposition.' : 'Votre justification ne change pas la proposition.'}</strong>{' '}
                      {proposal.justificationReview.reason}
                    </div>
                  )}
                  <div className="etiquette">Ma proposition</div>
                  <div className="reco-pourquoi">{proposal.why || 'Voici les scénarios, du plus simple au plus complet.'}</div>

                  <div className="apropos besoin-ia">
                    <span className="etiquette">L'IA est-elle nécessaire à l'usage ?</span>
                    <strong>{proposal.aiNeed.needed ? 'Oui' : 'Non, des règles suffisent'}</strong>
                    {proposal.aiNeed.reason && <> : {proposal.aiNeed.reason}</>}
                    {proposal.aiNeed.checks.length > 0 && (
                      <ul className="arguments">
                        {proposal.aiNeed.checks.map((c) => (
                          <li key={c.question} className={c.pointsToAi ? 'contre' : 'pour'}>
                            <span className="signe">{c.pointsToAi ? '!' : '✓'}</span>
                            {c.question} {c.answer && <em>— {c.answer}</em>}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>

                  <div className="scenarios">
                    {proposal.scenarios.map((s) => (
                      <ScenarioCard
                        key={s.id}
                        s={s}
                        level={triage.levels[s.level] ?? `Niveau ${s.level}`}
                        recommended={s.id === proposal.recommended}
                        threshold={proposal.threshold}
                        creating={creating}
                        justifying={justifying === s.id}
                        justification={justification}
                        busy={busy}
                        onCreate={() => void create(s.id)}
                        onJustify={() => { setJustifying(s.id); setJustification(''); }}
                        onJustification={setJustification}
                        onSendJustification={() => void send(justification, s.id)}
                        onCancelJustification={() => setJustifying(null)}
                      />
                    ))}
                  </div>

                  {proposal.dropped.length > 0 && (
                    <div className="apropos">
                      <span className="etiquette">Écartés par la Forge</span>
                      <ul className="arguments">
                        {proposal.dropped.map((d) => (
                          <li key={d.title} className="contre"><span className="signe">−</span>{d.title} : {d.reason}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>

                <div className="bulle choix-final">
                  <strong>À vous de choisir.</strong> Les scénarios marqués « Lancer » répondent à votre besoin et sont les plus simples ;
                  pour un autre, expliquez pourquoi les plus simples ne conviennent pas : je réexamine ma proposition. Une précision
                  sur le besoin ? Écrivez-la ci-dessous.
                </div>
                {triage.log.length > 0 && <LogSummary log={triage.log} />}
              </div>
            </div>
          )}

          {working && triage && <ProgressPanel log={triage.log} offset={offset} fallback="Je réfléchis à votre besoin…" />}
          {sending && !working && <Typing text="Envoi…" />}
          {triage?.error && !working && (
            <div className="msg assistant">
              <span className="avatar"><Logo /></span>
              <div className="contenu">
                <div className="bulle attention">{triage.error}</div>
                {triage.log.length > 0 && <LogSummary log={triage.log} />}
              </div>
            </div>
          )}
        </div>

        {hover && <div className="voile-depot">Déposez vos fichiers d'exemple</div>}
        <ErrorMsg error={error} />
        <Composer
          value={message}
          onChange={setMessage}
          onSend={() => void send()}
          sending={busy}
          minLength={2}
          placeholder={
            !triage
              ? 'Par exemple : tous les mois je reçois les relevés de ventes en CSV et je dois faire le total par client dans un Excel.'
              : proposal
                ? 'Une précision ou une correction du besoin ? Je revois ma proposition…'
                : 'Votre réponse ou une précision…'
          }
          files={triage ? undefined : files}
          onFiles={triage ? undefined : addFiles}
          onRemoveFile={(i) => setFiles(files.filter((_, j) => j !== i))}
          accept={accepted.join(',')}
          hint={triage ? undefined : 'Glissez vos fichiers ici ou cliquez sur le trombone · Entrée pour envoyer'}
        />
      </div>

      {triage && <BriefPanel triage={triage} />}
    </div>
  );
}

/** Cahier du besoin : chaque section avec son état (clair, hypothèse, à préciser). */
function BriefPanel({ triage }: { triage: Triage }) {
  const brief = triage.brief;
  return (
    <aside className="cahier carte">
      <h2>Cahier du besoin</h2>
      {!brief ? (
        <p className="aide">Il se remplit au fil de l'échange.</p>
      ) : (
        <dl>
          {triage.sections.map((s) => {
            const v = brief[s.key];
            if (!v) return null;
            return (
              <div key={s.key} className={`section-cahier ${v.state}`}>
                <dt>
                  {s.label}
                  <span className={`etat-cahier ${v.state}`}>{STATE_LABEL[v.state]}</span>
                </dt>
                <dd>{v.text || '—'}</dd>
              </div>
            );
          })}
        </dl>
      )}
    </aside>
  );
}

function ScenarioCard(props: {
  s: TriageScenario;
  level: string;
  recommended: boolean;
  threshold: number;
  creating: string | null;
  justifying: boolean;
  justification: string;
  busy: boolean;
  onCreate: () => void;
  onJustify: () => void;
  onJustification: (v: string) => void;
  onSendJustification: () => void;
  onCancelJustification: () => void;
}) {
  const { s } = props;
  return (
    <div className={`scenario${props.recommended ? ' retenu' : ''}${s.choosable ? '' : ' verrouille'}`}>
      <div className="note-entete">
        <strong>{s.title}</strong>
        <span className="niveau-scenario">{props.level}</span>
        <span className="valeur" title={`Au-dessus de ${props.threshold}, le scénario est jugé répondre au besoin`}>{s.confidence}/100</span>
      </div>
      <div className="barre-note" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={s.confidence} aria-label={`Indice de confiance de « ${s.title} »`}>
        <span style={{ width: `${s.confidence}%` }} />
      </div>
      {s.summary && <p className="resume-scenario">{s.summary}</p>}
      <ul className="composants">
        {s.components.map((c, i) => (
          <li key={i}>
            <strong>{componentLine(c)}</strong>
            {c.role && <span className="aide"> — {c.role}</span>}
          </li>
        ))}
      </ul>
      {s.exchanges && <p className="aide">Échanges : {s.exchanges}</p>}
      <ul className="arguments">
        {s.covers.map((p) => (
          <li key={`+${p}`} className="pour"><span className="signe">+</span>{p}</li>
        ))}
        {s.notCovered.map((c) => (
          <li key={`-${c}`} className="contre"><span className="signe">−</span>{c}</li>
        ))}
      </ul>
      <div className="aide">
        {s.usesAi ? `IA à chaque utilisation${s.aiReason ? ` : ${s.aiReason}` : ''}` : 'Aucune IA à l’utilisation'}
        {s.solution ? ' · Plusieurs composants : une solution, fabriquée et testée par l’assistant' : ''}
      </div>
      <div className="actions-bulle">
        {s.choosable ? (
          <button className={`btn${props.recommended ? '' : ' secondaire'}`} disabled={Boolean(props.creating) || props.busy} onClick={props.onCreate}>
            {props.creating === s.id ? 'Lancement…' : props.recommended ? 'Lancer (recommandé)' : 'Lancer ce scénario'}
          </button>
        ) : !props.justifying ? (
          <button className="btn secondaire" disabled={props.busy} onClick={props.onJustify} title="Un scénario plus simple répond à votre besoin">
            <IconLock /> Justifier ce choix
          </button>
        ) : null}
      </div>
      {props.justifying && (
        <div className="justification">
          <label className="etiquette" htmlFor={`justif-${s.id}`}>Pourquoi les scénarios plus simples ne conviennent-ils pas ?</label>
          <textarea
            id={`justif-${s.id}`}
            rows={3}
            value={props.justification}
            placeholder="Un fait sur votre besoin : par exemple « les fichiers changent de format chaque mois »"
            onChange={(e) => props.onJustification(e.target.value)}
          />
          <div className="actions">
            <button className="btn" disabled={props.busy || props.justification.trim().length < 15} onClick={props.onSendJustification}>Envoyer ma justification</button>
            <button className="btn secondaire" onClick={props.onCancelJustification}>Annuler</button>
          </div>
        </div>
      )}
    </div>
  );
}
