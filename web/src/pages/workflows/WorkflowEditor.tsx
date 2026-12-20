import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { WorkflowActions } from './WorkflowActions.tsx';
import { api, ApiError } from '../../api.ts';
import { ErrorMsg, formatDate, Spinner } from '../../components.tsx';
import {
  IconArrowLeft,
  IconBranch,
  IconCopy,
  IconFileIn,
  IconFileOut,
  IconFilter,
  IconFlag,
  IconFolder,
  IconMove, IconDatabase, IconSparkles,
  IconPin,
  IconList,
  IconSheet,
  IconPlug,
  IconPlay,
  IconPlus,
  IconRepeat,
  IconTrash,
  IconEye,
  IconX,
} from '../../icons.tsx';
import { PlanSettings, type Binding, type RootOption } from './PlanSettings.tsx';
import { AssistantPanel } from './AssistantPanel.tsx';
import { ConnectorPalette } from './ConnectorPalette.tsx';
import { RunBadge, RunHistory, RunLauncher, RunResult, StepRuns } from './RunPanel.tsx';
import { WorkflowUsagePanel } from '../../usage.tsx';
import { PlacesContext, StepForm } from './StepForm.tsx';
import { ScheduleChip, SchedulePanel } from './SchedulePanel.tsx';
import {
  BRICKS,
  brick,
  duplicate,
  findStep,
  insertStep,
  likelyList,
  locate,
  loopEndOptions,
  loopFile,
  loopFileSource,
  moveStep,
  newStep,
  ref,
  refOptions,
  removeStep,
  stepSubtitle,
  uniqueId,
  updateStep,
  walk,
  type Access,
  type Catalog,
  type ListKey,
  type Location,
  type Plan,
  type RunDetail,
  type RunStep,
  type RunSummary,
  type Step,
  type StepType,
  type Target,
  type Verification,
  runBudget,
} from './model.ts';

interface WorkflowView {
  id: string;
  name: string;
  version: number;
  currentVersion: number;
  archived: boolean;
  editable: boolean;
  deletable: boolean;
  plan: Plan;
  verification: Verification;
  bindings: Binding[];
  versions: { version: number; comment: string | null; source: string; created_at: string; author: string | null }[];
  runs: RunSummary[];
  runCount: number;
}

const TYPE_ICON: Record<StepType, typeof IconPlug> = {
  connector: IconPlug,
  transform: IconFilter,
  set: IconPin,
  list_files: IconFolder,
  read_file: IconFileIn,
  write_file: IconFileOut,
  move_file: IconMove,
  read_store: IconDatabase,
  write_store: IconDatabase,
  agent: IconSparkles,
  for_each: IconRepeat,
  if: IconBranch,
  stop: IconFlag,
  output: IconEye,
  append: IconList,
  append_file: IconSheet,
};

const ROOT: Target = { parentId: null, key: 'steps', index: 0 };

/** « 3 200 lignes · 1,2 Mo » : dernier total connu d'une carte « Ajouter à une liste / à un fichier ». */
function appendProgress(passes: RunStep[]): string | null {
  for (let i = passes.length - 1; i >= 0; i--) {
    const o = passes[i].output as { total?: unknown; taille?: unknown } | undefined;
    if (typeof o?.total !== 'number') continue;
    const rows = `${o.total.toLocaleString('fr-FR')} ligne${o.total > 1 ? 's' : ''}`;
    const size = typeof o.taille === 'number' ? o.taille : null;
    if (size === null) return rows;
    const text = size >= 1024 * 1024 ? `${(size / 1024 / 1024).toLocaleString('fr-FR', { maximumFractionDigits: 1 })} Mo` : `${Math.max(1, Math.round(size / 1024))} Ko`;
    return `${rows} · ${text}`;
  }
  return null;
}

type SideTab = 'assistant' | 'reglages' | 'resume' | 'executions' | 'planification' | 'versions' | 'bilan';

/** Un éditeur neuf par workflow (ex. : après « Dupliquer », on arrive sur la copie). */
export function WorkflowEditor() {
  const { id } = useParams<{ id: string }>();
  return <WorkflowEditorPage key={id} />;
}

function WorkflowEditorPage() {
  const { id } = useParams<{ id: string }>();
  const location = useLocation();
  const navigate = useNavigate();
  const [wf, setWf] = useState<WorkflowView | null>(null);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [saved, setSaved] = useState<string>('');
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [roots, setRoots] = useState<RootOption[]>([]);
  const [verification, setVerification] = useState<Verification | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [target, setTarget] = useState<Target>(ROOT);
  const [tab, setTab] = useState<SideTab>('assistant');
  /** L'assistant prépare une proposition : les cartes ne se modifient pas pendant ce temps. */
  const [aiBusy, setAiBusy] = useState(false);
  const [assistantAsk, setAssistantAsk] = useState<{ key: number; text: string; diagnose?: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>((location.state as { info?: string } | null)?.info ?? null);
  const [saving, setSaving] = useState(false);
  const [run, setRun] = useState<RunDetail | null>(null);
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [paletteOps, setPaletteOps] = useState(false);
  const poll = useRef<number | null>(null);

  const load = useCallback(async () => {
    const w = await api<WorkflowView>(`/api/workflows/${id}`);
    setWf(w);
    setRuns(w.runs);
    return w;
  }, [id]);

  useEffect(() => {
    load().then(
      (w) => {
        setPlan(w.plan);
        setSaved(JSON.stringify(w.plan));
        setVerification(w.verification);
        setTarget({ ...ROOT, index: w.plan.steps.length });
        // Dernière exécution : ses résultats éclairent les cartes et proposent les colonnes vues.
        if (w.runs[0]) void openRun(w.runs[0].id);
      },
      (e) => setError(e.message),
    );
    api<Catalog>('/api/workflows/catalog').then(setCatalog, (e) => setError(e.message));
    api<{ roots: RootOption[] }>('/api/workflows/file-roots').then((r) => setRoots(r.roots), () => undefined);
    return () => {
      if (poll.current) window.clearTimeout(poll.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const dirty = plan !== null && JSON.stringify(plan) !== saved;

  // Vérification en direct (serveur), un peu après la dernière modification.
  useEffect(() => {
    if (!plan || !dirty) return;
    const t = window.setTimeout(() => {
      api<Verification>('/api/workflows/verify', { body: { plan } }).then(setVerification, () => undefined);
    }, 400);
    return () => window.clearTimeout(t);
  }, [plan, dirty]);

  // Quitter la page avec des modifications non enregistrées : le navigateur demande confirmation.
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  const openRun = async (runId: number) => {
    if (poll.current) window.clearTimeout(poll.current);
    const tick = async () => {
      const r = await api<RunDetail>(`/api/workflow-runs/${runId}`);
      setRun(r);
      if (r.status === 'running') poll.current = window.setTimeout(tick, 700);
      else {
        api<{ runs: RunSummary[] }>(`/api/workflows/${id}/runs`).then((x) => setRuns(x.runs), () => undefined);
        // Quotas consommés par l'exécution : le lanceur affiche ce qui reste.
        api<Catalog>('/api/workflows/catalog').then(setCatalog, () => undefined);
      }
    };
    await tick();
  };

  const save = async (): Promise<boolean> => {
    if (!plan || !wf) return false;
    setSaving(true);
    setError(null);
    try {
      const r = await api<{ version: number; changed: boolean; verification: Verification }>(`/api/workflows/${wf.id}`, {
        method: 'PUT',
        body: { plan, baseVersion: wf.currentVersion },
      });
      setSaved(JSON.stringify(plan));
      setVerification(r.verification);
      await load();
      setInfo(r.changed ? `Version ${r.version} enregistrée.` : 'Aucune modification à enregistrer.');
      return true;
    } catch (e) {
      setError(e instanceof ApiError && e.status === 409 ? `${e.message} Rechargez la page pour repartir de la dernière version.` : (e as Error).message);
      return false;
    } finally {
      setSaving(false);
    }
  };

  const startRun = async (mode: 'simulation' | 'real', inputs: Record<string, unknown>) => {
    if (!wf) return;
    setError(null);
    setInfo(null);
    if (dirty && !(await save())) return;
    try {
      const clean = Object.fromEntries(Object.entries(inputs).filter(([, v]) => v !== '' && v !== undefined));
      const r = await api<{ runId: number }>(`/api/workflows/${wf.id}/runs`, { body: { mode, confirm: mode === 'real', inputs: clean } });
      setTab('executions');
      await openRun(r.runId);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const cancelRun = async () => {
    if (run) await api(`/api/workflow-runs/${run.id}/cancel`, { method: 'POST' }).catch(() => undefined);
  };

  /** Reprend la version enregistrée (proposition de l'assistant, retour à une version). */
  const adopt = useCallback(async () => {
    const w = await load();
    setPlan(w.plan);
    setSaved(JSON.stringify(w.plan));
    setVerification(w.verification);
    setSelected(null);
    setTarget({ ...ROOT, index: w.plan.steps.length });
    return w;
  }, [load]);

  const onAssistantVersion = useCallback(() => {
    adopt().then((w) => setInfo(`Version ${w.currentVersion} proposée par l’assistant : relisez les cartes, puis testez en simulation.`), (e) => setError((e as Error).message));
  }, [adopt]);

  const restore = async (version: number) => {
    if (!wf || (dirty && !confirm('Vos modifications non enregistrées seront perdues. Continuer ?'))) return;
    try {
      await api(`/api/workflows/${wf.id}/restore`, { body: { version } });
      const w = await adopt();
      setInfo(`Version ${version} rétablie (nouvelle version ${w.currentVersion}).`);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  // Sorties d'exécution par étape : premier passage (colonnes vues, valeurs d'exemple).
  const runSteps = useMemo(() => {
    const m = new Map<string, RunStep[]>();
    for (const s of run?.steps ?? []) m.set(s.stepId, [...(m.get(s.stepId) ?? []), s]);
    return m;
  }, [run]);
  const sample = useMemo(() => {
    const m = new Map<string, unknown>();
    for (const [k, v] of runSteps) m.set(k, v[0]?.output);
    return m;
  }, [runSteps]);

  if (error && !wf) return <ErrorMsg error={error} />;
  if (!wf || !plan || !catalog) return <Spinner text="Chargement du workflow…" />;

  const editable = wf.editable && !aiBusy;
  const change = (p: Plan) => {
    setInfo(null);
    setPlan(p);
  };
  const issuesOf = (stepId: string | null) => (verification?.issues ?? []).filter((i) => i.stepId === stepId);

  /** Emplacement convenable pour une nouvelle carte de fichiers, ajouté au plan s'il manque. */
  const ensureLocation = (p: Plan, need: Access, preferred: { id: string; label: string }, avoid?: string): { plan: Plan; id: string } => {
    const fits = (l: Location) => l.id !== avoid && (need === 'read' ? l.access !== 'write' : need === 'write' ? l.access !== 'read' : l.access === 'read_write');
    const found = p.locations.find(fits);
    if (found) return { plan: p, id: found.id };
    // Un emplacement en lecture seule devient « lecture et écriture » s'il faut en déplacer des fichiers.
    if (need === 'read_write') {
      const r = p.locations.find((l) => l.access === 'read' && l.id !== avoid);
      if (r) return { plan: { ...p, locations: p.locations.map((l) => (l.id === r.id ? { ...l, access: 'read_write' as Access } : l)) }, id: r.id };
    }
    let lid = preferred.id;
    for (let i = 2; p.locations.some((l) => l.id === lid); i++) lid = `${preferred.id}_${i}`;
    return { plan: { ...p, locations: [...p.locations, { id: lid, label: preferred.label, access: need }] }, id: lid };
  };

  const add = (type: StepType, operation?: string) => {
    let p = plan;
    const ctx: Parameters<typeof newStep>[2] = { operation };
    if (type === 'list_files' || type === 'read_file') {
      const r = ensureLocation(p, 'read', { id: 'entree', label: 'Entrée' });
      p = r.plan;
      ctx.readLocation = r.id;
    }
    if (type === 'move_file') {
      const r = ensureLocation(p, 'read_write', { id: 'entree', label: 'Entrée' });
      p = r.plan;
      ctx.moveFrom = r.id;
      const w = ensureLocation(p, 'write', { id: 'archive', label: 'Archive' }, r.id);
      p = w.plan;
      ctx.writeLocation = w.id;
    }
    if (type === 'read_store' || type === 'write_store') {
      // Premier espace utilisable (en écriture pour « Écrire ») : l'agent en choisit un autre sur la carte.
      ctx.store = (catalog?.stores ?? []).find((st) => type === 'read_store' || st.canWrite);
      if (!ctx.store) return;
    }
    if (type === 'agent') {
      // Premier agent utilisable : l'agent en choisit un autre sur la carte.
      ctx.agent = catalog?.agents?.[0];
      if (!ctx.agent) return;
    }
    if (type === 'write_file' || type === 'append_file') {
      const w = ensureLocation(p, 'write', { id: 'sortie', label: 'Sortie' });
      p = w.plan;
      ctx.writeLocation = w.id;
    }
    const sid = uniqueId(p, brick(type).prefix);
    let s = newStep(type, sid, ctx);
    p = insertStep(p, target, s);
    // Valeurs de départ sensées : la dernière liste produite, le fichier en cours d'une boucle.
    const list = likelyList(p, sid);
    const file = loopFile(p, sid);
    if (s.type === 'transform' && list) s = { ...s, items: ref(list) };
    if (s.type === 'for_each' && list) s = { ...s, items: ref(list), as: findStep(p, list.split('.')[1] ?? '')?.type === 'list_files' ? 'fichier' : 'element' };
    if (s.type === 'if' && list) s = { ...s, condition: { match: 'all', rules: [{ left: ref(list), op: 'not_empty' }] } };
    if ((s.type === 'read_file' || s.type === 'move_file') && file) s = { ...s, path: ref(file) };
    // Agent qui lit les documents, dans une boucle sur des fichiers listés : le fichier en cours lui est confié.
    const source = loopFileSource(p, sid);
    if (s.type === 'agent' && ctx.agent?.documents && source) s = { ...s, input: {}, documents: [{ location: source.location, path: ref(source.path) }] };
    if (s.type === 'write_file' && list) s = { ...s, content: ref(list) };
    if (s.type === 'output' && list) s = { ...s, value: ref(list) };
    if ((s.type === 'append' || s.type === 'append_file') && list) s = { ...s, add: 'rows', value: ref(list) };
    p = updateStep(p, sid, () => s);
    change(p);
    setSelected(sid);
    const at = locate(p, sid)!;
    setTarget({ ...at, index: at.index + 1 });
    setPaletteOps(false);
  };

  const select = (sid: string | null) => {
    setSelected(sid);
    if (sid) {
      const at = locate(plan, sid);
      if (at) setTarget({ ...at, index: at.index + 1 });
    }
  };

  const remove = (s: Step) => {
    let inner = 0;
    walk([s], () => inner++);
    if (inner > 1 && !confirm(`Supprimer « ${s.title || s.id} » et les ${inner - 1} étape(s) qu’elle contient ?`)) return;
    const p = removeStep(plan, s.id);
    change(p);
    if (selected === s.id) setSelected(null);
    setTarget({ ...ROOT, index: p.steps.length });
  };

  const usedLocations = new Set<string>();
  walk(plan.steps, (s) => {
    if (s.type === 'list_files' || s.type === 'read_file' || s.type === 'write_file' || s.type === 'append_file') usedLocations.add(s.location);
    if (s.type === 'move_file') {
      usedLocations.add(s.from);
      usedLocations.add(s.to);
    }
  });

  const selectedStep = selected ? findStep(plan, selected) : null;
  const ctx = { options: refOptions(plan, selected, catalog, sample), calcs: catalog.calculations };
  const rowOptions = selectedStep?.type === 'transform' ? refOptions(plan, selected, catalog, sample, selectedStep) : null;
  const rowCtx = rowOptions ? { options: rowOptions, calcs: catalog.calculations } : undefined;
  const loopEndCtx = selectedStep?.type === 'for_each' ? { options: loopEndOptions(plan, selectedStep, catalog, sample), calcs: catalog.calculations } : undefined;
  const columns =
    selectedStep?.type === 'transform' ? (rowOptions ?? []).filter((o) => o.group === 'Ligne traitée' && o.path.startsWith(`${selectedStep.as}.`)).map((o) => o.path.slice(selectedStep.as.length + 1)) : [];

  const errors = (verification?.issues ?? []).filter((i) => i.severity === 'error').length;
  const warnings = (verification?.issues ?? []).filter((i) => i.severity === 'warning').length;
  const unbound = wf.bindings.filter((b) => b.problem);
  const runBlocked = !catalog.enabled
    ? 'Les workflows sont coupés par l’administration.'
    : !editable
      ? 'Seul l’auteur peut exécuter ce workflow.'
      : errors
        ? 'Corrigez les erreurs signalées avant d’exécuter.'
        : unbound.length && !dirty
          ? `Avant de lancer, reliez ${unbound.length > 1 ? 'les emplacements' : 'l’emplacement'} ${unbound.map((b) => `« ${b.location.label} »`).join(', ')} à un dossier : dans la carte qui l’utilise (champ « Dossier »), ou dans l’onglet Réglages.`
          : null;

  // ---------------------------------------------------------------- Rendu des cartes

  const renderList = (steps: Step[], parentId: string | null, key: ListKey, label?: string) => {
    const isTarget = target.parentId === parentId && target.key === key;
    return (
      <div className={`liste-cartes${parentId ? ' imbriquee' : ''}`}>
        {label && <div className="liste-libelle">{label}</div>}
        {steps.map((s, i) => (
          <div key={s.id}>
            {isTarget && target.index === i && editable && <div className="point-insertion">prochaine brique ici</div>}
            {renderCard(s)}
          </div>
        ))}
        {editable && (
          <button
            type="button"
            className={`ajouter-ici${isTarget && target.index === steps.length ? ' actif' : ''}`}
            onClick={() => setTarget({ parentId, key, index: steps.length })}
            title="Les briques de la palette s’ajouteront ici"
          >
            <IconPlus /> {isTarget && target.index === steps.length ? 'La prochaine brique s’ajoutera ici' : 'Ajouter ici'}
          </button>
        )}
      </div>
    );
  };

  const renderCard = (s: Step) => {
    const Icon = TYPE_ICON[s.type];
    const iss = issuesOf(s.id);
    const er = iss.filter((i) => i.severity === 'error').length;
    const wa = iss.length - er;
    const passes = runSteps.get(s.id) ?? [];
    const failed = passes.some((p) => p.status === 'failure');
    const recovered = passes.filter((p) => p.status === 'recovered').length;
    return (
      <div className={`carte-etape type-${s.type}${selected === s.id ? ' choisie' : ''}${er ? ' en-erreur' : ''}`}>
        <div className="carte-etape-tete" onClick={() => select(s.id)} role="button" tabIndex={0} onKeyDown={(e) => e.key === 'Enter' && select(s.id)}>
          <span className="carte-etape-ico"><Icon /></span>
          <div className="carte-etape-texte">
            <div className="carte-etape-titre">{s.title || brick(s.type).label}</div>
            <div className="carte-etape-sous-titre">{stepSubtitle(s, plan, catalog)}</div>
          </div>
          <div className="carte-etape-badges">
            {er > 0 && <span className="badge blocking" title={iss.map((i) => i.message).join('\n')}>{er} erreur{er > 1 ? 's' : ''}</span>}
            {wa > 0 && <span className="badge warning" title={iss.map((i) => i.message).join('\n')}>{wa}</span>}
            {run && passes.length > 0 && (
              <span
                className={`badge ${failed ? 'exec-ko' : recovered ? 'warning' : 'exec-ok'}`}
                title={recovered ? `Dans l’exécution affichée : ${recovered} erreur(s) contournée(s) sur ${passes.length} passage(s)` : 'Dans l’exécution affichée'}
              >
                {failed ? '✗' : recovered ? `⚠ ${recovered}/${passes.length}` : '✓'}{!recovered && passes.length > 1 ? ` ×${passes.length}` : ''}
              </span>
            )}
            {run && (s.type === 'append' || s.type === 'append_file') && appendProgress(passes) && (
              <span className={`badge ${run.status === 'running' ? 'exec-encours' : 'info'}`} title={run.status === 'running' ? 'Lignes ajoutées jusqu’ici' : 'Lignes ajoutées dans l’exécution affichée'}>
                {appendProgress(passes)}
              </span>
            )}
          </div>
          {editable && (
            <div className="carte-etape-actions" onClick={(e) => e.stopPropagation()}>
              <button className="btn lien" title="Monter" onClick={() => change(moveStep(plan, s.id, -1))}>↑</button>
              <button className="btn lien" title="Descendre" onClick={() => change(moveStep(plan, s.id, 1))}>↓</button>
              <button
                className="btn lien"
                title="Dupliquer"
                onClick={() => {
                  const at = locate(plan, s.id)!;
                  const copy = duplicate(plan, s);
                  change(insertStep(plan, { ...at, index: at.index + 1 }, copy));
                  setSelected(copy.id);
                }}
              >
                <IconCopy />
              </button>
              <button className="btn lien" title="Supprimer" onClick={() => remove(s)}>
                <IconTrash />
              </button>
            </div>
          )}
        </div>
        {s.type === 'for_each' && renderList(s.steps, s.id, 'steps', `Pour chaque « ${s.as} »`)}
        {s.type === 'if' && (
          <div className="branches">
            {renderList(s.then, s.id, 'then', 'Oui')}
            {renderList(s.else, s.id, 'else', 'Non')}
          </div>
        )}
      </div>
    );
  };

  const groups = [...new Set(BRICKS.map((b) => b.group))];
  const availableOps = catalog.operations;

  return (
    <div className="editeur-wf">
      <div className="barre-wf">
        <Link
          to="/?type=workflows"
          className="btn lien"
          onClick={(e) => {
            if (dirty && !confirm('Vos modifications ne sont pas enregistrées. Quitter quand même ?')) e.preventDefault();
          }}
        >
          <IconArrowLeft /> Mes outils
        </Link>
        <strong className="nom-wf">{plan.name || 'Sans nom'}</strong>
        <span className="badge">v{wf.currentVersion}</span>
        {wf.archived && <span className="badge archived">archivé</span>}
        {dirty ? <span className="badge warning">modifié</span> : <span className="aide">enregistré</span>}
        {errors > 0 ? <span className="badge blocking">{errors} erreur(s)</span> : warnings > 0 ? <span className="badge warning">{warnings} avertissement(s)</span> : <span className="badge published">vérifié</span>}
        <span className="espace" />
        {run?.status === 'running' && <span className="aide">Exécution en cours…</span>}
        {editable && (
          <button
            className="btn"
            disabled={!dirty || saving}
            onClick={() => void save()}
            title="Enregistre le plan (nouvelle version). Le choix des dossiers est enregistré tout de suite, et une exécution enregistre d’abord le plan modifié."
          >
            {saving ? 'Enregistrement…' : 'Enregistrer'}
          </button>
        )}
        <WorkflowActions
          wf={{
            id: wf.id,
            name: wf.name,
            archived: wf.archived,
            versions: wf.versions.length,
            runs: Math.max(wf.runCount, runs.length),
            canEdit: wf.editable,
            canDelete: wf.deletable,
            running: run?.status === 'running',
          }}
          onError={setError}
          onChanged={(archived) => {
            setWf({ ...wf, archived });
            setInfo(archived ? 'Workflow archivé : il ne s’exécute plus. « Désarchiver » le remet dans « En cours ».' : 'Workflow désarchivé.');
          }}
          onDeleted={() => navigate('/?type=workflows', { state: { info: `« ${wf.name} » a été supprimé.` } })}
          beforeDuplicate={() => !dirty || confirm('Vos modifications ne sont pas enregistrées : la copie partira de la version enregistrée. Continuer ?')}
        />
      </div>
      {error && <ErrorMsg error={error} />}
      {info && <div className="message ok">{info}</div>}
      {!wf.editable && <div className="message info">Workflow d’un autre agent : consultation seulement.</div>}
      {wf.editable && aiBusy && <div className="message info">L’assistant travaille sur ce workflow : les cartes sont verrouillées jusqu’à la fin du traitement.</div>}
      {issuesOf(null).length > 0 && plan.steps.length > 0 && (
        <div className="message erreur">
          {issuesOf(null).map((i, k) => <div key={k}>{i.message}</div>)}
        </div>
      )}

      <div className="espace-wf">
        {wf.editable && (
          <aside className={`palette${aiBusy ? ' verrouille' : ''}`} inert={aiBusy}>
            {groups.map((g) => (
              <div key={g}>
                <div className="groupe-fonctions">{g}</div>
                {BRICKS.filter((b) => b.group === g).map((b) => {
                  const Icon = TYPE_ICON[b.type];
                  if (b.type === 'connector')
                    return (
                      <div key={b.type}>
                        <button type="button" className="brique" title={b.help} onClick={() => setPaletteOps(!paletteOps)} disabled={!availableOps.length}>
                          <Icon /> {b.label}
                        </button>
                        {!availableOps.length && <div className="aide">Aucun connecteur ouvert aux workflows.</div>}
                        {paletteOps && availableOps.length > 0 && <ConnectorPalette operations={availableOps} onPick={(ref) => add('connector', ref)} />}
                      </div>
                    );
                  if (b.type === 'agent') {
                    const usable = catalog?.agents ?? [];
                    return (
                      <button
                        key={b.type}
                        type="button"
                        className="brique"
                        disabled={!usable.length}
                        title={usable.length ? b.help : 'Aucun agent IA du Studio ne rend de résultat structuré : créez-en un, ou ouvrez cet usage dans sa fiche.'}
                        onClick={() => add(b.type)}
                      >
                        <Icon /> {b.label}
                      </button>
                    );
                  }
                  if (b.type === 'read_store' || b.type === 'write_store') {
                    const usable = (catalog?.stores ?? []).filter((st) => b.type === 'read_store' || st.canWrite);
                    return (
                      <button
                        key={b.type}
                        type="button"
                        className="brique"
                        disabled={!usable.length}
                        title={usable.length ? b.help : b.type === 'read_store' ? 'Aucun outil à espaces de stockage accessible.' : 'Aucun espace d’outil où vous pouvez écrire.'}
                        onClick={() => add(b.type)}
                      >
                        <Icon /> {b.label}
                      </button>
                    );
                  }
                  return (
                    <button key={b.type} type="button" className="brique" title={b.help} onClick={() => add(b.type)}>
                      <Icon /> {b.label}
                    </button>
                  );
                })}
              </div>
            ))}
            <p className="aide">Une brique s’ajoute au point d’insertion : après la carte choisie, ou là où vous avez cliqué « Ajouter ici ».</p>
          </aside>
        )}

        <section className={`toile${aiBusy ? ' verrouille' : ''}`} onClick={(e) => e.target === e.currentTarget && setSelected(null)}>
          <div className="depart-ligne">
          <button
            type="button"
            className="depart"
            title="Tester ou exécuter le workflow"
            onClick={() => {
              setSelected(null);
              setTab('executions');
            }}
          >
            <span className="carte-etape-ico"><IconPlay /></span>
            <span>
              Lancement manuel
              {plan.trigger.inputs.length ? ` · demande : ${plan.trigger.inputs.map((i) => i.label).join(', ')}` : ''}
            </span>
          </button>
          <ScheduleChip
            workflowId={wf.id}
            editable={editable}
            refreshKey={tab}
            onOpen={() => {
              setSelected(null);
              setTab('planification');
            }}
          />
          </div>
          {plan.steps.length === 0 && <p className="aide vide-wf">Décrivez votre besoin à l’assistant, ou ajoutez une première brique depuis la palette.</p>}
          {renderList(plan.steps, null, 'steps')}
        </section>

        <aside className="volet-wf">
          {selectedStep ? (
            <>
              <div className="volet-tete">
                <strong>{brick(selectedStep.type).label}</strong>
                <span className="espace" />
                <button className="btn lien" title="Fermer" onClick={() => setSelected(null)}><IconX /></button>
              </div>
              {issuesOf(selectedStep.id).map((i, k) => (
                <div key={k} className={`message ${i.severity === 'error' ? 'erreur' : 'attention'}`}>{i.message}</div>
              ))}
              <fieldset disabled={!editable} className="sans-cadre">
                <PlacesContext.Provider
                  value={{
                    workflowId: wf.id,
                    bindings: wf.bindings,
                    roots,
                    saved: wf.plan.locations.map((l) => l.id),
                    onBound: () => void load(),
                    openSettings: () => {
                      setSelected(null);
                      setTab('reglages');
                    },
                  }}
                >
                  <StepForm
                    step={selectedStep}
                    plan={plan}
                    catalog={catalog}
                    ctx={ctx}
                    rowCtx={rowCtx}
                    loopEndCtx={loopEndCtx}
                    columns={columns}
                    onChange={(s) => change(updateStep(plan, s.id, () => s))}
                  />
                </PlacesContext.Provider>
              </fieldset>
              {run && (
                <div className="dans-exec">
                  <h3>Dans l’exécution du {formatDate(run.startedAt)}</h3>
                  <StepRuns key={`${run.id}-${selectedStep.id}`} runs={runSteps.get(selectedStep.id) ?? []} />
                </div>
              )}
            </>
          ) : (
            <>
              <div className="onglets">
                {(
                  [
                    ['assistant', 'Assistant'],
                    ['reglages', 'Réglages'],
                    ['resume', 'Résumé'],
                    ['executions', 'Exécutions'],
                    ['planification', 'Planification'],
                    ['versions', 'Versions'],
                    ['bilan', 'Bilan IA'],
                  ] as [SideTab, string][]
                ).map(([k, l]) => (
                  <button key={k} className={tab === k ? 'actif' : ''} onClick={() => setTab(k)}>{l}</button>
                ))}
              </div>
              {tab === 'reglages' && (
                <fieldset disabled={!editable} className="sans-cadre">
                  <PlanSettings
                    plan={plan}
                    onChange={change}
                    workflowId={wf.id}
                    savedLocations={wf.plan.locations.map((l) => l.id)}
                    bindings={wf.bindings}
                    roots={roots}
                    onBound={() => void load()}
                    usedLocations={usedLocations}
                    catalog={catalog}
                  />
                </fieldset>
              )}
              {tab === 'resume' && (
                <div className="resume-wf">
                  <p className="aide">Ce que fera le workflow, écrit par la Forge à partir du plan (sans IA).</p>
                  {(verification?.summary ?? []).map((l, k) => (
                    <div key={k} style={{ paddingLeft: l.depth * 18 }}>{l.text}</div>
                  ))}
                  {verification && (verification.effects.read.length > 0 || verification.effects.write.length > 0) && (
                    <p className="aide">
                      Lit : {verification.effects.read.join(', ') || 'rien'} · Modifie : {verification.effects.write.join(', ') || 'rien'}
                    </p>
                  )}
                </div>
              )}
              {tab === 'executions' && (
                <>
                  {editable && (
                    <RunLauncher
                      plan={plan}
                      verification={verification}
                      disabled={runBlocked}
                      running={run?.status === 'running'}
                      budget={runBudget(plan, catalog)}
                      ownLimits={Boolean(plan.limits && Object.keys(plan.limits).length)}
                      lastRun={runs.find((r) => r.status !== 'running')}
                      onRun={startRun}
                      onCancel={cancelRun}
                    />
                  )}
                  {run && (
                    <RunResult
                      run={run}
                      onFocusStep={(sid) => select(sid)}
                      onAskAssistant={
                        wf.editable && !wf.archived && !aiBusy
                          ? () => {
                              setAssistantAsk({
                                key: Date.now(),
                                diagnose: true,
                                text: `Pourquoi l'exécution n°${run.id} (${run.mode === 'simulation' ? 'simulation' : 'réelle'}, version ${run.version}) n'a-t-elle pas abouti${run.failedStep ? ` à l'étape « ${run.failedStep} »` : ''} ?${run.message ? ` Message : ${run.message.replace(/\.+$/, '')}.` : ''}`,
                              });
                              setSelected(null);
                              setTab('assistant');
                            }
                          : undefined
                      }
                    />
                  )}
                  <h3>Historique</h3>
                  <RunHistory runs={runs} current={run?.id ?? null} onOpen={(rid) => void openRun(rid)} />
                </>
              )}
              {tab === 'planification' && (
                <SchedulePanel
                  workflowId={wf.id}
                  plan={wf.plan}
                  editable={editable}
                  dirty={dirty}
                  onLaunched={(rid) => {
                    setTab('executions');
                    void load().then(() => openRun(rid));
                  }}
                />
              )}
              {tab === 'bilan' && <WorkflowUsagePanel workflowId={wf.id} refresh={runs.filter((r) => r.status !== 'running').length} />}
              {tab === 'versions' && (
                <ul className="versions">
                  {wf.versions.map((v) => (
                    <li key={v.version}>
                      <div className="paire">
                        <strong>v{v.version}</strong>
                        {v.version === wf.currentVersion && <span className="badge published">actuelle</span>}
                        <span className="espace" />
                        <span className="aide">{formatDate(v.created_at)}</span>
                      </div>
                      <div className="aide">
                        {v.author ?? ''}
                        {v.comment ? ` · ${v.comment}` : ''}
                      </div>
                      {editable && v.version !== wf.currentVersion && (
                        <button className="btn lien" onClick={() => void restore(v.version)}>Revenir à cette version</button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
          <div hidden={selectedStep !== null || tab !== 'assistant'}>
            <AssistantPanel
              workflowId={wf.id}
              editable={wf.editable && !wf.archived}
              currentVersion={wf.currentVersion}
              beforeSend={async () => !dirty || (await save())}
              onVersion={onAssistantVersion}
              onRestore={(v) => void restore(v)}
              onWorking={setAiBusy}
              onFocusStep={(sid) => select(sid)}
              ask={assistantAsk}
            />
          </div>
          {selectedStep === null && run && tab !== 'executions' && tab !== 'assistant' && (
            <div className="dans-exec">
              <div className="paire">
                <span className="aide">Exécution affichée :</span>
                <RunBadge status={run.status} />
                <button className="btn lien" onClick={() => setTab('executions')}>détail</button>
                <button className="btn lien" onClick={() => setRun(null)}>masquer</button>
              </div>
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}
