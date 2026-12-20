import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WecomBridge, type WecomBridgePolicy } from '../src/im/wecom/gateway/bridge.js';
import { CoreRejectedError } from '../src/im/wecom/gateway/core-client.js';
import type { WecomInboundMessage } from '../src/im/wecom/protocol/types.js';
import type { TriggerRequest, TriggerResponse } from '../src/services/trigger-types.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'wecom-group-grant-'));
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

function message(messageId: string, userId: string, text = 'hello'): WecomInboundMessage {
  return { messageId, userId, text, chatType: 'group', conversationId: 'room', attachments: [], replyContext: { requestId: messageId } };
}
const grant = message('open', 'owner', '@test-codex /grant');
const revoke = message('close', 'owner', '@test-codex /revoke');
const guest = message('task', 'guest');

function harness(settings: Partial<WecomBridgePolicy> = {}) {
  const policy: WecomBridgePolicy = {
    allowedUsers: ['owner', 'blocked'], blockedUsers: ['blocked'], disableStreamingCard: true, ...settings,
  };
  const reply = vi.fn(async () => {});
  const send = vi.fn(async (_to: string, _text: string) => {});
  const trigger = vi.fn(async ({ source }: TriggerRequest) => ({
    ok: true, target: { kind: 'turn' as const, sessionId: `session-${source.requestId}` }, triggerId: source.requestId,
  }));
  const interrupt = vi.fn(async () => {});
  const result = vi.fn(async (): Promise<TriggerResponse> => ({ ok: true, state: 'running' }));
  const lastActivityAt = Date.now();
  const reload = () => new WecomBridge({
    botId: 'bot', allowedUsers: policy.allowedUsers, policy: () => policy, peerRoot: root,
    stateFile: join(root, 'state.json'), transport: { reply, send },
    core: {
      trigger, interrupt, result,
      reminderState: async (sessionId, triggerId) => ({
        sessionId, triggerId, workerGeneration: 1, active: true, states: ['idle'], fingerprint: sessionId, lastActivityAt,
      }),
    },
  });
  return { bridge: reload(), reload, reply, send, interrupt, trigger, result, dispatched: () => trigger.mock.calls.map(([r]) => r.source.requestId) };
}

describe('WeCom group talk grants', () => {
  it('opens only this group and only for talk, keeping the block list and individual permissions', async () => {
    const { bridge, reload } = harness();
    await bridge.receive(message('ops', 'owner', '/grant operator operate'));
    await bridge.receive({ ...grant, messageId: 'blocked-open', userId: 'blocked' });
    await bridge.receive({ ...grant, messageId: 'ops-open', userId: 'operator' });
    expect(bridge.capability(guest)).toBe('denied');
    await bridge.receive(grant);
    expect(bridge.capability(guest)).toBe('talk');
    expect(bridge.capability({ ...guest, userId: 'blocked' })).toBe('denied');
    expect(bridge.capability({ ...guest, conversationId: 'elsewhere' })).toBe('denied');
    for (const chatType of ['single', 'topic'] as const) {
      await bridge.receive({ ...grant, chatType, messageId: chatType, text: '/grant' });
      expect(bridge.capability({ ...guest, chatType })).toBe('denied');
    }
    await bridge.receive({ ...revoke, messageId: 'ops-close', userId: 'operator' });
    expect(bridge.capability(guest)).toBe('talk');
    await bridge.receive(revoke);
    const restored = reload();
    await restored.receive(grant); // A delayed replay must not undo the later revoke.
    expect(restored.capability(guest)).toBe('denied');
    expect(restored.capability({ ...guest, userId: 'operator' })).toBe('operate');
  });

  it('keeps userid "all" personal and never falls back from a malformed command to group talk', async () => {
    const { bridge, reload } = harness();
    await bridge.receive(message('individual', 'owner', '@test-codex /grant all operate'));
    await bridge.receive(message('forever', 'owner', '@test-codex /grant forever'));
    await bridge.receive(message('invalid', 'owner', '@test-codex /grant guest invalid'));
    await bridge.receive(message('extra', 'owner', '@test-codex /grant guest talk extra'));
    await bridge.receive(message('missing-id', 'owner', '@test-codex /grant-approve'));
    const restored = reload();
    expect(restored.capability({ ...guest, userId: 'all' })).toBe('operate');
    expect(restored.capability(guest)).toBe('denied');
  });

  it('accepts exact all aliases without changing a separate grant to userid "all"', async () => {
    const { bridge } = harness();
    await bridge.receive(message('individual', 'owner', '/grant all operate'));
    await bridge.receive(message('open-all', 'owner', '@test-codex /grant all'));
    expect(bridge.capability(guest)).toBe('talk');
    await bridge.receive(message('close-all', 'owner', '@test-codex /revoke all'));
    expect(bridge.capability(guest)).toBe('denied');
    expect(bridge.capability({ ...guest, userId: 'all' })).toBe('operate');
    await bridge.receive(message('remove-individual', 'owner', '/revoke all operate'));
    expect(bridge.capability({ ...guest, userId: 'all' })).toBe('denied');
  });

  it('keeps group talk open across restarts regardless of personal quota and duration', async () => {
    const { bridge, reload, dispatched, result } = harness({ messageQuotaDefaultLimit: 1, grantDefaultDurationMs: 5000 });
    result.mockResolvedValue({ ok: true, state: 'completed', output: { content: 'done' } });
    await bridge.receive(grant);
    await bridge.receive(guest);
    await bridge.receive(message('more', 'another'));
    await bridge.tick();
    expect(dispatched()).toEqual(['task', 'more']);
    vi.setSystemTime(Date.now() + 90 * 86400000);
    const restored = reload();
    await restored.tick();
    await restored.receive(message('later', 'guest'));
    await restored.tick();
    expect(dispatched()).toEqual(['task', 'more', 'later']);
    await restored.receive(revoke);
    expect(reload().capability(guest)).toBe('denied');
  });

  it('spares a personal talk quota while the group is open and uses it once the group closes', async () => {
    const { bridge, reload, dispatched, result } = harness({ messageQuotaDefaultLimit: 1 });
    result.mockResolvedValue({ ok: true, state: 'completed', output: { content: 'done' } });
    await bridge.receive(message('personal', 'owner', '/grant guest talk'));
    await bridge.receive(grant);
    await bridge.receive(guest);
    await bridge.tick();
    await bridge.receive(message('again', 'guest'));
    await bridge.tick();
    const restored = reload();
    await restored.receive(revoke);
    await restored.receive(message('last', 'guest'));
    await restored.tick();
    await restored.receive(message('over', 'guest'));
    await restored.tick();
    expect(dispatched()).toEqual(['task', 'again', 'last']);
  });

  it('keeps personal operate quota separate from group talk across restarts', async () => {
    const { bridge, reload, dispatched, result } = harness({ messageQuotaDefaultLimit: 1 });
    result.mockResolvedValue({ ok: true, state: 'completed', output: { content: 'done' } });
    await bridge.receive(grant);
    await bridge.receive(message('ops', 'owner', '/grant operator operate'));
    expect(bridge.capability({ ...guest, userId: 'operator' })).toBe('operate');
    await bridge.receive(message('personal', 'operator'));
    await bridge.tick();
    await bridge.receive(message('personal-over', 'operator'));
    await bridge.receive(guest);
    const restored = reload();
    await restored.receive(message('another-task', 'another'));
    await restored.tick();
    expect(dispatched()).toEqual(['personal', 'task', 'another-task']);
  });

  it('does not keep an old task running on group talk after its sender leaves the allow list', async () => {
    const allowedUsers = ['owner', 'former'];
    const { bridge, dispatched } = harness({ allowedUsers });
    await bridge.receive(message('old', 'former'));
    allowedUsers.pop();
    await bridge.receive(grant);
    await bridge.tick();
    expect(dispatched()).toEqual([]);
    await bridge.receive(message('new', 'former'));
    await bridge.tick();
    expect(dispatched()).toEqual(['new']);
  });

  it.each(['blocked', 'demoted'])('rejects a request from someone %s during repository lookup', async change => {
    const { bridge, dispatched } = harness({
      botToBotSameDir: true,
      allowedUsers: change === 'demoted' ? ['owner', 'guest'] : ['owner'],
    });
    await bridge.receive(grant);
    const policy = bridge.policy();
    bridge.localPeerIds = () => ['peer'];
    bridge.peerAccepted = () => true;
    bridge.sendPeer = async () => {
      bridge.options.policy = () => ({ ...policy, allowedUsers: ['owner'], blockedUsers: change === 'blocked' ? ['guest'] : [] });
      return {};
    };
    await bridge.receive(guest);
    // The policy returns to normal before the next tick. The rejected request
    // must never have entered the queue, even if its sender now has access again.
    bridge.options.policy = () => policy;
    bridge.localPeerIds = () => [];
    await bridge.receive(message('last', 'another'));
    await bridge.tick();
    expect(dispatched()).toEqual(['last']);
  });

  it('expires a personal task and refuses the next one at the configured deadline', async () => {
    const { bridge, interrupt, dispatched } = harness({ grantDefaultDurationMs: 5000 });
    await bridge.receive(message('personal', 'owner', '/grant guest talk'));
    await bridge.receive(guest);
    await bridge.tick();
    vi.setSystemTime(Date.now() + 5000);
    await bridge.receive(message('late', 'guest'));
    await bridge.tick();
    expect(interrupt).toHaveBeenCalledWith('session-task', 'task');
    expect(dispatched()).toEqual(['task']);
  });

  it('does not launch a replacement session if the personal grant expired during dispatch', async () => {
    const { bridge, reload, trigger, result, reply, dispatched } = harness({
      grantDefaultDurationMs: 5000, disableStreamingCard: false,
    });
    await bridge.receive(message('personal', 'owner', '/grant guest talk'));
    await bridge.receive(guest);
    result.mockResolvedValueOnce({ ok: true, state: 'completed', output: { content: 'done' } });
    await bridge.tick();
    reply.mockClear();
    await bridge.receive(message('next', 'guest'));
    expect(reply).toHaveBeenCalledTimes(1);
    trigger.mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + 5000);
      throw new CoreRejectedError('gone', 404, 'session_not_found');
    });
    await bridge.tick();
    await reload().tick();
    expect(trigger.mock.calls[1][0].target.sessionId).toBe('session-task');
    expect(dispatched()).toEqual(['task', 'next']);
    expect(reply).toHaveBeenCalledTimes(1);
  });

  it('keeps running tasks alive across repeated group grants', async () => {
    const { bridge, reload, interrupt, dispatched } = harness({ grantDefaultDurationMs: 5000, messageQuotaDefaultLimit: 1 });
    await bridge.receive(grant);
    await bridge.receive(guest);
    await bridge.tick();
    vi.setSystemTime(Date.now() + 3000);
    await bridge.receive({ ...grant, messageId: 'open-other', conversationId: 'other' });
    await bridge.receive({ ...revoke, messageId: 'close-other', conversationId: 'other' });
    await bridge.receive({ ...grant, messageId: 'renew' });
    vi.setSystemTime(Date.now() + 3000);
    const restored = reload();
    await restored.receive(message('more', 'another'));
    await restored.tick();
    expect(dispatched()).toEqual(['task', 'more']);
    expect(interrupt).not.toHaveBeenCalled();
  });

  it('does not revive an expired personal task by opening its group', async () => {
    const { bridge, dispatched } = harness({ grantDefaultDurationMs: 5000 });
    await bridge.receive(message('personal', 'owner', '/grant guest talk'));
    await bridge.receive(guest);
    vi.setSystemTime(Date.now() + 5000);
    await bridge.receive({ ...grant, messageId: 'reopen' });
    await bridge.tick();
    expect(dispatched()).toEqual([]);
    expect(bridge.capability(guest)).toBe('talk');
  });

  it.each(['/grant', '/grant guest talk'])('does not revive queued group work on a later %s', async command => {
    const { bridge, reload, dispatched } = harness();
    await bridge.receive(grant);
    await bridge.receive(guest);
    await bridge.receive(revoke);
    await bridge.receive(message('reopen', 'owner', command));
    const restored = reload();
    await restored.tick();
    expect(dispatched()).toEqual([]);
    await restored.receive(message('fresh', 'guest'));
    await restored.tick();
    expect(dispatched()).toEqual(['fresh']);
  });

  it('does not turn group access into terminal access on an existing card', async () => {
    const { bridge } = harness({ writableTerminalLinkInCard: true });
    await bridge.receive(message('old', 'owner'));
    await bridge.tick();
    await bridge.receive(grant);
    expect(bridge.capability(guest)).toBe('talk');
    const allowed = (userId: string, permission: 'read' | 'write') => bridge.terminalAuthorization({
      identity: { provider: 'wecom', connectionId: 'bot', botId: 'bot', userId },
      sessionId: 'session-old', triggerId: 'old', permission,
    }).allowed;
    expect(allowed('owner', 'write')).toBe(true);
    expect(allowed('guest', 'read')).toBe(false);
    expect(allowed('guest', 'write')).toBe(false);
    await bridge.receive(message('named', 'owner', '/grant guest talk'));
    expect(allowed('guest', 'read')).toBe(true);
  });

  it('cannot use another group to keep receiving reminders for a revoked group', async () => {
    const { bridge, reload, send, result } = harness({
      sessionOwnerReminder: { enabled: true, intervalMinutes: 1, text: 'nudge', states: ['idle'] },
    });
    result.mockResolvedValue({ ok: true, state: 'completed', output: { content: 'done' } });
    await bridge.receive(grant);
    await bridge.receive(guest);
    await bridge.tick();
    vi.setSystemTime(Date.now() + 10_000);
    await bridge.receive(revoke);
    await bridge.receive({ ...grant, messageId: 'open-other', conversationId: 'other' });
    await bridge.receive({ ...guest, messageId: 'other-task', conversationId: 'other' });
    const restored = reload();
    await restored.tick();
    send.mockClear();
    vi.setSystemTime(Date.now() + 50_000);
    await restored.tick();
    expect(send).not.toHaveBeenCalled();
    vi.setSystemTime(Date.now() + 10_000);
    await restored.tick();
    expect(send).toHaveBeenCalledExactlyOnceWith('guest', expect.any(String));
  });

  it('keeps the committed grant without sending a second reply if the acknowledgement fails', async () => {
    const { bridge, reply, reload } = harness();
    const failure = new Error('reply failed');
    reply.mockRejectedValueOnce(failure);
    await expect(bridge.receive(grant)).rejects.toBe(failure);
    const restored = reload();
    await restored.receive(grant);
    expect(restored.capability(guest)).toBe('talk');
    expect(reply).toHaveBeenCalledTimes(1);
  });
});
