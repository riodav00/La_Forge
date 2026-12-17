/**
 * Import d'un outil HTML existant : préparation du fichier avant les contrôles.
 * - les bibliothèques déjà embarquées et identiques à la liste blanche (même empreinte) sont reconnues :
 *   elles sont retirées du code et déclarées, la plateforme les réinsère au packaging ;
 * - un outil téléchargé depuis la Forge (bibliothèques marquées data-forge-dep) se réimporte donc à l'identique ;
 * - aucune autre modification : tout écart aux règles est relevé par les contrôles habituels.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { parse } from 'parse5';
import { z } from 'zod';
import { readDependencyFile, sha256, type DependencyEntry } from '../core/dependencies.ts';
import { renderPrompt } from '../core/promptTemplates.ts';
import type { LlmRequest } from '../llm/types.ts';
import type { Plan } from '../modules/types.ts';

export const IMPORT_EXTENSIONS = ['.html', '.htm'];
export const IMPORT_MAX_BYTES = 2 * 1024 * 1024;

export interface PreparedImport {
  source: string;
  dependencies: string[];
  title: string;
  notes: string[];
  stats: { lines: number; scripts: number; externalScripts: number };
}

/** Décodage du fichier déposé : texte UTF-8 ressemblant à un document HTML. */
export function decodeImport(data: Buffer): string {
  const text = data.toString('utf8').replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  if (text.includes('�') && !/<meta[^>]+charset\s*=\s*["']?utf-?8/i.test(text))
    throw new Error("Le fichier n'est pas un texte encodé en UTF-8.");
  if (!/<(html|head|body|script|!doctype)\b/i.test(text)) throw new Error("Le fichier ne ressemble pas à une page HTML.");
  return text;
}

function walk(node: any, fn: (n: any) => void) {
  fn(node);
  for (const ch of node.childNodes ?? []) walk(ch, fn);
  if (node.content) walk(node.content, fn);
}

const attr = (n: any, name: string): string | undefined => n.attrs?.find((a: any) => a.name === name)?.value;

export function prepareImport(html: string, allowed: DependencyEntry[]): PreparedImport {
  const doc = parse(html, { sourceCodeLocationInfo: true }) as any;
  const cuts: [number, number][] = [];
  const dependencies: string[] = [];
  const notes: string[] = [];
  let scripts = 0;
  let externalScripts = 0;
  let title = '';
  let ownCsp = false;

  // Empreintes des bibliothèques autorisées (contenu exact et contenu sans espaces de bord).
  const known = allowed.flatMap((d) => {
    try {
      const content = readDependencyFile(d);
      return [{ entry: d, exact: d.sha256, trimmed: sha256(content.trim()) }];
    } catch {
      return [];
    }
  });
  const add = (d: DependencyEntry, how: string) => {
    if (!dependencies.includes(d.name)) dependencies.push(d.name);
    notes.push(`Bibliothèque reconnue : ${d.name} ${d.version} (${how}).`);
  };

  walk(doc, (n) => {
    if (n.tagName === 'title' && !title) title = (n.childNodes?.[0]?.value ?? '').trim();
    if (n.tagName === 'meta' && (attr(n, 'http-equiv') ?? '').toLowerCase() === 'content-security-policy') ownCsp = true;
    if (n.tagName !== 'script') return;
    scripts++;
    if (attr(n, 'src') !== undefined) {
      externalScripts++;
      return;
    }
    const loc = n.sourceCodeLocation;
    const text: string = n.childNodes?.[0]?.value ?? '';
    const marked = attr(n, 'data-forge-dep');
    if (marked) {
      const [name, version] = marked.split(/@(?=[^@]*$)/);
      const k = known.find((x) => x.entry.name === name && x.entry.version === version);
      if (k && sha256(text) === k.exact && loc) {
        cuts.push([loc.startOffset, loc.endOffset]);
        add(k.entry, 'déjà embarquée par la Forge');
      }
      return;
    }
    if (text.length < 2000 || !loc) return;
    const exact = sha256(text);
    const trimmed = sha256(text.trim());
    const k = known.find((x) => x.exact === exact || x.trimmed === trimmed);
    if (k) {
      cuts.push([loc.startOffset, loc.endOffset]);
      add(k.entry, 'copie identique à la version autorisée');
    }
  });

  let source = html;
  for (const [s, e] of cuts.sort((a, b) => b[0] - a[0])) source = source.slice(0, s) + source.slice(e);
  if (ownCsp) notes.push("La politique de sécurité d'origine est remplacée par celle de la Forge.");
  if (externalScripts) notes.push(`${externalScripts} script(s) chargé(s) depuis une adresse : à vérifier par les contrôles.`);
  return { source, dependencies, title, notes, stats: { lines: html.split('\n').length, scripts, externalScripts } };
}

// ------------------------------------------------------------------ Description par l'IA

const MAX_CODE = 60_000;

export function buildDescribeRequest(source: string, fileName: string, note: string): LlmRequest {
  const code = source.length > MAX_CODE ? `${source.slice(0, MAX_CODE)}\n[… code tronqué …]` : source;
  return {
    purpose: 'analyze',
    json: true,
    temperature: 0,
    // Textes : prompts/import.presentation.yaml.
    system: renderPrompt('import.presentation', 'system'),
    messages: [{ role: 'user', content: renderPrompt('import.presentation', 'user', { fichier: fileName, precision: note, code: code.replace(/<\/code_outil>/g, '') }) }],
  };
}

const DescribeSchema = z.object({
  toolName: z.string().min(1),
  summary: z.string().min(1),
  steps: z.array(z.string()).default([]),
  toolDescription: z.string().default(''),
});

export function parseDescription(obj: unknown): Plan {
  const raw = (obj as { plan?: unknown })?.plan ?? obj;
  const d = DescribeSchema.parse(raw);
  return { title: d.toolName, summary: d.summary, steps: d.steps.slice(0, 5), toolName: d.toolName.slice(0, 120), toolDescription: d.toolDescription.slice(0, 500) };
}

export function fallbackPlan(title: string, fileName: string): Plan {
  const name = (title || fileName.replace(/\.html?$/i, '')).slice(0, 120) || 'Application importée';
  return { title: name, summary: `Application importée depuis le fichier « ${fileName} ».`, steps: [], toolName: name, toolDescription: '' };
}
