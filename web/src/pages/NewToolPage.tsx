import { useEffect, useState, type DragEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { api, type Card, type ConversationSession } from '../api.ts';
import { ErrorMsg, Spinner } from '../components.tsx';
import { Composer, History, useScrollToBottom } from '../chat.tsx';
import { AGENT_EXAMPLES, NEW_SPEC, type AgentSpec } from './StudioPage.tsx';
import { CardIcon, IconLock, IconPlus, Logo } from '../icons.tsx';
import { emptyPlan } from './workflows/model.ts';
import { ImportWorkflowButton } from './workflows/WorkflowActions.tsx';

export function NewToolPage() {
  const [params] = useSearchParams();
  const baseToolId = params.get('base') ?? undefined;
  const mode = (params.get('mode') as 'version' | 'duplicate' | null) ?? 'new';
  const [cards, setCards] = useState<Card[] | null>(null);
  const [card, setCard] = useState<Card | null>(null);
  const [history, setHistory] = useState<ConversationSession[]>([]);
  const [description, setDescription] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [hover, setHover] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const navigate = useNavigate();

  useEffect(() => {
    api<Card[]>('/api/cards').then((cs) => {
      setCards(cs);
      const preset = params.get('carte');
      if (preset) setCard(cs.find((c) => c.id === preset) ?? null);
    }, (e) => setError(e.message));
  }, [params]);

  // Adapter ou dupliquer : la conversation qui a produit l'outil sert de contexte visible.
  useEffect(() => {
    if (!baseToolId) return;
    api<{ sessions: ConversationSession[] }>(`/api/tools/${baseToolId}/conversation`).then((r) => setHistory(r.sessions), () => setHistory([]));
  }, [baseToolId]);

  useScrollToBottom(`${card?.id}-${history.length}`);

  const addFiles = (list: FileList | null) => {
    if (!list || !card) return;
    const accepted = Array.from(list).filter((f) => card.acceptedFiles.some((ext) => f.name.toLowerCase().endsWith(ext)));
    if (accepted.length < list.length) setError(`Seuls les fichiers ${card.acceptedFiles.join(', ')} sont acceptés.`);
    else setError(null);
    setFiles((prev) => [...prev, ...accepted].slice(0, 5));
  };

  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    setHover(false);
    addFiles(e.dataTransfer.files);
  };

  const isWorkflow = card?.kind === 'workflow';
  const isAgent = card?.kind === 'agent';

  /** Agent : l'assistant du Studio analyse la demande (et ses fichiers d'exemple) en pleine page. */
  const startAgent = async () => {
    setSending(true);
    setError(null);
    try {
      const form = new FormData();
      form.append('message', description);
      for (const f of files) form.append('files', f, f.name);
      const r = await api<{ id: string }>('/api/studio/assistant', { form });
      navigate(`/studio/assistant/${r.id}`);
    } catch (e) {
      setError((e as Error).message);
      setSending(false);
    }
  };

  /** Agent à partir d'une fiche (vierge ou exemple) : créé directement, à régler et essayer dans sa page. */
  const startAgentFrom = async (spec: AgentSpec) => {
    setSending(true);
    setError(null);
    try {
      const r = await api<{ id: string }>('/api/studio/agents', { body: { spec } });
      navigate(`/studio/${r.id}`);
    } catch (e) {
      setError((e as Error).message);
      setSending(false);
    }
  };

  /** Workflow : l'assistant crée le workflow et poursuit la conversation dans son éditeur. */
  const startWorkflow = async (blank: boolean) => {
    setSending(true);
    setError(null);
    try {
      let r: { id: string };
      if (blank) r = await api<{ id: string }>('/api/workflows', { body: { plan: emptyPlan() } });
      else {
        // Même envoi que pour un outil : la demande et ses fichiers d'exemple.
        const form = new FormData();
        form.append('message', description);
        for (const f of files) form.append('files', f, f.name);
        r = await api<{ id: string }>('/api/workflows/assistant', { form });
      }
      navigate(`/workflows/${r.id}`);
    } catch (e) {
      setError((e as Error).message);
      setSending(false);
    }
  };

  const submit = async () => {
    if (!card) return;
    if (isWorkflow) return startWorkflow(false);
    if (isAgent) return startAgent();
    if (card.filesRequired && !files.length) {
      setError("Joignez au moins un fichier d'exemple.");
      return;
    }
    setSending(true);
    setError(null);
    const form = new FormData();
    form.append('cardId', card.id);
    form.append('description', description);
    form.append('mode', mode);
    if (baseToolId) form.append('baseToolId', baseToolId);
    for (const f of files) form.append('files', f, f.name);
    try {
      const r = await api<{ id: string }>('/api/sessions', { form });
      navigate(`/demande/${r.id}`);
    } catch (e) {
      setError((e as Error).message);
      setSending(false);
    }
  };

  if (!cards) return error ? <ErrorMsg error={error} /> : <Spinner text="Chargement…" />;

  if (!card)
    return (
      <div>
        <h1>{mode === 'version' ? 'Adapter mon outil' : mode === 'duplicate' ? 'Dupliquer et adapter un outil' : 'Créer un outil'}</h1>
        <p className="sous-titre">Choisissez le type d'outil, puis décrivez votre besoin comme à un collègue : la Forge fabrique l'outil, le contrôle et vous le fait essayer.</p>
        <div className="grille">
          {!baseToolId && cards.filter((c) => !c.hidden).length > 0 && (
            <button className="carte carte-choix inversee" onClick={() => navigate('/nouveau/aide')}>
              <div className="icone"><CardIcon id="triage" /></div>
              <h3>Assistant de conception</h3>
              <div className="aide">Vous ne savez pas quoi créer ? Décrivez votre besoin : l'assistant le précise avec vous et propose la réponse la plus simple, en réutilisant l'existant.</div>
            </button>
          )}
          {cards.filter((c) => !c.hidden && (!baseToolId || c.kind === 'tool' || c.kind === undefined)).map((c) => (
            <button key={c.id} className="carte carte-choix" onClick={() => setCard(c)}>
              <div className="icone"><CardIcon id={c.id} icon={c.icon} /></div>
              <h3>{c.title}</h3>
              <div className="aide">{c.description}</div>
            </button>
          ))}
        </div>
      </div>
    );

  const greeting = isAgent
    ? 'Bonjour ! Que doit faire votre agent IA ? Dites pour qui il travaille, ce qu’il reçoit (une question, un document comme une facture ou un courrier…) et ce qu’il doit rendre. Joignez si possible un exemple de document qu’il traitera : je verrai sa forme réelle. Je vous propose un agent à valider, la Forge le contrôle, puis vous l’essayez.'
    : isWorkflow
    ? 'Bonjour ! Quel traitement voulez-vous automatiser ? Dites-moi de quels fichiers ou de quelles données partir, ce qu’il faut en faire, et où déposer le résultat. Joignez si possible un exemple de fichier à traiter : je verrai ses vraies colonnes. Je vous propose un scénario à valider, puis les cartes du workflow, que vous testerez en simulation.'
    : mode === 'version'
      ? 'Que souhaitez-vous changer dans cet outil ? Je repars de la version actuelle et je garde tout le reste. Vous pouvez aussi me poser une question sur son fonctionnement (un calcul, une règle…) : je vous réponds sans rien modifier.'
      : mode === 'duplicate'
        ? 'Je pars d\'une copie de cet outil. Que faut-il adapter ?'
        : 'Bonjour ! Que doit faire votre outil ? Expliquez-le avec vos mots, et joignez si possible un fichier d\'exemple (données fictives uniquement).';

  return (
    <div
      className={`chat${hover ? ' survol-depot' : ''}`}
      onDragOver={(e) => { e.preventDefault(); setHover(true); }}
      onDragLeave={(e) => { if (e.currentTarget === e.target) setHover(false); }}
      onDrop={onDrop}
    >
      <div className="chat-entete">
        <CardIcon id={card.id} icon={card.icon} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <h1>{isAgent ? 'Nouvel agent' : isWorkflow ? 'Nouveau workflow' : mode === 'version' ? 'Adapter mon outil' : mode === 'duplicate' ? 'Dupliquer et adapter' : 'Nouvel outil'}</h1>
          <div className="aide">{card.title}</div>
        </div>
        {!baseToolId && <button className="btn secondaire petit" onClick={() => setCard(null)}>Changer de type</button>}
      </div>

      <div className="fil">
        <History sessions={history} />
        {history.length > 0 && <div className="separateur-session courant"><span>Nouvelle demande</span></div>}
        <div className="msg assistant">
          <span className="avatar"><Logo /></span>
          <div className="contenu">
            <div className="bulle">{greeting}</div>
            {!baseToolId && card.examples.length > 0 && (
              <div className="suggestions">
                <span className="aide">Par exemple :</span>
                <div className="puces">
                  {card.examples.map((ex) => (
                    <button key={ex} type="button" className="puce" onClick={() => setDescription(ex)}>{ex}</button>
                  ))}
                </div>
              </div>
            )}
            {isWorkflow && (
              <div className="actions-wf">
                <span className="aide">Ou bien :</span>
                <button type="button" className="btn secondaire petit" disabled={sending} onClick={() => void startWorkflow(true)}>
                  <IconPlus /> Partir d’une page blanche
                </button>
                <ImportWorkflowButton onError={setError} small />
              </div>
            )}

            {isAgent && (
              <div className="actions-wf">
                <span className="aide">Ou bien :</span>
                <button type="button" className="btn secondaire petit" disabled={sending} onClick={() => void startAgentFrom(NEW_SPEC)}>
                  <IconPlus /> Partir d’une fiche vierge
                </button>
                {AGENT_EXAMPLES.map((ex) => (
                  <button key={ex.label} type="button" className="btn secondaire petit" disabled={sending} onClick={() => void startAgentFrom(ex.spec)}>
                    {ex.label}
                  </button>
                ))}
              </div>
            )}

            {card.acceptedFiles.length > 0 && (
              <p className="aide note-bulle">
                <IconLock /> Selon le modèle choisi dans vos préférences, vos fichiers sont transmis à l'IA ou seulement résumés (structure et quelques
                lignes). Tableaux, documents, données ou images · 5 fichiers de 10 Mo maximum.
              </p>
            )}
          </div>
        </div>
      </div>

      {hover && <div className="voile-depot">Déposez vos fichiers d'exemple</div>}
      <ErrorMsg error={error} />
      <Composer
        value={description}
        onChange={setDescription}
        onSend={submit}
        sending={sending}
        minLength={5}
        placeholder={
          isAgent
            ? 'Par exemple : un agent qui lit une facture PDF et rend le fournisseur, la date, les montants HT, TVA et TTC.'
            : isWorkflow
            ? 'Par exemple : chaque mois, prendre les CSV de ventes du dossier partagé, faire le total par client dans un Excel, puis archiver les CSV.'
            : mode === 'version'
              ? 'Décrivez la modification souhaitée…'
              : 'Par exemple : fusionne les fichiers en dédoublonnant les factures…'
        }
        files={card.acceptedFiles.length ? files : undefined}
        onFiles={card.acceptedFiles.length ? addFiles : undefined}
        onRemoveFile={(i) => setFiles(files.filter((_, j) => j !== i))}
        accept={card.acceptedFiles.join(',')}
        hint={card.acceptedFiles.length ? 'Glissez vos fichiers ici ou cliquez sur le trombone · Entrée pour envoyer' : undefined}
      />
    </div>
  );
}
