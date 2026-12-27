import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { pidAlive } from '../src/core/fleet-supervisor.js';
import { readFleetState } from '../src/core/fleet-state-store.js';
import { fenceHomeRootedEnv } from './helpers/fence-home-env.js';
import { spawnSyncNodeJsScript } from './helpers/ts-runner.js';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const CLI_DIST = join(REPO_ROOT, 'dist', 'cli.js');
const SPAWN_ERROR_PRELOAD = pathToFileURL(join(REPO_ROOT, 'test', 'fixtures', 'fleet-supervisor-spawn-error.mjs')).href;
const homes: string[] = [];

function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'fleet-cli-spawn-'));
  homes.push(home);
  return home;
}

function cliEnv(home: string, injectSpawnError: boolean): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    BOTMUX_FENCED_RUN: '1',
    BOTMUX_TOPIC_SEARCH: '0',
    SESSION_DATA_DIR: join(home, 'data'),
  };
  fenceHomeRootedEnv(home, env);
  if (injectSpawnError) {
    env.BOTMUX_TEST_MISSING_SUPERVISOR = join(home, 'definitely-missing-supervisor');
    env.NODE_OPTIONS = [process.env.NODE_OPTIONS, `--import=${SPAWN_ERROR_PRELOAD}`].filter(Boolean).join(' ');
  } else {
    delete env.NODE_OPTIONS;
    delete env.BOTMUX_TEST_MISSING_SUPERVISOR;
  }
  return env;
}

function runCli(home: string, args: readonly string[], injectSpawnError = true) {
  return spawnSyncNodeJsScript(CLI_DIST, args, {
    env: cliEnv(home, injectSpawnError),
    encoding: 'utf8',
    // The suite launches the full CLI bundle several times. Under loaded
    // self-hosted shards, startup and login-shell probing can exceed the default
    // 30s even when the ENOENT path is correct; the Bun per-test ceiling is 180s.
    timeout: 120_000,
  });
}

function outputOf(result: ReturnType<typeof runCli>): string {
  return `${result.stdout}\n${result.stderr}`;
}

afterEach(() => {
  for (const home of homes.splice(0)) {
    try {
      const state = readFleetState(join(home, '.botmux', 'fleet-state.json'));
      if (state?.supervisorPid && pidAlive(state.supervisorPid)) {
        runCli(home, ['stop'], false);
      }
      const remaining = readFleetState(join(home, '.botmux', 'fleet-state.json'));
      if (remaining?.supervisorPid && pidAlive(remaining.supervisorPid)) {
        try { process.kill(remaining.supervisorPid, 'SIGKILL'); } catch { /* best-effort test cleanup */ }
      }
    } catch { /* best-effort test cleanup */ }
    rmSync(home, { recursive: true, force: true });
  }
});

describe('CLI supervisor spawn settlement', () => {
  it('start exits nonzero without a success banner when detached spawn gets ENOENT', () => {
    const result = runCli(makeHome(), ['start', '--allow-empty']);
    expect(result.error).toBeUndefined();
    expect(result.status, outputOf(result)).not.toBe(0);
    expect(outputOf(result)).toContain('ENOENT');
    expect(outputOf(result)).not.toMatch(/✅ (?:daemon|Dashboard) 已启动/);
  });

  it('restart exits nonzero without success or a committed restart breadcrumb', () => {
    const home = makeHome();
    const result = runCli(home, ['restart', '--allow-empty']);
    expect(result.error).toBeUndefined();
    expect(result.status, outputOf(result)).not.toBe(0);
    expect(outputOf(result)).toContain('ENOENT');
    expect(outputOf(result)).not.toContain('✅ daemon 已重启');
    const intentPath = join(home, 'data', 'restart-intent.json');
    if (existsSync(intentPath)) {
      const intent = JSON.parse(readFileSync(intentPath, 'utf8')) as { attemptState?: string };
      expect(intent.attemptState).not.toBe('committed');
    }
  });

  it('first-use dashboard bootstrap exits nonzero without printing a login URL', () => {
    const result = runCli(makeHome(), ['dashboard']);
    expect(result.error).toBeUndefined();
    expect(result.status, outputOf(result)).not.toBe(0);
    expect(outputOf(result)).toContain('ENOENT');
    expect(result.stdout).not.toMatch(/https?:\/\/\S+/);
  });
});
