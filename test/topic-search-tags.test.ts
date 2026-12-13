import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openTopicIndex, syncTopicIndex } from '../src/services/topic-search/index-store.js';
import { listRelatedTopicsByTag, parseTopicQuery, searchTopics } from '../src/services/topic-search/query.js';
import { parseTopicArguments } from '../src/cli/topic-search.js';
import { createSession, init, updateSession, updateSessionTag } from '../src/services/session-store.js';
import type { Session } from '../src/types.js';
import type { SessionTagState } from '../src/services/session-tag-config.js';
import { createIndexerScheduler, type IndexerSchedulerOptions } from '../src/services/topic-search/indexer-scheduler.js';

let dataDir: string;
const bots = [{ larkAppId: 'app_tags', name: 'tags', brand: 'lark' as const }];

beforeEach(() => {
  dataDir = mkdtempSync(join(homedir(), 'topic-tags-'));
  vi.stubEnv('SESSION_DATA_DIR', dataDir);
});

afterEach(() => {
  init('cli_detached', { owner: false });
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});

function tagState(path: string[], seq = 1): SessionTagState {
  return {
    nonce: 'nonce', messageId: 'om_card', options: { options: [], toggles: [] },
    selection: { path, toggles: {} }, seq, submittedSeq: seq, sentAt: '2026-01-01T00:00:00.000Z',
  };
}

function topic(anchor: string, options: {
  path?: string[]; activeAt?: number; app?: string; owner?: string; title?: string;
} = {}): Session {
  const app = options.app ?? 'app_tags';
  init(app);
  const session = createSession('oc_chat', anchor, options.title ?? `title ${anchor}`, 'group', 'thread');
  session.lastMessageAt = new Date(options.activeAt ?? 1000).toISOString();
  session.assistantOwnerOpenId = options.owner;
  updateSession(session);
  if (options.path) updateSessionTag(session.sessionId, () => tagState(options.path!));
  init('cli_detached', { owner: false });
  return session;
}

describe('topic tag schema and synchronization', () => {
  it('migrates a v4 index to current schema, recreates both STRICT tag tables, and keeps identity validation fail-closed', async () => {
    topic('om_old', { path: ['proj-a'] });
    await syncTopicIndex(dataDir);
    const old = openTopicIndex(dataDir);
    old.exec('DROP TABLE topic_tags; DROP TABLE session_tags; PRAGMA user_version=4');
    old.close();

    const migrated = openTopicIndex(dataDir);
    try {
      expect(migrated.prepare('PRAGMA user_version').get()).toMatchObject({ user_version: 6 });
      for (const table of ['session_tags', 'topic_tags']) {
        expect(migrated.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table)).toMatchObject({ name: table });
      }
    } finally { migrated.close(); }

    const foreign = openTopicIndex(dataDir);
    foreign.exec('CREATE TABLE unexpected(value TEXT)');
    foreign.close();
    expect(() => openTopicIndex(dataDir)).toThrow('unknown_topic_index_table');
  });

  it('skips malformed persisted tag shapes without aborting other sessions or sources', async () => {
    topic('om_good', { path: ['proj-a'] });
    const nullSelection = topic('om_null');
    const badMember = topic('om_member');
    init('app_tags');
    updateSessionTag(nullSelection.sessionId, () => ({ selection: null } as any));
    updateSessionTag(badMember.sessionId, () => tagState(['proj-a', 42] as any));
    init('cli_detached', { owner: false });
    mkdirSync(join(dataDir, 'queues'), { recursive: true });
    writeFileSync(join(dataDir, 'queues/om_queue.jsonl'), JSON.stringify({
      messageId: 'om_queue_message', content: 'queue needle', createTime: 1000,
    }) + '\n');

    await expect(syncTopicIndex(dataDir)).resolves.toMatchObject({ stopped: false });
    expect(searchTopics(dataDir, { tag: 'proj-a' }, bots).results.map(result => result.anchor)).toEqual(['om_good']);
    expect(searchTopics(dataDir, { query: 'queue needle' }, bots).results.map(result => result.anchor)).toEqual(['om_queue']);
  });

  it('indexes normalized hierarchy prefixes, exact paths, metadata, and tag removal', async () => {
    const own = topic('om_child', { path: [' proj-a ', 'mod-cache'], title: 'child title' });
    topic('om_parent', { path: ['proj-a'] });
    topic('om_lookalike', { path: ['proj-alpha'] });
    await syncTopicIndex(dataDir);

    const prefixed = searchTopics(dataDir, { tag: ' proj-a ' }, bots).results;
    expect(prefixed.map(result => result.anchor).sort()).toEqual(['om_child', 'om_parent']);
    expect(prefixed.find(result => result.anchor === 'om_child')?.tag).toEqual({
      path: ['proj-a', 'mod-cache'], normalizedPath: 'proj-a/mod-cache',
    });
    expect(prefixed.every(result => result.hits.count === 0)).toBe(true);
    expect(searchTopics(dataDir, { tag: 'proj-a', exactTag: true }, bots).results.map(result => result.anchor)).toEqual(['om_parent']);
    expect(searchTopics(dataDir, { tag: 'proj-a', excludeAnchor: 'om_parent' }, bots).results.map(result => result.anchor)).toEqual(['om_child']);

    init('app_tags');
    updateSessionTag(own.sessionId, () => undefined);
    init('cli_detached', { owner: false });
    await syncTopicIndex(dataDir, { paths: ['session-stores/app_tags/sessions.db'] });
    expect(searchTopics(dataDir, { tag: 'proj-a/mod-cache' }, bots).results).toEqual([]);
  });
});

describe('topic tag query and visibility', () => {
  it('accepts tag-only CLI searches, combines keywords, and rejects an empty request clearly', async () => {
    expect(parseTopicArguments(['search', '--tag', 'proj-a', '--exact-tag', '--exclude-anchor', 'om_self'])).toMatchObject({
      command: 'search', request: { query: [], tag: 'proj-a', exactTag: true, excludeAnchor: 'om_self' },
    });
    expect(parseTopicQuery({ tag: 'proj-a' })).toMatchObject({ query: '', terms: [], tag: 'proj-a' });
    expect(() => parseTopicArguments(['search'])).toThrow('关键词或 --tag');
    expect(() => parseTopicQuery({ exactTag: true })).toThrow();

    topic('om_old', { path: ['proj-a'], activeAt: 1000 });
    topic('om_new', { path: ['proj-a', 'mod-cache'], activeAt: 3000 });
    topic('om_other', { path: ['proj-b'], activeAt: 2000 });
    await syncTopicIndex(dataDir);
    expect(searchTopics(dataDir, { tag: 'proj-a' }, bots).results.map(result => result.anchor)).toEqual(['om_new', 'om_old']);
    expect(searchTopics(dataDir, { tag: 'proj-a', since: 2000, until: 3000 }, bots).results.map(result => result.anchor)).toEqual(['om_new']);
    expect(searchTopics(dataDir, { query: 'title om_old', tag: 'proj-a' }, bots).results.map(result => result.anchor)).toEqual(['om_old']);
    expect(listRelatedTopicsByTag(dataDir, { tag: 'proj-a', excludeAnchor: 'om_new' }, bots).map(result => result.anchor)).toEqual(['om_old']);
  });

  it('intersects tag anchors with visible sessions and assistant ownership before ranking', async () => {
    const visible = topic('om_visible', { path: ['proj-a'], owner: 'ou_owner_a', activeAt: 1000 });
    topic('om_hidden_user', { path: ['proj-a'], owner: 'ou_owner_b', activeAt: 3000 });
    topic('om_hidden_group', { path: ['proj-a'], app: 'app_other', activeAt: 2000 });
    await syncTopicIndex(dataDir);

    const options = {
      visibleSessionIds: new Set([visible.sessionId]),
      assistantMode: true,
      assistantOwnerOpenId: 'ou_owner_a',
    };
    expect(searchTopics(dataDir, { tag: 'proj-a' }, bots, options).results.map(result => result.anchor)).toEqual(['om_visible']);
    expect(searchTopics(dataDir, { tag: 'proj-a' }, bots, { ...options, visibleSessionIds: new Set() }).results).toEqual([]);
    expect(searchTopics(dataDir, { tag: 'proj-a' }, bots, { ...options, assistantOwnerOpenId: undefined }).results).toEqual([]);
    expect(searchTopics(dataDir, { tag: 'proj-a' }, bots, { ...options, assistantOwnerOpenId: 'ou_owner_b' }).results).toEqual([]);
  });

  it('overlays newer in-memory tag state before the session store and index catch up', async () => {
    const own = topic('om_live', { activeAt: 1000 });
    await syncTopicIndex(dataDir);
    expect(searchTopics(dataDir, { tag: 'proj-a' }, bots).results).toEqual([]);
    const live = { ...own, sessionTag: tagState(['proj-a', 'fresh'], 2) };
    expect(listRelatedTopicsByTag(dataDir, { tag: 'proj-a' }, bots, { liveSessions: [live] })
      .map(result => result.anchor)).toEqual(['om_live']);
  });

  it('removes stale live matches after a tag move, clear, or anchor change', async () => {
    const own = topic('om_old_anchor', { path: ['proj-old'], activeAt: 2000 });
    topic('om_sibling', { path: ['proj-old'], activeAt: 1000 });
    await syncTopicIndex(dataDir);
    const moved = { ...own, rootMessageId: 'om_new_anchor', sessionTag: tagState(['proj-new'], 2) };
    expect(searchTopics(dataDir, { tag: 'proj-old' }, bots, { liveSessions: [moved] })
      .results.map(result => result.anchor)).toEqual(['om_sibling']);
    expect(searchTopics(dataDir, { tag: 'proj-new' }, bots, { liveSessions: [moved] })
      .results.map(result => result.anchor)).toEqual(['om_new_anchor']);
    const cleared = { ...moved, sessionTag: undefined };
    expect(searchTopics(dataDir, { tag: 'proj-new' }, bots, { liveSessions: [cleared] }).results).toEqual([]);
    expect(searchTopics(dataDir, { tag: 'proj-old' }, bots, { liveSessions: [cleared] })
      .results.map(result => result.anchor)).toEqual(['om_sibling']);
  });

  it('binds the summary tag metadata to the queried tag when one anchor has differently tagged sessions', async () => {
    topic('om_shared', { path: ['proj-b'], activeAt: 1000 });
    topic('om_shared', { path: ['proj-c'], activeAt: 5000 });
    await syncTopicIndex(dataDir);

    const byB = searchTopics(dataDir, { tag: 'proj-b' }, bots).results;
    expect(byB.map(result => result.anchor)).toEqual(['om_shared']);
    expect(byB[0]?.tag).toEqual({ path: ['proj-b'], normalizedPath: 'proj-b' });

    const byC = searchTopics(dataDir, { tag: 'proj-c' }, bots).results;
    expect(byC.map(result => result.anchor)).toEqual(['om_shared']);
    expect(byC[0]?.tag).toEqual({ path: ['proj-c'], normalizedPath: 'proj-c' });

    const byExactB = searchTopics(dataDir, { tag: 'proj-b', exactTag: true }, bots).results;
    expect(byExactB[0]?.tag?.normalizedPath).toBe('proj-b');
  });

  it('applies --exclude-anchor to plain keyword searches through the same request path as the CLI', async () => {
    mkdirSync(join(dataDir, 'queues'), { recursive: true });
    writeFileSync(join(dataDir, 'queues/om_keep.jsonl'), JSON.stringify({ messageId: 'm_keep', content: 'exclneedle keep topic', createTime: 1000 }) + '\n');
    writeFileSync(join(dataDir, 'queues/om_drop.jsonl'), JSON.stringify({ messageId: 'm_drop', content: 'exclneedle drop topic', createTime: 2000 }) + '\n');
    await syncTopicIndex(dataDir);

    const baseline = searchTopics(dataDir, { query: 'exclneedle' }, bots).results.map(result => result.anchor);
    expect(baseline.sort()).toEqual(['om_drop', 'om_keep']);

    const excluded = searchTopics(dataDir, { query: 'exclneedle', excludeAnchor: 'om_drop' }, bots).results
      .map(result => result.anchor);
    expect(excluded).toEqual(['om_keep']);

    const parsed = parseTopicArguments(['search', 'exclneedle', '--exclude-anchor', 'om_drop', '--format', 'json']);
    expect(parsed.command).toBe('search');
    if (parsed.command === 'search') {
      const viaCliRequest = searchTopics(dataDir, parsed.request, bots).results.map(result => result.anchor);
      expect(viaCliRequest).toEqual(['om_keep']);
    }
  });
});

describe('session store watch scheduling', () => {
  it('watches each sessions.db and WAL, coalesces changes for two seconds, and never watches the index itself', async () => {
    vi.useFakeTimers();
    const changes = new Map<string, (name?: string) => void>();
    const sync = vi.fn<IndexerSchedulerOptions['sync']>().mockResolvedValue(undefined);
    const scheduler = createIndexerScheduler({
      clock: { setTimeout: (callback, delay) => setTimeout(callback, delay), clearTimeout: timer => clearTimeout(timer) },
      listDirectories: path => path === 'session-stores' ? ['app_tags'] : [],
      watch(path, changed) {
        changes.set(path, changed);
        return { close: () => changes.delete(path) };
      },
      sync, onError: vi.fn(), parentPid: 42, readParentPid: () => 42, onParentLost: vi.fn(),
    });
    scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(changes.has('session-stores/app_tags')).toBe(true);
    changes.get('session-stores/app_tags')?.('sessions.db-wal');
    changes.get('session-stores/app_tags')?.('sessions.db');
    await vi.advanceTimersByTimeAsync(1999);
    expect(sync).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sync).toHaveBeenCalledTimes(2);
    expect(sync.mock.calls[1][0].paths).toEqual(['session-stores/app_tags/sessions.db']);
    expect([...changes.keys()].some(path => path.includes('topic-search'))).toBe(false);
    await scheduler.stop();
  });
});
