import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { readSecret, secretStatus } from '../src/core/secrets.ts';

const dir = mkdtempSync(join(tmpdir(), 'forge-env-'));
const file = join(dir, '.env');
process.env.FORGE_ENV_FILE = file;
const pause = () => new Promise((r) => setTimeout(r, 1100));

afterAll(() => {
  delete process.env.FORGE_ENV_FILE;
  rmSync(dir, { recursive: true, force: true });
});

describe('secrets des connecteurs', () => {
  it('un secret ajouté au .env sert sans redémarrer ; seuls les noms CONNECTOR_… sont lus', async () => {
    writeFileSync(file, 'AUTRE=1\n');
    expect(secretStatus('CONNECTOR_TARDIF_ID')).toMatchObject({ ok: false });
    await pause();
    writeFileSync(file, 'CONNECTOR_TARDIF_ID=client-42\nFORGE_SECRET=ne-doit-pas-servir\n');
    await pause();
    expect(secretStatus('CONNECTOR_TARDIF_ID')).toEqual({ ok: true });
    expect(readSecret('CONNECTOR_TARDIF_ID')).toBe('client-42');
    expect(process.env.CONNECTOR_TARDIF_ID).toBeUndefined(); // lu à la demande, pas recopié dans l'environnement
    expect(secretStatus('FORGE_SECRET')).toMatchObject({ ok: false });
  });
});
