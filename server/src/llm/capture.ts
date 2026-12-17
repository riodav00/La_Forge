/**
 * Enregistrement des demandes envoyées à l'IA, pour vérifier qu'un changement de code ou de fichier de prompts
 * (dossier prompts/) ne modifie pas le texte transmis : `FORGE_PROMPT_CAPTURE=<dossier>` le temps d'une exécution
 * des tests, puis `npx tsx scripts/comparePrompts.mts <avant> <après>`. Désactivé par défaut ; à ne jamais activer en
 * production (les demandes contiennent les données des utilisateurs).
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { LlmRequest } from './types.ts';

export function capturePrompt(req: LlmRequest): void {
  const dir = process.env.FORGE_PROMPT_CAPTURE;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  const entry = {
    purpose: req.purpose,
    system: req.system,
    messages: req.messages,
    json: req.json ?? false,
    temperature: req.temperature ?? null,
    maxOutputTokens: req.maxOutputTokens ?? null,
    attachments: (req.attachments ?? []).map((a) => a.name),
  };
  appendFileSync(resolve(dir, `${process.pid}.jsonl`), `${JSON.stringify(entry)}\n`);
}
