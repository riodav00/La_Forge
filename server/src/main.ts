import { seedUsers } from './core/auth.ts';
import { getAppConfig, toolsOriginUrl } from './core/config.ts';
import { getDb } from './core/db.ts';
import { providerInfo } from './llm/gateway.ts';
import { loadModules, registryStatus } from './modules/registry.ts';
import { cleanupSamples, recoverInterruptedSessions } from './pipeline/orchestrator.ts';
import { cleanupTriage } from './pipeline/triage.ts';
import { buildApp, buildToolsApp } from './http/server.ts';
import { closeBrowser } from './checks/runtime.ts';
import { purgeRuns, recoverInterruptedRuns, stopAllRuns } from './workflows/runs.ts';
import { recoverInterruptedAssistants } from './workflows/assistant.ts';
import { recoverAgentAssistants } from './studio/assistant.ts';
import { recoverPilots } from './solutions/pilot.ts';
import { cleanupToolStorage } from './storage/stores.ts';
import { purgeToolErrors } from './core/toolErrors.ts';
import { loadPrompts } from './core/promptTemplates.ts';
import { migrateStudio } from './studio/store.ts';
import { recoverInterruptedTurns } from './studio/runtime.ts';
import { purgeOutputs } from './studio/outputs.ts';
import { studioSettings } from './studio/settings.ts';
import { startRecheckTimer } from './studio/checks.ts';
import { migrateSchedules, startScheduler, stopScheduler } from './workflows/schedule.ts';
import { one } from './core/db.ts';

async function main() {
  // Prompts de l'IA (dossier prompts/) : contrôlés dès le démarrage, une erreur arrête le serveur avec le fichier en cause.
  loadPrompts();
  getDb();
  seedUsers();
  cleanupSamples();
  cleanupTriage();
  const interrupted = recoverInterruptedSessions();
  if (interrupted) console.log(`  ${interrupted} traitement(s) interrompu(s) par l'arrêt du serveur : à relancer depuis les brouillons.`);
  const runs = recoverInterruptedRuns();
  if (runs) console.log(`  ${runs} exécution(s) de workflow interrompue(s) par l'arrêt du serveur.`);
  const assisted = recoverInterruptedAssistants();
  if (assisted) console.log(`  ${assisted} traitement(s) de l'assistant des workflows interrompu(s) par l'arrêt du serveur.`);
  migrateStudio();
  const designs = recoverAgentAssistants();
  if (designs) console.log(`  ${designs} traitement(s) de l'assistant des agents interrompu(s) par l'arrêt du serveur.`);
  const pilots = recoverPilots();
  if (pilots) console.log(`  ${pilots} solution(s) pilotée(s) par leur architecte : pilotage repris.`);
  const turns = recoverInterruptedTurns();
  if (turns) console.log(`  ${turns} réponse(s) d'agent interrompue(s) par l'arrêt du serveur.`);
  purgeRuns();
  migrateSchedules();
  purgeToolErrors();
  const outputs = purgeOutputs();
  if (outputs) console.log(`  ${outputs} fichier(s) produit(s) par les agents effacé(s) (conservation dépassée).`);
  setInterval(() => purgeOutputs(), 6 * 3_600_000).unref();
  const storage = cleanupToolStorage();
  if (storage.removed) console.log(`  Espaces de stockage : ${storage.removed} fichier(s) orphelin(s) supprimé(s).`);
  if (storage.missing) console.log(`  Espaces de stockage : ${storage.missing} fichier(s) manquant(s) sur disque (voir data/tool-storage).`);
  await loadModules();
  const cfg = getAppConfig();
  const app = await buildApp();
  const tools = await buildToolsApp();
  await app.listen({ host: cfg.server.host, port: cfg.server.port });
  await tools.listen({ host: cfg.toolsOrigin.host, port: cfg.toolsOrigin.port });

  const llm = providerInfo();
  const reg = registryStatus();
  console.log(`\n  La Forge (POC)`);
  console.log(`  API + interface : http://${cfg.server.host}:${cfg.server.port}`);
  console.log(`  Outils (origine séparée) : ${toolsOriginUrl()}`);
  console.log(`  LLM : ${llm.provider} (${llm.model})${llm.keyConfigured ? '' : '  ⚠ clé API absente du fichier .env'}`);
  console.log(`  Agents IA : ${studioSettings().enabled ? 'ouverts' : 'fermés (Administration › Agents IA)'}`);
  console.log(`  Modules actifs : ${reg.enabled.map((m) => m.id).join(', ') || 'aucun'}${reg.disabled.length ? ` | inactifs : ${reg.disabled.map((m) => m.id).join(', ')}` : ''}`);
  console.log(`  Comptes de démonstration : admin/admin, alice/alice, bob/bob\n`);

  // Rejeu périodique des contrôles des agents publiés (au nom de chaque concepteur ; l'audit l'attribue au premier administrateur).
  startRecheckTimer(
    () => (studioSettings().enabled ? studioSettings().recheckDays : 0),
    () => one<{ id: number }>("SELECT id FROM users WHERE role = 'admin' AND active = 1 ORDER BY id LIMIT 1")?.id ?? null,
  );

  // Petit orchestrateur : workflows planifiés et déclenchés par l'arrivée de fichiers (un tour toutes les 30 s).
  startScheduler();

  const stop = async () => {
    stopScheduler();
    stopAllRuns();
    await closeBrowser();
    await app.close();
    await tools.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
