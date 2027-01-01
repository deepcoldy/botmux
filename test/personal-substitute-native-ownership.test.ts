import { describe, expect, it } from 'vitest';
import {
  nativeGroupManagedChatIds,
  nativeSubstituteIngressGapChatIds,
} from '../src/core/personal-substitute-native-ownership.js';

const APP = 'cli_ownership';
const nativeTurn = (source: Record<string, unknown>) => ({
  replyTargets: { om_turn: { substituteOwnerPolicy: { personal: true, personalBridge: { source } } } },
});
const stored = (chatId: string, status: 'active' | 'closed', patch: Record<string, unknown> = {}) => ({
  sessionId: `session_${chatId}`, larkAppId: APP, chatType: 'group', chatId, status, ...patch,
}) as any;
const live = (chatId: string, patch: Record<string, unknown> = {}) => ({
  larkAppId: APP, chatType: 'group', chatId, session: { sessionId: `session_${chatId}` }, ...patch,
}) as any;
const managed = (liveRows: any[], storedRows: any[]) =>
  [...nativeGroupManagedChatIds(APP, liveRows, storedRows)].sort();
const ingressGap = (rows: any[]) => [...nativeSubstituteIngressGapChatIds(APP, rows)].sort();

describe('groups kept out of native polling', () => {
  it('releases a group whose ordinary sessions are all closed', () => {
    expect(managed([], [stored('oc_past', 'closed'), stored('oc_past', 'closed')])).toEqual([]);
  });

  it('keeps a group that still has ordinary work, whatever else was closed there', () => {
    expect(managed([], [
      stored('oc_mixed', 'closed'), stored('oc_mixed', 'active'),
      stored('oc_native_past', 'closed', { nativeGroupSubstitute: true }), stored('oc_native_past', 'active'),
    ])).toEqual(['oc_mixed', 'oc_native_past']);
    // A live session counts even before or after its stored row says so.
    expect(managed([live('oc_live')], [stored('oc_live', 'closed')])).toEqual(['oc_live']);
  });

  it('lets a native session excuse only itself, in any order', () => {
    const native = stored('oc_both', 'active', { sessionId: 'session_native', nativeGroupSubstitute: true });
    const ordinary = stored('oc_both', 'active');
    const liveNative = live('oc_both', { session: { sessionId: 'session_native', nativeGroupSubstitute: true } });
    expect(managed([], [native, ordinary])).toEqual(['oc_both']);
    expect(managed([], [ordinary, native])).toEqual(['oc_both']);
    expect(managed([liveNative], [ordinary])).toEqual(['oc_both']);
  });

  it('never counts native sessions, private chats or other Bots', () => {
    expect(managed(
      [live('oc_native_live', { session: { sessionId: 'session_oc_native_live', nativeGroupSubstitute: true } }), live('oc_dm', { chatType: 'p2p' })],
      [
        stored('oc_native_live', 'active'),
        stored('oc_native', 'active', { nativeGroupSubstitute: true }),
        stored('oc_native_turn', 'active', nativeTurn({ nativeGroup: true })),
        stored('oc_dm', 'active', { chatType: 'p2p' }),
        stored('oc_other_bot', 'active', { larkAppId: 'cli_other' }),
      ],
    )).toEqual([]);
  });
});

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
