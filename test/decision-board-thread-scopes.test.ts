import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DecisionBoardService, TASK_ALERT_DEBOUNCE_MS, type DecisionBoardServiceDeps } from '../src/core/decision-board/service.js';
import type { ChatSessionRef } from '../src/core/decision-board/chat-task-reader.js';
import type { SessionTaskFacts } from '../src/core/session-task-status.js';

const APP = 'cli_steward';
const T0 = Date.UTC(2026, 0, 5, 9, 0, 0);
const MIN = 60_000;

let dir: string;
let service: DecisionBoardService;
let sessions: Map<string, ChatSessionRef[]>;
let rows: Map<string, SessionTaskFacts>;
let lookups: string[];
let delivered: Array<Parameters<DecisionBoardServiceDeps['deliver']>[0]>;
let sentCards: Array<{ chatId: string; card: any }>;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  vi.setSystemTime(T0);
  dir = mkdtempSync(join(tmpdir(), 'decision-board-thread-scopes-'));
  sessions = new Map();
  rows = new Map();
  lookups = [];
  delivered = [];
  sentCards = [];
  service = new DecisionBoardService({
    dataDir: dir,
    larkAppId: () => APP,
    steward: () => ({ enabled: true, chatId: 'oc_dm', taskBoardCard: true, taskHints: true }),
    locale: () => 'zh', brand: () => 'feishu', dashboardOrigin: () => 'https://dash.example',
    ownerOpenId: () => 'ou_owner', ownerName: async () => 'Owner', timeZone: () => 'UTC',
    batchAttachmentsDir: () => dir, banner: () => '',
    deliver: async input => { delivered.push(input); return { sessionId: 'steward-session' }; },
    log: () => {},
    lookupChat: async chatId => { lookups.push(chatId); return { ok: true, chatId, appId: APP, name: '派活群' }; },
    cards: {
      sendCard: async (chatId, json) => { sentCards.push({ chatId, card: JSON.parse(json) }); return `om_${sentCards.length}`; },
      updateCard: async () => {}, isCardGone: () => false,
    },
    chatTasks: {
      ownAppId: () => APP,
      chatSessions: ids => new Map(ids.map(id => [id, sessions.get(id) ?? []])),
      ownRow: () => undefined,
      peerRow: async (_app, sessionId) => rows.get(sessionId),
    },
  });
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
});
