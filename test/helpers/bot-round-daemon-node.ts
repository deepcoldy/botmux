/**
 * Lightweight child-process harness for multi-process bot-round-guard tests.
 *
 * Boots ONE real bot daemon slice in its own OS process:
 *  - Isolated HOME / SESSION_DATA_DIR / BOTS_CONFIG (never touches ~/.botmux)
 *  - Shared SQLite `bot-round-guard.sqlite`
 *  - Real HMAC-authenticated loopback IPC server (`startIpcServer`, `POST /api/bot-round-replay`)
 *  - Real daemon discovery descriptor in `<SESSION_DATA_DIR>/dashboard-daemons/`
 *  - Real `admitBotRoundGuardIfNeeded`, `resolveBotRoundPeerAppId`, `handleCardAction`,
 *    `replyMessage`, and `fetchDaemonIpc`
 *  - Mocked Feishu SDK client forwarding outbound replies to a local loopback
 *    HTTP capture server (ZERO real Feishu traffic)
 */
import { existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { deferred } from './feedback-deferred.js';
import { serializeByAnchor } from '../../src/utils/anchor-serializer.js';
import { atomicWriteFileSync } from '../../src/utils/atomic-write.js';
import { config } from '../../src/config.js';
import { getBot, loadBotConfigs, registerBot, type BotConfig } from '../../src/bot-registry.js';
import {
  setBotName,
  setBotRoundReplayHandler,
  setLarkAppId,
  startIpcServer,
  type IpcServerHandle,
} from '../../src/core/dashboard-ipc-server.js';
import { loopbackFetch } from '../../src/core/loopback-fetch.js';
import {
  admitBotRoundGuardIfNeeded,
  createLarkEventDispatcherRuntime,
  rawMessageIngressAnchor,
  resolveBotRoundPeerAppId,
  resolveBotRoundPeerIdentity,
} from '../../src/im/lark/event-dispatcher.js';
import { larkThreadReply } from '../../src/im/lark/thread-placement.js';
import { handleCardAction, type CardHandlerDeps } from '../../src/im/lark/card-handler.js';
import {
  recoverApprovedBotRoundHeldMessages,
  recoverPendingBotRoundStateOnStartup,
  drainDeferredBotRoundInFlight,
} from '../../src/im/lark/bot-round-recovery.js';
import {
  __resetBotRoundGuardStoresForTest,
  getBotRoundGuardStore,
} from '../../src/services/bot-round-guard.js';

const appId = process.env.BOT_APP_ID ?? '';
const mockFeishuUrl = process.env.MOCK_FEISHU_URL ?? '';
const fullDispatcherMode = process.env.BOT_ROUND_FULL_DISPATCHER === '1';
const primaryMode = process.env.BOT_ROUND_PRIMARY_MODE === '1';
const delayDispatcherMs = Number(process.env.BOT_ROUND_DELAY_DISPATCHER_MS ?? '0') || 0;
const skipDescriptor = process.env.BOT_ROUND_SKIP_DESCRIPTOR === '1';
const botOpenId = process.env.BOT_OPEN_ID ?? `ou_self_${appId}`;
const botUnionId = process.env.BOT_UNION_ID ?? '';
if (!appId || !mockFeishuUrl) {
  throw new Error('BOT_APP_ID and MOCK_FEISHU_URL env vars are required');
}

function loadMyConfig(): BotConfig {
  const configs = loadBotConfigs();
  const found = configs.find(c => c.larkAppId === appId);
  if (!found) throw new Error(`Bot config not found for ${appId}`);
  return found;
}

function hydrateBot(cfg: BotConfig): void {
  registerBot(cfg);
  const bot = getBot(appId);
  bot.config = cfg;
  bot.botOpenId = botOpenId;
  bot.botName = cfg.name;
  bot.resolvedAllowedUsers = (cfg.allowedUsers ?? []).filter(u => u.startsWith('ou_'));
  bot.resolvedBlockedUsers = (cfg.blockedUsers ?? []).filter(u => u.startsWith('ou_'));
  // Mock only the Feishu transport client so production replyMessage() runs
  // end-to-end (including callback markers) with zero real network calls.
  (bot as any).client = {
    im: {
      v1: {
        message: {
          reply: async (req: { path: { message_id: string }; data: Record<string, unknown> }) => {
            const res = await loopbackFetch(mockFeishuUrl, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                appId,
                pid: process.pid,
                targetMessageId: req.path.message_id,
                msgType: req.data.msg_type,
                content: req.data.content,
                replyInThread: Boolean(req.data.reply_in_thread),
                ...(req.data.uuid ? { uuid: String(req.data.uuid) } : {}),
              }),
            });
            if (res.status >= 400) {
              throw new Error(`mock_feishu_http_${res.status}`);
            }
            const body = await res.json() as { message_id: string };
            return { code: 0, data: { message_id: body.message_id } };
          },
          get: async () => ({ code: 0, data: { items: [] } }),
        },
        chat: {
          get: async (req: { path: { chat_id: string } }) => ({
            code: 0,
            data: { chat_id: req.path.chat_id, chat_mode: 'topic', name: 'Synthetic Topic Group' },
          }),
        },
      },
    },
    contact: {
      v3: {
        user: {
          get: async () => ({ code: 0, data: {} }),
        },
      },
    },
  };
}

const localReplays: Array<{ appId: string; pid: number; payload: unknown }> = [];
const ipcReplays: Array<{ appId: string; pid: number; payload: unknown }> = [];
const processedDeliveries: Array<{ kind: string; messageId: string; chatId: string; rootId?: string; pid: number }> = [];
const botHandlers = new Map<string, any>();
let replySeq = 0;

let ipcHandle: IpcServerHandle | undefined;
let descriptorPath: string | undefined;
let dispatcherRuntime: ReturnType<typeof createLarkEventDispatcherRuntime> | undefined;

async function main(): Promise<void> {
  const initialCfg = loadMyConfig();
  hydrateBot(initialCfg);
  setLarkAppId(appId);
  setBotName(initialCfg.name);

  let dispatcherReady = !fullDispatcherMode;
  let failReplayCount = Number(process.env.BOT_ROUND_FAIL_REPLAY_COUNT ?? '0') || 0;
  let crashBeforeAck = process.env.BOT_ROUND_CRASH_BEFORE_ACK === '1';
  let throwHandleThreadReplyCount = Number(process.env.BOT_ROUND_THROW_HANDLE_COUNT ?? '0') || 0;
  const replayGate = () => ({ entered: deferred<string>(), release: deferred<void>() });
  let pausedReplay: ReturnType<typeof replayGate> | undefined;
  let slowReplayMs = Number(process.env.BOT_ROUND_SLOW_REPLAY_MS ?? '0') || 0;
  const heldInFlightMessageIds = new Set<string>();
  const slowPreprocessHoldIds = new Set<string>();
  const earlyReturnNoAdmitIds = new Set<string>();
  const activeHeldTurns = new Set<string>();
  const primaryOutcomes: Array<{ eventId: string; result: unknown }> = [];

  // Durable JSON-backed primary inbox for BOT_ROUND_PRIMARY_MODE=1 so tests
  // can exercise real `enqueuePrimary` + `processDurableMessage` across restarts.
  const primaryInboxPath = join(config.session.dataDir, `test-primary-inbox-${appId}.json`);
  type PrimaryInboxEntry = { eventId: string; partitionKey: string; data: unknown; attempts: number; status: 'pending' | 'done' };
  const readPrimaryInbox = (): PrimaryInboxEntry[] => {
    if (!existsSync(primaryInboxPath)) return [];
    try {
      const parsed = JSON.parse(readFileSync(primaryInboxPath, 'utf-8'));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  };
  const writePrimaryInbox = (entries: PrimaryInboxEntry[]): void => {
    atomicWriteFileSync(primaryInboxPath, JSON.stringify(entries, null, 2));
  };
  let drainingPrimary: Promise<void> | undefined;
  const drainPrimaryInbox = (): Promise<void> => {
    const runtime = dispatcherRuntime;
    if (!primaryMode || !runtime || !dispatcherReady) return Promise.resolve();
    // Enqueue starts the drain in the background. An RPC waiting for the same
    // work must join it, including the last write of the delivery outcome.
    return drainingPrimary ??= Promise.resolve().then(async () => {
      for (let guard = 0; guard < 100; guard++) {
        const entries = readPrimaryInbox();
        const idx = entries.findIndex(e => e.status === 'pending');
        if (idx === -1) break;
        const entry = entries[idx]!;
        entry.attempts += 1;
        writePrimaryInbox(entries);
        const result = await runtime.processDurableMessage(
          {
            larkAppId: appId,
            eventId: entry.eventId,
            eventType: 'lark.im.message.receive_v1',
            partitionKey: entry.partitionKey,
            data: entry.data,
          },
          {
            claim: {
              event: {
                eventId: entry.eventId,
                partitionKey: entry.partitionKey,
                createdAt: Date.now(),
              },
              attempts: entry.attempts,
            } as any,
            signal: new AbortController().signal,
          } as any,
        );
        primaryOutcomes.push({ eventId: entry.eventId, result });
        const latest = readPrimaryInbox();
        const target = latest.find(e => e.eventId === entry.eventId);
        if (target) {
          if (result.kind === 'retry') {
            // Leave pending for next drain/restart!
            break;
          }
          target.status = 'done';
          writePrimaryInbox(latest);
        }
      }
    }).finally(() => {
      drainingPrimary = undefined;
    });
  };

  const enqueuePrimaryItem = async (input: { eventId: string; partitionKey: string; data: unknown }): Promise<boolean> => {
    const entries = readPrimaryInbox();
    if (entries.some(e => e.eventId === input.eventId)) return false;
    entries.push({ eventId: input.eventId, partitionKey: input.partitionKey, data: input.data, attempts: 0, status: 'pending' });
    writePrimaryInbox(entries);
    void drainPrimaryInbox();
    return true;
  };

  const isNodeReady = (targetAppId: string): boolean => (
    fullDispatcherMode
      ? (dispatcherReady && Boolean(botHandlers.get(targetAppId)?.resumeBotRoundMessage ?? botHandlers.get(targetAppId)?.replayMessageEvent))
      : true
  );

  const dispatchReplayForNode = async (
    payload: unknown,
    meta: { larkAppId: string; messageId: string },
    recordTarget: 'ipc' | 'local',
  ): Promise<{ kind: 'admitted' | 'invalidated' | 'retry'; reason?: string }> => {
    if (recordTarget === 'ipc') {
      ipcReplays.push({ appId: meta.larkAppId, pid: process.pid, payload });
    } else {
      localReplays.push({ appId: meta.larkAppId, pid: process.pid, payload });
    }
    if (crashBeforeAck) {
      // Simulate process crash AFTER acquiring lease & BEFORE durable ACK!
      process.exit(99);
    }
    if (pausedReplay) {
      pausedReplay.entered.resolve(meta.messageId);
      await pausedReplay.release.promise;
    }
    if (slowReplayMs > 0) {
      await new Promise(r => setTimeout(r, slowReplayMs));
    }
    if (failReplayCount > 0) {
      failReplayCount -= 1;
      throw new Error('simulated_replay_delivery_failure');
    }
    if (fullDispatcherMode) {
      const h = botHandlers.get(meta.larkAppId);
      if (h?.resumeBotRoundMessage) {
        return await h.resumeBotRoundMessage(payload, meta);
      }
      h?.replayMessageEvent?.(payload);
    }
    return { kind: 'admitted', reason: 'node_replay_admitted' };
  };

  const recoverForNode = async (targetAppId: string, nonce?: string) => {
    return recoverApprovedBotRoundHeldMessages({
      appId: targetAppId,
      dataDir: config.session.dataDir,
      nonce,
      isReady: () => isNodeReady(targetAppId),
      replayMessageEvent: (payload, meta) => dispatchReplayForNode(payload, meta, 'ipc'),
    });
  };

  setBotRoundReplayHandler((targetAppId, nonce) => recoverForNode(targetAppId, nonce));

  ipcHandle = await startIpcServer({
    port: 0,
    host: '127.0.0.1',
    authRequired: true,
    maxProbe: 0,
  });

  const daemonsDir = join(config.session.dataDir, 'dashboard-daemons');
  mkdirSync(daemonsDir, { recursive: true });
  if (!skipDescriptor) {
    descriptorPath = join(daemonsDir, `${appId}.json`);
    atomicWriteFileSync(descriptorPath, JSON.stringify({
      larkAppId: appId,
      ipcPort: ipcHandle.port,
      pid: process.pid,
      botName: initialCfg.name,
      lastHeartbeat: Date.now(),
    }, null, 2));
  }

  const botEventHandlers: any = {
    handleNewTopic: async (data: any, ctx: any) => {
      const messageId = String(ctx?.messageId ?? data?.message?.message_id ?? '');
      if (earlyReturnNoAdmitIds.has(messageId)) {
        earlyReturnNoAdmitIds.delete(messageId);
        if (ctx) ctx.ingressAdmission = { ...(ctx.ingressAdmission ?? {}), admitted: false };
        return;
      }
      if (ctx?.ingressAdmission) ctx.ingressAdmission.admitted = true;
      processedDeliveries.push({
        kind: 'new_topic',
        messageId,
        chatId: String(ctx?.chatId ?? data?.message?.chat_id ?? ''),
        rootId: data?.message?.root_id,
        pid: process.pid,
      });
      if (data?.sender?.sender_type === 'app') {
        if (slowPreprocessHoldIds.has(messageId)) {
          // Intentionally hold BEFORE activeHeldTurns registration so isBotRoundTurnActive returns 'unknown'
          // (mirrors slow media download / lock wait / preprocessing before turnId registration).
          return;
        }
        if (heldInFlightMessageIds.has(messageId)) {
          activeHeldTurns.add(messageId);
          return;
        }
        const rec = getBotRoundGuardStore(config.session.dataDir).recordEffectiveReply({
          appId,
          triggerMessageId: messageId,
          replyMessageId: `om_eff_${appId}_${process.pid}_${++replySeq}`,
        });
        if (rec.hasDeferredInFlight && rec.chatId && rec.topicKey && rec.peerKey) {
          await drainDeferredBotRoundInFlight({
            appId,
            dataDir: config.session.dataDir,
            chatId: rec.chatId,
            topicKey: rec.topicKey,
            peerKey: rec.peerKey,
            isReady: () => isNodeReady(appId),
            replayMessageEvent: (payload, meta) => dispatchReplayForNode(payload, meta, 'local'),
            isTurnActive: id => activeHeldTurns.has(id),
          });
        }
      }
    },
    handleThreadReply: async (data: any, ctx: any) => {
      if (throwHandleThreadReplyCount > 0) {
        throwHandleThreadReplyCount -= 1;
        throw new Error('simulated_handle_thread_reply_error');
      }
      const messageId = String(ctx?.messageId ?? data?.message?.message_id ?? '');
      if (earlyReturnNoAdmitIds.has(messageId)) {
        earlyReturnNoAdmitIds.delete(messageId);
        if (ctx) ctx.ingressAdmission = { ...(ctx.ingressAdmission ?? {}), admitted: false };
        return;
      }
      if (ctx?.ingressAdmission) ctx.ingressAdmission.admitted = true;
      processedDeliveries.push({
        kind: 'thread_reply',
        messageId,
        chatId: String(ctx?.chatId ?? data?.message?.chat_id ?? ''),
        rootId: data?.message?.root_id ?? ctx?.anchor,
        pid: process.pid,
      });
      if (data?.sender?.sender_type === 'app') {
        if (slowPreprocessHoldIds.has(messageId)) {
          // Hold in slow preprocessing BEFORE activeHeldTurns registration -> isBotRoundTurnActive returns 'unknown'.
          return;
        }
        if (heldInFlightMessageIds.has(messageId)) {
          activeHeldTurns.add(messageId);
          return;
        }
        const rec = getBotRoundGuardStore(config.session.dataDir).recordEffectiveReply({
          appId,
          triggerMessageId: messageId,
          replyMessageId: `om_eff_${appId}_${process.pid}_${++replySeq}`,
        });
        if (rec.hasDeferredInFlight && rec.chatId && rec.topicKey && rec.peerKey) {
          await drainDeferredBotRoundInFlight({
            appId,
            dataDir: config.session.dataDir,
            chatId: rec.chatId,
            topicKey: rec.topicKey,
            peerKey: rec.peerKey,
            isReady: () => isNodeReady(appId),
            replayMessageEvent: (payload, meta) => dispatchReplayForNode(payload, meta, 'local'),
            isTurnActive: id => activeHeldTurns.has(id),
          });
        }
      }
    },
    handleReaction: async () => {},
    handleCardAction: async () => ({}),
    handleBotAddedToChat: async () => {},
    handleChatDisbanded: async () => {},
    handleMessageRecalled: async () => {},
    handleMessageUpdated: async () => {},
    isSessionOwner: () => false,
    getSessionChatId: () => undefined,
    resolveDurableSession: (ctx: any) => ({
      sessionId: `sess_${appId}_${ctx?.anchor ?? 'default'}`,
      larkAppId: appId,
      chatId: ctx?.chatId ?? 'oc_default',
      anchor: ctx?.anchor ?? 'default',
      scope: ctx?.scope ?? 'thread',
      status: 'active',
    }),
    isBotRoundTurnActive: (_targetAppId: string, triggerMessageId: string) => (
      activeHeldTurns.has(triggerMessageId) ? 'active' : 'unknown'
    ),
    onBotRoundBucketReleased: async ({ appId: bAppId, chatId, topicKey, peerKey }: any) => {
      await drainDeferredBotRoundInFlight({
        appId: bAppId,
        dataDir: config.session.dataDir,
        chatId,
        topicKey,
        peerKey,
        isReady: () => isNodeReady(bAppId),
        replayMessageEvent: (payload, meta) => dispatchReplayForNode(payload, meta, 'local'),
        isTurnActive: id => activeHeldTurns.has(id),
      });
    },
  };

  const finishDispatcherInitAndRecover = async (): Promise<void> => {
    botHandlers.set(appId, botEventHandlers);
    dispatcherRuntime = createLarkEventDispatcherRuntime(
      appId,
      initialCfg.larkAppSecret,
      botEventHandlers,
      'feishu',
      undefined,
      primaryMode ? { enqueuePrimary: enqueuePrimaryItem } : undefined,
    );
    dispatcherReady = true;
    // Mirrors src/daemon.ts startup recovery right after startEventDispatchers!
    await recoverPendingBotRoundStateOnStartup({
      appId,
      dataDir: config.session.dataDir,
      isReady: () => isNodeReady(appId),
      replayMessageEvent: (payload, meta) => dispatchReplayForNode(payload, meta, 'ipc'),
      isTurnActive: id => activeHeldTurns.has(id),
    });
    if (primaryMode) {
      await drainPrimaryInbox();
    }
  };

  if (fullDispatcherMode) {
    if (delayDispatcherMs > 0) {
      // Simulate the narrow window where IPC is listening before dispatcher is ready (returns 503 without deleting rows).
      setTimeout(() => { void finishDispatcherInitAndRecover(); }, delayDispatcherMs);
    } else {
      await finishDispatcherInitAndRecover();
    }
  } else {
    await recoverPendingBotRoundStateOnStartup({
      appId,
      dataDir: config.session.dataDir,
      isReady: () => isNodeReady(appId),
      replayMessageEvent: (payload, meta) => dispatchReplayForNode(payload, meta, 'ipc'),
      isTurnActive: id => activeHeldTurns.has(id),
    });
  }

  const cardDeps = {
    activeSessions: new Map(),
    sessionReply: async () => 'om_unused',
    lastRepoScan: new Map(),
    // Strictly force cross-process loopback IPC for every sibling bot!
    canReplayLocally: (targetAppId: string) => targetAppId === appId,
    resumeBotRoundMessage: async (payload: unknown, meta: { larkAppId: string; messageId: string }) => {
      return await dispatchReplayForNode(payload, meta, 'local');
    },
    replayGrantedMessage: (payload: unknown, targetAppId: string) => {
      localReplays.push({ appId: targetAppId, pid: process.pid, payload });
      if (fullDispatcherMode) {
        botHandlers.get(targetAppId)?.replayMessageEvent?.(payload);
      }
    },
  } as unknown as CardHandlerDeps;

  process.on('message', async (raw: any) => {
    if (!raw || typeof raw !== 'object' || typeof raw.id !== 'number') return;
    const reply = (payload: Record<string, unknown>) => {
      if (process.send) process.send({ id: raw.id, ...payload });
    };
    try {
      switch (raw.cmd) {
        case 'reload_config': {
          const fresh = loadMyConfig();
          hydrateBot(fresh);
          reply({ ok: true });
          break;
        }
        case 'wait_for_paused_replay': {
          if (!pausedReplay) throw new Error('Replay pause was not armed');
          reply({ ok: true, messageId: await pausedReplay.entered.promise });
          break;
        }
        case 'set_faults': {
          if (raw.pauseReplay === true) pausedReplay ??= replayGate();
          if (raw.pauseReplay === false) {
            pausedReplay?.release.resolve();
            pausedReplay = undefined;
          }
          if (typeof raw.failReplayCount === 'number') failReplayCount = raw.failReplayCount;
          if (typeof raw.crashBeforeAck === 'boolean') crashBeforeAck = raw.crashBeforeAck;
          if (typeof raw.throwHandleThreadReplyCount === 'number') throwHandleThreadReplyCount = raw.throwHandleThreadReplyCount;
          if (typeof raw.slowReplayMs === 'number') slowReplayMs = raw.slowReplayMs;
          if (Array.isArray(raw.holdInFlightIds)) {
            heldInFlightMessageIds.clear();
            for (const id of raw.holdInFlightIds) heldInFlightMessageIds.add(String(id));
          }
          if (Array.isArray(raw.slowPreprocessHoldIds)) {
            slowPreprocessHoldIds.clear();
            for (const id of raw.slowPreprocessHoldIds) slowPreprocessHoldIds.add(String(id));
          }
          if (Array.isArray(raw.earlyReturnNoAdmitIds)) {
            earlyReturnNoAdmitIds.clear();
            for (const id of raw.earlyReturnNoAdmitIds) earlyReturnNoAdmitIds.add(String(id));
          }
          reply({ ok: true });
          break;
        }
        case 'complete_held_turn': {
          const messageId = String(raw.messageId ?? '');
          heldInFlightMessageIds.delete(messageId);
          slowPreprocessHoldIds.delete(messageId);
          activeHeldTurns.delete(messageId);
          const rec = getBotRoundGuardStore(config.session.dataDir).recordEffectiveReply({
            appId,
            triggerMessageId: messageId,
            replyMessageId: `om_eff_${appId}_${process.pid}_${++replySeq}`,
          });
          if (rec.hasDeferredInFlight && rec.chatId && rec.topicKey && rec.peerKey) {
            await drainDeferredBotRoundInFlight({
              appId,
              dataDir: config.session.dataDir,
              chatId: rec.chatId,
              topicKey: rec.topicKey,
              peerKey: rec.peerKey,
              isReady: () => isNodeReady(appId),
              replayMessageEvent: (payload, meta) => dispatchReplayForNode(payload, meta, 'local'),
              isTurnActive: id => activeHeldTurns.has(id),
            });
          }
          reply({ ok: true, rec });
          break;
        }
        case 'trigger_startup_recovery': {
          const result = raw.full === true
            ? await recoverPendingBotRoundStateOnStartup({
                appId,
                dataDir: config.session.dataDir,
                isReady: () => isNodeReady(appId),
                replayMessageEvent: (payload, meta) => dispatchReplayForNode(payload, meta, 'ipc'),
                isTurnActive: id => activeHeldTurns.has(id),
              })
            : await recoverForNode(appId, raw.nonce);
          if (primaryMode) await drainPrimaryInbox();
          reply({ ok: true, result });
          break;
        }
        case 'drain_primary': {
          await drainPrimaryInbox();
          reply({ ok: true, primaryOutcomes: [...primaryOutcomes] });
          break;
        }
        case 'deliver_event': {
          const isBot = raw.senderType === 'app';
          const eventPayload = {
            sender: {
              sender_type: isBot ? 'app' : 'user',
              sender_id: {
                open_id: raw.senderOpenId,
                ...(raw.senderUnionId ? { union_id: raw.senderUnionId } : {}),
                ...(raw.senderAppId ? { app_id: raw.senderAppId } : {}),
              },
            },
            message: {
              message_id: raw.messageId,
              chat_id: raw.chatId,
              chat_type: 'group',
              ...(raw.rootId ? { root_id: raw.rootId } : {}),
              ...(raw.threadId ? { thread_id: raw.threadId } : (raw.rootId ? { thread_id: `omt_${raw.rootId}` } : {})),
              message_type: 'text',
              content: JSON.stringify({ text: raw.text ?? '@_user_1 ping' }),
              mentions: raw.mentionBot === false
                ? []
                : [{
                    key: '@_user_1',
                    id: { open_id: botOpenId, union_id: botUnionId },
                    name: getBot(appId).config.name,
                  }],
              create_time: String(Date.now()),
            },
          };
          if (primaryMode) {
            await enqueuePrimaryItem({
              eventId: `im.message.receive_v1:live:${appId}:${raw.messageId}`,
              partitionKey: raw.rootId ? `thread:${raw.chatId}:${raw.rootId}` : `chat:${raw.chatId}`,
              data: eventPayload,
            });
            await drainPrimaryInbox();
          } else {
            botEventHandlers.replayMessageEvent(eventPayload);
            // replayMessageEvent enters the ingress queue on setImmediate. Wait for
            // processMessageEvent itself (admission and confirm-card emission) on
            // the chat-level ingress anchor.
            await new Promise<void>(resolve => setImmediate(resolve));
            await serializeByAnchor(rawMessageIngressAnchor(appId, eventPayload.message), async () => {}, 0);
            // Bot @mention handling is enqueued fire-and-forget on the routing
            // anchor (the thread root). It is enqueued before processMessageEvent
            // settles, so wait for that queue too; otherwise the RPC can return
            // before recordEffectiveReply runs and the next admission sees the
            // prior turn still in flight.
            const routingAnchor = larkThreadReply(eventPayload.message)?.rootMessageId;
            if (routingAnchor) {
              await serializeByAnchor(routingAnchor, async () => {}, 0);
            }
          }
          reply({ ok: true, messageId: raw.messageId });
          break;
        }
        case 'inbound_bot_trigger': {
          const peerIdentity = resolveBotRoundPeerIdentity({
            larkAppId: appId,
            senderOpenId: raw.senderOpenId,
            senderAppId: raw.senderAppId,
            senderUnionId: raw.senderUnionId,
            persistLink: true,
          });
          const peerAppId = resolveBotRoundPeerAppId(
            appId,
            raw.senderOpenId,
            raw.senderAppId,
            raw.senderUnionId,
          );
          const admitted = await admitBotRoundGuardIfNeeded({
            larkAppId: appId,
            chatId: raw.chatId,
            chatType: 'group',
            rootId: raw.rootId,
            peerKey: peerIdentity.peerKey,
            legacyPeerKey: peerIdentity.legacyPeerKey,
            peerAppId,
            peerName: raw.peerName,
            messageId: raw.messageId,
            data: raw.payload,
            primary: false,
            replyInThread: raw.replyInThread !== false,
          });
          reply({ ok: true, admitted, peerAppId: peerAppId ?? null, peerKey: peerIdentity.peerKey });
          break;
        }
        case 'record_reply': {
          const store = getBotRoundGuardStore(config.session.dataDir);
          const result = store.recordEffectiveReply({
            appId,
            triggerMessageId: raw.triggerMessageId,
            replyMessageId: raw.replyMessageId,
          });
          reply({ ok: true, result });
          break;
        }
        case 'card_click': {
          const response = await handleCardAction({
            operator: {
              open_id: raw.operatorOpenId,
              ...(raw.operatorUnionId ? { union_id: raw.operatorUnionId } : {}),
            },
            context: {
              open_chat_id: raw.chatId,
              ...(raw.cardMessageId ? { open_message_id: raw.cardMessageId } : {}),
            },
            ...(raw.cardMessageId ? { open_message_id: raw.cardMessageId } : {}),
            action: { value: raw.actionValue },
          }, cardDeps, appId);
          if (primaryMode) await drainPrimaryInbox();
          reply({ ok: true, response });
          break;
        }
        case 'get_state': {
          const store = getBotRoundGuardStore(config.session.dataDir);
          const bucket = raw.chatId && raw.peerKey
            ? store.inspectBucket(appId, raw.chatId, raw.rootId, raw.peerKey) ?? null
            : null;
          reply({
            ok: true,
            pid: process.pid,
            localReplays: [...localReplays],
            ipcReplays: [...ipcReplays],
            processedDeliveries: [...processedDeliveries],
            primaryOutcomes: [...primaryOutcomes],
            bucket,
          });
          break;
        }
        case 'clear_replays': {
          localReplays.length = 0;
          ipcReplays.length = 0;
          processedDeliveries.length = 0;
          reply({ ok: true });
          break;
        }
        case 'shutdown': {
          if (descriptorPath) {
            try { unlinkSync(descriptorPath); } catch { /* ignore */ }
          }
          try { dispatcherRuntime?.close(); } catch { /* ignore */ }
          try { ipcHandle?.close(); } catch { /* ignore */ }
          __resetBotRoundGuardStoresForTest();
          reply({ ok: true });
          setTimeout(() => process.exit(0), 20);
          break;
        }
        default:
          reply({ ok: false, error: `unknown_cmd:${String(raw.cmd)}` });
      }
    } catch (err) {
      reply({ ok: false, error: err instanceof Error ? err.stack ?? err.message : String(err) });
    }
  });

  if (process.send) {
    process.send({
      type: 'ready',
      appId,
      pid: process.pid,
      ipcPort: ipcHandle.port,
    });
  }
}

main().catch(err => {
  console.error(`[bot-round-daemon-node:${appId}] fatal:`, err);
  process.exit(1);
});
