import { describe, it, expect, beforeEach } from 'vitest';
import { registerBot, __testOnly_resetBotRegistry } from '../src/bot-registry.js';
import { canRunDaemonCommand, canOperate } from '../src/im/lark/event-dispatcher.js';
import { recordTeamBot } from '../src/services/team-bots-store.js';
import { config } from '../src/config.js';

// Locks the identity invariant behind review finding P2-1 on PR #5146:
// a sender_type='user' cross-ref known peer must not inherit bot-union operate
// trust inside the schedule management gate. The outer gate narrows the union
// to undefined for non-stamped senders; the inner operator leg must match.
describe('schedule management identity contract (cross-ref peer)', () => {
  beforeEach(() => __testOnly_resetBotRegistry());

  it('does not grant operate to a user-typed peer whose union is a learned bot', () => {
    const APP = 'cli_identity_contract';
    const PEER_UNION = 'on_crossref_peer_bot';
    recordTeamBot(config.session.dataDir, { unionId: PEER_UNION, name: 'peer' });

    const bot = registerBot({
      larkAppId: APP, larkAppSecret: 's', cliId: 'claude-code',
      allowedUsers: ['ou_owner'],
      allowedChatGroups: ['oc_open'],
      canTalkDaemonCommands: ['/schedule'],
    } as any);
    bot.resolvedAllowedUsers = ['ou_owner'];

    // Outer new-topic/thread admission for a sender_type='user' cross-ref peer:
    // isBotSenderType=false => teamTrustUnionId=undefined, botSender=false.
    const outerTalkOnly = canRunDaemonCommand(
      APP, 'oc_open', 'ou_peer', undefined, '/schedule',
      PEER_UNION, 'group', false, false, undefined,
    );
    expect(outerTalkOnly).toBe(true);

    // The operate leg with the narrowed (bot-locked) union is false.
    expect(canOperate(APP, 'oc_victim', 'ou_peer', undefined)).toBe(false);
    // The raw member union WOULD hit the team-bot trust table — which is exactly
    // why the management adapter must not forward it as the operate union.
    expect(canOperate(APP, 'oc_victim', 'ou_peer', PEER_UNION)).toBe(true);
  });
});
