import './helpers/require-fenced-data-dir.js';
import { rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BindCommandDependencies } from '../src/platform/bind.js';
import {
  clearPlatformBinding,
  clearPlatformOAuthRedirectRepairThrough,
  ensurePendingPlatformMachineId,
  PLATFORM_BINDING_MAX_BYTES,
  PLATFORM_BINDING_PATH,
  PLATFORM_BINDING_REVISION_PATH,
  PLATFORM_PENDING_MACHINE_ID_PATH,
  readPlatformBinding,
  readPlatformBindingRevision,
  readPlatformBindings,
  readPendingPlatformOAuthCleanup,
  setPlatformSubdomainSeparator,
  setPlatformTeams,
  setPrimaryPlatformBinding,
  upsertPlatformBinding,
} from '../src/platform/binding.js';
import { cmdBind, cmdUnbind } from '../src/platform/bind.js';
import { readSecureHostFileSync, writeSecureHostFileSync } from '../src/platform/secure-host-file.js';

const h = {
  post: vi.fn(),
  poke: vi.fn(),
  repair: vi.fn(),
  open: vi.fn(),
  get bindings() { return readPlatformBindings(); },
  get primary() { return readPlatformBinding()?.platformUrl ?? null; },
};

const A = 'https://platform.example.com';
const B = 'https://staging.example.com';
const MACHINE_A = '0123456789abcdef';
const MACHINE_B = 'fedcba9876543210';

function seed(platformUrl: string, machineId: string, token = `token-${machineId}`): void {
  upsertPlatformBinding({ platformUrl, machineId, machineToken: token, name: `machine-${machineId}`, teams: [] });
}

function pendingMachineId(platformUrl = A): string | null {
  const raw = readSecureHostFileSync(PLATFORM_PENDING_MACHINE_ID_PATH, PLATFORM_BINDING_MAX_BYTES);
  if (raw === null) return null;
  const parsed = JSON.parse(raw) as { entries?: Record<string, string> };
  return parsed.entries?.[new URL(platformUrl).origin] ?? null;
}

function created(overrides: Record<string, unknown> = {}): { status: number; json: unknown } {
  return {
    status: 200,
    json: {
      sessionId: 'session-1',
      pollToken: 'poll-secret',
      userCode: 'ABCD-2345',
      verifyUrl: `${A}/verify?session=session-1`,
      expiresInSec: 60,
      intervalSec: 1,
      ...overrides,
    },
  };
}

function approved(token = 'approved-token', machineId = MACHINE_A): { status: number; json: unknown } {
  return { status: 200, json: { status: 'approved', machineId, machineToken: token } };
}

function deps(overrides: BindCommandDependencies = {}): BindCommandDependencies {
  return {
    isAgentContext: () => false,
    postJson: (...args: unknown[]) => h.post(...args),
    openBrowser: (...args: unknown[]) => h.open(...args),
    env: {},
    platform: 'linux',
    hostname: () => 'test-machine',
    newMachineId: () => MACHINE_A,
    sleep: async () => {},
    callDashboard: (...args: unknown[]) => h.poke(...args),
    readGlobalConfig: () => ({ remoteAccess: true }),
    mergeGlobalConfig: vi.fn(),
    repairOpenPlatformRedirects: (...args: unknown[]) => h.repair(...args),
    ...overrides,
  };
}

beforeEach(() => {
  clearPlatformBinding();
  h.post.mockReset();
  h.poke.mockReset().mockResolvedValue({ ok: false });
  h.repair.mockReset().mockResolvedValue({ ok: true, results: [], wanted: [] });
  h.open.mockReset();
  process.exitCode = 0;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  clearPlatformBinding();
  process.exitCode = 0;
  vi.mocked(console.log).mockRestore();
  vi.mocked(console.error).mockRestore();
});

describe('botmux bind <platform-url>', () => {
  it('runs create → pending → approved and persists exactly once', async () => {
    h.post
      .mockResolvedValueOnce(created())
      .mockResolvedValueOnce({ status: 200, json: { status: 'pending' } })
      .mockResolvedValueOnce(approved());

    await cmdBind([`${A}/`, '--no-open'], deps());

    expect(process.exitCode).toBe(0);
    expect(h.post).toHaveBeenCalledTimes(3);
    expect(h.post.mock.calls[0][0]).toBe(`${A}/api/bind-sessions`);
    expect(h.post.mock.calls[0][1]).toEqual({ machineId: MACHINE_A, hostname: 'test-machine' });
    expect(h.post.mock.calls[1][0]).toBe(`${A}/api/bind-sessions/session-1/poll`);
    expect(h.post.mock.calls[1][1]).toEqual({ pollToken: 'poll-secret', machineId: MACHINE_A });
    expect(h.bindings).toHaveLength(1);
    expect(h.bindings[0]).toMatchObject({ platformUrl: A, machineId: MACHINE_A, machineToken: 'approved-token' });
    expect(h.primary).toBe(A);
    expect(h.open).not.toHaveBeenCalled();
    expect(h.poke).toHaveBeenCalledWith(expect.objectContaining({ path: '/__cli/platform-rebind' }));
    const output = vi.mocked(console.log).mock.calls.map(call => String(call[0])).join('\n');
    expect(output).toContain('ABCD-2345');
    expect(output).toContain(`${A}/verify?session=session-1`);
    expect(output).toContain('[主平台]');
  });

  it.each([
    {
      name: 'never configured',
      current: {},
      expected: {
        remoteAccess: true,
        oauthRedirectBase: `https://m-${MACHINE_A}.platform.example.com`,
        oauthRedirectBaseSource: 'platform_auto',
      },
    },
    {
      name: 'existing remote-access user',
      current: { remoteAccess: true },
      expected: {
        oauthRedirectBase: `https://m-${MACHINE_A}.platform.example.com`,
        oauthRedirectBaseSource: 'platform_auto',
      },
    },
  ])('automatically enables the platform OAuth callback for $name', async ({ current, expected }) => {
    h.post.mockResolvedValueOnce(created()).mockResolvedValueOnce(approved());
    const mergeGlobalConfig = vi.fn();
    await cmdBind([A, '--no-open'], deps({ readGlobalConfig: () => current, mergeGlobalConfig }));
    expect(mergeGlobalConfig).toHaveBeenCalledExactlyOnceWith(expected);
    const output = vi.mocked(console.log).mock.calls.map(call => String(call[0])).join('\n');
    expect(output).toContain(`OAuth 回调地址: https://m-${MACHINE_A}.platform.example.com/oauth/callback`);
  });

  it('persists subdomainSeparator "-" advertised by the approved bind response', async () => {
    h.post
      .mockResolvedValueOnce(created())
      .mockResolvedValueOnce({ status: 200, json: { status: 'pending' } })
      .mockResolvedValueOnce({
        status: 200,
        json: {
          status: 'approved',
          machineId: MACHINE_A,
          machineToken: 'approved-token',
          subdomainSeparator: '-',
        },
      });
    await cmdBind([A, '--no-open'], deps());
    expect(readPlatformBinding()?.subdomainSeparator).toBe('-');
  });

  it('clears a learned "-" when a later bind response omits subdomainSeparator (platform default ".")', async () => {
    upsertPlatformBinding({
      platformUrl: A,
      machineId: MACHINE_A,
      machineToken: 'approved-token',
      subdomainSeparator: '-',
    });
    h.post
      .mockResolvedValueOnce(created())
      .mockResolvedValueOnce({ status: 200, json: { status: 'pending' } })
      .mockResolvedValueOnce(approved('approved-token', MACHINE_A));
    await cmdBind([A, '--no-open'], deps());
    expect(readPlatformBinding()?.subdomainSeparator).toBeUndefined();
    const nextAck = setPlatformSubdomainSeparator(undefined, A, {
      machineId: MACHINE_A, machineToken: 'approved-token',
    });
    expect(nextAck.changed).toBe(false);
    expect(nextAck.repairRevision).toBeGreaterThan(0);
  });

  it('runs best-effort redirect repair only after binding and automatic config are committed', async () => {
    h.post.mockResolvedValueOnce(created()).mockResolvedValueOnce(approved());
    const events: string[] = [];
    const mergeGlobalConfig = vi.fn(() => { events.push('config'); });
    h.repair.mockImplementation(async () => {
      events.push('repair');
      expect(h.bindings).toHaveLength(1);
      return { ok: true, results: [], wanted: [] };
    });

    await cmdBind([A, '--no-open'], deps({ readGlobalConfig: () => ({}), mergeGlobalConfig }));

    expect(events).toEqual(['config', 'repair']);
    expect(h.repair).toHaveBeenCalledExactlyOnceWith();
    expect(process.exitCode).toBe(0);
  });

  it.each([
    { name: 'login is required', failure: () => h.repair.mockResolvedValue({ ok: false, reason: 'login_required', message: 'login required' }) },
    { name: 'load failed', failure: () => h.repair.mockResolvedValue({ ok: false, reason: 'load_failed', message: '读取本机 Bot 配置失败：EACCES' }) },
    { name: 'repair throws', failure: () => h.repair.mockRejectedValue(new Error('cookies expired')) },
  ])('keeps a committed bind successful when $name', async ({ failure }) => {
    h.post.mockResolvedValueOnce(created()).mockResolvedValueOnce(approved());
    failure();

    await cmdBind([A, '--no-open'], deps());

    expect(h.primary).toBe(A);
    expect(process.exitCode).toBe(0);
    expect(vi.mocked(console.log).mock.calls.map(call => String(call[0])).join('\n')).toContain('绑定已成功');
  });

  it('leaves a durable repair generation when bind redirect repair fails', async () => {
    h.post.mockResolvedValueOnce(created()).mockResolvedValueOnce({
      status: 200,
      json: {
        status: 'approved', machineId: MACHINE_A, machineToken: 'approved-token', subdomainSeparator: '-',
      },
    });
    h.repair.mockRejectedValue(new Error('cookies expired'));
    await cmdBind([A, '--no-open'], deps());

    const nextAck = setPlatformSubdomainSeparator('-', A, {
      machineId: MACHINE_A, machineToken: 'approved-token',
    });
    expect(nextAck.changed).toBe(false);
    expect(nextAck.repairRevision).toBeGreaterThan(0);
  });

  it('does not print the success checkmark when repair loads zero bots', async () => {
    h.post.mockResolvedValueOnce(created()).mockResolvedValueOnce(approved());
    h.repair.mockResolvedValue({ ok: true, results: [], wanted: [] });

    await cmdBind([A, '--no-open'], deps());

    const output = vi.mocked(console.log).mock.calls.map(call => String(call[0])).join('\n');
    expect(output).toContain('没有符合条件的自建飞书 Bot');
    // 修复成功那句（含 ✓）不得出现；bind 主流程自身的 ✓ 与本断言无关。
    expect(output).not.toContain('已自动检查并补齐本机飞书 Bot 的开放平台回调白名单');
  });

  it('reports a load_failed repair honestly instead of a green checkmark', async () => {
    h.post.mockResolvedValueOnce(created()).mockResolvedValueOnce(approved());
    h.repair.mockResolvedValue({ ok: false, reason: 'load_failed', message: '读取本机 Bot 配置失败：EACCES' });

    await cmdBind([A, '--no-open'], deps());

    const output = vi.mocked(console.log).mock.calls.map(call => String(call[0])).join('\n');
    expect(output).toContain('未自动补齐');
    expect(output).toContain('EACCES');
    expect(output).not.toContain('已自动检查并补齐本机飞书 Bot');
  });

  it('refreshes an existing platform_auto callback when rebinding', async () => {
    h.post.mockResolvedValueOnce(created()).mockResolvedValueOnce(approved());
    const mergeGlobalConfig = vi.fn();

    await cmdBind([A, '--no-open'], deps({
      readGlobalConfig: () => ({
        remoteAccess: true,
        oauthRedirectBase: 'https://m-old.platform.example.com',
        oauthRedirectBaseSource: 'platform_auto',
      }),
      mergeGlobalConfig,
    }));

    expect(mergeGlobalConfig).toHaveBeenCalledExactlyOnceWith({
      oauthRedirectBase: `https://m-${MACHINE_A}.platform.example.com`,
      oauthRedirectBaseSource: 'platform_auto',
    });
  });

  it('skips an unchanged primary platform_auto rewrite when binding a secondary', async () => {
    seed(A, MACHINE_A);
    h.post.mockResolvedValueOnce({ status: 200, json: { machineId: MACHINE_B, machineToken: 'token-b-new' } });
    const blob = Buffer.from(JSON.stringify({ u: B, t: 'one-time-code' })).toString('base64url');
    const mergeGlobalConfig = vi.fn(() => { throw new Error('must not rewrite unchanged config'); });

    await cmdBind([blob], deps({
      newMachineId: () => MACHINE_B,
      readGlobalConfig: () => ({
        remoteAccess: true,
        oauthRedirectBase: `https://m-${MACHINE_A}.platform.example.com`,
        oauthRedirectBaseSource: 'platform_auto',
      }),
      mergeGlobalConfig,
    }));

    expect(mergeGlobalConfig).not.toHaveBeenCalled();
    expect(h.bindings.map(item => item.platformUrl)).toEqual([A, B]);
    expect(h.poke).toHaveBeenCalledWith(expect.objectContaining({ path: '/__cli/platform-rebind' }));
    expect(h.repair).toHaveBeenCalledExactlyOnceWith();
    expect(process.exitCode).toBe(0);
  });

  it('continues notification and repair after a committed bind has a config write failure', async () => {
    seed(A, MACHINE_A);
    h.post.mockResolvedValueOnce({ status: 200, json: { machineId: MACHINE_B, machineToken: 'token-b-new' } });
    const blob = Buffer.from(JSON.stringify({ u: B, t: 'one-time-code' })).toString('base64url');

    await cmdBind([blob], deps({
      newMachineId: () => MACHINE_B,
      readGlobalConfig: () => ({
        remoteAccess: true,
        oauthRedirectBase: 'https://m-old.platform.example.com',
        oauthRedirectBaseSource: 'platform_auto',
      }),
      mergeGlobalConfig: vi.fn(() => { throw new Error('injected config write failure'); }),
    }));

    expect(h.bindings.map(item => item.platformUrl)).toEqual([A, B]);
    expect(h.poke).toHaveBeenCalledWith(expect.objectContaining({ path: '/__cli/platform-rebind' }));
    expect(h.repair).toHaveBeenCalledExactlyOnceWith();
    expect(process.exitCode).toBe(1);
    expect(vi.mocked(console.error).mock.calls.map(call => String(call[0])).join('\n')).toContain('本地绑定已写入');
  });

  it.each([
    { name: 'explicit loopback', current: { remoteAccess: true, oauthRedirectBase: null } },
    { name: 'manual origin', current: { remoteAccess: true, oauthRedirectBase: 'https://oauth.example.com' } },
    { name: 'remote access disabled', current: { remoteAccess: false } },
  ])('does not overwrite $name', async ({ current }) => {
    h.post.mockResolvedValueOnce(created()).mockResolvedValueOnce(approved());
    const mergeGlobalConfig = vi.fn();
    await cmdBind([A, '--no-open'], deps({ readGlobalConfig: () => current, mergeGlobalConfig }));
    expect(mergeGlobalConfig).not.toHaveBeenCalled();
  });

  it('reuses the same-platform machine ID and supports --name / --primary', async () => {
    seed(A, 'existing-machine');
    seed(B, MACHINE_B);
    h.post.mockResolvedValueOnce(created()).mockResolvedValueOnce(approved());
    await cmdBind([A, '--name', 'named-machine', '--primary'], deps());

    expect(h.post.mock.calls[0][1]).toEqual({ machineId: 'existing-machine', hostname: 'named-machine' });
    expect(h.bindings.find(item => item.platformUrl === A)).toMatchObject({
      machineId: 'existing-machine',
      name: 'named-machine',
    });
    expect(h.bindings.find(item => item.platformUrl === B)?.machineId).toBe(MACHINE_B);
    expect(h.primary).toBe(A);
  });

  it('atomically rotates a retired ID once on create and replaces the old binding and automatic callback', async () => {
    seed(A, MACHINE_A, 'old-token');
    const mergeGlobalConfig = vi.fn();
    h.post
      .mockResolvedValueOnce({ status: 409, json: { error: 'machine_retired' } })
      .mockResolvedValueOnce(created({ sessionId: 'session-new' }))
      .mockResolvedValueOnce(approved('new-token', MACHINE_B));

    await cmdBind([A, '--no-open'], deps({
      newMachineId: () => MACHINE_B,
      readGlobalConfig: () => ({
        remoteAccess: true,
        oauthRedirectBase: `https://m-${MACHINE_A}.platform.example.com`,
        oauthRedirectBaseSource: 'platform_auto',
      }),
      mergeGlobalConfig,
    }));

    expect(process.exitCode).toBe(0);
    expect(h.post).toHaveBeenCalledTimes(3);
    expect(h.post.mock.calls.map(call => (call[1] as { machineId?: string }).machineId)).toEqual([
      MACHINE_A, MACHINE_B, MACHINE_B,
    ]);
    expect(h.bindings).toHaveLength(1);
    expect(h.bindings[0]).toMatchObject({
      platformUrl: A,
      machineId: MACHINE_B,
      requestMachineId: MACHINE_B,
      machineToken: 'new-token',
    });
    expect(mergeGlobalConfig).toHaveBeenCalledExactlyOnceWith({
      oauthRedirectBase: `https://m-${MACHINE_B}.platform.example.com`,
      oauthRedirectBaseSource: 'platform_auto',
    });
    expect(vi.mocked(console.log).mock.calls.map(call => String(call[0])).join('\n'))
      .toContain('已自动分配新机器 ID 重新发起绑定');
  });

  it('fails closed after a second machine_retired instead of rotating in a loop', async () => {
    seed(A, MACHINE_A, 'old-token');
    h.post.mockResolvedValue({ status: 409, json: { error: 'machine_retired' } });

    await cmdBind([A, '--no-open'], deps({ newMachineId: () => MACHINE_B }));

    expect(process.exitCode).toBe(1);
    expect(h.post).toHaveBeenCalledTimes(2);
    expect(h.post.mock.calls.map(call => (call[1] as { machineId?: string }).machineId)).toEqual([
      MACHINE_A, MACHINE_B,
    ]);
    expect(h.bindings[0]).toMatchObject({ machineId: MACHINE_A, machineToken: 'old-token' });
    const errors = vi.mocked(console.error).mock.calls.map(call => String(call[0])).join('\n');
    expect(errors).toContain('已停止自动重试');
    expect(errors).toContain('--fresh');
  });

  it('forces a new machine ID with --fresh instead of reusing the committed ID', async () => {
    seed(A, MACHINE_A, 'old-token');
    const newMachineId = vi.fn(() => MACHINE_B);
    h.post.mockResolvedValueOnce(created()).mockResolvedValueOnce(approved('fresh-token', MACHINE_B));

    await cmdBind([A, '--fresh', '--no-open'], deps({ newMachineId }));

    expect(process.exitCode).toBe(0);
    expect(newMachineId).toHaveBeenCalledExactlyOnceWith();
    expect(h.post.mock.calls[0][1]).toEqual({ machineId: MACHINE_B, hostname: `machine-${MACHINE_A}` });
    expect(h.bindings[0]).toMatchObject({ machineId: MACHINE_B, machineToken: 'fresh-token' });
  });

  it('also rotates once when machine_retired is returned by the poll terminal state', async () => {
    seed(A, MACHINE_A, 'old-token');
    h.post
      .mockResolvedValueOnce(created())
      .mockResolvedValueOnce({ status: 409, json: { error: 'machine_retired' } })
      .mockResolvedValueOnce(created({ sessionId: 'session-new' }))
      .mockResolvedValueOnce(approved('new-token', MACHINE_B));

    await cmdBind([A, '--no-open'], deps({ newMachineId: () => MACHINE_B }));

    expect(process.exitCode).toBe(0);
    expect(h.post.mock.calls.map(call => call[0])).toEqual([
      `${A}/api/bind-sessions`,
      `${A}/api/bind-sessions/session-1/poll`,
      `${A}/api/bind-sessions`,
      `${A}/api/bind-sessions/session-new/poll`,
    ]);
    expect(h.post.mock.calls.map(call => (call[1] as { machineId?: string }).machineId)).toEqual([
      MACHINE_A, MACHINE_A, MACHINE_B, MACHINE_B,
    ]);
    expect(h.bindings[0]).toMatchObject({ machineId: MACHINE_B, machineToken: 'new-token' });
  });

  it('resumes an already-rotated pending ID on the next ordinary bind after the retry create fails', async () => {
    seed(A, MACHINE_A, 'old-token');
    h.post
      .mockResolvedValueOnce({ status: 409, json: { error: 'machine_retired' } })
      .mockResolvedValueOnce({ status: 500, json: { error: 'backend_restarting' } });

    await cmdBind([A, '--no-open'], deps({ newMachineId: () => MACHINE_B }));

    expect(process.exitCode).toBe(1);
    expect(pendingMachineId()).toBe(MACHINE_B);
    expect(h.bindings[0]).toMatchObject({ machineId: MACHINE_A, machineToken: 'old-token' });

    h.post.mockReset();
    h.post
      .mockResolvedValueOnce({ status: 409, json: { error: 'machine_retired' } })
      .mockResolvedValueOnce(created({ sessionId: 'session-resumed' }))
      .mockResolvedValueOnce(approved('resumed-token', MACHINE_B));
    const unnecessaryGeneration = vi.fn(() => 'must-not-replace-resumed-id');
    process.exitCode = 0;

    await cmdBind([A, '--no-open'], deps({ newMachineId: unnecessaryGeneration }));

    expect(process.exitCode).toBe(0);
    expect(unnecessaryGeneration).not.toHaveBeenCalled();
    expect(h.post.mock.calls.map(call => (call[1] as { machineId?: string }).machineId)).toEqual([
      MACHINE_A, MACHINE_B, MACHINE_B,
    ]);
    expect(h.bindings[0]).toMatchObject({ machineId: MACHINE_B, machineToken: 'resumed-token' });
    expect(pendingMachineId()).toBeNull();
  });

  it('replaces a stale committed request alias instead of adopting it as the rotated pending generation', async () => {
    const committedId = 'server-assigned-old';
    const staleAlias = 'request-alias-old';
    const freshId = 'genuinely-new-id';
    upsertPlatformBinding({
      platformUrl: A,
      machineId: committedId,
      requestMachineId: staleAlias,
      machineToken: 'old-token',
      name: 'test-machine',
    });
    // The binding committed, but its request-side pending cleanup did not.
    ensurePendingPlatformMachineId(A, () => staleAlias);
    const newMachineId = vi.fn(() => freshId);
    const requestIds: string[] = [];
    h.post.mockImplementation(async (url: string, body: unknown) => {
      const machineId = (body as { machineId?: string }).machineId!;
      if (url === `${A}/api/bind-sessions`) {
        requestIds.push(machineId);
        if (machineId === committedId || machineId === staleAlias) {
          return { status: 409, json: { error: 'machine_retired' } };
        }
        return created({ sessionId: 'session-after-stale-alias' });
      }
      return approved('fresh-token', machineId);
    });

    await cmdBind([A, '--no-open'], deps({ newMachineId }));

    expect(process.exitCode).toBe(0);
    expect(newMachineId).toHaveBeenCalledExactlyOnceWith();
    expect(requestIds).toEqual([committedId, freshId]);
    expect(h.bindings[0]).toMatchObject({
      machineId: freshId,
      requestMachineId: freshId,
      machineToken: 'fresh-token',
    });
    expect(pendingMachineId()).toBeNull();
  });

  it('persists a second retired adopted ID so the next command can advance', async () => {
    const freshId = 'third-generation-id';
    const ids = [MACHINE_B, freshId];
    const newMachineId = vi.fn(() => ids.shift()!);
    const requestIds: string[] = [];
    seed(A, MACHINE_A, 'old-token');
    h.post.mockImplementation(async (url: string, body: unknown) => {
      const machineId = (body as { machineId?: string }).machineId!;
      if (url === `${A}/api/bind-sessions`) {
        requestIds.push(machineId);
        if (machineId === MACHINE_A || machineId === MACHINE_B) {
          return { status: 409, json: { error: 'machine_retired' } };
        }
        return created({ sessionId: 'session-third-generation' });
      }
      return approved('third-generation-token', machineId);
    });

    await cmdBind([A, '--no-open'], deps({ newMachineId }));
    expect(process.exitCode).toBe(1);
    expect(pendingMachineId()).toBe(MACHINE_B);

    process.exitCode = 0;
    await cmdBind([A, '--no-open'], deps({ newMachineId }));

    expect(process.exitCode).toBe(0);
    expect(newMachineId).toHaveBeenCalledTimes(2);
    expect(requestIds).toEqual([MACHINE_A, MACHINE_B, MACHINE_A, freshId]);
    expect(h.bindings[0]).toMatchObject({ machineId: freshId, machineToken: 'third-generation-token' });
    expect(pendingMachineId()).toBeNull();
  });

  it('allows one automatic rotation after an explicitly fresh ID is also retired', async () => {
    seed(A, MACHINE_A, 'old-token');
    const ids = [MACHINE_B, 'fresh-active-0002'];
    const newMachineId = vi.fn(() => ids.shift()!);
    h.post
      .mockResolvedValueOnce({ status: 409, json: { error: 'machine_retired' } })
      .mockResolvedValueOnce(created({ sessionId: 'session-fresh-retry' }))
      .mockResolvedValueOnce(approved('fresh-retry-token', 'fresh-active-0002'));

    await cmdBind([A, '--fresh', '--no-open'], deps({ newMachineId }));

    expect(process.exitCode).toBe(0);
    expect(newMachineId).toHaveBeenCalledTimes(2);
    expect(h.post).toHaveBeenCalledTimes(3);
    expect(h.post.mock.calls.map(call => (call[1] as { machineId?: string }).machineId)).toEqual([
      MACHINE_B, 'fresh-active-0002', 'fresh-active-0002',
    ]);
    expect(h.bindings[0]).toMatchObject({ machineId: 'fresh-active-0002', machineToken: 'fresh-retry-token' });
  });

  it('uses a server-assigned approved ID after rotation while retaining the request ID for cleanup', async () => {
    seed(A, MACHINE_A, 'old-token');
    const mergeGlobalConfig = vi.fn();
    h.post
      .mockResolvedValueOnce(created())
      .mockResolvedValueOnce(approved('server-id-token', 'server-assigned-new'));

    await cmdBind([A, '--fresh', '--no-open'], deps({
      newMachineId: () => MACHINE_B,
      readGlobalConfig: () => ({
        remoteAccess: true,
        oauthRedirectBase: `https://m-${MACHINE_A}.platform.example.com`,
        oauthRedirectBaseSource: 'platform_auto',
      }),
      mergeGlobalConfig,
    }));

    expect(process.exitCode).toBe(0);
    expect(h.bindings[0]).toMatchObject({
      machineId: 'server-assigned-new',
      requestMachineId: MACHINE_B,
      machineToken: 'server-id-token',
    });
    expect(pendingMachineId()).toBeNull();
    expect(mergeGlobalConfig).toHaveBeenCalledExactlyOnceWith({
      oauthRedirectBase: 'https://m-server-assigned-new.platform.example.com',
      oauthRedirectBaseSource: 'platform_auto',
    });
  });

  it('does not let an older completion overwrite a newer generation automatic OAuth callback', async () => {
    const olderId = 'machine-older-completion';
    const newerId = 'machine-newer-completion';
    seed(A, MACHINE_A, 'old-token');
    let config = {
      remoteAccess: true,
      oauthRedirectBase: `https://m-${MACHINE_A}.platform.example.com`,
      oauthRedirectBaseSource: 'platform_auto' as const,
    };
    let interleaved = false;
    const mergeGlobalConfig = vi.fn((patch: {
      remoteAccess?: boolean;
      oauthRedirectBase?: string;
      oauthRedirectBaseSource?: 'platform_auto';
    }) => { config = { ...config, ...patch }; });
    h.post.mockResolvedValueOnce(created()).mockResolvedValueOnce(approved('older-token', olderId));

    await cmdBind([A, '--fresh', '--no-open'], deps({
      newMachineId: () => olderId,
      readGlobalConfig: () => {
        if (!interleaved) {
          interleaved = true;
          // The older bind has committed, then a newer generation commits and
          // writes its callback before the older post-commit phase resumes.
          upsertPlatformBinding({
            platformUrl: A,
            machineId: newerId,
            requestMachineId: newerId,
            machineToken: 'newer-token',
            name: 'test-machine',
          });
          config = {
            ...config,
            oauthRedirectBase: `https://m-${newerId}.platform.example.com`,
          };
        }
        return config;
      },
      mergeGlobalConfig,
    }));

    expect(process.exitCode).toBe(0);
    expect(h.bindings[0]).toMatchObject({ machineId: newerId, machineToken: 'newer-token' });
    expect(config.oauthRedirectBase).toBe(`https://m-${newerId}.platform.example.com`);
    expect(mergeGlobalConfig).not.toHaveBeenCalled();
  });

  it('honors the latest explicit config inside the config update lock', async () => {
    h.post.mockResolvedValueOnce(created()).mockResolvedValueOnce(approved());
    const mergeGlobalConfig = vi.fn();
    const updateGlobalConfig = vi.fn((update: (current: {
      remoteAccess: false;
      oauthRedirectBase: null;
    }) => {
      remoteAccess?: boolean;
      oauthRedirectBase?: string;
      oauthRedirectBaseSource?: 'platform_auto';
    }) => {
      const patch = update({ remoteAccess: false, oauthRedirectBase: null });
      if (Object.keys(patch).length > 0) mergeGlobalConfig(patch);
    });

    await cmdBind([A, '--no-open'], deps({
      readGlobalConfig: () => ({}),
      mergeGlobalConfig,
      updateGlobalConfig,
    }));

    expect(process.exitCode).toBe(0);
    expect(updateGlobalConfig).toHaveBeenCalledTimes(1);
    expect(mergeGlobalConfig).not.toHaveBeenCalled();
  });

  it('replaces a stale request alias with the rotated generation instead of preserving the retired one', async () => {
    // A real prior URL bind persists requestMachineId equal to its request ID.
    // The seed() helper omits it, so seed the realistic shape explicitly.
    upsertPlatformBinding({
      platformUrl: A,
      machineId: MACHINE_A,
      machineToken: 'old-token',
      name: `machine-${MACHINE_A}`,
      teams: [],
      requestMachineId: MACHINE_A,
    });
    h.post
      .mockResolvedValueOnce({ status: 409, json: { error: 'machine_retired' } })
      .mockResolvedValueOnce(created({ sessionId: 'session-rotated' }))
      .mockResolvedValueOnce(approved('rotated-token', MACHINE_B));

    await cmdBind([A, '--no-open'], deps({ newMachineId: () => MACHINE_B }));

    expect(process.exitCode).toBe(0);
    expect(h.bindings[0]).toMatchObject({
      machineId: MACHINE_B,
      requestMachineId: MACHINE_B,
      machineToken: 'rotated-token',
    });
    expect(pendingMachineId()).toBeNull();
  });

  it('fails closed when a first-bind rotation echoes the retired pending request ID', async () => {
    const ids = [MACHINE_A, MACHINE_B];
    const newMachineId = vi.fn(() => ids.shift()!);
    h.post
      .mockResolvedValueOnce({ status: 409, json: { error: 'machine_retired' } })
      .mockResolvedValueOnce(created({ sessionId: 'session-pending-only' }))
      .mockResolvedValueOnce(approved('stale-pending-token', MACHINE_A));

    await cmdBind([A, '--no-open'], deps({ newMachineId }));

    expect(process.exitCode).toBe(1);
    expect(newMachineId).toHaveBeenCalledTimes(2);
    expect(h.post.mock.calls.map(call => (call[1] as { machineId?: string }).machineId)).toEqual([
      MACHINE_A, MACHINE_B, MACHINE_B,
    ]);
    expect(h.bindings).toEqual([]);
    expect(pendingMachineId()).toBe(MACHINE_B);
    expect(vi.mocked(console.error).mock.calls.map(call => String(call[0])).join('\n'))
      .toContain('仍返回已停用的旧机器 ID');
  });

  it('remembers a retired request ID across a resumed rotated pending bind', async () => {
    const ids = [MACHINE_A, MACHINE_B];
    h.post
      .mockResolvedValueOnce({ status: 409, json: { error: 'machine_retired' } })
      .mockResolvedValueOnce({ status: 500, json: { error: 'backend_restarting' } });
    await cmdBind([A, '--no-open'], deps({ newMachineId: () => ids.shift()! }));
    expect(process.exitCode).toBe(1);
    expect(h.bindings).toEqual([]);
    expect(pendingMachineId()).toBe(MACHINE_B);

    h.post.mockReset();
    h.post.mockResolvedValueOnce(created({ sessionId: 'session-resumed' }))
      .mockResolvedValueOnce(approved('stale-resumed-token', MACHINE_A));
    process.exitCode = 0;
    const unnecessaryGeneration = vi.fn(() => 'must-not-generate');
    await cmdBind([A, '--no-open'], deps({ newMachineId: unnecessaryGeneration }));

    expect(process.exitCode).toBe(1);
    expect(unnecessaryGeneration).not.toHaveBeenCalled();
    expect(h.bindings).toEqual([]);
    expect(pendingMachineId()).toBe(MACHINE_B);
  });

  it('fails closed when a rotated approval echoes the persisted request alias', async () => {
    upsertPlatformBinding({
      platformUrl: A,
      machineId: 'server-assigned-old',
      requestMachineId: 'request-alias-old',
      machineToken: 'old-token',
      name: 'test-machine',
    });
    h.post
      .mockResolvedValueOnce({ status: 409, json: { error: 'machine_retired' } })
      .mockResolvedValueOnce(created({ sessionId: 'session-alias-echo' }))
      .mockResolvedValueOnce(approved('stale-alias-token', 'request-alias-old'));

    await cmdBind([A, '--no-open'], deps({ newMachineId: () => MACHINE_B }));

    expect(process.exitCode).toBe(1);
    expect(h.bindings[0]).toMatchObject({ machineId: 'server-assigned-old', machineToken: 'old-token' });
    expect(pendingMachineId()).toBe(MACHINE_B);
  });

  it('canonicalizes an approved machine ID before comparing it with retired identities', async () => {
    seed(A, MACHINE_A, 'old-token');
    h.post
      .mockResolvedValueOnce({ status: 409, json: { error: 'machine_retired' } })
      .mockResolvedValueOnce(created({ sessionId: 'session-whitespace-echo' }))
      .mockResolvedValueOnce(approved('stale-whitespace-token', ` ${MACHINE_A} `));

    await cmdBind([A, '--no-open'], deps({ newMachineId: () => MACHINE_B }));

    expect(process.exitCode).toBe(1);
    expect(h.bindings[0]).toMatchObject({ machineId: MACHINE_A, machineToken: 'old-token' });
    expect(pendingMachineId()).toBe(MACHINE_B);
  });

  it('fails closed when a rotated approval echoes the retired committed machine ID', async () => {
    seed(A, MACHINE_A, 'old-token');
    h.post
      .mockResolvedValueOnce({ status: 409, json: { error: 'machine_retired' } })
      .mockResolvedValueOnce(created({ sessionId: 'session-new' }))
      .mockResolvedValueOnce(approved('late-echo-token', MACHINE_A));

    await cmdBind([A, '--no-open'], deps({ newMachineId: () => MACHINE_B }));

    expect(process.exitCode).toBe(1);
    expect(h.bindings[0]).toMatchObject({ machineId: MACHINE_A, machineToken: 'old-token' });
    // The rotated pending generation must survive the rejected approval for resume.
    expect(pendingMachineId()).toBe(MACHINE_B);
    const errors = vi.mocked(console.error).mock.calls.map(call => String(call[0])).join('\n');
    expect(errors).toContain('仍返回已停用的旧机器 ID');
    expect(errors).toContain('--fresh');
  });

  it('recovers when a previous rotation advanced the revision tombstone but died before replacing pending', async () => {
    seed(A, MACHINE_A, 'old-token');
    // Simulate the write-ahead half-step relative to the CURRENT generation:
    // the tombstone must lead platform.json while pending still carries the
    // retired request ID (or is absent).
    const tombstoneRevision = readPlatformBindingRevision() + 1;
    writeSecureHostFileSync(PLATFORM_BINDING_REVISION_PATH, `${tombstoneRevision}\n`);
    expect(readPlatformBindingRevision()).toBe(tombstoneRevision);
    writeSecureHostFileSync(
      PLATFORM_PENDING_MACHINE_ID_PATH,
      JSON.stringify({ version: 1, entries: { [new URL(A).origin]: MACHINE_A } }, null, 2) + '\n',
      PLATFORM_BINDING_MAX_BYTES,
    );
    h.post
      .mockResolvedValueOnce({ status: 409, json: { error: 'machine_retired' } })
      .mockResolvedValueOnce(created({ sessionId: 'session-recovered' }))
      .mockResolvedValueOnce(approved('recovered-token', MACHINE_B));

    await cmdBind([A, '--no-open'], deps({ newMachineId: () => MACHINE_B }));

    expect(process.exitCode).toBe(0);
    expect(h.post.mock.calls.map(call => (call[1] as { machineId?: string }).machineId)).toEqual([
      MACHINE_A, MACHINE_B, MACHINE_B,
    ]);
    expect(h.bindings[0]).toMatchObject({ machineId: MACHINE_B, machineToken: 'recovered-token' });
    expect(pendingMachineId()).toBeNull();
  });

  it('rejects a late legacy credential approval after a fresh URL generation commits', async () => {
    seed(A, MACHINE_A, 'old-token');
    let config = {
      remoteAccess: true,
      oauthRedirectBase: `https://m-${MACHINE_A}.platform.example.com`,
      oauthRedirectBaseSource: 'platform_auto' as const,
    };
    const mergeGlobalConfig = vi.fn((patch: {
      remoteAccess?: boolean;
      oauthRedirectBase?: string;
      oauthRedirectBaseSource?: 'platform_auto';
    }) => { config = { ...config, ...patch }; });
    const sharedDeps = deps({
      newMachineId: () => MACHINE_B,
      readGlobalConfig: () => config,
      mergeGlobalConfig,
    });
    let releaseLegacy: ((value: { status: number; json: unknown }) => void) | undefined;
    h.post.mockImplementationOnce(() => new Promise(resolve => { releaseLegacy = resolve; }));
    const blob = Buffer.from(JSON.stringify({ u: A, t: 'one-time-code' })).toString('base64url');
    const legacyBind = cmdBind([blob], sharedDeps);
    for (let i = 0; i < 20 && !releaseLegacy; i++) await Promise.resolve();
    expect(releaseLegacy).toBeDefined();

    h.post.mockReset();
    h.post.mockResolvedValueOnce(created()).mockResolvedValueOnce(approved('fresh-token', MACHINE_B));
    await cmdBind([A, '--fresh', '--no-open'], sharedDeps);
    expect(process.exitCode).toBe(0);
    expect(h.bindings[0]).toMatchObject({ machineId: MACHINE_B, machineToken: 'fresh-token' });
    expect(config.oauthRedirectBase).toBe(`https://m-${MACHINE_B}.platform.example.com`);

    process.exitCode = 0;
    releaseLegacy!({
      status: 200,
      json: { machineId: MACHINE_A, machineToken: 'late-legacy-token' },
    });
    await legacyBind;

    expect(process.exitCode).toBe(1);
    expect(h.bindings[0]).toMatchObject({ machineId: MACHINE_B, machineToken: 'fresh-token' });
    expect(config.oauthRedirectBase).toBe(`https://m-${MACHINE_B}.platform.example.com`);
    expect(pendingMachineId()).toBeNull();
  });

  it('commits a legacy approval after a metadata-only team update', async () => {
    seed(A, MACHINE_A, 'old-token');
    let releaseLegacy: ((value: { status: number; json: unknown }) => void) | undefined;
    h.post.mockImplementationOnce(() => new Promise(resolve => { releaseLegacy = resolve; }));
    const blob = Buffer.from(JSON.stringify({ u: A, t: 'one-time-code' })).toString('base64url');
    const legacyBind = cmdBind([blob], deps());
    for (let i = 0; i < 20 && !releaseLegacy; i++) await Promise.resolve();
    expect(releaseLegacy).toBeDefined();

    setPlatformTeams([{ teamId: 'team-1', teamName: 'Team One' }], A);
    releaseLegacy!({
      status: 200,
      json: { machineId: MACHINE_A, machineToken: 'new-token' },
    });
    await legacyBind;

    expect(process.exitCode).toBe(0);
    expect(h.bindings[0]).toMatchObject({
      machineId: MACHINE_A,
      machineToken: 'new-token',
      teams: [{ teamId: 'team-1', teamName: 'Team One' }],
    });
  });

  it('commits a legacy approval after a primary-only platform switch', async () => {
    seed(A, MACHINE_A, 'old-token');
    seed(B, MACHINE_B, 'token-b');
    let releaseLegacy: ((value: { status: number; json: unknown }) => void) | undefined;
    h.post.mockImplementationOnce(() => new Promise(resolve => { releaseLegacy = resolve; }));
    const blob = Buffer.from(JSON.stringify({ u: A, t: 'one-time-code' })).toString('base64url');
    const legacyBind = cmdBind([blob], deps());
    for (let i = 0; i < 20 && !releaseLegacy; i++) await Promise.resolve();
    expect(releaseLegacy).toBeDefined();

    setPrimaryPlatformBinding(B);
    releaseLegacy!({ status: 200, json: { machineId: MACHINE_A, machineToken: 'new-token' } });
    await legacyBind;

    expect(process.exitCode).toBe(0);
    expect(h.primary).toBe(B);
    expect(h.bindings.find(binding => binding.platformUrl === A)).toMatchObject({
      machineId: MACHINE_A,
      machineToken: 'new-token',
    });
  });

  it('rejects a legacy approval while a fresh generation is still polling', async () => {
    seed(A, MACHINE_A, 'old-token');
    let releaseLegacy: ((value: { status: number; json: unknown }) => void) | undefined;
    h.post.mockImplementationOnce(() => new Promise(resolve => { releaseLegacy = resolve; }));
    const blob = Buffer.from(JSON.stringify({ u: A, t: 'one-time-code' })).toString('base64url');
    const legacyBind = cmdBind([blob], deps());
    for (let i = 0; i < 20 && !releaseLegacy; i++) await Promise.resolve();
    expect(releaseLegacy).toBeDefined();

    let releaseFresh: ((value: ReturnType<typeof approved>) => void) | undefined;
    h.post.mockReset();
    h.post.mockResolvedValueOnce(created({ sessionId: 'fresh-inflight' }))
      .mockImplementationOnce(() => new Promise(resolve => { releaseFresh = resolve; }));
    const freshBind = cmdBind([A, '--fresh', '--no-open'], deps({ newMachineId: () => MACHINE_B }));
    for (let i = 0; i < 20 && !releaseFresh; i++) await Promise.resolve();
    expect(releaseFresh).toBeDefined();
    expect(pendingMachineId()).toBe(MACHINE_B);

    releaseLegacy!({ status: 200, json: { machineId: MACHINE_A, machineToken: 'late-legacy-token' } });
    await legacyBind;
    expect(process.exitCode).toBe(1);
    expect(h.bindings[0]).toMatchObject({ machineId: MACHINE_A, machineToken: 'old-token' });
    expect(pendingMachineId()).toBe(MACHINE_B);

    process.exitCode = 0;
    releaseFresh!(approved('fresh-token', MACHINE_B));
    await freshBind;
    expect(process.exitCode).toBe(0);
    expect(h.bindings[0]).toMatchObject({ machineId: MACHINE_B, machineToken: 'fresh-token' });
    expect(pendingMachineId()).toBeNull();
  });

  it('rejects a pre-rotation approval without letting it commit or clear the new pending generation', async () => {
    seed(A, MACHINE_A, 'old-token');
    let releaseOld: ((value: ReturnType<typeof approved>) => void) | undefined;
    let releaseNew: ((value: ReturnType<typeof approved>) => void) | undefined;
    h.post
      .mockResolvedValueOnce(created({ sessionId: 'session-old' }))
      .mockImplementationOnce(() => new Promise(resolve => { releaseOld = resolve; }))
      .mockResolvedValueOnce({ status: 409, json: { error: 'machine_retired' } })
      .mockResolvedValueOnce(created({ sessionId: 'session-new' }))
      .mockImplementationOnce(() => new Promise(resolve => { releaseNew = resolve; }));

    const oldBind = cmdBind([A, '--no-open'], deps());
    for (let i = 0; i < 20 && !releaseOld; i++) await Promise.resolve();
    expect(releaseOld).toBeDefined();
    const newBind = cmdBind([A, '--no-open'], deps({ newMachineId: () => MACHINE_B }));
    for (let i = 0; i < 20 && !releaseNew; i++) await Promise.resolve();
    expect(releaseNew).toBeDefined();

    releaseOld!(approved('late-old-token', MACHINE_A));
    await oldBind;
    const oldExitCode = process.exitCode;
    const bindingAfterOld = h.bindings[0];
    const pendingAfterOld = pendingMachineId();
    process.exitCode = 0;
    releaseNew!(approved('new-token', MACHINE_B));
    await newBind;

    expect(oldExitCode).toBe(1);
    expect(bindingAfterOld).toMatchObject({ machineId: MACHINE_A, machineToken: 'old-token' });
    expect(pendingAfterOld).toBe(MACHINE_B);
    expect(process.exitCode).toBe(0);
    expect(h.bindings[0]).toMatchObject({ machineId: MACHINE_B, machineToken: 'new-token' });
    expect(pendingMachineId()).toBeNull();
  });

  it.each([
    {
      status: 401,
      detail: '401 <h1>Token expired</h1><p>Run <code>botmux dashboard</code> to get a fresh URL.</p>',
    },
    {
      status: 403,
      detail: '403 <html><body>forbidden</body></html>',
    },
  ])('omits HTML and recommends restart after a committed bind receives dashboard HTTP $status', async ({ status, detail }) => {
    h.post.mockResolvedValueOnce(created()).mockResolvedValueOnce(approved());
    h.poke.mockResolvedValue({ ok: false, reason: 'http-error', detail });

    await cmdBind([A, '--no-open'], deps());

    expect(process.exitCode).toBe(1);
    expect(h.bindings[0]).toMatchObject({ machineId: MACHINE_A, machineToken: 'approved-token' });
    const errors = vi.mocked(console.error).mock.calls.map(call => String(call[0])).join('\n');
    expect(errors).toContain('本地绑定已写入');
    expect(errors).toContain(`HTTP ${status}`);
    expect(errors).toContain('botmux restart 立即生效');
    expect(errors).not.toContain('<h1>');
    expect(errors).not.toContain('<html>');
    expect(errors).not.toContain('Run <code>');
    expect(errors).not.toContain('30 秒');
  });

  it('preserves a sanitized dashboard protocol error without a second sanitization pass', async () => {
    h.post.mockResolvedValueOnce(created()).mockResolvedValueOnce(approved());
    h.poke.mockResolvedValue({
      ok: false,
      reason: 'http-error',
      detail: '500 {"error":"backend_restarting","secret":"must-not-print"}',
    });

    await cmdBind([A, '--no-open'], deps());

    expect(process.exitCode).toBe(1);
    const errors = vi.mocked(console.error).mock.calls.map(call => String(call[0])).join('\n');
    expect(errors).toContain('HTTP 500 backend_restarting');
    expect(errors).not.toContain('非 JSON 响应体已省略');
    expect(errors).not.toContain('must-not-print');
  });

  it.each([
    ['denied', { status: 200, json: { status: 'denied' } }, /拒绝/],
    ['expired', { status: 200, json: { status: 'expired' } }, /过期/],
    ['consumed', { status: 410, json: {} }, /410/],
    ['approved without a token', { status: 200, json: { status: 'approved', machineId: MACHINE_A } }, /machineToken/],
  ])('does not write on %s', async (_name, terminal, message) => {
    h.post.mockResolvedValueOnce(created()).mockResolvedValueOnce(terminal);
    await cmdBind([A], deps());
    expect(process.exitCode).toBe(1);
    expect(h.bindings).toEqual([]);
    expect(vi.mocked(console.error).mock.calls.map(call => String(call[0])).join('\n')).toMatch(message);
  });

  it('explains the legacy-credential fallback when bind-sessions is unavailable', async () => {
    h.post.mockResolvedValueOnce({ status: 404, json: {} });
    await cmdBind([A], deps());
    expect(process.exitCode).toBe(1);
    expect(h.post).toHaveBeenCalledTimes(1);
    expect(h.bindings).toEqual([]);
    expect(vi.mocked(console.error).mock.calls.map(call => String(call[0])).join('\n'))
      .toContain('请改用平台网页生成的 botmux bind <绑定凭证> 命令');
  });

  it('rejects invalid/non-root/credentialed URLs before network or storage', async () => {
    for (const url of [`${A}/path`, 'https://user:password@platform.example.com', 'http://platform.example.com']) {
      process.exitCode = 0;
      await cmdBind([url], deps());
      expect(process.exitCode).toBe(1);
    }
    expect(h.post).not.toHaveBeenCalled();
    expect(h.bindings).toEqual([]);
  });

  it('does not open a browser in SSH even with a display', async () => {
    h.post.mockResolvedValueOnce(created()).mockResolvedValueOnce(approved());
    await cmdBind([A], deps({ env: { DISPLAY: ':0', SSH_CONNECTION: '192.0.2.1 22' } }));
    expect(h.open).not.toHaveBeenCalled();
  });

  it('opens a desktop browser when allowed and still succeeds if opening throws', async () => {
    h.post.mockResolvedValueOnce(created()).mockResolvedValueOnce(approved());
    h.open.mockImplementation(() => { throw new Error('no browser'); });
    await cmdBind([A], deps({ env: { WAYLAND_DISPLAY: 'wayland-0' } }));
    expect(h.open).toHaveBeenCalledWith(`${A}/verify?session=session-1`);
    expect(process.exitCode).toBe(0);
    expect(h.bindings).toHaveLength(1);
  });

  it('does not persist a retired-ID rotation when create completes after SIGINT', async () => {
    seed(A, MACHINE_A, 'old-token');
    const revisionBefore = readPlatformBindingRevision();
    h.post.mockImplementationOnce(async () => {
      process.emit('SIGINT');
      return { status: 409, json: { error: 'machine_retired' } };
    });

    await cmdBind([A, '--no-open'], deps({ newMachineId: () => MACHINE_B }));

    expect(process.exitCode).toBe(130);
    expect(readPlatformBindingRevision()).toBe(revisionBefore);
    expect(pendingMachineId()).toBeNull();
    expect(h.bindings[0]).toMatchObject({ machineId: MACHINE_A, machineToken: 'old-token' });
    expect(h.post).toHaveBeenCalledTimes(1);
  });

  it('cancels on SIGINT without writing and exits non-zero', async () => {
    h.post.mockResolvedValueOnce(created());
    await cmdBind([A], deps({
      sleep: async () => { process.emit('SIGINT'); },
    }));
    expect(process.exitCode).toBe(130);
    expect(h.bindings).toEqual([]);
  });

  it('times out without writing', async () => {
    let now = 0;
    h.post.mockResolvedValueOnce(created({ expiresInSec: 1 }));
    await cmdBind([A], deps({
      now: () => now,
      sleep: async () => { now += 1_001; },
    }));
    expect(process.exitCode).toBe(1);
    expect(h.bindings).toEqual([]);
  });

  it('rejects a final approval that arrives after the session deadline', async () => {
    let now = 0;
    h.post.mockResolvedValueOnce(created({ expiresInSec: 1 })).mockImplementationOnce(async () => {
      now = 1_001;
      return approved();
    });
    await cmdBind([A], deps({ now: () => now }));
    expect(process.exitCode).toBe(1);
    expect(h.bindings).toEqual([]);
  });

  it('rejects a final approval that races with SIGINT', async () => {
    let resolvePoll: ((value: ReturnType<typeof approved>) => void) | undefined;
    h.post.mockResolvedValueOnce(created()).mockImplementationOnce(() => new Promise(resolve => { resolvePoll = resolve; }));
    const pending = cmdBind([A], deps());
    for (let i = 0; i < 10 && !resolvePoll; i++) await Promise.resolve();
    expect(resolvePoll).toBeDefined();
    process.emit('SIGINT');
    resolvePoll!(approved());
    await pending;
    expect(process.exitCode).toBe(130);
    expect(h.bindings).toEqual([]);
  });

  it('does not resurrect a platform unbound while polling was in flight', async () => {
    seed(A, MACHINE_A, 'old-token');
    let resolvePoll: ((value: ReturnType<typeof approved>) => void) | undefined;
    h.post.mockResolvedValueOnce(created()).mockImplementationOnce(() => new Promise(resolve => { resolvePoll = resolve; }));
    const pending = cmdBind([A], deps());
    for (let i = 0; i < 10 && !resolvePoll; i++) await Promise.resolve();
    expect(resolvePoll).toBeDefined();
    await cmdUnbind([A], deps());
    expect(h.bindings).toEqual([]);
    resolvePoll!(approved('new-token'));
    await pending;
    expect(process.exitCode).toBe(1);
    expect(h.bindings).toEqual([]);
  });

  it('clears an auto-derived callback on unbind without creating a permanent opt-out', async () => {
    seed(A, MACHINE_A);
    const mergeGlobalConfig = vi.fn();
    await cmdUnbind([A], deps({
      readGlobalConfig: () => ({
        remoteAccess: true,
        oauthRedirectBase: `https://m-${MACHINE_A}.platform.example.com`,
        oauthRedirectBaseSource: 'platform_auto',
      }),
      mergeGlobalConfig,
    }));
    expect(mergeGlobalConfig).toHaveBeenCalledExactlyOnceWith({
      oauthRedirectBase: undefined, oauthRedirectBaseSource: null,
    });
  });

  it('pins loopback when unbinding a manually configured matching callback', async () => {
    seed(A, MACHINE_A);
    const mergeGlobalConfig = vi.fn();
    await cmdUnbind([A], deps({
      readGlobalConfig: () => ({
        remoteAccess: true, oauthRedirectBase: `https://m-${MACHINE_A}.platform.example.com`,
      }),
      mergeGlobalConfig,
    }));
    expect(mergeGlobalConfig).toHaveBeenCalledExactlyOnceWith({ oauthRedirectBase: null });
  });

  it.each([
    { name: 'sole manual nested', args: [] as string[], stored: '-' as const, configured: '.' as const, automatic: false },
    { name: 'all manual nested', args: ['--all'], stored: '-' as const, configured: '.' as const, automatic: false },
    { name: 'sole auto flat', args: [] as string[], stored: undefined, configured: '-' as const, automatic: true },
    { name: 'all auto nested', args: ['--all'], stored: '-' as const, configured: '.' as const, automatic: true },
  ])('clears either historical callback form on $name', async ({ args, stored, configured, automatic }) => {
    upsertPlatformBinding({
      platformUrl: A,
      machineId: MACHINE_A,
      machineToken: `token-${MACHINE_A}`,
      ...(stored ? { subdomainSeparator: stored } : {}),
    });
    const mergeGlobalConfig = vi.fn();
    await cmdUnbind(args, deps({
      readGlobalConfig: () => ({
        remoteAccess: true,
        oauthRedirectBase: `https://m-${MACHINE_A}${configured}platform.example.com`,
        ...(automatic ? { oauthRedirectBaseSource: 'platform_auto' as const } : {}),
      }),
      mergeGlobalConfig,
    }));
    expect(mergeGlobalConfig).toHaveBeenCalledExactlyOnceWith(automatic
      ? { oauthRedirectBase: undefined, oauthRedirectBaseSource: null }
      : { oauthRedirectBase: null });
  });

  it('retries matching callback cleanup after the first config write fails', async () => {
    seed(A, MACHINE_A);
    let config = {
      remoteAccess: true,
      oauthRedirectBase: `https://m-${MACHINE_A}.platform.example.com` as string | null,
    };
    let failNextWrite = true;
    const mergeGlobalConfig = vi.fn((patch: { oauthRedirectBase?: string | null }) => {
      if (failNextWrite) {
        failNextWrite = false;
        throw new Error('injected config write failure');
      }
      config = { ...config, ...patch };
    });
    const retryDeps = deps({ readGlobalConfig: () => config, mergeGlobalConfig });
    await cmdUnbind([A], retryDeps);
    expect(process.exitCode).toBe(1);
    expect(h.bindings).toEqual([]);
    expect(config.oauthRedirectBase).toBe(`https://m-${MACHINE_A}.platform.example.com`);
    expect(readPendingPlatformOAuthCleanup()).toEqual([{
      platformUrl: A,
      machineId: MACHINE_A,
      configuredBase: `https://m-${MACHINE_A}.platform.example.com`,
    }]);

    process.exitCode = 0;
    await cmdUnbind([A], retryDeps);
    expect(config.oauthRedirectBase).toBeNull();
    expect(mergeGlobalConfig).toHaveBeenCalledTimes(2);
    expect(readPendingPlatformOAuthCleanup()).toEqual([]);
  });

  it('preserves an unrelated manual callback on unbind', async () => {
    seed(A, MACHINE_A);
    const mergeGlobalConfig = vi.fn();
    await cmdUnbind([A], deps({
      readGlobalConfig: () => ({ remoteAccess: true, oauthRedirectBase: 'https://oauth.example.com' }),
      mergeGlobalConfig,
    }));
    expect(mergeGlobalConfig).not.toHaveBeenCalled();
  });

  it('preserves another machineId manual callback on explicit unbind', async () => {
    seed(A, MACHINE_A);
    const otherBase = `https://m-${MACHINE_B}-platform.example.com`;
    const mergeGlobalConfig = vi.fn();
    await cmdUnbind([A], deps({
      readGlobalConfig: () => ({ remoteAccess: true, oauthRedirectBase: otherBase }),
      mergeGlobalConfig,
    }));
    expect(mergeGlobalConfig).not.toHaveBeenCalled();
    expect(readPendingPlatformOAuthCleanup()).toEqual([]);
  });

  it('recognizes a flat-machine callback in the explicit-URL unbind fallback', async () => {
    // The binding is already gone (e.g. the first unbind removed it but its
    // config write failed); the fallback matcher must still recognize the flat
    // m-<id>-<platform-host> form so the stale OAuth base is cleaned on retry.
    const mergeGlobalConfig = vi.fn();
    await cmdUnbind([A], deps({
      readGlobalConfig: () => ({
        remoteAccess: true,
        oauthRedirectBase: `https://m-${MACHINE_A}-platform.example.com`,
        oauthRedirectBaseSource: 'platform_auto',
      }),
      mergeGlobalConfig,
    }));
    expect(mergeGlobalConfig).toHaveBeenCalledExactlyOnceWith({
      oauthRedirectBase: undefined, oauthRedirectBaseSource: null,
    });
  });

  it.each([
    'https://example.com',
    'https://example.co.uk',
    'https://foo.github.io',
  ])('does not treat an out-of-zone flat-looking callback as a platform machine URL: %s', async platformUrl => {
    const mergeGlobalConfig = vi.fn();
    await cmdUnbind([platformUrl], deps({
      readGlobalConfig: () => ({
        remoteAccess: true,
        oauthRedirectBase: `https://m-${MACHINE_A}-${new URL(platformUrl).host}`,
        oauthRedirectBaseSource: 'platform_auto',
      }),
      mergeGlobalConfig,
    }));
    expect(mergeGlobalConfig).not.toHaveBeenCalled();
  });

  it('setPlatformSubdomainSeparator adds, idempotently keeps, and clears "-"', () => {
    upsertPlatformBinding({ platformUrl: A, machineId: MACHINE_A, machineToken: 'tok' });
    const identity = { machineId: MACHINE_A, machineToken: 'tok' };
    const added = setPlatformSubdomainSeparator('-', A, identity);
    expect(added).toMatchObject({ separator: '-', changed: true, updatedPlatformUrls: [A] });
    expect(added.repairRevision).toBeGreaterThan(0);
    expect(readPlatformBinding()?.subdomainSeparator).toBe('-');
    const revisionAfterAdd = readPlatformBindingRevision();
    expect(setPlatformSubdomainSeparator('-', A, identity)).toMatchObject({
      separator: '-', changed: false, repairRevision: added.repairRevision,
    });
    expect(readPlatformBindingRevision()).toBe(revisionAfterAdd);
    // Server default "." is omitted; an explicit non-"-" value clears too.
    expect(setPlatformSubdomainSeparator(undefined, A, identity).separator).toBeUndefined();
    expect(readPlatformBinding()?.subdomainSeparator).toBeUndefined();
    expect(setPlatformSubdomainSeparator('-', A, identity).separator).toBe('-');
    expect(setPlatformSubdomainSeparator('.', A, identity).separator).toBeUndefined();
  });

  it('keeps OAuth repair durable across repeated ACKs and fences stale completion by revision', () => {
    upsertPlatformBinding({ platformUrl: A, machineId: MACHINE_A, machineToken: 'tok' });
    const identity = { machineId: MACHINE_A, machineToken: 'tok' };
    const first = setPlatformSubdomainSeparator('-', A, identity);
    expect(clearPlatformOAuthRedirectRepairThrough(first.repairRevision - 1)).toBe(first.repairRevision);
    // An idempotent ACK after process restart still exposes the unfinished repair.
    expect(setPlatformSubdomainSeparator('-', A, identity)).toMatchObject({
      changed: false, repairRevision: first.repairRevision,
    });

    const second = setPlatformSubdomainSeparator(undefined, A, identity);
    expect(second.repairRevision).toBeGreaterThan(first.repairRevision);
    // The remote batch for the old generation must not clear the newer request.
    expect(clearPlatformOAuthRedirectRepairThrough(first.repairRevision)).toBe(second.repairRevision);
    expect(clearPlatformOAuthRedirectRepairThrough(second.repairRevision)).toBe(0);
    expect(setPlatformSubdomainSeparator(undefined, A, identity).repairRevision).toBe(0);
  });

  it('setPlatformSubdomainSeparator rejects flat mode on an apex host', () => {
    const apex = 'https://example.com';
    upsertPlatformBinding({ platformUrl: apex, machineId: MACHINE_A, machineToken: 'tok' });
    expect(setPlatformSubdomainSeparator('-', apex, { machineId: MACHINE_A, machineToken: 'tok' }).separator).toBeUndefined();
    expect(readPlatformBinding()?.platformUrl).toBe(apex);
    expect(readPlatformBinding()?.subdomainSeparator).toBeUndefined();
  });

  it('setPlatformSubdomainSeparator refuses stale identity and leaves the value untouched', () => {
    upsertPlatformBinding({
      platformUrl: A,
      machineId: MACHINE_A,
      machineToken: 'tok',
      subdomainSeparator: '-',
    });
    expect(setPlatformSubdomainSeparator(undefined, A, { machineId: MACHINE_A, machineToken: 'wrong' }))
      .toMatchObject({ separator: '-', changed: false });
    expect(readPlatformBinding()?.subdomainSeparator).toBe('-');
  });

  it('does not downgrade the durable revision when repairing malformed binding JSON', async () => {
    writeSecureHostFileSync(PLATFORM_BINDING_REVISION_PATH, '0\n');
    seed(A, MACHINE_A, 'old-token');
    let releaseOld: ((value: ReturnType<typeof approved>) => void) | undefined;
    h.post.mockResolvedValueOnce(created({ sessionId: 'session-before-corruption' }))
      .mockImplementationOnce(() => new Promise(resolve => { releaseOld = resolve; }));
    const oldBind = cmdBind([A, '--no-open'], deps());
    for (let i = 0; i < 20 && !releaseOld; i++) await Promise.resolve();
    expect(releaseOld).toBeDefined();

    writeSecureHostFileSync(PLATFORM_BINDING_REVISION_PATH, '7\n');
    writeSecureHostFileSync(PLATFORM_BINDING_PATH, '{');
    h.post.mockReset();
    h.post.mockResolvedValueOnce(created({ sessionId: 'session-repair' }))
      .mockResolvedValueOnce(approved('repair-token', MACHINE_B));
    await cmdBind([A, '--no-open'], deps({ newMachineId: () => MACHINE_B }));
    expect(process.exitCode).toBe(0);
    expect(h.bindings[0]).toMatchObject({ machineId: MACHINE_B, machineToken: 'repair-token' });

    process.exitCode = 0;
    releaseOld!(approved('late-old-token', MACHINE_A));
    await oldBind;

    expect(process.exitCode).toBe(1);
    expect(readPlatformBindingRevision()).toBeGreaterThan(7);
    expect(h.bindings[0]).toMatchObject({ machineId: MACHINE_B, machineToken: 'repair-token' });
  });

  it('v1 zero-generation bindings cannot be resurrected after the file is deleted', async () => {
    rmSync(PLATFORM_BINDING_REVISION_PATH, { force: true });
    writeSecureHostFileSync(PLATFORM_BINDING_PATH, JSON.stringify({
      platformUrl: A,
      machineId: MACHINE_A,
      machineToken: 'old-token',
    }));
    let resolvePoll: ((value: ReturnType<typeof approved>) => void) | undefined;
    h.post.mockResolvedValueOnce(created()).mockImplementationOnce(() => new Promise(resolve => { resolvePoll = resolve; }));
    const pending = cmdBind([A], deps());
    for (let i = 0; i < 10 && !resolvePoll; i++) await Promise.resolve();
    await cmdUnbind([A], deps());
    resolvePoll!(approved('new-token'));
    await pending;
    expect(process.exitCode).toBe(1);
    expect(h.bindings).toEqual([]);
  });

  it('explicit unbind --all on an empty store cancels a first bind in flight', async () => {
    rmSync(PLATFORM_BINDING_REVISION_PATH, { force: true });
    let resolvePoll: ((value: ReturnType<typeof approved>) => void) | undefined;
    h.post.mockResolvedValueOnce(created()).mockImplementationOnce(() => new Promise(resolve => { resolvePoll = resolve; }));
    const pending = cmdBind([A], deps());
    for (let i = 0; i < 10 && !resolvePoll; i++) await Promise.resolve();
    await cmdUnbind(['--all'], deps());
    resolvePoll!(approved());
    await pending;
    expect(process.exitCode).toBe(1);
    expect(h.bindings).toEqual([]);
  });

  it('rejects managed-agent execution before any network or binding read', async () => {
    await cmdBind([A], deps({ isAgentContext: () => true }));
    expect(process.exitCode).toBe(2);
    expect(h.post).not.toHaveBeenCalled();
    expect(h.poke).not.toHaveBeenCalled();
  });
});

describe('legacy blob and multi-platform subcommands', () => {
  it('keeps existing platforms when binding a legacy blob', async () => {
    seed(A, MACHINE_A);
    h.post.mockResolvedValueOnce({ status: 200, json: { machineId: MACHINE_B, machineToken: 'token-b-new' } });
    const blob = Buffer.from(JSON.stringify({ u: B, t: 'one-time-code' })).toString('base64url');
    await cmdBind([blob], deps({ newMachineId: () => MACHINE_B }));

    expect(h.bindings.map(item => item.platformUrl)).toEqual([A, B]);
    expect(h.post.mock.calls[0]?.[0]).toBe(`${B}/api/bind`);
    expect(h.post.mock.calls[0]?.[1]).toEqual({ code: 'one-time-code', machineId: MACHINE_B });
    expect(h.bindings[0]?.machineToken).toBe(`token-${MACHINE_A}`);
    expect(h.bindings[1]).toMatchObject({ machineId: MACHINE_B, machineToken: 'token-b-new' });
    expect(h.primary).toBe(A);
  });

  it('lists bindings as JSON without leaking machine tokens', async () => {
    seed(A, MACHINE_A);
    seed(B, MACHINE_B);
    await cmdBind(['list', '--json'], deps());
    const raw = vi.mocked(console.log).mock.calls[0]?.[0] as string;
    const parsed = JSON.parse(raw) as { primary: string; bindings: Array<Record<string, unknown>> };
    expect(parsed.primary).toBe(A);
    expect(parsed.bindings.map(item => item.platformUrl)).toEqual([A, B]);
    expect(raw).not.toContain(`token-${MACHINE_A}`);
  });

  it('switches the default platform and hot-reconciles the daemon', async () => {
    seed(A, MACHINE_A);
    seed(B, MACHINE_B);
    await cmdBind(['default', B], deps());
    expect(h.primary).toBe(B);
    expect(h.poke).toHaveBeenCalledWith(expect.objectContaining({ path: '/__cli/platform-rebind' }));
  });

  it('moves a platform_auto callback to the new default platform', async () => {
    seed(A, MACHINE_A);
    seed(B, MACHINE_B);
    const mergeGlobalConfig = vi.fn();

    await cmdBind(['default', B], deps({
      readGlobalConfig: () => ({
        remoteAccess: true,
        oauthRedirectBase: `https://m-${MACHINE_A}.platform.example.com`,
        oauthRedirectBaseSource: 'platform_auto',
      }),
      mergeGlobalConfig,
    }));

    expect(mergeGlobalConfig).toHaveBeenCalledExactlyOnceWith({
      oauthRedirectBase: `https://m-${MACHINE_B}.staging.example.com`,
      oauthRedirectBaseSource: 'platform_auto',
    });
  });

  it('still refreshes the daemon when default-platform config persistence fails', async () => {
    seed(A, MACHINE_A);
    seed(B, MACHINE_B);

    await cmdBind(['default', B], deps({
      readGlobalConfig: () => ({
        remoteAccess: true,
        oauthRedirectBase: `https://m-${MACHINE_A}.platform.example.com`,
        oauthRedirectBaseSource: 'platform_auto',
      }),
      mergeGlobalConfig: vi.fn(() => { throw new Error('injected config write failure'); }),
    }));

    expect(h.primary).toBe(B);
    expect(h.poke).toHaveBeenCalledWith(expect.objectContaining({ path: '/__cli/platform-rebind' }));
    expect(process.exitCode).toBe(1);
  });

  it.each([
    { name: 'manual', current: { remoteAccess: true, oauthRedirectBase: 'https://manual.example.com' } },
    { name: 'loopback', current: { remoteAccess: true, oauthRedirectBase: null } },
  ])('does not overwrite a $name callback when switching the default platform', async ({ current }) => {
    seed(A, MACHINE_A);
    seed(B, MACHINE_B);
    const mergeGlobalConfig = vi.fn();

    await cmdBind(['default', B], deps({ readGlobalConfig: () => current, mergeGlobalConfig }));

    expect(mergeGlobalConfig).not.toHaveBeenCalled();
  });

  it('unbinds one URL without touching the other platform', async () => {
    seed(A, MACHINE_A);
    seed(B, MACHINE_B);
    await cmdUnbind([A], deps());
    expect(h.bindings.map(item => item.platformUrl)).toEqual([B]);
    expect(h.primary).toBe(B);
  });

  it('fails closed for no-arg unbind with multiple bindings', async () => {
    seed(A, MACHINE_A);
    seed(B, MACHINE_B);
    await cmdUnbind([], deps());
    expect(process.exitCode).toBe(1);
    expect(h.bindings).toHaveLength(2);
    expect(h.poke).not.toHaveBeenCalled();
  });

  it('reports a hard daemon notification failure without hiding the committed unbind', async () => {
    seed(A, MACHINE_A);
    seed(B, MACHINE_B);
    h.poke.mockResolvedValue({ ok: false, reason: 'http-error', detail: 'HTTP 500' });
    await cmdUnbind([A], deps());
    expect(process.exitCode).toBe(1);
    expect(h.bindings.map(item => item.platformUrl)).toEqual([B]);
    expect(vi.mocked(console.error).mock.calls.map(call => String(call[0])).join('\n'))
      .toContain('本地绑定已解除');
  });

  it('unbind --all removes every platform', async () => {
    seed(A, MACHINE_A);
    seed(B, MACHINE_B);
    await cmdUnbind(['--all'], deps());
    expect(h.bindings).toEqual([]);
    expect(h.primary).toBeNull();
  });

  it.each([
    ['implicit single-platform target', [] as string[]],
    ['explicit legacy URL', ['http://platform.internal.example.com']],
  ])('unbinds a persisted non-loopback HTTP v1 binding with an %s', async (_name, args) => {
    writeSecureHostFileSync(PLATFORM_BINDING_PATH, JSON.stringify({
      platformUrl: 'http://platform.internal.example.com',
      machineId: 'legacy-http-machine',
      machineToken: 'legacy-http-token',
    }));
    await cmdUnbind(args, deps());
    expect(process.exitCode).toBe(0);
    expect(h.bindings).toEqual([]);
    expect(h.poke).toHaveBeenCalledWith(expect.objectContaining({ path: '/__cli/platform-rebind' }));
  });
});
