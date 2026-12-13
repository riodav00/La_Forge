/**
 * Pièces jointes de la conversation avec l'assistant des workflows : des fichiers d'exemple qui aident l'IA à cerner
 * le besoin (colonnes réelles, formats, cas particuliers). Mêmes règles que pour les outils :
 *  - formats, nombre et taille : section `uploads` de config/app.yaml ;
 *  - profil calculé sur le serveur (structure et quelques lignes) ;
 *  - envoi au modèle (pipeline/sharing.ts) : le fichier lui-même si le modèle sait lire des fichiers et que
 *    l'administration l'autorise, sinon le profil seul ; si l'envoi complet échoue, nouvel essai avec le profil.
 * Les pièces jointes restent attachées au workflow (la conversation continue) jusqu'à ce que l'agent les retire ou
 * supprime le workflow. Elles ne servent qu'à la conception : l'exécution lit les dossiers reliés, jamais elles.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { dataDir, getAppConfig } from '../core/config.ts';
import { all, json, one, run } from '../core/db.ts';
import type { LlmProvider } from '../llm/types.ts';
import type { SampleFile } from '../modules/types.ts';
import { UserError } from '../pipeline/orchestrator.ts';
import { profileFile, type FileProfile } from '../pipeline/profile.ts';
import { prepareFiles, type SharedFiles } from '../pipeline/sharing.ts';

interface Row {
  id: number;
  name: string;
  path: string;
  size: number;
  profile: string;
  created_at: string;
}

export interface Attachment {
  id: number;
  name: string;
  size: number;
  createdAt: string;
}

export function attachmentsDir(workflowId: string): string {
  return resolve(dataDir(), 'workflow-files', workflowId);
}

/** Formats acceptés : ceux de la Forge (config/app.yaml, uploads.extensions). */
export function acceptedExtensions(): string[] {
  return getAppConfig().uploads.extensions;
}

function rows(workflowId: string): Row[] {
  return all<Row>('SELECT id, name, path, size, profile, created_at FROM workflow_attachments WHERE workflow_id = ? ORDER BY id', [workflowId]);
}

export function listAttachments(workflowId: string): Attachment[] {
  return rows(workflowId).map((r) => ({ id: r.id, name: r.name, size: r.size, createdAt: r.created_at }));
}

/** Contrôle avant tout enregistrement (formats, nombre, taille, lisibilité) ; rend les profils. */
export function checkAttachments(files: SampleFile[], already = 0): FileProfile[] {
  const cfg = getAppConfig().uploads;
  if (already + files.length > cfg.maxFiles)
    throw new UserError(
      already
        ? `Ce workflow a déjà ${already} pièce${already > 1 ? 's' : ''} jointe${already > 1 ? 's' : ''} (${cfg.maxFiles} au plus) : retirez-en avant d'en ajouter.`
        : `Vous pouvez joindre au maximum ${cfg.maxFiles} fichiers.`,
    );
  const accepted = acceptedExtensions();
  return files.map((f) => {
    if (!accepted.includes(extname(f.name).toLowerCase())) throw new UserError(`Le fichier « ${f.name} » n'est pas accepté. Formats possibles : ${accepted.join(', ')}.`);
    if (f.data.length > cfg.maxFileMb * 1024 * 1024) throw new UserError(`Le fichier « ${f.name} » dépasse ${cfg.maxFileMb} Mo.`);
    try {
      return profileFile(f.data, f.name);
    } catch {
      throw new UserError(`Le fichier « ${f.name} » n'a pas pu être lu. Vérifiez qu'il n'est pas endommagé ni protégé par un mot de passe.`);
    }
  });
}

/** Enregistre les fichiers joints à un message ; rend leurs noms (affichés dans la conversation). */
export function addAttachments(workflowId: string, files: SampleFile[]): string[] {
  if (!files.length) return [];
  const profiles = checkAttachments(files, rows(workflowId).length);
  const dir = attachmentsDir(workflowId);
  mkdirSync(dir, { recursive: true });
  return files.map((f, i) => {
    const name = f.name.replace(/[^\w.\- ()À-ÿ]/g, '_').slice(0, 120);
    const id = Number(run('INSERT INTO workflow_attachments (workflow_id, name, path, size, profile) VALUES (?, ?, ?, ?, ?)', [workflowId, name, '', f.data.length, JSON.stringify(profiles[i])]).lastInsertRowid);
    const path = resolve(dir, `${id}${extname(f.name).toLowerCase()}`);
    writeFileSync(path, f.data);
    run('UPDATE workflow_attachments SET path = ? WHERE id = ?', [path, id]);
    return name;
  });
}

export function removeAttachment(workflowId: string, attachmentId: number): string {
  const r = one<Row>('SELECT * FROM workflow_attachments WHERE id = ? AND workflow_id = ?', [attachmentId, workflowId]);
  if (!r) throw new UserError('Pièce jointe introuvable.', 404);
  rmSync(r.path, { force: true });
  run('DELETE FROM workflow_attachments WHERE id = ?', [r.id]);
  return r.name;
}

/** Fichiers d'un workflow supprimé (les lignes partent avec lui, ON DELETE CASCADE). */
export function removeAttachmentFiles(workflowId: string): void {
  rmSync(attachmentsDir(workflowId), { recursive: true, force: true });
}

/** Profils, et ce qu'il faut envoyer au modèle selon ce qu'il sait lire (règle des outils). */
export async function attachmentsForModel(provider: LlmProvider, workflowId: string): Promise<{ profiles: FileProfile[]; files: SharedFiles } | null> {
  const list = rows(workflowId);
  if (!list.length) return null;
  const profiles = list.map((r) => json.parse<FileProfile>(r.profile, null as unknown as FileProfile));
  const samples = list.map((r) => (existsSync(r.path) ? { name: r.name, data: readFileSync(r.path) } : undefined));
  return { profiles, files: await prepareFiles(provider, profiles, samples) };
}
