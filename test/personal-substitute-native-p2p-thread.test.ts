import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadDaemonFunction } from './helpers/daemon-function-harness.js';
import * as runtime from '../src/core/personal-substitute-runtime.js';
import * as policy from '../src/core/personal-substitute-config.js';
import * as planning from '../src/core/personal-substitute-reply-plan.js';
import * as stateStore from '../src/services/personal-substitute-state-store.js';
import { personalSubstituteSessionLaneForReadOnly } from '../src/core/personal-substitute-session-lane.js';
import { createPersonalSubstituteInboundDelivery, PersonalSubstituteMessageDedupLedger } from '../src/core/personal-substitute-inbound.js';
import { PersonalSubstituteNativeP2pPoller } from '../src/core/personal-substitute-native-p2p-poller.js';
import { PersonalSubstituteNativeP2pStore } from '../src/services/personal-substitute-native-p2p-store.js';
import { handleTieredTurn, decideGuestTask, startGuestGovernance } from '../src/core/guest-governance/daemon.js';
import { cardDecision } from '../src/core/guest-governance/ingress.js';
import { GuestLedger } from '../src/core/guest-governance/ledger.js';
import { personalOwnerDeliveryRequestId, sendSubstituteOwnerFinal, type SubstituteOwnerFinalInput } from '../src/core/substitute-owner-reply.js';
import { hasNativeP2pSettlement } from '../src/services/session-store.js';
import { outputDeliveryJournal } from '../src/services/output-delivery-journal.js';
import { PRIVATE_BOT_P2P_READ_AND_REACT_OAUTH_SCOPES } from '../src/utils/lark-scope-catalog.js';
import type { RoutingContext } from '../src/im/lark/event-dispatcher.js';

const fixture = vi.hoisted(() => ({
  app: 'cli_dm_thread', owner: { openId: 'ou_owner', unionId: 'on_owner' }, chat: 'oc_direct',
  agent: vi.fn(), execute: vi.fn(), ask: vi.fn(), post: vi.fn(),
  settings: {} as policy.PersonalSubstituteGlobalConfig,
}));
vi.mock('../src/bot-registry.js', () => ({
  getBot: () => ({ config: { larkAppId: fixture.app, cliId: 'codex-app', model: 'fixture' } }),
  getAllBots: () => [], getStrictOwnerOpenId: () => fixture.owner.openId,
}));
vi.mock('../src/global-config.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/global-config.js')>(),
  readGlobalConfig: () => ({ personalSubstitute: fixture.settings }) }));
vi.mock('../src/services/guest-native/agent.js', () => ({ runNativeGuest: fixture.agent }));
vi.mock('../src/core/guest-governance/bindings.js', () => ({
  guestRuntime: () => ({ executable: 'fixture' }),
  loadGuestBindings: async () => ({ revision: '1', tools: () => ({
    names: ['modify'], inspect: () => ({ effect: 'write', description: 'write', revision: 'v1' }), execute: fixture.execute,
  }) }),
}));
vi.mock('../src/im/lark/client.js', () => ({ sendUserMessageReceipt: fixture.ask }));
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
  ...runtime, ...planning, ...policy, ...stateStore, personalSubstituteSessionLaneForReadOnly,
  isSubstituteEnabledForChat: () => true,
});
let directory: string;
let close: () => void;
let peer: string;
let chats: object[];
let metadata: Record<string, unknown>;
let detail: object[];
let children: object[];
let requests: URL[];
let turns: RoutingContext[];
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
  fixture.ask.mockResolvedValue({ messageId: 'om_card', chatId: 'oc_approval' });
  fixture.execute.mockResolvedValue({ publicSummary: 'approved receipt' });
  fixture.agent.mockImplementation(async request => {
    if (request.lane !== 'guest') await request.call({ tool: 'check_active_grants', target: 'current' });
    await request.call({ tool: 'modify', target: 'repository', parameters: { branch: request.origin.rootId } });
    return 'draft';
  });
  peer = owner.openId;
  metadata = {};
  detail = [];
  chats = [message('om_root')];
  children = [];
  requests = [];
  turns = [];
  errors = [];
  sessions = new Set();
  close = startGuestGovernance(app);
});
afterEach(async () => {
  close();
  await Promise.resolve();
  outputDeliveryJournal(directory, app).close();
  if (previousDir === undefined) delete process.env.SESSION_DATA_DIR;
  else process.env.SESSION_DATA_DIR = previousDir;
  rmSync(directory, { recursive: true, force: true });
});

// Restart the reader and discard its in-memory dedup ledger after every tick.
async function tick({ chatId = chat, peerId = peer, messages = chats, reply = sendSubstituteOwnerFinal } = {}) {
  const readMode = () => runtime.resolveEffectiveSubstituteMode(app);
  async function route(data: unknown, ctx: RoutingContext) {
    turns.push(ctx);
    const handled = await handleTieredTurn(data, ctx, (id, chatId, trigger) =>
      prepare(id, chatId, trigger, {}, ctx.personalBridgeInbound), false);
    if (typeof handled !== 'function') return;
    handled();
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
  expect(fixture.agent).not.toHaveBeenCalled();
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

it('binds native peer proof to the guest approval and retains the root on the next turn', async () => {
  peer = 'ou_guest';
  chats = [message('om_root')];
  await tick();
  expect(fixture.ask).toHaveBeenCalledOnce();
  expect(fixture.execute).not.toHaveBeenCalled();
  expect(fixture.post).not.toHaveBeenCalled();
  const card = JSON.parse(fixture.ask.mock.calls[0][2]);
  const decision = cardDecision(app, { operator: { open_id: owner.openId },
    context: { open_chat_id: 'oc_approval', open_message_id: 'om_card' }, action: { value: card.elements[1].actions[0].value } })!;
  close();
  await Promise.resolve();
  close = startGuestGovernance(app);
  expect(await decideGuestTask(decision.id, decision.input)).toBe(true);
  expect(await decideGuestTask(decision.id, decision.input)).toBe(false);
  await vi.waitFor(() => expect(fixture.post).toHaveBeenCalledOnce());
  expect(fixture.execute).toHaveBeenCalledOnce();
  fixture.agent.mockResolvedValueOnce('read-only answer');
  chats = [];
  children = [child('om_followup', 1), child('om_no_prefix', 2, 'ordinary')];
  await tick();
  expect(fixture.agent.mock.calls.map(([request]) => request.origin.rootId)).toEqual(['om_root', 'om_root', 'om_root']);
  expect(fixture.agent.mock.calls[2][0].lane).toBe('guest');
  expect(fixture.post).toHaveBeenCalledTimes(2);
  for (const [url, body] of fixture.post.mock.calls) {
    expect(url).toContain('/messages/om_root/reply');
    expect(body.reply_in_thread).toBe(true);
  }
});

it('recovers a committed guest thread receipt without rerunning the approved tool or POST', async () => {
  peer = 'ou_guest';
  chats = [message('om_root')];
  await tick();
  const card = JSON.parse(fixture.ask.mock.calls[0][2]);
  const decision = cardDecision(app, { operator: { open_id: owner.openId },
    context: { open_chat_id: 'oc_approval', open_message_id: 'om_card' }, action: { value: card.elements[1].actions[0].value } })!;

  // Restart with only the interval clock controlled. The approved execution and
  // all storage/provider components remain real.
  close();
  await Promise.resolve();
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  close = startGuestGovernance(app);
  const ledger = new GuestLedger(join(directory, 'guest-governance', readdirSync(join(directory, 'guest-governance'))[0]));
  const original = PersonalSubstituteNativeP2pStore.prototype.trackThread;
  let failures = 2;
  vi.spyOn(PersonalSubstituteNativeP2pStore.prototype, 'trackThread').mockImplementation(function (...args) {
    if (failures-- > 0) throw new Error('injected_transient_track_failure');
    return original.apply(this, args);
  });
  try {
    expect(await decideGuestTask(decision.id, decision.input)).toBe(true);
    await vi.waitFor(() => {
      expect(fixture.post).toHaveBeenCalledOnce();
      expect(failures).toBe(0);
    });
    expect(fixture.execute).toHaveBeenCalledOnce();

    // Recovery may already have run while waitFor advances the fake interval.
    // Assert only stable outcomes, never race an intermediate ledger snapshot.
    await vi.advanceTimersByTimeAsync(30_001);
    await vi.waitFor(() => expect(ledger.read(decision.id)?.state).toBe('completed'));
    expect(fixture.execute).toHaveBeenCalledOnce();
    expect(fixture.post).toHaveBeenCalledOnce();
    expect(new PersonalSubstituteNativeP2pStore(directory).trackedThreads(app, owner.openId)).toMatchObject([
      { thread: { rootMessageId: 'om_root' } },
    ]);
  } finally {
    ledger.close();
    close();
    close = () => {};
    vi.useRealTimers();
  }
});

it.each(['two colleagues', 'two topics in one DM'])('keeps simultaneous approvals separate across restart (%s)', async scenario => {
  const sameChat = scenario === 'two topics in one DM';
  const first = { chatId: sameChat ? chat : 'oc_dm_a', senderId: 'ou_guest_a', rootId: 'om_root_1' };
  const second = { chatId: sameChat ? chat : 'oc_dm_b', senderId: sameChat ? 'ou_guest_a' : 'ou_guest_b', rootId: 'om_root_2' };
  const ask = ({ chatId, senderId, rootId }: typeof first) => ({
    ...message(rootId, 'ask ' + rootId, senderId), chat_id: chatId,
  });
  fixture.ask.mockResolvedValueOnce({ messageId: 'om_card_1', chatId: 'oc_approval' })
    .mockResolvedValueOnce({ messageId: 'om_card_2', chatId: 'oc_approval' });
  fixture.execute.mockImplementation(async action => ({
    publicSummary: action.parameters.branch === first.rootId ? 'alpha receipt' : 'beta receipt',
  }));
  fixture.post.mockImplementation(async (url: string) => ({ status: 200, json: { code: 0, data: {
    message_id: 'om_sent_' + fixture.post.mock.calls.length,
    thread_id: url.endsWith('/om_root_2/reply') ? 'omt_2' : 'omt_1',
  } } }));
  if (sameChat) {
    peer = first.senderId;
    await tick({ messages: [ask(first), ask(second)] });
  } else {
    await Promise.all([first, second].map(origin => tick({
      chatId: origin.chatId, peerId: origin.senderId, messages: [ask(origin)],
    })));
  }
  expect(fixture.ask).toHaveBeenCalledTimes(2);
  expect(fixture.execute).not.toHaveBeenCalled();
  expect(fixture.post).not.toHaveBeenCalled();
  close();
  await Promise.resolve();
  close = startGuestGovernance(app);
  const dir = join(directory, 'guest-governance');
  const ledger = new GuestLedger(join(dir, readdirSync(dir)[0]));
  try {
    const cards = fixture.ask.mock.calls.map(([, recipient, json], i) => {
      expect(recipient).toBe(owner.openId);
      return cardDecision(app, { operator: { open_id: owner.openId },
        context: { open_chat_id: 'oc_approval', open_message_id: 'om_card_' + (i + 1) },
        action: { value: JSON.parse(json).elements[1].actions[0].value } })!;
    });
    const [a, b] = [first, second].map(origin => {
      const card = cards.find(c => ledger.read(c.id)?.origin.rootId === origin.rootId)!;
      const row = ledger.read(card.id)!;
      expect(row).toMatchObject({ state: 'pending', origin });
      expect(row.origin.delivery?.ownerPolicy.personalBridge?.source).toMatchObject({
        nativeP2p: true, p2pPeer: { chatId: origin.chatId, peerOpenId: origin.senderId, isOwnerSelfChat: false, isExternal: false },
      });
      return card;
    });
    expect(await decideGuestTask(a.id, { ...a.input, card: b.input.card })).toBe(false);
    expect(await decideGuestTask(b.id, { ...b.input, nonce: a.input.nonce })).toBe(false);
    expect(fixture.execute).not.toHaveBeenCalled();
    const approve = async ({ id, input }: typeof a, count: number) => {
      expect(await decideGuestTask(id, input)).toBe(true);
      expect(await decideGuestTask(id, input)).toBe(false);
      await vi.waitFor(() => expect(fixture.post).toHaveBeenCalledTimes(count));
      expect(ledger.read(id)?.state).toBe('completed');
    };
    await approve(b, 1);
    expect(fixture.execute).toHaveBeenCalledOnce();
    expect(fixture.execute.mock.calls[0][1]).toMatchObject({ approvalId: b.id, origin: second });
    if (sameChat) {
      // The first topic was opened manually while its approval was still pending.
      chats = [{ ...ask(first), thread_id: 'omt_1', thread_message_position: '-1' }];
      children = [
        { ...child('om_follow', 1), thread_id: 'omt_2', root_id: second.rootId, parent_id: second.rootId },
        { ...child('om_plain', 1, 'ordinary'), thread_id: 'omt_1', root_id: first.rootId, parent_id: first.rootId },
      ];
      fixture.agent.mockResolvedValueOnce('read-only answer');
      await tick();
      expect(hasNativeP2pSettlement(app, chat, 'om_plain', directory)).toBe(true);
      expect(turns.map(t => t.messageId)).toEqual([first.rootId, second.rootId, 'om_follow']);
      expect(fixture.agent.mock.calls.at(-1)![0]).toMatchObject({ lane: 'guest', origin: { ...second, messageId: 'om_follow' } });
    }
    expect(ledger.read(a.id)?.state).toBe('pending');
    await approve(a, sameChat ? 3 : 2);
    expect(fixture.execute).toHaveBeenCalledTimes(2);
    expect(fixture.execute.mock.calls[1][1]).toMatchObject({ approvalId: a.id, origin: first });
    expect(fixture.ask).toHaveBeenCalledTimes(2);
    const destinations = sameChat ? [second, second, first] : [second, first];
    expect(fixture.post.mock.calls.map(([url, body]) => [new URL(url).pathname, body.reply_in_thread]))
      .toEqual(destinations.map(({ rootId }) => ['/open-apis/im/v1/messages/' + rootId + '/reply', true]));
    const contents = fixture.post.mock.calls.map(([, body]) => body.content);
    expect(contents[0]).toContain('beta receipt');
    if (sameChat) expect(contents[1]).toContain('read-only answer');
    expect(contents.at(-1)).toContain('alpha receipt');
  } finally { ledger.close(); }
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

it.each([true, false])('resolves a missing thread id once without resending (valid root %s)', async valid => {
  fixture.post.mockResolvedValueOnce({ status: 200, json: { code: 0, data: { message_id: 'om_accepted' } } });
  detail = [{ chat_id: valid ? chat : 'oc_wrong', message_id: 'om_root', thread_id: 'omt_topic' }];
  await tick();
  chats = [];
  children = [child('om_child', 1)];
  await tick();
  await tick();
  expect(requests.filter(url => url.pathname.endsWith('/messages/om_root'))).toHaveLength(1);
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
  chats = [message('om_outbound', 'ask question', owner.openId)];
  await tick();
  expect(turns).toEqual([]);
  expect(fixture.ask).not.toHaveBeenCalled();
  expect(fixture.post).not.toHaveBeenCalled();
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
  fixture.settings.dmReplyMode = 'thread';
  await expect(sendSubstituteOwnerFinal({ bot: { larkAppId: app, larkAppSecret: 'fixture' },
    global: { personalSubstitute: fixture.settings }, sessionId: 'fixture', chatId: chat,
    target: ownerPolicy.personalBridge!.source!.replyTarget!, ownerPolicy, clientRequestId: 'changed', text: 'answer',
  })).rejects.toThrow('reply_target_mismatch');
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
