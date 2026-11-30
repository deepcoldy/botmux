import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type Server } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CurrentActorError,
  resolveBotmuxAncestorContext,
} from '../src/cli/current-actor.js';
import {
  resolveDaemonCurrentActor,
  resolveLoopbackPeerProcesses,
  snapshotProcessIdentities,
} from '../src/core/current-actor-attestation.js';
import { resolveDaemonCurrentExecution } from '../src/core/current-execution.js';
import {
  __setDarwinLibprocProviderForTest,
  __setForceNodeBunBridgeForTest,
  DARWIN_MAX_FD_BUFFER_BYTES,
  DARWIN_PROC_BSDINFO_SIZE,
  DARWIN_PROC_BSDSHORTINFO_SIZE,
  DARWIN_PROC_FDINFO_SIZE,
  DARWIN_PROC_FP_SHARED,
  DARWIN_PROX_FDTYPE_SOCKET,
  DARWIN_SOCKET_FDINFO_SIZE,
  DARWIN_SOCKINFO_TCP,
  DARWIN_SZOMB,
  DARWIN_TCPS_ESTABLISHED,
  darwinListLiveProcessParents,
  darwinReadProcessStartIdentity,
  darwinRunPeerSocketScanPass,
  formatDarwinProcessStartIdentity,
  parseDarwinProcArgs2,
  parseDarwinProcessBsdInfo,
  parseDarwinProcessParentInfo,
  parseDarwinSocketFdInfo,
  parseDarwinSocketFdList,
  readDarwinFdBufferWithCap,
  type DarwinLibprocProvider,
  type DarwinPeerScanBatchTarget,
  type DarwinProcArgs,
  type DarwinProcessBsdInfo,
  type DarwinSocketFdEntry,
} from '../src/utils/darwin-libproc.js';
import { readAttestedProcessStartIdentity } from '../src/utils/process-identity.js';
import { spawnTsEval } from './helpers/ts-runner.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

const originalPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;

function setPlatformForTest(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', {
    value: platform,
    configurable: true,
    enumerable: originalPlatformDescriptor.enumerable,
    writable: originalPlatformDescriptor.writable,
  });
}

function encodeFixedCString(target: Uint8Array, offset: number, fieldBytes: number, text: string): void {
  const bytes = new TextEncoder().encode(text);
  const copyLen = Math.min(bytes.length, fieldBytes);
  target.set(bytes.subarray(0, copyLen), offset);
  if (copyLen < fieldBytes) target[offset + copyLen] = 0;
}

function buildBsdInfoBuffer(input: {
  status?: number;
  ppid: number;
  uid?: number;
  comm: string;
  name?: string;
  startTvsec: bigint;
  startTvusec: bigint;
}): Uint8Array {
  const buf = new Uint8Array(DARWIN_PROC_BSDINFO_SIZE);
  const view = new DataView(buf.buffer);
  view.setUint32(4, input.status ?? 2, true);
  view.setUint32(16, input.ppid, true);
  view.setUint32(20, input.uid ?? 501, true);
  encodeFixedCString(buf, 48, 16, input.comm);
  encodeFixedCString(buf, 64, 32, input.name ?? input.comm);
  view.setBigUint64(120, input.startTvsec, true);
  view.setBigUint64(128, input.startTvusec, true);
  return buf;
}

function htons32(port: number): number {
  return ((port & 0xff) << 8) | ((port >>> 8) & 0xff);
}

function buildSocketFdInfoBuffer(input: {
  shared?: boolean;
  inode?: bigint;
  pcb: bigint;
  family?: number;
  kind?: number;
  localPort: number;
  remotePort: number;
  tcpState?: number;
}): Uint8Array {
  const buf = new Uint8Array(DARWIN_SOCKET_FDINFO_SIZE);
  const view = new DataView(buf.buffer);
  view.setUint32(4, input.shared ? DARWIN_PROC_FP_SHARED : 0, true);
  view.setBigUint64(32, input.inode ?? 100n, true);
  view.setBigUint64(168, input.pcb, true);
  view.setInt32(184, input.family ?? 2, true);
  view.setInt32(256, input.kind ?? DARWIN_SOCKINFO_TCP, true);
  view.setInt32(264, htons32(input.remotePort), true);
  view.setInt32(268, htons32(input.localPort), true);
  view.setInt32(344, input.tcpState ?? DARWIN_TCPS_ESTABLISHED, true);
  return buf;
}

function buildProcArgs2Buffer(input: {
  execPath: string;
  paddingNulls?: number;
  argv: string[];
  env: string[];
  apple?: string[];
}): Uint8Array {
  const enc = new TextEncoder();
  const execBytes = enc.encode(input.execPath);
  const execWithNul = execBytes.length + 1;
  const alignedExecBytes = (execWithNul + 7) & ~7;
  const paddingNulls = input.paddingNulls ?? (alignedExecBytes - execWithNul);
  const chunks: number[] = [0, 0, 0, 0];
  chunks.push(...execBytes, 0);
  for (let i = 0; i < paddingNulls; i++) chunks.push(0);
  for (const arg of input.argv) chunks.push(...enc.encode(arg), 0);
  for (const entry of input.env) chunks.push(...enc.encode(entry), 0);
  // NUL separator before XNU's internal apple[] vector.
  chunks.push(0, 0);
  for (const appleEntry of input.apple ?? []) chunks.push(...enc.encode(appleEntry), 0);
  const out = Uint8Array.from(chunks);
  new DataView(out.buffer).setInt32(0, input.argv.length, true);
  return out;
}

interface SyntheticProc {
  bsd: DarwinProcessBsdInfo;
  exePath?: string;
  args?: DarwinProcArgs;
  sockets?: Map<number, DarwinSocketFdEntry>;
  fdOverflow?: boolean;
}

function createSyntheticDarwinProvider(
  procs: Map<number, SyntheticProc>,
  hooks: {
    onReadBsd?: (pid: number, base: DarwinProcessBsdInfo | undefined) => DarwinProcessBsdInfo | undefined;
  } = {},
): DarwinLibprocProvider {
  return {
    listAllPids: () => [...procs.keys()],
    readProcessBsdInfo: (pid) => {
      const base = procs.get(pid)?.bsd;
      return hooks.onReadBsd ? hooks.onReadBsd(pid, base) : base;
    },
    listProcessSocketFds: (pid) => {
      const entry = procs.get(pid);
      if (!entry) return undefined;
      if (entry.fdOverflow) return 'overflow';
      if (!entry.sockets) return [];
      return [...entry.sockets.keys()];
    },
    readProcessSocketFdInfo: (pid, fd) => procs.get(pid)?.sockets?.get(fd),
    readProcessPath: (pid) => procs.get(pid)?.exePath,
    readProcessArgsAndEnv: (pid) => procs.get(pid)?.args,
  };
}

function makeProc(
  pid: number,
  ppid: number,
  options: {
    comm?: string;
    status?: number;
    tvsec?: bigint;
    tvusec?: bigint;
    exePath?: string;
    argv?: string[];
    env?: Record<string, string>;
    sockets?: DarwinSocketFdEntry[];
    fdOverflow?: boolean;
  } = {},
): SyntheticProc {
  const comm = options.comm ?? `proc-${pid}`;
  const exePath = options.exePath ?? `/usr/local/bin/${comm}`;
  return {
    bsd: {
      pid,
      ppid,
      uid: 501,
      status: options.status ?? 2,
      comm,
      name: comm,
      startTvsec: options.tvsec ?? BigInt(1_700_000_000 + pid),
      startTvusec: options.tvusec ?? 123_456n,
    },
    exePath,
    args: {
      execPath: exePath,
      argv: options.argv ?? [exePath],
      env: options.env ?? {},
    },
    sockets: new Map((options.sockets ?? []).map(sock => [sock.fd, sock])),
    fdOverflow: options.fdOverflow,
  };
}

afterEach(() => {
  __setDarwinLibprocProviderForTest(null);
  __setForceNodeBunBridgeForTest(false);
  Object.defineProperty(process, 'platform', originalPlatformDescriptor);
});

describe('darwin libproc XNU binary buffer parsers', () => {
  it('parses proc_bsdinfo fields at exact Darwin ABI offsets', () => {
    const raw = buildBsdInfoBuffer({
      status: 2,
      ppid: 4242,
      uid: 502,
      comm: 'codex-code-mode-',
      name: 'codex-code-mode-host',
      startTvsec: 1_764_380_000n,
      startTvusec: 987_654n,
    });
    expect(parseDarwinProcessBsdInfo(9001, raw)).toEqual({
      pid: 9001,
      ppid: 4242,
      uid: 502,
      status: 2,
      comm: 'codex-code-mode-',
      name: 'codex-code-mode-host',
      startTvsec: 1_764_380_000n,
      startTvusec: 987_654n,
    });
    expect(parseDarwinProcessBsdInfo(9001, raw.subarray(0, DARWIN_PROC_BSDINFO_SIZE - 1))).toBeUndefined();
    expect(parseDarwinProcessBsdInfo(0, raw)).toBeUndefined();
  });

  it('parses the cross-UID parent/status subset from proc_bsdshortinfo', () => {
    const raw = new Uint8Array(DARWIN_PROC_BSDSHORTINFO_SIZE);
    const view = new DataView(raw.buffer);
    view.setUint32(4, 4242, true);
    view.setUint32(12, 2, true);
    expect(parseDarwinProcessParentInfo(9001, raw)).toEqual({ pid: 9001, ppid: 4242, status: 2 });
    expect(parseDarwinProcessParentInfo(9001, raw.subarray(0, 63))).toBeUndefined();
  });

  it('extracts only socket fds from PROC_PIDLISTFDS buffers', () => {
    const buf = new Uint8Array(DARWIN_PROC_FDINFO_SIZE * 4 + 3);
    const view = new DataView(buf.buffer);
    // fd 0: vnode (type 1)
    view.setInt32(0, 0, true);
    view.setUint32(4, 1, true);
    // fd 3: socket (type 2)
    view.setInt32(8, 3, true);
    view.setUint32(12, DARWIN_PROX_FDTYPE_SOCKET, true);
    // fd -1: invalid negative slot
    view.setInt32(16, -1, true);
    view.setUint32(20, DARWIN_PROX_FDTYPE_SOCKET, true);
    // fd 9: socket (type 2)
    view.setInt32(24, 9, true);
    view.setUint32(28, DARWIN_PROX_FDTYPE_SOCKET, true);

    expect(parseDarwinSocketFdList(buf)).toEqual([3, 9]);
  });

  it('decodes network-byte-order TCP ports, PCB identity, and PROC_FP_SHARED from socket_fdinfo', () => {
    const raw = buildSocketFdInfoBuffer({
      shared: true,
      inode: 88_001n,
      pcb: 0xfffffe0012345678n,
      localPort: 54_321,
      remotePort: 7_956,
      tcpState: DARWIN_TCPS_ESTABLISHED,
    });
    expect(parseDarwinSocketFdInfo(7, raw)).toEqual({
      fd: 7,
      shared: true,
      inode: 88_001n,
      pcb: 0xfffffe0012345678n,
      family: 2,
      kind: DARWIN_SOCKINFO_TCP,
      localPort: 54_321,
      remotePort: 7_956,
      tcpState: DARWIN_TCPS_ESTABLISHED,
    });
    expect(parseDarwinSocketFdInfo(7, raw.subarray(0, DARWIN_SOCKET_FDINFO_SIZE - 1))).toBeUndefined();
  });

  it('parses KERN_PROCARGS2 argv (including empty argv[0] across all LP64 pointer alignments) and stops before apple[]', () => {
    for (let len = 1; len <= 16; len++) {
      const execPath = `/${'x'.repeat(len)}`;
      const raw = buildProcArgs2Buffer({
        execPath,
        argv: ['', 'actor', '', '--json'],
        env: [
          'BOTMUX=1',
          'BOTMUX_SESSION_ID=sess-darwin',
          'COMPLEX_VAL=a=b=c',
        ],
        apple: [
          `executable_path=${execPath}`,
          'security_config=0x0',
        ],
      });
      expect(parseDarwinProcArgs2(raw)).toEqual({
        execPath,
        argv: ['', 'actor', '', '--json'],
        env: {
          BOTMUX: '1',
          BOTMUX_SESSION_ID: 'sess-darwin',
          COMPLEX_VAL: 'a=b=c',
        },
      });
    }
  });

  it('signals overflow instead of returning a truncated FD prefix when PROC_PIDLISTFDS fills maxBytes', () => {
    const seenCaps: number[] = [];
    const overflow = readDarwinFdBufferWithCap(
      1_500,
      (buf) => {
        seenCaps.push(buf.byteLength);
        return buf.byteLength;
      },
      2_048,
    );
    expect(overflow).toEqual({ status: 'overflow' });
    expect(seenCaps).toEqual([1_760, 2_048]);

    // Exact 8 MiB boundary (`got === cap === DARWIN_MAX_FD_BUFFER_BYTES`) must fail closed.
    const exactMax = readDarwinFdBufferWithCap(
      DARWIN_MAX_FD_BUFFER_BYTES,
      buf => buf.byteLength,
      DARWIN_MAX_FD_BUFFER_BYTES,
    );
    expect(exactMax).toEqual({ status: 'overflow' });
  });
});

describe('darwin libproc daemon peer & lineage attestation', () => {
  it('snapshots live session descendants with microsecond BSD birth tokens and fails closed on any unreadable lineage PID', async () => {
    setPlatformForTest('darwin');
    const procs = new Map<number, SyntheticProc>([
      [90, makeProc(90, 1, { tvsec: 900n, tvusec: 1n })],
      [100, makeProc(100, 1, { tvsec: 1000n, tvusec: 10n })],
      [101, makeProc(101, 100, { tvsec: 1001n, tvusec: 20n })],
      [102, makeProc(102, 101, { status: DARWIN_SZOMB, tvsec: 1002n, tvusec: 30n })],
      [200, makeProc(200, 1, { tvsec: 2000n, tvusec: 40n })],
    ]);
    let failStartReadFor101 = false;
    let bsdReadsFor101 = 0;
    __setDarwinLibprocProviderForTest(createSyntheticDarwinProvider(procs, {
      onReadBsd: (pid, base) => {
        if (pid === 101 && failStartReadFor101) {
          bsdReadsFor101++;
          // First read is `darwinListLiveProcessParents` (sees 101 alive); second read
          // is `readProcStart(101)` inside `snapshotProcessIdentities` (fails).
          if (bsdReadsFor101 >= 2) return undefined;
        }
        return base;
      },
    }));

    expect(snapshotProcessIdentities(100)).toEqual([
      '100:1000.000010',
      '101:1001.000020',
    ]);

    // Same-second PID reuse with a different microsecond tuple produces a distinct token.
    procs.set(101, makeProc(101, 100, { tvsec: 1001n, tvusec: 999n }));
    expect(darwinReadProcessStartIdentity(101)).toBe('1001.000999');

    // If any lineage descendant's birth cannot be read during snapshot, the entire
    // snapshot must return `undefined` rather than silently omitting the pre-existing ancestor.
    failStartReadFor101 = true;
    bsdReadsFor101 = 0;
    const brokenSnapshot = snapshotProcessIdentities(100);
    expect(brokenSnapshot).toBeUndefined();

    // Even after 101 spawns a new tool 104 and becomes readable again, an incomplete
    // snapshot never authorizes attestation.
    failStartReadFor101 = false;
    procs.set(104, makeProc(104, 101, { tvsec: 1005n, tvusec: 50n }));
    const ds: any = {
      session: { sessionId: 's-partial-snap', status: 'active' },
      worker: { pid: 90, killed: false },
      chatId: 'oc_darwin',
      larkAppId: 'cli_darwin',
      workerGeneration: 1,
      localProcessAttestation: {
        backendType: 'pty',
        credentialIsolated: false,
        cliPid: 100,
        cliProcStart: darwinReadProcessStartIdentity(100),
        workerGeneration: 1,
      },
      managedTurnOrigin: {
        capability: 'aa'.repeat(32),
        turnId: 'om_turn',
        callerOpenId: 'ou_actor',
        preexistingProcessIdentities: brokenSnapshot,
      },
      initConfig: { apiOnly: false },
    };
    await expect(resolveDaemonCurrentActor({
      sessionId: 's-partial-snap',
      peer: { pid: 104, procStart: darwinReadProcessStartIdentity(104)! },
      findSession: () => ds,
      resolveIdentity: async () => ({ openId: 'ou_actor', type: 'user', email: 'u@example.com' }),
    })).resolves.toEqual({ ok: false, error: 'current_actor_unverified' });
  });

  it('invalidates a snapshot when parent enumeration fails, then returns only a complete rescan', () => {
    setPlatformForTest('darwin');
    const procs = new Map<number, SyntheticProc>([
      [100, makeProc(100, 1, { tvsec: 1000n, tvusec: 10n })],
      [103, makeProc(103, 100, { tvsec: 1003n, tvusec: 30n })],
    ]);
    let fail103 = true;
    const base = createSyntheticDarwinProvider(procs);
    __setDarwinLibprocProviderForTest({
      ...base,
      readProcessParentInfo: (pid) => pid === 103 && fail103 ? undefined : procs.get(pid)?.bsd,
    });

    expect(snapshotProcessIdentities(100)).toBeUndefined();
    fail103 = false;
    expect(snapshotProcessIdentities(100)).toEqual(['100:1000.000010', '103:1003.000030']);
  });

  it('tolerates unrelated ESRCH/SZOMB exits in strict darwin snapshots while failing closed on EPERM or root disappearance', () => {
    setPlatformForTest('darwin');
    const procs = new Map<number, SyntheticProc>([
      [100, makeProc(100, 1, { tvsec: 1000n, tvusec: 10n })],
      [101, makeProc(101, 100, { tvsec: 1001n, tvusec: 20n })],
      [200, makeProc(200, 1, { tvsec: 2000n, tvusec: 30n })],
      [201, makeProc(201, 1, { status: DARWIN_SZOMB, tvsec: 2001n, tvusec: 40n })],
      [202, makeProc(202, 1, { tvsec: 2002n, tvusec: 50n })],
    ]);
    let mode202: 'ok' | 'gone' | 'error' = 'ok';
    let rootState: 'ok' | 'gone' | 'zombie' = 'ok';
    const base = createSyntheticDarwinProvider(procs);
    __setDarwinLibprocProviderForTest({
      ...base,
      readProcessParentInfo: (pid) => {
        if (pid === 100) {
          if (rootState === 'gone') return 'gone';
          if (rootState === 'zombie') return { pid: 100, ppid: 1, status: DARWIN_SZOMB };
        }
        if (pid === 200) return 'gone';
        if (pid === 202) {
          if (mode202 === 'gone') return 'gone';
          if (mode202 === 'error') return undefined;
        }
        return procs.get(pid)?.bsd;
      },
    });

    // Unrelated ESRCH ('gone') and SZOMB must not invalidate the snapshot.
    expect(snapshotProcessIdentities(100)).toEqual(['100:1000.000010', '101:1001.000020']);
    mode202 = 'gone';
    expect(snapshotProcessIdentities(100)).toEqual(['100:1000.000010', '101:1001.000020']);

    // Non-ESRCH read failure (EPERM/EACCES/truncation -> undefined) must still fail closed.
    mode202 = 'error';
    expect(snapshotProcessIdentities(100)).toBeUndefined();

    // Disappearance or zombie state of the session root itself must fail closed.
    mode202 = 'ok';
    rootState = 'gone';
    expect(snapshotProcessIdentities(100)).toBeUndefined();
    rootState = 'zombie';
    expect(snapshotProcessIdentities(100)).toBeUndefined();
  });

  it('tracks orphans reparented to an in-session subreaper vs init on darwin, and fails closed if reparenting stalls', () => {
    setPlatformForTest('darwin');
    const procs = new Map<number, SyntheticProc>([
      [100, makeProc(100, 1, { tvsec: 1000n, tvusec: 10n })],
      [300, makeProc(300, 100, { tvsec: 3000n, tvusec: 30n })],
      [200, makeProc(200, 100, { tvsec: 2000n, tvusec: 20n })],
      [901, makeProc(901, 1, { tvsec: 9010n, tvusec: 40n })],
      [900, makeProc(900, 1, { tvsec: 9000n, tvusec: 50n })],
    ]);
    let reads300 = 0;
    let reads901 = 0;
    let orphan300NewPpid: number | 'error' = 100;
    const base = createSyntheticDarwinProvider(procs);
    __setDarwinLibprocProviderForTest({
      ...base,
      listAllPids: () => {
        reads300 = 0;
        reads901 = 0;
        return [100, 300, 200, 901, 900];
      },
      readProcessParentInfo: (pid) => {
        if (pid === 200) return 'gone';
        if (pid === 900) return { pid: 900, ppid: 1, status: DARWIN_SZOMB };
        if (pid === 300) {
          reads300++;
          if (reads300 === 1) return { pid: 300, ppid: 200, status: 2 };
          if (orphan300NewPpid === 'error') return undefined;
          return { pid: 300, ppid: orphan300NewPpid, status: 2 };
        }
        if (pid === 901) {
          reads901++;
          return reads901 === 1 ? { pid: 901, ppid: 900, status: 2 } : { pid: 901, ppid: 1, status: 2 };
        }
        return procs.get(pid)?.bsd;
      },
    });

    // 300 was read before 200 exited and was reparented to subreaper 100 -> must NOT be dropped.
    // 901 was read before unrelated 900 became zombie and reparented to init 1 -> excluded cleanly.
    expect(snapshotProcessIdentities(100)).toEqual(['100:1000.000010', '300:3000.000030']);
    expect(reads300).toBe(2);
    expect(reads901).toBe(2);

    // If 300 reparented to init (PID 1), it leaves session lineage without failing the snapshot.
    reads300 = 0;
    reads901 = 0;
    orphan300NewPpid = 1;
    expect(snapshotProcessIdentities(100)).toEqual(['100:1000.000010']);

    // If 300 keeps claiming dead parent 200 or hits EPERM or claims an unknown ppid > 1 -> fail closed.
    for (const bad of [200, 'error', 7777] as const) {
      reads300 = 0;
      reads901 = 0;
      orphan300NewPpid = bad;
      expect(snapshotProcessIdentities(100)).toBeUndefined();
    }
  });

  it('re-enumerates after an observed exit until the session lineage is stable and captures newly adopted descendants', () => {
    setPlatformForTest('darwin');
    const procs = new Map<number, SyntheticProc>([
      [100, makeProc(100, 1, { tvsec: 1000n, tvusec: 10n })],
      [300, makeProc(300, 100, { tvsec: 3000n, tvusec: 30n })],
    ]);
    const passes = [[100, 200], [100, 300], [100, 300]];
    let enumerations = 0;
    const base = createSyntheticDarwinProvider(procs);
    __setDarwinLibprocProviderForTest({
      ...base,
      listAllPids: () => passes[Math.min(enumerations++, passes.length - 1)],
      readProcessParentInfo: (pid) => {
        if (pid === 200) return 'gone';
        return procs.get(pid)?.bsd;
      },
    });

    // 200 exits after the first listAllPids; its post-enumeration child 300 is
    // adopted by subreaper 100 and appears only in the second enumeration. A third
    // pass proves the enlarged session lineage has stabilized.
    expect(snapshotProcessIdentities(100)).toEqual(['100:1000.000010', '300:3000.000030']);
    expect(enumerations).toBe(3);
  });

  it('fails closed after bounded re-enumeration when every pass observes an exit and a new session child', () => {
    setPlatformForTest('darwin');
    const procs = new Map<number, SyntheticProc>(Array.from({ length: 20 }, (_, index) => {
      const pid = 100 + index;
      return [pid, makeProc(pid, pid === 100 ? 1 : 100, {
        tvsec: BigInt(1000 + index), tvusec: 10n,
      })] as const;
    }));
    let enumerations = 0;
    const base = createSyntheticDarwinProvider(procs);
    __setDarwinLibprocProviderForTest({
      ...base,
      listAllPids: () => {
        const round = enumerations++;
        return [...Array.from({ length: round + 2 }, (_, index) => 100 + index), 900];
      },
      readProcessParentInfo: (pid) => pid === 900 ? 'gone' : procs.get(pid)?.bsd,
    });

    expect(darwinListLiveProcessParents({ strict: true, roots: [100] })).toBeUndefined();
    expect(enumerations).toBe(16);
  });

  it('fails closed when the session root disappears during a later re-enumeration pass', () => {
    setPlatformForTest('darwin');
    const procs = new Map<number, SyntheticProc>([
      [100, makeProc(100, 1, { tvsec: 1000n, tvusec: 10n })],
    ]);
    let enumerations = 0;
    const base = createSyntheticDarwinProvider(procs);
    __setDarwinLibprocProviderForTest({
      ...base,
      listAllPids: () => {
        enumerations++;
        return [100, 900];
      },
      readProcessParentInfo: (pid) => {
        if (pid === 900 || enumerations > 1) return 'gone';
        return procs.get(pid)?.bsd;
      },
    });

    expect(darwinListLiveProcessParents({ strict: true, roots: [100] })).toBeUndefined();
    expect(enumerations).toBe(2);
  });

  it('rescans cleanly when a short-lived darwin descendant exits between parent enumeration and birth read', () => {
    setPlatformForTest('darwin');
    const procs = new Map<number, SyntheticProc>([
      [100, makeProc(100, 1, { tvsec: 1000n, tvusec: 10n })],
      [101, makeProc(101, 100, { tvsec: 1001n, tvusec: 20n })],
      [105, makeProc(105, 101, { tvsec: 1005n, tvusec: 50n })],
    ]);
    let parentReads105 = 0;
    const base = createSyntheticDarwinProvider(procs);
    __setDarwinLibprocProviderForTest({
      ...base,
      readProcessParentInfo: (pid) => {
        if (pid === 105) {
          parentReads105++;
          // Alive during pass 1 enumeration, already exited (ESRCH) by pass 2.
          return parentReads105 === 1 ? procs.get(105)!.bsd : 'gone';
        }
        return procs.get(pid)?.bsd;
      },
      readProcessBsdInfo: (pid) => (pid === 105 ? undefined : procs.get(pid)?.bsd),
    });

    expect(snapshotProcessIdentities(100)).toEqual(['100:1000.000010', '101:1001.000020']);
    // One read in the first snapshot attempt; the second attempt sees the exit and
    // performs one more stable-lineage enumeration before returning.
    expect(parentReads105).toBe(3);
  });

  it('rejects same-second CLI root or peer PID replacement across worker publication and daemon attestation', async () => {
    setPlatformForTest('darwin');
    const procs = new Map<number, SyntheticProc>([
      [90, makeProc(90, 1, { tvsec: 1_764_380_000n, tvusec: 100n })],
      [100, makeProc(100, 1, { tvsec: 1_764_380_010n, tvusec: 111_111n })],
    ]);
    __setDarwinLibprocProviderForTest(createSyntheticDarwinProvider(procs));

    // Capture initial attestation through the real worker `publishLocalProcessAttestation`.
    const sentMessages: any[] = [];
    const workerScope: Record<string, any> = {
      codexRpcEngine: undefined,
      codexAppEngineIdentity: undefined,
      codexAppRunnerProcessIdentity: undefined,
      dshProcessAttestation: undefined,
      lastInitConfig: { cliId: 'claude-code' },
      cliSpawnGeneration: 1,
      effectiveBackendType: 'pty',
      currentCliCredentialIsolated: false,
      currentBotmuxTurnId: undefined,
      send: (msg: any) => { sentMessages.push(msg); },
    };
    const publish = loadWorkerFunction<(pid: number) => boolean>('publishLocalProcessAttestation', workerScope);
    expect(publish(100)).toBe(true);
    expect(sentMessages[0]).toMatchObject({
      type: 'local_process_attestation',
      cliPid: 100,
      cliProcStart: '1764380010.111111',
    });

    const preexisting = snapshotProcessIdentities(100)!;
    procs.set(104, makeProc(104, 100, { tvsec: 1_764_380_011n, tvusec: 222_222n }));
    const initialPeer = { pid: 104, procStart: readAttestedProcessStartIdentity(104)! };

    const ds: any = {
      session: { sessionId: 's-usec', status: 'active' },
      worker: { pid: 90, killed: false },
      chatId: 'oc_usec',
      larkAppId: 'cli_usec',
      workerGeneration: 1,
      localProcessAttestation: {
        ...sentMessages[0],
        workerGeneration: 1,
      },
      managedTurnOrigin: {
        capability: 'bb'.repeat(32),
        turnId: 'om_usec_turn',
        callerOpenId: 'ou_usec_actor',
        preexistingProcessIdentities: preexisting,
      },
      initConfig: { apiOnly: false },
    };
    const resolveIdentity = vi.fn(async () => ({
      openId: 'ou_usec_actor',
      type: 'user' as const,
      email: 'usec@example.com',
    }));

    await expect(resolveDaemonCurrentActor({
      sessionId: 's-usec',
      peer: initialPeer,
      findSession: () => ds,
      resolveIdentity,
    })).resolves.toMatchObject({ ok: true });

    // Replace CLI root PID 100 within the SAME `startTvsec` (only `startTvusec` changes):
    // daemon re-verification against worker's frozen `cliProcStart` must reject.
    procs.set(100, makeProc(100, 1, { tvsec: 1_764_380_010n, tvusec: 999_999n }));
    await expect(resolveDaemonCurrentActor({
      sessionId: 's-usec',
      peer: initialPeer,
      findSession: () => ds,
      resolveIdentity,
    })).resolves.toEqual({ ok: false, error: 'current_actor_unverified' });

    // Restore root 100, then replace peer PID 104 within the SAME `startTvsec`: must also reject.
    procs.set(100, makeProc(100, 1, { tvsec: 1_764_380_010n, tvusec: 111_111n }));
    procs.set(104, makeProc(104, 100, { tvsec: 1_764_380_011n, tvusec: 888_888n }));
    await expect(resolveDaemonCurrentActor({
      sessionId: 's-usec',
      peer: initialPeer,
      findSession: () => ds,
      resolveIdentity,
    })).resolves.toEqual({ ok: false, error: 'current_actor_unverified' });
  });

  it('resolves unique non-shared loopback TCP peer and rejects all shared fileglobs (including intra-process dup + invisible cross-UID holder)', async () => {
    setPlatformForTest('darwin');
    const procs = new Map<number, SyntheticProc>([
      // Unique non-shared socket (`fg_count === 1`, `PROC_FP_SHARED === 0`) on 51001 -> 7956.
      [301, makeProc(301, 100, {
        sockets: [{
          fd: 4,
          shared: false,
          inode: 1n,
          pcb: 0xabc1n,
          family: 2,
          kind: DARWIN_SOCKINFO_TCP,
          localPort: 51_001,
          remotePort: 7_956,
          tcpState: DARWIN_TCPS_ESTABLISHED,
        }],
      })],
      // PID 302 holds two dup()ed fds (fd 5 & fd 6) to 0xabc2n while cross-UID PID 666
      // also holds 0xabc2n (`fg_count === 3`) and fails `PROC_PIDLISTFDS` with EPERM (`sockets: undefined`).
      [302, makeProc(302, 100, {
        sockets: [
          {
            fd: 5, shared: true, inode: 2n, pcb: 0xabc2n, family: 2,
            kind: DARWIN_SOCKINFO_TCP, localPort: 51_002, remotePort: 7_956, tcpState: DARWIN_TCPS_ESTABLISHED,
          },
          {
            fd: 6, shared: true, inode: 2n, pcb: 0xabc2n, family: 2,
            kind: DARWIN_SOCKINFO_TCP, localPort: 51_002, remotePort: 7_956, tcpState: DARWIN_TCPS_ESTABLISHED,
          },
        ],
      })],
      [666, { bsd: makeProc(666, 1).bsd }],
      // Single visible fd with `PROC_FP_SHARED` set.
      [303, makeProc(303, 100, {
        sockets: [{
          fd: 7, shared: true, inode: 3n, pcb: 0xabc3n, family: 2,
          kind: DARWIN_SOCKINFO_TCP, localPort: 51_003, remotePort: 7_956, tcpState: DARWIN_TCPS_ESTABLISHED,
        }],
      })],
      // Inherited fd held by two visible processes (304 and 305) simultaneously.
      [304, makeProc(304, 100, {
        sockets: [{
          fd: 8, shared: true, inode: 4n, pcb: 0xabc4n, family: 2,
          kind: DARWIN_SOCKINFO_TCP, localPort: 51_004, remotePort: 7_956, tcpState: DARWIN_TCPS_ESTABLISHED,
        }],
      })],
      [305, makeProc(305, 100, {
        sockets: [{
          fd: 8, shared: true, inode: 4n, pcb: 0xabc4n, family: 2,
          kind: DARWIN_SOCKINFO_TCP, localPort: 51_004, remotePort: 7_956, tcpState: DARWIN_TCPS_ESTABLISHED,
        }],
      })],
    ]);
    __setDarwinLibprocProviderForTest(createSyntheticDarwinProvider(procs));

    await expect(resolveLoopbackPeerProcesses({
      remoteAddress: '127.0.0.1',
      remotePort: 51_001,
      localPort: 7_956,
    })).resolves.toEqual({
      ok: true,
      peer: { pid: 301, procStart: formatDarwinProcessStartIdentity(procs.get(301)!.bsd) },
    });

    await expect(resolveLoopbackPeerProcesses({
      remoteAddress: '127.0.0.1',
      remotePort: 51_002,
      localPort: 7_956,
    })).resolves.toEqual({ ok: false, reason: 'peer_unresolved' });

    await expect(resolveLoopbackPeerProcesses({
      remoteAddress: '127.0.0.1',
      remotePort: 51_003,
      localPort: 7_956,
    })).resolves.toEqual({ ok: false, reason: 'peer_unresolved' });

    await expect(resolveLoopbackPeerProcesses({
      remoteAddress: '127.0.0.1',
      remotePort: 51_004,
      localPort: 7_956,
    })).resolves.toEqual({ ok: false, reason: 'peer_unresolved' });
  });

  it('refuses to pair a matched socket with a same-second replacement process identity', async () => {
    setPlatformForTest('darwin');
    const socket: DarwinSocketFdEntry = {
      fd: 4, shared: false, inode: 7n, pcb: 0xabc7n, family: 2,
      kind: DARWIN_SOCKINFO_TCP, localPort: 51_007, remotePort: 7_956,
      tcpState: DARWIN_TCPS_ESTABLISHED,
    };
    const procs = new Map<number, SyntheticProc>([
      [100, makeProc(100, 1, { tvsec: 1000n, tvusec: 100n })],
      [104, makeProc(104, 100, { tvsec: 1000n, tvusec: 104n, sockets: [socket] })],
    ]);
    const base = createSyntheticDarwinProvider(procs);
    let replaced = false;
    __setDarwinLibprocProviderForTest({
      ...base,
      readProcessSocketFdInfo: (pid, fd) => {
        const result = base.readProcessSocketFdInfo(pid, fd);
        if (pid === 104 && fd === 4 && !replaced) {
          replaced = true;
          procs.set(104, makeProc(104, 100, { tvsec: 1000n, tvusec: 999n }));
        }
        return result;
      },
    });

    await expect(resolveLoopbackPeerProcesses({
      remoteAddress: '127.0.0.1', remotePort: 51_007, localPort: 7_956,
    })).resolves.toEqual({ ok: false, reason: 'peer_unresolved' });
    expect(replaced).toBe(true);
  });

  it('enforces total budgetMs across birth-identity lookup and fails closed when any PID hits the FD buffer cap', async () => {
    setPlatformForTest('darwin');
    const procs = new Map<number, SyntheticProc>([
      [301, makeProc(301, 100, {
        sockets: [{
          fd: 4,
          shared: false,
          inode: 1n,
          pcb: 0xabc1n,
          family: 2,
          kind: DARWIN_SOCKINFO_TCP,
          localPort: 52_001,
          remotePort: 7_956,
          tcpState: DARWIN_TCPS_ESTABLISHED,
        }],
      })],
    ]);

    let nowMs = 1_000;
    const dateNowSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    try {
      __setDarwinLibprocProviderForTest(createSyntheticDarwinProvider(procs, {
        onReadBsd: (_pid, base) => {
          // Simulate a 60ms delay during holder birth-identity resolution under budgetMs: 5.
          nowMs += 60;
          return base;
        },
      }));

      const target: DarwinPeerScanBatchTarget = {
        clientPort: 52_001,
        serverPort: 7_956,
        pcbs: new Set(),
        holdersByPid: new Map(),
      };
      const outcome = await darwinRunPeerSocketScanPass([target], {
        sliceMs: 2,
        budgetMs: 5,
        yieldToEventLoop: async () => {},
      });
      expect(outcome).toBe('budget_exceeded');

      await expect(resolveLoopbackPeerProcesses({
        remoteAddress: '127.0.0.1',
        remotePort: 52_001,
        localPort: 7_956,
        scanTuning: { sliceMs: 2, budgetMs: 5 },
      })).resolves.toEqual({ ok: false, reason: 'peer_unresolved' });
    } finally {
      dateNowSpy.mockRestore();
    }

    // If another PID hits the 8 MiB FD buffer cap, the scan must fail closed (`scan_failed`)
    // rather than skipping that PID and falsely treating 301 as the unique holder.
    procs.set(399, makeProc(399, 100, { fdOverflow: true }));
    __setDarwinLibprocProviderForTest(createSyntheticDarwinProvider(procs));
    await expect(resolveLoopbackPeerProcesses({
      remoteAddress: '127.0.0.1',
      remotePort: 52_001,
      localPort: 7_956,
    })).resolves.toEqual({ ok: false, reason: 'peer_unresolved' });
  });

  it('walks parent lineage through pre-existing Codex native dispatcher on darwin and rejects pre-existing tools', async () => {
    setPlatformForTest('darwin');
    const procs = new Map<number, SyntheticProc>([
      [90, makeProc(90, 1, { comm: 'node', exePath: '/usr/local/bin/node' })],
      [100, makeProc(100, 1, { comm: 'node', exePath: '/opt/homebrew/bin/node', argv: ['node', '/opt/codex.js'] })],
      [101, makeProc(101, 100, { comm: 'codex', exePath: '/opt/codex/codex', argv: ['/opt/codex/codex'] })],
      [102, makeProc(102, 101, {
        comm: 'codex-code-mode-',
        exePath: '/opt/codex/codex-code-mode-host',
        argv: ['/opt/codex/codex-code-mode-host'],
      })],
      [103, makeProc(103, 100, { comm: 'old-shell', exePath: '/bin/zsh', argv: ['/bin/zsh'] })],
    ]);
    __setDarwinLibprocProviderForTest(createSyntheticDarwinProvider(procs));

    const preexisting = snapshotProcessIdentities(100)!;
    expect(preexisting).toHaveLength(4);

    // Spawn a fresh tool process (104) under the pre-existing codex-code-mode-host (102),
    // and another child (105) under the pre-existing user shell (103).
    procs.set(104, makeProc(104, 102, { comm: 'botmux', exePath: '/usr/local/bin/botmux' }));
    procs.set(105, makeProc(105, 103, { comm: 'botmux', exePath: '/usr/local/bin/botmux' }));

    const ds: any = {
      session: { sessionId: 's-darwin', status: 'active', cliId: 'codex' },
      worker: { pid: 90, killed: false },
      chatId: 'oc_darwin',
      larkAppId: 'cli_darwin',
      workerGeneration: 3,
      localProcessAttestation: {
        backendType: 'pty',
        credentialIsolated: false,
        cliPid: 100,
        cliProcStart: darwinReadProcessStartIdentity(100),
        workerGeneration: 3,
      },
      managedTurnOrigin: {
        capability: 'ab'.repeat(32),
        turnId: 'om_darwin_turn',
        callerOpenId: 'ou_darwin_actor',
        preexistingProcessIdentities: preexisting,
      },
      initConfig: { apiOnly: false },
    };

    const resolveIdentity = vi.fn(async () => ({
      openId: 'ou_darwin_actor',
      type: 'user' as const,
      email: 'Darwin.User@Example.com',
    }));

    await expect(resolveDaemonCurrentActor({
      sessionId: 's-darwin',
      peer: { pid: 104, procStart: darwinReadProcessStartIdentity(104)! },
      findSession: () => ds,
      resolveIdentity,
    })).resolves.toEqual({
      ok: true,
      document: {
        schema: 'botmux.current-actor.v2',
        status: 'verified',
        actor: { email: 'darwin.user@example.com' },
        chatId: 'oc_darwin',
        turnId: 'om_darwin_turn',
      },
    });

    expect(resolveDaemonCurrentExecution({
      sessionId: 's-darwin',
      peer: { pid: 104, procStart: darwinReadProcessStartIdentity(104)! },
      findSession: () => ds,
    })).toMatchObject({
      status: 'verified',
      sessionId: 's-darwin',
      larkAppId: 'cli_darwin',
      turnId: 'om_darwin_turn',
    });

    // Descendant of pre-existing non-Codex shell (103) must fail closed.
    await expect(resolveDaemonCurrentActor({
      sessionId: 's-darwin',
      peer: { pid: 105, procStart: darwinReadProcessStartIdentity(105)! },
      findSession: () => ds,
      resolveIdentity,
    })).resolves.toEqual({ ok: false, error: 'current_actor_unverified' });
  });

  it('resolves CLI ancestor routing on darwin and stops at a daemonized macOS tmux server', () => {
    setPlatformForTest('darwin');
    const currentEnv = {
      BOTMUX: '1',
      BOTMUX_SESSION_ID: 's-pane',
      BOTMUX_LARK_APP_ID: 'cli_pane',
      BOTMUX_DAEMON_IPC_PORT: '7956',
    };
    const staleEnv = {
      BOTMUX: '1',
      BOTMUX_SESSION_ID: 's-pane',
      BOTMUX_LARK_APP_ID: 'cli_stale_conflict',
      BOTMUX_DAEMON_IPC_PORT: '7999',
    };
    const procs = new Map<number, SyntheticProc>([
      // Narrow tool shell -> pane CLI -> daemonized macOS tmux server (comm === 'tmux', ppid === 1).
      [40, makeProc(40, 30, { comm: 'zsh', env: { BOTMUX: '1', BOTMUX_SESSION_ID: 's-pane' } })],
      [30, makeProc(30, 20, { comm: 'codex', env: currentEnv })],
      [20, makeProc(20, 1, { comm: 'tmux', exePath: '/opt/homebrew/bin/tmux', env: staleEnv })],
    ]);
    __setDarwinLibprocProviderForTest(createSyntheticDarwinProvider(procs));

    expect(resolveBotmuxAncestorContext(40)).toEqual({
      sessionId: 's-pane',
      larkAppId: 'cli_pane',
      ipcPort: 7956,
    });

    // A non-daemonized tmux process (ppid > 1) or spoofed binary must NOT truncate lineage check.
    procs.set(20, makeProc(20, 10, { comm: 'tmux', exePath: '/opt/homebrew/bin/tmux', env: staleEnv }));
    procs.set(10, makeProc(10, 1, { comm: 'launchd-shim', env: {} }));
    expect(() => resolveBotmuxAncestorContext(40)).toThrow(CurrentActorError);
  });
});

describe.skipIf(process.platform !== 'darwin')('live darwin kernel libproc socket & lineage integration', () => {
  const children: ChildProcess[] = [];
  let server: Server | null = null;

  afterEach(async () => {
    __setForceNodeBunBridgeForTest(false);
    for (const child of children.splice(0)) {
      try { child.kill('SIGKILL'); } catch { /* exited */ }
    }
    if (server) {
      const closing = server;
      server = null;
      await new Promise<void>(resolve => closing.close(() => resolve()));
    }
  });

  it('keeps the live parent in a strict snapshot while its exited child awaits reaping', async () => {
    // Wait for kernel-confirmed zombie state, then hold the parent until both providers finish.
    const parent = spawn('python3', ['-c', [
      'import os, subprocess, sys, time',
      'child = os.fork()',
      'if child == 0: os._exit(0)',
      'deadline = time.monotonic() + 2',
      'while not subprocess.check_output(["ps", "-o", "stat=", "-p", str(child)]).strip().startswith(b"Z"):',
      '    if time.monotonic() >= deadline: raise RuntimeError("child did not exit")',
      'print("ready", flush=True)',
      'sys.stdin.read()',
      'os.waitpid(child, 0)',
    ].join('\n')], { stdio: ['pipe', 'pipe', 'inherit'] });
    const closed = once(parent, 'close');
    try {
      const ready = await Promise.race([once(parent.stdout, 'data'), closed]);
      expect(String(ready[0]).trim()).toBe('ready');
      for (const forceBridge of [false, true]) {
        __setForceNodeBunBridgeForTest(forceBridge);
        const birth = readAttestedProcessStartIdentity(parent.pid!);
        expect(birth).toBeDefined();
        expect(snapshotProcessIdentities(parent.pid!)).toEqual([`${parent.pid}:${birth}`]);
      }
    } finally {
      parent.stdin.end();
      await closed;
    }
  });

  it.each([
    ['default runtime provider', false],
    ['Node->Bun subprocess bridge', true],
  ])('maps a live loopback TCP client socket to its real child PID and attests turn lineage end-to-end (%s)', async (_label, forceBridge) => {
    __setForceNodeBunBridgeForTest(forceBridge);

    const selfStart = readAttestedProcessStartIdentity(process.pid);
    expect(selfStart).toMatch(/^\d+\.\d{6,}$/);
    const preexisting = snapshotProcessIdentities(process.pid);
    expect(preexisting).toBeDefined();
    expect(preexisting).toContain(`${process.pid}:${selfStart}`);

    let acceptedSocket: { remoteAddress?: string; remotePort?: number; localPort?: number } | undefined;
    let notifyAccepted!: () => void;
    const accepted = new Promise<void>((resolve) => { notifyAccepted = resolve; });

    server = createServer((socket) => {
      acceptedSocket = {
        remoteAddress: socket.remoteAddress,
        remotePort: socket.remotePort,
        localPort: socket.localPort,
      };
      notifyAccepted();
    });
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    const listenPort = (server.address() as { port: number }).port;

    const child = spawnTsEval(
      `
        import net from 'node:net';
        const sock = net.connect(${listenPort}, '127.0.0.1', () => {
          process.stdout.write('connected\\n');
        });
        setInterval(() => { void sock; }, 1000);
      `,
      {
        stdio: ['ignore', 'pipe', 'ignore'],
        env: {
          ...process.env,
          BOTMUX: '1',
          BOTMUX_SESSION_ID: 's-live-darwin',
          BOTMUX_LARK_APP_ID: 'cli_live_darwin',
          BOTMUX_DAEMON_IPC_PORT: String(listenPort),
        },
      },
    );
    children.push(child);

    await accepted;
    expect(acceptedSocket?.remotePort).toBeGreaterThan(0);

    if (forceBridge) {
      await expect(resolveLoopbackPeerProcesses({
        remoteAddress: acceptedSocket!.remoteAddress,
        remotePort: acceptedSocket!.remotePort,
        localPort: acceptedSocket!.localPort,
        scanTuning: { sliceMs: 1, budgetMs: 1 },
      })).resolves.toEqual({ ok: false, reason: 'peer_unresolved' });
    }

    const peerResult = await resolveLoopbackPeerProcesses({
      remoteAddress: acceptedSocket!.remoteAddress,
      remotePort: acceptedSocket!.remotePort,
      localPort: acceptedSocket!.localPort,
    });
    expect(peerResult).toEqual({
      ok: true,
      peer: {
        pid: child.pid!,
        procStart: readAttestedProcessStartIdentity(child.pid!)!,
      },
    });
    if (!peerResult.ok) return;

    expect(resolveBotmuxAncestorContext(child.pid!)).toEqual({
      sessionId: 's-live-darwin',
      larkAppId: 'cli_live_darwin',
      ipcPort: listenPort,
    });

    const ds: any = {
      session: { sessionId: 's-live-darwin', status: 'active' },
      worker: { pid: process.pid, killed: false },
      chatId: 'oc_live_darwin',
      larkAppId: 'cli_live_darwin',
      workerGeneration: 1,
      localProcessAttestation: {
        backendType: 'pty',
        credentialIsolated: false,
        cliPid: process.pid,
        cliProcStart: selfStart,
        workerGeneration: 1,
      },
      managedTurnOrigin: {
        capability: 'cd'.repeat(32),
        turnId: 'om_live_darwin',
        callerOpenId: 'ou_live_actor',
        preexistingProcessIdentities: preexisting!,
      },
      initConfig: { apiOnly: false },
    };

    await expect(resolveDaemonCurrentActor({
      sessionId: 's-live-darwin',
      peer: peerResult.peer,
      findSession: () => ds,
      resolveIdentity: async () => ({
        openId: 'ou_live_actor',
        type: 'user',
        email: 'live.darwin@example.com',
      }),
    })).resolves.toMatchObject({
      ok: true,
      document: {
        status: 'verified',
        actor: { email: 'live.darwin@example.com' },
        chatId: 'oc_live_darwin',
        turnId: 'om_live_darwin',
      },
    });
  });
});
