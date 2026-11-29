import { spawn, type ChildProcess } from 'node:child_process';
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
  DARWIN_PROC_BSDINFO_SIZE,
  DARWIN_PROC_FDINFO_SIZE,
  DARWIN_PROC_FP_SHARED,
  DARWIN_PROX_FDTYPE_SOCKET,
  DARWIN_SOCKET_FDINFO_SIZE,
  DARWIN_SOCKINFO_TCP,
  DARWIN_SZOMB,
  DARWIN_TCPS_ESTABLISHED,
  darwinReadProcessStartIdentity,
  parseDarwinProcArgs2,
  parseDarwinProcessBsdInfo,
  parseDarwinSocketFdInfo,
  parseDarwinSocketFdList,
  type DarwinLibprocProvider,
  type DarwinProcArgs,
  type DarwinProcessBsdInfo,
  type DarwinSocketFdEntry,
} from '../src/utils/darwin-libproc.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';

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
  const chunks: number[] = [0, 0, 0, 0];
  chunks.push(...enc.encode(input.execPath), 0);
  for (let i = 0; i < (input.paddingNulls ?? 3); i++) chunks.push(0);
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
}

function createSyntheticDarwinProvider(
  procs: Map<number, SyntheticProc>,
  hooks: { onFormatStart?: (info: DarwinProcessBsdInfo) => string | undefined } = {},
): DarwinLibprocProvider {
  return {
    listAllPids: () => [...procs.keys()],
    readProcessBsdInfo: (pid) => procs.get(pid)?.bsd,
    listProcessSocketFds: (pid) => {
      const entry = procs.get(pid);
      if (!entry?.sockets) return entry ? [] : undefined;
      return [...entry.sockets.keys()];
    },
    readProcessSocketFdInfo: (pid, fd) => procs.get(pid)?.sockets?.get(fd),
    readProcessPath: (pid) => procs.get(pid)?.exePath,
    readProcessArgsAndEnv: (pid) => procs.get(pid)?.args,
    formatProcessStart: (info) => (
      hooks.onFormatStart
        ? hooks.onFormatStart(info)
        : `birth-${info.startTvsec}-${info.startTvusec}`
    ),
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
  };
}

afterEach(() => {
  __setDarwinLibprocProviderForTest(null);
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

  it('parses KERN_PROCARGS2 argv (including empty args) and stops env before XNU apple[] trailer', () => {
    const raw = buildProcArgs2Buffer({
      execPath: '/opt/homebrew/bin/botmux',
      paddingNulls: 5,
      argv: ['botmux', '', 'actor', '--json'],
      env: [
        'BOTMUX=1',
        'BOTMUX_SESSION_ID=sess-darwin',
        'COMPLEX_VAL=a=b=c',
      ],
      apple: [
        'executable_path=/opt/homebrew/bin/botmux',
        'security_config=0x0',
      ],
    });
    expect(parseDarwinProcArgs2(raw)).toEqual({
      execPath: '/opt/homebrew/bin/botmux',
      argv: ['botmux', '', 'actor', '--json'],
      env: {
        BOTMUX: '1',
        BOTMUX_SESSION_ID: 'sess-darwin',
        COMPLEX_VAL: 'a=b=c',
      },
    });
  });
});

describe('darwin libproc daemon peer & lineage attestation', () => {
  it('snapshots live session descendants while excluding zombies and caching microsecond birth tokens', () => {
    setPlatformForTest('darwin');
    const procs = new Map<number, SyntheticProc>([
      [100, makeProc(100, 1, { tvsec: 1000n, tvusec: 10n })],
      [101, makeProc(101, 100, { tvsec: 1001n, tvusec: 20n })],
      [102, makeProc(102, 101, { status: DARWIN_SZOMB, tvsec: 1002n, tvusec: 30n })],
      [200, makeProc(200, 1, { tvsec: 2000n, tvusec: 40n })],
    ]);
    let formatCalls = 0;
    __setDarwinLibprocProviderForTest(createSyntheticDarwinProvider(procs, {
      onFormatStart: (info) => {
        formatCalls++;
        return `lstart-${info.pid}-${info.startTvusec}`;
      },
    }));

    expect(snapshotProcessIdentities(100)).toEqual([
      '100:lstart-100-10',
      '101:lstart-101-20',
    ]);
    expect(formatCalls).toBe(2);

    // Second lookup hits the (pid, tvsec, tvusec) cache without spawning ps again.
    expect(darwinReadProcessStartIdentity(101)).toBe('lstart-101-20');
    expect(formatCalls).toBe(2);

    // Same-second PID reuse with a different microsecond birth bypasses the stale cache entry.
    procs.set(101, makeProc(101, 100, { tvsec: 1001n, tvusec: 999n }));
    expect(darwinReadProcessStartIdentity(101)).toBe('lstart-101-999');
    expect(formatCalls).toBe(3);
  });

  it('resolves unique loopback TCP peer, accepts intra-process dup(), and rejects shared/ambiguous sockets', async () => {
    setPlatformForTest('darwin');
    const procs = new Map<number, SyntheticProc>([
      // Single process holding client port 51001 -> 7956.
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
      // Single process holding dup()ed fds (fd 5 & fd 6) to the same PCB on 51002 -> 7956.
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
      // Cross-UID / SCM_RIGHTS shared fileglob: PROC_FP_SHARED set, but only 1 fd in this PID.
      [303, makeProc(303, 100, {
        sockets: [{
          fd: 7, shared: true, inode: 3n, pcb: 0xabc3n, family: 2,
          kind: DARWIN_SOCKINFO_TCP, localPort: 51_003, remotePort: 7_956, tcpState: DARWIN_TCPS_ESTABLISHED,
        }],
      })],
      // Inherited fd held by two processes (304 and 305) simultaneously.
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
      peer: { pid: 301, procStart: 'birth-1700000301-123456' },
    });

    await expect(resolveLoopbackPeerProcesses({
      remoteAddress: '127.0.0.1',
      remotePort: 51_002,
      localPort: 7_956,
    })).resolves.toEqual({
      ok: true,
      peer: { pid: 302, procStart: 'birth-1700000302-123456' },
    });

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
    for (const child of children.splice(0)) {
      try { child.kill('SIGKILL'); } catch { /* exited */ }
    }
    if (server) {
      const closing = server;
      server = null;
      await new Promise<void>(resolve => closing.close(() => resolve()));
    }
  });

  it('maps a live loopback TCP client socket to its real child PID and attests turn lineage end-to-end', async () => {
    const preexisting = snapshotProcessIdentities(process.pid);
    expect(preexisting).toBeDefined();
    expect(preexisting).toContain(`${process.pid}:${readProcessStartIdentity(process.pid)}`);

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

    const child = spawn(
      process.execPath,
      [
        '-e',
        `
          const net = require('node:net');
          const sock = net.connect(${listenPort}, '127.0.0.1', () => {
            process.stdout.write('connected\\n');
          });
          setInterval(() => {}, 1000);
        `,
      ],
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

    const peerResult = await resolveLoopbackPeerProcesses({
      remoteAddress: acceptedSocket!.remoteAddress,
      remotePort: acceptedSocket!.remotePort,
      localPort: acceptedSocket!.localPort,
    });
    expect(peerResult).toEqual({
      ok: true,
      peer: {
        pid: child.pid!,
        procStart: readProcessStartIdentity(child.pid!)!,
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
        cliProcStart: readProcessStartIdentity(process.pid),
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
