import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/im/lark/client.js', () => ({
  sendUserMessage: vi.fn(async () => 'om_dm'),
  sendEphemeralCard: vi.fn(async () => 'om_ephemeral'),
  updateMessage: vi.fn(async () => undefined),
  deleteEphemeralCard: vi.fn(async () => true),
}));

vi.mock('../src/utils/user-token.js', () => ({
  handleCallbackUrlDetailed: vi.fn(),
  isCallbackUrl: vi.fn((text: string) => {
    try {
      const url = new URL(text);
      return !!url.searchParams.get('code') && !!url.searchParams.get('state');
    } catch { return false; }
  }),
  reissueAuthorizationCodeWithLoopback: vi.fn(),
}));

import {
  buildUserAuthorizationCard,
  deliverUserAuthorizationCard,
  handleUserAuthorizationCardAction,
  USER_OAUTH_LOOPBACK_ACTION,
  USER_OAUTH_RESTART_ACTION,
  USER_OAUTH_SUBMIT_ACTION,
  __testOnly_resetUserAuthorizationCards,
} from '../src/core/user-authorization-card.js';
import { sessionAuthRequests } from '../src/core/session-auth-requests.js';
import {
  deleteEphemeralCard,
  sendEphemeralCard,
  sendUserMessage,
  updateMessage,
} from '../src/im/lark/client.js';
import { handleCallbackUrlDetailed, reissueAuthorizationCodeWithLoopback } from '../src/utils/user-token.js';
import type { UserAuthorizationRequest } from '../src/utils/user-token.js';
import { __testOnly_resetBotRegistry, registerBot } from '../src/bot-registry.js';

const APP = 'cli_card';
const USER = 'ou_requester';
const STATE = 'a'.repeat(64);
const NEXT_STATE = 'b'.repeat(64);

function authorization(state = STATE, loopback = false): UserAuthorizationRequest {
  const redirect = loopback ? 'http://127.0.0.1:9768/callback' : 'https://m-machine.example.com/oauth/callback';
  return {
    authUrl: `https://accounts.feishu.cn/open-apis/authen/v1/authorize?response_type=code&state=${state}&redirect_uri=${encodeURIComponent(redirect)}`,
    expiresIn: 300,
    scopes: ['im:message:readonly', 'offline_access', 'im:chat:read'],
    flow: 'authorization_code',
    state,
    poll: vi.fn(async () => ({ status: 'pending' as const })),
  };
}

async function deliver(auth = authorization(), restart?: () => Promise<UserAuthorizationRequest>, notice?: string) {
  const replyCard = vi.fn(async () => 'om_card');
  const replyText = vi.fn(async () => 'om_text');
  const result = await deliverUserAuthorizationCard({
    appId: APP, botName: 'Test bot', openId: USER, locale: 'zh', privateChat: true,
    authorization: auth, replyText, replyCard,
    ...(restart ? { restart } : {}),
    ...(notice ? { notice } : {}),
  });
  expect(result).toMatchObject({ delivery: 'inline', messageId: 'om_card' });
  return { replyCard, replyText };
}

function action(name: string, state = STATE, openId = USER, form?: Record<string, unknown>) {
  return {
    operator: { open_id: openId },
    action: { value: { action: name, state }, ...(form ? { form_value: form } : {}) },
    context: { open_message_id: 'om_card' },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  registerBot({ larkAppId: APP, larkAppSecret: 'card-secret', cliId: 'claude-code', apiOnly: true });
});

afterEach(() => {
  __testOnly_resetUserAuthorizationCards();
  sessionAuthRequests.disposeAndClear();
  __testOnly_resetBotRegistry();
  vi.useRealTimers();
});

describe('user authorization Card 2.0', () => {
  it('renders scopes, automatic completion and the 20029 loopback action', () => {
    const card = buildUserAuthorizationCard({ appId: APP, botName: 'Test bot', openId: USER, authorization: authorization(), locale: 'zh' });
    const body = JSON.stringify(card);
    expect(card).toMatchObject({ schema: '2.0', header: { template: 'blue' } });
    expect(body).toContain('前往飞书授权');
    expect(body).toContain('im:chat:read');
    expect(body).toContain('读取群聊信息');
    expect(body).toContain('5 分钟');
    expect(body).toContain(USER_OAUTH_LOOPBACK_ACTION);
    expect(body).not.toContain(USER_OAUTH_SUBMIT_ACTION);
  });

  it('renders a required callback input and submit action in loopback mode', () => {
    const body = JSON.stringify(buildUserAuthorizationCard({
      appId: APP, botName: 'Test bot', openId: USER, authorization: authorization(STATE, true), locale: 'zh',
    }));
    expect(body).toContain('"tag":"form"');
    expect(body).toContain('"name":"oauth_callback_url"');
    expect(body).toContain('"required":true');
    expect(body).toContain(USER_OAUTH_SUBMIT_ACTION);
  });

  it('delivers a group request only by interactive DM plus a link-free public hint', async () => {
    const replyText = vi.fn(async () => 'om_public');
    const result = await deliverUserAuthorizationCard({
      appId: APP, botName: 'Test bot', openId: USER, privateChat: false, chatId: 'oc_group',
      authorization: authorization(), replyText, replyCard: vi.fn(),
    });
    expect(result.delivery).toBe('dm');
    expect(sendUserMessage).toHaveBeenCalledWith(APP, USER, expect.stringContaining('"schema":"2.0"'), 'interactive');
    const publicText = replyText.mock.calls[0]?.[0] as string;
    expect(publicText).toContain('私聊');
    expect(publicText).not.toContain('https://accounts.feishu.cn');
  });

  it('falls back to a private DM of the same card when inline delivery fails', async () => {
    const replyText = vi.fn(async () => 'om_notice');
    const result = await deliverUserAuthorizationCard({
      appId: APP, botName: 'Test bot', openId: USER, privateChat: true, chatId: 'oc_p2p',
      authorization: authorization(), replyText,
      replyCard: vi.fn(async () => { throw new Error('session has no reply anchor'); }),
    });
    expect(result).toMatchObject({ delivery: 'dm', messageId: 'om_dm' });
    expect(sendUserMessage).toHaveBeenCalledWith(APP, USER, expect.stringContaining(STATE), 'interactive');
    expect(replyText).toHaveBeenCalledWith(expect.not.stringContaining('https://accounts.feishu.cn'));
  });

  it('rejects a non-owner and never exchanges their pasted callback', async () => {
    await deliver();
    const result = await handleUserAuthorizationCardAction(action(USER_OAUTH_SUBMIT_ACTION, STATE, 'ou_other', {
      oauth_callback_url: `http://127.0.0.1:9768/callback?code=x&state=${STATE}`,
    }), APP);
    expect(result.toast.type).toBe('error');
    expect(handleCallbackUrlDetailed).not.toHaveBeenCalled();
  });

  it('requires the exact bound message id, not only a matching operator', async () => {
    await deliver();
    const input = { ...action(USER_OAUTH_LOOPBACK_ACTION), context: undefined };
    const result = await handleUserAuthorizationCardAction(input, APP);
    expect(result.toast.type).toBe('error');
    expect(reissueAuthorizationCodeWithLoopback).not.toHaveBeenCalled();
  });

  it('rejects a callback for another state even when the requester clicks', async () => {
    await deliver(authorization(STATE, true));
    const result = await handleUserAuthorizationCardAction(action(USER_OAUTH_SUBMIT_ACTION, STATE, USER, {
      oauth_callback_url: `http://127.0.0.1:9768/callback?code=x&state=${NEXT_STATE}`,
    }), APP);
    expect(result.toast.content).toContain('完整回调链接');
    expect(handleCallbackUrlDetailed).not.toHaveBeenCalled();
  });

  it('reissues loopback with a fresh state and rebinds the existing session request', async () => {
    const original = authorization();
    const replacement = authorization(NEXT_STATE, true);
    vi.mocked(reissueAuthorizationCodeWithLoopback).mockReturnValue(replacement);
    sessionAuthRequests.set('request-1', {
      sessionId: 'session-1', appId: APP, callerOpenId: USER, identityTurnId: 'turn-1',
      authorization: original, isCurrent: () => true, isValid: () => true,
      status: 'pending', expiresAt: Date.now() + 60_000, poll: original.poll, dispose: vi.fn(),
    });
    await deliver(original);
    const result = await handleUserAuthorizationCardAction(action(USER_OAUTH_LOOPBACK_ACTION), APP);
    expect(reissueAuthorizationCodeWithLoopback).toHaveBeenCalledWith(STATE, undefined);
    expect(sessionAuthRequests.get('request-1')?.authorization).toBe(replacement);
    expect(JSON.stringify(result.card.data)).toContain(NEXT_STATE);
    expect(JSON.stringify(result.card.data)).toContain(USER_OAUTH_SUBMIT_ACTION);
  });

  it('submits the exact callback, checks app ownership and renders the success terminal', async () => {
    const auth = authorization(STATE, true);
    vi.mocked(auth.poll).mockResolvedValue({ status: 'ready', token: 'user-token' });
    vi.mocked(handleCallbackUrlDetailed).mockResolvedValue({ message: '✅ 授权成功', warning: '⚠️ 缺少一项权限说明' });
    await deliver(auth);
    const url = `http://127.0.0.1:9768/callback?code=code&state=${STATE}`;
    const result = await handleUserAuthorizationCardAction(action(USER_OAUTH_SUBMIT_ACTION, STATE, USER, {
      oauth_callback_url: url,
    }), APP);
    expect(handleCallbackUrlDetailed).toHaveBeenCalledWith(url, { expectedAppId: APP });
    const terminal = JSON.stringify(result.card.data);
    expect(terminal).toContain('✅ 授权已完成');
    expect(terminal).toContain('⚠️ 缺少一项权限说明');
    expect(terminal).not.toContain('前往飞书授权');
  });

  it('keeps an actionable retry after exchange failure and starts a fresh state', async () => {
    const auth = authorization(STATE, true);
    const replacement = authorization(NEXT_STATE, true);
    const restart = vi.fn(async () => replacement);
    vi.mocked(handleCallbackUrlDetailed).mockResolvedValue({ message: '❌ 授权失败：invalid_grant' });
    await deliver(auth, restart);
    const failed = await handleUserAuthorizationCardAction(action(USER_OAUTH_SUBMIT_ACTION, STATE, USER, {
      oauth_callback_url: `http://127.0.0.1:9768/callback?code=bad&state=${STATE}`,
    }), APP);
    expect(JSON.stringify(failed.card.data)).toContain('invalid_grant');
    expect(JSON.stringify(failed.card.data)).toContain(USER_OAUTH_RESTART_ACTION);
    const retried = await handleUserAuthorizationCardAction(action(USER_OAUTH_RESTART_ACTION), APP);
    expect(restart).toHaveBeenCalledOnce();
    expect(JSON.stringify(retried.card.data)).toContain(NEXT_STATE);
    expect(JSON.stringify(retried.card.data)).not.toContain('invalid_grant');
  });

  it('keeps a scope-fallback notice through callback failure and card restart', async () => {
    const auth = authorization(STATE, true);
    const replacement = authorization(NEXT_STATE, true);
    const restart = vi.fn(async () => replacement);
    const notice = '平台未开通所需 scope，本次改用当前 Bot 自有应用授权。';
    vi.mocked(handleCallbackUrlDetailed).mockResolvedValue({ message: '❌ 授权失败：invalid_grant' });
    const { replyCard } = await deliver(auth, restart, notice);
    expect(replyCard.mock.calls[0]?.[0]).toContain(notice);

    const failed = await handleUserAuthorizationCardAction(action(USER_OAUTH_SUBMIT_ACTION, STATE, USER, {
      oauth_callback_url: `http://127.0.0.1:9768/callback?code=bad&state=${STATE}`,
    }), APP);
    expect(JSON.stringify(failed.card.data)).toContain(notice);
    expect(JSON.stringify(failed.card.data)).toContain(USER_OAUTH_RESTART_ACTION);

    const retried = await handleUserAuthorizationCardAction(action(USER_OAUTH_RESTART_ACTION), APP);
    expect(restart).toHaveBeenCalledOnce();
    expect(JSON.stringify(retried.card.data)).toContain(NEXT_STATE);
    expect(JSON.stringify(retried.card.data)).toContain(notice);
    expect(JSON.stringify(retried.card.data)).not.toContain('invalid_grant');
  });

  it('keeps an actionable retry after the watcher settles a terminal expiry', async () => {
    vi.useFakeTimers();
    const auth = authorization(STATE, true);
    vi.mocked(auth.poll).mockResolvedValue({ status: 'failed', error: 'expired_token' });
    const replacement = authorization(NEXT_STATE, true);
    const restart = vi.fn(async () => replacement);
    await deliver(auth, restart);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(auth.poll).toHaveBeenCalled();

    // The terminal card offers retry; the other mutating actions stay closed.
    const loopback = await handleUserAuthorizationCardAction(action(USER_OAUTH_LOOPBACK_ACTION), APP);
    expect(loopback.toast.type).toBe('error');
    expect(reissueAuthorizationCodeWithLoopback).not.toHaveBeenCalled();

    const retried = await handleUserAuthorizationCardAction(action(USER_OAUTH_RESTART_ACTION), APP);
    expect(restart).toHaveBeenCalledOnce();
    expect(JSON.stringify(retried.card.data)).toContain(NEXT_STATE);
  });

  it('drops an old in-flight poll after loopback rebind and keeps the new watcher live', async () => {
    vi.useFakeTimers();
    let finishOld!: (result: { status: 'failed'; error: string; missingScopes: string[] }) => void;
    const original = authorization();
    original.poll = vi.fn(() => new Promise(resolve => { finishOld = resolve; }));
    const replacement = authorization(NEXT_STATE, true);
    vi.mocked(reissueAuthorizationCodeWithLoopback).mockReturnValue(replacement);
    await deliver(original);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(original.poll).toHaveBeenCalledOnce();
    await handleUserAuthorizationCardAction(action(USER_OAUTH_LOOPBACK_ACTION), APP);
    finishOld({ status: 'failed', error: 'authorization_scope_missing', missingScopes: ['im:chat:read'] });
    await vi.advanceTimersByTimeAsync(0);
    expect(updateMessage).not.toHaveBeenCalled();
    vi.mocked(replacement.poll).mockResolvedValue({ status: 'ready', token: 'new-state-token' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(updateMessage).toHaveBeenCalledWith(APP, 'om_card', expect.stringContaining('✅ 授权已完成'));
  });

  it('updates the original DM card after an automatic callback completes', async () => {
    vi.useFakeTimers();
    const auth = authorization();
    vi.mocked(auth.poll).mockResolvedValue({ status: 'ready', token: 'user-token' });
    await deliver(auth);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(updateMessage).toHaveBeenCalledWith(APP, 'om_card', expect.stringContaining('✅ 授权已完成'));
    const card = vi.mocked(updateMessage).mock.calls.at(-1)?.[2] as string;
    expect(card).not.toContain('前往飞书授权');
  });

  it('refreshes an ephemeral terminal by delete plus resend', async () => {
    vi.useFakeTimers();
    vi.mocked(sendUserMessage).mockRejectedValue(new Error('DM unavailable'));
    vi.mocked(sendEphemeralCard).mockResolvedValueOnce('om_ephemeral_1').mockResolvedValueOnce('om_ephemeral_2');
    const auth = authorization();
    vi.mocked(auth.poll).mockResolvedValue({ status: 'ready', token: 'user-token' });
    await deliverUserAuthorizationCard({
      appId: APP, botName: 'Test bot', openId: USER, privateChat: false, chatId: 'oc_group',
      authorization: auth, replyText: vi.fn(async () => 'om_public'), replyCard: vi.fn(),
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(deleteEphemeralCard).toHaveBeenCalledWith(APP, 'om_ephemeral_1');
    expect(sendEphemeralCard).toHaveBeenLastCalledWith(APP, 'oc_group', USER, expect.stringContaining('✅ 授权已完成'));
  });

  it('stops stateless device-flow card watchers on reset instead of leaking polls into later tests', async () => {
    vi.useFakeTimers();
    const poll = vi.fn(async () => ({ status: 'ready' as const, token: 'target-app-grant' }));
    await deliver({
      authUrl: 'https://accounts.feishu.cn/oauth/device?user_code=delegated',
      expiresIn: 600,
      scopes: ['offline_access', 'im:chat:read'],
      flow: 'device_code',
      poll,
    });

    __testOnly_resetUserAuthorizationCards();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(poll).not.toHaveBeenCalled();
    expect(updateMessage).not.toHaveBeenCalled();
  });

  it('ignores an in-flight poll that resolves after reset without patching or rescheduling', async () => {
    vi.useFakeTimers();
    let finishPoll!: (result: { status: 'pending' } | { status: 'ready'; token: string }) => void;
    const poll = vi.fn(() => new Promise<{ status: 'pending' } | { status: 'ready'; token: string }>(resolve => {
      finishPoll = resolve;
    }));
    await deliver({
      authUrl: 'https://accounts.feishu.cn/oauth/device?user_code=inflight',
      expiresIn: 600,
      scopes: ['offline_access', 'im:chat:read'],
      flow: 'device_code',
      poll,
    });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(poll).toHaveBeenCalledOnce();
    __testOnly_resetUserAuthorizationCards();
    finishPoll({ status: 'pending' });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(poll).toHaveBeenCalledOnce();
    expect(updateMessage).not.toHaveBeenCalled();

    let finishReady!: (result: { status: 'ready'; token: string }) => void;
    const readyPoll = vi.fn(() => new Promise<{ status: 'ready'; token: string }>(resolve => {
      finishReady = resolve;
    }));
    await deliver({
      authUrl: 'https://accounts.feishu.cn/oauth/device?user_code=inflight-ready',
      expiresIn: 600,
      scopes: ['offline_access', 'im:chat:read'],
      flow: 'device_code',
      poll: readyPoll,
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(readyPoll).toHaveBeenCalledOnce();
    __testOnly_resetUserAuthorizationCards();
    finishReady({ status: 'ready', token: 'late-token' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(updateMessage).not.toHaveBeenCalled();
  });

  it('does not arm a watcher when delivery finishes after reset', async () => {
    vi.useFakeTimers();
    let finishReply!: (messageId: string) => void;
    const replyCard = vi.fn(() => new Promise<string>(resolve => { finishReply = resolve; }));
    const poll = vi.fn(async () => ({ status: 'ready' as const, token: 'late-delivery-token' }));
    const pending = deliverUserAuthorizationCard({
      appId: APP, botName: 'Test bot', openId: USER, locale: 'zh', privateChat: true,
      authorization: {
        authUrl: 'https://accounts.feishu.cn/oauth/device?user_code=late-delivery',
        expiresIn: 600,
        scopes: ['offline_access', 'im:chat:read'],
        flow: 'device_code',
        poll,
      },
      replyText: vi.fn(async () => 'om_text'),
      replyCard,
    });

    __testOnly_resetUserAuthorizationCards();
    finishReply('om_card');
    await pending;
    await vi.advanceTimersByTimeAsync(3_000);
    expect(poll).not.toHaveBeenCalled();
    expect(updateMessage).not.toHaveBeenCalled();
  });

  it('does not resend an ephemeral card when reset lands inside the terminal delete', async () => {
    vi.useFakeTimers();
    vi.mocked(sendUserMessage).mockRejectedValue(new Error('DM unavailable'));
    vi.mocked(sendEphemeralCard).mockResolvedValue('om_ephemeral_1');
    let finishDelete!: (value: boolean) => void;
    vi.mocked(deleteEphemeralCard).mockImplementation(
      () => new Promise<boolean>(resolve => { finishDelete = resolve; }),
    );
    const auth = authorization();
    vi.mocked(auth.poll).mockResolvedValue({ status: 'ready', token: 'user-token' });
    await deliverUserAuthorizationCard({
      appId: APP, botName: 'Test bot', openId: USER, privateChat: false, chatId: 'oc_group',
      authorization: auth, replyText: vi.fn(async () => 'om_public'), replyCard: vi.fn(),
    });
    expect(sendEphemeralCard).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(deleteEphemeralCard).toHaveBeenCalledOnce();
    __testOnly_resetUserAuthorizationCards();
    finishDelete(true);
    await vi.advanceTimersByTimeAsync(0);
    // The deleted ephemeral message must not be replaced by a card after teardown.
    expect(sendEphemeralCard).toHaveBeenCalledTimes(1);
  });

  it('keeps a stateless ephemeral card discoverable by reset through the terminal patch', async () => {
    vi.useFakeTimers();
    vi.mocked(sendUserMessage).mockRejectedValue(new Error('DM unavailable'));
    vi.mocked(sendEphemeralCard).mockResolvedValue('om_ephemeral_1');
    let finishDelete!: (value: boolean) => void;
    vi.mocked(deleteEphemeralCard).mockImplementation(
      () => new Promise<boolean>(resolve => { finishDelete = resolve; }),
    );
    const poll = vi.fn(async () => ({ status: 'ready' as const, token: 'user-token' }));
    const deviceAuth: UserAuthorizationRequest = {
      authUrl: 'https://accounts.feishu.cn/oauth/device?user_code=delegated',
      expiresIn: 600,
      scopes: ['offline_access', 'im:chat:read'],
      flow: 'device_code',
      poll,
    };
    await deliverUserAuthorizationCard({
      appId: APP, botName: 'Test bot', openId: USER, privateChat: false, chatId: 'oc_group',
      authorization: deviceAuth, replyText: vi.fn(async () => 'om_public'), replyCard: vi.fn(),
    });
    expect(sendEphemeralCard).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(deleteEphemeralCard).toHaveBeenCalledOnce();
    // Stateless cards are absent from `cards`; reset must still reach the record
    // while its terminal patch is in flight (it stays in activeRecords).
    __testOnly_resetUserAuthorizationCards();
    finishDelete(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(sendEphemeralCard).toHaveBeenCalledTimes(1);
  });

  it('does not arm a duplicate watcher when a stale poll rejects after rebind', async () => {
    vi.useFakeTimers();
    let rejectOld!: (error: Error) => void;
    const original = authorization();
    original.poll = vi.fn(() => new Promise<{ status: 'pending' }>((_resolve, reject) => { rejectOld = reject; }));
    const replacement = authorization(NEXT_STATE, true);
    replacement.poll = vi.fn(() => new Promise<{ status: 'pending' }>(() => {}));
    vi.mocked(reissueAuthorizationCodeWithLoopback).mockReturnValue(replacement);
    await deliver(original);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(original.poll).toHaveBeenCalledOnce();
    await handleUserAuthorizationCardAction(action(USER_OAUTH_LOOPBACK_ACTION), APP);
    // The old poll fails after the rebind; its catch path must not reschedule a
    // second chain that would double-poll the replacement authorization.
    rejectOld(new Error('transient local read failure'));
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(replacement.poll).toHaveBeenCalledTimes(1);
  });

  it('does not start the DM fallback when reset lands during the inline reply failure', async () => {
    vi.useFakeTimers();
    let rejectReply!: (error: Error) => void;
    const replyCard = vi.fn(() => new Promise<string>((_resolve, reject) => { rejectReply = reject; }));
    const replyText = vi.fn(async () => 'om_text');
    const auth = authorization();
    const poll = vi.fn(async () => ({ status: 'pending' as const }));
    auth.poll = poll;
    const pending = deliverUserAuthorizationCard({
      appId: APP, botName: 'Test bot', openId: USER, locale: 'zh', privateChat: true,
      authorization: auth, replyText, replyCard,
    });
    __testOnly_resetUserAuthorizationCards();
    rejectReply(new Error('inline reply unavailable'));
    const result = await pending;
    expect(result.delivery).toBe('cancelled_before_write');
    // The reset happened before the fallback stage started: no DM and no public
    // hint may be written after teardown, and no watcher may be armed.
    expect(sendUserMessage).not.toHaveBeenCalled();
    expect(replyText).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(poll).not.toHaveBeenCalled();
  });

  it('does not poll when reset lands during the callback exchange', async () => {
    vi.useFakeTimers();
    let finishCallback!: (value: { message: string }) => void;
    vi.mocked(handleCallbackUrlDetailed).mockImplementationOnce(
      () => new Promise(resolve => { finishCallback = resolve; }),
    );
    const auth = authorization();
    const poll = vi.fn(async () => ({ status: 'pending' as const }));
    auth.poll = poll;
    await deliver(auth);
    const actionPromise = handleUserAuthorizationCardAction(
      action(USER_OAUTH_SUBMIT_ACTION, STATE, USER, {
        oauth_callback_url: `https://accounts.feishu.cn/cb?code=code-value&state=${STATE}`,
      }),
      APP,
    );
    await vi.advanceTimersByTimeAsync(0);
    __testOnly_resetUserAuthorizationCards();
    finishCallback({ message: '✅ callback accepted' });
    await actionPromise;
    // The callback exchange itself is unavoidable once started, but the extra
    // poll (whose mock may reconfigure shared token mocks) must not run.
    expect(poll).not.toHaveBeenCalled();
  });

  it('suppresses the sent-privately hint when reset lands while the fallback DM is in flight', async () => {
    vi.useFakeTimers();
    const replyCard = vi.fn(async () => { throw new Error('inline unavailable'); });
    const replyText = vi.fn(async () => 'om_text');
    let finishDm!: (value: string) => void;
    vi.mocked(sendUserMessage).mockImplementation(
      () => new Promise<string>(resolve => { finishDm = resolve; }),
    );
    const pending = deliverUserAuthorizationCard({
      appId: APP, botName: 'Test bot', openId: USER, locale: 'zh', privateChat: true, chatId: 'oc_group',
      authorization: authorization(), replyText, replyCard,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(sendUserMessage).toHaveBeenCalledOnce();
    __testOnly_resetUserAuthorizationCards();
    finishDm('om_dm');
    await pending;
    // The DM write already dispatched cannot be recalled, but its follow-up
    // "sent privately" hint must not be written after teardown.
    expect(replyText).not.toHaveBeenCalled();
  });

  it('does not start the ephemeral fallback when reset lands while the DM fails', async () => {
    vi.useFakeTimers();
    const replyCard = vi.fn(async () => { throw new Error('inline unavailable'); });
    const replyText = vi.fn(async () => 'om_text');
    let failDm!: (error: Error) => void;
    vi.mocked(sendUserMessage).mockImplementation(
      () => new Promise<string>((_resolve, reject) => { failDm = reject; }),
    );
    const pending = deliverUserAuthorizationCard({
      appId: APP, botName: 'Test bot', openId: USER, locale: 'zh', privateChat: true, chatId: 'oc_group',
      authorization: authorization(), replyText, replyCard,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(sendUserMessage).toHaveBeenCalledOnce();
    __testOnly_resetUserAuthorizationCards();
    failDm(new Error('dm refused'));
    await pending;
    expect(sendEphemeralCard).not.toHaveBeenCalled();
  });
});
