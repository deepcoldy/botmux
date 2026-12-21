/**
 * 验证 loopback peer 校验失败时，服务端诊断日志能清楚区分两类根因：
 *   1. peer_unresolved（未解析出唯一 socket 持有人，例如 setuid bwrap 下 /proc/<pid>/fd EACCES）
 *   2. peer_lineage_unproven（已拿到 peer PID，但血缘回溯或沙箱叶进程证明失败）
 * 同时确保对外 403 error 契约与现有行为完全不变。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  resetOriginAuthRefusalLogCache,
  setIpcAuthSecret,
  startIpcServer,
  type IpcServerHandle,
} from '../src/core/dashboard-ipc-server.js';
import * as workerPool from '../src/core/worker-pool.js';
import * as bots from '../src/bot-registry.js';
import * as attestation from '../src/core/current-actor-attestation.js';
import { config } from '../src/config.js';
import { prepareLarkToolEnv, type LarkToolBinding } from '../src/core/lark-tool-binding.js';
import { logger } from '../src/utils/logger.js';
import { CURRENT_EXECUTION_IDENTITY_ROUTE } from '../src/cli/current-execution.js';
import { daemonIpcAuthHeaders } from '../src/core/daemon-ipc-auth.js';
import { PROTECTED_LOOPBACK_ATTESTATION_HEADER } from '../src/core/protected-loopback-attestation.js';
import { parseTriggerUserAuthConfig } from '../src/services/trigger-user-auth.js';

function withLinuxPlatform<T>(fn: () => Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  return fn().finally(() => {
    if (original) Object.defineProperty(process, 'platform', original);
  });
}

describe('loopback peer refusal diagnostics across IPC routes', () => {
  let dir: string;
  let previousDataDir: string;
  let ipc: IpcServerHandle | undefined;
  let session: any;
  let binding: LarkToolBinding;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'peer-refusal-diag-'));
    previousDataDir = config.session.dataDir;
    config.session.dataDir = dir;
    resetOriginAuthRefusalLogCache();
    binding = prepareLarkToolEnv({
      env: { PATH: '/usr/bin:/bin' },
      dataDir: dir,
      sessionId: 'diag-session-01',
      appId: 'cli_diag',
    });
    session = {
      session: {
        sessionId: 'diag-session-01',
        status: 'active',
        replyTargets: { om_turn: { senderOpenId: 'ou_sender' } },
      },
      larkAppId: 'cli_diag',
      chatId: 'oc_diag',
      chatType: 'p2p',
      worker: { pid: process.pid, killed: false },
      workerGeneration: 1,
      managedTurnOrigin: {
        turnId: 'om_turn',
        capability: 'cap-secret-never-logged',
        callerOpenId: 'ou_sender',
        preexistingProcessIdentities: ['100:1'],
      },
    };
    vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(
      id => (id === 'diag-session-01' ? session : undefined),
    );
    vi.spyOn(bots, 'getBot').mockReturnValue({
      config: { larkAppId: 'cli_diag', larkAppSecret: 'diag-secret' },
    } as any);
    warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    setIpcAuthSecret('host-diag-key');
    ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
  });

  afterEach(async () => {
    await ipc?.close();
    ipc = undefined;
    config.session.dataDir = previousDataDir;
    setIpcAuthSecret(null);
    resetOriginAuthRefusalLogCache();
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  const warnMessages = (): string[] => warnSpy.mock.calls.map(args => String(args[0]));

  async function postLarkToolIdentity(body: Record<string, unknown>, extraHeaders: Record<string, string> = {}) {
    return fetch(`http://127.0.0.1:${ipc!.port}/api/sessions/diag-session-01/lark-tool-identity`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-botmux-lark-session': binding.accessKey,
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    });
  }

  it('distinguishes peer_unresolved (e.g. fd EACCES) from peer_lineage_unproven on lark-tool-identity without changing 403 contract', async () => {
    await withLinuxPlatform(async () => {
      // 场景 1：根本扫不到 loopback socket 持有人（典型如 setuid-root bwrap 下 /proc/<pid>/fd EACCES）
      vi.spyOn(attestation, 'resolveLoopbackPeerProcesses').mockImplementationOnce(async (input) => {
        input.onRefusal?.('no_socket_holder(fd_eacces=3)');
        return { ok: false, reason: 'peer_unresolved' };
      });
      const r1 = await postLarkToolIdentity({ mode: 'user' });
      expect(r1.status).toBe(403);
      expect(await r1.json()).toEqual({ ok: false, error: 'current_execution_unverified' });
      expect(warnMessages().some(line =>
        line.includes('[origin-auth] refused lark_tool_user for diag-ses: peer_unresolved')
        && line.includes('peer_unresolved: no_socket_holder(fd_eacces=3)'),
      )).toBe(true);

      // 场景 2：已拿到 peer PID，但血缘回溯/沙箱叶进程证明失败（因 reason 不同，不与场景 1 互相限流）
      vi.spyOn(attestation, 'resolveLoopbackPeerProcesses').mockResolvedValueOnce({
        ok: true,
        peer: { pid: 4321, procStart: '9988' },
      });
      vi.spyOn(attestation, 'attestCurrentExecutionLoopbackPeer').mockImplementationOnce((input) => {
        input.onRefusal?.('lineage walk stopped: pid 4300 comm "agy-real" was pre-existing; trusted roots 4200');
        return null;
      });
      const r2 = await postLarkToolIdentity({ mode: 'user' });
      expect(r2.status).toBe(403);
      expect(await r2.json()).toEqual({ ok: false, error: 'current_execution_unverified' });
      expect(warnMessages().some(line =>
        line.includes('[origin-auth] refused lark_tool_user for diag-ses: peer_lineage_unproven')
        && line.includes('peerPid=4321; lineage walk stopped: pid 4300 comm "agy-real" was pre-existing; trusted roots 4200'),
      )).toBe(true);

      // 场景 3：同一 (session, route, reason) 在限流窗口内即使 peerPid 变化也不重复刷屏
      const countBefore = warnMessages().length;
      vi.spyOn(attestation, 'resolveLoopbackPeerProcesses').mockResolvedValueOnce({
        ok: true,
        peer: { pid: 5555, procStart: '9999' },
      });
      vi.spyOn(attestation, 'attestCurrentExecutionLoopbackPeer').mockImplementationOnce((input) => {
        input.onRefusal?.('no complete cli or engine attestation');
        return null;
      });
      const r3 = await postLarkToolIdentity({ mode: 'user' });
      expect(r3.status).toBe(403);
      expect(await r3.json()).toEqual({ ok: false, error: 'current_execution_unverified' });
      expect(warnMessages().length).toBe(countBefore);

      // 绝不泄露 capability token
      expect(warnMessages().join('\n')).not.toContain('cap-secret-never-logged');
    });
  });

  it('keeps no_live_origin distinct and logs invalid proxy attestation on lark-tool-identity', async () => {
    await withLinuxPlatform(async () => {
      // 无效 proxy attestation 单独记录 proxy_peer_unverified，对外仍返回 current_execution_unverified
      const badProxy = await postLarkToolIdentity(
        { mode: 'user' },
        { [PROTECTED_LOOPBACK_ATTESTATION_HEADER]: 'forged-token' },
      );
      expect(badProxy.status).toBe(403);
      expect(await badProxy.json()).toEqual({ ok: false, error: 'current_execution_unverified' });
      expect(warnMessages().some(line =>
        line.includes('[origin-auth] refused lark_tool_identity for diag-ses: proxy_peer_unverified'),
      )).toBe(true);

      // 无活跃 turn origin 仍记录 no_live_origin，不误报 peer_unresolved
      session.managedTurnOrigin = undefined;
      vi.spyOn(attestation, 'resolveLoopbackPeerProcesses').mockResolvedValueOnce({
        ok: false,
        reason: 'peer_unresolved',
      });
      const noOrigin = await postLarkToolIdentity({ mode: 'user' });
      expect(noOrigin.status).toBe(403);
      expect(await noOrigin.json()).toEqual({
        ok: false,
        error: 'No current requesting user; --as user requires their authorization',
      });
      expect(warnMessages().some(line =>
        line.includes('[origin-auth] refused lark_tool_user for diag-ses: no_live_origin'),
      )).toBe(true);
    });
  });

  it('distinguishes peer_unresolved and peer_lineage_unproven on lark-tool-identity machineCredential route', async () => {
    vi.mocked(bots.getBot).mockReturnValue({
      config: {
        larkAppId: 'cli_diag',
        larkAppSecret: 'diag-secret',
        triggerUserAuth: parseTriggerUserAuthConfig({ enabled: true, capabilities: ['bytecloud'] }),
      },
    } as any);
    await withLinuxPlatform(async () => {
      vi.spyOn(attestation, 'resolveLoopbackPeerProcesses').mockImplementationOnce(async (input) => {
        input.onRefusal?.('socket_inode_not_found');
        return { ok: false, reason: 'peer_unresolved' };
      });
      const r1 = await postLarkToolIdentity({ mode: 'user', machineCredential: true });
      expect(r1.status).toBe(403);
      expect(await r1.json()).toEqual({ ok: false, error: 'current_execution_unverified' });
      expect(warnMessages().some(line =>
        line.includes('[origin-auth] refused lark_tool_machine_user for diag-ses: peer_unresolved')
        && line.includes('peer_unresolved: socket_inode_not_found'),
      )).toBe(true);

      vi.spyOn(attestation, 'resolveLoopbackPeerProcesses').mockResolvedValueOnce({
        ok: true,
        peer: { pid: 6100, procStart: '777' },
      });
      vi.spyOn(attestation, 'attestCurrentExecutionLoopbackPeer').mockImplementationOnce((input) => {
        input.onRefusal?.('no complete cli or engine attestation');
        return null;
      });
      const r2 = await postLarkToolIdentity({ mode: 'user', machineCredential: true });
      expect(r2.status).toBe(403);
      expect(await r2.json()).toEqual({ ok: false, error: 'current_execution_unverified' });
      expect(warnMessages().some(line =>
        line.includes('[origin-auth] refused lark_tool_machine_user for diag-ses: peer_lineage_unproven')
        && line.includes('peerPid=6100; no complete cli or engine attestation'),
      )).toBe(true);
    });
  });

  it('distinguishes execution_peer_unresolved from execution_peer_lineage_unproven on session auth-request route', async () => {
    const authPath = '/api/sessions/diag-session-01/auth-request';
    const postHostAuthRequest = () => fetch(`http://127.0.0.1:${ipc!.port}${authPath}`, {
      method: 'POST',
      headers: daemonIpcAuthHeaders({
        secret: 'host-diag-key',
        port: ipc!.port,
        method: 'POST',
        path: authPath,
        headers: { 'content-type': 'application/json' },
      }),
      body: JSON.stringify({ scopes: ['im:chat:read'] }),
    });

    vi.spyOn(attestation, 'resolveLoopbackPeerProcesses').mockImplementationOnce(async (input) => {
      input.onRefusal?.('no_socket_holder(fd_eacces=2)');
      return { ok: false, reason: 'peer_unresolved' };
    });
    const r1 = await postHostAuthRequest();
    expect(r1.status).toBe(403);
    expect(await r1.json()).toEqual({ ok: false, error: 'current_actor_unverified' });
    expect(warnMessages().some(line =>
      line.includes('[session-auth] session=diag-session-01 action=auth-request reason=execution_peer_unresolved')
      && line.includes('peer_unresolved: no_socket_holder(fd_eacces=2)'),
    )).toBe(true);

    vi.spyOn(attestation, 'resolveLoopbackPeerProcesses').mockResolvedValueOnce({
      ok: true,
      peer: { pid: 8765, procStart: '4321' },
    });
    vi.spyOn(attestation, 'attestCurrentExecutionLoopbackPeer').mockImplementationOnce((input) => {
      input.onRefusal?.('lineage walk stopped: no trusted root reached, ended at pid 1; trusted roots 200');
      return null;
    });
    const r2 = await postHostAuthRequest();
    expect(r2.status).toBe(403);
    expect(await r2.json()).toEqual({ ok: false, error: 'current_actor_unverified' });
    expect(warnMessages().some(line =>
      line.includes('[session-auth] session=diag-session-01 action=auth-request reason=execution_peer_lineage_unproven')
      && line.includes('peerPid=8765; lineage walk stopped: no trusted root reached, ended at pid 1; trusted roots 200'),
    )).toBe(true);
  });

  it('classifies scan budget exhaustion as a transient public reason without exposing host details', async () => {
    await withLinuxPlatform(async () => {
      vi.spyOn(attestation, 'resolveLoopbackPeerProcesses').mockImplementationOnce(async (input) => {
        input.onRefusal?.('scan_budget_exceeded');
        return { ok: false, reason: 'peer_unresolved' };
      });
      const larkTool = await postLarkToolIdentity({ mode: 'user' });
      expect(larkTool.status).toBe(403);
      expect(await larkTool.json()).toEqual({
        ok: false,
        error: 'current_execution_unverified',
        reason: 'peer_scan_timeout',
      });

      vi.spyOn(attestation, 'resolveLoopbackPeerProcesses').mockImplementationOnce(async (input) => {
        input.onRefusal?.('scan_budget_exceeded');
        return { ok: false, reason: 'peer_unresolved' };
      });
      const identity = await fetch(`http://127.0.0.1:${ipc!.port}${CURRENT_EXECUTION_IDENTITY_ROUTE}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 'diag-session-01', tool: 'lark-cli', as: 'ou_sender' }),
      });
      expect(identity.status).toBe(403);
      const body = await identity.json();
      expect(body).toMatchObject({
        status: 'blocked',
        error: 'current_execution_unverified',
        reason: 'peer_scan_timeout',
      });
      expect(JSON.stringify(body)).not.toContain('scan_budget_exceeded');
      expect(JSON.stringify(body)).not.toMatch(/pid|fd|proc|load|\d+ms/i);
      expect(warnMessages().some(line => line.includes('peer_unresolved: scan_budget_exceeded'))).toBe(true);
    });
  });

  it('propagates low-level peer_unresolved detail on current-execution-identity without changing 403 contract', async () => {
    vi.spyOn(attestation, 'resolveLoopbackPeerProcesses').mockImplementationOnce(async (input) => {
      input.onRefusal?.('no_socket_holder(fd_eacces=4)');
      return { ok: false, reason: 'peer_unresolved' };
    });
    const res = await fetch(`http://127.0.0.1:${ipc!.port}${CURRENT_EXECUTION_IDENTITY_ROUTE}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'diag-session-01', tool: 'lark-cli' }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      status: 'blocked',
      error: 'current_execution_unverified',
      reason: 'peer_unresolved',
    });
    expect(warnMessages().some(line =>
      line.includes('[trigger-user-auth] refused lark-cli identity for diag-ses: peer_unresolved')
      && line.includes('peer_unresolved: no_socket_holder(fd_eacces=4)'),
    )).toBe(true);
  });
});
