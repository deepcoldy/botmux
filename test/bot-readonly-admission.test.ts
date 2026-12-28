import { describe, expect, it } from 'vitest';
import {
  botReadOnlySessionLaneMatches,
  botReadOnlySessionRoutingAnchor,
  botReadOnlyTurnDecision,
  freezeBotReadOnlySessionPolicy,
  frozenReadOnlyWorkerInitFields,
} from '../src/core/bot-read-only-admission.js';
import { runtimeSessionAnchorId } from '../src/core/types.js';

const owner = 'ou_owner';
const member = 'ou_member';

describe('Bot readonly owner admission and process lanes', () => {
  it('exempts only the authenticated current strict owner', () => {
    expect(botReadOnlyTurnDecision({ sandbox: 'readonly', strictOwnerOpenId: owner, senderOpenId: owner, senderType: 'user' }))
      .toMatchObject({ readOnly: false, lane: 'unrestricted', ownerOpenId: owner });
    for (const input of [
      { strictOwnerOpenId: owner, senderOpenId: member, senderType: 'user' },
      { strictOwnerOpenId: owner, senderOpenId: owner, senderType: 'app' },
      { strictOwnerOpenId: owner, senderOpenId: owner, senderType: undefined },
      { strictOwnerOpenId: undefined, senderOpenId: owner, senderType: 'user' },
      { strictOwnerOpenId: owner, senderOpenId: undefined, senderType: 'user' },
    ]) {
      expect(botReadOnlyTurnDecision({ sandbox: 'readonly', ...input })).toMatchObject({ readOnly: true, lane: 'read-only' });
      expect(botReadOnlyTurnDecision({ sandbox: 'readonly', ...input })).not.toHaveProperty('ownerOpenId');
    }
    expect(botReadOnlyTurnDecision({ sandbox: 'oncall', strictOwnerOpenId: owner, senderOpenId: member, senderType: 'user' })).toBeUndefined();
  });

  it('never routes owner and non-owner turns into the same session context', () => {
    const ownerTurn = botReadOnlyTurnDecision({ sandbox: 'readonly', strictOwnerOpenId: owner, senderOpenId: owner, senderType: 'user' })!;
    const memberTurn = botReadOnlyTurnDecision({ sandbox: 'readonly', strictOwnerOpenId: owner, senderOpenId: member, senderType: 'user' })!;
    const ownerAnchor = botReadOnlySessionRoutingAnchor('om_topic', ownerTurn.lane);
    const memberAnchor = botReadOnlySessionRoutingAnchor('om_topic', memberTurn.lane);
    expect(ownerAnchor).not.toBe(memberAnchor);
    expect(botReadOnlySessionLaneMatches(ownerTurn.lane, memberTurn.lane)).toBe(false);
    expect(botReadOnlySessionLaneMatches(memberTurn.lane, memberTurn.lane)).toBe(true);
    expect(botReadOnlySessionLaneMatches(undefined, memberTurn.lane)).toBe(false);

    const ownerSession = { readOnlySessionLane: ownerTurn.lane, scope: 'thread' as const, rootMessageId: 'om_topic', chatId: 'oc_chat' };
    const memberSession = { readOnlySessionLane: memberTurn.lane, scope: 'thread' as const, rootMessageId: 'om_topic', chatId: 'oc_chat' };
    expect(runtimeSessionAnchorId({ session: ownerSession, scope: 'thread', chatId: 'oc_chat' })).toBe(ownerAnchor);
    expect(runtimeSessionAnchorId({ session: memberSession, scope: 'thread', chatId: 'oc_chat' })).toBe(memberAnchor);
  });

  it('freezes restricted launch authority and transcript delivery at birth', () => {
    const session: Parameters<typeof freezeBotReadOnlySessionPolicy>[0] = {};
    freezeBotReadOnlySessionPolicy(session, { active: true, readOnly: true, lane: 'read-only' });
    expect(session).toMatchObject({
      readOnlySessionLane: 'read-only',
      substituteReadOnly: { schemaVersion: 1, external: false, trust: 'internal' },
      substituteTranscriptDelivery: true,
    });
    const ownerSession: Parameters<typeof freezeBotReadOnlySessionPolicy>[0] = {};
    freezeBotReadOnlySessionPolicy(ownerSession, { active: true, readOnly: false, lane: 'unrestricted', ownerOpenId: owner });
    expect(ownerSession).toEqual({ readOnlySessionLane: 'unrestricted' });
  });

  it('uses a legacy restricted row’s frozen empty extension grant and detaches worker snapshots', () => {
    const legacy = {
      substituteReadOnly: { schemaVersion: 1 as const, external: false, trust: 'internal' as const },
    };
    const frozen = frozenReadOnlyWorkerInitFields(legacy)!;
    expect(frozen.readOnlyTools).toEqual({
      workspaceCode: true, chatHistory: true, larkRead: true, ghRead: true, extensionsRead: true, webRead: true,
    });
    expect(frozen.readOnlyExtensions).toEqual([]);
    frozen.substituteReadOnly.external = true;
    expect(legacy.substituteReadOnly.external).toBe(false);

    const configured = {
      ...legacy,
      readOnlyTools: { workspaceCode: false, chatHistory: false, larkRead: false, ghRead: false, extensionsRead: false, webRead: false },
      readOnlyExtensions: [{ name: 'reader', executable: '/opt/reader', commands: { lookup: ['lookup'] } }],
    };
    const detached = frozenReadOnlyWorkerInitFields(configured)!;
    detached.readOnlyExtensions[0]!.commands.lookup = ['rewritten'];
    expect(configured.readOnlyExtensions[0]!.commands.lookup).toEqual(['lookup']);
    expect(frozenReadOnlyWorkerInitFields({})).toBeUndefined();
  });
});
