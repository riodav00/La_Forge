/**
 * Impact d'une modification d'agent : workflows et applications qui l'utilisent et qu'une nouvelle fiche casserait
 * (champ du résultat retiré ou changé, usage coupé). Affiché avant d'enregistrer, et dans les propositions de
 * l'assistant.
 */
import { Link } from 'react-router-dom';

export interface AgentImpact {
  shape: { removed: string[]; retyped: { path: string; from: string; to: string }[]; added: string[] } | null;
  workflows: { id: string; name: string; owner: string | null; broken: { stepId: string; where: string; path: string }[]; usageCut: boolean }[];
  tools: { id: string; name: string; owner: string | null; mentions: string[]; usageCut: string | null }[];
  breaking: boolean;
  newAccess: {
    operations: string[];
    stores: string[];
    connections: string[];
    tools: { id: string; name: string }[];
    workflows: { id: string; name: string }[];
  } | null;
}

export function ImpactPanel({ impact }: { impact: AgentImpact }) {
  return (
    <>
      {impact.breaking && <BreakingPanel impact={impact} />}
      {impact.newAccess && <NewAccessPanel access={impact.newAccess} />}
    </>
  );
}

/** Accès ajoutés : les applications et workflows qui utilisent l'agent en héritent dès l'enregistrement. */
function NewAccessPanel({ access: n }: { access: NonNullable<AgentImpact['newAccess']> }) {
  return (
    <div className="message attention impact-agent">
      <strong>Nouveaux accès, hérités par ce qui utilise l’agent :</strong>
      <ul className="puces-wf">
        {n.operations.map((o) => <li key={o}>{o}</li>)}
        {n.stores.map((st) => <li key={st}>Espace {st}</li>)}
      </ul>
      {n.connections.length > 0 && (
        <div className="aide">
          Leurs utilisateurs devront se connecter à {n.connections.map((c) => `« ${c} »`).join(', ')} : le panneau « Accès et données » des applications et le lancement des workflows le leur
          demanderont.
        </div>
      )}
      <div className="aide">
        Concernés :{' '}
        {[
          ...n.tools.map((t) => (
            <Link key={`t${t.id}`} to={`/outils/${t.id}`}>
              application « {t.name} »
            </Link>
          )),
          ...n.workflows.map((w) => (
            <Link key={`w${w.id}`} to={`/workflows/${w.id}`}>
              workflow « {w.name} »
            </Link>
          )),
        ].flatMap((el, k) => (k ? [', ', el] : [el]))}
        .{n.workflows.length === 0 && n.tools.length > 0 ? ' (Les workflows n’héritent que des lectures : un agent n’y modifie rien.)' : ''}
      </div>
    </div>
  );
}

function BreakingPanel({ impact }: { impact: AgentImpact }) {
  const s = impact.shape;
  return (
    <div className="message attention impact-agent">
      <strong>Ce changement casserait ce qui utilise l’agent :</strong>
      {s && (s.removed.length > 0 || s.retyped.length > 0) && (
        <div className="aide">
          {s.removed.length > 0 && <>Champs retirés : {s.removed.join(', ')}. </>}
          {s.retyped.length > 0 && <>Types changés : {s.retyped.map((r) => `${r.path} (${r.from} → ${r.to})`).join(', ')}.</>}
        </div>
      )}
      <ul className="puces-wf">
        {impact.workflows.map((w) => (
          <li key={w.id}>
            Workflow <Link to={`/workflows/${w.id}`}>{w.name}</Link>
            {w.owner && <span className="aide"> ({w.owner})</span>}
            {w.usageCut && <> : il demande un résultat structuré, que l’agent ne rendrait plus.</>}
            {w.broken.length > 0 && (
              <ul>
                {w.broken.map((b) => (
                  <li key={`${b.stepId}-${b.path}`}>
                    étape « {b.stepId} », {b.where} : lit <code>{b.path}</code>
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
        {impact.tools.map((t) => (
          <li key={t.id}>
            Application <Link to={`/outils/${t.id}`}>{t.name}</Link>
            {t.owner && <span className="aide"> ({t.owner})</span>}
            {t.usageCut && <> : {t.usageCut}, que l’agent n’ouvrirait plus.</>}
            {t.mentions.length > 0 && <> : son code lit {t.mentions.map((m) => `« ${m} »`).join(', ')}.</>}
          </li>
        ))}
      </ul>
      <div className="aide">Adaptez-les après l’enregistrement, ou gardez l’ancienne forme et ajoutez plutôt des champs.</div>
    </div>
  );
}
