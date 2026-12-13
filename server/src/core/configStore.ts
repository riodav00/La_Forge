/**
 * Documents de configuration versionnés.
 * Valeur initiale = fichiers YAML du dépôt (version 0) ; chaque modification par la console
 * crée une nouvelle version en base. La version effective est la plus récente.
 */
import { all, one, run } from './db.ts';

export type ConfigKind = 'policy' | 'dependencies' | 'skill' | 'connectors' | 'workflows';

export interface ConfigVersion<T> {
  version: number;
  content: T;
  comment: string | null;
  author: string | null;
  created_at: string | null;
}

export function latestConfig<T>(kind: ConfigKind, key: string, fallback: () => T): ConfigVersion<T> {
  const row = one<{ version: number; content: string; comment: string | null; author: string | null; created_at: string }>(
    `SELECT c.version, c.content, c.comment, u.username AS author, c.created_at
       FROM config_versions c LEFT JOIN users u ON u.id = c.author_id
      WHERE kind = ? AND key = ? ORDER BY version DESC LIMIT 1`,
    [kind, key],
  );
  if (!row) return { version: 0, content: fallback(), comment: 'Valeur par défaut (fichier du dépôt)', author: null, created_at: null };
  return { ...row, content: JSON.parse(row.content) as T };
}

export function configVersion<T>(kind: ConfigKind, key: string, version: number): T | undefined {
  const row = one<{ content: string }>('SELECT content FROM config_versions WHERE kind = ? AND key = ? AND version = ?', [
    kind,
    key,
    version,
  ]);
  return row ? (JSON.parse(row.content) as T) : undefined;
}

export function listConfigVersions(kind: ConfigKind, key: string) {
  return all<{ version: number; comment: string | null; author: string | null; created_at: string }>(
    `SELECT c.version, c.comment, u.username AS author, c.created_at
       FROM config_versions c LEFT JOIN users u ON u.id = c.author_id
      WHERE kind = ? AND key = ? ORDER BY version DESC`,
    [kind, key],
  );
}

export function saveConfig<T>(kind: ConfigKind, key: string, content: T, authorId: number | null, comment?: string): number {
  const current = one<{ v: number | null }>('SELECT MAX(version) AS v FROM config_versions WHERE kind = ? AND key = ?', [kind, key]);
  const version = (current?.v ?? 0) + 1;
  run('INSERT INTO config_versions (kind, key, version, content, comment, author_id) VALUES (?, ?, ?, ?, ?, ?)', [
    kind,
    key,
    version,
    JSON.stringify(content),
    comment ?? null,
    authorId,
  ]);
  return version;
}
