import { describe, expect, it } from 'vitest';
import {
  assertNoSymlinkEscapeInMerged,
  assertSafeSessionId,
  assertSafeSlotDir,
  assertSafeSlotRoot,
  attachScratchSession,
  buildOverlayMountOptions,
  escapeOverlayOptionPath,
  inspectScratchMeta,
  MergedSymlinkEscapeError,
  MOUNT_CMD_TIMEOUT_MS,
  mountOverlay,
  mountSlot,
  prepareScratchSandboxDetailed,
  readScratchMeta,
  reconcileScratchMetaReads,
  rollbackFailedPrepare,
  safeEnsureDirInMerged,
  safeWriteFileInMerged,
  scratchHostView,
  scratchLayout,
  shouldPreserveFreshSessionRoot,
  teardownScratchSession,
  unmountAny,
  validateScratchMeta,
} from '../src/adapters/backend/scratch-sandbox.js';
import { probeScratchCapability } from '../src/adapters/backend/scratch-capability.js';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SpawnSyncReturns } from 'node:child_process';
import { lastJsonLine, privateMountNsAvailable, runInPrivateMountNs } from './helpers/private-mount-ns.js';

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

const privateNs = privateMountNsAvailable();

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

  // prepare() checks sandbox dependencies before the symlinked-root write, so on
  // non-root runners without fuse-overlayfs it stops with deps-missing and never
  // reaches this boundary (issue #6670). Skip where disk storage is unavailable;
  // GitHub-hosted runners and provisioned self-hosted slots still execute it.
  const diskDepsMissing = process.platform === 'linux'
    && probeScratchCapability().storages.disk.problems.includes('fuse-overlayfs-missing');

  it.skipIf(process.platform !== 'linux' || diskDepsMissing)('prepare refuses a symlinked sessionRoot before writing into the target', () => {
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
      expect(inspectScratchMeta(sessionRoot, sessionId, slotRoot).status).toBe('absent');

      const okDisk = validateScratchMeta(
        { v: 1, sid: sessionId, storage: 'disk', merged: validMerged },
        { sessionRoot, sessionId, slotRoot },
      );
      expect(okDisk?.merged).toBe(validMerged);
      const recorded = { status: 'valid', meta: okDisk! } as const;
      const absent = { status: 'absent' } as const;
      expect(reconcileScratchMetaReads(recorded, absent)).toMatchObject({ status: 'invalid' });
      expect(reconcileScratchMetaReads(recorded, recorded)).toBe(recorded);
      expect(reconcileScratchMetaReads(absent, recorded)).toBe(recorded);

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
      expect(inspectScratchMeta(sessionRoot, sessionId, slotRoot)).toMatchObject({ status: 'valid' });

      // Tampered slot on disk
      const victimSlot = join(root, 'victim-slot');
      mkdirSync(victimSlot, { recursive: true });
      writeFileSync(join(victimSlot, 'keep'), 'safe');
      writeFileSync(realMeta, JSON.stringify({
        v: 1, sid: sessionId, storage: 'tmpfs', merged: validMerged, slot: victimSlot,
      }));
      expect(readScratchMeta(sessionRoot, sessionId, slotRoot)).toBeNull();
      expect(inspectScratchMeta(sessionRoot, sessionId, slotRoot).status).toBe('invalid');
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
      expect(inspectScratchMeta(sessionRoot, sessionId, slotRoot).status).toBe('invalid');

      // Symlinked sessionRoot
      const symSessionRoot = join(dataDir, 'sandboxes', 'sid-symroot');
      symlinkSync(sessionRoot, symSessionRoot);
      expect(readScratchMeta(symSessionRoot, 'sid-symroot', slotRoot)).toBeNull();
      expect(inspectScratchMeta(symSessionRoot, 'sid-symroot', slotRoot).status).toBe('invalid');
    });
  });

  it('assertSafeSlotRoot, assertSafeSlotDir, and mountSlot enforce 0700 creation, non-symlink, uid, and permissions', () => {
    withTempDir('sbx-slot-guard-', root => {
      const slotRoot = join(root, 'vartmp-scratch');
      const slot = join(slotRoot, 'sid-1');

      // Creates slotRoot and slot with 0700 and passes bounded timeout to mount
      const spawnCalls: { cmd: string; args: readonly string[]; timeout: number | undefined }[] = [];
      const unsafeSlotReason = process.getuid?.() === 0 ? 'tmpfs-mount-failed' : 'tmpfs-needs-root';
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
      expect(symRootFail?.reason).toBe(unsafeSlotReason);
      expect(mountCalled).toBe(false);

      // Symlinked slot inside clean slotRoot rejected
      const symSlot = join(slotRoot, 'sid-sym');
      symlinkSync(realTarget, symSlot);
      expect(assertSafeSlotDir(slotRoot, symSlot, { create: false }).ok).toBe(false);
      const symSlotFail = mountSlot(symSlot, undefined, slotRoot, {
        isMount: () => false,
        spawn: (() => { mountCalled = true; return fakeSpawnResult(0); }) as typeof import('node:child_process').spawnSync,
      });
      expect(symSlotFail?.reason).toBe(unsafeSlotReason);
      expect(mountCalled).toBe(false);

      // Traversal slot outside slotRoot rejected
      expect(assertSafeSlotDir(slotRoot, join(root, 'outside-slot'), { create: false }).ok).toBe(false);
    });
  });

  it('mountSlot reports actual directory creation and mount adoption', () => {
    withTempDir('sbx-slot-ownership-', root => {
      const slotRoot = join(root, 'slots');
      mkdirSync(slotRoot, { recursive: true, mode: 0o700 });
      const ownership = () => ({ createdByPrepare: false, mountedByPrepare: false });
      const spawned: string[] = [];
      const spawn = ((cmd: string) => {
        spawned.push(cmd);
        return fakeSpawnResult(0);
      }) as typeof import('node:child_process').spawnSync;

      const fresh = ownership();
      expect(mountSlot(join(slotRoot, 'fresh'), undefined, slotRoot, {
        isMount: () => false, spawn, ownership: fresh,
      })).toBeNull();
      expect(fresh).toEqual({ createdByPrepare: true, mountedByPrepare: true });

      const preexistingSlot = join(slotRoot, 'preexisting');
      mkdirSync(preexistingSlot, { mode: 0o700 });
      const preexisting = ownership();
      expect(mountSlot(preexistingSlot, undefined, slotRoot, {
        isMount: () => false, spawn, ownership: preexisting,
      })).toBeNull();
      expect(preexisting).toEqual({ createdByPrepare: false, mountedByPrepare: true });

      const adoptedSlot = join(slotRoot, 'adopted');
      mkdirSync(adoptedSlot, { mode: 0o700 });
      const adopted = ownership();
      const callsBeforeAdopt = spawned.length;
      expect(mountSlot(adoptedSlot, undefined, slotRoot, {
        isMount: () => true, spawn, ownership: adopted,
      })).toBeNull();
      expect(adopted).toEqual({ createdByPrepare: false, mountedByPrepare: false });
      expect(spawned).toHaveLength(callsBeforeAdopt);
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
        slotRoot: root,
        slotCreatedByPrepare: true,
        slotMountedByPrepare: true,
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
        slotRoot: root,
        slotCreatedByPrepare: true,
        slotMountedByPrepare: true,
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
        slotRoot: root,
        slotCreatedByPrepare: true,
        slotMountedByPrepare: true,
        ops: {
          unmount: p => events2.push(`unmount:${p}`),
          isMount: () => true,
          removeTree: p => events2.push(`rmTree:${p}`),
        },
      });
      expect(events2).toEqual([`rmTree:${sessionRoot}`]);
    });
  });

  it('fresh marker identity distinguishes this prepare\'s write from external changes', () => {
    withTempDir('sbx-fresh-marker-identity-', root => {
      const sessionRoot = join(root, 'session');
      const marker = join(sessionRoot, 'scratch.json');
      mkdirSync(sessionRoot, { recursive: true });
      expect(shouldPreserveFreshSessionRoot(sessionRoot, {})).toBe(false);

      writeFileSync(marker, 'external');
      expect(shouldPreserveFreshSessionRoot(sessionRoot, {})).toBe(true);
      rmSync(marker);

      const contents = '{"v":1,"owned-by-this-prepare":true}';
      writeFileSync(marker, contents);
      const st = lstatSync(marker);
      const ownership = { written: { dev: st.dev, ino: st.ino, contents } };
      expect(shouldPreserveFreshSessionRoot(sessionRoot, ownership)).toBe(false);

      writeFileSync(marker, contents + ' ');
      expect(shouldPreserveFreshSessionRoot(sessionRoot, ownership)).toBe(true);
      writeFileSync(marker, contents);
      expect(shouldPreserveFreshSessionRoot(sessionRoot, ownership)).toBe(false);

      const replacement = join(sessionRoot, 'replacement');
      writeFileSync(replacement, contents);
      renameSync(replacement, marker);
      expect(shouldPreserveFreshSessionRoot(sessionRoot, ownership)).toBe(true);
      rmSync(marker);
      expect(shouldPreserveFreshSessionRoot(sessionRoot, ownership)).toBe(true);
    });
  });

  it('full slot-root revalidation blocks outside deletion even with an owned-slot token', () => {
    withTempDir('sbx-rollback-symlink-root-', root => {
      const sessionRoot = join(root, 'session');
      const outside = join(root, 'outside');
      const slotRoot = join(root, 'slot-root-link');
      const sessionId = 'victim-slot';
      const slot = join(slotRoot, sessionId);
      const sentinel = join(outside, sessionId, 'precious');
      mkdirSync(sessionRoot, { recursive: true });
      mkdirSync(join(outside, sessionId), { recursive: true });
      writeFileSync(sentinel, 'DO-NOT-DELETE');
      symlinkSync(outside, slotRoot);

      rollbackFailedPrepare({
        existing: false,
        storage: 'tmpfs',
        sessionRoot,
        preparingRecord: join(sessionRoot, 'preparing'),
        rolledBack: [],
        slot,
        slotRoot,
        // Deliberately claim ownership: the final filesystem boundary must
        // still refuse the symlinked ancestor rather than trusting the token.
        slotCreatedByPrepare: true,
        slotMountedByPrepare: true,
        ops: { unmount: () => {}, isMount: () => true },
      });

      expect(readFileSync(sentinel, 'utf8')).toBe('DO-NOT-DELETE');
    });
  });

  it('pre-existing slot is preserved even when rollback unmounts this prepare\'s tmpfs', () => {
    withTempDir('sbx-rollback-preexisting-slot-', root => {
      const sessionRoot = join(root, 'session');
      const slot = join(root, 'slot');
      const sentinel = join(slot, 'precious');
      mkdirSync(sessionRoot, { recursive: true });
      mkdirSync(slot, { recursive: true });
      writeFileSync(sentinel, 'DO-NOT-DELETE');
      const events: string[] = [];

      rollbackFailedPrepare({
        existing: false,
        storage: 'tmpfs',
        sessionRoot,
        preparingRecord: join(sessionRoot, 'preparing'),
        rolledBack: [],
        slot,
        slotRoot: root,
        slotCreatedByPrepare: false,
        slotMountedByPrepare: true,
        ops: {
          unmount: p => events.push(`unmount:${p}`),
          isMount: () => true,
          removeTree: p => events.push(`rmTree:${p}`),
        },
      });

      expect(events).toEqual([`unmount:${slot}`, `rmTree:${sessionRoot}`]);
      expect(readFileSync(sentinel, 'utf8')).toBe('DO-NOT-DELETE');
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

describe('scratch persistent-state regressions (real mounts, private namespace)', () => {
  it.skipIf(!privateNs)('prepare preserves an outside slot reached through a symlinked slotRoot', () => {
    withTempDir('sbx-prepare-slot-root-link-', root => {
      const run = runInPrivateMountNs(`
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { prepareScratchSandboxDetailed } from './src/adapters/backend/scratch-sandbox.js';
const root = ${JSON.stringify(root)};
const work = join(root, 'work');
const dataDir = join(root, 'data');
const outside = join(root, 'outside');
const sessionId = 'outside-slot';
const victim = join(outside, sessionId);
const sentinel = join(victim, 'precious');
mkdirSync(work, { recursive: true });
mkdirSync(dataDir, { recursive: true });
mkdirSync(victim, { recursive: true });
writeFileSync(sentinel, 'DO-NOT-DELETE');
symlinkSync(outside, '/var/tmp/botmux-scratch');
const prep = prepareScratchSandboxDetailed({
  sessionId, dataDir, storage: 'tmpfs', chdir: work, home: work,
  cliBin: '/bin/true', cliArgs: [],
});
if (prep.ok) prep.spawn.cleanup();
console.log(JSON.stringify({
  ok: prep.ok,
  reason: prep.ok ? null : prep.failure.reason,
  victimExists: existsSync(victim),
  sentinelExists: existsSync(sentinel),
}));
`);
      expect(run.status, run.stderr).toBe(0);
      expect(lastJsonLine(run)).toEqual({
        ok: false,
        reason: 'tmpfs-mount-failed',
        victimExists: true,
        sentinelExists: true,
      });
    });
  });

  it.skipIf(!privateNs)('rollback preserves pre-existing unsafe/safe slots and reclaims only a fresh slot', () => {
    withTempDir('sbx-prepare-slot-ownership-', root => {
      const run = runInPrivateMountNs(`
import { chmodSync, chownSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { prepareScratchSandboxDetailed } from './src/adapters/backend/scratch-sandbox.js';
const root = ${JSON.stringify(root)};
const work = join(root, 'work');
const dataDir = join(root, 'data');
const slotRoot = '/var/tmp/botmux-scratch';
mkdirSync(work, { recursive: true });
mkdirSync(dataDir, { recursive: true });
mkdirSync(slotRoot, { recursive: true, mode: 0o700 });
chmodSync(slotRoot, 0o700);
const results = [];
for (const kind of ['mode', 'uid', 'safe', 'fresh']) {
  const sessionId = 'slot-' + kind;
  const slot = join(slotRoot, sessionId);
  const sentinel = join(slot, 'precious');
  if (kind !== 'fresh') {
    mkdirSync(slot, { mode: 0o700 });
    writeFileSync(sentinel, 'DO-NOT-DELETE');
    if (kind === 'mode') chmodSync(slot, 0o777);
    if (kind === 'uid') chownSync(slot, 12345, 12345);
  }
  const prep = prepareScratchSandboxDetailed({
    sessionId, dataDir, storage: 'tmpfs', chdir: work, home: work,
    cliBin: '/bin/true', cliArgs: [], mcpGatewaySocketPath: join(root, 'missing-socket'),
  });
  if (prep.ok) prep.spawn.cleanup();
  results.push({
    kind,
    reason: prep.ok ? 'ok' : prep.failure.reason,
    sessionRootExists: existsSync(join(dataDir, 'sandboxes', sessionId)),
    slotExists: existsSync(slot),
    sentinelExists: existsSync(sentinel),
  });
}
console.log(JSON.stringify(results));
`);
      expect(run.status, run.stderr).toBe(0);
      expect(lastJsonLine(run)).toEqual([
        { kind: 'mode', reason: 'tmpfs-mount-failed', sessionRootExists: false, slotExists: true, sentinelExists: true },
        { kind: 'uid', reason: 'tmpfs-mount-failed', sessionRootExists: false, slotExists: true, sentinelExists: true },
        { kind: 'safe', reason: 'mcp-socket', sessionRootExists: false, slotExists: true, sentinelExists: true },
        { kind: 'fresh', reason: 'mcp-socket', sessionRootExists: false, slotExists: false, sentinelExists: false },
      ]);
    });
  });

  it.skipIf(!privateNs)('late external metadata and upper/outbox survive fresh-session rollback', () => {
    withTempDir('sbx-prepare-late-meta-', root => {
      const run = runInPrivateMountNs(`
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { prepareScratchSandboxDetailed } from './src/adapters/backend/scratch-sandbox.js';
const root = ${JSON.stringify(root)};
const work = join(root, 'work');
const dataDir = join(root, 'data');
const sessionId = 'late-metadata';
const sessionRoot = join(dataDir, 'sandboxes', sessionId);
const upperSentinel = join(sessionRoot, 'upper', 'external-upper');
const outboxSentinel = join(sessionRoot, 'outbox', 'external-outbox');
mkdirSync(work, { recursive: true });
mkdirSync(dataDir, { recursive: true });
// This intervention shim deliberately wraps the kernel mount entrypoint.
process.env.BOTMUX_SANDBOX_FUSE = '0';
const realMount = spawnSync('sh', ['-c', 'command -v mount'], { encoding: 'utf8' }).stdout.trim();
if (!realMount) throw new Error('mount not found');
const shimDir = join(root, 'shim');
mkdirSync(shimDir);
const shim = join(shimDir, 'mount');
writeFileSync(shim, '#!/bin/sh\\n'
  + 'if [ "$1" = "-t" ] && [ "$2" = "overlay" ] && [ ! -e "$PROBE_SESSION_ROOT/scratch.json" ]; then\\n'
  + '  mkdir -p "$PROBE_SESSION_ROOT/scratch.json" "$PROBE_SESSION_ROOT/upper" "$PROBE_SESSION_ROOT/outbox"\\n'
  + '  printf %s EXTERNAL-UPPER > "$PROBE_SESSION_ROOT/upper/external-upper"\\n'
  + '  printf %s EXTERNAL-OUTBOX > "$PROBE_SESSION_ROOT/outbox/external-outbox"\\n'
  + 'fi\\n'
  + 'exec "$PROBE_REAL_MOUNT" "$@"\\n');
chmodSync(shim, 0o755);
process.env.PROBE_SESSION_ROOT = sessionRoot;
process.env.PROBE_REAL_MOUNT = realMount;
process.env.PATH = shimDir + delimiter + (process.env.PATH ?? '');
const prep = prepareScratchSandboxDetailed({
  sessionId, dataDir, storage: 'disk', chdir: work, home: work,
  cliBin: '/bin/true', cliArgs: [],
});
if (prep.ok) prep.spawn.cleanup();
console.log(JSON.stringify({
  ok: prep.ok,
  reason: prep.ok ? null : prep.failure.reason,
  sessionRootExists: existsSync(sessionRoot),
  upperSentinelExists: existsSync(upperSentinel),
  outboxSentinelExists: existsSync(outboxSentinel),
}));
`);
      expect(run.status, run.stderr).toBe(0);
      expect(lastJsonLine(run)).toEqual({
        ok: false,
        reason: 'state-write-failed',
        sessionRootExists: true,
        upperSentinelExists: true,
        outboxSentinelExists: true,
      });
    });
  }, 30_000);

  it.skipIf(!privateNs)('invalid recorded metadata refuses cold resume before mounts and preserves upper/outbox', () => {
    withTempDir('sbx-prepare-invalid-meta-', root => {
      const run = runInPrivateMountNs(`
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isMountpoint, prepareScratchSandboxDetailed } from './src/adapters/backend/scratch-sandbox.js';
const root = ${JSON.stringify(root)};
const workDir = join(root, 'workdir');
const dataDir = join(root, 'data');
const sessionId = 'recorded-session';
const sessionRoot = join(dataDir, 'sandboxes', sessionId);
const merged = join(sessionRoot, 'root');
const upper = join(sessionRoot, 'upper');
const work = join(sessionRoot, 'work');
const outbox = join(sessionRoot, 'outbox');
const upperSentinel = join(upper, 'precious-cow');
const outboxSentinel = join(outbox, 'queued');
mkdirSync(workDir, { recursive: true });
mkdirSync(upper, { recursive: true });
mkdirSync(work, { recursive: true });
mkdirSync(outbox, { recursive: true });
writeFileSync(upperSentinel, 'DO-NOT-DELETE');
writeFileSync(outboxSentinel, 'DO-NOT-DELETE');
writeFileSync(join(sessionRoot, 'scratch.json'), JSON.stringify({
  v: 1, sid: 'other-session', storage: 'disk', lower: '/',
  merged, upper, work, createdAt: 1,
}));
const prep = prepareScratchSandboxDetailed({
  sessionId, dataDir, storage: 'disk', chdir: workDir, home: workDir,
  cliBin: '/bin/true', cliArgs: [], mcpGatewaySocketPath: join(root, 'missing-socket'),
});
if (prep.ok) prep.spawn.cleanup();
console.log(JSON.stringify({
  ok: prep.ok,
  reason: prep.ok ? null : prep.failure.reason,
  sessionRootExists: existsSync(sessionRoot),
  upperSentinelExists: existsSync(upperSentinel),
  outboxSentinelExists: existsSync(outboxSentinel),
  mergedMounted: isMountpoint(merged),
}));
`);
      expect(run.status, run.stderr).toBe(0);
      expect(lastJsonLine(run)).toEqual({
        ok: false,
        reason: 'state-write-failed',
        sessionRootExists: true,
        upperSentinelExists: true,
        outboxSentinelExists: true,
        mergedMounted: false,
      });
    });
  });

  it.skipIf(!privateNs)('teardown cleans the deterministic mounted slot even when metadata is invalid', () => {
    withTempDir('sbx-teardown-invalid-meta-', root => {
      const run = runInPrivateMountNs(`
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isMountpoint, mountSlot, teardownScratchSession, unmountAny } from './src/adapters/backend/scratch-sandbox.js';
const root = ${JSON.stringify(root)};
const dataDir = join(root, 'data');
const sessionId = 'recorded-tmpfs';
const sessionRoot = join(dataDir, 'sandboxes', sessionId);
const merged = join(sessionRoot, 'root');
const slotRoot = '/var/tmp/botmux-scratch';
const slot = join(slotRoot, sessionId);
const upper = join(slot, 'upper');
const work = join(slot, 'work');
const sentinel = join(slot, 'precious-upper');
mkdirSync(merged, { recursive: true });
writeFileSync(join(sessionRoot, 'scratch.json'), JSON.stringify({
  v: 1, sid: 'other-session', storage: 'tmpfs', lower: '/',
  merged, upper, work, slot, createdAt: 1,
}));
const mounted = mountSlot(slot);
if (mounted) throw new Error('slot setup failed: ' + JSON.stringify(mounted));
mkdirSync(upper, { recursive: true });
writeFileSync(sentinel, 'DO-NOT-LEAK');
let result;
try {
  teardownScratchSession(sessionId, dataDir);
  result = {
    sessionRootExists: existsSync(sessionRoot),
    slotExists: existsSync(slot),
    slotMounted: isMountpoint(slot),
    sentinelExists: existsSync(sentinel),
  };
} finally {
  unmountAny(slot);
}
console.log(JSON.stringify(result));
`);
      expect(run.status, run.stderr).toBe(0);
      expect(lastJsonLine(run)).toEqual({
        sessionRootExists: false,
        slotExists: false,
        slotMounted: false,
        sentinelExists: false,
      });
    });
  });

  it.skipIf(!privateNs)('valid disk teardown preserves a pre-existing mounted tmpfs slot', () => {
    withTempDir('sbx-teardown-disk-preserves-slot-', root => {
      const run = runInPrivateMountNs(`
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isMountpoint, mountSlot, teardownScratchSession, unmountAny } from './src/adapters/backend/scratch-sandbox.js';
const root = ${JSON.stringify(root)};
const dataDir = join(root, 'data');
const sessionId = 'disk-session';
const sessionRoot = join(dataDir, 'sandboxes', sessionId);
const merged = join(sessionRoot, 'root');
const upper = join(sessionRoot, 'upper');
const work = join(sessionRoot, 'work');
const slot = join('/var/tmp/botmux-scratch', sessionId);
const underlyingSentinel = join(slot, 'underlying-precious');
const mountedSentinel = join(slot, 'mounted-precious');
mkdirSync(merged, { recursive: true });
mkdirSync(upper, { recursive: true });
mkdirSync(work, { recursive: true });
writeFileSync(join(sessionRoot, 'scratch.json'), JSON.stringify({
  v: 1, sid: sessionId, storage: 'disk', lower: '/', merged, upper, work, createdAt: 1,
}));
mkdirSync(slot, { recursive: true, mode: 0o700 });
writeFileSync(underlyingSentinel, 'UNDERLYING-DO-NOT-DELETE');
const mounted = mountSlot(slot);
if (mounted) throw new Error('slot setup failed: ' + JSON.stringify(mounted));
writeFileSync(mountedSentinel, 'MOUNTED-DO-NOT-UNMOUNT');
let after;
try {
  teardownScratchSession(sessionId, dataDir);
  after = {
    sessionRootExists: existsSync(sessionRoot),
    slotExists: existsSync(slot),
    slotMounted: isMountpoint(slot),
    mountedSentinelExists: existsSync(mountedSentinel),
    underlyingSentinelExists: existsSync(underlyingSentinel),
  };
} finally {
  unmountAny(slot);
}
console.log(JSON.stringify({
  after,
  afterFinalUnmount: {
    slotExists: existsSync(slot),
    underlyingSentinelExists: existsSync(underlyingSentinel),
    underlyingContents: existsSync(underlyingSentinel) ? readFileSync(underlyingSentinel, 'utf8') : null,
  },
}));
`);
      expect(run.status, run.stderr).toBe(0);
      expect(lastJsonLine(run)).toEqual({
        after: {
          sessionRootExists: false,
          slotExists: true,
          slotMounted: true,
          mountedSentinelExists: true,
          underlyingSentinelExists: false,
        },
        afterFinalUnmount: {
          slotExists: true,
          underlyingSentinelExists: true,
          underlyingContents: 'UNDERLYING-DO-NOT-DELETE',
        },
      });
    });
  });
});
