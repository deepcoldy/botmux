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
      return (url.protocol === 'http:' || url.protocol === 'https:')
        && !!url.searchParams.get('code')
        && !!url.searchParams.get('state');
    } catch {
      return false;
    }
  }),
  reissueAuthorizationCodeWithLoopback: vi.fn(),
}));

import {
  buildUserAuthorizationCard,
  deliverUserAuthorizationCard,
  handleUserAuthorizationCardAction,
  registerUserAuthorizationCardRecoveryHandler,
  USER_OAUTH_CALLBACK_FIELD,
  USER_OAUTH_LOOPBACK_ACTION,
  USER_OAUTH_RESTART_ACTION,
  USER_OAUTH_SUBMIT_ACTION,
  __testOnly_resetUserAuthorizationCards,
} from '../src/core/user-authorization-card.js';
import {
  readUserAuthorizationCardRecovery,
  writeUserAuthorizationCardRecovery,
} from '../src/core/user-authorization-card-recovery.js';
import { sessionAuthRequests } from '../src/core/session-auth-requests.js';
import {
  deleteEphemeralCard,
  sendEphemeralCard,
  sendUserMessage,
  updateMessage,
} from '../src/im/lark/client.js';
import {
  handleCallbackUrlDetailed,
  reissueAuthorizationCodeWithLoopback,
  type UserAuthorizationPollResult,
  type UserAuthorizationRequest,
} from '../src/utils/user-token.js';
import { __testOnly_resetBotRegistry, registerBot } from '../src/bot-registry.js';
import { logger } from '../src/utils/logger.js';

const APP = 'cli_hardening';
const USER = 'ou_requester';
const STATE = '1'.repeat(64);
const NEXT_STATE = '2'.repeat(64);
const THIRD_STATE = '3'.repeat(64);
const RECOVERY_KIND = 'test-hardening-recovery';

const recoveryRestart = vi.fn<(...args: any[]) => Promise<UserAuthorizationRequest>>();
const recoveryResume = vi.fn<(...args: any[]) => UserAuthorizationRequest>();
const recoveryCompleted = vi.fn<(...args: any[]) => Promise<boolean>>();
const recoveryAuthorizations = new Map<string, UserAuthorizationRequest>();

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeAuth(
  state = STATE,
  options: {
    loopback?: boolean;
    redirectUri?: string;
    authUrl?: string;
    flow?: 'authorization_code' | 'device_code';
    poll?: () => Promise<UserAuthorizationPollResult>;
  } = {},
): UserAuthorizationRequest {
  const redirect = options.redirectUri
    ?? (options.loopback ? 'http://127.0.0.1:9768/callback' : 'https://hosted.example.test/oauth/callback');
  const authUrl = options.authUrl
    ?? `https://accounts.feishu.cn/open-apis/authen/v1/authorize?response_type=code&state=${state}&redirect_uri=${encodeURIComponent(redirect)}`;
  return {
    authUrl,
    expiresIn: 300,
    scopes: ['im:message:readonly', 'offline_access'],
    flow: options.flow ?? 'authorization_code',
    state,
    poll: vi.fn(options.poll ?? (async () => ({ status: 'pending' as const }))),
  };
}

async function deliverInline(
  auth = makeAuth(),
  options: {
    locale?: 'zh' | 'en';
    messageId?: string;
    restart?: () => Promise<UserAuthorizationRequest>;
  } = {},
) {
  const messageId = options.messageId ?? 'om_card';
  const replyCard = vi.fn(async () => messageId);
  const replyText = vi.fn(async () => 'om_text');
  const res = await deliverUserAuthorizationCard({
    appId: APP,
    botName: 'Hardening Bot',
    openId: USER,
    locale: options.locale ?? 'zh',
    privateChat: true,
    authorization: auth,
    replyText,
    replyCard,
    ...(options.restart ? { restart: options.restart } : {}),
  });
  expect(res).toMatchObject({ delivery: 'inline', messageId });
  return { replyCard, replyText };
}

async function deliverRecoverable(auth = makeAuth()) {
  recoveryAuthorizations.set(auth.state!, auth);
  const replyCard = vi.fn(async () => 'om_card');
  await deliverUserAuthorizationCard({
    appId: APP,
    botName: 'Hardening Bot',
    openId: USER,
    locale: 'zh',
    privateChat: true,
    authorization: auth,
    replyText: vi.fn(),
    replyCard,
    recovery: { kind: RECOVERY_KIND, payload: { requested: ['im:message:readonly'] } },
  });
  const cardId = /"card_id":"([a-f0-9]{64})"/.exec(replyCard.mock.calls[0]?.[0] ?? '')?.[1];
  expect(cardId).toBeDefined();
  return { replyCard, cardId: cardId! };
}

function makeAction(
  value: Record<string, unknown>,
  options: { openId?: string; messageId?: string; formValue?: Record<string, unknown> } = {},
) {
  return {
    operator: { open_id: options.openId ?? USER },
    action: {
      value,
      ...(options.formValue ? { form_value: options.formValue } : {}),
    },
    context: { open_message_id: options.messageId ?? 'om_card' },
  };
}

function stateHex(index: number): string {
  return index.toString(16).padStart(64, '0');
}

let cardDataDir: string;

beforeEach(() => {
  vi.clearAllMocks();
  cardDataDir = mkdtempSync(join(tmpdir(), 'botmux-auth-card-hardening-'));
  vi.stubEnv('SESSION_DATA_DIR', cardDataDir);
  recoveryCompleted.mockResolvedValue(true);
  recoveryAuthorizations.clear();
  recoveryResume.mockImplementation((binding: any) => {
    const auth = recoveryAuthorizations.get(binding.state);
    if (!auth) throw new Error('missing recovery authorization');
    return auth;
  });
  registerUserAuthorizationCardRecoveryHandler(RECOVERY_KIND, {
    restart: recoveryRestart,
    resume: recoveryResume,
    isCurrent: () => true,
    completed: recoveryCompleted,
  });
  registerBot({ larkAppId: APP, larkAppSecret: 'secret', cliId: 'claude-code', apiOnly: true });
});

afterEach(() => {
  __testOnly_resetUserAuthorizationCards();
  sessionAuthRequests.disposeAndClear();
  __testOnly_resetBotRegistry();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(cardDataDir, { recursive: true, force: true });
});

describe('callback payload value and nonce validation', () => {
  it.each([
    ['numeric card_id', 123],
    ['empty string card_id', ''],
    ['whitespace card_id', '   '],
    ['padded card_id', ` ${STATE} `],
    ['null card_id', null],
    ['explicit undefined card_id', undefined],
    ['object card_id', { id: 'x' }],
  ])('rejects injected %s on a non-recovery card instead of normalizing it away', async (_label, badCardId) => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      vi.mocked(reissueAuthorizationCodeWithLoopback).mockReturnValue(makeAuth(NEXT_STATE, { loopback: true }));
      await deliverInline(makeAuth(STATE));

      const result = await handleUserAuthorizationCardAction(
        makeAction({ action: USER_OAUTH_LOOPBACK_ACTION, state: STATE, card_id: badCardId }),
        APP,
      );

      expect(result.toast.type).toBe('error');
      expect(reissueAuthorizationCodeWithLoopback).not.toHaveBeenCalled();
      expect(warn.mock.calls.some(call => String(call[0]).includes('reason=invalid_field_value'))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    ['wrong action prefix', `${USER_OAUTH_RESTART_ACTION}:${STATE}`],
    ['wrong state suffix', `${USER_OAUTH_LOOPBACK_ACTION}:${NEXT_STATE}`],
    ['arbitrary string', 'tampered-nonce'],
    ['empty string', ''],
    ['numeric nonce', 42],
    ['explicit undefined nonce', undefined],
  ])('rejects tampered card_nonce (%s)', async (_label, badNonce) => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      vi.mocked(reissueAuthorizationCodeWithLoopback).mockReturnValue(makeAuth(NEXT_STATE, { loopback: true }));
      await deliverInline(makeAuth(STATE));

      const result = await handleUserAuthorizationCardAction(
        makeAction({ action: USER_OAUTH_LOOPBACK_ACTION, state: STATE, card_nonce: badNonce }),
        APP,
      );

      expect(result.toast.type).toBe('error');
      expect(reissueAuthorizationCodeWithLoopback).not.toHaveBeenCalled();
      expect(warn.mock.calls.some(call => String(call[0]).includes('reason=invalid_nonce'))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it('accepts matching card_nonce and keeps legacy callbacks without card_nonce compatible', async () => {
    vi.mocked(reissueAuthorizationCodeWithLoopback)
      .mockReturnValueOnce(makeAuth(NEXT_STATE, { loopback: true }))
      .mockReturnValueOnce(makeAuth(THIRD_STATE, { loopback: true }));

    await deliverInline(makeAuth(STATE));
    const withNonce = await handleUserAuthorizationCardAction(
      makeAction({
        action: USER_OAUTH_LOOPBACK_ACTION,
        state: STATE,
        card_nonce: `${USER_OAUTH_LOOPBACK_ACTION}:${STATE}`,
      }),
      APP,
    );
    expect(withNonce.toast.type).toBe('success');
    expect(JSON.stringify(withNonce.card.data)).toContain(NEXT_STATE);

    __testOnly_resetUserAuthorizationCards();
    await deliverInline(makeAuth(STATE));
    const legacyWithoutNonce = await handleUserAuthorizationCardAction(
      makeAction({ action: USER_OAUTH_LOOPBACK_ACTION, state: STATE }),
      APP,
    );
    expect(legacyWithoutNonce.toast.type).toBe('success');
    expect(JSON.stringify(legacyWithoutNonce.card.data)).toContain(THIRD_STATE);
  });
});

describe('strict loopback detection and callback URL validation', () => {
  it.each([
    ['userinfo spoof http://127.0.0.1:8080@evil.example/cb', 'http://127.0.0.1:8080@evil.example/cb'],
    ['loopback with userinfo', 'http://user:pass@127.0.0.1:9768/callback'],
    ['https loopback', 'https://127.0.0.1:9768/callback'],
    ['loopback without explicit port', 'http://127.0.0.1/callback'],
  ])('does not treat %s as loopback mode in buildUserAuthorizationCard', (_label, redirectUri) => {
    const card = buildUserAuthorizationCard({
      appId: APP,
      botName: 'Hardening Bot',
      openId: USER,
      authorization: makeAuth(STATE, { redirectUri }),
      locale: 'zh',
    });
    const serialized = JSON.stringify(card);
    expect(serialized).not.toContain(USER_OAUTH_SUBMIT_ACTION);
    expect(serialized).toContain(USER_OAUTH_LOOPBACK_ACTION);
  });

  it('builds a card safely even when authUrl is malformed', () => {
    const card = buildUserAuthorizationCard({
      appId: APP,
      botName: 'Hardening Bot',
      openId: USER,
      authorization: makeAuth(STATE, { authUrl: 'not-a-valid-url' }),
      locale: 'zh',
    });
    expect(card).toMatchObject({ schema: '2.0' });
    expect(JSON.stringify(card)).not.toContain(USER_OAUTH_SUBMIT_ACTION);
  });

  it.each([
    ['duplicate state HPP (different)', `http://127.0.0.1:9768/callback?state=${STATE}&state=${NEXT_STATE}&code=c1`, 'callback_params_invalid'],
    ['duplicate state HPP (identical)', `http://127.0.0.1:9768/callback?state=${STATE}&state=${STATE}&code=c1`, 'callback_params_invalid'],
    ['duplicate code HPP', `http://127.0.0.1:9768/callback?state=${STATE}&code=c1&code=c2`, 'callback_params_invalid'],
    ['blank code param', `http://127.0.0.1:9768/callback?state=${STATE}&code=%20%20`, 'callback_params_invalid'],
    ['embedded userinfo', `http://user:pass@127.0.0.1:9768/callback?state=${STATE}&code=c1`, 'callback_url_invalid'],
    ['oversized callback URL', `http://127.0.0.1:9768/callback?state=${STATE}&code=c1&pad=${'x'.repeat(4200)}`, 'callback_url_invalid'],
    ['loopback wrong port', `http://127.0.0.1:9999/callback?state=${STATE}&code=c1`, 'callback_origin_mismatch'],
    ['loopback wrong pathname', `http://127.0.0.1:9768/other?state=${STATE}&code=c1`, 'callback_origin_mismatch'],
    ['loopback wrong host', `https://evil.example/callback?state=${STATE}&code=c1`, 'callback_origin_mismatch'],
  ])('rejects pasted callback URL with %s before token exchange', async (_label, pastedUrl, expectedReason) => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      await deliverInline(makeAuth(STATE, { loopback: true }));
      const result = await handleUserAuthorizationCardAction(
        makeAction(
          { action: USER_OAUTH_SUBMIT_ACTION, state: STATE, card_nonce: `${USER_OAUTH_SUBMIT_ACTION}:${STATE}` },
          { formValue: { [USER_OAUTH_CALLBACK_FIELD]: pastedUrl } },
        ),
        APP,
      );

      expect(result.toast.type).toBe('error');
      expect(handleCallbackUrlDetailed).not.toHaveBeenCalled();
      expect(warn.mock.calls.some(call => String(call[0]).includes(`reason=${expectedReason}`))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it('rejects callback submission on a device_code authorization card', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      await deliverInline(makeAuth(STATE, { flow: 'device_code' }));
      const result = await handleUserAuthorizationCardAction(
        makeAction(
          { action: USER_OAUTH_SUBMIT_ACTION, state: STATE },
          { formValue: { [USER_OAUTH_CALLBACK_FIELD]: `http://127.0.0.1:9768/callback?code=c1&state=${STATE}` } },
        ),
        APP,
      );
      expect(result.toast.type).toBe('error');
      expect(handleCallbackUrlDetailed).not.toHaveBeenCalled();
      expect(warn.mock.calls.some(call => String(call[0]).includes('reason=submit_flow_mismatch'))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('single-flight submit and cross-await generation fences', () => {
  it('blocks concurrent duplicate callback submissions while the first exchange is in flight', async () => {
    const firstExchange = deferred<{ message: string }>();
    vi.mocked(handleCallbackUrlDetailed).mockImplementationOnce(() => firstExchange.promise);
    const auth = makeAuth(STATE, { loopback: true });
    vi.mocked(auth.poll).mockResolvedValue({ status: 'ready', token: 'tok' });
    await deliverInline(auth);

    const submitPayload = makeAction(
      { action: USER_OAUTH_SUBMIT_ACTION, state: STATE },
      { formValue: { [USER_OAUTH_CALLBACK_FIELD]: `http://127.0.0.1:9768/callback?code=c1&state=${STATE}` } },
    );

    const first = handleUserAuthorizationCardAction(submitPayload, APP);
    const second = await handleUserAuthorizationCardAction(submitPayload, APP);
    expect(second.toast.type).toBe('error');
    expect(handleCallbackUrlDetailed).toHaveBeenCalledTimes(1);

    firstExchange.resolve({ message: '✅ 授权成功' });
    const firstResult = await first;
    expect(firstResult.toast.type).toBe('success');
    expect(JSON.stringify(firstResult.card.data)).toContain('✅ 授权已完成');
  });

  it('does not overwrite a watcher-settled success card when an in-flight submit returns failure', async () => {
    vi.useFakeTimers();
    const exchange = deferred<{ message: string }>();
    vi.mocked(handleCallbackUrlDetailed).mockImplementationOnce(() => exchange.promise);
    const auth = makeAuth(STATE, { loopback: true });
    vi.mocked(auth.poll).mockResolvedValue({ status: 'ready', token: 'tok' });
    await deliverInline(auth);

    const submitPromise = handleUserAuthorizationCardAction(
      makeAction(
        { action: USER_OAUTH_SUBMIT_ACTION, state: STATE },
        { formValue: { [USER_OAUTH_CALLBACK_FIELD]: `http://127.0.0.1:9768/callback?code=c1&state=${STATE}` } },
      ),
      APP,
    );

    // Background watcher settles the card to success while the manual submit is still awaiting exchange.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(updateMessage).toHaveBeenCalledWith(APP, 'om_card', expect.stringContaining('✅ 授权已完成'));

    exchange.resolve({ message: '❌ state 已消费' });
    const submitResult = await submitPromise;
    expect(submitResult.toast.type).toBe('success');
    expect(JSON.stringify(submitResult.card.data)).toContain('✅ 授权已完成');
    expect(JSON.stringify(submitResult.card.data)).not.toContain('state 已消费');
  });

  it('prevents a stale failed submit from poisoning a restarted replacement generation', async () => {
    vi.useFakeTimers();
    const oldExchange = deferred<{ message: string }>();
    vi.mocked(handleCallbackUrlDetailed)
      .mockImplementationOnce(() => oldExchange.promise)
      .mockResolvedValueOnce({ message: '✅ 授权成功' });

    const auth1 = makeAuth(STATE, { loopback: true });
    vi.mocked(auth1.poll).mockResolvedValue({ status: 'failed', error: 'expired_token' });
    const auth2 = makeAuth(NEXT_STATE, { loopback: true });
    vi.mocked(auth2.poll).mockResolvedValue({ status: 'pending' });
    const restart = vi.fn(async () => auth2);

    await deliverInline(auth1, { restart });

    const staleSubmit = handleUserAuthorizationCardAction(
      makeAction(
        { action: USER_OAUTH_SUBMIT_ACTION, state: STATE },
        { formValue: { [USER_OAUTH_CALLBACK_FIELD]: `http://127.0.0.1:9768/callback?code=old&state=${STATE}` } },
      ),
      APP,
    );

    // Watcher settles auth1 as expired, then user restarts into auth2 while staleSubmit is still pending.
    await vi.advanceTimersByTimeAsync(1_000);
    const restarted = await handleUserAuthorizationCardAction(
      makeAction({ action: USER_OAUTH_RESTART_ACTION, state: STATE }),
      APP,
    );
    expect(JSON.stringify(restarted.card.data)).toContain(NEXT_STATE);

    // Stale exchange fails now: must NOT set current.error on auth2.
    oldExchange.resolve({ message: '❌ old_state_expired' });
    const staleResult = await staleSubmit;
    expect(staleResult.toast.type).toBe('error');
    expect(staleResult.card).toBeUndefined();

    // auth2 must remain completely healthy and accept its own callback submission.
    vi.mocked(auth2.poll).mockResolvedValue({ status: 'ready', token: 'fresh-tok' });
    const freshResult = await handleUserAuthorizationCardAction(
      makeAction(
        { action: USER_OAUTH_SUBMIT_ACTION, state: NEXT_STATE },
        { formValue: { [USER_OAUTH_CALLBACK_FIELD]: `http://127.0.0.1:9768/callback?code=new&state=${NEXT_STATE}` } },
      ),
      APP,
    );
    expect(freshResult.toast.type).toBe('success');
    expect(JSON.stringify(freshResult.card.data)).toContain('✅ 授权已完成');
  });

  it('prevents a stale successful submit from polling or mismatch-settling a restarted generation', async () => {
    vi.useFakeTimers();
    const oldExchange = deferred<{ message: string }>();
    vi.mocked(handleCallbackUrlDetailed).mockImplementationOnce(() => oldExchange.promise);

    const auth1 = makeAuth(STATE, { loopback: true });
    vi.mocked(auth1.poll).mockResolvedValue({ status: 'failed', error: 'expired_token' });
    const auth2 = makeAuth(NEXT_STATE, { loopback: true });
    vi.mocked(auth2.poll).mockResolvedValue({ status: 'pending' });
    const restart = vi.fn(async () => auth2);

    await deliverInline(auth1, { restart });

    const staleSubmit = handleUserAuthorizationCardAction(
      makeAction(
        { action: USER_OAUTH_SUBMIT_ACTION, state: STATE },
        { formValue: { [USER_OAUTH_CALLBACK_FIELD]: `http://127.0.0.1:9768/callback?code=old&state=${STATE}` } },
      ),
      APP,
    );

    await vi.advanceTimersByTimeAsync(1_000);
    await handleUserAuthorizationCardAction(
      makeAction({ action: USER_OAUTH_RESTART_ACTION, state: STATE }),
      APP,
    );
    expect(auth2.poll).not.toHaveBeenCalled();

    // Stale exchange resolves with success after rebind: must neither poll auth2 nor mark auth2 as mismatch.
    oldExchange.resolve({ message: '✅ 授权成功' });
    const staleResult = await staleSubmit;
    expect(staleResult.toast.type).toBe('error');
    expect(auth2.poll).not.toHaveBeenCalled();

    // auth2 watcher is still alive and can later settle to ready cleanly.
    vi.mocked(auth2.poll).mockResolvedValue({ status: 'ready', token: 'tok2' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(updateMessage).toHaveBeenLastCalledWith(APP, 'om_card', expect.stringContaining('✅ 授权已完成'));
  });

  it('skips settle when reset or generation change lands while submit poll() is in flight', async () => {
    const pollGate = deferred<UserAuthorizationPollResult>();
    vi.mocked(handleCallbackUrlDetailed).mockResolvedValue({ message: '✅ 授权成功' });
    const auth = makeAuth(STATE, { loopback: true, poll: () => pollGate.promise });
    const { cardId } = await deliverRecoverable(auth);

    const submitPromise = handleUserAuthorizationCardAction(
      makeAction(
        { action: USER_OAUTH_SUBMIT_ACTION, state: STATE, card_id: cardId },
        { formValue: { [USER_OAUTH_CALLBACK_FIELD]: `http://127.0.0.1:9768/callback?code=c1&state=${STATE}` } },
      ),
      APP,
    );

    await vi.waitFor(() => expect(auth.poll).toHaveBeenCalledOnce());
    __testOnly_resetUserAuthorizationCards();
    pollGate.resolve({ status: 'ready', token: 'late-tok' });

    const result = await submitPromise;
    expect(result.toast.type).toBe('error');
    expect(readUserAuthorizationCardRecovery(cardId)?.status).toBe('active');
    expect(recoveryCompleted).not.toHaveBeenCalled();
  });

  it('rejects submit when the card is already in error state or restart is in flight', async () => {
    const auth = makeAuth(STATE, { loopback: true });
    const restartGate = deferred<UserAuthorizationRequest>();
    const restart = vi.fn(() => restartGate.promise);
    vi.mocked(handleCallbackUrlDetailed).mockResolvedValueOnce({ message: '❌ invalid_grant' });
    await deliverInline(auth, { restart });

    const failed = await handleUserAuthorizationCardAction(
      makeAction(
        { action: USER_OAUTH_SUBMIT_ACTION, state: STATE },
        { formValue: { [USER_OAUTH_CALLBACK_FIELD]: `http://127.0.0.1:9768/callback?code=bad&state=${STATE}` } },
      ),
      APP,
    );
    expect(failed.toast.type).toBe('error');

    // Submit must now be denied while card is in error state.
    const replayOnError = await handleUserAuthorizationCardAction(
      makeAction(
        { action: USER_OAUTH_SUBMIT_ACTION, state: STATE },
        { formValue: { [USER_OAUTH_CALLBACK_FIELD]: `http://127.0.0.1:9768/callback?code=c2&state=${STATE}` } },
      ),
      APP,
    );
    expect(replayOnError.toast.type).toBe('error');
    expect(handleCallbackUrlDetailed).toHaveBeenCalledTimes(1);

    // Start restart and hold it in flight; loopback and submit must both be denied.
    const restartPromise = handleUserAuthorizationCardAction(
      makeAction({ action: USER_OAUTH_RESTART_ACTION, state: STATE }),
      APP,
    );
    await vi.waitFor(() => expect(restart).toHaveBeenCalledOnce());
    const submitDuringRestart = await handleUserAuthorizationCardAction(
      makeAction(
        { action: USER_OAUTH_SUBMIT_ACTION, state: STATE },
        { formValue: { [USER_OAUTH_CALLBACK_FIELD]: `http://127.0.0.1:9768/callback?code=c3&state=${STATE}` } },
      ),
      APP,
    );
    expect(submitDuringRestart.toast.type).toBe('error');
    restartGate.resolve(makeAuth(NEXT_STATE, { loopback: true }));
    await restartPromise;
  });
});

describe('loopback state machine, cross-process recovery lock, and atomic rebind rollback', () => {
  it('rejects loopback when the card is already in loopback mode or in error state', async () => {
    vi.mocked(reissueAuthorizationCodeWithLoopback).mockReturnValue(makeAuth(NEXT_STATE, { loopback: true }));

    // Already loopback
    await deliverInline(makeAuth(STATE, { loopback: true }));
    const onLoopback = await handleUserAuthorizationCardAction(
      makeAction({ action: USER_OAUTH_LOOPBACK_ACTION, state: STATE }),
      APP,
    );
    expect(onLoopback.toast.type).toBe('error');
    expect(reissueAuthorizationCodeWithLoopback).not.toHaveBeenCalled();

    // Non-loopback card that entered error state via failed submit
    __testOnly_resetUserAuthorizationCards();
    vi.mocked(handleCallbackUrlDetailed).mockResolvedValueOnce({ message: '❌ exchange_failed' });
    await deliverInline(makeAuth(STATE, { loopback: false }));
    await handleUserAuthorizationCardAction(
      makeAction(
        { action: USER_OAUTH_SUBMIT_ACTION, state: STATE },
        { formValue: { [USER_OAUTH_CALLBACK_FIELD]: `https://hosted.example.test/oauth/callback?code=bad&state=${STATE}` } },
      ),
      APP,
    );
    const loopbackOnError = await handleUserAuthorizationCardAction(
      makeAction({ action: USER_OAUTH_LOOPBACK_ACTION, state: STATE }),
      APP,
    );
    expect(loopbackOnError.toast.type).toBe('error');
    expect(reissueAuthorizationCodeWithLoopback).not.toHaveBeenCalled();
  });

  it('rejects loopback on a recoverable card whose durable binding was rotated by another process', async () => {
    const auth = makeAuth(STATE, { loopback: false });
    const { cardId } = await deliverRecoverable(auth);
    const diskBinding = readUserAuthorizationCardRecovery(cardId);
    expect(diskBinding?.state).toBe(STATE);

    // Simulate another daemon process rotating the durable state on disk.
    writeUserAuthorizationCardRecovery({ ...diskBinding!, state: NEXT_STATE });
    vi.mocked(reissueAuthorizationCodeWithLoopback).mockReturnValue(makeAuth(THIRD_STATE, { loopback: true }));

    const result = await handleUserAuthorizationCardAction(
      makeAction({ action: USER_OAUTH_LOOPBACK_ACTION, state: STATE, card_id: cardId }),
      APP,
    );
    expect(result.toast.type).toBe('error');
    expect(reissueAuthorizationCodeWithLoopback).not.toHaveBeenCalled();
    expect(readUserAuthorizationCardRecovery(cardId)?.state).toBe(NEXT_STATE);
  });

  it('rejects empty or unchanged replacement state from loopback reissue without corrupting the card', async () => {
    vi.useFakeTimers();
    const original = makeAuth(STATE, { loopback: false });
    await deliverInline(original);

    vi.mocked(reissueAuthorizationCodeWithLoopback).mockReturnValueOnce({ ...makeAuth(NEXT_STATE, { loopback: true }), state: '' });
    const emptyState = await handleUserAuthorizationCardAction(
      makeAction({ action: USER_OAUTH_LOOPBACK_ACTION, state: STATE }),
      APP,
    );
    expect(emptyState.toast.type).toBe('error');

    vi.mocked(reissueAuthorizationCodeWithLoopback).mockReturnValueOnce(makeAuth(STATE, { loopback: true }));
    const sameState = await handleUserAuthorizationCardAction(
      makeAction({ action: USER_OAUTH_LOOPBACK_ACTION, state: STATE }),
      APP,
    );
    expect(sameState.toast.type).toBe('error');

    // Original watcher and state mapping must remain intact.
    vi.mocked(original.poll).mockResolvedValue({ status: 'ready', token: 'still-alive' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(updateMessage).toHaveBeenCalledWith(APP, 'om_card', expect.stringContaining('✅ 授权已完成'));
  });

  it('keeps the original watcher alive when sessionAuthRequests.rebindAuthorizationState throws', async () => {
    vi.useFakeTimers();
    const original = makeAuth(STATE, { loopback: false });
    const replacement = makeAuth(NEXT_STATE, { loopback: true });
    vi.mocked(reissueAuthorizationCodeWithLoopback).mockReturnValue(replacement);
    await deliverInline(original);

    const spy = vi.spyOn(sessionAuthRequests, 'rebindAuthorizationState').mockImplementationOnce(() => {
      throw new Error('session rebind failed');
    });
    try {
      const result = await handleUserAuthorizationCardAction(
        makeAction({ action: USER_OAUTH_LOOPBACK_ACTION, state: STATE }),
        APP,
      );
      expect(result.toast.type).toBe('error');
    } finally {
      spy.mockRestore();
    }

    // Because rebind rolled back cleanly without stopping the original timer, the original watcher still converges.
    vi.mocked(original.poll).mockResolvedValue({ status: 'ready', token: 'recovered-tok' });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(original.poll).toHaveBeenCalled();
    expect(updateMessage).toHaveBeenCalledWith(APP, 'om_card', expect.stringContaining('✅ 授权已完成'));
  });
});

describe('ephemeral card compensation and bounded terminal card eviction', () => {
  it('compensates by deleting an orphan ephemeral card if reset lands while sendEphemeralCard is in flight', async () => {
    vi.useFakeTimers();
    vi.mocked(sendUserMessage).mockRejectedValue(new Error('DM unavailable'));
    const resendGate = deferred<string>();
    vi.mocked(sendEphemeralCard)
      .mockResolvedValueOnce('om_eph_1')
      .mockImplementationOnce(() => resendGate.promise);

    const auth = makeAuth(STATE);
    vi.mocked(auth.poll).mockResolvedValue({ status: 'ready', token: 'tok' });
    await deliverUserAuthorizationCard({
      appId: APP,
      botName: 'Hardening Bot',
      openId: USER,
      privateChat: false,
      chatId: 'oc_group',
      authorization: auth,
      replyText: vi.fn(async () => 'om_pub'),
      replyCard: vi.fn(),
    });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(deleteEphemeralCard).toHaveBeenCalledWith(APP, 'om_eph_1');
    expect(sendEphemeralCard).toHaveBeenCalledTimes(2);

    // Reset lands before sendEphemeralCard resolves.
    __testOnly_resetUserAuthorizationCards();
    resendGate.resolve('om_eph_orphan');
    await vi.advanceTimersByTimeAsync(0);

    expect(deleteEphemeralCard).toHaveBeenCalledWith(APP, 'om_eph_orphan');
  });

  it('clears the deleted ephemeral messageId when deleteEphemeralCard succeeds but sendEphemeralCard fails', async () => {
    vi.useFakeTimers();
    vi.mocked(sendUserMessage).mockRejectedValue(new Error('DM unavailable'));
    vi.mocked(sendEphemeralCard)
      .mockResolvedValueOnce('om_eph_old')
      .mockRejectedValueOnce(new Error('ephemeral resend failed'));

    const auth = makeAuth(STATE);
    vi.mocked(auth.poll).mockResolvedValue({ status: 'failed', error: 'expired_token' });
    const restart = vi.fn(async () => makeAuth(NEXT_STATE));
    await deliverUserAuthorizationCard({
      appId: APP,
      botName: 'Hardening Bot',
      openId: USER,
      privateChat: false,
      chatId: 'oc_group',
      authorization: auth,
      replyText: vi.fn(async () => 'om_pub'),
      replyCard: vi.fn(),
      restart,
    });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(deleteEphemeralCard).toHaveBeenCalledWith(APP, 'om_eph_old');

    // Old deleted messageId must no longer satisfy ownership on the card record.
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const result = await handleUserAuthorizationCardAction(
        makeAction({ action: USER_OAUTH_RESTART_ACTION, state: STATE }, { messageId: 'om_eph_old' }),
        APP,
      );
      expect(result.toast.type).toBe('error');
      expect(restart).not.toHaveBeenCalled();
      expect(warn.mock.calls.some(call => String(call[0]).includes('reason=ownership_mismatch'))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it('evicts oldest settled success cards once the bounded retention cap is exceeded', async () => {
    vi.useFakeTimers();
    const total = 505;
    for (let i = 1; i <= total; i += 1) {
      const s = stateHex(i);
      const auth = makeAuth(s, { loopback: true });
      vi.mocked(auth.poll).mockResolvedValue({ status: 'ready', token: `tok-${i}` });
      await deliverInline(auth, { locale: 'en', messageId: `om_card_${i}` });
      vi.mocked(handleCallbackUrlDetailed).mockResolvedValueOnce({ message: '✅ ok' });
      const res = await handleUserAuthorizationCardAction(
        makeAction(
          { action: USER_OAUTH_SUBMIT_ACTION, state: s },
          {
            messageId: `om_card_${i}`,
            formValue: { [USER_OAUTH_CALLBACK_FIELD]: `http://127.0.0.1:9768/callback?code=c${i}&state=${s}` },
          },
        ),
        APP,
      );
      expect(res.toast.type).toBe('success');
    }

    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      // Oldest settled English card (index 1) was evicted -> falls back to default zh denied + ownership_mismatch.
      const evictedReplay = await handleUserAuthorizationCardAction(
        makeAction({ action: USER_OAUTH_RESTART_ACTION, state: stateHex(1) }, { messageId: 'om_card_1' }),
        APP,
      );
      expect(evictedReplay.toast.type).toBe('error');
      expect(evictedReplay.toast.content).toContain('不属于当前账号');

      // Newest settled English card (index 505) is still retained -> English denied + terminal_action_denied.
      const retainedReplay = await handleUserAuthorizationCardAction(
        makeAction({ action: USER_OAUTH_RESTART_ACTION, state: stateHex(total) }, { messageId: `om_card_${total}` }),
        APP,
      );
      expect(retainedReplay.toast.type).toBe('error');
      expect(retainedReplay.toast.content).toContain('belongs to another account');
      const reasons = warn.mock.calls.map(call => String(call[0]));
      expect(reasons.some(line => line.includes('reason=ownership_mismatch'))).toBe(true);
      expect(reasons.some(line => line.includes('reason=terminal_action_denied'))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it('evicts aged success cards after TTL while keeping retryable expired cards actionable', async () => {
    vi.useFakeTimers();
    const successState = stateHex(1001);
    const expiredState = stateHex(1002);
    const freshState = stateHex(1003);

    const successAuth = makeAuth(successState, { loopback: true });
    vi.mocked(successAuth.poll).mockResolvedValue({ status: 'ready', token: 'tok-s' });
    await deliverInline(successAuth, { locale: 'en', messageId: 'om_success' });
    vi.mocked(handleCallbackUrlDetailed).mockResolvedValueOnce({ message: '✅ ok' });
    await handleUserAuthorizationCardAction(
      makeAction(
        { action: USER_OAUTH_SUBMIT_ACTION, state: successState },
        {
          messageId: 'om_success',
          formValue: { [USER_OAUTH_CALLBACK_FIELD]: `http://127.0.0.1:9768/callback?code=cs&state=${successState}` },
        },
      ),
      APP,
    );

    const expiredAuth = makeAuth(expiredState, { loopback: true });
    vi.mocked(expiredAuth.poll).mockResolvedValue({ status: 'failed', error: 'expired_token' });
    const restart = vi.fn(async () => makeAuth(NEXT_STATE, { loopback: true }));
    await deliverInline(expiredAuth, { locale: 'en', messageId: 'om_expired', restart });
    await vi.advanceTimersByTimeAsync(1_000);

    // Advance past success TTL (10 minutes) and deliver a new card to trigger pruning.
    await vi.advanceTimersByTimeAsync(11 * 60 * 1_000);
    await deliverInline(makeAuth(freshState), { messageId: 'om_fresh' });

    // Aged English success card was pruned -> default zh denied.
    const agedReplay = await handleUserAuthorizationCardAction(
      makeAction({ action: USER_OAUTH_RESTART_ACTION, state: successState }, { messageId: 'om_success' }),
      APP,
    );
    expect(agedReplay.toast.content).toContain('不属于当前账号');

    // Retryable expired card is still retained and restarts cleanly.
    const retryResult = await handleUserAuthorizationCardAction(
      makeAction({ action: USER_OAUTH_RESTART_ACTION, state: expiredState }, { messageId: 'om_expired' }),
      APP,
    );
    expect(restart).toHaveBeenCalledOnce();
    expect(JSON.stringify(retryResult.card.data)).toContain(NEXT_STATE);
  });
});
