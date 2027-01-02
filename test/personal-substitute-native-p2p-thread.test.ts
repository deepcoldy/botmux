import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadDaemonFunction } from './helpers/daemon-function-harness.js';
import * as admission from '../src/core/personal-substitute-current-admission.js';
import * as runtime from '../src/core/personal-substitute-runtime.js';
import * as policy from '../src/core/personal-substitute-config.js';
import * as planning from '../src/core/personal-substitute-reply-plan.js';
import * as stateStore from '../src/services/personal-substitute-state-store.js';
import { legacyPersonalSubstituteOwnerOnlyForScene, personalSubstituteSessionLaneForTurn } from '../src/core/personal-substitute-session-lane.js';
import { supportsSubstituteDelivery } from '../src/core/personal-substitute-target-policy.js';
import { config } from '../src/config.js';
import { createPersonalSubstituteInboundDelivery, PersonalSubstituteMessageDedupLedger } from '../src/core/personal-substitute-inbound.js';
import { PersonalSubstituteNativeP2pPoller } from '../src/core/personal-substitute-native-p2p-poller.js';
import { PersonalSubstituteNativeP2pStore } from '../src/services/personal-substitute-native-p2p-store.js';
import { personalOwnerDeliveryRequestId, sendSubstituteOwnerFinal, type SubstituteOwnerFinalInput } from '../src/core/substitute-owner-reply.js';
import { hasNativeP2pSettlement } from '../src/services/session-store.js';
import { outputDeliveryJournal } from '../src/services/output-delivery-journal.js';
import { freezePersonalSubstituteOwnerDmCardContext } from '../src/core/personal-substitute-owner-dm-card.js';
import { PRIVATE_BOT_P2P_READ_AND_REACT_OAUTH_SCOPES } from '../src/utils/lark-scope-catalog.js';
import type { RoutingContext } from '../src/im/lark/event-dispatcher.js';

const fixture = vi.hoisted(() => ({
  app: 'cli_dm_thread', owner: { openId: 'ou_owner', unionId: 'on_owner' }, chat: 'oc_direct',
  post: vi.fn(),
  settings: {} as policy.PersonalSubstituteGlobalConfig,
}));
vi.mock('../src/bot-registry.js', () => ({
  getBot: () => ({ config: { larkAppId: fixture.app, cliId: 'codex-app', model: 'fixture' } }),
  getAllBots: () => [], getStrictOwnerOpenId: () => fixture.owner.openId,
}));
vi.mock('../src/global-config.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/global-config.js')>(),
  readGlobalConfig: () => ({ personalSubstitute: fixture.settings }) }));
vi.mock('../src/platform/credential-grant-client.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/platform/credential-grant-client.js')>(),
  requestCredentialGrant: async () => ({ ok: true, value: {
    tool: 'lark-cli', unionId: fixture.owner.unionId, variables: { LARKSUITE_CLI_USER_ACCESS_TOKEN: 'fixture' },
    expiresAt: Date.now() + 60_000, grantedScopes: ['im:message.send_as_user'],
  } }),
}));
vi.mock('../src/platform/platform-http.js', () => ({ postJson: fixture.post, getJson: vi.fn() }));

const { app, chat, owner } = fixture;
const now = Date.now();
const prepare = loadDaemonFunction('prepareSubstituteModeAdmission', {
  ...runtime, ...planning, ...policy, ...stateStore, ...admission, personalSubstituteSessionLaneForTurn,
  legacyPersonalSubstituteOwnerOnlyForScene, supportsSubstituteDelivery, config,
  restrictedLaneUnsupportedReason: () => undefined,
  freezePersonalSubstituteOwnerDmCardContext,
  isSubstituteEnabledForChat: () => true,
});
let directory: string;
let peer: string;
let chats: object[];
let metadata: Record<string, unknown>;
let detail: object[];
let children: object[];
let requests: URL[];
let turns: RoutingContext[];
let inboundEvents: unknown[];
let errors: unknown[];
let sessions: Set<string>;
let previousDir: string | undefined;

function message(id: string, text = 'ask question', sender = peer) {
  return { chat_id: chat, message_id: id, create_time: String(now + 1), msg_type: 'text',
    sender: { id_type: 'open_id', sender_type: 'user', id: sender }, body: { content: JSON.stringify({ text }) } };
}
function child(id: string, position: number, text?: string, sender?: string) {
  return { ...message(id, text, sender), thread_id: 'omt_topic', root_id: 'om_root',
    parent_id: 'om_root', thread_message_position: String(position), message_position: '-3' };
}

beforeEach(() => {
  vi.clearAllMocks();
  directory = mkdtempSync(join(tmpdir(), 'native-dm-thread-'));
  previousDir = process.env.SESSION_DATA_DIR;
  process.env.SESSION_DATA_DIR = directory;
  fixture.settings = { enabled: true, targetBotAppId: app, targets: [owner], transport: 'platform',
    chatScope: 'all', tieredAccessEnabled: true, enableDm: true, triggerPrefixes: ['ask'],
    dmReplyMode: 'thread', replyMode: 'thread', nativeP2pReactionReceipts: false };
  fixture.post.mockImplementation(async () => ({ status: 200, json: { code: 0, data: {
    message_id: 'om_sent_' + fixture.post.mock.calls.length, thread_id: 'omt_topic',
  } } }));
  peer = owner.openId;
  metadata = {};
  detail = [];
  chats = [message('om_root')];
  children = [];
  requests = [];
  turns = [];
  inboundEvents = [];
  errors = [];
  sessions = new Set();
});
afterEach(async () => {
  outputDeliveryJournal(directory, app).close();
  if (previousDir === undefined) delete process.env.SESSION_DATA_DIR;
  else process.env.SESSION_DATA_DIR = previousDir;
  rmSync(directory, { recursive: true, force: true });
});

// Restart the reader and discard its in-memory dedup ledger after every tick.
async function tick({ chatId = chat, peerId = peer, messages = chats, reply = sendSubstituteOwnerFinal } = {}) {
  const readMode = () => runtime.resolveEffectiveSubstituteMode(app);
  async function route(_data: unknown, ctx: RoutingContext) {
    turns.push(ctx);
    inboundEvents.push(_data);
    const rejection = await prepare(ctx.larkAppId, ctx.chatId, ctx.substituteTrigger!,
      { cliId: 'codex-app', model: 'fixture' }, ctx.personalBridgeInbound);
    if (rejection) throw new Error(rejection);
    sessions.add(ctx.runtimeRoutingAnchor!);
    const ownerPolicy = ctx.substituteTrigger!.ownerPolicy!;
    await reply({ bot: { larkAppId: app, larkAppSecret: 'fixture' },
      global: { personalSubstitute: fixture.settings }, sessionId: 'fixture', chatId: ctx.chatId,
      target: ownerPolicy.personalBridge!.source!.replyTarget!, ownerPolicy,
      clientRequestId: ctx.messageId, text: 'ask must not loop' });
  }
  const deliver = createPersonalSubstituteInboundDelivery({
    larkAppId: app, resolveMode: readMode, ownsSession: anchor => sessions.has(anchor),
    handleNewTopic: route, handleThreadReply: route, admissionDeps: { dedup: new PersonalSubstituteMessageDedupLedger() },
  });
  const scopes = [...PRIVATE_BOT_P2P_READ_AND_REACT_OAUTH_SCOPES];
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  const poller = new PersonalSubstituteNativeP2pPoller({
    larkAppId: app, readMode, store: new PersonalSubstituteNativeP2pStore(directory),
    bot: () => ({ larkAppId: app, larkAppSecret: 'fixture', brand: 'feishu' }), now: () => now,
    checkScopes: () => ({ state: 'ready', grantedScopes: scopes, missingScopes: [] }),
    resolveToken: async () => ({ accessToken: 'fixture', scopes }),
    // The daemon records each turn it takes on.
    hasPersistedAdmission: (_chatId, messageId) => turns.some(turn => turn.messageId === messageId),
    get: async path => {
      const url = new URL(path);
      requests.push(url);
      const items = url.pathname.endsWith('/chats')
        ? [{ chat_id: chatId, chat_mode: 'p2p', p2p_target_id: peerId, p2p_target_type: 'user', external: false, ...metadata }]
        : url.pathname.includes('/messages/') ? detail
        : url.searchParams.get('container_id_type') === 'thread' ? children : messages;
      return { status: 200, json: { code: 0, data: { items, has_more: false } } };
    },
    deliver: async (m, c) => {
      try { await deliver(m, c); } catch (e) { errors.push(e); throw e; }
    },
    sleep: (_, signal) => new Promise(resolve => {
      finish();
      signal.addEventListener('abort', () => resolve(false), { once: true });
    }),
  });
  poller.start();
  try { await done; } finally { await poller.stop(); }
  if (errors.length) throw errors[0];
}

it('opens a self DM thread, rediscovers only its children and continues the same owner session', async () => {
  await tick();
  expect(turns[0]).toMatchObject({ scope: 'thread', anchor: 'om_root', substituteTrigger: { sessionLane: 'owner' } });
  expect(fixture.post.mock.calls[0][1]).toMatchObject({ reply_in_thread: true });
  chats = [];
  children = [child('om_next', 1), child('om_sent_1', 0, 'ask echo with changed body')];
  fixture.settings.dmReplyMode = 'plain';
  await tick();
  await tick();
  expect(turns.map(t => t.messageId)).toEqual(['om_root', 'om_next']);
  expect(sessions.size).toBe(1);
  expect(fixture.post).toHaveBeenCalledTimes(2);
  for (const [url, body] of fixture.post.mock.calls) {
    expect(url).toContain('/messages/om_root/reply');
    expect(body.reply_in_thread).toBe(true);
  }
});

it('delivers a userId-only owner self DM through the real poller and frozen final policy', async () => {
  fixture.settings.targets = [{ ...owner, userId: 'owner-user' }];
  chats = [{
    ...message('om_user_id_owner'),
    sender: { id_type: 'user_id', sender_type: 'user', id: 'owner-user' },
  }];
  await tick();

  expect(turns.map(turn => turn.messageId)).toEqual(['om_user_id_owner']);
  const ownerPolicy = turns[0]!.substituteTrigger!.ownerPolicy!;
  expect(ownerPolicy.personalBridge?.source).toMatchObject({
    nativeP2p: true,
    senderOpenId: owner.openId,
    p2pPeer: { chatId: chat, peerOpenId: owner.openId, isOwnerSelfChat: true, isExternal: false },
  });
  expect(fixture.post).toHaveBeenCalledOnce();
  expect(hasNativeP2pSettlement(app, chat, 'om_user_id_owner', directory)).toBe(true);

  // Replaying the same frozen final request must use the recovered identity and
  // return the durable receipt without another provider POST.
  await sendSubstituteOwnerFinal({
    bot: { larkAppId: app, larkAppSecret: 'fixture' },
    global: { personalSubstitute: fixture.settings }, sessionId: 'fixture', chatId: chat,
    target: ownerPolicy.personalBridge!.source!.replyTarget!, ownerPolicy,
    clientRequestId: 'om_user_id_owner', text: 'ask must not loop',
  });
  expect(fixture.post).toHaveBeenCalledOnce();
});

it('admits a prefixed first-seen topic root exactly once across restarts', async () => {
  chats = [{ ...message('om_root', 'ask investigate'), thread_id: 'omt_topic', thread_message_position: '-1' }];
  await tick();
  expect(turns.map(t => t.messageId)).toEqual(['om_root']);
  expect(turns[0]).toMatchObject({ scope: 'thread', anchor: 'om_root' });
  expect(turns[0].substituteTrigger?.ownerPolicy?.personalBridge?.source).toMatchObject({
    nativeTopicRoot: true, nativeP2pEpoch: 0,
  });
  expect(fixture.post).toHaveBeenCalledOnce();
  expect(fixture.post.mock.calls[0][0]).toContain('/messages/om_root/reply');
  expect(fixture.post.mock.calls[0][1]).toMatchObject({ reply_in_thread: true });
  expect(hasNativeP2pSettlement(app, chat, 'om_root', directory)).toBe(true);

  // The visible root and a fresh reader must not create a second turn or POST.
  await tick();
  expect(turns.map(t => t.messageId)).toEqual(['om_root']);
  expect(fixture.post).toHaveBeenCalledOnce();
});

it('finds a manually opened thread independently of the chat watermark and rejects mismatched rows', async () => {
  fixture.settings.dmReplyMode = 'quote';
  chats = [{ ...message('om_root', 'ordinary'), thread_id: 'omt_topic', thread_message_position: '-1' }];
  children = [child('om_later', 2), { ...child('om_earlier', 1), create_time: String(now + 2) },
    { ...child('om_deleted', 3), deleted: true }, { ...child('om_foreign', 4), chat_id: 'oc_different' },
    { ...child('om_other', 5), thread_id: 'omt_other' }, { ...child('om_wrong', 6), root_id: 'om_wrong' },
    { ...child('om_old', 7), create_time: String(now - 1) }, child('om_unprefixed', 8, 'ordinary')];
  await tick();
  expect(turns.map(t => t.messageId)).toEqual(['om_earlier', 'om_later']);
  const reads = requests.filter(url => url.searchParams.get('container_id_type') === 'thread');
  expect(reads).toHaveLength(1);
  expect(reads[0].searchParams.get('container_id')).toBe('omt_topic');
  expect(reads[0].searchParams.get('sort_type')).toBe('ByCreateTimeDesc');
  for (const key of ['start_time', 'end_time']) expect(reads[0].searchParams.has(key)).toBe(false);
  expect(turns.every(t => t.anchor === 'om_root')).toBe(true);
});

it('answers a reply to a particular message of a topic in that same topic', async () => {
  peer = 'ou_guest';
  chats = [{ ...message('om_root', 'ordinary'), thread_id: 'omt_topic', thread_message_position: '-1' }];
  children = [child('om_detail', 1, 'ordinary'), { ...child('om_question', 2), parent_id: 'om_detail' },
    { ...child('om_itself', 3), parent_id: 'om_itself' }];
  await tick();
  expect(turns.map(t => [t.messageId, t.anchor])).toEqual([['om_question', 'om_root']]);
  expect(fixture.post).toHaveBeenCalledOnce();
  expect(fixture.post.mock.calls[0][0]).toContain('/messages/om_root/reply');
  expect(fixture.post.mock.calls[0][1]).toMatchObject({ reply_in_thread: true });
});

it('keeps a verified colleague on the same read-only native topic across follow-ups', async () => {
  peer = 'ou_guest';
  chats = [message('om_root')];
  await tick();
  expect(turns.map(t => t.messageId)).toEqual(['om_root']);
  expect(turns[0]).toMatchObject({ scope: 'thread', anchor: 'om_root', substituteTrigger: { sessionLane: 'read-only' } });
  expect(turns[0].substituteTrigger?.ownerPolicy?.personalBridge?.source).toMatchObject({
    nativeP2p: true, nativeP2pEpoch: 0,
    p2pPeer: { chatId: chat, peerOpenId: peer, isOwnerSelfChat: false, isExternal: false },
  });
  expect(fixture.post).toHaveBeenCalledOnce();

  chats = [];
  children = [child('om_followup', 1), child('om_no_prefix', 2, 'ordinary')];
  await tick();
  expect(turns.map(t => t.messageId)).toEqual(['om_root', 'om_followup']);
  expect(sessions.size).toBe(1);
  expect(fixture.post).toHaveBeenCalledTimes(2);
  for (const [url, body] of fixture.post.mock.calls) {
    expect(url).toContain('/messages/om_root/reply');
    expect(body.reply_in_thread).toBe(true);
  }
});

it('isolates two topics and the timeline even when the DM setting changes', async () => {
  await tick();
  fixture.post.mockResolvedValueOnce({ status: 200, json: { code: 0, data: {
    message_id: 'om_answer2', thread_id: 'omt_second',
  } } });
  chats = [message('om_two')];
  await tick();
  fixture.settings.dmReplyMode = 'plain';
  chats = [message('om_direct')];
  children = [child('om_again', 1), { ...child('om_other', 1),
    root_id: 'om_two', parent_id: 'om_two', thread_id: 'omt_second' }];
  await tick();
  const anchors = new Map(turns.map(t => [t.messageId, t.runtimeRoutingAnchor]));
  expect(sessions.size).toBe(3);
  expect(anchors.get('om_root')).toBe(anchors.get('om_again'));
  expect(anchors.get('om_two')).toBe(anchors.get('om_other'));
  expect(turns.find(t => t.messageId === 'om_direct')).toMatchObject({ scope: 'chat', anchor: chat });
  expect(fixture.post.mock.calls[2][1]).toMatchObject({ receive_id: chat });
  expect(fixture.post.mock.calls.slice(3).map(([url]) => new URL(url).pathname).sort()).toEqual([
    '/open-apis/im/v1/messages/om_root/reply', '/open-apis/im/v1/messages/om_two/reply',
  ]);
});

it('restores root context when the topic privilege lane changes', async () => {
  peer = 'ou_guest';
  const root = {
    ...message('om_root', 'root context', peer),
    thread_id: 'omt_topic', thread_message_position: '-1',
  };
  chats = [root];
  detail = [root];
  children = [child('om_first', 1, 'ask first', peer)];
  await tick();
  expect(turns).toHaveLength(1);
  expect(turns[0]).toMatchObject({
    messageId: 'om_first', runtimeRoutingAnchor: 'om_root::personal-substitute:read-only',
  });
  expect(inboundEvents[0]).toMatchObject({
    __personalSubstituteQuotedMessageId: 'om_root',
    __personalSubstituteQuotedMessage: { messageId: 'om_root', text: 'root context' },
  });

  // Each tick is a fresh reader; the policy edit additionally creates a new lane.
  fixture.settings.effectiveGuestToolPolicy = 'guarded';
  chats = [];
  children = [child('om_second', 2, 'ask second', peer)];
  await tick();
  expect(turns).toHaveLength(2);
  expect(turns[1]).toMatchObject({
    messageId: 'om_second', runtimeRoutingAnchor: 'om_root::personal-substitute:guarded',
  });
  expect(inboundEvents[1]).toMatchObject({
    __personalSubstituteQuotedMessageId: 'om_root',
    __personalSubstituteQuotedMessage: { messageId: 'om_root', text: 'root context' },
  });
});

it.each([true, false])('resolves a missing thread id once without resending (valid root %s)', async valid => {
  fixture.post.mockResolvedValueOnce({ status: 200, json: { code: 0, data: { message_id: 'om_accepted' } } });
  detail = [{ chat_id: valid ? chat : 'oc_wrong', message_id: 'om_root', thread_id: 'omt_topic' }];
  await tick();
  chats = [];
  children = [child('om_child', 1)];
  await tick();
  await tick();
  const rootReads = requests.filter(url => url.pathname.endsWith('/messages/om_root'));
  // Resolving a missing thread id and reading root context for the first child are
  // separate operations; the former still happens once and neither resends the root.
  expect(rootReads.filter(url => !url.searchParams.has('with_sender_name'))).toHaveLength(1);
  expect(rootReads.filter(url => url.searchParams.get('with_sender_name') === 'true')).toHaveLength(valid ? 1 : 0);
  expect(fixture.post).toHaveBeenCalledTimes(valid ? 2 : 1);
  expect(turns.map(t => t.messageId)).toEqual(valid ? ['om_root', 'om_child'] : ['om_root']);
});

it('resolves a quoted timeline message as the new topic root and delivers its follow-up there', async () => {
  fixture.post.mockResolvedValueOnce({ status: 200, json: { code: 0, data: { message_id: 'om_accepted' } } });
  const quote = { ...message('om_root'), root_id: 'om_original', parent_id: 'om_quote' };
  chats = [quote];
  detail = [{ ...quote, thread_id: 'omt_topic', thread_message_position: '-1' }];
  children = [child('om_follow', 1)];
  await tick();
  expect(turns.map(t => [t.messageId, t.anchor])).toEqual([['om_root', 'om_root'], ['om_follow', 'om_root']]);
  expect(fixture.post).toHaveBeenCalledTimes(2);
  for (const [url, body] of fixture.post.mock.calls) {
    expect(url).toContain('/messages/om_root/reply');
    expect(body.reply_in_thread).toBe(true);
  }
});

it('repairs a committed delivery after restart without another POST or a visible timeline root', async () => {
  let replay!: SubstituteOwnerFinalInput;
  await tick({ messages: [message('om_root'), { ...message('om_later', 'ordinary'), create_time: String(now + 5000) }],
    reply: async input => {
      replay = input;
      const journal = outputDeliveryJournal(directory, app);
      const key = personalOwnerDeliveryRequestId(app, owner.unionId, chat, 'om_root', 'final');
      expect(journal.beginPersonalDelivery(key, chat, 'final', JSON.stringify(['thread', 'om_root']))).toBe(true);
      journal.confirmPersonalDelivery(key, 'om_sent', 'om_alias');
      journal.close(); // Crash boundary before local echo and topic registration.
      return { messageId: 'om_sent' };
    } });
  const store = new PersonalSubstituteNativeP2pStore(directory);
  expect(store.cursor(app, owner.openId, chat)?.watermarkMs).toBe(now + 5000);
  expect(store.trackedThreads(app, owner.openId)).toEqual([]);
  for (let i = 0; i < 2; i++) {
    await expect(sendSubstituteOwnerFinal(replay)).resolves.toMatchObject({ messageId: 'om_sent' });
  }
  expect(fixture.post).not.toHaveBeenCalled();
  expect(store.trackedThreads(app, owner.openId)).toMatchObject([{ thread: { rootMessageId: 'om_root' } }]);
  for (const id of ['om_sent', 'om_alias']) expect(hasNativeP2pSettlement(app, chat, id, directory)).toBe(true);
  chats = [];
  detail = [{ ...message('om_root'), thread_id: 'omt_topic' }];
  children = [child('om_follow', 1), child('om_alias', 0)];
  await tick();
  await tick();
  expect(turns.map(t => t.messageId)).toEqual(['om_root', 'om_follow']);
  expect(fixture.post).toHaveBeenCalledOnce();
  expect(fixture.post.mock.calls[0][0]).toContain('/messages/om_root/reply');
});

it('requires exact internal human peer proof even when owner_id and the prefix match', async () => {
  fixture.settings.allowExternal = true;
  fixture.settings.dmRequirePrefix = false;
  peer = 'ou_guest';
  for (const patch of [
    { p2p_target_id: undefined }, { p2p_target_type: undefined }, { p2p_target_type: 'bot' },
    { p2p_target_id: 'ou_invalid/id' }, { p2p_target_id: 'ou_different' }, { external: true },
    { external: undefined }, { external: 'false' }, { p2p_target_id: owner.openId }, {},
  ]) {
    metadata = { owner_id: peer, ...patch };
    chats = [message('om_peer_' + requests.length, Object.keys(patch).length ? 'ask question' : 'ordinary')];
    await tick();
  }
  expect(turns).toEqual([]);
  expect(fixture.post).not.toHaveBeenCalled();
});

it('delivers an explicitly prefixed owner request to a colleague as a read-only native turn', async () => {
  peer = 'ou_guest';
  chats = [message('om_owner_colleague_final', 'ask question', owner.openId)];
  await tick();

  expect(turns).toHaveLength(1);
  expect(turns[0]).toMatchObject({
    messageId: 'om_owner_colleague_final', scope: 'thread', anchor: 'om_owner_colleague_final',
    substituteTrigger: {
      sessionLane: 'read-only',
      ownerPolicy: {
        personalBridge: {
          source: {
            nativeP2p: true, senderOpenId: owner.openId,
            p2pPeer: { chatId: chat, peerOpenId: peer, isOwnerSelfChat: false, isExternal: false },
          },
        },
      },
    },
  });
  expect(turns[0]!.substituteTrigger?.ownerPolicy?.personalBridge?.source?.ownerSelfChat).toBeUndefined();
  expect(fixture.post).toHaveBeenCalledOnce();
  expect(fixture.post.mock.calls[0][0]).toContain('/messages/om_owner_colleague_final/reply');
  expect(hasNativeP2pSettlement(app, chat, 'om_sent_1', directory)).toBe(true);
});

it.each(['plain', 'quote'] as const)('delivers %s on the timeline and refuses a changed frozen target', async mode => {
  fixture.settings.replyMode = 'thread';
  fixture.settings.dmReplyMode = mode;
  await tick();
  const ctx = turns[0];
  expect(ctx).toMatchObject({ scope: 'chat', anchor: chat });
  const [url, body] = fixture.post.mock.calls[0];
  if (mode === 'quote') {
    expect(url).toContain('/messages/om_root/reply');
    expect(body.reply_in_thread).toBe(false);
  } else {
    expect(body.receive_id).toBe(chat);
    expect(body.reply_in_thread).toBeUndefined();
  }
  expect(requests.some(url => url.searchParams.get('container_id_type') === 'thread')).toBe(false);
  const ownerPolicy = ctx.substituteTrigger!.ownerPolicy!;
  const target = ownerPolicy.personalBridge!.source!.replyTarget!;
  const send = (to: typeof target) => sendSubstituteOwnerFinal({ bot: { larkAppId: app, larkAppSecret: 'fixture' },
    global: { personalSubstitute: fixture.settings }, sessionId: 'fixture', chatId: chat,
    target: to, ownerPolicy, clientRequestId: 'changed', text: 'answer' });
  // A later settings edit shapes the next question, not this settled answer.
  fixture.settings.dmReplyMode = 'thread';
  await expect(send(target)).resolves.toMatchObject({ messageId: 'om_sent_1' });
  await expect(send({ mode: 'thread', rootMessageId: 'om_root' })).rejects.toThrow('reply_target_mismatch');
  expect(fixture.post).toHaveBeenCalledOnce();
});

it('respects explicit DM modes and only uses the group setting for legacy direct messages', () => {
  for (const replyMode of ['thread', 'quote'] as const) {
    for (const dmReplyMode of ['thread', 'quote', 'plain', undefined] as const) {
      const expected = dmReplyMode ?? (replyMode === 'thread' ? 'plain' : 'quote');
      const config = { ...fixture.settings, dmReplyMode, replyMode };
      const source = { chatId: chat, messageId: 'om_root', chatType: 'p2p' as const, chatMode: 'direct' as const,
        rootMessageId: 'om_quote' };
      expect(planning.planPersonalReplyForAdmission(config, source, { nativeP2p: true })).toEqual({
        scope: expected === 'thread' ? 'thread' : 'chat', anchor: expected === 'thread' ? 'om_root' : chat,
        target: expected === 'plain' ? { mode: expected, chatId: chat } : { mode: expected, rootMessageId: 'om_root' },
      });
      expect(planning.planPersonalReplyForAdmission(config, { ...source, threadId: 'omt_existing' }, { nativeP2p: true }))
        .toEqual({ scope: 'thread', anchor: 'om_quote', target: { mode: 'thread', rootMessageId: 'om_quote' } });
      expect(planning.planPersonalReplyForAdmission(config, { ...source, chatType: 'group', chatMode: 'group' })?.target.mode)
        .toBe(replyMode);
    }
  }
});
