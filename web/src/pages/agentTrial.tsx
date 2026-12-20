/**
 * Essai du résultat structuré d'un agent dans le Studio : paramètres (JSON) et documents, comme les passerait une
 * application (forge.agent(id).run) ; le résultat s'affiche champ par champ, puis en JSON.
 */
import { useState } from 'react';
import { api } from '../api.ts';
import { DOCUMENT_ACCEPT } from '../agentChat.tsx';
import { useFileDrop } from '../chat.tsx';
import { ErrorMsg } from '../components.tsx';
import { IconFile, IconPaperclip, IconPlay, IconX } from '../icons.tsx';
import { ResultValue, shapeText, type OutputShape } from './agentShape.tsx';

export function StructuredTrial({ agentId, output, documents }: { agentId: string; output?: OutputShape; documents: boolean }) {
  const [input, setInput] = useState('{\n  "consigne": ""\n}');
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<{ value: unknown; ms: number; notices: string[] } | null>(null);
  const add = (list: FileList | null) => setFiles((prev) => [...prev, ...Array.from(list ?? [])].slice(0, 5));
  const drop = useFileDrop(documents && !busy ? add : undefined);

  const run = async () => {
    let parsed: unknown;
    try {
      parsed = input.trim() ? JSON.parse(input) : {};
    } catch {
      setError('Paramètres invalides : un objet JSON est attendu (ex. {"consigne": "Extrais la facture"}).');
      return;
    }
    setBusy(true);
    setError(null);
    const t0 = Date.now();
    try {
      let r: { result: unknown; notices?: string[] };
      if (files.length) {
        const form = new FormData();
        form.append('input', JSON.stringify(parsed));
        for (const f of files) form.append('file', f, f.name);
        r = await api<{ result: unknown; notices?: string[] }>(`/api/studio/agents/${agentId}/run`, { form });
      } else r = await api<{ result: unknown; notices?: string[] }>(`/api/studio/agents/${agentId}/run`, { body: { input: parsed } });
      setResult({ value: r.result, ms: Date.now() - t0, notices: r.notices ?? [] });
    } catch (e) {
      setError((e as Error).message);
      setResult(null);
    } finally {
      setBusy(false);
    }
  };

  const fields = output ? Object.entries(output) : [];
  const value = result?.value && typeof result.value === 'object' && !Array.isArray(result.value) ? (result.value as Record<string, unknown>) : null;
  return (
    <div className={`essai-structure${drop.hover ? ' survol-depot' : ''}`} {...drop.props}>
      {drop.hover && <div className="voile-depot">Déposez les documents à confier à l’agent</div>}
      <div className="carte">
        <label className="champ">
          Paramètres transmis par l’application <span className="aide">(JSON)</span>
          <textarea className="studio-consignes" rows={4} value={input} onChange={(e) => setInput(e.target.value)} />
        </label>
        {documents && (
          <div className="champ">
            Documents <span className="aide">(5 au plus ; glissez-les ici ou joignez-les)</span>
            <div className="pieces">
              {files.map((f, i) => (
                <span key={i} className="piece">
                  <IconFile /> {f.name}
                  <button type="button" title="Retirer" aria-label={`Retirer ${f.name}`} onClick={() => setFiles(files.filter((_, j) => j !== i))}>
                    <IconX size={13} />
                  </button>
                </span>
              ))}
              <label className="btn secondaire petit">
                <IconPaperclip /> Joindre
                <input
                  type="file"
                  multiple
                  hidden
                  accept={DOCUMENT_ACCEPT}
                  onChange={(e) => {
                    add(e.target.files);
                    e.target.value = '';
                  }}
                />
              </label>
            </div>
          </div>
        )}
        <div className="actions">
          <button className="btn" disabled={busy} onClick={() => void run()}>
            {busy ? (
              <>
                <span className="rond petit" /> L’agent travaille…
              </>
            ) : (
              <>
                <IconPlay /> Lancer
              </>
            )}
          </button>
          {output && fields.length > 0 && <span className="aide">Résultat attendu : {shapeText(output)}</span>}
        </div>
      </div>
      <ErrorMsg error={error} />
      {result && (
        <div className="carte">
          <div className="titre-ligne">
            <strong>Résultat reçu par l’application</strong>
            <span className="aide">{(result.ms / 1000).toFixed(1)} s</span>
          </div>
          {result.notices.map((n, i) => (
            <div key={i} className="agent-evenement guard">
              {n}
            </div>
          ))}
          {value && fields.length > 0 && (
            <table className="tableau-resultat">
              <tbody>
                {fields.map(([k]) => (
                  <tr key={k}>
                    <th>{k}</th>
                    <td>
                      <ResultValue value={value[k]} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <details open={!value || !fields.length}>
            <summary>JSON</summary>
            <pre className="code">{typeof result.value === 'string' ? result.value : JSON.stringify(result.value, null, 2)}</pre>
          </details>
        </div>
      )}
    </div>
  );
}
