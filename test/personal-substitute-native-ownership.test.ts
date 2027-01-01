import { describe, expect, it } from 'vitest';
import { nativeSubstituteIngressGapChatIds } from '../src/core/personal-substitute-native-ownership.js';

const APP = 'cli_ownership';
const nativeTurn = (source: Record<string, unknown>) => ({
  replyTargets: { om_turn: { substituteOwnerPolicy: { personal: true, personalBridge: { source } } } },
});
const stored = (chatId: string, status: 'active' | 'closed', patch: Record<string, unknown> = {}) => ({
  larkAppId: APP, chatType: 'group', chatId, status, ...patch,
}) as any;
const ingressGap = (rows: any[]) => [...nativeSubstituteIngressGapChatIds(APP, rows)].sort();

describe('chats left out of the Bot outage backfill', () => {
  it('returns a group to the backfill once its native sessions are closed', () => {
    expect(ingressGap([
      stored('oc_open', 'active', { nativeGroupSubstitute: true }),
      stored('oc_open_turn', 'active', nativeTurn({ nativeGroup: true })),
      stored('oc_done', 'closed', { nativeGroupSubstitute: true }),
      stored('oc_done_turn', 'closed', nativeTurn({ nativeGroup: true })),
      stored('oc_ordinary', 'active'),
    ])).toEqual(['oc_open', 'oc_open_turn']);
  });

  it('keeps leaving out private chats the Bot can never join, even when closed', () => {
    expect(ingressGap([
      stored('oc_dm_bridge', 'closed', { chatType: 'p2p', substitutePersonalBridge: true }),
      stored('oc_dm_turn', 'closed', { chatType: 'p2p', ...nativeTurn({ nativeP2p: true }) }),
      stored('oc_bot_dm', 'active', { chatType: 'p2p' }),
    ])).toEqual(['oc_dm_bridge', 'oc_dm_turn']);
  });
});
