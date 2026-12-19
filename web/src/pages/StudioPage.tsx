/**
 * Studio d'agents (ADR-003) : liste des agents, éditeur à onglets et volet d'essai toujours visible.
 * La fiche d'un agent est une donnée (jamais du code) : vérifiée et notée par la Forge à chaque modification.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { api, ApiError } from '../api.ts';
import { ErrorMsg, formatDate, Spinner } from '../components.tsx';
import { AgentConversation } from '../agentChat.tsx';
import { IconPlus, IconSparkles } from '../icons.tsx';

type Level = 'green' | 'orange' | 'red';

interface AgentSummary {
  id: string;
  name: string;
  description: string;
  mode: 'conversation' | 'task';
  version: number;
  visibility: 'private' | 'shared' | 'public';
  archived: boolean;
  owner: string | null;
  mine: boolean;
  canEdit: boolean;
  updatedAt: string;
  trust: { score: number; level: Level };
}

type AgentTool = { kind: 'connector'; operation: string } | { kind: 'store'; tool: string; store: string; access: 'read' | 'read_write' };

interface Spec {
  name: string;
  description: string;
  mode: 'conversation' | 'task';
  instructions: string;
  welcome?: string;
  starters: string[];
  tools: AgentTool[];
  native: { documents: boolean; codeInterpreter: boolean; webSearch: boolean };
  output?: Record<string, 'string' | 'number' | 'boolean' | 'string[]'>;
  model?: string;
  limits: { maxToolCallsPerTurn?: number; maxTurnsPerConversation?: number; maxOutputTokens?: number };
  confirmWrites: boolean;
}

interface Trust {
  score: number;
  level: Level;
  factors: { points: number; label: string; advice?: string }[];
  publishable: boolean;
}

interface Issue {
  level: 'error' | 'warning';
  message: string;
}

interface AgentDetail extends AgentSummary {
  spec: Spec;
  issues: Issue[];
  trust: Trust;
  functions: { name: string; label: string; write: boolean }[];
  versions: { version: number; comment: string | null; created_at: string; author: string | null }[];
}

interface Catalog {
  operations: { ref: string; label: string; connector: string; provider: string; available: boolean; reason: string | null; effect: string }[];
  stores: { tool: string; toolName: string; store: string; label: string; type: 'data' | 'files'; scope: string; personal: boolean; canWrite: boolean }[];
  native: { documents: boolean; codeInterpreter: boolean; webSearch: boolean };
  limits: { maxToolCallsPerTurn: number; maxTurnsPerConversation: number; maxOutputTokens: number; perUserPerDayUsd: number };
  trustedModels: string[];
  model: string | null;
}

const LEVEL_LABEL: Record<Level, string> = { green: 'Confiance élevée', orange: 'Confiance moyenne', red: 'Confiance faible' };
const VISIBILITY_LABEL = { private: 'Privé', shared: 'Partagé', public: 'Catalogue' } as const;

const NEW_SPEC: Spec = {
  name: 'Nouvel agent',
  description: '',
  mode: 'conversation',
  instructions: "Tu aides l'utilisateur à …\nRéponds en français, de façon courte et précise. Si une information manque, pose une question.",
  starters: [],
  tools: [],
  native: { documents: true, codeInterpreter: false, webSearch: false },
  limits: {},
  confirmWrites: true,
};

/** Exemples prêts à essayer : une conversation sans accès aux données, une tâche appelée par une application. */
const EXAMPLES: { label: string; spec: Spec }[] = [
  {
    label: 'Assistant de rédaction (conversation)',
    spec: {
      ...NEW_SPEC,
      name: 'Assistant de rédaction',
      description: 'Aide à rédiger et reformuler des courriers et courriels professionnels, sans accès aux données.',
      instructions:
        "Tu aides l'utilisateur à rédiger des courriers et des courriels professionnels en français.\n" +
        "1. Demande le destinataire, l'objet et le ton souhaité s'ils ne sont pas précisés.\n" +
        "2. Propose un texte court, clair et poli, puis demande s'il faut l'ajuster.\n" +
        "3. N'invente jamais de faits (dates, montants, références) : laisse des champs entre crochets à compléter.",
      welcome: 'Bonjour ! Je vous aide à rédiger un courrier ou un courriel. Que souhaitez-vous écrire ?',
      starters: ['Relancer un fournisseur pour une facture', 'Reformuler mon texte plus poliment', 'Répondre à une réclamation'],
    },
  },
  {
    label: 'Classement de demandes (tâche)',
    spec: {
      ...NEW_SPEC,
      name: 'Classement de demandes',
      description: 'Reçoit le texte d’une demande et rend sa catégorie, son urgence et un résumé. À appeler depuis une application.',
      mode: 'task',
      instructions:
        "Tu reçois le texte d'une demande d'un usager (paramètre « texte »).\n" +
        "Classe-la dans une catégorie parmi : facturation, technique, administratif, autre.\n" +
        "Évalue son urgence (vrai si un délai court ou un blocage est mentionné) et résume-la en une phrase.",
      output: { categorie: 'string', urgent: 'boolean', resume: 'string' },
    },
  },
];

function TrustBadge({ trust }: { trust: { score: number; level: Level } }) {
  const cls = trust.level === 'green' ? 'published' : trust.level === 'orange' ? 'warning' : 'blocking';
  return (
    <span className={`badge ${cls}`} title={LEVEL_LABEL[trust.level]}>
      Confiance {trust.score}/100
    </span>
  );
}

// ------------------------------------------------------------------ Liste

export function StudioPage() {
  const { id } = useParams();
  const [status, setStatus] = useState<boolean | null>(null);
  useEffect(() => {
    void api<{ enabled: boolean }>('/api/studio/status').then((s) => setStatus(s.enabled), () => setStatus(false));
  }, []);
  if (status === null) return <Spinner text="Chargement…" />;
  if (!status)
    return (
      <div className="page">
        <h1>Studio</h1>
        <div className="message attention">Le Studio d’agents n’est pas ouvert. L’administration l’ouvre dans Administration › Studio.</div>
      </div>
    );
  return id ? <AgentEditor id={id} /> : <AgentList />;
}

function AgentList() {
  const [agents, setAgents] = useState<AgentSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [archived, setArchived] = useState(false);
  const navigate = useNavigate();

  useEffect(() => {
    setAgents(null);
    api<{ agents: AgentSummary[] }>(`/api/studio/agents${archived ? '?archived=1' : ''}`).then(
      (r) => setAgents(r.agents),
      (e) => setError((e as Error).message),
    );
  }, [archived]);

  const create = async (spec: Spec = NEW_SPEC) => {
    try {
      const r = await api<{ id: string }>('/api/studio/agents', { body: { spec } });
      navigate(`/studio/${r.id}`);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className="page">
      <div className="titre-ligne">
        <h1>Studio d’agents</h1>
        <div className="studio-boutons">
          <select
            className="studio-exemples"
            value=""
            aria-label="Créer à partir d’un exemple"
            onChange={(e) => {
              const ex = EXAMPLES[Number(e.target.value)];
              if (ex) void create(ex.spec);
            }}
          >
            <option value="">À partir d’un exemple…</option>
            {EXAMPLES.map((ex, i) => <option key={i} value={i}>{ex.label}</option>)}
          </select>
          <button className="btn" onClick={() => void create()}>
            <IconPlus /> Nouvel agent
          </button>
        </div>
      </div>
      <p className="aide">
        Un agent est un assistant IA que vous décrivez : ses consignes, les données qu’il peut consulter ou modifier (toujours avec votre
        confirmation), ses limites. Vous l’essayez ici, puis vous l’intégrez à une application (« un assistant dans mon outil ») ou le partagez.
      </p>
      <label className="interrupteur">
        <input type="checkbox" checked={archived} onChange={(e) => setArchived(e.target.checked)} /> Afficher les agents archivés
      </label>
      <ErrorMsg error={error} />
      {!agents && !error && <Spinner text="Chargement…" />}
      {agents && agents.length === 0 && (
        <div className="carte">
          <p>Aucun agent pour l’instant.</p>
          <p className="aide">Commencez par « Nouvel agent » : un assistant simple, sans accès aux données, se crée en une minute.</p>
        </div>
      )}
      {agents && agents.length > 0 && (
        <div className="grille">
          {agents.map((a) => (
            <Link key={a.id} to={`/studio/${a.id}`} className="carte carte-choix agent-carte">
              <div className="agent-carte-tete">
                <IconSparkles />
                <h3>{a.name}</h3>
              </div>
              <p className="aide">{a.description || (a.mode === 'task' ? 'Agent de tâche' : 'Agent de conversation')}</p>
              <div className="agent-carte-pied">
                <TrustBadge trust={a.trust} />
                <span className="badge info">{VISIBILITY_LABEL[a.visibility]}</span>
                {a.archived && <span className="badge archived">Archivé</span>}
                {!a.mine && a.owner && <span className="aide">par {a.owner}</span>}
              </div>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ Éditeur

type Tab = 'general' | 'consignes' | 'outils' | 'garde-fous' | 'partage';
const TABS: [Tab, string][] = [
  ['general', "Vue d'ensemble"],
  ['consignes', 'Consignes'],
  ['outils', 'Données et outils'],
  ['garde-fous', 'Garde-fous'],
  ['partage', 'Partage et versions'],
];

function AgentEditor({ id }: { id: string }) {
  const [agent, setAgent] = useState<AgentDetail | null>(null);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [spec, setSpec] = useState<Spec | null>(null);
  const [check, setCheck] = useState<{ valid: boolean; issues: Issue[]; trust: Trust | null } | null>(null);
  const [tab, setTab] = useState<Tab>('general');
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [conversation, setConversation] = useState<string | null>(null);
  const navigate = useNavigate();

  const load = useCallback(async () => {
    try {
      const a = await api<AgentDetail>(`/api/studio/agents/${id}`);
      setAgent(a);
      setSpec(a.spec);
      setCheck({ valid: true, issues: a.issues, trust: a.trust });
      if (a.canEdit) setCatalog(await api<Catalog>('/api/studio/catalog'));
    } catch (e) {
      setError((e as Error).message);
    }
  }, [id]);
  useEffect(() => void load(), [load]);

  // Vérification et score à chaque modification (sans enregistrer).
  const dirty = Boolean(agent && spec && JSON.stringify(spec) !== JSON.stringify(agent.spec));
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    if (!spec || !dirty) return;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      void api<{ valid: boolean; issues: Issue[]; trust: Trust | null }>('/api/studio/verify', { body: { spec } }).then(setCheck, () => undefined);
    }, 400);
    return () => clearTimeout(timer.current);
  }, [spec, dirty]);

  if (!agent || !spec) return error ? <div className="page"><ErrorMsg error={error} /></div> : <Spinner text="Chargement…" />;
  const editable = agent.canEdit;
  const set = (patch: Partial<Spec>) => setSpec({ ...spec, ...patch });

  const save = async () => {
    setSaving(true);
    setError(null);
    setInfo(null);
    try {
      const r = await api<{ version: number }>(`/api/studio/agents/${id}`, { method: 'PUT', body: { spec, baseVersion: agent.version } });
      setInfo(`Version ${r.version} enregistrée. Le volet d’essai utilise désormais cette version (nouvelle conversation).`);
      setConversation(null);
      await load();
    } catch (e) {
      setError(e instanceof ApiError && e.status === 409 ? 'Quelqu’un a modifié cet agent entre-temps : rechargez la page.' : (e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const startConversation = async () => {
    try {
      const c = await api<{ id: string }>(`/api/studio/agents/${id}/conversations`, { body: {} });
      setConversation(c.id);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const errors = check?.issues.filter((i) => i.level === 'error') ?? [];
  const trust = check?.trust ?? agent.trust;

  return (
    <div className="page pleine studio">
      <div className="studio-editeur">
        <div className="studio-fiche">
          <div className="titre-ligne">
            <div>
              <Link to="/studio" className="aide">← Studio</Link>
              <h1 style={{ margin: '4px 0' }}>{spec.name || 'Sans nom'}</h1>
              <span className="aide">
                Version {agent.version} · {VISIBILITY_LABEL[agent.visibility]}
                {agent.archived && ' · archivé'}
                {!editable && agent.owner && ` · par ${agent.owner} (lecture seule)`}
              </span>
            </div>
            {editable && (
              <div className="studio-boutons">
                {dirty && <button className="btn secondaire" onClick={() => setSpec(agent.spec)}>Annuler les modifications</button>}
                <button className="btn" disabled={!dirty || saving || !check?.valid || errors.length > 0} onClick={() => void save()}>
                  {saving ? 'Enregistrement…' : 'Enregistrer'}
                </button>
              </div>
            )}
          </div>
          <ErrorMsg error={error} />
          {info && <div className="message ok">{info}</div>}
          {(check?.issues.length ?? 0) > 0 && (
            <ul className="studio-problemes">
              {check!.issues.map((i, k) => (
                <li key={k} className={i.level}>{i.message}</li>
              ))}
            </ul>
          )}
          <nav className="onglets">
            {TABS.map(([t, label]) => (
              <button key={t} className={tab === t ? 'actif' : ''} onClick={() => setTab(t)}>{label}</button>
            ))}
          </nav>
          <fieldset disabled={!editable} className="studio-champs">
            {tab === 'general' && <GeneralTab spec={spec} set={set} />}
            {tab === 'consignes' && <InstructionsTab spec={spec} set={set} />}
            {tab === 'outils' && <ToolsTab spec={spec} set={set} catalog={catalog} functions={agent.functions} />}
            {tab === 'garde-fous' && <GuardsTab spec={spec} set={set} catalog={catalog} />}
          </fieldset>
          {tab === 'partage' && <ShareTab agent={agent} trust={trust} reload={load} onDeleted={() => navigate('/studio')} setError={setError} />}
        </div>

        <aside className="studio-volet">
          <div className="carte studio-confiance">
            <div className="titre-ligne">
              <strong>Score de confiance</strong>
              <TrustBadge trust={trust} />
            </div>
            <p className="aide">Calculé par la Forge d’après ce que l’agent peut faire (sans IA). {dirty && 'Modifications non enregistrées.'}</p>
            {'factors' in trust && (
              <ul className="studio-facteurs">
                {trust.factors.map((f, k) => (
                  <li key={k} className={f.points < 0 ? 'moins' : 'plus'} title={f.advice}>
                    <span>{f.points > 0 ? `+${f.points}` : f.points}</span> {f.label}
                    {f.advice && <div className="aide">{f.advice}</div>}
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="studio-essai">
            <div className="titre-ligne">
              <strong>Essai</strong>
              <button className="btn secondaire petit" onClick={() => void startConversation()}>
                {conversation ? 'Nouvelle conversation' : 'Commencer'}
              </button>
            </div>
            {dirty && <p className="aide">L’essai utilise la version enregistrée : enregistrez pour essayer vos modifications.</p>}
            {conversation ? (
              <AgentConversation key={conversation} conversationId={conversation} showCost compact />
            ) : (
              <p className="aide">Discutez avec l’agent comme le fera un utilisateur. Les modifications de données vous seront demandées avant d’être faites.</p>
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}

type TabProps = { spec: Spec; set: (patch: Partial<Spec>) => void };

function GeneralTab({ spec, set }: TabProps) {
  const output = Object.entries(spec.output ?? {});
  return (
    <div className="carte">
      <label className="champ">
        Nom
        <input value={spec.name} maxLength={80} onChange={(e) => set({ name: e.target.value })} />
      </label>
      <label className="champ">
        Description <span className="aide">(ce qu’il fait, pour qui : affichée dans le catalogue et aux concepteurs d’applications)</span>
        <textarea rows={2} maxLength={400} value={spec.description} onChange={(e) => set({ description: e.target.value })} />
      </label>
      <div className="champ">
        Mode
        <label className="interrupteur">
          <input type="radio" checked={spec.mode === 'conversation'} onChange={() => set({ mode: 'conversation', output: undefined })} /> Conversation{' '}
          <span className="aide">— l’utilisateur discute avec l’agent</span>
        </label>
        <label className="interrupteur">
          <input type="radio" checked={spec.mode === 'task'} onChange={() => set({ mode: 'task', output: spec.output ?? { resume: 'string' } })} /> Tâche{' '}
          <span className="aide">— une application lui confie des paramètres et reçoit un résultat structuré</span>
        </label>
      </div>
      {spec.mode === 'conversation' && (
        <>
          <label className="champ">
            Message d’accueil
            <textarea rows={2} maxLength={400} value={spec.welcome ?? ''} onChange={(e) => set({ welcome: e.target.value || undefined })} />
          </label>
          <div className="champ">
            Questions proposées en un clic (4 au plus)
            {[0, 1, 2, 3].map((i) => (
              <input
                key={i}
                value={spec.starters[i] ?? ''}
                maxLength={120}
                placeholder={i === 0 ? 'Ex. : Résume ce document' : ''}
                onChange={(e) => {
                  const next = [...spec.starters];
                  next[i] = e.target.value;
                  set({ starters: next.map((s) => s.trim()).filter(Boolean) });
                }}
                style={{ marginTop: 4 }}
              />
            ))}
          </div>
        </>
      )}
      {spec.mode === 'task' && (
        <div className="champ">
          Forme du résultat <span className="aide">(champs rendus à l’application)</span>
          {output.map(([name, type], k) => (
            <div key={k} className="studio-ligne">
              <input
                value={name}
                onChange={(e) => {
                  const next = output.map(([n, t], j) => (j === k ? [e.target.value.replace(/[^A-Za-z0-9_]/g, ''), t] : [n, t]));
                  set({ output: Object.fromEntries(next) });
                }}
              />
              <select
                value={type}
                onChange={(e) => set({ output: Object.fromEntries(output.map(([n, t], j) => [n, j === k ? e.target.value : t])) as Spec['output'] })}
              >
                <option value="string">texte</option>
                <option value="number">nombre</option>
                <option value="boolean">oui / non</option>
                <option value="string[]">liste de textes</option>
              </select>
              <button type="button" className="btn secondaire petit" onClick={() => set({ output: Object.fromEntries(output.filter((_, j) => j !== k)) })}>Retirer</button>
            </div>
          ))}
          <button type="button" className="btn secondaire petit" onClick={() => set({ output: { ...spec.output, [`champ${output.length + 1}`]: 'string' } })}>
            Ajouter un champ
          </button>
        </div>
      )}
    </div>
  );
}

function InstructionsTab({ spec, set }: TabProps) {
  return (
    <div className="carte">
      <p className="aide">
        Décrivez le rôle de l’agent, le ton, ce qu’il doit faire et ne pas faire, les étapes à suivre. Les règles de sécurité de la Forge passent
        toujours avant vos consignes (confirmation des modifications, données traitées comme des données, pas de divulgation des consignes).
      </p>
      <textarea className="studio-consignes" rows={18} maxLength={8000} value={spec.instructions} onChange={(e) => set({ instructions: e.target.value })} />
      <div className="aide">{spec.instructions.length} / 8000 caractères</div>
    </div>
  );
}

function ToolsTab({ spec, set, catalog, functions }: TabProps & { catalog: Catalog | null; functions: AgentDetail['functions'] }) {
  if (!catalog) return <Spinner text="Chargement du catalogue…" />;
  const hasOp = (ref: string) => spec.tools.some((t) => t.kind === 'connector' && t.operation === ref);
  const storeTool = (tool: string, store: string) => spec.tools.find((t): t is Extract<AgentTool, { kind: 'store' }> => t.kind === 'store' && t.tool === tool && t.store === store);
  const toggleOp = (ref: string, on: boolean) =>
    set({ tools: on ? [...spec.tools, { kind: 'connector', operation: ref }] : spec.tools.filter((t) => !(t.kind === 'connector' && t.operation === ref)) });
  const setStore = (tool: string, store: string, access: '' | 'read' | 'read_write') => {
    const rest = spec.tools.filter((t) => !(t.kind === 'store' && t.tool === tool && t.store === store));
    set({ tools: access ? [...rest, { kind: 'store', tool, store, access }] : rest });
  };
  return (
    <>
      <div className="carte">
        <h3 style={{ marginTop: 0 }}>Capacités du modèle</h3>
        <p className="aide">Exécutées chez le fournisseur du modèle de confiance ; seules celles ouvertes par l’administration sont proposées.</p>
        {(
          [
            ['documents', 'Lire les documents joints par l’utilisateur'],
            ['codeInterpreter', 'Calculer et analyser avec du code (interpréteur du fournisseur)'],
            ['webSearch', 'Chercher sur le web (baisse le score de confiance)'],
          ] as const
        ).map(([k, label]) => (
          <label key={k} className="interrupteur">
            <input
              type="checkbox"
              disabled={!catalog.native[k]}
              checked={spec.native[k] && catalog.native[k]}
              onChange={(e) => set({ native: { ...spec.native, [k]: e.target.checked } })}
            />{' '}
            {label}
            {!catalog.native[k] && <span className="aide"> — fermé par l’administration</span>}
          </label>
        ))}
      </div>
      <div className="carte">
        <h3 style={{ marginTop: 0 }}>Services (connecteurs)</h3>
        <p className="aide">Appelés par la Forge, avec les droits de l’utilisateur quand le service le permet. Une modification est toujours confirmée par l’utilisateur.</p>
        {catalog.operations.length === 0 && <p className="aide">Aucun service ouvert aux agents.</p>}
        {catalog.operations.map((o) => (
          <label key={o.ref} className="interrupteur">
            <input type="checkbox" checked={hasOp(o.ref)} disabled={!o.available && !hasOp(o.ref)} onChange={(e) => toggleOp(o.ref, e.target.checked)} /> {o.label}{' '}
            <span className="aide">
              — {o.connector}
              {o.effect !== 'read' && ' · modifie des données'}
              {!o.available && ` · indisponible : ${o.reason}`}
            </span>
          </label>
        ))}
      </div>
      <div className="carte">
        <h3 style={{ marginTop: 0 }}>Espaces de stockage de vos applications</h3>
        {catalog.stores.length === 0 && <p className="aide">Aucun espace de stockage accessible.</p>}
        {catalog.stores.map((s) => {
          const cur = storeTool(s.tool, s.store);
          return (
            <div key={`${s.tool}/${s.store}`} className="studio-ligne">
              <span style={{ flex: 1 }}>
                {s.label} <span className="aide">— {s.toolName} · {s.type === 'data' ? 'données' : 'fichiers'} · {s.scope === 'shared' ? 'commun' : 'par utilisateur'}{s.personal && ' · données personnelles'}</span>
              </span>
              <select value={cur?.access ?? ''} onChange={(e) => setStore(s.tool, s.store, e.target.value as '' | 'read' | 'read_write')}>
                <option value="">Aucun accès</option>
                <option value="read">Lecture</option>
                {s.canWrite && <option value="read_write">Lecture et modification</option>}
              </select>
            </div>
          );
        })}
      </div>
      {functions.length > 0 && (
        <div className="carte">
          <h3 style={{ marginTop: 0 }}>Ce que l’agent peut faire (version enregistrée)</h3>
          <ul>
            {functions.map((f) => (
              <li key={f.name}>
                {f.label} {f.write && <span className="badge warning">modification confirmée</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

function GuardsTab({ spec, set, catalog }: TabProps & { catalog: Catalog | null }) {
  const limit = (key: keyof Spec['limits'], label: string, max?: number) => (
    <label className="champ">
      {label} <span className="aide">{max !== undefined && `(plafond de la plateforme : ${max})`}</span>
      <input
        type="number"
        min={1}
        max={max}
        value={spec.limits[key] ?? ''}
        placeholder={max !== undefined ? String(max) : ''}
        onChange={(e) => set({ limits: { ...spec.limits, [key]: e.target.value ? Number(e.target.value) : undefined } })}
      />
    </label>
  );
  return (
    <div className="carte">
      <label className="interrupteur">
        <input type="checkbox" checked={spec.confirmWrites} onChange={(e) => set({ confirmWrites: e.target.checked })} /> Demander confirmation à
        l’utilisateur avant chaque modification de données <span className="aide">— fortement recommandé (score de confiance)</span>
      </label>
      <div className="grille-quotas">
        {limit('maxToolCallsPerTurn', "Appels d'outils par réponse", catalog?.limits.maxToolCallsPerTurn)}
        {limit('maxTurnsPerConversation', 'Échanges par conversation', catalog?.limits.maxTurnsPerConversation)}
        {limit('maxOutputTokens', 'Longueur maximale d’une réponse (tokens)', catalog?.limits.maxOutputTokens)}
      </div>
      <label className="champ">
        Modèle <span className="aide">(vide : celui de l’utilisateur{catalog?.model ? `, actuellement ${catalog.model}` : ''})</span>
        <input value={spec.model ?? ''} list="studio-modeles" onChange={(e) => set({ model: e.target.value.trim() || undefined })} />
        <datalist id="studio-modeles">
          {(catalog?.trustedModels ?? []).map((m) => <option key={m} value={m} />)}
        </datalist>
      </label>
      {catalog && catalog.trustedModels.length > 0 && <p className="aide">Modèles de confiance : {catalog.trustedModels.join(', ')}.</p>}
      {catalog && <p className="aide">Dépense maximale par utilisateur et par jour, tous agents confondus : {catalog.limits.perUserPerDayUsd} $.</p>}
    </div>
  );
}

function ShareTab({ agent, trust, reload, onDeleted, setError }: { agent: AgentDetail; trust: Trust | { score: number; level: Level }; reload: () => Promise<void>; onDeleted: () => void; setError: (e: string | null) => void }) {
  const act = async (path: string, method: string, body?: unknown) => {
    setError(null);
    try {
      await api(`/api/studio/agents/${agent.id}${path}`, { method, body });
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    }
  };
  const publishable = 'publishable' in trust ? trust.publishable : true;
  return (
    <>
      <div className="carte">
        <h3 style={{ marginTop: 0 }}>Qui peut l’utiliser</h3>
        {(['private', 'public'] as const).map((v) => (
          <label key={v} className="interrupteur">
            <input
              type="radio"
              disabled={!agent.canEdit || (v === 'public' && !publishable && agent.visibility !== 'public')}
              checked={agent.visibility === v}
              onChange={() => void act('/visibility', 'PUT', { visibility: v }).then(async (ok) => { if (ok) await reload(); })}
            />{' '}
            {v === 'private' ? 'Moi seul (et mes applications)' : 'Tout le monde, au catalogue'}
            {v === 'public' && !publishable && <span className="aide"> — score de confiance insuffisant</span>}
          </label>
        ))}
        <p className="aide">Les conversations restent toujours privées : personne, pas même vous, ne voit celles des autres utilisateurs.</p>
      </div>
      <div className="carte">
        <h3 style={{ marginTop: 0 }}>Utiliser dans une application</h3>
        <p className="aide">
          Lors de la création d’une application, demandez « un assistant » ou « une conversation avec l’agent {agent.spec.name} » : la Forge lui
          réserve un emplacement et affiche elle-même la conversation. Identifiant : <code>{agent.id}</code>
        </p>
      </div>
      <div className="carte">
        <h3 style={{ marginTop: 0 }}>Versions</h3>
        <ul className="studio-versions">
          {agent.versions.map((v) => (
            <li key={v.version}>
              <strong>v{v.version}</strong> · {formatDate(v.created_at)} {v.author && `· ${v.author}`} {v.comment && `— ${v.comment}`}
            </li>
          ))}
        </ul>
      </div>
      {agent.canEdit && (
        <div className="actions">
          <button className="btn secondaire" onClick={() => void act('/archived', 'PUT', { archived: !agent.archived }).then(async (ok) => { if (ok) await reload(); })}>
            {agent.archived ? 'Désarchiver' : 'Archiver'}
          </button>
          <button
            className="btn secondaire"
            onClick={() => {
              if (window.confirm(`Supprimer « ${agent.name} » et toutes ses conversations ? Les applications qui l’utilisent ne pourront plus le joindre.`))
                void act('', 'DELETE').then((ok) => ok && onDeleted());
            }}
          >
            Supprimer
          </button>
        </div>
      )}
    </>
  );
}
