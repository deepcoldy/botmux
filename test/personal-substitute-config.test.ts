import { describe, expect, it } from 'vitest';
import { inboundPolicy } from '../src/core/personal-substitute-inbound-source.js';
import {
  DEFAULT_NATIVE_P2P_DONE_REACTION_EMOJI,
  DEFAULT_NATIVE_P2P_REACTION_EMOJI,
  normalizePersonalSubstituteConfig,
  personalSubstituteInboundTransport,
  personalSubstituteNativeP2pActive,
  personalSubstituteNativeP2pOwnerTransport,
  personalSubstituteUniqueOwnerTarget,
  personalSubstituteOwnerDmStreamingCardEnabled,
  parsePersonalSubstitutePrefixText,
  PERSONAL_SUBSTITUTE_PROMPT_MAX,
  resolvePersonalSubstituteReactionConfig,
} from '../src/core/personal-substitute-config.js';

describe('personalSubstitute config', () => {
  it('silently ignores every removed key even when its residual value is malformed', () => {
    const activeHours = { enabled: true, start: '21:00', end: '10:00' };
    const raw = {
      enabled: false,
      enableGroup: false,
      enableDm: true,
      allowExternal: false,
      trustedSenderOpenIds: ['ou_trusted'],
      ignoredSenderOpenIds: ['ou_ignored'],
      ignoreMentionsBetweenTargets: true,
      triggerPrefixes: ['/ask'],
      activeHours,
      dutyMode: 'bad',
      ownerPresencePauseMinutes: 'bad',
      explicitPrefixBypassesPresencePause: 'bad',
      pauseCommand: { bad: true },
      resumeCommand: [null],
      keywords: 'bad',
      progressReminderSec: -1,
      chatScope: 'bad',
      chats: 'bad',
      excludedChats: [null],
      alwaysOnChats: 42,
      dmScope: { invalid: true },
      ownerCommandChats: 'not-a-list',
      ownerCommandEnabled: 'yes',
      ownerCommandPrefixes: [null, 'not-a-bang'],
      topicGroups: 'always',
      topicActiveSessionTrigger: 1,
      futureKey: { retainedBy: 'the raw writer only' },
    };
    for (const options of [{}, { strict: true }]) {
      expect(normalizePersonalSubstituteConfig(raw, options)).toEqual({
        enabled: false,
        enableGroup: false,
        enableDm: true,
        allowExternal: false,
        trustedSenderOpenIds: ['ou_trusted'],
        ignoredSenderOpenIds: ['ou_ignored'],
        ignoreMentionsBetweenTargets: true,
        triggerPrefixes: ['/ask'],
        activeHours,
      });
    }
  });

  it('defaults owner-DM streaming cards on and preserves explicit and legacy opt-outs', () => {
    expect(personalSubstituteOwnerDmStreamingCardEnabled(undefined)).toBe(true);
    expect(personalSubstituteOwnerDmStreamingCardEnabled({})).toBe(true);
    expect(personalSubstituteOwnerDmStreamingCardEnabled({ ownerDmStreamingCard: true })).toBe(true);
    expect(personalSubstituteOwnerDmStreamingCardEnabled({ ownerDmStreamingCard: false })).toBe(false);
    expect(personalSubstituteOwnerDmStreamingCardEnabled({ disableControlCard: true })).toBe(false);
    expect(personalSubstituteOwnerDmStreamingCardEnabled({ ownerDmStreamingCard: true, disableControlCard: true })).toBe(false);
    expect(normalizePersonalSubstituteConfig({ enabled: false, ownerDmStreamingCard: false }, { strict: true }))
      .toEqual({ enabled: false, ownerDmStreamingCard: false });
    expect(() => normalizePersonalSubstituteConfig({ enabled: false, ownerDmStreamingCard: 'yes' }, { strict: true }))
      .toThrow('invalid_personalSubstitute_ownerDmStreamingCard');
  });

  it('projects all internal groups and enables or disables human DMs without legacy chat lists', () => {
    const base = { triggerPrefixes: [] };
    expect(inboundPolicy({ ...base, enableDm: true })).toEqual({
      version: 1,
      groupScope: 'all_internal',
      dmScope: 'all_internal_human',
      excludeChatIds: [],
      triggerPrefixes: [],
      groupRequirePrefix: true,
      dmRequirePrefix: false,
      allowChatIds: [],
    });
    expect(inboundPolicy({ ...base, enableDm: false })).toEqual({
      version: 1,
      groupScope: 'all_internal',
      dmScope: 'disabled',
      excludeChatIds: [],
      triggerPrefixes: [],
      groupRequirePrefix: true,
      dmRequirePrefix: false,
      allowChatIds: [],
    });
  });

  it('keeps the inbound override absent for legacy transports and rejects unknown values', () => {
    for (const transport of [undefined, 'plugin', 'platform'] as const) {
      const raw = { enabled: false, ...(transport ? { transport } : {}) };
      expect(normalizePersonalSubstituteConfig(raw)).toEqual(raw);
      expect(personalSubstituteInboundTransport(raw)).toBe(transport ?? 'plugin');
      for (const inboundTransport of ['auto', 'platform', 'plugin']) {
        const config = normalizePersonalSubstituteConfig({ ...raw, inboundTransport }, { strict: true });
        expect(personalSubstituteInboundTransport(config)).toBe(inboundTransport);
      }
    }
    for (const inboundTransport of [null, true, 'AUTO', '', 'unknown']) {
      expect(() => normalizePersonalSubstituteConfig({ enabled: false, inboundTransport }, { strict: true }))
        .toThrow('invalid_personalSubstitute_inboundTransport');
    }
  });

  it('defaults a missing block to disabled and preserves explicit safe values', () => {
    expect(normalizePersonalSubstituteConfig(undefined)).toBeUndefined();
    expect(normalizePersonalSubstituteConfig({ enabled: false })).toEqual({ enabled: false });
    expect(normalizePersonalSubstituteConfig({
      enabled: true,
      targetBotAppId: 'cli_target',
      targets: [{ openId: 'ou_owner', name: 'Owner' }],
      triggerPrefixes: ['/assist', '!assist'],
      customPrompt: 'First line\nSecond line\twith detail',
    }, { strict: true })).toMatchObject({
      enabled: true,
      targetBotAppId: 'cli_target',
      targets: [{ openId: 'ou_owner', name: 'Owner' }],
      triggerPrefixes: ['/assist', '!assist'],
      customPrompt: 'First line\nSecond line\twith detail',
    });
  });

  it('rejects an enabled global policy without its unique target Bot on every read', () => {
    for (const options of [{}, { strict: true }]) {
      expect(() => normalizePersonalSubstituteConfig({ enabled: true }, options))
        .toThrow('personalSubstitute_target_required');
    }
  });

  it('distinguishes an omitted signature from an explicitly cleared one', () => {
    expect(normalizePersonalSubstituteConfig({ enabled: false }, { strict: true }))
      .not.toHaveProperty('ownerSendSignature');
    expect(normalizePersonalSubstituteConfig({ enabled: false, ownerSendSignature: '' }, { strict: true }))
      .toEqual({ enabled: false, ownerSendSignature: '' });
    expect(normalizePersonalSubstituteConfig({ enabled: false, ownerSendSignature: ' 本条消息由AI回答\r\n' }, { strict: true }))
      .toEqual({ enabled: false, ownerSendSignature: '本条消息由AI回答' });
  });

  it('rejects built-in command collisions instead of shadowing them', () => {
    for (const triggerPrefixes of [['/stop'], ['/resume'], ['/substitute']]) {
      expect(() => normalizePersonalSubstituteConfig({
        enabled: true, targetBotAppId: 'cli_target', triggerPrefixes,
      }, { strict: true })).toThrow('personalSubstitute_trigger_conflict');
    }
  });

  it('accepts dashboard comma/whitespace prefix syntax without fuzzy command matches', () => {
    expect(parsePersonalSubstitutePrefixText('/ai, !ai，/Assist  /ai')).toEqual(['/ai', '!ai', '/assist']);
  });

  it('persists an explicit empty prefix list in strict mode even when prefix switches stay on', () => {
    for (const switches of [
      { groupRequirePrefix: true, dmRequirePrefix: true },
      { groupRequirePrefix: false, dmRequirePrefix: false },
      {},
    ]) {
      const normalized = normalizePersonalSubstituteConfig({
        enabled: true,
        targetBotAppId: 'cli_target',
        triggerPrefixes: [],
        ...switches,
      }, { strict: true });
      expect(normalized?.triggerPrefixes).toEqual([]);
    }
    // An omitted field is not projected: runtime falls back to the defaults.
    const omitted = normalizePersonalSubstituteConfig({
      enabled: true,
      targetBotAppId: 'cli_target',
    }, { strict: true });
    expect(omitted?.triggerPrefixes).toBeUndefined();
  });

  it('does not reject external bridge groups when DMs are disabled', () => {
    // Bridge groups now always require a prefix. With DMs disabled there is no
    // unprefixed plugin subscription left for allowExternal to widen.
    expect(normalizePersonalSubstituteConfig({
      enabled: false,
      transport: 'platform',
      inboundTransport: 'plugin',
      enableGroup: true,
      enableDm: false,
      allowExternal: true,
      groupTriggerPrefixes: [],
      groupRequirePrefix: false,
    }, { strict: true })).toMatchObject({
      enableGroup: true,
      enableDm: false,
      allowExternal: true,
      groupTriggerPrefixes: [],
      groupRequirePrefix: false,
    });
  });

  it('bounds custom prompts and rejects hidden controls while allowing multiline text', () => {
    const base = { enabled: false, customPrompt: 'safe\nprompt' };
    expect(normalizePersonalSubstituteConfig(base, { strict: true })?.customPrompt).toBe('safe\nprompt');
    expect(normalizePersonalSubstituteConfig({
      enabled: false, customPrompt: 'first\r\nsecond\rthird',
    }, { strict: true })?.customPrompt).toBe('first\nsecond\nthird');
    expect(() => normalizePersonalSubstituteConfig({
      enabled: false, customPrompt: 'bad\u0000prompt',
    }, { strict: true })).toThrow('invalid_personalSubstitute_customPrompt');
    expect(() => normalizePersonalSubstituteConfig({
      enabled: false, customPrompt: 'x'.repeat(PERSONAL_SUBSTITUTE_PROMPT_MAX + 1),
    }, { strict: true })).toThrow('invalid_personalSubstitute_customPrompt');
  });

  it('keeps the legacy plugin default and validates the explicit transport fail-closed', () => {
    expect(normalizePersonalSubstituteConfig({ enabled: false }, { strict: true }))
      .toEqual({ enabled: false });
    expect(normalizePersonalSubstituteConfig({ enabled: false, transport: 'platform' }, { strict: true }))
      .toEqual({ enabled: false, transport: 'platform' });
    expect(normalizePersonalSubstituteConfig({ enabled: false, transport: 'plugin' }, { strict: true }))
      .toEqual({ enabled: false, transport: 'plugin' });
    for (const transport of [null, '', 'auto', 'both', 1]) {
      expect(() => normalizePersonalSubstituteConfig({ enabled: false, transport }))
        .toThrow('invalid_personalSubstitute_transport');
    }
  });

  it('activates native platform DMs from enableDm while preserving the plugin opt-in', () => {
    for (const nativeP2pEnabled of [undefined, false, true]) {
      expect(personalSubstituteNativeP2pActive({
        enabled: true, transport: 'platform', enableDm: true, nativeP2pEnabled,
      })).toBe(true);
      expect(personalSubstituteNativeP2pActive({
        enabled: true, transport: 'platform', enableDm: false, nativeP2pEnabled,
      })).toBe(false);
    }
    expect(personalSubstituteNativeP2pActive({ enabled: true, transport: 'plugin', enableDm: true })).toBe(false);
    expect(personalSubstituteNativeP2pActive({
      enabled: true, transport: 'plugin', enableDm: true, nativeP2pEnabled: false,
    })).toBe(false);
    expect(personalSubstituteNativeP2pActive({
      enabled: true, transport: 'plugin', enableDm: true, nativeP2pEnabled: true,
    })).toBe(true);
    expect(personalSubstituteNativeP2pActive({
      enabled: false, transport: 'platform', enableDm: true,
    })).toBe(false);
    expect(personalSubstituteNativeP2pOwnerTransport({ transport: 'platform' })).toBe('platform');
    expect(personalSubstituteNativeP2pOwnerTransport({ transport: 'plugin' })).toBe('private-bot');
    expect(personalSubstituteNativeP2pOwnerTransport(undefined)).toBe('private-bot');
  });

  it('canonicalizes alias records only when every owner identity agrees', () => {
    const openId = 'ou_owner';
    expect(personalSubstituteUniqueOwnerTarget([
      { openId, unionId: 'on_owner' },
      { openId, userId: 'owner-user' },
    ])).toMatchObject({
      openId, unionId: 'on_owner', userId: 'owner-user',
    });
    expect(personalSubstituteUniqueOwnerTarget([
      { openId, userId: 'owner-user' },
      { openId, unionId: 'on_owner' },
    ])).toMatchObject({
      openId, unionId: 'on_owner', userId: 'owner-user',
    });

    expect(personalSubstituteUniqueOwnerTarget([
      { openId, unionId: 'on_owner' },
      { openId, appId: 'cli_other' },
    ])).toBeUndefined();
    expect(personalSubstituteUniqueOwnerTarget([
      { openId, userId: 'owner-user' },
      { openId, userId: 'other-user' },
    ])).toBeUndefined();
    expect(personalSubstituteUniqueOwnerTarget([
      { openId: 'ou_first' },
      { openId: 'ou_second' },
    ])).toBeUndefined();
    expect(personalSubstituteUniqueOwnerTarget([
      { openId: 'ou_' + 'a'.repeat(121) },
    ])).toBeUndefined();
    expect(personalSubstituteUniqueOwnerTarget([
      { openId: 'ou_' + 'a'.repeat(117) },
    ])).toMatchObject({ openId: 'ou_' + 'a'.repeat(117) });
  });

  it('normalizes independent native P2P rules without enabling them by default', () => {
    expect(normalizePersonalSubstituteConfig({ enabled: false }, { strict: true }))
      .not.toHaveProperty('nativeP2pEnabled');
    expect(normalizePersonalSubstituteConfig({
      enabled: true,
      targetBotAppId: 'cli_target',
      groupTriggerPrefixes: ['/Assist-Group', '/assist-group'],
      dmTriggerPrefixes: [],
      nativeP2pEnabled: true,
      nativeP2pReactionReceipts: false,
      nativeP2pReactionEmoji: 'THUMBSUP',
    }, { strict: true })).toMatchObject({
      groupTriggerPrefixes: ['/assist-group'],
      dmTriggerPrefixes: [],
      nativeP2pEnabled: true,
      nativeP2pReactionReceipts: false,
      nativeP2pReactionEmoji: 'THUMBSUP',
    });
    for (const patch of [
      { nativeP2pEnabled: 'yes' },
      { nativeP2pReactionReceipts: 1 },
      { nativeP2pReactionEmoji: 'bad emoji' },
      { groupTriggerPrefixes: ['/stop'] },
      { dmTriggerPrefixes: ['/resume'] },
    ]) {
      expect(() => normalizePersonalSubstituteConfig({
        enabled: false, targetBotAppId: 'cli_target', ...patch,
      }, { strict: true })).toThrow();
    }
  });

  it('refuses a malformed authority block instead of treating it as absent', () => {
    expect(() => normalizePersonalSubstituteConfig({ enabled: true, targetBotAppId: 'cli_target', allowExternal: 'yes' }))
      .toThrow('invalid_personalSubstitute_allowExternal');
    for (const value of [null, 'enabled', []]) {
      expect(() => normalizePersonalSubstituteConfig(value)).toThrow('invalid_personalSubstitute');
    }
  });

  it('defaults done reaction to DONE, disables on explicit empty string, and validates emoji codes', () => {
    expect(resolvePersonalSubstituteReactionConfig(undefined)).toEqual({
      enabled: true,
      processingEmoji: DEFAULT_NATIVE_P2P_REACTION_EMOJI,
      doneEmoji: DEFAULT_NATIVE_P2P_DONE_REACTION_EMOJI,
    });
    expect(resolvePersonalSubstituteReactionConfig({ nativeP2pDoneReactionEmoji: '' })).toEqual({
      enabled: true,
      processingEmoji: 'Get',
      doneEmoji: null,
    });
    expect(resolvePersonalSubstituteReactionConfig({
      nativeP2pReactionReceipts: false,
      nativeP2pReactionEmoji: 'OnIt',
      nativeP2pDoneReactionEmoji: 'THUMBSUP',
    })).toEqual({
      enabled: false,
      processingEmoji: 'OnIt',
      doneEmoji: 'THUMBSUP',
    });

    expect(normalizePersonalSubstituteConfig({
      enabled: false,
      nativeP2pDoneReactionEmoji: '',
    }, { strict: true })).toEqual({
      enabled: false,
      nativeP2pDoneReactionEmoji: '',
    });
    expect(normalizePersonalSubstituteConfig({
      enabled: false,
      nativeP2pDoneReactionEmoji: ' THUMBSUP ',
    }, { strict: true })).toEqual({
      enabled: false,
      nativeP2pDoneReactionEmoji: 'THUMBSUP',
    });
    expect(normalizePersonalSubstituteConfig({
      enabled: false,
    }, { strict: true })).not.toHaveProperty('nativeP2pDoneReactionEmoji');

    for (const bad of ['bad emoji', 'a-b', '🔥', 'x'.repeat(129), 123, null, true]) {
      expect(() => normalizePersonalSubstituteConfig({
        enabled: false,
        nativeP2pDoneReactionEmoji: bad,
      }, { strict: true })).toThrow('invalid_personalSubstitute_nativeP2pDoneReactionEmoji');
    }
  });
});

it('accepts daily windows and rejects malformed schedules instead of opening all day', () => {
  const activeHours = { enabled: true, start: '21:00', end: '10:00' };
  const multiple = { ...activeHours, weekendAllDay: true, additional: [{ start: '12:00', end: '14:00' }] };
  for (const options of [{}, { strict: true }]) {
    expect(normalizePersonalSubstituteConfig({ activeHours }, options)?.activeHours).toEqual(activeHours);
    expect(normalizePersonalSubstituteConfig({ activeHours: multiple }, options)?.activeHours).toEqual(multiple);
    for (const bad of [{ ...activeHours, weekendAllDay: 'false' }, { ...activeHours, additional: [null] }, { ...activeHours, additional: [{ start: '24:00', end: '10:00' }] }, null, true, {}, { ...activeHours, enabled: 'true' },
      ...['', '24:00', '9:00', '00:60', '10:00'].map(start => ({ ...activeHours, start }))]) {
      expect(() => normalizePersonalSubstituteConfig({ activeHours: bad }, options)).toThrow('invalid_personalSubstitute_activeHours');
    }
  }
});
