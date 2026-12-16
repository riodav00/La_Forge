/**
 * Journal de la séance (mode avancé) : ce qui se passe dans l'outil pendant qu'on l'utilise, pour le déboguer.
 * Alimenté par ToolFrame (surveillance de l'outil : actions, erreurs ; pont avec la Forge : demandes et résultats).
 * Rien n'est envoyé ni conservé : le journal vit dans la page et disparaît avec elle ; « Copier le journal » le garde.
 * Jamais de valeur saisie ni de donnée traitée : des libellés, des noms d'opérations, des durées et des messages d'erreur.
 *
 * Performances : un outil peut faire des centaines de demandes à la suite (import de 350 tâches = 700 demandes).
 * Les lignes sont donc mises en attente et publiées par paquets (4 fois par seconde au plus), dans un magasin à part
 * que seul le journal écoute (la page de l'outil n'est pas redessinée), et les demandes identiques qui se suivent
 * sont regroupées en une ligne (« ×348 »).
 */
import { useState, useSyncExternalStore } from 'react';
import type { HostLogEntry } from './forgeHost.ts';

export interface JournalEntry {
  at: number;
  kind: 'info' | 'action' | 'forge' | 'error';
  text: string;
  /** Détail technique (message d'erreur, ligne). */
  detail?: string;
  ok?: boolean;
  /** Demandes à la Forge : clé de regroupement, nombre de demandes regroupées, durée cumulée. */
  group?: string;
  count?: number;
  ms?: number;
}

export type JournalInput = Omit<JournalEntry, 'at'>;

const MAX = 500;
const FLUSH_MS = 250;

/** Magasin du journal : écrit par l'outil (sans redessiner la page), lu par l'affichage du journal. */
export class JournalStore {
  private entries: JournalEntry[] = [];
  private pending: JournalEntry[] = [];
  /** La première ligne en attente remplace la dernière publiée (regroupement avec une ligne déjà affichée). */
  private replaceLast = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private listeners = new Set<() => void>();

  /** Ajout d'une ligne : stable (peut être passé tel quel en propriété), jamais de rendu immédiat. */
  readonly push = (e: JournalInput) => {
    const entry: JournalEntry = { at: Date.now(), ...e };
    const last = this.pending.at(-1) ?? (this.pending.length ? undefined : this.entries.at(-1));
    if (entry.group && last?.group === entry.group && !entry.detail && !last.detail) {
      // Même demande que la précédente : regroupée (copie, pour que l'affichage voie le changement).
      const merged = { ...last, count: (last.count ?? 1) + 1, ms: (last.ms ?? 0) + (entry.ms ?? 0), at: entry.at };
      if (this.pending.length) this.pending[this.pending.length - 1] = merged;
      else {
        this.replaceLast = true;
        this.pending.push(merged);
      }
    } else this.pending.push(entry);
    this.timer ??= setTimeout(this.flush, FLUSH_MS);
  };

  private flush = () => {
    this.timer = null;
    if (!this.pending.length) return;
    const next = [...(this.replaceLast ? this.entries.slice(0, -1) : this.entries), ...this.pending];
    this.pending = [];
    this.replaceLast = false;
    this.entries = next.length > MAX ? next.slice(next.length - MAX) : next;
    for (const l of this.listeners) l();
  };

  readonly clear = () => {
    this.pending = [];
    this.replaceLast = false;
    this.entries = [];
    for (const l of this.listeners) l();
  };

  readonly subscribe = (l: () => void) => {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  };

  readonly snapshot = () => this.entries;

  dispose() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

export function useJournal(store: JournalStore): JournalEntry[] {
  return useSyncExternalStore(store.subscribe, store.snapshot);
}

/** Libellés des demandes de l'outil à la Forge. */
const REQUESTS: Record<string, string> = {
  hello: 'Connexion de l’outil à la Forge',
  call: 'Appel au service',
  'data.list': 'Lecture des données',
  'data.get': 'Lecture d’un enregistrement',
  'data.put': 'Enregistrement',
  'data.remove': 'Suppression d’un enregistrement',
  'data.putMany': 'Enregistrement groupé',
  'data.replaceAll': 'Remplacement de tout le contenu',
  'store.list': 'Liste des fichiers de l’espace',
  'store.read': 'Lecture d’un fichier de l’espace',
  'store.write': 'Écriture d’un fichier dans l’espace',
  'store.remove': 'Suppression d’un fichier de l’espace',
  files: 'Lecture des fichiers du dossier',
  save: 'Enregistrement d’un fichier dans le dossier',
  notify: 'Message affiché',
  confirm: 'Question posée',
  'settings.get': 'Lecture des réglages',
  'settings.set': 'Enregistrement des réglages',
};

/**
 * Ligne d'une demande à la Forge. La cible regroupée est l'espace (sans l'identifiant de l'enregistrement), pour que
 * 348 enregistrements à la suite dans « taches » tiennent sur une ligne ; les échecs ne sont jamais regroupés.
 */
export function hostEntry(e: HostLogEntry): JournalInput {
  const label = REQUESTS[e.type] ?? `Demande « ${e.type} »`;
  const [first, second] = e.target.split(' / ');
  const space = e.type.startsWith('data.') || e.type.startsWith('store.') ? first : e.target;
  const batch = e.type === 'data.putMany' || e.type === 'data.replaceAll';
  return {
    kind: 'forge',
    ok: e.ok,
    text: `${label}${space ? ` « ${space} »` : ''}${batch && second ? ` (${second})` : ''}`,
    detail: e.ok ? undefined : `${e.target ? `${e.target} : ` : ''}${e.error ?? 'échec'}`,
    group: e.ok && !batch ? `${e.type}|${space}` : undefined,
    ms: e.ms,
  };
}

/** Texte complet d'une ligne (avec le nombre de demandes regroupées et leur durée). */
export function entryText(e: JournalEntry): string {
  if (e.kind !== 'forge') return e.text;
  const n = e.count ?? 1;
  const ms = e.ms ?? 0;
  return n > 1
    ? `${e.text} ×${n} : ${e.ok ? 'réussi' : 'échec'} (${Math.round(ms / n)} ms en moyenne, ${(ms / 1000).toFixed(1).replace(".", ",")} s au total)`
    : `${e.text} : ${e.ok ? 'réussi' : 'échec'} (${ms} ms)`;
}

const time = (t: number) => {
  const d = new Date(t);
  return `${d.toLocaleTimeString('fr-FR')}.${String(d.getMilliseconds()).padStart(3, '0')}`;
};
const TAG: Record<JournalEntry['kind'], string> = { info: 'outil', action: 'action', forge: 'forge', error: 'erreur' };

export function journalText(entries: JournalEntry[], title: string): string {
  return [
    `Journal de la séance — ${title} — ${new Date().toLocaleString('fr-FR')}`,
    ...entries.map((e) => `${time(e.at)}  [${TAG[e.kind]}] ${entryText(e)}${e.detail ? `\n                 ${e.detail}` : ''}`),
  ].join('\n');
}

/** Nombre de lignes (titre du bloc repliable de l'essai), sans redessiner le reste de la page. */
export function JournalCount({ store }: { store: JournalStore }) {
  return <>{useJournal(store).length}</>;
}

export function SessionJournal({ store, title }: { store: JournalStore; title: string }) {
  const entries = useJournal(store);
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(journalText(entries, title));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };
  return (
    <div className="journal-seance">
      <div className="actions" style={{ marginTop: 0 }}>
        <button className="btn secondaire petit" disabled={!entries.length} onClick={copy}>
          {copied ? 'Journal copié' : 'Copier le journal'}
        </button>
        <button className="btn lien" disabled={!entries.length} onClick={store.clear}>Vider</button>
      </div>
      <p className="aide">
        Ce qui se passe dans l'outil depuis son ouverture : vos actions, ses demandes à la Forge et ses erreurs. Rien n'est conservé : le journal disparaît quand vous quittez la page.
      </p>
      {entries.length === 0 ? (
        <p className="aide">Rien pour l'instant.</p>
      ) : (
        <ol className="journal-lignes">
          {entries.map((e, i) => (
            <li key={i} className={`journal-${e.kind}${e.ok === false ? ' journal-echec' : ''}`}>
              <span className="journal-heure">{time(e.at)}</span>
              <span className="journal-type">{TAG[e.kind]}</span>
              <span className="journal-texte">
                {entryText(e)}
                {e.detail && <code>{e.detail}</code>}
              </span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
