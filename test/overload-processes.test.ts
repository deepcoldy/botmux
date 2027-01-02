import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
  ancestorPids,
  captureOverloadRefresh,
  createBoundedRead,
  endOverloadProcess,
  hostProcessDeps,
  rankOverloadProcesses,
  sampleOverloadProcesses,
  type HostProcess,
  type OverloadProcessDeps,
} from '../src/core/overload-processes.js';
import type { ProcessFacts } from '../src/core/overload-process-guard.js';
import { withOverloadRefresh, type OverloadCardState } from '../src/core/host-overload-alert.js';

const MB = 1024 ** 2;
const proc = (pid: number, over: Partial<HostProcess> = {}): HostProcess => ({
  pid, ppid: 1, startToken: `t${pid}`, comm: 'node', state: 'S', rssBytes: 100 * MB, cpuPct: 0, uid: 0, ...over,
});

/** A scripted host: `procs` is live and may be changed by `signal` or `sleep`. */
function host(procs: HostProcess[], over: Partial<OverloadProcessDeps> = {}) {
  const live = new Map(procs.map(p => [p.pid, p]));
  let clock = 0;
  const deps: OverloadProcessDeps = {
    platform: 'linux',
    readTable: async () => [...live.values()],
    readFacts: async (p): Promise<ProcessFacts> => ({ pid: p.pid, uid: 0, comm: p.comm, executable: '/usr/bin/node', argv: ['node', 'x.js'] }),
    protection: () => ({ selfPid: 2, selfUid: 0, ancestors: new Set(), fleetPids: new Set(), pluginPids: new Set() }),
    owners: async () => new Map(),
    readStartToken: pid => live.get(pid)?.startToken,
    isGone: pid => !live.has(pid) || live.get(pid)!.state === 'Z',
    signal: vi.fn((pid: number) => { live.delete(pid); }),
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
    ...over,
  };
  return { live, deps };
}

describe('ranking', () => {
  const pids = (table: HostProcess[], reasons: Parameters<typeof rankOverloadProcesses>[1]) =>
    rankOverloadProcesses(table, reasons).map(p => p.pid);

  it('ranks by CPU for load and CPU triggers, by resident size for memory triggers', () => {
    const table = [
      proc(10, { cpuPct: 300 }), proc(11, { cpuPct: 200 }), proc(12, { cpuPct: 90 }), proc(13, { cpuPct: 5 }),
      proc(20, { rssBytes: 9000 * MB }), proc(21, { rssBytes: 8000 * MB }), proc(22, { rssBytes: 7000 * MB }),
    ];
    expect(pids(table, ['load'])).toEqual([10, 11, 12]);
    expect(pids(table, ['cpu'])).toEqual([10, 11, 12]);
    expect(pids(table, ['memory'])).toEqual([20, 21, 22]);
    expect(pids(table, ['swap'])).toEqual([20, 21, 22]);
    expect(pids(table, ['load', 'memory'])).toEqual([10, 20, 11]);
  });

  it('puts a blocked (D) process ahead of a lightly busy one: it is what raises the load', () => {
    expect(pids([proc(10, { cpuPct: 20 }), proc(11, { state: 'D' })], ['load'])).toEqual([11, 10]);
  });

  it('fills the list once per process when one process tops both rankings', () => {
    const table = [proc(10, { cpuPct: 300, rssBytes: 9000 * MB }), proc(11, { cpuPct: 100 }), proc(12, { rssBytes: 500 * MB })];
    expect(pids(table, ['load', 'memory']).sort()).toEqual([10, 11, 12]);
  });

  it('skips init, kernel threads, zombies and idle processes', () => {
    const table = [
      proc(1, { cpuPct: 400 }), proc(10, { cpuPct: 400, kernelThread: true }), proc(11, { cpuPct: 400, state: 'Z' }),
      proc(12), proc(13, { cpuPct: 50 }),
    ];
    expect(pids(table, ['load'])).toEqual([13]);
  });
});

describe('top-process sampling', () => {
  it('returns display-safe rows, locking protected ones and labelling known owners', async () => {
    const { deps } = host([proc(10, { cpuPct: 300, state: 'D' }), proc(11, { cpuPct: 100 })], {
      protection: () => ({ selfPid: 11, ancestors: new Set(), fleetPids: new Set(), pluginPids: new Set() }),
      owners: async () => new Map([[10, 'Bot · 跑测试']]),
    });
    const rows = await sampleOverloadProcesses(['load'], deps);
    expect(rows).toEqual([
      { pid: 10, startToken: 't10', name: 'node', cpuPct: 300, memMB: 100, state: 'D', owner: 'Bot · 跑测试' },
      { pid: 11, startToken: 't11', name: 'node', cpuPct: 100, memMB: 100, state: 'S', lock: expect.any(String) },
    ]);
  });

  it('drops a row whose pid changed hands while its facts were being read', async () => {
    const { deps } = host([proc(10, { cpuPct: 300 })], { readStartToken: () => 'someone-else' });
    await expect(sampleOverloadProcesses(['load'], deps)).resolves.toEqual([]);
  });

  it('locks every row when the Botmux registries cannot be read', async () => {
    const { deps } = host([proc(10, { cpuPct: 300 })], { protection: () => { throw new Error('unreadable'); } });
    expect((await sampleOverloadProcesses(['load'], deps))?.[0].lock).toBeTruthy();
  });

  it('never fails or stalls the alert, and tells a failed sample from an empty one', async () => {
    const broken = host([], { readTable: () => Promise.reject(new Error('no procfs')) });
    await expect(sampleOverloadProcesses(['load'], broken.deps)).resolves.toBeNull();
    await expect(sampleOverloadProcesses(['load'], host([]).deps)).resolves.toEqual([]);

    vi.useFakeTimers();
    try {
      const stuck = sampleOverloadProcesses(['load'], host([], { readTable: () => new Promise(() => {}) }).deps);
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(stuck).resolves.toBeNull();
      let gaveUp: AbortSignal | undefined;
      const noOwner = sampleOverloadProcesses(['load'], host([proc(10, { cpuPct: 9 })], {
        owners: (_pids, _table, signal) => { gaveUp = signal; return new Promise(() => {}); },
      }).deps);
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await noOwner)?.map(p => p.pid)).toEqual([10]);
      expect(gaveUp?.aborted).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it('lets the capture timeout win while asynchronous Darwin identity reads are outstanding', async () => {
    vi.useFakeTimers();
    try {
      const h = host([proc(10, { cpuPct: 300 }), proc(20, { cpuPct: 200 }), proc(30, { cpuPct: 100 })], {
        platform: 'darwin',
        readStartTokenAsync: pid => new Promise(resolve => { setTimeout(() => resolve(`t${pid}`), 5_000); }),
      });
      const sampled = sampleOverloadProcesses(['load'], h.deps);
      await vi.advanceTimersByTimeAsync(4_000);
      await expect(sampled).resolves.toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it('orders overlapping refreshes by capture start, not completion wall time', async () => {
    const h = host([]);
    let releaseOld!: (rows: HostProcess[]) => void;
    const oldTable = new Promise<HostProcess[]>(resolve => { releaseOld = resolve; });
    h.deps.readTable = vi.fn()
      .mockImplementationOnce(() => oldTable)
      .mockResolvedValueOnce([proc(20, { cpuPct: 200 })]);
    h.deps.readStartToken = pid => `t${pid}`;
    const reading = { load15: 1, memTotalBytes: 100, memFreeBytes: 50 };
    const older = captureOverloadRefresh(['load'], h.deps, () => reading);
    const newer = await captureOverloadRefresh(['load'], h.deps, () => reading);
    releaseOld([proc(10, { cpuPct: 300 })]);
    const olderResult = await older;
    expect(olderResult.order).toBeLessThan(newer.order!);
    // Even a later wall timestamp cannot make the older capture newer.
    olderResult.at = newer.at + 1_000;
    const base: OverloadCardState = {
      nonce: 'n', load15: 1, cpu: 1, mem: 0, reasons: ['load'], stopped: 0, idle: 0, cleanedN: -1, suspendedN: -1,
    };
    const afterNewer = withOverloadRefresh(base, newer);
    const afterOlder = withOverloadRefresh(afterNewer, olderResult);
    expect(afterNewer.topProcs?.map(p => p.pid)).toEqual([20]);
    expect(afterOlder.topProcs?.map(p => p.pid)).toEqual([20]);
    expect(afterOlder.refreshOrder).toBe(newer.order);
  });

  it('never has more than the allowed reads outstanding, hung ones included', async () => {
    vi.useFakeTimers();
    try {
      const read = vi.fn((pid: number) => (pid < 0 ? new Promise<string>(() => {}) : Promise.resolve(`ok ${pid}`)));
      const bounded = createBoundedRead(read, 2, 500);
      const settle = async <T>(work: Promise<T>) => { await vi.advanceTimersByTimeAsync(2_000); return work; };
      expect(await settle(Promise.all([bounded(1), bounded(2), bounded(3)]))).toEqual(['ok 1', 'ok 2', 'ok 3']);
      expect(await settle(Promise.all([bounded(-1), bounded(4)]))).toEqual([undefined, 'ok 4']);
      expect(await settle(Promise.all([bounded(-2), bounded(-3), bounded(5)]))).toEqual([undefined, undefined, undefined]);
      expect(read.mock.calls.filter(([pid]) => pid < 0)).toHaveLength(2);
    } finally { vi.useRealTimers(); }
  });

  it('walks the whole ancestor chain and survives a cycle', () => {
    const table = [proc(5, { ppid: 4 }), proc(4, { ppid: 3 }), proc(3, { ppid: 1 }), proc(1, { ppid: 0 }), proc(8, { ppid: 9 }), proc(9, { ppid: 8 })];
    expect([...ancestorPids(5, table)]).toEqual([4, 3, 1]);
    expect(ancestorPids(8, table).size).toBe(2);
  });
});

describe('ending a process', () => {
  const target = { pid: 10, startToken: 't10' };
  const end = async (h: ReturnType<typeof host>, t: typeof target & { name?: string } = target) => {
    const result = await endOverloadProcess(t, h.deps);
    return { result, signals: vi.mocked(h.deps.signal).mock.calls };
  };

  it('sends one SIGTERM and confirms the exit', async () => {
    const { result, signals } = await end(host([proc(10)]));
    expect(result).toEqual({ status: 'ended' });
    expect(signals).toEqual([[10, 'SIGTERM']]);
  });

  it('touches nothing when the process is gone, was replaced, or is a zombie', async () => {
    for (const [procs, status] of [
      [[], 'already_exited'], [[proc(10, { startToken: 'new' })], 'reused'], [[proc(10, { state: 'Z' })], 'already_exited'],
    ] as Array<[HostProcess[], string]>) {
      const { result, signals } = await end(host(procs));
      expect(result.status).toBe(status);
      expect(signals).toEqual([]);
    }
  });

  it('says the pid was reused even when its new holder is a protected process', async () => {
    const { result } = await end(host([proc(10, { startToken: 'new', comm: 'dockerd' })]));
    expect(result).toEqual({ status: 'reused' });
  });

  it('refuses a process that became another program since the owner saw it', async () => {
    const h = host([proc(10)]);
    await expect(end(h, { ...target, name: 'bash' })).resolves.toEqual({ result: { status: 'changed', name: 'node' }, signals: [] });
    expect((await end(h, { ...target, name: 'node' })).result.status).toBe('ended');
  });

  it('re-checks the identity after the slow reads, right before the signal', async () => {
    const h = host([proc(10)]);
    const readFacts = h.deps.readFacts;
    h.deps.readFacts = async (p) => {
      const facts = await readFacts(p);
      h.live.set(10, proc(10, { startToken: 'recycled' }));
      return facts;
    };
    const { result, signals } = await end(h);
    expect(result).toEqual({ status: 'reused' });
    expect(signals).toEqual([]);
  });

  it('refuses a process that is protected now, whatever the card said', async () => {
    const base = host([]).deps.protection([]);
    for (const over of [
      { protection: () => ({ ...base, fleetPids: new Set([10]) }) },
      { protection: () => ({ ...base, ancestors: new Set([10]) }) },
      { protection: () => { throw new Error('registry unreadable'); } },
      { readFacts: async () => ({ pid: 10, comm: 'node' }) },
      { readTable: () => Promise.reject(new Error('EIO')) },
      { readStartToken: () => undefined },
    ] as Array<Partial<OverloadProcessDeps>>) {
      const { result, signals } = await end(host([proc(10)], over));
      expect(result.status).toBe('refused');
      expect(signals).toEqual([]);
    }
  });

  it.each([0, 1, -1, -10, 1.5, Number.NaN])('refuses pid %s outright', async (pid) => {
    const { result, signals } = await end(host([proc(10)]), { pid, startToken: 't10' });
    expect(result.status).toBe('refused');
    expect(signals).toEqual([]);
  });

  it('reports a process that ignores the signal, with its state, and never escalates', async () => {
    const h = host([proc(10)], { signal: vi.fn() });
    h.deps.signal = vi.fn(() => { h.live.set(10, proc(10, { state: 'D' })); });
    const { result, signals } = await end(h);
    expect(result).toEqual({ status: 'still_running', state: 'D' });
    expect(signals).toEqual([[10, 'SIGTERM']]);
  });

  it('counts a zombie, or a pid already reused, as ended', async () => {
    for (const after of [proc(10, { state: 'Z' }), proc(10, { startToken: 'other' })]) {
      const h = host([proc(10)]);
      h.deps.signal = vi.fn(() => { h.live.set(10, after); });
      expect((await end(h)).result).toEqual({ status: 'ended' });
    }
  });

  it('reports a signal the kernel refused', async () => {
    const fail = (code: string) => host([proc(10)], { signal: vi.fn(() => { throw Object.assign(new Error(code), { code }); }) });
    expect((await end(fail('EPERM'))).result.status).toBe('failed');
    expect((await end(fail('ESRCH'))).result.status).toBe('already_exited');
  });

  it('uses asynchronous Darwin identity checks both before the reads and immediately before SIGTERM', async () => {
    const readStartTokenAsync = vi.fn(async (_pid: number) => 't10');
    const h = host([proc(10)], { platform: 'darwin', readStartTokenAsync });
    const { result, signals } = await end(h);
    expect(result).toEqual({ status: 'ended' });
    expect(signals).toEqual([[10, 'SIGTERM']]);
    expect(readStartTokenAsync).toHaveBeenCalledTimes(2);
  });

  it('fails closed when the asynchronous Darwin identity read fails', async () => {
    const h = host([proc(10)], {
      platform: 'darwin',
      readStartTokenAsync: async () => { throw new Error('ps failed'); },
    });
    const { result, signals } = await end(h);
    expect(result).toEqual({ status: 'refused', lock: '无法核实身份' });
    expect(signals).toEqual([]);
  });

  it('works on a real process: refuses a wrong start token, then ends it', async () => {
    const child = spawn('sleep', ['300'], { stdio: 'ignore' });
    const exited = once(child, 'exit');
    try {
      await once(child, 'spawn');
      const pid = child.pid!;
      // The start stamp is readable before exec replaces the forked image; wait for the image.
      await vi.waitFor(async () => {
        const row = (await hostProcessDeps.readTable(0)).find(p => p.pid === pid);
        expect(row?.comm).toBe('sleep');
      }, { timeout: 10_000, interval: 50 });
      const startToken = hostProcessDeps.readStartToken(pid)!;
      await expect(endOverloadProcess({ pid, startToken: `${startToken}0` })).resolves.toEqual({ status: 'reused' });
      expect(child.exitCode ?? child.signalCode).toBeNull();

      await expect(endOverloadProcess({ pid, startToken })).resolves.toEqual({ status: 'ended' });
      expect((await exited)[1]).toBe('SIGTERM');
    } finally { child.kill('SIGKILL'); }
  }, 30_000);

  it('refuses this very process and its parent on the real host', async () => {
    for (const pid of [process.pid, process.ppid]) {
      if (pid <= 1) continue;
      const startToken = hostProcessDeps.readStartToken(pid)!;
      await expect(endOverloadProcess({ pid, startToken })).resolves.toMatchObject({ status: 'refused' });
    }
  }, 30_000);
});
