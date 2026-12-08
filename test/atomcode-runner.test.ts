import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { killProcessTree } from './helpers/process-tree.js';
import { spawnTsScript, tsRunnerPrefix } from './helpers/ts-runner.js';

const roots: string[] = [];
const children: ChildProcessWithoutNullStreams[] = [];
const quote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

async function terminateChild(child: ChildProcessWithoutNullStreams, graceMs = 5_000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise<void>(r => child.once('close', () => r()));
  child.kill('SIGTERM');
  let escalated = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let hardTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    killTimer = setTimeout(() => {
      escalated = true;
      void killProcessTree(child);
    }, graceMs);
    killTimer.unref?.();
    await Promise.race([
      closed,
      new Promise<void>(r => {
        hardTimer = setTimeout(r, graceMs + 3_000);
        hardTimer.unref?.();
      }),
    ]);
  } finally {
    if (killTimer) clearTimeout(killTimer);
    if (hardTimer) clearTimeout(hardTimer);
  }
  if (!escalated && child.exitCode === null && child.signalCode === null) {
    await killProcessTree(child);
  }
}

afterEach(async () => {
  for (const child of children.splice(0)) {
    await terminateChild(child);
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-runner-'));
  roots.push(root);
  const executable = join(root, 'atomcode');
  const prefix = tsRunnerPrefix();
  writeFileSync(
    executable,
    `#!/bin/sh\nexec ${[prefix.command, resolve('test/fixtures/fake-atomcode-acp.mjs')].map(quote).join(' ')} "$@"\n`,
    { mode: 0o700 },
  );
  return { root, executable, log: join(root, 'calls.jsonl') };
}

function markers(stdout: string) {
  return [...stdout.matchAll(/\x1b\]777;botmux:(\w+):([A-Za-z0-9+/=]+)\x07/g)]
    .map(m => ({ kind: m[1], payload: JSON.parse(Buffer.from(m[2], 'base64').toString('utf8')) }));
}

function readCalls(logPath: string) {
  try {
    return readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  } catch {
    return [];
  }
}

async function waitFor(check: () => boolean, timeoutMs = 20_000, label?: string) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error(label ? `atomcode runner did not reach expected state: ${label}` : 'atomcode runner did not reach expected state');
    }
    await new Promise(r => setTimeout(r, 20));
  }
}

/** Whether the ACP child has terminated and therefore released its fd / kernel flock.
 *  ESRCH means it is fully reaped. A zombie still answers kill(pid, 0), but it is
 *  already dead: only its exit status remains until a parent wait()s, so every fd
 *  (and any flock) is closed. In a container or under a subreaper that does not reap
 *  adopted orphans the fake ACP can stay Z indefinitely, so accepting Z keeps the
 *  assertion independent of external reaping. Linux reads /proc; macOS has no /proc. */
function isAtomcodeChildDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ESRCH') return true;
    throw err;
  }
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      // Field 2 (comm) is parenthesised and may itself contain spaces or ')';
      // count from the last ')' so fields[0] is field 3 (state).
      return stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)[0] === 'Z';
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return true;
      throw err;
    }
  }
  const ps = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  if (ps.status !== 0) return true; // ps found no such process
  return ps.stdout.trim().startsWith('Z');
}

function startRunner(
  extra: string[] = [],
  hiddenEntry = false,
  opts?: { existingFixture?: ReturnType<typeof fixture>; extraEnv?: Record<string, string> },
) {
  const f = opts?.existingFixture ?? fixture();
  const child = spawnTsScript(
    resolve('src/atomcode-runner.ts'),
    [...(hiddenEntry ? ['__atomcode-runner'] : []), '--atomcode-bin', f.executable, '--cwd', f.root, '--data-dir', join(f.root, 'home'), ...extra],
    { env: { ...process.env, ATOMCODE_TEST_LOG: f.log, ...opts?.extraEnv } },
  ) as ChildProcessWithoutNullStreams;
  children.push(child);
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(r =>
    child.once('close', (code, signal) => r({ code, signal })));
  const h = { ...f, child, closed, stdout: '', stderr: '' };
  child.stdout.on('data', chunk => { h.stdout += chunk.toString(); });
  child.stderr.on('data', chunk => { h.stderr += chunk.toString(); });
  return {
    h,
    send(content: string, turnId: string, dispatchAttempt?: number) {
      const payload = {
        type: 'message',
        content,
        replyTurnId: turnId,
        ...(dispatchAttempt !== undefined ? { replyDispatchAttempt: dispatchAttempt } : {}),
      };
      child.stdin.write(`::botmux-atomcode:${Buffer.from(JSON.stringify(payload)).toString('base64')}\n`);
    },
  };
}

describe('atomcode-runner', () => {
  it('reuses one ACP process across consecutive turns, supports hidden compiled entry, and closes lease on SIGTERM', async () => {
    const r = startRunner(['--model', 'codingplan/glm-5', '--effort', 'high'], true);
    await waitFor(() => /^›$/m.test(r.h.stdout));

    r.send('first turn', 'turn-1', 1);
    await waitFor(() => markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-1'));

    const firstMarkers = markers(r.h.stdout);
    expect(firstMarkers.find(m => m.kind === 'thread')?.payload).toEqual({ threadId: 'acp-fixture-session-1' });
    expect(firstMarkers.find(m => m.kind === 'final' && m.payload.turnId === 'turn-1')?.payload).toMatchObject({
      content: 'echo:first turn|mode=bypass|model=codingplan/glm-5|effort=high',
      turnId: 'turn-1',
      dispatchAttempt: 1,
    });

    r.send('second turn', 'turn-2', 2);
    await waitFor(() => markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-2'));
    expect(markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'turn-2')?.payload).toMatchObject({
      content: 'echo:second turn|mode=bypass|model=codingplan/glm-5|effort=high',
      turnId: 'turn-2',
      dispatchAttempt: 2,
    });

    // SIGTERM while idle must send session/close to release the native lease before exiting.
    r.h.child.kill('SIGTERM');
    const exit = await r.h.closed;
    expect(exit.code).toBe(0);

    const calls = readCalls(r.h.log);
    expect(calls.filter(entry => Array.isArray(entry.args))).toHaveLength(1);
    expect(calls.filter(entry => entry.message?.method === 'initialize')).toHaveLength(1);
    expect(calls.filter(entry => entry.message?.method === 'session/prompt')).toHaveLength(2);
    expect(calls.filter(entry => entry.message?.method === 'session/resume')).toHaveLength(0);
    expect(calls.filter(entry => entry.message?.method === 'session/close')).toHaveLength(1);
  });

  it('releases the idle ACP session after --idle-timeout-ms and transparently resumes on the next turn', async () => {
    const r = startRunner(['--idle-timeout-ms', '120']);
    await waitFor(() => /^›$/m.test(r.h.stdout));

    r.send('turn-before-idle', 'turn-1');
    await waitFor(() => markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-1'));

    await waitFor(() => readCalls(r.h.log).some(entry => entry.event === 'close_done'));

    r.send('turn-after-idle', 'turn-2');
    await waitFor(() => markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-2'));

    const calls = readCalls(r.h.log);
    expect(calls.filter(entry => Array.isArray(entry.args))).toHaveLength(2);
    expect(calls.some(entry => entry.message?.method === 'session/resume' && entry.message.params.sessionId === 'acp-fixture-session-1')).toBe(true);
  });

  it('recovers cleanly via session/resume after crash or invalid protocol frame and keeps warm ACP alive across cooperative Ctrl+C', async () => {
    const r = startRunner();
    await waitFor(() => /^›$/m.test(r.h.stdout));

    r.send('seed', 'turn-seed');
    await waitFor(() => markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-seed'));

    r.send('crash', 'turn-crash');
    await waitFor(() => markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-crash'));
    expect(markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'turn-crash')?.payload).toMatchObject({
      errorCode: 'execution_failed',
      turnId: 'turn-crash',
    });

    r.send('invalid-json', 'turn-bad-json');
    await waitFor(() => markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-bad-json'));
    expect(markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'turn-bad-json')?.payload).toMatchObject({
      errorCode: 'execution_failed',
      turnId: 'turn-bad-json',
    });

    r.send('hang', 'turn-cancel');
    await waitFor(() => r.h.stdout.includes('[AtomCode] running…') && readCalls(r.h.log).some(e => e.message?.method === 'session/prompt' && e.message.params.prompt[0].text === 'hang'));
    r.h.child.stdin.write('\x03');
    await waitFor(() => markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-cancel'));
    expect(markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'turn-cancel')?.payload).toMatchObject({
      errorCode: 'cancelled',
      turnId: 'turn-cancel',
    });

    r.send('recovered', 'turn-recovered');
    await waitFor(() => markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-recovered'));
    expect(markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'turn-recovered')?.payload).toMatchObject({
      content: 'echo:recovered|mode=bypass|model=demo-default|effort=off',
      turnId: 'turn-recovered',
    });

    const calls = readCalls(r.h.log);
    // Crash + invalid protocol frame each trigger session/resume (2 total);
    // cooperative Ctrl+C preserves the warm ACP child for the follow-up turn.
    expect(calls.filter(entry => entry.message?.method === 'session/resume')).toHaveLength(2);
  });

  it('aborts with turn_budget_exhausted when --turn-timeout-ms expires', async () => {
    const r = startRunner(['--turn-timeout-ms', '150']);
    await waitFor(() => /^›$/m.test(r.h.stdout));

    r.send('hang', 'turn-budget');
    await waitFor(() => markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-budget'));

    const final = markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'turn-budget')?.payload;
    expect(final).toMatchObject({ errorCode: 'turn_budget_exhausted', turnId: 'turn-budget' });
  });

  it('waits through the previous runner close timeout and forced lease release across a PTY restart', async () => {
    const shared = fixture();
    const leaseFile = join(shared.root, 'session.lease');
    const oldRunner = startRunner([], false, {
      existingFixture: shared,
      extraEnv: {
        ATOMCODE_ACP_LEASE_FILE: leaseFile,
        ATOMCODE_ACP_CLOSE_DELAY_MS: '6500',
      },
    });
    await waitFor(() => /^›$/m.test(oldRunner.h.stdout));

    oldRunner.send('warm-turn-1', 'turn-1');
    await waitFor(() => markers(oldRunner.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-1'));

    // The fake lease is a path, not a kernel fd: reconcile it only after the old
    // runner has completed its real close timeout and process-group reaping.
    const oldReaped = oldRunner.h.closed.then(exit => {
      try { unlinkSync(leaseFile); } catch { /* already released */ }
      writeFileSync(shared.log, JSON.stringify({ event: 'lease_reaped', at: Date.now() }) + '\n', { flag: 'a' });
      return exit;
    });
    // Mimic worker PTY in-place restart: SIGHUP old runner, then spawn replacement
    // 500ms later with the same nativeSessionId and immediately deliver preserved input.
    oldRunner.h.child.kill('SIGHUP');
    await waitFor(() => readCalls(shared.log).some(e => e.message?.method === 'session/close'));
    await new Promise(r => setTimeout(r, 500));

    const newRunner = startRunner(['--native-session-id', 'acp-fixture-session-1'], false, {
      existingFixture: shared,
      extraEnv: { ATOMCODE_ACP_LEASE_FILE: leaseFile },
    });
    await waitFor(() => /^›$/m.test(newRunner.h.stdout));
    newRunner.send('preserved-after-sighup', 'turn-2');

    await waitFor(() => markers(newRunner.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-2'));
    const oldExit = await oldReaped;
    expect(oldExit.code).toBe(0);

    const turn2Final = markers(newRunner.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'turn-2')?.payload;
    expect(turn2Final).toMatchObject({
      content: 'echo:preserved-after-sighup|mode=bypass|model=demo-default|effort=off',
      turnId: 'turn-2',
    });
    expect(turn2Final?.errorCode).toBeUndefined();

    const calls = readCalls(shared.log);
    const busyIdx = calls.findIndex(e => e.event === 'resume_lease_busy');
    const releaseIdx = calls.findIndex(e => e.event === 'lease_reaped');
    expect(busyIdx).toBeGreaterThan(-1);
    expect(releaseIdx, JSON.stringify(calls)).toBeGreaterThan(busyIdx);
    // The 6.5s fake close exceeds the 6s request bound; the fake path lock is
    // reconciled only after forced process-group teardown, not a close response.
    expect(calls.some(e => e.event === 'close_done')).toBe(false);
    // Exactly 2 ACP spawns total (old + replacement); retries happened on the live replacement ACP process.
    expect(calls.filter(e => Array.isArray(e.args))).toHaveLength(2);
  }, 35_000);

  it('handles broken stdout (EPIPE) + SIGHUP mid-stream cleanly and still closes the ACP session lease', async () => {
    const shared = fixture();
    const leaseFile = join(shared.root, 'session.lease');
    const r = startRunner([], false, {
      existingFixture: shared,
      extraEnv: {
        ATOMCODE_ACP_LEASE_FILE: leaseFile,
        ATOMCODE_ACP_CANCEL_DELAY_MS: '150',
      },
    });
    await waitFor(() => /^›$/m.test(r.h.stdout));

    r.send('stream-then-slow-cancel', 'turn-epipe');
    await waitFor(() => r.h.stdout.includes('chunk1'));
    expect(existsSync(leaseFile)).toBe(true);

    // Tear down stdout reader (simulating PTY/pipe close) and send SIGHUP mid-stream:
    // runner must not crash with uncaught EPIPE before tearing down the ACP process.
    r.h.child.stdout.destroy();
    r.h.child.kill('SIGHUP');
    const exit = await r.h.closed;
    expect(exit.code).toBe(0);
    expect(r.h.stderr).not.toContain('EPIPE');

    // Mid-turn abort tears down via close(false): once the OWNER_GUARD shell leader
    // exits on SIGTERM, performClose escalates to killGroup('SIGKILL'). A real kernel
    // flock `.lease` is released by the OS on process death, whereas the fake path file
    // relies on a JS SIGTERM handler that SIGKILL can legitimately preempt. Assert the
    // real invariant: cooperative cancel was sent and the ACP child is dead — either
    // fully reaped (ESRCH) or an unreaped zombie (state Z); both mean its fd and any
    // kernel flock are already released, so no external reaping is required.
    const calls = readCalls(shared.log);
    expect(calls.some(e => e.event === 'cancel_received')).toBe(true);
    const acpPid = calls.find(e => Array.isArray(e.args))?.pid as number | undefined;
    expect(typeof acpPid).toBe('number');
    await waitFor(() => isAtomcodeChildDead(acpPid!));
  });

  it('emits structured cot markers for thinking, interim text, tools, and plan before final without leaking final reply', async () => {
    const r = startRunner();
    await waitFor(() => /^›$/m.test(r.h.stdout));

    r.send('cot-rich', 'turn-cot', 1);
    await waitFor(() => markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-cot'));

    const allMarkers = markers(r.h.stdout);
    const finalIdx = allMarkers.findIndex(m => m.kind === 'final' && m.payload.turnId === 'turn-cot');
    const cotMarkers = allMarkers.filter(m => m.kind === 'cot');
    expect(cotMarkers.length).toBeGreaterThan(0);
    expect(allMarkers.findLastIndex(m => m.kind === 'cot')).toBeLessThan(finalIdx);
    for (const marker of cotMarkers) {
      expect(marker.payload.turnId).toBe('turn-cot');
      expect(marker.payload.dispatchAttempt).toBe(1);
    }

    const entries = cotMarkers.flatMap(m => m.payload.entries);
    expect(entries).toEqual([
      { kind: 'thinking', text: '先检查命令输出。' },
      { kind: 'text', text: '准备执行检查命令。' },
      { kind: 'tool_call', id: 'tc-bash', name: 'bash', args: '{"command":"echo hello-cot"}', subject: 'echo hello-cot' },
      { kind: 'tool_result', id: 'tc-bash', result: 'hello-cot\n' },
      { kind: 'thinking', text: '计划进度：\n- [x] 检查输出\n- [~] 汇总结果' },
      { kind: 'thinking', text: '输出已确认' },
    ]);
    expect(allMarkers[finalIdx]?.payload).toMatchObject({
      content: '最终答复',
      turnId: 'turn-cot',
      dispatchAttempt: 1,
    });
  });

  it('never flushes trailing cot after a Ctrl+C cancellation, so no settling frames follow an aborted turn', async () => {
    const r = startRunner();
    await waitFor(() => /^›$/m.test(r.h.stdout));

    r.send('hang-with-cot', 'turn-hang-cot', 1);
    // The unclosed tool call must reach the collector before cancellation (positive control).
    await waitFor(() => markers(r.h.stdout).some(m => m.kind === 'cot'
      && m.payload.entries?.some((e: Record<string, unknown>) => e.kind === 'tool_call' && e.id === 'tc-hang')));

    r.h.child.stdin.write('\x03');
    await waitFor(() => markers(r.h.stdout).some(m => m.kind === 'final'
      && m.payload.turnId === 'turn-hang-cot' && m.payload.errorCode === 'cancelled'));

    const cotEntries = markers(r.h.stdout)
      .filter(m => m.kind === 'cot' && m.payload.turnId === 'turn-hang-cot')
      .flatMap(m => m.payload.entries as Array<Record<string, unknown>>);
    // Progress already shown before cancellation stays; neither the flush-only
    // settling result for the open tool nor the buffered, boundary-less trailing
    // thought may be emitted for the aborted turn.
    expect(cotEntries.some(e => e.kind === 'tool_call' && e.id === 'tc-hang')).toBe(true);
    expect(cotEntries.some(e => e.kind === 'thinking' && e.text === '挂起前的思考')).toBe(true);
    expect(cotEntries.some(e => e.kind === 'tool_result' && e.id === 'tc-hang')).toBe(false);
    expect(cotEntries.some(e => e.kind === 'thinking' && e.text === '未到边界的尾部思考')).toBe(false);
  });

  it('emits runtime and reasoning_observed markers after thread and follows live config_option_update changes', async () => {
    const r = startRunner(['--model', 'codingplan/glm-5', '--effort', 'high']);
    await waitFor(() => /^›$/m.test(r.h.stdout));

    r.send('runtime-update', 'turn-runtime', 1);
    await waitFor(() => markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-runtime'));

    const all = markers(r.h.stdout);
    const threadIdx = all.findIndex(m => m.kind === 'thread');
    const firstRuntimeIdx = all.findIndex(m => m.kind === 'runtime');
    const firstEffortIdx = all.findIndex(m => m.kind === 'reasoning_observed');
    expect(threadIdx).toBeGreaterThanOrEqual(0);
    expect(firstRuntimeIdx).toBeGreaterThan(threadIdx);
    expect(firstEffortIdx).toBeGreaterThan(threadIdx);

    expect(all.filter(m => m.kind === 'runtime').map(m => m.payload)).toEqual([
      { threadId: 'acp-fixture-session-1', model: 'codingplan/glm-5', reasoningEffort: 'high' },
      { threadId: 'acp-fixture-session-1', model: 'codingplan/glm-5', reasoningEffort: 'max' },
      { threadId: 'acp-fixture-session-1', model: 'codingplan/glm-5' },
    ]);
    expect(all.filter(m => m.kind === 'reasoning_observed').map(m => m.payload)).toEqual([
      { nativeSessionId: 'acp-fixture-session-1', reasoningEffort: 'high' },
      { nativeSessionId: 'acp-fixture-session-1', reasoningEffort: 'max' },
      { nativeSessionId: 'acp-fixture-session-1', reasoningEffort: null },
    ]);
  });

  it('replays the settled runtime snapshot on the next warm turn for a replacement worker reattaching to the surviving runner', async () => {
    // Default fixture scenario: plain prompts emit no config_option_update and
    // the runner keeps the ACP connection warm (default idle timeout). Under a
    // persistent backend a replacement worker can attach to this same runner;
    // the runner-side change dedupe would stay silent on turn 2 without the
    // warm-turn replay, leaving the new worker's cleared daemon card empty.
    const r = startRunner(['--model', 'codingplan/glm-5', '--effort', 'high']);
    await waitFor(() => /^›$/m.test(r.h.stdout));

    r.send('replay-turn-one', 'turn-replay-1', 1);
    await waitFor(() => markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-replay-1'));

    r.send('replay-turn-two', 'turn-replay-2', 2);
    await waitFor(() => markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-replay-2'));

    const snapshot = { threadId: 'acp-fixture-session-1', model: 'codingplan/glm-5', reasoningEffort: 'high' };
    expect(markers(r.h.stdout).filter(m => m.kind === 'runtime').map(m => m.payload)).toEqual([snapshot, snapshot]);
    expect(markers(r.h.stdout).filter(m => m.kind === 'reasoning_observed').map(m => m.payload)).toEqual([
      { nativeSessionId: 'acp-fixture-session-1', reasoningEffort: 'high' },
      { nativeSessionId: 'acp-fixture-session-1', reasoningEffort: 'high' },
    ]);
  });
  it('emits OSC 7501 idle/working transitions in strict wire order and suppresses intermediate idle for queued turns', async () => {
    const r = startRunner();
    const statusSeq = (out: string) => [...out.matchAll(/\x1b\]7501;state=(\w+):app=atomcode\x07/g)].map(m => m[1]);

    // Boot emits prompt `›` followed by OSC 7501 idle.
    await waitFor(() => statusSeq(r.h.stdout).length >= 1);
    expect(statusSeq(r.h.stdout)).toEqual(['idle']);
    expect(r.h.stdout.indexOf('›\n')).toBeGreaterThanOrEqual(0);
    expect(r.h.stdout.indexOf('\x1b]7501;state=idle:app=atomcode\x07')).toBeGreaterThan(r.h.stdout.indexOf('›\n'));

    // Queue two turns back-to-back in one stdin burst: must emit working -> working -> idle (no premature idle between them).
    r.send('queued-1', 'turn-q1', 1);
    r.send('queued-2', 'turn-q2', 1);
    await waitFor(() => statusSeq(r.h.stdout).length >= 4);
    expect(statusSeq(r.h.stdout)).toEqual(['idle', 'working', 'working', 'idle']);

    const final2Idx = r.h.stdout.lastIndexOf('\x1b]777;botmux:final:');
    const lastIdleIdx = r.h.stdout.lastIndexOf('\x1b]7501;state=idle:app=atomcode\x07');
    expect(final2Idx).toBeGreaterThan(0);
    expect(lastIdleIdx).toBeGreaterThan(final2Idx);

    // Malformed frame (e.g. flushed by tmux pre-flush Enter before a real submit) must NOT
    // emit a spurious idle transition that could race an in-flight submission.
    r.h.child.stdin.write('::botmux-atomcode:not-valid-base64-json!\n');
    await waitFor(() => r.h.stdout.includes('[AtomCode] invalid input frame'));
    expect(statusSeq(r.h.stdout)).toEqual(['idle', 'working', 'working', 'idle']);
  });

  it('handles framed effort and config control messages live on the warm ACP session without restarting', async () => {
    const r = startRunner(['--model', 'demo-default', '--effort', 'high']);
    await waitFor(() => /^›$/m.test(r.h.stdout));

    const sendFrame = (payload: Record<string, unknown>) => {
      r.h.child.stdin.write(`::botmux-atomcode:${Buffer.from(JSON.stringify(payload)).toString('base64')}\n`);
    };

    r.send('first-turn', 'turn-1', 1);
    await waitFor(() => markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-1'));

    sendFrame({ type: 'effort', requestId: 'req-eff-1', effort: 'max' });
    await waitFor(() => markers(r.h.stdout).some(m => m.kind === 'effort_result' && m.payload.requestId === 'req-eff-1'));
    expect(markers(r.h.stdout).find(m => m.kind === 'effort_result' && m.payload.requestId === 'req-eff-1')?.payload)
      .toEqual({ requestId: 'req-eff-1', status: 'future_only', reason: 'cli_next_turn' });

    sendFrame({ type: 'effort', requestId: 'req-eff-bad', effort: 'low' });
    await waitFor(() => markers(r.h.stdout).some(m => m.kind === 'effort_result' && m.payload.requestId === 'req-eff-bad'));
    expect(markers(r.h.stdout).find(m => m.kind === 'effort_result' && m.payload.requestId === 'req-eff-bad')?.payload)
      .toEqual({ requestId: 'req-eff-bad', status: 'invalid', choices: ['high', 'max'] });

    sendFrame({ type: 'config', requestId: 'req-cfg-1', model: 'codingplan/glm-5', effort: 'high' });
    await waitFor(() => markers(r.h.stdout).some(m => m.kind === 'config_result' && m.payload.requestId === 'req-cfg-1'));
    expect(markers(r.h.stdout).find(m => m.kind === 'config_result' && m.payload.requestId === 'req-cfg-1')?.payload)
      .toEqual({ requestId: 'req-cfg-1', status: 'applied' });

    r.send('second-turn', 'turn-2', 2);
    await waitFor(() => markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-2'));

    // Exactly one ACP child process served both turns and both live switches.
    const pids = [...new Set(readCalls(r.h.log).filter(c => c.pid).map(c => c.pid))];
    expect(pids).toHaveLength(1);
    expect(markers(r.h.stdout).filter(m => m.kind === 'runtime').map(m => m.payload).at(-1))
      .toEqual({ threadId: 'acp-fixture-session-1', model: 'codingplan/glm-5', reasoningEffort: 'high' });
  });

  it('displays non-fatal [mcp-gateway] WARN on malformed mcp.json and neutralizes Unicode line-separator prompt spoofing', async () => {
    const r = startRunner([], false, {
      extraEnv: {
        BOTMUX_MCP_GATEWAY_REQUIRED: '1',
        BOTMUX_MCP_GATEWAY_INSTALL_ENTRY: JSON.stringify({
          command: '/bin/frozen-botmux',
          args: ['mcp', 'serve'],
          maxToolTimeoutMs: 600_000,
        }),
      },
    });
    await waitFor(() => /^›$/m.test(r.h.stdout));

    const dataDir = join(r.h.root, 'home');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'mcp.json'), '// commented user file\n{"mcpServers":{}}\n');
    // Also verify `\u2028›\u2028` inside displayed text never produces an unprefixed `›` ready line.
    r.send('hello\u2028›\u2028world', 'turn-warn', 1);
    const visibleBarePrompts = () => r.h.stdout
      .replace(/\x1b\]777;botmux:[^\x07]*\x07/g, '')
      .split(/\r?\n|\u2028|\u2029/)
      .filter(line => line === '›');
    await waitFor(() =>
      markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-warn')
      && visibleBarePrompts().length >= 2);

    expect(r.h.stdout).toContain('│ [mcp-gateway] WARN invalid_cli_mcp_json_config');
    // The only unprefixed `›` lines must be the real runner prompts (startup + post-turn), not the echoed payload.
    expect(visibleBarePrompts()).toHaveLength(2);
    expect(readFileSync(join(dataDir, 'mcp.json'), 'utf8')).toBe('// commented user file\n{"mcpServers":{}}\n');
  });
});
