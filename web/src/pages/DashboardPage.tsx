import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, type UsageDashboard } from '../api.ts';
import { ErrorMsg, formatCo2, formatDate, formatTokens, formatUsd, Spinner, STATUS_LABEL } from '../components.tsx';
import { CardIcon, IconLeaf } from '../icons.tsx';
import { BudgetGauge, dateOnly, DailyBars, last30Days, periodLabel, Tile } from '../usage.tsx';

/** Tableau de bord personnel : budget, consommation de l'IA, outils, utilisations et économies. */
export function DashboardPage() {
  const [d, setD] = useState<UsageDashboard | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<UsageDashboard>('/api/me/usage').then(setD, (e) => setError(e.message));
  }, []);
  if (!d) return error ? <ErrorMsg error={error} /> : <Spinner text="Chargement…" />;

  const b = d.budget;
  const hasCost = d.daily.some((x) => x.costUsd !== null);
  const byDay = new Map(d.daily.map((x) => [x.day, x]));
  const runsByDay = new Map(d.runs.daily.map((x) => [x.day, x.n]));
  const days = last30Days();
  const tt = d.toolTotals;
  const savedPositive = tt.saved.tokens > 0;

  return (
    <div>
      <h1>Mon tableau de bord</h1>
      <p className="sous-titre">L'IA fabrique vos outils une fois ; ensuite, ils fonctionnent sans elle. Voici ce que cela représente.</p>

      {/* ------------------------------------------------ Économies */}
      <section className="carte bandeau-economie">
        <div>
          <div className="libelle"><IconLeaf /> IA évitée grâce à vos outils</div>
          <div className="montants">
            <div>
              <div className="montant positif">{tt.avoided.costUsd !== null ? formatUsd(tt.avoided.costUsd) : `${formatTokens(tt.avoided.tokens)} Tokens`}</div>
              <div className="unite">{tt.avoided.costUsd !== null ? 'économisés' : 'évités'}</div>
            </div>
            <div>
              <div className="montant positif">{formatCo2(tt.avoided.co2g)}</div>
              <div className="unite">de CO2e évités</div>
            </div>
          </div>
          <span className="mesure">{formatTokens(tt.avoided.tokens)} Tokens non consommés</span>
        </div>
        <div>
          <p style={{ marginTop: 0 }}>
            {tt.uses} utilisation{tt.uses > 1 ? 's' : ''} de vos {tt.count} outil{tt.count > 1 ? 's' : ''}, sans appel à l'IA. Les traiter une à une avec l'IA aurait
            demandé environ <strong>{formatTokens(tt.avoided.tokens)} Tokens</strong>.
          </p>
          <dl className="bilan-net">
            <div><dt>Investissement de fabrication</dt><dd>{formatTokens(tt.creation.tokens)} Tokens · {formatUsd(tt.creation.costUsd)}</dd></div>
            <div>
              <dt>Bilan net</dt>
              <dd className={savedPositive ? 'positif' : ''}>
                {tt.saved.costUsd !== null ? formatUsd(tt.saved.costUsd) : `${formatTokens(tt.saved.tokens)} Tokens`}
                {' · '}{tt.profitable}/{tt.count} outil{tt.count > 1 ? 's' : ''} rentabilisé{tt.profitable > 1 ? 's' : ''}
              </dd>
            </div>
          </dl>
          <p className="aide" style={{ marginBottom: 0 }}>Chaque nouvelle utilisation augmente l'économie : un outil est fabriqué une fois, puis réutilisé gratuitement.</p>
        </div>
      </section>

      {/* ------------------------------------------------ Budget et consommation */}
      <h2>Consommation de l'IA</h2>
      {b && b.maxBudget !== null && b.ratio !== null && (
        <div className={`carte budget ${b.level}`}>
          <div className="actions" style={{ marginTop: 0, justifyContent: 'space-between' }}>
            <strong>Budget {periodLabel(b.duration)} : {formatUsd(b.spend)} sur {formatUsd(b.maxBudget)} ({Math.round(b.ratio * 100)} %)</strong>
            {b.resetAt && <span className="aide">Renouvelé le {dateOnly(b.resetAt)}</span>}
          </div>
          <BudgetGauge budget={b} large />
          <div className="aide" style={{ marginTop: 6 }}>
            Alertes à 80 % et 90 %. Reste {formatUsd(Math.max(0, b.maxBudget - b.spend))}. Budget défini par l'administrateur sur votre clé d'accès.
          </div>
        </div>
      )}
      {b && b.maxBudget === null && <p className="aide">Aucun budget n'est fixé pour votre clé d'accès (dépense enregistrée par le service : {formatUsd(b.spend)}).</p>}
      <div className="tuiles">
        <Tile value={formatUsd(d.today.costUsd)} label="Aujourd'hui" detail={`${formatTokens(d.today.tokens)} Tokens · ${formatCo2(d.today.co2g)} CO2e`} />
        <Tile value={formatUsd(d.month.costUsd)} label="Ce mois-ci" detail={`${formatTokens(d.month.tokens)} Tokens · ${formatCo2(d.month.co2g)} CO2e`} />
        <Tile value={formatUsd(d.total.costUsd)} label="Depuis le début" detail={`${formatTokens(d.total.tokens)} Tokens · ${d.total.calls} appels`} />
        <Tile
          value={formatUsd(d.unpublished.costUsd)}
          label="Dont demandes non publiées"
          detail={`${formatTokens(d.unpublished.tokens)} Tokens (essais, abandons)`}
        />
      </div>
      <div className="deux-colonnes" style={{ marginTop: 16 }}>
        <div className="carte">
          <DailyBars
            title={hasCost ? 'Coût de l’IA par jour (30 jours)' : 'Tokens consommés par jour (30 jours)'}
            unit={hasCost ? 'dollars' : 'Tokens'}
            points={days.map((day) => {
              const x = byDay.get(day);
              const value = hasCost ? x?.costUsd ?? 0 : x?.tokens ?? 0;
              return { day, value, label: hasCost ? formatUsd(value) : `${formatTokens(value)} Tokens` };
            })}
          />
        </div>
        <div className="carte">
          <DailyBars
            title="Utilisations d’outils par jour (30 jours)"
            unit="utilisations"
            points={days.map((day) => {
              const n = runsByDay.get(day) ?? 0;
              return { day, value: n, label: `${n} utilisation${n > 1 ? 's' : ''}` };
            })}
          />
        </div>
      </div>

      {/* ------------------------------------------------ Mes outils */}
      <h2>Mes outils ({tt.count}, dont {tt.published} publiés)</h2>
      {d.tools.length === 0 ? (
        <div className="carte"><p>Vous n'avez pas encore d'outil. <Link to="/nouveau">Créez le premier</Link>.</p></div>
      ) : (
        <div className="carte tableau">
          <table>
            <thead>
              <tr>
                <th>Outil</th>
                <th className="nombre">Fabrication</th>
                <th className="nombre">Utilisations</th>
                <th className="nombre">IA évitée</th>
                <th className="nombre">Bilan net</th>
                <th className="nombre">CO2e évité</th>
              </tr>
            </thead>
            <tbody>
              {d.tools.map((t) => {
                const u = t.usage;
                return (
                  <tr key={t.id}>
                    <td>
                      <Link to={`/outils/${t.id}`} className="lien-outil"><CardIcon id={t.card_id} /> {t.name}</Link>
                      {t.status !== 'published' && <span className={`badge ${t.status}`}> {STATUS_LABEL[t.status]}</span>}
                    </td>
                    <td className="nombre">{formatTokens(u.creation.tokens)}<div className="aide">{formatUsd(u.creation.costUsd)}</div></td>
                    <td className="nombre">{u.uses}<div className="aide">{u.users} pers.</div></td>
                    <td className="nombre">{u.avoided ? <>{formatTokens(u.avoided.tokens)}<div className="aide">{formatUsd(u.avoided.costUsd)}</div></> : '–'}</td>
                    <td className={`nombre ${u.saved && u.saved.tokens > 0 ? 'positif' : ''}`}>
                      {u.saved ? <>{formatUsd(u.saved.costUsd)}<div className="aide">{u.saved.tokens > 0 ? 'rentabilisé' : `rentable à ${u.breakEvenUses} util.`}</div></> : '–'}
                    </td>
                    <td className="nombre">{u.avoided ? formatCo2(u.avoided.co2g) : '–'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* ------------------------------------------------ Mes utilisations */}
      <h2>Mes utilisations d'outils</h2>
      <div className="deux-colonnes">
        <div className="tuiles" style={{ alignContent: 'start' }}>
          <Tile value={d.runs.total} label="Utilisations (tous outils)" detail="Ouvertures, au plus une par outil et par heure" />
          <Tile
            value={d.runs.avoided.costUsd !== null ? formatUsd(d.runs.avoided.costUsd) : formatTokens(d.runs.avoided.tokens)}
            label="IA évitée par vos utilisations"
            detail={`${formatTokens(d.runs.avoided.tokens)} Tokens · ${formatCo2(d.runs.avoided.co2g)} CO2e`}
            tone="positif"
          />
        </div>
        <div className="carte">
          <h3 style={{ marginTop: 0 }}>Outils les plus utilisés</h3>
          {d.runs.tools.length === 0 ? (
            <p className="aide">Aucune utilisation pour l'instant.</p>
          ) : (
            <table>
              <tbody>
                {d.runs.tools.map((t) => (
                  <tr key={t.id}>
                    <td><Link to={`/outils/${t.id}`}>{t.name}</Link>{!t.mine && <div className="aide">par {t.owner}</div>}</td>
                    <td className="nombre">{t.uses}</td>
                    <td className="aide">{formatDate(t.last)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      <p className="aide note" style={{ marginTop: 24 }}>
        Méthode : les Tokens et le coût proviennent du service d'IA (LiteLLM) quand il les fournit, sinon ils sont estimés. Une utilisation d'outil
        représente l'équivalent d'une génération (× {d.settings.perUseFactor}). CO2e : {d.settings.co2InputGPer1k} g par millier de Tokens envoyés,{' '}
        {d.settings.co2OutputGPer1k} g par millier de Tokens produits — ordre de grandeur, réglable par l'administrateur.
      </p>
    </div>
  );
}
