/**
 * Ce qui est transmis au modèle à partir des fichiers d'exemple.
 *  - mode « complet » : si le modèle sait lire des fichiers (images et/ou PDF) et que l'administrateur ne l'a pas interdit :
 *    images et PDF joints tels quels (selon ce que le modèle accepte), texte intégral des autres documents,
 *    tableaux jusqu'à MAX_ROWS lignes par feuille ;
 *  - mode « profil » (méthode d'origine) : structure + quelques lignes / un court extrait, nettoyés.
 * Dans les deux cas le texte est délimité comme DONNÉES et les lignes ressemblant à des consignes sont masquées.
 */
import { getLiteLlmSettings } from '../llm/litellm.ts';
import { NO_FILES, type LlmAttachment, type LlmProvider } from '../llm/types.ts';
import type { SampleFile } from '../modules/types.ts';
import { extOf, extractText, kindOf, MIME } from './documents.ts';
import { maskSuspiciousText, readWorkbook, sanitizeCell, sheetMatrix, type FileProfile } from './profile.ts';
import { buildDataBlock, type FileContent } from './prompts.ts';

export type ShareMode = 'full' | 'profile';

export interface SharedFiles {
  mode: ShareMode;
  dataBlock: string;
  attachments: LlmAttachment[];
}

const MAX_ROWS = 200;
const MAX_SHEETS = 5;
const MAX_CELL = 300;
const MAX_TEXT_PER_FILE = 60_000;
const MAX_TEXT_TOTAL = 200_000;

export function profileOnly(profiles: FileProfile[]): SharedFiles {
  return { mode: 'profile', dataBlock: buildDataBlock(profiles), attachments: [] };
}

/** Prépare l'envoi ; `samples[i]` correspond à `profiles[i]` (undefined si le fichier a été purgé). */
export async function prepareFiles(provider: LlmProvider, profiles: FileProfile[], samples: (SampleFile | undefined)[]): Promise<SharedFiles> {
  if (!profiles.length || getLiteLlmSettings().shareFiles === 'off') return profileOnly(profiles);
  const caps = provider.capabilities ? await provider.capabilities().catch(() => NO_FILES) : NO_FILES;
  if (!caps.vision && !caps.pdf) return profileOnly(profiles);

  const attachments: LlmAttachment[] = [];
  const contents: FileContent[] = [];
  let budget = MAX_TEXT_TOTAL;
  const take = (text: string) => {
    const t = text.slice(0, Math.min(MAX_TEXT_PER_FILE, Math.max(budget, 0)));
    budget -= t.length;
    return t.length < text.length ? `${t}\n[… contenu tronqué]` : t;
  };

  profiles.forEach((p, i) => {
    const f = samples[i];
    if (!f) return;
    const kind = kindOf(f.name) ?? 'table';
    try {
      if (kind === 'image') {
        if (caps.vision) attachments.push({ name: p.fileName, mimeType: MIME[extOf(f.name)], data: f.data.toString('base64') });
      } else if (kind === 'pdf' && caps.pdf) {
        attachments.push({ name: p.fileName, mimeType: MIME['.pdf'], data: f.data.toString('base64') });
      } else if (kind === 'table') {
        contents.push({ fileName: p.fileName, sheets: tableContent(f) });
      } else {
        const text = extractText(f.data, f.name)?.text ?? '';
        contents.push({ fileName: p.fileName, text: take(maskSuspiciousText(text).text) });
      }
    } catch {
      /* fichier illisible : son profil suffit */
    }
  });

  if (!attachments.length && !contents.length) return profileOnly(profiles);
  return { mode: 'full', dataBlock: buildDataBlock(profiles, { contents, attachments: attachments.map((a) => a.name) }), attachments };
}

function tableContent(f: SampleFile): { name: string; rows: string[][]; truncated: boolean }[] {
  const wb = readWorkbook(f.data, f.name);
  return wb.SheetNames.slice(0, MAX_SHEETS).map((name) => {
    const rows = sheetMatrix(wb.Sheets[name]);
    return {
      name: sanitizeCell(name).text,
      // Cellules plus longues qu'en mode profil, mais toujours bornées et nettoyées.
      rows: rows.slice(0, MAX_ROWS + 1).map((r) =>
        r.map((v) => (v === null || v === undefined ? '' : maskSuspiciousText(v instanceof Date ? v.toISOString().slice(0, 10) : String(v)).text.slice(0, MAX_CELL))),
      ),
      truncated: rows.length > MAX_ROWS + 1,
    };
  });
}
