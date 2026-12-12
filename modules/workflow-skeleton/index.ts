/**
 * SQUELETTE du futur module « workflow » (Power Automate ou autre cible) — NON LIVRÉ, désactivé.
 *
 * Il montre comment un module s'insère sans modifier le noyau :
 *  - entrées : description + éventuels fichiers d'exemple (comme web-app) ;
 *  - plan intermédiaire : un JSON de workflow neutre, validé par schéma (WorkflowPlanSchema) ;
 *  - renderers : un par cible (power-automate, n8n...), qui traduisent le plan en artefact déployable ;
 *  - contrôles : validation de schéma, connecteurs autorisés, absence de destinataires externes, etc.
 *
 * Pour l'activer : passer `enabled: true`, compléter les renderers et les contrôles, ajouter un skill
 * dans skills/<id>/skill.yaml avec `module: workflow`. Voir docs/AJOUTER-UN-MODULE.md.
 */
import { z } from 'zod';
import { sha256 } from '../../server/src/core/dependencies.ts';
import type { CheckResult } from '../../server/src/checks/types.ts';
import type { Draft, GeneratorModule, ModuleManifest } from '../../server/src/modules/types.ts';

/** Plan de workflow neutre (indépendant de la cible). */
export const WorkflowPlanSchema = z.object({
  name: z.string(),
  trigger: z.object({ type: z.enum(['manual', 'schedule', 'file-dropped']), params: z.record(z.unknown()).default({}) }),
  steps: z.array(
    z.object({
      id: z.string(),
      action: z.string(), // ex. "excel.readTable", "excel.writeTable", "teams.postMessage"
      connector: z.string(), // doit appartenir à la liste blanche des connecteurs
      inputs: z.record(z.unknown()).default({}),
    }),
  ),
});
export type WorkflowPlan = z.infer<typeof WorkflowPlanSchema>;

/** Renderer par cible : plan neutre → artefact de la cible. */
export interface WorkflowRenderer {
  target: string;
  render(plan: WorkflowPlan): { content: string; fileName: string; mimeType: string };
}

const renderers: Record<string, WorkflowRenderer> = {
  'power-automate': {
    target: 'power-automate',
    render(plan) {
      // À implémenter : définition de flux (Logic Apps / Power Automate) au format JSON.
      return { content: JSON.stringify({ todo: 'renderer Power Automate', plan }, null, 2), fileName: `${plan.name}.json`, mimeType: 'application/json' };
    },
  },
};

const ALLOWED_CONNECTORS = ['excel-online-business', 'sharepoint-interne', 'teams-interne'];

const manifest: ModuleManifest = {
  id: 'workflow',
  name: 'Automatisation (workflow)',
  description: 'Enchaînement d\'actions automatisées sur des outils internes autorisés.',
  version: '0.0.1',
  enabled: false,
  cards: [{ id: 'workflow', title: 'Automatiser une tâche', description: 'Squelette non livré dans le POC.', icon: '🔁', skill: 'workflow-power-automate', examples: [] }],
  inputs: { acceptedFiles: ['.xlsx', '.csv'], filesRequired: false, fields: [{ id: 'description', label: 'Décrivez la tâche à automatiser', type: 'textarea' }] },
  skills: ['workflow-power-automate'],
  allowedDependencies: [],
  mandatoryChecks: {},
  output: { kind: 'workflow-definition', mimeType: 'application/json', extension: '.json', description: 'Définition de flux pour la cible choisie' },
};

function result(ruleId: string, title: string, problems: string[]): CheckResult {
  return {
    ruleId,
    title,
    category: 'module',
    severity: 'blocking',
    verdict: problems.length ? 'fail' : 'pass',
    findings: problems.map((message) => ({ message })),
  };
}

const workflow: GeneratorModule = {
  manifest,
  buildGenerationRequest(ctx) {
    return {
      purpose: 'generate',
      json: true,
      system: `Produis UNIQUEMENT un plan de workflow JSON conforme au schéma. Connecteurs autorisés : ${ALLOWED_CONNECTORS.join(', ')}.\n${ctx.skill.instructions}`,
      messages: [{ role: 'user', content: `${ctx.description}\n${ctx.plan.summary}\n${ctx.dataBlock}` }],
    };
  },
  buildRepairRequest(ctx, previous, failures) {
    const req = this.buildGenerationRequest(ctx);
    req.purpose = 'repair';
    req.messages.push({ role: 'assistant', content: previous.source }, { role: 'user', content: `Corrige : ${failures.map((f) => f.findings.map((x) => x.message).join('; ')).join('\n')}` });
    return req;
  },
  parseGeneration(text): Draft {
    return { source: text.trim(), manifest: { dependencies: [], assertions: [] } };
  },
  package(draft) {
    const plan = WorkflowPlanSchema.parse(JSON.parse(draft.source));
    const out = renderers['power-automate'].render(plan);
    return { ...out, sha256: sha256(out.content) };
  },
  async check(artifact) {
    const content = JSON.parse(artifact.content) as { plan?: unknown };
    const parsed = WorkflowPlanSchema.safeParse(content.plan);
    const schema = parsed.success ? [] : parsed.error.issues.map((i) => `${i.path.join('.')} : ${i.message}`);
    const connectors = parsed.success ? parsed.data.steps.filter((s) => !ALLOWED_CONNECTORS.includes(s.connector)).map((s) => `Connecteur non autorisé : ${s.connector}`) : [];
    return { results: [result('workflow.schema', 'Plan conforme au schéma', schema), result('workflow.connectors', 'Connecteurs autorisés uniquement', connectors)] };
  },
  reviewSource: (artifact) => artifact.content,
  serveHeaders: () => ({ 'content-type': 'application/json; charset=utf-8', 'content-disposition': 'attachment', 'x-content-type-options': 'nosniff' }),
};

export default workflow;
