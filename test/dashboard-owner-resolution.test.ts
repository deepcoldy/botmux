import { afterEach, describe, expect, it } from 'vitest';
import {
  __testOnly_resetBotRegistry,
  getStrictOwnerOpenId,
  ownerResolutionAllowsAnonymous,
  parseBotConfigsFromText,
  registerBot,
} from '../src/bot-registry.js';

const APP = 'cli_owner_resolution';

afterEach(() => {
  __testOnly_resetBotRegistry();
});

function register(config: Record<string, unknown>) {
  const [cfg] = parseBotConfigsFromText(JSON.stringify([{ larkAppId: APP, larkAppSecret: 'fixture', cliId: 'codex-app', ...config }]));
  return registerBot(cfg);
}

describe('ownerResolutionAllowsAnonymous (real registry)', () => {
  it('denies anonymous when the only allowlist candidate is an unresolved email', () => {
    register({ allowedUsers: ['owner@example.com'] });
    expect(getStrictOwnerOpenId(APP)).toBeUndefined();
    // Evidence is insufficient: this must keep the actor:owner → owner_unresolved path.
    expect(ownerResolutionAllowsAnonymous(APP)).toBe(false);
  });

  it('denies anonymous when an explicit owner is declared but removed/unresolved', () => {
    register({ ownerOpenId: 'ou_removed', allowedUsers: ['ou_other'] });
    expect(getStrictOwnerOpenId(APP)).toBeUndefined();
    expect(ownerResolutionAllowsAnonymous(APP)).toBe(false);
  });

  it('allows anonymous for a clean multi-resolved-ou operator set', () => {
    register({ allowedUsers: ['ou_staff_a', 'ou_staff_b'] });
    expect(getStrictOwnerOpenId(APP)).toBeUndefined();
    expect(ownerResolutionAllowsAnonymous(APP)).toBe(true);
  });

  it('allows anonymous for a genuinely empty ownerless allowlist', () => {
    register({ allowedUsers: [] });
    expect(getStrictOwnerOpenId(APP)).toBeUndefined();
    expect(ownerResolutionAllowsAnonymous(APP)).toBe(true);
  });

  it('does not allow anonymous for a missing bot', () => {
    expect(ownerResolutionAllowsAnonymous('cli_does_not_exist')).toBe(false);
  });
});
