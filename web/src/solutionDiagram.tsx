import type { ComponentKind, Flow } from './api.ts';

/**
 * Schéma d'une solution (ADR-004, décision 24), dessiné par la Forge et jamais par l'IA : des cases (vous, chaque
 * composant, les sources et dossiers) sur une ligne, et des flèches en arc pour chaque échange décrit par l'IA
 * (« de qui, vers qui, quoi »). Les échanges vers la droite passent au-dessus, les retours en dessous.
 */

const KIND: Record<ComponentKind, string> = { app: 'Application', workflow: 'Workflow', agent: 'Agent IA' };

interface Node {
  id: string;
  title: string;
  sub: string;
  type: 'user' | ComponentKind | 'external';
}

const W = 150;
const H = 58;
const GAP = 70;

/** Coupe un libellé en lignes courtes (au plus deux). */
function lines(text: string, max: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const out: string[] = [];
  let cur = '';
  for (const w of words) {
    if ((cur + ' ' + w).trim().length > max && cur) {
      out.push(cur);
      cur = w;
    } else cur = (cur + ' ' + w).trim();
  }
  if (cur) out.push(cur);
  if (out.length > 2) return [out[0], `${out.slice(1).join(' ').slice(0, max - 1)}…`];
  return out;
}

/** Échanges par défaut d'une ancienne architecture, sans échanges structurés : vous utilisez chaque application. */
function defaultFlows(components: { kind: ComponentKind }[]): Flow[] {
  return components.flatMap((c, i) => (c.kind === 'app' ? [{ from: 'user', to: `c${i + 1}`, what: 'utilise' }] : []));
}

export function SolutionDiagram({ components, flows, compact }: { components: { kind: ComponentKind; name: string }[]; flows?: Flow[]; compact?: boolean }) {
  const edges = (flows?.length ? flows : defaultFlows(components)).filter((f) => f.from !== f.to);
  const nodes: Node[] = [];
  const add = (id: string) => {
    if (nodes.some((n) => n.id === id)) return;
    const m = /^c(\d+)$/.exec(id);
    if (id === 'user') nodes.push({ id, title: 'Vous', sub: 'qui utilisez la solution', type: 'user' });
    else if (m) {
      const c = components[Number(m[1]) - 1];
      if (c) nodes.push({ id, title: c.name, sub: KIND[c.kind], type: c.kind });
    } else nodes.push({ id, title: id, sub: 'source ou dossier', type: 'external' });
  };
  // Ordre de lecture : vous, puis les sources, puis les composants, puis le reste.
  if (edges.some((e) => e.from === 'user' || e.to === 'user')) add('user');
  edges.filter((e) => !/^c\d+$/.test(e.from) && e.from !== 'user').forEach((e) => add(e.from));
  // Composants dans l'ordre des échanges (qui sert qui), puis ceux qu'aucun échange ne relie.
  for (let grew = true; grew; ) {
    grew = false;
    for (const e of edges) {
      if (nodes.some((n) => n.id === e.from) && /^c\d+$/.test(e.to) && !nodes.some((n) => n.id === e.to)) {
        add(e.to);
        grew = true;
      }
    }
  }
  components.forEach((_, i) => add(`c${i + 1}`));
  edges.forEach((e) => {
    add(e.from);
    add(e.to);
  });
  const index = new Map(nodes.map((n, i) => [n.id, i]));
  const shown = edges.filter((e) => index.has(e.from) && index.has(e.to));

  const x = (i: number) => i * (W + GAP);
  const width = nodes.length * (W + GAP) - GAP;
  // Hauteur des arcs : selon la distance, décalés quand plusieurs relient les mêmes cases dans le même sens.
  const seen = new Map<string, number>();
  const arcs = shown.map((e) => {
    const a = index.get(e.from)!;
    const b = index.get(e.to)!;
    const key = `${Math.min(a, b)}-${Math.max(a, b)}-${a < b ? 'h' : 'b'}`;
    const k = seen.get(key) ?? 0;
    seen.set(key, k + 1);
    const span = Math.abs(a - b);
    const h = 34 + (span - 1) * 30 + k * 26;
    return { e, a, b, up: a < b, h };
  });
  const top = Math.max(40, ...arcs.filter((r) => r.up).map((r) => r.h / 2 + 22));
  const bottom = Math.max(compact ? 16 : 30, ...arcs.filter((r) => !r.up).map((r) => r.h / 2 + 22));
  const y = top;
  const total = top + H + bottom;

  return (
    <figure className={`schema-solution${compact ? ' compact' : ''}`}>
      <svg viewBox={`-6 0 ${width + 12} ${total}`} role="img" aria-label={`Schéma de la solution : ${shown.map((r) => `${nodes[index.get(r.from)!].title} vers ${nodes[index.get(r.to)!].title}${r.what ? ` (${r.what})` : ''}`).join(' ; ')}`}>
        <defs>
          <marker id="fleche-schema" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" className="pointe" />
          </marker>
        </defs>
        {arcs.map(({ e, a, b, up, h }, i) => {
          const x1 = x(a) + W / 2 + (up ? 12 : -12);
          const x2 = x(b) + W / 2 + (up ? -12 : 12);
          const y0 = up ? y : y + H;
          const cy = up ? y0 - h : y0 + h;
          const mx = (x1 + x2) / 2;
          const peak = up ? y0 - h / 2 : y0 + h / 2;
          return (
            <g key={i} className="echange">
              <path d={`M ${x1} ${y0} Q ${mx} ${cy} ${x2} ${y0}`} markerEnd="url(#fleche-schema)" />
              {e.what && (
                <text x={mx} y={up ? peak - 5 : peak + 13} textAnchor="middle">
                  {e.what.length > 32 ? `${e.what.slice(0, 31)}…` : e.what}
                </text>
              )}
            </g>
          );
        })}
        {nodes.map((n, i) => {
          const t = lines(n.title, 19);
          return (
            <g key={n.id} className={`case ${n.type}`} transform={`translate(${x(i)} ${y})`}>
              <rect width={W} height={H} rx={10} />
              {t.map((l, j) => (
                <text key={j} x={W / 2} y={(t.length > 1 ? 19 : 25) + j * 15} textAnchor="middle" className="titre">
                  {l}
                </text>
              ))}
              <text x={W / 2} y={H - 9} textAnchor="middle" className="sous">
                {n.sub}
              </text>
            </g>
          );
        })}
      </svg>
    </figure>
  );
}
