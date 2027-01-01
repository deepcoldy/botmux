import { describe, expect, it } from 'vitest';
import {
  buildOverloadAlertCard,
  DEFAULT_OVERLOAD_THRESHOLDS,
  evaluateOverload,
  formatOverloadAlert,
  initialOverloadCardState,
  INITIAL_OVERLOAD_STATE,
  cardLacksMemoryStall,
  withMemoryStall,
  type HostReading,
  type OverloadAlertAction,
  type OverloadState,
} from '../src/core/host-overload-alert.js';

const GB = 1024 ** 3;
const thresholds = { cpuCount: 64, ...DEFAULT_OVERLOAD_THRESHOLDS };
const TICK = 30_000;

/** Memory used 67%, i.e. well below every usage threshold. */
function reading(fullAvg60: number | undefined, overrides: Partial<HostReading> = {}): HostReading {
  return {
    load1: 20, load15: 20, memTotalBytes: 256 * GB, memFreeBytes: 10 * GB, memAvailableBytes: 84.5 * GB,
    ...(fullAvg60 === undefined ? {} : { memoryPsi: { someAvg60: Math.min(100, fullAvg60 + 14.8), fullAvg60 } }),
    ...overrides,
  };
}

/** Feed one reading per tick; returns the state and action after each. */
function run(readings: HostReading[], from: OverloadState = INITIAL_OVERLOAD_STATE) {
  let state = from;
  return readings.map((r, i) => {
    const { nextState, action } = evaluateOverload(state, r, thresholds, 10_000_000 + i * TICK);
    state = nextState;
    return { state, action };
  });
}

describe('extreme memory stall as a trigger dimension', () => {
  it('alerts on the second consecutive extreme sample although usage is far below its threshold', () => {
    const [first, second, third] = run([reading(68), reading(68), reading(68)]);
    expect(first.action).toBeUndefined();
    expect(second.action).toMatchObject({ kind: 'entered', reasons: ['memory'] });
    expect(third.action).toBeUndefined();
  });

  it.each([
    ['a single spike', [68, 1, 1]],
    ['two spikes with a calm sample between', [68, 1, 68]],
    ['a sample missing between', [68, undefined, 68]],
    ['pressure just under the line', [19.9, 19.9, 19.9]],
  ])('stays quiet on %s', (_name, fulls) => {
    expect(run(fulls.map(f => reading(f))).some(s => s.action)).toBe(false);
  });

  it('holds between the two lines and recovers once at the exit line', () => {
    const steps = run([68, 68, 19, 6, 5, 5].map(f => reading(f)));
    expect(steps.map(s => s.action?.kind)).toEqual([undefined, 'entered', undefined, undefined, 'recovered', undefined]);
  });

  it('survives one unreadable PSI sample but never stays pinned by a lasting gap', () => {
    const steps = run([68, 68, undefined, undefined].map(f => reading(f)));
    expect(steps[2].state.overloaded).toBe(true);
    expect(steps[3].action?.kind).toBe('recovered');
  });

  it('reports load and memory together when the stall was already pending', () => {
    const steps = run([reading(68), reading(68, { load15: 1004.9 })]);
    expect(steps[1].action?.reasons).toEqual(['load', 'memory']);
  });

  it('joins a load episode that began on the stall\'s first sample, without a second alert', () => {
    const incident = reading(68, { load1: 1100, load15: 1004.9 });
    const steps = run([incident, incident, incident]);
    expect(steps.map(s => s.action?.reasons)).toEqual([['load'], undefined, undefined]);

    const card = initialOverloadCardState(steps[0].action!, { stopped: 0, idle: 0 }, 'n');
    // Still true a tick later: the confirming tick may fall while the card is being sent.
    expect(steps.map(s => cardLacksMemoryStall(s.state, card))).toEqual([false, true, true]);
    const patched = withMemoryStall(card, incident.memoryPsi);
    expect(patched.reasons).toEqual(['load', 'memory']);
    expect(cardLacksMemoryStall(steps[2].state, patched)).toBe(false);
    expect(withMemoryStall(patched, undefined).reasons).toEqual(['load', 'memory']);
  });

  it('names memory when a silent episode is re-announced on a tick without a PSI sample', () => {
    const silent: OverloadState = {
      overloaded: true, enterAnnounced: false, lastEnteredAlertAt: 1, episodeReasons: ['load'], hadMemoryPsi: true, memoryStallActive: true,
    };
    expect(run([reading(undefined, { load15: 1004.9 })], silent)[0].action?.reasons).toEqual(['load', 'memory']);
  });

  it('does not join an episode on a single spike', () => {
    const load = { load15: 1004.9 };
    const steps = run([reading(1, load), reading(68, load), reading(1, load), reading(68, load)]);
    expect(steps.some(s => s.state.memoryStallActive)).toBe(false);
  });

  it('keeps the episode open on a stall that outlives the load which opened it', () => {
    const incident = reading(68, { load15: 1004.9 });
    const steps = run([incident, incident, reading(68), reading(4)]);
    expect(steps[2].state.overloaded).toBe(true);
    expect(steps[3].action?.kind).toBe('recovered');
  });
});

describe('metrics on the alert', () => {
  const incident: OverloadAlertAction = run([
    reading(68), reading(68, { load1: 702.4, load15: 1004.9, cpuPct: 43.6 }),
  ])[1].action!;
  const card = (action: OverloadAlertAction) => buildOverloadAlertCard(initialOverloadCardState(action, { stopped: 1, idle: 1 }, 'n'));

  it('shows load, host CPU, memory and both PSI figures side by side in text and card', () => {
    for (const out of [formatOverloadAlert(incident), card(incident)]) {
      for (const number of ['702.4', '1004.9', '64 核', '15.70', '44%', '67%', '82.80%', '68.00%']) expect(out).toContain(number);
      expect(out).not.toContain('CPU 负载');
    }
  });

  it('leaves out what could not be sampled', () => {
    const { load1: _l, cpuPct: _c, memoryPsi: _p, ...metrics } = incident.metrics;
    for (const out of [formatOverloadAlert({ ...incident, metrics }), card({ ...incident, metrics })]) {
      expect(out).not.toMatch(/load1 |整机 CPU|PSI|undefined|NaN/);
    }
  });

  it('blames IO waiting only while the load is high now, not while load15 is still draining', () => {
    const at = (load1: number) => formatOverloadAlert({
      ...incident, metrics: { ...incident.metrics, load1, load15: 800, cpuPct: 20, memoryPsi: undefined },
    });
    expect(at(600)).toContain('瓶颈');
    expect(at(10)).not.toContain('瓶颈');
  });

  it('tells rising load from falling load', () => {
    const at = (load1: number) => formatOverloadAlert({ ...incident, metrics: { ...incident.metrics, load1 } });
    expect(new Set([at(300), at(1000), at(2000)].map(t => /[↑↓→]/.exec(t)?.[0]))).toEqual(new Set(['↓', '→', '↑']));
  });
});
