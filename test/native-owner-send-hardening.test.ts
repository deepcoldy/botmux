/**
 * Independent isolated regressions for PR #6801 hardening items (review 6547255074):
 * 1. Dedicated send_as_user OAuth URL (online IPC + offline Dashboard) requests ONLY
 *    `im:message.send_as_user` on first auth (no hidden `im:message:readonly` / `offline_access`),
 *    carries forward existing token scopes without downgrading, and discloses actual URL scopes.
 * 2. Platform `dispatch_group_bot` binds the final outbound `@` mention to the exact previewed
 *    and confirmed target Bot across source & platform identity views without cross-app `open_id`
 *    comparison or display-name-only resolution; blocks same-name swaps, ambiguity, view drift,
 *    and unbindable rosters while preserving verifiable platform and direct private-bot dispatch.
 * 3. Post-POST HTTP 5xx and outcome-uncertain business errors preserve bounded pre-receipt
 *    provenance on BOTH private-bot and platform channels so early WS echo never resets
 *    `botRoundGuard`, retiring pending once a valid `message_id` receipt settles.
 * 4. Pre-POST provenance persistence faults (unwritable path, lock timeout, write failure)
 *    fail closed BEFORE provider POST on BOTH channels with 0 POSTs, recovering cleanly once fixed.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as botRegistry from '../src/bot-registry.js';
import {
  setIpcAuthSecret,
  setLarkAppId,
  startIpcServer,
  type IpcServerHandle,
} from '../src/core/dashboard-ipc-server.js';
import { daemonIpcAuthHeaders } from '../src/core/daemon-ipc-auth.js';
import { ControlCsrfTokens } from '../src/dashboard/control-csrf.js';
import { handleNativeOwnerSendDashboardRoutes } from '../src/dashboard/native-owner-send-api.js';
import {
  NativeOwnerSendService,
  type NativeOwnerSendBotConfig,
  type NativeOwnerSendServiceDeps,
} from '../src/core/native-owner-send.js';
import {
  NativeOwnerSendProbeCoordinator,
  type NativeOwnerProbeIdentity,
  type NativeOwnerSendProbeDeps,
} from '../src/core/native-owner-send-probe.js';
import { NATIVE_OWNER_SEND_SCOPE } from '../src/core/native-owner-send-policy.js';
import { sendOwnerTextViaPrivateBot } from '../src/core/owner-bot-user-send.js';
import { sendOwnerTextViaPlatform } from '../src/core/owner-platform-send.js';
import { isRecordedOwnerSendProvenance } from '../src/services/owner-send-provenance-store.js';
import * as userToken from '../src/utils/user-token.js';
import type { Session } from '../src/types.js';

const tempDirs: string[] = [];
const openServers: Server[] = [];
const openIpcHandles: IpcServerHandle[] = [];

function makeTempDir(prefix = 'botmux-nos-hard-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  userToken.__testOnly_setUserTokenHome(null);
  setIpcAuthSecret(null);
  setLarkAppId('');
  while (openIpcHandles.length > 0) {
    const handle = openIpcHandles.pop()!;
    await handle.close();
  }
  while (openServers.length > 0) {
    const server = openServers.pop()!;
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function parseUrlScopes(authUrl: string): string[] {
  const scope = new URL(authUrl).searchParams.get('scope') ?? '';
  return scope.split(/\s+/).filter(Boolean);
}

describe('Hardening #1: dedicated send_as_user authorization URL scope minimization and honest disclosure', () => {
  const APP_ID = 'cli_dedicated_auth_bot';
  const OWNER_OPEN_ID = 'ou_owner_auth_1';

  async function invokeOfflineAuthorize(homeDir: string) {
    userToken.__testOnly_setUserTokenHome(homeDir);
    const csrfTokens = new ControlCsrfTokens();
    const csrf = csrfTokens.mint('host-admin-auth-test');
    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const handled = await handleNativeOwnerSendDashboardRoutes(req, res, url, {
        identity: { kind: 'legacy-dashboard', canManageHost: true, authSessionId: 'host-admin-auth-test' } as any,
        csrfTokens,
        loadBot: appId => (appId === APP_ID
          ? {
              larkAppId: APP_ID,
              larkAppSecret: 'sec_dedicated',
              brand: 'feishu',
              allowedUsers: [OWNER_OPEN_ID],
              ownerOpenId: OWNER_OPEN_ID,
            }
          : undefined),
        readGlobalConfig: () => ({}),
        hasOnlineDaemon: () => false,
        ownerOfSession: () => undefined,
        proxyToDaemon: vi.fn(async () => new Response('{}', { status: 500 })),
        syncHosted: () => {},
        readJsonBody: async () => ({}),
      });
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
    openServers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    const res = await fetch(`${base}/api/bots/${APP_ID}/native-owner-send/authorize`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-botmux-csrf': csrf,
        origin: base,
      },
      body: '{}',
    });
    return { status: res.status, body: await res.json() as { ok: boolean; authUrl: string; requestedScopes: string[] } };
  }

  async function invokeOnlineIpcAuthorize(homeDir: string) {
    userToken.__testOnly_setUserTokenHome(homeDir);
    const ipcSecret = 'ipc-test-secret-dedicated-auth-only';
    setIpcAuthSecret(ipcSecret);
    setLarkAppId(APP_ID);
    vi.spyOn(botRegistry, 'getBot').mockImplementation(((appId: string) => {
      if (appId !== APP_ID) throw new Error('not registered');
      return {
        config: {
          larkAppId: APP_ID,
          larkAppSecret: 'sec_dedicated',
          brand: 'feishu',
          allowedUsers: [OWNER_OPEN_ID],
          ownerOpenId: OWNER_OPEN_ID,
        },
        resolvedAllowedUsers: [OWNER_OPEN_ID],
      };
    }) as any);
    vi.spyOn(botRegistry, 'getStrictOwnerOpenId').mockImplementation((appId: string) =>
      (appId === APP_ID ? OWNER_OPEN_ID : undefined));
    const handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    openIpcHandles.push(handle);
    const path = '/api/bot-native-owner-send/authorize';
    const res = await fetch(`http://127.0.0.1:${handle.port}${path}`, {
      method: 'POST',
      headers: daemonIpcAuthHeaders({
        secret: ipcSecret,
        port: handle.port,
        method: 'POST',
        path,
        headers: { 'content-type': 'application/json' },
      }),
      body: '{}',
    });
    return { status: res.status, body: await res.json() as { ok: boolean; authUrl: string; requestedScopes: string[] } };
  }

  it('requests ONLY im:message.send_as_user on first auth (no im:message:readonly or offline_access) on both offline Dashboard and online IPC', async () => {
    const homeOffline = makeTempDir('botmux-auth-off-');
    const off = await invokeOfflineAuthorize(homeOffline);
    expect(off.status).toBe(200);
    expect(off.body.ok).toBe(true);
    const offScopes = parseUrlScopes(off.body.authUrl);
    expect(offScopes).toEqual([NATIVE_OWNER_SEND_SCOPE]);
    expect(offScopes).not.toContain('im:message:readonly');
    expect(offScopes).not.toContain('offline_access');
    expect(off.body.requestedScopes).toEqual(offScopes);

    const homeOnline = makeTempDir('botmux-auth-on-');
    const on = await invokeOnlineIpcAuthorize(homeOnline);
    expect(on.status).toBe(200);
    expect(on.body.ok).toBe(true);
    const onScopes = parseUrlScopes(on.body.authUrl);
    expect(onScopes).toEqual([NATIVE_OWNER_SEND_SCOPE]);
    expect(onScopes).not.toContain('im:message:readonly');
    expect(onScopes).not.toContain('offline_access');
    expect(on.body.requestedScopes).toEqual(onScopes);
  });

  it('preserves existing granted scopes without downgrading and honestly discloses actual URL scopes while keeping legacy /login defaults intact', async () => {
    const home = makeTempDir('botmux-auth-carry-');
    const dataDir = join(home, '.botmux', 'data');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(
      join(dataDir, `user-token-${APP_ID}-${OWNER_OPEN_ID}.json`),
      JSON.stringify({
        access_token: 'AT_EXISTING',
        refresh_token: 'RT_EXISTING',
        token_type: 'Bearer',
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        refresh_expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        scope: 'im:message:readonly offline_access docs:document.comment:read',
        appId: APP_ID,
        brand: 'feishu',
        openId: OWNER_OPEN_ID,
      }),
      { mode: 0o600 },
    );

    const off = await invokeOfflineAuthorize(home);
    expect(off.status).toBe(200);
    const offScopes = parseUrlScopes(off.body.authUrl);
    expect(offScopes).toEqual(expect.arrayContaining([
      NATIVE_OWNER_SEND_SCOPE,
      'im:message:readonly',
      'offline_access',
      'docs:document.comment:read',
    ]));
    expect(off.body.requestedScopes).toEqual(offScopes);

    const on = await invokeOnlineIpcAuthorize(home);
    expect(on.status).toBe(200);
    const onScopes = parseUrlScopes(on.body.authUrl);
    expect(onScopes).toEqual(expect.arrayContaining([
      NATIVE_OWNER_SEND_SCOPE,
      'im:message:readonly',
      'offline_access',
      'docs:document.comment:read',
    ]));
    expect(on.body.requestedScopes).toEqual(onScopes);

    // Original default /login flow still requests DEFAULT_SCOPES when includeDefaultScopes is omitted.
    const freshHome = makeTempDir('botmux-auth-legacy-');
    userToken.__testOnly_setUserTokenHome(freshHome);
    const legacy = userToken.generateAuthUrl(APP_ID, 'sec_dedicated', 'feishu', [], OWNER_OPEN_ID);
    const legacyScopes = parseUrlScopes(legacy.authUrl);
    expect(legacyScopes).toEqual(expect.arrayContaining(['im:message:readonly', 'offline_access']));
  });
});

describe('Hardening #2: platform dispatch target Bot binding across source and platform views', () => {
  interface RosterBot {
    botId: string;
    botName: string;
  }

  function makePlatformDispatchHarness(options: {
    sourceAppId?: string;
    platformAppId?: string | null;
    channel?: 'platform' | 'private-bot';
    sourceRoster: () => RosterBot[];
    platformRoster?: () => Array<{ bot_id: string; bot_name: string }>;
  }) {
    const dataDir = makeTempDir('botmux-plat-bind-');
    const sourceAppId = options.sourceAppId ?? 'cli_source_bot';
    let currentPlatformAppId: string | null = options.platformAppId === undefined
      ? 'cli_platform_app'
      : options.platformAppId;
    const usePlatform = (options.channel ?? 'platform') === 'platform';
    const postCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const session: Session = {
      sessionId: 'sess_bind_1',
      chatId: 'oc_regular_group',
      chatType: 'group',
      rootMessageId: 'om_origin_root_1',
      larkAppId: sourceAppId,
      status: 'active',
    } as Session;
    const bot: NativeOwnerSendBotConfig = {
      larkAppId: sourceAppId,
      larkAppSecret: 'sec_src',
      name: 'Sender Bot',
      brand: 'feishu',
      allowedUsers: ['ou_owner_src'],
      ownerOpenId: 'ou_owner_src',
      nativeOwnerSendEnabled: true,
    };
    const owner: NativeOwnerProbeIdentity = {
      state: 'resolved',
      openId: 'ou_owner_src',
      unionId: 'on_owner_shared',
      name: 'Owner Tester',
    };

    const probeDeps: NativeOwnerSendProbeDeps = {
      fetchApplicationInfo: vi.fn(async () => ({
        ok: true as const,
        payload: { code: 0, data: { app: { scopes: [{ scope: NATIVE_OWNER_SEND_SCOPE, token_types: ['user'] }] } } },
      })),
      fetchApplicationScopes: vi.fn(async () => ({ ok: false as const })),
      lookupAppVersionReview: vi.fn(async () => ({ state: 'not_in_review' as const })),
      inspectTokenMetadata: vi.fn(() => (usePlatform
        ? {
            exists: false,
            accessValid: false,
            refreshValid: false,
            hasScopeMetadata: false,
            missingRequiredScopes: [NATIVE_OWNER_SEND_SCOPE],
            explicitlyRequestedOnDemand: false,
          }
        : {
            exists: true,
            accessValid: true,
            refreshValid: true,
            hasScopeMetadata: true,
            missingRequiredScopes: [],
            explicitlyRequestedOnDemand: true,
            userName: 'Owner Tester',
          })),
      resolveToken: vi.fn(async () => (usePlatform
        ? null
        : { accessToken: 'u-direct-tok', scopes: [NATIVE_OWNER_SEND_SCOPE] })),
      fetchUserInfo: vi.fn(async () => ({
        status: 200,
        json: { code: 0, data: { open_id: 'ou_owner_src', name: 'Owner Tester', tenant_key: 'tk_1' } },
      })),
      readBinding: vi.fn(() => (usePlatform
        ? { platformUrl: 'https://platform.example.test', machineId: 'm1', machineToken: 'mt1' }
        : null)),
      probePlatform: vi.fn(async () => ({
        bound: usePlatform,
        endpointDeployed: usePlatform,
        larkUserScopesStatus: usePlatform ? 'known' : 'unknown',
        sendAsUserSupported: usePlatform,
        userAuthorizedSendAsUser: usePlatform,
        readGroupAsUserSupported: false,
        readP2pAsUserSupported: false,
      })),
    };

    const platformDeps = {
      requestGrant: vi.fn(async () => ({
        ok: true as const,
        value: {
          tool: 'lark-cli' as const,
          unionId: 'on_owner_shared',
          expiresAt: Date.now() + 600_000,
          variables: {
            ...(currentPlatformAppId ? { LARKSUITE_CLI_APP_ID: currentPlatformAppId } : {}),
            LARKSUITE_CLI_USER_ACCESS_TOKEN: 'u-platform-tok',
          },
          grantedScopes: [NATIVE_OWNER_SEND_SCOPE, 'im:chat.members:read'],
        },
      })) as any,
      get: vi.fn(async () => ({
        status: 200,
        json: {
          code: 0,
          data: {
            items: (options.platformRoster ?? (() => []))( ),
            has_more: false,
          },
        },
      })) as any,
      post: vi.fn(async (url: string, body: unknown) => {
        postCalls.push({ url, body: body as Record<string, unknown> });
        return { status: 200, json: { code: 0, data: { message_id: `om_sent_${postCalls.length}` } } };
      }) as any,
      resolveUnionId: vi.fn(async () => 'on_owner_shared'),
      provenanceDataDir: dataDir,
    };

    const deps: NativeOwnerSendServiceDeps = {
      ledgerDataDir: dataDir,
      readBot: () => bot,
      readBotName: () => bot.name,
      readBotOpenId: () => 'ou_src_self',
      readOwner: () => owner,
      findSession: id => (id === session.sessionId ? session : undefined),
      isSessionGroup: () => false,
      resolveChatMode: vi.fn(async () => 'group'),
      resolveChatName: vi.fn(async () => 'Engineering Group'),
      fetchChatBotRosterPage: vi.fn(async () => ({
        ok: true as const,
        page: {
          items: options.sourceRoster(),
          hasMore: false,
        },
      })),
      probeCoordinator: new NativeOwnerSendProbeCoordinator(probeDeps, 30_000),
      probeDeps,
      readUserTokenEpoch: () => 1,
      platformDeps,
      privateBotDeps: {
        checkScopes: vi.fn(() => ({ state: 'ready', missingScopes: [] })) as any,
        resolveToken: vi.fn(async () => ({ accessToken: 'u-direct-tok', scopes: [NATIVE_OWNER_SEND_SCOPE] })) as any,
        post: platformDeps.post,
        noteOutbound: vi.fn(),
        provenanceDataDir: dataDir,
      },
      noteOwnerMessageAliases: vi.fn(),
      listLocalDaemons: vi.fn(async () => []),
    };

    return {
      service: new NativeOwnerSendService(deps),
      postCalls,
      setPlatformAppId: (next: string | null) => { currentPlatformAppId = next; },
    };
  }

  it('blocks platform dispatch BEFORE POST when a same-name replacement swaps in the platform view after source confirm check', async () => {
    let platformSwapped = false;
    const h = makePlatformDispatchHarness({
      sourceRoster: () => [
        { botId: 'ou_src_self', botName: 'Sender Bot' },
        { botId: 'ou_src_original', botName: 'Shared Name' },
      ],
      platformRoster: () => [
        { bot_id: 'ou_plat_self', bot_name: 'Sender Bot' },
        { bot_id: platformSwapped ? 'ou_plat_replacement' : 'ou_plat_original', bot_name: 'Shared Name' },
      ],
    });

    const preview = await h.service.createPreview('sess_bind_1', {
      mode: 'dispatch_group_bot',
      text: 'Please handle this task',
      targetBotId: 'ou_src_original',
      targetBotName: 'Shared Name',
    });
    expect(preview.channel).toBe('platform');

    // Original bot leaves and same-name replacement joins in platform view while source still sees original.
    platformSwapped = true;
    await expect(h.service.confirmSend('sess_bind_1', {
      confirmationToken: preview.confirmationToken,
      clientRequestId: preview.clientRequestId,
      payloadDigest: preview.payloadDigest,
    })).rejects.toMatchObject({
      status: 409,
      details: { providerAttempted: false },
    });
    expect(h.postCalls).toHaveLength(0);
  });

  it('blocks platform dispatch when source roster swaps to a same-name replacement AFTER platform lookup, or when platform app view changes', async () => {
    // 1. Source swaps after platform lookup (caught by post-platform-roster source recheck before POST).
    let sourceCalls = 0;
    const hSrcSwap = makePlatformDispatchHarness({
      sourceRoster: () => {
        sourceCalls += 1;
        // Preview fetches source (calls 1..2), confirm pre-check (call 3) still sees original,
        // post-platform-roster verification (call 4+) sees replacement!
        return [
          { botId: 'ou_src_self', botName: 'Sender Bot' },
          { botId: sourceCalls >= 4 ? 'ou_src_replacement' : 'ou_src_original', botName: 'Shared Name' },
        ];
      },
      platformRoster: () => [
        { bot_id: 'ou_plat_self', bot_name: 'Sender Bot' },
        { bot_id: 'ou_plat_original', bot_name: 'Shared Name' },
      ],
    });
    const p1 = await hSrcSwap.service.createPreview('sess_bind_1', {
      mode: 'dispatch_group_bot',
      text: 'Post-platform source swap test',
      targetBotId: 'ou_src_original',
      targetBotName: 'Shared Name',
    });
    await expect(hSrcSwap.service.confirmSend('sess_bind_1', {
      confirmationToken: p1.confirmationToken,
      clientRequestId: p1.clientRequestId,
      payloadDigest: p1.payloadDigest,
    })).rejects.toMatchObject({
      status: 409,
      details: { providerAttempted: false },
    });
    expect(hSrcSwap.postCalls).toHaveLength(0);

    // 2. Platform app identity view changes between preview (cli_platform_a) and confirm (cli_platform_b).
    const hAppDrift = makePlatformDispatchHarness({
      platformAppId: 'cli_platform_a',
      sourceRoster: () => [
        { botId: 'ou_src_self', botName: 'Sender Bot' },
        { botId: 'ou_src_original', botName: 'Shared Name' },
      ],
      platformRoster: () => [
        { bot_id: 'ou_plat_self', bot_name: 'Sender Bot' },
        { bot_id: 'ou_plat_original', bot_name: 'Shared Name' },
      ],
    });
    const p2 = await hAppDrift.service.createPreview('sess_bind_1', {
      mode: 'dispatch_group_bot',
      text: 'Platform app view change test',
      targetBotId: 'ou_src_original',
      targetBotName: 'Shared Name',
    });
    hAppDrift.setPlatformAppId('cli_platform_b');
    await expect(hAppDrift.service.confirmSend('sess_bind_1', {
      confirmationToken: p2.confirmationToken,
      clientRequestId: p2.clientRequestId,
      payloadDigest: p2.payloadDigest,
    })).rejects.toMatchObject({
      status: 409,
      details: { providerAttempted: false },
    });
    expect(hAppDrift.postCalls).toHaveLength(0);
  });

  it('blocks ambiguous or unbindable platform rosters, and succeeds for verifiable cross-app, same-app, and private-bot direct dispatch', async () => {
    // 1. Ambiguous display name in platform view -> blocked at preview with 0 POSTs.
    const hAmbig = makePlatformDispatchHarness({
      sourceRoster: () => [
        { botId: 'ou_src_self', botName: 'Sender Bot' },
        { botId: 'ou_src_target', botName: 'Shared Name' },
      ],
      platformRoster: () => [
        { bot_id: 'ou_plat_self', bot_name: 'Sender Bot' },
        { bot_id: 'ou_plat_1', bot_name: 'Shared Name' },
        { bot_id: 'ou_plat_2', bot_name: 'Shared Name' },
      ],
    });
    await expect(hAmbig.service.createPreview('sess_bind_1', {
      mode: 'dispatch_group_bot',
      text: 'Ambiguous test',
      targetBotId: 'ou_src_target',
      targetBotName: 'Shared Name',
    })).rejects.toMatchObject({ status: 409, details: { providerAttempted: false } });
    expect(hAmbig.postCalls).toHaveLength(0);

    // 2. Missing LARKSUITE_CLI_APP_ID -> cannot prove platform identity view -> blocked with 0 POSTs.
    const hNoApp = makePlatformDispatchHarness({
      platformAppId: null,
      sourceRoster: () => [
        { botId: 'ou_src_self', botName: 'Sender Bot' },
        { botId: 'ou_src_target', botName: 'Reviewer Bot' },
      ],
      platformRoster: () => [
        { bot_id: 'ou_plat_self', bot_name: 'Sender Bot' },
        { bot_id: 'ou_plat_target', bot_name: 'Reviewer Bot' },
      ],
    });
    await expect(hNoApp.service.createPreview('sess_bind_1', {
      mode: 'dispatch_group_bot',
      text: 'Missing app id test',
      targetBotId: 'ou_src_target',
      targetBotName: 'Reviewer Bot',
    })).rejects.toMatchObject({ status: 409, details: { providerAttempted: false } });
    expect(hNoApp.postCalls).toHaveLength(0);

    // 3. Verifiable cross-app target (different open_ids: ou_src_target vs ou_plat_target) -> succeeds with platform open_id!
    const hCrossOk = makePlatformDispatchHarness({
      sourceAppId: 'cli_source_bot',
      platformAppId: 'cli_platform_app',
      sourceRoster: () => [
        { botId: 'ou_src_self', botName: 'Sender Bot' },
        { botId: 'ou_src_target', botName: 'Reviewer Bot' },
      ],
      platformRoster: () => [
        { bot_id: 'ou_plat_self', bot_name: 'Sender Bot' },
        { bot_id: 'ou_plat_target', bot_name: 'Reviewer Bot' },
      ],
    });
    const pCross = await hCrossOk.service.createPreview('sess_bind_1', {
      mode: 'dispatch_group_bot',
      text: 'Legitimate cross-app dispatch',
      targetBotId: 'ou_src_target',
      targetBotName: 'Reviewer Bot',
    });
    const resCross = await hCrossOk.service.confirmSend('sess_bind_1', {
      confirmationToken: pCross.confirmationToken,
      clientRequestId: pCross.clientRequestId,
      payloadDigest: pCross.payloadDigest,
    });
    expect(resCross.sent).toBe(true);
    expect(hCrossOk.postCalls).toHaveLength(1);
    expect(JSON.stringify(hCrossOk.postCalls[0]!.body)).toContain('ou_plat_target');
    expect(JSON.stringify(hCrossOk.postCalls[0]!.body)).not.toContain('ou_src_target');

    // 3b. Verifiable same-app target (platformAppId === sourceAppId) -> binds exact open_id directly!
    const hSameApp = makePlatformDispatchHarness({
      sourceAppId: 'cli_shared_app',
      platformAppId: 'cli_shared_app',
      sourceRoster: () => [
        { botId: 'ou_src_self', botName: 'Sender Bot' },
        { botId: 'ou_same_target', botName: 'Reviewer Bot' },
      ],
      platformRoster: () => [
        { bot_id: 'ou_src_self', bot_name: 'Sender Bot' },
        { bot_id: 'ou_same_target', bot_name: 'Reviewer Bot' },
      ],
    });
    const pSame = await hSameApp.service.createPreview('sess_bind_1', {
      mode: 'dispatch_group_bot',
      text: 'Legitimate same-app platform dispatch',
      targetBotId: 'ou_same_target',
      targetBotName: 'Reviewer Bot',
    });
    const resSame = await hSameApp.service.confirmSend('sess_bind_1', {
      confirmationToken: pSame.confirmationToken,
      clientRequestId: pSame.clientRequestId,
      payloadDigest: pSame.payloadDigest,
    });
    expect(resSame.sent).toBe(true);
    expect(hSameApp.postCalls).toHaveLength(1);
    expect(JSON.stringify(hSameApp.postCalls[0]!.body)).toContain('ou_same_target');

    // 4. Verifiable private-bot direct dispatch remains intact with exact source open_id.
    const hDirect = makePlatformDispatchHarness({
      channel: 'private-bot',
      sourceRoster: () => [
        { botId: 'ou_src_self', botName: 'Sender Bot' },
        { botId: 'ou_src_target', botName: 'Reviewer Bot' },
      ],
    });
    const pDirect = await hDirect.service.createPreview('sess_bind_1', {
      mode: 'dispatch_group_bot',
      text: 'Legitimate direct dispatch',
      targetBotId: 'ou_src_target',
      targetBotName: 'Reviewer Bot',
    });
    const resDirect = await hDirect.service.confirmSend('sess_bind_1', {
      confirmationToken: pDirect.confirmationToken,
      clientRequestId: pDirect.clientRequestId,
      payloadDigest: pDirect.payloadDigest,
    });
    expect(resDirect.sent).toBe(true);
    expect(hDirect.postCalls).toHaveLength(1);
    expect(JSON.stringify(hDirect.postCalls[0]!.body)).toContain('ou_src_target');
  });
});

describe('Hardening #3: HTTP 5xx and uncertain business errors retain pre-receipt provenance across both channels', () => {
  it.each([
    { channel: 'private-bot' as const, failureLabel: 'HTTP 500', response: { status: 500, json: { code: 500, msg: 'internal error' } }, expectedCode: 'lark_send_http_500' },
    { channel: 'private-bot' as const, failureLabel: 'uncertain business error 230099', response: { status: 200, json: { code: 230099, msg: 'uncertain' } }, expectedCode: 'lark_send_rejected' },
    { channel: 'platform' as const, failureLabel: 'HTTP 500', response: { status: 500, json: { code: 500, msg: 'internal error' } }, expectedCode: 'lark_send_http_500' },
    { channel: 'platform' as const, failureLabel: 'transient business error 230020', response: { status: 200, json: { code: 230020, msg: 'timeout' } }, expectedCode: 'lark_send_transient_230020' },
    { channel: 'platform' as const, failureLabel: 'uncertain business error 230099', response: { status: 200, json: { code: 230099, msg: 'uncertain' } }, expectedCode: 'lark_send_rejected' },
  ])('retains pre-receipt provenance for $channel after $failureLabel, rejects different human text, expires after TTL, and settles upon receipt', async ({ channel, response, expectedCode }) => {
    const dataDir = makeTempDir('botmux-prov-5xx-');
    const capturedPayloads: Array<{ msg_type: string; content: string }> = [];
    let attempt = 0;

    const post = vi.fn(async (_url: string, body: unknown) => {
      attempt += 1;
      const rec = body as { msg_type: string; content: string };
      capturedPayloads.push({ msg_type: rec.msg_type, content: rec.content });
      if (attempt === 1) return response;
      return { status: 200, json: { code: 0, data: { message_id: `om_settled_${channel}` } } };
    });

    const requestId = `req-prov-${channel}-${expectedCode}`;
    const sendOnce = () => (channel === 'private-bot'
      ? sendOwnerTextViaPrivateBot({
          bot: {
            larkAppId: 'cli_origin_bot',
            larkAppSecret: 'sec',
            brand: 'feishu',
            nativeOwnerSendEnabled: true,
          },
          openId: 'ou_owner_origin',
          target: { chatId: 'oc_group_5xx' },
          text: 'Exact body delivered before 500',
          signature: '',
          clientRequestId: requestId,
          echo: { chatIds: ['oc_group_5xx'], owner: { openId: 'ou_owner_origin', unionId: 'on_owner_1' } },
        }, {
          checkScopes: vi.fn(() => ({ state: 'ready', missingScopes: [] })) as any,
          resolveToken: vi.fn(async () => ({ accessToken: 'u-tok', scopes: [NATIVE_OWNER_SEND_SCOPE] })) as any,
          post: post as any,
          noteOutbound: vi.fn(),
          provenanceDataDir: dataDir,
        })
      : sendOwnerTextViaPlatform({
          bot: {
            larkAppId: 'cli_origin_bot',
            larkAppSecret: 'sec',
            brand: 'feishu',
            nativeOwnerSendEnabled: true,
          },
          owner: { openId: 'ou_owner_origin', unionId: 'on_owner_1' },
          sessionId: 'sess_5xx',
          target: { chatId: 'oc_group_5xx' },
          text: 'Exact body delivered before 500',
          clientRequestId: requestId,
        }, {
          requestGrant: vi.fn(async () => ({
            ok: true as const,
            value: {
              tool: 'lark-cli' as const,
              unionId: 'on_owner_1',
              expiresAt: Date.now() + 600_000,
              variables: { LARKSUITE_CLI_APP_ID: 'cli_platform_app', LARKSUITE_CLI_USER_ACCESS_TOKEN: 'u-plat-tok' },
              grantedScopes: [NATIVE_OWNER_SEND_SCOPE],
            },
          })) as any,
          post: post as any,
          get: vi.fn(async () => ({ status: 200, json: { code: 0, data: { items: [], has_more: false } } })) as any,
          resolveUnionId: vi.fn(async () => 'on_owner_1'),
          provenanceDataDir: dataDir,
        } as any));

    const first = await sendOnce();
    expect(first).toMatchObject({ ok: false, code: expectedCode, providerAttempted: true });
    expect(capturedPayloads).toHaveLength(1);
    const actualPayload = capturedPayloads[0]!;
    const now = Date.now();

    // 1. Pre-receipt WS event carrying actual outbound payload MUST match provenance (never resets botRoundGuard).
    expect(isRecordedOwnerSendProvenance(
      dataDir,
      'oc_group_5xx',
      {
        message_id: 'om_early_ws_event_before_receipt',
        message_type: actualPayload.msg_type,
        content: actualPayload.content,
        create_time: now + 200,
      },
      { sender_type: 'user', sender_id: { open_id: 'ou_owner_peer_app', union_id: 'on_owner_1' } },
      now + 300,
      'cli_receiving_peer_bot',
    )).toBe(true);

    // 2. Negative control: genuinely different human message in the same chat MUST NOT match provenance.
    expect(isRecordedOwnerSendProvenance(
      dataDir,
      'oc_group_5xx',
      {
        message_id: 'om_real_human_different_text',
        message_type: 'text',
        content: JSON.stringify({ text: 'Stop! Real human intervening here.' }),
        create_time: now + 200,
      },
      { sender_type: 'user', sender_id: { open_id: 'ou_owner_peer_app', union_id: 'on_owner_1' } },
      now + 300,
      'cli_receiving_peer_bot',
    )).toBe(false);

    // 3. Bounded TTL: past 60s retention window, pending digest no longer matches.
    expect(isRecordedOwnerSendProvenance(
      dataDir,
      'oc_group_5xx',
      {
        message_id: 'om_after_ttl_human',
        message_type: actualPayload.msg_type,
        content: actualPayload.content,
        create_time: now + 61_000,
      },
      { sender_type: 'user', sender_id: { open_id: 'ou_owner_peer_app', union_id: 'on_owner_1' } },
      now + 61_000,
      'cli_receiving_peer_bot',
    )).toBe(false);

    // 4. Retry with SAME requestId receives valid message_id receipt -> settles permanent messageId & retires pending!
    const second = await sendOnce();
    expect(second).toMatchObject({ ok: true, messageId: `om_settled_${channel}` });
    expect(isRecordedOwnerSendProvenance(
      dataDir,
      'oc_group_5xx',
      { message_id: `om_settled_${channel}`, message_type: actualPayload.msg_type, content: actualPayload.content },
      { sender_type: 'user', sender_id: { open_id: 'ou_owner_peer_app', union_id: 'on_owner_1' } },
      now + 500,
      'cli_receiving_peer_bot',
    )).toBe(true);
    expect(isRecordedOwnerSendProvenance(
      dataDir,
      'oc_group_5xx',
      {
        message_id: 'om_later_human_same_text_after_settlement',
        message_type: actualPayload.msg_type,
        content: actualPayload.content,
        create_time: now + 1_000,
      },
      { sender_type: 'user', sender_id: { open_id: 'ou_owner_peer_app', union_id: 'on_owner_1' } },
      now + 1_000,
      'cli_receiving_peer_bot',
    )).toBe(false);
  });
});

describe('Hardening #4: pre-POST provenance persistence failure fails closed with 0 provider POSTs on both channels', () => {
  it.each(['private-bot', 'platform'] as const)('rejects BEFORE provider POST on unwritable path and lock timeout for %s, then succeeds after recovery', async (channel) => {
    const baseDir = makeTempDir(`botmux-prov-fail-${channel}-`);
    const blockingFile = join(baseDir, 'regular-file-blocker');
    writeFileSync(blockingFile, 'not a directory', 'utf8');
    const unwritableDir = join(blockingFile, 'nested');

    const post = vi.fn(async () => ({ status: 200, json: { code: 0, data: { message_id: `om_recovered_${channel}` } } }));

    const invoke = (provenanceDataDir: string, provenanceLockMaxWaitMs?: number) => (channel === 'private-bot'
      ? sendOwnerTextViaPrivateBot({
          bot: {
            larkAppId: 'cli_prov_fail_bot',
            larkAppSecret: 'sec',
            brand: 'feishu',
            nativeOwnerSendEnabled: true,
          },
          openId: 'ou_owner_1',
          target: { chatId: 'oc_group_fail' },
          text: 'Must never send without provenance',
          signature: '',
          clientRequestId: `req-fail-${channel}`,
        }, {
          checkScopes: vi.fn(() => ({ state: 'ready', missingScopes: [] })) as any,
          resolveToken: vi.fn(async () => ({ accessToken: 'u-tok', scopes: [NATIVE_OWNER_SEND_SCOPE] })) as any,
          post: post as any,
          noteOutbound: vi.fn(),
          provenanceDataDir,
          ...(provenanceLockMaxWaitMs !== undefined ? { provenanceLockMaxWaitMs } : {}),
        } as any)
      : sendOwnerTextViaPlatform({
          bot: {
            larkAppId: 'cli_prov_fail_bot',
            larkAppSecret: 'sec',
            brand: 'feishu',
            nativeOwnerSendEnabled: true,
          },
          owner: { openId: 'ou_owner_1', unionId: 'on_owner_1' },
          sessionId: 'sess_fail',
          target: { chatId: 'oc_group_fail' },
          text: 'Must never send without provenance',
          clientRequestId: `req-fail-${channel}`,
        }, {
          requestGrant: vi.fn(async () => ({
            ok: true as const,
            value: {
              tool: 'lark-cli' as const,
              unionId: 'on_owner_1',
              expiresAt: Date.now() + 600_000,
              variables: { LARKSUITE_CLI_APP_ID: 'cli_platform_app', LARKSUITE_CLI_USER_ACCESS_TOKEN: 'u-plat-tok' },
              grantedScopes: [NATIVE_OWNER_SEND_SCOPE],
            },
          })) as any,
          post: post as any,
          get: vi.fn(async () => ({ status: 200, json: { code: 0, data: { items: [], has_more: false } } })) as any,
          resolveUnionId: vi.fn(async () => 'on_owner_1'),
          provenanceDataDir,
          ...(provenanceLockMaxWaitMs !== undefined ? { provenanceLockMaxWaitMs } : {}),
        } as any));

    // 1. Unwritable path -> fail closed BEFORE POST (0 provider POSTs!).
    const unwritableOutcome = await invoke(unwritableDir);
    expect(unwritableOutcome).toMatchObject({
      ok: false,
      code: 'provenance_unavailable',
      providerAttempted: false,
    });
    expect(post).toHaveBeenCalledTimes(0);

    // 2. Genuine file lock timeout (held by live PID) -> fail closed BEFORE POST (0 provider POSTs!).
    const lockDir = makeTempDir(`botmux-prov-lock-${channel}-`);
    const lockPath = join(lockDir, 'owner-send-provenance.json.lock');
    writeFileSync(lockPath, String(process.pid), 'utf8');
    const lockOutcome = await invoke(lockDir, 60);
    expect(lockOutcome).toMatchObject({
      ok: false,
      code: 'provenance_unavailable',
      providerAttempted: false,
    });
    expect(post).toHaveBeenCalledTimes(0);

    // 3. Disk/write fault (`owner-send-provenance.json` is a directory -> EISDIR on atomic rename) -> 0 POSTs!
    const eisdirDir = makeTempDir(`botmux-prov-eisdir-${channel}-`);
    mkdirSync(join(eisdirDir, 'owner-send-provenance.json'), { recursive: true });
    const eisdirOutcome = await invoke(eisdirDir, 200);
    expect(eisdirOutcome).toMatchObject({
      ok: false,
      code: 'provenance_unavailable',
      providerAttempted: false,
    });
    expect(post).toHaveBeenCalledTimes(0);

    // 3b. Corrupt existing provenance file -> fails closed instead of wiping prior provenance!
    const corruptProvDir = makeTempDir(`botmux-prov-corrupt-${channel}-`);
    writeFileSync(join(corruptProvDir, 'owner-send-provenance.json'), '{corrupt-provenance', 'utf8');
    const corruptOutcome = await invoke(corruptProvDir, 200);
    expect(corruptOutcome).toMatchObject({
      ok: false,
      code: 'provenance_unavailable',
      providerAttempted: false,
    });
    expect(post).toHaveBeenCalledTimes(0);
    expect(readFileSync(join(corruptProvDir, 'owner-send-provenance.json'), 'utf8')).toBe('{corrupt-provenance');

    // 4. Recovery (remove held lock file) -> positive control succeeds with 1 POST and provenance recorded!
    rmSync(lockPath, { force: true });
    const recoveredOutcome = await invoke(lockDir, 500);
    expect(recoveredOutcome).toMatchObject({ ok: true, messageId: `om_recovered_${channel}` });
    expect(post).toHaveBeenCalledTimes(1);
    expect(isRecordedOwnerSendProvenance(
      lockDir,
      'oc_group_fail',
      { message_id: `om_recovered_${channel}` },
      { sender_type: 'user', sender_id: { union_id: 'on_owner_1' } },
      Date.now(),
      'cli_peer_bot',
    )).toBe(true);
  });

  it('rejects NativeOwnerSendService.confirmSend with 503 provenance_unavailable and 0 POSTs when provenance storage fails', async () => {
    const ledgerDir = makeTempDir('botmux-nos-svc-ledger-');
    const blockerParent = makeTempDir('botmux-nos-svc-block-');
    const blockerFile = join(blockerParent, 'file-blocker');
    writeFileSync(blockerFile, 'x', 'utf8');
    const unwritableProvDir = join(blockerFile, 'child');
    const post = vi.fn(async () => ({ status: 200, json: { code: 0, data: { message_id: 'om_never' } } }));
    const probeDeps: NativeOwnerSendProbeDeps = {
      fetchApplicationInfo: vi.fn(async () => ({
        ok: true as const,
        payload: { code: 0, data: { app: { scopes: [{ scope: NATIVE_OWNER_SEND_SCOPE, token_types: ['user'] }] } } },
      })),
      fetchApplicationScopes: vi.fn(async () => ({ ok: false as const })),
      lookupAppVersionReview: vi.fn(async () => ({ state: 'not_in_review' as const })),
      inspectTokenMetadata: vi.fn(() => ({
        exists: true,
        accessValid: true,
        refreshValid: true,
        hasScopeMetadata: true,
        missingRequiredScopes: [],
        explicitlyRequestedOnDemand: true,
        userName: 'Owner Tester',
      })),
      resolveToken: vi.fn(async () => ({ accessToken: 'u-tok', scopes: [NATIVE_OWNER_SEND_SCOPE] })),
      fetchUserInfo: vi.fn(async () => ({
        status: 200,
        json: { code: 0, data: { open_id: 'ou_owner_a', name: 'Owner Tester', tenant_key: 'tk_1' } },
      })),
      readBinding: vi.fn(() => null),
      probePlatform: vi.fn(async () => ({
        bound: false,
        endpointDeployed: false,
        larkUserScopesStatus: 'unknown',
        sendAsUserSupported: false,
        userAuthorizedSendAsUser: false,
        readGroupAsUserSupported: false,
        readP2pAsUserSupported: false,
      })),
    };
    const session: Session = {
      sessionId: 'sess_prov_block',
      chatId: 'oc_group_prov_block',
      chatType: 'group',
      rootMessageId: 'om_root_prov_block',
      larkAppId: 'cli_prov_svc',
      status: 'active',
    } as Session;
    const service = new NativeOwnerSendService({
      ledgerDataDir: ledgerDir,
      readBot: () => ({
        larkAppId: 'cli_prov_svc',
        larkAppSecret: 'sec',
        name: 'Sender Bot',
        brand: 'feishu',
        allowedUsers: ['ou_owner_a'],
        ownerOpenId: 'ou_owner_a',
        nativeOwnerSendEnabled: true,
      }),
      readOwner: () => ({ state: 'resolved', openId: 'ou_owner_a', unionId: 'on_owner_a', name: 'Owner Tester' }),
      findSession: id => (id === session.sessionId ? session : undefined),
      isSessionGroup: () => false,
      resolveChatMode: async () => 'group',
      fetchChatBotRosterPage: async () => ({ ok: true, page: { items: [], hasMore: false } }),
      probeCoordinator: new NativeOwnerSendProbeCoordinator(probeDeps, 30_000),
      probeDeps,
      readUserTokenEpoch: () => 1,
      privateBotDeps: {
        checkScopes: vi.fn(() => ({ state: 'ready', missingScopes: [] })) as any,
        resolveToken: vi.fn(async () => ({ accessToken: 'u-tok', scopes: [NATIVE_OWNER_SEND_SCOPE] })) as any,
        post: post as any,
        noteOutbound: vi.fn(),
        provenanceDataDir: unwritableProvDir,
      },
    });

    const preview = await service.createPreview(session.sessionId, {
      mode: 'reply_origin_topic',
      text: 'Must fail closed when provenance store cannot write',
    });
    await expect(service.confirmSend(session.sessionId, {
      confirmationToken: preview.confirmationToken,
      clientRequestId: preview.clientRequestId,
      payloadDigest: preview.payloadDigest,
    })).rejects.toMatchObject({
      code: 'provenance_unavailable',
      status: 503,
      details: { providerAttempted: false },
    });
    expect(post).toHaveBeenCalledTimes(0);
  });

  it('does not invoke beforeSend or noteOutbound when private-bot pre-POST provenance fails, and daemon IPC /confirm accepts >8 KB bodyText payloads', async () => {
    // 1. Private-bot provenance failure must happen BEFORE beforeSend and noteOutbound (no wedged delivery journal!).
    const blockerParent = makeTempDir('botmux-before-send-block-');
    const blockerFile = join(blockerParent, 'file-blocker');
    writeFileSync(blockerFile, 'x', 'utf8');
    const beforeSend = vi.fn();
    const noteOutbound = vi.fn();
    const post = vi.fn(async () => ({ status: 200, json: { code: 0, data: { message_id: 'om_never' } } }));
    const res = await sendOwnerTextViaPrivateBot({
      bot: { larkAppId: 'cli_order_check', larkAppSecret: 'sec', brand: 'feishu', nativeOwnerSendEnabled: true },
      openId: 'ou_owner_order',
      target: { chatId: 'oc_group_order' },
      text: 'Must fail before beforeSend',
      signature: '',
      clientRequestId: 'req-order-1',
      echo: { chatIds: ['oc_group_order'], owner: { openId: 'ou_owner_order' } },
      beforeSend,
    }, {
      checkScopes: vi.fn(() => ({ state: 'ready', missingScopes: [] })) as any,
      resolveToken: vi.fn(async () => ({ accessToken: 'u-tok', scopes: [NATIVE_OWNER_SEND_SCOPE] })) as any,
      post: post as any,
      noteOutbound,
      provenanceDataDir: join(blockerFile, 'child'),
    });
    expect(res).toMatchObject({ ok: false, code: 'provenance_unavailable', providerAttempted: false });
    expect(beforeSend).not.toHaveBeenCalled();
    expect(noteOutbound).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();

    // 2. Daemon IPC /confirm accepts 16 KB bodyText without tripping the old 8 KB readJsonBody cap.
    const ipcSecret = 'ipc-test-secret-large-confirm-body';
    setIpcAuthSecret(ipcSecret);
    setLarkAppId('cli_big_confirm_bot');
    vi.spyOn(botRegistry, 'getBot').mockImplementation(((appId: string) => ({
      config: { larkAppId: appId, larkAppSecret: 'sec', brand: 'feishu', allowedUsers: ['ou_owner_big'], ownerOpenId: 'ou_owner_big' },
      resolvedAllowedUsers: ['ou_owner_big'],
    })) as any);
    const handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
    openIpcHandles.push(handle);
    const path = '/api/sessions/sess_big_1/native-owner-send/confirm';
    const largeConfirmRes = await fetch(`http://127.0.0.1:${handle.port}${path}`, {
      method: 'POST',
      headers: daemonIpcAuthHeaders({
        secret: ipcSecret,
        port: handle.port,
        method: 'POST',
        path,
        headers: { 'content-type': 'application/json' },
      }),
      body: JSON.stringify({
        confirmationToken: 'a'.repeat(64),
        clientRequestId: 'nos_big_req_1',
        payloadDigest: 'b'.repeat(64),
        bodyText: 'X'.repeat(16 * 1024),
      }),
    });
    expect(largeConfirmRes.status).toBe(409);
    const largeConfirmBody = await largeConfirmRes.json() as { error?: string };
    expect(largeConfirmBody.error).toBe('confirmation_not_found');
  });
});
