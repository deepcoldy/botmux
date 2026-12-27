import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  hostedFenceEquals,
  normalizeHostedFenceNumber,
} from '../src/im/lark/hosted/hosted-credential.js';
import {
  exchangeHostedEnrollmentCode,
  HostedEnrollmentError,
  HostedEnrollmentService,
  requestHostedMachineClaim,
  type HostedBotEnrollmentRequest,
} from '../src/im/lark/hosted/hosted-enrollment.js';
import type { PlatformBinding } from '../src/platform/binding.js';

const PLATFORM_URL = 'https://platform.example.com';
const PREVIOUS_PLATFORM_URL = 'https://previous-platform.example.com';
const APP_ID = 'cli_enrollment';
const binding: PlatformBinding = {
  platformUrl: PLATFORM_URL,
  machineId: 'machine_enrollment',
  machineToken: 'machine-token-canary',
  name: 'test-machine',
};
const previousBinding: PlatformBinding = {
  platformUrl: PREVIOUS_PLATFORM_URL,
  machineId: 'machine_previous',
  machineToken: 'previous-machine-token-canary',
};

function request(patch: Partial<HostedBotEnrollmentRequest> = {}): HostedBotEnrollmentRequest {
  return {
    platformUrl: PLATFORM_URL,
    hostedBotId: 'hb_enrollment',
    appId: APP_ID,
    brand: 'feishu',
    enrollmentCode: 'one-time-code-canary',
    generation: 7,
    incarnation: 3,
    mode: 'ws',
    authMode: 'client_assertion',
    ...patch,
  };
}

describe('hosted enrollment service', () => {
  let root: string;
  let botsJsonPath: string;
  let credentialRef: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'botmux-hosted-enrollment-'));
    botsJsonPath = join(root, 'bots.json');
    credentialRef = join(root, 'hosted-creds', `${APP_ID}.json`);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function service(overrides: {
    exchange?: (request: HostedBotEnrollmentRequest) => Promise<{
      hbt: string;
      hostedBotId?: string;
      appId?: string;
      machineId?: string;
      generation?: number | string;
      incarnation?: number | string;
    }>;
    unbindPost?: ReturnType<typeof vi.fn>;
    readBinding?: (platformUrl: string) => PlatformBinding | null;
    log?: ReturnType<typeof vi.fn>;
    isRunning?: boolean;
    stopBot?: ReturnType<typeof vi.fn>;
    startBot?: ReturnType<typeof vi.fn>;
  } = {}) {
    const stopBot = overrides.stopBot ?? vi.fn(async () => ({ ok: true }));
    const startBot = overrides.startBot ?? vi.fn(async () => ({ ok: true }));
    const unbindPost = overrides.unbindPost ?? vi.fn(async () => ({ status: 204, json: {} }));
    const instance = new HostedEnrollmentService({
      botsJsonPath,
      readBinding: overrides.readBinding ?? (url => url === PLATFORM_URL
        ? binding
        : url === PREVIOUS_PLATFORM_URL ? previousBinding : null),
      exchange: async (_binding, enrollmentRequest) => overrides.exchange
        ? overrides.exchange(enrollmentRequest)
        : { hbt: 'hbt-runtime-canary' },
      unbindPost,
      log: overrides.log,
      runConfigMutation: async mutation => mutation(),
      isRunning: () => overrides.isRunning ?? true,
      stopBot,
      startBot,
    });
    return { instance, stopBot, startBot, unbindPost };
  }

  function writeExistingHosted(options: {
    platformUrl?: string;
    hostedBotId?: string;
    generation?: number | string;
    incarnation?: number | string;
    brand?: 'feishu' | 'lark';
    activationStarting?: boolean;
    activationDeactivating?: boolean;
    activationCommitted?: boolean;
    omitTransportHostedBotId?: boolean;
    omitCredentialHostedBotId?: boolean;
  } = {}) {
    const hostedBotId = options.hostedBotId ?? 'hb_previous';
    const generation = options.generation ?? 1;
    const incarnation = options.incarnation ?? 1;
    mkdirSync(join(root, 'hosted-creds'), { mode: 0o700 });
    writeFileSync(botsJsonPath, `${JSON.stringify([{
      larkAppId: APP_ID,
      cliId: 'claude-code',
      workingDir: '~',
      allowedUsers: ['owner@example.com'],
      ...(options.brand ? { brand: options.brand } : {}),
      ...(options.activationStarting ? { activationStarting: true } : {}),
      ...(options.activationDeactivating ? { activationDeactivating: true } : {}),
      ...(options.activationCommitted ? { activationCommitted: true } : {}),
      larkTransport: {
        mode: 'hosted',
        platformUrl: options.platformUrl ?? PREVIOUS_PLATFORM_URL,
        ...(options.omitTransportHostedBotId ? {} : { hostedBotId }),
        credentialRef,
      },
    }])}\n`, { mode: 0o600 });
    writeFileSync(credentialRef, `${JSON.stringify({
      hbt: 'hbt-previous-canary',
      ...(options.omitCredentialHostedBotId ? {} : { hostedBotId }),
      generation,
      incarnation,
    })}\n`, { mode: 0o600 });
    return {
      bots: readFileSync(botsJsonPath, 'utf8'),
      credential: readFileSync(credentialRef, 'utf8'),
    };
  }

  it('atomically writes only runtime credentials and preserves existing owner/CLI/model settings', async () => {
    const previous = {
      larkAppId: APP_ID,
      larkAppSecret: 'old-direct-secret-canary',
      clientAssertion: { tsp: { psm: 'old.psm' } },
      cliId: 'codex',
      model: 'gpt-test',
      workingDir: '/work/project',
      allowedUsers: ['owner@example.com'],
      showInTeam: false,
    };
    writeFileSync(botsJsonPath, `${JSON.stringify([previous])}\n`, { mode: 0o600 });
    const { instance, stopBot, startBot } = service();

    await expect(instance.apply(request())).resolves.toEqual({
      ok: true, appId: APP_ID, hostedBotId: 'hb_enrollment', transportMode: 'hosted', restarted: true,
    });
    const rows = JSON.parse(readFileSync(botsJsonPath, 'utf8'));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      larkAppId: APP_ID,
      cliId: 'codex', model: 'gpt-test', workingDir: '/work/project',
      allowedUsers: ['owner@example.com'], showInTeam: false,
      larkTransport: {
        mode: 'hosted', platformUrl: PLATFORM_URL, hostedBotId: 'hb_enrollment', credentialRef,
      },
    });
    expect(rows[0]).not.toHaveProperty('larkAppSecret');
    expect(rows[0]).not.toHaveProperty('clientAssertion');
    expect(JSON.stringify(rows)).not.toContain('one-time-code-canary');
    expect(JSON.stringify(rows)).not.toContain('hbt-runtime-canary');
    expect(lstatSync(credentialRef).mode & 0o777).toBe(0o600);
    expect(lstatSync(join(root, 'hosted-creds')).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(credentialRef, 'utf8'))).toEqual({
      hbt: 'hbt-runtime-canary', hostedBotId: 'hb_enrollment', generation: 7, incarnation: 3,
    });
    expect(stopBot).toHaveBeenCalledWith(APP_ID);
    expect(startBot).toHaveBeenCalledWith(APP_ID);
  });

  it('creates a new bot only with a confirmed owner and honors activationPending', async () => {
    const { instance, stopBot, startBot } = service({ isRunning: false });
    const result = await instance.apply(request(), {
      createBot: {
        larkAppId: APP_ID,
        larkAppSecret: '',
        allowedUsers: ['owner@example.com'],
        cliId: 'claude-code',
        workingDir: '~',
        activationPending: true,
      },
    });
    expect(result.restarted).toBe(false);
    expect(stopBot).not.toHaveBeenCalled();
    expect(startBot).not.toHaveBeenCalled();
    const rows = JSON.parse(readFileSync(botsJsonPath, 'utf8'));
    expect(rows[0]).toMatchObject({
      allowedUsers: ['owner@example.com'], activationPending: true,
      larkTransport: { mode: 'hosted', hostedBotId: 'hb_enrollment' },
    });
    expect(rows[0]).not.toHaveProperty('larkAppSecret');
  });

  it('fails closed for an unbound platform and for an ownerless new bot without leaving files', async () => {
    const unbound = new HostedEnrollmentService({
      botsJsonPath,
      readBinding: () => null,
      exchange: vi.fn(async () => ({ hbt: 'must-not-be-written' })),
      isRunning: () => false,
      stopBot: vi.fn(), startBot: vi.fn(),
    });
    await expect(unbound.apply(request())).rejects.toMatchObject({ code: 'platform_not_bound' });
    expect(existsSync(credentialRef)).toBe(false);

    const { instance } = service();
    await expect(instance.apply(request(), {
      createBot: { larkAppId: APP_ID, cliId: 'claude-code', allowedUsers: [] },
    })).rejects.toMatchObject({ code: 'bot_owner_required' });
    expect(existsSync(credentialRef)).toBe(false);
    expect(existsSync(botsJsonPath)).toBe(false);
  });

  it('rejects an unverifiable ou_ owner for a new client_assertion bot and removes the staged credential', async () => {
    const { instance } = service();
    await expect(instance.apply(request(), {
      createBot: {
        larkAppId: APP_ID,
        cliId: 'claude-code',
        allowedUsers: ['ou_cross_app_from_another_application'],
      },
    })).rejects.toMatchObject({ code: 'bot_owner_required' });
    // The credential is staged before the bots.json mutation; the failed commit
    // must roll it back so a retry does not inherit a half-applied enrollment.
    expect(existsSync(credentialRef)).toBe(false);
    expect(existsSync(botsJsonPath)).toBe(false);
  });

  it('reconciles an identical retry without consuming the one-time code again', async () => {
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: APP_ID, larkAppSecret: 'old-secret', cliId: 'claude-code',
      workingDir: '~', allowedUsers: ['owner@example.com'],
    }]), { mode: 0o600 });
    const exchange = vi.fn(async () => ({ hbt: 'hbt-runtime-canary' }));
    const { instance } = service({ exchange, isRunning: false });
    await instance.apply(request());
    const committed = readFileSync(botsJsonPath, 'utf8');
    await expect(instance.apply(request())).resolves.toMatchObject({ ok: true, transportMode: 'hosted' });
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(readFileSync(botsJsonPath, 'utf8')).toBe(committed);
  });

  it('does not cycle a healthy running bot on an identical redelivery', async () => {
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: APP_ID, larkAppSecret: 'old-secret', cliId: 'claude-code',
      workingDir: '~', allowedUsers: ['owner@example.com'],
    }]), { mode: 0o600 });
    const exchange = vi.fn(async () => ({ hbt: 'hbt-runtime-canary' }));
    const stopBot = vi.fn(async () => ({ ok: true }));
    const startBot = vi.fn(async () => ({ ok: true }));
    const { instance } = service({ exchange, isRunning: true, stopBot, startBot });
    await instance.apply(request());
    await expect(instance.apply(request())).resolves.toMatchObject({
      ok: true, transportMode: 'hosted', restarted: false,
    });
    // The first apply cycles the bot once; the platform's lost-response retry
    // must not stop/start it a second time.
    expect(stopBot).toHaveBeenCalledTimes(1);
    expect(startBot).toHaveBeenCalledTimes(1);
    expect(exchange).toHaveBeenCalledTimes(1);
  });

  it('starts a stopped bot on an identical redelivery without stopping it', async () => {
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: APP_ID, cliId: 'claude-code', workingDir: '~', allowedUsers: ['owner@example.com'],
    }]), { mode: 0o600 });
    const { instance, stopBot, startBot } = service({ isRunning: false });
    await instance.apply(request());
    await instance.apply(request());
    expect(stopBot).not.toHaveBeenCalled();
    expect(startBot).toHaveBeenCalledTimes(2);
  });

  it('rejects a cross-platform override by default before exchange or any local write', async () => {
    const previous = writeExistingHosted();
    const exchange = vi.fn(async () => ({ hbt: 'hbt-must-not-be-written' }));
    const { instance, stopBot, startBot, unbindPost } = service({ exchange });

    await expect(instance.apply(request())).rejects.toMatchObject({
      code: 'hosted_on_other_platform',
      statusCode: 409,
      previousPlatformUrl: PREVIOUS_PLATFORM_URL,
    });
    expect(exchange).not.toHaveBeenCalled();
    expect(unbindPost).not.toHaveBeenCalled();
    expect(stopBot).not.toHaveBeenCalled();
    expect(startBot).not.toHaveBeenCalled();
    expect(readFileSync(botsJsonPath, 'utf8')).toBe(previous.bots);
    expect(readFileSync(credentialRef, 'utf8')).toBe(previous.credential);
  });

  it.each([
    {
      name: 'default request',
      override: {},
      code: 'hosted_on_other_platform',
    },
    {
      name: 'request with a stale override allowance',
      override: { allowCrossPlatformOverride: true },
      code: 'enrollment_conflict',
    },
  ])('rechecks hosted ownership inside the config lock for a $name', async testCase => {
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: APP_ID, cliId: 'claude-code', workingDir: '~', allowedUsers: ['owner@example.com'],
    }]), { mode: 0o600 });
    let markExchangeEntered!: () => void;
    const exchangeEntered = new Promise<void>(resolve => { markExchangeEntered = resolve; });
    let releaseExchange!: () => void;
    const exchangeGate = new Promise<void>(resolve => { releaseExchange = resolve; });
    const exchangeB = vi.fn(async () => {
      markExchangeEntered();
      await exchangeGate;
      return { hbt: 'hbt-platform-b' };
    });
    const first = service({ exchange: exchangeB, isRunning: false });

    const applyingB = first.instance.apply(request(testCase.override));
    await exchangeEntered;
    // A non-cooperating writer does not take the new per-app operation lock;
    // the durable config callback must still reject its hosted ownership drift.
    mkdirSync(join(root, 'hosted-creds'), { recursive: true, mode: 0o700 });
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: APP_ID, cliId: 'claude-code', workingDir: '~', allowedUsers: ['owner@example.com'],
      larkTransport: {
        mode: 'hosted', platformUrl: PREVIOUS_PLATFORM_URL, hostedBotId: 'hb_platform_a', credentialRef,
      },
    }]), { mode: 0o600 });
    writeFileSync(credentialRef, JSON.stringify({
      hbt: 'hbt-platform-a', hostedBotId: 'hb_platform_a', generation: 7, incarnation: 3,
    }), { mode: 0o600 });
    const committedByA = readFileSync(botsJsonPath, 'utf8');
    const credentialA = readFileSync(credentialRef, 'utf8');
    releaseExchange();

    await expect(applyingB).rejects.toMatchObject({
      code: testCase.code,
      statusCode: 409,
      previousPlatformUrl: PREVIOUS_PLATFORM_URL,
    });
    expect(first.unbindPost).not.toHaveBeenCalled();
    expect(readFileSync(botsJsonPath, 'utf8')).toBe(committedByA);
    expect(readFileSync(credentialRef, 'utf8')).toBe(credentialA);
    expect(JSON.parse(committedByA)[0].larkTransport).toMatchObject({
      platformUrl: PREVIOUS_PLATFORM_URL, hostedBotId: 'hb_platform_a',
    });
  });

  it('reports an incomplete handoff after exchange failure and retries with the same operationId', async () => {
    const previous = writeExistingHosted();
    const exchange = vi.fn(async () => ({ hbt: 'hbt-after-exchange-retry' }));
    exchange.mockRejectedValueOnce(new HostedEnrollmentError(
      'invalid_enrollment_code', 'controlled exchange failure', 400,
    ));
    const { instance, unbindPost, stopBot, startBot } = service({ exchange, isRunning: false });

    await expect(instance.apply(request({ allowCrossPlatformOverride: true }))).rejects.toMatchObject({
      code: 'cross_platform_handoff_incomplete',
      statusCode: 409,
      previousPlatformUrl: PREVIOUS_PLATFORM_URL,
    });
    expect(readFileSync(botsJsonPath, 'utf8')).toBe(previous.bots);
    expect(readFileSync(credentialRef, 'utf8')).toBe(previous.credential);
    expect(stopBot).not.toHaveBeenCalled();
    expect(startBot).not.toHaveBeenCalled();

    await expect(instance.apply(request({ allowCrossPlatformOverride: true }))).resolves.toMatchObject({
      ok: true, transportMode: 'hosted',
    });
    expect(exchange).toHaveBeenCalledTimes(2);
    expect(unbindPost).toHaveBeenCalledTimes(2);
    expect(unbindPost.mock.calls[0]![1].operationId).toBe(unbindPost.mock.calls[1]![1].operationId);
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0].larkTransport.platformUrl).toBe(PLATFORM_URL);
    expect(JSON.parse(readFileSync(credentialRef, 'utf8')).hbt).toBe('hbt-after-exchange-retry');
  });

  it('keeps the new committed transport instead of rolling back to a released old platform', async () => {
    writeExistingHosted();
    const startBot = vi.fn(async () => ({ ok: false }));
    const stopBot = vi.fn(async () => ({ ok: true }));
    const { instance, unbindPost } = service({ startBot, stopBot, isRunning: true });

    await expect(instance.apply(request({ allowCrossPlatformOverride: true }))).rejects.toMatchObject({
      code: 'cross_platform_handoff_incomplete',
      statusCode: 500,
      previousPlatformUrl: PREVIOUS_PLATFORM_URL,
    });
    expect(unbindPost).toHaveBeenCalledTimes(1);
    expect(startBot).toHaveBeenCalledTimes(1);
    expect(stopBot).toHaveBeenCalledTimes(2);
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0].larkTransport).toMatchObject({
      platformUrl: PLATFORM_URL, hostedBotId: 'hb_enrollment', credentialRef,
    });
    expect(JSON.parse(readFileSync(credentialRef, 'utf8'))).toMatchObject({
      hbt: 'hbt-runtime-canary', hostedBotId: 'hb_enrollment',
    });
  });

  it('honors cancellation before touching the previous platform', async () => {
    const previous = writeExistingHosted();
    const cancellation = Object.assign(new Error('cancelled before release'), { name: 'OnboardingCancelledError' });
    const exchange = vi.fn(async () => ({ hbt: 'hbt-must-not-be-written' }));
    const { instance, unbindPost } = service({ exchange });

    await expect(instance.apply(request({ allowCrossPlatformOverride: true }), {
      beforeCommit: () => { throw cancellation; },
    })).rejects.toBe(cancellation);
    expect(unbindPost).not.toHaveBeenCalled();
    expect(exchange).not.toHaveBeenCalled();
    expect(readFileSync(botsJsonPath, 'utf8')).toBe(previous.bots);
    expect(readFileSync(credentialRef, 'utf8')).toBe(previous.credential);
  });

  it('reports an incomplete handoff rather than a clean cancel when cancellation lands during unbind', async () => {
    const previous = writeExistingHosted();
    let cancelled = false;
    const cancellation = Object.assign(new Error('cancelled during release'), { name: 'OnboardingCancelledError' });
    const unbindPost = vi.fn(async () => {
      cancelled = true;
      return { status: 204, json: {} };
    });
    const exchange = vi.fn(async () => ({ hbt: 'hbt-must-not-be-written' }));
    const { instance } = service({ exchange, unbindPost });

    await expect(instance.apply(request({ allowCrossPlatformOverride: true }), {
      beforeCommit: () => { if (cancelled) throw cancellation; },
    })).rejects.toMatchObject({
      code: 'cross_platform_handoff_incomplete',
      statusCode: 409,
      previousPlatformUrl: PREVIOUS_PLATFORM_URL,
    });
    expect(unbindPost).toHaveBeenCalledTimes(1);
    expect(exchange).not.toHaveBeenCalled();
    expect(readFileSync(botsJsonPath, 'utf8')).toBe(previous.bots);
    expect(readFileSync(credentialRef, 'utf8')).toBe(previous.credential);
  });

  it('fills a missing transport hostedBotId from the old secure credential', async () => {
    writeExistingHosted({ omitTransportHostedBotId: true });
    const { instance, unbindPost } = service({ isRunning: false });

    await expect(instance.apply(request({ allowCrossPlatformOverride: true }))).resolves.toMatchObject({
      ok: true, transportMode: 'hosted',
    });
    expect(unbindPost).toHaveBeenCalledTimes(1);
    expect(unbindPost.mock.calls[0]![1]).toEqual({
      appId: APP_ID,
      hostedBotId: 'hb_previous',
      operationId: expect.any(String),
    });
  });

  it('fails closed before POST when neither old config nor credential supplies hostedBotId', async () => {
    const previous = writeExistingHosted({
      omitTransportHostedBotId: true,
      omitCredentialHostedBotId: true,
    });
    const exchange = vi.fn(async () => ({ hbt: 'hbt-must-not-be-written' }));
    const { instance, unbindPost } = service({ exchange });

    await expect(instance.apply(request({ allowCrossPlatformOverride: true }))).rejects.toMatchObject({
      code: 'previous_platform_unbind_failed',
      statusCode: 409,
      previousPlatformUrl: PREVIOUS_PLATFORM_URL,
    });
    expect(unbindPost).not.toHaveBeenCalled();
    expect(exchange).not.toHaveBeenCalled();
    expect(readFileSync(botsJsonPath, 'utf8')).toBe(previous.bots);
    expect(readFileSync(credentialRef, 'utf8')).toBe(previous.credential);
  });

  it('preflights an unsafe credential path before releasing the previous platform', async () => {
    const previous = writeExistingHosted();
    const destination = join(root, 'credential-destination.json');
    writeFileSync(destination, 'do-not-overwrite', { mode: 0o600 });
    rmSync(credentialRef);
    symlinkSync(destination, credentialRef);
    const exchange = vi.fn(async () => ({ hbt: 'hbt-must-not-be-written' }));
    const { instance, unbindPost } = service({ exchange });

    const error: any = await instance.apply(request({ allowCrossPlatformOverride: true }))
      .then(() => null, e => e);
    expect(error).toMatchObject({ code: 'credential_write_failed', statusCode: 500 });
    expect(error.previousPlatformUrl).toBeUndefined();
    expect(unbindPost).not.toHaveBeenCalled();
    expect(exchange).not.toHaveBeenCalled();
    expect(readFileSync(botsJsonPath, 'utf8')).toBe(previous.bots);
    expect(readFileSync(destination, 'utf8')).toBe('do-not-overwrite');
  });

  it('keeps the default cross-platform 409 before any credential preflight side effect', async () => {
    const previous = writeExistingHosted();
    const destination = join(root, 'credential-destination.json');
    writeFileSync(destination, 'do-not-overwrite', { mode: 0o600 });
    rmSync(credentialRef);
    symlinkSync(destination, credentialRef);
    // The preflight would chmod this directory to 0700; a denied request must not.
    const credentialDir = join(root, 'hosted-creds');
    chmodSync(credentialDir, 0o755);
    const exchange = vi.fn(async () => ({ hbt: 'hbt-must-not-be-written' }));
    const { instance, unbindPost } = service({ exchange });

    const error: any = await instance.apply(request())
      .then(() => null, e => e);
    expect(error).toMatchObject({
      code: 'hosted_on_other_platform',
      statusCode: 409,
      previousPlatformUrl: PREVIOUS_PLATFORM_URL,
    });
    expect(unbindPost).not.toHaveBeenCalled();
    expect(exchange).not.toHaveBeenCalled();
    expect(readFileSync(botsJsonPath, 'utf8')).toBe(previous.bots);
    expect(readFileSync(destination, 'utf8')).toBe('do-not-overwrite');
    expect(lstatSync(credentialDir).mode & 0o777).toBe(0o755);
  });

  it('reports handoff incomplete when the credential path becomes unsafe after unbind', async () => {
    const previous = writeExistingHosted();
    const destination = join(root, 'credential-destination.json');
    writeFileSync(destination, JSON.stringify({
      hbt: 'hbt-previous-canary', hostedBotId: 'hb_previous', generation: 1, incarnation: 1,
    }), { mode: 0o600 });
    const exchange = vi.fn(async () => {
      // Simulate a TOCTOU swap after the preflight and the old-platform release.
      rmSync(credentialRef);
      symlinkSync(destination, credentialRef);
      return { hbt: 'hbt-new-platform' };
    });
    const { instance, unbindPost } = service({ exchange });

    const error: any = await instance.apply(request({ allowCrossPlatformOverride: true }))
      .then(() => null, e => e);
    expect(error).toMatchObject({
      code: 'cross_platform_handoff_incomplete',
      statusCode: 500,
      previousPlatformUrl: PREVIOUS_PLATFORM_URL,
    });
    expect(unbindPost).toHaveBeenCalledTimes(1);
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(readFileSync(botsJsonPath, 'utf8')).toBe(previous.bots);
    expect(readFileSync(destination, 'utf8')).toContain('hbt-previous-canary');
  });

  it('unbinds the previous platform before exchanging and restarting on an allowed override', async () => {
    writeExistingHosted();
    const events: string[] = [];
    const unbindPost = vi.fn(async () => {
      events.push('unbind');
      return { status: 204, json: {} };
    });
    const exchange = vi.fn(async () => {
      events.push('exchange');
      return { hbt: 'hbt-new-platform' };
    });
    const stopBot = vi.fn(async () => {
      events.push('stop');
      return { ok: true };
    });
    const startBot = vi.fn(async () => {
      events.push('start');
      return { ok: true };
    });
    const { instance } = service({ exchange, unbindPost, stopBot, startBot, isRunning: true });

    await expect(instance.apply(request({ allowCrossPlatformOverride: true }))).resolves.toMatchObject({
      ok: true, appId: APP_ID, transportMode: 'hosted', restarted: true,
    });
    expect(events).toEqual(['unbind', 'exchange', 'stop', 'start']);
    expect(unbindPost).toHaveBeenCalledTimes(1);
    const [url, body, options] = unbindPost.mock.calls[0]!;
    expect(url).toBe(`${PREVIOUS_PLATFORM_URL}/v1/hosted-bot/machine-unbind`);
    expect(body).toEqual({
      appId: APP_ID,
      hostedBotId: 'hb_previous',
      operationId: expect.any(String),
    });
    expect(options).toEqual({
      headers: { authorization: 'Bearer previous-machine-token-canary' },
      timeoutMs: 10_000,
      freshConnection: true,
    });
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0].larkTransport).toMatchObject({
      mode: 'hosted', platformUrl: PLATFORM_URL, hostedBotId: 'hb_enrollment', credentialRef,
    });
    expect(JSON.parse(readFileSync(credentialRef, 'utf8'))).toEqual({
      hbt: 'hbt-new-platform', hostedBotId: 'hb_enrollment', generation: 7, incarnation: 3,
    });
  });

  it.each([
    {
      name: 'previous platform is not bound',
      code: 'previous_platform_not_bound',
      statusCode: 409,
      bindPrevious: false,
      response: { status: 204, json: {} },
    },
    {
      name: 'previous platform does not support machine unbind',
      code: 'previous_platform_unbind_unsupported',
      statusCode: 409,
      bindPrevious: true,
      response: { status: 404, json: {} },
    },
    {
      name: 'previous platform returns 502',
      code: 'previous_platform_unbind_failed',
      statusCode: 502,
      bindPrevious: true,
      response: { status: 502, json: {} },
    },
    {
      name: 'previous platform request times out',
      code: 'previous_platform_unbind_failed',
      statusCode: 502,
      bindPrevious: true,
      networkFailure: true,
    },
  ])('keeps bots.json and credentials intact when $name', async testCase => {
    const previous = writeExistingHosted();
    const exchange = vi.fn(async () => ({ hbt: 'hbt-must-not-be-written' }));
    const unbindPost = vi.fn(async () => {
      if (testCase.networkFailure) throw new Error('simulated timeout with secret material');
      return testCase.response!;
    });
    const readBinding = (url: string) => url === PLATFORM_URL
      ? binding
      : testCase.bindPrevious && url === PREVIOUS_PLATFORM_URL ? previousBinding : null;
    const { instance, stopBot, startBot } = service({ exchange, unbindPost, readBinding });

    await expect(instance.apply(request({ allowCrossPlatformOverride: true }))).rejects.toMatchObject({
      code: testCase.code,
      statusCode: testCase.statusCode,
      previousPlatformUrl: PREVIOUS_PLATFORM_URL,
    });
    expect(exchange).not.toHaveBeenCalled();
    expect(unbindPost).toHaveBeenCalledTimes(testCase.bindPrevious ? 1 : 0);
    expect(stopBot).not.toHaveBeenCalled();
    expect(startBot).not.toHaveBeenCalled();
    expect(readFileSync(botsJsonPath, 'utf8')).toBe(previous.bots);
    expect(readFileSync(credentialRef, 'utf8')).toBe(previous.credential);
  });

  it('allows a forced override after unbind failure and logs only sanitized public identity', async () => {
    writeExistingHosted();
    const unbindPost = vi.fn(async () => ({ status: 502, json: {
      debug: 'previous-machine-token-canary one-time-code-canary',
    } }));
    const log = vi.fn();
    const { instance } = service({ unbindPost, log, isRunning: true });

    await expect(instance.apply(request({
      forceCrossPlatformOverride: true,
    }))).resolves.toMatchObject({ ok: true, transportMode: 'hosted', restarted: true });
    expect(unbindPost).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(log.mock.calls)).toContain(PREVIOUS_PLATFORM_URL);
    expect(JSON.stringify(log.mock.calls)).not.toContain('previous-machine-token-canary');
    expect(JSON.stringify(log.mock.calls)).not.toContain('one-time-code-canary');
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0].larkTransport.platformUrl).toBe(PLATFORM_URL);
    expect(JSON.parse(readFileSync(credentialRef, 'utf8')).hbt).toBe('hbt-runtime-canary');
  });

  it('does not unbind for same-platform idempotent resynchronization even when override flags are present', async () => {
    const previous = writeExistingHosted({
      platformUrl: PLATFORM_URL,
      hostedBotId: 'hb_enrollment',
      generation: 7,
      incarnation: 3,
    });
    const exchange = vi.fn(async () => ({ hbt: 'hbt-must-not-be-written' }));
    const { instance, stopBot, startBot, unbindPost } = service({
      exchange, isRunning: true,
    });

    await expect(instance.apply(request({
      allowCrossPlatformOverride: true,
      forceCrossPlatformOverride: true,
    }))).resolves.toMatchObject({ ok: true, restarted: false });
    expect(unbindPost).not.toHaveBeenCalled();
    expect(exchange).not.toHaveBeenCalled();
    expect(stopBot).not.toHaveBeenCalled();
    expect(startBot).not.toHaveBeenCalled();
    expect(readFileSync(botsJsonPath, 'utf8')).toBe(previous.bots);
    expect(readFileSync(credentialRef, 'utf8')).toBe(previous.credential);
  });

  it('preserves the cooperative-cancel identity when cancel lands in the coordinator pre-commit wait', async () => {
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: APP_ID, cliId: 'claude-code', workingDir: '~', allowedUsers: ['owner@example.com'],
    }]), { mode: 0o600 });
    let releaseGate!: () => void;
    const gate = new Promise<void>(resolve => { releaseGate = resolve; });
    const cancellation = Object.assign(new Error('已取消本次添加'), { name: 'OnboardingCancelledError' });
    let cancelled = false;
    const instance = new HostedEnrollmentService({
      botsJsonPath,
      readBinding: url => url === PLATFORM_URL ? binding : null,
      exchange: async () => ({ hbt: 'hbt-runtime-canary' }),
      runConfigMutation: async mutation => { await gate; return mutation(); },
      isRunning: () => false,
      stopBot: vi.fn(async () => ({ ok: true })),
      startBot: vi.fn(async () => ({ ok: true })),
    });
    const applying = instance.apply(request(), {
      beforeCommit: () => { if (cancelled) throw cancellation; },
    });
    await new Promise(resolve => setTimeout(resolve, 5));
    cancelled = true;
    releaseGate();
    // The staged credential must be cleaned, but the original cancel error must
    // survive (not be rebranded config_write_failed / 500).
    await expect(applying).rejects.toBe(cancellation);
    expect(existsSync(credentialRef)).toBe(false);
    // The updater never ran, so the original direct row is untouched.
    const rows = JSON.parse(readFileSync(botsJsonPath, 'utf8'));
    expect(rows).toHaveLength(1);
    expect(rows[0].larkAppId).toBe(APP_ID);
    expect(rows[0].larkTransport).toBeUndefined();
  });

  it('does not treat an explicit undefined record key as drift after a lost coordinator ACK', async () => {
    let releaseAck!: () => void;
    const ack = new Promise<void>(resolve => { releaseAck = resolve; });
    const startBot = vi.fn(async () => ({ ok: true }));
    const instance = new HostedEnrollmentService({
      botsJsonPath,
      readBinding: url => url === PLATFORM_URL ? binding : null,
      exchange: async () => ({ hbt: 'hbt-runtime-canary' }),
      // Commit really happens, then the durable coordinator rejects the ACK.
      runConfigMutation: async mutation => { await mutation(); await ack; throw new Error('ack lost'); },
      isRunning: () => false,
      stopBot: vi.fn(async () => ({ ok: true })),
      startBot,
    });
    const applying = instance.apply(request(), {
      createBot: {
        larkAppId: APP_ID,
        cliId: 'claude-code',
        workingDir: '~',
        allowedUsers: ['owner@example.com'],
        // Own key with undefined value is dropped by JSON persistence but is a
        // real own property on the in-memory record.
        optionalUnset: undefined,
      },
    });
    for (let i = 0; i < 100; i += 1) {
      if (existsSync(botsJsonPath)) break;
      await new Promise(resolve => setTimeout(resolve, 1));
    }
    releaseAck();
    // The committed row must be recognized as ours and the apply proceed to
    // lifecycle instead of rolling the credential away as "drift".
    await expect(applying).resolves.toMatchObject({ ok: true, transportMode: 'hosted' });
    expect(startBot).toHaveBeenCalledWith(APP_ID);
    expect(existsSync(credentialRef)).toBe(true);
    const row = JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0];
    expect(row.larkTransport.mode).toBe('hosted');
  });

  it('reports rollback_failed when config commit fails and the previous credential cannot be restored', async () => {
    mkdirSync(join(root, 'hosted-creds'), { mode: 0o700 });
    writeFileSync(credentialRef, JSON.stringify({
      hbt: 'hbt-old', hostedBotId: 'hb_enrollment', generation: 1, incarnation: 1,
    }), { mode: 0o600 });
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: APP_ID, cliId: 'claude-code', workingDir: '~', allowedUsers: ['owner@example.com'],
      larkTransport: { mode: 'hosted', platformUrl: PLATFORM_URL, hostedBotId: 'hb_enrollment', credentialRef },
    }]), { mode: 0o600 });
    const instance = new HostedEnrollmentService({
      botsJsonPath,
      readBinding: () => binding,
      exchange: async () => ({ hbt: 'hbt-new-canary' }),
      runConfigMutation: async () => {
        // Real filesystem failure after the new credential rename: the original
        // parent is moved away and replaced by a non-directory, so restore fails.
        renameSync(join(root, 'hosted-creds'), join(root, 'hosted-creds.moved'));
        writeFileSync(join(root, 'hosted-creds'), 'not-a-directory');
        throw new Error('simulated coordinator failure');
      },
      isRunning: () => true,
      stopBot: vi.fn(async () => ({ ok: true })),
      startBot: vi.fn(async () => ({ ok: true })),
    });
    let thrown: unknown;
    await instance.apply(request({ generation: 2 })).catch(error => { thrown = error; });
    expect(thrown).toMatchObject({ code: 'rollback_failed' });
    expect(JSON.stringify(thrown)).not.toContain('hbt-new-canary');
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0].larkTransport.hostedBotId).toBe('hb_enrollment');
  });

  it('preserves a newer credential generation instead of restoring over it after a config failure', async () => {
    mkdirSync(join(root, 'hosted-creds'), { mode: 0o700 });
    writeFileSync(credentialRef, JSON.stringify({
      hbt: 'hbt-old', hostedBotId: 'hb_enrollment', generation: 1, incarnation: 1,
    }), { mode: 0o600 });
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: APP_ID, cliId: 'claude-code', workingDir: '~', allowedUsers: ['owner@example.com'],
      larkTransport: { mode: 'hosted', platformUrl: PLATFORM_URL, hostedBotId: 'hb_enrollment', credentialRef },
    }]), { mode: 0o600 });
    const instance = new HostedEnrollmentService({
      botsJsonPath,
      readBinding: () => binding,
      exchange: async () => ({ hbt: 'hbt-this-operation' }),
      runConfigMutation: async () => {
        // The staged write has finished. Another generation wins before the
        // config coordinator reports failure; rollback must not overwrite it.
        writeFileSync(credentialRef, JSON.stringify({
          hbt: 'hbt-newer-other-operation', hostedBotId: 'hb_enrollment', generation: 99, incarnation: 1,
        }), { mode: 0o600 });
        throw new Error('simulated coordinator failure');
      },
      isRunning: () => true,
      stopBot: vi.fn(async () => ({ ok: true })),
      startBot: vi.fn(async () => ({ ok: true })),
    });

    let thrown: unknown;
    await instance.apply(request({ generation: 2 })).catch(error => { thrown = error; });
    expect(JSON.parse(readFileSync(credentialRef, 'utf8'))).toMatchObject({
      hbt: 'hbt-newer-other-operation', generation: 99, incarnation: 1,
    });
    expect(thrown).toMatchObject({ code: 'rollback_failed', statusCode: 500 });
    expect(lstatSync(credentialRef).mode & 0o777).toBe(0o600);
  });

  it('keeps the credential committed by a successful duplicate apply when its peer fails', async () => {
    writeExistingHosted({
      platformUrl: PLATFORM_URL, hostedBotId: 'hb_enrollment', generation: 1, incarnation: 1,
    });
    let firstAtConfig!: () => void;
    const atConfig = new Promise<void>(resolve => { firstAtConfig = resolve; });
    const first = new HostedEnrollmentService({
      botsJsonPath,
      readBinding: () => binding,
      exchange: async () => ({ hbt: 'hbt-duplicate-generation' }),
      runConfigMutation: async () => {
        firstAtConfig();
        // Give the competing instance a deterministic opportunity to run when
        // the outer transaction lock is removed by mutation testing.
        await new Promise(resolve => setTimeout(resolve, 25));
        throw new Error('first coordinator failed');
      },
      isRunning: () => false,
      stopBot: vi.fn(async () => ({ ok: true })),
      startBot: vi.fn(async () => ({ ok: true })),
    });
    const second = service({
      exchange: async () => ({ hbt: 'hbt-duplicate-generation' }),
      isRunning: false,
    });

    const firstResultPromise = first.apply(request({ generation: 2 })).then(() => null, error => error);
    await atConfig;
    const secondResultPromise = second.instance.apply(request({ generation: 2 }));
    const [firstResult, secondResult] = await Promise.all([firstResultPromise, secondResultPromise]);

    expect(firstResult).toMatchObject({ code: 'config_write_failed' });
    expect(secondResult).toMatchObject({ ok: true, transportMode: 'hosted' });
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0].larkTransport.mode).toBe('hosted');
    expect(JSON.parse(readFileSync(credentialRef, 'utf8'))).toMatchObject({
      hbt: 'hbt-duplicate-generation', generation: 2, incarnation: 3,
    });
  });

  it('rolls back bots.json and the new credential when lifecycle startup fails', async () => {
    const previous = [{
      larkAppId: APP_ID, larkAppSecret: 'rollback-secret', cliId: 'claude-code',
      workingDir: '~', allowedUsers: ['owner@example.com'],
    }];
    writeFileSync(botsJsonPath, JSON.stringify(previous), { mode: 0o600 });
    const startBot = vi.fn()
      .mockResolvedValueOnce({ ok: false, message: 'private startup detail' })
      .mockResolvedValueOnce({ ok: true });
    const { instance } = service({ startBot });
    let thrown: unknown;
    await instance.apply(request()).catch(error => { thrown = error; });
    expect(thrown).toMatchObject({ code: 'lifecycle_failed' });
    expect(String(thrown)).not.toContain('one-time-code-canary');
    expect(String(thrown)).not.toContain('hbt-runtime-canary');
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))).toEqual(previous);
    expect(existsSync(credentialRef)).toBe(false);
    expect(startBot).toHaveBeenCalledTimes(2);
  });

  it('refuses a symlink credential target without modifying its destination', async () => {
    const destination = join(root, 'destination.json');
    writeFileSync(destination, 'do-not-overwrite', { mode: 0o600 });
    const directory = join(root, 'hosted-creds');
    mkdirSync(directory, { mode: 0o700 });
    symlinkSync(destination, credentialRef);
    const exchange = vi.fn(async () => ({ hbt: 'hbt-must-not-be-written' }));
    const { instance } = service({ exchange });
    await expect(instance.apply(request(), {
      createBot: {
        larkAppId: APP_ID,
        cliId: 'claude-code',
        workingDir: '~',
        allowedUsers: ['owner@example.com'],
      },
    })).rejects.toMatchObject({ code: 'credential_write_failed' });
    expect(exchange).not.toHaveBeenCalled();
    expect(readFileSync(destination, 'utf8')).toBe('do-not-overwrite');
    expect(existsSync(botsJsonPath)).toBe(false);
  });

  it('fails fast on local preconditions before unbinding the previous platform or consuming the enrollment code', async () => {
    // 1. bot_not_found: no bots.json row and no createBot -> no exchange, no credential dir.
    const exchangeMissing = vi.fn(async () => ({ hbt: 'must-not-run' }));
    const missingSvc = service({ exchange: exchangeMissing });
    await expect(missingSvc.instance.apply(request())).rejects.toMatchObject({
      code: 'bot_not_found', statusCode: 404,
    });
    expect(exchangeMissing).not.toHaveBeenCalled();
    expect(missingSvc.unbindPost).not.toHaveBeenCalled();
    expect(existsSync(join(root, 'hosted-creds'))).toBe(false);

    // 2. bot_owner_required (empty & unverifiable ou_) -> no exchange, no credential dir.
    const exchangeOwner = vi.fn(async () => ({ hbt: 'must-not-run' }));
    const ownerSvc = service({ exchange: exchangeOwner });
    await expect(ownerSvc.instance.apply(request(), {
      createBot: { larkAppId: APP_ID, cliId: 'claude-code', workingDir: '~', allowedUsers: [] },
    })).rejects.toMatchObject({ code: 'bot_owner_required', statusCode: 400 });
    await expect(ownerSvc.instance.apply(request(), {
      createBot: {
        larkAppId: APP_ID,
        cliId: 'claude-code',
        workingDir: '~',
        allowedUsers: ['ou_unverified_owner'],
      },
    })).rejects.toMatchObject({ code: 'bot_owner_required', statusCode: 400 });
    await expect(ownerSvc.instance.apply(request(), {
      createBot: {
        larkAppId: 'cli_other_app',
        cliId: 'claude-code',
        workingDir: '~',
        allowedUsers: ['owner@example.com'],
      },
    })).rejects.toMatchObject({ code: 'invalid_enrollment_request', statusCode: 400 });
    expect(exchangeOwner).not.toHaveBeenCalled();
    expect(existsSync(join(root, 'hosted-creds'))).toBe(false);

    // 3. Cross-platform override with local conflicts: brand mismatch, activation conflict, bot_already_exists.
    const brandPrevious = writeExistingHosted({ brand: 'lark' });
    const exchangeBrand = vi.fn(async () => ({ hbt: 'must-not-run' }));
    const brandSvc = service({ exchange: exchangeBrand });
    await expect(brandSvc.instance.apply(request({
      brand: 'feishu',
      allowCrossPlatformOverride: true,
    }))).rejects.toMatchObject({ code: 'enrollment_brand_conflict', statusCode: 409 });
    expect(brandSvc.unbindPost).not.toHaveBeenCalled();
    expect(exchangeBrand).not.toHaveBeenCalled();
    expect(readFileSync(botsJsonPath, 'utf8')).toBe(brandPrevious.bots);
    expect(readFileSync(credentialRef, 'utf8')).toBe(brandPrevious.credential);

    rmSync(join(root, 'hosted-creds'), { recursive: true, force: true });
    const activationPrevious = writeExistingHosted({ activationStarting: true });
    const exchangeActivation = vi.fn(async () => ({ hbt: 'must-not-run' }));
    const activationSvc = service({ exchange: exchangeActivation });
    await expect(activationSvc.instance.apply(request({
      allowCrossPlatformOverride: true,
    }))).rejects.toMatchObject({ code: 'enrollment_conflict', statusCode: 409 });
    expect(activationSvc.unbindPost).not.toHaveBeenCalled();
    expect(exchangeActivation).not.toHaveBeenCalled();
    expect(readFileSync(botsJsonPath, 'utf8')).toBe(activationPrevious.bots);
    expect(readFileSync(credentialRef, 'utf8')).toBe(activationPrevious.credential);

    rmSync(join(root, 'hosted-creds'), { recursive: true, force: true });
    const existsPrevious = writeExistingHosted();
    const exchangeExists = vi.fn(async () => ({ hbt: 'must-not-run' }));
    const existsSvc = service({ exchange: exchangeExists });
    await expect(existsSvc.instance.apply(request({
      allowCrossPlatformOverride: true,
    }), {
      createBot: {
        larkAppId: APP_ID,
        cliId: 'claude-code',
        workingDir: '~',
        allowedUsers: ['owner@example.com'],
      },
    })).rejects.toMatchObject({ code: 'bot_already_exists', statusCode: 409 });
    expect(existsSvc.unbindPost).not.toHaveBeenCalled();
    expect(exchangeExists).not.toHaveBeenCalled();
    expect(readFileSync(botsJsonPath, 'utf8')).toBe(existsPrevious.bots);
    expect(readFileSync(credentialRef, 'utf8')).toBe(existsPrevious.credential);
  });

  it('re-validates local preconditions inside the atomic lock to prevent TOCTOU drift', async () => {
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: APP_ID,
      cliId: 'claude-code',
      workingDir: '~',
      allowedUsers: ['owner@example.com'],
    }]), { mode: 0o600 });
    const exchange = vi.fn(async () => {
      // Drift occurs between the read-only precheck and the atomic commit lock.
      writeFileSync(botsJsonPath, JSON.stringify([{
        larkAppId: APP_ID,
        brand: 'lark',
        cliId: 'claude-code',
        workingDir: '~',
        allowedUsers: ['owner@example.com'],
      }]), { mode: 0o600 });
      return { hbt: 'hbt-toctou-canary' };
    });
    const { instance } = service({ exchange, isRunning: false });
    await expect(instance.apply(request({ brand: 'feishu' }))).rejects.toMatchObject({
      code: 'enrollment_brand_conflict', statusCode: 409,
    });
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(existsSync(credentialRef)).toBe(false);
    expect(JSON.parse(readFileSync(botsJsonPath, 'utf8'))[0].brand).toBe('lark');
  });

  it('treats equivalent number and decimal-string fences identically across exchange, idempotency, and operationId', async () => {
    expect(normalizeHostedFenceNumber(7)).toBe(7);
    expect(normalizeHostedFenceNumber('7')).toBe(7);
    expect(normalizeHostedFenceNumber(String(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);
    expect(() => normalizeHostedFenceNumber(0)).toThrow();
    expect(() => normalizeHostedFenceNumber(-1)).toThrow();
    expect(() => normalizeHostedFenceNumber(1.5)).toThrow();
    expect(() => normalizeHostedFenceNumber('07')).toThrow();
    expect(() => normalizeHostedFenceNumber(' 7')).toThrow();
    expect(() => normalizeHostedFenceNumber('9007199254740992')).toThrow();
    expect(hostedFenceEquals(7, '7')).toBe(true);
    expect(hostedFenceEquals('7', 7)).toBe(true);
    expect(hostedFenceEquals(7, 8)).toBe(false);
    expect(hostedFenceEquals('07', 7)).toBe(false);
    expect(hostedFenceEquals(0, 0)).toBe(false);

    // 1. Exchange returning decimal strings matches numeric request and rejects non-canonical strings.
    writeFileSync(botsJsonPath, JSON.stringify([{
      larkAppId: APP_ID, cliId: 'claude-code', workingDir: '~', allowedUsers: ['owner@example.com'],
    }]), { mode: 0o600 });
    const badExchange = vi.fn(async () => ({
      hbt: 'hbt-bad-fence',
      generation: '07',
      incarnation: '3',
    }));
    const badSvc = service({ exchange: badExchange, isRunning: false });
    await expect(badSvc.instance.apply(request({ generation: 7, incarnation: 3 }))).rejects.toMatchObject({
      code: 'invalid_enrollment_response', statusCode: 502,
    });

    const stringExchange = vi.fn(async () => ({
      hbt: 'hbt-fence-ok',
      generation: '7',
      incarnation: '3',
    }));
    const { instance, stopBot, startBot } = service({ exchange: stringExchange, isRunning: true });
    await expect(instance.apply(request({ generation: 7, incarnation: 3 }))).resolves.toMatchObject({
      ok: true, transportMode: 'hosted', restarted: true,
    });
    expect(JSON.parse(readFileSync(credentialRef, 'utf8'))).toEqual({
      hbt: 'hbt-fence-ok', hostedBotId: 'hb_enrollment', generation: 7, incarnation: 3,
    });

    // 2. isAlreadyApplied matches string-typed fences on disk against numeric request (and vice versa).
    writeFileSync(credentialRef, JSON.stringify({
      hbt: 'hbt-fence-ok', hostedBotId: 'hb_enrollment', generation: '7', incarnation: '3',
    }), { mode: 0o600 });
    await expect(instance.apply(request({ generation: 7, incarnation: 3 }))).resolves.toMatchObject({
      ok: true, transportMode: 'hosted', restarted: false,
    });
    await expect(instance.apply(request({ generation: '7', incarnation: '3' }))).resolves.toMatchObject({
      ok: true, transportMode: 'hosted', restarted: false,
    });
    expect(stringExchange).toHaveBeenCalledTimes(1);
    expect(stopBot).toHaveBeenCalledTimes(1);
    expect(startBot).toHaveBeenCalledTimes(1);

    // 3. crossPlatformOperationId is invariant across string vs number fence representations.
    rmSync(join(root, 'hosted-creds'), { recursive: true, force: true });
    writeExistingHosted();
    const retryExchange = vi.fn(async () => ({ hbt: 'hbt-retry-ok' }));
    retryExchange.mockRejectedValueOnce(new HostedEnrollmentError(
      'invalid_enrollment_code', 'controlled first failure', 400,
    ));
    const crossSvc = service({ exchange: retryExchange, isRunning: false });
    await expect(crossSvc.instance.apply(request({
      allowCrossPlatformOverride: true,
      generation: '7',
      incarnation: '3',
    }))).rejects.toMatchObject({ code: 'cross_platform_handoff_incomplete', statusCode: 409 });
    await expect(crossSvc.instance.apply(request({
      allowCrossPlatformOverride: true,
      generation: 7,
      incarnation: 3,
    }))).resolves.toMatchObject({ ok: true, transportMode: 'hosted' });
    expect(crossSvc.unbindPost).toHaveBeenCalledTimes(2);
    expect(crossSvc.unbindPost.mock.calls[0]![1].operationId)
      .toBe(crossSvc.unbindPost.mock.calls[1]![1].operationId);
  });
});

describe('hosted enrollment platform clients', () => {
  it('exchanges the one-time code and parses the platform credential contract', async () => {
    const post = vi.fn(async () => ({ status: 200, json: { data: {
      id: 'credential-id',
      credential: 'hbt-from-platform',
      hostedBotId: 'hb_enrollment',
      machineId: binding.machineId,
      appId: APP_ID,
      issuedAtGeneration: 7,
      incarnation: 3,
      purposes: ['ws'],
      expiresAt: '2026-12-11T13:00:00Z',
    } } }));
    await expect(exchangeHostedEnrollmentCode(binding, 'code-123', { post })).resolves.toEqual({
      hbt: 'hbt-from-platform', id: 'credential-id', hostedBotId: 'hb_enrollment',
      machineId: binding.machineId, appId: APP_ID, generation: 7, incarnation: 3,
    });
    expect(post).toHaveBeenCalledWith(
      `${PLATFORM_URL}/v1/hosted-bot/enroll`,
      { code: 'code-123' },
      expect.objectContaining({ headers: { authorization: 'Bearer machine-token-canary' }, freshConnection: true }),
    );
  });

  it('preserves actionable platform errors without reflecting code, token, or credential', async () => {
    const post = vi.fn(async () => ({ status: 200, json: {
      code: 'hosted_edge_disabled', debug: 'one-time-code-canary hbt-canary machine-token-canary',
    } }));
    let thrown: unknown;
    await exchangeHostedEnrollmentCode(binding, 'one-time-code-canary', { post }).catch(error => { thrown = error; });
    expect(thrown).toMatchObject({ code: 'hosted_edge_disabled' });
    expect(JSON.stringify(thrown)).not.toContain('one-time-code-canary');
    expect(JSON.stringify(thrown)).not.toContain('hbt-canary');
    expect(JSON.stringify(thrown)).not.toContain('machine-token-canary');
  });

  it('creates a same-origin SSO handoff without sending appSecret', async () => {
    const handoffPath = `/hosted-bots?machineId=${binding.machineId}&appId=${APP_ID}&claimId=hocl_test&brand=feishu&source=dashboard`;
    const post = vi.fn(async () => ({ status: 200, json: {
      claimId: 'hocl_test', appId: APP_ID, machineId: binding.machineId,
      expiresAt: '2026-12-11T13:00:00Z', platformUrl: PLATFORM_URL, handoffPath,
    } }));
    await expect(requestHostedMachineClaim(binding, APP_ID, { post })).resolves.toEqual({
      handoffUrl: `${PLATFORM_URL}${handoffPath}`,
      expiresAt: '2026-12-11T13:00:00Z',
    });
    expect(post).toHaveBeenCalledWith(
      `${PLATFORM_URL}/v1/hosted-bot/machine-claim`, { appId: APP_ID },
      expect.objectContaining({ headers: { authorization: 'Bearer machine-token-canary' } }),
    );
    expect(JSON.stringify(post.mock.calls[0])).not.toContain('appSecret');
  });

  it('rejects a cross-origin or mismatched handoff returned by the platform', async () => {
    const post = vi.fn(async () => ({ status: 200, json: {
      claimId: 'hocl_test', appId: APP_ID, machineId: binding.machineId,
      expiresAt: '2026-12-11T13:00:00Z', platformUrl: PLATFORM_URL,
      handoffPath: `https://attacker.example/steal?claimId=hocl_test&appId=${APP_ID}&machineId=${binding.machineId}&source=dashboard`,
    } }));
    await expect(requestHostedMachineClaim(binding, APP_ID, { post }))
      .rejects.toMatchObject({ code: 'invalid_enrollment_response' });
  });

  it('rejects duplicated handoff query parameters that could smuggle a conflicting value', async () => {
    const handoffPath = `/hosted-bots?machineId=${binding.machineId}&appId=${APP_ID}&claimId=hocl_test&brand=feishu&brand=lark&source=dashboard`;
    const post = vi.fn(async () => ({ status: 200, json: {
      claimId: 'hocl_test', appId: APP_ID, machineId: binding.machineId,
      expiresAt: '2026-12-11T13:00:00Z', platformUrl: PLATFORM_URL, handoffPath,
    } }));
    await expect(requestHostedMachineClaim(binding, APP_ID, { post }))
      .rejects.toMatchObject({ code: 'invalid_enrollment_response' });
  });

  it('rejects incomplete credential responses without leaking their contents', async () => {
    const post = vi.fn(async () => ({ status: 200, json: { credential: 'hbt-canary' } }));
    let thrown: unknown;
    await exchangeHostedEnrollmentCode(binding, 'one-time-code-canary', { post }).catch(error => { thrown = error; });
    expect(thrown).toMatchObject({ code: 'invalid_enrollment_response' });
    expect(JSON.stringify(thrown)).not.toContain('hbt-canary');
  });
});
