import { describe, expect, it } from 'vitest';
import { beginReplyTargetTurn, inheritTurnReplyRouting } from '../src/core/reply-target.js';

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

  it('does not mark an ordinary turn as personal owner delivery', () => {
    const ds = session();
    beginReplyTargetTurn(ds, 'om_plain', 'om_plain', '2026-12-20T00:00:00.000Z', {});
    expect(ds.session.replyTargets.om_plain.substituteOwnerDelivery).toBeUndefined();
    expect(ds.session.replyTargets.om_plain.substituteOwnerPolicy).toBeUndefined();
  });
});
