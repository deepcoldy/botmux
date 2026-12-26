import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
  restoreUserAuthorizationCards,
  USER_OAUTH_LOOPBACK_ACTION,
  USER_OAUTH_RESTART_ACTION,
  USER_OAUTH_SUBMIT_ACTION,
  registerUserAuthorizationCardRecoveryHandler,
  __testOnly_resetUserAuthorizationCards,
} from '../src/core/user-authorization-card.js';
import { AuthLinkWriteCancelledError } from '../src/core/auth-link-delivery.js';
import { markErrorWithPriorUncertainCardAttempt } from '../src/im/lark/card-text-fallback.js';
import { readUserAuthorizationCardRecovery } from '../src/core/user-authorization-card-recovery.js';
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
import {
  BOTMUX_CALLBACK_MARKER_KEY,
  stampBotmuxCallbackMarkers,
} from '../src/im/lark/callback-button-marker.js';
import { logger } from '../src/utils/logger.js';

const APP = 'cli_card';
const USER = 'ou_requester';
const STATE = 'a'.repeat(64);
const NEXT_STATE = 'b'.repeat(64);
const RECOVERY_KIND = 'test-local-login';
const recoveryRestart = vi.fn<(...args: any[]) => Promise<UserAuthorizationRequest>>();
const recoveryResume = vi.fn<(...args: any[]) => UserAuthorizationRequest>();
const recoveryCompleted = vi.fn<(...args: any[]) => Promise<boolean>>();
const recoveryAuthorizations = new Map<string, UserAuthorizationRequest>();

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

async function deliverRecoverable(auth = authorization(), successDetail?: string) {
  recoveryAuthorizations.set(auth.state!, auth);
  const replyCard = vi.fn(async () => 'om_card');
  await deliverUserAuthorizationCard({
    appId: APP, botName: 'Test bot', openId: USER, locale: 'zh', privateChat: true,
    authorization: auth, replyText: vi.fn(), replyCard,
    ...(successDetail ? { successDetail } : {}),
    recovery: { kind: RECOVERY_KIND, payload: { requested: ['im:chat:read'] } },
  });
  const cardId = /"card_id":"([a-f0-9]{64})"/.exec(replyCard.mock.calls[0]?.[0] ?? '')?.[1];
  expect(cardId).toBeDefined();
  return { replyCard, cardId: cardId! };
}

function recoveryAction(cardId: string, state = STATE, openId = USER, messageId = 'om_card') {
  return {
    operator: { open_id: openId },
    action: { value: { action: USER_OAUTH_RESTART_ACTION, state, card_id: cardId } },
    context: { open_message_id: messageId },
  };
}

function action(name: string, state = STATE, openId = USER, form?: Record<string, unknown>) {
  return {
    operator: { open_id: openId },
    action: { value: { action: name, state }, ...(form ? { form_value: form } : {}) },
    context: { open_message_id: 'om_card' },
  };
}

/**
 * Simulate the real egress path: the card JSON handed to the mocked client is
 * stamped by the production marker pass, then Feishu round-trips the button
 * value in the callback. Walks the stamped card to recover the exact value the
 * clicked button carried (Card 2.0 behaviors[0].value or legacy top-level value).
 */
function stampedButtonValue(cardJsonText: string, actionName: string): Record<string, any> {
  const card = JSON.parse(stampBotmuxCallbackMarkers(cardJsonText)) as unknown;
  const walk = (node: unknown): Record<string, any> | undefined => {
    if (!node || typeof node !== 'object') return undefined;
    const n = node as Record<string, any>;
    const callbackBehavior = Array.isArray(n.behaviors)
      ? n.behaviors.find((b: any) => b && typeof b === 'object' && b.type === 'callback')
      : undefined;
    const candidate = callbackBehavior?.value ?? n.value;
    if (candidate && typeof candidate === 'object' && candidate.action === actionName) {
      return candidate as Record<string, any>;
    }
    for (const child of Object.values(n)) {
      if (Array.isArray(child)) {
        for (const item of child) {
          const found = walk(item);
          if (found) return found;
        }
      } else if (child && typeof child === 'object') {
        const found = walk(child);
        if (found) return found;
      }
    }
    return undefined;
  };
  const value = walk(card);
  if (!value) throw new Error(`stamped card has no callback button for ${actionName}`);
  return value;
}

function stampedAction(
  cardJsonText: string,
  name: string,
  markerShape: 1 | '1' | 'absent' = 1,
  options: { openId?: string; messageId?: string; formValue?: Record<string, unknown> } = {},
) {
  const value = stampedButtonValue(cardJsonText, name);
  if (markerShape === '1') value[BOTMUX_CALLBACK_MARKER_KEY] = '1';
  else if (markerShape === 'absent') delete value[BOTMUX_CALLBACK_MARKER_KEY];
  return {
    operator: { open_id: options.openId ?? USER },
    action: {
      value,
      ...(options.formValue ? { form_value: options.formValue } : {}),
    },
    context: { open_message_id: options.messageId ?? 'om_card' },
  };
}

let cardDataDir: string;

beforeEach(() => {
  vi.clearAllMocks();
  cardDataDir = mkdtempSync(join(tmpdir(), 'botmux-user-card-'));
  vi.stubEnv('SESSION_DATA_DIR', cardDataDir);
  recoveryCompleted.mockResolvedValue(true);
  recoveryAuthorizations.clear();
  recoveryResume.mockImplementation((binding: any) => {
    const authorization = recoveryAuthorizations.get(binding.state);
    if (!authorization) throw new Error('missing test authorization');
    return authorization;
  });
  registerUserAuthorizationCardRecoveryHandler(RECOVERY_KIND, {
    restart: recoveryRestart,
    resume: recoveryResume,
    isCurrent: () => true,
    completed: recoveryCompleted,
  });
  registerBot({ larkAppId: APP, larkAppSecret: 'card-secret', cliId: 'claude-code', apiOnly: true });
});

afterEach(() => {
  __testOnly_resetUserAuthorizationCards();
  sessionAuthRequests.disposeAndClear();
  __testOnly_resetBotRegistry();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(cardDataDir, { recursive: true, force: true });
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

  it('uses the caller-provided completion action instead of the default success detail', () => {
    const input = { appId: APP, botName: 'Test bot', openId: USER, authorization: authorization(), locale: 'zh' as const };
    const custom = buildUserAuthorizationCard({ ...input, terminal: { kind: 'success' }, successDetail: 'RESEND_THE_ORIGINAL_MESSAGE' });
    const standard = buildUserAuthorizationCard({ ...input, terminal: { kind: 'success' } });
    const customDetail = (custom.body as { elements: Array<{ content?: string }> }).elements[1]?.content;
    const standardDetail = (standard.body as { elements: Array<{ content?: string }> }).elements[1]?.content;
    expect(customDetail).toContain('RESEND_THE_ORIGINAL_MESSAGE');
    expect(customDetail).not.toBe(standardDetail);
  });

  it('renders a required callback input and submit action in loopback mode', () => {
    const card = buildUserAuthorizationCard({
      appId: APP, botName: 'Test bot', openId: USER, authorization: authorization(STATE, true), locale: 'zh',
    });
    const { elements } = card.body as { elements: { tag: string; elements?: Record<string, unknown>[] }[] };
    const form = elements.find(el => el.tag === 'form');
    const input = form?.elements?.find(el => el.name === 'oauth_callback_url');
    expect(input).toMatchObject({ tag: 'input', required: true });
    // Feishu rejects the entire card with 230099 / 11310 above this limit.
    expect(input?.max_length).toBeLessThanOrEqual(1000);
    expect(JSON.stringify(form)).toContain(USER_OAUTH_SUBMIT_ACTION);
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

  it('keeps additional private links on the initial and terminal compound card', async () => {
    vi.useFakeTimers();
    const auth = authorization();
    vi.mocked(auth.poll).mockResolvedValue({ status: 'ready', token: 'user-token' });
    const otherUrl = 'https://platform.example.test/credentials';
    const replyCard = vi.fn(async () => 'om_compound');
    await deliverUserAuthorizationCard({
      appId: APP, botName: 'Test bot', openId: USER, privateChat: true,
      authorization: auth, replyText: vi.fn(), replyCard,
      additionalLinks: [{ text: 'ByteCloud is also required', buttonText: 'Authorize ByteCloud', url: otherUrl }],
    });
    expect(replyCard.mock.calls[0]?.[0]).toContain(otherUrl);
    expect(replyCard.mock.calls[0]?.[0]).toContain(STATE);
    await vi.advanceTimersByTimeAsync(1_000);
    const terminalPatch = vi.mocked(updateMessage).mock.calls.at(-1);
    expect(terminalPatch?.[2]).toContain(otherUrl);
  });

  it('keeps polling a relayed device-code grant without a card message to patch', async () => {
    vi.useFakeTimers();
    vi.mocked(sendUserMessage).mockRejectedValueOnce(Object.assign(new Error('outside availability'), { code: 230013 }));
    const device = { ...authorization(), flow: 'device_code' as const, state: undefined };
    vi.mocked(device.poll).mockResolvedValue({ status: 'ready', token: 'device-token' });
    const relayViaPlatform = vi.fn(async () => 'sent' as const);
    const result = await deliverUserAuthorizationCard({
      appId: APP, botName: 'Test bot', openId: USER, privateChat: false,
      authorization: device, replyText: vi.fn(), replyCard: vi.fn(),
      outOfRange: () => ({ botName: 'Test bot', relayViaPlatform, notifyAdmins: async () => false }),
    });
    expect(result.delivery).toBe('platform_dm');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(device.poll).toHaveBeenCalled();
    expect(updateMessage).not.toHaveBeenCalled();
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

  it('redacts a reflected authorization URL from inline-fallback diagnostics', async () => {
    const reflected = `https://errors.test/card?code=oauth-secret&state=${STATE}`;
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const result = await deliverUserAuthorizationCard({
      appId: APP, botName: 'Test bot', openId: USER, privateChat: true,
      authorization: authorization(), replyText: vi.fn(),
      replyCard: vi.fn(async () => { throw new Error(`provider echoed ${reflected}`); }),
    });
    expect(result.delivery).toBe('dm');
    expect(warn.mock.calls.flatMap(call => call.map(String)).join('\n')).not.toContain(reflected);
    expect(warn.mock.calls.flatMap(call => call.map(String)).join('\n')).not.toContain('oauth-secret');
    warn.mockRestore();
  });

  it('passes the provider-write fence through inline delivery before any DM fallback', async () => {
    let allowed = true;
    const beforeWrite = vi.fn(() => { if (!allowed) throw new AuthLinkWriteCancelledError(); });
    const replyCard = vi.fn(async (_card: string, fence: () => void | Promise<void>) => {
      await fence();
      // Simulate a later gate wait: the origin disappears before a retry.
      allowed = false;
      await fence();
      return 'om_stale_inline';
    });
    const result = await deliverUserAuthorizationCard({
      appId: APP, botName: 'Test bot', openId: USER, privateChat: true,
      authorization: authorization(), replyText: vi.fn(), replyCard,
      isCurrent: () => allowed, beforeWrite,
    });
    expect(result.delivery).toBe('cancelled_before_write');
    expect(replyCard).toHaveBeenCalledWith(expect.any(String), expect.any(Function));
    expect(beforeWrite).toHaveBeenCalledOnce();
    expect(sendUserMessage).not.toHaveBeenCalled();
  });

  it('returns an unknown outcome when an inline cancellation has prior uncertain writes', async () => {
    let allowed = true;
    const cancelled = new AuthLinkWriteCancelledError();
    markErrorWithPriorUncertainCardAttempt(cancelled);
    const result = await deliverUserAuthorizationCard({
      appId: APP, botName: 'Test bot', openId: USER, privateChat: true,
      authorization: authorization(), replyText: vi.fn(),
      replyCard: vi.fn(async () => { allowed = false; throw cancelled; }),
      isCurrent: () => allowed,
    });
    expect(result.delivery).toBe('dm_failed');
    expect(sendUserMessage).not.toHaveBeenCalled();
  });

  it('rechecks the provider fence after an inline failure and a queued DM wait', async () => {
    let allowed = true;
    const replyText = vi.fn(async () => 'om_notice');
    vi.mocked(sendUserMessage).mockImplementationOnce(async (...args: any[]) => {
      // Simulate a gate wait: the origin disappears before the provider write.
      allowed = false;
      await args[6].beforeWrite();
      return 'om_dm';
    });
    const result = await deliverUserAuthorizationCard({
      appId: APP, botName: 'Test bot', openId: USER, privateChat: true,
      authorization: authorization(), replyText,
      replyCard: vi.fn(async () => { throw new Error('inline unavailable'); }),
      isCurrent: () => allowed,
      beforeWrite: () => { if (!allowed) throw new AuthLinkWriteCancelledError(); },
    });
    expect(result.delivery).toBe('cancelled_before_write');
    expect(replyText).not.toHaveBeenCalled();
    expect(updateMessage).not.toHaveBeenCalled();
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

  it('re-signs the original card after all in-memory records are lost, and rejects replay of its old state', async () => {
    const original = authorization();
    vi.mocked(original.poll).mockResolvedValue({ status: 'failed', error: 'expired_token' });
    const replacement = authorization(NEXT_STATE);
    recoveryRestart.mockResolvedValue(replacement);
    const { cardId } = await deliverRecoverable(original);

    __testOnly_resetUserAuthorizationCards();
    const result = await handleUserAuthorizationCardAction(recoveryAction(cardId), APP);

    expect(recoveryRestart).toHaveBeenCalledOnce();
    expect(recoveryRestart.mock.calls[0]?.[0]).toMatchObject({
      appId: APP, openId: USER, messageId: 'om_card', state: STATE,
      recovery: { kind: RECOVERY_KIND, payload: { requested: ['im:chat:read'] } },
    });
    expect(JSON.stringify(result.card.data)).toContain(NEXT_STATE);
    expect(JSON.stringify(result.card.data)).toContain('前往飞书授权');
    expect(readUserAuthorizationCardRecovery(cardId)?.state).toBe(NEXT_STATE);

    __testOnly_resetUserAuthorizationCards();
    const replay = await handleUserAuthorizationCardAction(recoveryAction(cardId), APP);
    expect(replay.toast.type).toBe('error');
    expect(recoveryRestart).toHaveBeenCalledOnce();
  });

  it('retains an explicit post-authorization action across daemon restart', async () => {
    vi.useFakeTimers();
    const original = authorization();
    vi.mocked(original.poll).mockResolvedValue({ status: 'ready', token: 'ready-after-restart' });
    const { cardId } = await deliverRecoverable(original, 'RESEND_THE_DOCUMENT_COMMAND');
    expect(readUserAuthorizationCardRecovery(cardId)?.successDetail).toBe('RESEND_THE_DOCUMENT_COMMAND');

    __testOnly_resetUserAuthorizationCards();
    expect(restoreUserAuthorizationCards()).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(vi.mocked(updateMessage).mock.calls.at(-1)?.[2]).toContain('RESEND_THE_DOCUMENT_COMMAND');
  });

  it('keeps the replacement watcher alive when a stale terminal patch settles after rebind', async () => {
    vi.useFakeTimers();
    let resolvePatch!: () => void;
    vi.mocked(updateMessage).mockImplementationOnce(() => new Promise<void>(resolve => { resolvePatch = resolve; }));
    const original = authorization();
    vi.mocked(original.poll).mockResolvedValue({ status: 'failed', error: 'expired_token' });
    const replacement = authorization(NEXT_STATE);
    recoveryRestart.mockResolvedValue(replacement);
    const { cardId } = await deliverRecoverable(original);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(original.poll).toHaveBeenCalled();

    const result = await handleUserAuthorizationCardAction(recoveryAction(cardId, STATE), APP);
    expect(JSON.stringify(result.card.data)).toContain(NEXT_STATE);
    expect(replacement.poll).not.toHaveBeenCalled();

    // The old terminal patch resolves only after the restart rebound the record.
    resolvePatch();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(replacement.poll).toHaveBeenCalled();
    expect(readUserAuthorizationCardRecovery(cardId)?.state).toBe(NEXT_STATE);
  });

  it('fail-closes recovered restarts for another person, bot, message, stale state, or injected scope', async () => {
    const original = authorization();
    vi.mocked(original.poll).mockResolvedValue({ status: 'failed', error: 'expired_token' });
    recoveryRestart.mockResolvedValue(authorization(NEXT_STATE));
    const { cardId } = await deliverRecoverable(original);
    __testOnly_resetUserAuthorizationCards();

    const attempts = [
      recoveryAction(cardId, STATE, 'ou_other'),
      recoveryAction(cardId, STATE, USER, 'om_other'),
      recoveryAction(cardId, NEXT_STATE),
      (() => {
        const value = recoveryAction(cardId);
        (value.action.value as Record<string, unknown>).scopes = ['im:feed_group_v1:write'];
        return value;
      })(),
    ];
    for (const attempt of attempts) {
      const result = await handleUserAuthorizationCardAction(attempt, APP);
      expect(result.toast.type).toBe('error');
    }
    const crossBot = await handleUserAuthorizationCardAction(recoveryAction(cardId), 'cli_other');
    expect(crossBot.toast.type).toBe('error');
    expect(recoveryRestart).not.toHaveBeenCalled();
  });

  it('does not recover when the live identity policy has been revoked', async () => {
    registerUserAuthorizationCardRecoveryHandler(RECOVERY_KIND, {
      restart: recoveryRestart,
      isCurrent: () => false,
    });
    recoveryRestart.mockResolvedValue(authorization(NEXT_STATE));
    const { cardId } = await deliverRecoverable();
    // Initial delivery is legal; revocation happens before the later click.
    registerUserAuthorizationCardRecoveryHandler(RECOVERY_KIND, {
      restart: recoveryRestart,
      isCurrent: () => true,
    });
    __testOnly_resetUserAuthorizationCards();
    registerUserAuthorizationCardRecoveryHandler(RECOVERY_KIND, {
      restart: recoveryRestart,
      isCurrent: () => false,
    });

    const result = await handleUserAuthorizationCardAction(recoveryAction(cardId), APP);
    expect(result.toast.type).toBe('error');
    expect(recoveryRestart).not.toHaveBeenCalled();
  });

  it('settles a ready recovered grant instead of reopening it before the first watcher tick', async () => {
    const original = authorization();
    vi.mocked(original.poll).mockResolvedValue({ status: 'ready', token: 'completed-during-restart' });
    const { cardId } = await deliverRecoverable(original);
    __testOnly_resetUserAuthorizationCards();

    const result = await handleUserAuthorizationCardAction(recoveryAction(cardId), APP);

    expect(JSON.stringify(result.card.data)).toContain('✅ 授权已完成');
    expect(JSON.stringify(result.card.data)).not.toContain('前往飞书授权');
    expect(recoveryRestart).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(recoveryCompleted).toHaveBeenCalledOnce());
  });

  it('revalidates every click that shares an in-flight recovered restart', async () => {
    let finish!: (authorization: UserAuthorizationRequest) => void;
    recoveryRestart.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const original = authorization();
    vi.mocked(original.poll).mockResolvedValue({ status: 'failed', error: 'expired_token' });
    const { cardId } = await deliverRecoverable(original);
    __testOnly_resetUserAuthorizationCards();

    const ownerClick = handleUserAuthorizationCardAction(recoveryAction(cardId), APP);
    const otherClick = await handleUserAuthorizationCardAction(recoveryAction(cardId, STATE, 'ou_other'), APP);
    expect(otherClick.toast.type).toBe('error');
    await vi.waitFor(() => expect(recoveryRestart).toHaveBeenCalledOnce());
    finish(authorization(NEXT_STATE));
    const ownerResult = await ownerClick;
    expect(JSON.stringify(ownerResult.card.data)).toContain(NEXT_STATE);
    expect(recoveryRestart).toHaveBeenCalledOnce();
  });

  it('retries a transient success continuation online without waiting for a restart', async () => {
    vi.useFakeTimers();
    recoveryCompleted.mockResolvedValueOnce(false).mockResolvedValue(true);
    const auth = authorization();
    vi.mocked(auth.poll).mockResolvedValue({ status: 'ready', token: 'user-token' });
    const { cardId } = await deliverRecoverable(auth);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(recoveryCompleted).toHaveBeenCalledOnce();
    expect(readUserAuthorizationCardRecovery(cardId)).toMatchObject({ status: 'success', continuationStatus: 'pending' });

    await vi.advanceTimersByTimeAsync(60_000);
    expect(recoveryCompleted).toHaveBeenCalledTimes(2);
    expect(readUserAuthorizationCardRecovery(cardId)).toMatchObject({ status: 'success', continuationStatus: 'done' });
  });

  it('bounds continuation retries and does not resurrect a retry wait after reset', async () => {
    vi.useFakeTimers();
    recoveryCompleted.mockResolvedValue(false);
    const first = authorization();
    vi.mocked(first.poll).mockResolvedValue({ status: 'ready', token: 'user-token' });
    const { cardId } = await deliverRecoverable(first);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 24; i += 1) await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    const exhaustedCalls = recoveryCompleted.mock.calls.length;
    expect(exhaustedCalls).toBeGreaterThan(1);
    for (let i = 0; i < 24; i += 1) await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(recoveryCompleted).toHaveBeenCalledTimes(exhaustedCalls);
    expect(readUserAuthorizationCardRecovery(cardId)?.continuationStatus).toBe('pending');

    __testOnly_resetUserAuthorizationCards();
    recoveryCompleted.mockClear();
    recoveryCompleted.mockResolvedValue(false);
    const second = authorization(NEXT_STATE);
    vi.mocked(second.poll).mockResolvedValue({ status: 'ready', token: 'user-token' });
    await deliverRecoverable(second);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(recoveryCompleted).toHaveBeenCalledOnce();
    __testOnly_resetUserAuthorizationCards();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(recoveryCompleted).toHaveBeenCalledOnce();
  });

  it('resumes a success continuation left pending by a restart', async () => {
    vi.useFakeTimers();
    recoveryCompleted.mockImplementationOnce(() => new Promise<boolean>(() => {}));
    const auth = authorization();
    vi.mocked(auth.poll).mockResolvedValue({ status: 'ready', token: 'user-token' });
    const { cardId } = await deliverRecoverable(auth);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(0);
    expect(readUserAuthorizationCardRecovery(cardId)).toMatchObject({ status: 'success', continuationStatus: 'pending' });

    __testOnly_resetUserAuthorizationCards();
    expect(restoreUserAuthorizationCards()).toBe(1);
    await vi.waitFor(() => expect(recoveryCompleted).toHaveBeenCalledTimes(2));
    expect(readUserAuthorizationCardRecovery(cardId)).toMatchObject({ status: 'success', continuationStatus: 'done' });
  });

  it('marks a recovered card successful exactly once and denies any later restart', async () => {
    vi.useFakeTimers();
    const auth = authorization();
    vi.mocked(auth.poll).mockResolvedValue({ status: 'ready', token: 'user-token' });
    const { cardId } = await deliverRecoverable(auth);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(0);

    expect(recoveryCompleted).toHaveBeenCalledOnce();
    expect(readUserAuthorizationCardRecovery(cardId)?.status).toBe('success');
    __testOnly_resetUserAuthorizationCards();
    const replay = await handleUserAuthorizationCardAction(recoveryAction(cardId), APP);
    expect(replay.toast.type).toBe('error');
    expect(recoveryRestart).not.toHaveBeenCalled();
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

describe('user authorization card egress marker round-trip (P0 regression)', () => {
  it.each([1, '1'] as const)('accepts the real stamped marker %s on the loopback button', async (markerShape) => {
    const original = authorization();
    const replacement = authorization(NEXT_STATE, true);
    vi.mocked(reissueAuthorizationCodeWithLoopback).mockReturnValue(replacement);
    sessionAuthRequests.set('request-marker-1', {
      sessionId: 'session-1', appId: APP, callerOpenId: USER, identityTurnId: 'turn-1',
      authorization: original, isCurrent: () => true, isValid: () => true,
      status: 'pending', expiresAt: Date.now() + 60_000, poll: original.poll, dispose: vi.fn(),
    });
    const { replyCard } = await deliver(original);
    const card = replyCard.mock.calls[0]?.[0] as string;
    const result = await handleUserAuthorizationCardAction(
      stampedAction(card, USER_OAUTH_LOOPBACK_ACTION, markerShape), APP,
    );
    expect(reissueAuthorizationCodeWithLoopback).toHaveBeenCalledWith(STATE, undefined);
    expect(JSON.stringify(result.card.data)).toContain(NEXT_STATE);
  });

  it('accepts the stamped marker on the callback submit button and completes the grant', async () => {
    const auth = authorization(STATE, true);
    vi.mocked(auth.poll).mockResolvedValue({ status: 'ready', token: 'user-token' });
    vi.mocked(handleCallbackUrlDetailed).mockResolvedValue({ message: '✅ 授权成功' });
    const { replyCard } = await deliver(auth);
    const card = replyCard.mock.calls[0]?.[0] as string;
    const url = `http://127.0.0.1:9768/callback?code=code&state=${STATE}`;
    const result = await handleUserAuthorizationCardAction(
      stampedAction(card, USER_OAUTH_SUBMIT_ACTION, 1, { formValue: { oauth_callback_url: url } }), APP,
    );
    expect(handleCallbackUrlDetailed).toHaveBeenCalledWith(url, { expectedAppId: APP });
    expect(JSON.stringify(result.card.data)).toContain('✅ 授权已完成');
  });

  it.each([1, '1'] as const)('re-signs an in-process expired card through the stamped restart button (%s)', async (markerShape) => {
    vi.useFakeTimers();
    const auth = authorization(STATE, true);
    vi.mocked(auth.poll).mockResolvedValue({ status: 'failed', error: 'expired_token' });
    const replacement = authorization(NEXT_STATE, true);
    const restart = vi.fn(async () => replacement);
    await deliver(auth, restart);
    await vi.advanceTimersByTimeAsync(1_000);
    const expiredCard = vi.mocked(updateMessage).mock.calls.at(-1)?.[2] as string;
    expect(expiredCard).toContain(USER_OAUTH_RESTART_ACTION);

    const result = await handleUserAuthorizationCardAction(
      stampedAction(expiredCard, USER_OAUTH_RESTART_ACTION, markerShape), APP,
    );
    expect(restart).toHaveBeenCalledOnce();
    expect(JSON.stringify(result.card.data)).toContain(NEXT_STATE);
  });

  it('re-signs a cross-restart recovery card through the stamped restart button value', async () => {
    vi.useFakeTimers();
    const original = authorization();
    vi.mocked(original.poll).mockResolvedValue({ status: 'failed', error: 'expired_token' });
    const replacement = authorization(NEXT_STATE);
    recoveryRestart.mockResolvedValue(replacement);
    const { cardId } = await deliverRecoverable(original);
    await vi.advanceTimersByTimeAsync(1_000);
    const expiredCard = vi.mocked(updateMessage).mock.calls.at(-1)?.[2] as string;

    const action = stampedAction(expiredCard, USER_OAUTH_RESTART_ACTION);
    expect((action.action.value as Record<string, unknown>).card_id).toBe(cardId);
    __testOnly_resetUserAuthorizationCards();

    const result = await handleUserAuthorizationCardAction(action, APP);
    expect(recoveryRestart).toHaveBeenCalledOnce();
    expect(JSON.stringify(result.card.data)).toContain(NEXT_STATE);
    expect(readUserAuthorizationCardRecovery(cardId)?.state).toBe(NEXT_STATE);
  });

  it('still accepts an unstamped legacy card value (marker absent)', async () => {
    const original = authorization();
    const replacement = authorization(NEXT_STATE, true);
    vi.mocked(reissueAuthorizationCodeWithLoopback).mockReturnValue(replacement);
    const { replyCard } = await deliver(original);
    const card = replyCard.mock.calls[0]?.[0] as string;
    const result = await handleUserAuthorizationCardAction(
      stampedAction(card, USER_OAUTH_LOOPBACK_ACTION, 'absent'), APP,
    );
    expect(JSON.stringify(result.card.data)).toContain(NEXT_STATE);
  });

  it.each([
    ['extra scopes key', (v: Record<string, unknown>) => { v.scopes = ['im:feed_group_v1:write']; }],
    ['extra open_id key', (v: Record<string, unknown>) => { v.open_id = 'ou_attacker'; }],
    ['extra app_id key', (v: Record<string, unknown>) => { v.app_id = 'cli_other'; }],
    ['constructor key', (v: Record<string, unknown>) => { (v as any).constructor = 'x'; }],
    ['own __proto__ key', (v: Record<string, unknown>) => {
      Object.defineProperty(v, '__proto__', { value: 'x', enumerable: true, configurable: true, writable: true });
    }],
    ['marker numeric 0', (v: Record<string, unknown>) => { v[BOTMUX_CALLBACK_MARKER_KEY] = 0; }],
    ['marker numeric 2', (v: Record<string, unknown>) => { v[BOTMUX_CALLBACK_MARKER_KEY] = 2; }],
    ['marker string 2', (v: Record<string, unknown>) => { v[BOTMUX_CALLBACK_MARKER_KEY] = '2'; }],
    ['marker boolean true', (v: Record<string, unknown>) => { v[BOTMUX_CALLBACK_MARKER_KEY] = true; }],
    ['marker null', (v: Record<string, unknown>) => { v[BOTMUX_CALLBACK_MARKER_KEY] = null; }],
    ['marker array', (v: Record<string, unknown>) => { v[BOTMUX_CALLBACK_MARKER_KEY] = [1]; }],
    ['marker object', (v: Record<string, unknown>) => { v[BOTMUX_CALLBACK_MARKER_KEY] = { v: 1 }; }],
  ])('rejects %s on a stamped loopback payload', async (_label, mutate) => {
    const original = authorization();
    vi.mocked(reissueAuthorizationCodeWithLoopback).mockReturnValue(authorization(NEXT_STATE, true));
    const { replyCard } = await deliver(original);
    const card = replyCard.mock.calls[0]?.[0] as string;
    const data = stampedAction(card, USER_OAUTH_LOOPBACK_ACTION);
    mutate(data.action.value as Record<string, unknown>);

    const result = await handleUserAuthorizationCardAction(data, APP);
    expect(result.toast.type).toBe('error');
    expect(reissueAuthorizationCodeWithLoopback).not.toHaveBeenCalled();
  });

  it('logs sanitized denial reasons without state, URLs or credentials', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const { replyCard } = await deliver(authorization());
      const card = replyCard.mock.calls[0]?.[0] as string;

      const badKey = stampedAction(card, USER_OAUTH_LOOPBACK_ACTION);
      (badKey.action.value as Record<string, unknown>).scopes = ['im:chat:read'];
      await handleUserAuthorizationCardAction(badKey, APP);

      const mismatch = stampedAction(card, USER_OAUTH_LOOPBACK_ACTION, 1, { openId: 'ou_other' });
      await handleUserAuthorizationCardAction(mismatch, APP);

      const badMarker = stampedAction(card, USER_OAUTH_LOOPBACK_ACTION);
      (badMarker.action.value as Record<string, unknown>)[BOTMUX_CALLBACK_MARKER_KEY] = 9;
      await handleUserAuthorizationCardAction(badMarker, APP);

      const lines = warn.mock.calls.map(call => String(call[0]));
      expect(lines.some(line => line.includes('reason=unexpected_value_key'))).toBe(true);
      expect(lines.some(line => line.includes('reason=ownership_mismatch'))).toBe(true);
      expect(lines.some(line => line.includes('reason=invalid_marker_value'))).toBe(true);
      for (const line of lines) {
        expect(line).not.toContain(STATE);
        expect(line).not.toContain('https://');
        expect(line).not.toContain('code=');
      }
    } finally {
      warn.mockRestore();
    }
  });

  it('redacts URLs and credential parameters embedded in restart failure messages', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      vi.mocked(handleCallbackUrlDetailed).mockResolvedValue({ message: '❌ 授权失败：invalid_grant' });
      const restart = vi.fn(async () => {
        throw new Error([
          `mint failed https://auth.example.test/cb?code=topsecret-code&state=${STATE}`,
          `bare state=${STATE}`,
          'client_assertion=JWTTOKENSECRET',
          'id_token=IDTOKENSECRET',
          `ENOENT: no such file, open '/tmp/oauth-pending/${STATE}.json'`,
        ].join(' '));
      });
      await deliver(authorization(STATE, true), restart);
      await handleUserAuthorizationCardAction(action(USER_OAUTH_SUBMIT_ACTION, STATE, USER, {
        oauth_callback_url: `http://127.0.0.1:9768/callback?code=bad&state=${STATE}`,
      }), APP);

      const retried = await handleUserAuthorizationCardAction(action(USER_OAUTH_RESTART_ACTION), APP);
      expect(retried.toast.type).toBe('error');
      const lines = warn.mock.calls.map(call => String(call[0]));
      const restartLine = lines.find(line => line.includes('reason=restart_failed:'));
      expect(restartLine).toBeDefined();
      expect(restartLine).toContain('[url]');
      expect(restartLine).toContain('[redacted]');
      expect(restartLine).toContain('[redacted-hex]');
      for (const line of lines) {
        expect(line).not.toContain('topsecret-code');
        expect(line).not.toContain('JWTTOKENSECRET');
        expect(line).not.toContain('IDTOKENSECRET');
        expect(line).not.toContain(STATE);
      }
    } finally {
      warn.mockRestore();
    }
  });
});
