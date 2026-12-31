import { describe, expect, it } from 'vitest';
import { validatePersonalSubstituteTargetBot } from '../src/core/personal-substitute-target-policy.js';
import { loosensGuestAccess, widensPersonalSubstituteAudience } from '../src/core/guest-tool-policy.js';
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
    enableDm: false,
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

  it('lets the explicit Bot policy replace the legacy personal read-only preference', () => {
    expect(validatePersonalSubstituteTargetBot(bot({ guestToolPolicy: 'readonly' }), personal({ readOnlyTools: false })))
      .toEqual({ ok: true });
    expect(validatePersonalSubstituteTargetBot(bot({ guestToolPolicy: 'off' }), personal())).toEqual({ ok: true });
  });

  it('accepts the approval policy wherever its tools run on this machine', () => {
    const guarded = (patch: Record<string, unknown>) =>
      validatePersonalSubstituteTargetBot(bot({ guestToolPolicy: 'guarded', ...patch }), personal());
    for (const cliId of ['claude-code', 'codex', 'opencode', 'pi']) expect(guarded({ cliId }), cliId).toEqual({ ok: true });
    expect(guarded({ backendType: 'remote-runner' })).toMatchObject({ ok: false });
    // Without a hook its guests sit in a sandbox the reply cannot be read out of.
    expect(guarded({ cliId: 'hermes' })).toEqual({ ok: false, error: 'personalSubstitute_transcript_unsupported' });
    expect(validatePersonalSubstituteTargetBot(bot({ cliId: 'hermes' }), personal({ readOnlyTools: false }))).toEqual({ ok: true });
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

  it('applies ordinary delivery and audience gates to enabled human DMs', () => {
    const dm = personal({ enableDm: true, readOnlyTools: false });
    expect(validatePersonalSubstituteTargetBot(bot(), dm)).toEqual({ ok: true });
    expect(validatePersonalSubstituteTargetBot(bot(), { ...dm, enableDm: false })).toEqual({ ok: true });
    expect(validatePersonalSubstituteTargetBot(bot({ env: { ANY: 'x' } }), dm)).toEqual({ ok: true });
    expect(validatePersonalSubstituteTargetBot(bot({ sandbox: 'readonly' }), dm)).toEqual({ ok: true });
    expect(validatePersonalSubstituteTargetBot(bot(),
      { ...dm, targets: [{ openId: 'ou_a' }, { openId: 'ou_b' }] })).toEqual({ ok: true });

    const before = { enabled: true, targetBotAppId: 'cli_target', enableDm: false, readOnlyTools: false } as const;
    const enabledDm = { ...before, enableDm: true };
    expect(loosensGuestAccess(before, enabledDm)).toBe(false);
    expect(loosensGuestAccess(before, before)).toBe(false);
    expect(loosensGuestAccess(before, { ...enabledDm, targetBotAppId: 'cli_other' })).toBe(false);
    expect(loosensGuestAccess(enabledDm, enabledDm)).toBe(false);
    expect(widensPersonalSubstituteAudience(before, enabledDm)).toBe(true);
    expect(widensPersonalSubstituteAudience({ ...enabledDm, enabled: false }, enabledDm)).toBe(true);
    for (const mode of ['off', 'readonly'] as const) {
      expect(widensPersonalSubstituteAudience(before, { ...enabledDm, effectiveGuestToolPolicy: mode })).toBe(true);
    }
    expect(widensPersonalSubstituteAudience(enabledDm, enabledDm)).toBe(false);
    expect(widensPersonalSubstituteAudience(enabledDm, before)).toBe(false);
  });

  it('requires consent for unrestricted target switches and removing read-only protection', () => {
    const before = {
      enabled: true, targetBotAppId: 'cli_a', enableDm: false, readOnlyTools: false,
    };
    expect(loosensGuestAccess(before, { ...before, targetBotAppId: 'cli_b' })).toBe(true);
    expect(loosensGuestAccess({ ...before, readOnlyTools: true },
      { ...before, readOnlyTools: true, targetBotAppId: 'cli_b' })).toBe(false);

    const restricted = { ...before, readOnlyTools: true };
    expect(loosensGuestAccess(restricted, restricted)).toBe(false);
    expect(loosensGuestAccess(restricted, { ...restricted, readOnlyTools: false })).toBe(true);
    expect(loosensGuestAccess({ ...restricted, readOnlyTools: false }, restricted)).toBe(false);
  });
});
