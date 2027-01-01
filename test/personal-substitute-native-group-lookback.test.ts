import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PersonalSubstituteNativeGroupPoller } from '../src/core/personal-substitute-native-group-poller.js';
import { NativeGroupThreadLookback } from '../src/core/personal-substitute-native-group-lookback.js';
import { PersonalSubstituteNativeGroupMembership } from '../src/core/personal-substitute-native-group-membership.js';
import { PersonalSubstituteNativeP2pStore } from '../src/services/personal-substitute-native-p2p-store.js';
import { GROUP_MSG_GET_AS_USER_OAUTH_SCOPES } from '../src/utils/lark-scope-catalog.js';
import { composeEffectiveSubstituteMode } from '../src/core/personal-substitute-runtime.js';
import {
  createPersonalSubstituteInboundDelivery,
  PersonalSubstituteMessageDedupLedger,
} from '../src/core/personal-substitute-inbound.js';

const START = Date.parse('2026-12-29T08:00:00.000Z');
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const APP = 'cli_native_lookback';
const OWNER = { openId: 'ou_owner', unionId: 'on_owner', userId: 'owner-user', name: 'Owner' };
const SCOPES = ['im:chat:read', ...GROUP_MSG_GET_AS_USER_OAUTH_SCOPES, 'im:message.reactions:write_only'];

const cleanups: Array<() => unknown> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** Virtual time: the poller's own sleeps move the clock, so its real cadence,
 * cooldowns and TTLs all run without waiting for them. */
class Clock {
  now = START;
  private waiting?: { until: number; resolve: (elapsed: boolean) => void };

  sleep = (ms: number, signal: AbortSignal): Promise<boolean> => new Promise(resolve => {
    if (signal.aborted) { resolve(false); return; }
    const settle = (elapsed: boolean) => {
      signal.removeEventListener('abort', onAbort);
      this.waiting = undefined;
      resolve(elapsed);
    };
    const onAbort = () => settle(false);
    signal.addEventListener('abort', onAbort, { once: true });
    this.waiting = { until: this.now + ms, resolve: settle };
  });

  async run(ms: number): Promise<void> {
    const end = this.now + ms;
    for (;;) {
      while (!this.waiting) await new Promise(resolve => setImmediate(resolve));
      if (this.waiting.until > end) { this.now = end; return; }
      this.now = this.waiting.until;
      this.waiting.resolve(true);
    }
  }
}

interface FakeMessage {
  id: string; text: string; at: number; sender: string; thread?: string; root?: string; recalled?: true;
}
interface Request { kind: 'chats' | 'read' | 'lookback' | 'thread' | 'probe'; id: string; at: number; pageToken?: string | null }

/** The provider behaviour this feature depends on: a chat lists topic roots but
 * never their replies, and a topic ignores start_time. */
class FakeLark {
  readonly messages = new Map<string, FakeMessage[]>();
  readonly requests: Request[] = [];
  /** A container, or one kind of request for it as `kind:id`. */
  readonly failing = new Set<string>();
  onRequest?: (request: Request) => void;
  /** This topic answers every probe with an empty page and a new token. */
  endless?: string;
  /** A page token fails once as expired, then becomes usable again. */
  readonly invalidPageTokensOnce = new Set<string>();
  /** Requests for these run into the client's timeout. */
  readonly hanging = new Set<string>();
  /** Whatever is posted here does not move these up in the chat order. */
  readonly unranked = new Set<string>();
  /** Keep the chat order as it is, whatever gets posted. */
  frozenOrder?: string[];
  constructor(private readonly clock: Clock) {}

  addChat(chatId: string): void { this.messages.set(chatId, []); }

  post(chatId: string, id: string, text: string, options: { at?: number; root?: string; recalled?: true } = {}): string {
    const list = this.messages.get(chatId)!;
    const root = options.root ? list.find(message => message.id === options.root)! : undefined;
    if (root) root.thread ??= root.id.replace('om_', 'omt_');
    list.push({
      id, text, at: options.at ?? this.clock.now, sender: 'ou_guest',
      ...(options.recalled ? { recalled: true as const } : {}),
      ...(root ? { root: root.id, thread: root.thread } : {}),
    });
    return id;
  }

  activeFirst(): string[] {
    if (this.frozenOrder) return this.frozenOrder;
    const activity = (chatId: string) => this.unranked.has(chatId)
      ? 0 : Math.max(0, ...this.messages.get(chatId)!.map(message => message.at));
    return [...this.messages.keys()].sort((left, right) => activity(right) - activity(left));
  }

  get = async (urlText: string): Promise<{ status: number; json: unknown }> => {
    const url = new URL(urlText);
    const query = url.searchParams;
    const ok = (data: unknown) => ({ status: 200, json: { code: 0, data } });
    if (url.pathname.endsWith('/chats')) {
      this.requests.push({ kind: 'chats', id: '', at: this.clock.now });
      return ok({
        items: this.activeFirst().slice(0, 20).map(chat_id => ({ chat_id, chat_mode: 'group', external: false })),
        has_more: false,
      });
    }
    const id = query.get('container_id')!;
    const inThread = query.get('container_id_type') === 'thread';
    const newestFirst = query.get('sort_type') === 'ByCreateTimeDesc';
    const request: Request = {
      kind: inThread ? (newestFirst ? 'probe' : 'thread') : (newestFirst ? 'lookback' : 'read'),
      id, at: this.clock.now, pageToken: query.get('page_token'),
    };
    this.requests.push(request);
    if (request.pageToken && this.invalidPageTokensOnce.delete(request.pageToken)) {
      return { status: 400, json: { code: 230001, msg: 'expired page token' } };
    }
    if (this.failing.has(id) || this.failing.has(`${request.kind}:${id}`)) return { status: 502, json: {} };
    if (this.hanging.has(id)) {
      this.clock.now += 10 * SECOND;
      throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
    }
    const startAt = inThread ? 0 : Number(query.get('start_time') ?? 0) * SECOND;
    const rows = [...this.messages].flatMap(([chatId, list]) => !inThread && chatId !== id ? [] : list
      .filter(message => message.at <= this.clock.now
        && (inThread ? message.thread === id : !message.root && message.at >= startAt))
      .map(message => ({ chatId, ...message })))
      .sort((left, right) => (newestFirst ? right.at - left.at : left.at - right.at));
    this.onRequest?.(request);
    const offset = Number(request.pageToken ?? 0);
    if (request.kind === 'probe' && id === this.endless) {
      return ok({ items: [], has_more: true, page_token: String(offset + 50) });
    }
    const end = offset + Number(query.get('page_size'));
    return ok({
      items: rows.slice(offset, end).map(message => ({
        message_id: message.id, chat_id: message.chatId, msg_type: 'text', create_time: String(message.at),
        sender: { id: message.sender, id_type: 'open_id', sender_type: 'user' },
        body: { content: JSON.stringify({ text: message.text }) },
        ...(message.recalled ? { deleted: true } : {}),
        ...(message.thread ? { thread_id: message.thread } : {}),
        ...(message.root ? { root_id: message.root, parent_id: message.root } : {}),
      })),
      has_more: end < rows.length,
      ...(end < rows.length ? { page_token: String(end) } : {}),
    });
  };

  count(kind: Request['kind'], id?: string): number {
    return this.requests.filter(request => request.kind === kind && (id === undefined || request.id === id)).length;
  }
}

function setup(options: { baselineAtMs?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-native-lookback-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const clock = new Clock();
  const lark = new FakeLark(clock);
  const store = new PersonalSubstituteNativeP2pStore(dir, 'group');
  const baselineAtMs = options.baselineAtMs ?? START;
  store.ensureOwner(APP, OWNER.openId, 0, baselineAtMs);
  const handled: Array<{ id: string; at: number; anchor: string; prompt: string }> = [];
  const settled = new Set<string>();
  const hooks: { handled?: () => void; botAdded?: (chatId: string) => void } = {};
  const mode = composeEffectiveSubstituteMode(APP, undefined, {
    enabled: true, targetBotAppId: APP, transport: 'platform', targets: [OWNER],
    enableGroup: true, requireMention: false, triggerPrefixes: ['/bot'], replyMode: 'thread',
  });
  const start = () => {
    const handle = async (_data: unknown, ctx: any) => {
      ctx.ingressAdmission.admitted = true;
      handled.push({
        id: ctx.messageId, at: clock.now, anchor: ctx.anchor, prompt: ctx.substituteTrigger.promptText,
      });
      hooks.handled?.();
    };
    const membership = new PersonalSubstituteNativeGroupMembership({
      larkAppId: APP, get: async () => ({ code: 0, data: { items: [], has_more: false } }),
      now: () => clock.now, log: { warn: vi.fn() },
    });
    hooks.botAdded = chatId => membership.noteBotAdded(chatId);
    const poller = new PersonalSubstituteNativeGroupPoller({
      larkAppId: APP,
      readMode: () => mode,
      bot: () => ({ larkAppId: APP, larkAppSecret: 'fixture-secret', brand: 'feishu' }),
      store,
      membership,
      deliver: createPersonalSubstituteInboundDelivery({
        larkAppId: APP, resolveMode: () => mode, ownsSession: () => false,
        handleNewTopic: handle, handleThreadReply: handle,
        admissionDeps: {
          dedup: new PersonalSubstituteMessageDedupLedger(), now: () => clock.now, isKnownOwnerEcho: () => false,
        },
      }) as any,
      get: lark.get as any,
      checkScopes: () => ({ state: 'ready', grantedScopes: SCOPES, missingScopes: [] }),
      resolveToken: async () => ({ accessToken: 'fixture-user-token', scopes: SCOPES }) as any,
      probeCapabilities: async () => ({
        bound: true, endpointDeployed: true, sendAsUserSupported: true, larkUserScopesStatus: 'known',
        userAuthorizedSendAsUser: true, readGroupAsUserSupported: true, readP2pAsUserSupported: true,
      }) as any,
      hasPersistedAdmission: () => false,
      hasPersistedSettlement: (_chat, message) => settled.has(message),
      recordPersistedSettlement: (_chat, message) => { settled.add(message); },
      now: () => clock.now,
      random: () => 0.5,
      sleep: clock.sleep,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    cleanups.push(() => poller.stop());
    poller.start();
    return poller;
  };
  return { clock, lark, store, handled, hooks, start, ids: () => handled.map(entry => entry.id) };
}

/** A root the chat read has already passed, holding a reply that must stay history. */
function passedRoot(lark: FakeLark, chatId: string, name: string): string {
  const root = lark.post(chatId, `om_${name}`, 'an ordinary message', { at: START - 4 * HOUR });
  lark.post(chatId, `om_${name}_latest`, 'a later top-level message', { at: START - HOUR });
  return root;
}

describe('topics opened on old top-level messages', () => {
  it('serves the first reply under a four-hour-old message, then its follow-ups, in the only active chat', async () => {
    const { clock, lark, store, handled, start, ids } = setup({ baselineAtMs: START - 5 * HOUR });
    lark.addChat('oc_only');
    const root = passedRoot(lark, 'oc_only', 'old');
    start();
    await clock.run(5 * MINUTE);
    expect(ids()).toEqual([]);

    const askedAt = clock.now;
    lark.post('oc_only', 'om_first', '/bot first question', { root });
    await clock.run(MINUTE);
    expect(handled).toEqual([{ id: 'om_first', at: expect.any(Number), anchor: root, prompt: 'first question' }]);
    expect(handled[0]!.at - askedAt).toBeLessThanOrEqual(MINUTE);

    lark.post('oc_only', 'om_second', '/bot second question', { root });
    await clock.run(MINUTE);
    expect(ids()).toEqual(['om_first', 'om_second']);
    expect(handled[1]!.anchor).toBe(root);
    await clock.run(HOUR);
    expect(ids()).toEqual(['om_first', 'om_second']);
    expect(store.threadCursor(APP, OWNER.openId, 'oc_only', 'omt_old')?.pendingMessageIds.size).toBe(0);
  });

  /** Four groups keep talking, so a quiet group that gets a topic reply rises
   * only to the middle, where no short timer covers it. */
  async function behindBusyGroups(names: string[]) {
    const env = setup({ baselineAtMs: START - 5 * HOUR });
    const { clock, lark } = env;
    for (let index = 0; index < 12; index += 1) {
      lark.addChat(`oc_busy_${index}`);
      lark.post(`oc_busy_${index}`, `om_busy_${index}`, 'chatter', { at: START - index * MINUTE });
    }
    for (const name of names) {
      lark.addChat(`oc_${name}`);
      passedRoot(lark, `oc_${name}`, name);
    }
    env.start();
    let posted = 0;
    const talk = async (ms: number) => {
      for (const end = clock.now + ms; clock.now < end;) {
        for (let index = 0; index < 4; index += 1) {
          lark.post(`oc_busy_${index}`, `om_talk_${posted += 1}`, 'chatter', { at: clock.now + 1 });
        }
        await clock.run(5 * SECOND);
      }
    };
    // Let every background check pass, so only the rise can explain the next one.
    await talk(3 * MINUTE);
    return { ...env, talk };
  }

  it('reacts to a group that rises without reaching the front', async () => {
    const { clock, lark, handled, talk, ids } = await behindBusyGroups(['low']);
    const askedAt = clock.now;
    lark.post('oc_low', 'om_rise', '/bot question', { root: 'om_low' });
    await talk(MINUTE);
    expect(ids()).toEqual(['om_rise']);
    expect(handled[0]!.at - askedAt).toBeLessThanOrEqual(30 * SECOND);
  }, 30_000);

  it('retries a topic that fails to load without delaying the other groups', async () => {
    const { lark, talk, ids } = await behindBusyGroups(['broken', 'healthy']);
    lark.failing.add('omt_broken');
    lark.post('oc_broken', 'om_ask_broken', '/bot question', { root: 'om_broken' });
    lark.post('oc_healthy', 'om_ask_healthy', '/bot question', { root: 'om_healthy' });
    await talk(20 * SECOND);
    expect(lark.count('probe', 'omt_broken')).toBeGreaterThan(0);
    expect(ids()).toEqual(['om_ask_healthy']);
    lark.failing.clear();
    await talk(MINUTE);
    expect(ids()).toEqual(['om_ask_healthy', 'om_ask_broken']);
  }, 30_000);

  it('does not look back on every round while a conversation keeps polling fast', async () => {
    const { lark, talk } = await behindBusyGroups(['quiet']);
    const before = { rounds: lark.count('chats'), lookbacks: lark.count('lookback') };
    await talk(2 * MINUTE);
    const rounds = lark.count('chats') - before.rounds;
    expect(rounds).toBeGreaterThan(30);
    expect((lark.count('lookback') - before.lookbacks) * 2).toBeLessThan(rounds);
  }, 30_000);

  it('never replays what a topic held before the chat watermark', async () => {
    const { clock, lark, store, start, ids } = setup({ baselineAtMs: START - 5 * HOUR });
    lark.addChat('oc_history');
    const root = passedRoot(lark, 'oc_history', 'history');
    lark.post('oc_history', 'om_stale_trigger', '/bot stale question', { root, at: START - 3 * HOUR });
    // The chat was already read up to its newest message before this start.
    store.registerDiscoveredChats({
      larkAppId: APP, ownerOpenId: OWNER.openId, discoveredAtMs: START - HOUR,
      chats: [{ chatId: 'oc_history', chatMode: 'group', isExternal: false }],
    });
    store.settleMessage(APP, OWNER.openId, 'oc_history', 'om_history_latest', START - HOUR);
    start();
    await clock.run(20 * MINUTE);
    expect(ids()).toEqual([]);
    lark.post('oc_history', 'om_fresh_trigger', '/bot fresh question', { root });
    await clock.run(MINUTE);
    expect(ids()).toEqual(['om_fresh_trigger']);
  });

  it('keeps a reply that a later top-level message pushed the chat watermark past', async () => {
    const { clock, lark, start, ids } = setup({ baselineAtMs: START - 5 * HOUR });
    lark.addChat('oc_busy');
    const root = passedRoot(lark, 'oc_busy', 'busy');
    start();
    await clock.run(5 * MINUTE);
    lark.post('oc_busy', 'om_overtaken', '/bot question', { root });
    lark.post('oc_busy', 'om_newer_top', '/bot newer top-level question', { at: clock.now + 1 });
    await clock.run(MINUTE);
    expect(ids().sort()).toEqual(['om_newer_top', 'om_overtaken']);
  });

  it('keeps the reply that opened a topic on the newest top-level message', async () => {
    const { clock, lark, start, ids } = setup();
    lark.addChat('oc_newest');
    start();
    await clock.run(SECOND);
    const root = lark.post('oc_newest', 'om_newest', 'an ordinary message');
    await clock.run(MINUTE);
    lark.post('oc_newest', 'om_opening_reply', '/bot question', { root });
    await clock.run(MINUTE);
    expect(ids()).toEqual(['om_opening_reply']);
  });

  it('resumes a topic that went dormant without resetting its cursor', async () => {
    const { clock, lark, store, start, ids } = setup({ baselineAtMs: START - 5 * HOUR });
    lark.addChat('oc_dormant');
    const root = passedRoot(lark, 'oc_dormant', 'dormant');
    start();
    await clock.run(MINUTE);
    lark.post('oc_dormant', 'om_before_nap', '/bot one', { root });
    await clock.run(2 * HOUR);
    const watermark = store.threadCursor(APP, OWNER.openId, 'oc_dormant', 'omt_dormant')!.watermarkMs;
    const sweeps = lark.count('thread');
    await clock.run(10 * MINUTE);
    expect(lark.count('thread')).toBe(sweeps);
    expect(store.threadCursor(APP, OWNER.openId, 'oc_dormant', 'omt_dormant')!.watermarkMs).toBe(watermark);
    lark.post('oc_dormant', 'om_after_nap', '/bot two', { root });
    await clock.run(MINUTE);
    expect(ids()).toEqual(['om_before_nap', 'om_after_nap']);
  });

  it('serves every topic when more are answered at once than a chat can track', async () => {
    const { clock, lark, start, ids } = setup({ baselineAtMs: START - 5 * HOUR });
    lark.addChat('oc_many');
    const roots = Array.from({ length: 20 }, (_, index) => {
      const at = START - 4 * HOUR + index * MINUTE;
      const root = lark.post('oc_many', `om_many_${index}`, 'an ordinary message', { at });
      // Several pages long, so a topic stays half-read for some rounds.
      for (let reply = 0; reply < 120; reply += 1) {
        lark.post('oc_many', `om_many_${index}_${reply}`, 'chatter', { at: at + reply * SECOND, root });
      }
      return root;
    });
    lark.post('oc_many', 'om_many_latest', 'a later top-level message', { at: START - HOUR });
    start();
    await clock.run(5 * MINUTE);
    const expected = roots.map((root, index) => lark.post('oc_many', `om_ask_${index}`, `/bot ${index}`, { root }));
    await clock.run(3 * MINUTE);
    expect(ids().sort()).toEqual(expected.sort());
  });

  it('delivers once when the poller restarts right after finding the topic', async () => {
    const { clock, lark, store, start, ids } = setup({ baselineAtMs: START - 5 * HOUR });
    lark.addChat('oc_restart');
    const root = passedRoot(lark, 'oc_restart', 'restart');
    const first = start();
    await clock.run(5 * MINUTE);
    lark.post('oc_restart', 'om_across_restart', '/bot question', { root });
    while (!store.threadCursor(APP, OWNER.openId, 'oc_restart', 'omt_restart')) await clock.run(SECOND);
    await first.stop();
    start();
    await clock.run(20 * MINUTE);
    expect(ids()).toEqual(['om_across_restart']);
  });

  /** Groups in activity order, each with old topics nobody uses any more. */
  function addQuietGroups(lark: FakeLark, groups: number, topics: number): void {
    for (let group = 0; group < groups; group += 1) {
      lark.addChat(`oc_${group}`);
      for (let topic = 0; topic < topics; topic += 1) {
        const at = START - 6 * HOUR + topic * SECOND;
        const root = lark.post(`oc_${group}`, `om_${group}_${topic}`, 'chatter', { at });
        lark.post(`oc_${group}`, `om_${group}_${topic}_reply`, 'chatter', { at: at + HOUR, root });
      }
      lark.post(`oc_${group}`, `om_${group}_latest`, 'chatter', { at: START - HOUR - group * MINUTE });
    }
  }

  it('keeps an unseen reply across a restart after the chat watermark moved past it', async () => {
    const { clock, lark, store, start, ids } = setup({ baselineAtMs: START - 7 * HOUR });
    addQuietGroups(lark, 8, 3);
    const first = start();
    await clock.run(30 * MINUTE);
    lark.failing.add('omt_5_1');
    lark.post('oc_5', 'om_unseen', '/bot question', { root: 'om_5_1' });
    const newer = clock.now + 1;
    lark.post('oc_5', 'om_newer', 'a later top-level message', { at: newer });
    while (store.cursor(APP, OWNER.openId, 'oc_5')!.watermarkMs < newer) await clock.run(SECOND);
    await first.stop();
    expect(ids()).toEqual([]);
    lark.failing.clear();
    start();
    await clock.run(20 * MINUTE);
    expect(ids()).toEqual(['om_unseen']);
    // With every topic checked again, the next start has nothing to go back for.
    expect(store.cursor(APP, OWNER.openId, 'oc_5')!.topicBaselineMs).toBe(newer);
  });

  it('answers what a restart missed, but nothing that is history by then', async () => {
    const { clock, lark, start, ids } = setup({ baselineAtMs: START - 5 * HOUR });
    lark.addChat('oc_down');
    const root = passedRoot(lark, 'oc_down', 'down');
    const first = start();
    await clock.run(5 * MINUTE);
    await first.stop();
    lark.post('oc_down', 'om_missed_reply', '/bot one', { root });
    lark.post('oc_down', 'om_missed_top', '/bot two', { at: clock.now + 1 });
    clock.now += 10 * MINUTE;
    const second = start();
    await clock.run(5 * MINUTE);
    expect(ids().sort()).toEqual(['om_missed_reply', 'om_missed_top']);

    await second.stop();
    lark.post('oc_down', 'om_stale_reply', '/bot three', { root });
    lark.post('oc_down', 'om_stale_top', '/bot four', { at: clock.now + 1 });
    clock.now += 3 * HOUR;
    lark.post('oc_down', 'om_recent_reply', '/bot five', { root, at: clock.now - 5 * MINUTE });
    lark.post('oc_down', 'om_recent_top', '/bot six', { at: clock.now - 4 * MINUTE });
    start();
    await clock.run(20 * MINUTE);
    expect(ids().slice(2).sort()).toEqual(['om_recent_reply', 'om_recent_top']);
  });

  it('finishes a delivery that a crash interrupted, however long the outage was', async () => {
    const { clock, lark, store, start, ids } = setup({ baselineAtMs: START - 5 * HOUR });
    lark.addChat('oc_crash');
    passedRoot(lark, 'oc_crash', 'crash');
    const first = start();
    await clock.run(MINUTE);
    await first.stop();
    // The crash hit between claiming the message and its outcome.
    store.claimMessage(APP, OWNER.openId, 'oc_crash', lark.post('oc_crash', 'om_claimed', '/bot question'));
    clock.now += 3 * HOUR;
    start();
    await clock.run(MINUTE);
    expect(ids()).toEqual(['om_claimed']);
    expect(store.cursor(APP, OWNER.openId, 'oc_crash')!.pendingMessageIds.size).toBe(0);
  });

  it('finishes a topic delivery that a crash interrupted, but no other question from that time', async () => {
    const { clock, lark, store, start, ids } = setup({ baselineAtMs: START - 5 * HOUR });
    lark.addChat('oc_crash');
    const root = passedRoot(lark, 'oc_crash', 'crash');
    const first = start();
    await clock.run(MINUTE);
    lark.post('oc_crash', 'om_before', '/bot one', { root });
    await clock.run(MINUTE);
    await first.stop();
    store.claimThreadMessage(APP, OWNER.openId, 'oc_crash', 'omt_crash',
      lark.post('oc_crash', 'om_claimed', '/bot two', { root }));
    lark.post('oc_crash', 'om_expired', '/bot three', { root, at: clock.now + 1 });
    clock.now += 3 * HOUR;
    start();
    await clock.run(5 * MINUTE);
    expect(ids()).toEqual(['om_before', 'om_claimed']);
    expect(store.threadCursor(APP, OWNER.openId, 'oc_crash', 'omt_crash')!.pendingMessageIds.size).toBe(0);
  });

  it('is done with a claimed topic reply that was recalled during the outage', async () => {
    const { clock, lark, store, start, ids } = setup({ baselineAtMs: START - 5 * HOUR });
    lark.addChat('oc_crash');
    const root = passedRoot(lark, 'oc_crash', 'crash');
    const first = start();
    await clock.run(MINUTE);
    lark.post('oc_crash', 'om_before', '/bot one', { root });
    await clock.run(MINUTE);
    await first.stop();
    store.claimThreadMessage(APP, OWNER.openId, 'oc_crash', 'omt_crash',
      lark.post('oc_crash', 'om_claimed', '/bot two', { root, recalled: true }));
    clock.now += MINUTE;
    start();
    await clock.run(MINUTE);
    expect(ids()).toEqual(['om_before']);
    expect(store.threadCursor(APP, OWNER.openId, 'oc_crash', 'omt_crash')!.pendingMessageIds.size).toBe(0);
  });

  it.each([
    'a claimed message', 'a claimed message behind recalled ones', 'a claimed message that was recalled',
    'a half-read page chain',
  ])(
    'answers new questions right after a long outage that began with %s', async interrupted => {
      const { clock, lark, store, handled, start, ids } = setup({ baselineAtMs: START - HOUR });
      lark.addChat('oc_busy');
      const first = start();
      await clock.run(MINUTE);
      await first.stop();
      const downAt = clock.now;
      const claimed = interrupted !== 'a half-read page chain';
      if (interrupted.endsWith('behind recalled ones')) {
        for (let gone = 0; gone < 25; gone += 1) lark.post('oc_busy', `om_gone_${gone}`, 'gone', { recalled: true });
      }
      if (claimed) {
        store.claimMessage(APP, OWNER.openId, 'oc_busy', lark.post('oc_busy', 'om_claimed', '/bot one', {
          ...(interrupted.endsWith('was recalled') ? { recalled: true } : {}),
        }));
      } else {
        store.commitPage({
          larkAppId: APP, ownerOpenId: OWNER.openId, chatId: 'oc_busy',
          nextPageToken: '10', startTimeSec: Math.floor(downAt / SECOND),
        });
      }
      for (let index = 1; index <= 1_500; index += 1) {
        lark.post('oc_busy', `om_backlog_${index}`, index === 1 ? '/bot expired' : 'chatter', {
          at: downAt + index * 28 * SECOND,
        });
      }
      clock.now += 12 * HOUR;
      start();
      await clock.run(30 * SECOND);
      const askedAt = clock.now;
      lark.post('oc_busy', 'om_fresh', '/bot two');
      await clock.run(10 * MINUTE);
      expect(ids()).toEqual([...(claimed && !interrupted.endsWith('was recalled') ? ['om_claimed'] : []), 'om_fresh']);
      expect(handled.at(-1)!.at - askedAt).toBeLessThanOrEqual(MINUTE);
      expect(store.cursor(APP, OWNER.openId, 'oc_busy')!.pendingMessageIds.size).toBe(0);
    }, 30_000);

  it('reaches a new reply at the end of a very long topic before it is too old', async () => {
    const { clock, lark, handled, start, ids } = setup({ baselineAtMs: START - 7 * HOUR });
    lark.addChat('oc_epic');
    const root = passedRoot(lark, 'oc_epic', 'epic');
    for (let reply = 0; reply < 7_000; reply += 1) {
      lark.post('oc_epic', `om_epic_${reply}`, 'chatter', { root, at: START - 3 * HOUR + reply });
    }
    start();
    await clock.run(20 * MINUTE);
    const askedAt = clock.now;
    lark.post('oc_epic', 'om_last', '/bot question', { root });
    await clock.run(40 * MINUTE);
    expect(ids()).toEqual(['om_last']);
    expect(handled[0]!.at - askedAt).toBeLessThanOrEqual(5 * MINUTE);
  }, 30_000);

  it('restores fast draining from a durable topic continuation when its root can no longer help', async () => {
    const { clock, lark, store, handled, start, ids } = setup({ baselineAtMs: START - HOUR });
    lark.addChat('oc_continuation_restart');
    const root = passedRoot(lark, 'oc_continuation_restart', 'continuation_restart');
    for (let reply = 0; reply < 7_000; reply += 1) {
      lark.post('oc_continuation_restart', `om_continuation_old_${reply}`, 'gone', {
        root, at: START - 3 * HOUR + reply, recalled: true,
      });
    }
    lark.post('oc_continuation_restart', 'om_continuation_fresh', '/bot question', { root, at: START - 5 * MINUTE });
    // Once the root is outside the newest page, a restarted poller has neither
    // its old awaitedThreads marker nor a lookback root that can restore it.
    for (let index = 0; index < 60; index += 1) {
      lark.post('oc_continuation_restart', `om_continuation_over_${index}`, 'chatter', { at: START - 4 * MINUTE + index });
    }
    store.registerDiscoveredChats({
      larkAppId: APP, ownerOpenId: OWNER.openId, discoveredAtMs: START - HOUR,
      chats: [{ chatId: 'oc_continuation_restart', chatMode: 'group', isExternal: false }],
    });
    store.registerDiscoveredThreads({
      larkAppId: APP, ownerOpenId: OWNER.openId, chatId: 'oc_continuation_restart',
      threads: [{ threadId: 'omt_continuation_restart', rootMessageId: root,
        baselineAtMs: START - HOUR, activeAtMs: START - HOUR }],
    });
    store.commitThreadPage({
      larkAppId: APP, ownerOpenId: OWNER.openId, chatId: 'oc_continuation_restart', threadId: 'omt_continuation_restart',
      nextPageToken: '50', startTimeSec: Math.floor((START - HOUR) / SECOND), polledAtMs: START - HOUR,
    });
    start();
    await clock.run(20 * MINUTE);
    expect(ids()).toEqual(['om_continuation_fresh']);
    expect(handled[0]!.at - START).toBeLessThanOrEqual(5 * MINUTE);
  }, 30_000);

  it('hands over in the middle of a topic when the Bot joins the group', async () => {
    const { clock, lark, hooks, start, ids } = setup({ baselineAtMs: START - 5 * HOUR });
    lark.addChat('oc_joined');
    const root = passedRoot(lark, 'oc_joined', 'joined');
    start();
    await clock.run(5 * MINUTE);
    lark.post('oc_joined', 'om_ours', '/bot one', { root });
    lark.post('oc_joined', 'om_theirs', '/bot two', { root, at: clock.now + 1 });
    hooks.handled = () => hooks.botAdded!('oc_joined');
    await clock.run(5 * MINUTE);
    expect(ids()).toEqual(['om_ours']);
  });

  it('serves the other topics of a group where one always has another page', async () => {
    const { clock, lark, start, ids } = setup({ baselineAtMs: START - 5 * HOUR });
    lark.addChat('oc_endless');
    const endless = passedRoot(lark, 'oc_endless', 'endless');
    const normal = lark.post('oc_endless', 'om_normal', 'an ordinary message', { at: START - 3 * HOUR });
    lark.post('oc_endless', 'om_endless_reply', 'chatter', { root: endless });
    lark.endless = 'omt_endless';
    start();
    await clock.run(10 * MINUTE);
    lark.post('oc_endless', 'om_normal_ask', '/bot question', { root: normal });
    await clock.run(5 * MINUTE);
    expect(ids()).toEqual(['om_normal_ask']);
  });

  it('keeps an unseen reply across capacity eviction, rediscovery and a restart', async () => {
    const { clock, lark, store, start, ids } = setup({ baselineAtMs: START - 7 * HOUR });
    addQuietGroups(lark, 8, 3);
    const first = start();
    await clock.run(30 * MINUTE);
    lark.failing.add('omt_5_1');
    lark.post('oc_5', 'om_unseen_after_eviction', '/bot question', { root: 'om_5_1' });
    const newer = clock.now + 1;
    lark.post('oc_5', 'om_newer_before_eviction', 'a later top-level message', { at: newer });
    while (store.cursor(APP, OWNER.openId, 'oc_5')!.watermarkMs < newer) await clock.run(SECOND);
    const capacity = Array.from({ length: 200 }, (_, index) => ({
      chatId: `oc_capacity_${index}`, chatMode: 'group' as const, isExternal: false,
    }));
    store.registerDiscoveredChats({
      larkAppId: APP, ownerOpenId: OWNER.openId, discoveredAtMs: newer + SECOND, chats: capacity,
    });
    expect(store.cursor(APP, OWNER.openId, 'oc_5')).toBeUndefined();
    while (!store.cursor(APP, OWNER.openId, 'oc_5')) await clock.run(SECOND);
    await first.stop();
    expect(ids()).toEqual([]);
    lark.failing.clear();
    start();
    await clock.run(20 * MINUTE);
    expect(ids()).toEqual(['om_unseen_after_eviction']);
    expect(store.cursor(APP, OWNER.openId, 'oc_5')!.topicBaselineMs).toBe(newer);
  }, 30_000);

  it('still checks the front group after others push it down', async () => {
    const { clock, lark, start, ids } = setup({ baselineAtMs: START - 7 * HOUR });
    addQuietGroups(lark, 8, 12);
    start();
    await clock.run(40 * MINUTE);
    const listed = lark.count('lookback', 'oc_0');
    while (lark.count('lookback', 'oc_0') === listed) await clock.run(SECOND);
    await clock.run(SECOND);
    // Of the topics it did not take, the one whose turn comes last.
    const checked = lark.requests.filter(request => request.kind === 'probe' && /^omt_0_(?!11$)/.test(request.id));
    lark.post('oc_0', 'om_sunk', '/bot question', { root: checked.at(-1)!.id.replace('omt_', 'om_') });
    await clock.run(4 * SECOND);
    for (let group = 1; group < 5; group += 1) lark.post(`oc_${group}`, `om_over_${group}`, 'chatter');
    await clock.run(5 * MINUTE);
    expect(ids()).toEqual(['om_sunk']);
  }, 30_000);

  it('serves the front group soon after a start, before every other group is checked', async () => {
    const { clock, lark, start, ids } = setup({ baselineAtMs: START - 7 * HOUR });
    addQuietGroups(lark, 20, 30);
    start();
    await clock.run(90 * SECOND);
    // Under a message that had no topic when the group was first checked.
    lark.post('oc_0', 'om_early', '/bot question', { root: 'om_0_latest' });
    await clock.run(2 * MINUTE);
    expect(ids()).toEqual(['om_early']);
  }, 30_000);

  /** Groups that keep rising because of a busy topic the lookback cannot see:
   * its root is no longer among the listed messages. */
  async function unexplainedRises(rising: number[], topics: number, talking?: string) {
    const env = setup({ baselineAtMs: START - 7 * HOUR });
    const { clock, lark } = env;
    addQuietGroups(lark, 7, topics);
    for (const group of rising) {
      lark.post(`oc_${group}`, `om_buried_${group}`, 'chatter', { at: START - 7 * HOUR + 1 });
      for (let filler = 0; filler < 50; filler += 1) {
        lark.post(`oc_${group}`, `om_filler_${group}_${filler}`, 'chatter', { at: START - 7 * HOUR + 2 + filler });
      }
    }
    env.start();
    await clock.run(10 * MINUTE);
    let turn = 0;
    /** Another group rises in every chat listing. */
    const rise = async (ms: number) => {
      for (const end = clock.now + ms; clock.now < end; turn += 1) {
        const group = rising[turn % rising.length]!;
        lark.post(`oc_${group}`, `om_hot_${turn}`, 'chatter', { root: `om_buried_${group}` });
        // An ordinary conversation keeps the polling at its fastest.
        if (talking) lark.post(talking, `om_talk_${turn}`, 'chatter');
        for (const seen = lark.count('chats'); lark.count('chats') === seen;) await clock.run(SECOND);
      }
    };
    const spent = (from: number, until: number) => lark.requests.filter(request =>
      request.at >= from && request.at < until && (request.kind === 'lookback' || request.kind === 'probe')).length;
    return { ...env, rise, spent };
  }

  it('bounds its requests while many groups rise, and still serves the others', async () => {
    const { clock, lark, rise, spent, handled } = await unexplainedRises([1, 2, 3, 4], 45, 'oc_5');
    const startedAt = clock.now;
    await rise(3 * MINUTE);
    // An ordinary message explains why this group rose, so it has no priority.
    lark.post('oc_6', 'om_plain', 'chatter', { at: clock.now + 1 });
    lark.post('oc_6', 'om_meanwhile', '/bot question', { root: 'om_6_44' });
    await rise(3 * MINUTE);
    expect(handled.map(entry => entry.id)).toEqual(['om_meanwhile']);
    // One a second on average, on top of the first burst.
    expect(spent(startedAt, startedAt + 3 * MINUTE)).toBeLessThanOrEqual(3 * 60 + 40);
  }, 60_000);

  it('still gets to a group the order says nothing about while others keep needing it', async () => {
    const { clock, lark, start, ids } = setup({ baselineAtMs: START - 7 * HOUR });
    addQuietGroups(lark, 10, 45);
    start();
    await clock.run(12 * MINUTE);
    lark.unranked.add('oc_9');
    lark.post('oc_9', 'om_silent', '/bot question', { root: 'om_9_3' });
    // Old topics keep coming back to life everywhere else.
    for (let turn = 0; turn < 300; turn += 1) {
      const group = turn % 9;
      lark.post(`oc_${group}`, `om_revived_${turn}`, 'chatter', { root: `om_${group}_${(turn * 7) % 45}` });
      await clock.run(5 * SECOND);
    }
    expect(ids()).toEqual(['om_silent']);
  }, 60_000);

  it('answers in a rising group quickly although routine checks never end', async () => {
    const { clock, lark, handled, start } = setup({ baselineAtMs: START - 7 * HOUR });
    addQuietGroups(lark, 20, 30);
    start();
    await clock.run(30 * MINUTE);
    const waits: number[] = [];
    for (const group of [19, 18, 17]) {
      const askedAt = clock.now;
      const id = lark.post(`oc_${group}`, `om_rising_${group}`, '/bot question', { root: `om_${group}_${(19 - group) * 4}` });
      await clock.run(5 * MINUTE);
      waits.push((handled.find(entry => entry.id === id)?.at ?? Number.POSITIVE_INFINITY) - askedAt);
    }
    expect(waits.sort((left, right) => left - right)[1]).toBeLessThanOrEqual(30 * SECOND);
  }, 60_000);

  it('looks less often once looking has proven useless', async () => {
    const { clock, rise, spent } = await unexplainedRises([1, 2], 25);
    const startedAt = clock.now;
    await rise(12 * MINUTE);
    const first = spent(startedAt, startedAt + 3 * MINUTE);
    const last = spent(startedAt + 9 * MINUTE, startedAt + 12 * MINUTE);
    expect(last).toBeLessThan(first * 0.75);
  }, 60_000);

  it('reacts at full speed to a topic question in a group that was busy with ordinary messages', async () => {
    const { clock, lark, start, ids } = setup({ baselineAtMs: START - 7 * HOUR });
    addQuietGroups(lark, 6, 25);
    start();
    await clock.run(12 * MINUTE);
    for (let turn = 0; turn < 24; turn += 1) {
      lark.post(`oc_${3 + turn % 2}`, `om_chatter_${turn}`, 'chatter');
      await clock.run(15 * SECOND);
    }
    lark.post('oc_3', 'om_elsewhere', 'chatter');
    await clock.run(30 * SECOND);
    lark.post('oc_4', 'om_after_chatter', '/bot question', { root: 'om_4_8' });
    await clock.run(15 * SECOND);
    expect(ids()).toEqual(['om_after_chatter']);
  }, 30_000);

  it('finds the question even when the chat order never shows it', async () => {
    const { clock, lark, start, ids } = setup({ baselineAtMs: START - 7 * HOUR });
    addQuietGroups(lark, 8, 3);
    lark.frozenOrder = lark.activeFirst();
    start();
    await clock.run(12 * MINUTE);
    lark.post('oc_6', 'om_unranked', '/bot question', { root: 'om_6_0' });
    await clock.run(12 * MINUTE);
    expect(ids()).toEqual(['om_unranked']);
  });

  it('answers in any of many topics before the question is too old, without help from the chat order', async () => {
    const { clock, lark, start, ids } = setup({ baselineAtMs: START - 7 * HOUR });
    addQuietGroups(lark, 8, 45);
    lark.frozenOrder = lark.activeFirst();
    start();
    await clock.run(30 * MINUTE);
    const asked: string[] = [];
    for (let turn = 0; turn < 16; turn += 1) {
      const group = (turn * 7) % 8;
      asked.push(lark.post(`oc_${group}`, `om_q_${turn}`, '/bot question', { root: `om_${group}_${(turn * 11) % 45}` }));
      await clock.run(4 * MINUTE);
    }
    await clock.run(30 * MINUTE);
    expect(ids().sort()).toEqual(asked.sort());
  }, 60_000);

  it('keeps another chat fallback runnable while a full chat has a queued sweep', () => {
    const lookback = new NativeGroupThreadLookback();
    const window = ['oc_full', 'oc_front_1', 'oc_front_2', 'oc_front_3', 'oc_quiet'];
    lookback.observe(window, () => 0);
    lookback.noteListed('oc_full', {
      now: 0, watermarkMs: 0,
      roots: [{ threadId: 'omt_waiting', rootMessageId: 'om_waiting', createdAtMs: 0 }],
      polled: new Set(), backingOff: () => false,
    });
    lookback.observe(window, () => 0);
    const now = 20 * MINUTE;
    // The full chat cannot provide a probe; its queued sweep must not disable
    // the frozen-order chat's independent background fallback.
    expect(lookback.takeProbe(now, chatId => chatId !== 'oc_full')).toBeUndefined();
    expect(lookback.takeDueChats(now, 10, chatId => chatId === 'oc_quiet')).toEqual(['oc_quiet']);
  });

  it('looks again at the usual pace after the clock was set back', () => {
    const lookback = new NativeGroupThreadLookback();
    const look = (now: number) => {
      lookback.observe(['oc_front'], () => START);
      const due = lookback.takeDueChats(now, 1, () => true);
      for (const chatId of due) {
        lookback.noteListed(chatId, { now, watermarkMs: START, roots: [], polled: new Set(), backingOff: () => false });
      }
      return due.length;
    };
    look(START);
    expect(look(START + SECOND)).toBe(1);
    expect(look(START - 8 * HOUR)).toBe(1);
    expect(look(START - 8 * HOUR + SECOND)).toBe(0);
  });

  it('keeps an incomplete thread floor when its root leaves the newest page', () => {
    const { store } = setup({ baselineAtMs: 0 });
    store.registerDiscoveredChats({
      larkAppId: APP, ownerOpenId: OWNER.openId, discoveredAtMs: 0,
      chats: [{ chatId: 'oc_disappearing', chatMode: 'group', isExternal: false }],
    });
    store.settleMessage(APP, OWNER.openId, 'oc_disappearing', 'om_top_100', 100, { holdTopicBaseline: true });
    const lookback = new NativeGroupThreadLookback();
    lookback.observe(['oc_disappearing'], () => store.cursor(APP, OWNER.openId, 'oc_disappearing')?.topicBaselineMs);
    lookback.observe(['oc_disappearing'], () => store.cursor(APP, OWNER.openId, 'oc_disappearing')?.topicBaselineMs);
    lookback.noteListed('oc_disappearing', {
      now: 0, watermarkMs: 100,
      roots: [{ threadId: 'omt_old', rootMessageId: 'om_old', createdAtMs: 0 }],
      polled: new Set(), backingOff: () => false,
    });
    const probe = lookback.takeProbe(0, () => true)!;
    lookback.noteProbeContinuation(probe, 'next-page', ['next-page'], 100);
    lookback.noteProbed(probe, { now: 0, watermarkMs: 100, newestAtMs: 0, found: false, coveredBaseline: false });
    store.settleMessage(APP, OWNER.openId, 'oc_disappearing', 'om_top_200', 200, { holdTopicBaseline: true });
    lookback.noteListed('oc_disappearing', {
      now: 1, watermarkMs: 200, roots: [], polled: new Set(), backingOff: () => false,
    });
    const progress = lookback.takeProgress();
    store.advanceTopicBaselines(APP, OWNER.openId, progress);
    expect(progress).toEqual([]);
    expect(store.cursor(APP, OWNER.openId, 'oc_disappearing')!.topicBaselineMs).toBe(0);
    const resumed = lookback.takeProbe(1, () => true)!;
    expect(resumed).toMatchObject({ threadId: 'omt_old', pageToken: 'next-page' });
    lookback.noteProbeContinuation(resumed, 'third-page', ['next-page', 'third-page'], 200);
    lookback.noteProbed(resumed, { now: 2, watermarkMs: 200, newestAtMs: 0, found: false, coveredBaseline: true });
    store.advanceTopicBaselines(APP, OWNER.openId, lookback.takeProgress());
    expect(store.cursor(APP, OWNER.openId, 'oc_disappearing')!.topicBaselineMs).toBe(100);
  });

  it('keeps a newly owed topic whose root leaves before its probe, for a bounded catch-up window', () => {
    const lookback = new NativeGroupThreadLookback();
    lookback.observe(['oc_question', 'oc_other'], () => 0);
    lookback.observe(['oc_question', 'oc_other'], () => 0);
    lookback.noteListed('oc_question', {
      now: 0, watermarkMs: 0,
      roots: [{ threadId: 'omt_old', rootMessageId: 'om_old', createdAtMs: 0 }],
      polled: new Set(), backingOff: () => false,
    });
    const initial = lookback.takeProbe(0, () => true)!;
    lookback.noteProbed(initial, { now: 0, watermarkMs: 0, newestAtMs: 0, found: false, coveredBaseline: true });
    lookback.observe(['oc_other', 'oc_question'], () => 0);
    const missingAt = 30_000;
    lookback.noteListed('oc_question', {
      now: missingAt, watermarkMs: missingAt, roots: [], polled: new Set(), backingOff: () => false,
    });
    expect(lookback.takeProbe(missingAt, () => true)).toMatchObject({ threadId: 'omt_old', baselineAtMs: 0 });
    expect(lookback.takeProgress()).toEqual([]);

    // The probe never concluded. Retention must nevertheless expire rather than
    // recreating the unbounded backlog that the root-page pruning was meant to fix.
    // Expiry must run even while a non-empty queue prevents another listing.
    expect(lookback.takeProbe(missingAt + 24 * HOUR, () => true)).toBeUndefined();
    expect(lookback.takeProgress()).toHaveLength(1);
  });

  it('keeps a found handoff baseline until the ordinary reader owns the topic', () => {
    const { store } = setup({ baselineAtMs: 0 });
    store.registerDiscoveredChats({
      larkAppId: APP, ownerOpenId: OWNER.openId, discoveredAtMs: 0,
      chats: [{ chatId: 'oc_found_handoff', chatMode: 'group', isExternal: false }],
    });
    store.settleMessage(APP, OWNER.openId, 'oc_found_handoff', 'om_top_1', 1, { holdTopicBaseline: true });
    const root = { threadId: 'omt_old', rootMessageId: 'om_old', createdAtMs: 0 };
    const lookback = new NativeGroupThreadLookback();
    lookback.observe(['oc_found_handoff'], () => store.cursor(APP, OWNER.openId, 'oc_found_handoff')?.topicBaselineMs);
    lookback.observe(['oc_found_handoff'], () => store.cursor(APP, OWNER.openId, 'oc_found_handoff')?.topicBaselineMs);
    lookback.noteListed('oc_found_handoff', {
      now: 1, watermarkMs: 1, roots: [root], polled: new Set(), backingOff: () => false,
    });
    const probe = lookback.takeProbe(1, () => true)!;
    store.settleMessage(APP, OWNER.openId, 'oc_found_handoff', 'om_top_2', 2, { holdTopicBaseline: true });
    lookback.noteListed('oc_found_handoff', {
      now: 2, watermarkMs: 2, roots: [], polled: new Set(), backingOff: () => false,
    });
    lookback.noteProbed(probe, { now: 2, watermarkMs: 2, newestAtMs: 2, found: true, coveredBaseline: true });

    // The ordinary ascending reader has not delivered the found reply yet. A
    // scheduler-only prune must not advance the durable floor past that reply.
    lookback.takeProbe(2, () => true);
    store.advanceTopicBaselines(APP, OWNER.openId, lookback.takeProgress());

    // Recreate the scheduler after the dormant cursor TTL, with the root visible
    // again. Recovery still needs the original floor, not the post-find chat watermark.
    const restarted = new NativeGroupThreadLookback();
    restarted.observe(['oc_found_handoff'], () => store.cursor(APP, OWNER.openId, 'oc_found_handoff')?.topicBaselineMs);
    restarted.observe(['oc_found_handoff'], () => store.cursor(APP, OWNER.openId, 'oc_found_handoff')?.topicBaselineMs);
    restarted.noteListed('oc_found_handoff', {
      now: 16 * MINUTE, watermarkMs: 16 * MINUTE, roots: [root], polled: new Set(), backingOff: () => false,
    });
    expect(restarted.takeProbe(16 * MINUTE, () => true)?.baselineAtMs).toBe(0);
  });

  it('stops chasing a topic that never loads', async () => {
    const { clock, lark, start } = setup({ baselineAtMs: START - 7 * HOUR });
    addQuietGroups(lark, 8, 3);
    start();
    await clock.run(12 * MINUTE);
    lark.failing.add('omt_6_1');
    lark.post('oc_6', 'om_never_loads', '/bot question', { root: 'om_6_1' });
    for (const group of [0, 1, 2, 3, 4]) lark.post(`oc_${group}`, `om_on_top_${group}`, 'chatter', { at: clock.now + 1 });
    await clock.run(40 * MINUTE);
    const before = lark.count('lookback', 'oc_6');
    await clock.run(30 * MINUTE);
    // Only the routine check is left, as for any other quiet group.
    expect(lark.count('lookback', 'oc_6') - before).toBeLessThanOrEqual(4);
  });

  it('serves a whole batch of answers soon after finding the first', async () => {
    const { clock, lark, start, ids } = setup({ baselineAtMs: START - 7 * HOUR });
    addQuietGroups(lark, 1, 45);
    start();
    await clock.run(12 * MINUTE);
    const asked = Array.from({ length: 9 }, (_, index) =>
      lark.post('oc_0', `om_ask_${index}`, '/bot question', { root: `om_0_${index * 5}` }));
    await clock.run(2 * MINUTE);
    expect(ids().sort()).toEqual(asked);
  }, 30_000);

  it('finds a question beyond one probe round after the watermark moves and the poller restarts', async () => {
    const { clock, lark, store, start, ids } = setup({ baselineAtMs: START - 5 * HOUR });
    lark.addChat('oc_recalled');
    const root = passedRoot(lark, 'oc_recalled', 'recalled');
    const first = start();
    await clock.run(5 * MINUTE);
    lark.failing.add('omt_recalled');
    lark.post('oc_recalled', 'om_hidden', '/bot question', { root });
    for (let reply = 1; reply <= 400; reply += 1) {
      lark.post('oc_recalled', `om_gone_${reply}`, 'gone', { root, at: clock.now + reply, recalled: true });
    }
    const newer = clock.now + 401;
    lark.post('oc_recalled', 'om_recalled_newer_top', 'a later top-level message', { at: newer });
    while (store.cursor(APP, OWNER.openId, 'oc_recalled')!.watermarkMs < newer) await clock.run(SECOND);
    await first.stop();
    expect(ids()).toEqual([]);
    lark.failing.clear();
    start();
    await clock.run(20 * MINUTE);
    expect(ids()).toEqual(['om_hidden']);
  }, 30_000);

  it('restarts from the first page after an expired continuation', async () => {
    const { clock, lark, start, ids } = setup({ baselineAtMs: START - 5 * HOUR });
    lark.addChat('oc_expired');
    const root = passedRoot(lark, 'oc_expired', 'expired');
    start();
    await clock.run(5 * MINUTE);
    lark.post('oc_expired', 'om_after_expired', '/bot question', { root });
    for (let reply = 1; reply <= 60; reply += 1) {
      lark.post('oc_expired', `om_expired_gone_${reply}`, 'gone', { root, at: clock.now + reply, recalled: true });
    }
    lark.invalidPageTokensOnce.add('50');
    await clock.run(20 * MINUTE);
    expect(ids()).toEqual(['om_after_expired']);
    const probes = lark.requests.filter(request => request.kind === 'probe' && request.id === 'omt_expired');
    const expired = probes.findIndex(request => request.pageToken === '50');
    expect(expired).toBeGreaterThanOrEqual(0);
    expect(probes[expired + 1]?.pageToken ?? null).toBeNull();
  }, 30_000);

  it('charges every recalled-topic page against the per-round request budget', async () => {
    const { clock, lark, start } = setup({ baselineAtMs: START - 7 * HOUR });
    for (const group of [0, 1]) {
      lark.addChat(`oc_${group}`);
      for (let topic = 0; topic < 8; topic += 1) {
        lark.post(`oc_${group}`, `om_${group}_${topic}`, 'chatter', { at: START - 4 * HOUR + topic * SECOND });
      }
      lark.post(`oc_${group}`, `om_${group}_latest`, 'chatter', { at: START - HOUR - group * MINUTE });
    }
    lark.post('oc_1', 'om_initial_front', 'chatter', { at: START });
    start();
    await clock.run(12 * MINUTE);
    for (let topic = 0; topic < 8; topic += 1) {
      for (let reply = 0; reply < 1_000; reply += 1) {
        lark.post('oc_0', `om_recalled_${topic}_${reply}`, 'gone', { root: `om_0_${topic}`, recalled: true });
      }
    }
    const from = lark.requests.length;
    await clock.run(MINUTE);
    const probes = lark.requests.slice(from).filter(request => request.kind === 'probe');
    const rounds = new Map<number, number>();
    for (const request of probes) {
      rounds.set(request.at, (rounds.get(request.at) ?? 0) + 1);
    }
    expect(rounds.size).toBeGreaterThan(0);
    expect(Math.max(...rounds.values())).toBeLessThanOrEqual(16);
    expect(probes.length).toBeLessThanOrEqual(40 + 60);
  }, 30_000);

  it('keeps a reply posted while the recalled ones were being paged', async () => {
    const { clock, lark, start, ids } = setup({ baselineAtMs: START - 5 * HOUR });
    lark.addChat('oc_recalled');
    const root = passedRoot(lark, 'oc_recalled', 'recalled');
    start();
    await clock.run(5 * MINUTE);
    // More pages than one round reads, so the chat moves on in between.
    for (let reply = 1; reply <= 900; reply += 1) {
      lark.post('oc_recalled', `om_gone_${reply}`, 'gone', { root, at: clock.now + reply, recalled: true });
    }
    lark.onRequest = ({ kind }) => {
      if (kind !== 'probe') return;
      lark.onRequest = undefined;
      lark.post('oc_recalled', 'om_meanwhile', '/bot question', { root, at: clock.now + 1 });
      lark.post('oc_recalled', 'om_above', 'a later top-level message', { at: clock.now + 2 });
    };
    await clock.run(5 * MINUTE);
    expect(lark.onRequest).toBeUndefined();
    expect(ids()).toEqual(['om_meanwhile']);
  });

  it('reads no further back in a long topic than it has to', async () => {
    const { clock, lark, start } = setup({ baselineAtMs: START - 5 * HOUR });
    lark.addChat('oc_long');
    const root = passedRoot(lark, 'oc_long', 'long');
    for (let reply = 0; reply < 300; reply += 1) {
      lark.post('oc_long', `om_long_${reply}`, 'chatter', { root, at: START - 3 * HOUR + reply });
    }
    start();
    await clock.run(20 * MINUTE);
    expect(lark.count('lookback')).toBeGreaterThan(1);
    expect(lark.count('probe')).toBeLessThanOrEqual(lark.count('lookback'));
  });

  /** A question in a topic that cannot be read while its root is pushed out of
   * the newest messages. */
  async function unreadableTopicScrolledAway() {
    const env = setup({ baselineAtMs: START - 5 * HOUR });
    const { clock, lark } = env;
    lark.addChat('oc_scrolled');
    const root = passedRoot(lark, 'oc_scrolled', 'scrolled');
    env.start();
    await clock.run(5 * MINUTE);
    lark.failing.add('omt_scrolled');
    lark.post('oc_scrolled', 'om_unread', '/bot question', { root });
    const probes = lark.count('probe');
    while (lark.count('probe') === probes) await clock.run(SECOND);
    for (let index = 0; index < 50; index += 1) lark.post('oc_scrolled', `om_over_${index}`, 'chatter');
    await clock.run(30 * SECOND);
    return env;
  }

  it('finds the question once the topic can be read again, although its root has scrolled away', async () => {
    const { clock, lark, ids } = await unreadableTopicScrolledAway();
    lark.failing.clear();
    await clock.run(5 * MINUTE);
    expect(ids()).toEqual(['om_unread']);
  });

  it('gives up on a topic that stays unreadable after its root has scrolled away', async () => {
    const { clock, lark } = await unreadableTopicScrolledAway();
    await clock.run(30 * MINUTE);
    const probes = lark.count('probe');
    for (let turn = 0; turn < 30; turn += 1) {
      lark.post('oc_scrolled', `om_later_${turn}`, 'chatter');
      await clock.run(MINUTE);
    }
    expect(lark.count('probe')).toBe(probes);
  });

  it('stops probing rolled-off topics after their bounded catch-up retention expires', async () => {
    const { clock, lark, start } = setup({ baselineAtMs: START - 7 * HOUR });
    addQuietGroups(lark, 2, 50);
    start();
    await clock.run(12 * MINUTE);
    // A lively group: every topic is replaced by newer ones, and the order of
    // the groups changes all the time.
    for (let turn = 0; turn < 100; turn += 1) {
      lark.post(`oc_${turn % 2}`, `om_newer_${turn}`, 'chatter');
      await clock.run(20 * SECOND);
    }
    // Newly owed rolled-off topics get a bounded chance to finish their first
    // probe. Once that lease expires, even a still-nonempty queue cannot keep
    // producing requests without another listing.
    await clock.run(40 * MINUTE);
    const from = lark.requests.length;
    await clock.run(20 * MINUTE);
    expect(lark.requests.slice(from).filter(request => request.kind === 'probe')).toEqual([]);
  }, 30_000);

  it('keeps checking other groups while one has no room for another topic', async () => {
    const { clock, lark, store, start, ids } = setup({ baselineAtMs: START - 7 * HOUR });
    addQuietGroups(lark, 8, 12);
    lark.frozenOrder = lark.activeFirst();
    start();
    await clock.run(12 * MINUTE);
    for (let topic = 0; topic < 12; topic += 1) {
      lark.failing.add(`thread:omt_4_${topic}`);
      lark.post('oc_4', `om_stuck_${topic}`, '/bot question', { root: `om_4_${topic}` });
    }
    const waiting = () => store.listActiveThreads(APP, OWNER.openId, clock.now, 15 * MINUTE).length;
    while (waiting() < 8) await clock.run(SECOND);
    lark.post('oc_6', 'om_elsewhere', '/bot question', { root: 'om_6_11' });
    await clock.run(12 * MINUTE);
    expect(ids()).toEqual(['om_elsewhere']);
  }, 30_000);

  it('does not wake a dormant topic for a reply from before the chat watermark', async () => {
    const { clock, lark, store, start, ids } = setup({ baselineAtMs: START - 7 * HOUR });
    lark.addChat('oc_upgraded');
    const root = passedRoot(lark, 'oc_upgraded', 'upgraded');
    lark.post('oc_upgraded', 'om_missed_long_ago', '/bot old question', { root, at: START - 2 * HOUR });
    store.registerDiscoveredChats({
      larkAppId: APP, ownerOpenId: OWNER.openId, discoveredAtMs: START - HOUR,
      chats: [{ chatId: 'oc_upgraded', chatMode: 'group', isExternal: false }],
    });
    store.registerDiscoveredThreads({
      larkAppId: APP, ownerOpenId: OWNER.openId, chatId: 'oc_upgraded',
      threads: [{ threadId: 'omt_upgraded', rootMessageId: root, baselineAtMs: START - 3 * HOUR, activeAtMs: START - 3 * HOUR }],
    });
    store.settleMessage(APP, OWNER.openId, 'oc_upgraded', 'om_upgraded_latest', START - HOUR);
    start();
    await clock.run(20 * MINUTE);
    expect(ids()).toEqual([]);
  });

  it('does not hold up ordinary messages while topics time out', async () => {
    const { clock, lark, handled, start } = setup({ baselineAtMs: START - 7 * HOUR });
    addQuietGroups(lark, 4, 12);
    start();
    for (let topic = 0; topic < 12; topic += 1) lark.hanging.add(`omt_0_${topic}`);
    for (let turn = 0; turn < 10; turn += 1) {
      const askedAt = clock.now;
      const id = lark.post('oc_3', `om_ordinary_${turn}`, '/bot question');
      while (!handled.some(entry => entry.id === id)) await clock.run(SECOND);
      expect(clock.now - askedAt).toBeLessThanOrEqual(MINUTE);
    }
    expect(lark.requests.some(request => lark.hanging.has(request.id))).toBe(true);
  });

  it('costs less than ordinary polling while every group stays quiet', async () => {
    const { clock, lark, start } = setup({ baselineAtMs: START - 5 * HOUR });
    for (let chat = 0; chat < 20; chat += 1) {
      lark.addChat(`oc_${chat}`);
      for (let topic = 0; topic < 4; topic += 1) {
        const at = START - 4 * HOUR + (chat * 4 + topic) * SECOND;
        const root = lark.post(`oc_${chat}`, `om_${chat}_${topic}`, 'chatter', { at });
        lark.post(`oc_${chat}`, `om_${chat}_${topic}_reply`, 'chatter', { at: at + HOUR, root });
      }
    }
    start();
    await clock.run(10 * MINUTE);
    const from = lark.requests.length;
    await clock.run(15 * MINUTE);
    const quiet = lark.requests.slice(from);
    const extra = quiet.filter(request => request.kind === 'lookback' || request.kind === 'probe');
    const ordinary = quiet.filter(request => request.kind === 'chats' || request.kind === 'read');
    expect(extra.length).toBeGreaterThan(0);
    expect(extra.length).toBeLessThan(ordinary.length);
    // One round is one instant here, and no round may burst past its caps:
    // one chat page, 8 chat reads, 8 topic reads, 2 lookbacks and 16 probes.
    const perRound = new Map<number, number>();
    for (const { at } of lark.requests) perRound.set(at, (perRound.get(at) ?? 0) + 1);
    expect(Math.max(...perRound.values())).toBeLessThanOrEqual(1 + 8 + 8 + 2 + 16);
  }, 30_000);
});
