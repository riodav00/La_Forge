/**
 * Studio d'agents (ADR-003) : page d'un agent disposée comme celle d'une application (essai au centre, volet à droite).
 * La fiche d'un agent est une donnée (jamais du code) : vérifiée et notée par la Forge à chaque modification.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, Navigate, useNavigate, useParams } from 'react-router-dom';
import { api, ApiError } from '../api.ts';
import { ErrorMsg, formatDate, Spinner } from '../components.tsx';
import { VisibilityPicker } from './SessionPage.tsx';
import { AgentConversation } from '../agentChat.tsx';
import { AgentAccessPanel } from './agentAccess.tsx';
import { CardIcon, IconArrowLeft, IconBook, IconHistory, IconList, IconMessage, IconMore, IconRotate, IconSettings, IconShieldCheck, IconSparkles, IconX } from '../icons.tsx';
import { ChecksPanel } from './agentChecks.tsx';
import { StructuredTrial } from './agentTrial.tsx';
import { AgentAssistant } from './agentAssistant.tsx';
import { AgentDocPanel } from './agentDocs.tsx';
import { AgentUsagePanel } from '../usage.tsx';
import { ImpactPanel, type AgentImpact } from './agentImpact.tsx';
import { ShapeEditor, type OutputShape } from './agentShape.tsx';

type Level = 'green' | 'orange' | 'red';

/** Usages d'un agent, cumulables : conversation avec une personne, résultat structuré pour une application. */
export interface AgentUsages {
  conversation: boolean;
  structured: boolean;
}

/** « Conversation », « Résultat structuré » ou les deux (badges, listes). */
export function usageLabel(u: AgentUsages): string {
  return [u.conversation ? 'Conversation' : '', u.structured ? 'Résultat structuré' : ''].filter(Boolean).join(' + ');
}

export interface AgentSummary {
  id: string;
  name: string;
  description: string;
  usages: AgentUsages;
  version: number;
  visibility: 'private' | 'shared' | 'public';
  archived: boolean;
  owner: string | null;
  mine: boolean;
  canEdit: boolean;
  updatedAt: string;
  trust: { score: number; level: Level };
  /** Retiré du catalogue par le rejeu des contrôles : la raison (concepteur seulement). */
  statusReason?: string | null;
}

type AgentTool = { kind: 'connector'; operation: string } | { kind: 'mcp'; tool: string } | { kind: 'store'; tool: string; store: string; access: 'read' | 'read_write' };

export interface AgentSpec {
  name: string;
  description: string;
  usages: AgentUsages;
  instructions: string;
  notes: { conversation?: string; structured?: string };
  welcome?: string;
  starters: string[];
  tools: AgentTool[];
  native: { documents: boolean; codeInterpreter: boolean; webSearch: boolean };
  output?: OutputShape;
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
  spec: AgentSpec;
  issues: Issue[];
  trust: Trust;
  functions: { name: string; label: string; write: boolean }[];
  versions: { version: number; comment: string | null; created_at: string; author: string | null }[];
  shares: { user_id: number | null; group_id: number | null }[];
  checks: { required: boolean; passed: boolean } | null;
}

interface Catalog {
  operations: { ref: string; label: string; connector: string; provider: string; available: boolean; reason: string | null; effect: string }[];
  stores: { tool: string; toolName: string; store: string; label: string; type: 'data' | 'files'; scope: string; personal: boolean; canWrite: boolean }[];
  /** Outils des serveurs MCP revus et ouverts par l'administration. */
  mcp?: { ref: string; label: string; server: string; description: string; available: boolean; reason: string | null; effect: 'read' | 'write'; userAuthorization: boolean }[];
  native: { documents: boolean; codeInterpreter: boolean; webSearch: boolean };
  limits: { maxToolCallsPerTurn: number; maxTurnsPerConversation: number; maxOutputTokens: number; perUserPerDayUsd: number };
  trustedModels: string[];
  /** Modèle que la Forge donne aux agents (sans interpréteur, avec interpréteur). */
  model: string | null;
  modelCode?: string | null;
}

const LEVEL_LABEL: Record<Level, string> = { green: 'Confiance élevée', orange: 'Confiance moyenne', red: 'Confiance faible' };
const VISIBILITY_LABEL = { private: 'Privé', shared: 'Partagé', public: 'Catalogue' } as const;

export const NEW_SPEC: AgentSpec = {
  name: 'Nouvel agent',
  description: '',
  usages: { conversation: true, structured: false },
  notes: {},
  instructions: "Tu aides l'utilisateur à …\nRéponds en français, de façon courte et précise. Si une information manque, pose une question.",
  starters: [],
  tools: [],
  native: { documents: true, codeInterpreter: false, webSearch: false },
  limits: {},
  confirmWrites: true,
};

/** Exemples prêts à essayer : une conversation sans accès aux données, un résultat structuré interrogeable aussi en conversation. */
export const AGENT_EXAMPLES: { label: string; spec: AgentSpec }[] = [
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
    label: 'Classement de demandes (résultat structuré et conversation)',
    spec: {
      ...NEW_SPEC,
      name: 'Classement de demandes',
      description: 'Reçoit le texte d’une demande et rend sa catégorie, son urgence et un résumé. À appeler depuis une application.',
      usages: { conversation: true, structured: true },
      instructions:
        "Tu reçois le texte d'une demande d'un usager (paramètre « texte »).\n" +
        "Classe-la dans une catégorie parmi : facturation, technique, administratif, autre.\n" +
        "Évalue son urgence (vrai si un délai court ou un blocage est mentionné) et résume-la en une phrase.",
      output: { categorie: 'string', urgent: 'boolean', resume: 'string' },
    },
  },
];

export function TrustBadge({ trust }: { trust: { score: number; level: Level } }) {
  const cls = trust.level === 'green' ? 'published' : trust.level === 'orange' ? 'warning' : 'blocking';
  return (
    <span className={`badge ${cls}`} title={LEVEL_LABEL[trust.level]}>
      Confiance {trust.score}/100
    </span>
  );
}

export function StudioPage() {
  const { id, draftId } = useParams();
  const [status, setStatus] = useState<boolean | null>(null);
  useEffect(() => {
    void api<{ enabled: boolean }>('/api/studio/status').then((s) => setStatus(s.enabled), () => setStatus(false));
  }, []);
  if (status === null) return <Spinner text="Chargement…" />;
  if (!status)
    return (
      <div className="page">
        <h1>Agents IA</h1>
        <div className="message attention">Les agents IA ne sont pas ouverts. L’administration les ouvre dans Administration › Agents IA.</div>
      </div>
    );
  if (draftId) return <AgentDraftPage draftId={draftId} />;
  return id ? <AgentEditor id={id} /> : <Navigate to="/?type=agents" replace />;
}

// ------------------------------------------------------------------ Éditeur

/**
 * Même disposition que la page d'une application : barre en haut (nom, version, score de confiance en pastille),
 * l'agent à l'essai au centre, et un volet à droite pour le modifier (assistant, réglages), voir sa confiance, sa
 * documentation, ses versions et son partage.
 */
type Panel = 'assistant' | 'reglages' | 'confiance' | 'controles' | 'bilan' | 'documentation' | 'versions' | 'infos';
type Section = 'general' | 'consignes' | 'outils' | 'garde-fous';
const SECTIONS: [Section, string][] = [
  ['general', "Vue d'ensemble"],
  ['consignes', 'Consignes'],
  ['outils', 'Données et outils'],
  ['garde-fous', 'Garde-fous'],
];

function AgentEditor({ id }: { id: string }) {
  const [agent, setAgent] = useState<AgentDetail | null>(null);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [spec, setSpec] = useState<AgentSpec | null>(null);
  const [check, setCheck] = useState<{ valid: boolean; issues: Issue[]; trust: Trust | null } | null>(null);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [section, setSection] = useState<Section>('general');
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [impact, setImpact] = useState<AgentImpact | null>(null);
  const [conversation, setConversation] = useState<string | null>(null);
  const [height, setHeight] = useState(600);
  const zone = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();

  const load = useCallback(async () => {
    try {
      const a = await api<AgentDetail>(`/api/studio/agents/${id}`);
      setAgent(a);
      setSpec(a.spec);
      setCheck({ valid: true, issues: a.issues, trust: a.trust });
      setPanel((p) => p ?? (a.canEdit ? 'assistant' : 'documentation'));
      if (a.canEdit) setCatalog(await api<Catalog>('/api/studio/catalog'));
    } catch (e) {
      setError((e as Error).message);
    }
  }, [id]);
  useEffect(() => void load(), [load]);
  /** Statut des contrôles (onglet « Contrôles ») : relu sans toucher à la fiche en cours d'édition. */
  const refreshChecks = useCallback(() => {
    void api<AgentDetail>(`/api/studio/agents/${id}`).then((a) => setAgent((cur) => (cur && cur.version === a.version ? { ...cur, checks: a.checks } : cur)), () => undefined);
  }, [id]);

  // Essai : on reprend la dernière conversation d'essai de la version en cours, sinon on en ouvre une.
  const version = agent?.version;
  const canChat = agent?.spec.usages.conversation ?? false;
  const canRun = agent?.spec.usages.structured ?? false;
  // Essai : conversation, ou résultat structuré (ce que recevra une application) ; les deux si la fiche les ouvre.
  const [trial, setTrial] = useState<'conversation' | 'structured'>('conversation');
  const shownTrial = !canChat ? 'structured' : !canRun ? 'conversation' : trial;
  useEffect(() => {
    if (!version || !canChat) return;
    let gone = false;
    void (async () => {
      try {
        const r = await api<{ conversations: { id: string; channel: string; agent_version: number }[] }>(`/api/studio/agents/${id}/conversations`);
        const same = r.conversations.find((c) => c.channel === 'studio' && c.agent_version === version);
        const c = same ?? (await api<{ id: string }>(`/api/studio/agents/${id}/conversations`, { body: {} }));
        if (!gone) setConversation(c.id);
      } catch (e) {
        if (!gone) setError((e as Error).message);
      }
    })();
    return () => {
      gone = true;
    };
  }, [id, version, canChat]);

  // L'espace occupe la hauteur de la fenêtre sous l'en-tête, comme celui d'une application.
  useEffect(() => {
    const resize = () => {
      if (zone.current) setHeight(Math.max(420, window.innerHeight - zone.current.getBoundingClientRect().top - window.scrollY));
    };
    resize();
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, [agent, error]);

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

  if (!agent || !spec) return <div className="page">{error ? <ErrorMsg error={error} /> : <Spinner text="Chargement…" />}</div>;
  const editable = agent.canEdit;
  const set = (patch: Partial<AgentSpec>) => setSpec({ ...spec, ...patch });
  const toggle = (p: Panel) => setPanel(panel === p ? null : p);

  const save = async (confirmImpact = false) => {
    setSaving(true);
    setError(null);
    setInfo(null);
    try {
      // Impact d'abord : si la fiche casse des workflows ou des applications, on le montre et on demande confirmation.
      if (!confirmImpact) {
        const r = await api<{ impact: AgentImpact | null }>(`/api/studio/agents/${id}/impact`, { body: { spec } });
        if (r.impact?.breaking || r.impact?.newAccess) {
          setImpact(r.impact);
          return;
        }
      }
      const r = await api<{ version: number }>(`/api/studio/agents/${id}`, { method: 'PUT', body: { spec, baseVersion: agent.version, confirmImpact } });
      setImpact(null);
      setInfo(`Version ${r.version} enregistrée : l’essai repart avec cette version.`);
      await load();
    } catch (e) {
      setError(e instanceof ApiError && e.status === 409 && e.code !== 'impact' ? 'Quelqu’un a modifié cet agent entre-temps : rechargez la page.' : (e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const restart = async () => {
    try {
      const c = await api<{ id: string }>(`/api/studio/agents/${id}/conversations`, { body: {} });
      setConversation(c.id);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const errors = check?.issues.filter((i) => i.level === 'error') ?? [];
  const trust = check?.trust ?? agent.trust;
  const tab = (p: Panel, label: string, title?: string) => (
    <button className={panel === p ? 'actif' : ''} aria-label={title} onClick={() => setPanel(p)}>{label}</button>
  );
  const icon = (p: Panel, title: string, children: ReactNode) => (
    <button className={`btn icone${panel === p ? ' actif' : ''}`} title={title} aria-label={title} onClick={() => toggle(p)}>{children}</button>
  );

  return (
    <div ref={zone} className="espace-outil espace-agent" style={{ height }}>
      <div className="barre-outil">
        <Link to="/?type=agents" title="Retour à mes outils"><IconArrowLeft /></Link>
        <CardIcon id="agent" />
        <strong className="nom">{spec.name || 'Sans nom'}</strong>
        <span className="badge">v{agent.version}</span>
        <span className="badge info">{VISIBILITY_LABEL[agent.visibility]}</span>
        {agent.archived && <span className="badge archived">Archivé</span>}
        {!editable && agent.owner && <span className="aide">par {agent.owner} · lecture seule</span>}
        <span className="espace" />
        {dirty && (
          <>
            <span className="badge warning">Modifications non enregistrées</span>
            <button className="btn secondaire petit" onClick={() => { setSpec(agent.spec); setImpact(null); }}>Annuler</button>
            <button className="btn petit" disabled={saving || !check?.valid || errors.length > 0} onClick={() => void save()}>
              {saving ? 'Enregistrement…' : 'Enregistrer'}
            </button>
          </>
        )}
        <button
          className={`btn icone pastille-confiance${panel === 'confiance' ? ' actif' : ''}`}
          title={`${LEVEL_LABEL[trust.level]} (${trust.score}/100) : voir le détail`}
          onClick={() => toggle('confiance')}
        >
          <span className={`feu ${trust.level}`} /> {trust.score}
        </button>
        {editable && icon('assistant', 'Modifier en discutant avec l’assistant', <IconMessage />)}
        {editable && icon('reglages', 'Réglages : consignes, données et outils, garde-fous', <IconSettings />)}
        {editable && icon('controles', agent.checks?.passed ? 'Contrôles passés pour cette version' : 'Contrôles avant publication : cas d’essai et attaques', <IconShieldCheck />)}
        {icon('documentation', 'Documentation et fiche technico-fonctionnelle', <IconBook />)}
        {icon('versions', 'Historique des versions', <IconHistory />)}
        {icon('infos', 'Partage, intégration dans une application, archivage', <IconMore />)}
      </div>

      <div className="corps-outil">
        <div className="zone-cadre zone-essai">
          {error && <ErrorMsg error={error} />}
          {info && <div className="message ok">{info}</div>}
          {agent.statusReason && agent.visibility !== 'public' && (
            <div className="message attention">{agent.statusReason} Corrigez l’agent ou ses cas d’essai (onglet « Contrôles »), puis republiez-le (onglet « Infos »).</div>
          )}
          {impact && dirty && (
            <>
              <ImpactPanel impact={impact} />
              <div className="actions" style={{ marginTop: 0 }}>
                <button className="btn secondaire petit" onClick={() => setImpact(null)}>Revenir à la fiche</button>
                <button className="btn petit" disabled={saving} onClick={() => void save(true)}>Enregistrer quand même</button>
              </div>
            </>
          )}
          <div className="essai-tete">
            <strong>Essai</strong>
            {canChat && canRun && (
              <div className="bascule-affichage" role="group" aria-label="Usage essayé">
                <button type="button" aria-pressed={shownTrial === 'conversation'} className={shownTrial === 'conversation' ? 'actif' : ''} onClick={() => setTrial('conversation')}>
                  <IconMessage /> Conversation
                </button>
                <button type="button" aria-pressed={shownTrial === 'structured'} className={shownTrial === 'structured' ? 'actif' : ''} onClick={() => setTrial('structured')}>
                  <IconList /> Résultat structuré
                </button>
              </div>
            )}
            <span className="aide">
              {dirty
                ? 'L’essai utilise la version enregistrée : enregistrez pour essayer vos modifications.'
                : shownTrial === 'conversation'
                  ? `Version ${agent.version}, comme la verra un utilisateur. Les modifications de données vous sont demandées avant d’être faites.`
                  : `Version ${agent.version} : exactement ce que recevra une application qui lui confie cette demande.`}
            </span>
            <span className="espace" />
            {shownTrial === 'conversation' && <button className="btn secondaire petit" onClick={() => void restart()}><IconRotate /> Nouvelle conversation</button>}
          </div>
          {shownTrial === 'structured' ? (
            <StructuredTrial key={agent.version} agentId={id} output={agent.spec.output} documents={agent.spec.native.documents} />
          ) : conversation ? (
            <AgentConversation key={conversation} conversationId={conversation} showCost />
          ) : (
            <Spinner text="Ouverture de l’essai…" />
          )}
        </div>
        <AgentAccessPanel agentId={id} version={agent.version} />

        {panel && (
          <aside className="volet volet-agent" aria-label="Détails de l'agent">
            <div className="onglets" style={{ marginBottom: 12 }}>
              {editable && tab('assistant', 'Assistant')}
              {editable && tab('reglages', 'Réglages')}
              {tab('confiance', 'Confiance')}
              {editable && tab('controles', 'Contrôles')}
              {editable && tab('bilan', 'Bilan IA', 'Ce que coûte l’agent, et par où')}
              {tab('documentation', 'Doc', 'Documentation et fiche technico-fonctionnelle')}
              {tab('versions', 'Versions')}
              {tab('infos', 'Infos')}
              <span className="espace" />
              <button title="Fermer" aria-label="Fermer" onClick={() => setPanel(null)}><IconX /></button>
            </div>

            {panel === 'assistant' && editable && (
              <>
                {dirty && <div className="message attention">Modifications non enregistrées : l’assistant part de la version enregistrée ; enregistrez ou annulez d’abord.</div>}
                <EditorAssistant
                  agentId={id}
                  name={agent.spec.name}
                  onCreated={async (_, v) => {
                    setInfo(`Version ${v} enregistrée : l’essai repart avec cette version.`);
                    await load();
                  }}
                />
              </>
            )}
            {panel === 'reglages' && editable && (
              <>
                <div className="puces" role="group" aria-label="Réglages">
                  {SECTIONS.map(([k, label]) => (
                    <button key={k} type="button" className={`puce${section === k ? ' choisie' : ''}`} aria-pressed={section === k} onClick={() => setSection(k)}>{label}</button>
                  ))}
                </div>
                {(check?.issues.length ?? 0) > 0 && (
                  <ul className="studio-problemes">
                    {check!.issues.map((i, k) => <li key={k} className={i.level}>{i.message}</li>)}
                  </ul>
                )}
                <fieldset className="studio-champs">
                  {section === 'general' && <GeneralTab spec={spec} set={set} catalog={catalog} />}
                  {section === 'consignes' && <InstructionsTab spec={spec} set={set} />}
                  {section === 'outils' && <ToolsTab spec={spec} set={set} catalog={catalog} functions={agent.functions} />}
                  {section === 'garde-fous' && <GuardsTab spec={spec} set={set} catalog={catalog} />}
                </fieldset>
                {dirty && <p className="aide">Enregistrez en haut de la page pour créer la version {agent.version + 1}.</p>}
              </>
            )}
            {panel === 'confiance' && (
              <>
                <TrustPanel trust={trust} issues={check?.issues ?? []} dirty={dirty} />
                {editable && <MaskingPanel agentId={id} />}
              </>
            )}
            {panel === 'controles' && editable && (
              <ChecksPanel key={agent.version} agentId={id} usages={agent.spec.usages} output={agent.spec.output} documents={agent.spec.native.documents} onChange={refreshChecks} />
            )}
            {panel === 'bilan' && editable && <AgentUsagePanel agentId={id} />}
            {panel === 'documentation' && <AgentDocPanel key={agent.version} agentId={id} compact />}
            {panel === 'versions' && <VersionsPanel agent={agent} />}
            {panel === 'infos' && <ShareTab agent={agent} trust={trust} reload={load} onDeleted={() => navigate('/?type=agents')} setError={setError} />}
          </aside>
        )}
      </div>
    </div>
  );
}

/** Détail du score de confiance : calculé par la Forge (sans IA) d'après ce que l'agent peut faire. */
export function TrustPanel({ trust, issues = [], dirty }: { trust: Trust | { score: number; level: Level }; issues?: Issue[]; dirty?: boolean }) {
  return (
    <div className="panneau-confiance">
      <div className="titre-ligne">
        <strong><span className={`feu ${trust.level}`} /> {LEVEL_LABEL[trust.level]}</strong>
        <TrustBadge trust={trust} />
      </div>
      <p className="aide">
        Calculé par la Forge d’après ce que l’agent peut faire (accès aux données, modifications, recherche web, modèle…), sans IA.
        {dirty && ' Score des modifications non enregistrées.'}
        {'publishable' in trust && !trust.publishable && ' Score insuffisant pour mettre l’agent au catalogue.'}
      </p>
      {'factors' in trust && (
        <ul className="studio-facteurs">
          {trust.factors.map((f, k) => (
            <li key={k} className={f.points < 0 ? 'moins' : 'plus'}>
              <span>{f.points > 0 ? `+${f.points}` : f.points}</span> {f.label}
              {f.advice && <div className="aide">{f.advice}</div>}
            </li>
          ))}
        </ul>
      )}
      {issues.length > 0 && (
        <>
          <div className="etiquette" style={{ marginTop: 12 }}>Points de vigilance</div>
          <ul className="studio-problemes">
            {issues.map((i, k) => <li key={k} className={i.level}>{i.message}</li>)}
          </ul>
        </>
      )}
    </div>
  );
}

interface MaskingSummary {
  days: number;
  services: { service: string; calls: number; masked: number; truncated: number; last: string }[];
}

/** « 3 réponses touchées », « 1 document touché »… selon la source. */
function touched(service: string, n: number): string {
  const [noun, fem] = service === 'Documents joints' ? ['document', false] : service === "Données de l'application" ? ['envoi', false] : ['réponse', true];
  const pl = n > 1 ? 's' : '';
  return `${n} ${noun}${pl} touché${fem ? 'e' : ''}${pl}`;
}

/** Ce que la Forge a masqué ou coupé avant l'agent ces derniers jours, par service ou source de données. */
function MaskingPanel({ agentId }: { agentId: string }) {
  const [data, setData] = useState<MaskingSummary | null>(null);
  useEffect(() => {
    api<MaskingSummary>(`/api/studio/agents/${agentId}/masking`).then(setData, () => setData(null));
  }, [agentId]);
  if (!data) return null;
  return (
    <div className="panneau-confiance" style={{ marginTop: 12 }}>
      <strong>Données masquées avant l’agent</strong>
      <p className="aide">
        Par sécurité, la Forge masque dans ce qu’elle transmet à l’agent les liens, le code et les phrases qui ressemblent à une consigne, et coupe les
        contenus trop longs. {data.days} derniers jours, toutes conversations, applications et workflows confondus.
      </p>
      {data.services.length === 0 ? (
        <p className="aide">Rien n’a été masqué.</p>
      ) : (
        <>
          <ul className="studio-facteurs">
            {data.services.map((s) => (
              <li key={s.service} className="moins">
                <span>{s.masked}</span> {s.service} — {touched(s.service, s.calls)}
                {s.truncated > 0 && `, ${s.truncated} coupée${s.truncated > 1 ? 's' : ''}`}
                <div className="aide">Dernière fois : {formatDate(s.last)}</div>
              </li>
            ))}
          </ul>
          <p className="aide">
            Si un service renvoie toujours des liens inoffensifs (adresses de sa propre API), l’administration peut déclarer son domaine sûr dans la fiche
            du service (Administration › Connecteurs ou Serveurs MCP) : ces liens parviendront alors à l’agent.
          </p>
        </>
      )}
    </div>
  );
}

function VersionsPanel({ agent }: { agent: AgentDetail }) {
  return (
    <ul className="studio-versions">
      {agent.versions.map((v) => (
        <li key={v.version}>
          <strong>v{v.version}</strong> {v.version === agent.version && <span className="badge published">actuelle</span>} · {formatDate(v.created_at)} {v.author && `· ${v.author}`}
          {v.comment && <div className="aide">{v.comment}</div>}
        </li>
      ))}
    </ul>
  );
}

type TabProps = { spec: AgentSpec; set: (patch: Partial<AgentSpec>) => void };

/** « Modifier en discutant » : la conversation de conception de l'agent (celle de sa création, si c'est le cas). */
function EditorAssistant({ agentId, name, onCreated }: { agentId: string; name: string; onCreated: (agentId: string, version: number) => void }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<{ id: string }>(`/api/studio/agents/${agentId}/assistant`, { body: {} }).then((r) => setDraft(r.id), (e) => setError((e as Error).message));
  }, [agentId]);
  if (error) return <ErrorMsg error={error} />;
  if (!draft) return <Spinner text="Chargement…" />;
  return (
    <AgentAssistant
      draftId={draft}
      intro={`Dites ce que vous voulez changer dans « ${name} » : son ton, ce qu’il doit faire ou éviter, les documents qu’il reçoit (joignez un exemple), les données qu’il consulte… Je vous propose la fiche modifiée ; une fois validée, la Forge la contrôle et l’enregistre comme nouvelle version, à essayer au centre.`}
      placeholder="Ex. : réponds toujours en vouvoyant et propose trois variantes"
      onCreated={onCreated}
    />
  );
}

/**
 * Création d'un agent avec l'assistant, en pleine page comme la création d'une application : analyse, validation,
 * création, puis l'étape de sécurité (contrôles et score de confiance détaillé) avant de passer à l'essai.
 */
function AgentDraftPage({ draftId }: { draftId: string }) {
  const navigate = useNavigate();
  return (
    <div className="chat chat-agent">
      <div className="chat-entete">
        <CardIcon id="agent" />
        <div style={{ flex: 1, minWidth: 0 }}>
          <h1>Nouvel agent</h1>
          <div className="aide">Un assistant IA à votre service ou à celui de vos applications</div>
        </div>
      </div>
      <AgentAssistant
        draftId={draftId}
        intro="Bonjour ! Que doit faire votre agent ? Dites pour qui il travaille, ce qu’il reçoit (une question, un document…) et ce qu’il doit rendre. Joignez si possible un exemple de document qu’il traitera (données fictives) : je verrai sa forme réelle. Je vous propose ensuite un agent à valider ; la Forge le contrôle et calcule son score de confiance, puis vous l’essayez."
        placeholder="Ex. : un agent qui lit une facture PDF et rend le fournisseur, la date et les montants"
        onCreated={() => undefined}
        onOpen={(agentId) => navigate(`/studio/${agentId}`)}
      />
    </div>
  );
}

function GeneralTab({ spec, set, catalog }: TabProps & { catalog: Catalog | null }) {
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
        Usages <span className="aide">(conversation ou résultat structuré, au moins un ; ils se cumulent : c'est l'appel qui choisit le format)</span>
        <label className="interrupteur">
          <input
            type="checkbox"
            checked={spec.usages.conversation}
            disabled={spec.usages.conversation && !spec.usages.structured}
            onChange={(e) => set({ usages: { ...spec.usages, conversation: e.target.checked } })}
          />{' '}
          Conversation <span className="aide">— une personne dialogue avec l’agent (essai, « Mes outils », fenêtre dans une application)</span>
        </label>
        <label className="interrupteur">
          <input
            type="checkbox"
            checked={spec.usages.structured}
            disabled={spec.usages.structured && !spec.usages.conversation}
            onChange={(e) => set({ usages: { ...spec.usages, structured: e.target.checked }, output: e.target.checked ? (spec.output ?? { resume: 'string' }) : spec.output })}
          />{' '}
          Résultat structuré <span className="aide">— une application lui confie une demande (paramètres, documents) et reçoit des champs précis</span>
        </label>
        <label className="interrupteur">
          <input
            type="checkbox"
            checked={spec.native.codeInterpreter && catalog?.native.codeInterpreter !== false}
            disabled={catalog?.native.codeInterpreter === false}
            onChange={(e) => set({ native: { ...spec.native, codeInterpreter: e.target.checked } })}
          />{' '}
          Fichiers produits{' '}
          <span className="aide">
            — l’agent fabrique des fichiers (Excel, CSV, graphique…) avec l’interpréteur de code : remis en conversation, déposés par un workflow
            {catalog?.native.codeInterpreter === false && ' (fermé par l’administration)'}
          </span>
        </label>
      </div>
      {spec.usages.conversation && (
        <>
          <h4 className="studio-usage">En conversation</h4>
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
                  set({ starters: next.map((x) => x.trim()).filter(Boolean) });
                }}
                style={{ marginTop: 4 }}
              />
            ))}
          </div>
          <label className="champ">
            Complément des consignes en conversation <span className="aide">(facultatif, ex. « cite toujours la facture concernée »)</span>
            <textarea rows={2} maxLength={2000} value={spec.notes.conversation ?? ''} onChange={(e) => set({ notes: { ...spec.notes, conversation: e.target.value || undefined } })} />
          </label>
        </>
      )}
      {spec.usages.structured && (
        <div className="champ">
          <h4 className="studio-usage">En résultat structuré</h4>
          Forme du résultat <span className="aide">(champs rendus à l’application ou au workflow ; un objet ou une liste d’objets regroupe des sous-champs, ex. les lignes de TVA)</span>
          <ShapeEditor shape={spec.output ?? {}} onChange={(output) => set({ output })} />
          <label className="champ" style={{ marginTop: 10 }}>
            Complément des consignes en résultat structuré <span className="aide">(facultatif, ex. « laisse vide un champ introuvable »)</span>
            <textarea rows={2} maxLength={2000} value={spec.notes.structured ?? ''} onChange={(e) => set({ notes: { ...spec.notes, structured: e.target.value || undefined } })} />
          </label>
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
  const hasMcp = (ref: string) => spec.tools.some((t) => t.kind === 'mcp' && t.tool === ref);
  const toggleMcp = (ref: string, on: boolean) => set({ tools: on ? [...spec.tools, { kind: 'mcp', tool: ref }] : spec.tools.filter((t) => !(t.kind === 'mcp' && t.tool === ref)) });
  const mcp = catalog.mcp ?? [];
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
        <div className="liste-interrupteurs">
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
            />
            <span>
              {label}
              {!catalog.native[k] && <span className="aide"> — fermé par l’administration</span>}
            </span>
          </label>
        ))}
        </div>
      </div>
      <div className="carte">
        <h3 style={{ marginTop: 0 }}>Services (connecteurs)</h3>
        <p className="aide">Appelés par la Forge, avec les droits de l’utilisateur quand le service le permet. Une modification est toujours confirmée par l’utilisateur.</p>
        {catalog.operations.length === 0 && <p className="aide">Aucun service ouvert aux agents.</p>}
        <div className="liste-interrupteurs">
          {catalog.operations.map((o) => (
            <label key={o.ref} className="interrupteur">
              <input type="checkbox" checked={hasOp(o.ref)} disabled={!o.available && !hasOp(o.ref)} onChange={(e) => toggleOp(o.ref, e.target.checked)} />
              <span>
                {o.label}{' '}
                <span className="aide">
                  — {o.connector}
                  {o.effect !== 'read' && ' · modifie des données'}
                  {!o.available && ` · indisponible : ${o.reason}`}
                </span>
              </span>
            </label>
          ))}
        </div>
      </div>
      {(mcp.length > 0 || spec.tools.some((t) => t.kind === 'mcp')) && (
        <div className="carte">
          <h3 style={{ marginTop: 0 }}>Outils de services d’entreprise (serveurs MCP)</h3>
          <p className="aide">
            Revus un par un par l’administration et appelés par la Forge, jamais par le fournisseur du modèle. Leurs réponses sont traitées comme des
            données ; une modification est toujours confirmée par l’utilisateur.
          </p>
          <div className="liste-interrupteurs">
            {mcp.map((o) => (
              <label key={o.ref} className="interrupteur">
                <input type="checkbox" checked={hasMcp(o.ref)} disabled={!o.available && !hasMcp(o.ref)} onChange={(e) => toggleMcp(o.ref, e.target.checked)} />
                <span>
                  {o.label}{' '}
                  <span className="aide">
                    — {o.server}
                    {o.userAuthorization && ' · avec le compte de l’utilisateur'}
                    {o.effect !== 'read' && ' · modifie des données'}
                    {!o.available && ` · indisponible : ${o.reason}`}
                  </span>
                  {o.description && <span className="aide" style={{ display: 'block' }}>{o.description}</span>}
                </span>
              </label>
            ))}
            {spec.tools
              .filter((t): t is Extract<AgentTool, { kind: 'mcp' }> => t.kind === 'mcp' && !mcp.some((o) => o.ref === t.tool))
              .map((t) => (
                <label key={t.tool} className="interrupteur">
                  <input type="checkbox" checked onChange={() => toggleMcp(t.tool, false)} />
                  <span>
                    {t.tool} <span className="aide">— fermé par l’administration ou modifié depuis sa revue</span>
                  </span>
                </label>
              ))}
          </div>
        </div>
      )}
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
  const limit = (key: keyof AgentSpec['limits'], label: string, max?: number) => (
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
        Modèle imposé{' '}
        <span className="aide">
          (vide : choisi par la Forge selon ce que fait l’agent
          {(spec.native.codeInterpreter ? catalog?.modelCode : catalog?.model) ? `, actuellement ${spec.native.codeInterpreter ? catalog?.modelCode : catalog?.model}` : ''})
        </span>
        <input value={spec.model ?? ''} list="studio-modeles" onChange={(e) => set({ model: e.target.value.trim() || undefined })} />
        <datalist id="studio-modeles">
          {(catalog?.trustedModels ?? []).map((m) => <option key={m} value={m} />)}
        </datalist>
      </label>
      <p className="aide">
        À laisser vide en général : la Forge prend un modèle qui sait faire ce que demande l’agent (lecture des documents, interpréteur de code). Un modèle imposé
        doit être ouvert à la clé de chaque utilisateur de l’agent.
      </p>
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
  const [visibility, setVisibility] = useState(agent.visibility);
  const [users, setUsers] = useState(() => agent.shares.flatMap((x) => (x.user_id ? [x.user_id] : [])));
  const [groups, setGroups] = useState(() => agent.shares.flatMap((x) => (x.group_id ? [x.group_id] : [])));
  const [usedBy, setUsedBy] = useState<{ workflows: { id: string; name: string; owner: string | null }[]; tools: { id: string; name: string; owner: string | null }[] } | null>(null);
  useEffect(() => {
    if (agent.canEdit) api<NonNullable<typeof usedBy>>(`/api/studio/agents/${agent.id}/users`).then(setUsedBy, () => undefined);
  }, [agent.id, agent.canEdit]);
  const sameShares = (a: number[], b: number[]) => a.length === b.length && a.every((x) => b.includes(x));
  const changed =
    visibility !== agent.visibility ||
    (visibility === 'shared' &&
      (!sameShares(users, agent.shares.flatMap((x) => (x.user_id ? [x.user_id] : []))) || !sameShares(groups, agent.shares.flatMap((x) => (x.group_id ? [x.group_id] : [])))));
  const empty = visibility === 'shared' && !users.length && !groups.length;
  return (
    <>
      <div className="carte">
        <h3 style={{ marginTop: 0 }}>Qui peut l’utiliser</h3>
        {agent.canEdit ? (
          <>
            <VisibilityPicker visibility={visibility} setVisibility={setVisibility} users={users} setUsers={setUsers} groups={groups} setGroups={setGroups} subject="l'agent" />
            {visibility === 'public' && agent.visibility !== 'public' && publishable && agent.checks?.required && !agent.checks.passed && (
              <p className="message attention">Avant de publier au catalogue, passez les contrôles de cette version (onglet « Contrôles » : vos cas d’essai et les attaques de la Forge).</p>
            )}
            {visibility === 'public' && !publishable && agent.visibility !== 'public' && (
              <p className="message attention">Score de confiance insuffisant pour publier au catalogue : relevez-le (onglet « Confiance ») ou partagez avec des personnes ou des groupes.</p>
            )}
            {changed && (
              <div className="actions">
                <button
                  className="btn petit"
                  disabled={empty || (visibility === 'public' && agent.visibility !== 'public' && (!publishable || Boolean(agent.checks?.required && !agent.checks.passed)))}
                  onClick={() => void act('/visibility', 'PUT', { visibility, users, groups }).then(async (ok) => { if (ok) await reload(); })}
                >
                  Enregistrer le partage
                </button>
                {empty && <span className="aide">Choisissez au moins une personne ou un groupe.</span>}
              </div>
            )}
          </>
        ) : (
          <p>{VISIBILITY_LABEL[agent.visibility]}</p>
        )}
        <p className="aide">Les conversations restent toujours privées : personne, pas même vous, ne voit celles des autres utilisateurs.</p>
      </div>
      {usedBy && (
        <div className="carte">
          <h3 style={{ marginTop: 0 }}>Utilisé par</h3>
          {!usedBy.workflows.length && !usedBy.tools.length ? (
            <p className="aide">Aucun workflow ni aucune application publiée n’utilise cet agent.</p>
          ) : (
            <ul className="puces-wf">
              {usedBy.workflows.map((w) => (
                <li key={w.id}>Workflow <Link to={`/workflows/${w.id}`}>{w.name}</Link>{w.owner && <span className="aide"> ({w.owner})</span>}</li>
              ))}
              {usedBy.tools.map((t) => (
                <li key={t.id}>Application <Link to={`/outils/${t.id}`}>{t.name}</Link>{t.owner && <span className="aide"> ({t.owner})</span>}</li>
              ))}
            </ul>
          )}
          <p className="aide">Avant d’enregistrer une version, la Forge vérifie qu’elle ne les casse pas (champ du résultat retiré, usage coupé).</p>
        </div>
      )}
      <div className="carte">
        <h3 style={{ marginTop: 0 }}>Utiliser dans une application</h3>
        <p className="aide">
          Lors de la création d’une application, demandez « un assistant » ou « une conversation avec l’agent {agent.spec.name} » : la Forge lui
          réserve un emplacement et affiche elle-même la conversation. Identifiant : <code>{agent.id}</code>
        </p>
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
