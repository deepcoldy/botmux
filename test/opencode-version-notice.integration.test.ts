import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';
import { spawnLoadedSourceWorker } from './helpers/source-worker-boot.js';
import { killProcessTree } from './helpers/process-tree.js';

// `expect.poll` is a vitest-runner API: under the CI bun test leg the `vitest`
// import resolves through Bun's compat layer whose `expect` has no `poll`, so
// the file dies with `TypeError: expect.poll is not a function`. Poll with real
// timers instead; behaviour is identical on the vitest (Node) and bun engines.
async function waitForLaunchCount(readCount: () => number, expected: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (readCount() === expected) return;
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for ${expected} launch record(s)`);
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

it.each(['1.17.11', '1.17.12'])('reports the actual OpenCode %s launch to the conversation', async cliVersion => {
  const root = mkdtempSync(join(tmpdir(), 'botmux-opencode-notice-'));
  const data = join(root, 'data');
  const cli = join(root, 'opencode');
  const launched = join(root, 'argv.json');
  mkdirSync(data);
  writeFileSync(cli, `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(launched)}, JSON.stringify(process.argv.slice(2)) + '\\n');
process.stdout.write('OpenCode ready\\n');
setInterval(() => {}, 1000);
`, { mode: 0o755 });
  const launches = (): string[][] => existsSync(launched)
    ? readFileSync(launched, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line))
    : [];
  const { child, loaded } = spawnLoadedSourceWorker({
    cwd: resolve('.'), env: { ...process.env, HOME: root, SESSION_DATA_DIR: data },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const messages: WorkerToDaemon[] = [];
  child.on('message', msg => messages.push(msg as WorkerToDaemon));
  try {
    await loaded;
    child.send({
      type: 'init', sessionId: 'opencode-notice', chatId: 'oc_test', rootMessageId: 'om_root',
      larkAppId: 'app_test', larkAppSecret: 'test', workingDir: root, backendType: 'pty',
      cliId: 'opencode', cliVersion, cliPathOverride: cli, prompt: '', turnId: 'om_launch',
    } satisfies DaemonToWorker);
    await waitForLaunchCount(() => launches().length, 1, 10_000);
    const argv = launches()[0]!;
    // The product payload is the localized string. The Bun test leg's IPC
    // compat can additionally surface a transport-level user_notify frame whose
    // `message` deserializes to `{}`; count only well-formed string notices so
    // that frame cannot fail the filter. The vitest/Node leg sees no such frame.
    const launchNotices = (): string[] => messages.flatMap(msg =>
      msg.type === 'user_notify'
        && typeof msg.message === 'string'
        && msg.message.includes('--auto')
        ? [msg.message]
        : []);
    if (cliVersion === '1.17.11') {
      expect(argv).not.toContain('--auto');
      const firstNotices = launchNotices();
      expect(firstNotices).toHaveLength(1);
      expect(firstNotices[0]).toMatch(/终端|terminal/i);
      expect(firstNotices[0]).toContain('1.17.12');
      child.send({ type: 'restart', reason: 'operator' } satisfies DaemonToWorker);
      await waitForLaunchCount(() => launches().length, 2, 15_000);
      expect(launches()[1]).not.toContain('--auto');
      // The worker dedups launch notices per kind/flag/version, so the restart
      // re-runs buildArgs but does not deliver the same notice a second time.
      expect(launchNotices()).toHaveLength(1);
    } else {
      expect(argv).toContain('--auto');
      expect(launchNotices()).toEqual([]);
    }
  } finally {
    await killProcessTree(child);
    rmSync(root, { recursive: true, force: true });
  }
}, 45_000);
