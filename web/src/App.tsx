import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { NavLink, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { api, BUILD_CHANGED, setAdvancedHeader, type BudgetView, type DraftSummary, type User } from './api.ts';
import { LoginPage } from './pages/LoginPage.tsx';
import { CatalogPage } from './pages/CatalogPage.tsx';
import { StorePage } from './pages/StorePage.tsx';
import { NewToolPage } from './pages/NewToolPage.tsx';
import { SolutionPage } from './pages/SolutionPage.tsx';
import { OwnerBanner, PilotBanner } from './pilotBanner.tsx';
import { TriagePage } from './pages/TriagePage.tsx';
import { ImportToolPage } from './pages/ImportToolPage.tsx';
import { SessionPage } from './pages/SessionPage.tsx';
import { ToolPage } from './pages/ToolPage.tsx';
import { PreferencesPage } from './pages/PreferencesPage.tsx';
import { AdminPage } from './pages/admin/AdminPage.tsx';
import { DashboardPage } from './pages/DashboardPage.tsx';
import { WorkflowEditor } from './pages/workflows/WorkflowEditor.tsx';
import { StudioPage } from './pages/StudioPage.tsx';
import { BudgetAlert, BudgetChip, SavingsChip } from './usage.tsx';
import { ActivityChip, Toasts, useDrafts } from './activity.tsx';
import { applySkin } from './skin.ts';
import { IconChevronDown, IconUser, IconGauge, IconGrid, IconStore, IconLogOut, IconPlus, IconSettings, IconShield, Logo } from './icons.tsx';

interface Ctx {
  user: User;
  advanced: boolean;
  /** Brouillons (demandes non publiées), relus régulièrement. */
  drafts: DraftSummary[] | null;
  refreshDrafts: () => void;
}
const AppContext = createContext<Ctx>(null as unknown as Ctx);
export const useApp = () => useContext(AppContext);

function readAdvanced(): boolean {
  try {
    return localStorage.getItem('forge.avance') === '1';
  } catch {
    return false;
  }
}

export function App() {
  const [user, setUser] = useState<User | null | undefined>(undefined);
  const [advanced, setAdvanced] = useState(readAdvanced);
  const navigate = useNavigate();
  const location = useLocation();

  useEffect(() => {
    api<{ user: User | null; skin?: string }>('/api/auth/me').then(
      (r) => {
        if (r.user) applySkin(r.skin);
        setUser(r.user);
      },
      () => setUser(null),
    );
  }, []);

  // Budget et consommation : relus à chaque changement de page et toutes les minutes (cache de 30 s côté serveur).
  const [budget, setBudget] = useState<BudgetView | null>(null);
  useEffect(() => {
    if (!user) return;
    const load = () => api<BudgetView>('/api/me/budget').then(setBudget, () => undefined);
    load();
    const t = setInterval(load, 60_000);
    return () => clearInterval(t);
  }, [user, location.pathname]);

  const { drafts, flows, refresh: refreshDrafts, toasts, dismiss } = useDrafts(!!user, location.pathname, (href) => navigate(href));

  // Interface mise à jour sur le serveur pendant que cet onglet était ouvert : proposer de recharger.
  const [outdated, setOutdated] = useState(false);
  useEffect(() => {
    const on = () => setOutdated(true);
    window.addEventListener(BUILD_CHANGED, on);
    return () => window.removeEventListener(BUILD_CHANGED, on);
  }, []);

  useEffect(() => {
    setAdvancedHeader(advanced);
    try {
      localStorage.setItem('forge.avance', advanced ? '1' : '0');
    } catch {
      /* stockage indisponible : préférence non conservée */
    }
  }, [advanced]);

  if (user === undefined) return null;
  if (!user) return <LoginPage onLogin={setUser} />;

  const logout = async () => {
    await api('/api/auth/logout', { method: 'POST' });
    setUser(null);
    navigate('/');
  };

  return (
    <AppContext.Provider value={{ user, advanced, drafts, refreshDrafts: () => void refreshDrafts() }}>
      <header className="entete">
        <a className="logo" href="/"><Logo /> La Forge</a>
        <nav>
          <NavLink to="/" end><IconGrid /> Mes outils</NavLink>
          <NavLink to="/catalogue"><IconStore /> Catalogue</NavLink>
          <NavLink to="/nouveau"><IconPlus /> Créer un outil</NavLink>
          <NavLink to="/tableau-de-bord"><IconGauge /> Tableau de bord</NavLink>
          {user.role === 'admin' && <NavLink to="/admin"><IconShield /> Administration</NavLink>}
        </nav>
        <div className="droite">
          <ActivityChip drafts={drafts} flows={flows} />
          <BudgetChip view={budget} />
          <SavingsChip view={budget} />
          <label className="interrupteur" title="Affiche le code et le détail des contrôles">
            <input type="checkbox" checked={advanced} onChange={(e) => setAdvanced(e.target.checked)} /> Mode avancé
          </label>
          <UserMenu name={user.display_name} onLogout={logout} />
        </div>
      </header>
      {outdated && (
        <div className="alerte-version" role="status">
          <span>Une nouvelle version de la Forge a été installée. Rechargez la page pour en profiter (votre travail en cours est conservé).</span>
          <button className="btn petit" onClick={() => window.location.reload()}>Recharger</button>
        </div>
      )}
      <BudgetAlert view={budget} />
      <main className={location.pathname.startsWith('/outils/') || location.pathname.startsWith('/workflows/') || (location.pathname.startsWith('/studio/') && !location.pathname.startsWith('/studio/assistant/')) ? 'page pleine' : 'page'}>
        <Routes>
          <Route path="/" element={<CatalogPage />} />
          <Route path="/catalogue" element={<StorePage />} />
          <Route path="/nouveau" element={<NewToolPage />} />
          <Route path="/nouveau/aide" element={<TriagePage />} />
          <Route path="/nouveau/aide/:id" element={<TriagePage key="existante" />} />
          <Route path="/importer" element={<ImportToolPage />} />
          <Route path="/demande/:id" element={<><PilotBanner kind="app" param="id" /><SessionPage /></>} />
          <Route path="/outils/:id" element={<><OwnerBanner kind="app" /><ToolPage /></>} />
          <Route path="/preferences" element={<PreferencesPage />} />
          <Route path="/tableau-de-bord" element={<DashboardPage />} />
          <Route path="/workflows" element={<Navigate to="/?type=workflows" replace />} />
          <Route path="/workflows/:id" element={<><PilotBanner kind="workflow" param="id" /><OwnerBanner kind="workflow" /><WorkflowEditor /></>} />
          <Route path="/studio" element={<Navigate to="/?type=agents" replace />} />
          <Route path="/studio/:id" element={<><OwnerBanner kind="agent" /><StudioPage /></>} />
          <Route path="/studio/assistant/:draftId" element={<><PilotBanner kind="agent" param="draftId" /><StudioPage /></>} />
          <Route path="/solutions/:id" element={<SolutionPage />} />
          <Route path="/admin/*" element={user.role === 'admin' ? <AdminPage /> : <Navigate to="/" />} />
          <Route path="*" element={<Navigate to="/" />} />
        </Routes>
      </main>
      <Toasts toasts={toasts} onDismiss={dismiss} />
    </AppContext.Provider>
  );
}

/** Menu de l'utilisateur (en-tête) : préférences et déconnexion, pour alléger la barre. */
function UserMenu({ name, onLogout }: { name: string; onLogout: () => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);
  return (
    <div className="menu-actions menu-utilisateur" ref={box}>
      <button type="button" className="btn lien bouton-utilisateur" aria-haspopup="menu" aria-expanded={open} title={name} onClick={() => setOpen(!open)}>
        <IconUser /> <span className="nom-utilisateur">{name}</span> <IconChevronDown size={14} />
      </button>
      {open && (
        <div className="menu-actions-liste" role="menu">
          <button type="button" role="menuitem" onClick={() => { setOpen(false); navigate('/preferences'); }}>
            <IconSettings /> Préférences
            <span className="aide">Modèle d'IA, apparence de l'interface.</span>
          </button>
          <button type="button" role="menuitem" onClick={() => { setOpen(false); onLogout(); }}>
            <IconLogOut /> Se déconnecter
          </button>
        </div>
      )}
    </div>
  );
}
