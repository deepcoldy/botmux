import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  __setDarwinLibprocProviderForTest,
  __setForceNodeBunBridgeForTest,
  DARWIN_ESRCH,
  DARWIN_SZOMB,
  darwinReadLiveProcessBsdInfo,
  darwinRunPeerSocketScanPass,
  NODE_BUN_BRIDGE_SCRIPT,
  type DarwinPeerScanBatchTarget,
} from '../src/utils/darwin-libproc.js';

const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
const originalBunBin = process.env.BUN_BIN;
const cleanupDirs: string[] = [];

function setPlatformForTest(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', {
    value: platform,
    configurable: true,
    enumerable: originalPlatformDescriptor.enumerable,
    writable: originalPlatformDescriptor.writable,
  });
}

function createFakeBridge(): { bin: string; log: string } {
  const dir = mkdtempSync(join(tmpdir(), 'darwin-fake-bridge-'));
  cleanupDirs.push(dir);
  const bin = join(dir, 'fake-bun.js');
  const log = join(dir, 'calls.log');
  writeFileSync(log, '');
  const source = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const bsdIdx = args.lastIndexOf('bsd');
if (bsdIdx !== -1) {
  const pid = Number(args[bsdIdx + 1]);
  const zombie = args[bsdIdx + 2] === '1';
  fs.appendFileSync(${JSON.stringify(log)}, 'bsd\\n');
  console.log(JSON.stringify({
    pid, ppid: 100, uid: 501, status: zombie ? 5 : 2, comm: 'node', name: 'node',
    startTvsec: String(1700000000n + BigInt(pid)), startTvusec: '123456',
  }));
} else {
const op = args.at(-2);
const pid = Number(args.at(-1));
fs.appendFileSync(${JSON.stringify(log)}, op + '\\n');
if (op === 'scan-peers') {
  const tuples = JSON.parse(args.at(-1));
  console.log(JSON.stringify(tuples.map(() => ({
    pcbs: ['43962'],
    holders: [{ pid: 301, pcb: '43962', shared: false, procStart: '1700000301.123456' }],
  }))));
} else {
  console.log('null');
}
}
`;
  writeFileSync(bin, source, { mode: 0o755 });
  chmodSync(bin, 0o755);
  return { bin, log };
}

function callLog(path: string): string[] {
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean);
}

function makeTarget(): DarwinPeerScanBatchTarget {
  return { clientPort: 51_001, serverPort: 7_956, pcbs: new Set(), holdersByPid: new Map() };
}

afterEach(() => {
  __setDarwinLibprocProviderForTest(null);
  __setForceNodeBunBridgeForTest(false);
  Object.defineProperty(process, 'platform', originalPlatformDescriptor);
  if (originalBunBin === undefined) delete process.env.BUN_BIN;
  else process.env.BUN_BIN = originalBunBin;
  for (const dir of cleanupDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'darwin' || process.platform === 'win32')('cache-only Darwin Node bridge behavior', () => {
  it('attempts the bridge even when libSystem has no filesystem copy', () => {
    const bridge = createFakeBridge();
    setPlatformForTest('darwin');
    __setDarwinLibprocProviderForTest(null);
    __setForceNodeBunBridgeForTest(true);
    process.env.BUN_BIN = bridge.bin;

    // This host has no /usr/lib/libSystem.B.dylib. The old existsSync gate
    // returned before executing the fake bridge; dyld itself is mocked away.
    expect(darwinReadLiveProcessBsdInfo(301)).toMatchObject({
      pid: 301,
      ppid: 100,
      startTvsec: 1_700_000_301n,
      startTvusec: 123_456n,
    });
    expect(callLog(bridge.log)).toEqual(['bsd']);
  });

  it('threads includeZombie through the public Node wrapper to the bridge arg', () => {
    const bridge = createFakeBridge();
    setPlatformForTest('darwin');
    __setDarwinLibprocProviderForTest(null);
    __setForceNodeBunBridgeForTest(true);
    process.env.BUN_BIN = bridge.bin;

    // Default (no zombie flag): bridge is told '0' and returns a live row.
    expect(darwinReadLiveProcessBsdInfo(301)).toMatchObject({ pid: 301, status: 2 });
    // includeZombie: wrapper tells the bridge '1'; the fake libproc returns SZOMB
    // and the wrapper retains it instead of filtering it out.
    expect(darwinReadLiveProcessBsdInfo(301, { includeZombie: true }))
      .toMatchObject({ pid: 301, status: DARWIN_SZOMB });
    expect(callLog(bridge.log)).toEqual(['bsd', 'bsd']);
  });

  it('uses holder birth tokens returned by the async scan without another bridge call', async () => {
    const bridge = createFakeBridge();
    setPlatformForTest('darwin');
    __setDarwinLibprocProviderForTest(null);
    __setForceNodeBunBridgeForTest(true);
    process.env.BUN_BIN = bridge.bin;
    const target = makeTarget();

    await expect(darwinRunPeerSocketScanPass([target], {
      sliceMs: 0,
      budgetMs: 5_000,
      yieldToEventLoop: () => new Promise(resolve => setImmediate(resolve)),
    })).resolves.toBe('completed');
    expect(target.holdersByPid.get(301)).toMatchObject({
      procStart: '1700000301.123456',
      shared: false,
    });
    expect(callLog(bridge.log)).toEqual(['scan-peers']);
  });
});

function executeEmbeddedBridgeAtFdLimit(options: {
  shortFinalRead: boolean;
  estimated?: number;
  changeRecheck?: boolean;
}): {
  logs: string[];
  thrown: unknown;
} {
  const { shortFinalRead, estimated = 4 * 1024 * 1024 - 256, changeRecheck = false } = options;
  const logs: string[] = [];
  const htons = (port: number) => ((port & 0xff) << 8) | ((port >>> 8) & 0xff);
  let socketReads = 0;
  const symbols = {
    proc_listpids: (_type: number, _typeinfo: number, buffer: Uint8Array | null, _size: number) => {
      if (!buffer) return 4;
      new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength).setInt32(0, 301, true);
      return 4;
    },
    proc_pidinfo: (_pid: number, flavor: number, _arg: bigint, buffer: Uint8Array | null, _size: number) => {
      if (flavor === 3) {
        if (!buffer) return 136;
        const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
        view.setUint32(4, 2, true);
        view.setUint32(16, 100, true);
        view.setUint32(20, 501, true);
        view.setBigUint64(120, 1_700_000_301n, true);
        view.setBigUint64(128, 123_456n, true);
        return 136;
      }
      if (!buffer) return estimated;
      const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      view.setInt32(0, 4, true);
      view.setUint32(4, 2, true);
      if (shortFinalRead && buffer.byteLength === 8 * 1024 * 1024) return buffer.byteLength - 8;
      return buffer.byteLength;
    },
    proc_pidfdinfo: (_pid: number, _fd: number, _flavor: number, buffer: Uint8Array, _size: number) => {
      socketReads++;
      const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      view.setBigUint64(168, changeRecheck && socketReads === 2 ? 0xabcdn : 0xabban, true);
      view.setInt32(256, 2, true);
      view.setInt32(264, htons(7_956), true);
      view.setInt32(268, htons(51_001), true);
      view.setInt32(344, 4, true);
      return 792;
    },
    proc_pidpath: () => 0,
    sysctl: () => -1,
  };
  const source = NODE_BUN_BRIDGE_SCRIPT.replace("import { dlopen, ptr, toArrayBuffer } from 'bun:ffi';", '');
  expect(source).not.toContain('import { dlopen');
  const fakeProcess = {
    argv: ['node', 'scan-peers', JSON.stringify([{ clientPort: 51_001, serverPort: 7_956 }])],
    exit: (code: number) => { throw { exitCode: code }; },
  };
  let thrown: unknown;
  try {
    new Function('dlopen', 'ptr', 'toArrayBuffer', 'process', 'console', 'Buffer', source)(
      () => ({ symbols }),
      (buffer: unknown) => buffer,
      undefined,
      fakeProcess,
      { log: (line: unknown) => logs.push(String(line)) },
      Buffer,
    );
  } catch (error) {
    thrown = error;
  }
  return { logs, thrown };
}

function executeEmbeddedBridgeParents(options: {
  strict: boolean;
  pids: number[];
  pidPasses?: number[][];
  rootPids?: number[];
  readParent: (pid: number, errnoView: Int32Array) => { ppid: number; status: number } | { got: number; errno?: number };
  exposeErrno?: boolean;
}): {
  logs: string[];
  thrown: unknown;
  enumerationCount: number;
} {
  const { strict, pids, pidPasses, rootPids = [100], readParent, exposeErrno = true } = options;
  const logs: string[] = [];
  const errnoBuf = new ArrayBuffer(4);
  const errnoView = new Int32Array(errnoBuf);
  let activePids = pids;
  let enumerationCount = 0;
  const symbols = {
    __error: exposeErrno ? () => errnoBuf : undefined,
    proc_listpids: (_type: number, _typeinfo: number, buffer: Uint8Array | null, _size: number) => {
      if (!buffer) {
        activePids = pidPasses?.[Math.min(enumerationCount, pidPasses.length - 1)] ?? pids;
        enumerationCount++;
        return activePids.length * 4;
      }
      const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      activePids.forEach((pid, idx) => view.setInt32(idx * 4, pid, true));
      return activePids.length * 4;
    },
    proc_pidinfo: (pid: number, flavor: number, _arg: bigint, buffer: Uint8Array | null, _size: number) => {
      if (flavor !== 13 || !buffer) return 0;
      const res = readParent(pid, errnoView);
      if ('got' in res) {
        if (res.errno !== undefined) errnoView[0] = res.errno;
        return res.got;
      }
      const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      view.setUint32(4, res.ppid, true);
      view.setUint32(12, res.status, true);
      return 64;
    },
    proc_pidfdinfo: () => 0,
    proc_pidpath: () => 0,
    sysctl: () => -1,
  };
  const source = NODE_BUN_BRIDGE_SCRIPT.replace("import { dlopen, ptr, toArrayBuffer } from 'bun:ffi';", '');
  expect(source).not.toContain('import { dlopen');
  const fakeProcess = {
    argv: ['node', 'parents', strict ? '1' : '0', JSON.stringify(rootPids)],
    exit: (code: number) => { throw { exitCode: code }; },
  };
  let thrown: unknown;
  try {
    new Function('dlopen', 'ptr', 'toArrayBuffer', 'process', 'console', 'Buffer', source)(
      () => ({ symbols }),
      (buffer: unknown) => buffer,
      exposeErrno ? (ptrBuf: ArrayBuffer) => ptrBuf : undefined,
      fakeProcess,
      { log: (line: unknown) => logs.push(String(line)) },
      Buffer,
    );
  } catch (error) {
    thrown = error;
  }
  return { logs, thrown, enumerationCount };
}

describe('embedded Node bridge maximum FD buffer boundary', () => {
  it('fails the scan when the maximum-sized table is still full', () => {
    const result = executeEmbeddedBridgeAtFdLimit({ shortFinalRead: false });
    expect(result.thrown).toEqual({ exitCode: 0 });
    expect(result.logs).toEqual(['null']);
  });

  it('parses a short final read and carries the holder microsecond birth token', () => {
    const result = executeEmbeddedBridgeAtFdLimit({ shortFinalRead: true });
    expect(result.thrown).toBeUndefined();
    expect(result.logs).toHaveLength(1);
    const rows = JSON.parse(result.logs[0]);
    expect(rows[0].pcbs).toEqual(['43962']);
    expect(rows[0].holders).toEqual([{
      pid: 301,
      pcb: '43962',
      shared: false,
      procStart: '1700000301.123456',
    }]);
  });

  it.each([3 * 1024 * 1024, 8 * 1024 * 1024 + 123])(
    'clamps non-power-of-two and over-limit estimates before rejecting a full table (estimate=%d)',
    (estimated) => {
      const result = executeEmbeddedBridgeAtFdLimit({ shortFinalRead: false, estimated });
      expect(result.thrown).toEqual({ exitCode: 0 });
      expect(result.logs).toEqual(['null']);
    },
  );

  it('rejects a socket whose connection fields change on the bracketed second read', () => {
    const result = executeEmbeddedBridgeAtFdLimit({ shortFinalRead: true, changeRecheck: true });
    expect(result.thrown).toEqual({ exitCode: 0 });
    expect(result.logs).toEqual(['null']);
  });
});

describe('embedded Node bridge strict parents enumeration', () => {
  it('ignores unrelated ESRCH and SZOMB exits while keeping live processes', () => {
    const result = executeEmbeddedBridgeParents({
      strict: true,
      pids: [100, 101, 200, 201],
      readParent: (pid) => {
        if (pid === 100) return { ppid: 1, status: 2 };
        if (pid === 101) return { ppid: 100, status: 2 };
        if (pid === 200) return { got: 0, errno: DARWIN_ESRCH };
        return { ppid: 1, status: DARWIN_SZOMB };
      },
    });
    expect(result.thrown).toBeUndefined();
    expect(JSON.parse(result.logs[0])).toEqual([[100, 1], [101, 100]]);
  });

  it.each([
    ['EPERM (1)', { got: 0, errno: 1 }],
    ['EACCES (13)', { got: 0, errno: 13 }],
    ['zero errno', { got: 0, errno: 0 }],
    ['short read', { got: 32, errno: DARWIN_ESRCH }],
  ])('fails closed when strict parent enumeration hits %s', (_label, failure) => {
    const result = executeEmbeddedBridgeParents({
      strict: true,
      pids: [100, 200],
      readParent: (pid) => (pid === 100 ? { ppid: 1, status: 2 } : failure),
    });
    expect(result.thrown).toEqual({ exitCode: 0 });
    expect(result.logs).toEqual(['null']);
  });

  it('fails closed when errno inspection is unavailable even if proc_pidinfo returns 0', () => {
    const result = executeEmbeddedBridgeParents({
      strict: true,
      pids: [100, 200],
      exposeErrno: false,
      readParent: (pid) => (pid === 100 ? { ppid: 1, status: 2 } : { got: 0, errno: DARWIN_ESRCH }),
    });
    expect(result.thrown).toEqual({ exitCode: 0 });
    expect(result.logs).toEqual(['null']);
  });

  it('re-reads children reparented onto a live subreaper when their parent exits mid-scan', () => {
    let readsOf300 = 0;
    const result = executeEmbeddedBridgeParents({
      strict: true,
      // 300 is scanned while parent 200 is still alive, then 200 exits with ESRCH
      // and the kernel reparents 300 onto live subreaper 100.
      pids: [100, 300, 200],
      readParent: (pid) => {
        if (pid === 100) return { ppid: 1, status: 2 };
        if (pid === 200) return { got: 0, errno: DARWIN_ESRCH };
        readsOf300++;
        return readsOf300 === 1 ? { ppid: 200, status: 2 } : { ppid: 100, status: 2 };
      },
    });
    expect(result.thrown).toBeUndefined();
    // Two reads repair the orphan in pass 1; pass 2 confirms the root lineage is stable.
    expect(readsOf300).toBe(3);
    expect(JSON.parse(result.logs[0])).toEqual([[100, 1], [300, 100]]);
  });

  it('re-enumerates after an exit until the session lineage stabilizes and discovers a newly adopted child', () => {
    const result = executeEmbeddedBridgeParents({
      strict: true,
      pids: [100, 200],
      pidPasses: [[100, 200], [100, 300], [100, 300]],
      rootPids: [100],
      readParent: (pid) => {
        if (pid === 100) return { ppid: 1, status: 2 };
        if (pid === 200) return { got: 0, errno: DARWIN_ESRCH };
        return { ppid: 100, status: 2 };
      },
    });
    expect(result.thrown).toBeUndefined();
    expect(result.enumerationCount).toBe(3);
    expect(JSON.parse(result.logs[0])).toEqual([[100, 1], [300, 100]]);
  });

  it('fails closed after bounded re-enumeration when the session lineage never stabilizes', () => {
    const pidPasses = Array.from({ length: 16 }, (_, round) => [
      ...Array.from({ length: round + 2 }, (_, index) => 100 + index),
      900,
    ]);
    const result = executeEmbeddedBridgeParents({
      strict: true,
      pids: pidPasses[0],
      pidPasses,
      rootPids: [100],
      readParent: (pid) => {
        if (pid === 100) return { ppid: 1, status: 2 };
        if (pid === 900) return { got: 0, errno: DARWIN_ESRCH };
        return { ppid: 100, status: 2 };
      },
    });
    expect(result.thrown).toEqual({ exitCode: 0 });
    expect(result.logs).toEqual(['null']);
    expect(result.enumerationCount).toBe(16);
  });

  it('fails closed when an orphan keeps reporting a dead parent or fails re-read with EPERM', () => {
    const stuck = executeEmbeddedBridgeParents({
      strict: true,
      pids: [100, 300, 200],
      readParent: (pid) => {
        if (pid === 100) return { ppid: 1, status: 2 };
        if (pid === 200) return { got: 0, errno: DARWIN_ESRCH };
        return { ppid: 200, status: 2 };
      },
    });
    expect(stuck.thrown).toEqual({ exitCode: 0 });
    expect(stuck.logs).toEqual(['null']);

    let readsOf300 = 0;
    const eperm = executeEmbeddedBridgeParents({
      strict: true,
      pids: [100, 300, 200],
      readParent: (pid) => {
        if (pid === 100) return { ppid: 1, status: 2 };
        if (pid === 200) return { got: 0, errno: DARWIN_ESRCH };
        readsOf300++;
        return readsOf300 === 1 ? { ppid: 200, status: 2 } : { got: 0, errno: 1 };
      },
    });
    expect(eperm.thrown).toEqual({ exitCode: 0 });
    expect(eperm.logs).toEqual(['null']);
  });
});

function executeEmbeddedBridgeBsd(argvTail: string[]): { logs: string[]; args: bigint[]; thrown: unknown } {
  const logs: string[] = [];
  const args: bigint[] = [];
  const symbols = {
    proc_pidinfo: (_pid: number, flavor: number, arg: bigint, buffer: Uint8Array | null, size: number) => {
      if (flavor !== 3) return 0;
      args.push(arg);
      // Model XNU's zombie gate: arg 0 cannot resolve a zombie (proc_find
      // fails, no proc_find_zombref) -> ESRCH/short read; nonzero arg returns it.
      if (arg === 0n) return 0;
      if (!buffer) return size;
      const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
      view.setUint32(4, DARWIN_SZOMB, true);
      view.setUint32(16, 100, true);
      view.setUint32(20, 501, true);
      view.setBigUint64(120, 1_700_000_301n, true);
      view.setBigUint64(128, 123_456n, true);
      return 136;
    },
    proc_pidfdinfo: () => 0,
    proc_listpids: () => 0,
    proc_pidpath: () => 0,
    sysctl: () => -1,
  };
  const source = NODE_BUN_BRIDGE_SCRIPT.replace("import { dlopen, ptr, toArrayBuffer } from 'bun:ffi';", '');
  const fakeProcess = { argv: ['node', ...argvTail], exit: (code: number) => { throw { exitCode: code }; } };
  let thrown: unknown;
  try {
    new Function('dlopen', 'ptr', 'toArrayBuffer', 'process', 'console', 'Buffer', source)(
      () => ({ symbols }),
      (buffer: unknown) => buffer,
      undefined,
      fakeProcess,
      { log: (line: unknown) => logs.push(String(line)) },
      Buffer,
    );
  } catch (error) {
    thrown = error;
  }
  return { logs, args, thrown };
}

describe('embedded Node bridge bsd zombie argument', () => {
  it('passes a nonzero arg and reads the zombie row only when the flag is set', () => {
    const withFlag = executeEmbeddedBridgeBsd(['bsd', '301', '1']);
    expect(withFlag.thrown).toBeUndefined();
    expect(withFlag.args).toHaveLength(1);
    // The XNU contract is "arg != 0"; don't pin the internal constant value.
    expect(withFlag.args[0] > 0n).toBe(true);
    expect(JSON.parse(withFlag.logs[0])).toMatchObject({ pid: 301, status: DARWIN_SZOMB });

    const withoutFlag = executeEmbeddedBridgeBsd(['bsd', '301', '0']);
    expect(withoutFlag.args).toEqual([0n]);
    // The fake libproc models the kernel: arg 0 yields no zombie row -> null.
    expect(withoutFlag.logs).toEqual(['null']);
  });
});
