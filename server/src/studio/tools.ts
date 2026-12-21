/**
 * Outils de la Forge proposés au modèle (ADR-003) : chaque outil de la fiche devient une ou plusieurs fonctions. Le
 * modèle ne fait que DEMANDER un appel ; la Forge le revalide (passerelle des connecteurs, droits des espaces) et
 * l'exécute avec les droits de l'utilisateur. Les écritures attendent la confirmation de l'utilisateur.
 */
import type { User } from '../core/auth.ts';
import { describeOperation, findOperation, type InputField } from '../core/connectors.ts';
import { callOperation, ConnectorError } from '../connectors/gateway.ts';
import { FILE_TYPES, fileText } from '../connectors/files.ts';
import { canView, isUsable } from '../catalog/access.ts';
import { getRecord, listRecords, listFiles, putRecord, readFile, removeRecord, storeAccess, StoreError, writeFile } from '../storage/stores.ts';
import { extractText, kindOf } from '../pipeline/documents.ts';
import { toolStores } from '../workflows/toolStores.ts';
import type { AgentTool } from './spec.ts';
import { mcpToolInfo } from '../mcp/store.ts';
import { callMcpTool } from '../mcp/gateway.ts';
import type { FunctionTool } from './provider.ts';

export interface ForgeFunction extends FunctionTool {
  /** Libellé lisible (journal de la conversation, carte de confirmation). */
  label: string;
  /** Modifie des données : confirmation de l'utilisateur avant exécution. */
  write: boolean;
  /** Phrase de confirmation, d'après les paramètres. */
  summary(args: Record<string, unknown>): string;
  execute(args: Record<string, unknown>, ctx: ToolContext): Promise<unknown>;
  /** Service appelé (connecteur), pour proposer « Se connecter » quand il demande la connexion de l'utilisateur. */
  connector?: { id: string; name: string };
  /** Confirmation exigée quoi que dise la fiche (modification d'un service externe). */
  alwaysConfirm?: boolean;
  /** Service appelé (nom affiché), pour regrouper ce que la Forge masque dans ses résultats. */
  service?: string;
  /** Domaines déclarés sûrs par l'administration : un lien seul vers eux n'est pas masqué. */
  safeLinkHosts?: string[];
}

export interface ToolContext {
  user: User;
  agentId: string;
  conversationId: string;
  /** L'utilisateur a confirmé cet appel (modification de données). */
  confirmed?: boolean;
}

/** Taille maximale d'un résultat d'outil renvoyé au modèle (caractères). */
export const MAX_RESULT_CHARS = 24_000;

const slug = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 60);

function fieldSchema(f: InputField): Record<string, unknown> {
  const type = f.type === 'integer' ? 'integer' : f.type;
  return {
    type,
    description: f.label,
    ...(f.enum ? { enum: f.enum } : {}),
    ...(f.minLength !== undefined ? { minLength: f.minLength } : {}),
    ...(f.type === 'string' ? { maxLength: f.maxLength } : {}),
    ...(f.min !== undefined ? { minimum: f.min } : {}),
    ...(f.max !== undefined ? { maximum: f.max } : {}),
  };
}

function connectorFunction(t: Extract<AgentTool, { kind: 'connector' }>): ForgeFunction[] {
  const found = findOperation(t.operation);
  if (!found) return [];
  const { connector: c, operation: op } = found;
  const info = describeOperation(t.operation);
  const write = op.effect !== 'read';
  return [
    {
      name: slug(`api_${t.operation.replace('.', '__')}`),
      label: `${op.label} (${c.name})`,
      description: `${op.label} — ${c.name}${c.provider ? ` (${c.provider})` : ''}. ${op.description ?? ''}`.trim().slice(0, 1000),
      parameters: {
        type: 'object',
        properties: Object.fromEntries(Object.entries(op.input).map(([k, f]) => [k, fieldSchema(f)])),
        required: Object.entries(op.input)
          .filter(([, f]) => f.required)
          .map(([k]) => k),
        additionalProperties: false,
      },
      write,
      connector: { id: c.id, name: c.name },
      service: c.name,
      safeLinkHosts: c.safeLinkHosts,
      summary: (args) => `${op.label} sur « ${c.name} »${info?.userAuthorization ? ' avec votre compte' : ' avec le compte de la Forge'} : ${JSON.stringify(args).slice(0, 300)}`,
      // La passerelle relit le catalogue, valide les entrées, applique quotas et droits ; la déclaration est l'outil de la fiche.
      // Une modification d'un service externe part seulement après la confirmation de l'utilisateur (relue par la passerelle).
      execute: async (args, ctx) => {
        const r = await callOperation(t.operation, args, { userId: ctx.user.id, declared: [t.operation], ...(write && ctx.confirmed ? { write: 'confirmed' as const } : {}) });
        if (!r.file) return r.value;
        // Fichier (ADR-005) : l'agent reçoit sa description et son texte extrait par la Forge, jamais le fichier lui-même.
        const { text, truncated } = fileText(r.file, MAX_RESULT_CHARS - 2000);
        return {
          fichier: { nom: r.file.name, type: FILE_TYPES[r.file.ext].label, taille_octets: r.file.size },
          ...(text === null ? { texte: null, note: 'Texte non extractible par la Forge (PDF scanné ou document sans texte).' } : { texte: text, ...(truncated ? { note: 'Texte tronqué : fichier trop long.' } : {}) }),
          ...(r.value && typeof r.value === 'object' && Object.keys(r.value).length ? { autres_informations: r.value } : {}),
        };
      },
      /** Toujours confirmée, même si la fiche ne demande pas de confirmer les écritures dans les espaces. */
      alwaysConfirm: write,
    },
  ];
}

/**
 * Outil d'un serveur MCP : nom, libellé, description et schéma revus et nettoyés par l'administration (jamais ceux que
 * le serveur annonce au moment de l'appel). La Forge appelle le serveur ; son résultat revient au modèle comme DONNÉES.
 */
function mcpFunction(t: Extract<AgentTool, { kind: 'mcp' }>): ForgeFunction[] {
  const found = mcpToolInfo(t.tool);
  if (!found || !found.tool.enabled) return [];
  const { server: s, tool } = found;
  const write = tool.effect === 'write';
  return [
    {
      name: slug(`mcp_${s.id}__${tool.name}`),
      label: `${tool.label} (${s.name})`,
      description: `${tool.label} — serveur « ${s.name} ». ${tool.description}`.trim().slice(0, 1000),
      parameters: tool.schema,
      write,
      connector: s.auth.type === 'oauth' ? { id: `mcp:${s.id}`, name: s.name } : undefined,
      service: s.name,
      safeLinkHosts: s.safeLinkHosts,
      summary: (args) => `${tool.label} sur « ${s.name} »${s.auth.type === 'oauth' ? ' avec votre compte' : ' avec le compte de la Forge'} : ${JSON.stringify(args).slice(0, 300)}`,
      execute: (args, ctx) => callMcpTool(t.tool, args, { userId: ctx.user.id, agentId: ctx.agentId, conversationId: ctx.conversationId, confirmed: ctx.confirmed }),
      // Une modification d'un service externe est toujours confirmée, même si la fiche ne le demande pas.
      alwaysConfirm: write,
    },
  ];
}

function storeFunctions(t: Extract<AgentTool, { kind: 'store' }>): ForgeFunction[] {
  const found = toolStores(t.tool);
  const s = found?.stores.find((x) => x.id === t.store);
  if (!found || !s) return [];
  const app = found.tool.name;
  const base = slug(`espace_${t.store}_${t.tool.slice(0, 8)}`);
  const access = (user: User) => {
    const f = toolStores(t.tool);
    if (!f || !canView(f.tool, user)) throw new StoreError(`Application « ${app} » introuvable.`, 404, 'not_found');
    if (!isUsable(f.tool)) throw new StoreError(`L'application « ${app} » est indisponible.`, 423, 'unavailable');
    return storeAccess(f.tool, f.stores, t.store, user);
  };
  const where = `l'espace « ${s.label} » de l'application « ${app} »${s.scope === 'user' ? ' (vos données)' : ' (commun)'}`;
  const out: ForgeFunction[] = [];
  if (s.type === 'data') {
    out.push({
      name: `${base}_lire`,
      label: `Lire ${where}`,
      description: `Lit les éléments de ${where}. ${s.description ?? ''} Filtre facultatif par égalité de champs ; 200 éléments au plus.`,
      parameters: {
        type: 'object',
        properties: { where: { type: 'object', description: 'Champs à égalité (ex. {"ville": "Lyon"})' }, id: { type: 'string', description: 'Identifiant d\'un élément précis' } },
        additionalProperties: false,
      },
      write: false,
      summary: () => `Lecture de ${where}`,
      execute: async (args, ctx) => {
        const a = access(ctx.user);
        if (typeof args.id === 'string' && args.id) return getRecord(a, args.id);
        const w = args.where && typeof args.where === 'object' && !Array.isArray(args.where) ? (args.where as Record<string, string | number | boolean | null>) : undefined;
        const r = listRecords(a, { where: w, limit: 200 });
        return { total: r.total, items: r.items.map((x) => ({ id: x.id, ...(x.data as object) })) };
      },
    });
    if (t.access === 'read_write') {
      out.push({
        name: `${base}_enregistrer`,
        label: `Enregistrer dans ${where}`,
        description: `Crée ou remplace un élément de ${where}. Passe l'objet complet ; "id" désigne l'élément à remplacer.`,
        parameters: { type: 'object', properties: { id: { type: 'string' }, element: { type: 'object', description: 'Contenu de l\'élément' } }, required: ['element'], additionalProperties: false },
        write: true,
        summary: (args) => `Enregistrer ${args.id ? `l'élément « ${String(args.id)} »` : 'un nouvel élément'} dans ${where} : ${JSON.stringify(args.element ?? {}).slice(0, 300)}`,
        execute: async (args, ctx) => putRecord(access(ctx.user), ctx.user, typeof args.id === 'string' && args.id ? args.id : undefined, args.element ?? {}),
      });
      out.push({
        name: `${base}_supprimer`,
        label: `Supprimer dans ${where}`,
        description: `Supprime un élément de ${where}, par son identifiant.`,
        parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
        write: true,
        summary: (args) => `Supprimer l'élément « ${String(args.id)} » de ${where}`,
        execute: async (args, ctx) => ({ removed: removeRecord(access(ctx.user), ctx.user, String(args.id ?? '')) }),
      });
    }
  } else {
    out.push({
      name: `${base}_fichiers`,
      label: `Lister ${where}`,
      description: `Liste les fichiers de ${where}. ${s.description ?? ''}`,
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      write: false,
      summary: () => `Liste des fichiers de ${where}`,
      execute: async (_args, ctx) => listFiles(access(ctx.user)).map((f) => ({ name: f.name, size: f.size, updatedAt: f.updatedAt })),
    });
    out.push({
      name: `${base}_lire_fichier`,
      label: `Lire un fichier de ${where}`,
      description: `Lit le texte d'un fichier de ${where} (PDF, Word, PowerPoint, texte, CSV…).`,
      parameters: { type: 'object', properties: { nom: { type: 'string' } }, required: ['nom'], additionalProperties: false },
      write: false,
      summary: (args) => `Lecture de « ${String(args.nom)} » dans ${where}`,
      execute: async (args, ctx) => {
        const f = readFile(access(ctx.user), { name: String(args.nom ?? '') });
        if (!kindOf(f.name)) return { name: f.name, note: 'Format non lisible par la Forge.' };
        const t2 = extractText(f.data, f.name);
        return { name: f.name, text: t2?.text ?? '(image : non lue par la Forge)' };
      },
    });
    if (t.access === 'read_write')
      out.push({
        name: `${base}_deposer`,
        label: `Déposer un fichier dans ${where}`,
        description: `Dépose un fichier texte (CSV, Markdown, JSON, texte) dans ${where} ; un fichier de même nom est remplacé.`,
        parameters: { type: 'object', properties: { nom: { type: 'string' }, contenu: { type: 'string' } }, required: ['nom', 'contenu'], additionalProperties: false },
        write: true,
        summary: (args) => `Déposer « ${String(args.nom)} » (${String(args.contenu ?? '').length} caractères) dans ${where}`,
        execute: async (args, ctx) => {
          const f = writeFile(access(ctx.user), ctx.user, String(args.nom ?? ''), Buffer.from(String(args.contenu ?? ''), 'utf8'));
          return { name: f.name, size: f.size };
        },
      });
  }
  return out;
}

/** Fonctions offertes au modèle pour une fiche (noms uniques). */
export function forgeFunctions(tools: readonly AgentTool[]): ForgeFunction[] {
  const out: ForgeFunction[] = [];
  const names = new Set<string>();
  for (const t of tools)
    for (const f of t.kind === 'connector' ? connectorFunction(t) : t.kind === 'mcp' ? mcpFunction(t) : storeFunctions(t)) {
      if (names.has(f.name)) continue;
      names.add(f.name);
      out.push(f);
    }
  return out;
}

/** Message d'erreur d'un outil, présentable au modèle et à l'utilisateur. */
export function toolErrorMessage(e: unknown): string {
  if (e instanceof ConnectorError || e instanceof StoreError) return e.message;
  return `Échec de l'outil : ${(e as Error).message}`;
}
