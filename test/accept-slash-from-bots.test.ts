/**
 * Unit tests for the `acceptSlashFromBots` per-bot switch (default ON):
 *   - parse round-trip through parseBotConfigsFromText (only explicit false persists)
 *   - botAcceptsSlashFromBots accessor (default on; explicit false off; unknown bot on)
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  __testOnly_resetBotRegistry,
  botAcceptsSlashFromBots,
  parseBotConfigsFromText,
  registerBot,
} from '../src/bot-registry.js';

function baseEntry(overrides: Record<string, unknown> = {}) {
  return { larkAppId: 'app_slash_001', larkAppSecret: 'secret', cliId: 'claude-code', ...overrides };
}

beforeEach(() => __testOnly_resetBotRegistry());
afterEach(() => __testOnly_resetBotRegistry());

describe('acceptSlashFromBots parse', () => {
  it('defaults to undefined (= ON) when unset', () => {
    const [cfg] = parseBotConfigsFromText(JSON.stringify([baseEntry()]));
    expect(cfg.acceptSlashFromBots).toBeUndefined();
  });

  it('persists only explicit false (bots.json stays clean)', () => {
    const [off] = parseBotConfigsFromText(JSON.stringify([baseEntry({ acceptSlashFromBots: false })]));
    expect(off.acceptSlashFromBots).toBe(false);
    const [on] = parseBotConfigsFromText(JSON.stringify([baseEntry({ acceptSlashFromBots: true })]));
    expect(on.acceptSlashFromBots).toBeUndefined();
  });
});

describe('botAcceptsSlashFromBots accessor', () => {
  it('returns true by default (unset)', () => {
    registerBot(baseEntry() as any);
    expect(botAcceptsSlashFromBots('app_slash_001')).toBe(true);
  });

  it('returns false only when explicitly disabled', () => {
    registerBot(baseEntry({ acceptSlashFromBots: false }) as any);
    expect(botAcceptsSlashFromBots('app_slash_001')).toBe(false);
  });

  it('returns true for an unknown bot (default-on, never fail-closed to all-reject)', () => {
    expect(botAcceptsSlashFromBots('app_never_registered')).toBe(true);
  });
});
