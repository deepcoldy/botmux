import { describe, expect, it } from 'vitest';
import { beginReplyTargetTurn, inheritTurnReplyRouting } from '../src/core/reply-target.js';
import { personalFinalFormat, planPersonalReplyForAdmission } from '../src/core/personal-substitute-reply-plan.js';
import type { PersonalSubstituteGlobalConfig } from '../src/core/personal-substitute-config.js';
import type { SubstituteOwnerTurnPolicy } from '../src/types.js';

function session(): any {
  return {
    scope: 'chat',
    chatId: 'oc_chat',
    larkAppId: 'cli_target',
    initConfig: {},
    session: {
      sessionId: 'session_1',
      rootMessageId: 'om_root',
      replyTargets: {},
      turnReplyContexts: {},
    },
  };
}

describe('personal substitute frozen reply policy', () => {
  it('persists owner source + signature on the exact turn and across retry inheritance', () => {
    const ds = session();
    const ownerPolicy = { personal: true, ownerSendSignature: '— frozen' };
    beginReplyTargetTurn(ds, 'om_trigger', 'om_trigger', '2026-12-20T00:00:00.000Z', {
      substitute: true,
      substituteReplyAsOwner: true,
      substituteOwnerPolicy: ownerPolicy,
      sourceMessageId: 'om_trigger',
    });
    expect(ds.session.replyTargets.om_trigger.substituteOwnerPolicy).toEqual(ownerPolicy);

    ownerPolicy.ownerSendSignature = '— caller mutation';
    expect(ds.session.replyTargets.om_trigger.substituteOwnerPolicy.ownerSendSignature).toBe('— frozen');
    inheritTurnReplyRouting(ds, 'om_trigger', 'om_retry');
    expect(ds.session.replyTargets.om_retry.substituteOwnerPolicy).toEqual({ personal: true, ownerSendSignature: '— frozen' });
  });

  it('defaults eligible platform replies to post while preserving explicit legacy/card and admission gates', () => {
    const eligible: SubstituteOwnerTurnPolicy = {
      personal: true, transport: 'platform', personalOwner: { openId: 'ou_owner' },
      personalBridge: { providerChatId: 'oc_chat', source: {
        chatType: 'group', messageId: 'om_source', internal: true, prefixedRequest: true,
        replyTarget: { mode: 'plain', chatId: 'oc_chat' },
      } },
    };
    expect(personalFinalFormat(eligible)).toBe('post');
    expect(personalFinalFormat({ ...eligible, replyFormat: 'legacy' })).toBeUndefined();
    expect(personalFinalFormat({ ...eligible, replyFormat: 'card' })).toBe('card');
    expect(personalFinalFormat({ ...eligible, replyFormat: 'post' })).toBe('post');
    expect(personalFinalFormat({ ...eligible, transport: 'plugin' })).toBeUndefined();
    expect(personalFinalFormat({
      ...eligible,
      personalBridge: { providerChatId: 'oc_chat', source: {
        ...eligible.personalBridge!.source!, prefixedRequest: undefined,
      } },
    })).toBeUndefined();
  });

  it('preserves card formatting for an allowlisted external native group', () => {
    const policy: SubstituteOwnerTurnPolicy = {
      personal: true,
      transport: 'platform',
      replyFormat: 'card',
      personalOwner: { openId: 'ou_owner' },
      personalBridge: { providerChatId: 'oc_ext', source: {
        chatType: 'group',
        messageId: 'om_ext',
        nativeGroup: true,
        external: true,
        externalPrefixedRequest: true,
        replyTarget: { mode: 'plain', chatId: 'oc_ext' },
      } },
    };
    expect(personalFinalFormat(policy)).toBe('card');
  });

  it('does not mark an ordinary turn as personal owner delivery', () => {
    const ds = session();
    beginReplyTargetTurn(ds, 'om_plain', 'om_plain', '2026-12-20T00:00:00.000Z', {});
    expect(ds.session.replyTargets.om_plain.substituteOwnerDelivery).toBeUndefined();
    expect(ds.session.replyTargets.om_plain.substituteOwnerPolicy).toBeUndefined();
  });
});

describe('thread opening scope boundary', () => {
  const config = { transport: 'platform', replyMode: 'thread' } as PersonalSubstituteGlobalConfig;

  it('accepts an ordinary-group thread root-only message as thread-scoped', () => {
    expect(planPersonalReplyForAdmission(config, {
      chatId: 'oc_group', messageId: 'om_group_root', chatType: 'group', chatMode: 'group',
      threadId: 'omt_group',
    })).toMatchObject({ scope: 'thread', anchor: 'om_group_root' });
  });

  it('accepts a topic-group opening as thread-scoped', () => {
    expect(planPersonalReplyForAdmission(config, {
      chatId: 'oc_topic', messageId: 'om_topic_root', chatType: 'group', chatMode: 'topic',
      threadId: 'omt_topic',
    })).toMatchObject({ scope: 'thread', anchor: 'om_topic_root' });
  });

  it('keeps a generic direct P2P threadId root-only message unverified', () => {
    expect(planPersonalReplyForAdmission(config, {
      chatId: 'oc_dm', messageId: 'om_dm_root', chatType: 'p2p', chatMode: 'direct',
      threadId: 'omt_dm',
    })).toBeUndefined();
  });
});
