/**
 * card-handler 🔊 语音总结 动作：空闲时注入会话精简指令；执行中只提示，不打断当前回合。
 * Run: pnpm vitest run test/card-handler-voice.test.ts
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient { constructor(public opts: Record<string, unknown>) {} }
  return { Client: FakeClient };
});

import * as sessionStore from '../src/services/session-store.js';
import * as types from '../src/core/types.js';
import * as registry from '../src/bot-registry.js';
import * as handler from '../src/im/lark/card-handler.js';

const deps = { activeSessions: new Map(), sessionReply: vi.fn(async () => 'mid'), lastRepoScan: new Map() } as any;

function fakeSession(workerSend: ReturnType<typeof vi.fn>, killed = false, lastScreenStatus = 'idle'): any {
  return {
    larkAppId: 'h1',
    chatId: 'oc_1',
    rootMessageId: 'om_root',
    scope: 'thread',
    hasHistory: true,
    worker: { send: workerSend, killed },
    lastScreenStatus,
    session: { sessionId: 'sess1', cliId: 'claude-code' },
  };
}

function voiceAction(openMsgId?: string): any {
  const data: any = {
    operator: { open_id: 'ou_clicker' },
    action: { value: { action: 'voice_summary', root_id: 'om_root', session_id: 'sess1', lark_app_id: 'h1', chat_id: 'oc_1' } },
  };
  if (openMsgId) data.context = { open_message_id: openMsgId };
  return data;
}

function retryAction(): any {
  return {
    operator: { open_id: 'ou_clicker' },
    action: { value: { action: 'retry_last_task', root_id: 'om_root', session_id: 'sess1', lark_app_id: 'h1', chat_id: 'oc_1' } },
  };
}

async function fresh() {
  registry.__testOnly_resetBotRegistry();
  sessionStore.init('h1');
  registry.loadBotConfigs().forEach((c) => registry.registerBot(c));
  return { types, handler };
}

beforeEach(() => {
  registry.__testOnly_resetBotRegistry();
  const dir = mkdtempSync(join(tmpdir(), 'botmux-cardvoice-'));
  const cfg = join(dir, 'bots.json');
  writeFileSync(cfg, JSON.stringify([{ larkAppId: 'h1', larkAppSecret: 's', cliId: 'claude-code' }], null, 2));
  vi.stubEnv('BOTS_CONFIG', cfg);
  vi.stubEnv('SESSION_DATA_DIR', dir);
  deps.activeSessions = new Map();
});
afterEach(() => { registry.__testOnly_resetBotRegistry(); vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('card-handler voice_summary', () => {
  it('injects a condense+speak instruction and returns the "please wait" toast', async () => {
    const { types, handler } = await fresh();
    const send = vi.fn();
    deps.activeSessions.set(types.sessionKey('om_root', 'h1'), fakeSession(send));

    const res = await handler.handleCardAction(voiceAction('om_card_inject'), deps, 'h1');

    expect(res?.toast?.type).toBe('success');
    expect(send).toHaveBeenCalledTimes(1);
    const msg = send.mock.calls[0][0];
    expect(msg.type).toBe('message');
    expect(msg.content).toContain('botmux send --voice');
    expect(msg.content).toContain('口语');
  });

  it('dedupes by card id: a second click on the same card only toasts, no re-inject', async () => {
    const { types, handler } = await fresh();
    const send = vi.fn();
    deps.activeSessions.set(types.sessionKey('om_root', 'h1'), fakeSession(send));

    const r1 = await handler.handleCardAction(voiceAction('om_card_dedupe'), deps, 'h1');
    const r2 = await handler.handleCardAction(voiceAction('om_card_dedupe'), deps, 'h1');

    expect(r1?.toast?.type).toBe('success');
    expect(r2?.toast?.type).toBe('info'); // already-on-the-way
    expect(send).toHaveBeenCalledTimes(1); // only the first click injected
  });

  it('does not inject when the worker is mid-turn, and does not consume the dedupe key', async () => {
    const { types, handler } = await fresh();
    const send = vi.fn();
    const ds = fakeSession(send, false, 'working');
    deps.activeSessions.set(types.sessionKey('om_root', 'h1'), ds);

    const busy = await handler.handleCardAction(voiceAction('om_card_busy'), deps, 'h1');
    expect(busy?.toast?.type).toBe('warning');
    expect(busy?.toast?.content).toContain('执行中');
    expect(send).not.toHaveBeenCalled();

    ds.lastScreenStatus = 'idle';
    const idle = await handler.handleCardAction(voiceAction('om_card_busy'), deps, 'h1');
    expect(idle?.toast?.type).toBe('success');
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('does not consume the dedupe key when live IPC rejects the voice turn', async () => {
    const { types, handler } = await fresh();
    const send = vi.fn()
      .mockImplementationOnce(() => { throw new Error('worker exited'); })
      .mockImplementationOnce(() => {});
    deps.activeSessions.set(types.sessionKey('om_root', 'h1'), fakeSession(send));

    const failed = await handler.handleCardAction(voiceAction('om_retryable_voice'), deps, 'h1');
    const retried = await handler.handleCardAction(voiceAction('om_retryable_voice'), deps, 'h1');

    expect(failed?.toast?.type).toBe('warning');
    expect(retried?.toast?.type).toBe('success');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('a re-click while the voice is still generating (worker back to working) says "already", not "busy"', async () => {
    const { types, handler } = await fresh();
    const send = vi.fn();
    const ds = fakeSession(send, false, 'idle');
    deps.activeSessions.set(types.sessionKey('om_root', 'h1'), ds);

    const first = await handler.handleCardAction(voiceAction('om_card_reclick'), deps, 'h1');
    expect(first?.toast?.type).toBe('success'); // triggered
    expect(send).toHaveBeenCalledTimes(1);

    // Injecting the voice instruction flips the worker back to working; a second
    // click on the same card must surface the dedupe "already on the way" hint,
    // not the busy toast (dedupe read is ordered before the busy guard).
    ds.lastScreenStatus = 'working';
    const second = await handler.handleCardAction(voiceAction('om_card_reclick'), deps, 'h1');
    expect(second?.toast?.type).toBe('info');
    expect(second?.toast?.content).toContain('已经在生成语音');
    expect(send).toHaveBeenCalledTimes(1); // no re-inject
  });

  it('session offline → warning toast, no injection', async () => {
    const { handler } = await fresh();
    // activeSessions empty → ds resolves to undefined
    const res = await handler.handleCardAction(voiceAction('om_card_offline'), deps, 'h1');
    expect(res?.toast?.type).toBe('warning');
  });

  it('unauthorized user (not canTalk/canOperate) → needs-auth toast, no injection', async () => {
    // Bot WITH an allowlist; clicker (ou_clicker) is NOT on it → blocked.
    const dir = mkdtempSync(join(tmpdir(), 'botmux-cardvoice-auth-'));
    const cfg = join(dir, 'bots.json');
    writeFileSync(cfg, JSON.stringify([{ larkAppId: 'h1', larkAppSecret: 's', cliId: 'claude-code', allowedUsers: ['ou_owner'] }], null, 2));
    process.env.BOTS_CONFIG = cfg;
    const { types, handler } = await fresh();
    const send = vi.fn();
    deps.activeSessions.set(types.sessionKey('om_root', 'h1'), fakeSession(send));

    const res = await handler.handleCardAction(voiceAction('om_card_unauth'), deps, 'h1'); // operator = ou_clicker
    expect(res?.toast?.type).toBe('warning');
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps the voice button action clean in Codex App while hiding its instruction', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-cardvoice-clean-'));
    const cfg = join(dir, 'bots.json');
    writeFileSync(cfg, JSON.stringify([{
      larkAppId: 'h1',
      larkAppSecret: 's',
      cliId: 'codex-app',
      codexAppCleanInput: true,
    }], null, 2));
    process.env.BOTS_CONFIG = cfg;
    const { types, handler } = await fresh();
    const send = vi.fn();
    const ds = fakeSession(send);
    ds.session.cliId = 'codex-app';
    deps.activeSessions.set(types.sessionKey('om_root', 'h1'), ds);

    await handler.handleCardAction(voiceAction('om_clean_voice'), deps, 'h1');

    const msg = send.mock.calls[0][0];
    expect(msg.codexAppInput.text).toBe('生成语音总结');
    expect(msg.codexAppInput.text).not.toContain('botmux send --voice');
    expect(Object.values(msg.codexAppInput.additionalContext).map((entry: any) => entry.value).join(''))
      .toContain('botmux send --voice');
  });
});

describe('card-handler retry_last_task', () => {
  it('keeps retry eligibility and visible state unchanged when live IPC rejects acceptance', async () => {
    const { types, handler } = await fresh();
    const send = vi.fn()
      .mockImplementationOnce(() => { throw new Error('worker exited'); })
      .mockImplementationOnce(() => {});
    const ds = fakeSession(send);
    ds.lastCliInput = '<user_message>retry me</user_message>';
    ds.lastUserPrompt = 'retry me';
    ds.usageLimit = { retryReady: true, retryAtMs: 0, retryLabel: 'now' };
    deps.activeSessions.set(types.sessionKey('om_root', 'h1'), ds);

    await handler.handleCardAction(retryAction(), deps, 'h1');

    expect(ds.usageLimit).toMatchObject({ retryReady: true, retryLabel: 'now' });
    expect(ds.lastScreenStatus).toBe('idle');
    expect(deps.sessionReply).toHaveBeenCalledWith(
      'om_root',
      expect.stringContaining('重试状态已失效'),
      undefined,
      'h1',
    );

    await handler.handleCardAction(retryAction(), deps, 'h1');
    expect(send).toHaveBeenCalledTimes(2);
    expect(ds.usageLimit).toBeUndefined();
    expect(ds.lastScreenStatus).toBe('working');
  });

  it('preserves the clean Codex App sidecar when retrying a completed turn', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-cardretry-clean-'));
    const cfg = join(dir, 'bots.json');
    writeFileSync(cfg, JSON.stringify([{
      larkAppId: 'h1',
      larkAppSecret: 's',
      cliId: 'codex-app',
      codexAppCleanInput: true,
    }], null, 2));
    process.env.BOTS_CONFIG = cfg;

    const { types, handler } = await fresh();
    const send = vi.fn();
    const ds = fakeSession(send);
    ds.session.cliId = 'codex-app';
    ds.lastCliInput = '<user_message>clean retry</user_message>';
    ds.lastCodexAppInput = {
      text: 'clean retry',
      additionalContext: {
        botmux_sender: { kind: 'untrusted', value: 'sender metadata' },
      },
      clientUserMessageId: 'om_original',
    };
    ds.lastUserPrompt = 'clean retry';
    ds.usageLimit = { retryReady: true, retryAtMs: 0, retryLabel: 'now' };
    deps.activeSessions.set(types.sessionKey('om_root', 'h1'), ds);

    await handler.handleCardAction(retryAction(), deps, 'h1');

    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({
      type: 'message',
      content: '<user_message>clean retry</user_message>',
      codexAppInput: {
        text: 'clean retry',
        additionalContext: ds.lastCodexAppInput.additionalContext,
      },
    });
    // A replay must never reuse the completed native turn's routing id. The
    // durable Codex App dispatcher assigns a fresh synthetic identity so this
    // retry has its own ledger ownership and final attribution.
    expect(send.mock.calls[0][0].codexAppInput.clientUserMessageId)
      .toBe(ds.lastCliInputTurnId);
    expect(ds.lastCliInputTurnId).toEqual(expect.any(String));
    expect(send.mock.calls[0][0].codexAppInput.clientUserMessageId).not.toBe('om_original');
    expect(send.mock.calls[0][0].codexAppDispatchId).toEqual(expect.any(String));
  });
});
