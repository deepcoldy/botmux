import { loadDaemonFunction } from './helpers/daemon-function-harness.js';
import { trustedCallerFromInbound } from '../src/core/inbound-trusted-caller.js';
import { withConfiguredBotOwner } from '../src/core/bot-owner-attribution.js';
import { describe, expect, it, vi } from 'vitest';
import { beginReplyTargetTurn, pickTurnReplyRequester, pickTurnReplyTarget, resolveInboundReplySenderIdentity, resolveInboundReplyTarget } from '../src/core/reply-target.js';
import { authorityForDispatch, dispatchCallerFromReply, resolveDispatchSenderUnionId } from '../src/core/dispatch-user-delegation.js';

// Execute the production queue handler without starting its daemon. The real
// reply registry and identity resolver remain; platform I/O and worker admission
// are the test's controlled seams.
function fixture(options: { sender?: 'user' | 'bot' | 'unknown'; accept?: boolean; replace?: boolean } = {}) {
  const ds: any = { larkAppId: 'cli_source', chatId: 'oc_chat', scope: 'thread', worker: { killed: false },
    session: { sessionId: 'queue-session', rootMessageId: 'om_topic', chatId: 'oc_chat',
      workerGeneration: 1, cliSessionId: 'native-thread' } };
  const message: any = { messageId: 'om_queued', senderId: 'ou_alice',
    senderType: options.sender === 'unknown' ? undefined : options.sender ?? 'user',
    rootId: 'om_topic', threadId: 'omt_thread', mentions: [] };
  const scope = {
    activeSessions: new Map([['queue-session', ds]]), activeSessionKey: () => 'queue-session',
    config: { session: { dataDir: '/unused' } }, isKnownPeerBot: () => false,
    senderIsBotTriState: (type: string | undefined) => type === 'bot' ? true : type === 'user' ? false : undefined,
    canTalk: () => true,
    resolveSender: async () => ({ openId: message.senderId }),
    getBot: () => ({ botName: 'source', botOpenId: 'ou_bot' }),
    buildFollowUpCliInput: () => 'queued input', sessionPromptInjection: () => undefined,
    beginReplyTargetTurn,
    resolveInboundReplySenderIdentity,
    noteTurnReceived: async () => { if (options.replace) ds.session.workerGeneration = 2; },
    trustedCallerForInboundTurn: async () => ({ senderType: message.senderType,
      requestLarkAppId: 'cli_source', requestUserOpenId: 'ou_alice' }),
    sendWorkerInput: vi.fn((..._args: any[]) => options.accept !== false),
    beginNewTurn: () => {}, rememberLastCliInput: () => {}, markSessionActivity: () => {},
    sessionStore: { updateSession: vi.fn() },
  };
  const submit = loadDaemonFunction('submitQueuedMessage', scope);
  return { ds, message, scope, submitQueuedMessage: submit, send: scope.sendWorkerInput,
    submit: () => submit(ds, message, 'queued task', { mode: 'thread', rootMessageId: 'om_topic' }) };
}
describe('/queue preserves the exact dispatch sender', () => {
  it.each(['p2p', 'group'])('keeps /queue serial and limits display text to private chats (%s)', async chatType => {
    const f = fixture();
    f.ds.chatType = chatType;
    expect(await f.submit()).toBe(true);
    const opts = f.send.mock.calls[0][3];
    expect(opts.codexAppSteerable).toBeUndefined();
    expect(opts.deliveryPreview).toBe(chatType === 'p2p' ? 'queued task' : undefined);
  });
  it.each([
    { context: 'new-topic', native: true, sameMessage: true },
    { context: 'thread', native: true, sameMessage: true },
    { context: 'thread', native: false, sameMessage: true },
    { context: 'thread', native: true, sameMessage: false },
  ])('skips message repair only for the exact native P2P command ($context, native=$native, same=$sameMessage)', async ({
    context, native, sameMessage,
  }) => {
    const f = fixture();
    f.ds.chatType = 'p2p';
    const resolveMessageSenderUnionId = vi.fn(async () => 'on_from_message');
    f.scope.trustedCallerForInboundTurn = loadDaemonFunction('trustedCallerForInboundTurn', {
      trustedCallerFromInbound, withConfiguredBotOwner, resolveMessageSenderUnionId,
      resolveVerifiedUserIdentity: async () => undefined,
    });
    const invocation = loadDaemonFunction('commandDepsForInvocation', {
      resolveInboundReplyTarget, submitQueuedMessage: f.submitQueuedMessage,
      commandDeps: { submitQueuedMessage: f.submitQueuedMessage },
    });
    const deps = invocation({
      context, scope: 'thread', anchor: 'om_topic', chatId: f.ds.chatId, senderIsBot: false,
      messageId: sameMessage ? f.message.messageId : 'om_other',
      ...(native ? { nativeP2pSubstituteInbound: true } : {}),
    });
    expect(await deps.submitQueuedMessage(f.ds, f.message, 'queued task', deps.invocationReplyTarget)).toBe(true);
    const caller = f.send.mock.calls[0][3].trustedCaller;
    expect(caller).toMatchObject({ requestLarkAppId: 'cli_source', requestUserOpenId: 'ou_alice', senderType: 'user' });
    if (native && sameMessage) {
      expect(resolveMessageSenderUnionId).not.toHaveBeenCalled();
      expect(caller).not.toHaveProperty('requestUserUnionId');
    } else {
      expect(resolveMessageSenderUnionId).toHaveBeenCalledExactlyOnceWith('cli_source', 'om_queued');
      expect(caller.requestUserUnionId).toBe('on_from_message');
    }
  });
  it('recovers the queued human after the active caller is gone and Contact is unavailable', async () => {
    const f = fixture();
    expect(await f.submit()).toBe(true);
    const restored = JSON.parse(JSON.stringify(f.ds.session));
    const fromMessage = vi.fn(async () => 'on_from_message');
    const fromContact = vi.fn(async () => null);
    const authority = await authorityForDispatch({
      caller: dispatchCallerFromReply('cli_source', pickTurnReplyTarget(restored, 'om_queued')),
      sourceAppId: 'cli_source', tools: ['bytedcli'],
      resolveUnionId: (app, openId) => resolveDispatchSenderUnionId(
        restored, 'om_queued', app, openId, fromMessage, fromContact),
    });
    expect(authority).toMatchObject({ openId: 'ou_alice', unionId: 'on_from_message' });
    expect(fromMessage).toHaveBeenCalledExactlyOnceWith('cli_source', 'om_queued');
    expect(fromContact).not.toHaveBeenCalled();
  });
  it('preserves a missing platform sender type as unknown through persistence', async () => {
    const f = fixture({ sender: 'unknown' });
    expect(await f.submit()).toBe(true);
    const restored = JSON.parse(JSON.stringify(f.ds.session));
    expect(restored.turnReplyContexts.om_queued.requesterOpenId).toBe('ou_alice');
    expect(restored.turnReplyContexts.om_queued).not.toHaveProperty('requesterIsBot');
    expect(restored.replyTargets.om_queued.participants[0]).not.toHaveProperty('isBot');
    expect(pickTurnReplyRequester(restored, 'om_queued')).toEqual({ openId: 'ou_alice' });
  });
  it.each([{ accept: false }, { replace: true }])('removes queued sender evidence after rejection or replacement', async options => {
    const f = fixture(options);
    expect(await f.submit()).toBe(false);
    expect(f.ds.session.replyTargets?.om_queued).toBeUndefined();
    expect(f.ds.session.turnReplyContexts?.om_queued).toBeUndefined();
    expect(dispatchCallerFromReply('cli_source', pickTurnReplyTarget(f.ds.session, 'om_queued'))).toBeUndefined();
  });
  it('does not turn a queued bot into a human delegate', async () => {
    const f = fixture({ sender: 'bot' });
    expect(await f.submit()).toBe(true);
    const resolveUnionId = vi.fn(async () => 'on_should_not_use');
    expect(await authorityForDispatch({
      caller: dispatchCallerFromReply('cli_source', pickTurnReplyTarget(f.ds.session, 'om_queued')),
      sourceAppId: 'cli_source', tools: ['bytedcli'], resolveUnionId,
    })).toBeUndefined();
    expect(resolveUnionId).not.toHaveBeenCalled();
  });
});

// The /queue outcome contract: a revocation landing in one of the async
// preparation awaits must still block the final IPC, and an uncertain
// transport failure must propagate (not be swallowed into a provable reject).
describe('/queue final authorization and uncertain-send outcome', () => {
  function outcomeFixture(options: {
    revokeDuring?: 'resolve' | 'note' | 'trusted';
    sendBehavior?: 'delivered' | 'hard-false' | 'uncertain-after-observe';
  } = {}) {
    let talkAllowed = true;
    const ds: any = {
      larkAppId: 'cli_source', chatId: 'oc_chat', scope: 'thread', worker: { killed: false },
      session: { sessionId: 'queue-session', rootMessageId: 'om_topic', chatId: 'oc_chat',
        workerGeneration: 1, cliSessionId: 'native-thread' },
    };
    const message: any = { messageId: 'om_queued', senderId: 'ou_alice', senderType: 'user',
      senderUnionId: 'un_alice', rootId: 'om_topic', threadId: 'omt_thread', mentions: [] };
    const sendWorkerInput = vi.fn((_ds: any, _payload: unknown, _id: string, opts: any = {}) => {
      if (options.sendBehavior === 'hard-false') return false;
      if (options.sendBehavior === 'uncertain-after-observe') {
        // The physical send observed the peer but the transport then failed.
        // The real helper rethrows only when the caller opts into the signal.
        if (opts.throwOnSendError === true) throw new Error('transport uncertain after peer read');
        return false;
      }
      return true;
    });
    const canTalk = vi.fn(() => talkAllowed);
    const scope = {
      activeSessions: new Map([['queue-session', ds]]),
      activeSessionKey: () => 'queue-session',
      config: { session: { dataDir: '/unused' } },
      isKnownPeerBot: () => false,
      senderIsBotTriState: (type: string | undefined) => type === 'user' ? false : undefined,
      canTalk,
      resolveSender: async () => {
        if (options.revokeDuring === 'resolve') talkAllowed = false;
        return { openId: message.senderId };
      },
      getBot: () => ({ botName: 'source', botOpenId: 'ou_bot' }),
      buildFollowUpCliInput: () => 'queued input',
      sessionPromptInjection: () => undefined,
      beginReplyTargetTurn,
      resolveInboundReplySenderIdentity,
      noteTurnReceived: async () => {
        if (options.revokeDuring === 'note') talkAllowed = false;
      },
      trustedCallerForInboundTurn: async () => {
        if (options.revokeDuring === 'trusted') talkAllowed = false;
        return { senderType: 'user', requestLarkAppId: 'cli_source', requestUserOpenId: 'ou_alice' };
      },
      sendWorkerInput,
      beginNewTurn: () => {}, rememberLastCliInput: () => {}, markSessionActivity: () => {},
      sessionStore: { updateSession: vi.fn() },
    };
    const submit = loadDaemonFunction('submitQueuedMessage', scope);
    return {
      ds, message, canTalk, sendWorkerInput,
      submit: () => submit(ds, message, 'queued task', undefined),
    };
  }

  it.each(['resolve', 'note', 'trusted'] as const)(
    'rechecks talk immediately before IPC when revoked during the %s await',
    async revokeDuring => {
      const f = outcomeFixture({ revokeDuring });
      expect(await f.submit()).toBe(false);
      expect(f.sendWorkerInput).not.toHaveBeenCalled();
      // The final human talk check must actually have run.
      expect(f.canTalk).toHaveBeenCalledWith(
        'cli_source', 'oc_chat', 'ou_alice', undefined, 'un_alice', undefined,
      );
      expect(f.ds.session.replyTargets?.om_queued).toBeUndefined();
    },
  );

  it('propagates an uncertain transport failure with throwOnSendError and rolls back reply metadata', async () => {
    const f = outcomeFixture({ sendBehavior: 'uncertain-after-observe' });
    // Seed the quote slot so rollback has a previous value to restore.
    f.ds.session.quoteTargetId = 'om_previous_quote';
    await expect(f.submit()).rejects.toThrow(/transport uncertain/);
    expect(f.sendWorkerInput).toHaveBeenCalledTimes(1);
    expect(f.sendWorkerInput.mock.calls[0][3]).toMatchObject({ throwOnSendError: true });
    // The throw must not leave the quote/reply half-state behind.
    expect(f.ds.session.quoteTargetId).toBe('om_previous_quote');
    expect(f.ds.session.replyTargets?.om_queued).toBeUndefined();
    expect(f.ds.session.turnReplyContexts?.om_queued).toBeUndefined();
  });

  it('still returns false for a provable pre-IPC rejection so the quota is released', async () => {
    const f = outcomeFixture({ sendBehavior: 'hard-false' });
    expect(await f.submit()).toBe(false);
    expect(f.sendWorkerInput).toHaveBeenCalledTimes(1);
  });
});
