import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  HOSTED_APP_ID,
  HOSTED_BOT_ID,
  HOSTED_GENERATION,
  HOSTED_HBT,
  HOSTED_INCARNATION,
  MACHINE_SECRET_CANARY,
  PLATFORM_TAT,
  machineTrafficText,
  startMockStack,
  type MockStack,
} from './helpers/hosted-edge-mock.js';
import type { LarkRequestTransportOptions } from '../src/im/lark/hosted/request-executor.js';
import {
  applyScopesUnverified,
  BOTMUX_REQUIRED_SCOPES,
  checkRequiredScopes as checkSetupScopes,
  readCriticalScopesFromApplicationInfo,
  validateCredentials,
} from '../src/setup/verify-permissions.js';
import {
  detectUnusableOwnerEntries,
  resolveScannerAllowedUser,
  resolveSessionEmailAllowedUser,
} from '../src/setup/owner-identity.js';
import { completeRegisteredApp, readRegistrationScopes } from '../src/setup/registration-manifest.js';
import { lookupAppVersionReview } from '../src/utils/lark-app-version.js';
import {
  __testOnly_resetBotRegistry,
  parseBotConfigsFromText,
  registerBot,
  type BotConfig,
} from '../src/bot-registry.js';
import { ensureDashboardLarkClient } from '../src/dashboard/lark-client.js';
import { larkGet } from '../src/im/lark/lark-get.js';
import {
  __testOnly_resetAllBotClients,
  findLocalBotInChat,
} from '../src/im/lark/client.js';

let stack: MockStack;
let root: string;
let credentialRef: string;
let directFetch: ReturnType<typeof vi.fn>;
let expectedMachineAuthorization: string | undefined;

function transportOptions(): LarkRequestTransportOptions {
  return {
    larkTransport: {
      mode: 'hosted',
      platformUrl: stack.edgeBase,
      hostedBotId: HOSTED_BOT_ID,
    },
    hostedTransport: {
      credentialProvider: async () => ({ hbt: HOSTED_HBT, hostedBotId: HOSTED_BOT_ID }),
      generationProvider: async () => ({ generation: HOSTED_GENERATION, incarnation: HOSTED_INCARNATION }),
      allowLoopbackHttp: true,
    },
  };
}

function persistedConfig(overrides: Record<string, unknown> = {}): BotConfig {
  return parseBotConfigsFromText(JSON.stringify([{
    larkAppId: HOSTED_APP_ID,
    larkAppSecret: MACHINE_SECRET_CANARY,
    clientAssertion: { command: MACHINE_SECRET_CANARY },
    cliId: 'claude-code',
    larkTransport: {
      mode: 'hosted', platformUrl: stack.edgeBase,
      credentialRef, hostedBotId: HOSTED_BOT_ID,
    },
    ...overrides,
  }]))[0]!;
}

beforeEach(async () => {
  expectedMachineAuthorization = undefined;
  root = mkdtempSync(join(tmpdir(), 'hosted-request-executor-'));
  credentialRef = join(root, 'hosted-credential.json');
  writeFileSync(credentialRef, JSON.stringify({
    hbt: HOSTED_HBT,
    hostedBotId: HOSTED_BOT_ID,
    generation: HOSTED_GENERATION,
    incarnation: HOSTED_INCARNATION,
  }), { mode: 0o600 });
  chmodSync(credentialRef, 0o600);
  vi.stubEnv('NODE_ENV', 'test');
  vi.stubEnv('BOTMUX_HOSTED_ALLOW_LOOPBACK_HTTP', '1');
  __testOnly_resetBotRegistry();
  __testOnly_resetAllBotClients();
  stack = await startMockStack();
  directFetch = vi.fn(async (input: unknown) => {
    throw new Error(`direct fetch is forbidden in hosted mode: ${String(input)}`);
  });
  vi.stubGlobal('fetch', directFetch);
});

afterEach(async () => {
  try {
    expect(directFetch).not.toHaveBeenCalled();
    const machineRequests = stack.requests.filter(request => request.role === 'machine->edge');
    expect(machineRequests.length).toBeGreaterThan(0);
    for (const request of machineRequests) {
      expect(request.url).not.toMatch(/^https:\/\/(?:open|accounts)\./);
      expect(request.headers.authorization).toBe(expectedMachineAuthorization ?? `Bearer ${HOSTED_HBT}`);
      expect(request.headers['x-botmux-hosted-bot-id']).toBe(HOSTED_BOT_ID);
      expect(request.headers['x-botmux-hosted-generation']).toBe(String(HOSTED_GENERATION));
      expect(request.headers['x-botmux-hosted-incarnation']).toBe(String(HOSTED_INCARNATION));
    }
    const traffic = machineTrafficText(stack);
    expect(traffic).not.toContain(MACHINE_SECRET_CANARY);
    expect(traffic).not.toContain(PLATFORM_TAT);
    expect(traffic).not.toContain('hosted-local-only-assertion');
    // The sole exchange belongs to the mock platform during stack startup.
    expect(stack.tokenExchanges).toHaveLength(1);
    expect(machineRequests.some(request => request.path.includes('tenant_access_token'))).toBe(false);
  } finally {
    __testOnly_resetBotRegistry();
    __testOnly_resetAllBotClients();
    await stack.stop();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

describe('hosted request executor with real SDK and loopback edge', () => {
  it('runs setup credential and scope checks without appSecret or a tenant token result', async () => {
    const options = transportOptions();
    const credential = await validateCredentials(
      HOSTED_APP_ID, MACHINE_SECRET_CANARY, 'feishu', options,
    );
    expect(credential).toEqual({ ok: true, credentialKind: 'hosted' });
    expect(credential).not.toHaveProperty('tenantAccessToken');

    const readback = await readCriticalScopesFromApplicationInfo(
      HOSTED_APP_ID, MACHINE_SECRET_CANARY, 'feishu', options,
    );
    expect(readback.ok).toBe(true);
    if (readback.ok) expect(readback.granted).toContain('im:message');

    const scopes = await checkSetupScopes(
      HOSTED_APP_ID, MACHINE_SECRET_CANARY, 'feishu', undefined, options,
    );
    expect(scopes.ok).toBe(true);
    expect(await applyScopesUnverified(HOSTED_APP_ID, MACHINE_SECRET_CANARY, options)).toMatchObject({
      status: 'submitted', code: 0,
    });
  });

  it('classifies hosted proxy failures without exposing credential material', async () => {
    stack.controls.httpFaults.push({
      match: /\/bot\/v3\/info/,
      status: 503,
      headers: { 'x-botmux-proxy-error': 'upstream_unavailable' },
      body: { code: 503, msg: 'unavailable' },
    });
    const result = await validateCredentials(HOSTED_APP_ID, MACHINE_SECRET_CANARY, 'feishu', transportOptions());
    expect(result).toMatchObject({ ok: false, error: 'network' });
    if (!result.ok) {
      expect(result.message).toContain('upstream_unavailable');
      expect(result.message).not.toContain(MACHINE_SECRET_CANARY);
      expect(result.message).not.toContain(HOSTED_HBT);
    }
  });

  it('does not echo raw proxy hosts or IP addresses from hosted proxy errors', async () => {
    stack.controls.httpFaults.push({
      match: /\/bot\/v3\/info/,
      status: 503,
      headers: { 'x-botmux-proxy-error': 'proxy.corp.invalid 10.20.30.40' },
      body: { code: 503, msg: 'unavailable' },
    });
    const result = await validateCredentials(HOSTED_APP_ID, MACHINE_SECRET_CANARY, 'feishu', transportOptions());
    expect(result).toMatchObject({ ok: false, error: 'network', networkSubtype: 'proxy' });
    if (!result.ok) {
      expect(result.message).not.toContain('proxy.corp.invalid');
      expect(result.message).not.toContain('10.20.30.40');
      expect(result.detail).not.toContain('proxy.corp.invalid');
      expect(result.detail).not.toContain('10.20.30.40');
      expect(result.detail).toBe('proxy_error');
    }
  });

  it('stops hosted registration before config PATCH when edge authentication fails', async () => {
    const options = transportOptions();
    options.hostedTransport!.credentialProvider = async () => ({
      hbt: 'hbt_invalid_for_test', hostedBotId: HOSTED_BOT_ID,
    });
    expectedMachineAuthorization = 'Bearer hbt_invalid_for_test';
    const web = vi.fn(async () => ({
      ok: false as const, reason: 'aborted' as const,
      message: 'test stop', redirectConfigured: false,
    }));
    await completeRegisteredApp({
      appId: HOSTED_APP_ID,
      appSecret: MACHINE_SECRET_CANARY,
      brand: 'feishu',
      ...options,
    }, { scopes: { tenant: [], user: [] } }, web as any);

    const machine = stack.requests.filter(request => request.role === 'machine->edge');
    expect(machine).toHaveLength(1);
    expect(machine[0]?.path).toContain('/lark-proxy/open-apis/bot/v3/info/');
    expect(stack.requests.some(request => request.path.includes('/config'))).toBe(false);
  });

  it('resolves owner identities and registration scopes through the same proxy', async () => {
    const options = transportOptions();
    await expect(resolveScannerAllowedUser(
      HOSTED_APP_ID, MACHINE_SECRET_CANARY, 'ou_source', 'feishu', options,
    )).resolves.toBe('on_hosted_owner');
    await expect(resolveSessionEmailAllowedUser(
      HOSTED_APP_ID, MACHINE_SECRET_CANARY, 'owner@example.com', 'feishu', options,
    )).resolves.toBe('on_hosted_owner');
    await expect(detectUnusableOwnerEntries(
      HOSTED_APP_ID, MACHINE_SECRET_CANARY, 'feishu',
      ['ou_source', 'on_owner', 'owner@example.com', '+14155550123'], options,
    )).resolves.toEqual([]);

    const registration = await readRegistrationScopes({
      appId: HOSTED_APP_ID,
      appSecret: MACHINE_SECRET_CANARY,
      brand: 'feishu',
      ...options,
    }, { tenant: ['im:message'], user: ['scope:0'] });
    expect(registration).toMatchObject({ grantedCount: 2, missing: { tenant: [], user: [] } });

    await expect(lookupAppVersionReview(
      HOSTED_APP_ID, MACHINE_SECRET_CANARY, 'feishu', options,
    )).resolves.toMatchObject({
      state: 'in_review', version: '1.2.3', versionId: 'ov_hosted_pending',
    });
  });

  it('loads real hosted bots.json for the multi-Bot membership probe', async () => {
    const botsPath = join(root, 'bots.json');
    writeFileSync(botsPath, JSON.stringify([{
      larkAppId: HOSTED_APP_ID,
      cliId: 'claude-code',
      larkTransport: {
        mode: 'hosted', platformUrl: stack.edgeBase,
        credentialRef, hostedBotId: HOSTED_BOT_ID,
      },
    }]), { mode: 0o600 });
    vi.stubEnv('BOTS_CONFIG', botsPath);

    await expect(findLocalBotInChat('oc_hosted_probe')).resolves.toEqual({
      larkAppId: HOSTED_APP_ID, cliId: 'claude-code',
    });
    expect(stack.requests.some(request => request.role === 'machine->edge'
      && request.path.endsWith('/members/is_in_chat'))).toBe(true);
  });

  it('uses registered hosted clients for Dashboard and daemon bot self-checks', async () => {
    const config = persistedConfig({ vcMeetingAgent: { enabled: false } });
    const dashboardClient = ensureDashboardLarkClient(HOSTED_APP_ID, { loadConfigs: () => [config] });
    const dashboardInfo = await larkGet(dashboardClient, '/open-apis/bot/v3/info/');
    expect(dashboardInfo.bot.open_id).toBe('ou_hosted_bot');

    registerBot(config);
    // Legacy app-version callers omit transport; only this path inherits the
    // registered hosted identity explicitly.
    await expect(lookupAppVersionReview(
      HOSTED_APP_ID, MACHINE_SECRET_CANARY, 'feishu',
    )).resolves.toMatchObject({ state: 'in_review', version: '1.2.3' });
    const dispatcher = await import('../src/im/lark/event-dispatcher.js');
    await expect(dispatcher.fetchBotProfileFromLark(HOSTED_APP_ID)).resolves.toEqual({
      openId: 'ou_hosted_bot', name: 'Hosted Contract Bot', avatarUrl: 'https://example.com/bot.png',
    });

    stack.controls.applicationScopes = BOTMUX_REQUIRED_SCOPES.map(scope => ({
      scope: scope.name, token_types: ['tenant', 'user'],
    }));
    await dispatcher.checkRequiredScopes(HOSTED_APP_ID);
    expect(stack.requests.some(request => request.role === 'machine->edge'
      && /\/application\/v6\/applications\//.test(request.path))).toBe(true);
  });
});
