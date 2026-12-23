/**
 * Which conversation a Claude session resumes after a cold start — a daemon
 * restart on the pty backend, a tmux pane that is gone — once Claude moved to
 * another one: `/clear`, an in-pane `/resume`, a `--fork-session` launch.
 *
 * Issue #2155: the worker reported Claude's session id only around a Lark
 * message's submit. After a `/clear` followed by local turns alone (terminal
 * input, background-task wake-ups), the daemon still had the pre-clear id on
 * record, and the next `--resume` brought back the conversation the user had
 * cleared. The bridge now records the id Claude's pid-state record names once
 * that conversation's transcript holds something `--resume` can open.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import type { DaemonToWorker } from '../src/types.js';
import {
  backgroundTurn,
  claudeHarnessRunnable as runnable,
  cleanUpClaudeHarnesses,
  promptReadyCount,
  recordedCliSessionId,
  runBackgroundTurn,
  settled,
  setupFakeClaude as setup,
  type Generation,
  type Harness,
} from './helpers/claude-worker-harness.js';

// Per-test cleanup runs in withHarness; afterAll remains as a safety net so
// concurrent tests never tear down each other's harnesses.
afterAll(cleanUpClaudeHarnesses);

function concurrentBatch(name: string, register: () => void): void {
  describe(name, () => {
    afterAll(() => {});
    register();
  });
}

async function withHarness<T>(
  opts: Parameters<typeof setup>[0],
  body: (h: Harness, track: (g: Generation) => Generation) => Promise<T>,
): Promise<T> {
  const h = setup(opts);
  const gens: Generation[] = [];
  const track = (g: Generation): Generation => { gens.push(g); return g; };
  try {
    return await body(h, track);
  } finally {
    for (const g of gens.reverse()) {
      try { await g.kill(); } catch { /* exited */ }
    }
    try { h.killCli(); } catch { /* exited */ }
    rmSync(h.root, { recursive: true, force: true });
  }
}

async function restartTracked(h: Harness, g: Generation, track: (g: Generation) => Generation): Promise<Generation> {
  await g.kill();
  const next = track(h.startWorker({ resume: true }));
  await next.waitFor(() => promptReadyCount(next) > 0, 'the re-attached CLI to be ready');
  return next;
}

async function coldRestartTracked(
  h: Harness,
  g: Generation,
  init: Partial<Extract<DaemonToWorker, { type: 'init' }>>,
  track: (g: Generation) => Generation,
): Promise<Generation> {
  await g.kill();
  h.killCli();
  const next = track(h.startWorker({ resume: true, ...init }));
  await next.waitFor(() => promptReadyCount(next) > 0, 'the relaunched CLI to be ready');
  return next;
}

async function fastPassthrough(
  h: Harness,
  g: Generation,
  command: string,
  expectedRotationSid?: string,
): Promise<string> {
  const turnId = `om_${randomUUID().slice(0, 8)}`;
  g.child.send({ type: 'raw_input', content: command, turnId } satisfies DaemonToWorker);
  await settled(h, g, 'command', command);
  if (expectedRotationSid) {
    await g.waitFor(
      () => g.logs.join('').includes(expectedRotationSid),
      `the bridge to observe rotation to ${expectedRotationSid}`,
      10_000,
    );
  } else {
    await new Promise(done => setTimeout(done, 250));
  }
  return turnId;
}

describe.skipIf(!runnable)('Which conversation a cold start resumes after the CLI moved to another', () => {
  const switchCases = [
    [
      { command: '/clear', backend: 'tmux' },
      { command: '/clear', backend: 'tmux' },
    ],
    [
      { command: '/resume', backend: 'tmux' },
      { command: '/compact', backend: 'tmux' },
    ],
  ] as const;

  for (const [idx, batch] of switchCases.entries()) {
    concurrentBatch(`batch ${idx + 1}: local turns after switch`, () => {
      it.concurrent.each(batch)('$command followed by local turns only: a $backend cold start resumes the conversation the CLI is in', ({ command, backend }) => {
        const olderSid = randomUUID();
        return withHarness({ turnMs: 200, history: { sid: olderSid, reply: 'OLD reply from an hour ago' } }, async (h, track) => {
          const current = { '/clear': h.clearSid, '/resume': olderSid, '/compact': h.sessionId }[command];
          const first = track(h.startWorker({ backendType: backend }));
          await first.waitFor(() => promptReadyCount(first) > 0, 'the CLI to be ready');
          await backgroundTurn(h, first, 'R1 before the switch');
          await fastPassthrough(
            h,
            first,
            command === '/resume' ? `/resume ${olderSid}` : command,
            command === '/compact' ? undefined : current,
          );
          await backgroundTurn(h, first, 'R2 after the switch');
          expect(readFileSync(h.transcript(current), 'utf8')).toContain('R2 after the switch');

          const restarted = await coldRestartTracked(h, first, { backendType: backend, cliSessionId: recordedCliSessionId(first) }, track);
          expect(h.launches().at(-1)?.sid, first.logs.join('')).toBe(current);
          await backgroundTurn(h, restarted, 'R3 after the restart');
          expect(readFileSync(h.transcript(current), 'utf8')).toContain('R3 after the restart');
          expect(restarted.finals().filter(text => /R[12] |OLD/.test(text)), restarted.logs.join('')).toEqual([]);
        });
      }, 150_000);
    });
  }

  concurrentBatch('batch 3: pre-upgrade records', () => {
    it.concurrent('a record from before the upgrade, its pane gone, resumes the conversation it names, as it always did', () =>
      withHarness({ turnMs: 200 }, async (h, track) => {
        const first = track(h.startWorker());
        await first.waitFor(() => promptReadyCount(first) > 0, 'the CLI to be ready');
        await backgroundTurn(h, first, 'R1 before the clear');
        await fastPassthrough(h, first, '/clear', h.clearSid);

        // The worker that ran the /clear reported nothing: no CLI session id on record.
        const restarted = await coldRestartTracked(h, first, {}, track);
        expect(h.launches().at(-1)?.sid).toBe(h.sessionId);
        await backgroundTurn(h, restarted, 'R2 after the restart');
        expect(readFileSync(h.transcript(h.sessionId), 'utf8')).toContain('R2 after the restart');
        expect(restarted.notices(), restarted.logs.join('')).toEqual([]);
      }), 150_000);

    it.concurrent('a record from before the upgrade, its pane alive, is brought up to date by the re-attached worker', () =>
      withHarness({ turnMs: 200 }, async (h, track) => {
        const first = track(h.startWorker());
        await first.waitFor(() => promptReadyCount(first) > 0, 'the CLI to be ready');
        await backgroundTurn(h, first, 'R1 before the clear');
        await fastPassthrough(h, first, '/clear', h.clearSid);
        await backgroundTurn(h, first, 'R2 after the clear');

        // Re-attached to the live pane by a daemon whose record predates the /clear.
        const reattached = await restartTracked(h, first, track);
        await backgroundTurn(h, reattached, 'R3 after the upgrade');
        await coldRestartTracked(h, reattached, { cliSessionId: recordedCliSessionId(reattached) }, track);
        expect(h.launches().at(-1)?.sid, reattached.logs.join('')).toBe(h.clearSid);
      }), 150_000);
  });

  it('a forked session is put on record once its transcript holds the conversation; a restart before that forks again', () => {
    const parentSid = randomUUID();
    return withHarness({ turnMs: 200, history: { sid: parentSid, reply: 'PARENT reply' } }, async (h, track) => {
      // The daemon keeps asking for the fork until the child reports its own id.
      const nextLaunch = (g: Generation) => {
        const recorded = recordedCliSessionId(g);
        return recorded ? { cliSessionId: recorded, forkSession: false } : { cliSessionId: parentSid, forkSession: true };
      };
      const first = track(h.startWorker({ resume: true, cliSessionId: parentSid, forkSession: true }));
      await first.waitFor(() => promptReadyCount(first) > 0, 'the forked CLI to be ready');
      // Cross bridge poll ticks while Claude already names the fork's id and its
      // file holds only metadata records.
      await new Promise(done => setTimeout(done, 1_500));

      const second = await coldRestartTracked(h, first, nextLaunch(first), track);
      expect(h.launches().at(-1), first.logs.join('')).toEqual({ sid: h.forkSid, args: expect.arrayContaining(['--fork-session']) });
      await runBackgroundTurn(h, second, 'R1 in the fork');
      await second.waitFor(
        () => recordedCliSessionId(second) === h.forkSid,
        'the fork session id to be recorded after the first conversation turn',
        15_000,
      );

      const third = await coldRestartTracked(h, second, nextLaunch(second), track);
      expect(h.launches().at(-1), second.logs.join('')).toEqual({ sid: h.forkSid, args: expect.not.arrayContaining(['--fork-session']) });
      expect(third.notices()).toEqual([]);
    });
  }, 150_000);
});
