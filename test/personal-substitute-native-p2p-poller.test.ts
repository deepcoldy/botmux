import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { deferred } from './helpers/feedback-deferred.js';
import {
  PersonalSubstituteNativeP2pPoller,
  type PersonalSubstituteNativeP2pPollerOptions,
} from '../src/core/personal-substitute-native-p2p-poller.js';
import {
  PersonalSubstituteNativeP2pStore,
} from '../src/services/personal-substitute-native-p2p-store.js';
import {
  PRIVATE_BOT_P2P_READ_AND_REACT_OAUTH_SCOPES,
  PRIVATE_BOT_P2P_SUBSTITUTE_OAUTH_SCOPES,
} from '../src/utils/lark-scope-catalog.js';
import {
  composeEffectiveSubstituteMode,
  type EffectiveSubstituteMode,
} from '../src/core/personal-substitute-runtime.js';
import {
  createPersonalSubstituteInboundDelivery,
  admitPersonalSubstituteInboundMessage,
  PersonalSubstituteMessageDedupLedger,
} from '../src/core/personal-substitute-inbound.js';
import type { ImUserBridgeInboundMessage } from '../src/core/plugins/im-user-bridge/protocol.js';
import {
  advanceNativeP2pResetGeneration,
  archiveNativeP2pEvictedChats,
  hasNativeP2pAdmission,
  hasNativeP2pSettlement,
  readNativeP2pChatTopicBaselines,
  readNativeP2pChatWatermarks,
  recordNativeP2pSettlement,
  sessionStoreSqliteDir,
  init as initSessionStore,
  updateSession,
} from '../src/services/session-store.js';
import { registerBot } from '../src/bot-registry.js';
import { nativeP2pAdmissionWrite } from '../src/core/personal-substitute-native-p2p-admission.js';
import { notePersonalSubstituteOwnerMessage } from '../src/services/personal-substitute-state-store.js';
import { buildNativeP2pQuoteHint } from '../src/im/lark/quote-hint.js';
import { planPersonalReplyForAdmission } from '../src/core/personal-substitute-reply-plan.js';

const NOW = Date.parse('2026-12-20T08:00:00.000Z');
const BOT = {
  larkAppId: 'cli_native', larkAppSecret: 'fixture-secret', brand: 'feishu' as const,
};
const OWNER = { openId: 'ou_owner', unionId: 'on_owner', userId: 'owner-user', name: 'Owner' };
const directories: string[] = [];
const directChat = { chat_id: 'oc_direct', chat_mode: 'p2p', external: false, p2p_target_type: 'user', p2p_target_id: 'ou_peer' };

function directory(): string {
  const value = mkdtempSync(join(tmpdir(), 'botmux-native-p2p-'));
  directories.push(value);
  return value;
}

function persistedChatIds(store: PersonalSubstituteNativeP2pStore): string[] {
  const persisted = JSON.parse(readFileSync(store.filename, 'utf8'));
  return Object.keys(persisted.bots.cli_native?.ou_owner?.chats ?? {});
}

afterEach(() => {
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true });
});

function nativeMode(patch: Record<string, unknown> = {}): EffectiveSubstituteMode {
  return composeEffectiveSubstituteMode('cli_native', undefined, {
    enabled: true,
    targetBotAppId: 'cli_native',
    targets: [OWNER],
    nativeP2pEnabled: true,
    enableDm: true,
    triggerPrefixes: ['/ai'],
    ...patch,
  });
}

function rawMessage(id: string, createdAtMs: number, text: string, senderOpenId = 'ou_peer', rest = false) {
  return {
    message_id: id,
    chat_id: 'oc_direct',
    msg_type: 'text',
    create_time: String(createdAtMs),
    sender: rest ? {
      id: senderOpenId,
      id_type: 'open_id',
      sender_type: 'user',
    } : {
      sender_type: 'user',
      sender_id: { open_id: senderOpenId, union_id: senderOpenId === 'ou_owner' ? 'on_owner' : 'on_peer' },
    },
    body: { content: JSON.stringify({ text }) },
  };
}

function readyScopes() {
  return {
    state: 'ready' as const,
    grantedScopes: [...PRIVATE_BOT_P2P_SUBSTITUTE_OAUTH_SCOPES],
    missingScopes: [],
    expiresAt: '2026-12-21T00:00:00.000Z',
  };
}

function optionsFor(
  store: PersonalSubstituteNativeP2pStore,
  get: NonNullable<PersonalSubstituteNativeP2pPollerOptions['get']>,
  deliver: (message: ImUserBridgeInboundMessage) => Promise<void>,
  patch: Record<string, unknown> = {},
) {
  return {
    larkAppId: 'cli_native',
    readMode: () => nativeMode(),
    bot: () => BOT,
    store,
    deliver,
    get,
    post: async (_path: string, body: unknown) => ({ status: 200, json: { code: 0, data: {
      items: (body as { chat_ids: string[] }).chat_ids.map(chat_id => ({ ...directChat, chat_id })),
    } } }),
    checkScopes: () => readyScopes(),
    resolveToken: async () => ({
      accessToken: 'fixture-user-token', scopes: [...PRIVATE_BOT_P2P_SUBSTITUTE_OAUTH_SCOPES],
    }),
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
  };
}

async function eventually(assertion: () => void): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    try { assertion(); return; } catch { /* retry observable behavior */ }
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assertion();
}

describe('native private-Bot P2P adaptive polling', () => {
  it('cold-starts at the current watermark, filters groups, and never replays old direct messages', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    const delivered: ImUserBridgeInboundMessage[] = [];
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        expect(url.searchParams.get('types')).toBe('p2p');
        expect(url.searchParams.get('sort_type')).toBe('ByActiveTimeDesc');
        return { status: 200, json: { code: 0, data: { items: [
          { chat_id: 'oc_direct', chat_mode: 'p2p', external: false, name: 'Peer' },
          { chat_id: 'oc_group', chat_mode: 'group', external: false },
        ], has_more: false } } };
      }
      expect(url.searchParams.get('container_id')).toBe('oc_direct');
      expect(url.searchParams.get('sort_type')).toBe('ByCreateTimeAsc');
      return { status: 200, json: { code: 0, data: { items: [
        rawMessage('om_old', NOW - 10_000, '/ai old'),
        rawMessage('om_new', NOW + 1, '/ai new'),
      ], has_more: false } } };
    });
    // Observe the completed cold-start round before another poll can begin.
    let roundComplete!: () => void;
    const firstRound = new Promise<void>(resolve => { roundComplete = resolve; });
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, async message => {
      delivered.push(message);
    }, {
      sleep: (_ms: number, signal: AbortSignal) => new Promise<boolean>(resolve => {
        roundComplete();
        if (signal.aborted) { resolve(false); return; }
        signal.addEventListener('abort', () => resolve(false), { once: true });
      }),
    }));
    poller.start();
    try {
      await firstRound;
      expect(delivered.map(message => message.openMessageId)).toEqual(['om_new']);
      expect(delivered[0]).toMatchObject({ chatType: 'p2p', chatMode: 'direct', text: '/ai new' });
      expect(store.cursor('cli_native', 'ou_owner', 'oc_direct')?.watermarkMs).toBe(NOW + 1);
      expect(get.mock.calls.filter(call => new URL(call[0]).pathname.endsWith('/messages'))).toHaveLength(1);
    } finally {
      await poller.stop();
    }
  });

  it('captures a newly visible old contact from the original baseline without replaying earlier history', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    store.ensureOwner('cli_native', 'ou_owner', 0, NOW);
    const delivered: string[] = [];
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      return url.pathname.endsWith('/chats')
        ? { status: 200, json: { code: 0, data: { items: [
          { chat_id: 'oc_direct', chat_mode: 'p2p', p2p_target_type: 'user', external: false },
        ], has_more: false } } }
        : { status: 200, json: { code: 0, data: { items: [
          rawMessage('om_before_baseline', NOW - 1, '/ai old'),
          rawMessage('om_after_baseline_before_round', NOW + 1, '/ai new'),
        ], has_more: false } } };
    });
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, async message => {
      delivered.push(message.openMessageId!);
    }, { now: () => NOW + 10_000 }));
    poller.start();
    try {
      await eventually(() => expect(delivered).toEqual(['om_after_baseline_before_round']));
      expect(store.cursor('cli_native', 'ou_owner', 'oc_direct')?.watermarkMs).toBe(NOW + 1);
    } finally {
      await poller.stop();
    }
  });

  it('skips explicit Bot DMs while retaining human and forward-compatible missing target types', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    const messageChats: string[] = [];
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        return { status: 200, json: { code: 0, data: { items: [
          { chat_id: 'oc_bot', chat_mode: 'p2p', p2p_target_type: 'bot', external: false },
          { chat_id: 'oc_user', chat_mode: 'p2p', p2p_target_type: 'user', external: false },
          { chat_id: 'oc_missing_type', chat_mode: 'p2p', external: false },
        ], has_more: false } } };
      }
      messageChats.push(url.searchParams.get('container_id')!);
      return { status: 200, json: { code: 0, data: { items: [], has_more: false } } };
    });
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, async () => {}));
    poller.start();
    try {
      await eventually(() => expect(messageChats.length).toBeGreaterThanOrEqual(2));
      expect(messageChats.slice(0, 2)).toEqual(['oc_user', 'oc_missing_type']);
      expect(messageChats).not.toContain('oc_bot');
      expect(persistedChatIds(store)).toEqual(['oc_user', 'oc_missing_type']);
    } finally {
      await poller.stop();
    }
  });

  it('answers what a restart missed, but nothing that is history by then', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    const MINUTE = 60_000;
    const sent: ReturnType<typeof rawMessage>[] = [];
    const delivered: string[] = [];
    let now = NOW;
    const polled = async () => {
      let roundComplete!: () => void;
      const round = new Promise<void>(resolve => { roundComplete = resolve; });
      const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(store, async urlText => {
        const url = new URL(urlText);
        const from = Number(url.searchParams.get('start_time')) * 1_000;
        return { status: 200, json: { code: 0, data: {
          items: url.pathname.endsWith('/chats') ? [{ chat_id: 'oc_direct', chat_mode: 'p2p', external: false }]
            : sent.filter(message => Number(message.create_time) >= from),
          has_more: false,
        } } };
      }, async message => { delivered.push(message.openMessageId!); }, {
        now: () => now,
        sleep: (_ms: number, signal: AbortSignal) => new Promise<boolean>(resolve => {
          roundComplete();
          if (signal.aborted) { resolve(false); return; }
          signal.addEventListener('abort', () => resolve(false), { once: true });
        }),
      }));
      poller.start();
      await round;
      await poller.stop();
    };
    await polled();
    sent.push(rawMessage('om_missed', now + 1, '/ai one'));
    now += 10 * MINUTE;
    await polled();
    expect(delivered).toEqual(['om_missed']);

    sent.push(rawMessage('om_stale', now + 1, '/ai two'));
    now += 180 * MINUTE;
    sent.push(rawMessage('om_recent', now - 5 * MINUTE, '/ai three'));
    await polled();
    expect(delivered).toEqual(['om_missed', 'om_recent']);
  });

  it('resumes durable cursors after restart without duplicate answers and accepts a new same-millisecond id', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    let items = [rawMessage('om_once', NOW + 1, '/ai once')];
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      return url.pathname.endsWith('/chats')
        ? { status: 200, json: { code: 0, data: { items: [{ chat_id: 'oc_direct', chat_mode: 'p2p', external: false }], has_more: false } } }
        : { status: 200, json: { code: 0, data: { items, has_more: false } } };
    });
    const firstDelivery = vi.fn(async () => {});
    const first = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, firstDelivery));
    first.start();
    await eventually(() => expect(firstDelivery).toHaveBeenCalledTimes(1));
    await first.stop();

    const secondDelivery = vi.fn(async () => {});
    const second = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, secondDelivery));
    second.start();
    await eventually(() => expect(get.mock.calls.filter(call => new URL(call[0]).pathname.endsWith('/messages')).length).toBeGreaterThan(1));
    await second.stop();
    expect(secondDelivery).not.toHaveBeenCalled();

    items = [...items, rawMessage('om_after_restart', NOW + 1, '/ai same-millisecond follow-up')];
    const thirdDelivery = vi.fn(async () => {});
    const third = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, thirdDelivery));
    third.start();
    try {
      await eventually(() => expect(thirdDelivery).toHaveBeenCalledTimes(1));
      expect(thirdDelivery.mock.calls[0][0].openMessageId).toBe('om_after_restart');
    } finally {
      await third.stop();
    }
  });

  it('backs off with jitter after 429/5xx and recovers without advancing the cursor', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    const sleeps: number[] = [];
    let discoveryCalls = 0;
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        discoveryCalls += 1;
        if (discoveryCalls === 1) return { status: 429, json: { code: 99991400 } };
        if (discoveryCalls === 2) return { status: 503, json: { code: 0 } };
        return { status: 200, json: { code: 0, data: { items: [], has_more: false } } };
      }
      throw new Error('unexpected message read');
    });
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, async () => {}, {
      minIntervalMs: 100,
      maxErrorBackoffMs: 5_000,
      random: () => 0.5,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        await new Promise(resolve => setTimeout(resolve, 1));
        return true;
      },
    }));
    poller.start();
    try {
      await eventually(() => expect(discoveryCalls).toBeGreaterThanOrEqual(3));
      expect(sleeps.slice(0, 2)).toEqual([75, 150]);
      expect(store.cursor('cli_native', 'ou_owner', 'oc_direct')).toBeUndefined();
    } finally {
      await poller.stop();
    }
  });

  it('retries transient transport failures inside one request before using fresh connections', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    const sleeps: number[] = [];
    const freshConnections: boolean[] = [];
    let attempts = 0;
    const get = vi.fn(async (_url: string, options: { freshConnection?: boolean } = {}) => {
      freshConnections.push(options.freshConnection ?? true);
      attempts += 1;
      if (attempts <= 2) throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
      return { status: 200, json: { code: 0, data: { items: [], has_more: false } } };
    });
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, async () => {}, {
      sleep: async (ms: number) => {
        sleeps.push(ms);
        await new Promise(resolve => setTimeout(resolve, 1));
        return true;
      },
    }));
    poller.start();
    try {
      await eventually(() => expect(attempts).toBeGreaterThanOrEqual(3));
      expect(freshConnections.slice(0, 3)).toEqual([false, true, true]);
      expect(sleeps.slice(0, 2)).toEqual([200, 600]);
      expect(sleeps.filter(ms => ms >= 1_000)).toEqual([]);
    } finally {
      await poller.stop();
    }
  });

  it('does not issue another transport attempt when stopped during request retry backoff', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    const get = vi.fn(async () => {
      throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    });
    let retryStarted!: () => void;
    const retry = new Promise<void>(resolve => { retryStarted = resolve; });
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, async () => {}, {
      sleep: async (_ms: number, signal: AbortSignal) => {
        retryStarted();
        return new Promise<boolean>(resolve => {
          if (signal.aborted) { resolve(false); return; }
          signal.addEventListener('abort', () => resolve(false), { once: true });
        });
      },
    }));
    poller.start();
    await retry;
    await poller.stop();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('keeps a 500-chat account on the active first page and detects its newest message in one tick', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    const chats = Array.from({ length: 500 }, (_, index) => ({
      chat_id: `oc_direct_${index}`, chat_mode: 'p2p', p2p_target_type: 'user', external: false,
    }));
    const delivered: string[] = [];
    const discoveryTokens: string[] = [];
    const pageSizes: string[] = [];
    let messageReads = 0;
    let releaseDelivery!: () => void;
    const deliveryGate = new Promise<void>(resolve => { releaseDelivery = resolve; });
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        const token = url.searchParams.get('page_token') ?? '';
        discoveryTokens.push(token);
        pageSizes.push(url.searchParams.get('page_size')!);
        const offset = token ? Number(token.slice(1)) : 0;
        const nextOffset = offset + 50;
        return { status: 200, json: { code: 0, data: {
          items: chats.slice(offset, nextOffset), has_more: nextOffset < chats.length,
          page_token: `p${nextOffset}`,
        } } };
      }
      messageReads += 1;
      const chatId = url.searchParams.get('container_id')!;
      return { status: 200, json: { code: 0, data: { items: chatId === 'oc_direct_0' ? [
        { ...rawMessage('om_active_now', NOW + 1, '/ai active'), chat_id: chatId },
      ] : [], has_more: false } } };
    });
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, async message => {
      delivered.push(message.openMessageId!);
      await deliveryGate;
    }));
    poller.start();
    try {
      await eventually(() => expect(delivered).toEqual(['om_active_now']));
      expect(discoveryTokens).toEqual(['']);
      expect(pageSizes).toEqual(['50']);
      expect(messageReads).toBe(1);
      expect(persistedChatIds(store)).toHaveLength(50);
    } finally {
      releaseDelivery();
      await poller.stop();
    }
  });

  it('auto-activates platform DMs without the legacy switch and needs only read/reaction scopes', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    let mode = nativeMode({ transport: 'platform', nativeP2pEnabled: false });
    const get = vi.fn(async () => ({
      status: 200, json: { code: 0, data: { items: [], has_more: false } },
    }));
    const checkScopes = vi.fn((
      _appId: string, _brand: string, _openId: string, _scopes: readonly string[],
    ) => ({
      state: 'ready' as const,
      grantedScopes: [...PRIVATE_BOT_P2P_READ_AND_REACT_OAUTH_SCOPES],
      missingScopes: [],
    }));
    const resolveToken = vi.fn(async () => ({
      accessToken: 'read-react-only-token', scopes: [...PRIVATE_BOT_P2P_READ_AND_REACT_OAUTH_SCOPES],
    }));
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, async () => {}, {
      readMode: () => mode, checkScopes, resolveToken,
    }));
    poller.start();
    try {
      await eventually(() => expect(get).toHaveBeenCalled());
      expect(checkScopes).toHaveBeenCalledWith(
        'cli_native', 'feishu', 'ou_owner', PRIVATE_BOT_P2P_READ_AND_REACT_OAUTH_SCOPES,
      );
      expect(checkScopes.mock.calls[0][3]).toHaveLength(3);
      expect(checkScopes.mock.calls[0][3]).not.toContain('im:message.send_as_user');
      expect(resolveToken).toHaveBeenCalled();

      mode = nativeMode({ transport: 'platform', nativeP2pEnabled: false, enableDm: false });
      poller.reconcile();
      get.mockClear();
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(get).not.toHaveBeenCalled();
      expect(persistedChatIds(store)).toEqual([]);
    } finally {
      await poller.stop();
    }
  });

  it('keeps platform auto-activation fail-closed when a read/reaction scope is missing', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    const get = vi.fn();
    const resolveToken = vi.fn();
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, async () => {}, {
      readMode: () => nativeMode({ transport: 'platform', nativeP2pEnabled: false }),
      checkScopes: () => ({
        state: 'missing', grantedScopes: ['im:chat:read'],
        missingScopes: ['im:message.p2p_msg:get_as_user'],
      }),
      resolveToken,
    }));
    poller.start();
    await new Promise(resolve => setTimeout(resolve, 30));
    await poller.stop();
    expect(get).not.toHaveBeenCalled();
    expect(resolveToken).not.toHaveBeenCalled();
  });

  it('fails closed before token resolution or network when any required scope is missing', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    const get = vi.fn();
    const resolveToken = vi.fn();
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, async () => {}, {
      checkScopes: () => ({
        state: 'missing', grantedScopes: ['im:chat:read'],
        missingScopes: ['im:message.p2p_msg:get_as_user'],
      }),
      resolveToken,
    }));
    poller.start();
    await new Promise(resolve => setTimeout(resolve, 30));
    await poller.stop();
    expect(get).not.toHaveBeenCalled();
    expect(resolveToken).not.toHaveBeenCalled();
  });

  it('stops provider polling after a revoked token until the local grant changes', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    const get = vi.fn(async () => ({ status: 401, json: { code: 99991677 } }));
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, async () => {}));
    poller.start();
    await eventually(() => expect(get).toHaveBeenCalledTimes(1));
    await new Promise(resolve => setTimeout(resolve, 40));
    await poller.stop();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it('aborts an in-flight request and leaves no loop running on stop', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    let requestSignal: AbortSignal | undefined;
    const get = vi.fn((_url: string, options: { signal?: AbortSignal } = {}) => new Promise<{ status: number; json: unknown }>((_resolve, reject) => {
      requestSignal = options.signal;
      options.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, async () => {}));
    poller.start();
    await eventually(() => expect(get).toHaveBeenCalledTimes(1));
    await poller.stop();
    expect(requestSignal?.aborted).toBe(true);
    const calls = get.mock.calls.length;
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(get).toHaveBeenCalledTimes(calls);
  });

  it('preserves REST sender authority for ignored users, readonly guests and pre-receipt echoes', async () => {
    const dataDir = directory();
    const previousDataDir = process.env.SESSION_DATA_DIR;
    process.env.SESSION_DATA_DIR = dataDir;
    const store = new PersonalSubstituteNativeP2pStore(dataDir);
    const handleNewTopic = vi.fn(async () => {});
    const delivered: ImUserBridgeInboundMessage[] = [];
    const echoContent = JSON.stringify({ zh_cn: { content: [[{ tag: 'text', text: 'answer' }]] } });
    const { notePersonalSubstituteOwnerOutbound, commitPersonalSubstituteOwnerOutbound } = await import('../src/services/personal-substitute-state-store.js');
    const echoHandle = notePersonalSubstituteOwnerOutbound(
      'cli_native', 'rest-echo-request', 'post', echoContent, ['oc_direct'], { openId: 'ou_owner' }, NOW,
    );
    expect(commitPersonalSubstituteOwnerOutbound(echoHandle)).toBe(true);
    const echo = {
      ...rawMessage('om_rest_echo', NOW + 4, '', 'ou_owner', true),
      msg_type: 'post', body: { content: echoContent },
    };
    const mode = nativeMode({
      dmTriggerPrefixes: ['/ai'], ignoredSenderOpenIds: ['ou_muted'],
    });
    const deliver = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_native', resolveMode: () => mode,
      ownsSession: () => false, handleNewTopic, handleThreadReply: vi.fn(),
      admissionDeps: {
        dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false,
      },
    });
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      return url.pathname.endsWith('/chats')
        ? { status: 200, json: { code: 0, data: { items: [directChat], has_more: false } } }
        : { status: 200, json: { code: 0, data: { items: [
          rawMessage('om_rest_muted', NOW + 1, 'muted', 'ou_muted', true),
          rawMessage('om_rest_owner', NOW + 2, 'I will answer', 'ou_owner', true),
          rawMessage('om_rest_guest', NOW + 3, '/ai guest question', 'ou_peer', true),
          echo,
        ], has_more: false } } };
    });
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, async (message, context) => {
      delivered.push(message);
      await deliver(message, context);
    }, { readMode: () => mode }));
    poller.start();
    try {
      await eventually(() => expect(handleNewTopic).toHaveBeenCalledTimes(1));
      const echoMessage = delivered.find(message => message.providerMessageId === 'om_rest_echo');
      expect(echoMessage?.postContent).toBe(echoContent);
      expect(handleNewTopic.mock.calls[0][1].substituteTrigger).toMatchObject({
        sessionLane: 'read-only',
        personalEvidence: { sender: { openId: 'ou_peer' }, bridge: { nativeP2p: true } },
      });
      expect(store.cursor('cli_native', 'ou_owner', 'oc_direct')?.settledMessageIds.has('om_rest_echo')).toBe(true);
    } finally {
      await poller.stop();
      initSessionStore('cli_native_test_cleanup');
      if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = previousDataDir;
    }
  });

  it('parses REST string-id mentions without confusing app_id with a human id', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    const delivered: ImUserBridgeInboundMessage[] = [];
    const items = [
      {
        ...rawMessage('om_rest_mention', NOW + 1, '/ai hello', 'ou_peer', true),
        mentions: [{
          id: 'ou_owner', id_type: 'open_id', key: '@_user_1', name: 'Owner',
        }],
      },
      {
        ...rawMessage('om_app_mention', NOW + 2, '/ai hi', 'ou_peer', true),
        mentions: [{
          id: 'cli_app', id_type: 'app_id', key: '@_user_1', name: 'App',
        }],
      },
    ];
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        return { status: 200, json: { code: 0, data: {
          items: [{ chat_id: 'oc_direct', chat_mode: 'p2p', external: false }], has_more: false,
        } } };
      }
      return { status: 200, json: { code: 0, data: { items, has_more: false } } };
    });
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, async message => {
      delivered.push(message);
    }));
    poller.start();
    try {
      await eventually(() => expect(delivered).toHaveLength(2));
      expect(delivered[0]!.mentions).toEqual([
        { openId: 'ou_owner', key: '@_user_1', name: 'Owner' },
      ]);
      expect(delivered[1]!.mentions).toEqual([{ key: '@_user_1', name: 'App' }]);
      expect(delivered[1]!.mentions[0]!.openId).toBeUndefined();
    } finally {
      await poller.stop();
    }
  });

  it('does not preserve a human open_id when app and human sender identities coexist', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    const delivered: ImUserBridgeInboundMessage[] = [];
    const item = {
      ...rawMessage('om_sender_app_human', NOW + 1, '/ai hello', 'ou_owner', true),
      sender: {
        id: 'cli_other',
        id_type: 'app_id',
        sender_type: 'user',
        sender_id: { open_id: 'ou_owner' },
      },
    };
    const items = [
      item,
      {
        ...rawMessage('om_app_only_sender', NOW + 2, '/ai hello', 'ou_owner', true),
        sender: { id: 'cli_app', id_type: 'app_id', sender_type: 'user' },
      },
      {
        ...rawMessage('om_app_namespace_missing_id', NOW + 3, '/ai hello', 'ou_owner', true),
        sender: {
          id_type: 'app_id',
          sender_type: 'user',
          sender_id: { open_id: 'ou_owner' },
        },
      },
      {
        ...rawMessage('om_conflicting_id_type', NOW + 4, '/ai hello', 'ou_owner', true),
        sender: {
          id: 'ou_owner',
          id_type: 'open_id',
          idType: 'app_id',
          sender_type: 'user',
        },
      },
    ];
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        return { status: 200, json: { code: 0, data: {
          items: [{ chat_id: 'oc_direct', chat_mode: 'p2p', external: false }], has_more: false,
        } } };
      }
      return { status: 200, json: { code: 0, data: { items, has_more: false } } };
    });
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, async message => {
      delivered.push(message);
    }));
    poller.start();
    try {
      await eventually(() => expect(delivered).toHaveLength(4));
      expect(delivered[0]!.sender).not.toMatchObject({ isSelf: true, openId: 'ou_owner' });
      expect(delivered[0]!.sender.senderType).toBe('unknown');
      expect(delivered[1]!.sender.senderType).toBe('unknown');
      expect(delivered[2]!.sender.senderType).toBe('unknown');
      expect(delivered[3]!.sender.senderType).toBe('unknown');
    } finally {
      await poller.stop();
    }
  });

  it('continues a frozen page chain after 100 same-second messages and a restart', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    const items = Array.from({ length: 101 }, (_, index) =>
      rawMessage(`om_${String(index).padStart(3, '0')}`, NOW + 1, `/ai ${index}`));
    const tokens: string[] = [];
    const starts: string[] = [];
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        return { status: 200, json: { code: 0, data: { items: [{ chat_id: 'oc_direct', chat_mode: 'p2p', external: false }], has_more: false } } };
      }
      const token = url.searchParams.get('page_token') ?? '';
      tokens.push(token);
      starts.push(url.searchParams.get('start_time')!);
      const offset = token === '' ? 0 : token === 'p2' ? 50 : 100;
      const pageItems = items.slice(offset, offset + 50);
      const next = offset === 0 ? 'p2' : offset === 50 ? 'p3' : undefined;
      return { status: 200, json: { code: 0, data: { items: pageItems, has_more: !!next, ...(next ? { page_token: next } : {}) } } };
    });
    const firstDelivery = vi.fn(async () => {});
    const first = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, firstDelivery, {
      sleep: async (_ms: number, signal: AbortSignal) => {
        if (firstDelivery.mock.calls.length < 100) {
          await new Promise(resolve => setTimeout(resolve, 1));
          return true;
        }
        return new Promise<boolean>(resolve => {
          if (signal.aborted) { resolve(false); return; }
          signal.addEventListener('abort', () => resolve(false), { once: true });
        });
      },
    }));
    first.start();
    await eventually(() => expect(firstDelivery).toHaveBeenCalledTimes(100));
    await first.stop();
    expect(store.cursor('cli_native', 'ou_owner', 'oc_direct')?.continuation?.pageToken).toBe('p3');

    const secondDelivery = vi.fn(async () => {});
    const second = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, secondDelivery));
    second.start();
    try {
      await eventually(() => expect(secondDelivery).toHaveBeenCalledTimes(1));
      expect(secondDelivery.mock.calls[0][0].openMessageId).toBe('om_100');
      expect(tokens.slice(0, 3)).toEqual(['', 'p2', 'p3']);
      expect(new Set(starts.slice(0, 3)).size).toBe(1);
      expect(firstDelivery.mock.calls.map(call => call[0].openMessageId)).toHaveLength(100);
    } finally {
      await second.stop();
    }
  });

  it('uses at most one supplemental page when Bots crowd page one, then restarts at page one', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    const bots = Array.from({ length: 45 }, (_, index) => ({
      chat_id: `oc_bot_${index}`, chat_mode: 'p2p', p2p_target_type: 'bot', external: false,
    }));
    const humans = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => ({
      chat_id: `oc_${prefix}_${index}`, chat_mode: 'p2p', p2p_target_type: 'user', external: false,
    }));
    const tokens: string[] = [];
    const messageChats: string[] = [];
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/messages')) {
        messageChats.push(url.searchParams.get('container_id')!);
        return { status: 200, json: { code: 0, data: { items: [], has_more: false } } };
      }
      const token = url.searchParams.get('page_token') ?? '';
      tokens.push(token);
      if (token === '') {
        return { status: 200, json: { code: 0, data: {
          items: [...bots, ...humans('first', 5)], has_more: true, page_token: 'p2',
        } } };
      }
      if (token === 'p2') {
        return { status: 200, json: { code: 0, data: {
          items: humans('second', 25), has_more: true, page_token: 'p3',
        } } };
      }
      throw new Error(`unexpected historical page ${token}`);
    });
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, async () => {}));
    poller.start();
    try {
      await eventually(() => expect(tokens.length).toBeGreaterThanOrEqual(4));
      expect(tokens.slice(0, 4)).toEqual(['', 'p2', '', 'p2']);
      expect(tokens).not.toContain('p3');
      expect(messageChats.some(chatId => chatId.startsWith('oc_bot_'))).toBe(false);
      expect(persistedChatIds(store).some(chatId => chatId.startsWith('oc_bot_'))).toBe(false);
    } finally {
      await poller.stop();
    }
  });

  it.each([404, 503])('isolates a failing chat with HTTP %i so a healthy chat still reaches ingress', async failureStatus => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    const delivered: string[] = [];
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        return { status: 200, json: { code: 0, data: { items: [
          { chat_id: 'oc_direct', chat_mode: 'p2p', external: false },
          { chat_id: 'oc_healthy', chat_mode: 'p2p', external: false },
        ], has_more: false } } };
      }
      const chatId = url.searchParams.get('container_id');
      if (chatId === 'oc_direct') return { status: failureStatus, json: { code: 230404 } };
      return { status: 200, json: { code: 0, data: { items: [
        { ...rawMessage('om_healthy', NOW + 1, '/ai healthy'), chat_id: 'oc_healthy' },
      ], has_more: false } } };
    });
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, async message => {
      delivered.push(message.chatId);
    }));
    poller.start();
    try {
      await eventually(() => expect(delivered).toContain('oc_healthy'));
      expect(delivered).not.toContain('oc_direct');
      expect(store.cursor('cli_native', 'ou_owner', 'oc_healthy')?.settledMessageIds.has('om_healthy')).toBe(true);
    } finally {
      await poller.stop();
    }
  });

  it('keeps cursors on config read errors and resets only on a managed epoch change', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    let now = NOW;
    let epoch = 1;
    let items = [rawMessage('om_before_epoch', NOW + 1, '/ai before')];
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      return url.pathname.endsWith('/chats')
        ? { status: 200, json: { code: 0, data: { items: [{ chat_id: 'oc_direct', chat_mode: 'p2p', external: false }], has_more: false } } }
        : { status: 200, json: { code: 0, data: { items, has_more: false } } };
    });
    const firstDelivery = vi.fn(async () => {});
    const first = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, firstDelivery, {
      readMode: () => nativeMode({ nativeP2pEpoch: epoch }), now: () => now,
    }));
    first.start();
    await eventually(() => expect(firstDelivery).toHaveBeenCalledTimes(1));
    await first.stop();

    const unreadable = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, async () => {}, {
      readMode: () => { throw new Error('temporary config failure'); }, now: () => now,
    }));
    unreadable.start();
    await new Promise(resolve => setTimeout(resolve, 30));
    await unreadable.stop();
    expect(store.cursor('cli_native', 'ou_owner', 'oc_direct')?.watermarkMs).toBe(NOW + 1);

    epoch = 2;
    now = NOW + 10_000;
    items = [items[0], rawMessage('om_after_epoch', now + 1, '/ai after')];
    const afterDelivery = vi.fn(async () => {});
    const after = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, afterDelivery, {
      readMode: () => nativeMode({ nativeP2pEpoch: epoch }), now: () => now,
    }));
    after.start();
    try {
      await eventually(() => expect(afterDelivery).toHaveBeenCalledTimes(1));
      expect(afterDelivery.mock.calls[0][0].openMessageId).toBe('om_after_epoch');
      expect(afterDelivery.mock.calls.some(call => call[0].openMessageId === 'om_before_epoch')).toBe(false);
    } finally {
      await after.stop();
    }
  });

  it('does not confuse a persisted reply policy with admission when the real admission write fails', async () => {
    const dataDir = directory();
    const previousDataDir = process.env.SESSION_DATA_DIR;
    process.env.SESSION_DATA_DIR = dataDir;
    const appId = 'cli_native_pre_admission';
    registerBot({ larkAppId: appId, larkAppSecret: 'fixture', cliId: 'claude-code', allowedUsers: ['ou_owner'] });
    initSessionStore(appId);
    const store = new PersonalSubstituteNativeP2pStore(dataDir);
    const firstDelivery = vi.fn(async (message: ImUserBridgeInboundMessage) => {
      const turnId = message.openMessageId!;
      // This is deliberately only the policy projection, not an admission write.
      updateSession({
        sessionId: 'sess_pre_admission', larkAppId: appId, chatId: 'oc_direct',
        status: 'active', scope: 'chat', createdAt: new Date(NOW).toISOString(),
        replyTargets: {
          [turnId]: {
            rootMessageId: turnId, updatedAt: new Date(NOW).toISOString(), substituteOwnerDelivery: true,
            substituteOwnerPolicy: { personal: true, transport: 'private-bot', personalOwner: { openId: 'ou_owner' } },
          },
        },
      } as never);
      throw new Error('injected failure before durable admission');
    });
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      return url.pathname.endsWith('/chats')
        ? { status: 200, json: { code: 0, data: { items: [{ chat_id: 'oc_direct', chat_mode: 'p2p', external: false }], has_more: false } } }
        : { status: 200, json: { code: 0, data: { items: [rawMessage('om_pre_admission', NOW + 1, '/ai retry')], has_more: false } } };
    });
    const options = {
      larkAppId: appId,
      readMode: () => composeEffectiveSubstituteMode(appId, undefined, {
        enabled: true, targetBotAppId: appId, targets: [OWNER], nativeP2pEnabled: true,
      }),
      bot: () => ({ ...BOT, larkAppId: appId }),
      hasPersistedAdmission: (chatId: string, messageId: string) => hasNativeP2pAdmission(appId, chatId, messageId, dataDir),
    };
    const first = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, firstDelivery, options));
    first.start();
    await eventually(() => expect(firstDelivery).toHaveBeenCalledTimes(1));
    await first.stop();
    expect(hasNativeP2pAdmission(appId, 'oc_direct', 'om_pre_admission', dataDir)).toBe(false);
    expect(store.cursor(appId, 'ou_owner', 'oc_direct')?.pendingMessageIds.has('om_pre_admission')).toBe(true);

    const secondDelivery = vi.fn(async () => {});
    const second = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, secondDelivery, options));
    second.start();
    try {
      await eventually(() => expect(secondDelivery).toHaveBeenCalledTimes(1));
      expect(store.cursor(appId, 'ou_owner', 'oc_direct')?.settledMessageIds.has('om_pre_admission')).toBe(true);
    } finally {
      await second.stop();
      initSessionStore('cli_native_pre_admission_cleanup');
      if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = previousDataDir;
    }
  });

  it('heals a cursor after durable Session admission without delivering the same prompt twice', async () => {
    const dataDir = directory();
    const previousDataDir = process.env.SESSION_DATA_DIR;
    process.env.SESSION_DATA_DIR = dataDir;
    const appId = 'cli_native_recovery';
    registerBot({ larkAppId: appId, larkAppSecret: 'fixture', cliId: 'claude-code', allowedUsers: ['ou_owner'] });
    initSessionStore(appId);
    const store = new PersonalSubstituteNativeP2pStore(dataDir);
    let failFirstSettlement = true;
    const settle = store.settleMessage.bind(store);
    store.settleMessage = ((...args: Parameters<typeof settle>) => {
      if (failFirstSettlement) {
        failFirstSettlement = false;
        throw new Error('injected cursor failure');
      }
      return settle(...args);
    }) as typeof store.settleMessage;
    const firstDelivery = vi.fn(async (message: ImUserBridgeInboundMessage) => {
      const turnId = message.openMessageId!;
      const session = {
        sessionId: 'sess_native_recovery', larkAppId: appId, chatId: 'oc_direct',
        status: 'active', scope: 'chat', createdAt: new Date(NOW).toISOString(),
        replyTargets: {
          [turnId]: {
            rootMessageId: turnId, updatedAt: new Date(NOW).toISOString(), substituteOwnerDelivery: true,
            substituteOwnerPolicy: { personal: true, transport: 'private-bot', personalOwner: { openId: 'ou_owner' } },
          },
        },
      } as never;
      updateSession(session, nativeP2pAdmissionWrite(session, turnId));
    });
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      return url.pathname.endsWith('/chats')
        ? { status: 200, json: { code: 0, data: { items: [{ chat_id: 'oc_direct', chat_mode: 'p2p', external: false }], has_more: false } } }
        : { status: 200, json: { code: 0, data: { items: [rawMessage('om_crash_once', NOW + 1, '/ai once')], has_more: false } } };
    });
    const first = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, firstDelivery, {
      larkAppId: appId,
      readMode: () => composeEffectiveSubstituteMode(appId, undefined, {
        enabled: true, targetBotAppId: appId, targets: [OWNER], nativeP2pEnabled: true,
      }),
      bot: () => ({ ...BOT, larkAppId: appId }),
      hasPersistedAdmission: (chatId, messageId) => hasNativeP2pAdmission(appId, chatId, messageId, dataDir),
      sleep: async (_ms: number, signal: AbortSignal) => new Promise<boolean>(resolve => {
        if (signal.aborted) { resolve(false); return; }
        signal.addEventListener('abort', () => resolve(false), { once: true });
      }),
    }));
    first.start();
    await eventually(() => expect(firstDelivery).toHaveBeenCalledTimes(1));
    await first.stop();
    expect(hasNativeP2pAdmission(appId, 'oc_direct', 'om_crash_once', dataDir)).toBe(true);
    expect(store.cursor(appId, 'ou_owner', 'oc_direct')?.pendingMessageIds.has('om_crash_once')).toBe(true);

    const secondDelivery = vi.fn(async () => {});
    const second = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, secondDelivery, {
      larkAppId: appId,
      readMode: () => composeEffectiveSubstituteMode(appId, undefined, {
        enabled: true, targetBotAppId: appId, targets: [OWNER], nativeP2pEnabled: true,
      }),
      bot: () => ({ ...BOT, larkAppId: appId }),
      hasPersistedAdmission: (chatId, messageId) => hasNativeP2pAdmission(appId, chatId, messageId, dataDir),
    }));
    second.start();
    try {
      await eventually(() => expect(store.cursor(appId, 'ou_owner', 'oc_direct')?.settledMessageIds.has('om_crash_once')).toBe(true));
      expect(secondDelivery).not.toHaveBeenCalled();
      expect(store.cursor(appId, 'ou_owner', 'oc_direct')?.pendingMessageIds.size).toBe(0);
    } finally {
      await second.stop();
      initSessionStore('cli_native_recovery_cleanup');
      if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = previousDataDir;
    }
  });
  it('heals a non-admission cursor when SQLite settlement commits before JSON failure', async () => {
    const dataDir = directory();
    const store = new PersonalSubstituteNativeP2pStore(dataDir);
    let failFirstSettlement = true;
    const settle = store.settleMessage.bind(store);
    store.settleMessage = ((...args: Parameters<typeof settle>) => {
      if (failFirstSettlement) {
        failFirstSettlement = false;
        throw new Error('injected JSON settlement failure');
      }
      return settle(...args);
    }) as typeof store.settleMessage;
    const delivery = vi.fn(async () => {});
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      return url.pathname.endsWith('/chats')
        ? { status: 200, json: { code: 0, data: { items: [
          { chat_id: 'oc_direct', chat_mode: 'p2p', external: false },
        ], has_more: false } } }
        : { status: 200, json: { code: 0, data: { items: [
          rawMessage('om_settlement_crash', NOW + 1, '/ai once'),
        ], has_more: false } } };
    });
    const first = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, delivery, {
      hasPersistedAdmission: () => false,
      sleep: async (_ms: number, signal: AbortSignal) => new Promise<boolean>(resolve => {
        if (signal.aborted) { resolve(false); return; }
        signal.addEventListener('abort', () => resolve(false), { once: true });
      }),
    }));
    first.start();
    try {
      await eventually(() => expect(hasNativeP2pSettlement(
        'cli_native', 'oc_direct', 'om_settlement_crash', dataDir,
      )).toBe(true));
      expect(delivery).toHaveBeenCalledTimes(1);
      expect(store.cursor('cli_native', 'ou_owner', 'oc_direct')?.pendingMessageIds
        .has('om_settlement_crash')).toBe(true);
    } finally { await first.stop(); }
    expect(hasNativeP2pAdmission('cli_native', 'oc_direct', 'om_settlement_crash', dataDir)).toBe(false);

    const restarted = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, delivery, {
      hasPersistedAdmission: () => false,
    }));
    restarted.start();
    try {
      await eventually(() => expect(store.cursor('cli_native', 'ou_owner', 'oc_direct')
        ?.settledMessageIds.has('om_settlement_crash')).toBe(true));
      expect(delivery).toHaveBeenCalledTimes(1);
    } finally { await restarted.stop(); }
  });

  it('settles unsupported attachments without creating an empty native prompt', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    const mode = nativeMode({ dmTriggerPrefixes: ['/ai'] });
    const handleNewTopic = vi.fn(async () => {});
    const deliver = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_native', resolveMode: () => mode,
      ownsSession: () => false, handleNewTopic, handleThreadReply: vi.fn(),
      admissionDeps: { dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false },
    });
    const image = {
      ...rawMessage('om_image_only', NOW + 1, ''),
      msg_type: 'image', body: { content: JSON.stringify({ image_key: 'img_fixture', tag: 'img' }) },
    };
    const file = {
      ...rawMessage('om_file_only', NOW + 2, ''),
      msg_type: 'file', body: { content: JSON.stringify({ file_key: 'file_fixture', tag: 'file' }) },
    };
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      return url.pathname.endsWith('/chats')
        ? { status: 200, json: { code: 0, data: { items: [directChat], has_more: false } } }
        : { status: 200, json: { code: 0, data: { items: [
          image, file, rawMessage('om_after_attachments', NOW + 3, '/ai text after attachments'),
        ], has_more: false } } };
    });
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, deliver, { readMode: () => mode }));
    poller.start();
    try {
      await eventually(() => expect(handleNewTopic).toHaveBeenCalledTimes(1));
      expect(handleNewTopic.mock.calls[0][0].message.message_id).toBe('om_after_attachments');
      const cursor = store.cursor('cli_native', 'ou_owner', 'oc_direct');
      expect(cursor?.settledMessageIds.has('om_image_only')).toBe(true);
      expect(cursor?.settledMessageIds.has('om_file_only')).toBe(true);
      expect(cursor?.pendingMessageIds.size).toBe(0);
    } finally {
      await poller.stop();
    }
  });


  it.each([false, true])('settles a durably admitted live turn once and continues after worker loss (post-accept throw=%s)', async postAcceptThrow => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    const mode = nativeMode({ dmTriggerPrefixes: ['/ai'], replyMode: 'thread' });
    const admissions = new Set<string>();
    const handleNewTopic = vi.fn(async (data: { message: { message_id: string } }) => {
      const messageId = data.message.message_id;
      // Native live admission is durable BEFORE worker IPC and any later cleanup.
      admissions.add(messageId);
      if (postAcceptThrow && messageId === 'om_accepted') throw new Error('injected worker loss after durable admission');
    });
    const deliver = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_native', resolveMode: () => mode,
      ownsSession: () => false, handleNewTopic, handleThreadReply: vi.fn(),
      admissionDeps: { dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false },
    });
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      return url.pathname.endsWith('/chats')
        ? { status: 200, json: { code: 0, data: { items: [directChat], has_more: false } } }
        : { status: 200, json: { code: 0, data: { items: [
          rawMessage('om_accepted', NOW + 1, '/ai first turn'), rawMessage('om_successor', NOW + 2, '/ai next turn'),
        ], has_more: false } } };
    });
    const hasPersistedAdmission = (_chatId: string, messageId: string) => admissions.has(messageId);
    const first = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, deliver, {
      readMode: () => mode, hasPersistedAdmission,
    }));
    first.start();
    try {
      await eventually(() => {
        const cursor = store.cursor('cli_native', 'ou_owner', 'oc_direct');
        expect(cursor?.settledMessageIds.has('om_accepted')).toBe(true);
        expect(cursor?.settledMessageIds.has('om_successor')).toBe(true);
      });
      expect(handleNewTopic.mock.calls.map(call => call[0].message.message_id)).toEqual(['om_accepted', 'om_successor']);
      expect(store.cursor('cli_native', 'ou_owner', 'oc_direct')?.pendingMessageIds.size).toBe(0);
    } finally {
      await first.stop();
    }

    const restartedHandler = vi.fn(async () => {});
    const restartedDelivery = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_native', resolveMode: () => mode,
      ownsSession: () => false, handleNewTopic: restartedHandler, handleThreadReply: vi.fn(),
      admissionDeps: { dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false },
    });
    const restarted = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, restartedDelivery, {
      readMode: () => mode, hasPersistedAdmission,
    }));
    restarted.start();
    try {
      await eventually(() => expect(
        get.mock.calls.filter(call => new URL(call[0]).pathname.endsWith('/messages')).length,
      ).toBeGreaterThanOrEqual(3));
      expect(restartedHandler).not.toHaveBeenCalled();
    } finally {
      await restarted.stop();
    }
  });

  it('settles a conclusive policy rejection without waiting for a worker admission', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    const mode = nativeMode({ dmTriggerPrefixes: ['/ai'] });
    const handleNewTopic = vi.fn(async (_data: unknown, ctx: { ingressAdmission?: { admitted: boolean } }) => {
      // rejectSubstituteAdmission uses the generic marker for a conclusive
      // policy refusal; it is not evidence of a live-worker handoff.
      ctx.ingressAdmission!.admitted = true;
    });
    const deliver = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_native', resolveMode: () => mode,
      ownsSession: () => false, handleNewTopic, handleThreadReply: vi.fn(),
      admissionDeps: { dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false },
    });
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      return url.pathname.endsWith('/chats')
        ? { status: 200, json: { code: 0, data: { items: [directChat], has_more: false } } }
        : { status: 200, json: { code: 0, data: { items: [rawMessage('om_policy_refused', NOW + 1, '/ai refused safely')], has_more: false } } };
    });
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, deliver, {
      readMode: () => mode, hasPersistedAdmission: () => false,
    }));
    poller.start();
    try {
      await eventually(() => expect(store.cursor('cli_native', 'ou_owner', 'oc_direct')?.settledMessageIds.has('om_policy_refused')).toBe(true));
      expect(handleNewTopic).toHaveBeenCalledTimes(1);
      expect(store.cursor('cli_native', 'ou_owner', 'oc_direct')?.pendingMessageIds.size).toBe(0);
    } finally {
      await poller.stop();
    }
  });

  it('isolates a deterministic settlement id conflict without starving healthy chats', async () => {
    const dataDir = directory();
    const store = new PersonalSubstituteNativeP2pStore(dataDir);
    recordNativeP2pSettlement('cli_native', 'oc_original', 'om_shared', dataDir);
    let conflictReads = 0;
    let healthyReads = 0;
    const delivered: string[] = [];
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        return { status: 200, json: { code: 0, data: { items: [
          { chat_id: 'oc_conflict', chat_mode: 'p2p', external: false },
          { chat_id: 'oc_healthy', chat_mode: 'p2p', external: false },
        ], has_more: false } } };
      }
      const chatId = url.searchParams.get('container_id')!;
      if (chatId === 'oc_conflict') {
        conflictReads += 1;
        return { status: 200, json: { code: 0, data: { items: [
          { ...rawMessage('om_shared', NOW + 1, '/ai conflict'), chat_id: chatId },
        ], has_more: false } } };
      }
      healthyReads += 1;
      return { status: 200, json: { code: 0, data: { items: [
        { ...rawMessage('om_healthy_conflict', NOW + 1, '/ai healthy'), chat_id: chatId },
      ], has_more: false } } };
    });
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, async message => {
      delivered.push(message.openMessageId!);
    }));
    poller.start();
    try {
      await eventually(() => {
        expect(conflictReads).toBeGreaterThan(0);
        expect(healthyReads).toBeGreaterThan(0);
      });
      expect(delivered).toEqual(['om_healthy_conflict']);
    } finally { await poller.stop(); }
  });

  it('rebuilds a chat query from its watermark when a persisted page token is rejected', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    store.ensureOwner('cli_native', 'ou_owner', 0, NOW);
    store.registerDiscoveredChats({
      larkAppId: 'cli_native', ownerOpenId: 'ou_owner', discoveredAtMs: NOW,
      chats: [{ chatId: 'oc_direct', isExternal: false }],
    });
    store.commitPage({
      larkAppId: 'cli_native', ownerOpenId: 'ou_owner', chatId: 'oc_direct',
      nextPageToken: 'expired-message-token', startTimeSec: Math.floor(NOW / 1_000),
    });
    const delivered: string[] = [];
    const tokens: string[] = [];
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        return { status: 200, json: { code: 0, data: { items: [{ chat_id: 'oc_direct', chat_mode: 'p2p', external: false }], has_more: false } } };
      }
      const token = url.searchParams.get('page_token') ?? '';
      tokens.push(token);
      if (token === 'expired-message-token') return { status: 400, json: { code: 230001, msg: 'page token expired' } };
      expect(token).toBe('');
      return { status: 200, json: { code: 0, data: { items: [rawMessage('om_after_token_reset', NOW + 1, 'recovered')], has_more: false } } };
    });
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, async message => {
      delivered.push(message.openMessageId!);
    }));
    poller.start();
    try {
      await eventually(() => expect(delivered).toEqual(['om_after_token_reset']));
      expect(tokens.slice(0, 2)).toEqual(['expired-message-token', '']);
      expect(tokens.filter(token => token === 'expired-message-token')).toHaveLength(1);
      expect(store.cursor('cli_native', 'ou_owner', 'oc_direct')?.continuation).toBeUndefined();
    } finally {
      await poller.stop();
    }
  });

  it('scans interrupted chats even when they are absent from the current active window', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    store.ensureOwner('cli_native', 'ou_owner', 0, NOW);
    store.registerDiscoveredChats({
      larkAppId: 'cli_native', ownerOpenId: 'ou_owner', discoveredAtMs: NOW,
      chats: [{ chatId: 'oc_direct', isExternal: false }],
    });
    store.claimMessage('cli_native', 'ou_owner', 'oc_direct', 'om_interrupted');
    const delivered: string[] = [];
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      return url.pathname.endsWith('/chats')
        ? { status: 200, json: { code: 0, data: { items: [], has_more: false } } }
        : { status: 200, json: { code: 0, data: { items: [
          rawMessage('om_interrupted', NOW + 1, 'recovered'),
        ], has_more: false } } };
    });
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, async message => {
      delivered.push(message.openMessageId!);
    }, { hasPersistedAdmission: () => false }));
    poller.start();
    try {
      await eventually(() => expect(delivered).toEqual(['om_interrupted']));
      expect(store.cursor('cli_native', 'ou_owner', 'oc_direct')?.pendingMessageIds.size).toBe(0);
    } finally {
      await poller.stop();
    }
  });

  it('scans a new chat at first-page rank 21 after the initial capped round', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    const chats = Array.from({ length: 21 }, (_, index) => ({
      chat_id: `oc_${String(index).padStart(2, '0')}`,
      chat_mode: 'p2p', p2p_target_type: 'user', external: false,
    }));
    let discoveries = 0;
    const delivered: string[] = [];
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        discoveries += 1;
        return { status: 200, json: { code: 0, data: { items: chats, has_more: false } } };
      }
      const chatId = url.searchParams.get('container_id')!;
      return { status: 200, json: { code: 0, data: { items: chatId === 'oc_20' ? [
        { ...rawMessage('om_rank_21', NOW + 1, '/ai rank 21'), chat_id: chatId },
      ] : [], has_more: false } } };
    });
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, async message => {
      delivered.push(message.openMessageId!);
    }));
    poller.start();
    try {
      await eventually(() => expect(delivered).toContain('om_rank_21'));
      expect(discoveries).toBeLessThanOrEqual(5);
    } finally {
      await poller.stop();
    }
  });

  it('continues with valid first-page humans when the supplemental page repeatedly fails', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    let firstPageCalls = 0;
    const delivered: string[] = [];
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/messages')) {
        return { status: 200, json: { code: 0, data: {
          items: [rawMessage('om_first_page', NOW + 1, '/ai first')], has_more: false,
        } } };
      }
      if (!url.searchParams.get('page_token')) {
        firstPageCalls += 1;
        return { status: 200, json: { code: 0, data: { items: [
          { chat_id: 'oc_direct', chat_mode: 'p2p', p2p_target_type: 'user', external: false },
        ], has_more: true, page_token: 'p2' } } };
      }
      return { status: 400, json: { code: 230001, msg: 'expired supplemental token' } };
    });
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, async message => {
      delivered.push(message.openMessageId!);
    }));
    poller.start();
    try {
      await eventually(() => expect(firstPageCalls).toBeGreaterThanOrEqual(4));
      expect(delivered).toEqual(['om_first_page']);
    } finally {
      await poller.stop();
    }
  });

  it('finishes the current message page before pruning one of 201 interrupted chats', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    const chats: Record<string, unknown> = {};
    for (let index = 0; index < 201; index += 1) {
      const id = `oc_${String(index).padStart(3, '0')}`;
      chats[id] = {
        chatId: id, isExternal: false, watermarkMs: NOW, settled: [],
        pending: [`om_${String(index).padStart(3, '0')}`],
      };
    }
    writeFileSync(store.filename, JSON.stringify({ schemaVersion: 1, bots: { cli_native: { ou_owner: {
      epoch: 0, baselineAtMs: NOW, discoveryPageToken: 'legacy', chats,
    } } } }));
    store.ensureOwner('cli_native', 'ou_owner', 0, NOW);
    const delivered: string[] = [];
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        return { status: 200, json: { code: 0, data: { items: [], has_more: false } } };
      }
      const chatId = url.searchParams.get('container_id')!;
      const index = chatId.slice(3);
      const items = [{ ...rawMessage(`om_${index}`, NOW + 1, '/ai pending'), chat_id: chatId }];
      if (chatId === 'oc_000') {
        items.push({ ...rawMessage('om_second_000', NOW + 2, '/ai same page successor'), chat_id: chatId });
      }
      return { status: 200, json: { code: 0, data: { items, has_more: false } } };
    });
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, async message => {
      delivered.push(message.openMessageId!);
    }, { hasPersistedAdmission: () => false }));
    poller.start();
    try {
      await eventually(() => expect(delivered).toContain('om_second_000'));
    } finally {
      await poller.stop();
    }
  });

  it('does not deliver an already admitted message again after its chat is pruned and rediscovered', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    const handled: string[] = [];
    const makeDelivery = () => createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_native', resolveMode: () => nativeMode(), ownsSession: () => false,
      handleNewTopic: vi.fn(async (data: { message: { message_id: string } }) => {
        handled.push(data.message.message_id);
      }),
      handleThreadReply: vi.fn(),
      admissionDeps: {
        dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false,
        now: () => NOW,
      },
    });
    let messageReads = 0;
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        return { status: 200, json: { code: 0, data: { items: [
          directChat,
        ], has_more: false } } };
      }
      messageReads += 1;
      return { status: 200, json: { code: 0, data: {
        items: [rawMessage('om_already_done', NOW + 1, '/ai once')], has_more: false,
      } } };
    });
    const first = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, makeDelivery()));
    first.start();
    try {
      await eventually(() => expect(handled).toEqual(['om_already_done']));
    } finally {
      await first.stop();
    }
    expect(store.cursor('cli_native', 'ou_owner', 'oc_direct')?.settledMessageIds.has('om_already_done')).toBe(true);
    store.registerDiscoveredChats({
      larkAppId: 'cli_native', ownerOpenId: 'ou_owner', discoveredAtMs: NOW + 100,
      chats: Array.from({ length: 200 }, (_, index) => ({
        chatId: `oc_other_${index}`, isExternal: false,
      })),
    });
    expect(store.cursor('cli_native', 'ou_owner', 'oc_direct')).toBeUndefined();

    const readsBeforeRestart = messageReads;
    const restarted = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, makeDelivery(), {
      now: () => NOW + 200,
      hasPersistedAdmission: () => true,
    }));
    restarted.start();
    try {
      await eventually(() => expect(messageReads).toBeGreaterThan(readsBeforeRestart));
      expect(handled).toEqual(['om_already_done']);
    } finally {
      await restarted.stop();
    }
  });

  it('restores non-admission settlements and same-watermark ids after eviction', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    let mode = nativeMode({ dmTriggerPrefixes: ['/old'] });
    const oldIgnored = {
      ...rawMessage('om_old_ignored', NOW + 1, 'please handle this later'), chat_id: 'oc_direct',
    };
    const sameMillisecondNew = {
      ...rawMessage('om_same_millisecond_new', NOW + 1, '/ai new'), chat_id: 'oc_direct',
    };
    let items = [oldIgnored];
    const handleNewTopic = vi.fn(async () => {});
    const makeDelivery = () => createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_native', resolveMode: () => mode,
      ownsSession: () => false, handleNewTopic, handleThreadReply: vi.fn(),
      admissionDeps: { dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false },
    });
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      return url.pathname.endsWith('/chats')
        ? { status: 200, json: { code: 0, data: { items: [
          directChat,
        ], has_more: false } } }
        : { status: 200, json: { code: 0, data: { items, has_more: false } } };
    });
    const first = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, makeDelivery(), {
      readMode: () => mode, hasPersistedAdmission: () => false,
    }));
    first.start();
    try {
      await eventually(() => expect(store.cursor('cli_native', 'ou_owner', 'oc_direct')
        ?.settledMessageIds.has('om_old_ignored')).toBe(true));
      expect(handleNewTopic).not.toHaveBeenCalled();
    } finally { await first.stop(); }

    store.registerDiscoveredChats({
      larkAppId: 'cli_native', ownerOpenId: 'ou_owner', discoveredAtMs: NOW + 100,
      chats: Array.from({ length: 200 }, (_, index) => ({ chatId: `oc_other_${index}`, isExternal: false })),
    });
    expect(store.cursor('cli_native', 'ou_owner', 'oc_direct')).toBeUndefined();

    // A changed prefix policy must not revive the old ignored message. A genuinely new
    // message in the same millisecond still needs the restored exact-id ledger.
    mode = nativeMode({ dmTriggerPrefixes: ['/ai'] });
    items = [oldIgnored, sameMillisecondNew];
    const restarted = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, makeDelivery(), {
      readMode: () => mode, hasPersistedAdmission: () => false, now: () => NOW + 200,
    }));
    restarted.start();
    try {
      await eventually(() => expect(handleNewTopic).toHaveBeenCalledTimes(1));
      expect(handleNewTopic.mock.calls[0][0].message.message_id).toBe('om_same_millisecond_new');
    } finally { await restarted.stop(); }
  });

  it('archives legacy JSON watermarks and settled ids before eviction', async () => {
    const dataDir = directory();
    const store = new PersonalSubstituteNativeP2pStore(dataDir);
    const chats: Record<string, unknown> = {
      oc_direct: {
        chatId: 'oc_direct', isExternal: false, watermarkMs: NOW + 2_001,
        settled: [{ id: 'om_watermark', createdAtMs: NOW + 2_001 }], pending: [],
      },
    };
    for (let index = 0; index < 200; index += 1) {
      const chatId = `oc_other_${index}`;
      chats[chatId] = {
        chatId, isExternal: false, watermarkMs: NOW + 3_000 + index, settled: [], pending: [],
      };
    }
    // This is a pre-SQLite legacy cursor: its older settled id already aged out,
    // and no admission/settlement rows exist before the first capacity prune.
    writeFileSync(store.filename, JSON.stringify({ schemaVersion: 1, bots: { cli_native: { ou_owner: {
      epoch: 0, baselineAtMs: NOW, chats,
    } } } }));
    store.ensureOwner('cli_native', 'ou_owner', 0, NOW);
    expect(store.cursor('cli_native', 'ou_owner', 'oc_direct')).toBeUndefined();

    const delivered: string[] = [];
    let messageReads = 0;
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        return { status: 200, json: { code: 0, data: { items: [
          { chat_id: 'oc_direct', chat_mode: 'p2p', p2p_target_type: 'user', external: false },
        ], has_more: false } } };
      }
      messageReads += 1;
      return { status: 200, json: { code: 0, data: { items: [
        rawMessage('om_overlap_expired', NOW + 1, 'old settled'),
        rawMessage('om_watermark', NOW + 2_001, 'overlap settled'),
        rawMessage('om_after_watermark', NOW + 2_002, 'genuinely new'),
      ], has_more: false } } };
    });
    const restartedStore = new PersonalSubstituteNativeP2pStore(dataDir);
    const restarted = new PersonalSubstituteNativeP2pPoller(optionsFor(restartedStore, get, async message => {
      delivered.push(message.openMessageId!);
    }, { hasPersistedAdmission: () => false, now: () => NOW + 4_000 }));
    restarted.start();
    try {
      await eventually(() => expect(delivered).toEqual(['om_after_watermark']));
      expect(messageReads).toBeGreaterThan(0);
    } finally { await restarted.stop(); }
  });

  function waitForPollerStop(signal: AbortSignal) {
    return new Promise<boolean>(resolve => {
      if (signal.aborted) { resolve(false); return; }
      signal.addEventListener('abort', () => resolve(false), { once: true });
    });
  }

  // Drive the actual polling loop, advancing time and discovery at round boundaries.
  type Round = {
    at: number;
    active: string[];
    epoch?: number;
    switchDuringDelivery?: boolean;
    unreadable?: boolean;
  };
  async function pollRounds(
    store: PersonalSubstituteNativeP2pStore, rounds: Round[],
    messages: (id: string) => ReturnType<typeof rawMessage>[] | number = () => [],
  ) {
    let index = 0;
    const reads = rounds.map(() => [] as string[]);
    const delivered: string[] = [];
    const finished = deferred<void>();
    const get = async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        return { status: 200, json: { code: 0, data: {
          items: rounds[index].active.map(chat_id => ({ chat_id, chat_mode: 'p2p', external: false })),
          has_more: false,
        } } };
      }
      const id = url.searchParams.get('container_id')!;
      reads[index].push(id);
      const response = messages(id);
      if (typeof response === 'number') return { status: response, json: { code: 1 } };
      const items = response.map(message => ({ ...message, chat_id: id }));
      return { status: 200, json: { code: 0, data: { items, has_more: false } } };
    };
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, async message => {
      if (rounds[index].switchDuringDelivery) {
        index += 1;
        poller.reconcile();
        throw new Error('delivery interrupted by epoch change');
      }
      delivered.push(message.openMessageId!);
    }, {
      hasPersistedAdmission: () => false,
      readMode: () => {
        if (rounds[index].unreadable) throw new Error('temporary config failure');
        return nativeMode({ nativeP2pEpoch: rounds[index].epoch ?? 0 });
      },
      now: () => rounds[index].at,
      random: () => 1,
      sleep: async (_ms: number, signal: AbortSignal) => {
        if (index + 1 < rounds.length) { index += 1; return true; }
        finished.resolve();
        return waitForPollerStop(signal);
      },
    }));
    poller.start();
    try { await finished.promise; } finally { await poller.stop(); }
    return { reads, delivered };
  }

  it('keeps unattempted contacts ahead of new arrivals after a global rate limit (#6838)', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    const initial = Array.from({ length: 21 }, (_, i) => 'oc_wait_' + i);
    const arrivals = Array.from({ length: 20 }, (_, i) => 'oc_new_' + i);
    const { reads } = await pollRounds(store, [
      { at: NOW, active: initial },
      { at: NOW + 10, active: [...arrivals, ...initial] },
    ], id => id === initial[0] ? 429 : []);
    expect(reads).toEqual([[initial[0]], initial.slice(1)]);
  });

  it.each([0, 1])('preserves unread FIFO across a config read failure only in the same epoch (%i) (#6859)', async epoch => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    const initial = Array.from({ length: 21 }, (_, i) => 'oc_wait_' + i);
    const arrivals = Array.from({ length: 20 }, (_, i) => 'oc_new_' + i);
    const { reads } = await pollRounds(store, [
      { at: NOW, active: initial },
      { at: NOW + 10, active: [], unreadable: true },
      { at: NOW + 20, active: [...arrivals, ...initial], epoch },
    ], id => id === initial[0] ? 429 : []);
    expect(reads).toEqual([[initial[0]], [], epoch === 0 ? initial.slice(1) : arrivals]);
  });

  function storeWithPendingChats(ids = ['oc_pending']) {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    store.ensureOwner('cli_native', 'ou_owner', 0, NOW);
    store.registerDiscoveredChats({
      larkAppId: 'cli_native', ownerOpenId: 'ou_owner', discoveredAtMs: NOW,
      chats: ids.map(chatId => ({ chatId, isExternal: false })),
    });
    for (const id of ids) store.claimMessage('cli_native', 'ou_owner', id, 'om_' + id);
    return store;
  }

  it('gives active work the first read after interrupted chats hit transport failures (#6859)', async () => {
    const pending = Array.from({ length: 20 }, (_, i) => 'oc_pending_' + i);
    const rounds = [0, 10, 30].map(offset => ({ at: NOW + offset, active: ['oc_live'] }));
    const { reads } = await pollRounds(storeWithPendingChats(pending), rounds, id => {
      if (id !== 'oc_live') throw new Error('transport unavailable');
      return [];
    });
    expect(reads.map(round => round[0])).toEqual([expect.stringMatching(/^oc_pending_/), 'oc_live', 'oc_live']);
    // A second failing chat ends the round instead of letting all of them time out.
    expect(new Set(reads.flat().filter(id => id !== 'oc_live')).size).toBe(6);
  });

  it('retains an owed active read when configuration is temporarily unavailable (#6859)', async () => {
    const { reads } = await pollRounds(storeWithPendingChats(), [
      { at: NOW, active: [] },
      { at: NOW + 10, active: [], unreadable: true },
      { at: NOW + 20, active: ['oc_live'] },
    ], () => 429);
    expect(reads).toEqual([['oc_pending'], [], ['oc_live']]);
  });

  it.each([false, true])('uses the next active slot after a rate-limited recovery (gap: %s) (#6838)', async gap => {
    let requests = 0;
    const { reads } = await pollRounds(storeWithPendingChats(), [
      { at: NOW, active: ['oc_live'] },
      ...(gap ? [{ at: NOW + 10, active: [] }] : []),
      { at: NOW + (gap ? 30 : 10), active: ['oc_live'] },
    ], id => {
      // An intervening successful empty page must not consume the active slot.
      if (id === 'oc_pending' && ++requests === 1) return 429;
      return [];
    });
    expect(reads).toEqual([['oc_pending'], ...(gap ? [['oc_pending']] : []), ['oc_live', 'oc_pending']]);
  });

  it('alternates recovery and active reads when each one hits the global limit (#6838)', async () => {
    const rounds = [0, 10, 30].map(offset => ({ at: NOW + offset, active: ['oc_live'] }));
    const { reads } = await pollRounds(storeWithPendingChats(), rounds, () => 429);
    expect(reads).toEqual([['oc_pending'], ['oc_live'], ['oc_pending']]);
  });

  it.each([0, 1])('keeps a global retry deadline through a config gap only for the same epoch (%i) (#6859)', async epoch => {
    const attempts: number[] = [];
    const waits: number[] = [];
    const done = deferred<void>();
    let at = 0;
    let currentEpoch = 0;
    let unreadable = false;
    const get = async () => {
      attempts.push(at);
      return { status: 429, json: { code: 1 } };
    };
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(
      new PersonalSubstituteNativeP2pStore(directory()), get, async () => {}, {
        now: () => NOW + at,
        random: () => 1,
        readMode: () => {
          if (unreadable) throw new Error('temporary config failure');
          return nativeMode({ nativeP2pEpoch: currentEpoch });
        },
        sleep: async (ms: number, signal: AbortSignal) => {
          waits.push(ms);
          if (attempts.length === 4) {
            done.resolve();
            return waitForPollerStop(signal);
          }
          const until = at + ms;
          if (attempts.length === 3) {
            at += 1;
            unreadable = true;
            poller.reconcile();
            at += 2;
            unreadable = false;
            currentEpoch = epoch;
            poller.reconcile();
          }
          if (!signal.aborted) at = until;
          return !signal.aborted;
        },
      },
    ));
    poller.start();
    try { await done.promise; } finally { await poller.stop(); }
    expect(attempts).toEqual([0, 10, 30, epoch === 0 ? 70 : 33]);
    expect(waits).toEqual([10, 20, 40, epoch === 0 ? 80 : 10]);
  });

  it('clears chat backoff when the owner epoch changes (#6838)', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    const { reads } = await pollRounds(store, [
      { at: NOW, active: ['oc_retry'] },
      { at: NOW + 1, active: [], unreadable: true },
      { at: NOW + 2, active: ['oc_retry'] },
      { at: NOW + 3, active: ['oc_retry'], epoch: 1 },
    ], () => 404);
    expect(reads).toEqual([['oc_retry'], [], [], ['oc_retry']]);
    expect(store.cursor('cli_native', 'ou_owner', 'oc_retry')?.watermarkMs).toBe(NOW + 3);
  });

  it('does not let a late delivery failure delay a replacement epoch (#6838)', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    let attempt = 0;
    const { reads, delivered } = await pollRounds(store, [
      { at: NOW, active: ['oc_live'], switchDuringDelivery: true },
      { at: NOW + 1, active: ['oc_live'], epoch: 1 },
    ], () => [rawMessage('om_epoch_' + (++attempt), NOW + attempt, '/ai input')]);
    expect(reads).toEqual([['oc_live'], ['oc_live']]);
    expect(delivered).toEqual(['om_epoch_2']);
  });

  it('keeps a late success in SQLite without writing its page to a restarted poller (#6838)', async () => {
    const dataDir = directory();
    const store = new PersonalSubstituteNativeP2pStore(dataDir);
    const entered = deferred<void>();
    const release = deferred<void>();
    const restarted = deferred<void>();
    let epoch = 0;
    let messageReads = 0;
    const get = async (urlText: string) => {
      if (new URL(urlText).pathname.endsWith('/chats')) {
        return { status: 200, json: { code: 0, data: {
          items: [{ chat_id: 'oc_direct', chat_mode: 'p2p', external: false }], has_more: false,
        } } };
      }
      messageReads += 1;
      const data = messageReads === 1
        ? { items: [rawMessage('om_old_page', NOW + 1, '/ai old')], has_more: true, page_token: 'old_page' }
        : { items: [], has_more: false };
      return { status: 200, json: { code: 0, data } };
    };
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, async () => {
      entered.resolve();
      await release.promise;
    }, {
      readMode: () => nativeMode({ nativeP2pEpoch: epoch }),
      now: () => NOW + epoch * 2_000,
      sleep: async (_ms: number, signal: AbortSignal) => {
        if (epoch === 1) restarted.resolve();
        return waitForPollerStop(signal);
      },
    }));
    let stopping: Promise<void> | undefined;
    try {
      poller.start();
      await entered.promise;
      stopping = poller.stop();
      epoch = 1;
      poller.start();
      await restarted.promise;
      release.resolve();
      await stopping;
      const cursor = store.cursor('cli_native', 'ou_owner', 'oc_direct');
      expect(hasNativeP2pSettlement('cli_native', 'oc_direct', 'om_old_page', dataDir)).toBe(true);
      expect(cursor?.watermarkMs).toBe(NOW + 2_000);
      expect(cursor?.continuation).toBeUndefined();
      expect(cursor?.settledMessageIds.has('om_old_page')).toBe(false);
      expect(messageReads).toBe(2);
    } finally {
      release.resolve();
      await stopping;
      await poller.stop();
    }
  });

  it('rotates failing interrupted work and refills slots with healthy active chats', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    store.ensureOwner('cli_native', 'ou_owner', 0, NOW);
    const interrupted = Array.from({ length: 45 }, (_, index) => ({
      chatId: `oc_bad_${String(index).padStart(2, '0')}`, isExternal: false,
    }));
    store.registerDiscoveredChats({
      larkAppId: 'cli_native', ownerOpenId: 'ou_owner', chats: interrupted, discoveredAtMs: NOW,
    });
    for (const chat of interrupted) {
      store.claimMessage('cli_native', 'ou_owner', chat.chatId, `om_bad_${chat.chatId}`);
    }
    const failedReads = new Set<string>();
    const failedReadsByRound: number[] = [];
    let discoveries = 0;
    let healthyReads = 0;
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        discoveries += 1;
        return { status: 200, json: { code: 0, data: { items: [
          { chat_id: 'oc_healthy', chat_mode: 'p2p', p2p_target_type: 'user', external: false },
        ], has_more: false } } };
      }
      const chatId = url.searchParams.get('container_id')!;
      if (chatId === 'oc_healthy') {
        healthyReads += 1;
        return { status: 200, json: { code: 0, data: { items: [
          { ...rawMessage('om_healthy', NOW + 1, '/ai healthy'), chat_id: chatId },
        ], has_more: false } } };
      }
      failedReads.add(chatId);
      failedReadsByRound[discoveries] = (failedReadsByRound[discoveries] ?? 0) + 1;
      return { status: 400, json: { code: 230001, msg: 'permanent chat failure' } };
    });
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, async () => {}));
    poller.start();
    try {
      await eventually(() => {
        expect(failedReads.size).toBe(interrupted.length);
        expect(healthyReads).toBeGreaterThan(0);
        expect(Math.max(0, ...failedReadsByRound.filter(Boolean))).toBeLessThanOrEqual(20);
      });
    } finally { await poller.stop(); }
  });

  it('does not let backoff interrupted entries consume the next round cap', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    store.ensureOwner('cli_native', 'ou_owner', 0, NOW);
    const interrupted = Array.from({ length: 20 }, (_, index) => ({
      chatId: `oc_backoff_${index}`, isExternal: false,
    }));
    store.registerDiscoveredChats({
      larkAppId: 'cli_native', ownerOpenId: 'ou_owner', chats: interrupted, discoveredAtMs: NOW,
    });
    for (const chat of interrupted) {
      store.claimMessage('cli_native', 'ou_owner', chat.chatId, `om_backoff_${chat.chatId}`);
    }
    let discoveries = 0;
    let healthyFirstReadRound: number | undefined;
    let backoffReadsAfterFirstRound = 0;
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        discoveries += 1;
        return { status: 200, json: { code: 0, data: { items: discoveries === 1 ? [] : [
          { chat_id: 'oc_healthy', chat_mode: 'p2p', p2p_target_type: 'user', external: false },
        ] } } };
      }
      const chatId = url.searchParams.get('container_id')!;
      if (chatId === 'oc_healthy') {
        healthyFirstReadRound ??= discoveries;
        return { status: 200, json: { code: 0, data: { items: [
          { ...rawMessage('om_healthy_backoff', NOW + 1, '/ai healthy'), chat_id: chatId },
        ], has_more: false } } };
      }
      if (discoveries > 1) backoffReadsAfterFirstRound += 1;
      return { status: 400, json: { code: 230001, msg: 'permanent chat failure' } };
    });
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, async () => {}));
    poller.start();
    try {
      await eventually(() => {
        expect(healthyFirstReadRound).toBe(2);
        expect(backoffReadsAfterFirstRound).toBe(0);
      });
    } finally { await poller.stop(); }
  });

  it('keeps reading the JSON owner generation after a reset stops between SQLite and JSON writes', async () => {
    const dataDir = directory();
    const store = new PersonalSubstituteNativeP2pStore(dataDir);
    const chats: Record<string, unknown> = {
      oc_direct: {
        chatId: 'oc_direct', isExternal: false, watermarkMs: NOW + 2_001,
        settled: [{ id: 'om_watermark', createdAtMs: NOW + 2_001 }], pending: [],
      },
    };
    for (let index = 0; index < 200; index += 1) {
      const chatId = `oc_other_${index}`;
      chats[chatId] = {
        chatId, isExternal: false, watermarkMs: NOW + 3_000 + index, settled: [], pending: [],
      };
    }
    writeFileSync(store.filename, JSON.stringify({ schemaVersion: 1, bots: { cli_native: { ou_owner: {
      epoch: 0, baselineAtMs: NOW, resetGeneration: 0, chats,
    } } } }));
    store.ensureOwner('cli_native', 'ou_owner', 0, NOW);
    expect(store.cursor('cli_native', 'ou_owner', 'oc_direct')).toBeUndefined();
    // Crash point: SQLite advanced, while the old JSON owner still exists.
    advanceNativeP2pResetGeneration('cli_native', dataDir);

    const delivered: string[] = [];
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      return url.pathname.endsWith('/chats')
        ? { status: 200, json: { code: 0, data: { items: [
          { chat_id: 'oc_direct', chat_mode: 'p2p', external: false },
        ], has_more: false } } }
        : { status: 200, json: { code: 0, data: { items: [
          rawMessage('om_overlap_expired', NOW + 1, 'old settled'),
          rawMessage('om_watermark', NOW + 2_001, 'overlap settled'),
          rawMessage('om_after_watermark', NOW + 2_002, 'genuinely new'),
        ], has_more: false } } };
    });
    const restartedStore = new PersonalSubstituteNativeP2pStore(dataDir);
    const restarted = new PersonalSubstituteNativeP2pPoller(optionsFor(restartedStore, get, async message => {
      delivered.push(message.openMessageId!);
    }, { hasPersistedAdmission: () => false, now: () => NOW + 4_000 }));
    restarted.start();
    try {
      await eventually(() => expect(delivered).toEqual(['om_after_watermark']));
    } finally { await restarted.stop(); }
  });

  it('invalidates archived watermarks on confirmed reset before rebuilding the same owner epoch', async () => {
    const dataDir = directory();
    const store = new PersonalSubstituteNativeP2pStore(dataDir);
    archiveNativeP2pEvictedChats('cli_native', 'ou_owner', 0, 0, dataDir, [{
      chatId: 'oc_direct', watermarkMs: NOW + 60_000, settled: [],
    }]);
    store.resetBot('cli_native');
    store.ensureOwner('cli_native', 'ou_owner', 0, NOW + 1_000);
    const delivered: string[] = [];
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      return url.pathname.endsWith('/chats')
        ? { status: 200, json: { code: 0, data: { items: [
          { chat_id: 'oc_direct', chat_mode: 'p2p', external: false },
        ], has_more: false } } }
        : { status: 200, json: { code: 0, data: { items: [
          rawMessage('om_after_reset', NOW + 2_000, '/ai after reset'),
        ], has_more: false } } };
    });
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, async message => {
      delivered.push(message.openMessageId!);
    }, { now: () => NOW + 1_000 }));
    poller.start();
    try {
      await eventually(() => expect(delivered).toEqual(['om_after_reset']));
      expect(store.cursor('cli_native', 'ou_owner', 'oc_direct')?.watermarkMs).toBe(NOW + 2_000);
    } finally { await poller.stop(); }
  });

  it('reserves an active slot when a target alternates with a full continuation backlog', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    store.ensureOwner('cli_native', 'ou_owner', 0, NOW);
    const interrupted = Array.from({ length: 20 }, (_, index) => ({
      chatId: `oc_continuation_${index}`, isExternal: false,
    }));
    store.registerDiscoveredChats({
      larkAppId: 'cli_native', ownerOpenId: 'ou_owner', chats: interrupted, discoveredAtMs: NOW,
    });
    for (const chat of interrupted) {
      store.commitPage({
        larkAppId: 'cli_native', ownerOpenId: 'ou_owner', chatId: chat.chatId,
        nextPageToken: `${chat.chatId}_page_0`, startTimeSec: Math.floor(NOW / 1_000),
      });
    }
    const continuationPages = new Map<string, number>();
    let discoveries = 0;
    const targetReadRounds: number[] = [];
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        discoveries += 1;
        return { status: 200, json: { code: 0, data: { items: discoveries % 2 === 1 ? [
          { chat_id: 'oc_intermittent', chat_mode: 'p2p', p2p_target_type: 'user', external: false },
        ] : [], has_more: false } } };
      }
      const chatId = url.searchParams.get('container_id')!;
      if (chatId === 'oc_intermittent') {
        targetReadRounds.push(discoveries);
        return { status: 200, json: { code: 0, data: { items: [
          { ...rawMessage('om_intermittent', NOW + 1, '/ai visible'), chat_id: chatId },
        ], has_more: false } } };
      }
      const page = (continuationPages.get(chatId) ?? 0) + 1;
      continuationPages.set(chatId, page);
      return { status: 200, json: { code: 0, data: {
        items: [], has_more: true, page_token: `${chatId}_page_${page}`,
      } } };
    });
    // With no retries in this fixture, sleep marks the end of each round.
    // Account for all six rounds even when continuation writes are slow.
    const finished = deferred<void>();
    let rounds = 0;
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, async () => {}, {
      sleep: async (_ms: number, signal: AbortSignal) => {
        if (++rounds < 6) return true;
        finished.resolve();
        return waitForPollerStop(signal);
      },
    }));
    poller.start();
    try { await finished.promise; } finally { await poller.stop(); }
    expect(discoveries).toBe(6);
    expect(targetReadRounds).toEqual([1, 3, 5]);
    expect(continuationPages.size).toBe(interrupted.length);
    expect(store.listInterruptedChats('cli_native', 'ou_owner')).toHaveLength(interrupted.length);
  });

  it('scans an older deferred chat before fresh top-ranked promotions', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    const original = Array.from({ length: 21 }, (_, index) =>
      index === 20 ? 'oc_target' : `oc_old_${index}`);
    let discoveries = 0;
    let targetReads = 0;
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        discoveries += 1;
        const fresh = Array.from({ length: (discoveries - 1) * 20 }, (_, index) =>
          `oc_fresh_${Math.floor(index / 20) + 2}_${index % 20}`);
        return { status: 200, json: { code: 0, data: { items: [...fresh, ...original].slice(0, 50).map(chat_id => ({
          chat_id, chat_mode: 'p2p', p2p_target_type: 'user', external: false,
        })), has_more: false } } };
      }
      if (url.searchParams.get('container_id') === 'oc_target') {
        targetReads += 1;
        return { status: 200, json: { code: 0, data: { items: [
          { ...rawMessage('om_deferred', NOW + 1, '/ai deferred'), chat_id: 'oc_target' },
        ], has_more: false } } };
      }
      return { status: 200, json: { code: 0, data: { items: [], has_more: false } } };
    });
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, async () => {}));
    poller.start();
    try {
      await eventually(() => {
        expect(discoveries).toBeGreaterThanOrEqual(3);
        expect(targetReads).toBeGreaterThan(0);
      });
    } finally { await poller.stop(); }
  });

  it('pins every page of the current snapshot ahead of future-watermark dormant cursors', async () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    const chats: Record<string, unknown> = {};
    for (let index = 0; index < 200; index += 1) {
      const chatId = `oc_future_${index}`;
      chats[chatId] = {
        chatId, isExternal: false, watermarkMs: NOW + 60_000, settled: [], pending: [],
      };
    }
    writeFileSync(store.filename, JSON.stringify({ schemaVersion: 1, bots: { cli_native: { ou_owner: {
      epoch: 0, baselineAtMs: NOW, chats,
    } } } }));
    store.ensureOwner('cli_native', 'ou_owner', 0, NOW);
    const activeReads = new Set<string>();
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        const pageTwo = url.searchParams.get('page_token') === 'p2';
        return { status: 200, json: { code: 0, data: {
          items: [{ chat_id: pageTwo ? 'oc_active_two' : 'oc_active_one', chat_mode: 'p2p', p2p_target_type: 'user', external: false }],
          has_more: !pageTwo, ...(pageTwo ? {} : { page_token: 'p2' }),
        } } };
      }
      const chatId = url.searchParams.get('container_id')!;
      activeReads.add(chatId);
      return { status: 200, json: { code: 0, data: { items: [
        { ...rawMessage(`om_${chatId}`, NOW + 1, '/ai active'), chat_id: chatId },
      ], has_more: false } } };
    });
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, async () => {}));
    poller.start();
    try {
      await eventually(() => expect(activeReads).toEqual(new Set(['oc_active_one', 'oc_active_two'])));
      expect(store.cursor('cli_native', 'ou_owner', 'oc_active_one')).toBeDefined();
      expect(store.cursor('cli_native', 'ou_owner', 'oc_active_two')).toBeDefined();
    } finally { await poller.stop(); }
  });

  it('migrates a bloated legacy discovery file to 200 recent chats while retaining interrupted work', () => {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    const chats: Record<string, unknown> = {};
    for (let index = 0; index < 1_500; index += 1) {
      chats[`oc_sleep_${index}`] = {
        chatId: `oc_sleep_${index}`, isExternal: false, watermarkMs: NOW - 20_000 + index,
        settled: [], pending: [],
      };
    }
    chats.oc_pending_legacy = {
      chatId: 'oc_pending_legacy', isExternal: false, watermarkMs: NOW - 30_000,
      settled: [], pending: ['om_keep_pending'],
    };
    chats.oc_continuation_legacy = {
      chatId: 'oc_continuation_legacy', isExternal: true, watermarkMs: NOW - 31_000,
      settled: [], pending: [],
      continuation: { pageToken: 'message-page-2', startTimeSec: Math.floor(NOW / 1_000) },
    };
    writeFileSync(store.filename, JSON.stringify({
      schemaVersion: 1,
      bots: { cli_native: { ou_owner: {
        epoch: 0, baselineAtMs: NOW - 40_000, discoveryPageToken: 'stale-history-page', chats,
      } } },
    }), { mode: 0o600 });

    store.ensureOwner('cli_native', 'ou_owner', 0, NOW);

    const persisted = JSON.parse(readFileSync(store.filename, 'utf8'));
    const owner = persisted.bots.cli_native.ou_owner;
    expect(owner.discoveryPageToken).toBeUndefined();
    expect(Object.keys(owner.chats)).toHaveLength(200);
    expect(owner.chats.oc_sleep_1499).toBeDefined();
    expect(owner.chats.oc_sleep_0).toBeUndefined();
    expect(owner.chats.oc_pending_legacy.pending).toEqual(['om_keep_pending']);
    expect(owner.chats.oc_continuation_legacy.continuation.pageToken).toBe('message-page-2');
    expect(store.listInterruptedChats('cli_native', 'ou_owner').map(chat => chat.chatId).sort())
      .toEqual(['oc_continuation_legacy', 'oc_pending_legacy']);
    expect(statSync(store.filename).size).toBeLessThan(50 * 1024);
  });
});

describe('native P2P shared admission', () => {
  it('persists admission for platform-sent native turns but not generic platform turns', () => {
    const session = (policy: Record<string, unknown>) => ({
      replyTargets: {
        om_native: { substituteOwnerDelivery: true, substituteOwnerPolicy: policy },
      },
    }) as any;
    expect(nativeP2pAdmissionWrite(session({
      personal: true, transport: 'platform',
      personalBridge: { providerChatId: 'oc_direct', source: { nativeP2p: true } },
    }), 'om_native')).toEqual({ nativeP2pAdmission: { messageId: 'om_native' } });
    expect(nativeP2pAdmissionWrite(session({
      personal: true, transport: 'platform', personalBridge: { providerChatId: 'oc_direct' },
    }), 'om_native')).toBeUndefined();
  });

  function message(id: string, text: string, self = false): ImUserBridgeInboundMessage {
    return {
      eventId: `native:${id}`, providerMessageId: id, openMessageId: id,
      chatId: 'oc_direct', providerChatId: 'oc_direct', openChatId: 'oc_direct',
      chatType: 'p2p', chatMode: 'direct', isExternal: false,
      ...(self ? { ownerSelfChat: { chatId: 'oc_direct', peerOpenId: OWNER.openId } } : {}),
      p2pPeer: { chatId: 'oc_direct', peerOpenId: self ? OWNER.openId : 'ou_peer', isOwnerSelfChat: self, isExternal: false },
      sender: self ? { ...OWNER, senderType: 'user', isSelf: true }
        : { openId: 'ou_peer', unionId: 'on_peer', senderType: 'user', isSelf: false },
      mentions: [], text, hasAttachments: false, createdAtMs: NOW,
    };
  }

  function ownerColleagueMessage(id: string, text: string): ImUserBridgeInboundMessage {
    const { ownerSelfChat: _ownerSelfChat, ...messageWithoutSelfChat } = message(id, text, true);
    return {
      ...messageWithoutSelfChat,
      p2pPeer: { chatId: 'oc_direct', peerOpenId: 'ou_peer', isOwnerSelfChat: false, isExternal: false },
    };
  }

  it('persists exact non-admission settlements without confusing them with worker admission', () => {
    const dataDir = directory();
    recordNativeP2pSettlement('cli_native', 'oc_direct', 'om_settled', dataDir);
    recordNativeP2pSettlement('cli_native', 'oc_direct', 'om_settled', dataDir);
    expect(hasNativeP2pSettlement('cli_native', 'oc_direct', 'om_settled', dataDir)).toBe(true);
    expect(hasNativeP2pSettlement('cli_native', 'oc_direct', 'om_missing', dataDir)).toBe(false);
    expect(() => hasNativeP2pSettlement('cli_native', 'oc_other', 'om_settled', dataDir))
      .toThrow('native_p2p_settlement_chat_mismatch');
    expect(() => recordNativeP2pSettlement('cli_native', 'oc_other', 'om_settled', dataDir))
      .toThrow('native_p2p_settlement_chat_mismatch');
    expect(hasNativeP2pAdmission('cli_native', 'oc_direct', 'om_settled', dataDir)).toBe(false);
  });

  it('scopes archived chat cursors to the exact owner and epoch', () => {
    const dataDir = directory();
    archiveNativeP2pEvictedChats('cli_native', 'ou_owner', 3, 0, dataDir, [{
      chatId: 'oc_archived', watermarkMs: NOW + 99, topicBaselineMs: NOW + 17,
      settled: [{ id: 'om_archived' }],
    }]);
    expect(readNativeP2pChatWatermarks('cli_native', 'ou_owner', 3, 0, ['oc_archived'], dataDir)
      .get('oc_archived')).toBe(NOW + 99);
    expect(readNativeP2pChatTopicBaselines('cli_native', 'ou_owner', 3, 0, ['oc_archived'], dataDir)
      .get('oc_archived')).toBe(NOW + 17);
    expect(readNativeP2pChatTopicBaselines('cli_native', 'ou_owner', 4, 0, ['oc_archived'], dataDir)).toEqual(new Map());
    expect(readNativeP2pChatTopicBaselines('cli_native', 'ou_owner', 3, 1, ['oc_archived'], dataDir)).toEqual(new Map());
    expect(readNativeP2pChatTopicBaselines('cli_native', 'ou_other', 3, 0, ['oc_archived'], dataDir)).toEqual(new Map());
    expect(readNativeP2pChatWatermarks('cli_native', 'ou_owner', 4, 0, ['oc_archived'], dataDir)).toEqual(new Map());
    expect(readNativeP2pChatWatermarks('cli_native', 'ou_owner', 3, 1, ['oc_archived'], dataDir)).toEqual(new Map());
    expect(readNativeP2pChatWatermarks('cli_native', 'ou_other', 3, 0, ['oc_archived'], dataDir)).toEqual(new Map());
    expect(hasNativeP2pSettlement('cli_native', 'oc_archived', 'om_archived', dataDir)).toBe(true);
    expect(hasNativeP2pAdmission('cli_native', 'oc_archived', 'om_archived', dataDir)).toBe(false);
  });

  it('retries a half-written topic archive before rediscovery and drops it on reset', () => {
    const dataDir = directory();
    const store = new PersonalSubstituteNativeP2pStore(dataDir, 'group');
    store.ensureOwner('cli_native', 'ou_owner', 0, NOW);
    store.registerDiscoveredChats({
      larkAppId: 'cli_native', ownerOpenId: 'ou_owner', discoveredAtMs: NOW,
      chats: [{ chatId: 'oc_target', chatMode: 'group', isExternal: false }],
    });
    store.settleMessage('cli_native', 'ou_owner', 'oc_target', 'om_top', NOW + 100, { holdTopicBaseline: true });
    archiveNativeP2pEvictedChats('cli_native', 'ou_owner', 0, 0, dataDir, [{
      chatId: 'oc_schema', watermarkMs: NOW, settled: [],
    }]);
    const dbPath = join(sessionStoreSqliteDir('cli_native', dataDir), 'sessions.db');
    const db = new DatabaseSync(dbPath);
    db.exec(`CREATE TRIGGER fail_topic_baseline BEFORE INSERT ON native_p2p_chat_topic_baselines
      BEGIN SELECT RAISE(FAIL, 'injected topic baseline failure'); END;`);
    db.close();
    const capacity = Array.from({ length: 200 }, (_, index) => ({
      chatId: `oc_capacity_${index}`, chatMode: 'group' as const, isExternal: false,
    }));
    const registerCapacity = () => store.registerDiscoveredChats({
      larkAppId: 'cli_native', ownerOpenId: 'ou_owner', discoveredAtMs: NOW + 200, chats: capacity,
    });
    expect(registerCapacity).toThrow('injected topic baseline failure');
    expect(store.cursor('cli_native', 'ou_owner', 'oc_target')).toMatchObject({
      watermarkMs: NOW + 100, topicBaselineMs: NOW,
    });
    expect(readNativeP2pChatWatermarks('cli_native', 'ou_owner', 0, 0, ['oc_target'], dataDir)
      .get('oc_target')).toBe(NOW + 100);
    expect(readNativeP2pChatTopicBaselines('cli_native', 'ou_owner', 0, 0, ['oc_target'], dataDir)
      .has('oc_target')).toBe(false);
    const repair = new DatabaseSync(dbPath);
    repair.exec('DROP TRIGGER fail_topic_baseline');
    repair.close();
    registerCapacity();
    expect(store.cursor('cli_native', 'ou_owner', 'oc_target')).toBeUndefined();
    store.registerDiscoveredChats({
      larkAppId: 'cli_native', ownerOpenId: 'ou_owner', discoveredAtMs: NOW + 300,
      chats: [{ chatId: 'oc_target', chatMode: 'group', isExternal: false }],
    });
    expect(store.cursor('cli_native', 'ou_owner', 'oc_target')).toMatchObject({
      watermarkMs: NOW + 100, topicBaselineMs: NOW,
    });
    expect(new PersonalSubstituteNativeP2pStore(dataDir, 'group').cursor('cli_native', 'ou_owner', 'oc_target'))
      .toMatchObject({ watermarkMs: NOW + 100, topicBaselineMs: NOW });
    store.resetBot('cli_native');
    store.ensureOwner('cli_native', 'ou_owner', 0, NOW + 1_000);
    store.registerDiscoveredChats({
      larkAppId: 'cli_native', ownerOpenId: 'ou_owner', discoveredAtMs: NOW + 1_000,
      chats: [{ chatId: 'oc_target', chatMode: 'group', isExternal: false }],
    });
    expect(store.cursor('cli_native', 'ou_owner', 'oc_target')).toMatchObject({
      watermarkMs: NOW + 1_000, topicBaselineMs: NOW + 1_000,
    });
  });

  it('keeps the generic plugin bridge out of DMs owned by native P2P', async () => {
    const handleNewTopic = vi.fn(async () => {});
    const deliver = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_native',
      resolveMode: () => nativeMode({ dmTriggerPrefixes: [] }),
      ownsSession: () => false,
      handleNewTopic,
      handleThreadReply: vi.fn(),
      admissionDeps: { dedup: new PersonalSubstituteMessageDedupLedger() },
    });
    await deliver(message('om_plugin_dm', '/ai hello'), {
      pluginId: 'im-user-bridge',
      self: { openId: OWNER.openId },
    });
    expect(handleNewTopic).not.toHaveBeenCalled();
  });

  it('auto-admits platform native DMs and freezes platform delivery without the legacy switch', async () => {
    const handleNewTopic = vi.fn(async () => {});
    const deliver = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_native',
      resolveMode: () => nativeMode({ transport: 'platform', nativeP2pEnabled: false }),
      ownsSession: () => false,
      handleNewTopic,
      handleThreadReply: vi.fn(),
      admissionDeps: { dedup: new PersonalSubstituteMessageDedupLedger() },
    });
    await deliver(message('om_platform_auto', '/ai platform native'), {
      nativeP2p: true, self: { openId: OWNER.openId }, ownerOutboundEcho: false,
    });
    expect(handleNewTopic).toHaveBeenCalledTimes(1);
    expect(handleNewTopic.mock.calls[0][1].substituteTrigger).toMatchObject({
      ownerPolicy: { personal: true, transport: 'platform' },
      personalEvidence: { bridge: { nativeP2p: true, prefixedRequest: true } },
    });
  });

  it('admits an explicit owner request in an internal colleague DM only on the isolated read-only lane', async () => {
    const current = nativeMode({
      transport: 'platform', nativeP2pEnabled: false,
      dmTriggerPrefixes: ['/ai'], dmRequirePrefix: false,
      readOnlyTools: false, effectiveGuestToolPolicy: 'off', dmReplyMode: 'quote',
    });
    const handleNewTopic = vi.fn(async () => {});
    const deliver = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_native', resolveMode: () => current,
      ownsSession: () => false, handleNewTopic, handleThreadReply: vi.fn(),
      admissionDeps: { dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false },
    });
    const context = { nativeP2p: true as const, self: OWNER, ownerOutboundEcho: false };
    await deliver(ownerColleagueMessage('om_owner_colleague_echo', '/ai must not run'), {
      ...context, ownerOutboundEcho: true,
    });
    await deliver(ownerColleagueMessage('om_owner_colleague_plain', 'ordinary owner conversation'), context);
    const request = ownerColleagueMessage('om_owner_colleague_request', '/ai inspect read-only status');
    request.parentMessageId = 'om_colleague_context';
    request.nativeQuotedMessageId = 'om_colleague_context';
    request.quotedMessage = {
      messageId: 'om_colleague_context', chatId: 'oc_direct', text: 'quoted colleague context', senderOpenId: 'ou_peer',
    };
    await deliver(request, context);

    expect(handleNewTopic).toHaveBeenCalledOnce();
    const [event, ctx] = handleNewTopic.mock.calls[0];
    expect(event).toMatchObject({
      message: { parent_id: 'om_colleague_context' },
      __personalSubstituteQuotedMessageId: 'om_colleague_context',
      __personalSubstituteQuotedMessage: {
        messageId: 'om_colleague_context', chatId: 'oc_direct', text: 'quoted colleague context',
      },
    });
    expect(ctx.substituteTrigger).toMatchObject({
      promptText: 'inspect read-only status', sessionLane: 'read-only',
      personalEvidence: {
        sender: { openId: OWNER.openId, isSelf: true },
        bridge: {
          nativeP2p: true, p2pPeer: { peerOpenId: 'ou_peer', isOwnerSelfChat: false },
          replyPlan: {
            scope: 'chat', anchor: 'oc_direct',
            target: { mode: 'quote', rootMessageId: 'om_owner_colleague_request' },
          },
        },
      },
    });
    expect(ctx.runtimeRoutingAnchor).toBe('oc_direct::personal-substitute:read-only');
    expect(ctx.substituteTrigger.personalEvidence.bridge.ownerSelfChat).toBeUndefined();

    const bare = admitPersonalSubstituteInboundMessage({
      larkAppId: 'cli_native', message: ownerColleagueMessage('om_owner_colleague_bare_gate', 'ordinary chat'),
      mode: current, nativeP2p: true,
      deps: { dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false },
    });
    expect(bare).toMatchObject({ ok: false, reason: 'prefix_required' });

    const emptyPrefixes = admitPersonalSubstituteInboundMessage({
      larkAppId: 'cli_native', message: ownerColleagueMessage('om_owner_colleague_no_prefixes', '/ai still closed'),
      mode: nativeMode({ triggerPrefixes: [], dmTriggerPrefixes: [], dmRequirePrefix: false }),
      nativeP2p: true,
      deps: { dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false },
    });
    expect(emptyPrefixes).toMatchObject({ ok: false, reason: 'prefix_required' });
  });

  it.each([
    { label: 'external peer', patch: { isExternal: true, p2pPeer: { chatId: 'oc_direct', peerOpenId: 'ou_peer', isOwnerSelfChat: false, isExternal: true } } },
    { label: 'missing peer proof', patch: { p2pPeer: undefined } },
    { label: 'forwarded', patch: { forwarded: true } },
    { label: 'attachments', patch: { hasAttachments: true } },
    { label: 'leading mention', patch: { text: '@Peer /ai request', mentions: [{ name: 'Peer' }] } },
    { label: 'owner peer without self-chat proof', patch: { p2pPeer: { chatId: 'oc_direct', peerOpenId: OWNER.openId, isOwnerSelfChat: false, isExternal: false } } },
    { label: 'unverified self flag', patch: { sender: { ...OWNER, openId: 'ou_other', senderType: 'user', isSelf: true } } },
  ])('keeps an owner-colleague request closed for $label', async ({ patch }) => {
    const result = admitPersonalSubstituteInboundMessage({
      larkAppId: 'cli_native',
      message: { ...ownerColleagueMessage('om_owner_colleague_invalid', '/ai request'), ...patch },
      mode: nativeMode({ allowExternal: true, dmRequirePrefix: false }),
      nativeP2p: true,
      deps: { dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false },
    });
    expect(result.ok).toBe(false);
  });

  it('keeps signed owner answers and known receipts out of the colleague-DM trigger', () => {
    for (const [id, text, knownEcho] of [
      ['om_owner_colleague_signed', '/ai answer\n\n本条消息由AI回答', false],
      ['om_owner_colleague_receipt', '/ai answer', true],
    ] as const) {
      const result = admitPersonalSubstituteInboundMessage({
        larkAppId: 'cli_native', message: ownerColleagueMessage(id, text),
        mode: nativeMode(), nativeP2p: true,
        deps: { dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => knownEcho },
      });
      expect(result).toMatchObject({ ok: false, reason: knownEcho ? 'outbound_echo' : 'signed_owner_message' });
    }
  });

  it('requires non-empty native DM prefixes for owners and colleagues', async () => {
    const handleNewTopic = vi.fn(async () => {});
    const deliver = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_native',
      resolveMode: () => nativeMode({
        transport: 'platform', nativeP2pEnabled: false,
        dmTriggerPrefixes: ['/ai'], dmRequirePrefix: false,
        trustedSenderOpenIds: [OWNER.openId],
      }),
      ownsSession: () => false,
      handleNewTopic,
      handleThreadReply: vi.fn(),
      admissionDeps: {
        dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false,
        now: () => NOW,
      },
    });
    const self = { openId: OWNER.openId, unionId: OWNER.unionId, userId: OWNER.userId };
    await deliver(message('om_owner_plain_relaxed', 'ordinary owner conversation', true), {
      nativeP2p: true, self, ownerOutboundEcho: false,
    });
    expect(handleNewTopic).not.toHaveBeenCalled();

    await deliver(message('om_owner_explicit_relaxed', '/ai deliberate owner request', true), {
      nativeP2p: true, self, ownerOutboundEcho: false,
    });
    await deliver(message('om_guest_plain_relaxed', 'guest question without prefix'), {
      nativeP2p: true, self, ownerOutboundEcho: false,
    });
    await deliver(message('om_guest_explicit_relaxed', '/ai deliberate guest request'), {
      nativeP2p: true, self, ownerOutboundEcho: false,
    });
    expect(handleNewTopic).toHaveBeenCalledTimes(2);
    expect(handleNewTopic.mock.calls[0][1].substituteTrigger.ownerPolicy.transport).toBe('platform');
    expect(handleNewTopic.mock.calls[1][1].substituteTrigger.ownerPolicy.transport).toBe('platform');
  });

  it.each([
    { label: 'union-only self', sender: { unionId: OWNER.unionId, senderType: 'user', isSelf: true } },
    { label: 'user-ID-only self', sender: { userId: OWNER.userId, senderType: 'user', isSelf: true } },
    { label: 'union match with a contradictory open ID', sender: {
      openId: 'ou_other', unionId: OWNER.unionId, senderType: 'user', isSelf: false,
    } },
    { label: 'open-ID match with a contradictory union ID', sender: {
      openId: OWNER.openId, unionId: 'on_other', senderType: 'user', isSelf: true,
    } },
  ])('does not admit $label without an explicit native prefix', async ({ sender }) => {
    const result = admitPersonalSubstituteInboundMessage({
      larkAppId: 'cli_native',
      message: {
        ...message(`om_native_identity_${sender.openId ?? sender.userId ?? 'union'}`, 'ordinary owner conversation'),
        sender,
      },
      mode: nativeMode({
        transport: 'platform', inboundTransport: 'plugin', nativeP2pEnabled: false,
        dmTriggerPrefixes: ['/ai'], dmRequirePrefix: false,
      }),
      nativeP2p: true,
      deps: {
        dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false,
        now: () => NOW,
      },
    });
    expect(result.ok).toBe(false);
  });

  it('suppresses exact outbound echoes and freezes private-Bot delivery for guests', async () => {
    const handleNewTopic = vi.fn(async () => {});
    const deliver = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_native',
      resolveMode: () => nativeMode({ dmTriggerPrefixes: ['/ai'] }),
      ownsSession: () => false,
      handleNewTopic,
      handleThreadReply: vi.fn(),
      admissionDeps: {
        dedup: new PersonalSubstituteMessageDedupLedger(),
        isKnownOwnerEcho: () => false,
      },
    });
    const self = { openId: OWNER.openId, unionId: OWNER.unionId, userId: OWNER.userId };
    await deliver(message('om_echo', '/ai answer\n\n本条消息由AI回答', true), {
      nativeP2p: true, self, ownerOutboundEcho: true,
    });
    expect(handleNewTopic).not.toHaveBeenCalled();

    await deliver(message('om_owner_plain', 'I will answer myself', true), {
      nativeP2p: true, self, ownerOutboundEcho: false,
    });
    expect(handleNewTopic).not.toHaveBeenCalled();

    await deliver(message('om_guest', '/ai hello'), {
      nativeP2p: true, self, ownerOutboundEcho: false,
    });
    expect(handleNewTopic).toHaveBeenCalledTimes(1);
    const ctx = handleNewTopic.mock.calls[0][1];
    expect(ctx).toMatchObject({ nativeP2pSubstituteInbound: true, personalBridgeInbound: true });
    expect(ctx.substituteTrigger).toMatchObject({
      sessionLane: 'read-only',
      ownerPolicy: { personal: true, transport: 'private-bot' },
      personalEvidence: { bridge: { nativeP2p: true } },
    });
  });

  it('quotes a direct follow-up on the chat anchor when DM mode overrides group thread mode', () => {
    const rooted = message('om_native_rooted', '/ai rooted native question');
    rooted.rootMessageId = 'om_previous_root';
    const result = admitPersonalSubstituteInboundMessage({
      larkAppId: 'cli_native',
      message: rooted,
      mode: nativeMode({ dmTriggerPrefixes: ['/ai'], replyMode: 'thread', dmReplyMode: 'quote' }),
      nativeP2p: true,
      deps: {
        dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false,
        now: () => NOW,
      },
    });
    expect(result).toMatchObject({
      ok: true,
      replyTarget: { mode: 'quote', rootMessageId: rooted.openMessageId },
      replyPlan: { scope: 'chat', anchor: 'oc_direct', target: { mode: 'quote', rootMessageId: rooted.openMessageId } },
    });
  });

  it('opens a fresh thread on the quoting message when DM mode overrides group quote mode', () => {
    const rooted = message('om_native_quote_rooted', '/ai rooted quote question');
    rooted.rootMessageId = 'om_quote_root';
    const result = admitPersonalSubstituteInboundMessage({
      larkAppId: 'cli_native',
      message: rooted,
      mode: nativeMode({ dmTriggerPrefixes: ['/ai'], replyMode: 'quote', dmReplyMode: 'thread' }),
      nativeP2p: true,
      deps: {
        dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false,
        now: () => NOW,
      },
    });
    expect(result).toMatchObject({
      ok: true,
      replyTarget: { mode: 'thread', rootMessageId: 'om_native_quote_rooted' },
      replyPlan: { scope: 'thread', anchor: 'om_native_quote_rooted' },
    });
  });

  it.each([
    { transport: 'plugin' as const },
    { transport: 'platform' as const, inboundTransport: 'plugin' as const },
  ])('accepts an internal native guest without weakening generic peer evidence (%s)', async transport => {
    const mode = nativeMode({
      dmRequirePrefix: false, replyMode: 'thread', ...transport,
    });
    const admission = admitPersonalSubstituteInboundMessage({
      larkAppId: 'cli_native', message: message('om_internal_guest', '/ai internal guest question'),
      mode, nativeP2p: true,
      deps: {
        dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false,
        now: () => NOW,
      },
    });
    expect(admission).toMatchObject({ ok: true, replyTarget: { mode: 'plain', chatId: 'oc_direct' } });

    const generic = admitPersonalSubstituteInboundMessage({
      larkAppId: 'cli_native', message: { ...message('om_generic_without_peer', '/ai same generic question'), p2pPeer: undefined },
      mode,
      deps: {
        dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false,
        now: () => NOW,
      },
    });
    expect(generic).toMatchObject({ ok: false, reason: 'chat_not_allowed' });
  });
});

describe('native DM quoted-message context', () => {
  const ok = (items: unknown[]) => ({ status: 200, json: { code: 0, data: { items, has_more: false } } });

  async function round(
    store: PersonalSubstituteNativeP2pStore,
    get: NonNullable<PersonalSubstituteNativeP2pPollerOptions['get']>,
    deliver: (message: ImUserBridgeInboundMessage) => Promise<void>,
    patch: Record<string, unknown> = {},
  ) {
    const done = deferred<void>();
    const poller = new PersonalSubstituteNativeP2pPoller({
      ...optionsFor(store, get, deliver),
      ...patch,
      sleep: (_, signal) => new Promise(resolve => {
        done.resolve();
        signal.addEventListener('abort', () => resolve(false), { once: true });
      }),
    });
    poller.start();
    try { await done.promise; } finally { await poller.stop(); }
  }

  function storeAtBaseline() {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    store.ensureOwner('cli_native', OWNER.openId, 0, NOW);
    return store;
  }

  it('uses a same-page quote without an extra detail request and keeps every read on the user token', async () => {
    const quoted = rawMessage('om_quoted_page', NOW - 10, 'Issue #6961: https://example.test/read-only');
    const request = {
      ...rawMessage('om_owner_quoted_request', NOW + 1, '/ai check whether this is read-only', OWNER.openId),
      root_id: quoted.message_id,
      parent_id: quoted.message_id,
    };
    const deliver = vi.fn(async () => {});
    const get = vi.fn(async (urlText: string, options: { headers: { authorization: string } }) => {
      const url = new URL(urlText);
      expect(options.headers.authorization).toBe('Bearer fixture-user-token');
      if (url.pathname.endsWith('/chats')) return ok([directChat]);
      expect(url.pathname.endsWith('/messages')).toBe(true);
      return ok([quoted, request]);
    });
    await round(storeAtBaseline(), get, deliver);

    expect(deliver).toHaveBeenCalledOnce();
    expect(deliver.mock.calls[0][0]).toMatchObject({
      openMessageId: 'om_owner_quoted_request',
      parentMessageId: 'om_quoted_page',
      sender: { openId: OWNER.openId, isSelf: true },
      p2pPeer: { peerOpenId: 'ou_peer', isOwnerSelfChat: false },
      quotedMessage: {
        messageId: 'om_quoted_page', chatId: 'oc_direct',
        text: 'Issue #6961: https://example.test/read-only', senderOpenId: 'ou_peer',
      },
    });
    expect(get.mock.calls.filter(call => /\/messages\/om_/.test(new URL(call[0]).pathname))).toHaveLength(0);
  });

  it.each([
    { label: 'same-chat detail', detailChatId: 'oc_direct', expectContext: true },
    { label: 'cross-chat detail', detailChatId: 'oc_other', expectContext: false },
    { label: 'provider refusal', detailChatId: undefined, expectContext: false },
  ])('bounds one fallback detail read to the source chat: $label', async ({ detailChatId, expectContext }) => {
    const request = {
      ...rawMessage('om_detail_quoted_request', NOW + 1, '/ai inspect the quoted context', OWNER.openId),
      root_id: 'om_quoted_detail', parent_id: 'om_quoted_detail',
    };
    const deliver = vi.fn(async () => {});
    let detailReads = 0;
    const get = vi.fn(async (urlText: string, options: { headers: { authorization: string } }) => {
      const url = new URL(urlText);
      expect(options.headers.authorization).toBe('Bearer fixture-user-token');
      if (url.pathname.endsWith('/chats')) return ok([directChat]);
      if (url.pathname.endsWith('/messages/om_quoted_detail')) {
        detailReads += 1;
        if (!detailChatId) return { status: 400, json: { code: 230002, data: {} } };
        return ok([{ ...rawMessage('om_quoted_detail', NOW - 10, 'same-chat quoted body'), chat_id: detailChatId }]);
      }
      return ok([request]);
    });
    await round(storeAtBaseline(), get, deliver);

    expect(detailReads).toBe(1);
    expect(deliver).toHaveBeenCalledOnce();
    const delivered = deliver.mock.calls[0][0];
    if (expectContext) {
      expect(delivered.quotedMessage).toMatchObject({
        messageId: 'om_quoted_detail', chatId: 'oc_direct', text: 'same-chat quoted body',
      });
    } else {
      expect(delivered.quotedMessage).toBeUndefined();
      expect(JSON.stringify(delivered)).not.toContain('same-chat quoted body');
    }
  });

  it.each([
    { label: 'rate limited', status: 429, code: 99991400 },
    { label: 'authorization revoked', status: 401, code: 99991672 },
  ])('settles the current request without a quote, then stops the round on $label and recovers later', async ({ status, code }) => {
    const first = {
      ...rawMessage('om_global_quote_first', NOW + 1, '/ai first', OWNER.openId),
      parent_id: 'om_parent_first',
    };
    const second = {
      ...rawMessage('om_global_quote_second', NOW + 2, '/ai second', OWNER.openId),
      parent_id: 'om_parent_second',
    };
    const store = storeAtBaseline();
    const deliver = vi.fn(async () => {});
    const detailReads: string[] = [];
    let injectGlobalFailure = true;
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) return ok([directChat]);
      const detailId = url.pathname.match(/\/messages\/(om_parent_(?:first|second))$/)?.[1];
      if (detailId) {
        detailReads.push(detailId);
        if (detailId === 'om_parent_first' && injectGlobalFailure) {
          return { status, json: { code, data: {} } };
        }
        return ok([rawMessage(detailId, NOW - 10, `quoted ${detailId}`)]);
      }
      return ok([first, second]);
    });

    await round(store, get, deliver);
    expect(detailReads).toEqual(['om_parent_first']);
    expect(deliver).toHaveBeenCalledOnce();
    expect(deliver.mock.calls[0][0]).toMatchObject({ openMessageId: 'om_global_quote_first' });
    expect(deliver.mock.calls[0][0].quotedMessage).toBeUndefined();
    expect(store.cursor('cli_native', OWNER.openId, 'oc_direct')).toMatchObject({
      watermarkMs: NOW + 1, pendingMessageIds: new Set(),
    });
    expect(store.cursor('cli_native', OWNER.openId, 'oc_direct')?.settledMessageIds.has('om_global_quote_first')).toBe(true);
    expect(store.cursor('cli_native', OWNER.openId, 'oc_direct')?.settledMessageIds.has('om_global_quote_second')).toBe(false);

    injectGlobalFailure = false;
    await round(store, get, deliver);
    expect(detailReads).toEqual(['om_parent_first', 'om_parent_second']);
    expect(deliver.mock.calls.map(call => call[0].openMessageId)).toEqual([
      'om_global_quote_first', 'om_global_quote_second',
    ]);
    expect(deliver.mock.calls[1][0].quotedMessage).toMatchObject({
      messageId: 'om_parent_second', chatId: 'oc_direct', text: 'quoted om_parent_second',
    });
  });
  it('does not spend quote reads on external rows while preserving their policy settlement', async () => {
    const requests = Array.from({ length: 50 }, (_, index) => ({
      ...rawMessage(`om_external_quote_${index}`, NOW + index + 1, `/ai ${index}`),
      parent_id: `om_external_old_${index}`, root_id: `om_external_old_${index}`,
    }));
    const store = storeAtBaseline();
    const detailReads: string[] = [];
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) return ok([{ ...directChat, external: true }]);
      const detailId = url.pathname.match(/\/messages\/(om_external_old_\d+)$/)?.[1];
      if (detailId) {
        detailReads.push(detailId);
        return ok([{ ...rawMessage(detailId, NOW - 10, 'external quoted body'), chat_id: 'oc_direct' }]);
      }
      return ok(requests);
    });
    const handleNewTopic = vi.fn(async () => {});
    const deliver = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_native', resolveMode: () => nativeMode(), ownsSession: () => false,
      handleNewTopic, handleThreadReply: vi.fn(),
      admissionDeps: { dedup: new PersonalSubstituteMessageDedupLedger(), isKnownOwnerEcho: () => false },
    });
    await round(store, get, async message => {
      await deliver(message, { nativeP2p: true, self: OWNER, ownerOutboundEcho: false });
    });

    expect(handleNewTopic).not.toHaveBeenCalled();
    expect(detailReads).toEqual([]);
    expect(store.cursor('cli_native', OWNER.openId, 'oc_direct')).toMatchObject({ watermarkMs: NOW + 50 });
    expect(store.cursor('cli_native', OWNER.openId, 'oc_direct')?.settledMessageIds.has('om_external_quote_49')).toBe(true);
  });

  it('keeps ordinary owner speech on the admission path without resolving its quote', async () => {
    const ordinary = {
      ...rawMessage('om_ordinary_quoted_owner', NOW + 1, 'ordinary owner conversation', OWNER.openId),
      parent_id: 'om_ordinary_old', root_id: 'om_ordinary_old',
    };
    const store = storeAtBaseline();
    const deliver = vi.fn(async () => {});
    const detailReads: string[] = [];
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) return ok([directChat]);
      if (url.pathname.endsWith('/messages/om_ordinary_old')) {
        detailReads.push('om_ordinary_old');
        return ok([rawMessage('om_ordinary_old', NOW - 10, 'ordinary quoted body')]);
      }
      return ok([ordinary]);
    });

    await round(store, get, deliver);
    expect(deliver).toHaveBeenCalledOnce();
    expect(deliver.mock.calls[0][0]).toMatchObject({
      openMessageId: 'om_ordinary_quoted_owner', nativeQuotedMessageId: 'om_ordinary_old',
    });
    expect(deliver.mock.calls[0][0].quotedMessage).toBeUndefined();
    expect(detailReads).toEqual([]);
  });

  it('shares one exact-quote budget across chats and degrades only the summary', async () => {
    const chatIds = ['oc_direct', 'oc_second'];
    const requests = chatIds.flatMap((chatId, chatIndex) => Array.from({ length: 3 }, (_, index) => ({
      ...rawMessage(`om_budget_${chatIndex}_${index}`, NOW + chatIndex * 3 + index + 1, `/ai ${chatIndex}:${index}`),
      chat_id: chatId, parent_id: `om_budget_old_${chatIndex}_${index}`,
    })));
    const store = storeAtBaseline();
    const deliver = vi.fn(async () => {});
    const detailReads: string[] = [];
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        return ok(chatIds.map(chatId => ({ ...directChat, chat_id: chatId })));
      }
      const detailId = url.pathname.match(/\/messages\/(om_budget_old_\d+_\d+)$/)?.[1];
      if (detailId) {
        detailReads.push(detailId);
        const chatId = chatIds[Number(detailId.split('_').at(-2))]!;
        return ok([{ ...rawMessage(detailId, NOW - 10, `quoted ${detailId}`), chat_id: chatId }]);
      }
      const chatId = url.searchParams.get('container_id');
      return ok(requests.filter(request => request.chat_id === chatId));
    });

    await round(store, get, deliver, { quoteDetailReadLimit: 2 });
    expect(detailReads).toEqual(['om_budget_old_0_0', 'om_budget_old_0_1']);
    expect(deliver).toHaveBeenCalledTimes(6);
    expect(deliver.mock.calls.map(call => call[0].quotedMessage?.messageId)).toEqual([
      'om_budget_old_0_0', 'om_budget_old_0_1', undefined, undefined, undefined, undefined,
    ]);
    for (const call of deliver.mock.calls) {
      expect(call[0].nativeQuotedMessageId).toMatch(/^om_budget_old_/);
    }
  });

  it('does not let a registered owner echo consume the real request quote budget', async () => {
    const echo = {
      ...rawMessage('om_registered_owner_echo', NOW + 1, '/ai echo', OWNER.openId),
      parent_id: 'om_echo_quote',
    };
    const request = {
      ...rawMessage('om_real_quote_request', NOW + 2, '/ai real request', OWNER.openId),
      parent_id: 'om_real_quote',
    };
    notePersonalSubstituteOwnerMessage('cli_native', 'oc_direct', 'om_registered_owner_echo', NOW);
    const store = storeAtBaseline();
    const detailReads: string[] = [];
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) return ok([directChat]);
      const detailId = url.pathname.match(/\/messages\/(om_(?:echo|real)_quote)$/)?.[1];
      if (detailId) {
        detailReads.push(detailId);
        return ok([rawMessage(detailId, NOW - 10, `quoted ${detailId}`)]);
      }
      return ok([echo, request]);
    });
    const handleNewTopic = vi.fn(async () => {});
    const deliver = createPersonalSubstituteInboundDelivery({
      larkAppId: 'cli_native', resolveMode: () => nativeMode(), ownsSession: () => false,
      handleNewTopic, handleThreadReply: vi.fn(),
      admissionDeps: { dedup: new PersonalSubstituteMessageDedupLedger(), now: () => NOW },
    });

    await round(store, get, async message => {
      await deliver(message, { nativeP2p: true, self: OWNER, ownerOutboundEcho: false });
    }, { quoteDetailReadLimit: 1 });
    expect(detailReads).toEqual(['om_real_quote']);
    expect(handleNewTopic).toHaveBeenCalledOnce();
    expect(handleNewTopic.mock.calls[0][0]).toMatchObject({
      __personalSubstituteQuotedMessage: { messageId: 'om_real_quote', text: 'quoted om_real_quote' },
    });
  });

  it.each([
    { label: 'network failure', status: 0, code: 0 },
    { label: 'provider failure', status: 500, code: 0 },
  ])('settles the failed chat without blocking a healthy chat on $label', async ({ status }) => {
    const first = {
      ...rawMessage('om_failure_quote_first', NOW + 1, '/ai first'),
      parent_id: 'om_failure_parent_first',
    };
    const second = {
      ...rawMessage('om_failure_quote_second', NOW + 2, '/ai second'),
      parent_id: 'om_failure_parent_second',
    };
    const healthy = { ...rawMessage('om_healthy_request', NOW + 3, '/ai healthy'), chat_id: 'oc_second' };
    const store = storeAtBaseline();
    const deliver = vi.fn(async () => {});
    const detailReads: string[] = [];
    const listReads: string[] = [];
    let injectFailure = true;
    let now = NOW;
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) {
        return ok([directChat, { ...directChat, chat_id: 'oc_second' }]);
      }
      const detailId = url.pathname.match(/\/messages\/(om_failure_parent_(?:first|second))$/)?.[1];
      if (detailId) {
        detailReads.push(detailId);
        if (detailId === 'om_failure_parent_first' && injectFailure) {
          if (status === 0) throw Object.assign(new Error('socket timeout'), { code: 'ETIMEDOUT' });
          return { status, json: { code: 0, data: {} } };
        }
        return ok([rawMessage(detailId, NOW - 10, `quoted ${detailId}`)]);
      }
      const chatId = url.searchParams.get('container_id')!;
      listReads.push(chatId);
      return ok(chatId === 'oc_direct' ? [first, second] : [healthy]);
    });
    let roundDone = deferred<void>();
    let releaseSleep: (() => void) | undefined;
    const poller = new PersonalSubstituteNativeP2pPoller({
      ...optionsFor(store, get, deliver, { now: () => now, random: () => 0 }),
      sleep: (_, signal) => new Promise(resolve => {
        releaseSleep = () => resolve(true);
        signal.addEventListener('abort', () => resolve(false), { once: true });
        const done = roundDone;
        roundDone = deferred<void>();
        done.resolve();
      }),
    });
    poller.start();
    try {
      await roundDone.promise;
      expect(detailReads).toEqual(['om_failure_parent_first']);
      expect(deliver.mock.calls.map(call => call[0].openMessageId)).toEqual([
        'om_failure_quote_first', 'om_healthy_request',
      ]);
      expect(store.cursor('cli_native', OWNER.openId, 'oc_direct')?.settledMessageIds.has('om_failure_quote_first')).toBe(true);
      expect(store.cursor('cli_native', OWNER.openId, 'oc_direct')?.settledMessageIds.has('om_failure_quote_second')).toBe(false);
      expect(store.cursor('cli_native', OWNER.openId, 'oc_second')?.settledMessageIds.has('om_healthy_request')).toBe(true);

      releaseSleep!();
      await roundDone.promise;
      expect(listReads.filter(chatId => chatId === 'oc_direct')).toHaveLength(1);
      expect(deliver).toHaveBeenCalledTimes(2);
      expect(detailReads).toEqual(['om_failure_parent_first']);

      injectFailure = false;
      now = NOW + 6;
      releaseSleep!();
      await roundDone.promise;
      expect(detailReads).toEqual(['om_failure_parent_first', 'om_failure_parent_second']);
      expect(deliver.mock.calls.map(call => call[0].openMessageId)).toEqual([
        'om_failure_quote_first', 'om_healthy_request', 'om_failure_quote_second',
      ]);
      expect(deliver.mock.calls[2][0].quotedMessage).toMatchObject({ messageId: 'om_failure_parent_second' });
    } finally {
      await poller.stop();
    }
  });

  it('preserves a visible timeline quote after the request becomes a topic root', async () => {
    const root = {
      ...rawMessage('om_timeline_quote_root', NOW + 1, '/ai inspect', OWNER.openId),
      root_id: 'om_old_visible_quote', parent_id: 'om_old_visible_quote',
      thread_id: 'omt_timeline_quote', thread_message_position: '-1',
    };
    const store = storeAtBaseline();
    const deliver = vi.fn(async () => {});
    const detailReads: string[] = [];
    const get = vi.fn(async (urlText: string) => {
      const url = new URL(urlText);
      if (url.pathname.endsWith('/chats')) return ok([directChat]);
      if (url.pathname.endsWith('/messages/om_old_visible_quote')) {
        detailReads.push('om_old_visible_quote');
        return ok([rawMessage('om_old_visible_quote', NOW - 10, 'visible quoted body')]);
      }
      if (url.searchParams.get('container_id_type') === 'thread') return ok([]);
      return ok([root]);
    });

    await round(store, get, deliver);
    expect(deliver).toHaveBeenCalledOnce();
    expect(deliver.mock.calls[0][0]).toMatchObject({
      openMessageId: 'om_timeline_quote_root', rootMessageId: 'om_timeline_quote_root',
      nativeQuotedMessageId: 'om_old_visible_quote',
      quotedMessage: {
        messageId: 'om_old_visible_quote', chatId: 'oc_direct', text: 'visible quoted body',
      },
    });
    expect(deliver.mock.calls[0][0].parentMessageId).toBeUndefined();
    expect(detailReads).toEqual(['om_old_visible_quote']);
  });
});

describe('native DM thread discovery', () => {
  const ids = ['cli_native', 'ou_owner'] as const;
  const seed = (index: number, time = NOW + index) => ({
    chatId: 'oc_direct', rootMessageId: 'om_r' + index, threadId: 'omt_' + index, lastActivityMs: time,
  });
  const child = (index: number) => ({
    ...rawMessage('om_child_' + index, NOW + index + 1, '/ai follow up'),
    thread_id: 'omt_' + index, root_id: 'om_r' + index, thread_message_position: '0',
  });
  const ok = (items: unknown[], has_more = false) =>
    ({ status: 200, json: { code: 0, data: { items, has_more, page_token: 'unused' } } });

  function setup(count = 0) {
    const store = new PersonalSubstituteNativeP2pStore(directory());
    store.ensureOwner(...ids, 0, NOW);
    store.registerDiscoveredChats({ larkAppId: ids[0], ownerOpenId: ids[1], discoveredAtMs: NOW,
      chats: [{ chatId: 'oc_direct', isExternal: false }] });
    // Seed a queue headed by omt_0 so failed reads are exercised before healthy topics.
    for (let i = count - 1; i >= 0; i--) store.trackThread(...ids, 0, seed(i), NOW);
    return store;
  }

  async function round(...args: Parameters<typeof optionsFor>) {
    const done = deferred<void>();
    const poller = new PersonalSubstituteNativeP2pPoller({
      // These count the topic requests; the message a topic hangs under is extra.
      quoteDetailReadLimit: 0,
      ...optionsFor(...args),
      sleep: (_, signal) => new Promise(resolve => {
        done.resolve();
        signal.addEventListener('abort', () => resolve(false), { once: true });
      }),
    });
    poller.start();
    try { await done.promise; } finally { await poller.stop(); }
  }

  it.each(['bot', 'conflict'])('revokes cached thread access after invalid peer evidence (%s)', async cause => {
    const store = setup(1);
    let list = [directChat];
    const deliver = vi.fn();
    const get = async (path: string) => {
      const url = new URL(path);
      if (url.pathname.endsWith('/chats')) return ok(list);
      return ok(url.searchParams.get('container_id_type') === 'thread' && list.length !== 1 ? [child(0)] : []);
    };
    await round(store, get, deliver);
    list = cause === 'bot' ? [{ ...directChat, p2p_target_type: 'bot' }]
      : [directChat, { ...directChat, p2p_target_id: 'ou_other' }];
    await round(store, get, deliver);
    list = [];
    await round(store, get, deliver);
    expect(deliver).not.toHaveBeenCalled();
  });

  it.each([
    { status: 200, code: 403 }, { status: 200, code: 230027 }, { status: 403, code: 230027 },
  ])('keeps reading everything else when one topic is denied with HTTP $status and code $code', async ({ status, code }) => {
    const store = setup(2);
    const delivered: string[] = [];
    await round(store, async path => {
      const url = new URL(path);
      if (url.pathname.endsWith('/chats')) return ok([directChat]);
      const container = url.searchParams.get('container_id');
      if (container === 'omt_0') return { status, json: { code } };
      return container === 'omt_1' ? ok([child(1)]) : ok([rawMessage('om_question', NOW + 1, '/ai question')]);
    }, async message => { delivered.push(message.openMessageId!); });
    expect(delivered).toEqual(['om_question', 'om_child_1']);
    expect(store.trackedThreads(...ids)).toHaveLength(2);
  });

  it('pauses the whole reader when a topic read shows the credential is refused', async () => {
    const store = setup(1);
    const get = vi.fn(async (path: string) => {
      const url = new URL(path);
      if (url.pathname.endsWith('/chats')) return ok([directChat]);
      return url.searchParams.get('container_id_type') === 'thread'
        ? { status: 403, json: { code: 99991677 } } : ok([]);
    });
    const resolveToken = vi.fn(async () => ({
      accessToken: 'fixture-user-token', scopes: [...PRIVATE_BOT_P2P_SUBSTITUTE_OAUTH_SCOPES],
    }));
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, vi.fn(), { resolveToken }));
    poller.start();
    try {
      await eventually(() => expect(get.mock.calls.some(call =>
        new URL(call[0]).searchParams.get('container_id_type') === 'thread')).toBe(true));
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(get.mock.calls.filter(call => new URL(call[0]).pathname.endsWith('/chats'))).toHaveLength(1);
      expect(resolveToken).toHaveBeenCalledOnce();
      expect(store.trackedThreads(...ids)).toHaveLength(1);
    } finally { await poller.stop(); }
  });

  it('learns a topic on a settled root without re-admitting that root or replaying a bot reply', async () => {
    const store = setup();
    const deliver = vi.fn();
    let opened = false;
    const get = async (path: string) => {
      const url = new URL(path);
      if (url.pathname.endsWith('/chats')) return ok([directChat]);
      if (url.searchParams.get('container_id_type') === 'thread') return ok([child(0)]);
      const root = rawMessage('om_r0', NOW, '/ai question');
      return ok([opened ? { ...root, thread_id: 'omt_0', thread_message_position: '-1' } : root]);
    };
    await round(store, get, deliver);
    opened = true;
    recordNativeP2pSettlement(ids[0], 'oc_direct', 'om_child_0', dirname(store.filename));
    await round(store, get, deliver);
    expect(store.trackedThreads(...ids)[0].thread).toMatchObject({ threadId: 'omt_0', settled: ['om_child_0'] });
    expect(deliver).toHaveBeenCalledOnce();
  });

  it('retries a missing topic id after throttling and network failure past the chat watermark', async () => {
    const store = setup();
    store.trackThread(...ids, 0, { ...seed(0), threadId: undefined }, NOW);
    store.settleMessage(...ids, 'oc_direct', 'om_later', NOW + 5_000);
    const deliver = vi.fn();
    let lookups = 0;
    const get = async (path: string) => {
      const url = new URL(path);
      if (url.pathname.endsWith('/chats')) return ok([directChat]);
      if (url.pathname.endsWith('/messages/om_r0')) {
        if (++lookups === 1) return { status: 429, json: { code: 99991400 } };
        if (lookups === 2) throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
        return ok([{ ...rawMessage('om_r0', NOW, '/ai question'), thread_id: 'omt_0' }]);
      }
      return ok(url.searchParams.get('container_id') === 'omt_0' ? [child(0)] : []);
    };
    for (let i = 0; i < 2; i++) {
      await round(store, get, deliver);
      expect(store.trackedThreads(...ids)).toMatchObject([{ thread: { rootMessageId: 'om_r0', threadId: undefined } }]);
      expect(deliver).not.toHaveBeenCalled();
    }
    await round(store, get, deliver);
    await round(store, get, deliver);
    expect(lookups).toBe(3);
    expect(deliver).toHaveBeenCalledOnce();
    expect(deliver.mock.calls[0][0].openMessageId).toBe('om_child_0');
  });

  it.each([
    ['provider error', { status: 503, json: { code: 1 } }, true],
    ['provider error with denial code', { status: 503, json: { code: 230027 } }, true],
    ['credential code in HTTP 200', { status: 200, json: { code: 230027 } }, true],
    ['numeric 403 credential code in HTTP 200', { status: 200, json: { code: 403 } }, true],
    ['credential code in HTTP 403', { status: 403, json: { code: 230027 } }, true],
    ['resource-local HTTP 403', { status: 403, json: { code: 1 } }, false],
    ['request timeout', { status: 408, json: { code: 1 } }, true],
    ['incomplete response', { ...ok([]), status: 202 }, true],
    ['authorization stopped', { status: 401, json: { code: 99991677 } }, true],
    ['missing root', { status: 404, json: { code: 1 } }, false],
    ['no topic', ok([rawMessage('om_r0', NOW, 'ordinary')]), false],
    ['non-root position', ok([{ ...rawMessage('om_r0', NOW, 'reply'), thread_id: 'omt_0', thread_message_position: 0 }]), false],
    ['child position', ok([{ ...child(0), message_id: 'om_r0', thread_message_position: '-1', message_position: '-3' }]), false],
    ['unverified quote', ok([{ ...child(0), message_id: 'om_r0', thread_message_position: undefined }]), false],
  ] as const)('retains an unresolved root only on inconclusive lookup (%s)', async (_, response, retry) => {
    const store = setup();
    store.trackThread(...ids, 0, { ...seed(0), threadId: undefined }, NOW);
    await round(store, async path => {
      const url = new URL(path);
      if (url.pathname.endsWith('/chats')) return ok([directChat]);
      return url.pathname.endsWith('/messages/om_r0') ? response : ok([]);
    }, vi.fn());
    expect(store.trackedThreads(...ids)).toHaveLength(retry ? 1 : 0);
  });

  it('reserves the entire chat lane, rotates bounded thread reads on restart and isolates 403/404', async () => {
    const store = setup(8);
    const reads: string[] = [];
    const messages: string[] = [];
    const get = async (path: string) => {
      const url = new URL(path);
      if (url.pathname.endsWith('/chats')) return ok([directChat, ...Array.from({ length: 19 }, (_, i) =>
        ({ ...directChat, chat_id: 'oc_other_' + i }))]);
      const id = url.searchParams.get('container_id')!;
      reads.push(id);
      if (id.startsWith('oc_')) return ok([]);
      if (id === 'omt_0' || id === 'omt_1') return { status: id === 'omt_0' ? 403 : 404, json: { code: 1 } };
      return ok([child(Number(id.slice(4)))], true);
    };
    for (let i = 0; i < 2; i++) {
      await round(store, get, async m => { messages.push(m.openMessageId!); });
      expect(reads.splice(0, 20).every(id => id.startsWith('oc_'))).toBe(true);
      expect(reads.splice(0)).toEqual(Array.from({ length: 4 }, (_, j) => 'omt_' + (4 * i + j)));
    }
    expect(messages).toEqual([2, 3, 4, 5, 6, 7].map(i => 'om_child_' + i));
    expect(store.cursor(...ids, 'oc_direct')!.watermarkMs).toBe(NOW);
  });

  it.each([10, 64])('reads a newly opened topic ahead of %i idle topics, then rotates it', async count => {
    const store = setup();
    for (let i = 0; i <= count; i++) store.trackThread(...ids, 0, seed(i, NOW), NOW);
    const reads: string[] = [];
    const deliver = vi.fn();
    await round(store, async path => {
      const url = new URL(path);
      if (url.pathname.endsWith('/chats')) return ok([directChat]);
      if (url.searchParams.get('container_id_type') === 'chat') return ok([]);
      const id = url.searchParams.get('container_id')!;
      reads.push(id);
      return ok(id === 'omt_' + count ? [child(count)] : []);
    }, deliver);
    expect(reads[0]).toBe('omt_' + count);
    expect(deliver).toHaveBeenCalledOnce();
    const after = store.trackedThreads(...ids).map(({ thread }) => thread.threadId);
    expect(after).toHaveLength(Math.min(count + 1, 64));
    expect(after.slice(-reads.length)).toEqual(reads);
  });

  it('resumes at the throttled topic before the rest of the queue', async () => {
    const store = setup(10);
    const reads: string[] = [];
    const deliver = vi.fn();
    let throttled = true;
    const get = async (path: string) => {
      const url = new URL(path);
      if (url.pathname.endsWith('/chats')) return ok([directChat]);
      const id = url.searchParams.get('container_id')!;
      reads.push(id);
      if (id !== 'omt_1') return ok([]);
      return throttled ? { status: 429, json: { code: 99991400 } } : ok([child(1)]);
    };
    await round(store, get, deliver);
    throttled = false;
    await round(store, get, deliver);
    expect(reads).toEqual(['oc_direct', 'omt_0', 'omt_1', 'oc_direct', 'omt_1', 'omt_2', 'omt_3', 'omt_4']);
    expect(deliver).toHaveBeenCalledOnce();
  });

  it('restarts at a partially read topic without redelivering its committed first child', async () => {
    const store = setup(10);
    const row = child(0);
    const reads: string[] = [];
    const messages: string[] = [];
    const get = async (path: string) => {
      const url = new URL(path);
      if (url.pathname.endsWith('/chats')) return ok([directChat]);
      const id = url.searchParams.get('container_id');
      if (!id || id === 'oc_direct') return ok([]);
      reads.push(id);
      return ok(id === row.thread_id ? [row, { ...row, message_id: 'om_second', thread_message_position: '1' }] : []);
    };
    const started = deferred<void>();
    const resume = deferred<void>();
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, async message => {
      messages.push(message.openMessageId!);
      started.resolve();
      await resume.promise;
    }));
    poller.start();
    await started.promise;
    const stopped = poller.stop();
    resume.resolve();
    await stopped;
    await round(store, get, async m => { messages.push(m.openMessageId!); });
    expect(reads.slice(0, 2)).toEqual([row.thread_id, row.thread_id]);
    expect(messages).toEqual([row.message_id, 'om_second']);
  });

  it('recovers old peer evidence in one bounded batch without losing a pending message to a transient error', async () => {
    const store = setup();
    store.claimMessage(...ids, 'oc_direct', 'om_pending');
    const post = vi.fn().mockResolvedValueOnce({ status: 503, json: { code: 1 } })
      .mockResolvedValue(ok([directChat]));
    const deliver = vi.fn();
    const get = async (path: string) => new URL(path).pathname.endsWith('/chats')
      ? ok([]) : ok([rawMessage('om_pending', NOW + 1, '/ai pending')]);
    await round(store, get, deliver, { post });
    expect(deliver).not.toHaveBeenCalled();
    expect(store.cursor(...ids, 'oc_direct')?.pendingMessageIds.has('om_pending')).toBe(true);
    await round(store, get, deliver, { post });
    expect(post.mock.calls[1][0]).toContain('/chats/batch_query?user_id_type=open_id');
    expect(post.mock.calls[1][1]).toEqual({ chat_ids: ['oc_direct'] });
    expect(deliver.mock.calls[0][0].p2pPeer).toEqual({
      chatId: 'oc_direct', peerOpenId: 'ou_peer', isOwnerSelfChat: false, isExternal: false,
    });
    store.claimMessage(...ids, 'oc_direct', 'om_another');
    await round(store, get, deliver, { post });
    expect(post).toHaveBeenCalledTimes(2);
  });

  it('finishes an interrupted topic delivery after a long outage, but no other reply from that time', async () => {
    const store = setup(1);
    const expired = { ...child(0), message_id: 'om_expired', thread_message_position: '1' };
    const recent = { ...child(0), message_id: 'om_recent', thread_message_position: '2',
      create_time: String(NOW + 175 * 60_000) };
    const get = async (path: string) => {
      const url = new URL(path);
      if (url.pathname.endsWith('/chats')) return ok([directChat]);
      return url.searchParams.get('container_id') === 'omt_0' ? ok([child(0), expired, recent]) : ok([]);
    };
    await round(store, get, vi.fn().mockRejectedValueOnce(new Error('crashed')));
    expect(store.trackedThreads(...ids)[0]!.thread.pending).toBe('om_child_0');
    const delivered: string[] = [];
    await round(store, get, async message => { delivered.push(message.openMessageId!); },
      { now: () => NOW + 180 * 60_000 });
    expect(delivered).toEqual(['om_child_0', 'om_recent']);
  });

  it.each([false, true])('leaves a long backlog behind after an interrupted delivery (recalled: %s)', async recalled => {
    const store = setup();
    store.claimMessage(...ids, 'oc_direct', 'om_claimed');
    const end = NOW + 12 * 60 * 60_000;
    const rows = [
      { ...rawMessage('om_claimed', NOW + 1, '/ai one'), ...(recalled ? { deleted: true } : {}) },
      ...Array.from({ length: 400 }, (_, index) => rawMessage(`om_old_${index}`, NOW + 1_000 + index * 60_000, '/ai old')),
      rawMessage('om_fresh', end - 60_000, '/ai two'),
    ];
    const get = async (path: string) => {
      const url = new URL(path);
      if (url.pathname.endsWith('/chats')) return ok([directChat]);
      const from = Number(url.searchParams.get('start_time')) * 1_000;
      const offset = Number(url.searchParams.get('page_token') ?? 0);
      const found = rows.filter(row => Number(row.create_time) >= from);
      return { status: 200, json: { code: 0, data: {
        items: found.slice(offset, offset + 50), has_more: offset + 50 < found.length, page_token: String(offset + 50),
      } } };
    };
    const delivered: string[] = [];
    const deliver = async (message: ImUserBridgeInboundMessage) => { delivered.push(message.openMessageId!); };
    await round(store, get, deliver, { now: () => end });
    await round(store, get, deliver, { now: () => end });
    expect(delivered).toEqual([...(recalled ? [] : ['om_claimed']), 'om_fresh']);
    expect(store.cursor(...ids, 'oc_direct')!.pendingMessageIds.size).toBe(0);
  });

  it('retries only unsettled work, fences evicted ids and enforces LRU, expiry and epoch boundaries', async () => {
    const store = setup(1);
    const get = async (path: string) => {
      const url = new URL(path);
      if (url.pathname.endsWith('/chats')) return ok([directChat]);
      return url.searchParams.get('container_id') === 'omt_0' ? ok([child(0), {
        ...child(0), message_id: 'om_admitted', thread_message_position: '1',
      }]) : ok([]);
    };
    const deliver = vi.fn().mockRejectedValueOnce(new Error('before admission')).mockResolvedValue(undefined);
    const patch = { hasPersistedAdmission: (_chat: string, id: string) => id === 'om_admitted' };
    await round(store, get, deliver, patch);
    const threads = () => store.trackedThreads(...ids).map(row => row.thread);
    expect(threads()[0].pending).toBe('om_child_0');
    await round(store, get, deliver, patch);
    expect(threads()[0].pending).toBeUndefined();
    expect(deliver).toHaveBeenCalledTimes(2);
    for (let i = 1; i <= 65; i++) {
      store.trackThread(...ids, 0, seed(i, NOW + i + 1), NOW);
      if (i === 50) store.trackThread(...ids, 0, seed(1, NOW + 100), NOW);
    }
    expect(threads()).toHaveLength(64);
    expect(threads().map(t => t.threadId)).toContain('omt_1');
    expect(threads().map(t => t.threadId)).not.toContain('omt_0');
    store.trackThread(...ids, 0, seed(0, NOW + 200), NOW);
    for (let i = 0; i < 64 && !threads().find(t => t.threadId === 'omt_0')?.settled.length; i++) await round(store, get, deliver, patch);
    expect(threads().find(t => t.threadId === 'omt_0')!.settled).toContain('om_child_0');
    expect(deliver).toHaveBeenCalledTimes(2);
    const later = NOW + 8 * 86_400_000;
    store.ensureOwner(...ids, 0, later);
    expect(threads()).toEqual([]);
    store.ensureOwner(...ids, 1, later);
    store.trackThread(...ids, 0, seed(1, later), later);
    expect(threads()).toEqual([]);
  });

  it('never rebinds a pending root to a sibling thread or admits a forged child from chat history', async () => {
    const store = setup();
    store.trackThread(...ids, 0, { ...seed(1), threadId: undefined }, NOW);
    store.trackThread(...ids, 0, seed(0), NOW);
    const deliver = vi.fn();
    await round(store, async path => {
      const url = new URL(path);
      if (url.pathname.endsWith('/chats')) return ok([directChat]);
      if (url.pathname.endsWith('/messages/om_r1')) return ok([{ ...rawMessage('om_r1', NOW + 1, '/ai root'), thread_id: 'omt_0' }]);
      if (url.searchParams.get('container_id_type') === 'chat') return ok([child(2)]);
      return ok([{ ...child(1), thread_id: 'omt_0' }]);
    }, deliver);
    expect(deliver).not.toHaveBeenCalled();
    expect(store.trackedThreads(...ids).map(t => t.thread.threadId)).toEqual(['omt_0']);
  });
});

describe('native DM intake that keeps going', () => {
  const MINUTE = 60_000;
  const otherChat = { ...directChat, chat_id: 'oc_other', p2p_target_id: 'ou_colleague' };
  const ok = (items: unknown[]) => ({ status: 200, json: { code: 0, data: { items, has_more: false } } });
  const question = (id: string, chatId = 'oc_direct', createdAtMs = NOW + 1) => ({ ...rawMessage(id, createdAtMs, '/ai hi'), chat_id: chatId });

  /** A poller whose waits advance a shared clock instead of taking real time. */
  function watched(
    get: (url: URL, now: number) => { status: number; json: unknown },
    deliver: (message: ImUserBridgeInboundMessage, now: number) => Promise<void>,
    patch: Record<string, unknown> = {},
    store = new PersonalSubstituteNativeP2pStore(directory()),
  ) {
    const clock = { now: NOW };
    const reports: string[] = [];
    const okAt: number[] = [];
    const states: string[] = [];
    const unanswered: string[] = [];
    const poller = new PersonalSubstituteNativeP2pPoller(optionsFor(
      store, async url => get(new URL(url), clock.now), async message => deliver(message, clock.now),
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
          if (label === 'ok') okAt.push(clock.now - NOW);
          if (label !== 'working' && states.at(-1) !== label) states.push(label);
        },
        onUnanswered: (entry: { messageId: string }) => { unanswered.push(entry.messageId); },
        ...patch,
      },
    ));
    return { clock, reports, okAt, states, unanswered, poller };
  }

  it('reads again after the credential could not be renewed for a while', async () => {
    const delivered: string[] = [];
    let renewals = 0;
    const run = watched((url, now) => url.pathname.endsWith('/chats') ? ok([directChat])
      : ok(now - NOW > MINUTE ? [question('om_question', 'oc_direct', NOW + MINUTE)] : []),
      async message => { delivered.push(message.openMessageId!); }, {
        resolveToken: async () => ++renewals <= 3 ? undefined
          : { accessToken: 'fixture-user-token', scopes: [...PRIVATE_BOT_P2P_SUBSTITUTE_OAUTH_SCOPES] },
      });
    run.poller.start();
    try {
      await eventually(() => expect(delivered).toEqual(['om_question']));
      expect(run.states.slice(0, 2)).toEqual(['credential', 'ok']);
    } finally { await run.poller.stop(); }
  });

  it('recovers by itself after Lark refused the credential for a while', async () => {
    const delivered: string[] = [];
    const run = watched((url, now) => {
      if (!url.pathname.endsWith('/chats')) return ok([question('om_question')]);
      return now - NOW < 20 * MINUTE ? { status: 401, json: { code: 99991677 } } : ok([directChat]);
    }, async message => { delivered.push(message.openMessageId!); });
    run.poller.start();
    try {
      await eventually(() => expect(delivered).toEqual(['om_question']));
      expect(run.states.slice(0, 2)).toEqual(['credential', 'ok']);
    } finally { await run.poller.stop(); }
  });

  it.each([{ status: 200, code: 403 }, { status: 403, code: 230027 }])(
    'keeps answering other DMs when one refuses reading with HTTP $status and code $code', async ({ status, code }) => {
      const delivered: string[] = [];
      const run = watched((url, now) => {
        if (url.pathname.endsWith('/chats')) return ok([otherChat, directChat, { ...otherChat, chat_id: 'oc_another' }]);
        if (url.searchParams.get('container_id') !== 'oc_direct') return { status, json: { code } };
        return ok([question('om_first'), ...(now - NOW > MINUTE ? [question('om_later', 'oc_direct', NOW + MINUTE)] : [])]);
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
      return lists % 3 === 0 ? { status: 401, json: { code: 99991677 } } : ok([directChat]);
    }, async () => {});
    run.poller.start();
    try {
      await eventually(() => expect(run.clock.now - NOW).toBeGreaterThan(60 * MINUTE));
      // The pauses after a refusal would otherwise add up to five minutes each.
      expect(lists).toBeGreaterThan(100);
    } finally { await run.poller.stop(); }
  });

  it('still answers a question whose quoted message may not be read', async () => {
    const delivered: string[] = [];
    const run = watched(url => {
      if (url.pathname.endsWith('/chats')) return ok([directChat]);
      if (url.pathname.endsWith('/messages')) {
        return ok([{ ...question('om_first'), parent_id: 'om_hidden', root_id: 'om_hidden' }, question('om_second', 'oc_direct', NOW + 2)]);
      }
      return { status: 200, json: { code: 230027 } };
    }, async message => { delivered.push(message.openMessageId!); });
    run.poller.start();
    try {
      await eventually(() => expect(delivered).toEqual(['om_first', 'om_second']));
      expect(run.states).not.toContain('credential');
    } finally { await run.poller.stop(); }
  });

  it('skips a question that can never be handled, tells the owner, and answers the next one', async () => {
    const delivered: Array<{ id: string; at: number }> = [];
    const run = watched(url => url.pathname.endsWith('/chats') ? ok([directChat])
      : ok([question('om_bad'), question('om_next', 'oc_direct', NOW + 2)]), async (message, now) => {
      if (message.openMessageId === 'om_bad') throw new Error('fixture_cannot_handle');
      delivered.push({ id: message.openMessageId!, at: now - NOW });
    });
    run.poller.start();
    try {
      await eventually(() => expect(delivered).toHaveLength(1));
      expect(delivered[0].id).toBe('om_next');
      expect(delivered[0].at).toBeGreaterThanOrEqual(5 * MINUTE);
      expect(delivered[0].at).toBeLessThan(10 * MINUTE);
      expect(run.unanswered).toEqual(['om_bad']);
      expect(run.states).toEqual(['ok']);
    } finally { await run.poller.stop(); }
  });

  it('does not let one delivery that never returns stop the other DMs', async () => {
    const delivered: string[] = [];
    const run = watched(url => url.pathname.endsWith('/chats') ? ok([otherChat, directChat])
      : url.searchParams.get('container_id') === 'oc_other' ? ok([question('om_hanging', 'oc_other')]) : ok([question('om_question')]),
    async message => {
      if (message.openMessageId === 'om_hanging') return new Promise<void>(() => {});
      delivered.push(message.openMessageId!);
    }, { deliveryTimeoutMs: 5 });
    run.poller.start();
    try { await eventually(() => expect(delivered).toEqual(['om_question'])); } finally { await run.poller.stop(); }
  });

  it('shows that it is still at it with every handled message, even within one long round', async () => {
    const run = watched(url => url.pathname.endsWith('/chats') ? ok([directChat])
      : ok([1, 2, 3].map(index => question(`om_${index}`, 'oc_direct', NOW + index))), async () => {});
    run.poller.start();
    try {
      await eventually(() => expect(run.reports).toContain('ok'));
      expect(run.reports.slice(0, run.reports.indexOf('ok'))).toEqual(['working', 'working', 'working', 'working']);
    } finally { await run.poller.stop(); }
  });

  it('asks less and less often when the chats are listed but reading them is not authorized', async () => {
    const reads: number[] = [];
    const run = watched((url, now) => {
      if (url.pathname.endsWith('/chats')) return ok([directChat]);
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

  it('reports that every DM refuses to be read', async () => {
    const run = watched(url => url.pathname.endsWith('/chats')
      ? ok([otherChat, directChat]) : { status: 403, json: { code: 230027 } }, async () => {});
    run.poller.start();
    try { await eventually(() => expect(run.states).toEqual(['credential'])); } finally { await run.poller.stop(); }
  });

  it.each([1, 3])('keeps answering DMs and topics while reading %i other DM(s) always fails', async count => {
    const broken = Array.from({ length: count }, (_, index) => ({ ...otherChat, chat_id: `oc_broken_${index}` }));
    const delivered: Array<{ id: string; at: number }> = [];
    const root = { ...rawMessage('om_root', NOW + 1, 'hello'), thread_id: 'omt_topic', thread_message_position: '-1' };
    const reply = {
      ...question('om_reply', 'oc_direct', NOW + 20 * MINUTE),
      thread_id: 'omt_topic', root_id: 'om_root', parent_id: 'om_root', thread_message_position: '0',
    };
    const run = watched((url, now) => {
      if (url.pathname.endsWith('/chats')) return ok([...broken, directChat]);
      const container = url.searchParams.get('container_id')!;
      if (container.startsWith('oc_broken')) throw new Error('response too large');
      const visible = (rows: Array<{ create_time: string }>) => ok(rows.filter(row => Number(row.create_time) <= now));
      return container === 'omt_topic' ? visible([reply]) : visible([root, question('om_question', 'oc_direct', NOW + 20 * MINUTE)]);
    }, async (message, now) => {
      if (message.openMessageId !== 'om_root') delivered.push({ id: message.openMessageId!, at: now - NOW });
    });
    run.poller.start();
    try {
      await eventually(() => expect(delivered.map(entry => entry.id).sort()).toEqual(['om_question', 'om_reply']));
      for (const { at } of delivered) expect(at).toBeLessThan(23 * MINUTE);
      await eventually(() => expect(run.clock.now - NOW).toBeGreaterThan(60 * MINUTE));
      // Never long enough without a good report to tell the owner about an outage.
      for (const [index, at] of run.okAt.entries()) expect(at - (run.okAt[index - 1] ?? 0)).toBeLessThan(4 * MINUTE);
    } finally { await run.poller.stop(); }
  });

  it('does not report an outage when a round breaks off after other DMs were read', async () => {
    const broken = ['oc_broken_0', 'oc_broken_1'].map(chat_id => ({ ...otherChat, chat_id }));
    const run = watched(url => {
      if (url.pathname.endsWith('/chats')) return ok([directChat, ...broken]);
      if (url.searchParams.get('container_id') !== 'oc_direct') throw new Error('response too large');
      return ok([]);
    }, async () => {});
    run.poller.start();
    try {
      await eventually(() => expect(run.states.length).toBeGreaterThan(0));
      expect(run.states[0]).toBe('ok');
    } finally { await run.poller.stop(); }
  });

  it('does not give up on a question because the poller was stopped', async () => {
    let fail: (() => void) | undefined;
    const settled: string[] = [];
    const run = watched(url => url.pathname.endsWith('/chats') ? ok([directChat]) : ok([question('om_question')]),
      async (_message, now) => {
        if (now - NOW < 5 * MINUTE) throw new Error('fixture_busy');
        return new Promise<void>((_resolve, reject) => { fail = () => reject(new Error('fixture_cut_off')); });
      }, {
        // Few attempts, so that the one that is interrupted comes after the limit.
        minIntervalMs: MINUTE, maxIntervalMs: MINUTE, maxErrorBackoffMs: 10 * MINUTE, random: () => 1,
        recordPersistedSettlement: (_chat: string, message: string) => { settled.push(message); },
      });
    run.poller.start();
    await eventually(() => expect(fail).toBeDefined());
    const stopped = run.poller.stop();
    fail!();
    await stopped;
    expect(run.unanswered).toEqual([]);
    expect(settled).toEqual([]);
  });
});

describe('native DM topics on older messages', () => {
  const MINUTE = 60_000;
  const ids = ['cli_native', 'ou_owner'] as const;
  const ok = (items: unknown[]) => ({ status: 200, json: { code: 0, data: { items, has_more: false } } });
  type Row = ReturnType<typeof rawMessage> & Record<string, unknown>;

  /** A small Lark: chats list their roots, topics list their replies, and the
   * chat order follows the latest activity of either kind. */
  function lark(chatIds: readonly string[], metadata: Record<string, unknown> = {}) {
    const clock = { now: NOW };
    const chats = new Map(chatIds.map(id => [id, { rows: [] as Row[], activeAtMs: 0 }]));
    const topics = new Map<string, Row[]>();
    const denied = new Set<string>();
    const throttled = new Set<string>();
    /** Questions a session took on. */
    const admitted = new Set<string>();
    const broken = new Set<string>();
    const missingDetail = new Set<string>();
    /** How long a topic takes to load, and what happens meanwhile. */
    const slow: { topicMs: number; meanwhile?: () => void } = { topicMs: 0 };
    const read = new Set<string>();
    const requests: string[] = [];
    const delivered: ImUserBridgeInboundMessage[] = [];
    const deliveredAt = new Map<string, number>();
    // No two messages share a second, or reading the newest would also list the one before.
    const touch = (chatId: string) => { chats.get(chatId)!.activeAtMs = clock.now; clock.now += 1_000; };
    const say = (chatId: string, id: string, text: string) => {
      chats.get(chatId)!.rows.push({ ...rawMessage(id, clock.now, text), chat_id: chatId });
      touch(chatId);
    };
    const reply = (chatId: string, rootId: string, id: string, text: string, parentId = rootId) => {
      const root = chats.get(chatId)!.rows.find(row => row.message_id === rootId)!;
      const threadId = `omt_${rootId}`;
      Object.assign(root, { thread_id: threadId, thread_message_position: '-1' });
      const replies = topics.get(threadId) ?? [];
      topics.set(threadId, [...replies, {
        ...rawMessage(id, clock.now, text), chat_id: chatId, thread_id: threadId, root_id: rootId, parent_id: parentId,
        thread_message_position: String(replies.length),
      }]);
      touch(chatId);
    };
    const get = async (path: string) => {
      const url = new URL(path);
      if (url.pathname.endsWith('/chats')) {
        requests.push('chats');
        return ok([...chats].sort(([, a], [, b]) => b.activeAtMs - a.activeAtMs)
          .map(([chat_id]) => ({ ...directChat, chat_id, p2p_target_id: `ou_peer_${chat_id}`, ...metadata })));
      }
      const id = url.searchParams.get('container_id');
      if (!id) {
        const messageId = url.pathname.split('/').at(-1)!;
        requests.push(messageId);
        if (missingDetail.has(messageId)) return { status: 404, json: { code: 230002, msg: 'missing', data: {} } };
        return ok([...chats.values()].flatMap(chat => chat.rows).filter(row => row.message_id === messageId));
      }
      const newestFirst = url.searchParams.get('sort_type') === 'ByCreateTimeDesc';
      const request = newestFirst && id.startsWith('oc_') ? `newest:${id}` : id;
      read.add(id);
      requests.push(request);
      if (denied.has(id) || denied.has(request)) return { status: 403, json: { code: 230027 } };
      if (throttled.has(request)) return { status: 429, json: { code: 99991400 } };
      if (broken.has(request)) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
      if (id.startsWith('omt_')) {
        slow.meanwhile?.();
        clock.now += slow.topicMs;
      }
      const since = Number(url.searchParams.get('start_time') ?? 0) * 1_000;
      const rows = url.searchParams.get('container_id_type') === 'thread' ? topics.get(id) ?? []
        : chats.get(id)!.rows.filter(row => Number(row.create_time) >= since);
      return ok(newestFirst ? rows.toReversed().slice(0, 50) : rows.slice(0, 50));
    };
    const store = new PersonalSubstituteNativeP2pStore(directory());
    const poller = (mode: Record<string, unknown> | (() => Record<string, unknown>) = {}) => new PersonalSubstituteNativeP2pPoller(optionsFor(store, get, async message => {
      delivered.push(message);
      deliveredAt.set(message.openMessageId!, clock.now);
      // A completed real delivery has durably admitted the exact triggered turn.
      if (/^\/ai\s/u.test(message.text.trimStart())) admitted.add(message.openMessageId!);
    }, {
      readMode: () => nativeMode(typeof mode === 'function' ? mode() : mode),
      minIntervalMs: 1_000, maxIntervalMs: 15_000, now: () => clock.now,
      hasPersistedAdmission: (_chatId: string, messageId: string) => admitted.has(messageId),
      sleep: async (ms: number) => {
        clock.now += ms;
        await new Promise(resolve => setTimeout(resolve, 0));
        return true;
      },
    }));
    const pass = async (running: PersonalSubstituteNativeP2pPoller, ms: number) => {
      const until = clock.now + ms;
      running.start();
      try { await eventually(() => expect(clock.now).toBeGreaterThan(until)); } finally { await running.stop(); }
    };
    const answered = () => delivered.map(message => message.openMessageId).filter(id => id!.startsWith('om_ask'));
    /** Requests of each polling round, which starts by listing the chats. */
    const rounds = () => requests.reduce<string[][]>((all, request) => {
      if (request === 'chats') all.push([]);
      else all.at(-1)?.push(request);
      return all;
    }, []);
    return {
      clock, denied, throttled, broken, missingDetail, admitted, slow, read, requests, rounds, delivered, deliveredAt, store, poller, pass, say, reply, answered,
    };
  }

  /** One chat with that many topics on messages the chat read is long past. */
  async function oldTopics(count: number) {
    const world = lark(['oc_direct', 'oc_other']);
    const poller = world.poller();
    await world.pass(poller, MINUTE);
    for (let index = 0; index < count; index += 1) {
      world.say('oc_direct', `om_${index}`, 'old');
      world.reply('oc_direct', `om_${index}`, `om_talk_${index}`, 'just talking');
    }
    world.clock.now += 45 * MINUTE;
    world.say('oc_direct', 'om_newer', 'newer');
    return { world, poller };
  }

  it('answers a question in a topic opened under an older message, once', async () => {
    const world = lark(['oc_direct']);
    const poller = world.poller();
    await world.pass(poller, MINUTE);
    world.say('oc_direct', 'om_root', 'old');
    await world.pass(poller, MINUTE);
    world.say('oc_direct', 'om_newer', 'newer');
    await world.pass(poller, 5 * MINUTE);
    world.reply('oc_direct', 'om_root', 'om_ask', '/ai question');
    await world.pass(poller, 5 * MINUTE);
    expect(world.answered()).toEqual(['om_ask']);
    expect(world.delivered.at(-1)).toMatchObject({ rootMessageId: 'om_root', threadId: 'omt_om_root' });
    world.reply('oc_direct', 'om_root', 'om_ask_again', '/ai follow up');
    await world.pass(poller, 20 * MINUTE);
    expect(world.answered()).toEqual(['om_ask', 'om_ask_again']);
  });

  it('finds it after a restart too, unless it is too old by then', async () => {
    const world = lark(['oc_direct']);
    await world.pass(world.poller(), MINUTE);
    world.say('oc_direct', 'om_root', 'old');
    world.say('oc_direct', 'om_other_root', 'old');
    await world.pass(world.poller(), MINUTE);
    world.say('oc_direct', 'om_newer', 'newer');
    await world.pass(world.poller(), MINUTE);
    world.reply('oc_direct', 'om_other_root', 'om_ask_expired', '/ai question');
    world.clock.now += 40 * MINUTE;
    world.reply('oc_direct', 'om_root', 'om_ask', '/ai question');
    world.clock.now += 10 * MINUTE;
    await world.pass(world.poller(), 15 * MINUTE);
    expect(world.answered()).toEqual(['om_ask']);
  });

  it('finds it under a message that arrived while nothing was being read for hours', async () => {
    const world = lark(['oc_direct']);
    await world.pass(world.poller(), MINUTE);
    world.say('oc_direct', 'om_root', 'sent overnight');
    world.clock.now += 8 * 60 * MINUTE;
    const poller = world.poller();
    await world.pass(poller, MINUTE);
    world.reply('oc_direct', 'om_root', 'om_ask', '/ai question');
    await world.pass(poller, 5 * MINUTE);
    expect(world.answered()).toEqual(['om_ask']);
  });

  it('passes the message the topic hangs under along with the first question only', async () => {
    const world = lark(['oc_direct']);
    const poller = world.poller();
    await world.pass(poller, MINUTE);
    world.say('oc_direct', 'om_root', 'orders are failing');
    await world.pass(poller, MINUTE);
    world.say('oc_direct', 'om_newer', 'newer');
    await world.pass(poller, MINUTE);
    world.reply('oc_direct', 'om_root', 'om_chatter', 'let me ask');
    world.reply('oc_direct', 'om_root', 'om_ask', '/ai why');
    await world.pass(poller, 5 * MINUTE);
    world.admitted.add('om_ask');
    world.reply('oc_direct', 'om_root', 'om_ask_again', '/ai and now');
    await world.pass(poller, 5 * MINUTE);
    expect(world.answered()).toEqual(['om_ask', 'om_ask_again']);
    const [first, second] = world.delivered.filter(message => message.openMessageId!.startsWith('om_ask'));
    expect(first).toMatchObject({
      nativeQuotedMessageId: 'om_root', quotedMessage: { messageId: 'om_root', text: 'orders are failing' },
    });
    expect(second!.quotedMessage).toBeUndefined();
    const at = { messageId: 'om_ask', rootId: first!.rootMessageId, parentId: first!.parentMessageId };
    expect(buildNativeP2pQuoteHint(at, 'thread', 'om_root', 'oc_direct', first!.quotedMessage, first!.nativeQuotedMessageId))
      .toContain('orders are failing');
  });

  it('ends the round when Lark throttles, instead of trying the next chat', async () => {
    const world = lark(['oc_direct', 'oc_other']);
    world.throttled.add('newest:oc_direct');
    world.throttled.add('newest:oc_other');
    await world.pass(world.poller(), 10 * MINUTE);
    const looked = world.rounds().map(round => round.filter(request => request.startsWith('newest:')).length);
    expect(Math.max(...looked)).toBe(1);
  });

  it('spreads many old topics over several rounds and reads none of them twice in one', async () => {
    const { world, poller } = await oldTopics(30);
    world.reply('oc_direct', 'om_29', 'om_ask', '/ai question');
    world.requests.length = 0;
    await world.pass(poller, 5 * MINUTE);
    const topics = world.rounds().map(round => round.filter(request => request.startsWith('omt_')));
    expect(new Set(topics.flat()).size).toBe(30);
    expect(Math.max(...topics.map(round => round.length))).toBeLessThan(15);
    for (const round of topics) expect(round).toEqual([...new Set(round)]);
  });

  it('does not hold up ordinary questions while old topics load slowly', async () => {
    const { world, poller } = await oldTopics(30);
    let askedAt = 0;
    world.slow.topicMs = 20_000;
    world.slow.meanwhile = () => {
      if (askedAt) return;
      askedAt = world.clock.now;
      world.say('oc_direct', 'om_ask', '/ai question');
    };
    await world.pass(poller, 10 * MINUTE);
    expect(world.deliveredAt.get('om_ask')! - askedAt).toBeLessThan(MINUTE);
  });

  it('does not repeat a failed search within the round', async () => {
    const world = lark(['oc_direct', 'oc_other']);
    world.broken.add('newest:oc_direct');
    await world.pass(world.poller(), 10 * MINUTE);
    const tries = world.rounds().map(round => round.filter(request => request === 'newest:oc_direct').length);
    expect(Math.max(...tries)).toBe(1);
  });

  it('searches without pauses while it does not know why a chat became active', async () => {
    const { world, poller } = await oldTopics(40);
    await world.pass(poller, 20 * MINUTE);
    world.say('oc_other', 'om_elsewhere', 'elsewhere');
    await world.pass(poller, 5 * MINUTE);
    world.reply('oc_direct', 'om_2', 'om_ask', '/ai question');
    const askedAt = world.clock.now;
    await world.pass(poller, 5 * MINUTE);
    expect(world.deliveredAt.get('om_ask')! - askedAt).toBeLessThan(15_000);
  });

  it('keeps looking in other chats and topics when one of them cannot be read', async () => {
    const world = lark(['oc_denied', 'oc_direct']);
    const poller = world.poller();
    await world.pass(poller, MINUTE);
    for (const chatId of ['oc_denied', 'oc_direct']) {
      for (const name of ['a', 'b', 'newer']) world.say(chatId, `om_${chatId}_${name}`, name);
    }
    await world.pass(poller, MINUTE);
    world.denied.add('oc_denied');
    // The newer of the two roots is looked at first.
    world.denied.add('omt_om_oc_direct_b');
    world.reply('oc_direct', 'om_oc_direct_b', 'om_ask_denied', '/ai question');
    world.reply('oc_direct', 'om_oc_direct_a', 'om_ask', '/ai question');
    await world.pass(poller, 5 * MINUTE);
    expect(world.answered()).toEqual(['om_ask']);
    world.denied.clear();
    await world.pass(poller, 15 * MINUTE);
    expect(world.answered()).toEqual(['om_ask', 'om_ask_denied']);
  });

  it('does not insist on a chat whose history cannot be listed', async () => {
    const world = lark(['oc_direct']);
    const poller = world.poller();
    await world.pass(poller, MINUTE);
    world.say('oc_direct', 'om_root', 'old');
    await world.pass(poller, MINUTE);
    world.say('oc_direct', 'om_newer', 'newer');
    world.denied.add('newest:oc_direct');
    world.requests.length = 0;
    await world.pass(poller, 15 * MINUTE);
    const refused = world.requests.filter(id => id === 'newest:oc_direct').length;
    expect(refused).toBeGreaterThan(1);
    expect(refused).toBeLessThan(40);
    world.denied.clear();
    world.reply('oc_direct', 'om_root', 'om_ask', '/ai question');
    await world.pass(poller, 15 * MINUTE);
    expect(world.answered()).toEqual(['om_ask']);
  });

  it('leaves replies from before the feature was enabled alone', async () => {
    const world = lark(['oc_direct']);
    world.say('oc_direct', 'om_root', 'old');
    world.reply('oc_direct', 'om_root', 'om_ask_before', '/ai question');
    world.clock.now += 5 * MINUTE;
    await world.pass(world.poller(), 15 * MINUTE);
    expect(world.read).toContain('omt_om_root');
    expect(world.answered()).toEqual([]);
    expect(world.store.trackedThreads(...ids)).toEqual([]);
  });

  it('never looks into topics of an external chat', async () => {
    const world = lark(['oc_direct'], { external: true });
    const poller = world.poller();
    await world.pass(poller, MINUTE);
    world.say('oc_direct', 'om_root', 'old');
    world.say('oc_direct', 'om_newer', 'newer');
    await world.pass(poller, MINUTE);
    world.reply('oc_direct', 'om_root', 'om_ask', '/ai question');
    await world.pass(poller, 15 * MINUTE);
    expect(world.answered()).toEqual([]);
    expect(world.read).toEqual(new Set(['oc_direct']));
  });

  it('does not keep coming back to a topic whose replies were all handled', async () => {
    const world = lark(['oc_direct']);
    const poller = world.poller();
    await world.pass(poller, MINUTE);
    world.say('oc_direct', 'om_root', 'old');
    await world.pass(poller, MINUTE);
    world.say('oc_direct', 'om_newer', 'newer');
    await world.pass(poller, MINUTE);
    world.reply('oc_direct', 'om_root', 'om_handled', '/ai question');
    recordNativeP2pSettlement(ids[0], 'oc_direct', 'om_handled', dirname(world.store.filename));
    await world.pass(poller, 15 * MINUTE);
    expect(world.read).toContain('omt_om_root');
    expect(world.store.trackedThreads(...ids)).toEqual([]);
  });

  it('does not let quiet old topics push out the ones in use', async () => {
    const world = lark(['oc_direct', 'oc_other']);
    const poller = world.poller();
    await world.pass(poller, MINUTE);
    for (const chatId of ['oc_direct', 'oc_other']) {
      for (let index = 0; index < 45; index += 1) {
        world.say(chatId, `om_${chatId}_${index}`, 'old');
        world.reply(chatId, `om_${chatId}_${index}`, `om_talk_${chatId}_${index}`, 'just talking');
      }
    }
    // All of that is history by the time it is read.
    world.clock.now += 45 * MINUTE;
    world.say('oc_direct', 'om_newer', 'newer');
    world.reply('oc_direct', 'om_oc_direct_3', 'om_ask', '/ai question');
    await world.pass(poller, 20 * MINUTE);
    expect(world.answered()).toEqual(['om_ask']);
    expect(world.store.trackedThreads(...ids).map(({ thread }) => thread.rootMessageId)).toContain('om_oc_direct_3');
    expect(world.store.trackedThreads(...ids).length).toBeLessThan(10);
  });

  it('does not let newly found topics push out tracked ones whose replies nobody could read yet', async () => {
    const world = lark(['oc_direct', 'oc_other']);
    const poller = world.poller();
    await world.pass(poller, MINUTE);
    for (let index = 0; index < 64; index += 1) world.say('oc_direct', `om_${index}`, 'old');
    for (let index = 0; index < 20; index += 1) world.say('oc_other', `om_other_${index}`, 'old');
    world.clock.now += 45 * MINUTE;
    world.say('oc_other', 'om_newer', 'newer');
    await world.pass(poller, MINUTE);
    const tracked = Array.from({ length: 64 }, (_, index) => `om_ask_${index}`);
    for (let index = 0; index < 64; index += 1) {
      world.reply('oc_direct', `om_${index}`, tracked[index]!, '/ai question');
      world.denied.add(`omt_om_${index}`);
      world.store.trackThread(...ids, 0, {
        chatId: 'oc_direct', rootMessageId: `om_${index}`, threadId: `omt_om_${index}`, lastActivityMs: world.clock.now,
      }, world.clock.now);
    }
    const found = Array.from({ length: 20 }, (_, index) => `om_ask_other_${index}`);
    for (let index = 0; index < 20; index += 1) world.reply('oc_other', `om_other_${index}`, found[index]!, '/ai question');
    await world.pass(poller, 3 * MINUTE);
    expect(world.answered()).toEqual([]);
    // Nothing can find the tracked topics again once their messages left the newest page.
    for (let index = 0; index < 50; index += 1) world.say('oc_direct', `om_later_${index}`, 'later');
    world.denied.clear();
    await world.pass(poller, 10 * MINUTE);
    expect(world.answered().toSorted()).toEqual([...tracked, ...found].toSorted());
  });

  it('answers a new question that already has a topic while no tracked topic can be read', async () => {
    const world = lark(['oc_direct', 'oc_other']);
    const poller = world.poller();
    await world.pass(poller, MINUTE);
    for (let index = 0; index < 64; index += 1) {
      world.denied.add(`omt_gone_${index}`);
      world.store.trackThread(...ids, 0, {
        chatId: 'oc_direct', rootMessageId: `om_gone_${index}`, threadId: `omt_gone_${index}`, lastActivityMs: world.clock.now,
      }, world.clock.now);
    }
    world.say('oc_other', 'om_ask_root', '/ai question');
    world.reply('oc_other', 'om_ask_root', 'om_aside', 'somebody adds a remark');
    await world.pass(poller, 5 * MINUTE);
    expect(world.answered()).toEqual(['om_ask_root']);
  });

  it('makes room for new topics once unread ones are too old to answer', async () => {
    const world = lark(['oc_direct', 'oc_other']);
    const poller = world.poller();
    await world.pass(poller, MINUTE);
    world.say('oc_other', 'om_root', 'old');
    for (let index = 0; index < 64; index += 1) {
      world.denied.add(`omt_gone_${index}`);
      world.store.trackThread(...ids, 0, {
        chatId: 'oc_direct', rootMessageId: `om_gone_${index}`, threadId: `omt_gone_${index}`, lastActivityMs: world.clock.now,
      }, world.clock.now);
    }
    world.clock.now += 45 * MINUTE;
    world.say('oc_other', 'om_newer', 'newer');
    await world.pass(poller, MINUTE);
    world.reply('oc_other', 'om_root', 'om_ask', '/ai question');
    await world.pass(poller, 5 * MINUTE);
    expect(world.answered()).toEqual(['om_ask']);
  });

  it('answers a reply to a particular message of the topic and passes that message along', async () => {
    const world = lark(['oc_direct']);
    const poller = world.poller();
    await world.pass(poller, MINUTE);
    world.say('oc_direct', 'om_root', 'root');
    world.reply('oc_direct', 'om_root', 'om_detail', 'the detail in question');
    await world.pass(poller, MINUTE);
    world.reply('oc_direct', 'om_root', 'om_ask', '/ai what about this', 'om_detail');
    await world.pass(poller, MINUTE);
    expect(world.answered()).toEqual(['om_ask']);
    expect(world.delivered.at(-1)).toMatchObject({
      rootMessageId: 'om_root', parentMessageId: 'om_detail', threadId: 'omt_om_root',
      quotedMessage: { messageId: 'om_detail' },
    });
  });

  it('still supplies root context when its ordinary DM admission belonged to another session anchor', async () => {
    const world = lark(['oc_direct']);
    const poller = world.poller();
    await world.pass(poller, MINUTE);
    world.say('oc_direct', 'om_root', '/ai original question');
    await world.pass(poller, MINUTE);
    const config = nativeMode().personalSubstitute!;
    expect(planPersonalReplyForAdmission(config, {
      chatId: 'oc_direct', messageId: 'om_root', chatType: 'p2p', chatMode: 'direct',
    }, { nativeP2p: true })).toMatchObject({ scope: 'chat', anchor: 'oc_direct' });
    expect(planPersonalReplyForAdmission(config, {
      chatId: 'oc_direct', messageId: 'om_ask', chatType: 'p2p', chatMode: 'direct',
      rootMessageId: 'om_root', parentMessageId: 'om_root', threadId: 'omt_om_root',
    }, { nativeP2p: true })).toMatchObject({ scope: 'thread', anchor: 'om_root' });
    // The old top-level turn was admitted in the chat-scoped Session, not this new topic.
    world.admitted.add('om_root');
    world.say('oc_direct', 'om_newer', 'newer');
    await world.pass(poller, MINUTE);
    world.reply('oc_direct', 'om_root', 'om_ask', '/ai what happened next');
    await world.pass(poller, 5 * MINUTE);
    expect(world.delivered.find(message => message.openMessageId === 'om_ask')).toMatchObject({
      nativeQuotedMessageId: 'om_root',
      quotedMessage: { messageId: 'om_root', text: '/ai original question' },
    });
  });

  it('reattaches root once after an in-place policy change, then reuses it in the new generation', async () => {
    const world = lark(['oc_direct']);
    let mode: Record<string, unknown> = {};
    const poller = world.poller(() => mode);
    await world.pass(poller, MINUTE);
    world.say('oc_direct', 'om_root', 'root context');
    await world.pass(poller, MINUTE);
    world.reply('oc_direct', 'om_root', 'om_ask', '/ai first');
    await world.pass(poller, 5 * MINUTE);
    expect(world.delivered.find(message => message.openMessageId === 'om_ask')?.quotedMessage)
      .toMatchObject({ messageId: 'om_root', text: 'root context' });

    mode = { effectiveGuestToolPolicy: 'guarded' };
    world.reply('oc_direct', 'om_root', 'om_ask_guarded', '/ai guarded');
    await world.pass(poller, 5 * MINUTE);
    expect(world.delivered.find(message => message.openMessageId === 'om_ask_guarded')?.quotedMessage)
      .toMatchObject({ messageId: 'om_root', text: 'root context' });

    world.reply('oc_direct', 'om_root', 'om_ask_guarded_again', '/ai guarded again');
    await world.pass(poller, 5 * MINUTE);
    expect(world.delivered.find(message => message.openMessageId === 'om_ask_guarded_again')?.quotedMessage)
      .toBeUndefined();
  });

  it('does not record a successfully read root as delivered for a skipped durable outcome', async () => {
    const world = lark(['oc_direct']);
    const poller = world.poller();
    await world.pass(poller, MINUTE);
    world.say('oc_direct', 'om_root', 'root context');
    await world.pass(poller, MINUTE);
    world.admitted.add('om_ask_preexisting');
    world.reply('oc_direct', 'om_root', 'om_ask_preexisting', '/ai preexisting');
    world.reply('oc_direct', 'om_root', 'om_ask_after_existing', '/ai after existing');
    await world.pass(poller, 5 * MINUTE);
    expect(world.delivered.some(message => message.openMessageId === 'om_ask_preexisting')).toBe(false);
    expect(world.delivered.find(message => message.openMessageId === 'om_ask_after_existing')?.quotedMessage)
      .toMatchObject({ messageId: 'om_root', text: 'root context' });
  });

  it('recovers root context on a same-generation follow-up after a bare-ID detail failure', async () => {
    const world = lark(['oc_direct']);
    const poller = world.poller();
    await world.pass(poller, MINUTE);
    world.say('oc_direct', 'om_root', 'root context');
    await world.pass(poller, MINUTE);
    world.missingDetail.add('om_root');
    world.reply('oc_direct', 'om_root', 'om_ask_after_existing', '/ai after existing');
    await world.pass(poller, 5 * MINUTE);
    const failed = world.delivered.find(message => message.openMessageId === 'om_ask_after_existing');
    expect(failed).toMatchObject({ nativeQuotedMessageId: 'om_root' });
    expect(failed?.quotedMessage).toBeUndefined();

    world.missingDetail.delete('om_root');
    world.reply('oc_direct', 'om_root', 'om_ask_after_failure', '/ai after failure');
    await world.pass(poller, 5 * MINUTE);
    expect(world.delivered.find(message => message.openMessageId === 'om_ask_after_failure')?.quotedMessage)
      .toMatchObject({ messageId: 'om_root', text: 'root context' });

    world.reply('oc_direct', 'om_root', 'om_ask_after_success', '/ai after success');
    await world.pass(poller, 5 * MINUTE);
    expect(world.delivered.find(message => message.openMessageId === 'om_ask_after_success')?.quotedMessage)
      .toBeUndefined();
  });
});
