import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ updateSession: vi.fn() }));

vi.mock('../src/config.js', () => ({
  config: { session: { dataDir: '/tmp/initial-opening-cancel' } },
}));
vi.mock('../src/services/session-store.js', () => ({
  updateSession: mocks.updateSession,
}));
vi.mock('../src/services/prompt-context-store.js', () => ({
  removePromptContextForTurn: vi.fn(),
}));
vi.mock('../src/services/trigger-user-auth.js', () => ({
  TRIGGER_USER_AUTH_TOOLS: [],
}));
vi.mock('../src/core/active-identity-turns.js', () => ({
  releaseActiveIdentityTurn: vi.fn(),
}));
vi.mock('../src/core/cli-identity.js', () => ({
  clearSessionIdentity: vi.fn(),
  clearSessionIdentityIfUnchanged: vi.fn(),
  readSessionIdentityBodyForInvalidation: vi.fn(),
}));
vi.mock('../src/core/lark-tool-delegation.js', () => ({
  rememberLarkToolDelegation: vi.fn(),
}));
vi.mock('../src/core/hosted-turn-provenance.js', () => ({
  hostedTurnProvenance: {
    releaseTurn: vi.fn(() => false),
    boundSourceRefForTurn: vi.fn(() => undefined),
  },
}));
vi.mock('../src/core/pending-repo-journal.js', () => ({
  persistedCancelledCardTurnId: vi.fn(() => undefined),
  recordCancelledPreparationTurn: (session: any, turnId: string | undefined) => {
    if (!turnId) return;
    session.cancelledPreparationTurnIds = [
      ...new Set([...(session.cancelledPreparationTurnIds ?? []), turnId]),
    ].slice(-16);
  },
}));

import {
  commitInitialStartOpeningCancellation,
  consumeCancelledInitialOpening,
} from '../src/core/pending-opening-stop.js';
import type { DaemonSession } from '../src/core/types.js';

function makeDs(overrides: Partial<DaemonSession> = {}): DaemonSession {
  return {
    session: {
      sessionId: 'sess-open', chatId: 'oc_open', rootMessageId: 'om_root', status: 'active',
      createdAt: new Date().toISOString(), cliId: 'claude-code',
    },
    worker: null,
    workerPort: null,
    workerToken: null,
    larkAppId: 'app-open',
    chatId: 'oc_open',
    chatType: 'group',
    scope: 'thread',
    spawnedAt: Date.now(),
    lastMessageAt: Date.now(),
    hasHistory: false,
    initialStartPending: true,
    pendingRepo: false,
    pendingPrompt: 'hello',
    pendingTurnId: 'om_open',
    ...overrides,
  } as DaemonSession;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('pinned initial opening cancellation', () => {
  it('tombstones the turn, clears opening buffers and marks the fork helper to skip', () => {
    const ds = makeDs();

    expect(commitInitialStartOpeningCancellation(ds, { expectedTurnId: 'om_open' }))
      .toEqual({ cancelled: true, turnId: 'om_open' });

    expect(ds.session.cancelledActivationTurnIds).toEqual(['om_open']);
    expect(ds.session.cancelledPreparationTurnIds).toEqual(['om_open']);
    expect(ds.pendingPrompt).toBeUndefined();
    expect(ds.pendingTurnId).toBeUndefined();
    expect(ds.initialStartPending).toBe(false);
    expect(ds.cancelledInitialOpeningTurnId).toBe('om_open');
    expect(mocks.updateSession).toHaveBeenCalledWith(ds.session);
  });

  it('cancels a raw opening as well', () => {
    const ds = makeDs({
      pendingPrompt: undefined,
      pendingTurnId: undefined,
      pendingRawInput: '/compact',
      pendingRawTurnId: 'om_raw',
    } as any);

    expect(commitInitialStartOpeningCancellation(ds, { expectedTurnId: 'om_raw' }))
      .toEqual({ cancelled: true, turnId: 'om_raw' });
    expect(ds.pendingRawInput).toBeUndefined();
    expect(ds.pendingRawTurnId).toBeUndefined();
    expect(ds.cancelledInitialOpeningTurnId).toBe('om_raw');
  });

  it('refuses a different turn, a live worker, or a pendingRepo opening', () => {
    const different = makeDs();
    expect(commitInitialStartOpeningCancellation(different, { expectedTurnId: 'om_other' }).cancelled).toBe(false);
    expect(different.pendingTurnId).toBe('om_open');

    const live = makeDs({ worker: { killed: false } as any });
    expect(commitInitialStartOpeningCancellation(live, { expectedTurnId: 'om_open' }).cancelled).toBe(false);

    const pendingRepo = makeDs({ pendingRepo: true } as any);
    expect(commitInitialStartOpeningCancellation(pendingRepo, { expectedTurnId: 'om_open' }).cancelled).toBe(false);
    expect(mocks.updateSession).not.toHaveBeenCalled();
  });

  it('restores state and leaves buffers intact when persisting the tombstone fails', () => {
    mocks.updateSession.mockImplementationOnce(() => { throw new Error('disk full'); });
    const ds = makeDs();

    expect(commitInitialStartOpeningCancellation(ds, { expectedTurnId: 'om_open' }).cancelled).toBe(false);
    expect(ds.session.cancelledActivationTurnIds).toBeUndefined();
    expect(ds.session.cancelledPreparationTurnIds).toBeUndefined();
    expect(ds.pendingPrompt).toBe('hello');
    expect(ds.pendingTurnId).toBe('om_open');
    expect(ds.initialStartPending).toBe(true);
    expect(ds.cancelledInitialOpeningTurnId).toBeUndefined();
  });

  it('keeps the initial-start gate held while a surviving follower remains queued', () => {
    const ds = makeDs();
    ds.session.queuedActivationTail = [
      { id: 'tail-next', order: 1, turnId: 'om_next', userPrompt: 'next', cliInput: { content: 'next' } },
    ];

    expect(commitInitialStartOpeningCancellation(ds, { expectedTurnId: 'om_open' })).toEqual({
      cancelled: true,
      turnId: 'om_open',
    });
    expect(ds.initialStartPending).toBe(true);
    expect(consumeCancelledInitialOpening(ds)).toBe('om_open');
    expect(ds.initialStartPending).toBe(true);
  });

  it('does not drop a gate raised by a concurrent promoted journal when consuming the marker', () => {
    const ds = makeDs();
    expect(commitInitialStartOpeningCancellation(ds, { expectedTurnId: 'om_open' }).cancelled).toBe(true);
    expect(ds.initialStartPending).toBe(false);
    ds.initialStartPending = true;
    ds.session.queuedActivationPending = true;
    ds.session.queuedActivationTurnId = 'om_next';
    ds.session.queuedActivationInput = { content: 'next' } as any;

    expect(consumeCancelledInitialOpening(ds)).toBe('om_open');
    expect(ds.initialStartPending).toBe(true);
  });

  it('consumeCancelledInitialOpening clears the marker once and drops matching turn ids', () => {
    const ds = makeDs();
    commitInitialStartOpeningCancellation(ds, { expectedTurnId: 'om_open' });
    // Simulate the fork helper still observing the opening turn id.
    ds.pendingTurnId = 'om_open';

    expect(consumeCancelledInitialOpening(ds)).toBe('om_open');
    expect(ds.cancelledInitialOpeningTurnId).toBeUndefined();
    expect(ds.pendingTurnId).toBeUndefined();
    expect(ds.initialStartPending).toBe(false);
    expect(consumeCancelledInitialOpening(ds)).toBeUndefined();
  });
});
