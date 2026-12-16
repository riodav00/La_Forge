/**
 * Packaging d'un document HTML autonome :
 * - suppression de toute CSP fournie par le LLM (remplacée par celle de la plateforme) ;
 * - insertion des bibliothèques autorisées (contenu vérifié par empreinte) dans des <script> inline ;
 * - capacités déclarées (core/capabilities.ts) : bloc JSON de déclaration + SDK de la Forge, insérés par la plateforme ;
 *   toute déclaration ou copie du SDK présente dans le code proposé est retirée ;
 * - surveillance des erreurs (core/sdk.ts) insérée en tête de chaque outil, avant tout autre script ;
 * - calcul des empreintes de tous les scripts et injection d'une CSP stricte en tête de <head>.
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import { defaultTreeAdapter as ta, html as p5, parse, serialize } from 'parse5';
import { readDependencyFile, sha256, type DependencyEntry } from '../core/dependencies.ts';
import { CAPS_ATTR, capabilitiesTag, isEmpty, type Capabilities } from '../core/capabilities.ts';
import { forgeSdk, forgeWatch, SDK_ATTR, SDK_VERSION, WATCH_ATTR, WATCH_VERSION } from '../core/sdk.ts';
import type { PolicyDoc } from '../core/policy.ts';
import { buildMetaCsp } from '../checks/csp.ts';

const escapeAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;');

function findChild(node: any, tag: string): any {
  return node.childNodes?.find((c: any) => c.tagName === tag);
}

/** Retire, où qu'ils soient, les éléments réservés à la plateforme (déclaration de capacités, SDK). */
function removeReserved(node: any) {
  for (const ch of [...(node.childNodes ?? [])]) {
    if (ch.tagName === 'script' && ch.attrs?.some((a: any) => a.name === CAPS_ATTR || a.name === SDK_ATTR || a.name === WATCH_ATTR)) ta.detachNode(ch);
    else removeReserved(ch);
  }
  if (node.content) removeReserved(node.content);
}

export function packageHtml(source: string, deps: DependencyEntry[], policy: PolicyDoc, banner: string, capabilities?: Capabilities): string {
  const doc = parse(source.replace(/\r\n?/g, '\n')) as any;
  const htmlEl = findChild(doc, 'html');
  const head = findChild(htmlEl, 'head');
  removeReserved(doc);

  // Retire les CSP et charset existants (la plateforme les impose).
  for (const n of [...head.childNodes]) {
    if (n.tagName !== 'meta') continue;
    const attrs = Object.fromEntries(n.attrs.map((a: any) => [a.name.toLowerCase(), String(a.value).toLowerCase()]));
    if (attrs['http-equiv'] === 'content-security-policy' || 'charset' in attrs) ta.detachNode(n);
  }

  // Bibliothèques embarquées (puis capacités et SDK), insérées avant le code de l'outil.
  const first = head.childNodes[0] ?? null;
  for (const d of deps) {
    const content = readDependencyFile(d);
    const el = ta.createElement('script', p5.NS.HTML, [
      { name: 'data-forge-dep', value: `${d.name}@${d.version}` },
      { name: 'data-forge-sha256', value: sha256(content) },
    ]);
    ta.insertText(el, content);
    if (first) ta.insertBefore(head, el, first);
    else ta.appendChild(head, el);
  }
  if (capabilities && !isEmpty(capabilities)) {
    const block = ta.createElement('script', p5.NS.HTML, [
      { name: 'type', value: 'application/json' },
      { name: CAPS_ATTR, value: '' },
    ]);
    ta.insertText(block, capabilitiesTag(capabilities));
    const sdk = forgeSdk();
    const script = ta.createElement('script', p5.NS.HTML, [
      { name: SDK_ATTR, value: SDK_VERSION },
      { name: 'data-forge-sha256', value: sdk.sha256 },
    ]);
    ta.insertText(script, sdk.content);
    for (const el of [block, script]) {
      if (first) ta.insertBefore(head, el, first);
      else ta.appendChild(head, el);
    }
  }
  // Surveillance des erreurs : premier script du document, pour voir aussi les erreurs des scripts suivants.
  const watch = forgeWatch();
  const watcher = ta.createElement('script', p5.NS.HTML, [
    { name: WATCH_ATTR, value: WATCH_VERSION },
    { name: 'data-forge-sha256', value: watch.sha256 },
  ]);
  ta.insertText(watcher, watch.content);
  if (head.childNodes[0]) ta.insertBefore(head, watcher, head.childNodes[0]);
  else ta.appendChild(head, watcher);
  const charset = ta.createElement('meta', p5.NS.HTML, [{ name: 'charset', value: 'utf-8' }]);
  if (head.childNodes[0]) ta.insertBefore(head, charset, head.childNodes[0]);
  else ta.appendChild(head, charset);

  let out = serialize(doc);
  if (!/^\s*<!doctype/i.test(out)) out = `<!DOCTYPE html>${out}`;

  // CSP calculée sur le document final (empreintes exactes des scripts tels que le navigateur les lira).
  const csp = buildMetaCsp(policy, out);
  const located = parse(out, { sourceCodeLocationInfo: true }) as any;
  const meta = findChild(findChild(findChild(located, 'html'), 'head'), 'meta');
  const at = meta.sourceCodeLocation.endOffset;
  const injected = `<meta http-equiv="Content-Security-Policy" content="${escapeAttr(csp)}"><!-- ${banner.replace(/--/g, '—')} -->`;
  return out.slice(0, at) + injected + out.slice(at);
}
