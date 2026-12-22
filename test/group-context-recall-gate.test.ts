import { describe, expect, it } from 'vitest';
import { shouldReconcileRecallForApp } from '../src/services/group-context-recall-gate.js';

const enabled = () => true;

describe('shouldReconcileRecallForApp', () => {
  it('reconciles for the app that enabled a group sessionlessly even with zero sessions', () => {
    // The /context-sharing command creates no model session, so enablement is
    // recorded per acting app; that app must still backfill recall after restart.
    expect(shouldReconcileRecallForApp({
      appId: 'cli_app',
      enabledChatIds: ['oc_team'],
      attributedChatIds: ['oc_team'],
      sessions: [],
      isChatEnabled: enabled,
    })).toBe(true);
  });

  it('does not reconcile an unrelated app that only shares the registry', () => {
    // A deployment-wide enabled chat must not cause an app that is neither a
    // member nor the enabler to write its own platform event subscription.
    expect(shouldReconcileRecallForApp({
      appId: 'cli_other',
      enabledChatIds: ['oc_team'],
      attributedChatIds: [],
      sessions: [],
      isChatEnabled: enabled,
    })).toBe(false);
  });

  it('normalizes legacy own-store rows missing larkAppId to the current app', () => {
    // A row in this app-bound own store may predate the larkAppId field; the
    // strict field equality used to exclude it.
    expect(shouldReconcileRecallForApp({
      appId: 'cli_app',
      enabledChatIds: [],
      attributedChatIds: [],
      sessions: [{ chatId: 'oc_legacy', chatType: 'group' }],
      isChatEnabled: chatId => chatId === 'oc_legacy',
    })).toBe(true);
  });

  it('matches a current-app session with an explicit appId and enabled chat', () => {
    expect(shouldReconcileRecallForApp({
      appId: 'cli_app',
      enabledChatIds: [],
      attributedChatIds: [],
      sessions: [{ larkAppId: 'cli_app', chatId: 'oc_a', chatType: 'group' }],
      isChatEnabled: () => true,
    })).toBe(true);
  });

  it('excludes a row that explicitly belongs to a different app', () => {
    expect(shouldReconcileRecallForApp({
      appId: 'cli_app',
      enabledChatIds: [],
      attributedChatIds: [],
      sessions: [{ larkAppId: 'cli_other', chatId: 'oc_a', chatType: 'group' }],
      isChatEnabled: () => true,
    })).toBe(false);
  });

  it('excludes p2p sessions and disabled chats', () => {
    expect(shouldReconcileRecallForApp({
      appId: 'cli_app',
      enabledChatIds: [],
      attributedChatIds: [],
      sessions: [{ larkAppId: 'cli_app', chatId: 'oc_dm', chatType: 'p2p' }],
      isChatEnabled: () => true,
    })).toBe(false);
    expect(shouldReconcileRecallForApp({
      appId: 'cli_app',
      enabledChatIds: [],
      attributedChatIds: [],
      sessions: [{ larkAppId: 'cli_app', chatId: 'oc_a', chatType: 'group' }],
      isChatEnabled: () => false,
    })).toBe(false);
  });

  it('stays false for a default-off deployment with no enabled chat and no sessions', () => {
    expect(shouldReconcileRecallForApp({
      appId: 'cli_app',
      enabledChatIds: [],
      attributedChatIds: [],
      sessions: [],
      isChatEnabled: enabled,
    })).toBe(false);
  });
});
