/**
 * Réglages du Studio (ADR-003) : interrupteur général, modèles de confiance, outils natifs permis, plafonds.
 * Valeurs de départ dans la section `studio` de config/app.yaml, remplacées par celles enregistrées par l'administration.
 */
import { z } from 'zod';
import { getAppConfig } from '../core/config.ts';
import { json, one, run } from '../core/db.ts';

export const StudioSettingsSchema = z.object({
  /** Interrupteur général : coupé, aucun agent ne répond et la capacité « agent » des applications est fermée. */
  enabled: z.boolean(),
  /**
   * Modèles désignés « de confiance » (contrat : pas d'entraînement, conservation maîtrisée…). Liste vide : aucun
   * modèle n'est désigné, ce que le score de confiance signale.
   */
  trustedModels: z.array(z.string().trim().min(1).max(120)).max(50),
  /** Outils natifs du modèle que les agents peuvent recevoir (chacun s'active ensuite agent par agent). */
  native: z.object({ documents: z.boolean(), codeInterpreter: z.boolean(), webSearch: z.boolean() }),
  /** Plafonds de la plateforme : un agent peut se donner des limites plus basses, jamais plus hautes. */
  limits: z.object({
    maxToolCallsPerTurn: z.number().int().min(1).max(50),
    maxTurnsPerConversation: z.number().int().min(1).max(500),
    maxOutputTokens: z.number().int().min(256).max(64_000),
    perUserPerDayUsd: z.number().min(0).max(1000),
  }),
  /** Score en dessous duquel un agent ne peut pas être publié au catalogue. */
  minPublishScore: z.number().int().min(0).max(100),
  /** Publication au catalogue : les contrôles (cas d'essai et attaques) de la version en vigueur doivent être passés. */
  requireChecks: z.boolean().default(true),
  /** Rejeu automatique des contrôles des agents publiés au catalogue, tous les N jours (0 : jamais). */
  recheckDays: z.number().int().min(0).max(365).default(7),
});

export type StudioSettings = z.infer<typeof StudioSettingsSchema>;

export const STUDIO_DEFAULTS: StudioSettings = {
  enabled: false,
  trustedModels: [],
  native: { documents: true, codeInterpreter: true, webSearch: false },
  limits: { maxToolCallsPerTurn: 8, maxTurnsPerConversation: 40, maxOutputTokens: 4000, perUserPerDayUsd: 2 },
  minPublishScore: 40,
  requireChecks: true,
  recheckDays: 7,
};

function fromConfig(): StudioSettings {
  const c = (getAppConfig() as { studio?: Partial<StudioSettings> }).studio ?? {};
  return {
    ...STUDIO_DEFAULTS,
    ...c,
    native: { ...STUDIO_DEFAULTS.native, ...(c.native ?? {}) },
    limits: { ...STUDIO_DEFAULTS.limits, ...(c.limits ?? {}) },
  };
}

export function studioSettings(): StudioSettings & { source: 'console' | 'app.yaml' } {
  const base = fromConfig();
  const row = one<{ value: string }>("SELECT value FROM app_settings WHERE key = 'studio'");
  if (!row) return { ...base, source: 'app.yaml' };
  const saved = json.parse<Partial<StudioSettings>>(row.value, {});
  const merged = { ...base, ...saved, native: { ...base.native, ...(saved.native ?? {}) }, limits: { ...base.limits, ...(saved.limits ?? {}) } };
  const r = StudioSettingsSchema.safeParse(merged);
  return { ...(r.success ? r.data : base), source: 'console' };
}

export function saveStudioSettings(s: StudioSettings): void {
  run("INSERT INTO app_settings (key, value) VALUES ('studio', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')", [
    JSON.stringify(StudioSettingsSchema.parse(s)),
  ]);
}

export function studioEnabled(): boolean {
  return studioSettings().enabled;
}

export function isTrustedModel(model: string): boolean {
  return studioSettings().trustedModels.includes(model);
}
