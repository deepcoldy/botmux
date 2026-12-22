import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveDaemonCurrentExecution } from '../src/core/current-execution.js';
import { codexAppEngineHasExited, captureAttachedCodexAppProcessIdentity, captureCodexAppProcessIdentity, verifyCodexAppProcessIdentity } from '../src/services/codex-app-process-attestation.js';
import { DARWIN_SZOMB, __setDarwinLibprocProviderForTest, __setForceNodeBunBridgeForTest, parseDarwinPipeFdIdentity, darwinReadProcessStdioIdentity, type DarwinLibprocProvider } from '../src/utils/darwin-libproc.js';

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const nodes = new Map<number, { parent: number; path: string; argv: string[]; birth: bigint; endpoints: string[]; zombie?: boolean }>();
const identity = { launcherPid: 60, launcherProcStart: '60.000001', enginePid: 70, engineProcStart: '70.000001' };
let reads = 0;
let reuse = false;
const provider: DarwinLibprocProvider = {
  listAllPids: () => [...nodes.keys()],
  readProcessBsdInfo: (pid, includeZombie = false) => {
    const n = nodes.get(pid);
    if (!n) return undefined;
    // Model XNU's arg gate: with arg 0 proc_find misses a zombie and the kernel
    // returns ESRCH (proc_find_zombref only runs when arg is nonzero), so the
    // FFI wrapper yields undefined. The exit proof must thread includeZombie.
    if (n.zombie && !includeZombie) return undefined;
    const birth = reuse && pid === 70 && ++reads > 1 ? n.birth + 1n : n.birth;
    return { pid, ppid: n.parent, uid: 501, status: n.zombie ? DARWIN_SZOMB : 2, comm: 'runtime', name: 'runtime', startTvsec: birth, startTvusec: 1n };
  },
  readProcessParentInfo: pid => { const n = nodes.get(pid); return n ? { pid, ppid: n.parent, status: 2 } : 'gone'; },
  listProcessSocketFds: () => [],
  readProcessSocketFdInfo: () => undefined,
  readProcessPipeFdIdentity: (pid, fd) => nodes.get(pid)?.endpoints[fd],
  readProcessPath: pid => nodes.get(pid)?.path,
  readProcessArgsAndEnv: pid => { const n = nodes.get(pid); return n ? { execPath: n.path, argv: n.argv, env: {} } : undefined; },
};
beforeEach(() => {
  Object.defineProperty(process, 'platform', { ...platform, value: 'darwin' });
  nodes.clear(); reads = 0; reuse = false;
  const add = (pid: number, parent: number, path: string, argv: string[]) => nodes.set(pid, { parent, path, argv, birth: BigInt(pid), endpoints: ['pipe:1001', 'pipe:1002'] });
  add(40, 1, '/bin/sh', ['sh']);
  add(50, 40, '/bin/botmux', ['botmux', '__codex-app-runner', '--session-id', 's1']);
  add(60, 50, '/bin/node', ['node', '/npm/codex.js', 'app-server', '--listen', 'stdio://']);
  add(70, 60, '/bin/codex', ['codex', 'app-server', '--listen', 'stdio://']);
  __setDarwinLibprocProviderForTest(provider);
});
afterEach(() => {
  __setDarwinLibprocProviderForTest(null);
  Object.defineProperty(process, 'platform', platform);
});

describe('macOS signed Codex App process proof', () => {
  it('binds the native child to inherited stdio and the backend birth', () => {
    expect(captureCodexAppProcessIdentity(60)).toEqual(identity);
    expect(verifyCodexAppProcessIdentity(identity, 40)).toEqual(identity);
    expect(captureAttachedCodexAppProcessIdentity(40, 's1', '/bin/botmux')).toEqual(identity);
  });
  it('supports a directly launched native app-server', () => {
    expect(captureCodexAppProcessIdentity(70)).toEqual({ ...identity, launcherPid: 70, launcherProcStart: identity.engineProcStart });
  });
  it('rejects an unrelated backend and a mismatched session or executable', () => {
    expect(verifyCodexAppProcessIdentity(identity, 70)).toBeUndefined();
    expect(captureAttachedCodexAppProcessIdentity(40, 's2', '/bin/botmux')).toBeUndefined();
    expect(captureAttachedCodexAppProcessIdentity(40, 's1', '/fake/botmux')).toBeUndefined();
  });
  it('rejects argv spoofing and a different kernel executable', () => {
    nodes.get(70)!.path = '/bin/sh';
    expect(captureCodexAppProcessIdentity(60)).toBeUndefined();
    nodes.get(70)!.path = '/bin/codex'; nodes.get(70)!.argv.push('--extra');
    expect(captureCodexAppProcessIdentity(60)).toBeUndefined();
  });
  it('rejects changed or unreadable inherited RPC endpoints', () => {
    nodes.get(70)!.endpoints[1] = 'pipe:999';
    expect(captureCodexAppProcessIdentity(60)).toBeUndefined();
    nodes.get(60)!.endpoints = [];
    expect(captureCodexAppProcessIdentity(60)).toBeUndefined();
  });
  it('rejects ambiguous native children', () => {
    nodes.set(71, { ...nodes.get(70)!, birth: 71n });
    expect(captureCodexAppProcessIdentity(60)).toBeUndefined();
  });
  it('rejects stale and mid-read reused PID birth tokens', () => {
    expect(verifyCodexAppProcessIdentity({ ...identity, engineProcStart: '69.000001' }, 40)).toBeUndefined();
    reuse = true;
    expect(captureCodexAppProcessIdentity(60)).toBeUndefined();
  });
  it('parses the real XNU pipe_fdinfo layout (184 bytes, handle @160)', () => {
    // Kernel ABI pinned from apple-oss-distributions/xnu bsd/sys/proc_info.h +
    // bsd/kern/proc_info.c: LP64 `struct pipe_fdinfo` is 184 bytes and
    // `pipe_handle` sits at offset 160. Offset 176 is `pipe_status`, not a handle.
    const REAL_SIZE = 184;
    const HANDLE_OFF = 160;
    const buf = new Uint8Array(REAL_SIZE);
    expect(parseDarwinPipeFdIdentity(buf)).toBeUndefined();
    new DataView(buf.buffer).setBigUint64(HANDLE_OFF, 0x123456789abcdef0n, true);
    expect(parseDarwinPipeFdIdentity(buf)).toBe('pipe:1311768467463790320');
    // A truncated payload cannot carry the full struct.
    expect(parseDarwinPipeFdIdentity(buf.subarray(0, REAL_SIZE - 1))).toBeUndefined();
    // A nonzero pipe_status at offset 176 must not be mistaken for the handle.
    const statusOnly = new Uint8Array(REAL_SIZE);
    new DataView(statusOnly.buffer).setInt32(176, 3, true);
    expect(parseDarwinPipeFdIdentity(statusOnly)).toBeUndefined();
    // Writing the status field beside a valid handle leaves the handle intact.
    new DataView(buf.buffer).setInt32(176, 3, true);
    expect(parseDarwinPipeFdIdentity(buf)).toBe('pipe:1311768467463790320');
    // The earlier 208-byte/@176 guess was never a kernel response; a buffer
    // carrying a value only at @176 yields no identity at the correct offset.
    const wrongLayout = new Uint8Array(208);
    new DataView(wrongLayout.buffer).setBigUint64(176, 123n, true);
    expect(parseDarwinPipeFdIdentity(wrongLayout)).toBeUndefined();
  });
  it('threads the zombie proc arg and classifies an unreaped zombie as exited', () => {
    expect(codexAppEngineHasExited(identity)).toBe(false);
    nodes.get(70)!.zombie = true;
    // A real zombie still answers kill(pid, 0) successfully. If the nonzero
    // proc_pidinfo arg is not forwarded, the kernel read yields nothing and the
    // kill fallback wrongly reports the zombie as alive.
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(((pid: number) => pid === 70) as typeof process.kill);
    const bsdSpy = vi.spyOn(provider, 'readProcessBsdInfo');
    try {
      expect(codexAppEngineHasExited(identity)).toBe(true);
      expect(bsdSpy).toHaveBeenCalledWith(70, true);
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      bsdSpy.mockRestore();
      killSpy.mockRestore();
    }
  });
  it('admits only fresh tools after the signed native root is published', () => {
    nodes.set(90, { parent: 1, path: '/bin/botmux', argv: ['botmux'], birth: 90n, endpoints: [] });
    nodes.set(100, { parent: 70, path: '/bin/sh', argv: ['sh'], birth: 100n, endpoints: [] });
    const ds: any = {
      session: { sessionId: 's1', status: 'active', cliId: 'codex-app' },
      worker: { pid: 90, killed: false, connected: true },
      chatId: 'oc_chat', larkAppId: 'cli_app', workerGeneration: 7,
      initConfig: { apiOnly: false },
      localProcessAttestation: { cliPid: 40, cliProcStart: '40.000001', workerGeneration: 7 },
      managedTurnOrigin: { capability: 'ca'.repeat(32), turnId: 'turn2',
        preexistingProcessIdentities: ['40:40.000001', '50:50.000001', '60:60.000001', '70:70.000001'] },
    };
    const check = (pid = 100) => resolveDaemonCurrentExecution({ sessionId: 's1', peer: { pid, procStart: pid + '.000001' }, findSession: () => ds });
    expect(check()).toBeNull();
    const proven = verifyCodexAppProcessIdentity(identity, 40)!;
    Object.assign(ds.localProcessAttestation, { enginePid: proven.enginePid, engineProcStart: proven.engineProcStart });
    expect(check()).toMatchObject({ status: 'verified', turnId: 'turn2' });
    ds.managedTurnOrigin.preexistingProcessIdentities.push('100:100.000001');
    nodes.set(101, { ...nodes.get(100)!, parent: 100, birth: 101n });
    expect(check()).toBeNull(); expect(check(101)).toBeNull();
    nodes.set(102, { ...nodes.get(100)!, parent: 70, birth: 102n });
    expect(check(102)).toMatchObject({ status: 'verified' });
    nodes.get(70)!.birth = 71n;
    expect(check(102)).toBeNull();
  });
  it.skipIf(platform.value !== 'darwin')('uses the same pipe/socket identity through the Bun and Node bridge', (ctx) => {
    Object.defineProperty(process, 'platform', platform);
    __setDarwinLibprocProviderForTest(null);
    // fd 1 is a pipe/socket under captured CI output but can be a TTY or regular
    // file under an interactive shell; find any inherited pipe/socket endpoint.
    let fd = -1;
    let direct: string | undefined;
    for (let candidate = 0; candidate <= 64; candidate++) {
      const identity = darwinReadProcessStdioIdentity(process.pid, candidate);
      if (identity) { fd = candidate; direct = identity; break; }
    }
    // A normal pass here would be a false green when no endpoint exists; skip.
    if (fd < 0) return ctx.skip();
    __setForceNodeBunBridgeForTest(true);
    const bridged = darwinReadProcessStdioIdentity(process.pid, fd);
    expect(direct).toBeDefined(); expect(bridged).toEqual(direct);
  });
});
