import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { tsRunnerPrefix } from './helpers/ts-runner.js';

it.skipIf(process.platform === 'win32').each(['fleet', 'single bot'] as const)(
  'follows later-created member output in the configured %s scope', async scope => {
    const home = mkdtempSync(join(tmpdir(), 'botmux-fleet-follow-'));
    const config = join(home, '.botmux');
    const logs = join(config, 'logs');
    mkdirSync(logs, { recursive: true });
    const bots = join(config, 'bots.json');
    writeFileSync(bots, JSON.stringify([
      { larkAppId: 'cli_first', larkAppSecret: 'dummy' }, { larkAppId: 'cli_second', larkAppSecret: 'dummy' },
    ]));
    const log = (name: string, contents: string) => writeFileSync(join(logs, 'daemon-' + name + '.log'), contents + '\n');
    log('0-out', 'first member ready');
    log('0-err', '');
    if (scope === 'single bot') log('1-out', 'second member ready');
    let child: ChildProcessWithoutNullStreams | undefined;
    try {
      const { command, prefixArgs } = tsRunnerPrefix();
      const selection = scope === 'single bot' ? ['--bot', '1'] : [];
      child = spawn(command, [...prefixArgs, resolve('src/cli.ts'), 'logs', '--lines', '10', ...selection], {
        detached: true, env: { PATH: process.env.PATH, HOME: home, SESSION_DATA_DIR: join(config, 'data'), BOTS_CONFIG: bots },
      });
      let output = '', stderr = '';
      child.stdout.on('data', chunk => { output += String(chunk); });
      child.stderr.on('data', chunk => { stderr += String(chunk); });
      const waitForOutput = async (marker: string, timeoutMs: number) => {
        const until = Date.now() + timeoutMs;
        while (!output.includes(marker)) {
          if (child?.exitCode != null || child?.signalCode || Date.now() >= until) {
            throw new Error(`Missing ${marker}; stdout: ${output}; stderr: ${stderr}`);
          }
          await new Promise(done => setTimeout(done, 100));
        }
      };
      await waitForOutput(scope === 'fleet' ? 'first member ready' : 'second member ready', 45_000);
      // FleetSupervisor opens these files when the member starts.
      if (scope === 'fleet') log('1-out', 'second member ready');
      log('1-err', 'second member startup diagnostic');
      await waitForOutput('second member startup diagnostic', 12_000);
      expect(output).toContain('second member ready');
      if (scope === 'single bot') expect(output).not.toContain('first member ready');
    } finally {
      if (child?.pid && child.exitCode == null && child.signalCode == null) {
        const closed = once(child, 'close');
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already finished */ }
        await closed;
      }
      rmSync(home, { recursive: true, force: true });
    }
  }, 70_000,
);
