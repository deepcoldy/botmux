import { describe, expect, it } from 'vitest';
import {
  composeEffectiveSubstituteMode,
  evaluatePersonalSubstituteGate,
  isPersonalSubstituteDutyActive,
  isPersonalSubstituteOwnerIdentityMatchesAnyTarget,
  isSignedPersonalSubstituteMessage,
  isUnprefixedMentionlessCandidate,
  matchOwnerBang,
  matchPersonalSubstitutePrefix,
  matchUnifiedOwnerGroupQuestion,
  personalSubstituteOwnerIdentityConflict,
  personalSubstituteOwnerIdentityMatchesAnyTarget,
  personalSubstituteOwnerTargetMatch,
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

function dmMode(patch: Partial<PersonalSubstituteGlobalConfig> = {}): EffectivePersonalSubstituteMode {
  return mode({ transport: 'platform', inboundTransport: 'plugin', enableDm: true, ...patch });
}

function dmGate(patch: Partial<PersonalSubstituteGateInput> = {}) {
  const chatId = patch.chatId ?? 'oc_dm';
  const sender = { openId: 'ou_sender', senderType: 'user', isSelf: false, ...patch.sender };
  return gate({
    targetMentioned: false,
    ...patch,
    mode: patch.mode ?? dmMode(),
    chatType: 'p2p',
    chatId,
    sender,
    bridge: patch.bridge ?? {
      external: false,
      chatMode: 'direct',
      p2pPeer: { chatId, peerOpenId: sender.openId, isExternal: false, isOwnerSelfChat: false },
    },
  });
}

describe('personal substitute owner identity aliases', () => {
  const targets = [
    { openId: 'ou_owner' },
    { openId: 'ou_owner', userId: 'owner-user' },
  ];

  it('recognizes owner bang and unified group prefix with same-open_id alias records', () => {
    const bangMode = mode({
      transport: 'platform',
      ownerBangChats: ['all-internal'],
      targets,
    });
    expect(matchOwnerBang(bangMode, 'oc_group', {
      senderType: 'user', openId: 'ou_owner',
    }, '!hello')).toMatchObject({ prefix: '!', text: 'hello' });

    const unifiedMode = mode({
      transport: 'platform',
      inboundTransport: 'plugin',
      chatScope: 'all',
      triggerPrefixes: ['/bot'],
      targets,
    });
    expect(matchUnifiedOwnerGroupQuestion(unifiedMode, 'oc_group', {
      senderType: 'user', openId: 'ou_owner',
    }, '/bot hello')).toBeTruthy();
  });
});

describe('personal substitute target identity revalidation', () => {
  const aliasTarget = [{ openId: 'ou_owner', userId: 'u_owner' }];

  it('requires a current stable identifier and never matches by display name', () => {
    const targets = [{ openId: 'ou_new', name: 'Owner' }, { unionId: 'on_union' }];
    expect(personalSubstituteTargetIsCurrent({ openId: 'ou_new', name: 'Old label' }, targets)).toBe(true);
    expect(personalSubstituteTargetIsCurrent({ openId: 'ou_old', name: 'Owner' }, targets)).toBe(false);
    expect(personalSubstituteTargetIsCurrent({ name: 'Owner' }, targets)).toBe(false);
    expect(personalSubstituteTargetIsCurrent({ unionId: 'on_union' }, targets)).toBe(true);
  });
  it('applies ignored sender IDs to an alias-only owner identity', () => {
    const ignoredMode = mode({ targets: aliasTarget, ignoredSenderOpenIds: ['ou_owner'] });
    expect(evaluatePersonalSubstituteGate({
      mode: ignoredMode,
      chatType: 'group',
      chatId: 'oc_group',
      sender: { senderType: 'user', userId: 'u_owner' },
      text: '/bot hello',
      targetMentioned: true,
      bridge: { nativeGroup: true, external: false, chatMode: 'group' },
    })).toMatchObject({ ok: false, reason: 'sender_ignored' });
  });

  it('recognizes owner send signatures for an alias-only identity', () => {
    const signedMode = mode({ targets: aliasTarget, ownerSendSignature: 'AI signature' });
    expect(isSignedPersonalSubstituteMessage(
      signedMode,
      { senderType: 'user', userId: 'u_owner' },
      'answer\n\nAI signature',
    )).toBe(true);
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

  it('pins disclosure to none for the global personal policy instead of inheriting legacy prefix', () => {
    const legacyWithPrefix = { ...legacy, disclosure: 'prefix' as const };
    const selected = composeEffectiveSubstituteMode(
      'cli_target', legacyWithPrefix, personal({ ownerSendSignature: '' }),
    ) as EffectivePersonalSubstituteMode;
    expect(selected.disclosure).toBe('none');
    expect(selected.ownerSendSignature).toBe('');

    // A non-empty signature is passed through unchanged as well.
    const signed = composeEffectiveSubstituteMode(
      'cli_target', legacyWithPrefix, personal({ ownerSendSignature: '— AI' }),
    ) as EffectivePersonalSubstituteMode;
    expect(signed.disclosure).toBe('none');
    expect(signed.ownerSendSignature).toBe('— AI');
  });

  it('leaves the legacy per-bot disclosure untouched while the global block is off', () => {
    for (const disclosure of ['prefix', 'none'] as const) {
      const legacyWithDisclosure = { ...legacy, disclosure };
      expect(composeEffectiveSubstituteMode('cli_a', legacyWithDisclosure, undefined))
        .toBe(legacyWithDisclosure);
      expect(composeEffectiveSubstituteMode(
        'cli_a', legacyWithDisclosure, { enabled: false, targetBotAppId: 'cli_target' },
      )).toBe(legacyWithDisclosure);
    }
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

  it('excludes the current native-group message from its own presence window on revalidation', () => {
    const pausedMode = mode({
      ownerPresencePauseMinutes: 30,
      explicitPrefixBypassesPresencePause: false,
    });
    const bridge = {
      nativeGroup: true as const,
      external: false,
      chatMode: 'group' as const,
      selfPresence: { at: NOW, previous: undefined },
    };
    expect(gate({
      mode: pausedMode,
      sender: { openId: 'ou_owner', senderType: 'user' },
      ownerSpokeAt: NOW,
      bridge,
    })).toMatchObject({ ok: true });

    const olderPresence = { ...bridge, selfPresence: { at: NOW, previous: NOW - 60_000 } };
    expect(gate({
      mode: pausedMode,
      sender: { openId: 'ou_owner', senderType: 'user' },
      ownerSpokeAt: NOW,
      bridge: olderPresence,
    }).reason).toBe('owner_presence_pause');
  });

  it('requires a target mention for native group owner prefixes', () => {
    const result = gate({
      mode: mode({ requireMention: true, groupRequirePrefix: true, triggerPrefixes: ['/bot'] }),
      sender: { openId: 'ou_owner', senderType: 'user' },
      text: '/bot hello',
      targetMentioned: false,
      bridge: {
        nativeGroup: true,
        external: false,
        chatMode: 'group',
      },
    });
    expect(result).toMatchObject({ ok: false, reason: 'mention_required', explicitPrefix: true });
  });

  it('accepts a native-group userId alias in all-internal group scope', () => {
    const result = gate({
      mode: mode({
        targets: [
          { openId: 'ou_owner' },
          { openId: 'ou_owner', userId: 'u_owner' },
        ],
        transport: 'platform',
        inboundTransport: 'auto',
        chatScope: 'all',
        triggerPrefixes: ['/bot'],
      }),
      sender: { userId: 'u_owner', senderType: 'user' },
      text: '/bot hello',
      targetMentioned: true,
      bridge: {
        nativeGroup: true,
        external: false,
        chatMode: 'group',
      },
    });
    expect(result).toMatchObject({ ok: true });
  });

  it('recognizes a consistent userId alias when mutual-target suppression is enabled', () => {
    const result = gate({
      mode: mode({
        targets: [
          { openId: 'ou_owner' },
          { openId: 'ou_owner', userId: 'owner-user' },
        ],
        ignoreMentionsBetweenTargets: true,
        transport: 'platform',
        inboundTransport: 'auto',
        triggerPrefixes: ['/bot'],
      }),
      sender: { userId: 'owner-user', senderType: 'user' },
      text: '/bot hello',
      targetMentioned: true,
      bridge: {
        nativeGroup: true,
        external: false,
        chatMode: 'group',
      },
    });
    expect(result).toMatchObject({ ok: false, reason: 'sender_ignored' });
  });

  it('does not make target conflict detection depend on target order', () => {
    const identity = { openId: 'ou_owner', userId: 'wrong-user' };
    expect(personalSubstituteOwnerIdentityConflict([
      { openId: 'ou_owner', userId: 'owner-user' },
      { openId: 'ou_other' },
    ], identity)).toBe(true);
    expect(personalSubstituteOwnerIdentityConflict([
      { openId: 'ou_other' },
      { openId: 'ou_owner', userId: 'owner-user' },
    ], identity)).toBe(true);
    expect(personalSubstituteOwnerIdentityConflict([
      { openId: 'ou_owner', userId: 'owner-user' },
      { openId: 'ou_owner' },
    ], identity)).toBe(true);
  });

  it('does not let a clean alias mask a conflicting union/user id', () => {
    const targets = [
      { openId: 'ou_owner', unionId: 'on_owner' },
      { openId: 'ou_owner', userId: 'owner-user' },
    ];
    const sender = { unionId: 'on_owner', userId: 'wrong-user', senderType: 'user' };
    expect(personalSubstituteOwnerIdentityConflict(targets, sender)).toBe(true);
    expect(personalSubstituteOwnerTargetMatch(targets, sender)).toBeUndefined();
    expect(personalSubstituteOwnerIdentityMatchesAnyTarget(targets, sender)).toBe(false);

    const result = gate({
      mode: mode({
        transport: 'platform',
        inboundTransport: 'auto',
        chatScope: 'all',
        triggerPrefixes: ['/bot'],
        targets,
      }),
      sender: { ...sender, senderType: 'user' },
      text: '/bot hello',
      targetMentioned: true,
      bridge: { nativeGroup: true, external: false, chatMode: 'group' },
    });
    expect(result).toMatchObject({ ok: false, reason: 'sender_ignored' });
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

  it('recognizes dynamic signature templates in blockquote post echoes', () => {
    expect(gate({
      mode: mode({ ownerSendSignature: '🤖 {{model}}' }),
      sender: { openId: 'ou_owner', senderType: 'user' },
      text: '/ai previous answer\n> 🤖 GPT-6 Astra',
    }).reason).toBe('signed_owner_message');
    expect(gate({
      mode: mode({ ownerSendSignature: '🤖 {{model}}\nby {{duration}}' }),
      sender: { openId: 'ou_owner', senderType: 'user' },
      text: '/ai previous answer\n> 🤖 GPT-6 Astra\n> by 12s',
    }).reason).toBe('signed_owner_message');
    expect(gate({
      mode: mode({ ownerSendSignature: '🤖 {{model}}' }),
      sender: { openId: 'ou_owner', senderType: 'user' },
      text: '/ai real request\n> 🤖 GPT-6 Astra!',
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

  it('enables authenticated human DMs only with an explicit non-empty prefix and applies the opt-out', () => {
    expect(dmGate({ text: 'hello' }).reason).toBe('prefix_required');
    expect(dmGate()).toMatchObject({ ok: true, promptText: 'please answer' });
    expect(dmGate({ mode: dmMode({ dmRequirePrefix: false }), text: 'hello' }).reason).toBe('prefix_required');
    expect(dmGate({ mode: dmMode({ enableDm: false }) }).reason).toBe('scene_disabled');
    expect(dmGate({
      text: 'hello', mode: dmMode({ dutyMode: { enabled: true, allowDmWithoutPrefix: true } }),
    }).reason).toBe('prefix_required');
  });

  it('admits every authenticated internal human DM while keeping peer evidence and unified lists mandatory', () => {
    for (const openId of ['ou_sender', 'ou_colleague']) {
      expect(dmGate({ sender: { openId, senderType: 'user', isSelf: false } }))
        .toMatchObject({ ok: true, promptText: 'please answer' });
    }
    expect(gate({
      mode: dmMode(), chatType: 'p2p', targetMentioned: false,
      sender: { openId: 'ou_sender', senderType: 'user', isSelf: false },
    }).reason).toBe('chat_not_allowed');

    const allowlist = dmMode({ chatScope: 'allowlist', chats: ['oc_allowed'] });
    expect(dmGate({ mode: allowlist, chatId: 'oc_allowed' }).reason).toBe('ok');
    expect(dmGate({ mode: allowlist, chatId: 'oc_other' }).reason).toBe('chat_not_allowed');
    expect(dmGate({
      mode: dmMode({ chatScope: 'allowlist', chats: ['oc_dm'], excludedChats: ['oc_dm'] }),
    }).reason).toBe('chat_blocked');
  });

  it('injects the bounded custom prompt only into admitted personal turns', () => {
    expect(gate({ mode: mode({ customPrompt: 'Answer briefly.' }) }))
      .toMatchObject({ ok: true, customPrompt: 'Answer briefly.' });
    expect(gate({ text: 'plain chat' })).not.toHaveProperty('customPrompt');
  });
});

it('treats leading bangs as ordinary text without owner-command gate bypasses', () => {
  const current = mode({
    transport: 'platform', enableDm: false, groupRequirePrefix: false, requireMention: false,
    ownerPresencePauseMinutes: 5, explicitPrefixBypassesPresencePause: false,
  });
  const input = {
    mode: current, sender: { openId: 'ou_owner', senderType: 'user' },
    targetMentioned: false, text: '！介绍自己', ownerSpokeAt: NOW,
  };
  expect(gate(input).reason).toBe('owner_presence_pause');
  expect(gate({ ...input, ownerSpokeAt: undefined }))
    .toMatchObject({ ok: true, promptText: '！介绍自己', explicitPrefix: false });
  expect(gate({ ...input, text: '! hello', ownerSpokeAt: undefined }))
    .toMatchObject({ ok: true, promptText: '! hello', explicitPrefix: false });
  expect(gate({ ...input, manualPaused: true }).reason).toBe('manual_pause');
  expect(gate({ ...input, mode: mode({ requireMention: true }) }).reason).toBe('mention_required');
});

describe('daily personal auto-reply window (Beijing time)', () => {
  const activeHours = { enabled: true, start: '21:00', end: '10:00' };
  const at = (utc: string) => Date.parse('2026-12-20T' + utc + 'Z');

  it.each(['group', 'p2p'] as const)('handles overnight and daytime boundaries for %s', chatType => {
    const check = (utc: string, hours = activeHours) => (chatType === 'p2p'
      ? dmGate({ now: at(utc), mode: dmMode({ activeHours: hours }) })
      : gate({ chatType, now: at(utc), mode: mode({ activeHours: hours }) })).ok;
    expect(check('12:59:59')).toBe(false);
    expect(check('13:00:00')).toBe(true);
    expect(check('16:00:00')).toBe(true);
    expect(check('01:59:59')).toBe(true);
    expect(check('02:00:00')).toBe(false);
    const day = { ...activeHours, start: '09:30', end: '17:15' };
    expect(check('01:29:59', day)).toBe(false);
    expect(check('01:30:00', day)).toBe(true);
    expect(check('09:15:00', day)).toBe(false);
    expect(check('11:00:00', { ...activeHours, enabled: false })).toBe(true);
  });

  it('adds Beijing weekends without bypassing mention, pause, or scene rules', () => {
    const hours = { enabled: true, start: '12:00', end: '14:00', weekendAllDay: true };
    const current = mode({ activeHours: hours, enableDm: false });
    const check = (utc: string) => gate({ now: Date.parse(utc), mode: current }).ok;
    expect(check('2026-12-25T15:59:59Z')).toBe(false);
    expect(check('2026-12-25T16:00:00Z')).toBe(true);
    expect(check('2026-12-27T15:59:59Z')).toBe(true);
    expect(check('2026-12-27T16:00:00Z')).toBe(false);
    expect(check('2026-12-28T04:00:00Z')).toBe(true);
    const sat = { now: Date.parse('2026-12-26T07:00:00Z'), mode: current };
    expect(gate(sat).ok).toBe(true);
    expect(gate({ ...sat, targetMentioned: false }).reason).toBe('mention_required');
    expect(gate({ ...sat, manualPaused: true }).ok).toBe(false);
    expect(gate({ ...sat, chatType: 'p2p' }).ok).toBe(false);
    expect(gate({ ...sat, mode: mode({ activeHours: { ...hours, weekendAllDay: false } }) }).ok).toBe(false);
  });

  it('unions daytime and overnight windows without opening gaps', () => {
    const current = mode({ activeHours: { enabled: true, start: '12:00', end: '14:00',
      additional: [{ start: '18:00', end: '19:00' }, { start: '22:00', end: '10:30' }] } });
    const allows = (utc: string) => gate({ chatType: 'group', now: at(utc), mode: current }).ok;
    for (const utc of ['04:00:00', '10:00:00', '14:00:00', '02:29:59']) expect(allows(utc)).toBe(true);
    for (const utc of ['06:00:00', '11:00:00', '13:59:59', '02:30:00']) expect(allows(utc)).toBe(false);
  });

  it('exempts only configured groups from the window and keeps all other gates', () => {
    const policy = { activeHours, alwaysOnChats: ['oc_group'], ownerPresencePauseMinutes: 5,
      groupRequirePrefix: false, explicitPrefixBypassesPresencePause: false };
    const current = mode(policy);
    const day = { mode: current, now: at('02:00:00'), text: 'please answer' };
    expect(gate(day).ok).toBe(true);
    expect(gate({ ...day, chatId: 'oc_other' }).reason).toBe('outside_active_hours');
    expect(gate({ ...day, chatId: 'oc_other', now: at('13:00:00') }).ok).toBe(true);
    expect(dmGate({ ...day, mode: dmMode(policy) }).reason).toBe('outside_active_hours');
    expect(gate({ ...day, targetMentioned: false }).reason).toBe('mention_required');
    expect(gate({ ...day, ownerSpokeAt: day.now - 1 }).ok).toBe(false);
    expect(gate({ ...day, mode: mode({ ...policy, excludedChats: ['oc_group'] }) }).reason).toBe('chat_blocked');
    expect(gate({ ...day, mode: mode({ ...policy, chatScope: 'allowlist', chats: ['oc_other'] }) }).reason).toBe('chat_not_allowed');
    expect(gate({ ...day, mode: mode({ ...policy, alwaysOnChats: [] }) }).ok).toBe(false);
  });

  it('keeps ordinary owner text subject to active windows and every automatic-access gate', () => {
    const current = mode({
      activeHours, transport: 'platform', enableDm: false,
      chatScope: 'allowlist', chats: ['oc_group'], trustedSenderOpenIds: ['ou_sender'],
      dutyMode: { enabled: true, allowMentionWithoutPrefix: true },
    });
    expect(gate({ mode: current }).reason).toBe('outside_active_hours');
    expect(gate({ mode: current, sender: { openId: 'ou_owner', senderType: 'user' },
      targetMentioned: false, text: '！总结' }).reason).toBe('outside_active_hours');
    const night = { mode: current, now: at('14:00:00') };
    expect(gate({ ...night, manualPaused: true }).reason).toBe('manual_pause');
    expect(gate({ ...night, chatId: 'oc_other' }).reason).toBe('chat_not_allowed');
    expect(gate({ ...night, targetMentioned: false }).reason).toBe('mention_required');
    expect(gate({ ...night, chatType: 'p2p', mode: mode({ activeHours, enableDm: false }) }).reason).toBe('scene_disabled');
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

  it('still requires an explicit prefix for an authenticated human DM when the configured list is empty', () => {
    const result = dmGate({
      mode: dmMode({ triggerPrefixes: [], dmRequirePrefix: true }),
      text: 'hello',
    });
    expect(result).toMatchObject({ ok: false, reason: 'prefix_required', explicitPrefix: false });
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
    expect(dmGate({
      mode: dmMode({ triggerPrefixes: [], dmRequirePrefix: true }),
      text: 'hello',
    })).toMatchObject({ ok: false, reason: 'prefix_required' });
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

  it('applies independent group/DM prefixes and falls back to the shared legacy list per scene', () => {
    const split = dmMode({
      triggerPrefixes: ['/shared'],
      groupTriggerPrefixes: ['/group'],
      dmTriggerPrefixes: [],
      dmRequirePrefix: true,
    });
    expect(gate({ mode: split, text: '/group hello' })).toMatchObject({ ok: true, promptText: 'hello' });
    expect(gate({ mode: split, text: '/shared hello' }).reason).toBe('prefix_required');
    expect(dmGate({ mode: split, text: 'hello' }))
      .toMatchObject({ ok: false, reason: 'prefix_required', explicitPrefix: false });

    const groupOnly = dmMode({ triggerPrefixes: ['/shared'], groupTriggerPrefixes: [] });
    expect(dmGate({ mode: groupOnly, text: '/shared hello' }))
      .toMatchObject({ ok: true, promptText: 'hello' });
    expect(isUnprefixedMentionlessCandidate({
      requireMention: false, enableGroup: true,
      triggerPrefixes: ['/shared'], groupTriggerPrefixes: [],
    })).toBe(true);
  });
});

it('allows all-internal owner commands outside scheduled hours without widening normal replies', () => {
  const config: PersonalSubstituteGlobalConfig = personal({
    transport: 'platform', readOnlyTools: true, ownerBangChats: ['all-internal'],
    allowExternal: false, enableDm: false, requireMention: true,
    activeHours: { enabled: true, start: '18:00', end: '19:00' },
  });
  const input = {
    mode: mode(config), chatId: 'oc_new', sender: { senderType: 'user', openId: 'ou_owner' },
    text: '!再看下', targetMentioned: false,
  };
  const paused = mode({ ...config, ownerPresencePauseMinutes: 10, explicitPrefixBypassesPresencePause: false,
    groupTriggerPrefixes: ['!'] });
  expect(gate({ ...input, mode: paused, ownerSpokeAt: NOW - 60000 }).reason).toBe('owner_presence_pause');
  expect(gate({ ...input, mode: paused, text: '! ! 再看下' })).toMatchObject({ ok: true, promptText: '再看下' });
  for (const prefix of ['!', '！', '!!', '！！', '! !']) {
    expect(gate({ ...input, text: prefix + '再看下' })).toMatchObject({ ok: true, promptText: '再看下' });
  }
  expect(gate({ ...input, sender: { senderType: 'user', openId: 'ou_other' }, targetMentioned: true }).reason)
    .toBe('outside_active_hours');
  expect(gate({ ...input, now: Date.parse('2026-12-30T10:57:00Z'), sender: { senderType: 'user', openId: 'ou_other' } }).ok).toBe(false);
  expect(gate({ ...input, manualPaused: true }).ok).toBe(false);
  expect(gate({ ...input, chatType: 'p2p' }).ok).toBe(false);
  expect(personalSubstituteTrustAdmission(config, { external: true }, { ownerSender: true }).allow).toBe(false);
  for (const patch of [{ inboundTransport: 'plugin' as const }, { allowExternal: true }, { excludedChats: ['oc_new'] },
    { ownerBangChats: [] }, { readOnlyTools: false }, { chatScope: 'allowlist' as const, chats: ['oc_other'] }]) {
    expect(gate({ ...input, mode: mode({ ...config, ...patch }) }).ok).toBe(false);
  }
});
