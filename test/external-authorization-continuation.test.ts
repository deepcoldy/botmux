import { describe, expect, it, vi } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';
import type { TrustedCaller } from '../src/types.js';
import {
  decideExternalAuthorizationContinuation,
  externalAuthorizationContinuationPrompt,
  externalAuthorizationContinuationTurnId,
  externalContinuationAdmittedTurnId,
  inheritExternalAuthorizationReplyContext,
} from '../src/core/external-authorization-continuation.js';

function session(): DaemonSession {
  return {
    session: { sessionId: 'session', larkAppId: 'cli_app', status: 'active', rootMessageId: 'om_root' },
    larkAppId: 'cli_app',
    chatId: 'oc_chat',
    scope: 'thread',
    initConfig: { backendType: 'remote-runner' },
    worker: { killed: false, connected: true },
    workerReady: true,
  } as DaemonSession;
}

const caller: TrustedCaller = {
  senderType: 'user', requestLarkAppId: 'cli_app', requestUserOpenId: 'ou_actor',
};

function deps(overrides: Record<string, unknown> = {}) {
  return {
    callerOf: vi.fn(() => caller),
    mayTalk: vi.fn(() => true),
    transferring: vi.fn(() => false),
    ...overrides,
  };
}

describe('external authorization continuation admission', () => {
  it('continues only the exact actor and lists every blocked turn without credentials', () => {
    const ds = session();
    const decision = decideExternalAuthorizationContinuation(ds, {
      turnId: 'turn-two', wait: { openId: 'ou_actor', turnIds: ['turn-one', 'turn-two'] },
    }, deps());
    expect(decision.kind).toBe('continue');
    expect(decision.prompt).toContain('turn-one');
    expect(decision.prompt).toContain('turn-two');
    expect(decision.prompt).not.toContain('https://');
    expect(decision.prompt).not.toContain('ou_actor');
  });

  it('rejects mixed-person legacy waits instead of resuming another actor\'s turns', () => {
    const ds = session();
    const d = deps({ callerOf: vi.fn((_ds: DaemonSession, turnId: string) =>
      turnId === 'turn-other' ? { ...caller, requestUserOpenId: 'ou_other' } : caller) });
    expect(decideExternalAuthorizationContinuation(ds, {
      turnId: 'turn-one', wait: { openId: 'ou_actor', turnIds: ['turn-one', 'turn-other'] },
    }, d)).toEqual({ kind: 'skip', reason: 'caller_mismatch' });
  });

  it('rechecks backend, busy state, and the caller deny decision', () => {
    const busy = session();
    busy.activeInteractiveTurn = { turnId: 'active', caller } as DaemonSession['activeInteractiveTurn'];
    expect(decideExternalAuthorizationContinuation(busy, {
      turnId: 'turn-one', wait: { openId: 'ou_actor', turnIds: ['turn-one'] },
    }, deps())).toEqual({ kind: 'skip', reason: 'turn_in_progress' });

    const local = session();
    local.initConfig = { backendType: 'tmux' } as DaemonSession['initConfig'];
    expect(decideExternalAuthorizationContinuation(local, {
      turnId: 'turn-one', wait: { openId: 'ou_actor', turnIds: ['turn-one'] },
    }, deps())).toEqual({ kind: 'skip', reason: 'not_remote_runner' });

    expect(decideExternalAuthorizationContinuation(session(), {
      turnId: 'turn-one', wait: { openId: 'ou_actor', turnIds: ['turn-one'] },
    }, deps({ mayTalk: () => false }))).toEqual({ kind: 'skip', reason: 'caller_not_allowed' });
  });

  it('binds a continuation id to the original admitted turn and clones its reply context', () => {
    const ds = session();
    const continuation = externalAuthorizationContinuationTurnId('om_original');
    expect(externalContinuationAdmittedTurnId(ds, continuation)).toBe('om_original');
    ds.authorizationContinuation = { turnId: continuation, admittedTurnId: 'om_explicit' };
    expect(externalContinuationAdmittedTurnId(ds, continuation)).toBe('om_explicit');

    const target = { chatId: 'oc_chat', rootMessageId: 'om_root' };
    ds.session.turnReplyContexts = { om_original: { target } as any };
    expect(inheritExternalAuthorizationReplyContext(ds.session, 'om_original', continuation)).toBe(true);
    expect(ds.session.turnReplyContexts[continuation].target).toEqual(target);
    expect(ds.session.turnReplyContexts[continuation].target).not.toBe(target);
  });

  it('keeps the continuation instruction provider neutral', () => {
    const prompt = externalAuthorizationContinuationPrompt(['turn-one']);
    expect(prompt).toContain('requesting actor completed authorization');
    expect(prompt).not.toMatch(/token|secret|scope|account/i);
  });
});
