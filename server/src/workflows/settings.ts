/**
 * Réglages des workflows : plafonds fixés par l'administration (console, onglet « Workflows », versionnés),
 * à partir des valeurs de config/app.yaml (section « workflows ») et des valeurs par défaut ci-dessous.
 * Chaque workflow peut se donner des limites plus basses (plan.limits) : la limite appliquée est la plus basse.
 */
import { z } from 'zod';
import { getAppConfig } from '../core/config.ts';
import { latestConfig, listConfigVersions, saveConfig } from '../core/configStore.ts';
import type { EngineLimits } from './engine.ts';
import type { Plan } from './plan.ts';

const int = (min: number, max: number) => z.number().int().min(min).max(max);

/** Bornes des réglages : ce qu'une administration peut fixer, au plus large. */
export const WorkflowSettingsSchema = z
  .object({
    /** Interrupteur général : coupé, aucun workflow ne s'exécute (la conception reste possible). */
    enabled: z.boolean(),
    /** Étapes au plus dans un plan, et profondeur d'imbrication (boucles, conditions). */
    maxSteps: int(10, 500),
    maxDepth: int(2, 8),
    limits: z
      .object({
        /** Durée maximale d'une exécution ; au-delà, le processus est arrêté. */
        timeoutMs: int(10_000, 4 * 3_600_000),
        /** Mémoire du processus d'exécution. */
        memoryMb: int(64, 4096),
        /** Éléments parcourus au plus par une boucle. */
        maxIterations: int(1, 1_000_000),
        /** Étapes exécutées au plus pendant une exécution (boucles comprises). */
        maxStepExecutions: int(10, 10_000_000),
        /** Appels de connecteurs au plus pendant une exécution. */
        maxConnectorCalls: int(1, 1_000_000),
        /** Demandes à des agents du Studio au plus pendant une exécution (coût d'IA). */
        maxAgentCalls: int(0, 100_000).default(100),
        /** Taille maximale d'une valeur retenue ou affichée (Ko, en JSON). */
        maxValueKb: int(16, 65_536),
        /** Lignes au plus dans une liste traitée, récupérée ou cumulée. */
        maxRows: int(100, 10_000_000),
        /** Taille au plus d'une liste cumulée en mémoire (« Ajouter à une liste »), en Ko. */
        maxListKb: int(64, 1_048_576).default(51_200),
        /** Fichiers confiés au plus à un agent en une demande (listes de fichiers comprises). */
        maxAgentDocuments: int(1, 100).default(20),
      })
      .strict(),
    /** Fichiers : taille lue ou écrite au plus par fichier, et fichiers au plus dans une liste. */
    files: z.object({ maxReadMb: int(1, 1024), maxWriteMb: int(1, 1024), maxListEntries: int(10, 1_000_000) }).strict(),
    /** Exécutions simultanées : par agent, et pour toute la Forge. */
    concurrentPerUser: int(1, 50),
    concurrentTotal: int(1, 200),
    /** Aperçu conservé par étape (entrée, sortie) pour l'affichage des exécutions, en Ko. */
    previewKb: int(1, 256),
    /** Durée de conservation de l'historique des exécutions. */
    retentionDays: int(1, 3650),
    /**
     * Orchestrateur de la Forge (planifications, arrivée de fichiers, déclenchements externes comme Rundeck) :
     * interrupteur, et lancements automatiques simultanés au plus.
     */
    scheduling: z.object({ enabled: z.boolean().default(true), maxConcurrent: int(1, 50).default(2) }).strict().default({}),
  })
  .strict();

export type WorkflowSettings = z.infer<typeof WorkflowSettingsSchema> & { limits: EngineLimits };

export const DEFAULTS: WorkflowSettings = {
  enabled: true,
  maxSteps: 100,
  maxDepth: 4,
  limits: { maxIterations: 1000, maxStepExecutions: 20_000, maxConnectorCalls: 1000, maxAgentCalls: 100, maxValueKb: 512, maxRows: 100_000, maxListKb: 51_200, maxAgentDocuments: 20, timeoutMs: 15 * 60_000, memoryMb: 256 },
  files: { maxReadMb: 20, maxWriteMb: 20, maxListEntries: 1000 },
  concurrentPerUser: 2,
  concurrentTotal: 6,
  previewKb: 8,
  retentionDays: 90,
  scheduling: { enabled: true, maxConcurrent: 2 },
};

/** Valeurs de départ : config/app.yaml complété par les valeurs par défaut. */
export function initialWorkflowSettings(): WorkflowSettings {
  const c = getAppConfig().workflows ?? {};
  return {
    ...DEFAULTS,
    ...c,
    limits: { ...DEFAULTS.limits, ...(c.limits ?? {}) },
    files: { ...DEFAULTS.files, ...(c.files ?? {}) },
    scheduling: { ...DEFAULTS.scheduling, ...(c.scheduling ?? {}) },
  };
}

/** Réglages en vigueur : dernière version enregistrée par l'administration, sinon les valeurs de départ. */
export function workflowSettings(): WorkflowSettings {
  const initial = initialWorkflowSettings();
  const saved = latestConfig<Partial<WorkflowSettings> | null>('workflows', 'default', () => null).content;
  if (!saved) return initial;
  return {
    ...initial,
    ...saved,
    limits: { ...initial.limits, ...(saved.limits ?? {}) },
    files: { ...initial.files, ...(saved.files ?? {}) },
    scheduling: { ...initial.scheduling, ...(saved.scheduling ?? {}) },
  };
}

export function workflowSettingsVersion() {
  const v = latestConfig<unknown>('workflows', 'default', () => null);
  return { version: v.version, comment: v.comment, author: v.author, created_at: v.created_at, versions: listConfigVersions('workflows', 'default') };
}

export function saveWorkflowSettings(raw: unknown, authorId: number, comment?: string): number {
  const parsed = WorkflowSettingsSchema.parse(raw);
  if (parsed.concurrentPerUser > parsed.concurrentTotal)
    throw new z.ZodError([{ code: 'custom', path: ['concurrentPerUser'], message: 'Les exécutions simultanées par agent ne peuvent pas dépasser le total.' }]);
  return saveConfig('workflows', 'default', parsed, authorId, comment);
}

// ------------------------------------------------------------------ Limites d'un workflow

/** Limites qu'un workflow peut se donner (plan.limits), toutes sous les plafonds de l'administration. */
export interface PlanLimits {
  /** Durée maximale, en minutes. */
  timeout_min?: number;
  /** Appels de connecteurs au plus, tous connecteurs confondus. */
  connector_calls?: number;
  /** Demandes à des agents du Studio au plus. */
  agent_calls?: number;
  /** Éléments au plus par boucle. */
  iterations?: number;
}

export interface EffectiveLimits extends EngineLimits {
  timeoutMs: number;
  memoryMb: number;
}

/** Limites appliquées à une exécution : celles du workflow, ramenées sous les plafonds de l'administration. */
export function effectiveLimits(plan: Pick<Plan, 'limits'>, settings: WorkflowSettings = workflowSettings()): EffectiveLimits {
  const l = plan.limits ?? {};
  const min = (own: number | undefined, ceiling: number) => (own === undefined ? ceiling : Math.min(own, ceiling));
  return {
    ...settings.limits,
    timeoutMs: min(l.timeout_min === undefined ? undefined : l.timeout_min * 60_000, settings.limits.timeoutMs),
    maxConnectorCalls: min(l.connector_calls, settings.limits.maxConnectorCalls),
    maxAgentCalls: min(l.agent_calls, settings.limits.maxAgentCalls),
    maxIterations: min(l.iterations, settings.limits.maxIterations),
  };
}
