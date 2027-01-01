import { describe, expect, it } from 'vitest';
import { createHostCpuSampler, readOverloadHostReading, type OverloadHostReadingDeps } from '../src/core/overload-host-reading.js';
import {
  buildOverloadAlertCard,
  DEFAULT_OVERLOAD_THRESHOLDS,
  evaluateOverload,
  initialOverloadCardState,
  INITIAL_OVERLOAD_STATE,
} from '../src/core/host-overload-alert.js';

const GiB = 1024 ** 3;
const thresholds = { cpuCount: 12, ...DEFAULT_OVERLOAD_THRESHOLDS };
const defaults: OverloadHostReadingDeps = {
  totalmem: () => 36 * GiB,
  freemem: () => 0.25 * GiB,
  loadavg: () => [3, 4, 4.1],
};
function vmStat(free: number, inactive: number, speculative = 0): string {
  return `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free: ${free}.
Pages inactive: ${inactive}.
Pages speculative: ${speculative}.
Pages purgeable: 100000.
Pages occupied by compressor: 100000.
`;
}

describe('host available memory drives overload decisions', () => {
  it('keeps a cache-heavy Mac healthy although os.freemem alone reports >99% used', () => {
    const reading = readOverloadHostReading({ ...defaults, platform: 'darwin', readVmStat: () => vmStat(16384, 1000000) });
    const before = evaluateOverload(INITIAL_OVERLOAD_STATE, { ...reading, memAvailableBytes: undefined }, thresholds, 1000);
    expect(before.action?.reasons).toEqual(['memory']);
    const after = evaluateOverload(INITIAL_OVERLOAD_STATE, reading, thresholds, 1000);
    expect(after.nextState.overloaded).toBe(false);
    expect(after.action).toBeUndefined();
  });

  it('enters once on real memory scarcity, waits through hysteresis, then recovers with reclaimable pages', () => {
    const sample = (inactive: number) => readOverloadHostReading({ ...defaults, platform: 'darwin', readVmStat: () => vmStat(0, inactive) });
    const entered = evaluateOverload(INITIAL_OVERLOAD_STATE, sample(65536), thresholds, 1000);
    expect(entered.action?.reasons).toEqual(['memory']);
    expect(entered.action?.metrics.memUsedFrac).toBeCloseTo(35 / 36);
    const steady = evaluateOverload(entered.nextState, sample(65536), thresholds, 2000);
    expect(steady.action).toBeUndefined();
    const deadBand = evaluateOverload(steady.nextState, sample(262144), thresholds, 3000);
    expect(deadBand.nextState.overloaded).toBe(true);
    expect(deadBand.action).toBeUndefined();
    const recovered = evaluateOverload(deadBand.nextState, sample(1000000), thresholds, 4000);
    expect(recovered.action?.kind).toBe('recovered');
    expect(recovered.action!.metrics.memUsedFrac).toBeLessThan(thresholds.exitMemUsedFrac);
  });

  it('alarms on zero reclaimable pages instead of treating exhaustion as missing data', () => {
    const reading = readOverloadHostReading({ ...defaults, platform: 'darwin', readVmStat: () => vmStat(0, 0) });
    expect(reading.memAvailableBytes).toBe(0);
    const result = evaluateOverload(INITIAL_OVERLOAD_STATE, reading, thresholds, 1000);
    expect(result.action?.reasons).toEqual(['memory']);
    expect(result.action?.metrics.memUsedFrac).toBe(1);
  });

  it('still reports high load when available memory is comfortable', () => {
    const reading = readOverloadHostReading({ ...defaults, platform: 'darwin', loadavg: () => [30, 30, 30], readVmStat: () => vmStat(0, 1000000) });
    expect(evaluateOverload(INITIAL_OVERLOAD_STATE, reading, thresholds, 1000).action?.reasons).toEqual(['load']);
  });

  it('uses Linux MemAvailable instead of MemFree for both entry and recovery', () => {
    const reading = readOverloadHostReading({ ...defaults, platform: 'linux', readMeminfo: () => 'MemTotal: 16777216 kB\nMemFree: 1024 kB\nMemAvailable: 8388608 kB\n' });
    expect(reading.memTotalBytes).toBe(16 * GiB);
    expect(evaluateOverload(INITIAL_OVERLOAD_STATE, reading, thresholds, 1000).action).toBeUndefined();
    const recovered = evaluateOverload({ overloaded: true, lastEnteredAlertAt: 1000 }, reading, thresholds, 2000);
    expect(recovered.action?.kind).toBe('recovered');
    expect(recovered.action?.metrics.memUsedFrac).toBe(0.5);
  });

  it('does not replace a valid Linux zero-available counter with MemFree', () => {
    const reading = readOverloadHostReading({ ...defaults, platform: 'linux', readMeminfo: () => 'MemTotal: 16777216 kB\nMemFree: 8388608 kB\nMemAvailable: 0 kB\n' });
    expect(evaluateOverload(INITIAL_OVERLOAD_STATE, reading, thresholds, 1000).action?.reasons).toEqual(['memory']);
  });

  it('retains the monitor fallback for a Linux kernel without MemAvailable', () => {
    const reading = readOverloadHostReading({ ...defaults, platform: 'linux', readMeminfo: () => 'MemTotal: 16777216 kB\nMemFree: 8388608 kB\n' });
    expect(evaluateOverload(INITIAL_OVERLOAD_STATE, reading, thresholds, 1000).action).toBeUndefined();
  });

  it('retains legacy physical-free semantics on other platforms', () => {
    const reading = readOverloadHostReading({ ...defaults, platform: 'win32' });
    expect(reading.memAvailableBytes).toBeUndefined();
    expect(evaluateOverload(INITIAL_OVERLOAD_STATE, reading, thresholds, 1000).action?.reasons).toEqual(['memory']);
  });

  it.each([
    { label: 'native command failure', deps: { platform: 'darwin', readVmStat: () => { throw new Error('timeout'); } } },
    { label: 'truncated Mac counters', deps: { platform: 'darwin', readVmStat: () => 'Mach Virtual Memory Statistics: (page size of 16384 bytes)\nPages free: 100.' } },
    { label: 'missing Linux counters', deps: { platform: 'linux', readMeminfo: () => 'MemTotal: 16777216 kB\n' } },
    { label: 'malformed Linux available counter', deps: { platform: 'linux', readMeminfo: () => 'MemTotal: 16777216 kB\nMemFree: 1024 kB\nMemAvailable: invalid\n' } },
    { label: 'newline-split Linux available counter', deps: { platform: 'linux', readMeminfo: () => 'MemTotal: 16777216 kB\nMemFree: 8388608 kB\nMemAvailable:\n0 kB\n' } },
    { label: 'CR-suffixed Linux available counter', deps: { platform: 'linux', readMeminfo: () => 'MemTotal: 16777216 kB\nMemFree: 8388608 kB\nMemAvailable: 0 kB\r\n' } },
    { label: 'invalid Linux total', deps: { platform: 'linux', readMeminfo: () => 'MemAvailable: 1024 kB\n' } },
    { label: 'out-of-bounds Mac counters', deps: { platform: 'darwin', readVmStat: () => vmStat(10000000, 0) } },
  ] satisfies { label: string; deps: OverloadHostReadingDeps }[])('rejects $label without substituting a different memory metric', ({ deps }) => {
    expect(() => readOverloadHostReading({ ...defaults, ...deps })).toThrow();
  });
});

describe('Linux memory PSI alert', () => {
  const lowAvailable = 'MemTotal: 16777216 kB\nMemFree: 1024 kB\nMemAvailable: 1048576 kB\n';
  function sample(some: number, full: number, meminfo = lowAvailable) {
    return readOverloadHostReading({
      ...defaults, platform: 'linux', includeMemoryPsi: true,
      readMeminfo: () => meminfo,
      readMemoryPressure: () => `some avg10=20.00 avg60=${some} avg300=4.00 total=100000\nfull avg10=10.00 avg60=${full} avg300=3.00 total=50000\n`,
    });
  }

  it.each([{ some: 7.5, full: 0.25 }, { some: 2.75, full: 1.5 }])(
    'requires two samples of low headroom and elevated some or full pressure',
    ({ some, full }) => {
      const reading = sample(some, full);
      const first = evaluateOverload(INITIAL_OVERLOAD_STATE, reading, thresholds, 1_000);
      expect(first.action).toBeUndefined();
      const second = evaluateOverload(first.nextState, reading, thresholds, 31_000);
      expect(second.action?.reasons).toEqual(['memory']);
      expect(second.action?.metrics.memUsedFrac).toBeCloseTo(15 / 16);
      expect(second.action?.metrics.memoryPsi).toEqual({ someAvg60: some, fullAvg60: full });
    },
  );

  it.each([
    { label: 'low PSI despite an avg10 spike', reading: sample(1, 0.25) },
    { label: 'enough MemAvailable despite elevated PSI', reading: sample(7, 1.5, lowAvailable.replace('1048576', '8388608')) },
  ])('breaks the sequence on $label', ({ reading }) => {
    const high = sample(7, 1.5);
    const first = evaluateOverload(INITIAL_OVERLOAD_STATE, high, thresholds, 1_000);
    const cleared = evaluateOverload(first.nextState, reading, thresholds, 31_000);
    expect(cleared.action).toBeUndefined();
    expect(evaluateOverload(cleared.nextState, high, thresholds, 61_000).action).toBeUndefined();
  });

  it('ignores isolated PSI gaps after recovery but falls back on sustained loss', () => {
    const high = sample(7, 1.5);
    const gap = { ...high, memoryPsi: undefined };
    let state = INITIAL_OVERLOAD_STATE;
    let now = 1_000;
    const tick = (reading: typeof high) => {
      const result = evaluateOverload(state, reading, thresholds, now);
      state = result.nextState;
      now += 30_000;
      return result.action?.kind;
    };
    expect([high, high, sample(1, 0.25), gap, high, gap, high].map(tick))
      .toEqual([undefined, 'entered', 'recovered', undefined, undefined, undefined, undefined]);
    now += thresholds.minReAlertMs;
    expect([gap, gap].map(tick)).toEqual([undefined, 'entered']);
  });

  it('does not re-send recovery for burst cycles whose enter was suppressed', () => {
    // Recurring bursts with usage pinned high: PSI clears between bursts, so each
    // burst re-enters; inside the re-alert window that enter is suppressed and
    // the matching recovery must stay silent (paired-edge semantics).
    const high = sample(7, 1.5);
    const low = sample(1, 0.25);
    let state = INITIAL_OVERLOAD_STATE;
    let now = 1_000;
    const tick = (reading: typeof high) => {
      const result = evaluateOverload(state, reading, thresholds, now);
      state = result.nextState;
      now += 30_000;
      return result.action?.kind;
    };
    expect([high, high, low, high, high, low].map(tick))
      .toEqual([undefined, 'entered', 'recovered', undefined, undefined, undefined]);
  });

  it.each([[3.5, 0.25], [2, 0.75]])('holds the episode until both PSI metrics clear (%s, %s)', (some, full) => {
    const first = evaluateOverload(INITIAL_OVERLOAD_STATE, sample(7, 1.5), thresholds, 1_000);
    const entered = evaluateOverload(first.nextState, sample(7, 1.5), thresholds, 31_000);
    const steady = evaluateOverload(entered.nextState, sample(some, full), thresholds, 61_000);
    expect(steady.nextState.overloaded).toBe(true);
    expect(steady.action).toBeUndefined();
    const recovered = evaluateOverload(steady.nextState, sample(1, 0.25), thresholds, 91_000);
    expect(recovered.action?.kind).toBe('recovered');
  });

  it('carries the sampled PSI through the interactive card state', () => {
    const reading = sample(7.25, 1.5);
    const first = evaluateOverload(INITIAL_OVERLOAD_STATE, reading, thresholds, 1_000);
    const second = evaluateOverload(first.nextState, reading, thresholds, 31_000);
    const state = initialOverloadCardState(second.action!, { stopped: 0, idle: 1 }, 'nonce');
    const card = JSON.parse(buildOverloadAlertCard(state));
    const buttons = card.elements.find((element: { tag: string }) => element.tag === 'action').actions;
    expect(JSON.parse(buttons[0].value.st).memoryPsi).toEqual(reading.memoryPsi);
    expect(JSON.stringify(card.elements[0])).toContain('7.25%');
  });

  it('ignores a pending confirmation armed under a different live memory threshold', () => {
    // Thresholds are re-read every tick. A pending armed at 92% must not be
    // confirmable by a single sample after the enter line is raised to 99%; the
    // two-sample sequence restarts under the new threshold.
    const total = 16 * 1024 ** 3;
    const readingAt = (frac: number) => ({
      load15: 1,
      memTotalBytes: total,
      memFreeBytes: total * (1 - frac),
      memAvailableBytes: total * (1 - frac),
      memoryPsi: { someAvg60: 7, fullAvg60: 1.5 },
    });
    const t92 = { ...thresholds, enterMemUsedFrac: 0.92 };
    const t99 = { ...thresholds, enterMemUsedFrac: 0.99 };

    let state = INITIAL_OVERLOAD_STATE;
    let r = evaluateOverload(state, readingAt(0.93), t92, 1_000);
    state = r.nextState;
    expect(r.action).toBeUndefined();
    expect(state.memoryPressurePending).toBe(true);
    expect(state.pendingEnterMemFrac).toBe(0.92);

    // Threshold raised live; the 99% sample must re-arm, not confirm.
    r = evaluateOverload(state, readingAt(0.99), t99, 31_000);
    state = r.nextState;
    expect(r.action).toBeUndefined();
    expect(state.pendingEnterMemFrac).toBe(0.99);

    // A second sample under the new threshold confirms.
    r = evaluateOverload(state, readingAt(0.99), t99, 61_000);
    expect(r.action?.reasons).toEqual(['memory']);
  });

  it('continues to alert immediately on high load while a PSI sample is pending', () => {
    const reading = { ...sample(7, 1.5), load15: 100 };
    const result = evaluateOverload(INITIAL_OVERLOAD_STATE, reading, thresholds, 1_000);
    expect(result.action?.reasons).toEqual(['load']);
  });

  it.each([
    { label: 'unavailable', read: () => { throw new Error('ENOENT'); } },
    { label: 'incomplete', read: () => 'some avg10=0.50 avg60=1.25 avg300=1.50 total=100000\n' },
    { label: 'invalid', read: () => 'some avg60=1.25\nfull avg60=101.00\n' },
  ])('retains the MemAvailable check when PSI is $label', ({ read }) => {
    const reading = readOverloadHostReading({
      ...defaults, platform: 'linux', includeMemoryPsi: true, readMeminfo: () => lowAvailable, readMemoryPressure: read,
    });
    expect(reading.memoryPsi).toBeUndefined();
    expect(evaluateOverload(INITIAL_OVERLOAD_STATE, reading, thresholds, 1_000).action?.reasons).toEqual(['memory']);
  });
});

describe('host CPU sampler', () => {
  const sampler = (samples: Array<{ total: number; idle: number } | Error>) => createHostCpuSampler(() => {
    const next = samples.shift()!;
    if (next instanceof Error) throw next;
    return next;
  });

  it('measures the window between two calls', () => {
    const cpu = sampler([{ total: 1000, idle: 900 }, { total: 1400, idle: 1000 }, { total: 1500, idle: 1100 }]);
    expect(cpu()).toBeUndefined();
    expect(cpu()).toBeCloseTo(75);
    expect(cpu()).toBeCloseTo(0);
  });

  it('leaves the number out after a failed read or an empty window', () => {
    const cpu = sampler([
      { total: 1000, idle: 900 }, new Error('EIO'), { total: 2000, idle: 1000 },
      { total: 2000, idle: 1000 }, { total: 2100, idle: 1000 },
    ]);
    expect([cpu(), cpu(), cpu(), cpu()]).toEqual([undefined, undefined, undefined, undefined]);
    expect(cpu()).toBeCloseTo(100);
  });

  it('carries load1 next to load15', () => {
    expect(readOverloadHostReading({ ...defaults, platform: 'darwin', readVmStat: () => vmStat(1, 1) }))
      .toMatchObject({ load1: 3, load15: 4.1 });
  });
});
