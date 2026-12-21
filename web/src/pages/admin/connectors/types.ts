/** Connecteurs du catalogue : formes échangées avec la console (server/src/http/connectorRoutes.ts). */

export type InputType = 'string' | 'integer' | 'number' | 'boolean';

export interface InputDef {
  type: InputType;
  label: string;
  required?: boolean;
  param?: string;
  /** Où l'entrée part : paramètre d'adresse (défaut) ou corps JSON (opérations qui modifient). */
  in?: 'query' | 'body';
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  enum?: (string | number)[];
  min?: number;
  max?: number;
}

export interface OperationDef {
  id: string;
  label: string;
  description?: string;
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  /** « write » : modifie le service ; jamais ouvert aux applications, confirmé dans les agents, non fait en simulation. */
  effect?: 'read' | 'write';
  input: Record<string, InputDef>;
  output: { pick?: string[]; fields?: string[]; file?: FileOutput };
  withFolderData?: boolean;
  example?: Record<string, unknown>;
}

export type AuthDef =
  | { type: 'none' }
  | { type: 'api-key'; in: 'header' | 'query'; name: string; secret: string }
  | { type: 'bearer'; secret: string }
  | ({ type: 'oauth2-client-credentials'; clientSecret: string } & OAuthFields)
  | ({ type: 'oauth2-authorization-code'; authorizeUrl: string; clientSecret?: string; revokeUrl?: string } & OAuthFields)
  | { type: 'entra-delegated'; scopes: string[] };

/** OAuth 2.0 (RFC 6749) : champs communs. clientId en clair ou nom CONNECTOR_… ; clientSecret toujours CONNECTOR_…. */
export interface OAuthFields {
  tokenUrl: string;
  clientId: string;
  clientAuth?: 'basic' | 'body';
  scopes: string[];
  params?: { audience?: string; resource?: string };
}

export interface ConnectorDef {
  id: string;
  name: string;
  description?: string;
  provider?: string;
  /** Types de service (« Mail », « Annuaire »…) : recherche dans la palette des workflows. */
  serviceTypes?: string[];
  baseUrl: string;
  apiVersion?: string;
  docsUrl?: string;
  auth: AuthDef;
  skills?: string[];
  /** Types d'outils qui peuvent l'utiliser ; absent = règle historique (« skills »). */
  usableBy?: ('apps' | 'workflows' | 'agents')[];
  timeoutMs?: number;
  /** Nouvelles tentatives sur panne passagère (délai dépassé, réseau, 429, 5xx) : jamais sur un refus. */
  retry?: { attempts?: number; backoffMs?: number };
  maxResponseKb?: number;
  /** Domaines dont les liens sont transmis aux agents sans être masqués. */
  safeLinkHosts?: string[];
  limits?: { perUserPerMinute?: number; perUserPerDay?: number; maxPerSecond?: number };
  operations: OperationDef[];
}

export interface OperationChange {
  id: string;
  kind: 'added' | 'removed' | 'changed';
  breaking: string[];
  details: string[];
  tools?: { id: string; name: string }[];
}

export interface Impact {
  connector: string[];
  operations: OperationChange[];
}

export interface Validation {
  ok: boolean;
  problems: string[];
  connector?: ConnectorDef;
  yaml?: string;
  exists?: boolean;
  impact?: Impact | null;
}

export interface TestResult {
  value: unknown;
  status: number;
  durationMs: number;
  bytes: number;
  /** Fichier reconnu par la Forge (opération « fichier ») : description, pas le contenu. */
  file?: { name: string; type: string; size: number };
}

export const AUTH_LABEL: Record<string, string> = {
  none: 'aucune (API publique)',
  'api-key': 'clé d’API (secret CONNECTOR_…)',
  bearer: 'jeton applicatif (secret CONNECTOR_…)',
  'oauth2-client-credentials': 'OAuth 2.0 — compte de la Forge (Client Credentials)',
  'oauth2-authorization-code': 'OAuth 2.0 — compte de chaque utilisateur (Authorization Code + PKCE)',
  'entra-delegated': 'Entra ID, droits délégués de l’utilisateur',
};

export const SOURCE_LABEL: Record<string, string> = {
  manual: 'formulaire',
  assistant: 'assistant IA',
  expert: 'YAML (expert)',
  restore: 'retour arrière',
  seed: 'valeur initiale',
};

export function emptyConnector(): ConnectorDef {
  return {
    id: '',
    name: '',
    description: '',
    provider: '',
    baseUrl: 'https://',
    auth: { type: 'none' },
    timeoutMs: 10000,
    retry: { attempts: 1, backoffMs: 1000 },
    maxResponseKb: 1024,
    limits: { perUserPerMinute: 30, perUserPerDay: 500, maxPerSecond: 5 },
    operations: [emptyOperation(1)],
  };
}

export function emptyOperation(n: number): OperationDef {
  return { id: n === 1 ? 'rechercher' : `operation_${n}`, label: '', description: '', method: 'GET', path: '/', input: {}, output: {}, withFolderData: false };
}

/** Opération qui renvoie un fichier (ADR-005). */
export type FileFamily = 'data' | 'office' | 'pdf';
export interface FileOutput {
  /** Champ de la réponse JSON qui contient le fichier encodé ; absent : la réponse est le fichier. */
  field?: string;
  encoding?: 'base64' | 'base64url';
  nameField?: string;
  types?: FileFamily[];
  maxKb?: number;
}
export const FILE_FAMILIES: [FileFamily, string][] = [
  ['data', 'Données (CSV, TSV, texte, JSON, XML)'],
  ['office', 'Documents bureautiques (Word, Excel, PowerPoint, OpenDocument)'],
  ['pdf', 'PDF'],
];
