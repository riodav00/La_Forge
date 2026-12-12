import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { dataDir } from './config.ts';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user','admin')),
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS groups (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS group_members (
  group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (group_id, user_id)
);

CREATE TABLE IF NOT EXISTS auth_sessions (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL
);

-- Documents de configuration versionnés : politique, liste blanche, skills.
CREATE TABLE IF NOT EXISTS config_versions (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,          -- policy | dependencies | skill
  key TEXT NOT NULL,           -- 'default' ou identifiant du skill
  version INTEGER NOT NULL,
  content TEXT NOT NULL,       -- JSON
  comment TEXT,
  author_id INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (kind, key, version)
);

CREATE TABLE IF NOT EXISTS gen_sessions (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  module_id TEXT NOT NULL,
  card_id TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  status TEXT NOT NULL,        -- analyzing | questions | plan | refused | generating | ready | failed | published | abandoned | error
  progress TEXT,
  description TEXT NOT NULL,
  answers TEXT,                -- JSON
  questions TEXT,              -- JSON
  plan TEXT,                   -- JSON
  refusal TEXT,                -- JSON
  profiles TEXT,               -- JSON (profil des fichiers, seul élément envoyé au LLM)
  sample_files TEXT,           -- JSON (noms des fichiers temporaires)
  base_tool_id TEXT,
  mode TEXT NOT NULL DEFAULT 'new',  -- new | version | duplicate | import
  final_attempt_id INTEGER,
  user_message TEXT,
  skill_version INTEGER,
  policy_version INTEGER,
  deps_version INTEGER,
  error_detail TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS gen_attempts (
  id INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES gen_sessions(id) ON DELETE CASCADE,
  attempt INTEGER NOT NULL,
  provider TEXT,
  model TEXT,
  draft TEXT,                  -- code produit par le LLM (avant packaging)
  manifest TEXT,               -- JSON (dépendances, vérifications de cohérence)
  artifact TEXT,               -- fichier final packagé
  sha256 TEXT,
  report TEXT,                 -- JSON (rapport de contrôles)
  status TEXT NOT NULL,        -- green | orange | red | error
  before_after TEXT,           -- JSON
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Fil de conversation d'une session (affichage chat, historique d'un outil).
CREATE TABLE IF NOT EXISTS session_messages (
  id INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES gen_sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL,          -- user | assistant | event
  kind TEXT NOT NULL,          -- request | message | answers | confirm | questions | plan | result | failed | refused | error | published | abandoned
  text TEXT NOT NULL,
  data TEXT,                   -- JSON
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_session_messages ON session_messages(session_id, id);

CREATE TABLE IF NOT EXISTS tools (
  id TEXT PRIMARY KEY,
  owner_id INTEGER NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  module_id TEXT NOT NULL,
  card_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('published','archived','revoked','quarantined')),
  visibility TEXT NOT NULL CHECK (visibility IN ('private','shared','public')),
  status_reason TEXT,
  current_version INTEGER NOT NULL,
  duplicated_from TEXT,
  last_check TEXT,             -- JSON : dernier rapport (rescan)
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS tool_versions (
  id INTEGER PRIMARY KEY,
  tool_id TEXT NOT NULL REFERENCES tools(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  content TEXT NOT NULL,
  source TEXT,                 -- code produit par le LLM (avant packaging), utilisé pour adapter l'outil
  sha256 TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  file_name TEXT NOT NULL,
  prompt TEXT NOT NULL,        -- JSON : besoin, réponses, reformulation
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  skill_id TEXT NOT NULL,
  skill_version INTEGER NOT NULL,
  policy_version INTEGER NOT NULL,
  deps_version INTEGER NOT NULL,
  report TEXT NOT NULL,        -- JSON
  manifest TEXT,               -- JSON
  session_id TEXT,
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tool_id, version)
);

CREATE TABLE IF NOT EXISTS tool_shares (
  tool_id TEXT NOT NULL REFERENCES tools(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  group_id INTEGER REFERENCES groups(id) ON DELETE CASCADE
);

-- Résultats élémentaires des contrôles (statistiques : taux d'échec par règle).
CREATE TABLE IF NOT EXISTS check_results (
  id INTEGER PRIMARY KEY,
  context TEXT NOT NULL,       -- generation | rescan
  ref_id TEXT NOT NULL,
  rule_id TEXT NOT NULL,
  severity TEXT NOT NULL,
  verdict TEXT NOT NULL,
  at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS llm_calls (
  id INTEGER PRIMARY KEY,
  session_id TEXT,
  purpose TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  prompt_chars INTEGER,
  response_chars INTEGER,
  duration_ms INTEGER,
  ok INTEGER NOT NULL,
  error TEXT,
  at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  user_id INTEGER,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  details TEXT
);

-- Réglages simples de la plateforme (ex. proxy LiteLLM).
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Accès LLM par utilisateur : clé virtuelle LiteLLM (chiffrée) et modèle choisi.
CREATE TABLE IF NOT EXISTS user_llm (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  api_key TEXT,
  key_hint TEXT,
  model TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Prix connus des modèles (dollars par token), mémorisés depuis LiteLLM /model/info ou config/llm.yaml :
-- ils valorisent les appels dont le coût n'a pas été fourni (historique, fournisseurs sans coût).
CREATE TABLE IF NOT EXISTS model_prices (
  model TEXT PRIMARY KEY,
  input_per_token REAL NOT NULL,
  output_per_token REAL NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Contexte d'un utilisateur pour un outil (ADR-001) : ce qui le suit d'un poste à l'autre.
-- Les accès aux dossiers locaux, eux, restent dans le navigateur de chaque poste (jamais de chemin ici).
CREATE TABLE IF NOT EXISTS tool_contexts (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tool_id TEXT NOT NULL REFERENCES tools(id) ON DELETE CASCADE,
  settings TEXT,               -- JSON : réglages enregistrés par l'outil (forge.settings)
  cap_hash TEXT,               -- empreinte des capacités de la version utilisée en dernier
  meta TEXT,                   -- JSON : par emplacement, nom affiché du dernier dossier choisi et date
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, tool_id)
);

-- Appels aux connecteurs par la passerelle (ADR-001, phase 2) : quotas, statistiques, traçabilité.
-- Jamais le contenu des requêtes ni des réponses : opération, résultat, durée, volume.
CREATE TABLE IF NOT EXISTS connector_calls (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  tool_id TEXT,                -- outil publié (NULL : essai pendant la création ou test de la console)
  session_id TEXT,
  connector TEXT NOT NULL,
  operation TEXT NOT NULL,
  ok INTEGER NOT NULL,
  http_status INTEGER,
  duration_ms INTEGER,
  bytes INTEGER,
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_connector_calls_user ON connector_calls(user_id, connector, at);

-- Catalogue des connecteurs : une fiche par connecteur, chacune avec ses versions (docs/CONNECTEURS.md).
-- L'état (actif, coupé) et le retrait du catalogue ne créent pas de version : ce sont des décisions d'exploitation.
CREATE TABLE IF NOT EXISTS connectors (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'disabled',  -- active | disabled
  current_version INTEGER NOT NULL,
  archived_at TEXT,                         -- retiré du catalogue (restaurable)
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS connector_versions (
  connector_id TEXT NOT NULL REFERENCES connectors(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  content TEXT NOT NULL,                    -- définition JSON (sans l'état)
  api_version TEXT,                         -- version de l'API décrite (ex. 1.0.0, v2)
  comment TEXT,
  source TEXT NOT NULL DEFAULT 'manual',    -- manual | assistant | expert | restore | seed
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (connector_id, version)
);
-- Assistant de création : documentation analysée et propositions de l'IA, le temps de la relecture.
CREATE TABLE IF NOT EXISTS connector_drafts (
  id TEXT PRIMARY KEY,
  connector_id TEXT,                        -- mise à jour d'un connecteur existant (sinon création)
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  source_label TEXT NOT NULL,
  source_kind TEXT NOT NULL,                -- openapi | document
  source_text TEXT NOT NULL,                -- documentation condensée envoyée à l'IA
  spec TEXT,                                -- opérations extraites de la spécification OpenAPI (JSON), si c'en est une
  attachment TEXT,                          -- PDF illisible localement, transmis tel quel au modèle s'il sait le lire (JSON)
  inventory TEXT,                           -- 1re étape : fonctions repérées, recommandations, questions
  proposal TEXT                             -- 2e étape : connecteur proposé
);

CREATE INDEX IF NOT EXISTS idx_attempts_session ON gen_attempts(session_id);
CREATE INDEX IF NOT EXISTS idx_versions_tool ON tool_versions(tool_id);
CREATE INDEX IF NOT EXISTS idx_check_rule ON check_results(rule_id);
CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log(at);
`;

let db: DatabaseSync | undefined;

export function getDb(): DatabaseSync {
  if (!db) {
    const file = process.env.FORGE_DB ?? resolve(dataDir(), 'forge.db');
    if (file !== ':memory:') mkdirSync(dataDir(), { recursive: true });
    db = new DatabaseSync(file);
    db.exec(SCHEMA);
    migrate(db);
  }
  return db;
}

/** Colonnes ajoutées après coup (bases existantes). */
function migrate(d: DatabaseSync): void {
  const columns = (table: string) => (d.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
  if (columns('connector_drafts').length && !columns('connector_drafts').includes('attachment')) d.exec('ALTER TABLE connector_drafts ADD COLUMN attachment TEXT');
  // Ce qui a été transmis au modèle : full | profile | profile-fallback
  if (!columns('gen_sessions').includes('files_shared')) d.exec('ALTER TABLE gen_sessions ADD COLUMN files_shared TEXT');
  // Essai servant de base à une modification demandée dans la conversation (itération sur le code en cours).
  // Journal d'avancement des traitements longs (étapes, durées, commentaires).
  if (!columns('gen_sessions').includes('progress_log')) d.exec('ALTER TABLE gen_sessions ADD COLUMN progress_log TEXT');
  if (!columns('gen_sessions').includes('base_attempt_id')) d.exec('ALTER TABLE gen_sessions ADD COLUMN base_attempt_id INTEGER');
  // Import d'un outil existant : le fichier HTML déposé par l'utilisateur.
  if (!columns('gen_sessions').includes('import_source')) d.exec('ALTER TABLE gen_sessions ADD COLUMN import_source TEXT');
  // Message de la conversation en cours d'analyse : appliqué s'il demande une modification, sans effet si c'est une question.
  if (!columns('gen_sessions').includes('pending_message')) d.exec('ALTER TABLE gen_sessions ADD COLUMN pending_message TEXT');
  // Consommation de l'IA : utilisateur, Tokens (réels ou estimés) et coût en dollars de chaque appel.
  if (!columns('llm_calls').includes('input_tokens')) {
    d.exec(`ALTER TABLE llm_calls ADD COLUMN user_id INTEGER;
            ALTER TABLE llm_calls ADD COLUMN input_tokens INTEGER;
            ALTER TABLE llm_calls ADD COLUMN output_tokens INTEGER;
            ALTER TABLE llm_calls ADD COLUMN tokens_estimated INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE llm_calls ADD COLUMN cost_usd REAL;`);
    // Historique : utilisateur retrouvé par sa session, Tokens estimés d'après la taille des échanges réussis.
    d.exec(`UPDATE llm_calls SET user_id = (SELECT user_id FROM gen_sessions WHERE id = llm_calls.session_id);
            UPDATE llm_calls SET input_tokens = (prompt_chars + 3) / 4, output_tokens = (response_chars + 3) / 4, tokens_estimated = 1 WHERE ok = 1;`);
  }
  d.exec(`CREATE INDEX IF NOT EXISTS idx_llm_calls_session ON llm_calls(session_id);
          CREATE INDEX IF NOT EXISTS idx_llm_calls_user ON llm_calls(user_id, at);
          CREATE INDEX IF NOT EXISTS idx_audit_target ON audit_log(action, target_id);`);
}

export function closeDb(): void {
  db?.close();
  db = undefined;
}

type Params = Record<string, SQLInputValue> | SQLInputValue[];

function bind(stmt: ReturnType<DatabaseSync['prepare']>, method: 'get' | 'all' | 'run', params?: Params) {
  if (params === undefined) return stmt[method]();
  if (Array.isArray(params)) return stmt[method](...params);
  return stmt[method](params);
}

export function one<T>(sql: string, params?: Params): T | undefined {
  return bind(getDb().prepare(sql), 'get', params) as T | undefined;
}

export function all<T>(sql: string, params?: Params): T[] {
  return bind(getDb().prepare(sql), 'all', params) as T[];
}

export function run(sql: string, params?: Params): { lastInsertRowid: number | bigint; changes: number | bigint } {
  return bind(getDb().prepare(sql), 'run', params) as { lastInsertRowid: number | bigint; changes: number | bigint };
}

export function tx<T>(fn: () => T): T {
  const d = getDb();
  d.exec('BEGIN');
  try {
    const r = fn();
    d.exec('COMMIT');
    return r;
  } catch (e) {
    d.exec('ROLLBACK');
    throw e;
  }
}

export const json = {
  parse<T>(s: string | null | undefined, fallback: T): T {
    if (!s) return fallback;
    try {
      return JSON.parse(s) as T;
    } catch {
      return fallback;
    }
  },
};
