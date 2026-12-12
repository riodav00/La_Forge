import { randomBytes, scryptSync, timingSafeEqual, createHmac } from 'node:crypto';
import { all, one, run } from './db.ts';
import { forgeSecret, getAppConfig } from './config.ts';

export type Role = 'user' | 'admin';

export interface User {
  id: number;
  username: string;
  display_name: string;
  role: Role;
  active: number;
}

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, 32);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [scheme, saltHex, hashHex] = stored.split('$');
  if (scheme !== 'scrypt' || !saltHex || !hashHex) return false;
  const expected = Buffer.from(hashHex, 'hex');
  const actual = scryptSync(password, Buffer.from(saltHex, 'hex'), expected.length);
  return timingSafeEqual(actual, expected);
}

export function createUser(username: string, displayName: string, password: string, role: Role): number {
  const r = run('INSERT INTO users (username, display_name, password_hash, role) VALUES (?, ?, ?, ?)', [
    username,
    displayName,
    hashPassword(password),
    role,
  ]);
  return Number(r.lastInsertRowid);
}

export function login(username: string, password: string): { token: string; user: User } | null {
  const row = one<User & { password_hash: string }>('SELECT * FROM users WHERE username = ? AND active = 1', [username]);
  if (!row || !verifyPassword(password, row.password_hash)) return null;
  const token = randomBytes(32).toString('base64url');
  const expires = new Date(Date.now() + getAppConfig().sessionTtlHours * 3600_000).toISOString();
  run('INSERT INTO auth_sessions (token, user_id, expires_at) VALUES (?, ?, ?)', [token, row.id, expires]);
  const { password_hash: _ph, ...user } = row;
  return { token, user };
}

export function logout(token: string): void {
  run('DELETE FROM auth_sessions WHERE token = ?', [token]);
}

export function userFromToken(token: string | undefined): User | null {
  if (!token) return null;
  const row = one<User & { expires_at: string }>(
    `SELECT u.id, u.username, u.display_name, u.role, u.active, s.expires_at
       FROM auth_sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?`,
    [token],
  );
  if (!row || !row.active || new Date(row.expires_at) < new Date()) return null;
  const { expires_at: _e, ...user } = row;
  return user;
}

export function userGroups(userId: number): number[] {
  return all<{ group_id: number }>('SELECT group_id FROM group_members WHERE user_id = ?', [userId]).map((r) => r.group_id);
}

/** Jetons signés et à durée courte pour l'origine séparée qui sert les outils. */
export function signToken(payload: Record<string, unknown>, ttlSeconds = 600): string {
  const body = Buffer.from(JSON.stringify({ ...payload, exp: Date.now() + ttlSeconds * 1000 })).toString('base64url');
  const sig = createHmac('sha256', forgeSecret()).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function verifyToken<T extends Record<string, unknown>>(token: string): T | null {
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = createHmac('sha256', forgeSecret()).update(body).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as T & { exp: number };
  if (payload.exp < Date.now()) return null;
  return payload;
}

/** Comptes de démonstration créés au premier lancement. */
export function seedUsers(): void {
  const count = one<{ n: number }>('SELECT COUNT(*) AS n FROM users')!.n;
  if (count > 0) return;
  createUser('admin', 'Administratrice Forge', 'admin', 'admin');
  const alice = createUser('alice', 'Alice Martin (Comptabilité)', 'alice', 'user');
  const bob = createUser('bob', 'Bob Durand (Achats)', 'bob', 'user');
  const g = Number(run("INSERT INTO groups (name) VALUES ('Comptabilité')").lastInsertRowid);
  run('INSERT INTO groups (name) VALUES (?)', ['Achats']);
  run('INSERT INTO group_members (group_id, user_id) VALUES (?, ?)', [g, alice]);
  void bob;
}
