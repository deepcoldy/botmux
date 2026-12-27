import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  __setDarwinLibprocProviderForTest,
  __setForceNodeBunBridgeForTest,
  collectDarwinExecutableImage,
  collectDarwinUserExecutableImages,
  DARWIN_ESRCH,
  DARWIN_PROC_BSDINFO_SIZE,
  DARWIN_PROC_BSDSHORTINFO_SIZE,
  DARWIN_SOCKET_FDINFO_SIZE,
  DARWIN_SOCKINFO_TCP,
  DARWIN_SZOMB,
  DARWIN_TCPS_ESTABLISHED,
  darwinListLiveProcessParents,
  darwinReadExecutableImage,
  darwinReadLiveProcessBsdInfo,
  darwinReadParentPid,
  darwinReadProcessArgsAndEnv,
  darwinReadProcessLstart,
  darwinReadProcessPath,
  darwinReadProcessStartIdentity,
  darwinReadProcessStdioIdentity,
  darwinRunPeerSocketScanPass,
  formatDarwinProcessLstart,
  NODE_BUN_BRIDGE_SCRIPT,
  parseDarwinProcArgs2,
  parseDarwinProcessBsdInfo,
  parseDarwinProcessParentInfo,
  parseDarwinSocketFdInfo,
  readDarwinFdBufferWithCap,
  readPosixSystemTimeZone,
  type DarwinLibprocProvider,
  type DarwinPeerScanBatchTarget,
  type DarwinProcessBsdInfo,
  type DarwinSocketFdEntry,
} from '../src/utils/darwin-libproc.js';

const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
const originalBunBin = process.env.BUN_BIN;
const originalPath = process.env.PATH;
const originalHome = process.env.HOME;
const originalCwd = process.cwd();
const cleanupDirs: string[] = [];

function setPlatformForTest(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', {
    value: platform,
    configurable: true,
    enumerable: originalPlatformDescriptor.enumerable,
    writable: originalPlatformDescriptor.writable,
  });
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function writeExecutableShScript(filePath: string, body: string): void {
  writeFileSync(filePath, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  chmodSync(filePath, 0o755);
}

function makeTarget(clientPort = 51_001, serverPort = 7_956): DarwinPeerScanBatchTarget {
  return { clientPort, serverPort, pcbs: new Set(), holdersByPid: new Map() };
}

function makeBsdInfo(pid: number, overrides: Partial<DarwinProcessBsdInfo> = {}): DarwinProcessBsdInfo {
  return {
    pid,
    ppid: 100,
    uid: 501,
    status: 2,
    comm: 'fixture',
    name: 'fixture',
    startTvsec: 1_700_000_000n + BigInt(pid),
    startTvusec: 123_456n,
    ...overrides,
  };
}

function makeTcpSocket(fd: number, overrides: Partial<DarwinSocketFdEntry> = {}): DarwinSocketFdEntry {
  return {
    fd,
    shared: false,
    inode: 9_001n,
    pcb: 0xabc1n,
    family: 2,
    kind: DARWIN_SOCKINFO_TCP,
    localPort: 51_001,
    remotePort: 7_956,
    tcpState: DARWIN_TCPS_ESTABLISHED,
    ...overrides,
  };
}

function buildProcArgs2Raw(input: {
  execPath: string;
  argv: string[];
  env: string[];
  terminateLastEnv?: boolean;
}): Uint8Array {
  const enc = new TextEncoder();
  const execBytes = enc.encode(input.execPath);
  const execWithNul = execBytes.length + 1;
  const alignedExecBytes = (execWithNul + 7) & ~7;
  const chunks: number[] = [0, 0, 0, 0, ...execBytes, 0];
  for (let i = execWithNul; i < alignedExecBytes; i++) chunks.push(0);
  for (const arg of input.argv) chunks.push(...enc.encode(arg), 0);
  input.env.forEach((entry, idx) => {
    chunks.push(...enc.encode(entry));
    const isLast = idx === input.env.length - 1;
    if (!isLast || input.terminateLastEnv !== false) chunks.push(0);
  });
  if (input.terminateLastEnv !== false) chunks.push(0);
  const out = Uint8Array.from(chunks);
  new DataView(out.buffer).setInt32(0, input.argv.length, true);
  return out;
}

function runEmbeddedBridge(options: {
  argv: string[];
  symbols: Record<string, (...args: any[]) => any>;
  geteuid?: () => number;
  kill?: (pid: number, sig: number) => void;
  errnoBuf?: ArrayBuffer;
}): { logs: string[]; thrown: unknown } {
  const logs: string[] = [];
  const source = NODE_BUN_BRIDGE_SCRIPT.replace("import { dlopen, ptr, toArrayBuffer } from 'bun:ffi';", '');
  const fakeProcess = {
    argv: ['node', ...options.argv],
    geteuid: options.geteuid ?? (() => 501),
    kill: options.kill ?? (() => {}),
    exit: (code: number) => { throw { exitCode: code }; },
  };
  let thrown: unknown;
  try {
    new Function('dlopen', 'ptr', 'toArrayBuffer', 'process', 'console', 'Buffer', source)(
      () => ({ symbols: options.symbols }),
      (buf: unknown) => buf,
      options.errnoBuf ? (ptrBuf: ArrayBuffer) => ptrBuf : undefined,
      fakeProcess,
      { log: (line: unknown) => logs.push(String(line)) },
      Buffer,
    );
  } catch (error) {
    thrown = error;
  }
  return { logs, thrown };
}

afterEach(() => {
  __setDarwinLibprocProviderForTest(null);
  __setForceNodeBunBridgeForTest(false);
  Object.defineProperty(process, 'platform', originalPlatformDescriptor);
  if (process.cwd() !== originalCwd) process.chdir(originalCwd);
  if (originalBunBin === undefined) delete process.env.BUN_BIN;
  else process.env.BUN_BIN = originalBunBin;
  if (originalPath === undefined) delete process.env.PATH;
  else process.env.PATH = originalPath;
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  for (const dir of cleanupDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('32-bit C ABI integer bounds across parsers, providers, wrappers, and embedded bridge', () => {
  const overflowPids = [0x8000_0000, 0xffff_ffff, 0x1_0000_0000, 0x1_0000_0001, Number.MAX_SAFE_INTEGER];
  const overflowFds = [-1, 0x8000_0000, 0xffff_ffff, 0x1_0000_0000];
  const overflowUids = [-1, 0x1_0000_0000, Number.MAX_SAFE_INTEGER];

  it('rejects PIDs and FDs outside signed 32-bit bounds in binary parsers', () => {
    const bsdBuf = new Uint8Array(DARWIN_PROC_BSDINFO_SIZE);
    const shortBuf = new Uint8Array(DARWIN_PROC_BSDSHORTINFO_SIZE);
    const sockBuf = new Uint8Array(DARWIN_SOCKET_FDINFO_SIZE);

    for (const badPid of overflowPids) {
      expect(parseDarwinProcessBsdInfo(badPid, bsdBuf)).toBeUndefined();
      expect(parseDarwinProcessParentInfo(badPid, shortBuf)).toBeUndefined();
    }
    for (const badFd of overflowFds) {
      expect(parseDarwinSocketFdInfo(badFd, sockBuf)).toBeUndefined();
    }
    // Maximum valid signed 32-bit PID and FD remain accepted.
    expect(parseDarwinProcessBsdInfo(0x7fff_ffff, bsdBuf)?.pid).toBe(0x7fff_ffff);
    expect(parseDarwinProcessParentInfo(0x7fff_ffff, shortBuf)?.pid).toBe(0x7fff_ffff);
    expect(parseDarwinSocketFdInfo(0x7fff_ffff, sockBuf)?.fd).toBe(0x7fff_ffff);
  });

  it('blocks out-of-range PID/FD/UID values at public wrappers before reaching provider', () => {
    setPlatformForTest('darwin');
    const provider: DarwinLibprocProvider = {
      listAllPids: vi.fn(() => [100]),
      listUserPids: vi.fn(() => [100, 101]),
      readExecutableVnode: vi.fn(() => ({ path: '/bin/ok', dev: '1', ino: '2' })),
      readProcessBsdInfo: vi.fn(pid => makeBsdInfo(pid)),
      readProcessParentInfo: vi.fn(pid => ({ pid, ppid: 1, status: 2 })),
      listProcessSocketFds: vi.fn(() => []),
      readProcessSocketFdInfo: vi.fn((_pid, fd) => makeTcpSocket(fd)),
      readProcessPipeFdIdentity: vi.fn(() => 'pipe:123'),
      readProcessPath: vi.fn(() => '/bin/ok'),
      readProcessArgsAndEnv: vi.fn(() => ({ execPath: '/bin/ok', argv: ['/bin/ok'], env: {} })),
    };
    __setDarwinLibprocProviderForTest(provider);

    for (const badPid of overflowPids) {
      expect(darwinReadLiveProcessBsdInfo(badPid)).toBeUndefined();
      expect(darwinReadProcessPath(badPid)).toBeUndefined();
      expect(darwinReadProcessArgsAndEnv(badPid)).toBeUndefined();
      expect(darwinReadProcessStartIdentity(badPid)).toBeUndefined();
      expect(darwinReadProcessLstart(badPid, 'UTC0')).toBeUndefined();
      expect(darwinReadParentPid(badPid)).toBeUndefined();
      expect(darwinReadExecutableImage(badPid)).toBeUndefined();
      expect(darwinReadProcessStdioIdentity(badPid, 3)).toBeUndefined();
      expect(collectDarwinExecutableImage(provider, badPid, 501)).toBeUndefined();
      expect(collectDarwinUserExecutableImages(provider, 501, badPid, () => false)).toBeUndefined();
      expect(darwinListLiveProcessParents({ strict: true, roots: [badPid] })).toBeUndefined();
    }
    for (const badFd of overflowFds) {
      expect(darwinReadProcessStdioIdentity(301, badFd)).toBeUndefined();
    }
    for (const badUid of overflowUids) {
      expect(collectDarwinExecutableImage(provider, 301, badUid)).toBeUndefined();
      expect(collectDarwinUserExecutableImages(provider, badUid, 301, () => false)).toBeUndefined();
    }

    expect(provider.listAllPids).not.toHaveBeenCalled();
    expect(provider.listUserPids).not.toHaveBeenCalled();
    expect(provider.readProcessBsdInfo).not.toHaveBeenCalled();
    expect(provider.readProcessPath).not.toHaveBeenCalled();
    expect(provider.readProcessArgsAndEnv).not.toHaveBeenCalled();
    expect(provider.readProcessSocketFdInfo).not.toHaveBeenCalled();
    expect(provider.readProcessPipeFdIdentity).not.toHaveBeenCalled();
    expect(provider.readExecutableVnode).not.toHaveBeenCalled();
  });

  it('rejects out-of-range PIDs returned inside listUserPids inventory', () => {
    const provider: DarwinLibprocProvider = {
      listAllPids: () => [],
      listUserPids: () => [999, 0x1_0000_0001],
      readExecutableVnode: vi.fn(() => ({ path: '/bin/ok', dev: '1', ino: '2' })),
      readProcessBsdInfo: vi.fn(pid => makeBsdInfo(pid)),
      listProcessSocketFds: () => [],
      readProcessSocketFdInfo: () => undefined,
      readProcessPath: vi.fn(() => '/bin/ok'),
      readProcessArgsAndEnv: () => undefined,
    };
    expect(collectDarwinUserExecutableImages(provider, 501, 999, () => false)).toBeUndefined();
    expect(provider.readProcessBsdInfo).not.toHaveBeenCalled();
  });

  it('rejects 32-bit overflowing arguments inside NODE_BUN_BRIDGE_SCRIPT before invoking FFI symbols', () => {
    const calls: string[] = [];
    const symbols = {
      proc_listpids: () => { calls.push('proc_listpids'); return 0; },
      proc_pidinfo: () => { calls.push('proc_pidinfo'); return 0; },
      proc_pidfdinfo: () => { calls.push('proc_pidfdinfo'); return 0; },
      proc_pidpath: () => { calls.push('proc_pidpath'); return 0; },
      sysctl: () => { calls.push('sysctl'); return -1; },
    };

    const cases: string[][] = [
      ['bsd', String(0x1_0000_0001), '0'],
      ['stdio', String(0x1_0000_0001), '3'],
      ['stdio', '301', String(0x1_0000_0000)],
      ['path', String(0x1_0000_0001)],
      ['procargs', String(0x1_0000_0001)],
      ['parents', '1', JSON.stringify([0x1_0000_0001])],
      ['image', '501', String(0x1_0000_0001)],
      ['user-images', String(0x1_0000_0000), '301'],
    ];

    for (const argv of cases) {
      const res = runEmbeddedBridge({ argv, symbols, geteuid: () => 501 });
      expect(res.logs).toEqual(['null']);
    }
    expect(calls).toEqual([]);
  });
});

describe.skipIf(process.platform === 'win32')('Node->Bun bridge binary path and stdout schema hardening', () => {
  it('refuses relative BUN_BIN and relative PATH entries to prevent CWD binary hijacking', () => {
    const dir = makeTempDir('darwin-rel-bridge-');
    const logPath = join(dir, 'executed.log');
    writeFileSync(logPath, '');
    const stubBody = `printf 'called\\n' >> ${JSON.stringify(logPath)}\nprintf 'null\\n'`;
    writeExecutableShScript(join(dir, 'fake-bun'), stubBody);
    writeExecutableShScript(join(dir, 'bun'), stubBody);

    setPlatformForTest('darwin');
    __setDarwinLibprocProviderForTest(null);
    __setForceNodeBunBridgeForTest(true);
    process.chdir(dir);
    process.env.HOME = dir;
    process.env.PATH = '.:./:..';
    process.env.BUN_BIN = './fake-bun';

    expect(darwinReadLiveProcessBsdInfo(301)).toBeUndefined();
    expect(readFileSync(logPath, 'utf8')).toBe('');

    // Also reject bare and parent-relative BUN_BIN values.
    for (const relBunBin of ['fake-bun', '../' + dir.split('/').pop() + '/fake-bun']) {
      __setForceNodeBunBridgeForTest(true);
      process.env.BUN_BIN = relBunBin;
      expect(darwinReadLiveProcessBsdInfo(301)).toBeUndefined();
      expect(readFileSync(logPath, 'utf8')).toBe('');
    }
  });

  it('skips relative BUN_BIN in favor of an explicit absolute PATH executable', () => {
    const dir = makeTempDir('darwin-abs-fallback-');
    const relLog = join(dir, 'rel.log');
    const absLog = join(dir, 'abs.log');
    writeFileSync(relLog, '');
    writeFileSync(absLog, '');
    writeExecutableShScript(
      join(dir, 'rel-bun'),
      `printf 'rel\\n' >> ${JSON.stringify(relLog)}\nprintf 'null\\n'`,
    );
    writeExecutableShScript(
      join(dir, 'bun'),
      `printf 'abs\\n' >> ${JSON.stringify(absLog)}\nprintf '%s\\n' '{"pid":301,"ppid":1,"uid":501,"status":2,"comm":"ok","name":"ok","startTvsec":"1700000301","startTvusec":"123456"}'`,
    );

    setPlatformForTest('darwin');
    __setDarwinLibprocProviderForTest(null);
    __setForceNodeBunBridgeForTest(true);
    process.chdir(dir);
    process.env.HOME = dir;
    process.env.BUN_BIN = './rel-bun';
    process.env.PATH = dir;

    expect(darwinReadLiveProcessBsdInfo(301)).toMatchObject({ pid: 301, comm: 'ok' });
    expect(readFileSync(relLog, 'utf8')).toBe('');
    expect(readFileSync(absLog, 'utf8').trim()).toBe('abs');
  });

  it('fails closed on malformed BSD JSON from Node->Bun bridge without throwing', () => {
    const dir = makeTempDir('darwin-bad-bsd-');
    const payloadFile = join(dir, 'payload.txt');
    const fakeBin = join(dir, 'fake-bun');
    writeExecutableShScript(fakeBin, `/bin/cat ${JSON.stringify(payloadFile)}`);
    setPlatformForTest('darwin');
    __setDarwinLibprocProviderForTest(null);
    __setForceNodeBunBridgeForTest(true);
    process.env.BUN_BIN = fakeBin;

    const malformedPayloads = [
      '"string"',
      '[]',
      '123',
      JSON.stringify({ pid: 302, ppid: 100, uid: 501, status: 2, comm: 'x', name: 'x', startTvsec: '100', startTvusec: '1' }),
      JSON.stringify({ pid: 301, ppid: -1, uid: 501, status: 2, comm: 'x', name: 'x', startTvsec: '100', startTvusec: '1' }),
      JSON.stringify({ pid: 301, ppid: 0x8000_0000, uid: 501, status: 2, comm: 'x', name: 'x', startTvsec: '100', startTvusec: '1' }),
      JSON.stringify({ pid: 301, ppid: 100, uid: 0x1_0000_0000, status: 2, comm: 'x', name: 'x', startTvsec: '100', startTvusec: '1' }),
      JSON.stringify({ pid: 301, ppid: 100, uid: 501, status: 2, comm: 123, name: 'x', startTvsec: '100', startTvusec: '1' }),
      JSON.stringify({ pid: 301, ppid: 100, uid: 501, status: 2, comm: 'x', name: 'x', startTvsec: 'not-a-number', startTvusec: '1' }),
      JSON.stringify({ pid: 301, ppid: 100, uid: 501, status: 2, comm: 'x', name: 'x', startTvsec: '100', startTvusec: '1000000' }),
    ];

    for (const payload of malformedPayloads) {
      writeFileSync(payloadFile, payload);
      expect(darwinReadLiveProcessBsdInfo(301)).toBeUndefined();
    }
  });

  it('fails closed on malformed parents tuples, negative ppid, duplicate pids, or missing strict roots', () => {
    const dir = makeTempDir('darwin-bad-parents-');
    const payloadFile = join(dir, 'payload.txt');
    const fakeBin = join(dir, 'fake-bun');
    writeExecutableShScript(fakeBin, `/bin/cat ${JSON.stringify(payloadFile)}`);
    setPlatformForTest('darwin');
    __setDarwinLibprocProviderForTest(null);
    __setForceNodeBunBridgeForTest(true);
    process.env.BUN_BIN = fakeBin;

    const badParentsPayloads = [
      JSON.stringify([null]),
      JSON.stringify([[100]]),
      JSON.stringify([[100, -1]]),
      JSON.stringify([[0x8000_0000, 1]]),
      JSON.stringify([[100, 1], [100, 2]]),
      JSON.stringify([[200, 1]]),
    ];

    for (const payload of badParentsPayloads) {
      writeFileSync(payloadFile, payload);
      expect(darwinListLiveProcessParents({ strict: true, roots: [100] })).toBeUndefined();
    }

    writeFileSync(payloadFile, JSON.stringify([[100, 1], [101, 100]]));
    expect(darwinListLiveProcessParents({ strict: true, roots: [100] })).toEqual([
      { pid: 100, ppid: 1 },
      { pid: 101, ppid: 100 },
    ]);
  });

  it('commits Node->Bun peer-scan results atomically and rejects malformed or conflicting items with zero dirty writes', async () => {
    const dir = makeTempDir('darwin-atomic-peer-');
    const payloadFile = join(dir, 'payload.txt');
    const fakeBin = join(dir, 'fake-bun');
    writeExecutableShScript(fakeBin, `/bin/cat ${JSON.stringify(payloadFile)}`);
    setPlatformForTest('darwin');
    __setDarwinLibprocProviderForTest(null);
    __setForceNodeBunBridgeForTest(true);
    process.env.BUN_BIN = fakeBin;

    const validFirst = {
      pcbs: ['43962'],
      holders: [{ pid: 301, pcb: '43962', shared: false, procStart: '1700000301.123456' }],
    };

    const badSecondItems = [
      null,
      { pcbs: ['not-bigint'], holders: [] },
      { pcbs: ['43963'], holders: [{ pid: 0x1_0000_0001, pcb: '43963', shared: false, procStart: '1700000302.123456' }] },
      { pcbs: ['43963'], holders: [{ pid: 302, pcb: '43963', shared: 'false', procStart: '1700000302.123456' }] },
      { pcbs: ['43963'], holders: [{ pid: 302, pcb: '43963', shared: false, procStart: 'invalid' }] },
      {
        pcbs: ['43963'],
        holders: [
          { pid: 302, pcb: '43963', shared: false, procStart: '1700000302.000001' },
          { pid: 302, pcb: '43963', shared: false, procStart: '1700000302.000002' },
        ],
      },
    ];

    for (const badSecond of badSecondItems) {
      writeFileSync(payloadFile, JSON.stringify([validFirst, badSecond]));
      const targetA = makeTarget(51_001, 7_956);
      const targetB = makeTarget(51_002, 7_956);
      const outcome = await darwinRunPeerSocketScanPass([targetA, targetB], {
        sliceMs: 0,
        budgetMs: 5_000,
        yieldToEventLoop: () => Promise.resolve(),
      });
      expect(outcome).toBe('scan_failed');
      // Atomicity: valid first target must NOT be partially polluted when second target fails.
      expect(targetA.pcbs.size).toBe(0);
      expect(targetA.holdersByPid.size).toBe(0);
      expect(targetB.pcbs.size).toBe(0);
      expect(targetB.holdersByPid.size).toBe(0);
    }
  });

  it('rejects truncated path (>=4096) and out-of-range procargs lengths in NODE_BUN_BRIDGE_SCRIPT', () => {
    const truncatedPath = runEmbeddedBridge({
      argv: ['path', '301'],
      symbols: {
        proc_pidpath: (_pid: number, buf: Uint8Array) => {
          buf.fill(0x61);
          return 4096;
        },
      },
    });
    expect(truncatedPath.logs).toEqual(['null']);

    let sysctlCalls = 0;
    const oversizedProcArgs = runEmbeddedBridge({
      argv: ['procargs', '301'],
      symbols: {
        sysctl: (_mib: unknown, _len: number, oldp: Uint8Array | null, oldlenp: BigUint64Array) => {
          sysctlCalls++;
          if (!oldp) {
            oldlenp[0] = 64n;
            return 0;
          }
          // Report a returned length larger than the allocated buffer on second call.
          oldlenp[0] = BigInt(oldp.byteLength + 1);
          return 0;
        },
      },
    });
    expect(sysctlCalls).toBe(2);
    expect(oversizedProcArgs.logs).toEqual(['null']);
  });
});

describe('PID/FD buffer alignment and parseDarwinProcArgs2 hardening', () => {
  it('4-byte-aligns listPids buffers for non-aligned estimates and retries when full instead of returning truncated PIDs', () => {
    const seenCaps: number[] = [];
    const res = runEmbeddedBridge({
      argv: ['parents', '0'],
      symbols: {
        proc_listpids: (_type: number, _typeinfo: number, buf: Uint8Array | null, size: number) => {
          // 8193 * 2 = 16386 (unaligned). Must be rounded up to a multiple of 4 (16388).
          if (!buf) return 8193;
          seenCaps.push(size);
          if (seenCaps.length === 1) {
            // Fill the entire 4-byte-aligned capacity -> must trigger resize, not return truncated list!
            return size - (size % 4);
          }
          const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
          dv.setInt32(0, 100, true);
          dv.setInt32(4, 200, true);
          return 8;
        },
        proc_pidinfo: (_pid: number, flavor: number, _arg: bigint, buf: Uint8Array | null) => {
          if (flavor !== 13 || !buf) return 0;
          const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
          dv.setUint32(4, 1, true);
          dv.setUint32(12, 2, true);
          return 64;
        },
      },
    });
    expect(res.thrown).toBeUndefined();
    expect(seenCaps.length).toBe(2);
    expect(seenCaps[0] % 4).toBe(0);
    expect(seenCaps[0]).toBe(16_388);
    expect(seenCaps[1] % 4).toBe(0);
    expect(seenCaps[1]).toBe(32_776);
    expect(JSON.parse(res.logs[0])).toEqual([[100, 1], [200, 1]]);
  });

  it('rejects unaligned FD reads and out-of-range maxBytes/estimated in readDarwinFdBufferWithCap', () => {
    expect(readDarwinFdBufferWithCap(16, () => 12)).toEqual({ status: 'unavailable' });
    expect(readDarwinFdBufferWithCap(16, buf => buf.byteLength + 8)).toEqual({ status: 'unavailable' });
    expect(readDarwinFdBufferWithCap(16, () => 8, 0x8000_0000)).toEqual({ status: 'unavailable' });
    expect(readDarwinFdBufferWithCap(0x8000_0000, () => 8)).toEqual({ status: 'unavailable' });
    expect(readDarwinFdBufferWithCap(16, () => 16)).toMatchObject({ status: 'ok' });
  });

  it('defines __proto__ as an own data property without prototype pollution and rejects unterminated env', () => {
    const protoBuf = buildProcArgs2Raw({
      execPath: '/usr/bin/node',
      argv: ['/usr/bin/node'],
      env: ['__proto__=polluted', 'NORMAL=ok'],
    });
    const parsed = parseDarwinProcArgs2(protoBuf);
    expect(parsed).toBeDefined();
    expect(Object.getPrototypeOf(parsed!.env)).toBe(Object.prototype);
    expect(Object.hasOwn(parsed!.env, '__proto__')).toBe(true);
    expect(parsed!.env['__proto__']).toBe('polluted');
    expect(parsed!.env.NORMAL).toBe('ok');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    const truncatedBuf = buildProcArgs2Raw({
      execPath: '/usr/bin/node',
      argv: ['/usr/bin/node'],
      env: ['OK=1', 'TRUNCATED=val'],
      terminateLastEnv: false,
    });
    expect(parseDarwinProcArgs2(truncatedBuf)).toBeUndefined();
  });
});

describe('peer-scan async TOCTOU atomicity, strict parent-pass hardening, and lstart/TZ bounds', () => {
  it('fails closed with zero dirty writes when the same PID is reused across an async peer-scan yield', async () => {
    let matchedFd3 = false;
    let reused = false;
    const fds = Array.from({ length: 18 }, (_, idx) => idx + 3);
    const provider: DarwinLibprocProvider = {
      listAllPids: () => [301],
      readProcessBsdInfo: (pid) => makeBsdInfo(pid, {
        startTvsec: 1_700_000_301n,
        startTvusec: reused ? 2n : 1n,
      }),
      listProcessSocketFds: () => fds,
      readProcessSocketFdInfo: (_pid, fd) => {
        if (fd === 3) {
          matchedFd3 = true;
          return makeTcpSocket(fd, { localPort: 51_001, remotePort: 7_956, pcb: 0xabc1n });
        }
        if (fd === 20) {
          return makeTcpSocket(fd, { localPort: 51_001, remotePort: 7_956, pcb: 0xabc1n });
        }
        return undefined;
      },
      readProcessPath: () => undefined,
      readProcessArgsAndEnv: () => undefined,
    };
    __setDarwinLibprocProviderForTest(provider);

    const target = makeTarget(51_001, 7_956);
    const outcome = await darwinRunPeerSocketScanPass([target], {
      sliceMs: 0,
      budgetMs: 5_000,
      yieldToEventLoop: async () => {
        // After FD 3 matched (before FD 20 is inspected), simulate PID 301 reuse.
        if (matchedFd3) reused = true;
      },
    });
    expect(outcome).toBe('scan_failed');
    expect(target.pcbs.size).toBe(0);
    expect(target.holdersByPid.size).toBe(0);
  });

  it('leaves targets completely clean when a later PID hits FD overflow during in-process peer scan', async () => {
    const provider: DarwinLibprocProvider = {
      listAllPids: () => [301, 302],
      readProcessBsdInfo: (pid) => makeBsdInfo(pid),
      listProcessSocketFds: (pid) => (pid === 301 ? [4] : 'overflow'),
      readProcessSocketFdInfo: (pid, fd) => (
        pid === 301 && fd === 4 ? makeTcpSocket(4, { localPort: 51_001, remotePort: 7_956, pcb: 0xabc1n }) : undefined
      ),
      readProcessPath: () => undefined,
      readProcessArgsAndEnv: () => undefined,
    };
    __setDarwinLibprocProviderForTest(provider);

    const target = makeTarget(51_001, 7_956);
    const outcome = await darwinRunPeerSocketScanPass([target], {
      sliceMs: 100,
      budgetMs: 5_000,
      yieldToEventLoop: () => Promise.resolve(),
    });
    expect(outcome).toBe('scan_failed');
    expect(target.pcbs.size).toBe(0);
    expect(target.holdersByPid.size).toBe(0);
  });

  it('deduplicates PIDs in strict parent passes and passes includeZombie=true when falling back to readProcessBsdInfo', () => {
    const bsdCalls: Array<{ pid: number; includeZombie: boolean | undefined }> = [];
    let readsOf200 = 0;
    const provider: DarwinLibprocProvider = {
      listAllPids: () => [100, 200, 200, 300],
      // Deliberately omit readProcessParentInfo to exercise the readProcessBsdInfo fallback.
      readProcessBsdInfo: (pid, includeZombie) => {
        bsdCalls.push({ pid, includeZombie });
        if (pid === 100) return makeBsdInfo(100, { ppid: 1, status: 2 });
        if (pid === 200) {
          readsOf200++;
          // If 200 were NOT deduplicated in the same pass, a second read returning SZOMB
          // would leave 200 in both parentsByPid and gonePids.
          return makeBsdInfo(200, { ppid: 100, status: readsOf200 === 1 ? 2 : DARWIN_SZOMB });
        }
        // PID 300 is a zombie: XNU only returns it when includeZombie is true.
        if (pid === 300) {
          return includeZombie ? makeBsdInfo(300, { ppid: 1, status: DARWIN_SZOMB }) : undefined;
        }
        return undefined;
      },
      listProcessSocketFds: () => [],
      readProcessSocketFdInfo: () => undefined,
      readProcessPath: () => undefined,
      readProcessArgsAndEnv: () => undefined,
    };
    __setDarwinLibprocProviderForTest(provider);

    // Pass 1 sees 300 as zombie (gone), triggers pass 2 where 200 becomes zombie and lineage stabilizes on pass 3.
    const result = darwinListLiveProcessParents({ strict: true, roots: [100] });
    expect(result).toEqual([{ pid: 100, ppid: 1 }]);
    expect(bsdCalls.every(call => call.includeZombie === true)).toBe(true);
    // Pass 1 read 200 once (alive), pass 2 read 200 once (zombie), pass 3 read 200 once (zombie) -> 3 total reads, not 6.
    expect(readsOf200).toBe(3);

    // Invalid PID inside listAllPids fails closed in strict mode.
    provider.listAllPids = () => [100, 0x8000_0000];
    expect(darwinListLiveProcessParents({ strict: true, roots: [100] })).toBeUndefined();
  });

  it('rejects out-of-range lstart timestamps and path-traversal zoneinfo targets', () => {
    expect(() => formatDarwinProcessLstart(10n ** 15n, 'UTC0')).toThrow(RangeError);

    __setDarwinLibprocProviderForTest({
      listAllPids: () => [],
      readProcessBsdInfo: (pid) => makeBsdInfo(pid, { startTvsec: 10n ** 15n }),
      listProcessSocketFds: () => [],
      readProcessSocketFdInfo: () => undefined,
      readProcessPath: () => undefined,
      readProcessArgsAndEnv: () => undefined,
    });
    expect(darwinReadProcessLstart(301, 'UTC0')).toBeUndefined();

    expect(readPosixSystemTimeZone('/var/db/timezone/zoneinfo/Asia/Shanghai')).toBe('Asia/Shanghai');
    expect(readPosixSystemTimeZone('/usr/share/zoneinfo/UTC')).toBe('UTC');
    expect(readPosixSystemTimeZone('/usr/share/zoneinfo/../../etc/passwd')).toBeUndefined();
    expect(readPosixSystemTimeZone('/usr/share/zoneinfo/Asia/../UTC')).toBeUndefined();
    expect(readPosixSystemTimeZone('/usr/share/zoneinfo/Asia//Shanghai')).toBeUndefined();
    expect(readPosixSystemTimeZone('/usr/share/zoneinfo/./UTC')).toBeUndefined();
  });

  it('rejects duplicate PID dual-state and non-ESRCH error inside embedded bridge strict parents pass', () => {
    const errnoBuf = new ArrayBuffer(4);
    const errnoView = new Int32Array(errnoBuf);
    let readsOf200 = 0;
    const res = runEmbeddedBridge({
      argv: ['parents', '1', JSON.stringify([100])],
      errnoBuf,
      symbols: {
        __error: () => errnoBuf,
        proc_listpids: (_type: number, _typeinfo: number, buf: Uint8Array | null) => {
          if (!buf) return 12;
          const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
          dv.setInt32(0, 100, true);
          dv.setInt32(4, 200, true);
          dv.setInt32(8, 200, true);
          return 12;
        },
        proc_pidinfo: (pid: number, flavor: number, _arg: bigint, buf: Uint8Array | null) => {
          if (flavor !== 13 || !buf) return 0;
          const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
          if (pid === 100) {
            dv.setUint32(4, 1, true);
            dv.setUint32(12, 2, true);
            return 64;
          }
          readsOf200++;
          if (readsOf200 === 1) {
            dv.setUint32(4, 100, true);
            dv.setUint32(12, 2, true);
            return 64;
          }
          errnoView[0] = DARWIN_ESRCH;
          return 0;
        },
      },
    });
    expect(res.thrown).toBeUndefined();
    expect(readsOf200).toBe(1);
    expect(JSON.parse(res.logs[0])).toEqual([[100, 1], [200, 100]]);
  });
});
