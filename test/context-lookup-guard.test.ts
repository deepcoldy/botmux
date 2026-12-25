import { describe, expect, it } from 'vitest';
import { createContextLookupGuard, type ContextLookupState } from '../src/services/context-lookup-guard.js';

// Regression for the same-chat `--session-id` revocation race shared by
// `botmux history` and `botmux quoted` (authorizeContextLookup). The target
// chat's first read is the authorization basis; a later same-chat read must not
// replace it, otherwise an on-demand -> strict toggle between the two reads is
// invisible to checkCurrent (compare strict against strict).
describe('context lookup guard baseline', () => {
  it('detects an on-demand -> strict revocation that lands between the two same-chat reads', () => {
    const chatId = 'oc_team';
    const baselineA: ContextLookupState = { policy: 'on-demand', generation: 'genA' };
    const revokedB: ContextLookupState = { policy: 'strict', generation: 'genB' };
    let reads = 0;
    // First read (authorization baseline) sees A. Every later read — the old
    // code's redundant source read and the final checkCurrent — sees B.
    const readState = (id: string): ContextLookupState => {
      expect(id).toBe(chatId);
      reads += 1;
      return reads === 1 ? baselineA : revokedB;
    };

    const guard = createContextLookupGuard({ chatId, sourceChatId: chatId, readState });
    expect(guard.denied).toBe(false);
    expect(guard.policy).toBe('on-demand');
    // The final checkCurrent must independently catch the revocation even if a
    // correct implementation performs an extra baseline read.
    expect(() => guard.checkCurrent()).toThrow(/查阅策略已变更/);
  });

  it('keeps the baseline valid when the policy and generation stay stable', () => {
    const state: ContextLookupState = { policy: 'on-demand', generation: 'genA' };
    const guard = createContextLookupGuard({
      chatId: 'oc_team',
      sourceChatId: 'oc_team',
      readState: () => state,
    });
    expect(guard.denied).toBe(false);
    expect(() => guard.checkCurrent()).not.toThrow();
  });

  it('denies a strict target chat immediately', () => {
    const guard = createContextLookupGuard({
      chatId: 'oc_team',
      readState: () => ({ policy: 'strict', generation: 'g' }),
    });
    expect(guard.denied).toBe(true);
  });

  it('denies a cross-chat source when either chat is not normal', () => {
    // Target on-demand, source chat strict -> cross-chat escalation denied.
    let crossReads = 0;
    const strictSource = createContextLookupGuard({
      chatId: 'oc_target',
      sourceChatId: 'oc_source',
      readState: (id) => {
        crossReads += 1;
        return id === 'oc_target'
          ? { policy: 'on-demand', generation: 't' }
          : { policy: 'strict', generation: 's' };
      },
    });
    expect(crossReads).toBe(2);
    expect(strictSource.denied).toBe(true);

    // Both normal -> allowed.
    const bothNormal = createContextLookupGuard({
      chatId: 'oc_target',
      sourceChatId: 'oc_source',
      readState: () => ({ policy: 'normal' }),
    });
    expect(bothNormal.denied).toBe(false);
  });

  it('revalidates a generation-only change even when the policy label is unchanged', () => {
    let gen = 'g1';
    const guard = createContextLookupGuard({
      chatId: 'oc_team',
      readState: () => ({ policy: 'on-demand', generation: gen }),
    });
    gen = 'g2';
    expect(() => guard.checkCurrent()).toThrow(/查阅策略已变更/);
  });

  it('filters cross-chat origins and rechecks lazily added baselines', () => {
    const states: Record<string, ContextLookupState> = {
      oc_self: { policy: 'normal' },
      oc_other: { policy: 'normal' },
    };
    const guard = createContextLookupGuard({
      chatId: 'oc_self',
      readState: id => states[id] ?? { policy: 'strict' },
    });
    expect(guard.isChatBlocked(undefined)).toBe(true);
    expect(guard.isChatBlocked('oc_self')).toBe(false);
    expect(guard.isChatBlocked('oc_other')).toBe(false);

    // The other chat is revoked after its baseline was cached.
    states.oc_other = { policy: 'strict', generation: 'new' };
    expect(() => guard.checkCurrent()).toThrow(/查阅策略已变更/);

    // An on-demand target blocks every other chat origin outright.
    const demand = createContextLookupGuard({
      chatId: 'oc_demand',
      readState: id => (id === 'oc_demand' ? { policy: 'on-demand' } : { policy: 'normal' }),
    });
    expect(demand.isChatBlocked('oc_other')).toBe(true);
  });
});
