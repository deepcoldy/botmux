import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../src/config.js';
import * as atomic from '../src/utils/atomic-write.js';
import { putDocSubscription, setCommentTriggerMode } from '../src/services/doc-subs-store.js';

const mocks = vi.hoisted(() => ({
  defaultChat: undefined as string | undefined,
  events: {} as Record<string, (data: unknown) => void>,
  getDocComment: vi.fn(),
  sendUserMessage: vi.fn(),
  putDocSubscription: vi.fn(),
  settleDocCommentWsDelivery: vi.fn(),
  addCommentReactionChecked: vi.fn(),
  getDocSubscription: vi.fn(),
  handleDocComment: vi.fn(),
}));

vi.mock('@larksuiteoapi/node-sdk', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  EventDispatcher: class {
    register(events: typeof mocks.events) {
      mocks.events = events;
      return this;
    }
  },
}));

vi.mock('../src/im/lark/transport/connection.js', () => ({ startLarkConnection: vi.fn() }));
vi.mock('../src/bot-registry.js', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getBot: vi.fn(() => ({
    botOpenId: 'ou_comment_bot',
    config: { larkAppId: 'app-comment-identity', lang: 'zh', docCommentDefaultChatId: mocks.defaultChat },
  })),
  getOwnerOpenId: vi.fn(() => 'ou_comment_owner'),
}));
vi.mock('../src/im/lark/client.js', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sendUserMessage: mocks.sendUserMessage,
}));
vi.mock('../src/im/lark/doc-comment.js', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getDocComment: mocks.getDocComment,
  addCommentReactionChecked: mocks.addCommentReactionChecked,
}));
vi.mock('../src/services/doc-subs-store.js', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getDocSubscription: mocks.getDocSubscription,
  putDocSubscription: mocks.putDocSubscription,
  settleDocCommentWsDelivery: mocks.settleDocCommentWsDelivery,
}));
vi.mock('../src/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { __resetEventClaimsForTest, startLarkEventDispatcher, type EventHandlers } from '../src/im/lark/event-dispatcher.js';

const APP = 'app-comment-identity';
const OWNER = 'ou_comment_owner';
const BOT = 'ou_comment_bot';
const OTHER = 'ou_another_user';
const FILE = 'CommentIdentityDocument';
const COMMENT = '7000000000000000001';
const REPLY = '7000000000000000002';

function comment(author = OWNER, text = '请整理文档', mentions = [BOT]) {
  return {
    commentId: COMMENT,
    isWhole: false,
    isSolved: false,
    replies: [{ replyId: REPLY, userId: author, text, mentions }],
  };
}

function event(meta: Record<string, unknown> = {}, options: { stringify?: boolean; wrapped?: boolean } = {}) {
  const noticeMeta = {
    file_token: FILE,
    file_type: 'docx',
    notice_type: 'add_reply',
    to_user_id: { open_id: BOT },
    ...meta,
  };
  const payload = {
    comment_id: COMMENT,
    reply_id: REPLY,
    is_mentioned: true,
    notice_meta: options.stringify ? JSON.stringify(noticeMeta) : noticeMeta,
  };
  return options.wrapped ? { event: payload } : payload;
}

async function dispatch(payload: unknown) {
  mocks.events['drive.notice.comment_add_v1'](payload);
  // The real handler returns synchronously for ACK, then runs via setImmediate.
  await vi.advanceTimersByTimeAsync(1);
}

beforeEach(() => {
  mocks.defaultChat = undefined;
  vi.useFakeTimers();
  vi.clearAllMocks();
  __resetEventClaimsForTest();
  mocks.sendUserMessage.mockReset().mockResolvedValue('om_notification');
  mocks.getDocComment.mockReset().mockResolvedValue(comment());
  mocks.getDocSubscription.mockReset().mockReturnValue({
    fileToken: FILE, fileType: 'docx', ownerOpenId: OWNER,
    sessionAnchor: `doc:${FILE}`, commentTriggerMode: 'mention-only',
  });
  mocks.handleDocComment.mockReset().mockResolvedValue(true);
  mocks.addCommentReactionChecked.mockReset().mockResolvedValue({ ok: true });
  startLarkEventDispatcher(APP, 'test-secret', {
    handleDocComment: mocks.handleDocComment,
  } as unknown as EventHandlers);
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

async function useWatchStore(defaultChat?: string) {
  const store = await vi.importActual<typeof import('../src/services/doc-subs-store.js')>('../src/services/doc-subs-store.js');
  const previous = config.session.dataDir;
  const dir = mkdtempSync(join(tmpdir(), 'doc-watch-'));
  config.session.dataDir = dir;
  mocks.defaultChat = defaultChat;
  mocks.getDocSubscription.mockImplementation(store.getDocSubscription);
  mocks.putDocSubscription.mockImplementation(store.putDocSubscription);
  mocks.settleDocCommentWsDelivery.mockImplementation(store.settleDocCommentWsDelivery);
  onTestFinished(() => {
    config.session.dataDir = previous;
    mocks.putDocSubscription.mockReset();
    mocks.settleDocCommentWsDelivery.mockReset();
    rmSync(dir, { recursive: true, force: true });
  });
  return () => store.getDocSubscription(dir, APP, FILE);
}

describe('document comment event identity', () => {
  it.each([undefined, 'oc_team'])('cleans a rejected placeholder after rollback writes recover (default chat %s)', async defaultChat => {
    const read = await useWatchStore(defaultChat);
    mocks.getDocComment.mockResolvedValueOnce(comment(OWNER, 'other', [OTHER]));
    const write = atomic.atomicWriteFileSync;
    let failures = 0;
    const interrupted = vi.spyOn(atomic, 'atomicWriteFileSync').mockImplementation((path, data, options) => {
      // Keep the initial registration and diagnostic writes, fail only removal.
      if (path.endsWith(`doc-subscriptions-${APP}.json`) && !JSON.parse(String(data))[FILE]) {
        failures++;
        throw new Error('storage unavailable during rollback');
      }
      return write(path, data, options);
    });
    try {
      await dispatch(event());
      expect(failures).toBe(2);
      expect(read()?.autoSubRollbackId).toBeTruthy();
    } finally {
      interrupted.mockRestore();
    }

    const second = comment(OWNER, 'also unrelated', [OTHER]);
    second.replies[0]!.replyId = 'next';
    mocks.getDocComment.mockResolvedValueOnce(second);
    await dispatch({ ...event(), reply_id: 'next' });
    expect(mocks.handleDocComment).not.toHaveBeenCalled();
    expect(read()).toBeNull();
  });

  it('delivers a valid doc-native mention after a transient confirmation failure', async () => {
    const read = await useWatchStore();
    const first = Promise.withResolvers<ReturnType<typeof comment>>();
    mocks.getDocComment.mockReturnValueOnce(first.promise);
    await dispatch(event({ from_user_id: { open_id: OWNER } }));
    expect(read()?.autoSubRollbackId).toBeTruthy();

    const write = vi.spyOn(atomic, 'atomicWriteFileSync').mockImplementationOnce(() => {
      throw new Error('transient confirmation failure');
    });
    try {
      first.resolve(comment());
      await vi.advanceTimersByTimeAsync(1);
      expect(mocks.handleDocComment).toHaveBeenCalledOnce();
      expect(read()?.dispatchCount).toBe(1);
      expect(read()?.autoSubRollbackId).toBeUndefined();
    } finally {
      write.mockRestore();
    }
  });

  it.each(['directory', 'binding', 'mode'])('preserves a doc-native watch saved during a slow read (%s)', async change => {
    const read = await useWatchStore();
    const first = Promise.withResolvers<ReturnType<typeof comment>>();
    mocks.getDocComment.mockReturnValueOnce(first.promise);
    await dispatch(event({ from_user_id: { open_id: OWNER } }));
    const provisional = read()!;
    expect(provisional.sessionAnchor).toBe(`doc:${FILE}:watch`);

    const dir = config.session.dataDir;
    const saved = change === 'directory' ? { workingDir: dir }
      : change === 'binding' ? { scope: 'thread' as const, sessionAnchor: 'om_manual', chatId: 'oc_manual', sessionId: 'manual' }
      : { commentTriggerMode: 'all' as const };
    if (change === 'mode') {
      setCommentTriggerMode(dir, APP, FILE, 'all');
    } else {
      putDocSubscription(dir, APP, { ...provisional, ...saved }, { inheritRuntime: true });
    }
    expect(read()).toMatchObject(saved);
    first.resolve(comment(OWNER, 'other', [OTHER]));
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.handleDocComment).not.toHaveBeenCalled();
    expect(read()).toMatchObject(saved);
    expect(read()?.autoSubRollbackId).toBeUndefined();
  });

  it.each(['read', 'audit', 'in-flight', 'pending', 'both rejected'].flatMap(stage =>
    [undefined, 'oc_team'].map(defaultChat => ({ stage, defaultChat })),
  ))(
    'only rolls back an unclaimed watch ($stage, default chat $defaultChat)', async ({ stage, defaultChat }) => {
      const read = await useWatchStore(defaultChat);
      const first = Promise.withResolvers<ReturnType<typeof comment>>();
      mocks.getDocComment.mockReturnValueOnce(first.promise);
      await dispatch(event({ from_user_id: { open_id: OWNER } }));
      expect(read()?.sessionAnchor).toBe(defaultChat ?? `doc:${FILE}:watch`);

      const second = Promise.withResolvers<ReturnType<typeof comment>>();
      const audit = Promise.withResolvers<string>();
      const admission = Promise.withResolvers<boolean>();
      const next = comment(OTHER, 'next', stage === 'both rejected' ? [OTHER] : [BOT]);
      next.replies[0]!.replyId = 'next';
      const reading = stage === 'read' || stage === 'both rejected';
      mocks.getDocComment.mockReturnValueOnce(reading ? second.promise : Promise.resolve(next));
      if (stage === 'audit') mocks.sendUserMessage.mockReturnValueOnce(audit.promise);
      mocks.handleDocComment.mockReturnValueOnce(stage === 'in-flight' ? admission.promise : Promise.resolve(false));
      await dispatch({ ...event({ from_user_id: { open_id: OTHER } }), reply_id: 'next' });
      expect(mocks.handleDocComment).toHaveBeenCalledTimes(reading || stage === 'audit' ? 0 : 1);

      first.resolve(comment(OWNER, 'other', [OTHER]));
      await vi.advanceTimersByTimeAsync(1);
      second.resolve(next);
      audit.resolve('om_notice');
      admission.resolve(false);
      await vi.advanceTimersByTimeAsync(1);
      if (stage === 'both rejected') expect(read()).toBeNull();
      else expect(read()?.pendingDocCommentDeliveries?.map(item => item.replyId)).toEqual(['next']);
    },
  );

  it('binds a first mention to the default group without pinning a session', async () => {
    mocks.defaultChat = 'oc_team';
    mocks.getDocSubscription.mockReturnValue(null);
    await dispatch(event({ from_user_id: { open_id: OWNER } }));
    const route = expect.objectContaining({ routeKind: 'default-chat', chatId: 'oc_team', sessionAnchor: 'oc_team', scope: 'chat', sessionId: undefined });
    expect(mocks.putDocSubscription).toHaveBeenCalledWith(expect.any(String), APP, route);
    expect(mocks.handleDocComment).toHaveBeenCalledWith(expect.objectContaining({ sub: route }));
  });

  it.each([
    { stringify: false, wrapped: false },
    { stringify: true, wrapped: false },
    { stringify: false, wrapped: true },
    { stringify: true, wrapped: true },
  ])('识别 notice_meta.from_user_id，owner 不收到误报通知 %j', async options => {
    await dispatch(event({ from_user_id: { open_id: OWNER } }, options));
    expect(mocks.handleDocComment).toHaveBeenCalledWith(expect.objectContaining({ authorOpenId: OWNER, replyId: REPLY, mentionsSelf: true }));
    expect(mocks.sendUserMessage).not.toHaveBeenCalled();
    expect(mocks.settleDocCommentWsDelivery).toHaveBeenCalled();
  });

  it('uses the reply mentions, not the fact it arrived as an event', async () => {
    mocks.getDocSubscription.mockReturnValue({ fileToken: FILE, fileType: 'docx', ownerOpenId: OWNER,
      sessionAnchor: `doc:${FILE}`, commentTriggerMode: 'all' });
    mocks.getDocComment.mockResolvedValue(comment(OWNER, 'please edit', [OTHER]));
    await dispatch(event({ from_user_id: { open_id: OWNER } }));
    expect(mocks.handleDocComment).toHaveBeenCalledWith(expect.objectContaining({ mentionsSelf: false }));
    expect(mocks.settleDocCommentWsDelivery).toHaveBeenCalledWith(expect.anything(), APP, FILE,
      expect.objectContaining({ mentionsSelf: false }), true);
  });

  it('persists the exact reply mention when admission must be retried', async () => {
    mocks.handleDocComment.mockResolvedValue(false);
    await dispatch(event({ from_user_id: { open_id: OWNER } }));
    expect(mocks.settleDocCommentWsDelivery).toHaveBeenCalledWith(expect.anything(), APP, FILE,
      expect.objectContaining({ replyId: REPLY, mentionsSelf: true }), false);
  });

  it('正文不可读时仍可从事件识别 owner', async () => {
    mocks.getDocComment.mockResolvedValue(null);
    await dispatch(event({ from_user_id: { open_id: OWNER } }));
    expect(mocks.addCommentReactionChecked).toHaveBeenCalled();
    expect(mocks.handleDocComment).not.toHaveBeenCalled();
    expect(mocks.sendUserMessage).not.toHaveBeenCalled();
  });

  it('非 owner 作者进入审计通知，而不把收件 bot 当作作者', async () => {
    mocks.getDocComment.mockResolvedValue(comment(OTHER));
    await dispatch(event({ from_user_id: { open_id: OTHER } }));
    expect(mocks.sendUserMessage).toHaveBeenCalledWith(APP, OWNER, expect.stringContaining(OTHER.slice(0, 12)));
    expect(mocks.handleDocComment).toHaveBeenCalledWith(expect.objectContaining({ authorOpenId: OTHER }));
  });

  it('新建订阅使用事件中的实际发起者', async () => {
    mocks.getDocSubscription.mockReturnValue(undefined);
    mocks.getDocComment.mockResolvedValue(comment(OTHER));
    await dispatch(event({ from_user_id: { open_id: OTHER } }));
    expect(mocks.putDocSubscription).toHaveBeenCalledWith(expect.any(String), APP, expect.objectContaining({ ownerOpenId: OTHER }));
  });

  it('事件缺少作者时使用触发 reply 的作者判定 owner', async () => {
    await dispatch(event());
    expect(mocks.handleDocComment).toHaveBeenCalled();
    expect(mocks.sendUserMessage).not.toHaveBeenCalled();
  });

  it('纯 @ 评论也使用 reply 作者判定 owner', async () => {
    mocks.getDocComment.mockResolvedValue(comment(OWNER, ''));
    await dispatch(event());
    expect(mocks.addCommentReactionChecked).toHaveBeenCalled();
    expect(mocks.sendUserMessage).not.toHaveBeenCalled();
    expect(mocks.handleDocComment).not.toHaveBeenCalled();
  });

  it('未知事件作者不能把 owner 收件人当作触发者', async () => {
    mocks.getDocComment.mockResolvedValue(comment(OTHER));
    await dispatch(event({ to_user_id: { open_id: OWNER } }));
    expect(mocks.sendUserMessage).toHaveBeenCalledWith(APP, OWNER, expect.stringContaining(OTHER.slice(0, 12)));
  });

  it('兼容旧的 operator_id 字段', async () => {
    await dispatch({ ...event(), operator_id: { open_id: OWNER } });
    expect(mocks.handleDocComment).toHaveBeenCalled();
    expect(mocks.sendUserMessage).not.toHaveBeenCalled();
  });

  it('兼容事件顶层的 from_user_id 字段', async () => {
    mocks.getDocComment.mockResolvedValue(null);
    await dispatch({ ...event(), from_user_id: { open_id: OWNER } });
    expect(mocks.addCommentReactionChecked).toHaveBeenCalled();
    expect(mocks.sendUserMessage).not.toHaveBeenCalled();
  });

  it('解析失败的 notice_meta 不影响顶层字段和旧操作者路径', async () => {
    await dispatch({
      ...event(), file_token: FILE, file_type: 'docx',
      notice_meta: '{invalid json', operator_id: { open_id: OWNER },
    });
    expect(mocks.handleDocComment).toHaveBeenCalled();
    expect(mocks.sendUserMessage).not.toHaveBeenCalled();
  });

  it('事件中的明确操作者优先于 reply 作者', async () => {
    await dispatch({ ...event(), operator_id: { open_id: OTHER } });
    expect(mocks.sendUserMessage).toHaveBeenCalledWith(APP, OWNER, expect.stringContaining(OTHER.slice(0, 12)));
  });

  it('正文不可读且触发者为 bot 自己时不发通知也不打失败标记', async () => {
    mocks.getDocComment.mockResolvedValue(null);
    await dispatch(event({ from_user_id: { open_id: BOT } }));
    expect(mocks.sendUserMessage).not.toHaveBeenCalled();
    expect(mocks.addCommentReactionChecked).not.toHaveBeenCalled();
  });

  it('无法从事件或正文识别作者时仍需通过审计', async () => {
    const data = comment();
    delete (data.replies[0] as { userId?: string }).userId;
    mocks.getDocComment.mockResolvedValue(data);
    await dispatch(event());
    expect(mocks.sendUserMessage).toHaveBeenCalledWith(APP, OWNER, expect.stringContaining('用户 ?'));
  });

  it('非 owner 通知失败时拒绝投递并回滚新订阅', async () => {
    const read = await useWatchStore();
    mocks.getDocComment.mockResolvedValue(comment(OTHER));
    mocks.sendUserMessage.mockRejectedValue(new Error('DM unavailable'));
    await dispatch(event({ from_user_id: { open_id: OTHER } }));
    expect(mocks.handleDocComment).not.toHaveBeenCalled();
    expect(mocks.putDocSubscription).toHaveBeenCalledOnce();
    expect(read()).toBeNull();
  });

  it('未 @ 本 bot 的评论不发通知或投递', async () => {
    mocks.getDocComment.mockResolvedValue(comment(OTHER, '请看这里', ['ou_other_bot']));
    await dispatch(event({ from_user_id: { open_id: OTHER } }));
    expect(mocks.sendUserMessage).not.toHaveBeenCalled();
    expect(mocks.handleDocComment).not.toHaveBeenCalled();
  });
});
