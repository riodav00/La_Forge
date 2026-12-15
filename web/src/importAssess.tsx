/**
 * Outil importé, après le rapport de sécurité : analyse de son fonctionnement par l'IA (à valider), évaluation,
 * puis choix des travaux (correction, ou reconstruction avec les fonctions gardées). Rien ne part sans un clic.
 */
import { useState } from 'react';
import { IconCheck, IconDownload, IconRotate, IconWrench } from './icons.tsx';

export interface AiEstimate {
  tokens: number;
  usd: number | null;
}

export interface Feature {
  id: string;
  title: string;
  description: string;
  rules: string[];
  essential: boolean;
}

export interface FunctionalAnalysis {
  toolName: string;
  summary: string;
  users: string;
  inputs: string[];
  outputs: string[];
  features: Feature[];
  dataHandled: string[];
  questions: { id: string; question: string; choices: string[] }[];
}

export interface Evaluation {
  ai: {
    security: { level: number; explanation: string };
    design: { level: number; explanation: string; strengths: string[]; weaknesses: string[] };
    effort: { level: 'faible' | 'moyen' | 'élevé'; explanation: string };
    confidence: number;
    redesign: { feasible: boolean; explanation: string };
    summary: string;
  };
  confidence: number;
  factors: { label: string; delta: number }[];
  recommendation: 'correction' | 'refonte' | 'refus';
  reasons: string[];
}

const LEVEL = ['', 'très faible', 'faible', 'moyen', 'bon', 'très bon'];

/** « environ 12 000 tokens (≈ 0,04 $) » */
export function cost(e: AiEstimate | null | undefined): string {
  if (!e) return '';
  const usd = e.usd === null ? '' : ` (≈ ${e.usd < 0.01 ? 'moins de 0,01' : e.usd.toLocaleString('fr-FR', { maximumFractionDigits: 2 })} $)`;
  return `environ ${e.tokens.toLocaleString('fr-FR')} tokens${usd}`;
}

export function AnalysisPdfLink({ sessionId, label = "Télécharger l'analyse (PDF)" }: { sessionId: string; label?: string }) {
  return (
    <a className="btn secondaire" href={`/api/sessions/${sessionId}/analysis.pdf`}>
      <IconDownload /> {label}
    </a>
  );
}

/** Proposition d'analyser le fonctionnement de l'outil (après le rapport de sécurité). */
export function RetroOffer({ estimate, onStart }: { estimate: AiEstimate | null; onStart: () => void }) {
  return (
    <div className="actions-bulle">
      <button className="btn" onClick={onStart}>
        <IconCheck /> Analyser le fonctionnement de mon outil
      </button>
      <span className="aide">
        L'IA lit le code de votre outil (sans la mise en forme), {cost(estimate) || 'quelques milliers de tokens'}. Rien n'est modifié.
      </span>
    </div>
  );
}

function List({ title, items }: { title: string; items: string[] }) {
  if (!items.length) return null;
  return (
    <div className="bloc-analyse">
      <span className="etiquette">{title}</span>
      <ul>{items.map((x, i) => <li key={i}>{x}</li>)}</ul>
    </div>
  );
}

/** Analyse fonctionnelle : lecture, questions, correction, validation. */
export function RetroCard({
  analysis,
  sessionId,
  active,
  evaluateEstimate,
  onAnswer,
  onValidate,
}: {
  analysis: FunctionalAnalysis;
  sessionId: string;
  active: boolean;
  evaluateEstimate: AiEstimate | null;
  onAnswer: (answers: Record<string, string>, remark: string) => void;
  onValidate: () => void;
}) {
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [remark, setRemark] = useState('');
  const answered = Object.values(answers).some((a) => a.trim()) || remark.trim().length > 1;
  return (
    <div className="analyse-outil">
      <div className="bilan">Ce que fait « {analysis.toolName} »</div>
      <p className="chapeau">{analysis.summary}</p>
      {analysis.users && <p className="aide">Pour qui : {analysis.users}</p>}
      <List title="Ce que vous lui fournissez" items={analysis.inputs} />
      <List title="Ce qu'il produit" items={analysis.outputs} />
      <div className="bloc-analyse">
        <span className="etiquette">Ses fonctions et leurs règles</span>
        <ol className="fonctions">
          {analysis.features.map((f) => (
            <li key={f.id}>
              <strong>{f.title}</strong>
              {!f.essential && <span className="badge">accessoire</span>}
              {f.description && <div>{f.description}</div>}
              {f.rules.length > 0 && <ul className="regles">{f.rules.map((r, i) => <li key={i}>{r}</li>)}</ul>}
            </li>
          ))}
        </ol>
      </div>
      <List title="Données manipulées" items={analysis.dataHandled} />

      {active && (
        <>
          {analysis.questions.length > 0 && (
            <div className="bloc-analyse">
              <span className="etiquette">Mes questions</span>
              {analysis.questions.map((q) => (
                <div key={q.id} className="question">
                  <div className="intitule">{q.question}</div>
                  {q.choices.length > 0 && (
                    <div className="puces">
                      {q.choices.map((c) => (
                        <button key={c} type="button" className={`puce ${answers[q.id] === c ? 'choisie' : ''}`} onClick={() => setAnswers({ ...answers, [q.id]: c })}>
                          {c}
                        </button>
                      ))}
                    </div>
                  )}
                  <input
                    type="text"
                    placeholder="Ou répondez avec vos mots…"
                    value={q.choices.includes(answers[q.id]) ? '' : (answers[q.id] ?? '')}
                    onChange={(e) => setAnswers({ ...answers, [q.id]: e.target.value })}
                  />
                </div>
              ))}
            </div>
          )}
          <div className="bloc-analyse">
            <span className="etiquette">Quelque chose d'inexact ou d'oublié ?</span>
            <textarea rows={2} value={remark} onChange={(e) => setRemark(e.target.value)} placeholder="Ex. : la règle des 30 jours s'applique aussi aux avoirs…" />
          </div>
          <div className="actions-rapport actions">
            {answered && (
              <button className="btn secondaire" onClick={() => onAnswer(answers, remark)}>
                <IconRotate /> Mettre à jour l'analyse
              </button>
            )}
            <button className="btn" onClick={onValidate} disabled={answered} title={answered ? "Mettez d'abord l'analyse à jour avec vos réponses" : undefined}>
              <IconCheck /> C'est bien ça : évaluer mon outil
            </button>
            <AnalysisPdfLink sessionId={sessionId} />
          </div>
          <p className="aide">
            La mise à jour ne renvoie pas le code à l'IA. L'évaluation s'appuie sur cette analyse et sur le rapport de sécurité
            {evaluateEstimate ? ` (${cost(evaluateEstimate)})` : ''}.
          </p>
        </>
      )}
    </div>
  );
}

const RECO = {
  correction: 'Corriger votre outil',
  refonte: 'Reconstruire votre outil à partir de son analyse',
  refus: 'Ne pas importer cet outil',
} as const;

/** Évaluation : niveaux, indice de confiance, recommandation, puis choix des travaux. */
export function EvaluationCard({
  evaluation,
  features,
  estimates,
  sessionId,
  active,
  onFix,
  onRedesign,
}: {
  evaluation: Evaluation;
  features: Feature[];
  estimates: { fix: AiEstimate | null; redesign: AiEstimate | null };
  sessionId: string;
  active: boolean;
  onFix: () => void;
  onRedesign: (keep: string[]) => void;
}) {
  const e = evaluation.ai;
  const [keep, setKeep] = useState<string[]>(() => features.map((f) => f.id));
  const [choosing, setChoosing] = useState(evaluation.recommendation === 'refonte');
  const reco = evaluation.recommendation;
  const gauge = evaluation.confidence >= 60 ? 'haut' : evaluation.confidence >= 25 ? 'moyen' : 'bas';
  return (
    <div className="analyse-outil">
      <div className="bilan">Évaluation de votre outil</div>
      <p className="chapeau">{e.summary}</p>
      <div className="niveaux">
        <div><span className="etiquette">Sécurité de l'outil déposé</span><Level n={e.security.level} /><p>{e.security.explanation}</p></div>
        <div><span className="etiquette">Qualité de conception</span><Level n={e.design.level} /><p>{e.design.explanation}</p></div>
        <div><span className="etiquette">Effort pour le sécuriser sans le casser</span><strong>{e.effort.level}</strong><p>{e.effort.explanation}</p></div>
      </div>
      {(e.design.strengths.length > 0 || e.design.weaknesses.length > 0) && (
        <details className="bloc-rapport">
          <summary>Points forts et points faibles</summary>
          <List title="Points forts" items={e.design.strengths} />
          <List title="Points faibles" items={e.design.weaknesses} />
        </details>
      )}
      <div className="bloc-analyse confiance">
        <span className="etiquette">Indice de confiance d'une correction</span>
        <div className={`jauge ${gauge}`} role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={evaluation.confidence}>
          <span style={{ width: `${evaluation.confidence}%` }} />
        </div>
        <strong>{evaluation.confidence} %</strong>
        <span className="aide">
          {' '}
          : chance que la correction rende l'outil conforme sans casser son fonctionnement. Estimation de l'IA : {Math.round(e.confidence)} %
          {evaluation.factors.length ? ', ajustée par la Forge :' : '.'}
        </span>
        {evaluation.factors.length > 0 && (
          <ul className="aide">
            {evaluation.factors.map((f, i) => <li key={i}>{f.label} ({f.delta > 0 ? '+' : ''}{f.delta} points)</li>)}
          </ul>
        )}
      </div>
      <div className="bloc-analyse">
        <span className="etiquette">Ma recommandation</span>
        <strong>{RECO[reco]}</strong>
        <ul>{evaluation.reasons.map((r, i) => <li key={i}>{r}</li>)}</ul>
      </div>

      {active && reco !== 'refus' && (
        <>
          {choosing ? (
            <div className="bloc-analyse">
              <span className="etiquette">Fonctions à garder dans l'outil reconstruit</span>
              <p className="aide">Décochez ce dont vous n'avez plus besoin : l'outil n'en sera que plus simple.</p>
              <ul className="choix-fonctions">
                {features.map((f) => (
                  <li key={f.id}>
                    <label>
                      <input
                        type="checkbox"
                        checked={keep.includes(f.id)}
                        onChange={(ev) => setKeep(ev.target.checked ? [...keep, f.id] : keep.filter((k) => k !== f.id))}
                      />{' '}
                      <strong>{f.title}</strong>
                      {!f.essential && <span className="badge">accessoire</span>}
                      {f.description && <span className="aide"> — {f.description}</span>}
                    </label>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          <div className="actions-rapport actions">
            {choosing ? (
              <>
                <button className="btn" disabled={!keep.length} onClick={() => onRedesign(keep)}>
                  <IconWrench /> Reconstruire avec {keep.length} fonction{keep.length > 1 ? 's' : ''}
                </button>
                <button className="btn secondaire" onClick={() => setChoosing(false)}>Plutôt corriger</button>
              </>
            ) : (
              <>
                <button className="btn" onClick={onFix}>
                  <IconWrench /> Lancer la correction
                </button>
                {e.redesign.feasible && (
                  <button className="btn secondaire" onClick={() => setChoosing(true)}>Plutôt reconstruire</button>
                )}
              </>
            )}
            <AnalysisPdfLink sessionId={sessionId} label="Télécharger l'analyse et l'évaluation (PDF)" />
          </div>
          <p className="aide">
            {choosing
              ? `Reconstruction : la Forge fabrique un outil neuf à partir de l'analyse validée, sans reprendre votre code, puis le contrôle comme les autres (${cost(estimates.redesign) || 'coût selon la taille de l\'outil'} par essai).`
              : `Correction : la Forge corrige seule ce qu'elle peut, puis envoie à l'IA uniquement les morceaux de code en cause${estimates.fix ? ` (${cost(estimates.fix)} par essai)` : ''}.`}{' '}
            Rien n'est lancé sans votre clic.
          </p>
        </>
      )}
      {(!active || reco === 'refus') && (
        <div className="actions-rapport actions">
          <AnalysisPdfLink sessionId={sessionId} label="Télécharger l'analyse et l'évaluation (PDF)" />
        </div>
      )}
    </div>
  );
}

function Level({ n }: { n: number }) {
  return (
    <span className={`niveau n${n}`} aria-label={`${LEVEL[n]} (${n} sur 5)`}>
      {[1, 2, 3, 4, 5].map((i) => <i key={i} className={i <= n ? 'plein' : ''} />)} <strong>{LEVEL[n]}</strong>
    </span>
  );
}
