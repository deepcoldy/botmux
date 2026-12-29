import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { sessionKey } from '../src/core/types.js';
import type { RoutingContext } from '../src/im/lark/event-dispatcher.js';
import {
  appendDurablePrimaryInputCommit,
  durablePrimaryExistingTurnDisposition,
  recordDurableAdmissionReceipt,
  shouldPersistTriggeredMessage,
  type DurablePrimaryInputCommit,
} from '../src/services/durable-primary-turn-admission.js';
import { TakeoverIngress, type TakeoverIngressOptions } from '../src/services/takeover-ingress.js';
import { serializeByAnchor } from '../src/utils/anchor-serializer.js';

const APP = 'cli_cutover';
const FIRST = 'om_first';
const NEXT = 'om_next';
const NOW = 1_800_000_000_000;
const entries = ['handleNewTopicAdmitted', 'handleThreadReplyAdmitted'] as const;
type Entry = typeof entries[number];

const routes = [
  { label: 'chat', chatId: 'oc_group', chatType: 'group', scope: 'chat', anchor: 'oc_group' },
  { label: 'thread', chatId: 'oc_group', chatType: 'group', scope: 'thread', anchor: 'om_thread' },
  { label: 'p2p', chatId: 'oc_dm', chatType: 'p2p', scope: 'chat', anchor: 'oc_dm' },
] as const satisfies readonly (Pick<RoutingContext, 'chatId' | 'chatType' | 'scope' | 'anchor'> & { label: string })[];
type Route = typeof routes[number];

// Evaluate the actual routing/admission function bodies without starting daemon
// services. The config files, anchor serializer, ingress, and SQLite are real;
// authorization, ordinary provider submission, and receipt transport are ports.
function loadFunctions<T>(relativePath: string, names: readonly string[]) {
  const source = ts.createSourceFile(relativePath, readFileSync(new URL(relativePath, import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest, true);
  const code = names.map(name => {
    const fn = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
    if (!fn) throw new Error(`Missing cutover boundary: ${name}`);
    return ts.transpileModule(fn.getText(source), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
  }).join('\n');
  return (ports: Record<string, unknown>): T =>
    new Function(...Object.keys(ports), `${code}; return {${names.join(',')}};`)(...Object.values(ports));
}

function input(route: Route, id: string, text: string) {
  return {
    sender: { sender_type: 'user', sender_id: { open_id: 'ou_cutover' } },
    message: { message_id: id, chat_id: route.chatId, chat_type: route.chatType,
      ...(route.scope === 'thread' ? { root_id: route.anchor } : {}),
      message_type: 'text', content: JSON.stringify({ text }) },
  };
}

type Event = ReturnType<typeof input>;
type Handler = (data: Event, ctx: RoutingContext) => Promise<void>;
type Handlers = {
  handleNewTopic: Handler;
  handleThreadReply: Handler;
  authorizeExternalActor: (data: Event, ctx: RoutingContext) => Promise<'pass'>;
};
const composeDaemon = loadFunctions<Record<Entry, Handler>>('../src/daemon.ts', [
  'hasDurablePrimaryInputCommit', 'activeTurnInputCommitted', 'getTakeoverIngress',
  'authorizeTakeoverIngress', 'tryTakeoverIngress', ...entries,
]);
const composeDispatcher = loadFunctions<{
  dispatchHumanMessageViaHandlers(appId: string, handlers: Handlers,
    payload: { data: Event; ctx: RoutingContext; ownsSession: boolean }, capMs: number): Promise<void>;
}>('../src/im/lark/event-dispatcher.ts', [
  'messageTriggerKey', 'isMessageTriggerClaimed', 'dispatchHumanMessageViaHandlers',
  'dispatchHumanMessageViaHandlersInner',
]);

function barrier<T>() {
  let release!: (value: T) => void;
  const promise = new Promise<T>(resolve => { release = resolve; });
  return { promise, release };
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

function fixture(entry: Entry, route: Route) {
  const root = mkdtempSync(join(tmpdir(), 'takeover-cutover-'));
  const configFile = join(root, 'takeover.json');
  const takeoverRoot = join(root, 'takeover');
  const ingress = new Map<string, TakeoverIngress>();
  const ordinary = {
    session: { cliId: 'hermes', model: 'unchanged', tokenBudget: 4096, history: ['prior turn'],
      workerGeneration: 7, durablePrimaryInputCommits: [] as DurablePrimaryInputCommit[] },
  };
  const attempts: string[] = [];
  const submissions: Array<{ id: string; content: string }> = [];
  const sends: Array<{ id: string; uuid: string; chatId: string; replyInThread: boolean }> = [];
  const authorizedBeforeFlip: string[] = [];
  const routed: Array<{ entry: Entry; id: string }> = [];
  const queuedAnchors: string[] = [];
  const delayed = new WeakSet<RoutingContext>();
  const pendingTriggers = new Set<string>();
  const triggered = new Set<string>();
  const arrivals: Promise<void>[] = [];
  const firstEffect = barrier<void>();
  const secondQueued = barrier<void>();
  const allowArrivals = barrier<void>();
  const releaseOrdinary = barrier<void>();
  const releaseReceipt = barrier<string>();
  let receiptCompleted = false;
  let generation = 0;

  cleanups.push(async () => {
    allowArrivals.release();
    releaseOrdinary.release();
    releaseReceipt.release('om_receipt');
    try {
      await Promise.allSettled(arrivals);
      await ingress.get(APP)?.maintain();
    } finally {
      for (const service of ingress.values()) service.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  const send: TakeoverIngressOptions['send'] = async (target, _text, uuid) => {
    sends.push({ id: target.messageId, uuid, chatId: target.chatId, replyInThread: target.replyInThread });
    firstEffect.release();
    const response = await releaseReceipt.promise;
    receiptCompleted = true;
    return response;
  };
  const submitOrdinary: Handler = async (data, context) => {
    attempts.push(context.messageId);
    if (durablePrimaryExistingTurnDisposition(ordinary, context.messageId) === 'committed') {
      (context.ingressAdmission ??= { admitted: false }).admitted = true;
      return;
    }
    submissions.push({ id: context.messageId, content: data.message.content });
    firstEffect.release();
    await releaseOrdinary.promise;
    const { history } = appendDurablePrimaryInputCommit(ordinary.session.durablePrimaryInputCommits, {
      turnId: context.messageId,
      workerGeneration: ordinary.session.workerGeneration,
      committedAt: new Date(NOW).toISOString(),
    }, 100);
    ordinary.session.durablePrimaryInputCommits = history;
    (context.ingressAdmission ??= { admitted: false }).admitted = true;
  };
  const daemon = composeDaemon({
    config: { session: { dataDir: root } },
    join,
    createHash,
    TakeoverIngress: class extends TakeoverIngress {
      constructor(options: TakeoverIngressOptions) { super({ ...options, now: () => NOW }); }
    },
    takeoverIngressByApp: ingress,
    activeSessions: new Map([[sessionKey(route.anchor, APP), ordinary]]),
    sessionKey,
    getBot: () => ({ botOpenId: 'ou_self' }),
    isKnownPeerBot: () => false,
    evaluateTalk: () => ({ allowed: true }),
    evaluateBotTalk: () => ({ allowed: false }),
    downloadMessageResource: async () => { throw new Error('Text cutover fixture has no attachments'); },
    sendTakeoverNotice: send,
    logger: { info: () => {}, warn: () => {} },
    coordinationModeIsPrimary: () => false,
    findRotatedTopicSession: () => undefined,
    sessionStore: { listSessionsStrict: () => [] },
    runProtectedHumanInboundRead: (_data: Event, _ctx: RoutingContext, work: () => Promise<void>) => work(),
    handleNewTopicAdmittedInner: submitOrdinary,
    handleThreadReplyAdmittedInner: submitOrdinary,
  });
  const trigger = (app: string, id: string) => `${app}:${id}`;
  const { dispatchHumanMessageViaHandlers: dispatch } = composeDispatcher({
    personalSubstituteDispatchClaims: new WeakMap(),
    getAllBots: () => [],
    oncallPrivateIntakeEnabled: () => false,
    hasTriggeredMessage: (app: string, id: string) => triggered.has(trigger(app, id)),
    pendingMessageTriggers: pendingTriggers,
    claimTopicLeaseForDispatch: () => true,
    serializeByAnchor: (anchor: string, work: () => Promise<void>, capMs: number) => {
      queuedAnchors.push(anchor);
      const result = serializeByAnchor(anchor, work, capMs);
      if (queuedAnchors.length === 2) secondQueued.release();
      return result;
    },
    shouldPersistTriggeredMessage,
    markMessageTriggered: (app: string, id: string) => { triggered.add(trigger(app, id)); },
    logger: { debug: () => {} },
  });
  const run = (name: Entry): Handler => (data, context) => {
    routed.push({ entry: name, id: context.messageId });
    return daemon[name](data, context);
  };
  const handlers: Handlers = {
    handleNewTopic: run('handleNewTopicAdmitted'),
    handleThreadReply: run('handleThreadReplyAdmitted'),
    authorizeExternalActor: async (_data, context) => {
      if (delayed.has(context)) {
        authorizedBeforeFlip.push(context.messageId);
        await allowArrivals.promise;
      }
      return 'pass';
    },
  };
  const contextFor = (id: string): RoutingContext => {
    const context: RoutingContext = { larkAppId: APP, chatId: route.chatId, messageId: id,
      anchor: route.anchor, chatType: route.chatType, scope: route.scope,
      durablePrimaryDispatch: { attempt: 1, signal: new AbortController().signal } };
    recordDurableAdmissionReceipt(context, NOW);
    return context;
  };
  const arrive = (id: string, text: string, crossFlip = false) => {
    const ctx = contextFor(id);
    if (crossFlip) delayed.add(ctx);
    const delivery = dispatch(APP, handlers, { data: input(route, id, text), ctx,
      ownsSession: entry === 'handleThreadReplyAdmitted' }, 0);
    arrivals.push(delivery);
    return delivery;
  };
  const flip = (enabled: boolean) => {
    const next = join(root, 'takeover.next');
    writeFileSync(next, JSON.stringify({ version: 1, enabled }));
    // Change only the stat signature; the monotonic admission clock never
    // advances, so the next delivery cannot pass merely by hitting the TTL.
    const mtime = new Date(NOW + ++generation * 1_000);
    utimesSync(next, mtime, mtime);
    renameSync(next, configFile);
  };
  const queueKey = JSON.stringify([route.scope, route.anchor]);
  return {
    arrive, flip, firstEffect, secondQueued, allowArrivals, releaseOrdinary, releaseReceipt,
    queueKey, takeoverRoot, ordinary, attempts, submissions, sends, routed, queuedAnchors, authorizedBeforeFlip,
    service: () => ingress.get(APP)!, receiptCompleted: () => receiptCompleted,
    replayAtAdmission: (id: string, text: string) => run(entry)(input(route, id, text), contextFor(id)),
  };
}

// 非文本断言：从源码提取并执行真实入口，只断言切换时的派发、队列和回执行为。
describe('takeover admission during atomic mode cutover', () => {
  for (const entry of entries) {
    for (const route of routes) {
      it(`${entry} [${route.label}] on-to-off holds a racing duplicate and passes only the new turn`, async () => {
        const f = fixture(entry, route);
        f.flip(true);
        await f.arrive(FIRST, 'original');
        const store = f.service().store;
        const before = store.pending(APP, f.queueKey);
        expect(before.map(x => x.messageId)).toEqual([FIRST]);
        const [receipt] = store.pendingReceipts(APP);
        expect(f.sends).toEqual([{ id: FIRST, uuid: receipt.receiptId, chatId: route.chatId,
          replyInThread: route.scope === 'thread' }]);
        expect(f.receiptCompleted()).toBe(false);

        const duplicate = f.arrive(FIRST, 'replacement', true);
        const fresh = f.arrive(NEXT, 'new after cutover', true);
        expect(f.authorizedBeforeFlip).toEqual([FIRST, NEXT]);
        expect(f.routed).toEqual([{ entry, id: FIRST }]);
        f.flip(false);
        f.allowArrivals.release();
        f.releaseOrdinary.release();
        await Promise.all([duplicate, fresh]);

        expect(f.receiptCompleted()).toBe(false);
        expect(f.queuedAnchors).toEqual([route.anchor, route.anchor, route.anchor]);
        expect(f.routed.map(x => x.entry)).toEqual([entry, entry, entry]);
        expect(f.attempts).toEqual([NEXT]);
        expect(f.submissions).toEqual([{ id: NEXT, content: JSON.stringify({ text: 'new after cutover' }) }]);
        expect(store.pending(APP, f.queueKey)).toEqual(before);
        expect(store.pendingReceipts(APP)).toEqual([receipt]);
        expect(f.sends).toHaveLength(1);
        f.releaseReceipt.release('om_receipt');
        await f.service().maintain();
        expect(store.pendingReceipts(APP)).toEqual([]);
      });

      it(`${entry} [${route.label}] off-to-on preserves the in-flight ordinary commit and holds the racing turn`, async () => {
        const f = fixture(entry, route);
        f.flip(false);
        const ordinary = f.arrive(FIRST, 'original ordinary turn');
        await Promise.race([ordinary, f.firstEffect.promise]);
        expect(f.submissions.map(x => x.id)).toEqual([FIRST]);
        expect(f.ordinary.session.durablePrimaryInputCommits).toEqual([]);
        expect(existsSync(f.takeoverRoot)).toBe(false);

        // Same-process duplication is rejected by the real pending-trigger
        // helper while the ordinary submission still owns its anchor.
        const duplicate = f.arrive(FIRST, 'early redelivery', true);
        const fresh = f.arrive(NEXT, 'held after cutover', true);
        expect(f.authorizedBeforeFlip).toEqual([NEXT]);
        expect(f.routed).toEqual([{ entry, id: FIRST }]);
        f.flip(true);
        f.allowArrivals.release();
        await Promise.race([f.secondQueued.promise, fresh]);
        expect(f.queuedAnchors).toEqual([route.anchor, route.anchor]);
        expect(f.routed).toEqual([{ entry, id: FIRST }]);
        expect(f.sends).toEqual([]);
        expect(f.ordinary.session.durablePrimaryInputCommits).toEqual([]);
        f.releaseOrdinary.release();
        await Promise.all([ordinary, duplicate, fresh]);

        // A durable replay reaching the admission wrapper must still see the
        // committed ordinary owner, even without the dispatcher's dedup mirror.
        await f.replayAtAdmission(FIRST, 'late redelivery');
        const store = f.service().store;
        const [receipt] = store.pendingReceipts(APP);
        expect(f.ordinary.session.durablePrimaryInputCommits.map(x => x.turnId)).toEqual([FIRST]);
        expect(f.ordinary.session.history).toEqual(['prior turn']);
        expect(f.ordinary.session.tokenBudget).toBe(4096);
        expect(f.attempts).toEqual([FIRST, FIRST]);
        expect(f.submissions).toEqual([{ id: FIRST, content: JSON.stringify({ text: 'original ordinary turn' }) }]);
        expect(store.pending(APP, f.queueKey).map(x => x.messageId)).toEqual([NEXT]);
        expect(store.has({ appId: APP, sessionKey: f.queueKey, messageId: FIRST })).toBe(false);
        expect(f.routed).toEqual([{ entry, id: FIRST }, { entry, id: NEXT }, { entry, id: FIRST }]);
        expect(f.sends).toEqual([{ id: NEXT, uuid: receipt.receiptId, chatId: route.chatId,
          replyInThread: route.scope === 'thread' }]);
        f.releaseReceipt.release('om_receipt');
        await f.service().maintain();
        expect(store.pendingReceipts(APP)).toEqual([]);
      });
    }
  }
});
