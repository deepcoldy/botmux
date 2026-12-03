import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { cursorSessionHookCommand, cursorUsageHookCommand } from '../src/adapters/hook-command.js';
import { TmuxBackend } from '../src/adapters/backend/tmux-backend.js';
import { installCursorUsageHook } from '../src/services/cursor-usage-hook.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';
import { spawnTsScript } from './helpers/ts-runner.js';
import { killWorkerTmuxSession, workerTmuxArgs } from './helpers/worker-tmux-session.js';

it.skipIf(process.platform === 'win32').each([
  { backendType: 'pty', resume: false, reattach: false },
  { backendType: 'tmux', resume: false, reattach: false },
  { backendType: 'tmux', resume: true, reattach: false },
  { backendType: 'tmux', resume: false, reattach: true },
] as const)('binds a Cursor chat via $backendType without an open database (resume=$resume, reattach=$reattach)', async ({ backendType, resume, reattach }) => {
  const root = mkdtempSync(join(tmpdir(), 'bmx-cursor-hook-'));
  const dataDir = join(root, 'data');
  const cwd = join(root, 'workspace');
  const fakeCli = join(root, 'cursor-agent');
  const chatId = '12345678-1234-4234-8234-123456789abc';
  const prompt = 'Reply to the isolated hook test';
  const turnId = 'om_cursor_hook_first';
  const sessionId = randomUUID();
  mkdirSync(dataDir);
  mkdirSync(cwd);
  installCursorUsageHook(join(root, '.cursor', 'hooks.json'), cursorUsageHookCommand(), cursorSessionHookCommand());
  // No store.db is created or held open, so the only way to see the ID is the
  // installed hook. Create the transcript after that hook returns, as Cursor
  // can when the first turn starts before its transcript exists.
  writeFileSync(fakeCli, `#!/usr/bin/env node
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { spawnSync } = require('node:child_process');
if (process.argv.includes('--version')) { console.log('2026.11.22-e9042b2'); process.exit(0); }
const chatId = ${JSON.stringify(chatId)};
if (${resume} && process.argv[process.argv.indexOf('--resume') + 1] !== chatId) throw new Error('Expected the exact resume ID');
const prompt = process.argv.at(-1);
const userDir = ${JSON.stringify(root)};
writeFileSync(join(userDir, 'started'), '', { flag: 'wx' });
const { hooks } = JSON.parse(readFileSync(join(userDir, '.cursor', 'hooks.json'), 'utf8'));
function submit() {
const hook = spawnSync('/bin/sh', ['-c', hooks.beforeSubmitPrompt[0].command], {
  input: JSON.stringify({ hook_event_name: 'beforeSubmitPrompt', conversation_id: chatId, prompt }),
  encoding: 'utf8',
});
if (hook.status !== 0) throw new Error(hook.stderr);
setTimeout(() => {
  const folder = join(userDir, '.cursor', 'projects', 'isolated', 'agent-transcripts', chatId);
  mkdirSync(folder, { recursive: true });
  const rows = [
    { role: 'user', message: { content: [{ type: 'text', text: prompt }] } },
    { role: 'assistant', message: { content: [{ type: 'text', text: 'HOOK_REPLY' }] } },
  ];
  writeFileSync(join(folder, chatId + '.jsonl'), rows.map(row => JSON.stringify(row)).join('\\n') + '\\n');
  process.stdout.write('→ Add a follow-up\\r\\n');
}, 1500);
}
if (${reattach}) {
  const gate = setInterval(() => {
    if (existsSync(join(userDir, 'submit'))) { clearInterval(gate); submit(); }
  }, 25);
} else submit();
setInterval(() => {}, 2000);
`, { mode: 0o700 });

  const env = { ...process.env, HOME: root, SESSION_DATA_DIR: dataDir, BOTMUX_NO_CLAIM: '1',
    LARK_APP_ID: 'app_cursor_e2e', LARK_APP_SECRET: 'test-secret' };
  const tmuxAnchor = `cursor-hook-anchor-${sessionId}`;
  if (backendType === 'tmux') {
    // Make the private server's missing-pane lookup conclusive before spawn.
    execFileSync('tmux', [...workerTmuxArgs(env), 'new-session', '-d', '-s', tmuxAnchor, 'sleep', '40'], { env, timeout: 5000 });
  }
  const logs: string[] = [];
  const messages: WorkerToDaemon[] = [];
  const launch = (first: boolean) => {
    const worker = spawnTsScript(resolve('src/worker.ts'), [], { cwd: resolve('.'), env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    worker.stdout?.on('data', value => logs.push(String(value)));
    worker.stderr?.on('data', value => logs.push(String(value)));
    worker.on('message', value => messages.push(value as WorkerToDaemon));
    worker.send({
      type: 'init', sessionId, chatId: 'oc_cursor_e2e', chatType: 'group',
      rootMessageId: 'om_cursor_root', workingDir: cwd, cliId: 'cursor', cliPathOverride: fakeCli,
      backendType, prompt: first ? prompt : '', ...(first ? { turnId } : { resume: true }),
      apiOnly: true, daemonBootId: first ? 'cursor-hook-first' : 'cursor-hook-restarted', launchShell: '/bin/sh',
      ...(resume ? { resume: true, cliSessionId: chatId } : {}),
      larkAppId: 'app_cursor_e2e', larkAppSecret: 'test-secret',
    } satisfies DaemonToWorker);
    return { worker, exited: once(worker, 'exit') };
  };
  let { worker, exited } = launch(true);
  const poll = async (done: () => boolean) => {
    const deadline = Date.now() + 20_000;
    while (!done() && worker.exitCode === null && Date.now() < deadline) await delay(50);
  };
  try {
    if (reattach) {
      await poll(() => logs.join('').includes('CLI PID marker written:'));
      expect(logs.join('')).toContain('CLI PID marker written:');
      worker.kill('SIGTERM');
      await exited;
      expect(messages.some(m => m.type === 'cli_session_id')).toBe(false);
      ({ worker, exited } = launch(false));
      writeFileSync(join(root, 'submit'), '');
    }
    await poll(() => messages.some(m => m.type === (reattach ? 'cli_session_id' : 'final_output')));
    const observed = messages.filter(m => m.type === 'cli_session_id' || m.type === 'final_output');
    expect(observed, logs.join('').slice(-6000)).toContainEqual(expect.objectContaining({ type: 'cli_session_id', cliSessionId: chatId }));
    if (!reattach) expect(observed, logs.join('').slice(-6000)).toContainEqual(expect.objectContaining({ type: 'final_output', turnId, content: 'HOOK_REPLY' }));
  } finally {
    if (worker.connected) worker.send({ type: 'close' } satisfies DaemonToWorker);
    let kill: NodeJS.Timeout | undefined;
    await Promise.race([exited, new Promise<void>(done => { kill = setTimeout(() => { worker.kill('SIGKILL'); done(); }, 3000); })]);
    clearTimeout(kill);
    if (backendType === 'tmux') {
      killWorkerTmuxSession(TmuxBackend.sessionName(sessionId), env);
      killWorkerTmuxSession(tmuxAnchor, env);
    }
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
