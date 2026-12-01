import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';
import { spawnLoadedSourceWorker } from './helpers/source-worker-boot.js';
import { killProcessTree } from './helpers/process-tree.js';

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
    await expect.poll(() => launches().length, { timeout: 10_000 }).toBe(1);
    const argv = launches()[0]!;
    const notices = () => messages.filter(msg => msg.type === 'user_notify' && msg.message.includes('--auto'));
    if (cliVersion === '1.17.11') {
      expect(argv).not.toContain('--auto');
      expect(notices()).toHaveLength(1);
      expect(notices()[0]).toMatchObject({ message: expect.stringMatching(/终端|terminal/i) });
      expect(notices()[0]).toMatchObject({ message: expect.stringContaining('1.17.12') });
      child.send({ type: 'restart', reason: 'operator' } satisfies DaemonToWorker);
      await expect.poll(() => launches().length, { timeout: 15_000 }).toBe(2);
      expect(launches()[1]).not.toContain('--auto');
      expect(notices()).toHaveLength(1);
    } else {
      expect(argv).toContain('--auto');
      expect(notices()).toEqual([]);
    }
  } finally {
    await killProcessTree(child);
    rmSync(root, { recursive: true, force: true });
  }
}, 45_000);
