import { describe, expect, it } from 'vitest';
import { shouldReconcileRecallForApp } from '../src/services/group-context-recall-gate.js';

const enabled = () => true;

describe('shouldReconcileRecallForApp', () => {
  it('reconciles when the sessionless settings registry has an enabled chat even with zero sessions', () => {
    // Kimi R2 scenario 1: /context-sharing is sessionless; enabled=true but
    // sessionCount=0 must still backfill recall after restart.
    expect(shouldReconcileRecallForApp({
      appId: 'cli_app',
      enabledChatIds: ['oc_team'],
      sessions: [],
      isChatEnabled: enabled,
    })).toBe(true);
  });

  it('normalizes legacy own-store rows missing larkAppId to the current app', () => {
    // Kimi R2 scenario 2: a row in this app-bound own store predates the
    // larkAppId field; the strict field equality used to exclude it.
    expect(shouldReconcileRecallForApp({
      appId: 'cli_app',
      enabledChatIds: [],
      sessions: [{ chatId: 'oc_legacy', chatType: 'group' }],
      isChatEnabled: chatId => chatId === 'oc_legacy',
    })).toBe(true);
  });

  it('matches a current-app session with an explicit appId and enabled chat', () => {
    expect(shouldReconcileRecallForApp({
      appId: 'cli_app',
      enabledChatIds: [],
      sessions: [{ larkAppId: 'cli_app', chatId: 'oc_a', chatType: 'group' }],
      isChatEnabled: () => true,
    })).toBe(true);
  });

  it('excludes a row that explicitly belongs to a different app', () => {
    expect(shouldReconcileRecallForApp({
      appId: 'cli_app',
      enabledChatIds: [],
      sessions: [{ larkAppId: 'cli_other', chatId: 'oc_a', chatType: 'group' }],
      isChatEnabled: () => true,
    })).toBe(false);
  });

  it('excludes p2p sessions and disabled chats', () => {
    expect(shouldReconcileRecallForApp({
      appId: 'cli_app',
      enabledChatIds: [],
      sessions: [{ larkAppId: 'cli_app', chatId: 'oc_dm', chatType: 'p2p' }],
      isChatEnabled: () => true,
    })).toBe(false);
    expect(shouldReconcileRecallForApp({
      appId: 'cli_app',
      enabledChatIds: [],
      sessions: [{ larkAppId: 'cli_app', chatId: 'oc_a', chatType: 'group' }],
      isChatEnabled: () => false,
    })).toBe(false);
  });

  it('stays false for a default-off deployment with no enabled chat and no sessions', () => {
    expect(shouldReconcileRecallForApp({
      appId: 'cli_app',
      enabledChatIds: [],
      sessions: [],
      isChatEnabled: enabled,
    })).toBe(false);
  });
});
