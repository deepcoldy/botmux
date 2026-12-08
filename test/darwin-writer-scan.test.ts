import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  __setDarwinLibprocProviderForTest,
  __setForceNodeBunBridgeForTest,
  collectDarwinUserExecutableImages,
  parseDarwinExecutableVnode,
  DARWIN_PROC_REGIONWITHPATHINFO_SIZE,
  NODE_BUN_BRIDGE_SCRIPT,
  type DarwinLibprocProvider,
  type DarwinProcessBsdInfo,
} from '../src/utils/darwin-libproc.js';
import {
  findProcessesRunningUnder,
  findProcessesRunningUnderSharedRoots,
  readProcessStartIdentity,
} from '../src/utils/process-identity.js';
import * as processIdentity from '../src/utils/process-identity.js';
import { isPrivateDarwinRuntimeDirectory } from '../src/utils/darwin-runtime-directory.js';
import * as darwinRuntimeDirectory from '../src/utils/darwin-runtime-directory.js';
import { resolveTraexRuntimeDomain } from '../src/services/traex-runtime-domain.js';
import {
  computeTraexInstallSignature,
  precheckTraexRuntime,
  traexMirrorResidueScanRoots,
} from '../src/services/traex-runtime-gate.js';
import {
  acquireTraexRuntimeStart,
  occupantLiveness,
  readTraexRuntimeOccupants,
  reconcileMirrorOnlyResidues,
  releaseTraexRuntime,
  TRAEX_OCCUPANCY_ORPHAN_GRACE_MS,
} from '../src/services/traex-runtime-registry.js';
import { materializeTraexSnapshot } from '../src/services/traex-runtime-snapshot.js';

const uid = process.geteuid?.() ?? 501;
const actualDarwin = process.platform === 'darwin';
const directories: string[] = [];
const children: ChildProcess[] = [];
const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;

function temp(prefix = 'darwin-writer-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  directories.push(dir);
  return dir;
}

function bsd(pid: number): DarwinProcessBsdInfo {
  return { pid, ppid: 1, uid, status: 2, comm: 'fixture', name: 'fixture', startTvsec: 100n, startTvusec: 123n };
}

function provider(): DarwinLibprocProvider {
  return {
    listAllPids: vi.fn(() => { throw new Error('this protocol must select its UID explicitly'); }),
    listUserPids: vi.fn(() => [999, 101]),
    readProcessBsdInfo: vi.fn(pid => bsd(pid)),
    readProcessParentInfo: vi.fn(pid => ({ pid, ppid: 1, status: 2 })),
    readProcessPath: vi.fn(() => '/fixture/traex'),
    readExecutableVnode: vi.fn(() => ({ path: '/fixture/traex', dev: '1', ino: '9007199254740993' })),
    listProcessSocketFds: () => [],
    readProcessSocketFdInfo: () => undefined,
    readProcessArgsAndEnv: vi.fn(() => { throw new Error('writer scans must not read application secrets'); }),
  };
}

afterEach(async () => {
  __setDarwinLibprocProviderForTest(null);
  __setForceNodeBunBridgeForTest(false);
  Object.defineProperty(process, 'platform', originalPlatform);
  vi.restoreAllMocks();
  for (const child of children.splice(0)) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
  }
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Darwin mapped vnode evidence', () => {
  function encoded(): Uint8Array {
    const buf = new Uint8Array(DARWIN_PROC_REGIONWITHPATHINFO_SIZE);
    const view = new DataView(buf.buffer);
    view.setBigUint64(88, 16_384n, true);
    view.setUint32(96, 16_777_233, true);
    view.setUint16(100, 0o100755, true);
    view.setBigUint64(104, 9_007_199_254_740_993n, true);
    view.setInt32(232, 1, true);
    buf.set(Buffer.from('/fixture/traex'), 248);
    return buf;
  }

  it('preserves kernel dev/inode without losing integer precision', () => {
    expect(parseDarwinExecutableVnode(encoded())).toEqual({
      path: '/fixture/traex', dev: '16777233', ino: '9007199254740993',
    });
  });

  it.each(['short', 'anonymous', 'zero-inode', 'directory', 'unterminated'] as const)(
    'refuses %s evidence instead of claiming an empty directory',
    kind => {
      let bytes = encoded();
      const view = new DataView(bytes.buffer);
      if (kind === 'short') bytes = bytes.subarray(0, bytes.length - 1);
      if (kind === 'anonymous') view.setInt32(232, 0, true);
      if (kind === 'zero-inode') view.setBigUint64(104, 0n, true);
      if (kind === 'directory') view.setUint16(100, 0o040700, true);
      if (kind === 'unterminated') bytes.fill(0x61, 248);
      expect(parseDarwinExecutableVnode(bytes)).toBeUndefined();
    },
  );
});

describe('complete current-user process inventory', () => {
  it('brackets the kernel path/vnode with process birth and never reads argv/env', () => {
    const p = provider();
    expect(collectDarwinUserExecutableImages(p, uid, 999, () => false)).toEqual([
      { pid: 101, path: '/fixture/traex', dev: '1', ino: '9007199254740993', procStart: '100.000123' },
    ]);
    expect(p.listUserPids).toHaveBeenCalledWith(uid);
    expect(p.readProcessBsdInfo).toHaveBeenCalledTimes(2);
    expect(p.readProcessArgsAndEnv).not.toHaveBeenCalled();
  });

  it.each(['missing-list', 'live-unreadable', 'missing-vnode', 'wrong-uid', 'pid-reused', 'exec-changed', 'same-path-reexec', 'different-mapping'] as const)(
    'keeps %s as unknown, not an empty or partial inventory',
    kind => {
      const p = provider();
      if (kind === 'missing-list') p.listUserPids = () => undefined;
      if (kind === 'live-unreadable') p.readProcessBsdInfo = () => undefined;
      if (kind === 'missing-vnode') p.readExecutableVnode = () => undefined;
      if (kind === 'wrong-uid') p.readProcessBsdInfo = pid => ({ ...bsd(pid), uid: uid + 1 });
      if (kind === 'pid-reused') {
        let reads = 0;
        p.readProcessBsdInfo = pid => ({ ...bsd(pid), startTvusec: BigInt(++reads) });
      }
      if (kind === 'exec-changed') {
        let reads = 0;
        p.readProcessPath = () => ++reads === 1 ? '/fixture/traex' : '/other/traex';
      }
      if (kind === 'same-path-reexec') {
        let reads = 0;
        p.readExecutableVnode = () => ({ path: '/fixture/traex', dev: '1', ino: String(++reads) });
      }
      if (kind === 'different-mapping') p.readExecutableVnode = () => ({ path: '/other/file', dev: '1', ino: '9' });
      expect(collectDarwinUserExecutableImages(p, uid, 999, () => false)).toBeUndefined();
    },
  );

  it('does not return the known prefix when another live PID is unreadable', () => {
    const p = provider();
    p.listUserPids = () => [999, 101, 102];
    p.readProcessBsdInfo = pid => pid === 101 ? bsd(pid) : undefined;
    expect(collectDarwinUserExecutableImages(p, uid, 999, () => false)).toBeUndefined();
  });

  it('does not accept an empty or truncated inventory missing its own caller', () => {
    const p = provider();
    p.listUserPids = () => [];
    expect(collectDarwinUserExecutableImages(p, uid, 999, () => false)).toBeUndefined();
    p.listUserPids = () => [101];
    expect(collectDarwinUserExecutableImages(p, uid, 999, () => false)).toBeUndefined();
  });

  it.each(['gone', 'zombie', 'excluded'] as const)('can exclude a proven %s process', kind => {
    const p = provider();
    p.readProcessBsdInfo = () => undefined;
    if (kind === 'zombie') p.readProcessParentInfo = pid => ({ pid, ppid: 1, status: 5 });
    if (kind === 'excluded') p.listUserPids = () => [101];
    expect(collectDarwinUserExecutableImages(p, uid, kind === 'excluded' ? 101 : 999, () => kind === 'gone')).toEqual([]);
  });
});

describe('Node-to-Bun writer scan protocol', () => {
  it.each(['complete', 'unreadable', 'reused', 'reexecuted', 'zombie', 'partial-list', 'missing-caller'] as const)(
    'preserves %s evidence through the embedded bridge',
    scenario => {
      let bsdReads = 0;
      let vnodeReads = 0;
      const symbols = {
        proc_listpids: (type: number, selectedUid: number, buffer: Uint8Array | null) => {
          expect(type).toBe(4);
          expect(selectedUid).toBe(uid);
          if (!buffer) return 8;
          const view = new DataView(buffer.buffer);
          view.setInt32(0, scenario === 'missing-caller' ? 101 : 999, true);
          view.setInt32(4, 101, true);
          return scenario === 'partial-list' ? 6 : 8;
        },
        proc_pidinfo: (_pid: number, flavor: number, _arg: bigint, buffer: Uint8Array) => {
          const view = new DataView(buffer.buffer);
          if (flavor === 3) {
            if (scenario === 'zombie') return 0;
            bsdReads++;
            view.setUint32(4, 2, true);
            view.setUint32(20, uid, true);
            view.setBigUint64(120, 100n, true);
            view.setBigUint64(128, scenario === 'reused' ? BigInt(bsdReads % 2) : 123n, true);
            return 136;
          }
          if (flavor === 13) { view.setUint32(12, 5, true); return 64; }
          if (flavor !== 8 || scenario === 'unreadable') return 0;
          view.setBigUint64(88, 16_384n, true);
          view.setUint32(96, 1, true);
          view.setUint16(100, 0o100755, true);
          view.setBigUint64(104, scenario === 'reexecuted' ? BigInt(++vnodeReads) : 9_007_199_254_740_993n, true);
          view.setInt32(232, 1, true);
          buffer.set(Buffer.from('/fixture/traex'), 248);
          return 1272;
        },
        proc_pidpath: (_pid: number, buffer: Uint8Array) => {
          const path = Buffer.from('/fixture/traex');
          buffer.set(path);
          return path.length;
        },
      };
      const outputs: string[] = [];
      const run = new Function('dlopen', 'ptr', 'process', 'console',
        NODE_BUN_BRIDGE_SCRIPT.replace(/^import \{[^}]*\} from 'bun:ffi';$/m, ''));
      run(() => ({ symbols }), (buffer: Uint8Array) => buffer, {
        argv: ['node', 'user-images', String(uid), '999'],
        geteuid: () => uid, kill: () => {}, exit: () => { throw new Error('unexpected bridge exit'); },
      }, { log: (text: string) => outputs.push(text) });
      expect(outputs).toHaveLength(1);
      const result = JSON.parse(outputs[0]);
      if (scenario === 'complete') {
        expect(result).toEqual(collectDarwinUserExecutableImages(provider(), uid, 999, () => false));
      } else if (scenario === 'zombie') {
        expect(result).toEqual([]);
      } else {
        expect(result).toBeNull();
      }
    },
  );
});

describe.skipIf(!['linux', 'darwin'].includes(process.platform))('supported-platform scan failure', () => {
  it('does not release a dead leader when its remaining writers cannot be inspected', async () => {
    const root = temp();
    const domain = resolveTraexRuntimeDomain(root);
    expect(domain.kind).toBe('ready');
    if (domain.kind !== 'ready') return;
    expect((await acquireTraexRuntimeStart(domain.domain, {
      occupantId: 'unproven', comboKey: 'a', snapshotDir: root,
      cliPid: 2_147_480_000, workerPid: process.pid, daemonPid: process.ppid,
    })).decision).toBe('start');
    vi.spyOn(processIdentity, 'findProcessesRunningUnder').mockReturnValue(undefined);
    expect(occupantLiveness(readTraexRuntimeOccupants(domain.domain)![0])).toBe('unknown');
    expect(await releaseTraexRuntime(domain.domain, 'unproven', { requireCliGone: true })).toBe(false);
    expect(readTraexRuntimeOccupants(domain.domain)).toHaveLength(1);
  });
});

describe('Darwin filesystem scope fail-closed behavior', () => {
  function mockPrivateScope(filePrivate = true) {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    vi.spyOn(darwinRuntimeDirectory, 'isPrivateDarwinRuntimeDirectory').mockReturnValue(true);
    return vi.spyOn(darwinRuntimeDirectory, 'isPrivateDarwinRuntimeFile').mockReturnValue(filePrivate);
  }

  function writeManifest(
    root: string,
    traexDevIno: string,
    helperDevIno?: string,
    source?: { releaseDir: string; signature: string },
  ): void {
    writeFileSync(join(root, 'manifest.json'), JSON.stringify({
      version: 1,
      verified: true,
      comboKey: 'fixture',
      createdAt: new Date().toISOString(),
      traex: { sha256: 'main', size: 0, devIno: traexDevIno },
      ...(helperDevIno ? { helper: { sha256: 'helper', size: 0, devIno: helperDevIno } } : {}),
      ...(source ? { sourceReleaseDir: source.releaseDir, sourceSignature: source.signature } : {}),
    }));
  }

  it('does not authorize a vanished directory from its current parent', () => {
    mockPrivateScope();
    const missing = join(temp(), 'missing');
    const p = provider();
    p.listUserPids = vi.fn(() => [process.pid]);
    __setDarwinLibprocProviderForTest(p);
    expect(findProcessesRunningUnder(missing)).toBeUndefined();
    expect(p.listUserPids).not.toHaveBeenCalled();
  });

  it('retains external hardlink evidence only while the main target identity exists', () => {
    mockPrivateScope();
    const root = temp(), outside = temp();
    const main = join(root, 'traex'), helper = join(root, 'traex-code-mode-host');
    const alias = join(outside, 'alias');
    writeFileSync(main, 'fixture');
    writeFileSync(helper, 'helper');
    linkSync(main, alias);
    const st = statSync(alias, { bigint: true });
    const p = provider();
    p.listUserPids = () => [process.pid, 101];
    p.readProcessPath = () => alias;
    p.readExecutableVnode = () => ({
      path: alias, dev: String(BigInt.asUintN(32, st.dev)), ino: String(st.ino),
    });
    __setDarwinLibprocProviderForTest(p);
    expect(findProcessesRunningUnder(root)).toEqual([101]);

    unlinkSync(main);
    // The helper remains present, so this specifically covers loss of the main
    // target rather than only the both-targets-missing case.
    expect(findProcessesRunningUnder(root)).toBeUndefined();
  });

  it('keeps a deleted helper lease unknown without manifest, then uses its persisted identity', async () => {
    mockPrivateScope();
    const root = temp(), outside = temp();
    const main = join(root, 'traex'), helper = join(root, 'traex-code-mode-host');
    const alias = join(outside, 'helper-alias');
    writeFileSync(main, 'fixture');
    writeFileSync(helper, 'helper');
    linkSync(helper, alias);
    const mainStat = statSync(main, { bigint: true }), helperStat = statSync(alias, { bigint: true });
    const p = provider();
    p.listUserPids = () => [process.pid, 101];
    p.readProcessPath = () => alias;
    p.readExecutableVnode = () => ({
      path: alias, dev: String(BigInt.asUintN(32, helperStat.dev)), ino: String(helperStat.ino),
    });
    __setDarwinLibprocProviderForTest(p);
    expect(findProcessesRunningUnder(root)).toEqual([101]);
    unlinkSync(helper);
    expect(findProcessesRunningUnder(root)).toBeUndefined();

    const domain = resolveTraexRuntimeDomain(temp());
    expect(domain.kind).toBe('ready');
    if (domain.kind !== 'ready') return;
    expect((await acquireTraexRuntimeStart(domain.domain, {
      occupantId: 'deleted-helper', comboKey: 'a', snapshotDir: root,
      cliPid: 2_147_480_000, workerPid: process.pid, daemonPid: process.ppid,
    })).decision).toBe('start');
    expect(await releaseTraexRuntime(domain.domain, 'deleted-helper', { requireCliGone: true })).toBe(false);
    expect(readTraexRuntimeOccupants(domain.domain)).toHaveLength(1);

    writeManifest(root, `${mainStat.dev}:${mainStat.ino}`, `${helperStat.dev}:${helperStat.ino}`);
    expect(findProcessesRunningUnder(root)).toEqual([101]);
    expect(await releaseTraexRuntime(domain.domain, 'deleted-helper', { requireCliGone: true })).toBe(false);

    p.listUserPids = () => [process.pid];
    expect(findProcessesRunningUnder(root)).toEqual([]);
    expect(await releaseTraexRuntime(domain.domain, 'deleted-helper', { requireCliGone: true })).toBe(true);
    expect(readTraexRuntimeOccupants(domain.domain)).toHaveLength(0);
  });

  it('does not let an unproven manifest erase the historical helper requirement', () => {
    const filePrivacy = mockPrivateScope();
    filePrivacy.mockImplementation(path => !String(path).endsWith('manifest.json'));
    const root = temp(), main = join(root, 'traex');
    writeFileSync(main, 'fixture');
    const st = statSync(main, { bigint: true });
    writeManifest(root, `${st.dev}:${st.ino}`);
    const p = provider();
    p.listUserPids = vi.fn(() => [process.pid]);
    __setDarwinLibprocProviderForTest(p);
    expect(findProcessesRunningUnder(root)).toBeUndefined();
    expect(filePrivacy).toHaveBeenCalledWith(realpathSync(join(root, 'manifest.json')));
    expect(p.listUserPids).not.toHaveBeenCalled();
  });

  it('accepts a missing helper when a verified manifest explicitly has none', () => {
    mockPrivateScope();
    const root = temp(), main = join(root, 'traex');
    writeFileSync(main, 'fixture');
    const st = statSync(main, { bigint: true });
    writeManifest(root, `${st.dev}:${st.ino}`);
    const p = provider();
    p.listUserPids = () => [process.pid];
    __setDarwinLibprocProviderForTest(p);
    expect(findProcessesRunningUnder(root)).toEqual([]);
  });

  it('rejects target files outside the same private scope before scanning processes', () => {
    const filePrivacy = mockPrivateScope(false);
    const root = temp(), main = join(root, 'traex');
    writeFileSync(main, 'fixture');
    writeFileSync(join(root, 'traex-code-mode-host'), 'helper');
    const p = provider();
    p.listUserPids = vi.fn(() => [process.pid]);
    __setDarwinLibprocProviderForTest(p);
    expect(findProcessesRunningUnder(root)).toBeUndefined();
    expect(filePrivacy).toHaveBeenCalledWith(realpathSync(main));
    expect(p.listUserPids).not.toHaveBeenCalled();
  });

  it('keeps a non-snapshot helper absence unknown without layout evidence', () => {
    mockPrivateScope();
    const root = temp();
    writeFileSync(join(root, 'traex'), 'fixture');
    const p = provider();
    p.listUserPids = () => [process.pid];
    __setDarwinLibprocProviderForTest(p);
    expect(findProcessesRunningUnder(root)).toBeUndefined();
  });

  it('scans an empty publish root but still refuses a vanished shared root', () => {
    mockPrivateScope();
    const root = temp();
    const p = provider();
    p.listUserPids = vi.fn(() => [process.pid]);
    __setDarwinLibprocProviderForTest(p);
    expect(findProcessesRunningUnderSharedRoots([{ path: root, layout: 'publish' }])).toEqual([]);
    expect(p.listUserPids).toHaveBeenCalledTimes(1);
    // Untyped inputs keep the original leaf-only fail-closed behavior.
    expect(findProcessesRunningUnderSharedRoots([root])).toBeUndefined();
    expect(findProcessesRunningUnderSharedRoots([{ path: join(root, 'missing'), layout: 'publish' }])).toBeUndefined();
    // The missing root fails before any process evidence can be mistaken for empty.
    expect(p.listUserPids).toHaveBeenCalledTimes(1);
  });

  it.each(['path', 'hardlink'] as const)(
    'finds a live writer in a nested snapshot leaf by %s with one inventory',
    kind => {
      mockPrivateScope();
      const snapshotsRoot = temp(), outside = temp();
      const first = join(snapshotsRoot, 'combo-a'), second = join(snapshotsRoot, 'combo-b');
      for (const leaf of [first, second]) {
        mkdirSync(leaf);
        writeFileSync(join(leaf, 'traex'), `main-${leaf}`);
        writeFileSync(join(leaf, 'traex-code-mode-host'), 'helper');
      }
      const main = join(second, 'traex');
      const imagePath = kind === 'hardlink' ? join(outside, 'renamed-alias') : main;
      if (kind === 'hardlink') linkSync(main, imagePath);
      const st = statSync(imagePath, { bigint: true });
      const p = provider();
      p.listUserPids = vi.fn(() => [process.pid, 101]);
      p.readProcessPath = () => imagePath;
      p.readExecutableVnode = () => ({
        path: imagePath,
        dev: String(BigInt.asUintN(32, st.dev)),
        ino: String(st.ino),
      });
      __setDarwinLibprocProviderForTest(p);
      expect(findProcessesRunningUnderSharedRoots([
        { path: snapshotsRoot, layout: 'publish' },
      ])).toEqual([101]);
      expect(p.listUserPids).toHaveBeenCalledTimes(1);
    },
  );

  it('resolves DT_UNKNOWN combo entries instead of dropping hardlink evidence', () => {
    mockPrivateScope();
    const snapshotsRoot = temp(), outside = temp(), combo = join(snapshotsRoot, 'combo');
    mkdirSync(combo);
    const main = join(combo, 'traex'), alias = join(outside, 'alias');
    writeFileSync(main, 'main');
    writeFileSync(join(combo, 'traex-code-mode-host'), 'helper');
    linkSync(main, alias);
    const st = statSync(alias, { bigint: true });
    const p = provider();
    p.listUserPids = vi.fn(() => [process.pid, 101]);
    p.readProcessPath = () => alias;
    p.readExecutableVnode = () => ({
      path: alias,
      dev: String(BigInt.asUintN(32, st.dev)),
      ino: String(st.ino),
    });
    __setDarwinLibprocProviderForTest(p);
    const roots = [{ path: snapshotsRoot, layout: 'publish' as const }];
    expect(findProcessesRunningUnderSharedRoots(roots)).toEqual([101]);

    const canonicalRoot = realpathSync(snapshotsRoot);
    let unknownReads = 0;
    const readDir = (path: string) => {
      const entries = readdirSync(path, { withFileTypes: true });
      if (path !== canonicalRoot) return entries;
      unknownReads += 1;
      return entries.map(entry => {
        if (entry.name !== 'combo') return entry;
        const unknown = Object.create(Object.getPrototypeOf(entry));
        return Object.assign(unknown, entry, {
          isDirectory: () => false,
          isFile: () => false,
          isSymbolicLink: () => false,
        });
      });
    };
    expect(findProcessesRunningUnderSharedRoots(roots, {
      __testOnlyReadDir: readDir,
    })).toEqual([101]);
    expect(unknownReads).toBeGreaterThan(0);
  });

  it('does not treat an empty per-combo child as a structurally empty publish root', () => {
    mockPrivateScope();
    const snapshotsRoot = temp();
    mkdirSync(join(snapshotsRoot, 'combo-without-layout-evidence'));
    const p = provider();
    p.listUserPids = vi.fn(() => [process.pid]);
    __setDarwinLibprocProviderForTest(p);
    expect(findProcessesRunningUnderSharedRoots([
      { path: snapshotsRoot, layout: 'publish' },
    ])).toBeUndefined();
    expect(p.listUserPids).not.toHaveBeenCalled();
  });

  it('does not lend a snapshot helper-absence manifest to a mutable install', () => {
    mockPrivateScope();
    const root = temp();
    const snapshotsRoot = join(root, 'snapshots'), releasesRoot = join(root, 'releases');
    const snapshotDir = join(snapshotsRoot, 'combo'), releaseDir = join(releasesRoot, '1.0.0');
    mkdirSync(snapshotDir, { recursive: true });
    mkdirSync(releaseDir, { recursive: true });
    writeFileSync(join(snapshotDir, 'traex'), 'snapshot-main');
    writeFileSync(join(releaseDir, 'traex'), 'install-main');
    const signature = computeTraexInstallSignature(releaseDir);
    expect(signature).toBeDefined();
    const snapshotMain = statSync(join(snapshotDir, 'traex'), { bigint: true });
    writeManifest(snapshotDir, `${snapshotMain.dev}:${snapshotMain.ino}`, undefined, {
      releaseDir,
      signature: signature!,
    });
    const p = provider();
    p.listUserPids = vi.fn(() => [process.pid]);
    __setDarwinLibprocProviderForTest(p);
    const roots = [
      { path: snapshotsRoot, layout: 'publish' as const },
      { path: releaseDir, layout: 'release' as const },
      { path: releasesRoot, layout: 'publish' as const },
    ];
    // The snapshot itself has valid helper-less evidence, but it cannot prove
    // the install's continuous history. Both shared and original leaf scans
    // therefore retain the missing-helper barrier.
    expect(findProcessesRunningUnderSharedRoots(roots)).toBeUndefined();
    expect(findProcessesRunningUnder(releaseDir)).toBeUndefined();
    expect(p.listUserPids).not.toHaveBeenCalled();
  });

  it('rejects helper absence after a post-snapshot helper hardlink is unlinked', async () => {
    mockPrivateScope();
    const root = temp(), outside = temp();
    const snapshotsRoot = join(root, 'snapshots'), releasesRoot = join(root, 'releases');
    const releaseDir = join(releasesRoot, '1.0.0');
    mkdirSync(releaseDir, { recursive: true });
    writeFileSync(join(releaseDir, 'traex'), 'install-main');
    const snapshot = await materializeTraexSnapshot({ releaseDir, snapshotsRoot });
    const helper = join(releaseDir, 'traex-code-mode-host'), alias = join(outside, 'helper-alias');
    writeFileSync(helper, 'transient-helper');
    linkSync(helper, alias);
    const st = statSync(alias, { bigint: true });
    const p = provider();
    p.listUserPids = vi.fn(() => [process.pid, 101]);
    p.readProcessPath = () => alias;
    p.readExecutableVnode = () => ({
      path: alias,
      dev: String(BigInt.asUintN(32, st.dev)),
      ino: String(st.ino),
    });
    __setDarwinLibprocProviderForTest(p);
    const roots = [
      { path: snapshotsRoot, layout: 'publish' as const },
      { path: releaseDir, layout: 'release' as const },
      { path: releasesRoot, layout: 'publish' as const },
    ];
    expect(findProcessesRunningUnderSharedRoots(roots)).toEqual([101]);

    unlinkSync(helper);
    // The mutable install has the same file signature as at capture, but that
    // still cannot prove no helper existed during or after the capture window.
    expect(computeTraexInstallSignature(releaseDir)).toBe(snapshot.manifest.sourceSignature);
    expect(findProcessesRunningUnderSharedRoots(roots)).toBeUndefined();
    const residue = {
      occupantId: 'orphan-runtime',
      comboKey: '',
      phase: 'running' as const,
      occupancyOnly: true as const,
      mirrorOnly: true as const,
      workerPid: 2_000_000_000,
      daemonPid: 2_000_000_000,
      createdAt: 0,
      heartbeatAt: 0,
      leaseUntil: 0,
    };
    expect(reconcileMirrorOnlyResidues(
      [residue],
      TRAEX_OCCUPANCY_ORPHAN_GRACE_MS + 1,
      roots,
    ).reclaimed).toEqual([]);
  });

  it('keeps shared scans fail-closed on child privacy loss and target drift', () => {
    mockPrivateScope();
    const snapshotsRoot = temp(), combo = join(snapshotsRoot, 'combo');
    mkdirSync(combo);
    const main = join(combo, 'traex');
    writeFileSync(main, 'before');
    writeFileSync(join(combo, 'traex-code-mode-host'), 'helper');
    const p = provider();
    p.listUserPids = vi.fn(() => [process.pid]);
    __setDarwinLibprocProviderForTest(p);
    const canonicalRoot = realpathSync(snapshotsRoot), canonicalCombo = realpathSync(combo);
    const directoryPrivacy = vi.spyOn(darwinRuntimeDirectory, 'isPrivateDarwinRuntimeDirectory')
      .mockImplementation(path => path !== canonicalRoot);
    expect(findProcessesRunningUnderSharedRoots([
      { path: snapshotsRoot, layout: 'publish' },
    ])).toBeUndefined();
    expect(p.listUserPids).not.toHaveBeenCalled();

    directoryPrivacy.mockImplementation(path => path !== canonicalCombo);
    expect(findProcessesRunningUnderSharedRoots([
      { path: snapshotsRoot, layout: 'publish' },
    ])).toBeUndefined();
    expect(p.listUserPids).not.toHaveBeenCalled();

    directoryPrivacy.mockReturnValue(true);
    p.listUserPids = vi.fn(() => {
      // Replace bytes in place but leave a valid main executable. The second
      // plan must reach the stamp comparison rather than failing on a missing file.
      writeFileSync(main, 'after-with-a-different-size');
      return [process.pid];
    });
    expect(findProcessesRunningUnderSharedRoots([
      { path: snapshotsRoot, layout: 'publish' },
    ])).toBeUndefined();
  });

  it('reclaims seventeen expired dead-worker residues through precheck and acquire on Darwin', async () => {
    mockPrivateScope();
    const home = temp(), snapshotsRoot = temp(), publishBase = temp();
    const releaseDir = join(publishBase, 'releases', '1.0.0');
    mkdirSync(releaseDir, { recursive: true });
    writeFileSync(join(releaseDir, 'traex'), 'main');
    writeFileSync(join(releaseDir, 'traex-code-mode-host'), 'helper');
    const resolved = resolveTraexRuntimeDomain(home);
    expect(resolved.kind).toBe('ready');
    if (resolved.kind !== 'ready') return;
    const domain = resolved.domain;
    const now = Date.now(), deadWorkerPid = 2_000_000_000;
    const rows = Array.from({ length: 17 }, (_, index) => ({
      occupantId: `residue-${index}`,
      comboKey: '',
      phase: 'running' as const,
      occupancyOnly: true as const,
      mirrorOnly: true as const,
      workerPid: deadWorkerPid,
      daemonPid: deadWorkerPid,
      createdAt: now - 60 * 60_000,
      heartbeatAt: now - 60 * 60_000,
      leaseUntil: now - 59 * 60_000,
    }));
    const legacyRows = rows.map(row => {
      const copy: Record<string, unknown> = {
        ...row,
        occupantId: `.botmux-relocated:${row.occupantId}`,
      };
      delete copy.mirrorOnly;
      return copy;
    });
    writeFileSync(domain.registryPath, JSON.stringify({ version: 1, occupants: rows }));
    writeFileSync(domain.legacyRegistryPath, JSON.stringify({ version: 1, occupants: legacyRows }));
    const p = provider();
    p.listUserPids = vi.fn(() => [process.pid]);
    __setDarwinLibprocProviderForTest(p);
    // Materialise the actual release so precheck and acquire scan the same
    // production snapshot/version layout as a normal upgraded launch.
    const snapshot = await materializeTraexSnapshot({ releaseDir, snapshotsRoot });
    expect(snapshot.manifest.helper).toBeDefined();
    expect(snapshot.manifest.sourceSignature).toBeDefined();
    const scanRoots = traexMirrorResidueScanRoots({ snapshotsRoot, releaseDir });

    expect(precheckTraexRuntime({
      traeHome: home,
      releaseDir,
      snapshotsRoot,
      now,
    }).state).toBe('free');
    // Advisory precheck does not persist reclamation and needs only one scan
    // for the whole eligible residue set.
    expect(readTraexRuntimeOccupants(domain)).toHaveLength(17);
    expect(p.listUserPids).toHaveBeenCalledTimes(1);

    const decision = await acquireTraexRuntimeStart(domain, {
      occupantId: 'next-start',
      comboKey: 'new-content',
      workerPid: process.pid,
      daemonPid: process.ppid,
      now,
      mirrorResidueScanPaths: scanRoots,
    });
    expect(decision.decision).toBe('start');
    if (decision.decision === 'start') {
      expect(new Set(decision.pruned)).toEqual(new Set(rows.map(row => row.occupantId)));
    }
    expect(readTraexRuntimeOccupants(domain)?.map(row => row.occupantId)).toEqual(['next-start']);
    const legacy = JSON.parse(readFileSync(domain.legacyRegistryPath, 'utf8')) as {
      occupants: Array<{ occupantId: string }>;
    };
    expect(legacy.occupants.map(row => row.occupantId)).toEqual(['.botmux-relocated:next-start']);
    expect(p.listUserPids).toHaveBeenCalledTimes(2);
  });
});

describe.skipIf(!actualDarwin)('Darwin cleanup scope and real native processes', () => {
  it('refuses writable sharing without rewriting permissions', () => {
    const dir = temp();
    expect(isPrivateDarwinRuntimeDirectory(dir)).toBe(true);
    chmodSync(dir, 0o770);
    expect(isPrivateDarwinRuntimeDirectory(dir)).toBe(false);
    expect(findProcessesRunningUnder(dir)).toBeUndefined();
    expect(statSync(dir).mode & 0o777).toBe(0o770);
    mkdirSync(join(dir, 'skills'));
    chmodSync(join(dir, 'skills'), 0o770);
    expect(resolveTraexRuntimeDomain(dir).kind).toBe('uncoordinated');
  });

  it('refuses an extended ACL even when the ordinary mode bits look private', () => {
    const root = temp();
    const skills = join(root, 'skills');
    mkdirSync(skills, { mode: 0o700 });
    execFileSync('/bin/chmod', ['+a', 'everyone allow write', skills]);
    expect(statSync(skills).mode & 0o022).toBe(0);
    expect(isPrivateDarwinRuntimeDirectory(skills)).toBe(false);
    expect(findProcessesRunningUnder(skills)).toBeUndefined();
    expect(resolveTraexRuntimeDomain(root).kind).toBe('uncoordinated');
  });

  it('keeps an exited leader lease when the writer scan is incomplete', async () => {
    const root = temp();
    const domain = resolveTraexRuntimeDomain(root);
    expect(domain.kind).toBe('ready');
    if (domain.kind !== 'ready') return;
    const snapshotDir = join(root, 'snapshot');
    mkdirSync(snapshotDir);
    const p = provider();
    p.listUserPids = () => undefined;
    __setDarwinLibprocProviderForTest(p);
    const request = {
      occupantId: 'old', comboKey: 'content-a', snapshotDir,
      cliPid: 2_147_480_000, workerPid: process.pid, daemonPid: process.ppid,
    };
    expect((await acquireTraexRuntimeStart(domain.domain, request)).decision).toBe('start');
    const occupant = readTraexRuntimeOccupants(domain.domain)![0];
    expect(occupantLiveness(occupant)).toBe('unknown');
    expect(await releaseTraexRuntime(domain.domain, 'old', { requireCliGone: true })).toBe(false);
    expect((await acquireTraexRuntimeStart(domain.domain, {
      occupantId: 'new', comboKey: 'content-b', workerPid: process.pid, daemonPid: process.ppid,
    })).decision).toBe('blocked');
  });

  it.each(['shared', 'directory-replaced', 'target-replaced'] as const)(
    'invalidates directory/file proof changed during the scan (%s)',
    async change => {
      const root = temp(), target = join(root, 'snapshot'), elsewhere = temp();
      mkdirSync(target);
      const binary = join(elsewhere, 'binary');
      writeFileSync(binary, 'old');
      symlinkSync(binary, join(target, 'traex'));
      const domain = resolveTraexRuntimeDomain(root);
      expect(domain.kind).toBe('ready');
      if (domain.kind !== 'ready') return;
      expect((await acquireTraexRuntimeStart(domain.domain, {
        occupantId: 'old', comboKey: 'a', snapshotDir: target, cliPid: 2_147_480_000,
        workerPid: process.pid, daemonPid: process.ppid,
      })).decision).toBe('start');
      const p = provider();
      let changed = false;
      p.listUserPids = () => {
        if (!changed) {
          changed = true;
          if (change === 'shared') chmodSync(target, 0o770);
          if (change === 'directory-replaced') {
            renameSync(target, join(root, 'old-snapshot'));
            mkdirSync(target);
          }
          if (change === 'target-replaced') {
            renameSync(binary, join(elsewhere, 'old-binary'));
            writeFileSync(binary, 'new');
          }
        }
        return [process.pid, 101];
      };
      __setDarwinLibprocProviderForTest(p);
      expect(await releaseTraexRuntime(domain.domain, 'old', { requireCliGone: true })).toBe(false);
      expect(changed).toBe(true);
      expect(readTraexRuntimeOccupants(domain.domain)).toHaveLength(1);
    },
  );

  function nativeSleep(): string {
    // macOS platform binaries cannot reliably be copied/renamed and executed.
    // Build our own small fixture; failure is a test failure, never a skip of
    // the safety assertions this feature needs.
    const binary = join(temp('darwin-native-fixture-'), 'sleep-fixture');
    execFileSync('/usr/bin/clang', ['-x', 'c', '-', '-o', binary], {
      input: '#include <unistd.h>\n#include <stdlib.h>\nint main(int n,char**v){sleep(n>1?(unsigned)atoi(v[1]):60);return 0;}\n',
      encoding: 'utf8', timeout: 20_000, stdio: ['pipe', 'pipe', 'pipe'],
    });
    return binary;
  }

  async function startNative(path: string): Promise<ChildProcess> {
    const child = spawn(path, ['60'], { stdio: 'ignore' });
    children.push(child);
    await once(child, 'spawn');
    return child;
  }

  async function stop(child: ChildProcess): Promise<void> {
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
  }

  it('finds a live main/helper and hardlink alias, then proves no writer after exit', async () => {
    const root = temp(), outside = temp();
    const main = join(root, 'traex'), helper = join(root, 'traex-code-mode-host');
    const binary = nativeSleep();
    copyFileSync(binary, main); copyFileSync(binary, helper);
    const alias = join(outside, 'alias');
    linkSync(main, alias);
    const a = await startNative(alias), b = await startNative(helper);
    await vi.waitFor(() => expect(findProcessesRunningUnder(root)).toEqual(expect.arrayContaining([a.pid, b.pid])), { timeout: 10_000 });
    const linked = join(outside, 'linked-root');
    symlinkSync(root, linked);
    expect(findProcessesRunningUnder(linked)).toEqual(expect.arrayContaining([a.pid, b.pid]));
    expect(findProcessesRunningUnder(join(root, 'missing'))).toBeUndefined();
    const domain = resolveTraexRuntimeDomain(root);
    expect(domain.kind).toBe('ready');
    if (domain.kind !== 'ready') return;
    expect((await acquireTraexRuntimeStart(domain.domain, {
      occupantId: 'native', comboKey: 'content', snapshotDir: root,
      cliPid: a.pid, cliStart: readProcessStartIdentity(a.pid!), workerPid: process.pid, daemonPid: process.ppid,
    })).decision).toBe('start');
    await stop(a);
    expect(findProcessesRunningUnder(root)).toContain(b.pid);
    expect(await releaseTraexRuntime(domain.domain, 'native', { requireCliGone: true })).toBe(false);
    await stop(b);
    await vi.waitFor(() => expect(findProcessesRunningUnder(root)).toEqual([]), { timeout: 10_000 });
    expect(await releaseTraexRuntime(domain.domain, 'native', { requireCliGone: true })).toBe(true);
  }, 30_000);

  it('never replaces a damaged snapshot while its native writer is alive', async () => {
    const root = temp(), releaseDir = join(root, 'release'), snapshotsRoot = join(root, 'snapshots');
    mkdirSync(releaseDir);
    copyFileSync(nativeSleep(), join(releaseDir, 'traex'));
    const snapshot = await materializeTraexSnapshot({ releaseDir, snapshotsRoot });
    const child = await startNative(snapshot.traexPath);
    await vi.waitFor(() => expect(findProcessesRunningUnder(snapshot.dir)).toContain(child.pid), { timeout: 10_000 });
    const birth = readProcessStartIdentity(child.pid!);
    unlinkSync(join(snapshot.dir, '.complete'));
    await expect(materializeTraexSnapshot({ releaseDir, snapshotsRoot })).rejects.toThrow(/live writer|unprovable/);
    expect(readProcessStartIdentity(child.pid!)).toBe(birth);
    expect(existsSync(join(snapshot.dir, '.complete'))).toBe(false);
    await stop(child);
    await vi.waitFor(() => expect(findProcessesRunningUnder(snapshot.dir)).toEqual([]), { timeout: 10_000 });
    const repaired = await materializeTraexSnapshot({ releaseDir, snapshotsRoot });
    expect(readFileSync(repaired.traexPath)).toEqual(readFileSync(join(releaseDir, 'traex')));
    expect(realpathSync(repaired.dir)).toBe(realpathSync(snapshot.dir));
  }, 30_000);
});
