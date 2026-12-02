import { describe, expect, it } from 'vitest';
import { workflowGateApproval } from '../src/workflows/v3/human-gate-policy.js';

const bot = { larkAppId: 'cli_policy', workflowAutoApproveHumanGates: true };
const baseBinding = { larkAppId: 'cli_policy', chatId: 'oc_policy', ownerOpenId: 'ou_owner' };
const baseOrigin = { kind: 'chat' as const, turnId: 'om_direct', ownerOpenId: 'ou_owner', larkAppId: 'cli_policy', chatId: 'oc_policy' };

function chatApproval(originSession: string | undefined, bindingSession: string | undefined) {
  return workflowGateApproval(
    bot,
    { ...baseOrigin, ...(originSession !== undefined ? { sessionId: originSession } : {}) },
    { ...baseBinding, ...(bindingSession !== undefined ? { sessionId: bindingSession } : {}) },
  );
}

describe('workflow gate origin session binding', () => {
  it.each([
    ['both absent (native IM)', undefined, undefined, true],
    ['both present and equal', 'sess-1', 'sess-1', true],
    ['origin only', 'sess-1', undefined, false],
    ['binding only', undefined, 'sess-1', false],
    ['different sessions', 'sess-1', 'sess-2', false],
    ['blank is not absence', ' ', ' ', false],
  ])('%s', (_label, originSession, bindingSession, allowed) => {
    expect(chatApproval(originSession, bindingSession) !== undefined).toBe(allowed);
  });

  it('scheduled origins still require a non-empty matching session', () => {
    const scheduled = {
      kind: 'scheduled' as const, taskId: 'aabbccdd',
      turnId: 'schedule:aabbccdd:12345678-1234-1234-1234-123456789abc',
      ownerOpenId: 'ou_owner', larkAppId: 'cli_policy', chatId: 'oc_policy',
    };
    expect(workflowGateApproval(bot, scheduled, baseBinding)).toBeUndefined();
    expect(workflowGateApproval(bot, { ...scheduled, sessionId: 'sess-1' }, { ...baseBinding, sessionId: 'sess-1' }))
      .toMatchObject({ kind: 'scheduled', sessionId: 'sess-1' });
  });
});
