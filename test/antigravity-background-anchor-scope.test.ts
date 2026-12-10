import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  antigravityBackgroundDeliveryPath,
  completeAntigravityBackgroundDelivery,
  beginAntigravityBackgroundDelivery,
  skipAntigravityBackgroundDelivery,
  readAntigravityBackgroundDelivery,
} from '../src/services/antigravity-background-delivery.js';
import { loadWorkerPoolMessageHandlers } from './helpers/worker-pool-message-harness.js';
import {
  isAntigravityBackgroundReply,
  isAntigravityOrdinaryProgress,
} from '../src/services/antigravity-background-reply.js';
import { bridgePostText } from '../src/services/bridge-fallback-gate.js';
import { sessionAnchorId } from '../src/core/types.js';

afterEach(() => vi.restoreAllMocks());

/**
 * 聊天（chat-scope）会话的 session.rootMessageId 可能是建群横幅 id（仅留痕），
 * 而 worker init 拿到的 rootMessageId 是 sessionAnchorId()=chatId。持久回执必须按
 * worker 实际使用的锚点落键，否则重启/重绑后 worker 读不到 daemon 的 intent/receipt。
 */
describe('Antigravity background delivery identity anchor', () => {
  it('keys the journal on sessionAnchorId for chat-scope sessions', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pr5026-anchor-'));
    try {
      const sessionId = 'sid-chat-scope';
      const chatId = 'oc_chat_123';
      const bannerRoot = 'om_banner_456';
      const path = antigravityBackgroundDeliveryPath(root, sessionId)!;
      const provider = new Map<string, string>();
      const scope: Record<string, any> = {
        ds: {
          scope: 'chat',
          chatId,
          session: { sessionId, rootMessageId: bannerRoot },
          larkAppId: 'app',
        },
        config: { session: { dataDir: root } },
        effectiveCliId: 'antigravity',
        getBot: () => ({ config: { followUpReply: true } }),
        isAntigravityBackgroundReply,
        isAntigravityOrdinaryProgress,
        managedAuxUiSuppressed: () => false,
        localeForBot: () => 'en',
        ABSORBED_REPLY_MAX_CHARS: 10000,
        repairReplyMarkdown: (s: string) => s,
        buildCanonicalFinalReplyCard: ({ markdown }: any) => markdown,
        buildContextualReplyCard: () => '{}',
        daemonCardLocalHomeLinkMode: () => undefined,
        isMeetingDrivenTurn: () => false,
        frozenReplyContextForTurn: () => ({ target: undefined }),
        fallbackTurnId: (_d: unknown, id: string) => id,
        antigravityBackgroundDeliveryPath,
        beginAntigravityBackgroundDelivery,
        completeAntigravityBackgroundDelivery,
        skipAntigravityBackgroundDelivery,
        bridgePostText,
        absorbedReplyUuid: (sid: string, tid: string, uid: string) => `ar_${sid}_${tid}_${uid}`,
        beginFinalOutputDelivery: () => () => {},
        ownsLifecycleMutation: () => true,
        deliverWithRetry: async (fn: () => Promise<string>) => ({ delivered: true as const, value: await fn() }),
        scopedReply: vi.fn(async (_body: string, _kind: string, _turn: string, opts: any) => {
          if (!provider.has(opts.uuid)) provider.set(opts.uuid, `post-${provider.size + 1}`);
          return provider.get(opts.uuid)!;
        }),
        worker: { killed: false, send: vi.fn() },
        logger: { debug: () => {}, warn: () => {}, error: () => {}, info: () => {} },
        t: 'test',
      };
      const handle = loadWorkerPoolMessageHandlers(['absorbed_reply'], scope, true);

      const msg = {
        type: 'absorbed_reply',
        turnId: 'turn-chat',
        dispatchAttempt: 0,
        replyUuid: 'uuid-1',
        answer: 'Chat scope body',
        source: 'text',
        progress: true,
        backgroundProgress: true,
      };
      await handle(msg);

      // The worker-side identity uses the init anchor (chatId for chat scope).
      const workerIdentity = {
        turnId: 'turn-chat',
        dispatchAttempt: 0,
        chatId,
        rootMessageId: sessionAnchorId(scope.ds),
        text: bridgePostText('Chat scope body', false),
      };
      expect(workerIdentity.rootMessageId).toBe(chatId);
      const record = readAntigravityBackgroundDelivery(path, workerIdentity);
      expect(record).toBeDefined();
      expect(record?.status).toBe('delivered');

      // The raw audit root must NOT be the key the worker reads.
      const auditIdentity = { ...workerIdentity, rootMessageId: bannerRoot };
      expect(readAntigravityBackgroundDelivery(path, auditIdentity)).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
