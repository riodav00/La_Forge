/**
 * Contrat d'un module générateur (plugin).
 * Le noyau ne connaît que cette interface : ajouter un module = ajouter un dossier modules/<id>/index.ts
 * exportant par défaut un GeneratorModule. Aucune modification du noyau n'est nécessaire.
 */
import type { AppWorkflowBrief } from '../workflows/appRuns.ts';
import { z } from 'zod';
import type { DependenciesDoc, DependencyEntry } from '../core/dependencies.ts';
import type { PolicyDoc, RuleSet, Severity } from '../core/policy.ts';
import type { Skill } from '../core/skills.ts';
import type { LlmRequest } from '../llm/types.ts';
import type { Assertion, BeforeAfter, CheckResult } from '../checks/types.ts';
import type { FileProfile } from '../pipeline/profile.ts';
import type { Capabilities, CapabilityKind } from '../core/capabilities.ts';

export const ManifestSchema = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string(),
  description: z.string(),
  version: z.string(),
  enabled: z.boolean(),
  /** Cartes proposées à l'utilisateur (une carte = un skill du module). */
  cards: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      description: z.string(),
      icon: z.string(),
      skill: z.string(),
      examples: z.array(z.string()).default([]),
      /** Carte réservée à un parcours particulier (import d'outil) : absente du choix « Créer un outil ». */
      hidden: z.boolean().optional(),
    }),
  ),
  inputs: z.object({
    acceptedFiles: z.array(z.string()),
    filesRequired: z.boolean().default(false),
    fields: z.array(z.object({ id: z.string(), label: z.string(), type: z.enum(['text', 'textarea', 'choice']), help: z.string().optional() })),
  }),
  skills: z.array(z.string()),
  allowedDependencies: z.array(z.string()),
  /** Contrôles obligatoires et sévérité minimale imposée. */
  mandatoryChecks: z.record(z.enum(['blocking', 'warning'])),
  output: z.object({ kind: z.string(), mimeType: z.string(), extension: z.string(), description: z.string() }),
});

export type ModuleManifest = z.infer<typeof ManifestSchema>;

export interface QA {
  question: string;
  answer: string;
}

export interface Plan {
  title: string;
  summary: string;
  steps: string[];
  toolName: string;
  toolDescription: string;
  /** L'outil traite des fichiers déposés par l'utilisateur (Excel, CSV) : volet « fichiers » du skill (core/skills.ts, withFiles). */
  files?: boolean;
  /** Le besoin relève plutôt d'un workflow : pourquoi (proposition de bascule, l'utilisateur garde le choix). */
  workflow?: string;
}

export interface GenerationContext {
  skill: Skill;
  plan: Plan;
  description: string;
  answers: QA[];
  profiles: FileProfile[];
  /** Profil des fichiers déjà délimité comme DONNÉES (voir pipeline/prompts.ts). */
  dataBlock: string;
  allowedDependencies: DependencyEntry[];
  /** Code de la version précédente, en cas d'adaptation d'un outil existant. */
  baseSource?: string;
  /** Capacités que l'outil peut déclarer (skill ∩ plateforme) ; vide = aucune. */
  allowedCapabilities?: CapabilityKind[];
  /** Opérations du catalogue des connecteurs permises à ce skill (« connecteur.operation »). */
  allowedOperations?: string[];
  /** Agents du Studio que l'outil peut intégrer (les siens et ceux du catalogue), si la capacité « agent » est ouverte. */
  allowedAgents?: { id: string; name: string; description: string; usages: { conversation: boolean; structured: boolean }; output?: Record<string, unknown> }[];
  /** Workflows de l'auteur que l'outil peut lancer (forge.workflow), si la capacité « workflow » est ouverte (ADR-004). */
  allowedWorkflows?: AppWorkflowBrief[];
  /**
   * Diagnostic technique relevé par la Forge (core/toolErrors.ts), déjà délimité comme DONNÉES : erreurs de la version
   * à modifier avec la ligne en cause, appels aux services en échec, échanges précédents de la conversation.
   */
  diagnostics?: string;
}

export interface DraftManifest {
  dependencies: string[];
  assertions: Assertion[];
  notes?: string;
  /** Capacités déclarées (dossiers, réglages) ; absent = aucune. */
  capabilities?: Capabilities;
}

/** Proposition brute du LLM, avant packaging. */
export interface Draft {
  source: string;
  manifest: DraftManifest;
}

export interface PackagedArtifact {
  content: string;
  fileName: string;
  mimeType: string;
  sha256: string;
}

export interface PackageEnv {
  policy: PolicyDoc;
  dependencies: DependenciesDoc;
  skill: Skill;
  toolName: string;
}

export interface SampleFile {
  name: string;
  data: Buffer;
}

export interface CheckEnv {
  rules: RuleSet;
  policy: PolicyDoc;
  dependencies: DependenciesDoc;
  skill?: Skill;
  manifest?: DraftManifest;
  samples?: SampleFile[];
  /** Exécuter le test en navigateur headless. */
  runtime: boolean;
  /** Avancement : appelé avant le test d'exécution, avec le bilan des contrôles statiques. */
  onProgress?: (phase: 'runtime', staticResults: CheckResult[]) => void;
}

export interface CheckOutcome {
  results: CheckResult[];
  beforeAfter?: BeforeAfter;
}

/** Erreur de packaging rattachée à une règle : elle devient un échec de contrôle renvoyé au LLM. */
export class PackagingError extends Error {
  constructor(
    readonly ruleId: string,
    message: string,
  ) {
    super(message);
  }
}

export interface GeneratorModule {
  manifest: ModuleManifest;
  buildGenerationRequest(ctx: GenerationContext): LlmRequest;
  buildRepairRequest(ctx: GenerationContext, previous: Draft, failures: CheckResult[]): LlmRequest;
  parseGeneration(text: string): Draft;
  /** Packager de sortie : produit le fichier rangé au catalogue. */
  package(draft: Draft, env: PackageEnv): PackagedArtifact;
  check(artifact: PackagedArtifact, env: CheckEnv): Promise<CheckOutcome>;
  /** Partie de l'artefact soumise à la relecture LLM (code produit, sans les bibliothèques). */
  reviewSource(artifact: PackagedArtifact): string;
  /** En-têtes HTTP utilisés par le catalogue pour servir l'artefact. */
  serveHeaders(artifact: PackagedArtifact, policy: PolicyDoc, frameAncestors: string[]): Record<string, string>;
}

export type { Severity };
