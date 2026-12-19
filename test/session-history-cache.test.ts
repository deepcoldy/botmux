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
});
