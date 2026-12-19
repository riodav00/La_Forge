import { useEffect, useState, type DragEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { api, type Card, type Triage } from '../api.ts';
import { ErrorMsg, Spinner } from '../components.tsx';
import { Composer, LogSummary, ProgressPanel, Typing, useScrollToBottom } from '../chat.tsx';
import { CardIcon, IconFile, IconLock, IconPencil, Logo } from '../icons.tsx';

/**
 * « Aide-moi à choisir » : l'IA pose quelques questions, récapitule le besoin, note chaque type de création (application ou
 * workflow) et recommande le mieux noté. Le type choisi est créé aussitôt, avec le récapitulatif et les fichiers.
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

  const send = async (text = message) => {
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
      } else receive(await api<Triage>(`/api/triage/${triage.id}/message`, { body: { message: text } }));
      setMessage('');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSending(false);
      setPending(null);
    }
  };

  /** Création du type choisi : elle part aussitôt avec le récapitulatif et les fichiers. */
  const create = async (cardId: string) => {
    if (!triage || creating) return;
    setCreating(cardId);
    setError(null);
    try {
      const r = await api<{ kind: 'tool' | 'workflow' | 'agent'; id: string }>(`/api/triage/${triage.id}/create`, { body: { cardId } });
      navigate(r.kind === 'workflow' ? `/workflows/${r.id}` : r.kind === 'agent' ? `/studio/assistant/${r.id}` : `/demande/${r.id}`);
    } catch (e) {
      setError((e as Error).message);
      setCreating(null);
    }
  };

  /** Modifier le besoin : le récapitulatif passe dans la zone de saisie ; l'IA revoit sa recommandation à l'envoi. */
  const edit = () => {
    if (!triage?.decision) return;
    setMessage(`Voici mon besoin corrigé :\n${triage.decision.summary}`);
    requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>('.chat textarea')?.focus());
  };

  if (!cards) return error ? <ErrorMsg error={error} /> : <Spinner text="Chargement…" />;

  const messages = triage?.messages ?? [];
  const last = messages.at(-1);
  const decision = working ? null : triage?.decision ?? null;
  const title = (id: string) => triage?.options.find((o) => o.id === id)?.title ?? id;
  const recommended = decision && decision.scores[0]?.cardId === decision.cardId ? decision.scores[0] : null;
  const busy = sending || working;

  return (
    <div
      className={`chat${hover ? ' survol-depot' : ''}`}
      onDragOver={(e: DragEvent) => { if (!triage) { e.preventDefault(); setHover(true); } }}
      onDragLeave={(e) => { if (e.currentTarget === e.target) setHover(false); }}
      onDrop={(e: DragEvent) => { e.preventDefault(); setHover(false); addFiles(e.dataTransfer.files); }}
    >
      <div className="chat-entete">
        <CardIcon id="triage" />
        <div style={{ flex: 1, minWidth: 0 }}>
          <h1>Aide-moi à choisir</h1>
          <div className="aide">Application ou workflow : l'IA vous oriente</div>
        </div>
        <button className="btn secondaire petit" onClick={() => navigate('/nouveau')}>Choisir moi-même</button>
      </div>

      <div className="fil">
        <div className="msg assistant">
          <span className="avatar"><Logo /></span>
          <div className="contenu">
            <div className="bulle">
              Bonjour ! Décrivez ce que vous voulez faire, avec vos mots : de quoi vous partez, ce qu'il faut en faire, ce que vous
              voulez obtenir. Je vous poserai une ou deux questions si besoin, puis je vous dirai s'il vous faut une application (une page que
              vous utilisez vous-même) ou un workflow (un traitement en étapes que la Forge exécute), et pourquoi.
            </div>
            {accepted.length > 0 && !triage && (
              <p className="aide note-bulle">
                <IconLock /> Vous pouvez joindre un fichier d'exemple (données fictives uniquement) : il sera repris pour la création.
              </p>
            )}
          </div>
        </div>

        {messages.map((m, i) =>
          m.role === 'user' ? (
            <div key={i} className="msg user">
              <div className="contenu">
                <div className="bulle">{m.text}</div>
                {m.files && m.files.length > 0 && (
                  <div className="pieces">
                    {m.files.map((f) => (
                      <span key={f} className="piece"><IconFile /> {f}</span>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ) : m === last && decision ? null : (
            <div key={i} className="msg assistant">
              <span className="avatar"><Logo /></span>
              <div className="contenu">
                <div className="bulle">{m.kind === 'decision' ? `Ma recommandation précédente : ${m.text}` : m.text}</div>
                {m === last && !busy && m.choices && m.choices.length > 0 && (
                  <div className="puces">
                    {m.choices.map((c) => (
                      <button key={c} type="button" className="puce" onClick={() => void send(c)}>{c}</button>
                    ))}
                  </div>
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

        {decision && triage && (
          <div className="msg assistant">
            <span className="avatar"><Logo /></span>
            <div className="contenu">
              <div className="bulle recommandation">
                <div className="etiquette">Ma recommandation</div>
                <div className="reco-titre">
                  {title(decision.cardId)}
                  {recommended && <span className="reco-note">{recommended.score}/100</span>}
                </div>
                <div className="reco-pourquoi">{decision.why}</div>

                <div className="apropos">
                  <span className="etiquette">Ce qui étaye ce choix</span>
                  <div className="notes-types">
                    {decision.scores.map((s) => (
                      <div key={s.cardId} className={`note-type${s.cardId === decision.cardId ? ' retenu' : ''}`}>
                        <div className="note-entete">
                          <strong>{title(s.cardId)}</strong>
                          <span className="valeur">{s.score}/100</span>
                        </div>
                        <div className="barre-note" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={s.score} aria-label={`Adéquation de « ${title(s.cardId)} »`}>
                          <span style={{ width: `${s.score}%` }} />
                        </div>
                        <ul className="arguments">
                          {s.pros.map((p) => (
                            <li key={`+${p}`} className="pour"><span className="signe">+</span>{p}</li>
                          ))}
                          {s.cons.map((c) => (
                            <li key={`-${c}`} className="contre"><span className="signe">−</span>{c}</li>
                          ))}
                        </ul>
                      </div>
                    ))}
                  </div>
                </div>

                {decision.mixed && <div className="apropos"><span className="etiquette">Pour la suite</span>{decision.mixed}</div>}

                <div className="apropos">
                  <span className="etiquette">Récapitulatif de votre besoin</span>
                  <div style={{ whiteSpace: 'pre-wrap' }}>{decision.summary}</div>
                  {triage.files.length > 0 && (
                    <div className="pieces">
                      {triage.files.map((f) => (
                        <span key={f} className="piece"><IconFile /> {f}</span>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              <div className="bulle choix-final">
                <strong>À vous de choisir.</strong> Lancez l'une des {triage.options.length > 2 ? 'propositions' : 'deux propositions'} : la création
                démarre aussitôt avec ce récapitulatif{triage.files.length ? ' et vos fichiers' : ''}. Si le récapitulatif ne correspond pas
                tout à fait à votre besoin, modifiez-le d'abord : je revois ma recommandation.
                <div className="actions-bulle">
                  {triage.options.map((o, i) => (
                    <button key={o.id} className={`btn${i === 0 ? '' : ' secondaire'}`} disabled={Boolean(creating)} onClick={() => void create(o.id)}>
                      {creating === o.id ? 'Création…' : i === 0 ? `${o.title} (recommandé)` : `Plutôt : ${o.title}`}
                    </button>
                  ))}
                  <button className="btn secondaire" disabled={Boolean(creating)} onClick={edit}>
                    <IconPencil /> Modifier le besoin
                  </button>
                </div>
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
            : decision
              ? 'Une précision ou une correction du besoin ? Je revois ma recommandation…'
              : 'Votre réponse ou une précision…'
        }
        files={triage ? undefined : files}
        onFiles={triage ? undefined : addFiles}
        onRemoveFile={(i) => setFiles(files.filter((_, j) => j !== i))}
        accept={accepted.join(',')}
        hint={triage ? undefined : 'Glissez vos fichiers ici ou cliquez sur le trombone · Entrée pour envoyer'}
      />
    </div>
  );
}
