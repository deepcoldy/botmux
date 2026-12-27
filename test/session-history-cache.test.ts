import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DAEMON_HISTORY_DISK_MAX_BYTES,
  DAEMON_HISTORY_DISK_MAX_SESSION_BYTES,
  DAEMON_HISTORY_MEMORY_MAX_BYTES,
  DAEMON_HISTORY_TTL_MS,
  DaemonSessionHistoryCache,
} from '../src/dashboard/session-history-cache.js';
import type {
  SessionHistorySessionRecord,
  StructuredHistoryMessage,
} from '../src/dashboard/session-history-structured.js';
import { PROTECTED_RESULT_PLACEHOLDER, PROTECTED_TITLE_PREFIX, ProtectedResultStore, type ProtectedResultContext } from '../src/services/protected-result-store.js';
import { config } from '../src/config.js';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';

const directories: string[] = [];
function tempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'botmux-history-cache-'));
  directories.push(directory);
  return directory;
}

function session(id: string): SessionHistorySessionRecord {
  return {
    sessionId: id,
    larkAppId: 'cli_history',
    chatId: `oc_${id}`,
    rootMessageId: `om_root_${id}`,
    scope: 'thread',
    ownerOpenId: 'ou_owner',
  };
}

function text(id: string, content = id): StructuredHistoryMessage {
  return {
    messageId: id,
    senderId: 'ou_fixture',
    msgType: 'text',
    senderType: 'user',
    content,
    createTime: 1,
    parts: [{ type: 'text', text: content }],
  };
}

function cacheFile(directory: string, sessionId: string): string {
  return join(directory, `${createHash('sha256').update(sessionId).digest('hex')}.json`);
}

function writeSnapshot(directory: string, current: SessionHistorySessionRecord, messages: unknown[]): string {
  const file = cacheFile(directory, current.sessionId);
  writeFileSync(file, JSON.stringify({
    version: 1,
    savedAt: Date.now(),
    binding: {
      sessionId: current.sessionId,
      larkAppId: 'cli_history',
      chatId: current.chatId,
      rootMessageId: current.rootMessageId,
      scope: current.scope,
    },
    messages,
  }), { mode: 0o600 });
  return file;
}

async function waitForFile(path: string): Promise<void> {
  await vi.waitFor(() => expect(existsSync(path)).toBe(true), { timeout: 5_000, interval: 5 });
}

afterEach(() => {
  if (vi.isFakeTimers()) vi.clearAllTimers();
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true });
  vi.useRealTimers();
});

describe('daemon session-history memory and persistent cache', () => {
  it('keeps only the latest fifty structured messages and strips volatile fields', async () => {
    const directory = tempDirectory();
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 0 });
    const current = session('s-latest');
    const messages = Array.from({ length: 60 }, (_, index) => ({
      ...text(`om_${index}`),
      reactions: [{ emojiType: 'OK', count: 1 }],
      children: [text('om_child')],
    }));
    expect(cache.store(current, 'cli_history', { ownerOpenId: 'ou_owner', messages })).toBe(true);
    const cached = await cache.read(current, 'cli_history');
    expect(cached?.cacheHit).toBe(true);
    expect(cached?.hasMore).toBe(false);
    const retained = cached?.messages as StructuredHistoryMessage[];
    expect(retained).toHaveLength(50);
    expect(retained[0]?.messageId).toBe('om_10');
    expect(retained[0]?.reactions).toBeUndefined();
    expect(retained[0]?.children).toBeUndefined();
    await waitForFile(cacheFile(directory, current.sessionId));
    expect(cache.memoryByteSize).toBeLessThanOrEqual(DAEMON_HISTORY_MEMORY_MAX_BYTES);
  });

  it('debounces to the newest atomic snapshot, omits inline binary/oversized cards, and enforces 24h TTL', async () => {
    let now = 100_000;
    const directory = tempDirectory();
    const options = { directory, now: () => now, writeDebounceMs: 20 };
    const cache = new DaemonSessionHistoryCache(options);
    const current = session('s-atomic');
    cache.store(current, 'cli_history', { messages: [text('om_old', 'old-value')] });
    cache.store(current, 'cli_history', {
      messages: [{
        ...text('om_new', 'new-value'),
        card: {
          schema: '2.0',
          elements: [{ content: 'x'.repeat(40 * 1024), dataBase64: 'not-persisted' }],
        },
        parts: [{ type: 'image', imageKey: 'img_key_only' }],
      }],
    });
    const file = cacheFile(directory, current.sessionId);
    await waitForFile(file);
    const raw = readFileSync(file, 'utf8');
    expect(raw).toContain('new-value');
    expect(raw).not.toContain('old-value');
    expect(raw).not.toContain('dataBase64');
    expect(raw).not.toContain('not-persisted');

    // A fresh instance proves this is disk recovery, not the in-memory hit.
    const recovered = new DaemonSessionHistoryCache(options);
    const cached = await recovered.read(current, 'cli_history');
    expect((cached?.messages as StructuredHistoryMessage[])[0]?.content).toBe('new-value');
    expect((cached?.messages as StructuredHistoryMessage[])[0]?.card).toBeUndefined();

    now += DAEMON_HISTORY_TTL_MS + 1;
    expect(await recovered.read(current, 'cli_history')).toBeUndefined();
    expect(existsSync(file)).toBe(false);
  });

  it('enforces the real 256 KiB per-session file limit by dropping oldest messages', async () => {
    const directory = tempDirectory();
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 0 });
    const current = session('s-session-cap');
    const messages = Array.from({ length: 50 }, (_, index) => text(`om_${index}`, 'x'.repeat(10_000)));
    cache.store(current, 'cli_history', { messages });
    const file = cacheFile(directory, current.sessionId);
    await waitForFile(file);
    expect(statSync(file).size).toBeLessThanOrEqual(DAEMON_HISTORY_DISK_MAX_SESSION_BYTES);
    const cached = await cache.read(current, 'cli_history');
    expect((cached?.messages as StructuredHistoryMessage[]).length).toBeLessThan(50);
    expect((cached?.messages as StructuredHistoryMessage[]).at(-1)?.messageId).toBe('om_49');
  });

  it('deletes a syntactically valid snapshot with malformed nested parts instead of serving it', async () => {
    const directory = tempDirectory();
    const current = session('s-corrupt-parts');
    const file = writeSnapshot(directory, current, [{ ...text('om_bad'), parts: [null] }]);
    const cache = new DaemonSessionHistoryCache({ directory });
    expect(await cache.read(current, 'cli_history')).toBeUndefined();
    expect(existsSync(file)).toBe(false);
  });

  it('never serves a snapshot across app/chat/root bindings and removes the mismatched file', async () => {
    const directory = tempDirectory();
    const current = session('s-binding-iso');
    const file = writeSnapshot(directory, current, [text('om_secret')]);
    const cache = new DaemonSessionHistoryCache({ directory });

    // Same session id, different app: the on-disk binding must not be reused.
    expect(await cache.read(current, 'cli_other_app')).toBeUndefined();
    expect(existsSync(file)).toBe(false);

    // A fresh file with the right name but a different chat/root binding is
    // likewise rejected and purged.
    const otherChat = { ...current, chatId: 'oc_other_chat' };
    const file2 = writeSnapshot(directory, current, [text('om_secret_2')]);
    const cache2 = new DaemonSessionHistoryCache({ directory });
    expect(await cache2.read(otherChat, 'cli_history')).toBeUndefined();
    expect(existsSync(file2)).toBe(false);

    const otherRoot = { ...current, rootMessageId: 'om_root_other' };
    const file3 = writeSnapshot(directory, current, [text('om_secret_3')]);
    const cache3 = new DaemonSessionHistoryCache({ directory });
    expect(await cache3.read(otherRoot, 'cli_history')).toBeUndefined();
    expect(existsSync(file3)).toBe(false);
  });

  it('removes a snapshot whose file name does not hash its bound session id during index', async () => {
    const directory = tempDirectory();
    const bound = session('s-bound-real');
    // Content is bound to s-bound-real but stored under s-bound-other's hash.
    const misplaced = cacheFile(directory, 's-bound-other');
    writeSnapshot(directory, bound, [text('om_misplaced')]);
    // writeSnapshot names the file after `current`; rename it to the other hash.
    const correctlyNamed = cacheFile(directory, bound.sessionId);
    renameSync(correctlyNamed, misplaced);

    const cache = new DaemonSessionHistoryCache({ directory });
    expect(await cache.read(bound, 'cli_history')).toBeUndefined();
    expect(existsSync(misplaced)).toBe(false);
  });

  it('rejects a scope mismatch and does not serve a memory entry across app bindings', async () => {
    const directory = tempDirectory();
    const thread = session('s-scope-mem');
    const chatScoped = { ...thread, scope: 'chat' as const };
    const scopeFile = writeSnapshot(directory, chatScoped, [text('om_scope')]);
    const diskCache = new DaemonSessionHistoryCache({ directory });
    // Same app/chat/root but thread vs chat scope must not match.
    expect(await diskCache.read(thread, 'cli_history')).toBeUndefined();
    expect(existsSync(scopeFile)).toBe(false);

    // Memory path: a store under app A is served to app A but not app B.
    const memCache = new DaemonSessionHistoryCache({ directory: tempDirectory(), writeDebounceMs: 60_000 });
    memCache.store(thread, 'cli_history', { messages: [text('om_mem_a')] });
    const own = await memCache.read(thread, 'cli_history');
    expect((own?.messages as StructuredHistoryMessage[])[0]?.messageId).toBe('om_mem_a');
    expect(await memCache.read(thread, 'cli_other_app')).toBeUndefined();
  });

  it('does not let a late disk read overwrite a newer memory store', async () => {
    vi.useFakeTimers();
    const directory = tempDirectory();
    const current = session('s-late-read');
    const file = writeSnapshot(directory, current, [text('om_old')]);
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 60_000 });
    const originalReadFile = fs.readFile;
    let matchingReads = 0;
    let markStarted!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const readSpy = vi.spyOn(fs, 'readFile').mockImplementation((async (path: any, ...args: any[]) => {
      if (String(path) === file) {
        matchingReads += 1;
        if (matchingReads === 1) {
          markStarted();
          await gate;
        }
      }
      return originalReadFile(path, ...args);
    }) as any);
    try {
      const pending = cache.read(current, 'cli_history');
      await started;
      cache.store(current, 'cli_history', { messages: [text('om_new')] });
      const during = await cache.read(current, 'cli_history');
      expect((during?.messages as StructuredHistoryMessage[])[0]?.messageId).toBe('om_new');
      release();
      await pending;
      const after = await cache.read(current, 'cli_history');
      expect((after?.messages as StructuredHistoryMessage[])[0]?.messageId).toBe('om_new');
    } finally {
      release?.();
      readSpy.mockRestore();
    }
  });

  it('serializes live incremental writes and preserves a concurrent newer tail across remote replacement', async () => {
    const directory = tempDirectory();
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 60_000 });
    const current = session('s-live-merge');
    cache.store(current, 'cli_history', { messages: [{ ...text('om_base'), createTime: 1 }] });

    const merged = await Promise.all([
      cache.mergeMessages(current, 'cli_history', { messages: [{ ...text('om_second'), createTime: 2 }] }),
      cache.mergeMessages(current, 'cli_history', { messages: [{ ...text('om_third'), createTime: 3 }] }),
    ]);
    expect(merged).toEqual([true, true]);
    expect(((await cache.read(current, 'cli_history'))?.messages as StructuredHistoryMessage[])
      .map(message => message.messageId))
      .toEqual(['om_base', 'om_second', 'om_third']);

    // A slower Feishu page contains only its original baseline. The two messages
    // observed while it was in flight are newer and must survive that write.
    await cache.storeRemote(current, 'cli_history', {
      messages: [{ ...text('om_base', 'remote-base'), createTime: 1 }],
    });
    const afterRemote = await cache.read(current, 'cli_history');
    expect((afterRemote?.messages as StructuredHistoryMessage[]).map(message => message.messageId))
      .toEqual(['om_base', 'om_second', 'om_third']);
    expect((afterRemote?.messages as StructuredHistoryMessage[])[0]?.content).toBe('remote-base');

    await cache.patchMessage(current, 'cli_history', 'om_second', message => ({ ...message, deleted: true }));
    expect(((await cache.read(current, 'cli_history'))?.messages as StructuredHistoryMessage[])[1]?.deleted).toBe(true);

    await cache.patchMessage(current, 'cli_history', 'om_second', message => ({
      ...message, content: 'local-edit', updated: true, updateTime: 5000,
    }));
    await cache.storeRemote(current, 'cli_history', {
      messages: [
        { ...text('om_base', 'remote-base'), createTime: 1, updateTime: 1000 },
        { ...text('om_second', 'stale-remote-edit'), createTime: 2, updated: true, updateTime: 3000 },
      ],
    });
    const afterStaleEdit = (await cache.read(current, 'cli_history'))?.messages as StructuredHistoryMessage[];
    expect(afterStaleEdit[1]).toMatchObject({ content: 'local-edit', deleted: true, updateTime: 5000 });
    expect(afterStaleEdit.map(message => message.messageId)).toEqual(['om_base', 'om_second', 'om_third']);

    expect(await cache.patchMessage(current, 'cli_other_app', 'om_second', message => ({ ...message, deleted: false }))).toBe(false);
  });

  it('reconciles remote replacement against disk-only live entries, including equal-timestamp tails', async () => {
    const directory = tempDirectory();
    const cache = new DaemonSessionHistoryCache({ directory, memoryMaxBytes: 1, writeDebounceMs: 0 });
    const current = session('s-disk-remote');
    cache.store(current, 'cli_history', { messages: [{ ...text('om_base'), createTime: 1000 }] });
    await cache.mergeMessages(current, 'cli_history', {
      messages: [{ ...text('om_live_same_ms'), createTime: 1000 }],
    });
    await vi.waitFor(() => {
      expect(readFileSync(cacheFile(directory, current.sessionId), 'utf8')).toContain('om_live_same_ms');
    });

    await cache.storeRemote(current, 'cli_history', {
      messages: [{ ...text('om_base', 'stale-remote'), createTime: 1000 }],
    });
    await vi.waitFor(async () => {
      const recovered = (await cache.read(current, 'cli_history'))?.messages as StructuredHistoryMessage[];
      expect(recovered.map(message => message.messageId)).toEqual(['om_base', 'om_live_same_ms']);
    });
  });

  it('retains a liveTail message whose createTime is older than the remote newest item', async () => {
    const directory = tempDirectory();
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 60_000 });
    const current = session('s-delayed-tail');
    cache.store(current, 'cli_history', { messages: [{ ...text('om_base'), createTime: 500 }] });
    await cache.mergeMessages(current, 'cli_history', {
      // Delayed live event carries an older timestamp than the remote page's newest.
      messages: [{ ...text('om_delayed'), createTime: 1000 }],
    });
    await cache.storeRemote(current, 'cli_history', {
      messages: [
        { ...text('om_base'), createTime: 500 },
        { ...text('om_remote_new'), createTime: 2000 },
      ],
    });
    const recovered = (await cache.read(current, 'cli_history'))?.messages as StructuredHistoryMessage[];
    expect(recovered.map(message => message.messageId)).toEqual(['om_base', 'om_delayed', 'om_remote_new']);
  });

  it('does not lose an unflushed snapshot when memory eviction and a later increment cancel its timer', async () => {
    const directory = tempDirectory();
    // Tiny memory cap forces the first session out before its debounce flushes.
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 120, memoryMaxBytes: 1200 });
    const current = session('s-evict');
    cache.store(current, 'cli_history', {
      messages: [{ ...text('om_a'), content: 'A1-'.repeat(20), createTime: 1 }],
    });
    for (let i = 0; i < 12; i += 1) {
      const pressure = session(`pressure_${i}`);
      cache.store(pressure, 'cli_history', {
        messages: [{ ...text(`om_p_${i}`), content: `pressure-${i}-`.repeat(20), createTime: 1 }],
      });
    }
    await cache.mergeMessages(current, 'cli_history', {
      messages: [{ ...text('om_b'), content: 'B2', createTime: 2 }],
    });
    // The in-process read must still see A through the unflushed tracking map.
    const immediate = (await cache.read(current, 'cli_history'))?.messages as StructuredHistoryMessage[];
    expect(immediate.map(message => message.messageId)).toEqual(expect.arrayContaining(['om_a', 'om_b']));
    // Eventually the coalesced snapshot is durable with both messages.
    await vi.waitFor(() => {
      const json = readFileSync(cacheFile(directory, current.sessionId), 'utf8');
      expect(json).toContain('om_a');
      expect(json).toContain('om_b');
    }, { timeout: 10_000 });
  });

  it('bounds unflushed tracking when persistence keeps failing', async () => {
    const parent = tempDirectory();
    // A regular file at the directory path makes mkdir/write fail for every store.
    const brokenDirectory = join(parent, 'not-a-directory');
    writeFileSync(brokenDirectory, 'blocker');
    const cache = new DaemonSessionHistoryCache({ directory: brokenDirectory, writeDebounceMs: 10 });
    for (let i = 0; i < 100; i += 1) {
      cache.store(session(`broken_${i}`), 'cli_history', {
        messages: [{ ...text(`om_broken_${i}`), content: 'x'.repeat(40) }],
      });
    }
    await new Promise(resolve => setTimeout(resolve, 700));
    const unflushed = (cache as unknown as { unflushed: Map<string, unknown> }).unflushed;
    expect(unflushed.size).toBeLessThanOrEqual(64);
  }, 20_000);

  it('refreshes unflushed recency when an existing session is updated', () => {
    const directory = tempDirectory();
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 60_000 });
    for (let i = 0; i < 64; i += 1) {
      cache.store(session(`recency_${i}`), 'cli_history', {
        messages: [{ ...text(`om_recency_${i}`), createTime: 1 }],
      });
    }
    // Re-update the oldest inserted key; it must become most-recent, not evicted first.
    cache.store(session('recency_0'), 'cli_history', {
      messages: [{ ...text('om_recency_b'), createTime: 2 }],
    });
    cache.store(session('recency_64'), 'cli_history', {
      messages: [{ ...text('om_recency_64'), createTime: 3 }],
    });
    const unflushed = (cache as unknown as { unflushed: Map<string, unknown> }).unflushed;
    expect(unflushed.has('recency_0')).toBe(true);
    expect(unflushed.size).toBe(64);
  });

  it('does not let a stale invalidation clear a newer card frame', async () => {
    const directory = tempDirectory();
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 60_000 });
    const current = session('s-card-race');
    await cache.mergeMessages(current, 'cli_history', {
      messages: [{
        messageId: 'om_card_race', msgType: 'interactive', content: 'old', createTime: 1,
        card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'old-card' }] } as any,
      }],
    });
    const invalidation = cache.invalidateCard(current, 'cli_history', 'om_card_race');
    // A synchronous newer valid frame lands while the async invalidation is parked.
    cache.patchCachedMessage(current, 'cli_history', 'om_card_race', message => ({
      ...message,
      card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'new-card' }] } as any,
    }));
    await invalidation;
    const recovered = (await cache.read(current, 'cli_history'))?.messages as StructuredHistoryMessage[];
    expect(JSON.stringify(recovered.find(m => m.messageId === 'om_card_race')?.card)).toContain('new-card');
  });

  it('drops an ancient edited liveTail when reconciling the newest page floor', async () => {
    const directory = tempDirectory();
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 60_000 });
    const current = session('s-ancient');
    await cache.mergeMessages(current, 'cli_history', {
      messages: [{ messageId: 'om_ancient', msgType: 'text', content: 'ancient edit', createTime: 1, updated: true }],
    });
    const page = Array.from({ length: 25 }, (_, i) => ({
      messageId: `om_page_${i}`, msgType: 'text', content: `p${i}`, createTime: 100 + i,
    }));
    await cache.storeRemote(current, 'cli_history', { messages: page as unknown as StructuredHistoryMessage[] });
    await cache.storeRemote(current, 'cli_history', { messages: page as unknown as StructuredHistoryMessage[] });
    const ids = ((await cache.read(current, 'cli_history'))?.messages as StructuredHistoryMessage[]).map(m => m.messageId);
    expect(ids).not.toContain('om_ancient');
  });

  it('keeps a liveTail message without createTime when reconciling the page floor', async () => {
    const directory = tempDirectory();
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 60_000 });
    const current = session('s-no-time');
    await cache.mergeMessages(current, 'cli_history', {
      messages: [{ messageId: 'om_no_time', msgType: 'text', content: 'live without time' }],
    });
    await cache.storeRemote(current, 'cli_history', {
      messages: [{ messageId: 'om_remote', msgType: 'text', content: 'remote', createTime: 100 }],
    });
    const ids = ((await cache.read(current, 'cli_history'))?.messages as StructuredHistoryMessage[]).map(m => m.messageId);
    expect(ids).toContain('om_no_time');
  });

  it('preserves liveTail when an oversized message is reduced to a summary', async () => {
    const directory = tempDirectory();
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 60_000 });
    const current = session('s-big-summary');
    await cache.mergeMessages(current, 'cli_history', {
      messages: [{ messageId: 'om_big', msgType: 'text', content: 'x'.repeat(40_000), createTime: 500 }],
    });
    // An OLD remote page (timestamps below the live message) that omits the big one.
    await cache.storeRemote(current, 'cli_history', {
      messages: [{ messageId: 'om_old_base', msgType: 'text', content: 'base', createTime: 100 }],
    });
    const ids = ((await cache.read(current, 'cli_history'))?.messages as StructuredHistoryMessage[]).map(m => m.messageId);
    expect(ids).toContain('om_big');
  });

  it('canonically collapses a protected row so no nested resource/reference secret survives', async () => {
    const directory = tempDirectory();
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 60_000 });
    const current = session('s-protected-canonical');
    const secret = 'SERVER_SECRET_5623';
    const residue = {
      messageId: 'om_sec1',
      senderId: 'ou_a',
      senderType: 'user',
      senderName: 'Alice',
      msgType: 'interactive',
      content: `${secret} old body`,
      createTime: 100,
      updateTime: 9000,
      protectedRedacted: true,
      parentId: 'om_parent_secret',
      rootId: 'om_root_secret',
      threadId: 'om_thread_secret',
      mentions: [{ id: 'ou_mention', name: secret }],
      card: { schema: '2.0', elements: [{ tag: 'markdown', content: `${secret} card` }] },
      parts: [
        { type: 'text', text: secret },
        { type: 'paragraph', children: [
          { type: 'text', text: `${secret} nested` },
          { type: 'image', imageKey: 'img_secret_key' },
        ] },
        { type: 'image', imageKey: 'img_top_key' },
        { type: 'file', fileKey: 'file_secret_key', fileName: 'secret.pdf' },
        { type: 'quote', parentId: 'om_quote_secret' },
        { type: 'merge_forward', messageId: 'om_merge_secret', title: secret },
        { type: 'card', card: { schema: '2.0' }, fallbackText: `${secret} fallback` },
      ],
    } as unknown as StructuredHistoryMessage;

    await cache.storeRemote(current, 'cli_history', { messages: [residue] });
    const read = (await cache.read(current, 'cli_history'))?.messages as StructuredHistoryMessage[];
    const row = read.find(m => m.messageId === 'om_sec1')!;
    expect(row).toBeTruthy();
    expect(row.protectedRedacted).toBe(true);
    expect(row.content).toBe(PROTECTED_RESULT_PLACEHOLDER);
    expect(row.msgType).toBe('text');
    expect(row.card).toBeUndefined();
    expect(row.parentId).toBeUndefined();
    expect(row.rootId).toBeUndefined();
    expect(row.threadId).toBeUndefined();
    expect(row.parts).toEqual([{ type: 'text', text: PROTECTED_RESULT_PLACEHOLDER }]);
    const serialized = JSON.stringify(row);
    for (const leak of [secret, 'img_secret_key', 'img_top_key', 'file_secret_key', 'om_parent_secret',
      'om_root_secret', 'om_thread_secret', 'om_quote_secret', 'om_merge_secret']) {
      expect(serialized).not.toContain(leak);
    }
  });

  it('drops protected ids from deferred card hydration so no raw card is re-fetched', async () => {
    const directory = tempDirectory();
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 60_000 });
    const current = session('s-protected-deferred');
    await cache.storeRemote(current, 'cli_history', {
      messages: [{
        messageId: 'om_pd', msgType: 'interactive', content: 'SECRET_CARD', createTime: 100,
        protectedRedacted: true,
        card: { schema: '2.0' } as any,
        parts: [{ type: 'text', text: 'SECRET_CARD' }],
      }],
      deferredCardIds: ['om_pd'],
    });
    const snapshot = await cache.read(current, 'cli_history');
    expect(snapshot?.deferredCardIds ?? []).not.toContain('om_pd');
  });

  it('drops a stale full card when a strictly newer remote revision lacks a full card and stays deferred', async () => {
    const directory = tempDirectory();
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 60_000 });
    const current = session('s-card-edit-newer');
    // v1: full card at updateTime 100, resolved (not deferred).
    await cache.mergeMessages(current, 'cli_history', {
      messages: [{
        messageId: 'om_card_edit', msgType: 'interactive', content: 'v1', createTime: 100, updateTime: 100,
        card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'V1_FULL_CARD' }] },
        parts: [{ type: 'card', card: { schema: '2.0' }, fallbackText: 'v1' }],
      }],
    });
    // v2: strictly newer (200), unresolved and no card; route lists it deferred.
    await cache.storeRemote(current, 'cli_history', {
      messages: [{
        messageId: 'om_card_edit', msgType: 'interactive', content: 'v2', createTime: 100, updateTime: 200,
      }],
      deferredCardIds: ['om_card_edit'],
    });
    const snap = await cache.read(current, 'cli_history');
    const row = (snap?.messages as StructuredHistoryMessage[]).find(m => m.messageId === 'om_card_edit')!;
    expect(row.card).toBeUndefined();
    expect(JSON.stringify(row)).not.toContain('V1_FULL_CARD');
    expect(snap?.deferredCardIds ?? []).toContain('om_card_edit');
  });

  it('lets a versioned simplified remote edit replace a versionless local full card', async () => {
    const directory = tempDirectory();
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 60_000 });
    const current = session('s-card-versionless');
    // Local full card with NO updateTime.
    await cache.mergeMessages(current, 'cli_history', {
      messages: [{
        messageId: 'om_vless', msgType: 'interactive', content: 'v1', createTime: 100,
        card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'VERSIONLESS_STALE' }] },
      }],
    });
    // Remote edit carries updateTime but only a simplified card.
    await cache.storeRemote(current, 'cli_history', {
      messages: [{
        messageId: 'om_vless', msgType: 'interactive', content: 'v2', createTime: 100, updateTime: 2000,
        card: { schema: 'simplified' },
      }],
      deferredCardIds: ['om_vless'],
    });
    const row = ((await cache.read(current, 'cli_history'))?.messages as StructuredHistoryMessage[])
      .find(m => m.messageId === 'om_vless')!;
    expect(JSON.stringify(row)).not.toContain('VERSIONLESS_STALE');
    expect(row.card?.schema).not.toBe('2.0');
    expect(row.updateTime).toBe(2000);
    expect((await cache.read(current, 'cli_history'))?.deferredCardIds).toContain('om_vless');
  });

  it('does not let a slow remote page roll back a newer local CardKit frame (cardFence baseline)', async () => {
    const directory = tempDirectory();
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 60_000 });
    const current = session('s-fence-rollback');
    await cache.mergeMessages(current, 'cli_history', {
      messages: [{
        messageId: 'om_fence', msgType: 'interactive', content: 'v1', createTime: 100, updateTime: 100,
        card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'ORIGINAL_CARD' }] },
      }],
    });
    // Baseline captured at remote-request start (before the frame lands).
    const baseline = await cache.captureCardFenceBaseline(current, 'cli_history');
    // A live CardKit frame lands locally and advances the per-message fence.
    cache.patchCachedMessage(current, 'cli_history', 'om_fence', message => ({
      ...message,
      card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'LOCAL_NEW_FRAME' }] },
    }));
    // A slow in-flight remote page carries a numerically newer but causally stale card.
    await cache.storeRemote(current, 'cli_history', {
      messages: [{
        messageId: 'om_fence', msgType: 'interactive', content: 'v2', createTime: 100, updateTime: 200,
        card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'STALE_REMOTE_CARD' }] },
      }],
    }, { cardFenceBaseline: baseline });
    const row = ((await cache.read(current, 'cli_history'))?.messages as StructuredHistoryMessage[])
      .find(m => m.messageId === 'om_fence')!;
    expect(JSON.stringify(row.card)).toContain('LOCAL_NEW_FRAME');
    expect(JSON.stringify(row.card)).not.toContain('STALE_REMOTE_CARD');
    expect(row.cardFence).toBeGreaterThan(0);
  });

  it('lets a genuine authoritative remote edit yield the fence when no frame raced the request', async () => {
    const directory = tempDirectory();
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 60_000 });
    const current = session('s-fence-yield');
    await cache.mergeMessages(current, 'cli_history', {
      messages: [{
        messageId: 'om_yield', msgType: 'interactive', content: 'v1', createTime: 100, updateTime: 100,
        card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'LOCAL_STALE' }] },
      }],
    });
    cache.patchCachedMessage(current, 'cli_history', 'om_yield', message => ({
      ...message,
      card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'LOCAL_STALE_FRAME' }] },
    }));
    // Direct authoritative remote write with no in-flight baseline -> remote wins.
    await cache.storeRemote(current, 'cli_history', {
      messages: [{
        messageId: 'om_yield', msgType: 'interactive', content: 'v2', createTime: 100, updateTime: 200,
        card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'REMOTE_NEWER_EDIT' }] },
      }],
    });
    const row = ((await cache.read(current, 'cli_history'))?.messages as StructuredHistoryMessage[])
      .find(m => m.messageId === 'om_yield')!;
    expect(JSON.stringify(row.card)).toContain('REMOTE_NEWER_EDIT');
    expect(JSON.stringify(row.card)).not.toContain('LOCAL_STALE_FRAME');
  });

  it('keeps deleted on a protected row when a later protected projection omits it', async () => {
    const directory = tempDirectory();
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 60_000 });
    const current = session('s-prot-deleted-merge');
    await cache.mergeMessages(current, 'cli_history', {
      messages: [{
        messageId: 'om_pd', msgType: 'text', content: PROTECTED_RESULT_PLACEHOLDER, createTime: 1,
        updateTime: 100, protectedRedacted: true, deleted: true,
        parts: [{ type: 'text', text: PROTECTED_RESULT_PLACEHOLDER }],
      }],
    });
    // Fresh protected title-only remote without the deleted flag.
    await cache.storeRemote(current, 'cli_history', {
      messages: [{
        messageId: 'om_pd', msgType: 'text', content: `${PROTECTED_TITLE_PREFIX} New Title`,
        createTime: 1, updateTime: 200, protectedRedacted: true,
        parts: [{ type: 'text', text: `${PROTECTED_TITLE_PREFIX} New Title` }],
      }],
    });
    const row = ((await cache.read(current, 'cli_history'))?.messages as StructuredHistoryMessage[])
      .find(m => m.messageId === 'om_pd')!;
    expect(row.deleted).toBe(true);
    expect(row.protectedRedacted).toBe(true);
    expect(row.content).toContain('New Title');
  });

  it('atomically flushes the protected fold to disk before collapseToProtected resolves (no-sleep restart)', async () => {
    const directory = tempDirectory();
    const current = session('s-collapse-durable');
    const secret = 'COLLAPSE_DISK_SECRET_5623';
    const file = cacheFile(directory, current.sessionId);
    const rawMessage = {
      messageId: 'om_collapse_raw', msgType: 'interactive', content: 'card', createTime: 100,
      card: { schema: '2.0', elements: [{ tag: 'markdown', content: secret }] },
    };
    // 1) Durably persist the RAW snapshot first.
    const seeder = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 0 });
    seeder.store(current, 'cli_history', { messages: [rawMessage] });
    await vi.waitFor(() => expect(readFileSync(file, 'utf8')).toContain(secret), { timeout: 5_000, interval: 5 });

    // 2) Fold on a cache whose debounce is very long: the fold must NOT rely on
    //    the timer; collapseToProtected itself must flush atomically.
    const folder = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 60_000 });
    const folded = await folder.collapseToProtected(current, 'cli_history', 'om_collapse_raw');
    expect(folded).toBe(true);

    // 3) No sleep: the on-disk file and a brand-new cache must already be safe.
    expect(readFileSync(file, 'utf8')).not.toContain(secret);
    const restarted = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 60_000 });
    const snap = await restarted.read(current, 'cli_history');
    const row = (snap?.messages as StructuredHistoryMessage[] | undefined)
      ?.find(m => m.messageId === 'om_collapse_raw');
    expect(row).toBeTruthy();
    expect(JSON.stringify(row)).not.toContain(secret);
    expect(row?.protectedRedacted).toBe(true);
  });

  it('does not let a pre-fence older page clear an active fence mask', async () => {
    const directory = tempDirectory();
    const current = session('s-fence-stale');
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 60_000 });
    // Raw v100 cached before the fence.
    await cache.storeRemote(current, 'cli_history', {
      messages: [{ messageId: 'om_fs', msgType: 'text', content: 'PRE_FENCE_RAW_SECRET', createTime: 100, updateTime: 100 }],
    });
    // Fence mask at v200.
    await cache.storeRemote(current, 'cli_history', {
      messages: [{ messageId: 'om_fs', msgType: 'text', content: '[mask]', createTime: 100, updateTime: 200, protectionFence: true }],
    });
    // Replay the stale pre-fence v100 page (the route would pass fenceActive
    // too; the version guard alone must already reject the older page).
    await cache.storeRemote(current, 'cli_history', {
      messages: [{ messageId: 'om_fs', msgType: 'text', content: 'PRE_FENCE_RAW_SECRET', createTime: 100, updateTime: 100 }],
    }, { fenceActive: true });
    let row = ((await cache.read(current, 'cli_history'))?.messages as StructuredHistoryMessage[]).find(m => m.messageId === 'om_fs')!;
    expect(row.content).not.toContain('PRE_FENCE_RAW_SECRET');
    expect(row.protectionFence).toBe(true);

    // An equal-version page is still blocked while the fence is active.
    await cache.storeRemote(current, 'cli_history', {
      messages: [{ messageId: 'om_fs', msgType: 'text', content: 'PRE_FENCE_RAW_SECRET', createTime: 100, updateTime: 200 }],
    }, { fenceActive: true });
    row = ((await cache.read(current, 'cli_history'))?.messages as StructuredHistoryMessage[]).find(m => m.messageId === 'om_fs')!;
    expect(row.content).not.toContain('PRE_FENCE_RAW_SECRET');

    // Once the fence is inactive, an equal/newer authoritative page clears it.
    await cache.storeRemote(current, 'cli_history', {
      messages: [{ messageId: 'om_fs', msgType: 'text', content: 'POST_FENCE_PUBLIC', createTime: 100, updateTime: 200 }],
    }, { fenceActive: false });
    row = ((await cache.read(current, 'cli_history'))?.messages as StructuredHistoryMessage[]).find(m => m.messageId === 'om_fs')!;
    expect(row.content).toContain('POST_FENCE_PUBLIC');
    expect(row.protectionFence).toBeUndefined();
  });

  it('preserves a full card for an equal-version remote simplified projection (positive control)', async () => {
    const directory = tempDirectory();
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 60_000 });
    const current = session('s-card-samever');
    await cache.mergeMessages(current, 'cli_history', {
      messages: [{
        messageId: 'om_card_same', msgType: 'interactive', content: 'v1', createTime: 100, updateTime: 100, updated: true,
        card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'FULL_KEEP' }] },
      }],
    });
    await cache.storeRemote(current, 'cli_history', {
      messages: [{
        messageId: 'om_card_same', msgType: 'interactive', content: 'v1', createTime: 100, updateTime: 100, updated: true,
        card: { schema: 'simplified' },
      }],
    });
    const row = ((await cache.read(current, 'cli_history'))?.messages as StructuredHistoryMessage[])
      .find(m => m.messageId === 'om_card_same')!;
    expect(row.card?.schema).toBe('2.0');
    expect(JSON.stringify(row.card)).toContain('FULL_KEEP');
  });

  it('preserves a redactor-approved title-only projection but collapses other flagged content', async () => {
    const directory = tempDirectory();
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 60_000 });
    const current = session('s-title-only');
    const title = `${PROTECTED_TITLE_PREFIX} Permitted Daily Title`;
    await cache.storeRemote(current, 'cli_history', {
      messages: [{
        messageId: 'om_title', msgType: 'text', content: title, createTime: 100, updateTime: 200,
        protectedRedacted: true, parts: [{ type: 'text', text: title }],
      }],
    });
    const row = ((await cache.read(current, 'cli_history'))?.messages as StructuredHistoryMessage[])
      .find(m => m.messageId === 'om_title')!;
    expect(row.content).toBe(title);
    expect(row.parts).toEqual([{ type: 'text', text: title }]);

    // A flagged row whose content is NOT the approved title prefix stays masked.
    const other = session('s-title-dirty');
    await cache.storeRemote(other, 'cli_history', {
      messages: [{
        messageId: 'om_dirty', msgType: 'text', content: 'raw-looking secret', createTime: 1,
        protectedRedacted: true,
      }],
    });
    const dirty = ((await cache.read(other, 'cli_history'))?.messages as StructuredHistoryMessage[])
      .find(m => m.messageId === 'om_dirty')!;
    expect(dirty.content).toBe(PROTECTED_RESULT_PLACEHOLDER);
  });

  it('drops a recalled card id from deferredCardIds so it cannot re-hydrate', async () => {
    const directory = tempDirectory();
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 60_000 });
    const current = session('s-recall-deferred');
    await cache.storeRemote(current, 'cli_history', {
      messages: [{
        messageId: 'om_recall_card', msgType: 'interactive', content: 'card', createTime: 100,
      }],
      deferredCardIds: ['om_recall_card'],
    });
    expect((await cache.read(current, 'cli_history'))?.deferredCardIds).toContain('om_recall_card');
    // Recall patch marks the row deleted (the live recall path).
    await cache.patchMessage(current, 'cli_history', 'om_recall_card', message => ({
      ...message, deleted: true, parts: [{ type: 'system', text: '此消息已撤回' }],
    }));
    const snap = await cache.read(current, 'cli_history');
    expect(snap?.deferredCardIds ?? []).not.toContain('om_recall_card');
    const row = (snap?.messages as StructuredHistoryMessage[]).find(m => m.messageId === 'om_recall_card')!;
    expect(row.deleted).toBe(true);
  });

  it('keeps a protected liveTail row when a stale older remote page arrives', async () => {
    const directory = tempDirectory();
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 60_000 });
    const current = session('s-protected-tail');
    await cache.mergeMessages(current, 'cli_history', {
      messages: [{
        messageId: 'om_prot_tail', senderId: 'ou_a', msgType: 'text', senderType: 'user',
        content: PROTECTED_RESULT_PLACEHOLDER, createTime: 2000, updateTime: 2000,
        protectedRedacted: true, parts: [{ type: 'text', text: PROTECTED_RESULT_PLACEHOLDER }],
      }],
    });
    // A stale latest page whose floor (1000) is below the protected tail (2000).
    await cache.storeRemote(current, 'cli_history', {
      messages: [{ messageId: 'om_old_base', msgType: 'text', content: 'base', createTime: 1000 }],
    });
    const rows = (await cache.read(current, 'cli_history'))?.messages as StructuredHistoryMessage[];
    const prot = rows.find(m => m.messageId === 'om_prot_tail');
    expect(prot).toBeTruthy();
    expect(prot?.protectedRedacted).toBe(true);
    expect(prot?.content).toBe(PROTECTED_RESULT_PLACEHOLDER);
  });

  it('keeps a protected row sticky against a higher-version unflagged live merge', async () => {
    const directory = tempDirectory();
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 60_000 });
    const current = session('s-protected-sticky');
    await cache.mergeMessages(current, 'cli_history', {
      messages: [{
        messageId: 'om_sticky', senderId: 'ou_a', msgType: 'text', senderType: 'user',
        content: PROTECTED_RESULT_PLACEHOLDER, createTime: 100, updateTime: 1000,
        protectedRedacted: true, parts: [{ type: 'text', text: PROTECTED_RESULT_PLACEHOLDER }],
      }],
    });
    // A later unflagged observation claims a much newer updateTime and carries the secret.
    await cache.mergeMessages(current, 'cli_history', {
      messages: [{
        messageId: 'om_sticky', senderId: 'ou_a', msgType: 'text', senderType: 'user',
        content: 'STICKY_RESURRECT_SECRET_5623', createTime: 100, updateTime: 9999,
        parts: [{ type: 'text', text: 'STICKY_RESURRECT_SECRET_5623' }],
      }],
    });
    const row = ((await cache.read(current, 'cli_history'))?.messages as StructuredHistoryMessage[])
      .find(m => m.messageId === 'om_sticky')!;
    expect(row.protectedRedacted).toBe(true);
    expect(row.content).toBe(PROTECTED_RESULT_PLACEHOLDER);
    expect(JSON.stringify(row)).not.toContain('STICKY_RESURRECT_SECRET_5623');
  });

  it('applies a cold recall tombstone to a later in-flight remote page', async () => {
    const directory = tempDirectory();
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 60_000 });
    const current = session('s-cold-recall');
    // Recall observed while the message is absent from the cache.
    cache.rememberRecall('om_cold_recall', 5000);
    // An in-flight remote page (started before the recall) lands afterwards with no deleted flag.
    await cache.storeRemote(current, 'cli_history', {
      messages: [{
        messageId: 'om_cold_recall', msgType: 'text', content: 'RESURRECTED_BY_PAGE_5623',
        createTime: 100, updateTime: 4000,
      }],
    });
    const row = ((await cache.read(current, 'cli_history'))?.messages as StructuredHistoryMessage[])
      .find(m => m.messageId === 'om_cold_recall')!;
    expect(row.deleted).toBe(true);
    expect(JSON.stringify(row)).not.toContain('RESURRECTED_BY_PAGE_5623');
  });

  it('preserves the established content contract for an already-deleted recall projection', async () => {
    const directory = tempDirectory();
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 60_000 });
    const current = session('s-recall-content-contract');
    cache.rememberRecall('om_contract', 5000);
    // The live recall path keeps the edited content with deleted:true (existing contract).
    await cache.mergeMessages(current, 'cli_history', {
      messages: [{
        messageId: 'om_contract', msgType: 'text', content: 'edited a', createTime: 100,
        deleted: true, parts: [{ type: 'system', text: '此消息已撤回' }],
      }],
    });
    const row = ((await cache.read(current, 'cli_history'))?.messages as StructuredHistoryMessage[])
      .find(m => m.messageId === 'om_contract')!;
    expect(row.deleted).toBe(true);
    expect(row.content).toBe('edited a');
  });

  it('holds real disk usage at 16 MiB and daemon memory at 8 MiB under sustained writes', async () => {
    const directory = tempDirectory();
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 0 });
    const messages = Array.from({ length: 50 }, (_, index) => text(`om_${index}`, 'x'.repeat(5_000)));
    for (let index = 0; index < 65; index += 1) {
      const current = session(`s-global-${index}`);
      cache.store(current, 'cli_history', { messages });
      await waitForFile(cacheFile(directory, current.sessionId));
      if (index === 63) {
        // Promote the oldest-written entry through a real disk read. The next
        // write must evict s-global-1 rather than this recently used session.
        expect(await cache.read(session('s-global-0'), 'cli_history')).toBeDefined();
      }
    }
    const files = readdirSync(directory).filter(name => /^[a-f0-9]{64}\.json$/.test(name));
    const totalBytes = files.reduce((sum, name) => sum + statSync(join(directory, name)).size, 0);
    expect(totalBytes).toBeLessThanOrEqual(DAEMON_HISTORY_DISK_MAX_BYTES);
    expect(files.length).toBeLessThanOrEqual(64);
    expect(cache.memoryByteSize).toBeLessThanOrEqual(DAEMON_HISTORY_MEMORY_MAX_BYTES);

    const recovered = new DaemonSessionHistoryCache({ directory });
    expect(await recovered.read(session('s-global-64'), 'cli_history')).toBeDefined();
    expect(await recovered.read(session('s-global-0'), 'cli_history')).toBeDefined();
    expect(await recovered.read(session('s-global-1'), 'cli_history')).toBeUndefined();
  }, 20_000);

  it('fails closed when the quarantine marker access returns a non-ENOENT error', async () => {
    const directory = tempDirectory();
    const current = session('s-r19-eacces');
    // A real raw snapshot exists; without fail-closed marker handling it would be served.
    writeSnapshot(directory, current, [{ messageId: 'om_eacces', msgType: 'text', content: 'EACCES_RAW_SECRET', createTime: 1 }]);
    const cache = new DaemonSessionHistoryCache({ directory });
    const marker = join(directory, `${createHash('sha256').update(current.sessionId).digest('hex')}.json.quarantined`);
    writeFileSync(marker, '{}');
    const accessSpy = vi.spyOn(fs, 'access').mockRejectedValue(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
    try {
      const snap = await cache.read(current, 'cli_history');
      expect(snap).toBeUndefined();
    } finally {
      accessSpy.mockRestore();
    }
  });

  it('blocks a real new-process restart from serving raw content when the ledger protects the message', async () => {
    const directory = tempDirectory();
    const current = session('s-r19-sub');
    writeSnapshot(directory, current, [{
      messageId: 'om_r19_sub', msgType: 'interactive', content: 'card', createTime: 1,
      card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'RESTART_LEDGER_SECRET' }] },
    }]);
    // Durable protection ledger in the canonical data dir the subprocess reads.
    const store = new ProtectedResultStore(config.session.dataDir);
    const ctx: ProtectedResultContext = {
      appId: 'cli_history', pluginId: 'test', sessionId: current.sessionId,
      turnId: 'om_r19_turn', ownerUnionId: 'on_owner', chatId: current.chatId,
    };
    store.begin(ctx, 'receipt_r19', 'a'.repeat(64));
    store.update(ctx, 'receipt_r19', { message: { messageId: 'om_r19_sub', kind: 'primary' } });
    store.update(ctx, 'receipt_r19', { status: 'delivered' });

    const output = await new Promise<string>((resolve, reject) => {
      const child = spawnTsEvalWithRepoImports(
        `
        const { DaemonSessionHistoryCache } = await import('./src/dashboard/session-history-cache.js');
        const cache = new DaemonSessionHistoryCache({ directory: process.env.R19_CACHE_DIR });
        const snap = await cache.read({
          sessionId: process.env.R19_SESSION_ID, larkAppId: 'cli_history',
          chatId: 'oc_s-r19-sub', rootMessageId: 'om_root_s-r19-sub', scope: 'thread',
        }, 'cli_history');
        console.log('R19CHILD ' + JSON.stringify(snap ?? null));
        `,
        { env: { ...process.env, R19_CACHE_DIR: directory, R19_SESSION_ID: current.sessionId } },
      );
      let stdout = '';
      let stderr = '';
      child.stdout?.on('data', chunk => { stdout += String(chunk); });
      child.stderr?.on('data', chunk => { stderr += String(chunk); });
      child.on('error', reject);
      child.on('close', code => (code === 0 ? resolve(stdout) : reject(new Error(`child exit ${code}: ${stderr}`))));
    });
    expect(output).not.toContain('RESTART_LEDGER_SECRET');
    expect(output).toContain('R19CHILD null');
  }, 30_000);

  it('blocks a disk carrier message whose own id is unregistered but card embeds a protected resource', async () => {
    const directory = tempDirectory();
    const current = session('s-r20-carrier');
    const resourceKey = 'file_r20_carrier_secret_key';
    // Authoritative durable protection for the resource in the canonical ledger.
    const store = new ProtectedResultStore(config.session.dataDir);
    const ctx: ProtectedResultContext = {
      appId: 'cli_history', pluginId: 'test', sessionId: current.sessionId,
      turnId: 'om_r20_turn', ownerUnionId: 'on_owner', chatId: current.chatId,
    };
    store.begin(ctx, 'receipt_r20', 'b'.repeat(64));
    store.update(ctx, 'receipt_r20', { message: { messageId: 'om_r20_primary', kind: 'primary' } });
    store.update(ctx, 'receipt_r20', { resource: resourceKey });
    store.update(ctx, 'receipt_r20', { status: 'delivered' });

    // Carrier id is NOT registered; only its card carries the protected resource.
    writeSnapshot(directory, current, [{
      messageId: 'om_carrier', msgType: 'interactive', content: 'card', createTime: 1,
      card: { schema: '2.0', elements: [{ tag: 'img', img_key: resourceKey }] },
    }]);
    const cache = new DaemonSessionHistoryCache({ directory });
    const snap = await cache.read(current, 'cli_history');
    expect(snap).toBeUndefined();
  });

  it('subtracts moved bytes from diskBytes on rename quarantine so recovery writes can persist', async () => {
    const directory = tempDirectory();
    const current = session('s-r20-bytes');
    const budget = 900;
    const cache = new DaemonSessionHistoryCache({
      directory, writeDebounceMs: 0, diskMaxBytes: budget, sessionMaxBytes: budget,
    });
    const page = (tag: string) => [{
      messageId: 'om_bytes', msgType: 'text', content: `${tag}${'x'.repeat(380)}`, createTime: 1,
    }];
    cache.store(current, 'cli_history', { messages: page('old-') });
    expect(await cache.flushSessionNow(current.sessionId)).toBe(true);
    const oldBytes = (cache as any).diskBytes as number;
    expect(oldBytes).toBeGreaterThan(0);

    // Rename quarantine moves the snapshot out of the cache index.
    await cache.quarantineStaleDiskSnapshot(current.sessionId);
    expect((cache as any).diskBytes as number).toBe(0);

    // A same-size public recovery page must fit the budget and flush.
    cache.store(current, 'cli_history', { messages: page('new-') });
    expect(await cache.flushSessionNow(current.sessionId)).toBe(true);
    const recovered = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 0 });
    const snap = await recovered.read(current, 'cli_history');
    const row = (snap?.messages as StructuredHistoryMessage[] | undefined)?.find(m => m.messageId === 'om_bytes');
    expect(row?.content).toContain('new-');
  });

  it('skips a queued stale unredacted persist after quarantineStaleDiskSnapshot and preserves the .quarantined marker', async () => {
    const directory = tempDirectory();
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 0 });
    const current = session('s-quarantine-stale-persist');
    const blocker = session('s-quarantine-blocker');
    const targetFile = cacheFile(directory, current.sessionId);
    const markerFile = `${targetFile}.quarantined`;
    const targetLeaf = `${createHash('sha256').update(current.sessionId).digest('hex')}.json`;
    const blockerLeaf = `${createHash('sha256').update(blocker.sessionId).digest('hex')}.json`;

    // 1) Seed an initial on-disk snapshot so quarantine produces a real .quarantined marker.
    cache.store(current, 'cli_history', { messages: [text('om_seed', 'INITIAL_DISK_SECRET')] });
    expect(await cache.flushSessionNow(current.sessionId)).toBe(true);
    expect(existsSync(targetFile)).toBe(true);

    // 2) Park writeChain behind another session's real rename I/O.
    const originalRename = fs.rename;
    let staleTargetWrites = 0;
    let markBlockerStarted!: () => void;
    let releaseBlocker!: () => void;
    const blockerStarted = new Promise<void>(resolve => { markBlockerStarted = resolve; });
    const blockerGate = new Promise<void>(resolve => { releaseBlocker = resolve; });
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation((async (src: any, dest: any) => {
      const destStr = String(dest);
      if (destStr.endsWith(blockerLeaf)) {
        markBlockerStarted();
        await blockerGate;
      }
      if (destStr.endsWith(targetLeaf)) {
        staleTargetWrites += 1;
      }
      return originalRename(src, dest);
    }) as any);

    try {
      cache.store(blocker, 'cli_history', { messages: [text('om_blk', 'blocker')] });
      const blockerFlush = cache.flushSessionNow(blocker.sessionId);
      await blockerStarted;

      // 3) Store a stale unredacted snapshot while writeChain is parked and wait
      //    for its debounce callback to enqueue onto writeChain.
      cache.store(current, 'cli_history', { messages: [text('om_raw', 'STALE_UNREDACTED_SECRET')] });
      await new Promise(resolve => setTimeout(resolve, 25));

      // 4) Quarantine while the stale persist is still queued on writeChain.
      const quarantinePromise = cache.quarantineStaleDiskSnapshot(current.sessionId);

      // 5) Release the blocker and let writeChain drain completely.
      releaseBlocker();
      await Promise.all([blockerFlush, quarantinePromise]);
      await new Promise(resolve => setTimeout(resolve, 25));

      expect(staleTargetWrites).toBe(0);
      expect(existsSync(targetFile)).toBe(false);
      expect(existsSync(markerFile)).toBe(true);
      expect(await cache.read(current, 'cli_history')).toBeUndefined();

      const restarted = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 0 });
      expect(await restarted.read(current, 'cli_history')).toBeUndefined();
      const remainingJson = readdirSync(directory)
        .filter(name => name.endsWith('.json'))
        .map(name => readFileSync(join(directory, name), 'utf8'))
        .join('\n');
      expect(remainingJson).not.toContain('STALE_UNREDACTED_SECRET');
    } finally {
      releaseBlocker?.();
      renameSpy.mockRestore();
    }
  });

  it('serializes quarantineStaleDiskSnapshot behind an in-flight persist and never clears quarantine marks', async () => {
    const directory = tempDirectory();
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 0 });
    const current = session('s-quarantine-inflight-order');
    const targetFile = cacheFile(directory, current.sessionId);
    const markerFile = `${targetFile}.quarantined`;
    const targetLeaf = `${createHash('sha256').update(current.sessionId).digest('hex')}.json`;

    const originalRename = fs.rename;
    const events: string[] = [];
    let markPersistInFlight!: () => void;
    let releasePersist!: () => void;
    const persistInFlight = new Promise<void>(resolve => { markPersistInFlight = resolve; });
    const persistGate = new Promise<void>(resolve => { releasePersist = resolve; });
    let intercepted = false;

    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation((async (src: any, dest: any) => {
      const destStr = String(dest);
      if (!intercepted && destStr.endsWith(targetLeaf)) {
        intercepted = true;
        events.push('persist-rename-start');
        markPersistInFlight();
        await persistGate;
        const result = await originalRename(src, dest);
        events.push('persist-rename-end');
        return result;
      }
      if (destStr.endsWith(`${targetLeaf}.quarantined`)) {
        events.push('quarantine-rename-start');
        const result = await originalRename(src, dest);
        events.push('quarantine-rename-end');
        return result;
      }
      return originalRename(src, dest);
    }) as any);

    try {
      cache.store(current, 'cli_history', { messages: [text('om_inflight', 'INFLIGHT_RAW_SECRET')] });
      await persistInFlight;

      // Quarantine starts while the unredacted atomicWriteFile rename is in flight.
      const quarantinePromise = cache.quarantineStaleDiskSnapshot(current.sessionId);
      // Same-process read must fail closed immediately even before I/O completes.
      expect(await cache.read(current, 'cli_history')).toBeUndefined();

      releasePersist();
      expect(await quarantinePromise).toBe(true);

      // Total order on writeChain: in-flight persist completes strictly before
      // quarantine renames the file away, and persist does not strip quarantine state.
      expect(events).toEqual([
        'persist-rename-start',
        'persist-rename-end',
        'quarantine-rename-start',
        'quarantine-rename-end',
      ]);
      expect(existsSync(targetFile)).toBe(false);
      expect(existsSync(markerFile)).toBe(true);
      expect(await cache.read(current, 'cli_history')).toBeUndefined();

      const restarted = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 0 });
      expect(await restarted.read(current, 'cli_history')).toBeUndefined();
    } finally {
      releasePersist?.();
      renameSpy.mockRestore();
    }
  });

  it('does not let a queued flushUnflushed write resurrect sensitive data after quarantine', async () => {
    const directory = tempDirectory();
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 60_000 });
    const current = session('s-evict-quarantine');
    const blocker = session('s-evict-blocker');
    const targetFile = cacheFile(directory, current.sessionId);
    const markerFile = `${targetFile}.quarantined`;
    const blockerLeaf = `${createHash('sha256').update(blocker.sessionId).digest('hex')}.json`;

    cache.store(current, 'cli_history', { messages: [text('om_seed', 'OLD_EVICT_DISK_SECRET')] });
    expect(await cache.flushSessionNow(current.sessionId)).toBe(true);

    const originalRename = fs.rename;
    let markBlockerStarted!: () => void;
    let releaseBlocker!: () => void;
    const blockerStarted = new Promise<void>(resolve => { markBlockerStarted = resolve; });
    const blockerGate = new Promise<void>(resolve => { releaseBlocker = resolve; });
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation((async (src: any, dest: any) => {
      if (String(dest).endsWith(blockerLeaf)) {
        markBlockerStarted();
        await blockerGate;
      }
      return originalRename(src, dest);
    }) as any);

    try {
      cache.store(blocker, 'cli_history', { messages: [text('om_b', 'blk')] });
      const blockerFlush = cache.flushSessionNow(blocker.sessionId);
      await blockerStarted;

      // Put an unredacted pending snapshot on `current`, then overflow the 64-timer cap
      // so `store()` evicts `current`'s timer and queues `flushUnflushed(current)`.
      cache.store(current, 'cli_history', { messages: [text('om_raw', 'EVICTED_UNFLUSHED_SECRET')] });
      for (let i = 0; i < 64; i += 1) {
        cache.store(session(`s-evict-fill-${i}`), 'cli_history', { messages: [text(`om_f_${i}`, 'fill')] });
      }

      const quarantinePromise = cache.quarantineStaleDiskSnapshot(current.sessionId);
      releaseBlocker();
      await Promise.all([blockerFlush, quarantinePromise]);
      await new Promise(resolve => setTimeout(resolve, 25));

      expect(existsSync(targetFile)).toBe(false);
      expect(existsSync(markerFile)).toBe(true);
      expect(await cache.read(current, 'cli_history')).toBeUndefined();
      const restarted = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 60_000 });
      expect(await restarted.read(current, 'cli_history')).toBeUndefined();
    } finally {
      releaseBlocker?.();
      renameSpy.mockRestore();
    }
  });

  it('prevents a lagging debounced write from overwriting a newer snapshot on disk', async () => {
    const directory = tempDirectory();
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 0 });
    const current = session('s-stale-debounce-v1-v2');
    const blocker = session('s-stale-debounce-blocker');
    const targetFile = cacheFile(directory, current.sessionId);
    const targetLeaf = `${createHash('sha256').update(current.sessionId).digest('hex')}.json`;
    const blockerLeaf = `${createHash('sha256').update(blocker.sessionId).digest('hex')}.json`;

    const originalRename = fs.rename;
    const writtenBodies: string[] = [];
    let markBlockerStarted!: () => void;
    let releaseBlocker!: () => void;
    const blockerStarted = new Promise<void>(resolve => { markBlockerStarted = resolve; });
    const blockerGate = new Promise<void>(resolve => { releaseBlocker = resolve; });
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation((async (src: any, dest: any) => {
      const destStr = String(dest);
      if (destStr.endsWith(blockerLeaf)) {
        markBlockerStarted();
        await blockerGate;
      }
      const result = await originalRename(src, dest);
      if (destStr.endsWith(targetLeaf)) {
        writtenBodies.push(readFileSync(targetFile, 'utf8'));
      }
      return result;
    }) as any);

    try {
      cache.store(blocker, 'cli_history', { messages: [text('om_blk', 'blk')] });
      const blockerFlush = cache.flushSessionNow(blocker.sessionId);
      await blockerStarted;

      // v1 debounce fires and queues onto writeChain while writeChain is blocked.
      cache.store(current, 'cli_history', { messages: [text('om_v', 'STALE_V1_BODY')] });
      await new Promise(resolve => setTimeout(resolve, 25));

      // v2 supersedes v1 before writeChain drains.
      cache.store(current, 'cli_history', { messages: [text('om_v', 'FRESH_V2_BODY')] });
      const v2Flush = cache.flushSessionNow(current.sessionId);

      releaseBlocker();
      await Promise.all([blockerFlush, v2Flush]);
      await new Promise(resolve => setTimeout(resolve, 25));

      // v1 must have been short-circuited without ever hitting disk; only v2 persisted.
      expect(writtenBodies).toHaveLength(1);
      expect(writtenBodies[0]).toContain('FRESH_V2_BODY');
      expect(writtenBodies[0]).not.toContain('STALE_V1_BODY');

      const restarted = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 0 });
      const snap = await restarted.read(current, 'cli_history');
      const row = (snap?.messages as StructuredHistoryMessage[])[0];
      expect(row?.content).toBe('FRESH_V2_BODY');
    } finally {
      releaseBlocker?.();
      renameSpy.mockRestore();
    }
  });

  it('enforces sticky protectedRedacted invariant in patchCachedMessage while allowing safe state merges', async () => {
    const directory = tempDirectory();
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 60_000 });
    const current = session('s-sticky-patch-cached');
    const approvedTitle = `${PROTECTED_TITLE_PREFIX} Confidential Summary`;

    cache.store(current, 'cli_history', {
      messages: [{
        messageId: 'om_pc',
        senderId: 'ou_bot',
        senderType: 'app',
        senderName: 'Bot',
        msgType: 'text',
        content: approvedTitle,
        createTime: 100,
        updateTime: 1000,
        protectedRedacted: true,
        parts: [{ type: 'text', text: approvedTitle }],
      }],
    });

    // Malicious/buggy callback attempts to replace content/card/parts and drop protectedRedacted,
    // while legitimately setting deleted: true and advancing updateTime.
    const patched = cache.patchCachedMessage(current, 'cli_history', 'om_pc', message => ({
      ...message,
      msgType: 'interactive',
      content: 'LEAKED_PATCH_CACHED_SECRET',
      card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'LEAKED_CARD_SECRET' }] },
      parts: [{ type: 'text', text: 'LEAKED_PARTS_SECRET' }],
      protectedRedacted: undefined,
      protectionFence: true,
      deleted: true,
      updateTime: 5000,
    }));
    expect(patched).toBe(true);

    let row = ((await cache.read(current, 'cli_history'))?.messages as StructuredHistoryMessage[])
      .find(m => m.messageId === 'om_pc')!;
    expect(row.protectedRedacted).toBe(true);
    expect(row.protectionFence).toBeUndefined();
    expect(row.msgType).toBe('text');
    expect(row.content).toBe(approvedTitle);
    expect(row.card).toBeUndefined();
    expect(row.cardFence).toBeUndefined();
    expect(row.parts).toEqual([{ type: 'text', text: approvedTitle }]);
    expect(row.deleted).toBe(true);
    expect(row.updateTime).toBe(5000);
    expect(JSON.stringify(row)).not.toContain('LEAKED_');

    // Recall must stay sticky even if a later patch tries to clear deleted or rewrite title
    // with a higher updateTime and protectedRedacted: true.
    cache.patchCachedMessage(current, 'cli_history', 'om_pc', message => ({
      ...message,
      content: `${PROTECTED_TITLE_PREFIX} FORGED_TITLE`,
      deleted: false,
      updateTime: 9000,
      protectedRedacted: true,
    }));
    row = ((await cache.read(current, 'cli_history'))?.messages as StructuredHistoryMessage[])
      .find(m => m.messageId === 'om_pc')!;
    expect(row.protectedRedacted).toBe(true);
    expect(row.deleted).toBe(true);
    expect(row.updateTime).toBe(9000);
    expect(row.content).toBe(approvedTitle);
  });

  it('enforces sticky protectedRedacted invariant in patchMessage across memory and disk recovery', async () => {
    const directory = tempDirectory();
    const cache = new DaemonSessionHistoryCache({ directory, memoryMaxBytes: 1, writeDebounceMs: 0 });
    const current = session('s-sticky-patch-msg');

    cache.store(current, 'cli_history', {
      messages: [{
        messageId: 'om_pm',
        senderId: 'ou_bot',
        senderType: 'app',
        msgType: 'text',
        content: PROTECTED_RESULT_PLACEHOLDER,
        createTime: 100,
        updateTime: 1000,
        protectedRedacted: true,
        parts: [{ type: 'text', text: PROTECTED_RESULT_PLACEHOLDER }],
      }],
    });
    expect(await cache.flushSessionNow(current.sessionId)).toBe(true);

    // Recover from disk and attempt to overwrite content/card/parts and drop protectedRedacted.
    const ok = await cache.patchMessage(current, 'cli_history', 'om_pm', message => ({
      ...message,
      msgType: 'interactive',
      content: 'LEAKED_PATCH_MSG_SECRET',
      card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'LEAKED_PATCH_MSG_CARD' }] },
      parts: [{ type: 'system', text: '此消息已撤回' }],
      protectedRedacted: false as any,
      deleted: true,
      updateTime: 6000,
    }));
    expect(ok).toBe(true);

    const row = ((await cache.read(current, 'cli_history'))?.messages as StructuredHistoryMessage[])
      .find(m => m.messageId === 'om_pm')!;
    expect(row.protectedRedacted).toBe(true);
    expect(row.msgType).toBe('text');
    expect(row.content).toBe(PROTECTED_RESULT_PLACEHOLDER);
    expect(row.card).toBeUndefined();
    expect(row.parts).toEqual([{ type: 'text', text: PROTECTED_RESULT_PLACEHOLDER }]);
    expect(row.deleted).toBe(true);
    expect(row.updateTime).toBe(6000);
    expect(JSON.stringify(row)).not.toContain('LEAKED_PATCH_MSG');
  });

  it('enforces sticky protectedRedacted invariant in direct store() calls against unflagged overwrites', async () => {
    const directory = tempDirectory();
    const cache = new DaemonSessionHistoryCache({ directory, writeDebounceMs: 60_000 });
    const current = session('s-sticky-store');

    cache.store(current, 'cli_history', {
      messages: [{
        messageId: 'om_st',
        senderId: 'ou_bot',
        senderType: 'app',
        msgType: 'text',
        content: PROTECTED_RESULT_PLACEHOLDER,
        createTime: 100,
        updateTime: 1000,
        protectedRedacted: true,
        parts: [{ type: 'text', text: PROTECTED_RESULT_PLACEHOLDER }],
      }],
    });

    // Direct store() with an unflagged raw payload (and even a forged title prefix)
    // must never overwrite the already-protected row or drop protectedRedacted.
    cache.store(current, 'cli_history', {
      messages: [{
        messageId: 'om_st',
        senderId: 'ou_bot',
        senderType: 'app',
        msgType: 'interactive',
        content: `${PROTECTED_TITLE_PREFIX} FORGED_UNFLAGGED_TITLE`,
        createTime: 100,
        updateTime: 9000,
        deleted: true,
        card: { schema: '2.0', elements: [{ tag: 'markdown', content: 'STORE_LEAK_SECRET' }] },
        parts: [{ type: 'image', imageKey: 'img_store_leak' }],
      }],
    });

    let row = ((await cache.read(current, 'cli_history'))?.messages as StructuredHistoryMessage[])
      .find(m => m.messageId === 'om_st')!;
    expect(row.protectedRedacted).toBe(true);
    expect(row.msgType).toBe('text');
    expect(row.content).toBe(PROTECTED_RESULT_PLACEHOLDER);
    expect(row.card).toBeUndefined();
    expect(row.parts).toEqual([{ type: 'text', text: PROTECTED_RESULT_PLACEHOLDER }]);
    expect(row.deleted).toBe(true);
    expect(JSON.stringify(row)).not.toContain('STORE_LEAK_SECRET');
    expect(JSON.stringify(row)).not.toContain('FORGED_UNFLAGGED_TITLE');
    expect(JSON.stringify(row)).not.toContain('img_store_leak');

    // Positive control: an explicitly protected newer approved title projection is allowed
    // while keeping deleted sticky.
    const approvedTitle = `${PROTECTED_TITLE_PREFIX} Approved Newer Title`;
    cache.store(current, 'cli_history', {
      messages: [{
        messageId: 'om_st',
        senderId: 'ou_bot',
        senderType: 'app',
        msgType: 'text',
        content: approvedTitle,
        createTime: 100,
        updateTime: 10000,
        protectedRedacted: true,
        parts: [{ type: 'text', text: approvedTitle }],
      }],
    });
    row = ((await cache.read(current, 'cli_history'))?.messages as StructuredHistoryMessage[])
      .find(m => m.messageId === 'om_st')!;
    expect(row.protectedRedacted).toBe(true);
    expect(row.deleted).toBe(true);
    expect(row.content).toBe(approvedTitle);
    expect(row.parts).toEqual([{ type: 'text', text: approvedTitle }]);
  });
});
