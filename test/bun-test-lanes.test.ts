import { describe, expect, it } from 'vitest';
// @ts-expect-error Runner module is plain JavaScript.
import { createLaneController, parseAllowedCpus } from '../scripts/bun-test-lanes.mjs';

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

describe('CPU affinity', () => {
  it('counts only the CPUs the runner slot may use', () => {
    expect([...parseAllowedCpus('Name:\tnode\nCpus_allowed_list:\t0-2,8\n')!]).toEqual([0, 1, 2, 8]);
    expect(parseAllowedCpus('Name:\tnode\n')).toBeUndefined();
  });
});
