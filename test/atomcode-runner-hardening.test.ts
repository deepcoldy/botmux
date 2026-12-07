import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { spawnTsScript, tsRunnerPrefix } from './helpers/ts-runner.js';

const roots: string[] = [];
const children: ChildProcessWithoutNullStreams[] = [];
const quote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = new Promise<void>(r => child.once('close', () => r()));
      child.kill('SIGTERM');
      await closed;
    }
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'botmux-atomcode-hardening-'));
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

async function waitFor(check: () => boolean, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('atomcode runner hardening test timed out');
    await new Promise(r => setTimeout(r, 20));
  }
}

function startRunner(extra: string[] = []) {
  const f = fixture();
  const child = spawnTsScript(
    resolve('src/atomcode-runner.ts'),
    ['--atomcode-bin', f.executable, '--cwd', f.root, '--data-dir', join(f.root, 'home'), ...extra],
    { env: { ...process.env, ATOMCODE_TEST_LOG: f.log } },
  ) as ChildProcessWithoutNullStreams;
  children.push(child);
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(r =>
    child.once('close', (code, signal) => r({ code, signal })));
  const h = { ...f, child, closed, stdout: '', stderr: '' };
  child.stdout.on('data', chunk => { h.stdout += chunk.toString(); });
  child.stderr.on('data', chunk => { h.stderr += chunk.toString(); });
  return {
    h,
    sendRaw(payload: Record<string, unknown>) {
      child.stdin.write(`::botmux-atomcode:${Buffer.from(JSON.stringify(payload)).toString('base64')}\n`);
    },
  };
}

describe('atomcode-runner hardening', () => {
  it('suppresses intermediate › prompts and idle status between queued turns in a burst', async () => {
    const r = startRunner();
    const statusSeq = (out: string) => [...out.matchAll(/\x1b\]7501;state=(\w+):app=atomcode\x07/g)].map(m => m[1]);
    const barePromptCount = (out: string) => out
      .replace(/\x1b\]777;botmux:[^\x07]*\x07/g, '')
      .replace(/\x1b\]7501;[^\x07]*\x07/g, '')
      .split(/\r?\n/)
      .filter(line => line === '›')
      .length;

    await waitFor(() => statusSeq(r.h.stdout).length >= 1);
    expect(barePromptCount(r.h.stdout)).toBe(1);

    // Send 2 frames in a single write burst so turn-2 is queued while turn-1 executes.
    const f1 = `::botmux-atomcode:${Buffer.from(JSON.stringify({ type: 'message', content: 'burst-1', turnId: 'b-1', dispatchAttempt: 1 })).toString('base64')}\n`;
    const f2 = `::botmux-atomcode:${Buffer.from(JSON.stringify({ type: 'message', content: 'burst-2', turnId: 'b-2', dispatchAttempt: 2 })).toString('base64')}\n`;
    r.h.child.stdin.write(f1 + f2);

    await waitFor(() => markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'b-2') && statusSeq(r.h.stdout).length >= 4);
    expect(statusSeq(r.h.stdout)).toEqual(['idle', 'working', 'working', 'idle']);
    // Exactly 2 bare `›` lines total: 1 at boot + 1 after the entire burst drains (NEVER between burst-1 and burst-2!).
    expect(barePromptCount(r.h.stdout)).toBe(2);
  });

  it('validates primary and reply turn identity keys fail-closed while accepting valid primary keys', async () => {
    const r = startRunner();
    await waitFor(() => /^›$/m.test(r.h.stdout));

    // Malformed frames must be rejected fail-closed without ever hitting ACP.
    const malformedPayloads: Array<Record<string, unknown>> = [
      { type: 'message', content: 'bad-1', replyTurnId: '' },
      { type: 'message', content: 'bad-2', replyTurnId: '   ' },
      { type: 'message', content: 'bad-3', replyTurnId: 12345 },
      { type: 'message', content: 'bad-4', turnId: 'x'.repeat(257) },
      { type: 'message', content: 'bad-5', turnId: 'valid-primary', replyTurnId: 999 },
      { type: 'message', content: 'bad-6', replyTurnId: 't-neg', replyDispatchAttempt: -1 },
      { type: 'message', content: 'bad-7', replyTurnId: 't-float', replyDispatchAttempt: 1.5 },
      { type: 'message', content: 'bad-8', turnId: 't-str', dispatchAttempt: '2' },
      { type: 'message', content: 'bad-9', turnId: 't-both', dispatchAttempt: 1, replyDispatchAttempt: -3 },
    ];
    for (const payload of malformedPayloads) {
      r.sendRaw(payload);
    }

    // Valid primary keys (turnId / dispatchAttempt) and primary-first precedence when both keys are valid.
    r.sendRaw({ type: 'message', content: 'primary-only', turnId: 'primary-t1', dispatchAttempt: 3 });
    r.sendRaw({
      type: 'message',
      content: 'both-valid',
      turnId: 'primary-wins',
      replyTurnId: 'alias-ignored',
      dispatchAttempt: 4,
      replyDispatchAttempt: 9,
    });

    await waitFor(() => markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'primary-wins'));

    const finals = markers(r.h.stdout).filter(m => m.kind === 'final').map(m => m.payload);
    expect(finals).toHaveLength(2);
    expect(finals[0]).toMatchObject({
      content: 'echo:primary-only|mode=bypass|model=demo-default|effort=off',
      turnId: 'primary-t1',
      dispatchAttempt: 3,
    });
    expect(finals[1]).toMatchObject({
      content: 'echo:both-valid|mode=bypass|model=demo-default|effort=off',
      turnId: 'primary-wins',
      dispatchAttempt: 4,
    });

    const invalidWarnings = r.h.stdout.match(/\[AtomCode\] invalid input frame/g) ?? [];
    expect(invalidWarnings).toHaveLength(malformedPayloads.length);
  });

  it('enforces the oversized input cap in UTF-8 bytes and discards until newline without killing the runner', async () => {
    const r = startRunner();
    await waitFor(() => /^›$/m.test(r.h.stdout));

    // 1.5M CJK characters = 4.5 MB in UTF-8 bytes (exceeds 4 MiB cap) despite being only 1.5M UTF-16 code units!
    const multiByteOversized = `${'中'.repeat(1_500_000)}\n`;
    expect(multiByteOversized.length).toBeLessThan(4 * 1024 * 1024);
    expect(Buffer.byteLength(multiByteOversized, 'utf8')).toBeGreaterThan(4 * 1024 * 1024);
    r.h.child.stdin.write(multiByteOversized);

    await waitFor(() => r.h.stdout.includes('[AtomCode] input frame exceeds limit'));
    // stdout and stderr are separate streams; wait for the diagnostic instead of
    // asserting immediately (one observed cross-stream scheduling race).
    await waitFor(() => r.h.stderr.includes('AtomCode input frame exceeds limit'));

    // R2 P2-1: the discarded committed frame must still be settled with a
    // failure final (identity-less; the worker final receiver attributes it to
    // the current dispatch) instead of leaving the turn without any terminal.
    await waitFor(() => markers(r.h.stdout).some(
      m => m.kind === 'final' && m.payload.errorCode === 'input_frame_exceeds_limit',
    ));

    // Runner must still be alive and execute the subsequent valid frame cleanly!
    r.sendRaw({ type: 'message', content: 'alive-after-utf8-oversized', turnId: 'turn-alive', dispatchAttempt: 1 });
    await waitFor(() => markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'turn-alive'));
    expect(markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'turn-alive')?.payload).toMatchObject({
      content: 'echo:alive-after-utf8-oversized|mode=bypass|model=demo-default|effort=off',
      turnId: 'turn-alive',
      dispatchAttempt: 1,
    });
    expect(r.h.child.exitCode).toBeNull();
  });

  it('preserves warm ACP in-session state across Ctrl+C cancel and surfaces stderr crash diagnostics in final errors', async () => {
    const r = startRunner();
    await waitFor(() => /^›$/m.test(r.h.stdout));

    r.sendRaw({ type: 'message', content: 'remember:runner-warm-99', turnId: 't-rem', dispatchAttempt: 1 });
    await waitFor(() => markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 't-rem'));

    r.sendRaw({ type: 'message', content: 'hang', turnId: 't-hang', dispatchAttempt: 1 });
    await waitFor(() => readCalls(r.h.log).some(e => e.message?.method === 'session/prompt' && e.message.params.prompt[0].text === 'hang'));
    r.h.child.stdin.write('\x03');
    await waitFor(() => markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 't-hang'));
    expect(markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 't-hang')?.payload).toMatchObject({
      errorCode: 'cancelled',
      turnId: 't-hang',
    });

    // Follow-up recall proves the warm ACP child survived Ctrl+C without spawning or resuming!
    r.sendRaw({ type: 'message', content: 'recall', turnId: 't-recall', dispatchAttempt: 1 });
    await waitFor(() => markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 't-recall'));
    expect(markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 't-recall')?.payload).toMatchObject({
      content: 'recalled:runner-warm-99',
      turnId: 't-recall',
    });

    const callsBeforeCrash = readCalls(r.h.log);
    expect(callsBeforeCrash.filter(e => Array.isArray(e.args))).toHaveLength(1);
    expect(callsBeforeCrash.filter(e => e.message?.method === 'session/resume')).toHaveLength(0);

    // Crash with stderr surfaces real stderr diagnostics inside the final error message.
    r.sendRaw({ type: 'message', content: 'crash-with-stderr', turnId: 't-stderr', dispatchAttempt: 1 });
    await waitFor(() => markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 't-stderr'));
    const stderrFinal = markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 't-stderr')?.payload;
    expect(stderrFinal?.errorCode).toBe('execution_failed');
    expect(stderrFinal?.content).toContain('authentication failed (401 invalid token)');
  });

  it('classifies a clean stopReason=cancelled settlement as a cancelled final and keeps the warm process', async () => {
    const r = startRunner();
    await waitFor(() => /^›$/m.test(r.h.stdout));

    r.sendRaw({ type: 'message', content: 'remember:runner-cancel-shape', turnId: 't-rem', dispatchAttempt: 1 });
    await waitFor(() => markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 't-rem'));

    // Fixture settles immediately with stopReason 'cancelled' (Ask-card cancel
    // wire shape: no Ctrl-C byte, no local abort, no session/cancel).
    r.sendRaw({ type: 'message', content: 'cancel-stop-reason', turnId: 't-canc', dispatchAttempt: 1 });
    await waitFor(() => markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 't-canc'));
    const cancFinal = markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 't-canc')?.payload;
    expect(cancFinal?.errorCode).toBe('cancelled');
    expect(cancFinal?.content).toBe('cancel-stop-reason-body');

    // The same warm ACP child still serves the next turn with in-session memory.
    r.sendRaw({ type: 'message', content: 'recall', turnId: 't-recall', dispatchAttempt: 1 });
    await waitFor(() => markers(r.h.stdout).some(m => m.kind === 'final' && m.payload.turnId === 't-recall'));
    expect(markers(r.h.stdout).find(m => m.kind === 'final' && m.payload.turnId === 't-recall')?.payload)
      .toMatchObject({ content: 'recalled:runner-cancel-shape', turnId: 't-recall' });

    const calls = readCalls(r.h.log);
    expect(calls.filter(e => Array.isArray(e.args))).toHaveLength(1);
    expect(calls.filter(e => e.message?.method === 'session/resume')).toHaveLength(0);
    expect(r.h.child.exitCode).toBeNull();
  });
});
