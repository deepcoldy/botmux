import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Session } from '../src/types.js';
import { SqliteDurableCoordinationStore } from '../src/services/sqlite-durable-coordination.js';
import { createDurableSessionFacade } from '../src/services/durable-session-facade.js';
import { admitDurableLarkSession } from '../src/services/durable-session-primary.js';
import type { DurableLarkMessageClaim } from '../src/services/durable-inbox-shadow.js';
import { collectRecentRecoveryChats } from '../src/services/primary-recovery-chats.js';
import { primaryRecoveryRunTimeoutMs } from '../src/im/lark/event-dispatcher.js';

const APP = 'cli_recovery_scope';
const NOW = Date.parse('2026-11-15T08:00:00.000Z');
const DAY = 86_400_000;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function session(id: string, chatId: string, overrides: Partial<Session> = {}): Session {
  return {
    sessionId: id,
    chatId,
    chatType: 'group',
    rootMessageId: `om_${id}`,
    scope: 'thread',
    title: id,
    status: 'active',
    createdAt: '2026-10-01T00:00:00.000Z',
    larkAppId: APP,
    ...overrides,
  };
}

function message(id: string, chatId: string, app = APP): DurableLarkMessageClaim {
  return {
    eventType: 'lark.im.message.receive_v1',
    eventId: `im.message.receive_v1:${app}:om_${id}`,
    partitionKey: `lark-message-routing:${app}:${chatId}`,
    larkAppId: app,
    messageId: `om_${id}`,
    attempts: 1,
    data: { message: { message_id: `om_${id}` } },
  };
}

async function storeWith(sessions: Session[]) {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-recovery-scope-'));
  dirs.push(dir);
  const store = new SqliteDurableCoordinationStore(join(dir, 'coordination.db'));
  const facade = createDurableSessionFacade({ store, ownerId: 'scope-test' });
  for (const s of sessions) {
    await admitDurableLarkSession({ facade, message: message(s.sessionId, s.chatId, s.larkAppId), session: s });
  }
  await facade.stop();
  return store;
}

describe('collectRecentRecoveryChats', () => {
  it('collects active chats, recently closed chats, and extra configured chats with dedup and chatMode', async () => {
    const store = await storeWith([
      session('active', 'oc_active'),
      session('recent', 'oc_recent', { status: 'closed', closedAt: new Date(NOW - 3 * DAY).toISOString() }),
      session('old', 'oc_old', { status: 'closed', closedAt: new Date(NOW - 30 * DAY).toISOString() }),
      session('dm', 'oc_dm', { chatType: 'p2p' }),
      session('again', 'oc_active', { rootMessageId: 'om_again' }),
    ]);
    const chats = await collectRecentRecoveryChats({
      larkAppId: APP,
      store,
      activeDays: 14,
      now: NOW,
      extraChats: () => [{ chatId: 'oc_scheduled' }, { chatId: 'oc_recent' }, { chatId: 'not-a-chat' }],
    });
    expect(chats).toEqual(expect.arrayContaining([
      { chatId: 'oc_active', chatMode: 'group' },
      { chatId: 'oc_recent', chatMode: 'group' },
      { chatId: 'oc_dm', chatMode: 'p2p' },
      { chatId: 'oc_scheduled', chatMode: 'group' },
    ]));
    expect(chats.map(chat => chat.chatId).sort()).toEqual(['oc_active', 'oc_dm', 'oc_recent', 'oc_scheduled']);
    await store.close();
  });

  it('excludes sessions belonging to other bots', async () => {
    const store = await storeWith([session('other', 'oc_other', { larkAppId: 'cli_other_app' })]);
    expect(await collectRecentRecoveryChats({ larkAppId: APP, store, activeDays: 14, now: NOW })).toEqual([]);
    await store.close();
  });

  it('filters out closed-only and extra chats where botInChat explicitly returns false', async () => {
    const recent = new Date(NOW - 2 * DAY).toISOString();
    const store = await storeWith([
      session('active', 'oc_active'),
      session('gone', 'oc_gone', { status: 'closed', closedAt: recent }),
      session('member', 'oc_member', { status: 'closed', closedAt: recent }),
      session('unsure', 'oc_unsure', { status: 'closed', closedAt: recent }),
      session('dm', 'oc_dm', { chatType: 'p2p', status: 'closed', closedAt: recent }),
    ]);
    const asked: string[] = [];
    const chats = await collectRecentRecoveryChats({
      larkAppId: APP,
      store,
      activeDays: 14,
      now: NOW,
      extraChats: () => [{ chatId: 'oc_left' }, { chatId: 'oc_unknown' }],
      botInChat: async chatId => {
        asked.push(chatId);
        if (chatId === 'oc_gone' || chatId === 'oc_left') return false;
        if (chatId === 'oc_member') return true;
        return undefined;
      },
    });
    expect(chats.map(chat => chat.chatId).sort()).toEqual([
      'oc_active', 'oc_dm', 'oc_member', 'oc_unknown', 'oc_unsure',
    ]);
    expect(asked.sort()).toEqual(['oc_gone', 'oc_left', 'oc_member', 'oc_unknown', 'oc_unsure']);
    await store.close();
  });
});

describe('primaryRecoveryRunTimeoutMs', () => {
  it('scales timeout with chat count while preserving the lower bound for small fleets', () => {
    const small = primaryRecoveryRunTimeoutMs(10);
    expect(primaryRecoveryRunTimeoutMs(0)).toBe(small);
    expect(primaryRecoveryRunTimeoutMs(4_100)).toBeGreaterThan(small);
    expect(primaryRecoveryRunTimeoutMs(8_200)).toBeGreaterThan(primaryRecoveryRunTimeoutMs(4_100));
  });
});
