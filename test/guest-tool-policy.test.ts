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
import {
  normalizePersonalSubstituteConfig,
  type PersonalSubstituteGlobalConfig,
} from '../src/core/personal-substitute-config.js';
import { botReadOnlyTurnDecision } from '../src/core/bot-read-only-admission.js';
import { legacyPersonalSubstituteOwnerOnlyForScene } from '../src/core/personal-substitute-session-lane.js';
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
  it('accepts two current modes and fails closed when reading retired tiered config', () => {
    expect(['off', 'readonly'].map(normalizeGuestToolPolicy)).toEqual(['off', 'readonly']);
    expect(normalizeGuestToolPolicy('tiered')).toBe('readonly');
    expect(normalizeGuestToolPolicy(undefined)).toBeUndefined();
    expect(() => normalizeGuestToolPolicy('tiered', { rejectLegacyTiered: true })).toThrow('removed');
    for (const invalid of [null, true, '', 'read-only', 'off ']) {
      expect(() => normalizeGuestToolPolicy(invalid)).toThrow('guestToolPolicy');
    }
  });

  it('degrades tiered through the real bots.json parser without hiding malformed hand edits', () => {
    const entry = { larkAppId: appId, larkAppSecret: 'fixture', cliId: 'claude-code', guestToolPolicy: 'tiered' };
    expect(parseBotConfigsFromText(JSON.stringify([entry]))[0]?.guestToolPolicy).toBe('readonly');
    expect(parseBotConfigsFromText(JSON.stringify([{ ...entry, guestToolPolicy: 'off' }]))[0]?.guestToolPolicy).toBe('off');
    expect(() => parseBotConfigsFromText(JSON.stringify([{ ...entry, guestToolPolicy: 'unrestricted' }]))).toThrow('guestToolPolicy');
  });

  it('maps every legacy tiered/default-DM restriction to readonly, never off', () => {
    const legacyTiered = { ...personal({ readOnlyTools: false }), tieredAccessEnabled: true };
    expect(resolveGuestToolPolicy(bot(), legacyTiered)).toEqual({ mode: 'readonly', source: 'legacy-substitute' });
    for (const enableDm of [true, undefined]) {
      expect(resolveGuestToolPolicy(bot(), personal({ enableDm, readOnlyTools: false })))
        .toEqual({ mode: 'readonly', source: 'legacy-substitute' });
    }
    expect(resolveGuestToolPolicy(bot(), personal())).toEqual({ mode: 'readonly', source: 'legacy-substitute' });
    expect(resolveGuestToolPolicy(bot(), personal({ readOnlyTools: false })))
      .toEqual({ mode: 'off', source: 'default' });
    expect(resolveGuestToolPolicy(bot(undefined, 'readonly'), personal({ readOnlyTools: false })))
      .toEqual({ mode: 'readonly', source: 'legacy-sandbox' });
    expect(resolveGuestToolPolicy(bot(), personal({ enabled: false }))).toEqual({ mode: 'off', source: 'default' });
  });

  it('normalizes a persisted legacy personal tiered block without projecting the retired key', () => {
    const normalized = normalizePersonalSubstituteConfig({
      enabled: true, targetBotAppId: appId, targets: [owner],
      tieredAccessEnabled: true, readOnlyTools: false,
    }, { strict: true });
    expect(normalized).toMatchObject({ enabled: true, readOnlyTools: true, legacyUniqueOwnerRequired: true });
    expect(normalized).not.toHaveProperty('tieredAccessEnabled');
    expect(normalizePersonalSubstituteConfig({
      enabled: true, targetBotAppId: appId, targets: [owner],
      tieredAccessEnabled: false, readOnlyTools: false,
    }, { strict: true })).toMatchObject({ readOnlyTools: false });
    expect(() => normalizePersonalSubstituteConfig({
      enabled: true, targetBotAppId: appId, tieredAccessEnabled: 'true',
    })).toThrow('invalid_personalSubstitute_tieredAccessEnabled');
  });

  it('uses only an explicit Bot value to supersede legacy fields, never an absent one', () => {
    const legacyTiered = { ...personal(), tieredAccessEnabled: true };
    for (const mode of ['off', 'readonly'] as const) {
      expect(resolveGuestToolPolicy(bot(mode, 'readonly'), legacyTiered)).toEqual({ mode, source: 'configured' });
    }
    expect(resolveGuestToolPolicy(bot(), { ...legacyTiered, targetBotAppId: 'cli_other' }))
      .toEqual({ mode: 'off', source: 'default' });
  });

  it('recognizes active per-Bot substitute read-only mode until global migration', () => {
    const perBot = { enabled: true, replyAsOwner: true, readOnlyTools: true, targets: [owner] };
    const legacyBot = { ...bot(undefined, false), substituteMode: perBot } as BotConfig;
    expect(resolveGuestToolPolicy(legacyBot, undefined)).toEqual({ mode: 'readonly', source: 'legacy-substitute' });
    expect(resolveGuestToolPolicy({
      ...bot(undefined, false),
      substituteMode: { enabled: false, replyAsOwner: false, readOnlyTools: true, targets: [owner] },
    } as BotConfig, undefined)).toEqual({ mode: 'off', source: 'default' });
  });

  it('projects an explicit Bot policy onto an unmigrated per-Bot substitute mode', () => {
    const perBot = { enabled: true, replyAsOwner: true, readOnlyTools: true, targets: [owner] };
    for (const mode of ['off', 'readonly'] as const) {
      const effective = composeEffectiveSubstituteMode(appId, perBot, undefined, bot(mode));
      expect(effective).toMatchObject({ replyAsOwner: true, readOnlyTools: mode !== 'off' });
    }
  });

  it('requires informed consent only for a transition to unrestricted tools', () => {
    expect(guestToolPolicyChangeRequiresConfirmation('readonly', 'off')).toBe(true);
    expect(guestToolPolicyChangeRequiresConfirmation('readonly', 'readonly')).toBe(false);
    expect(guestToolPolicyChangeRequiresConfirmation('off', 'readonly')).toBe(false);
    expect(guestToolPolicyChangeRequiresConfirmation('off', 'off')).toBe(false);
  });
});

describe('AI Twin inheritance of the Bot policy', () => {
  it.each([
    { mode: 'off', readOnly: false },
    { mode: 'readonly', readOnly: true },
  ] as const)('projects $mode into the ordinary runtime gates', ({ mode, readOnly }) => {
    const projected = applyGuestToolPolicyToPersonalSubstitute(personal({ readOnlyTools: !readOnly }), bot(mode));
    expect(projected.readOnlyTools).toBe(readOnly);
    expect(projected).not.toHaveProperty('tieredAccessEnabled');

    const effective = composeEffectiveSubstituteMode(appId, legacy, personal({ readOnlyTools: true }), bot(mode)) as EffectivePersonalSubstituteMode;
    expect(effective.personalSubstitute.effectiveGuestToolPolicy).toBe(mode);
    expect(effective.readOnlyTools).toBe(readOnly);
    expect(composeEffectiveSubstituteMode('cli_other', legacy, personal(), bot(mode))).toMatchObject({ replyAsOwner: false });
  });

  it('keeps enabled DM admission independent from the explicit tool policy', () => {
    const original = personal({ enableDm: true });
    expect(applyGuestToolPolicyToPersonalSubstitute(original, bot('off'))).toMatchObject({ enableDm: true, readOnlyTools: false });
    expect(applyGuestToolPolicyToPersonalSubstitute(original, bot('readonly'))).toMatchObject({ enableDm: true, readOnlyTools: true });
  });

  it('enforces legacy default-DM restrictions in the composed runtime, not only in the resolver', () => {
    const legacyDm = personal({ enableDm: true, readOnlyTools: false });
    const effective = composeEffectiveSubstituteMode(appId, legacy, legacyDm, bot()) as EffectivePersonalSubstituteMode;
    expect(effective.personalSubstitute).toMatchObject({ enableDm: true, readOnlyTools: true });
    expect(effective.readOnlyTools).toBe(true);
    for (const scene of ['p2p', 'group'] as const) {
      expect(personalSubstituteTrustAdmission(effective.personalSubstitute, { external: false }, { ownerSender: false, scene }))
        .toEqual({ allow: true, readOnly: true });
    }
    const explicitOff = composeEffectiveSubstituteMode(appId, legacy, legacyDm, bot('off')) as EffectivePersonalSubstituteMode;
    expect(explicitOff.personalSubstitute).toMatchObject({ enableDm: true, readOnlyTools: false });
    expect(personalSubstituteTrustAdmission(explicitOff.personalSubstitute, { external: false }, { ownerSender: false }))
      .toEqual({ allow: true, readOnly: false });
  });

  it('keeps ambiguous legacy owners restricted without changing ordinary multi-target readonly semantics', () => {
    const targets = [{ openId: 'ou_a' }, { openId: 'ou_b' }];
    const normalized = normalizePersonalSubstituteConfig({
      enabled: true, targetBotAppId: appId, targets, enableDm: false,
      tieredAccessEnabled: true, readOnlyTools: false,
    }, { strict: true })!;
    const migrated = composeEffectiveSubstituteMode(appId, legacy, normalized, bot()) as EffectivePersonalSubstituteMode;
    expect(migrated.personalSubstitute).toMatchObject({ readOnlyTools: true, legacyUniqueOwnerRequired: true });
    expect(legacyPersonalSubstituteOwnerOnlyForScene(migrated.personalSubstitute, 'group')).toBe(true);
    expect(legacyPersonalSubstituteOwnerOnlyForScene(migrated.personalSubstitute, 'p2p')).toBe(true);
    for (const openId of ['ou_a', 'ou_b']) {
      const ownerSender = isPersonalSubstituteOwnerSender(migrated, { openId, senderType: 'user', isSelf: true });
      expect(ownerSender).toBe(false);
      expect(personalSubstituteTrustAdmission(migrated.personalSubstitute, { external: false }, { ownerSender }))
        .toEqual({ allow: true, readOnly: true });
    }

    const ordinary = composeEffectiveSubstituteMode(appId, legacy, personal({
      targets, readOnlyTools: true,
    }), bot()) as EffectivePersonalSubstituteMode;
    expect(ordinary.personalSubstitute).not.toHaveProperty('legacyUniqueOwnerRequired');
    expect(isPersonalSubstituteOwnerSender(ordinary, { openId: 'ou_a', senderType: 'user' })).toBe(true);
  });

  it('carries Bot-level tiered provenance without changing ordinary explicit readonly Bots', () => {
    const targets = [{ openId: 'ou_a' }, { openId: 'ou_b' }];
    const entry = { larkAppId: appId, larkAppSecret: 'fixture', cliId: 'claude-code' };
    const legacyBot = parseBotConfigsFromText(JSON.stringify([{ ...entry, guestToolPolicy: 'tiered' }]))[0]!;
    expect(legacyBot).toMatchObject({ guestToolPolicy: 'readonly', legacyUniqueOwnerRequired: true });
    const migrated = composeEffectiveSubstituteMode(appId, legacy, personal({
      targets, readOnlyTools: false,
    }), legacyBot) as EffectivePersonalSubstituteMode;
    expect(migrated.personalSubstitute).toMatchObject({ readOnlyTools: true, legacyUniqueOwnerRequired: true });
    expect(legacyPersonalSubstituteOwnerOnlyForScene(migrated.personalSubstitute, 'group')).toBe(true);
    expect(legacyPersonalSubstituteOwnerOnlyForScene(migrated.personalSubstitute, 'p2p')).toBe(true);
    for (const openId of ['ou_a', 'ou_b']) {
      const ownerSender = isPersonalSubstituteOwnerSender(migrated, { openId, senderType: 'user' });
      expect(ownerSender).toBe(false);
      expect(personalSubstituteTrustAdmission(migrated.personalSubstitute, { external: false }, { ownerSender }))
        .toEqual({ allow: true, readOnly: true });
    }

    const ordinaryBot = parseBotConfigsFromText(JSON.stringify([{ ...entry, guestToolPolicy: 'readonly' }]))[0]!;
    expect(ordinaryBot).not.toHaveProperty('legacyUniqueOwnerRequired');
    const ordinary = composeEffectiveSubstituteMode(appId, legacy, personal({ targets, enableDm: true }), ordinaryBot) as EffectivePersonalSubstituteMode;
    expect(legacyPersonalSubstituteOwnerOnlyForScene(ordinary.personalSubstitute, 'p2p')).toBe(false);
    expect(isPersonalSubstituteOwnerSender(ordinary, { openId: 'ou_a', senderType: 'user' })).toBe(true);
  });

  it.each([
    { mode: 'off', guestReadOnly: false },
    { mode: 'readonly', guestReadOnly: true },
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

  it('applies readonly mode to ordinary Bot admission without sharing the owner lane', () => {
    const common = { guestToolPolicy: 'readonly', sandbox: false, strictOwnerOpenId: owner.openId } as const;
    expect(botReadOnlyTurnDecision({ ...common, senderOpenId: owner.openId, senderType: 'user' }))
      .toMatchObject({ readOnly: false, lane: 'unrestricted' });
    expect(botReadOnlyTurnDecision({ ...common, senderOpenId: 'ou_guest', senderType: 'user' }))
      .toMatchObject({ readOnly: true, lane: 'read-only' });
    expect(botReadOnlyTurnDecision({ ...common, guestToolPolicy: 'off', senderOpenId: 'ou_guest', senderType: 'user' }))
      .toBeUndefined();
    expect(botReadOnlyTurnDecision({ ...common, guestToolPolicy: 'tiered', senderOpenId: 'ou_guest', senderType: 'user' }))
      .toMatchObject({ readOnly: true, lane: 'read-only' });
    expect(botConfigSandboxMode({ sandbox: false, guestToolPolicy: 'readonly' })).toBe('readonly');
  });

  it('keeps the legacy Bot sandbox floor in a personal lane until an explicit policy exists', () => {
    const botState = registerBot({
      larkAppId: 'cli_lane_owner', larkAppSecret: 'fixture-only', cliId: 'claude-code', sandbox: 'readonly', allowedUsers: ['ou_strict_owner'],
    });
    botState.resolvedAllowedUsers = ['ou_strict_owner'];
    expect(resolveRoutingBotReadOnly('cli_lane_owner', owner.openId, 'user', false, false))
      .toMatchObject({ readOnly: true, lane: 'read-only' });
    expect(resolveRoutingBotReadOnly('cli_lane_owner', owner.openId, 'user', false, true))
      .toMatchObject({ readOnly: true, lane: 'read-only' });
    botState.config.guestToolPolicy = 'off';
    expect(resolveRoutingBotReadOnly('cli_lane_owner', owner.openId, 'user', false, true)).toBeUndefined();
    delete botState.config.guestToolPolicy;
  });
});
