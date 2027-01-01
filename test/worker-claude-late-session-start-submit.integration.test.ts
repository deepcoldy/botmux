/**
 * A cold Claude whose SessionStart hooks outlast the 45s ready-gate fallback
 * (#2917). Claude already draws its composer, but takes no submit until its
 * hooks finish. The worker gives up waiting, types the first prompt into that
 * composer and presses Enter: every Enter is dropped and the prompt stays in
 * the composer, unsubmitted. When the late SessionStart signal then arrives,
 * the prompt must still be submitted from there.
 *
 * Real worker (tmux backend + claude-code adapter + ready gate), fake Claude.
 */
import { fingerprintPromptText } from '../src/services/prompt-context-store.js';
import { randomUUID } from 'node:crypto';
import { execFileSync, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { claudeJsonlPathForSession } from '../src/adapters/cli/claude-code.js';
import { preferredManagedTmuxSocket } from '../src/adapters/backend/tmux-socket.js';
import { sessionReadyHookCommand } from '../src/adapters/hook-command.js';
import { probeTmuxFunctional } from '../src/setup/ensure-tmux.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';
import { privateTmuxEnv } from './helpers/private-tmux-env.js';
import { spawnNodeTsScript } from './helpers/ts-runner.js';
import { killProcessTree } from './helpers/process-tree.js';
import { readJsonLines } from './helpers/read-json-lines.js';
import { createBracketedPasteDecoder } from './helpers/bracketed-paste-collector.js';

const tmuxAvailable = probeTmuxFunctional().ok;

const FIRST_PROMPT = 'late-session-start-probe: reply with one line';

interface FakeEvent { t: number; kind: 'ready' | 'enter-dropped' | 'submit' | 'swallowed'; text?: string }

const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
if (process.argv.includes('--version')) { console.log('2.1.310 (Claude Code)'); process.exit(0); }
const cfg = JSON.parse(fs.readFileSync(__CONFIG__, 'utf8'));
const ev = o => fs.appendFileSync(cfg.events, JSON.stringify({ t: Date.now(), ...o }) + '\\n');
fs.writeFileSync(cfg.pidFile, String(process.pid));
process.stdin.setRawMode(true);
let ready = false;
let composer = '';
const rule = '─'.repeat(48);
const show = text => process.stdout.write('\\x1b[2J\\x1b[H' + text.split('\\n').join('\\r\\n'));
const renderComposer = () => show(' Fake Claude Code\\n\\n' + rule + '\\n❯ ' + composer + '\\n' + rule + '\\n  ? for shortcuts\\n');
const onData = (s, pasted) => {
  if (!pasted && s === '\\r') {
    if (!ready) { ev({ kind: 'enter-dropped' }); return; }
    const text = composer;
    if (!text) return;
    composer = '';
    ev({ kind: 'submit', text });
    fs.mkdirSync(path.dirname(cfg.transcript), { recursive: true });
    fs.appendFileSync(cfg.transcript, JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { role: 'user', content: text } }) + '\\n');
    renderComposer();
    return;
  }
  if (!ready && cfg.swallowBeforeReady) {
    ev({ kind: 'swallowed', text: s });
    return;
  }
  composer += s;
  renderComposer();
};
// A single PTY read can contain several Enter retries. Keep pasted text intact.
const decodeBracketedPaste = (${createBracketedPasteDecoder.toString()})((text, pasted) => {
  for (const part of pasted ? [text] : text.split(/(\\r)/)) {
    if (part) onData(part, pasted);
  }
});
process.stdin.on('data', decodeBracketedPaste);
renderComposer();
setInterval(() => {
  if (ready || !fs.existsSync(cfg.hooksDone)) return;
  ready = true;
  ev({ kind: 'ready', text: composer });
  renderComposer();
}, 100);
setInterval(() => {}, 1000);
`;

// The late-SessionStart and idle-compaction cases both need a real worker
// behind a static composer with no further PTY output until the next input.
it.skipIf(!tmuxAvailable)('submits the first prompt left in the composer once the late SessionStart arrives',
  () => runStaticComposer('startup'), 240_000);
it.skipIf(!tmuxAvailable)('recovers a serialized input after an idle compaction hook without another PTY edge',
  () => runStaticComposer('compact'), 120_000);

async function runStaticComposer(scenario: 'startup' | 'compact'): Promise<void> {
  const sessionId = randomUUID();
  const root = mkdtempSync(join('/tmp', 'bmx-late-session-start-'));
  const home = join(root, 'home');
  const dataDir = join(root, 'data');
  const workingDir = join(root, 'work');
  const claudeDir = join(root, 'claude-config');
  for (const dir of [home, dataDir, workingDir, claudeDir]) mkdirSync(dir);
  mkdirSync(join(home, '.botmux'), { mode: 0o700 });
  const eventsFile = join(root, 'events.jsonl');
  const pidFile = join(root, 'cli-pid');
  const hooksDone = join(root, 'hooks-done');
  const transcript = claudeJsonlPathForSession(sessionId, workingDir, claudeDir);
  const configFile = join(root, 'fake-claude.json');
  writeFileSync(configFile, JSON.stringify({ events: eventsFile, pidFile, transcript, hooksDone }));
  // The worker arms its ready gate only when botmux's SessionStart hook is installed.
  writeFileSync(join(claudeDir, 'settings.json'), JSON.stringify({
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command: sessionReadyHookCommand() }] }] },
  }));
  const fakeCli = join(root, 'claude');
  writeFileSync(join(root, 'package.json'), '{"type":"commonjs"}');
  writeFileSync(fakeCli, FAKE_CLAUDE.replace('__CONFIG__', JSON.stringify(configFile)));
  chmodSync(fakeCli, 0o755);

  const messages: WorkerToDaemon[] = [];
  const logs: string[] = [];
  let child: ChildProcess | undefined;
  const events = () => readJsonLines<FakeEvent>(eventsFile);
  const context = () => `${logs.join('')}\n${JSON.stringify(messages.filter(m => m.type !== 'screen_update'))}\n${JSON.stringify(existsSync(eventsFile) ? events() : [])}`;
  const waitFor = async (condition: () => boolean, timeoutMs: number, what: string): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
      if (Date.now() >= deadline || child?.exitCode != null) throw new Error(`timed out waiting for ${what}\n${context()}`);
      await new Promise(r => setTimeout(r, 100));
    }
  };
  try {
    child = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: privateTmuxEnv(root, {
        HOME: home, SESSION_DATA_DIR: dataDir, BOTMUX_SESSION_ID: sessionId,
        LARK_APP_ID: 'app_test', LARK_APP_SECRET: 'secret',
        ...(scenario === 'compact' ? { BOTMUX_TEST_CLAUDE_COMPACTION_RECHECK_MS: '1500' } : {}),
      }),
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    child.on('message', m => messages.push(m as WorkerToDaemon));
    child.stdout?.on('data', b => logs.push(b.toString()));
    child.stderr?.on('data', b => logs.push(b.toString()));
    child.send({
      type: 'init', sessionId, chatId: 'oc_test', rootMessageId: 'om_root',
      workingDir, cliId: 'claude-code', cliPathOverride: fakeCli, cliConfigDir: claudeDir,
      backendType: 'tmux', larkAppId: 'app_test', larkAppSecret: 'secret',
      ...(scenario === 'startup' ? { prompt: FIRST_PROMPT, turnId: 'om_test' } : { prompt: '' }),
    } satisfies DaemonToWorker);

    await waitFor(() => logs.join('').includes('Ready gate armed'), 60_000, 'the ready gate');
    if (scenario === 'compact') {
      const ack = async (requestId: string) => waitFor(
        () => messages.some(m => m.type === 'session_ready_ack' && m.requestId === requestId), 15_000, requestId);
      await waitFor(() => existsSync(pidFile), 30_000, 'the fake CLI');
      child.send({ type: 'session_ready', source: 'startup', requestId: 'init' } satisfies DaemonToWorker);
      await ack('init');
      writeFileSync(hooksDone, '');
      await waitFor(() => messages.some(m => m.type === 'prompt_ready'), 30_000, 'first ready');
      mkdirSync(dirname(transcript), { recursive: true });
      writeFileSync(transcript, JSON.stringify({ type: 'system', subtype: 'turn_duration' }) + '\n');
      const start = messages.length;
      child.send({ type: 'claude_compaction_start', startedAtMs: Date.now(), requestId: 'pre' } satisfies DaemonToWorker);
      await ack('pre');
      const timestamp = new Date().toISOString();
      writeFileSync(transcript, [
        { type: 'system', subtype: 'compact_boundary', compactMetadata: { trigger: 'auto' }, timestamp },
        { type: 'system', subtype: 'informational', tag: 'compacted_while_away', timestamp },
      ].map(row => JSON.stringify(row) + '\n').join(''), { flag: 'a' });
      child.send({ type: 'session_ready', source: 'compact', requestId: 'compact' } satisfies DaemonToWorker);
      await ack('compact');
      child.send({ type: 'session_ready', source: 'startup', requestId: 'post' } satisfies DaemonToWorker);
      await ack('post');
      child.send({ type: 'prompt_submitted', at: Date.now(), fingerprint: fingerprintPromptText('unmatched') } satisfies DaemonToWorker);
      await waitFor(() => messages.slice(start).some(m => m.type === 'direct_submit_started'), 10_000, 'direct submit');
      child.send({ type: 'message', dispatchAttempt: 1, turnId: 'om_after', content: 'after-compact' } satisfies DaemonToWorker);
      await waitFor(() => events().some(e => e.kind === 'submit'), 15_000, 'serialized input after compaction');
      expect(events().filter(e => e.kind === 'submit').map(e => e.text)).toEqual(['after-compact']);
      return;
    }
    // The fallback types the prompt and its Enters are dropped while Claude starts.
    await waitFor(() => events().filter(e => e.kind === 'enter-dropped').length >= 3, 90_000, 'the dropped submit attempts');
    await new Promise(r => setTimeout(r, 3_000));

    // The hooks finish with the prompt still in the composer; the signal follows.
    writeFileSync(hooksDone, '');
    await waitFor(() => events().some(e => e.kind === 'ready'), 10_000, 'the composer');
    expect(events().find(e => e.kind === 'ready')!.text).toContain(FIRST_PROMPT);
    child.send({ type: 'session_ready', source: 'startup' } satisfies DaemonToWorker);

    await waitFor(() => events().some(e => e.kind === 'submit'), 30_000, 'the first prompt to be submitted');
    await new Promise(r => setTimeout(r, 2_000));
    expect(events().filter(e => e.kind === 'submit').map(e => e.text), context()).toEqual([FIRST_PROMPT]);
  } finally {
    if (child) await killProcessTree(child);
    if (existsSync(pidFile)) {
      try { process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL'); } catch { /* exited */ }
    }
    // Never a bare kill-server: should TMUX_TMPDIR be missing, tmux silently
    // falls back to /tmp and the host's default server would be the target.
    for (const name of new Set(['default', preferredManagedTmuxSocket() ?? 'default'])) {
      const privateSocket = join(root, `tmux-${process.getuid?.() ?? 0}`, name);
      try { execFileSync('tmux', ['-S', privateSocket, 'kill-server'], { env: privateTmuxEnv(root), stdio: 'ignore' }); } catch { /* exited */ }
    }
    rmSync(root, { recursive: true, force: true });
  }
}

it.skipIf(!tmuxAvailable)('rewrites a first prompt swallowed before the late startup SessionStart exactly once', async () => {
  const sessionId = randomUUID();
  const root = mkdtempSync(join('/tmp', 'bmx-late-session-replay-'));
  const home = join(root, 'home');
  const dataDir = join(root, 'data');
  const workingDir = join(root, 'work');
  const claudeDir = join(root, 'claude-config');
  for (const dir of [home, dataDir, workingDir, claudeDir]) mkdirSync(dir);
  mkdirSync(join(home, '.botmux'), { mode: 0o700 });
  const eventsFile = join(root, 'events.jsonl');
  const pidFile = join(root, 'cli-pid');
  const hooksDone = join(root, 'hooks-done');
  const transcript = claudeJsonlPathForSession(sessionId, workingDir, claudeDir);
  const configFile = join(root, 'fake-claude.json');
  writeFileSync(configFile, JSON.stringify({
    events: eventsFile, pidFile, transcript, hooksDone, swallowBeforeReady: true,
  }));
  writeFileSync(join(claudeDir, 'settings.json'), JSON.stringify({
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command: sessionReadyHookCommand() }] }] },
  }));
  const fakeCli = join(root, 'claude');
  writeFileSync(join(root, 'package.json'), '{"type":"commonjs"}');
  writeFileSync(fakeCli, FAKE_CLAUDE.replace('__CONFIG__', JSON.stringify(configFile)));
  chmodSync(fakeCli, 0o755);

  const messages: WorkerToDaemon[] = [];
  const logs: string[] = [];
  let child: ChildProcess | undefined;
  const events = () => readJsonLines<FakeEvent>(eventsFile);
  const context = () => `${logs.join('')}\n${JSON.stringify(messages.filter(m => m.type !== 'screen_update'))}\n${JSON.stringify(existsSync(eventsFile) ? events() : [])}`;
  const waitFor = async (condition: () => boolean, timeoutMs: number, what: string): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
      if (Date.now() >= deadline || child?.exitCode != null) throw new Error(`timed out waiting for ${what}\n${context()}`);
      await new Promise(r => setTimeout(r, 100));
    }
  };
  try {
    child = spawnNodeTsScript(resolve('src/worker.ts'), [], {
      cwd: resolve('.'),
      env: privateTmuxEnv(root, {
        HOME: home, SESSION_DATA_DIR: dataDir, BOTMUX_SESSION_ID: sessionId,
        LARK_APP_ID: 'app_test', LARK_APP_SECRET: 'secret',
        BOTMUX_TIME_SCALE: '0.02',
        BOTMUX_TEST_READY_SIGNAL_TIMEOUT_MS: '1000',
        BOTMUX_TEST_SUBMIT_DEFERRED_RECHECK_MS: '300',
        BOTMUX_TEST_SUBMIT_POST_SESSION_START_GRACE_MS: '200',
        BOTMUX_TEST_SUBMIT_GATED_MIN_WAIT_MS: '500',
      }),
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    child.on('message', m => messages.push(m as WorkerToDaemon));
    child.stdout?.on('data', b => logs.push(b.toString()));
    child.stderr?.on('data', b => logs.push(b.toString()));
    child.send({
      type: 'init', sessionId, chatId: 'oc_test', rootMessageId: 'om_root',
      workingDir, cliId: 'claude-code', cliPathOverride: fakeCli, cliConfigDir: claudeDir,
      backendType: 'tmux', prompt: FIRST_PROMPT, turnId: 'om_test', larkAppId: 'app_test', larkAppSecret: 'secret',
    } satisfies DaemonToWorker);

    await waitFor(() => logs.join('').includes('Ready gate armed'), 20_000, 'the ready gate');
    await waitFor(() => events().filter(e => e.kind === 'enter-dropped').length >= 3, 60_000, 'the dropped submit attempts');
    expect(events().some(e => e.kind === 'swallowed' && e.text?.includes(FIRST_PROMPT)), context()).toBe(true);

    // The selector consumed both text and Enter; unlike the parked-draft case,
    // the post-hook composer contains nothing that an Enter rescue could submit.
    writeFileSync(hooksDone, '');
    await waitFor(() => events().some(e => e.kind === 'ready'), 10_000, 'the empty post-hook composer');
    expect(events().find(e => e.kind === 'ready')!.text ?? '').toBe('');
    child.send({ type: 'session_ready', source: 'startup' } satisfies DaemonToWorker);

    await waitFor(() => events().some(e => e.kind === 'submit'), 20_000, 'the replayed first prompt');
    await new Promise(r => setTimeout(r, 1_500));
    expect(events().filter(e => e.kind === 'submit').map(e => e.text), context()).toEqual([FIRST_PROMPT]);
    expect(messages.filter(m => m.type === 'user_notify' && m.kind === 'input_not_submitted'), context()).toEqual([]);
  } finally {
    if (child) await killProcessTree(child);
    if (existsSync(pidFile)) {
      try { process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGKILL'); } catch { /* exited */ }
    }
    for (const name of new Set(['default', preferredManagedTmuxSocket() ?? 'default'])) {
      const privateSocket = join(root, `tmux-${process.getuid?.() ?? 0}`, name);
      try { execFileSync('tmux', ['-S', privateSocket, 'kill-server'], { env: privateTmuxEnv(root), stdio: 'ignore' }); } catch { /* exited */ }
    }
    rmSync(root, { recursive: true, force: true });
  }
}, 120_000);
