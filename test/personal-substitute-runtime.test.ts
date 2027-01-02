import { describe, expect, it } from 'vitest';
import {
  composeEffectiveSubstituteMode,
  evaluatePersonalSubstituteGate,
  isPersonalSubstituteOwnerIdentityMatchesAnyTarget,
  isSignedPersonalSubstituteMessage,
  isUnprefixedMentionlessCandidate,
  matchOwnerBang,
  matchOwnerGroupQuestion,
  matchPersonalSubstitutePrefix,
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
  excludedChats: ['oc_legacy_excluded'],
  keywords: ['legacy-keyword'],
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

  it('recognizes the owner bang and prefixed group question with same-open_id alias records', () => {
    const bangMode = mode({
      transport: 'platform',
      ownerBangChats: ['all-internal'],
      targets,
    });
    expect(matchOwnerBang(bangMode, 'oc_group', {
      senderType: 'user', openId: 'ou_owner',
    }, '!hello')).toMatchObject({ prefix: '!', text: 'hello' });

    const current = mode({ triggerPrefixes: ['/bot'], targets });
    for (const sender of [
      { senderType: 'user', openId: 'ou_owner' },
      { senderType: 'user', userId: 'owner-user' },
    ]) expect(matchOwnerGroupQuestion(current, sender, '/bot hello')).toMatchObject({ text: 'hello' });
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
    expect(selected?.excludedChats).toBeUndefined();
    expect(selected?.keywords).toBeUndefined();

    const other = composeEffectiveSubstituteMode('cli_other', legacy, personal());
    expect(other).toMatchObject({
      enabled: true, replyAsOwner: false, readOnlyTools: false,
      chats: ['oc_legacy'], excludedChats: ['oc_legacy_excluded'], keywords: ['legacy-keyword'],
    });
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

  it('lets trusted senders omit only the prefix, not the mention or sender safety gates', () => {
    const trusted = mode({ trustedSenderOpenIds: ['ou_sender'] });
    expect(gate({ mode: trusted, text: 'please answer' })).toMatchObject({ ok: true, promptText: 'please answer' });
    expect(gate({ mode: trusted, text: 'please answer', targetMentioned: false }).reason).toBe('mention_required');
    expect(gate({ mode: trusted, chatId: 'oc_blocked', text: '/ai answer' }).reason).toBe('ok');
    expect(gate({
      mode: mode({ trustedSenderOpenIds: ['ou_sender'], ignoredSenderOpenIds: ['ou_sender'] }),
      text: 'please answer',
    }).reason).toBe('sender_ignored');
  });

  it('requires an effective prefix in native groups despite relaxed or trusted policies', () => {
    const nativeBridge = { nativeGroup: true, external: false, chatMode: 'group' } as const;
    const relaxed = {
      transport: 'platform', inboundTransport: undefined,
      groupRequirePrefix: false, triggerPrefixes: ['/bot'],
    } as const;
    for (const patch of [
      {},
      { trustedSenderOpenIds: ['ou_sender'] },
      { groupTriggerPrefixes: [] },
    ]) {
      expect(gate({
        mode: mode({ ...relaxed, ...patch }), bridge: nativeBridge, text: 'hello',
      })).toMatchObject({ ok: false, reason: 'prefix_required' });
    }
    expect(gate({ mode: mode(relaxed), bridge: nativeBridge, text: '/bot' }).reason).toBe('prefix_required');
    expect(gate({ mode: mode(relaxed), bridge: nativeBridge, text: '/bot hello' }))
      .toMatchObject({ ok: true, promptText: 'hello', explicitPrefix: true });
    // The same colleague message remains eligible without a prefix only when
    // Bot WS supplies the membership proof by arriving without bridge evidence.
    expect(gate({ mode: mode(relaxed), text: 'hello' }))
      .toMatchObject({ ok: true, promptText: 'hello', explicitPrefix: false });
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

  it('enables authenticated human DMs only with an explicit non-empty prefix and applies the opt-out', () => {
    expect(dmGate({ text: 'hello' }).reason).toBe('prefix_required');
    expect(dmGate()).toMatchObject({ ok: true, promptText: 'please answer' });
    expect(dmGate({ mode: dmMode({ dmRequirePrefix: false }), text: 'hello' }).reason).toBe('prefix_required');
    expect(dmGate({ mode: dmMode({ enableDm: false }) }).reason).toBe('scene_disabled');
  });

  it('admits every authenticated internal human DM while keeping peer evidence mandatory', () => {
    for (const openId of ['ou_sender', 'ou_colleague']) {
      expect(dmGate({ sender: { openId, senderType: 'user', isSelf: false } }))
        .toMatchObject({ ok: true, promptText: 'please answer' });
    }
    expect(gate({
      mode: dmMode(), chatType: 'p2p', targetMentioned: false,
      sender: { openId: 'ou_sender', senderType: 'user', isSelf: false },
    }).reason).toBe('chat_not_allowed');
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
  });
  const input = {
    mode: current, sender: { openId: 'ou_owner', senderType: 'user' },
    targetMentioned: false, text: '！介绍自己',
  };
  expect(gate(input)).toMatchObject({ ok: true, promptText: '！介绍自己', explicitPrefix: false });
  expect(gate({ ...input, text: '! hello' }))
    .toMatchObject({ ok: true, promptText: '! hello', explicitPrefix: false });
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

  it('adds Beijing weekends without bypassing mention or scene rules', () => {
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

  it('keeps ordinary owner text subject to active windows and every automatic-access gate', () => {
    const current = mode({
      activeHours, transport: 'platform', enableDm: false,
      trustedSenderOpenIds: ['ou_sender'],
    });
    expect(gate({ mode: current }).reason).toBe('outside_active_hours');
    expect(gate({ mode: current, sender: { openId: 'ou_owner', senderType: 'user' },
      targetMentioned: false, text: '！总结' }).reason).toBe('outside_active_hours');
    const night = { mode: current, now: at('14:00:00') };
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
      ok: true, reason: 'ok', promptText: 'please answer', explicitPrefix: false,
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
  const withBangPrefix = mode({ ...config, groupTriggerPrefixes: ['!'] });
  expect(gate({ ...input, mode: withBangPrefix, text: '! ! 再看下' })).toMatchObject({ ok: true, promptText: '再看下' });
  for (const prefix of ['!', '！', '!!', '！！', '! !']) {
    expect(gate({ ...input, text: prefix + '再看下' })).toMatchObject({ ok: true, promptText: '再看下' });
  }
  expect(gate({ ...input, sender: { senderType: 'user', openId: 'ou_other' }, targetMentioned: true }).reason)
    .toBe('outside_active_hours');
  expect(gate({ ...input, now: Date.parse('2026-12-30T10:57:00Z'), sender: { senderType: 'user', openId: 'ou_other' } }).ok).toBe(false);
  expect(gate({ ...input, chatType: 'p2p' }).ok).toBe(false);
  expect(personalSubstituteTrustAdmission(config, { external: true }, { ownerSender: true }).allow).toBe(false);
  for (const patch of [{ inboundTransport: 'plugin' as const }, { allowExternal: true },
    { ownerBangChats: [] }, { readOnlyTools: false }]) {
    expect(gate({ ...input, mode: mode({ ...config, ...patch }) }).ok).toBe(false);
  }
});

describe('mentioning the owner in a group, for every reader', () => {
  const group = { external: false } as const;
  const readers = [
    { reader: 'Bot WS', config: { transport: 'platform' } },
    { reader: 'Bot WS beside the legacy plugin', config: { transport: 'plugin' } },
    { reader: 'native polling', config: { transport: 'platform' }, bridge: { ...group, nativeGroup: true } },
    { reader: 'native polling under auto', config: { transport: 'platform', inboundTransport: 'auto' }, bridge: { ...group, nativeGroup: true } },
    { reader: 'the plugin under auto', config: { transport: 'platform', inboundTransport: 'auto' }, bridge: group },
    { reader: 'the plugin', config: { transport: 'platform', inboundTransport: 'plugin' }, bridge: group },
    { reader: 'the plugin that also sends', config: { transport: 'plugin' }, bridge: group },
  ] as const;
  const matrix = readers.flatMap(entry => (['group', 'topic'] as const).flatMap(chatMode =>
    [true, false].map(requireMention => ({ ...entry, chatMode, requireMention }))));
  type Entry = (typeof matrix)[number];
  const owner = { openId: 'ou_owner', senderType: 'user' };
  const colleague = { openId: 'ou_colleague', senderType: 'user' };

  function ask(
    entry: Entry,
    input: Partial<PersonalSubstituteGateInput>,
    patch: Partial<PersonalSubstituteGlobalConfig> = {},
  ) {
    const bridge = 'bridge' in entry
      ? { ...entry.bridge, chatMode: entry.chatMode, leadingMention: input.targetMentioned === true || input.addressesSomebodyElse === true }
      : undefined;
    return gate({
      mode: mode({ ...entry.config, requireMention: entry.requireMention, triggerPrefixes: ['/bot'], ...patch }),
      sender: owner, text: '/bot hello', targetMentioned: false,
      ...input,
      ...(bridge ? { bridge: { ...bridge, ...input.bridge } } : {}),
    });
  }

  it.each(matrix)('answers the owner with or without it: $reader, $chatMode, requireMention=$requireMention', entry => {
    expect(ask(entry, {})).toMatchObject({ ok: true, promptText: 'hello', explicitPrefix: true });
    expect(ask(entry, { targetMentioned: true })).toMatchObject({ ok: true, promptText: 'hello' });
  });

  it.each(matrix)('leaves what the owner says to somebody else alone: $reader, $chatMode, requireMention=$requireMention', entry => {
    for (const targetMentioned of [false, true]) {
      expect(ask(entry, { addressesSomebodyElse: true, targetMentioned })).toMatchObject({ ok: false, reason: 'mention_required' });
    }
  });

  it.each(matrix.filter(entry => entry.requireMention))('never takes the owner\'s unprefixed talk for a question: $reader, $chatMode', entry => {
    const relaxed = { groupRequirePrefix: false, trustedSenderOpenIds: ['ou_owner'] };
    for (const text of ['hello', '/bot', '/bot  ', '/botany hello', 'see /bot hello']) {
      expect(ask(entry, { text }, relaxed).ok).toBe(false);
    }
    expect(ask(entry, {}, { ...relaxed, triggerPrefixes: [] }).ok).toBe(false);
  });

  it.each(matrix.filter(entry => entry.requireMention))('still requires it from everybody else: $reader, $chatMode', entry => {
    expect(ask(entry, { sender: colleague })).toMatchObject({ ok: false, reason: 'mention_required' });
    for (const addressesSomebodyElse of [false, true]) {
      expect(ask(entry, { sender: colleague, targetMentioned: true, addressesSomebodyElse })).toMatchObject({ ok: true, promptText: 'hello' });
    }
  });

  it.each(matrix.filter(entry => entry.requireMention))('exempts only a fully verified owner: $reader, $chatMode', entry => {
    const targets = [{ openId: 'ou_owner', unionId: 'on_owner', userId: 'u_owner' }];
    for (const sender of [
      { openId: 'ou_owner', unionId: 'on_other', senderType: 'user' },
      { openId: 'ou_other', unionId: 'on_owner', senderType: 'user' },
      { openId: 'ou_owner', senderType: 'app' },
      { openId: 'ou_owner' },
      { isSelf: true, senderType: 'user' },
      { openId: 'ou_other', isSelf: true, senderType: 'user' },
    ]) expect(ask(entry, { sender }, { targets }).ok).toBe(false);
    // Two people, or an app among the targets: nobody can be the one owner.
    for (const ambiguous of [[...targets, { openId: 'ou_other' }], [...targets, { appId: 'cli_peer' }]]) {
      expect(ask(entry, {}, { targets: ambiguous }).ok).toBe(false);
    }
  });

  it.each(matrix.filter(entry => entry.requireMention))('keeps every other limit on the owner: $reader, $chatMode', entry => {
    const signature = '本条消息由AI回答';
    expect(ask(entry, { knownOwnerEcho: true }).reason).toBe('signed_owner_message');
    for (const text of [`/bot hello\n${signature}`, `/bot hello\n> ${signature}`]) {
      expect(ask(entry, { text }, { ownerSendSignature: signature }).reason).toBe('signed_owner_message');
    }
    expect(ask(entry, {}, { enableGroup: false }).reason).toBe('scene_disabled');
    expect(ask(entry, {}, { ignoredSenderOpenIds: ['ou_owner'] }).reason).toBe('sender_ignored');
    expect(ask(entry, {}, { ignoreMentionsBetweenTargets: true }).reason).toBe('sender_ignored');
    expect(ask(entry, {}, { activeHours: { enabled: true, start: '01:00', end: '02:00' } }).reason).toBe('outside_active_hours');
    if (!('bridge' in entry)) return;
    expect(ask(entry, { hasAttachments: true }).reason).toBe('chat_not_allowed');
    expect(ask(entry, { bridge: { forwarded: true } as any }).reason).toBe('chat_not_allowed');
  });

  it.each(matrix.filter(entry => !('inboundTransport' in entry.config) && entry.requireMention))(
    'answers a question about the signature itself: $reader, $chatMode', entry => {
      expect(ask(entry, { text: '/bot why does 本条消息由AI回答 show up' })).toMatchObject({ ok: true });
      expect(ask(entry, { text: '/bot who writes 本条消息由AI回答' })).toMatchObject({ ok: true });
      expect(ask(entry, { text: '/bot what is an AI' }, { ownerSendSignature: 'AI' })).toMatchObject({ ok: true });
    });
});
