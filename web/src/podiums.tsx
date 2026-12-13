/**
 * Podiums du tableau de bord : les usagers qui évitent le plus d'IA par leurs utilisations, et les concepteurs dont
 * les créations servent le plus. L'utilisateur en cours y est situé, avec un mot adapté à sa position et à sa progression.
 */
import type { Podium, PodiumEntry } from './api.ts';
import { formatCo2, formatUsd } from './components.tsx';
import { IconLeaf } from './icons.tsx';

type Kind = 'savers' | 'makers';

const plural = (n: number, s: string) => `${n} ${s}${n > 1 ? 's' : ''}`;
const nth = (n: number) => (n === 1 ? '1ᵉʳ' : `${n}ᵉ`);
const executions = (n: number) => plural(Math.round(n), 'exécution');
const scoreText = (kind: Kind, n: number) => (kind === 'savers' ? `${formatCo2(n)} CO2e` : executions(n));

/** Progression sur 30 jours, comparée aux 30 précédents. */
function progress(me: Podium['me']): string | null {
  if (me.recent <= 0) return null;
  if (me.previous <= 0) return 'Vous démarrez fort ces 30 derniers jours.';
  if (me.recent > me.previous) return `En progression : +${Math.round(((me.recent - me.previous) / me.previous) * 100)} % sur les 30 derniers jours.`;
  return null;
}

/** Message gradué : félicitations sur le podium ou tout près, encouragements en dessous (plus appuyés si l'écart est grand). */
function message(kind: Kind, p: Podium): { tone: 'bravo' | 'proche' | 'loin' | 'tres-loin'; text: string } {
  const me = p.me;
  const third = p.top[2] ?? p.top.at(-1);
  if (me.rank !== null && me.rank <= 3)
    return {
      tone: 'bravo',
      text:
        me.rank === 1
          ? kind === 'savers'
            ? 'Bravo, vous êtes en tête : personne n’évite autant d’IA que vous !'
            : 'Bravo, vos créations sont les plus utilisées de la Forge !'
          : `Félicitations, vous êtes sur le podium (${nth(me.rank)}) !`,
    };
  if (me.rank === null || me.score <= 0)
    return {
      tone: 'tres-loin',
      text:
        kind === 'savers'
          ? 'Pas encore classé : chaque outil ouvert ou workflow exécuté à la place d’une demande à l’IA vous fait entrer au classement.'
          : 'Pas encore classé : partagez un outil utile, vous entrerez au classement dès qu’un collègue l’utilisera.',
    };
  const target = third?.score ?? 0;
  const gap = Math.max(0, target - me.score);
  const ratio = target > 0 ? me.score / target : 1;
  const gapText = kind === 'savers' ? `${formatCo2(gap)} de CO2e` : executions(Math.max(1, Math.ceil(gap)));
  // Tout près : au moins les trois quarts du 3ᵉ, ou juste derrière lui avec au moins la moitié.
  if (ratio >= 0.75 || (me.rank === 4 && ratio >= 0.5))
    return { tone: 'proche', text: `Bravo, vous êtes ${nth(me.rank)}, tout près du podium : encore ${gapText} pour passer devant ${third?.name ?? 'le 3ᵉ'}.` };
  if (ratio >= 0.3)
    return {
      tone: 'loin',
      text:
        kind === 'savers'
          ? `Vous êtes ${nth(me.rank)} sur ${p.count}. Encore ${gapText} pour rejoindre le podium : réutilisez vos outils plutôt que de redemander à l’IA.`
          : `Vous êtes ${nth(me.rank)} sur ${p.count}. Encore ${gapText} pour rejoindre le podium : faites connaître vos outils à vos collègues.`,
    };
  return {
    tone: 'tres-loin',
    text:
      kind === 'savers'
        ? `Vous êtes ${nth(me.rank)} sur ${p.count}. Chaque utilisation compte : un outil réutilisé, c’est une demande à l’IA en moins.`
        : `Vous êtes ${nth(me.rank)} sur ${p.count}. Un outil partagé qui rend service peut vite grimper : pensez à le partager.`,
  };
}

function Step({ e, kind, me }: { e: PodiumEntry | undefined; kind: Kind; me: number | null }) {
  if (!e) return <div className="marche vide" />;
  return (
    <div className={`marche rang-${e.rank}${me !== null && e.rank === me ? ' moi' : ''}`}>
      <div className="nom">{e.name}{me !== null && e.rank === me ? ' (vous)' : ''}</div>
      <div className="valeur">{scoreText(kind, e.score)}</div>
      <div className="aide">
        {kind === 'savers'
          ? e.avoided && e.avoided.costUsd !== null
            ? `${formatUsd(e.avoided.costUsd)} économisés`
            : ''
          : `${plural(e.people ?? 0, 'personne')} servie${(e.people ?? 0) > 1 ? 's' : ''}`}
      </div>
      <div className="socle">{e.rank}</div>
    </div>
  );
}

function PodiumCard({ kind, p, title, subtitle }: { kind: Kind; p: Podium; title: string; subtitle: string }) {
  const m = message(kind, p);
  const up = progress(p.me);
  const [first, second, third] = p.top;
  return (
    <div className="carte podium">
      <h3 style={{ marginTop: 0 }}>{title}</h3>
      <p className="aide" style={{ marginTop: 0 }}>{subtitle}</p>
      {p.top.length === 0 ? (
        <p className="aide">Personne n’est encore classé.</p>
      ) : (
        <div className="marches">
          <Step e={second} kind={kind} me={p.me.rank} />
          <Step e={first} kind={kind} me={p.me.rank} />
          <Step e={third} kind={kind} me={p.me.rank} />
        </div>
      )}
      <div className={`ma-place ${m.tone}`}>
        <div>
          <strong>Vous :</strong> {p.me.rank !== null ? `${nth(p.me.rank)} sur ${p.count}` : 'non classé'} · {scoreText(kind, p.me.score)}
          {kind === 'savers' && p.me.entry?.avoided?.costUsd != null && ` · ${formatUsd(p.me.entry.avoided.costUsd)}`}
        </div>
        <div>{m.text}</div>
        {up && <div className="progression"><IconLeaf /> {up}</div>}
      </div>
    </div>
  );
}

export function Podiums({ podiums }: { podiums: { savers: Podium; makers: Podium & { meExecutions: number; meServesOthers: boolean } } }) {
  const mk = podiums.makers;
  // Concepteur non classé parce que ses créations ne servent qu'à lui : on le lui dit.
  const makers = !mk.meServesOthers && mk.meExecutions > 0 ? { ...mk, me: { ...mk.me, score: mk.meExecutions } } : mk;
  return (
    <div className="deux-colonnes podiums">
      <PodiumCard
        kind="savers"
        p={podiums.savers}
        title="Podium des économies"
        subtitle="IA évitée par les utilisations de chacun : outils ouverts (de n’importe qui) et workflows exécutés pour de vrai. Classement en CO2e évité."
      />
      <PodiumCard
        kind="makers"
        p={makers}
        title="Podium des concepteurs"
        subtitle="Exécutions cumulées des outils et workflows de chacun, parmi ceux dont les outils servent à d’autres collègues."
      />
    </div>
  );
}
