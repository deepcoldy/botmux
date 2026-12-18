import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const h = vi.hoisted(() => ({
  bot: undefined as any,
  automate: vi.fn(),
  register: vi.fn(),
  probe: vi.fn(),
  hints: vi.fn(),
  dm: vi.fn(),
  persistDeferred: vi.fn(),
  denyReceiptRemoval: false,
  denyReceiptWrite: false,
}));

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, rmSync: (...args: Parameters<typeof actual.rmSync>) => {
    if (h.denyReceiptRemoval && String(args[0]).includes('required-scope-notified-')) {
      h.denyReceiptRemoval = false;
      throw Object.assign(new Error('cannot remove receipt'), { code: 'EACCES' });
    }
    return actual.rmSync(...args);
  } };
});
vi.mock('../src/utils/atomic-write.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/utils/atomic-write.js')>();
  return { ...actual, atomicWriteFileSync: (...args: Parameters<typeof actual.atomicWriteFileSync>) => {
    if (h.denyReceiptWrite && args[0].includes('required-scope-notified-')) {
      h.denyReceiptWrite = false;
      throw Object.assign(new Error('cannot replace receipt'), { code: 'EROFS' });
    }
    return actual.atomicWriteFileSync(...args);
  } };
});

vi.mock('../src/bot-registry.js', async (importOriginal) => ({
  ...(await importOriginal() as object),
  getBot: () => h.bot,
  getOwnerOpenId: () => h.bot.resolvedAllowedUsers[0],
  getConfiguredOwnerOpenId: () => {
    const id = h.bot.config.ownerOpenId;
    return typeof id === 'string' && id.startsWith('ou_') ? id : undefined;
  },
}));
vi.mock('../src/setup/open-platform-automation.js', async (importOriginal) => ({
  ...(await importOriginal() as object),
  automateOpenPlatformSetup: h.automate,
  probeVcMeetingEventSubscription: h.probe,
  inspectUnderReviewConfigHints: h.hints,
}));
vi.mock('../src/setup/register-app.js', () => ({ tryRegisterApp: h.register }));
vi.mock('../src/services/approval-deferred-scopes-store.js', async (importOriginal) => ({
  ...(await importOriginal() as object),
  persistNewApprovalDeferredScopes: h.persistDeferred,
}));
vi.mock('../src/im/lark/client.js', async (importOriginal) => ({
  ...(await importOriginal() as object),
  sendUserMessage: h.dm,
}));

import { checkRequiredScopes, ensureVcMeetingEventsSubscribed } from '../src/im/lark/event-dispatcher.js';
import { readDefaultScopeManifest } from '../src/setup/open-platform-automation.js';
import type { RegisterAppOptions } from '../src/setup/register-app.js';
import { BOTMUX_REQUIRED_SCOPES, VC_MEETING_FEATURE_SCOPES, VC_MEETING_REALTIME_VOICE_SCOPES, buildScopeDeepLink } from '../src/setup/verify-permissions.js';
import { logger } from '../src/utils/logger.js';
import { config } from '../src/config.js';
import { wasPendingReviewNotified } from '../src/services/under-review-notify-store.js';

const APP = 'cli_scope_selfcheck';
const makeBot = (config: Record<string, unknown> = {}) => ({
  config: { larkAppId: APP, larkAppSecret: 'secret', brand: 'feishu', vcMeetingAgent: { enabled: false }, ...config },
  resolvedAllowedUsers: ['ou_admin'],
  botName: 'ScopeBot',
});

/** Lark app-info stub: `granted` scopes in both token buckets, or an error `code`. */
function stubLark(app: { granted?: string[]; code?: number; reviewVersion?: string; approveRepair?: boolean | 'unavailable'; userOnly?: string; tenantOnly?: boolean; legacy?: boolean }): void {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (String(url).includes('tenant_access_token')) return Response.json({ code: 0, tenant_access_token: 't' });
    if (String(url).endsWith('/v6/scopes')) {
      if (app.approveRepair === 'unavailable') return Response.json({ code: 99991672 });
      const buckets = h.register.mock.lastCall?.[0]?.addons.scopes;
      const scopes = app.approveRepair ? ['tenant', 'user'].flatMap(scope_type =>
        (buckets?.[scope_type] ?? []).map((scope_name: string) => ({ scope_name, scope_type, grant_status: 1 }))) : [];
      return Response.json({ code: 0, data: { scopes } });
    }
    if (app.code !== undefined) return Response.json({ code: app.code, msg: 'denied' });
    return Response.json({ code: 0, data: { app: {
      unaudit_version_id: app.reviewVersion,
      scopes: (app.granted ?? []).map(scope => app.legacy
        ? { scope }
        : { scope, token_types: app.userOnly === scope ? ['user'] : app.tenantOnly ? ['tenant'] : ['tenant', 'user'] }),
    } } });
  }));
}

const manifest = readDefaultScopeManifest();
const inManifest = (name: string) => manifest.scopes.tenant.includes(name) || manifest.scopes.user.includes(name);
const critical = BOTMUX_REQUIRED_SCOPES.filter(s => s.critical).map(s => s.name);
const optional = BOTMUX_REQUIRED_SCOPES.filter(s => !s.critical).map(s => s.name);
const missingCriticalScope = 'im:resource';
const requested = (): string[] => {
  const scopes = h.register.mock.lastCall![0].addons.scopes;
  return [...new Set<string>([...scopes.tenant, ...scopes.user])].sort();
};
const link = 'https://open.feishu.cn/page/launcher?user_code=TEST';

beforeEach(() => {
  h.bot = makeBot();
  // 默认没有可用的本机网页登录态：网页静默补齐快速失败，才轮到确认链接。
  h.automate.mockReset().mockResolvedValue({ ok: false, reason: 'missing_session', message: 'no cached session' });
  h.register.mockReset().mockImplementation(async (opts: RegisterAppOptions) => {
    opts.onQRCodeReady?.({ url: link, expireIn: 600 });
    return { ok: true, appId: APP, appSecret: crypto.randomUUID(), brand: 'feishu' };
  });
  h.probe.mockReset();
  h.hints.mockReset().mockResolvedValue('');
  h.dm.mockReset().mockResolvedValue(undefined);
  h.persistDeferred.mockReset().mockImplementation(async (_appId, scopes, options) => {
    const buckets = {
      ...(scopes.some(s => s.bucket === 'tenant') ? { tenant: scopes.filter(s => s.bucket === 'tenant').map(s => s.name).sort() } : {}),
      ...(scopes.some(s => s.bucket === 'user') ? { user: scopes.filter(s => s.bucket === 'user').map(s => s.name).sort() } : {}),
    };
    await options?.onCommitted?.(buckets);
    return { ok: true, buckets };
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('required-scope manual warning', () => {
  const all = [...critical, ...optional];
  const otherMissing = critical.find(name => name !== missingCriticalScope)!;
  let dataDir: string;
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'botmux-scope-warning-'));
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
    // Neither the web session nor the official link service can offer repair.
    h.register.mockResolvedValue({ ok: false, reason: 'network_error' });
    h.denyReceiptRemoval = false;
    h.denyReceiptWrite = false;
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { force: true, recursive: true });
  });

  it('records the delivered manual warning once and sends again when scopes, recipient, or confirmed health change', async () => {
    stubLark({ granted: all.filter(scope => scope !== missingCriticalScope) });
    await checkRequiredScopes(APP);
    await checkRequiredScopes(APP);
    expect(h.dm).toHaveBeenCalledTimes(1);
    expect(h.dm.mock.lastCall?.[2]).toContain(missingCriticalScope);
    expect(h.automate).toHaveBeenCalledTimes(2);
    expect(h.register).toHaveBeenCalledTimes(2);

    stubLark({ granted: all.filter(scope => scope !== otherMissing) });
    await checkRequiredScopes(APP);
    expect(h.dm).toHaveBeenCalledTimes(2);
    expect(h.dm.mock.lastCall?.[2]).toContain(otherMissing);

    h.bot.resolvedAllowedUsers = ['ou_other_admin'];
    await checkRequiredScopes(APP);
    expect(h.dm).toHaveBeenCalledTimes(3);
    expect(h.dm.mock.lastCall?.[1]).toBe('ou_other_admin');

    stubLark({ granted: all });
    await checkRequiredScopes(APP);
    stubLark({ granted: all.filter(scope => scope !== otherMissing) });
    await checkRequiredScopes(APP);
    expect(h.dm).toHaveBeenCalledTimes(4);
  });

  it('allows another manual warning after transport failure and an inconclusive check still preserves the later receipt', async () => {
    stubLark({ granted: all.filter(scope => scope !== missingCriticalScope) });
    h.dm.mockRejectedValueOnce(new Error('temporary delivery failure'));
    await checkRequiredScopes(APP);
    await checkRequiredScopes(APP);
    expect(h.dm).toHaveBeenCalledTimes(2);

    stubLark({ granted: [] });
    await checkRequiredScopes(APP);
    stubLark({ granted: all.filter(scope => scope !== missingCriticalScope) });
    await checkRequiredScopes(APP);
    expect(h.dm).toHaveBeenCalledTimes(2);
  });

  it('checks the recipient again before a queued write and preserves the new admin receipt', async () => {
    stubLark({ granted: all.filter(scope => scope !== missingCriticalScope) });
    const deliveredTo: string[] = [];
    let releaseOldWrite!: () => void;
    const oldWrite = new Promise<void>(resolve => { releaseOldWrite = resolve; });
    const recordWrite = async (...args: any[]) => {
      args[6]?.beforeWrite?.();
      deliveredTo.push(args[1]);
    };
    h.dm.mockImplementationOnce(async (...args: any[]) => {
      await oldWrite;
      return recordWrite(...args);
    }).mockImplementation(recordWrite);

    const inFlight = checkRequiredScopes(APP);
    try {
      await vi.waitFor(() => expect(h.dm).toHaveBeenCalledTimes(1));
      h.bot.resolvedAllowedUsers = ['ou_new_admin'];
      await checkRequiredScopes(APP);
      expect(deliveredTo).toEqual(['ou_new_admin']);
    } finally {
      releaseOldWrite();
      await inFlight;
    }
    await checkRequiredScopes(APP);
    expect(deliveredTo).toEqual(['ou_new_admin']);
  });

  it('allows a recurrence after a healthy check even if the old receipt cannot be removed', async () => {
    const missing = all.filter(scope => scope !== missingCriticalScope);
    stubLark({ granted: missing });
    await checkRequiredScopes(APP);
    await checkRequiredScopes(APP);
    expect(h.dm).toHaveBeenCalledTimes(1);

    h.denyReceiptRemoval = true;
    stubLark({ granted: all });
    await checkRequiredScopes(APP);
    expect(h.denyReceiptRemoval).toBe(false);

    stubLark({ granted: missing });
    await checkRequiredScopes(APP);
    expect(h.dm).toHaveBeenCalledTimes(2);
    await checkRequiredScopes(APP);
    expect(h.dm).toHaveBeenCalledTimes(2);
  });

  it('uses the latest delivered warning when replacing the previous disk receipt fails', async () => {
    const missing = all.filter(scope => scope !== missingCriticalScope);
    stubLark({ granted: missing });
    await checkRequiredScopes(APP);
    h.denyReceiptWrite = true;
    stubLark({ granted: all.filter(scope => scope !== otherMissing) });
    await checkRequiredScopes(APP);
    expect(h.denyReceiptWrite).toBe(false);
    await checkRequiredScopes(APP);
    expect(h.dm).toHaveBeenCalledTimes(2);

    stubLark({ granted: missing });
    await checkRequiredScopes(APP);
    await checkRequiredScopes(APP);
    expect(h.dm).toHaveBeenCalledTimes(3);
  });
});

describe('checkRequiredScopes — VC permission notification deduplication', () => {
  const voiceScope = 'vc:meeting.bot.realtime:write';
  const vcScopes = [...VC_MEETING_FEATURE_SCOPES, ...VC_MEETING_REALTIME_VOICE_SCOPES].map(scope => scope.name);
  const grantExcept = (...missing: string[]) => stubLark({
    granted: [...critical, ...optional, ...vcScopes.filter(scope => !missing.includes(scope))],
  });
  let dataDir: string;
  let originalDataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'botmux-vc-scope-notify-'));
    originalDataDir = config.session.dataDir;
    config.session.dataDir = dataDir;
    h.bot = makeBot({ vcMeetingAgent: { enabled: true } });
    grantExcept(voiceScope);
  });

  afterEach(() => {
    config.session.dataDir = originalDataDir;
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('notifies once for an unchanged missing-scope set across repeated startup checks', async () => {
    await checkRequiredScopes(APP);
    h.bot = makeBot({ vcMeetingAgent: { enabled: true } });
    await checkRequiredScopes(APP);
    expect(h.dm).toHaveBeenCalledTimes(1);
    expect(h.dm.mock.calls[0]![2]).toContain(voiceScope);
  });

  it('does not silence a failed delivery and records only successful notification', async () => {
    h.dm.mockRejectedValueOnce(new Error('network unavailable'));
    await checkRequiredScopes(APP);
    await checkRequiredScopes(APP);
    await checkRequiredScopes(APP);
    expect(h.dm).toHaveBeenCalledTimes(2);
  });

  it('notifies the new administrator after a recipient change', async () => {
    await checkRequiredScopes(APP);
    h.bot.resolvedAllowedUsers = ['ou_new_admin'];
    await checkRequiredScopes(APP);
    await checkRequiredScopes(APP);
    expect(h.dm).toHaveBeenCalledTimes(2);
    expect(h.dm.mock.calls[1]![1]).toBe('ou_new_admin');
  });

  it('notifies when the missing set changes and when a fixed permission regresses', async () => {
    await checkRequiredScopes(APP);
    grantExcept(voiceScope, vcScopes.find(scope => scope !== voiceScope)!);
    await checkRequiredScopes(APP);
    await checkRequiredScopes(APP);
    expect(h.dm).toHaveBeenCalledTimes(2);
    grantExcept();
    await checkRequiredScopes(APP);
    grantExcept(voiceScope);
    await checkRequiredScopes(APP);
    expect(h.dm).toHaveBeenCalledTimes(3);
  });

  it('serializes overlapping startup checks while notification is still in flight', async () => {
    let releaseDelivery!: () => void;
    let deliveryStarted!: () => void;
    const started = new Promise<void>(resolve => { deliveryStarted = resolve; });
    const pending = new Promise<void>(resolve => { releaseDelivery = resolve; });
    h.dm.mockImplementationOnce(() => { deliveryStarted(); return pending; });
    const first = checkRequiredScopes(APP);
    await started;
    const second = checkRequiredScopes(APP);
    await new Promise(resolve => setTimeout(resolve, 30));
    const callsWhilePending = h.dm.mock.calls.length;
    releaseDelivery();
    await Promise.all([first, second]);
    expect(callsWhilePending).toBe(1);
    expect(h.dm).toHaveBeenCalledTimes(1);
  });
});

describe('checkRequiredScopes — 官方增量确认', () => {
  it('有有效网页登录态时缺关键权限静默补齐，不发确认链接', async () => {
    h.automate.mockResolvedValue({
      ok: true, scopeCount: 1, skippedScopeCount: 0, privilegeRangeCount: 0,
      subscribedEventCount: 0, versionId: 'ver_fixed', approvalAutoPassed: true,
    });
    stubLark({ granted: [...critical, ...optional].filter(name => name !== missingCriticalScope) });
    await checkRequiredScopes(APP);
    expect(h.automate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ appId: APP, disableQrLogin: true }));
    const manifestArg = h.automate.mock.calls[0][0].scopeManifest;
    expect([...manifestArg.scopes.tenant, ...manifestArg.scopes.user]).toContain(missingCriticalScope);
    expect(h.register).not.toHaveBeenCalled();
    expect(h.dm).toHaveBeenCalledTimes(1);
    expect(h.dm.mock.calls[0][2]).toContain('已自动');
    expect(h.dm.mock.calls[0][2]).not.toContain(link);
  });

  it('有有效网页登录态时只缺可选权限静默补上，不打扰 owner', async () => {
    h.automate.mockResolvedValue({
      ok: true, scopeCount: 1, skippedScopeCount: 0, privilegeRangeCount: 0,
      subscribedEventCount: 0, versionId: 'ver_optional', approvalAutoPassed: true,
    });
    stubLark({ granted: critical });
    await checkRequiredScopes(APP);
    expect(h.automate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ appId: APP, disableQrLogin: true }));
    expect(h.register).not.toHaveBeenCalled();
    expect(h.dm).not.toHaveBeenCalled();
  });

  it('权限名都已开通、只缺用户身份那一份时，重复重启也不静默发版、不打扰 owner', async () => {
    h.automate.mockResolvedValue({
      ok: true, scopeCount: 1, skippedScopeCount: 0, privilegeRangeCount: 0,
      subscribedEventCount: 0, versionId: 'ver_user_bucket', approvalAutoPassed: true,
    });
    stubLark({ granted: [...critical, ...optional], tenantOnly: true });
    for (let check = 0; check < 3; check++) await checkRequiredScopes(APP);
    expect(h.automate).not.toHaveBeenCalled();
    expect(h.register).not.toHaveBeenCalled();
    expect(h.dm).not.toHaveBeenCalled();
  });

  it('网页补齐发现审核中时，同一待审版本多次重启只提醒一次', async () => {
    h.automate.mockResolvedValue({ ok: false, reason: 'app_under_review', message: '审核中', inReviewVersionId: `ver_${crypto.randomUUID()}` });
    stubLark({ granted: [...critical, ...optional].filter(name => name !== missingCriticalScope) });
    for (let check = 0; check < 3; check++) await checkRequiredScopes(APP);
    expect(h.automate).toHaveBeenCalledTimes(3);
    expect(h.register).not.toHaveBeenCalled();
    expect(h.dm).toHaveBeenCalledTimes(1);
  });

  it('网页补齐发现应用在审核中时只提醒一次审核问题，不发确认链接', async () => {
    h.automate.mockResolvedValue({ ok: false, reason: 'app_under_review', message: '审核中', inReviewVersionId: 'ver_review' });
    stubLark({ granted: [...critical, ...optional].filter(name => name !== missingCriticalScope) });
    await checkRequiredScopes(APP);
    expect(h.register).not.toHaveBeenCalled();
    expect(h.dm).toHaveBeenCalledTimes(1);
    expect(h.dm.mock.calls[0][2]).toContain('卡在飞书审核中');
  });

  describe('网页补齐提交的版本停在企业审核', () => {
    const pending = (patch: Record<string, unknown> = {}) => ({
      ok: true, scopeCount: 1, skippedScopeCount: 0, privilegeRangeCount: 0, subscribedEventCount: 0,
      versionId: 'ver_fixed', approvalAutoPassed: false, versionPendingReview: true, pendingReviewAppVersion: '1.0.7', ...patch,
    });
    const logged = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map(call => String(call[0]));

    it('私信和日志都说在等企业管理员审核，不说已发布/已生效', async () => {
      const info = vi.spyOn(logger, 'info');
      const warn = vi.spyOn(logger, 'warn');
      try {
        h.automate.mockResolvedValue(pending());
        stubLark({ granted: [...critical, ...optional].filter(name => name !== missingCriticalScope) });
        await checkRequiredScopes(APP);
        expect(h.dm).toHaveBeenCalledTimes(1);
        const text = String(h.dm.mock.calls[0][2]);
        expect(text).toContain('1.0.7');
        expect(text).toContain('企业管理员审核');
        expect(text).not.toContain('已自动为');
        expect(text).not.toContain('1-2 分钟生效');
        const summary = [...logged(info), ...logged(warn)].find(line => /auto-fix (succeeded|could NOT)/.test(line))!;
        expect(summary).toContain('1.0.7');
        expect(summary).not.toMatch(/\bpublished\b/);
      } finally {
        info.mockRestore();
        warn.mockRestore();
      }
    });

    it('一项权限都没补进清单时，不承诺「审核通过后权限即生效」', async () => {
      h.automate.mockResolvedValue(pending({ scopeCount: 0, scopeWarning: '1 项权限申请被拒' }));
      stubLark({ granted: [...critical, ...optional].filter(name => name !== missingCriticalScope) });
      await checkRequiredScopes(APP);
      const text = String(h.dm.mock.calls.at(-1)?.[2] ?? '');
      expect(text).toContain('企业管理员审核');
      expect(text).not.toContain('即生效');
    });
  });

  it('所有权限已授权时无需确认链接', async () => {
    stubLark({ granted: [...critical, ...optional] });
    await checkRequiredScopes(APP);
    expect(h.register).not.toHaveBeenCalled();
    expect(h.automate).not.toHaveBeenCalled();
    expect(h.dm).not.toHaveBeenCalled();
  });

  it('老 bot 带着已从默认清单移除的历史权限时，不自愈、不撤销、不打扰 owner', async () => {
    const legacyGranted = [
      'docs:document.comment:update',
      'docx:document.block:convert',
    ];
    stubLark({ granted: [...critical, ...optional, ...legacyGranted] });
    await checkRequiredScopes(APP);

    expect(h.automate).not.toHaveBeenCalled();
    expect(h.register).not.toHaveBeenCalled();
    expect(h.dm).not.toHaveBeenCalled();
    // 除取 tenant token 与只读 app-info 外不应出现其它请求；尤其不能因默认清单
    // 变短而把老应用里仍然生效的历史权限当成多余项删除。
    const unexpectedRequests = vi.mocked(fetch).mock.calls.filter(([url, init]) => {
      const target = String(url);
      if (target.includes('tenant_access_token')) return false;
      const method = String(init?.method ?? 'GET').toUpperCase();
      return method !== 'GET' || !target.includes('/v6/applications/');
    });
    expect(unexpectedRequests).toEqual([]);
  });

  it.each(['feishu', 'lark'])('仅缺可选权限时重复自检不向 owner 发送链接（%s）', async brand => {
    h.bot = makeBot({ brand });
    stubLark({ granted: critical });
    for (let check = 0; check < 3; check++) await checkRequiredScopes(APP);
    expect(h.register).not.toHaveBeenCalled();
    expect(h.dm).not.toHaveBeenCalled();
  });

  it('空权限数组无法核验，跳过启动补权', async () => {
    stubLark({ granted: [] });
    await checkRequiredScopes(APP);
    expect(h.register).not.toHaveBeenCalled();
    expect(h.dm).not.toHaveBeenCalled();
  });

  it('兼容只提供权限名称的旧响应，并只申请确实缺失的权限', async () => {
    stubLark({ granted: [...critical, ...optional].filter(name => name !== missingCriticalScope), legacy: true, approveRepair: true });
    await checkRequiredScopes(APP);
    expect(requested()).toEqual([missingCriticalScope]);
  });

  it('只向 owner 申请缺失项，确认后回读再告知结果', async () => {
    const missingOptional = optional.find(inManifest)!;
    const granted = [...critical, ...optional].filter(name => name !== missingCriticalScope && name !== missingOptional);
    stubLark({ granted, approveRepair: true });
    await checkRequiredScopes(APP);
    expect(h.register).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ appId: APP }));
    expect(requested()).toEqual([missingCriticalScope, missingOptional].sort());
    // 先试网页静默补齐（不弹码），没有登录态才发确认链接。
    expect(h.automate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ appId: APP, disableQrLogin: true }));
    expect(h.dm.mock.calls[0]?.slice(0, 4)).toEqual([APP, 'ou_admin', expect.stringContaining(link), 'text']);
    expect(h.dm.mock.calls[1]?.slice(0, 4)).toEqual([APP, 'ou_admin', expect.stringContaining('全部补齐'), 'text']);
  });

  it('确认后仍缺失时报告实际结果', async () => {
    const missing = missingCriticalScope;
    stubLark({ granted: [...critical, ...optional].filter(name => name !== missing) });
    await checkRequiredScopes(APP);
    expect(h.dm.mock.calls[1]![2]).toContain('仍缺失');
    expect(h.dm.mock.calls[1]![2]).toContain(missing);
  });

  it('合并授权回读还在进行中的启动检查，避免用旧快照重新发起补权', async () => {
    stubLark({ granted: [...critical, ...optional].filter(name => name !== missingCriticalScope), approveRepair: true });
    const fetcher = vi.mocked(fetch);
    const respond = fetcher.getMockImplementation()!;
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    fetcher.mockImplementation(async (url, init) => {
      if (String(url).includes('/v6/applications/')) await pending;
      return respond(url, init);
    });
    const first = checkRequiredScopes(APP);
    await vi.waitFor(() => expect(fetcher.mock.calls.filter(([url]) => String(url).includes('/v6/applications/'))).toHaveLength(1));
    const second = checkRequiredScopes(APP);
    release();
    await Promise.all([first, second]);
    expect(fetcher.mock.calls.filter(([url]) => String(url).includes('/v6/applications/'))).toHaveLength(1);
    expect(h.register).toHaveBeenCalledTimes(1);
    expect(h.dm).toHaveBeenCalledTimes(2);
  });

  it('待确认时合并同一应用的重复检查', async () => {
    const missing = missingCriticalScope;
    stubLark({ granted: [...critical, ...optional].filter(name => name !== missing), approveRepair: true });
    let resolve!: (value: unknown) => void;
    h.register.mockImplementationOnce(async (opts: RegisterAppOptions) => {
      opts.onQRCodeReady?.({ url: link, expireIn: 600 });
      return new Promise(done => { resolve = done; });
    });
    const first = checkRequiredScopes(APP);
    await vi.waitFor(() => expect(h.dm).toHaveBeenCalledTimes(1));
    await checkRequiredScopes(APP);
    expect(h.register).toHaveBeenCalledTimes(1);
    resolve({ ok: true, appId: APP, brand: 'feishu' });
    await first;
    expect(h.dm).toHaveBeenCalledTimes(2);
  });

  it('同名 scope 只授予 user 时仍为 tenant 申请缺失项', async () => {
    const scope = 'im:message';
    stubLark({ granted: [...critical, ...optional], approveRepair: true, userOnly: scope });
    await checkRequiredScopes(APP);
    expect(h.register.mock.lastCall?.[0].addons.scopes).toEqual({ tenant: [scope], user: [] });
  });

  it('生成链接期间更换 owner 时只向新 owner 发链接', async () => {
    const missing = missingCriticalScope;
    stubLark({ granted: [...critical, ...optional].filter(name => name !== missing), approveRepair: true });
    let finishBegin!: () => void;
    h.register.mockImplementationOnce(async (opts: RegisterAppOptions) => {
      await new Promise<void>(done => { finishBegin = done; });
      opts.onQRCodeReady?.({ url: link, expireIn: 600 });
      return { ok: false, error: 'aborted' };
    });
    const first = checkRequiredScopes(APP);
    await vi.waitFor(() => expect(h.register).toHaveBeenCalledTimes(1));
    h.bot.resolvedAllowedUsers = ['ou_new_owner'];
    await checkRequiredScopes(APP);
    finishBegin();
    await first;
    expect(h.register).toHaveBeenCalledTimes(2);
    expect(h.dm.mock.calls.map(call => call[1])).toEqual(['ou_new_owner', 'ou_new_owner']);
  });

  it('回读被拒且有有效网页登录态时静默补齐全部必需权限，不发确认链接', async () => {
    h.automate.mockResolvedValue({
      ok: true, scopeCount: 3, skippedScopeCount: 0, privilegeRangeCount: 0,
      subscribedEventCount: 0, versionId: 'ver_self', approvalAutoPassed: true,
    });
    stubLark({ code: 99991672 });
    await checkRequiredScopes(APP);
    expect(h.automate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ appId: APP, disableQrLogin: true }));
    const manifestArg = h.automate.mock.calls[0][0].scopeManifest;
    expect([...manifestArg.scopes.tenant, ...manifestArg.scopes.user]).toEqual(expect.arrayContaining(critical));
    expect(h.register).not.toHaveBeenCalled();
    expect(h.dm.mock.calls.every(call => !String(call[2]).includes(link))).toBe(true);
  });

  it('回读被拒时只申请 self_manage', async () => {
    stubLark({ code: 99991672, approveRepair: true });
    await checkRequiredScopes(APP);
    expect(requested()).toEqual(['application:application:self_manage']);
  });

  it('权限修复确认后的 scopes 回读沿用单 Bot 自定义 OpenAPI 基址', async () => {
    h.bot = makeBot({ openApiBaseUrl: 'https://open-api.example.com' });
    stubLark({ code: 99991672, approveRepair: true });
    await checkRequiredScopes(APP);
    const scopesCalls = vi.mocked(fetch).mock.calls
      .map(([url]) => String(url))
      .filter(url => url.endsWith('/v6/scopes'));
    expect(scopesCalls.length).toBeGreaterThan(0);
    // 修复确认后的回读是最后一次 /v6/scopes 调用；R2 发现该 identity 漏传
    // openApiBaseUrl，回读落到官方域，私有网关 Bot 会得到错误的权限结论。
    expect(scopesCalls.at(-1)).toBe('https://open-api.example.com/open-apis/application/v6/scopes');
  });

  it.each([true, false, 'unavailable'] as const)('notifies the owner about restarting only after self_manage is confirmed (readback=%s)', async readbackState => {
    stubLark({ code: 99991672, approveRepair: readbackState });
    await checkRequiredScopes(APP);
    expect(requested()).toEqual(['application:application:self_manage']);
    expect(h.dm.mock.calls.map(call => call[1])).toEqual(['ou_admin', 'ou_admin']);
    expect(h.dm.mock.calls[0]![2]).toContain(link);
    const readback = h.dm.mock.calls[1]![2];
    if (readbackState === true) {
      expect(readback).toContain('`botmux restart`');
      expect(readback).toContain('整组 Bot');
    } else expect(readback).not.toContain('`botmux restart`');
  });

  it('does not request a restart when the startup scan could read the scope list', async () => {
    stubLark({ granted: [...critical, ...optional].filter(name => name !== missingCriticalScope), approveRepair: true });
    await checkRequiredScopes(APP);
    expect(h.dm).toHaveBeenCalledTimes(2);
    expect(h.dm.mock.calls[1]![2]).not.toContain('`botmux restart`');
  });

  it('does not send the self-check result to a previous owner after readback', async () => {
    stubLark({ code: 99991672, approveRepair: true });
    const fetcher = vi.mocked(fetch);
    const respond = fetcher.getMockImplementation()!;
    const resumeReadback = Promise.withResolvers<void>();
    fetcher.mockImplementation(async (url, init) => {
      if (String(url).endsWith('/v6/scopes')) await resumeReadback.promise;
      return respond(url, init);
    });
    const check = checkRequiredScopes(APP);
    try {
      await vi.waitFor(() => expect(fetcher.mock.calls.some(([url]) => String(url).endsWith('/v6/scopes'))).toBe(true));
      h.bot.resolvedAllowedUsers = ['ou_new_owner'];
    } finally {
      resumeReadback.resolve();
      await check;
    }
    expect(h.dm).toHaveBeenCalledTimes(1);
    expect(h.dm.mock.calls[0]![2]).toContain(link);
  });

  it('确认链接生成失败时保留手动 self_manage 链接', async () => {
    stubLark({ code: 99991672 });
    h.register.mockResolvedValue({ ok: false, error: 'network', message: 'network' });
    await checkRequiredScopes(APP);
    expect(h.dm).toHaveBeenCalledTimes(1);
    expect(h.dm.mock.calls[0]![2]).toContain('application:application:self_manage');
  });
});

describe('checkRequiredScopes — app stuck in review', () => {
  it('DMs once per pending version, and counts it only after the DM was delivered', async () => {
    stubLark({ granted: optional, reviewVersion: 'ver-1' });
    h.hints.mockResolvedValue('HINT-DATA-RANGE');
    h.dm.mockRejectedValueOnce(new Error('network down'));
    await checkRequiredScopes(APP);
    await checkRequiredScopes(APP);
    await checkRequiredScopes(APP);
    expect(h.dm).toHaveBeenCalledTimes(2);
    expect(h.dm.mock.calls[1]![2]).toContain('HINT-DATA-RANGE');
    stubLark({ granted: optional, reviewVersion: 'ver-2' });
    await checkRequiredScopes(APP);
    expect(h.dm).toHaveBeenCalledTimes(3);
    expect(h.register).not.toHaveBeenCalled();
  });

  it('晚完成的旧代 DM 不覆盖新代待审回执', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'botmux-scope-review-generation-'));
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
    h.bot = makeBot({ allowedUsers: ['owner@example.com'] });
    let reviewVersion = 'version_old';
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('tenant_access_token')) return Response.json({ code: 0, tenant_access_token: 't' });
      return Response.json({ code: 0, data: { app: {
        unaudit_version_id: reviewVersion,
        scopes: [...critical, ...optional].map(scope => ({ scope, token_types: ['tenant', 'user'] })),
      } } });
    }));
    let oldStarted!: () => void;
    const oldStart = new Promise<void>(resolve => { oldStarted = resolve; });
    let releaseOld!: () => void;
    const oldGate = new Promise<void>(resolve => { releaseOld = resolve; });
    const delivered: string[] = [];
    h.dm.mockImplementation(async (...args: any[]) => {
      args[6]?.beforeWrite?.();
      delivered.push(args[1]);
    }).mockImplementationOnce(async (...args: any[]) => {
      args[6]?.beforeWrite?.();
      oldStarted();
      await oldGate;
      delivered.push(args[1]);
    });

    const stale = checkRequiredScopes(APP);
    try {
      await oldStart;
      h.bot.config.allowedUsers = ['next@example.com'];
      reviewVersion = 'version_current';
      await checkRequiredScopes(APP);
      expect(wasPendingReviewNotified(dataDir, APP, 'version_current')).toBe(true);

      releaseOld();
      await stale;
      expect(delivered).toEqual(['ou_admin', 'ou_admin']);
      expect(wasPendingReviewNotified(dataDir, APP, 'version_current')).toBe(true);
      expect(wasPendingReviewNotified(dataDir, APP, 'version_old')).toBe(false);
    } finally {
      releaseOld();
      await stale;
      vi.unstubAllEnvs();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

function stubVcGrants(missing: readonly string[] = []): void {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (String(url).includes('tenant_access_token')) return Response.json({ code: 0, tenant_access_token: 't' });
    return Response.json({ code: 0, data: { app: {
      scopes: VC_MEETING_FEATURE_SCOPES.map(scope => scope.name)
        .filter(name => !missing.includes(name))
        .map(scope => ({ scope, token_types: ['tenant', 'user'] })),
    } } });
  }));
}

describe('ensureVcMeetingEventsSubscribed', () => {
  const vcBot = (config: Record<string, unknown> = {}) => makeBot({ vcMeetingAgent: undefined, ...config });

  it('skips non-feishu, apiOnly and VC-disabled bots without probing', async () => {
    for (const bot of [vcBot({ brand: 'lark' }), vcBot({ apiOnly: true }), makeBot()]) {
      h.bot = bot;
      await ensureVcMeetingEventsSubscribed(APP);
    }
    expect(h.probe).not.toHaveBeenCalled();
  });

  it('never publishes when the events are already subscribed', async () => {
    h.bot = vcBot();
    h.probe.mockResolvedValue({ ok: true, missingVcEvents: [], eventModeReady: true });
    await ensureVcMeetingEventsSubscribed(APP);
    expect(h.probe).toHaveBeenCalledTimes(1);
    expect(h.automate).not.toHaveBeenCalled();
  });

  it('subscribes missing events without a QR, and DMs the admin only when that fails', async () => {
    h.bot = vcBot();
    h.probe.mockResolvedValue({ ok: true, missingVcEvents: ['vc.bot.meeting_invited_v1'], eventModeReady: true });
    h.automate.mockResolvedValue({ ok: true, subscribedEventCount: 3, versionId: 'v1' });
    await ensureVcMeetingEventsSubscribed(APP);
    expect(h.automate).toHaveBeenCalledWith(expect.objectContaining({
      disableQrLogin: true,
      preserveExternalEventMode: true,
    }));
    expect(h.dm).not.toHaveBeenCalled();
    h.automate.mockResolvedValue({ ok: false, reason: 'api_error', message: 'boom' });
    await ensureVcMeetingEventsSubscribed(APP);
    expect(h.dm).toHaveBeenCalledTimes(1);
  });

  it('does not DM a migration hint when external HTTP delivery is intentionally preserved', async () => {
    h.bot = vcBot();
    h.probe.mockResolvedValue({ ok: true, missingVcEvents: ['vc.bot.meeting_invited_v1'], eventModeReady: false });
    h.automate.mockResolvedValue({
      ok: false,
      reason: 'external_http_delivery',
      message: '外部 HTTP 回调已保留，未切换为长连接',
    });
    await ensureVcMeetingEventsSubscribed(APP);

    expect(h.automate).toHaveBeenCalledWith(expect.objectContaining({ preserveExternalEventMode: true }));
    expect(h.dm).not.toHaveBeenCalled();
  });

  it('logs a version stuck in enterprise review as awaiting review, not published', async () => {
    h.bot = vcBot();
    h.probe.mockResolvedValue({ ok: true, missingVcEvents: ['vc.bot.meeting_invited_v1'], eventModeReady: true });
    h.automate.mockResolvedValue({ ok: true, subscribedEventCount: 3, versionId: 'v1', versionPendingReview: true, pendingReviewAppVersion: '1.0.3' });
    const info = vi.spyOn(logger, 'info');
    try {
      await ensureVcMeetingEventsSubscribed(APP);
      const line = info.mock.calls.map(call => String(call[0])).find(message => message.includes('VC events auto-subscribed'))!;
      expect(line).toContain('1.0.3');
      expect(line).not.toMatch(/\bpublished\b/);
    } finally {
      info.mockRestore();
    }
  });

  it('logs a version readback warning as NOT published', async () => {
    h.bot = vcBot();
    h.probe.mockResolvedValue({ ok: true, missingVcEvents: ['vc.bot.meeting_invited_v1'], eventModeReady: true });
    const versionWarning = '版本提交后复查又回到草稿';
    h.automate.mockResolvedValue({ ok: true, subscribedEventCount: 3, versionId: 'v1', versionWarning });
    const warn = vi.spyOn(logger, 'warn');
    try {
      await ensureVcMeetingEventsSubscribed(APP);
      const line = warn.mock.calls.map(call => String(call[0])).find(message => message.includes('VC events auto-subscribed'))!;
      expect(line).toContain('NOT published');
      expect(line).toContain(versionWarning);
    } finally {
      warn.mockRestore();
    }
  });

  it('degrades quietly when the read-only probe fails', async () => {
    h.bot = vcBot();
    h.probe.mockResolvedValue({ ok: false, reason: 'missing_session', message: 'no cached session' });
    await expect(ensureVcMeetingEventsSubscribed(APP)).resolves.toBeUndefined();
    expect(h.automate).not.toHaveBeenCalled();
    expect(h.dm).not.toHaveBeenCalled();
  });

  it('passes approvalDeferredScopes as excludeScopes when auto-subscribing VC events', async () => {
    const deferred = { tenant: ['im:message.group_msg'], user: ['offline_access'] };
    h.bot = vcBot({ approvalDeferredScopes: deferred });
    h.probe.mockResolvedValue({ ok: true, missingVcEvents: ['vc.bot.meeting_invited_v1'], eventModeReady: true });
    h.automate.mockResolvedValue({ ok: true, subscribedEventCount: 3, versionId: 'v1' });
    await ensureVcMeetingEventsSubscribed(APP);
    expect(h.automate).toHaveBeenCalledWith(expect.objectContaining({
      disableQrLogin: true,
      excludeScopes: deferred,
      autoAvoidApproval: true,
    }));
  });

  it('honors autoAvoidApproval=false when auto-subscribing VC events', async () => {
    const deferred = { tenant: ['vc:meeting.bot.join:write'] };
    h.bot = vcBot({ approvalDeferredScopes: deferred, autoAvoidApproval: false });
    stubVcGrants();
    h.probe.mockResolvedValue({ ok: true, missingVcEvents: ['vc.bot.meeting_invited_v1'], eventModeReady: true });
    h.automate.mockResolvedValue({ ok: true, subscribedEventCount: 3, versionId: 'v1' });
    await ensureVcMeetingEventsSubscribed(APP);
    expect(h.automate).toHaveBeenCalledWith(expect.objectContaining({
      autoAvoidApproval: false,
      excludeScopes: deferred,
    }));
  });

  it('keeps historical VC scopes excluded while still repairing event subscriptions', async () => {
    h.bot = vcBot({
      approvalDeferredScopes: { tenant: ['vc:meeting.bot.join:write'] },
    });
    stubVcGrants();
    h.probe.mockResolvedValue({ ok: true, missingVcEvents: ['vc.bot.meeting_invited_v1'], eventModeReady: true });
    h.automate.mockResolvedValue({ ok: true, subscribedEventCount: 3, versionId: 'v1' });
    await ensureVcMeetingEventsSubscribed(APP);
    expect(h.automate).toHaveBeenCalledWith(expect.objectContaining({
      excludeScopes: { tenant: ['vc:meeting.bot.join:write'] },
      autoAvoidApproval: true,
      grantedScopeNames: expect.objectContaining({ tenant: expect.arrayContaining(['vc:meeting.bot.join:write']) }),
    }));
    expect(h.dm).not.toHaveBeenCalled();
  });

  it('skips repeated publishes while a historical deferred VC scope is still ungranted', async () => {
    const deferredScope = 'vc:meeting.bot.join:write';
    h.bot = vcBot({ approvalDeferredScopes: { tenant: [deferredScope] } });
    stubVcGrants([deferredScope]);
    h.probe.mockResolvedValue({ ok: true, missingVcEvents: ['vc.bot.meeting_invited_v1'], eventModeReady: true });

    await ensureVcMeetingEventsSubscribed(APP);
    await ensureVcMeetingEventsSubscribed(APP);

    expect(h.automate).not.toHaveBeenCalled();
    expect(h.dm).not.toHaveBeenCalled();
    expect(h.persistDeferred).not.toHaveBeenCalled();
  });

  it('persists newly deferred VC scopes and reports them as not granted', async () => {
    h.bot = vcBot();
    h.probe.mockResolvedValue({ ok: true, missingVcEvents: ['vc.bot.meeting_invited_v1'], eventModeReady: true });
    h.automate.mockResolvedValue({
      ok: true, scopeCount: 0, skippedScopeCount: 0, privilegeRangeCount: 0,
      subscribedEventCount: 3, versionId: 'v1', approvalAutoPassed: true,
      approvalDeferredScopes: [{
        bucket: 'tenant', name: 'vc:meeting.bot.join:write', isolation: 'exact', group: 'vc_task',
      }],
    });
    const warn = vi.spyOn(logger, 'warn');
    try {
      await ensureVcMeetingEventsSubscribed(APP);
      expect(h.persistDeferred).toHaveBeenCalledWith(
        APP,
        [expect.objectContaining({ name: 'vc:meeting.bot.join:write' })],
        expect.objectContaining({ onCommitted: expect.any(Function) }),
      );
      expect(h.bot.config.approvalDeferredScopes).toEqual({ tenant: ['vc:meeting.bot.join:write'] });
      expect(warn.mock.calls.map(call => String(call[0])).join('\n')).toContain('暂缓');
    } finally {
      warn.mockRestore();
    }
  });
});

describe('checkRequiredScopes — approvalDeferredScopes 保护', () => {
  it('启动自愈跳过已因审批暂缓的缺失权限，不再悄悄补回或给 owner 发审批轰炸', async () => {
    h.bot = makeBot({
      approvalDeferredScopes: {
        tenant: ['im:message.group_msg'],
      },
    });
    stubLark({ granted: [...critical, ...optional].filter(name => name !== 'im:message.group_msg') });
    await checkRequiredScopes(APP);
    expect(h.automate).not.toHaveBeenCalled();
    expect(h.register).not.toHaveBeenCalled();
    expect(h.dm).not.toHaveBeenCalled();
  });

  it('同时缺失「已暂缓权限」与「未暂缓权限」时，只补未暂缓权限并把 excludeScopes 与 autoAvoidApproval 透传给自动化', async () => {
    const deferred = { tenant: ['im:message.group_msg'], user: ['offline_access'] };
    h.bot = makeBot({ approvalDeferredScopes: deferred });
    h.automate.mockResolvedValue({
      ok: true, scopeCount: 1, skippedScopeCount: 0, privilegeRangeCount: 0,
      subscribedEventCount: 0, versionId: 'ver_partial', approvalAutoPassed: true,
    });
    stubLark({
      granted: [...critical, ...optional].filter(
        name => name !== 'im:message.group_msg' && name !== missingCriticalScope,
      ),
    });
    await checkRequiredScopes(APP);
    expect(h.automate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      appId: APP,
      disableQrLogin: true,
      excludeScopes: deferred,
      autoAvoidApproval: true,
    }));
    const requestedManifest = h.automate.mock.calls[0][0].scopeManifest;
    const requestedNames = [...requestedManifest.scopes.tenant, ...requestedManifest.scopes.user];
    expect(requestedNames).toContain(missingCriticalScope);
    expect(requestedNames).not.toContain('im:message.group_msg');
  });

  it('99991672 冷启动当 self_manage 已暂缓时跳过自动补权与确认链接；未暂缓时启用 autoAvoidApproval', async () => {
    h.bot = makeBot({
      approvalDeferredScopes: { tenant: ['application:application:self_manage'] },
    });
    stubLark({ code: 99991672 });
    await checkRequiredScopes(APP);
    expect(h.automate).not.toHaveBeenCalled();
    expect(h.register).not.toHaveBeenCalled();
    expect(h.dm).not.toHaveBeenCalled();

    h.bot = makeBot();
    h.automate.mockResolvedValue({
      ok: true, scopeCount: 2, skippedScopeCount: 0, privilegeRangeCount: 0,
      subscribedEventCount: 0, versionId: 'ver_cold', approvalAutoPassed: true,
    });
    await checkRequiredScopes(APP);
    expect(h.automate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      appId: APP,
      autoAvoidApproval: true,
    }));
  });

  it('官方确认链接兜底（tryAutoFixScopes）按桶扣除已暂缓的双桶权限，不把 deferred user 桶漏回确认链接', async () => {
    // im:chat:read 在默认清单里同属 tenant 和 user 两桶；若仅 user 桶被暂缓，确认链接只申请 tenant 桶
    h.bot = makeBot({
      approvalDeferredScopes: { user: ['im:chat:read'] },
    });
    stubLark({
      granted: [...critical, ...optional].filter(name => name !== 'im:chat:read'),
      approveRepair: true,
    });
    await checkRequiredScopes(APP);
    expect(h.register).toHaveBeenCalledTimes(1);
    const sentBuckets = h.register.mock.lastCall![0].addons.scopes;
    expect(sentBuckets.tenant).toContain('im:chat:read');
    expect(sentBuckets.user).not.toContain('im:chat:read');
  });

  it('persists deferrals from a failed commit outcome before falling back', async () => {
    const deferredScope = 'im:message.group_msg';
    h.automate.mockResolvedValue({
      ok: false,
      reason: 'api_error',
      message: 'commit response lost',
      approvalDeferredScopes: [{ bucket: 'tenant', name: deferredScope, isolation: 'exact', group: 'core_im' }],
    });
    stubLark({ granted: [...critical, ...optional].filter(name => name !== deferredScope) });

    await checkRequiredScopes(APP);

    expect(h.persistDeferred).toHaveBeenCalledWith(
      APP,
      [expect.objectContaining({ name: deferredScope })],
      expect.objectContaining({ onCommitted: expect.any(Function) }),
    );
    expect(h.bot.config.approvalDeferredScopes).toEqual({ tenant: [deferredScope] });
    expect(h.register).not.toHaveBeenCalled();
  });

  it('persists a newly deferred critical scope, reports it as pending, and does not request it again', async () => {
    const deferredScope = 'im:message.group_msg';
    h.bot = makeBot({ approvalDeferredScopes: { user: ['offline_access'] } });
    h.automate.mockResolvedValue({
      ok: true, scopeCount: 0, skippedScopeCount: 0, privilegeRangeCount: 0,
      subscribedEventCount: 0, versionId: 'ver_deferred', approvalAutoPassed: true,
      approvalDeferredScopes: [{ bucket: 'tenant', name: deferredScope, isolation: 'exact', group: 'core_im' }],
    });
    stubLark({ granted: [...critical, ...optional].filter(name => name !== deferredScope) });

    await checkRequiredScopes(APP);

    expect(h.persistDeferred).toHaveBeenCalledWith(
      APP,
      [expect.objectContaining({ bucket: 'tenant', name: deferredScope })],
      expect.objectContaining({ onCommitted: expect.any(Function) }),
    );
    expect(h.bot.config.approvalDeferredScopes).toEqual({ tenant: [deferredScope], user: ['offline_access'] });
    expect(h.register).not.toHaveBeenCalled();
    expect(h.dm).toHaveBeenCalledTimes(1);
    const message = String(h.dm.mock.calls[0][2]);
    expect(message).not.toContain('已自动');
    expect(message).not.toContain('权限已即时生效');
    expect(message).toContain('暂缓');
    expect(message).toContain(deferredScope);
    expect(message).toContain(`https://open.feishu.cn/app/${APP}/auth`);
  });

  it('reports imported and deferred critical scopes separately in a partial success', async () => {
    const deferredScope = 'im:message.group_msg';
    h.automate.mockResolvedValue({
      ok: true, scopeCount: 1, skippedScopeCount: 0, privilegeRangeCount: 0,
      subscribedEventCount: 0, versionId: 'ver_partial_deferral', approvalAutoPassed: true,
      approvalDeferredScopes: [{ bucket: 'tenant', name: deferredScope, isolation: 'exact', group: 'core_im' }],
    });
    stubLark({ granted: [...critical, ...optional].filter(name => name !== deferredScope && name !== missingCriticalScope) });

    await checkRequiredScopes(APP);

    const message = String(h.dm.mock.calls[0][2]);
    expect(message).toContain('1 项权限已导入，1 项权限因需人工审批已暂缓且尚未开通');
    expect(message).toContain(deferredScope);
    expect(message).not.toContain('已自动');
    expect(h.register).not.toHaveBeenCalled();
  });

  it('keeps the deferred outcome visible when persistence fails', async () => {
    const deferredScope = 'im:message.group_msg';
    h.automate.mockResolvedValue({
      ok: true, scopeCount: 0, skippedScopeCount: 0, privilegeRangeCount: 0,
      subscribedEventCount: 0, versionId: 'ver_deferred', approvalAutoPassed: true,
      approvalDeferredScopes: [{ bucket: 'tenant', name: deferredScope, isolation: 'exact', group: 'core_im' }],
    });
    h.persistDeferred.mockResolvedValue({ ok: false, reason: 'disk full' });
    stubLark({ granted: [...critical, ...optional].filter(name => name !== deferredScope) });
    const warn = vi.spyOn(logger, 'warn');
    try {
      await checkRequiredScopes(APP);
      expect(h.bot.config.approvalDeferredScopes).toBeUndefined();
      expect(h.register).not.toHaveBeenCalled();
      expect(String(h.dm.mock.calls[0][2])).toContain('disk full');
      expect(warn.mock.calls.map(call => String(call[0])).join('\n')).toContain('disk full');
    } finally {
      warn.mockRestore();
    }
  });

  it('autoAvoidApproval=false 时启动自愈透传 autoAvoidApproval: false，不触发草稿态二分避开', async () => {
    h.bot = makeBot({ autoAvoidApproval: false });
    h.automate.mockResolvedValue({
      ok: true, scopeCount: 1, skippedScopeCount: 0, privilegeRangeCount: 0,
      subscribedEventCount: 0, versionId: 'ver_optout', approvalAutoPassed: false,
    });
    stubLark({ granted: [...critical, ...optional].filter(name => name !== missingCriticalScope) });
    await checkRequiredScopes(APP);
    expect(h.automate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      appId: APP,
      autoAvoidApproval: false,
    }));
  });
});

describe('checkRequiredScopes — 邮箱/手机号身份条目依赖的通讯录权限', () => {
  // 邮箱/手机号 → open_id 走 batch_get_id，需要这项 tenant 权限（外部协议值）。
  const USER_ID_LOOKUP = 'contact:user.id:readonly';
  const defaultGranted = () => [...critical, ...optional];

  function stubGatedAppInfo(granted: string[]) {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const fetchMock = vi.fn(async (url: string) => {
      if (String(url).includes('tenant_access_token')) return Response.json({ code: 0, tenant_access_token: 't' });
      await gate;
      return Response.json({ code: 0, data: { app: {
        scopes: granted.map(scope => ({ scope, token_types: ['tenant', 'user'] })),
      } } });
    });
    vi.stubGlobal('fetch', fetchMock);
    return { fetchMock, release };
  }

  const successfulWebFix = () => ({
    ok: true, scopeCount: 1, skippedScopeCount: 0, privilegeRangeCount: 0,
    subscribedEventCount: 0, versionId: 'ver_lookup', approvalAutoPassed: true,
  });

  it.each([
    ['邮箱 owner', { allowedUsers: ['owner@example.com'] }],
    ['手机号 owner', { allowedUsers: ['13011112222'] }],
    ['黑名单里的邮箱', { allowedUsers: ['on_owner'], blockedUsers: ['blocked@example.com'] }],
  ])('%s 缺该权限时启动自检按关键权限申请它', async (_label, identity) => {
    h.bot = makeBot(identity);
    stubLark({ granted: defaultGranted(), approveRepair: true });
    await checkRequiredScopes(APP);
    // 先尝试网页静默补齐（无登录态时失败），再走官方确认链接，只申请缺的这一项。
    expect(h.automate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ appId: APP, disableQrLogin: true }));
    expect(requested()).toEqual([USER_ID_LOOKUP]);
    expect(h.dm.mock.calls[0]?.slice(0, 3)).toEqual([APP, 'ou_admin', expect.stringContaining(link)]);
  });

  it('邮箱 owner 有有效网页登录态时把该权限并入静默补齐的导入清单', async () => {
    h.bot = makeBot({ allowedUsers: ['owner@example.com'] });
    h.automate.mockResolvedValue({
      ok: true, scopeCount: 1, skippedScopeCount: 0, privilegeRangeCount: 0,
      subscribedEventCount: 0, versionId: 'ver_lookup', approvalAutoPassed: true,
    });
    stubLark({ granted: defaultGranted() });
    await checkRequiredScopes(APP);
    expect(h.automate).toHaveBeenCalledOnce();
    expect(h.automate.mock.calls[0][0].scopeManifest.scopes.tenant).toContain(USER_ID_LOOKUP);
    expect(h.register).not.toHaveBeenCalled();
  });

  it('自检 API 被拒（99991672）时，邮箱 owner 的静默补齐也带上该权限', async () => {
    h.bot = makeBot({ allowedUsers: ['owner@example.com'] });
    h.automate.mockResolvedValue({
      ok: true, scopeCount: 3, skippedScopeCount: 0, privilegeRangeCount: 0,
      subscribedEventCount: 0, versionId: 'ver_self', approvalAutoPassed: true,
    });
    stubLark({ code: 99991672 });
    await checkRequiredScopes(APP);
    expect(h.automate.mock.calls[0][0].scopeManifest.scopes.tenant).toContain(USER_ID_LOOKUP);
  });

  it('只用 ou_/on_ 的 bot 不因缺该权限补权、发版或打扰 owner', async () => {
    h.bot = makeBot({ allowedUsers: ['ou_admin', 'on_teammate'], blockedUsers: ['on_blocked'] });
    stubLark({ granted: defaultGranted() });
    for (let check = 0; check < 2; check++) await checkRequiredScopes(APP);
    expect(h.automate).not.toHaveBeenCalled();
    expect(h.register).not.toHaveBeenCalled();
    expect(h.dm).not.toHaveBeenCalled();
  });

  it('邮箱 owner 已开通该权限时无需补权', async () => {
    h.bot = makeBot({ allowedUsers: ['owner@example.com'] });
    stubLark({ granted: [...defaultGranted(), USER_ID_LOOKUP] });
    await checkRequiredScopes(APP);
    expect(h.automate).not.toHaveBeenCalled();
    expect(h.register).not.toHaveBeenCalled();
    expect(h.dm).not.toHaveBeenCalled();
  });

  it('app-info 等待中同一 owner 从 email 改为 ou_ 后中止旧代补权', async () => {
    h.bot = makeBot({ allowedUsers: ['owner@example.com'] });
    h.automate.mockResolvedValue(successfulWebFix());
    const gated = stubGatedAppInfo(defaultGranted());
    const pending = checkRequiredScopes(APP);
    await vi.waitFor(() => expect(gated.fetchMock).toHaveBeenCalledTimes(2));

    h.bot.config.allowedUsers = ['ou_admin'];
    gated.release();
    await pending;

    expect(h.automate).not.toHaveBeenCalled();
    expect(h.register).not.toHaveBeenCalled();
    expect(h.dm).not.toHaveBeenCalled();
  });

  it('app-info 等待中从 ou_ 改为 email 后，新代入口不被旧代去重且完成补权', async () => {
    h.bot = makeBot({ allowedUsers: ['ou_admin'] });
    h.automate.mockResolvedValue(successfulWebFix());
    const gated = stubGatedAppInfo(defaultGranted());
    const stale = checkRequiredScopes(APP);
    await vi.waitFor(() => expect(gated.fetchMock).toHaveBeenCalledTimes(2));

    h.bot.config.allowedUsers = ['owner@example.com'];
    const current = checkRequiredScopes(APP);
    await vi.waitFor(() => expect(gated.fetchMock).toHaveBeenCalledTimes(4));
    gated.release();
    await Promise.all([stale, current]);

    expect(h.automate).toHaveBeenCalledOnce();
    expect(h.automate.mock.calls[0][0].scopeManifest.scopes.tenant).toContain(USER_ID_LOOKUP);
  });

  it('网页修复等待中身份代际翻转会取消旧信号且不发送旧代成功 DM', async () => {
    h.bot = makeBot({ allowedUsers: ['owner@example.com'] });
    stubLark({ granted: defaultGranted() });
    let releaseWeb!: () => void;
    const webGate = new Promise<void>(resolve => { releaseWeb = resolve; });
    h.automate.mockImplementationOnce(async () => {
      await webGate;
      return {
        ...successfulWebFix(),
        approvalDeferredScopes: [{ name: USER_ID_LOOKUP, bucket: 'tenant', desc: 'lookup' }],
      };
    });
    const stale = checkRequiredScopes(APP);
    await vi.waitFor(() => expect(h.automate).toHaveBeenCalledOnce());

    h.bot.config.allowedUsers = ['ou_admin'];
    const current = checkRequiredScopes(APP);
    await current;
    expect(h.automate.mock.calls[0][0].signal.aborted).toBe(true);
    releaseWeb();
    await stale;

    expect(h.automate).toHaveBeenCalledOnce();
    expect(h.register).not.toHaveBeenCalled();
    expect(h.persistDeferred).not.toHaveBeenCalled();
    expect(h.dm).not.toHaveBeenCalled();
  });

  it('旧代审批暂缓在落盘等待窗失效后不污染后续 email 修复', async () => {
    h.bot = makeBot({ allowedUsers: ['owner@example.com'] });
    stubLark({ granted: defaultGranted() });
    h.automate.mockResolvedValue({
      ...successfulWebFix(),
      approvalDeferredScopes: [{ name: USER_ID_LOOKUP, bucket: 'tenant', desc: 'lookup' }],
    });
    let persistStarted!: () => void;
    const persistStart = new Promise<void>(resolve => { persistStarted = resolve; });
    let releasePersist!: () => void;
    const persistGate = new Promise<void>(resolve => { releasePersist = resolve; });
    h.persistDeferred.mockImplementationOnce(async (_appId, scopes, options) => {
      persistStarted();
      await persistGate;
      if ((await options?.isCurrent?.()) === false) return { ok: false, reason: 'stale_generation' };
      const buckets = { tenant: scopes.filter(s => s.bucket === 'tenant').map(s => s.name).sort() };
      await options?.onCommitted?.(buckets);
      return { ok: true, buckets };
    });

    const stale = checkRequiredScopes(APP);
    try {
      await persistStart;
      h.bot.config.allowedUsers = ['ou_admin'];
      await checkRequiredScopes(APP);
      releasePersist();
      await stale;
      expect(h.bot.config.approvalDeferredScopes).toBeUndefined();

      h.bot.config.allowedUsers = ['owner@example.com'];
      await checkRequiredScopes(APP);
      expect(h.automate).toHaveBeenCalledTimes(2);
    } finally {
      releasePersist();
      await stale;
    }
  });

  it('网页修复失败等待中移除 email 后不再进入官方确认流程', async () => {
    h.bot = makeBot({ allowedUsers: ['owner@example.com'] });
    stubLark({ granted: defaultGranted(), approveRepair: true });
    let releaseWeb!: () => void;
    const webGate = new Promise<void>(resolve => { releaseWeb = resolve; });
    h.automate.mockImplementationOnce(async () => {
      await webGate;
      return { ok: false, reason: 'missing_session', message: 'no cached session' };
    });
    const pending = checkRequiredScopes(APP);
    await vi.waitFor(() => expect(h.automate).toHaveBeenCalledOnce());

    h.bot.config.allowedUsers = ['ou_admin'];
    releaseWeb();
    await pending;

    expect(h.register).not.toHaveBeenCalled();
    expect(h.dm).not.toHaveBeenCalled();
  });

  it('冷启动 resolved admin 为空时确认链接发送到静态 ownerOpenId', async () => {
    h.bot = makeBot({ allowedUsers: ['owner@example.com'], ownerOpenId: 'ou_static_owner' });
    h.bot.resolvedAllowedUsers = [];
    stubLark({ granted: defaultGranted(), approveRepair: true });

    await checkRequiredScopes(APP);

    expect(h.register).toHaveBeenCalledOnce();
    expect(requested()).toEqual([USER_ID_LOOKUP]);
    expect(h.dm.mock.calls[0]?.slice(0, 3)).toEqual([
      APP, 'ou_static_owner', expect.stringContaining(link),
    ]);
  });

  it('静态通知 owner 在等待发送期间变化时旧代失效并改投新 owner', async () => {
    h.bot = makeBot({ allowedUsers: ['owner@example.com'], ownerOpenId: 'ou_old_static' });
    h.bot.resolvedAllowedUsers = [];
    stubLark({ code: 99991672 });
    h.register.mockResolvedValue({ ok: false, reason: 'network_error' });
    const delivered: string[] = [];
    let oldStarted!: () => void;
    const oldStart = new Promise<void>(resolve => { oldStarted = resolve; });
    let releaseOld!: () => void;
    const oldGate = new Promise<void>(resolve => { releaseOld = resolve; });
    h.dm.mockImplementation(async (...args: any[]) => {
      args[6]?.beforeWrite?.();
      delivered.push(args[1]);
    }).mockImplementationOnce(async (...args: any[]) => {
      oldStarted();
      await oldGate;
      await args[6]?.beforeWrite?.();
      delivered.push(args[1]);
    });

    const stale = checkRequiredScopes(APP);
    try {
      await oldStart;
      h.bot.config.ownerOpenId = 'ou_new_static';
      await checkRequiredScopes(APP);
      releaseOld();
      await stale;
      expect(delivered).toEqual(['ou_new_static']);
    } finally {
      releaseOld();
      await stale;
    }
  });

  it('冷启动无任何收件人时 daemon 日志包含可操作的权限深链', async () => {
    h.bot = makeBot({ allowedUsers: ['owner@example.com'] });
    h.bot.resolvedAllowedUsers = [];
    stubLark({ granted: defaultGranted() });
    const warn = vi.spyOn(logger, 'warn');
    try {
      await checkRequiredScopes(APP);

      expect(h.register).not.toHaveBeenCalled();
      expect(h.dm).not.toHaveBeenCalled();
      const deepLink = buildScopeDeepLink(APP, USER_ID_LOOKUP, 'feishu');
      expect(warn.mock.calls.some(args => String(args[0]).includes(deepLink))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });
});
