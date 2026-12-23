import './helpers/require-fenced-data-dir.js';
import { rmSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BindCommandDependencies } from '../src/platform/bind.js';
import {
  clearPlatformBinding,
  PLATFORM_BINDING_PATH,
  PLATFORM_BINDING_REVISION_PATH,
  readPlatformBinding,
  readPlatformBindings,
  upsertPlatformBinding,
} from '../src/platform/binding.js';
import { cmdBind, cmdUnbind } from '../src/platform/bind.js';
import { writeSecureHostFileSync } from '../src/platform/secure-host-file.js';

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

function approved(token = 'approved-token'): { status: number; json: unknown } {
  return { status: 200, json: { status: 'approved', machineId: MACHINE_A, machineToken: token } };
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

    process.exitCode = 0;
    await cmdUnbind([A], retryDeps);
    expect(config.oauthRedirectBase).toBeNull();
    expect(mergeGlobalConfig).toHaveBeenCalledTimes(2);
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
