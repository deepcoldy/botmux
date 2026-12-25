import { describe, expect, it } from 'vitest';
import {
  __testOnly_resetBotRegistry,
  getOwnerOpenId,
  parseBotConfigsFromText,
  registerBot,
} from '../src/bot-registry.js';
import {
  botPersonalSubstituteOwnerTarget,
  deploymentPersonalSubstituteOwnerTarget,
} from '../src/dashboard/personal-substitute-owner-defaults.js';
import { mergeVerifiedPersonalSubstituteOwnerUnionId } from '../src/dashboard/personal-substitute-owner-identity.js';

describe('personal substitute owner defaults', () => {
  it('uses the deployment union ID and display name without inventing app-scoped fields', () => {
    expect(deploymentPersonalSubstituteOwnerTarget({
      ownerUnionId: 'on_dashboard_owner', ownerName: ' Dashboard Owner ',
    })).toEqual({ unionId: 'on_dashboard_owner', name: 'Dashboard Owner' });
    expect(deploymentPersonalSubstituteOwnerTarget({ ownerUnionId: 'ou_not_union', ownerName: 'Wrong scope' })).toBeNull();
    expect(deploymentPersonalSubstituteOwnerTarget({})).toBeNull();
  });

  it('fills a Union ID only from the exact same target-Bot Open ID resolution', () => {
    expect(mergeVerifiedPersonalSubstituteOwnerUnionId(
      { openId: 'ou_alice', name: 'Alice' },
      { openId: 'ou_alice', unionId: 'on_alice' },
    )).toEqual({ openId: 'ou_alice', unionId: 'on_alice', name: 'Alice' });
    // Re-resolving the same person is idempotent and retains the portable ID.
    expect(mergeVerifiedPersonalSubstituteOwnerUnionId(
      { openId: 'ou_alice', unionId: 'on_alice' },
      { openId: 'ou_alice', unionId: 'on_alice' },
    )).toEqual({ openId: 'ou_alice', unionId: 'on_alice' });
  });

  it('refuses cross-person, conflicting, or malformed Union ID completion', () => {
    for (const resolution of [
      { openId: 'ou_bob', unionId: 'on_bob' },
      { openId: 'ou_alice', unionId: 'not-a-union' },
      { unionId: 'on_unverified' },
    ]) {
      expect(mergeVerifiedPersonalSubstituteOwnerUnionId({ openId: 'ou_alice' }, resolution))
        .toEqual({ openId: 'ou_alice' });
    }
    expect(mergeVerifiedPersonalSubstituteOwnerUnionId(
      { openId: 'ou_alice', unionId: 'on_declared_other' },
      { openId: 'ou_alice', unionId: 'on_alice' },
    )).toEqual({ openId: 'ou_alice', unionId: 'on_declared_other' });
  });

  it('keeps an explicit openId only while the resolved allowlist still contains that owner', () => {
    expect(botPersonalSubstituteOwnerTarget(
      { ownerOpenId: 'ou_bot_owner' },
      { resolvedAllowedUsers: ['ou_other_allowlisted', 'ou_bot_owner'] },
    )).toEqual({ openId: 'ou_bot_owner' });
  });

  it('falls back to the current allowlist owner after the configured owner was revoked', () => {
    const target = botPersonalSubstituteOwnerTarget(
      { ownerOpenId: 'ou_former', ownerUnionId: 'on_former' },
      { resolvedAllowedUsers: ['ou_current'] },
    );
    expect(target).toEqual({ openId: 'ou_current' });
    expect(target).not.toHaveProperty('unionId');
    expect(JSON.stringify(target)).not.toContain('former');
  });

  it('never combines openId and unionId declarations without same-person evidence', () => {
    const target = botPersonalSubstituteOwnerTarget(
      { ownerOpenId: 'ou_alice', ownerUnionId: 'on_bob' },
      { resolvedAllowedUsers: ['ou_alice', 'ou_bob'] },
    );
    expect(target).toEqual({ openId: 'ou_alice' });
    expect(JSON.stringify(target)).not.toContain('on_bob');
  });

  it('fails closed when a hidden union mapping could select a different current owner', () => {
    const resolvedAllowedUsers = ['ou_first', 'ou_second'];
    expect(botPersonalSubstituteOwnerTarget(
      { ownerUnionId: 'on_owner' }, { resolvedAllowedUsers },
    )).toBeNull();
    expect(botPersonalSubstituteOwnerTarget(
      { ownerOpenId: 'ou_second', ownerUnionId: 'on_unverified' }, { resolvedAllowedUsers },
    )).toBeNull();
    // Independent of whether the raw union mapping exists, matches or conflicts,
    // explicitOwner() resolves a configured first openId back to the first row.
    expect(botPersonalSubstituteOwnerTarget(
      { ownerOpenId: 'ou_first', ownerUnionId: 'on_unverified' }, { resolvedAllowedUsers },
    )).toEqual({ openId: 'ou_first' });
  });

  it('keeps the unique resolved owner even when a union declaration exists', () => {
    expect(botPersonalSubstituteOwnerTarget(
      { ownerUnionId: 'on_owner' }, { resolvedAllowedUsers: ['ou_only'] },
    )).toEqual({ openId: 'ou_only' });
    expect(botPersonalSubstituteOwnerTarget(
      { ownerOpenId: 'ou_second', ownerUnionId: 'on_unverified' },
      { resolvedAllowedUsers: ['ou_only', 'ou_only'] },
    )).toEqual({ openId: 'ou_only' });
  });

  it('falls back to the first valid resolved owner without attaching unrelated identities', () => {
    expect(botPersonalSubstituteOwnerTarget(
      { ownerOpenId: 'ou_revoked' },
      { resolvedAllowedUsers: ['invalid', 'ou_first', 'ou_second'] },
    )).toEqual({ openId: 'ou_first' });
  });

  it('uses raw declaration bytes for allowlist membership before validating the suggested ID', () => {
    __testOnly_resetBotRegistry();
    try {
      const [config] = parseBotConfigsFromText(JSON.stringify([{
        larkAppId: 'cli_whitespace_owner', larkAppSecret: 'fixture', cliId: 'codex',
        ownerOpenId: 'ou_alice ', allowedUsers: ['ou_bob', 'ou_alice'],
      }]));
      const state = registerBot(config!);
      state.resolvedAllowedUsers = ['ou_bob', 'ou_alice'];
      state.rawAllowedUserResolution = new Map([['ou_bob', 'ou_bob'], ['ou_alice', 'ou_alice']]);

      expect(state.config.ownerOpenId).toBe('ou_alice ');
      expect(getOwnerOpenId(config!.larkAppId)).toBe('ou_bob');
      expect(botPersonalSubstituteOwnerTarget(state.config, {
        resolvedAllowedUsers: state.resolvedAllowedUsers,
      })).toEqual({ openId: 'ou_bob' });
    } finally {
      __testOnly_resetBotRegistry();
    }
  });

  it('fails closed without an online resolved allowlist, including union-only declarations', () => {
    expect(botPersonalSubstituteOwnerTarget(
      { ownerOpenId: 'ou_offline', ownerUnionId: 'on_offline' }, undefined,
    )).toBeNull();
    expect(botPersonalSubstituteOwnerTarget({ ownerUnionId: 'on_union_only' }, undefined)).toBeNull();
    expect(botPersonalSubstituteOwnerTarget(
      { ownerOpenId: 'ou_offline', ownerUnionId: 'on_offline' }, { resolvedAllowedUsers: [] },
    )).toBeNull();
    expect(botPersonalSubstituteOwnerTarget({}, {})).toBeNull();
  });
});
