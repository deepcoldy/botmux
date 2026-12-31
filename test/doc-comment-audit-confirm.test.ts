import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
    config: { larkAppId: 'app-pr6980-recovery', lang: 'zh', docCommentDefaultChatId: 'oc_team' },
  })),
  getOwnerOpenId: vi.fn(() => 'ou_comment_owner'),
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

const APP = 'app-pr6980-recovery';
const OWNER = 'ou_comment_owner';
const BOT = 'ou_comment_bot';
const OTHER = 'ou_another_user';
const FILE = 'CommentIdentityDocument';
function deferred<T>() {
  let resolvePromise!: (value: T) => void;
  const promise = new Promise<T>(resolve => { resolvePromise = resolve; });
  return { promise, resolve: resolvePromise };
}
function comment(commentId: string, replyId: string, text: string, mentions: string[]) {
  return { commentId, isWhole: false, isSolved: false,
    replies: [{ replyId, userId: OWNER, text, mentions }] };
}
function event(commentId: string, replyId: string) {
  return {
    comment_id: commentId, reply_id: replyId, is_mentioned: true,
    notice_meta: { file_token: FILE, file_type: 'docx', notice_type: 'add_reply',
      from_user_id: { open_id: OWNER }, to_user_id: { open_id: BOT } },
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
  dir = mkdtempSync(join(tmpdir(), 'pr6980-recovery-adversarial-'));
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

describe('document comment audit confirmation', () => {
  it('keeps an authorized empty-mention registration when another reader rejects', async () => {
    const authorizedRead = deferred<ReturnType<typeof comment>>();
    const rejectedRead = deferred<ReturnType<typeof comment>>();
    mocks.getDocComment
      .mockImplementationOnce(() => authorizedRead.promise)
      .mockImplementationOnce(() => rejectedRead.promise);

    await kickoff('comment-authorized', 'reply-authorized');
    await vi.waitFor(() => expect(getDocSubscription(dir, APP, FILE)?.autoSubRollbackId).toEqual(expect.any(String)));
    await kickoff('comment-rejected', 'reply-rejected');

    // The owner explicitly mentioned the bot. This passes the audit gate and
    // receives the visible empty-comment outcome, but has no worker delivery.
    authorizedRead.resolve(comment('comment-authorized', 'reply-authorized', '', [BOT]));
    await flush();
    await vi.waitFor(() => expect(getDocSubscription(dir, APP, FILE)?.lastOutcome).toBe('empty-text'));
    expect(mocks.addCommentReactionChecked).toHaveBeenCalledOnce();

    rejectedRead.resolve(comment('comment-rejected', 'reply-rejected', '只是提到同事', [OTHER]));
    await flush();
    await vi.waitFor(() => expect(mocks.addCommentReactionChecked).toHaveBeenCalledOnce());

    // The authorized event must confirm the placeholder before any rejected
    // reader is allowed to settle it. Otherwise this increment deletes it.
    expect(getDocSubscription(dir, APP, FILE)).toMatchObject({
      fileToken: FILE, routeKind: 'default-chat', autoCreated: true,
    });
  });
});
