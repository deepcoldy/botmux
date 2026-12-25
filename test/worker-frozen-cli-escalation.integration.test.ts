/**
 * End-to-end regression for the frozen-CLI escalation (PR #4722 R2).
 *
 * The unit/harness suites drive the extracted decision function with injected
 * tracker and scheduler, which can bypass the production branches that feed
 * it. These scenarios boot the REAL source worker over a real PTY with fake
 * CLIs and drive the production IPC message path, covering:
 *
 *  E1 — a reliableTurnTerminal CLI (Claude) whose post-write probe is normally
 *       not re-armed must still reach `cli_frozen` after a real second turn
 *       when the first stale-busy fallback already armed the episode and the
 *       accepted write stays at the same screen revision (R2 finding 1).
 *  E2 — a healthy Cursor turn that stays quiet for a few seconds then redraws
 *       must NOT emit `cli_frozen`: the post-write quiet confirmation plus the
 *       revision reset disarm the escalation before the healthy output (R2
 *       finding 2 control).
 *  E3 — an input the adapter sanitizes to empty and refuses before any PTY
 *       write (CodeBuddy ESC-only) must not count as an unanswered write and
 *       must not produce `cli_frozen` (R2 finding 3).
 *
 * Timing thresholds are shortened through BOTMUX_TEST_* env vars. The
 * escalation quiet bound is a dedicated knob so the healthy-control scenario
 * can place its recovery output inside the bound while the wedge scenario
 * waits it out.
 */
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { SOURCE_WORKER_LOAD_TIMEOUT_MS, spawnLoadedSourceWorker } from './helpers/source-worker-boot.js';
import type { DaemonToWorker, WorkerToDaemon } from '../src/types.js';
import { cursorProjectSlug } from '../src/services/cursor-transcript.js';
import { killWorkerTmuxSession } from './helpers/worker-tmux-session.js';

const FAST_TIMING = {
  BOTMUX_TEST_BUSY_READY_FALLBACK_MS: '2000',
  BOTMUX_TEST_BUSY_STABLE_SCREEN_MS: '800',
  BOTMUX_TEST_IDLE_PROBE_INTERVAL_MS: '500',
};

/** Claude screen carrying both the busy footer and the idle composer (proven
 *  fixture from worker-busy-marker-bounded-fallback.integration.test.ts). */
const CLAUDE_STALE_SCREEN = [
  '\x1b[2J\x1b[H',
  'Fake Claude Code',
  '',
  // tmux captures all 50 rows, including trailing blanks. The busy fallback
  // probes only the bottom region, where a real full-screen CLI draws these.
  ...Array.from({ length: 42 }, () => ''),
  '─'.repeat(48),
  '❯ ',
  '─'.repeat(48),
  '⏵⏵ work on hold · esc to interrupt',
].join('\r\n');

const CURSOR_STALE_SCREEN = '\x1b[2J\x1b[H\r\nFake Cursor\r\n\r\n→ Add a follow-up   ctrl+c to stop\r\n';
const CURSOR_HEALTHY_SCREEN = '\x1b[2J\x1b[H\r\nFake Cursor\r\n\r\n→ Add a follow-up\r\n';

interface Generation {
  child: ChildProcess;
  messages: { at: number; msg: WorkerToDaemon }[];
  logs: string[];
}

const roots: string[] = [];
const children: ChildProcess[] = [];
const tmuxSessions = new Set<string>();

function scrubbedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  // This test process itself runs inside a botmux worker session; ambient
  // BOTMUX_* identity/IPC vars must not leak into the spawned source worker.
  for (const key of Object.keys(env)) {
    if (key.startsWith('BOTMUX_')) delete env[key];
  }
  return env;
}

async function startWorker(opts: {
  fakeCli: string;
  root: string;
  dataDir: string;
  sessionId: string;
  cliId: string;
  cliSessionId?: string;
  resume?: boolean;
  promptInjection?: 'default' | 'none';
  env: Record<string, string>;
}): Promise<Generation> {
  const { fakeCli, root, dataDir, sessionId, cliId, cliSessionId, resume, promptInjection, env } = opts;
  const messages: Generation['messages'] = [];
  const logs: string[] = [];
  const { child, loaded } = spawnLoadedSourceWorker({
    cwd: resolve('.'),
    env: { ...scrubbedEnv(), HOME: root, SESSION_DATA_DIR: dataDir, BOTMUX_SESSION_ID: sessionId, ...env },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  children.push(child);
  tmuxSessions.add(`bmx-${sessionId.slice(0, 8)}`);
  child.on('message', m => messages.push({ at: Date.now(), msg: m as WorkerToDaemon }));
  child.stdout?.on('data', c => logs.push(c.toString()));
  child.stderr?.on('data', c => logs.push(c.toString()));
  await loaded.catch((error: Error) => { throw new Error(`${error.message}\n${logs.join('')}`); });
  child.send({
    type: 'init', sessionId, chatId: 'oc_test', rootMessageId: 'om_root',
    workingDir: dataDir, cliId, cliPathOverride: fakeCli, backendType: 'tmux',
    prompt: '', larkAppId: 'app_test', larkAppSecret: 'secret',
    ...(cliSessionId ? { cliSessionId } : {}), ...(resume ? { resume: true } : {}),
    ...(promptInjection ? { promptInjection } : {}),
  } satisfies DaemonToWorker);
  return { child, messages, logs };
}

function writeNodeFakeCli(path: string, body: string): void {
  writeFileSync(path, `#!/usr/bin/env node\n${body}\n`);
  chmodSync(path, 0o755);
}

async function waitFor(
  check: () => boolean,
  ms: number,
  g: Generation,
  label: string,
): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (g.child.exitCode !== null) throw new Error(`worker exited early (${label})\n${g.logs.join('')}`);
    if (check()) return;
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${label}\n${g.logs.join('')}`);
}

const cliFrozen = (g: Generation, after = 0) =>
  g.messages.slice(after).filter(m => m.msg.type === 'cli_frozen');

afterEach(async () => {
  await Promise.all(children.map(c => new Promise<void>(done => {
    if (c.exitCode !== null) return done();
    c.once('exit', () => done());
    c.kill('SIGKILL');
    setTimeout(done, 3_000);
  })));
  children.length = 0;
  for (const session of tmuxSessions) killWorkerTmuxSession(session);
  tmuxSessions.clear();
  for (const r of roots) rmSync(r, { recursive: true, force: true });
  roots.length = 0;
});

describe('frozen CLI escalation over real source worker + PTY', () => {
  it('E1: a wedged reliable-terminal Claude CLI reaches cli_frozen after a real second turn', async () => {
    const root = mkdtempSync(join(tmpdir(), 'bmx-frozen-claude-'));
    roots.push(root);
    const dataDir = join(root, 'session');
    mkdirSync(dataDir, { recursive: true });
    const stdinLog = join(root, 'stdin.log');
    const fakeCli = join(root, 'fake-claude');
    writeNodeFakeCli(fakeCli, `
if (process.argv.includes('--version')) { console.log('2.1.305 (Claude Code)'); process.exit(0); }
const fs = require('node:fs');
// A real TUI CLI puts the PTY in raw mode and disables line echo; without
// this the kernel echoes the written input back and advances the screen
// revision, which would hide the frozen-revision shape under test.
try { process.stdin.setRawMode && process.stdin.setRawMode(true); } catch {}
const SCREEN = ${JSON.stringify(CLAUDE_STALE_SCREEN)};
process.stdout.write(SCREEN);
process.stdin.on('data', chunk => { try { fs.appendFileSync(${JSON.stringify(stdinLog)}, chunk); } catch {} });
setInterval(() => {}, 1_000);
`);
    const sid = `${randomUUID().slice(0, 8)}-frozen-claude`;
    const g = await startWorker({
      fakeCli, root, dataDir, sessionId: sid, cliId: 'claude-code',
      env: { ...FAST_TIMING, BOTMUX_TEST_FROZEN_CLI_WRITE_QUIET_MS: '1000' },
    });

    await waitFor(() => g.messages.some(m => m.msg.type === 'prompt_ready'), 25_000, g, 'first prompt_ready');
    expect(g.logs.join('')).toMatch(/bounded fallback window/);

    const before = g.messages.length;
    g.child.send({ type: 'message', content: 'continue the stuck task', turnId: 'om_turn_frozen_1' });

    await waitFor(() => cliFrozen(g, before).length > 0, 40_000, g, 'cli_frozen after second turn');
    const frozen = cliFrozen(g, before)[0].msg;
    expect(frozen.type).toBe('cli_frozen');
    if (frozen.type === 'cli_frozen') {
      expect(frozen.reason).toBe('stale_busy_unresponsive');
      expect(frozen.turnId).toBe('om_turn_frozen_1');
      expect(typeof frozen.screenRevision).toBe('number');
      expect(frozen.screenRevision).toBeGreaterThan(0);
      expect(frozen.autoRestartEligible).toBe(true);
    }
    // The real turn input reached the wedged fake CLI's stdin.
    await waitFor(() => existsSync(stdinLog) && readFileSync(stdinLog, 'utf8').includes('stuck task'), 10_000, g, 'stdin bytes');
    // Episode consumed + cooldown: no duplicate escalation.
    await new Promise(r => setTimeout(r, 3_000));
    expect(cliFrozen(g, before)).toHaveLength(1);
  }, SOURCE_WORKER_LOAD_TIMEOUT_MS + 75_000);

  it('E2: a healthy Cursor turn with an open structured turn never escalates, even beyond the quiet bound', async () => {
    const root = mkdtempSync(join(tmpdir(), 'bmx-frozen-cursor-'));
    roots.push(root);
    const dataDir = join(root, 'session');
    mkdirSync(dataDir, { recursive: true });
    const stdinLog = join(root, 'stdin.log');
    const chatId = randomUUID();
    const transcript = join(root, '.cursor', 'projects', cursorProjectSlug(dataDir),
      'agent-transcripts', chatId, `${chatId}.jsonl`);
    mkdirSync(join(transcript, '..'), { recursive: true });
    writeFileSync(transcript, '');
    const healthyAt = 12_000;
    const fakeCli = join(root, 'fake-cursor');
    writeNodeFakeCli(fakeCli, `
if (process.argv.includes('--version')) { console.log('cursor-agent 1.0.0'); process.exit(0); }
const fs = require('node:fs');
try { process.stdin.setRawMode && process.stdin.setRawMode(true); } catch {}
process.stdout.write(${JSON.stringify(CURSOR_STALE_SCREEN)});
const row = (role, text) => JSON.stringify({ role, message: { content: [{ type: 'text', text }] } }) + '\\n';
let typed = '';
let armed = false;
process.stdin.on('data', chunk => {
  try { fs.appendFileSync(${JSON.stringify(stdinLog)}, chunk); } catch {}
  typed += chunk.toString();
  if (armed || !typed.includes('healthy-long-quiet-turn')) return;
  armed = true;
  // The complete physical input (including the generated routing marker) starts
  // a REAL structured turn. Its final is deliberately later than both the
  // escalation quiet bound and the pre-start lease.
  setTimeout(() => fs.appendFileSync(${JSON.stringify(transcript)}, row('user', typed)), 100);
});
setTimeout(() => {
  fs.appendFileSync(${JSON.stringify(transcript)}, row('assistant', 'healthy final'));
  process.stdout.write(${JSON.stringify(CURSOR_HEALTHY_SCREEN)});
}, ${healthyAt});
setInterval(() => {}, 1_000);
`);
    const sid = `${randomUUID().slice(0, 8)}-frozen-cursor`;
    const g = await startWorker({
      fakeCli, root, dataDir, sessionId: sid, cliId: 'cursor', cliSessionId: chatId, resume: true,
      promptInjection: 'none',
      env: {
        ...FAST_TIMING, BOTMUX_TEST_FROZEN_CLI_WRITE_QUIET_MS: '2000',
        BOTMUX_TEST_STRUCTURED_SUBMIT_VERIFICATION_GRACE_MS: '1000',
      },
    });

    await waitFor(() => g.messages.some(m => m.msg.type === 'prompt_ready'), 25_000, g, 'first prompt_ready');
    expect(g.logs.join('')).toMatch(/bounded fallback window/);

    const before = g.messages.length;
    const sentAt = Date.now();
    g.child.send({ type: 'message', content: 'healthy-long-quiet-turn', turnId: 'om_cursor_healthy_1' });

    // Quiet=2s and the pre-start lease=1s both expire before the healthy final
    // at 12s. Only the open structured turn may veto escalation in this window.
    await new Promise(r => setTimeout(r, 14_000));
    expect(cliFrozen(g, before), `healthy Cursor turn was falsely frozen\n${g.logs.join('')}`).toHaveLength(0);
    expect(existsSync(stdinLog) && readFileSync(stdinLog, 'utf8').includes('healthy-long-quiet-turn')).toBe(true);

    await waitFor(
      () => g.messages.slice(before).some(m => m.msg.type === 'prompt_ready' && m.at >= sentAt - 1000),
      12_000, g, 'post-recovery prompt_ready',
    );
  }, SOURCE_WORKER_LOAD_TIMEOUT_MS + 60_000);

  it('E3: CodeBuddy input sanitized to empty crosses the repeated fallback without frozen evidence', async () => {
    const root = mkdtempSync(join(tmpdir(), 'bmx-frozen-codebuddy-'));
    roots.push(root);
    const dataDir = join(root, 'session');
    mkdirSync(dataDir, { recursive: true });
    const stdinLog = join(root, 'stdin.log');
    const fakeCli = join(root, 'fake-codebuddy');
    const screen = [
      '\x1b[2J\x1b[H', 'Fake CodeBuddy', '',
      ...Array.from({ length: 43 }, () => ''),
      // A real busy spinner sits in the bottom status region above the empty
      // composer. With tmux's 50-row capture, top-of-screen text is not probed.
      '✶ Waking… (1s · waiting for model · esc to stop)', '>', '',
    ].join('\r\n');
    writeNodeFakeCli(fakeCli, `
const fs = require('node:fs');
if (process.argv.includes('--version')) { console.log('1.0.0'); process.exit(0); }
// Model a CLI whose first composer paint arrives after a short startup delay.
setTimeout(() => {
  process.stdout.write(${JSON.stringify(screen)});
  setTimeout(() => process.stdout.write(${JSON.stringify(screen)}), 500);
}, 400);
try { process.stdin.setRawMode && process.stdin.setRawMode(true); } catch {}
process.stdin.on('data', chunk => fs.appendFileSync(${JSON.stringify(stdinLog)}, chunk));
setInterval(() => {}, 1_000);
`);
    const sid = `${randomUUID().slice(0, 8)}-frozen-codebuddy`;
    const g = await startWorker({
      fakeCli, root, dataDir, sessionId: sid, cliId: 'codebuddy',
      env: {
        ...FAST_TIMING, BOTMUX_TEST_FROZEN_CLI_WRITE_QUIET_MS: '1000',
        // Let the real PTY receive both fake composer frames before the startup probe.
        BOTMUX_TEST_FIRST_PROMPT_TIMEOUT_MS: '5000', BOTMUX_TEST_FIRST_PROMPT_HARD_TIMEOUT_MS: '5000',
      },
    });

    const fallbackCount = () => (g.logs.join('').match(/bounded fallback window/g) ?? []).length;
    // Startup must produce a real bounded fallback before this input arrives.
    // The forced first-prompt timeout can declare readiness before the fake CLI paints.
    await waitFor(() => fallbackCount() > 0 && g.messages.some(m => m.msg.type === 'prompt_ready'),
      25_000, g, 'first ordinary fallback');
    const before = g.messages.length;
    const beforeFallback = fallbackCount();
    g.child.send({ type: 'message', content: '\u001b', turnId: 'om_codebuddy_rejected' });

    // A rejected write must still release via the ordinary fallback.
    await waitFor(() => fallbackCount() > beforeFallback,
      25_000, g, 'second ordinary fallback after the rejected write');
    expect(cliFrozen(g, before)).toHaveLength(0);
    expect(existsSync(stdinLog)).toBe(false);
  }, SOURCE_WORKER_LOAD_TIMEOUT_MS + 50_000);

  it.each(['​', '﻿'])('E4: Claude input sanitized to empty never reaches the PTY or frozen escalation (%s)', async input => {
    const root = mkdtempSync(join(tmpdir(), 'bmx-frozen-claude-empty-'));
    roots.push(root);
    const dataDir = join(root, 'session');
    mkdirSync(dataDir, { recursive: true });
    const stdinLog = join(root, 'stdin.log');
    const fakeCli = join(root, 'fake-claude');
    writeNodeFakeCli(fakeCli, `
if (process.argv.includes('--version')) { console.log('2.1.305 (Claude Code)'); process.exit(0); }
const fs = require('node:fs');
try { process.stdin.setRawMode && process.stdin.setRawMode(true); } catch {}
process.stdout.write(${JSON.stringify(CLAUDE_STALE_SCREEN)});
process.stdin.on('data', chunk => { try { fs.appendFileSync(${JSON.stringify(stdinLog)}, chunk); } catch {} });
setInterval(() => {}, 1_000);
`);
    const sid = `${randomUUID().slice(0, 8)}-frozen-claude-empty`;
    const g = await startWorker({
      fakeCli, root, dataDir, sessionId: sid, cliId: 'claude-code', promptInjection: 'none',
      env: { ...FAST_TIMING, BOTMUX_TEST_FROZEN_CLI_WRITE_QUIET_MS: '1000' },
    });

    await waitFor(() => g.messages.some(m => m.msg.type === 'prompt_ready'), 25_000, g, 'first prompt_ready');
    const before = g.messages.length;
    g.child.send({ type: 'message', content: input, turnId: 'om_empty_invisible' });

    // U+200B and U+FEFF are removed by sanitizeClaudeInput. Paste delimiters and
    // Enter alone must not become evidence for a frozen turn; the adapter refuses first.
    await new Promise(r => setTimeout(r, 10_000));
    expect(cliFrozen(g, before), `empty Claude input triggered frozen recovery\n${g.logs.join('')}`).toHaveLength(0);
    expect(existsSync(stdinLog)).toBe(false);
  }, SOURCE_WORKER_LOAD_TIMEOUT_MS + 45_000);
});
