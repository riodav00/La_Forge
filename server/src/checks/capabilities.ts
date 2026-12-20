/**
 * Contrôle des capacités (règle caps.declared, obligatoire pour le module web-app) :
 * - la déclaration embarquée est unique, valide, et ne demande que des capacités permises (skill + plateforme) ;
 * - le SDK embarqué est exactement celui de la plateforme (empreinte), et seulement si des capacités sont déclarées ;
 * - le code de l'outil n'appelle le SDK que directement (forge.files('id')…), sur des emplacements déclarés
 *   avec le bon mode d'accès : ni copie de `forge`, ni accès calculé, ni identifiant d'emplacement calculé.
 * C'est une défense en profondeur : l'hôte refuse de toute façon ce qui n'est pas déclaré côté serveur.
 */
import { extractCapabilities, forbiddenCapabilities, isEmpty, type CapabilityKind } from '../core/capabilities.ts';
import { connectorProblems } from '../core/connectors.ts';
import { sha256 } from '../core/dependencies.ts';
import type { ResolvedRule, RuleSet } from '../core/policy.ts';
import { acceptedSdkVersion, acceptedWatchVersion, SDK_MIN_VERSION } from '../core/sdk.ts';
import type { HtmlFacts } from './static.ts';
import type { CheckResult, Finding } from './types.ts';
import { agentBrief } from '../studio/lookup.ts';
import { one } from '../core/db.ts';

/** Règle par défaut, si la politique en base est antérieure à la règle (elle reste exécutée, bloquante). */
export const CAPS_RULE: ResolvedRule = {
  id: 'caps.declared',
  title: 'Accès déclarés et respectés (dossiers, réglages, connecteurs, messages, espaces de stockage)',
  description: 'Le code n\'utilise que les accès déclarés, par le SDK de la Forge, sans détour.',
  enabled: true,
  severity: 'blocking',
  userMessage: "L'outil utilisait un accès qu'il n'avait pas déclaré. Nous allons corriger.",
};

const SLOT_METHODS: Record<string, 'read' | 'write'> = { 'forge.files': 'read', 'forge.save': 'write' };
const OTHER_METHODS = new Set(['forge.ready', 'forge.slot', 'forge.solution.settings']);
const SETTINGS_METHODS = new Set(['forge.settings.get', 'forge.settings.set']);
const DIALOG_METHODS = new Set(['forge.notify', 'forge.confirm']);
/** Espaces de stockage : forge.data('id') (données), forge.store('id') (fichiers). */
const STORE_METHODS: Record<string, 'data' | 'files'> = { 'forge.data': 'data', 'forge.store': 'files' };

export function capabilityCheck(
  html: string,
  facts: HtmlFacts,
  rules: RuleSet,
  allowed: readonly CapabilityKind[] = [],
  allowedOps: readonly string[] = [],
): CheckResult[] {
  const policyRule = rules.get('caps.declared');
  // La règle est obligatoire : désactivée dans une politique, elle reste exécutée (comme les contrôles obligatoires du module).
  const rule: ResolvedRule = policyRule ? { ...policyRule, enabled: true, severity: 'blocking' } : CAPS_RULE;
  const findings: Finding[] = [];
  const embedded = extractCapabilities(html);
  const caps = embedded.capabilities;

  if (embedded.count > 1) findings.push({ message: 'Plusieurs déclarations de capacités dans le document' });
  if (embedded.error) findings.push({ message: embedded.error });
  const forbidden = forbiddenCapabilities(caps, allowed);
  if (forbidden) findings.push({ message: forbidden });
  if (caps.connectors.length) for (const message of connectorProblems(caps, allowedOps)) findings.push({ message });

  // Surveillance des erreurs : facultative (les outils plus anciens ne l'ont pas), mais jamais modifiée ni doublée.
  if (facts.watchScripts.length > 1) findings.push({ message: 'Surveillance des erreurs de la Forge présente plusieurs fois' });
  for (const w of facts.watchScripts)
    if (acceptedWatchVersion(sha256(w.content)) === null) findings.push({ message: 'Surveillance des erreurs de la Forge modifiée (empreinte différente)', location: w.line ? `ligne ${w.line}` : undefined });
  if (facts.sdkScripts.length > 1) findings.push({ message: 'SDK de la Forge présent plusieurs fois' });
  for (const s of facts.sdkScripts) {
    const version = acceptedSdkVersion(sha256(s.content));
    const location = s.line ? `ligne ${s.line}` : undefined;
    if (version === null) findings.push({ message: 'SDK de la Forge modifié (empreinte différente)', location });
    else {
      if (caps.connectors.length && version < SDK_MIN_VERSION.connectors)
        findings.push({ message: `SDK de la Forge version ${version} : les connecteurs demandent la version ${SDK_MIN_VERSION.connectors} ou plus (republier l'outil)`, location });
      if (caps.dialogs && version < SDK_MIN_VERSION.dialogs)
        findings.push({ message: `SDK de la Forge version ${version} : les messages demandent la version ${SDK_MIN_VERSION.dialogs} ou plus (republier l'outil)`, location });
      if (caps.agents?.length && version < SDK_MIN_VERSION.agents)
        findings.push({ message: `SDK de la Forge version ${version} : les agents demandent la version ${SDK_MIN_VERSION.agents} ou plus (republier l'outil)`, location });
      if (caps.workflows?.length && version < SDK_MIN_VERSION.workflows)
        findings.push({ message: `SDK de la Forge version ${version} : les workflows demandent la version ${SDK_MIN_VERSION.workflows} ou plus (republier l'outil)`, location });
      if (caps.stores?.length && version < SDK_MIN_VERSION.stores)
        findings.push({ message: `SDK de la Forge version ${version} : les espaces de stockage demandent la version ${SDK_MIN_VERSION.stores} ou plus (republier l'outil)`, location });
    }
  }
  for (const id of caps.workflows ?? []) {
    const w = one<{ name: string; archived_at: string | null }>('SELECT name, archived_at FROM workflows WHERE id = ?', [id]);
    if (!w) findings.push({ message: `Workflow « ${id} » inconnu` });
    else if (w.archived_at) findings.push({ message: `Workflow « ${w.name} » archivé` });
  }
  for (const id of caps.agents ?? []) {
    const a = agentBrief(id);
    if (!a) findings.push({ message: `Agent « ${id} » inconnu des agents IA` });
    else if (a.archived) findings.push({ message: `Agent « ${a.name} » archivé par son concepteur` });
  }
  const declared = !isEmpty(caps);
  if (declared && !facts.sdkScripts.length) findings.push({ message: 'Capacités déclarées sans le SDK de la Forge' });
  if (!declared && facts.sdkScripts.length) findings.push({ message: 'SDK de la Forge présent sans capacité déclarée' });

  // Sans SDK, un objet « forge » appartient à l'outil lui-même : seuls les appels au nom des méthodes du SDK sont relevés.
  const uses =
    declared || facts.sdkScripts.length
      ? facts.forgeUses
      : facts.forgeUses.filter(
          (u) => u.kind === 'call' && (u.path in SLOT_METHODS || u.path in STORE_METHODS || SETTINGS_METHODS.has(u.path) || DIALOG_METHODS.has(u.path) || u.path === 'forge.call' || u.path === 'forge.agent' || u.path === 'forge.workflow'),
        );
  for (const u of uses) {
    if (u.kind === 'indirect') {
      findings.push({
        message: `Usage indirect de forge (${u.path}) : appeler forge.files('…'), forge.save('…', …), forge.call('…', …), forge.settings, forge.data('…'), forge.store('…'), forge.confirm('…'), forge.notify('…'), forge.agent('…') ou forge.workflow('…') directement`,
        location: u.line,
      });
      continue;
    }
    const access = SLOT_METHODS[u.path];
    if (access) {
      if (typeof u.slot !== 'string') {
        findings.push({ message: `${u.path}() doit recevoir l'identifiant de l'emplacement écrit en toutes lettres`, location: u.line });
        continue;
      }
      const slot = caps.slots.find((s) => s.id === u.slot);
      if (!slot) findings.push({ message: `${u.path}('${u.slot}') : emplacement non déclaré dans le manifeste`, location: u.line });
      else if (slot.access !== access)
        findings.push({ message: `${u.path}('${u.slot}') : l'emplacement est déclaré en ${slot.access === 'read' ? 'lecture' : 'enregistrement'}`, location: u.line });
    } else if (u.path === 'forge.call') {
      if (typeof u.slot !== 'string') findings.push({ message: "forge.call() doit recevoir l'opération écrite en toutes lettres (ex. forge.call('connecteur.operation', {…}))", location: u.line });
      else if (!caps.connectors.includes(u.slot)) findings.push({ message: `forge.call('${u.slot}') : opération non déclarée dans le manifeste ("connectors")`, location: u.line });
    } else if (SETTINGS_METHODS.has(u.path)) {
      if (!caps.settings) findings.push({ message: `${u.path}() : réglages non déclarés dans le manifeste ("settings": true)`, location: u.line });
    } else if (u.path in STORE_METHODS) {
      const type = STORE_METHODS[u.path];
      if (typeof u.slot !== 'string') findings.push({ message: `${u.path}() doit recevoir l'identifiant de l'espace écrit en toutes lettres (ex. ${u.path}('clients'))`, location: u.line });
      else {
        const store = (caps.stores ?? []).find((s) => s.id === u.slot);
        if (!store) findings.push({ message: `${u.path}('${u.slot}') : espace de stockage non déclaré dans le manifeste ("stores")`, location: u.line });
        else if (store.type !== type)
          findings.push({ message: `${u.path}('${u.slot}') : l'espace est déclaré ${store.type === 'data' ? 'pour des données (forge.data)' : 'pour des fichiers (forge.store)'}`, location: u.line });
      }
    } else if (u.path === 'forge.agent') {
      if (typeof u.slot !== 'string') findings.push({ message: "forge.agent() doit recevoir l'identifiant de l'agent écrit en toutes lettres (ex. forge.agent('a1b2c3d4e5'))", location: u.line });
      else if (!(caps.agents ?? []).includes(u.slot)) findings.push({ message: `forge.agent('${u.slot}') : agent non déclaré dans le manifeste ("agents")`, location: u.line });
    } else if (u.path === 'forge.workflow') {
      if (typeof u.slot !== 'string') findings.push({ message: "forge.workflow() doit recevoir l'identifiant du workflow écrit en toutes lettres (ex. forge.workflow('a1b2c3d4e5'))", location: u.line });
      else if (!(caps.workflows ?? []).includes(u.slot)) findings.push({ message: `forge.workflow('${u.slot}') : workflow non déclaré dans le manifeste ("workflows")`, location: u.line });
    } else if (DIALOG_METHODS.has(u.path)) {
      if (!caps.dialogs) findings.push({ message: `${u.path}() : messages non déclarés dans le manifeste ("dialogs": true)`, location: u.line });
    } else if (!OTHER_METHODS.has(u.path)) {
      findings.push({ message: `${u.path} n'existe pas dans le SDK de la Forge`, location: u.line });
    }
  }

  return [
    {
      ruleId: rule.id,
      title: rule.title,
      category: 'static',
      severity: rule.severity,
      verdict: findings.length ? 'fail' : 'pass',
      findings: findings.slice(0, 25),
      userMessage: findings.length ? rule.userMessage : undefined,
    },
  ];
}

/**
 * Règle agent.capture (ADR-003, décision 6) : seconde ligne de défense du cloisonnement des conversations. La
 * conversation est dessinée par la Forge, hors du document de l'outil ; l'outil ne reçoit que ce que l'utilisateur lui
 * envoie. Ce contrôle refuse en plus qu'un outil qui intègre un agent puisse écrire dans un espace commun modifiable
 * par tous (où ce qu'il reçoit deviendrait lisible par d'autres). Motifs seulement : pas d'analyse de flux.
 */
const CAPTURE_RULE: ResolvedRule = {
  id: 'agent.capture',
  title: 'Conversations avec un agent non recopiées',
  description: 'Un outil qui intègre un agent ne peut pas écrire dans un espace commun modifiable par tous.',
  enabled: true,
  severity: 'blocking',
  userMessage: "L'outil risquait de conserver les échanges avec l'agent à la vue d'autres personnes. Nous allons corriger.",
};

export function agentCaptureCheck(html: string, facts: HtmlFacts, rules: RuleSet): CheckResult[] {
  // Politique enregistrée avant la règle : elle s'applique quand même, bloquante (règle propre au Studio).
  const rule: ResolvedRule = rules.get('agent.capture') ?? CAPTURE_RULE;
  if (!rule.enabled) return [];
  const caps = extractCapabilities(html).capabilities;
  if (!caps.agents?.length) return [];
  const findings: Finding[] = [];
  const open = (caps.stores ?? []).filter((s) => s.scope === 'shared' && s.edit === 'users');
  const written = new Set(
    facts.forgeUses.filter((u) => u.kind === 'call' && (u.path === 'forge.data' || u.path === 'forge.store') && typeof u.slot === 'string').map((u) => u.slot as string),
  );
  for (const s of open)
    if (written.has(s.id))
      findings.push({
        message: `L'outil intègre un agent et utilise l'espace commun « ${s.label} », modifiable par tous : ce qu'il reçoit de l'agent pourrait y être lu par d'autres. Rendre l'espace personnel (scope "user") ou réservé au concepteur (edit "owner").`,
      });
  return [
    {
      ruleId: rule.id,
      title: rule.title,
      category: 'static',
      severity: rule.severity,
      verdict: findings.length ? 'fail' : 'pass',
      findings,
      userMessage: findings.length ? rule.userMessage : undefined,
    },
  ];
}
