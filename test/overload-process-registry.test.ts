/** Ownership labels and the live protection list, read from real files in a private root. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  home: '',
  daemons: [] as Array<Record<string, unknown>>,
  markers: new Map<number, { sessionId: string; procStart?: string }>(),
  rows: {} as Record<string, { title?: string }>,
  read: (sessionId: string, larkAppId: string) => mocks.rows[`${larkAppId}/${sessionId}`],
}));
vi.mock('../src/core/plugins/paths.js', async () => ({
  ...await vi.importActual<typeof import('../src/core/plugins/paths.js')>('../src/core/plugins/paths.js'),
  botmuxHome: () => mocks.home,
}));
vi.mock('../src/utils/daemon-discovery.js', () => ({ listOnlineDaemons: () => mocks.daemons }));
vi.mock('../src/core/resource-monitor/cli-markers.js', () => ({ readCliPidMarkersAsync: async () => mocks.markers }));
vi.mock('../src/services/session-store.js', () => ({
  readSessionRowFromDisk: (sessionId: string, larkAppId: string) => mocks.read(sessionId, larkAppId),
}));

import { assertProcShowsOwnPids, hostProcessDeps, type HostProcess } from '../src/core/overload-processes.js';

const proc = (pid: number, ppid: number): HostProcess => ({ pid, ppid, startToken: `${pid}0`, comm: 'node', state: 'S', rssBytes: 1 });
const table = [proc(100, 1), proc(110, 100), proc(111, 110), proc(200, 1), proc(210, 200), proc(211, 210), proc(300, 1)];

beforeEach(() => {
  mocks.home = mkdtempSync(join(tmpdir(), 'botmux-overload-registry-'));
  mocks.daemons = [{ larkAppId: 'cli_a', botName: 'Alpha', pid: 100 }, { larkAppId: 'cli_b', botName: 'Beta', pid: 9 }];
  mocks.markers = new Map([[110, { sessionId: 's1', procStart: '1100' }]]);
  mocks.rows = { 'cli_b/s1': { title: '帮我把   整套测试跑一遍然后修掉所有失败的用例谢谢' } };
});
afterEach(() => { rmSync(mocks.home, { recursive: true, force: true }); });

const owners = (...pids: number[]) => hostProcessDeps.owners(pids, table, new AbortController().signal);

describe('process owner labels', () => {
  it('names the bot whose store holds the session, with a short title', async () => {
    const label = (await owners(111)).get(111)!;
    const [bot, title] = label.split(' · ');
    expect(bot).toBe('Beta');
    expect('帮我把 整套测试跑一遍然后修掉所有失败的用例谢谢'.startsWith(title)).toBe(true);
    expect([...title].length).toBeLessThanOrEqual(20);
  });

  it('labels nothing it cannot prove', async () => {
    expect((await owners(300)).size).toBe(0);
    mocks.markers = new Map([[110, { sessionId: 's1', procStart: '999' }]]);
    expect((await owners(111)).size).toBe(0);
    mocks.markers = new Map([[110, { sessionId: 's1' }]]);
    expect((await owners(111)).size).toBe(0);
    mocks.markers = new Map([[110, { sessionId: 'unknown', procStart: '1100' }]]);
    expect((await owners(111)).size).toBe(0);
  });

  it('stops opening session stores once the lookup was given up', async () => {
    const abort = new AbortController();
    mocks.daemons = Array.from({ length: 50 }, (_, i) => ({ larkAppId: `cli_${i}`, botName: 'x', pid: 9 }));
    const read = vi.spyOn(mocks, 'read').mockImplementation(() => { abort.abort(); return undefined as never; });
    try {
      await hostProcessDeps.owners([111], table, abort.signal);
      expect(read).toHaveBeenCalledTimes(1);
    } finally { read.mockRestore(); }
  });

  it('masks a credential pasted into the title', async () => {
    mocks.rows = { 'cli_a/s1': { title: `token=${'a1B2c3D4'.repeat(5)}` } };
    expect((await owners(111)).get(111)).not.toContain('a1B2c3D4');
  });
});

describe('live protection list', () => {
  const writeState = (dir: string, file: string, supervisorPid: number, pid: number) => {
    mkdirSync(join(mocks.home, dir), { recursive: true });
    writeFileSync(join(mocks.home, dir, file), JSON.stringify({
      version: 1, supervisorPid, procs: [{ name: 'p', appId: 'p', index: 0, pid, status: 'online', restarts: 0, startedAt: 1, updatedAt: 1 }],
    }));
  };

  it('covers the supervisor, registered processes, daemons and everything below a plugin service', () => {
    writeState('.', 'fleet-state.json', 300, 200);
    writeState('plugin-supervisor', 'state.json', 0, 210);
    const ctx = hostProcessDeps.protection(table);
    expect([...ctx.fleetPids]).toEqual(expect.arrayContaining([300, 200, 100]));
    expect([...ctx.pluginPids].sort()).toEqual([210, 211]);
  });

  it('rejects a /proc that shows another PID namespace', () => {
    expect(() => assertProcShowsOwnPids('4242', 7)).toThrow();
    expect(() => assertProcShowsOwnPids('7', 7)).not.toThrow();
  });

  it('works without any state file but refuses to guess from a damaged one', () => {
    expect([...hostProcessDeps.protection(table).fleetPids]).toEqual(expect.arrayContaining([100]));
    writeFileSync(join(mocks.home, 'fleet-state.json'), '{ broken');
    expect(() => hostProcessDeps.protection(table)).toThrow();
  });
});
