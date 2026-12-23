/**
 * `/secretary on|off|status` 薄入口（src/secretary-v2/command.ts）：路由前、会话外处理。
 * 覆盖群 / 私聊、发送者类型（真人 / Bot）与各拒绝路径；绑定落真实临时 dataDir。
 *
 * Run: npx vitest run --project unit test/secretary-v2/command.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const APP = 'cli_secretary';
const OWNER_OPEN = 'ou_owner';
const OWNER_UNION = 'on_owner';
const DM = 'oc_dm';
const GROUP = 'oc_group';

const mockIsBotMentioned = vi.fn((_app: string, _message: any, _sender: string | undefined) => true);
vi.mock('../../src/im/lark/event-dispatcher.js', () => ({
  isBotMentioned: (app: string, message: any, sender: string | undefined) => mockIsBotMentioned(app, message, sender),
  extractMessageTextForRouting: (m: any) => {
    try { return JSON.parse(m.content ?? '{}').text ?? null; } catch { return null; }
  },
}));
// 与真实实现同形：去掉开头的 @ 提及。
vi.mock('../../src/im/lark/message-parser.js', () => ({
  stripLeadingMentions: (s: string) => s.replace(/^(?:@\S+\s*)+/, ''),
}));

const mockReplyMessage = vi.fn(async (..._a: any[]) => 'om_reply');
vi.mock('../../src/im/lark/client.js', () => ({
  replyMessage: (...a: any[]) => mockReplyMessage(...a),
}));

const mockCanOperate = vi.fn((_openId: string, _unionId: string) => true);
vi.mock('../../src/secretary-v2/daemon-wiring.js', () => ({
  createSecretaryV2Deps: (appId: string, dataDir: string) => ({
    appId,
    dataDir,
    canOperate: (openId: string, unionId: string) => mockCanOperate(openId, unionId),
  }),
  secretaryFactsForInbound: () => ({}),
}));

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { tryHandleSecretaryV2Command } from '../../src/secretary-v2/command.js';
import { getBinding } from '../../src/secretary-v2/bindings.js';
import { isBuiltinSlashCommandName } from '../../src/core/command-schema.js';

let dataDir = '';

function message(text: string, chatType: 'p2p' | 'group', chatId = chatType === 'p2p' ? DM : GROUP): any {
  return { message_id: 'om_cmd', chat_id: chatId, chat_type: chatType, message_type: 'text', content: JSON.stringify({ text }), mentions: [] };
}
function user(openId = OWNER_OPEN, unionId: string | null = OWNER_UNION): any {
  return { sender_type: 'user', sender_id: { open_id: openId, ...(unionId ? { union_id: unionId } : {}) } };
}
function bot(): any {
  return { sender_type: 'app', sender_id: { open_id: 'ou_some_bot', union_id: 'on_some_bot' } };
}
function lastReply(): string {
  const call = mockReplyMessage.mock.calls.at(-1);
  expect(call?.[0]).toBe(APP);
  expect(call?.[1]).toBe('om_cmd');
  return String(call?.[2]);
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'secv2-command-'));
  mockReplyMessage.mockClear();
  mockIsBotMentioned.mockReset();
  mockIsBotMentioned.mockReturnValue(true);
  mockCanOperate.mockReset();
  mockCanOperate.mockReturnValue(true);
});
afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

describe('/secretary 薄入口', () => {
  it('stays a reserved pre-routing command so plugins cannot claim it', () => {
    expect(isBuiltinSlashCommandName('/secretary')).toBe(true);
  });

  it('ignores non-command text without replying', async () => {
    expect(await tryHandleSecretaryV2Command(APP, message('帮我看看 /secretary on 怎么用', 'p2p'), user(), dataDir)).toBe(false);
    expect(await tryHandleSecretaryV2Command(APP, message('/secretaryx', 'p2p'), user(), dataDir)).toBe(false);
    expect(mockReplyMessage).not.toHaveBeenCalled();
  });

  it('DM from the human owner: on binds this DM, status reports on, off turns it off', async () => {
    expect(await tryHandleSecretaryV2Command(APP, message('/secretary on', 'p2p'), user(), dataDir)).toBe(true);
    expect(lastReply()).toContain('秘书已开启');
    expect(lastReply()).toContain('立即补发');
    expect(getBinding(dataDir, APP)).toMatchObject({ ownerUnionId: OWNER_UNION, dmChatId: DM, status: 'on' });
    expect(mockCanOperate).toHaveBeenCalledWith(OWNER_OPEN, OWNER_UNION);

    await tryHandleSecretaryV2Command(APP, message('/secretary', 'p2p'), user(), dataDir);
    expect(lastReply()).toBe('秘书已开启，总账正常记录中。');

    await tryHandleSecretaryV2Command(APP, message('/SECRETARY off', 'p2p'), user(), dataDir);
    expect(lastReply()).toContain('秘书已关闭');
    expect(getBinding(dataDir, APP)?.status).toBe('off');
  });

  it('DM leading @mention is stripped before matching', async () => {
    expect(await tryHandleSecretaryV2Command(APP, message('@秘书 /secretary on', 'p2p'), user(), dataDir)).toBe(true);
    expect(getBinding(dataDir, APP)?.status).toBe('on');
  });

  it('DM from a bot sender is rejected and does not bind', async () => {
    expect(await tryHandleSecretaryV2Command(APP, message('/secretary on', 'p2p'), bot(), dataDir)).toBe(true);
    expect(lastReply()).toBe('秘书开关只接受真人在私聊里发送。');
    expect(getBinding(dataDir, APP)).toBeNull();
    expect(mockCanOperate).not.toHaveBeenCalled();
  });

  it('DM without union_id or without operate permission is rejected', async () => {
    await tryHandleSecretaryV2Command(APP, message('/secretary on', 'p2p'), user(OWNER_OPEN, null), dataDir);
    expect(lastReply()).toContain('union_id');
    mockCanOperate.mockReturnValue(false);
    await tryHandleSecretaryV2Command(APP, message('/secretary on', 'p2p'), user(), dataDir);
    expect(lastReply()).toContain('没有这个 Bot 的管理权限');
    expect(getBinding(dataDir, APP)).toBeNull();
  });

  it('a different human cannot turn off or take over a bound secretary', async () => {
    await tryHandleSecretaryV2Command(APP, message('/secretary on', 'p2p'), user(), dataDir);
    await tryHandleSecretaryV2Command(APP, message('/secretary off', 'p2p'), user('ou_other', 'on_other'), dataDir);
    expect(lastReply()).toBe('只有绑定的主人本人可以关闭秘书。');
    await tryHandleSecretaryV2Command(APP, message('/secretary on', 'p2p'), user('ou_other', 'on_other'), dataDir);
    expect(lastReply()).toContain('已绑定给其他主人');
    expect(getBinding(dataDir, APP)).toMatchObject({ ownerUnionId: OWNER_UNION, status: 'on' });
  });

  it('group + @this bot: rejected with the DM-only / legacy-replaced hint, no binding', async () => {
    expect(await tryHandleSecretaryV2Command(APP, message('@秘书 /secretary on', 'group'), user(), dataDir)).toBe(true);
    const reply = lastReply();
    expect(reply).toContain('只能在和我的私聊里');
    expect(reply).toContain('旧版按群开启的群秘书已下线');
    expect(getBinding(dataDir, APP)).toBeNull();
    expect(mockCanOperate).not.toHaveBeenCalled();
  });

  it('group without @this bot: swallowed silently (another bot owns it)', async () => {
    mockIsBotMentioned.mockReturnValue(false);
    expect(await tryHandleSecretaryV2Command(APP, message('/secretary on', 'group'), user(), dataDir)).toBe(true);
    expect(mockReplyMessage).not.toHaveBeenCalled();
    expect(getBinding(dataDir, APP)).toBeNull();
  });

  it('group from a bot sender is still rejected without binding', async () => {
    await tryHandleSecretaryV2Command(APP, message('/secretary on', 'group'), bot(), dataDir);
    expect(lastReply()).toContain('只能在和我的私聊里');
    expect(getBinding(dataDir, APP)).toBeNull();
  });

  it('unknown subcommand replies with usage and changes nothing', async () => {
    await tryHandleSecretaryV2Command(APP, message('/secretary takeover', 'p2p'), user(), dataDir);
    expect(lastReply()).toContain('用法：/secretary on | off | status');
    expect(getBinding(dataDir, APP)).toBeNull();
  });

  it('a failing reply does not throw out of the pre-routing hook', async () => {
    mockReplyMessage.mockRejectedValueOnce(new Error('network'));
    await expect(tryHandleSecretaryV2Command(APP, message('/secretary status', 'p2p'), user(), dataDir)).resolves.toBe(true);
  });
});
