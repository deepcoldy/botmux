import { type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { spawnNodeTsScript } from './helpers/ts-runner.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';

let child: ChildProcess | undefined;
let root: string | undefined;

afterEach(async () => {
  if (child && child.exitCode === null && child.signalCode === null) {
    const stopped = new Promise<void>(done => child!.once('exit', () => done()));
    try { child.send({ type: 'close' } satisfies DaemonToWorker); } catch {}
    await Promise.race([stopped, new Promise<void>(done => setTimeout(done, 2_000))]);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  child = undefined;
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
});

async function waitUntil(check: () => boolean, logs: string[], timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    if (child && (child.exitCode !== null || child.signalCode !== null)) {
      throw new Error(`Worker exited\n${logs.join('')}`);
    }
    await new Promise<void>(done => setTimeout(done, 20));
  }
  throw new Error(`Timed out\n${logs.join('')}`);
}

function bootWorker({ fastTimeout = false, cjadk = false }: { fastTimeout?: boolean; cjadk?: boolean } = {}) {
  root = mkdtempSync(join(tmpdir(), 'botmux-pi-submit-ready-'));
  mkdirSync(join(root, '.botmux'), { mode: 0o700 });
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const cliSessionId = 'feedbeef-1234-4678-9abc-def01234567b';
  const sessionsDir = join(root, '.pi', 'agent', 'sessions', dataDir.replace(/\//g, '--'));
  mkdirSync(sessionsDir, { recursive: true });
  const transcript = join(sessionsDir, `20261206130000_${cliSessionId}.jsonl`);
  writeFileSync(transcript, '');
  const release = join(root, 'release-startup');
  const rawInput = join(root, 'raw-input');
  const submissions = join(root, 'submissions.jsonl');
  const argvFile = join(root, 'launcher-argv.json');
  if (cjadk) writeFileSync(join(root, '.pi', 'agent', 'settings.json'), JSON.stringify({ defaultProvider: 'local-provider' }));
  const fakePi = join(root, cjadk ? 'cjadk' : 'fake-pi');
  writeFileSync(fakePi, `#!/usr/bin/env node
const fs = require('node:fs');
if (process.argv[2] === 'pi') fs.writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));
const release = ${JSON.stringify(release)};
const rawInput = ${JSON.stringify(rawInput)};
const submissions = ${JSON.stringify(submissions)};
const transcript = ${JSON.stringify(transcript)};
let startupComplete = false;
let editor = '';
process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdin.resume();
// The composer is visible, but Enter would only restore its draft during boot.
process.stdout.write('\\x1b[2J\\x1b[H> ');
const startup = setInterval(() => {
  if (!fs.existsSync(release)) return;
  clearInterval(startup);
  startupComplete = true;
  const nonce = process.env.BOTMUX_PI_SUBMIT_READY_NONCE;
  if (nonce) process.stdout.write('\\x1b]7501;state=idle:kind=botmux-submit-ready:id=' + nonce + '\\x07');
}, 20);
process.stdin.on('data', chunk => {
  fs.appendFileSync(rawInput, chunk);
  editor += chunk;
  while (editor.includes('\\r')) {
    const at = editor.indexOf('\\r');
    const text = editor.slice(0, at).replace(/\\x1b\\[20[01]~/g, '').trim();
    editor = editor.slice(at + 1);
    if (!startupComplete) { editor = text + editor; continue; }
    fs.appendFileSync(submissions, JSON.stringify(text) + '\\n');
    const logical = text === '/botmux-initial-prompt'
      ? fs.readFileSync(process.env.BOTMUX_PI_INITIAL_PROMPT_FILE, 'utf8') : text;
    const timestamp = new Date().toISOString();
    const rows = [
      { type: 'custom', timestamp, customType: 'botmux-turn-settled', data: { lastStopReason: null } },
      { type: 'message', timestamp, message: { role: 'user', content: [{ type: 'text', text: logical }] } },
      { type: 'message', timestamp, message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'ok' }] } },
      { type: 'custom', timestamp, customType: 'botmux-turn-settled', data: { lastStopReason: 'stop' } },
    ];
    fs.appendFileSync(transcript, rows.map(row => JSON.stringify(row)).join('\\n') + '\\n');
    process.stdout.write('\\x1b[2J\\x1b[H> ');
  }
});
`);
  chmodSync(fakePi, 0o755);
  const logs: string[] = [];
  const messages: WorkerToDaemon[] = [];
  child = spawnNodeTsScript(resolve('src/worker.ts'), [], {
    cwd: resolve('.'),
    env: { ...process.env, HOME: root, SESSION_DATA_DIR: dataDir,
      BOTMUX_SESSION_ID: 'sid-pi-submit-ready', LARK_APP_ID: 'app_test', LARK_APP_SECRET: 'test-only',
      ...(cjadk ? { PI_CODING_AGENT_DIR: join(root, '.pi', 'agent') } : {}),
      ...(fastTimeout ? { BOTMUX_TEST_FIRST_PROMPT_TIMEOUT_MS: '100', BOTMUX_TEST_FIRST_PROMPT_HARD_TIMEOUT_MS: '300' } : {}) },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  child.stdout?.on('data', chunk => logs.push(chunk.toString()));
  child.stderr?.on('data', chunk => logs.push(chunk.toString()));
  child.on('message', raw => messages.push(raw as WorkerToDaemon));
  child.send({
    type: 'init', sessionId: 'sid-pi-submit-ready', chatId: 'oc_test', rootMessageId: 'om_root',
    workingDir: dataDir, cliId: 'pi', cliPathOverride: fakePi, cliSessionId,
    ...(cjadk ? { wrapperCli: `"${fakePi}" pi`, model: 'example-model' } : {}),
    backendType: 'tmux', prompt: 'first task\nsecond line',
    larkAppId: 'app_test', larkAppSecret: 'test-only', turnId: 'om_first', dispatchAttempt: 1,
  } satisfies DaemonToWorker);
  return {
    logs, messages, release, argvFile,
    raw: () => existsSync(rawInput) ? readFileSync(rawInput, 'utf8') : '',
    accepted: () => existsSync(submissions)
      ? readFileSync(submissions, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [],
  };
}

async function queueSecond(logs: string[]) {
  child!.send({ type: 'message', turnId: 'om_second', content: 'second task' } satisfies DaemonToWorker);
  await waitUntil(() => logs.some(line => line.includes('Queued message') && line.includes('second task')), logs);
}

describe('Pi cold startup: real worker input delivery', () => {
  it('passes a configured short model name unchanged to cjadk pi', async () => {
    const h = bootWorker({ cjadk: true });
    await waitUntil(() => existsSync(h.argvFile) && readFileSync(h.argvFile, 'utf8').endsWith(']'), h.logs, 45_000);
    const args: string[] = JSON.parse(readFileSync(h.argvFile, 'utf8'));
    expect(args[0]).toBe('pi');
    expect(args.filter(arg => arg === '--model')).toHaveLength(1);
    expect(args[args.indexOf('--model') + 1]).toBe('example-model');
  }, 60_000);

  it('keeps the editor untouched until native startup, then submits the first and queued messages separately', async () => {
    const h = bootWorker();
    await waitUntil(() => h.logs.join('').includes('Idle detected but holding the first prompt for Pi native session_start')
      || h.raw().length > 0, h.logs, 45_000);
    expect(h.raw()).toBe('');
    await queueSecond(h.logs);
    expect(h.raw()).toBe('');
    writeFileSync(h.release, 'ready');
    await waitUntil(() => h.accepted().length >= 2, h.logs, 45_000);
    expect(h.accepted()).toEqual(['/botmux-initial-prompt', 'second task']);
    expect((h.raw().match(/\r/g) ?? []).length).toBe(2);
  }, 60_000);

  it('notifies once at the hard cap without submitting, and preserves the queue for a late native proof', async () => {
    const h = bootWorker({ fastTimeout: true });
    const notices = () => h.messages.filter(msg => msg.type === 'user_notify');
    // Worker ready follows CLI spawn and initial enqueue. It does not imply
    // Pi session_start, which the fixture still withholds until release.
    await waitUntil(() => h.messages.some(msg => msg.type === 'ready'), h.logs);
    await waitUntil(() => notices().length > 0, h.logs, 4_000);
    expect(notices()).toHaveLength(1);
    expect(notices()[0]).toMatchObject({ turnId: 'om_first', dispatchAttempt: 1 });
    expect(h.raw()).toBe('');
    await queueSecond(h.logs);
    expect(notices()).toHaveLength(1);
    expect(h.raw()).toBe('');
    writeFileSync(h.release, 'ready');
    await waitUntil(() => h.accepted().length >= 2, h.logs);
    expect(h.accepted()).toEqual(['/botmux-initial-prompt', 'second task']);
    expect(notices()).toHaveLength(1);
  }, 30_000);
});
