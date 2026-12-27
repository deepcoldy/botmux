import { describe, expect, it } from 'vitest';
import { botMenuEventDedupeKey, parseBotMenuEvent } from '../src/im/lark/bot-menu.js';

describe('parseBotMenuEvent', () => {
  it('parses the flat application.bot.menu_v6 payload delivered by the SDK', () => {
    const parsed = parseBotMenuEvent({
      event_id: 'evt_menu_1',
      event_key: 'botmux.menu.v1.status',
      timestamp: 1700000000000,
      operator: {
        operator_name: 'User',
        operator_id: { open_id: 'ou_user', union_id: 'on_user', user_id: 'u_user' },
      },
    });
    expect(parsed).toEqual({
      eventKey: 'botmux.menu.v1.status',
      operatorOpenId: 'ou_user',
      operatorUnionId: 'on_user',
      eventId: 'evt_menu_1',
      timestamp: 1700000000000,
    });
    expect(botMenuEventDedupeKey(parsed!)).toBe('id:evt_menu_1');
  });

  it('parses a nested V2 envelope and reads event_id from its header', () => {
    const parsed = parseBotMenuEvent({
      header: { event_id: 'evt_header_1', event_type: 'application.bot.menu_v6' },
      event: {
        event_key: 'botmux.menu.v1.help',
        operator: { operator_id: { open_id: 'ou_user' } },
        timestamp: 42,
      },
    });
    expect(parsed).toEqual({
      eventKey: 'botmux.menu.v1.help',
      operatorOpenId: 'ou_user',
      eventId: 'evt_header_1',
      timestamp: 42,
    });
  });

  it('falls back to timestamp/key/operator for dedupe when event_id is absent', () => {
    const parsed = parseBotMenuEvent({
      event_key: 'botmux.menu.v1.status',
      timestamp: 99,
      operator: { operator_id: { open_id: 'ou_user' } },
    });
    expect(parsed?.eventId).toBeUndefined();
    expect(botMenuEventDedupeKey(parsed!)).toBe('ts:99:botmux.menu.v1.status:ou_user');
  });

  it('ignores payloads missing the event key or operator open_id', () => {
    expect(parseBotMenuEvent({ operator: { operator_id: { open_id: 'ou_user' } } })).toBeUndefined();
    expect(parseBotMenuEvent({ event_key: 'botmux.menu.v1.status' })).toBeUndefined();
    expect(parseBotMenuEvent({ event_key: 'botmux.menu.v1.status', operator: { operator_id: {} } })).toBeUndefined();
    expect(parseBotMenuEvent({
      event_key: 'botmux.menu.v1.status',
      operator: { operator_id: { user_id: 'u_user' } },
    })).toBeUndefined();
    expect(parseBotMenuEvent(null)).toBeUndefined();
  });
});
