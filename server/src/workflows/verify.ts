/**
 * Vérification déterministe d'un plan de workflow (ADR-002) : rien ne s'exécute si elle relève une erreur.
 *
 * - forme du plan (schéma), identifiants uniques, taille et profondeur bornées ;
 * - chaque étape « connecteur » appelle une opération du catalogue, disponible et ouverte aux workflows,
 *   avec des paramètres décrits au catalogue (obligatoires présents, valeurs fixes conformes) ;
 * - chaque référence désigne une valeur qui existe à cet endroit (entrée déclarée, étape précédente,
 *   valeur retenue plus haut, élément d'une boucle englobante) ;
 * - effets déclarés : ce que le workflow lit, et plus tard ce qu'il écrit ou envoie.
 *
 * Elle produit aussi le résumé en français du plan, sans IA, pour qu'il soit fidèle à ce qui s'exécutera.
 */
import { connectorAvailability, connectorUsableBy, currentConnectors, findOperation, type ConnectorsDoc } from '../core/connectors.ts';
import { checkField, ConnectorError } from '../connectors/gateway.ts';
import {
  canRead,
  canWrite,
  children,
  conditionValues,
  extensionOf,
  FORMAT_READ_EXTENSIONS,
  FORMAT_WRITE_EXTENSIONS,
  PlanSchema,
  planOperations,
  planAgents,
  planStores,
  REF_PATH,
  stepLocations,
  stepValues,
  UNARY,
  WRITE_EXTENSIONS,
  valueRefs,
  walk,
  type Comparison,
  type Condition,
  type FileFormat,
  type Operation,
  type Plan,
  type Step,
  type Value,
} from './plan.ts';
import { arity, CALC } from './calc.ts';
import { DOCUMENT_TYPES } from '../studio/runtime.ts';
import { platformCapabilities } from '../core/capabilities.ts';
import { isUsable } from '../catalog/access.ts';
import { toolStores } from './toolStores.ts';
import { workflowSettings } from './settings.ts';
import { studioEnabled } from '../studio/settings.ts';
import { agentSpec, getAgent } from '../studio/store.ts';
import { effectiveShape, shapeHasPath, shapePaths, type OutputShape } from '../studio/spec.ts';
import { agentResultRefs, refReadable } from './agentRefs.ts';
import { agentResultKind } from './agentStep.ts';

export interface Issue {
  /** Étape concernée (null : le plan dans son ensemble). */
  stepId: string | null;
  severity: 'error' | 'warning';
  message: string;
}

export interface Verification {
  ok: boolean;
  issues: Issue[];
  /** Opérations de connecteurs appelées (la « déclaration » du plan, relue par la passerelle à l'exécution). */
  operations: string[];
  effects: { read: string[]; write: string[] };
  /** Résumé en français, une ligne par étape, indenté par niveau. */
  summary: { depth: number; text: string }[];
}

const RESERVED_ROOTS = ['inputs', 'steps', 'vars'];
/** Calculs imbriqués au plus dans une valeur. */
const MAX_CALC_DEPTH = 8;

/** Contrôle d'un objet quelconque : schéma puis règles. */
export function verifyRaw(raw: unknown, doc?: ConnectorsDoc): { plan: Plan | null; verification: Verification } {
  const parsed = PlanSchema.safeParse(raw);
  if (!parsed.success) {
    const issues: Issue[] = parsed.error.issues.slice(0, 20).map((i) => ({
      stepId: null,
      severity: 'error',
      message: `${i.path.length ? `${i.path.join(' › ')} : ` : ''}${i.message}`,
    }));
    return { plan: null, verification: { ok: false, issues, operations: [], effects: { read: [], write: [] }, summary: [] } };
  }
  return { plan: parsed.data, verification: verifyPlan(parsed.data, doc) };
}

/**
 * Limites du workflow : au-dessus d'un plafond de l'administration, elles sont ramenées au plafond ; au-dessus du quota
 * journalier d'un connecteur appelé, ou trop d'appels pour la durée au rythme permis par minute, l'exécution s'arrêtera.
 */
function limitIssues(plan: Plan, doc: ConnectorsDoc, settings: ReturnType<typeof workflowSettings>, warn: (stepId: string | null, message: string) => void) {
  const l = plan.limits;
  if (!l) return;
  const ceiling = settings.limits;
  const minutes = (ms: number) => Math.round(ms / 60_000);
  if (l.timeout_min !== undefined && l.timeout_min * 60_000 > ceiling.timeoutMs)
    warn(null, `Durée maximale : ${l.timeout_min} min demandées, mais l'administration plafonne une exécution à ${minutes(ceiling.timeoutMs)} min ; ce plafond s'appliquera.`);
  if (l.connector_calls !== undefined && l.connector_calls > ceiling.maxConnectorCalls)
    warn(null, `Appels de connecteurs : ${l.connector_calls} demandés, mais l'administration plafonne une exécution à ${ceiling.maxConnectorCalls} ; ce plafond s'appliquera.`);
  if (l.agent_calls !== undefined && l.agent_calls > ceiling.maxAgentCalls)
    warn(null, `Demandes à des agents : ${l.agent_calls} demandées, mais l'administration plafonne une exécution à ${ceiling.maxAgentCalls} ; ce plafond s'appliquera.`);
  if (l.iterations !== undefined && l.iterations > ceiling.maxIterations)
    warn(null, `Éléments par boucle : ${l.iterations} demandés, mais l'administration en permet ${ceiling.maxIterations} au plus ; ce plafond s'appliquera.`);
  const calls = Math.min(l.connector_calls ?? ceiling.maxConnectorCalls, ceiling.maxConnectorCalls);
  const timeoutMs = Math.min((l.timeout_min ?? Infinity) * 60_000, ceiling.timeoutMs);
  const ids = new Set(planOperations(plan).map((o) => o.split('.')[0]));
  for (const c of doc.connectors.filter((x) => ids.has(x.id))) {
    if (l.connector_calls !== undefined && l.connector_calls > c.limits.perUserPerDay)
      warn(
        null,
        `Appels de connecteurs : ${l.connector_calls} prévus, mais « ${c.name} » n'accepte que ${c.limits.perUserPerDay} appels par jour et par agent (fiche du connecteur) : l'exécution s'arrêtera à ce quota. Réduisez la liste traitée, ou demandez à l'administration de relever le quota.`,
      );
    const needMs = (Math.min(calls, c.limits.perUserPerDay) / c.limits.perUserPerMinute) * 60_000;
    if (l.connector_calls !== undefined && needMs > timeoutMs)
      warn(
        null,
        `« ${c.name} » accepte ${c.limits.perUserPerMinute} appels par minute : ${Math.min(calls, c.limits.perUserPerDay)} appels demandent au moins ${Math.ceil(needMs / 60_000)} min, plus que la durée maximale (${minutes(timeoutMs)} min). Allongez la durée ou réduisez le nombre d'appels.`,
      );
  }
}

export function verifyPlan(plan: Plan, doc: ConnectorsDoc = currentConnectors().content): Verification {
  const settings = workflowSettings();
  const issues: Issue[] = [];
  const err = (stepId: string | null, message: string) => issues.push({ stepId, severity: 'error', message });
  const warn = (stepId: string | null, message: string) => issues.push({ stepId, severity: 'warning', message });

  // ---- Taille, identifiants
  let count = 0;
  let deepest = 0;
  const seen = new Set<string>();
  walk(plan.steps, (s, depth) => {
    count++;
    deepest = Math.max(deepest, depth);
    if (seen.has(s.id)) err(s.id, `Identifiant d'étape « ${s.id} » utilisé plusieurs fois`);
    seen.add(s.id);
  });
  if (count === 0) err(null, 'Le workflow ne contient aucune étape');
  if (count > settings.maxSteps) err(null, `Trop d'étapes : ${count}, ${settings.maxSteps} au plus`);
  if (deepest + 1 > settings.maxDepth) err(null, `Trop d'imbrications (boucles et conditions) : ${deepest + 1} niveaux, ${settings.maxDepth} au plus`);
  limitIssues(plan, doc, settings, warn);

  const locationIds = plan.locations.map((l) => l.id);
  if (new Set(locationIds).size !== locationIds.length) err(null, 'Emplacements de fichiers en double');
  const used = new Map<string, Set<'read' | 'write'>>();

  const inputNames = plan.trigger.inputs.map((i) => i.name);
  if (new Set(inputNames).size !== inputNames.length) err(null, 'Entrées de lancement en double');

  // ---- Portée des références, dans l'ordre du plan
  const done = new Set<string>(); // étapes déjà rencontrées (ordre du plan)
  const varsSet = new Set<string>();

  const checkRef = (step: Step, where: string, path: string, loops: readonly string[]) => {
    if (!REF_PATH.test(path)) return err(step.id, `${where} : référence « ${path} » invalide`);
    const [rootName, first] = path.split('.');
    if (rootName === 'inputs') {
      if (!first) return err(step.id, `${where} : précisez l'entrée (ex. inputs.${inputNames[0] ?? 'nom'})`);
      if (!inputNames.includes(first)) return err(step.id, `${where} : l'entrée « ${first} » n'est pas déclarée au lancement`);
    } else if (rootName === 'steps') {
      if (!first) return err(step.id, `${where} : précisez l'étape (ex. steps.${[...done][0] ?? 'etape'})`);
      if (first === step.id) return err(step.id, `${where} : une étape ne peut pas utiliser son propre résultat`);
      if (!done.has(first)) return err(step.id, `${where} : l'étape « ${first} » n'existe pas avant celle-ci`);
    } else if (rootName === 'vars') {
      if (!first) return err(step.id, `${where} : précisez la valeur retenue (ex. vars.total)`);
      if (!varsSet.has(first)) return err(step.id, `${where} : aucune étape « Retenir » ne définit « ${first} » avant celle-ci`);
    } else if (!loops.some((l) => rootName === l || rootName === `${l}_position`)) {
      return err(step.id, `${where} : « ${rootName} » n'est pas connu ici (hors de la boucle qui le définit ?)`);
    }
  };

  const checkValue = (step: Step, where: string, v: Value, loops: readonly string[]) => {
    for (const p of valueRefs(v)) checkRef(step, where, p, loops);
    const calcs = (x: Value, depth: number) => {
      // Selon les cas : chaque condition est contrôlée comme celle d'une carte « Si », chaque valeur comme les autres.
      if (x.kind === 'cases') {
        if (depth > MAX_CALC_DEPTH) return err(step.id, `${where} : trop de calculs imbriqués (${MAX_CALC_DEPTH} au plus)`);
        x.cases.forEach((c, i) => {
          checkRules(step, c.condition, `${where}, cas ${i + 1} : `);
          for (const y of [...conditionValues(c.condition), c.value]) calcs(y, depth + 1);
        });
        if (x.otherwise) calcs(x.otherwise, depth + 1);
        return;
      }
      if (x.kind !== 'calc') return;
      if (depth > MAX_CALC_DEPTH) return err(step.id, `${where} : trop de calculs imbriqués (${MAX_CALC_DEPTH} au plus)`);
      const def = CALC[x.fn];
      if (x.args.length < def.min || x.args.length > def.max) err(step.id, `${where} : « ${def.label} » prend ${arity(def)}, ${x.args.length} donnée(s)`);
      for (const a of x.args) calcs(a, depth + 1);
      // « MM » est le mois, « mm » les minutes : « HHMM » écrit l'heure suivie du mois.
      const f = x.fn === 'format_date' ? x.args[1] : undefined;
      if (f?.kind === 'literal' && typeof f.value === 'string' && /HH:?MM/.test(f.value))
        warn(step.id, `${where} : format « ${f.value} » — « MM » est le mois ; pour les minutes, écrivez « mm » (ex. AAAAMMJJHHmmss)`);
    };
    calcs(v, 1);
  };

  const checkRules = (s: Step, c: Condition, prefix: string) =>
    c.rules.forEach((r, i) => {
      const unary = UNARY.includes(r.op);
      const label = `${prefix}${prefix ? 'condition' : 'Condition'} ${i + 1}`;
      if (unary && r.right) warn(s.id, `${label} : « ${OP_LABEL[r.op]} » n'utilise pas de valeur de comparaison`);
      if (!unary && !r.right) err(s.id, `${label} : valeur de comparaison manquante`);
    });

  /** Options d'un format données à un autre : sans effet, on le signale. */
  const formatOptions = (s: Step, format: FileFormat, opts: Record<string, { format: FileFormat; set: boolean }>) => {
    for (const [label, o] of Object.entries(opts)) if (o.set && o.format !== format) warn(s.id, `Option « ${label} » sans effet pour le format « ${format} »`);
  };

  const visit = (steps: readonly Step[], loops: readonly string[]) => {
    for (const s of steps) {
      for (const { where, value, row, afterLoop } of stepValues(s))
        if (!afterLoop) checkValue(s, where, value, row && s.type === 'transform' ? [...loops, s.as] : loops);
      if (s.type === 'connector') checkConnectorStep(s, doc, err);
      for (const { location, need } of stepLocations(s)) {
        const loc = plan.locations.find((l) => l.id === location);
        if (!loc) {
          err(s.id, `Emplacement « ${location} » non déclaré par le workflow`);
          continue;
        }
        const effects = used.get(loc.id) ?? new Set();
        if (need !== 'write') effects.add('read');
        if (need !== 'read') effects.add('write');
        used.set(loc.id, effects);
        if (need === 'read' && !canRead(loc.access)) err(s.id, `L'emplacement « ${loc.label} » est en écriture seule : il ne peut pas être lu`);
        if (need === 'write' && !canWrite(loc.access)) err(s.id, `L'emplacement « ${loc.label} » est en lecture seule : rien ne peut y être déposé`);
        if (need === 'read_write' && loc.access !== 'read_write')
          err(s.id, `Déplacer un fichier hors de « ${loc.label} » exige un emplacement en lecture et écriture`);
      }
      if (s.type === 'write_file') {
        if (s.path.kind === 'literal' && typeof s.path.value === 'string') {
          const ext = extensionOf(s.path.value);
          const loc = plan.locations.find((l) => l.id === s.location);
          if (!WRITE_EXTENSIONS.includes(ext)) err(s.id, `Extension « ${ext || 'aucune'} » jamais permise en écriture`);
          else if (!FORMAT_WRITE_EXTENSIONS[s.as].includes(ext))
            err(s.id, `Le format « ${FORMAT_LABEL[s.as]} » s'écrit dans un fichier ${FORMAT_WRITE_EXTENSIONS[s.as].join(', ')}, pas « ${ext} »`);
          else if (loc?.accept && !loc.accept.includes(ext)) err(s.id, `Extension « ${ext} » non permise dans l'emplacement « ${loc.label} »`);
        }
        if ((s.as === 'csv' || s.as === 'excel') && s.content.kind === 'literal') err(s.id, `Le contenu d'un fichier ${FORMAT_LABEL[s.as]} doit être une liste issue du workflow (une référence)`);
        formatOptions(s, s.as, {
          séparateur: { format: 'csv', set: Boolean(s.delimiter) },
          feuille: { format: 'excel', set: Boolean(s.sheet) },
          titre: { format: 'pdf', set: Boolean(s.heading) },
          orientation: { format: 'pdf', set: Boolean(s.orientation) },
        });
      }
      if (s.type === 'read_file') {
        const allowed = FORMAT_READ_EXTENSIONS[s.as];
        if (allowed && s.path.kind === 'literal' && typeof s.path.value === 'string' && !allowed.includes(extensionOf(s.path.value)))
          err(s.id, `Le format « ${FORMAT_LABEL[s.as]} » ne lit que les fichiers ${allowed.join(', ')}`);
        formatOptions(s, s.as, { séparateur: { format: 'csv', set: Boolean(s.delimiter) }, feuille: { format: 'excel', set: Boolean(s.sheet) } });
        if (!s.header && s.as !== 'csv' && s.as !== 'excel') warn(s.id, `Option « sans ligne d'en-tête » sans effet pour le format « ${s.as} »`);
      }
      if (s.type === 'read_store' || s.type === 'write_store') checkStoreStep(s, err, warn);
      if (s.type === 'agent') checkAgentStep(s, err, warn, plan);
      if (s.type === 'transform') {
        if (RESERVED_ROOTS.includes(s.as) || loops.includes(s.as)) err(s.id, `Nom de ligne « ${s.as} » déjà utilisé : choisissez-en un autre`);
        if (s.items.kind === 'literal' && s.items.value !== null) err(s.id, 'Le traitement doit porter sur une liste issue du workflow (une référence)');
        s.operations.forEach((o, i) => {
          const prefix = `Opération ${i + 1} (${OPERATION_LABEL[o.op]}), `;
          if (o.op === 'filter') checkRules(s, o.condition, prefix);
          if (o.op === 'compute') for (const c of o.cases ?? []) checkRules(s, c.condition, prefix);
          if (o.op === 'group') {
            if (!o.by.length && !o.aggregates.length) err(s.id, `${prefix}indiquez au moins une colonne de regroupement ou un calcul`);
            for (const a of o.aggregates)
              if (!a.column && !['count', 'first', 'last'].includes(a.fn)) err(s.id, `${prefix}« ${AGGREGATE_LABEL[a.fn]} » demande une colonne`);
            const names = [...o.by, ...o.aggregates.map((a) => a.as)];
            if (new Set(names).size !== names.length) err(s.id, `${prefix}deux colonnes du résultat portent le même nom`);
          }
          if (o.op === 'rename' && new Set(o.columns.map((c) => c.to)).size !== o.columns.length) err(s.id, `${prefix}deux colonnes reçoivent le même nom`);
        });
      }
      if (s.type === 'if') {
        checkRules(s, s.condition, '');
        if (!s.then.length && !s.else.length) warn(s.id, 'Condition sans aucune étape, ni dans « oui » ni dans « non »');
      }
      if (s.type === 'for_each') {
        if (RESERVED_ROOTS.includes(s.as) || loops.includes(s.as))
          err(s.id, `Nom d'élément « ${s.as} » déjà utilisé : choisissez-en un autre`);
        if (s.items.kind === 'literal' && s.items.value !== null) err(s.id, 'La boucle doit parcourir une liste issue du workflow (une référence)');
        if (!s.steps.length) warn(s.id, 'Boucle sans étape');
      }
      if (s.type === 'set') for (const k of Object.keys(s.values)) varsSet.add(k);
      if (s.type === 'append') varsSet.add(s.list);
      if (s.type === 'append_file') checkAppendFile(s, plan, err, warn);
      if (s.type === 'append' || s.type === 'append_file') {
        if (s.add === 'rows' && s.value?.kind === 'literal') err(s.id, 'Lignes à ajouter : une liste issue du workflow est attendue (une référence)');
        if (s.add === 'row' && s.value?.kind === 'literal' && s.value.value !== null && !Object.keys(s.columns).length)
          warn(s.id, 'Ligne ajoutée : une valeur fixe donne une colonne « valeur » ; ajoutez plutôt des colonnes');
      }
      done.add(s.id);
      for (const c of children(s)) visit(c.steps, s.type === 'for_each' ? [...loops, s.as] : loops);
      // Colonnes récupérées par une boucle : évaluées à la fin de chaque passage (l'élément et les étapes du passage sont connus).
      if (s.type === 'for_each')
        for (const { where, value, afterLoop } of stepValues(s)) if (afterLoop) checkValue(s, where, value, [...loops, s.as]);
    }
  };
  visit(plan.steps, []);
  agentPathIssues(plan, err);

  // Une étape « Arrêter » suivie d'autres étapes au même niveau : celles-ci ne s'exécuteront jamais.
  const unreachable = (steps: readonly Step[]) => {
    const i = steps.findIndex((s) => s.type === 'stop');
    if (i >= 0 && i < steps.length - 1) warn(steps[i + 1].id, 'Étape jamais exécutée : elle suit une étape « Arrêter »');
    for (const s of steps) for (const c of children(s)) unreachable(c.steps);
  };
  unreachable(plan.steps);

  for (const l of plan.locations) if (!used.has(l.id)) warn(null, `Emplacement « ${l.label} » déclaré mais jamais utilisé`);

  const operations = planOperations(plan);
  const stores = planStores(plan);
  // Opérations qui modifient un service externe : listées à part (confirmation au lancement, non faites en simulation).
  const writes = new Set(operations.filter((o) => findOperation(o, doc)?.operation.effect === 'write'));
  const touched = (e: 'read' | 'write') => [...used].filter(([, set]) => set.has(e)).map(([id]) => `emplacement:${id}`).sort();
  return {
    ok: !issues.some((i) => i.severity === 'error'),
    issues,
    operations,
    effects: {
      read: [...operations.filter((o) => !writes.has(o)), ...touched('read'), ...stores.read.map((x) => `espace:${x}`), ...planAgents(plan).map((x) => `agent:${x}`)],
      write: [...[...writes].sort().map((o) => `operation:${o}`), ...touched('write'), ...stores.write.map((x) => `espace:${x}`)],
    },
    summary: describePlan(plan, doc),
  };
}

/**
 * Champs lus dans le résultat d'un agent qui ne figurent pas dans sa forme : erreur (la lecture rendrait un vide
 * silencieux, comme quand l'agent changeait de forme sans prévenir les workflows).
 */
function agentPathIssues(plan: Plan, err: (id: string, m: string) => void) {
  // Forme du résultat de chaque étape agent : celle de la fiche (json), ou « reponse » (texte, fichiers).
  const shapes = new Map<string, { name: string; shape: OutputShape } | null>();
  const deposits = new Set<string>();
  walk(plan.steps, (st) => {
    if (st.type !== 'agent') return;
    // Étapes qui déposent les fichiers produits : leur résultat porte aussi « fichiers » (nom, chemin, taille, simulé).
    if (st.files_to) deposits.add(st.id);
    const a = agentInfo(st.agent);
    if (!a) return shapes.set(st.id, null);
    const kind = agentResultKind({ usages: { structured: a.structured, conversation: true } }, st.result);
    if (kind === 'json' && !a.structured) return shapes.set(st.id, null);
    shapes.set(st.id, { name: a.name, shape: kind === 'json' ? effectiveShape(a.shape) : { reponse: 'string' } });
  });
  const shapeOf = (_agent: string, step: string) => shapes.get(step);
  const FILES_SHAPE: OutputShape = { fichiers: [{ nom: 'string', chemin: 'string', taille: 'number', simule: 'boolean' }] };
  const seen = new Set<string>();
  for (const r of agentResultRefs(plan)) {
    const s = shapeOf(r.agent, r.agentStep);
    if (!s || refReadable(r, (p) => shapeHasPath(s.shape, p) || (deposits.has(r.agentStep) && shapeHasPath(FILES_SHAPE, p)))) continue;
    const key = `${r.stepId}|${r.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    err(r.stepId, `${r.where} : l'agent « ${s.name} » ne rend pas de champ « ${r.path} » (étape « ${r.agentStep} » ; champs : ${[...shapePaths(s.shape), ...(deposits.has(r.agentStep) ? ['fichiers'] : [])].join(', ')})`);
  }
}

/** Nom et forme du résultat d'un agent (null : introuvable). */
function agentInfo(id: string): { name: string; structured: boolean; output: string[] | null; shape: OutputShape | undefined; documents: boolean; interpreter: boolean; archived: boolean } | null {
  const a = getAgent(id);
  if (!a) return null;
  try {
    const spec = agentSpec(id);
    return { name: spec.name, structured: spec.usages.structured, output: spec.output ? Object.keys(spec.output) : null, shape: spec.output, documents: spec.native.documents, interpreter: spec.native.codeInterpreter, archived: Boolean(a.archived) };
  } catch {
    return null;
  }
}

/**
 * Étape « Confier à un agent » : un agent du Studio qui rend un résultat structuré, quelque chose à lui transmettre.
 * Que le propriétaire puisse l'utiliser est revérifié à l'exécution, avec ses droits.
 */
function checkAgentStep(s: Extract<Step, { type: 'agent' }>, err: (id: string, m: string) => void, warn: (id: string, m: string) => void, plan: Plan) {
  if (!Object.keys(s.input).length && !s.documents.length) err(s.id, "Transmettez à l'agent au moins un paramètre ou un document");
  if (!studioEnabled()) return err(s.id, "Le Studio d'agents n'est pas ouvert par l'administration");
  const a = agentInfo(s.agent);
  if (!a) return err(s.id, `Agent « ${s.agent} » introuvable parmi les agents IA`);
  const kind = agentResultKind({ usages: { structured: a.structured, conversation: true } }, s.result);
  if (kind === 'files' && !s.files_to) err(s.id, "Choisissez l'emplacement où déposer les fichiers produits par l'agent");
  if (kind === 'files' && !a.interpreter)
    err(s.id, `L'agent « ${a.name} » n'utilise pas l'interpréteur de code : il ne peut pas produire de fichier (activez-le dans sa fiche)`);
  else if (s.files_to && !a.interpreter) warn(s.id, `L'agent « ${a.name} » n'utilise pas l'interpréteur de code : il ne produira pas de fichier à déposer`);
  if (a.archived) err(s.id, `L'agent « ${a.name} » est archivé`);
  if (kind === 'json' && !a.structured)
    err(s.id, `L'agent « ${a.name} » ne rend pas de résultat structuré : attendez de lui un texte ou des fichiers, ou ouvrez cet usage dans sa fiche`);
  if (s.documents.length && !a.documents) err(s.id, `L'agent « ${a.name} » ne lit pas de documents`);
  for (const d of s.documents) {
    if (d.path?.kind === 'literal' && typeof d.path.value === 'string' && !Object.keys(DOCUMENT_TYPES).includes(extensionOf(d.path.value)))
      err(s.id, `Document « ${d.path.value} » : format non lu par les agents (${Object.keys(DOCUMENT_TYPES).join(', ')})`);
    if (d.list?.kind === 'literal') err(s.id, 'Liste de documents : une liste issue du workflow est attendue (ex. steps.liste)');
  }
  const maxDocs = workflowSettings().limits.maxAgentDocuments ?? 20;
  // Avertir seulement si rien dans le plan ne borne la liste (paquets, limite) sous le plafond.
  const bounds = listBounds(plan);
  for (const d of s.documents) {
    if (!d.list || d.list.kind === 'literal') continue;
    const n = bounds.size(d.list);
    if (n === null)
      warn(s.id, `Liste de fichiers confiée à l'agent : ${maxDocs} fichiers au plus par demande (au-delà, l'étape échoue). Pour un gros dossier, découpez la liste en paquets (calcul « Découper en paquets ») et confiez chaque paquet dans une boucle`);
    else if (n > maxDocs)
      warn(s.id, `Liste de fichiers confiée à l'agent : jusqu'à ${n} fichiers par demande, ${maxDocs} au plus (au-delà, l'étape échoue). Réduisez la taille des paquets ou la limite`);
  }
  if (kind === 'json' && a.structured && !a.output) warn(s.id, `L'agent « ${a.name} » n'a pas de forme de résultat : sa réponse arrivera dans un champ « reponse »`);
}

/**
 * Bornes connues d'avance d'une liste du plan : un traitement qui limite (« limiter » à N), un élément de boucle sur
 * des paquets (« Découper en paquets » de N), une valeur retenue qui en vient. null : pas de borne connue.
 */
export function listBounds(plan: Plan) {
  const loops = new Map<string, Value>();
  const vars = new Map<string, Value[]>();
  const steps = new Map<string, Step>();
  walk(plan.steps, (x) => {
    steps.set(x.id, x);
    if (x.type === 'for_each') loops.set(x.as, x.items);
    if (x.type === 'set') for (const [k, v] of Object.entries(x.values)) vars.set(k, [...(vars.get(k) ?? []), v]);
  });
  const worst = (vs: (number | null)[]) => (vs.length && vs.every((n) => n !== null) ? Math.max(...(vs as number[])) : null);
  // Nombre d'éléments de la liste v.
  const size = (v: Value, depth = 0): number | null => {
    if (depth > 8) return null;
    if (v.kind !== 'ref') return null;
    const p = v.path;
    if (p.startsWith('vars.') && !p.slice(5).includes('.')) return worst((vars.get(p.slice(5)) ?? []).map((x) => size(x, depth + 1)));
    if (p.startsWith('steps.') && !p.slice(6).includes('.')) {
      const st = steps.get(p.slice(6));
      if (st?.type !== 'transform') return null;
      // Aucune opération d'un traitement n'allonge la liste : la plus petite borne l'emporte.
      const limits = st.operations.flatMap((o) => (o.op === 'limit' ? [o.count] : []));
      const from = size(st.items, depth + 1);
      const all = [...limits, ...(from === null ? [] : [from])];
      return all.length ? Math.min(...all) : null;
    }
    const items = loops.get(p);
    return items ? elementSize(items, depth + 1) : null;
  };
  // Nombre d'éléments de chacun des éléments de la liste v (paquets).
  const elementSize = (v: Value, depth: number): number | null => {
    if (depth > 8) return null;
    if (v.kind === 'calc' && v.fn === 'chunk') {
      const n = v.args[1];
      const k = n?.kind === 'literal' ? Number(typeof n.value === 'string' ? n.value.trim().replace(',', '.') : n.value) : NaN;
      return n?.kind === 'literal' && n.value !== '' && n.value !== null && Number.isFinite(k) ? Math.max(1, Math.trunc(k)) : null;
    }
    if (v.kind === 'ref' && v.path.startsWith('vars.') && !v.path.slice(5).includes('.'))
      return worst((vars.get(v.path.slice(5)) ?? []).map((x) => elementSize(x, depth + 1)));
    return null;
  };
  return { size: (v: Value) => size(v) };
}

/** « Ajouter à un fichier » : extension cohérente avec le format, permise dans l'emplacement. */
function checkAppendFile(s: Extract<Step, { type: 'append_file' }>, plan: Plan, err: (id: string, m: string) => void, warn: (id: string, m: string) => void) {
  if (s.path.kind === 'literal' && typeof s.path.value === 'string') {
    const ext = extensionOf(s.path.value);
    const allowed = s.as === 'excel' ? ['.xlsx'] : ['.csv', '.tsv', '.txt'];
    const loc = plan.locations.find((l) => l.id === s.location);
    if (!allowed.includes(ext)) err(s.id, `Le format « ${s.as === 'excel' ? 'Excel' : 'CSV'} » s'écrit dans un fichier ${allowed.join(', ')}, pas « ${ext || 'sans extension'} »`);
    else if (loc?.accept && !loc.accept.includes(ext)) err(s.id, `Extension « ${ext} » non permise dans l'emplacement « ${loc.label} »`);
  }
  if (s.as === 'excel' && s.delimiter) warn(s.id, 'Séparateur sans effet pour un fichier Excel');
  if (s.as === 'csv' && s.sheet) warn(s.id, 'Nom de feuille sans effet pour un fichier CSV');
}

/** Étape sur un espace d'outil : l'outil existe, déclare l'espace, du bon type ; champs utiles au type de lecture ou d'écriture. */
function checkStoreStep(
  s: Extract<Step, { type: 'read_store' | 'write_store' }>,
  err: (id: string, m: string) => void,
  warn: (id: string, m: string) => void,
) {
  const kind = s.type === 'read_store' ? s.read : s.write;
  const wantsFiles = kind !== 'records' && kind !== 'record';
  if (s.type === 'read_store') {
    if (s.read === 'file' && !s.name) err(s.id, 'Indiquez le nom du fichier à lire');
    if (s.read !== 'records' && (s.where || s.limit)) warn(s.id, 'Filtre et nombre maximal ne servent qu’à lire des éléments de données');
    if (s.read !== 'file' && (s.sheet || s.delimiter)) warn(s.id, 'Options de format sans effet : aucun fichier n’est lu');
    if (s.read === 'file') {
      const allowed = FORMAT_READ_EXTENSIONS[s.as];
      if (allowed && s.name?.kind === 'literal' && typeof s.name.value === 'string' && !allowed.includes(extensionOf(s.name.value)))
        err(s.id, `Le format « ${FORMAT_LABEL[s.as]} » ne lit que les fichiers ${allowed.join(', ')}`);
    }
  } else if (s.write === 'record') {
    if (!s.value && !Object.keys(s.fields ?? {}).length) err(s.id, "Indiquez l'élément à enregistrer : ses champs, ou un objet issu du workflow");
    if (s.value?.kind === 'literal' && s.value.value !== null) err(s.id, "L'élément à enregistrer doit être un objet issu du workflow (une référence), ou des champs");
    if (s.name || s.content) warn(s.id, 'Nom et contenu de fichier sans effet : un élément de données est enregistré');
  } else {
    if (!s.name) err(s.id, 'Indiquez le nom du fichier à déposer');
    if (!s.content) err(s.id, 'Indiquez le contenu du fichier');
    if (s.name?.kind === 'literal' && typeof s.name.value === 'string') {
      const ext = extensionOf(s.name.value);
      if (!WRITE_EXTENSIONS.includes(ext)) err(s.id, `Extension « ${ext || 'aucune'} » jamais permise en écriture`);
      else if (!FORMAT_WRITE_EXTENSIONS[s.as].includes(ext))
        err(s.id, `Le format « ${FORMAT_LABEL[s.as]} » s'écrit dans un fichier ${FORMAT_WRITE_EXTENSIONS[s.as].join(', ')}, pas « ${ext} »`);
    }
    if ((s.as === 'csv' || s.as === 'excel') && s.content?.kind === 'literal') err(s.id, `Le contenu d'un fichier ${FORMAT_LABEL[s.as]} doit être une liste issue du workflow (une référence)`);
  }

  if (!platformCapabilities().storage) return err(s.id, "Les espaces de stockage des outils sont désactivés par l'administration");
  const found = toolStores(s.tool);
  if (!found) return err(s.id, `Outil « ${s.tool} » introuvable`);
  if (!isUsable(found.tool)) err(s.id, `L'outil « ${found.tool.name} » est indisponible (quarantaine ou retrait)`);
  const store = found.stores.find((x) => x.id === s.store);
  if (!store) return err(s.id, `L'outil « ${found.tool.name} » ne déclare pas d'espace « ${s.store} »`);
  if (wantsFiles !== (store.type === 'files'))
    return err(s.id, `L'espace « ${store.label} » contient des ${store.type === 'data' ? 'données' : 'fichiers'} : choisissez une ${s.type === 'read_store' ? 'lecture' : 'écriture'} de ${store.type === 'data' ? 'données' : 'fichiers'}`);
  if (s.type === 'write_store' && s.write === 'file' && store.accept?.length && s.name?.kind === 'literal' && typeof s.name.value === 'string') {
    const ext = extensionOf(s.name.value);
    if (!store.accept.includes(ext)) err(s.id, `Extension « ${ext} » non permise dans l'espace « ${store.label} » (${store.accept.join(', ')})`);
  }
}

function checkConnectorStep(s: Extract<Step, { type: 'connector' }>, doc: ConnectorsDoc, err: (id: string, m: string) => void) {
  const found = findOperation(s.operation, doc);
  if (!found) return err(s.id, `Opération « ${s.operation} » absente du catalogue des connecteurs`);
  const { connector: c, operation: op } = found;
  const a = connectorAvailability(c);
  if (!a.available) err(s.id, `Connecteur « ${c.name} » indisponible : ${a.reason}`);
  // Un connecteur réservé à certains types d'outils ne s'ouvre aux workflows que s'il les cite (« workflows »).
  if (!connectorUsableBy(c, 'workflows')) err(s.id, `Le connecteur « ${c.name} » est réservé à certains outils : il n'est pas ouvert aux workflows`);
  for (const name of Object.keys(s.input)) if (!(name in op.input)) err(s.id, `Paramètre « ${name} » inconnu de l'opération « ${op.label} »`);
  // Fichier renvoyé (ADR-005) : déposé dans un emplacement ; une autre opération ne dépose rien.
  if (op.output.file && !s.save_to) err(s.id, `« ${op.label} » renvoie un fichier : choisissez l'emplacement où le déposer`);
  if (!op.output.file && (s.save_to || s.save_path)) err(s.id, `« ${op.label} » ne renvoie pas de fichier : rien à déposer`);
  for (const [name, f] of Object.entries(op.input)) {
    const v = s.input[name];
    const empty = !v || (v.kind === 'literal' && (v.value === null || v.value === '')) || (v.kind === 'template' && !v.text.trim());
    if (empty) {
      if (f.required) err(s.id, `Paramètre « ${f.label} » obligatoire`);
      continue;
    }
    if (v.kind === 'literal') {
      try {
        checkField(name, f, v.value);
      } catch (e) {
        if (e instanceof ConnectorError) err(s.id, e.message);
        else throw e;
      }
    }
  }
}

// ------------------------------------------------------------------ Vérifications de sécurité

export interface SafetyCheck {
  id: 'format' | 'connectors' | 'locations' | 'paths' | 'files' | 'limits';
  title: string;
  ok: boolean;
  /** Constats (échec) ou ce qui a été vérifié (succès). */
  details: string[];
}

/** Chemin écrit en dur qui sortirait de son emplacement : absolu, lecteur Windows, partage réseau ou remontée « .. ». */
const ESCAPING_PATH = /(^|[\\/])\.\.([\\/]|$)|^[\\/]|^[a-zA-Z]:|^~/;
const UP_PATH = /(^|[\\/])\.\.([\\/]|$)/;

/**
 * Contrôles de sécurité d'un plan proposé par l'IA, présentés à part du contrôle de cohérence : ce que le workflow
 * peut atteindre (connecteurs, emplacements, chemins) et ce qu'il s'interdit (écrasement, code, taille). Le plan a
 * déjà passé le schéma (aucun code ni expression libre). Un contrôle en échec bloque l'enregistrement de la proposition.
 */
export function safetyChecks(plan: Plan, doc: ConnectorsDoc = currentConnectors().content): SafetyCheck[] {
  const settings = workflowSettings();
  const ops = new Set<string>();
  const connectorIssues: string[] = [];
  const locationIssues: string[] = [];
  const pathIssues: string[] = [];
  const fileIssues: string[] = [];
  const touched = new Map<string, Set<string>>();
  let count = 0;
  let deepest = 0;

  const pathValue = (s: Step, label: string, v: Value | undefined) => {
    if (!v) return;
    // Modèle : seul le début du texte peut rendre le chemin absolu ; une remontée « .. » est refusée partout.
    const texts = v.kind === 'literal' && typeof v.value === 'string' ? [v.value] : v.kind === 'template' ? v.text.split(/\{\{[^}]*\}\}/) : [];
    texts.forEach((t, i) => {
      const bad = i === 0 ? ESCAPING_PATH.test(t.trim()) : UP_PATH.test(t);
      if (bad) pathIssues.push(`« ${s.title || s.id} » : ${label} « ${(v.kind === 'template' ? v.text : t).trim().slice(0, 80)} » sortirait de son emplacement`);
    });
  };

  walk(plan.steps, (s, depth) => {
    count++;
    deepest = Math.max(deepest, depth);
    if (s.type === 'connector') {
      ops.add(s.operation);
      const found = findOperation(s.operation, doc);
      if (!found) connectorIssues.push(`« ${s.operation} » n'existe pas au catalogue des connecteurs`);
      else {
        const a = connectorAvailability(found.connector);
        if (!a.available) connectorIssues.push(`« ${found.connector.name} » est indisponible : ${a.reason}`);
        if (!connectorUsableBy(found.connector, 'workflows')) connectorIssues.push(`« ${found.connector.name} » n'est pas ouvert aux workflows`);
      }
    }
    for (const { location, need } of stepLocations(s)) {
      const loc = plan.locations.find((l) => l.id === location);
      if (!loc) {
        locationIssues.push(`« ${s.title || s.id} » utilise l'emplacement « ${location} », non déclaré`);
        continue;
      }
      const set = touched.get(loc.label) ?? new Set<string>();
      set.add(need === 'read' ? 'lecture' : need === 'write' ? 'dépôt' : 'déplacement');
      touched.set(loc.label, set);
      const allowed = need === 'read' ? canRead(loc.access) : need === 'write' ? canWrite(loc.access) : loc.access === 'read_write';
      if (!allowed) locationIssues.push(`« ${s.title || s.id} » demande un droit que l'emplacement « ${loc.label} » n'accorde pas`);
    }
    if (s.type === 'list_files') pathValue(s, 'sous-dossier', s.folder);
    if (s.type === 'agent') pathValue(s, 'sous-dossier', s.files_folder);
    if (s.type === 'connector') pathValue(s, 'fichier', s.save_path);
    if (s.type === 'read_file' || s.type === 'write_file') pathValue(s, 'fichier', s.path);
    if (s.type === 'move_file') {
      pathValue(s, 'fichier', s.path);
      pathValue(s, 'sous-dossier', s.folder);
    }
    if (s.type === 'read_store' || s.type === 'write_store') {
      const label = `espace « ${s.store} » de l'outil ${s.tool}`;
      const set = touched.get(label) ?? new Set<string>();
      set.add(s.type === 'read_store' ? 'lecture' : s.write === 'record' ? 'enregistrement d’éléments' : 'dépôt (remplace le fichier du même nom)');
      touched.set(label, set);
      if (s.type === 'write_store' && s.write === 'file') pathValue(s, 'fichier', s.name);
    }
    if ((s.type === 'write_file' || s.type === 'move_file') && !['rename', 'fail'].includes(s.if_exists))
      fileIssues.push(`« ${s.title || s.id} » remplacerait un fichier existant`);
  });

  const limitIssues = [
    ...(count > settings.maxSteps ? [`${count} étapes, ${settings.maxSteps} au plus`] : []),
    ...(deepest + 1 > settings.maxDepth ? [`${deepest + 1} niveaux d'imbrication, ${settings.maxDepth} au plus`] : []),
  ];
  const writes = plan.steps.length ? [...touched].map(([label, set]) => `${label} : ${[...set].join(', ')}`) : [];
  return [
    { id: 'format', title: 'Plan en données, sans code ni expression libre', ok: true, details: ['Format du plan conforme : seules les étapes et les calculs prévus sont possibles.'] },
    {
      id: 'connectors',
      title: 'Connecteurs du catalogue, ouverts aux workflows, en lecture seule',
      ok: !connectorIssues.length,
      details: connectorIssues.length ? connectorIssues : [ops.size ? `Opérations appelées : ${[...ops].sort().join(', ')}.` : 'Aucun connecteur appelé.'],
    },
    {
      id: 'locations',
      title: 'Fichiers seulement dans les emplacements déclarés, avec les droits voulus',
      ok: !locationIssues.length,
      details: locationIssues.length ? locationIssues : writes.length ? writes : ['Aucun fichier lu ni déposé.'],
    },
    { id: 'paths', title: 'Aucun chemin qui sortirait des dossiers ouverts', ok: !pathIssues.length, details: pathIssues },
    { id: 'files', title: 'Aucun fichier écrasé ni supprimé', ok: !fileIssues.length, details: fileIssues },
    { id: 'limits', title: 'Taille du workflow dans les limites', ok: !limitIssues.length, details: limitIssues.length ? limitIssues : [`${count} étape${count > 1 ? 's' : ''}.`] },
  ];
}

// ------------------------------------------------------------------ Résumé en français

/** « Paramétrage — Mon outil » : libellé de l'espace et nom de l'outil, ou les identifiants à défaut. */
function storeLabel(toolId: string, storeId: string): string {
  const found = toolStores(toolId);
  const store = found?.stores.find((x) => x.id === storeId);
  return found ? `${store?.label ?? storeId} — ${found.tool.name}` : `${storeId} — outil ${toolId}`;
}

const OP_LABEL: Record<Comparison, string> = {
  eq: 'est égal à',
  ne: 'est différent de',
  gt: 'est supérieur à',
  ge: 'est supérieur ou égal à',
  lt: 'est inférieur à',
  le: 'est inférieur ou égal à',
  contains: 'contient',
  not_contains: 'ne contient pas',
  starts_with: 'commence par',
  ends_with: 'se termine par',
  empty: 'est vide',
  not_empty: "n'est pas vide",
};

const FORMAT_LABEL: Record<FileFormat, string> = { text: 'texte', json: 'JSON', csv: 'CSV', excel: 'Excel', pdf: 'PDF' };

const OPERATION_LABEL: Record<Operation['op'], string> = {
  filter: 'garder',
  compute: 'calculer',
  select: 'choisir les colonnes',
  remove: 'retirer des colonnes',
  rename: 'renommer',
  sort: 'trier',
  group: 'regrouper',
  distinct: 'dédoublonner',
  limit: 'limiter',
};

const AGGREGATE_LABEL: Record<Extract<Operation, { op: 'group' }>['aggregates'][number]['fn'], string> = {
  count: 'nombre',
  count_distinct: 'nombre de valeurs différentes',
  sum: 'somme',
  average: 'moyenne',
  min: 'plus petite valeur',
  max: 'plus grande valeur',
  first: 'première valeur',
  last: 'dernière valeur',
  join: 'liste des valeurs',
};

function valueText(v: Value): string {
  if (v.kind === 'literal') return v.value === null ? 'rien' : typeof v.value === 'string' ? `« ${v.value} »` : String(v.value);
  if (v.kind === 'ref') return `[${v.path}]`;
  if (v.kind === 'calc') return `${CALC[v.fn].label.toLowerCase()}(${v.args.map(valueText).join(' ; ')})`;
  if (v.kind === 'cases')
    return `selon les cas (${v.cases.map((c) => `si ${conditionText(c.condition)} : ${valueText(c.value)}`).join(' ; ')}${v.otherwise ? ` ; sinon ${valueText(v.otherwise)}` : ''})`;
  return `« ${v.text} »`;
}

const conditionText = (c: Condition) =>
  c.rules.map((r) => `${valueText(r.left)} ${OP_LABEL[r.op]}${r.right && !UNARY.includes(r.op) ? ` ${valueText(r.right)}` : ''}`).join(c.match === 'any' ? ' ou ' : ' et ');

const cols = (c: readonly string[]) => c.map((x) => `« ${x} »`).join(', ');

function operationText(o: Operation): string {
  switch (o.op) {
    case 'filter':
      return `garder les lignes où ${conditionText(o.condition)}`;
    case 'compute':
      return o.value
        ? `calculer « ${o.column} » = ${valueText(o.value)}`
        : `calculer « ${o.column} » : ${o.cases!.map((c) => `si ${conditionText(c.condition)} alors ${valueText(c.value)}`).join(', ')}${o.otherwise ? `, sinon ${valueText(o.otherwise)}` : ''}`;
    case 'select':
      return `garder les colonnes ${cols(o.columns)}`;
    case 'remove':
      return `retirer les colonnes ${cols(o.columns)}`;
    case 'rename':
      return `renommer ${o.columns.map((c) => `« ${c.from} » en « ${c.to} »`).join(', ')}`;
    case 'sort':
      return `trier par ${o.by.map((b) => `« ${b.column} »${b.order === 'desc' ? ' (décroissant)' : ''}`).join(', puis ')}`;
    case 'group': {
      const aggs = o.aggregates.map((a) => `${AGGREGATE_LABEL[a.fn]}${a.column ? ` de « ${a.column} »` : ''} → « ${a.as} »`);
      return `${o.by.length ? `regrouper par ${cols(o.by)}` : 'résumer toute la liste'}${aggs.length ? ` avec ${aggs.join(', ')}` : ''}`;
    }
    case 'distinct':
      return o.columns.length ? `une seule ligne par valeur de ${cols(o.columns)}` : 'retirer les lignes en double';
    case 'limit':
      return `${o.offset ? `sauter ${o.offset} ligne(s), puis ` : ''}garder ${o.count} ligne(s) au plus`;
  }
}

export function describePlan(plan: Plan, doc: ConnectorsDoc = currentConnectors().content): { depth: number; text: string }[] {
  const lines: { depth: number; text: string }[] = [];
  const ins = plan.trigger.inputs;
  lines.push({
    depth: 0,
    text: `Lancement manuel${ins.length ? `, en demandant : ${ins.map((i) => `${i.label}${i.required ? '' : ' (facultatif)'}`).join(', ')}` : ''}.`,
  });
  const lim = plan.limits;
  if (lim && Object.keys(lim).length)
    lines.push({
      depth: 0,
      text: `Limites propres : ${[
        ...(lim.timeout_min ? [`${lim.timeout_min} min au plus`] : []),
        ...(lim.connector_calls ? [`${lim.connector_calls} appels de connecteurs au plus`] : []),
        ...(lim.agent_calls !== undefined ? [`${lim.agent_calls} demandes à des agents au plus`] : []),
        ...(lim.iterations ? [`${lim.iterations} éléments par boucle au plus`] : []),
      ].join(', ')}.`,
    });
  const loc = (id: string) => plan.locations.find((l) => l.id === id)?.label ?? id;
  const describe = (steps: readonly Step[], depth: number) => {
    for (const s of steps) {
      describeStep(s, depth);
      // Réglages de l'appel et conduite en cas d'erreur, ajoutés à la phrase de l'étape.
      const extra = [
        ...(s.type === 'connector' && s.timeout_s ? [`délai ${s.timeout_s} s`] : []),
        ...(s.type === 'connector' && s.retries !== undefined ? [`${s.retries} nouvelle(s) tentative(s)`] : []),
        ...('on_error' in s && s.on_error
          ? [s.on_error.action === 'fallback' && s.on_error.value ? `en cas d'erreur, continuer avec ${valueText(s.on_error.value)}` : "en cas d'erreur, continuer (résultat : error)"]
          : []),
      ];
      const own = [...lines].reverse().find((l) => l.depth === depth);
      if (extra.length && own) own.text = `${own.text.replace(/[.:]$/, '')} (${extra.join(', ')}).`;
    }
  };
  const describeStep = (s: Step, depth: number) => {
    {
      switch (s.type) {
        case 'connector': {
          const found = findOperation(s.operation, doc);
          const label = found ? `« ${found.operation.label} » (${found.connector.name})` : `« ${s.operation} »`;
          const params = Object.entries(s.input).map(([k, v]) => `${k} = ${valueText(v)}`);
          const verb = found?.operation.effect === 'write' ? 'Modifier dans' : 'Interroger';
          const note = found?.operation.effect === 'write' ? ' (modification du service, non faite en simulation)' : '';
          const saved = s.save_to ? ` ; le fichier renvoyé est déposé dans « ${loc(s.save_to)} »${s.save_path ? ` sous ${valueText(s.save_path)}` : ''}` : '';
          lines.push({ depth, text: `${verb} ${label}${params.length ? ` avec ${params.join(', ')}` : ''}${note}${saved}.` });
          break;
        }
        case 'agent': {
          const name = agentInfo(s.agent)?.name ?? s.agent;
          const params = Object.entries(s.input).map(([k, v]) => `${k} = ${valueText(v)}`);
          const docs = s.documents.map((d) => (d.list ? `tous les fichiers de ${valueText(d.list)} (« ${loc(d.location)} »)` : `${valueText(d.path!)} de « ${loc(d.location)} »`));
          const given = [...(params.length ? [`les paramètres ${params.join(', ')}`] : []), ...(docs.length ? [`${docs.length > 1 ? 'les documents' : 'le document'} ${docs.join(', ')}`] : [])];
          const info = agentInfo(s.agent);
          const kind = agentResultKind({ usages: { structured: info?.structured ?? true, conversation: true } }, s.result);
          const what = { json: 'un résultat structuré', text: 'une réponse rédigée', files: 'des fichiers' }[kind];
          lines.push({
            depth,
            text: `Confier à l'agent IA « ${name} »${given.length ? ` ${given.join(' et ')}` : ''}, pour ${what} sans modification de données${s.files_to ? ` ; les fichiers qu'il produit sont déposés dans « ${loc(s.files_to)} »${s.files_folder ? `, sous-dossier ${valueText(s.files_folder)}` : ''}` : ''}.`,
          });
          break;
        }
        case 'for_each':
          lines.push({ depth, text: `Pour chaque élément « ${s.as} » de ${valueText(s.items)} :` });
          describe(s.steps, depth + 1);
          if (s.collect) {
            const cols = Object.entries(s.collect.columns).map(([k, v]) => `${k} = ${valueText(v)}`);
            lines.push({
              depth: depth + 1,
              text: `Puis récupérer une ligne${s.collect.item ? ` : « ${s.as} »` : ''}${cols.length ? `${s.collect.item ? ' complété de' : ' :'} ${cols.join(', ')}` : ''} (résultat : steps.${s.id}.rows).`,
            });
          }
          break;
        case 'if': {
          lines.push({ depth, text: `Si ${conditionText(s.condition)} :` });
          describe(s.then, depth + 1);
          if (s.else.length) {
            lines.push({ depth, text: 'Sinon :' });
            describe(s.else, depth + 1);
          }
          break;
        }
        case 'set':
          lines.push({ depth, text: `Retenir ${Object.entries(s.values).map(([k, v]) => `${k} = ${valueText(v)}`).join(', ')}.` });
          break;
        case 'output':
          lines.push({ depth, text: `Afficher « ${s.label} » : ${valueText(s.value)}.` });
          break;
        case 'list_files':
          lines.push({
            depth,
            text: `Lister les fichiers de « ${loc(s.location)} »${s.folder ? `, sous-dossier ${valueText(s.folder)}` : ''}${s.pattern ? `, motif « ${s.pattern} »` : ''}${s.recursive ? ', sous-dossiers compris' : ''}.`,
          });
          break;
        case 'read_file':
          lines.push({
            depth,
            text: `Lire le fichier ${valueText(s.path)} de « ${loc(s.location)} »${s.as === 'text' ? '' : ` (${FORMAT_LABEL[s.as]}${s.sheet ? `, feuille ${valueText(s.sheet)}` : ''}${!s.header && (s.as === 'csv' || s.as === 'excel') ? ", sans ligne d'en-tête" : ''})`}.`,
          });
          break;
        case 'write_file':
          lines.push({
            depth,
            text: `Déposer ${valueText(s.content)} dans le fichier ${valueText(s.path)} de « ${loc(s.location)} »${s.as === 'text' ? '' : ` (${FORMAT_LABEL[s.as]})`}${s.if_exists === 'fail' ? " (échec s'il existe déjà)" : ' (nouveau nom s\'il existe déjà)'}.`,
          });
          break;
        case 'move_file':
          lines.push({
            depth,
            text: `Déplacer le fichier ${valueText(s.path)} de « ${loc(s.from)} » vers « ${loc(s.to)} »${s.folder ? `, sous-dossier ${valueText(s.folder)}` : ''}.`,
          });
          break;
        case 'read_store': {
          const where = `l'espace « ${storeLabel(s.tool, s.store)} »`;
          const filter = Object.entries(s.where ?? {}).map(([k, v]) => `${k} = ${valueText(v)}`);
          lines.push({
            depth,
            text:
              s.read === 'records'
                ? `Lire les éléments de ${where}${filter.length ? ` (${filter.join(', ')})` : ''}${s.limit ? `, ${s.limit} au plus` : ''}.`
                : s.read === 'file_list'
                  ? `Lister les fichiers de ${where}.`
                  : `Lire le fichier ${valueText(s.name ?? { kind: 'literal', value: '' })} de ${where}${s.as === 'text' ? '' : ` (${FORMAT_LABEL[s.as]})`}.`,
          });
          break;
        }
        case 'write_store': {
          const where = `l'espace « ${storeLabel(s.tool, s.store)} »`;
          lines.push({
            depth,
            text:
              s.write === 'record'
                ? `Enregistrer ${[...(s.value ? [valueText(s.value)] : []), ...Object.entries(s.fields ?? {}).map(([k, v]) => `${k} = ${valueText(v)}`)].join(', ')} dans ${where}${s.record_id ? ` (élément ${valueText(s.record_id)})` : ''}.`
                : `Déposer ${valueText(s.content ?? { kind: 'literal', value: null })} dans le fichier ${valueText(s.name ?? { kind: 'literal', value: '' })} de ${where}${s.as === 'text' ? '' : ` (${FORMAT_LABEL[s.as]})`} (remplace le fichier du même nom).`,
          });
          break;
        }
        case 'append':
        case 'append_file': {
          const cols = Object.entries(s.columns).map(([k, v]) => `${k} = ${valueText(v)}`);
          const what =
            s.add === 'rows'
              ? `les lignes de ${valueText(s.value!)}${cols.length ? ` (avec ${cols.join(', ')})` : ''}`
              : `une ligne${s.value ? ` ${valueText(s.value)}` : ''}${cols.length ? `${s.value ? ' avec' : ''} ${cols.join(', ')}` : ''}`;
          lines.push({
            depth,
            text:
              s.type === 'append'
                ? `Ajouter ${what} à la liste « ${s.list} » (en mémoire, lue ensuite dans vars.${s.list}).`
                : `Ajouter ${what} au fichier ${valueText(s.path)} de « ${loc(s.location)} » (${s.as === 'excel' ? 'Excel' : 'CSV'}, écrit au fur et à mesure, visible à la fin de l'exécution seulement${s.if_exists === 'fail' ? ", échec s'il existe déjà" : ", nouveau nom s'il existe déjà"}).`,
          });
          break;
        }
        case 'transform':
          lines.push({ depth, text: `Traiter la liste ${valueText(s.items)} (chaque ligne : « ${s.as} ») :` });
          for (const o of s.operations) lines.push({ depth: depth + 1, text: `${operationText(o)[0].toUpperCase()}${operationText(o).slice(1)}.` });
          break;
        case 'stop':
          lines.push({ depth, text: `Arrêter${s.outcome === 'failure' ? ' en échec' : ''}${s.message ? ` avec le message ${valueText(s.message)}` : ''}.` });
          break;
      }
    }
  };
  describe(plan.steps, 0);
  return lines;
}
