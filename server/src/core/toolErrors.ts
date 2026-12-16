/**
 * Erreurs survenues dans les outils, signalées par la surveillance que la plateforme insère dans chacun
 * (sdk/forge-watch.js) : pendant l'essai d'une demande ou à l'utilisation d'un outil publié.
 *
 * - Ce que l'outil envoie est une DONNÉE non fiable : validé, tronqué, e-mails et longs numéros masqués.
 * - Débit limité par personne et par outil ; doublons regroupés (compteur) ; conservation 30 jours.
 * - Le concepteur voit un résumé en langage courant ; l'IA reçoit le détail technique (diagnostic) quand on lui
 *   demande de modifier l'outil, avec la ligne de code en cause, les appels aux services en échec et
 *   l'historique de la conversation.
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { all, one, run } from './db.ts';

export const RETENTION_DAYS = 30;
/** Signalements par personne et par outil (ou demande), sur une heure glissante. */
const MAX_PER_HOUR = 30;

export const ToolErrorInput = z.object({
  kind: z.enum(['error', 'rejection', 'console']),
  message: z.string().max(2000),
  line: z.number().int().min(0).max(10_000_000).default(0),
  column: z.number().int().min(0).max(10_000_000).default(0),
  action: z.string().max(500).default(''),
});
export type ToolErrorInput = z.infer<typeof ToolErrorInput>;

/** Masque ce qui pourrait être une donnée personnelle : adresses e-mail, longs numéros (SIRET, téléphone, IBAN…). */
export function redact(s: string): string {
  return s
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[e-mail]')
    .replace(/\b[A-Z]{2}\d{2}[A-Z0-9 ]{10,30}\b/g, '[numéro]')
    .replace(/\d[\d .-]{5,}\d/g, '[numéro]')
    .replace(/\s+/g, ' ')
    .trim();
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

function fingerprint(kind: string, message: string, line: number): string {
  return createHash('sha256')
    .update(`${kind}|${message.replace(/\d+/g, '#')}|${line}`)
    .digest('hex')
    .slice(0, 20);
}

/**
 * Cause probable, en langage courant, d'après le message technique. Les messages de la Forge elle-même (refus d'un
 * accès, service indisponible) sont déjà écrits pour l'utilisateur : repris tels quels.
 */
export function explainError(kind: string, message: string): string {
  const m = message.toLowerCase();
  if (/forge|connecteur|service|opération|espace|dossier|connexion|délai|autoris/i.test(message) && /[éèàç]/.test(message))
    return `la Forge n'a pas pu répondre à une demande de l'outil (${clip(message, 160)})`;
  if (/cannot read propert(y|ies) of (null|undefined)|null is not an object|undefined is not an object|cannot set propert(y|ies) of (null|undefined)/.test(m))
    return "l'outil cherche un élément de la page ou une donnée qui n'existe pas (un bouton, un champ ou une valeur attendue est absent)";
  if (/is not defined|can't find variable/.test(m)) return "l'outil utilise quelque chose qui n'existe pas dans son programme (oubli ou faute de frappe)";
  if (/is not a function/.test(m)) return "l'outil déclenche une action qui n'existe pas dans son programme";
  if (/json|unexpected token|syntaxerror/.test(m)) return "l'outil n'a pas compris une donnée qu'il a reçue (format inattendu)";
  if (/network|fetch|failed to load|load failed/.test(m)) return "l'outil a tenté une connexion qui n'est pas permise ou n'a pas abouti";
  if (/quota|storage|exceeded/.test(m)) return "l'outil a dépassé une limite de place ou de taille";
  if (kind === 'console') return "l'outil a signalé lui-même un problème pendant son fonctionnement";
  return "une erreur s'est produite dans le programme de l'outil";
}

export interface ErrorScope {
  toolId?: string;
  version?: number;
  sessionId?: string;
  attemptId?: number | null;
}

/** Enregistre une erreur ; null si le débit est dépassé (rien n'est enregistré). */
export function recordToolError(scope: ErrorScope, userId: number, input: ToolErrorInput): { plain: string } | null {
  const message = clip(redact(input.message) || 'Erreur sans message', 500);
  const action = clip(redact(input.action), 120);
  const plain = explainError(input.kind, message);
  const where = scope.toolId ? 'tool_id = ?' : 'session_id = ?';
  const key = scope.toolId ?? scope.sessionId!;
  const recent = one<{ n: number }>(`SELECT COUNT(*) AS n FROM tool_errors WHERE user_id = ? AND ${where} AND last_at > datetime('now', '-1 hour')`, [userId, key])!.n;
  if (recent >= MAX_PER_HOUR) return null;
  const fp = fingerprint(input.kind, message, input.line);
  const same = one<{ id: number }>(
    `SELECT id FROM tool_errors WHERE user_id = ? AND ${where} AND fingerprint = ? AND IFNULL(version, 0) = ? AND IFNULL(attempt_id, 0) = ? AND last_at > datetime('now', '-1 day')`,
    [userId, key, fp, scope.version ?? 0, scope.attemptId ?? 0],
  );
  if (same) run("UPDATE tool_errors SET count = count + 1, last_at = datetime('now'), action = ? WHERE id = ?", [action, same.id]);
  else
    run(
      `INSERT INTO tool_errors (tool_id, version, session_id, attempt_id, user_id, kind, message, line, col, action, fingerprint)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [scope.toolId ?? null, scope.version ?? null, scope.sessionId ?? null, scope.attemptId ?? null, userId, input.kind, message, input.line || null, input.column || null, action, fp],
    );
  return { plain };
}

export interface ErrorGroup {
  kind: string;
  message: string;
  plain: string;
  action: string;
  line: number | null;
  count: number;
  people: number;
  lastAt: string;
}

function groups(where: string, params: (string | number)[], limit: number): ErrorGroup[] {
  return all<{ kind: string; message: string; action: string | null; line: number | null; count: number; people: number; last_at: string }>(
    `SELECT kind, message, line,
            (SELECT e2.action FROM tool_errors e2 WHERE e2.fingerprint = e.fingerprint AND ${where.replace(/\b(tool_id|version|session_id|attempt_id)\b/g, 'e2.$1')} ORDER BY e2.last_at DESC LIMIT 1) AS action,
            SUM(count) AS count, COUNT(DISTINCT user_id) AS people, MAX(last_at) AS last_at
       FROM tool_errors e WHERE ${where} AND last_at > datetime('now', '-${RETENTION_DAYS} days')
      GROUP BY fingerprint ORDER BY MAX(last_at) DESC LIMIT ${limit}`,
    [...params, ...params],
  ).map((r) => ({ kind: r.kind, message: r.message, plain: explainError(r.kind, r.message), action: r.action ?? '', line: r.line, count: r.count, people: r.people, lastAt: r.last_at }));
}

/** Résumé des erreurs d'une version d'un outil publié (30 derniers jours). */
export function toolErrorSummary(toolId: string, version: number): { total: number; people: number; groups: ErrorGroup[] } {
  const t = one<{ total: number | null; people: number }>(
    `SELECT SUM(count) AS total, COUNT(DISTINCT user_id) AS people FROM tool_errors
      WHERE tool_id = ? AND version = ? AND last_at > datetime('now', '-${RETENTION_DAYS} days')`,
    [toolId, version],
  )!;
  return { total: t.total ?? 0, people: t.people, groups: groups('tool_id = ? AND version = ?', [toolId, version], 10) };
}

/** Erreurs d'une version d'essai (demande en cours). */
export function attemptErrors(sessionId: string, attemptId: number): ErrorGroup[] {
  return groups('session_id = ? AND attempt_id = ?', [sessionId, attemptId], 10);
}

/** Nombre d'erreurs récentes de la version actuelle de chaque outil (catalogue du concepteur). */
export function errorCounts(toolIds: { id: string; version: number }[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const t of toolIds) {
    const n = one<{ n: number | null }>(
      `SELECT SUM(count) AS n FROM tool_errors WHERE tool_id = ? AND version = ? AND last_at > datetime('now', '-7 days')`,
      [t.id, t.version],
    )!.n;
    if (n) out.set(t.id, n);
  }
  return out;
}

/** Texte de la demande « Tenter une correction » : en langage courant (il s'affiche dans la conversation). */
export function fixDescription(summary: { groups: ErrorGroup[] }): string {
  const lines = summary.groups.slice(0, 6).map((g, i) => {
    const when = g.action ? `${g.action} : ` : '';
    return `${i + 1}. ${when}${g.plain} (${g.count} fois${g.people > 1 ? `, ${g.people} personnes` : ''}).`;
  });
  return [
    "Corriger les problèmes rencontrés pendant l'utilisation de l'outil, sans changer ce qu'il fait par ailleurs :",
    ...lines,
    "Le détail technique de chaque erreur est joint par la Forge.",
  ].join('\n');
}

/** Lignes de code autour d'une ligne du document servi (outil packagé), sauf dans un script de la plateforme. */
function excerpt(html: string | null | undefined, line: number | null): string | null {
  if (!html || !line) return null;
  const lines = html.split('\n');
  if (line > lines.length) return null;
  const before = lines.slice(0, line).join('\n');
  const open = before.lastIndexOf('<script');
  const close = before.lastIndexOf('</script');
  if (open > close && /^<script[^>]*data-forge-/.test(before.slice(open, open + 300))) return '(dans un script de la plateforme ou une bibliothèque embarquée)';
  const start = Math.max(1, line - 1);
  return lines
    .slice(start - 1, line + 1)
    .map((l, i) => `  ${start + i === line ? '>' : ' '} ${start + i} | ${clip(l.trim(), 200)}`)
    .join('\n');
}

const tag = (s: string) => s.replace(/<\/?diagnostic>/gi, '');

/**
 * Diagnostic technique joint à une demande de modification : erreurs de la version à modifier (essai ou outil publié),
 * appels aux services en échec, échanges précédents de la conversation. Vide s'il n'y a rien à signaler.
 */
export function diagnosticsFor(session: { id: string; base_attempt_id: number | null; base_tool_id: string | null }, maxLength = 6000): string {
  const parts: string[] = [];
  let errs: ErrorGroup[] = [];
  let html: string | null = null;
  if (session.base_attempt_id) {
    errs = attemptErrors(session.id, session.base_attempt_id);
    if (errs.length) html = one<{ artifact: string | null }>('SELECT artifact FROM gen_attempts WHERE id = ?', [session.base_attempt_id])?.artifact ?? null;
  } else if (session.base_tool_id) {
    const v = one<{ current_version: number }>('SELECT current_version FROM tools WHERE id = ?', [session.base_tool_id]);
    if (v) {
      errs = toolErrorSummary(session.base_tool_id, v.current_version).groups;
      if (errs.length) html = one<{ content: string | null }>('SELECT content FROM tool_versions WHERE tool_id = ? AND version = ?', [session.base_tool_id, v.current_version])?.content ?? null;
    }
  }
  if (errs.length) {
    parts.push(
      "### Erreurs survenues pendant l'utilisation de la version à modifier",
      ...errs.map((e) => {
        const head = `- [${e.kind === 'rejection' ? 'promesse rejetée' : e.kind === 'console' ? 'console.error' : 'exception'}] ${e.message}`;
        const meta = [e.action ? `action : ${e.action}` : '', `${e.count} fois`, e.line ? `ligne ${e.line} du document servi` : ''].filter(Boolean).join(' · ');
        const code = excerpt(html, e.line);
        return `${head}\n  ${meta}${code ? `\n${code}` : ''}`;
      }),
    );
  }
  const calls = all<{ operation: string; connector: string; http_status: number | null; error: string | null; n: number }>(
    `SELECT connector, operation, http_status, error, COUNT(*) AS n FROM connector_calls
      WHERE ok = 0 AND (session_id = ? OR (? IS NOT NULL AND tool_id = ? AND at > datetime('now', '-7 days')))
      GROUP BY connector, operation, http_status, error ORDER BY MAX(at) DESC LIMIT 8`,
    [session.id, session.base_tool_id, session.base_tool_id],
  );
  if (calls.length)
    parts.push(
      '### Appels aux services de données en échec',
      ...calls.map((c) => `- ${c.connector}.${c.operation} : ${c.http_status ? `HTTP ${c.http_status}` : 'sans réponse'}${c.error ? ` — ${clip(redact(c.error), 200)}` : ''} (${c.n} fois)`),
    );
  const history = all<{ role: string; kind: string; text: string }>(
    `SELECT role, kind, text FROM session_messages WHERE session_id = ? AND kind IN ('request', 'message', 'plan', 'answer', 'result', 'failed')
      ORDER BY id DESC LIMIT 12`,
    [session.id],
  ).reverse();
  if (history.length > 1)
    parts.push(
      '### Échanges précédents de cette conversation (du plus ancien au plus récent)',
      ...history.map((h) => `- ${h.role === 'user' ? 'Utilisateur' : 'Forge'} : ${clip(h.text.replace(/\s+/g, ' '), 400)}`),
    );
  if (!parts.length) return '';
  const body = tag(parts.join('\n'));
  return `<diagnostic>\n${body.length > maxLength ? `${body.slice(0, maxLength)}\n… (tronqué)` : body}\n</diagnostic>`;
}

/** Purge des erreurs plus anciennes que la durée de conservation. */
export function purgeToolErrors(): number {
  return Number(run(`DELETE FROM tool_errors WHERE last_at < datetime('now', '-${RETENTION_DAYS} days')`).changes);
}
