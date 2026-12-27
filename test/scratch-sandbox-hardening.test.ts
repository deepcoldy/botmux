import { describe, expect, it } from 'vitest';
import {
  assertNoSymlinkEscapeInMerged,
  assertSafeSessionId,
  assertSafeSlotDir,
  assertSafeSlotRoot,
  attachScratchSession,
  buildOverlayMountOptions,
  escapeOverlayOptionPath,
  MergedSymlinkEscapeError,
  MOUNT_CMD_TIMEOUT_MS,
  mountOverlay,
  mountSlot,
  prepareScratchSandboxDetailed,
  readScratchMeta,
  rollbackFailedPrepare,
  safeEnsureDirInMerged,
  safeWriteFileInMerged,
  scratchHostView,
  scratchLayout,
  teardownScratchSession,
  unmountAny,
  validateScratchMeta,
} from '../src/adapters/backend/scratch-sandbox.js';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SpawnSyncReturns } from 'node:child_process';

function withTempDir<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function fakeSpawnResult(status: number, stderr = ''): SpawnSyncReturns<Buffer> {
  return {
    pid: 0,
    output: [null, Buffer.alloc(0), Buffer.from(stderr)],
    stdout: Buffer.alloc(0),
    stderr: Buffer.from(stderr),
    status,
    signal: null,
  };
}

describe('merged tree symlink-escape defense', () => {
  it('allows clean existing paths and non-existent tails by default', () => {
    withTempDir('sbx-merged-ok-', root => {
      const merged = join(root, 'merged');
      mkdirSync(join(merged, 'home', 'user'), { recursive: true });
      writeFileSync(join(merged, 'home', 'user', 'config.json'), '{}');

      expect(assertNoSymlinkEscapeInMerged(merged, '/home/user/config.json'))
        .toBe(join(merged, 'home', 'user', 'config.json'));
      expect(assertNoSymlinkEscapeInMerged(merged, '/home/user/missing/deep/file.txt'))
        .toBe(join(merged, 'home', 'user', 'missing', 'deep', 'file.txt'));
      expect(assertNoSymlinkEscapeInMerged(merged, '/')).toBe(merged);
      expect(() =>
        assertNoSymlinkEscapeInMerged(merged, '/home/user/missing', { allowMissingTail: false }),
      ).toThrow(MergedSymlinkEscapeError);
    });
  });

  it('rejects intermediate, leaf, internal, dangling, and root symlinks as well as traversal', () => {
    withTempDir('sbx-merged-sym-', root => {
      const merged = join(root, 'merged');
      const hostOutside = join(root, 'host-secret');
      mkdirSync(join(merged, 'dir'), { recursive: true });
      mkdirSync(hostOutside, { recursive: true });
      writeFileSync(join(hostOutside, 'token'), 'secret');
      writeFileSync(join(merged, 'regular-file'), 'data');

      // External intermediate symlink
      symlinkSync(hostOutside, join(merged, 'dir', 'escape-dir'));
      // External leaf symlink
      symlinkSync(join(hostOutside, 'token'), join(merged, 'dir', 'escape-file'));
      // Internal symlink (even pointing inside merged is rejected fail-closed)
      symlinkSync(join(merged, 'dir'), join(merged, 'internal-link'));
      // Dangling symlink
      symlinkSync(join(hostOutside, 'not-yet-created'), join(merged, 'dir', 'dangling'));
      // Symlinked mergedRoot itself
      const mergedLink = join(root, 'merged-link');
      symlinkSync(merged, mergedLink);

      expect(() => assertNoSymlinkEscapeInMerged(merged, '/dir/escape-dir/token')).toThrow(MergedSymlinkEscapeError);
      expect(() => assertNoSymlinkEscapeInMerged(merged, '/dir/escape-dir/new-file')).toThrow(MergedSymlinkEscapeError);
      expect(() => assertNoSymlinkEscapeInMerged(merged, '/dir/escape-file')).toThrow(MergedSymlinkEscapeError);
      expect(() => assertNoSymlinkEscapeInMerged(merged, '/internal-link/file')).toThrow(MergedSymlinkEscapeError);
      expect(() => assertNoSymlinkEscapeInMerged(merged, '/dir/dangling')).toThrow(MergedSymlinkEscapeError);
      expect(() => assertNoSymlinkEscapeInMerged(mergedLink, '/dir')).toThrow(MergedSymlinkEscapeError);

      // Traversal / NUL / relative / through-regular-file
      expect(() => assertNoSymlinkEscapeInMerged(merged, '/dir/../../host-secret/token')).toThrow(MergedSymlinkEscapeError);
      expect(() => assertNoSymlinkEscapeInMerged(merged, '/dir/../dir')).toThrow(MergedSymlinkEscapeError);
      expect(() => assertNoSymlinkEscapeInMerged(merged, '/dir\0bad')).toThrow(MergedSymlinkEscapeError);
      expect(() => assertNoSymlinkEscapeInMerged(merged, 'relative/path')).toThrow(MergedSymlinkEscapeError);
      expect(() => assertNoSymlinkEscapeInMerged(merged, '/regular-file/child')).toThrow(MergedSymlinkEscapeError);
    });
  });

  it('safeWriteFileInMerged creates clean files (0600) and never truncates or creates through symlinks', () => {
    withTempDir('sbx-merged-write-', root => {
      const merged = join(root, 'merged');
      const hostVictimDir = join(root, 'host-victim');
      mkdirSync(join(merged, 'work'), { recursive: true });
      mkdirSync(hostVictimDir, { recursive: true });
      const victimFile = join(hostVictimDir, 'precious.txt');
      writeFileSync(victimFile, 'DO-NOT-TRUNCATE');

      // Legitimate copy-up write inside merged
      const created = safeWriteFileInMerged(merged, '/work/sub/probe.txt', 'hello');
      expect(readFileSync(created, 'utf8')).toBe('hello');
      expect(statSync(created).mode & 0o777).toBe(0o600);

      // Leaf symlink to existing host file must NEVER truncate host file
      symlinkSync(victimFile, join(merged, 'work', 'leaf-escape'));
      expect(() => safeWriteFileInMerged(merged, '/work/leaf-escape', '')).toThrow(MergedSymlinkEscapeError);
      expect(readFileSync(victimFile, 'utf8')).toBe('DO-NOT-TRUNCATE');

      // Dangling leaf symlink must NEVER create file on host
      const danglingTarget = join(hostVictimDir, 'should-not-exist');
      symlinkSync(danglingTarget, join(merged, 'work', 'dangling-escape'));
      expect(() => safeWriteFileInMerged(merged, '/work/dangling-escape', 'x')).toThrow(MergedSymlinkEscapeError);
      expect(existsSync(danglingTarget)).toBe(false);

      // Intermediate symlink dir must NEVER create subdir/file on host
      symlinkSync(hostVictimDir, join(merged, 'work', 'dir-escape'));
      expect(() => safeWriteFileInMerged(merged, '/work/dir-escape/nested/pwn', 'x')).toThrow(MergedSymlinkEscapeError);
      expect(existsSync(join(hostVictimDir, 'nested'))).toBe(false);
    });
  });

  it('safeEnsureDirInMerged creates real dirs and refuses symlinked ancestors', () => {
    withTempDir('sbx-merged-mkdir-', root => {
      const merged = join(root, 'merged');
      const hostTarget = join(root, 'host-target');
      mkdirSync(merged, { recursive: true });
      mkdirSync(hostTarget, { recursive: true });

      const cleanDir = safeEnsureDirInMerged(merged, '/a/b/c');
      expect(lstatSync(cleanDir).isDirectory()).toBe(true);

      symlinkSync(hostTarget, join(merged, 'mnt-escape'));
      expect(() => safeEnsureDirInMerged(merged, '/mnt-escape/sub')).toThrow(MergedSymlinkEscapeError);
      expect(existsSync(join(hostTarget, 'sub'))).toBe(false);
    });
  });

  it('scratchHostView refuses symlink escapes under mergedHostPath while keeping clean mappings', () => {
    withTempDir('sbx-host-view-', root => {
      const merged = join(root, 'merged');
      const hostOutside = join(root, 'outside');
      mkdirSync(join(merged, 'home', 'u'), { recursive: true });
      mkdirSync(hostOutside, { recursive: true });
      writeFileSync(join(hostOutside, 'secret'), 'top-secret');

      // Clean mapping under existing merged tree
      expect(scratchHostView(merged, '/home/u/transcript.jsonl'))
        .toBe(join(merged, 'home', 'u', 'transcript.jsonl'));

      // Intermediate symlink planted inside merged
      symlinkSync(hostOutside, join(merged, 'home', 'u', '.codex'));
      expect(() => scratchHostView(merged, '/home/u/.codex/secret')).toThrow(MergedSymlinkEscapeError);

      // Leaf symlink planted inside merged
      symlinkSync(join(hostOutside, 'secret'), join(merged, 'home', 'u', 'leak.jsonl'));
      expect(() => scratchHostView(merged, '/home/u/leak.jsonl')).toThrow(MergedSymlinkEscapeError);
    });
  });
});

describe('sessionId, meta boundary, and VARTMP_ROOT/slot safety', () => {
  it('assertSafeSessionId accepts safe single segments and rejects traversal/delimiters/NUL', () => {
    for (const ok of ['sid-1', 'session_01', 'abc.def-1_2', 'A0']) {
      expect(assertSafeSessionId(ok)).toBe(ok);
    }
    for (const bad of ['', '.', '..', '../escape', 'a/b', 'a\\b', 'a,b', 'a:b', 'a\0b', 'a\nb', 'has space']) {
      expect(() => assertSafeSessionId(bad), JSON.stringify(bad)).toThrow(/unsafe scratch sessionId/i);
    }
  });

  it('scratchLayout, prepareScratchSandboxDetailed, attachScratchSession, and teardownScratchSession enforce sessionId validation', () => {
    withTempDir('sbx-sid-guard-', root => {
      const dataDir = join(root, 'data');
      const siblingVictim = join(root, 'victim');
      mkdirSync(join(dataDir, 'sandboxes'), { recursive: true });
      mkdirSync(siblingVictim, { recursive: true });
      writeFileSync(join(siblingVictim, 'keep'), 'alive');

      expect(scratchLayout('valid-sid_1.0', dataDir, 'disk').sessionRoot)
        .toBe(join(dataDir, 'sandboxes', 'valid-sid_1.0'));
      for (const bad of ['..', '.', '', '../victim', 'a/b', 'a,b', 'a:b', 'a\0b']) {
        expect(() => scratchLayout(bad, dataDir, 'disk')).toThrow();
        expect(() => scratchLayout(bad, dataDir, 'tmpfs')).toThrow();
        const prep = prepareScratchSandboxDetailed({
          sessionId: bad,
          dataDir,
          storage: 'disk',
          chdir: root,
          home: root,
          cliBin: '/bin/true',
          cliArgs: [],
        });
        expect(prep.ok).toBe(false);
        if (!prep.ok) expect(prep.failure.reason).toBe('mac-unsafe-session-id');
        expect(attachScratchSession({ sessionId: bad, dataDir })).toBeNull();
        expect(() => teardownScratchSession(bad, dataDir)).not.toThrow();
      }
      expect(readFileSync(join(siblingVictim, 'keep'), 'utf8')).toBe('alive');
    });
  });

  it.skipIf(process.platform !== 'linux')('prepare refuses a symlinked sessionRoot before writing into the target', () => {
    withTempDir('sbx-symroot-', root => {
      const dataDir = join(root, 'data');
      const victim = join(root, 'victim');
      const work = join(root, 'work');
      mkdirSync(join(dataDir, 'sandboxes'), { recursive: true });
      mkdirSync(victim, { recursive: true });
      mkdirSync(work, { recursive: true });
      const sid = 'symroot-sid';
      symlinkSync(victim, join(dataDir, 'sandboxes', sid));

      const prep = prepareScratchSandboxDetailed({
        sessionId: sid,
        dataDir,
        storage: 'disk',
        chdir: work,
        home: work,
        cliBin: '/bin/true',
        cliArgs: [],
      });
      expect(prep.ok).toBe(false);
      if (!prep.ok) expect(prep.failure.reason).toBe('state-write-failed');
      // Nothing was created through the link (and therefore nothing mounted
      // that teardown would refuse to remove).
      expect(existsSync(join(victim, 'root'))).toBe(false);
      expect(existsSync(join(victim, 'outbox'))).toBe(false);
    });
  });

  it('validateScratchMeta rejects tampered merged or slot paths outside expected session boundaries', () => {
    withTempDir('sbx-meta-guard-', root => {
      const dataDir = join(root, 'data');
      const slotRoot = join(root, 'slots');
      const sessionId = 'sid-safe';
      const sessionRoot = join(dataDir, 'sandboxes', sessionId);
      const validMerged = join(sessionRoot, 'root');
      const validSlot = join(slotRoot, sessionId);

      const okDisk = validateScratchMeta(
        { v: 1, sid: sessionId, storage: 'disk', merged: validMerged },
        { sessionRoot, sessionId, slotRoot },
      );
      expect(okDisk?.merged).toBe(validMerged);

      const okTmpfs = validateScratchMeta(
        { v: 1, sid: sessionId, storage: 'tmpfs', merged: validMerged, slot: validSlot },
        { sessionRoot, sessionId, slotRoot },
      );
      expect(okTmpfs?.slot).toBe(validSlot);

      // Tampered merged pointing to host root or sibling
      expect(validateScratchMeta(
        { v: 1, sid: sessionId, storage: 'disk', merged: '/' },
        { sessionRoot, sessionId, slotRoot },
      )).toBeNull();
      expect(validateScratchMeta(
        { v: 1, sid: sessionId, storage: 'disk', merged: join(root, 'victim') },
        { sessionRoot, sessionId, slotRoot },
      )).toBeNull();

      // Tampered slot pointing outside slotRoot or to another session
      expect(validateScratchMeta(
        { v: 1, sid: sessionId, storage: 'tmpfs', merged: validMerged, slot: '/etc' },
        { sessionRoot, sessionId, slotRoot },
      )).toBeNull();
      expect(validateScratchMeta(
        { v: 1, sid: sessionId, storage: 'tmpfs', merged: validMerged, slot: join(slotRoot, 'other-sid') },
        { sessionRoot, sessionId, slotRoot },
      )).toBeNull();
      expect(validateScratchMeta(
        { v: 1, sid: sessionId, storage: 'tmpfs', merged: validMerged, slot: join(slotRoot, '..', 'victim') },
        { sessionRoot, sessionId, slotRoot },
      )).toBeNull();

      // Mismatched sid or bad version/storage
      expect(validateScratchMeta(
        { v: 1, sid: 'other-sid', storage: 'disk', merged: validMerged },
        { sessionRoot, sessionId, slotRoot },
      )).toBeNull();
      expect(validateScratchMeta(
        { v: 2, sid: sessionId, storage: 'disk', merged: validMerged },
        { sessionRoot, sessionId, slotRoot },
      )).toBeNull();
      expect(validateScratchMeta(
        { v: 1, sid: sessionId, storage: 'nfs', merged: validMerged },
        { sessionRoot, sessionId, slotRoot },
      )).toBeNull();

      // On-disk readScratchMeta rejects symlinked scratch.json, symlinked sessionRoot, and tampered meta
      mkdirSync(validMerged, { recursive: true });
      const realMeta = join(sessionRoot, 'scratch.json');
      writeFileSync(realMeta, JSON.stringify({
        v: 1, sid: sessionId, storage: 'tmpfs', merged: validMerged, slot: validSlot,
      }));
      expect(readScratchMeta(sessionRoot, sessionId, slotRoot)?.slot).toBe(validSlot);

      // Tampered slot on disk
      const victimSlot = join(root, 'victim-slot');
      mkdirSync(victimSlot, { recursive: true });
      writeFileSync(join(victimSlot, 'keep'), 'safe');
      writeFileSync(realMeta, JSON.stringify({
        v: 1, sid: sessionId, storage: 'tmpfs', merged: validMerged, slot: victimSlot,
      }));
      expect(readScratchMeta(sessionRoot, sessionId, slotRoot)).toBeNull();
      teardownScratchSession(sessionId, dataDir, { slotRoot });
      expect(readFileSync(join(victimSlot, 'keep'), 'utf8')).toBe('safe');

      // Symlinked scratch.json (recreate session dir after teardown)
      mkdirSync(validMerged, { recursive: true });
      const outsideMeta = join(root, 'outside-meta.json');
      writeFileSync(outsideMeta, JSON.stringify({
        v: 1, sid: sessionId, storage: 'disk', merged: validMerged,
      }));
      rmSync(realMeta, { force: true });
      symlinkSync(outsideMeta, realMeta);
      expect(readScratchMeta(sessionRoot, sessionId, slotRoot)).toBeNull();

      // Symlinked sessionRoot
      const symSessionRoot = join(dataDir, 'sandboxes', 'sid-symroot');
      symlinkSync(sessionRoot, symSessionRoot);
      expect(readScratchMeta(symSessionRoot, 'sid-symroot', slotRoot)).toBeNull();
    });
  });

  it('assertSafeSlotRoot, assertSafeSlotDir, and mountSlot enforce 0700 creation, non-symlink, uid, and permissions', () => {
    withTempDir('sbx-slot-guard-', root => {
      const slotRoot = join(root, 'vartmp-scratch');
      const slot = join(slotRoot, 'sid-1');

      // Creates slotRoot and slot with 0700 and passes bounded timeout to mount
      const spawnCalls: { cmd: string; args: readonly string[]; timeout: number | undefined }[] = [];
      const res = mountSlot(slot, 64, slotRoot, {
        uid: process.getuid?.() ?? 0,
        isMount: () => false,
        spawn: ((cmd: string, args?: readonly string[], opts?: { timeout?: number }) => {
          spawnCalls.push({ cmd, args: args ?? [], timeout: opts?.timeout });
          return fakeSpawnResult(0);
        }) as typeof import('node:child_process').spawnSync,
      });
      expect(res).toBeNull();
      expect(statSync(slotRoot).mode & 0o777).toBe(0o700);
      expect(statSync(slot).mode & 0o777).toBe(0o700);
      expect(spawnCalls).toHaveLength(1);
      expect(spawnCalls[0]!.cmd).toBe('mount');
      expect(spawnCalls[0]!.timeout).toBe(MOUNT_CMD_TIMEOUT_MS);

      // Foreign uid rejected
      const wrongUid = assertSafeSlotRoot(slotRoot, { create: false, uid: (process.getuid?.() ?? 0) + 1 });
      expect(wrongUid.ok).toBe(false);

      // Group/other writable slotRoot rejected
      chmodSync(slotRoot, 0o777);
      const worldWritable = assertSafeSlotRoot(slotRoot, { create: false });
      expect(worldWritable.ok).toBe(false);
      chmodSync(slotRoot, 0o720);
      expect(assertSafeSlotRoot(slotRoot, { create: false }).ok).toBe(false);
      chmodSync(slotRoot, 0o700);
      expect(assertSafeSlotRoot(slotRoot, { create: false }).ok).toBe(true);

      // Symlinked slotRoot rejected (and mount is NEVER called)
      const realTarget = join(root, 'real-target');
      mkdirSync(realTarget, { recursive: true, mode: 0o700 });
      const symSlotRoot = join(root, 'sym-vartmp');
      symlinkSync(realTarget, symSlotRoot);
      let mountCalled = false;
      const symRootFail = mountSlot(join(symSlotRoot, 'sid-2'), undefined, symSlotRoot, {
        isMount: () => false,
        spawn: (() => { mountCalled = true; return fakeSpawnResult(0); }) as typeof import('node:child_process').spawnSync,
      });
      expect(symRootFail?.reason).toBe('tmpfs-mount-failed');
      expect(mountCalled).toBe(false);

      // Symlinked slot inside clean slotRoot rejected
      const symSlot = join(slotRoot, 'sid-sym');
      symlinkSync(realTarget, symSlot);
      expect(assertSafeSlotDir(slotRoot, symSlot, { create: false }).ok).toBe(false);
      const symSlotFail = mountSlot(symSlot, undefined, slotRoot, {
        isMount: () => false,
        spawn: (() => { mountCalled = true; return fakeSpawnResult(0); }) as typeof import('node:child_process').spawnSync,
      });
      expect(symSlotFail?.reason).toBe('tmpfs-mount-failed');
      expect(mountCalled).toBe(false);

      // Traversal slot outside slotRoot rejected
      expect(assertSafeSlotDir(slotRoot, join(root, 'outside-slot'), { create: false }).ok).toBe(false);
    });
  });
});

describe('mountOverlay option injection defense & bounded timeouts', () => {
  it('escapeOverlayOptionPath escapes \\, ,, : and rejects NUL/newlines/control chars', () => {
    expect(escapeOverlayOptionPath('/')).toBe('/');
    expect(escapeOverlayOptionPath('/data/normal-path_1')).toBe('/data/normal-path_1');
    expect(escapeOverlayOptionPath('/data/a,b:c\\d')).toBe('/data/a\\,b\\:c\\\\d');
    expect(escapeOverlayOptionPath('/tmp/evil,upperdir=/etc,workdir=/tmp'))
      .toBe('/tmp/evil\\,upperdir=/etc\\,workdir=/tmp');
    expect(escapeOverlayOptionPath('/tmp/a:/etc')).toBe('/tmp/a\\:/etc');
    expect(escapeOverlayOptionPath('/tmp/a\\,b')).toBe('/tmp/a\\\\\\,b');

    for (const bad of ['', '/tmp/a\0b', '/tmp/a\nb', '/tmp/a\rb', '/tmp/a\x01b', '/tmp/a\x7fb']) {
      expect(() => escapeOverlayOptionPath(bad), JSON.stringify(bad)).toThrow();
    }
  });

  it('buildOverlayMountOptions and mountOverlay neutralize injection and enforce timeouts', () => {
    const optsStr = buildOverlayMountOptions({
      lower: '/mnt/a,b:c\\d',
      upper: '/var/upper,x',
      work: '/var/work:y',
    });
    expect(optsStr).toBe('lowerdir=/mnt/a\\,b\\:c\\\\d,upperdir=/var/upper\\,x,workdir=/var/work\\:y');

    const calls: { cmd: string; args: readonly string[]; timeout: number | undefined }[] = [];
    const ok = mountOverlay(
      {
        lower: '/mnt/a,upperdir=/etc',
        upper: '/tmp/u',
        work: '/tmp/w',
        merged: '/tmp/m',
        allowFuseFallback: true,
      },
      {
        uid: 0,
        forceFuse: false,
        mkdir: () => {},
        spawn: ((cmd: string, args?: readonly string[], opts?: { timeout?: number }) => {
          calls.push({ cmd, args: args ?? [], timeout: opts?.timeout });
          // Kernel fails -> must fall back to fuse-overlayfs with escaped opts + timeout
          return cmd === 'mount' ? fakeSpawnResult(1, 'overlapping') : fakeSpawnResult(0);
        }) as typeof import('node:child_process').spawnSync,
      },
    );
    expect(ok).toBeNull();
    expect(calls).toHaveLength(2);
    expect(calls[0]!.cmd).toBe('mount');
    expect(calls[0]!.args).toContain('lowerdir=/mnt/a\\,upperdir=/etc,upperdir=/tmp/u,workdir=/tmp/w');
    expect(calls[0]!.timeout).toBe(MOUNT_CMD_TIMEOUT_MS);
    expect(calls[1]!.cmd).toBe('fuse-overlayfs');
    expect(calls[1]!.args).toContain('lowerdir=/mnt/a\\,upperdir=/etc,upperdir=/tmp/u,workdir=/tmp/w');
    expect(calls[1]!.timeout).toBe(MOUNT_CMD_TIMEOUT_MS);

    // Control characters in submount path must fail BEFORE spawning mount / fuse-overlayfs
    let spawnedOnBad = false;
    const rejected = mountOverlay(
      {
        lower: '/mnt/bad\nline',
        upper: '/tmp/u',
        work: '/tmp/w',
        merged: '/tmp/m',
        allowFuseFallback: true,
      },
      {
        uid: 0,
        mkdir: () => {},
        spawn: (() => { spawnedOnBad = true; return fakeSpawnResult(0); }) as typeof import('node:child_process').spawnSync,
      },
    );
    expect(rejected).not.toBeNull();
    expect(spawnedOnBad).toBe(false);
  });
});

describe('rollbackFailedPrepare lifecycle protection & unmountAny FUSE3 fallback', () => {
  it('fresh session rollback unmounts new mounts in reverse, unmounts+removes slot, and removes sessionRoot', () => {
    withTempDir('sbx-rollback-fresh-', root => {
      const sessionRoot = join(root, 'session');
      const slot = join(root, 'slot');
      const preparingRecord = join(sessionRoot, 'preparing');
      mkdirSync(sessionRoot, { recursive: true });
      mkdirSync(slot, { recursive: true });
      writeFileSync(preparingRecord, '{}');

      const events: string[] = [];
      rollbackFailedPrepare({
        existing: false,
        storage: 'tmpfs',
        sessionRoot,
        preparingRecord,
        rolledBack: ['/m/main', '/m/sub1', '/m/sub1-bind'],
        slot,
        ops: {
          unmount: p => events.push(`unmount:${p}`),
          isMount: p => p === slot,
          removeTree: p => events.push(`rmTree:${p}`),
          removeFile: p => events.push(`rmFile:${p}`),
        },
      });

      expect(events).toEqual([
        'unmount:/m/sub1-bind',
        'unmount:/m/sub1',
        'unmount:/m/main',
        `unmount:${slot}`,
        `rmTree:${slot}`,
        `rmTree:${sessionRoot}`,
      ]);
    });
  });

  it('fresh session rollback still removes unmounted slot dir (e.g. mountSlot failure) and skips symlinked slot', () => {
    withTempDir('sbx-rollback-slot-', root => {
      const sessionRoot = join(root, 'session');
      const slot = join(root, 'slot-unmounted');
      const realTarget = join(root, 'real');
      const symSlot = join(root, 'slot-sym');
      mkdirSync(sessionRoot, { recursive: true });
      mkdirSync(slot, { recursive: true });
      mkdirSync(realTarget, { recursive: true });
      symlinkSync(realTarget, symSlot);

      const events1: string[] = [];
      rollbackFailedPrepare({
        existing: false,
        storage: 'tmpfs',
        sessionRoot,
        preparingRecord: join(sessionRoot, 'preparing'),
        rolledBack: [],
        slot,
        ops: {
          unmount: p => events1.push(`unmount:${p}`),
          isMount: () => false,
          removeTree: p => events1.push(`rmTree:${p}`),
        },
      });
      expect(events1).toEqual([`rmTree:${slot}`, `rmTree:${sessionRoot}`]);

      const events2: string[] = [];
      rollbackFailedPrepare({
        existing: false,
        storage: 'tmpfs',
        sessionRoot,
        preparingRecord: join(sessionRoot, 'preparing'),
        rolledBack: [],
        slot: symSlot,
        ops: {
          unmount: p => events2.push(`unmount:${p}`),
          isMount: () => true,
          removeTree: p => events2.push(`rmTree:${p}`),
        },
      });
      expect(events2).toEqual([`rmTree:${sessionRoot}`]);
    });
  });

  it('existing session rollback (compactLaunch exception / resume fail) preserves upper, scratch.json, outbox, and slot', () => {
    withTempDir('sbx-rollback-existing-', root => {
      const sessionRoot = join(root, 'session');
      const slot = join(root, 'slot');
      const upper = join(sessionRoot, 'upper');
      const outbox = join(sessionRoot, 'outbox');
      const meta = join(sessionRoot, 'scratch.json');
      const preparingRecord = join(sessionRoot, 'preparing');
      mkdirSync(upper, { recursive: true });
      mkdirSync(outbox, { recursive: true });
      mkdirSync(slot, { recursive: true });
      writeFileSync(join(upper, 'work.txt'), 'precious-cow-state');
      writeFileSync(meta, '{"v":1}');
      writeFileSync(join(outbox, 'msg'), 'queued');
      writeFileSync(preparingRecord, '{"pid":1,"start":"1"}');

      const events: string[] = [];
      rollbackFailedPrepare({
        existing: true,
        storage: 'tmpfs',
        sessionRoot,
        preparingRecord,
        rolledBack: ['/m/main', '/m/sub'],
        slot,
        ops: {
          unmount: p => events.push(`unmount:${p}`),
          isMount: () => true,
          removeTree: p => events.push(`rmTree:${p}`),
        },
      });

      // Only the newly created mounts in rolledBack are unmounted; slot & sessionRoot are untouched.
      expect(events).toEqual(['unmount:/m/sub', 'unmount:/m/main']);
      expect(existsSync(preparingRecord)).toBe(false);
      expect(readFileSync(join(upper, 'work.txt'), 'utf8')).toBe('precious-cow-state');
      expect(readFileSync(meta, 'utf8')).toBe('{"v":1}');
      expect(readFileSync(join(outbox, 'msg'), 'utf8')).toBe('queued');
      expect(existsSync(slot)).toBe(true);
    });
  });

  it('unmountAny applies bounded timeout and falls back through fusermount3 -u and fusermount3 -uz', () => {
    // Not a mountpoint → zero spawns
    let called = 0;
    unmountAny('/mnt/none', {
      isMount: () => false,
      spawn: (() => { called++; return fakeSpawnResult(0); }) as typeof import('node:child_process').spawnSync,
    });
    expect(called).toBe(0);

    // umount fails → fusermount3 -u succeeds and short-circuits
    const calls1: { cmd: string; args: readonly string[]; timeout: number | undefined }[] = [];
    unmountAny('/mnt/fuse3', {
      isMount: () => true,
      spawn: ((cmd: string, args?: readonly string[], opts?: { timeout?: number }) => {
        calls1.push({ cmd, args: args ?? [], timeout: opts?.timeout });
        return cmd === 'fusermount3' && args?.[0] === '-u' ? fakeSpawnResult(0) : fakeSpawnResult(1);
      }) as typeof import('node:child_process').spawnSync,
    });
    expect(calls1).toEqual([
      { cmd: 'umount', args: ['/mnt/fuse3'], timeout: MOUNT_CMD_TIMEOUT_MS },
      { cmd: 'fusermount3', args: ['-u', '/mnt/fuse3'], timeout: MOUNT_CMD_TIMEOUT_MS },
    ]);

    // All eager + kernel lazy fail → falls back to fusermount3 -uz
    const calls2: { cmd: string; args: readonly string[]; timeout: number | undefined }[] = [];
    unmountAny('/mnt/busy-fuse3', {
      isMount: () => true,
      spawn: ((cmd: string, args?: readonly string[], opts?: { timeout?: number }) => {
        calls2.push({ cmd, args: args ?? [], timeout: opts?.timeout });
        return cmd === 'fusermount3' && args?.[0] === '-uz' ? fakeSpawnResult(0) : fakeSpawnResult(1);
      }) as typeof import('node:child_process').spawnSync,
    });
    expect(calls2).toEqual([
      { cmd: 'umount', args: ['/mnt/busy-fuse3'], timeout: MOUNT_CMD_TIMEOUT_MS },
      { cmd: 'fusermount3', args: ['-u', '/mnt/busy-fuse3'], timeout: MOUNT_CMD_TIMEOUT_MS },
      { cmd: 'fusermount', args: ['-u', '/mnt/busy-fuse3'], timeout: MOUNT_CMD_TIMEOUT_MS },
      { cmd: 'umount', args: ['-l', '/mnt/busy-fuse3'], timeout: MOUNT_CMD_TIMEOUT_MS },
      { cmd: 'fusermount3', args: ['-uz', '/mnt/busy-fuse3'], timeout: MOUNT_CMD_TIMEOUT_MS },
    ]);
  });
});
