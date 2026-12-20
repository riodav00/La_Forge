/** Prompts du module web-app : textes dans prompts/app.fabrication.yaml et prompts/app.capacites.yaml ; ici, le choix des variables. */
import type { CheckResult } from '../../server/src/checks/types.ts';
import type { LlmRequest } from '../../server/src/llm/types.ts';
import type { Draft, GenerationContext } from '../../server/src/modules/types.ts';
import { operationPromptDoc } from '../../server/src/core/connectors.ts';
import { renderPrompt } from '../../server/src/core/promptTemplates.ts';

/** Texte saisi par un concepteur d'agent : une ligne, tronquée, sans balisage (il entre dans la consigne de l'IA). */
function oneLine(v: string, max: number): string {
  const t = v.replace(/[\r\n\t]+/g, ' ').replace(/[<>`{}]/g, '').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

/** Documentation du SDK des capacités, limitée à ce que le skill et la plateforme permettent. */
export function capabilitiesDoc(ctx: GenerationContext): string {
  const allowed = ctx.allowedCapabilities ?? [];
  if (!allowed.length) return '';
  const operations = allowed.includes('connector') ? (ctx.allowedOperations ?? []) : [];
  const agents = allowed.includes('agent') ? (ctx.allowedAgents ?? []) : [];
  const workflows = allowed.includes('workflow') ? (ctx.allowedWorkflows ?? []) : [];
  // Texte : prompts/app.capacites.yaml (« doc »).
  return renderPrompt('app.capacites', 'doc', {
    dossiers: allowed.includes('local-folder'),
    reglages: allowed.includes('settings'),
    impression: allowed.includes('print'),
    messages: allowed.includes('dialogs'),
    stockage: allowed.includes('storage'),
    avec_operations: operations.length > 0,
    operations: operations.map((ref) => operationPromptDoc(ref)).join('\n'),
    agents: agents.length > 0,
    liste_agents: agents.map((a) => `    - '${a.id}' : ${oneLine(a.name, 80)} (${[a.usages.structured ? 'résultat structuré : forge.agent(…).run, résultat r.data' : 'forge.agent(…).run rend un texte r.text', a.usages.conversation ? 'conversation : forge.agent(…).chat' : 'pas de conversation (chat refusé)'].join(' ; ')})${a.description ? ' — ' + oneLine(a.description, 200) : ''}${a.usages.structured && a.output ? ' ; résultat data : ' + JSON.stringify(a.output) : ''}`).join('\n'),
    workflows: workflows.length > 0,
    liste_workflows: workflows
      .map(
        (w) =>
          `    - '${w.id}' : ${oneLine(w.name, 80)} (entrées : ${w.inputs.length ? w.inputs.map((i) => `${i.name} (${i.type}${i.required ? ', obligatoire' : ''}) : ${oneLine(i.label, 60)}`).join(', ') : 'aucune'} ; résultats : ${w.outputs.length ? w.outputs.map((o) => `« ${oneLine(o, 60)} »`).join(', ') : 'aucun'}${w.writes ? ' ; enregistre ou modifie des données' : ''})${w.description ? ' — ' + oneLine(w.description, 200) : ''}`,
      )
      .join('\n'),
  });
}

function system(ctx: GenerationContext): string {
  const text = (name: string, vars = {}) => renderPrompt('app.fabrication', name, vars);
  const contract = ctx.skill.contract === 'forge-run';
  // Texte : prompts/app.fabrication.yaml (« system »).
  return text('system', {
    reglages: Boolean(ctx.allowedCapabilities?.includes('settings')),
    bibliotheques: ctx.allowedDependencies.map((d) => text('bibliotheque', { nom: d.name, version: d.version, globale: d.global, role: d.description })).join('\n'),
    contrat_test: contract,
    capacites: capabilitiesDoc(ctx),
    avec_capacites: Boolean(ctx.allowedCapabilities?.length),
    skill: ctx.skill.name,
    consignes: ctx.skill.instructions.trim(),
    exemples: ctx.skill.examples.map((e, i) => text('exemple', { numero: i + 1, exemple_demande: e.request, exemple_html: e.content })).join('\n\n'),
  });
}

function request(ctx: GenerationContext): string {
  // Texte : prompts/app.fabrication.yaml (« user »).
  return renderPrompt('app.fabrication', 'user', {
    besoin: ctx.description.trim(),
    precisions: ctx.answers.map((a) => `- ${a.question} → ${a.answer}`).join('\n'),
    resume: ctx.plan.summary,
    etapes: ctx.plan.steps.map((s) => `- ${s}`).join('\n'),
    nom_outil: ctx.plan.toolName,
    version_actuelle: ctx.baseSource ?? '',
    diagnostic: ctx.diagnostics ?? '',
    donnees: ctx.dataBlock,
  });
}

export function buildGenerationRequest(ctx: GenerationContext): LlmRequest {
  return { purpose: 'generate', system: system(ctx), messages: [{ role: 'user', content: request(ctx) }] };
}

export function describeFailures(failures: CheckResult[]): string {
  return failures
    .map((f) => {
      const details = f.findings
        .slice(0, 6)
        .map((x) => `    • ${x.message}${x.location ? ` (${x.location})` : ''}${x.snippet ? ` : ${x.snippet}` : ''}`)
        .join('\n');
      return `- [${f.ruleId}] ${f.title}\n${details}`;
    })
    .join('\n');
}

export function buildRepairRequest(ctx: GenerationContext, previous: Draft, failures: CheckResult[]): LlmRequest {
  // Textes : prompts/app.fabrication.yaml (« correction », « reponse_precedente »).
  const correction = renderPrompt('app.fabrication', 'correction', { problemes: describeFailures(failures) });
  const previousAnswer = renderPrompt('app.fabrication', 'reponse_precedente', { manifeste: JSON.stringify(previous.manifest), html: previous.source });
  return {
    purpose: 'repair',
    system: system(ctx),
    // Le code à corriger figure déjà dans la proposition précédente : inutile de renvoyer la version de départ
    // (cela doublerait la taille de la demande, au risque de dépasser la capacité du modèle).
    messages: [
      { role: 'user', content: request({ ...ctx, baseSource: undefined }) },
      { role: 'assistant', content: previousAnswer },
      { role: 'user', content: correction },
    ],
  };
}
