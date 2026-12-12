import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Base en mémoire, répertoire de données temporaire, LLM simulé : aucun appel externe pendant les tests.
process.env.FORGE_DB = ':memory:';
process.env.FORGE_DATA_DIR = mkdtempSync(join(tmpdir(), 'forge-test-'));
process.env.FORGE_LLM_PROVIDER = 'mock';
process.env.FORGE_SECRET = 'secret-de-test';
