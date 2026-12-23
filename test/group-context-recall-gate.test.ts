import { describe, expect, it } from 'vitest';
import { resolveRecallReconcile } from '../src/services/group-context-recall-gate.js';

const noSessions = [];
const enabledAlways = () => true;

function membership(map: Record<string, boolean | undefined>) {
  return async (chatId: string) => map[chatId];
}

describe('resolveRecallReconcile', () => {
  it('reconciles when the app is a member of an enabled chat, even with zero sessions (legacy sessionless)', async () => {
    // An old sessionless enable record has no attribution and no sessions;
    // actual membership is the recovery signal.
    await expect(resolveRecallReconcile({
      appId: 'cli_appA',
      enabledChatIds: ['oc_team_a'],
      sessions: noSessions,
      isChatEnabled: enabledAlways,
      isMember: membership({ oc_team_a: true }),
    })).resolves.toBe(true);
  });

  it('does not reconcile an unrelated app that is not in the enabled chat', async () => {
    // The shared registry has an enabled group, but app B is explicitly not a
    // member and has no local evidence: no per-app subscription write.
    await expect(resolveRecallReconcile({
      appId: 'cli_appB',
      enabledChatIds: ['oc_team_a'],
      sessions: noSessions,
      isChatEnabled: enabledAlways,
      isMember: membership({ oc_team_a: false }),
    })).resolves.toBe(false);
  });

  it('treats an explicit non-membership as authoritative even with a stale session row', async () => {
    await expect(resolveRecallReconcile({
      appId: 'cli_app',
      enabledChatIds: ['oc_a'],
      sessions: [{ larkAppId: 'cli_app', chatId: 'oc_a', chatType: 'group' }],
      isChatEnabled: enabledAlways,
      isMember: membership({ oc_a: false }),
    })).resolves.toBe(false);
  });

  it('falls back to app-bound sessions when membership is inconclusive', async () => {
    await expect(resolveRecallReconcile({
      appId: 'cli_app',
      enabledChatIds: ['oc_a'],
      sessions: [{ larkAppId: 'cli_app', chatId: 'oc_a', chatType: 'group' }],
      isChatEnabled: enabledAlways,
      isMember: membership({ oc_a: undefined }),
    })).resolves.toBe(true);
  });

  it('normalizes legacy session rows missing larkAppId during the fallback', async () => {
    await expect(resolveRecallReconcile({
      appId: 'cli_app',
      enabledChatIds: ['oc_legacy'],
      sessions: [{ chatId: 'oc_legacy', chatType: 'group' }],
      isChatEnabled: chatId => chatId === 'oc_legacy',
      isMember: membership({ oc_legacy: undefined }),
    })).resolves.toBe(true);
  });

  it('excludes explicit other-app rows and p2p/disabled chats in the fallback', async () => {
    const base = {
      appId: 'cli_app',
      enabledChatIds: ['oc_a'],
      isChatEnabled: enabledAlways,
      isMember: membership({ oc_a: undefined }),
    };
    await expect(resolveRecallReconcile({
      ...base,
      sessions: [{ larkAppId: 'cli_other', chatId: 'oc_a', chatType: 'group' }],
    })).resolves.toBe(false);
    await expect(resolveRecallReconcile({
      ...base,
      sessions: [{ larkAppId: 'cli_app', chatId: 'oc_dm', chatType: 'p2p' }],
    })).resolves.toBe(false);
    await expect(resolveRecallReconcile({
      ...base,
      sessions: [{ larkAppId: 'cli_app', chatId: 'oc_a', chatType: 'group' }],
      isChatEnabled: () => false,
    })).resolves.toBe(false);
  });

  it('returns false for a default-off deployment with no enabled chats', async () => {
    await expect(resolveRecallReconcile({
      appId: 'cli_app',
      enabledChatIds: [],
      sessions: noSessions,
      isChatEnabled: enabledAlways,
      isMember: membership({}),
    })).resolves.toBe(false);
  });

  it('falls back when one chat is unknown and another is definitively not a member', async () => {
    await expect(resolveRecallReconcile({
      appId: 'cli_app',
      enabledChatIds: ['oc_known_out', 'oc_unknown'],
      sessions: [{ larkAppId: 'cli_app', chatId: 'oc_unknown', chatType: 'group' }],
      isChatEnabled: enabledAlways,
      isMember: membership({ oc_known_out: false, oc_unknown: undefined }),
    })).resolves.toBe(true);
  });

  it('does not let a stale session in a known-non-member chat leak into an unknown chat decision', async () => {
    // Mixed tri-state: oc_known_out is definitively not a member but has a stale
    // session; oc_unknown has no local evidence. A global session fallback would
    // wrongly reconcile; evidence must be scoped per unknown chat.
    await expect(resolveRecallReconcile({
      appId: 'cli_app',
      enabledChatIds: ['oc_known_out', 'oc_unknown'],
      sessions: [{ larkAppId: 'cli_app', chatId: 'oc_known_out', chatType: 'group' }],
      isChatEnabled: enabledAlways,
      isMember: membership({ oc_known_out: false, oc_unknown: undefined }),
    })).resolves.toBe(false);
  });

  it('cancels a membership decision when the chat is turned off during the query', async () => {
    let enabled = true;
    const isMember = async () => {
      // Simulate an admin `off` landing while the membership query is in flight.
      enabled = false;
      return true;
    };
    await expect(resolveRecallReconcile({
      appId: 'cli_app',
      enabledChatIds: ['oc_a'],
      sessions: [],
      isChatEnabled: () => enabled,
      isMember,
    })).resolves.toBe(false);
  });

  it('keeps the decision when the chat remains enabled after the membership query', async () => {
    let enabled = true;
    await expect(resolveRecallReconcile({
      appId: 'cli_app',
      enabledChatIds: ['oc_a'],
      sessions: [],
      isChatEnabled: () => enabled,
      isMember: async () => { await Promise.resolve(); return true; },
    })).resolves.toBe(true);
  });
});
