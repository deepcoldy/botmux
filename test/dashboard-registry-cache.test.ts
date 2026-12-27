import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DaemonRegistry,
  botsRosterDigest,
  botsRosterSignature,
  trackRosterFrames,
  type DaemonInfo,
  type DescriptorFileStat,
} from '../src/dashboard/registry.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'botmux-reg-cache-'));
  mkdirSync(dir, { recursive: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

function makeDescriptor(
  larkAppId: string,
  overrides: Partial<DaemonInfo> = {},
): DaemonInfo {
  return {
    larkAppId,
    botName: larkAppId,
    cliId: 'codex',
    botIndex: 0,
    ipcPort: 7890,
    pid: 1001,
    startedAt: 1_000,
    bootInstanceId: `boot-${larkAppId}-1`,
    lastHeartbeat: Date.now(),
    ...overrides,
  };
}

function writeDescriptor(filename: string, data: DaemonInfo | string): string {
  const fullPath = join(dir, filename);
  writeFileSync(fullPath, typeof data === 'string' ? data : JSON.stringify(data));
  return fullPath;
}

function forceRefresh(reg: DaemonRegistry): void {
  (reg as unknown as { refresh(): void }).refresh();
}

describe('DaemonRegistry stat fingerprint cache', () => {
  it('reuses parsed descriptors across repeated refreshes when files are unchanged', async () => {
    writeDescriptor('appA.json', makeDescriptor('appA', { ipcPort: 7891, botmuxVersion: '3.20.0' }));
    writeDescriptor('appB.json', makeDescriptor('appB', { ipcPort: 7892, botIndex: 1 }));

    const statCalls: string[] = [];
    const readCalls: string[] = [];
    const reg = new DaemonRegistry(dir, {
      refreshIntervalMs: 0,
      watchDebounceMs: 60_000,
      io: {
        statSync: (p) => {
          statCalls.push(p);
          return statSync(p, { bigint: true });
        },
        readFileSync: (p, enc) => {
          readCalls.push(p);
          return readFileSync(p, enc);
        },
      },
    });

    await reg.start();
    try {
      expect(readCalls).toHaveLength(2);
      expect(statCalls).toHaveLength(2);
      const firstRef = reg.getByAppId('appA');
      expect(firstRef?.ipcPort).toBe(7891);

      // Repeated refreshes with unchanged descriptors only stat; zero disk reads.
      forceRefresh(reg);
      forceRefresh(reg);
      forceRefresh(reg);

      expect(readCalls).toHaveLength(2);
      expect(statCalls).toHaveLength(8);
      expect(reg.getByAppId('appA')).toBe(firstRef);
      expect(reg.list().map(d => d.larkAppId).sort()).toEqual(['appA', 'appB']);
    } finally {
      reg.stop();
    }
  });

  it('invalidates only the modified descriptor on in-place overwrite (mtime/size) or atomic rename (ino)', async () => {
    const pathA = writeDescriptor('appA.json', makeDescriptor('appA', { ipcPort: 7891, botName: 'Alpha' }));
    writeDescriptor('appB.json', makeDescriptor('appB', { ipcPort: 7892, botName: 'Beta', botIndex: 1 }));

    const readCounts = new Map<string, number>();
    const reg = new DaemonRegistry(dir, {
      refreshIntervalMs: 0,
      watchDebounceMs: 60_000,
      io: {
        readFileSync: (p, enc) => {
          readCounts.set(p, (readCounts.get(p) ?? 0) + 1);
          return readFileSync(p, enc);
        },
      },
    });

    await reg.start();
    try {
      expect(readCounts.get(pathA)).toBe(1);
      const pathB = join(dir, 'appB.json');
      expect(readCounts.get(pathB)).toBe(1);

      // 1. In-place overwrite changing size & mtime on appA.json only.
      writeDescriptor('appA.json', makeDescriptor('appA', {
        ipcPort: 7991,
        botName: 'Alpha-Renamed-Longer',
      }));
      const bumpedTime = new Date(Date.now() + 5_000);
      utimesSync(pathA, bumpedTime, bumpedTime);
      forceRefresh(reg);

      expect(readCounts.get(pathA)).toBe(2);
      expect(readCounts.get(pathB)).toBe(1); // unchanged sibling stays cached
      expect(reg.getByAppId('appA')?.ipcPort).toBe(7991);
      expect(reg.getByAppId('appA')?.botName).toBe('Alpha-Renamed-Longer');

      // 2. Atomic replacement (temp file + rename => new inode) on appA.json.
      const tmpPath = join(dir, 'appA.json.tmp');
      writeFileSync(tmpPath, JSON.stringify(makeDescriptor('appA', {
        ipcPort: 8091,
        botName: 'Alpha-Atomic',
      })));
      renameSync(tmpPath, pathA);
      forceRefresh(reg);

      expect(readCounts.get(pathA)).toBe(3);
      expect(readCounts.get(pathB)).toBe(1);
      expect(reg.getByAppId('appA')?.ipcPort).toBe(8091);
      expect(reg.getByAppId('appA')?.botName).toBe('Alpha-Atomic');
    } finally {
      reg.stop();
    }
  });

  it('evicts cached entries on file deletion, corrupted JSON, and permission/unreadable changes', async () => {
    const pathA = writeDescriptor('appA.json', makeDescriptor('appA', { ipcPort: 7891 }));
    const pathB = writeDescriptor('appB.json', makeDescriptor('appB', { ipcPort: 7892, botIndex: 1 }));

    const readCounts = new Map<string, number>();
    let blockReadB = false;
    let fakeModeB = 0o600;
    let fakeCtimeB = 1000n;

    const reg = new DaemonRegistry(dir, {
      refreshIntervalMs: 0,
      watchDebounceMs: 60_000,
      io: {
        statSync: (p): DescriptorFileStat => {
          const st = statSync(p, { bigint: true });
          if (p === pathB) {
            return {
              dev: st.dev,
              ino: st.ino,
              size: st.size,
              mtimeMs: st.mtimeMs,
              ctimeMs: fakeCtimeB,
              mtimeNs: st.mtimeNs,
              ctimeNs: fakeCtimeB * 1_000_000n,
              mode: BigInt(fakeModeB),
              isFile: () => st.isFile(),
            };
          }
          return st;
        },
        readFileSync: (p, enc) => {
          readCounts.set(p, (readCounts.get(p) ?? 0) + 1);
          if (p === pathB && blockReadB) {
            const err = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
            err.code = 'EACCES';
            throw err;
          }
          return readFileSync(p, enc);
        },
      },
    });

    await reg.start();
    try {
      expect(reg.list().map(d => d.larkAppId).sort()).toEqual(['appA', 'appB']);

      // 1. Delete appA.json -> evicted from items and cache.
      unlinkSync(pathA);
      forceRefresh(reg);
      expect(reg.getByAppId('appA')).toBeUndefined();
      expect(reg.list().map(d => d.larkAppId)).toEqual(['appB']);

      // Re-creating appA.json must read fresh.
      writeDescriptor('appA.json', makeDescriptor('appA', { ipcPort: 7901 }));
      forceRefresh(reg);
      expect(reg.getByAppId('appA')?.ipcPort).toBe(7901);
      expect(readCounts.get(pathA)).toBe(2);

      // 2. Corrupt appA.json -> evicted instead of serving stale cached daemon.
      writeDescriptor('appA.json', '{corrupted json');
      forceRefresh(reg);
      expect(reg.getByAppId('appA')).toBeUndefined();

      // Corrupt with valid JSON of invalid shape (null / missing larkAppId) -> also evicted.
      writeDescriptor('appA.json', 'null');
      forceRefresh(reg);
      expect(reg.getByAppId('appA')).toBeUndefined();

      // Recover appA.json with valid descriptor.
      writeDescriptor('appA.json', makeDescriptor('appA', { ipcPort: 7902 }));
      forceRefresh(reg);
      expect(reg.getByAppId('appA')?.ipcPort).toBe(7902);

      // 3. Permission change on appB.json (mode/ctime change + EACCES) -> evicted, never serves stale cache.
      blockReadB = true;
      fakeModeB = 0o000;
      fakeCtimeB = 2000n;
      forceRefresh(reg);
      expect(reg.getByAppId('appB')).toBeUndefined();

      // Subsequent refresh while still unreadable stays evicted and does not resurrect stale entry.
      forceRefresh(reg);
      expect(reg.getByAppId('appB')).toBeUndefined();

      // Restoring permissions allows fresh read and recovery.
      blockReadB = false;
      fakeModeB = 0o600;
      fakeCtimeB = 3000n;
      forceRefresh(reg);
      expect(reg.getByAppId('appB')?.ipcPort).toBe(7892);
    } finally {
      reg.stop();
    }
  });

  it('evicts cached descriptor on real chmod 0o000 when running as non-root', async () => {
    if (typeof process.getuid === 'function' && process.getuid() === 0) return;
    const pathA = writeDescriptor('appA.json', makeDescriptor('appA', { ipcPort: 7891 }));
    const reg = new DaemonRegistry(dir, { refreshIntervalMs: 0, watchDebounceMs: 60_000 });
    await reg.start();
    try {
      expect(reg.getByAppId('appA')?.ipcPort).toBe(7891);
      chmodSync(pathA, 0o000);
      forceRefresh(reg);
      expect(reg.getByAppId('appA')).toBeUndefined();
    } finally {
      try { chmodSync(pathA, 0o600); } catch { /* ignore */ }
      reg.stop();
    }
  });
});

describe('DaemonRegistry shared roster signature & digest precomputation', () => {
  it('computes signature/digest once per changed roster and reuses it across listeners, trackRosterFrames, and heartbeat-only refreshes', async () => {
    let now = 10_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    const pathA = writeDescriptor('appA.json', makeDescriptor('appA', {
      botName: 'Alpha',
      pid: 100,
      startedAt: 1_000,
      bootInstanceId: 'boot-1',
      lastHeartbeat: now,
    }));

    const hashInputs: string[] = [];
    const customHash = (input: string): string => {
      hashInputs.push(input);
      // Use real sha256 output with a distinct deterministic checkable count.
      return createHash('sha256').update(input).digest('hex').slice(0, 16);
    };

    const reg = new DaemonRegistry(dir, {
      refreshIntervalMs: 0,
      watchDebounceMs: 60_000,
      io: { hash: customHash },
    });

    await reg.start();
    try {
      expect(hashInputs).toHaveLength(1);

      const initialSnapshot = reg.list();
      const expectedSig = botsRosterSignature([{ ...initialSnapshot[0]! }]);
      const expectedDigest = botsRosterDigest([{ ...initialSnapshot[0]! }]);

      // Spy on property getters of the cached DaemonInfo to prove botsRosterSignature,
      // botsRosterDigest, and trackRosterFrames reuse the precomputed summary instead
      // of re-serializing fields on every listener call.
      let botNameReads = 0;
      let bootIdReads = 0;
      const itemA = initialSnapshot[0]!;
      const rawBotName = itemA.botName;
      const rawBootId = itemA.bootInstanceId;
      Object.defineProperty(itemA, 'botName', {
        configurable: true,
        enumerable: true,
        get() { botNameReads += 1; return rawBotName; },
      });
      Object.defineProperty(itemA, 'bootInstanceId', {
        configurable: true,
        enumerable: true,
        get() { bootIdReads += 1; return rawBootId; },
      });

      const tracker1 = trackRosterFrames(initialSnapshot);
      const tracker2 = trackRosterFrames(reg.list());
      expect(tracker1.connect).toEqual({ event: 'bots.roster', body: { digest: expectedDigest, phase: 'connect' } });
      expect(tracker2.connect).toEqual(tracker1.connect);
      expect(botsRosterSignature(initialSnapshot)).toBe(expectedSig);
      expect(botsRosterDigest(initialSnapshot)).toBe(expectedDigest);
      expect(botNameReads).toBe(0);
      expect(bootIdReads).toBe(0);
      expect(hashInputs).toHaveLength(1);

      // Register multiple listeners (simulating groupsRosterSignature + multiple /events SSE clients).
      const observedFrames: Array<unknown> = [];
      const observedSigs: string[] = [];
      const observedDigests: string[] = [];
      reg.on((online) => { observedSigs.push(botsRosterSignature(online)); });
      reg.on((online) => { observedDigests.push(botsRosterDigest(online)); });
      reg.on((online) => { observedFrames.push(tracker1.next(online)); });
      reg.on((online) => { observedFrames.push(tracker2.next(online)); });

      // Refresh with zero disk changes -> zero new hashes, zero field re-serialization in listeners.
      forceRefresh(reg);
      expect(hashInputs).toHaveLength(1);
      expect(botNameReads).toBe(0);
      expect(bootIdReads).toBe(0);
      expect(observedSigs).toEqual([expectedSig]);
      expect(observedDigests).toEqual([expectedDigest]);
      expect(observedFrames).toEqual([null, null]);

      // Heartbeat-only rewrite (disk changed, lastHeartbeat changed, roster & generation identical)
      // -> re-reads file, but MUST NOT recompute SHA-256 digest!
      now += 30_000;
      writeDescriptor('appA.json', makeDescriptor('appA', {
        botName: 'Alpha',
        pid: 100,
        startedAt: 1_000,
        bootInstanceId: 'boot-1',
        lastHeartbeat: now,
      }));
      const bumped = new Date(Date.now() + 10_000);
      utimesSync(pathA, bumped, bumped);
      forceRefresh(reg);

      expect(hashInputs).toHaveLength(1);
      expect(observedDigests.at(-1)).toBe(expectedDigest);
      expect(observedFrames.slice(-2)).toEqual([null, null]);

      // Generation change (daemon restarted under same signature) -> recomputes ONCE and notifies all trackers.
      now += 5_000;
      const restartedDesc = makeDescriptor('appA', {
        botName: 'Alpha',
        pid: 200,
        startedAt: 5_000,
        bootInstanceId: 'boot-2',
        lastHeartbeat: now,
      });
      writeDescriptor('appA.json', restartedDesc);
      forceRefresh(reg);

      const expectedRestartedDigest = botsRosterDigest([restartedDesc]);
      expect(expectedRestartedDigest).not.toBe(expectedDigest);
      expect(hashInputs).toHaveLength(2);
      expect(observedSigs.at(-1)).toBe(expectedSig);
      expect(observedDigests.at(-1)).toBe(expectedRestartedDigest);
      expect(observedFrames.slice(-2)).toEqual([
        { event: 'bots.roster', body: { digest: expectedRestartedDigest, phase: 'live' } },
        { event: 'bots.roster', body: { digest: expectedRestartedDigest, phase: 'live' } },
      ]);

      // Roster change (second bot added) -> recomputes ONCE and emits bots.changed to all trackers.
      const botB = makeDescriptor('appB', {
        botName: 'Beta',
        botIndex: 1,
        pid: 300,
        startedAt: 6_000,
        bootInstanceId: 'boot-b-1',
        lastHeartbeat: now,
      });
      writeDescriptor('appB.json', botB);
      forceRefresh(reg);

      const expectedGrownSig = botsRosterSignature([restartedDesc, botB]);
      const expectedGrownDigest = botsRosterDigest([restartedDesc, botB]);
      expect(hashInputs).toHaveLength(3);
      expect(observedSigs.at(-1)).toBe(expectedGrownSig);
      expect(observedDigests.at(-1)).toBe(expectedGrownDigest);
      expect(observedFrames.slice(-2)).toEqual([
        { event: 'bots.changed', body: { signature: expectedGrownSig, digest: expectedGrownDigest } },
        { event: 'bots.changed', body: { signature: expectedGrownSig, digest: expectedGrownDigest } },
      ]);
    } finally {
      reg.stop();
    }
  });

  it('recomputes when a daemon expires past heartbeat staleness or when a caller mutates the returned array', async () => {
    let now = 10_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    const descA = makeDescriptor('appA', { lastHeartbeat: now });
    writeDescriptor('appA.json', descA);

    let hashCount = 0;
    const reg = new DaemonRegistry(dir, {
      refreshIntervalMs: 0,
      watchDebounceMs: 60_000,
      io: {
        hash: (input) => {
          hashCount += 1;
          return createHash('sha256').update(input).digest('hex').slice(0, 16);
        },
      },
    });

    await reg.start();
    try {
      expect(hashCount).toBe(1);
      const snapshot = reg.list();
      const digestBefore = botsRosterDigest(snapshot);
      expect(digestBefore).toBe(botsRosterDigest([descA]));

      // Mutating a returned snapshot array must bypass the snapshot cache and reflect the mutation.
      const extra = makeDescriptor('appExtra', { botIndex: 2, lastHeartbeat: now });
      snapshot.push(extra);
      expect(botsRosterSignature(snapshot)).toBe(botsRosterSignature([descA, extra]));
      expect(botsRosterDigest(snapshot)).toBe(botsRosterDigest([descA, extra]));

      // Advancing time past staleness (90s) updates digest even before the next refresh(),
      // and subsequent list() calls reuse the empty-roster summary.
      now += 95_000;
      const expiredList = reg.list();
      expect(expiredList).toEqual([]);
      expect(hashCount).toBe(2);
      expect(botsRosterDigest(expiredList)).toBe(botsRosterDigest([]));
      expect(botsRosterDigest(reg.list())).toBe(botsRosterDigest([]));
      expect(hashCount).toBe(2);
    } finally {
      reg.stop();
    }
  });
});
