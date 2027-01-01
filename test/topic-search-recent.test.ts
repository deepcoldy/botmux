import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveChatNameWithBots, topicSearchCommand, type TopicSearchCommandDeps } from '../src/cli/topic-search.js';
import { chatAppLink, threadAppLink } from '../src/im/lark/lark-hosts.js';
import { createSession, init, updateSession } from '../src/services/session-store.js';
import { OutputDeliveryJournal } from '../src/services/output-delivery-journal.js';
import { outputSnapshot } from '../src/services/universal-output-handoff.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import { writeDeferredTopicBinding } from '../src/core/deferred-topic-binding.js';
import { syncTopicIndex } from '../src/services/topic-search/index-store.js';
import { listRecentTopics } from '../src/services/topic-search/recent.js';

let dataDir: string;
const bots = [{ larkAppId: 'cli_recent_a', name: 'alpha', brand: 'lark' as const }];
const scheduled = 'schedule:task1:01234567-89ab-cdef-0123-456789abcdef';
beforeEach(() => {
  dataDir = mkdtempSync(join(homedir(), 'topic-recent-'));
  vi.stubEnv('SESSION_DATA_DIR', dataDir); vi.stubEnv('BOTMUX_SESSION_ID', '');
  vi.stubEnv('BOTMUX_CHAT_TYPE', ''); vi.stubEnv('BOTMUX_CHAT_ID', ''); vi.stubEnv('BOTMUX_TOPIC_SEARCH', '1');
});
afterEach(() => {
  init('cli_detached', { owner: false }); vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});
function topic(anchor: string, options: { chatId?: string; chatType?: 'group' | 'p2p'; closed?: boolean; scope?: 'thread' | 'chat' } = {}) {
  init('cli_recent_a');
  const session = createSession(options.scope === 'chat' ? anchor : options.chatId ?? 'oc_a', anchor,
    `topic ${anchor}`, options.chatType ?? 'group', options.scope ?? 'thread');
  Object.assign(session, { larkThreadId: `omt_${anchor}`, status: options.closed ? 'closed' : 'active' });
  updateSession(session); init('cli_detached', { owner: false });
  return session;
}
function received(anchor: string, at: number, senderType = 'user') {
  mkdirSync(join(dataDir, 'queues'), { recursive: true });
  appendFileSync(join(dataDir, 'queues', `${anchor}.jsonl`), JSON.stringify({ messageId: `om_in_${anchor}_${at}`,
    rootId: anchor, content: 'message', senderType, createTime: String(at) }) + '\n');
}
function sent(sessionId: string, at: number, turnId?: string, targetRootMessageId?: string) {
  mkdirSync(join(dataDir, 'turn-sends'), { recursive: true });
  appendFileSync(join(dataDir, 'turn-sends', `${sessionId}.jsonl`), JSON.stringify({ messageId: `om_out_${sessionId}_${at}`,
    sentAtMs: at, previewText: 'reply', ...(turnId ? { turnId } : {}), ...(targetRootMessageId ? { targetRootMessageId } : {}) }) + '\n');
}
function journalFinal(session: ReturnType<typeof topic>, at: number, turnId: string) {
  const journal = new OutputDeliveryJournal(dataDir, 'cli_recent_a');
  try {
    const snapshot = outputSnapshot('cli_recent_a', { type: 'final_output', sessionId: session.sessionId,
      turnId, lastUuid: `uuid_${at}`, content: `final ${session.rootMessageId}` }, at);
    const record = journal.accept(snapshot, { kind: 'im', context: { target: { mode: 'thread', rootMessageId: session.rootMessageId } },
      chatId: session.chatId, chatType: 'group' });
    if (!journal.claim(record.id, 'test') || !journal.complete(record.id, 'test', {
      status: 'delivered', messageId: `om_final_${session.rootMessageId}_${at}`,
    })) throw new Error('failed to settle journal fixture');
  } finally { journal.close(); }
}
const list = (request: Parameters<typeof listRecentTopics>[1] = {}) => listRecentTopics(dataDir, request, bots);
const anchors = (request: Parameters<typeof listRecentTopics>[1] = {}) => list(request).results.map(item => item.anchor);
async function command(args: string[], deps: TopicSearchCommandDeps = {}) {
  let out = ''; let err = '';
  const code = await topicSearchCommand(['recent', ...args], { out: text => { out += text; }, err: text => { err += text; } }, deps);
  return { code, out, err };
}

describe('indexed recent topics', () => {
  it('orders old topics by indexed inbound or bot replies and counts topics without a session', async () => {
    const old = topic('om_old'); sent(old.sessionId, 1_000, 'normal'); received('om_old', 8_000);
    sent(topic('om_bot').sessionId, 7_000, 'normal');
    topic('om_inbound'); received('om_inbound', 6_000, 'bot'); received('om_orphan', 9_000);
    await syncTopicIndex(dataDir);
    expect(list().results.map(item => [item.anchor, item.lastUpdatedAt, item.lastUpdateSource]))
      .toEqual([['om_old', 8_000, 'human'], ['om_bot', 7_000, 'bot'], ['om_inbound', 6_000, 'bot']]);
    expect(list().summary.topicsWithoutSession).toBe(1);
  });
  it('filters scheduled replies before calculating the last update, including closed sessions', async () => {
    const only = topic('om_only'); sent(only.sessionId, 9_000, scheduled);
    const mixed = topic('om_mixed', { closed: true }); received('om_mixed', 5_000);
    sent(mixed.sessionId, 10_000, scheduled);
    await syncTopicIndex(dataDir);
    expect(anchors()).toEqual(['om_mixed', 'om_only']);
    expect(list({ excludeScheduled: true }).results).toMatchObject([{ anchor: 'om_mixed', lastUpdatedAt: 5_000, status: 'closed' }]);
    expect(anchors({ excludeScheduled: true })).toEqual(['om_mixed']);
  });
  it('filters scheduled output-journal finals without turn-send markers', async () => {
    const only = topic('om_journal_only');
    const mixed = topic('om_journal_mixed'); received('om_journal_mixed', 5_000);
    journalFinal(only, 9_000, scheduled);
    journalFinal(mixed, 10_000, 'schedule:task1:11234567-89ab-cdef-0123-456789abcdef');
    await syncTopicIndex(dataDir);
    expect(anchors()).toEqual(['om_journal_mixed', 'om_journal_only']);
    expect(list({ excludeScheduled: true }).results).toMatchObject([
      { anchor: 'om_journal_mixed', lastUpdatedAt: 5_000 },
    ]);
  });
  it('collects scheduled final markers beyond the first output-journal page', async () => {
    const target = topic('om_journal_paged');
    journalFinal(target, 9_000, scheduled);
    const db = openDatabaseSyncOrThrow(join(dataDir, 'output-delivery-journals', 'cli_recent_a.db'));
    try {
      const insert = db.prepare("INSERT INTO outputs(id,session_id,turn_id,value,state,created_at,updated_at) VALUES(?,?,?,?,'pending',0,?)");
      const value = JSON.stringify({ output: { content: 'pending' }, sink: { kind: 'im', chatId: 'oc_a' } });
      db.exec('BEGIN');
      for (let i = 0; i < 2_000; i++) insert.run(`pending_${i}`, target.sessionId, 'normal', value, i);
      db.exec('COMMIT');
    } finally { db.close(); }
    await syncTopicIndex(dataDir);
    expect(anchors()).toEqual(['om_journal_paged']);
    expect(anchors({ excludeScheduled: true })).toEqual([]);
  });
  it('resolves materialized deferred new topics and links to the real native thread', async () => {
    init('cli_recent_a');
    const session = createSession('oc_a', 'om_real_root', 'deferred new topic', 'group', 'chat');
    session.deferredScheduleRun = { taskId: 'task1', turnId: scheduled,
      routingAnchor: 'schedule-run:task1:run1', createdAt: new Date(0).toISOString() };
    updateSession(session); init('cli_detached', { owner: false });
    writeDeferredTopicBinding(dataDir, { sessionId: session.sessionId, turnId: scheduled, chatId: 'oc_a',
      larkAppId: 'cli_recent_a', routingAnchor: 'schedule-run:task1:run1', rootMessageId: 'om_real_root',
      threadId: 'omt_real_root', createdAt: new Date(1_000).toISOString() });
    sent(session.sessionId, 3_000, 'normal', 'om_real_root');
    await syncTopicIndex(dataDir);
    expect(list()).toMatchObject({ results: [{ anchor: 'om_real_root', title: 'deferred new topic', scope: 'thread',
      link: threadAppLink('oc_a', 'omt_real_root', 'lark') }], summary: { topicsWithoutSession: 0 } });
  });
  it('retains a reply with no turnId and counts only displayed topics whose latest update is uncertain', async () => {
    const missing = topic('om_missing'); received('om_missing', 1_000);
    sent(missing.sessionId, 3_000, scheduled); sent(missing.sessionId, 4_000);
    const newer = topic('om_newer'); sent(newer.sessionId, 2_000); received('om_newer', 5_000);
    const scheduledTopic = topic('om_schedule'); sent(scheduledTopic.sessionId, 6_000, scheduled);
    await syncTopicIndex(dataDir);
    const result = list({ excludeScheduled: true });
    expect(result.results.map(x => [x.anchor, x.lastUpdatedAt])).toEqual([['om_newer', 5_000], ['om_missing', 4_000]]);
    expect(result.summary).toMatchObject({ unknownTurnIdTopics: 1, unknownTurnIdTopicsTotal: 1 });
    expect(list({ excludeScheduled: true, limit: 1 }).summary).toMatchObject({ unknownTurnIdTopics: 0, unknownTurnIdTopicsTotal: 1 });
  });
  it('keeps indexed inbound messages even when the same message id also has a scheduled send marker', async () => {
    const session = topic('om_inbound_scheduled_id'); sent(session.sessionId, 4_000, scheduled);
    mkdirSync(join(dataDir, 'queues'), { recursive: true });
    appendFileSync(join(dataDir, 'queues', 'om_inbound_scheduled_id.jsonl'), JSON.stringify({
      messageId: `om_out_${session.sessionId}_4000`, content: 'received', senderType: 'bot', createTime: '5000',
    }) + '\n');
    await syncTopicIndex(dataDir);
    expect(list({ excludeScheduled: true }).results).toMatchObject([{ anchor: 'om_inbound_scheduled_id', lastUpdatedAt: 5_000 }]);
  });
  it('filters on the latest time before sorting and limiting 30/50', async () => {
    for (let i = 1; i <= 60; i++) { topic(`om_t${i}`); received(`om_t${i}`, i * 1_000); }
    await syncTopicIndex(dataDir);
    expect(list().results).toHaveLength(30);
    expect(list({ limit: 50 }).results).toHaveLength(50);
    expect(list({ limit: 100 }).summary.totalTopics).toBe(60);
    expect(list({ since: 10_000, until: 55_000, limit: 30 })).toMatchObject({ results: { length: 30 }, summary: { totalTopics: 46 } });
    expect(anchors({ since: 10_000, until: 55_000, limit: 50 })[0]).toBe('om_t55');
    expect(anchors({ since: 56_000, limit: 50 })).toHaveLength(5);
  });
  it('keeps a topic updated both inside and after the requested time range', async () => {
    topic('om_history'); received('om_history', 1_000); received('om_history', 4_000); received('om_history', 8_000);
    topic('om_other'); received('om_other', 3_000);
    await syncTopicIndex(dataDir);
    expect(list({ since: 2_000, until: 5_000 }).results.map(x => [x.anchor, x.lastUpdatedAt]))
      .toEqual([['om_history', 4_000], ['om_other', 3_000]]);
    expect(list({ until: 3_000 }).results.map(x => [x.anchor, x.lastUpdatedAt]))
      .toEqual([['om_other', 3_000], ['om_history', 1_000]]);
  });
  it('uses the most recently active session title when several sessions share a topic', async () => {
    const older = topic('om_shared'); const newer = topic('om_shared');
    init('cli_recent_a');
    Object.assign(older, { title: '旧标题', lastMessageAt: new Date(2_000).toISOString() });
    Object.assign(newer, { title: '新标题', lastMessageAt: new Date(9_000).toISOString() });
    updateSession(older); updateSession(newer); init('cli_detached', { owner: false });
    received('om_shared', 3_000); await syncTopicIndex(dataDir);
    expect(list().results).toMatchObject([{ anchor: 'om_shared', title: '新标题' }]);
  });
  it('hides private and unknown chat types unless requested', async () => {
    const dm = topic('oc_dm', { scope: 'chat', chatType: 'p2p' }); sent(dm.sessionId, 3_000, 'normal');
    const unknown = topic('om_unknown'); init('cli_recent_a'); unknown.chatType = undefined; updateSession(unknown); init('cli_detached', { owner: false });
    received('om_unknown', 4_000); received('om_group', 2_000); topic('om_group');
    await syncTopicIndex(dataDir);
    expect(anchors()).toEqual(['om_group']);
    expect(list().summary.hiddenPrivateTopics).toBe(2);
    expect(anchors({ includePrivate: true })).toEqual(['om_unknown', 'oc_dm', 'om_group']);
  });
  it('reports damaged scheduled markers while keeping the readable indexed results', async () => {
    const t = topic('om_topic'); received('om_topic', 2_000); sent(t.sessionId, 3_000, 'normal');
    await syncTopicIndex(dataDir);
    appendFileSync(join(dataDir, 'turn-sends', `${t.sessionId}.jsonl`), '{bad\n');
    expect(list({ excludeScheduled: true })).toMatchObject({ results: [{ anchor: 'om_topic' }],
      summary: { notes: expect.arrayContaining(['send_markers_malformed:1']) } });
  });
  it('uses only the index without scheduled filtering and keeps normalized titles and links', async () => {
    const thread = topic('om_thread'); init('cli_recent_a');
    thread.title = `A\n${'长'.repeat(100)}`; updateSession(thread); init('cli_detached', { owner: false });
    sent(thread.sessionId, 3_000, 'normal');
    topic('oc_whole', { scope: 'chat' }); received('oc_whole', 2_000);
    await syncTopicIndex(dataDir);
    rmSync(join(dataDir, 'turn-sends'), { recursive: true });
    const [first, second] = list().results;
    expect(first.title).not.toContain('\n');
    expect(Array.from(first.title)).toHaveLength(80);
    expect(first.link).toBe(threadAppLink('oc_a', 'omt_om_thread', 'lark'));
    expect(second.link).toBe(chatAppLink('oc_whole', 'lark'));
  });
});

describe('topic recent command', () => {
  it('tries other bot identities when the first cannot read the group name', async () => {
    topic('om_a1'); received('om_a1', 2_000);
    topic('om_a2'); received('om_a2', 3_000);
    await syncTopicIndex(dataDir);
    const lookup = vi.fn(async (appId: string) => {
      if (appId === 'first') return null;
      if (appId === 'second') throw new Error('no permission');
      return 'resolved';
    });
    const result = await command([], { resolveChatName: chatId =>
      resolveChatNameWithBots(chatId, ['first', 'second', 'third', 'unused'], lookup) });
    expect(result.code, result.err).toBe(0);
    expect(JSON.parse(result.out).results.map((x: { chatName: string }) => x.chatName)).toEqual(['resolved', 'resolved']);
    expect(lookup.mock.calls).toEqual([['first', 'oc_a'], ['second', 'oc_a'], ['third', 'oc_a']]);
    expect(await resolveChatNameWithBots('oc_b', ['first'], lookup)).toBeNull();
  });
  it('defaults to current group, supports all groups, private context, and one name lookup per group', async () => {
    topic('om_a1', { chatId: 'oc_a' }); received('om_a1', 2_000);
    topic('om_a2', { chatId: 'oc_a' }); received('om_a2', 2_500);
    topic('om_b', { chatId: 'oc_b' }); received('om_b', 3_000);
    await syncTopicIndex(dataDir);
    vi.stubEnv('BOTMUX_CHAT_TYPE', 'group'); vi.stubEnv('BOTMUX_CHAT_ID', 'oc_a');
    const resolveChatName = vi.fn(async () => 'group');
    expect(JSON.parse((await command([], { resolveChatName })).out).results).toHaveLength(2);
    expect(resolveChatName).toHaveBeenCalledExactlyOnceWith('oc_a');
    expect(JSON.parse((await command(['--all-chats'])).out).results).toHaveLength(3);
    vi.stubEnv('BOTMUX_CHAT_TYPE', 'p2p');
    expect(JSON.parse((await command([])).out).results).toHaveLength(3);
    vi.stubEnv('BOTMUX_CHAT_TYPE', 'group'); vi.stubEnv('BOTMUX_CHAT_ID', '');
    expect((await command([])).code).toBe(4);
  });
  it('only reports incomplete results for actual missing information', async () => {
    topic('om_a'); sent((topic('om_b')).sessionId, 3_000, 'normal'); received('om_a', 2_000);
    await syncTopicIndex(dataDir);
    const result = await command(['--format', 'text'], { resolveChatName: async () => 'group' });
    expect(result.code, result.err).toBe(0);
    expect(result.out).not.toContain('结果可能不完整');
    expect(result.out).not.toContain('已隐藏 0');
    expect(result.out).not.toContain('可能为定时任务');
  });
  it('matches search behavior for absent, stale, and disabled index', async () => {
    expect((await command([])).code).toBe(4);
    topic('om_topic'); received('om_topic', 2_000); await syncTopicIndex(dataDir);
    received('om_topic', 3_000);
    const stale = await command([]);
    expect(stale.code, stale.err).toBe(0);
    expect(JSON.parse(stale.out).index.stale).toBe(true);
    vi.stubEnv('BOTMUX_TOPIC_SEARCH', '0');
    expect((await command([])).code).toBe(4);
  });
  it('rejects invalid or duplicate options', async () => {
    for (const args of [['word'], ['--limit', '0'], ['--limit', '101'], ['--limit', '1.5'],
      ['--limit'], ['--limit', '1', '--limit', '2'], ['--format', 'xml'], ['--since', 'bad'],
      ['--since', '2027-01-02', '--until', '2027-01-01'], ['--all-chats', '--all-chats'],
      ['--exclude-scheduled', '--exclude-scheduled'], ['--bot', 'x'], ['--include-p2p', '--include-p2p']]) {
      expect((await command(args)).code, args.join(' ')).toBe(2);
    }
  });
});
