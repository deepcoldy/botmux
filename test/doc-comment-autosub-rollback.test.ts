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
    config: { larkAppId: 'app-pr6980-race', lang: 'zh', docCommentDefaultChatId: 'oc_team' },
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
vi.mock('../src/utils/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../src/services/doc-subs-store.js', async importOriginal => {
  const real = await importOriginal<typeof import('../src/services/doc-subs-store.js')>();
  return { ...real, settleDocCommentWsDelivery: vi.fn(real.settleDocCommentWsDelivery) };
});

import { __resetEventClaimsForTest, startLarkEventDispatcher, type EventHandlers } from '../src/im/lark/event-dispatcher.js';
import { config } from '../src/config.js';
import { getDocSubscription, settleDocCommentWsDelivery } from '../src/services/doc-subs-store.js';

const APP = 'app-pr6980-race';
const OWNER = 'ou_comment_owner';
const BOT = 'ou_comment_bot';
const OTHER = 'ou_another_user';
const FILE = 'CommentIdentityDocument';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}
function comment(commentId: string, replyId: string, text: string, mentions: string[]) {
  return { commentId, isWhole: false, isSolved: false, replies: [{ replyId, userId: OWNER, text, mentions }] };
}
function event(commentId: string, replyId: string) {
  return {
    comment_id: commentId,
    reply_id: replyId,
    is_mentioned: true,
    notice_meta: { file_token: FILE, file_type: 'docx', notice_type: 'add_reply', from_user_id: { open_id: OWNER }, to_user_id: { open_id: BOT } },
  };
}
async function kickoff(commentId: string, replyId: string) {
  mocks.events['drive.notice.comment_add_v1'](event(commentId, replyId));
  await new Promise<void>(resolve => setImmediate(resolve));
}
async function flush() {
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
}

let dir = '';
let previousDataDir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pr6980-autosub-race-'));
  previousDataDir = config.session.dataDir;
  config.session.dataDir = dir;
  __resetEventClaimsForTest();
  vi.clearAllMocks();
  mocks.sendUserMessage.mockResolvedValue('om_notification');
  mocks.addCommentReactionChecked.mockResolvedValue({ ok: true });
  startLarkEventDispatcher(APP, 'test-secret', { handleDocComment: mocks.handleDocComment } as unknown as EventHandlers);
});
afterEach(() => {
  config.session.dataDir = previousDataDir;
  rmSync(dir, { recursive: true, force: true });
});

describe('document comment auto-sub rollback ownership', () => {
  it('keeps a valid second comment retryable when a slow first mention is rejected during admission', async () => {
    const slowRead = deferred<ReturnType<typeof comment>>();
    const secondAdmission = deferred<boolean>();
    mocks.getDocComment
      .mockImplementationOnce(() => slowRead.promise)
      .mockResolvedValueOnce(comment('comment-valid', 'reply-valid', '请回答', [BOT]));
    mocks.handleDocComment.mockImplementationOnce(() => secondAdmission.promise);

    await kickoff('comment-rejected', 'reply-rejected');
    await vi.waitFor(() => expect(getDocSubscription(dir, APP, FILE)?.autoCreated).toBe(true));
    expect(getDocSubscription(dir, APP, FILE)).toMatchObject({
      routeKind: 'default-chat', autoSubRollbackId: expect.any(String),
    });

    await kickoff('comment-valid', 'reply-valid');
    await vi.waitFor(() => expect(mocks.handleDocComment).toHaveBeenCalledOnce());
    expect(getDocSubscription(dir, APP, FILE)?.pendingDocCommentDeliveries).toBeUndefined();
    expect(getDocSubscription(dir, APP, FILE)?.dispatchCount).toBeUndefined();

    slowRead.resolve(comment('comment-rejected', 'reply-rejected', '只是提到同事', [OTHER]));
    await flush();

    secondAdmission.resolve(false);
    await flush();
    expect(settleDocCommentWsDelivery).toHaveReturnedWith('queued');
    expect(getDocSubscription(dir, APP, FILE)?.pendingDocCommentDeliveries).toEqual([
      expect.objectContaining({ commentId: 'comment-valid', replyId: 'reply-valid' }),
    ]);
  });

  it('removes an unconfirmed auto-sub after its creating event finishes', async () => {
    mocks.getDocComment.mockResolvedValue(comment('comment-rejected', 'reply-rejected', '只是提到同事', [OTHER]));

    await kickoff('comment-rejected', 'reply-rejected');

    await vi.waitFor(() => expect(getDocSubscription(dir, APP, FILE)).toBeNull());
    expect(mocks.handleDocComment).not.toHaveBeenCalled();
  });

  it('cleans a rejected placeholder after rollback writes recover', async () => {
    const slowRead = deferred<ReturnType<typeof comment>>();
    mocks.getDocComment.mockImplementationOnce(() => slowRead.promise);
    await kickoff('comment-rejected-1', 'reply-rejected-1');
    await vi.waitFor(() => expect(getDocSubscription(dir, APP, FILE)?.autoSubRollbackId).toEqual(expect.any(String)));

    // Both the initial rollback write and its synchronous retry fail. The old
    // file remains intact; then storage becomes healthy before a second reject.
    const write = vi.spyOn(atomic, 'atomicWriteFileSync').mockImplementation(() => {
      throw new Error('injected rollback write failure');
    });
    slowRead.resolve(comment('comment-rejected-1', 'reply-rejected-1', '只是提到同事', [OTHER]));
    await flush();
    // One best-effort diagnostic write precedes the two rollback attempts.
    await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(3));
    write.mockRestore();

    expect(getDocSubscription(dir, APP, FILE)?.autoSubRollbackId).toEqual(expect.any(String));
    mocks.getDocComment.mockResolvedValue(comment('comment-rejected-2', 'reply-rejected-2', '只是提到同事', [OTHER]));
    await kickoff('comment-rejected-2', 'reply-rejected-2');
    await flush();

    expect(getDocSubscription(dir, APP, FILE)).toBeNull();
  });
});
