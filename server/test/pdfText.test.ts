// Extraction de texte des PDF : un flux réel (police à codes octaux, sans « TJ » après certains tableaux)
// figeait le serveur par retour arrière exponentiel de l'expression régulière.
import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { extractText } from '../src/pipeline/documents.ts';

function pdf(stream: string): Buffer {
  const body = deflateSync(Buffer.from(stream, 'latin1'));
  return Buffer.concat([
    Buffer.from(`%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n2 0 obj << /Length ${body.length} /Filter /FlateDecode >> stream\n`, 'latin1'),
    body,
    Buffer.from('\nendstream endobj\n%%EOF\n', 'latin1'),
  ]);
}

describe('texte des PDF', () => {
  it('lit les opérateurs Tj et TJ', () => {
    const r = extractText(pdf('BT (Bonjour) Tj T* [(Fac) -10 (ture) -300 (ACME)] TJ ET'), 'a.pdf')!;
    expect(r.text).toBe('Bonjour\nFacture ACME');
    expect(r.pages).toBe(1);
  });

  it('ne se fige pas sur un tableau d’échappements octaux sans TJ derrière', () => {
    const parts = Array.from({ length: 60 }, (_, i) => `(\\03${i % 8}\\024)-${(i % 9) + 0.6}`).join(' ');
    const t0 = Date.now();
    const r = extractText(pdf(`BT [${parts} (\\235)] Tf [${parts}] TJ ET`), 'b.pdf')!;
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(r.text.length).toBeGreaterThan(0);
  }, 5000);
});
