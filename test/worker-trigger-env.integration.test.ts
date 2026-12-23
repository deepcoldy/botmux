import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { spawnNodeTsScript } from './helpers/ts-runner.js';
import { killProcessTree } from './helpers/process-tree.js';
import { readJsonLines } from './helpers/read-json-lines.js';
import type { DaemonToWorker } from '../src/types.js';

it('injects separate request keys into concurrent harnesses and keeps the default for ordinary sessions', async () => {
  const root = mkdtempSync(join(tmpdir(), 'botmux-trigger-env-worker-'));
  const fixtures = ([
    ['codex', 'fixture-tenant-a'],
    ['codex', 'fixture-tenant-b'],
    ['claude-code', 'fixture-tenant-c'],
    ['codex', undefined],
  ] as const).map(([cliId, key], index) => {
    const home = join(root, String(index));
    const report = join(home, 'invocations.jsonl');
    const cli = join(home, `fake-${cliId}`);
    mkdirSync(home);
    writeFileSync(cli, `#!/usr/bin/env node
const fs = require('node:fs');
const argv = process.argv.slice(2);
if (argv.includes('--version')) { console.log(${JSON.stringify(cliId === 'codex' ? 'codex-cli 0.1.0' : '2.1.0 (Claude Code)')}); process.exit(0); }
if (argv.includes('--help')) { process.exit(0); }
fs.appendFileSync(${JSON.stringify(report)}, JSON.stringify({ key: process.env.PROVIDER_API_KEY, argv }) + '\\n');
process.stdin.resume();
setInterval(() => {}, 1000);
`, { mode: 0o700 });
    const child = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'), stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: { ...process.env, HOME: home, CODEX_HOME: join(home, '.codex'), SESSION_DATA_DIR: home,
        PROVIDER_API_KEY: 'fixture-platform', BOTMUX_TIME_SCALE: '0.05' },
    });
    const logs: string[] = [];
    child.on('message', message => logs.push(JSON.stringify(message)));
    child.stdout?.on('data', chunk => logs.push(String(chunk)));
    child.stderr?.on('data', chunk => logs.push(String(chunk)));
    const exited = new Promise<void>(done => child.once('exit', () => done()));
    const sessionId = randomUUID();
    child.send({ type: 'init', sessionId, chatId: `http_async_${sessionId}`, rootMessageId: '', workingDir: home,
      cliId, cliPathOverride: cli, backendType: 'tmux', prompt: '', apiOnly: true,
      larkAppId: 'fixture-bot', larkAppSecret: '', ...(key ? { triggerEnv: { PROVIDER_API_KEY: key } } : {}),
    } satisfies DaemonToWorker);
    return { child, exited, key, logs, report };
  });

  try {
    await Promise.all(fixtures.map(async ({ child, key, logs, report }) => {
      const invocations = () => readJsonLines<{ key: string; argv: string[] }>(report);
      const deadline = Date.now() + 30_000;
      while (!invocations().length && child.exitCode === null && Date.now() < deadline) {
        await new Promise(done => setTimeout(done, 50));
      }
      const launch = invocations()[0];
      expect(launch, logs.join('\n')).toBeDefined();
      expect(launch?.key).toBe(key ?? 'fixture-platform');
      if (key) {
        expect(launch?.argv.join('\n')).not.toContain(key);
        expect(logs.join('\n')).not.toContain(key);
      }
    }));
  } finally {
    await Promise.all(fixtures.map(async ({ child, exited }) => {
      if (child.connected) child.send({ type: 'close' }, () => {});
      const timer = setTimeout(() => { void killProcessTree(child); }, 3000);
      try { await exited; } finally { clearTimeout(timer); }
    }));
    rmSync(root, { recursive: true, force: true });
  }
}, 45_000);
