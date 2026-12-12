import { run } from './db.ts';

export function audit(
  userId: number | null,
  action: string,
  targetType?: string,
  targetId?: string | number,
  details?: unknown,
): void {
  run('INSERT INTO audit_log (user_id, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?)', [
    userId,
    action,
    targetType ?? null,
    targetId === undefined ? null : String(targetId),
    details === undefined ? null : JSON.stringify(details),
  ]);
}
