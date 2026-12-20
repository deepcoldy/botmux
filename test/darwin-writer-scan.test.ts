import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  __setDarwinLibprocProviderForTest,
  __setForceNodeBunBridgeForTest,
  collectDarwinExecutableImage,
  collectDarwinUserExecutableImages,
  parseDarwinExecutableVnode,
  DARWIN_PROC_REGIONWITHPATHINFO_SIZE,
  NODE_BUN_BRIDGE_SCRIPT,
  type DarwinLibprocProvider,
  type DarwinProcessBsdInfo,
} from '../src/utils/darwin-libproc.js';
const uid = process.geteuid?.() ?? 501;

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

afterEach(() => {
  __setDarwinLibprocProviderForTest(null);
  __setForceNodeBunBridgeForTest(false);
  vi.restoreAllMocks();
});

describe('Darwin mapped vnode evidence', () => {
  function encoded(): Uint8Array {
    const buf = new Uint8Array(DARWIN_PROC_REGIONWITHPATHINFO_SIZE);
    const view = new DataView(buf.buffer);
    view.setBigUint64(88, 16_384n, true);
    view.setUint32(96, 16_777_233, true);
    view.setUint16(100, 0o100755, true);
    view.setUint16(102, 1, true);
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

  it('allows only a stable unlinked mapping to survive loss of proc_pidpath for a single observed process', () => {
    const p = provider();
    const buf = encoded();
    p.readExecutableVnode = () => parseDarwinExecutableVnode(buf);
    p.readProcessPath = () => undefined;
    const observe = () => collectDarwinExecutableImage(p, 101, uid, { allowUnlinked: true });
    expect(observe()).toBeUndefined();
    new DataView(buf.buffer).setUint16(102, 0, true);
    expect(observe()).toMatchObject({ unlinked: true, pid: 101, ino: '9007199254740993' });
    expect(collectDarwinExecutableImage(p, 101, uid)).toBeUndefined();
    expect(collectDarwinUserExecutableImages(p, uid, 999, () => false)).toBeUndefined();
    p.readProcessPath = () => '/other/program';
    expect(observe()).toBeUndefined();
    p.readProcessPath = () => undefined;
    let reads = 0;
    p.readExecutableVnode = () => ({ ...parseDarwinExecutableVnode(buf)!, ino: String(++reads) });
    expect(observe()).toBeUndefined();
    p.readExecutableVnode = () => {
      const evidence = parseDarwinExecutableVnode(buf);
      new DataView(buf.buffer).setUint16(102, 1, true);
      return evidence;
    };
    expect(observe()).toBeUndefined();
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
  it.each(['complete', 'unreadable', 'reused', 'reexecuted', 'zombie', 'partial-list', 'missing-caller',
    'unlinked', 'linked-no-path', 'relinked', 'strict'] as const)(
    'preserves %s evidence through the embedded bridge',
    scenario => {
      let bsdReads = 0;
      let vnodeReads = 0;
      const missingPath = ['unlinked', 'linked-no-path', 'relinked', 'strict'].includes(scenario);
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
          const unlinked = scenario === 'unlinked' || scenario === 'strict' || (scenario === 'relinked' && vnodeReads++ === 0);
          view.setUint16(102, unlinked ? 0 : 1, true);
          view.setBigUint64(104, scenario === 'reexecuted' ? BigInt(++vnodeReads) : 9_007_199_254_740_993n, true);
          view.setInt32(232, 1, true);
          buffer.set(Buffer.from('/fixture/traex'), 248);
          return 1272;
        },
        proc_pidpath: (_pid: number, buffer: Uint8Array) => {
          if (missingPath) return 0;
          const path = Buffer.from('/fixture/traex');
          buffer.set(path);
          return path.length;
        },
      };
      const outputs: string[] = [];
      const run = new Function('dlopen', 'ptr', 'process', 'console',
        NODE_BUN_BRIDGE_SCRIPT.replace(/^import \{[^}]*\} from 'bun:ffi';$/m, ''));
      if (missingPath) {
        expect(() => run(() => ({ symbols }), (buffer: Uint8Array) => buffer, {
          argv: ['node', 'image', String(uid), '101', ...(scenario === 'strict' ? [] : ['allow-unlinked'])],
          geteuid: () => uid, exit: () => { throw new Error('image done'); },
        }, { log: (text: string) => outputs.push(text) })).toThrow('image done');
        expect(JSON.parse(outputs[0])).toEqual(scenario === 'unlinked'
          ? expect.objectContaining({ pid: 101, unlinked: true, ino: '9007199254740993' }) : null);
        return;
      }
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
