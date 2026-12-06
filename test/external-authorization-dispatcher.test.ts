import './helpers/require-fenced-data-dir.js';
import { describe, expect, it, vi } from 'vitest';
import { __testOnly_dispatchHumanMessageViaHandlers, externalAuthorizationCommandExempt } from '../src/im/lark/event-dispatcher.js';
import { externalActorMessage } from './helpers/external-authorization-state.js';

let sequence = 0;
function payload() {
  const messageId = `om_external_gate_${Date.now()}_${sequence++}`;
  const data = externalActorMessage(messageId);
  const ctx = {
    larkAppId: 'cli_unregistered_gate_test',
    chatId: 'oc_chat',
    messageId,
    chatType: 'group' as const,
    scope: 'thread' as const,
    anchor: messageId,
    ingressAdmission: { admitted: false },
  };
  return { data, ctx, ownsSession: false };
}

function handlers() {
  return {
    handleCardAction: vi.fn(),
    handleNewTopic: vi.fn(async (data: any, ctx: any) => { ctx.ingressAdmission.admitted = true; }),
    handleThreadReply: vi.fn(async (data: any, ctx: any) => { ctx.ingressAdmission.admitted = true; }),
  };
}

describe('dispatcher external actor gate', () => {
  it.each([
    ['/help', true],
    ['/compact', false],
    ['/model', false],
    ['/resume', false],
    ['/definitely_unknown', false],
    ['/help\n/compact', false],
  ])('classifies only daemon-only slash input as exempt: %s', (command, expected) => {
    expect(externalAuthorizationCommandExempt(command)).toBe(expected);
  });

  it('preserves the historical path byte-for-byte when no gate is installed', async () => {
    const h = handlers();
    const p = payload();
    await __testOnly_dispatchHumanMessageViaHandlers(p.ctx.larkAppId, h, p);
    expect(h.handleNewTopic).toHaveBeenCalledWith(p.data, p.ctx);
    expect(h.handleThreadReply).not.toHaveBeenCalled();
  });

  it('does not dispatch park/retry and exempts daemon-only control commands', async () => {
    const parked = handlers();
    const p = payload();
    const gate = vi.fn(async () => 'park' as const);
    await __testOnly_dispatchHumanMessageViaHandlers(p.ctx.larkAppId, { ...parked, authorizeExternalActor: gate }, p);
    expect(parked.handleNewTopic).not.toHaveBeenCalled();
    expect(parked.handleThreadReply).not.toHaveBeenCalled();
    expect(p.ctx.ingressAdmission.admitted).toBe(false);

    const retried = handlers();
    const retryPayload = payload();
    await __testOnly_dispatchHumanMessageViaHandlers(retryPayload.ctx.larkAppId, {
      ...retried, authorizeExternalActor: async () => 'retry' as const,
    }, retryPayload);
    expect(retried.handleNewTopic).not.toHaveBeenCalled();
    expect(retryPayload.ctx.ingressAdmission.retryReason).toBe('external_actor_authorization_unavailable');

    const exempt = handlers();
    const control = payload();
    control.ctx.externalAuthorizationExempt = true;
    const controlGate = vi.fn(async () => 'park' as const);
    await __testOnly_dispatchHumanMessageViaHandlers(control.ctx.larkAppId, { ...exempt, authorizeExternalActor: controlGate }, control);
    expect(controlGate).not.toHaveBeenCalled();
    expect(exempt.handleNewTopic).toHaveBeenCalledOnce();
  });

  it('continues through the normal handler after an explicit pass', async () => {
    const h = handlers();
    const p = payload();
    const gate = vi.fn(async () => 'pass' as const);
    await __testOnly_dispatchHumanMessageViaHandlers(p.ctx.larkAppId, { ...h, authorizeExternalActor: gate }, p);
    expect(gate).toHaveBeenCalledWith(p.data, p.ctx);
    expect(h.handleNewTopic).toHaveBeenCalledOnce();
  });

  it.each(['park', 'retry'] as const)('applies %s to a human cross-chat followed-thread turn', async authorization => {
    const h = handlers();
    const p = payload();
    Object.assign(p.ctx, {
      anchor: 'om_source_root',
      runtimeRoutingAnchor: 'om_source_root',
      crossChatThreadFollowUp: {
        sourceChatId: 'oc_source', followedChatId: 'oc_followed', followedRootMessageId: 'om_followed',
        sourceSessionId: 'session-source', scope: 'thread', anchor: 'om_source_root',
      },
    });
    const gate = vi.fn(async () => authorization);
    await __testOnly_dispatchHumanMessageViaHandlers(p.ctx.larkAppId, { ...h, authorizeExternalActor: gate }, p);
    expect(gate).toHaveBeenCalledOnce();
    expect(h.handleNewTopic).not.toHaveBeenCalled();
    expect(h.handleThreadReply).not.toHaveBeenCalled();
    expect(p.ctx.ingressAdmission.admitted).toBe(false);
    expect(p.ctx.ingressAdmission.retryReason).toBe(authorization === 'retry'
      ? 'external_actor_authorization_unavailable' : undefined);
  });

  it('allows an authorized human cross-chat turn through the existing thread handler', async () => {
    const h = handlers();
    const p = payload();
    Object.assign(p.ctx, {
      anchor: 'om_source_root',
      crossChatThreadFollowUp: {
        sourceChatId: 'oc_source', followedChatId: 'oc_followed', followedRootMessageId: 'om_followed',
        sourceSessionId: 'session-source', scope: 'thread', anchor: 'om_source_root',
      },
    });
    const gate = vi.fn(async () => 'pass' as const);
    await __testOnly_dispatchHumanMessageViaHandlers(p.ctx.larkAppId, { ...h, authorizeExternalActor: gate }, p);
    expect(gate).toHaveBeenCalledOnce();
    expect(h.handleThreadReply).toHaveBeenCalledOnce();
    expect(h.handleNewTopic).not.toHaveBeenCalled();
  });
});
