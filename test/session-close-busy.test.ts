import { describe, expect, it } from 'vitest';
import { sessionCloseBusyState } from '../src/core/session-close-busy.js';
import type { DaemonSession } from '../src/core/types.js';
import type { Session } from '../src/types.js';

function makeDs(overrides: Partial<DaemonSession> & { sessionOverrides?: Partial<Session> } = {}): DaemonSession {
  const { sessionOverrides, ...dsOverrides } = overrides;
  return {
    session: {
      sessionId: 'session-1',
      chatId: 'oc_chat',
      rootMessageId: 'om_root',
      title: 'Task',
      status: 'active',
      createdAt: '2026-12-22T00:00:00.000Z',
      scope: 'thread',
      chatType: 'group',
      larkAppId: 'cli_test',
      workingDir: '/tmp/project',
      cliId: 'claude-code',
      ...sessionOverrides,
    } as Session,
    worker: { killed: false },
    workerReady: true,
    lastScreenStatus: 'idle',
    larkAppId: 'cli_test',
    chatId: 'oc_chat',
    chatType: 'group',
    scope: 'thread',
    workerPort: null,
    workerToken: null,
    spawnedAt: 0,
    cliVersion: '1',
    lastMessageAt: 0,
    hasHistory: true,
    ...dsOverrides,
  } as DaemonSession;
}

describe('sessionCloseBusyState', () => {
  it('keeps idle/limited sessions free of confirmation, including a retained old currentTurnId', () => {
    expect(sessionCloseBusyState(makeDs({ currentTurnId: 'turn-old' }))).toBeUndefined();
    expect(sessionCloseBusyState(makeDs({ lastScreenStatus: 'limited' }))).toBeUndefined();
    expect(sessionCloseBusyState(makeDs({
      lastScreenStatus: 'idle',
      sessionOverrides: { pendingRepoSetup: { requestedAt: '2026-12-22T00:00:00.000Z' } as any },
    }))).toBeUndefined();
  });

  it.each(['starting', 'working', 'analyzing', 'stalled'] as const)('treats a live %s screen as main-turn work', status => {
    expect(sessionCloseBusyState(makeDs({ lastScreenStatus: status }))).toEqual({
      mainTurn: true, queuedInput: false, backgroundTasks: 0,
    });
  });

  it('does not trust a stale busy screen or background count after the worker died', () => {
    expect(sessionCloseBusyState(makeDs({
      worker: { killed: true },
      lastScreenStatus: 'working',
      backgroundTaskCount: 3,
    }))).toBeUndefined();
  });

  it('treats a not-yet-ready live worker as startup work even with an old idle frame', () => {
    expect(sessionCloseBusyState(makeDs({ workerReady: false }))?.mainTurn).toBe(true);
  });

  it('counts live background agents/Bash/Monitors independently of the idle main turn', () => {
    expect(sessionCloseBusyState(makeDs({ backgroundTaskCount: 2 }))).toEqual({
      mainTurn: false, queuedInput: false, backgroundTasks: 2,
    });
  });

  it('treats the zero-count bounded Monitor hold as background work (floor count 1)', () => {
    expect(sessionCloseBusyState(makeDs({
      backgroundTaskCount: undefined,
      lastScreenCotHoldForBackground: true,
    }))).toEqual({ mainTurn: false, queuedInput: false, backgroundTasks: 1 });
  });

  it('does not trust the hold flag after the worker died', () => {
    expect(sessionCloseBusyState(makeDs({
      worker: { killed: true },
      lastScreenCotHoldForBackground: true,
    }))).toBeUndefined();
  });

  it('clears the hold once the next frame reports it false', () => {
    const ds = makeDs({ lastScreenCotHoldForBackground: true });
    expect(sessionCloseBusyState(ds)).toBeDefined();
    ds.lastScreenCotHoldForBackground = false;
    expect(sessionCloseBusyState(ds)).toBeUndefined();
  });

  it.each([
    ['pending ordinary input', { pendingOrdinaryInput: true }, { mainTurn: false, queuedInput: true }],
    ['accepted unsettled input', { unsettledAcceptedInput: true }, { mainTurn: true, queuedInput: false }],
    ['unsettled raw input', { rawInputUnsettled: true }, { mainTurn: true, queuedInput: false }],
    ['post-terminal direct work', { postTerminalLiveWork: true }, { mainTurn: true, queuedInput: false }],
    ['queued card command', { queuedCardCommand: true }, { mainTurn: false, queuedInput: true }],
  ] as const)('uses independent live evidence: %s', (_name, evidence, expected) => {
    expect(sessionCloseBusyState(makeDs(), evidence)).toMatchObject(expected);
  });

  it('keeps durable activation and daemon-buffered work protected without a live worker', () => {
    expect(sessionCloseBusyState(makeDs({
      worker: null,
      sessionOverrides: { queuedActivationPending: true },
    }))).toMatchObject({ queuedInput: true });
    expect(sessionCloseBusyState(makeDs({ worker: null, pendingRawInput: '/goal' })))
      .toMatchObject({ queuedInput: true });
    expect(sessionCloseBusyState(makeDs({ worker: null, sessionOverrides: { queued: true } })))
      .toMatchObject({ queuedInput: true });
  });

  it('combines simultaneous reasons for the confirmation copy', () => {
    expect(sessionCloseBusyState(makeDs({
      lastScreenStatus: 'working',
      backgroundTaskCount: 4,
      remoteFollowUpQueued: { turnId: 'turn-1' },
    }))).toEqual({ mainTurn: true, queuedInput: true, backgroundTasks: 4 });
  });
});
