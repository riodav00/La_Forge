/**
 * Étape « Confier à un agent » d'un workflow, côté serveur : demande unique à un agent du Studio (usage « résultat
 * structuré »), avec les droits du propriétaire du workflow.
 *
 * - l'agent doit être utilisable par le propriétaire, ouvert au résultat structuré, et le Studio ouvert ;
 * - les documents sont lus ici, dans les emplacements du workflow (droits et extensions vérifiés), puis transmis ;
 * - l'agent ne reçoit que ses outils de lecture : personne n'est là pour confirmer une modification ;
 * - le plafond du jour des agents (réglages du Studio) s'applique, et les appels d'IA sont rattachés à l'exécution.
 */
import { extname } from 'node:path';
import type { User } from '../core/auth.ts';
import { UserError } from '../pipeline/orchestrator.ts';
import { DOCUMENT_TYPES, MAX_FILE_BYTES, runStructured } from '../studio/runtime.ts';
import { studioEnabled } from '../studio/settings.ts';
import { agentSpec, listAgents, usableAgent } from '../studio/store.ts';
import { effectiveNative, shapePaths, shapeText, type OutputShape } from '../studio/spec.ts';
import type { FileHost } from './engine.ts';

export async function askAgent(
  agentId: string,
  user: User,
  input: Record<string, unknown>,
  documents: { location: string; path: string }[],
  files: Pick<FileHost, 'read'>,
  runId: number,
): Promise<unknown> {
  if (!studioEnabled()) throw new UserError("Le Studio d'agents n'est pas ouvert par l'administration.", 403, 'studio_disabled');
  const agent = usableAgent(agentId, user);
  const spec = agentSpec(agent.id);
  if (!spec.usages.structured)
    throw new UserError(`L'agent « ${spec.name} » ne rend pas de résultat structuré : ouvrez cet usage dans sa fiche.`, 409, 'usage');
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
  }
  return runStructured(agent, user, { input, files: attached }, { toolId: null, sessionId: null, workflowRunId: runId });
}

/** Nature d'un refus (steps.<id>.error.kind), pour « En cas d'erreur » et l'arrêt sur plafond du jour. */
export function agentErrorKind(e: unknown): string {
  if (!(e instanceof UserError)) return 'error';
  if (e.code === 'budget') return 'daily_quota';
  if (e.code === 'studio_disabled') return 'unavailable';
  if (e.code === 'usage' || e.code === 'confirmation_required' || e.code === 'content_refused') return 'refused';
  if (e.code === 'file') return 'file';
  if (e.status === 404) return 'not_found';
  if (e.status === 413) return 'invalid_input';
  if (e.status === 403 || e.status === 423) return 'refused';
  return 'error';
}

/** Agents qu'un workflow de cet utilisateur peut solliciter : utilisables par lui, ouverts au résultat structuré. */
export function workflowAgents(
  user: User,
): { id: string; name: string; description: string; output: OutputShape | null; shape: string; paths: string[]; documents: boolean }[] {
  if (!studioEnabled()) return [];
  return listAgents(user).flatMap((a) => {
    try {
      const spec = agentSpec(a.id);
      if (!spec.usages.structured) return [];
      const output = spec.output ?? null;
      return [
        {
          id: a.id,
          name: spec.name,
          description: spec.description,
          output,
          /** La forme en mots, et les chemins lisibles ensuite (« tva.0.taux »). */
          shape: output ? shapeText(output) : 'reponse (texte)',
          paths: output ? shapePaths(output) : ['reponse'],
          documents: effectiveNative(spec).documents,
        },
      ];
    } catch {
      return [];
    }
  });
}
