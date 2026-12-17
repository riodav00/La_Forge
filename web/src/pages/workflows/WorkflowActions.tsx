import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { api } from '../../api.ts';
import { IconArchive, IconCopy, IconDownload, IconMore, IconTrash, IconUpload } from '../../icons.tsx';

export interface WorkflowRef {
  id: string;
  name: string;
  archived: boolean;
  /** Versions et exécutions : annoncées avant une suppression. */
  versions?: number;
  runs?: number;
  /** L'auteur (ou un administrateur pour la suppression). */
  canEdit: boolean;
  canDelete: boolean;
  running?: boolean;
}

/**
 * Opérations sur un workflow, comme pour les outils, adaptées : la copie reprend le plan (et ses dossiers reliés si c'est
 * le vôtre), jamais l'historique ni les exécutions ; l'export est le plan seul, sans chemin ; la suppression emporte
 * versions, exécutions et conversation.
 */
export function WorkflowActions({
  wf,
  onError,
  onChanged,
  onDeleted,
  beforeDuplicate,
}: {
  wf: WorkflowRef;
  onError: (message: string) => void;
  /** Archivé ou désarchivé. */
  onChanged: (archived: boolean) => void;
  onDeleted: () => void;
  /** Ex. : prévenir que des modifications non enregistrées ne seront pas copiées. Faux : on n'y va pas. */
  beforeDuplicate?: () => boolean;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);

  const act = async (f: () => Promise<void>) => {
    setOpen(false);
    setBusy(true);
    try {
      await f();
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const duplicate = () =>
    act(async () => {
      if (beforeDuplicate && !beforeDuplicate()) return;
      const r = await api<{ id: string; name: string; bindings: number }>(`/api/workflows/${wf.id}/duplicate`, { body: {} });
      navigate(`/workflows/${r.id}`, { state: { info: `Copie créée : « ${r.name} ».${r.bindings ? '' : ' Reliez ses emplacements de fichiers dans « Réglages » avant de l’exécuter.'}` } });
    });

  const archive = () =>
    act(async () => {
      await api(`/api/workflows/${wf.id}/archived`, { method: 'PUT', body: { archived: !wf.archived } });
      onChanged(!wf.archived);
    });

  const remove = () =>
    act(async () => {
      const details = [
        wf.versions && wf.versions > 1 ? `son plan et ses ${wf.versions} versions` : 'son plan',
        wf.runs ? `l’historique de ses ${wf.runs} exécution${wf.runs > 1 ? 's' : ''}` : null,
        'la conversation avec l’assistant',
      ].filter(Boolean);
      if (
        !confirm(
          `Supprimer définitivement « ${wf.name} » ?\n\nSeront supprimés : ${details.join(', ')}. Les fichiers déjà déposés ne sont pas touchés.\n\nCette action est irréversible. Pour seulement le ranger, archivez-le.`,
        )
      )
        return;
      await api(`/api/workflows/${wf.id}`, { method: 'DELETE' });
      onDeleted();
    });

  return (
    <div className="menu-actions" ref={box}>
      <button
        type="button"
        className="btn lien icone"
        title="Opérations : dupliquer, exporter, archiver, supprimer"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={busy}
        onClick={() => setOpen(!open)}
      >
        <IconMore />
      </button>
      {open && (
        <div className="menu-actions-liste" role="menu">
          <button type="button" role="menuitem" onClick={() => void duplicate()}>
            <IconCopy /> Dupliquer
            <span className="aide">Un nouveau workflow à partir de la version enregistrée ; sans historique ni exécutions.</span>
          </button>
          <a role="menuitem" href={`/api/workflows/${wf.id}/export`} onClick={() => setOpen(false)}>
            <IconDownload /> Exporter le plan
            <span className="aide">Fichier JSON sans chemin ni donnée : à importer dans une Forge, ou à confier à un collègue.</span>
          </a>
          {wf.canEdit && (
            <button type="button" role="menuitem" onClick={() => void archive()}>
              <IconArchive /> {wf.archived ? 'Désarchiver' : 'Archiver'}
              <span className="aide">{wf.archived ? 'Le remettre dans « En cours ».' : 'Le ranger : il ne s’exécute plus, rien n’est perdu.'}</span>
            </button>
          )}
          {wf.canDelete && (
            <button
              type="button"
              role="menuitem"
              className="danger"
              disabled={wf.running}
              title={wf.running ? 'Une exécution est en cours.' : undefined}
              onClick={() => void remove()}
            >
              <IconTrash /> Supprimer
              <span className="aide">Définitivement, avec ses versions et ses exécutions.</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/** « Importer un plan » : un fichier exporté de la Forge devient un nouveau workflow, vérifié comme tout plan reçu. */
/**
 * Import d'un plan de workflow (fichier exporté par « Exporter le plan ») : `open()` ouvre le choix du fichier,
 * `input` est le champ caché à placer dans la page. Le workflow importé s'ouvre dans l'éditeur.
 */
export function useWorkflowImport(onError: (message: string) => void) {
  const ref = useRef<HTMLInputElement>(null);
  const navigate = useNavigate();
  const pick = async (f: File | undefined) => {
    if (!f) return;
    try {
      if (f.size > 1024 * 1024) throw new Error('Fichier trop volumineux pour un plan (1 Mo au plus).');
      let file: unknown;
      try {
        file = JSON.parse(await f.text());
      } catch {
        throw new Error('Ce fichier n’est pas un plan de workflow (JSON illisible).');
      }
      const r = await api<{ id: string }>('/api/workflows/import', { body: { file } });
      navigate(`/workflows/${r.id}`, { state: { info: 'Workflow importé. Reliez ses emplacements de fichiers dans « Réglages » avant de l’exécuter.' } });
    } catch (e) {
      onError((e as Error).message);
    } finally {
      if (ref.current) ref.current.value = '';
    }
  };
  return {
    open: () => ref.current?.click(),
    input: <input ref={ref} type="file" accept=".json,application/json" hidden onChange={(e) => void pick(e.target.files?.[0])} />,
  };
}

export function ImportWorkflowButton({ onError, small }: { onError: (message: string) => void; small?: boolean }) {
  const { open, input } = useWorkflowImport(onError);
  return (
    <>
      <button className={`btn secondaire${small ? ' petit' : ''}`} onClick={open} title="Un fichier exporté depuis « Exporter le plan »">
        <IconUpload /> Importer un plan
      </button>
      {input}
    </>
  );
}
