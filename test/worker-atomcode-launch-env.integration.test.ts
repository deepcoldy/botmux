import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { spawnNodeTsScript } from './helpers/ts-runner.js';
import { killProcessTree } from './helpers/process-tree.js';

/** Real worker → adapter → PTY runner launch: argv construction must see the
 *  same envUnset removals that the eventual native child environment applies. */
describe('AtomCode worker launch environment', () => {
  it('passes envUnset through the worker before resolving runner --data-dir', async () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-worker-env-'));
    const dataDir = join(root, 'data');
    const home = join(root, 'home');
    const ambientHome = join(root, 'ambient-atomcode');
    const runnerPath = join(root, 'fake-runner.mjs');
    const recordPath = join(root, 'runner-argv.json');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(home, { recursive: true });
    writeFileSync(runnerPath, `
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify(process.argv.slice(2)));
process.stdout.write('AtomCode runner ready\\n›\\n');
setInterval(() => {}, 1000);
`);

    const sessionId = 'atomcode-env-unset-worker';
    let logs = '';
    let worker: ReturnType<typeof spawnNodeTsScript> | undefined;
    try {
      worker = spawnNodeTsScript(resolve('src/worker.ts'), [], {
        cwd: resolve('.'),
        env: {
          ...process.env,
          NODE_ENV: 'test',
          SESSION_DATA_DIR: dataDir,
          BOTMUX_SESSION_ID: sessionId,
          HOME: home,
          ATOMCODE_HOME: ambientHome,
          BOTMUX_TEST_ATOMCODE_RUNNER_PATH: runnerPath,
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      worker.stdout?.on('data', chunk => { logs += chunk.toString(); });
      worker.stderr?.on('data', chunk => { logs += chunk.toString(); });
      worker.send({
        type: 'init', sessionId, chatId: 'oc_test', rootMessageId: 'om_root',
        workingDir: dataDir, cliId: 'atomcode', cliPathOverride: '/bin/true',
        backendType: 'pty', prompt: '', turnId: 'om_test', larkAppId: 'app_test', larkAppSecret: 'test',
        envUnset: ['ATOMCODE_HOME'],
      });

      const deadline = Date.now() + 15_000;
      while (!existsSync(recordPath)) {
        if (worker.exitCode !== null || Date.now() >= deadline) {
          throw new Error(logs || 'worker exited before launching AtomCode runner');
        }
        await new Promise(resolveWait => setTimeout(resolveWait, 25));
      }
      const argv = JSON.parse(readFileSync(recordPath, 'utf8')) as string[];
      expect(argv[argv.indexOf('--data-dir') + 1]).toBe(realpathSync(join(home, '.atomcode')));
      expect(argv[argv.indexOf('--data-dir') + 1]).not.toBe(ambientHome);
    } finally {
      if (worker) await killProcessTree(worker);
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
