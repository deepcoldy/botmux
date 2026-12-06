import { describe, expect, it, vi } from 'vitest';
import { buildExternalAuthorizationCard, EXTERNAL_AUTHORIZATION_BEGIN_ACTION, handleExternalAuthorizationCardAction } from '../src/im/lark/external-authorization-card.js';
import { buildTurnTerminalFooterPatch } from '../src/im/lark/card-builder.js';
import { REPLY_CARD_FOOTER_ELEMENT_ID } from '../src/im/lark/reply-card-footer-signature.js';
import type { ExternalAuthorizationCardRecord } from '../src/services/external-authorization-card-store.js';
import type { ExternalAuthorizationCoordinator } from '../src/core/external-authorization-coordinator.js';

function record(overrides: Partial<ExternalAuthorizationCardRecord> = {}): ExternalAuthorizationCardRecord {
  return {
    larkAppId: 'cli_app', openId: 'ou_actor', generation: 'generation', state: 'needed',
    cards: [{ messageId: 'om_card', anchor: 'topic' }], updatedAt: 1,
    ...overrides,
  };
}

describe('external authorization card ownership', () => {
  it('rejects another operator and a stale generation without starting authorization', async () => {
    const coordinator = {
      cardForAction: vi.fn(async () => undefined),
      beginFromCard: vi.fn(),
    } as unknown as ExternalAuthorizationCoordinator;
    for (const data of [
      { operator: { open_id: 'ou_other' }, open_message_id: 'om_card' },
      { operator: { open_id: 'ou_actor' }, open_message_id: 'om_other' },
    ]) {
      const result = await handleExternalAuthorizationCardAction({
        ...data,
        action: { value: { action: EXTERNAL_AUTHORIZATION_BEGIN_ACTION, generation: 'generation' } },
      }, coordinator);
      expect(result.toast.type).toBe('error');
    }
    expect(coordinator.beginFromCard).not.toHaveBeenCalled();
  });

  it('runs a validated begin after ACK and carries no actor identity in action.value', async () => {
    const current = record();
    const coordinator = {
      cardForAction: vi.fn(async () => current),
      beginFromCard: vi.fn(async () => record({ state: 'opening' })),
    } as unknown as ExternalAuthorizationCoordinator;
    const card = JSON.parse(buildExternalAuthorizationCard(current));
    const action = card.elements[1].actions[0];
    expect(action.value).toEqual({ action: EXTERNAL_AUTHORIZATION_BEGIN_ACTION, generation: 'generation' });
    expect(JSON.stringify(action.value)).not.toContain('ou_actor');

    const result = await handleExternalAuthorizationCardAction({
      operator: { open_id: 'ou_actor' }, open_message_id: 'om_card', action: { value: action.value },
    }, coordinator);
    expect(result.card.type).toBe('raw');
    await result.afterAck();
    expect(coordinator.beginFromCard).toHaveBeenCalledWith(current);
  });

  it('shows the URL only for a live opening link and removes all actions when done', () => {
    const opening = JSON.parse(buildExternalAuthorizationCard(record({
      state: 'opening', link: { url: 'https://example.com/auth', expiresAt: new Date(Date.now() + 60_000).toISOString() },
    })));
    expect(opening.elements[1].actions[0].url).toBe('https://example.com/auth');
    const expired = JSON.parse(buildExternalAuthorizationCard(record({
      state: 'opening', link: { url: 'https://example.com/old', expiresAt: new Date(Date.now() - 1).toISOString() },
    })));
    expect(expired.elements[1].actions[0].url).toBeUndefined();
    const done = JSON.parse(buildExternalAuthorizationCard(record({ state: 'done' })));
    expect(done.elements).toHaveLength(1);
  });
});

describe('authorization terminal footer transitions', () => {
  function card(): any {
    return {
      schema: '2.0',
      body: { elements: [{ tag: 'markdown', element_id: REPLY_CARD_FOOTER_ELEMENT_ID, content: 'status' }] },
    };
  }

  it('allows waiting to settle once but does not rewrite an authorized receipt', () => {
    const value = card();
    const waiting = buildTurnTerminalFooterPatch(JSON.stringify(value), 'awaiting_authorization');
    expect(waiting?.alreadyApplied).toBe(false);
    value.body.elements[0].content = waiting!.content;

    const authorized = buildTurnTerminalFooterPatch(JSON.stringify(value), 'authorized');
    expect(authorized?.alreadyApplied).toBe(false);
    expect(authorized?.content).not.toBe(waiting?.content);
    value.body.elements[0].content = authorized!.content;

    const replay = buildTurnTerminalFooterPatch(JSON.stringify(value), 'completed');
    expect(replay).toEqual({ content: authorized!.content, alreadyApplied: true });
  });
});
