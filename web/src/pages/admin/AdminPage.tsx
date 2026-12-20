import { NavLink, Navigate, Route, Routes } from 'react-router-dom';
import { DashboardTab } from './DashboardTab.tsx';
import { RulesTab } from './RulesTab.tsx';
import { DependenciesTab } from './DependenciesTab.tsx';
import { SkillsTab } from './SkillsTab.tsx';
import { PromptsTab } from './PromptsTab.tsx';
import { UsersTab } from './UsersTab.tsx';
import { AuditTab } from './AuditTab.tsx';
import { LlmTab } from './LlmTab.tsx';
import { CapabilitiesTab } from './CapabilitiesTab.tsx';
import { ConnectorsTab } from './ConnectorsTab.tsx';
import { WorkflowsAdminTab } from './WorkflowsAdminTab.tsx';
import { StudioTab } from './StudioTab.tsx';
import { McpTab } from './McpTab.tsx';

export function AdminPage() {
  const tabs = [
    ['tableau-de-bord', 'Tableau de bord'],
    ['regles', 'Règles de contrôle et rescan'],
    ['dependances', 'Bibliothèques autorisées'],
    ['skills', 'Skills'],
    ['prompts', 'Prompts'],
    ['acces', 'Accès des outils'],
    ['connecteurs', 'Connecteurs'],
    ['mcp', 'Serveurs MCP'],
    ['workflows', 'Workflows'],
    ['studio', 'Agents IA'],
    ['service-ia', 'Service IA'],
    ['utilisateurs', 'Utilisateurs'],
    ['journal', "Journal d'audit"],
  ];
  return (
    <div>
      <h1>Administration</h1>
      <nav className="onglets">
        {tabs.map(([path, label]) => (
          <NavLink key={path} to={`/admin/${path}`} className={({ isActive }) => (isActive ? 'actif' : '')}>
            {label}
          </NavLink>
        ))}
      </nav>
      <Routes>
        <Route index element={<Navigate to="tableau-de-bord" replace />} />
        <Route path="tableau-de-bord" element={<DashboardTab />} />
        <Route path="regles" element={<RulesTab />} />
        <Route path="dependances" element={<DependenciesTab />} />
        <Route path="skills" element={<SkillsTab />} />
        <Route path="prompts" element={<PromptsTab />} />
        <Route path="acces" element={<CapabilitiesTab />} />
        <Route path="connecteurs/*" element={<ConnectorsTab />} />
        <Route path="mcp/*" element={<McpTab />} />
        <Route path="workflows" element={<WorkflowsAdminTab />} />
        <Route path="studio" element={<StudioTab />} />
        <Route path="dossiers" element={<Navigate to="../workflows" replace />} />
        <Route path="service-ia" element={<LlmTab />} />
        <Route path="utilisateurs" element={<UsersTab />} />
        <Route path="journal" element={<AuditTab />} />
      </Routes>
    </div>
  );
}
