import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { __testOnly_resetBotRegistry, getBotClient, loadBotConfigs, registerBot, type BotConfig } from '../src/bot-registry.js';
import { parseTraceFollowup } from '../src/core/oncall-trace-followup.js';
import { noteFinalOutputReceipt, recordTurnOutcome } from '../src/core/turn-outcome.js';
import type { DaemonSession } from '../src/core/types.js';
import { handleSkillFeedbackCardAction, buildFeedbackElement } from '../src/im/lark/skill-feedback-card.js';
import * as cards from '../src/im/lark/card-handler.js';
import { normalizeFeedbackPolicy } from '../src/services/feedback-policy.js';
import { ensureSessionOncallTraceDir, recordOncallTraceClosed, recordOncallTraceTurn, withOncallTraceSupplement } from '../src/services/oncall-trace.js';
import { collectOncallTraceFollowup, createOncallTraceFollowupSweeper, recordOncallTraceFeedback } from '../src/services/oncall-trace-runtime.js';
import { expireOncallTraces } from '../src/services/oncall-trace-view.js';
import { ProtectedResultStore } from '../src/services/protected-result-store.js';
import * as sessions from '../src/services/session-store.js';
import { SkillFeedbackStore } from '../src/services/skill-feedback-store.js';
import type { Session } from '../src/types.js';
import { acquireFileLockSync } from '../src/utils/file-lock.js';
import { deferred } from './helpers/feedback-deferred.js';

const app = 'cli_fixture';
const chat = 'oc_fixture';
const root = 'om_fixture';
const threadId = 'omt_fixture';
const hour = 3600_000;
let dir: string;
let path: string;
let bot: BotConfig;
let session: Session;
let protection: ProtectedResultStore;
let store: SkillFeedbackStore;
let delivery: ReturnType<SkillFeedbackStore['recordTurnDelivery']>;
let time: number;
const now = () => time;
const policy = normalizeFeedbackPolicy({ enabled: true, audience: 'everyone' });
const base = { platform: 'lark', platformAppId: app, platformMessageId: 'card' };

beforeEach(async () => {
  __testOnly_resetBotRegistry();
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'trace-followup-')));
  const traceDir = join(dir, 'trace');
  mkdirSync(traceDir);
  vi.stubEnv('SESSION_DATA_DIR', join(dir, 'data'));
  vi.stubEnv('BOTS_CONFIG', join(dir, 'bots.json'));
  writeFileSync(process.env.BOTS_CONFIG!, JSON.stringify([{
    larkAppId: app, larkAppSecret: 'fixture', cliId: 'codex',
    defaultOncall: { enabled: true, workingDir: dir, traceDir },
    oncallChats: [{ chatId: chat, workingDir: dir }],
  }]));
  [bot] = loadBotConfigs();
  registerBot(bot);
  sessions.init(app);
  session = sessions.createSession(chat, root, 'Test', 'group', 'thread');
  protection = new ProtectedResultStore(process.env.SESSION_DATA_DIR!);
  path = ensureSessionOncallTraceDir({ bot, session, protection })!;
  session.oncallTraceDir = path;
  session.oncallTraceRoot = traceDir;
  sessions.updateSession(session);
  time = Date.parse(session.createdAt) + 60_000;
  store = await SkillFeedbackStore.open(dir);
  delivery = store.recordTurnDelivery({
    ...base, botAppId: app, sessionId: session.sessionId, chatId: chat, topicRootId: root,
    turnId: 'turn', cardMode: 'feedback', content: 'fixture', status: 'completed', policy,
    baseCard: { body: { elements: [buildFeedbackElement(policy)] } },
  });
});

afterEach(() => {
  store.close();
  sessions.init(app, { owner: false });
  __testOnly_resetBotRegistry();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const meta = () => JSON.parse(readFileSync(join(path, 'meta.json'), 'utf8'));
function events(): any[] {
  const file = join(path, 'events.jsonl');
  const content = existsSync(file) ? readFileSync(file, 'utf8').trim() : '';
  return content ? content.split('\n').map(line => JSON.parse(line)) : [];
}
function revision(comment: string) {
  return store.recordFeedback({
    ...base, operatorSubjectId: 'private-subject', result: 'wrong', semantic: 'negative',
    reasonKey: 'reason', comment, callbackKey: comment,
  }).feedback;
}
function enable(settings = {}) {
  bot.defaultOncall!.traceThreadFollowup = parseTraceFollowup({ enabled: true, delayHours: 2, ...settings });
}
async function close(onFollowupDue?: () => Promise<void>) {
  sessions.closeSession(session.sessionId);
  await recordOncallTraceClosed({ bot, session, reason: 'closed', now: new Date(time), onFollowupDue });
}
function message(id: string, text: string, at = time - 1) {
  return { message_id: id, root_id: root, thread_id: threadId, chat_id: chat, sender: { sender_type: 'user' },
    create_time: String(at), msg_type: 'text', body: { content: JSON.stringify({ text }) } };
}

it('archives a committed card revision without making the response wait for the trace lock', async () => {
  vi.spyOn(cards, 'resolveCardOperatorUnionId').mockResolvedValue({ unionId: 'on_fixture' });
  const result = policy.buttons.find(button => button.semantic === 'positive')!.key;
  const input = { context: { open_message_id: 'card' }, action: { value: { action: 'feedback_submit', result } } };
  const key = createHash('sha256').update(JSON.stringify([app, session.sessionId])).digest('hex');
  const lease = acquireFileLockSync(join(process.env.SESSION_DATA_DIR!, 'oncall-trace-locks', key));
  try {
    expect((await handleSkillFeedbackCardAction(input, app, { store })).card).toBeDefined();
    expect(store.listFeedbackRevisions(delivery.deliveryId, 'on_fixture')).toHaveLength(1);
    expect(events()).toEqual([]);
  } finally { lease.release(); }
  await vi.waitFor(() => expect(events()).toMatchObject([{ type: 'feedback', result, revision: 1, semantic: 'positive' }]));
  const first = events()[0];
  const file = join(path, 'events.jsonl');
  const line = readFileSync(file);
  const committed = meta();
  writeFileSync(join(path, 'meta.json'), JSON.stringify({
    ...committed, recordedFeedbackKeys: [], pendingAppend: {
      offset: 0, bytes: line.length, sha256: createHash('sha256').update(line).digest('hex'), progress: committed,
    },
  }));
  writeFileSync(file, line.subarray(0, 4));
  await close();
  await handleSkillFeedbackCardAction(input, app, { store });
  await vi.waitFor(() => expect(events()).toEqual([expect.objectContaining({ type: 'session_closed' }), first]));
  expect(store.listFeedbackRevisions(delivery.deliveryId, 'on_fixture')).toHaveLength(1);
});

it('serializes overlapping feedback, turn and close writes and keeps later revisions append-only', async () => {
  const first = revision('token=hidden-value ' + '字'.repeat(10000));
  await Promise.all([
    recordOncallTraceFeedback(app, delivery, first),
    recordOncallTraceTurn({ bot, session, protection, turn: { turnId: 'turn', status: 'completed' } }),
    recordOncallTraceFeedback(app, delivery, first),
  ]);
  await close();
  const second = revision('updated');
  await Promise.all([first, second, second].map(item => recordOncallTraceFeedback(app, delivery, item)));
  const rows = events();
  expect(rows.map(row => row.type)).toEqual(['feedback', 'turn', 'session_closed', 'feedback']);
  expect(rows[0]).toMatchObject({ feedbackId: first.feedbackId, turnId: 'turn', deliveryId: delivery.deliveryId,
    revision: 1, reasonKey: 'reason', commentTruncated: true });
  expect(Buffer.byteLength(rows[0].commentText)).toBeLessThanOrEqual(8192);
  expect(JSON.stringify(rows)).not.toMatch(/hidden-value|private-subject|callbackKey|�/);
  expect(rows[3]).toMatchObject({ supersedesFeedbackId: first.feedbackId, revision: 2, commentText: 'updated' });
  expect(meta()).toMatchObject({ status: 'closed', turnCount: 1 });
});

it('skips mismatched deliveries, disabled, protected, and missing archives', async () => {
  const item = revision('not published');
  const write = () => recordOncallTraceFeedback(app, delivery, item);
  await recordOncallTraceFeedback(app, { ...delivery, botAppId: 'another' }, item);
  await recordOncallTraceFeedback(app, { ...delivery, platformAppId: 'another' }, item);
  await recordOncallTraceFeedback(app, { ...delivery, chatId: 'other' }, item);
  bot.defaultOncall!.enabled = false;
  await write();
  bot.defaultOncall!.enabled = true;
  session.protectedResults = true;
  sessions.updateSession(session);
  await write();
  expect(events()).toEqual([]);
  session.protectedResults = false;
  sessions.updateSession(session);
  rmSync(path, { recursive: true });
  await write();
  expect(existsSync(path)).toBe(false);
});

it('does not backfill sessions closed before opt-in', async () => {
  const read = vi.fn();
  await close(read);
  enable();
  await createOncallTraceFollowupSweeper(app, { read, now })();
  expect(read).not.toHaveBeenCalled();
  expect(meta().threadFollowup).toBeUndefined();
});

it('collects only human thread replies, then recovers the final window after restart and expires both artifacts', async () => {
  enable();
  await recordOncallTraceTurn({ bot, session, protection, turn: { turnId: 'turn', status: 'completed' } });
  const human = message('reply', 'finding token=hidden-value');
  const read = vi.fn(async () => ({ threadId, messages: [
    message(root, 'root'), message('turn', 'input'), message('old', 'history', 1),
    { ...human, message_id: 'app', sender: { sender_type: 'app' } },
    { ...human, message_id: 'other', thread_id: 'another' },
    { ...human, message_id: 'wrong', chat_id: 'other' },
    { ...human, message_id: 'card', msg_type: 'interactive' },
    { ...human, message_id: 'deleted', deleted: true }, human, human,
  ] }));
  const done = deferred<void>();
  await close(async () => { await collectOncallTraceFollowup(app, session.sessionId, { read, now }); done.resolve(); });
  await done.promise;
  expect(read).toHaveBeenCalledWith(app, chat, root, expect.any(Number));
  const first = events().at(-1);
  expect(first).toMatchObject({ type: 'thread_followup', count: 1, final: false, truncated: false });
  const contents = (row: any) => readFileSync(join(path, row.artifact), 'utf8');
  expect(contents(first)).toContain('finding');
  expect(contents(first)).not.toContain('hidden-value');
  sessions.init(app);
  const sweep = () => createOncallTraceFollowupSweeper(app, { read, now })();
  await sweep();
  expect(read).toHaveBeenCalledTimes(1);
  time += 2 * hour;
  read.mockResolvedValue({ threadId, messages: [human, message('last', 'conclusion'), message('late', 'after', time + 1)] });
  await sweep();
  await sweep();
  expect(read).toHaveBeenCalledTimes(2);
  const last = events().at(-1);
  expect(last).toMatchObject({ type: 'thread_followup', count: 1, final: true });
  expect(JSON.parse(contents(last)).messages).toMatchObject([{ messageId: 'last', text: 'conclusion' }]);
  await recordOncallTraceFeedback(app, delivery, revision('late feedback'));
  bot.defaultOncall!.traceRetentionDays = 7;
  await expireOncallTraces(bot, sessions.listSessionsStrict(), sessions.getSessionFresh, time + 8 * 24 * hour);
  expect(meta().expired).toBe(true);
  await recordOncallTraceFeedback(app, delivery, revision('expired'));
  for (const file of [first.artifact, last.artifact, 'events.jsonl']) expect(existsSync(join(path, file))).toBe(false);
});

it('caps the serialized artifact, keeps a UTF-8 tail sample and does not follow a substituted directory', async () => {
  enable({ maxBytes: 1024, maxMessages: 2 });
  await close();
  const read = async () => ({ threadId, messages: [
    message('skip', 'first'), message('short', 'second'), message('long', '🔍'.repeat(5000)),
  ] });
  const sweep = createOncallTraceFollowupSweeper(app, { read, now });
  symlinkSync(dir, join(path, 'followups'));
  await sweep();
  expect(events().at(-1).type).toBe('session_closed');
  rmSync(join(path, 'followups'));
  await sweep();
  const last = events().at(-1);
  expect(last.truncated).toBe(true);
  const data = readFileSync(join(path, last.artifact));
  expect(data.length).toBeLessThanOrEqual(1024);
  expect(JSON.parse(data.toString()).messages[0]).toMatchObject({ messageId: 'long', truncated: true });
  expect(data.toString()).not.toContain('�');
});

it('does not wait for the network on close, suppresses overlapping ticks and backs off after failure', async () => {
  enable();
  const gate = deferred<void>();
  const started = deferred<void>();
  const done = deferred<void>();
  const read = vi.fn(async () => { started.resolve(); await gate.promise; throw new Error('private'); });
  const run = () => collectOncallTraceFollowup(app, session.sessionId, { read, now });
  await close(async () => { await run(); done.resolve(); });
  await started.promise;
  const sweep = () => createOncallTraceFollowupSweeper(app, { now, read })();
  await sweep();
  gate.resolve();
  await done.promise;
  await sweep();
  expect(read).toHaveBeenCalledTimes(1);
  time += 2 * hour;
  for (let i = 0; i < 5; i++) { await sweep(); time += hour; }
  expect(meta().threadFollowup.phase).toBe('failed');
  expect(events().map(event => event.type)).toEqual(['session_closed']);
});

it.each(['disable', 'protect', 'resume'])('rechecks %s after the request returns', async action => {
  enable();
  await close();
  const read = vi.fn(async () => {
    if (action === 'disable') enable({ enabled: false });
    if (action === 'protect') { session.protectedResults = true; sessions.updateSession(session); }
    if (action === 'resume') expect(sessions.reactivateClosedSession(session.sessionId).ok).toBe(true);
    return { threadId, messages: [message('late', 'private')] };
  });
  await createOncallTraceFollowupSweeper(app, { read, now })();
  expect(read).toHaveBeenCalledTimes(1);
  expect(existsSync(join(path, 'followups'))).toBe(false);
  expect(events().map(event => event.type)).toEqual(['session_closed']);
});

it('keeps a committed revision queued across the transition to closed', async () => {
  const item = revision('queued');
  const key = createHash('sha256').update(JSON.stringify([app, session.sessionId])).digest('hex');
  const lease = acquireFileLockSync(join(process.env.SESSION_DATA_DIR!, 'oncall-trace-locks', key));
  const pending = recordOncallTraceFeedback(app, delivery, item);
  const closing = close();
  lease.release();
  await Promise.all([pending, closing]);
  expect(events().map(row => row.type)).toEqual(['feedback', 'session_closed']);
  expect(meta().status).toBe('closed');
});

it.each(['close', 'final'])('reconciles a crash during the %s append without losing or repeating the sample', async phase => {
  enable();
  const read = vi.fn(async () => ({ threadId, messages: [message('one', 'finding')] }));
  const sweep = () => createOncallTraceFollowupSweeper(app, { now, read })();
  if (phase === 'final') { await close(); time += 2 * hour; }
  const before = meta();
  const file = join(path, 'events.jsonl');
  const offset = existsSync(file) ? readFileSync(file).length : 0;
  if (phase === 'final') await sweep();
  else await close();
  const line = readFileSync(file).subarray(offset);
  writeFileSync(join(path, 'meta.json'), JSON.stringify({ ...before, pendingAppend: {
    offset, bytes: line.length, sha256: createHash('sha256').update(line).digest('hex'), progress: meta(),
  } }));
  if (phase === 'close') writeFileSync(file, line.subarray(0, 4));
  sessions.init(app);
  await sweep();
  expect(meta().pendingAppend).toBeUndefined();
  expect(events().map(row => row.type)).toEqual(['session_closed', 'thread_followup']);
  expect(read).toHaveBeenCalledTimes(1);
});

it('does not import the same human reply after resume and a second close without a turn', async () => {
  enable();
  const row = message('one', 'finding');
  const read = async () => ({ threadId, messages: [row] });
  const sweep = createOncallTraceFollowupSweeper(app, { now, read });
  await close();
  await sweep();
  const resumed = sessions.reactivateClosedSession(session.sessionId);
  if (!resumed.ok) throw new Error(resumed.error);
  expect(ensureSessionOncallTraceDir({ bot, session: resumed.session, protection })).toBe(path);
  time += hour;
  await close();
  await sweep();
  expect(events().filter(row => row.type === 'thread_followup')).toHaveLength(1);
});

it('honors a shortened final window and retains its own retry budget across a restart', async () => {
  enable({ delayHours: 72 });
  await close();
  const read = vi.fn(async () => ({ threadId, messages: [] }));
  const sweep = createOncallTraceFollowupSweeper(app, { now, read });
  await sweep();
  time += hour;
  enable({ delayHours: 1 });
  read.mockRejectedValueOnce(new Error('offline'));
  await sweep();
  expect(read).toHaveBeenCalledTimes(2);
  await createOncallTraceFollowupSweeper(app, { now, read })();
  expect(read).toHaveBeenCalledTimes(2);
  time += hour;
  await sweep();
  expect(meta().threadFollowup.phase).toBe('done');
});

it('uses the configured bot client and a verified native thread without falling back to a chat scan', async () => {
  enable();
  await close();
  const post = { ...message('post', ''), msg_type: 'post',
    body: { content: JSON.stringify({ content: [[{ tag: 'text', text: 'resolved' }]] }) } };
  const request = vi.spyOn(getBotClient(app), 'request').mockImplementation(async ({ url, params }: any) => {
    if (url.endsWith('/' + root)) {
      return { code: 0, data: { items: [{ message_id: root, chat_id: chat, thread_id: threadId }] } };
    }
    if (params.container_id_type !== 'thread' || params.container_id !== threadId) throw new Error('unexpected scan');
    return { code: 0, data: { items: [post] } };
  });
  await createOncallTraceFollowupSweeper(app, { now })();
  expect(request).toHaveBeenCalledTimes(2);
  expect(JSON.parse(readFileSync(join(path, events().at(-1).artifact), 'utf8')).messages[0].text).toBe('resolved');
  time += 2 * hour;
  request.mockResolvedValue({ code: 0, data: { items: [{ message_id: root, chat_id: 'other', thread_id: threadId }] } });
  await createOncallTraceFollowupSweeper(app, { now })();
  expect(request).toHaveBeenCalledTimes(3);
  expect(meta().threadFollowup.failures).toBe(1);
});

it('does not reimport expired discussion or old duplicate feedback after reactivation', async () => {
  enable();
  bot.defaultOncall!.traceRetentionDays = 7;
  const old = revision('old feedback');
  await recordOncallTraceFeedback(app, delivery, old);
  const row = message('previous', 'old finding');
  const read = async () => ({ threadId, messages: [row] });
  await close();
  await createOncallTraceFollowupSweeper(app, { now, read })();
  expect(events().at(-1).count).toBe(1);
  time += 8 * 24 * hour;
  await expireOncallTraces(bot, sessions.listSessionsStrict(), sessions.getSessionFresh, time);
  expect(meta().expired).toBe(true);
  const resumed = sessions.reactivateClosedSession(session.sessionId);
  if (!resumed.ok) throw new Error(resumed.error);
  expect(ensureSessionOncallTraceDir({ bot, session: resumed.session, protection, now: new Date(time) })).toBe(path);
  await recordOncallTraceFeedback(app, delivery, old, true);
  time += hour;
  await close();
  await collectOncallTraceFollowup(app, session.sessionId, { read, now });
  expect(meta().threadFollowup.phase).toBe('final');
  expect(events().map(row => row.type)).toEqual(['session_closed']);
});

function flatSession() {
  session.scope = 'chat';
  session.lastTurn = { turnId: 'turn', outcome: 'delivered', at: time - 1000 };
  sessions.updateSession(session);
}
function flatMessage(id: string, at: number, text = 'human') {
  return { ...message(id, text, at), root_id: '', thread_id: '' };
}
function startNext(at: number, target = chat) {
  const other = sessions.createSession(target, 'next-root', 'Next', 'group', 'chat');
  other.createdAt = new Date(at).toISOString();
  sessions.updateSession(other);
}

it('never uses the thread permission to read a flat group or backfills after opt-in', async () => {
  flatSession();
  enable();
  const request = vi.spyOn(getBotClient(app), 'request').mockRejectedValue(new Error('unexpected'));
  const hook = vi.fn();
  await close(hook);
  bot.defaultOncall!.traceChatFollowup = parseTraceFollowup({ enabled: true });
  await createOncallTraceFollowupSweeper(app, { now })();
  expect(hook).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
  expect(meta().chatFollowup).toBeUndefined();
});

it('reads only the flat group timeline through the bot client and seals 24 hours after delivery', async () => {
  flatSession();
  const delivered = session.lastTurn!.at;
  bot.defaultOncall!.traceChatFollowup = parseTraceFollowup({ enabled: true });
  const human = flatMessage('flat', time - 1, 'token=hidden-value first');
  const request = vi.spyOn(getBotClient(app), 'request').mockResolvedValue({ code: 0, data: { items: [
    human, message('topic', 'thread'), { ...human, message_id: 'bot', sender: { sender_type: 'app' } },
    { ...human, message_id: 'other', chat_id: 'another' }, flatMessage('old', delivered),
  ] } });
  await close();
  const sweep = createOncallTraceFollowupSweeper(app, { now });
  await sweep();
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0][0].params).toMatchObject({ container_id_type: 'chat', container_id: chat,
    start_time: String(Math.floor(delivered / 1000)), end_time: String(Math.ceil(time / 1000)) });
  const first = events().at(-1);
  expect(first).toMatchObject({ type: 'chat_followup', count: 1, final: false });
  expect(readFileSync(join(path, first.artifact), 'utf8')).not.toContain('hidden-value');
  time = delivered + 24 * hour;
  request.mockResolvedValue({ code: 0, data: { items: [flatMessage('late', time + 1), flatMessage('last', time), human] } });
  await sweep();
  const last = events().at(-1);
  expect(last).toMatchObject({ type: 'chat_followup', count: 1, final: true });
  expect(JSON.parse(readFileSync(join(path, last.artifact), 'utf8')).messages[0].messageId).toBe('last');
  sessions.init(app);
  await createOncallTraceFollowupSweeper(app, { now })();
  expect(request).toHaveBeenCalledTimes(2);
  expect(meta().chatFollowup.phase).toBe('done');
});

it('ends the flat window on the next same-group session even while cached or after restart', async () => {
  flatSession();
  bot.defaultOncall!.traceChatFollowup = parseTraceFollowup({ enabled: true });
  await close();
  const readChat = vi.fn(async () => ({ messages: [] as any[] }));
  const sweep = createOncallTraceFollowupSweeper(app, { now, readChat });
  await sweep();
  time += hour;
  startNext(time, 'another');
  await sweep();
  expect(readChat).toHaveBeenCalledTimes(1);
  startNext(time);
  readChat.mockResolvedValue({ messages: [flatMessage('prior', time - 10), flatMessage('next-root', time - 5),
    flatMessage('new', time - 2), flatMessage('same', time)] });
  await sweep();
  expect(readChat).toHaveBeenLastCalledWith(app, chat, session.lastTurn!.at, time - 1, expect.any(Number));
  const row = events().at(-1);
  expect(row).toMatchObject({ type: 'chat_followup', count: 1, final: true });
  expect(JSON.parse(readFileSync(join(path, row.artifact), 'utf8')).messages[0].messageId).toBe('prior');
  sessions.init(app);
  time += 24 * hour;
  await createOncallTraceFollowupSweeper(app, { now, readChat })();
  expect(readChat).toHaveBeenCalledTimes(2);
});

it('keeps the group window open across another app’s session in the same chat', async () => {
  flatSession();
  bot.defaultOncall!.traceChatFollowup = parseTraceFollowup({ enabled: true });
  await close();
  const other = sessions.createSession(chat, 'other-root', 'Other', 'group', 'chat');
  other.larkAppId = 'cli_other';
  other.createdAt = new Date(time + hour).toISOString();
  sessions.updateSession(other);
  time += 2 * hour;
  const readChat = vi.fn(async () => ({ messages: [flatMessage('later', time - 1)] }));
  await createOncallTraceFollowupSweeper(app, { now, readChat })();
  expect(readChat).toHaveBeenCalledWith(app, chat, session.lastTurn!.at, time, expect.any(Number));
  expect(events().at(-1)).toMatchObject({ type: 'chat_followup', count: 1, final: false });
});

it('discards an in-flight batch when another writer schedules a retry in the same phase', async () => {
  flatSession();
  bot.defaultOncall!.traceChatFollowup = parseTraceFollowup({ enabled: true });
  await close();
  const retry = { ...meta().chatFollowup, failures: 1, nextAt: time + 5 * 60_000 };
  const readChat = vi.fn(async () => {
    await withOncallTraceSupplement({ bot, session, protection, fresh: () => sessions.getSessionFresh(session.sessionId) },
      (_, writer) => writer.save(retry));
    return { messages: [flatMessage('stale', time - 1)] };
  });
  await collectOncallTraceFollowup(app, session.sessionId, { now, readChat });
  expect(meta().chatFollowup).toEqual(retry);
  expect(events().map(row => row.type)).toEqual(['session_closed']);
  expect(existsSync(join(path, 'followups'))).toBe(false);
  await createOncallTraceFollowupSweeper(app, { now, readChat })();
  expect(readChat).toHaveBeenCalledTimes(1);
});

it('rechecks the group cutoff and opt-in after a slow read', async () => {
  flatSession();
  bot.defaultOncall!.traceChatFollowup = parseTraceFollowup({ enabled: true });
  await close();
  const readChat = vi.fn(async () => {
    startNext(time - 50);
    return { messages: [flatMessage('prior', time - 80), flatMessage('new', time - 10)] };
  });
  await collectOncallTraceFollowup(app, session.sessionId, { now, readChat });
  expect(events().at(-1)).toMatchObject({ type: 'chat_followup', count: 1 });
  await collectOncallTraceFollowup(app, session.sessionId, { now, readChat: async () => {
    bot.defaultOncall!.traceChatFollowup = undefined;
    return { messages: [flatMessage('disabled', time - 90)] };
  } });
  expect(events().filter(row => row.type === 'chat_followup')).toHaveLength(1);
  expect(meta().chatFollowup.phase).toBe('final');
});

it('does not scan a flat group without a delivered reply', async () => {
  flatSession();
  session.lastTurn!.outcome = 'no_output';
  sessions.updateSession(session);
  bot.defaultOncall!.traceChatFollowup = parseTraceFollowup({ enabled: true });
  const hook = vi.fn();
  await close(hook);
  const readChat = vi.fn();
  await createOncallTraceFollowupSweeper(app, { now, readChat })();
  expect(hook).not.toHaveBeenCalled();
  expect(readChat).not.toHaveBeenCalled();
  expect(meta().chatFollowup).toBeUndefined();
});

it('never widens the group window on late close, failed read or daemon restart', async () => {
  flatSession();
  bot.defaultOncall!.traceChatFollowup = parseTraceFollowup({ enabled: true });
  const delivered = session.lastTurn!.at;
  time += 30 * hour;
  await close();
  const readChat = vi.fn().mockRejectedValueOnce(new Error('rate limit'))
    .mockResolvedValue({ messages: [flatMessage('last', delivered + hour), flatMessage('late', time - 1)] });
  await createOncallTraceFollowupSweeper(app, { now, readChat })();
  sessions.init(app);
  await createOncallTraceFollowupSweeper(app, { now, readChat })();
  expect(readChat).toHaveBeenCalledTimes(1);
  time += 5 * 60_000;
  await createOncallTraceFollowupSweeper(app, { now, readChat })();
  expect(readChat).toHaveBeenCalledTimes(2);
  expect(readChat).toHaveBeenLastCalledWith(app, chat, delivered, delivered + 24 * hour, expect.any(Number));
  expect(events().at(-1)).toMatchObject({ type: 'chat_followup', final: true, count: 1 });
  expect(meta().chatFollowup.phase).toBe('done');
});

it('withholds a truncated tail when the next group trigger may have fallen off the page', async () => {
  flatSession();
  bot.defaultOncall!.traceChatFollowup = parseTraceFollowup({ enabled: true, maxMessages: 1 });
  await close();
  time += hour;
  startNext(time);
  const request = vi.spyOn(getBotClient(app), 'request').mockResolvedValue({ code: 0, data: { has_more: true,
    page_token: 'next', items: [flatMessage('later', time - 50), flatMessage('earlier', time - 100)] } });
  await createOncallTraceFollowupSweeper(app, { now })();
  expect(request).toHaveBeenCalledTimes(1);
  const row = events().at(-1);
  expect(row).toMatchObject({ type: 'chat_followup', count: 0, truncated: true, final: true });
  expect(JSON.parse(readFileSync(join(path, row.artifact), 'utf8')).messages).toEqual([]);
});

it('counts the flat window from the delivered answer even when the terminal settles later', async () => {
  session.scope = 'chat';
  sessions.updateSession(session);
  bot.defaultOncall!.traceChatFollowup = parseTraceFollowup({ enabled: true });
  const ds = { session, lastMessageAt: time - 1000 } as DaemonSession;
  const sent = time;
  noteFinalOutputReceipt(ds, 'turn', { text: 'answer' }, { now });
  time += 10_000;
  await recordTurnOutcome(ds, { turnId: 'turn', status: 'completed' }, { recoveryHandled: false, isFinalDelivered: () => true, now });
  await recordOncallTraceTurn({ bot, session, protection, turn: { turnId: 'turn', status: 'completed' }, now: new Date(time) });
  expect(session.lastTurn?.at).toBe(time);
  time += hour;
  await close();
  sessions.init(app);
  time = sent + 24 * hour + 60_000;
  await createOncallTraceFollowupSweeper(app, { now, readChat: async () => ({ messages: [
    flatMessage('fast', sent + 5000), flatMessage('late', sent + 24 * hour + 5000),
  ] }) })();
  const row = events().at(-1);
  expect(row).toMatchObject({ type: 'chat_followup', final: true, count: 1 });
  expect(JSON.parse(readFileSync(join(path, row.artifact), 'utf8')).messages[0].messageId).toBe('fast');
});
