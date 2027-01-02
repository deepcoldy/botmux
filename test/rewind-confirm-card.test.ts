/**
 * 回退确认卡与确认执行路径：真实 transcript 扫描；worker/持久后端/执行层用假实现。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(() => ({ config: { cliId: 'claude-code' } })),
}));
vi.mock('../src/core/worker-pool.js', () => ({
  isSessionTransferring: vi.fn(() => false),
}));
vi.mock('../src/core/persistent-backend.js', () => ({
  isRemoteBackendSession: vi.fn(() => false),
}));
vi.mock('../src/core/shared-adopt.js', () => ({
  isSharedAdoptSession: vi.fn(() => false),
}));
vi.mock('../src/core/session-mutation-guard.js', () => ({
  hasProtectedSessionMutationOwnership: vi.fn(() => false),
}));
vi.mock('../src/core/rewind-backup-retention.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/core/rewind-backup-retention.js')>();
  return { ...actual, pruneRewindBackupsBeside: vi.fn(async () => {}) };
});
vi.mock('../src/core/session-rewind.js', () => ({
  resolveClaudeRewindTranscript: vi.fn(),
  executeClaudeRewind: vi.fn(),
}));

import { resolveClaudeRewindTranscript, executeClaudeRewind } from '../src/core/session-rewind.js';
import {
  REWIND_CANCEL_ACTION,
  REWIND_CONFIRM_ACTION,
  getPendingRewindPreview,
  resetPendingRewindPreviewsForTest,
  runRewindConfirmation,
  setPendingRewindPreview,
} from '../src/core/rewind-confirm.js';
import {
  buildRewindConfirmCard,
  handleRewindConfirmCardAction,
  resetRewindConfirmInFlightForTest,
  type RewindConfirmActionDeps,
} from '../src/im/lark/rewind-confirm-card.js';
import { sessionKey, type DaemonSession } from '../src/core/types.js';

const LARK_APP_ID = 'app-rewind-card';
const CHAT_ID = 'oc_rewind_chat';
const ROOT_ID = 'om_rewind_root';
const SESSION_ID = 'sess-rewind-card';
const OWNER = 'ou_owner';

const dirs: string[] = [];
let transcriptPath = '';
const resolveTranscriptMock = vi.mocked(resolveClaudeRewindTranscript);
const executeRewindMock = vi.mocked(executeClaudeRewind);

const userTurn = (text: string, uuid: string) => ({
  type: 'user', uuid, timestamp: '2026-10-31T01:00:00.000Z',
  message: { role: 'user', content: `<user_message>\n${text}\n</user_message>` },
});
const assistant = (text: string) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
const line = (value: unknown) => `${JSON.stringify(value)}\n`;

function writeTranscript(turns: Array<{ text: string; uuid: string; compactBefore?: boolean }>): string {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-rewind-card-'));
  dirs.push(dir);
  const path = join(dir, 'native.jsonl');
  const rows: unknown[] = [{ type: 'permission-mode', permissionMode: 'default', sessionId: 'native' }];
  for (const turn of turns) {
    if (turn.compactBefore) rows.push({ type: 'system', subtype: 'compact_boundary' });
    rows.push(userTurn(turn.text, turn.uuid), assistant(`answer ${turn.text}`));
  }
  writeFileSync(path, rows.map(line).join(''));
  return path;
}

function makeDs(overrides: Partial<DaemonSession> = {}): DaemonSession {
  return {
    session: {
      sessionId: SESSION_ID, chatId: CHAT_ID, rootMessageId: ROOT_ID, title: 't', status: 'active',
      createdAt: new Date().toISOString(), cliId: 'claude-code', cliSessionId: 'native',
      replyTargets: {}, turnReplyContexts: {},
    },
    worker: null, workerPort: null, workerToken: null, scope: 'thread', larkAppId: LARK_APP_ID,
    chatId: CHAT_ID, chatType: 'group', spawnedAt: Date.now(), lastMessageAt: Date.now(), hasHistory: true,
    lastScreenStatus: 'idle',
    ...overrides,
  } as DaemonSession;
}

function actionValue(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    action: REWIND_CONFIRM_ACTION,
    root_id: ROOT_ID,
    session_id: SESSION_ID,
    index: '2',
    kind: 'manual',
    invoker_open_id: OWNER,
    target_uuid: 'uB',
    target_offset: '100',
    preview: 'B',
    bytes: '200',
    ...overrides,
  };
}

function makeDeps(ds: DaemonSession, overrides: Partial<RewindConfirmActionDeps> = {}) {
  return {
    larkAppId: LARK_APP_ID,
    operatorOpenId: OWNER,
    cardMessageId: 'om_card',
    value: actionValue(),
    activeSessions: new Map([[sessionKey(ROOT_ID, LARK_APP_ID), ds]]),
    canOperate: vi.fn(() => true),
    updateCard: vi.fn(async () => {}),
    reply: vi.fn(async () => {}),
    dataDir: '/tmp/rewind-card-data',
    locale: 'zh' as const,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetRewindConfirmInFlightForTest();
  resetPendingRewindPreviewsForTest();
  transcriptPath = writeTranscript([
    { text: 'first', uuid: 'uA' },
    { text: 'second', uuid: 'uB' },
    { text: 'last', uuid: 'uC' },
  ]);
  resolveTranscriptMock.mockImplementation(() => ({ jsonl: transcriptPath, scope: {} }));
  executeRewindMock.mockResolvedValue({
    ok: true,
    result: {
      backupPath: '/tmp/backup.jsonl',
      removedBytes: 123,
      transcript: { path: transcriptPath, dev: 0, ino: 0, size: 0 },
    },
  } as any);
});

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('buildRewindConfirmCard', () => {
  it('renders confirm/cancel buttons with checkpoint identity for both manual and recall prompts', () => {
    for (const kind of ['manual', 'recall'] as const) {
      const card = JSON.parse(buildRewindConfirmCard({
        rootId: ROOT_ID,
        sessionId: SESSION_ID,
        kind,
        index: 2,
        preview: 'B',
        turns: 2,
        bytes: 200,
        invokerOpenId: OWNER,
        turnId: 'om_recalled',
        targetUuid: 'uB',
        targetOffset: 100,
        phase: 'pending',
      }, 'zh'));
      expect(card.header.title.content).toContain('回退');
      const actionRow = card.elements.find((element: any) => element.tag === 'action');
      expect(actionRow.actions.map((button: any) => button.value.action))
        .toEqual([REWIND_CONFIRM_ACTION, REWIND_CANCEL_ACTION]);
      expect(actionRow.actions[0].text.content).toContain('确认回退');
      expect(actionRow.actions[1].text.content).toBe('取消');
      expect(actionRow.actions[0].value).toMatchObject({
        root_id: ROOT_ID,
        session_id: SESSION_ID,
        index: '2',
        kind,
        invoker_open_id: OWNER,
        target_uuid: 'uB',
        target_offset: '100',
        bytes: '200',
        turn_id: 'om_recalled',
      });
      if (kind === 'manual') {
        expect(actionRow.actions[0].value.preview).toBe('B');
      } else {
        expect(actionRow.actions[0].value).not.toHaveProperty('preview');
        expect(actionRow.actions[1].value).not.toHaveProperty('preview');
        expect(JSON.stringify(card)).not.toContain('"preview"');
      }
    }
  });

  it('renders done/cancelled/failed phases without buttons', () => {
    for (const phase of ['running', 'done', 'cancelled', 'failed'] as const) {
      const card = JSON.parse(buildRewindConfirmCard({
        rootId: ROOT_ID, sessionId: SESSION_ID, kind: 'manual', index: 1,
        preview: 'A', turns: 1, bytes: 10, phase, resultText: 'result',
      }, 'zh'));
      expect(card.elements.some((element: any) => element.tag === 'action')).toBe(false);
    }
  });
});

describe('handleRewindConfirmCardAction', () => {
  it('confirm swaps to running, then executes the rewind and patches the done card', async () => {
    const ds = makeDs();
    const execute = vi.fn(async () => ({
      status: 'done' as const,
      result: { backupPath: '/tmp/backup.jsonl', removedBytes: 123, transcript: { path: transcriptPath, dev: 0, ino: 0, size: 0 } },
    }));
    const deps = makeDeps(ds, { execute });

    const result = await handleRewindConfirmCardAction(deps) as any;

    expect(execute).not.toHaveBeenCalled();
    expect(result.card.type).toBe('raw');
    expect(JSON.stringify(result.card.data)).toContain('正在回退');
    await result.afterAck();
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: SESSION_ID,
      expected: { index: 2, uuid: 'uB', offset: 100 },
      kind: 'manual',
    }));
    expect(deps.updateCard).toHaveBeenCalledTimes(1);
    const [messageId, card] = deps.updateCard.mock.calls[0]! as unknown as [string, string];
    expect(messageId).toBe('om_card');
    expect(card).toContain('/tmp/backup.jsonl');
    expect(card).not.toContain(REWIND_CONFIRM_ACTION);
  });

  it('cancel replaces the card without executing anything', async () => {
    const ds = makeDs();
    const execute = vi.fn();
    const deps = makeDeps(ds, { execute, value: actionValue({ action: REWIND_CANCEL_ACTION }) });

    const result = await handleRewindConfirmCardAction(deps) as any;

    expect(execute).not.toHaveBeenCalled();
    expect(deps.updateCard).not.toHaveBeenCalled();
    expect(JSON.stringify(result.card.data)).toContain('已取消');
    expect(JSON.stringify(result.card.data)).not.toContain(REWIND_CONFIRM_ACTION);
  });

  it('cancel clears the matching typed /rewind preview but leaves a newer preview alone', async () => {
    const ds = makeDs();
    const pendingPreview = {
      index: 2,
      target: {
        index: 2, offset: 100, preview: 'B', uuid: 'uB',
        beforeCompaction: false, resumable: true, removedBytes: 200,
      },
    };
    setPendingRewindPreview(SESSION_ID, pendingPreview);
    await handleRewindConfirmCardAction(makeDeps(ds, { value: actionValue({ action: REWIND_CANCEL_ACTION }) }));
    expect(getPendingRewindPreview(SESSION_ID)).toBeUndefined();

    setPendingRewindPreview(SESSION_ID, {
      index: 3,
      target: { ...pendingPreview.target, index: 3, uuid: 'uC', offset: 200 },
    });
    await handleRewindConfirmCardAction(makeDeps(ds, { value: actionValue({ action: REWIND_CANCEL_ACTION }) }));
    expect(getPendingRewindPreview(SESSION_ID)?.index).toBe(3);
  });

  it('confirm consumes the typed /rewind preview', async () => {
    const ds = makeDs();
    setPendingRewindPreview(SESSION_ID, {
      index: 2,
      target: {
        index: 2, offset: 100, preview: 'B', uuid: 'uB',
        beforeCompaction: false, resumable: true, removedBytes: 200,
      },
    });
    const execute = vi.fn(async () => ({
      status: 'done' as const,
      result: { backupPath: '/tmp/backup.jsonl', removedBytes: 123, transcript: { path: transcriptPath, dev: 0, ino: 0, size: 0 } },
    }));
    const result = await handleRewindConfirmCardAction(makeDeps(ds, { execute })) as any;

    expect(getPendingRewindPreview(SESSION_ID)).toBeUndefined();
    await result.afterAck();
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('rejects an empty invoker and a non-operator even when the invoker matches', async () => {
    const ds = makeDs();
    const execute = vi.fn();
    const emptyInvoker = await handleRewindConfirmCardAction(
      makeDeps(ds, { execute, value: actionValue({ invoker_open_id: '' }) }),
    ) as any;
    expect(emptyInvoker.toast.type).toBe('warning');
    expect(execute).not.toHaveBeenCalled();

    const nonOperator = await handleRewindConfirmCardAction(
      makeDeps(ds, { execute, canOperate: vi.fn(() => false) }),
    ) as any;
    expect(nonOperator.toast.type).toBe('error');
    expect(execute).not.toHaveBeenCalled();
  });

  it('rejects an out-of-range checkpoint index before touching the session', async () => {
    const ds = makeDs();
    const execute = vi.fn();
    const result = await handleRewindConfirmCardAction(
      makeDeps(ds, { execute, value: actionValue({ index: '11' }) }),
    ) as any;

    expect(result.toast.type).toBe('warning');
    expect(execute).not.toHaveBeenCalled();
  });

  it('a second confirm click while the first is in flight is rejected', async () => {
    const ds = makeDs();
    const execute = vi.fn(async () => ({
      status: 'done' as const,
      result: { backupPath: '/tmp/backup.jsonl', removedBytes: 123, transcript: { path: transcriptPath, dev: 0, ino: 0, size: 0 } },
    }));
    const deps = makeDeps(ds, { execute });

    const first = await handleRewindConfirmCardAction(deps) as any;
    const second = await handleRewindConfirmCardAction(deps) as any;

    expect(second.toast.type).toBe('info');
    expect(second.afterAck).toBeUndefined();
    expect(execute).not.toHaveBeenCalled();
    await first.afterAck();
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('only the invoker can confirm or cancel', async () => {
    const ds = makeDs();
    const execute = vi.fn();
    const deps = makeDeps(ds, { execute, operatorOpenId: 'ou_someone_else' });

    const result = await handleRewindConfirmCardAction(deps) as any;

    expect(result.toast.type).toBe('error');
    expect(result.toast.content).toContain('发起');
    expect(execute).not.toHaveBeenCalled();
  });

  it('a busy session refuses before swapping the card', async () => {
    const ds = makeDs({ lastScreenStatus: 'working', worker: { killed: false } as any });
    const execute = vi.fn();
    const deps = makeDeps(ds, { execute });

    const result = await handleRewindConfirmCardAction(deps) as any;

    expect(result.toast.type).toBe('warning');
    expect(result.afterAck).toBeUndefined();
    expect(execute).not.toHaveBeenCalled();
  });

  it('a moved checkpoint patches a failed card and does not claim success', async () => {
    const ds = makeDs();
    const execute = vi.fn(async () => ({ status: 'moved' as const }));
    const deps = makeDeps(ds, { execute });

    const result = await handleRewindConfirmCardAction(deps) as any;
    await result.afterAck();

    expect(deps.updateCard).toHaveBeenCalledTimes(1);
    const card = String((deps.updateCard.mock.calls[0] as unknown as [string, string])[1]);
    expect(card).toContain('找不到原来选中的那一轮');
    expect(card).not.toContain(REWIND_CONFIRM_ACTION);
  });

  it('restores the pending card and sends a busy notice when the session became busy in flight', async () => {
    const ds = makeDs();
    const execute = vi.fn(async () => ({ status: 'busy' as const }));
    const deps = makeDeps(ds, { execute });

    const result = await handleRewindConfirmCardAction(deps) as any;
    await result.afterAck();

    expect(deps.updateCard).toHaveBeenCalledTimes(1);
    const card = String((deps.updateCard.mock.calls[0] as unknown as [string, string])[1]);
    expect(card).toContain(REWIND_CONFIRM_ACTION);
    expect(deps.reply).toHaveBeenCalledWith(ROOT_ID, expect.stringContaining('处理中'), 'text');
  });

  it('falls back to a text reply when the clicked card cannot be patched', async () => {
    const ds = makeDs();
    const execute = vi.fn(async () => ({
      status: 'done' as const,
      result: { backupPath: '/tmp/backup.jsonl', removedBytes: 123, transcript: { path: transcriptPath, dev: 0, ino: 0, size: 0 } },
    }));
    const deps = makeDeps(ds, {
      execute,
      updateCard: vi.fn(async () => { throw new Error('patch failed'); }),
    });

    const result = await handleRewindConfirmCardAction(deps) as any;
    await result.afterAck();

    expect(deps.reply).toHaveBeenCalledWith(ROOT_ID, expect.stringContaining('/tmp/backup.jsonl'), 'text');
  });
});

describe('runRewindConfirmation', () => {
  const activeSessions = (ds: DaemonSession) => new Map([[sessionKey(ROOT_ID, LARK_APP_ID), ds]]);

  it('re-scans and executes the exact checkpoint by uuid and index', async () => {
    const ds = makeDs();
    const outcome = await runRewindConfirmation({
      activeSessions: activeSessions(ds),
      sessionId: SESSION_ID,
      expected: { index: 2, uuid: 'uB', offset: 100 },
      kind: 'manual',
      dataDir: '/tmp/rewind-card-data',
    });

    expect(outcome).toMatchObject({ status: 'done', result: { backupPath: '/tmp/backup.jsonl' } });
    expect(executeRewindMock).toHaveBeenCalledTimes(1);
    expect(executeRewindMock.mock.calls[0]![0].expected).toMatchObject({
      index: 2,
      target: expect.objectContaining({ uuid: 'uB', index: 2 }),
    });
  });

  it('refuses when a new turn landed after the card was rendered', async () => {
    const ds = makeDs();
    writeFileSync(transcriptPath, line(userTurn('new', 'uD')) + line(assistant('d')), { flag: 'a' });
    const outcome = await runRewindConfirmation({
      activeSessions: activeSessions(ds),
      sessionId: SESSION_ID,
      expected: { index: 2, uuid: 'uB' },
      kind: 'manual',
      dataDir: '/tmp/rewind-card-data',
    });

    expect(outcome).toEqual({ status: 'moved' });
    expect(executeRewindMock).not.toHaveBeenCalled();
  });

  it('refuses an index beyond the rewind window', async () => {
    const ds = makeDs();
    transcriptPath = writeTranscript(Array.from({ length: 12 }, (_, index) => ({
      text: `turn-${index + 1}`,
      uuid: `u-${index + 1}`,
    })));
    const outcome = await runRewindConfirmation({
      activeSessions: activeSessions(ds),
      sessionId: SESSION_ID,
      // 12 turns: index 11 is turn 2 (u-2), a valid checkpoint but outside the
      // 10-turn /rewind window.
      expected: { index: 11, uuid: 'u-2' },
      kind: 'manual',
      dataDir: '/tmp/rewind-card-data',
    });

    expect(outcome).toEqual({ status: 'moved' });
    expect(executeRewindMock).not.toHaveBeenCalled();
  });

  it('refuses checkpoints before compaction and the first turn', async () => {
    const ds = makeDs();
    transcriptPath = writeTranscript([
      { text: 'before', uuid: 'u-before' },
      { text: 'compacted', uuid: 'u-compacted', compactBefore: true },
    ]);
    const compacted = await runRewindConfirmation({
      activeSessions: activeSessions(ds),
      sessionId: SESSION_ID,
      expected: { index: 2, uuid: 'u-before' },
      kind: 'manual',
      dataDir: '/tmp/rewind-card-data',
    });
    expect(compacted).toMatchObject({ status: 'before_compaction' });

    transcriptPath = writeTranscript([{ text: 'only', uuid: 'u-only' }]);
    const first = await runRewindConfirmation({
      activeSessions: activeSessions(ds),
      sessionId: SESSION_ID,
      expected: { index: 1, uuid: 'u-only' },
      kind: 'manual',
      dataDir: '/tmp/rewind-card-data',
    });
    expect(first).toMatchObject({ status: 'first_turn' });
    expect(executeRewindMock).not.toHaveBeenCalled();
  });

  it('refuses non-Claude and busy sessions before touching the transcript', async () => {
    const codexDs = makeDs();
    codexDs.session.cliId = 'codex';
    expect(await runRewindConfirmation({
      activeSessions: activeSessions(codexDs),
      sessionId: SESSION_ID,
      expected: { index: 2, uuid: 'uB' },
      kind: 'manual',
      dataDir: '/tmp/rewind-card-data',
    })).toMatchObject({ status: 'unsupported' });

    const busyDs = makeDs({ lastScreenStatus: 'working', worker: { killed: false } as any });
    expect(await runRewindConfirmation({
      activeSessions: activeSessions(busyDs),
      sessionId: SESSION_ID,
      expected: { index: 2, uuid: 'uB' },
      kind: 'manual',
      dataDir: '/tmp/rewind-card-data',
    })).toEqual({ status: 'busy' });
    expect(executeRewindMock).not.toHaveBeenCalled();
  });
});
