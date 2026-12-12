import { useEffect, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { api, type ToolSummary } from '../api.ts';
import { useApp } from '../App.tsx';
import { ErrorMsg, formatDate, formatTokens, formatUsd, Spinner, STATUS_LABEL, VISIBILITY_LABEL } from '../components.tsx';
import { CardIcon, IconLeaf, IconPlus, IconUpload } from '../icons.tsx';
import { DraftList } from '../activity.tsx';

const Chevron = () => (
  <svg className="ico chevron" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6" /></svg>
);

export function CatalogPage() {
  const { user, drafts, refreshDrafts } = useApp();
  const location = useLocation();
  const [scope, setScope] = useState<'mine' | 'shared' | 'all'>('mine');
  const [tools, setTools] = useState<ToolSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setTools(null);
    api<ToolSummary[]>(`/api/tools?scope=${scope}`).then(setTools, (e) => setError(e.message));
  }, [scope]);

  // Lien « /#brouillons » (en-tête, notifications) : défile jusqu'à la liste une fois chargée.
  const hasDrafts = !!drafts?.length;
  useEffect(() => {
    if (location.hash === '#brouillons' && hasDrafts) document.getElementById('brouillons')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, [location.hash, location.key, hasDrafts]);

  return (
    <div>
      <div className="actions" style={{ marginTop: 0, justifyContent: 'space-between' }}>
        <div>
          <h1>Catalogue d'outils</h1>
          <p className="sous-titre" style={{ margin: 0 }}>Les outils publiés fonctionnent sans connexion et sans intelligence artificielle.</p>
        </div>
        <div className="actions" style={{ marginTop: 0 }}>
          <Link className="btn secondaire" to="/importer"><IconUpload /> Importer un outil</Link>
          <Link className="btn" to="/nouveau"><IconPlus /> Créer un outil</Link>
        </div>
      </div>
      <div className="onglets" style={{ marginTop: 20 }}>
        <button className={scope === 'mine' ? 'actif' : ''} onClick={() => setScope('mine')}>Mes outils</button>
        <button className={scope === 'shared' ? 'actif' : ''} onClick={() => setScope('shared')}>Partagés avec moi</button>
        {user.role === 'admin' && <button className={scope === 'all' ? 'actif' : ''} onClick={() => setScope('all')}>Tous les outils</button>}
      </div>
      <ErrorMsg error={error} />
      {scope === 'mine' && drafts && drafts.length > 0 && <DraftList drafts={drafts} onChange={refreshDrafts} />}
      {scope === 'mine' && drafts && drafts.length > 0 && tools && tools.length > 0 && <h2>Outils publiés</h2>}
      {!tools ? (
        <Spinner text="Chargement…" />
      ) : tools.length === 0 ? (
        <div className="carte">
          {scope === 'mine' && drafts?.length ? (
            <p>Aucun outil publié pour le moment : reprenez un brouillon ci-dessus pour le terminer.</p>
          ) : scope === 'mine' ? (
            <p>
              Vous n'avez pas encore d'outil. <Link to="/nouveau">Créez le premier</Link> en quelques minutes, ou{' '}
              <Link to="/importer">importez un outil HTML existant</Link>.
            </p>
          ) : (
            <p>Aucun outil pour le moment.</p>
          )}
        </div>
      ) : (
        <div className="liste-outils">
          {tools.map((t) => (
            <Link key={t.id} to={`/outils/${t.id}`} className="carte ligne-outil">
              <CardIcon id={t.card_id} />
              <div style={{ flex: 1 }}>
                <div className="titre">
                  <strong>{t.name}</strong> <span className={`badge ${t.status}`}>{STATUS_LABEL[t.status]}</span>{' '}
                  <span className="badge">{VISIBILITY_LABEL[t.visibility]}</span>
                </div>
                <div className="desc">{t.description}</div>
                <div className="meta">
                  Version {t.current_version} · {t.owner} · mis à jour le {formatDate(t.updated_at)}
                </div>
                {t.usage && t.usage.tokens > 0 && (
                  <div className="meta cout-outil">
                    Fabrication : {t.usage.estimated ? '≈ ' : ''}{formatTokens(t.usage.tokens)} Tokens · {formatUsd(t.usage.costUsd)}
                    {' · '}{t.usage.uses} utilisation{t.usage.uses > 1 ? 's' : ''} sans IA
                    {t.usage.saved && t.usage.saved.tokens > 0 && (
                      <span className="economise"> · <IconLeaf /> {t.usage.saved.costUsd !== null ? formatUsd(t.usage.saved.costUsd) : `${formatTokens(t.usage.saved.tokens)} Tokens`} économisés</span>
                    )}
                  </div>
                )}
                {t.status === 'quarantined' && <div className="message erreur" style={{ margin: '6px 0 0' }}>{t.status_reason}</div>}
              </div>
              <Chevron />
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
