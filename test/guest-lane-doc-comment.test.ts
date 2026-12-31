/**
 * A document may be followed by the owner's own topic while anybody who can open
 * it may comment: with a visitor policy the comment must not run in that topic.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const delivered = vi.hoisted(() => [] as Array<{ sessionId: string; lane?: string; guarded: boolean }>);
vi.mock('../src/im/lark/doc-comment.js', async original => ({
  ...(await original() as object),
  addCommentReactionChecked: vi.fn(async () => ({ ok: true, reactionId: 'r', identity: 'tenant' })),
  removeCommentReaction: vi.fn(async () => true), canBotEditDoc: vi.fn(async () => true),
  canUserEditDoc: vi.fn(async () => false), canUserEditDocAsActor: vi.fn(async () => false),
}));
vi.mock('../src/im/lark/identity-cache.js', async original => ({
  ...(await original() as object), resolveSender: vi.fn(async (_app: string, openId: string) => ({ openId, type: 'user', name: openId })),
}));
vi.mock('../src/im/lark/client.js', async original => ({
  ...(await original() as object),
  replyMessage: vi.fn(async () => 'om_r'), sendMessage: vi.fn(async () => 'om_s'), updateMessage: vi.fn(async () => {}),
  addReaction: vi.fn(async () => 'x'), removeReaction: vi.fn(async () => {}), getChatMode: vi.fn(async () => 'group'),
}));
vi.mock('../src/core/worker-pool.js', async original => {
  const record = ({ session }: any) => {
    delivered.push({ sessionId: session.sessionId, lane: session.readOnlySessionLane, guarded: !!session.guestGuard });
  };
  return {
    ...(await original() as object),
    sendWorkerInput: vi.fn((ds: any) => { record(ds); return true; }),
    forkWorker: vi.fn((ds: any, _input: unknown, _opts: unknown, cb: any) => { record(ds); cb?.onAdmission?.('accepted'); return true; }),
  };
});

import * as daemon from '../src/daemon.js';
import { __testOnly_resetBotRegistry, registerBot } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import { resolveRoutingBotReadOnly } from '../src/core/bot-read-only-routing.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import { getDocSubscription, putDocSubscription, type DocSubscription } from '../src/services/doc-subs-store.js';
import * as store from '../src/services/session-store.js';

const OWNER = 'ou_owner';
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'guest-doc-'));
  __testOnly_resetBotRegistry();
  daemon.__testOnly_activeSessions.clear();
  daemon.__testOnly_resetDocCommentClaims();
  delivered.length = 0;
});
afterEach(() => { daemon.__testOnly_activeSessions.clear(); __testOnly_resetBotRegistry(); rmSync(dir, { recursive: true, force: true }); });

it.each([
  ['guarded', { lane: 'guarded', guarded: true }], ['readonly', { lane: 'read-only', guarded: false }], [undefined, undefined],
] as const)('policy %s: a comment runs in its author\'s own lane', async (guestToolPolicy, visitorLane) => {
  const app = `cli_doc_${guestToolPolicy ?? 'none'}`;
  store.init(app);
  registerBot({
    larkAppId: app, larkAppSecret: 'x', cliId: 'claude-code', brand: 'feishu', allowedUsers: [OWNER],
    workingDir: dir, defaultWorkingDir: dir, ...(guestToolPolicy ? { guestToolPolicy } : {}),
  } as never).resolvedAllowedUsers = [OWNER];

  const session = store.createSession('oc_c', 'om_topic', 'owner', 'group', 'thread', {
    source: 'ordinary-feishu', botReadOnly: resolveRoutingBotReadOnly(app, OWNER, 'user', false),
  });
  Object.assign(session, { larkAppId: app, ownerOpenId: OWNER, cliId: 'claude-code', workingDir: dir });
  store.updateSession(session);
  const ds = {
    session, chatId: 'oc_c', chatType: 'group', scope: 'thread', larkAppId: app, worker: { killed: false, send: () => true },
    workerGeneration: 1, spawnedAt: Date.now(), cliVersion: '1', lastMessageAt: Date.now(), hasHistory: true, workingDir: dir,
  } as unknown as DaemonSession;
  daemon.__testOnly_activeSessions.set(activeSessionKey(ds), ds);
  const fileToken = `doc_${app}`;
  const sub = {
    fileToken, fileType: 'docx', sessionAnchor: 'om_topic', sessionId: session.sessionId, scope: 'thread', chatId: 'oc_c',
    commentTriggerMode: 'mention-only', managedBy: 'subscribe-lark-doc', ownerOpenId: OWNER, createdAt: Date.now(),
  } as unknown as DocSubscription;
  putDocSubscription(config.session.dataDir, app, sub);
  const comment = (authorOpenId: string, id: string) => daemon.__testOnly_handleDocComment({
    larkAppId: app, sub, commentId: `c_${id}`, replyId: `r_${id}`, text: 'please look', authorOpenId, mentionsSelf: true,
  } as never);

  expect(await comment('ou_visitor', '1')).toBe(true);
  expect(await comment(OWNER, '2')).toBe(true);
  expect(delivered).toHaveLength(2);
  const [byVisitor, byOwner] = delivered;
  expect(byOwner!.sessionId).toBe(session.sessionId);
  if (visitorLane) {
    expect(byVisitor!.sessionId).not.toBe(session.sessionId);
    expect(byVisitor).toMatchObject(visitorLane);
  } else {
    expect(byVisitor!.sessionId).toBe(session.sessionId);
  }
  // The visitor's comment does not take the document away from the owner's topic.
  expect(getDocSubscription(config.session.dataDir, app, fileToken)?.sessionId).toBe(session.sessionId);
});
