/** Connecteurs du catalogue : formes échangées avec la console (server/src/http/connectorRoutes.ts). */

export type InputType = 'string' | 'integer' | 'number' | 'boolean';

export interface InputDef {
  type: InputType;
  label: string;
  required?: boolean;
  param?: string;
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
  method?: 'GET';
  path: string;
  effect?: 'read';
  input: Record<string, InputDef>;
  output: { pick?: string[]; fields?: string[] };
  withFolderData?: boolean;
  example?: Record<string, unknown>;
}

export type AuthDef =
  | { type: 'none' }
  | { type: 'api-key'; in: 'header' | 'query'; name: string; secret: string }
  | { type: 'bearer'; secret: string }
  | { type: 'entra-delegated'; scopes: string[] };

export interface ConnectorDef {
  id: string;
  name: string;
  description?: string;
  provider?: string;
  baseUrl: string;
  apiVersion?: string;
  docsUrl?: string;
  auth: AuthDef;
  skills?: string[];
  timeoutMs?: number;
  /** Nouvelles tentatives sur panne passagère (délai dépassé, réseau, 429, 5xx) : jamais sur un refus. */
  retry?: { attempts?: number; backoffMs?: number };
  maxResponseKb?: number;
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
}

export const AUTH_LABEL: Record<string, string> = {
  none: 'aucune (API publique)',
  'api-key': 'clé d’API (secret CONNECTOR_…)',
  bearer: 'jeton applicatif (secret CONNECTOR_…)',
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
