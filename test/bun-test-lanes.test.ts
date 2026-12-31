import { describe, expect, it } from 'vitest';
// @ts-expect-error Runner module is plain JavaScript.
import { constrainCpuTimes, createLaneController, extraLanesFor, parseAllowedCpus, readCgroupCpuQuota, usableCpuCount } from '../scripts/bun-test-lanes.mjs';

/** Watch a machine whose idle share per 500ms poll is scripted; returns the open lanes after each poll. */
async function openLanes(idlePerPoll: number[], options: { extraLanes?: number } = {}): Promise<number[]> {
  const times = { idle: 0, total: 0 };
  const seen: number[] = [];
  let poll = 0;
  const controller = createLaneController({
    extraLanes: options.extraLanes ?? 3, openAt: 0.25, closeAt: 0.05, windowMs: 3_000, pollMs: 500,
    read: () => ({ ...times }),
    sleep: async () => {
      seen.push(controller.open);
      times.idle += idlePerPoll[poll] * 2_000;
      times.total += 2_000;
      poll += 1;
    },
  });
  await controller.watch(() => poll < idlePerPoll.length);
  return seen;
}

describe('extra lanes follow the idle CPU', () => {
  it('opens one lane per whole idle window, up to the limit', async () => {
    const seen = await openLanes(Array(30).fill(0.5));
    expect(seen[5]).toBe(0);
    expect(seen[6]).toBe(1);
    expect(seen[11]).toBe(1);
    expect(seen[12]).toBe(2);
    expect(seen.at(-1)).toBe(3);
  });

  it('opens none on a saturated runner', async () => {
    expect(new Set(await openLanes(Array(100).fill(0.1)))).toEqual(new Set([0]));
  });

  it('judges the whole window: a short dip opens nothing', async () => {
    expect(new Set(await openLanes([0, 0, 0, 0, 0.6, 0.6, 0, 0, 0, 0, 0, 0]))).toEqual(new Set([0]));
  });

  it('closes lanes again once the CPUs are used up', async () => {
    const seen = await openLanes([...Array(12).fill(0.5), ...Array(30).fill(0)]);
    expect(Math.max(...seen)).toBe(2);
    expect(seen.at(-1)).toBe(0);
  });

  it('holds its lanes while the runner is busy but not exhausted', async () => {
    const seen = await openLanes([...Array(7).fill(0.5), ...Array(40).fill(0.12)]);
    expect(seen.at(-1)).toBe(1);
  });
});

describe('admission', () => {
  it('lets only open lanes take a file and releases the rest when the queue is empty', async () => {
    let queued = 4;
    let time = 0;
    const controller = createLaneController({
      extraLanes: 3, openAt: 0.25, closeAt: 0.05, windowMs: 500, pollMs: 500,
      read: () => ({ idle: time < 2 ? time : 2, total: time }),
      sleep: async () => { time += 1; if (time > 40) queued = 0; },
    });
    const wanted = () => queued > 0;
    const [, first, last] = await Promise.all([controller.watch(wanted), controller.admit(0, wanted), controller.admit(2, wanted)]);
    expect(first).toBe(true);
    expect(last).toBe(false);
  });

  it('stop releases the watcher and blocked admissions even when work remains', async () => {
    const sleepers: Array<() => void> = [];
    const controller = createLaneController({
      extraLanes: 1, openAt: 0.25, closeAt: 0.05,
      read: () => ({ idle: 0, total: 0 }),
      sleep: () => new Promise<void>(resolve => { sleepers.push(resolve); }),
    });
    const watching = controller.watch(() => true);
    const admission = controller.admit(0, () => true);
    expect(sleepers).toHaveLength(2);

    controller.stop();
    for (const wake of sleepers.splice(0)) wake();

    await expect(watching).resolves.toBeUndefined();
    await expect(admission).resolves.toBe(false);
  });
});

describe('cgroup CPU quota', () => {
  it('reads the tightest v2 ancestor quota', () => {
    const files: Record<string, string> = {
      '/cgroup/work/cpu.max': 'max 100000\n',
      '/cgroup/cpu.max': '200000 100000\n',
    };
    const read = (path: string) => {
      if (!(path in files)) throw new Error(`missing ${path}`);
      return files[path]!;
    };
    expect(readCgroupCpuQuota('0::/work\n', read, '/cgroup')).toBe(2);
  });

  it('takes a v2 level without cpu.max as unlimited, and one that is not visible as unknown', () => {
    // The root cgroup of a host has no cpu.max; nor has a level with the controller off.
    const files: Record<string, string> = {
      '/cgroup/cgroup.controllers': 'cpu io memory\n',
      '/cgroup/user/cgroup.controllers': 'memory\n',
      '/cgroup/user/job/cpu.max': 'max 100000\n',
      '/cgroup/system/cpu.max': '400000 100000\n',
      '/cgroup/system/job/cpu.max': 'max 100000\n',
    };
    const read = (path: string) => {
      if (!(path in files)) throw Object.assign(new Error(`missing ${path}`), { code: 'ENOENT' });
      return files[path]!;
    };
    expect(readCgroupCpuQuota('0::/user/job\n', read, '/cgroup')).toBeNull();
    expect(readCgroupCpuQuota('0::/system/job\n', read, '/cgroup')).toBe(4);
    expect(readCgroupCpuQuota('0::/hidden/job\n', read, '/cgroup')).toBeUndefined();
  });

  it('reads a fractional v1 quota through the combined-controller mount', () => {
    const files: Record<string, string> = {
      '/cgroup/cpu,cpuacct/work/cpu.cfs_quota_us': '50000\n',
      '/cgroup/cpu,cpuacct/work/cpu.cfs_period_us': '100000\n',
      '/cgroup/cpu,cpuacct/cpu.cfs_quota_us': '-1\n',
      '/cgroup/cpu,cpuacct/cpu.cfs_period_us': '100000\n',
    };
    const read = (path: string) => {
      if (!(path in files)) throw new Error(`missing ${path}`);
      return files[path]!;
    };
    expect(readCgroupCpuQuota('5:cpu,cpuacct:/work\n', read, '/cgroup')).toBe(0.5);
  });

  it('fails closed when Linux cannot establish a quota', () => {
    expect(readCgroupCpuQuota('5:cpu,cpuacct:/work\n', () => { throw new Error('unreadable'); }, '/cgroup')).toBeUndefined();
    expect(constrainCpuTimes({ idle: 64_000, total: 64_000, cpus: 64 }, undefined)).toEqual({ idle: 0, total: 64_000 });
  });

  it('does not open lanes when a two-core quota is full on an idle 64-core host', async () => {
    // Two busy CPUs leave 62 idle host cores, but no CPU remains inside the
    // quota. Half that load leaves exactly one usable core of idle time.
    expect(constrainCpuTimes({ idle: 63_000, total: 64_000, cpus: 64 }, 2)).toEqual({ idle: 1_000, total: 2_000 });
    let tick = 0;
    const seen: number[] = [];
    const controller = createLaneController({
      extraLanes: 6, openAt: 0.25, closeAt: 0.05, windowMs: 3_000, pollMs: 500,
      read: () => constrainCpuTimes({ idle: tick * 62_000, total: tick * 64_000, cpus: 64 }, 2),
      sleep: async () => { seen.push(controller.open); tick += 1; },
    });
    await controller.watch(() => tick < 30);
    expect(seen).toEqual(Array(30).fill(0));
  });
});

describe('small runners', () => {
  it('get no extra lanes, however idle they look', () => {
    // Slot shapes of the CI pools: pinned to 8 of 32 CPUs, 8 by quota, and a hosted 4-CPU runner.
    for (const cpus of [usableCpuCount(8, null), usableCpuCount(32, 8), usableCpuCount(4, null)]) {
      expect(extraLanesFor(cpus, 6)).toBe(0);
    }
  });

  it('leave slots with CPUs to spare their lanes', () => {
    expect(extraLanesFor(usableCpuCount(16, null), 6)).toBe(6);
    expect(extraLanesFor(usableCpuCount(15, null), 2)).toBe(2);
    expect(extraLanesFor(usableCpuCount(192, 16), 6)).toBe(6);
  });

  it('are assumed when the quota cannot be read', () => {
    expect(extraLanesFor(usableCpuCount(64, undefined), 6)).toBe(0);
  });
});

describe('CPU affinity', () => {
  it('counts only the CPUs the runner slot may use', () => {
    expect([...parseAllowedCpus('Name:\tnode\nCpus_allowed_list:\t0-2,8\n')!]).toEqual([0, 1, 2, 8]);
    expect(parseAllowedCpus('Name:\tnode\n')).toBeUndefined();
  });
});
