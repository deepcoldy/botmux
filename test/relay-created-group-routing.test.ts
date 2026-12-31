import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { getBot, loadBotConfigs, registerBot, __testOnly_resetBotRegistry } from '../src/bot-registry.js';
import { handleCommand } from '../src/core/command-handler.js';
import { type DaemonSession, sessionKey } from '../src/core/types.js';
import { setActiveSessionsRegistry, transferSession } from '../src/core/worker-pool.js';
import { decideRouting } from '../src/im/lark/event-dispatcher.js';
import * as sessions from '../src/services/session-store.js';
import { clearChatReplyMode, __testOnly_resetReplyModeIntentMarkers } from '../src/services/chat-reply-mode-store.js';
import { createGroupWithBots } from '../src/services/group-creator.js';
import { fetchDaemonIpc } from '../src/core/daemon-ipc-auth.js';
import { sendMessage } from '../src/im/lark/client.js';
import { withFileLock } from '../src/utils/file-lock.js';
import { readPersistedSessionRows } from './helpers/session-store-disk.js';

const replacement = vi.hoisted(() => ({
  started: () => {},
  // When set, the worker-pool transferSession wrapper delegates entirely to
  // this scripted commit (used to simulate a queued higher revision).
  transferImpl: null as null | ((...args: any[]) => Promise<{ ok: boolean; routeRevision?: number }>),
  // Synchronization hooks for the real-transfer queue interleaving probe.
  detachStarted: null as null | (() => void),
  detachGate: null as null | Promise<void>,
}));
vi.mock('../src/services/group-creator.js', () => ({
  createGroupWithBots: vi.fn(async () => ({ chatId: 'oc_new', inviteLink: 'https://example.test/invite' })),
}));
vi.mock('../src/im/lark/client.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/im/lark/client.js')>(),
  getChatMode: vi.fn(async () => 'group'),
  getChatName: vi.fn(async () => 'Source'),
  listChatBotMembers: vi.fn(async () => [
    { openId: 'ou_leader', larkAppId: 'cli_relay_test', displayName: 'Leader' },
    { openId: 'ou_peer', larkAppId: 'cli_other_bot', displayName: 'Peer' },
  ]),
  sendMessage: vi.fn(async () => 'om_announcement'),
}));
vi.mock('../src/utils/daemon-discovery.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/utils/daemon-discovery.js')>(),
  findOnlineDaemon: vi.fn(() => ({ larkAppId: 'cli_other_bot', ipcPort: 12345 })),
}));
vi.mock('../src/core/daemon-ipc-auth.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/daemon-ipc-auth.js')>(),
  fetchDaemonIpc: vi.fn(async () => Response.json({ ok: true, sessionId: 'peer-session' })),
}));
vi.mock('../src/core/worker-pool.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/worker-pool.js')>();
  return {
    ...actual,
    transferSession: (...args: Parameters<typeof actual.transferSession>) => {
      if (replacement.transferImpl) return replacement.transferImpl(...args);
      return actual.transferSession(
        args[0], args[1], args[2], args[3], args[4],
        {
          ...args[5],
          detachWorkerImpl: async () => {
            replacement.detachStarted?.();
            if (replacement.detachGate) await replacement.detachGate;
            return true;
          },
          forkWorkerImpl: () => { replacement.started(); return true; },
        },
      );
    },
  };
});

const app = 'cli_relay_test';
const peer = 'cli_other_bot';
const target = 'oc_new';
const oldDir = config.session.dataDir;
const oldConfig = process.env.BOTS_CONFIG;
let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'botmux-relay-created-'));
  file = join(dir, 'bots.json');
  config.session.dataDir = dir;
  process.env.BOTS_CONFIG = file;
  vi.clearAllMocks();
  replacement.started = () => {};
  replacement.transferImpl = null;
  replacement.detachStarted = null;
  replacement.detachGate = null;
});

afterEach(() => {
  setActiveSessionsRegistry(new Map());
  sessions.init(app);
  config.session.dataDir = oldDir;
  if (oldConfig === undefined) delete process.env.BOTS_CONFIG;
  else process.env.BOTS_CONFIG = oldConfig;
  __testOnly_resetBotRegistry();
  __testOnly_resetReplyModeIntentMarkers();
  rmSync(dir, { recursive: true, force: true });
});

function open(mode: 'new-topic' | 'chat-topic' | 'chat' = 'new-topic', groupSource = false) {
  const entries = [app, peer].map(larkAppId => ({
    larkAppId, larkAppSecret: 'fixture', cliId: 'claude-code', regularGroupReplyMode: mode,
    chatReplyModes: { oc_other: 'shared' } as Record<string, string>,
  }));
  writeFileSync(file, JSON.stringify(entries));
  loadBotConfigs().forEach(registerBot);
  sessions.init(app);
  const chatId = groupSource ? 'oc_source' : 'oc_direct';
  const chatType = groupSource ? 'group' : 'p2p';
  const scope = groupSource ? 'thread' : 'chat';
  const anchor = groupSource ? 'om_old' : chatId;
  const row = sessions.createSession(chatId, 'om_old', 'existing conversation', chatType, scope);
  Object.assign(row, { larkAppId: app, cliId: 'claude-code', ownerOpenId: 'ou_sender', workingDir: dir });
  sessions.updateSession(row);
  const ds: DaemonSession = { session: row, worker: null, workerPort: null, workerToken: null,
    larkAppId: app, chatId, chatType, scope, spawnedAt: Date.now(),
    cliVersion: 'fixture', lastMessageAt: Date.now(), hasHistory: true, workingDir: dir,
  };
  const activeSessions = new Map([[sessionKey(anchor, app), ds]]);
  setActiveSessionsRegistry(activeSessions);
  const report = vi.fn(async (_id: string, _text: string) => 'om_report');
  const relay = () => handleCommand('/relay', anchor, {
    messageId: 'om_command', senderId: 'ou_sender', senderType: 'user', msgType: 'text',
    content: groupSource ? '/relay --create continuation @Leader @Peer' : '/relay --create continuation',
    ...(groupSource ? { mentions: [{ key: '@_1', name: 'Leader', openId: 'ou_leader' }, { key: '@_2', name: 'Peer', openId: 'ou_peer' }] } : {}),
    createTime: String(Date.now()),
  }, { activeSessions, sessionReply: report, getActiveCount: () => activeSessions.size, lastRepoScan: new Map() }, app);
  return { entries, activeSessions, ds, row, relay, report };
}

const route = () => decideRouting(app, { message_id: 'om_next', chat_id: target, chat_type: 'group' });
const stored = (id: string) => readPersistedSessionRows(dir, app)[id];

it.each(['new-topic', 'chat-topic', 'chat'] as const)('keeps the previous session for the first message with default %s', async mode => {
  const { row, activeSessions, relay, entries, report } = open(mode);
  await relay();
  expect(stored(row.sessionId)).toMatchObject({ chatId: target, scope: 'chat', rootMessageId: 'om_announcement', title: 'existing conversation' });
  expect(activeSessions.get(sessionKey((await route()).anchor, app))?.session.sessionId).toBe(row.sessionId);
  const disk = JSON.parse(readFileSync(file, 'utf8'));
  expect(disk[0]).toEqual({ ...entries[0], chatReplyModes: mode === 'new-topic'
    ? { ...entries[0]!.chatReplyModes, [target]: 'chat-topic' } : entries[0]!.chatReplyModes });
  expect(disk[1]).toEqual(entries[1]);
  expect(report).toHaveBeenCalledTimes(1);
  expect(report.mock.calls[0]![1]).not.toContain('/reply-mode');
  __testOnly_resetBotRegistry();
  loadBotConfigs().forEach(registerBot);
  sessions.init(app);
  expect((await route()).anchor).toBe(sessions.getOwnedSession(row.sessionId)?.chatId);
});

it('keeps an explicit new-topic choice made while the move is settling', async () => {
  const { entries, row, relay, report } = open();
  let moved!: Promise<void>;
  await withFileLock(file, async () => {
    const started = Promise.withResolvers<void>();
    replacement.started = started.resolve;
    moved = relay();
    await started.promise;
    entries[0]!.chatReplyModes[target] = 'new-topic';
    writeFileSync(file, JSON.stringify(entries));
  });
  await moved;
  expect(stored(row.sessionId).chatId).toBe(target);
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(entries);
  expect((await route()).anchor).toBe('om_next');
  expect(report.mock.calls[0]![1]).toContain('/reply-mode chat-topic');
  expect(vi.mocked(sendMessage).mock.calls[0]![2]).toContain('/reply-mode chat-topic');
  expect(createGroupWithBots).toHaveBeenCalledTimes(1);
});

it('reports the committed move once when saving the group policy fails', async () => {
  const { entries, row, relay, report } = open();
  let moved!: Promise<void>;
  await withFileLock(file, async () => {
    const started = Promise.withResolvers<void>();
    replacement.started = started.resolve;
    moved = relay();
    await started.promise;
    writeFileSync(file, JSON.stringify([entries[1]]));
  });
  await moved;
  expect(stored(row.sessionId)).toMatchObject({ chatId: target, rootMessageId: 'om_announcement' });
  expect(createGroupWithBots).toHaveBeenCalledTimes(1);
  expect(sendMessage).toHaveBeenCalledTimes(1);
  expect(report).toHaveBeenCalledTimes(1);
  expect(report.mock.calls[0]![1]).toContain('/reply-mode chat-topic');
  expect(vi.mocked(sendMessage).mock.calls[0]![2]).toContain('/reply-mode chat-topic');
});

it('leaves a rejected transfer and the new group policy alone', async () => {
  const { ds, row, relay, entries, activeSessions } = open();
  const resident = sessions.createSession(target, 'om_resident', 'already working', 'group', 'chat');
  Object.assign(resident, { larkAppId: app, cliId: 'claude-code', workingDir: dir });
  sessions.updateSession(resident);
  activeSessions.set(sessionKey(target, app), { ...ds, chatId: target, scope: 'chat', session: resident });
  await relay();
  expect(createGroupWithBots).toHaveBeenCalledTimes(1);
  expect(sendMessage).not.toHaveBeenCalled();
  expect(stored(row.sessionId).chatId).toBe('oc_direct');
  expect(stored(resident.sessionId).chatId).toBe(target);
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(entries);
});

it('a second transfer supersedes a pending policy write and the old announcement', async () => {
  const { row, relay, entries } = open();
  let moved!: Promise<void>;
  await withFileLock(file, async () => {
    const started = Promise.withResolvers<void>();
    replacement.started = started.resolve;
    moved = relay();
    await started.promise;
    expect(await transferSession(row.sessionId, 'oc_third', 'om_third', 'group', 'chat')).toMatchObject({ ok: true, routeRevision: 3 });
  });
  await moved;
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(entries);
  expect(stored(row.sessionId)).toMatchObject({ chatId: 'oc_third', rootMessageId: 'om_third' });
});

it('keeps a relay routable after restart if the saved default changed since daemon startup', async () => {
  const { entries, row, relay } = open('chat-topic');
  writeFileSync(file, JSON.stringify([{ ...entries[0], regularGroupReplyMode: 'new-topic' }, entries[1]]));
  await relay();
  __testOnly_resetBotRegistry();
  loadBotConfigs().forEach(registerBot);
  sessions.init(app);
  expect((await route()).anchor).toBe(sessions.getOwnedSession(row.sessionId)?.chatId);
});

it('pins only the creator when a regular source group also requests a peer transfer', async () => {
  const { entries, row, relay } = open('new-topic', true);
  getBot(app).botOpenId = 'ou_leader';
  writeFileSync(join(dir, 'bots-info.json'), JSON.stringify([
    { larkAppId: app, botName: 'Leader' }, { larkAppId: peer, botName: 'Peer' },
  ]));
  await relay();
  expect(fetchDaemonIpc).toHaveBeenCalledTimes(1);
  const [, path, init] = vi.mocked(fetchDaemonIpc).mock.calls[0]!;
  expect(path).toBe('/api/sessions/migrate-to-chat');
  expect(JSON.parse(String(init?.body))).toMatchObject({ requesterLarkAppId: app, targetChatId: target });
  expect(stored(row.sessionId).chatId).toBe((await route()).anchor);
  const disk = JSON.parse(readFileSync(file, 'utf8'));
  expect(disk[0].chatReplyModes).toEqual({ oc_other: 'shared', [target]: 'chat-topic' });
  expect(disk[1]).toEqual(entries[1]);
  expect(await decideRouting(peer, { message_id: 'om_peer', chat_id: target, chat_type: 'group' })).toEqual({ scope: 'thread', anchor: 'om_peer' });
});

it('lets an explicit /reply-mode inherit chosen during the move window win over the pin', async () => {
  const { entries, row, relay, report } = open();
  let clearDone: Promise<unknown> | undefined;
  replacement.started = () => {
    // Fires inside the relay transfer's fork hook — after its route commit but
    // before the handler enqueues the pin. clear and pin share the per-app
    // serialized write queue, so the explicit inherit intent is recorded first.
    clearDone = clearChatReplyMode(app, target);
  };
  await relay();
  await clearDone;
  // Explicit inherit means "follow the bot default (new-topic)": the pin must
  // not write a group override over that choice.
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(entries);
  expect(stored(row.sessionId).chatId).toBe(target);
  expect((await route()).anchor).toBe('om_next');
  // The unconfirmed-continuity hint still reaches both receipts.
  expect(report.mock.calls[0]![1]).toContain('/reply-mode chat-topic');
  expect(vi.mocked(sendMessage).mock.calls[0]![2]).toContain('/reply-mode chat-topic');
});

it('bases the destination guard on the transfer-committed revision, not a pre-call N+1', async () => {
  const { row, ds, activeSessions, relay } = open();
  // Queued-interleave from R2: the handler reads revision 1 and pre-computes
  // expected 2, but an earlier queued commit advances 1 -> 2 and this relay
  // transfer actually commits 2 -> 3 at the new group.
  row.projectRouteRevision = 1;
  sessions.updateSession(row);
  replacement.transferImpl = async (_sessionId, chatId) => {
    row.projectRouteRevision = 3;
    row.chatId = chatId;
    row.rootMessageId = chatId; // placeholder targetRootMessageId = newChatId
    row.scope = 'chat';
    Object.assign(ds, { chatId, scope: 'chat' });
    sessions.updateSession(row);
    activeSessions.delete(sessionKey('oc_direct', app));
    activeSessions.set(sessionKey(chatId, app), ds);
    return { ok: true as const, routeRevision: 3 };
  };
  await relay();
  // The guard accepts the ACTUAL committed revision: the real M1 id is patched
  // onto the session and the pin writes chat-topic, so the next top-level
  // message routes to the migrated chat anchor.
  expect(stored(row.sessionId)).toMatchObject({ chatId: target, rootMessageId: 'om_announcement' });
  expect(JSON.parse(readFileSync(file, 'utf8'))[0].chatReplyModes).toMatchObject({ [target]: 'chat-topic' });
  expect(activeSessions.get(sessionKey((await route()).anchor, app))?.session.sessionId).toBe(row.sessionId);
});

it('returns the revision each queued concurrent transfer actually committed', async () => {
  const { row } = open();
  row.projectRouteRevision = 1;
  sessions.updateSession(row);
  const [first, second] = await Promise.all([
    transferSession(row.sessionId, 'oc_first', 'om_first', 'group', 'chat'),
    transferSession(row.sessionId, 'oc_third', 'om_third', 'group', 'chat'),
  ]);
  expect(first.ok).toBe(true);
  expect(second.ok).toBe(true);
  if (first.ok && second.ok) {
    expect([first.routeRevision, second.routeRevision].sort((a, b) => (a ?? 0) - (b ?? 0))).toEqual([2, 3]);
  }
  expect(row.projectRouteRevision).toBe(3);
  expect(row.chatId).toBe('oc_third');
});
