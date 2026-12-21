import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { spawnNodeTsScript } from './helpers/ts-runner.js';
import { killProcessTree } from './helpers/process-tree.js';

async function waitForJsonFile<T>(
  filePath: string,
  worker: ReturnType<typeof spawnNodeTsScript>,
  getLogs: () => string,
  timeoutMs = 25_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastParseError: string | undefined;
  while (true) {
    try {
      const raw = readFileSync(filePath, 'utf8');
      if (raw.trim().length > 0) {
        return JSON.parse(raw) as T;
      }
      lastParseError = 'empty file';
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') {
        // Runner has not published the record file yet.
      } else if (err instanceof SyntaxError) {
        lastParseError = err.message;
      } else {
        throw err;
      }
    }
    if (worker.exitCode !== null) {
      const detail = lastParseError ? ` (last parse error: ${lastParseError})` : '';
      const logs = getLogs();
      throw new Error(
        `worker exited (code=${worker.exitCode}) before writing valid JSON to ${filePath}${detail}${logs ? `\n${logs}` : ''}`,
      );
    }
    if (Date.now() >= deadline) {
      const detail = lastParseError ? ` (last parse error: ${lastParseError})` : '';
      const logs = getLogs();
      throw new Error(
        `timed out after ${timeoutMs}ms waiting for valid JSON at ${filePath}${detail}${logs ? `\n${logs}` : ''}`,
      );
    }
    await new Promise(resolveWait => setTimeout(resolveWait, 25));
  }
}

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
import { renameSync, writeFileSync } from 'node:fs';
const recordPath = ${JSON.stringify(recordPath)};
const tmpPath = \`\${recordPath}.\${process.pid}.tmp\`;
writeFileSync(tmpPath, JSON.stringify(process.argv.slice(2)));
renameSync(tmpPath, recordPath);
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
        backendType: 'tmux', prompt: '', turnId: 'om_test', larkAppId: 'app_test', larkAppSecret: 'test',
        envUnset: ['ATOMCODE_HOME'],
      });

      const argv = await waitForJsonFile<string[]>(recordPath, worker, () => logs);
      expect(argv[argv.indexOf('--data-dir') + 1]).toBe(realpathSync(join(home, '.atomcode')));
      expect(argv[argv.indexOf('--data-dir') + 1]).not.toBe(ambientHome);
    } finally {
      if (worker) await killProcessTree(worker);
      rmSync(root, { recursive: true, force: true });
    }
  }, 45_000);
});
