import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSyncTsScript } from './helpers/ts-runner.js';

let home: string;
let configFile: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'botmux-session-temp-cli-'));
  configFile = join(home, 'config.json');
  mkdirSync(join(home, '.botmux', 'data'), { recursive: true });
  writeFileSync(configFile, JSON.stringify({ keep: { nested: true } }));
  writeFileSync(join(home, 'bots.json'), '[]');
  env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    SESSION_DATA_DIR: join(home, '.botmux', 'data'),
    BOTMUX_GLOBAL_CONFIG_FILE: configFile,
    BOTS_CONFIG: join(home, 'bots.json'),
    BOTMUX_NO_CLAIM: '1',
  };
});

afterEach(() => { rmSync(home, { recursive: true, force: true }); });

function cli(...args: string[]) {
  return spawnSyncTsScript(resolve('src/cli.ts'), ['session-tmp', ...args], {
    env, encoding: 'utf8', timeout: 30_000,
  });
}

function saved(): Record<string, any> {
  return JSON.parse(readFileSync(configFile, 'utf8'));
}

describe('session-tmp CLI', () => {
  it('writes, reports and clears both settings without losing unrelated config', () => {
    const custom = join(home, 'data-disk', 'session-tmp');
    mkdirSync(custom, { recursive: true, mode: 0o700 });
    for (const args of [['root', custom], ['idle-max-days', '7']] as const) {
      const result = cli(...args);
      expect(result.status, String(result.stderr)).toBe(0);
    }
    expect(saved()).toMatchObject({
      keep: { nested: true }, sessionTmpRoot: custom,
      sessionTmpRootHistory: [custom], sessionTmpIdleMaxDays: 7,
    });

    expect(cli('root', join(home, '.cache', 'botmux', 'session-tmp')).status).toBe(0);
    expect(cli('idle-max-days', '0').status).toBe(0);
    expect(saved().sessionTmpRoot).toBeUndefined();
    expect(saved().sessionTmpIdleMaxDays).toBeUndefined();
    expect(saved().sessionTmpRootHistory).toEqual([custom]);
    const status = cli('status');
    expect(status.status).toBe(0);
    expect(String(status.stdout)).toContain('sessionTmpIdleMaxDays: 0');
  });

  it('rejects BOTMUX_HOME without changing the existing document', () => {
    const before = readFileSync(configFile, 'utf8');
    const result = cli('root', join(home, '.botmux', 'scratch'));
    expect(result.status).toBe(1);
    expect(String(result.stderr)).toContain('invalid_sessionTmpRoot');
    expect(readFileSync(configFile, 'utf8')).toBe(before);
  });
});
