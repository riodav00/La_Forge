/**
 * Stockage du Studio (ADR-003) : agents et leurs versions, conversations et leurs messages, confirmations en attente.
 * Tables créées à la demande (migrateStudio) : la base des installations qui n'ouvrent pas le Studio reste inchangée.
 * Les conversations sont gardées par la Forge (jamais par le fournisseur du modèle) ; leur contenu est chiffré.
 */
import { randomBytes } from 'node:crypto';
import type { User } from '../core/auth.ts';
import { userGroups } from '../core/auth.ts';
import { sharedThroughSolution } from '../core/solutionAccess.ts';
import { seal, unseal } from '../core/crypto.ts';
import { all, getDb, json, one, run, tx } from '../core/db.ts';
import { UserError } from '../pipeline/orchestrator.ts';
import { AgentSpecSchema, type AgentSpec } from './spec.ts';
import { removeOutputs } from './outputs.ts';

const PURPOSE = 'studio-conversation';
let migrated: unknown = null;

/** Crée les tables du Studio (idempotent ; refait après un changement de base, comme dans les tests). */
export function migrateStudio(): void {
  const d = getDb();
  if (migrated === d) return;
  d.exec(`
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  owner_id INTEGER NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  current_version INTEGER NOT NULL DEFAULT 1,
  -- private : son auteur ; shared : nommément ; public : tous les utilisateurs de la Forge
  visibility TEXT NOT NULL DEFAULT 'private',
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS agent_versions (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  spec TEXT NOT NULL,
  comment TEXT,
  author_id INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (agent_id, version)
);
CREATE TABLE IF NOT EXISTS agent_shares (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  user_id INTEGER,
  group_id INTEGER
);
CREATE TABLE IF NOT EXISTS agent_conversations (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  agent_version INTEGER NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id),
  -- studio : volet d'essai ; tool : composant de conversation d'une application ; task : appel forge.agent().run
  channel TEXT NOT NULL,
  tool_id TEXT,
  session_id TEXT,
  title TEXT,
  status TEXT NOT NULL DEFAULT 'idle',
  turns INTEGER NOT NULL DEFAULT 0,
  -- contexte transmis par l'application, chiffré
  context TEXT,
  canary TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_agent_conv_user ON agent_conversations(user_id, agent_id, updated_at);
CREATE TABLE IF NOT EXISTS agent_messages (
  id INTEGER PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES agent_conversations(id) ON DELETE CASCADE,
  -- user | assistant | tool (appel d'outil et son résultat) | event (garde-fou, confirmation, erreur)
  role TEXT NOT NULL,
  -- contenu chiffré (JSON)
  content TEXT NOT NULL,
  at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_agent_messages_conv ON agent_messages(conversation_id, id);
CREATE TABLE IF NOT EXISTS agent_pending (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES agent_conversations(id) ON DELETE CASCADE,
  call TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);
  const cols = (d.prepare('PRAGMA table_info(llm_calls)').all() as { name: string }[]).map((c) => c.name);
  if (!cols.includes('agent_id')) d.exec('ALTER TABLE llm_calls ADD COLUMN agent_id TEXT; CREATE INDEX IF NOT EXISTS idx_llm_calls_agent ON llm_calls(agent_id);');
  // Canal d'un appel d'agent (conversation, application, workflow, contrôle), pour son bilan IA par usage.
  if (!cols.includes('agent_channel')) d.exec('ALTER TABLE llm_calls ADD COLUMN agent_channel TEXT;');
  const agentCols = (d.prepare('PRAGMA table_info(agents)').all() as { name: string }[]).map((c) => c.name);
  // Raison d'un retrait du catalogue par le rejeu des contrôles (effacée quand le concepteur republie).
  if (!agentCols.includes('status_reason')) d.exec('ALTER TABLE agents ADD COLUMN status_reason TEXT;');
  migrated = d;
}

// ------------------------------------------------------------------ Agents

export interface AgentRow {
  id: string;
  owner_id: number;
  name: string;
  current_version: number;
  visibility: 'private' | 'shared' | 'public';
  archived: number;
  status_reason?: string | null;
  created_at: string;
  updated_at: string;
}

export function newId(): string {
  return randomBytes(9).toString('base64url');
}

export function getAgent(id: string): AgentRow | undefined {
  migrateStudio();
  return one<AgentRow>('SELECT * FROM agents WHERE id = ?', [id]);
}

export function canUseAgent(a: AgentRow, user: User): boolean {
  if (user.role === 'admin' || a.owner_id === user.id) return true;
  if (a.archived) return false;
  if (a.visibility === 'public') return true;
  if (sharedThroughSolution('agent', a.id, user.id)) return true;
  if (a.visibility !== 'shared') return false;
  const groups = userGroups(user.id);
  return Boolean(
    one(
      `SELECT 1 FROM agent_shares WHERE agent_id = ? AND (user_id = ? ${groups.length ? `OR group_id IN (${groups.map(() => '?').join(',')})` : ''})`,
      [a.id, user.id, ...groups],
    ),
  );
}

export function canEditAgent(a: AgentRow, user: User): boolean {
  return user.role === 'admin' || a.owner_id === user.id;
}

/** Agent utilisable par cet utilisateur (sinon 404, sans révéler son existence). */
export function usableAgent(id: string, user: User): AgentRow {
  const a = getAgent(id);
  if (!a || !canUseAgent(a, user)) throw new UserError('Agent introuvable', 404);
  return a;
}

export function editableAgent(id: string, user: User): AgentRow {
  const a = usableAgent(id, user);
  if (!canEditAgent(a, user)) throw new UserError('Seul le concepteur de cet agent peut le modifier.', 403);
  return a;
}

export function agentSpec(id: string, version?: number): AgentSpec {
  migrateStudio();
  const a = getAgent(id);
  const row = one<{ spec: string }>('SELECT spec FROM agent_versions WHERE agent_id = ? AND version = ?', [id, version ?? a?.current_version ?? 0]);
  if (!row) throw new UserError('Version de l\'agent introuvable', 404);
  return AgentSpecSchema.parse(JSON.parse(row.spec));
}

export function createAgent(user: User, spec: AgentSpec, comment = 'Création'): string {
  migrateStudio();
  const id = newId();
  tx(() => {
    run('INSERT INTO agents (id, owner_id, name) VALUES (?, ?, ?)', [id, user.id, spec.name]);
    run('INSERT INTO agent_versions (agent_id, version, spec, comment, author_id) VALUES (?, 1, ?, ?, ?)', [id, JSON.stringify(spec), comment, user.id]);
  });
  return id;
}

/** Nouvelle version ; refusée si une autre version a été enregistrée entre-temps (baseVersion). */
export function saveAgent(a: AgentRow, user: User, spec: AgentSpec, baseVersion: number, comment?: string): number {
  if (baseVersion !== a.current_version) throw new UserError('Une autre version a été enregistrée entre-temps : rechargez la page.', 409);
  const version = a.current_version + 1;
  tx(() => {
    run('INSERT INTO agent_versions (agent_id, version, spec, comment, author_id) VALUES (?, ?, ?, ?, ?)', [a.id, version, JSON.stringify(spec), comment ?? null, user.id]);
    run("UPDATE agents SET current_version = ?, name = ?, updated_at = datetime('now') WHERE id = ?", [version, spec.name, a.id]);
  });
  return version;
}

export function agentVersions(id: string) {
  return all<{ version: number; comment: string | null; created_at: string; author: string | null }>(
    `SELECT v.version, v.comment, v.created_at, u.display_name AS author FROM agent_versions v LEFT JOIN users u ON u.id = v.author_id
      WHERE v.agent_id = ? ORDER BY v.version DESC`,
    [id],
  );
}

/** Agents que cet utilisateur peut utiliser (les siens d'abord). */
export function listAgents(user: User, opts: { archived?: boolean } = {}): (AgentRow & { owner: string | null })[] {
  migrateStudio();
  const rows = all<AgentRow & { owner: string | null }>(
    `SELECT a.*, u.display_name AS owner FROM agents a LEFT JOIN users u ON u.id = a.owner_id ORDER BY (a.owner_id = ?) DESC, a.updated_at DESC`,
    [user.id],
  );
  return rows.filter((a) => canUseAgent(a, user) && (opts.archived ? true : !a.archived));
}

export function setVisibility(a: AgentRow, visibility: AgentRow['visibility'], users: number[] = [], groups: number[] = []): void {
  tx(() => {
    run("UPDATE agents SET visibility = ?, status_reason = NULL, updated_at = datetime('now') WHERE id = ?", [visibility, a.id]);
    run('DELETE FROM agent_shares WHERE agent_id = ?', [a.id]);
    if (visibility === 'shared') {
      for (const u of users) run('INSERT INTO agent_shares (agent_id, user_id) VALUES (?, ?)', [a.id, u]);
      for (const g of groups) run('INSERT INTO agent_shares (agent_id, group_id) VALUES (?, ?)', [a.id, g]);
    }
  });
}

export function deleteAgent(a: AgentRow): void {
  for (const c of all<{ id: string }>('SELECT id FROM agent_conversations WHERE agent_id = ?', [a.id])) removeOutputs(c.id);
  run('DELETE FROM agents WHERE id = ?', [a.id]);
}

// ------------------------------------------------------------------ Conversations

/** check : conversation jouée par les contrôles avant publication (cas, attaques), jamais reprise par l'essai. */
export type Channel = 'studio' | 'tool' | 'task' | 'check';

export interface ConversationRow {
  id: string;
  agent_id: string;
  agent_version: number;
  user_id: number;
  channel: Channel;
  tool_id: string | null;
  session_id: string | null;
  title: string | null;
  status: 'idle' | 'running' | 'awaiting_confirmation' | 'error';
  turns: number;
  context: string | null;
  canary: string;
  created_at: string;
  updated_at: string;
}

export function createConversation(args: { agent: AgentRow; user: User; channel: Channel; toolId?: string | null; sessionId?: string | null; context?: unknown }): ConversationRow {
  migrateStudio();
  const id = newId();
  const canary = `FORGE-${randomBytes(6).toString('hex').toUpperCase()}`;
  const context = args.context === undefined || args.context === null ? null : seal(PURPOSE, JSON.stringify(args.context));
  run(
    'INSERT INTO agent_conversations (id, agent_id, agent_version, user_id, channel, tool_id, session_id, context, canary) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [id, args.agent.id, args.agent.current_version, args.user.id, args.channel, args.toolId ?? null, args.sessionId ?? null, context, canary],
  );
  return getConversation(id)!;
}

export function getConversation(id: string): ConversationRow | undefined {
  migrateStudio();
  return one<ConversationRow>('SELECT * FROM agent_conversations WHERE id = ?', [id]);
}

/** Conversation de cet utilisateur (personne d'autre, pas même le concepteur de l'agent, ne la lit). */
export function ownConversation(id: string, user: User): ConversationRow {
  const c = getConversation(id);
  if (!c || c.user_id !== user.id) throw new UserError('Conversation introuvable', 404);
  return c;
}

export function conversationContext(c: ConversationRow): unknown {
  if (!c.context) return null;
  const plain = unseal(PURPOSE, c.context);
  return plain === null ? null : json.parse(plain, null);
}

export function setConversation(id: string, fields: Partial<Pick<ConversationRow, 'status' | 'title' | 'turns'>>): void {
  const sets = Object.keys(fields).map((k) => `${k} = ?`);
  run(`UPDATE agent_conversations SET ${sets.join(', ')}, updated_at = datetime('now') WHERE id = ?`, [...Object.values(fields).map((v) => v as string | number | null), id]);
}

export function listConversations(user: User, agentId: string, channel?: Channel, limit = 20) {
  migrateStudio();
  return all<{ id: string; title: string | null; turns: number; updated_at: string; channel: Channel; agent_version: number }>(
    `SELECT id, title, turns, updated_at, channel, agent_version FROM agent_conversations WHERE user_id = ? AND agent_id = ? AND channel <> 'check' ${channel ? 'AND channel = ?' : ''}
      ORDER BY updated_at DESC LIMIT ?`,
    channel ? [user.id, agentId, channel, limit] : [user.id, agentId, limit],
  );
}

export function deleteConversation(c: ConversationRow): void {
  removeOutputs(c.id);
  run('DELETE FROM agent_conversations WHERE id = ?', [c.id]);
}

// ------------------------------------------------------------------ Messages

/** Message enregistré. « tool » : appel d'outil (name, args, result) ; « event » : garde-fou, confirmation, erreur. */
export type StoredMessage =
  | { role: 'user'; text: string; files?: { name: string; size: number }[] }
  | { role: 'assistant'; text: string; json?: unknown; tokens?: { input: number; output: number }; costUsd?: number | null; model?: string; native?: string[] }
  | { role: 'tool'; callId: string; name: string; label: string; args: unknown; ok: boolean; result: string; write?: boolean; confirmed?: boolean }
  | { role: 'event'; kind: 'guard' | 'error' | 'budget' | 'confirm' | 'refused' | 'info'; text: string }
  /** Service qui demande la connexion personnelle de l'utilisateur : l'interface propose « Se connecter ». */
  | { role: 'event'; kind: 'connect'; text: string; connector: string; name: string }
  /** Fichier produit par l'interpréteur, rapatrié et contrôlé par la Forge (ou refusé : rejected). */
  | { role: 'file'; fileId: string | null; name: string; mime: string; size: number; rejected?: string };

export function addMessage(conversationId: string, m: StoredMessage): number {
  const r = run('INSERT INTO agent_messages (conversation_id, role, content) VALUES (?, ?, ?)', [conversationId, m.role, seal(PURPOSE, JSON.stringify(m))]);
  run("UPDATE agent_conversations SET updated_at = datetime('now') WHERE id = ?", [conversationId]);
  return Number(r.lastInsertRowid);
}

export function listMessages(conversationId: string): (StoredMessage & { id: number; at: string })[] {
  return all<{ id: number; content: string; at: string }>('SELECT id, content, at FROM agent_messages WHERE conversation_id = ? ORDER BY id', [conversationId]).flatMap((r) => {
    const plain = unseal(PURPOSE, r.content);
    if (plain === null) return [];
    return [{ ...(JSON.parse(plain) as StoredMessage), id: r.id, at: r.at }];
  });
}

// ------------------------------------------------------------------ Confirmations d'écriture

export interface PendingCall {
  callId: string;
  name: string;
  label: string;
  args: unknown;
  /** Phrase affichée à l'utilisateur : ce qui sera modifié, où, avec quel compte. */
  summary: string;
}

export function setPending(conversationId: string, call: PendingCall): string {
  const id = newId();
  run('DELETE FROM agent_pending WHERE conversation_id = ?', [conversationId]);
  run('INSERT INTO agent_pending (id, conversation_id, call) VALUES (?, ?, ?)', [id, conversationId, seal(PURPOSE, JSON.stringify(call))]);
  return id;
}

export function getPending(conversationId: string): (PendingCall & { id: string }) | null {
  const r = one<{ id: string; call: string }>('SELECT id, call FROM agent_pending WHERE conversation_id = ?', [conversationId]);
  if (!r) return null;
  const plain = unseal(PURPOSE, r.call);
  return plain ? { ...(JSON.parse(plain) as PendingCall), id: r.id } : null;
}

export function clearPending(conversationId: string): void {
  run('DELETE FROM agent_pending WHERE conversation_id = ?', [conversationId]);
}

/** Dépense IA d'un utilisateur sur les agents, aujourd'hui (UTC), en dollars connus. */
export function agentSpendToday(userId: number): number {
  migrateStudio();
  return (
    one<{ n: number | null }>(
      `SELECT SUM(COALESCE(c.cost_usd, c.input_tokens * mp.input_per_token + c.output_tokens * mp.output_per_token)) AS n
         FROM llm_calls c LEFT JOIN model_prices mp ON mp.model = c.model
        WHERE c.user_id = ? AND c.purpose = 'agent' AND c.ok = 1 AND c.at >= date('now')`,
      [userId],
    )?.n ?? 0
  );
}
