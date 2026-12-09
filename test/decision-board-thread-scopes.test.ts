import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DecisionBoardService, TASK_ALERT_DEBOUNCE_MS, type DecisionBoardServiceDeps } from '../src/core/decision-board/service.js';
import { decisionBoardDbPath } from '../src/services/decision-board-store.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import type { ChatSessionRef } from '../src/core/decision-board/chat-task-reader.js';
import type { SessionTaskFacts } from '../src/core/session-task-status.js';

const APP = 'cli_steward';
const T0 = Date.UTC(2026, 0, 5, 9, 0, 0);
const MIN = 60_000;

let dir: string;
let service: DecisionBoardService;
let deps: DecisionBoardServiceDeps;
let peerGate: Promise<void> | undefined;
let peerCalls: number;
let sessions: Map<string, ChatSessionRef[]>;
let rows: Map<string, SessionTaskFacts>;
let lookups: string[];
let lookupOk: boolean;
let delivered: Array<Parameters<DecisionBoardServiceDeps['deliver']>[0]>;
let sentCards: Array<{ chatId: string; card: any }>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(T0);
  dir = mkdtempSync(join(tmpdir(), 'decision-board-thread-scopes-'));
  sessions = new Map();
  rows = new Map();
  lookups = [];
  lookupOk = true;
  delivered = [];
  sentCards = [];
  peerGate = undefined;
  peerCalls = 0;
  deps = {
    dataDir: dir,
    larkAppId: () => APP,
    steward: () => ({ enabled: true, chatId: 'oc_dm', taskBoardCard: true, taskHints: true }),
    locale: () => 'zh', brand: () => 'feishu', dashboardOrigin: () => 'https://dash.example',
    ownerOpenId: () => 'ou_owner', ownerName: async () => 'Owner', timeZone: () => 'UTC',
    batchAttachmentsDir: () => dir, banner: () => '',
    deliver: async input => { delivered.push(input); return { sessionId: 'steward-session' }; },
    log: () => {},
    lookupChat: async chatId => {
      lookups.push(chatId);
      if (!lookupOk) return { ok: false, chatId, timedOut: false, failures: [{ appId: APP, reason: 'chat not found' }] };
      return { ok: true, chatId, appId: APP, name: '派活群' };
    },
    cards: {
      sendCard: async (chatId, json) => { sentCards.push({ chatId, card: JSON.parse(json) }); return `om_${sentCards.length}`; },
      updateCard: async () => {}, isCardGone: () => false,
    },
    chatTasks: {
      ownAppId: () => APP,
      chatSessions: ids => new Map(ids.map(id => [id, sessions.get(id) ?? []])),
      ownRow: () => undefined,
      peerRow: async (_app, sessionId) => {
        peerCalls++;
        if (peerGate) await peerGate;
        return rows.get(sessionId);
      },
    },
  };
  service = new DecisionBoardService(deps);
});

afterEach(() => {
  service.close();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

function workerResult(sessionId: string, threadId: string, turnId: string, summary: string, at: number): void {
  const refs = sessions.get('oc_dispatch') ?? [];
  if (!refs.some(ref => ref.sessionId === sessionId)) {
    refs.push({ sessionId, larkAppId: 'cli_worker', status: 'active', threadId });
  }
  sessions.set('oc_dispatch', refs);
  rows.set(sessionId, { status: 'idle', lastMessageAt: at - MIN, lastTurn: { turnId, outcome: 'delivered', at, summary } });
}

async function addThread(title: string, threadId: string) {
  return service.cli({ action: 'add', title, key: `thread:${threadId}`, links: [`thread=oc_dispatch/${threadId}`] }, { sessionId: 'steward-session' }) as any;
}

describe('decision board thread-scoped task projection', () => {
  it('accepts verified thread-only items, isolates same-chat topics and links the card title to each topic', async () => {
    const a = await addThread('task A', 'omt_a');
    const b = await addThread('task B', 'omt_b');
    expect(lookups).toEqual(['oc_dispatch', 'oc_dispatch']);
    expect(a.item.missingChat).toBe(false);
    expect(b.item.missingChat).toBe(false);
    workerResult('worker-a', 'omt_a', 'turn-a', 'result for task A', T0 + MIN);
    workerResult('worker-b', 'omt_b', 'turn-b', 'result for task B', T0 + 2 * MIN);

    const view = await service.listView('active', 'owner');
    const bySeq = new Map(view.items.map(item => [item.seq, item]));
    expect(bySeq.get(a.item.seq)?.taskChats).toEqual([
      expect.objectContaining({ chatId: 'oc_dispatch', threadId: 'omt_a', sessionId: 'worker-a', summary: 'result for task A', ref: 'turn-a' }),
    ]);
    expect(bySeq.get(b.item.seq)?.taskChats).toEqual([
      expect.objectContaining({ chatId: 'oc_dispatch', threadId: 'omt_b', sessionId: 'worker-b', summary: 'result for task B', ref: 'turn-b' }),
    ]);

    const detail = await service.detailView(a.item.seq, 'owner');
    expect(detail.missingChat).toBe(false);
    expect(JSON.stringify(detail.links)).toContain('omt_a');
    const card = JSON.stringify(service.taskBoardCard!.render().card);
    expect(card).toContain('omt_a');
    expect(card).toContain('omt_b');
  });

  it('rejects a thread-only item when its containing chat cannot be verified', async () => {
    lookupOk = false;
    await expect(addThread('task A', 'omt_a')).rejects.toThrow();
    expect(lookups).toEqual(['oc_dispatch']);
    expect(service.store().listItems(APP, 'all')).toEqual([]);
  });

  it('keeps legacy chat-only aggregation for items that explicitly link the whole chat', async () => {
    const a = await service.cli({ action: 'add', title: 'chat task A', links: ['chat=oc_dispatch'] }, { sessionId: 'steward-session' }) as any;
    const b = await service.cli({ action: 'add', title: 'chat task B', links: ['chat=oc_dispatch'] }, { sessionId: 'steward-session' }) as any;
    workerResult('worker-a', 'omt_a', 'turn-a', 'result for task A', T0 + MIN);
    workerResult('worker-b', 'omt_b', 'turn-b', 'result for task B', T0 + 2 * MIN);
    const view = await service.listView('active', 'owner');
    for (const seq of [a.item.seq, b.item.seq]) {
      expect(view.items.find(item => item.seq === seq)?.taskChats).toEqual([
        expect.objectContaining({ chatId: 'oc_dispatch', sessionId: 'worker-b', summary: 'result for task B', ref: 'turn-b' }),
      ]);
    }
  });

  it('selects thread-linked items for alerts but notifies only the matching new turn', async () => {
    const a = await addThread('task A', 'omt_a');
    const b = await addThread('task B', 'omt_b');
    workerResult('worker-a', 'omt_a', 'turn-old-a', 'old result for task A', T0);
    await vi.advanceTimersByTimeAsync(MIN);
    workerResult('worker-b', 'omt_b', 'turn-new-b', 'new result for task B', Date.now());
    service.noteTaskEvent('oc_dispatch');
    await vi.advanceTimersByTimeAsync(TASK_ALERT_DEBOUNCE_MS);
    expect(delivered).toHaveLength(1);
    const prompt = delivered[0]!.prompt;
    expect(prompt).toContain(`#${b.item.seq}`);
    expect(prompt).toContain('new result for task B');
    expect(prompt).not.toContain(`#${a.item.seq}`);
    expect(prompt).not.toContain('old result for task A');
  });

  it('deduplicates one result across mixed chat/thread scopes and prefers the thread link', async () => {
    const added = await service.cli({
      action: 'add', title: 'mixed scopes', links: ['chat=oc_dispatch', 'thread=oc_dispatch/omt_a'],
    }, { sessionId: 'steward-session' }) as any;
    await vi.advanceTimersByTimeAsync(MIN);
    workerResult('worker-a', 'omt_a', 'turn-same', 'same result', Date.now());
    service.noteTaskEvent('oc_dispatch');
    await vi.advanceTimersByTimeAsync(TASK_ALERT_DEBOUNCE_MS);
    expect(delivered).toHaveLength(1);
    const prompt = delivered[0]!.prompt;
    expect(prompt.split(`#${added.item.seq}`)).toHaveLength(2);
    expect(prompt).toContain('（thread）');
    expect(prompt).not.toContain('（派活群）');
  });

  it('does not notify an item closed while the fresh state read is blocked', async () => {
    const added = await addThread('close during read', 'omt_a');
    await vi.advanceTimersByTimeAsync(MIN);
    workerResult('worker-a', 'omt_a', 'turn-a', 'summary:turn-a', Date.now());
    let release!: () => void;
    peerGate = new Promise(resolve => { release = () => resolve(); });
    service.noteTaskEvent('oc_dispatch');
    const flushing = vi.advanceTimersByTimeAsync(TASK_ALERT_DEBOUNCE_MS);
    for (let i = 0; i < 10 && peerCalls === 0; i++) await new Promise(resolve => setImmediate(resolve));
    expect(peerCalls).toBe(1);
    await service.cli({ action: 'set', ref: String(added.item.seq), fields: { state: 'closed' } }, { sessionId: 'steward-session' });
    release();
    await flushing;
    expect(delivered).toHaveLength(0);
  });

  it('does not notify the old thread when an item is relinked during a blocked read', async () => {
    const added = await addThread('relink during read', 'omt_a');
    await vi.advanceTimersByTimeAsync(MIN);
    workerResult('worker-a', 'omt_a', 'turn-old-a', 'summary:turn-old-a', Date.now());
    let release!: () => void;
    peerGate = new Promise(resolve => { release = () => resolve(); });
    service.noteTaskEvent('oc_dispatch');
    const flushing = vi.advanceTimersByTimeAsync(TASK_ALERT_DEBOUNCE_MS);
    for (let i = 0; i < 10 && peerCalls === 0; i++) await new Promise(resolve => setImmediate(resolve));
    expect(peerCalls).toBe(1);
    await service.cli({
      action: 'set', ref: String(added.item.seq),
      unlinks: ['thread=oc_dispatch/omt_a'], links: ['thread=oc_dispatch/omt_b'],
    }, { sessionId: 'steward-session' });
    release();
    await flushing;
    expect(delivered).toHaveLength(0);
    for (let i = 0; i < 20 && (service as any).taskFlushing; i++) await new Promise(resolve => setImmediate(resolve));
    expect((service as any).taskFlushing).toBe(false);
    // The new scope must be durably queued for a later round, not silently dropped.
    expect((service as any).taskPending.has('oc_dispatch')).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    workerResult('worker-b', 'omt_b', 'turn-new-b', 'summary:new-b', Date.now());
    // Drive the queued next round directly: timer registration/settling differs across runtimes,
    // while this assertion targets the production re-read and delivery behavior.
    await service.flushTaskAlerts();
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.prompt).toContain('summary:new-b');
    expect(delivered[0]!.prompt).not.toContain('summary:turn-old-a');
  });

  it('enforces no-chat exclusivity for threads, clears on add/remove and heals contradictions on reopen', async () => {
    const added = await addThread('thread no-chat guard', 'omt_a');
    await expect(service.cli({ action: 'set', ref: String(added.item.seq), noChat: 'contradiction' }, { sessionId: 'steward-session' }))
      .rejects.toMatchObject({ code: 'chat_already_linked' });

    service.close();
    const raw = openDatabaseSyncOrThrow(decisionBoardDbPath(dir));
    raw.prepare('UPDATE board_items SET no_chat_reason = ? WHERE app_id = ? AND seq = ?').run('legacy contradiction', APP, added.item.seq);
    raw.close();
    service = new DecisionBoardService(deps);
    const healed = await service.cli({ action: 'show', ref: String(added.item.seq) }, { sessionId: 'steward-session' }) as any;
    expect(healed.item.noChatReason).toBeUndefined();
    expect(healed.item.missingChat).toBe(false);

    const noChat = await service.cli({ action: 'add', title: 'temporary no-chat', noChat: 'temporary reason' }, { sessionId: 'steward-session' }) as any;
    await service.cli({ action: 'set', ref: String(noChat.item.seq), links: ['thread=oc_dispatch/omt_temp'] }, { sessionId: 'steward-session' });
    await service.cli({ action: 'set', ref: String(noChat.item.seq), unlinks: ['thread=oc_dispatch/omt_temp'] }, { sessionId: 'steward-session' });
    const after = await service.cli({ action: 'show', ref: String(noChat.item.seq) }, { sessionId: 'steward-session' }) as any;
    expect(after.item.noChatReason).toBeUndefined();
    expect(after.item.missingChat).toBe(true);
  });
});
