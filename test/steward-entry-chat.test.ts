import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveStewardChat } from '../src/core/decision-board/steward-chat.js';
import { stewardReady } from '../src/core/decision-board/model.js';
import type { Session } from '../src/types.js';
import { logger } from '../src/utils/logger.js';

const owner = 'ou_owner';
const app = 'cli_steward';
const record = (over: Record<string, unknown> = {}) => ({
  chatId: 'oc_owner', chatType: 'p2p', larkAppId: app, ownerOpenId: owner, creatorOpenId: owner, ...over,
} as Session);
const deps = (records: Session[], ownerId: string | undefined = owner) => ({ owner: () => ownerId, sessions: (id: string) => id === app ? records : [] });
const enabled = { enabled: true, taskBoardCard: true };

describe('default steward owner DM', () => {
  afterEach(() => vi.restoreAllMocks());
  it('warns with bot and error when session lookup fails, and keeps the original config', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const cfg = { ...enabled };
    const failing = { owner: () => owner, sessions: () => { throw new Error('database unavailable'); } };
    expect(resolveStewardChat(app, cfg, failing)).toBe(cfg);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]![0]).toContain(app);
    expect(warn.mock.calls[0]![0]).toContain('database unavailable');
  });
  it('resolves only an owner p2p record for this bot, without mutating configuration', () => {
    const cfg = { ...enabled };
    const resolved = resolveStewardChat(app, cfg, deps([record()]));
    expect(resolved?.chatId).toBe('oc_owner');
    expect(stewardReady(resolved)).toBe(true);
    expect(cfg).toEqual(enabled);
    for (const r of [record({ creatorOpenId: 'ou_other' }), record({ ownerOpenId: 'ou_other' }), record({ larkAppId: 'cli_other' }), record({ chatType: 'group' }), record({ ownerOpenId: undefined })]) {
      expect(resolveStewardChat(app, cfg, deps([r]))?.chatId).toBeUndefined();
    }
    expect(resolveStewardChat(app, cfg, deps([]))?.chatId).toBeUndefined();
    expect(resolveStewardChat(app, cfg, deps([record()], ''))?.chatId).toBeUndefined();
    expect(resolveStewardChat('cli_other', cfg, deps([record()]))?.chatId).toBeUndefined();
  });
  it('accepts an owner p2p record whose legacy creatorOpenId is missing (prebuilt /status path and old rows)', () => {
    const cfg = { ...enabled };
    // daemon 预建命令路径（首条是 /status 等预建型命令）只写 ownerOpenId；
    // 缺 creatorOpenId 的旧私聊记录同理。ownerOpenId 是认证发送者身份，足以证明私聊归属。
    for (const r of [record({ creatorOpenId: undefined }), record({ creatorOpenId: '' })]) {
      const resolved = resolveStewardChat(app, cfg, deps([r]));
      expect(resolved?.chatId).toBe('oc_owner');
      expect(stewardReady(resolved)).toBe(true);
    }
    // 明确归属于另一个创建者的记录仍然拒绝（fail-closed）。
    expect(resolveStewardChat(app, cfg, deps([record({ creatorOpenId: 'ou_other' })]))?.chatId).toBeUndefined();
  });
  it('keeps the explicit group, leaves a disabled board unchanged and restores DM when the override is cleared', () => {
    const d = deps([record()]);
    expect(resolveStewardChat(app, { ...enabled, chatId: 'oc_group' }, d)?.chatId).toBe('oc_group');
    expect(resolveStewardChat(app, { enabled: true }, d)?.chatId).toBeUndefined();
    expect(resolveStewardChat(app, { ...enabled }, d)?.chatId).toBe('oc_owner');
  });
});
