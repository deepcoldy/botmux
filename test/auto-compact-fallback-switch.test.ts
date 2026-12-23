/**
 * Regression for PR #4685 review P2 (R3 on d07e35dc): while a quota fallback
 * switch is in flight — the refusal terminal is held and the old CLI has not
 * yet been retired — the idle auto-compact 5s arm must not fire `/compact`
 * into the competing switch. The daemon snapshot maps
 * `ds.quotaFallbackChainSwitching` onto the existing `protected_mutation`
 * blocker, which is transient and therefore keeps the bounded recheck.
 *
 * The timing cases drive the real AutoCompactCoordinator with a fake clock and
 * the real daemon snapshot mapping (no implementation-text assertions).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AutoCompactCoordinator,
  autoCompactBlockers,
  isAutoCompactEligible,
  type AutoCompactObservation,
} from '../src/core/auto-compact.js';
import { __testOnly_autoCompactSnapshot } from '../src/daemon.js';
import type { DaemonSession } from '../src/core/types.js';

const SESSION_ID = 'sess-ac-fallback-switch-guard';
const LARK_APP_ID = 'cli_ac_fallback_guard';

function makeDs(): DaemonSession {
  // Minimal live state the fire-time snapshot reads: an active, ready, idle
  // Claude Code worker with no other protected mutation / pending turn.
  return {
    larkAppId: LARK_APP_ID,
    workerGeneration: 7,
    session: {
      sessionId: SESSION_ID,
      status: 'active',
      cliId: 'claude-code',
    },
    worker: { killed: false },
    workerReady: true,
    cliReady: true,
    lastScreenStatus: 'idle',
  } as unknown as DaemonSession;
}

describe('auto-compact snapshot vs quota fallback switch', () => {
  it('does not mark the gate protected without a switch, and maps the switching flag to protected_mutation', () => {
    const ds = makeDs();

    const clear = __testOnly_autoCompactSnapshot(ds);
    expect(clear.protectedMutation).toBe(false);
    expect(autoCompactBlockers(clear)).not.toContain('protected_mutation');
    expect(isAutoCompactEligible(clear)).toBe(true);

    ds.quotaFallbackChainSwitching = true;
    const switching = __testOnly_autoCompactSnapshot(ds);
    expect(switching.protectedMutation).toBe(true);
    expect(autoCompactBlockers(switching)).toContain('protected_mutation');
    expect(isAutoCompactEligible(switching)).toBe(false);
  });

  it('a restored persistent blocker holds maintenance even without a live hand', () => {
    const ds = makeDs();
    const at = Date.now();
    ds.lastMessageAt = at - 300;
    ds.session.lastTurn = { turnId: 'old', outcome: 'delivered', at: at - 200 };
    ds.session.turnDeliveryBlocks = { current: { at: at - 100, reason: '仍缺权限' } };
    const blocked = __testOnly_autoCompactSnapshot(ds);
    expect(blocked.agentAttention).toBe(true);
    expect(autoCompactBlockers(blocked)).toContain('agent_attention');
    ds.session.turnDeliveryBlocks.current.resolvedBy = 'om_result';
    expect(__testOnly_autoCompactSnapshot(ds).agentAttention).toBe(false);
  });
});

describe('AutoCompactCoordinator arm during a quota fallback switch', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function arm(ds: DaemonSession, trigger: ReturnType<typeof vi.fn>, onSkip: ReturnType<typeof vi.fn>): AutoCompactCoordinator {
    const coordinator = new AutoCompactCoordinator(5_000, 600_000, () => Date.now(), {
      retryDelayMs: 1_000,
      maxRetries: 3,
    });
    const observation: AutoCompactObservation = {
      sessionId: SESSION_ID,
      idle: true,
      workerGeneration: ds.workerGeneration,
      readCurrentWorkerGeneration: () => ds.workerGeneration,
      threshold: 75,
      readThreshold: () => 75,
      readPercent: () => 90,
      eligible: () => isAutoCompactEligible(__testOnly_autoCompactSnapshot(ds)),
      blockers: () => autoCompactBlockers(__testOnly_autoCompactSnapshot(ds)),
      trigger,
      onSkip,
    };
    coordinator.observe(observation);
    return coordinator;
  }

  it('holds the 5s arm while the switch is in flight and safely resumes after a declined switch', () => {
    const ds = makeDs();
    const trigger = vi.fn(() => true);
    const onSkip = vi.fn();
    arm(ds, trigger, onSkip);

    // The held refusal terminal started the chain; the flag is set before the
    // idle arm's debounce fires (the P2 sequence).
    ds.quotaFallbackChainSwitching = true;
    vi.advanceTimersByTime(5_000);

    expect(trigger).not.toHaveBeenCalled();
    expect(onSkip).toHaveBeenCalledTimes(1);
    expect(onSkip.mock.calls[0]![0].reason).toMatchObject({
      kind: 'blocked',
      blockers: ['protected_mutation'],
    });

    // The switch declines before the point of no return: the flag clears in
    // startQuotaFallbackChainSwitch's finally and the same worker/generation
    // stays alive, so the bounded recheck may safely run /compact.
    ds.quotaFallbackChainSwitching = false;
    vi.advanceTimersByTime(1_000);

    expect(trigger).toHaveBeenCalledTimes(1);
    expect(trigger).toHaveBeenCalledWith(75);
  });

  it('fences the old arm when the switch retires the old worker and installs generation 8', () => {
    const ds = makeDs();
    const trigger = vi.fn(() => true);
    const onSkip = vi.fn();
    arm(ds, trigger, onSkip);

    ds.quotaFallbackChainSwitching = true;
    vi.advanceTimersByTime(5_000); // initial check blocked -> bounded recheck pending
    expect(trigger).not.toHaveBeenCalled();

    // The switch passes its commit point: the old CLI is retired and the
    // continuation forks a replacement worker at generation 8; the switching
    // flag is cleared by the chain's finally. The old arm must not land its
    // /compact on the new model.
    ds.quotaFallbackChainSwitching = false;
    ds.worker = { killed: false } as unknown as DaemonSession['worker'];
    ds.workerGeneration = 8;
    (ds.session as { workerGeneration?: number }).workerGeneration = 8;
    vi.advanceTimersByTime(1_000); // the pending recheck hits the generation fence

    expect(trigger).not.toHaveBeenCalled();
    const lastSkip = onSkip.mock.calls.at(-1)![0];
    expect(lastSkip.reason.kind).toBe('generation_superseded');
  });
});
