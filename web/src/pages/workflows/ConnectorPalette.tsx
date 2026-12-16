import { useMemo, useState } from 'react';
import { IconChevronRight } from '../../icons.tsx';
import type { CatalogOperation } from './model.ts';

/** Minuscules sans accents : « Société » se trouve en tapant « societe ». */
const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** Nom affiché d'un connecteur : « Google · Gmail », ou le nom seul quand le fournisseur le répète. */
export function connectorTitle(o: Pick<CatalogOperation, 'provider' | 'connector'>): string {
  const p = o.provider.trim();
  return p && !fold(o.connector).includes(fold(p)) ? `${p} · ${o.connector}` : o.connector;
}

interface Group {
  id: string;
  provider: string;
  name: string;
  serviceTypes: string[];
  ops: CatalogOperation[];
}

/**
 * Opérations des connecteurs groupées par connecteur (fournisseur puis nom), chaque groupe se déplie.
 * La recherche porte sur le fournisseur, le nom, les types de service et le libellé des opérations :
 * chaque mot tapé doit s'y retrouver. Un groupe qui correspond par lui-même montre toutes ses opérations.
 */
export function ConnectorPalette({ operations, onPick }: { operations: CatalogOperation[]; onPick: (ref: string) => void }) {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<Set<string>>(new Set());
  /** Groupes repliés à la main pendant une recherche (oubliés quand la recherche change). */
  const [folded, setFolded] = useState<Set<string>>(new Set());

  const groups = useMemo(() => {
    const m = new Map<string, Group>();
    for (const o of operations) {
      const g = m.get(o.connectorId) ?? { id: o.connectorId, provider: o.provider, name: o.connector, serviceTypes: o.serviceTypes ?? [], ops: [] };
      g.ops.push(o);
      m.set(o.connectorId, g);
    }
    return [...m.values()].sort((a, b) => fold(a.provider || a.name).localeCompare(fold(b.provider || b.name)) || fold(a.name).localeCompare(fold(b.name)));
  }, [operations]);

  const words = fold(query).split(/\s+/).filter(Boolean);
  const shown = groups
    .map((g) => {
      if (!words.length) return { g, ops: g.ops };
      const own = fold([g.provider, g.name, ...g.serviceTypes].join(' '));
      const ops = g.ops.filter((o) => {
        const text = `${own} ${fold(o.label)}`;
        return words.every((w) => text.includes(w));
      });
      return { g, ops };
    })
    .filter((x) => x.ops.length);

  const toggle = (id: string) =>
    (words.length ? setFolded : setOpen)((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });

  return (
    <div className="sous-briques palette-connecteurs">
      <input
        type="search"
        className="recherche-connecteur"
        placeholder="Fournisseur ou service (ex. Mail)"
        aria-label="Chercher un connecteur"
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setFolded(new Set());
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            setQuery('');
            setFolded(new Set());
          }
        }}
      />
      {!shown.length && <div className="aide">Aucun connecteur ne correspond à « {query} ».</div>}
      {shown.map(({ g, ops }) => {
        // Une recherche déplie les groupes trouvés ; sinon chacun se déplie à la demande.
        const expanded = words.length ? !folded.has(g.id) : open.has(g.id);
        const unavailable = g.ops.every((o) => !o.available);
        const title = connectorTitle({ provider: g.provider, connector: g.name });
        return (
          <div key={g.id} className={`groupe-connecteur${expanded ? ' ouvert' : ''}`}>
            <button
              type="button"
              className="entete-connecteur"
              aria-expanded={expanded}
              title={unavailable ? g.ops[0].reason ?? 'Indisponible' : g.serviceTypes.join(', ')}
              onClick={() => toggle(g.id)}
            >
              <IconChevronRight />
              <span className="nom">{title}</span>
              <span className="aide">{words.length && ops.length !== g.ops.length ? `${ops.length}/${g.ops.length}` : g.ops.length}</span>
            </button>
            {expanded && (
              <div className="operations-connecteur">
                {unavailable && <div className="aide">{g.ops[0].reason ?? 'Indisponible'}</div>}
                {ops.map((o) => (
                  <button key={o.ref} type="button" className="brique petite" disabled={!o.available} title={o.available ? o.description : o.reason ?? ''} onClick={() => onPick(o.ref)}>
                    {o.label}
                  </button>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
