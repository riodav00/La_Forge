import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { config as loadEnv } from 'dotenv';
import { parse } from 'yaml';
import { CONFIG_DIR, ROOT } from './paths.ts';

loadEnv({ path: resolve(ROOT, '.env'), quiet: true });

export interface AppConfig {
  server: { host: string; port: number };
  toolsOrigin: { host: string; port: number };
  appOrigins: string[];
  /**
   * Adresse publique de la Forge (ex. https://forge.example.fr), vue par le navigateur des utilisateurs : sert à
   * l'adresse de retour OAuth 2.0 (…/api/oauth/callback), à enregistrer chez le fournisseur. Absente : http://host:port du serveur.
   */
  publicUrl?: string;
  dataDir: string;
  pipeline: { maxAttempts: number; llmReview: boolean; runtimeTimeoutMs: number };
  profile: { sampleRows: number; maxCellChars: number; maxColumns: number };
  uploads: { maxFileMb: number; maxFiles: number; extensions: string[] };
  browser: { channel: string };
  sessionTtlHours: number;
  /** Capacités des outils (ADR-001) : interrupteurs généraux, au-dessus de ce que chaque skill autorise. */
  capabilities?: { localFolders: boolean; settings: boolean; settingsMaxKb: number; connectors?: boolean } & Partial<typeof import('./capabilities.ts').STORAGE_DEFAULTS>;
  /** Secrets des connecteurs (core/secrets.ts) : variables d'environnement, ou Azure Key Vault (à venir). */
  secrets?: { provider: 'env' | 'azure-keyvault'; keyVaultUrl?: string };
  /** Workflows (ADR-002) : interrupteur général et limites d'exécution (workflows/settings.ts). */
  workflows?: Partial<Omit<import('../workflows/settings.ts').WorkflowSettings, 'limits' | 'files'>> & {
    limits?: Partial<import('../workflows/settings.ts').WorkflowSettings['limits']>;
    files?: Partial<import('../workflows/settings.ts').WorkflowSettings['files']>;
  };
  /** Studio d'agents (ADR-003) : valeurs de départ (studio/settings.ts). */
  studio?: Partial<import('../studio/settings.ts').StudioSettings>;
  /** Assistant de conception (ADR-004) : indice de confiance à partir duquel un scénario répond au besoin. */
  conception?: { minConfidence?: number };
}

export interface LlmProviderConfig {
  type: string;
  model: string;
  endpoint?: string;
  apiKeyEnv?: string;
  /** Clé fournie directement (clé virtuelle LiteLLM de l'utilisateur), prioritaire sur apiKeyEnv. */
  apiKey?: string;
  /** LiteLLM : demande au proxy d'ignorer les paramètres non supportés par le modèle. */
  dropParams?: boolean;
  /** Le modèle accepte les images / les PDF joints (fournisseurs de config/llm.yaml). */
  supportsVision?: boolean;
  supportsPdf?: boolean;
  /** Prix du modèle en dollars par million de tokens (estimation du coût hors LiteLLM). */
  inputCostPer1M?: number;
  outputCostPer1M?: number;
  temperature?: number;
  maxOutputTokens?: number;
  timeoutMs?: number;
  /**
   * Réflexion interne des modèles qui raisonnent avant d'écrire (paramètre reasoning_effort) : absent = choix du modèle.
   * Elle partage la longueur maximale de la réponse avec le texte écrit.
   */
  reasoningEffort?: 'low' | 'medium' | 'high';
  [key: string]: unknown;
}

export interface LlmConfig {
  provider: string;
  reviewProvider?: string | null;
  providers: Record<string, LlmProviderConfig>;
}

export function readYaml<T>(file: string): T {
  return parse(readFileSync(resolve(CONFIG_DIR, file), 'utf8')) as T;
}

let appConfig: AppConfig | undefined;
export function getAppConfig(): AppConfig {
  if (!appConfig) {
    appConfig = readYaml<AppConfig>('app.yaml');
    // Ports surchargés : faire tourner une seconde Forge à côté (par exemple avec l'IA simulée).
    if (process.env.FORGE_PORT) appConfig.server = { ...appConfig.server, port: Number(process.env.FORGE_PORT) };
    if (process.env.FORGE_TOOLS_PORT) appConfig.toolsOrigin = { ...appConfig.toolsOrigin, port: Number(process.env.FORGE_TOOLS_PORT) };
  }
  return appConfig;
}

/** Permet aux tests de surcharger la configuration. */
export function setAppConfig(patch: Partial<AppConfig>): void {
  appConfig = { ...getAppConfig(), ...patch };
}

let llmConfig: LlmConfig | undefined;
export function getLlmConfig(): LlmConfig {
  if (!llmConfig) {
    llmConfig = readYaml<LlmConfig>('llm.yaml');
    if (process.env.FORGE_LLM_PROVIDER) llmConfig.provider = process.env.FORGE_LLM_PROVIDER;
  }
  return llmConfig;
}

export function setLlmConfig(cfg: LlmConfig): void {
  llmConfig = cfg;
}

export function dataDir(): string {
  return resolve(ROOT, process.env.FORGE_DATA_DIR ?? getAppConfig().dataDir);
}

export function forgeSecret(): string {
  return process.env.FORGE_SECRET || 'change-me-poc-secret';
}

export function toolsOriginUrl(): string {
  const t = getAppConfig().toolsOrigin;
  return `http://${t.host}:${t.port}`;
}
