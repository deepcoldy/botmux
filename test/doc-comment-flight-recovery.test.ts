import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as atomic from '../src/utils/atomic-write.js';

const mocks = vi.hoisted(() => ({
  events: {} as Record<string, (data: unknown) => void>,
  getDocComment: vi.fn(), handleDocComment: vi.fn(), sendUserMessage: vi.fn(), addCommentReactionChecked: vi.fn(),
}));
vi.mock('@larksuiteoapi/node-sdk', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  EventDispatcher: class { register(events: typeof mocks.events) { mocks.events = events; return this; } },
}));
vi.mock('../src/im/lark/transport/connection.js', () => ({ startLarkConnection: vi.fn() }));
vi.mock('../src/bot-registry.js', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getBot: vi.fn(() => ({ botOpenId: 'ou_comment_bot',
    config: { larkAppId: 'app-pr6980-flight', lang: 'zh', docCommentDefaultChatId: 'oc_team' } })),
  getOwnerOpenId: vi.fn(() => 'ou_comment_owner'),
}));
vi.mock('../src/im/lark/client.js', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()), sendUserMessage: mocks.sendUserMessage,
}));
vi.mock('../src/im/lark/doc-comment.js', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getDocComment: mocks.getDocComment, addCommentReactionChecked: mocks.addCommentReactionChecked,
}));
vi.mock('../src/utils/logger.js', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { __resetEventClaimsForTest, startLarkEventDispatcher, type EventHandlers } from '../src/im/lark/event-dispatcher.js';
import { config } from '../src/config.js';
import { getDocSubscription, putDocSubscription } from '../src/services/doc-subs-store.js';

const APP = 'app-pr6980-flight';
const OWNER = 'ou_comment_owner';
const BOT = 'ou_comment_bot';
const OTHER = 'ou_another_user';
const FILE = 'CommentIdentityDocument';
type ReaderState = { active: number; rollback: boolean; confirmed: boolean };
type Comment = ReturnType<typeof comment>;
function deferred<T>() {
  let resolvePromise!: (value: T) => void;
  const promise = new Promise<T>(resolve => { resolvePromise = resolve; });
  return { promise, resolve: resolvePromise };
}
function comment(commentId: string, replyId: string, text = '', mentions = [BOT]) {
  return { commentId, isWhole: false, isSolved: false, replies: [{ replyId, userId: OWNER, text, mentions }] };
}
function event(commentId: string, replyId: string) {
  return { comment_id: commentId, reply_id: replyId, is_mentioned: true,
    notice_meta: { file_token: FILE, file_type: 'docx', notice_type: 'add_reply',
      from_user_id: { open_id: OWNER }, to_user_id: { open_id: BOT } } };
}
async function kickoff(commentId: string, replyId: string) {
  mocks.events['drive.notice.comment_add_v1'](event(commentId, replyId));
  await new Promise<void>(resolve => setImmediate(resolve));
}
async function flush() {
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
}
function captureReaderMap(): () => Map<string, ReaderState> | undefined {
  let captured: Map<string, ReaderState> | undefined;
  const original = Map.prototype.set;
  vi.spyOn(Map.prototype, 'set').mockImplementation(function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
    if (value && typeof value === 'object' && 'active' in value && 'rollback' in value && 'confirmed' in value) {
      captured = this as Map<string, ReaderState>;
    }
    return original.call(this, key, value);
  });
  return () => captured;
}
let dir = '';
let previousDataDir = '';
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pr6980-flight-adversarial-'));
  previousDataDir = config.session.dataDir;
  config.session.dataDir = dir;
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

describe('document comment authorized flight reclamation', () => {
  it('reclaims a retained authorized flight after a later confirm succeeds', async () => {
    const readMap = captureReaderMap();
    const slowRead = deferred<Comment>();
    mocks.getDocComment.mockImplementationOnce(() => slowRead.promise);
    await kickoff('comment-first', 'reply-first');
    await vi.waitFor(() => expect(getDocSubscription(dir, APP, FILE)?.autoSubRollbackId).toEqual(expect.any(String)));
    const revision = getDocSubscription(dir, APP, FILE)!.autoSubRollbackId!;
    const readers = readMap();
    expect(readers).toBeDefined();

    const write = vi.spyOn(atomic, 'atomicWriteFileSync').mockImplementation(() => { throw new Error('confirm failed'); });
    try {
      slowRead.resolve(comment('comment-first', 'reply-first'));
      await flush();
      await vi.waitFor(() => expect(write.mock.calls.length).toBeGreaterThanOrEqual(2));
      await flush();
    } finally { write.mockRestore(); }
    expect(readers!.get(revision)).toMatchObject({ active: 0, confirmed: true });

    mocks.getDocComment.mockResolvedValue(comment('comment-retry', 'reply-retry'));
    await kickoff('comment-retry', 'reply-retry');
    await vi.waitFor(() => expect(getDocSubscription(dir, APP, FILE)?.autoSubRollbackId).toBeUndefined());
    await flush();
    expect(readers!.has(revision)).toBe(false);
  });

  it('reclaims a retained authorized flight when replacement follows quiescence', async () => {
    const readMap = captureReaderMap();
    const slowRead = deferred<Comment>();
    mocks.getDocComment.mockImplementationOnce(() => slowRead.promise);
    await kickoff('comment-first', 'reply-first');
    await vi.waitFor(() => expect(getDocSubscription(dir, APP, FILE)?.autoSubRollbackId).toEqual(expect.any(String)));
    const revision = getDocSubscription(dir, APP, FILE)!.autoSubRollbackId!;
    const readers = readMap();
    expect(readers).toBeDefined();

    const write = vi.spyOn(atomic, 'atomicWriteFileSync').mockImplementation(() => { throw new Error('confirm failed'); });
    try {
      slowRead.resolve(comment('comment-first', 'reply-first'));
      await flush();
      await vi.waitFor(() => expect(write.mock.calls.length).toBeGreaterThanOrEqual(2));
      await flush();
    } finally { write.mockRestore(); }
    expect(readers!.get(revision)).toMatchObject({ active: 0, confirmed: true });

    const current = getDocSubscription(dir, APP, FILE)!;
    putDocSubscription(dir, APP, { ...current, workingDir: dir });
    expect(getDocSubscription(dir, APP, FILE)).toMatchObject({ workingDir: dir });
    expect(getDocSubscription(dir, APP, FILE)?.autoSubRollbackId).toBeUndefined();

    // No old reader remains to run finally. Even a later event on the saved
    // registration has no old revision and cannot release the retained entry.
    mocks.getDocComment.mockResolvedValue(comment('comment-after-replacement', 'reply-after-replacement', '只是提到同事', [OTHER]));
    await kickoff('comment-after-replacement', 'reply-after-replacement');
    await flush();
    expect(getDocSubscription(dir, APP, FILE)).toMatchObject({ workingDir: dir });
    expect(readers!.has(revision)).toBe(false);
  });
});
