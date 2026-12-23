import { describe, expect, it } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';
import type { Session } from '../src/types.js';
import {
  hasNonActivationSessionMutationOwnership,
  hasProtectedSessionMutationOwnership,
  protectedSessionMutationReasons,
  restartBlockedMessage,
} from '../src/core/session-mutation-guard.js';

function session(overrides: Partial<Session> = {}): Session {
  return {
    sessionId: 'guard-session',
    chatId: 'oc_chat',
    rootMessageId: 'om_root',
    title: 'guard',
    status: 'active',
    createdAt: new Date('2026-01-01T00:00:00Z').toISOString(),
    ...overrides,
  };
}

describe('hasProtectedSessionMutationOwnership', () => {
  it.each([
    ['generic activation head', { queuedActivationPending: true }],
    ['durable successor tail', {
      queuedActivationTail: [{
        id: 'tail-1', order: 1, userPrompt: 'N+1',
        cliInput: { content: 'N+1' }, turnId: 'turn-n-plus-1',
      }],
    }],
    ['principal-lane full-turn tail', {
      principalLaneQueuedTurns: [{
        version: 1,
        turnId: 'om_b2',
        caller: { requestUserOpenId: 'ou_b', senderType: 'user' },
        userPrompt: 'B2',
        title: 'B2',
        cliInput: { content: 'B2' },
        createdAt: new Date('2026-01-01T00:00:00Z').toISOString(),
        resume: true,
        dispatchState: 'queued',
      }],
    }],
    ['pending repository setup', {
      pendingRepoSetup: { mode: 'picker', prompt: 'OPENING_N' },
    }],
    ['dashboard backlog', { queued: true, queuedPrompt: 'OPENING_N' }],
    ['Codex App ledger', {
      cliId: 'codex-app',
      codexAppDispatchLedger: [{
        dispatchId: 'dispatch-n', turnId: 'turn-n', state: 'accepted', content: 'N',
      }],
    }],
  ] as const)('protects %s', (_name, overrides) => {
    expect(hasProtectedSessionMutationOwnership(session(overrides as Partial<Session>))).toBe(true);
  });

  it('protects a runtime-only opening claim but leaves a truly idle row mutable', () => {
    const ds = {
      session: session(),
      initialStartPending: true,
    } as DaemonSession;
    expect(hasProtectedSessionMutationOwnership(ds)).toBe(true);
    expect(hasProtectedSessionMutationOwnership(session())).toBe(false);
  });

  it('classifies backend-neutral ownership separately from Codex App dispatches', () => {
    expect(protectedSessionMutationReasons(session({
      cliId: 'traex',
      queued: true,
      pendingRepoSetup: { mode: 'picker', prompt: 'OPENING_N' },
    }))).toEqual(['queued_todo', 'repository_setup']);
    expect(protectedSessionMutationReasons(session({
      cliId: 'codex-app',
      codexAppDispatchLedger: [{
        dispatchId: 'dispatch-n', turnId: 'turn-n', state: 'accepted', content: 'N',
      }],
    }))).toEqual(['codex_app_dispatch']);
  });
});

describe('hasNonActivationSessionMutationOwnership', () => {
  it('allows activation-only restart ownership while preserving every other protected gate', () => {
    const activationOnly = {
      session: session({
        queuedActivationPending: true,
        queuedActivationTail: [{
          id: 'tail-1', order: 1, userPrompt: 'N+1',
          cliInput: { content: 'N+1' }, turnId: 'turn-n-plus-1',
        }],
      }),
      initialStartPending: true,
    } as DaemonSession;
    expect(hasProtectedSessionMutationOwnership(activationOnly)).toBe(true);
    expect(hasNonActivationSessionMutationOwnership(activationOnly)).toBe(false);
    expect(hasNonActivationSessionMutationOwnership({ session: session() })).toBe(false);
    // A bare start reservation or an unpromoted tail has no live replay observer.
    expect(hasNonActivationSessionMutationOwnership({ session: session(), initialStartPending: true })).toBe(true);
    expect(hasNonActivationSessionMutationOwnership({
      session: session({
        queuedActivationTail: [{
          id: 'tail-1', order: 1, userPrompt: 'N+1', cliInput: { content: 'N+1' }, turnId: 'turn-n-plus-1',
        }],
      }),
      initialStartPending: true,
    })).toBe(true);
    for (const overrides of [
      { queued: true },
      { pendingRepoSetup: { mode: 'picker', prompt: 'OPENING_N' } },
      { principalLaneQueuedTurns: [{ turnId: 'om_b2' }] },
      { codexAppDispatchLedger: [{ dispatchId: 'dispatch-n', turnId: 'turn-n', state: 'accepted', content: 'N' }] },
    ] as const) {
      expect(hasNonActivationSessionMutationOwnership({ session: session(overrides as Partial<Session>) })).toBe(true);
    }
  });
});

describe('parked Codex picker opening', () => {
  const picker = { mode: 'picker' as const, prompt: 'input', turnId: 'om_open' };
  const parked = {
    crashDiagnosticParked: true, cliStartupFailureReason: 'failed', workerReady: false,
    cliReady: false, initialStartPending: true,
    session: session({ cliId: 'codex', queuedActivationToken: 'token', queuedActivationPending: true,
      queuedActivationInput: { content: 'input' }, queuedActivationTurnId: 'om_open', pendingRepoSetup: picker }),
  };
  it('only releases the restart gate for the same parked opening, without clearing any journal', () => {
    const before = JSON.stringify(parked);
    expect(hasNonActivationSessionMutationOwnership(parked)).toBe(false);
    expect(hasProtectedSessionMutationOwnership(parked)).toBe(true);
    expect(hasNonActivationSessionMutationOwnership(parked.session)).toBe(true);
    expect(JSON.stringify(parked)).toBe(before);
    for (const change of [{ cliReady: true }, { workerReady: true }, { crashDiagnosticParked: false },
      { cliStartupFailureReason: undefined }]) {
      expect(hasNonActivationSessionMutationOwnership({ ...parked, ...change })).toBe(true);
    }
    const changes: Partial<Session>[] = [
      { cliSessionId: 'native' }, { cliId: 'claude' }, { queuedActivationToken: ' ' },
      { queuedActivationTurnId: ' ', pendingRepoSetup: { ...picker, turnId: ' ' } },
      { queuedActivationTurnId: '' }, { queuedActivationPending: false }, { queuedActivationInput: undefined },
      { queuedActivationInput: { content: ' ' } }, { pendingRepoSetup: { ...picker, turnId: 'other' } },
      { pendingRepoSetup: { ...picker, mode: 'auto_worktree' } },
      { pendingRepoSetup: { ...picker, rawInput: '/goal' } }, { queued: true },
    ];
    for (const change of changes) {
      expect(hasNonActivationSessionMutationOwnership({ ...parked, session: { ...parked.session, ...change } })).toBe(true);
    }
  });
});

describe('restartBlockedMessage', () => {
  it('words the refusal by the actual blocking owner', () => {
    const queued = restartBlockedMessage(session({ queued: true }));
    const repo = restartBlockedMessage(session({ pendingRepoSetup: { mode: 'picker', turnId: 't' } as never }));
    expect(queued).toContain('排队');
    expect(repo).toContain('仓库选择');
    expect(queued).not.toContain('Codex App');
  });

  it('skips the exempt parked picker and names queued_todo', () => {
    const parked = {
      session: session({
        cliId: 'codex',
        queued: true,
        queuedActivationPending: true,
        queuedActivationToken: 'tok',
        queuedActivationInput: { content: 'hi' } as never,
        queuedActivationTurnId: 'turn',
        pendingRepoSetup: { mode: 'picker', turnId: 'turn' } as never,
      }),
      crashDiagnosticParked: true,
      cliStartupFailureReason: 'x',
      workerReady: false,
      cliReady: false,
    };
    expect(restartBlockedMessage(parked)).toContain('排队中的待办');
    expect(restartBlockedMessage(parked)).not.toContain('仓库选择');
  });

  it('uses the Codex App wording only for codex-app, not a plain codex ledger', () => {
    // codexAppDispatchLedger is an array; an object wrapper would yield no
    // reason and silently fall through to the generic message.
    const ledger = [{
      dispatchId: 'dispatch-n', turnId: 'turn-n', state: 'accepted' as const, content: 'N',
    }];
    const plainCodex = restartBlockedMessage(session({
      cliId: 'codex',
      codexAppDispatchLedger: ledger,
    }));
    expect(plainCodex).not.toContain('Codex App');
    // Positive control: the same unsettled ledger on codex-app must name Codex
    // App, proving the negative assertion above actually reaches this branch.
    const codexApp = restartBlockedMessage(session({
      cliId: 'codex-app',
      codexAppDispatchLedger: ledger,
    }));
    expect(codexApp).toContain('Codex App');
  });

  it('names repo selection for the real staged picker that also sets queued', () => {
    // stagePendingRepoSetup writes both queued=true and pendingRepoSetup for
    // the normal picker. Canonical reason order puts queued_todo first, but the
    // actionable blocker is the repo choice.
    const stagedPicker = session({
      queued: true,
      queuedPrompt: 'first prompt',
      pendingRepoSetup: { mode: 'picker', turnId: 'turn-1', prompt: 'first prompt' } as never,
    });
    const msg = restartBlockedMessage(stagedPicker);
    expect(msg).toContain('仓库选择');
    expect(msg).not.toContain('排队中的待办');
  });

  it('keeps the queued wording once an activation head is pending', () => {
    // Activation in flight: the same combined opening now carries a promoted
    // activation head, so the queue/activation wording must stay (restart may
    // replay it), not jump back to the repo picker.
    const activationInFlight = session({
      queued: true,
      queuedActivationPending: true,
      pendingRepoSetup: { mode: 'picker', turnId: 'turn-1', prompt: 'first prompt' } as never,
    });
    const msg = restartBlockedMessage(activationInFlight);
    expect(msg).toContain('排队中的待办');
    expect(msg).not.toContain('仓库选择');
  });

  it('does not ask to choose a repo while an auto-worktree is being prepared', () => {
    // stagePendingRepoSetup also stages mode 'auto_worktree' after the repo is
    // already chosen; the system is creating the worktree. Elevating to the
    // repo wording here would wrongly tell the user to pick a repo again.
    const autoWorktree = session({
      queued: true,
      pendingRepoSetup: { mode: 'auto_worktree', turnId: 'turn-1', prompt: 'first prompt' } as never,
    });
    const msg = restartBlockedMessage(autoWorktree);
    expect(msg).not.toContain('仓库选择');
    expect(msg).toContain('排队');
  });

  it.each(['picker', 'auto_worktree'] as const)(
    'names the pending first message in the promoted pre-ACK window (%s)',
    (mode) => {
      // Real activation promotion (worker-pool queuedForkSnapshot) flips queued
      // to false and queuedActivationPending to true but keeps pendingRepoSetup
      // until the adapter ACK clears the journal. The activation head/start
      // reasons are replay-filtered, leaving only repository_setup; the repo is
      // already chosen, so the wording must not ask for a pick again.
      const promoted = {
        session: session({
          queued: false,
          queuedActivationPending: true,
          pendingRepoSetup: { mode, turnId: 'turn-1', prompt: 'first prompt' } as never,
        }),
        initialStartPending: true,
      };
      const msg = restartBlockedMessage(promoted);
      expect(msg).toContain('首条消息');
      expect(msg).not.toContain('仓库选择');
    },
  );
});
