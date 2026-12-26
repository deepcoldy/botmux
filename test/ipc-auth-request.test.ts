import { spawn, type ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { startIpcServer, setIpcAuthSecret, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import { daemonIpcAuthHeaders } from '../src/core/daemon-ipc-auth.js';
import { readAttestedProcessStartIdentity } from '../src/utils/process-identity.js';
import * as workerPool from '../src/core/worker-pool.js';
import * as botRegistry from '../src/bot-registry.js';
import * as identities from '../src/im/lark/identity-cache.js';
import * as tokens from '../src/utils/user-token.js';
import * as cliIdentity from '../src/core/cli-identity.js';
import * as larkClient from '../src/im/lark/client.js';
import * as escalation from '../src/core/auth-link-escalation.js';
import { AuthLinkWriteCancelledError } from '../src/core/auth-link-delivery.js';
import { config } from '../src/config.js';
import { rememberLarkToolDelegation, clearLarkToolDelegations } from '../src/core/lark-tool-delegation.js';
import * as meegoAuth from '../src/services/meego-auth.js';
import * as bytedcliAuth from '../src/services/bytedcli-auth.js';
import * as larkCliAuth from '../src/services/lark-cli-auth.js';
import { __resetUnattendedNoticesForTest } from '../src/core/capability-authorization.js';
import { sessionAuthRequests } from '../src/core/session-auth-requests.js';
import { __resetProviderAuthForTest } from '../src/core/provider-auth-request.js';
import * as providerAuth from '../src/core/provider-auth-request.js';
import { meegoAuthorizationContinuation } from '../src/core/meego-authorization-continuation.js';
import { platformAuthorizationContinuation } from '../src/core/platform-authorization-continuation.js';
import { __resetPersonDirectoryForTest } from '../src/services/person-directory.js';
import { __setPlatformCredentialDepsForTest } from '../src/core/platform-credential-source.js';
import { __resetPlatformAuthorizationRequestForTest } from '../src/core/platform-authorization-request.js';
import { activePlatformScopeFallback, __resetPlatformScopeFallbackForTest } from '../src/core/lark-scope-fallback.js';
import * as cliAuthEpoch from '../src/services/cli-auth-epoch.js';
import * as personDirectory from '../src/services/person-directory.js';
import type { CredentialGrantRequest, CredentialGrantResult } from '../src/platform/credential-grant-client.js';
import { GRANT_WAIT_CAP_MS } from '../src/platform/credential-grant-budget.js';
import * as credentialRequestClient from '../src/platform/credential-request-client.js';
import * as turnCliIdentity from '../src/core/turn-cli-identity.js';
import { parseTriggerUserAuthConfig, type TriggerUserAuthConfig } from '../src/services/trigger-user-auth.js';
import { t } from '../src/i18n/index.js';
import { syncHostedOAuthApp, setHostedOAuthTransport, type HostedOAuthTransport } from '../src/utils/hosted-oauth-transport.js';
import {
  handleUserAuthorizationCardAction,
  USER_OAUTH_RESTART_ACTION,
  __testOnly_resetUserAuthorizationCards,
} from '../src/core/user-authorization-card.js';

const CAP = 'ab'.repeat(32);
const SECRET = 'auth-request-test-secret';
const AUTH_URL = 'https://accounts.feishu.cn/oauth/device?user_code=test';
let poll: ReturnType<typeof vi.fn>;
let requestId: string;
let ipc: IpcServerHandle;
let session: any;

beforeEach(async () => {
  platformAuthorizationContinuation.resetForTest();
  __resetPersonDirectoryForTest();
  __resetPlatformScopeFallbackForTest();
  session = {
    session: { sessionId: 'auth-session', status: 'active', backendType: 'pty', rootMessageId: 'om_root' },
    // A 1:1 chat with the requester: the interactive card is replied inline;
    // groups use DM/ephemeral delivery and the CLI never receives the URL.
    larkAppId: 'cli_test', chatId: 'oc_test', chatType: 'p2p',
    worker: { killed: false, pid: process.pid }, workerGeneration: 4,
    managedTurnOrigin: { capability: CAP, turnId: 'om_turn', callerOpenId: 'ou_sender' },
    // F3: the worker spawn report is the daemon's only identity-model input.
    reportedIdentityModel: { model: process.platform === 'linux' ? 'proven' : 'single',
      sandboxEngaged: false, loopbackShared: true,
      workerPid: process.pid, workerGeneration: 4, reportedAt: 1 },
  };
  vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === 'auth-session' ? session : undefined);
  vi.spyOn(botRegistry, 'getBot').mockReturnValue({ config: { larkAppId: 'cli_test', larkAppSecret: 'test-secret', triggerUserAuth: { enabled: true, tools: ['lark-cli'] } } } as any);
  vi.spyOn(identities, 'getIdentity').mockReturnValue({ openId: 'ou_sender', type: 'user', source: 'sender', updatedAt: 0 });
  vi.spyOn(identities, 'resolveVerifiedUserIdentity').mockResolvedValue(undefined);
  poll = vi.fn().mockResolvedValue({ status: 'pending' });
  vi.spyOn(tokens, 'requestUserAuthorization').mockResolvedValue({
    authUrl: AUTH_URL, scopes: ['offline_access', 'im:chat:read'], expiresIn: 600, flow: 'device_code' as const, poll,
  });
  vi.spyOn(cliIdentity, 'refreshSessionIdentity').mockReturnValue(true);
  vi.spyOn(cliIdentity, 'sessionIdentityMaterialPresent').mockReturnValue(true);
  vi.spyOn(larkClient, 'replyMessage').mockResolvedValue('om_reply');
  vi.spyOn(larkClient, 'sendMessage').mockResolvedValue('om_sent');
  vi.spyOn(larkClient, 'updateMessage').mockResolvedValue(undefined);
  vi.spyOn(larkClient, 'deleteEphemeralCard').mockResolvedValue(true);
  setIpcAuthSecret(SECRET);
  ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
});

afterEach(async () => {
  platformAuthorizationContinuation.close();
  vi.useRealTimers();
  __setPlatformCredentialDepsForTest(null);
  __resetPlatformScopeFallbackForTest();
  clearLarkToolDelegations(config.session.dataDir, 'auth-session');
  await ipc.close();
  __testOnly_resetUserAuthorizationCards();
  setIpcAuthSecret(null);
  vi.restoreAllMocks();
});

function post(action = 'auth-request', overrides: Record<string, unknown> = {}, signed = false) {
  const path = `/api/sessions/auth-session/${action}`;
  const headers = signed
    ? daemonIpcAuthHeaders({ secret: SECRET, port: ipc.port, method: 'POST', path, headers: { 'content-type': 'application/json' } })
    : { 'content-type': 'application/json' };
  return fetch(`http://127.0.0.1:${ipc.port}${path}`, {
    method: 'POST', headers,
    body: JSON.stringify({ scopes: ['im:chat:read'], originCapability: CAP, originTurnId: 'om_turn', ...overrides }),
  });
}

function seedProviderRuntimeRoot(pid = process.pid): void {
  const procStart = readAttestedProcessStartIdentity(pid)!;
  session.localProcessAttestation = {
    backendType: 'pty', credentialIsolated: false,
    cliPid: pid, cliProcStart: procStart, workerGeneration: session.workerGeneration,
  };
}

function promoteBotOwnerAuth(policy: TriggerUserAuthConfig): void {
  session.managedTurnOrigin = {
    capability: CAP, turnId: 'om_turn', callerOpenId: 'ou_sourcebot',
    trustedCaller: {
      requestUserOpenId: 'ou_sourcebot', requestUserUnionId: 'on_sourcebot',
      requestLarkAppId: 'cli_test', senderType: 'bot',
      botOwner: {
        openId: 'ou_boundowner', unionId: 'on_boundowner',
        email: 'bound@example.com', source: 'bot_config',
      },
    },
  };
  vi.mocked(botRegistry.getBot).mockReturnValue({ config: {
    larkAppId: 'cli_test', larkAppSecret: 'test-secret', triggerUserAuth: policy,
  }, resolvedBlockedUsers: [] } as any);
}

describe('legacy auto scope revalidation', () => {
  it('re-probes after memory loss and reuses a covering local grant without reauthorizing', async () => {
    const required = 'im:chat:read';
    vi.mocked(botRegistry.getBot).mockReturnValue({ config: {
      larkAppId: 'cli_test', larkAppSecret: 'test-secret',
      triggerUserAuth: { enabled: true, tools: ['lark-cli'], credentialSource: 'auto' },
    } } as any);
    __setPlatformCredentialDepsForTest({
      readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'm-1' }),
      resolveUnionId: async () => 'on_sender',
    });
    const platformRequest = vi.spyOn(credentialRequestClient, 'requestCredentialAuthorization')
      .mockResolvedValue({ ok: false, reason: 'scope_not_enabled', notEnabledScopes: [required] });
    vi.spyOn(tokens, 'checkUserTokenScopes').mockReturnValue({
      state: 'ready', grantedScopes: [required], missingScopes: [],
    });
    const response = await post('auth-request', { scopes: [required] });
    expect(response.status).toBe(200);
    const body = await response.json() as any;
    expect(body).toMatchObject({ ok: true, status: 'ready', credentialSource: 'local', missingScopes: [] });
    expect(body.message).toContain(required);
    expect(platformRequest).toHaveBeenCalledTimes(1);
    expect(platformRequest.mock.calls[0][0]).toMatchObject({
      sessionId: 'auth-session', turnId: 'om_turn', scopes: [required],
    });
    expect(tokens.requestUserAuthorization).not.toHaveBeenCalled();
    expect(activePlatformScopeFallback({
      platformUrl: 'https://platform.example.test', appId: 'cli_test', openId: 'ou_sender',
    })?.requestedScopes).toEqual([required]);
  });

  it('adopts the covering local grant into the current turn snapshot before the immediate retry', async () => {
    const required = 'im:message.group_msg:get_as_user';
    vi.mocked(botRegistry.getBot).mockReturnValue({ config: {
      larkAppId: 'cli_test', larkAppSecret: 'test-secret',
      triggerUserAuth: { enabled: true, tools: ['lark-cli'], credentialSource: 'auto' },
    } } as any);
    __setPlatformCredentialDepsForTest({
      readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'm-1' }),
      resolveUnionId: async () => 'on_sender',
    });
    vi.spyOn(credentialRequestClient, 'requestCredentialAuthorization')
      .mockResolvedValue({ ok: false, reason: 'scope_not_enabled', notEnabledScopes: [required] });
    vi.spyOn(tokens, 'checkUserTokenScopes').mockReturnValue({
      state: 'ready', grantedScopes: [required], missingScopes: [],
    });
    vi.spyOn(tokens, 'resolveUserTokenWithScopes').mockResolvedValue({
      accessToken: 'local-covering-token', scopes: [required],
    });
    const refresh = vi.mocked(cliIdentity.refreshSessionIdentity);
    refresh.mockClear();

    const response = await post('auth-request', { scopes: [required] });
    expect(response.status).toBe(200);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh.mock.calls[0]?.[1]).toBe('auth-session');
    expect(refresh.mock.calls[0]?.[2]).toMatchObject({
      tool: 'lark-cli', appId: 'cli_test', userAccessToken: 'local-covering-token',
      turnId: 'om_turn', openId: 'ou_sender',
    });
    expect(refresh.mock.calls[0]?.[3]).toBe(process.platform === 'linux' ? 'proven' : 'single');
  });

  const setupReuseReady = (required: string) => {
    vi.mocked(botRegistry.getBot).mockReturnValue({ config: {
      larkAppId: 'cli_test', larkAppSecret: 'test-secret',
      triggerUserAuth: { enabled: true, tools: ['lark-cli'], credentialSource: 'auto' },
    } } as any);
    __setPlatformCredentialDepsForTest({
      readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'm-1' }),
      resolveUnionId: async () => 'on_sender',
    });
    vi.spyOn(credentialRequestClient, 'requestCredentialAuthorization')
      .mockResolvedValue({ ok: false, reason: 'scope_not_enabled', notEnabledScopes: [required] });
    vi.spyOn(tokens, 'checkUserTokenScopes').mockReturnValue({
      state: 'ready', grantedScopes: [required], missingScopes: [],
    });
  };

  it('does not adopt a second snapshot whose scopes no longer cover the request', async () => {
    const required = 'im:message.group_msg:get_as_user';
    setupReuseReady(required);
    vi.spyOn(tokens, 'resolveUserTokenWithScopes').mockResolvedValue({
      accessToken: 'narrower-replacement-token', scopes: ['im:chat:read'],
    });
    const refresh = vi.mocked(cliIdentity.refreshSessionIdentity);
    refresh.mockClear();

    const response = await post('auth-request', { scopes: [required] });
    expect(response.status).toBe(200);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('aborts the adoption write when the principal auth epoch advances during token resolution', async () => {
    const required = 'im:chat:read';
    setupReuseReady(required);
    let revoked = false;
    const epochSpy = vi.spyOn(cliAuthEpoch, 'readCliAuthEpoch')
      .mockImplementation((openId: string) => (openId === 'ou_sender' && revoked ? 1 : 0));
    vi.spyOn(tokens, 'resolveUserTokenWithScopes').mockImplementation(async () => {
      revoked = true; // epoch advances while the async token read is in flight
      return { accessToken: 'revoked-token', scopes: [required] };
    });
    const refresh = vi.mocked(cliIdentity.refreshSessionIdentity);
    refresh.mockClear();

    try {
      const response = await post('auth-request', { scopes: [required] });
      expect(response.status).toBe(200);
      expect(refresh).not.toHaveBeenCalled();
    } finally {
      epochSpy.mockRestore();
    }
  });

  it('passes a current-turn fence to the fallback republish and honors rotation', async () => {
    const required = 'im:chat:read';
    setupReuseReady(required);
    vi.spyOn(tokens, 'resolveUserTokenWithScopes').mockResolvedValue({
      accessToken: 'local-covering-token', scopes: [required],
    });
    vi.mocked(cliIdentity.refreshSessionIdentity).mockReturnValue(false);
    const publish = vi.spyOn(turnCliIdentity, 'publishTurnCliIdentity').mockResolvedValue([] as any);

    const response = await post('auth-request', { scopes: [required] });
    expect(response.status).toBe(200);
    expect(publish).toHaveBeenCalledTimes(1);
    const args = publish.mock.calls[0]?.[0] as any;
    expect(args?.turnId).toBe('om_turn');
    expect(typeof args?.validateBeforeWrite).toBe('function');
    expect(args.validateBeforeWrite()).toBe(true);
    // A worker generation rotation moves the live turn away from this request.
    session.workerGeneration = 99;
    expect(args.validateBeforeWrite()).toBe(false);
    session.workerGeneration = 4;
    publish.mockRestore();
  });

  it('aborts the adoption write when only the union-id epoch advances', async () => {
    const required = 'im:chat:read';
    setupReuseReady(required);
    const personSpy = vi.spyOn(personDirectory, 'personOf')
      .mockReturnValue({ unionId: 'on_sender', appId: 'cli_test' } as any);
    let revoked = false;
    const epochSpy = vi.spyOn(cliAuthEpoch, 'readCliAuthEpoch')
      .mockImplementation((id: string) => (id === 'on_sender' && revoked ? 1 : 0));
    vi.spyOn(tokens, 'resolveUserTokenWithScopes').mockImplementation(async () => {
      revoked = true;
      return { accessToken: 'union-revoked-token', scopes: [required] };
    });
    const refresh = vi.mocked(cliIdentity.refreshSessionIdentity);
    refresh.mockClear();

    try {
      const response = await post('auth-request', { scopes: [required] });
      expect(response.status).toBe(200);
      expect(refresh).not.toHaveBeenCalled();
    } finally {
      epochSpy.mockRestore();
      personSpy.mockRestore();
    }
  });

  it('aborts the adoption write when the platform binding rotates during token resolution', async () => {
    const required = 'im:chat:read';
    let machineId = 'm-1';
    vi.mocked(botRegistry.getBot).mockReturnValue({ config: {
      larkAppId: 'cli_test', larkAppSecret: 'test-secret',
      triggerUserAuth: { enabled: true, tools: ['lark-cli'], credentialSource: 'auto' },
    } } as any);
    __setPlatformCredentialDepsForTest({
      readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId }),
      resolveUnionId: async () => 'on_sender',
    });
    vi.spyOn(credentialRequestClient, 'requestCredentialAuthorization')
      .mockResolvedValue({ ok: false, reason: 'scope_not_enabled', notEnabledScopes: [required] });
    vi.spyOn(tokens, 'checkUserTokenScopes').mockReturnValue({
      state: 'ready', grantedScopes: [required], missingScopes: [],
    });
    vi.spyOn(tokens, 'resolveUserTokenWithScopes').mockImplementation(async () => {
      machineId = 'm-2'; // binding rotates while the async token read is in flight
      return { accessToken: 'old-binding-token', scopes: [required] };
    });
    const refresh = vi.mocked(cliIdentity.refreshSessionIdentity);
    refresh.mockClear();

    const response = await post('auth-request', { scopes: [required] });
    expect(response.status).toBe(200);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('fences binding rotation inside the direct mixed-tool delivery before local fallback', async () => {
    const required = 'im:chat:read';
    let machineId = 'm-1';
    vi.mocked(botRegistry.getBot).mockReturnValue({ config: {
      larkAppId: 'cli_test', larkAppSecret: 'test-secret',
      triggerUserAuth: parseTriggerUserAuthConfig({
        enabled: true, capabilities: ['lark-user', 'bytecloud'], credentialSource: 'auto',
      }),
    } } as any);
    __setPlatformCredentialDepsForTest({
      readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId }),
      resolveUnionId: async () => 'on_sender',
    });
    const requestSpy = vi.spyOn(credentialRequestClient, 'requestCredentialAuthorization');
    requestSpy
      .mockResolvedValueOnce({ ok: false, reason: 'scope_not_enabled', notEnabledScopes: [required] } as any)
      .mockResolvedValueOnce({ ok: true, status: 'sent', requestId: 'cr_byted', deduped: false } as any);
    vi.spyOn(tokens, 'checkUserTokenScopes').mockReturnValue({
      state: 'ready', grantedScopes: [required], missingScopes: [],
    });
    vi.spyOn(tokens, 'resolveUserTokenWithScopes').mockResolvedValue({
      accessToken: 'local-covering-token', scopes: [required],
    });
    // The direct in-place bytedcli receipt is delivered as a private interactive
    // card; rotate the binding inside that same awaited mixed-tool window.
    const receiptSpy = vi.spyOn(larkClient, 'sendUserMessage').mockImplementation(async () => {
      machineId = 'm-2';
      return 'om_reply';
    });
    const rootBefore = session.session.rootMessageId;
    session.session.rootMessageId = 'om_root';
    const refresh = vi.mocked(cliIdentity.refreshSessionIdentity);
    refresh.mockClear();

    try {
      const response = await post('auth-request', { scopes: [required] });
      // The direct mixed-tool delivery is where the rotation occurs; the combined
      // request is refused before any local adoption can run.
      expect(response.status).toBe(409);
      expect(await response.clone().json()).toMatchObject({ ok: false, error: 'platform_authorization_required' });
      expect(receiptSpy).toHaveBeenCalled();
      // The platform request layer observes the m-2 rotation immediately after
      // its direct delivery and never enters the local adoption fallback.
      expect(refresh).not.toHaveBeenCalled();
    } finally {
      receiptSpy.mockRestore();
      if (rootBefore === undefined) delete session.session.rootMessageId;
      else session.session.rootMessageId = rootBefore;
    }
  });
  it.each(['open', 'union', 'binding'] as const)('does not mint a new fallback card when %s authority changes during the mixed receipt', async kind => {
    const required = 'im:chat:read';
    setupReuseReady(required);
    vi.mocked(botRegistry.getBot).mockReturnValue({ config: {
      larkAppId: 'cli_test', larkAppSecret: 'test-secret',
      triggerUserAuth: parseTriggerUserAuthConfig({
        enabled: true, capabilities: ['lark-user', 'bytecloud'], credentialSource: 'auto',
      }),
    } } as any);
    let machineId = 'm-1';
    __setPlatformCredentialDepsForTest({
      readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId }),
      resolveUnionId: async () => 'on_sender',
    });
    vi.mocked(credentialRequestClient.requestCredentialAuthorization)
      .mockResolvedValueOnce({ ok: false, reason: 'scope_not_enabled', notEnabledScopes: [required] })
      .mockResolvedValueOnce({ ok: true, status: 'sent', requestId: 'cr_byted', deduped: false });
    vi.mocked(tokens.checkUserTokenScopes).mockReturnValue({
      state: 'needs_login', grantedScopes: [], missingScopes: [required],
    });
    let revoked = false;
    // Simulated revocation must not write a real epoch floor that leaks into
    // unrelated CLI login tests which run later in this file.
    const epochSpy = vi.spyOn(cliAuthEpoch, 'readCliAuthEpoch').mockImplementation((id: string) =>
      revoked && ((kind === 'open' && id === 'ou_sender') || (kind === 'union' && id === 'on_sender')) ? 1 : 0);
    vi.spyOn(larkClient, 'sendUserMessage').mockImplementation(async () => {
      if (kind === 'open' || kind === 'union') revoked = true;
      else machineId = 'm-2';
      return 'om_reply';
    });
    vi.mocked(tokens.requestUserAuthorization).mockClear();

    try {
      const response = await post('auth-request', { scopes: [required] });
      expect(response.status).toBe(409);
      // Direct delivery moves the revocation observation into the platform
      // request layer, which refuses before this route can mint a local fallback.
      expect(await response.json()).toMatchObject({ ok: false, error: 'platform_authorization_required' });
      expect(tokens.requestUserAuthorization).not.toHaveBeenCalled();
    } finally {
      epochSpy.mockRestore();
    }
  });

  it('does not publish a completed fallback grant when binding rotates during the poll', async () => {
    const required = 'im:chat:read';
    setupReuseReady(required);
    let machineId = 'm-1';
    __setPlatformCredentialDepsForTest({
      readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId }),
      resolveUnionId: async () => 'on_sender',
    });
    vi.mocked(tokens.checkUserTokenScopes).mockReturnValue({
      state: 'needs_login', grantedScopes: [], missingScopes: [required],
    });
    const issued = await (await post('auth-request', { scopes: [required] })).json() as any;
    expect(issued).toMatchObject({ ok: true, delivery: 'inline' });
    poll.mockImplementation(async () => {
      machineId = 'm-2';
      return { status: 'ready', token: 'stale-binding-token' };
    });
    const refresh = vi.mocked(cliIdentity.refreshSessionIdentity);
    refresh.mockClear();

    const response = await post('auth-status', { requestId: issued.requestId });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, error: 'auth_request_expired' });
    expect(refresh).not.toHaveBeenCalled();
  });
});

describe('agent authorization in a group chat', () => {
  beforeEach(() => { session.chatType = 'group'; });

  it('retains the platform delivery receipt through request reuse and authorization completion', async () => {
    vi.spyOn(larkClient, 'sendUserMessage').mockRejectedValue(Object.assign(new Error('out of range'), { code: 230013 }));
    const relay = vi.fn(async () => 'sent' as const);
    const notifyAdmins = vi.fn(async () => true);
    vi.spyOn(escalation, 'outOfRangeEscalation').mockReturnValue({ botName: 'Test bot', relayViaPlatform: relay, notifyAdmins });
    const ephemeral = vi.spyOn(larkClient, 'sendEphemeralCard').mockResolvedValue('om_private');
    const response = await post();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ ok: true, delivery: 'platform_dm' });
    expect(JSON.stringify(body)).not.toContain(AUTH_URL);
    expect(relay).toHaveBeenCalledWith(expect.stringContaining(AUTH_URL));
    expect(ephemeral).not.toHaveBeenCalled();
    expect(notifyAdmins).not.toHaveBeenCalled();
    expect(await (await post()).json()).toMatchObject({ requestId: body.requestId, delivery: 'platform_dm' });
    expect(relay).toHaveBeenCalledTimes(1);
    poll.mockResolvedValue({ status: 'ready', token: 'authorized-after-platform-dm' });
    expect(await (await post('auth-status', { requestId: body.requestId })).json()).toEqual({ ok: true, status: 'ready' });
  });

  it('passes the originating chat, message anchors and requested scopes to the admin escalation', async () => {
    vi.spyOn(larkClient, 'sendUserMessage').mockRejectedValue(Object.assign(new Error('out of range'), { code: 230013 }));
    const notifyAdmins = vi.fn(async () => true);
    const factory = vi.spyOn(escalation, 'outOfRangeEscalation').mockReturnValue({ botName: 'Test bot', notifyAdmins });
    vi.spyOn(larkClient, 'sendEphemeralCard').mockResolvedValue('om_private');
    const response = await post('auth-request', { scopes: ['im:chat:read', 'im:resource'] });
    expect(response.status).toBe(200);
    expect(factory).toHaveBeenCalledTimes(1);
    const [appId, openId, isCurrent, context] = factory.mock.calls[0]!;
    expect(appId).toBe('cli_test');
    expect(openId).toBe('ou_sender');
    expect(typeof isCurrent).toBe('function');
    expect(context).toMatchObject({
      chatId: 'oc_test',
      chatType: 'group',
      messageId: 'om_turn',
      rootMessageId: 'om_root',
      reason: 'auth_request',
      provider: 'lark-cli',
      scopes: ['im:chat:read', 'im:resource'],
    });
    expect(notifyAdmins).not.toHaveBeenCalled(); // ephemeral card delivered in-group
  });

  it('attributes the admin escalation to the selected BOTMUX_AS speaker turn', async () => {
    vi.mocked(botRegistry.getBot).mockReturnValue({ config: {
      larkAppId: 'cli_test', larkAppSecret: 'test-secret',
      triggerUserAuth: { enabled: true, tools: ['lark-cli'], allowSpeakerSwitch: true },
    } } as any);
    session.managedTurnOrigin.speakers = [
      { openId: 'ou_other', turnId: 'om_other' },
      { openId: 'ou_sender', turnId: 'om_turn' },
    ];
    vi.spyOn(larkClient, 'sendUserMessage').mockRejectedValue(
      Object.assign(new Error('out of range'), { code: 230013 }),
    );
    const factory = vi.spyOn(escalation, 'outOfRangeEscalation').mockReturnValue({
      botName: 'Test bot', notifyAdmins: vi.fn(async () => true),
    });
    vi.spyOn(larkClient, 'sendEphemeralCard').mockResolvedValue('om_private');
    vi.mocked(identities.getIdentity).mockImplementation((_appId: string, openId: string) => (
      openId === 'ou_other'
        ? { openId, type: 'user' as const, source: 'sender' as const, updatedAt: 0 }
        : undefined
    ));
    const response = await post('auth-request', {
      as: 'ou_other', scopes: ['im:chat:read'],
    });
    expect(response.status).toBe(200);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(factory.mock.calls[0]?.[1]).toBe('ou_other');
    expect(factory.mock.calls[0]?.[3]).toMatchObject({
      messageId: 'om_other',
      chatId: 'oc_test',
      reason: 'auth_request',
    });
  });

  it('DMs the link to the requester and never returns it to the agent', async () => {
    const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
    const ephemeral = vi.spyOn(larkClient, 'sendEphemeralCard').mockResolvedValue('om_private');
    const response = await post();
    expect(response.status).toBe(200);
    const body = await response.json() as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.delivery).toBe('dm');
    expect(body.authUrl).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain(AUTH_URL);
    expect(typeof body.requestId).toBe('string');
    expect(dm).toHaveBeenCalledTimes(1);
    expect(dm.mock.calls[0][0]).toBe('cli_test');
    expect(dm.mock.calls[0][1]).toBe('ou_sender');
    expect(dm.mock.calls[0][2]).toContain(AUTH_URL);
    expect(ephemeral).not.toHaveBeenCalled();

    // Reusing the pending request does not DM again and still hides the link.
    const again = await (await post()).json() as Record<string, unknown>;
    expect(again.delivery).toBe('dm');
    expect(again.requestId).toBe(body.requestId);
    expect(again.authUrl).toBeUndefined();
    expect(dm).toHaveBeenCalledTimes(1);
  });

  it('an unattended turn asking for scopes: one deduped private DM, answered at once, no link and no waiting', async () => {
    __resetUnattendedNoticesForTest();
    session.managedTurnOrigin.identityTurnId = 'schedule:abc12345:11111111-1111-1111-1111-111111111111';
    const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
    for (let i = 0; i < 2; i++) {
      const response = await post();
      expect(response.status).toBe(409);
      const body = await response.json();
      expect(body).toMatchObject({ ok: false, status: 'refused', error: 'unattended_turn' });
      expect(JSON.stringify(body)).not.toContain(AUTH_URL);
    }
    expect(dm).toHaveBeenCalledTimes(1);
    expect(dm.mock.calls[0].slice(0, 2)).toEqual(['cli_test', 'ou_sender']);
    expect(dm.mock.calls[0][2]).toContain(AUTH_URL);
    expect(poll).not.toHaveBeenCalled();
  });

  it('an unattended authorization-code scope fallback polls and patches its private card without a group leak', async () => {
    __resetUnattendedNoticesForTest();
    session.managedTurnOrigin.identityTurnId = 'schedule:abc12345:11111111-1111-1111-1111-111111111111';
    vi.mocked(botRegistry.getBot).mockReturnValue({ config: {
      larkAppId: 'cli_test', larkAppSecret: 'test-secret',
      triggerUserAuth: { enabled: true, tools: ['lark-cli'], credentialSource: 'auto' },
    } } as any);
    __setPlatformCredentialDepsForTest({
      readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'm-1' }),
      resolveUnionId: async () => 'on_sender',
    });
    const platformRequest = vi.spyOn(credentialRequestClient, 'requestCredentialAuthorization')
      .mockResolvedValue({ ok: false, reason: 'scope_not_enabled', notEnabledScopes: ['im:chat:read'] });
    vi.spyOn(tokens, 'checkUserTokenScopes').mockReturnValue({
      state: 'needs_login', grantedScopes: [], missingScopes: ['im:chat:read'],
    });
    const state = 'c'.repeat(64);
    vi.mocked(tokens.requestUserAuthorization).mockResolvedValue({
      authUrl: `https://accounts.feishu.cn/open-apis/authen/v1/authorize?state=${state}`,
      scopes: ['offline_access', 'im:chat:read'], expiresIn: 300, flow: 'authorization_code', state, poll,
    });
    const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_unattended_oauth');
    const update = vi.spyOn(larkClient, 'updateMessage').mockResolvedValue(undefined);
    const publicReply = vi.spyOn(larkClient, 'replyMessage').mockResolvedValue('om_public');

    const response = await post();
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body).toMatchObject({ ok: false, status: 'refused', error: 'unattended_turn' });
    expect(JSON.stringify(body)).not.toContain(state);
    expect(platformRequest).toHaveBeenCalledTimes(1);
    expect(tokens.requestUserAuthorization).toHaveBeenCalledWith(
      'cli_test', 'test-secret', 'feishu', ['im:chat:read'], 'ou_sender', expect.any(Function), undefined,
    );
    expect(dm).toHaveBeenCalledTimes(1);
    expect(dm.mock.calls[0]![3]).toBe('interactive');
    expect(dm.mock.calls[0]![2]).toContain(state);
    expect(publicReply).not.toHaveBeenCalled();
    const beforeWrite = dm.mock.calls[0]?.[6]?.beforeWrite;
    expect(beforeWrite).toBeTypeOf('function');
    session.session.status = 'closed'; // a provider gate queued the write until after teardown
    await expect(beforeWrite!()).rejects.toBeInstanceOf(AuthLinkWriteCancelledError);
    session.session.status = 'active';
    poll.mockResolvedValue({ status: 'ready', token: 'completed-unattended-grant' });

    await vi.waitFor(() => expect(poll).toHaveBeenCalled(), { timeout: 3_000 });
    await vi.waitFor(() => expect(update).toHaveBeenCalledWith(
      'cli_test', 'om_unattended_oauth', expect.stringContaining('✅ 授权已完成'),
    ), { timeout: 3_000 });
    const terminalPatch = update.mock.calls.find(call => call[1] === 'om_unattended_oauth');
    const terminalCard = JSON.parse(String(terminalPatch?.[2]));
    expect(terminalCard.header.template).toBe('green');
    expect(JSON.stringify(terminalCard)).toContain(t('unattended.auth_success', undefined, 'zh'));
    expect(publicReply).not.toHaveBeenCalled();
  });

  it('falls back to a requester-only group card and reuses its actual delivery receipt', async () => {
    const dm = vi.spyOn(larkClient, 'sendUserMessage').mockRejectedValue(new Error('230013 user not in scope'));
    const ephemeral = vi.spyOn(larkClient, 'sendEphemeralCard').mockResolvedValue('om_private');
    const publicSend = vi.spyOn(larkClient, 'sendMessage').mockResolvedValue('om_public');
    const publicReply = vi.spyOn(larkClient, 'replyMessage').mockResolvedValue('om_reply');
    const response = await post();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ ok: true, delivery: 'ephemeral' });
    expect(JSON.stringify(body)).not.toContain(AUTH_URL);
    expect(ephemeral).toHaveBeenCalledExactlyOnceWith('cli_test', 'oc_test', 'ou_sender', expect.stringContaining(AUTH_URL));
    const again = await (await post()).json();
    expect(again).toMatchObject({ requestId: body.requestId, delivery: 'ephemeral' });
    expect(JSON.stringify(again)).not.toContain(AUTH_URL);
    expect(dm).toHaveBeenCalledTimes(1);
    expect(ephemeral).toHaveBeenCalledTimes(1);
    expect(tokens.requestUserAuthorization).toHaveBeenCalledTimes(1);
    expect(publicSend).not.toHaveBeenCalled();
    expect(publicReply).toHaveBeenCalledOnce();
    expect(publicReply.mock.calls[0]?.[2]).not.toContain(AUTH_URL);
    poll.mockResolvedValue({ status: 'ready', token: 'authorized-after-private-card' });
    expect(await (await post('auth-status', { requestId: body.requestId })).json()).toEqual({ ok: true, status: 'ready' });
  });

  it('does not report delivery or resend while a private delivery is in flight', async () => {
    let release!: (value: string) => void;
    let entered!: () => void;
    const sending = new Promise<void>(resolve => { entered = resolve; });
    const dm = vi.spyOn(larkClient, 'sendUserMessage').mockImplementation(() => {
      entered();
      return new Promise<string>(resolve => { release = resolve; });
    });
    const first = post();
    await sending;
    try {
      const response = await post();
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: 'auth_link_delivery_pending' });
      expect(dm).toHaveBeenCalledTimes(1);
      expect(tokens.requestUserAuthorization).toHaveBeenCalledTimes(1);
    } finally { release('om_dm'); }
    expect(await (await first).json()).toMatchObject({ ok: true, delivery: 'dm' });
  });

  it.each(['disabled', 'expired', 'closed', 'different_actor'])('does not start fallback after the grant is retired: %s', async reason => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    let reject!: (error: Error) => void;
    let entered!: () => void;
    const sending = new Promise<void>(resolve => { entered = resolve; });
    vi.spyOn(larkClient, 'sendUserMessage').mockImplementation(() => {
      entered();
      return new Promise<string>((_, fail) => { reject = fail; });
    });
    const ephemeral = vi.spyOn(larkClient, 'sendEphemeralCard').mockResolvedValue('om_private');
    const pending = post();
    await sending;
    if (reason === 'disabled') vi.mocked(botRegistry.getBot).mockReturnValue({ config: {
      larkAppId: 'cli_test', larkAppSecret: 'test-secret', triggerUserAuth: { enabled: false },
    } } as any);
    if (reason === 'closed') session.session.status = 'closed';
    if (reason === 'different_actor') session.managedTurnOrigin.callerOpenId = 'ou_other';
    await vi.advanceTimersByTimeAsync(reason === 'expired' ? 600_001 : 2_001);
    expect([...sessionAuthRequests.values()]).toHaveLength(0);
    reject(new Error('DM failed'));
    const response = await pending;
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, error: 'auth_request_expired' });
    expect(ephemeral).not.toHaveBeenCalled();
  });

  it('still delivers for the same requester after their turn rotates', async () => {
    vi.spyOn(larkClient, 'sendUserMessage').mockImplementation(async () => {
      session.managedTurnOrigin.turnId = 'om_next_turn';
      throw new Error('DM unavailable');
    });
    const ephemeral = vi.spyOn(larkClient, 'sendEphemeralCard').mockResolvedValue('om_private');
    const response = await post();
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({ ok: true, delivery: 'ephemeral' });
    expect(ephemeral).toHaveBeenCalledExactlyOnceWith('cli_test', 'oc_test', 'ou_sender', expect.stringContaining(AUTH_URL));
    expect(await (await post('auth-status', { requestId: body.requestId, originTurnId: 'om_next_turn' })).json())
      .toEqual({ ok: true, status: 'pending' });
  });

  it('does not report a usable request when the grant expires during card delivery', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.spyOn(larkClient, 'sendUserMessage').mockRejectedValue(new Error('DM unavailable'));
    let release!: (id: string) => void;
    let entered!: () => void;
    const sending = new Promise<void>(resolve => { entered = resolve; });
    const ephemeral = vi.spyOn(larkClient, 'sendEphemeralCard').mockImplementation(() => {
      entered();
      return new Promise<string>(resolve => { release = resolve; });
    });
    const pending = post();
    await sending;
    await vi.advanceTimersByTimeAsync(600_001);
    release('om_private');
    const response = await pending;
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, error: 'auth_request_expired' });
    expect(ephemeral).toHaveBeenCalledTimes(1);
    expect([...sessionAuthRequests.values()]).toHaveLength(0);
  });

  it('refuses without a link when both private channels fail, and drops the request', async () => {
    vi.spyOn(larkClient, 'sendUserMessage').mockRejectedValue(new Error('230013 user not in scope'));
    vi.spyOn(larkClient, 'sendEphemeralCard').mockRejectedValue(new Error('18053 topic group unsupported'));
    const response = await post();
    expect(response.status).toBe(409);
    const body = await response.json() as Record<string, unknown>;
    expect(body.error).toBe('auth_link_private_delivery_failed');
    expect(JSON.stringify(body)).not.toContain(AUTH_URL);
    // A retry mints a fresh request instead of reusing the undelivered one.
    vi.mocked(larkClient.sendUserMessage).mockResolvedValue('om_dm');
    const retry = await (await post()).json() as Record<string, unknown>;
    expect(retry.delivery).toBe('dm');
    expect(tokens.requestUserAuthorization).toHaveBeenCalledTimes(2);
  });

  it('a card Feishu rejected is reported as the bot\'s problem to both the person and the agent', async () => {
    vi.spyOn(larkClient, 'sendUserMessage').mockRejectedValue(new Error('Failed to create card content (code: 230099)'));
    vi.spyOn(larkClient, 'sendEphemeralCard').mockRejectedValue(new Error('topic group unsupported (code: 18053)'));
    const body = await (await post()).json() as Record<string, unknown>;
    expect(body).toMatchObject({
      error: 'auth_link_private_delivery_failed', message: t('auth_link.request_content_rejected_agent', undefined, 'zh'),
    });
    const notices = vi.mocked(larkClient.replyMessage).mock.calls.map(call => String(call[2]));
    expect(notices.join('')).toContain('230099');
    expect(notices.join('')).not.toContain(AUTH_URL);
  });
});

describe('agent authorization', () => {
  function delegate(targetOpenId = 'ou_target_human', turnId = 'om_turn', overrides = {}) {
    session.managedTurnOrigin.callerOpenId = 'ou_dispatch_bot';
    rememberLarkToolDelegation(config.session.dataDir, 'auth-session', turnId, {
      credentialOpenId: 'ou_source_human', targetOpenId,
      tools: ['lark-cli'], dispatchRoot: 'om_dispatch_root', ...overrides,
    });
  }

  it('requests and completes target-app authorization for the verified delegated human', async () => {
    delegate();
    const request = await (await post()).json();
    expect(request).toMatchObject({ ok: true, delivery: 'inline' });
    expect(request).not.toHaveProperty('authUrl');
    expect(tokens.requestUserAuthorization).toHaveBeenCalledExactlyOnceWith(
      'cli_test', 'test-secret', 'feishu', ['im:chat:read'], 'ou_target_human', expect.any(Function), undefined,
    );
    expect(identities.resolveVerifiedUserIdentity).not.toHaveBeenCalled();
    poll.mockResolvedValue({ status: 'ready', token: 'target-app-grant' });
    expect(await (await post('auth-status', { requestId: request.requestId })).json()).toEqual({ ok: true, status: 'ready' });
    expect(cliIdentity.refreshSessionIdentity).toHaveBeenCalledWith(expect.any(String), 'auth-session', {
      tool: 'lark-cli', appId: 'cli_test', userAccessToken: 'target-app-grant', turnId: 'om_turn', openId: 'ou_target_human',
    },
    process.platform === 'linux' ? 'proven' : 'single',
  );
  });

  it('authorizes an actorless scheduled delegation through its execution identity', async () => {
    delegate();
    delete session.managedTurnOrigin.callerOpenId;
    session.managedTurnOrigin.identityTurnId = 'om_turn';
    session.managedTurnOrigin.turnId = 'om_envelope';
    const request = await (await post('auth-request', { originTurnId: 'om_envelope' })).json();
    expect(request).toMatchObject({ ok: true, delivery: 'inline' });
    expect(request).not.toHaveProperty('authUrl');
    poll.mockResolvedValue({ status: 'ready', token: 'target-app-grant' });
    expect(await (await post('auth-status', { requestId: request.requestId, originTurnId: 'om_envelope' })).json())
      .toEqual({ ok: true, status: 'ready' });
    expect(cliIdentity.refreshSessionIdentity).toHaveBeenCalledWith(expect.any(String), 'auth-session', {
      tool: 'lark-cli', appId: 'cli_test', userAccessToken: 'target-app-grant', turnId: 'om_turn', openId: 'ou_target_human',
    },
    process.platform === 'linux' ? 'proven' : 'single',
  );
  });

  it.each([
    { tools: ['bytedcli'] }, { denialReason: 'target_access_denied' },
    { denialReason: 'target_validation_unavailable' }, { targetOpenId: undefined },
  ])('does not request authorization for a denied delegation: %j', async overrides => {
    delegate('ou_target_human', 'om_turn', overrides);
    expect((await post()).status).toBe(403);
    expect(tokens.requestUserAuthorization).not.toHaveBeenCalled();
  });

  it('does not turn an ordinary bot message into an authorization request', async () => {
    session.managedTurnOrigin.callerOpenId = 'ou_dispatch_bot';
    expect((await post()).status).toBe(403);
    expect(tokens.requestUserAuthorization).not.toHaveBeenCalled();
  });

  it('delivers a promoted bot owner OAuth link privately on first request and pending reuse', async () => {
    promoteBotOwnerAuth({
      enabled: true, tools: ['lark-cli'], credentialSource: 'local', allowBotActorOwner: true,
    });
    vi.mocked(identities.getIdentity).mockReturnValue({
      openId: 'ou_boundowner', type: 'user', source: 'contact_api', updatedAt: 0,
    });
    const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
    const firstResponse = await post();
    const first = await firstResponse.json();
    expect(first).not.toHaveProperty('authUrl');
    expect(first).toMatchObject({ ok: true, requestId: expect.any(String), delivery: 'dm' });
    expect(dm).toHaveBeenCalledExactlyOnceWith('cli_test', 'ou_boundowner', expect.stringContaining(AUTH_URL), 'interactive');
    const reused = await (await post()).json();
    expect(reused).toMatchObject({ ok: true, requestId: first.requestId, delivery: 'dm' });
    expect(reused).not.toHaveProperty('authUrl');
    expect(dm).toHaveBeenCalledTimes(1);
  });

  it('tells the agent when Feishu rejected the card sent to the promoted bot owner', async () => {
    promoteBotOwnerAuth({
      enabled: true, tools: ['lark-cli'], credentialSource: 'local', allowBotActorOwner: true,
    });
    vi.mocked(identities.getIdentity).mockReturnValue({
      openId: 'ou_boundowner', type: 'user', source: 'contact_api', updatedAt: 0,
    });
    vi.spyOn(larkClient, 'sendUserMessage').mockRejectedValue(new Error('Failed to create card content (code: 230099)'));
    vi.spyOn(larkClient, 'sendEphemeralCard').mockRejectedValue(new Error('topic group unsupported (code: 18053)'));
    expect(await (await post()).json()).toMatchObject({
      error: 'auth_link_private_delivery_failed',
      message: t('auth_link.owner_fallback_content_rejected_agent', undefined, 'zh'),
    });
  });

  it('refuses a delegated grant when target policy is withdrawn', async () => {
    delegate();
    vi.mocked(botRegistry.getBot).mockReturnValue({ config: {
      larkAppId: 'cli_test', larkAppSecret: 'test-secret', triggerUserAuth: { enabled: false, tools: ['lark-cli'] },
    } } as any);
    expect((await post()).status).toBe(403);
    expect(tokens.requestUserAuthorization).not.toHaveBeenCalled();
  });

  it('rejects a delegation replaced while the authorization link is being created', async () => {
    delegate();
    vi.mocked(tokens.requestUserAuthorization).mockImplementation(async () => {
      delegate('ou_other_human');
      return { authUrl: AUTH_URL, scopes: [], expiresIn: 600, flow: 'device_code' as const, poll };
    });
    expect((await post()).status).toBe(409);
  });

  it('lets the same delegated human finish authorization in a later turn', async () => {
    delegate();
    const request = await (await post()).json();
    const stillAuthorized = vi.mocked(tokens.requestUserAuthorization).mock.calls[0][5];
    session.managedTurnOrigin.turnId = 'om_next';
    delegate('ou_target_human', 'om_next');
    expect(stillAuthorized()).toBe(true);
    poll.mockResolvedValue({ status: 'ready', token: 'target-app-grant' });
    expect((await post('auth-status', { requestId: request.requestId, originTurnId: 'om_next' })).status).toBe(200);
    expect(cliIdentity.refreshSessionIdentity).toHaveBeenCalledWith(expect.any(String), 'auth-session', {
      tool: 'lark-cli', appId: 'cli_test', userAccessToken: 'target-app-grant', turnId: 'om_next', openId: 'ou_target_human',
    },
    process.platform === 'linux' ? 'proven' : 'single',
  );
  });

  it('rejects another human behind the same dispatch bot before polling', async () => {
    delegate();
    const request = await (await post()).json();
    const stillAuthorized = vi.mocked(tokens.requestUserAuthorization).mock.calls[0][5];
    session.managedTurnOrigin.turnId = 'om_next';
    delegate('ou_other_human', 'om_next');
    expect(stillAuthorized()).toBe(false);
    expect((await post('auth-status', { requestId: request.requestId, originTurnId: 'om_next' })).status).toBe(409);
    expect(poll).not.toHaveBeenCalled();
    expect(cliIdentity.refreshSessionIdentity).not.toHaveBeenCalled();
  });

  it('stops a pending authorization when the delegation is revoked', async () => {
    delegate();
    await post();
    const stillAuthorized = vi.mocked(tokens.requestUserAuthorization).mock.calls[0][5];
    clearLarkToolDelegations(config.session.dataDir, 'auth-session');
    expect(stillAuthorized()).toBe(false);
  });

  it('wakes the same auth-status request after a real hosted authorization_code callback', async () => {
    const transport: HostedOAuthTransport = {
      refresh: vi.fn(), pollDevice: vi.fn(),
      beginDevice: vi.fn(async () => ({ ok: false, status: 501, body: {
        error: 'device_flow_unsupported', error_description: 'use authorization_code',
      } })),
      exchangeCode: vi.fn(),
    };
    syncHostedOAuthApp('cli_test', true);
    setHostedOAuthTransport('cli_test', transport);
    // Restore only this spy: the rest of the IPC/identity fixtures remain faked,
    // while user-token executes its real state, pending file and token storage.
    vi.mocked(tokens.requestUserAuthorization).mockRestore();
    const realFetch = globalThis.fetch;
    try {
      const response = await post();
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toMatchObject({ ok: true, delivery: 'inline' });
      expect(body).not.toHaveProperty('authUrl');
      const tracked = sessionAuthRequests.get(body.requestId);
      expect(tracked?.authorization.flow).toBe('authorization_code');
      const state = tracked!.authorization.state!;
      vi.mocked(transport.exchangeCode).mockImplementation(async () => ({ ok: true, status: 200, body: {
        access_token: 'real-callback-access', refresh_token: 'real-callback-refresh', token_type: 'Bearer',
        expires_in: 3600, refresh_token_expires_in: 7200, scope: tracked!.authorization.scopes.join(' '),
      } }));
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const url = String(input);
        if (url.endsWith('/open-apis/authen/v1/user_info')) {
          return Response.json({ code: 0, data: { open_id: 'ou_sender', name: 'Requester' } });
        }
        return realFetch(input, init);
      });
      const callback = await tokens.handleCallbackUrlDetailed(
        `https://m-machine.platform.example/oauth/callback?code=real-code&state=${state}`,
        { expectedAppId: 'cli_test' },
      );
      expect(callback?.message).toContain('授权成功');
      const ready = await post('auth-status', { requestId: body.requestId });
      expect(ready.status).toBe(200);
      const readyBody = await ready.json();
      expect(readyBody).toEqual({ ok: true, status: 'ready' });
      expect(JSON.stringify(readyBody)).not.toContain('real-callback-access');
      expect(vi.mocked(transport.beginDevice)).toHaveBeenCalledOnce();
      expect(vi.mocked(transport.pollDevice)).not.toHaveBeenCalled();
    } finally {
      syncHostedOAuthApp('cli_test', false);
      rmSync(join(homedir(), '.botmux', 'data', 'user-token-cli_test-ou_sender.json'), { force: true });
    }
  });

  it('settles the same auth request and card when callback identity verification fails', async () => {
    const transport: HostedOAuthTransport = {
      refresh: vi.fn(), pollDevice: vi.fn(),
      beginDevice: vi.fn(async () => ({ ok: false, status: 501, body: {
        error: 'device_flow_unsupported', error_description: 'use authorization_code',
      } })),
      exchangeCode: vi.fn(),
    };
    syncHostedOAuthApp('cli_test', true);
    setHostedOAuthTransport('cli_test', transport);
    vi.mocked(tokens.requestUserAuthorization).mockRestore();
    const realFetch = globalThis.fetch;
    let state = '';
    try {
      const response = await post();
      expect(response.status).toBe(200);
      const body = await response.json();
      const tracked = sessionAuthRequests.get(body.requestId);
      expect(tracked?.authorization.flow).toBe('authorization_code');
      state = tracked!.authorization.state!;
      vi.mocked(transport.exchangeCode).mockImplementation(async () => ({ ok: true, status: 200, body: {
        access_token: 'identity-failure-access', refresh_token: 'identity-failure-refresh', token_type: 'Bearer',
        expires_in: 3600, refresh_token_expires_in: 7200, scope: tracked!.authorization.scopes.join(' '),
      } }));
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        if (String(input).endsWith('/open-apis/authen/v1/user_info')) {
          return Response.json({ code: 500, msg: 'injected identity outage' }, { status: 500 });
        }
        return realFetch(input, init);
      });
      const callback = await tokens.handleCallbackUrlDetailed(
        `https://m-machine.platform.example/oauth/callback?code=identity-failure&state=${state}`,
        { expectedAppId: 'cli_test' },
      );
      expect(callback?.message).toContain('无法确认是谁完成的授权');

      const settled = await post('auth-status', { requestId: body.requestId });
      expect(settled.status).toBe(400);
      expect(await settled.json()).toEqual({
        ok: false, status: 'failed', error: 'authorization_identity_unverified',
      });
      await vi.waitFor(() => expect(sessionAuthRequests.get(body.requestId)?.status).toBe('failed'));
      await vi.waitFor(() => {
        const terminalTemplates = vi.mocked(larkClient.updateMessage).mock.calls
          .map(call => JSON.parse(call[2] as string))
          .filter(card => JSON.stringify(card).includes(state))
          .map(card => card.header.template);
        expect(terminalTemplates).toContain('orange');
      }, { timeout: 3_000 });
      const terminalCard = vi.mocked(larkClient.updateMessage).mock.calls
        .map(call => JSON.parse(call[2] as string))
        .find(card => card.header.template === 'orange' && JSON.stringify(card).includes(state))!;
      expect(terminalCard.header.template).toBe('orange');
      expect(JSON.stringify(terminalCard)).toContain(USER_OAUTH_RESTART_ACTION);
      expect(existsSync(join(homedir(), '.botmux', 'data', 'user-token-cli_test-ou_sender.json'))).toBe(false);
    } finally {
      syncHostedOAuthApp('cli_test', false);
      rmSync(join(homedir(), '.botmux', 'data', 'user-token-cli_test-ou_sender.json'), { force: true });
      if (state) rmSync(join(homedir(), '.botmux', 'data', 'oauth-failed', `${state}.json`), { force: true });
    }
  });

  it.each([false, true])('binds the link to the daemon sender (signed=%s)', async signed => {
    const response = await post('auth-request', {}, signed);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      ok: true, delivery: 'inline', requestId: expect.any(String), scopes: ['offline_access', 'im:chat:read'], expiresIn: 600, autoCallback: true,
    });
    expect(body).not.toHaveProperty('authUrl');
    expect(tokens.requestUserAuthorization).toHaveBeenCalledWith(
      'cli_test', 'test-secret', 'feishu', ['im:chat:read'], 'ou_sender', expect.any(Function), undefined,
    );
  });

  it.each([
    { originCapability: undefined }, { originTurnId: undefined },
    { originTurnId: 'om_earlier' }, { originDispatchAttempt: 2 },
  ])('rejects incomplete or stale turn claims even with host authorization: %j', async fields => {
    const response = await post('auth-request', fields, true);
    expect(response.status).toBe(403);
    expect(tokens.requestUserAuthorization).not.toHaveBeenCalled();
  });

  it('rejects identity overrides and misspelled permissions', async () => {
    expect((await post('auth-request', { callerOpenId: 'ou_other' })).status).toBe(400);
    expect((await post('auth-request', { scopes: ['im:chat:raed'] })).status).toBe(400);
    expect(tokens.requestUserAuthorization).not.toHaveBeenCalled();
  });

  it('accepts the legacy chat permissions reported by the API', async () => {
    const scopes = ['im:chat', 'im:chat:readonly', 'im:chat:read'];
    expect((await post('auth-request', { scopes })).status).toBe(200);
    expect(tokens.requestUserAuthorization).toHaveBeenCalledWith(
      'cli_test', 'test-secret', 'feishu', scopes, 'ou_sender', expect.any(Function), undefined,
    );
  });

  it.each([
    undefined,
    { enabled: false, tools: ['lark-cli'] },
    { enabled: true, tools: ['bytedcli'] },
  ])('rejects authorization when Lark identity injection is unavailable: %j', async policy => {
    vi.mocked(botRegistry.getBot).mockReturnValue({ config: {
      larkAppId: 'cli_test', larkAppSecret: 'test-secret', triggerUserAuth: policy,
    } } as any);
    const response = await post();
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ ok: false, error: 'lark_user_auth_disabled' });
    expect(tokens.requestUserAuthorization).not.toHaveBeenCalled();
  });

  it('returns default scopes and waits for the device grant when no extra scope is requested', async () => {
    const request = await (await post('auth-request', { scopes: [] })).json();
    expect(request.scopes).toEqual(['offline_access', 'im:chat:read']);
    const response = await post('auth-status', { requestId: request.requestId });
    expect(await response.json()).toEqual({ ok: true, status: 'pending' });
    expect(poll).toHaveBeenCalledOnce();
    expect(cliIdentity.refreshSessionIdentity).not.toHaveBeenCalled();
  });

  it('passes the provider-write fence to the inline authorization reply', async () => {
    const response = await post();
    expect(response.status).toBe(200);
    const call = vi.mocked(larkClient.replyMessage).mock.calls[0]!;
    expect(call[2]).toContain(AUTH_URL);
    expect(call[3]).toBe('interactive');
    expect(call[7]?.beforeWrite).toEqual(expect.any(Function));
  });

  it('falls back to a private card DM instead of failing authorization when inline reply fails', async () => {
    vi.mocked(larkClient.replyMessage).mockRejectedValue(new Error('session has no reply anchor'));
    const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
    const response = await post();
    expect(response.status).toBe(200);
    const body = await response.json() as Record<string, unknown>;
    expect(body).toMatchObject({ ok: true, delivery: 'dm' });
    expect(body.authUrl).toBeUndefined();
    expect(dm).toHaveBeenCalledWith('cli_test', 'ou_sender', expect.stringContaining(AUTH_URL), 'interactive');
    expect(tokens.requestUserAuthorization).toHaveBeenCalledOnce();
  });

  it('returns a safe error when creating the device grant fails', async () => {
    vi.mocked(tokens.requestUserAuthorization).mockRejectedValue(new Error('secret-bearing upstream error'));
    const response = await post();
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ ok: false, error: 'authorization_request_failed' });
  });

  it('returns an actionable authorization-code fallback when hosted device flow is unsupported', async () => {
    vi.mocked(tokens.requestUserAuthorization).mockRejectedValue(new tokens.HostedDeviceFlowUnsupportedError());
    const response = await post();
    expect(response.status).toBe(501);
    const body = await response.json();
    expect(body).toMatchObject({ ok: false, error: 'device_flow_unsupported' });
    expect(body.message).toContain('设备授权');
    expect(body.message).toContain('/login');
  });

  it('rejects a turn change while creating the device grant', async () => {
    vi.mocked(tokens.requestUserAuthorization).mockImplementation(async () => {
      session.managedTurnOrigin.turnId = 'om_next';
      return { authUrl: AUTH_URL, scopes: [], expiresIn: 600, flow: 'device_code' as const, poll };
    });
    const response = await post();
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ ok: false, error: 'auth_turn_changed' });
  });

  it('rejects a Lark source change while creating the device grant', async () => {
    const source = { 'lark-user': 'local', bytecloud: 'platform' };
    vi.mocked(botRegistry.getBot).mockReturnValue({ config: {
      larkAppId: 'cli_test', larkAppSecret: 'test-secret',
      triggerUserAuth: { enabled: true, tools: ['lark-cli', 'bytedcli'], credentialSource: source },
    } } as any);
    vi.mocked(tokens.requestUserAuthorization).mockImplementation(async (...args) => {
      expect(args[5]()).toBe(true);
      source['lark-user'] = 'platform';
      expect(args[5]()).toBe(false);
      return { authUrl: AUTH_URL, scopes: [], expiresIn: 600, flow: 'device_code' as const, poll };
    });
    const response = await post();
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ ok: false, error: 'auth_request_expired' });
  });

  it('expires an in-flight hosted authorization when its credential binding changes', async () => {
    const botConfig = {
      larkAppId: 'cli_test', larkAppSecret: '',
      larkTransport: {
        mode: 'hosted' as const, platformUrl: 'https://platform.example.test',
        credentialRef: '/private/hosted-old.json', hostedBotId: 'hb_test',
      },
      triggerUserAuth: { enabled: true, tools: ['lark-cli'] },
    };
    vi.mocked(botRegistry.getBot).mockReturnValue({ config: botConfig } as any);
    vi.mocked(tokens.requestUserAuthorization).mockImplementation(async (...args) => {
      expect(args[5]()).toBe(true);
      botConfig.larkTransport = { ...botConfig.larkTransport, credentialRef: '/private/hosted-new.json' };
      expect(args[5]()).toBe(false);
      return { authUrl: AUTH_URL, scopes: [], expiresIn: 600, flow: 'device_code' as const, poll };
    });
    const response = await post();
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ ok: false, error: 'auth_request_expired' });
  });

  it('does not publish a ready local grant if Lark changes source during the poll', async () => {
    const source = { 'lark-user': 'local', bytecloud: 'platform' };
    vi.mocked(botRegistry.getBot).mockReturnValue({ config: {
      larkAppId: 'cli_test', larkAppSecret: 'test-secret',
      triggerUserAuth: { enabled: true, tools: ['lark-cli', 'bytedcli'], credentialSource: source },
    } } as any);
    const { requestId } = await (await post()).json();
    poll.mockImplementation(async () => {
      source['lark-user'] = 'platform';
      return { status: 'ready', token: 'obsolete-bot-app-token' };
    });
    const response = await post('auth-status', { requestId });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ ok: false, error: 'auth_request_expired' });
    expect(cliIdentity.refreshSessionIdentity).not.toHaveBeenCalled();
  });

  it('reports a failed grant without refreshing credentials', async () => {
    requestId = (await (await post()).json()).requestId;
    poll.mockResolvedValue({ status: 'failed', error: 'authorization_user_mismatch' });
    const response = await post('auth-status', { requestId });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, status: 'failed', error: 'authorization_user_mismatch' });
    expect(cliIdentity.refreshSessionIdentity).not.toHaveBeenCalled();
  });

  it('includes the /login fallback when an established device flow becomes unsupported', async () => {
    requestId = (await (await post()).json()).requestId;
    poll.mockResolvedValue({ status: 'failed', error: 'device_flow_unsupported' });
    const response = await post('auth-status', { requestId });
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body).toMatchObject({ ok: false, status: 'failed', error: 'device_flow_unsupported' });
    expect(body.message).toContain('设备授权');
    expect(body.message).toContain('/login');
  });

  it('tells the agent which scopes the grant left out and that the app version awaits enterprise review', async () => {
    requestId = (await (await post()).json()).requestId;
    const missingScopes = ['docs:document.comment:delete', 'im:feed.flag:read'];
    poll.mockResolvedValue({
      status: 'failed', error: 'authorization_scope_missing', missingScopes,
      appVersionReview: { state: 'in_review', version: '1.0.11', versionId: 'oav_pending' },
    });
    const response = await post('auth-status', { requestId });
    expect(response.status).toBe(400);
    const body = await response.json() as Record<string, any>;
    // 错误码不变：既有调用方照旧按 authorization_scope_missing 处理。
    expect(body).toMatchObject({
      ok: false, status: 'failed', error: 'authorization_scope_missing', missingScopes,
      appVersionReview: { state: 'in_review', version: '1.0.11' },
    });
    for (const scope of missingScopes) expect(body.message).toContain(scope);
    expect(body.message).toContain('1.0.11');
    expect(cliIdentity.refreshSessionIdentity).not.toHaveBeenCalled();
  });

  it('only lists the missing scopes when the app version state is unknown', async () => {
    requestId = (await (await post()).json()).requestId;
    poll.mockResolvedValue({
      status: 'failed', error: 'authorization_scope_missing', missingScopes: ['im:feed.flag:read'],
      appVersionReview: { state: 'unknown', reason: 'app_versions code=99991672' },
    });
    const body = await (await post('auth-status', { requestId })).json() as Record<string, any>;
    expect(body).toMatchObject({ ok: false, error: 'authorization_scope_missing', missingScopes: ['im:feed.flag:read'] });
    expect(body.appVersionReview).toEqual({ state: 'unknown' });
    expect(body.message).toContain('im:feed.flag:read');
    // 内部诊断（接口错误码等）只进日志，不进给用户/agent 的说明。
    expect(body.message).not.toContain('99991672');
  });

  it('hands the granted token to the same human’s live follow-up turn', async () => {
    requestId = (await (await post()).json()).requestId;
    // The follow-up turn is live BEFORE the waiting CLI polls again, and that
    // CLI presents the new turn tuple — same human, newer turn.
    session.managedTurnOrigin.turnId = 'om_next';
    poll.mockResolvedValue({ status: 'ready', token: 'test-user-token' });
    const response = await post('auth-status', { requestId, originTurnId: 'om_next' });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, status: 'ready' });
    expect(cliIdentity.refreshSessionIdentity).toHaveBeenCalledWith(expect.any(String), 'auth-session', {
      tool: 'lark-cli', appId: 'cli_test', userAccessToken: 'test-user-token',
      turnId: 'om_next', openId: 'ou_sender',
    },
    process.platform === 'linux' ? 'proven' : 'single',
  );
  });

  it('refuses to hand the token to a different human’s live turn', async () => {
    requestId = (await (await post()).json()).requestId;
    session.managedTurnOrigin.turnId = 'om_next';
    session.managedTurnOrigin.callerOpenId = 'ou_other';
    poll.mockResolvedValue({ status: 'ready', token: 'test-user-token' });
    const response = await post('auth-status', { requestId, originTurnId: 'om_next' });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ ok: false, error: 'auth_turn_changed' });
    expect(cliIdentity.refreshSessionIdentity).not.toHaveBeenCalled();
  });

  it('rejects a caller change during identity resolution', async () => {
    vi.mocked(identities.getIdentity).mockReturnValue(undefined);
    vi.mocked(identities.resolveVerifiedUserIdentity).mockImplementation(async () => {
      session.managedTurnOrigin.callerOpenId = 'ou_next';
      return { openId: 'ou_sender', type: 'user' };
    });
    expect((await post()).status).toBe(403);
    expect(tokens.requestUserAuthorization).not.toHaveBeenCalled();
  });

  it('reports pending, then refreshes only the requesting turn after authorization', async () => {
    requestId = (await (await post()).json()).requestId;
    const pending = await post('auth-status', { requestId });
    expect(await pending.json()).toEqual({ ok: true, status: 'pending' });
    expect(cliIdentity.refreshSessionIdentity).not.toHaveBeenCalled();
    poll.mockResolvedValue({ status: 'ready', token: 'test-user-token' });
    const ready = await post('auth-status', { requestId });
    expect(await ready.json()).toEqual({ ok: true, status: 'ready' });
    expect(cliIdentity.refreshSessionIdentity).toHaveBeenCalledWith(expect.any(String), 'auth-session', {
      tool: 'lark-cli', appId: 'cli_test', userAccessToken: 'test-user-token', turnId: 'om_turn',
      openId: 'ou_sender',
    },
    process.platform === 'linux' ? 'proven' : 'single',
  );
  });

  it('waits for the matching identity marker and completes after a same-person worker restart', async () => {
    requestId = (await (await post()).json()).requestId;
    poll.mockResolvedValue({ status: 'ready', token: 'test-user-token' });
    vi.mocked(cliIdentity.refreshSessionIdentity).mockReturnValue(false);
    expect(await (await post('auth-status', { requestId })).json()).toEqual({ ok: true, status: 'pending' });
    vi.mocked(cliIdentity.refreshSessionIdentity).mockClear();
    session.workerGeneration++;
    const response = await post('auth-status', { requestId });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, status: 'pending' });
    vi.mocked(cliIdentity.refreshSessionIdentity).mockReturnValue(true);
    expect(await (await post('auth-status', { requestId })).json()).toEqual({ ok: true, status: 'ready' });
  });

  it('terminates the wait with 409 when the current turn material is gone for good', async () => {
    // Branch 1: originating turn still live. A failed refresh means the
    // material vanished (GC / never prepared / daemon restart) — polling until
    // the deadline could never succeed, so the CLI must stop waiting.
    requestId = (await (await post()).json()).requestId;
    poll.mockResolvedValue({ status: 'ready', token: 'test-user-token' });
    vi.mocked(cliIdentity.refreshSessionIdentity).mockReturnValue(false);
    vi.mocked(cliIdentity.sessionIdentityMaterialPresent).mockReturnValue(false);
    const response = await post('auth-status', { requestId });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, error: 'auth_identity_snapshot_missing' });
  });

  it('terminates the wait with 409 when a rotated same-person turn has no material', async () => {
    // Branch 2: the turn rotated to a same-principal follow-up while the human
    // was authorizing; the live turn's material is missing, so neither a
    // perpetual pending poll nor publication into a dead turn is acceptable.
    requestId = (await (await post()).json()).requestId;
    poll.mockResolvedValue({ status: 'ready', token: 'test-user-token' });
    vi.mocked(cliIdentity.refreshSessionIdentity).mockReturnValue(false);
    vi.mocked(cliIdentity.sessionIdentityMaterialPresent).mockReturnValue(false);
    session.managedTurnOrigin = { capability: CAP, turnId: 'om_next', callerOpenId: 'ou_sender' };
    const response = await post('auth-status', { requestId, originTurnId: 'om_next' });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, error: 'auth_identity_snapshot_missing' });
  });

  it('daemon-side polling completes the grant after the Agent turn ends without a wait call', async () => {
    requestId = (await (await post()).json()).requestId;
    // The originating turn is gone; the daemon keeps polling but must not
    // publish credentials into any stale turn.
    session.managedTurnOrigin = undefined;
    expect(tokens.requestUserAuthorization.mock.calls[0][5]()).toBe(true);
    poll.mockResolvedValue({ status: 'ready', token: 'test-user-token' });
    await vi.waitFor(() => expect(poll).toHaveBeenCalled(), { timeout: 3_000 });
    expect(cliIdentity.refreshSessionIdentity).not.toHaveBeenCalled();
    // The same human's follow-up turn claims the already-completed grant.
    session.managedTurnOrigin = { capability: CAP, turnId: 'om_next', callerOpenId: 'ou_sender' };
    const response = await post('auth-status', { requestId, originTurnId: 'om_next' });
    expect(await response.json()).toEqual({ ok: true, status: 'ready' });
    expect(cliIdentity.refreshSessionIdentity).toHaveBeenCalledWith(expect.any(String), 'auth-session', {
      tool: 'lark-cli', appId: 'cli_test', userAccessToken: 'test-user-token', turnId: 'om_next', openId: 'ou_sender',
    },
    process.platform === 'linux' ? 'proven' : 'single',
  );
  });

  it('reuses a pending link across turns without extending its deadline', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const first = await (await post()).json();
      vi.setSystemTime(Date.now() + 30_000);
      session.managedTurnOrigin.turnId = 'om_next';
      const next = await (await post('auth-request', { originTurnId: 'om_next' })).json();
      expect(next).toMatchObject({ requestId: first.requestId, delivery: 'inline', expiresIn: 570 });
      expect(next).not.toHaveProperty('authUrl');
      expect(tokens.requestUserAuthorization).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it.each(['close', 'expiry'] as const)('restarts an expired authorization-code card under a fresh tracked request, revoked on %s', async teardown => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const oldState = 'a'.repeat(64);
    const newState = 'b'.repeat(64);
    const oldPoll = vi.fn(async () => ({ status: 'failed' as const, error: 'expired_token' }));
    const nextPoll = vi.fn().mockResolvedValue({ status: 'pending' });
    const authorizations = [
      { authUrl: AUTH_URL, scopes: ['offline_access', 'im:chat:read'], expiresIn: 2,
        flow: 'authorization_code' as const, state: oldState, poll: oldPoll },
      { authUrl: AUTH_URL.replace('test', 'next'), scopes: ['offline_access', 'im:chat:read'], expiresIn: 5,
        flow: 'authorization_code' as const, state: newState, poll: nextPoll },
    ];
    // Model the real provider contract: minting fails immediately when the
    // supplied liveness callback is false. The expired requestId must not be
    // part of the retry's liveness decision.
    vi.mocked(tokens.requestUserAuthorization).mockImplementation(async (_app, _secret, _brand, _scopes, _openId, current) => {
      if (!current()) throw new Error('authorization_origin_changed');
      return authorizations.shift()!;
    });
    try {
      const first = await (await post()).json();
      await vi.advanceTimersByTimeAsync(2_100);
      expect(sessionAuthRequests.get(first.requestId)).toBeUndefined();

      const retried = await handleUserAuthorizationCardAction({
        operator: { open_id: 'ou_sender' },
        action: { value: { action: USER_OAUTH_RESTART_ACTION, state: oldState } },
        context: { open_message_id: 'om_reply' },
      }, 'cli_test');
      expect(JSON.stringify(retried.card.data)).toContain(newState);
      expect(tokens.requestUserAuthorization).toHaveBeenCalledTimes(2);

      const restarted = [...sessionAuthRequests.entries()].find(([id, request]) =>
        id !== first.requestId && request.authorization.state === newState);
      expect(restarted?.[1]).toMatchObject({
        sessionId: 'auth-session', appId: 'cli_test', callerOpenId: 'ou_sender',
        status: 'pending', delivery: 'inline',
      });
      // The replacement has its own TTL, not the already-expired old deadline.
      await vi.advanceTimersByTimeAsync(3_000);
      expect(sessionAuthRequests.get(restarted?.[0] ?? '')?.authorization.state).toBe(newState);
      const reused = await (await post()).json();
      expect(reused).toMatchObject({ requestId: restarted?.[0], delivery: 'inline' });
      expect(tokens.requestUserAuthorization).toHaveBeenCalledTimes(2);

      // The card still belongs to its original human, but a different live
      // principal must not mint another grant from that card.
      session.managedTurnOrigin.callerOpenId = 'ou_other';
      const refused = await handleUserAuthorizationCardAction({
        operator: { open_id: 'ou_sender' },
        action: { value: { action: USER_OAUTH_RESTART_ACTION, state: newState } },
        context: { open_message_id: 'om_reply' },
      }, 'cli_test');
      expect(refused.toast.type).toBe('error');
      expect(tokens.requestUserAuthorization).toHaveBeenCalledTimes(2);
      session.managedTurnOrigin.callerOpenId = 'ou_sender';

      nextPoll.mockResolvedValue({ status: 'ready', token: 'next-state-token' });
      expect(await (await post('auth-status', { requestId: restarted?.[0] })).json()).toEqual({ ok: true, status: 'ready' });

      const originalCurrent = vi.mocked(tokens.requestUserAuthorization).mock.calls[0][5];
      const restartedCurrent = vi.mocked(tokens.requestUserAuthorization).mock.calls[1][5];
      if (teardown === 'close') {
        await ipc.close();
      } else {
        // Keep the provider pending while crossing the replacement's own TTL;
        // only the final probe below offers a ready result.
        nextPoll.mockResolvedValue({ status: 'pending' });
        await vi.advanceTimersByTimeAsync(2_100);
        expect(sessionAuthRequests.get(restarted?.[0] ?? '')).toBeUndefined();
      }
      expect(originalCurrent()).toBe(false);
      expect(restartedCurrent()).toBe(false);
      nextPoll.mockClear();
      nextPoll.mockImplementation(async () => restartedCurrent()
        ? { status: 'ready', token: 'next-state-token' }
        : { status: 'failed', error: 'authorization_origin_changed' });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(nextPoll).toHaveBeenCalledOnce();
      const successUpdates = vi.mocked(larkClient.updateMessage).mock.calls.filter(([, , card]) =>
        typeof card === 'string' && card.includes('授权已完成'));
      expect(successUpdates).toHaveLength(0);
    } finally { vi.useRealTimers(); }
  });

  it('shares one replacement across concurrent clicks on the same expired card', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const oldState = 'a'.repeat(64);
    const nextState = 'b'.repeat(64);
    const unusedState = 'c'.repeat(64);
    type Authorization = Awaited<ReturnType<typeof tokens.requestUserAuthorization>>;
    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>(r => { resolve = r; });
      return { promise, resolve };
    };
    const next = deferred<Authorization>();
    const unused = deferred<Authorization>();
    const makeAuthorization = (state: string): Authorization => ({
      authUrl: `${AUTH_URL}&state=${state}`, scopes: ['offline_access', 'im:chat:read'], expiresIn: 5,
      flow: 'authorization_code', state, poll: vi.fn().mockResolvedValue({ status: 'pending' }),
    });
    let call = 0;
    vi.mocked(tokens.requestUserAuthorization).mockImplementation(async (_app, _secret, _brand, _scopes, _openId, current) => {
      if (!current()) throw new Error('authorization_origin_changed');
      const index = call++;
      if (index === 0) return {
        authUrl: AUTH_URL, scopes: ['offline_access', 'im:chat:read'], expiresIn: 2,
        flow: 'authorization_code', state: oldState,
        poll: vi.fn(async () => ({ status: 'failed' as const, error: 'expired_token' })),
      };
      return index === 1 ? next.promise : unused.promise;
    });
    const action = () => handleUserAuthorizationCardAction({
      operator: { open_id: 'ou_sender' },
      action: { value: { action: USER_OAUTH_RESTART_ACTION, state: oldState } },
      context: { open_message_id: 'om_reply' },
    }, 'cli_test');
    try {
      await post();
      await vi.advanceTimersByTimeAsync(2_100);
      const first = action();
      const second = action();
      await vi.advanceTimersByTimeAsync(0);
      next.resolve(makeAuthorization(nextState));
      unused.resolve(makeAuthorization(unusedState));
      const cards = await Promise.all([first, second]);

      expect(tokens.requestUserAuthorization).toHaveBeenCalledTimes(2);
      expect([...sessionAuthRequests.values()].map(request => request.authorization.state)).toEqual([nextState]);
      for (const card of cards) expect(JSON.stringify(card.card.data)).toContain(nextState);
      const reused = await (await post()).json();
      const [only] = [...sessionAuthRequests.entries()];
      expect(reused).toMatchObject({ requestId: only?.[0], delivery: 'inline' });
      expect(tokens.requestUserAuthorization).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it('does not install a replacement whose issuance finishes after IPC close', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const oldState = 'a'.repeat(64);
    const newState = 'b'.repeat(64);
    type Authorization = Awaited<ReturnType<typeof tokens.requestUserAuthorization>>;
    let resolveNext!: (authorization: Authorization) => void;
    const next = new Promise<Authorization>(resolve => { resolveNext = resolve; });
    let call = 0;
    vi.mocked(tokens.requestUserAuthorization).mockImplementation(async (_app, _secret, _brand, _scopes, _openId, current) => {
      if (!current()) throw new Error('authorization_origin_changed');
      if (call++ === 0) return {
        authUrl: AUTH_URL, scopes: ['offline_access', 'im:chat:read'], expiresIn: 2,
        flow: 'authorization_code', state: oldState,
        poll: vi.fn(async () => ({ status: 'failed' as const, error: 'expired_token' })),
      };
      return next;
    });
    try {
      await post();
      await vi.advanceTimersByTimeAsync(2_100);
      const retried = handleUserAuthorizationCardAction({
        operator: { open_id: 'ou_sender' },
        action: { value: { action: USER_OAUTH_RESTART_ACTION, state: oldState } },
        context: { open_message_id: 'om_reply' },
      }, 'cli_test');
      await vi.advanceTimersByTimeAsync(0);
      expect(tokens.requestUserAuthorization).toHaveBeenCalledTimes(2);
      await ipc.close();
      const replacementCurrent = vi.mocked(tokens.requestUserAuthorization).mock.calls[1][5];
      resolveNext({
        authUrl: AUTH_URL.replace('test', 'next'), scopes: ['offline_access', 'im:chat:read'], expiresIn: 5,
        flow: 'authorization_code', state: newState, poll: vi.fn().mockResolvedValue({ status: 'pending' }),
      });
      const result = await retried;
      expect(result.toast.type).toBe('error');
      expect(replacementCurrent()).toBe(false);
      expect([...sessionAuthRequests.values()]).toHaveLength(0);
    } finally { vi.useRealTimers(); }
  });

  it('rebinding a loopback state re-arms expiry instead of letting the old deadline delete it', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const oldState = 'a'.repeat(64);
    const newState = 'b'.repeat(64);
    try {
      vi.mocked(tokens.requestUserAuthorization).mockResolvedValue({
        authUrl: AUTH_URL, scopes: ['offline_access', 'im:chat:read'], expiresIn: 2,
        flow: 'authorization_code', state: oldState, poll,
      });
      const body = await (await post()).json();
      await vi.advanceTimersByTimeAsync(1_500);
      const tracked = sessionAuthRequests.get(body.requestId);
      expect(tracked).toBeDefined();
      const replacement = {
        ...tracked!.authorization, state: newState, expiresIn: 5,
        poll: vi.fn(async () => ({ status: 'pending' as const })),
      };
      expect(sessionAuthRequests.rebindAuthorizationState(oldState, replacement)).toBe(1);
      // Cross the original two-second deadline: the replacement is still alive.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sessionAuthRequests.get(body.requestId)?.authorization.state).toBe(newState);
      // Its own five-second deadline still closes the request normally.
      await vi.advanceTimersByTimeAsync(4_100);
      expect(sessionAuthRequests.get(body.requestId)).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });

  it('ignores a late failure from the old state poll after rebinding', async () => {
    const oldState = 'a'.repeat(64);
    const newState = 'b'.repeat(64);
    let finishOld!: (result: { status: 'failed'; error: string }) => void;
    const oldPoll = vi.fn(() => new Promise<{ status: 'failed'; error: string }>(resolve => { finishOld = resolve; }));
    vi.mocked(tokens.requestUserAuthorization).mockResolvedValue({
      authUrl: AUTH_URL, scopes: ['offline_access', 'im:chat:read'], expiresIn: 600,
      flow: 'authorization_code', state: oldState, poll: oldPoll,
    });
    const body = await (await post()).json();
    const tracked = sessionAuthRequests.get(body.requestId)!;
    const slowPoll = tracked.poll();
    expect(oldPoll).toHaveBeenCalledOnce();
    const replacement = {
      ...tracked.authorization, state: newState,
      poll: vi.fn(async () => ({ status: 'pending' as const })),
    };
    expect(sessionAuthRequests.rebindAuthorizationState(oldState, replacement)).toBe(1);
    finishOld({ status: 'failed', error: 'old_state_failed' });
    await expect(slowPoll).resolves.toEqual({ status: 'pending' });
    expect(tracked.status).toBe('pending');
    expect(tracked.authorization.state).toBe(newState);
  });

  it('does not expose another speaker or application grant to the current turn', async () => {
    requestId = (await (await post()).json()).requestId;
    // A different human is a turn change; a different application means the
    // tracked grant itself no longer applies — the two refusals must stay
    // distinguishable so each guard call point is pinned.
    session.managedTurnOrigin.callerOpenId = 'ou_other';
    let response = await post('auth-status', { requestId });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ ok: false, error: 'auth_turn_changed' });
    session.managedTurnOrigin.callerOpenId = 'ou_sender';
    session.larkAppId = 'cli_other';
    response = await post('auth-status', { requestId });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ ok: false, error: 'auth_request_expired' });
    expect(poll).not.toHaveBeenCalled();
    expect(cliIdentity.refreshSessionIdentity).not.toHaveBeenCalled();
  });

  it.each(['closed', 'replaced', 'secret_changed'])('invalidates an issued grant when the session is %s', async change => {
    await post();
    const isGrantValid = vi.mocked(tokens.requestUserAuthorization).mock.calls[0][5];
    if (change === 'closed') session.session.status = 'closed';
    if (change === 'replaced') session = { ...session };
    if (change === 'secret_changed') vi.mocked(botRegistry.getBot).mockReturnValue({ config: {
      larkAppId: 'cli_test', larkAppSecret: 'new-secret',
    } } as any);
    expect(isGrantValid()).toBe(false);
  });

  it('stops grant completion when the IPC server closes', async () => {
    await post();
    const isGrantValid = vi.mocked(tokens.requestUserAuthorization).mock.calls[0][5];
    await ipc.close();
    expect(isGrantValid()).toBe(false);
    expect(poll).not.toHaveBeenCalled();
  });
});

// A managed host session has no relay/channel injected, so it presents no
// origin tuple. The daemon proves the turn the same way `/api/current-actor`
// does: it maps the loopback socket to the client pid and walks it to the live
// CLI. The test process IS that loopback client, so seeding the live turn's
// lineage with this pid makes the attestation resolve; without it the peer walk
// fails closed. Linux-only, since the peer resolver reads /proc/net + /proc/fd.
describe.skipIf(process.platform !== 'linux')('agent authorization over a managed host session', () => {
  const SECRET = 'auth-request-host-secret';
  let ipc: IpcServerHandle;
  let session: any;
  let poll: ReturnType<typeof vi.fn>;
  let unrelatedProcess: ChildProcess | undefined;

  function hostSession(): any {
    const start = readAttestedProcessStartIdentity(process.pid);
    return {
      session: { sessionId: 'host-session', status: 'active', backendType: 'pty', rootMessageId: 'om_host_root' },
      larkAppId: 'cli_test', chatId: 'oc_test', chatType: 'p2p',
      worker: { pid: process.pid, killed: false }, workerGeneration: 9,
      // F3: identity model comes from the worker spawn report.
      reportedIdentityModel: { model: 'proven', sandboxEngaged: false, loopbackShared: true,
        workerPid: process.pid, workerGeneration: 9, reportedAt: 1 },
      localProcessAttestation: {
        backendType: 'pty', credentialIsolated: false,
        cliPid: process.pid, cliProcStart: start, workerGeneration: 9,
      },
      managedTurnOrigin: {
        capability: 'cd'.repeat(32), turnId: 'om_host', callerOpenId: 'ou_host',
        preexistingProcessIdentities: [`${process.pid}:${start}`],
      },
      initConfig: { apiOnly: false },
    };
  }

  beforeEach(async () => {
    session = hostSession();
    vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === 'host-session' ? session : undefined);
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({ config: { larkAppId: 'cli_test', larkAppSecret: 'test-secret', triggerUserAuth: { enabled: true, tools: ['lark-cli'] } } } as any);
    vi.spyOn(identities, 'getIdentity').mockReturnValue({ openId: 'ou_host', type: 'user', source: 'sender', updatedAt: 0 });
    vi.spyOn(identities, 'resolveVerifiedUserIdentity').mockResolvedValue(undefined);
    poll = vi.fn().mockResolvedValue({ status: 'pending' });
    vi.spyOn(tokens, 'requestUserAuthorization').mockResolvedValue({
      authUrl: AUTH_URL, scopes: ['offline_access', 'im:chat:read'], expiresIn: 600, flow: 'device_code' as const, poll,
    });
    vi.spyOn(cliIdentity, 'refreshSessionIdentity').mockReturnValue(true);
    setIpcAuthSecret(SECRET);
    ipc = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
  });

  afterEach(async () => {
    clearLarkToolDelegations(config.session.dataDir, 'host-session');
    unrelatedProcess?.kill();
    unrelatedProcess = undefined;
    await ipc.close();
    __testOnly_resetUserAuthorizationCards();
    setIpcAuthSecret(null);
    vi.restoreAllMocks();
  });

  function hostPost(action: string, overrides: Record<string, unknown> = {}) {
    const path = `/api/sessions/host-session/${action}`;
    return fetch(`http://127.0.0.1:${ipc.port}${path}`, {
      method: 'POST',
      headers: daemonIpcAuthHeaders({ secret: SECRET, port: ipc.port, method: 'POST', path, headers: { 'content-type': 'application/json' } }),
      body: JSON.stringify({ scopes: ['im:chat:read'], ...overrides }),
    });
  }

  it('authorizes without an origin tuple when the loopback peer proves the turn', async () => {
    const response = await hostPost('auth-request');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, delivery: 'inline', autoCallback: true });
    expect(tokens.requestUserAuthorization).toHaveBeenCalledWith(
      'cli_test', 'test-secret', 'feishu', ['im:chat:read'], 'ou_host', expect.any(Function), undefined,
    );
  });

  it('authorizes a delegated human through the managed host process proof', async () => {
    session.managedTurnOrigin.callerOpenId = 'ou_dispatch_bot';
    rememberLarkToolDelegation(config.session.dataDir, 'host-session', 'om_host', {
      credentialOpenId: 'ou_source_human', targetOpenId: 'ou_target_human',
      tools: ['lark-cli'], dispatchRoot: 'om_dispatch_root',
    });
    const request = await (await hostPost('auth-request')).json();
    expect(request).toMatchObject({ ok: true, delivery: 'inline' });
    expect(request).not.toHaveProperty('authUrl');
    expect(tokens.requestUserAuthorization).toHaveBeenCalledWith(
      'cli_test', 'test-secret', 'feishu', ['im:chat:read'], 'ou_target_human', expect.any(Function), undefined,
    );
    poll.mockResolvedValue({ status: 'ready', token: 'target-app-grant' });
    expect(await (await hostPost('auth-status', { requestId: request.requestId })).json()).toEqual({ ok: true, status: 'ready' });
    expect(cliIdentity.refreshSessionIdentity).toHaveBeenCalledWith(expect.any(String), 'host-session', {
      tool: 'lark-cli', appId: 'cli_test', userAccessToken: 'target-app-grant', turnId: 'om_host', openId: 'ou_target_human',
    },
    process.platform === 'linux' ? 'proven' : 'single',
  );
  });

  it('authorizes an RPC client through the independently attested engine root', async () => {
    const enginePid = process.ppid;
    const engineProcStart = readAttestedProcessStartIdentity(enginePid);
    delete session.localProcessAttestation.cliPid;
    delete session.localProcessAttestation.cliProcStart;
    session.localProcessAttestation.enginePid = enginePid;
    session.localProcessAttestation.engineProcStart = engineProcStart;
    session.managedTurnOrigin.preexistingProcessIdentities = [`${enginePid}:${engineProcStart}`];

    const response = await hostPost('auth-request');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, delivery: 'inline' });
  });

  it('refuses a live engine identity outside the calling process lineage', async () => {
    unrelatedProcess = spawn('/bin/sleep', ['60'], { stdio: 'ignore' });
    const enginePid = unrelatedProcess.pid;
    expect(enginePid).toBeTypeOf('number');
    const engineProcStart = readAttestedProcessStartIdentity(enginePid!);
    delete session.localProcessAttestation.cliPid;
    delete session.localProcessAttestation.cliProcStart;
    session.localProcessAttestation.enginePid = enginePid;
    session.localProcessAttestation.engineProcStart = engineProcStart;
    session.managedTurnOrigin.preexistingProcessIdentities = [`${enginePid}:${engineProcStart}`];

    const response = await hostPost('auth-request');
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ ok: false, error: 'current_actor_unverified' });
    expect(tokens.requestUserAuthorization).not.toHaveBeenCalled();
  });

  it('refuses when the live turn lineage no longer contains the calling process', async () => {
    session.managedTurnOrigin.preexistingProcessIdentities = ['1:1'];
    session.localProcessAttestation.cliPid = 1;
    const response = await hostPost('auth-request');
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ ok: false, error: 'current_actor_unverified' });
    expect(tokens.requestUserAuthorization).not.toHaveBeenCalled();
  });

  it('refuses a promoted owner delivery after the runtime rebinds during local authorization', async () => {
    const policy = {
      enabled: true, tools: ['bytedcli'], credentialSource: 'local', allowBotActorOwner: true,
    } as const;
    vi.mocked(botRegistry.getBot).mockReturnValue({ config: {
      larkAppId: 'cli_test', larkAppSecret: 'test-secret', triggerUserAuth: policy,
    }, resolvedBlockedUsers: [] } as any);
    session.managedTurnOrigin = {
      ...session.managedTurnOrigin,
      callerOpenId: 'ou_sourcebot',
      trustedCaller: {
        requestUserOpenId: 'ou_sourcebot', requestUserUnionId: 'on_sourcebot',
        requestLarkAppId: 'cli_test', senderType: 'bot',
        botOwner: {
          openId: 'ou_boundowner', unionId: 'on_boundowner',
          email: 'bound@example.com', source: 'bot_config',
        },
      },
    };
    vi.spyOn(bytedcliAuth, 'pendingBytedcliChallenge').mockReturnValue(null);
    let entered!: () => void;
    let release!: (value: { state: 'needs-login' }) => void;
    const reading = new Promise<void>(resolve => { entered = resolve; });
    vi.spyOn(bytedcliAuth, 'describeBytedcliAuth').mockImplementationOnce(() => {
      entered();
      return new Promise(resolve => { release = resolve; });
    });
    vi.spyOn(bytedcliAuth, 'startBytedcliLogin').mockResolvedValue({
      state: 'challenge', challenge: { authUrl: 'https://cloud.example/device?code=B1', completeToken: 'tok-b' },
    });
    const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
    const replacement = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
    unrelatedProcess = replacement;
    await new Promise<void>(resolve => replacement.once('spawn', resolve));
    const replacementStart = readAttestedProcessStartIdentity(replacement.pid!);

    const pending = hostPost('auth-request', { scopes: undefined, provider: 'bytedcli' });
    await reading;
    // Only socket discovery is fixed by the route. The original peer's entry
    // and this recheck both use the real /proc lineage implementation.
    session.localProcessAttestation = {
      ...session.localProcessAttestation,
      cliPid: replacement.pid,
      cliProcStart: replacementStart,
    };
    session.managedTurnOrigin = { ...session.managedTurnOrigin, capability: 'cb'.repeat(32) };
    release({ state: 'needs-login' });
    const response = await pending;
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, error: 'auth_policy_changed' });
    expect(dm).not.toHaveBeenCalled();
  });

  it('refuses ordinary local adoption after the runtime rebinds during the mint', async () => {
    const policy = { enabled: true, tools: ['bytedcli'], credentialSource: 'local' } as const;
    vi.mocked(botRegistry.getBot).mockReturnValue({ config: {
      larkAppId: 'cli_test', larkAppSecret: 'test-secret', triggerUserAuth: policy,
    }, resolvedBlockedUsers: [] } as any);
    session.reportedIdentityModel.model = 'proven';
    cliIdentity.writeSessionIdentity(config.session.dataDir, 'host-session', {
      tool: 'bytedcli', mode: 'denied', turnId: 'om_host', openId: 'ou_host',
      message: 'probe\n[reason=provider_unavailable]',
    }, 'proven');
    onTestFinished(() => cliIdentity.forgetProvenIdentityContent(config.session.dataDir, 'host-session'));
    vi.spyOn(bytedcliAuth, 'describeBytedcliAuth').mockResolvedValue({ state: 'authorized' });
    let entered!: () => void;
    let release!: (value: { cloudJwt: string }) => void;
    const minting = new Promise<void>(resolve => { entered = resolve; });
    vi.spyOn(bytedcliAuth, 'mintBytedcliJwts').mockImplementationOnce(() => {
      entered();
      return new Promise(resolve => { release = resolve; });
    });
    const replacement = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
    unrelatedProcess = replacement;
    await new Promise<void>(resolve => replacement.once('spawn', resolve));
    const replacementStart = readAttestedProcessStartIdentity(replacement.pid!);
    const pending = hostPost('auth-request', { scopes: undefined, provider: 'bytedcli' });
    await minting;
    session.localProcessAttestation = {
      ...session.localProcessAttestation,
      cliPid: replacement.pid,
      cliProcStart: replacementStart,
    };
    session.managedTurnOrigin = { ...session.managedTurnOrigin, capability: 'cb'.repeat(32) };
    release({ cloudJwt: 'stale-host-jwt' });
    const response = await pending;
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, error: 'auth_policy_changed' });
    expect(cliIdentity.recallProvenIdentityContent(config.session.dataDir, 'host-session', 'om_host', 'bytedcli'))
      .not.toContain('stale-host-jwt');
  });

  it('refreshes the current turn identity after the host device grant completes', async () => {
    const requestId = (await (await hostPost('auth-request')).json()).requestId;
    poll.mockResolvedValue({ status: 'ready', token: 'host-user-token' });
    const ready = await hostPost('auth-status', { requestId });
    expect(await ready.json()).toEqual({ ok: true, status: 'ready' });
    expect(cliIdentity.refreshSessionIdentity).toHaveBeenCalledWith(expect.any(String), 'host-session', {
      tool: 'lark-cli', appId: 'cli_test', userAccessToken: 'host-user-token', turnId: 'om_host',
      openId: 'ou_host',
    },
    process.platform === 'linux' ? 'proven' : 'single',
  );
  });
});

describe('provider authorization asked for by the bytedcli wrapper', () => {
  const MEEGO_URL = 'https://meego.example/device?code=M1';
  let replies: string[];

  beforeEach(() => {
    __resetProviderAuthForTest();
    session.chatType = 'group';
    session.session.rootMessageId = 'om_root';
    vi.mocked(botRegistry.getBot).mockReturnValue({ config: {
      larkAppId: 'cli_test', larkAppSecret: 'test-secret',
      triggerUserAuth: { enabled: true, tools: ['bytedcli'] },
    } } as any);
    vi.spyOn(meegoAuth, 'requestMeegoLogin').mockResolvedValue({ state: 'link', authUrl: MEEGO_URL });
    // These IPC tests mock the login result without creating a real challenge;
    // the proofless URL fence has dedicated real-state coverage elsewhere.
    vi.spyOn(meegoAuth, 'meegoLoginUrlStillCurrent').mockReturnValue(true);
    // Nothing here may reach a real bytedcli: a Meego request also lists a
    // missing ByteCloud login, and listing it starts one. As on CI (no
    // bytedcli installed), there is no ByteCloud link unless a test gives one.
    vi.spyOn(bytedcliAuth, 'beginBytedcliLogin').mockResolvedValue(null);
    vi.spyOn(bytedcliAuth, 'startBytedcliLogin').mockResolvedValue({ state: 'failed', detail: 'no bytedcli in tests' });
    replies = [];
    vi.spyOn(larkClient, 'replyMessage').mockImplementation(async (_app, _root, text) => { replies.push(String(text)); return 'om_reply'; });
  });

  const ask = (overrides: Record<string, unknown> = {}) => post('auth-request', { scopes: undefined, provider: 'meego', ...overrides });

  it('revokes a promoted owner Meego request while its login lookup is in flight', async () => {
    const policy: TriggerUserAuthConfig = {
      enabled: true, tools: ['bytedcli'], credentialSource: 'local', allowBotActorOwner: true,
    };
    promoteBotOwnerAuth(policy);
    let entered!: () => void;
    let release!: (value: { state: 'link'; authUrl: string }) => void;
    const reading = new Promise<void>(resolve => { entered = resolve; });
    vi.mocked(meegoAuth.requestMeegoLogin).mockImplementationOnce(() => {
      entered();
      return new Promise(resolve => { release = resolve; });
    });
    const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
    const pending = ask();
    await reading;
    policy.allowBotActorOwner = false;
    release({ state: 'link', authUrl: MEEGO_URL });
    const response = await pending;
    expect(dm).not.toHaveBeenCalled();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, error: 'auth_policy_changed' });
  });

  it('a successful promoted botActorOwner Meego request keeps manual retry and arms no auto-continuation (R5 P2)', async () => {
    meegoAuthorizationContinuation.dispose();
    const policy: TriggerUserAuthConfig = {
      enabled: true, tools: ['bytedcli'], credentialSource: 'local', allowBotActorOwner: true,
    };
    promoteBotOwnerAuth(policy); // promotion stays current: no mid-flight revocation
    const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
    const body = await (await ask()).json() as Record<string, unknown>;
    expect(body).toMatchObject({ ok: true, provider: 'meego', status: 'delivered', delivery: 'dm' });
    // The promoted turn's recorded caller is the source bot (senderType 'bot');
    // the continuation core cannot recover a human caller for it (no_human_caller),
    // so auto-resume must stay off and #4822's authorize-then-manual-retry path
    // must be preserved: no agent promise, old footer, no armed wait.
    const autoKey = t('provider_auth.meego_auto_continue');
    expect(body.message).not.toContain(autoKey);
    expect(String(dm.mock.calls[0][2])).toContain(t('auth_link.meego_footer'));
    expect(String(dm.mock.calls[0][2])).not.toContain(t('auth_link.meego_footer_auto_continue'));
    expect(meegoAuthorizationContinuation.loginCompleted('ou_boundowner', undefined)).toBe(0);
    expect(meegoAuthorizationContinuation.consentGranted('cli_test', 'ou_boundowner')).toBe(0);
    meegoAuthorizationContinuation.dispose();
  });

  it('revokes a promoted owner local ByteCloud request while its status lookup is in flight', async () => {
    const policy: TriggerUserAuthConfig = {
      enabled: true, tools: ['bytedcli'], credentialSource: 'local', allowBotActorOwner: true,
    };
    promoteBotOwnerAuth(policy);
    vi.spyOn(bytedcliAuth, 'pendingBytedcliChallenge').mockReturnValue(null);
    let entered!: () => void;
    let release!: (value: { state: 'needs-login' }) => void;
    const reading = new Promise<void>(resolve => { entered = resolve; });
    vi.spyOn(bytedcliAuth, 'describeBytedcliAuth').mockImplementationOnce(() => {
      entered();
      return new Promise(resolve => { release = resolve; });
    });
    vi.mocked(bytedcliAuth.startBytedcliLogin).mockResolvedValue({
      state: 'challenge', challenge: { authUrl: 'https://cloud.example/device?code=B1', completeToken: 'tok-b' },
    });
    const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
    const pending = ask({ provider: 'bytedcli' });
    await reading;
    policy.allowBotActorOwner = false;
    release({ state: 'needs-login' });
    const response = await pending;
    expect(dm).not.toHaveBeenCalled();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, error: 'auth_policy_changed' });
  });

  it('keeps a promoted owner local ByteCloud request when only the origin capability rotates during its status lookup', async () => {
    const policy: TriggerUserAuthConfig = {
      enabled: true, tools: ['bytedcli'], credentialSource: 'local', allowBotActorOwner: true,
    };
    promoteBotOwnerAuth(policy);
    seedProviderRuntimeRoot();
    vi.spyOn(bytedcliAuth, 'pendingBytedcliChallenge').mockReturnValue(null);
    let entered!: () => void;
    let release!: (value: { state: 'needs-login' }) => void;
    const reading = new Promise<void>(resolve => { entered = resolve; });
    vi.spyOn(bytedcliAuth, 'describeBytedcliAuth').mockImplementationOnce(() => {
      entered();
      return new Promise(resolve => { release = resolve; });
    });
    vi.mocked(bytedcliAuth.startBytedcliLogin).mockResolvedValue({
      state: 'challenge', challenge: { authUrl: 'https://cloud.example/device?code=B1', completeToken: 'tok-b' },
    });
    const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
    const pending = ask({ provider: 'bytedcli' });
    await reading;
    // The worker republishes the same turn with a new capability token.
    session.managedTurnOrigin = { ...session.managedTurnOrigin!, capability: 'cb'.repeat(32) };
    release({ state: 'needs-login' });
    const response = await pending;
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, provider: 'bytedcli', status: 'delivered', delivery: 'dm' });
    expect(dm).toHaveBeenCalledOnce();
    expect(dm.mock.calls[0][1]).toBe('ou_boundowner');
  });

  it('refuses ordinary origin-tuple local adoption after a runtime rebind', async () => {
    const policy = { enabled: true, tools: ['bytedcli'], credentialSource: 'local' } as const;
    vi.mocked(botRegistry.getBot).mockReturnValue({ config: {
      larkAppId: 'cli_test', larkAppSecret: 'test-secret', triggerUserAuth: policy,
    }, resolvedBlockedUsers: [] } as any);
    seedProviderRuntimeRoot();
    session.reportedIdentityModel.model = 'proven';
    cliIdentity.writeSessionIdentity(config.session.dataDir, 'auth-session', {
      tool: 'bytedcli', mode: 'denied', turnId: 'om_turn', openId: 'ou_sender',
      message: 'probe\n[reason=provider_unavailable]',
    }, 'proven');
    onTestFinished(() => cliIdentity.forgetProvenIdentityContent(config.session.dataDir, 'auth-session'));
    vi.spyOn(bytedcliAuth, 'describeBytedcliAuth').mockResolvedValue({ state: 'authorized' });
    let entered!: () => void;
    let release!: (value: { cloudJwt: string }) => void;
    const minting = new Promise<void>(resolve => { entered = resolve; });
    vi.spyOn(bytedcliAuth, 'mintBytedcliJwts').mockImplementationOnce(() => {
      entered();
      return new Promise(resolve => { release = resolve; });
    });
    const replacement = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
    onTestFinished(() => replacement.kill());
    await new Promise<void>(resolve => replacement.once('spawn', resolve));
    const replacementStart = readAttestedProcessStartIdentity(replacement.pid!);
    const pending = ask({ provider: 'bytedcli' });
    await minting;
    session.localProcessAttestation = {
      ...session.localProcessAttestation,
      cliPid: replacement.pid,
      cliProcStart: replacementStart,
    };
    session.managedTurnOrigin = { ...session.managedTurnOrigin, capability: 'cb'.repeat(32) };
    release({ cloudJwt: 'stale-origin-jwt' });
    const response = await pending;
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, error: 'auth_policy_changed' });
    expect(cliIdentity.recallProvenIdentityContent(config.session.dataDir, 'auth-session', 'om_turn', 'bytedcli'))
      .not.toContain('stale-origin-jwt');
  });

  it('group: DMs the link to this turn\'s sender; the agent and the group never see it', async () => {
    const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
    const response = await ask();
    expect(response.status).toBe(200);
    const body = await response.json() as Record<string, unknown>;
    expect(body).toMatchObject({ ok: true, provider: 'meego', status: 'delivered', delivery: 'dm' });
    expect(JSON.stringify(body)).not.toContain(MEEGO_URL);
    expect(meegoAuth.requestMeegoLogin).toHaveBeenCalledExactlyOnceWith('ou_sender', undefined, 'cli_test');
    expect(dm).toHaveBeenCalledTimes(1);
    expect(dm.mock.calls[0].slice(0, 2)).toEqual(['cli_test', 'ou_sender']);
    expect(dm.mock.calls[0][2]).toContain(MEEGO_URL);
    expect(replies).toHaveLength(1);
    expect(replies.join('')).not.toContain(MEEGO_URL);
  });

  it('a delivered link tells both sides the turn continues by itself and arms that continuation', async () => {
    meegoAuthorizationContinuation.dispose();
    const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
    const body = await (await ask()).json() as Record<string, unknown>;
    expect(body).toMatchObject({ status: 'delivered', delivery: 'dm' });
    expect(body.message).toContain(t('provider_auth.meego_auto_continue'));
    expect(dm.mock.calls[0][2]).toContain(t('auth_link.meego_footer_auto_continue'));
    expect(meegoAuthorizationContinuation.loginCompleted('ou_sender', 'dcar')).toBe(0);
    expect(meegoAuthorizationContinuation.loginCompleted('ou_sender', undefined)).toBe(1);
  });

  it('a human steer during the auth window freezes the baseline: no wait armed and no auto-continue promise (R2 P2-3)', async () => {
    meegoAuthorizationContinuation.dispose();
    const registerSpy = vi.spyOn(meegoAuthorizationContinuation, 'register');
    session.lastHumanMessageAt = 1_000_000; // human clock at request entry
    vi.spyOn(larkClient, 'sendUserMessage').mockImplementation(async () => {
      session.lastHumanMessageAt = 2_000_000; // same-turn steer consumed while delivery is in flight
      return 'om_dm';
    });
    const body = await (await ask()).json() as Record<string, unknown>;
    expect(body).toMatchObject({ status: 'delivered', delivery: 'dm' });
    expect(body.message).not.toContain(t('provider_auth.meego_auto_continue'));
    expect(registerSpy).toHaveBeenCalledOnce();
    const armInput = registerSpy.mock.calls[0][1] as Record<string, unknown>;
    expect(armInput).toMatchObject({ turnId: 'om_turn', humanAt: 1_000_000, channel: 'meego-login-event' });
    expect(armInput.since).toEqual(expect.any(Number));
    expect(meegoAuthorizationContinuation.loginCompleted('ou_sender', undefined)).toBe(0);
    registerSpy.mockRestore();
  });

  // Two concurrent IPC sessions sharing one in-flight provider delivery must not
  // alias the mutable result object or duplicate the per-call auto-continue text
  // (R3 P2-2). Synchronization: the deferred DM marks the first delivery in
  // flight; the provider spy confirms both handlers entered requestProviderAuth;
  // a couple of event-loop flushes let the second caller attach to the inflight.
  async function runSharedDeliveryPair(opts: {
    secondSession: any;
    secondPath: string;
    secondOverrides?: Record<string, unknown>;
  }): Promise<{ body1: Record<string, unknown>; body2: Record<string, unknown>; dm: ReturnType<typeof vi.spyOn>; providerSpy: ReturnType<typeof vi.spyOn> }> {
    meegoAuthorizationContinuation.dispose();
    vi.mocked(workerPool.findActiveBySessionId).mockImplementation((id: string) => {
      if (id === 'auth-session') return session;
      if (id === opts.secondPath) return opts.secondSession;
      return undefined;
    });
    let releaseDm!: (id: string) => void;
    const dm = vi.spyOn(larkClient, 'sendUserMessage').mockImplementation(() =>
      new Promise<string>(resolve => { releaseDm = resolve; }));
    const providerSpy = vi.spyOn(providerAuth, 'requestProviderAuth');
    const postSession = (sid: string, overrides: Record<string, unknown> = {}) =>
      fetch(`http://127.0.0.1:${ipc.port}/api/sessions/${sid}/auth-request`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          scopes: undefined, originCapability: CAP, originTurnId: 'om_turn',
          provider: 'meego', ...overrides,
        }),
      });
    const p1 = postSession('auth-session');
    const p2 = postSession(opts.secondPath, opts.secondOverrides ?? {});
    await vi.waitFor(() => expect(dm).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(providerSpy).toHaveBeenCalledTimes(2));
    await new Promise(resolve => setImmediate(resolve));
    await new Promise(resolve => setImmediate(resolve));
    releaseDm('om_dm');
    const [res1, res2] = await Promise.all([p1, p2]);
    const body1 = await res1.json() as Record<string, unknown>;
    const body2 = await res2.json() as Record<string, unknown>;
    meegoAuthorizationContinuation.dispose();
    return { body1, body2, dm, providerSpy };
  }

  it('two self-principal sessions sharing one delivery each get the auto-continue text exactly once (R3 P2-2)', async () => {
    const session2: any = {
      ...session,
      session: { ...session.session, sessionId: 'auth-session-2' },
      chatId: 'oc_test',
      managedTurnOrigin: { capability: CAP, turnId: 'om_turn', callerOpenId: 'ou_sender' },
    };
    const { body1, body2, dm } = await runSharedDeliveryPair({ secondSession: session2, secondPath: 'auth-session-2' });
    expect(body1).toMatchObject({ ok: true, status: 'delivered', delivery: 'dm' });
    expect(body2).toMatchObject({ ok: true, status: 'delivered', delivery: 'dm' });
    const autoKey = t('provider_auth.meego_auto_continue');
    expect(String(body1.message).split(autoKey).length - 1).toBe(1);
    expect(String(body2.message).split(autoKey).length - 1).toBe(1);
    expect(dm).toHaveBeenCalledTimes(1); // the second caller shared the in-flight delivery
  });

  it('a non-arming BOTMUX_AS caller sharing the delivery gets no auto-continue text (R3 P2-2)', async () => {
    vi.mocked(botRegistry.getBot).mockReturnValue({ config: {
      larkAppId: 'cli_test', larkAppSecret: 'test-secret',
      triggerUserAuth: { enabled: true, tools: ['bytedcli'], allowSpeakerSwitch: true },
    } } as any);
    const sessionAs: any = {
      ...session,
      session: { ...session.session, sessionId: 'auth-session-as' },
      chatId: 'oc_test',
      managedTurnOrigin: {
        capability: CAP, turnId: 'om_turn_as', callerOpenId: 'ou_other',
        speakers: [
          { openId: 'ou_other', turnId: 'om_turn_as' },
          { openId: 'ou_sender', turnId: 'om_turn' },
        ],
      },
    };
    const { body1, body2, dm } = await runSharedDeliveryPair({
      secondSession: sessionAs,
      secondPath: 'auth-session-as',
      secondOverrides: { originTurnId: 'om_turn_as', as: 'ou_sender' },
    });
    expect(body1).toMatchObject({ ok: true, status: 'delivered' });
    expect(body2).toMatchObject({ ok: true, status: 'delivered' });
    expect(body1.message).toContain(t('provider_auth.meego_auto_continue'));
    expect(body2.message).not.toContain(t('provider_auth.meego_auto_continue'));
    expect(dm).toHaveBeenCalledTimes(1);
  });

  it('a link for another speaker of the turn promises and arms no continuation', async () => {
    meegoAuthorizationContinuation.dispose();
    vi.mocked(botRegistry.getBot).mockReturnValue({ config: {
      larkAppId: 'cli_test', larkAppSecret: 'test-secret',
      triggerUserAuth: { enabled: true, tools: ['bytedcli'], allowSpeakerSwitch: true },
    } } as any);
    session.managedTurnOrigin.speakers = [{ openId: 'ou_sender', turnId: 'om_turn' }, { openId: 'ou_other', turnId: 'om_other' }];
    const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
    const body = await (await ask({ as: 'ou_other' })).json() as Record<string, unknown>;
    expect(body).toMatchObject({ status: 'delivered', delivery: 'dm' });
    expect(dm.mock.calls[0][1]).toBe('ou_other');
    expect(body.message).not.toContain(t('provider_auth.meego_auto_continue'));
    expect(dm.mock.calls[0][2]).toContain(t('auth_link.meego_footer'));
    expect(meegoAuthorizationContinuation.loginCompleted('ou_other', undefined)).toBe(0);
  });

  it('attributes provider-auth admin escalation to the selected speaker turn', async () => {
    vi.mocked(botRegistry.getBot).mockReturnValue({ config: {
      larkAppId: 'cli_test', larkAppSecret: 'test-secret',
      triggerUserAuth: { enabled: true, tools: ['bytedcli'], allowSpeakerSwitch: true },
    } } as any);
    session.managedTurnOrigin.speakers = [
      { openId: 'ou_sender', turnId: 'om_turn' },
      { openId: 'ou_other', turnId: 'om_other' },
    ];
    vi.spyOn(larkClient, 'sendUserMessage').mockRejectedValue(
      Object.assign(new Error('out of range'), { code: 230013 }),
    );
    vi.spyOn(larkClient, 'sendEphemeralCard').mockResolvedValue('om_private');
    const factory = vi.spyOn(escalation, 'outOfRangeEscalation').mockReturnValue({
      botName: 'Test bot', notifyAdmins: vi.fn(async () => true),
    });
    const response = await ask({ as: 'ou_other' });
    expect(response.status).toBe(200);
    expect(factory).toHaveBeenCalledTimes(1);
    expect(factory.mock.calls[0]?.[1]).toBe('ou_other');
    expect(factory.mock.calls[0]?.[3]).toMatchObject({ messageId: 'om_other' });
  });

  it('an undeliverable link or a ready login arms no continuation', async () => {
    meegoAuthorizationContinuation.dispose();
    vi.spyOn(larkClient, 'sendUserMessage').mockRejectedValue(new Error('230013 user not in scope'));
    vi.spyOn(larkClient, 'sendEphemeralCard').mockRejectedValue(new Error('18053 topic group'));
    const undeliverable = await (await ask()).json() as Record<string, unknown>;
    expect(undeliverable).toMatchObject({ status: 'undeliverable' });
    expect(undeliverable.message).not.toContain(t('provider_auth.meego_auto_continue'));
    vi.mocked(meegoAuth.requestMeegoLogin).mockResolvedValue({ state: 'ready' });
    expect(await (await ask()).json()).toMatchObject({ status: 'ready' });
    expect(meegoAuthorizationContinuation.loginCompleted('ou_sender', undefined)).toBe(0);
  });

  it('DM fails: a card only the sender can see, in this chat; the link is never a group message', async () => {
    vi.spyOn(larkClient, 'sendUserMessage').mockRejectedValue(new Error('230013 user not in scope'));
    const card = vi.spyOn(larkClient, 'sendEphemeralCard').mockResolvedValue('om_card' as any);
    const body = await (await ask()).json() as Record<string, unknown>;
    expect(body).toMatchObject({ ok: true, status: 'delivered', delivery: 'ephemeral' });
    expect(card).toHaveBeenCalledTimes(1);
    expect(card.mock.calls[0].slice(0, 3)).toEqual(['cli_test', 'oc_test', 'ou_sender']);
    expect(String(card.mock.calls[0][3])).toContain(MEEGO_URL);
    expect(replies.join('')).not.toContain(MEEGO_URL);
  });

  it('DM and private card both fail: undeliverable, the group hears where to get it, never the link', async () => {
    vi.spyOn(larkClient, 'sendUserMessage').mockRejectedValue(new Error('230013 user not in scope'));
    vi.spyOn(larkClient, 'sendEphemeralCard').mockRejectedValue(new Error('18053 topic group'));
    const body = await (await ask()).json() as Record<string, unknown>;
    expect(body).toMatchObject({ ok: true, status: 'undeliverable', delivery: 'dm_failed' });
    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain('/login meego');
    expect(replies[0]).not.toContain(MEEGO_URL);
    // Retries in the same burst do not repeat the notice.
    await ask();
    expect(replies).toHaveLength(1);
  });

  it('even the notice failing is an answer the wrapper can act on, not an error', async () => {
    vi.spyOn(larkClient, 'sendUserMessage').mockRejectedValue(new Error('230013'));
    vi.spyOn(larkClient, 'sendEphemeralCard').mockRejectedValue(new Error('18053'));
    vi.mocked(larkClient.replyMessage).mockRejectedValue(new Error('network'));
    const response = await ask();
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: 'undeliverable' });
  });

  it('1:1 chat: the link is posted right there, to the person', async () => {
    session.chatType = 'p2p';
    const dm = vi.spyOn(larkClient, 'sendUserMessage');
    const body = await (await ask()).json() as Record<string, unknown>;
    expect(body).toMatchObject({ status: 'delivered', delivery: 'inline' });
    expect(replies[0]).toContain(MEEGO_URL);
    expect(dm).not.toHaveBeenCalled();
    expect(JSON.stringify(body)).not.toContain(MEEGO_URL);
  });

  it('already logged in: ready, nothing sent', async () => {
    vi.mocked(meegoAuth.requestMeegoLogin).mockResolvedValue({ state: 'ready' });
    const dm = vi.spyOn(larkClient, 'sendUserMessage');
    expect(await (await ask()).json()).toMatchObject({ ok: true, status: 'ready' });
    expect(dm).not.toHaveBeenCalled();
    expect(replies).toEqual([]);
  });

  it('refuses a delegated turn: that person is not here to approve anything', async () => {
    rememberLarkToolDelegation(config.session.dataDir, 'auth-session', 'om_turn', {
      credentialOpenId: 'ou_source_human', targetOpenId: 'ou_target_human',
      tools: ['bytedcli'], dispatchRoot: 'om_dispatch_root',
    });
    const response = await ask();
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, status: 'refused', error: 'delegated_turn' });
    expect(meegoAuth.requestMeegoLogin).not.toHaveBeenCalled();
  });

  it('refuses when the bot does not run bytedcli as the person', async () => {
    vi.mocked(botRegistry.getBot).mockReturnValue({ config: {
      larkAppId: 'cli_test', larkAppSecret: 'test-secret',
      triggerUserAuth: { enabled: true, tools: ['lark-cli'] },
    } } as any);
    const response = await ask();
    expect(response.status).toBe(409);
    expect(meegoAuth.requestMeegoLogin).not.toHaveBeenCalled();
  });

  it('platform-supplied ByteCloud identity: no ByteCloud login is started here', async () => {
    vi.mocked(botRegistry.getBot).mockReturnValue({ config: {
      larkAppId: 'cli_test', larkAppSecret: 'test-secret',
      triggerUserAuth: { enabled: true, tools: ['bytedcli'], credentialSource: 'platform' },
    } } as any);
    const dm = vi.spyOn(larkClient, 'sendUserMessage');
    const response = await ask({ provider: 'bytedcli' });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, status: 'refused', error: 'platform_credentials' });
    expect(dm).not.toHaveBeenCalled();
    expect(replies).toEqual([]);
  });

  describe('on a host bound to the platform', () => {
    const PAGE = 'https://platform.example.test/credentials';
    const DEVICE = 'https://cloud.example/device?code=B1';
    const botWith = (credentialSource?: string) => vi.mocked(botRegistry.getBot).mockReturnValue({ config: {
      larkAppId: 'cli_test', larkAppSecret: 'test-secret',
      triggerUserAuth: { enabled: true, tools: ['bytedcli'], ...(credentialSource ? { credentialSource } : {}) },
    } } as any);
    const publish = (reason: string) => vi.spyOn(cliIdentity, 'recallProvenIdentityContent')
      .mockReturnValue(`BOTMUX_IDENTITY_MODE='denied'\n[reason=${reason}]`);
    // The attended request starts a login (startBytedcliLogin); refusals that
    // only want a link go through beginBytedcliLogin. Neither may run here.
    let device: ReturnType<typeof vi.spyOn>;
    let deviceLink: ReturnType<typeof vi.spyOn>;
    const expectNoDeviceLogin = () => {
      expect(device).not.toHaveBeenCalled();
      expect(deviceLink).not.toHaveBeenCalled();
    };
    const grantUnavailable = { ok: false, reason: 'unavailable', status: 503, error: 'store_unavailable' } as const;
    const requestGrant = vi.fn<(request: CredentialGrantRequest) => Promise<CredentialGrantResult>>();
    function cloudJwt(expiresAt: number) {
      const payload = Buffer.from(JSON.stringify({ exp: Math.floor(expiresAt / 1000) })).toString('base64url');
      return `test.${payload}.signature`;
    }
    function byteCloudGrant(jwt: string): CredentialGrantResult {
      return {
        ok: true,
        value: {
          tool: 'bytedcli', unionId: 'on_sender', expiresAt: Date.now() + 3_600_000,
          variables: { BYTEDCLI_USER_CLOUD_JWT: jwt },
        },
      };
    }
    const currentByteCloud = () => cliIdentity.recallProvenIdentityContent(config.session.dataDir, 'auth-session', 'om_turn', 'bytedcli');
    async function publishExpiringByteCloud() {
      vi.useFakeTimers({ toFake: ['Date'] });
      botWith('platform');
      const expiresAt = Date.now() + 60_000;
      const jwt = cloudJwt(expiresAt);
      requestGrant.mockResolvedValueOnce(byteCloudGrant(jwt));
      onTestFinished(() => cliIdentity.forgetProvenIdentityContent(config.session.dataDir, 'auth-session'));
      await turnCliIdentity.publishTurnCliIdentity({
        botConfig: botRegistry.getBot('cli_test').config,
        sessionDataDir: config.session.dataDir, sessionId: 'auth-session', turnId: 'om_turn',
        senderOpenId: 'ou_sender', storageModel: 'proven',
      });
      expect(currentByteCloud()).toContain(`BYTEDCLI_USER_CLOUD_JWT='${jwt}'`);
      requestGrant.mockClear();
      vi.setSystemTime(expiresAt + 1000);
      return jwt;
    }
    let platformRequest: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      __resetPlatformAuthorizationRequestForTest();
      // These tests model a bound daemon with a proven worker. IPC behavior
      // is independent of whether the machine running the tests supports it.
      session.reportedIdentityModel.model = 'proven';
      vi.spyOn(workerPool, 'identityStorageModelForDaemonSession').mockReturnValue('proven');
      requestGrant.mockReset().mockResolvedValue(grantUnavailable);
      __setPlatformCredentialDepsForTest({
        readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'm-1' }) as any,
        resolveUnionId: async () => 'on_sender',
        requestGrant,
      });
      platformRequest = vi.spyOn(credentialRequestClient, 'requestCredentialAuthorization')
        .mockResolvedValue({ ok: true, status: 'sent', requestId: 'cr_1', deduped: false });
      device = vi.spyOn(bytedcliAuth, 'startBytedcliLogin')
        .mockResolvedValue({ state: 'challenge', challenge: { authUrl: DEVICE, completeToken: 'tok-b' } });
      deviceLink = vi.spyOn(bytedcliAuth, 'beginBytedcliLogin').mockResolvedValue({ authUrl: DEVICE, completeToken: 'tok-b' });
      vi.spyOn(bytedcliAuth, 'describeBytedcliAuth').mockResolvedValue({ state: 'needs-login' });
    });
    afterEach(() => __setPlatformCredentialDepsForTest(null));

    it.each([undefined, 'platform'])('credentialSource %s: direct Bot sends the request-bound card in place without exposing its URL to the agent', async source => {
      botWith(source);
      publish('platform_not_authorized');
      const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
      const ephemeral = vi.spyOn(larkClient, 'sendEphemeralCard').mockResolvedValue('om_private');
      const body = await (await ask({ provider: 'bytedcli' })).json();
      expect(body).toMatchObject({ ok: true, status: 'delivered', delivery: 'ephemeral' });
      expect(JSON.stringify(body)).not.toMatch(/https?:/);
      expect(platformRequest).toHaveBeenCalledTimes(1);
      expect(platformRequest.mock.calls[0][0]).toEqual({ unionId: 'on_sender', appId: 'cli_test', tools: ['bytedcli'], sessionId: 'auth-session', turnId: 'om_turn', skipDm: true,
        replyAnchor: { replyToMessageId: 'om_turn', rootMessageId: 'om_root', replyInThread: true } });
      expect(dm).not.toHaveBeenCalled();
      expect(ephemeral).toHaveBeenCalledOnce();
      expect(ephemeral.mock.calls[0]![3]).toContain('https://platform.example.test/credentials?request=cr_1');
      expectNoDeviceLogin();
      expect(replies).toHaveLength(0);
      // Burst of retries: the same in-place card and platform request are reused.
      expect(await (await ask({ provider: 'bytedcli' })).json()).toMatchObject({ status: 'delivered', delivery: 'ephemeral' });
      expect(platformRequest).toHaveBeenCalledTimes(1);
      expect(dm).not.toHaveBeenCalled();
      expect(ephemeral).toHaveBeenCalledOnce();
      expect(replies).toHaveLength(0);
    });

    it('starts local ByteCloud login when only Feishu uses the platform', async () => {
      vi.mocked(botRegistry.getBot).mockReturnValue({ config: {
        larkAppId: 'cli_test', larkAppSecret: 'test-secret',
        triggerUserAuth: {
          enabled: true, tools: ['bytedcli', 'lark-cli'], capabilities: ['bytecloud', 'lark-user'],
          credentialSource: { 'lark-user': 'platform', bytecloud: 'local' },
        },
      } } as any);
      const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
      const body = await (await ask({ provider: 'bytedcli' })).json();
      expect(body).toMatchObject({ ok: true, status: 'delivered', delivery: 'dm' });
      expect(JSON.stringify(body)).not.toContain(DEVICE);
      expect(platformRequest).not.toHaveBeenCalled();
      expect(device).toHaveBeenCalledWith('ou_sender');
      expect(dm.mock.calls[0]?.[2]).toContain(DEVICE);
    });

    it('requests only a ByteCloud card when Feishu uses local credentials', async () => {
      vi.mocked(botRegistry.getBot).mockReturnValue({ config: {
        larkAppId: 'cli_test', larkAppSecret: 'test-secret',
        triggerUserAuth: {
          enabled: true, tools: ['bytedcli', 'lark-cli'], capabilities: ['bytecloud', 'lark-user'],
          credentialSource: { 'lark-user': 'local', bytecloud: 'platform' },
        },
      } } as any);
      const ephemeral = vi.spyOn(larkClient, 'sendEphemeralCard').mockResolvedValue('om_private');
      expect(await (await ask({ provider: 'bytedcli' })).json()).toMatchObject({ ok: true, delivery: 'ephemeral' });
      expect(platformRequest).toHaveBeenCalledExactlyOnceWith({ unionId: 'on_sender', appId: 'cli_test', tools: ['bytedcli'], sessionId: 'auth-session', turnId: 'om_turn', skipDm: true,
        replyAnchor: { replyToMessageId: 'om_turn', rootMessageId: 'om_root', replyInThread: true } });
      expect(ephemeral).toHaveBeenCalledOnce();
      expectNoDeviceLogin();
    });

    it.each([
      { name: 'ByteCloud switches to platform', lark: 'platform', bytecloud: 'platform', refused: true },
      { name: 'only Feishu switches to local', lark: 'local', bytecloud: 'local', refused: false },
    ] as const)('rechecks the local ByteCloud route after status awaits when $name', async ({ lark, bytecloud, refused }) => {
      const policy: TriggerUserAuthConfig = {
        enabled: true, tools: ['lark-cli', 'bytedcli'], capabilities: ['lark-user', 'bytecloud'],
        credentialSource: { 'lark-user': 'platform', bytecloud: 'local' },
      };
      vi.mocked(botRegistry.getBot).mockReturnValue({ config: {
        larkAppId: 'cli_test', larkAppSecret: 'test-secret', triggerUserAuth: policy,
      } } as any);
      vi.spyOn(bytedcliAuth, 'pendingBytedcliChallenge').mockReturnValue(null);
      let finishStatus!: () => void;
      const statusReading = new Promise<void>(observed => {
        vi.mocked(bytedcliAuth.describeBytedcliAuth).mockImplementationOnce(() => new Promise(resolve => {
          finishStatus = () => resolve({ state: 'needs-login' });
          observed();
        }));
      });
      const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
      const pending = ask({ provider: 'bytedcli' });
      await statusReading;
      policy.credentialSource = { 'lark-user': lark, bytecloud };
      finishStatus();
      const response = await pending;
      expect(platformRequest).not.toHaveBeenCalled();
      if (refused) {
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ ok: false, status: 'refused', error: 'auth_policy_changed' });
        expect(device).not.toHaveBeenCalled();
        expect(dm).not.toHaveBeenCalled();
      } else {
        expect(await response.json()).toMatchObject({ ok: true, status: 'delivered', delivery: 'dm' });
        expect(device).toHaveBeenCalledExactlyOnceWith('ou_sender');
        expect(dm.mock.calls[0]?.[2]).toContain(DEVICE);
      }
    });

    it('auto: a login asked for by someone this turn already acts as is answered ready, and the platform is not asked', async () => {
      botWith();
      vi.spyOn(workerPool, 'identityStorageModelForDaemonSession').mockReturnValue('proven');
      vi.spyOn(cliIdentity, 'recallProvenIdentityContent').mockReturnValue("BOTMUX_IDENTITY_MODE='user'\n");
      const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
      const body = await (await ask({ provider: 'bytedcli' })).json();
      expect(body).toMatchObject({ ok: true, status: 'ready' });
      expect(dm).not.toHaveBeenCalled();
      expect(platformRequest).not.toHaveBeenCalled();
      expectNoDeviceLogin();
    });

    it('replaces the expired platform ByteCloud JWT in the same turn before reporting ready', async () => {
      const expired = await publishExpiringByteCloud();
      const fresh = cloudJwt(Date.now() + 3_600_000);
      requestGrant.mockResolvedValue(byteCloudGrant(fresh));
      const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');

      const response = await ask({ provider: 'bytedcli' });
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toMatchObject({ ok: true, provider: 'bytedcli', status: 'ready' });
      expect(JSON.stringify(body)).not.toContain(fresh);
      expect(requestGrant).toHaveBeenCalledTimes(1);
      expect(requestGrant.mock.calls[0][0]).toMatchObject({
        tool: 'bytedcli', unionId: 'on_sender', appId: 'cli_test', sessionId: 'auth-session', turnId: 'om_turn',
      });
      expect(currentByteCloud()).toContain(`BYTEDCLI_USER_CLOUD_JWT='${fresh}'`);
      expect(currentByteCloud()).not.toContain(expired);
      expect(platformRequest).not.toHaveBeenCalled();
      expect(dm).not.toHaveBeenCalled();
      expectNoDeviceLogin();
    });

    it.each(['same expired JWT', 'platform unavailable'])(
      '%s keeps the expired JWT and reports unavailable without asking the user to log in again', async outcome => {
        const expired = await publishExpiringByteCloud();
        const before = currentByteCloud();
        if (outcome === 'same expired JWT') requestGrant.mockResolvedValue(byteCloudGrant(expired));
        const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');

        const response = await ask({ provider: 'bytedcli' });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          ok: true, provider: 'bytedcli', status: 'unavailable',
          message: t('provider_auth.ready_bytedcli_unavailable', undefined, 'zh'),
        });
        expect(requestGrant).toHaveBeenCalledTimes(1);
        expect(currentByteCloud()).toBe(before);
        expect(platformRequest).not.toHaveBeenCalled();
        expect(dm).not.toHaveBeenCalled();
        expectNoDeviceLogin();
      },
    );

    it('discards a renewed platform ByteCloud JWT when a different turn becomes current', async () => {
      await publishExpiringByteCloud();
      const before = currentByteCloud();
      const fresh = cloudJwt(Date.now() + 3_600_000);
      requestGrant.mockImplementationOnce(async () => {
        session.managedTurnOrigin = { capability: 'bc'.repeat(32), turnId: 'om_new', callerOpenId: 'ou_other' };
        return byteCloudGrant(fresh);
      });

      const response = await ask({ provider: 'bytedcli' });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ ok: true, provider: 'bytedcli', status: 'unavailable' });
      expect(requestGrant).toHaveBeenCalledTimes(1);
      expect(currentByteCloud()).toBe(before);
      expect(cliIdentity.recallProvenIdentityContent(config.session.dataDir, 'auth-session', 'om_new', 'bytedcli'))
        .toBeUndefined();
      expect(platformRequest).not.toHaveBeenCalled();
      expectNoDeviceLogin();
    });

    it('keeps a renewed platform ByteCloud JWT when only the origin capability rotates during renewal', async () => {
      const expired = await publishExpiringByteCloud();
      seedProviderRuntimeRoot();
      const fresh = cloudJwt(Date.now() + 3_600_000);
      requestGrant.mockImplementationOnce(async () => {
        // The worker republishes the same turn with a new capability token.
        session.managedTurnOrigin = { ...session.managedTurnOrigin!, capability: 'cb'.repeat(32) };
        return byteCloudGrant(fresh);
      });

      const response = await ask({ provider: 'bytedcli' });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ ok: true, provider: 'bytedcli', status: 'ready' });
      expect(currentByteCloud()).toContain(`BYTEDCLI_USER_CLOUD_JWT='${fresh}'`);
      expect(currentByteCloud()).not.toContain(expired);
      expect(platformRequest).not.toHaveBeenCalled();
    });

    it('does not keep a renewed platform JWT when the runtime rebinds during renewal', async () => {
      await publishExpiringByteCloud();
      seedProviderRuntimeRoot();
      const replacement = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
      onTestFinished(() => replacement.kill());
      await new Promise<void>(resolve => replacement.once('spawn', resolve));
      const replacementStart = readAttestedProcessStartIdentity(replacement.pid!);
      const fresh = cloudJwt(Date.now() + 3_600_000);
      requestGrant.mockImplementationOnce(async () => {
        session.localProcessAttestation = {
          ...session.localProcessAttestation,
          cliPid: replacement.pid,
          cliProcStart: replacementStart,
        };
        session.managedTurnOrigin = { ...session.managedTurnOrigin!, capability: 'cb'.repeat(32) };
        return byteCloudGrant(fresh);
      });

      const response = await ask({ provider: 'bytedcli' });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ ok: true, provider: 'bytedcli', status: 'unavailable' });
      expect(currentByteCloud()).not.toContain(fresh);
      expect(platformRequest).not.toHaveBeenCalled();
    });

    it('does not keep a renewed platform JWT after the attested runtime root exits', async () => {
      await publishExpiringByteCloud();
      const runtime = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
      onTestFinished(() => runtime.kill());
      await new Promise<void>(resolve => runtime.once('spawn', resolve));
      seedProviderRuntimeRoot(runtime.pid);
      const fresh = cloudJwt(Date.now() + 3_600_000);
      let started!: () => void;
      const starting = new Promise<void>(resolve => { started = resolve; });
      let finish!: () => void;
      const held = new Promise<void>(resolve => { finish = resolve; });
      requestGrant.mockImplementationOnce(async () => {
        started();
        await held;
        return byteCloudGrant(fresh);
      });
      const pending = ask({ provider: 'bytedcli' });
      await starting;
      const exited = new Promise<void>(resolve => runtime.once('exit', resolve));
      runtime.kill();
      await exited;
      // The cached PID:starttime is unchanged; only a live procfs recheck can
      // distinguish this dead runtime from a benign same-runtime rotation.
      session.managedTurnOrigin = { ...session.managedTurnOrigin!, capability: 'cb'.repeat(32) };
      finish();

      const response = await pending;
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ ok: true, provider: 'bytedcli', status: 'unavailable' });
      expect(currentByteCloud()).not.toContain(fresh);
      expect(platformRequest).not.toHaveBeenCalled();
    });

    it('uses the existing platform authorization flow when renewal reports authorization is required', async () => {
      await publishExpiringByteCloud();
      requestGrant.mockResolvedValue({ ok: false, reason: 'not_authorized', error: 'credential_reauth_required' });
      vi.spyOn(larkClient, 'sendEphemeralCard').mockResolvedValue('om_private');

      const response = await ask({ provider: 'bytedcli' });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ ok: true, provider: 'bytedcli', status: 'delivered', delivery: 'ephemeral' });
      expect(requestGrant).toHaveBeenCalledTimes(1);
      expect(platformRequest).toHaveBeenCalledTimes(1);
      expectNoDeviceLogin();
    });

    it('retries once past the refusal cooldown when the platform reports ready', async () => {
      const expired = await publishExpiringByteCloud();
      const fresh = cloudJwt(Date.now() + 3_600_000);
      requestGrant
        .mockResolvedValueOnce({ ok: false, reason: 'not_authorized', error: 'credential_reauth_required' })
        .mockResolvedValueOnce(byteCloudGrant(fresh));
      platformRequest.mockResolvedValue({ ok: true, status: 'ready' });

      const response = await ask({ provider: 'bytedcli' });
      expect(await response.json()).toMatchObject({ ok: true, provider: 'bytedcli', status: 'ready' });
      expect(requestGrant).toHaveBeenCalledTimes(2);
      expect(platformRequest).toHaveBeenCalledTimes(1);
      expect(currentByteCloud()).toContain(fresh);
      expect(currentByteCloud()).not.toContain(expired);
      expectNoDeviceLogin();
    });

    it('starts one forced renewal after a joined older attempt returns a stale refusal', async () => {
      await publishExpiringByteCloud();
      let refuse!: (result: CredentialGrantResult) => void;
      requestGrant.mockImplementationOnce(() => new Promise<CredentialGrantResult>(resolve => { refuse = resolve; }));
      const args = {
        sessionDataDir: config.session.dataDir, sessionId: 'auth-session', turnId: 'om_turn', speakerOpenId: 'ou_sender',
        currentPolicy: () => botRegistry.getBot('cli_test').config.triggerUserAuth,
        executionStillCurrent: () => true, waitMs: 10_000,
      };
      const unforced = turnCliIdentity.refreshExpiredPlatformBytedcli(args);
      await vi.waitFor(() => expect(requestGrant).toHaveBeenCalledTimes(1));
      const forced = turnCliIdentity.refreshExpiredPlatformBytedcli({ ...args, force: true });
      const fresh = cloudJwt(Date.now() + 3_600_000);
      requestGrant.mockResolvedValueOnce(byteCloudGrant(fresh));
      refuse({ ok: false, reason: 'not_authorized', error: 'stale refusal' });

      expect(await unforced).toBe('not_authorized');
      expect(await forced).toBe('ready');
      expect(requestGrant).toHaveBeenCalledTimes(2);
      expect(currentByteCloud()).toContain(fresh);
    });

    it('shares a failed forced attempt instead of forcing again in series', async () => {
      await publishExpiringByteCloud();
      let refuse!: (result: CredentialGrantResult) => void;
      requestGrant.mockImplementationOnce(() => new Promise<CredentialGrantResult>(resolve => { refuse = resolve; }));
      const args = {
        sessionDataDir: config.session.dataDir, sessionId: 'auth-session', turnId: 'om_turn', speakerOpenId: 'ou_sender',
        currentPolicy: () => botRegistry.getBot('cli_test').config.triggerUserAuth,
        executionStillCurrent: () => true, waitMs: 10_000, force: true,
      };
      const first = turnCliIdentity.refreshExpiredPlatformBytedcli(args);
      await vi.waitFor(() => expect(requestGrant).toHaveBeenCalledTimes(1));
      const second = turnCliIdentity.refreshExpiredPlatformBytedcli(args);
      refuse({ ok: false, reason: 'not_authorized', error: 'still unauthorized' });

      expect(await first).toBe('not_authorized');
      expect(await second).toBe('not_authorized');
      expect(requestGrant).toHaveBeenCalledTimes(1);
    });

    it('starts the post-authorization grant with a fresh budget after the first budget is exhausted', async () => {
      await publishExpiringByteCloud();
      requestGrant.mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + GRANT_WAIT_CAP_MS);
        return { ok: false, reason: 'not_authorized', error: 'credential_reauth_required' };
      });
      platformRequest.mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + 15_000);
        return { ok: true, status: 'ready' };
      });
      const fresh = cloudJwt(Date.now() + 3_600_000);
      requestGrant.mockResolvedValue(byteCloudGrant(fresh));

      const response = await ask({ provider: 'bytedcli' });
      expect(await response.json()).toMatchObject({ ok: true, provider: 'bytedcli', status: 'ready' });
      expect(requestGrant).toHaveBeenCalledTimes(2);
      expect(currentByteCloud()).toContain(fresh);
      expectNoDeviceLogin();
    });

    it('the platform says nothing is missing: the turn re-asks for the grant at once and the agent is told to retry', async () => {
      botWith();
      publish('platform_consent_missing');
      platformRequest.mockResolvedValue({ ok: true, status: 'ready' });
      const retry = vi.spyOn(turnCliIdentity, 'retryTransientTurnIdentity').mockResolvedValue();
      const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
      const body = await (await ask({ provider: 'bytedcli' })).json();
      expect(body).toMatchObject({ ok: true, status: 'ready' });
      expect(JSON.stringify(body)).not.toMatch(/https?:/);
      expect(retry).toHaveBeenCalledTimes(1);
      expect(retry.mock.calls[0][0]).toMatchObject({ sessionId: 'auth-session', turnId: 'om_turn', tool: 'bytedcli', force: true });
      expect(dm).not.toHaveBeenCalled();
    });

    it('the platform cannot deliver the card: the conversation gets the platform page to open, the agent no link and no raw detail', async () => {
      botWith();
      publish('platform_not_authorized');
      platformRequest.mockResolvedValue({ ok: true, status: 'undeliverable', detail: 'feishu code=230013 msg=user not in scope' });
      const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
      const body = await (await ask({ provider: 'bytedcli' })).json() as { message: string };
      expect(body).toMatchObject({ ok: true, status: 'undeliverable' });
      expect(JSON.stringify(body)).not.toMatch(/https?:|230013/);
      expect(dm).not.toHaveBeenCalled();
      expect(replies).toEqual([t('auth_link.platform_undeliverable', { url: PAGE }, 'zh')]);
      expect(replies[0]).not.toContain('230013');
    });

    it('five quick retries after an undeliverable card cause one platform call and one conversation line', async () => {
      botWith();
      publish('platform_not_authorized');
      platformRequest.mockResolvedValue({ ok: true, status: 'undeliverable', detail: 'feishu code=230013' });
      for (let i = 0; i < 5; i++) {
        expect(await (await ask({ provider: 'bytedcli' })).json()).toMatchObject({ ok: true, status: 'undeliverable' });
      }
      expect(platformRequest).toHaveBeenCalledTimes(1);
      expect(replies).toEqual([t('auth_link.platform_undeliverable', { url: PAGE }, 'zh')]);
    });

    it('the daily cap is reached: the conversation is told to use an earlier card or the platform page', async () => {
      botWith();
      publish('platform_not_authorized');
      platformRequest.mockResolvedValue({ ok: false, reason: 'request_cap' });
      const body = await (await ask({ provider: 'bytedcli' })).json();
      expect(body).toMatchObject({ ok: true, status: 'unavailable' });
      expect(replies).toEqual([t('auth_link.platform_request_cap', { url: PAGE }, 'zh')]);
    });

    it.each([
      [{ ok: false, reason: 'failed', detail: 'http 503 store_unavailable' }],
      [{ ok: false, reason: 'failed', detail: 'ECONNREFUSED' }],
    ])('the platform did not take the request (%j): unavailable, no local fallback', async answer => {
      botWith();
      publish('platform_not_authorized');
      platformRequest.mockResolvedValue(answer as any);
      const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
      const body = await (await ask({ provider: 'bytedcli' })).json();
      expect(body).toMatchObject({ ok: true, status: 'unavailable' });
      expect(dm).not.toHaveBeenCalled();
      expectNoDeviceLogin();
    });

    it('a platform without the endpoint (404): ByteCloud DMs its credentials page without requesting Meego', async () => {
      botWith();
      publish('platform_not_authorized');
      platformRequest.mockResolvedValue({ ok: false, reason: 'not_deployed' });
      const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
      const body = await (await ask({ provider: 'bytedcli' })).json();
      expect(body).toMatchObject({ ok: true, status: 'delivered', delivery: 'dm' });
      expect(JSON.stringify(body)).not.toMatch(/https?:/);
      expect(dm).toHaveBeenCalledTimes(1);
      expect(dm.mock.calls[0][2]).toContain(PAGE);
      expect(dm.mock.calls[0][2]).not.toContain(MEEGO_URL);
      expect(meegoAuth.requestMeegoLogin).not.toHaveBeenCalled();
      expectNoDeviceLogin();
      expect(await (await ask({ provider: 'bytedcli' })).json()).toMatchObject({ status: 'pending' });
      expect(dm).toHaveBeenCalledTimes(1);
    });

    it('a platform without the endpoint (404): the DM fails, so the page goes in a card only the person sees', async () => {
      botWith();
      publish('platform_not_authorized');
      platformRequest.mockResolvedValue({ ok: false, reason: 'not_deployed' });
      vi.spyOn(larkClient, 'sendUserMessage').mockRejectedValue(new Error('230013'));
      const ephemeral = vi.spyOn(larkClient, 'sendEphemeralCard').mockResolvedValue('om_private');
      const body = await (await ask({ provider: 'bytedcli' })).json();
      expect(body).toMatchObject({ ok: true, status: 'delivered', delivery: 'ephemeral' });
      expect(JSON.stringify(body)).not.toMatch(/https?:/);
      expect(ephemeral).toHaveBeenCalledOnce();
      expect(ephemeral.mock.calls[0].slice(0,4)).toEqual(['cli_test', 'oc_test', 'ou_sender', expect.stringContaining(PAGE)]);
    });

    it.each([undefined, 'platform'])('credentialSource %s: an old platform that will not issue for the person is final: refused, no device login, no request', async source => {
      botWith(source);
      vi.spyOn(workerPool, 'identityStorageModelForDaemonSession').mockReturnValue('proven');
      publish('platform_not_teammate');
      const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
      const response = await ask({ provider: 'bytedcli' });
      expect(response.status).toBe(409);
      const body = await response.json() as { message: string };
      expect(body).toMatchObject({ ok: false, status: 'refused', error: 'platform_denied' });
      expect(JSON.stringify(body)).not.toMatch(/https?:/);
      expect(dm).not.toHaveBeenCalled();
      expectNoDeviceLogin();
      expect(platformRequest).not.toHaveBeenCalled();
    });

    it('source local ignores the platform and keeps the device login', async () => {
      botWith('local');
      const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
      await ask({ provider: 'bytedcli' });
      expect(dm.mock.calls[0][2]).toContain(DEVICE);
      expect(dm.mock.calls[0][2]).not.toContain(PAGE);
      expect(platformRequest).not.toHaveBeenCalled();
    });

    it('lark-cli asks the platform the same way', async () => {
      vi.mocked(botRegistry.getBot).mockReturnValue({ config: {
        larkAppId: 'cli_test', larkAppSecret: 'test-secret', triggerUserAuth: { enabled: true, tools: ['lark-cli'], capabilities: ['lark-user'] },
      } } as any);
      const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
      const ephemeral = vi.spyOn(larkClient, 'sendEphemeralCard').mockResolvedValue('om_private');
      const body = await (await ask({ provider: 'lark-cli' })).json();
      expect(body).toMatchObject({ ok: true, status: 'delivered', delivery: 'ephemeral' });
      expect(JSON.stringify(body)).not.toMatch(/https?:/);
      expect(platformRequest.mock.calls[0][0]).toMatchObject({ tools: ['lark-cli'], skipDm: true });
      expect(dm).not.toHaveBeenCalled();
      expect(ephemeral).toHaveBeenCalledOnce();
    });

    it('one card covers both tools: a lark-cli refusal right after a ByteCloud one asks nothing more', async () => {
      vi.mocked(botRegistry.getBot).mockReturnValue({ config: {
        larkAppId: 'cli_test', larkAppSecret: 'test-secret', triggerUserAuth: { enabled: true, capabilities: ['lark-user', 'bytecloud'] },
      } } as any);
      publish('platform_not_authorized');
      vi.spyOn(larkClient, 'sendEphemeralCard').mockResolvedValue('om_private');
      expect(await (await ask({ provider: 'bytedcli' })).json()).toMatchObject({ status: 'delivered', delivery: 'ephemeral' });
      expect(await (await ask({ provider: 'lark-cli' })).json()).toMatchObject({ status: 'delivered', delivery: 'ephemeral' });
      expect(platformRequest).toHaveBeenCalledTimes(1);
      expect(platformRequest.mock.calls[0][0]).toMatchObject({ tools: ['lark-cli', 'bytedcli'] });
    });

    it('Meego on a bound host is still delivered by botmux, with no platform link in the message', async () => {
      botWith();
      publish('platform_not_authorized');
      const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
      const body = await (await ask({ provider: 'meego' })).json();
      expect(body).toMatchObject({ ok: true, status: 'delivered', delivery: 'dm' });
      expect(dm.mock.calls[0][2]).toContain(MEEGO_URL);
      expect(dm.mock.calls[0][2]).not.toContain(PAGE);
      expect(platformRequest).not.toHaveBeenCalled();
    });
  });

  // bytedcli 0.186+ answers `--begin` with a login it already holds instead of
  // a link. The wrapper's request used to come back "cannot start ByteCloud
  // authorization" for a person who was in fact authorized.
  it('a ByteCloud login that starting finds already in place is ready: no DM, no link, no "cannot start"', async () => {
    vi.spyOn(bytedcliAuth, 'describeBytedcliAuth').mockResolvedValue({ state: 'unknown' });
    const start = vi.spyOn(bytedcliAuth, 'startBytedcliLogin').mockResolvedValue({ state: 'authorized' });
    vi.spyOn(cliIdentity, 'recallProvenIdentityContent').mockReturnValue(undefined);
    const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
    const body = await (await ask({ provider: 'bytedcli' })).json() as { message: string };
    expect(start).toHaveBeenCalledWith('ou_sender');
    expect(body).toMatchObject({ ok: true, provider: 'bytedcli', status: 'ready' });
    expect(body.message).not.toContain('暂时无法发起');
    expect(dm).not.toHaveBeenCalled();
    expect(replies).toEqual([]);
  });

  // The same through the real provider module and a stand-in bytedcli. Status
  // first says logged out; `--begin` then finishes bytedcli's own pending
  // challenge and answers with that login instead of a link, as 0.186+ does.
  it('a stand-in bytedcli that finishes its pending login on --begin: ready, not "cannot start"', async () => {
    const tools = mkdtempSync(join(tmpdir(), 'botmux-fake-bytedcli-'));
    writeFileSync(join(tools, 'bytedcli'), `#!/bin/sh
case "$2" in
  login) : > "$HOME/completed"
    printf '%s\\n' '{"status":"success","data":{"site":"cn","status":"ready","login_status":"success","already_completed":true},"error":null}' ;;
  status) if [ -e "$HOME/completed" ]; then a=true; else a=false; fi
    printf '%s\\n' '{"status":"success","data":{"authenticated":'"$a"',"auth_as":"user","bytecloud_auth":{"site":"cn","status":"ready"}},"error":null}' ;;
esac
`);
    chmodSync(join(tools, 'bytedcli'), 0o755);
    vi.mocked(bytedcliAuth.startBytedcliLogin).mockRestore();
    vi.stubEnv('PATH', [tools, '/usr/bin', '/bin'].join(delimiter));
    onTestFinished(() => {
      vi.unstubAllEnvs();
      rmSync(tools, { recursive: true, force: true });
      rmSync(bytedcliAuth.bytedcliHomeFor('ou_sender'), { recursive: true, force: true });
    });
    vi.spyOn(cliIdentity, 'recallProvenIdentityContent').mockReturnValue(undefined);
    const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
    const body = await (await ask({ provider: 'bytedcli' })).json() as { message: string };
    expect(body).toMatchObject({ ok: true, provider: 'bytedcli', status: 'ready' });
    expect(body.message).toBe(t('provider_auth.ready_bytedcli', undefined, 'zh'));
    expect(dm).not.toHaveBeenCalled();
    expect(replies).toEqual([]);
  });

  it('adopts a recovered local ByteCloud login when the turn started with [reason=provider_unavailable]', async () => {
    session.reportedIdentityModel.model = 'proven';
    cliIdentity.writeSessionIdentity(config.session.dataDir, 'auth-session', {
      tool: 'bytedcli', mode: 'denied', turnId: 'om_turn', openId: 'ou_sender',
      message: 'botmux: bytedcli 授权服务暂时不可用。\n[reason=provider_unavailable]',
    }, 'proven');
    onTestFinished(() => cliIdentity.forgetProvenIdentityContent(config.session.dataDir, 'auth-session'));
    vi.spyOn(bytedcliAuth, 'describeBytedcliAuth').mockResolvedValue({ state: 'authorized' });
    vi.spyOn(bytedcliAuth, 'mintBytedcliJwts').mockResolvedValue({ cloudJwt: 'recovered-cloud-jwt' });
    const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
    const response = await ask({ provider: 'bytedcli' });
    expect(response.status).toBe(200);
    const body = await response.json() as { message: string };
    expect(body).toMatchObject({
      ok: true, provider: 'bytedcli', status: 'ready',
      message: t('provider_auth.ready_bytedcli_now', undefined, 'zh'),
    });
    expect(cliIdentity.recallProvenIdentityContent(config.session.dataDir, 'auth-session', 'om_turn', 'bytedcli'))
      .toContain("BYTEDCLI_USER_CLOUD_JWT='recovered-cloud-jwt'");
    expect(dm).not.toHaveBeenCalled();
    expect(replies).toEqual([]);
  });

  it('does not adopt a promoted owner ByteCloud login revoked during the asynchronous mint', async () => {
    const policy: TriggerUserAuthConfig = {
      enabled: true, tools: ['bytedcli'], credentialSource: 'local', allowBotActorOwner: true,
    };
    promoteBotOwnerAuth(policy);
    session.reportedIdentityModel.model = 'proven';
    cliIdentity.writeSessionIdentity(config.session.dataDir, 'auth-session', {
      tool: 'bytedcli', mode: 'denied', turnId: 'om_turn', openId: 'ou_boundowner',
      message: 'botmux: bytedcli 授权服务暂时不可用。\n[reason=provider_unavailable]',
    }, 'proven');
    onTestFinished(() => cliIdentity.forgetProvenIdentityContent(config.session.dataDir, 'auth-session'));
    vi.spyOn(bytedcliAuth, 'describeBytedcliAuth').mockResolvedValue({ state: 'authorized' });
    let entered!: () => void;
    let release!: (value: { cloudJwt: string }) => void;
    const minting = new Promise<void>(resolve => { entered = resolve; });
    vi.spyOn(bytedcliAuth, 'mintBytedcliJwts').mockImplementationOnce(() => {
      entered();
      return new Promise(resolve => { release = resolve; });
    });
    const pending = ask({ provider: 'bytedcli' });
    await minting;
    policy.allowBotActorOwner = false;
    release({ cloudJwt: 'revoked-owner-jwt' });
    const response = await pending;
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, error: 'auth_policy_changed' });
    const material = cliIdentity.recallProvenIdentityContent(config.session.dataDir, 'auth-session', 'om_turn', 'bytedcli');
    expect(material).toContain('[reason=provider_unavailable]');
    expect(material).not.toContain('revoked-owner-jwt');
  });

  it('returns status unavailable (HTTP 200) instead of 500 or ready when adopting local ByteCloud hits a second transient failure', async () => {
    session.reportedIdentityModel.model = 'proven';
    cliIdentity.writeSessionIdentity(config.session.dataDir, 'auth-session', {
      tool: 'bytedcli', mode: 'denied', turnId: 'om_turn', openId: 'ou_sender',
      message: 'botmux: bytedcli 授权服务暂时不可用。\n[reason=provider_unavailable]',
    }, 'proven');
    onTestFinished(() => cliIdentity.forgetProvenIdentityContent(config.session.dataDir, 'auth-session'));
    vi.spyOn(bytedcliAuth, 'describeBytedcliAuth').mockResolvedValue({ state: 'authorized' });
    vi.spyOn(bytedcliAuth, 'mintBytedcliJwts').mockRejectedValue(
      new Error('bytedcli authorization service unavailable (mint personal JWT)'),
    );
    const response = await ask({ provider: 'bytedcli' });
    expect(response.status).toBe(200);
    const body = await response.json() as { message: string };
    expect(body).toMatchObject({
      ok: true, provider: 'bytedcli', status: 'unavailable',
      message: t('provider_auth.ready_bytedcli_unavailable', undefined, 'zh'),
    });
    expect(cliIdentity.recallProvenIdentityContent(config.session.dataDir, 'auth-session', 'om_turn', 'bytedcli'))
      .toContain('[reason=provider_unavailable]');
  });

  it('an attended ByteCloud refusal sends its own link without requesting the enabled Meego capability', async () => {
    vi.spyOn(bytedcliAuth, 'describeBytedcliAuth').mockResolvedValue({ state: 'needs-login' });
    vi.spyOn(bytedcliAuth, 'startBytedcliLogin')
      .mockResolvedValue({ state: 'challenge', challenge: { authUrl: 'https://cloud.example/device?code=B1', completeToken: 'tok-b' } });
    const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
    const body = await (await ask({ provider: 'bytedcli' })).json();
    expect(body).toMatchObject({ ok: true, status: 'delivered' });
    expect(dm).toHaveBeenCalledTimes(1);
    expect(dm.mock.calls[0][2]).toContain('https://cloud.example/device?code=B1');
    expect(dm.mock.calls[0][2]).not.toContain(MEEGO_URL);
    expect(meegoAuth.requestMeegoLogin).not.toHaveBeenCalled();
  });

  describe('unattended turns', () => {
    const SCHEDULED = 'schedule:abc12345:11111111-1111-1111-1111-111111111111';
    beforeEach(() => {
      session.managedTurnOrigin.identityTurnId = SCHEDULED;
      __resetUnattendedNoticesForTest();
      vi.spyOn(bytedcliAuth, 'describeBytedcliAuth').mockResolvedValue({ state: 'needs-login' });
      vi.spyOn(bytedcliAuth, 'beginBytedcliLogin').mockResolvedValue({ authUrl: 'https://cloud.example/device?code=B1' } as any);
      vi.spyOn(larkCliAuth, 'describeLarkCliAuth').mockReturnValue({ state: 'needs-login' });
      vi.spyOn(larkCliAuth, 'beginLarkCliLogin').mockResolvedValue({ authUrl: 'https://lark.example/device?code=L1' } as any);
    });
    afterEach(() => { delete session.managedTurnOrigin.identityTurnId; });

    it('never get an interactive authorization: refused without the flag, nothing sent', async () => {
      const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
      for (const overrides of [{}, { provider: 'bytedcli' }]) {
        const response = await ask(overrides);
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ ok: false, status: 'refused', error: 'unattended_turn' });
      }
      expect(meegoAuth.requestMeegoLogin).not.toHaveBeenCalled();
      expect(dm).not.toHaveBeenCalled();
      expect(replies).toEqual([]);
    });

    it('--unattended Meego: private button cards carry every missing link, nothing in the group, no link back to the agent, deduped across providers', async () => {
      const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
      const body = await (await ask({ unattended: true })).json() as Record<string, unknown>;
      expect(body).toMatchObject({ ok: true, status: 'delivered' });
      expect(JSON.stringify(body)).not.toContain(MEEGO_URL);
      expect(dm).toHaveBeenCalledTimes(1);
      expect(dm.mock.calls.every(call => call[3] === 'interactive')).toBe(true);
      const cards = dm.mock.calls.map(call => String(call[2]));
      expect(cards.some(card => card.includes(MEEGO_URL))).toBe(true);
      expect(cards.some(card => card.includes('https://cloud.example/device?code=B1'))).toBe(true);
      expect(cards.every(card => JSON.parse(card).schema === '2.0')).toBe(true);
      expect(replies).toEqual([]);
      await ask({ unattended: true });
      await ask({ unattended: true, provider: 'bytedcli' });
      expect(dm).toHaveBeenCalledTimes(1);
    });

    it('--unattended on a bound host: ByteCloud requests its platform card and Meego waits until called', async () => {
      __resetPlatformAuthorizationRequestForTest();
      __setPlatformCredentialDepsForTest({
        readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'm-1' }) as any,
        resolveUnionId: async () => 'on_sender',
      });
      const platformRequest = vi.spyOn(credentialRequestClient, 'requestCredentialAuthorization')
        .mockResolvedValue({ ok: true, status: 'sent', requestId: 'cr_1', deduped: false });
      vi.mocked(botRegistry.getBot).mockReturnValue({ config: {
        larkAppId: 'cli_test', larkAppSecret: 'test-secret', triggerUserAuth: { enabled: true, capabilities: ['bytecloud', 'meego'] },
      } } as any);
      try {
        const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
        const body = await (await ask({ unattended: true, provider: 'bytedcli' })).json();
        expect(body).toMatchObject({ ok: true, status: 'delivered' });
        expect(platformRequest).toHaveBeenCalledTimes(1);
        expect(platformRequest.mock.calls[0][0]).toEqual({ unionId: 'on_sender', appId: 'cli_test', tools: ['bytedcli'] });
        expect(dm).not.toHaveBeenCalled();
        expect(meegoAuth.requestMeegoLogin).not.toHaveBeenCalled();
        // The same lapse is not requested again.
        await ask({ unattended: true, provider: 'bytedcli' });
        expect(platformRequest).toHaveBeenCalledTimes(1);
        expect(dm).not.toHaveBeenCalled();
        // A subsequent real Meego request still privately delivers its own link.
        expect(await (await ask({ unattended: true, provider: 'meego' })).json())
          .toMatchObject({ ok: true, status: 'delivered' });
        expect(meegoAuth.requestMeegoLogin).toHaveBeenCalledExactlyOnceWith('ou_sender', undefined, 'cli_test');
        expect(platformRequest).toHaveBeenCalledTimes(1);
        expect(dm).toHaveBeenCalledTimes(1);
        expect(dm.mock.calls[0][2]).toContain(MEEGO_URL);
        expect(dm.mock.calls[0][2]).not.toContain('platform.example.test');
        expect(dm.mock.calls[0][2]).not.toContain('https://cloud.example/device');
      } finally {
        __setPlatformCredentialDepsForTest(null);
      }
    });

    it('--unattended on a bound host whose platform cannot send its card: the agent is told so, with the credentials page, and nothing about availability', async () => {
      __resetPlatformAuthorizationRequestForTest();
      __setPlatformCredentialDepsForTest({
        readBinding: () => ({ platformUrl: 'https://platform.example.test', machineToken: 'mt', machineId: 'm-1' }) as any,
        resolveUnionId: async () => 'on_sender',
      });
      vi.spyOn(credentialRequestClient, 'requestCredentialAuthorization').mockResolvedValue({ ok: true, status: 'undeliverable', detail: 'x' } as any);
      vi.mocked(botRegistry.getBot).mockReturnValue({ config: {
        larkAppId: 'cli_test', larkAppSecret: 'test-secret', triggerUserAuth: { enabled: true, capabilities: ['bytecloud'] },
      } } as any);
      try {
        const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
        const body = await (await ask({ unattended: true, provider: 'bytedcli' })).json() as { message: string };
        expect(body).toMatchObject({ ok: true, status: 'platform_undelivered' });
        expect(body.message).toContain('https://platform.example.test/credentials');
        expect(body.message).not.toContain('可用范围');
        expect(dm).not.toHaveBeenCalled();
      } finally {
        __setPlatformCredentialDepsForTest(null);
      }
    });

    it('--unattended ByteCloud answers at once with one DM and no wait', async () => {
      const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
      const body = await (await ask({ unattended: true, provider: 'bytedcli' })).json();
      expect(body).toMatchObject({ ok: true, status: 'delivered', message: '' });
      expect(dm).toHaveBeenCalledTimes(1);
    });

    it('a turn that is not scheduled or background (trg_, workflow-event:) is unattended too, keyed by its session with a fixed label', async () => {
      const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
      for (const id of ['trg_abc123', 'workflow-event:run-1']) {
        session.managedTurnOrigin.identityTurnId = id;
        expect((await ask({ provider: 'bytedcli' })).status).toBe(409);
      }
      expect(dm).not.toHaveBeenCalled();
      for (const id of ['trg_abc123', 'workflow-event:run-1', 'trg_other']) {
        session.managedTurnOrigin.identityTurnId = id;
        expect(await (await ask({ provider: 'bytedcli', unattended: true })).json()).toMatchObject({ status: 'delivered' });
      }
      expect(dm).toHaveBeenCalledTimes(1);
      expect(dm.mock.calls[0][2]).toContain('无人值守的运行');
      expect(dm.mock.calls[0][2]).not.toContain('trg_');
    });

    it('--provider lark-cli needs --unattended in an unattended turn, and the platform in an attended one', async () => {
      const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
      vi.mocked(botRegistry.getBot).mockReturnValue({ config: {
        larkAppId: 'cli_test', larkAppSecret: 'test-secret',
        triggerUserAuth: { enabled: true, tools: ['lark-cli'], capabilities: ['lark-user'] },
      } } as any);
      expect((await ask({ provider: 'lark-cli' })).status).toBe(409);
      expect(await (await ask({ provider: 'lark-cli', unattended: true })).json()).toMatchObject({ ok: true, status: 'delivered' });
      session.managedTurnOrigin.identityTurnId = undefined;
      expect((await ask({ provider: 'lark-cli' })).status).toBe(400);
      expect(dm).toHaveBeenCalledTimes(1);
    });

    it('a refusal marked unattended while someone else attends the live turn starts nothing for them', async () => {
      session.managedTurnOrigin.identityTurnId = undefined;
      const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
      for (const provider of ['bytedcli', 'meego']) {
        const response = await ask({ provider, unattended: true });
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ ok: false, status: 'refused', error: 'unattended_turn_mismatch' });
      }
      expect(bytedcliAuth.beginBytedcliLogin).not.toHaveBeenCalled();
      expect(meegoAuth.requestMeegoLogin).not.toHaveBeenCalled();
      expect(dm).not.toHaveBeenCalled();
      expect(replies).toEqual([]);
    });

    it('--unattended Meego whose private notice could not be sent reports undelivered', async () => {
      (await import('../src/core/capability-authorization.js')).__resetUnattendedNoticesForTest();
      vi.spyOn(larkClient, 'sendUserMessage').mockRejectedValue(new Error('down'));
      session.chatType = 'p2p';
      const body = await (await ask({ unattended: true })).json() as { message: string };
      expect(body).toMatchObject({ ok: true, status: 'undelivered' });
      expect(body.message).toContain('可用范围');
      expect(JSON.stringify(body)).not.toMatch(/https?:/);
    });

    it('--unattended: the DM fails, so the notice goes in a card only the person sees in the task chat', async () => {
      vi.spyOn(larkClient, 'sendUserMessage').mockRejectedValue(new Error('230013'));
      const ephemeral = vi.spyOn(larkClient, 'sendEphemeralCard').mockResolvedValue('om_private');
      const body = await (await ask({ unattended: true })).json();
      expect(body).toMatchObject({ ok: true, status: 'delivered', message: '' });
      expect(ephemeral).toHaveBeenCalledTimes(1);
      expect(ephemeral.mock.calls.every(call => call.slice(0, 3).join(',') === 'cli_test,oc_test,ou_sender')).toBe(true);
      expect(ephemeral.mock.calls.map(call => String(call[3])).join('\n')).toContain(MEEGO_URL);
      expect(ephemeral.mock.calls.map(call => String(call[3])).join('\n')).toContain('https://cloud.example/device?code=B1');
    });

    it('--unattended: DM and card both fail: undelivered, and the agent is told the person cannot be reached privately', async () => {
      vi.spyOn(larkClient, 'sendUserMessage').mockRejectedValue(new Error('230013'));
      vi.spyOn(larkClient, 'sendEphemeralCard').mockRejectedValue(new Error('topic group'));
      const body = await (await ask({ unattended: true })).json() as { message: string };
      expect(body).toMatchObject({ ok: true, status: 'undelivered' });
      expect(body.message).toContain('可用范围');
      expect(JSON.stringify(body)).not.toMatch(/https?:/);
    });

    it('--unattended Meego with the login already there: nothing sent', async () => {
      vi.spyOn(meegoAuth, 'requestMeegoLogin').mockResolvedValue({ state: 'ready' });
      const dm = vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
      expect(await (await ask({ unattended: true })).json()).toMatchObject({ ok: true, status: 'ready' });
      expect(dm).not.toHaveBeenCalled();
    });
  });

  it('a native capability answers that this machine\'s own login is used, minting no link', async () => {
    const dm = vi.spyOn(larkClient, 'sendUserMessage');
    for (const [provider, capabilities] of [['meego', ['bytecloud']], ['bytedcli', ['meego']]] as const) {
      vi.mocked(botRegistry.getBot).mockReturnValue({ config: {
        larkAppId: 'cli_test', larkAppSecret: 'test-secret',
        triggerUserAuth: { enabled: true, tools: ['bytedcli'], capabilities },
      } } as any);
      const response = await ask({ provider });
      expect(response.status).toBe(409);
      const body = await response.json() as { status: string; error: string; message: string };
      expect(body).toMatchObject({ ok: false, status: 'refused', error: 'native_capability' });
      expect(body.message).toContain(provider === 'meego' ? 'Meego' : 'ByteCloud');
    }
    expect(meegoAuth.requestMeegoLogin).not.toHaveBeenCalled();
    expect(dm).not.toHaveBeenCalled();
    expect(replies).toEqual([]);
  });

  it('passes the Meego tenant through, and only a tenant bytedcli knows', async () => {
    vi.spyOn(larkClient, 'sendUserMessage').mockResolvedValue('om_dm');
    expect((await ask({ tenant: 'dcar' })).status).toBe(200);
    expect(meegoAuth.requestMeegoLogin).toHaveBeenCalledExactlyOnceWith('ou_sender', 'dcar', 'cli_test');
    expect((await ask({ tenant: 'other' })).status).toBe(400);
    expect((await ask({ provider: 'bytedcli', tenant: 'dcar' })).status).toBe(400);
    expect(meegoAuth.requestMeegoLogin).toHaveBeenCalledTimes(1);
  });

  it('needs a verified current actor and a valid provider', async () => {
    delete session.managedTurnOrigin.callerOpenId;
    expect((await ask()).status).toBe(403);
    session.managedTurnOrigin.callerOpenId = 'ou_sender';
    expect((await ask({ provider: 'lark' })).status).toBe(400);
    expect((await ask({ originCapability: 'cd'.repeat(32) })).status).toBe(403);
    expect(meegoAuth.requestMeegoLogin).not.toHaveBeenCalled();
  });
});

describe('internal parent original authorization projection',()=>{
 it('preserves native=false config but requests as verified original human, never the bot owner',async()=>{
  const {setInternalTaskAuthorityResolver}=await import('../src/core/dashboard-ipc-server.js');
  promoteBotOwnerAuth({enabled:false,tools:[]});
  const originalConfig=botRegistry.getBot('cli_test').config;
  setInternalTaskAuthorityResolver('cli_test',executor=>({schema:'botmux.internal-task-authority.v1',status:'verified',mode:'original_local',authorityId:'38e81c83-ae73-43fe-b81d-e2f5e6d849eb',executor,taskId:'task',parentTaskId:'parent',attempt:1,planRevision:1,
   origin:{appId:'cli_test',userOpenId:'ou_original',sessionId:'origin',turnId:'original-turn',chatId:'original-chat'},purpose:'execute',liveness:'active',expiresAt:Date.now()+60000}));
  try{
   const response=await post();expect(response.status).toBe(200);const body=await response.json();expect(body.ok).toBe(true);
   expect(tokens.requestUserAuthorization).toHaveBeenCalled();
   expect(JSON.stringify(vi.mocked(tokens.requestUserAuthorization).mock.calls)).toContain('ou_original');
   expect(JSON.stringify(vi.mocked(tokens.requestUserAuthorization).mock.calls)).not.toContain('ou_boundowner');
   expect(originalConfig.triggerUserAuth?.enabled).toBe(false);
  }finally{setInternalTaskAuthorityResolver('cli_test',undefined);}
 });
 it('an internal proof missing on auth route refuses before owner/native fallback',async()=>{
  promoteBotOwnerAuth({enabled:false,tools:[]});session.initConfig={internalTaskExecution:true};
  const response=await post();expect(response.status).toBe(403);expect(tokens.requestUserAuthorization).not.toHaveBeenCalled();
 });
});
