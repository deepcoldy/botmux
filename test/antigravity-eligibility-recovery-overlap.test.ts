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
      turnId: 'om_orig', caller: { requestUserOpenId: 'ou_owner', source: 'user_message' }, userPrompt: 'original request',
    },
  };
  pool.setActiveSessionsRegistry(new Map([[activeSessionKey(ds), ds]]));
  pool.__testOnly_setupWorkerHandlers(ds, worker as never, { ready: true, failureNotified: false } as never, 1);
  return { ds, worker, sent, replies, pool, session };
}

async function flush() {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}
async function arm(h: Awaited<ReturnType<typeof setup>>, replayEligible = true) {
  h.worker.emit('message', {
    type: 'turn_input_superseded', turnId: 'om_orig', reason: 'antigravity_eligibility_recovery', rememberTerminal: false,
  });
  h.worker.emit('message', {
    type: 'antigravity_eligibility_recovery', turnId: 'om_orig', originTurnId: 'om_orig',
    attempt: 1, maxAttempts: 2, delayMs: 2_000, category: 'transport_eof', replayEligible,
  });
  await flush();
  expect(h.ds.antigravityEligibilityRecovery?.isActive()).toBe(true);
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
});
