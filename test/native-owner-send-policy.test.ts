import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  describeLegacyNativeOwnerSendCompat,
  evaluateNativeOwnerSendGate,
  parseNativeOwnerSendToggleBody,
  type NativeOwnerSendEntryPoint,
} from '../src/core/native-owner-send-policy.js';
import { sendOwnerTextViaPrivateBot } from '../src/core/owner-bot-user-send.js';
import {
  requestOwnerPlatformGrant,
  sendOwnerTextViaPlatform,
} from '../src/core/owner-platform-send.js';
import { StewardHostService, StewardRequestError } from '../src/core/steward/service.js';
import { sendSubstituteOwnerFinal, SubstituteOwnerSendError } from '../src/core/substitute-owner-reply.js';
import { validatePersonalSubstituteTargetBot } from '../src/core/personal-substitute-target-policy.js';
import { PersonalSubstituteNativeP2pPoller } from '../src/core/personal-substitute-native-p2p-poller.js';
import { loadBotConfigs } from '../src/bot-registry.js';

const ALL_ENTRIES: readonly NativeOwnerSendEntryPoint[] = [
  'dashboard_session',
  'steward',
  'personal_substitute_platform',
  'personal_substitute_private_bot',
  'private_bot_direct',
];

const tempDirs: string[] = [];

afterEach(() => {
  delete process.env.BOTS_CONFIG;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('nativeOwnerSendEnabled tri-state policy & server-side enforcement', () => {
  it('enforces tri-state semantics: unset keeps new features off while keeping legacy compat; false blocks all native scopes; true allows all', () => {
    expect(evaluateNativeOwnerSendGate({}, 'dashboard_session')).toEqual({
      allowed: false,
      code: 'native_owner_send_not_enabled',
    });
    for (const legacyEntry of ALL_ENTRIES.filter(entry => entry !== 'dashboard_session')) {
      expect(evaluateNativeOwnerSendGate({}, legacyEntry)).toEqual({ allowed: true });
    }
    for (const entry of ALL_ENTRIES) {
      expect(evaluateNativeOwnerSendGate({ nativeOwnerSendEnabled: false }, entry)).toEqual({
        allowed: false,
        code: 'native_owner_send_disabled',
      });
      expect(evaluateNativeOwnerSendGate({ nativeOwnerSendEnabled: true }, entry)).toEqual({ allowed: true });
    }

    expect(parseNativeOwnerSendToggleBody({ enabled: true })).toEqual({ ok: true, enabled: true });
    expect(parseNativeOwnerSendToggleBody({ enabled: false })).toEqual({ ok: true, enabled: false });
    expect(parseNativeOwnerSendToggleBody({ enabled: 'true' }).ok).toBe(false);
    expect(parseNativeOwnerSendToggleBody({ enabled: true, extra: 1 }).ok).toBe(false);
    expect(parseNativeOwnerSendToggleBody(null).ok).toBe(false);

    expect(describeLegacyNativeOwnerSendCompat(
      { larkAppId: 'cli_a', steward: { enabled: true } },
      { personalSubstitute: { enabled: true, targetBotAppId: 'cli_a', transport: 'platform', targets: [] } },
    )).toEqual({
      hasLegacyNativeFeatures: true,
      stewardEnabled: true,
      personalSubstitutePlatform: true,
      personalSubstitutePrivateBotP2p: false,
    });
    expect(describeLegacyNativeOwnerSendCompat(
      { larkAppId: 'cli_a' },
      { personalSubstitute: { enabled: true, targetBotAppId: 'cli_b', transport: 'platform', targets: [] } },
    ).hasLegacyNativeFeatures).toBe(false);
  });

  it('blocks direct private-Bot send_as_user when nativeOwnerSendEnabled is false without touching Feishu or other Bots', async () => {
    const postSpy = vi.fn(async () => ({ status: 200, json: { code: 0, data: { message_id: 'om_ok' } } }));
    const blocked = await sendOwnerTextViaPrivateBot({
      bot: {
        larkAppId: 'cli_blocked',
        larkAppSecret: 'sec_a',
        brand: 'feishu',
        nativeOwnerSendEnabled: false,
      },
      openId: 'ou_owner',
      target: { kind: 'chat', chatId: 'oc_group_1' },
      text: 'should not send',
      clientRequestId: 'req-blocked-1',
    }, {
      post: postSpy as any,
      provenanceDataDir: null,
    });

    expect(blocked).toEqual({
      ok: false,
      code: 'native_owner_send_disabled',
      providerAttempted: false,
    });
    expect(postSpy).not.toHaveBeenCalled();

    // Another Bot with nativeOwnerSendEnabled unset/true is completely unaffected.
    const otherBot = await sendOwnerTextViaPrivateBot({
      bot: {
        larkAppId: 'cli_other',
        larkAppSecret: 'sec_b',
        brand: 'feishu',
      },
      openId: 'ou_owner',
      target: { kind: 'chat', chatId: 'oc_group_1' },
      text: 'hello from other bot',
      clientRequestId: 'req-other-1',
    }, {
      checkScopes: vi.fn(() => ({ state: 'ready', missingScopes: [] })) as any,
      resolveToken: vi.fn(async () => ({ accessToken: 'u-tok', scopes: ['im:message.send_as_user'] })) as any,
      post: postSpy as any,
      provenanceDataDir: null,
    });

    expect(otherBot.ok).toBe(true);
    expect(postSpy).toHaveBeenCalledTimes(1);
  });

  it('blocks platform grant and platform send_as_user when nativeOwnerSendEnabled is false', async () => {
    const requestGrantSpy = vi.fn();
    const postSpy = vi.fn();
    const disabledBot = {
      larkAppId: 'cli_blocked',
      larkAppSecret: 'sec_a',
      brand: 'feishu' as const,
      nativeOwnerSendEnabled: false,
    };

    const grantBlocked = await requestOwnerPlatformGrant({
      bot: disabledBot,
      owner: { unionId: 'on_owner', openId: 'ou_owner' },
      sessionId: 'sess_plat_1',
    }, {
      requestGrant: requestGrantSpy as any,
    });
    expect(grantBlocked).toEqual({ ok: false, code: 'native_owner_send_disabled', providerAttempted: false });
    expect(requestGrantSpy).not.toHaveBeenCalled();

    const sendBlocked = await sendOwnerTextViaPlatform({
      bot: disabledBot,
      owner: { unionId: 'on_owner', openId: 'ou_owner' },
      sessionId: 'sess_plat_1',
      target: { chatId: 'oc_group_1' },
      text: 'blocked platform send',
      clientRequestId: 'plat-blocked-1',
    }, {
      requestGrant: requestGrantSpy as any,
      post: postSpy as any,
    });
    expect(sendBlocked).toEqual({
      ok: false,
      code: 'native_owner_send_disabled',
      providerAttempted: false,
    });
    expect(requestGrantSpy).not.toHaveBeenCalled();
    expect(postSpy).not.toHaveBeenCalled();
  });

  it('blocks StewardHostService send-as-owner with HTTP 403 when nativeOwnerSendEnabled is false', async () => {
    const sendPlatformSpy = vi.fn();
    const service = new StewardHostService({
      bot: () => ({
        larkAppId: 'cli_steward',
        larkAppSecret: 'sec',
        brand: 'feishu',
        steward: { enabled: true, chatId: 'oc_steward_chat' },
        nativeOwnerSendEnabled: false,
      }),
      owner: () => ({ openId: 'ou_owner', unionId: 'on_owner' }),
      localMachineId: () => 'mach_1',
      listLocalSessions: async () => [],
      readLocalSessionMessages: async () => ({ status: 200, body: {} }),
      platformCredentialsUrl: () => null,
      send: sendPlatformSpy as any,
    });

    let caught: unknown;
    try {
      await service.sendAsOwner(
        {
          action: 'send-as-owner',
          chatId: 'oc_group_1',
          text: 'steward owner send',
          clientRequestId: 'st-blocked-1',
        },
        {
          sessionId: 'sess_st_1',
          chatId: 'oc_steward_chat',
          sessionOwner: { openId: 'ou_owner', unionId: 'on_owner' },
          assertCurrent: () => {},
        },
      );
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(StewardRequestError);
    expect((caught as StewardRequestError).status).toBe(403);
    expect((caught as StewardRequestError).code).toBe('native_owner_send_disabled');
    expect(sendPlatformSpy).not.toHaveBeenCalled();
  });

  it('blocks Personal Substitute platform and private-Bot native replies when switch is false while leaving imUserBridge plugin unaffected', async () => {
    const platformPost = vi.fn();
    const privateBotPost = vi.fn();
    const pluginSend = vi.fn(async () => ({ ok: true, result: { messageId: 'om_plugin_sent' }, pluginId: 'im-user-bridge' }));

    const baseBot = {
      larkAppId: 'cli_sub',
      larkAppSecret: 'sec',
      brand: 'feishu' as const,
      nativeOwnerSendEnabled: false,
    };

    // 1. Platform transport -> blocked with native_owner_send_disabled, ZERO outbound calls.
    await expect(sendSubstituteOwnerFinal({
      bot: baseBot,
      global: {
        personalSubstitute: {
          enabled: true,
          targetBotAppId: 'cli_sub',
          transport: 'platform',
          targets: [{ openId: 'ou_owner', unionId: 'on_owner' }],
        },
      },
      sessionId: 'sess_sub_plat',
      chatId: 'oc_group_1',
      target: { chatId: 'oc_group_1' },
      text: 'platform substitute reply',
      clientRequestId: 'sub-plat-1',
      ownerPolicy: {
        personal: true,
        targetBotAppId: 'cli_sub',
        transport: 'platform',
        personalOwner: { openId: 'ou_owner', unionId: 'on_owner' },
      },
      platform: { post: platformPost as any },
    })).rejects.toSatisfy((err: unknown) => err instanceof SubstituteOwnerSendError && err.code === 'native_owner_send_disabled');
    expect(platformPost).not.toHaveBeenCalled();

    // 2. Private-bot native P2P transport -> blocked with native_owner_send_disabled, ZERO outbound calls.
    await expect(sendSubstituteOwnerFinal({
      bot: baseBot,
      global: {
        personalSubstitute: {
          enabled: true,
          targetBotAppId: 'cli_sub',
          transport: 'plugin',
          nativeP2pEnabled: true,
          enableDm: true,
          targets: [{ openId: 'ou_owner' }],
        },
      },
      sessionId: 'sess_sub_p2p',
      chatId: 'oc_p2p_1',
      target: { chatId: 'oc_p2p_1' },
      text: 'private-bot substitute reply',
      clientRequestId: 'sub-priv-1',
      ownerPolicy: {
        personal: true,
        targetBotAppId: 'cli_sub',
        transport: 'private-bot',
        personalOwner: { openId: 'ou_owner' },
      },
      privateBot: { post: privateBotPost as any, provenanceDataDir: null },
    })).rejects.toSatisfy((err: unknown) => err instanceof SubstituteOwnerSendError && err.code === 'native_owner_send_disabled');
    expect(privateBotPost).not.toHaveBeenCalled();

    // 3. Plugin transport (imUserBridge) is NOT governed by the native send_as_user switch.
    const pluginRes = await sendSubstituteOwnerFinal({
      bot: baseBot,
      global: {
        personalSubstitute: {
          enabled: true,
          targetBotAppId: 'cli_sub',
          transport: 'plugin',
          targets: [{ openId: 'ou_owner' }],
        },
      },
      sessionId: 'sess_sub_plugin',
      chatId: 'oc_group_1',
      target: { chatId: 'oc_group_1' },
      text: 'plugin substitute reply',
      clientRequestId: 'sub-plugin-1',
      ownerPolicy: {
        personal: true,
        targetBotAppId: 'cli_sub',
        transport: 'plugin',
        personalOwner: { openId: 'ou_owner' },
      },
      gateway: {
        send: pluginSend,
        listSenders: async () => [{ pluginId: 'im-user-bridge', ready: true }],
      } as any,
    });
    expect(pluginRes.messageId).toBe('om_plugin_sent');
    expect(pluginSend).toHaveBeenCalledTimes(1);
  });

  it('rejects Personal Substitute target policy for platform/nativeP2p when target Bot disables nativeOwnerSendEnabled, while allowing plugin transport', () => {
    const disabledBot = {
      larkAppId: 'cli_sub',
      larkAppSecret: 'sec',
      cliId: 'claude-code',
      model: 'fixture',
      nativeOwnerSendEnabled: false,
      allowedUsers: ['ou_owner'],
    } as any;

    const platformRejected = validatePersonalSubstituteTargetBot(disabledBot, {
      enabled: true,
      targetBotAppId: 'cli_sub',
      transport: 'platform',
      targets: [{ openId: 'ou_owner', unionId: 'on_owner' }],
    });
    expect(platformRejected).toEqual({ ok: false, error: 'native_owner_send_disabled' });

    const p2pRejected = validatePersonalSubstituteTargetBot(disabledBot, {
      enabled: true,
      targetBotAppId: 'cli_sub',
      transport: 'plugin',
      enableDm: true,
      nativeP2pEnabled: true,
      targets: [{ openId: 'ou_owner' }],
    });
    expect(p2pRejected).toEqual({ ok: false, error: 'native_owner_send_disabled' });

    const pluginAllowed = validatePersonalSubstituteTargetBot(disabledBot, {
      enabled: true,
      targetBotAppId: 'cli_sub',
      transport: 'plugin',
      nativeP2pEnabled: false,
      targets: [{ openId: 'ou_owner' }],
    });
    expect(pluginAllowed).toEqual({ ok: true });

    const pluginGroupOnlyAllowed = validatePersonalSubstituteTargetBot(disabledBot, {
      enabled: true,
      targetBotAppId: 'cli_sub',
      transport: 'plugin',
      enableDm: false,
      nativeP2pEnabled: false,
      targets: [{ openId: 'ou_owner' }],
    });
    expect(pluginGroupOnlyAllowed).toEqual({ ok: true });
  });

  it('stops PersonalSubstituteNativeP2pPoller when target Bot has nativeOwnerSendEnabled set to false', async () => {
    const getSpy = vi.fn();
    const poller = new PersonalSubstituteNativeP2pPoller({
      larkAppId: 'cli_sub_p2p',
      readMode: () => ({
        enabled: true,
        personal: true,
        targetBotAppId: 'cli_sub_p2p',
        enableDm: true,
        nativeP2pEnabled: true,
        targets: [{ openId: 'ou_owner' }],
      } as any),
      bot: () => ({
        larkAppId: 'cli_sub_p2p',
        larkAppSecret: 'sec',
        brand: 'feishu',
        nativeOwnerSendEnabled: false,
      }),
      deliver: vi.fn(async () => {}),
      get: getSpy as any,
    });

    await poller.reconcile();
    const authRes = await (poller as any).authorize(
      { owner: { openId: 'ou_owner' } },
      new AbortController().signal,
    );
    expect(authRes).toBeUndefined();
    expect(getSpy).not.toHaveBeenCalled();
    poller.stop();
  });

  it('parses nativeOwnerSendEnabled cleanly from bots.json without affecting sibling Bots', () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-nos-botsjson-'));
    tempDirs.push(dir);
    const filePath = join(dir, 'bots.json');
    writeFileSync(filePath, JSON.stringify([
      { larkAppId: 'cli_one', larkAppSecret: 's1', nativeOwnerSendEnabled: true },
      { larkAppId: 'cli_two', larkAppSecret: 's2', nativeOwnerSendEnabled: false },
      { larkAppId: 'cli_three', larkAppSecret: 's3' },
      { larkAppId: 'cli_four', larkAppSecret: 's4', nativeOwnerSendEnabled: 'invalid' },
    ]), 'utf8');

    process.env.BOTS_CONFIG = filePath;
    const loaded = loadBotConfigs();
    expect(loaded.find(b => b.larkAppId === 'cli_one')?.nativeOwnerSendEnabled).toBe(true);
    expect(loaded.find(b => b.larkAppId === 'cli_two')?.nativeOwnerSendEnabled).toBe(false);
    expect(loaded.find(b => b.larkAppId === 'cli_three')?.nativeOwnerSendEnabled).toBeUndefined();
    expect(loaded.find(b => b.larkAppId === 'cli_four')?.nativeOwnerSendEnabled).toBeUndefined();
  });
});
