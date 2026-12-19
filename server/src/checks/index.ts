/** Enchaînement standard des contrôles d'un document HTML autonome. */
import type { CapabilityKind } from '../core/capabilities.ts';
import type { CheckEnv, CheckOutcome } from '../modules/types.ts';
import { agentCaptureCheck, capabilityCheck } from './capabilities.ts';
import { cspCheck } from './csp.ts';
import { dependencyCheck } from './dependencies.ts';
import { runtimeCheck } from './runtime.ts';
import { skillChecks } from './skillChecks.ts';
import { staticAnalysis } from './static.ts';

export async function runHtmlChecks(
  html: string,
  env: CheckEnv,
  allowedDependencyNames?: string[],
  allowedCapabilities: readonly CapabilityKind[] = [],
  allowedOperations: readonly string[] = [],
): Promise<CheckOutcome> {
  const { results: staticResults, facts } = staticAnalysis(html, env.rules);
  const results = [
    ...staticResults,
    ...capabilityCheck(html, facts, env.rules, allowedCapabilities, allowedOperations),
    ...agentCaptureCheck(html, facts, env.rules),
    ...dependencyCheck(facts, env.dependencies, env.rules, allowedDependencyNames),
    ...cspCheck(html, env.policy, env.rules),
    ...skillChecks(env.skill, facts),
  ];
  if (!env.runtime) return { results };
  // Le test d'exécution n'a de sens que si le code est sûr à charger : il tourne de toute façon
  // dans un navigateur isolé, sans réseau, mais on évite de lancer un code déjà refusé.
  const staticBlocked = results.some((r) => r.verdict === 'fail' && r.severity === 'blocking' && r.category !== 'skill');
  if (staticBlocked) {
    return {
      results: [
        ...results,
        ...['runtime.load', 'runtime.network', 'runtime.coherence']
          .filter((id) => env.rules.get(id)?.enabled)
          .map((id) => ({
            ruleId: id,
            title: env.rules.get(id)!.title,
            category: 'runtime' as const,
            severity: env.rules.get(id)!.severity,
            verdict: 'skipped' as const,
            findings: [],
            note: 'Non exécuté : un contrôle bloquant a déjà échoué',
          })),
      ],
    };
  }
  env.onProgress?.('runtime', results);
  const rt = await runtimeCheck(html, {
    rules: env.rules,
    policy: env.policy,
    samples: env.samples,
    assertions: env.manifest?.assertions,
    contract: env.skill?.contract ?? 'none',
  });
  return { results: [...results, ...rt.results], beforeAfter: rt.beforeAfter };
}
