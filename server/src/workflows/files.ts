/**
 * Fichiers des workflows côté serveur (ADR-002) : racines ouvertes par l'administration, liaisons des emplacements,
 * et opérations (lister, lire, déposer, déplacer) exécutées POUR l'exécuteur, qui n'a lui-même aucun accès au disque.
 *
 * Garde-fous, à chaque opération :
 * - un chemin vient toujours du workflow sous forme RELATIVE : jamais de chemin absolu, de lecteur, de « .. »,
 *   de caractère interdit ; le chemin final est recalculé et doit rester dans le dossier de l'emplacement,
 *   liens symboliques compris (chemin réel) ;
 * - droits de la racine ET de l'emplacement (lecture, écriture, déplacement), extensions permises ;
 * - jamais d'écrasement (écriture exclusive), jamais de suppression ; tailles et nombre de fichiers bornés ;
 * - en simulation, les lectures sont réelles ; dépôts et déplacements sont calculés (nom final compris) mais pas faits.
 */
import { constants } from 'node:fs';
import { appendFile, copyFile, link, lstat, mkdir, readdir, readFile, realpath, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dataDir } from '../core/config.ts';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { User } from '../core/auth.ts';
import { userGroups } from '../core/auth.ts';
import { all, json, one, run } from '../core/db.ts';
import { UserError } from '../pipeline/orchestrator.ts';
import type { FileChange, FileEntry, FileHost, RunMode } from './engine.ts';
import { canRead, canWrite, WRITE_EXTENSIONS, type Access, type IfExists, type Location, type Plan } from './plan.ts';
import { workflowSettings } from './settings.ts';

// ------------------------------------------------------------------ Racines (administration)

export interface FileRoot {
  id: string;
  label: string;
  description: string;
  path: string;
  access: Access;
  accept: string[] | null;
  openToAll: boolean;
  enabled: boolean;
  users: number[];
  groups: number[];
}

interface RootRow {
  id: string;
  label: string;
  description: string;
  path: string;
  access: Access;
  accept: string | null;
  open_to_all: number;
  enabled: number;
}

function toRoot(r: RootRow): FileRoot {
  const access = all<{ user_id: number | null; group_id: number | null }>('SELECT user_id, group_id FROM file_root_access WHERE root_id = ?', [r.id]);
  return {
    id: r.id,
    label: r.label,
    description: r.description,
    path: r.path,
    access: r.access,
    accept: json.parse<string[] | null>(r.accept, null),
    openToAll: Boolean(r.open_to_all),
    enabled: Boolean(r.enabled),
    users: access.flatMap((a) => (a.user_id === null ? [] : [a.user_id])),
    groups: access.flatMap((a) => (a.group_id === null ? [] : [a.group_id])),
  };
}

export function fileRoots(): FileRoot[] {
  return all<RootRow>('SELECT * FROM file_roots ORDER BY label').map(toRoot);
}

export function fileRoot(id: string): FileRoot | null {
  const r = one<RootRow>('SELECT * FROM file_roots WHERE id = ?', [id]);
  return r ? toRoot(r) : null;
}

/** Racine utilisable par cet agent : active, et ouverte à tous, à lui ou à l'un de ses groupes. */
export function rootAllowed(root: FileRoot, userId: number): boolean {
  if (!root.enabled) return false;
  if (root.openToAll || root.users.includes(userId)) return true;
  const groups = userGroups(userId);
  return root.groups.some((g) => groups.includes(g));
}

export function rootsFor(userId: number): FileRoot[] {
  return fileRoots().filter((r) => rootAllowed(r, userId));
}

export interface RootInput {
  id: string;
  label: string;
  description: string;
  path: string;
  access: Access;
  accept: string[] | null;
  openToAll: boolean;
  enabled: boolean;
  users: number[];
  groups: number[];
}

export function saveFileRoot(input: RootInput, adminId: number, create: boolean): void {
  if (!isAbsolute(input.path)) throw new UserError('Le chemin doit être absolu (ex. D:\\Echanges\\Entree ou \\\\serveur\\partage\\dossier).', 400);
  const bad = input.access !== 'read' ? (input.accept ?? []).filter((e) => !WRITE_EXTENSIONS.includes(e)) : [];
  if (bad.length) throw new UserError(`Extensions jamais permises en écriture : ${bad.join(', ')}`, 400);
  const exists = Boolean(one('SELECT 1 FROM file_roots WHERE id = ?', [input.id]));
  if (create && exists) throw new UserError(`Un dossier « ${input.id} » existe déjà.`, 409);
  if (!create && !exists) throw new UserError('Dossier introuvable.', 404);
  const values = [input.label, input.description, resolve(input.path), input.access, input.accept?.length ? JSON.stringify(input.accept) : null, input.openToAll ? 1 : 0, input.enabled ? 1 : 0];
  if (create) run('INSERT INTO file_roots (label, description, path, access, accept, open_to_all, enabled, created_by, id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [...values, adminId, input.id]);
  else run("UPDATE file_roots SET label = ?, description = ?, path = ?, access = ?, accept = ?, open_to_all = ?, enabled = ?, updated_at = datetime('now') WHERE id = ?", [...values, input.id]);
  run('DELETE FROM file_root_access WHERE root_id = ?', [input.id]);
  for (const u of input.users) run('INSERT INTO file_root_access (root_id, user_id) VALUES (?, ?)', [input.id, u]);
  for (const g of input.groups) run('INSERT INTO file_root_access (root_id, group_id) VALUES (?, ?)', [input.id, g]);
}

export function deleteFileRoot(id: string): void {
  const used = one<{ n: number }>('SELECT COUNT(*) AS n FROM workflow_bindings WHERE root_id = ?', [id])!.n;
  if (used) throw new UserError(`Ce dossier est relié à ${used} emplacement(s) de workflow : coupez-le plutôt que de le supprimer.`, 409);
  run('DELETE FROM file_roots WHERE id = ?', [id]);
}

/** Le dossier est-il joignable depuis le serveur ? (un partage réseau peut être momentanément indisponible) */
export async function rootReachable(path: string): Promise<{ ok: boolean; detail: string | null }> {
  const check = stat(path).then(
    (s) => (s.isDirectory() ? { ok: true, detail: null } : { ok: false, detail: "Ce chemin n'est pas un dossier." }),
    (e: NodeJS.ErrnoException) => ({ ok: false, detail: e.code === 'ENOENT' ? 'Dossier introuvable depuis le serveur.' : `Dossier inaccessible (${e.code ?? e.message}).` }),
  );
  const timeout = new Promise<{ ok: boolean; detail: string }>((r) => setTimeout(() => r({ ok: false, detail: 'Pas de réponse du dossier (partage réseau ?).' }), 3000).unref());
  return Promise.race([check, timeout]);
}

export function rootUsage(id: string): number {
  return one<{ n: number }>('SELECT COUNT(*) AS n FROM workflow_bindings WHERE root_id = ?', [id])!.n;
}

// ------------------------------------------------------------------ Chemins relatifs

const FORBIDDEN = /[<>:"|?*\u0000-\u001f]/;
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/** Segments d'un chemin relatif venu d'un workflow ; refuse tout ce qui pourrait sortir du dossier. */
export function relativeSegments(raw: string, what = 'Chemin'): string[] {
  const text = raw.trim();
  if (!text) return [];
  if (text.length > 400) throw new UserError(`${what} trop long`, 400);
  if (isAbsolute(text) || /^[a-zA-Z]:/.test(text) || text.startsWith('\\\\') || text.startsWith('/'))
    throw new UserError(`${what} « ${text} » : seul un chemin relatif à l'emplacement est permis`, 400);
  const segments = text.split(/[\\/]+/).filter((s) => s !== '');
  for (const s of segments) {
    if (s === '.' || s === '..') throw new UserError(`${what} « ${text} » : « ${s} » interdit`, 400);
    if (FORBIDDEN.test(s) || RESERVED.test(s) || /[. ]$/.test(s)) throw new UserError(`${what} « ${text} » : nom « ${s} » non permis`, 400);
    if (s.length > 200) throw new UserError(`${what} « ${text} » : nom trop long`, 400);
  }
  if (segments.length > 20) throw new UserError(`${what} « ${text} » : trop de sous-dossiers`, 400);
  return segments;
}

const toSlash = (p: string) => p.split(sep).join('/');
const sameOrInside = (base: string, target: string) => {
  const r = relative(base, target);
  return r === '' || (!r.startsWith('..') && !isAbsolute(r));
};

// ------------------------------------------------------------------ Liaisons des emplacements

export interface BindingInfo {
  location: Location;
  root: { id: string; label: string; path: string; access: Access } | null;
  folder: string;
  /** Pourquoi l'emplacement ne peut pas servir (null : prêt). */
  problem: string | null;
}

function bindingProblem(loc: Location, root: FileRoot | null, userId: number): string | null {
  if (!root) return 'Emplacement à relier à un dossier';
  if (!rootAllowed(root, userId)) return root.enabled ? `Dossier « ${root.label} » non ouvert à cet agent` : `Dossier « ${root.label} » coupé par l'administration`;
  if (canRead(loc.access) && !canRead(root.access)) return `Le dossier « ${root.label} » ne permet pas la lecture`;
  if (canWrite(loc.access) && !canWrite(root.access)) return `Le dossier « ${root.label} » ne permet pas l'écriture`;
  const outside = (loc.accept ?? []).filter((e) => root.accept && !root.accept.includes(e));
  if (outside.length) return `Le dossier « ${root.label} » n'accepte pas : ${outside.join(', ')}`;
  return null;
}

/**
 * État de chaque emplacement du plan pour ce workflow : liaisons de son auteur, remplacées par les dossiers personnels
 * de l'utilisateur s'il en a choisi (workflow lancé depuis une application, ADR-004 lot 2). Les droits sont ceux de
 * `userId` : un dossier de l'auteur qui ne lui est pas ouvert n'est pas utilisable.
 */
export function workflowBindings(workflowId: string, plan: Pick<Plan, 'locations'>, userId: number): BindingInfo[] {
  const rows = all<{ location_id: string; root_id: string; folder: string }>('SELECT location_id, root_id, folder FROM workflow_bindings WHERE workflow_id = ?', [workflowId]);
  const own = all<{ location_id: string; root_id: string; folder: string }>(
    'SELECT location_id, root_id, folder FROM workflow_user_bindings WHERE workflow_id = ? AND user_id = ?',
    [workflowId, userId],
  );
  return plan.locations.map((loc) => {
    const b = own.find((r) => r.location_id === loc.id) ?? rows.find((r) => r.location_id === loc.id);
    const root = b ? fileRoot(b.root_id) : null;
    return {
      location: loc,
      root: root ? { id: root.id, label: root.label, path: root.path, access: root.access } : null,
      folder: b?.folder ?? '',
      problem: bindingProblem(loc, root, userId),
    };
  });
}

/** Dossier personnel (rootId null : retour au dossier de l'auteur) d'un utilisateur qui lance le workflow depuis une application. */
export function bindPersonalLocation(workflowId: string, plan: Pick<Plan, 'locations'>, user: User, locationId: string, rootId: string | null, folder = ''): BindingInfo {
  const loc = plan.locations.find((l) => l.id === locationId);
  if (!loc) throw new UserError(`Emplacement « ${locationId} » absent de ce workflow.`, 404);
  if (rootId === null) {
    run('DELETE FROM workflow_user_bindings WHERE workflow_id = ? AND user_id = ? AND location_id = ?', [workflowId, user.id, locationId]);
  } else {
    const root = fileRoot(rootId);
    if (!root || !rootAllowed(root, user.id)) throw new UserError('Dossier introuvable ou non ouvert à votre compte.', 404);
    const problem = bindingProblem(loc, root, user.id);
    if (problem) throw new UserError(problem, 400);
    const clean = relativeSegments(folder, 'Sous-dossier').join('/');
    run(
      `INSERT INTO workflow_user_bindings (workflow_id, user_id, location_id, root_id, folder) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (workflow_id, user_id, location_id) DO UPDATE SET root_id = excluded.root_id, folder = excluded.folder, updated_at = datetime('now')`,
      [workflowId, user.id, locationId, rootId, clean],
    );
  }
  return workflowBindings(workflowId, plan, user.id).find((b) => b.location.id === locationId)!;
}

/** Relie (ou délie, rootId null) un emplacement. Le dossier doit être ouvert à l'auteur et compatible avec l'emplacement. */
export function bindLocation(workflowId: string, plan: Pick<Plan, 'locations'>, user: User, locationId: string, rootId: string | null, folder = ''): BindingInfo {
  const loc = plan.locations.find((l) => l.id === locationId);
  if (!loc) throw new UserError(`Emplacement « ${locationId} » absent de ce workflow.`, 404);
  if (rootId === null) {
    run('DELETE FROM workflow_bindings WHERE workflow_id = ? AND location_id = ?', [workflowId, locationId]);
  } else {
    const root = fileRoot(rootId);
    if (!root || !rootAllowed(root, user.id)) throw new UserError('Dossier introuvable ou non ouvert à votre compte.', 404);
    const problem = bindingProblem(loc, root, user.id);
    if (problem) throw new UserError(problem, 400);
    const clean = relativeSegments(folder, 'Sous-dossier').join('/');
    run(
      `INSERT INTO workflow_bindings (workflow_id, location_id, root_id, folder, updated_by) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (workflow_id, location_id) DO UPDATE SET root_id = excluded.root_id, folder = excluded.folder, updated_by = excluded.updated_by, updated_at = datetime('now')`,
      [workflowId, locationId, rootId, clean, user.id],
    );
  }
  return workflowBindings(workflowId, plan, user.id).find((b) => b.location.id === locationId)!;
}

// ------------------------------------------------------------------ Opérations (hôte des fichiers d'une exécution)

interface Bound {
  location: Location;
  root: FileRoot;
  /** Dossier de l'emplacement : racine + sous-dossier de la liaison. */
  base: string;
}

function patternTest(pattern: string | null): (name: string) => boolean {
  if (!pattern) return () => true;
  const parts = pattern
    .split(';')
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => new RegExp(`^${p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i'));
  return (name) => parts.some((r) => r.test(name));
}

/**
 * Hôte des fichiers pour une exécution : emplacements résolus au lancement (liaisons vérifiées), mode figé.
 * En simulation, les fichiers « déposés » ou « déplacés » sont mémorisés pour que les noms calculés ensuite restent cohérents.
 */
export class ServerFileHost implements FileHost {
  private readonly simulatedPresent = new Set<string>();
  private readonly simulatedGone = new Set<string>();
  /**
   * Fichiers remplis au fil de l'exécution : le contenu s'accumule dans un temporaire du dossier de données de la
   * Forge (jamais dans le dossier de l'utilisateur), et n'est déposé sous son nom qu'à la fin, complet.
   */
  private readonly appends = new Map<string, { location: string; path: string; ifExists: IfExists; temp: string; size: number }>();

  constructor(
    private readonly bound: Map<string, Bound>,
    private readonly mode: RunMode,
  ) {}

  /** Résout les liaisons du plan au lancement ; refuse si un emplacement n'est pas prêt. */
  static forRun(workflowId: string, plan: Plan, user: User, mode: RunMode): ServerFileHost {
    const bound = new Map<string, Bound>();
    const problems: string[] = [];
    for (const b of workflowBindings(workflowId, plan, user.id)) {
      if (b.problem || !b.root) {
        problems.push(`${b.location.label} : ${b.problem}`);
        continue;
      }
      const root = fileRoot(b.root.id)!;
      bound.set(b.location.id, { location: b.location, root, base: join(root.path, ...relativeSegments(b.folder, 'Sous-dossier')) });
    }
    if (problems.length) throw new UserError(`Emplacements à relier avant d'exécuter : ${problems.join(' ; ')}`, 400);
    return new ServerFileHost(bound, mode);
  }

  private get(location: string, need: 'read' | 'write' | 'read_write'): Bound {
    const b = this.bound.get(location);
    if (!b) throw new UserError(`Emplacement « ${location} » inconnu de ce workflow`, 400);
    const ok = (a: Access) => (need === 'read' ? canRead(a) : need === 'write' ? canWrite(a) : a === 'read_write');
    if (!ok(b.location.access) || !ok(b.root.access)) {
      const what = need === 'read' ? 'la lecture' : need === 'write' ? "l'écriture" : 'le déplacement de fichiers hors de cet emplacement';
      throw new UserError(`L'emplacement « ${b.location.label} » ne permet pas ${what}`, 403);
    }
    return b;
  }

  private accepted(b: Bound, name: string, writing: boolean): void {
    const ext = extname(name).toLowerCase();
    if (writing && !WRITE_EXTENSIONS.includes(ext)) throw new UserError(`Extension « ${ext || 'aucune'} » jamais permise en écriture`, 403);
    for (const list of [b.location.accept, b.root.accept]) {
      if (list && !list.includes(ext)) throw new UserError(`Extension « ${ext || 'aucune'} » non permise dans l'emplacement « ${b.location.label} »`, 403);
    }
  }

  /** Chemin complet d'un chemin relatif à l'emplacement, vérifié (chemin réel compris si le fichier existe). */
  private async target(b: Bound, rel: string, what = 'Fichier'): Promise<{ full: string; rel: string }> {
    const segments = relativeSegments(rel, what);
    const full = join(b.base, ...segments);
    if (!sameOrInside(b.base, full)) throw new UserError(`${what} hors de l'emplacement`, 403);
    let realBase: string;
    try {
      realBase = await realpath(b.base);
    } catch {
      throw new UserError(`Le dossier de l'emplacement « ${b.location.label} » est introuvable ou inaccessible`, 503);
    }
    // Le plus long préfixe existant du chemin doit, lui aussi, rester dans l'emplacement (liens symboliques).
    let probe = full;
    for (;;) {
      try {
        const real = await realpath(probe);
        if (!sameOrInside(realBase, real)) throw new UserError(`${what} hors de l'emplacement (lien)`, 403);
        break;
      } catch (e) {
        if (e instanceof UserError) throw e;
        const parent = resolve(probe, '..');
        if (parent === probe || !sameOrInside(b.base, parent)) break;
        probe = parent;
      }
    }
    return { full, rel: segments.join('/') };
  }

  private async exists(full: string): Promise<boolean> {
    if (this.simulatedPresent.has(full)) return true;
    if (this.simulatedGone.has(full)) return false;
    return lstat(full).then(
      () => true,
      () => false,
    );
  }

  /** Nom libre à l'arrivée : jamais d'écrasement. */
  private async freeName(full: string, ifExists: IfExists, label: string): Promise<{ full: string; renamed: boolean }> {
    if (!(await this.exists(full))) return { full, renamed: false };
    if (ifExists === 'fail') throw new UserError(`Le fichier « ${label} » existe déjà (jamais d'écrasement)`, 409);
    const ext = extname(full);
    const stem = full.slice(0, full.length - ext.length);
    for (let i = 2; i < 1000; i++) {
      const candidate = `${stem} (${i})${ext}`;
      if (!(await this.exists(candidate))) return { full: candidate, renamed: true };
    }
    throw new UserError(`Trop de fichiers nommés « ${label} »`, 409);
  }

  async list(location: string, opts: { folder: string; pattern: string | null; recursive: boolean }): Promise<FileEntry[]> {
    const b = this.get(location, 'read');
    const { maxListEntries } = workflowSettings().files;
    const dir = await this.target(b, opts.folder, 'Sous-dossier');
    const match = patternTest(opts.pattern);
    const out: FileEntry[] = [];
    const walk = async (folder: string, depth: number) => {
      let entries;
      try {
        entries = await readdir(folder, { withFileTypes: true });
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        throw new UserError(code === 'ENOENT' ? `Dossier « ${toSlash(relative(b.base, folder)) || b.location.label} » introuvable` : `Dossier inaccessible (${code})`, 404);
      }
      for (const e of entries.sort((x, y) => x.name.localeCompare(y.name, 'fr'))) {
        const full = join(folder, e.name);
        if (e.isSymbolicLink()) continue; // jamais suivis
        if (e.isDirectory()) {
          if (opts.recursive && depth < 5) await walk(full, depth + 1);
          continue;
        }
        if (!e.isFile() || this.simulatedGone.has(full) || !match(e.name)) continue;
        const ext = extname(e.name).toLowerCase();
        if ((b.location.accept && !b.location.accept.includes(ext)) || (b.root.accept && !b.root.accept.includes(ext))) continue;
        if (out.length >= maxListEntries) throw new UserError(`Trop de fichiers : plus de ${maxListEntries} dans « ${b.location.label} » (précisez un motif ou un sous-dossier)`, 413);
        const s = await stat(full);
        const path = toSlash(relative(b.base, full));
        out.push({ name: e.name, path, folder: toSlash(relative(b.base, folder)), extension: ext, size: s.size, modified: s.mtime.toISOString() });
      }
    };
    await walk(dir.full, 0);
    return out;
  }

  async read(location: string, path: string): Promise<{ name: string; path: string; size: number; base64: string }> {
    const b = this.get(location, 'read');
    const t = await this.target(b, path);
    this.accepted(b, t.full, false);
    const { maxReadMb } = workflowSettings().files;
    let s;
    try {
      s = await lstat(t.full);
    } catch {
      throw new UserError(`Fichier « ${t.rel} » introuvable dans « ${b.location.label} »`, 404);
    }
    if (!s.isFile()) throw new UserError(`« ${t.rel} » n'est pas un fichier`, 400);
    if (s.size > maxReadMb * 1024 * 1024) throw new UserError(`Fichier « ${t.rel} » trop volumineux (plus de ${maxReadMb} Mo)`, 413);
    // Octets bruts : le décodage (texte, CSV, Excel, PDF) se fait dans le processus d'exécution, pas dans le serveur.
    const bytes = await readFile(t.full);
    return { name: basename(t.full), path: t.rel, size: bytes.byteLength, base64: bytes.toString('base64') };
  }

  async write(location: string, path: string, base64: string, ifExists: IfExists): Promise<FileChange> {
    const b = this.get(location, 'write');
    const t = await this.target(b, path);
    if (!t.rel) throw new UserError('Nom de fichier manquant', 400);
    this.accepted(b, t.full, true);
    const content = Buffer.from(base64, 'base64');
    const size = content.byteLength;
    const { maxWriteMb } = workflowSettings().files;
    if (size > maxWriteMb * 1024 * 1024) throw new UserError(`Contenu trop volumineux (plus de ${maxWriteMb} Mo)`, 413);
    const dest = await this.freeName(t.full, ifExists, t.rel);
    const rel = toSlash(relative(b.base, dest.full));
    if (this.mode === 'simulation') {
      this.simulatedPresent.add(dest.full);
      return { name: basename(dest.full), path: rel, size, renamed: dest.renamed, simulated: true };
    }
    await mkdir(resolve(dest.full, '..'), { recursive: true });
    try {
      await writeFile(dest.full, content, { flag: 'wx' }); // exclusif : jamais d'écrasement, même en cas de course
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new UserError(`Le fichier « ${rel} » existe déjà (jamais d'écrasement)`, 409);
      throw new UserError(`Écriture impossible dans « ${b.location.label} » (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`, 500);
    }
    return { name: basename(dest.full), path: rel, size, renamed: dest.renamed, simulated: false };
  }

  async appendOpen(location: string, path: string, ifExists: IfExists): Promise<{ handle: string }> {
    const b = this.get(location, 'write');
    const t = await this.target(b, path);
    if (!t.rel) throw new UserError('Nom de fichier manquant', 400);
    this.accepted(b, t.full, true);
    // Refus d'emblée si le nom est pris et qu'il ne faut pas renommer (plutôt qu'à la fin, après tout le travail).
    if (ifExists === 'fail' && (await this.exists(t.full))) throw new UserError(`Le fichier « ${t.rel} » existe déjà (jamais d'écrasement)`, 409);
    if (this.appends.size >= 10) throw new UserError('10 fichiers remplis au fil de l’exécution au plus', 400);
    const handle = randomBytes(12).toString('hex');
    const dir = resolve(dataDir(), 'workflow-appends');
    await mkdir(dir, { recursive: true });
    const temp = join(dir, `${handle}.part`);
    await writeFile(temp, '', { flag: 'wx' });
    this.appends.set(handle, { location, path, ifExists, temp, size: 0 });
    return { handle };
  }

  async appendWrite(handle: string, base64: string): Promise<{ size: number }> {
    const a = this.appends.get(handle);
    if (!a) throw new UserError('Fichier en cours inconnu', 400);
    const chunk = Buffer.from(base64, 'base64');
    const { maxWriteMb } = workflowSettings().files;
    if (a.size + chunk.byteLength > maxWriteMb * 1024 * 1024) throw new UserError(`Fichier trop volumineux (plus de ${maxWriteMb} Mo)`, 413);
    await appendFile(a.temp, chunk);
    a.size += chunk.byteLength;
    return { size: a.size };
  }

  /**
   * Fin : le contenu accumulé est déposé sous son nom (converti en classeur pour Excel), avec les règles de tout
   * dépôt (droits, extensions, jamais d'écrasement, simulé en simulation). convert null : abandon, rien n'est déposé.
   */
  async appendClose(handle: string, convert: { as: 'csv' | 'excel'; sheet?: string; delimiter?: string } | null): Promise<FileChange> {
    const a = this.appends.get(handle);
    if (!a) throw new UserError('Fichier en cours inconnu', 400);
    this.appends.delete(handle);
    try {
      if (!convert) return { name: basename(a.path), path: a.path, renamed: false, simulated: this.mode === 'simulation' };
      let content = await readFile(a.temp);
      if (convert.as === 'excel') {
        const { writeWorkbook } = await import('../formats/excel.ts');
        const rows = content
          .toString('utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as unknown);
        content = Buffer.from(writeWorkbook(rows, '.xlsx', { sheet: convert.sheet }));
      }
      return await this.write(a.location, a.path, content.toString('base64'), a.ifExists);
    } finally {
      await rm(a.temp, { force: true });
    }
  }

  /** Abandon de tous les fichiers en cours (exécution arrêtée, processus disparu). */
  async discardAppends(): Promise<void> {
    for (const handle of [...this.appends.keys()]) await this.appendClose(handle, null).catch(() => undefined);
  }

  async move(from: string, path: string, to: string, folder: string, ifExists: IfExists): Promise<FileChange> {
    const src = this.get(from, 'read_write');
    const dst = this.get(to, 'write');
    const s = await this.target(src, path);
    if (!s.rel) throw new UserError('Nom de fichier manquant', 400);
    if (!(await this.exists(s.full))) throw new UserError(`Fichier « ${s.rel} » introuvable dans « ${src.location.label} »`, 404);
    if (this.mode !== 'simulation') {
      const st = await lstat(s.full);
      if (!st.isFile()) throw new UserError(`« ${s.rel} » n'est pas un fichier`, 400);
    }
    const name = basename(s.full);
    this.accepted(dst, name, true);
    const d = await this.target(dst, [...relativeSegments(folder, 'Sous-dossier'), name].join('/'));
    if (d.full === s.full) throw new UserError('Le fichier est déjà à cet endroit', 400);
    const dest = await this.freeName(d.full, ifExists, d.rel);
    const rel = toSlash(relative(dst.base, dest.full));
    if (this.mode === 'simulation') {
      this.simulatedGone.add(s.full);
      this.simulatedPresent.delete(s.full);
      this.simulatedPresent.add(dest.full);
      return { name: basename(dest.full), path: rel, from: s.rel, renamed: dest.renamed, simulated: true };
    }
    await mkdir(resolve(dest.full, '..'), { recursive: true });
    // Jamais d'écrasement, même si un fichier apparaît entre-temps : un lien physique échoue si l'arrivée existe
    // (un simple renommage, lui, remplacerait le fichier). Autre disque ou partage sans liens : copie exclusive.
    try {
      await link(s.full, dest.full);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') throw new UserError(`Le fichier « ${rel} » existe déjà (jamais d'écrasement)`, 409);
      try {
        await copyFile(s.full, dest.full, constants.COPYFILE_EXCL);
      } catch (e2) {
        const c2 = (e2 as NodeJS.ErrnoException).code;
        if (c2 === 'EEXIST') throw new UserError(`Le fichier « ${rel} » existe déjà (jamais d'écrasement)`, 409);
        throw new UserError(`Déplacement impossible (${c2 ?? (e2 as Error).message})`, 500);
      }
    }
    try {
      await unlink(s.full);
    } catch (e) {
      throw new UserError(`Fichier copié vers « ${rel} », mais l'original n'a pas pu être retiré (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`, 500);
    }
    return { name: basename(dest.full), path: rel, from: s.rel, renamed: dest.renamed, simulated: false };
  }
}
