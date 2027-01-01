import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PersonalSubstituteNativeGroupPoller } from '../src/core/personal-substitute-native-group-poller.js';
import { PersonalSubstituteNativeGroupMembership } from '../src/core/personal-substitute-native-group-membership.js';
import { PersonalSubstituteNativeP2pStore } from '../src/services/personal-substitute-native-p2p-store.js';
import { nativeP2pAdmissionWrite } from '../src/core/personal-substitute-native-p2p-admission.js';
import { GROUP_MSG_GET_AS_USER_OAUTH_SCOPES } from '../src/utils/lark-scope-catalog.js';
import { composeEffectiveSubstituteMode, type EffectiveSubstituteMode } from '../src/core/personal-substitute-runtime.js';
import {
  createPersonalSubstituteInboundDelivery,
  PersonalSubstituteMessageDedupLedger,
} from '../src/core/personal-substitute-inbound.js';
import type { ImUserBridgeInboundMessage } from '../src/core/plugins/im-user-bridge/protocol.js';
import {
  hasNativeP2pSettlement,
  recordNativeP2pSettlement,
} from '../src/services/session-store.js';

const NOW = Date.parse('2026-12-29T08:00:00.000Z');
const APP = 'cli_native_group';
const BOT = { larkAppId: APP, larkAppSecret: 'fixture-secret', brand: 'feishu' as const };
const OWNER = { openId: 'ou_owner', unionId: 'on_owner', userId: 'owner-user', name: 'Owner' };
const GROUP_SCOPES = ['im:chat:read', ...GROUP_MSG_GET_AS_USER_OAUTH_SCOPES, 'im:message.reactions:write_only'];
const directories: string[] = [];

function directory(): string {
  const value = mkdtempSync(join(tmpdir(), 'botmux-native-group-'));
  directories.push(value);
  return value;
}

afterEach(() => {
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true });
});

function nativeMode(patch: Record<string, unknown> = {}): EffectiveSubstituteMode {
  return composeEffectiveSubstituteMode(APP, undefined, {
    enabled: true,
    targetBotAppId: APP,
    transport: 'platform',
    targets: [OWNER],
    enableGroup: true,
    enableDm: true,
    triggerPrefixes: ['/ai'],
    ...patch,
  });
}

function rawMessage(
  id: string,
  text: string,
  chatId = 'oc_group',
  options: { createdAtMs?: number; senderOpenId?: string; senderType?: string; root?: string; parent?: string; thread?: string } = {},
) {
  const senderOpenId = options.senderOpenId ?? 'ou_guest';
  return {
    message_id: id,
    chat_id: chatId,
    msg_type: 'text',
    create_time: String(options.createdAtMs ?? NOW + 1),
    sender: {
      sender_type: options.senderType ?? 'user',
      sender_id: { open_id: senderOpenId, union_id: senderOpenId === 'ou_owner' ? 'on_owner' : 'on_guest' },
    },
    body: { content: JSON.stringify({ text }) },
    ...(options.root ? { root_id: options.root } : {}),
    ...(options.parent ? { parent_id: options.parent } : {}),
    ...(options.thread ? { thread_id: options.thread } : {}),
  };
}

function platformReady() {
  return {
    bound: true as const,
    endpointDeployed: true as const,
    sendAsUserSupported: true,
    larkUserScopesStatus: 'known',
    userAuthorizedSendAsUser: true,
    readGroupAsUserSupported: true,
    readP2pAsUserSupported: true,
  };
}

function optionsFor(
  store: PersonalSubstituteNativeP2pStore,
  get: (url: string, options: { signal?: AbortSignal; freshConnection?: boolean }) => Promise<{ status: number; json: unknown }>,
  deliver: (message: ImUserBridgeInboundMessage) => Promise<void>,
  patch: Record<string, unknown> = {},
) {
  const settled = new Set<string>();
  const membership = patch.membership ?? new PersonalSubstituteNativeGroupMembership({
    larkAppId: APP,
    get: async () => ({ code: 0, data: { items: [], has_more: false } }),
    now: () => NOW,
    log: { warn: vi.fn() },
  });
  return {
    larkAppId: APP,
    readMode: () => nativeMode(),
    bot: () => BOT,
    store,
    membership,
    deliver,
    get,
    checkScopes: () => ({ state: 'ready' as const, grantedScopes: GROUP_SCOPES, missingScopes: [] }),
    resolveToken: async () => ({ accessToken: 'fixture-user-token', scopes: GROUP_SCOPES }),
    probeCapabilities: async () => platformReady(),
    hasPersistedAdmission: () => false,
    hasPersistedSettlement: (_chat: string, message: string) => settled.has(message),
    recordPersistedSettlement: (_chat: string, message: string) => { settled.add(message); },
    now: () => NOW,
    minIntervalMs: 10,
    maxIntervalMs: 40,
    reconcileIntervalMs: 10,
    sleep: async () => {
      await new Promise(resolve => setTimeout(resolve, 2));
      return true;
    },
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    ...patch,
    ...(patch.membership ? {} : { membership }),
  };
}

async function eventually(assertion: () => void): Promise<void> {
  const deadline = Date.now() + 4_000;
  while (Date.now() < deadline) {
    try { assertion(); return; } catch { /* retry observable behavior */ }
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assertion();
}

function persistedChatIds(store: PersonalSubstituteNativeP2pStore): string[] {
  const persisted = JSON.parse(readFileSync(store.filename, 'utf8'));
  return Object.keys(persisted.bots[APP]?.ou_owner?.chats ?? {});
}

function persistedThreadIds(store: PersonalSubstituteNativeP2pStore, chatId: string): string[] {
  const persisted = JSON.parse(readFileSync(store.filename, 'utf8'));
  return Object.keys(persisted.bots[APP]?.ou_owner?.chats?.[chatId]?.threads ?? {}).sort();
}

describe('native group adaptive polling', () => {
  it('uses one Top-20 page, excludes Bot chats, and routes only user senders through admission', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory(), 'group');
    const membership = new PersonalSubstituteNativeGroupMembership({
      larkAppId: APP,
      get: async () => ({ code: 0, data: { items: [{ chat_id: 'oc_bot' }], has_more: false } }),
      now: () => NOW,
      log: { warn: vi.fn() },
    });
    const messageChats: string[] = [];
    const discoveryTokens: Array<string | null> = [];
    const delivered: ImUserBridgeInboundMessage[] = [];
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        discoveryTokens.push(url.searchParams.get('page_token'));
        expect(url.searchParams.get('types')).toBe('group');
        expect(url.searchParams.get('page_size')).toBe('20');
        return { status: 200, json: { code: 0, data: {
          items: [
            { chat_id: 'oc_group', chat_mode: 'group', external: false },
            { chat_id: 'oc_topic', chat_mode: 'topic', external: false },
            { chat_id: 'oc_bot', chat_mode: 'group', external: false },
            { chat_id: 'oc_direct', chat_mode: 'p2p', external: false },
          ],
          has_more: true,
          page_token: 'must-not-follow',
        } } };
      }
      const chatId = url.searchParams.get('container_id')!;
      messageChats.push(chatId);
      return { status: 200, json: { code: 0, data: {
        items: chatId === 'oc_group' ? [
          rawMessage('om_old', '/ai old', chatId, { createdAtMs: NOW - 1 }),
          rawMessage('om_owner', '/ai owner', chatId, { senderOpenId: 'ou_owner' }),
          rawMessage('om_bot_message', '/ai bot', chatId, { senderType: 'app', senderOpenId: 'ou_other_bot' }),
          rawMessage('om_guest', '/ai guest', chatId),
        ] : [],
        has_more: false,
      } } };
    });
    const poller = new PersonalSubstituteNativeGroupPoller(optionsFor(store, get, async message => {
      delivered.push(message);
    }, { membership }));
    poller.start();
    try {
      await eventually(() => expect(delivered.map(message => message.openMessageId)).toEqual(['om_owner', 'om_guest']));
      expect(messageChats).not.toContain('oc_bot');
      expect(messageChats).not.toContain('oc_direct');
      expect(persistedChatIds(store)).toEqual(['oc_group', 'oc_topic']);
      expect(discoveryTokens.every(token => token === null)).toBe(true);
      expect(delivered[0]).toMatchObject({ chatType: 'group', chatMode: 'group', sender: { isSelf: true } });
      expect(delivered[1]).toMatchObject({ chatType: 'group', chatMode: 'group', text: '/ai guest' });
    } finally {
      await poller.stop();
    }
  });

  it('does not discover groups while centralized owner delivery is unavailable', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory(), 'group');
    const get = vi.fn();
    const membershipGet = vi.fn();
    const poller = new PersonalSubstituteNativeGroupPoller(optionsFor(store, get, async () => {}, {
      probeCapabilities: async () => ({ ...platformReady(), userAuthorizedSendAsUser: false }),
      membership: new PersonalSubstituteNativeGroupMembership({ larkAppId: APP, get: membershipGet, log: { warn: vi.fn() } }),
    }));
    poller.start();
    await new Promise(resolve => setTimeout(resolve, 30));
    await poller.stop();
    expect(get).not.toHaveBeenCalled();
    expect(membershipGet).not.toHaveBeenCalled();
  });

  it('probes centralized delivery on the selected hosted platform binding', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory(), 'group');
    const get = vi.fn(async () => ({ status: 200, json: { code: 0, data: { items: [], has_more: false } } }));
    const probeCapabilities = vi.fn(async () => platformReady());
    const poller = new PersonalSubstituteNativeGroupPoller(optionsFor(store, get, async () => {}, {
      bot: () => ({
        ...BOT,
        larkTransport: { mode: 'hosted' as const, platformUrl: 'https://selected-platform.example' },
      }),
      probeCapabilities,
    }));
    poller.start();
    try {
      await eventually(() => expect(get).toHaveBeenCalled());
      expect(probeCapabilities).toHaveBeenCalledWith(
        { unionId: OWNER.unionId },
        expect.objectContaining({ platformUrl: 'https://selected-platform.example' }),
      );
    } finally {
      await poller.stop();
    }
  });

  it('requires the group grant without changing the P2P scope bundle', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory(), 'group');
    const get = vi.fn();
    const checkScopes = vi.fn(() => ({
      state: 'missing' as const,
      grantedScopes: ['im:chat:read', 'im:message.p2p_msg:get_as_user', 'im:message.reactions:write_only'],
      missingScopes: ['im:message.group_msg:get_as_user'],
    }));
    const poller = new PersonalSubstituteNativeGroupPoller(optionsFor(store, get, async () => {}, { checkScopes }));
    poller.start();
    await new Promise(resolve => setTimeout(resolve, 30));
    await poller.stop();
    expect(get).not.toHaveBeenCalled();
    expect(checkScopes).toHaveBeenCalledWith(APP, 'feishu', 'ou_owner', GROUP_SCOPES);
    expect(checkScopes.mock.calls[0]![3]).not.toContain('im:message.p2p_msg:get_as_user');
    expect(checkScopes.mock.calls[0]![3]).not.toContain('im:message.send_as_user');
  });

  it('reads at most eight chats per tick and drains the deferred FIFO on the next tick', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory(), 'group');
    const chats = Array.from({ length: 12 }, (_, index) => ({
      chat_id: `oc_${index}`, chat_mode: 'group', external: false,
    }));
    const messageChats: string[] = [];
    const discoveryTokens: Array<string | null> = [];
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        discoveryTokens.push(url.searchParams.get('page_token'));
        return { status: 200, json: { code: 0, data: { items: chats, has_more: true, page_token: 'unused' } } };
      }
      messageChats.push(url.searchParams.get('container_id')!);
      return { status: 200, json: { code: 0, data: { items: [], has_more: false } } };
    });
    const poller = new PersonalSubstituteNativeGroupPoller(optionsFor(store, get, async () => {}));
    poller.start();
    try {
      await eventually(() => expect(messageChats.length).toBeGreaterThanOrEqual(12));
      expect(messageChats.slice(0, 8)).toEqual(chats.slice(0, 8).map(chat => chat.chat_id));
      expect(messageChats.slice(8, 12)).toEqual(chats.slice(8).map(chat => chat.chat_id));
      expect(discoveryTokens.every(token => token === null)).toBe(true);
      expect(persistedChatIds(store)).toHaveLength(12);
    } finally {
      await poller.stop();
    }
  });

  it('prioritizes a group whose active rank rises', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory(), 'group');
    let order = ['oc_a', 'oc_b'];
    const messageChats: string[] = [];
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        return { status: 200, json: { code: 0, data: {
          items: order.map(chat_id => ({ chat_id, chat_mode: 'group', external: false })), has_more: false,
        } } };
      }
      const chatId = url.searchParams.get('container_id')!;
      messageChats.push(chatId);
      if (messageChats.length === 2) order = ['oc_b', 'oc_a'];
      return { status: 200, json: { code: 0, data: { items: [], has_more: false } } };
    });
    const poller = new PersonalSubstituteNativeGroupPoller(optionsFor(store, get, async () => {}));
    poller.start();
    try {
      await eventually(() => expect(messageChats.length).toBeGreaterThanOrEqual(4));
      expect(messageChats.slice(0, 4)).toEqual(['oc_a', 'oc_b', 'oc_b', 'oc_a']);
    } finally {
      await poller.stop();
    }
  });

  it('bounds transient retries and isolates a failed chat without a global backoff storm', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory(), 'group');
    const delivered: string[] = [];
    let failedAttempts = 0;
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        return { status: 200, json: { code: 0, data: { items: [
          { chat_id: 'oc_bad', chat_mode: 'group', external: false },
          { chat_id: 'oc_good', chat_mode: 'group', external: false },
        ], has_more: false } } };
      }
      if (url.searchParams.get('container_id') === 'oc_bad') {
        failedAttempts += 1;
        throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
      }
      return { status: 200, json: { code: 0, data: {
        items: [rawMessage('om_good', '/ai good', 'oc_good')], has_more: false,
      } } };
    });
    const poller = new PersonalSubstituteNativeGroupPoller(optionsFor(store, get, async message => {
      delivered.push(message.openMessageId!);
    }));
    poller.start();
    try {
      await eventually(() => expect(delivered).toEqual(['om_good']));
      expect(failedAttempts).toBe(3);
    } finally {
      await poller.stop();
    }
  });

  it('revalidates Bot membership after a blocked discovery response', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory(), 'group');
    const membership = new PersonalSubstituteNativeGroupMembership({
      larkAppId: APP, get: async () => ({ code: 0, data: { items: [], has_more: false } }),
      now: () => NOW, log: { warn: vi.fn() },
    });
    let release!: () => void;
    const discovery = new Promise<void>(resolve => { release = resolve; });
    let started!: () => void;
    const startedPromise = new Promise<void>(resolve => { started = resolve; });
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        started();
        await discovery;
        return { status: 200, json: { code: 0, data: {
          items: [{ chat_id: 'oc_group', chat_mode: 'group', external: false }], has_more: false,
        } } };
      }
      throw new Error('message read must be suppressed after the Bot joins');
    });
    const poller = new PersonalSubstituteNativeGroupPoller(optionsFor(store, get, async () => {
      throw new Error('delivery must be suppressed after the Bot joins');
    }, { membership }));
    poller.start();
    await startedPromise;
    membership.noteBotAdded('oc_group');
    release();
    await new Promise(resolve => setTimeout(resolve, 30));
    await poller.stop();
    expect(get.mock.calls.filter(call => new URL(call[0]).pathname.endsWith('/messages'))).toHaveLength(0);
    expect(get).toHaveBeenCalled();
  });

  it('stops the next delivery when the Bot joins mid-chat', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory(), 'group');
    const membership = new PersonalSubstituteNativeGroupMembership({
      larkAppId: APP, get: async () => ({ code: 0, data: { items: [], has_more: false } }),
      now: () => NOW, log: { warn: vi.fn() },
    });
    const delivered: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let firstStarted!: () => void;
    const started = new Promise<void>(resolve => { firstStarted = resolve; });
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      return url.pathname.endsWith('/chats')
        ? { status: 200, json: { code: 0, data: {
          items: [{ chat_id: 'oc_group', chat_mode: 'group', external: false }], has_more: false,
        } } }
        : { status: 200, json: { code: 0, data: {
          items: [rawMessage('om_first', '/ai first'), rawMessage('om_second', '/ai second')], has_more: false,
        } } };
    });
    const poller = new PersonalSubstituteNativeGroupPoller(optionsFor(store, get, async message => {
      delivered.push(message.openMessageId!);
      if (delivered.length === 1) { firstStarted(); await gate; }
    }, { membership }));
    poller.start();
    await started;
    membership.noteBotAdded('oc_group');
    release();
    await new Promise(resolve => setTimeout(resolve, 30));
    await poller.stop();
    expect(delivered).toEqual(['om_first']);
  });

  it('aborts a hung delivery during stop without recording a conclusive settlement', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory(), 'group');
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let started!: () => void;
    const startedPromise = new Promise<void>(resolve => { started = resolve; });
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      return url.pathname.endsWith('/chats')
        ? { status: 200, json: { code: 0, data: {
          items: [{ chat_id: 'oc_group', chat_mode: 'group', external: false }], has_more: false,
        } } }
        : { status: 200, json: { code: 0, data: { items: [rawMessage('om_hung', '/ai hung')], has_more: false } } };
    });
    const recordSettlement = vi.fn();
    const poller = new PersonalSubstituteNativeGroupPoller(optionsFor(store, get, async () => {
      started();
      await gate;
    }, { recordPersistedSettlement: recordSettlement }));
    poller.start();
    await startedPromise;
    const stopped = await Promise.race([
      poller.stop().then(() => true),
      new Promise<boolean>(resolve => setTimeout(() => resolve(false), 200)),
    ]);
    release();
    expect(stopped).toBe(true);
    expect(recordSettlement).not.toHaveBeenCalled();
    expect(store.cursor(APP, 'ou_owner', 'oc_group')?.pendingMessageIds.has('om_hung')).toBe(true);
  });

  it('caps a noisy chat at ten deliveries per tick and resumes its continuation', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory(), 'group');
    const delivered: string[] = [];
    const messageChats: string[] = [];
    const pageSizes: number[] = [];
    const continuationTokens: Array<string | null> = [];
    const items = Array.from({ length: 12 }, (_, index) =>
      rawMessage(`om_noisy_${index + 1}`, `/ai ${index + 1}`, 'oc_noisy', { createdAtMs: NOW + index + 1 }));
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        return { status: 200, json: { code: 0, data: { items: [
          { chat_id: 'oc_noisy', chat_mode: 'group', external: false },
          { chat_id: 'oc_other', chat_mode: 'group', external: false },
        ], has_more: false } } };
      }
      const chatId = url.searchParams.get('container_id')!;
      messageChats.push(chatId);
      if (chatId === 'oc_other') return { status: 200, json: { code: 0, data: { items: [], has_more: false } } };
      const token = url.searchParams.get('page_token');
      continuationTokens.push(token);
      pageSizes.push(Number(url.searchParams.get('page_size')));
      return { status: 200, json: { code: 0, data: token
        ? { items: items.slice(10), has_more: false }
        : { items: items.slice(0, 10), has_more: true, page_token: 'next-page' } } };
    });
    const poller = new PersonalSubstituteNativeGroupPoller(optionsFor(store, get, async message => {
      delivered.push(message.openMessageId!);
    }));
    poller.start();
    try {
      await eventually(() => expect(delivered).toHaveLength(12));
      expect(delivered.slice(0, 10)).toEqual(items.slice(0, 10).map(item => item.message_id));
      expect(delivered.slice(10)).toEqual(['om_noisy_11', 'om_noisy_12']);
      expect(messageChats.slice(0, 4)).toEqual(['oc_noisy', 'oc_other', 'oc_noisy', 'oc_other']);
      expect(pageSizes.slice(0, 2)).toEqual([10, 10]);
      expect(continuationTokens.slice(0, 2)).toEqual([null, 'next-page']);
    } finally {
      await poller.stop();
    }
  });

  it('does not replay a Bot-WS-admitted turn after membership returns to native polling', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory(), 'group');
    let roster: string[] = [];
    let providerItems = [rawMessage('om_native_before_join', '/ai before', 'oc_group', { createdAtMs: NOW + 1 })];
    const delivered: string[] = [];
    const nativeAdmitted = new Set<string>();
    const membership = new PersonalSubstituteNativeGroupMembership({
      larkAppId: APP,
      get: async () => ({ code: 0, data: { items: roster.map(chat_id => ({ chat_id })), has_more: false } }),
      now: () => NOW,
      log: { warn: vi.fn() },
    });
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      return url.pathname.endsWith('/chats')
        ? { status: 200, json: { code: 0, data: {
          items: [{ chat_id: 'oc_group', chat_mode: 'group', external: false }], has_more: false,
        } } }
        : { status: 200, json: { code: 0, data: { items: providerItems, has_more: false } } };
    });
    const poller = new PersonalSubstituteNativeGroupPoller(optionsFor(store, get, async message => {
      delivered.push(message.openMessageId!);
    }, {
      membership,
      hasPersistedAdmission: (_chat: string, message: string) => nativeAdmitted.has(message),
    }));
    poller.start();
    try {
      await eventually(() => expect(delivered).toEqual(['om_native_before_join']));
      roster = ['oc_group'];
      membership.noteBotAdded('oc_group');
      providerItems = [
        ...providerItems,
        rawMessage('om_handled_by_bot_ws', '/ai via Bot', 'oc_group', { createdAtMs: NOW + 2 }),
      ];
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(delivered).toEqual(['om_native_before_join']);

      // This is the durable Session shape at a real Bot-WS owner-delivery
      // acceptance write on a session originally created by native polling.
      const wsSession = {
        nativeGroupSubstitute: true as const,
        replyTargets: {
          om_handled_by_bot_ws: {
            substituteOwnerDelivery: true,
            substituteOwnerPolicy: { personal: true, transport: 'platform' as const },
          },
        },
      };
      const admission = nativeP2pAdmissionWrite(wsSession, 'om_handled_by_bot_ws');
      expect(admission).toEqual({ nativeP2pAdmission: { messageId: 'om_handled_by_bot_ws' } });
      nativeAdmitted.add(admission!.nativeP2pAdmission.messageId);
      roster = [];
      membership.noteBotRemoved('oc_group');
      await eventually(() => expect(
        store.cursor(APP, OWNER.openId, 'oc_group')?.settledMessageIds.has('om_handled_by_bot_ws'),
      ).toBe(true));
      expect(delivered).toEqual(['om_native_before_join']);
    } finally {
      await poller.stop();
    }
  });

  it('does not replay a Bot-first WS session after the Bot leaves', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory(), 'group');
    let roster = ['oc_group'];
    let discoveryCalls = 0;
    const delivered: string[] = [];
    const nativeAdmitted = new Set<string>();
    const membership = new PersonalSubstituteNativeGroupMembership({
      larkAppId: APP,
      get: async () => ({ code: 0, data: { items: roster.map(chat_id => ({ chat_id })), has_more: false } }),
      now: () => NOW,
      log: { warn: vi.fn() },
    });
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        discoveryCalls += 1;
        return { status: 200, json: { code: 0, data: {
          items: [{ chat_id: 'oc_group', chat_mode: 'group', external: false }], has_more: false,
        } } };
      }
      return { status: 200, json: { code: 0, data: { items: [
        rawMessage('om_ws_first', '/ai handled by Bot', 'oc_group', { createdAtMs: NOW + 1 }),
      ], has_more: false } } };
    });
    const poller = new PersonalSubstituteNativeGroupPoller(optionsFor(store, get, async message => {
      delivered.push(message.openMessageId!);
    }, {
      membership,
      hasPersistedAdmission: (_chat: string, message: string) => nativeAdmitted.has(message),
    }));
    poller.start();
    try {
      await eventually(() => expect(discoveryCalls).toBeGreaterThan(0));
      // The owner baseline exists, but membership exclusion has not registered
      // a chat cursor that a later native pass could advance on its own.
      expect(store.cursor(APP, OWNER.openId, 'oc_group')).toBeUndefined();
      const wsSession = {
        chatType: 'group' as const,
        replyTargets: {
          om_ws_first: {
            substituteOwnerDelivery: true,
            substituteOwnerPolicy: { personal: true, transport: 'platform' as const },
          },
        },
      };
      const admission = nativeP2pAdmissionWrite(wsSession, 'om_ws_first');
      expect(admission).toEqual({ nativeP2pAdmission: { messageId: 'om_ws_first' } });
      nativeAdmitted.add(admission!.nativeP2pAdmission.messageId);
      roster = [];
      membership.noteBotRemoved('oc_group');
      await eventually(() => expect(
        store.cursor(APP, OWNER.openId, 'oc_group')?.settledMessageIds.has('om_ws_first'),
      ).toBe(true));
      expect(delivered).toEqual([]);
    } finally {
      await poller.stop();
    }
  });

  it('does not replay a settled message after its cursor is capacity-evicted and rediscovered', async () => {
    const dataDir = directory();
    const store = new PersonalSubstituteNativeP2pStore(dataDir, 'group');
    store.ensureOwner(APP, 'ou_owner', 0, NOW);
    store.registerDiscoveredChats({
      larkAppId: APP, ownerOpenId: 'ou_owner', discoveredAtMs: NOW,
      chats: [{ chatId: 'oc_old', chatMode: 'group', isExternal: false }],
    });
    store.claimMessage(APP, 'ou_owner', 'oc_old', 'om_settled');
    store.settleMessage(APP, 'ou_owner', 'oc_old', 'om_settled', NOW + 1);
    recordNativeP2pSettlement(APP, 'oc_old', 'om_settled', dataDir);
    for (let index = 0; index < 201; index += 1) {
      store.registerDiscoveredChats({
        larkAppId: APP, ownerOpenId: 'ou_owner', discoveredAtMs: NOW + 2 + index,
        chats: [{ chatId: `oc_fill_${index}`, chatMode: 'group', isExternal: false }],
      });
    }
    expect(persistedChatIds(store)).toHaveLength(200);
    expect(persistedChatIds(store)).not.toContain('oc_old');

    const delivered = vi.fn(async () => {});
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      return url.pathname.endsWith('/chats')
        ? { status: 200, json: { code: 0, data: { items: [{ chat_id: 'oc_old', chat_mode: 'group', external: false }], has_more: false } } }
        : { status: 200, json: { code: 0, data: { items: [rawMessage('om_settled', '/ai settled', 'oc_old')], has_more: false } } };
    });
    const poller = new PersonalSubstituteNativeGroupPoller(optionsFor(store, get, delivered, {
      hasPersistedSettlement: (chat: string, message: string) => hasNativeP2pSettlement(APP, chat, message, dataDir),
      recordPersistedSettlement: (chat: string, message: string) => recordNativeP2pSettlement(APP, chat, message, dataDir),
    }));
    poller.start();
    try {
      await eventually(() => expect(store.cursor(APP, 'ou_owner', 'oc_old')?.settledMessageIds.has('om_settled')).toBe(true));
      expect(delivered).not.toHaveBeenCalled();
    } finally {
      await poller.stop();
    }
  });
});

describe('native group REST mention identity and owner self-trigger', () => {
  const REST_OWNER_MENTION = {
    id: OWNER.openId,
    id_type: 'open_id',
    key: '@_user_1',
    name: OWNER.name,
  };

  function restMessage(
    id: string,
    text: string,
    options: {
      sender?: 'owner' | 'guest';
      mentions?: unknown[];
      msgType?: string;
      content?: string;
      upperMessageId?: string;
    } = {},
  ) {
    const senderOpenId = options.sender === 'owner' ? OWNER.openId : 'ou_guest';
    return {
      message_id: id,
      chat_id: 'oc_group',
      msg_type: options.msgType ?? 'text',
      create_time: String(NOW + 1),
      sender: { id: senderOpenId, id_type: 'open_id', sender_type: 'user' },
      body: { content: options.content ?? JSON.stringify({ text }) },
      ...(options.upperMessageId ? { upper_message_id: options.upperMessageId } : {}),
      ...(options.mentions !== undefined ? { mentions: options.mentions } : {}),
    };
  }

  function restGet(items: any[]) {
    const external = items.some(item => item.chat_external === true);
    return vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        return { status: 200, json: { code: 0, data: {
          items: [{ chat_id: 'oc_group', chat_mode: 'group', external }], has_more: false,
        } } };
      }
      return { status: 200, json: { code: 0, data: { items, has_more: false } } };
    });
  }

  function harness(modePatch: Record<string, unknown> = {}, depsPatch: Record<string, unknown> = {}) {
    const handled: any[] = [];
    const handleNewTopic = vi.fn(async (_data: unknown, ctx: any) => {
      ctx.ingressAdmission.admitted = true;
      handled.push(ctx);
    });
    const deliver = createPersonalSubstituteInboundDelivery({
      larkAppId: APP,
      resolveMode: () => nativeMode({ triggerPrefixes: ['/bot'], ...modePatch }),
      ownsSession: () => false,
      handleNewTopic,
      handleThreadReply: handleNewTopic,
      admissionDeps: {
        dedup: new PersonalSubstituteMessageDedupLedger(),
        isKnownOwnerEcho: () => false,
        ...depsPatch,
      },
    });
    return { deliver, handled };
  }

  async function settled(store: PersonalSubstituteNativeP2pStore, ids: string[]) {
    await eventually(() => {
      const cursor = store.cursor(APP, OWNER.openId, 'oc_group');
      expect(cursor).toBeTruthy();
      for (const id of ids) expect(cursor!.settledMessageIds.has(id)).toBe(true);
    });
  }

  async function startWith(
    items: any[],
    modePatch: Record<string, unknown> = {},
    depsPatch: Record<string, unknown> = {},
  ) {
    const store = new PersonalSubstituteNativeP2pStore(directory(), 'group');
    const { deliver, handled } = harness(modePatch, depsPatch);
    const seen: ImUserBridgeInboundMessage[] = [];
    const wrapped = async (message: ImUserBridgeInboundMessage, context?: unknown) => {
      seen.push(message);
      await deliver(message, context as any);
    };
    const get = restGet(items);
    const poller = new PersonalSubstituteNativeGroupPoller(optionsFor(store, get, wrapped));
    poller.start();
    return { store, handled, seen, poller };
  }

  it('admits a colleague @owner /bot trigger carried in the real REST string-id shape', async () => {
    const { store, handled, seen, poller } = await startWith([
      restMessage('om_rest_colleague', '@_user_1 /bot hello', { mentions: [REST_OWNER_MENTION] }),
    ]);
    try {
      await eventually(() => expect(handled).toHaveLength(1));
      expect(seen[0]!.mentions).toEqual([
        { openId: OWNER.openId, key: '@_user_1', name: OWNER.name },
      ]);
      expect(seen[0]!.text).toBe(`@${OWNER.name} /bot hello`);
      expect(handled[0].messageId).toBe('om_rest_colleague');
      expect(handled[0].substituteTrigger.promptText).toBe('hello');
      expect(handled[0].nativeGroupSubstituteInbound).toBe(true);
      await settled(store, ['om_rest_colleague']);
    } finally {
      await poller.stop();
    }
  });

  it.each([
    { label: 'relaxed prefix preference', patch: { groupRequirePrefix: false } },
    { label: 'trusted sender', patch: { groupRequirePrefix: false, trustedSenderOpenIds: ['ou_guest'] } },
    { label: 'explicitly empty group prefixes', patch: { groupTriggerPrefixes: [] } },
  ])('settles a prefixless @owner question without executing: $label', async ({ patch }) => {
    const { store, handled, poller } = await startWith([
      restMessage('om_rest_bare', '@_user_1 hello', { mentions: [REST_OWNER_MENTION] }),
    ], patch);
    try {
      await settled(store, ['om_rest_bare']);
      expect(handled).toHaveLength(0);
    } finally {
      await poller.stop();
    }
  });

  it('does not open another turn for a bare follow-up after a valid prefixed opening', async () => {
    const { store, handled, poller } = await startWith([
      restMessage('om_rest_opening', '@_user_1 /bot first question', { mentions: [REST_OWNER_MENTION] }),
      restMessage('om_rest_bare_followup', '@_user_1 bare follow-up', { mentions: [REST_OWNER_MENTION] }),
    ], { groupRequirePrefix: false });
    try {
      await settled(store, ['om_rest_opening', 'om_rest_bare_followup']);
      expect(handled).toHaveLength(1);
      expect(handled[0].messageId).toBe('om_rest_opening');
      expect(handled[0].substituteTrigger.promptText).toBe('first question');
    } finally {
      await poller.stop();
    }
  });

  it('allows the owner explicit @owner /bot self-trigger to execute', async () => {
    const { store, handled, seen, poller } = await startWith([
      restMessage('om_rest_owner_bot', '@_user_1 /bot hello', {
        sender: 'owner',
        mentions: [REST_OWNER_MENTION],
      }),
    ]);
    try {
      await eventually(() => expect(handled).toHaveLength(1));
      expect(seen[0]!.sender).toMatchObject({ isSelf: true, openId: OWNER.openId });
      expect(handled[0].messageId).toBe('om_rest_owner_bot');
      expect(handled[0].substituteTrigger.promptText).toBe('hello');
      expect(handled[0].substituteTrigger.sessionLane).toBe('unrestricted');
      expect(handled[0].nativeGroupSubstituteInbound).toBe(true);
      await settled(store, ['om_rest_owner_bot']);
    } finally {
      await poller.stop();
    }
  });

  it('keeps owner plain speech observation-only without an explicit prefix', async () => {
    const { store, handled, poller } = await startWith([
      restMessage('om_rest_owner_plain', '@_user_1 hello', {
        sender: 'owner',
        mentions: [REST_OWNER_MENTION],
      }),
    ], { groupRequirePrefix: false });
    try {
      await settled(store, ['om_rest_owner_plain']);
      expect(handled).toHaveLength(0);
    } finally {
      await poller.stop();
    }
  });

  it('never executes a known owner outbound echo even with an explicit prefix', async () => {
    const { store, handled, poller } = await startWith([
      restMessage('om_rest_echo', '@_user_1 /bot hello', {
        sender: 'owner',
        mentions: [REST_OWNER_MENTION],
      }),
    ], {}, {
      isKnownOwnerEcho: (_chatIds: string[], messageIds: string[]) => messageIds.includes('om_rest_echo'),
    });
    try {
      await settled(store, ['om_rest_echo']);
      expect(handled).toHaveLength(0);
    } finally {
      await poller.stop();
    }
  });

  it('does not execute a forwarded owner message even with an explicit prefix', async () => {
    const { store, handled, poller } = await startWith([
      restMessage('om_rest_forward', '@_user_1 /bot hello', {
        sender: 'owner',
        mentions: [REST_OWNER_MENTION],
        upperMessageId: 'om_upper',
      }),
    ]);
    try {
      await settled(store, ['om_rest_forward']);
      expect(handled).toHaveLength(0);
    } finally {
      await poller.stop();
    }
  });

  it('does not promote an app_id or unknown id_type mention to the owner identity', async () => {
    const items = [
      restMessage('om_app_mention', '@_user_1 /bot hi', {
        mentions: [{ id: 'cli_bot', id_type: 'app_id', key: '@_user_1', name: 'Bot' }],
      }),
      restMessage('om_unknown_type', '@_user_1 /bot hi', {
        mentions: [{ id: 'ou_unresolved', id_type: 'tenant_key', key: '@_user_1', name: 'Someone' }],
      }),
    ];
    const { store, handled, seen, poller } = await startWith(items);
    try {
      await settled(store, ['om_app_mention', 'om_unknown_type']);
      expect(handled).toHaveLength(0);
      expect(seen[0]!.mentions[0]).toEqual({ key: '@_user_1', name: 'Bot' });
      expect(seen[0]!.mentions[0]!.openId).toBeUndefined();
      expect(seen[1]!.mentions[0]!).toEqual({ key: '@_user_1', name: 'Someone' });
      expect(seen[1]!.mentions[0]!.openId).toBeUndefined();
    } finally {
      await poller.stop();
    }
  });

  it('extracts and renders inline at nodes of a post when top-level mentions are empty', async () => {
    const postContent = JSON.stringify({
      zh_cn: {
        content: [[
          { tag: 'at', user_id: OWNER.openId, user_name: OWNER.name },
          { tag: 'text', text: ' /bot hello' },
        ]],
      },
    });
    const { store, handled, seen, poller } = await startWith([
      restMessage('om_post_at', '', { msgType: 'post', content: postContent, mentions: [] }),
    ]);
    try {
      await eventually(() => expect(handled).toHaveLength(1));
      expect(seen[0]!.mentions).toEqual([{ openId: OWNER.openId, name: OWNER.name }]);
      expect(seen[0]!.postContent).toBe(postContent);
      expect(seen[0]!.text).toBe(`@${OWNER.name} /bot hello`);
      expect(handled[0].substituteTrigger.promptText).toBe('hello');
      await settled(store, ['om_post_at']);
    } finally {
      await poller.stop();
    }
  });

  it('merges an inline post display name into a keyed mention without a name', async () => {
    const postContent = JSON.stringify({
      content: [[
        { tag: 'at', user_id: '@_user_1', user_name: OWNER.name },
        { tag: 'text', text: ' /bot hello' },
      ]],
    });
    const { store, handled, seen, poller } = await startWith([
      restMessage('om_post_inline_name', '', {
        msgType: 'post',
        content: postContent,
        mentions: [{ id: OWNER.openId, id_type: 'open_id', key: '@_user_1' }],
      }),
    ]);
    try {
      await eventually(() => expect(handled).toHaveLength(1));
      expect(seen[0]!.mentions).toEqual([
        { openId: OWNER.openId, key: '@_user_1', name: OWNER.name },
      ]);
      expect(handled[0].substituteTrigger.promptText).toBe('hello');
      await settled(store, ['om_post_inline_name']);
    } finally {
      await poller.stop();
    }
  });

  it('does not mine inline at nodes from a text message', async () => {
    const content = JSON.stringify({
      text: '/bot hello',
      content: [[{ tag: 'at', user_id: OWNER.openId, user_name: OWNER.name }]],
    });
    const { store, handled, poller } = await startWith([
      restMessage('om_text_phantom_at', '', { content, mentions: [] }),
    ]);
    try {
      await settled(store, ['om_text_phantom_at']);
      expect(handled).toHaveLength(0);
    } finally {
      await poller.stop();
    }
  });

  it('does not admit a cross-namespace contradictory mention identity', async () => {
    const mention = {
      id: { open_id: OWNER.openId },
      user_id: 'u_other',
      key: '@_user_1',
      name: OWNER.name,
    };
    const { store, handled, poller } = await startWith([
      restMessage('om_cross_namespace_mention', '@_user_1 /bot hi', { mentions: [mention] }),
    ]);
    try {
      await settled(store, ['om_cross_namespace_mention']);
      expect(handled).toHaveLength(0);
    } finally {
      await poller.stop();
    }
  });

  it('does not let an app_id mention regain human identity from an inline post node', async () => {
    const postContent = JSON.stringify({
      content: [[{ tag: 'at', user_id: OWNER.openId, user_name: OWNER.name }]],
    });
    const { store, handled, seen, poller } = await startWith([
      restMessage('om_app_id_inline_repromote', '', {
        msgType: 'post',
        content: postContent,
        mentions: [{
          id: { open_id: OWNER.openId },
          id_type: 'app_id',
          key: '@_user_1',
          name: OWNER.name,
        }],
      }),
    ]);
    try {
      await settled(store, ['om_app_id_inline_repromote']);
      expect(seen[0]!.mentions).toEqual([{ key: '@_user_1', name: OWNER.name }]);
      expect(handled).toHaveLength(0);
    } finally {
      await poller.stop();
    }
  });

  it('settles an inherited-prototype id_type item and continues with the next message', async () => {
    const malformed = Object.assign(Object.create({ id_type: 'constructor' }), {
      message_id: 'om_probe_constructor',
      chat_id: 'oc_group',
      msg_type: 'text',
      create_time: String(NOW),
      sender: { id: 'ou_guest', id_type: 'open_id', sender_type: 'user' },
      body: { content: JSON.stringify({ text: '@_user_1 /bot hi' }) },
      mentions: [{ id: OWNER.openId, key: '@_user_1', name: OWNER.name }],
    });
    const { store, handled, poller } = await startWith([
      malformed as any,
      restMessage('om_after_constructor', '@_user_1 /bot hello', {
        mentions: [REST_OWNER_MENTION],
      }),
    ]);
    try {
      await eventually(() => expect(handled).toHaveLength(1));
      expect(handled[0].messageId).toBe('om_after_constructor');
      await settled(store, ['om_probe_constructor', 'om_after_constructor']);
    } finally {
      await poller.stop();
    }
  });

  it('does not execute when app and human sender identities coexist', async () => {
    const raw = restMessage('om_sender_app_human', '@_user_1 /bot hi', {
      sender: 'owner',
      mentions: [REST_OWNER_MENTION],
    });
    raw.sender = {
      id: 'cli_other',
      id_type: 'app_id',
      sender_type: 'user',
      sender_id: { open_id: OWNER.openId },
    };
    const { store, handled, poller } = await startWith([raw]);
    try {
      await settled(store, ['om_sender_app_human']);
      expect(handled).toHaveLength(0);
    } finally {
      await poller.stop();
    }
  });

  it('does not execute an app-only sender even when sender_type claims user', async () => {
    const raw = restMessage('om_probe_app_only_guest', '@_user_1 /bot hi', {
      mentions: [REST_OWNER_MENTION],
    });
    raw.sender = { id: 'cli_app', id_type: 'app_id', sender_type: 'user' };
    const missingIdType = restMessage('om_probe_app_namespace_missing_id', '@_user_1 /bot hi', {
      mentions: [REST_OWNER_MENTION],
    });
    missingIdType.sender = {
      id_type: 'app_id',
      sender_type: 'user',
      sender_id: { open_id: OWNER.openId },
    };
    const camelIdType = restMessage('om_probe_camel_app_namespace', '@_user_1 /bot hi', {
      mentions: [REST_OWNER_MENTION],
    });
    camelIdType.sender = {
      idType: 'app_id',
      sender_type: 'user',
      sender_id: { open_id: OWNER.openId },
    };
    const conflictingIdType = restMessage('om_probe_conflicting_id_type', '@_user_1 /bot hi', {
      mentions: [REST_OWNER_MENTION],
    });
    conflictingIdType.sender = {
      id: OWNER.openId,
      id_type: 'open_id',
      idType: 'app_id',
      sender_type: 'user',
    };
    const { store, handled, poller } = await startWith([
      raw,
      missingIdType,
      camelIdType,
      conflictingIdType,
    ]);
    try {
      await settled(store, [
        'om_probe_app_only_guest',
        'om_probe_app_namespace_missing_id',
        'om_probe_camel_app_namespace',
        'om_probe_conflicting_id_type',
      ]);
      expect(handled).toHaveLength(0);
    } finally {
      await poller.stop();
    }
  });

  it('accepts an external group under tiered access as read-only', async () => {
    const raw = restMessage('om_external_tiered', '@_user_1 /bot hello', {
      mentions: [REST_OWNER_MENTION],
    });
    raw.chat_external = true;
    const { store, handled, poller } = await startWith([raw], {
      tieredAccessEnabled: true,
      allowExternal: true,
    });
    try {
      await eventually(() => expect(handled).toHaveLength(1));
      expect(handled[0].substituteTrigger.sessionLane).toBe('read-only');
      await settled(store, ['om_external_tiered']);
    } finally {
      await poller.stop();
    }
  });

  it('rejects an external group under tiered access when external is not allowed', async () => {
    const raw = restMessage('om_external_tiered_denied', '@_user_1 /bot hello', {
      mentions: [REST_OWNER_MENTION],
    });
    raw.chat_external = true;
    const { store, handled, poller } = await startWith([raw], {
      tieredAccessEnabled: true,
      allowExternal: false,
    });
    try {
      await settled(store, ['om_external_tiered_denied']);
      expect(handled).toHaveLength(0);
    } finally {
      await poller.stop();
    }
  });

  it('allows a valid owner prefix when multiple targets share one open_id', async () => {
    const { store, handled, poller } = await startWith([
      restMessage('om_multi_target_owner', '@_user_1 /bot hello', {
        sender: 'owner',
        mentions: [REST_OWNER_MENTION],
      }),
    ], {
      inboundTransport: 'auto',
      tieredAccessEnabled: true,
      targets: [
        { openId: OWNER.openId },
        { openId: OWNER.openId, userId: OWNER.userId },
      ],
    });
    try {
      await eventually(() => expect(handled).toHaveLength(1));
      await settled(store, ['om_multi_target_owner']);
    } finally {
      await poller.stop();
    }
  });

  it('does not treat a non-first target owner with a plain message as executable', async () => {
    const raw = restMessage('om_alternate_owner_plain', 'hello');
    raw.sender = { sender_type: 'user', sender_id: { user_id: 'u_b' } };
    const { store, handled, poller } = await startWith([raw], {
      requireMention: false,
      groupRequirePrefix: false,
      targets: [
        { openId: OWNER.openId },
        { openId: OWNER.openId, userId: 'u_b' },
      ],
    });
    try {
      await settled(store, ['om_alternate_owner_plain']);
      expect(handled).toHaveLength(0);
    } finally {
      await poller.stop();
    }
  });

  it('rejects an explicit prefix without a target mention in a native group', async () => {
    const { store, handled, poller } = await startWith([
      restMessage('om_no_mention', '/bot hello'),
    ]);
    try {
      await settled(store, ['om_no_mention']);
      expect(handled).toHaveLength(0);
    } finally {
      await poller.stop();
    }
  });

  it('admits a prefix-only native message when requireMention is false', async () => {
    const { store, handled, poller } = await startWith([
      restMessage('om_prefix_only', '/bot hello', { mentions: [] }),
    ], { requireMention: false });
    try {
      await eventually(() => expect(handled).toHaveLength(1));
      expect(handled[0].substituteTrigger.promptText).toBe('hello');
      expect(handled[0].substituteTrigger.personalEvidence.targetMentioned).toBe(false);
      expect(handled[0].substituteTrigger.personalEvidence.bridge.prefixedRequest).toBe(true);
      await settled(store, ['om_prefix_only']);
    } finally {
      await poller.stop();
    }
  });

  it('does not admit conflicting snake/camel mention identity aliases', async () => {
    const { store, handled, poller } = await startWith([
      restMessage('om_snake_camel_conflict', '@_user_1 /bot hi', {
        mentions: [{
          key: '@_user_1',
          name: OWNER.name,
          open_id: OWNER.openId,
          openId: 'ou_other',
        }],
      }),
    ]);
    try {
      await settled(store, ['om_snake_camel_conflict']);
      expect(handled).toHaveLength(0);
    } finally {
      await poller.stop();
    }
  });

  it('does not execute when nested app_id coexists with a human open_id', async () => {
    const { store, handled, poller } = await startWith([
      restMessage('om_nested_app_human', '@_user_1 /bot hi', {
        mentions: [{
          id: { open_id: OWNER.openId, app_id: 'cli_app' },
          key: '@_user_1',
          name: OWNER.name,
        }],
      }),
    ]);
    try {
      await settled(store, ['om_nested_app_human']);
      expect(handled).toHaveLength(0);
    } finally {
      await poller.stop();
    }
  });

  it('does not execute when a flat app_id string is paired with an inline owner node', async () => {
    const postContent = JSON.stringify({
      content: [[{ tag: 'at', user_id: OWNER.openId, user_name: OWNER.name }]],
    });
    const { store, handled, poller } = await startWith([
      restMessage('om_flat_app_id_inline', '', {
        msgType: 'post',
        content: postContent,
        mentions: [{
          id: OWNER.openId,
          id_type: 'app_id',
          key: '@_user_1',
          name: OWNER.name,
        }],
      }),
    ]);
    try {
      await settled(store, ['om_flat_app_id_inline']);
      expect(handled).toHaveLength(0);
    } finally {
      await poller.stop();
    }
  });

  it('does not execute a contradictory owner sender through raw isSelf', async () => {
    const raw = restMessage('om_sender_conflict', '@_user_1 /bot hi', {
      sender: 'owner',
      mentions: [REST_OWNER_MENTION],
    });
    raw.sender = {
      id: OWNER.openId,
      id_type: 'open_id',
      sender_type: 'user',
      sender_id: { open_id: OWNER.openId, user_id: 'u_other' },
    };
    const { store, handled, poller } = await startWith([raw]);
    try {
      await settled(store, ['om_sender_conflict']);
      expect(handled).toHaveLength(0);
    } finally {
      await poller.stop();
    }
  });

  it('settles malformed JSON-null content and continues with the next message', async () => {
    const { store, handled, poller } = await startWith([
      restMessage('om_null_content', '', { msgType: 'post', content: 'null' }),
      restMessage('om_after_null', '@_user_1 /bot hello', {
        mentions: [REST_OWNER_MENTION],
      }),
    ]);
    try {
      await eventually(() => expect(handled).toHaveLength(1));
      expect(handled[0].messageId).toBe('om_after_null');
      await settled(store, ['om_null_content', 'om_after_null']);
    } finally {
      await poller.stop();
    }
  });
});

describe('native group reply anchors', () => {
  function inbound(chatMode: 'group' | 'topic'): ImUserBridgeInboundMessage {
    return {
      eventId: `native-group:om_${chatMode}`,
      providerMessageId: `om_${chatMode}`,
      openMessageId: `om_${chatMode}`,
      chatId: 'oc_group', providerChatId: 'oc_group', openChatId: 'oc_group',
      chatType: 'group', chatMode, isExternal: false,
      ...(chatMode === 'topic' ? {
        rootMessageId: 'om_topic_root', parentMessageId: 'om_topic_parent', threadId: 'omt_topic',
      } : {}),
      sender: { senderType: 'user', openId: 'ou_guest', isSelf: false },
      mentions: [{ openId: 'ou_owner', name: 'Owner', isSelf: true }],
      text: '@Owner /ai investigate',
      hasAttachments: false,
      createdAtMs: NOW,
    };
  }

  it('opens a new topic at its own root instead of suppressing the first question', async () => {
    const opening = inbound('topic');
    delete opening.rootMessageId;
    delete opening.parentMessageId;
    const handleNewTopic = vi.fn(async (_data: unknown, ctx: any) => { ctx.ingressAdmission.admitted = true; });
    const deliver = createPersonalSubstituteInboundDelivery({
      larkAppId: APP,
      resolveMode: () => nativeMode(),
      ownsSession: () => false,
      handleNewTopic,
      handleThreadReply: vi.fn(),
      admissionDeps: {
        dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false,
        now: () => NOW,
      },
    });
    await deliver(opening, { nativeGroup: true, self: OWNER, ownerOutboundEcho: false });
    expect(handleNewTopic).toHaveBeenCalledOnce();
    const ctx = handleNewTopic.mock.calls[0]![1];
    expect(ctx.scope).toBe('thread');
    expect(ctx.anchor).toBe('om_topic');
    expect(ctx.substituteTrigger.personalEvidence.bridge.replyPlan.target).toEqual({
      mode: 'thread', rootMessageId: 'om_topic',
    });
  });

  it.each(['group', 'topic'] as const)('answers a %s question beside an open ordinary session without joining it', async chatMode => {
    // The Bot left the group, but sessions it opened there are still active.
    const ordinary = new Set(['oc_group', 'om_group', 'om_topic_root']);
    const handleNewTopic = vi.fn(async (_data: unknown, ctx: any) => { ctx.ingressAdmission.admitted = true; });
    const handleThreadReply = vi.fn();
    const deliver = createPersonalSubstituteInboundDelivery({
      larkAppId: APP,
      resolveMode: () => nativeMode(),
      ownsSession: anchor => ordinary.has(anchor),
      handleNewTopic,
      handleThreadReply,
      admissionDeps: {
        dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false,
        now: () => NOW,
      },
    });
    await deliver(inbound(chatMode), { nativeGroup: true, self: OWNER, ownerOutboundEcho: false });
    expect(handleThreadReply).not.toHaveBeenCalled();
    expect(handleNewTopic).toHaveBeenCalledOnce();
    const ctx = handleNewTopic.mock.calls[0]![1];
    expect(ordinary).toContain(ctx.anchor);
    expect(ordinary).not.toContain(ctx.runtimeRoutingAnchor);
  });

  it('pre-scopes a native replyMode=thread opening before Lark returns omt_', async () => {
    const handleNewTopic = vi.fn(async (_data: unknown, ctx: any) => { ctx.ingressAdmission.admitted = true; });
    const deliver = createPersonalSubstituteInboundDelivery({
      larkAppId: APP,
      resolveMode: () => nativeMode({ replyMode: 'thread' }),
      ownsSession: () => false,
      handleNewTopic,
      handleThreadReply: vi.fn(),
      admissionDeps: {
        dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false,
        isPaused: () => false, ownerSpokeAt: () => undefined, now: () => NOW,
      },
    });
    await deliver(inbound('group'), { nativeGroup: true, self: OWNER, ownerOutboundEcho: false });
    expect(handleNewTopic).toHaveBeenCalledOnce();
    const ctx = handleNewTopic.mock.calls[0]![1];
    expect(ctx.scope).toBe('thread');
    expect(ctx.anchor).toBe('om_group');
    expect(ctx.substituteTrigger.personalEvidence.bridge.replyPlan.target).toEqual({
      mode: 'thread', rootMessageId: 'om_group',
    });
  });

  it.each([
    { chatMode: 'group' as const, scope: 'chat', target: { mode: 'quote', rootMessageId: 'om_group' } },
    { chatMode: 'topic' as const, scope: 'thread', target: { mode: 'thread', rootMessageId: 'om_topic_root' } },
  ])('keeps $chatMode delivery on the original reply anchor', async ({ chatMode, scope, target }) => {
    const handleNewTopic = vi.fn(async (_data: unknown, ctx: any) => { ctx.ingressAdmission.admitted = true; });
    const deliver = createPersonalSubstituteInboundDelivery({
      larkAppId: APP,
      resolveMode: () => nativeMode(),
      ownsSession: () => false,
      handleNewTopic,
      handleThreadReply: vi.fn(),
      admissionDeps: {
        dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false,
        now: () => NOW,
      },
    });
    await deliver(inbound(chatMode), { nativeGroup: true, self: OWNER, ownerOutboundEcho: false });
    expect(handleNewTopic).toHaveBeenCalledOnce();
    const ctx = handleNewTopic.mock.calls[0]![1];
    expect(ctx.scope).toBe(scope);
    expect(ctx.nativeGroupSubstituteInbound).toBe(true);
    expect(ctx.substituteTrigger.ownerPolicy.transport).toBe('platform');
    expect(ctx.substituteTrigger.personalEvidence.bridge.nativeGroup).toBe(true);
    expect(ctx.substituteTrigger.personalEvidence.bridge.replyPlan.target).toEqual(target);
  });

  it.each([undefined, 'om_topic_root'])('rejects a native topic without a valid omt_ container: %s', async threadId => {
    const malformed = inbound('topic');
    if (threadId === undefined) delete malformed.threadId;
    else malformed.threadId = threadId;
    const handleNewTopic = vi.fn(async (_data: unknown, ctx: any) => { ctx.ingressAdmission.admitted = true; });
    const handleThreadReply = vi.fn();
    const deliver = createPersonalSubstituteInboundDelivery({
      larkAppId: APP,
      resolveMode: () => nativeMode(),
      ownsSession: () => false,
      handleNewTopic,
      handleThreadReply,
      admissionDeps: {
        dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false,
        now: () => NOW,
      },
    });
    await deliver(malformed, { nativeGroup: true, self: OWNER, ownerOutboundEcho: false });
    expect(handleNewTopic).not.toHaveBeenCalled();
    expect(handleThreadReply).not.toHaveBeenCalled();
  });

  it.each(['plugin-first', 'native-first'] as const)('keeps explicit plugin ingress stable with %s delivery', async order => {
    const contexts: any[] = [];
    const handleNewTopic = vi.fn(async (_data: unknown, ctx: any) => {
      contexts.push(ctx);
      ctx.ingressAdmission.admitted = true;
    });
    const deliver = createPersonalSubstituteInboundDelivery({
      larkAppId: APP,
      resolveMode: () => nativeMode({ inboundTransport: 'plugin' }),
      ownsSession: () => false,
      handleNewTopic,
      handleThreadReply: vi.fn(),
      admissionDeps: {
        dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false,
        now: () => NOW,
      },
    });
    const plugin = () => deliver(inbound('group'), { self: OWNER, pluginId: 'reader' });
    const native = () => deliver(inbound('group'), { nativeGroup: true, self: OWNER, ownerOutboundEcho: false });
    if (order === 'plugin-first') { await plugin(); await native(); }
    else { await native(); await plugin(); }
    expect(handleNewTopic).toHaveBeenCalledOnce();
    expect(contexts).toHaveLength(1);
    expect(contexts[0].nativeGroupSubstituteInbound).not.toBe(true);
    expect(contexts[0].substituteTrigger.personalEvidence.bridge.nativeGroup).not.toBe(true);
  });

  it('does not replay an auto-plugin first turn after an in-memory dedup restart', async () => {
    const original = {
      ...inbound('group'),
      eventId: 'native-group:om_plugin_first',
      providerMessageId: 'om_plugin_first',
      openMessageId: 'om_plugin_first',
      createdAtMs: NOW + 1,
    };
    const nativeAdmitted = new Set<string>();
    const pluginHandled: string[] = [];
    const pluginDelivery = createPersonalSubstituteInboundDelivery({
      larkAppId: APP,
      resolveMode: () => nativeMode({ inboundTransport: 'auto' }),
      ownsSession: () => false,
      handleNewTopic: async (_data, ctx) => {
        pluginHandled.push(ctx.messageId);
        ctx.ingressAdmission.admitted = true;
        const session = {
          chatType: 'group' as const,
          replyTargets: {
            [ctx.messageId]: {
              substituteOwnerDelivery: true,
              substituteOwnerPolicy: ctx.substituteTrigger.ownerPolicy,
            },
          },
        };
        const admission = nativeP2pAdmissionWrite(session, ctx.messageId);
        expect(admission).toEqual({ nativeP2pAdmission: { messageId: 'om_plugin_first' } });
        nativeAdmitted.add(admission!.nativeP2pAdmission.messageId);
      },
      handleThreadReply: vi.fn(),
      admissionDeps: {
        dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false,
        now: () => NOW,
      },
    });
    await pluginDelivery(original, { self: OWNER, pluginId: 'reader' });
    expect(pluginHandled).toEqual(['om_plugin_first']);

    // Restart clears the in-memory lease. The native tick wins before the
    // plugin long-poll rebuilds its cursor, with the previous session restored.
    const nativeFollowups: string[] = [];
    const restartedDelivery = createPersonalSubstituteInboundDelivery({
      larkAppId: APP,
      resolveMode: () => nativeMode({ inboundTransport: 'auto' }),
      ownsSession: () => true,
      handleNewTopic: vi.fn(),
      handleThreadReply: async (_data, ctx) => {
        nativeFollowups.push(ctx.messageId);
        ctx.ingressAdmission.admitted = true;
      },
      admissionDeps: {
        dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false,
        now: () => NOW + 20,
      },
    });
    const store = new PersonalSubstituteNativeP2pStore(directory(), 'group');
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      return url.pathname.endsWith('/chats')
        ? { status: 200, json: { code: 0, data: {
          items: [{ chat_id: 'oc_group', chat_mode: 'group', external: false }], has_more: false,
        } } }
        : { status: 200, json: { code: 0, data: { items: [{
          ...rawMessage('om_plugin_first', '/ai handled by plugin', 'oc_group', { createdAtMs: NOW + 1 }),
          mentions: [{ key: '@_user_1', name: 'Owner', id: { open_id: OWNER.openId, union_id: OWNER.unionId } }],
        }], has_more: false } } };
    });
    const poller = new PersonalSubstituteNativeGroupPoller(optionsFor(store, get, restartedDelivery, {
      hasPersistedAdmission: (_chat: string, message: string) => nativeAdmitted.has(message),
    }));
    poller.start();
    try {
      await eventually(() => expect(
        store.cursor(APP, OWNER.openId, 'oc_group')?.settledMessageIds.has('om_plugin_first'),
      ).toBe(true));
      expect(nativeFollowups).toEqual([]);
    } finally {
      await poller.stop();
    }
  });
});

describe('native group active thread polling', () => {
  const ownerMention = () => [{
    key: '@_user_1', name: OWNER.name, id: { open_id: OWNER.openId, union_id: OWNER.unionId },
  }];
  const mentioned = (raw: ReturnType<typeof rawMessage>) => ({ ...raw, mentions: ownerMention() });

  it('resolves a root-only hint, skips history/echoes, resumes the same root, and dedupes restart', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory(), 'group');
    store.ensureOwner(APP, OWNER.openId, 0, NOW);
    const root = mentioned(rawMessage('om_root', '@_user_1 /bot root', 'oc_group', {
      createdAtMs: NOW + 1, senderOpenId: OWNER.openId, thread: 'omt_active',
    }));
    const old = mentioned(rawMessage('om_old_thread', '@_user_1 /bot old', 'oc_group', {
      createdAtMs: NOW - 100, root: 'om_root', parent: 'om_root', thread: 'omt_active',
    }));
    const answer = rawMessage('om_ai_answer', 'answer', 'oc_group', {
      createdAtMs: NOW + 2, senderOpenId: OWNER.openId, root: 'om_root', parent: 'om_root', thread: 'omt_active',
    });
    const ownerPlain = rawMessage('om_owner_plain', 'ordinary speech', 'oc_group', {
      createdAtMs: NOW + 3, senderOpenId: OWNER.openId, root: 'om_root', parent: 'om_ai_answer', thread: 'omt_active',
    });
    const ownerFollowup = mentioned(rawMessage('om_owner_followup', '@_user_1 /bot owner next', 'oc_group', {
      createdAtMs: NOW + 4, senderOpenId: OWNER.openId, root: 'om_root', parent: 'om_ai_answer', thread: 'omt_active',
    }));
    const guestFollowup = mentioned(rawMessage('om_guest_followup', '@_user_1 /bot guest next', 'oc_group', {
      createdAtMs: NOW + 5, root: 'om_root', parent: 'om_ai_answer', thread: 'omt_active',
    }));
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        return { status: 200, json: { code: 0, data: { items: [], has_more: false } } };
      }
      const thread = url.searchParams.get('container_id_type') === 'thread';
      return { status: 200, json: { code: 0, data: {
        items: thread ? [old, answer, ownerPlain, ownerFollowup, guestFollowup] : [root],
        has_more: false,
      } } };
    });
    const settledMessages = new Set<string>();
    const seen: ImUserBridgeInboundMessage[] = [];
    const created: any[] = [];
    const continued: any[] = [];
    let ownsRoot = false;
    const makeDelivery = () => {
      const delivery = createPersonalSubstituteInboundDelivery({
        larkAppId: APP,
        resolveMode: () => nativeMode({ triggerPrefixes: ['/bot'], replyMode: 'thread' }),
        ownsSession: anchor => ownsRoot && anchor.startsWith('om_root'),
        handleNewTopic: async (_data, ctx) => {
          created.push(ctx);
          if (ctx.messageId === 'om_root') ownsRoot = true;
          ctx.ingressAdmission.admitted = true;
        },
        handleThreadReply: async (_data, ctx) => {
          continued.push(ctx);
          ctx.ingressAdmission.admitted = true;
        },
        admissionDeps: {
          dedup: new PersonalSubstituteMessageDedupLedger(),
          isKnownOwnerEcho: (_chatIds, messageIds) => messageIds.includes('om_ai_answer'),
          isPaused: () => false,
          ownerSpokeAt: () => undefined,
          noteOwnerSpoke: () => {},
          now: () => NOW + 10,
        },
      });
      return async (message: ImUserBridgeInboundMessage, context?: any) => {
        seen.push(message);
        await delivery(message, context);
      };
    };
    const hint = {
      chatId: 'oc_group', rootMessageId: 'om_root', activeAtMs: NOW + 1,
      chatMode: 'group' as const, isExternal: false,
    };
    const makePoller = () => new PersonalSubstituteNativeGroupPoller(optionsFor(store, get, makeDelivery(), {
      now: () => NOW + 10,
      activeThreadHints: () => [hint],
      hasPersistedSettlement: (_chat: string, message: string) => settledMessages.has(message),
      recordPersistedSettlement: (_chat: string, message: string) => { settledMessages.add(message); },
    }));
    let poller = makePoller();
    poller.start();
    try {
      await eventually(() => expect(continued.map(ctx => ctx.messageId)).toEqual([
        'om_owner_followup', 'om_guest_followup',
      ]));
      expect(created.map(ctx => ctx.messageId)).toEqual(['om_root']);
      expect(created[0]).toMatchObject({ scope: 'thread', anchor: 'om_root' });
      expect(continued.every(ctx => ctx.scope === 'thread' && ctx.anchor === 'om_root')).toBe(true);
      expect(seen.map(message => message.openMessageId)).toEqual([
        'om_root', 'om_ai_answer', 'om_owner_plain', 'om_owner_followup', 'om_guest_followup',
      ]);
      expect(seen.at(-1)).toMatchObject({
        chatId: 'oc_group', chatMode: 'group', threadId: 'omt_active',
        rootMessageId: 'om_root', parentMessageId: 'om_ai_answer',
        sender: { openId: 'ou_guest', isSelf: false },
        mentions: [{ openId: OWNER.openId, key: '@_user_1', name: OWNER.name }],
      });
      expect(get.mock.calls.some(call => {
        const url = new URL(call[0]);
        return url.searchParams.get('container_id_type') === 'thread'
          && url.searchParams.get('container_id') === 'omt_active'
          && url.searchParams.get('sort_type') === 'ByCreateTimeAsc';
      })).toBe(true);
      expect(store.threadCursor(APP, OWNER.openId, 'oc_group', 'omt_active')?.watermarkMs).toBe(NOW + 5);

      await poller.stop();
      const seenCount = seen.length;
      const threadReadCount = get.mock.calls.filter(call =>
        new URL(call[0]).searchParams.get('container_id_type') === 'thread').length;
      poller = makePoller();
      poller.start();
      await eventually(() => expect(get.mock.calls.filter(call =>
        new URL(call[0]).searchParams.get('container_id_type') === 'thread').length).toBeGreaterThan(threadReadCount));
      expect(seen).toHaveLength(seenCount);
      expect(created.map(ctx => ctx.messageId)).toEqual(['om_root']);
      expect(continued.map(ctx => ctx.messageId)).toEqual(['om_owner_followup', 'om_guest_followup']);
    } finally {
      await poller.stop();
    }
  });

  it('does not issue chat/thread reads for an excluded root-only hinted chat', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory(), 'group');
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        return { status: 200, json: { code: 0, data: { items: [], has_more: false } } };
      }
      return { status: 200, json: { code: 0, data: { items: [], has_more: false } } };
    });
    const poller = new PersonalSubstituteNativeGroupPoller(optionsFor(store, get, async () => {}, {
      membership: new PersonalSubstituteNativeGroupMembership({
        larkAppId: APP, get: async () => ({ code: 0, data: { items: [{ chat_id: 'oc_group' }], has_more: false } }),
        now: () => NOW, log: { warn: vi.fn() },
      }),
      activeThreadHints: () => [{
        chatId: 'oc_group', rootMessageId: 'om_root', activeAtMs: NOW + 1,
        chatMode: 'group' as const, isExternal: false,
      }],
    }));
    poller.start();
    await new Promise(resolve => setTimeout(resolve, 30));
    await poller.stop();
    expect(get.mock.calls.filter(call => new URL(call[0]).pathname.endsWith('/messages'))).toHaveLength(0);
  });

  it('starts a chat-only thread discovery at observation time without replaying its history', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory(), 'group');
    store.ensureOwner(APP, OWNER.openId, 0, NOW);
    const root = mentioned(rawMessage('om_cold_root', '@_user_1 /bot old root', 'oc_group', {
      createdAtMs: NOW - 100, thread: 'omt_cold',
    }));
    const old = mentioned(rawMessage('om_cold_old', '@_user_1 /bot old followup', 'oc_group', {
      createdAtMs: NOW - 50, root: 'om_cold_root', parent: 'om_cold_root', thread: 'omt_cold',
    }));
    const fresh = mentioned(rawMessage('om_cold_fresh', '@_user_1 /bot fresh followup', 'oc_group', {
      createdAtMs: NOW + 1, root: 'om_cold_root', parent: 'om_cold_root', thread: 'omt_cold',
    }));
    const delivered: string[] = [];
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        return { status: 200, json: { code: 0, data: {
          items: [{ chat_id: 'oc_group', chat_mode: 'group', external: false }], has_more: false,
        } } };
      }
      return { status: 200, json: { code: 0, data: {
        items: url.searchParams.get('container_id_type') === 'thread' ? [old, fresh] : [root], has_more: false,
      } } };
    });
    const poller = new PersonalSubstituteNativeGroupPoller(optionsFor(store, get, async message => {
      delivered.push(message.openMessageId!);
    }));
    poller.start();
    try {
      await eventually(() => expect(delivered).toEqual(['om_cold_fresh']));
    } finally {
      await poller.stop();
    }
  });

  it('polls topic-group replies with their native container and complete routing evidence', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory(), 'group');
    const root = mentioned(rawMessage('om_topic_root', '@_user_1 /bot topic', 'oc_topic', {
      createdAtMs: NOW + 1, thread: 'omt_topic',
    }));
    const reply = mentioned(rawMessage('om_topic_reply', '@_user_1 /bot next', 'oc_topic', {
      createdAtMs: NOW + 2, root: 'om_topic_root', parent: 'om_topic_answer', thread: 'omt_topic',
    }));
    const delivered: ImUserBridgeInboundMessage[] = [];
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        return { status: 200, json: { code: 0, data: {
          items: [{ chat_id: 'oc_topic', chat_mode: 'topic', external: false }], has_more: false,
        } } };
      }
      return { status: 200, json: { code: 0, data: {
        items: url.searchParams.get('container_id_type') === 'thread' ? [reply] : [root], has_more: false,
      } } };
    });
    const poller = new PersonalSubstituteNativeGroupPoller(optionsFor(store, get, async message => {
      delivered.push(message);
    }, {
      activeThreadHints: () => [{
        chatId: 'oc_topic', threadId: 'omt_topic', rootMessageId: 'om_topic_root', activeAtMs: NOW + 1,
        chatMode: 'topic', isExternal: false,
      }],
    }));
    poller.start();
    try {
      await eventually(() => expect(delivered.map(message => message.openMessageId)).toEqual([
        'om_topic_root', 'om_topic_reply',
      ]));
      expect(delivered[1]).toMatchObject({
        chatId: 'oc_topic', chatMode: 'topic', threadId: 'omt_topic',
        rootMessageId: 'om_topic_root', parentMessageId: 'om_topic_answer',
      });
    } finally {
      await poller.stop();
    }
  });

  it('keeps hinted threads alive outside chat discovery and fairly drains the global request cap', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory(), 'group');
    const reads: string[] = [];
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        return { status: 200, json: { code: 0, data: { items: [], has_more: false } } };
      }
      reads.push(url.searchParams.get('container_id')!);
      return { status: 200, json: { code: 0, data: { items: [], has_more: false } } };
    });
    const poller = new PersonalSubstituteNativeGroupPoller(optionsFor(store, get, async () => {}, {
      maxThreadsPerIteration: 2,
      maxActiveThreadsPerChat: 3,
      activeThreadHints: () => [1, 2, 3].map(index => ({
        chatId: 'oc_group', threadId: `omt_${index}`, rootMessageId: `om_${index}`, activeAtMs: NOW + index,
        chatMode: 'group' as const, isExternal: false,
      })),
    }));
    poller.start();
    try {
      await eventually(() => expect(reads.length).toBeGreaterThanOrEqual(3));
      expect(reads.slice(0, 3)).toEqual(['omt_3', 'omt_2', 'omt_1']);
    } finally {
      await poller.stop();
    }
  });

  it('applies capacity to one batch while retaining genuinely interrupted work', () => {
    const store = new PersonalSubstituteNativeP2pStore(directory(), 'group');
    store.ensureOwner(APP, OWNER.openId, 0, NOW);
    store.registerDiscoveredChats({
      larkAppId: APP, ownerOpenId: OWNER.openId, discoveredAtMs: NOW,
      chats: [{ chatId: 'oc_group', chatMode: 'group', isExternal: false }],
    });
    const threads = (indexes: number[]) => indexes.map(index => ({
      threadId: `omt_${index}`, rootMessageId: `om_${index}`,
      baselineAtMs: NOW, activeAtMs: NOW + index,
    }));
    store.registerDiscoveredThreads({
      larkAppId: APP, ownerOpenId: OWNER.openId, chatId: 'oc_group', maxThreadsPerChat: 2,
      threads: threads([1, 2, 3]),
    });
    expect(persistedThreadIds(store, 'oc_group')).toEqual(['omt_2', 'omt_3']);

    store.claimThreadMessage(APP, OWNER.openId, 'oc_group', 'omt_2', 'om_pending');
    store.registerDiscoveredThreads({
      larkAppId: APP, ownerOpenId: OWNER.openId, chatId: 'oc_group', maxThreadsPerChat: 2,
      threads: threads([4, 5]),
    });
    expect(persistedThreadIds(store, 'oc_group')).toEqual(['omt_2', 'omt_5']);
    expect(store.threadCursor(APP, OWNER.openId, 'oc_group', 'omt_2')?.pendingMessageIds.has('om_pending')).toBe(true);
  });

  it('bounds dormant thread capacity and preserves interrupted cursors across TTL and reload', () => {
    const dataDir = directory();
    const store = new PersonalSubstituteNativeP2pStore(dataDir, 'group');
    store.ensureOwner(APP, OWNER.openId, 0, NOW);
    store.registerDiscoveredChats({
      larkAppId: APP, ownerOpenId: OWNER.openId, discoveredAtMs: NOW,
      chats: [{ chatId: 'oc_group', chatMode: 'group', isExternal: false }],
    });
    for (const index of [1, 2, 3]) {
      store.registerDiscoveredThreads({
        larkAppId: APP, ownerOpenId: OWNER.openId, chatId: 'oc_group', maxThreadsPerChat: 2,
        threads: [{
          threadId: `omt_${index}`, rootMessageId: `om_${index}`,
          baselineAtMs: NOW, activeAtMs: NOW + index,
        }],
      });
    }
    expect(store.threadCursor(APP, OWNER.openId, 'oc_group', 'omt_1')).toBeUndefined();
    store.claimThreadMessage(APP, OWNER.openId, 'oc_group', 'omt_2', 'om_pending');
    store.commitThreadPage({
      larkAppId: APP, ownerOpenId: OWNER.openId, chatId: 'oc_group', threadId: 'omt_3',
      nextPageToken: 'next-thread-page', startTimeSec: Math.floor(NOW / 1_000), polledAtMs: NOW + 3,
    });

    const reloaded = new PersonalSubstituteNativeP2pStore(dataDir, 'group');
    expect(reloaded.threadCursor(APP, OWNER.openId, 'oc_group', 'omt_2')?.pendingMessageIds.has('om_pending')).toBe(true);
    expect(reloaded.threadCursor(APP, OWNER.openId, 'oc_group', 'omt_3')?.continuation).toEqual({
      pageToken: 'next-thread-page', startTimeSec: Math.floor(NOW / 1_000),
    });
    expect(reloaded.listActiveThreads(APP, OWNER.openId, NOW + 10_000, 1_000, 2)
      .map(item => item.thread.threadId).sort()).toEqual(['omt_2', 'omt_3']);
    reloaded.settleThreadMessage(APP, OWNER.openId, 'oc_group', 'omt_2', 'om_pending', NOW + 2);
    expect(reloaded.listActiveThreads(APP, OWNER.openId, NOW + 10_000, 1_000, 2)
      .map(item => item.thread.threadId)).toEqual(['omt_3']);
  });
});

describe('native group intake that keeps going', () => {
  const MINUTE = 60_000;
  const groupChat = (chatId: string) => ({ chat_id: chatId, name: chatId, chat_mode: 'group', external: false });
  const ok = (items: unknown[]) => ({ status: 200, json: { code: 0, data: { items, has_more: false } } });

  /** A poller whose waits advance a shared clock instead of taking real time. */
  function watched(
    get: (url: URL, now: number) => { status: number; json: unknown },
    deliver: (message: ImUserBridgeInboundMessage, now: number) => Promise<void>,
    patch: Record<string, unknown> = {},
  ) {
    const clock = { now: NOW };
    const reports: string[] = [];
    const states: string[] = [];
    const unanswered: string[] = [];
    const poller = new PersonalSubstituteNativeGroupPoller(optionsFor(
      new PersonalSubstituteNativeP2pStore(directory(), 'group'),
      async url => get(new URL(url), clock.now),
      async message => deliver(message, clock.now),
      {
        minIntervalMs: 5_000, maxIntervalMs: 15_000, now: () => clock.now,
        sleep: async (ms: number) => {
          clock.now += ms;
          await new Promise(resolve => setTimeout(resolve, 0));
          return true;
        },
        onIntakeState: (state: { state: string; problem?: string }) => {
          const label = state.problem ?? state.state;
          reports.push(label);
          if (label !== 'working' && states.at(-1) !== label) states.push(label);
        },
        onUnanswered: (question: { messageId: string }) => { unanswered.push(question.messageId); },
        ...patch,
      },
    ));
    return { clock, reports, states, unanswered, poller };
  }

  it('reads again after the credential could not be renewed for a while', async () => {
    const delivered: string[] = [];
    let renewals = 0;
    const run = watched((url, now) => url.pathname.endsWith('/chats') ? ok([groupChat('oc_group')])
      : ok(now - NOW > MINUTE ? [rawMessage('om_question', '@Owner /ai hi', 'oc_group', { createdAtMs: NOW + MINUTE })] : []),
      async message => { delivered.push(message.openMessageId!); }, {
        resolveToken: async () => ++renewals <= 3 ? undefined : { accessToken: 'fixture-user-token', scopes: GROUP_SCOPES },
      });
    run.poller.start();
    try {
      await eventually(() => expect(delivered).toEqual(['om_question']));
      expect(run.states.slice(0, 2)).toEqual(['credential', 'ok']);
    } finally { await run.poller.stop(); }
  });

  it.each([{ status: 401, code: 99991677 }, { status: 403, code: 230027 }])(
    'pauses on HTTP $status and code $code for the chat list, then recovers by itself', async ({ status, code }) => {
      const delivered: string[] = [];
      const listed: number[] = [];
      const run = watched((url, now) => {
        if (!url.pathname.endsWith('/chats')) return ok([rawMessage('om_question', '@Owner /ai hi')]);
        listed.push(now - NOW);
        return now - NOW < 20 * MINUTE ? { status, json: { code } } : ok([groupChat('oc_group')]);
      }, async message => { delivered.push(message.openMessageId!); });
      run.poller.start();
      try {
        await eventually(() => expect(delivered).toEqual(['om_question']));
        expect(run.states.slice(0, 2)).toEqual(['credential', 'ok']);
        // It backs off: nowhere near one request per round.
        expect(listed.filter(at => at < 20 * MINUTE).length).toBeLessThan(15);
      } finally { await run.poller.stop(); }
    });

  it.each([{ status: 200, code: 403 }, { status: 200, code: 230027 }, { status: 403, code: 230027 }])(
    'keeps answering other groups when one refuses reading with HTTP $status and code $code', async ({ status, code }) => {
      const delivered: string[] = [];
      const run = watched((url, now) => {
        if (url.pathname.endsWith('/chats')) return ok([groupChat('oc_denied'), groupChat('oc_group'), groupChat('oc_denied_too')]);
        if (url.searchParams.get('container_id') !== 'oc_group') return { status, json: { code } };
        return ok([
          rawMessage('om_first', '@Owner /ai hi'),
          ...(now - NOW > MINUTE ? [rawMessage('om_later', '@Owner /ai again', 'oc_group', { createdAtMs: NOW + MINUTE })] : []),
        ]);
      }, async message => { delivered.push(message.openMessageId!); });
      run.poller.start();
      try {
        await eventually(() => expect(delivered).toEqual(['om_first', 'om_later']));
        expect(run.states).toEqual(['ok']);
      } finally { await run.poller.stop(); }
    });

  it('does not slow down for good because the credential is refused now and then', async () => {
    let lists = 0;
    const run = watched(url => {
      if (!url.pathname.endsWith('/chats')) return ok([]);
      lists += 1;
      return lists % 3 === 0 ? { status: 401, json: { code: 99991677 } } : ok([groupChat('oc_group')]);
    }, async () => {});
    run.poller.start();
    try {
      await eventually(() => expect(run.clock.now - NOW).toBeGreaterThan(60 * MINUTE));
      // The pauses after a refusal would otherwise add up to five minutes each.
      expect(lists).toBeGreaterThan(100);
    } finally { await run.poller.stop(); }
  });

  it('reports that no group can be read', async () => {
    const run = watched(url => url.pathname.endsWith('/chats')
      ? ok([groupChat('oc_a'), groupChat('oc_b')]) : { status: 403, json: { code: 230027 } }, async () => {});
    run.poller.start();
    try { await eventually(() => expect(run.states).toEqual(['credential'])); } finally { await run.poller.stop(); }
  });

  it('asks less and less often when the chats are listed but reading them is not authorized', async () => {
    const reads: number[] = [];
    const run = watched((url, now) => {
      if (url.pathname.endsWith('/chats')) return ok([groupChat('oc_group')]);
      reads.push(now - NOW);
      return { status: 400, json: { code: 99991679 } };
    }, async () => {});
    run.poller.start();
    try {
      await eventually(() => expect(run.clock.now - NOW).toBeGreaterThan(60 * MINUTE));
      expect(run.states).toEqual(['credential']);
      expect(reads.length).toBeLessThan(30);
    } finally { await run.poller.stop(); }
  });

  it('reports a rate limit that always cuts the topics off', async () => {
    const reply = rawMessage('om_question', '@Owner /ai hi', 'oc_group', { thread: 'omt_topic', root: 'om_root', parent: 'om_root' });
    const run = watched(url => url.pathname.endsWith('/chats') ? ok([groupChat('oc_group')])
      : url.searchParams.get('container_id_type') === 'thread' ? { status: 429, json: { code: 99991400 } } : ok([reply]), async () => {});
    run.poller.start();
    try {
      await eventually(() => expect(run.clock.now - NOW).toBeGreaterThan(20 * MINUTE));
      expect(run.states).toEqual(['provider']);
    } finally { await run.poller.stop(); }
  });

  it('reports that nothing is read because answers could not be sent', async () => {
    const run = watched(() => ok([]), async () => {}, {
      probeCapabilities: async () => ({ ...platformReady(), userAuthorizedSendAsUser: false }),
    });
    run.poller.start();
    try { await eventually(() => expect(run.states).toEqual(['delivery_unavailable'])); } finally { await run.poller.stop(); }
  });

  it('shows that it is still at it with every handled message, even within one long round', async () => {
    const run = watched(url => url.pathname.endsWith('/chats') ? ok([groupChat('oc_group')])
      : ok([1, 2, 3].map(index => rawMessage(`om_${index}`, '@Owner /ai hi', 'oc_group', { createdAtMs: NOW + index }))), async () => {});
    run.poller.start();
    try {
      await eventually(() => expect(run.reports).toContain('ok'));
      expect(run.reports.slice(0, run.reports.indexOf('ok'))).toEqual(['working', 'working', 'working', 'working']);
    } finally { await run.poller.stop(); }
  });

  it('skips a question that can never be handled, tells the owner, and answers the next one', async () => {
    const delivered: Array<{ id: string; at: number }> = [];
    const settled = new Set<string>();
    const run = watched((url, now) => url.pathname.endsWith('/chats') ? ok([groupChat('oc_group')]) : ok([
      rawMessage('om_bad', '@Owner /ai first'), rawMessage('om_next', '@Owner /ai second', 'oc_group', { createdAtMs: NOW + 2 }),
    ]), async (message, now) => {
      if (message.openMessageId === 'om_bad') throw new Error('fixture_cannot_handle');
      delivered.push({ id: message.openMessageId!, at: now - NOW });
    }, {
      hasPersistedSettlement: (_chat: string, id: string) => settled.has(id),
      recordPersistedSettlement: (_chat: string, id: string) => { settled.add(id); },
    });
    run.poller.start();
    try {
      await eventually(() => expect(delivered).toHaveLength(1));
      expect(delivered[0].id).toBe('om_next');
      // The decision outlives the cursor, which can be evicted.
      expect(settled).toEqual(new Set(['om_bad', 'om_next']));
      // Long enough for a passing failure, and well before the question is too old.
      expect(delivered[0].at).toBeGreaterThanOrEqual(5 * MINUTE);
      expect(delivered[0].at).toBeLessThan(10 * MINUTE);
      const end = run.clock.now + 30 * MINUTE;
      await eventually(() => expect(run.clock.now).toBeGreaterThan(end));
      expect(run.unanswered).toEqual(['om_bad']);
      expect(delivered).toHaveLength(1);
      expect(run.states).toEqual(['ok']);
    } finally { await run.poller.stop(); }
  });

  it('does not give up on a question because the poller was stopped', async () => {
    let hanging = false;
    const settled: string[] = [];
    const run = watched(url => url.pathname.endsWith('/chats') ? ok([groupChat('oc_group')]) : ok([rawMessage('om_question', '@Owner /ai hi')]),
      async (_message, now) => {
        if (now - NOW < 5 * MINUTE) throw new Error('fixture_busy');
        hanging = true;
        return new Promise<void>(() => {});
      }, {
        // Few attempts, so that the one that is interrupted comes after the limit.
        minIntervalMs: MINUTE, maxIntervalMs: MINUTE, maxErrorBackoffMs: 10 * MINUTE, random: () => 1,
        recordPersistedSettlement: (_chat: string, message: string) => { settled.push(message); },
      });
    run.poller.start();
    await eventually(() => expect(hanging).toBe(true));
    await run.poller.stop();
    expect(run.unanswered).toEqual([]);
    expect(settled).toEqual([]);
  });

  it('answers a question whose handling fails only for a few minutes', async () => {
    const delivered: string[] = [];
    const run = watched(url => url.pathname.endsWith('/chats') ? ok([groupChat('oc_group')]) : ok([rawMessage('om_question', '@Owner /ai hi')]),
      async (message, now) => {
        if (now - NOW < 4 * MINUTE) throw new Error('fixture_busy');
        delivered.push(message.openMessageId!);
      });
    run.poller.start();
    try {
      await eventually(() => expect(delivered).toEqual(['om_question']));
      expect(run.unanswered).toEqual([]);
    } finally { await run.poller.stop(); }
  });
});
