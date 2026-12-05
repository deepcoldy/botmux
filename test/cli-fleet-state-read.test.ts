import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { tsRunnerPrefix } from './helpers/ts-runner.js';

let home: string;
let config: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'botmux-fleet-status-'));
  config = join(home, '.botmux');
  mkdirSync(config);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function cli(...options: string[]) {
  const { command, prefixArgs } = tsRunnerPrefix();
  return spawnSync(command, [...prefixArgs, resolve('src/cli.ts'), 'status', ...options], {
    encoding: 'utf8', timeout: 20_000,
    env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home,
      SESSION_DATA_DIR: join(home, 'data'), BOTS_CONFIG: join(config, 'bots.json') },
  });
}

it.each(['{"procs":', '{"unexpected":true}'])('reports an unreadable recorded state without recommending a second start', contents => {
  const file = join(config, 'fleet-state.json');
  writeFileSync(file, contents);
  const result = cli();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('fleet-state.json');
  expect(result.stdout + result.stderr).not.toContain('botmux start');
  expect(readFileSync(file, 'utf8')).toBe(contents);
}, 30_000);

it('keeps the offline result for a first launch and for a valid, empty fleet record', () => {
  const before = cli();
  expect(before.status, before.stderr).toBe(0);
  expect(before.stdout).toContain('botmux start');
  writeFileSync(join(config, 'fleet-state.json'), JSON.stringify({ procs: [] }));
  const stopped = cli();
  expect(stopped.status, stopped.stderr).toBe(0);
  expect(stopped.stdout).toBe(before.stdout);
}, 60_000);

it('reports a registry path which exists but cannot be read as a file', () => {
  mkdirSync(join(config, 'fleet-state.json'));
  const result = cli();
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('fleet-state.json');
  expect(result.stdout + result.stderr).not.toContain('botmux start');
}, 30_000);
