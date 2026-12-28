import { describe, expect, it } from 'vitest';
import {
  DEFAULT_VC_MEETING_LISTENER_CHAT_POLICY,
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

  it('invites only meeting members and transfers ownership to inviter without inviting bot owner', () => {
    const policy = resolveVcMeetingListenerChatPolicy({
      invitees: ['meeting_members'],
      ownerMode: 'inviter',
    });
    expect(
      resolveVcMeetingListenerChatTargets(policy, {
        botOwnerOpenId: 'ou_bot_owner',
        inviterOpenId: 'ou_inviter',
        hostOpenId: 'ou_host',
        participantOpenIds: ['ou_p1', 'ou_inviter', 'ou_p2'],
      }),
    ).toEqual({
      userOpenIds: ['ou_inviter', 'ou_host', 'ou_p1', 'ou_p2'],
      transferOwnerTo: 'ou_inviter',
      notifyOwnerOpenId: 'ou_inviter',
    });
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
