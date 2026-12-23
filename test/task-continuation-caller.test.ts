import { describe, expect, it } from 'vitest';
import { beginReplyTargetTurn } from '../src/core/reply-target.js';
import {
  buildTaskContinuationCaller,
  reforkActivationTrustedCaller,
  revalidateRestoredTaskContinuation,
  snapshotTaskContinuationSourceRegistry,
  taskContinuationSourceOpenId,
} from '../src/core/task-continuation-caller.js';

const APP_ID = 'cli_continuation';
const HUMAN = 'ou_original_human';

function sourceSession(senderOpenId = HUMAN, isBot = false): any {
  const session: any = {
    sessionId: 'source-session',
    status: 'active',
    chatId: 'oc_source',
    rootMessageId: 'om_root',
    scope: 'thread',
  };
  const ds: any = { scope: 'thread', chatId: 'oc_source', session };
  beginReplyTargetTurn(ds, undefined, 'om_source_turn', '2026-11-25T00:00:00.000Z', {
    senderOpenId,
    participants: [{ openId: senderOpenId, isBot }],
    sourceMessageId: 'om_source_turn',
  });
  return ds.session;
}

const botCaller = {
  requestLarkAppId: APP_ID,
  requestUserOpenId: 'ou_reply_bot',
  requestUserUnionId: 'on_reply_bot',
  senderType: 'bot' as const,
};

const humanPrincipal = {
  requestLarkAppId: APP_ID,
  requestUserOpenId: HUMAN,
  requestUserUnionId: 'on_original_human',
  verifiedEmail: 'human@bytedance.com',
  senderType: 'user' as const,
};

describe('cross-chat task continuation caller', () => {
  it('keeps the reply bot as actor and attaches the exact source-turn human separately', () => {
    const session = sourceSession();
    expect(taskContinuationSourceOpenId(session, 'om_source_turn')).toBe(HUMAN);
    expect(buildTaskContinuationCaller({
      rawCaller: botCaller,
      sourcePrincipal: humanPrincipal,
      larkAppId: APP_ID,
      sourceSession: session,
      sourceTurnId: 'om_source_turn',
    })).toEqual({
      ...botCaller,
      taskContinuation: {
        appId: APP_ID,
        openId: HUMAN,
        unionId: 'on_original_human',
        sourceSessionId: 'source-session',
        sourceTurnId: 'om_source_turn',
      },
    });
  });

  it.each([
    ['source turn is missing', sourceSession(), 'om_missing', botCaller, humanPrincipal],
    ['source turn was opened by a bot', sourceSession(HUMAN, true), 'om_source_turn', botCaller, humanPrincipal],
    ['source session is closed', { ...sourceSession(), status: 'closed' }, 'om_source_turn', botCaller, humanPrincipal],
    ['source principal is another human', sourceSession(), 'om_source_turn', botCaller,
      { ...humanPrincipal, requestUserOpenId: 'ou_other_human' }],
    ['source principal resolves to a bot', sourceSession(), 'om_source_turn', botCaller,
      { ...humanPrincipal, senderType: 'bot' as const }],
    ['source principal belongs to another app', sourceSession(), 'om_source_turn', botCaller,
      { ...humanPrincipal, requestLarkAppId: 'cli_other' }],
    ['current actor is not a bot', sourceSession(), 'om_source_turn',
      { ...botCaller, senderType: 'user' as const }, humanPrincipal],
  ])('fails closed when %s', (_label, session, sourceTurnId, rawCaller, sourcePrincipal) => {
    expect(buildTaskContinuationCaller({
      rawCaller,
      sourcePrincipal,
      larkAppId: APP_ID,
      sourceSession: session,
      sourceTurnId,
    })).toBeUndefined();
  });

  it('does not authenticate synthetic, recovered, cross-chat, or pruned source turns', () => {
    const synthetic = sourceSession();
    synthetic.replyTargets['schedule:task'] = synthetic.replyTargets.om_source_turn;
    expect(taskContinuationSourceOpenId(synthetic, 'schedule:task')).toBeUndefined();

    const recovered = sourceSession();
    recovered.ordinaryTurnRecovery = {
      logicalTurnId: 'om_original',
      currentTurnId: 'om_source_turn',
    };
    expect(taskContinuationSourceOpenId(recovered, 'om_source_turn')).toBeUndefined();

    const crossChat = sourceSession();
    crossChat.replyTargets.om_source_turn.crossChatOrigin = {
      sourceChatId: 'oc_a', followedChatId: 'oc_b', followedRootMessageId: 'om_b',
    };
    expect(taskContinuationSourceOpenId(crossChat, 'om_source_turn')).toBeUndefined();

    const pruned = sourceSession();
    delete pruned.replyTargets.om_source_turn;
    expect(taskContinuationSourceOpenId(pruned, 'om_source_turn')).toBeUndefined();
  });

  it('keeps a continuation on its durable follower instead of copying it onto an older queued head', () => {
    const continuation = buildTaskContinuationCaller({
      rawCaller: botCaller,
      sourcePrincipal: humanPrincipal,
      larkAppId: APP_ID,
      sourceSession: sourceSession(),
      sourceTurnId: 'om_source_turn',
    });
    expect(reforkActivationTrustedCaller({
      threadCaller: undefined,
      continuationCaller: continuation,
      queuedHasDurableTail: true,
    })).toBeUndefined();
    expect(reforkActivationTrustedCaller({
      threadCaller: undefined,
      continuationCaller: continuation,
      queuedHasDurableTail: false,
    })).toBe(continuation);
    expect(reforkActivationTrustedCaller({
      threadCaller: humanPrincipal,
      continuationCaller: continuation,
      queuedHasDurableTail: true,
    })).toBe(humanPrincipal);
  });
});

describe('restored cross-chat continuation revalidation', () => {
  function journaledInput() {
    return {
      content: 'cross-chat result',
      foreignBotInput: true as const,
      trustedCaller: {
        ...botCaller,
        senderType: botCaller.senderType as 'bot' | 'user',
        taskContinuation: {
          appId: APP_ID,
          openId: HUMAN,
          sourceSessionId: 'source-session',
          sourceTurnId: 'om_source_turn',
        },
      },
    };
  }

  const validContext = () => ({
    sessionId: 'source-session',
    larkAppId: APP_ID,
    sourceRegistry: sourceSession(),
  });

  it('keeps a still-valid continuation and restores its serial boundary without mutating the journal entry', () => {
    const input = journaledInput();
    const restored = revalidateRestoredTaskContinuation(input, validContext());
    expect(restored).toEqual({ ...input, queueAfterActiveTurn: true });
    expect(input).not.toHaveProperty('queueAfterActiveTurn');
    expect(restored.trustedCaller.taskContinuation).toEqual(input.trustedCaller.taskContinuation);
  });

  it.each(['ordinaryTurnRecovery', 'failedTurnRecovery', 'readonlyTaskContinuation'] as const)(
    'carries a pre-existing %s fence in the registry snapshot',
    fence => {
      const source = sourceSession();
      if (fence === 'failedTurnRecovery') source.failedTurnRecovery = { turnId: 'om_source_turn' };
      else source[fence] = {
        logicalTurnId: 'om_before_recovery',
        currentTurnId: 'om_source_turn',
      };
      const registry = snapshotTaskContinuationSourceRegistry(source);
      expect(taskContinuationSourceOpenId(registry, 'om_source_turn')).toBeUndefined();
    },
  );

  it.each([
    ['registry evidence is absent', () => ({ ...validContext(), sourceRegistry: undefined })],
    ['the journal names another session', () => ({ ...validContext(), sessionId: 'other-session' })],
    ['the journal names another app', () => ({ ...validContext(), larkAppId: 'cli_other' })],
    ['the source session is closed', () => {
      const context = validContext();
      context.sourceRegistry.status = 'closed';
      return context;
    }],
    ['the source turn now names another human', () => ({
      ...validContext(), sourceRegistry: sourceSession('ou_other_human'),
    })],
    ['the source sender is not provably human', () => ({
      ...validContext(), sourceRegistry: sourceSession(HUMAN, true),
    })],
    ['the source turn is a recovery clone', () => {
      const context = validContext();
      context.sourceRegistry.ordinaryTurnRecovery = {
        logicalTurnId: 'om_before_recovery', currentTurnId: 'om_source_turn',
      };
      return context;
    }],
  ])('strips only the stale continuation when %s', (_label, context) => {
    const input = journaledInput();
    expect(revalidateRestoredTaskContinuation(input, context())).toEqual({
      content: input.content,
      foreignBotInput: true,
      queueAfterActiveTurn: true,
      trustedCaller: botCaller,
    });
  });

  it('rejects a malformed continuation with no source human or valid sourceTurnId', () => {
    const input = journaledInput();
    delete (input.trustedCaller.taskContinuation as any).openId;
    (input.trustedCaller.taskContinuation as any).sourceTurnId = 42;
    const restored = revalidateRestoredTaskContinuation(input, validContext());
    expect(restored.trustedCaller.taskContinuation).toBeUndefined();
    expect(restored.content).toBe(input.content);
    expect(restored.queueAfterActiveTurn).toBe(true);
  });

  it('does not honor a continuation attached to a human rather than the peer bot', () => {
    const input = journaledInput();
    input.trustedCaller.senderType = 'user';
    const restored = revalidateRestoredTaskContinuation(input, validContext());
    expect(restored.trustedCaller.taskContinuation).toBeUndefined();
    expect(restored.trustedCaller.senderType).toBe('user');
    expect(restored.queueAfterActiveTurn).toBe(true);
  });

  it('leaves an input without a continuation untouched', () => {
    const input = { content: 'ordinary input', trustedCaller: botCaller };
    expect(revalidateRestoredTaskContinuation(input, validContext())).toBe(input);
  });
});
