/**
 * Recherche des outils existants proches d'une demande, avant d'en fabriquer un nouveau.
 *
 * 1. Droits d'abord : seuls les outils publiés que l'utilisateur peut ouvrir (les siens, ceux partagés avec lui, ceux
 *    du catalogue). Jamais l'outil privé d'un autre, ni un outil archivé, révoqué ou en quarantaine.
 * 2. Mots : BM25 sur le nom, la description et la fiche technico-fonctionnelle (à défaut, la demande validée), sans
 *    accents ni mots vides.
 * 3. Sens : cosinus entre le vecteur de la demande et celui de chaque fiche, s'ils viennent du même modèle (clé de la
 *    plateforme). Sans vecteurs configurés, ou si l'appel échoue, la recherche se fait par les mots seuls.
 * 4. Fusion des deux classements (rang réciproque) : quelques candidats, que l'IA du cadrage juge ensuite (elle seule
 *    décide s'ils répondent vraiment au même besoin).
 */
import type { User } from '../core/auth.ts';
import { all, json } from '../core/db.ts';
import { cosine, embed, embeddingModel, fromBlob } from '../llm/embeddings.ts';
import type { SimilarCandidate } from '../pipeline/prompts.ts';
import { canView, type ToolRow } from './access.ts';
import { specDigest, specSearchText, type ToolSpec } from './specs.ts';

/** Candidats transmis à l'IA du cadrage, au plus. */
export const SIMILAR_CANDIDATES = 6;
/** Rang réciproque : constante usuelle. */
const RRF_K = 60;

const STOP = new Set(
  'les des une un le la de du et ou en au aux pour par sur dans avec sans que qui quoi est sont qu ce cet cette ces mon ma mes ton ta tes son sa ses nos vos leur leurs je tu il elle on nous vous ils elles pas plus tout tous toute toutes faire fait fais veux voudrais souhaite besoin outil outils application app permet permettre peut doit chaque comme aussi entre afin dont ainsi'.split(
    ' ',
  ),
);

/** Mots d'un texte : minuscules, sans accents, sans mots vides, avec une racine grossière (pluriel). */
export function words(text: string): string[] {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 1 && !STOP.has(w))
    .map((w) => (w.length > 4 ? w.replace(/(aux|eaux|s|x)$/, '') : w));
}

/** BM25 classique (k1 = 1,2 ; b = 0,75) sur un petit corpus en mémoire. */
export function bm25(query: string[], docs: string[][]): number[] {
  const n = docs.length;
  if (!n || !query.length) return docs.map(() => 0);
  const avg = docs.reduce((s, d) => s + d.length, 0) / n || 1;
  const df = new Map<string, number>();
  for (const d of docs) for (const w of new Set(d)) df.set(w, (df.get(w) ?? 0) + 1);
  const terms = [...new Set(query)];
  return docs.map((d) => {
    const tf = new Map<string, number>();
    for (const w of d) tf.set(w, (tf.get(w) ?? 0) + 1);
    let score = 0;
    for (const t of terms) {
      const f = tf.get(t);
      if (!f) continue;
      const idf = Math.log(1 + (n - (df.get(t) ?? 0) + 0.5) / ((df.get(t) ?? 0) + 0.5));
      score += (idf * f * 2.2) / (f + 1.2 * (0.25 + (0.75 * d.length) / avg));
    }
    return score;
  });
}

interface Row extends ToolRow {
  spec: string | null;
  embedding: Uint8Array | null;
  embedding_model: string | null;
  prompt: string | null;
}

export interface SimilarSearch {
  candidates: (SimilarCandidate & { score: { words: number; meaning: number | null } })[];
  /** Méthode réellement employée (journal). */
  method: 'mots' | 'mots+sens';
  /** Raison d'une recherche sans vecteurs alors qu'ils sont configurés. */
  degraded?: string;
}

/** Outils proches de la demande, parmi ceux que l'utilisateur peut ouvrir. `exclude` : outil de départ éventuel. */
export async function findSimilar(user: User, request: string, opts: { exclude?: string; limit?: number } = {}): Promise<SimilarSearch> {
  const limit = opts.limit ?? SIMILAR_CANDIDATES;
  // Un administrateur voit tout, mais ne se voit proposer que ce qu'un membre ordinaire pourrait ouvrir.
  const member: User = { ...user, role: 'user' };
  const rows = all<Row>(
    `SELECT t.*, s.content AS spec, s.embedding, s.embedding_model, v.prompt
       FROM tools t
       LEFT JOIN tool_specs s ON s.tool_id = t.id AND s.version = t.current_version AND s.status = 'ready'
       LEFT JOIN tool_versions v ON v.tool_id = t.id AND v.version = t.current_version
      WHERE t.status = 'published'`,
  ).filter((t) => t.id !== opts.exclude && canView(t, member));
  if (!rows.length) return { candidates: [], method: 'mots' };

  const items = rows.map((t) => {
    const spec = json.parse<ToolSpec | null>(t.spec, null);
    const p = json.parse<{ description?: string; plan?: { summary?: string } | null }>(t.prompt, {});
    const fallback = [p.plan?.summary, p.description?.slice(0, 2000)].filter(Boolean).join('\n');
    return { t, spec, fallback, text: specSearchText(t.name, t.description ?? '', spec, fallback) };
  });

  // Mots.
  const q = words(request);
  const lexical = bm25(
    q,
    items.map((i) => words(i.text)),
  );

  // Sens : seulement les fiches vectorisées avec le modèle actuel.
  let meaning: (number | null)[] = items.map(() => null);
  let method: SimilarSearch['method'] = 'mots';
  let degraded: string | undefined;
  const model = embeddingModel();
  if (model && items.some((i) => i.t.embedding && i.t.embedding_model === model)) {
    try {
      const { vectors } = await embed([request.slice(0, 8000)], 'recherche');
      meaning = items.map((i) => (i.t.embedding && i.t.embedding_model === model ? cosine(vectors[0], fromBlob(i.t.embedding)) : null));
      method = 'mots+sens';
    } catch (e) {
      degraded = (e as Error).message;
    }
  }

  // Fusion par rang réciproque ; un outil sans aucun mot commun ni vecteur n'est pas candidat.
  const rank = (scores: (number | null)[]) => {
    const order = scores
      .map((s, i) => ({ s, i }))
      .filter((x): x is { s: number; i: number } => x.s !== null && x.s > 0)
      .sort((a, b) => b.s - a.s);
    const r = new Map<number, number>();
    order.forEach((x, k) => r.set(x.i, k + 1));
    return r;
  };
  const rl = rank(lexical);
  const rm = rank(meaning);
  const fused = items
    .map((it, i) => ({ it, i, score: (rl.has(i) ? 1 / (RRF_K + rl.get(i)!) : 0) + (rm.has(i) ? 1 / (RRF_K + rm.get(i)!) : 0) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);

  return {
    method,
    degraded,
    candidates: fused.map(({ it, i }) => ({
      id: it.t.id,
      name: it.t.name,
      description: it.t.description ?? '',
      sheet: it.spec ? specDigest(it.spec) : it.fallback.slice(0, 1500),
      score: { words: Math.round(lexical[i] * 100) / 100, meaning: meaning[i] === null ? null : Math.round(meaning[i]! * 1000) / 1000 },
    })),
  };
}
