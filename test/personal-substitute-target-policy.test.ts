import { describe, expect, it } from 'vitest';
import { validatePersonalSubstituteTargetBot } from '../src/core/personal-substitute-target-policy.js';
import { loosensGuestAccess, supportsGuestLaunch, widensPersonalSubstituteAudience } from '../src/core/guest-governance/capabilities.js';
import type { BotConfig } from '../src/bot-registry.js';
import type { PersonalSubstituteGlobalConfig } from '../src/core/personal-substitute-config.js';

function bot(patch: Record<string, unknown> = {}): BotConfig {
  return {
    larkAppId: 'cli_target',
    cliId: 'claude-code',
    backendType: 'tmux',
    apiOnly: false,
    sandbox: false,
    substituteMode: { enabled: true, targets: [{ openId: 'ou_owner' }] },
    ...patch,
  } as BotConfig;
}

function personal(patch: Partial<PersonalSubstituteGlobalConfig> = {}): PersonalSubstituteGlobalConfig {
  return {
    enabled: true,
    targetBotAppId: 'cli_target',
    targets: [{ openId: 'ou_owner' }],
    readOnlyTools: true,
    ...patch,
  };
}

describe('personal substitute target policy', () => {
  it('allows only isolated Codex App delivery and rejects custom launchers', () => {
    const app = bot({ cliId: 'codex-app' });
    expect(validatePersonalSubstituteTargetBot(app, personal({ readOnlyTools: true }))).toEqual({ ok: true });
    expect(validatePersonalSubstituteTargetBot(app, personal({ readOnlyTools: false })).ok).toBe(false);
    expect(validatePersonalSubstituteTargetBot({ ...app, wrapperCli: 'codex' }, personal({ readOnlyTools: true })).ok).toBe(false);
  });

  it('accepts a real target with matchable identity and required delivery support', () => {
    expect(validatePersonalSubstituteTargetBot(bot(), personal())).toEqual({ ok: true });
    expect(validatePersonalSubstituteTargetBot(bot(), personal({ readOnlyTools: false }))).toEqual({ ok: true });
  });

  it('rejects apiOnly and unmatchable owner identities', () => {
    expect(validatePersonalSubstituteTargetBot(bot({ apiOnly: true }), personal({ readOnlyTools: false })))
      .toEqual({ ok: false, error: 'personalSubstitute_target_apiOnly' });
    expect(validatePersonalSubstituteTargetBot(bot(), personal({ targets: [{ appId: 'cli_owner' }] })))
      .toEqual({ ok: false, error: 'personalSubstitute_targets_required' });
  });

  it('requires a single app-local owner and a pinned native model for tiered traffic only', () => {
    const tiered = personal({ tieredAccessEnabled: true, readOnlyTools: false });
    for (const cliId of ['claude-code', 'codex-app']) {
      const supported = bot({ cliId, model: 'fixture' });
      expect(validatePersonalSubstituteTargetBot(supported, tiered).ok).toBe(true);
      expect(validatePersonalSubstituteTargetBot(bot({ cliId }), tiered).ok).toBe(false);
      expect(validatePersonalSubstituteTargetBot({ ...supported, env: { ANY: 'x' } }, tiered).ok).toBe(false);
      expect(validatePersonalSubstituteTargetBot(supported, { ...tiered, targets: [{ openId: 'ou_a' }, { openId: 'ou_b' }] }).ok).toBe(false);
    }
    for (const cliId of ['codex', 'traex', 'pi', 'opencode', 'antigravity', 'dsh']) {
      expect(validatePersonalSubstituteTargetBot(bot({ cliId, model: 'fixture' }), tiered).ok).toBe(true);
    }
  });

  it('runs tiered access in its isolated workflow even when a legacy Bot read-only field remains', () => {
    const combo = bot({ sandbox: 'readonly', model: 'fixture' });
    expect(validatePersonalSubstituteTargetBot(combo, personal({ tieredAccessEnabled: true }))).toEqual({ ok: true });
    expect(supportsGuestLaunch(combo)).toBe(true);
    expect(validatePersonalSubstituteTargetBot(combo, personal()).ok).toBe(true);
  });

  it('lets the explicit Bot policy replace both legacy personal-substitute switches', () => {
    expect(validatePersonalSubstituteTargetBot(bot({ guestToolPolicy: 'tiered', model: 'fixture' }), personal())).toEqual({ ok: true });
    expect(validatePersonalSubstituteTargetBot(bot({ guestToolPolicy: 'readonly' }), personal({ tieredAccessEnabled: true }))).toEqual({ ok: true });
    expect(validatePersonalSubstituteTargetBot(bot({ guestToolPolicy: 'off' }), personal({ tieredAccessEnabled: true }))).toEqual({ ok: true });
    expect(validatePersonalSubstituteTargetBot(bot({ guestToolPolicy: 'tiered' }), personal()))
      .toEqual({ ok: false, error: 'personalSubstitute_guest_launch_unsupported' });
  });

  it('checks read-only and transcript support independently', () => {
    expect(validatePersonalSubstituteTargetBot(bot({ cliId: 'codex' }), personal()))
      .toEqual({ ok: false, error: 'personalSubstitute_read_only_cli_unsupported' });
    expect(validatePersonalSubstituteTargetBot(bot({ cliId: 'opencode' }), personal()))
      .toEqual({ ok: false, error: 'personalSubstitute_read_only_cli_unsupported' });
    expect(validatePersonalSubstituteTargetBot(bot({ cliId: 'codex' }), personal({ readOnlyTools: false })))
      .toEqual({ ok: true });
    expect(validatePersonalSubstituteTargetBot(
      bot({ cliId: 'antigravity', sandbox: 'scratch' }),
      personal({ readOnlyTools: false }),
    )).toEqual({ ok: false, error: 'personalSubstitute_transcript_unsupported' });
  });

  it('applies guest launch, owner and expansion gates to DM-only tiered access', () => {
    const dmTiered = personal({ dmScope: 'all_internal_human', readOnlyTools: false });
    expect(validatePersonalSubstituteTargetBot(bot({ model: 'fixture' }), dmTiered)).toEqual({ ok: true });
    expect(validatePersonalSubstituteTargetBot(bot({ model: 'fixture' }), { ...dmTiered, enableDm: false })).toEqual({ ok: true });
    expect(validatePersonalSubstituteTargetBot(bot(), dmTiered))
      .toEqual({ ok: false, error: 'personalSubstitute_guest_launch_unsupported' });
    expect(validatePersonalSubstituteTargetBot(bot({ model: 'fixture', env: { ANY: 'x' } }), dmTiered))
      .toEqual({ ok: false, error: 'personalSubstitute_guest_launch_unsupported' });
    expect(validatePersonalSubstituteTargetBot(bot({ model: 'fixture', sandbox: 'readonly' }), dmTiered))
      .toEqual({ ok: true });
    expect(validatePersonalSubstituteTargetBot(bot({ model: 'fixture' }),
      { ...dmTiered, targets: [{ openId: 'ou_a' }, { openId: 'ou_b' }] }))
      .toEqual({ ok: false, error: 'personalSubstitute_unique_owner_required' });

    const before = { enabled: true, targetBotAppId: 'cli_target', readOnlyTools: false } as const;
    expect(loosensGuestAccess(before, { ...before, dmScope: 'all_internal_human' })).toBe(true);
    expect(loosensGuestAccess(before, { ...before, dmScope: 'all_internal_human', enableDm: false })).toBe(false);
    expect(loosensGuestAccess(before, { ...before, targetBotAppId: 'cli_other', dmScope: 'all_internal_human' })).toBe(true);
    expect(loosensGuestAccess({ ...before, dmScope: 'all_internal_human' },
      { ...before, dmScope: 'all_internal_human' })).toBe(false);
    expect(widensPersonalSubstituteAudience(before, { ...before, dmScope: 'all_internal_human' })).toBe(true);
    expect(widensPersonalSubstituteAudience({ ...before, enabled: false, dmScope: 'all_internal_human' },
      { ...before, dmScope: 'all_internal_human' })).toBe(true);
    for (const mode of ['off', 'readonly', 'tiered'] as const) {
      expect(widensPersonalSubstituteAudience(before, {
        ...before, dmScope: 'all_internal_human', effectiveGuestToolPolicy: mode,
      })).toBe(true);
    }
    expect(widensPersonalSubstituteAudience({ ...before, dmScope: 'all_internal_human' },
      { ...before, dmScope: 'all_internal_human' })).toBe(false);
  });

  it('requires consent for unrestricted target switches and DM-only → group tiered expansion', () => {
    const before = {
      enabled: true, targetBotAppId: 'cli_a', readOnlyTools: false, dmScope: 'inherit' as const,
    };
    expect(loosensGuestAccess(before, { ...before, targetBotAppId: 'cli_b' })).toBe(true);
    expect(loosensGuestAccess({ ...before, readOnlyTools: true },
      { ...before, readOnlyTools: true, targetBotAppId: 'cli_b' })).toBe(false);

    const dmOnly = { ...before, dmScope: 'all_internal_human' as const, enableDm: true };
    expect(loosensGuestAccess(dmOnly, dmOnly)).toBe(false);
    expect(loosensGuestAccess(dmOnly, { ...dmOnly, tieredAccessEnabled: true })).toBe(true);
  });

  it('requires consent for unrestricted target moves and legacy DM-to-group tiered expansion', () => {
    const off = { enabled: true, targetBotAppId: 'cli_a', readOnlyTools: false, dmScope: 'inherit' } as const;
    expect(loosensGuestAccess(off, { ...off, targetBotAppId: 'cli_b' })).toBe(true);

    const dmOnly = { enabled: true, targetBotAppId: 'cli_a', enableDm: true,
      dmScope: 'all_internal_human' as const, tieredAccessEnabled: false, readOnlyTools: true };
    expect(loosensGuestAccess(dmOnly, { ...dmOnly, tieredAccessEnabled: true })).toBe(true);
  });
});
