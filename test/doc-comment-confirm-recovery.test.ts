import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as atomic from '../src/utils/atomic-write.js';

const mocks = vi.hoisted(() => ({
  events: {} as Record<string, (data: unknown) => void>,
  getDocComment: vi.fn(),
  handleDocComment: vi.fn(),
  sendUserMessage: vi.fn(),
  addCommentReactionChecked: vi.fn(),
  notifyOwner: true,
  ownerOpenId: 'ou_comment_owner' as string | undefined,
}));
vi.mock('@larksuiteoapi/node-sdk', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  EventDispatcher: class {
    register(events: typeof mocks.events) { mocks.events = events; return this; }
  },
}));
vi.mock('../src/im/lark/transport/connection.js', () => ({ startLarkConnection: vi.fn() }));
vi.mock('../src/bot-registry.js', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getBot: vi.fn(() => ({
    botOpenId: 'ou_comment_bot',
    config: { larkAppId: 'app-pr6980-v2', lang: 'zh', docCommentDefaultChatId: 'oc_team',
      docCommentNotifyOwner: mocks.notifyOwner },
  })),
  getOwnerOpenId: vi.fn(() => mocks.ownerOpenId),
}));
vi.mock('../src/im/lark/client.js', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()), sendUserMessage: mocks.sendUserMessage,
}));
vi.mock('../src/im/lark/doc-comment.js', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getDocComment: mocks.getDocComment,
  addCommentReactionChecked: mocks.addCommentReactionChecked,
}));
vi.mock('../src/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { __resetEventClaimsForTest, startLarkEventDispatcher, type EventHandlers } from '../src/im/lark/event-dispatcher.js';
import { config } from '../src/config.js';
import { getDocSubscription } from '../src/services/doc-subs-store.js';

const APP = 'app-pr6980-v2';
const OWNER = 'ou_comment_owner';
const BOT = 'ou_comment_bot';
const OTHER = 'ou_another_user';
const FILE = 'CommentIdentityDocument';
type Comment = ReturnType<typeof comment>;
function deferred<T>() {
  let resolvePromise!: (value: T) => void;
  const promise = new Promise<T>(resolve => { resolvePromise = resolve; });
  return { promise, resolve: resolvePromise };
}
function comment(commentId: string, replyId: string, text: string, mentions: string[], author = OWNER) {
  return { commentId, isWhole: false, isSolved: false,
    replies: [{ replyId, userId: author, text, mentions }] };
}
function event(commentId: string, replyId: string, actor = OWNER) {
  return {
    comment_id: commentId, reply_id: replyId, is_mentioned: true,
    notice_meta: { file_token: FILE, file_type: 'docx', notice_type: 'add_reply',
      from_user_id: { open_id: actor }, to_user_id: { open_id: BOT } },
  };
}
async function kickoff(commentId: string, replyId: string, actor = OWNER) {
  mocks.events['drive.notice.comment_add_v1'](event(commentId, replyId, actor));
  await new Promise<void>(resolve => setImmediate(resolve));
}
async function flush() {
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
}
let dir = '';
let previousDataDir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pr6980-v2-adversarial-'));
  previousDataDir = config.session.dataDir;
  config.session.dataDir = dir;
  mocks.notifyOwner = true;
  mocks.ownerOpenId = OWNER;
  __resetEventClaimsForTest();
  vi.clearAllMocks();
  mocks.sendUserMessage.mockResolvedValue('om_notification');
  mocks.addCommentReactionChecked.mockResolvedValue({ ok: true });
  mocks.handleDocComment.mockResolvedValue(true);
  startLarkEventDispatcher(APP, 'test-secret', { handleDocComment: mocks.handleDocComment } as unknown as EventHandlers);
});
afterEach(() => {
  vi.restoreAllMocks();
  config.session.dataDir = previousDataDir;
  rmSync(dir, { recursive: true, force: true });
});

const auditModes = [
  { mode: 'owner-direct', actor: OWNER, notify: true, notifications: 0 },
  { mode: 'notify-disabled', actor: OTHER, notify: false, notifications: 0 },
  { mode: 'notify-success', actor: OTHER, notify: true, notifications: 1 },
] as const;

describe('document comment confirm recovery', () => {
  it.each(auditModes)('keeps empty-text authorization with a rejected peer: $mode', async mode => {
    mocks.notifyOwner = mode.notify;
    const authorizedRead = deferred<Comment>();
    const rejectedRead = deferred<Comment>();
    mocks.getDocComment
      .mockImplementationOnce(() => authorizedRead.promise)
      .mockImplementationOnce(() => rejectedRead.promise);
    await kickoff('comment-authorized', 'reply-authorized', mode.actor);
    await vi.waitFor(() => expect(getDocSubscription(dir, APP, FILE)?.autoSubRollbackId).toEqual(expect.any(String)));
    await kickoff('comment-rejected', 'reply-rejected');

    authorizedRead.resolve(comment('comment-authorized', 'reply-authorized', '', [BOT], mode.actor));
    await flush();
    await vi.waitFor(() => expect(getDocSubscription(dir, APP, FILE)?.lastOutcome).toBe('empty-text'));
    expect(getDocSubscription(dir, APP, FILE)?.autoSubRollbackId).toBeUndefined();
    expect(mocks.sendUserMessage).toHaveBeenCalledTimes(mode.notifications);

    rejectedRead.resolve(comment('comment-rejected', 'reply-rejected', '只是提到同事', [OTHER]));
    await flush();
    await vi.waitFor(() => expect(getDocSubscription(dir, APP, FILE)?.lastOutcome).toBe('not-mentioned'));
    expect(getDocSubscription(dir, APP, FILE)).toMatchObject({ fileToken: FILE, autoCreated: true });
    expect(mocks.addCommentReactionChecked).toHaveBeenCalledOnce();
  });

  it.each(auditModes)('does not roll back authorization after confirm writes recover: $mode', async mode => {
    mocks.notifyOwner = mode.notify;
    const authorizedRead = deferred<Comment>();
    mocks.getDocComment.mockImplementationOnce(() => authorizedRead.promise);
    await kickoff('comment-authorized', 'reply-authorized', mode.actor);
    await vi.waitFor(() => expect(getDocSubscription(dir, APP, FILE)?.autoSubRollbackId).toEqual(expect.any(String)));

    const write = vi.spyOn(atomic, 'atomicWriteFileSync').mockImplementation(() => {
      throw new Error('injected confirm write failure');
    });
    try {
      authorizedRead.resolve(comment('comment-authorized', 'reply-authorized', '', [BOT], mode.actor));
      await flush();
      await vi.waitFor(() => expect(write.mock.calls.length).toBeGreaterThanOrEqual(2));
      await flush();
    } finally {
      write.mockRestore();
    }
    expect(mocks.sendUserMessage).toHaveBeenCalledTimes(mode.notifications);
    expect(getDocSubscription(dir, APP, FILE)?.autoSubRollbackId).toEqual(expect.any(String));

    // This is a new reader flight after the failed confirm. Authorization must
    // not disappear merely because the in-memory flight was torn down.
    mocks.getDocComment.mockResolvedValue(comment('comment-rejected-later', 'reply-rejected-later', '只是提到同事', [OTHER]));
    await kickoff('comment-rejected-later', 'reply-rejected-later');
    await vi.waitFor(() => expect(mocks.getDocComment).toHaveBeenCalledTimes(2));
    await flush();

    expect(getDocSubscription(dir, APP, FILE)).toMatchObject({
      fileToken: FILE, routeKind: 'default-chat', autoCreated: true,
    });
  });
});
