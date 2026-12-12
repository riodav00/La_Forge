/**
 * SDK des capacités embarqué dans les outils qui en déclarent (server/src/sdk/forge-sdk.js).
 * Il fait partie de la plateforme, comme une bibliothèque de la liste blanche : son contenu est vérifié par empreinte
 * et il n'est pas soumis à l'analyse du code produit (il utilise postMessage, interdit au code de l'outil).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { assertEmbeddable, sha256 } from './dependencies.ts';

export const SDK_ATTR = 'data-forge-sdk';
export const SDK_VERSION = '1';

let cached: { content: string; sha256: string } | undefined;

export function forgeSdk(): { content: string; sha256: string } {
  if (!cached) {
    const content = readFileSync(resolve(import.meta.dirname, '..', 'sdk', 'forge-sdk.js'), 'utf8').replace(/\r\n?/g, '\n');
    assertEmbeddable(content);
    cached = { content, sha256: sha256(content) };
  }
  return cached;
}
