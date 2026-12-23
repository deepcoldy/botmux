/**
 * Claude transcript rotation across a daemon restart, against a REAL worker
 * (tmux backend + claude-code adapter + transcript bridge) and a fake Claude
 * Code that keeps its pid-state record the way 2.1.305 does: `/clear` and
 * in-pane `/resume` rewrite `sessions/<pid>.json`'s sessionId, `/compact`
 * appends to the same transcript.
 *
 * Incident 2026-10-22 (session 6b50f4a4): `/clear` moved Claude to a new
 * transcript; after the fleet restart the re-attached worker kept reading the
 * pre-clear file, and four replies (background-task turns) never reached the
 * group, with nothing in the logs. Zero-injection mode, as on that bot: the
 * transcript is how every reply — local turns included — reaches the group.
 *
 * The worker is SIGKILLed between generations so the tmux pane and the fake
 * Claude survive, exactly like a daemon restart. Which launch layers sit in
 * front of the fake depends on the host (the OSC 7501 relay needs bun to run
 * from source, the session scope needs a user systemd); the relay → scope →
 * CLI unwrapping itself is pinned in find-launched-cli-pid.test.ts.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { lookupCliDisplayName } from '../src/adapters/cli/display-names.js';
import { setDefaultLocale, t } from '../src/i18n/index.js';
import type { DaemonToWorker } from '../src/types.js';
import {
  backgroundTurn,
  claudeHarnessRunnable as runnable,
  cleanUpClaudeHarnesses,
  promptReadyCount,
  runBackgroundTurn,
  settled,
  setupFakeClaude as setup,
  type Generation,
  type Harness,
} from './helpers/claude-worker-harness.js';

// The workers run with locale zh; the expected notice comes from the same key.
setDefaultLocale('zh');
const UNREAD_NOTICE = t('worker.claude_bridge_turn_unread', { cliName: lookupCliDisplayName('claude-code') ?? 'Claude Code' });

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

/** Event-driven replacement for harness `passthrough`'s fixed 1.5s post-settle sleep.
 *  When `expectedRotationSid` is given, resolves as soon as the worker logs the
 *  rotated transcript/session id (typically already observed during `settled`'s 2s
 *  quiescence window). */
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

describe.skipIf(!runnable)('Claude transcript rotation across a daemon restart', () => {
  concurrentBatch('batch 1: unknown launch layers', () => {
    it.concurrent.each(['node-cli', 'cli-named-launcher'] as const)('behind a launch layer nobody knows (%s), an unread turn is found under the pane and forwarded without a notice', layer =>
      withHarness({ turnMs: 3_500, unknownLayer: layer }, async (h, track) => {
        // The bound pid is the launcher: no pid-state record of its own, so the
        // bridge cannot follow /clear until the unread turn makes it look for the
        // Claude process under the pane.
        const g = track(h.startWorker());
        await g.waitFor(() => promptReadyCount(g) > 0, 'the CLI to be ready');
        await backgroundTurn(h, g, 'R1 before the clear');
        await fastPassthrough(h, g, '/clear');
        await backgroundTurn(h, g, 'R2 after the clear');
        expect(readFileSync(h.transcript(h.clearSid), 'utf8')).toContain('R2 after the clear');
        expect(g.finals().filter(text => text.includes('R2 '))).toHaveLength(1);
        expect(g.notices().map(n => n.message)).not.toContain(UNREAD_NOTICE);
      }), 150_000);
  });

  concurrentBatch('batch 2: mid-rewrite and stale pid-state recovery', () => {
    it.concurrent('a pid-state record caught mid-rewrite when the unread turn is judged raises no notice: a later look finds the turn', () =>
      withHarness({ turnMs: 3_500, unknownLayer: 'cli-named-launcher' }, async (h, track) => {
        // Claude rewrites the record in place on the busy→idle edge the turn is
        // judged on; on a loaded host the writer can wait between its truncate and
        // its write past the worker's re-reads (#3639). Here it lands only after
        // the judgement.
        const g = track(h.startWorker());
        await g.waitFor(() => promptReadyCount(g) > 0, 'the CLI to be ready');
        await backgroundTurn(h, g, 'R1 before the clear');
        await fastPassthrough(h, g, '/clear');
        h.stallPidStateRewrite();
        // Settled: the prompt edge that judged the turn has passed, the record empty.
        await runBackgroundTurn(h, g, 'R2 after the clear');
        expect(g.finals().filter(text => text.includes('R2 ')), g.logs.join('')).toEqual([]);
        h.landPidStateRewrite();
        await g.waitFor(() => g.finals().some(text => text.includes('R2 after the clear')), 'the forwarded reply "R2 after the clear"');
        expect(g.finals().filter(text => text.includes('R2 '))).toHaveLength(1);
        expect(g.notices().map(n => n.message), g.logs.join('')).not.toContain(UNREAD_NOTICE);
      }), 150_000);

    it.concurrent('with a pid-state record that keeps the spawn id, /clear is followed through the session files Claude holds open', () =>
      withHarness({ turnMs: 3_500, stalePidState: true }, async (h, track) => {
        // The record still names the pre-clear transcript after /clear; the tasks
        // dir Claude holds open names the session it writes now.
        const g = track(h.startWorker());
        await g.waitFor(() => promptReadyCount(g) > 0, 'the CLI to be ready');
        await backgroundTurn(h, g, 'R1 before the clear');
        await fastPassthrough(h, g, '/clear');
        await backgroundTurn(h, g, 'R2 via the open session files');
        // Settled on the post-clear file: the stale record does not pull it back.
        await backgroundTurn(h, g, 'R3 after the recovery');
        expect(readFileSync(h.transcript(h.clearSid), 'utf8')).toContain('R3 after the recovery');
        expect(g.finals().filter(text => /R[123] /.test(text)), g.logs.join('')).toHaveLength(3);
        expect(g.notices().map(n => n.message)).not.toContain(UNREAD_NOTICE);
      }), 150_000);
  });

  concurrentBatch('batch 3: unread notice and /clear restore', () => {
    it.concurrent('turns the bridge cannot read are reported once, and forwarded once the transcript is found', () =>
      withHarness({ turnMs: 3_500, pidStateGated: true }, async (h, track) => {
        // No pid-state record: after /clear nothing can tell the bridge where the
        // CLI writes. Turns long enough to be judged.
        const g = track(h.startWorker());
        await g.waitFor(() => promptReadyCount(g) > 0, 'the CLI to be ready');
        await backgroundTurn(h, g, 'R1 before the clear');
        await fastPassthrough(h, g, '/clear');

        for (const reply of ['R2 unread', 'R3 unread']) await runBackgroundTurn(h, g, reply);
        expect(readFileSync(h.transcript(h.clearSid), 'utf8')).toContain('R3 unread');
        expect(g.finals().filter(text => text.includes('unread'))).toEqual([]);
        expect(g.notices().filter(n => n.message === UNREAD_NOTICE), g.logs.join('')).toHaveLength(1);

        // Claude's state becomes readable: the bridge moves over and delivers the
        // replies it missed — once each, with no second notice.
        writeFileSync(h.pidStateGate, '');
        await g.waitFor(() => ['R2 unread', 'R3 unread'].every(reply => g.finals().some(text => text.includes(reply))),
          'the unread replies to be forwarded');
        expect(g.finals().filter(text => text.includes('unread'))).toHaveLength(2);
        expect(g.finals().filter(text => text.includes('R1 '))).toHaveLength(1);
        expect(g.notices().filter(n => n.message === UNREAD_NOTICE)).toHaveLength(1);
      }), 150_000);

    it.concurrent('after /clear, the restored worker reads the post-clear transcript and replays nothing', () =>
      withHarness({ turnMs: 200 }, async (h, track) => {
        const first = track(h.startWorker());
        await first.waitFor(() => promptReadyCount(first) > 0, 'the CLI to be ready');
        await backgroundTurn(h, first, 'R1 before the clear');
        const clearTurnId = await fastPassthrough(h, first, '/clear', h.clearSid);
        expect(first.messages.filter(m => m.type === 'turn_terminal' && m.turnId === clearTurnId)).toEqual([
          expect.objectContaining({
            type: 'turn_terminal',
            turnId: clearTurnId,
            status: 'completed',
            outputDisposition: 'nothing_to_send',
          }),
        ]);
        await backgroundTurn(h, first, 'R2 after the clear');
        expect(readFileSync(h.transcript(h.clearSid), 'utf8')).toContain('R2 after the clear');

        const restored = await restartTracked(h, first, track);
        await backgroundTurn(h, restored, 'R3 after the restart');
        expect(restored.finals().filter(text => /R[12] /.test(text)), restored.logs.join('')).toEqual([]);
        expect(restored.notices().map(n => n.message)).not.toContain(UNREAD_NOTICE);
      }), 150_000);
  });

  concurrentBatch('batch 4: local commands and /compact restore', () => {
    it.concurrent('serializes back-to-back local commands across their prompt-ready terminals', () =>
      withHarness({ turnMs: 200 }, async (h, track) => {
        const g = track(h.startWorker());
        await g.waitFor(() => promptReadyCount(g) > 0, 'the CLI to be ready');
        const modelTurnId = 'om_model_before_clear';
        const clearTurnId = 'om_clear_after_model';
        g.child.send({ type: 'raw_input', content: '/model', turnId: modelTurnId });
        g.child.send({ type: 'raw_input', content: '/clear', turnId: clearTurnId });

        await g.waitFor(() => ['/model', '/clear'].every(command => h.commands().includes(command)),
          'both native commands to execute');
        await g.waitFor(() => [modelTurnId, clearTurnId].every(turnId => g.messages.some(m =>
          m.type === 'turn_terminal' && m.turnId === turnId && m.status === 'completed')),
        'both local turns to settle');

        const messageIndex = (predicate: (m: (typeof g.messages)[number]) => boolean) => g.messages.findIndex(predicate);
        const modelTerminal = messageIndex(m => m.type === 'turn_terminal' && m.turnId === modelTurnId);
        const clearExecutionStart = messageIndex(m => m.type === 'turn_execution_started' && m.turnId === clearTurnId);
        expect(modelTerminal).toBeGreaterThanOrEqual(0);
        expect(clearExecutionStart).toBeGreaterThan(modelTerminal);
        expect(g.messages.filter(m => m.type === 'turn_terminal' && (m.turnId === modelTurnId || m.turnId === clearTurnId)))
          .toEqual([
            expect.objectContaining({ turnId: modelTurnId, status: 'completed', outputDisposition: 'nothing_to_send' }),
            expect.objectContaining({ turnId: clearTurnId, status: 'completed', outputDisposition: 'nothing_to_send' }),
          ]);
      }), 150_000);

    it.concurrent('after /compact, the restored worker stays on the same transcript and replays nothing', () =>
      withHarness({ turnMs: 200 }, async (h, track) => {
        const first = track(h.startWorker());
        await first.waitFor(() => promptReadyCount(first) > 0, 'the CLI to be ready');
        await backgroundTurn(h, first, 'R1 before the compact');
        const compactTurnId = await fastPassthrough(h, first, '/compact');
        expect(first.messages.filter(m => m.type === 'turn_terminal' && m.turnId === compactTurnId)).toEqual([]);
        expect(readFileSync(h.transcript(h.sessionId), 'utf8')).toContain('compact_boundary');

        const restored = await restartTracked(h, first, track);
        await backgroundTurn(h, restored, 'R2 after the restart');
        expect(readFileSync(h.transcript(h.sessionId), 'utf8')).toContain('R2 after the restart');
        expect(restored.finals().filter(text => text.includes('R1 ')), restored.logs.join('')).toEqual([]);
        expect(restored.notices().map(n => n.message)).not.toContain(UNREAD_NOTICE);
      }), 150_000);
  });

  it('an in-pane /resume to an older conversation forwards only what happens after it', () => {
    const olderSid = randomUUID();
    return withHarness({ turnMs: 200, history: { sid: olderSid, reply: 'OLD reply from an hour ago' } }, async (h, track) => {
      const g = track(h.startWorker());
      await g.waitFor(() => promptReadyCount(g) > 0, 'the CLI to be ready');
      await backgroundTurn(h, g, 'R1 before the resume');
      await fastPassthrough(h, g, `/resume ${olderSid}`, olderSid);
      await backgroundTurn(h, g, 'R2 after the resume');
      expect(readFileSync(h.transcript(olderSid), 'utf8')).toContain('R2 after the resume');
      expect(g.finals().filter(text => text.includes('OLD reply')), g.logs.join('')).toEqual([]);
    });
  }, 150_000);
});
