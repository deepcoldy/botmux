import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  computeInboundRateLimitBackoffMs,
  createPersonalSubstituteInboundDelivery,
  PersonalSubstituteInboundPoller,
  PersonalSubstituteMessageDedupLedger,
} from '../src/core/personal-substitute-inbound.js';
import {
  composeEffectiveSubstituteMode,
  evaluatePersonalSubstituteGate,
  type EffectivePersonalSubstituteMode,
} from '../src/core/personal-substitute-runtime.js';
import type { PersonalSubstituteGlobalConfig } from '../src/core/personal-substitute-config.js';
import { inboundPolicy } from '../src/core/personal-substitute-inbound-source.js';
import { isPluginEnabledAnywhere, tryReadBotsForPluginRefresh } from '../src/core/plugins/effective.js';
import { parseBotConfigsJson } from '../src/setup/bot-config-editor.js';
import { materializePlugin, readMaterializedPlugin } from '../src/core/plugins/materializer.js';
import { upsertInstalledPlugin } from '../src/services/plugin-registry-store.js';
import type { ImUserBridgeGateway } from '../src/core/plugins/im-user-bridge/gateway.js';
import type { ImUserBridgeInboundMessage } from '../src/core/plugins/im-user-bridge/protocol.js';

const NOW = Date.parse('2026-12-30T10:00:00.000Z');
const LEGACY = {
  enabled: true,
  targets: [{ openId: 'ou_owner', userId: 'owner-user', name: 'Owner' }],
  replyAsOwner: true,
  readOnlyTools: true,
};

function makeMode(patch: Partial<PersonalSubstituteGlobalConfig> = {}): EffectivePersonalSubstituteMode {
  return composeEffectiveSubstituteMode('cli_target', LEGACY, {
    enabled: true,
    targetBotAppId: 'cli_target',
    targets: [{ openId: 'ou_owner', name: 'Owner' }],
    triggerPrefixes: ['/ai'],
    ...patch,
  }) as EffectivePersonalSubstituteMode;
}

function makeMessage(patch: Partial<ImUserBridgeInboundMessage> = {}): ImUserBridgeInboundMessage {
  return {
    eventId: 'evt-1',
    providerMessageId: '80001',
    openMessageId: 'om_trigger',
    chatId: 'oc_group',
    providerChatId: 'oc_group',
    openChatId: 'oc_group',
    chatType: 'group',
    chatMode: 'group',
    isExternal: false,
    sender: { openId: 'ou_colleague', name: 'Colleague', senderType: 'user', isSelf: false },
    mentions: [{ openId: 'ou_owner', name: 'Owner', isSelf: true }],
    text: '@Owner /ai hello',
    hasAttachments: false,
    createdAtMs: NOW,
    ...patch,
  };
}

describe('group unprefixed owner misfire guard', () => {
  it('blocks unprefixed ordinary owner speech in nativeGroup and plugin-bridge groups while preserving prefixed questions', () => {
    const nativeGroupMode = makeMode({
      transport: 'platform',
      enableGroup: true,
      requireMention: false,
      groupRequirePrefix: false,
      triggerPrefixes: ['/ai'],
    });
    const nativeBridge = {
      external: false,
      chatMode: 'group' as const,
      nativeGroup: true as const,
    };

    // Owner ordinary unprefixed message in nativeGroup must be rejected as sender_ignored.
    expect(evaluatePersonalSubstituteGate({
      mode: nativeGroupMode,
      chatType: 'group',
      chatId: 'oc_group',
      bridge: nativeBridge,
      sender: { openId: 'ou_owner', senderType: 'user', isSelf: true },
      text: '今天下午三点开会',
      targetMentioned: false,
      manualPaused: false,
      now: NOW,
    })).toMatchObject({ ok: false, reason: 'sender_ignored' });

    // Even with dutyMode or trustedSenderOpenIds or self-mention, unprefixed owner speech stays blocked.
    expect(evaluatePersonalSubstituteGate({
      mode: makeMode({
        transport: 'platform',
        requireMention: true,
        groupRequirePrefix: true,
        trustedSenderOpenIds: ['ou_owner'],
        dutyMode: { enabled: true, allowMentionWithoutPrefix: true },
      }),
      chatType: 'group',
      chatId: 'oc_group',
      bridge: nativeBridge,
      sender: { openId: 'ou_owner', senderType: 'user', isSelf: true },
      text: '同步一下进展',
      targetMentioned: true,
      manualPaused: false,
      now: NOW,
    })).toMatchObject({ ok: false, reason: 'sender_ignored' });

    // Owner explicit prefixed question in nativeGroup still works.
    expect(evaluatePersonalSubstituteGate({
      mode: nativeGroupMode,
      chatType: 'group',
      chatId: 'oc_group',
      bridge: nativeBridge,
      sender: { openId: 'ou_owner', senderType: 'user', isSelf: true },
      text: '/ai 帮我总结会议纪要',
      targetMentioned: false,
      manualPaused: false,
      now: NOW,
    })).toMatchObject({ ok: true, promptText: '帮我总结会议纪要', explicitPrefix: true });

    // Colleague unprefixed message in nativeGroup when requireMention=false & groupRequirePrefix=false still works.
    expect(evaluatePersonalSubstituteGate({
      mode: nativeGroupMode,
      chatType: 'group',
      chatId: 'oc_group',
      bridge: nativeBridge,
      sender: { openId: 'ou_colleague', senderType: 'user', isSelf: false },
      text: '请帮我查一下接口',
      targetMentioned: false,
      manualPaused: false,
      now: NOW,
    })).toMatchObject({ ok: true, promptText: '请帮我查一下接口', explicitPrefix: false });

    // Non-platform plugin bridge group also blocks unprefixed owner speech.
    const pluginMode = makeMode({
      transport: 'plugin',
      requireMention: false,
      groupRequirePrefix: false,
      triggerPrefixes: ['/ai'],
    });
    expect(evaluatePersonalSubstituteGate({
      mode: pluginMode,
      chatType: 'group',
      chatId: 'oc_group',
      bridge: { external: false, chatMode: 'group' },
      sender: { openId: 'ou_owner', senderType: 'user', isSelf: true },
      text: '普通群聊消息',
      targetMentioned: false,
      manualPaused: false,
      now: NOW,
    })).toMatchObject({ ok: false, reason: 'sender_ignored' });

    // Bare platformPlugin group rejects forged isSelf even when openId differs.
    const bareGroupMode = makeMode({
      transport: 'platform',
      inboundTransport: 'plugin',
      groupRequirePrefix: false,
      triggerPrefixes: ['/ai'],
    });
    expect(evaluatePersonalSubstituteGate({
      mode: bareGroupMode,
      chatType: 'group',
      chatId: 'oc_group',
      bridge: { external: false, chatMode: 'group', leadingMention: true, unprefixedRequest: true },
      sender: { openId: 'ou_other', senderType: 'user', isSelf: true },
      text: '普通消息',
      targetMentioned: true,
      manualPaused: false,
      now: NOW,
    })).toMatchObject({ ok: false, reason: 'sender_ignored' });
  });

  it('preserves bare self-chat DM, owner bang trigger, and group pause commands alongside the owner misfire guard', async () => {
    const selfMode = makeMode({
      transport: 'platform',
      inboundTransport: 'plugin',
      enableDm: true,
      dmRequirePrefix: false,
      groupRequirePrefix: false,
      ownerSendSignature: 'AI回答',
      ownerBangChats: ['oc_bang'],
      pauseCommand: '/pause',
    });
    // Self-chat unprefixed still admitted.
    expect(evaluatePersonalSubstituteGate({
      mode: selfMode,
      chatType: 'p2p',
      chatId: 'oc_self',
      bridge: {
        external: false,
        chatMode: 'direct',
        unprefixedRequest: true,
        ownerSelfChat: { chatId: 'oc_self', peerOpenId: 'ou_owner' },
      },
      sender: { openId: 'ou_owner', senderType: 'user', isSelf: true },
      text: '查一下今天日程',
      targetMentioned: false,
      manualPaused: false,
      now: NOW,
    })).toMatchObject({ ok: true, promptText: '查一下今天日程' });

    // Owner bang trigger in configured ownerBangChats still admitted without mention or configured prefix.
    const bangMode = makeMode({
      transport: 'platform',
      ownerBangChats: ['oc_bang'],
    });
    expect(evaluatePersonalSubstituteGate({
      mode: bangMode,
      chatType: 'group',
      chatId: 'oc_bang',
      sender: { openId: 'ou_owner', senderType: 'user', isSelf: true },
      text: '!帮我看下这个群里的报错',
      targetMentioned: false,
      manualPaused: false,
      now: NOW,
    })).toMatchObject({ ok: true, ownerBang: true, promptText: '帮我看下这个群里的报错' });

    // Owner pause command in bridged group still updates pause state without triggering handleNewTopic.
    const setPaused = vi.fn();
    const handleNewTopic = vi.fn(async () => {});
    const deliver = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_target',
      resolveMode: () => selfMode,
      ownsSession: () => false,
      handleNewTopic,
      handleThreadReply: handleNewTopic,
      admissionDeps: {
        dedup: new PersonalSubstituteMessageDedupLedger(),
        now: () => NOW,
        isPaused: () => false,
        setPaused,
      },
    });
    await deliver(makeMessage({
      chatMode: 'topic',
      rootMessageId: 'om_root',
      sender: { openId: 'ou_owner', senderType: 'user', isSelf: true },
      mentions: [],
      text: '/pause',
    }), {
      pluginId: 'reader',
      self: { openId: 'ou_owner' },
      effectivePolicy: inboundPolicy(selfMode.personalSubstitute),
    });
    expect(setPaused).toHaveBeenCalledWith(['oc_group'], true);
    expect(handleNewTopic).not.toHaveBeenCalled();
  });
});

describe('materialized.json refresh when plugin is enabled only on a single Bot', () => {
  let prevHome: string | undefined;
  let tmpHome = '';

  beforeEach(() => {
    prevHome = process.env.BOTMUX_HOME;
    tmpHome = mkdtempSync(join(tmpdir(), 'botmux-materialize-single-bot-'));
    process.env.BOTMUX_HOME = tmpHome;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.BOTMUX_HOME;
    else process.env.BOTMUX_HOME = prevHome;
    rmSync(tmpHome, { recursive: true, force: true });
  });

  it('detects single-Bot plugin enablement symmetrically with global enablement and skips lazy bot load when global matches', () => {
    const loadBots = vi.fn(() => [{ plugins: ['only-bot-plugin'] }]);
    expect(isPluginEnabledAnywhere('global-plugin', { plugins: ['global-plugin'] }, loadBots)).toBe(true);
    expect(loadBots).not.toHaveBeenCalled();

    expect(isPluginEnabledAnywhere('only-bot-plugin', { plugins: [] }, loadBots)).toBe(true);
    expect(loadBots).toHaveBeenCalledTimes(1);

    expect(isPluginEnabledAnywhere('unused-plugin', { plugins: [] }, [{ plugins: ['other'] }])).toBe(false);
  });

  it('P1-3: warns and returns empty list instead of throwing/exiting when bots.json is corrupt during post-install refresh', () => {
    const missingPath = join(tmpHome, 'missing-bots.json');
    const warn = vi.fn();
    expect(tryReadBotsForPluginRefresh(missingPath, parseBotConfigsJson, warn)).toEqual([]);
    expect(warn).not.toHaveBeenCalled();

    const corruptPath = join(tmpHome, 'bots.json');
    writeFileSync(corruptPath, '{not-valid-json');
    expect(isPluginEnabledAnywhere(
      'only-bot-plugin',
      { plugins: [] },
      () => tryReadBotsForPluginRefresh(corruptPath, parseBotConfigsJson, warn),
    )).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain(corruptPath);

    writeFileSync(corruptPath, JSON.stringify([{
      larkAppId: 'cli_single_bot',
      larkAppSecret: 'fixture-secret',
      cliId: 'claude-code',
      plugins: ['only-bot-plugin'],
    }]));
    expect(isPluginEnabledAnywhere(
      'only-bot-plugin',
      { plugins: [] },
      () => tryReadBotsForPluginRefresh(corruptPath, parseBotConfigsJson, warn),
    )).toBe(true);
  });

  it('refreshes materialized.json on upgrade when a plugin is enabled only in bots.json', () => {
    const installDir = join(tmpHome, 'installed', 'inbound-reader');
    mkdirSync(installDir, { recursive: true });
    writeFileSync(join(installDir, 'package.json'), JSON.stringify({ name: 'inbound-reader', version: '0.2.1' }));

    upsertInstalledPlugin({
      id: 'inbound-reader',
      packageName: 'botmux-plugin-inbound-reader',
      version: '0.2.1',
      source: { type: 'local', spec: installDir },
      installDir,
      installedAt: '2026-12-30T00:00:00.000Z',
      manifest: { schemaVersion: 1, id: 'inbound-reader', displayName: 'Reader', service: { mode: 'auto' } },
      contributions: {
        imUserBridge: {
          schemaVersion: 1,
          platforms: ['lark'],
          capabilities: ['status', 'inbound', 'react'],
          endpoints: { status: '/status', inboundPoll: '/inbound/poll', react: '/react' },
        },
      },
    });
    materializePlugin('inbound-reader');
    expect(readMaterializedPlugin('inbound-reader')?.imUserBridge?.capabilities).toEqual(['status', 'inbound', 'react']);

    // Upgrade to v0.3.0 (pure ["status", "inbound"], react removed) while plugin is ONLY in bots[0].plugins.
    upsertInstalledPlugin({
      id: 'inbound-reader',
      packageName: 'botmux-plugin-inbound-reader',
      version: '0.3.0',
      source: { type: 'local', spec: installDir },
      installDir,
      installedAt: '2026-12-30T01:00:00.000Z',
      manifest: { schemaVersion: 1, id: 'inbound-reader', displayName: 'Reader', service: { mode: 'auto' } },
      contributions: {
        imUserBridge: {
          schemaVersion: 1,
          platforms: ['lark'],
          capabilities: ['status', 'inbound'],
          endpoints: { status: '/status', inboundPoll: '/inbound/poll' },
        },
      },
    });

    if (isPluginEnabledAnywhere('inbound-reader', { plugins: [] }, [{ plugins: ['inbound-reader'] }])) {
      materializePlugin('inbound-reader');
    }
    expect(readMaterializedPlugin('inbound-reader')?.imUserBridge?.capabilities).toEqual(['status', 'inbound']);
  });
});

describe('inbound poller /status cache and rate-limit backoff hardening', () => {
  it('computes jittered rate-limit backoff >= 5s up to 60s and honors larger server retryAfterMs', () => {
    expect(computeInboundRateLimitBackoffMs(1, undefined, () => 0)).toBe(5_000);
    expect(computeInboundRateLimitBackoffMs(1, undefined, () => 1)).toBe(6_250);
    expect(computeInboundRateLimitBackoffMs(2, undefined, () => 0)).toBe(10_000);
    expect(computeInboundRateLimitBackoffMs(3, undefined, () => 0)).toBe(20_000);
    expect(computeInboundRateLimitBackoffMs(4, undefined, () => 0)).toBe(40_000);
    expect(computeInboundRateLimitBackoffMs(5, undefined, () => 0)).toBe(60_000);
    expect(computeInboundRateLimitBackoffMs(8, undefined, () => 1)).toBe(60_000);

    // Server retryAfterMs larger than backoff wins; smaller retryAfterMs cannot shrink below >= 5s backoff.
    expect(computeInboundRateLimitBackoffMs(1, 25_000, () => 0)).toBe(25_000);
    expect(computeInboundRateLimitBackoffMs(1, 90_000, () => 0)).toBe(90_000);
    expect(computeInboundRateLimitBackoffMs(1, 1_500, () => 0)).toBe(5_000);
  });

  it('caches /status selection across healthy polls within TTL and invalidates on expiry, config change, error, and stop', async () => {
    let nowMs = NOW;
    let enabled = ['reader'];
    let pollCalls = 0;
    const pureInboundBridge = {
      pluginId: 'reader',
      ready: true,
      authenticated: true,
      // Pure ["status", "inbound"] plugin without "react" capability.
      capabilities: ['status', 'inbound'] as const,
    };
    const gateway = {
      probeStatus: vi.fn(async () => ({ platform: 'lark', available: true, bridges: [pureInboundBridge] })),
      pollInbound: vi.fn(async (_platform: string, _req: any, opts: any) => {
        pollCalls += 1;
        if (pollCalls <= 3) {
          nowMs += 10_000; // 10s, 20s, 30s — still within 45s TTL
          return { ok: true, status: 200, pluginId: 'reader', result: { ok: true, platform: 'lark', cursor: `c-${pollCalls}`, self: { openId: 'ou_owner' }, messages: [] } };
        }
        if (pollCalls === 4) {
          nowMs += 20_000; // crosses 45s TTL before poll 5
          return { ok: true, status: 200, pluginId: 'reader', result: { ok: true, platform: 'lark', cursor: 'c-4', self: { openId: 'ou_owner' }, messages: [] } };
        }
        if (pollCalls === 5) {
          // Error must immediately invalidate cache before poll 6.
          return { ok: false, status: 503, code: 'inbound_unavailable', message: 'transient' };
        }
        return new Promise<any>(resolve => opts.signal.addEventListener('abort', () => {
          resolve({ ok: false, status: 504, code: 'plugin_im_user_bridge_timeout', message: 'aborted' });
        }, { once: true }));
      }),
    } as unknown as ImUserBridgeGateway;

    const poller = new PersonalSubstituteInboundPoller({
      larkAppId: 'cli_target',
      readConfig: () => ({
        enabled: true, targetBotAppId: 'cli_target', transport: 'platform', inboundTransport: 'plugin',
        targets: [{ openId: 'ou_owner' }],
      }),
      enabledPluginIds: () => enabled,
      gateway,
      deliver: async () => {},
      now: () => nowMs,
      statusCacheTtlMs: 45_000,
      reconcileIntervalMs: 60_000,
      sleep: async () => true,
    });
    poller.start();
    try {
      await vi.waitFor(() => expect(pollCalls).toBe(6));
      // Poll 1..4 reused the 1st probeStatus; poll 5 re-probed after TTL expiry; poll 6 re-probed after poll 5 error.
      expect(gateway.probeStatus).toHaveBeenCalledTimes(3);

      // Config generation change invalidates cache immediately even within TTL.
      enabled = ['reader', 'extra'];
      poller.reconcile();
      await vi.waitFor(() => expect(gateway.probeStatus).toHaveBeenCalledTimes(4));
    } finally {
      await poller.stop();
    }
  });

  it('respects retryAfterMs, escalates across interleaved empty 200 polls, and decays only after sustained healthy window', async () => {
    let nowMs = NOW;
    let pollCalls = 0;
    const sleeps: number[] = [];
    const gateway = {
      probeStatus: vi.fn(async () => ({
        platform: 'lark',
        available: true,
        bridges: [{ pluginId: 'reader', ready: true, authenticated: true, capabilities: ['status', 'inbound'] }],
      })),
      pollInbound: vi.fn(async (_platform: string, _req: any, opts: any) => {
        pollCalls += 1;
        // 1: rate limited with server retryAfterMs = 12_000 (beats 5_000 base)
        if (pollCalls === 1) {
          return { ok: false, status: 503, code: 'inbound_rate_limited', message: 'limited', retryAfterMs: 12_000 };
        }
        // 2: single empty 200 (plugin search cooldown) — must NOT zero rateLimitFailures!
        if (pollCalls === 2) {
          nowMs += 5_000;
          return { ok: true, status: 200, pluginId: 'reader', result: { ok: true, platform: 'lark', cursor: 'c-2', self: { openId: 'ou_owner' }, messages: [] } };
        }
        // 3: second rate limit (no retryAfterMs) -> must escalate to step 2 (10_000), NOT reset to 5_000!
        if (pollCalls === 3) {
          return { ok: false, status: 429, code: 'inbound_rate_limited', message: 'limited again' };
        }
        // 4, 5, 6: three consecutive healthy 200 polls spanning >= 60s -> decays rateLimitFailures 2 -> 1!
        if (pollCalls >= 4 && pollCalls <= 6) {
          nowMs += 25_000;
          return { ok: true, status: 200, pluginId: 'reader', result: { ok: true, platform: 'lark', cursor: `c-${pollCalls}`, self: { openId: 'ou_owner' }, messages: [] } };
        }
        // 7: rate limit after decay from 2 -> 1 -> escalates 1 -> 2 (10_000, not step 3 = 20_000)
        if (pollCalls === 7) {
          return { ok: false, status: 503, code: 'inbound_rate_limited', message: 'limited post-decay' };
        }
        return new Promise<any>(resolve => opts.signal.addEventListener('abort', () => {
          resolve({ ok: false, status: 504, code: 'plugin_im_user_bridge_timeout', message: 'aborted' });
        }, { once: true }));
      }),
    } as unknown as ImUserBridgeGateway;

    const poller = new PersonalSubstituteInboundPoller({
      larkAppId: 'cli_target',
      readConfig: () => ({
        enabled: true, targetBotAppId: 'cli_target', transport: 'platform', inboundTransport: 'plugin',
        targets: [{ openId: 'ou_owner' }],
      }),
      enabledPluginIds: () => ['reader'],
      gateway,
      deliver: async () => {},
      now: () => nowMs,
      random: () => 0, // deterministic jitter floor
      reconcileIntervalMs: 60_000,
      sleep: async ms => {
        sleeps.push(ms);
        nowMs += ms;
        return true;
      },
    });
    poller.start();
    try {
      await vi.waitFor(() => expect(sleeps).toHaveLength(3));
      expect(sleeps).toEqual([12_000, 10_000, 10_000]);
    } finally {
      await poller.stop();
    }
  });

  it('P1-1: caps rateLimitFailures at 5 and measures the 60s healthy decay window AFTER backoff sleep completes', async () => {
    let nowMs = NOW;
    let pollCalls = 0;
    const sleeps: number[] = [];
    const gateway = {
      probeStatus: vi.fn(async () => ({
        platform: 'lark',
        available: true,
        bridges: [{ pluginId: 'reader', ready: true, authenticated: true, capabilities: ['status', 'inbound'] }],
      })),
      pollInbound: vi.fn(async (_platform: string, _req: any, opts: any) => {
        pollCalls += 1;
        // Polls 1..8: 8 consecutive 429s — rateLimitFailures must cap at 5 (60_000ms), NOT climb to 8!
        if (pollCalls <= 8) {
          return { ok: false, status: 429, code: 'inbound_rate_limited', message: 'limited' };
        }
        // Polls 9..11: immediately after waking from the 60_000ms sleep, 3 quick empty 200s
        // only 1s apart (total 3s after backoff finished) -> must NOT prematurely decay!
        if (pollCalls <= 11) {
          nowMs += 1_000;
          return { ok: true, status: 200, pluginId: 'reader', result: { ok: true, platform: 'lark', cursor: `c-${pollCalls}`, self: { openId: 'ou_owner' }, messages: [] } };
        }
        // Poll 12: another 429 -> still at cap 5 (60_000ms), proving the 60s backoff sleep itself did not count as healthy time.
        if (pollCalls === 12) {
          return { ok: false, status: 429, code: 'inbound_rate_limited', message: 'still limited' };
        }
        // Polls 13..18: two full 60s post-backoff healthy windows (3 polls * 25s each = 75s per window)
        // -> decays 5 -> 4 -> 3! (If uncapped at 8, 2 windows would only decay 8 -> 6.)
        if (pollCalls <= 18) {
          nowMs += 25_000;
          return { ok: true, status: 200, pluginId: 'reader', result: { ok: true, platform: 'lark', cursor: `c-${pollCalls}`, self: { openId: 'ou_owner' }, messages: [] } };
        }
        // Poll 19: 429 after decaying 5 -> 3 escalates 3 -> 4 (40_000ms, proving cap at 5!).
        if (pollCalls === 19) {
          return { ok: false, status: 429, code: 'inbound_rate_limited', message: 'post-decay' };
        }
        return new Promise<any>(resolve => opts.signal.addEventListener('abort', () => {
          resolve({ ok: false, status: 504, code: 'plugin_im_user_bridge_timeout', message: 'aborted' });
        }, { once: true }));
      }),
    } as unknown as ImUserBridgeGateway;

    const poller = new PersonalSubstituteInboundPoller({
      larkAppId: 'cli_target',
      readConfig: () => ({
        enabled: true, targetBotAppId: 'cli_target', transport: 'platform', inboundTransport: 'plugin',
        targets: [{ openId: 'ou_owner' }],
      }),
      enabledPluginIds: () => ['reader'],
      gateway,
      deliver: async () => {},
      now: () => nowMs,
      random: () => 0,
      reconcileIntervalMs: 60_000,
      sleep: async ms => {
        sleeps.push(ms);
        nowMs += ms;
        return true;
      },
    });
    poller.start();
    try {
      await vi.waitFor(() => expect(sleeps).toHaveLength(10));
      expect(sleeps).toEqual([
        5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000, 60_000,
        60_000, // poll 12: quick empty 200s right after 60s sleep did NOT trigger premature decay
        40_000, // poll 19: capped at 5 -> decayed 5->4->3 -> escalated to 4 (40s)
      ]);
    } finally {
      await poller.stop();
    }
  });
});
