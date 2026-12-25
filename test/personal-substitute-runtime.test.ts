import { describe, expect, it } from 'vitest';
import {
  composeEffectiveSubstituteMode,
  evaluatePersonalSubstituteGate,
  isPersonalSubstituteDutyActive,
  isUnprefixedMentionlessCandidate,
  matchPersonalSubstitutePrefix,
  personalSubstituteTrustAdmission,
  personalSubstituteTargetIsCurrent,
  type EffectivePersonalSubstituteMode,
  type PersonalSubstituteGateInput,
} from '../src/core/personal-substitute-runtime.js';
import {
  effectivePersonalSubstituteTriggerPrefixes,
  type PersonalSubstituteGlobalConfig,
} from '../src/core/personal-substitute-config.js';
import type { SubstituteModeConfig } from '../src/bot-registry.js';

const NOW = Date.parse('2026-12-20T08:00:00.000Z');
const legacy: SubstituteModeConfig = {
  enabled: true,
  targets: [{ openId: 'ou_owner', name: 'Owner' }],
  replyAsOwner: true,
  readOnlyTools: false,
  chats: ['oc_legacy'],
};

function personal(patch: Partial<PersonalSubstituteGlobalConfig> = {}): PersonalSubstituteGlobalConfig {
  return { enabled: true, targetBotAppId: 'cli_target', ...patch };
}

function mode(patch: Partial<PersonalSubstituteGlobalConfig> = {}): EffectivePersonalSubstituteMode {
  return composeEffectiveSubstituteMode('cli_target', legacy, personal(patch)) as EffectivePersonalSubstituteMode;
}

function gate(patch: Partial<PersonalSubstituteGateInput> = {}) {
  return evaluatePersonalSubstituteGate({
    mode: mode(),
    chatType: 'group',
    chatId: 'oc_group',
    sender: { openId: 'ou_sender', senderType: 'user' },
    text: '/ai please answer',
    targetMentioned: true,
    manualPaused: false,
    now: NOW,
    ...patch,
  });
}

describe('personal substitute target identity revalidation', () => {
  it('requires a current stable identifier and never matches by display name', () => {
    const targets = [{ openId: 'ou_new', name: 'Owner' }, { unionId: 'on_union' }];
    expect(personalSubstituteTargetIsCurrent({ openId: 'ou_new', name: 'Old label' }, targets)).toBe(true);
    expect(personalSubstituteTargetIsCurrent({ openId: 'ou_old', name: 'Owner' }, targets)).toBe(false);
    expect(personalSubstituteTargetIsCurrent({ name: 'Owner' }, targets)).toBe(false);
    expect(personalSubstituteTargetIsCurrent({ unionId: 'on_union' }, targets)).toBe(true);
  });
});

describe('personal substitute external-chat trust', () => {
  it('silently refuses external/unknown evidence by default for owner and other senders', () => {
    for (const ownerSender of [true, false]) {
      expect(personalSubstituteTrustAdmission(personal(), { external: true }, { ownerSender })).toEqual({ allow: false });
    }
  });

  it.each([
    { external: false, ownerSender: true, readOnlyTools: true, readOnly: false },
    { external: false, ownerSender: true, readOnlyTools: false, readOnly: false },
    { external: false, ownerSender: false, readOnlyTools: true, readOnly: true },
    { external: false, ownerSender: false, readOnlyTools: false, readOnly: false },
    { external: true, ownerSender: true, readOnlyTools: true, readOnly: true },
    { external: true, ownerSender: true, readOnlyTools: false, readOnly: true },
    { external: true, ownerSender: false, readOnlyTools: true, readOnly: true },
    { external: true, ownerSender: false, readOnlyTools: false, readOnly: true },
  ])('applies the trust matrix: external=$external owner=$ownerSender readOnlyTools=$readOnlyTools', (
    { external, ownerSender, readOnlyTools, readOnly },
  ) => {
    expect(personalSubstituteTrustAdmission(
      personal({ allowExternal: true, readOnlyTools }),
      { external },
      { ownerSender },
    )).toEqual({ allow: true, readOnly });
  });
});

describe('personal substitute cross-Bot composition', () => {
  it('keeps legacy behavior byte-for-byte while the global block is off', () => {
    expect(composeEffectiveSubstituteMode('cli_a', legacy, undefined)).toBe(legacy);
    expect(composeEffectiveSubstituteMode('cli_a', legacy, { enabled: false, targetBotAppId: 'cli_target' })).toBe(legacy);
  });

  it('allows only the selected Bot to reply as owner and preserves other Bots own-identity mode', () => {
    const selected = composeEffectiveSubstituteMode('cli_target', legacy, personal());
    expect(selected).toMatchObject({ replyAsOwner: true, readOnlyTools: true, targets: legacy.targets });
    expect(selected?.chats).toBeUndefined();

    const other = composeEffectiveSubstituteMode('cli_other', legacy, personal());
    expect(other).toMatchObject({ enabled: true, replyAsOwner: false, readOnlyTools: false, chats: ['oc_legacy'] });
    expect(other?.personalSubstitute).toBeUndefined();

    const botIdentityOnly = { ...legacy, replyAsOwner: false };
    expect(composeEffectiveSubstituteMode('cli_other', botIdentityOnly, personal())).toBe(botIdentityOnly);
  });

  it('does not enable an unaddressable hand-edited global policy', () => {
    const result = composeEffectiveSubstituteMode('cli_target', { ...legacy, targets: [] }, personal({ targets: [] }));
    expect(result?.replyAsOwner).toBe(false);
    expect(result?.personalSubstitute).toBeUndefined();
  });
});

describe('personal substitute trigger gate', () => {
  it('requires mention + prefix by default and strips only the exact prefix token', () => {
    expect(gate()).toMatchObject({ ok: true, promptText: 'please answer', explicitPrefix: true });
    expect(gate({ targetMentioned: false }).reason).toBe('mention_required');
    expect(gate({ text: 'please answer' }).reason).toBe('prefix_required');
    expect(gate({ text: '/aix please answer' }).reason).toBe('prefix_required');
    expect(matchPersonalSubstitutePrefix('!AI   hello')).toEqual({ prefix: '!ai', text: 'hello' });
  });

  it('supports explicit mentionless prefix routing without turning ordinary chat into a trigger', () => {
    const result = gate({ mode: mode({ requireMention: false }), targetMentioned: false });
    expect(result).toMatchObject({ ok: true, promptText: 'please answer' });
    expect(gate({
      mode: mode({ requireMention: false }), targetMentioned: false, text: 'ordinary chat',
    }).reason).toBe('prefix_required');
  });

  it('lets trusted senders omit only the prefix, not the mention or safety gates', () => {
    const trusted = mode({ trustedSenderOpenIds: ['ou_sender'] });
    expect(gate({ mode: trusted, text: 'please answer' })).toMatchObject({ ok: true, promptText: 'please answer' });
    expect(gate({ mode: trusted, text: 'please answer', targetMentioned: false }).reason).toBe('mention_required');
    expect(gate({ mode: trusted, chatId: 'oc_blocked', text: '/ai answer' }).reason).toBe('ok');
    expect(gate({
      mode: mode({ trustedSenderOpenIds: ['ou_sender'], excludedChats: ['oc_group'] }),
      text: 'please answer',
    }).reason).toBe('chat_blocked');
  });

  it('falls back to ordinary prefix gates exactly at duty expiry', () => {
    const duty = { enabled: true, until: NOW + 60_000, allowMentionWithoutPrefix: true };
    const activeMode = mode({ dutyMode: duty });
    expect(gate({ mode: activeMode, text: 'please answer' })).toMatchObject({ ok: true, dutyActive: true });
    expect(isPersonalSubstituteDutyActive(duty, NOW + 59_999)).toBe(true);
    expect(isPersonalSubstituteDutyActive(duty, NOW + 60_000)).toBe(false);
    expect(gate({ mode: activeMode, text: 'please answer', now: NOW + 60_000 })).toMatchObject({
      ok: false, reason: 'prefix_required', dutyActive: false,
    });
  });

  it('keeps manual pause stronger than explicit prefix, trusted sender and duty mode', () => {
    const relaxed = mode({
      trustedSenderOpenIds: ['ou_sender'],
      dutyMode: { enabled: true, allowMentionWithoutPrefix: true },
    });
    expect(gate({ mode: relaxed, manualPaused: true }).reason).toBe('manual_pause');
    expect(gate({ mode: relaxed, manualPaused: true, text: 'please answer' }).reason).toBe('manual_pause');
  });

  it('silences after owner presence but allows another person explicit mention + prefix', () => {
    const presence = { ownerSpokeAt: NOW - 5 * 60_000 };
    const pausedMode = mode({ ownerPresencePauseMinutes: 10, groupRequirePrefix: false });
    expect(gate({ mode: pausedMode, text: 'please answer', ...presence }).reason).toBe('owner_presence_pause');
    expect(gate({ mode: pausedMode, ...presence })).toMatchObject({ ok: true, promptText: 'please answer' });
    expect(gate({ mode: mode({ ownerPresencePauseMinutes: 10, groupRequirePrefix: false }), ...presence, now: NOW + 5 * 60_000, text: 'please answer' }).reason).toBe('ok');
    expect(gate({
      mode: mode({ ownerPresencePauseMinutes: 10, explicitPrefixBypassesPresencePause: false }),
      ...presence,
    }).reason).toBe('owner_presence_pause');
  });

  it('does not retrigger from the signed owner-bridge answer', () => {
    const signed = mode({ ownerSendSignature: '— answered for owner' });
    expect(gate({
      mode: signed,
      sender: { openId: 'ou_owner', senderType: 'user' },
      text: '/ai a previous answer\n\n— answered for owner',
    }).reason).toBe('signed_owner_message');
    expect(gate({
      mode: mode({ ownerSendSignature: '— new current signature' }),
      sender: { openId: 'ou_owner', senderType: 'user' },
      text: '/ai a previous answer\n\n— old frozen signature',
      knownOwnerEcho: true,
    }).reason).toBe('signed_owner_message');
  });

  it('recognizes the blockquote signature projection from post echoes', () => {
    const quoted = mode({ ownerSendSignature: '— answered for owner' });
    expect(gate({
      mode: quoted,
      sender: { openId: 'ou_owner', senderType: 'user' },
      text: '/ai a previous answer> — answered for owner',
    }).reason).toBe('signed_owner_message');
    expect(gate({
      mode: quoted,
      sender: { openId: 'ou_owner', senderType: 'user' },
      text: '/ai a previous answer\n\n> — answered for owner',
    }).reason).toBe('signed_owner_message');

    const multiline = mode({ ownerSendSignature: '-- line one\n-- line two' });
    expect(gate({
      mode: multiline,
      sender: { openId: 'ou_owner', senderType: 'user' },
      text: 'answer> -- line one> -- line two',
    }).reason).toBe('signed_owner_message');
    expect(gate({
      mode: multiline,
      sender: { openId: 'ou_owner', senderType: 'user' },
      text: 'answer\n> -- line one\n> -- line two',
    }).reason).toBe('signed_owner_message');
    expect(gate({
      mode: multiline,
      sender: { openId: 'ou_owner', senderType: 'user' },
      text: 'real request after signature\n> -- line one',
    }).reason).not.toBe('signed_owner_message');
  });

  it('uses the fixed default signature for self echoes without inheriting steward text', () => {
    expect(mode()).toMatchObject({ replyMode: 'quote', ownerSendSignature: '本条消息由AI回答' });
    expect(gate({
      sender: { isSelf: true, senderType: 'user' },
      text: '/ai answer\n\n本条消息由AI回答',
    }).reason).toBe('signed_owner_message');
    expect(gate({
      sender: { isSelf: true, senderType: 'user' },
      text: '/ai answer\n\n— steward',
      stewardSignature: '— steward',
    }).reason).not.toBe('signed_owner_message');
    expect(gate({
      mode: mode({ ownerSendSignature: '' }),
      sender: { isSelf: true, senderType: 'user' },
      text: '/ai answer\n\n本条消息由AI回答',
    }).reason).not.toBe('signed_owner_message');
  });

  it('applies chat scopes and keyword filtering before admission', () => {
    expect(gate({ mode: mode({ chatScope: 'allowlist', chats: ['oc_other'] }) }).reason).toBe('chat_not_allowed');
    expect(gate({ mode: mode({ chatScope: 'allowlist', chats: ['oc_group'] }) }).reason).toBe('ok');
    expect(gate({ mode: mode({ chatScope: 'blocklist', excludedChats: ['oc_group'] }) }).reason).toBe('chat_blocked');
    expect(gate({
      chatId: '70001', chatIds: ['70001', 'oc_group'],
      mode: mode({ chatScope: 'allowlist', chats: ['oc_group'] }),
    }).reason).toBe('ok');
    expect(gate({
      chatId: '70001', chatIds: ['70001', 'oc_group'],
      mode: mode({ chatScope: 'blocklist', excludedChats: ['oc_group'] }),
    }).reason).toBe('chat_blocked');
    expect(gate({ mode: mode({ keywords: ['urgent'] }), keywordText: 'not relevant' }).reason).toBe('keyword_miss');
    expect(gate({ mode: mode({ keywords: ['urgent'] }), keywordText: 'URGENT: answer' }).reason).toBe('ok');
  });

  it('enables DM with prefix by default and applies its independent opt-out/duty controls', () => {
    expect(gate({ chatType: 'p2p', targetMentioned: false, text: 'hello' }).reason).toBe('prefix_required');
    expect(gate({ chatType: 'p2p', targetMentioned: false })).toMatchObject({ ok: true, promptText: 'please answer' });
    expect(gate({
      chatType: 'p2p', targetMentioned: false, mode: mode({ dmRequirePrefix: false }), text: 'hello',
    })).toMatchObject({ ok: true, promptText: 'hello' });
    expect(gate({
      chatType: 'p2p', targetMentioned: false, mode: mode({ enableDm: false }),
    }).reason).toBe('scene_disabled');
    expect(gate({
      chatType: 'p2p', targetMentioned: false, text: 'hello',
      mode: mode({ dutyMode: { enabled: true, allowDmWithoutPrefix: true } }),
    }).reason).toBe('ok');
  });

  it('injects the bounded custom prompt only into admitted personal turns', () => {
    expect(gate({ mode: mode({ customPrompt: 'Answer briefly.' }) }))
      .toMatchObject({ ok: true, customPrompt: 'Answer briefly.' });
    expect(gate({ text: 'plain chat' })).not.toHaveProperty('customPrompt');
  });
});

describe('personal substitute gate with an explicit empty prefix list', () => {
  it('admits an @mentioned group message with explicitPrefix=false and keeps the full text', () => {
    const result = gate({
      mode: mode({ triggerPrefixes: [], groupRequirePrefix: true }),
      text: 'please answer',
      targetMentioned: true,
    });
    expect(result).toMatchObject({
      ok: true, reason: 'ok', promptText: 'please answer', explicitPrefix: false, dutyActive: false,
    });
    // Without a configured prefix the leading token is not stripped.
    const leadingToken = gate({
      mode: mode({ triggerPrefixes: [] }),
      text: '/ai please answer',
      targetMentioned: true,
    });
    expect(leadingToken.promptText).toBe('/ai please answer');
  });

  it('still requires the group @mention when prefixes are disabled', () => {
    expect(gate({
      mode: mode({ triggerPrefixes: [], requireMention: true }),
      targetMentioned: false,
      text: 'please answer',
    }).reason).toBe('mention_required');
  });

  it('admits a direct DM even when dmRequirePrefix stays enabled in storage', () => {
    const result = gate({
      chatType: 'p2p',
      mode: mode({ triggerPrefixes: [], dmRequirePrefix: true }),
      text: 'hello',
      targetMentioned: false,
    });
    expect(result).toMatchObject({ ok: true, reason: 'ok', promptText: 'hello', explicitPrefix: false });
  });

  it('keeps owner-presence pause strict because no prefix can count as explicit', () => {
    const result = gate({
      mode: mode({ triggerPrefixes: [], ownerPresencePauseMinutes: 10, groupRequirePrefix: true }),
      text: 'please answer',
      targetMentioned: true,
      ownerSpokeAt: NOW - 60_000,
    });
    expect(result).toMatchObject({ ok: false, reason: 'owner_presence_pause', explicitPrefix: false });
  });

  it('does not treat the configured prefix switches as active without prefixes', () => {
    expect(gate({
      mode: mode({ triggerPrefixes: [], groupRequirePrefix: true }),
      text: 'please answer',
      targetMentioned: true,
    })).toMatchObject({ ok: true });
    expect(gate({
      chatType: 'p2p',
      mode: mode({ triggerPrefixes: [], dmRequirePrefix: true }),
      text: 'hello',
    })).toMatchObject({ ok: true });
  });

  it('still requires prefixes for legacy configs that omit triggerPrefixes', () => {
    expect(gate({
      mode: mode({ triggerPrefixes: undefined, groupRequirePrefix: true }),
      text: 'please answer',
      targetMentioned: true,
    }).reason).toBe('prefix_required');
    expect(matchPersonalSubstitutePrefix('please answer', [])).toBeUndefined();
    expect(matchPersonalSubstitutePrefix('/ai please answer', [])).toBeUndefined();
  });

  it('keeps the explicit empty list distinct from a missing field in wire projection', () => {
    expect(effectivePersonalSubstituteTriggerPrefixes(undefined)).toEqual(['/ai', '!ai']);
    expect(effectivePersonalSubstituteTriggerPrefixes({})).toEqual(['/ai', '!ai']);
    expect(effectivePersonalSubstituteTriggerPrefixes({ triggerPrefixes: [] })).toEqual([]);
    expect(effectivePersonalSubstituteTriggerPrefixes({ triggerPrefixes: ['/x'] })).toEqual(['/x']);
  });

  it('only flags the unprefixed mentionless candidate when mention and prefix requirements are both off', () => {
    expect(isUnprefixedMentionlessCandidate({
      requireMention: false, enableGroup: true, triggerPrefixes: [],
    })).toBe(true);
    expect(isUnprefixedMentionlessCandidate({
      requireMention: true, enableGroup: true, triggerPrefixes: [],
    })).toBe(false);
    expect(isUnprefixedMentionlessCandidate({
      requireMention: false, enableGroup: false, triggerPrefixes: [],
    })).toBe(false);
    // A missing field keeps legacy defaults, so ordinary messages are not candidates.
    expect(isUnprefixedMentionlessCandidate({
      requireMention: false, enableGroup: true, triggerPrefixes: undefined,
    })).toBe(false);
    expect(isUnprefixedMentionlessCandidate({
      requireMention: false, enableGroup: true, triggerPrefixes: ['/ai'],
    })).toBe(false);
  });
});
