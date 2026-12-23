import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSyncTsEvalWithRepoImports } from './helpers/ts-runner.js';

// Real CLI/i18n/config readers. Only an owned file/directory is supplied as I/O.
// Observe exit; never replace process.exit, readGlobalConfig or daemon admission.
let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'botmux-cli-locale-')); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });
const marker = 'CLI_LOCALE_CAPACITY_OBSERVATION:';
function run(configPath: string, flags: string[] = []) {
  const source = `
    import { resolve } from 'node:path';
    import { getDefaultLocale } from './src/i18n/index.js';
    import { readGlobalConfig } from './src/global-config.js';
    process.argv = [process.execPath, resolve('src/cli.ts'), 'plugin', 'list', ...${JSON.stringify(flags)}];
    process.on('exit', () => {
      let normalRefused = false, strictRefused = false;
      try { readGlobalConfig(); } catch { normalRefused = true; }
      try { readGlobalConfig({ strict: true }); } catch { strictRefused = true; }
      console.error(${JSON.stringify(marker)} + JSON.stringify({ locale: getDefaultLocale(), normalRefused, strictRefused }));
    });
    await import('./src/cli.ts');
  `;
  const child = spawnSyncTsEvalWithRepoImports(source, {
    env: { ...process.env, HOME: home, BOTMUX_GLOBAL_CONFIG_FILE: configPath },
    encoding: 'utf8', timeout: 60_000,
  });
  expect(child.error).toBeUndefined();
  const observations = String(child.stderr).split('\n').filter(line => line.startsWith(marker));
  expect(observations).toHaveLength(1);
  return { child, observed: JSON.parse(observations[0].slice(marker.length)), stderr: String(child.stderr) };
}

describe('CLI UI locale is convenience, not capacity admission', () => {
  it('retains a valid global locale and valid configuration', () => {
    const path = join(home, 'config.json');
    writeFileSync(path, JSON.stringify({ lang: 'en', executionConcurrency: { enabled: true, totalPerBot: 1 } }));
    const before = readFileSync(path);
    const result = run(path);
    expect(result.child.status, result.stderr).toBe(0);
    expect(result.observed).toEqual({ locale: 'en', normalRefused: false, strictRefused: false });
    expect(readFileSync(path)).toEqual(before);
  });
  it.each([{ flags: [] as string[], locale: 'zh' }, { flags: ['--lang=en'], locale: 'en' }])('unavailable locale read leaves $locale and no cached capacity fallback', ({ flags, locale }) => {
    const path = join(home, 'unreadable-config'); mkdirSync(path);
    const result = run(path, flags);
    expect(result.child.status, result.stderr).toBe(0);
    expect(result.observed).toEqual({ locale, normalRefused: true, strictRefused: true });
    expect(result.stderr).toContain('UI locale unavailable');
  });
  it('invalid capacity is not repaired or cached by a successful read-only CLI command', () => {
    const path = join(home, 'config.json');
    writeFileSync(path, JSON.stringify({ lang: 'en', executionConcurrency: { enabled: 'invalid' } }));
    const before = readFileSync(path);
    const result = run(path);
    expect(result.child.status, result.stderr).toBe(0);
    expect(result.observed).toEqual({ locale: 'en', normalRefused: true, strictRefused: true });
    expect(result.stderr).toContain('candidate refused');
    expect(result.stderr).toContain('invalid executionConcurrency');
    expect(readFileSync(path)).toEqual(before);
  });
  it('explicit lang still overrides a valid configured locale', () => {
    const path = join(home, 'config.json'); writeFileSync(path, JSON.stringify({ lang: 'en' }));
    const result = run(path, ['--lang=zh']);
    expect(result.child.status, result.stderr).toBe(0);
    expect(result.observed).toEqual({ locale: 'zh', normalRefused: false, strictRefused: false });
  });
});
