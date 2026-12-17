/**
 * Catalogue : outils que leurs concepteurs y ont publiés. Chacun peut lire la fiche et la documentation, essayer l'outil,
 * et s'y abonner pour le retrouver dans « Mes outils ». Un administrateur peut retirer un outil du catalogue.
 */
import { useEffect, useMemo, useState } from 'react';
import { api, type Card, type ToolSummary } from '../api.ts';
import { useApp } from '../App.tsx';
import { ErrorMsg, formatDate, Spinner } from '../components.tsx';
import { ToolDocPanel } from '../documentation.tsx';
import { CardIcon, IconBook, IconCheck, IconPlay, IconPlus } from '../icons.tsx';
import { ToolViewer } from '../viewer.tsx';

const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

export function StorePage() {
  const { user } = useApp();
  const [tools, setTools] = useState<ToolSummary[] | null>(null);
  const [cards, setCards] = useState<Card[]>([]);
  const [query, setQuery] = useState('');
  const [type, setType] = useState<string | null>(null);
  const [doc, setDoc] = useState<string | null>(null);
  // Essai dans la visionneuse : le catalogue reste à l'écran (filtres, défilement).
  const [trying, setTrying] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  const load = () => api<ToolSummary[]>('/api/tools?scope=catalog').then(setTools, (e) => setError(e.message));
  useEffect(() => {
    load();
    api<Card[]>('/api/cards').then(setCards, () => setCards([]));
  }, []);

  const types = useMemo(() => {
    const ids = new Set((tools ?? []).map((t) => t.card_id));
    return cards.filter((c) => ids.has(c.id));
  }, [tools, cards]);
  const shown = (tools ?? []).filter((t) => (!type || t.card_id === type) && (!query.trim() || fold(`${t.name} ${t.description} ${t.owner}`).includes(fold(query.trim()))));

  const act = async (t: ToolSummary, fn: () => Promise<unknown>, message: string) => {
    setError(null);
    try {
      await fn();
      setInfo(message);
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const toggle = (t: ToolSummary) =>
    t.subscribed
      ? act(t, () => api(`/api/tools/${t.id}/subscription`, { method: 'DELETE' }), `Vous n'êtes plus abonné à « ${t.name} ».`)
      : act(t, () => api(`/api/tools/${t.id}/subscription`, { method: 'POST' }), `« ${t.name} » est maintenant dans « Mes outils » (Mes abonnements).`);
  const withdraw = (t: ToolSummary) => {
    if (confirm(`Retirer « ${t.name} » du catalogue ? L'outil repasse en privé : ses abonnés n'y auront plus accès.`))
      act(t, () => api(`/api/tools/${t.id}`, { method: 'PATCH', body: { visibility: 'private' } }), `« ${t.name} » a été retiré du catalogue.`);
  };

  return (
    <div>
      <h1>Catalogue</h1>
      <p className="sous-titre">
        Les outils que leurs concepteurs ont choisi de partager. Lisez la fiche et la documentation, essayez l'outil, puis abonnez-vous pour le retrouver dans
        « Mes outils ».
      </p>
      <div className="filtres-catalogue">
        <input type="search" className="recherche-catalogue" placeholder="Rechercher un outil, un concepteur…" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Rechercher" />
        {types.length > 1 && (
          <div className="puces" role="group" aria-label="Type d'outil">
            <button type="button" className={`puce${!type ? ' choisie' : ''}`} onClick={() => setType(null)}>Tous</button>
            {types.map((c) => (
              <button key={c.id} type="button" className={`puce${type === c.id ? ' choisie' : ''}`} onClick={() => setType(type === c.id ? null : c.id)}>{c.title}</button>
            ))}
          </div>
        )}
      </div>
      <ErrorMsg error={error} />
      {info && <div className="message ok">{info}</div>}
      {!tools ? (
        <Spinner text="Chargement…" />
      ) : shown.length === 0 ? (
        <div className="carte">
          <p>{tools.length ? 'Aucun outil ne correspond à votre recherche.' : "Le catalogue est vide pour l'instant : publiez un outil en choisissant « Publier au catalogue »."}</p>
        </div>
      ) : (
        <div className="liste-outils">
          {shown.map((t) => (
            <div key={t.id} className="carte fiche-catalogue">
              <div className="ligne-outil" style={{ padding: 0, border: 0, boxShadow: 'none' }}>
                <CardIcon id={t.card_id} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="titre">
                    <strong>{t.name}</strong>
                    {t.mine && <span className="badge">Votre outil</span>}
                    {t.subscribed && <span className="badge published"><IconCheck /> Abonné</span>}
                  </div>
                  {t.description && <div className="desc">{t.description}</div>}
                  <div className="meta">
                    {cards.find((c) => c.id === t.card_id)?.title ?? 'Outil'} · par {t.owner} · version {t.current_version} du {formatDate(t.updated_at)} · {t.subscribers ?? 0} abonné
                    {(t.subscribers ?? 0) > 1 ? 's' : ''}
                  </div>
                </div>
              </div>
              <div className="actions">
                <button className="btn secondaire petit" onClick={() => setTrying(t.id)}><IconPlay /> Essayer</button>
                <button className={`btn secondaire petit${doc === t.id ? ' actif' : ''}`} onClick={() => setDoc(doc === t.id ? null : t.id)}>
                  <IconBook /> {t.hasDoc ? 'Documentation' : 'Documentation (non rédigée)'}
                </button>
                {!t.mine &&
                  (t.subscribed ? (
                    <button className="btn secondaire petit" onClick={() => toggle(t)}>Se désabonner</button>
                  ) : (
                    <button className="btn petit" onClick={() => toggle(t)}><IconPlus /> S'abonner</button>
                  ))}
                {user.role === 'admin' && !t.mine && (
                  <button className="btn lien" onClick={() => withdraw(t)} title="Réservé aux administrateurs">Retirer du catalogue</button>
                )}
              </div>
              {doc === t.id && (
                <div className="doc-catalogue">
                  <ToolDocPanel toolId={t.id} toolName={t.name} version={t.current_version} />
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      {(() => {
        const t = tools?.find((x) => x.id === trying);
        if (!t) return null;
        return (
          <ToolViewer
            toolId={t.id}
            name={t.name}
            version={t.current_version}
            pageUrl={`/outils/${t.id}`}
            actions={
              !t.mine &&
              (t.subscribed ? (
                <span className="aide abonne"><IconCheck /> Abonné</span>
              ) : (
                <button className="btn petit" onClick={() => toggle(t)}><IconPlus /> S'abonner</button>
              ))
            }
            onClose={() => setTrying(null)}
          />
        );
      })()}
    </div>
  );
}
