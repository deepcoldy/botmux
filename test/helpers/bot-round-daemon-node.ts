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
import { mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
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
  resolveBotRoundPeerAppId,
} from '../../src/im/lark/event-dispatcher.js';
import { handleCardAction, type CardHandlerDeps } from '../../src/im/lark/card-handler.js';
import {
  __resetBotRoundGuardStoresForTest,
  getBotRoundGuardStore,
} from '../../src/services/bot-round-guard.js';

const appId = process.env.BOT_APP_ID ?? '';
const mockFeishuUrl = process.env.MOCK_FEISHU_URL ?? '';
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
              }),
            });
            const body = await res.json() as { message_id: string };
            return { code: 0, data: { message_id: body.message_id } };
          },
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

let ipcHandle: IpcServerHandle | undefined;
let descriptorPath: string | undefined;

async function main(): Promise<void> {
  const initialCfg = loadMyConfig();
  hydrateBot(initialCfg);
  setLarkAppId(appId);
  setBotName(initialCfg.name);

  setBotRoundReplayHandler((targetAppId, payload) => {
    ipcReplays.push({ appId: targetAppId, pid: process.pid, payload });
  });

  ipcHandle = await startIpcServer({
    port: 0,
    host: '127.0.0.1',
    authRequired: true,
    maxProbe: 0,
  });

  const daemonsDir = join(config.session.dataDir, 'dashboard-daemons');
  mkdirSync(daemonsDir, { recursive: true });
  descriptorPath = join(daemonsDir, `${appId}.json`);
  atomicWriteFileSync(descriptorPath, JSON.stringify({
    larkAppId: appId,
    ipcPort: ipcHandle.port,
    pid: process.pid,
    botName: initialCfg.name,
    lastHeartbeat: Date.now(),
  }, null, 2));

  const cardDeps = {
    activeSessions: new Map(),
    sessionReply: async () => 'om_unused',
    lastRepoScan: new Map(),
    // Strictly force cross-process loopback IPC for every sibling bot!
    canReplayLocally: (targetAppId: string) => targetAppId === appId,
    replayGrantedMessage: (payload: unknown, targetAppId: string) => {
      localReplays.push({ appId: targetAppId, pid: process.pid, payload });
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
        case 'inbound_bot_trigger': {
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
            peerKey: raw.senderOpenId ?? raw.senderAppId ?? 'unknown',
            peerAppId,
            peerName: raw.peerName,
            messageId: raw.messageId,
            data: raw.payload,
            primary: false,
            replyInThread: raw.replyInThread !== false,
          });
          reply({ ok: true, admitted, peerAppId: peerAppId ?? null });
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
            bucket,
          });
          break;
        }
        case 'clear_replays': {
          localReplays.length = 0;
          ipcReplays.length = 0;
          reply({ ok: true });
          break;
        }
        case 'shutdown': {
          if (descriptorPath) {
            try { unlinkSync(descriptorPath); } catch { /* ignore */ }
          }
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
