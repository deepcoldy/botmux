import { describe, expect, it, vi } from 'vitest';

const probe = vi.hoisted(() => ({
  active: 0,
  maxActive: 0,
  calls: 0,
  hang() {
    probe.active++;
    probe.calls++;
    probe.maxActive = Math.max(probe.maxActive, probe.active);
    return new Promise<never>(() => {});
  },
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readFile: (path: any, ...args: any[]) => String(path).endsWith('/cmdline')
      ? probe.hang() : (actual.readFile as any)(path, ...args),
    readlink: (path: any, ...args: any[]) => String(path).endsWith('/exe')
      ? probe.hang() : (actual.readlink as any)(path, ...args),
    stat: (path: any, ...args: any[]) => /^\/proc\/\d+$/.test(String(path))
      ? probe.hang() : (actual.stat as any)(path, ...args),
  };
});

import { hostProcessDeps, type HostProcess } from '../src/core/overload-processes.js';

const proc = (pid: number): HostProcess => ({
  pid, ppid: 1, startToken: String(pid), comm: 'node', state: 'S', rssBytes: 1,
});

describe('procfs fact-read budget', () => {
  it('shares one in-flight budget across cmdline, exe and uid reads, including timed-out work', async () => {
    vi.useFakeTimers();
    try {
      const pending = [proc(101), proc(102), proc(103)].map(p => hostProcessDeps.readFacts(p));
      await vi.advanceTimersByTimeAsync(600);
      await Promise.all(pending);
      console.log(JSON.stringify({ activeAfterTimeouts: probe.active, maxActive: probe.maxActive, calls: probe.calls }));
      expect(probe.maxActive).toBeLessThanOrEqual(2);
      expect(probe.active).toBe(probe.maxActive);
      expect(probe.calls).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
