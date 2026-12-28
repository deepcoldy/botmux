import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BotOnboardingManager } from '../src/dashboard/bot-onboarding.js';
import { logger } from '../src/utils/logger.js';
import type { RegisterAppOptions, RegisterAppResult } from '../src/setup/register-app.js';
import type { OpenPlatformAutomationResult } from '../src/setup/open-platform-automation.js';
import {
  HostedEnrollmentService,
  HostedEnrollmentError,
  type HostedBotEnrollmentRequest,
} from '../src/im/lark/hosted/hosted-enrollment.js';
import {
  runDurableConfigMutation,
  setDurableConfigCoordinator,
} from '../src/services/durable-config-mutation.js';
import { findHostedCredentialLeaks } from './helpers/hosted-credential-leak.js';

const { userGetMock, batchGetIdMock } = {
  userGetMock: vi.fn(),
  batchGetIdMock: vi.fn(),
};

/** SDK generic request() — the no-body GET path (larkGet) — routed to the same user lookup mock. */
function routeContactGet(req: any) {
  const m = /^\/open-apis\/contact\/v3\/users\/([^/?]+)$/.exec(req?.url ?? '');
  if (req?.method !== 'GET' || !m || 'data' in req) throw new Error(`unexpected request ${JSON.stringify(req)}`);
  return userGetMock({ path: { user_id: decodeURIComponent(m[1]) }, params: req.params });
}

vi.mock('@larksuiteoapi/node-sdk', () => ({
  Client: class {
    // detectUnusableOwnerEntries probes via the no-body GET (larkGet → request()).
    request = (req: unknown) => routeContactGet(req);
    contact = {
      v3: {
        user: {
          get: userGetMock,
          batchGetId: batchGetIdMock,
        },
      },
    };
  },
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

// 默认注入的 automation 桩: 缓存命中 → 静默成功, 不出第二个二维码.
const autoOk = (): OpenPlatformAutomationResult => ({
  ok: true,
  sessionFile: '/tmp/feishu-session.json',
  sessionSource: 'botmux_cache',
  cookieCount: 3,
  scopeCount: 9,
  skippedScopeCount: 0,
  subscribedEventCount: 7,
  missingVcEvents: [],
  eventModeReady: true,
  eventMode: 4,
  verifiedEventCount: 7,
  // ok:true 的必填字段：白名单没写上时 bot 一点授权就 20029，默认桩按「写上了」。
  redirectConfigured: true,
  versionId: 'v1',
});

const keylessWebResult = (appId: string) => ({
  ok: true as const,
  appId,
  appSecret: '',
  authMode: 'keyless_tsp' as const,
  keylessTspRequired: true as const,
  brand: 'feishu' as const,
  sessionFile: '/tmp/feishu-session.json',
  sessionSource: 'botmux_cache' as const,
  sessionIdentity: {
    userId: 'u_1', userName: 'Creator', email: 'creator@corp.com', tenantId: 't_1', tenantName: 'Example',
  },
});

function hostedRequest(appId: string): HostedBotEnrollmentRequest {
  return {
    platformUrl: 'https://platform.example.com', hostedBotId: 'hb_dashboard', appId,
    brand: 'feishu', enrollmentCode: 'hbe_dashboard', generation: 1, incarnation: 1,
    mode: 'ws', authMode: 'client_assertion',
  };
}

const immediateCriticalScopePolling = {
  criticalScopePollIntervalMs: 0,
};

function installPrimaryBotsMutation(path: string, calls: string[]) {
  vi.stubEnv('BOTMUX_COORDINATION_MODE', 'primary');
  setDurableConfigCoordinator({
    run: async input => input.mutation(input.path),
  });
  return async <T>(mutation: () => T | Promise<T>): Promise<T> => {
    calls.push(path);
    return runDurableConfigMutation({
      scope: 'bots',
      path,
      mutation: async _boundPath => mutation(),
    });
  };
}

describe('BotOnboardingManager', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('unmocked network request'); }));
    userGetMock.mockReset();
    userGetMock.mockResolvedValue({ code: 99992361, msg: 'user is not visible to this app' });
    batchGetIdMock.mockReset();
    batchGetIdMock.mockResolvedValue({ code: 0, data: { user_list: [] } });
  });

  afterEach(() => {
    setDurableConfigCoordinator(undefined);
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('routes a primary-mode onboarding persist through the injected durable bots mutation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-primary-persist-'));
    const botsJsonPath = join(dir, 'bots.json');
    const durableCalls: string[] = [];
    userGetMock.mockResolvedValueOnce({
      code: 0,
      data: { user: { union_id: 'on_primary_owner', name: 'Primary owner' } },
    });
    const manager = new BotOnboardingManager({
      botsJsonPath,
      runBotsMutation: installPrimaryBotsMutation(botsJsonPath, durableCalls),
      registerApp: async () => ({
        ok: true,
        appId: 'cli_primary_persist',
        appSecret: 'primary-secret',
        brand: 'feishu',
        userOpenId: 'ou_primary_owner',
      }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async () => autoOk(),
    });

    const job = manager.start({ registrationMode: 'compat' });
    await job.done;

    expect(manager.get(job.id)).toMatchObject({ status: 'completed', addedBotIndex: 0 });
    expect(durableCalls).toEqual([botsJsonPath]);
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0]).toMatchObject({
      larkAppId: 'cli_primary_persist',
      allowedUsers: ['on_primary_owner'],
    });
    rmSync(dir, { recursive: true, force: true });
  });

  it('routes every managed recovery activation transition through durable bots mutation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-primary-managed-recovery-'));
    const botsJsonPath = join(dir, 'bots.json');
    const workingDir = join(dir, 'space-agent');
    const durableCalls: string[] = [];
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: 'cli_primary_managed_recovery',
      larkAppSecret: 'existing-secret',
      cliId: 'traex',
      defaultWorkingDir: workingDir,
      allowedUsers: ['owner@example.com'],
    }]));
    const manager = new BotOnboardingManager({
      botsJsonPath,
      runBotsMutation: installPrimaryBotsMutation(botsJsonPath, durableCalls),
      criticalScopeStableReads: 1,
      criticalScopeMaxAttempts: 1,
      criticalScopePollIntervalMs: 0,
      automateOpenPlatform: async opts => {
        await opts.onQrScanConfirmed?.({ confirmedAt: Date.now() });
        return autoOk();
      },
      verifyCriticalScopes: async () => ({
        ok: true,
        granted: [],
        missingCritical: [],
        missingOptional: [],
      }),
      stopBotLive: async () => ({ ok: true, message: 'stopped' }),
      startBotLive: async () => ({ ok: true, message: 'started' }),
    });

    const started = manager.startPermissionRecovery({
      workingDir,
      predecessorJobId: 'bot_original',
      expectedAppId: 'cli_primary_managed_recovery',
      requireCriticalScopesBeforeActivation: true,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) throw new Error(started.error);
    await started.job.done;

    expect(manager.get(started.job.id)).toMatchObject({
      status: 'completed',
      activationPending: false,
      liveStarted: true,
    });
    expect(durableCalls).toHaveLength(5);
    expect(new Set(durableCalls)).toEqual(new Set([botsJsonPath]));
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0]).not.toHaveProperty('activationPending');
    rmSync(dir, { recursive: true, force: true });
  });

  it('publishes the official confirmation link and manifest in SDK mode', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-'));
    const pending = deferred<RegisterAppResult>();
    const manager = new BotOnboardingManager({
      botsJsonPath: join(dir, 'bots.json'),
      registerApp: async (opts?: RegisterAppOptions) => {
        expect(opts?.appPreset?.name).toBe('botmux-0');
        expect(opts?.addons?.events?.items?.tenant).toContain('im.message.receive_v1');
        opts?.onQRCodeReady?.({ url: 'https://open.feishu.cn/scan-me', expireIn: 600 });
        return pending.promise;
      },
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async () => autoOk(),
      renderQrDataUrl: (url) => `data:image/svg+xml;base64,${Buffer.from(url).toString('base64')}`,
    });

    const job = manager.start({ registrationMode: 'sdk' });
    await Promise.resolve();

    const status = manager.get(job.id);
    expect(status?.status).toBe('waiting_for_scan');
    expect(status?.qrUrl).toBe('https://open.feishu.cn/scan-me');
    expect(status?.qrDataUrl).toBeUndefined();

    pending.resolve({ ok: false, error: 'aborted', message: 'cancelled' });
    await job.done;
    rmSync(dir, { recursive: true, force: true });
  });

  it('uses one Feishu Web QR when the caller omits the mode and carries the chosen name', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-web-'));
    const pending = deferred<any>();
    const registerApp = vi.fn(async () => ({ ok: false as const, error: 'unknown' as const, message: 'must not run' }));
    const manager = new BotOnboardingManager({
      botsJsonPath: join(dir, 'bots.json'),
      createApp: async (opts) => {
        expect(opts.forceQrLogin).toBe(true);
        expect(opts.disableBytedcliFallback).toBe(true);
        await opts.onQrCode?.({ qrText: 'ascii', qrPayload: '{"qrlogin":{"token":"one-scan"}}' });
        return pending.promise;
      },
      registerApp,
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async opts => {
        expect(opts.disableQrLogin).toBe(true);
        expect(opts.disableBytedcliFallback).toBe(true);
        return autoOk();
      },
      renderQrDataUrl: (payload) => `data:image/svg+xml;base64,${Buffer.from(payload).toString('base64')}`,
    });

    const job = manager.start({ appName: '研发助手', sessionMode: 'qr' });
    await Promise.resolve();
    expect(manager.get(job.id)).toMatchObject({
      status: 'waiting_for_scan',
      registrationMode: 'web',
      appName: '研发助手',
      qrDataUrl: expect.stringContaining('data:image/svg+xml;base64,'),
    });

    pending.resolve({
      ok: true,
      appId: 'cli_web',
      appSecret: 'web-secret',
      brand: 'feishu',
      sessionFile: '/tmp/feishu-session.json',
      sessionSource: 'qr_login',
      sessionIdentity: { userId: 'u_1', userName: 'Alice', tenantId: 't_1', tenantName: 'Example' },
    });
    await job.done;

    expect(registerApp).not.toHaveBeenCalled();
    expect(manager.get(job.id)).toMatchObject({ status: 'needs_owner', appId: 'cli_web', appName: '研发助手' });
    rmSync(dir, { recursive: true, force: true });
  });

  it('auto-confirms the owner from the web session email and completes without needs_owner', async () => {
    // Web 主路径没有 device-flow 的 userOpenId, 但 session identity 里有创建者邮箱——
    // 能解析成 union_id 时直接落 on_ 完成, 不再让用户手填一遍 owner。
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-web-owner-'));
    batchGetIdMock.mockResolvedValueOnce({
      code: 0,
      data: { user_list: [{ email: 'creator@corp.com', user_id: 'on_creator' }] },
    });
    const manager = new BotOnboardingManager({
      botsJsonPath: join(dir, 'bots.json'),
      createApp: async () => ({
        ok: true,
        appId: 'cli_web_owner',
        appSecret: 'web-secret',
        brand: 'feishu',
        sessionFile: '/tmp/feishu-session.json',
        sessionSource: 'botmux_cache',
        sessionIdentity: { userId: 'u_1', userName: 'Alice', email: 'creator@corp.com', tenantId: 't_1', tenantName: 'Example' },
      }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async () => autoOk(),
    });

    const job = manager.start({ sessionMode: 'reuse', expectedIdentity: { userId: 'u_1', tenantId: 't_1' } });
    await job.done;

    expect(manager.get(job.id)?.status).toBe('completed');
    expect(batchGetIdMock).toHaveBeenCalledWith({
      params: { user_id_type: 'union_id' },
      data: { emails: ['creator@corp.com'], include_resigned: false },
    });
    const bots = JSON.parse(readFileSync(join(dir, 'bots.json'), 'utf-8'));
    expect(bots[0]).toMatchObject({ larkAppId: 'cli_web_owner', allowedUsers: ['on_creator'] });
    expect(bots[0]).not.toHaveProperty('disableStreamingCard');
    rmSync(dir, { recursive: true, force: true });
  });

  it('moves an enforced-keyless new app through platform handoff and signed apply without Secret validation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-tsp-'));
    const botsJsonPath = join(dir, 'bots.json');
    const createApp = vi.fn(async () => keylessWebResult('cli_tspcreated'));
    const validate = vi.fn(async () => ({ ok: true as const }));
    const createHostedHandoff = vi.fn(async () => ({
      handoffUrl: 'https://platform.example.com/hosted-bots?claimId=hocl_test&source=dashboard',
      expiresAt: '2026-12-11T13:00:00Z',
    }));
    const startBot = vi.fn(async () => ({ ok: true }));
    const hosted = new HostedEnrollmentService({
      botsJsonPath,
      readBinding: () => ({
        platformUrl: 'https://platform.example.com', machineId: 'machine_dashboard', machineToken: 'machine-token',
      }),
      exchange: async () => ({ hbt: 'hbt-dashboard' }),
      isRunning: () => false,
      stopBot: vi.fn(), startBot,
    });
    const manager = new BotOnboardingManager({
      botsJsonPath,
      createApp,
      validateCredentials: validate,
      automateOpenPlatform: async opts => {
        expect(opts.appJustCreated).toBe(true);
        return autoOk();
      },
      createHostedHandoff,
      applyHostedEnrollment: (request, local) => hosted.apply(request, local),
    });

    const job = manager.start({ sessionMode: 'reuse', accessMode: 'auto' });
    await job.done;
    expect(manager.get(job.id)).toMatchObject({
      status: 'needs_hosted_enrollment', appId: 'cli_tspcreated', keylessTspRequired: true,
      hostedHandoffUrl: expect.stringContaining('claimId=hocl_test'),
    });
    expect(validate).not.toHaveBeenCalled();
    expect(batchGetIdMock).not.toHaveBeenCalled();
    expect(existsSync(botsJsonPath)).toBe(false);

    await manager.applyHostedEnrollment(hostedRequest('cli_tspcreated'));
    expect(manager.get(job.id)).toMatchObject({
      status: 'completed', transportMode: 'hosted', hostedBotId: 'hb_dashboard', liveStarted: true,
    });
    const rows = JSON.parse(readFileSync(botsJsonPath, 'utf8'));
    expect(rows[0]).toMatchObject({ allowedUsers: ['creator@corp.com'], larkTransport: { mode: 'hosted' } });
    expect(rows[0]).not.toHaveProperty('larkAppSecret');
    expect(JSON.stringify(manager.get(job.id))).not.toContain('hbt-dashboard');
    expect(createApp).toHaveBeenCalledTimes(1);
    expect(startBot).toHaveBeenCalledWith('cli_tspcreated');
    rmSync(dir, { recursive: true, force: true });
  });

  it('reuses one existing appId on hosted retry and keeps appJustCreated=false', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-existing-tsp-'));
    const botsJsonPath = join(dir, 'bots.json');
    const createApp = vi.fn();
    const readExistingApp = vi.fn(async () => keylessWebResult('cli_tspexisting'));
    const createHostedHandoff = vi.fn(async () => ({
      handoffUrl: 'https://platform.example.com/hosted-bots?claimId=hocl_test&source=dashboard',
      expiresAt: '2026-12-11T13:00:00Z',
    }));
    const hosted = new HostedEnrollmentService({
      botsJsonPath,
      readBinding: () => ({
        platformUrl: 'https://platform.example.com', machineId: 'machine_dashboard', machineToken: 'machine-token',
      }),
      exchange: async () => ({ hbt: 'hbt-dashboard' }),
      isRunning: () => false,
      stopBot: vi.fn(), startBot: vi.fn(async () => ({ ok: true })),
    });
    const manager = new BotOnboardingManager({
      botsJsonPath,
      createApp,
      readExistingApp,
      validateCredentials: vi.fn(),
      automateOpenPlatform: async opts => {
        expect(opts.appJustCreated).toBe(false);
        return autoOk();
      },
      createHostedHandoff,
      applyHostedEnrollment: (request, local) => hosted.apply(request, local),
    });

    const job = manager.start({
      registrationMode: 'web', appSource: 'existing', existingAppId: 'cli_tspexisting',
      sessionMode: 'reuse', expectedIdentity: { userId: 'u_1', tenantId: 't_1' },
    });
    await job.done;
    expect(manager.get(job.id)).toMatchObject({ status: 'needs_hosted_enrollment', appSource: 'existing' });
    await expect(manager.retryHostedEnrollment(job.id)).resolves.toMatchObject({ ok: true });
    expect(manager.get(job.id)?.appId).toBe('cli_tspexisting');
    expect(createApp).not.toHaveBeenCalled();
    expect(readExistingApp).toHaveBeenCalledTimes(2);
    expect(readExistingApp).toHaveBeenLastCalledWith(expect.objectContaining({
      appId: 'cli_tspexisting', disableQrLogin: true,
    }));

    await manager.applyHostedEnrollment(hostedRequest('cli_tspexisting'));
    expect(manager.get(job.id)).toMatchObject({ status: 'completed', transportMode: 'hosted' });
    expect(createApp).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0].larkAppId).toBe('cli_tspexisting');
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps the created appId and owner draft when the machine is not platform-bound', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-tsp-unbound-'));
    const botsJsonPath = join(dir, 'bots.json');
    const manager = new BotOnboardingManager({
      botsJsonPath,
      createApp: async () => keylessWebResult('cli_tspunbound'),
      validateCredentials: vi.fn(),
      automateOpenPlatform: async () => autoOk(),
      createHostedHandoff: async () => {
        throw new HostedEnrollmentError('platform_not_bound', '请先 botmux bind <平台地址>', 403);
      },
    });
    const job = manager.start({ sessionMode: 'reuse' });
    await job.done;
    expect(manager.get(job.id)).toMatchObject({
      status: 'needs_hosted_enrollment', appId: 'cli_tspunbound', error: 'platform_not_bound',
    });
    expect(existsSync(botsJsonPath)).toBe(false);
    const privateDraftPath = `${botsJsonPath}.onboarding-pending.json`;
    const privateDraft = readFileSync(privateDraftPath, 'utf8');
    expect(privateDraft).toContain('creator@corp.com');
    // hosted 凭证（hbt 键名/字段/令牌）绝不落进私有恢复草稿。随机 job ID 是
    // base36，可能恰好含 hbt（如 bot_5pq6t1bohbt_…，#5218）；检测器只按可信
    // 身份路径 jobs[*].snapshot.id 豁免该字段，其余任何路径（即使值恰好等于
    // job.id，如中性凭证字段或错误文本）都照常扫描，不做按值的全局掩蔽。
    const draft = JSON.parse(privateDraft) as {
      version: number;
      jobs: Array<{ snapshot: { id: string }; bot: { larkAppSecret?: string } }>;
    };
    expect(draft.jobs[0]?.snapshot.id).toBe(job.id);
    expect(findHostedCredentialLeaks(draft)).toEqual([]);
    // keyless TSP 应用本身没有 appSecret，草稿不得携带任何非空密钥材料。
    expect(draft.jobs[0]?.bot.larkAppSecret).toBe('');
    rmSync(dir, { recursive: true, force: true });
  });

  it('refuses cancellation once the hosted row is renamed, even before the coordinator ACK', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-post-rename-cancel-'));
    const botsJsonPath = join(dir, 'bots.json');
    let releaseAck!: () => void;
    const ack = new Promise<void>(resolve => { releaseAck = resolve; });
    const startBot = vi.fn(async () => ({ ok: true }));
    const hosted = new HostedEnrollmentService({
      botsJsonPath,
      readBinding: () => ({
        platformUrl: 'https://platform.example.com', machineId: 'machine_dashboard', machineToken: 'machine-token',
      }),
      exchange: async () => ({ hbt: 'hbt-dashboard' }),
      runConfigMutation: async mutation => {
        await mutation();
        await ack;
      },
      isRunning: () => false,
      stopBot: vi.fn(), startBot,
    });
    const manager = new BotOnboardingManager({
      botsJsonPath,
      createApp: async () => keylessWebResult('cli_tspack'),
      automateOpenPlatform: async () => autoOk(),
      createHostedHandoff: async () => ({
        handoffUrl: 'https://platform.example.com/hosted-bots?claimId=hocl_test&source=dashboard',
        expiresAt: '2026-12-11T13:00:00Z',
      }),
      applyHostedEnrollment: (request, local) => hosted.apply(request, local),
    });
    const job = manager.start({ sessionMode: 'reuse' });
    await job.done;
    const applying = manager.applyHostedEnrollment(hostedRequest('cli_tspack'));
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (existsSync(botsJsonPath) && JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0]?.larkTransport?.mode === 'hosted') break;
      await new Promise(resolve => setTimeout(resolve, 1));
      if (attempt === 99) throw new Error('hosted row did not commit');
    }

    expect(manager.cancel(job.id)).toMatchObject({ ok: false, error: 'already_completed' });
    // A reopen in the ACK window recovers the exact committed row instead of
    // losing the job or reporting a successful cancellation.
    const reopened = new BotOnboardingManager({ botsJsonPath });
    expect(reopened.get(job.id)).toMatchObject({ status: 'completed', transportMode: 'hosted' });
    releaseAck();
    await applying;
    expect(startBot).toHaveBeenCalledWith('cli_tspack');
    expect(manager.get(job.id)).toMatchObject({ status: 'completed', transportMode: 'hosted' });
    rmSync(dir, { recursive: true, force: true });
  });

  it('does not resurrect a cancelled retry or request another platform handoff', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-retry-cancel-'));
    const botsJsonPath = join(dir, 'bots.json');
    const pendingDetection = deferred<any>();
    const readExistingApp = vi.fn()
      .mockResolvedValueOnce(keylessWebResult('cli_tspcancel'))
      .mockReturnValueOnce(pendingDetection.promise);
    const createHostedHandoff = vi.fn(async () => ({
      handoffUrl: 'https://platform.example.com/hosted-bots?claimId=hocl_test&source=dashboard',
      expiresAt: '2026-12-11T13:00:00Z',
    }));
    const manager = new BotOnboardingManager({
      botsJsonPath,
      readExistingApp,
      automateOpenPlatform: async () => autoOk(),
      createHostedHandoff,
    });
    const job = manager.start({
      registrationMode: 'web', appSource: 'existing', existingAppId: 'cli_tspcancel', sessionMode: 'qr',
    });
    await job.done;
    expect(createHostedHandoff).toHaveBeenCalledTimes(1);

    const retrying = manager.retryHostedEnrollment(job.id);
    for (let attempt = 0; attempt < 100 && readExistingApp.mock.calls.length < 2; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 1));
    }
    expect(readExistingApp).toHaveBeenCalledTimes(2);
    expect(manager.cancel(job.id)).toMatchObject({ ok: true });
    pendingDetection.resolve(keylessWebResult('cli_tspcancel'));
    await expect(retrying).resolves.toMatchObject({ ok: false, error: 'onboarding_cancelled' });
    expect(createHostedHandoff).toHaveBeenCalledTimes(1);
    expect(existsSync(`${botsJsonPath}.onboarding-pending.json`)).toBe(false);
    expect(existsSync(botsJsonPath)).toBe(false);
    const reopened = new BotOnboardingManager({ botsJsonPath });
    expect(reopened.get(job.id)).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps the owner draft recoverable when a poll finalizes mid-apply and start later fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-poll-startfail-'));
    const botsJsonPath = join(dir, 'bots.json');
    const pendingPath = `${botsJsonPath}.onboarding-pending.json`;
    let releaseStart!: (value: { ok: boolean }) => void;
    const startGate = new Promise<{ ok: boolean }>(resolve => { releaseStart = resolve; });
    const startBot = vi.fn(() => startGate);
    const stopBot = vi.fn(async () => ({ ok: true }));
    const hosted = new HostedEnrollmentService({
      botsJsonPath,
      readBinding: () => ({
        platformUrl: 'https://platform.example.com', machineId: 'machine_dashboard', machineToken: 'machine-token',
      }),
      exchange: async () => ({ hbt: 'hbt-dashboard' }),
      isRunning: () => false,
      stopBot,
      startBot,
    });
    const manager = new BotOnboardingManager({
      botsJsonPath,
      createApp: async () => keylessWebResult('cli_tspstartfail'),
      readExistingApp: async () => keylessWebResult('cli_tspstartfail'),
      automateOpenPlatform: async () => autoOk(),
      createHostedHandoff: async () => ({
        handoffUrl: 'https://platform.example.com/hosted-bots?claimId=hocl_retry&source=dashboard',
        expiresAt: '2026-12-11T13:00:00Z',
      }),
      applyHostedEnrollment: (request, local) => hosted.apply(request, local),
    });
    const job = manager.start({ sessionMode: 'reuse' });
    await job.done;

    const applying = manager.applyHostedEnrollment(hostedRequest('cli_tspstartfail'));
    for (let attempt = 0; attempt < 200; attempt += 1) {
      if (existsSync(botsJsonPath)
        && JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0]?.larkTransport?.mode === 'hosted') break;
      await new Promise(resolve => setTimeout(resolve, 1));
      if (attempt === 199) throw new Error('hosted row did not commit');
    }

    // The dashboard polls GET /:id while the apply is between commit and start.
    // It must not finalize the job / delete the owner draft in that window.
    expect(manager.get(job.id)?.status).toBe('needs_hosted_enrollment');
    expect(existsSync(pendingPath)).toBe(true);

    releaseStart({ ok: false });
    await expect(applying).rejects.toMatchObject({ code: 'lifecycle_failed' });
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))).toEqual([]);

    // The draft must be re-armed and survive a dashboard restart.
    expect(manager.get(job.id)?.status).toBe('needs_hosted_enrollment');
    const reopened = new BotOnboardingManager({
      botsJsonPath,
      readExistingApp: async () => keylessWebResult('cli_tspstartfail'),
      createHostedHandoff: async () => ({
        handoffUrl: 'https://platform.example.com/hosted-bots?claimId=hocl_retry2&source=dashboard',
        expiresAt: '2026-12-11T13:00:00Z',
      }),
    });
    expect(reopened.get(job.id)?.status).toBe('needs_hosted_enrollment');
    await expect(reopened.retryHostedEnrollment(job.id)).resolves.toMatchObject({ ok: true });
    rmSync(dir, { recursive: true, force: true });
  });

  it('does not let a serialized losing apply undo the winner commit marker', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-loser-'));
    const botsJsonPath = join(dir, 'bots.json');
    let releaseWinnerStart!: (value: { ok: boolean }) => void;
    const winnerGate = new Promise<{ ok: boolean }>(resolve => { releaseWinnerStart = resolve; });
    const startBot = vi.fn()
      .mockReturnValueOnce(winnerGate)
      .mockResolvedValue({ ok: true });
    const hosted = new HostedEnrollmentService({
      botsJsonPath,
      readBinding: () => ({
        platformUrl: 'https://platform.example.com', machineId: 'm', machineToken: 't',
      }),
      exchange: vi.fn(async () => ({ hbt: 'hbt' })),
      isRunning: () => false,
      stopBot: vi.fn(async () => ({ ok: true })),
      startBot,
    });
    const manager = new BotOnboardingManager({
      botsJsonPath,
      createApp: async () => keylessWebResult('cli_tsploser'),
      automateOpenPlatform: async () => autoOk(),
      createHostedHandoff: async () => ({
        handoffUrl: 'https://platform.example.com/hosted-bots?claimId=c&source=dashboard',
        expiresAt: '2026-12-11T13:00:00Z',
      }),
      applyHostedEnrollment: (request, local) => hosted.apply(request, local),
    });
    const job = manager.start({ sessionMode: 'reuse' });
    await job.done;

    // Two concurrent identical applies; the service serializes them. The first
    // is parked in lifecycle start; the second queues behind it.
    const first = manager.applyHostedEnrollment(hostedRequest('cli_tsploser'));
    await new Promise(resolve => setTimeout(resolve, 20));
    const second = manager.applyHostedEnrollment(hostedRequest('cli_tsploser'));
    releaseWinnerStart({ ok: true });
    await Promise.allSettled([first, second]);

    // The winner committed and started; the shared job must stay completed and
    // a cancel must be rejected, not report success on a live hosted bot.
    expect(manager.get(job.id)?.status).toBe('completed');
    expect(manager.cancel(job.id)).toMatchObject({ ok: false, error: 'already_completed' });
    rmSync(dir, { recursive: true, force: true });
  });

  it('fails closed for an unverifiable cross-app open_id before keyless enrollment', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-tsp-owner-'));
    const botsJsonPath = join(dir, 'bots.json');
    const manager = new BotOnboardingManager({
      botsJsonPath,
      createApp: async () => ({
        ...keylessWebResult('cli_tspowner'),
        sessionIdentity: { userId: 'u_1', userName: 'Creator', tenantId: 't_1', tenantName: 'Example' },
      }),
      automateOpenPlatform: async () => autoOk(),
      createHostedHandoff: async () => ({
        handoffUrl: 'https://platform.example.com/hosted-bots?claimId=hocl_test&source=dashboard',
        expiresAt: '2026-12-11T13:00:00Z',
      }),
    });
    const job = manager.start({ sessionMode: 'reuse' });
    await job.done;
    expect(manager.get(job.id)?.status).toBe('needs_owner');
    await expect(manager.submitOwner(job.id, ['ou_foreign_app'])).resolves.toMatchObject({
      ok: false, error: 'cross_app_open_id_unverifiable',
    });
    expect(existsSync(botsJsonPath)).toBe(false);
    await expect(manager.submitOwner(job.id, ['creator@corp.com'])).resolves.toEqual({ ok: true });
    expect(manager.get(job.id)).toMatchObject({ status: 'needs_hosted_enrollment', appId: 'cli_tspowner' });
    rmSync(dir, { recursive: true, force: true });
  });

  it('uses the hosted proxy for critical-scope readback before managed activation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-tsp-scopes-'));
    const botsJsonPath = join(dir, 'bots.json');
    const verifyCriticalScopes = vi.fn(async () => ({ ok: true as const, granted: [], missingCritical: [] }));
    const startBotLive = vi.fn(async () => ({ ok: true, message: 'started' }));
    const hosted = new HostedEnrollmentService({
      botsJsonPath,
      readBinding: () => ({
        platformUrl: 'https://platform.example.com', machineId: 'machine_dashboard', machineToken: 'machine-token',
      }),
      exchange: async () => ({ hbt: 'hbt-dashboard' }),
      isRunning: () => false,
      stopBot: vi.fn(), startBot: vi.fn(async () => ({ ok: true })),
    });
    const manager = new BotOnboardingManager({
      botsJsonPath,
      createApp: async () => keylessWebResult('cli_tspscope'),
      automateOpenPlatform: async opts => {
        opts.onQrScanConfirmed?.({ confirmedAt: 1 });
        return autoOk();
      },
      verifyCriticalScopes,
      criticalScopeStableReads: 1,
      criticalScopeMaxAttempts: 1,
      criticalScopePollIntervalMs: 0,
      startBotLive,
      createHostedHandoff: async () => ({
        handoffUrl: 'https://platform.example.com/hosted-bots?claimId=hocl_test&source=dashboard',
        expiresAt: '2026-12-11T13:00:00Z',
      }),
      applyHostedEnrollment: (request, local) => hosted.apply(request, local),
    });
    const job = manager.start({
      sessionMode: 'reuse', cliId: 'traex', dirMode: 'fixed', workingDir: '~',
      requireCriticalScopesBeforeActivation: true,
    });
    await job.done;
    await manager.applyHostedEnrollment(hostedRequest('cli_tspscope'));
    expect(manager.get(job.id)).toMatchObject({ status: 'completed', activationPending: true });
    expect(startBotLive).not.toHaveBeenCalled();

    await expect(manager.completeScopePropagation({
      jobId: job.id, workingDir: '~', expectedAppId: 'cli_tspscope',
    })).resolves.toEqual({ ok: true });
    expect(verifyCriticalScopes).toHaveBeenCalledWith('cli_tspscope', '', 'feishu', {
      larkTransport: expect.objectContaining({ mode: 'hosted', hostedBotId: 'hb_dashboard' }),
    });
    expect(startBotLive).toHaveBeenCalledWith('cli_tspscope');
    expect(manager.get(job.id)).toMatchObject({ status: 'completed', activationPending: false });
    rmSync(dir, { recursive: true, force: true });
  });

  it('falls back to the raw session email when union_id resolution is inconclusive', async () => {
    // scope 未生效 / 网络错误等无法证伪 → 直接落邮箱, 运行时 resolveAllowedUsers 再解析。
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-web-email-'));
    batchGetIdMock.mockRejectedValueOnce(new Error('scope not effective yet'));
    const manager = new BotOnboardingManager({
      botsJsonPath: join(dir, 'bots.json'),
      createApp: async () => ({
        ok: true,
        appId: 'cli_web_email',
        appSecret: 'web-secret',
        brand: 'feishu',
        sessionFile: '/tmp/feishu-session.json',
        sessionSource: 'botmux_cache',
        sessionIdentity: { userId: 'u_1', userName: 'Alice', email: 'creator@corp.com', tenantId: 't_1', tenantName: 'Example' },
      }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async () => autoOk(),
    });

    const job = manager.start({ sessionMode: 'reuse' });
    await job.done;

    expect(manager.get(job.id)?.status).toBe('completed');
    const bots = JSON.parse(readFileSync(join(dir, 'bots.json'), 'utf-8'));
    expect(bots[0]).toMatchObject({ larkAppId: 'cli_web_email', allowedUsers: ['creator@corp.com'] });
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps needs_owner with a prefill suggestion when the session email is conclusively unusable', async () => {
    // 确凿不在本企业（成功响应但查不到 user_id, 如个人邮箱）→ 不落盘, 回落 needs_owner
    // 并把邮箱作为 suggestedOwner 预填给前端复核。
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-web-unusable-'));
    // 默认 batchGetIdMock 即 code 0 + 空 user_list（见 beforeEach）。
    const manager = new BotOnboardingManager({
      botsJsonPath: join(dir, 'bots.json'),
      createApp: async () => ({
        ok: true,
        appId: 'cli_web_unusable',
        appSecret: 'web-secret',
        brand: 'feishu',
        sessionFile: '/tmp/feishu-session.json',
        sessionSource: 'botmux_cache',
        sessionIdentity: { userId: 'u_1', userName: 'Alice', email: 'personal@gmail.com', tenantId: 't_1', tenantName: 'Example' },
      }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async () => autoOk(),
    });

    const job = manager.start({ sessionMode: 'reuse' });
    await job.done;

    const status = manager.get(job.id);
    expect(status?.status).toBe('needs_owner');
    expect(status?.suggestedOwner).toBe('personal@gmail.com');
    expect(JSON.stringify(status)).not.toContain('web-secret');
    expect(existsSync(join(dir, 'bots.json'))).toBe(false);
    rmSync(dir, { recursive: true, force: true });
  });

  it('reuses a UI-confirmed session without a QR and binds creation to that account and tenant', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-reuse-'));
    const createApp = vi.fn(async (opts) => {
      expect(opts.forceQrLogin).toBeUndefined();
      expect(opts.disableQrLogin).toBe(true);
      expect(opts.expectedIdentity).toEqual({ userId: 'u_1', tenantId: 't_1' });
      return {
        ok: false as const,
        reason: 'api_error' as const,
        message: 'stop after checking options',
      };
    });
    const manager = new BotOnboardingManager({
      botsJsonPath: join(dir, 'bots.json'),
      createApp,
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async () => autoOk(),
    });

    const job = manager.start({
      appName: '免扫机器人',
      sessionMode: 'reuse',
      expectedIdentity: { userId: 'u_1', tenantId: 't_1' },
    });
    await job.done;

    expect(createApp).toHaveBeenCalledOnce();
    expect(manager.get(job.id)).toMatchObject({ status: 'failed', appName: '免扫机器人' });
    rmSync(dir, { recursive: true, force: true });
  });

  it('defaults the app name to the next botmux process index', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-name-'));
    const botsJsonPath = join(dir, 'bots.json');
    writeFileSync(botsJsonPath, JSON.stringify([{ larkAppId: 'cli_0' }, { larkAppId: 'cli_1' }]));
    const manager = new BotOnboardingManager({ botsJsonPath, registerApp: async () => ({ ok: false, error: 'aborted', message: 'stop' }) });
    expect(manager.suggestedAppName()).toBe('botmux-2');
    rmSync(dir, { recursive: true, force: true });
  });

  it('reports the cached account and tenant for explicit pre-create confirmation', async () => {
    const manager = new BotOnboardingManager({
      botsJsonPath: '/tmp/botmux-session-status-bots.json',
      inspectSession: async () => ({
        ok: true,
        source: 'botmux_cache',
        sessionFile: '/tmp/feishu-session.json',
        identity: {
          userId: 'u_1',
          userName: 'Alice',
          email: 'alice@example.com',
          tenantId: 't_1',
          tenantName: 'Example',
        },
      }),
    });

    await expect(manager.sessionStatus()).resolves.toEqual({
      status: 'ready',
      source: 'botmux_cache',
      identity: {
        userId: 'u_1',
        userName: 'Alice',
        email: 'alice@example.com',
        tenantId: 't_1',
        tenantName: 'Example',
      },
    });
  });

  it('does not invoke the SDK fallback when Web creation already returned an app id', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-orphan-'));
    const registerApp = vi.fn(async () => ({ ok: false as const, error: 'unknown' as const, message: 'must not run' }));
    const manager = new BotOnboardingManager({
      botsJsonPath: join(dir, 'bots.json'),
      createApp: async () => ({ ok: false, reason: 'api_error', message: 'secret failed', appId: 'cli_kept' }),
      registerApp,
    });
    const job = manager.start();
    await job.done;
    expect(registerApp).not.toHaveBeenCalled();
    expect(manager.get(job.id)).toMatchObject({ status: 'failed', appId: 'cli_kept', error: 'api_error' });
    rmSync(dir, { recursive: true, force: true });
  });

  it('does not silently fall back to a second QR when Web creation fails before creating an app', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-no-fallback-'));
    const registerApp = vi.fn(async () => ({ ok: false as const, error: 'unknown' as const, message: 'must not run' }));
    const manager = new BotOnboardingManager({
      botsJsonPath: join(dir, 'bots.json'),
      createApp: async () => ({ ok: false, reason: 'network', message: 'console unavailable' }),
      registerApp,
    });
    const job = manager.start({ appName: 'One Scan' });
    await job.done;
    expect(registerApp).not.toHaveBeenCalled();
    expect(manager.get(job.id)).toMatchObject({
      status: 'failed', error: 'network', appName: 'One Scan', registrationMode: 'web',
    });
    rmSync(dir, { recursive: true, force: true });
  });

  it('uses the SDK only after compatibility mode is explicitly selected and does not claim a custom app name', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-compat-'));
    const createApp = vi.fn();
    const manager = new BotOnboardingManager({
      botsJsonPath: join(dir, 'bots.json'),
      createApp,
      registerApp: async () => ({ ok: false, error: 'aborted', message: 'cancelled' }),
    });
    const job = manager.start({ appName: 'Cannot Apply', registrationMode: 'compat' });
    await job.done;
    expect(createApp).not.toHaveBeenCalled();
    expect(manager.get(job.id)).toMatchObject({ status: 'failed', registrationMode: 'compat' });
    expect(manager.get(job.id)?.appName).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });

  it('does not write a startable empty-allowlist bot when the scanner cannot be verified', async () => {
    // 回归：扫码人身份验证不了时绝不在磁盘留下「空 allowedUsers 的可启动 bot」——
    // 它一旦被 botmux start/restart 读到, 运行时按无白名单全开放, 任何人可 operate。
    // 改走 needs_owner, 且 bots.json 此刻根本没有这个 bot（待手动填 owner 后才落盘）。
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-'));
    const manager = new BotOnboardingManager({
      botsJsonPath: join(dir, 'bots.json'),
      registerApp: async () => ({
        ok: true,
        appId: 'cli_new',
        appSecret: 'super-secret-value',
        brand: 'feishu',
        userOpenId: 'ou_owner',
      }),
      validateCredentials: async () => ({ ok: true }),
      completeRegisteredApp: async () => autoOk(),
      renderQrDataUrl: () => 'data:image/svg+xml;base64,qr',
    });

    const job = manager.start({ registrationMode: 'sdk' });
    await job.done;

    const status = manager.get(job.id);
    expect(status).toMatchObject({
      status: 'needs_owner',
      appId: 'cli_new',
      // 权限摘要照常附带, 只是没进 completed。
      permission: { ok: true, scopeCount: 9 },
    });
    // needs_owner 尚未落盘, 没有行号, 也绝不泄漏 secret。
    expect(status?.addedBotIndex).toBeUndefined();
    expect(JSON.stringify(status)).not.toContain('super-secret-value');

    // 核心回归：磁盘上没有这个 bot（不存在「空 allowlist 可启动 bot」）。
    expect(existsSync(join(dir, 'bots.json'))).toBe(false);
    expect(userGetMock).toHaveBeenCalledWith({
      path: { user_id: 'ou_owner' },
      params: { user_id_type: 'open_id' },
    });

    rmSync(dir, { recursive: true, force: true });
  });

  it('passes the registration eventWarning through to the job permission summary', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-'));
    const eventWarning = 'Lark 应用信息接口不返回事件订阅，无法回读确认；收不到消息时请到开放平台「事件与回调」核对';
    const manager = new BotOnboardingManager({
      botsJsonPath: join(dir, 'bots.json'),
      registerApp: async () => ({ ok: true, appId: 'cli_lark_ev', appSecret: 's', brand: 'lark', userOpenId: 'ou_owner' }),
      validateCredentials: async () => ({ ok: true }),
      completeRegisteredApp: async () => ({ ...autoOk(), eventWarning }),
      renderQrDataUrl: () => 'data:image/svg+xml;base64,qr',
    });

    const job = manager.start({ registrationMode: 'sdk' });
    await job.done;

    expect(manager.get(job.id)?.permission).toMatchObject({ ok: true, eventWarning });
    rmSync(dir, { recursive: true, force: true });
  });

  it('submitOwner writes a usable email owner and only then completes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-'));
    const manager = new BotOnboardingManager({
      botsJsonPath: join(dir, 'bots.json'),
      registerApp: async () => ({
        ok: true,
        appId: 'cli_new',
        appSecret: 'super-secret-value',
        brand: 'feishu',
        userOpenId: 'ou_owner',
      }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async () => autoOk(),
      renderQrDataUrl: () => 'data:image/svg+xml;base64,qr',
    });
    const job = manager.start({ registrationMode: 'sdk' });
    await job.done;
    expect(manager.get(job.id)?.status).toBe('needs_owner');
    // 提交前：磁盘上没有这个 bot。
    expect(existsSync(join(dir, 'bots.json'))).toBe(false);

    // 该邮箱在本企业可解析 → usable → 通过。
    batchGetIdMock.mockResolvedValueOnce({
      code: 0,
      data: { user_list: [{ email: 'owner@corp.com', user_id: 'ou_resolved' }] },
    });
    const r = await manager.submitOwner(job.id, ['owner@corp.com']);
    expect(r.ok).toBe(true);

    expect(manager.get(job.id)?.status).toBe('completed');
    // 提交后才第一次落盘, 且带着非空 allowedUsers + 完整配置。
    const bots = JSON.parse(readFileSync(join(dir, 'bots.json'), 'utf-8'));
    expect(bots).toHaveLength(1);
    expect(bots[0]).toMatchObject({ larkAppId: 'cli_new', cliId: 'claude-code', allowedUsers: ['owner@corp.com'] });

    rmSync(dir, { recursive: true, force: true });
  });

  it('Dashboard 克隆托管源到直连目标时不继承托管绑定，也不改动源 Bot', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-clone-direct-'));
    const botsJsonPath = join(dir, 'bots.json');
    const source = {
      larkAppId: 'cli_dashboard_hosted_source',
      cliId: 'codex',
      allowedUsers: ['owner@example.com'],
      larkTransport: {
        mode: 'hosted',
        platformUrl: 'https://source-platform.example.com',
        hostedBotId: 'hb_source',
        credentialRef: '/source/hosted-credential.json',
      },
    };
    writeFileSync(botsJsonPath, JSON.stringify([source], null, 2));
    userGetMock.mockResolvedValueOnce({
      code: 0,
      data: { user: { union_id: 'on_clone_target_owner', name: 'Clone target owner' } },
    });
    const manager = new BotOnboardingManager({
      botsJsonPath,
      registerApp: async () => ({
        ok: true,
        appId: 'cli_dashboard_clone_direct',
        appSecret: 'target-secret',
        brand: 'feishu',
        userOpenId: 'ou_clone_target_owner',
      }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async () => autoOk(),
    });

    const job = manager.start({
      registrationMode: 'sdk',
      cloneSourceAppId: source.larkAppId,
      workingDir: dir,
    });
    await job.done;

    expect(manager.get(job.id)).toMatchObject({ status: 'completed', addedBotIndex: 1 });
    const rows = JSON.parse(readFileSync(botsJsonPath, 'utf8'));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual(source);
    expect(rows[1]).toMatchObject({
      larkAppId: 'cli_dashboard_clone_direct',
      larkAppSecret: 'target-secret',
      cliId: 'codex',
      allowedUsers: ['on_clone_target_owner'],
    });
    expect(rows[1]).not.toHaveProperty('larkTransport');
    rmSync(dir, { recursive: true, force: true });
  });

  it('Dashboard 克隆托管源后独立注册新托管身份，不复用或解绑源身份', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-clone-hosted-'));
    const botsJsonPath = join(dir, 'bots.json');
    const source = {
      larkAppId: 'cli_dashboard_hosted_source',
      cliId: 'codex',
      allowedUsers: ['creator@corp.com'],
      larkTransport: {
        mode: 'hosted',
        platformUrl: 'https://source-platform.example.com',
        hostedBotId: 'hb_source',
        credentialRef: '/source/hosted-credential.json',
      },
    };
    writeFileSync(botsJsonPath, JSON.stringify([source], null, 2));
    const validateCredentials = vi.fn(async () => ({ ok: true as const }));
    const stopBot = vi.fn(async () => ({ ok: true }));
    const startBot = vi.fn(async () => ({ ok: true }));
    const hosted = new HostedEnrollmentService({
      botsJsonPath,
      readBinding: () => ({
        platformUrl: 'https://target-platform.example.com', machineId: 'machine_target', machineToken: 'machine-token',
      }),
      exchange: async () => ({ hbt: 'hbt-target' }),
      isRunning: () => false,
      stopBot,
      startBot,
    });
    let createBotDraft: Record<string, unknown> | undefined;
    const manager = new BotOnboardingManager({
      botsJsonPath,
      createApp: async () => ({
        ok: true,
        appId: 'cli_clonehosted',
        appSecret: 'target-secret',
        brand: 'feishu',
        sessionFile: '/tmp/feishu-session.json',
        sessionSource: 'botmux_cache',
        sessionIdentity: {
          userId: 'u_1', userName: 'Creator', email: 'creator@corp.com', tenantId: 't_1', tenantName: 'Example',
        },
      }),
      validateCredentials,
      automateOpenPlatform: async () => autoOk(),
      createHostedHandoff: async () => ({
        handoffUrl: 'https://target-platform.example.com/hosted-bots?claimId=hocl_clone',
        expiresAt: '2026-12-21T13:00:00Z',
      }),
      applyHostedEnrollment: (request, local) => {
        createBotDraft = local.createBot;
        // 最终注册会覆盖 transport；必须在覆盖前检查克隆草稿没有源绑定。
        expect(createBotDraft).not.toHaveProperty('larkTransport');
        return hosted.apply(request, local);
      },
    });

    const job = manager.start({
      sessionMode: 'reuse',
      accessMode: 'hosted',
      cloneSourceAppId: source.larkAppId,
      workingDir: dir,
    });
    await job.done;
    expect(manager.get(job.id)).toMatchObject({
      status: 'needs_hosted_enrollment', appId: 'cli_clonehosted',
    });
    expect(validateCredentials).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))).toEqual([source]);

    await manager.applyHostedEnrollment({
      ...hostedRequest('cli_clonehosted'),
      platformUrl: 'https://target-platform.example.com',
      hostedBotId: 'hb_clone_target',
    });

    expect(createBotDraft).not.toHaveProperty('larkTransport');
    expect(manager.get(job.id)).toMatchObject({
      status: 'completed', transportMode: 'hosted', hostedBotId: 'hb_clone_target',
    });
    const rows = JSON.parse(readFileSync(botsJsonPath, 'utf8'));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual(source);
    expect(rows[1].larkTransport).toMatchObject({
      mode: 'hosted',
      platformUrl: 'https://target-platform.example.com',
      hostedBotId: 'hb_clone_target',
    });
    expect(rows[1].larkTransport.credentialRef).not.toBe(source.larkTransport.credentialRef);
    expect(stopBot).not.toHaveBeenCalled();
    expect(startBot).toHaveBeenCalledWith('cli_clonehosted');
    expect(startBot).not.toHaveBeenCalledWith(source.larkAppId);
    rmSync(dir, { recursive: true, force: true });
  });

  it('rejects an invalid next generation produced by cloning a pending source and leaves the job cancellable', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-next-generation-'));
    const botsJsonPath = join(dir, 'bots.json');
    const original = JSON.stringify([{
      larkAppId: 'cli_pending_source',
      larkAppSecret: 'source-secret',
      activationPending: true,
      // Pending rows are intentionally skipped by the daemon loader. Cloning
      // removes that marker, so this malformed field becomes active in `next`.
      sandboxNetwork: 'false',
    }], null, 2) + '\n';
    writeFileSync(botsJsonPath, original);
    try {
      const manager = new BotOnboardingManager({
        botsJsonPath,
        registerApp: async () => ({
          ok: true,
          appId: 'cli_cloned_target',
          appSecret: 'target-secret',
          brand: 'feishu',
        }),
        validateCredentials: async () => ({ ok: true }),
        automateOpenPlatform: async () => autoOk(),
        renderQrDataUrl: () => 'data:image/svg+xml;base64,qr',
      });
      const job = manager.start({ registrationMode: 'sdk', cloneSourceAppId: 'cli_pending_source' });
      await job.done;
      expect(manager.get(job.id)?.status).toBe('needs_owner');

      batchGetIdMock.mockResolvedValueOnce({
        code: 0,
        data: { user_list: [{ email: 'owner@corp.com', user_id: 'ou_owner' }] },
      });
      expect(await manager.submitOwner(job.id, ['owner@corp.com'])).toMatchObject({
        ok: false,
        error: 'invalid_bots_json',
      });
      expect(readFileSync(botsJsonPath, 'utf8')).toBe(original);
      // A next-generation validation failure happened before the write. It must
      // not leave committedJobs claiming that cancel is already impossible.
      expect(manager.cancel(job.id)).toMatchObject({ ok: true, job: { error: 'cancelled' } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reconciles a successful owner write when the durable coordinator loses its commit ACK', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-owner-ack-'));
    const botsJsonPath = join(dir, 'bots.json');
    let loseCommitAck = false;
    const startBotLive = vi.fn(async () => ({ ok: true }));
    try {
      const manager = new BotOnboardingManager({
        botsJsonPath,
        registerApp: async () => ({
          ok: true,
          appId: 'cli_owner_ack',
          appSecret: 'owner-ack-secret',
          brand: 'feishu',
          userOpenId: 'ou_unusable',
        }),
        validateCredentials: async () => ({ ok: true }),
        automateOpenPlatform: async () => autoOk(),
        renderQrDataUrl: () => 'data:image/svg+xml;base64,qr',
        startBotLive,
        runBotsMutation: async mutation => {
          const result = await mutation();
          if (loseCommitAck) throw new Error('post-commit coordinator ACK lost');
          return result;
        },
      });
      const job = manager.start({ registrationMode: 'sdk', workingDir: dir });
      await job.done;
      expect(manager.get(job.id)?.status).toBe('needs_owner');

      batchGetIdMock.mockResolvedValueOnce({
        code: 0,
        data: { user_list: [{ email: 'owner@corp.com', user_id: 'ou_owner' }] },
      });
      loseCommitAck = true;
      expect(await manager.submitOwner(job.id, ['owner@corp.com'])).toEqual({ ok: true });
      expect(manager.get(job.id)).toMatchObject({ status: 'completed', addedBotIndex: 0 });
      expect(startBotLive).toHaveBeenCalledWith('cli_owner_ack');
      expect(existsSync(`${botsJsonPath}.onboarding-pending.json`)).toBe(false);
      expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0]).toMatchObject({
        larkAppId: 'cli_owner_ack',
        allowedUsers: ['owner@corp.com'],
      });
      expect(manager.cancel(job.id)).toMatchObject({
        ok: false,
        error: 'already_completed',
        job: { status: 'completed' },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects an ACK-lost owner write when any unlisted config field drifted after rename', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-owner-drift-'));
    const botsJsonPath = join(dir, 'bots.json');
    const pendingStorePath = `${botsJsonPath}.onboarding-pending.json`;
    let injectDrift = false;
    const startBotLive = vi.fn(async () => ({ ok: true }));
    try {
      const manager = new BotOnboardingManager({
        botsJsonPath,
        registerApp: async () => ({
          ok: true,
          appId: 'cli_ack_drift',
          appSecret: 'ack-drift-secret',
          brand: 'feishu',
          userOpenId: 'ou_unusable',
        }),
        validateCredentials: async () => ({ ok: true }),
        automateOpenPlatform: async () => autoOk(),
        renderQrDataUrl: () => 'data:image/svg+xml;base64,qr',
        startBotLive,
        runBotsMutation: async mutation => {
          const result = await mutation();
          if (injectDrift) {
            const drifted = JSON.parse(readFileSync(botsJsonPath, 'utf8'));
            drifted[0].autoAvoidApproval = true;
            writeFileSync(botsJsonPath, JSON.stringify(drifted, null, 2));
            throw new Error('post-commit coordinator ACK lost');
          }
          return result;
        },
      });
      const job = manager.start({
        registrationMode: 'sdk',
        workingDir: dir,
        autoAvoidApproval: false,
      });
      await job.done;
      expect(manager.get(job.id)?.status).toBe('needs_owner');

      batchGetIdMock.mockResolvedValueOnce({
        code: 0,
        data: { user_list: [{ email: 'owner@corp.com', user_id: 'ou_owner' }] },
      });
      injectDrift = true;
      await expect(manager.submitOwner(job.id, ['owner@corp.com'])).rejects.toThrow('ACK lost');
      expect(manager.get(job.id)?.status).toBe('needs_owner');
      expect(startBotLive).not.toHaveBeenCalled();
      expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0].autoAvoidApproval).toBe(true);
      expect(existsSync(pendingStorePath)).toBe(true);
      // The record mismatch proves this manager did not commit the drifted value;
      // cancellation must remain possible and clear the private recovery file.
      expect(manager.cancel(job.id)).toMatchObject({ ok: true, job: { error: 'cancelled' } });
      expect(existsSync(pendingStorePath)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('submitOwner accepts a resolvable mobile owner and queries the mobiles field (not emails)', async () => {
    // Regression for the P2 where detectUnusableOwnerEntries sent a mobile into
    // the `emails` query → code 0 + empty user_list → a valid mobile owner was
    // wrongly rejected as "unusable". The mobile must go through the `mobiles`
    // field, and a resolvable one must be accepted.
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-mobile-'));
    const manager = new BotOnboardingManager({
      botsJsonPath: join(dir, 'bots.json'),
      registerApp: async () => ({
        ok: true,
        appId: 'cli_new',
        appSecret: 'super-secret-value',
        brand: 'feishu',
        userOpenId: 'ou_owner',
      }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async () => autoOk(),
      renderQrDataUrl: () => 'data:image/svg+xml;base64,qr',
    });
    const job = manager.start({ registrationMode: 'sdk' });
    await job.done;
    expect(manager.get(job.id)?.status).toBe('needs_owner');

    // 该手机号在本企业可解析 → usable → 通过。
    batchGetIdMock.mockResolvedValueOnce({
      code: 0,
      data: { user_list: [{ mobile: '13011112222', user_id: 'ou_resolved_mobile' }] },
    });
    const r = await manager.submitOwner(job.id, ['13011112222']);
    expect(r.ok).toBe(true);
    expect(manager.get(job.id)?.status).toBe('completed');

    // 关键断言：查询走的是 mobiles 字段（不是 emails），否则合法手机号会被误拒。
    expect(batchGetIdMock).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ mobiles: ['13011112222'] }) }),
    );
    const bots = JSON.parse(readFileSync(join(dir, 'bots.json'), 'utf-8'));
    expect(bots[0]).toMatchObject({ larkAppId: 'cli_new', allowedUsers: ['13011112222'] });

    rmSync(dir, { recursive: true, force: true });
  });

  it('restores a needs_owner job after a dashboard restart and then completes it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-restart-'));
    const botsJsonPath = join(dir, 'bots.json');
    const pendingStorePath = `${botsJsonPath}.onboarding-pending.json`;
    const firstManager = new BotOnboardingManager({
      botsJsonPath,
      registerApp: async () => ({
        ok: true,
        appId: 'cli_restart',
        appSecret: 'restart-secret',
        brand: 'feishu',
      }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async () => autoOk(),
      renderQrDataUrl: () => 'data:image/svg+xml;base64,qr',
    });
    const job = firstManager.start({ registrationMode: 'sdk', cliId: 'codex', workingDir: dir });
    await job.done;

    expect(firstManager.get(job.id)?.status).toBe('needs_owner');
    expect(existsSync(botsJsonPath)).toBe(false);
    expect(statSync(pendingStorePath).mode & 0o777).toBe(0o600);

    // 模拟 Dashboard 进程重启：新 manager 从私有恢复文件拿回同一个 job 与待落盘配置。
    const restartedManager = new BotOnboardingManager({
      botsJsonPath,
      registerApp: async () => ({ ok: false, error: 'unknown', message: 'must not create again' }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async () => autoOk(),
    });
    expect(restartedManager.get(job.id)).toMatchObject({
      status: 'needs_owner',
      appId: 'cli_restart',
      cliId: 'codex',
      workingDir: dir,
    });

    batchGetIdMock.mockResolvedValueOnce({
      code: 0,
      data: { user_list: [{ email: 'owner@corp.com', user_id: 'ou_owner' }] },
    });
    expect(await restartedManager.submitOwner(job.id, ['owner@corp.com'])).toEqual({ ok: true });
    expect(restartedManager.get(job.id)?.status).toBe('completed');
    expect(existsSync(pendingStorePath)).toBe(false);
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf-8'))[0]).toMatchObject({
      larkAppId: 'cli_restart',
      cliId: 'codex',
      workingDir: dir,
      allowedUsers: ['owner@corp.com'],
    });

    rmSync(dir, { recursive: true, force: true });
  });

  it('submitOwner rejects a cross-app open_id and stays in needs_owner', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-'));
    const manager = new BotOnboardingManager({
      botsJsonPath: join(dir, 'bots.json'),
      registerApp: async () => ({
        ok: true,
        appId: 'cli_new',
        appSecret: 'super-secret-value',
        brand: 'feishu',
        userOpenId: 'ou_owner',
      }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async () => autoOk(),
      renderQrDataUrl: () => 'data:image/svg+xml;base64,qr',
    });
    const job = manager.start({ registrationMode: 'sdk' });
    await job.done;
    expect(manager.get(job.id)?.status).toBe('needs_owner');

    // 跨 app open_id：本 app 查返 99992361 → unusable → 拒绝。
    const r = await manager.submitOwner(job.id, ['ou_from_other_app']);
    expect(r.ok).toBe(false);
    expect(r.error).toBe('unusable_owner');

    // 仍是 needs_owner, 且磁盘上没有落下任何 bot（更没有空 allowlist 的）。
    expect(manager.get(job.id)?.status).toBe('needs_owner');
    expect(existsSync(join(dir, 'bots.json'))).toBe(false);

    rmSync(dir, { recursive: true, force: true });
  });

  it('submitOwner rejects malformed entries (bare email prefix)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-'));
    const manager = new BotOnboardingManager({
      botsJsonPath: join(dir, 'bots.json'),
      registerApp: async () => ({
        ok: true,
        appId: 'cli_new',
        appSecret: 'super-secret-value',
        brand: 'feishu',
        userOpenId: 'ou_owner',
      }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async () => autoOk(),
      renderQrDataUrl: () => 'data:image/svg+xml;base64,qr',
    });
    const job = manager.start({ registrationMode: 'sdk' });
    await job.done;

    const r = await manager.submitOwner(job.id, ['alice']);
    expect(r.ok).toBe(false);
    expect(r.error).toBe('invalid_entries');
    expect(manager.get(job.id)?.status).toBe('needs_owner');

    rmSync(dir, { recursive: true, force: true });
  });

  it('writes the scanner union_id to allowedUsers when the new app can resolve it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-'));
    userGetMock.mockResolvedValueOnce({
      code: 0,
      data: {
        user: {
          union_id: 'on_scanner',
          name: 'Scanner',
        },
      },
    });
    const manager = new BotOnboardingManager({
      botsJsonPath: join(dir, 'bots.json'),
      registerApp: async () => ({
        ok: true,
        appId: 'cli_new',
        appSecret: 'super-secret-value',
        brand: 'feishu',
        userOpenId: 'ou_scanner',
      }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async () => autoOk(),
      renderQrDataUrl: () => 'data:image/svg+xml;base64,qr',
    });

    const job = manager.start({ registrationMode: 'sdk', cliId: 'traex', workingDir: dir });
    await job.done;

    const bots = JSON.parse(readFileSync(join(dir, 'bots.json'), 'utf-8'));
    expect(bots[0]).toMatchObject({
      larkAppId: 'cli_new',
      cliId: 'traex',
      allowedUsers: ['on_scanner'],
    });
    expect(userGetMock).toHaveBeenCalledWith({
      path: { user_id: 'ou_scanner' },
      params: { user_id_type: 'open_id' },
    });

    rmSync(dir, { recursive: true, force: true });
  });

  it('writes the CLI / workingDir / model chosen in the form', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-'));
    const manager = new BotOnboardingManager({
      botsJsonPath: join(dir, 'bots.json'),
      registerApp: async () => ({ ok: true, appId: 'cli_x', appSecret: 's', brand: 'feishu' }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async () => autoOk(),
      renderQrDataUrl: () => 'data:image/svg+xml;base64,qr',
    });

    // 工作目录用 tmp 目录的真实路径——manager 本身不校验存在性 (dashboard 层校验),
    // 但用真实目录更贴近实际写入的样子.
    const job = manager.start({ registrationMode: 'sdk', cliId: 'codex', workingDir: dir, model: 'gpt-5' });
    await job.done;

    const status = manager.get(job.id);
    // 无扫码人身份 → 不能自动定 owner → needs_owner (此刻尚未落盘)。
    expect(status?.status).toBe('needs_owner');
    expect(status).toMatchObject({ cliId: 'codex', workingDir: dir });
    expect(existsSync(join(dir, 'bots.json'))).toBe(false);

    // 手动填一个可解析的 owner 后, 表单选的字段才随 bot 一起落盘。
    batchGetIdMock.mockResolvedValueOnce({
      code: 0,
      data: { user_list: [{ email: 'admin@corp.com', user_id: 'ou_admin' }] },
    });
    const r = await manager.submitOwner(job.id, ['admin@corp.com']);
    expect(r.ok).toBe(true);

    const bots = JSON.parse(readFileSync(join(dir, 'bots.json'), 'utf-8'));
    expect(bots[0]).toMatchObject({
      larkAppId: 'cli_x',
      cliId: 'codex',
      workingDir: dir,
      model: 'gpt-5',
      allowedUsers: ['admin@corp.com'],
    });

    rmSync(dir, { recursive: true, force: true });
  });

  it('表单选「跟随 CLI 默认」（请求不带 model）时新 Bot 不写 model 字段', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-'));
    const manager = new BotOnboardingManager({
      botsJsonPath: join(dir, 'bots.json'),
      registerApp: async () => ({ ok: true, appId: 'cli_x', appSecret: 's', brand: 'feishu' }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async () => autoOk(),
      renderQrDataUrl: () => 'data:image/svg+xml;base64,qr',
    });

    const job = manager.start({ registrationMode: 'sdk', cliId: 'codex', workingDir: dir });
    await job.done;
    batchGetIdMock.mockResolvedValueOnce({
      code: 0,
      data: { user_list: [{ email: 'admin@corp.com', user_id: 'ou_admin' }] },
    });
    expect((await manager.submitOwner(job.id, ['admin@corp.com'])).ok).toBe(true);

    const bots = JSON.parse(readFileSync(join(dir, 'bots.json'), 'utf-8'));
    expect(bots[0]).toMatchObject({ larkAppId: 'cli_x', cliId: 'codex' });
    expect(bots[0]).not.toHaveProperty('model');

    rmSync(dir, { recursive: true, force: true });
  });

  it('dirMode=fixed persists defaultWorkingDir (direct start) instead of workingDir', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-'));
    const manager = new BotOnboardingManager({
      botsJsonPath: join(dir, 'bots.json'),
      registerApp: async () => ({ ok: true, appId: 'cli_x', appSecret: 's', brand: 'feishu' }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async () => autoOk(),
      renderQrDataUrl: () => 'data:image/svg+xml;base64,qr',
    });

    const job = manager.start({ registrationMode: 'sdk', cliId: 'codex', workingDir: dir, dirMode: 'fixed' });
    await job.done;

    batchGetIdMock.mockResolvedValueOnce({
      code: 0,
      data: { user_list: [{ email: 'admin@corp.com', user_id: 'ou_admin' }] },
    });
    const r = await manager.submitOwner(job.id, ['admin@corp.com']);
    expect(r.ok).toBe(true);

    const bots = JSON.parse(readFileSync(join(dir, 'bots.json'), 'utf-8'));
    expect(bots[0]).toMatchObject({ larkAppId: 'cli_x', defaultWorkingDir: dir });
    // 弹卡扫描根不落盘（回退默认 ~），bots.json 只留固定目录一个字段。
    expect(bots[0].workingDir).toBeUndefined();

    rmSync(dir, { recursive: true, force: true });
  });

  it('dirMode=fixed with a blank directory persists the new isolated workspace', async () => {
    const home = mkdtempSync(join(tmpdir(), 'botmux-onboard-default-home-'));
    const previousHome = process.env.HOME;
    try {
      process.env.HOME = home;
      const manager = new BotOnboardingManager({
        botsJsonPath: join(home, 'bots.json'),
        registerApp: async () => ({ ok: true, appId: 'cli_x', appSecret: 's', brand: 'feishu' }),
        validateCredentials: async () => ({ ok: true }),
        automateOpenPlatform: async () => autoOk(),
        renderQrDataUrl: () => 'data:image/svg+xml;base64,qr',
      });
      const job = manager.start({ registrationMode: 'sdk', cliId: 'codex', workingDir: '', dirMode: 'fixed' });
      await job.done;
      expect(job.id).toBeTruthy();
      expect(existsSync(join(home, 'botmux-workspace'))).toBe(true);
      batchGetIdMock.mockResolvedValueOnce({
        code: 0,
        data: { user_list: [{ email: 'admin@corp.com', user_id: 'ou_admin' }] },
      });
      expect((await manager.submitOwner(job.id, ['admin@corp.com'])).ok).toBe(true);
      const bots = JSON.parse(readFileSync(join(home, 'bots.json'), 'utf-8'));
      expect(bots[0]).toMatchObject({ larkAppId: 'cli_x', defaultWorkingDir: '~/botmux-workspace' });
      expect(bots[0].workingDir).toBeUndefined();
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('does not create the new default workspace for a fixed blank clone', async () => {
    const home = mkdtempSync(join(tmpdir(), 'botmux-onboard-clone-blank-home-'));
    const previousHome = process.env.HOME;
    const botsJsonPath = join(home, 'bots.json');
    const source = [{
      larkAppId: 'cli_source', larkAppSecret: 'source-secret', cliId: 'codex', workingDir: '~', custom: { keep: true },
    }];
    const before = JSON.stringify(source, null, 2);
    writeFileSync(botsJsonPath, before);
    try {
      process.env.HOME = home;
      const manager = new BotOnboardingManager({
        botsJsonPath,
        registerApp: async () => ({ ok: true, appId: 'cli_clone_target', appSecret: 's', brand: 'feishu' }),
        validateCredentials: async () => ({ ok: true }),
        automateOpenPlatform: async () => autoOk(),
        renderQrDataUrl: () => 'data:image/svg+xml;base64,qr',
      });
      const job = manager.start({
        registrationMode: 'sdk', cloneSourceAppId: 'cli_source', workingDir: '', dirMode: 'fixed',
      });
      await job.done;
      expect(manager.get(job.id)?.status).toBe('needs_owner');
      expect(existsSync(join(home, 'botmux-workspace'))).toBe(false);
      expect(readFileSync(botsJsonPath, 'utf8')).toBe(before);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('surfaces the second (open-platform) QR and finishes with a permission summary', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-'));
    const gate = deferred<void>();
    const manager = new BotOnboardingManager({
      botsJsonPath: join(dir, 'bots.json'),
      registerApp: async () => ({ ok: true, appId: 'cli_q', appSecret: 's', brand: 'feishu' }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async (opts) => {
        // 模拟无缓存会话 → 先抛第二个二维码, 再发轮询进度, 最后被 gate 放行才完成.
        await opts.onQrCode?.({ qrText: 'ascii', qrPayload: '{"qrlogin":{"token":"tok"}}' });
        await opts.onStatus?.('等待飞书扫码');
        await gate.promise;
        return { ...autoOk(), sessionSource: 'qr_login', scopeCount: 7, skippedScopeCount: 2, versionId: '0.0.1' };
      },
      renderQrDataUrl: (payload) => `data:image/svg+xml;base64,${Buffer.from(payload).toString('base64')}`,
    });

    const job = manager.start({ cliId: 'claude-code', workingDir: '~', registrationMode: 'compat' });
    // onQrCode + onStatus 都跑过后的中间态: 第二个二维码必须还在 (onStatus 不能盖掉它).
    await new Promise(r => setTimeout(r, 0));
    const mid = manager.get(job.id);
    expect(mid?.status).toBe('waiting_for_platform_scan');
    expect(mid?.platformQrDataUrl).toContain('data:image/svg+xml;base64,');
    expect(mid?.permissionStatusMsg).toBe('等待飞书扫码');

    gate.resolve();
    await job.done;

    const status = manager.get(job.id);
    expect(status).toMatchObject({
      status: 'needs_owner',
      permission: { ok: true, scopeCount: 7, skippedScopeCount: 2, versionId: '0.0.1' },
    });
    // 终态清掉第二个二维码, 不残留在页面.
    expect(status?.platformQrDataUrl).toBeUndefined();

    rmSync(dir, { recursive: true, force: true });
  });

  it('把 redirect 白名单状态透传到 permission，并给刚建的 app 放行盲写', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-redirect-'));
    const calls: Array<{ appJustCreated?: boolean }> = [];
    const manager = new BotOnboardingManager({
      botsJsonPath: join(dir, 'bots.json'),
      registerApp: async () => ({ ok: true, appId: 'cli_redirect', appSecret: 's', brand: 'feishu' }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async (opts) => {
        calls.push({ appJustCreated: opts.appJustCreated });
        // 权限/事件/发版全绿，唯独白名单没写上——这正是「建好了却一授权就 20029」。
        return { ...autoOk(), redirectConfigured: false, redirectWarning: '写入 redirect 白名单失败: code=1 msg=rejected' };
      },
    });

    const job = manager.start({ registrationMode: 'sdk', cliId: 'claude-code', workingDir: '~' });
    await job.done;

    // 建应用流程刚创建出这个 app，才允许白名单在读失败时覆盖写。
    expect(calls).toEqual([{ appJustCreated: true }]);
    // ok:true 不能把「白名单没配上」盖过去：前端要能单独把这一步讲给用户听。
    expect(manager.get(job.id)?.permission).toMatchObject({
      ok: true,
      redirectConfigured: false,
      redirectWarning: '写入 redirect 白名单失败: code=1 msg=rejected',
    });

    rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ['the submitted version stays in review', {
      ...autoOk(), versionId: 'v-new', versionPendingReview: true, pendingReviewAppVersion: '1.0.1', approvalHumanApprovers: ['审批人甲'],
    } as OpenPlatformAutomationResult, { ok: true, versionPendingReview: true, pendingReviewAppVersion: '1.0.1', approvalHumanApprovers: ['审批人甲'] }],
    ['the app config is locked by a version under review', {
      ok: false, reason: 'app_under_review', message: '应用正在飞书审核中', redirectConfigured: false, inReviewVersionId: 'v-0',
    } as OpenPlatformAutomationResult, { ok: false, reason: 'app_under_review' }],
  ])('Web 建 bot 后 %s：结果与日志都写明在等企业管理员审核', async (_label, automation, permission) => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-review-'));
    const info = vi.spyOn(logger, 'info');
    try {
      const manager = new BotOnboardingManager({
        botsJsonPath: join(dir, 'bots.json'),
        createApp: async () => ({
          ok: true, appId: 'cli_review', appSecret: 'web-secret', brand: 'feishu',
          sessionFile: '/tmp/feishu-session.json', sessionSource: 'botmux_cache',
          sessionIdentity: { userId: 'u_1', userName: 'Alice', tenantId: 't_1', tenantName: 'Example' },
        }),
        validateCredentials: async () => ({ ok: true }),
        automateOpenPlatform: async () => automation,
      });
      const job = manager.start({ sessionMode: 'reuse', expectedIdentity: { userId: 'u_1', tenantId: 't_1' } });
      await job.done;
      expect(manager.get(job.id)?.permission).toMatchObject(permission);
      const logged = info.mock.calls.map(([message]) => String(message))
        .filter(message => message.includes('[bot-onboarding]') && message.includes('cli_review'));
      expect(logged.some(message => message.includes('审核'))).toBe(true);
      if (permission.ok) expect(logged.some(message => message.includes('1.0.1'))).toBe(true);
    } finally {
      info.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps a version readback warning in the terminal permission snapshot', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-version-warning-'));
    const versionWarning = '版本提交后复查又回到草稿';
    try {
      const manager = new BotOnboardingManager({
        botsJsonPath: join(dir, 'bots.json'),
        registerApp: async () => ({ ok: true, appId: 'cli_warning', appSecret: 's', brand: 'feishu' }),
        validateCredentials: async () => ({ ok: true }),
        automateOpenPlatform: async () => ({ ...autoOk(), versionId: 'v-new', versionWarning }),
      });
      const job = manager.start({ registrationMode: 'sdk', cliId: 'claude-code', workingDir: '~' });
      await job.done;
      expect(manager.get(job.id)?.permission).toMatchObject({
        ok: true, versionId: 'v-new', versionWarning,
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not log a review wait when the version went live', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-live-'));
    const info = vi.spyOn(logger, 'info');
    try {
      const manager = new BotOnboardingManager({
        botsJsonPath: join(dir, 'bots.json'),
        createApp: async () => ({
          ok: true, appId: 'cli_live', appSecret: 'web-secret', brand: 'feishu',
          sessionFile: '/tmp/feishu-session.json', sessionSource: 'botmux_cache',
          sessionIdentity: { userId: 'u_1', userName: 'Alice', tenantId: 't_1', tenantName: 'Example' },
        }),
        validateCredentials: async () => ({ ok: true }),
        automateOpenPlatform: async () => autoOk(),
      });
      const job = manager.start({ sessionMode: 'reuse', expectedIdentity: { userId: 'u_1', tenantId: 't_1' } });
      await job.done;
      expect(manager.get(job.id)?.permission).not.toHaveProperty('versionPendingReview');
      expect(info.mock.calls.some(([message]) => String(message).includes('[bot-onboarding]') && String(message).includes('审核'))).toBe(false);
    } finally {
      info.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('always forces a command-scoped owner QR for a compat-created App', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-owner-session-'));
    const gate = deferred<void>();
    const calls: Array<Parameters<NonNullable<ConstructorParameters<typeof BotOnboardingManager>[0]['automateOpenPlatform']>>[0]> = [];
    const manager = new BotOnboardingManager({
      botsJsonPath: join(dir, 'bots.json'),
      registerApp: async () => ({
        ok: true,
        appId: 'cli_owner',
        appSecret: 'secret',
        brand: 'feishu',
        userOpenId: 'ou_owner',
      }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async (opts) => {
        calls.push(opts);
        await opts.onQrCode?.({ qrText: 'ascii', qrPayload: '{"qrlogin":{"token":"owner"}}' });
        await gate.promise;
        return { ...autoOk(), sessionSource: 'qr_login' };
      },
      renderQrDataUrl: payload => `data:image/svg+xml;base64,${Buffer.from(payload).toString('base64')}`,
    });

    const job = manager.start({ registrationMode: 'compat', cliId: 'traex', workingDir: dir });
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      forceQrLogin: true,
      disableQrLogin: false,
      disableBytedcliFallback: true,
    });
    expect(calls[0].sessionFilePath).toMatch(/onboarding-sessions\/[^/]+\.json$/);
    expect(manager.get(job.id)).toMatchObject({
      status: 'waiting_for_platform_scan',
      platformQrDataUrl: expect.stringContaining('data:image/svg+xml;base64,'),
    });

    gate.resolve();
    await job.done;
    expect(manager.get(job.id)?.permission).toMatchObject({ ok: true });
    rmSync(dir, { recursive: true, force: true });
  });

  it('recovers permissions for the exact existing bot without creating or registering another app', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-permission-recovery-'));
    const botsJsonPath = join(dir, 'bots.json');
    const workingDir = join(dir, 'space-agent');
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: 'cli_existing_owner',
      larkAppSecret: 'existing-secret',
      cliId: 'traex',
      defaultWorkingDir: workingDir,
      allowedUsers: ['owner@example.com'],
    }]));
    const gate = deferred<void>();
    const createApp = vi.fn();
    const registerApp = vi.fn();
    const stopBotLive = vi.fn(async () => ({ ok: true, message: 'exact bot stopped' }));
    const startBotLive = vi.fn(async () => ({ ok: true, message: 'exact bot online' }));
    const calls: Array<Parameters<NonNullable<ConstructorParameters<typeof BotOnboardingManager>[0]['automateOpenPlatform']>>[0]> = [];
    const manager = new BotOnboardingManager({
      botsJsonPath,
      ...immediateCriticalScopePolling,
      createApp,
      registerApp,
      stopBotLive,
      startBotLive,
      verifyCriticalScopes: async () => ({
        ok: true,
        granted: [],
        missingCritical: [],
        missingOptional: [],
      }),
      automateOpenPlatform: async (opts) => {
        calls.push(opts);
        await opts.onQrCode?.({ qrText: 'ascii', qrPayload: '{"qrlogin":{"token":"recover"}}' });
        await opts.onQrScanConfirmed?.({ confirmedAt: Date.now() });
        await gate.promise;
        return { ...autoOk(), sessionSource: 'qr_login' };
      },
      renderQrDataUrl: payload => `data:image/svg+xml;base64,${Buffer.from(payload).toString('base64')}`,
    });

    const started = manager.startPermissionRecovery({
      workingDir,
      predecessorJobId: 'bot_original',
      expectedAppId: 'cli_existing_owner',
      requireCriticalScopesBeforeActivation: true,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) throw new Error(started.error);
    await vi.waitFor(() => expect(calls).toHaveLength(1));

    expect(createApp).not.toHaveBeenCalled();
    expect(registerApp).not.toHaveBeenCalled();
    expect(stopBotLive).toHaveBeenCalledOnce();
    expect(stopBotLive).toHaveBeenCalledWith('cli_existing_owner');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      appId: 'cli_existing_owner',
      forceQrLogin: true,
      disableQrLogin: false,
      disableBytedcliFallback: true,
    });
    expect(calls[0].sessionFilePath).toMatch(/onboarding-sessions\/[^/]+\.json$/);
    expect(manager.get(started.job.id)).toMatchObject({
      status: 'waiting_for_platform_scan',
      appId: 'cli_existing_owner',
      cliId: 'traex',
      workingDir,
      registrationMode: 'compat',
      recoveryOfJobId: 'bot_original',
      criticalScopeActivationRequired: true,
      activationPending: true,
    });
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0]).toMatchObject({
      larkAppId: 'cli_existing_owner',
      activationPending: true,
    });

    gate.resolve();
    await started.job.done;
    expect(startBotLive).toHaveBeenCalledOnce();
    expect(startBotLive).toHaveBeenCalledWith('cli_existing_owner');
    expect(manager.get(started.job.id)).toMatchObject({
      status: 'completed',
      addedBotIndex: 0,
      permission: { ok: true },
      activationPending: false,
      liveStarted: true,
    });
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))).toEqual([
      expect.not.objectContaining({ activationPending: true }),
    ]);
    rmSync(dir, { recursive: true, force: true });
  });

  it('fails closed when permission recovery cannot resolve exactly one existing bot', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-permission-recovery-ambiguous-'));
    const botsJsonPath = join(dir, 'bots.json');
    const workingDir = join(dir, 'space-agent');
    writeFileSync(botsJsonPath, JSON.stringify([
      { larkAppId: 'cli_one', larkAppSecret: 'secret-one', cliId: 'traex', defaultWorkingDir: workingDir, allowedUsers: ['owner@example.com'] },
      { larkAppId: 'cli_two', larkAppSecret: 'secret-two', cliId: 'traex', defaultWorkingDir: workingDir, allowedUsers: ['owner@example.com'] },
    ]));
    const automateOpenPlatform = vi.fn();
    const manager = new BotOnboardingManager({ botsJsonPath, automateOpenPlatform });

    expect(manager.startPermissionRecovery({
      workingDir,
      predecessorJobId: 'bot_original',
      expectedAppId: 'cli_one',
    })).toEqual({ ok: false, error: 'permission_recovery_target_ambiguous' });
    expect(automateOpenPlatform).not.toHaveBeenCalled();
    rmSync(dir, { recursive: true, force: true });
  });

  it('issues a fresh owner QR only after the caller advances the exact failed recovery lineage', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-permission-recovery-retry-'));
    const botsJsonPath = join(dir, 'bots.json');
    const workingDir = join(dir, 'space-agent');
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: 'cli_existing_owner',
      larkAppSecret: 'existing-secret',
      cliId: 'traex',
      defaultWorkingDir: workingDir,
      allowedUsers: ['owner@example.com'],
    }]));
    const calls: string[] = [];
    const manager = new BotOnboardingManager({
      botsJsonPath,
      automateOpenPlatform: async (opts) => {
        calls.push(opts.appId);
        await opts.onQrCode?.({ qrText: 'ascii', qrPayload: `{"qrlogin":{"token":"${calls.length}"}}` });
        return { ok: false, reason: 'qr_expired', message: 'expired' };
      },
      verifyCriticalScopes: async () => ({ ok: true, granted: [], missingCritical: [], missingOptional: [] }),
    });

    const first = manager.startPermissionRecovery({
      workingDir,
      predecessorJobId: 'bot_original',
      expectedAppId: 'cli_existing_owner',
    });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error(first.error);
    await first.job.done;
    expect(manager.get(first.job.id)?.status).toBe('failed');

    const duplicate = manager.startPermissionRecovery({
      workingDir,
      predecessorJobId: 'bot_original',
      expectedAppId: 'cli_existing_owner',
    });
    expect(duplicate.ok && duplicate.job.id).toBe(first.job.id);
    expect(calls).toHaveLength(1);

    const retried = manager.startPermissionRecovery({
      workingDir,
      predecessorJobId: 'bot_original',
      expectedAppId: 'cli_existing_owner',
      priorRecoveryJobId: first.job.id,
    });
    expect(retried.ok).toBe(true);
    if (!retried.ok) throw new Error(retried.error);
    expect(retried.job.id).not.toBe(first.job.id);
    await retried.job.done;
    expect(calls).toHaveLength(2);
    expect(manager.get(retried.job.id)).toMatchObject({
      status: 'failed',
      recoveryAttempt: 2,
      previousRecoveryJobId: first.job.id,
    });
    rmSync(dir, { recursive: true, force: true });
  });

  it('restores an interrupted recovery as failed and continues with a fresh durable attempt', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-permission-recovery-restart-'));
    const botsJsonPath = join(dir, 'bots.json');
    const permissionRecoveryStorePath = join(dir, 'permission-recoveries.json');
    const workingDir = join(dir, 'space-agent');
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: 'cli_existing_owner',
      larkAppSecret: 'existing-secret',
      cliId: 'traex',
      defaultWorkingDir: workingDir,
      allowedUsers: ['owner@example.com'],
    }]));
    const firstGate = deferred<void>();
    const firstManager = new BotOnboardingManager({
      botsJsonPath,
      ...immediateCriticalScopePolling,
      permissionRecoveryStorePath,
      automateOpenPlatform: async (opts) => {
        await opts.onQrCode?.({ qrText: 'ascii', qrPayload: '{"qrlogin":{"token":"first"}}' });
        await firstGate.promise;
        return { ok: false, reason: 'qr_expired', message: 'expired' };
      },
      verifyCriticalScopes: async () => ({ ok: true, granted: [], missingCritical: [], missingOptional: [] }),
      stopBotLive: async () => ({ ok: true, message: 'stopped before restart' }),
    });
    const first = firstManager.startPermissionRecovery({
      workingDir,
      predecessorJobId: 'bot_original',
      expectedAppId: 'cli_existing_owner',
      requireCriticalScopesBeforeActivation: true,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error(first.error);
    await vi.waitFor(() => expect(firstManager.get(first.job.id)?.status).toBe('waiting_for_platform_scan'));
    expect(firstManager.get(first.job.id)).toMatchObject({
      status: 'waiting_for_platform_scan',
      criticalScopeActivationRequired: true,
      activationPending: true,
    });
    const interruptedSessionDir = join(dir, 'onboarding-sessions');
    const interruptedSessionPath = join(interruptedSessionDir, `${first.job.id}.json`);
    mkdirSync(interruptedSessionDir, { recursive: true, mode: 0o700 });
    writeFileSync(interruptedSessionPath, '{"cookie":"private"}', { mode: 0o600 });
    const persistedRecovery = readFileSync(permissionRecoveryStorePath, 'utf8');
    expect(persistedRecovery).not.toContain('existing-secret');
    expect(persistedRecovery).not.toContain('qrlogin');
    if (process.platform !== 'win32') {
      expect(statSync(permissionRecoveryStorePath).mode & 0o777).toBe(0o600);
    }

    const secondManager = new BotOnboardingManager({
      botsJsonPath,
      ...immediateCriticalScopePolling,
      permissionRecoveryStorePath,
      automateOpenPlatform: async opts => {
        await opts.onQrScanConfirmed?.({ confirmedAt: Date.now() });
        return autoOk();
      },
      verifyCriticalScopes: async () => ({ ok: true, granted: [], missingCritical: [], missingOptional: [] }),
      stopBotLive: async () => ({ ok: true, message: 'already stopped' }),
      startBotLive: async () => ({ ok: true, message: 'recovered after restart' }),
    });
    expect(secondManager.get(first.job.id)).toMatchObject({
      status: 'failed',
      error: 'permission_recovery_interrupted',
      criticalScopeActivationRequired: true,
      activationPending: true,
    });
    expect(existsSync(interruptedSessionPath)).toBe(false);
    // Let the interrupted attempt release the per-app lock before starting its
    // durable successor; production recovery cannot overtake an active predecessor.
    firstGate.resolve();
    await first.job.done;
    const second = secondManager.startPermissionRecovery({
      workingDir,
      predecessorJobId: 'bot_original',
      expectedAppId: 'cli_existing_owner',
      priorRecoveryJobId: first.job.id,
      requireCriticalScopesBeforeActivation: true,
    });
    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error(second.error);
    await second.job.done;
    expect(secondManager.get(second.job.id)).toMatchObject({
      status: 'completed',
      recoveryAttempt: 2,
      criticalScopeActivationRequired: true,
      activationPending: false,
      liveStarted: true,
    });

    rmSync(dir, { recursive: true, force: true });
  });

  it('fails before QR automation when the recovery intent cannot be persisted', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-permission-recovery-store-fail-'));
    const botsJsonPath = join(dir, 'bots.json');
    const workingDir = join(dir, 'space-agent');
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: 'cli_existing_owner',
      larkAppSecret: 'existing-secret',
      cliId: 'traex',
      defaultWorkingDir: workingDir,
      allowedUsers: ['owner@example.com'],
    }]));
    const automateOpenPlatform = vi.fn();
    const manager = new BotOnboardingManager({
      botsJsonPath,
      permissionRecoveryStorePath: join(dir, 'missing-parent', 'ledger.json'),
      automateOpenPlatform,
    });
    expect(manager.startPermissionRecovery({
      workingDir,
      predecessorJobId: 'bot_original',
      expectedAppId: 'cli_existing_owner',
    })).toEqual({ ok: false, error: 'permission_recovery_state_unavailable' });
    expect(automateOpenPlatform).not.toHaveBeenCalled();
    rmSync(dir, { recursive: true, force: true });
  });

  it('fails closed on a malformed durable recovery ledger', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-permission-recovery-store-corrupt-'));
    const botsJsonPath = join(dir, 'bots.json');
    const permissionRecoveryStorePath = join(dir, 'permission-recoveries.json');
    const workingDir = join(dir, 'space-agent');
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: 'cli_existing_owner',
      larkAppSecret: 'existing-secret',
      cliId: 'traex',
      defaultWorkingDir: workingDir,
      allowedUsers: ['owner@example.com'],
    }]));
    writeFileSync(permissionRecoveryStorePath, '{not-json', { mode: 0o600 });
    const automateOpenPlatform = vi.fn();
    const manager = new BotOnboardingManager({ botsJsonPath, permissionRecoveryStorePath, automateOpenPlatform });
    expect(manager.startPermissionRecovery({
      workingDir,
      predecessorJobId: 'bot_original',
      expectedAppId: 'cli_existing_owner',
    })).toEqual({ ok: false, error: 'permission_recovery_state_unavailable' });
    expect(automateOpenPlatform).not.toHaveBeenCalled();
    rmSync(dir, { recursive: true, force: true });
  });

  it('fails closed on an ambiguous durable recovery lineage', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-permission-recovery-lineage-'));
    const botsJsonPath = join(dir, 'bots.json');
    const permissionRecoveryStorePath = join(dir, 'permission-recoveries.json');
    const workingDir = join(dir, 'space-agent');
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: 'cli_existing_owner', larkAppSecret: 'existing-secret', cliId: 'traex',
      defaultWorkingDir: workingDir, allowedUsers: ['owner@example.com'],
    }]));
    const base = {
      status: 'failed', createdAt: 1, updatedAt: 1, appId: 'cli_existing_owner', brand: 'feishu',
      workingDir, recoveryOfJobId: 'bot_original', error: 'permission_recovery_failed',
    };
    writeFileSync(permissionRecoveryStorePath, JSON.stringify({ version: 1, jobs: [
      { ...base, id: 'botperm_first', recoveryAttempt: 1 },
      { ...base, id: 'botperm_second', recoveryAttempt: 2, previousRecoveryJobId: 'botperm_wrong' },
    ] }), { mode: 0o600 });
    const automateOpenPlatform = vi.fn();
    const manager = new BotOnboardingManager({ botsJsonPath, permissionRecoveryStorePath, automateOpenPlatform });
    expect(manager.startPermissionRecovery({
      workingDir, predecessorJobId: 'bot_original', expectedAppId: 'cli_existing_owner',
    })).toEqual({ ok: false, error: 'permission_recovery_state_unavailable' });
    expect(automateOpenPlatform).not.toHaveBeenCalled();
    rmSync(dir, { recursive: true, force: true });
  });

  it('fails closed on expected App drift and on a missing critical scope readback', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-permission-recovery-scope-'));
    const botsJsonPath = join(dir, 'bots.json');
    const workingDir = join(dir, 'space-agent');
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: 'cli_existing_owner',
      larkAppSecret: 'existing-secret',
      cliId: 'traex',
      defaultWorkingDir: workingDir,
      allowedUsers: ['owner@example.com'],
    }]));
    const automateOpenPlatform = vi.fn(async () => autoOk());
    const manager = new BotOnboardingManager({
      botsJsonPath,
      ...immediateCriticalScopePolling,
      automateOpenPlatform,
      verifyCriticalScopes: async () => ({
        ok: true,
        granted: [],
        missingCritical: [{ name: 'im:message', desc: '收发消息', critical: true }],
        missingOptional: [],
      }),
    });
    expect(manager.startPermissionRecovery({
      workingDir,
      predecessorJobId: 'bot_original',
      expectedAppId: 'cli_replaced',
    })).toEqual({ ok: false, error: 'permission_recovery_target_invalid' });
    expect(automateOpenPlatform).not.toHaveBeenCalled();

    const started = manager.startPermissionRecovery({
      workingDir,
      predecessorJobId: 'bot_original',
      expectedAppId: 'cli_existing_owner',
    });
    expect(started.ok).toBe(true);
    if (!started.ok) throw new Error(started.error);
    await started.job.done;
    expect(manager.get(started.job.id)).toMatchObject({
      status: 'failed',
      error: 'permission_recovery_failed',
      permission: { ok: false, reason: 'scope_mapping_failed' },
    });
    rmSync(dir, { recursive: true, force: true });
  });

  it('still adds the bot but falls back to manual steps when auto-permission fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-'));
    const manager = new BotOnboardingManager({
      botsJsonPath: join(dir, 'bots.json'),
      registerApp: async () => ({ ok: true, appId: 'cli_f', appSecret: 's', brand: 'feishu' }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async () => ({ ok: false, reason: 'missing_csrf', message: 'no csrf' }),
      scopeImportDir: dir,
      renderQrDataUrl: () => 'data:image/svg+xml;base64,qr',
    });

    const job = manager.start({ registrationMode: 'sdk' });
    await job.done;

    const status = manager.get(job.id);
    // 权限自动配置失败仍给出手动深链步骤; 无扫码人身份故 needs_owner（尚未落盘）。
    expect(status?.status).toBe('needs_owner');
    expect(status?.permission).toMatchObject({ ok: false, reason: 'missing_csrf' });
    expect(Array.isArray(status?.remainingSteps)).toBe(true);
    expect(status!.remainingSteps!.length).toBeGreaterThan(0);
    expect(status!.remainingSteps!.every(s => typeof s.url === 'string' && s.url.includes('cli_f'))).toBe(true);
    // 手动步骤让用户粘贴的权限清单此时已写出。
    expect(JSON.parse(readFileSync(join(dir, 'lark-scopes.json'), 'utf-8')).scopes.tenant.length).toBeGreaterThan(0);
    expect(existsSync(join(dir, 'bots.json'))).toBe(false);

    // 手动填 owner 后才落盘——权限手动步骤不影响 bot 最终被加入（带 owner）。
    batchGetIdMock.mockResolvedValueOnce({
      code: 0,
      data: { user_list: [{ email: 'admin@corp.com', user_id: 'ou_admin' }] },
    });
    expect((await manager.submitOwner(job.id, ['admin@corp.com'])).ok).toBe(true);
    const bots = JSON.parse(readFileSync(join(dir, 'bots.json'), 'utf-8'));
    expect(bots[0]).toMatchObject({ larkAppId: 'cli_f', cliId: 'claude-code', allowedUsers: ['admin@corp.com'] });

    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps a MOSA bot activation-pending until every critical scope is readable', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-critical-activation-'));
    userGetMock.mockResolvedValueOnce({
      code: 0,
      data: { user: { union_id: 'on_scanner', name: 'Scanner' } },
    });
    const completeRegisteredApp = vi.fn(async () => autoOk());
    const startBotLive = vi.fn(async () => ({ ok: true, message: 'exact bot online' }));
    let scopesReady = false;
    const manager = new BotOnboardingManager({
      botsJsonPath: join(dir, 'bots.json'),
      ...immediateCriticalScopePolling,
      completeRegisteredApp,
      registerApp: async () => ({
        ok: true,
        appId: 'cli_mosa_pending',
        appSecret: 's',
        brand: 'feishu',
        userOpenId: 'ou_scanner',
      }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async opts => {
        expect(opts.requireVerifiedEvents).toBe(true);
        expect(opts.forceQrLogin).toBe(true);
        await opts.onQrScanConfirmed?.({ confirmedAt: Date.now() });
        return autoOk();
      },
      verifyCriticalScopes: async () => scopesReady
        ? { ok: true, granted: [], missingCritical: [], missingOptional: [] }
        : {
            ok: true,
            granted: [],
            missingCritical: [
              { name: 'im:message', desc: '收发消息', critical: true },
              { name: 'im:message.group_msg', desc: '群消息', critical: true },
              { name: 'im:chat.members:read', desc: '群成员读取', critical: true },
              { name: 'im:chat.members:write_only', desc: '群成员写入', critical: true },
              { name: 'contact:user.base:readonly', desc: '用户基本信息', critical: true },
            ],
            missingOptional: [],
          },
      renderQrDataUrl: () => 'data:image/svg+xml;base64,qr',
      startBotLive,
    });

    const job = manager.start({
      registrationMode: 'sdk',
      cliId: 'traex',
      workingDir: dir,
      dirMode: 'fixed',
      requireCriticalScopesBeforeActivation: true,
    });
    await job.done;

    expect(completeRegisteredApp).not.toHaveBeenCalled();
    expect(startBotLive).not.toHaveBeenCalled();
    expect(manager.get(job.id)).toMatchObject({
      status: 'completed',
      activationPending: true,
      criticalScopeActivationRequired: true,
    });
    expect(JSON.parse(readFileSync(join(dir, 'bots.json'), 'utf8'))).toEqual([
      expect.objectContaining({
        larkAppId: 'cli_mosa_pending',
        activationPending: true,
      }),
    ]);
    scopesReady = true;
    await expect(manager.completeScopePropagation({
      jobId: job.id,
      workingDir: dir,
      expectedAppId: 'cli_mosa_pending',
    })).resolves.toEqual({ ok: true });
    expect(startBotLive).toHaveBeenCalledOnce();
    expect(manager.get(job.id)).toMatchObject({
      status: 'completed',
      activationPending: false,
      liveStarted: true,
    });
    expect(JSON.parse(readFileSync(join(dir, 'bots.json'), 'utf8'))).toEqual([
      expect.not.objectContaining({ activationPending: true }),
    ]);
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps a fresh MOSA bot activation-pending when scopes are ready but the second QR was never scanned', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-critical-initial-no-scan-'));
    userGetMock.mockResolvedValueOnce({
      code: 0,
      data: { user: { union_id: 'on_scanner', name: 'Scanner' } },
    });
    const startBotLive = vi.fn(async () => ({ ok: true, message: 'must not start' }));
    const manager = new BotOnboardingManager({
      botsJsonPath: join(dir, 'bots.json'),
      ...immediateCriticalScopePolling,
      registerApp: async () => ({
        ok: true,
        appId: 'cli_mosa_initial_no_scan',
        appSecret: 's',
        brand: 'feishu',
        userOpenId: 'ou_scanner',
      }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async () => autoOk(),
      verifyCriticalScopes: async () => ({
        ok: true,
        granted: [],
        missingCritical: [],
        missingOptional: [],
      }),
      startBotLive,
    });

    const job = manager.start({
      registrationMode: 'compat',
      cliId: 'traex',
      workingDir: dir,
      dirMode: 'fixed',
      requireCriticalScopesBeforeActivation: true,
    });
    await job.done;

    expect(startBotLive).not.toHaveBeenCalled();
    expect(manager.get(job.id)).toMatchObject({
      status: 'completed',
      activationPending: true,
      criticalScopeActivationRequired: true,
    });
    expect(manager.get(job.id)?.platformQrScanConfirmedAt).toBeUndefined();
    expect(JSON.parse(readFileSync(join(dir, 'bots.json'), 'utf8'))[0]).toMatchObject({
      larkAppId: 'cli_mosa_initial_no_scan',
      activationPending: true,
    });
    rmSync(dir, { recursive: true, force: true });
  });

  it('does not activate a fresh MOSA bot until critical scopes remain complete across consecutive readbacks', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-critical-stable-'));
    userGetMock.mockResolvedValueOnce({
      code: 0,
      data: { user: { union_id: 'on_scanner', name: 'Scanner' } },
    });
    const missingScope = {
      name: 'contact:user.base:readonly',
      desc: '用户基本信息',
      critical: true,
    };
    const readbacks = [
      { ok: true as const, granted: [], missingCritical: [], missingOptional: [] },
      { ok: true as const, granted: [], missingCritical: [missingScope], missingOptional: [] },
      { ok: true as const, granted: [], missingCritical: [], missingOptional: [] },
      { ok: true as const, granted: [], missingCritical: [], missingOptional: [] },
      { ok: true as const, granted: [], missingCritical: [], missingOptional: [] },
    ];
    const verifyCriticalScopes = vi.fn(async () => (
      readbacks.shift()
      ?? { ok: true as const, granted: [], missingCritical: [], missingOptional: [] }
    ));
    const startBotLive = vi.fn(async () => ({ ok: true, message: 'bot online' }));
    const manager = new BotOnboardingManager({
      botsJsonPath: join(dir, 'bots.json'),
      ...immediateCriticalScopePolling,
      criticalScopeMaxAttempts: 5,
      registerApp: async () => ({
        ok: true,
      appId: 'cli_mosa_stable',
        appSecret: 's',
        brand: 'feishu',
        userOpenId: 'ou_scanner',
      }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async opts => {
        await opts.onQrScanConfirmed?.({ confirmedAt: Date.now() });
        return autoOk();
      },
      verifyCriticalScopes,
      startBotLive,
    });

    const job = manager.start({
      registrationMode: 'compat',
      cliId: 'traex',
      workingDir: dir,
      dirMode: 'fixed',
      requireCriticalScopesBeforeActivation: true,
    });
    await job.done;

    expect(verifyCriticalScopes).not.toHaveBeenCalled();
    expect(startBotLive).not.toHaveBeenCalled();
    expect(manager.get(job.id)).toMatchObject({
      status: 'completed',
      activationPending: true,
      criticalScopeActivationRequired: true,
      permission: {
        ok: true,
        eventMode: 4,
        verifiedEventCount: 7,
      },
    });
    await expect(manager.completeScopePropagation({
      jobId: job.id,
      workingDir: dir,
      expectedAppId: 'cli_mosa_stable',
    })).resolves.toEqual({ ok: true });
    expect(verifyCriticalScopes).toHaveBeenCalledTimes(5);
    expect(startBotLive).toHaveBeenCalledOnce();
    expect(manager.get(job.id)).toMatchObject({
      status: 'completed',
      criticalScopeActivationRequired: true,
      liveStarted: true,
      permission: {
        ok: true,
        eventMode: 4,
        verifiedEventCount: 7,
      },
    });
    expect(manager.get(job.id)).not.toMatchObject({ activationPending: true });
    expect(JSON.parse(readFileSync(join(dir, 'bots.json'), 'utf8'))).toEqual([
      expect.not.objectContaining({ activationPending: true }),
    ]);
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps a fresh MOSA bot activation-pending when managed automation lacks the exact event/version ack', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-managed-ack-missing-'));
    userGetMock.mockResolvedValueOnce({
      code: 0,
      data: { user: { union_id: 'on_scanner', name: 'Scanner' } },
    });
    const startBotLive = vi.fn(async () => ({ ok: true, message: 'bot online' }));
    const manager = new BotOnboardingManager({
      botsJsonPath: join(dir, 'bots.json'),
      ...immediateCriticalScopePolling,
      registerApp: async () => ({
        ok: true,
        appId: 'cli_mosa_ack_missing',
        appSecret: 's',
        brand: 'feishu',
        userOpenId: 'ou_scanner',
      }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async opts => {
        expect(opts.requireVerifiedEvents).toBe(true);
        await opts.onQrScanConfirmed?.({ confirmedAt: Date.now() });
        return {
          ...autoOk(),
          eventMode: undefined,
          verifiedEventCount: undefined,
          versionId: undefined,
        };
      },
      verifyCriticalScopes: async () => ({
        ok: true,
        granted: [],
        missingCritical: [{ name: 'im:message', type: 'tenant' }],
        missingOptional: [],
      }),
      startBotLive,
    });

    const job = manager.start({
      registrationMode: 'compat',
      cliId: 'traex',
      workingDir: dir,
      requireCriticalScopesBeforeActivation: true,
    });
    await job.done;

    expect(startBotLive).not.toHaveBeenCalled();
    expect(manager.get(job.id)).toMatchObject({
      status: 'completed',
      activationPending: true,
      criticalScopeActivationRequired: true,
      permission: {
        ok: true,
      },
    });
    expect(JSON.parse(readFileSync(join(dir, 'bots.json'), 'utf8'))).toEqual([
      expect.objectContaining({ activationPending: true }),
    ]);
    rmSync(dir, { recursive: true, force: true });
  });

  it('activates an exact pending MOSA bot only after permission recovery reads every critical scope', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-critical-recovery-'));
    const botsJsonPath = join(dir, 'bots.json');
    const workingDir = join(dir, 'space-agent');
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: 'cli_pending_recovery',
      larkAppSecret: 'existing-secret',
      cliId: 'traex',
      defaultWorkingDir: workingDir,
      allowedUsers: ['owner@example.com'],
      activationPending: true,
    }]));
    const startBotLive = vi.fn(async () => ({ ok: true, message: 'bot online' }));
    const verifyCriticalScopes = vi.fn(async () => ({
      ok: true as const,
      granted: [],
      missingCritical: [],
      missingOptional: [],
    }));
    const manager = new BotOnboardingManager({
      botsJsonPath,
      ...immediateCriticalScopePolling,
      automateOpenPlatform: async opts => {
        await opts.onQrScanConfirmed?.({ confirmedAt: Date.now() });
        return autoOk();
      },
      verifyCriticalScopes,
      stopBotLive: async () => ({ ok: true, message: 'not running yet' }),
      startBotLive,
    });

    const started = manager.startPermissionRecovery({
      workingDir,
      predecessorJobId: 'bot_original',
      expectedAppId: 'cli_pending_recovery',
      requireCriticalScopesBeforeActivation: true,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) throw new Error(started.error);
    await started.job.done;

    expect(startBotLive).toHaveBeenCalledOnce();
    expect(verifyCriticalScopes).toHaveBeenCalledTimes(3);
    expect(startBotLive).toHaveBeenCalledWith('cli_pending_recovery');
    expect(manager.get(started.job.id)).toMatchObject({
      status: 'completed',
      criticalScopeActivationRequired: true,
      liveStarted: true,
    });
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))).toEqual([
      expect.not.objectContaining({ activationPending: true }),
    ]);
    rmSync(dir, { recursive: true, force: true });
  });

  it('lets botmux finish exact scope propagation and live-start without another owner QR', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-critical-propagation-'));
    const botsJsonPath = join(dir, 'bots.json');
    const workingDir = join(dir, 'space-agent');
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: 'cli_pending_propagation',
      larkAppSecret: 'existing-secret',
      cliId: 'traex',
      defaultWorkingDir: workingDir,
      allowedUsers: ['owner@example.com'],
      activationPending: true,
    }]));
    let scopesReady = false;
    const startBotLive = vi.fn(async () => ({ ok: true, message: 'exact bot online' }));
    const automateOpenPlatform = vi.fn(async opts => {
      await opts.onQrScanConfirmed?.({ confirmedAt: Date.now() });
      return autoOk();
    });
    const manager = new BotOnboardingManager({
      botsJsonPath,
      ...immediateCriticalScopePolling,
      criticalScopeMaxAttempts: 3,
      automateOpenPlatform,
      verifyCriticalScopes: async () => scopesReady
        ? { ok: true, granted: [], missingCritical: [], missingOptional: [] }
        : {
            ok: true,
            granted: [],
            missingCritical: [{ name: 'im:message', type: 'tenant' }],
            missingOptional: [],
          },
      stopBotLive: async () => ({ ok: true, message: 'exact bot stopped' }),
      startBotLive,
    });

    const started = manager.startPermissionRecovery({
      workingDir,
      predecessorJobId: 'bot_original',
      expectedAppId: 'cli_pending_propagation',
      requireCriticalScopesBeforeActivation: true,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) throw new Error(started.error);
    await started.job.done;

    expect(manager.get(started.job.id)).toMatchObject({
      status: 'failed',
      error: 'permission_recovery_failed',
      activationPending: true,
      permission: {
        ok: false,
        reason: 'scope_mapping_failed',
        eventMode: 4,
        verifiedEventCount: 7,
        versionId: 'v1',
      },
    });
    expect(startBotLive).not.toHaveBeenCalled();

    scopesReady = true;
    const completed = await manager.completeScopePropagation({
      jobId: started.job.id,
      workingDir,
      expectedAppId: 'cli_pending_propagation',
    });

    expect(completed).toEqual({ ok: true });
    expect(automateOpenPlatform).toHaveBeenCalledOnce();
    expect(startBotLive).toHaveBeenCalledOnce();
    expect(startBotLive).toHaveBeenCalledWith('cli_pending_propagation');
    expect(manager.get(started.job.id)).toMatchObject({
      status: 'completed',
      activationPending: false,
      liveStarted: true,
      permission: {
        ok: true,
        eventMode: 4,
        verifiedEventCount: 7,
        versionId: 'v1',
      },
    });
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))).toEqual([
      expect.not.objectContaining({ activationPending: true }),
    ]);

    await expect(manager.completeScopePropagation({
      jobId: started.job.id,
      workingDir,
      expectedAppId: 'cli_other',
    })).resolves.toEqual({
      ok: false,
      error: 'permission_recovery_target_invalid',
    });
    expect(startBotLive).toHaveBeenCalledOnce();
    rmSync(dir, { recursive: true, force: true });
  });

  it('restores the exact managed ACK and completes propagation after a dashboard restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-propagation-restart-'));
    const botsJsonPath = join(dir, 'bots.json');
    const permissionRecoveryStorePath = join(dir, 'permission-recoveries.json');
    const workingDir = join(dir, 'space-agent');
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: 'cli_propagation_restart',
      larkAppSecret: 'existing-secret',
      cliId: 'traex',
      defaultWorkingDir: workingDir,
      allowedUsers: ['owner@example.com'],
      activationPending: true,
    }]));
    const firstManager = new BotOnboardingManager({
      botsJsonPath,
      permissionRecoveryStorePath,
      ...immediateCriticalScopePolling,
      criticalScopeMaxAttempts: 3,
      automateOpenPlatform: async opts => {
        await opts.onQrScanConfirmed?.({ confirmedAt: Date.now() });
        return autoOk();
      },
      verifyCriticalScopes: async () => ({
        ok: true,
        granted: [],
        missingCritical: [{ name: 'im:message', type: 'tenant' }],
        missingOptional: [],
      }),
      stopBotLive: async () => ({ ok: true, message: 'stopped' }),
    });
    const started = firstManager.startPermissionRecovery({
      workingDir,
      predecessorJobId: 'bot_original',
      expectedAppId: 'cli_propagation_restart',
      requireCriticalScopesBeforeActivation: true,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) throw new Error(started.error);
    await started.job.done;

    const startBotLive = vi.fn(async () => ({ ok: true, message: 'online after restart' }));
    const secondManager = new BotOnboardingManager({
      botsJsonPath,
      permissionRecoveryStorePath,
      ...immediateCriticalScopePolling,
      automateOpenPlatform: vi.fn(),
      verifyCriticalScopes: async () => ({
        ok: true,
        granted: [],
        missingCritical: [],
        missingOptional: [],
      }),
      startBotLive,
    });
    expect(secondManager.get(started.job.id)).toMatchObject({
      status: 'failed',
      activationPending: true,
      permission: {
        ok: false,
        reason: 'scope_mapping_failed',
        eventMode: 4,
        verifiedEventCount: 7,
        versionId: 'v1',
      },
    });

    await expect(secondManager.completeScopePropagation({
      jobId: started.job.id,
      workingDir,
      expectedAppId: 'cli_propagation_restart',
    })).resolves.toEqual({ ok: true });
    expect(startBotLive).toHaveBeenCalledOnce();

    const thirdManager = new BotOnboardingManager({
      botsJsonPath,
      permissionRecoveryStorePath,
      startBotLive: vi.fn(async () => ({ ok: false, message: 'must not restart' })),
    });
    await expect(thirdManager.completeScopePropagation({
      jobId: started.job.id,
      workingDir,
      expectedAppId: 'cli_propagation_restart',
    })).resolves.toEqual({ ok: true });
    expect(thirdManager.get(started.job.id)).toMatchObject({
      status: 'completed',
      liveStarted: true,
      activationPending: false,
      permission: {
        ok: true,
        eventMode: 4,
        verifiedEventCount: 7,
        versionId: 'v1',
      },
    });
    rmSync(dir, { recursive: true, force: true });
  });

  it('restores an initial managed activation tail after restart without another App or QR', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-initial-propagation-restart-'));
    const botsJsonPath = join(dir, 'bots.json');
    const permissionRecoveryStorePath = join(dir, 'permission-recoveries.json');
    const workingDir = join(dir, 'space-agent');
    userGetMock.mockResolvedValueOnce({
      code: 0,
      data: { user: { union_id: 'on_initial_owner', name: 'Initial owner' } },
    });
    const firstManager = new BotOnboardingManager({
      botsJsonPath,
      permissionRecoveryStorePath,
      ...immediateCriticalScopePolling,
      criticalScopeMaxAttempts: 1,
      registerApp: async () => ({
        ok: true,
        appId: 'cli_initial_propagation_restart',
        appSecret: 'initial-secret',
        brand: 'feishu',
        userOpenId: 'ou_initial_owner',
      }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async opts => {
        await opts.onQrScanConfirmed?.({ confirmedAt: Date.now() });
        return autoOk();
      },
      verifyCriticalScopes: async () => ({
        ok: true,
        granted: [],
        missingCritical: [],
        missingOptional: [],
      }),
    });
    const initial = firstManager.start({
      registrationMode: 'compat',
      cliId: 'traex',
      workingDir,
      dirMode: 'fixed',
      requireCriticalScopesBeforeActivation: true,
    });
    await initial.done;
    expect(firstManager.get(initial.id)).toMatchObject({
      status: 'completed',
      activationPending: true,
      platformQrScanConfirmedAt: expect.any(Number),
      permission: {
        ok: true,
        eventMode: 4,
        verifiedEventCount: 7,
        versionId: 'v1',
      },
    });

    const createApp = vi.fn();
    const automateOpenPlatform = vi.fn();
    const startBotLive = vi.fn(async () => ({ ok: true, message: 'initial bot online' }));
    const restartedManager = new BotOnboardingManager({
      botsJsonPath,
      permissionRecoveryStorePath,
      ...immediateCriticalScopePolling,
      createApp,
      automateOpenPlatform,
      verifyCriticalScopes: async () => ({
        ok: true,
        granted: [],
        missingCritical: [],
        missingOptional: [],
      }),
      startBotLive,
    });
    expect(restartedManager.get(initial.id)).toMatchObject({
      status: 'completed',
      activationPending: true,
      appId: 'cli_initial_propagation_restart',
      workingDir,
      platformQrScanConfirmedAt: expect.any(Number),
      permission: {
        ok: true,
        eventMode: 4,
        verifiedEventCount: 7,
        versionId: 'v1',
      },
    });
    await expect(restartedManager.completeScopePropagation({
      jobId: initial.id,
      workingDir,
      expectedAppId: 'cli_initial_propagation_restart',
    })).resolves.toEqual({ ok: true });
    expect(createApp).not.toHaveBeenCalled();
    expect(automateOpenPlatform).not.toHaveBeenCalled();
    expect(startBotLive).toHaveBeenCalledOnce();
    rmSync(dir, { recursive: true, force: true });
  });

  it('refuses initial activation when its managed ACK ledger cannot be persisted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-initial-ledger-failure-'));
    const botsJsonPath = join(dir, 'bots.json');
    const workingDir = join(dir, 'space-agent');
    userGetMock.mockResolvedValueOnce({
      code: 0,
      data: { user: { union_id: 'on_ledger_owner', name: 'Ledger owner' } },
    });
    const startBotLive = vi.fn(async () => ({ ok: true, message: 'must not start' }));
    const manager = new BotOnboardingManager({
      botsJsonPath,
      permissionRecoveryStorePath: join(dir, 'missing-parent', 'managed-ledger.json'),
      criticalScopeStableReads: 1,
      criticalScopeMaxAttempts: 1,
      criticalScopePollIntervalMs: 0,
      registerApp: async () => ({
        ok: true,
        appId: 'cli_initial_ledger_failure',
        appSecret: 'initial-secret',
        brand: 'feishu',
        userOpenId: 'ou_ledger_owner',
      }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async opts => {
        await opts.onQrScanConfirmed?.({ confirmedAt: Date.now() });
        return autoOk();
      },
      verifyCriticalScopes: async () => ({
        ok: true,
        granted: [],
        missingCritical: [],
        missingOptional: [],
      }),
      startBotLive,
    });
    const initial = manager.start({
      registrationMode: 'compat',
      cliId: 'traex',
      workingDir,
      dirMode: 'fixed',
      requireCriticalScopesBeforeActivation: true,
    });
    await initial.done;

    await expect(manager.completeScopePropagation({
      jobId: initial.id,
      workingDir,
      expectedAppId: 'cli_initial_ledger_failure',
    })).resolves.toEqual({
      ok: false,
      error: 'permission_recovery_state_unavailable',
    });
    expect(startBotLive).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0]).toMatchObject({
      larkAppId: 'cli_initial_ledger_failure',
      activationPending: true,
    });
    rmSync(dir, { recursive: true, force: true });
  });

  it('singleflights overlapping scope completion retries and starts the exact bot once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-propagation-singleflight-'));
    const botsJsonPath = join(dir, 'bots.json');
    const workingDir = join(dir, 'space-agent');
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: 'cli_propagation_singleflight',
      larkAppSecret: 'existing-secret',
      cliId: 'traex',
      defaultWorkingDir: workingDir,
      allowedUsers: ['owner@example.com'],
      activationPending: true,
    }]));
    let scopesReady = false;
    const readbackStarted = deferred<void>();
    const releaseReadback = deferred<void>();
    const startBotLive = vi.fn(async () => ({ ok: true, message: 'single exact start' }));
    const manager = new BotOnboardingManager({
      botsJsonPath,
      criticalScopeStableReads: 1,
      criticalScopeMaxAttempts: 1,
      criticalScopePollIntervalMs: 0,
      automateOpenPlatform: async opts => {
        await opts.onQrScanConfirmed?.({ confirmedAt: Date.now() });
        return autoOk();
      },
      verifyCriticalScopes: async () => {
        if (scopesReady) {
          readbackStarted.resolve();
          await releaseReadback.promise;
          return { ok: true, granted: [], missingCritical: [], missingOptional: [] };
        }
        return {
          ok: true,
          granted: [],
          missingCritical: [{ name: 'im:message', type: 'tenant' }],
          missingOptional: [],
        };
      },
      stopBotLive: async () => ({ ok: true, message: 'stopped' }),
      startBotLive,
    });
    const started = manager.startPermissionRecovery({
      workingDir,
      predecessorJobId: 'bot_original',
      expectedAppId: 'cli_propagation_singleflight',
      requireCriticalScopesBeforeActivation: true,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) throw new Error(started.error);
    await started.job.done;

    scopesReady = true;
    const first = manager.completeScopePropagation({
      jobId: started.job.id,
      workingDir,
      expectedAppId: 'cli_propagation_singleflight',
    });
    await readbackStarted.promise;
    const second = manager.completeScopePropagation({
      jobId: started.job.id,
      workingDir,
      expectedAppId: 'cli_propagation_singleflight',
    });
    releaseReadback.resolve();

    await expect(Promise.all([first, second])).resolves.toEqual([
      { ok: true },
      { ok: true },
    ]);
    expect(startBotLive).toHaveBeenCalledOnce();
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0]).not.toHaveProperty('activationPending');
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps an exact pending MOSA bot inactive when scopes are ready but the second QR scan was not confirmed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-critical-recovery-no-scan-'));
    const botsJsonPath = join(dir, 'bots.json');
    const workingDir = join(dir, 'space-agent');
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: 'cli_pending_no_scan',
      larkAppSecret: 'existing-secret',
      cliId: 'traex',
      defaultWorkingDir: workingDir,
      allowedUsers: ['owner@example.com'],
      activationPending: true,
    }]));
    const startBotLive = vi.fn(async () => ({ ok: true, message: 'must not start' }));
    const manager = new BotOnboardingManager({
      botsJsonPath,
      ...immediateCriticalScopePolling,
      automateOpenPlatform: async () => autoOk(),
      verifyCriticalScopes: async () => ({
        ok: true,
        granted: [],
        missingCritical: [],
        missingOptional: [],
      }),
      stopBotLive: async () => ({ ok: true, message: 'not running yet' }),
      startBotLive,
    });

    const started = manager.startPermissionRecovery({
      workingDir,
      predecessorJobId: 'bot_original',
      expectedAppId: 'cli_pending_no_scan',
      requireCriticalScopesBeforeActivation: true,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) throw new Error(started.error);
    await started.job.done;

    expect(startBotLive).not.toHaveBeenCalled();
    expect(manager.get(started.job.id)).toMatchObject({
      status: 'failed',
      activationPending: true,
      criticalScopeActivationRequired: true,
      error: 'permission_recovery_failed',
      message: expect.stringContaining('platform_qr_scan_not_confirmed'),
    });
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))).toEqual([
      expect.objectContaining({
        larkAppId: 'cli_pending_no_scan',
        activationPending: true,
      }),
    ]);
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps the exact MOSA bot activation-pending when the single-bot live start is not acknowledged', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-critical-start-failed-'));
    const botsJsonPath = join(dir, 'bots.json');
    const workingDir = join(dir, 'space-agent');
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: 'cli_pending_start_failed',
      larkAppSecret: 'existing-secret',
      cliId: 'traex',
      defaultWorkingDir: workingDir,
      allowedUsers: ['owner@example.com'],
      activationPending: true,
    }]));
    const stopBotLive = vi.fn(async () => ({ ok: true, message: 'stopped' }));
    const manager = new BotOnboardingManager({
      botsJsonPath,
      ...immediateCriticalScopePolling,
      automateOpenPlatform: async opts => {
        await opts.onQrScanConfirmed?.({ confirmedAt: Date.now() });
        return autoOk();
      },
      verifyCriticalScopes: async () => ({
        ok: true,
        granted: [],
        missingCritical: [],
        missingOptional: [],
      }),
      stopBotLive,
      startBotLive: async () => ({ ok: false, message: 'pm2 unavailable' }),
    });

    const started = manager.startPermissionRecovery({
      workingDir,
      predecessorJobId: 'bot_original',
      expectedAppId: 'cli_pending_start_failed',
      requireCriticalScopesBeforeActivation: true,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) throw new Error(started.error);
    await started.job.done;

    // The initial recovery stop and the post-start readback stop are both
    // required. A timed-out `start-bot` cannot be treated as proof of absence.
    expect(stopBotLive).toHaveBeenCalledTimes(2);
    expect(stopBotLive).toHaveBeenLastCalledWith('cli_pending_start_failed');
    expect(manager.get(started.job.id)).toMatchObject({
      status: 'failed',
      activationPending: true,
      liveStarted: false,
      error: 'permission_recovery_failed',
    });
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))).toEqual([
      expect.objectContaining({
        larkAppId: 'cli_pending_start_failed',
        activationPending: true,
      }),
    ]);
    rmSync(dir, { recursive: true, force: true });
  });

  it('reconciles a crashed deactivating recovery by stopping the exact App before any new QR', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-deactivation-restart-'));
    const botsJsonPath = join(dir, 'bots.json');
    const permissionRecoveryStorePath = join(dir, 'permission-recoveries.json');
    const workingDir = join(dir, 'space-agent');
    const jobId = 'botperm_deactivating_recovery';
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: 'cli_deactivating_recovery',
      larkAppSecret: 'existing-secret',
      cliId: 'traex',
      defaultWorkingDir: workingDir,
      allowedUsers: ['owner@example.com'],
      activationPending: true,
      activationDeactivating: {
        appId: 'cli_deactivating_recovery',
        jobId,
      },
    }]));
    writeFileSync(permissionRecoveryStorePath, JSON.stringify({
      version: 1,
      jobs: [{
        id: jobId,
        status: 'waiting_for_platform_scan',
        createdAt: 1,
        updatedAt: 1,
        appId: 'cli_deactivating_recovery',
        brand: 'feishu',
        workingDir,
        recoveryOfJobId: 'bot_original',
        recoveryAttempt: 1,
        criticalScopeActivationRequired: true,
        activationPending: true,
        activationDeactivating: true,
      }],
    }));
    const stopBotLive = vi.fn(async () => ({ ok: true, message: 'exact daemon stopped' }));
    const automateOpenPlatform = vi.fn(async () => autoOk());

    new BotOnboardingManager({
      botsJsonPath,
      permissionRecoveryStorePath,
      stopBotLive,
      automateOpenPlatform,
    });
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(stopBotLive).toHaveBeenCalledOnce();
    expect(stopBotLive).toHaveBeenCalledWith('cli_deactivating_recovery');
    expect(automateOpenPlatform).not.toHaveBeenCalled();
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0]).toEqual(
      expect.objectContaining({
        larkAppId: 'cli_deactivating_recovery',
        activationPending: true,
      }),
    );
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0]).not.toHaveProperty('activationDeactivating');
    rmSync(dir, { recursive: true, force: true });
  });

  it('does not permit a new recovery while a crashed deactivation stop is unacknowledged', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-deactivation-ack-fence-'));
    const botsJsonPath = join(dir, 'bots.json');
    const permissionRecoveryStorePath = join(dir, 'permission-recoveries.json');
    const workingDir = join(dir, 'space-agent');
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: 'cli_deactivation_ack_fence',
      larkAppSecret: 'existing-secret',
      cliId: 'traex',
      defaultWorkingDir: workingDir,
      allowedUsers: ['owner@example.com'],
    }]));
    const firstStop = deferred<{ ok: boolean; message?: string }>();
    const firstAutomation = vi.fn(async () => autoOk());
    const firstManager = new BotOnboardingManager({
      botsJsonPath,
      permissionRecoveryStorePath,
      ...immediateCriticalScopePolling,
      stopBotLive: () => firstStop.promise,
      automateOpenPlatform: firstAutomation,
    });
    const first = firstManager.startPermissionRecovery({
      workingDir,
      predecessorJobId: 'bot_original',
      expectedAppId: 'cli_deactivation_ack_fence',
      requireCriticalScopesBeforeActivation: true,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error(first.error);
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0]).toMatchObject({
      activationPending: true,
      activationDeactivating: {
        appId: 'cli_deactivation_ack_fence',
        jobId: first.job.id,
      },
    });
    expect(firstAutomation).not.toHaveBeenCalled();

    const restartStop = deferred<{ ok: boolean; message?: string }>();
    const restartAutomation = vi.fn(async () => autoOk());
    const restartedManager = new BotOnboardingManager({
      botsJsonPath,
      permissionRecoveryStorePath,
      stopBotLive: () => restartStop.promise,
      automateOpenPlatform: restartAutomation,
    });
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(restartedManager.startPermissionRecovery({
      workingDir,
      predecessorJobId: 'bot_original',
      expectedAppId: 'cli_deactivation_ack_fence',
      requireCriticalScopesBeforeActivation: true,
    })).toEqual({ ok: false, error: 'permission_recovery_state_unavailable' });
    expect(restartAutomation).not.toHaveBeenCalled();

    restartStop.resolve({ ok: true, message: 'exact daemon stopped after restart' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0]).toEqual(
      expect.objectContaining({
        larkAppId: 'cli_deactivation_ack_fence',
        activationPending: true,
      }),
    );
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0]).not.toHaveProperty('activationDeactivating');

    firstStop.resolve({ ok: true, message: 'late first stop ACK' });
    await first.job.done;
    rmSync(dir, { recursive: true, force: true });
  });

  it('fails closed on a persisted activation commit by stopping and restoring pending after restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-commit-restart-'));
    const botsJsonPath = join(dir, 'bots.json');
    const permissionRecoveryStorePath = join(dir, 'permission-recoveries.json');
    const workingDir = join(dir, 'space-agent');
    const jobId = 'botperm_activation_commit';
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: 'cli_activation_commit',
      larkAppSecret: 'existing-secret',
      cliId: 'traex',
      defaultWorkingDir: workingDir,
      allowedUsers: ['owner@example.com'],
      activationCommitted: {
        appId: 'cli_activation_commit',
        jobId,
      },
    }]));
    writeFileSync(permissionRecoveryStorePath, JSON.stringify({
      version: 1,
      jobs: [{
        id: jobId,
        status: 'completed',
        createdAt: 1,
        updatedAt: 1,
        appId: 'cli_activation_commit',
        brand: 'feishu',
        workingDir,
        recoveryOfJobId: 'bot_original',
        recoveryAttempt: 1,
        criticalScopeActivationRequired: true,
        activationPending: true,
        activationCommitting: true,
        platformQrScanConfirmedAt: 1,
        managedActivationState: 'activation_committing',
        managedActivationAck: {
          eventMode: 4,
          verifiedEventCount: 7,
          versionId: 'v1',
        },
      }],
    }));
    const stopBotLive = vi.fn(async () => ({ ok: true, message: 'exact daemon stopped' }));
    const manager = new BotOnboardingManager({
      botsJsonPath,
      permissionRecoveryStorePath,
      stopBotLive,
    });
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(stopBotLive).toHaveBeenCalledOnce();
    expect(stopBotLive).toHaveBeenCalledWith('cli_activation_commit');
    expect(manager.get(jobId)).toMatchObject({
      status: 'completed',
      activationPending: true,
      activationCommitting: false,
      liveStarted: false,
    });
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0]).toMatchObject({
      larkAppId: 'cli_activation_commit',
      activationPending: true,
    });
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0]).not.toHaveProperty('activationCommitted');
    rmSync(dir, { recursive: true, force: true });
  });

  it('reconciles a crashed activating marker by stopping the exact App before restoring pending', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-activation-restart-'));
    const botsJsonPath = join(dir, 'bots.json');
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: 'cli_interrupted_activation',
      larkAppSecret: 'existing-secret',
      cliId: 'traex',
      defaultWorkingDir: join(dir, 'space-agent'),
      allowedUsers: ['owner@example.com'],
      activationStarting: {
        appId: 'cli_interrupted_activation',
        jobId: 'bot_interrupted_activation',
      },
    }]));
    const stopBotLive = vi.fn(async () => ({ ok: true, message: 'exact daemon stopped' }));

    new BotOnboardingManager({
      botsJsonPath,
      stopBotLive,
    });
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(stopBotLive).toHaveBeenCalledOnce();
    expect(stopBotLive).toHaveBeenCalledWith('cli_interrupted_activation');
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))).toEqual([
      expect.objectContaining({
        larkAppId: 'cli_interrupted_activation',
        activationPending: true,
      }),
    ]);
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0]).not.toHaveProperty('activationStarting');
    rmSync(dir, { recursive: true, force: true });
  });

  it('routes startup activation recovery through the durable bots mutation in primary mode', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-primary-startup-recovery-'));
    const botsJsonPath = join(dir, 'bots.json');
    const durableCalls: string[] = [];
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: 'cli_primary_recovery',
      larkAppSecret: 'existing-secret',
      cliId: 'traex',
      defaultWorkingDir: join(dir, 'space-agent'),
      allowedUsers: ['owner@example.com'],
      activationStarting: {
        appId: 'cli_primary_recovery',
        jobId: 'bot_primary_recovery',
      },
    }]));

    new BotOnboardingManager({
      botsJsonPath,
      runBotsMutation: installPrimaryBotsMutation(botsJsonPath, durableCalls),
      stopBotLive: async () => ({ ok: true, message: 'stopped' }),
    });
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(durableCalls).toEqual([botsJsonPath]);
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0]).toMatchObject({
      larkAppId: 'cli_primary_recovery',
      activationPending: true,
    });
    rmSync(dir, { recursive: true, force: true });
  });

  it('finishes the private activation ledger when the durable marker was already cleared before restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-commit-cleared-restart-'));
    const botsJsonPath = join(dir, 'bots.json');
    const permissionRecoveryStorePath = join(dir, 'permission-recoveries.json');
    const workingDir = join(dir, 'space-agent');
    const jobId = 'botperm_commit_already_cleared';
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: 'cli_commit_already_cleared',
      larkAppSecret: 'existing-secret',
      cliId: 'traex',
      defaultWorkingDir: workingDir,
      allowedUsers: ['owner@example.com'],
    }]));
    writeFileSync(permissionRecoveryStorePath, JSON.stringify({
      version: 1,
      jobs: [{
        id: jobId,
        status: 'completed',
        createdAt: 1,
        updatedAt: 1,
        appId: 'cli_commit_already_cleared',
        brand: 'feishu',
        workingDir,
        recoveryOfJobId: 'bot_original',
        recoveryAttempt: 1,
        criticalScopeActivationRequired: true,
        activationPending: true,
        activationCommitting: true,
        platformQrScanConfirmedAt: 1,
        managedActivationState: 'activation_committing',
        managedActivationAck: {
          eventMode: 4,
          verifiedEventCount: 7,
          versionId: 'v1',
        },
      }],
    }));
    const stopBotLive = vi.fn(async () => ({ ok: false, message: 'must not stop' }));
    const manager = new BotOnboardingManager({
      botsJsonPath,
      permissionRecoveryStorePath,
      stopBotLive,
    });
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(stopBotLive).not.toHaveBeenCalled();
    expect(manager.get(jobId)).toMatchObject({
      status: 'completed',
      activationPending: false,
      activationCommitting: false,
      liveStarted: true,
    });
    rmSync(dir, { recursive: true, force: true });
  });

  it('fails closed when the exact pending MOSA bot binding drifts during permission recovery', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-critical-target-drift-'));
    const botsJsonPath = join(dir, 'bots.json');
    const workingDir = join(dir, 'space-agent');
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: 'cli_pending_target_drift',
      larkAppSecret: 'existing-secret',
      cliId: 'traex',
      defaultWorkingDir: workingDir,
      allowedUsers: ['owner@example.com'],
      activationPending: true,
    }]));
    const startBotLive = vi.fn(async () => ({ ok: true, message: 'must not start' }));
    const manager = new BotOnboardingManager({
      botsJsonPath,
      ...immediateCriticalScopePolling,
      automateOpenPlatform: async opts => {
        await opts.onQrScanConfirmed?.({ confirmedAt: Date.now() });
        writeFileSync(botsJsonPath, JSON.stringify([{
          larkAppId: 'cli_replaced_target',
          larkAppSecret: 'different-secret',
          cliId: 'traex',
          defaultWorkingDir: workingDir,
          allowedUsers: ['owner@example.com'],
          activationPending: true,
        }]));
        return autoOk();
      },
      verifyCriticalScopes: async () => ({
        ok: true,
        granted: [],
        missingCritical: [],
        missingOptional: [],
      }),
      stopBotLive: async () => ({ ok: true, message: 'stopped' }),
      startBotLive,
    });

    const started = manager.startPermissionRecovery({
      workingDir,
      predecessorJobId: 'bot_original',
      expectedAppId: 'cli_pending_target_drift',
      requireCriticalScopesBeforeActivation: true,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) throw new Error(started.error);
    await started.job.done;

    expect(startBotLive).not.toHaveBeenCalled();
    expect(manager.get(started.job.id)).toMatchObject({
      status: 'failed',
      error: 'permission_recovery_failed',
    });
    rmSync(dir, { recursive: true, force: true });
  });

  it('fails before owner QR when the exact MOSA bot cannot be stopped for managed recovery', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-critical-stop-failed-'));
    const botsJsonPath = join(dir, 'bots.json');
    const workingDir = join(dir, 'space-agent');
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: 'cli_stop_failed',
      larkAppSecret: 'existing-secret',
      cliId: 'traex',
      defaultWorkingDir: workingDir,
      allowedUsers: ['owner@example.com'],
    }]));
    const automateOpenPlatform = vi.fn(async () => autoOk());
    const manager = new BotOnboardingManager({
      botsJsonPath,
      ...immediateCriticalScopePolling,
      automateOpenPlatform,
      stopBotLive: async () => ({ ok: false, message: 'pm2 stop rejected' }),
      verifyCriticalScopes: async () => ({
        ok: true,
        granted: [],
        missingCritical: [],
        missingOptional: [],
      }),
      startBotLive: async () => ({ ok: true, message: 'must not start' }),
    });

    const started = manager.startPermissionRecovery({
      workingDir,
      predecessorJobId: 'bot_original',
      expectedAppId: 'cli_stop_failed',
      requireCriticalScopesBeforeActivation: true,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) throw new Error(started.error);
    await started.job.done;

    expect(automateOpenPlatform).not.toHaveBeenCalled();
    expect(manager.get(started.job.id)).toMatchObject({
      status: 'failed',
      criticalScopeActivationRequired: true,
      activationPending: true,
      liveStopped: false,
      error: 'permission_recovery_failed',
    });
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0]).toMatchObject({
      larkAppId: 'cli_stop_failed',
      activationPending: true,
    });
    rmSync(dir, { recursive: true, force: true });
  });

  it('auto-owner completion calls startBotLive and records liveStarted on the snapshot', async () => {
    // 免重启：落盘后自动拉起新 bot 的 daemon，把结果记进快照供前端展示。
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-'));
    userGetMock.mockResolvedValueOnce({
      code: 0,
      data: { user: { union_id: 'on_scanner', name: 'Scanner' } },
    });
    const startBotLive = vi.fn(async () => ({ ok: true, message: 'botmux-1 已上线' }));
    const manager = new BotOnboardingManager({
      botsJsonPath: join(dir, 'bots.json'),
      registerApp: async () => ({ ok: true, appId: 'cli_live', appSecret: 's', brand: 'feishu', userOpenId: 'ou_scanner' }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async () => autoOk(),
      renderQrDataUrl: () => 'data:image/svg+xml;base64,qr',
      startBotLive,
    });

    const job = manager.start({ registrationMode: 'sdk' });
    await job.done;

    const status = manager.get(job.id);
    expect(status?.status).toBe('completed');
    // 落盘后才拉起（此刻 bots.json 已有该 bot）。
    expect(startBotLive).toHaveBeenCalledWith('cli_live');
    expect(status?.liveStarted).toBe(true);
    expect(status?.liveStartMessage).toBe('botmux-1 已上线');

    rmSync(dir, { recursive: true, force: true });
  });

  it('submitOwner calls startBotLive; a throwing hook still completes with liveStarted=false', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-'));
    const startBotLive = vi.fn(async () => { throw new Error('pm2 down'); });
    const manager = new BotOnboardingManager({
      botsJsonPath: join(dir, 'bots.json'),
      registerApp: async () => ({ ok: true, appId: 'cli_live2', appSecret: 's', brand: 'feishu', userOpenId: 'ou_owner' }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async () => autoOk(),
      renderQrDataUrl: () => 'data:image/svg+xml;base64,qr',
      startBotLive,
    });
    const job = manager.start({ registrationMode: 'sdk' });
    await job.done;
    expect(manager.get(job.id)?.status).toBe('needs_owner');

    batchGetIdMock.mockResolvedValueOnce({
      code: 0,
      data: { user_list: [{ email: 'owner@corp.com', user_id: 'ou_resolved' }] },
    });
    const r = await manager.submitOwner(job.id, ['owner@corp.com']);
    expect(r.ok).toBe(true);

    const status = manager.get(job.id);
    // 拉起失败绝不阻断完成——只是回退到「请重启」提示。
    expect(status?.status).toBe('completed');
    expect(startBotLive).toHaveBeenCalledWith('cli_live2');
    expect(status?.liveStarted).toBe(false);
    expect(status?.liveStartMessage).toBe('pm2 down');

    rmSync(dir, { recursive: true, force: true });
  });

  it('merges 1.0.0 and 1.0.1 approvalDeferredScopes, forwards excludeScopes, surfaces permission notice, and persists to bots.json', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-approval-'));
    const botsJsonPath = join(dir, 'bots.json');
    const seenAutoOpts: any[] = [];
    batchGetIdMock.mockResolvedValueOnce({
      code: 0,
      data: { user_list: [{ email: 'owner@corp.com', user_id: 'ou_owner_web' }] },
    });
    const manager = new BotOnboardingManager({
      botsJsonPath,
      createApp: async () => ({
        ok: true,
        appId: 'cli_web_compat',
        appSecret: 'sec_web_compat',
        brand: 'feishu',
        sessionSource: 'botmux_cache',
        sessionIdentity: { userId: 'u1', userName: 'Tester', email: 'owner@corp.com', tenantId: 't1', tenantName: 'Corp' },
        approvalDeferredScopes: [
          { bucket: 'user', name: 'offline_access', isolation: 'exact', group: 'offline_access' },
        ],
        approvalDisabledRefreshToken: true,
        approvalCompatibility: {
          triggered: true,
          resolvedAutoApproved: true,
          deferredScopes: [{ bucket: 'user', name: 'offline_access', isolation: 'exact', group: 'offline_access' }],
          disabledRefreshToken: true,
          initialHumanApprovers: ['张审核'],
          remainingHumanApprovers: [],
          probeCount: 3,
          stopReason: 'resolved_exact',
        },
      }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async opts => {
        seenAutoOpts.push(opts);
        return {
          ...autoOk(),
          approvalAutoPassed: true,
          approvalDeferredScopes: [
            { bucket: 'tenant', name: 'im:message.group_msg', isolation: 'exact', group: 'core_im' },
          ],
          approvalCompatibility: {
            triggered: true,
            resolvedAutoApproved: true,
            deferredScopes: [{ bucket: 'tenant', name: 'im:message.group_msg', isolation: 'exact', group: 'core_im' }],
            disabledRefreshToken: false,
            initialHumanApprovers: ['李审核'],
            remainingHumanApprovers: [],
            probeCount: 5,
            stopReason: 'resolved_exact',
          },
        };
      },
      renderQrDataUrl: () => 'data:image/svg+xml;base64,qr',
    });

    const job = manager.start({ registrationMode: 'web' });
    await job.done;

    const status = manager.get(job.id);
    expect(status?.status).toBe('completed');
    // 1.0.0 暂缓的 offline_access 被透传给 1.0.1 的 excludeScopes，避免重复试探
    expect(seenAutoOpts[0]?.excludeScopes).toEqual({ user: ['offline_access'] });
    expect(status?.permission).toMatchObject({
      ok: true,
      approvalDisabledRefreshToken: true,
      approvalInitialApprovers: ['李审核'],
      approvalConsoleUrl: 'https://open.feishu.cn/app/cli_web_compat/auth',
      approvalDeferredScopes: expect.arrayContaining([
        expect.objectContaining({ bucket: 'user', name: 'offline_access' }),
        expect.objectContaining({ bucket: 'tenant', name: 'im:message.group_msg' }),
      ]),
    });
    const persisted = JSON.parse(readFileSync(botsJsonPath, 'utf8'));
    expect(persisted[0]?.approvalDeferredScopes).toEqual({
      tenant: ['im:message.group_msg'],
      user: ['offline_access'],
    });

    rmSync(dir, { recursive: true, force: true });
  });

  it('preserves 1.0.0 approval diagnostics in the create-failure snapshot', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-create-deferred-failure-'));
    const manager = new BotOnboardingManager({
      botsJsonPath: join(dir, 'bots.json'),
      createApp: async () => ({
        ok: false,
        reason: 'api_error',
        message: 'commit response lost',
        appId: 'cli_create_failure',
        approvalDeferredScopes: [{ bucket: 'user', name: 'offline_access', isolation: 'exact', group: 'offline_access' }],
        approvalDisabledRefreshToken: true,
        approvalCompatibility: {
          triggered: true,
          resolvedAutoApproved: true,
          deferredScopes: [{ bucket: 'user', name: 'offline_access', isolation: 'exact', group: 'offline_access' }],
          disabledRefreshToken: true,
          initialHumanApprovers: ['审批人'],
          remainingHumanApprovers: [],
          probeCount: 2,
          stopReason: 'resolved_exact',
        },
      }),
      renderQrDataUrl: () => 'data:image/svg+xml;base64,qr',
    });

    const job = manager.start({ registrationMode: 'web' });
    await job.done;

    expect(manager.get(job.id)).toMatchObject({ status: 'failed', appId: 'cli_create_failure' });
    expect(manager.get(job.id)?.permission).toMatchObject({
      ok: false,
      approvalDisabledRefreshToken: true,
      approvalInitialApprovers: ['审批人'],
      approvalConsoleUrl: 'https://open.feishu.cn/app/cli_create_failure/auth',
      approvalDeferredScopes: [expect.objectContaining({ bucket: 'user', name: 'offline_access' })],
    });
    rmSync(dir, { recursive: true, force: true });
  });

  it('surfaces the approval console link when only refresh-token was disabled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-refresh-only-'));
    batchGetIdMock.mockResolvedValueOnce({
      code: 0,
      data: { user_list: [{ email: 'owner@corp.com', user_id: 'ou_refresh_only' }] },
    });
    const manager = new BotOnboardingManager({
      botsJsonPath: join(dir, 'bots.json'),
      createApp: async () => ({
        ok: true,
        appId: 'cli_refresh_only',
        appSecret: 'sec',
        brand: 'feishu',
        sessionSource: 'botmux_cache',
        sessionIdentity: { userId: 'u1', userName: 'Tester', email: 'owner@corp.com', tenantId: 't1', tenantName: 'Corp' },
        approvalDisabledRefreshToken: true,
        approvalCompatibility: {
          triggered: true,
          resolvedAutoApproved: true,
          deferredScopes: [],
          disabledRefreshToken: true,
          initialHumanApprovers: ['审批人'],
          remainingHumanApprovers: [],
          probeCount: 1,
          stopReason: 'resolved_exact',
        },
      }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async () => autoOk(),
      renderQrDataUrl: () => 'data:image/svg+xml;base64,qr',
    });

    const job = manager.start({ registrationMode: 'web' });
    await job.done;

    expect(manager.get(job.id)?.permission).toMatchObject({
      ok: true,
      approvalDisabledRefreshToken: true,
      approvalConsoleUrl: 'https://open.feishu.cn/app/cli_refresh_only/auth',
    });
    expect(manager.get(job.id)?.permission?.approvalDeferredScopes).toBeUndefined();
    rmSync(dir, { recursive: true, force: true });
  });

  it('persists approvalDeferredScopes across the needs_owner -> submitOwner path', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-approval-owner-'));
    const botsJsonPath = join(dir, 'bots.json');
    const manager = new BotOnboardingManager({
      botsJsonPath,
      registerApp: async () => ({ ok: true, appId: 'cli_needs_owner_compat', appSecret: 'sec', brand: 'feishu', userOpenId: 'ou_bad' }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async () => ({
        ...autoOk(),
        approvalDeferredScopes: [
          { bucket: 'tenant', name: 'im:message.group_msg', isolation: 'exact', group: 'core_im' },
        ],
      }),
      renderQrDataUrl: () => 'data:image/svg+xml;base64,qr',
    });

    const job = manager.start({ registrationMode: 'sdk' });
    await job.done;
    expect(manager.get(job.id)?.status).toBe('needs_owner');

    batchGetIdMock.mockResolvedValueOnce({
      code: 0,
      data: { user_list: [{ email: 'owner@corp.com', user_id: 'ou_real' }] },
    });
    const submitted = await manager.submitOwner(job.id, ['owner@corp.com']);
    expect(submitted.ok).toBe(true);

    const persisted = JSON.parse(readFileSync(botsJsonPath, 'utf8'));
    expect(persisted[0]?.approvalDeferredScopes).toEqual({
      tenant: ['im:message.group_msg'],
    });

    rmSync(dir, { recursive: true, force: true });
  });

  it('permission recovery enables autoAvoidApproval and syncs updated approvalDeferredScopes to bots.json', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-recovery-approval-'));
    const botsJsonPath = join(dir, 'bots.json');
    const workingDir = join(dir, 'space-agent');
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: 'cli_rec_compat',
      larkAppSecret: 'sec_rec',
      cliId: 'traex',
      defaultWorkingDir: workingDir,
      allowedUsers: ['owner@corp.com'],
      approvalDeferredScopes: { user: ['offline_access'] },
    }]));
    const seenOpts: any[] = [];
    const manager = new BotOnboardingManager({
      botsJsonPath,
      criticalScopeStableReads: 1,
      criticalScopeMaxAttempts: 1,
      criticalScopePollIntervalMs: 0,
      automateOpenPlatform: async opts => {
        seenOpts.push(opts);
        return {
          ...autoOk(),
          approvalAutoPassed: true,
          approvalDeferredScopes: [
            { bucket: 'tenant', name: 'contact:user.base:readonly', isolation: 'exact', group: 'core_im' },
          ],
        };
      },
      verifyCriticalScopes: async () => ({
        ok: true,
        granted: [],
        missingCritical: [],
        missingOptional: [],
      }),
      stopBotLive: async () => ({ ok: true, message: 'stopped' }),
      startBotLive: async () => ({ ok: true, message: 'started' }),
      renderQrDataUrl: () => 'data:image/svg+xml;base64,qr',
    });

    const started = manager.startPermissionRecovery({
      workingDir,
      predecessorJobId: 'prev-job-1',
      expectedAppId: 'cli_rec_compat',
    });
    expect(started.ok).toBe(true);
    if (!started.ok) throw new Error('expected recovery job to start');
    await started.job.done;

    expect(seenOpts[0]?.autoAvoidApproval).toBe(true);
    const persisted = JSON.parse(readFileSync(botsJsonPath, 'utf8'));
    expect(persisted[0]?.approvalDeferredScopes).toEqual({
      tenant: ['contact:user.base:readonly'],
    });

    rmSync(dir, { recursive: true, force: true });
  });

  it('persists and displays deferrals even when recovery commit outcome is failed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-recovery-deferred-failure-'));
    const botsJsonPath = join(dir, 'bots.json');
    const workingDir = join(dir, 'space');
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: 'cli_recover_failure',
      larkAppSecret: 'secret',
      cliId: 'traex',
      defaultWorkingDir: workingDir,
      allowedUsers: ['owner@example.com'],
      approvalDeferredScopes: { user: ['offline_access'] },
    }]));
    const manager = new BotOnboardingManager({
      botsJsonPath,
      automateOpenPlatform: async () => ({
        ok: false,
        reason: 'api_error',
        message: 'commit response lost',
        approvalAutoPassed: true,
        approvalDeferredScopes: [{ bucket: 'tenant', name: 'im:message.group_msg', isolation: 'exact', group: 'core_im' }],
        approvalCompatibility: {
          triggered: true,
          resolvedAutoApproved: true,
          deferredScopes: [{ bucket: 'tenant', name: 'im:message.group_msg', isolation: 'exact', group: 'core_im' }],
          disabledRefreshToken: false,
          initialHumanApprovers: ['审批人'],
          remainingHumanApprovers: [],
          probeCount: 2,
          stopReason: 'resolved_exact',
        },
      }),
      renderQrDataUrl: () => 'data:image/svg+xml;base64,qr',
    });

    const started = manager.startPermissionRecovery({
      workingDir,
      predecessorJobId: 'bot_original',
      expectedAppId: 'cli_recover_failure',
    });
    expect(started.ok).toBe(true);
    if (!started.ok) throw new Error(started.error);
    await started.job.done;

    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0].approvalDeferredScopes).toEqual({
      tenant: ['im:message.group_msg'],
      user: ['offline_access'],
    });
    expect(manager.get(started.job.id)?.permission).toMatchObject({
      ok: false,
      approvalConsoleUrl: 'https://open.feishu.cn/app/cli_recover_failure/auth',
      approvalDeferredScopes: [expect.objectContaining({ name: 'im:message.group_msg' })],
    });
    rmSync(dir, { recursive: true, force: true });
  });

  it('respects autoAvoidApproval=false in Dashboard onboarding (1.0.0, 1.0.1, persisted bots.json) and permission recovery', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-optout-'));
    const botsJsonPath = join(dir, 'bots.json');
    const workingDir = join(dir, 'space-optout');
    const seenCreateOpts: any[] = [];
    const seenAutoOpts: any[] = [];
    batchGetIdMock.mockResolvedValueOnce({
      code: 0,
      data: { user_list: [{ email: 'owner@corp.com', user_id: 'ou_optout' }] },
    });
    const manager = new BotOnboardingManager({
      botsJsonPath,
      criticalScopeStableReads: 1,
      criticalScopeMaxAttempts: 1,
      criticalScopePollIntervalMs: 0,
      createApp: async opts => {
        seenCreateOpts.push(opts);
        return {
          ok: true,
          appId: 'cli_optout',
          appSecret: 'sec_optout',
          brand: 'feishu',
          sessionSource: 'botmux_cache',
          sessionIdentity: { userId: 'u1', userName: 'Tester', email: 'owner@corp.com', tenantId: 't1', tenantName: 'Corp' },
        };
      },
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async opts => {
        seenAutoOpts.push(opts);
        return autoOk();
      },
      verifyCriticalScopes: async () => ({ ok: true, granted: [], missingCritical: [], missingOptional: [] }),
      stopBotLive: async () => ({ ok: true, message: 'stopped' }),
      startBotLive: async () => ({ ok: true, message: 'started' }),
      renderQrDataUrl: () => 'data:image/svg+xml;base64,qr',
    });

    const job = manager.start({
      registrationMode: 'web',
      cliId: 'traex',
      workingDir,
      dirMode: 'fixed',
      autoAvoidApproval: false,
    });
    await job.done;

    expect(seenCreateOpts[0]?.autoAvoidApproval).toBe(false);
    expect(seenAutoOpts[0]?.autoAvoidApproval).toBe(false);
    const persisted = JSON.parse(readFileSync(botsJsonPath, 'utf8'));
    expect(persisted[0]?.autoAvoidApproval).toBe(false);

    // Permission recovery on the same bot also honors persisted autoAvoidApproval=false
    const recovery = manager.startPermissionRecovery({
      workingDir,
      predecessorJobId: job.id,
      expectedAppId: 'cli_optout',
    });
    expect(recovery.ok).toBe(true);
    if (!recovery.ok) throw new Error('expected recovery job');
    await recovery.job.done;
    expect(seenAutoOpts[1]?.autoAvoidApproval).toBe(false);

    rmSync(dir, { recursive: true, force: true });
  });

  it('forwards autoAvoidApproval=false through ordinary SDK registration completion', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-onboard-sdk-optout-'));
    const completeRegisteredApp = vi.fn(async (..._args: any[]) => autoOk());
    const manager = new BotOnboardingManager({
      botsJsonPath: join(dir, 'bots.json'),
      registerApp: async () => ({
        ok: true,
        appId: 'cli_sdk_optout',
        appSecret: 's',
        brand: 'feishu',
        userOpenId: 'ou_sdk_optout',
      }),
      validateCredentials: async () => ({ ok: true }),
      completeRegisteredApp,
      renderQrDataUrl: () => 'data:image/svg+xml;base64,qr',
    });

    const job = manager.start({ registrationMode: 'sdk', autoAvoidApproval: false });
    await job.done;

    expect(completeRegisteredApp).toHaveBeenCalledOnce();
    expect(completeRegisteredApp.mock.calls[0]?.[3]).toEqual(expect.objectContaining({
      autoAvoidApproval: false,
    }));
    rmSync(dir, { recursive: true, force: true });
  });
});
