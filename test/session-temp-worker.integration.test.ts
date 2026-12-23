import type { ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { attachTargetPersistenceAck, spawnNodeTsScript } from './helpers/ts-runner.js';
import { envWithPrivateLegacyTmuxProbe } from './helpers/tmux-fence.js';
import type { DaemonToWorker } from '../src/types.js';
import { FAKE_PI_SUBMIT_READY_EMIT } from './helpers/fake-pi-submit-ready.js';

const fixtures: { root: string; child: ChildProcess; cliObservation: string }[] = [];
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
function hasCompleteJson(path: string): boolean {
  if (!existsSync(path)) return false;
  try {
    JSON.parse(readFileSync(path, 'utf8'));
    return true;
  } catch {
    // Child processes create the file before their atomic-ish write is visible
    // to this polling parent; wait for a complete observation, not existence.
    return false;
  }
}
// Real bun worker cold-start (loading the full worker module + deps) can exceed
// 15s on a contended GitHub-hosted runner. This budget only waits for the init
// observation files; the assertions cover temp-dir mapping, not startup speed.
async function until(check: () => boolean, logs: string[], timeout = 60_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${logs.join('')}`);
    await pause(20);
  }
}
afterEach(async () => {
  for (const { root, child, cliObservation } of fixtures.splice(0)) {
    if (child.connected) try { child.send({ type: 'close' }, () => {}); } catch { /* exiting */ }
    await until(() => child.exitCode !== null || child.signalCode !== null, [], 3000).catch(() => child.kill('SIGKILL'));
    await until(() => child.exitCode !== null || child.signalCode !== null, [], 3000);
    if (hasCompleteJson(cliObservation)) {
      const { pid, TMPDIR } = JSON.parse(readFileSync(cliObservation, 'utf8'));
      try { process.kill(pid, 'SIGKILL'); } catch { /* already reaped */ }
      // The short root lives outside this fixture. Remove only its own alias,
      // after the worker has stopped, without touching other sessions' roots.
      const alias = dirname(dirname(TMPDIR));
      if (lstatSync(alias, { throwIfNoEntry: false })?.isSymbolicLink()
        && realpathSync(alias).startsWith(`${realpathSync(root)}/`)) {
        unlinkSync(alias);
      }
    }
    rmSync(root, { recursive: true, force: true });
  }
});

describe('real worker session temp injection', () => {
  it.each([
    { mode: 'inherit', pinned: false },
    { mode: 'strict', pinned: false },
    { mode: 'inherit', pinned: true },
  ] as const)('pins worker and CLI temp directories with $mode environment (pinned=$pinned)', async ({ mode, pinned }) => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-worker-temp-'));
    const dataDir = join(root, '.botmux', 'data');
    const ambientTemp = join(root, 'ambient');
    const customTemp = join(root, 'data-disk', 'session-tmp');
    mkdirSync(dataDir, { recursive: true, mode: 0o700 }); mkdirSync(ambientTemp);
    if (pinned) {
      mkdirSync(customTemp, { recursive: true, mode: 0o700 });
      // Once init pins the root, a later bad global edit must not move this worker.
      writeFileSync(join(root, 'config.json'), JSON.stringify({ sessionTmpRoot: 'relative-after-pin' }));
    }
    const cliObservation = join(root, 'cli-env.json');
    const workerObservation = join(root, 'worker-env.json');
    const cli = join(root, 'fake-pi');
    writeFileSync(cli, `#!/usr/bin/env node
${FAKE_PI_SUBMIT_READY_EMIT}
const fs = require('node:fs');
if (process.argv.includes('--version')) { console.log('pi 0.1.0'); process.exit(0); }
fs.writeFileSync(${JSON.stringify(cliObservation)}, JSON.stringify({ pid: process.pid, TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP, tmpdir: require('node:os').tmpdir() }));
process.stdin.resume();
process.stdout.write('Ready\\n');
setInterval(() => {}, 1000);
`);
    chmodSync(cli, 0o755);
    const logs: string[] = [];
    const child = spawnNodeTsScript(resolve('test/fixtures/session-temp-worker-probe.ts'), [], {
      cwd: resolve('.'), stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: envWithPrivateLegacyTmuxProbe(root, { ...process.env, HOME: root, USERPROFILE: root, SESSION_DATA_DIR: dataDir,
        TMPDIR: ambientTemp, TMP: ambientTemp, TEMP: ambientTemp,
        BOTMUX_GLOBAL_CONFIG_FILE: join(root, 'config.json'),
        SESSION_TEMP_CLI_OBSERVATION: cliObservation, SESSION_TEMP_WORKER_OBSERVATION: workerObservation,
        BOTMUX_SESSION_ID: 'temp-env-probe', BOTMUX_TIME_SCALE: '0.05',
        LARK_APP_ID: 'app_temp_test', LARK_APP_SECRET: 'fixture-only',
      }),
    });
    fixtures.push({ root, child, cliObservation });
    attachTargetPersistenceAck(child);
    child.stdout?.on('data', chunk => logs.push(chunk.toString()));
    child.stderr?.on('data', chunk => logs.push(chunk.toString()));
    child.on('message', msg => logs.push(JSON.stringify(msg)));
    child.send({ type: 'init', sessionId: 'temp-env-probe', chatId: 'oc_temp', rootMessageId: 'om_temp',
      sessionTmpRoot: pinned ? customTemp : undefined,
      workingDir: dataDir, cliId: 'pi', cliPathOverride: cli, backendType: 'tmux', prompt: '',
      envPolicy: { mode }, larkAppId: 'app_temp_test', larkAppSecret: 'fixture-only',
    } satisfies DaemonToWorker);
    await until(() => hasCompleteJson(workerObservation) && hasCompleteJson(cliObservation), logs);
    const profile = createHash('sha256').update(resolve(dataDir)).digest('hex').slice(0, 8);
    const key = createHash('sha256').update('temp-env-probe').digest('hex').slice(0, 16);
    const expected = join(pinned ? customTemp : join(root, '.cache', 'botmux', 'session-tmp'), profile, key);
    const worker = JSON.parse(readFileSync(workerObservation, 'utf8'));
    for (const file of [workerObservation, cliObservation]) {
      const observation = JSON.parse(readFileSync(file, 'utf8'));
      expect(observation).toMatchObject({ TMPDIR: worker.TMPDIR, TMP: worker.TMPDIR, TEMP: worker.TMPDIR, tmpdir: worker.TMPDIR });
      // Both processes must use the same lexical path while retaining the
      // profile/session-specific physical backing directory.
      expect(realpathSync(observation.TMPDIR)).toBe(realpathSync(expected));
      if (typeof process.getuid === 'function') {
        expect(Buffer.byteLength(join(observation.TMPDIR, '.org.chromium.Chromium.XXXXXX', 'SingletonSocket'))).toBeLessThan(104);
      }
    }
    expect(existsSync(expected)).toBe(true);
  }, 120_000);
});
