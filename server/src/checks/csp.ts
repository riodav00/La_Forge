/**
 * Politique de sécurité du contenu (CSP) à empreintes :
 * script-src n'autorise QUE les scripts embarqués présents au moment du packaging (sha256),
 * ce qui neutralise tout script injecté plus tard (innerHTML, attributs on*, etc.).
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { createHash } from 'node:crypto';
import { parse as parseHtml } from 'parse5';
import { extractCapabilities } from '../core/capabilities.ts';
import { cspString, type PolicyDoc, type RuleSet } from '../core/policy.ts';
import type { CheckResult, Finding } from './types.ts';

function collect(node: any, out: any[]) {
  out.push(node);
  for (const ch of node.childNodes ?? []) collect(ch, out);
  if (node.content) collect(node.content, out);
}

function elements(html: string): any[] {
  const out: any[] = [];
  collect(parseHtml(html, { sourceCodeLocationInfo: true }), out);
  return out.filter((n) => n.tagName);
}

const attr = (n: any, name: string): string | undefined => n.attrs?.find((a: any) => a.name === name)?.value;

export function scriptHashes(html: string): string[] {
  const hashes = elements(html)
    .filter((n) => n.tagName === 'script' && attr(n, 'src') === undefined)
    .map((n) => `'sha256-${createHash('sha256').update(n.childNodes?.[0]?.value ?? '', 'utf8').digest('base64')}'`);
  return [...new Set(hashes)];
}

export function cspDirectives(policy: PolicyDoc, hashes: string[]): Record<string, string> {
  return { ...policy.csp.directives, 'script-src': hashes.length ? hashes.join(' ') : "'none'" };
}

export function buildMetaCsp(policy: PolicyDoc, html: string): string {
  return cspString(cspDirectives(policy, scriptHashes(html)));
}

/**
 * Bac à sable de l'outil : celui de la politique, plus allow-modals si l'outil déclare l'impression ("print": true).
 * allow-modals est la seule permission que le navigateur exige pour window.print() ; elle ouvre aussi alert/confirm/
 * prompt, que la règle js.dialogs interdit dans le code. Même valeur pour l'iframe de l'interface (ToolFrame).
 */
export function toolSandbox(policy: PolicyDoc, html: string): string | undefined {
  const base = policy.csp.headerOnly?.sandbox;
  if (base === undefined) return undefined;
  if (!extractCapabilities(html).capabilities.print || /(^|\s)allow-modals(\s|$)/.test(base)) return base;
  return `${base} allow-modals`.trim();
}

/** En-tête HTTP : mêmes directives + sandbox + frame-ancestors (non supportés en balise meta). */
export function buildHeaderCsp(policy: PolicyDoc, html: string, frameAncestors: string[]): string {
  const sandbox = toolSandbox(policy, html);
  return cspString({
    ...cspDirectives(policy, scriptHashes(html)),
    ...(policy.csp.headerOnly ?? {}),
    ...(sandbox !== undefined ? { sandbox } : {}),
    'frame-ancestors': frameAncestors.length ? frameAncestors.join(' ') : "'none'",
  });
}

function parseCsp(value: string): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const part of value.split(';')) {
    const [name, ...tokens] = part.trim().split(/\s+/);
    if (name) m.set(name.toLowerCase(), tokens);
  }
  return m;
}

export function cspCheck(html: string, policy: PolicyDoc, rules: RuleSet): CheckResult[] {
  const rule = rules.get('csp.injected');
  if (!rule?.enabled) return [];
  const findings: Finding[] = [];
  const all = elements(html);
  const firstScriptIdx = all.findIndex((n) => n.tagName === 'script');
  const metas = all
    .map((n, i) => ({ n, i }))
    .filter(({ n }) => n.tagName === 'meta' && (attr(n, 'http-equiv') ?? '').toLowerCase() === 'content-security-policy');
  const valid = metas.find(({ n, i }) => n.parentNode?.tagName === 'head' && (firstScriptIdx === -1 || i < firstScriptIdx));
  if (!valid) {
    findings.push({ message: 'Aucune balise CSP dans <head> avant le premier script' });
  } else {
    const actual = parseCsp(attr(valid.n, 'content') ?? '');
    const expected = parseCsp(buildMetaCsp(policy, html));
    for (const [name, tokens] of expected) {
      const got = actual.get(name);
      const a = [...(got ?? [])].sort().join(' ');
      const e = [...tokens].sort().join(' ');
      if (!got) findings.push({ message: `Directive ${name} absente` });
      else if (a !== e) findings.push({ message: `Directive ${name} différente de la politique (attendu : ${e.slice(0, 120)})` });
    }
  }
  return [
    {
      ruleId: 'csp.injected',
      title: rule.title,
      category: 'csp',
      severity: rule.severity,
      verdict: findings.length ? 'fail' : 'pass',
      findings,
      userMessage: findings.length ? rule.userMessage : undefined,
    },
  ];
}
