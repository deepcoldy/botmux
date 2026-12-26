import { describe, expect, it } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';
import type { Session } from '../src/types.js';
import {
  hasNonActivationSessionMutationOwnership,
  hasProtectedSessionMutationOwnership,
  protectedSessionMutationReasons,
  restartBlockedMessage,
  sessionMutationBlockedMessage,
  type SessionMutationBlockAction,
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

describe('sessionMutationBlockedMessage', () => {
  const nonRestartActions: readonly [SessionMutationBlockAction, string][] = [
    ['switch_working_dir', '暂不能切换工作目录'],
    ['switch_repo', '暂不能切换仓库'],
    ['switch_native_thread', '不能切换原生 thread'],
    ['adopt_external', '不能切换到外部会话'],
    ['import_external', '不能导入外部会话'],
    ['switch_antigravity_shared', '不能切换 Antigravity 共享对话'],
  ];

  it.each(nonRestartActions)(
    'retains Codex App wording only for codex-app unsettled dispatches (%s)',
    (action, expectedAction) => {
      const codexApp = session({
        cliId: 'codex-app',
        codexAppDispatchLedger: [{
          dispatchId: 'd1', turnId: 't1', state: 'accepted', content: 'hi',
        }],
      });
      const codexMsg = sessionMutationBlockedMessage(codexApp, action);
      expect(codexMsg).toContain('Codex App');
      expect(codexMsg).toContain(expectedAction);

      const nonCodex = session({
        cliId: 'claude',
        codexAppDispatchLedger: [{
          dispatchId: 'd1', turnId: 't1', state: 'accepted', content: 'hi',
        }],
      });
      const neutralMsg = sessionMutationBlockedMessage(nonCodex, action);
      expect(neutralMsg).not.toContain('Codex App');
      expect(neutralMsg).toContain(expectedAction);
    },
  );

  it.each(nonRestartActions)(
    'reports the actual non-Codex-App owner instead of blaming Codex App (%s)',
    (action, expectedAction) => {
      const queued = sessionMutationBlockedMessage(session({ queued: true }), action);
      expect(queued).toContain('排队中的待办消息');
      expect(queued).toContain(expectedAction);
      expect(queued).not.toContain('Codex App');

      const repoPicker = sessionMutationBlockedMessage(
        session({
          queued: true,
          pendingRepoSetup: { mode: 'picker', turnId: 't1', prompt: 'hi' } as never,
        }),
        action,
      );
      expect(repoPicker).toContain('仓库选择');
      expect(repoPicker).toContain(expectedAction);
      expect(repoPicker).not.toContain('Codex App');

      const activationHead = sessionMutationBlockedMessage(
        { session: session({ queuedActivationPending: true }), initialStartPending: true },
        action,
      );
      expect(activationHead).toContain('待启动的首条消息');
      expect(activationHead).toContain(expectedAction);
      expect(activationHead).not.toContain('Codex App');

      const principalTail = sessionMutationBlockedMessage(
        session({ principalLaneQueuedTurns: [{ turnId: 't2' }] as never }),
        action,
      );
      expect(principalTail).toContain('排队中的消息');
      expect(principalTail).toContain(expectedAction);
      expect(principalTail).not.toContain('Codex App');

      const initialStart = sessionMutationBlockedMessage(
        { session: session(), initialStartPending: true },
        action,
      );
      expect(initialStart).toContain('首次启动');
      expect(initialStart).toContain(expectedAction);
      expect(initialStart).not.toContain('Codex App');

      const neutralFallback = sessionMutationBlockedMessage(session(), action);
      expect(neutralFallback).toContain('当前会话仍有未结算消息');
      expect(neutralFallback).toContain(expectedAction);
      expect(neutralFallback).not.toContain('Codex App');
    },
  );

  it.each([
    ['switch_native_thread', '不能切换原生 thread'],
    ['adopt_external', '不能切换到外部会话'],
    ['import_external', '不能导入外部会话'],
    ['switch_antigravity_shared', '不能切换 Antigravity 共享对话'],
  ] as const)(
    'names Antigravity shared-opening reconciliation for takeover actions (%s)',
    (action, expectedAction) => {
      const creatingOnly = session({
        cliId: 'antigravity',
        antigravitySharedOpening: { phase: 'creating' } as never,
      });
      const msg = sessionMutationBlockedMessage(creatingOnly, action);
      expect(msg).toContain('Antigravity 共享对话创建记录');
      expect(msg).toContain('对账');
      expect(msg).toContain(expectedAction);
      expect(msg).not.toContain('Codex App');

      // Even when an activation head is also retained, waiting for the turn
      // will not resolve an uncertain shared-opening create failure.
      const withActivationHead = session({
        cliId: 'antigravity',
        queuedActivationPending: true,
        antigravitySharedOpening: { phase: 'creating' } as never,
      });
      expect(sessionMutationBlockedMessage(withActivationHead, action)).toContain('Antigravity 共享对话创建记录');
    },
  );

  it('does not change restart wording for antigravitySharedOpening creating phase', () => {
    const creating = session({
      cliId: 'antigravity',
      queued: true,
      antigravitySharedOpening: { phase: 'creating' } as never,
    });
    const msg = restartBlockedMessage(creating);
    expect(msg).toContain('排队中的待办消息');
    expect(msg).not.toContain('Antigravity 共享对话创建记录');
  });

  it('renders localized English owner-specific wording when locale is en', () => {
    const action = 'switch_antigravity_shared' as const;
    const creating = sessionMutationBlockedMessage(
      session({ cliId: 'antigravity', antigravitySharedOpening: { phase: 'creating' } as never }),
      action,
      'en',
    );
    expect(creating).toContain('unreconciled Antigravity shared conversation creation record');
    expect(creating).toContain('cannot switch to an Antigravity shared conversation yet');

    const lane = sessionMutationBlockedMessage(
      session({ principalLaneQueuedTurns: [{ turnId: 't1' }] as never }),
      action,
      'en',
    );
    expect(lane).toContain('queued messages');
    expect(lane).toContain('cannot switch to an Antigravity shared conversation yet');

    const repo = sessionMutationBlockedMessage(
      session({ queued: true, pendingRepoSetup: { mode: 'picker', turnId: 't1', prompt: 'hi' } as never }),
      action,
      'en',
    );
    expect(repo).toContain('repository selection');
    expect(repo).toContain('cannot switch to an Antigravity shared conversation yet');

    const codexApp = sessionMutationBlockedMessage(
      session({
        cliId: 'codex-app',
        codexAppDispatchLedger: [{ dispatchId: 'd1', turnId: 't1', state: 'accepted', content: 'hi' }],
      }),
      action,
      'en',
    );
    expect(codexApp).toContain('Codex App');

    const neutral = sessionMutationBlockedMessage(session(), action, 'en');
    // Semantic assertions: the neutral default must name the unsettled turn,
    // the action verb and the close/finish guidance without pinning a sentence.
    expect(neutral).toContain('unsettled turn');
    expect(neutral).toContain('cannot switch to an Antigravity shared conversation yet');
    expect(neutral).toContain('Wait for the current turn to finish');
    expect(neutral).toContain('close the session first');
    expect(neutral).not.toMatch(/[一-鿿]/);
  });
});
