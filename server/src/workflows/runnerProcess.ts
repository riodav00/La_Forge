/**
 * Processus d'exécution d'un workflow (ADR-002), lancé par le serveur de la Forge (workflows/runs.ts).
 *
 * Il ne reçoit que le plan, les valeurs de lancement et les limites ; aucun secret (variables d'environnement
 * filtrées au lancement) et aucun accès à la base. Chaque effet (appel de connecteur…) est demandé au serveur
 * par message, et le serveur applique les règles de la passerelle. Mémoire bornée (--max-old-space-size),
 * durée bornée (le serveur arrête le processus au-delà).
 */
import { execute, type EngineLimits, type Host, type RunMode, type StepEvent } from './engine.ts';
import { PlanSchema } from './plan.ts';

export type ToRunner =
  | { type: 'start'; plan: unknown; inputs: Record<string, unknown>; limits: EngineLimits; mode: RunMode }
  | { type: 'reply'; id: number; ok: true; value: unknown }
  | { type: 'reply'; id: number; ok: false; error: string; kind?: string };

export type FromRunner =
  | { type: 'host'; id: number; method: HostMethod; args: unknown[] }
  | { type: 'step'; event: StepEvent }
  | { type: 'done'; result: Awaited<ReturnType<typeof execute>> }
  | { type: 'crash'; message: string };

/** Effets que l'exécuteur peut demander au serveur (un par méthode de l'hôte). */
export const HOST_METHODS = ['call', 'files.list', 'files.read', 'files.write', 'files.move', 'files.appendOpen', 'files.appendWrite', 'files.appendClose', 'stores.records', 'stores.put', 'stores.list', 'stores.read', 'stores.write', 'agent'] as const;
export type HostMethod = (typeof HOST_METHODS)[number];

const send = (m: FromRunner) => process.send?.(m);
const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
let seq = 0;
let started = false;

process.on('message', (m: ToRunner) => {
  if (m.type === 'reply') {
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.ok) p.resolve(m.value);
    else p.reject(Object.assign(new Error(m.error), { kind: m.kind }));
    return;
  }
  if (m.type === 'start' && !started) {
    started = true;
    void run(m);
  }
});

function ask<T>(method: HostMethod, ...args: unknown[]): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
    send({ type: 'host', id, method, args });
  });
}

function remoteHost(): Host {
  return {
    call: (operation, input, opts) => ask('call', operation, input, opts ?? {}),
    agent: (agentId, input, documents, filesTo, result, folder) => ask('agent', agentId, input, documents, filesTo ?? null, result ?? null, folder ?? null),
    files: {
      list: (location, opts) => ask('files.list', location, opts),
      read: (location, path) => ask('files.read', location, path),
      write: (location, path, content, ifExists) => ask('files.write', location, path, content, ifExists),
      move: (from, path, to, folder, ifExists) => ask('files.move', from, path, to, folder, ifExists),
      appendOpen: (location, path, ifExists) => ask('files.appendOpen', location, path, ifExists),
      appendWrite: (handle, base64) => ask('files.appendWrite', handle, base64),
      appendClose: (handle, convert) => ask('files.appendClose', handle, convert),
    },
    stores: {
      records: (tool, store, where, limit) => ask('stores.records', tool, store, where, limit),
      put: (tool, store, recordId, data) => ask('stores.put', tool, store, recordId, data),
      list: (tool, store) => ask('stores.list', tool, store),
      read: (tool, store, name) => ask('stores.read', tool, store, name),
      write: (tool, store, name, content) => ask('stores.write', tool, store, name, content),
    },
  };
}

async function run(m: Extract<ToRunner, { type: 'start' }>) {
  try {
    const plan = PlanSchema.parse(m.plan);
    const result = await execute(plan, {
      inputs: m.inputs,
      limits: m.limits,
      mode: m.mode,
      emit: (event) => send({ type: 'step', event }),
      host: remoteHost(),
    });
    send({ type: 'done', result });
  } catch (e) {
    send({ type: 'crash', message: (e as Error).message });
  } finally {
    process.disconnect?.();
  }
}
