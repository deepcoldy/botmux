import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { tsRunnerPrefix } from './helpers/ts-runner.js';

let home: string;
let config: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'botmux-selected-logs-'));
  config = join(home, '.botmux');
  mkdirSync(config);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function cli(...options: string[]) {
  const { command, prefixArgs } = tsRunnerPrefix();
  return spawnSync(command, [...prefixArgs, resolve('src/cli.ts'), 'logs', ...options], {
    encoding: 'utf8', timeout: 20_000,
    env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home,
      SESSION_DATA_DIR: join(home, 'data'), BOTS_CONFIG: join(config, 'bots.json') },
  });
}

beforeEach(() => {
  const logs = join(config, 'logs');
  mkdirSync(logs);
  writeFileSync(join(config, 'bots.json'), JSON.stringify([
    { larkAppId: 'cli_a', larkAppSecret: 'dummy' }, { larkAppId: 'cli_b', larkAppSecret: 'dummy' },
  ]));
  writeFileSync(join(logs, 'daemon-0-out.log'), 'member A fixture\n');
  writeFileSync(join(logs, 'daemon-1-out.log'), 'member B fixture\n');
});

it.skipIf(process.platform === 'win32')('reads only the explicitly selected app including the equals spelling', () => {
  for (const selection of [['--bot=cli_b'], ['--bot', 'cli_b'], ['--bot', '1']]) {
    const result = cli('--no-follow', ...selection);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('member B fixture');
    expect(result.stdout).not.toContain('member A fixture');
  }
  const all = cli('--no-follow');
  expect(all.stdout).toContain('member A fixture');
  expect(all.stdout).toContain('member B fixture');
}, 60_000);

it.skipIf(process.platform === 'win32').each([
  ['--bot'], ['--bot='], ['--bot', '1', '--bot=0'], ['--bot', '1', '--bot'], ['--bot=unconfigured'], ['--bot=-1'],
])('rejects an incomplete or repeated selection before opening member logs: %s', (...selection) => {
  const result = cli('--no-follow', ...selection);
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('--bot');
  expect(result.stdout).not.toContain('fixture');
}, 30_000);
