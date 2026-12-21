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
  mode TEXT NOT NULL DEFAULT 'new',  -- new | version | duplicate | import | doc (documentation d'une version publiée)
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

-- Abonnements aux outils du catalogue : l'outil entre dans « Mes outils » ; seen_version signale les nouvelles versions.
CREATE TABLE IF NOT EXISTS tool_subscriptions (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tool_id TEXT NOT NULL REFERENCES tools(id) ON DELETE CASCADE,
  seen_version INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, tool_id)
);

-- Fiche technico-fonctionnelle d'une version publiée, rédigée par l'IA à la publication (catalog/specs.ts), et son
-- vecteur (embedding, modèle de la plateforme) pour la recherche des outils similaires (catalog/similar.ts).
CREATE TABLE IF NOT EXISTS tool_specs (
  tool_id TEXT NOT NULL REFERENCES tools(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','ready','error')),
  content TEXT,                -- JSON : la fiche
  error TEXT,
  model TEXT,                  -- modèle d'IA qui l'a rédigée
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  embedding BLOB,              -- Float32, little-endian
  embedding_model TEXT,
  embedded_at TEXT,
  PRIMARY KEY (tool_id, version)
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

-- Espaces de stockage des outils (storage/stores.ts) : données (un enregistrement JSON chiffré par ligne) et fichiers
-- (contenu chiffré sur disque, sous data/tool-storage/<outil>/<id>, métadonnées ici). scope_user = 0 : espace commun.
CREATE TABLE IF NOT EXISTS tool_records (
  tool_id TEXT NOT NULL REFERENCES tools(id) ON DELETE CASCADE,
  store_id TEXT NOT NULL,
  scope_user INTEGER NOT NULL DEFAULT 0,
  record_id TEXT NOT NULL,
  data TEXT NOT NULL,          -- JSON chiffré (AES-256-GCM)
  size INTEGER NOT NULL,       -- taille du JSON en clair (octets) : quotas
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  PRIMARY KEY (tool_id, store_id, scope_user, record_id)
);
CREATE TABLE IF NOT EXISTS tool_files (
  id TEXT PRIMARY KEY,         -- identifiant aléatoire : nom du fichier sur disque
  tool_id TEXT NOT NULL REFERENCES tools(id) ON DELETE CASCADE,
  store_id TEXT NOT NULL,
  scope_user INTEGER NOT NULL DEFAULT 0,
  name TEXT NOT NULL,          -- nom affiché (jamais utilisé sur disque)
  mime TEXT,
  size INTEGER NOT NULL,       -- taille en clair
  sha256 TEXT NOT NULL,        -- empreinte du contenu en clair (intégrité)
  file_key TEXT NOT NULL,      -- clé propre au fichier, chiffrée par la clé de la Forge
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (tool_id, store_id, scope_user, name)
);

-- Erreurs survenues dans les outils (surveillance insérée par la plateforme, sdk/forge-watch.js) : message, ligne,
-- dernière action de l'utilisateur ; jamais les valeurs saisies. Conservées 30 jours (core/toolErrors.ts).
CREATE TABLE IF NOT EXISTS tool_errors (
  id INTEGER PRIMARY KEY,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  last_at TEXT NOT NULL DEFAULT (datetime('now')),
  tool_id TEXT,                -- outil publié (NULL : essai pendant la création)
  version INTEGER,
  session_id TEXT,             -- essai : la demande en cours
  attempt_id INTEGER,          -- essai : la version d'essai affichée
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  kind TEXT NOT NULL,          -- error | rejection | console
  message TEXT NOT NULL,
  line INTEGER,
  col INTEGER,
  action TEXT,
  fingerprint TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_tool_errors_tool ON tool_errors(tool_id, version, last_at);
CREATE INDEX IF NOT EXISTS idx_tool_errors_session ON tool_errors(session_id, attempt_id);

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

-- Autorisations OAuth 2.0 des utilisateurs (Authorization Code, connectors/oauth.ts) : une par utilisateur et par connecteur,
-- partagée par tous ses outils. Jetons chiffrés (AES-256-GCM, clé dérivée de FORGE_SECRET), jamais renvoyés au navigateur.
-- binding : empreinte de la configuration d'authentification de la fiche ; si elle change, l'autorisation ne vaut plus.
CREATE TABLE IF NOT EXISTS connector_tokens (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  connector_id TEXT NOT NULL,
  binding TEXT NOT NULL,
  access_token TEXT NOT NULL,
  refresh_token TEXT,
  expires_at INTEGER,          -- expiration du jeton d'accès (ms depuis 1970), NULL : inconnue
  scopes TEXT,                 -- étendues accordées par le fournisseur
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at TEXT,
  PRIMARY KEY (user_id, connector_id)
);

-- Secrets des connecteurs saisis dans la console (identifiant et secret du client OAuth, clés d'API) : chiffrés
-- (AES-256-GCM, clé dérivée de FORGE_SECRET), jamais renvoyés au navigateur. La fiche ne porte que le nom CONNECTOR_….
CREATE TABLE IF NOT EXISTS connector_secrets (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL
);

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

-- Workflows (ADR-002) : un plan (description en données) par version, conçu dans la Forge, exécuté par l'exécuteur.
CREATE TABLE IF NOT EXISTS workflows (
  id TEXT PRIMARY KEY,
  owner_id INTEGER NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,                       -- copie du nom de la version courante (liste)
  description TEXT NOT NULL DEFAULT '',
  current_version INTEGER NOT NULL,
  archived_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS workflow_versions (
  workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  plan TEXT NOT NULL,                       -- JSON (workflows/plan.ts)
  comment TEXT,
  source TEXT NOT NULL DEFAULT 'manual',    -- manual | assistant | restore | duplicate | import
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (workflow_id, version)
);
-- Exécutions : conservées workflows.retentionDays jours (config/app.yaml), puis purgées.
CREATE TABLE IF NOT EXISTS workflow_runs (
  id INTEGER PRIMARY KEY,
  workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  mode TEXT NOT NULL,                       -- simulation | real
  status TEXT NOT NULL,                     -- running | success | failure | cancelled | timeout | error
  inputs TEXT,                              -- JSON : valeurs de lancement
  outputs TEXT,                             -- JSON : résultats affichés (aperçu borné)
  message TEXT,
  failed_step TEXT,
  step_count INTEGER NOT NULL DEFAULT 0,
  connector_calls INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  ended_at TEXT,
  duration_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_workflow_runs ON workflow_runs(workflow_id, id);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_started ON workflow_runs(started_at);
-- Déroulé d'une exécution, étape par étape (aperçus bornés de l'entrée et de la sortie).
CREATE TABLE IF NOT EXISTS workflow_run_steps (
  id INTEGER PRIMARY KEY,
  run_id INTEGER NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
  step_id TEXT NOT NULL,
  type TEXT NOT NULL,
  iteration TEXT NOT NULL DEFAULT '[]',     -- JSON : position dans les boucles englobantes
  status TEXT NOT NULL,                     -- success | failure
  started_at TEXT NOT NULL,
  duration_ms INTEGER,
  input TEXT,                               -- JSON (aperçu)
  output TEXT,                              -- JSON (aperçu)
  error TEXT
);
CREATE INDEX IF NOT EXISTS idx_workflow_run_steps ON workflow_run_steps(run_id, id);

-- Conversation avec l'assistant IA d'un workflow (même logique que la fabrication des outils : un fil de messages).
-- L'IA ne fait que proposer un plan ; il est vérifié, puis enregistré comme nouvelle version (source « assistant »).
CREATE TABLE IF NOT EXISTS workflow_messages (
  id INTEGER PRIMARY KEY,
  workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  role TEXT NOT NULL,                       -- user | assistant
  kind TEXT NOT NULL,                       -- message | scenario | proposal | questions | answer | refused | error | stopped | event
  text TEXT NOT NULL,
  data TEXT,                                -- JSON
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_workflow_messages ON workflow_messages(workflow_id, id);

-- État de l'assistant d'un workflow (un traitement à la fois) : il survit à la page, et au redémarrage (marqué interrompu).
-- Pièces jointes de la conversation avec l'assistant (fichiers d'exemple) : mêmes règles que pour les outils.
-- Le fichier est rangé sous data/workflow-files/<workflow>/ ; supprimé avec le workflow ou par l'agent.
CREATE TABLE IF NOT EXISTS workflow_attachments (
  id INTEGER PRIMARY KEY,
  workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  size INTEGER NOT NULL,
  profile TEXT NOT NULL,                    -- JSON : profil du fichier (pipeline/profile.ts)
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Assistant de conception (ADR-004, ancien « Aide-moi à choisir ») : cahier du besoin et scénarios (pipeline/triage.ts).
-- Fichiers déposés sous data/triage/<id>/, repris par la création puis purgés après 24 h.
CREATE TABLE IF NOT EXISTS triage_sessions (
  id TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  messages TEXT NOT NULL DEFAULT '[]',      -- JSON : échange (rôle, texte, choix proposés)
  files TEXT NOT NULL DEFAULT '[]',         -- JSON : [{name, path}]
  profiles TEXT NOT NULL DEFAULT '[]',      -- JSON : profils des fichiers (pipeline/profile.ts)
  decision TEXT,                            -- JSON : proposition (scénarios vérifiés par la Forge, test de nécessité de l'IA)
  brief TEXT,                               -- JSON : cahier du besoin (8 sections, état de chacune)
  candidates TEXT,                          -- JSON : outils existants proposés à l'IA (liste fermée des réutilisables)
  status TEXT NOT NULL DEFAULT 'idle',      -- idle | working | error
  log TEXT,                                 -- JSON : avancement (pipeline/progress.ts)
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS workflow_assistant (
  workflow_id TEXT PRIMARY KEY REFERENCES workflows(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id),
  status TEXT NOT NULL,                     -- idle | analyzing | building
  progress_log TEXT,                        -- JSON : étapes du traitement en cours ou du dernier
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Dossiers ouverts aux workflows par l'administration (dossier local ou partage réseau vu par le serveur).
-- Un plan ne contient jamais de chemin : ses emplacements sont reliés à ces racines (workflow_bindings).
CREATE TABLE IF NOT EXISTS file_roots (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  path TEXT NOT NULL,
  access TEXT NOT NULL,                     -- read | write | read_write
  accept TEXT,                              -- JSON : extensions permises (absent : toutes en lecture, liste blanche en écriture)
  open_to_all INTEGER NOT NULL DEFAULT 0,   -- ouvert à tous les agents, sinon à ceux de file_root_access
  enabled INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS file_root_access (
  root_id TEXT NOT NULL REFERENCES file_roots(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  group_id INTEGER REFERENCES groups(id) ON DELETE CASCADE
);
-- Emplacement d'un workflow relié à une racine (et à un sous-dossier de celle-ci), par son auteur.
-- Solutions (ADR-004, lot 3) : un tout cohérent qui relie des composants restés des objets normaux (outils, workflows,
-- agents), épinglés à une version. Un composant peut appartenir à plusieurs solutions.
CREATE TABLE IF NOT EXISTS solutions (
  id TEXT PRIMARY KEY,
  owner_id INTEGER NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'building',  -- building | testing | active | dissolved
  brief TEXT,                               -- JSON : cahier du besoin (assistant de conception)
  architecture TEXT,                        -- JSON : scénario retenu, échanges, contrats
  params TEXT NOT NULL DEFAULT '[]',        -- JSON : paramètres de la solution [{ name, label, value }]
  budget_usd REAL,                          -- enveloppe annoncée (fabrication)
  current_version INTEGER NOT NULL DEFAULT 0,
  visibility TEXT NOT NULL DEFAULT 'private', -- private | shared
  triage_id TEXT,
  files TEXT,                               -- JSON : fichiers d'exemple [{ name, path }]
  piloted INTEGER NOT NULL DEFAULT 0,       -- 1 : l'architecte pilote les fabriques (lot 4)
  tests TEXT,                               -- JSON : dernier rapport des essais d'assemblage (lot 5)
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS solution_components (
  id INTEGER PRIMARY KEY,
  solution_id TEXT NOT NULL REFERENCES solutions(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  kind TEXT NOT NULL,                       -- app | workflow | agent
  action TEXT NOT NULL,                     -- reuse | adapt | create
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  request TEXT NOT NULL DEFAULT '',         -- demande transmise à la fabrique
  ref_id TEXT,                              -- outil, workflow ou agent (une fois connu)
  draft_id TEXT,                            -- demande d'outil ou conversation de conception d'agent en cours
  pinned_version INTEGER,                   -- version épinglée dans la solution
  status TEXT NOT NULL DEFAULT 'planned',   -- planned | building | waiting | ready | failed
  note TEXT,
  escalation TEXT                           -- JSON : ce que l'architecte remonte à l'utilisateur (pilotage suspendu)
);
CREATE INDEX IF NOT EXISTS idx_solution_components_ref ON solution_components(kind, ref_id);
CREATE TABLE IF NOT EXISTS solution_versions (
  solution_id TEXT NOT NULL REFERENCES solutions(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  components TEXT NOT NULL,                 -- JSON : [{ kind, ref, version, name }]
  params TEXT NOT NULL,
  comment TEXT,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (solution_id, version)
);
CREATE TABLE IF NOT EXISTS solution_shares (
  solution_id TEXT NOT NULL REFERENCES solutions(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  group_id INTEGER REFERENCES groups(id) ON DELETE CASCADE
);
-- Journal de la solution (onglet « Avancement ») : fabrication, décisions, essais, signaux.
CREATE TABLE IF NOT EXISTS solution_events (
  id INTEGER PRIMARY KEY,
  solution_id TEXT NOT NULL REFERENCES solutions(id) ON DELETE CASCADE,
  at TEXT NOT NULL DEFAULT (datetime('now')),
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  data TEXT
);
CREATE INDEX IF NOT EXISTS idx_solution_events ON solution_events(solution_id, id);

-- Dossiers personnels d'un utilisateur pour un workflow qu'il lance depuis une application sans en être l'auteur
-- (ADR-004, lot 2) : ils remplacent, pour lui seul, ceux de l'auteur. Ses droits sur le dossier sont revérifiés au lancement.
CREATE TABLE IF NOT EXISTS workflow_user_bindings (
  workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  location_id TEXT NOT NULL,
  root_id TEXT NOT NULL REFERENCES file_roots(id),
  folder TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (workflow_id, user_id, location_id)
);
CREATE TABLE IF NOT EXISTS workflow_bindings (
  workflow_id TEXT NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  location_id TEXT NOT NULL,
  root_id TEXT NOT NULL REFERENCES file_roots(id),
  folder TEXT NOT NULL DEFAULT '',
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (workflow_id, location_id)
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
  // Skin de l'interface choisi par l'utilisateur (null : défaut).
  if (!columns('users').includes('skin')) d.exec('ALTER TABLE users ADD COLUMN skin TEXT');
  // Présentations enregistrées par l'utilisateur (filtres et affichage de « Mes outils »…), en JSON.
  if (!columns('users').includes('layouts')) d.exec('ALTER TABLE users ADD COLUMN layouts TEXT');
  // Fusion des parcours « Traiter des fichiers Excel » et « Créer une petite application » (carte app, skill html-app) :
  // brouillons et outils existants rattachés au parcours unique, pour pouvoir les reprendre et en publier de nouvelles versions.
  d.exec(`UPDATE tools SET card_id = 'app' WHERE module_id = 'web-app' AND card_id IN ('excel', 'mini-app')`);
  d.exec(`UPDATE gen_sessions SET card_id = 'app' WHERE module_id = 'web-app' AND card_id IN ('excel', 'mini-app')`);
  d.exec(`UPDATE gen_sessions SET skill_id = 'html-app' WHERE skill_id IN ('excel-processing', 'html-app-generic')`);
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
  // Import d'un outil : analyse fonctionnelle (rétro-ingénierie validée par l'utilisateur) et évaluation.
  if (!columns('gen_sessions').includes('import_analysis')) d.exec('ALTER TABLE gen_sessions ADD COLUMN import_analysis TEXT');
  if (!columns('gen_sessions').includes('import_evaluation')) d.exec('ALTER TABLE gen_sessions ADD COLUMN import_evaluation TEXT');
  // Documentation fonctionnelle : brouillon relu avant publication (session), puis texte validé de chaque version.
  if (!columns('gen_sessions').includes('publish_request'))
    d.exec(`ALTER TABLE gen_sessions ADD COLUMN publish_request TEXT;
            ALTER TABLE gen_sessions ADD COLUMN doc TEXT;`);
  if (!columns('tool_versions').includes('doc'))
    d.exec(`ALTER TABLE tool_versions ADD COLUMN doc TEXT;
            ALTER TABLE tool_versions ADD COLUMN doc_updated_at TEXT;
            ALTER TABLE tool_versions ADD COLUMN doc_updated_by INTEGER;`);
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
  // Appels de connecteurs faits par une exécution de workflow (ADR-002).
  if (!columns('connector_calls').includes('workflow_run_id')) d.exec('ALTER TABLE connector_calls ADD COLUMN workflow_run_id INTEGER');
  // ADR-005 : type reconnu d'un fichier renvoyé par un connecteur (csv, xlsx, pdf…), jamais son contenu.
  if (!columns('connector_calls').includes('file_type')) d.exec('ALTER TABLE connector_calls ADD COLUMN file_type TEXT');
  // Assistant de conception en tâche de fond : état et avancement.
  if (!columns('triage_sessions').includes('brief'))
    d.exec(`ALTER TABLE triage_sessions ADD COLUMN brief TEXT;
            ALTER TABLE triage_sessions ADD COLUMN candidates TEXT;`);
  if (!columns('triage_sessions').includes('status'))
    d.exec(`ALTER TABLE triage_sessions ADD COLUMN status TEXT NOT NULL DEFAULT 'idle';
            ALTER TABLE triage_sessions ADD COLUMN log TEXT;
            ALTER TABLE triage_sessions ADD COLUMN error TEXT;`);
  // Coût de fabrication d'un workflow : les appels de son assistant lui sont rattachés.
  if (!columns('llm_calls').includes('workflow_id')) {
    d.exec('ALTER TABLE llm_calls ADD COLUMN workflow_id TEXT');
    // Historique : chaque appel de l'assistant des workflows est rattaché au workflow de la dernière demande de son
    // auteur (message, validation du scénario ou relance) qui le précède, s'il existe encore.
    d.exec(`UPDATE llm_calls SET workflow_id = (
              SELECT a.target_id FROM audit_log a JOIN workflows w ON w.id = a.target_id
               WHERE a.user_id = llm_calls.user_id AND a.at <= llm_calls.at
                 AND a.action IN ('workflow.create', 'workflow.assistant.message', 'workflow.assistant.confirm', 'workflow.assistant.resume')
               ORDER BY a.at DESC, a.id DESC LIMIT 1)
             WHERE purpose IN ('workflow', 'workflow_build') AND workflow_id IS NULL`);
  }
  // Volume de données traité par une exécution (en caractères de texte) : base de l'équivalent IA d'une exécution.
  if (!columns('workflow_runs').includes('data_in_chars'))
    d.exec(`ALTER TABLE workflow_runs ADD COLUMN data_in_chars INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE workflow_runs ADD COLUMN data_out_chars INTEGER NOT NULL DEFAULT 0;`);
  // Agents du Studio sollicités par une exécution : nombre de demandes, et appels d'IA rattachés à l'exécution.
  if (!columns('workflow_runs').includes('agent_calls')) d.exec('ALTER TABLE workflow_runs ADD COLUMN agent_calls INTEGER NOT NULL DEFAULT 0');
  if (!columns('llm_calls').includes('workflow_run_id')) d.exec('ALTER TABLE llm_calls ADD COLUMN workflow_run_id INTEGER');
  // Agent du Studio concerné par un appel (conception, documentation, contrôle, demande) et canal de la demande : bilan de l'agent.
  if (!columns('llm_calls').includes('agent_id'))
    d.exec('ALTER TABLE llm_calls ADD COLUMN agent_id TEXT; CREATE INDEX IF NOT EXISTS idx_llm_calls_agent ON llm_calls(agent_id);');
  if (!columns('llm_calls').includes('agent_channel')) d.exec('ALTER TABLE llm_calls ADD COLUMN agent_channel TEXT;');
  // Origine d'une exécution : manual (bouton), schedule (planification), files (arrivée de fichiers), api (Rundeck…).
  if (!columns('workflow_runs').includes('origin')) d.exec("ALTER TABLE workflow_runs ADD COLUMN origin TEXT NOT NULL DEFAULT 'manual'");
  // Exécution lancée depuis une application (origin 'app', ADR-004 lot 2) : l'outil d'où elle part.
  if (!columns('workflow_runs').includes('tool_id')) d.exec('ALTER TABLE workflow_runs ADD COLUMN tool_id TEXT');
  // Appels de l'architecte d'une solution (pilotage, ADR-004 lot 4) : coût de la solution.
  if (!columns('llm_calls').includes('solution_id')) d.exec('ALTER TABLE llm_calls ADD COLUMN solution_id TEXT');
  if (!columns('solutions').includes('tests')) d.exec('ALTER TABLE solutions ADD COLUMN tests TEXT');
  if (!columns('solutions').includes('piloted')) d.exec('ALTER TABLE solutions ADD COLUMN piloted INTEGER NOT NULL DEFAULT 0');
  if (!columns('solution_components').includes('escalation')) d.exec('ALTER TABLE solution_components ADD COLUMN escalation TEXT');
  // Complément ADR-004 (décisions 20 à 25) : conversation rattachée, évolution, recette, lien fort.
  if (!columns('triage_sessions').includes('solution_id')) d.exec('ALTER TABLE triage_sessions ADD COLUMN solution_id TEXT');
  if (!columns('solutions').includes('evolution')) d.exec('ALTER TABLE solutions ADD COLUMN evolution TEXT');
  if (!columns('solutions').includes('recette')) d.exec('ALTER TABLE solutions ADD COLUMN recette TEXT');
  if (!columns('solution_components').includes('owned')) {
    d.exec('ALTER TABLE solution_components ADD COLUMN owned INTEGER NOT NULL DEFAULT 0');
    // Composants déjà fabriqués par une solution : ils lui appartiennent (lien fort).
    d.exec("UPDATE solution_components SET owned = 1 WHERE action = 'create'");
  }
  if (!columns('solution_components').includes('base_version')) d.exec('ALTER TABLE solution_components ADD COLUMN base_version INTEGER');
  if (!columns('solution_components').includes('change')) d.exec('ALTER TABLE solution_components ADD COLUMN change TEXT');
  d.exec(`CREATE INDEX IF NOT EXISTS idx_llm_calls_session ON llm_calls(session_id);
          CREATE INDEX IF NOT EXISTS idx_llm_calls_run ON llm_calls(workflow_run_id);
          CREATE INDEX IF NOT EXISTS idx_llm_calls_user ON llm_calls(user_id, at);
          CREATE INDEX IF NOT EXISTS idx_llm_calls_workflow ON llm_calls(workflow_id);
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
