/**
 * Rescan du catalogue : rejoue les contrôles sur la version courante de chaque outil avec la politique,
 * la liste blanche et les skills ACTUELS. Les outils devenus non conformes passent en quarantaine.
 */
import { audit } from '../core/audit.ts';
import { all, run } from '../core/db.ts';
import { currentDependencies } from '../core/dependencies.ts';
import { currentPolicy, resolveRules } from '../core/policy.ts';
import { currentSkill } from '../core/skills.ts';
import { summarize, type CheckResult } from '../checks/types.ts';
import { getModule } from '../modules/registry.ts';
import { InfraError } from '../checks/runtime.ts';

export interface RescanSummary {
  scanned: number;
  quarantined: { id: string; name: string; reasons: string[] }[];
  restored: { id: string; name: string }[];
  stillCompliant: number;
  errors: { id: string; name: string; error: string }[];
  policyVersion: number;
  depsVersion: number;
}

function reasonOf(r: CheckResult): string {
  return `${r.title}${r.findings[0] ? ` : ${r.findings[0].message}` : ''}`;
}

export async function rescanCatalog(userId: number, opts: { runtime?: boolean } = {}): Promise<RescanSummary> {
  const policy = currentPolicy();
  const deps = currentDependencies();
  const tools = all<{ id: string; name: string; status: string; module_id: string; content: string; sha256: string; skill_id: string; file_name: string; mime_type: string }>(
    `SELECT t.id, t.name, t.status, t.module_id, v.content, v.sha256, v.skill_id, v.file_name, v.mime_type
       FROM tools t JOIN tool_versions v ON v.tool_id = t.id AND v.version = t.current_version
      WHERE t.status IN ('published', 'quarantined', 'archived')`,
  );
  const summary: RescanSummary = { scanned: 0, quarantined: [], restored: [], stillCompliant: 0, errors: [], policyVersion: policy.version, depsVersion: deps.version };

  for (const t of tools) {
    summary.scanned++;
    let results: CheckResult[];
    try {
      const module = getModule(t.module_id);
      const rules = resolveRules(policy.content, module.manifest.mandatoryChecks);
      const outcome = await module.check(
        { content: t.content, sha256: t.sha256, fileName: t.file_name, mimeType: t.mime_type },
        { rules, policy: policy.content, dependencies: deps.content, skill: currentSkill(t.skill_id).content, runtime: Boolean(opts.runtime) },
      );
      results = outcome.results;
    } catch (e) {
      if (e instanceof InfraError) throw e;
      results = [
        { ruleId: 'module.available', title: 'Module générateur disponible', category: 'module', severity: 'blocking', verdict: 'fail', findings: [{ message: (e as Error).message }] },
      ];
    }
    const report = summarize(results, policy.version, deps.version);
    for (const r of results)
      if (r.verdict !== 'skipped') run('INSERT INTO check_results (context, ref_id, rule_id, severity, verdict) VALUES (?, ?, ?, ?, ?)', ['rescan', t.id, r.ruleId, r.severity, r.verdict]);

    const blocking = results.filter((r) => r.verdict === 'fail' && r.severity === 'blocking');
    if (blocking.length) {
      const reasons = blocking.map(reasonOf);
      run(`UPDATE tools SET status = 'quarantined', status_reason = ?, last_check = ?, updated_at = datetime('now') WHERE id = ?`, [
        `Non conforme aux règles actuelles (politique v${policy.version}, liste blanche v${deps.version}) : ${reasons.join(' ; ')}`.slice(0, 2000),
        JSON.stringify(report),
        t.id,
      ]);
      if (t.status !== 'quarantined') {
        summary.quarantined.push({ id: t.id, name: t.name, reasons });
        audit(userId, 'tool.quarantine', 'tool', t.id, { reasons });
      }
    } else if (t.status === 'quarantined') {
      run(`UPDATE tools SET status = 'published', status_reason = NULL, last_check = ?, updated_at = datetime('now') WHERE id = ?`, [JSON.stringify(report), t.id]);
      summary.restored.push({ id: t.id, name: t.name });
      audit(userId, 'tool.restore', 'tool', t.id);
    } else {
      run('UPDATE tools SET last_check = ? WHERE id = ?', [JSON.stringify(report), t.id]);
      summary.stillCompliant++;
    }
  }
  audit(userId, 'catalog.rescan', 'catalog', undefined, {
    scanned: summary.scanned,
    quarantined: summary.quarantined.length,
    restored: summary.restored.length,
    policyVersion: policy.version,
    depsVersion: deps.version,
  });
  return summary;
}
