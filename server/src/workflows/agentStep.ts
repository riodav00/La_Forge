/**
 * Étape « Confier à un agent » d'un workflow, côté serveur : demande unique à un agent du Studio, avec les droits du
 * propriétaire du workflow. Trois résultats possibles, au choix de la carte :
 * - « json » : le résultat structuré de la fiche (champs réutilisables) ; l'agent doit ouvrir cet usage ;
 * - « text » : une réponse rédigée, rendue dans « reponse » ;
 * - « files » : les fichiers produits par l'interpréteur de code, déposés dans un emplacement (« fichiers »), avec la
 *   réponse rédigée qui les accompagne. Ni l'un ni l'autre n'exige de résultat structuré.
 *
 * - l'agent doit être utilisable par le propriétaire, et le Studio ouvert ;
 * - les documents sont lus ici, dans les emplacements du workflow (droits et extensions vérifiés), puis transmis ;
 * - l'agent ne reçoit que ses outils de lecture : personne n'est là pour confirmer une modification ;
 * - le plafond du jour des agents (réglages du Studio) s'applique, et les appels d'IA sont rattachés à l'exécution.
 */
import { extname } from 'node:path';
import type { User } from '../core/auth.ts';
import { UserError } from '../pipeline/orchestrator.ts';
import { DOCUMENT_TYPES, MAX_FILE_BYTES, runTask } from '../studio/runtime.ts';
import { readOutput } from '../studio/outputs.ts';
import { studioEnabled } from '../studio/settings.ts';
import { agentSpec, listAgents, usableAgent } from '../studio/store.ts';
import { effectiveNative, shapePaths, shapeText, type AgentSpec, type OutputShape } from '../studio/spec.ts';
import type { FileHost } from './engine.ts';
import type { AgentResultKind } from './plan.ts';

/** Résultat attendu d'une étape : celui de la carte, sinon structuré si l'agent l'ouvre, sinon une réponse rédigée. */
export function agentResultKind(spec: Pick<AgentSpec, 'usages'>, chosen: AgentResultKind | null | undefined): AgentResultKind {
  return chosen ?? (spec.usages.structured ? 'json' : 'text');
}

export async function askAgent(
  agentId: string,
  user: User,
  input: Record<string, unknown>,
  documents: { location: string; path: string }[],
  files: Pick<FileHost, 'read' | 'write'>,
  runId: number,
  filesTo: string | null = null,
  chosen: AgentResultKind | null = null,
  maxDocuments = 5,
  /** Sous-dossier de filesTo (créé au besoin) ; chemin contrôlé par l'hôte des fichiers. */
  folder: string | null = null,
): Promise<unknown> {
  if (!studioEnabled()) throw new UserError("Le Studio d'agents n'est pas ouvert par l'administration.", 403, 'studio_disabled');
  const agent = usableAgent(agentId, user);
  const spec = agentSpec(agent.id);
  const kind = agentResultKind(spec, chosen);
  if (kind === 'json' && !spec.usages.structured)
    throw new UserError(`L'agent « ${spec.name} » ne rend pas de résultat structuré : ouvrez cet usage dans sa fiche, ou attendez de lui un texte ou des fichiers.`, 409, 'usage');
  if (kind === 'files' && !filesTo) throw new UserError("Choisissez l'emplacement où déposer les fichiers produits par l'agent.", 400, 'invalid_input');
  const attached: { name: string; mime: string; data: Buffer }[] = [];
  for (const d of documents) {
    const mime = DOCUMENT_TYPES[extname(d.path).toLowerCase()];
    if (!mime) throw new UserError(`Le document « ${d.path} » n'est pas accepté par les agents. Formats possibles : ${Object.keys(DOCUMENT_TYPES).join(', ')}.`, 400, 'file');
    let f: Awaited<ReturnType<FileHost['read']>>;
    try {
      f = await files.read(d.location, d.path);
    } catch (e) {
      throw new UserError((e as Error).message, 400, 'file');
    }
    const data = Buffer.from(f.base64, 'base64');
    if (!data.length) throw new UserError(`Le document « ${f.path} » est vide.`, 400, 'file');
    if (data.length > MAX_FILE_BYTES) throw new UserError(`Le document « ${f.path} » dépasse ${MAX_FILE_BYTES / 1024 / 1024} Mo.`, 413, 'file');
    attached.push({ name: f.name.slice(0, 120), mime, data });
    // Taille totale confiée en une demande : celle d'un message de conversation (5 documents de 10 Mo) au plus.
    const total = attached.reduce((n, x) => n + x.data.length, 0);
    if (total > 5 * MAX_FILE_BYTES)
      throw new UserError(`Documents confiés trop volumineux ensemble (plus de ${(5 * MAX_FILE_BYTES) / 1024 / 1024} Mo) : confiez-les en plusieurs paquets.`, 413, 'file');
  }
  const r = await runTask(agent, user, { input, files: attached }, { toolId: null, sessionId: null, workflowRunId: runId, text: kind !== 'json', maxFiles: maxDocuments });
  // Réponse rédigée : toujours un objet (« reponse »), pour la lire comme les autres résultats (steps.<id>.reponse).
  const result = kind === 'json' ? r.result : { reponse: typeof r.result === 'string' ? r.result : JSON.stringify(r.result ?? '') };
  if (kind === 'files' && !r.files.length) throw new UserError(`L'agent « ${spec.name} » n'a produit aucun fichier.`, 422, 'no_file');
  // Ce que la Forge a retiré avant ou après l'agent : visible dans le résultat de l'étape (« avertissements_forge »).
  const withNotices = (v: unknown) =>
    r.notices.length && v && typeof v === 'object' && !Array.isArray(v) ? { ...(v as Record<string, unknown>), avertissements_forge: r.notices } : v;
  if (!filesTo || !r.files.length) return withNotices(result);
  // Fichiers produits (déjà contrôlés par la Forge) : déposés sans jamais écraser ; rendus avec le résultat, en « fichiers ».
  const deposited: { nom: string; chemin: string; taille: number; simule: boolean }[] = [];
  for (const f of r.files) {
    const out = readOutput(r.conversationId, f.id);
    if (!out) continue;
    try {
      const w = await files.write(filesTo, folder ? `${folder.replace(/[\\/]+$/, '')}/${out.name}` : out.name, out.data.toString('base64'), 'rename');
      deposited.push({ nom: w.name, chemin: w.path, taille: w.size ?? out.size, simule: Boolean(w.simulated) });
    } catch (e) {
      throw new UserError(`Fichier produit « ${out.name} » non déposé : ${(e as Error).message}`, 400, 'file');
    }
  }
  const base = result && typeof result === 'object' && !Array.isArray(result) ? (result as Record<string, unknown>) : { reponse: result };
  return withNotices({ ...base, fichiers: deposited });
}

/** Nature d'un refus (steps.<id>.error.kind), pour « En cas d'erreur » et l'arrêt sur plafond du jour. */
export function agentErrorKind(e: unknown): string {
  if (!(e instanceof UserError)) return 'error';
  if (e.code === 'budget') return 'daily_quota';
  if (e.code === 'studio_disabled') return 'unavailable';
  if (e.code === 'usage' || e.code === 'confirmation_required' || e.code === 'content_refused') return 'refused';
  if (e.code === 'file' || e.code === 'no_file') return 'file';
  if (e.status === 404) return 'not_found';
  if (e.status === 413) return 'invalid_input';
  if (e.status === 403 || e.status === 423) return 'refused';
  return 'error';
}

/**
 * Agents qu'un workflow de cet utilisateur peut solliciter : tous ceux qu'il peut utiliser. « structured » dit si
 * l'agent rend un résultat structuré (sinon : texte ou fichiers seulement).
 */
export function workflowAgents(user: User): {
  id: string;
  name: string;
  description: string;
  structured: boolean;
  output: OutputShape | null;
  shape: string;
  paths: string[];
  documents: boolean;
  interpreter: boolean;
}[] {
  if (!studioEnabled()) return [];
  return listAgents(user).flatMap((a) => {
    try {
      const spec = agentSpec(a.id);
      const structured = spec.usages.structured;
      const output = structured ? (spec.output ?? null) : null;
      return [
        {
          id: a.id,
          name: spec.name,
          description: spec.description,
          structured,
          output,
          /** La forme en mots, et les chemins lisibles ensuite (« tva.0.taux »). */
          shape: output ? shapeText(output) : 'reponse (texte)',
          paths: output ? shapePaths(output) : ['reponse'],
          documents: effectiveNative(spec).documents,
          /** Calcule avec l'interpréteur de code : peut produire des fichiers (tableau, graphique). */
          interpreter: effectiveNative(spec).codeInterpreter,
        },
      ];
    } catch {
      return [];
    }
  });
}
