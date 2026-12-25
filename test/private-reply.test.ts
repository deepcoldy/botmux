import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Session } from '../src/types.js';

vi.mock('../src/im/lark/client.js', () => ({
  sendUserMessage: vi.fn(async () => 'om_private'),
  sendMessage: vi.fn(async () => 'om_group_result'),
  replyMessage: vi.fn(async () => 'om_notice'),
}));

import { config } from '../src/config.js';
import { sendUserMessage, sendMessage, replyMessage } from '../src/im/lark/client.js';
import { buildCanonicalFinalReplyCard } from '../src/im/lark/md-card.js';
import { replyFooterPresentation } from '../src/services/reply-card-render.js';
import { privateReplyEnabled, sendPrivateReply } from '../src/core/private-reply.js';
import { readRoleReplyPrivately, writeRoleReplyPrivately, readRolePrivateReplyNotice,
  writeRolePrivateReplyNotice, writeRoleInjectMode, readRoleInjectMode } from '../src/core/role-resolver.js';

const APP = 'cli_private';
const GROUP = 'oc_group';
const session = (): Session => ({
  sessionId: 'session_group', larkAppId: APP, chatId: GROUP, chatType: 'group', scope: 'thread',
  rootMessageId: 'om_question', title: 'question', status: 'active', createdAt: '2026-09-09T00:00:00Z',
  quoteTargetId: 'turn_b', quoteTargetSenderOpenId: 'ou_b',
  replyTargets: {
    turn_a: { senderOpenId: 'ou_a', updatedAt: '2026-09-09T00:00:00Z' },
    turn_b: { senderOpenId: 'ou_b', updatedAt: '2026-09-09T00:00:01Z' },
  },
});

beforeEach(() => {
  vi.clearAllMocks();
  config.session.dataDir = mkdtempSync(join(tmpdir(), 'botmux-private-'));
  vi.mocked(sendUserMessage).mockResolvedValue('om_private');
  vi.mocked(replyMessage).mockResolvedValue('om_notice');
});

describe('private delivery with the existing group session', () => {
  it('defaults off and keeps bot/group settings independent', async () => {
    expect(readRoleReplyPrivately(APP, GROUP)).toBe(false);
    expect(readRolePrivateReplyNotice(APP, GROUP)).toBe('');
    expect(await sendPrivateReply(session(), 'turn_a', 'answer')).toBeUndefined();
    writeRoleInjectMode(APP, GROUP, 'once');
    writeRolePrivateReplyNotice(APP, GROUP, '  已私聊发送  ');
    writeRoleReplyPrivately(APP, GROUP, true);
    expect(readRolePrivateReplyNotice(APP, GROUP)).toBe('已私聊发送');
    expect(readRolePrivateReplyNotice(APP, 'oc_other')).toBe('');
    expect(readRoleReplyPrivately('cli_other', GROUP)).toBe(false);
    writeRoleReplyPrivately(APP, GROUP, false);
    expect(readRolePrivateReplyNotice(APP, GROUP)).toBe('已私聊发送');
    expect(readRoleInjectMode(APP, GROUP)).toBe('once');
    writeRolePrivateReplyNotice(APP, GROUP, '  ');
    expect(readRolePrivateReplyNotice(APP, GROUP)).toBe('');
    expect(sendUserMessage).not.toHaveBeenCalled();
  });

  it('rejects an oversized notice without overwriting the saved value', () => {
    writeRolePrivateReplyNotice(APP, GROUP, 'saved');
    expect(() => writeRolePrivateReplyNotice(APP, GROUP, 'x'.repeat(501))).toThrow();
    expect(readRolePrivateReplyNotice(APP, GROUP)).toBe('saved');
  });

  it('leaves ordinary DM and chat-scope routing unchanged', async () => {
    writeRoleReplyPrivately(APP, GROUP, true);
    expect(privateReplyEnabled({ ...session(), chatType: 'p2p' })).toBe(false);
    expect(await sendPrivateReply({ ...session(), scope: 'chat' }, 'turn_a', 'answer')).toBeUndefined();
    expect(sendUserMessage).not.toHaveBeenCalled();
  });

  it('sends delayed turn A to A after B has asked, without mutating the group session', async () => {
    writeRoleReplyPrivately(APP, GROUP, true);
    const s = session();
    const original = structuredClone(s);
    await sendPrivateReply(s, 'turn_a', 'answer A', 'text', 'uuid_a');
    await sendPrivateReply(s, 'turn_b', '{"file_key":"file"}', 'file');
    expect(sendUserMessage).toHaveBeenNthCalledWith(1, APP, 'ou_a', 'answer A', 'text', 'uuid_a');
    expect(sendUserMessage).toHaveBeenNthCalledWith(2, APP, 'ou_b', '{"file_key":"file"}', 'file', undefined);
    expect(replyMessage).not.toHaveBeenCalled();
    expect(s).toEqual(original);
  });

  it.each([undefined, 'evicted_turn'])('uses ordinary delivery for %s instead of borrowing the last user', async turn => {
    writeRoleReplyPrivately(APP, GROUP, true);
    expect(await sendPrivateReply(session(), turn, 'answer')).toBeUndefined();
    expect(sendUserMessage).not.toHaveBeenCalled();
    expect(replyMessage).not.toHaveBeenCalled();
  });

  it.each(['turn_a', 'turn_b'])('keeps a bot-originated %s in the group even after a later human turn', async turn => {
    writeRoleReplyPrivately(APP, GROUP, true);
    const s = session();
    s.turnReplyContexts = {
      turn_a: { target: { mode: 'thread', rootMessageId: s.rootMessageId }, replyTargetSenderIsBot: true },
    };
    s.quoteTargetSenderIsBot = turn === 'turn_b';
    expect(await sendPrivateReply(s, turn, 'answer')).toBeUndefined();
    expect(sendUserMessage).not.toHaveBeenCalled();
  });

  it('only posts the configured notice after private delivery succeeds', async () => {
    writeRoleReplyPrivately(APP, GROUP, true);
    writeRolePrivateReplyNotice(APP, GROUP, '为避免打扰，已经私聊发送');
    await sendPrivateReply(session(), 'turn_a', 'private answer');
    expect(replyMessage).toHaveBeenCalledWith(APP, 'om_question', '为避免打扰，已经私聊发送',
      'text', true, undefined, undefined, { suppressHook: true });
    expect(vi.mocked(sendUserMessage).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(replyMessage).mock.invocationCallOrder[0]);
  });

  it.each(['permission denied', 'network timeout'])('resumes ordinary delivery without a success notice after %s', async error => {
    writeRoleReplyPrivately(APP, GROUP, true);
    writeRolePrivateReplyNotice(APP, GROUP, 'sent');
    vi.mocked(sendUserMessage).mockRejectedValueOnce(new Error(error));
    expect(await sendPrivateReply(session(), 'turn_a', 'answer')).toBeUndefined();
    expect(replyMessage).not.toHaveBeenCalled();
  });

  it('keeps successful private delivery successful if the group notice fails', async () => {
    writeRoleReplyPrivately(APP, GROUP, true);
    writeRolePrivateReplyNotice(APP, GROUP, 'sent');
    vi.mocked(replyMessage).mockRejectedValueOnce(new Error('notice failed'));
    expect(await sendPrivateReply(session(), 'turn_a', 'answer')).toBe('om_private');
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
  });
});

describe('durable private output', () => {
  it('delivers a scheduled result to all selected users without borrowing a human sender', async () => {
    const s = session();
    const turnId = 'schedule:abcdef12:00000000-0000-4000-8000-000000000001';
    s.scheduledRun = { taskId: 'abcdef12', runId: 'run-a', turnId,
      resultDelivery: { users: ['ou_first', 'ou_second'], chats: [] } } as any;
    const client = await import('../src/im/lark/client.js');
    const id = await sendPrivateReply(s, turnId, 'scheduled answer', 'text', 'result-a');
    expect(id).toBeTruthy();
    expect(sendUserMessage).toHaveBeenCalledWith(APP, 'ou_first', 'scheduled answer', 'text', expect.any(String), undefined, expect.any(Object));
    expect(sendUserMessage).toHaveBeenCalledWith(APP, 'ou_second', 'scheduled answer', 'text', expect.any(String), undefined, expect.any(Object));
    expect((client as any).sendMessage).not.toHaveBeenCalled();
    expect(replyMessage).not.toHaveBeenCalled();
    expect(await sendPrivateReply(s, 'turn_a', 'human answer')).toBeUndefined();
  });

  it('retries only failed scheduled destinations and keeps completed receipts across restart', async () => {
    const s = session();
    const turnId = 'schedule:abcdef12:00000000-0000-4000-8000-000000000002';
    s.scheduledRun = { taskId: 'abcdef12', runId: 'run-b', turnId,
      resultDelivery: { users: ['ou_first', 'ou_second'], chats: [] } } as any;
    vi.mocked(sendUserMessage).mockImplementation(async (_app, user) => {
      if (user === 'ou_second') throw Object.assign(new Error('rejected'), { response: { status: 400, data: { code: 230099 } } });
      return 'om_first';
    });
    await expect(sendPrivateReply(s, turnId, 'answer', 'text', 'result-b')).rejects.toThrow();
    vi.mocked(sendUserMessage).mockResolvedValue('om_second');
    expect(await sendPrivateReply(structuredClone(s), turnId, 'answer', 'text', 'result-b')).toBeTruthy();
    expect(vi.mocked(sendUserMessage).mock.calls.filter(call => call[1] === 'ou_first')).toHaveLength(1);
    expect(vi.mocked(sendUserMessage).mock.calls.filter(call => call[1] === 'ou_second')).toHaveLength(2);
  });

  it('never falls back to the source group when scheduled private delivery fails', async () => {
    const s = session();
    const turnId = 'schedule:abcdef12:00000000-0000-4000-8000-000000000003';
    s.scheduledRun = { taskId: 'abcdef12', runId: 'run-c', turnId,
      resultDelivery: { users: ['ou_target'], chats: [] } } as any;
    vi.mocked(sendUserMessage).mockRejectedValue(new Error('timeout'));
    await expect(sendPrivateReply(s, turnId, 'private answer', 'text', 'result-c')).rejects.toThrow();
    expect(replyMessage).not.toHaveBeenCalled();
  });

  it('uses the original requester even after the per-turn projection is removed', async () => {
    writeRoleReplyPrivately(APP, GROUP, true);
    const s = session(); delete s.replyTargets;
    const beforeWrite = vi.fn();
    vi.mocked(sendUserMessage).mockImplementationOnce(async (_app, _id, _content, _type, _uuid, _requestOptions, options) => {
      await options?.beforeWrite?.();
      return 'om_private';
    });
    expect(await sendPrivateReply(s, 'turn_a', 'answer', 'text', 'stable', { senderOpenId: 'ou_original', senderIsBot: false, failClosed: true, beforeWrite })).toBe('om_private');
    expect(sendUserMessage).toHaveBeenCalledWith(APP, 'ou_original', 'answer', 'text', 'stable', undefined, { beforeWrite });
    expect(beforeWrite).toHaveBeenCalledOnce();
  });
  it('retains unknown private delivery instead of falling back to the group', async () => {
    writeRoleReplyPrivately(APP, GROUP, true);
    vi.mocked(sendUserMessage).mockRejectedValue(new Error('receipt lost'));
    await expect(sendPrivateReply(session(), 'turn_a', 'answer', 'text', 'stable', { senderOpenId: 'ou_original', failClosed: true })).rejects.toThrow('receipt lost');
    expect(replyMessage).not.toHaveBeenCalled();
  });

  function makeInternalError500(): Error {
    return Object.assign(new Error('Request failed with status code 500'), {
      isAxiosError: true,
      response: { status: 500, data: { code: 2200, msg: 'internal error' } },
    });
  }

  function makeDeterministic400(): Error {
    return Object.assign(new Error('Request failed with status code 400'), {
      isAxiosError: true,
      response: { status: 400, data: { code: 230099, msg: 'bad request' } },
    });
  }

  it('does not fall back to the group when a uuid-tagged DM fails with commit-unknown HTTP 500', async () => {
    writeRoleReplyPrivately(APP, GROUP, true);
    vi.mocked(sendUserMessage).mockRejectedValueOnce(makeInternalError500());
    await expect(sendPrivateReply(session(), 'turn_a', 'answer', 'text', 'sc_t_dedup_token')).rejects.toThrow('status code 500');
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(replyMessage).not.toHaveBeenCalled();
  });

  it('still falls back when the same commit-unknown error has no caller uuid', async () => {
    writeRoleReplyPrivately(APP, GROUP, true);
    vi.mocked(sendUserMessage).mockRejectedValueOnce(makeInternalError500());
    expect(await sendPrivateReply(session(), 'turn_a', 'answer')).toBeUndefined();
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(replyMessage).not.toHaveBeenCalled();
  });

  it('falls back on a deterministic 400 even with a caller uuid since nothing could have landed', async () => {
    writeRoleReplyPrivately(APP, GROUP, true);
    vi.mocked(sendUserMessage).mockRejectedValueOnce(makeDeterministic400());
    expect(await sendPrivateReply(session(), 'turn_a', 'answer', 'text', 'sc_t_dedup_token')).toBeUndefined();
    expect(sendUserMessage).toHaveBeenCalledTimes(1);
    expect(replyMessage).not.toHaveBeenCalled();
  });
});

describe("outbound session-name backstop", () => {
  const named = (): string => buildCanonicalFinalReplyCard({ brand: "", markdown: "答复",
    presentation: replyFooterPresentation({ replyFooterSession: true }, "session_group", "接口改造") });

  it("drops the footer session name before a private reply to the asker", async () => {
    writeRoleReplyPrivately(APP, GROUP, true);
    await sendPrivateReply(session(), "turn_a", named(), "interactive", "uuid_card");
    const sent = String(vi.mocked(sendUserMessage).mock.calls[0][2]);
    expect(sent).toContain("sid: session_");
    expect(sent).not.toContain("接口改造");
  });

  it("drops the footer session name before a scheduled result goes to its targets", async () => {
    const turnId = "schedule:abcdef12:00000000-0000-4000-8000-000000000001";
    const s = { ...session(), scheduledRun: { taskId: "abcdef12", runId: "r", turnId,
      resultDelivery: { users: [], chats: ["oc_public_other"] } } } as Session;
    await sendPrivateReply(s, turnId, named(), "interactive", "uuid_result");
    const calls = [...vi.mocked(sendMessage).mock.calls, ...vi.mocked(sendUserMessage).mock.calls];
    expect(calls.length).toBeGreaterThan(0);
    for (const call of calls) {
      expect(String(call[2])).toContain("sid: session_");
      expect(String(call[2])).not.toContain("接口改造");
    }
  });
});
