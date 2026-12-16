/**
 * SDK des capacités embarqué dans les outils qui en déclarent (server/src/sdk/forge-sdk.js).
 * Il fait partie de la plateforme, comme une bibliothèque de la liste blanche : son contenu est vérifié par empreinte
 * et il n'est pas soumis à l'analyse du code produit (il utilise postMessage, interdit au code de l'outil).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { assertEmbeddable, sha256 } from './dependencies.ts';

export const SDK_ATTR = 'data-forge-sdk';
export const SDK_VERSION = '4';

let cached: { content: string; sha256: string } | undefined;

function readSdk(file: string): { content: string; sha256: string } {
  const content = readFileSync(resolve(import.meta.dirname, '..', 'sdk', file), 'utf8').replace(/\r\n?/g, '\n');
  assertEmbeddable(content);
  return { content, sha256: sha256(content) };
}

/** SDK actuel : celui que le packaging insère. */
export function forgeSdk(): { content: string; sha256: string } {
  cached ??= readSdk('forge-sdk.js');
  return cached;
}

let previous: Map<string, number> | undefined;

/** Version du SDK qui a introduit chaque capacité : un outil plus ancien qui la déclare doit être republié. */
export const SDK_MIN_VERSION = { connectors: 2, dialogs: 3, stores: 4 } as const;

/**
 * Versions antérieures encore acceptées dans les outils publiés (empreinte → version) : un outil packagé avec le SDK 1
 * (dossiers, réglages) ou 2 (connecteurs) reste conforme. Chaque capacité exige la version qui l'a introduite
 * (SDK_MIN_VERSION).
 */
export function acceptedSdkVersion(hash: string): number | null {
  if (hash === forgeSdk().sha256) return Number(SDK_VERSION);
  previous ??= new Map([
    [readSdk('forge-sdk-1.js').sha256, 1],
    [readSdk('forge-sdk-2.js').sha256, 2],
    [readSdk('forge-sdk-3.js').sha256, 3],
  ]);
  return previous.get(hash) ?? null;
}
