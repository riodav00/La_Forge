/** Interface abstraite de la passerelle LLM : le reste de l'application ne connaît que ce contrat. */

/** connector : assistant de création des connecteurs (console de la DSI) ; workflow : analyse d'une demande de workflow (scénario) ; workflow_build : construction du plan ;
 * repair_fragment : correction ciblée d'un outil importé, fonction par fonction (jamais le fichier entier) ;
 * import_retro / import_eval : rétro-ingénierie puis évaluation d'un outil importé. */
export type LlmPurpose = 'analyze' | 'generate' | 'repair' | 'repair_fragment' | 'import_retro' | 'import_eval' | 'review' | 'answer' | 'connector' | 'workflow' | 'workflow_build' | 'doc' | 'triage' | 'spec' | 'agent_design' | 'agent_doc' | 'agent_spec' | 'agent_check' | 'architect';

export interface LlmMessage {
  role: 'user' | 'assistant';
  content: string;
}

/** Fichier joint tel quel (image, PDF), envoyé seulement si le modèle sait le lire. */
export interface LlmAttachment {
  name: string;
  mimeType: string;
  /** Contenu encodé en base64. */
  data: string;
}

/** Ce que le modèle accepte en entrée en plus du texte. */
export interface LlmCapabilities {
  vision: boolean;
  pdf: boolean;
  /** Taille maximale de la demande, en tokens (si le fournisseur la publie). */
  maxInputTokens?: number;
  /** Prix publiés du modèle, en dollars par token (LiteLLM /model/info, ou config/llm.yaml). */
  pricing?: { input: number; output: number };
}

export const NO_FILES: LlmCapabilities = { vision: false, pdf: false };

export interface LlmRequest {
  /** Usage de l'appel (journalisation ; utilisé aussi par le fournisseur simulé). */
  purpose: LlmPurpose;
  system: string;
  messages: LlmMessage[];
  /** Demande une réponse JSON stricte. */
  json?: boolean;
  temperature?: number;
  maxOutputTokens?: number;
  /** Joints au premier message utilisateur. */
  attachments?: LlmAttachment[];
  /** Avancement d'une réponse diffusée au fil de l'eau : texte reçu jusque-là (fournisseurs qui le permettent). */
  onText?: (text: string) => void;
}

export interface LlmResponse {
  text: string;
  provider: string;
  model: string;
  /** Réponse coupée à la limite de longueur (max_tokens) : le texte est incomplet. */
  truncated?: boolean;
  usage?: { inputTokens?: number; outputTokens?: number; /** Coût facturé, en dollars (en-tête x-litellm-response-cost). */ costUsd?: number };
}

export interface LlmProvider {
  readonly id: string;
  readonly model: string;
  generate(req: LlmRequest): Promise<LlmResponse>;
  /** Fichiers acceptés par le modèle (absent : texte seul). */
  capabilities?(): Promise<LlmCapabilities>;
}

export class LlmError extends Error {
  constructor(
    message: string,
    readonly retryable = false,
  ) {
    super(message);
  }
}

/**
 * Budget d'IA de l'utilisateur épuisé (refus du proxy, ou constaté avant l'appel). Jamais réessayé :
 * rien ne changera avant le renouvellement de la période ou un relèvement du budget.
 */
export class LlmBudgetError extends LlmError {
  constructor(
    message: string,
    readonly budget: { spend?: number; maxBudget?: number; duration?: string | null; resetAt?: string | null } = {},
  ) {
    super(message, false);
  }
}

/** Configuration manquante ou refusée : le message s'adresse directement à l'utilisateur. */
export class LlmConfigError extends LlmError {}

/** Demande trop volumineuse pour le modèle (fenêtre de contexte dépassée). Inutile de réessayer à l'identique. */
export class LlmContextError extends LlmError {
  constructor(
    message: string,
    readonly tokens?: number,
    readonly limit?: number,
  ) {
    super(message, false);
  }
}
