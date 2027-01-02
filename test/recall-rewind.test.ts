/**
 * 消息撤回 → 会话轮次回退（recall-rewind）的编排行为测试：真实 transcript 扫描 +
 * 真实 session-turns 锚点存储；worker/持久后端等外部协作者用假实现。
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
import { handleRecalledMessageForRewind, type RecallRewindDeps } from '../src/core/recall-rewind.js';
import { mergeStagedSessionTurnInputs, recordSessionTurnInput, stageSessionTurnInbound } from '../src/services/session-turns.js';
import { sessionKey, type DaemonSession } from '../src/core/types.js';

const LARK_APP_ID = 'app-recall';
const CHAT_ID = 'oc_recall_chat';
const ROOT_ID = 'om_recall_root';
const SESSION_ID = 'sess-recall';
const OWNER = 'ou_owner';

const dirs: string[] = [];
let dataDir = '';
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
  const dir = mkdtempSync(join(tmpdir(), 'botmux-recall-rewind-'));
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
    worker: { killed: false } as any,
    workerPort: null, workerToken: null, scope: 'thread', larkAppId: LARK_APP_ID,
    chatId: CHAT_ID, chatType: 'group', spawnedAt: Date.now(), lastMessageAt: Date.now(), hasHistory: true,
    lastScreenStatus: 'idle',
    ...overrides,
  } as DaemonSession;
}

function addMergedRecordedTurn(
  ds: DaemonSession,
  messageIds: [string, string],
  finalTurnId: string,
  uuid: string,
): void {
  for (const messageId of messageIds) {
    stageSessionTurnInbound(dataDir, ds.session.sessionId, messageId, {
      via: 'lark',
      messageId,
      text: `message ${messageId}`,
      sender: { type: 'user', openId: OWNER },
      placement: { kind: 'thread', rootMessageId: ROOT_ID },
    });
  }
  mergeStagedSessionTurnInputs(dataDir, ds.session.sessionId, finalTurnId, messageIds);
  recordSessionTurnInput({
    dataDir,
    sessionId: ds.session.sessionId,
    turnId: finalTurnId,
    sourceTurnIds: messageIds,
    input: `message ${messageIds.join(' ')}`,
    cliId: 'claude-code',
    cliSessionId: 'native',
    cliEntryId: uuid,
  });
}

function addRecordedTurn(ds: DaemonSession, messageId: string, uuid: string, opts: { sender?: { type: string; openId: string } } = {}): void {
  stageSessionTurnInbound(dataDir, ds.session.sessionId, messageId, {
    via: 'lark',
    messageId,
    text: `message ${messageId}`,
    sender: opts.sender ?? { type: 'user', openId: OWNER },
    placement: { kind: 'thread', rootMessageId: ROOT_ID },
  });
  recordSessionTurnInput({
    dataDir,
    sessionId: ds.session.sessionId,
    turnId: messageId,
    input: `message ${messageId}`,
    cliId: 'claude-code',
    cliSessionId: 'native',
    cliEntryId: uuid,
  });
}

function makeDeps(ds: DaemonSession, overrides: Partial<RecallRewindDeps> = {}): RecallRewindDeps & {
  sendNotice: ReturnType<typeof vi.fn>;
  sendRewindConfirmCard: ReturnType<typeof vi.fn>;
  cancelQueuedTurn: ReturnType<typeof vi.fn>;
  cancelDaemonQueuedTurn: ReturnType<typeof vi.fn>;
  isRecallActionEnabled: ReturnType<typeof vi.fn>;
  executeRewind: ReturnType<typeof vi.fn>;
  canOperate: ReturnType<typeof vi.fn>;
} {
  return {
    activeSessions: new Map([[sessionKey(ROOT_ID, ds.larkAppId), ds]]),
    dataDir,
    canOperate: vi.fn(() => true),
    sendNotice: vi.fn(async () => {}),
    sendRewindConfirmCard: vi.fn(async () => {}),
    cancelQueuedTurn: vi.fn(async () => 'not_found' as const),
    cancelDaemonQueuedTurn: vi.fn(async () => false),
    isRecallActionEnabled: vi.fn(() => true),
    executeRewind: vi.fn(async () => ({
      ok: true as const,
      result: {
        backupPath: '/tmp/recall-backup.jsonl',
        removedBytes: 321,
        transcript: { path: transcriptPath, dev: 0, ino: 0, size: 0 },
      },
    })),
    getCliId: vi.fn((session: DaemonSession) => session.session.sessionId ? session.session.cliId : undefined),
    ...overrides,
  } as any;
}

const recall = (messageId: string, extra: { recallType?: string } = {}) => ({
  larkAppId: LARK_APP_ID,
  chatId: CHAT_ID,
  messageId,
  ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-recall-data-'));
  dirs.push(dataDir);
  transcriptPath = writeTranscript([
    { text: 'first', uuid: 'u-first' },
    { text: 'last', uuid: 'u-last' },
  ]);
  resolveTranscriptMock.mockImplementation(() => ({ jsonl: transcriptPath, scope: {} }));
});

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('recall → session rewind', () => {
  it('recalling the last Claude turn rewinds that turn and reports the backup', async () => {
    const ds = makeDs();
    addRecordedTurn(ds, 'om_last', 'u-last');
    const deps = makeDeps(ds);

    const result = await handleRecalledMessageForRewind(recall('om_last'), deps);

    expect(result).toMatchObject({ action: 'rewound', sessionId: SESSION_ID, turnId: 'om_last', removedBytes: 321 });
    expect(deps.executeRewind).toHaveBeenCalledTimes(1);
    expect(deps.executeRewind.mock.calls[0]![0]).toMatchObject({
      activeSessions: deps.activeSessions,
      sessionId: SESSION_ID,
      expected: { index: 1, target: expect.objectContaining({ uuid: 'u-last', index: 1 }) },
      transcript: { jsonl: transcriptPath, scope: {} },
    });
    expect(deps.sendNotice).toHaveBeenCalledTimes(1);
    expect(String(deps.sendNotice.mock.calls[0]![1])).toContain('/tmp/recall-backup.jsonl');
  });

  it('does not rewind or send a confirm card when the global recallSessionAction switch is off', async () => {
    const ds = makeDs();
    addRecordedTurn(ds, 'om_last', 'u-last');
    const deps = makeDeps(ds, { isRecallActionEnabled: vi.fn(() => false) });

    const result = await handleRecalledMessageForRewind(recall('om_last'), deps);

    expect(result).toEqual({ action: 'ignored' });
    expect(deps.executeRewind).not.toHaveBeenCalled();
    expect(deps.sendNotice).not.toHaveBeenCalled();
    expect(deps.sendRewindConfirmCard).not.toHaveBeenCalled();
  });

  it('does not cancel a queued turn when the global recallSessionAction switch is off', async () => {
    const ds = makeDs();
    stageSessionTurnInbound(dataDir, SESSION_ID, 'om_queued', {
      via: 'lark', messageId: 'om_queued', text: 'queued', sender: { type: 'user', openId: OWNER },
      placement: { kind: 'thread', rootMessageId: ROOT_ID },
    });
    const deps = makeDeps(ds, {
      isRecallActionEnabled: vi.fn(() => false),
      cancelQueuedTurn: vi.fn(async () => 'queued_removed' as const),
    });

    const result = await handleRecalledMessageForRewind(recall('om_queued'), deps);

    expect(result).toEqual({ action: 'ignored' });
    expect(deps.cancelQueuedTurn).not.toHaveBeenCalled();
    expect(deps.cancelDaemonQueuedTurn).not.toHaveBeenCalled();
    expect(deps.sendNotice).not.toHaveBeenCalled();
  });

  it('recalling an earlier turn (7 of 10) warns with confirm/cancel buttons instead of deleting later turns', async () => {
    const ds = makeDs();
    const turns = Array.from({ length: 10 }, (_, index) => ({
      text: `turn-${index + 1}`,
      uuid: `u-${index + 1}`,
    }));
    transcriptPath = writeTranscript(turns);
    addRecordedTurn(ds, 'om_turn7', 'u-7');
    const deps = makeDeps(ds);

    const result = await handleRecalledMessageForRewind(recall('om_turn7'), deps);

    expect(result).toEqual({
      action: 'notified_earlier', sessionId: SESSION_ID, turnId: 'om_turn7', index: 4,
    });
    expect(deps.executeRewind).not.toHaveBeenCalled();
    expect(deps.sendNotice).not.toHaveBeenCalled();
    expect(deps.sendRewindConfirmCard).toHaveBeenCalledTimes(1);
    const card = JSON.parse(String(deps.sendRewindConfirmCard.mock.calls[0]![1]));
    const actionRow = card.elements.find((element: any) => element.tag === 'action');
    expect(actionRow.actions.map((button: any) => button.value.action)).toEqual(['rewind_confirm', 'rewind_cancel']);
    expect(actionRow.actions[0].value).toMatchObject({
      root_id: ROOT_ID,
      session_id: SESSION_ID,
      index: '4',
      kind: 'recall',
      invoker_open_id: OWNER,
      turn_id: 'om_turn7',
      target_uuid: 'u-7',
    });
    expect(actionRow.actions[0].value).not.toHaveProperty('preview');
    expect(actionRow.actions[1].value).not.toHaveProperty('preview');
    expect(JSON.stringify(card)).not.toContain('turn-7');
  });

  it('falls back to the text notice when the recall confirm card cannot be delivered', async () => {
    const ds = makeDs();
    transcriptPath = writeTranscript([
      { text: 'first', uuid: 'u-first' },
      { text: 'second', uuid: 'u-second' },
      { text: 'last', uuid: 'u-last' },
    ]);
    addRecordedTurn(ds, 'om_second', 'u-second');
    const deps = makeDeps(ds, {
      sendRewindConfirmCard: vi.fn(async () => { throw new Error('card send failed'); }),
    });

    const result = await handleRecalledMessageForRewind(recall('om_second'), deps);

    expect(result).toMatchObject({ action: 'notified_earlier', index: 2 });
    expect(deps.sendNotice).toHaveBeenCalledTimes(1);
    expect(String(deps.sendNotice.mock.calls[0]![1])).toContain('/rewind 2');
  });

  it('keeps the merged warning when the earlier merged confirm card cannot be delivered', async () => {
    const ds = makeDs();
    transcriptPath = writeTranscript([
      { text: 'first-turn', uuid: 'u-first' },
      { text: 'merged-turn', uuid: 'u-merged' },
      { text: 'latest-turn', uuid: 'u-last' },
    ]);
    addMergedRecordedTurn(ds, ['om_merged_a', 'om_merged_b'], 'om_merged_b', 'u-merged');
    const deps = makeDeps(ds, {
      sendRewindConfirmCard: vi.fn(async () => { throw new Error('card send failed'); }),
    });

    const result = await handleRecalledMessageForRewind(recall('om_merged_a'), deps);

    expect(result).toMatchObject({ action: 'notified_earlier', index: 2 });
    expect(deps.sendNotice).toHaveBeenCalledTimes(1);
    const notice = String(deps.sendNotice.mock.calls[0]![1]);
    expect(notice).toContain('/rewind 2');
    expect(notice).toContain('合并');
    expect(notice).toContain('未撤回');
    expect(notice).toContain('之后还有 1 轮');
  });

  it('cancels a queued turn instead of rewinding', async () => {
    const ds = makeDs();
    stageSessionTurnInbound(dataDir, SESSION_ID, 'om_queued', {
      via: 'lark', messageId: 'om_queued', text: 'queued', sender: { type: 'user', openId: OWNER },
      placement: { kind: 'thread', rootMessageId: ROOT_ID },
    });
    const deps = makeDeps(ds, { cancelQueuedTurn: vi.fn(async () => 'queued_removed' as const) });

    const result = await handleRecalledMessageForRewind(recall('om_queued'), deps);

    expect(result).toMatchObject({ action: 'queued_cancelled', turnId: 'om_queued' });
    expect(deps.cancelQueuedTurn).toHaveBeenCalledWith(ds, 'om_queued');
    expect(deps.cancelDaemonQueuedTurn).toHaveBeenCalledWith(ds, 'om_queued');
    expect(deps.executeRewind).not.toHaveBeenCalled();
    expect(deps.sendNotice).not.toHaveBeenCalled();
  });

  it.each(['timeout', 'delivery_failed'] as const)(
    'treats a worker queued-cancel %s as an explicit failure with cleanup and retry',
    async status => {
      const ds = makeDs();
      stageSessionTurnInbound(dataDir, SESSION_ID, 'om_queued', {
        via: 'lark', messageId: 'om_queued', text: 'queued', sender: { type: 'user', openId: OWNER },
        placement: { kind: 'thread', rootMessageId: ROOT_ID },
      });
      ds.session.pendingFollowUpTurnIds = ['om_queued'];
      const retryQueuedCancel = vi.fn();
      const deps = makeDeps(ds, {
        cancelQueuedTurn: vi.fn(async () => status),
        cancelDaemonQueuedTurn: vi.fn(async () => true),
        retryQueuedCancel,
      });

      const result = await handleRecalledMessageForRewind(recall('om_queued'), deps);

      expect(result).toEqual({
        action: 'notified_cancel_failed',
        sessionId: SESSION_ID,
        turnId: 'om_queued',
        reason: status,
      });
      expect(deps.cancelDaemonQueuedTurn).toHaveBeenCalledWith(ds, 'om_queued');
      expect(retryQueuedCancel).toHaveBeenCalledWith(ds, 'om_queued');
      expect(deps.sendNotice).toHaveBeenCalledTimes(1);
      expect(deps.executeRewind).not.toHaveBeenCalled();
    },
  );

  it('reports a pending durable opening cancellation instead of ignoring it', async () => {
    const ds = makeDs();
    ds.activationCancellationPending = true;
    stageSessionTurnInbound(dataDir, SESSION_ID, 'om_open', {
      via: 'lark', messageId: 'om_open', text: 'opening', sender: { type: 'user', openId: OWNER },
      placement: { kind: 'thread', rootMessageId: ROOT_ID },
    });
    ds.session.pendingFollowUpTurnIds = ['om_open'];
    const retryQueuedCancel = vi.fn();
    const deps = makeDeps(ds, {
      cancelQueuedTurn: vi.fn(async () => 'no_worker' as const),
      cancelDaemonQueuedTurn: vi.fn(async () => false),
      retryQueuedCancel,
    });

    const result = await handleRecalledMessageForRewind(recall('om_open'), deps);

    expect(result).toEqual({
      action: 'notified_cancel_failed',
      sessionId: SESSION_ID,
      turnId: 'om_open',
      reason: 'persistence_pending',
    });
    expect(retryQueuedCancel).toHaveBeenCalledWith(ds, 'om_open');
    expect(deps.sendNotice).toHaveBeenCalledTimes(1);
    expect(deps.executeRewind).not.toHaveBeenCalled();
  });

  it('reports pending daemon persistence after the worker removed a queued turn', async () => {
    const ds = makeDs();
    ds.activationCancellationPending = true;
    stageSessionTurnInbound(dataDir, SESSION_ID, 'om_queued', {
      via: 'lark', messageId: 'om_queued', text: 'queued', sender: { type: 'user', openId: OWNER },
      placement: { kind: 'thread', rootMessageId: ROOT_ID },
    });
    ds.session.pendingFollowUpTurnIds = ['om_queued'];
    const retryQueuedCancel = vi.fn();
    const deps = makeDeps(ds, {
      cancelQueuedTurn: vi.fn(async () => 'queued_removed' as const),
      cancelDaemonQueuedTurn: vi.fn(async () => false),
      retryQueuedCancel,
    });

    const result = await handleRecalledMessageForRewind(recall('om_queued'), deps);

    expect(result).toEqual({
      action: 'notified_cancel_failed',
      sessionId: SESSION_ID,
      turnId: 'om_queued',
      reason: 'persistence_pending',
    });
    expect(deps.cancelDaemonQueuedTurn).toHaveBeenCalledWith(ds, 'om_queued');
    expect(retryQueuedCancel).toHaveBeenCalledWith(ds, 'om_queued');
    expect(deps.sendNotice).toHaveBeenCalledTimes(1);
    expect(deps.executeRewind).not.toHaveBeenCalled();
  });

  it('falls back to daemon-owned queued cancellation when the worker has no queue', async () => {
    const ds = makeDs();
    ds.session.replyTargets = { om_queued: { senderOpenId: OWNER, updatedAt: new Date().toISOString() } };
    const deps = makeDeps(ds, {
      cancelQueuedTurn: vi.fn(async () => 'no_worker' as const),
      cancelDaemonQueuedTurn: vi.fn(async () => true),
    });

    const result = await handleRecalledMessageForRewind(recall('om_queued'), deps);

    expect(result).toMatchObject({ action: 'queued_cancelled', turnId: 'om_queued' });
    expect(deps.cancelDaemonQueuedTurn).toHaveBeenCalledWith(ds, 'om_queued');
    expect(deps.executeRewind).not.toHaveBeenCalled();
  });

  it('treats a turn already written to the CLI but not yet anchored as busy', async () => {
    const ds = makeDs();
    ds.session.replyTargets = { om_written: { senderOpenId: OWNER, updatedAt: new Date().toISOString() } };
    const deps = makeDeps(ds, {
      cancelQueuedTurn: vi.fn(async () => 'restart_required' as const),
    });

    const result = await handleRecalledMessageForRewind(recall('om_written'), deps);

    expect(result).toEqual({ action: 'notified_busy', sessionId: SESSION_ID, turnId: 'om_written' });
    expect(deps.executeRewind).not.toHaveBeenCalled();
    expect(deps.sendNotice).toHaveBeenCalledTimes(1);
  });

  it('queued cancellation also works for non-Claude CLIs', async () => {
    const ds = makeDs();
    ds.session.cliId = 'codex';
    ds.session.replyTargets = { om_queued: { senderOpenId: OWNER, updatedAt: new Date().toISOString() } };
    const deps = makeDeps(ds, {
      cancelQueuedTurn: vi.fn(async () => 'queued_removed' as const),
      getCliId: vi.fn(() => 'codex'),
    });

    const result = await handleRecalledMessageForRewind(recall('om_queued'), deps);

    expect(result).toMatchObject({ action: 'queued_cancelled', turnId: 'om_queued' });
  });

  it('other CLIs only write the tombstone: no rewind and no notice', async () => {
    const ds = makeDs();
    ds.session.cliId = 'codex';
    addRecordedTurn(ds, 'om_last', 'u-last');
    const deps = makeDeps(ds, { getCliId: vi.fn(() => 'codex') });

    const result = await handleRecalledMessageForRewind(recall('om_last'), deps);

    expect(result).toEqual({ action: 'ignored' });
    expect(deps.executeRewind).not.toHaveBeenCalled();
    expect(deps.sendNotice).not.toHaveBeenCalled();
  });

  it('a busy session is not rewound and gets a busy notice', async () => {
    const ds = makeDs({ lastScreenStatus: 'working' });
    addRecordedTurn(ds, 'om_last', 'u-last');
    const deps = makeDeps(ds);

    const result = await handleRecalledMessageForRewind(recall('om_last'), deps);

    expect(result).toEqual({ action: 'notified_busy', sessionId: SESSION_ID, turnId: 'om_last' });
    expect(deps.executeRewind).not.toHaveBeenCalled();
    expect(deps.sendNotice).toHaveBeenCalledTimes(1);
  });

  it('does not act when the recaller is not an operator or the recall was by someone else', async () => {
    const ds = makeDs();
    addRecordedTurn(ds, 'om_last', 'u-last');

    const deniedDeps = makeDeps(ds, { canOperate: vi.fn(() => false) });
    expect(await handleRecalledMessageForRewind(recall('om_last'), deniedDeps)).toEqual({ action: 'ignored' });
    expect(deniedDeps.executeRewind).not.toHaveBeenCalled();

    const managerDeps = makeDeps(ds);
    expect(await handleRecalledMessageForRewind(recall('om_last', { recallType: 'group_manager' }), managerDeps))
      .toEqual({ action: 'ignored' });
    expect(managerDeps.executeRewind).not.toHaveBeenCalled();
    expect(managerDeps.sendNotice).not.toHaveBeenCalled();
  });

  it('ignores bot-authored turns', async () => {
    const ds = makeDs();
    addRecordedTurn(ds, 'om_bot', 'u-last', { sender: { type: 'app', openId: 'ou_bot' } });
    const deps = makeDeps(ds);

    const result = await handleRecalledMessageForRewind(recall('om_bot'), deps);

    expect(result).toEqual({ action: 'ignored' });
    expect(deps.executeRewind).not.toHaveBeenCalled();
  });

  it('refuses the first turn (cannot resume Claude after cutting it)', async () => {
    const ds = makeDs();
    transcriptPath = writeTranscript([{ text: 'first', uuid: 'u-first' }]);
    addRecordedTurn(ds, 'om_first', 'u-first');
    const deps = makeDeps(ds);

    const result = await handleRecalledMessageForRewind(recall('om_first'), deps);

    expect(result).toMatchObject({ action: 'notified_blocked', reason: 'first_turn' });
    expect(deps.executeRewind).not.toHaveBeenCalled();
    expect(deps.sendNotice).toHaveBeenCalledTimes(1);
  });

  it('refuses a turn before the latest compaction', async () => {
    const ds = makeDs();
    transcriptPath = writeTranscript([
      { text: 'before', uuid: 'u-before' },
      { text: 'compacted', uuid: 'u-compacted', compactBefore: true },
    ]);
    addRecordedTurn(ds, 'om_before', 'u-before');
    const deps = makeDeps(ds);

    const result = await handleRecalledMessageForRewind(recall('om_before'), deps);

    expect(result).toMatchObject({ action: 'notified_blocked', reason: 'compaction' });
    expect(deps.executeRewind).not.toHaveBeenCalled();
  });

  it('reports turns beyond the /rewind window without executing', async () => {
    const ds = makeDs();
    transcriptPath = writeTranscript(Array.from({ length: 12 }, (_, index) => ({
      text: `turn-${index + 1}`,
      uuid: `u-${index + 1}`,
    })));
    addRecordedTurn(ds, 'om_turn2', 'u-2');
    const deps = makeDeps(ds);

    const result = await handleRecalledMessageForRewind(recall('om_turn2'), deps);

    expect(result).toMatchObject({ action: 'notified_blocked', reason: 'too_old' });
    expect(deps.executeRewind).not.toHaveBeenCalled();
  });

  it('maps a failed/moved rewind outcome to a notice and no success result', async () => {
    const ds = makeDs();
    addRecordedTurn(ds, 'om_last', 'u-last');
    const deps = makeDeps(ds, {
      executeRewind: vi.fn(async () => ({ ok: false as const, code: 'moved' as const })),
    });

    const result = await handleRecalledMessageForRewind(recall('om_last'), deps);

    expect(result).toMatchObject({ action: 'notified_blocked', reason: 'moved' });
    expect(deps.sendNotice).toHaveBeenCalledTimes(1);
  });

  it('stays silent when the recalled turn is no longer in the transcript (duplicate delivery)', async () => {
    const ds = makeDs();
    addRecordedTurn(ds, 'om_missing', 'u-missing');
    const deps = makeDeps(ds);

    const result = await handleRecalledMessageForRewind(recall('om_missing'), deps);

    expect(result).toEqual({ action: 'ignored' });
    expect(deps.executeRewind).not.toHaveBeenCalled();
    expect(deps.sendNotice).not.toHaveBeenCalled();
  });

  it('requires confirmation when recalling a non-final message of a merged latest turn', async () => {
    const ds = makeDs();
    addMergedRecordedTurn(ds, ['om_merged_a', 'om_merged_b'], 'om_merged_b', 'u-last');
    const deps = makeDeps(ds);

    const result = await handleRecalledMessageForRewind(recall('om_merged_a'), deps);

    expect(result).toEqual({
      action: 'notified_merged',
      sessionId: SESSION_ID,
      turnId: 'om_merged_b',
      index: 1,
      mergedOthers: 1,
    });
    expect(deps.executeRewind).not.toHaveBeenCalled();
    expect(deps.sendRewindConfirmCard).toHaveBeenCalledTimes(1);
    const card = JSON.parse(String(deps.sendRewindConfirmCard.mock.calls[0]![1]));
    const actionRow = card.elements.find((element: any) => element.tag === 'action');
    expect(actionRow.actions[0].value).toMatchObject({
      index: '1',
      kind: 'recall',
      turn_id: 'om_merged_b',
      target_uuid: 'u-last',
      merged_others: '1',
    });
    expect(actionRow.actions[0].value).not.toHaveProperty('preview');
    expect(JSON.stringify(card)).not.toContain('message om_merged_a');
    expect(JSON.stringify(card)).not.toContain('message om_merged_b');
  });

  it('keeps the merged warning when a recalled message belongs to an earlier merged turn', async () => {
    const ds = makeDs();
    transcriptPath = writeTranscript([
      { text: 'first-turn', uuid: 'u-first' },
      { text: 'merged-turn', uuid: 'u-merged' },
      { text: 'latest-turn', uuid: 'u-last' },
    ]);
    addMergedRecordedTurn(ds, ['om_merged_a', 'om_merged_b'], 'om_merged_b', 'u-merged');
    const deps = makeDeps(ds);

    const result = await handleRecalledMessageForRewind(recall('om_merged_a'), deps);

    expect(result).toEqual({
      action: 'notified_earlier',
      sessionId: SESSION_ID,
      turnId: 'om_merged_b',
      index: 2,
    });
    expect(deps.executeRewind).not.toHaveBeenCalled();
    const card = JSON.parse(String(deps.sendRewindConfirmCard.mock.calls[0]![1]));
    expect(JSON.stringify(card)).toContain('merged_others');
    expect(JSON.stringify(card)).not.toContain('merged-turn');
  });

  it('asks for confirmation instead of cancelling when the worker reports a merged queued item', async () => {
    const ds = makeDs();
    stageSessionTurnInbound(dataDir, SESSION_ID, 'om_worker_merged', {
      via: 'lark', messageId: 'om_worker_merged', text: 'queued', sender: { type: 'user', openId: OWNER },
      placement: { kind: 'thread', rootMessageId: ROOT_ID },
    });
    const deps = makeDeps(ds, { cancelQueuedTurn: vi.fn(async () => 'merged_turn' as const) });

    const result = await handleRecalledMessageForRewind(recall('om_worker_merged'), deps);

    expect(result).toEqual({
      action: 'notified_merged_queued',
      sessionId: SESSION_ID,
      turnId: 'om_worker_merged',
    });
    expect(deps.cancelDaemonQueuedTurn).not.toHaveBeenCalled();
    expect(deps.executeRewind).not.toHaveBeenCalled();
    expect(deps.sendNotice).toHaveBeenCalledTimes(1);
  });

  it('does not auto-cancel a queued merged turn when another message was not recalled', async () => {
    const ds = makeDs();
    for (const messageId of ['om_queued_a', 'om_queued_b']) {
      stageSessionTurnInbound(dataDir, SESSION_ID, messageId, {
        via: 'lark', messageId, text: `message ${messageId}`, sender: { type: 'user', openId: OWNER },
        placement: { kind: 'thread', rootMessageId: ROOT_ID },
      });
    }
    mergeStagedSessionTurnInputs(dataDir, SESSION_ID, 'om_queued_b', ['om_queued_a', 'om_queued_b']);
    ds.session.pendingFollowUpTurnIds = ['om_queued_a', 'om_queued_b'];
    const deps = makeDeps(ds, { cancelQueuedTurn: vi.fn(async () => 'queued_removed' as const) });

    const result = await handleRecalledMessageForRewind(recall('om_queued_a'), deps);

    expect(result).toEqual({
      action: 'notified_merged_queued',
      sessionId: SESSION_ID,
      turnId: 'om_queued_b',
      mergedOthers: 1,
    });
    expect(deps.cancelQueuedTurn).not.toHaveBeenCalled();
    expect(deps.cancelDaemonQueuedTurn).not.toHaveBeenCalled();
    expect(deps.sendNotice).toHaveBeenCalledTimes(1);
  });

  it('uses the real executeClaudeRewind when no override is injected', async () => {
    const ds = makeDs();
    addRecordedTurn(ds, 'om_last', 'u-last');
    executeRewindMock.mockResolvedValue({
      ok: true,
      result: {
        backupPath: '/tmp/real-backup.jsonl',
        removedBytes: 10,
        transcript: { path: transcriptPath, dev: 0, ino: 0, size: 0 },
      },
    } as any);
    const deps = makeDeps(ds);
    delete (deps as Partial<RecallRewindDeps>).executeRewind;

    const result = await handleRecalledMessageForRewind(recall('om_last'), deps);

    expect(result).toMatchObject({ action: 'rewound', turnId: 'om_last' });
    expect(executeRewindMock).toHaveBeenCalledTimes(1);
  });
});
