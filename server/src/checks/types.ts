import type { Severity } from '../core/policy.ts';

export type Verdict = 'pass' | 'fail' | 'skipped';
export type Category = 'static' | 'dependencies' | 'csp' | 'runtime' | 'review' | 'skill' | 'module';

export interface Finding {
  message: string;
  location?: string;
  snippet?: string;
}

export interface CheckResult {
  ruleId: string;
  title: string;
  category: Category;
  severity: Severity;
  verdict: Verdict;
  findings: Finding[];
  userMessage?: string;
  note?: string;
}

export type ReportStatus = 'green' | 'orange' | 'red';

export interface CheckReport {
  status: ReportStatus;
  blockingFailures: number;
  warnings: number;
  results: CheckResult[];
  policyVersion: number;
  depsVersion: number;
  at: string;
}

export function summarize(results: CheckResult[], policyVersion: number, depsVersion: number): CheckReport {
  const blockingFailures = results.filter((r) => r.verdict === 'fail' && r.severity === 'blocking').length;
  const warnings = results.filter((r) => r.verdict === 'fail' && r.severity === 'warning').length;
  return {
    status: blockingFailures ? 'red' : warnings ? 'orange' : 'green',
    blockingFailures,
    warnings,
    results,
    policyVersion,
    depsVersion,
    at: new Date().toISOString(),
  };
}

/** Assertions de cohérence déclaratives (proposées par le LLM, évaluées par la plateforme). */
export type Assertion =
  | { type: 'rowCount'; min?: number | 'maxInput' | 'minInput' | 'sumInputs'; max?: number | 'maxInput' | 'minInput' | 'sumInputs' }
  | { type: 'unique'; column: string }
  | { type: 'headers'; equals: string[] }
  | { type: 'columnsPresent'; columns: string[] }
  | { type: 'noEmptyRows' };

export interface TablePreview {
  name: string;
  headers: string[];
  rows: unknown[][];
  totalRows: number;
}

export interface BeforeAfter {
  before: TablePreview[];
  after?: TablePreview;
  error?: string;
}
