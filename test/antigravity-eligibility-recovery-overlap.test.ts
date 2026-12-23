import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

let seq = 0;
async function setup() {
  const app = `agy_elig_fake_clock_${++seq}`;
  const { registerBot } = await import('../src/bot-registry.js');
  const sessionStore = await import('../src/services/session-store.js');
  const pool = await import('../src/core/worker-pool.js');
  const { activeSessionKey } = await import('../src/core/types.js');
  registerBot({ larkAppId: app, larkAppSecret: 'test-secret', cliId: 'antigravity', allowedUsers: ['ou_owner'], disableStreamingCard: true } as never);
  sessionStore.init(app);
  const replies: unknown[][] = [];
  pool.initWorkerPool({
    sessionReply: async (...args: unknown[]) => { replies.push(args); return 'om_reply'; },
    getSessionWorkingDir: () => '/tmp',
    getActiveCount: () => 1,
    closeSession: () => {},
  } as never);
  const session = sessionStore.createSession(`oc_${app}`, `om_root_${app}`, 'probe', 'group', 'chat');
  session.ownerOpenId = 'ou_owner';
  session.lastCliInput = 'original request';
  session.lastUserPrompt = 'original request';
  session.lastCliInputTurnId = 'om_orig';
  session.workerGeneration = 1;
  sessionStore.updateSession(session);
  const worker = Object.assign(new EventEmitter(), {
    killed: false, pid: 4242 + seq, stdout: new EventEmitter(), stderr: new EventEmitter(),
  });
  const sent: Array<Record<string, any>> = [];
  Object.assign(worker, {
    send: (msg: Record<string, any>) => { sent.push(msg); return true; },
    kill: () => { worker.killed = true; return true; },
  });
  const ds: any = {
    session, larkAppId: app, chatId: session.chatId, chatType: 'group', scope: 'chat', worker,
    workerGeneration: 1, workerPort: 9999, workerReady: true, cliReady: true,
    spawnedAt: Date.now(), lastMessageAt: 1000,
    lastCliInput: 'original request', lastUserPrompt: 'original request', lastCliInputTurnId: 'om_orig',
    activeInteractiveTurn: {
      turnId: 'om_orig', caller: {
        requestUserOpenId: 'ou_owner', requestLarkAppId: app, senderType: 'user', source: 'user_message',
      }, userPrompt: 'original request',
    },
  };
  pool.setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
  pool.__testOnly_setupWorkerHandlers(ds, worker as never, { ready: true, failureNotified: false } as never, 1);
  return { ds, worker, sent, replies, pool, session };
}

async function flush() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}
async function arm(h: Awaited<ReturnType<typeof setup>>, replayEligible = true, expectActive = true) {
  h.worker.emit('message', {
    type: 'turn_input_superseded', turnId: 'om_orig', reason: 'antigravity_eligibility_recovery', rememberTerminal: false,
  });
  h.worker.emit('message', {
    type: 'antigravity_eligibility_recovery', turnId: 'om_orig', originTurnId: 'om_orig',
    attempt: 1, maxAttempts: 2, delayMs: 2_000, category: 'transport_eof', replayEligible,
    ...(!replayEligible ? { announceNoReplayRestart: true } : {}),
  });
  await flush();
  expect(h.ds.antigravityEligibilityRecovery?.isActive() ?? false).toBe(expectActive);
}

function setCurrentTurn(h: Awaited<ReturnType<typeof setup>>, turnId: string): void {
  const input = `request for ${turnId}`;
  h.ds.lastCliInput = input;
  h.ds.lastUserPrompt = input;
  h.ds.lastCliInputTurnId = turnId;
  h.ds.session.lastCliInput = input;
  h.ds.session.lastUserPrompt = input;
  h.ds.session.lastCliInputTurnId = turnId;
  h.ds.activeInteractiveTurn = {
    turnId,
    caller: {
      requestUserOpenId: 'ou_owner', requestLarkAppId: h.ds.larkAppId,
      senderType: 'user', source: 'user_message',
    },
    userPrompt: input,
  };
}

afterEach(() => { vi.useRealTimers(); });

describe('Antigravity eligibility recovery overlap settlement', () => {
  it('late completed terminal must cancel restart and replay', async () => {
    vi.useFakeTimers();
    const h = await setup();
    await arm(h);
    h.worker.emit('message', { type: 'turn_terminal', sessionId: h.session.sessionId, turnId: 'om_orig', status: 'completed' });
    await flush();
    await vi.advanceTimersByTimeAsync(2_000);
    await flush();
    const restart = h.sent.find(m => m.type === 'restart');
    if (restart) {
      h.worker.emit('message', { type: 'restart_result', attemptId: restart.attemptId, status: 'succeeded', category: 'prompt_ready' });
      await flush();
    }
    expect(h.sent.map(m => `${m.type}:${m.turnId ?? ''}`)).toEqual([]);
  });

  it('new input cancellation must compensate the retired original turn', async () => {
    vi.useFakeTimers();
    const h = await setup();
    await arm(h);
    h.ds.lastMessageAt = 1001;
    expect(h.pool.sendWorkerInput(h.ds, 'new request', 'om_new')).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    await flush();
    expect(h.replies.length > 0 || h.session.lastFailedTurn !== undefined).toBe(true);
  });

  it('worker exit cancellation must compensate the retired original turn', async () => {
    vi.useFakeTimers();
    const h = await setup();
    await arm(h);
    h.worker.emit('exit', 1, null);
    await vi.advanceTimersByTimeAsync(2_000);
    await flush();
    expect(h.replies.length > 0 || h.session.lastFailedTurn !== undefined).toBe(true);
  });

  it('noReplay restart failure must settle its announced restart', async () => {
    vi.useFakeTimers();
    const h = await setup();
    await arm(h, false);
    // Admission itself publishes exactly one noReplay restart notice.
    expect(h.replies).toHaveLength(1);
    h.replies.length = 0;
    await vi.advanceTimersByTimeAsync(2_000);
    await flush();
    const restart = h.sent.find(m => m.type === 'restart');
    expect(restart).toBeDefined();
    h.worker.emit('message', { type: 'restart_result', attemptId: restart!.attemptId, status: 'failed', category: 'spawn_failed' });
    await flush();
    expect(h.replies.length).toBeGreaterThan(0);
  });

  it.each([
    ['native start', { type: 'native_input_consumed', turnId: 'om_orig', proofKind: 'antigravity_transcript_user_record' }],
    ['worker evidence cancellation', { type: 'antigravity_eligibility_recovery_cancel', turnId: 'om_orig', originTurnId: 'om_orig', evidence: 'start' }],
    ['final output', { type: 'final_output', turnId: 'om_orig', lastUuid: 'late-final', content: 'late answer' }],
  ])('late authoritative %s cancels recovery without compensation', async (_label, event) => {
    vi.useFakeTimers();
    const h = await setup();
    await arm(h);
    h.worker.emit('message', { ...event, sessionId: h.session.sessionId });
    await vi.advanceTimersByTimeAsync(2_000);
    await flush();
    expect(h.ds.antigravityEligibilityRecovery?.isActive()).toBe(false);
    expect(h.sent).toEqual([]);
    expect(h.session.lastFailedTurn).toBeUndefined();
  });

  it('compensates when the worker exits after recovery admission but before supersession', async () => {
    vi.useFakeTimers();
    const h = await setup();
    h.worker.emit('message', {
      type: 'antigravity_eligibility_recovery', turnId: 'om_orig', originTurnId: 'om_orig',
      attempt: 1, maxAttempts: 2, delayMs: 2_000, category: 'transport_eof', replayEligible: true,
    });
    await flush();
    expect(h.ds.antigravityEligibilityRecovery?.isActive()).toBe(true);
    h.worker.emit('exit', 1, null);
    await vi.advanceTimersByTimeAsync(2_000);
    await flush();
    expect(h.replies.length > 0 || h.session.lastFailedTurn !== undefined).toBe(true);
  });

  it('does not compensate a completed second turn refused by an active first recovery', async () => {
    vi.useFakeTimers();
    const h = await setup();
    await arm(h);
    setCurrentTurn(h, 'om_second');
    h.worker.emit('message', {
      type: 'turn_terminal', sessionId: h.session.sessionId, turnId: 'om_second', status: 'completed',
    });
    h.worker.emit('message', {
      type: 'antigravity_eligibility_recovery', turnId: 'om_second', originTurnId: 'om_second',
      attempt: 1, maxAttempts: 2, delayMs: 2_000, category: 'transport_eof', replayEligible: true,
    });
    await flush();
    expect(h.ds.antigravityEligibilityRecovery?.activeTurnId()).toBe('om_orig');
    expect(h.session.lastFailedTurn).toBeUndefined();
    expect(h.replies).toEqual([]);
    expect(h.sent.filter(m => m.type === 'antigravity_eligibility_recovery_cancel')).toEqual([
      expect.objectContaining({ turnId: 'om_second' }),
    ]);
  });

  it('does not compensate completed evidence when replay caller provenance is unusable', async () => {
    vi.useFakeTimers();
    const h = await setup();
    h.ds.activeInteractiveTurn.caller = {
      requestUserOpenId: 'ou_foreign_bot', requestLarkAppId: h.ds.larkAppId, senderType: 'bot',
    };
    h.worker.emit('message', {
      type: 'turn_terminal', sessionId: h.session.sessionId, turnId: 'om_orig', status: 'completed',
    });
    h.worker.emit('message', {
      type: 'antigravity_eligibility_recovery', turnId: 'om_orig', originTurnId: 'om_orig',
      attempt: 1, maxAttempts: 2, delayMs: 2_000, category: 'transport_eof', replayEligible: true,
    });
    await flush();
    expect(h.session.lastFailedTurn).toBeUndefined();
    expect(h.replies).toEqual([]);
    expect(h.sent).toEqual([
      expect.objectContaining({ type: 'antigravity_eligibility_recovery_cancel', turnId: 'om_orig' }),
    ]);
  });

  it('publishes only fallback when noReplay recovery is refused by an active episode', async () => {
    vi.useFakeTimers();
    const h = await setup();
    await arm(h);
    setCurrentTurn(h, 'om_second');
    h.worker.emit('message', {
      type: 'antigravity_eligibility_recovery', turnId: 'om_second', originTurnId: 'om_second',
      attempt: 1, maxAttempts: 2, delayMs: 2_000, category: 'transport_eof', replayEligible: false, announceNoReplayRestart: true,
    });
    h.worker.emit('message', {
      type: 'turn_input_superseded', turnId: 'om_second', reason: 'structured_pre_start_expired', rememberTerminal: false,
    });
    await flush();
    // Exactly one fallback result; no additional "restart admitted" notice.
    expect(h.replies).toHaveLength(1);
    expect(h.ds.antigravityEligibilityRecovery?.activeTurnId()).toBe('om_orig');
    expect(h.sent).toEqual([
      expect.objectContaining({ type: 'antigravity_eligibility_recovery_cancel', turnId: 'om_second' }),
    ]);
  });

  it('refuses replay when the original caller cannot be preserved as a trusted principal', async () => {
    vi.useFakeTimers();
    const h = await setup();
    h.ds.activeInteractiveTurn.caller = {
      requestUserOpenId: 'ou_foreign_bot',
      requestLarkAppId: h.ds.larkAppId,
      senderType: 'bot',
    };
    await arm(h, true, false);
    await vi.advanceTimersByTimeAsync(2_000);
    await flush();
    const restart = h.sent.find(m => m.type === 'restart');
    if (restart) {
      h.worker.emit('message', { type: 'restart_result', attemptId: restart.attemptId, status: 'succeeded', category: 'prompt_ready' });
      await flush();
    }
    expect(h.sent.filter(m => m.type === 'message')).toEqual([]);
    expect(h.sent.map(m => m.type)).toContain('antigravity_eligibility_recovery_cancel');
    expect(h.replies.length > 0 || h.session.lastFailedTurn !== undefined).toBe(true);
  });
});
