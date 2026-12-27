import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BotOnboardingManager,
  MAX_TERMINAL_ONBOARDING_JOBS,
  sanitizeOnboardingExternalUrl,
} from '../src/dashboard/bot-onboarding.js';
import {
  BOT_BASELINE_APP_EVENTS,
  BOT_BASELINE_CALLBACKS,
  type OpenPlatformAutomationResult,
} from '../src/setup/open-platform-automation.js';
import {
  HostedEnrollmentError,
  type HostedBotEnrollmentRequest,
  type HostedBotEnrollmentResult,
} from '../src/im/lark/hosted/hosted-enrollment.js';

const MANAGED_VERIFIED_EVENT_COUNT = BOT_BASELINE_APP_EVENTS.length + BOT_BASELINE_CALLBACKS.length;

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function autoOk(extra: Partial<OpenPlatformAutomationResult> = {}): OpenPlatformAutomationResult {
  return {
    ok: true,
    sessionFile: 'mem',
    sessionSource: 'cached',
    cookieCount: 1,
    scopeCount: 9,
    skippedScopeCount: 0,
    subscribedEventCount: MANAGED_VERIFIED_EVENT_COUNT,
    missingVcEvents: [],
    eventModeReady: true,
    redirectConfigured: true,
    privilegeRangeCount: 0,
    versionId: '1.0.0',
    eventMode: 4,
    verifiedEventCount: MANAGED_VERIFIED_EVENT_COUNT,
    ...extra,
  };
}

function hostedRequest(appId: string): HostedBotEnrollmentRequest {
  return {
    platformUrl: 'https://platform.example.com',
    hostedBotId: `hb_${appId}`,
    appId,
    brand: 'feishu',
    enrollmentCode: 'code_once',
    generation: 1,
    incarnation: 1,
    mode: 'ws',
    authMode: 'client_assertion',
  };
}

let tmpDir: string;
let botsJsonPath: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'botmux-onboard-hardening-'));
  botsJsonPath = join(tmpDir, 'bots.json');
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('sanitizeOnboardingExternalUrl', () => {
  it('accepts https URLs and rejects unsafe schemes, credentials, and control characters', () => {
    expect(sanitizeOnboardingExternalUrl('https://open.feishu.cn/scan-me?a=1#b'))
      .toBe('https://open.feishu.cn/scan-me?a=1#b');
    expect(sanitizeOnboardingExternalUrl('  https://platform.example.com/handoff?c=1  '))
      .toBe('https://platform.example.com/handoff?c=1');

    // Disallowed protocols
    expect(sanitizeOnboardingExternalUrl('javascript:alert(1)')).toBeUndefined();
    expect(sanitizeOnboardingExternalUrl('JAVASCRIPT:alert(1)')).toBeUndefined();
    expect(sanitizeOnboardingExternalUrl('data:text/html,<script>alert(1)</script>')).toBeUndefined();
    expect(sanitizeOnboardingExternalUrl('file:///etc/passwd')).toBeUndefined();
    expect(sanitizeOnboardingExternalUrl('vbscript:msgbox(1)')).toBeUndefined();
    expect(sanitizeOnboardingExternalUrl('http://example.com/handoff')).toBeUndefined();
    expect(sanitizeOnboardingExternalUrl('http://127.0.0.1:8080/handoff')).toBeUndefined();

    // Embedded credentials
    expect(sanitizeOnboardingExternalUrl('https://user:pass@open.feishu.cn/scan')).toBeUndefined();
    expect(sanitizeOnboardingExternalUrl('https://user@open.feishu.cn/scan')).toBeUndefined();
    expect(sanitizeOnboardingExternalUrl('https://:pass@open.feishu.cn/scan')).toBeUndefined();

    // Control characters (including leading/trailing CR/LF/TAB and NUL)
    expect(sanitizeOnboardingExternalUrl('https://open.feishu.cn/scan\r\nX-Injected: 1')).toBeUndefined();
    expect(sanitizeOnboardingExternalUrl('https://open.feishu.cn/scan\x00')).toBeUndefined();
    expect(sanitizeOnboardingExternalUrl('\thttps://open.feishu.cn/scan')).toBeUndefined();
    expect(sanitizeOnboardingExternalUrl('https://open.feishu.cn/scan\n')).toBeUndefined();

    // Non-string / empty / malformed
    expect(sanitizeOnboardingExternalUrl('')).toBeUndefined();
    expect(sanitizeOnboardingExternalUrl('   ')).toBeUndefined();
    expect(sanitizeOnboardingExternalUrl(null)).toBeUndefined();
    expect(sanitizeOnboardingExternalUrl(undefined)).toBeUndefined();
    expect(sanitizeOnboardingExternalUrl('not a url')).toBeUndefined();
  });

  it('allows loopback http only when allowLoopbackHttp is explicitly enabled', () => {
    expect(sanitizeOnboardingExternalUrl('http://127.0.0.1:3000/handoff', { allowLoopbackHttp: true }))
      .toBe('http://127.0.0.1:3000/handoff');
    expect(sanitizeOnboardingExternalUrl('http://localhost:8080/handoff?k=1', { allowLoopbackHttp: true }))
      .toBe('http://localhost:8080/handoff?k=1');
    expect(sanitizeOnboardingExternalUrl('http://[::1]:3000/handoff', { allowLoopbackHttp: true }))
      .toBe('http://[::1]:3000/handoff');

    // Non-loopback http hosts remain rejected even with allowLoopbackHttp: true
    expect(sanitizeOnboardingExternalUrl('http://example.com/handoff', { allowLoopbackHttp: true }))
      .toBeUndefined();
    expect(sanitizeOnboardingExternalUrl('http://0.0.0.0:3000/handoff', { allowLoopbackHttp: true }))
      .toBeUndefined();
    expect(sanitizeOnboardingExternalUrl('http://127.0.0.1.evil.com/handoff', { allowLoopbackHttp: true }))
      .toBeUndefined();
    expect(sanitizeOnboardingExternalUrl('http://user:pass@127.0.0.1:3000/handoff', { allowLoopbackHttp: true }))
      .toBeUndefined();
  });
});

describe('BotOnboardingManager concurrency serialization and anti-regression', () => {
  it('serializes concurrent submitOwner calls per job and blocks duplicate writes', async () => {
    const ownerCheck = deferred<string[]>();
    const detectUnusableOwners = vi.fn(() => ownerCheck.promise);
    const startBotLive = vi.fn(async () => ({ ok: true }));

    const mgr = new BotOnboardingManager({
      botsJsonPath,
      registerApp: async () => ({
        ok: true,
        appId: 'cli_submit_race',
        appSecret: 'secret-race',
        brand: 'feishu',
      }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async () => autoOk(),
      detectUnusableOwners,
      startBotLive,
    });

    const job = mgr.start({ registrationMode: 'compat', workingDir: tmpDir });
    await job.done;
    expect(mgr.get(job.id)?.status).toBe('needs_owner');

    const first = mgr.submitOwner(job.id, ['owner1@example.com']);
    const second = mgr.submitOwner(job.id, ['owner2@example.com']);

    await expect(second).resolves.toMatchObject({ ok: false, error: 'owner_submission_in_flight' });
    expect(detectUnusableOwners).toHaveBeenCalledTimes(1);

    ownerCheck.resolve([]);
    await expect(first).resolves.toEqual({ ok: true });
    expect(startBotLive).toHaveBeenCalledTimes(1);

    const persisted = JSON.parse(readFileSync(botsJsonPath, 'utf-8'));
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({
      larkAppId: 'cli_submit_race',
      allowedUsers: ['owner1@example.com'],
    });
  });

  it('releases the submitOwner lock after a rejected check and rejects stale transitions after cancel', async () => {
    const firstCheck = deferred<string[]>();
    const detectUnusableOwners = vi.fn()
      .mockImplementationOnce(() => firstCheck.promise)
      .mockResolvedValueOnce([]);

    const mgr = new BotOnboardingManager({
      botsJsonPath,
      registerApp: async () => ({
        ok: true,
        appId: 'cli_submit_retry',
        appSecret: 'secret-retry',
        brand: 'feishu',
      }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async () => autoOk(),
      detectUnusableOwners,
    });

    const job = mgr.start({ registrationMode: 'compat', workingDir: tmpDir });
    await job.done;

    const bad = mgr.submitOwner(job.id, ['bad@example.com']);
    firstCheck.resolve(['bad@example.com']);
    await expect(bad).resolves.toMatchObject({ ok: false, error: 'unusable_owner' });

    // Lock must be released so a subsequent valid submission succeeds.
    await expect(mgr.submitOwner(job.id, ['good@example.com'])).resolves.toEqual({ ok: true });
    expect(mgr.get(job.id)?.status).toBe('completed');
  });

  it('rejects concurrent submitOwner during hosted handoff transition and aborts if cancelled mid-check', async () => {
    const ownerCheck = deferred<string[]>();
    const handoffGate = deferred<{ handoffUrl: string; expiresAt: string }>();
    const createHostedHandoff = vi.fn(() => handoffGate.promise);

    const mgr = new BotOnboardingManager({
      botsJsonPath,
      createApp: async () => ({
        ok: true,
        appId: 'cli_hosted_owner_race',
        appSecret: '',
        brand: 'feishu',
        keylessTspRequired: true,
      }),
      automateOpenPlatform: async () => autoOk(),
      detectUnusableOwners: () => ownerCheck.promise,
      createHostedHandoff,
    });

    const job = mgr.start({ sessionMode: 'reuse', workingDir: tmpDir });
    await job.done;
    expect(mgr.get(job.id)?.status).toBe('needs_owner');

    const first = mgr.submitOwner(job.id, ['owner@example.com']);
    ownerCheck.resolve([]);
    for (let i = 0; i < 100 && createHostedHandoff.mock.calls.length < 1; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 1));
    }

    // While prepareHostedHandoff is still in flight, a duplicate submitOwner must fail closed.
    await expect(mgr.submitOwner(job.id, ['other@example.com'])).resolves.toMatchObject({
      ok: false,
      error: 'owner_submission_in_flight',
    });

    handoffGate.resolve({
      handoffUrl: 'https://platform.example.com/hosted-bots?claimId=ok1',
      expiresAt: '2026-12-30T00:00:00Z',
    });
    await expect(first).resolves.toEqual({ ok: true });
    expect(createHostedHandoff).toHaveBeenCalledTimes(1);
    expect(mgr.get(job.id)?.status).toBe('needs_hosted_enrollment');

    // Also verify cancelling while detectUnusableOwners is parked fails closed without persisting.
    const cancelCheck = deferred<string[]>();
    const mgr2 = new BotOnboardingManager({
      botsJsonPath,
      registerApp: async () => ({
        ok: true,
        appId: 'cli_owner_cancel_mid',
        appSecret: 'sec-cancel',
        brand: 'feishu',
      }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async () => autoOk(),
      detectUnusableOwners: () => cancelCheck.promise,
    });
    const job2 = mgr2.start({ registrationMode: 'compat', workingDir: tmpDir });
    await job2.done;
    const submitting = mgr2.submitOwner(job2.id, ['owner@example.com']);
    expect(mgr2.cancel(job2.id)).toMatchObject({ ok: true });
    cancelCheck.resolve([]);
    await expect(submitting).resolves.toMatchObject({ ok: false, error: 'onboarding_cancelled' });
    expect(existsSync(botsJsonPath)).toBe(false);
  });

  it('does not regress a completed hosted job when an in-flight prepareHostedHandoff rejects late', async () => {
    let clock = 10_000;
    const handoffGate = deferred<{ handoffUrl: string; expiresAt: string }>();
    const mgr = new BotOnboardingManager({
      botsJsonPath,
      now: () => {
        clock += 10;
        return clock;
      },
      createApp: async () => ({
        ok: true,
        appId: 'cli_handoff_race',
        appSecret: '',
        brand: 'feishu',
        keylessTspRequired: true,
        sessionIdentity: { email: 'owner@example.com' },
      }),
      automateOpenPlatform: async () => autoOk(),
      createHostedHandoff: () => handoffGate.promise,
      applyHostedEnrollment: async (request, local): Promise<HostedBotEnrollmentResult> => {
        const record = {
          ...(local?.createBot ?? {}),
          larkAppId: request.appId,
          larkTransport: {
            mode: 'hosted' as const,
            platformUrl: request.platformUrl,
            hostedBotId: request.hostedBotId,
          },
        };
        writeFileSync(botsJsonPath, JSON.stringify([record], null, 2));
        local?.onCommitted?.();
        return {
          ok: true,
          appId: request.appId,
          hostedBotId: request.hostedBotId,
          transportMode: 'hosted',
          restarted: true,
        };
      },
    });

    const job = mgr.start({ sessionMode: 'reuse', workingDir: tmpDir });
    for (let i = 0; i < 100 && mgr.get(job.id)?.status !== 'needs_hosted_enrollment'; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 1));
    }
    expect(mgr.get(job.id)?.status).toBe('needs_hosted_enrollment');

    // Platform apply settles the job while prepareHostedHandoff is still awaiting createHostedHandoff.
    await mgr.applyHostedEnrollment(hostedRequest('cli_handoff_race'));
    const completedSnap = mgr.get(job.id)!;
    expect(completedSnap.status).toBe('completed');

    // Remove the bot row afterwards so get() cannot mask a regression by re-completing from bots.json.
    writeFileSync(botsJsonPath, '[]');

    // Now the stale handoff promise rejects; catch must not regress status or touch updatedAt.
    handoffGate.reject(new Error('late handoff timeout'));
    await job.done;

    const afterSnap = mgr.get(job.id)!;
    expect(afterSnap).toMatchObject({
      status: 'completed',
      transportMode: 'hosted',
      hostedBotId: 'hb_cli_handoff_race',
      updatedAt: completedSnap.updatedAt,
    });
    expect(afterSnap.error).toBeUndefined();
    expect(existsSync(`${botsJsonPath}.onboarding-pending.json`)).toBe(false);
  });

  it('rejects retryHostedEnrollment fail-closed when applyHostedEnrollment is in flight before or after readExistingApp', async () => {
    const readGate = deferred<any>();
    const applyGate = deferred<HostedBotEnrollmentResult>();
    const readExistingApp = vi.fn(() => readGate.promise);
    const createHostedHandoff = vi.fn(async () => ({
      handoffUrl: 'https://platform.example.com/hosted-bots?claimId=ok',
      expiresAt: '2026-12-30T00:00:00Z',
    }));

    const mgr = new BotOnboardingManager({
      botsJsonPath,
      createApp: async () => ({
        ok: true,
        appId: 'cli_retry_apply_race',
        appSecret: '',
        brand: 'feishu',
        keylessTspRequired: true,
        sessionIdentity: { email: 'owner@example.com' },
      }),
      readExistingApp,
      automateOpenPlatform: async () => autoOk(),
      createHostedHandoff,
      applyHostedEnrollment: () => applyGate.promise,
    });

    const job = mgr.start({ sessionMode: 'reuse', workingDir: tmpDir });
    await job.done;
    expect(mgr.get(job.id)?.status).toBe('needs_hosted_enrollment');
    expect(createHostedHandoff).toHaveBeenCalledTimes(1);

    // Phase 1: retry enters readExistingApp first, then apply starts mid-flight.
    const retryAfterRead = mgr.retryHostedEnrollment(job.id);
    for (let i = 0; i < 100 && readExistingApp.mock.calls.length < 1; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 1));
    }
    const applyPromise = mgr.applyHostedEnrollment(hostedRequest('cli_retry_apply_race'));

    // Phase 2: another retry arrives while apply is already in flight -> rejected before readExistingApp.
    await expect(mgr.retryHostedEnrollment(job.id)).resolves.toMatchObject({
      ok: false,
      error: 'hosted_apply_in_flight',
    });
    expect(readExistingApp).toHaveBeenCalledTimes(1);

    // Phase 1 resumes after readExistingApp -> must also fail closed with hosted_apply_in_flight.
    readGate.resolve({
      ok: true,
      appId: 'cli_retry_apply_race',
      appSecret: '',
      brand: 'feishu',
      keylessTspRequired: true,
    });
    await expect(retryAfterRead).resolves.toMatchObject({
      ok: false,
      error: 'hosted_apply_in_flight',
    });
    expect(createHostedHandoff).toHaveBeenCalledTimes(1);

    applyGate.reject(new HostedEnrollmentError('enrollment_exchange_failed', 'boom', 502));
    await expect(applyPromise).rejects.toMatchObject({ code: 'enrollment_exchange_failed' });
  });

  it('does not resurrect pending owner draft in applyHostedEnrollment catch when the job was cancelled', async () => {
    const applyGate = deferred<HostedBotEnrollmentResult>();
    const mgr = new BotOnboardingManager({
      botsJsonPath,
      createApp: async () => ({
        ok: true,
        appId: 'cli_apply_cancel_race',
        appSecret: '',
        brand: 'feishu',
        keylessTspRequired: true,
        sessionIdentity: { email: 'owner@example.com' },
      }),
      automateOpenPlatform: async () => autoOk(),
      createHostedHandoff: async () => ({
        handoffUrl: 'https://platform.example.com/hosted-bots?claimId=c1',
        expiresAt: '2026-12-30T00:00:00Z',
      }),
      applyHostedEnrollment: () => applyGate.promise,
    });

    const job = mgr.start({ sessionMode: 'reuse', workingDir: tmpDir });
    await job.done;
    expect(existsSync(`${botsJsonPath}.onboarding-pending.json`)).toBe(true);

    const applyPromise = mgr.applyHostedEnrollment(hostedRequest('cli_apply_cancel_race'));
    expect(mgr.cancel(job.id)).toMatchObject({ ok: true, job: { status: 'failed', error: 'cancelled' } });
    expect(existsSync(`${botsJsonPath}.onboarding-pending.json`)).toBe(false);

    // Non-OnboardingCancelledError rejection must not restore the cancelled pending draft.
    applyGate.reject(new HostedEnrollmentError('enrollment_exchange_failed', 'network error', 502));
    await expect(applyPromise).rejects.toMatchObject({ code: 'enrollment_exchange_failed' });

    expect(mgr.get(job.id)).toMatchObject({ status: 'failed', error: 'cancelled' });
    expect(existsSync(`${botsJsonPath}.onboarding-pending.json`)).toBe(false);

    const reopened = new BotOnboardingManager({ botsJsonPath });
    expect(reopened.get(job.id)).toBeUndefined();
  });
});

describe('BotOnboardingManager create-only persistBot under lock', () => {
  it('fails closed on TOCTOU duplicate larkAppId during run() without overwriting existing bot', async () => {
    const autoGate = deferred<OpenPlatformAutomationResult>();
    const startBotLive = vi.fn(async () => ({ ok: true }));

    const mgr = new BotOnboardingManager({
      botsJsonPath,
      createApp: async () => ({
        ok: true,
        appId: 'cli_toctou_run',
        appSecret: 'new-secret',
        brand: 'feishu',
        sessionIdentity: { email: 'new@example.com' },
      }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: () => autoGate.promise,
      startBotLive,
    });

    const job = mgr.start({ sessionMode: 'reuse', workingDir: tmpDir });
    for (let i = 0; i < 100 && mgr.get(job.id)?.status !== 'configuring_permissions'; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 1));
    }

    // Concurrent writer commits the same larkAppId before persistBot runs.
    writeFileSync(botsJsonPath, JSON.stringify([
      {
        larkAppId: 'cli_toctou_run',
        larkAppSecret: 'original-secret',
        allowedUsers: ['original@example.com'],
      },
    ], null, 2));

    autoGate.resolve(autoOk());
    await job.done;

    expect(mgr.get(job.id)).toMatchObject({
      status: 'failed',
      error: 'duplicate_app',
    });
    expect(startBotLive).not.toHaveBeenCalled();

    const persisted = JSON.parse(readFileSync(botsJsonPath, 'utf-8'));
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({
      larkAppId: 'cli_toctou_run',
      larkAppSecret: 'original-secret',
      allowedUsers: ['original@example.com'],
    });
  });

  it('returns duplicate_app from submitOwner without overwriting an existing bot added concurrently', async () => {
    const startBotLive = vi.fn(async () => ({ ok: true }));

    const mgr = new BotOnboardingManager({
      botsJsonPath,
      registerApp: async () => ({
        ok: true,
        appId: 'cli_toctou_owner',
        appSecret: 'new-owner-secret',
        brand: 'feishu',
      }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async () => autoOk(),
      detectUnusableOwners: async () => [],
      startBotLive,
    });

    const job = mgr.start({ registrationMode: 'compat', workingDir: tmpDir });
    await job.done;
    expect(mgr.get(job.id)?.status).toBe('needs_owner');

    writeFileSync(botsJsonPath, JSON.stringify([
      {
        larkAppId: 'cli_toctou_owner',
        larkAppSecret: 'existing-secret',
        allowedUsers: ['existing@example.com'],
      },
    ], null, 2));

    const result = await mgr.submitOwner(job.id, ['late@example.com']);
    expect(result).toMatchObject({
      ok: false,
      error: 'duplicate_app',
    });
    expect(result.message).toContain('cli_toctou_owner');
    expect(startBotLive).not.toHaveBeenCalled();

    const persisted = JSON.parse(readFileSync(botsJsonPath, 'utf-8'));
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({
      larkAppId: 'cli_toctou_owner',
      larkAppSecret: 'existing-secret',
      allowedUsers: ['existing@example.com'],
    });
  });
});

describe('BotOnboardingManager URL allowlist and runtime secret redaction', () => {
  it('blocks unsafe hosted handoffUrl with invalid_enrollment_response and keeps hostedHandoffUrl unset', async () => {
    for (const badUrl of [
      'javascript:alert(1)',
      'http://evil.example.com/hosted-bots?claimId=1',
      'https://user:pass@platform.example.com/hosted-bots?claimId=1',
      'https://platform.example.com/hosted-bots\r\nX-Test: 1',
    ]) {
      const mgr = new BotOnboardingManager({
        botsJsonPath,
        createApp: async () => ({
          ok: true,
          appId: 'cli_bad_handoff',
          appSecret: '',
          brand: 'feishu',
          keylessTspRequired: true,
          sessionIdentity: { email: 'owner@example.com' },
        }),
        automateOpenPlatform: async () => autoOk(),
        createHostedHandoff: async () => ({
          handoffUrl: badUrl,
          expiresAt: '2026-12-30T00:00:00Z',
        }),
      });

      const job = mgr.start({ sessionMode: 'reuse', workingDir: tmpDir });
      await job.done;

      const snap = mgr.get(job.id)!;
      expect(snap.status).toBe('needs_hosted_enrollment');
      expect(snap.error).toBe('invalid_enrollment_response');
      expect(snap.hostedHandoffUrl).toBeUndefined();
      expect(snap.hostedClaimExpiresAt).toBeUndefined();
    }
  });

  it('blocks unsafe SDK QR URLs without calling renderQrDataUrl or exposing qrUrl', async () => {
    const renderQrDataUrl = vi.fn(() => 'data:image/svg+xml;base64,qr');
    let observedAbort = false;

    const mgr = new BotOnboardingManager({
      botsJsonPath,
      renderQrDataUrl,
      registerApp: async opts => {
        opts?.onQRCodeReady?.({ url: 'javascript:alert(document.cookie)', expireIn: 300 });
        observedAbort = opts?.signal?.aborted === true;
        return {
          ok: true,
          appId: 'cli_bad_qr',
          appSecret: 'should-never-persist',
          brand: 'feishu',
          userOpenId: 'ou_1',
        };
      },
    });

    const job = mgr.start({ registrationMode: 'compat', workingDir: tmpDir });
    await job.done;

    const snap = mgr.get(job.id)!;
    expect(snap.status).toBe('failed');
    expect(snap.qrUrl).toBeUndefined();
    expect(snap.qrDataUrl).toBeUndefined();
    expect(renderQrDataUrl).not.toHaveBeenCalled();
    expect(observedAbort).toBe(true);
    expect(existsSync(botsJsonPath)).toBe(false);
  });

  it('redacts runtime result.appSecret from validateCredentials failure in web and compat flows', async () => {
    const runtimeSecret = 'runtime-secret-leak-98765';
    const mgr = new BotOnboardingManager({
      botsJsonPath,
      createApp: async () => ({
        ok: true,
        appId: 'cli_redact_val',
        appSecret: runtimeSecret,
        brand: 'feishu',
        sessionIdentity: { email: 'owner@example.com' },
      }),
      validateCredentials: async () => ({
        ok: false,
        error: 'invalid_credentials',
        message: `Rejected credential ${runtimeSecret} from remote API`,
      }),
    });

    const job = mgr.start({ sessionMode: 'reuse', workingDir: tmpDir });
    await job.done;

    const snap = mgr.get(job.id)!;
    expect(snap.status).toBe('failed');
    expect(snap.error).toBe('credential_validation_failed');
    expect(snap.message).not.toContain(runtimeSecret);
    expect(snap.message).toContain('[REDACTED]');
  });

  it('redacts runtime result.appSecret and clears residual QR fields on unexpected throw in start().catch()', async () => {
    const runtimeSecret = 'unexpected-throw-secret-54321';
    const mgr = new BotOnboardingManager({
      botsJsonPath,
      renderQrDataUrl: () => 'data:image/svg+xml;base64,qr-data',
      registerApp: async opts => {
        opts?.onQRCodeReady?.({ url: 'https://open.feishu.cn/scan-ok', expireIn: 300 });
        return {
          ok: true,
          appId: 'cli_redact_throw',
          appSecret: runtimeSecret,
          brand: 'feishu',
        };
      },
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async opts => {
        opts.onQrCode?.({ qrText: 'scan', qrPayload: 'https://open.feishu.cn/platform-qr' });
        return autoOk();
      },
      // Inject an unexpected throw after platformQrDataUrl is set on the snapshot.
      runBotsMutation: async () => {
        throw new Error(`persist failed with secret ${runtimeSecret}`);
      },
    });

    const job = mgr.start({ registrationMode: 'compat', workingDir: tmpDir });
    await job.done;
    // Wait a tick: compat job without userOpenId goes to needs_owner unless sessionEmail/userOpenId resolves.
    // Let's also verify the direct throw path via validateCredentials throwing while qrUrl/qrDataUrl are set!
    expect(mgr.get(job.id)?.status).toBe('needs_owner');

    const mgrThrow = new BotOnboardingManager({
      botsJsonPath,
      renderQrDataUrl: () => 'data:image/svg+xml;base64,qr-data',
      registerApp: async opts => {
        opts?.onQRCodeReady?.({ url: 'https://open.feishu.cn/scan-ok', expireIn: 300 });
        return {
          ok: true,
          appId: 'cli_redact_throw2',
          appSecret: runtimeSecret,
          brand: 'feishu',
        };
      },
      validateCredentials: async () => {
        throw new Error(`transport crash carrying ${runtimeSecret}`);
      },
    });
    const job2 = mgrThrow.start({ registrationMode: 'compat', workingDir: tmpDir });
    await job2.done;

    const snap2 = mgrThrow.get(job2.id)!;
    expect(snap2.status).toBe('failed');
    expect(snap2.error).toBe('unexpected_error');
    expect(snap2.message).not.toContain(runtimeSecret);
    expect(snap2.message).toContain('[REDACTED]');
    expect(snap2.qrUrl).toBeUndefined();
    expect(snap2.qrDataUrl).toBeUndefined();
    expect(snap2.platformQrDataUrl).toBeUndefined();

    // Also verify platformQrDataUrl is cleared when an unexpected throw happens after platform QR is rendered.
    const mgrPlatformThrow = new BotOnboardingManager({
      botsJsonPath,
      renderQrDataUrl: () => 'data:image/svg+xml;base64,platform-qr',
      createApp: async () => ({
        ok: true,
        appId: 'cli_redact_throw3',
        appSecret: runtimeSecret,
        brand: 'feishu',
        sessionIdentity: { email: 'owner@example.com' },
      }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async opts => {
        opts.onQrCode?.({ qrText: 'scan', qrPayload: 'https://open.feishu.cn/platform-qr' });
        return autoOk();
      },
      runBotsMutation: async () => {
        throw new Error(`storage crash with ${runtimeSecret}`);
      },
    });
    const job3 = mgrPlatformThrow.start({ sessionMode: 'reuse', workingDir: tmpDir });
    await job3.done;

    const snap3 = mgrPlatformThrow.get(job3.id)!;
    expect(snap3.status).toBe('failed');
    expect(snap3.error).toBe('unexpected_error');
    expect(snap3.message).not.toContain(runtimeSecret);
    expect(snap3.message).toContain('[REDACTED]');
    expect(snap3.qrUrl).toBeUndefined();
    expect(snap3.qrDataUrl).toBeUndefined();
    expect(snap3.platformQrDataUrl).toBeUndefined();
  });
});

describe('BotOnboardingManager bounded terminal job pruning and unref timers', () => {
  it('prunes ordinary terminal jobs beyond 256 while preserving active, pending, managed-activation, and recovery jobs', async () => {
    let clock = 1_000;
    const inFlightGate = deferred<any>();

    const mgr = new BotOnboardingManager({
      botsJsonPath,
      now: () => {
        clock += 1;
        return clock;
      },
      registerApp: vi.fn()
        // 1) Stays in-flight
        .mockImplementationOnce(() => inFlightGate.promise)
        // 2) Lands in needs_owner
        .mockResolvedValueOnce({
          ok: true,
          appId: 'cli_keep_owner',
          appSecret: 'sec-owner',
          brand: 'feishu',
        }),
      createApp: vi.fn()
        // 3) Lands in needs_hosted_enrollment
        .mockResolvedValueOnce({
          ok: true,
          appId: 'cli_keep_hosted',
          appSecret: '',
          brand: 'feishu',
          keylessTspRequired: true,
          sessionIdentity: { email: 'owner@example.com' },
        })
        // 4) Managed activation-pending bot
        .mockResolvedValueOnce({
          ok: true,
          appId: 'cli_keep_managed',
          appSecret: 'sec-managed',
          brand: 'feishu',
          sessionIdentity: { email: 'owner@example.com' },
        }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async opts => {
        opts.onQrScanConfirmed?.({ confirmedAt: 1700000001 });
        return autoOk();
      },
      createHostedHandoff: async () => ({
        handoffUrl: 'https://platform.example.com/hosted-bots?claimId=keep',
        expiresAt: '2026-12-30T00:00:00Z',
      }),
      stopBotLive: async () => ({ ok: true }),
      startBotLive: async () => ({ ok: true }),
      verifyCriticalScopes: async () => ({ ok: true, missingCritical: [], grantedCount: 9 }),
      criticalScopeStableReads: 1,
      criticalScopeMaxAttempts: 1,
      criticalScopePollIntervalMs: 0,
    });

    const inFlightJob = mgr.start({ registrationMode: 'compat', workingDir: tmpDir });
    const needsOwnerJob = mgr.start({ registrationMode: 'compat', workingDir: tmpDir });
    await needsOwnerJob.done;
    expect(mgr.get(needsOwnerJob.id)?.status).toBe('needs_owner');

    const hostedJob = mgr.start({ sessionMode: 'reuse', workingDir: tmpDir });
    await hostedJob.done;
    expect(mgr.get(hostedJob.id)?.status).toBe('needs_hosted_enrollment');

    const managedJob = mgr.start({
      sessionMode: 'reuse',
      cliId: 'traex',
      dirMode: 'fixed',
      workingDir: tmpDir,
      requireCriticalScopesBeforeActivation: true,
    });
    await managedJob.done;
    expect(mgr.get(managedJob.id)?.activationPending).toBe(true);

    const recoveryRes = mgr.startPermissionRecovery({
      workingDir: tmpDir,
      predecessorJobId: managedJob.id,
      expectedAppId: 'cli_keep_managed',
      requireCriticalScopesBeforeActivation: true,
    });
    expect(recoveryRes.ok).toBe(true);
    if (!recoveryRes.ok) throw new Error('expected recovery job');
    await recoveryRes.job.done;
    expect(mgr.get(recoveryRes.job.id)?.status).toBe('completed');

    // Flood with MAX_TERMINAL_ONBOARDING_JOBS + 14 ordinary terminal failed jobs.
    const ordinaryIds: string[] = [];
    const totalOrdinary = MAX_TERMINAL_ONBOARDING_JOBS + 14;
    for (let i = 0; i < totalOrdinary; i += 1) {
      const j = mgr.start({
        registrationMode: 'manual',
        appId: 'invalid_id',
        appSecret: 'sec',
        allowedUsers: ['owner@example.com'],
        workingDir: tmpDir,
      });
      await j.done;
      ordinaryIds.push(j.id);
    }

    // Oldest 14 ordinary terminal jobs must be evicted; newest 256 retained.
    for (let i = 0; i < 14; i += 1) {
      expect(mgr.get(ordinaryIds[i])).toBeUndefined();
    }
    for (let i = 14; i < totalOrdinary; i += 1) {
      expect(mgr.get(ordinaryIds[i])?.status).toBe('failed');
    }

    // Protected jobs must all survive pruning.
    expect(mgr.get(inFlightJob.id)?.status).toBe('starting');
    expect(mgr.get(needsOwnerJob.id)?.status).toBe('needs_owner');
    expect(mgr.get(hostedJob.id)?.status).toBe('needs_hosted_enrollment');
    expect(mgr.get(managedJob.id)?.id).toBe(managedJob.id);
    expect(mgr.get(recoveryRes.job.id)?.recoveryOfJobId).toBe(managedJob.id);

    // Clean up in-flight job so afterEach removes temp dir cleanly.
    mgr.cancel(inFlightJob.id);
    inFlightGate.resolve({ ok: false, error: 'aborted', message: 'cancelled' });
    await inFlightJob.done;
  });

  it('evicts by completion order under a frozen clock so a late-completing job is never evicted by its own completion', async () => {
    const mgr = new BotOnboardingManager({
      botsJsonPath,
      now: () => 1_700_000_000_000,
      registerApp: async () => ({
        ok: true,
        appId: 'cli_frozen_clock',
        appSecret: 'sec-frozen',
        brand: 'feishu',
      }),
      validateCredentials: async () => ({ ok: true }),
      automateOpenPlatform: async () => autoOk(),
      detectUnusableOwners: async () => [],
    });

    const earlyJob = mgr.start({ registrationMode: 'compat', workingDir: tmpDir });
    await earlyJob.done;
    expect(mgr.get(earlyJob.id)?.status).toBe('needs_owner');

    const fillerIds: string[] = [];
    for (let i = 0; i < MAX_TERMINAL_ONBOARDING_JOBS + 5; i += 1) {
      const filler = mgr.start({
        registrationMode: 'manual',
        appId: 'bad_id',
        appSecret: 'sec',
        allowedUsers: ['owner@example.com'],
        workingDir: tmpDir,
      });
      await filler.done;
      fillerIds.push(filler.id);
    }

    await expect(mgr.submitOwner(earlyJob.id, ['owner@example.com'])).resolves.toEqual({ ok: true });
    expect(mgr.get(earlyJob.id)?.status).toBe('completed');
    // The 6th oldest filler was evicted to make room for earlyJob while keeping the cap at 256.
    expect(mgr.get(fillerIds[5])).toBeUndefined();
  });

  it('calls unref() on the stableCriticalScopeReadback polling timer so shutdown is never blocked', async () => {
    const unrefSpy = vi.fn();
    const realSetTimeout = globalThis.setTimeout;
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: any[]) => void,
      delay?: number,
      ...args: any[]
    ) => {
      const handle = realSetTimeout(fn, delay, ...args);
      const origUnref = handle.unref?.bind(handle);
      (handle as any).unref = () => {
        unrefSpy();
        return origUnref?.();
      };
      return handle;
    }) as typeof setTimeout);

    try {
      const verifyCriticalScopes = vi.fn()
        .mockResolvedValueOnce({
          ok: true as const,
          missingCritical: [{ name: 'im:message', scopeType: 'tenant' as const }],
          grantedCount: 8,
        })
        .mockResolvedValueOnce({
          ok: true as const,
          missingCritical: [],
          grantedCount: 9,
        });

      const mgr = new BotOnboardingManager({
        botsJsonPath,
        createApp: async () => ({
          ok: true,
          appId: 'cli_unref_timer',
          appSecret: 'sec-unref',
          brand: 'feishu',
          sessionIdentity: { email: 'owner@example.com' },
        }),
        validateCredentials: async () => ({ ok: true }),
        automateOpenPlatform: async opts => {
          opts.onQrScanConfirmed?.({ confirmedAt: 1700000002 });
          return autoOk();
        },
        verifyCriticalScopes,
        startBotLive: async () => ({ ok: true }),
        stopBotLive: async () => ({ ok: true }),
        criticalScopeStableReads: 1,
        criticalScopeMaxAttempts: 2,
        criticalScopePollIntervalMs: 5,
      });

      const job = mgr.start({
        sessionMode: 'reuse',
        cliId: 'traex',
        dirMode: 'fixed',
        workingDir: tmpDir,
        requireCriticalScopesBeforeActivation: true,
      });
      await job.done;

      const res = await mgr.completeScopePropagation({
        jobId: job.id,
        workingDir: tmpDir,
        expectedAppId: 'cli_unref_timer',
      });
      expect(res).toEqual({ ok: true });
      expect(verifyCriticalScopes).toHaveBeenCalledTimes(2);
      expect(unrefSpy).toHaveBeenCalled();
    } finally {
      setTimeoutSpy.mockRestore();
    }
  });
});
