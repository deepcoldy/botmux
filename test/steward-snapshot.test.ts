import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { StewardHostService, type StewardRequestContext } from '../src/core/steward/service.js';
import {
  buildStewardSnapshot,
  STEWARD_SNAPSHOT_MAX_BYTES,
  STEWARD_SNAPSHOT_MAX_ITEMS,
  STEWARD_SNAPSHOT_MAX_MESSAGE_READS,
  STEWARD_SNAPSHOT_MAX_PR_READS,
  STEWARD_SNAPSHOT_MAX_SESSIONS_PER_ITEM,
  type StewardSnapshotBoardReader,
  type StewardSnapshotDocument,
} from '../src/core/steward/snapshot.js';
import type { StewardSessionSummary } from '../src/core/steward/session-read.js';
import { DecisionBoardStore, type ItemSummary } from '../src/services/decision-board-store.js';
import { DecisionBoardService } from '../src/core/decision-board/service.js';

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const APP = 'cli_steward';
const CTX: StewardRequestContext = { sessionId: 'sess_steward', chatId: 'oc_steward', assertCurrent: () => {} };

function item(seq: number, patch: Partial<ItemSummary> = {}): ItemSummary {
  const at = NOW - 2 * HOUR;
  return {
    seq,
    title: `Task ${seq}`,
    state: 'active',
    options: [],
    rev: 1,
    createdAt: at,
    updatedAt: at,
    stateAt: at,
    links: [],
    hasDraft: false,
    pendingDecisions: 0,
    unseen: false,
    lastActivityAt: at,
    ownActivityAt: at,
    ...patch,
  };
}

function session(sessionId: string, patch: Partial<StewardSessionSummary> = {}): StewardSessionSummary {
  return {
    sessionId,
    botAppId: `cli_${sessionId}`,
    botName: `Bot ${sessionId}`,
    chatId: 'oc_work',
    status: 'idle',
    lastActivityAt: NOW - 30 * 60_000,
    ...patch,
  };
}

const DEFAULT_ITEMS = [
  item(1, { title: '需要拍板', state: 'decide', pendingDecisions: 2, ownActivityAt: NOW - HOUR, updatedAt: NOW - HOUR }),
  item(2, {
    title: '调研报告', ownActivityAt: NOW - 100 * HOUR, updatedAt: NOW - 100 * HOUR, createdAt: NOW - 100 * HOUR,
    nextCheckAt: NOW - 4 * HOUR,
    steps: [{ label: '收集', status: 'done' }, { label: '撰写', status: 'active' }],
    links: [{ kind: 'thread', ref: 'oc_research/omt_doc' }],
  }),
  item(3, {
    title: '运营反馈', ownActivityAt: NOW - 3 * HOUR, updatedAt: NOW - 3 * HOUR,
    links: [{ kind: 'chat', ref: 'oc_ops' }, { kind: 'pr', ref: 'owner/repo#7' }],
  }),
  item(4, { title: '等待外部', state: 'waiting', waitingOn: '外部团队', nextCheckAt: NOW + HOUR }),
  item(5, { title: '等待验收', state: 'accept', links: [{ kind: 'session', ref: 'sess_missing' }] }),
  item(6, { title: '已经完成', state: 'done' }),
  item(7, { title: '已经关闭', state: 'closed' }),
];
const DEFAULT_SESSIONS = [
  session('sess_research_working', { botAppId: 'cli_research', botName: 'Research A', chatId: 'oc_research', threadId: 'omt_doc', status: 'working' }),
  session('sess_research_idle', { botAppId: 'cli_research_2', botName: 'Research B', chatId: 'oc_research', threadId: 'omt_doc', status: 'idle' }),
  session('sess_ops_working', { botAppId: 'cli_ops', botName: 'Ops A', chatId: 'oc_ops', status: 'working' }),
  session('sess_ops_closed', { botAppId: 'cli_ops_2', botName: 'Ops B', chatId: 'oc_ops', status: 'closed' }),
  session('sess_unrelated', { chatId: 'oc_unrelated', status: 'working' }),
];

function fixture(options: {
  items?: ItemSummary[];
  pendingDecisions?: Array<{ batchId: number; seq: number; text: string; fileIds: string[]; itemRev: number }>;
  sessions?: StewardSessionSummary[];
  board?: StewardSnapshotBoardReader;
  messageContent?: (sessionId: string) => string;
} = {}) {
  const items = options.items ?? DEFAULT_ITEMS;
  const pendingDecisions = options.pendingDecisions ?? [
    { batchId: 9, seq: 1, text: 'A', fileIds: [], itemRev: 1 },
    { batchId: 9, seq: 1, text: 'B', fileIds: [], itemRev: 1 },
    { batchId: 10, seq: 6, text: 'old', fileIds: [], itemRev: 1 },
  ];
  const localSessions = options.sessions ?? DEFAULT_SESSIONS;
  const snapshot = vi.fn(() => ({ items, pendingDecisions }));
  const prState = vi.fn(async (_ref: string) => 'merged' as const);
  const listLocalSessions = vi.fn(async () => localSessions.map(row => ({ ...row, workingDir: '/private/not-for-snapshot' })));
  const readLocalSessionMessages = vi.fn(async (sessionId: string) => ({
    status: 200,
    botAppId: localSessions.find(row => row.sessionId === sessionId)?.botAppId,
    body: {
      messages: [{
        messageId: `om_${sessionId}`,
        msgType: 'text',
        senderType: 'bot',
        createTime: NOW - 60_000,
        content: options.messageContent?.(sessionId) ?? `reply for ${sessionId}`,
        accessToken: 'metadata-must-not-cross',
      }],
    },
  }));
  const platformSessions = vi.fn();
  const platformMessages = vi.fn();
  const service = new StewardHostService({
    bot: () => ({ larkAppId: APP, larkAppSecret: '', steward: { enabled: true, chatId: 'oc_steward' } }),
    owner: () => ({ unionId: 'on_owner' }),
    localMachineId: () => 'machine_local',
    listLocalSessions,
    readLocalSessionMessages,
    platformCredentialsUrl: () => null,
    platform: { sessions: platformSessions, messages: platformMessages } as any,
    board: options.board ?? { snapshot, prState },
    now: () => NOW,
  });
  return { service, snapshot, prState, listLocalSessions, readLocalSessionMessages, platformSessions, platformMessages };
}

async function snapshot(service: StewardHostService, patch: Record<string, unknown> = {}): Promise<StewardSnapshotDocument> {
  return await service.handle({ action: 'snapshot', ...patch }, CTX) as unknown as StewardSnapshotDocument;
}

describe('botmux steward snapshot', () => {
  it('aggregates generic non-PR work with ordered board/session facts and zero GitHub calls', async () => {
    const f = fixture({ messageContent: id => id === 'sess_research_working' ? '调研完成 token=do-not-leak 等待复核' : '已完成本轮' });
    const result = await snapshot(f.service);

    expect(f.prState).not.toHaveBeenCalled();
    expect(result.overview).toEqual({ total: 5, decide: 1, accept: 1, active: 2, waiting: 1, pendingDecisions: 1, overdueChecks: 1, staleItems: 1 });
    expect(result.items.map(row => row.seq)).toEqual([1, 2, 3, 5, 4]);
    expect(result.items[1]).toMatchObject({
      seq: 2, overdue: true, stale: true, idleHours: 100,
      stepSummary: { completed: 1, total: 2, current: { label: '撰写', status: 'active' } },
    });
    expect(result.items[1]!.sessions.map(row => [row.botName, row.turnState])).toEqual([['Research A', 'working'], ['Research B', 'idle']]);
    expect(result.items[2]!.sessions.map(row => row.turnState)).toEqual(['working', 'closed']);
    expect(result.items[2]!.prs).toBeUndefined();
    expect(result.items[3]!.sessions).toEqual([{ sessionId: 'sess_missing', turnState: 'not_found', matched: false }]);
    expect(result.items[1]!.sessions[0]!.messagePreview?.text).toBe('调研完成 token=<redacted> 等待复核');
    expect(f.readLocalSessionMessages).toHaveBeenCalledTimes(4);
    expect(JSON.stringify(result)).not.toContain('do-not-leak');
    expect(JSON.stringify(result)).not.toContain('metadata-must-not-cross');
    expect(JSON.stringify(result)).not.toContain('/private/not-for-snapshot');
  });

  it('reads a shared session once and gives every linked item the same bounded preview', async () => {
    const f = fixture({
      items: [
        item(1, { title: '文档', links: [{ kind: 'chat', ref: 'oc_ops' }] }),
        item(2, { title: '调研', links: [{ kind: 'chat', ref: 'oc_ops' }] }),
      ],
      sessions: [session('sess_shared', { chatId: 'oc_ops', status: 'idle' })],
      messageContent: () => 'shared safe preview',
    });
    const result = await snapshot(f.service);
    expect(f.readLocalSessionMessages).toHaveBeenCalledOnce();
    expect(result.items).toHaveLength(2);
    expect(result.items.every(row => row.sessions[0]?.messagePreview?.text === 'shared safe preview')).toBe(true);
  });
  it('queries only explicitly linked PRs after the opt-in', async () => {
    const f = fixture();
    const result = await snapshot(f.service, { includePr: true, view: 'active' });
    expect(f.prState).toHaveBeenCalledExactlyOnceWith('owner/repo#7');
    expect(result.items.find(row => row.seq === 3)?.prs).toEqual([{ ref: 'owner/repo#7', state: 'merged' }]);
    expect(result.items.find(row => row.seq === 2)?.prs).toBeUndefined();

    const generic = fixture({ items: [item(1, { title: '纯文档任务', links: [] })] });
    const withoutPr = await snapshot(generic.service, { includePr: true });
    expect(generic.prState).not.toHaveBeenCalled();
    expect(withoutPr.items[0]?.prs).toBeUndefined();
  });

  it('filters exact states, changes the stale threshold, and skips all message reads at preview size zero', async () => {
    const f = fixture();
    const waiting = await snapshot(f.service, { view: 'waiting', staleHours: 200, messagePreviewChars: 0 });
    expect(waiting.items.map(row => row.seq)).toEqual([4]);
    expect(waiting.overview.staleItems).toBe(0);
    expect(waiting.overview.overdueChecks).toBe(1);
    expect(f.readLocalSessionMessages).not.toHaveBeenCalled();

    const decide = await snapshot(f.service, { view: 'decide', messagePreviewChars: 0 });
    expect(decide.items.map(row => row.seq)).toEqual([1]);
    const accept = await snapshot(f.service, { view: 'accept', messagePreviewChars: 0 });
    expect(accept.items.map(row => row.seq)).toEqual([5]);
    expect(f.readLocalSessionMessages).not.toHaveBeenCalled();
  });

  it('bounds message previews by characters and preserves protected/truncated markers', async () => {
    const f = fixture({ messageContent: () => '1234567890abcdef token=hidden' });
    const result = await snapshot(f.service, { view: 'active', messagePreviewChars: 10 });
    for (const row of result.items) {
      for (const linked of row.sessions) {
        expect(linked.messagePreview?.text.length).toBeLessThanOrEqual(10);
        expect(linked.messagePreview?.truncated).toBe(true);
        expect(JSON.stringify(linked)).not.toContain('hidden');
      }
    }
  });

  it('marks all-machine fallback explicitly and keeps local session reads', async () => {
    const f = fixture();
    f.platformSessions.mockResolvedValue({ ok: false, code: 'platform_endpoint_unsupported', status: 404 });
    const result = await snapshot(f.service, { allMachines: true, view: 'active' });
    expect(result).toMatchObject({ scope: 'all-machines', partial: true, degraded: 'platform_endpoint_unsupported', machineId: 'machine_local' });
    expect(result.items.find(row => row.seq === 2)?.sessions[0]?.turnState).toBe('working');
    expect(f.readLocalSessionMessages).toHaveBeenCalled();
  });

  it('resolves linked sessions beyond the interactive 500-row page instead of false not_found', async () => {
    const sessions = Array.from({ length: 500 }, (_, index) =>
      session(`s_new_${index}`, { chatId: `oc_new_${index}`, lastActivityAt: NOW - index * 60_000 }));
    const old = session('s_old_working', { chatId: 'oc_old', threadId: 'omt_old', status: 'working', lastActivityAt: NOW - 100 * HOUR });
    sessions.push(old);
    const items = [
      item(1, { links: [{ kind: 'session', ref: 's_old_working' }] }),
      item(2, { links: [{ kind: 'chat', ref: 'oc_old' }] }),
      item(3, { links: [{ kind: 'thread', ref: 'oc_old/omt_old' }] }),
    ];
    const f = fixture({ items, sessions });
    const result = await snapshot(f.service, { messagePreviewChars: 0 });
    expect(result.sessionIndexTruncated).toBeUndefined();
    expect(result.truncated.sessionIndexItems).toBe(0);
    expect(result.items.map(row => row.sessions[0]?.sessionId)).toEqual(['s_old_working', 's_old_working', 's_old_working']);
    expect(result.items.every(row => row.sessions[0]?.turnState === 'working')).toBe(true);
    expect(result.items.every(row => row.sessionIndexTruncated === undefined)).toBe(true);
  });

  it('resolves linked sessions beyond the page across machines', async () => {
    const remoteSessions = Array.from({ length: 500 }, (_, index) =>
      session(`r_new_${index}`, { chatId: `oc_rnew_${index}`, lastActivityAt: NOW - index * 60_000 }));
    const old = session('r_old_working', { chatId: 'oc_rold', status: 'working', lastActivityAt: NOW - 100 * HOUR });
    remoteSessions.push(old);
    const items = [
      item(1, { links: [{ kind: 'chat', ref: 'oc_rold' }] }),
      item(2, { links: [{ kind: 'session', ref: 'r_old_working' }] }),
    ];
    const f = fixture({ items, sessions: [] });
    f.platformSessions.mockResolvedValue({
      ok: true,
      value: { machines: [{ machineId: 'machine_remote', online: true, sessions: remoteSessions }] },
    });
    const result = await snapshot(f.service, { allMachines: true, messagePreviewChars: 0 });
    expect(result.items.map(row => row.sessions[0]?.sessionId)).toEqual(['r_old_working', 'r_old_working']);
    expect(result.items[0]?.sessions[0]?.machineId).toBe('machine_remote');
    expect(result.sessionIndexTruncated).toBeUndefined();
  });

  it('marks links unresolved when the session index itself is capped instead of claiming not_found', async () => {
    const items = [item(1, { links: [
      { kind: 'session', ref: 's_missing' },
      { kind: 'chat', ref: 'oc_old' },
      { kind: 'thread', ref: 'oc_old/omt_old' },
    ] })];
    const result = await buildStewardSnapshot(
      { view: 'all', staleHours: 72, allMachines: false, includePr: false, messagePreviewChars: 0 },
      { items, pendingDecisions: [] },
      { sessions: async () => ({ sessions: [], truncated: true }), messages: async () => ({ messages: [] }) },
      NOW,
    );
    expect(result.sessionIndexTruncated).toBe(true);
    expect(result.truncated.sessionIndexItems).toBe(1);
    expect(result.items[0]?.sessionIndexTruncated).toBe(true);
    const placeholder = result.items[0]?.sessions[0];
    expect(placeholder).toMatchObject({ sessionId: 's_missing', turnState: 'unknown', matched: false, indexTruncated: true });
    expect(placeholder?.turnState).not.toBe('not_found');
  });

  it('reads a linked remote session through its owning machine, never a local substitute', async () => {
    const remote = session('sess_remote', { botAppId: 'cli_remote', botName: 'Remote', chatId: 'oc_remote', status: 'closed' });
    const f = fixture({ items: [item(1, { links: [{ kind: 'session', ref: 'sess_remote' }] })], sessions: [] });
    f.platformSessions.mockResolvedValue({
      ok: true,
      value: { machines: [{ machineId: 'machine_remote', online: true, sessions: [remote] }] },
    });
    f.platformMessages.mockResolvedValue({
      ok: true,
      value: { botAppId: 'cli_remote', messages: [{ messageId: 'om_remote', msgType: 'text', content: 'remote done', secret: 'drop-me' }] },
    });
    const result = await snapshot(f.service, { allMachines: true });
    expect(result.items[0]?.sessions[0]).toMatchObject({ sessionId: 'sess_remote', machineId: 'machine_remote', turnState: 'closed', messagePreview: { text: 'remote done' } });
    expect(f.platformMessages).toHaveBeenCalledExactlyOnceWith({ machineId: 'machine_remote', sessionId: 'sess_remote', limit: 1 });
    expect(f.readLocalSessionMessages).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain('drop-me');
  });

  it('fails closed before reading the board for foreign or ownerless sessions', async () => {
    const f = fixture();
    await expect(snapshot(f.service)).resolves.toBeDefined();
    const calls = f.snapshot.mock.calls.length;
    await expect(f.service.handle({ action: 'snapshot' }, { ...CTX, chatId: 'oc_other' })).rejects.toMatchObject({ code: 'steward_session_required', status: 403 });
    await expect(f.service.handle({ action: 'snapshot' }, { ...CTX, sessionOwner: null })).rejects.toMatchObject({ code: 'owner_identity_unavailable', status: 403 });
    expect(f.snapshot).toHaveBeenCalledTimes(calls);
  });

  it('bounds items, per-item sessions, message reads, PR reads and total bytes', async () => {
    const sessions: StewardSessionSummary[] = [];
    const items = Array.from({ length: STEWARD_SNAPSHOT_MAX_ITEMS + 5 }, (_, index) => {
      const seq = index + 1;
      const links = Array.from({ length: STEWARD_SNAPSHOT_MAX_SESSIONS_PER_ITEM + 1 }, (_, n) => {
        const id = `s_${seq}_${n}`;
        sessions.push(session(id, { status: 'idle' }));
        return { kind: 'session' as const, ref: id };
      });
      return item(seq, { links: [...links, { kind: 'pr', ref: `owner/repo#${seq}` }] });
    });
    const messages = vi.fn(async () => ({ messages: [{ messageId: 'om_x', msgType: 'text', content: 'x' }] }));
    const prState = vi.fn(async () => 'open' as const);
    const result = await buildStewardSnapshot(
      { view: 'all', staleHours: 72, allMachines: false, includePr: true, messagePreviewChars: 160 },
      { items, pendingDecisions: [] },
      { sessions: async () => ({ sessions }), messages, prState },
      NOW,
    );
    expect(result.items).toHaveLength(STEWARD_SNAPSHOT_MAX_ITEMS);
    expect(result.items.every(row => row.sessions.length <= STEWARD_SNAPSHOT_MAX_SESSIONS_PER_ITEM)).toBe(true);
    expect(messages).toHaveBeenCalledTimes(STEWARD_SNAPSHOT_MAX_MESSAGE_READS);
    expect(prState).toHaveBeenCalledTimes(STEWARD_SNAPSHOT_MAX_PR_READS);
    expect(result.truncated).toEqual({
      items: 5,
      sessions: STEWARD_SNAPSHOT_MAX_ITEMS,
      messagePreviews: STEWARD_SNAPSHOT_MAX_ITEMS * STEWARD_SNAPSHOT_MAX_SESSIONS_PER_ITEM - STEWARD_SNAPSHOT_MAX_MESSAGE_READS,
      prLookups: 10,
      sessionIndexItems: 0,
    });
    expect(result.items.at(-1)?.prs).toEqual([{ ref: `owner/repo#${STEWARD_SNAPSHOT_MAX_ITEMS}`, state: 'not_checked' }]);
    expect(Buffer.byteLength(JSON.stringify(result), 'utf8')).toBeLessThanOrEqual(STEWARD_SNAPSHOT_MAX_BYTES);
  });

  it('keeps metadata-only cross-machine results below the byte cap', async () => {
    const machines = Array.from({ length: 25_000 }, (_, index) => ({
      machineId: `machine_${index}`, online: false, error: 'offline', sessions: [],
    }));
    const f = fixture({ items: [], sessions: [] });
    f.platformSessions.mockResolvedValue({ ok: true, value: { machines } });
    const result = await snapshot(f.service, { allMachines: true, messagePreviewChars: 0 });
    expect(result.items).toEqual([]);
    expect(result).not.toHaveProperty('machines');
    expect(Buffer.byteLength(JSON.stringify(result), 'utf8')).toBeLessThanOrEqual(STEWARD_SNAPSHOT_MAX_BYTES);
  });

  it('stops scheduling reads at the wall-clock budget and marks the unread sessions', async () => {
    const sessions = Array.from({ length: 8 }, (_, index) => session(`s_${index}`));
    const items = sessions.map((linked, index) => item(index + 1, { links: [{ kind: 'session', ref: linked.sessionId }] }));
    let clock = 0;
    const messages = vi.fn(async () => {
      clock += 6;
      return { messages: [{ messageId: 'om_x', msgType: 'text', content: 'x' }] };
    });
    const result = await buildStewardSnapshot(
      { view: 'all', staleHours: 72, allMachines: false, includePr: false, messagePreviewChars: 160 },
      { items, pendingDecisions: [] },
      { sessions: async () => ({ sessions }), messages },
      NOW,
      { clock: () => clock, readBudgetMs: 10, leafTimeoutMs: 100 },
    );
    expect(messages).toHaveBeenCalledTimes(4);
    expect(result.items.slice(0, 4).every(row => row.sessions[0]?.messagePreview?.text === 'x')).toBe(true);
    expect(result.items.slice(4).every(row => row.sessions[0]?.messageError === 'snapshot_read_timeout')).toBe(true);
  });

  it('propagates request cancellation into a pending history read without hanging the snapshot', async () => {
    const linked = session('s_cancel');
    const controller = new AbortController();
    const result = await buildStewardSnapshot(
      { view: 'all', staleHours: 72, allMachines: false, includePr: false, messagePreviewChars: 160 },
      { items: [item(1, { links: [{ kind: 'session', ref: linked.sessionId }] })], pendingDecisions: [] },
      {
        sessions: async () => ({ sessions: [linked] }),
        messages: async () => {
          controller.abort();
          return await new Promise<never>(() => {});
        },
      },
      NOW,
      { signal: controller.signal },
    );
    expect(result.items[0]?.sessions[0]?.messageError).toBe('steward_request_cancelled');
  });
  it('keeps global board counts in SQLite while bounding candidate rows and omissions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'steward-snapshot-store-'));
    const store = DecisionBoardStore.open(dir);
    try {
      for (let index = 0; index < 20; index++) {
        const state = index === 2 ? 'accept' : index === 1 ? 'waiting' : index === 3 ? 'decide' : index === 4 ? 'done' : index === 5 ? 'closed' : 'active';
        const at = index === 10 ? NOW - 100 * HOUR : NOW - (index + 2) * HOUR;
        store.addItem(APP, {
          title: `Item ${index}`,
          state,
          ...(index === 0 ? { nextCheckAt: NOW - HOUR } : {}),
          links: [{ kind: 'chat', ref: 'oc_shared' }],
        }, 'sess_steward', at);
      }
      const draft = store.putDraft(APP, 4, 'owner', { text: '继续推进', fileIds: [], baseRev: 1 }, NOW - 1_000)!;
      store.submit(APP, {
        author: 'owner', nonce: 'snapshot-nonce', items: [{ seq: 4, draftUpdatedAt: draft.updatedAt }],
      }, NOW - 900);
      const projected = store.snapshotForSteward(APP, { view: 'all', staleHours: 72, now: NOW, limit: 10 });
      expect(projected.items).toHaveLength(10);
      expect(projected.overview).toEqual({
        total: 18, decide: 1, accept: 1, active: 15, waiting: 1,
        pendingDecisions: 1, overdueChecks: 1, staleItems: 1, matching: 18,
      });
      expect(projected.omittedItems).toBe(8);
      expect(projected.items[0]).toMatchObject({ seq: 4, pendingDecisions: 1 });
      expect(projected.items.every(row => row.links[0]?.ref === 'oc_shared')).toBe(true);

      const result = await buildStewardSnapshot(
        { view: 'all', staleHours: 72, allMachines: false, includePr: false, messagePreviewChars: 0 },
        { items: projected.items, pendingDecisions: [], overview: projected.overview, omittedItems: projected.omittedItems },
        { sessions: async () => ({ sessions: [] }), messages: async () => ({ messages: [] }) },
        NOW,
      );
      expect(result.overview.total).toBe(18);
      expect(result.items).toHaveLength(10);
      expect(result.truncated.items).toBe(8);

      const waiting = store.snapshotForSteward(APP, { view: 'waiting', staleHours: 72, now: NOW, limit: 10 });
      expect(waiting.overview.total).toBe(18);
      expect(waiting.overview.matching).toBe(1);
      expect(waiting.items.map(row => row.state)).toEqual(['waiting']);
      expect(waiting.omittedItems).toBe(0);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('counts one multi-item batch once in the SQLite aggregate', () => {
    const dir = mkdtempSync(join(tmpdir(), 'steward-snapshot-batch-'));
    const store = DecisionBoardStore.open(dir);
    try {
      store.addItem(APP, { title: 'Active A', state: 'active', links: [] }, 'sess_steward', NOW - 2 * HOUR);
      store.addItem(APP, { title: 'Decide B', state: 'decide', links: [] }, 'sess_steward', NOW - 3 * HOUR);
      const draftA = store.putDraft(APP, 1, 'owner', { text: '决定 A', fileIds: [], baseRev: 1 }, NOW - 1000)!;
      const draftB = store.putDraft(APP, 2, 'owner', { text: '决定 B', fileIds: [], baseRev: 1 }, NOW - 900)!;
      store.submit(APP, {
        author: 'owner', nonce: 'multi-item-batch',
        items: [
          { seq: 1, draftUpdatedAt: draftA.updatedAt },
          { seq: 2, draftUpdatedAt: draftB.updatedAt },
        ],
      }, NOW - 800);
      const projected = store.snapshotForSteward(APP, { view: 'all', staleHours: 72, now: NOW, limit: 10 });
      expect(projected.overview.total).toBe(2);
      expect(projected.overview.pendingDecisions).toBe(1);
      expect(projected.items.map(row => [row.seq, row.pendingDecisions])).toEqual(expect.arrayContaining([[1, 1], [2, 1]]));
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('drops whole items when legacy fields exceed the total byte budget', async () => {
    const hugeStage = 'x'.repeat(1_200_000);
    const items = [1, 2, 3].map(seq => item(seq, { stage: hugeStage }));
    const result = await buildStewardSnapshot(
      { view: 'all', staleHours: 72, allMachines: false, includePr: false, messagePreviewChars: 0 },
      { items, pendingDecisions: [] },
      { sessions: async () => ({ sessions: [] }), messages: async () => ({ messages: [] }) },
      NOW,
    );
    expect(result.items.length).toBeLessThan(3);
    expect(result.truncated.items).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(result), 'utf8')).toBeLessThanOrEqual(STEWARD_SNAPSHOT_MAX_BYTES);
  });

  it('uses the real decision-board read model without delivery or implicit PR work', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'steward-snapshot-board-'));
    const deliver = vi.fn(async () => ({ sessionId: 'never' }));
    const prState = vi.fn(async () => 'merged' as const);
    const boardService = new DecisionBoardService({
      dataDir: dir,
      larkAppId: () => APP,
      steward: () => ({ enabled: true, chatId: 'oc_steward' }),
      locale: () => 'zh',
      brand: () => 'feishu',
      dashboardOrigin: () => undefined,
      ownerOpenId: () => 'ou_owner',
      ownerName: async () => undefined,
      timeZone: () => 'UTC',
      batchAttachmentsDir: () => join(dir, 'attachments'),
      banner: () => 'unused',
      deliver,
      log: () => {},
      lookupChat: async chatId => ({ ok: true, chatId, appId: APP }),
      prState,
    });
    try {
      boardService.store().addItem(APP, {
        title: '真实看板调研项', state: 'active', links: [{ kind: 'chat', ref: 'oc_ops' }],
      }, 'sess_steward', NOW - HOUR);
      boardService.store().addItem(APP, { title: '已归档', state: 'done', noChatReason: 'done' }, 'sess_steward', NOW - HOUR);
      const f = fixture({
        items: [],
        sessions: [session('sess_ops_working', { chatId: 'oc_ops', status: 'working' })],
        board: { snapshot: query => boardService.snapshotForSteward(query), prState: ref => boardService.prStateForSteward(ref) },
      });
      const result = await snapshot(f.service);
      expect(result.overview.total).toBe(1);
      expect(result.items[0]).toMatchObject({ title: '真实看板调研项', chatId: 'oc_ops' });
      expect(result.items[0]?.sessions[0]?.turnState).toBe('working');
      expect(deliver).not.toHaveBeenCalled();
      expect(prState).not.toHaveBeenCalled();
    } finally {
      boardService.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
