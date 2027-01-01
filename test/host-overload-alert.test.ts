import { describe, expect, it } from 'vitest';
import {
  evaluateOverload,
  formatOverloadAlert,
  buildOverloadAlertCard,
  buildOverloadRecoveredCard,
  buildOverloadExpiredCard,
  initialOverloadCardState,
  computeOverloadThresholds,
  parseOverloadEnvFloat,
  isValidEnterLoadRatio,
  isValidEnterMemUsedFrac,
  isOverloadAlertTarget,
  OVERLOAD_ACTION_CLEAN_STOPPED,
  OVERLOAD_ACTION_SUSPEND_IDLE,
  OVERLOAD_ACTION_NOOP,
  DEFAULT_OVERLOAD_THRESHOLDS,
  INITIAL_OVERLOAD_STATE,
  type HostReading,
  type OverloadState,
  type OverloadThresholds,
} from '../src/core/host-overload-alert.js';
import {
  registerOverloadNonce,
  claimOverloadNonce,
  releaseOverloadNonce,
  _resetOverloadNoncesForTest,
} from '../src/im/lark/overload-nonce.js';

const GB = 1024 * 1024 * 1024;

function thresholds(overrides: Partial<OverloadThresholds> = {}): OverloadThresholds {
  return { cpuCount: 10, ...DEFAULT_OVERLOAD_THRESHOLDS, ...overrides };
}

/** Healthy baseline: load well under cpuCount, memory comfortable, no swap. */
function healthy(overrides: Partial<HostReading> = {}): HostReading {
  return { load15: 3, memTotalBytes: 16 * GB, memFreeBytes: 12 * GB, ...overrides };
}

describe('evaluateOverload — load dimension', () => {
  it('stays healthy when load is under the enter line', () => {
    const { nextState, action } = evaluateOverload(INITIAL_OVERLOAD_STATE, healthy(), thresholds(), 1_000);
    expect(nextState.overloaded).toBe(false);
    expect(action).toBeUndefined();
  });

  it('fires exactly one "entered" alert on the healthy→overloaded edge', () => {
    // cpuCount 10, enterLoadRatio 1.5 → enter above 15.
    const reading = healthy({ load15: 20 });
    const { nextState, action } = evaluateOverload(INITIAL_OVERLOAD_STATE, reading, thresholds(), 1_000);
    expect(nextState.overloaded).toBe(true);
    expect(nextState.lastEnteredAlertAt).toBe(1_000);
    expect(action?.kind).toBe('entered');
    expect(action?.reasons).toContain('load');
  });

  it('does NOT re-alert while it stays overloaded', () => {
    const overloaded = { overloaded: true, lastEnteredAlertAt: 1_000 };
    const { nextState, action } = evaluateOverload(overloaded, healthy({ load15: 22 }), thresholds(), 2_000);
    expect(nextState.overloaded).toBe(true);
    expect(action).toBeUndefined();
  });

  it('applies hysteresis: does not recover between exit and enter lines', () => {
    // exitLoadRatio 1.0 → recover only at/below 10. load 12 is in the dead band.
    const overloaded = { overloaded: true, lastEnteredAlertAt: 1_000 };
    const { nextState, action } = evaluateOverload(overloaded, healthy({ load15: 12 }), thresholds(), 3_000);
    expect(nextState.overloaded).toBe(true);
    expect(action).toBeUndefined();
  });

  it('fires "recovered" once load falls to/below the exit line', () => {
    const overloaded = { overloaded: true, lastEnteredAlertAt: 1_000 };
    const { nextState, action } = evaluateOverload(overloaded, healthy({ load15: 9 }), thresholds(), 4_000);
    expect(nextState.overloaded).toBe(false);
    expect(action?.kind).toBe('recovered');
  });
});

describe('evaluateOverload — memory dimension', () => {
  it('enters on memory pressure alone (load calm)', () => {
    // enterMemUsedFrac 0.92 → used >= 92%. 16GB total, 1GB free = 93.75% used.
    const reading = healthy({ load15: 2, memFreeBytes: 1 * GB });
    const { nextState, action } = evaluateOverload(INITIAL_OVERLOAD_STATE, reading, thresholds(), 1_000);
    expect(nextState.overloaded).toBe(true);
    expect(action?.reasons).toEqual(['memory']);
  });

  it('does not recover until BOTH load and memory clear their exit lines', () => {
    const overloaded = { overloaded: true, lastEnteredAlertAt: 1_000 };
    // load recovered (8 <= 10) but memory still 90% used (> exit 85%): stay.
    const reading = healthy({ load15: 8, memFreeBytes: 1.6 * GB });
    const { nextState, action } = evaluateOverload(overloaded, reading, thresholds(), 5_000);
    expect(nextState.overloaded).toBe(true);
    expect(action).toBeUndefined();
  });
});

describe('evaluateOverload — min re-alert window', () => {
  it('suppresses a fresh "entered" alert within minReAlertMs of the last one', () => {
    // Episode 1 entered at t=1000. Recover, then re-enter within 15 min.
    const t = thresholds({ minReAlertMs: 15 * 60_000 });
    const afterRecover = { overloaded: false, lastEnteredAlertAt: 1_000 };
    // Re-enter at t=1000 + 5 min < 15 min window → state flips but no alert.
    const reEnter = evaluateOverload(afterRecover, healthy({ load15: 20 }), t, 1_000 + 5 * 60_000);
    expect(reEnter.nextState.overloaded).toBe(true);
    expect(reEnter.action).toBeUndefined();
    // lastEnteredAlertAt preserved so the window keeps counting from episode 1.
    expect(reEnter.nextState.lastEnteredAlertAt).toBe(1_000);
  });

  it('allows a fresh "entered" alert once the window has elapsed', () => {
    const t = thresholds({ minReAlertMs: 15 * 60_000 });
    const afterRecover = { overloaded: false, lastEnteredAlertAt: 1_000 };
    const reEnter = evaluateOverload(afterRecover, healthy({ load15: 20 }), t, 1_000 + 16 * 60_000);
    expect(reEnter.action?.kind).toBe('entered');
    expect(reEnter.nextState.lastEnteredAlertAt).toBe(1_000 + 16 * 60_000);
  });

  it('never rate-limits the recovered alert', () => {
    const overloaded = { overloaded: true, lastEnteredAlertAt: 999_999_999 };
    const { action } = evaluateOverload(overloaded, healthy({ load15: 5 }), thresholds(), 1_000);
    expect(action?.kind).toBe('recovered');
  });

  it('silences recovery for a re-entry whose entered alert was suppressed', () => {
    const t = thresholds({ minReAlertMs: 15 * 60_000 });
    // Episode 1 announced at t=1000, recovered.
    const entered1 = evaluateOverload(INITIAL_OVERLOAD_STATE, healthy({ load15: 20 }), t, 1_000);
    expect(entered1.action?.kind).toBe('entered');
    const recovered1 = evaluateOverload(entered1.nextState, healthy({ load15: 5 }), t, 2_000);
    expect(recovered1.action?.kind).toBe('recovered');
    // Re-enter inside the window → entered suppressed (no action, flag false).
    const reEnter = evaluateOverload(recovered1.nextState, healthy({ load15: 20 }), t, 5 * 60_000);
    expect(reEnter.action).toBeUndefined();
    expect(reEnter.nextState.overloaded).toBe(true);
    expect(reEnter.nextState.enterAnnounced).toBe(false);
    // Its recovery must be silent too: the owner was never told about this episode.
    const recovered2 = evaluateOverload(reEnter.nextState, healthy({ load15: 5 }), t, 6 * 60_000);
    expect(recovered2.action).toBeUndefined();
    expect(recovered2.nextState.overloaded).toBe(false);
  });

  it('announces recovery again after the re-alert window lets an enter through', () => {
    const t = thresholds({ minReAlertMs: 15 * 60_000 });
    let state = INITIAL_OVERLOAD_STATE;
    const step = (reading: HostReading, now: number) => {
      const r = evaluateOverload(state, reading, t, now);
      state = r.nextState;
      return r.action?.kind;
    };
    expect(step(healthy({ load15: 20 }), 1_000)).toBe('entered');
    expect(step(healthy({ load15: 5 }), 2_000)).toBe('recovered');
    // Suppressed cycle inside the window.
    expect(step(healthy({ load15: 20 }), 5 * 60_000)).toBeUndefined();
    expect(step(healthy({ load15: 5 }), 6 * 60_000)).toBeUndefined();
    // Window elapsed: a fresh enter is announced and its recovery is announced.
    expect(step(healthy({ load15: 20 }), 16 * 60_000)).toBe('entered');
    expect(step(healthy({ load15: 5 }), 17 * 60_000)).toBe('recovered');
  });

  it('re-alerts once when a suppressed episode persists past the window and pairs its recovery', () => {
    // entered@min0, recovered@min1, suppressed re-enter@min5, then the episode
    // stays overloaded until minute 121. The silent episode gets one cross-window
    // entered renotify (at the first tick >= 15min after the last ANNOUNCED
    // enter) and a matching recovered; it must not stay invisible.
    const t = thresholds({ minReAlertMs: 15 * 60_000 });
    let state = INITIAL_OVERLOAD_STATE;
    const kinds: Array<string | undefined> = [];
    const step = (load15: number, min: number) => {
      const r = evaluateOverload(state, healthy({ load15 }), t, 1_000 + min * 60_000);
      state = r.nextState;
      kinds.push(r.action?.kind);
      return r.action?.kind;
    };
    expect(step(20, 0)).toBe('entered');
    expect(step(5, 1)).toBe('recovered');
    step(20, 4); // arm
    expect(step(20, 5)).toBeUndefined(); // suppressed re-enter (within window)
    expect(state.overloaded).toBe(true);
    expect(state.enterAnnounced).toBe(false);
    // Exact boundary: 14 min after the anchor is still inside the window.
    expect(step(20, 14)).toBeUndefined();
    // 15 min exactly satisfies the inclusive `>=` window → one renotify.
    expect(step(20, 15)).toBe('entered');
    const renotifyIndex = kinds.lastIndexOf('entered');
    expect(renotifyIndex).toBeGreaterThan(1); // not the first entered
    expect(state.enterAnnounced).toBe(true);
    // Exactly one renotify while continuously overloaded.
    const enteredCount = kinds.filter(k => k === 'entered').length;
    for (let min = 16; min <= 120; min += 1) step(20, min);
    expect(kinds.filter(k => k === 'entered').length).toBe(enteredCount);
    expect(step(5, 121)).toBe('recovered'); // recovery paired with the renotify
    expect(kinds.lastIndexOf('recovered')).toBeGreaterThan(renotifyIndex);
  });

  it('renotify keeps the entry-confirmed reasons through the hysteresis band', () => {
    // Load entered above 15/core; at the window tick load sits at 12, between
    // the exit line (10) and enter line (15). The episode has not recovered,
    // but a fresh enter-condition recomputation would yield no reasons. The
    // renotify must reuse the reasons confirmed at entry.
    const t = thresholds({ minReAlertMs: 15 * 60_000 });
    let state = INITIAL_OVERLOAD_STATE;
    const step = (reading: HostReading, min: number) => {
      const r = evaluateOverload(state, reading, t, 1_000 + min * 60_000);
      state = r.nextState;
      return r.action;
    };
    expect(step(healthy({ load15: 20 }), 0)?.reasons).toEqual(['load']);
    step(healthy({ load15: 5 }), 1); // recovered
    step(healthy({ load15: 20 }), 4); // arm
    step(healthy({ load15: 20 }), 5); // suppressed re-enter, saves reasons
    for (let min = 6; min < 15; min += 1) step(healthy({ load15: 12 }), min);
    const renotify = step(healthy({ load15: 12 }), 15);
    expect(renotify?.kind).toBe('entered');
    expect(renotify?.reasons).toEqual(['load']);
  });

  // Build the shared silent load episode used by the action-level contrast:
  // announced load episode at min0/1, suppressed load re-entry at min5, then
  // load sits in the hysteresis band (12, exit 10 / enter 15) with low PSI
  // through min14. Returns a stepper bound to a fresh state.
  function silentLoadEpisode() {
    const t = thresholds({ minReAlertMs: 15 * 60_000 });
    let state = INITIAL_OVERLOAD_STATE;
    const step = (min: number, reading: HostReading) => {
      const r = evaluateOverload(state, reading, t, 1_000 + min * 60_000);
      state = r.nextState;
      return { action: r.action, state: r.nextState };
    };
    const mem = (load15: number, some: number, full: number): HostReading => healthy({
      load15,
      memFreeBytes: 1 * GB,
      memAvailableBytes: 1 * GB,
      memoryPsi: { someAvg60: some, fullAvg60: full },
    });
    const memGap = (load15: number): HostReading => healthy({
      load15,
      memFreeBytes: 1 * GB,
      memAvailableBytes: 1 * GB,
    });
    step(0, healthy({ load15: 20 }));
    step(1, healthy({ load15: 5 }));
    step(5, healthy({ load15: 20 })); // suppressed re-entry
    for (let min = 6; min <= 14; min += 1) step(min, mem(12, 1, 0.25));
    return { step, mem, memGap };
  }

  it('single unconfirmed high-PSI memory tick at the boundary matches the low-PSI control', () => {
    // Acceptance: the confirmed load reason has cleared (load at exit=10) and
    // only a FIRST high-PSI memory sample blocks recovery. That tick must not
    // emit an entered/recovered pair any more than the low-PSI control does; it
    // closes the old silent episode and arms memory confirmation instead.
    const high = silentLoadEpisode();
    const highEdge = high.step(15, high.mem(10, 7, 1.5));
    expect(highEdge.action).toBeUndefined();
    expect(highEdge.state.overloaded).toBe(false);
    expect(highEdge.state.memoryPressurePending).toBe(true);
    expect(highEdge.state.enterAnnounced).toBeUndefined();
    // The next low-PSI tick must not produce a recovered action either.
    const afterLow = high.step(16, high.mem(10, 1, 0.25));
    expect(afterLow.action).toBeUndefined();

    const low = silentLoadEpisode();
    const lowEdge = low.step(15, low.mem(10, 1, 0.25));
    expect(lowEdge.action).toBeUndefined(); // silent recovery
    expect(lowEdge.state.overloaded).toBe(false);
  });

  it('confirms a new memory dimension only on the second consecutive high-PSI sample', () => {
    // The first high tick arms pending (no announcement); the second consecutive
    // high tick enters memory through the normal two-sample path and notifies.
    const ep = silentLoadEpisode();
    const first = ep.step(15, ep.mem(10, 7, 1.5));
    expect(first.action).toBeUndefined();
    expect(first.state.memoryPressurePending).toBe(true);
    const second = ep.step(16, ep.mem(10, 7, 1.5));
    expect(second.action?.kind).toBe('entered');
    expect(second.action?.reasons).toEqual(['memory']);
  });

  it('treats a single PSI gap after valid samples like the low-PSI control', () => {
    // High / low / gap three-way parity at the boundary: after sustained valid
    // low PSI, one missing sample must not switch back to usage-only alerting.
    // The gap tick emits nothing and clears the PSI latch; the next valid low
    // tick recovers silently (no entered/recovered pair).
    const gap = silentLoadEpisode();
    const gapEdge = gap.step(15, gap.memGap(10));
    expect(gapEdge.action).toBeUndefined();
    expect(gapEdge.state.overloaded).toBe(true);
    expect(gapEdge.state.hadMemoryPsi).toBe(false);
    expect(gap.step(16, gap.mem(10, 1, 0.25)).action).toBeUndefined();

    // A second consecutive gap is a sustained loss → usage-only fallback may
    // renotify memory once the window is due.
    const sustained = silentLoadEpisode();
    sustained.step(15, sustained.memGap(10)); // first gap deferred, latch clears
    const secondGap = sustained.step(16, sustained.memGap(10));
    expect(secondGap.action?.kind).toBe('entered');
    expect(secondGap.action?.reasons).toEqual(['memory']);
  });

  it('keeps the PSI latch across a silent enter so the next first gap defers', () => {
    // A silent (suppressed) load enter sampled WITH valid PSI must preserve the
    // latch. The very next missing sample is the first gap after valid PSI and
    // must not fall back to usage-only; a second consecutive gap may.
    const t = thresholds({ minReAlertMs: 15 * 60_000 });
    let state = INITIAL_OVERLOAD_STATE;
    const step = (min: number, reading: HostReading) => {
      const r = evaluateOverload(state, reading, t, 1_000 + min * 60_000);
      state = r.nextState;
      return r.action;
    };
    const lowPsi = { someAvg60: 1, fullAvg60: 0.25 };
    const memHigh = (psi: HostReading['memoryPsi']) => healthy({
      load15: 10,
      memFreeBytes: 1 * GB,
      memAvailableBytes: 1 * GB,
      ...(psi === undefined ? {} : { memoryPsi: psi }),
    });
    step(0, healthy({ load15: 20 })); // announced load
    step(1, healthy({ load15: 5, memoryPsi: lowPsi })); // recover on valid PSI
    // Silent load re-entry at min14, itself carrying valid low PSI.
    const silentEnter = step(14, healthy({ load15: 20, memoryPsi: lowPsi }));
    expect(silentEnter).toBeUndefined();
    expect(state.hadMemoryPsi).toBe(true);
    // Boundary min15: load at exit, memory high, FIRST gap → no action.
    expect(step(15, memHigh(undefined))).toBeUndefined();
    expect(state.hadMemoryPsi).toBe(false);
    // Second consecutive gap → sustained loss → usage-only memory renotify.
    const secondGap = step(16, memHigh(undefined));
    expect(secondGap?.kind).toBe('entered');
    expect(secondGap?.reasons).toEqual(['memory']);
  });

  it('labels the renotify with the currently active confirmed dimension, not stale reasons', () => {
    // The saved entry reason is memory, but memory has recovered (low PSI) and
    // load is the sole blocker in the hysteresis band. Eligibility and the card
    // reasons must be the same live set → renotify [load], not stale [memory].
    const t = thresholds({ minReAlertMs: 15 * 60_000 });
    const prev: OverloadState = {
      overloaded: true,
      lastEnteredAlertAt: 1_000,
      enterAnnounced: false,
      episodeReasons: ['memory'],
      hadMemoryPsi: true,
    };
    const reading: HostReading = healthy({
      load15: 12, // exit 10 < 12 < enter 15
      memFreeBytes: 1 * GB,
      memAvailableBytes: 1 * GB,
      memoryPsi: { someAvg60: 1, fullAvg60: 0.25 }, // memory cleared
    });
    const result = evaluateOverload(prev, reading, t, 1_000 + 15 * 60_000);
    expect(result.action?.kind).toBe('entered');
    expect(result.action?.reasons).toEqual(['load']);
  });

  it('does not renotify a short suppressed episode that recovers inside the window', () => {
    // The burst-spam guard: a suppressed re-entry that clears before the window
    // stays silent on both edges (no renotify, no recovery DM).
    const t = thresholds({ minReAlertMs: 15 * 60_000 });
    let state = INITIAL_OVERLOAD_STATE;
    const step = (reading: HostReading, now: number) => {
      const r = evaluateOverload(state, reading, t, now);
      state = r.nextState;
      return r.action?.kind;
    };
    step(healthy({ load15: 20 }), 1_000); // entered
    step(healthy({ load15: 5 }), 2_000); // recovered
    step(healthy({ load15: 20 }), 4 * 60_000); // arm
    expect(step(healthy({ load15: 20 }), 5 * 60_000)).toBeUndefined(); // suppressed enter
    expect(step(healthy({ load15: 5 }), 6 * 60_000)).toBeUndefined(); // silent recovery
  });
});

describe('evaluateOverload — edge cases', () => {
  it('treats cpuCount<=0 as "load dimension disabled"', () => {
    const t = thresholds({ cpuCount: 0 });
    const { nextState, action } = evaluateOverload(INITIAL_OVERLOAD_STATE, healthy({ load15: 999 }), t, 1_000);
    expect(nextState.overloaded).toBe(false);
    expect(action).toBeUndefined();
  });

  it('ignores swap when the reading omits it', () => {
    const reading = healthy({ load15: 20 }); // no swap fields
    const { action } = evaluateOverload(INITIAL_OVERLOAD_STATE, reading, thresholds(), 1_000);
    expect(action?.reasons).not.toContain('swap');
  });
});

describe('formatOverloadAlert', () => {
  it('renders an entered alert with the tripped dimensions and remediation', () => {
    const reading = healthy({ load15: 30 });
    const { action } = evaluateOverload(INITIAL_OVERLOAD_STATE, reading, thresholds(), 1_000);
    const text = formatOverloadAlert(action!, 'mac-mini');
    expect(text).toContain('⚠️ 机器过载告警');
    expect(text).toContain('mac-mini');
    expect(text).toContain('系统负载');
    expect(text).not.toContain('CPU 负载');
    expect(text).toContain('maxLiveWorkers');
  });

  it('renders a recovered alert', () => {
    const overloaded = { overloaded: true, lastEnteredAlertAt: 1_000 };
    const { action } = evaluateOverload(overloaded, healthy({ load15: 5 }), thresholds(), 2_000);
    const text = formatOverloadAlert(action!);
    expect(text).toContain('✅ 机器负载已恢复');
  });
});

describe('buildOverloadAlertCard (stateful, two persistent buttons)', () => {
  function enteredState() {
    const { action } = evaluateOverload(INITIAL_OVERLOAD_STATE, healthy({ load15: 30 }), thresholds(), 1_000);
    return initialOverloadCardState(action!, { stopped: 4, idle: 7 }, 'nonce-123');
  }

  it('initial card shows both live buttons with candidate counts + carries state', () => {
    const card = JSON.parse(buildOverloadAlertCard(enteredState()));
    expect(card.header.template).toBe('red');
    const actionEl = card.elements.find((e: any) => e.tag === 'action');
    const [clean, suspend] = actionEl.actions;
    expect(clean.text.content).toContain('(4)');
    expect(suspend.text.content).toContain('(7)');
    expect(clean.value.action).toBe(OVERLOAD_ACTION_CLEAN_STOPPED);
    expect(suspend.value.action).toBe(OVERLOAD_ACTION_SUSPEND_IDLE);
    // Each live button carries the serialized state (so any daemon can rebuild).
    expect(JSON.parse(clean.value.st).nonce).toBe('nonce-123');
    expect(clean.disabled).toBeFalsy();
    expect(suspend.disabled).toBeFalsy();
  });

  it('header/body always show the current candidate counts before any click', () => {
    const card = JSON.parse(buildOverloadAlertCard(enteredState()));
    const body = card.elements.map((e: any) => e.text?.content ?? '').join('\n');
    expect(body).toContain('僵尸会话 4 个');
    expect(body).toContain('闲置会话 7 个');
  });

  it('after clean: clean button is disabled with ✓done, suspend stays live (both visible)', () => {
    const st = { ...enteredState(), cleanedN: 3, stopped: 0 };
    const card = JSON.parse(buildOverloadAlertCard(st));
    const actionEl = card.elements.find((e: any) => e.tag === 'action');
    const [clean, suspend] = actionEl.actions;
    // Clicked button: disabled, shows result, becomes a harmless noop.
    expect(clean.disabled).toBe(true);
    expect(clean.text.content).toContain('已清理 3');
    expect(clean.value.action).toBe(OVERLOAD_ACTION_NOOP);
    // Other button: STILL clickable (the whole point — the two buttons are independent).
    expect(suspend.disabled).toBeFalsy();
    expect(suspend.value.action).toBe(OVERLOAD_ACTION_SUSPEND_IDLE);
  });

  it('after both clicked: both disabled with their result counts', () => {
    const st = { ...enteredState(), cleanedN: 2, suspendedN: 5 };
    const card = JSON.parse(buildOverloadAlertCard(st));
    const [clean, suspend] = card.elements.find((e: any) => e.tag === 'action').actions;
    expect(clean.disabled).toBe(true);
    expect(suspend.disabled).toBe(true);
    expect(clean.text.content).toContain('已清理 2');
    expect(suspend.text.content).toContain('已挂起 5');
  });
});

describe('buildOverloadRecoveredCard / buildOverloadExpiredCard', () => {
  it('recovered card is display-only (no action buttons)', () => {
    const overloaded = { overloaded: true, lastEnteredAlertAt: 1_000 };
    const { action } = evaluateOverload(overloaded, healthy({ load15: 5 }), thresholds(), 2_000);
    const card = JSON.parse(buildOverloadRecoveredCard(action!));
    expect(card.header.template).toBe('green');
    expect(card.elements.find((e: any) => e.tag === 'action')).toBeUndefined();
  });

  it('expired card is grey and button-less', () => {
    const card = JSON.parse(buildOverloadExpiredCard());
    expect(card.header.template).toBe('grey');
    expect(card.elements.find((e: any) => e.tag === 'action')).toBeUndefined();
  });
});

describe('overload nonce (one-shot per action)', () => {
  it('claims once per (nonce, action); both buttons on one card each claim once', () => {
    _resetOverloadNoncesForTest();
    registerOverloadNonce('n1');
    expect(claimOverloadNonce('n1', OVERLOAD_ACTION_CLEAN_STOPPED)).toBe(true);
    // Second click of the SAME button → rejected.
    expect(claimOverloadNonce('n1', OVERLOAD_ACTION_CLEAN_STOPPED)).toBe(false);
    // The OTHER button on the same card → still allowed once.
    expect(claimOverloadNonce('n1', OVERLOAD_ACTION_SUSPEND_IDLE)).toBe(true);
    expect(claimOverloadNonce('n1', OVERLOAD_ACTION_SUSPEND_IDLE)).toBe(false);
  });

  it('rejects unknown / never-registered nonce (stale card after daemon restart)', () => {
    _resetOverloadNoncesForTest();
    expect(claimOverloadNonce('never-issued', OVERLOAD_ACTION_CLEAN_STOPPED)).toBe(false);
    expect(claimOverloadNonce('', OVERLOAD_ACTION_CLEAN_STOPPED)).toBe(false);
  });

  it('release re-opens a claim so a failed sweep can be retried (does not touch the other button)', () => {
    _resetOverloadNoncesForTest();
    registerOverloadNonce('n1');
    expect(claimOverloadNonce('n1', OVERLOAD_ACTION_CLEAN_STOPPED)).toBe(true);
    // Sweep failed → roll back this button's claim.
    releaseOverloadNonce('n1', OVERLOAD_ACTION_CLEAN_STOPPED);
    // Same button can be clicked again.
    expect(claimOverloadNonce('n1', OVERLOAD_ACTION_CLEAN_STOPPED)).toBe(true);
    // Releasing one action leaves the other button independently claimable.
    releaseOverloadNonce('n1', OVERLOAD_ACTION_CLEAN_STOPPED);
    expect(claimOverloadNonce('n1', OVERLOAD_ACTION_SUSPEND_IDLE)).toBe(true);
    // Release on an unknown nonce is a no-op (no throw).
    expect(() => releaseOverloadNonce('never-issued', OVERLOAD_ACTION_CLEAN_STOPPED)).not.toThrow();
  });
});

describe('parseOverloadEnvFloat', () => {
  it('parses a valid non-negative number (default predicate allows 0)', () => {
    expect(parseOverloadEnvFloat('2.5', 1)).toBe(2.5);
    expect(parseOverloadEnvFloat('0', 1)).toBe(0); // 0 is legal for exit lines / minReAlertMs
  });
  it('falls back on unset / blank / non-finite / negative', () => {
    expect(parseOverloadEnvFloat(undefined, 1.5)).toBe(1.5);
    expect(parseOverloadEnvFloat('   ', 1.5)).toBe(1.5);
    expect(parseOverloadEnvFloat('abc', 1.5)).toBe(1.5);
    expect(parseOverloadEnvFloat('-3', 1.5)).toBe(1.5);
    expect(parseOverloadEnvFloat('NaN', 1.5)).toBe(1.5);
  });
  it('honours a stricter isValid predicate (enter thresholds reject 0 / out-of-range)', () => {
    expect(parseOverloadEnvFloat('0', 1.5, isValidEnterLoadRatio)).toBe(1.5); // load must be > 0
    expect(parseOverloadEnvFloat('2', 1.5, isValidEnterLoadRatio)).toBe(2);
    expect(parseOverloadEnvFloat('0', 0.9, isValidEnterMemUsedFrac)).toBe(0.9); // mem must be > 0
    expect(parseOverloadEnvFloat('1.5', 0.9, isValidEnterMemUsedFrac)).toBe(0.9); // mem must be <= 1
    expect(parseOverloadEnvFloat('0.8', 0.9, isValidEnterMemUsedFrac)).toBe(0.8);
  });
});

describe('computeOverloadThresholds — enter priority (env > config > default)', () => {
  it('uses built-in defaults when neither env nor config is provided', () => {
    const t = computeOverloadThresholds({ cpuCount: 8 });
    expect(t.cpuCount).toBe(8);
    expect(t.enterLoadRatio).toBe(DEFAULT_OVERLOAD_THRESHOLDS.enterLoadRatio);
    expect(t.enterMemUsedFrac).toBe(DEFAULT_OVERLOAD_THRESHOLDS.enterMemUsedFrac);
    expect(t.exitLoadRatio).toBe(DEFAULT_OVERLOAD_THRESHOLDS.exitLoadRatio);
    expect(t.exitMemUsedFrac).toBe(DEFAULT_OVERLOAD_THRESHOLDS.exitMemUsedFrac);
    expect(t.minReAlertMs).toBe(DEFAULT_OVERLOAD_THRESHOLDS.minReAlertMs);
  });

  it('config enter values override the defaults', () => {
    const t = computeOverloadThresholds({
      cpuCount: 8,
      configEnterLoadRatio: 2.0,
      configEnterMemUsedFrac: 0.8,
    });
    expect(t.enterLoadRatio).toBe(2.0);
    expect(t.enterMemUsedFrac).toBe(0.8);
  });

  it('env enter values win over config', () => {
    const t = computeOverloadThresholds({
      cpuCount: 8,
      configEnterLoadRatio: 2.0,
      configEnterMemUsedFrac: 0.8,
      env: { enterLoadRatio: '3.0', enterMemUsedFrac: '0.7' },
    });
    expect(t.enterLoadRatio).toBe(3.0);
    expect(t.enterMemUsedFrac).toBe(0.7);
  });

  it('ignores garbage / out-of-range config enter values and falls back to default', () => {
    const t = computeOverloadThresholds({
      cpuCount: 8,
      configEnterLoadRatio: -1, // not positive
      configEnterMemUsedFrac: 1.5, // > 1
    });
    expect(t.enterLoadRatio).toBe(DEFAULT_OVERLOAD_THRESHOLDS.enterLoadRatio);
    expect(t.enterMemUsedFrac).toBe(DEFAULT_OVERLOAD_THRESHOLDS.enterMemUsedFrac);
  });

  it('rejects a degenerate env enter=0 (would break hysteresis / flap) and falls back', () => {
    // enter load 0 → 95% clamp is still 0, so "exit strictly below enter" is
    // impossible; enter mem 0 additionally flaps entered/recovered every tick.
    const t = computeOverloadThresholds({
      cpuCount: 8,
      configEnterLoadRatio: 2.0,
      configEnterMemUsedFrac: 0.8,
      env: { enterLoadRatio: '0', enterMemUsedFrac: '0' },
    });
    // env was invalid → fall back to the (valid) config values, NOT 0.
    expect(t.enterLoadRatio).toBe(2.0);
    expect(t.enterMemUsedFrac).toBe(0.8);
  });

  it('rejects an env enter mem > 1 (never triggers) and falls back to default', () => {
    const t = computeOverloadThresholds({ cpuCount: 8, env: { enterMemUsedFrac: '1.5' } });
    expect(t.enterMemUsedFrac).toBe(DEFAULT_OVERLOAD_THRESHOLDS.enterMemUsedFrac);
  });

  it('accepts a full-memory enter of exactly 1.0 (boundary)', () => {
    const t = computeOverloadThresholds({ cpuCount: 8, env: { enterMemUsedFrac: '1' } });
    expect(t.enterMemUsedFrac).toBe(1);
  });

  it('clamps cpuCount to at least 1', () => {
    expect(computeOverloadThresholds({ cpuCount: 0 }).cpuCount).toBe(1);
    expect(computeOverloadThresholds({ cpuCount: -4 }).cpuCount).toBe(1);
    expect(computeOverloadThresholds({ cpuCount: Number.NaN }).cpuCount).toBe(1);
  });
});

describe('computeOverloadThresholds — hysteresis (exit strictly below enter)', () => {
  it('keeps a valid exit that already sits below enter', () => {
    const t = computeOverloadThresholds({
      cpuCount: 8,
      env: { enterLoadRatio: '2.0', exitLoadRatio: '1.5', enterMemUsedFrac: '0.9', exitMemUsedFrac: '0.8' },
    });
    expect(t.enterLoadRatio).toBe(2.0);
    expect(t.exitLoadRatio).toBe(1.5);
    expect(t.enterMemUsedFrac).toBe(0.9);
    expect(t.exitMemUsedFrac).toBe(0.8);
  });

  it('silently derives exit below enter when BOTMUX_OVERLOAD_EXIT_* env is unset', () => {
    const warnings: string[] = [];
    const t = computeOverloadThresholds({
      cpuCount: 8,
      configEnterLoadRatio: 0.9,
      configEnterMemUsedFrac: 0.8,
      warn: (m) => warnings.push(m),
    });
    expect(t.enterLoadRatio).toBe(0.9);
    expect(t.exitLoadRatio).toBeCloseTo(0.855, 10);
    expect(t.enterMemUsedFrac).toBe(0.8);
    expect(t.exitMemUsedFrac).toBeCloseTo(0.76, 10);
    expect(warnings).toEqual([]);
  });

  it('clamps a misconfigured exit >= enter down to 95% of enter and warns', () => {
    const warnings: string[] = [];
    const t = computeOverloadThresholds({
      cpuCount: 8,
      env: { enterLoadRatio: '1.0', exitLoadRatio: '2.0', enterMemUsedFrac: '0.5', exitMemUsedFrac: '0.9' },
      warn: (m) => warnings.push(m),
    });
    // exit was >= enter for BOTH dimensions → both clamped to 0.95 * enter.
    expect(t.exitLoadRatio).toBeCloseTo(0.95, 10);
    expect(t.exitMemUsedFrac).toBeCloseTo(0.475, 10);
    expect(t.exitLoadRatio).toBeLessThan(t.enterLoadRatio);
    expect(t.exitMemUsedFrac).toBeLessThan(t.enterMemUsedFrac);
    expect(warnings.length).toBe(2);
    expect(warnings.some(w => w.includes('EXIT_LOAD_RATIO'))).toBe(true);
    expect(warnings.some(w => w.includes('EXIT_MEM_FRAC'))).toBe(true);
  });

  it('clamps exit == enter (the flapping boundary) too, not just exit > enter', () => {
    const t = computeOverloadThresholds({
      cpuCount: 8,
      env: { enterLoadRatio: '1.5', exitLoadRatio: '1.5', enterMemUsedFrac: '0.9', exitMemUsedFrac: '0.9' },
    });
    expect(t.exitLoadRatio).toBeLessThan(t.enterLoadRatio);
    expect(t.exitMemUsedFrac).toBeLessThan(t.enterMemUsedFrac);
  });

  it('the clamped thresholds actually stop the state machine from flapping at the enter line', () => {
    // Enter mem 0.9, exit misconfigured to 0.9 → clamp to 0.855. A reading pinned
    // exactly at 0.9 must NOT recover on the next tick (the whole point of the gap).
    const t = computeOverloadThresholds({
      cpuCount: 10,
      env: { enterMemUsedFrac: '0.9', exitMemUsedFrac: '0.9' },
    });
    const at90 = { load15: 1, memTotalBytes: 100, memFreeBytes: 10 }; // 90% used
    const entered = evaluateOverload(INITIAL_OVERLOAD_STATE, at90, { cpuCount: 10, ...DEFAULT_OVERLOAD_THRESHOLDS, ...t }, 1_000);
    expect(entered.nextState.overloaded).toBe(true);
    const stillPinned = evaluateOverload(entered.nextState, at90, { cpuCount: 10, ...DEFAULT_OVERLOAD_THRESHOLDS, ...t }, 2_000);
    expect(stillPinned.nextState.overloaded).toBe(true); // did not flap back to healthy
    expect(stillPinned.action).toBeUndefined();
  });

  it('passes through minReAlertMs from env, else default', () => {
    expect(computeOverloadThresholds({ cpuCount: 8, env: { minReAlertMs: '60000' } }).minReAlertMs).toBe(60000);
    expect(computeOverloadThresholds({ cpuCount: 8 }).minReAlertMs).toBe(DEFAULT_OVERLOAD_THRESHOLDS.minReAlertMs);
  });
});

describe('isOverloadAlertTarget — machine-level target gating', () => {
  const SELF = 'cli_self';

  it('true only when enabled AND this daemon is the named target', () => {
    expect(isOverloadAlertTarget({ enabled: true, targetBotAppId: SELF }, SELF)).toBe(true);
    expect(isOverloadAlertTarget({ enabled: true, targetBotAppId: SELF }, { larkAppId: SELF })).toBe(true);
  });

  it('false when disabled, even if this daemon is the target', () => {
    expect(isOverloadAlertTarget({ enabled: false, targetBotAppId: SELF }, SELF)).toBe(false);
  });

  it('false when the target is a different bot (other daemons must no-op + reset)', () => {
    expect(isOverloadAlertTarget({ enabled: true, targetBotAppId: 'cli_other' }, SELF)).toBe(false);
  });

  it('false when no target is set, or config is empty / undefined', () => {
    expect(isOverloadAlertTarget({ enabled: true }, SELF)).toBe(false);
    expect(isOverloadAlertTarget({}, SELF)).toBe(false);
    expect(isOverloadAlertTarget(undefined, SELF)).toBe(false);
  });

  it('FAIL-CLOSED on apiOnly: an apiOnly bot never samples even if named as target', () => {
    // A hand-edited config or pre-apiOnly-aware migration could name an apiOnly
    // bot; it has no Feishu transport so it must not advance the state machine
    // and then silently drop the DM.
    expect(isOverloadAlertTarget({ enabled: true, targetBotAppId: SELF }, { larkAppId: SELF, apiOnly: true })).toBe(false);
    // Non-apiOnly (explicit false / omitted) still samples.
    expect(isOverloadAlertTarget({ enabled: true, targetBotAppId: SELF }, { larkAppId: SELF, apiOnly: false })).toBe(true);
  });

  it('models the target-switch → state-reset gate: non-target ticks are gated off', () => {
    // The watcher resets local state whenever the gate is false, so a bot that
    // was the target and then loses it stops sampling on the very next tick.
    let cfg: { enabled?: boolean; targetBotAppId?: string } = { enabled: true, targetBotAppId: SELF };
    expect(isOverloadAlertTarget(cfg, SELF)).toBe(true); // sampling
    cfg = { enabled: true, targetBotAppId: 'cli_other' }; // target switched away
    expect(isOverloadAlertTarget(cfg, SELF)).toBe(false); // → caller resets state, no stale edge
  });
});
