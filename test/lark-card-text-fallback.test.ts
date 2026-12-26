import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  buildCardRejectedPlainTextFallback,
  cardAttemptFailureMayHaveCommitted,
  deriveCardTextFallbackUuid,
  hasPriorUncertainCardAttempt,
  isDefiniteInvalidUserResourceError,
  isLarkCardContentRejectionForTextFallback,
  isNonRetryableReplyCardContentError,
  markErrorWithPriorUncertainCardAttempt,
} from '../src/im/lark/card-text-fallback.js';
import {
  __testOnly_resetLarkGate,
  executeWithLarkGate,
} from '../src/im/lark/api-gate.js';
import { LarkApiError } from '../src/im/lark/lark-errors.js';
import { LocalAddressOutboundError } from '../src/im/lark/local-address-policy.js';
import { TopicSendError } from '../src/cli/topic-send-guard.js';
import {
  ReplyCardWithdrawnError,
  TurnReplyCardStore,
  type TurnReplyCardTransport,
} from '../src/services/turn-reply-card.js';
import { buildTurnReplyCard } from '../src/im/lark/turn-reply-card.js';
import { FinalOutputHandoffStore } from '../src/services/final-output-handoff-store.js';
import { finalOutputSnapshot } from '../src/services/final-output-handoff.js';
import { OutputDeliveryJournal } from '../src/services/output-delivery-journal.js';
import { outputSnapshot } from '../src/services/universal-output-handoff.js';

describe('card-text-fallback: error discrimination', () => {
  afterEach(() => {
    __testOnly_resetLarkGate();
  });

  it('recognizes 230099 across Axios, LarkApiError, and flattened Error shapes', () => {
    expect(isLarkCardContentRejectionForTextFallback({
      isAxiosError: true,
      response: { status: 400, data: { code: 230099, msg: 'Failed to create card content, ErrCode: 11310' } },
    })).toBe(true);
    expect(isLarkCardContentRejectionForTextFallback(
      new LarkApiError('Failed to reply message: invalid card (code: 230099)', 230099, 'invalid card'),
    )).toBe(true);
    expect(isLarkCardContentRejectionForTextFallback(
      new Error('Failed to send message: ErrCode: 100290; invalid user resource (code: 230099)'),
    )).toBe(true);
  });

  it.each([
    ['network timeout', { isAxiosError: true, code: 'ETIMEDOUT', message: 'timeout of 10000ms exceeded' }],
    ['socket reset', { isAxiosError: true, code: 'ECONNRESET', message: 'socket hang up' }],
    ['HTTP 500', { isAxiosError: true, response: { status: 500, data: { code: 2200, msg: 'internal error' } } }],
    ['HTTP 503', { isAxiosError: true, response: { status: 503, data: { msg: 'service unavailable' } } }],
    ['HTTP 429 rate limit', { isAxiosError: true, response: { status: 429, data: { code: 99991400, msg: 'rate limited' } } }],
    ['chat rate limit 230020', { response: { status: 400, data: { code: 230020, msg: 'chat rate limited' } } }],
    ['in-flight 230049', { response: { status: 400, data: { code: 230049, msg: 'message is being sent' } } }],
    ['HTTP 401 unauthorized', { isAxiosError: true, response: { status: 401, data: { code: 99991663, msg: 'invalid token' } } }],
    ['app scope missing 99991672', { response: { status: 400, data: { code: 99991672, msg: 'Access denied' } } }],
    ['user scope missing 99991679', { response: { status: 400, data: { code: 99991679, msg: 'Access denied' } } }],
    ['bot not in chat 230002', { response: { status: 400, data: { code: 230002, msg: 'Bot not in chat' } } }],
    ['user out of availability 230013', { response: { status: 400, data: { code: 230013, msg: 'not available' } } }],
    ['chat send restricted 230018', { response: { status: 400, data: { code: 230018, msg: 'muted' } } }],
    ['topic not found 230019', { response: { status: 400, data: { code: 230019, msg: 'topic missing' } } }],
    ['message withdrawn 230011', Object.assign(new Error('withdrawn (code: 230011)'), { name: 'MessageWithdrawnError' })],
    ['DLP content audit 230028', { response: { status: 400, data: { code: 230028, msg: 'contain sensitive data: EMAIL_ADDRESS' } } }],
    ['content audit 11312', { response: { status: 400, data: { code: 11312, msg: 'do not pass audit' } } }],
    ['over-length 230025', { response: { status: 400, data: { code: 230025, msg: 'content reaches limit' } } }],
    ['local address policy', new LocalAddressOutboundError()],
    ['topic send blocked', new TopicSendError('TOPIC_SEND_BLOCKED', 'stopped')],
    ['reply card withdrawn', new ReplyCardWithdrawnError()],
  ])('does NOT treat %s as eligible for 230099 plain-text fallback', (_label, error) => {
    expect(isLarkCardContentRejectionForTextFallback(error)).toBe(false);
  });

  it('rejects 230099 when a prior retryable gate attempt may already have committed', async () => {
    vi.useFakeTimers();
    try {
      let attempt = 0;
      const promise = executeWithLarkGate('cli_gate_prior', 'replyMessage', async () => {
        attempt += 1;
        if (attempt === 1) {
          throw { isAxiosError: true, response: { status: 500, data: { code: 2200, msg: 'internal error' } } };
        }
        throw new LarkApiError('Failed to reply message: card rejected (code: 230099)', 230099, 'card rejected');
      }, { retryMaxAttempts: 2 });
      const settled = promise.catch(error => error);
      await vi.advanceTimersByTimeAsync(10_000);
      const error = await settled;
      expect(attempt).toBe(2);
      expect(isLarkCardContentRejectionForTextFallback(error)).toBe(false);
      expect(isNonRetryableReplyCardContentError(error)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('marks both 230099 and 230025 as non-retryable for unified reply-card transport', () => {
    expect(isNonRetryableReplyCardContentError({ response: { status: 400, data: { code: 230099 } } })).toBe(true);
    expect(isNonRetryableReplyCardContentError({ response: { status: 400, data: { code: 230025 } } })).toBe(true);
    expect(isNonRetryableReplyCardContentError({ isAxiosError: true, response: { status: 503 } })).toBe(false);
    expect(isNonRetryableReplyCardContentError({ response: { status: 400, data: { code: 230020 } } })).toBe(false);
  });

  it('distinguishes uncertain card attempts from definite pre-commit throttles and content refusals', () => {
    // Uncertain (may have committed server-side)
    expect(cardAttemptFailureMayHaveCommitted({ isAxiosError: true, code: 'ETIMEDOUT' })).toBe(true);
    expect(cardAttemptFailureMayHaveCommitted({ isAxiosError: true, code: 'ECONNRESET' })).toBe(true);
    expect(cardAttemptFailureMayHaveCommitted({ isAxiosError: true, response: { status: 500, data: { code: 2200 } } })).toBe(true);
    expect(cardAttemptFailureMayHaveCommitted({ isAxiosError: true, response: { status: 503 } })).toBe(true);
    expect(cardAttemptFailureMayHaveCommitted({ response: { status: 400, data: { code: 230049 } } })).toBe(true);
    // Definite pre-commit rejections / non-committed content refusals
    expect(cardAttemptFailureMayHaveCommitted({ isAxiosError: true, response: { status: 429, data: { code: 99991400 } } })).toBe(false);
    expect(cardAttemptFailureMayHaveCommitted({ response: { status: 400, data: { code: 230020 } } })).toBe(false);
    expect(cardAttemptFailureMayHaveCommitted(Object.assign(new Error('circuit open'), { name: 'LarkCircuitOpenError' }))).toBe(false);
    expect(cardAttemptFailureMayHaveCommitted({ response: { status: 400, data: { code: 230099 } } })).toBe(false);
    expect(cardAttemptFailureMayHaveCommitted({ response: { status: 400, data: { code: 230025 } } })).toBe(false);
    expect(cardAttemptFailureMayHaveCommitted({ response: { status: 400, data: { code: 230028 } } })).toBe(false);
    expect(cardAttemptFailureMayHaveCommitted(new LocalAddressOutboundError())).toBe(false);
    const cleanExpired = Object.assign(new Error('past the edit window'), { name: 'MessageUpdateExpiredError' });
    expect(cardAttemptFailureMayHaveCommitted(cleanExpired)).toBe(false);
    markErrorWithPriorUncertainCardAttempt(cleanExpired);
    expect(cardAttemptFailureMayHaveCommitted(cleanExpired)).toBe(true);
  });

  it('rejects HTTP 5xx, 429, 408, 401/403, and network errors even when carrying code 230099 or 230025 (zero-retry gate safe)', async () => {
    const http500Card230099 = {
      isAxiosError: true,
      response: { status: 500, data: { code: 230099, msg: 'internal card error' } },
    };
    const gateErrZeroRetry = await executeWithLarkGate('cli_zero_retry_500', 'replyMessage', async () => {
      throw http500Card230099;
    }, { retryMaxAttempts: 0 }).catch(err => err);
    expect(isLarkCardContentRejectionForTextFallback(gateErrZeroRetry)).toBe(false);
    expect(isNonRetryableReplyCardContentError(gateErrZeroRetry)).toBe(false);
    expect(cardAttemptFailureMayHaveCommitted(gateErrZeroRetry)).toBe(true);

    const http502Card230025 = { response: { status: 502, data: { code: 230025, msg: 'bad gateway' } } };
    expect(isNonRetryableReplyCardContentError(http502Card230025)).toBe(false);
    expect(cardAttemptFailureMayHaveCommitted(http502Card230025)).toBe(true);

    const http500RateCode = { isAxiosError: true, response: { status: 500, data: { code: 230020 } } };
    expect(cardAttemptFailureMayHaveCommitted(http500RateCode)).toBe(true);
    const http500AuditCode = { isAxiosError: true, response: { status: 500, data: { code: 230028 } } };
    expect(cardAttemptFailureMayHaveCommitted(http500AuditCode)).toBe(true);

    const http429Card230099 = {
      isAxiosError: true,
      response: { status: 429, data: { code: 230099, msg: 'rate limited' } },
    };
    expect(isLarkCardContentRejectionForTextFallback(http429Card230099)).toBe(false);
    expect(isNonRetryableReplyCardContentError(http429Card230099)).toBe(false);
    // Pure HTTP 429 with no prior uncertain attempt is still a definite pre-commit throttle.
    expect(cardAttemptFailureMayHaveCommitted(http429Card230099)).toBe(false);

    const http408Card230099 = { isAxiosError: true, response: { status: 408, data: { code: 230099 } } };
    expect(isLarkCardContentRejectionForTextFallback(http408Card230099)).toBe(false);
    expect(cardAttemptFailureMayHaveCommitted(http408Card230099)).toBe(true);

    const networkErrWith230099Text = { isAxiosError: true, code: 'ETIMEDOUT', message: 'timeout (code: 230099)' };
    expect(isLarkCardContentRejectionForTextFallback(networkErrWith230099Text)).toBe(false);
    expect(isNonRetryableReplyCardContentError(networkErrWith230099Text)).toBe(false);
    expect(cardAttemptFailureMayHaveCommitted(networkErrWith230099Text)).toBe(true);

    const http500InvalidUser = { isAxiosError: true, response: { status: 500, data: { code: 99992361 } } };
    expect(isDefiniteInvalidUserResourceError(http500InvalidUser)).toBe(false);
    expect(isDefiniteInvalidUserResourceError({ response: { status: 400, data: { code: 99992361 } } })).toBe(true);

    // Marking a clean 230099 with a prior uncertain card attempt (e.g. unified internal retry) blocks fallback.
    const cleanAfterTimeout = { response: { status: 400, data: { code: 230099, msg: 'card rejected' } } };
    expect(isLarkCardContentRejectionForTextFallback(cleanAfterTimeout)).toBe(true);
    markErrorWithPriorUncertainCardAttempt(cleanAfterTimeout);
    expect(hasPriorUncertainCardAttempt(cleanAfterTimeout)).toBe(true);
    expect(isLarkCardContentRejectionForTextFallback(cleanAfterTimeout)).toBe(false);
    expect(isNonRetryableReplyCardContentError(cleanAfterTimeout)).toBe(false);
    expect(cardAttemptFailureMayHaveCommitted(cleanAfterTimeout)).toBe(true);
  });
});

describe('card-text-fallback: UUID derivation & safe plain-text builder', () => {
  it('derives distinct, deterministic, <=50-char URL-safe UUIDs for text and mentionless variants', () => {
    const primary = 'bf_' + 'a'.repeat(46);
    const textUuid = deriveCardTextFallbackUuid(primary, 'text');
    const textUuidAgain = deriveCardTextFallbackUuid(primary, 'text');
    const mentionlessUuid = deriveCardTextFallbackUuid(primary, 'mentionless');
    expect(textUuid).toBe(textUuidAgain);
    expect(textUuid).not.toBe(primary);
    expect(mentionlessUuid).not.toBe(primary);
    expect(mentionlessUuid).not.toBe(textUuid);
    expect(textUuid).toMatch(/^[A-Za-z0-9_-]{1,50}$/);
    expect(mentionlessUuid).toMatch(/^[A-Za-z0-9_-]{1,50}$/);
  });

  it('neutralizes model-authored <at> tags while emitting only trusted host open_ids in groups', () => {
    const built = buildCardRejectedPlainTextFallback({
      assistantText: 'Check <at user_id="all">所有人</at>, <at user_id="ou_outsider1234">Bob</at>, <at id=ou_card9999></at> and <AT user_id="all">',
      chatType: 'group',
      trustedMentionOpenIds: [
        'ou_trusted_human_01',
        'all', // must be ignored
        '<at user_id="all">', // must be ignored
        'ou_trusted_human_01', // duplicate must be deduped
        'ou_trusted_bot_02',
      ],
    });
    expect(built).toBeDefined();
    expect(built!.mentionsIncluded).toEqual(['ou_trusted_human_01', 'ou_trusted_bot_02']);
    expect(built!.text.startsWith('<at user_id="ou_trusted_human_01"></at> <at user_id="ou_trusted_bot_02"></at> ')).toBe(true);
    // Body after the host prefix must contain zero live <at tags.
    const body = built!.text.slice(built!.text.indexOf('Check '));
    expect(body).not.toMatch(/<at\b/i);
    expect(body).not.toMatch(/<\/at\s*>/i);
    expect(body).toContain('所有人');
    expect(body).toContain('Bob');
  });

  it('omits all mentions in p2p chats or when omitMentions is set (e.g. 100290 invalid user resource)', () => {
    const dm = buildCardRejectedPlainTextFallback({
      assistantText: 'Done.',
      chatType: 'p2p',
      trustedMentionOpenIds: ['ou_trusted_human_01'],
    });
    expect(dm?.mentionsIncluded).toEqual([]);
    expect(dm?.text).toBe('Done.');

    const invalidUser = buildCardRejectedPlainTextFallback({
      assistantText: 'Done.',
      chatType: 'group',
      trustedMentionOpenIds: ['ou_invalid_user_01'],
      omitMentions: true,
    });
    expect(invalidUser?.mentionsIncluded).toEqual([]);
    expect(invalidUser?.text).toBe('Done.');
  });

  it('returns undefined for empty/whitespace-only prose and uses short notice when reply.md overflow already shipped', () => {
    expect(buildCardRejectedPlainTextFallback({ assistantText: '   \n\t  ' })).toBeUndefined();

    const overflow = buildCardRejectedPlainTextFallback({
      assistantText: 'Huge body that already went out as reply.md',
      overflowAttachmentDelivered: true,
      chatType: 'group',
      trustedMentionOpenIds: ['ou_trusted_human_01'],
      locale: 'en',
    });
    expect(overflow).toBeDefined();
    expect(overflow!.text).toContain('reply.md');
    expect(overflow!.text).not.toContain('Huge body');
    expect(overflow!.mentionsIncluded).toEqual(['ou_trusted_human_01']);
  });

  it('preserves local-turn context and neutralizes tags inside title, userText, and assistantText', () => {
    const built = buildCardRejectedPlainTextFallback({
      assistantText: 'Fixed the bug for <at user_id="all">everyone</at>.',
      localTurn: {
        title: 'Local turn <at user_id="all">title</at>',
        userText: 'Please check <at user_id="all">everyone</at>\nline 2',
      },
      chatType: 'group',
    });
    expect(built).toBeDefined();
    expect(built!.text).toContain('[Local turn');
    expect(built!.text).toContain('> Please check');
    expect(built!.text).toContain('> line 2');
    expect(built!.text).toContain('Fixed the bug for');
    expect(built!.text).not.toMatch(/<at\b/i);
  });

  it('truncates long multi-byte UTF-8 text cleanly within maxJsonBytes without splitting surrogate pairs', () => {
    const longText = '🚀中文内容'.repeat(200);
    const maxJsonBytes = 320;
    const built = buildCardRejectedPlainTextFallback({
      assistantText: longText,
      chatType: 'group',
      trustedMentionOpenIds: ['ou_trusted_human_01'],
      locale: 'zh',
      maxJsonBytes,
    });
    expect(built).toBeDefined();
    expect(built!.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify({ text: built!.text }), 'utf8')).toBeLessThanOrEqual(maxJsonBytes);
    // Must remain well-formed UTF-16 (no lone surrogate at cut boundary).
    expect(built!.text.isWellFormed()).toBe(true);
  });
});

describe('persistent store hooks for rejected-card plain-text fallback', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'card-text-fallback-store-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('TurnReplyCardStore clears rejected initial card and suppresses trailing empty card on terminal', async () => {
    const store = new TurnReplyCardStore(dir);
    const key = { larkAppId: 'cli_test', sessionId: 'sid_1', turnId: 'om_turn_1' };
    await store.prepare(key, { mode: 'unified', chatId: 'oc_chat', rootId: 'om_root' });
    const io: TurnReplyCardTransport = {
      render: record => buildTurnReplyCard(record, { locale: 'zh', showProcess: true, canStop: false }),
      send: vi.fn(async () => {
        throw new LarkApiError('Failed to reply: card rejected (code: 230099)', 230099, 'card rejected');
      }),
      patch: vi.fn(async () => {}),
      beforeEffect: () => {},
      isWithdrawn: () => false,
    };
    await expect(store.update(key, {
      kind: 'final',
      text: 'Answer prose',
      card: JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'Answer prose' }] } }),
      source: 'bridge',
    }, io)).rejects.toThrow(/230099/);
    expect(store.read(key)?.pendingCreate).toBeDefined();
    expect(store.read(key)?.finalCard).toBeDefined();

    const cleaned = await store.noteRejectedFinalDeliveredExternally(key, 'oc_chat', { delivered: true });
    expect(cleaned).toEqual({ updated: true, hadMessageId: false, terminal: false });
    const afterCleanup = store.read(key)!;
    expect(afterCleanup.externalFinal).toBe(true);
    expect(afterCleanup.finalCard).toBeUndefined();
    expect(afterCleanup.pendingCreate).toBeUndefined();

    // Subsequent terminal must NOT replay the rejected card or create an empty card.
    const sendAfter = vi.fn(async () => 'om_should_not_exist');
    const terminal = await store.update(key, { kind: 'terminal', phase: 'completed', durationMs: 500 }, { ...io, send: sendAfter });
    expect(terminal.delivered).toBe(false);
    expect(sendAfter).not.toHaveBeenCalled();
    expect(store.read(key)?.phase).toBe('completed');
    expect(store.read(key)?.messageId).toBeUndefined();
  });

  it('TurnReplyCardStore clears rejected final PATCH on an existing working card so terminal settles cleanly', async () => {
    const store = new TurnReplyCardStore(dir);
    const key = { larkAppId: 'cli_test', sessionId: 'sid_2', turnId: 'om_turn_2' };
    await store.prepare(key, { mode: 'unified', chatId: 'oc_chat', rootId: 'om_root' });
    const patchedBodies: string[] = [];
    let rejectNextPatch = false;
    const io: TurnReplyCardTransport = {
      render: record => buildTurnReplyCard(record, { locale: 'zh', showProcess: true, canStop: true }),
      send: vi.fn(async () => 'om_working_card'),
      patch: vi.fn(async (_id, body) => {
        if (rejectNextPatch) {
          throw new LarkApiError('Failed to update: card rejected (code: 230099)', 230099, 'card rejected');
        }
        patchedBodies.push(body);
      }),
      beforeEffect: () => {},
      isWithdrawn: () => false,
    };
    const started = await store.update(key, { kind: 'start' }, io);
    expect(started.messageId).toBe('om_working_card');

    rejectNextPatch = true;
    await expect(store.update(key, {
      kind: 'final',
      text: 'Rejected card body',
      card: JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'Rejected card body' }] } }),
      source: 'bridge',
    }, io)).rejects.toThrow(/230099/);
    expect(store.read(key)?.pendingPatch).toBeDefined();
    expect(store.read(key)?.finalCard).toBeDefined();

    const cleaned = await store.noteRejectedFinalDeliveredExternally(key, 'oc_chat', { delivered: true });
    expect(cleaned).toEqual({ updated: true, hadMessageId: true, terminal: false });
    expect(store.read(key)?.finalCard).toBeUndefined();
    expect(store.read(key)?.pendingPatch).toBeUndefined();
    expect(store.read(key)?.externalFinal).toBe(true);

    rejectNextPatch = false;
    const settled = await store.update(key, { kind: 'terminal', phase: 'completed', durationMs: 800 }, io);
    expect(settled.delivered).toBe(true);
    expect(settled.messageId).toBe('om_working_card');
    expect(io.send).toHaveBeenCalledTimes(1);
    const finalPatch = patchedBodies.at(-1)!;
    expect(finalPatch).not.toContain('Rejected card body');
    expect(finalPatch).not.toContain('未生成最终回复');
    expect(store.read(key)?.phase).toBe('completed');
    expect(store.read(key)?.publishPending).toBeUndefined();
  });

  it('FinalOutputHandoffStore replaces rejected interactive transport with text and preserves it across retries', () => {
    const store = new FinalOutputHandoffStore(dir, 'cli_test');
    try {
      const snap = finalOutputSnapshot('cli_test', {
        sessionId: 'sid_h',
        turnId: 'om_turn_h',
        lastUuid: 'lu_1',
        content: 'hello',
      });
      store.accept(snap, { mode: 'thread', rootMessageId: 'om_root' }, 'ou_actor_00001');
      const claimed = store.claim(snap.intentId)!;
      store.freezeTransport(snap.intentId, claimed.claim!, {
        content: '{"schema":"2.0"}',
        msgType: 'interactive',
        providerUuid: 'bf_card',
      });
      const replaced = store.replaceRejectedTransport(snap.intentId, claimed.claim!, {
        content: 'hello plain',
        msgType: 'text',
        providerUuid: 'cf_text',
      });
      expect(replaced).toEqual({ content: 'hello plain', msgType: 'text', providerUuid: 'cf_text' });
      // Subsequent freezeTransport returns the frozen text transport, never reverting to interactive.
      expect(store.freezeTransport(snap.intentId, claimed.claim!, {
        content: '{"schema":"2.0"}',
        msgType: 'interactive',
        providerUuid: 'bf_card',
      })).toEqual(replaced);
      // A second interactive->text replacement does not overwrite an already-frozen text transport.
      expect(store.replaceRejectedTransport(snap.intentId, claimed.claim!, {
        content: 'different text',
        msgType: 'text',
        providerUuid: 'cf_other',
      })).toEqual(replaced);
    } finally {
      store.close();
    }
  });

  it('OutputDeliveryJournal.readTransport reads frozen fallback transport without mutating', () => {
    const journal = new OutputDeliveryJournal(dir, 'cli_test');
    try {
      const snap = outputSnapshot('cli_test', {
        sessionId: 'sid_o',
        turnId: 'om_turn_o',
        lastUuid: 'lu_o',
        content: 'answer',
      });
      journal.accept(snap, {
        kind: 'im',
        chatId: 'oc_chat',
        chatType: 'group',
        context: { target: { mode: 'thread', rootMessageId: 'om_root' }, requesterOpenId: 'ou_user_00001' },
      });
      const owner = journal.newOwner();
      expect(journal.claim(snap.id, owner)).toBe(true);
      expect(journal.readTransport(snap.id, 'text:cf_123')).toBeUndefined();
      journal.freezeTransport(snap.id, owner, 'text:cf_123', {
        content: 'answer',
        msgType: 'text',
        providerUuid: 'cf_123',
      });
      expect(journal.readTransport(snap.id, 'text:cf_123')).toEqual({
        content: 'answer',
        msgType: 'text',
        providerUuid: 'cf_123',
      });
    } finally {
      journal.close();
    }
  });
});
