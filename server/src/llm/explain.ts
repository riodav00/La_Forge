/**
 * Erreurs du service d'IA traduites pour l'utilisateur : on reconnaît la cause (demande trop longue, quota,
 * modèle indisponible, filtre de contenu…) pour dire ce qu'il faut faire, et surtout s'il est utile de réessayer.
 */
import { LlmBudgetError, LlmConfigError, LlmContextError, LlmError } from './types.ts';

export type LlmErrorKind = 'config' | 'context' | 'budget' | 'rate' | 'content' | 'model' | 'unavailable' | 'exhausted' | 'length' | 'other';

export interface LlmErrorInfo {
  kind: LlmErrorKind;
  /** Réessayer à l'identique a une chance d'aboutir. */
  retry: boolean;
  /** Message du fournisseur, débarrassé de son enveloppe technique. */
  detail: string;
  tokens?: number;
  limit?: number;
  /** Budget épuisé : dépense, plafond, période et renouvellement, quand on les connaît. */
  budget?: LlmBudgetError['budget'];
}

const num = (s: string) => Number(s.replace(/[\s,.  ]/g, ''));

/** Message le plus précis contenu dans une réponse d'erreur (souvent du JSON imbriqué et échappé). */
export function providerDetail(raw: string): string {
  let text = raw;
  for (let i = 0; i < 3 && text.includes('\\"'); i++) text = text.replace(/\\\\/g, '\\').replace(/\\"/g, '"');
  const messages = [...text.matchAll(/"message"\s*:\s*"([^"]{3,400})"/g)].map((m) => m[1].trim());
  const best = messages.at(-1) ?? text.replace(/^(LLM|Gemini|LiteLLM) HTTP \d+\s*:\s*/, '');
  return best.replace(/\\n/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240);
}

function tokenCounts(text: string): { tokens?: number; limit?: number } {
  const patterns: [RegExp, number, number][] = [
    [/(\d[\d,. ]*\d)\s*tokens?\s*>\s*(\d[\d,. ]*\d)/i, 1, 2], // Anthropic : "1784988 tokens > 1000000 maximum"
    [/maximum context length is (\d[\d,. ]*\d) tokens[^\d]+(\d[\d,. ]*\d) tokens/i, 2, 1], // OpenAI
    [/input token count \(?(\d[\d,. ]*\d)\)? exceeds the maximum number of tokens allowed \(?(\d[\d,. ]*\d)/i, 1, 2], // Gemini
  ];
  for (const [re, t, l] of patterns) {
    const m = text.match(re);
    if (m) return { tokens: num(m[t]), limit: num(m[l]) };
  }
  return {};
}

export function classifyLlmError(e: unknown): LlmErrorInfo {
  const raw = e instanceof Error ? e.message : String(e);
  const detail = providerDetail(raw);
  const status = Number(raw.match(/HTTP (\d{3})/)?.[1] ?? 0);
  if (e instanceof LlmContextError) return { kind: 'context', retry: false, detail, tokens: e.tokens, limit: e.limit };
  if (e instanceof LlmBudgetError) return { kind: 'budget', retry: false, detail, budget: e.budget };
  if (e instanceof LlmConfigError) return { kind: 'config', retry: false, detail: raw };
  if (/context.?window|context.?length|prompt is too long|too many tokens|maximum context|exceeds the maximum number of tokens|input is too long|request (entity )?too large/i.test(raw) || status === 413)
    return { kind: 'context', retry: false, detail, ...tokenCounts(raw) };
  if (/coupée à la longueur maximale/i.test(raw)) return { kind: 'length', retry: false, detail };
  if (/épuisé la longueur de réponse autorisée/i.test(raw)) return { kind: 'exhausted', retry: false, detail };
  if (/budget|quota|insufficient.?(funds|credit)|billing|credit balance/i.test(raw)) return { kind: 'budget', retry: false, detail };
  if (status === 429 || /rate.?limit|too many requests|overloaded|capacity/i.test(raw)) return { kind: 'rate', retry: true, detail };
  if (/content.?(policy|filter|management)|safety|blocked|harm/i.test(raw)) return { kind: 'content', retry: false, detail };
  if (/model.{0,40}(not found|does not exist|not allowed|not supported|unknown)|invalid model|no healthy deployments|model_not_found/i.test(raw))
    return { kind: 'model', retry: false, detail };
  if (status >= 500 || /timeout|timed out|aborted|injoignable|fetch failed|ECONN|ENOTFOUND|socket|réponse vide/i.test(raw) || (e instanceof LlmError && e.retryable))
    return { kind: 'unavailable', retry: true, detail };
  return { kind: 'other', retry: false, detail };
}

/** Ce qui est envoyé au modèle, pour expliquer un dépassement de capacité. */
export type LlmSituation = 'request' | 'files' | 'import' | 'conversation';

const fr = (n: number) => n.toLocaleString('fr-FR');
/** « d'analyser », « de fabriquer » (élision devant une voyelle). */
const de = (action: string) => (/^[aeiouyhéèêàâîôû]/i.test(action) ? `d'${action}` : `de ${action}`);

const CONTEXT_ADVICE: Record<LlmSituation, string> = {
  import:
    "Votre fichier est trop volumineux pour être analysé et corrigé par ce modèle : inutile de relancer. Allégez-le (bibliothèques recopiées, données ou images intégrées…), ou choisissez dans vos préférences un modèle qui accepte des contenus plus longs.",
  files:
    "Vos fichiers d'exemple sont trop volumineux : inutile de relancer. Joignez des extraits plus courts (quelques centaines de lignes suffisent), ou choisissez dans vos préférences un modèle qui accepte des contenus plus longs.",
  conversation:
    "Le code de l'outil et la conversation sont devenus trop longs pour ce modèle : inutile de relancer. Publiez cette version puis demandez la suite dans une nouvelle version, ou choisissez dans vos préférences un modèle qui accepte des contenus plus longs.",
  request: "Inutile de relancer : raccourcissez votre demande, ou choisissez dans vos préférences un modèle qui accepte des contenus plus longs.",
};

const usd = (n: number) => `${n.toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} $`;
const frDate = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Paris' });
};

/** « 24h » → « par jour », « 30d » → « sur 30 jours »… */
export function budgetPeriod(duration: string | null | undefined): string {
  const m = duration?.match(/^(\d+)\s*(s|m|h|d|w|mo)$/);
  if (!m) return '';
  const n = Number(m[1]);
  if ((m[2] === 'h' && n === 24) || (m[2] === 'd' && n === 1)) return 'par jour';
  if ((m[2] === 'd' && n === 7) || (m[2] === 'w' && n === 1)) return 'par semaine';
  if (m[2] === 'mo' && n === 1) return 'par mois';
  const unit: Record<string, string> = { s: 'secondes', m: 'minutes', h: 'heures', d: 'jours', w: 'semaines', mo: 'mois' };
  return `sur ${n} ${unit[m[2]]}`;
}

/** « votre budget d'IA est épuisé (20,10 $ dépensés sur 20,00 $ sur 30 jours). » */
export function budgetSentence(b: LlmBudgetError['budget'] = {}): string {
  const period = budgetPeriod(b.duration);
  const amounts = b.spend !== undefined && b.maxBudget !== undefined ? `${usd(b.spend)} dépensés sur ${usd(b.maxBudget)}${period ? ` ${period}` : ''}` : period ? `budget ${period}` : '';
  return `votre budget d'IA est épuisé${amounts ? ` (${amounts})` : ''}.`;
}

/** Message affiché dans la conversation. `action` : ce que la Forge essayait de faire (« analyser votre demande »…). */
export function llmUserMessage(e: unknown, action: string, situation: LlmSituation = 'request'): string {
  const info = classifyLlmError(e);
  switch (info.kind) {
    case 'config':
      return info.detail;
    case 'context': {
      const size = info.tokens && info.limit ? ` (environ ${fr(info.tokens)} tokens, pour une limite de ${fr(info.limit)})` : '';
      return `Impossible ${de(action)} : le contenu à transmettre dépasse la capacité du modèle d'IA choisi${size}. ${CONTEXT_ADVICE[situation]}`;
    }
    case 'budget':
      return `Impossible ${de(action)} : ${budgetSentence(info.budget)} Inutile de relancer avant ${info.budget?.resetAt ? `le ${frDate(info.budget.resetAt)}` : 'son renouvellement'} ; vos outils déjà publiés restent utilisables, ils n'ont pas besoin de l'IA. Pour continuer dès maintenant, demandez à un administrateur de relever votre budget.`;
    case 'rate':
      return `Impossible ${de(action)} pour l'instant : le service d'IA reçoit trop de demandes. Relancez dans une ou deux minutes.`;
    case 'content':
      return `Le modèle d'IA a refusé ${de(action)} (filtre de contenu du fournisseur). Reformulez votre demande ; inutile de relancer à l'identique.`;
    case 'model':
      return `Impossible ${de(action)} : le modèle d'IA choisi n'est pas disponible actuellement. Choisissez-en un autre dans vos préférences, ou relancez plus tard.`;
    case 'unavailable':
      return `Impossible ${de(action)} : le service d'IA est momentanément indisponible. Relancez dans quelques minutes.`;
    case 'length':
      return `Impossible ${de(action)} : la réponse de l'IA a atteint la longueur maximale autorisée avant la fin de l'outil (réflexion comprise). Inutile de relancer à l'identique : demandez à un administrateur d'augmenter la « Longueur maximale d'une réponse » (Service IA), ou gardez moins de fonctions.`;
    case 'exhausted':
      return `Impossible ${de(action)} : le modèle d'IA a utilisé toute la longueur de réponse autorisée à réfléchir, sans écrire de résultat, même en lui demandant de réfléchir moins. Inutile de relancer à l'identique : choisissez un autre modèle dans vos préférences, ou demandez à un administrateur d'augmenter la « Longueur maximale d'une réponse ».`;
    default:
      return `Impossible ${de(action)} : le service d'IA a refusé la demande (« ${info.detail} »). Si le problème persiste, contactez un administrateur.`;
  }
}
