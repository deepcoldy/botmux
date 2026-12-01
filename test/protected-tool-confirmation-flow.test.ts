import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerAskForResponse } from '../src/core/ask-api.js';
import { _resetForTest, setCardDispatcher, setCanTalkChecker, tryResolveAsk } from '../src/core/ask-broker.js';
import { renderAskCard } from '../src/im/lark/ask-card.js';
import type { PendingAsk } from '../src/core/ask-types.js';
import type { DaemonSession } from '../src/core/types.js';
import { captureProtectedToolAuthority, confirmProtectedToolRequest, type ProtectedToolConfirmationRequest } from '../src/services/protected-tool-confirmation.js';

const digest = (s: string) => createHash('sha256').update(s).digest('hex');
function fixture() {
  const ds = { larkAppId: 'cli_component', chatId: 'oc_component', chatType: 'group', workerGeneration: 1,
    session: { sessionId: 'session-component', status: 'active', scope: 'thread', rootMessageId: 'om_root' },
    worker: { killed: false, exitCode: null, connected: true },
    initConfig: { protectedResults: true, sandboxWithholdBotSecret: true },
    managedTurnOrigin: { turnId: 'om_component', capability: 'component', callerOpenId: 'ou_actor',
      trustedCaller: { senderType: 'user', requestLarkAppId: 'cli_component', requestUserOpenId: 'ou_actor', requestUserUnionId: 'on_actor' } },
  } as unknown as DaemonSession;
  const response = Object.assign(new EventEmitter(), { destroyed: false }) as unknown as ServerResponse;
  const policy = { protectedResults: true, sandbox: 'oncall' as const, larkToolBinding: true };
  const authority = captureProtectedToolAuthority({ session: ds, expectedAppId: ds.larkAppId,
    getSession: () => ds, getPolicy: () => policy, responseAlive: () => !response.destroyed })!;
  const cards: PendingAsk[] = [];
  setCardDispatcher({ send: async ask => {
    const rendered = renderAskCard(ask);
    expect(rendered.fits).toBe(true); expect(rendered.promptTruncated).toBe(false);
    cards.push(ask); return { messageId: 'om_card_' + cards.length };
  }, onSettle: () => {} });
  const request = (body = '{}'): ProtectedToolConfirmationRequest => {
    const command = 'generic/+create', method = 'POST', url = 'https://example.invalid/resources';
    return { action: 'confirm', caller: authority.caller, deadlineMs: Date.now() + 20_000,
      operationId: 'resource-op-11111111-1111-4111-8111-111111111111', revision: { version: 1, generationId: 'generation' },
      command, method, url, body, intentHash: digest(JSON.stringify([command, method, url, digest(body)])) };
  };
  const run = (input = request()) => confirmProtectedToolRequest(input, { ...authority,
    ask: (questions, answererOpenId, timeoutMs) => registerAskForResponse({
      larkAppId: ds.larkAppId, sessionId: ds.session.sessionId, chatId: ds.chatId,
      rootMessageId: ds.session.rootMessageId, chatType: ds.chatType, originKind: 'explicit',
      questions, answererOpenId, timeoutMs,
    }, response),
  });
  const answer = (card: PendingAsk, by = 'ou_actor') => tryResolveAsk({ askId: card.askId, nonce: card.nonce, selected: 'allow', by });
  return { ds, policy, response, cards, request, run, answer };
}
beforeEach(() => { vi.useFakeTimers(); _resetForTest(); setCanTalkChecker(() => true); });
afterEach(() => { _resetForTest(); vi.useRealTimers(); });

describe('protected confirmation through the real Ask broker and renderer', () => {
  it('shows the full escaped intent and accepts only the bound human card choice', async () => {
    const f = fixture(), request = f.request('x'.repeat(5_000));
    const waiting = f.run(request);
    const card = f.cards[0]!;
    expect(f.answer(card, 'ou_other')).toBe('unauthorized');
    expect(f.answer(card)).toBe('accepted');
    await expect(waiting).resolves.toMatchObject({ allowed: true, operationId: request.operationId, intentHash: request.intentHash });
  });
  it('denies a late answer after operator configuration changes', async () => {
    const f = fixture(), waiting = f.run();
    const denied = waiting.then(() => 'allowed', error => error.message);
    f.policy.protectedResults = false;
    f.answer(f.cards[0]!);
    expect(await denied).toContain('current_actor_unverified');
  });
  it('settles cancellation/timeout without granting authority and a new request needs a fresh click', async () => {
    const f = fixture(), cancelled = f.run();
    f.response.destroyed = true; f.response.emit('close');
    await expect(cancelled).rejects.toThrow('current_actor_unverified');
    const next = fixture(), timed = next.run();
    const expired = timed.then(() => 'allowed', error => error.message);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await expired).toContain('current_actor_unverified');
    const fresh = fixture(), waiting = fresh.run();
    fresh.answer(fresh.cards[0]!);
    await expect(waiting).resolves.toMatchObject({ allowed: true });
  });
  it('does not let a concurrent request or recovered worker borrow the first answer', async () => {
    const first = fixture(), second = fixture();
    // Both use the same app/session but each invocation is a separate card.
    const one = first.run(), two = second.run();
    const denied = two.then(() => 'allowed', error => error.message);
    first.answer(second.cards[0]!);
    await expect(one).resolves.toMatchObject({ allowed: true });
    second.ds.workerGeneration!++;
    second.answer(second.cards[1]!);
    expect(await denied).toContain('current_actor_unverified');
  });
  it('rejects a request whose escaped confirmation cannot fit without shortening', async () => {
    const f = fixture();
    await expect(f.run(f.request('\\'.repeat(7_000)))).rejects.toThrow('confirmation_invalid');
    expect(f.cards).toHaveLength(0);
  });
});
