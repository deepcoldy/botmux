import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { assertReplayWindow, createSharedRun, recordSharedReport, sharedLaunchId, sharedView, readSharedReport, sharedCard, sharedSpec, sharedTransaction, type SharedRun } from '../src/core/shared-dispatch.js';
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
    expect(JSON.stringify(sharedCard(current)).replaceAll(String.fromCharCode(92), '')).toContain('cli_b');
    expect(JSON.stringify(current)).toBe(before);
  });
});
