import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadBunCompatibleDotenv } from '../src/core/plugins/dotenv-compat.js';

const roots: string[] = [];
const keys = ['NODE_ENV', 'DOTENV_BASE', 'DOTENV_LOCAL', 'DOTENV_MODE', 'DOTENV_MODE_LOCAL', 'DOTENV_PRECEDENCE',
  'DOTENV_BASE_VALUE', 'DOTENV_EXPANDED', 'DOTENV_BRACED', 'DOTENV_ESCAPED'];
function fixture(mode: string): string {
  const root = mkdtempSync(join(tmpdir(), 'plugin-dotenv-compat-'));
  roots.push(root);
  vi.stubEnv('NODE_ENV', mode);
  writeFileSync(join(root, '.env'), 'DOTENV_BASE=base\nDOTENV_PRECEDENCE=base\nDOTENV_BASE_VALUE=base\nDOTENV_EXPANDED=$DOTENV_BASE_VALUE-expanded\nDOTENV_BRACED=${DOTENV_BASE_VALUE}-braced\nDOTENV_ESCAPED=hello\\$DOTENV_BASE_VALUE\n');
  writeFileSync(join(root, '.env.local'), 'DOTENV_LOCAL=local\nDOTENV_PRECEDENCE=local\n');
  writeFileSync(join(root, `.env.${mode}`), `DOTENV_MODE=${mode}\nDOTENV_PRECEDENCE=${mode}\n`);
  writeFileSync(join(root, `.env.${mode}.local`), 'DOTENV_MODE_LOCAL=mode-local\nDOTENV_PRECEDENCE=mode-local\n');
  return root;
}

describe('Bun-compatible plugin dotenv loading', () => {
  afterEach(() => {
    for (const key of keys) delete process.env[key];
    vi.unstubAllEnvs();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it('uses development files in increasing precedence while inherited values win', () => {
    const root = fixture('development');
    vi.stubEnv('DOTENV_PRECEDENCE', 'parent');
    vi.stubEnv('DOTENV_BASE_VALUE', 'parent');
    loadBunCompatibleDotenv(root);
    expect(process.env).toMatchObject({
      DOTENV_BASE: 'base', DOTENV_LOCAL: 'local', DOTENV_MODE: 'development',
      DOTENV_MODE_LOCAL: 'mode-local', DOTENV_PRECEDENCE: 'parent',
      DOTENV_BASE_VALUE: 'parent', DOTENV_EXPANDED: 'parent-expanded',
      DOTENV_BRACED: 'parent-braced', DOTENV_ESCAPED: 'hello$DOTENV_BASE_VALUE',
    });
  });

  it('uses test-local files and deliberately excludes the generic local file', () => {
    const root = fixture('test');
    loadBunCompatibleDotenv(root);
    expect(process.env).toMatchObject({
      DOTENV_BASE: 'base', DOTENV_MODE: 'test', DOTENV_MODE_LOCAL: 'mode-local',
      DOTENV_PRECEDENCE: 'mode-local', DOTENV_EXPANDED: 'base-expanded',
      DOTENV_BRACED: 'base-braced', DOTENV_ESCAPED: 'hello$DOTENV_BASE_VALUE',
    });
    expect(process.env.DOTENV_LOCAL).toBeUndefined();
  });
});
