import { describe, expect, it } from 'vitest';
import {
  DEFAULT_VC_MEETING_LISTENER_CHAT_POLICY,
  applyVcMeetingListenerChatPolicyPatch,
  normalizeVcMeetingListenerChatPolicy,
  resolveVcMeetingListenerChatPolicy,
  resolveVcMeetingListenerChatTargets,
} from '../src/services/vc-meeting-listener-chat-policy.js';

describe('vc-meeting-listener-chat-policy', () => {
  it('defaults to invitees=[bot_owner] and ownerMode=bot_owner (legacy behavior)', () => {
    expect(resolveVcMeetingListenerChatPolicy(undefined)).toEqual(DEFAULT_VC_MEETING_LISTENER_CHAT_POLICY);
    expect(
      resolveVcMeetingListenerChatTargets(DEFAULT_VC_MEETING_LISTENER_CHAT_POLICY, {
        botOwnerOpenId: 'ou_bot_owner',
        inviterOpenId: 'ou_inviter',
        hostOpenId: 'ou_host',
      }),
    ).toEqual({
      userOpenIds: ['ou_bot_owner'],
      transferOwnerTo: 'ou_bot_owner',
      notifyOwnerOpenId: 'ou_bot_owner',
    });
  });

  it('does not fall back to meeting actors for the default bot_owner-only policy', () => {
    expect(
      resolveVcMeetingListenerChatTargets(DEFAULT_VC_MEETING_LISTENER_CHAT_POLICY, {
        inviterOpenId: 'ou_inviter',
        hostOpenId: 'ou_host',
      }),
    ).toEqual({ userOpenIds: [] });
  });

  it('keeps bot ownership rather than selecting an invited actor when bot owner is unavailable', () => {
    const policy = resolveVcMeetingListenerChatPolicy({
      invitees: ['inviter'],
      ownerMode: 'bot_owner',
    });
    expect(
      resolveVcMeetingListenerChatTargets(policy, { inviterOpenId: 'ou_inviter' }),
    ).toEqual({ userOpenIds: ['ou_inviter'] });
  });

  it('falls back only when an explicit non-default invitee role is selected', () => {
    const policy = resolveVcMeetingListenerChatPolicy({
      invitees: ['meeting_host'],
      ownerMode: 'meeting_host',
    });
    expect(
      resolveVcMeetingListenerChatTargets(policy, {
        botOwnerOpenId: 'ou_bot_owner',
        inviterOpenId: 'ou_inviter',
      }),
    ).toEqual({
      userOpenIds: ['ou_inviter'],
      transferOwnerTo: 'ou_inviter',
      notifyOwnerOpenId: 'ou_inviter',
    });
  });

  it('normalizes and deduplicates valid policies and rejects invalid inputs', () => {
    expect(normalizeVcMeetingListenerChatPolicy(undefined)).toBeUndefined();
    expect(normalizeVcMeetingListenerChatPolicy(null)).toBeUndefined();
    expect(normalizeVcMeetingListenerChatPolicy({})).toBeUndefined();
    expect(
      normalizeVcMeetingListenerChatPolicy({
        invitees: ['inviter', 'meeting_host', 'inviter'],
        ownerMode: 'inviter',
      }),
    ).toEqual({
      invitees: ['inviter', 'meeting_host'],
      ownerMode: 'inviter',
    });

    expect(() => normalizeVcMeetingListenerChatPolicy('bad')).toThrow(/must be an object/);
    expect(() => normalizeVcMeetingListenerChatPolicy([])).toThrow(/must be an object/);
    expect(() => normalizeVcMeetingListenerChatPolicy({ invitees: [] })).toThrow(/non-empty array/);
    expect(() => normalizeVcMeetingListenerChatPolicy({ invitees: 'inviter' })).toThrow(/non-empty array/);
    expect(() => normalizeVcMeetingListenerChatPolicy({ invitees: ['everyone'] })).toThrow(/invitees item/);
    expect(() => normalizeVcMeetingListenerChatPolicy({ ownerMode: 'random' })).toThrow(/ownerMode/);
    expect(() => normalizeVcMeetingListenerChatPolicy({ unknownKey: true })).toThrow(/invalid listenerChatPolicy field/);
  });

  it('rejects the unsupported meeting-members role', () => {
    expect(() => normalizeVcMeetingListenerChatPolicy({ invitees: ['meeting_members'] }))
      .toThrow(/invitees item/);
  });

  it('keeps custom patches and removes default or null patches from bots.json', () => {
    const vc: Record<string, unknown> = { listenerChatPolicy: { invitees: ['inviter'] } };

    applyVcMeetingListenerChatPolicyPatch(vc, { ownerMode: 'none' });
    expect(vc.listenerChatPolicy).toEqual({ ownerMode: 'none' });

    applyVcMeetingListenerChatPolicyPatch(vc, { invitees: ['bot_owner'], ownerMode: 'bot_owner' });
    expect(vc).not.toHaveProperty('listenerChatPolicy');

    applyVcMeetingListenerChatPolicyPatch(vc, null);
    expect(vc).not.toHaveProperty('listenerChatPolicy');

    applyVcMeetingListenerChatPolicyPatch(vc, undefined);
    expect(vc).not.toHaveProperty('listenerChatPolicy');
  });

  it('supports ownerMode=none (bot retains ownership, no transfer or @-notify)', () => {
    const policy = resolveVcMeetingListenerChatPolicy({
      invitees: ['inviter'],
      ownerMode: 'none',
    });
    expect(
      resolveVcMeetingListenerChatTargets(policy, {
        botOwnerOpenId: 'ou_bot_owner',
        inviterOpenId: 'ou_inviter',
        hostOpenId: 'ou_host',
      }),
    ).toEqual({
      userOpenIds: ['ou_inviter'],
    });
  });

  it('supports meeting_host with fallback to inviter then bot_owner when hostOpenId is missing', () => {
    const policy = resolveVcMeetingListenerChatPolicy({
      invitees: ['meeting_host'],
      ownerMode: 'meeting_host',
    });
    expect(
      resolveVcMeetingListenerChatTargets(policy, {
        botOwnerOpenId: 'ou_bot_owner',
        inviterOpenId: 'ou_inviter',
        hostOpenId: 'ou_host',
      }),
    ).toEqual({
      userOpenIds: ['ou_host'],
      transferOwnerTo: 'ou_host',
      notifyOwnerOpenId: 'ou_host',
    });

    expect(
      resolveVcMeetingListenerChatTargets(policy, {
        botOwnerOpenId: 'ou_bot_owner',
        inviterOpenId: 'ou_inviter',
      }),
    ).toEqual({
      userOpenIds: ['ou_inviter'],
      transferOwnerTo: 'ou_inviter',
      notifyOwnerOpenId: 'ou_inviter',
    });

    expect(
      resolveVcMeetingListenerChatTargets(policy, {
        botOwnerOpenId: 'ou_bot_owner',
      }),
    ).toEqual({
      userOpenIds: ['ou_bot_owner'],
      transferOwnerTo: 'ou_bot_owner',
      notifyOwnerOpenId: 'ou_bot_owner',
    });
  });

  it('supports composable invitees arrays and ensures transferOwnerTo is always in userOpenIds', () => {
    const bothPolicy = resolveVcMeetingListenerChatPolicy({
      invitees: ['inviter', 'bot_owner'],
      ownerMode: 'inviter',
    });
    expect(
      resolveVcMeetingListenerChatTargets(bothPolicy, {
        botOwnerOpenId: 'ou_bot_owner',
        inviterOpenId: 'ou_inviter',
      }),
    ).toEqual({
      userOpenIds: ['ou_inviter', 'ou_bot_owner'],
      transferOwnerTo: 'ou_inviter',
      notifyOwnerOpenId: 'ou_inviter',
    });

    const mixedPolicy = resolveVcMeetingListenerChatPolicy({
      invitees: ['inviter'],
      ownerMode: 'bot_owner',
    });
    expect(
      resolveVcMeetingListenerChatTargets(mixedPolicy, {
        botOwnerOpenId: 'ou_bot_owner',
        inviterOpenId: 'ou_inviter',
      }),
    ).toEqual({
      userOpenIds: ['ou_inviter', 'ou_bot_owner'],
      transferOwnerTo: 'ou_bot_owner',
      notifyOwnerOpenId: 'ou_bot_owner',
    });
  });
});
