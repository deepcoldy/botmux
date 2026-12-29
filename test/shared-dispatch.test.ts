import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assertReplayWindow, authoritativeSharedFailures, createSharedRun, crossTurnRecovery, effectiveFailureForViewer, invalidSharedTreeQuery, isSpecificFailureReason, mergeSharedErrorObservation, normalizeObservedError, normalizeSharedFailure, originSnapshotFailure, recordSharedReport, sharedFailureFromDispatchError, sharedFailureFromLaunch, sharedLaunchId, sharedLaunchStage, sharedRow, sharedView, readSharedReport, sharedCard, sharedSpec, sharedTransaction, type SharedRun } from '../src/core/shared-dispatch.js';
import { projectSharedRun } from '../src/services/shared-dispatch-projection.js';
import { computeInputHash } from '../src/utils/canonical-input-hash.js';
import { parseDispatchArgs } from '../src/cli/dispatch-args.js';

let store: { dir: string; secret: string };
let run: SharedRun;
const spec = sharedSpec.parse({ key: 'review-42', title: 'Review', briefHash: computeInputHash('changes'), targets: [{ id: 'cli_a' }, { id: 'cli_b' }] });
const actor = (id: string) => ({ app: id, session: id + '_session', root: 'om_work', chat: 'oc_chat', turn: 'om_' + id });
const report = (id: string, key: string, status: 'in_progress' | 'completed', content: string) => sharedTransaction(store, run.id, async (current, save) => {
  const r = recordSharedReport(current, actor(id), id, key, status, content);
  save();
  return r;
});
beforeEach(async () => {
  store = { dir: mkdtempSync(join(tmpdir(), 'bm-shared-')), secret: 'test-only' };
  run = createSharedRun('cli_source', 's1', 'oc_chat', spec);
  await sharedTransaction(store, run.id, async (current, save) => {
    current.root.id = 'om_work';
    current.rows.forEach(row => { row.kickoff = { at: Date.now(), id: 'om_' + row.target }; });
    save();
  }, run);
});
afterEach(() => vi.restoreAllMocks());

it('neutralizes at-tag syntax in the shared root title before persistence', () => {
  const malicious = sharedSpec.parse({
    ...spec,
    key: 'review-at',
    title: '<at user_id="all"></at> 紧急',
  });
  const run = createSharedRun('cli_source', 's1', 'oc_chat', malicious);
  expect(run.title).not.toContain('<at');
  expect(run.title).toContain('＜at user_id="all"');
});

it('keeps scope and all creation inputs in the resume contract', async () => {
  expect(parseDispatchArgs(['--shared-thread=review-42', '--bot-app', 'cli_a']).ok).toBe(true);
  expect(parseDispatchArgs(['--shared-thread=a', '--shared-thread=b']).ok).toBe(false);
  const other = createSharedRun('cli_source', 's1', 'oc_chat', { ...spec, key: 'review-43' });
  expect(other.id).not.toBe(run.id);
  for (const change of [{ repo: '/changed' }, { briefHash: computeInputHash('other') }, { targets: [{ id: 'cli_b' }] }]) {
    const changed = createSharedRun('cli_source', 's1', 'oc_chat', { ...spec, ...change });
    await expect(sharedTransaction(store, run.id, async () => {}, changed)).rejects.toThrow('request_conflict');
  }
});
it('binds reports to exact app, work root, chat and committed turn, including managed launch identity', () => {
  const good = actor('cli_a');
  for (const bad of [{ app: 'cli_b' }, { turn: 'om_old' }, { root: 'om_other' }, { chat: 'oc_other' }]) {
    expect(() => recordSharedReport(run, { ...good, ...bad }, 'cli_a', 'r', 'completed', 'result')).toThrow('report_binding_mismatch');
  }
  run.repo = '/work';
  run.rows[0]!.launchTurn = good.turn;
  expect(() => recordSharedReport(run, good, 'cli_a', 'r', 'completed', 'result')).toThrow('report_binding_mismatch');
  expect(recordSharedReport(run, { ...good, launchId: sharedLaunchId(run.id, 'cli_a') }, 'cli_a', 'r', 'completed', 'result').status).toBe('completed');
});
it('serializes concurrent rows, deduplicates older reports, and preserves terminal results after reopening', async () => {
  await Promise.all([report('cli_a', 'r1', 'in_progress', 'A working'), report('cli_b', 'r1', 'completed', 'B done')]);
  await report('cli_a', 'r2', 'completed', 'A done');
  await report('cli_a', 'r1', 'in_progress', 'A working');
  await expect(report('cli_a', 'r1', 'in_progress', 'different')).rejects.toThrow('report_conflict');
  await expect(report('cli_a', 'r3', 'in_progress', 'late')).rejects.toThrow('row_terminal');
  await sharedTransaction(store, run.id, async current => {
    expect(current.rows.map(row => row.reports.map(r => r.content))).toEqual([['A working', 'A done'], ['B done']]);
  });
});
it('refuses tampered ownership and stops ambiguous writes outside the provider window', async () => {
  const path = join(store.dir, 'shared-dispatch-v1', run.sourceApp, run.id.split('.')[1] + '.json');
  const signed = JSON.parse(readFileSync(path, 'utf8'));
  signed.run.sourceApp = 'cli_other';
  writeFileSync(path, JSON.stringify(signed));
  await expect(sharedTransaction(store, run.id, async () => {})).rejects.toThrow('invalid_shared_record');
  vi.spyOn(Date, 'now').mockReturnValue(51 * 60_000);
  expect(() => assertReplayWindow({ at: 0 })).toThrow('delivery_unknown');
});
it('publishes other rows through a partial failure, then repairs a removed card without moving the work root', async () => {
  await report('cli_a', 'a1', 'completed', 'A');
  await report('cli_b', 'b1', 'completed', 'B');
  let fail = true;
  const replies: string[] = [];
  const io = {
    replyMessage: vi.fn(async (_app: string, root: string, text: string, _type?: string, _thread?: boolean, uuid?: string) => {
      expect(root).toBe('om_work');
      replies.push(uuid!);
      if (fail && text.endsWith('A')) throw new Error('connection lost');
      return 'om_report_' + uuid;
    }),
    sendMessage: vi.fn(async () => 'om_card_1'),
    updateMessage: vi.fn(async () => {}), isTaskTreeCardGone: (err: unknown) => String(err).includes('withdrawn'),
    isDispatchTaskTreeCardEnabled: () => true, getMessageThreadId: async () => 'omt_thread', relay: vi.fn(async () => {}),
  };
  await projectSharedRun(store, run.id, run.sourceApp, 'feishu', io);
  fail = false;
  io.updateMessage.mockRejectedValueOnce(new Error('withdrawn'));
  io.sendMessage.mockResolvedValueOnce('om_card_2');
  await sharedTransaction(store, run.id, async (current, save) => { current.checkedAt = 0; save(); });
  await projectSharedRun(store, run.id, run.sourceApp, 'feishu', io);
  expect(replies).toHaveLength(3);
  expect(replies[2]).toBe(replies[0]);
  expect(io.sendMessage).toHaveBeenCalledTimes(2);
  await sharedTransaction(store, run.id, async current => {
    expect([current.root.id, current.card?.id]).toEqual(['om_work','om_card_2']);
    expect(current.rows.every(row => !!row.reports[0]!.publish.id)).toBe(true);
  });
});
it('commits a new report while a previous publication is waiting and starts replay time at the first attempt', async () => {
  const clock = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(clock);
  await report('cli_a', 'a1', 'completed', 'A');
  vi.mocked(Date.now).mockReturnValue(clock + 60 * 60_000);
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { started = resolve; });
  const io = {
    replyMessage: vi.fn(async () => { started(); await gate; return 'om_sent'; }),
    sendMessage: vi.fn(async () => 'om_card'), updateMessage: vi.fn(async () => {}),
    isTaskTreeCardGone: () => false, isDispatchTaskTreeCardEnabled: () => false,
    getMessageThreadId: async () => null, relay: vi.fn(async () => {}),
  };
  const projecting = projectSharedRun(store, run.id, run.sourceApp, undefined, io);
  try {
    await entered;
    await report('cli_b', 'b1', 'completed', 'B');
  } finally { release(); }
  await projecting;
  await projectSharedRun(store, run.id, run.sourceApp, undefined, io);
  expect(io.replyMessage).toHaveBeenCalledTimes(2);
  expect(io.sendMessage).not.toHaveBeenCalled();
});

it('uses the injected unified display-name resolver for card titles', async () => {
  await report('cli_a', 'a1', 'completed', 'A done');
  const sent: string[] = [];
  const io = {
    replyMessage: vi.fn(async () => 'om_reply'),
    sendMessage: vi.fn(async (_app: string, _chat: string, content: string) => { sent.push(content); return 'om_card'; }),
    updateMessage: vi.fn(async () => {}), isTaskTreeCardGone: () => false,
    isDispatchTaskTreeCardEnabled: () => true, getMessageThreadId: async () => null, relay: vi.fn(async () => {}),
  };
  await projectSharedRun(store, run.id, run.sourceApp, 'feishu', io, (id) => id === 'cli_a' ? '显式别名' : undefined);
  expect(sent.join('')).toContain('显式别名');
});

it('advances row updatedAt when a report publication commits', async () => {
  await report('cli_a', 'a1', 'completed', 'A');
  await sharedTransaction(store, run.id, async (current, save) => { sharedRow(current, 'cli_a').updatedAt = 0; save(); });
  const io = {
    replyMessage: vi.fn(async () => 'om_reply'),
    sendMessage: vi.fn(async () => 'om_card'), updateMessage: vi.fn(async () => {}),
    isTaskTreeCardGone: () => false, isDispatchTaskTreeCardEnabled: () => false,
    getMessageThreadId: async () => null, relay: vi.fn(async () => {}),
  };
  await projectSharedRun(store, run.id, run.sourceApp, undefined, io);
  const row = await sharedTransaction(store, run.id, async current => sharedRow(current, 'cli_a'));
  expect(row.reports[0]!.publish.id).toBe('om_reply');
  expect(row.updatedAt).toBeGreaterThan(0);
});

it('polls mixed rows with the card disabled and resolves an unpublished full report', async () => {
  const content = 'x'.repeat(500);
  await report('cli_a', 'r1', 'in_progress', content);
  await sharedTransaction(store, run.id, async current => {
    const before = JSON.stringify(current);
    const view = sharedView(current, false);
    expect(sharedView(current, false)).toEqual(view);
    expect(view).toMatchObject({ topicCreated: true, acceptedCount: 1, card: 'disabled',
      rows: [{ target: 'cli_a', state: 'in_progress', updatedAt: expect.any(Number) }, { target: 'cli_b', state: 'unaccepted' }] });
    const ref = view.rows[0]!.reportRef!;
    expect(readSharedReport(current, ref.row, ref.reportId).content).toEqual(content);
    expect(JSON.stringify(sharedCard(current, undefined, new Map([['cli_a', 'Review Bot']])))).toContain('Review Bot');
    // The renderer markdown-escapes underscores (`cli_b` -> `cli\_b`); compare
    // the unescaped title so the assertion tracks the fallback identity.
    const cardBody = sharedCard(current) as unknown as { body: { elements: Array<{ content?: string }> } };
    const fallbackMarkdown = cardBody.body.elements.map(element => element.content ?? '').join('\n').replace(/\\_/g, '_');
    expect(fallbackMarkdown).toContain('cli_b');
    expect(JSON.stringify(current)).toBe(before);
  });
});

describe('shared failure diagnostics', () => {
  it('exposes persisted failure through the read view and derives failed state', () => {
    run.rows[0]!.error = 'POLICY_DENIED';
    run.rows[0]!.failure = { stage: 'prepare', reason: 'dispatchLaunchPolicy is disabled', recovery: 'new_batch' };
    const view = sharedView(run, false);
    expect(view.rows[0]!.failure).toEqual(run.rows[0]!.failure);
    expect(view.rows[0]!.state).toBe('failed');
  });

  it('clears a stale launch diagnostic once an authenticated report arrives', async () => {
    await sharedTransaction(store, run.id, async (current, save) => {
      const row = sharedRow(current, 'cli_a');
      row.error = 'DELIVERY_UNKNOWN';
      row.failure = { stage: 'start', reason: 'DELIVERY_UNKNOWN', recovery: 'verify_delivery' };
      save();
    });
    await report('cli_a', 'r-done', 'completed', 'done');
    const view = await sharedTransaction(store, run.id, async current => sharedView(current, false));
    expect(view.rows[0]!.state).toBe('completed');
    expect(view.rows[0]!.error).toBeUndefined();
    expect(view.rows[0]!.failure).toBeUndefined();
  });

  it('keeps a duplicate report idempotent without re-adding diagnostics', async () => {
    await report('cli_a', 'r1', 'in_progress', 'working');
    await report('cli_a', 'r1', 'in_progress', 'working');
    const stored = await sharedTransaction(store, run.id, async current => sharedRow(current, 'cli_a'));
    expect(stored.reports).toHaveLength(1);
    expect(stored.error).toBeUndefined();
  });

  it('normalizes malformed or over-long IPC failures to a valid record', () => {
    expect(normalizeSharedFailure(undefined, 'POLICY_DENIED')).toEqual({
      stage: 'dispatch', reason: 'POLICY_DENIED', recovery: 'new_batch',
    });
    const long = normalizeSharedFailure({ stage: 'dispatch', reason: 'x'.repeat(201), recovery: 'retry_same_turn' }, 'POLICY_DENIED');
    // An invalid diagnostic falls back to the already-sliced row error.
    expect(long).toEqual({ stage: 'dispatch', reason: 'POLICY_DENIED', recovery: 'new_batch' });
    expect(() => JSON.parse(JSON.stringify(long))).not.toThrow();
    // An empty fallback must still satisfy the schema's min(1).
    expect(normalizeSharedFailure(null, '').reason).toBe('dispatch_failed');
    const valid = { stage: 'prepare' as const, reason: 'dispatchLaunchPolicy is disabled', recovery: 'new_batch' as const };
    expect(normalizeSharedFailure(valid, 'ignored')).toEqual(valid);
    // Missing failure from an older CLI still gets the shared code mapping.
    expect(normalizeSharedFailure(undefined, 'launch_origin_changed').recovery).toBe('new_batch');
    expect(normalizeSharedFailure(undefined, 'delivery_unknown').recovery).toBe('verify_delivery');
  });

  it('keeps a precise stored diagnosis when a stale origin rejection arrives', () => {
    const precise = { stage: 'prepare' as const, reason: 'dispatchLaunchPolicy is not configured', recovery: 'new_batch' as const };
    const generic = sharedFailureFromDispatchError('launch_origin_changed');
    // Concurrent/stale observer: generic origin code lands after the precise one.
    const merged = mergeSharedErrorObservation({ error: 'POLICY_DENIED', failure: precise }, 'launch_origin_changed', generic);
    expect(merged).toEqual({ error: 'POLICY_DENIED', failure: precise });
    // A precise stored error without a structured failure is reclassified.
    const repaired = mergeSharedErrorObservation({ error: 'WORKDIR_REQUIRED' }, 'launch_origin_changed', generic);
    expect(repaired.error).toBe('WORKDIR_REQUIRED');
    expect(repaired.failure.recovery).toBe('new_batch');
    // Ordinary new errors still overwrite.
    const other = sharedFailureFromDispatchError('target_not_found_in_chat');
    expect(mergeSharedErrorObservation({}, 'target_not_found_in_chat', other)).toEqual({
      error: 'target_not_found_in_chat', failure: other,
    });
    // A stored generic origin error must not block a real new diagnosis.
    expect(mergeSharedErrorObservation({ error: 'launch_origin_changed' }, 'POLICY_DENIED', precise).error).toBe('POLICY_DENIED');
  });

  it('classifies launch receipts by stage, code and actionable recovery', () => {
    expect(sharedFailureFromLaunch({ code: 'POLICY_DENIED', message: 'dispatchLaunchPolicy is disabled', stage: 'prepare' }))
      .toEqual({ stage: 'prepare', reason: 'dispatchLaunchPolicy is disabled', recovery: 'new_batch' });
    expect(sharedFailureFromLaunch({ code: 'WORKDIR_REQUIRED', message: '不在这个 Bot 配置的目录范围内', stage: 'start' }))
      .toMatchObject({ stage: 'start', recovery: 'new_batch', reason: '不在这个 Bot 配置的目录范围内' });
    // Only the two known refusal codes surface the target message.
    expect(sharedFailureFromLaunch({ code: 'CAPACITY_UNAVAILABLE', message: 'busy', stage: 'prepare' }).reason)
      .toBe('CAPACITY_UNAVAILABLE');
    expect(sharedFailureFromLaunch({ code: 'DELIVERY_UNKNOWN', stage: 'resume' }).recovery).toBe('verify_delivery');
    expect(sharedFailureFromLaunch({ code: 'INTERNAL_ERROR', stage: 'dispatch' }).recovery).toBe('retry_same_turn');
    expect(sharedFailureFromLaunch({ code: 'SOME_NEW_CODE', stage: 'prepare' }).recovery).toBe('new_batch');
  });

  it('reuses the prior diagnostic only for a resume-stage same-code failure', () => {
    const prior = { stage: 'prepare' as const, reason: 'dispatchLaunchPolicy is not configured', recovery: 'new_batch' as const };
    expect(sharedFailureFromLaunch({ code: 'POLICY_DENIED', stage: 'resume', prior, priorError: 'POLICY_DENIED' })).toBe(prior);
    // A fresh prepare-stage refusal must not be swallowed by the old record.
    expect(sharedFailureFromLaunch({ code: 'POLICY_DENIED', stage: 'prepare', prior, priorError: 'POLICY_DENIED' }))
      .not.toBe(prior);
    // A different code is a new diagnostic even at resume stage.
    expect(sharedFailureFromLaunch({ code: 'WORKDIR_REQUIRED', stage: 'resume', prior, priorError: 'POLICY_DENIED' }).reason)
      .toBe('WORKDIR_REQUIRED');
  });

  it('classifies caught dispatch errors', () => {
    expect(sharedFailureFromDispatchError('delivery_unknown').recovery).toBe('verify_delivery');
    expect(sharedFailureFromDispatchError('launch_origin_changed').recovery).toBe('new_batch');
    expect(sharedFailureFromDispatchError('target_not_found_in_chat').recovery).toBe('retry_same_turn');
    expect(sharedFailureFromDispatchError('x'.repeat(250)).reason).toHaveLength(200);
    expect(sharedFailureFromDispatchError('').reason).toBe('dispatch_failed');
  });

  it('normalizes empty observe errors to a failure code (never a clear)', () => {
    expect(normalizeObservedError('')).toBe('dispatch_failed');
    expect(normalizeObservedError('   ')).toBe('dispatch_failed');
    expect(normalizeObservedError('POLICY_DENIED')).toBe('POLICY_DENIED');
    expect(normalizeObservedError('x'.repeat(250))).toHaveLength(200);
  });

  it('snapshot origin guidance is display-only and does not substitute the persisted code', () => {
    const retryPrior = { error: 'INTERNAL_ERROR', failure: { stage: 'start' as const, reason: 'INTERNAL_ERROR', recovery: 'retry_same_turn' as const } };
    const snap = originSnapshotFailure(retryPrior);
    expect(snap?.recovery).toBe('new_batch'); // later-turn display advice
    expect(originSnapshotFailure({ error: 'POLICY_DENIED' })).toBeDefined();
    expect(originSnapshotFailure(undefined)).toBeUndefined();
    expect(originSnapshotFailure({ error: 'launch_origin_changed' })).toBeUndefined();
  });

  it('blocks a same-code code-only resume observation from downgrading a precise diagnosis', () => {
    const precise = { stage: 'prepare' as const, reason: 'dispatchLaunchPolicy is disabled', recovery: 'new_batch' as const };
    const genericResume = { stage: 'resume' as const, reason: 'POLICY_DENIED', recovery: 'new_batch' as const };
    // precise -> generic (the overlapping B call): keep precise.
    const downgraded = mergeSharedErrorObservation({ error: 'POLICY_DENIED', failure: precise }, 'POLICY_DENIED', genericResume);
    expect(downgraded.failure).toBe(precise);
    // generic -> precise (fresh descriptive prepare/start): upgrade allowed.
    const upgraded = mergeSharedErrorObservation({ error: 'POLICY_DENIED', failure: genericResume }, 'POLICY_DENIED', precise);
    expect(upgraded.failure).toBe(precise);
    // Both code-only: last write wins, no special protection.
    const otherGeneric = { stage: 'resume' as const, reason: 'POLICY_DENIED', recovery: 'retry_same_turn' as const };
    expect(mergeSharedErrorObservation({ error: 'POLICY_DENIED', failure: genericResume }, 'POLICY_DENIED', otherGeneric).failure).toBe(otherGeneric);
    expect(isSpecificFailureReason(precise, 'POLICY_DENIED')).toBe(true);
    expect(isSpecificFailureReason(genericResume, 'POLICY_DENIED')).toBe(false);
  });

  it('keeps the owner recovery stored and derives caller-specific recovery in the view', () => {
    const ownerFailure = { stage: 'start' as const, reason: 'INTERNAL_ERROR', recovery: 'retry_same_turn' as const };
    // Server merge for a later origin observer must NOT rewrite the stored recovery.
    const merged = mergeSharedErrorObservation({ error: 'INTERNAL_ERROR', failure: ownerFailure }, 'launch_origin_changed', sharedFailureFromDispatchError('launch_origin_changed'));
    expect(merged.failure).toEqual(ownerFailure);
    // Build a row owned by turn A.
    const row = { target: 'cli_a', reports: [], launchTurn: 'turnA', error: 'INTERNAL_ERROR', failure: ownerFailure } as SharedRun['rows'][number];
    expect(effectiveFailureForViewer(row, 'turnA')?.recovery).toBe('retry_same_turn');
    expect(effectiveFailureForViewer(row, 'turnB')?.recovery).toBe('new_batch');
    expect(effectiveFailureForViewer(row)).toBe(ownerFailure);
    const unknownRow = { target: 'cli_a', reports: [], launchTurn: 'turnA', error: 'DELIVERY_UNKNOWN', failure: { stage: 'start' as const, reason: 'DELIVERY_UNKNOWN', recovery: 'verify_delivery' as const } } as SharedRun['rows'][number];
    expect(effectiveFailureForViewer(unknownRow, 'turnB')?.recovery).toBe('verify_delivery');
    expect(crossTurnRecovery('WORKDIR_REQUIRED')).toBe('new_batch');
  });

  it('reconciles top-level failures with the authoritative server rows', () => {
    const local = [
      { row: 'cli_a', error: 'launch_origin_changed', failure: { stage: 'dispatch' as const, reason: 'launch_origin_changed', recovery: 'new_batch' as const } },
      { row: 'cli_b', error: 'net_down' },
    ];
    const rows = [
      { target: 'cli_a', error: 'DELIVERY_UNKNOWN', failure: { stage: 'start' as const, reason: 'DELIVERY_UNKNOWN', recovery: 'verify_delivery' as const } },
      { target: 'cli_b' },
    ];
    const out = authoritativeSharedFailures(local, rows);
    expect(out[0]!.error).toBe('DELIVERY_UNKNOWN');
    expect(out[0]!.failure?.recovery).toBe('verify_delivery');
    // An observe that never persisted and a row with no report keeps the local diagnostic.
    expect(out[1]).toEqual({ row: 'cli_b', error: 'net_down' });
  });

  it('drops a local failure once a report cleared the server error, but keeps structured failure for error-only old daemons', () => {
    const local = [
      { row: 'cli_done', error: 'DELIVERY_UNKNOWN', failure: { stage: 'start' as const, reason: 'DELIVERY_UNKNOWN', recovery: 'verify_delivery' as const } },
      { row: 'cli_old', error: 'POLICY_DENIED', failure: { stage: 'prepare' as const, reason: 'dispatchLaunchPolicy is disabled', recovery: 'new_batch' as const } },
    ];
    const rows = [
      { target: 'cli_done', status: 'completed' as const },
      { target: 'cli_old', error: 'POLICY_DENIED' },
    ];
    const out = authoritativeSharedFailures(local, rows);
    expect(out).toHaveLength(1);
    expect(out[0]!.row).toBe('cli_old');
    expect(out[0]!.failure?.reason).toBe('dispatchLaunchPolicy is disabled');
  });

  it('includes an authoritative server error written by an overlapping call even with empty local failures', () => {
    // P2-G: this invocation skipped the row (stale accepted snapshot); another
    // call persisted accepted=true + POLICY_DENIED before the final show.
    const rows = [{ target: 'cli_a', accepted: true, error: 'POLICY_DENIED', failure: { stage: 'prepare' as const, reason: 'dispatchLaunchPolicy is disabled', recovery: 'new_batch' as const } }];
    const out = authoritativeSharedFailures([], rows);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ row: 'cli_a', error: 'POLICY_DENIED' });
  });

  it('classifies fresh vs replayed start terminal outcomes', () => {
    expect(sharedLaunchStage('prepared', 'failed')).toBe('start');
    expect(sharedLaunchStage('prepared', 'delivery_unknown')).toBe('start');
    expect(sharedLaunchStage('preparing', 'failed')).toBe('start');
    expect(sharedLaunchStage('failed', 'failed')).toBe('resume');
    expect(sharedLaunchStage('delivery_unknown', 'delivery_unknown')).toBe('resume');
    expect(sharedLaunchStage('prepared', 'awaiting_proof')).toBeUndefined();
  });

  it('marks legacy ou_ rows with a kickoff as dispatched rather than unaccepted', () => {
    run.rows = [
      { target: 'ou_legacy', role: 'bot', reports: [], kickoff: { at: 1, id: 'om_kick' } },
      { target: 'ou_none', role: 'bot', reports: [] },
    ] as SharedRun['rows'];
    const view = sharedView(run, false);
    expect(view.rows[0]!.state).toBe('dispatched');
    expect(view.rows[1]!.state).toBe('unaccepted');
  });

  it('advances updatedAt when publication/relay effect timestamps exist', () => {
    run.rows[0]!.kickoff = { at: 1, id: 'om_kick' };
    run.rows[0]!.reports = [{
      session: 's', id: 'r1', status: 'in_progress', content: 'x',
      publish: { queuedAt: 1000, at: 5000, id: 'om_pub' },
      relay: { queuedAt: 1000, at: 7000, id: 'relay_1' },
    }];
    const view = sharedView(run, false);
    expect(view.rows[0]!.updatedAt).toBe(7000);
  });

  it('validates the shared-run query flag combinations', () => {
    const run = 'cli_a.' + 'a'.repeat(32);
    const base = { runId: run, conflictsWithTreeFlags: false };
    expect(invalidSharedTreeQuery(base)).toBe(false);
    expect(invalidSharedTreeQuery({ ...base, runId: 'bad' })).toBe(true);
    expect(invalidSharedTreeQuery({ ...base, conflictsWithTreeFlags: true })).toBe(true);
    expect(invalidSharedTreeQuery({ ...base, row: 'cli_a', reportId: 'r1' })).toBe(false);
    expect(invalidSharedTreeQuery({ ...base, row: 'cli_a' })).toBe(true);
    expect(invalidSharedTreeQuery({ ...base, reportId: 'r1' })).toBe(true);
    expect(invalidSharedTreeQuery({ row: 'cli_a', reportId: 'r1', conflictsWithTreeFlags: false })).toBe(true);
    expect(invalidSharedTreeQuery({ ...base, row: 'cli_a', reportId: 'bad id!' })).toBe(true);
  });
});
