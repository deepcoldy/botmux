import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __testOnly_resetBotRegistry, getBot, registerBot } from '../src/bot-registry.js';
import { startTurnReceivedReaction } from '../src/core/turn-reaction-receipt.js';
import type { DaemonSession } from '../src/core/types.js';
import { __testOnly_finishTurnReactions as finishTurnReactions } from '../src/core/worker-pool.js';
import { parseReactAsUserClientBody } from '../src/dashboard/im-user-bridge-api.js';
import { FeishuReactionBar } from '../src/dashboard/web/session-history/FeishuReactionBar.js';
import type { UserBridgeInfo } from '../src/dashboard/web/session-history/types.js';
import { ui } from '../src/dashboard/web/ui.js';
import { __testOnly_resetLarkGate, LarkCircuitOpenError } from '../src/im/lark/api-gate.js';
import { addReaction, MessageWithdrawnError } from '../src/im/lark/client.js';
import { extractLarkBusinessCode } from '../src/im/lark/lark-errors.js';
import { logger } from '../src/utils/logger.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

// Subset of official case-sensitive Feishu IM emoji_type keys for simulated endpoint tests.
const OFFICIAL_FEISHU_EMOJIS = new Set([
  'THUMBSUP', 'ThumbsDown', 'Fire', 'Hundred', 'GoGoGo', 'Get', 'OnIt', 'DONE', 'OK', 'JIAYI', 'HEART',
]);

function makeAxiosLarkError(
  status: number,
  code: number,
  msg: string,
  url = 'https://open.feishu.cn/open-apis/im/v1/messages/om_test/reactions',
) {
  return Object.assign(new Error(`Request failed with status code ${status}`), {
    name: 'AxiosError',
    isAxiosError: true,
    status,
    config: {
      method: 'post',
      url,
      headers: { Authorization: 'Bearer t-secret-leak-sentinel' },
    },
    response: {
      status,
      data: { code, msg, log_id: 'log_rx_test' },
    },
  });
}

function createFakeLarkReactionEndpoint(mode: 'http400' | 'http200' = 'http400') {
  const sent: Array<{ messageId: string; emojiType: string }> = [];
  const create = vi.fn(async (req: { path: { message_id: string }; data: { reaction_type: { emoji_type: string } } }) => {
    const messageId = req.path.message_id;
    const emojiType = req.data.reaction_type.emoji_type;
    sent.push({ messageId, emojiType });
    if (!OFFICIAL_FEISHU_EMOJIS.has(emojiType)) {
      if (mode === 'http400') {
        throw makeAxiosLarkError(
          400,
          231001,
          'reaction type is invalid',
          `https://open.feishu.cn/open-apis/im/v1/messages/${messageId}/reactions`,
        );
      }
      return { code: 231001, msg: 'reaction type is invalid' };
    }
    return { code: 0, data: { reaction_id: `rid_${sent.length}` } };
  });
  const del = vi.fn(async () => ({ code: 0 }));
  return { sent, create, del };
}

function mountFakeReactionClient(
  appId: string,
  opts: { receivedReactionEmoji?: string; doneReactionEmoji?: string; disableStreamingCard?: boolean } = {},
  mode: 'http400' | 'http200' = 'http400',
) {
  const state = registerBot({
    larkAppId: appId,
    larkAppSecret: 'fixture-secret',
    cliId: 'codex',
    allowedUsers: ['ou_owner'],
    disableStreamingCard: opts.disableStreamingCard ?? true,
    receivedReactionEmoji: opts.receivedReactionEmoji,
    doneReactionEmoji: opts.doneReactionEmoji,
  });
  const endpoint = createFakeLarkReactionEndpoint(mode);
  (state.client as any).im = {
    ...(state.client as any).im,
    v1: {
      ...(state.client as any).im?.v1,
      messageReaction: { create: endpoint.create, delete: endpoint.del },
    },
  };
  return endpoint;
}

function makeDs(appId: string, overrides: Partial<DaemonSession> = {}): DaemonSession {
  return {
    session: {
      sessionId: 'sess-rx-test',
      chatId: 'oc_rx_chat',
      rootMessageId: 'om_rx_root',
      status: 'active',
    },
    larkAppId: appId,
    chatId: 'oc_rx_chat',
    scope: 'chat',
    ...overrides,
  } as unknown as DaemonSession;
}

function collectText(node: TestRenderer.ReactTestInstance): string {
  return node.children
    .map(child => (typeof child === 'string' ? child : collectText(child)))
    .join('');
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function setDashboardLocale(locale: 'zh' | 'en'): void {
  const prevWindow = (globalThis as any).window;
  const prevDocument = (globalThis as any).document;
  if (!prevWindow) {
    (globalThis as any).window = {
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    };
  }
  if (!prevDocument?.documentElement) {
    (globalThis as any).document = {
      ...(prevDocument ?? {}),
      documentElement: { lang: 'zh-CN' },
    };
  }
  try {
    ui.setLocale(locale);
  } finally {
    if (!prevWindow) delete (globalThis as any).window;
    if (!prevDocument?.documentElement) {
      if (prevDocument === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = prevDocument;
    }
  }
}

describe('Feishu reaction invalid-type (231001) and failure feedback', () => {
  const APP = 'cli_rx_feedback';
  let tempDir: string;
  let renderer: TestRenderer.ReactTestRenderer | null = null;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'botmux-rx-feedback-'));
    __testOnly_resetBotRegistry();
    __testOnly_resetLarkGate();
    vi.stubEnv('BOTMUX_LARK_QPS', '100000');
    vi.stubEnv('BOTMUX_LARK_GATE_RETRY_MAX_ATTEMPTS', '1');
    vi.stubEnv('BOTMUX_LARK_GATE_CIRCUIT_FAILURE_THRESHOLD', '3');
    setDashboardLocale('zh');
  });

  afterEach(() => {
    if (renderer) {
      act(() => { renderer!.unmount(); });
      renderer = null;
    }
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    __testOnly_resetBotRegistry();
    __testOnly_resetLarkGate();
    rmSync(tempDir, { recursive: true, force: true });
    setDashboardLocale('zh');
  });

  describe('addReaction client boundary', () => {
    it('preserves valid native mixed-case and uppercase Feishu emoji_type names verbatim', async () => {
      const endpoint = mountFakeReactionClient(APP);
      const validNames = ['ThumbsDown', 'Fire', 'Hundred', 'GoGoGo', 'Get', 'OnIt', 'THUMBSUP', 'DONE', 'JIAYI'];
      for (const emojiType of validNames) {
        const rid = await addReaction(APP, 'om_valid_1', emojiType);
        expect(rid).toMatch(/^rid_/);
      }
      expect(endpoint.sent.map(item => item.emojiType)).toEqual(validNames);
    });

    it('turns Feishu HTTP 400 code 231001 into an actionable non-retryable error without leaking tokens or tripping the circuit', async () => {
      const endpoint = mountFakeReactionClient(APP, {}, 'http400');

      for (const badEmoji of ['THUMBSDOWN', 'FIRE', 'HUNDRED', 'ROCKET']) {
        let caught: unknown;
        try {
          await addReaction(APP, 'om_bad_400', badEmoji);
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(Error);
        expect(extractLarkBusinessCode(caught)).toBe(231001);
        const msg = (caught as Error).message;
        expect(msg).toContain(badEmoji);
        expect(msg).toContain('231001');
        expect(msg).toMatch(/case-sensitive|区分大小写/i);
        expect(msg).not.toContain('t-secret-leak-sentinel');
        expect(msg).not.toContain('Bearer');
      }

      // 4 invalid-type failures (> circuitFailureThreshold=3) must neither retry nor open the circuit.
      expect(endpoint.create).toHaveBeenCalledTimes(4);
      await expect(addReaction(APP, 'om_after_bad', 'ThumbsDown')).resolves.toMatch(/^rid_/);
    });

    it('turns Feishu HTTP 200 code 231001 into the same actionable error', async () => {
      mountFakeReactionClient(APP, {}, 'http200');
      let caught: unknown;
      try {
        await addReaction(APP, 'om_bad_200', 'Thumbsup');
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(extractLarkBusinessCode(caught)).toBe(231001);
      expect((caught as Error).message).toContain('Thumbsup');
      expect((caught as Error).message).toMatch(/case-sensitive|区分大小写/i);
    });

    it('negative control: transient HTTP 500 still retries and is not misclassified as 231001', async () => {
      const endpoint = mountFakeReactionClient(APP);
      endpoint.create
        .mockRejectedValueOnce(makeAxiosLarkError(500, 2200, 'internal error'))
        .mockResolvedValueOnce({ code: 0, data: { reaction_id: 'rid_recovered' } });

      await expect(addReaction(APP, 'om_retry_500', 'GoGoGo')).resolves.toBe('rid_recovered');
      expect(endpoint.create).toHaveBeenCalledTimes(2);
    });
  });

  describe('IM turn receipt and completion reaction diagnostics', () => {
    it('warns with actionable config guidance when receivedReactionEmoji is rejected with 231001 and does not block turn handling', async () => {
      mountFakeReactionClient(APP, { receivedReactionEmoji: 'THUMBSDOWN' }, 'http400');
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const ds = makeDs(APP);

      const pending = startTurnReceivedReaction(ds, 'om_turn_bad_rx', 'om_turn_bad_rx');
      expect(pending).toBeDefined();
      await expect(pending).resolves.toBeUndefined();

      expect(warnSpy).toHaveBeenCalledTimes(1);
      const line = warnSpy.mock.calls[0].map(String).join(' ');
      expect(line).toContain(APP);
      expect(line).toContain('om_turn_bad_rx');
      expect(line).toContain('THUMBSDOWN');
      expect(line).toContain('231001');
      expect(line).toContain('receivedReactionEmoji');
      expect(line).not.toContain('t-secret-leak-sentinel');
      expect(line).not.toContain('Bearer');
    });

    it('warns with actionable doneReactionEmoji guidance on 231001 while still settling the batch', async () => {
      const endpoint = mountFakeReactionClient(APP, { receivedReactionEmoji: 'GoGoGo', doneReactionEmoji: 'FIRE' }, 'http400');
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const ds = makeDs(APP, {
        pendingAckReactions: [
          { messageId: 'om_done_1', turnId: 'turn_done_1', reactionId: 'rid_open_1' },
          { messageId: 'om_done_2', turnId: 'turn_done_1', reactionId: 'rid_open_2' },
        ],
      });

      await finishTurnReactions(ds, { turnId: 'turn_done_1', delivered: true, owns: () => true });

      // Received reactions were still removed for both messages, and pending list cleared.
      expect(endpoint.del).toHaveBeenCalledTimes(2);
      expect(ds.pendingAckReactions).toEqual([]);
      expect(warnSpy).toHaveBeenCalledTimes(2);
      const line = warnSpy.mock.calls[0].map(String).join(' ');
      expect(line).toContain(APP);
      expect(line).toContain('om_done_1');
      expect(line).toContain('FIRE');
      expect(line).toContain('231001');
      expect(line).toContain('doneReactionEmoji');
    });

    it('warns on missing app scope (99991672) and network failures during receipt reaction', async () => {
      const endpoint = mountFakeReactionClient(APP, { receivedReactionEmoji: 'GoGoGo' });
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const ds = makeDs(APP);

      endpoint.create.mockRejectedValueOnce(makeAxiosLarkError(400, 99991672, 'Access denied'));
      await expect(startTurnReceivedReaction(ds, 'om_scope_fail', 'om_scope_fail')).resolves.toBeUndefined();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      const scopeLine = warnSpy.mock.calls[0].map(String).join(' ');
      expect(scopeLine).toContain('99991672');
      expect(scopeLine).toContain('im:message.reactions:write_only');
      expect(scopeLine).not.toContain('t-secret-leak-sentinel');

      endpoint.create.mockRejectedValue(new Error('connect ETIMEDOUT'));
      await expect(startTurnReceivedReaction(ds, 'om_net_fail', 'om_net_fail')).resolves.toBeUndefined();
      expect(warnSpy).toHaveBeenCalledTimes(2);
      const netLine = warnSpy.mock.calls[1].map(String).join(' ');
      expect(netLine).toContain('om_net_fail');
      expect(netLine).toContain('GoGoGo');
      expect(netLine).toContain('ETIMEDOUT');
    });

    it('negative controls: stays quiet on valid reactions, withdrawn/deleted messages, and open circuit', async () => {
      const endpoint = mountFakeReactionClient(APP, { receivedReactionEmoji: 'ThumbsDown' });
      const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const ds = makeDs(APP);

      // Valid reaction: no warning.
      await expect(startTurnReceivedReaction(ds, 'om_ok', 'om_ok')).resolves.toMatch(/^rid_/);
      expect(warnSpy).not.toHaveBeenCalled();

      // Withdrawn (230011) and deleted (230110) and MessageWithdrawnError: no warning spam.
      endpoint.create.mockRejectedValueOnce(makeAxiosLarkError(400, 230011, 'message withdrawn'));
      await expect(startTurnReceivedReaction(ds, 'om_withdrawn', 'om_withdrawn')).resolves.toBeUndefined();
      endpoint.create.mockRejectedValueOnce(new MessageWithdrawnError('om_withdrawn_err'));
      await expect(startTurnReceivedReaction(ds, 'om_withdrawn_err', 'om_withdrawn_err')).resolves.toBeUndefined();
      endpoint.create.mockRejectedValueOnce(makeAxiosLarkError(400, 230110, 'message deleted'));
      await expect(startTurnReceivedReaction(ds, 'om_deleted', 'om_deleted')).resolves.toBeUndefined();
      endpoint.create.mockRejectedValueOnce(new LarkCircuitOpenError(APP, Date.now()));
      await expect(startTurnReceivedReaction(ds, 'om_circuit', 'om_circuit')).resolves.toBeUndefined();

      expect(warnSpy).not.toHaveBeenCalled();
    });
  });

  describe('Dashboard reaction bar and react-as-user feedback', () => {
    const bridge: UserBridgeInfo = {
      pluginId: 'bridge-lark',
      displayName: 'Lark Bridge',
      platform: 'lark',
      ready: true,
      authenticated: true,
      capabilities: ['react'],
      features: { react: true },
      user: { id: 'ou_me', name: 'Me' },
    };

    it('gives actionable message on parseReactAsUserClientBody invalid format while preserving valid mixed-case names', () => {
      const bad = parseReactAsUserClientBody({ messageId: 'om_1', emojiType: '🚀' });
      expect(bad.ok).toBe(false);
      if (!bad.ok) {
        expect(bad.code).toBe('invalid_emoji_type');
        expect(bad.message).toContain('ThumbsDown');
      }
      for (const emojiType of ['ThumbsDown', 'Fire', 'Hundred', 'GoGoGo', 'THUMBSUP']) {
        expect(parseReactAsUserClientBody({ messageId: 'om_1', emojiType })).toEqual({
          ok: true,
          value: { messageId: 'om_1', emojiType, action: 'add' },
        });
      }
    });

    it.each([
      { locale: 'zh' as const, body: { ok: false, code: '231001', message: 'reaction type is invalid' }, expectPattern: /区分大小写|不支持该表情/, forbidPattern: /reaction type is invalid/ },
      { locale: 'en' as const, body: { ok: false, code: 'invalid_emoji_type', message: 'emojiType 格式非法' }, expectPattern: /case-sensitive/i, forbidPattern: /[\u4e00-\u9fff]/ },
      { locale: 'zh' as const, body: { ok: false, code: 'upstream_error', message: 'Feishu API failed (code: 231001)' }, expectPattern: /ThumbsDown/, forbidPattern: /Feishu API failed/ },
    ])('shows localized actionable feedback and rolls back optimistic UI on rejected reaction ($locale, $body.code)', async ({ locale, body, expectPattern, forbidPattern }) => {
      setDashboardLocale(locale);
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      })));

      await act(async () => {
        renderer = TestRenderer.create(React.createElement(FeishuReactionBar, {
          reactions: [{ emojiType: 'ROCKET', count: 1, operators: [{ id: 'ou_other', type: 'user' }] }],
          sessionId: 'sess-ui-rx',
          messageId: 'om_ui_1',
          bridge,
        }));
      });

      const pill = renderer!.root.findByProps({ className: 'fh-reaction-pill' });
      await act(async () => { pill.props.onClick(); });
      await flush();

      // Optimistic count rolled back from 2 to 1.
      const countNode = renderer!.root.findByProps({ className: 'fh-reaction-count' });
      expect(collectText(countNode)).toBe('1');

      const alertNode = renderer!.root.findByProps({ role: 'alert' });
      const alertText = collectText(alertNode);
      expect(alertText).toMatch(expectPattern);
      expect(alertText).not.toMatch(forbidPattern);
    });

    it('negative control: non-231001 bridge errors keep standard failure message and roll back optimistic UI', async () => {
      setDashboardLocale('en');
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
        ok: false,
        code: 'bridge_not_ready',
        message: 'bridge offline',
      }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      })));

      await act(async () => {
        renderer = TestRenderer.create(React.createElement(FeishuReactionBar, {
          reactions: [{ emojiType: 'THUMBSUP', count: 1, operators: [{ id: 'ou_other', type: 'user' }] }],
          sessionId: 'sess-ui-rx',
          messageId: 'om_ui_2',
          bridge,
        }));
      });

      const pill = renderer!.root.findByProps({ className: 'fh-reaction-pill' });
      await act(async () => { pill.props.onClick(); });
      await flush();

      expect(collectText(renderer!.root.findByProps({ className: 'fh-reaction-count' }))).toBe('1');
      const alertText = collectText(renderer!.root.findByProps({ role: 'alert' }));
      expect(alertText).toContain('bridge offline');
      expect(alertText).not.toMatch(/case-sensitive/i);
    });
  });
});
