import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';
import { spawnLoadedSourceWorker } from './helpers/source-worker-boot.js';
import { killProcessTree } from './helpers/process-tree.js';
import { waitForJsonFile } from './helpers/wait-for-json-file.js';

it('baselines unpersisted opencode2 resume before adjacent duplicate input so stale final cannot settle the new turn', async () => {
  const root = mkdtempSync(join(tmpdir(), 'botmux-oc2-resume-bridge-'));
  const xdgData = join(root, 'xdg-data');
  const dbDir = join(xdgData, 'opencode');
  const dbPath = join(dbDir, 'opencode.db');
  const dataDir = join(root, 'data');
  const cliPath = join(root, 'opencode2');
  const launchedPath = join(root, 'argv.json');
  const serviceStartedPath = join(root, 'service-started');
  mkdirSync(dbDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });

  const sessionId = '22222222-3333-4444-8555-666666667777';
  const nativeSessionId = 'ses_r2_resume';
  const repeatedPrompt = `<session_id>${sessionId}</session_id>\n\n继续`;
  const priorTs = Date.now() - 3_000;

  const db = openDatabaseSyncOrThrow(dbPath);
  try {
    db.exec(`
      CREATE TABLE session_v2 (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL DEFAULT 'global',
        parent_id TEXT,
        slug TEXT,
        directory TEXT NOT NULL,
        title TEXT,
        version TEXT NOT NULL DEFAULT '2.2.5',
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        time_archived INTEGER
      );
      CREATE TABLE session_message (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        type TEXT NOT NULL,
        seq INTEGER NOT NULL,
        time_created INTEGER NOT NULL,
        time_updated INTEGER NOT NULL,
        data TEXT NOT NULL
      );
    `);
    db.prepare('INSERT INTO session_v2 (id, directory, time_created, time_updated) VALUES (?, ?, ?, ?)')
      .run(nativeSessionId, root, priorTs, priorTs + 300);
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(`${nativeSessionId}-1`, nativeSessionId, 'user', 1, priorTs, priorTs,
        JSON.stringify({ text: repeatedPrompt, time: { created: priorTs } }));
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(`${nativeSessionId}-2`, nativeSessionId, 'assistant', 2, priorTs + 100, priorTs + 200,
        JSON.stringify({ finish: 'stop', time: { created: priorTs + 100, completed: priorTs + 200 }, content: [{ type: 'text', text: 'OLD ANSWER' }] }));
    db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(`${nativeSessionId}-3`, nativeSessionId, 'idle', 3, priorTs + 300, priorTs + 300,
        JSON.stringify({ outcome: 'succeeded' }));
  } finally {
    try { db.close(); } catch { /* ignore */ }
  }

  // 假 opencode2：打印真实 Composer 页脚，收到提交后先写新 user 行确认提交，延迟后再写新终态与 idle。
  const fakeCli = `#!/usr/bin/env node
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const dbPath = ${JSON.stringify(dbPath)};
const sid = ${JSON.stringify(nativeSessionId)};
const repeatedPrompt = ${JSON.stringify(repeatedPrompt)};
if (process.argv[2] === 'service' && process.argv[3] === 'start') {
  fs.writeFileSync(${JSON.stringify(serviceStartedPath)}, 'started');
  process.exit(0);
}
fs.writeFileSync(${JSON.stringify(launchedPath)}, JSON.stringify(process.argv.slice(1)));
process.stdout.write('shift+tab agents  ctrl+p commands\\n');
let handled = false;
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  if (handled || (!buf.includes('\\r') && !buf.includes('\\n'))) return;
  handled = true;
  const now = Date.now();
  const c = new DatabaseSync(dbPath);
  c.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(sid + '-4', sid, 'user', 4, now, now, JSON.stringify({ text: repeatedPrompt, time: { created: now } }));
  c.close();
  setTimeout(() => {
    const doneAt = Date.now();
    const c2 = new DatabaseSync(dbPath);
    c2.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(sid + '-5', sid, 'assistant', 5, doneAt, doneAt + 10,
        JSON.stringify({ finish: 'stop', time: { created: doneAt, completed: doneAt + 10 }, content: [{ type: 'text', text: 'NEW ANSWER' }] }));
    c2.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(sid + '-6', sid, 'idle', 6, doneAt + 20, doneAt + 20, JSON.stringify({ outcome: 'succeeded' }));
    c2.close();
  }, 1200);
});
setInterval(() => {}, 1000);
`;
  writeFileSync(cliPath, fakeCli, { mode: 0o755 });

  const { child, loaded } = spawnLoadedSourceWorker({
    cwd: resolve('.'),
    env: {
      ...process.env,
      HOME: root,
      XDG_DATA_HOME: xdgData,
      XDG_CONFIG_HOME: join(root, 'xdg-config'),
      XDG_STATE_HOME: join(root, 'xdg-state'),
      XDG_CACHE_HOME: join(root, 'xdg-cache'),
      XDG_RUNTIME_DIR: join(root, 'xdg-runtime'),
      SESSION_DATA_DIR: dataDir,
      BOTMUX_TEST_IDLE_QUIESCENCE_MS: '300',
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });

  const finals: Array<{ turnId: string; content: string }> = [];
  let stdout = '';
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => { stdout += chunk; });

  const waitForFinal = new Promise<{ turnId: string; content: string }>((resolveFinal, rejectFinal) => {
    const timer = setTimeout(() => rejectFinal(new Error(`Timed out waiting for final_output; stdout:\n${stdout}`)), 20_000);
    child.on('message', (msg: WorkerToDaemon) => {
      if (msg.type === 'final_output') {
        finals.push({ turnId: msg.turnId, content: msg.content });
        clearTimeout(timer);
        resolveFinal({ turnId: msg.turnId, content: msg.content });
      }
    });
  });

  try {
    await loaded;
    child.send({
      type: 'init',
      sessionId,
      chatId: 'oc_example',
      rootMessageId: 'om_root',
      larkAppId: 'app_example',
      larkAppSecret: 'fixture',
      workingDir: root,
      backendType: 'tmux',
      cliId: 'opencode2',
      cliVersion: '2.2.5',
      cliPathOverride: cliPath,
      resume: true,
      // 故意不传 cliSessionId，验证 worker 在预检/spawn/bridge 之前先反查锁定原生目标。
      prompt: repeatedPrompt,
      turnId: 'om_r2_next',
    } satisfies DaemonToWorker);

    const argv = await waitForJsonFile<string[]>(launchedPath, { timeoutMs: 10_000 });
    if (process.platform === 'linux') {
      expect(existsSync(serviceStartedPath)).toBe(true);
      expect(readFileSync(serviceStartedPath, 'utf8')).toBe('started');
    }
    expect(argv).toContain('--session');
    expect(argv[argv.indexOf('--session') + 1]).toBe(nativeSessionId);

    const settled = await waitForFinal;
    expect(settled).toEqual({ turnId: 'om_r2_next', content: 'NEW ANSWER' });
    expect(finals).toEqual([{ turnId: 'om_r2_next', content: 'NEW ANSWER' }]);
    expect(stdout).toContain(`OpenCode 2 bridge attached: ${nativeSessionId} offset=3`);
    expect(stdout).not.toContain(`OpenCode 2 bridge attached: ${nativeSessionId} offset=-1`);
  } finally {
    await killProcessTree(child);
    rmSync(root, { recursive: true, force: true });
  }
}, 35_000);
