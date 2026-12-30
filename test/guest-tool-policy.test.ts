import { afterEach, describe, expect, it } from 'vitest';
import {
  applyGuestToolPolicyToPersonalSubstitute,
  guestToolPolicyChangeRequiresConfirmation,
  normalizeGuestToolPolicy,
  resolveGuestToolPolicy,
  type GuestToolPolicy,
} from '../src/core/guest-tool-policy.js';
import {
  composeEffectiveSubstituteMode,
  isPersonalSubstituteOwnerSender,
  personalSubstituteTrustAdmission,
  type EffectivePersonalSubstituteMode,
} from '../src/core/personal-substitute-runtime.js';
import { tieredForScene, type PersonalSubstituteGlobalConfig } from '../src/core/personal-substitute-config.js';
import { botReadOnlyTurnDecision } from '../src/core/bot-read-only-admission.js';
import { botConfigSandboxMode } from '../src/adapters/cli/sandbox-mode.js';
import { parseBotConfigsFromText, registerBot, __testOnly_resetBotRegistry, type BotConfig } from '../src/bot-registry.js';
import { resolveRoutingBotReadOnly } from '../src/core/bot-read-only-routing.js';

const appId = 'cli_target';
const owner = { openId: 'ou_owner', unionId: 'on_owner' };
afterEach(() => __testOnly_resetBotRegistry());
const legacy = { enabled: true, targets: [owner], replyAsOwner: true };

function personal(patch: Partial<PersonalSubstituteGlobalConfig> = {}): PersonalSubstituteGlobalConfig {
  return { enabled: true, targetBotAppId: appId, targets: [owner], allowExternal: true, enableDm: false, ...patch };
}

function bot(policy?: GuestToolPolicy, sandbox: BotConfig['sandbox'] = false) {
  return { larkAppId: appId, guestToolPolicy: policy, sandbox };
}

describe('Bot guest tool policy compatibility', () => {
  it('accepts only the three persisted modes without silently fixing a typo', () => {
    expect(['off', 'readonly', 'tiered'].map(normalizeGuestToolPolicy)).toEqual(['off', 'readonly', 'tiered']);
    expect(normalizeGuestToolPolicy(undefined)).toBeUndefined();
    for (const invalid of [null, true, '', 'read-only', 'off ']) {
      expect(() => normalizeGuestToolPolicy(invalid)).toThrow('guestToolPolicy');
    }
  });

  it('round-trips the Bot field through the real bots.json parser and rejects malformed hand edits', () => {
    const entry = { larkAppId: appId, larkAppSecret: 'fixture', cliId: 'claude-code', guestToolPolicy: 'tiered' };
    expect(parseBotConfigsFromText(JSON.stringify([entry]))[0]?.guestToolPolicy).toBe('tiered');
    expect(parseBotConfigsFromText(JSON.stringify([{ ...entry, guestToolPolicy: 'off' }]))[0]?.guestToolPolicy).toBe('off');
    expect(() => parseBotConfigsFromText(JSON.stringify([{ ...entry, guestToolPolicy: 'unrestricted' }]))).toThrow('guestToolPolicy');
  });

  it('keeps legacy tiered, DM tiered, default-on read-only and Bot sandbox restrictions without a migration write', () => {
    expect(resolveGuestToolPolicy(bot(), personal({ tieredAccessEnabled: true })))
      .toEqual({ mode: 'tiered', source: 'legacy-substitute' });
    for (const enableDm of [true, undefined]) {
      expect(resolveGuestToolPolicy(bot(), personal({ enableDm })))
        .toEqual({ mode: 'tiered', source: 'legacy-substitute' });
    }
    expect(resolveGuestToolPolicy(bot(), personal()))
      .toEqual({ mode: 'readonly', source: 'legacy-substitute' });
    expect(resolveGuestToolPolicy(bot(), personal({ readOnlyTools: false })))
      .toEqual({ mode: 'off', source: 'default' });
    expect(resolveGuestToolPolicy(bot(undefined, 'readonly'), personal({ readOnlyTools: false })))
      .toEqual({ mode: 'readonly', source: 'legacy-sandbox' });
    expect(resolveGuestToolPolicy(bot(), personal({ enabled: false })))
      .toEqual({ mode: 'off', source: 'default' });
  });

  it('uses only an explicit Bot value to supersede legacy fields, never an absent one', () => {
    for (const mode of ['off', 'readonly', 'tiered'] as const) {
      expect(resolveGuestToolPolicy(bot(mode, 'readonly'), personal({ tieredAccessEnabled: true })))
        .toEqual({ mode, source: 'configured' });
    }
    expect(resolveGuestToolPolicy(bot(), personal({ targetBotAppId: 'cli_other', tieredAccessEnabled: true })))
      .toEqual({ mode: 'off', source: 'default' });
  });

  it('recognizes active per-Bot substitute read-only mode until global migration', () => {
    const legacy = { enabled: true, replyAsOwner: true, readOnlyTools: true, targets: [owner] };
    const legacyBot = { ...bot(undefined, false), substituteMode: legacy } as BotConfig;
    expect(resolveGuestToolPolicy(legacyBot, undefined))
      .toEqual({ mode: 'readonly', source: 'legacy-substitute' });
    expect(resolveGuestToolPolicy({
      ...bot(undefined, false),
      substituteMode: { enabled: false, replyAsOwner: false, readOnlyTools: true, targets: [owner] },
    } as BotConfig, undefined)).toEqual({ mode: 'off', source: 'default' });
  });

  it('projects an explicit Bot policy onto an unmigrated per-Bot substitute mode', () => {
    const legacy = { enabled: true, replyAsOwner: true, readOnlyTools: true, targets: [owner] };
    for (const mode of ['off', 'readonly', 'tiered'] as const) {
      const effective = composeEffectiveSubstituteMode(appId, legacy, undefined, bot(mode));
      expect(effective).toMatchObject({ replyAsOwner: true, readOnlyTools: mode !== 'off' });
    }
  });

  it.each([
    { before: 'readonly', after: 'off' },
    { before: 'tiered', after: 'off' },
    { before: 'off', after: 'tiered' },
    { before: 'readonly', after: 'tiered' },
  ] as const)('requires informed consent for $before → $after', ({ before, after }) => {
    expect(guestToolPolicyChangeRequiresConfirmation(before, after)).toBe(true);
  });
  it('does not demand expansion consent for unchanged or more restrictive transitions', () => {
    expect(guestToolPolicyChangeRequiresConfirmation('readonly', 'readonly')).toBe(false);
    expect(guestToolPolicyChangeRequiresConfirmation('off', 'readonly')).toBe(false);
    expect(guestToolPolicyChangeRequiresConfirmation('tiered', 'readonly')).toBe(false);
  });
});

describe('AI Twin inheritance of the Bot policy', () => {
  it.each([
    { mode: 'off', tiered: false, readOnly: false },
    { mode: 'readonly', tiered: false, readOnly: true },
    { mode: 'tiered', tiered: true, readOnly: false },
  ] as const)('projects $mode into every legacy runtime gate', ({ mode, tiered, readOnly }) => {
    const projected = applyGuestToolPolicyToPersonalSubstitute(personal({ tieredAccessEnabled: true }), bot(mode));
    expect(projected.tieredAccessEnabled).toBe(tiered);
    expect(projected.readOnlyTools).toBe(!readOnly && mode === 'off' ? false : mode !== 'off');
    expect(tieredForScene(projected, 'group')).toBe(tiered);

    const effective = composeEffectiveSubstituteMode(appId, legacy, personal({ readOnlyTools: true }), bot(mode)) as EffectivePersonalSubstituteMode;
    expect(effective.personalSubstitute.effectiveGuestToolPolicy).toBe(mode);
    expect(effective.readOnlyTools).toBe(tiered || readOnly);
    expect(composeEffectiveSubstituteMode('cli_other', legacy, personal(), bot(mode))).toMatchObject({ replyAsOwner: false });
  });

  it('does not let enabled-DM tiered access override an explicit off/readonly Bot policy', () => {
    const original = personal({ enableDm: true });
    expect(tieredForScene(applyGuestToolPolicyToPersonalSubstitute(original, bot('off')), 'p2p')).toBe(false);
    expect(tieredForScene(applyGuestToolPolicyToPersonalSubstitute(original, bot('readonly')), 'p2p')).toBe(false);
    expect(tieredForScene(applyGuestToolPolicyToPersonalSubstitute(original, bot('tiered')), 'p2p')).toBe(true);
  });

  it.each([
    { mode: 'off', guestReadOnly: false },
    { mode: 'readonly', guestReadOnly: true },
    { mode: 'tiered', guestReadOnly: true },
  ] as const)('keeps owner exemption and the external hard floor under $mode', ({ mode, guestReadOnly }) => {
    const policy = applyGuestToolPolicyToPersonalSubstitute(personal(), bot(mode));
    const effective = composeEffectiveSubstituteMode(appId, legacy, policy, bot(mode)) as EffectivePersonalSubstituteMode;
    const ownerSender = isPersonalSubstituteOwnerSender(effective, {
      openId: owner.openId, unionId: owner.unionId, senderType: 'user', isSelf: true,
    });
    expect(ownerSender).toBe(true);
    expect(personalSubstituteTrustAdmission(policy, { external: false }, { ownerSender }))
      .toEqual({ allow: true, readOnly: false });
    expect(personalSubstituteTrustAdmission(policy, { external: false }, { ownerSender: false }))
      .toEqual({ allow: true, readOnly: guestReadOnly });
    expect(personalSubstituteTrustAdmission(policy, { external: true }, { ownerSender: true }))
      .toEqual({ allow: true, readOnly: true });
    expect(personalSubstituteTrustAdmission({ ...policy, allowExternal: false }, { external: true }, { ownerSender: true }))
      .toEqual({ allow: false });
  });

  it('applies the new readonly mode to ordinary Bot admission without sharing the owner lane', () => {
    const common = { guestToolPolicy: 'readonly', sandbox: false, strictOwnerOpenId: owner.openId } as const;
    expect(botReadOnlyTurnDecision({ ...common, senderOpenId: owner.openId, senderType: 'user' }))
      .toMatchObject({ readOnly: false, lane: 'unrestricted' });
    expect(botReadOnlyTurnDecision({ ...common, senderOpenId: 'ou_guest', senderType: 'user' }))
      .toMatchObject({ readOnly: true, lane: 'read-only' });
    expect(botReadOnlyTurnDecision({ ...common, guestToolPolicy: 'off', senderOpenId: 'ou_guest', senderType: 'user' }))
      .toBeUndefined();
    expect(botConfigSandboxMode({ sandbox: false, guestToolPolicy: 'readonly' })).toBe('readonly');
  });

  it('applies tiered policy to ordinary visitors as read-only when no guest workflow owns the turn', () => {
    const common = { sandbox: false, strictOwnerOpenId: owner.openId } as const;
    expect(botReadOnlyTurnDecision({ ...common, guestToolPolicy: 'tiered', senderOpenId: 'ou_guest', senderType: 'user' }))
      .toMatchObject({ readOnly: true, lane: 'read-only' });
    expect(botReadOnlyTurnDecision({ ...common, guestToolPolicy: 'tiered', senderOpenId: owner.openId, senderType: 'user' }))
      .toMatchObject({ readOnly: false, lane: 'unrestricted' });
  });

  it('keeps the legacy Bot sandbox floor in a personal lane until an explicit policy exists', () => {
    const botState = registerBot({
      larkAppId: 'cli_lane_owner', larkAppSecret: 'fixture-only', cliId: 'claude-code', sandbox: 'readonly', allowedUsers: ['ou_strict_owner'],
    });
    botState.resolvedAllowedUsers = ['ou_strict_owner'];
    // Ordinary Bot routing still uses the strict owner.
    expect(resolveRoutingBotReadOnly('cli_lane_owner', owner.openId, 'user', false, false))
      .toMatchObject({ readOnly: true, lane: 'read-only' });
    // Legacy personal lanes do not bypass the old file-sandbox floor.
    expect(resolveRoutingBotReadOnly('cli_lane_owner', owner.openId, 'user', false, true))
      .toMatchObject({ readOnly: true, lane: 'read-only' });
    // An explicit Bot policy is the single authority for that lane.
    botState.config.guestToolPolicy = 'off';
    expect(resolveRoutingBotReadOnly('cli_lane_owner', owner.openId, 'user', false, true)).toBeUndefined();
    delete botState.config.guestToolPolicy;
  });
});
