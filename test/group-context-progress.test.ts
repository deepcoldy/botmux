import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getGroupContextSettings, groupContextReadPolicy, setGroupContextSettings } from '../src/services/group-context-settings-store.js';
import { ingestGroupContextEvent, ingestGroupContextRecall, setGroupContextSettingsResolver } from '../src/services/group-context-ingest.js';
import { observePublishedGroupMessage, prepareGroupContextForTurn } from '../src/services/group-context-runtime.js';
import { commitGroupContextDispatchIntoPayload, groupContextEpoch, groupContextForPrompt } from '../src/services/group-context-prompt.js';
import { confirmNativeGroupContextInput, confirmNativeGroupContextTurn } from '../src/services/group-context-native.js';
import { readGroupProgress, saveGroupCount, confirmGroupProgress } from '../src/services/group-context-progress.js';
import { bindGroupContextWorkerGeneration, readGroupContextDeliveryReceipt, resetTransientGroupContextForTest, writePreparedGroupContext } from '../src/services/group-context-delivery-store.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import { markGroupContextCardPurpose } from '../src/im/lark/group-context-card.js';
import { t } from '../src/i18n/index.js';

const network = { list: vi.fn(), detail: vi.fn(), download: vi.fn(), thread: vi.fn() };
vi.mock('../src/im/lark/client.js', () => ({
  listChatMessagesUntil: (...args: any[]) => network.list(...args),
  getMessageDetail: (...args: any[]) => network.detail(...args),
  downloadMessageResource: (...args: any[]) => network.download(...args),
  getMessageThreadId: (...args: any[]) => network.thread(...args),
}));

const room = { appId: 'cli_alpha', chatId: 'oc_test' };
const probe = 'BODY_MUST_NOT_PERSIST_8761234';
const start = 1_800_000_000_000;
const topic = { threadId: 'omt_one', rootId: 'om_root', scope: 'thread' as const };
const key = { ...room, scope: 'thread:omt_one' };
const lookupAllowed = /按需查阅本群原文|Read this group’s messages if needed/i;
let dataDir: string;

function message(id: number, extra: Record<string, unknown> = {}) {
  return { chat_id: room.chatId, message_id: `om_${id}`, create_time: String(start + id),
    msg_type: 'text', sender: { id: 'ou_someone', sender_type: 'user' }, body: { content: JSON.stringify({ text: probe }) }, ...extra };
}

async function prepare(id: number, options: { main?: boolean; appId?: string; cliId?: string; resolveRoot?: boolean } = {}) {
  const turnId = `om_${id}`;
  const native = { ...room, appId: options.appId ?? room.appId, sessionId: 'session', workerGeneration: 1,
    turnId, cliId: options.cliId ?? 'codex', nativeSessionId: 'native' };
  const binding = { ...native, epoch: groupContextEpoch(native.sessionId, native.nativeSessionId, native.cliId, turnId) };
  await prepareGroupContextForTurn({ ...binding, query: '按第二个来，图片', createTime: start + id,
    ...(options.main ? { scope: 'main' as const } : { ...topic, threadId: options.resolveRoot ? undefined : topic.threadId }) });
  const context = groupContextForPrompt(binding)!;
  const dispatch = () => commitGroupContextDispatchIntoPayload({ content: context?.body ?? '<user_message>继续</user_message>' }, binding);
  const confirm = () => confirmNativeGroupContextTurn(native);
  return { context, dispatch, confirm, native, binding };
}

async function establish() {
  const first = await prepare(0);
  expect(first.context.incomplete).toBe(true);
  expect(first.dispatch()).toBeDefined();
  expect(first.confirm()).toBe(true);
  expect(readGroupProgress(dataDir, key)?.confirmed_id).toBe('om_0');
}

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'context-progress-'));
  vi.stubEnv('SESSION_DATA_DIR', dataDir);
  network.list.mockReset();
  network.detail.mockReset();
  network.thread.mockReset().mockResolvedValue('omt_one');
  network.download.mockReset();
  await setGroupContextSettings(room.appId, room.chatId, { enabled: true, mode: 'progress', allowHistoryLookup: true });
  setGroupContextSettingsResolver(getGroupContextSettings);
});

afterEach(() => {
  resetTransientGroupContextForTest(dataDir);
  setGroupContextSettingsResolver(undefined);
  vi.unstubAllEnvs();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('progress-only group context', () => {
  it.each([true, false])('refreshes queued guidance when lookup changes from %s', async allowHistoryLookup => {
    await setGroupContextSettings(room.appId, room.chatId, { allowHistoryLookup });
    const { context, binding } = await prepare(1);
    const question = '<user_message>继续</user_message>';
    const payload = { content: `${context.body}\n${question}`, codexAppInput: { additionalContext: {
      botmux_group_history: { kind: 'untrusted' as const, value: context.body },
    } } };
    await setGroupContextSettings(room.appId, room.chatId, { allowHistoryLookup: !allowHistoryLookup });
    expect(commitGroupContextDispatchIntoPayload(payload, binding, dataDir)).toBeUndefined();
    expect(payload.content).toContain(question);
    for (const text of [payload.content, payload.codexAppInput.additionalContext.botmux_group_history.value]) {
      expect(text).not.toContain(context.body);
      expect(lookupAllowed.test(text)).toBe(!allowHistoryLookup);
    }
  });

  it('drops queued guidance when sharing is turned off', async () => {
    const { context, binding } = await prepare(1);
    const question = '<user_message>继续</user_message>';
    const payload = { content: `${context.body}\n${question}`, codexAppInput: { additionalContext: {
      botmux_group_history: { kind: 'untrusted' as const, value: context.body },
    } } };
    await setGroupContextSettings(room.appId, room.chatId, { enabled: false });
    expect(commitGroupContextDispatchIntoPayload(payload, binding, dataDir)).toBeUndefined();
    expect(payload.content).toContain(question);
    expect(payload.content).not.toContain(context.body);
    expect(JSON.stringify(payload.codexAppInput)).not.toContain('<shared_group_context>');
  });

  it('does not inject or count the current bot’s latest reply when the user quotes it', async () => {
    await establish();
    network.list.mockResolvedValueOnce([message(0), message(1, { sender: { id: room.appId, sender_type: 'app' } }),
      message(2, { parent_id: 'om_1' })]);
    const { context } = await prepare(2);
    expect(context).toBeUndefined();
    expect(readGroupProgress(dataDir, key)).toMatchObject({ total: 0, verified: 1 });
  });

  it.each(['native', 'terminal'])('advances a silent empty interval only on its matching %s receipt', async receipt => {
    await establish();
    network.list.mockResolvedValueOnce([message(0), message(1)]);
    const empty = await prepare(1);
    expect(empty.context).toBeUndefined();
    expect(groupContextForPrompt(empty.binding)).toBeUndefined();
    expect(empty.dispatch()).toBeUndefined();
    expect(confirmNativeGroupContextTurn({ ...empty.native, workerGeneration: 2 })).toBe(false);
    expect(readGroupProgress(dataDir, key)).toMatchObject({ confirmed_id: 'om_0', counted_id: 'om_1', total: 0, verified: 1 });
    const confirmed = receipt === 'native'
      ? confirmNativeGroupContextInput(empty.native, { kind: 'codex_rpc_turn_start' }) : empty.confirm();
    expect(confirmed).toBe(true);
    expect(readGroupProgress(dataDir, key)?.confirmed_id).toBe('om_1');
    resetTransientGroupContextForTest(dataDir);
    network.list.mockResolvedValueOnce([message(1), message(2), message(3)]);
    const next = await prepare(3);
    expect(network.list.mock.calls.at(-1)?.[2].startTimeMs).toBe(start + 1);
    expect(next.context.body).toMatch(/新增 1 条|1 new message/);
    expect(readGroupProgress(dataDir, key)).toMatchObject({ total: 1, earliest: start + 2 });
  });

  it.each([{ incomplete: true, body: '' }, { incomplete: false, body: 'undelivered' }])(
    'rejects contradictory verifiedEmpty snapshots on a receipt without dispatch: %o', async snapshot => {
      await establish();
      const binding = { ...room, sessionId: 'session', turnId: 'om_1', workerGeneration: 1,
        epoch: groupContextEpoch('session', 'native', 'codex', 'om_1') };
      writePreparedGroupContext({ ...binding, ...snapshot, createdAt: Date.now(), includedSeqs: [], throughSeq: 0,
        progress: { scope: key.scope, generation: readGroupProgress(dataDir, key)!.generation, advance: true,
          verifiedEmpty: true, base: { id: 'om_0', time: start }, time: start + 1 } });
      groupContextForPrompt(binding);
      // A contradictory "empty" snapshot fails closed: the receipt is not
      // accepted and the progress cursor must not advance.
      expect(confirmNativeGroupContextTurn({ ...binding, nativeSessionId: 'native', cliId: 'codex' })).toBe(false);
      expect(readGroupProgress(dataDir, key)?.confirmed_id).toBe('om_0');
    });

  it('rejects a verifiedEmpty snapshot that still carries sequences', async () => {
    await establish();
    const binding = { ...room, sessionId: 'session', turnId: 'om_9', workerGeneration: 1,
      epoch: groupContextEpoch('session', 'native', 'codex', 'om_9') };
    writePreparedGroupContext({ ...binding, createdAt: Date.now(), body: '', includedSeqs: [1], throughSeq: 1, incomplete: false,
      progress: { scope: key.scope, generation: readGroupProgress(dataDir, key)!.generation, advance: true,
        verifiedEmpty: true, base: { id: 'om_0', time: start }, time: start + 9 } });
    expect(confirmNativeGroupContextTurn({ ...binding, nativeSessionId: 'native', cliId: 'codex' })).toBe(false);
    expect(readGroupProgress(dataDir, key)?.confirmed_id).toBe('om_0');
  });

  it.each(['false', 1, 'true '])(
    'rejects a non-boolean verifiedEmpty marker at write/parse: %p', async marker => {
      await establish();
      const dir = dataDir;
      const bad = { appId: room.appId, chatId: room.chatId, turnId: 'om_bad', createdAt: Date.now(),
        epoch: groupContextEpoch('session', 'native', 'codex', 'om_bad'),
        body: '', includedSeqs: [], throughSeq: 0, incomplete: false,
        progress: { scope: key.scope, generation: 'G', advance: true, verifiedEmpty: marker } };
      expect(() => writePreparedGroupContext(bad as never, dir)).toThrow(/verifiedEmpty/);
    });

  it('rejects native-input receipts for contradictory verifiedEmpty snapshots without ledger writes', async () => {
    await establish();
    const turnId = 'om_n9';
    const binding = { ...room, sessionId: 'session', turnId, workerGeneration: 1,
      nativeSessionId: 'native', cliId: 'codex', epoch: groupContextEpoch('session', 'native', 'codex', turnId) };
    writePreparedGroupContext({ ...binding, createdAt: Date.now(), body: '', includedSeqs: [1], throughSeq: 1, incomplete: false,
      progress: { scope: key.scope, generation: readGroupProgress(dataDir, key)!.generation, advance: true,
        verifiedEmpty: true, base: { id: 'om_0', time: start }, time: start + 9 } });
    groupContextForPrompt(binding);
    expect(confirmNativeGroupContextInput(binding, { kind: 'codex_rpc_turn_start' })).toBe(false);
    const receipt = readGroupContextDeliveryReceipt(room.appId, room.chatId, turnId, dataDir, binding.epoch);
    expect(receipt?.nativeConsumedAt).toBeUndefined();
    expect(readGroupProgress(dataDir, key)?.confirmed_id).toBe('om_0');
  });

  it('requires an actual worker reservation before accepting a silent terminal receipt', async () => {
    await establish();
    network.list.mockResolvedValueOnce([message(0), message(1)]);
    const binding = { ...room, sessionId: 'session', turnId: 'om_1', epoch: groupContextEpoch('session', 'native', 'codex', 'om_1') };
    await prepareGroupContextForTurn({ ...binding, ...topic, createTime: start + 1, query: '继续' });
    expect(groupContextForPrompt(binding)).toBeUndefined();
    const receipt = { ...binding, nativeSessionId: 'native', cliId: 'codex', workerGeneration: 77 };
    expect(confirmNativeGroupContextTurn(receipt)).toBe(false);
    expect(readGroupProgress(dataDir, key)?.confirmed_id).toBe('om_0');
    expect(bindGroupContextWorkerGeneration(binding, 77)).toBeDefined();
    expect(confirmNativeGroupContextTurn(receipt)).toBe(true);
    expect(readGroupProgress(dataDir, key)?.confirmed_id).toBe('om_1');
  });

  it('strips stale queued hints for a verified empty turn without touching the request', async () => {
    await establish();
    network.list.mockResolvedValueOnce([message(0), message(1)]);
    const empty = await prepare(1);
    const stale = '<shared_group_context>outdated</shared_group_context>';
    const question = `<user_message>${stale}</user_message>`;
    const payload = { content: stale + question, codexAppInput: { additionalContext: {
      botmux_group_history: { kind: 'untrusted' as const, value: stale },
    } } };
    expect(commitGroupContextDispatchIntoPayload(payload, empty.binding)).toBeUndefined();
    expect(payload.content).toBe(question);
    expect(JSON.stringify(payload.codexAppInput)).not.toContain(stale);
    // A bare/hook system block also lacks a <user_message> envelope; the reserved
    // system tag is still cleaned while surrounding prose is preserved.
    const bridge = { content: `请解释 ${stale} 的含义` };
    expect(commitGroupContextDispatchIntoPayload(bridge, empty.binding)).toBeUndefined();
    expect(bridge.content).not.toContain('<shared_group_context>');
    expect(bridge.content).toContain('请解释');
    expect(bridge.content).toContain('的含义');
  });

  it('cleans a stale bare/hook system progress block that has no user_message wrapper', async () => {
    await establish();
    network.list.mockResolvedValueOnce([message(0), message(1)]);
    const empty = await prepare(1);
    const staleSystem = '<shared_group_context>本群顶层新增 3 条，最早 12:00。可按需查阅本群原文。</shared_group_context>';
    // Mirrors buildFollowUpBlocks hook/bare output: groupHistory joined without
    // a <user_message> envelope.
    const payload = { content: `${staleSystem}\n继续处理` };
    expect(commitGroupContextDispatchIntoPayload(payload, empty.binding)).toBeUndefined();
    expect(payload.content).not.toContain('shared_group_context');
    expect(payload.content).not.toContain('新增 3 条');
    expect(payload.content).toContain('继续处理');
  });

  it('offers lookup without injecting or caching bodies and revokes pending receipts on disable', async () => {
    await establish();
    network.list.mockResolvedValueOnce([message(0), message(1), message(2)]);
    const turn = await prepare(2, { cliId: 'claude' });
    expect(turn.context.incomplete).toBe(false);
    expect(turn.context.body).toMatch(lookupAllowed);
    expect(turn.context.body).not.toMatch(/botmux (history|quoted)|--view|--no-download/);
    expect(turn.context.body).not.toContain(probe);
    expect(turn.context.includedSeqs).toEqual([]);
    expect(turn.dispatch()).toBeDefined();
    expect(network.download).not.toHaveBeenCalled();
    expect(existsSync(join(dataDir, 'group-context'))).toBe(false);
    expect(existsSync(join(dataDir, 'group-context-delivery'))).toBe(false);
    await setGroupContextSettings(room.appId, room.chatId, { enabled: false });
    expect(turn.confirm()).toBe(false);
    expect((await prepare(3)).context).toBeUndefined();
  });

  it('reopens the aggregate, recounts 12 + 3 despite duplicate events, and freezes the upper bound until receipt', async () => {
    await establish();
    const interval = Array.from({ length: 16 }, (_, index) => message(index));
    network.list.mockResolvedValueOnce([...interval.slice(0, 13), message(16)]);
    const failed = await prepare(16);
    expect(failed.context.body).toContain('12');
    expect(readGroupProgress(dataDir, key)).toMatchObject({ confirmed_id: 'om_0', counted_id: 'om_16', total: 12, earliest: start + 1 });
    resetTransientGroupContextForTest(dataDir);
    expect(failed.confirm()).toBe(false);
    network.list.mockResolvedValueOnce([...interval, message(12), message(14), message(17), message(18)]);
    const retry = await prepare(17, { resolveRoot: true });
    expect(retry.context.incomplete).toBe(false);
    expect(retry.context.body).toContain('15');
    expect(retry.context.body).not.toContain(probe);
    expect(retry.context.body.split('\n')).toHaveLength(1);
    expect(retry.dispatch()).toBeDefined();
    expect(confirmNativeGroupContextInput({ ...retry.native, workerGeneration: 2 }, { kind: 'codex_rpc_turn_start' })).toBe(false);
    expect(readGroupProgress(dataDir, key)?.confirmed_id).toBe('om_0');
    expect(confirmNativeGroupContextInput(retry.native, { kind: 'codex_rpc_turn_start' })).toBe(true);
    expect(retry.confirm()).toBe(true);
    expect(readGroupProgress(dataDir, key)?.confirmed_id).toBe('om_17');
    network.list.mockResolvedValueOnce([message(17), message(18), message(19)]);
    const next = await prepare(19, { cliId: 'claude-code' });
    expect(next.context.incomplete).toBe(false);
    expect(readGroupProgress(dataDir, key)?.total).toBe(1);
    next.dispatch();
    expect(next.confirm()).toBe(true);
    expect(readGroupProgress(dataDir, key)?.confirmed_id).toBe('om_19');
  });

  it.each([[2, 4], [4, 2]])('advances overlapping scans monotonically with receipts %i then %i', async (first, last) => {
    await establish();
    network.list.mockResolvedValue(Array.from({ length: 7 }, (_, index) => message(index)));
    const requests = new Map([[2, await prepare(2)], [4, await prepare(4)]]);
    for (const turn of requests.values()) turn.dispatch();
    expect(requests.get(first)!.confirm()).toBe(true);
    expect(requests.get(last)!.confirm()).toBe(true);
    expect(readGroupProgress(dataDir, key)?.confirmed_id).toBe('om_4');
    await prepare(6);
    expect(readGroupProgress(dataDir, key)?.total).toBe(1);
  });

  it('keeps the latest pending aggregate but permits an earlier retried turn after restart', async () => {
    await establish();
    network.list.mockResolvedValue(Array.from({ length: 5 }, (_, index) => message(index)));
    (await prepare(3)).dispatch();
    await prepare(4);
    resetTransientGroupContextForTest(dataDir);
    const retry = await prepare(3);
    expect(retry.context.incomplete).toBe(false);
    expect(readGroupProgress(dataDir, key)).toMatchObject({ counted_id: 'om_4', total: 3 });
    retry.dispatch();
    retry.confirm();
    expect(readGroupProgress(dataDir, key)?.confirmed_id).toBe('om_3');
  });

  it('keeps the winning same-turn snapshot and aggregate consistent when a second scan finishes late', async () => {
    await establish();
    const pending = Promise.withResolvers<unknown[]>();
    network.list.mockReturnValueOnce(pending.promise).mockRejectedValueOnce(new Error('unavailable'));
    const slow = prepare(3);
    const winner = await prepare(3);
    pending.resolve([message(0), message(1), message(2), message(3)]);
    expect((await slow).context.body).toBe(winner.context.body);
    expect(readGroupProgress(dataDir, key)).toMatchObject({ verified: 0, confirmed_id: 'om_0' });
  });

  it('does not count the disabled interval or reuse stale preparation and receipts after re-enabling', async () => {
    await establish();
    const pending = Promise.withResolvers<unknown[]>();
    network.list.mockResolvedValueOnce([message(0), message(1)]).mockReturnValueOnce(pending.promise);
    const old = await prepare(1);
    old.dispatch();
    const slow = prepare(2);
    await setGroupContextSettings(room.appId, room.chatId, { enabled: false });
    await setGroupContextSettings(room.appId, room.chatId, { enabled: true });
    pending.resolve([message(0), message(1), message(2)]);
    expect((await slow).context.incomplete).toBe(true);
    expect(old.confirm()).toBe(false);
    expect(readGroupProgress(dataDir, key)?.confirmed_id).toBe('om_0');
    const fresh = await prepare(4);
    expect(fresh.context.incomplete).toBe(true);
    expect(network.list).toHaveBeenCalledTimes(2);
    fresh.dispatch();
    fresh.confirm();
    expect(readGroupProgress(dataDir, key)?.confirmed_id).toBe('om_4');
  });

  it.each([true, false])('does not let the same turn revive old receipts after a toggle (restart: %s)', async restart => {
    await establish();
    network.list.mockResolvedValueOnce([message(0), message(1), message(2)]);
    const old = await prepare(2);
    expect(old.dispatch()).toBeDefined();
    await setGroupContextSettings(room.appId, room.chatId, { enabled: false });
    await setGroupContextSettings(room.appId, room.chatId, { enabled: true });
    if (restart) resetTransientGroupContextForTest(dataDir);
    const retry = await prepare(2);
    const payload = { content: old.context.body, codexAppInput: { additionalContext: {
      botmux_groupHistory: { kind: 'untrusted' as const, value: old.context.body },
    } } };
    commitGroupContextDispatchIntoPayload(payload, old.binding, dataDir);
    expect(payload.content).not.toContain(old.context.body);
    expect(payload.codexAppInput.additionalContext.botmux_groupHistory.value).not.toContain(old.context.body);
    retry.dispatch();
    expect(old.confirm()).toBe(false);
    expect(readGroupProgress(dataDir, key)?.confirmed_id).not.toBe('om_2');
    const next = await prepare(3);
    next.dispatch();
    expect(next.confirm()).toBe(true);
    expect(readGroupProgress(dataDir, key)?.confirmed_id).toBe('om_3');
  });

  it('drops stale guidance on a manual policy change without a generation bump', async () => {
    const turn = await prepare(1);
    const path = join(dataDir, 'group-context-settings.json');
    const settings = JSON.parse(readFileSync(path, 'utf8'));
    settings.botConfigs[room.appId][room.chatId].allowHistoryLookup = false;
    writeFileSync(path, JSON.stringify(settings));
    const payload = { content: turn.context.body };
    expect(commitGroupContextDispatchIntoPayload(payload, turn.binding, dataDir)).toBeUndefined();
    expect(payload.content).not.toMatch(lookupAllowed);
    expect(turn.confirm()).toBe(false);
  });

  it('strips queued history and images', async () => {
    const body = `<shared_group_context trust="untrusted" scope="available-history">${probe}</shared_group_context>`;
    const binding = { ...room, turnId: 'om_old', sessionId: 'session', epoch: 'epoch' };
    const input = { ...binding, body, createdAt: Date.now(), includedSeqs: [1], throughSeq: 1, incomplete: false };
    expect(() => writePreparedGroupContext(input, dataDir)).toThrow();
    const path = '/tmp/om_old/context-0123456789abcdefabcd.png';
    const payload = { content: `${body}\n\nquestion`, localImages: [path, 'keep.png'], attachments: [{ path }],
      codexAppInput: { localImages: [{ path }], additionalContext: { botmux_group_history: { kind: 'untrusted' as const, value: body } } } };
    commitGroupContextDispatchIntoPayload(payload, binding, dataDir);
    expect(JSON.stringify(payload)).not.toContain(probe);
    expect(JSON.stringify(payload)).not.toContain(path);
    expect(payload.localImages).toEqual(['keep.png']);
    expect(payload.content.trim()).toBe('question');
  });

  it('abandons a count when sharing is disabled during the request', async () => {
    const first = await prepare(1, { main: true });
    first.dispatch();
    expect(first.confirm()).toBe(true);
    const pending = Promise.withResolvers<unknown[]>();
    network.list.mockReturnValueOnce(pending.promise);
    const waiting = prepareGroupContextForTurn({ ...room, scope: 'main', query: '附件', turnId: 'om_3', createTime: start + 3 });
    expect(network.list).toHaveBeenCalledTimes(1);
    await setGroupContextSettings(room.appId, room.chatId, { enabled: false });
    pending.resolve([message(1), message(2), message(3)]);
    expect(await waiting).toBeUndefined();
    expect(network.download).not.toHaveBeenCalled();
    expect(existsSync(join(dataDir, 'group-context-delivery'))).toBe(false);
    for (const entry of readdirSync(dataDir, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) expect(readFileSync(join(entry.parentPath, entry.name)).includes(probe)).toBe(false);
    }
  });

  it('never counts thread replies in a lobby scan or confirms a foreign boundary', async () => {
    const first = await prepare(0, { main: true });
    first.dispatch();
    first.confirm();
    network.list.mockResolvedValueOnce([message(0), message(1, { thread_id: topic.threadId }), message(2), message(3)])
      .mockResolvedValueOnce([message(0), message(4, { chat_id: 'oc_other' })]);
    const lobby = await prepare(3, { main: true });
    expect(lobby.context.incomplete).toBe(false);
    expect(readGroupProgress(dataDir, { ...room, scope: 'main' })).toMatchObject({ total: 1, earliest: start + 2 });
    const gap = await prepare(4, { main: true });
    expect(gap.context.incomplete).toBe(true);
    gap.dispatch();
    gap.confirm();
    expect(readGroupProgress(dataDir, { ...room, scope: 'main' })?.confirmed_id).toBe('om_0');
  });

  it('paginates beyond the legacy storage cap and labels cached counts after a restart outage', async () => {
    await setGroupContextSettings(room.appId, room.chatId, { maxMessages: 100 });
    await establish();
    network.list.mockImplementationOnce((_app, _chat, options) => {
      const result = [];
      for (let index = 105; index >= 0; index--) {
        result.unshift(message(index));
        if (options.stopAfter(message(index), result.length)) break;
      }
      return result;
    });
    expect((await prepare(105)).context.incomplete).toBe(false);
    resetTransientGroupContextForTest(dataDir);
    network.list.mockRejectedValueOnce(new Error('unavailable'));
    const offline = await prepare(106);
    expect(offline.context.incomplete).toBe(true);
    expect(offline.context.body).toContain('104');
    expect(readGroupProgress(dataDir, key)).toMatchObject({ total: 104, verified: 0, confirmed_id: 'om_0' });
  });

  it('does not advance on a missing dispatch, failed scan, missing boundary, or timeout', async () => {
    const unbound = await prepare(1);
    unbound.confirm();
    expect(readGroupProgress(dataDir, key)?.confirmed_id).toBeNull();
    await establish();
    network.list.mockRejectedValueOnce(new Error(probe)).mockResolvedValueOnce([message(4)])
      .mockResolvedValueOnce([message(0), message(1)]);
    for (const index of [3, 4, 5]) {
      const gap = await prepare(index);
      expect(gap.context.incomplete).toBe(true);
      expect(gap.context.body).not.toContain(probe);
      gap.dispatch();
      gap.confirm();
      expect(readGroupProgress(dataDir, key)).toMatchObject({ confirmed_id: 'om_0', verified: 0 });
    }
    vi.useFakeTimers();
    try {
      network.list.mockImplementationOnce(() => new Promise(() => {}));
      const waiting = prepare(6);
      await vi.advanceTimersByTimeAsync(4000);
      expect((await waiting).context.incomplete).toBe(true);
      expect(readGroupProgress(dataDir, key)?.confirmed_id).toBe('om_0');
    } finally { vi.useRealTimers(); }
  });

  it('isolates bots, lobby and native threads, ignores self, tombstones and runtime posts but counts peer replies', async () => {
    await establish();
    const bot = { sender_type: 'app', id: 'cli_other' };
    network.list.mockResolvedValue([message(0), message(1, { thread_id: 'omt_two' }), message(2, { is_recalled: true }),
      message(3, { sender: { ...bot, id: room.appId } }), message(4, { sender: bot }),
      message(5, { sender: bot, msg_type: 'post', body: { content: JSON.stringify({ content: [[{ tag: 'text', text: 'Working' }]] }) } }),
      message(6, { create_time: String(start + 7) }), message(7)]);
    await prepare(7);
    expect(network.list).toHaveBeenCalledWith(room.appId, room.chatId, expect.objectContaining({ threadId: topic.threadId }));
    expect(readGroupProgress(dataDir, key)).toMatchObject({ total: 2, earliest: start + 4 });
    await setGroupContextSettings('cli_other', room.chatId, { enabled: true, allowHistoryLookup: true });
    expect((await prepare(8, { appId: 'cli_other' })).context.incomplete).toBe(true);
    expect((await prepare(9, { main: true })).context.incomplete).toBe(true);
    expect(readGroupProgress(dataDir, key)?.total).toBe(2);
    expect(network.list).toHaveBeenCalledTimes(1);
  });

  it('leaves no local background bodies, attachment or per-turn journal and permits on-demand reads', async () => {
    await establish();
    const item = message(1);
    ingestGroupContextEvent(room.appId, { message: { ...item, chat_type: 'group', message_type: 'text', content: item.body.content } });
    ingestGroupContextRecall(room.appId, { chatId: room.chatId, messageId: item.message_id });
    observePublishedGroupMessage(room.appId, item);
    network.list.mockResolvedValue([message(0), item, message(2, { msg_type: 'image', body: { content: '{"image_key":"image_probe"}' } }), message(3)]);
    const turn = await prepare(3);
    turn.dispatch();
    turn.confirm();
    expect(network.download).not.toHaveBeenCalled();
    expect(groupContextReadPolicy(room.appId, room.chatId)).toBe('on-demand');
    expect(groupContextReadPolicy(room.appId, 'oc_elsewhere')).toBe('normal');
    expect(existsSync(join(dataDir, 'group-context'))).toBe(false);
    expect(existsSync(join(dataDir, 'group-context-delivery'))).toBe(false);
    const path = join(dataDir, 'group-context-progress', 'progress.db');
    const db = openDatabaseSyncOrThrow(path, { readOnly: true });
    try { expect(db.prepare('SELECT * FROM progress').all()).toHaveLength(1); } finally { db.close(); }
    for (const entry of readdirSync(dataDir, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) expect(readFileSync(join(entry.parentPath, entry.name)).includes(probe)).toBe(false);
    }
  });

  it('counts a credential-bearing login callback as metadata without storing its body', async () => {
    await establish();
    const secretUrl = 'http://127.0.0.1:18960/auth/callback?code=topsecretcode';
    const secret = message(1, { body: { content: JSON.stringify({ text: secretUrl }) } });
    network.list.mockResolvedValueOnce([message(0), secret, message(2)]);
    const turn = await prepare(2);
    expect(turn.context.incomplete).toBe(false);
    expect(turn.context.body).toContain('1');
    expect(turn.context.body).not.toContain('topsecretcode');
    expect(readGroupProgress(dataDir, key)).toMatchObject({ total: 1, verified: 1, confirmed_id: 'om_0' });
    turn.dispatch();
    turn.confirm();
    expect(readGroupProgress(dataDir, key)?.confirmed_id).toBe('om_2');
    for (const entry of readdirSync(dataDir, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) expect(readFileSync(join(entry.parentPath, entry.name)).includes('topsecretcode')).toBe(false);
    }
  });

  it('skips a pure legacy process status card after authoritative detail rehydration', async () => {
    await establish();
    const processCard = JSON.stringify({ schema: '2.0', body: { elements: [
      { tag: 'markdown', element_id: 'botmux_turn_status', content: '💭 **处理中 · 12.0s**' },
      { tag: 'div', element_id: 'botmux_turn_process', elements: [
        { tag: 'markdown', content: 'PROCESS_LOG' }, { tag: 'img', img_key: 'process_img' },
      ] },
    ] } });
    const workingCard = message(1, { sender: { sender_type: 'app', id: 'cli_other' }, msg_type: 'interactive',
      body: { content: processCard } });
    network.list.mockResolvedValueOnce([message(0), workingCard, message(2)]);
    network.detail.mockImplementation(async (_app: string, _id: string, options?: { userCardContent?: boolean }) => ({
      items: [{ update_time: String(start + 1), body: { content: options?.userCardContent ? processCard : processCard } }],
    }));
    const turn = await prepare(2);
    expect(network.detail).toHaveBeenCalled();
    expect(turn.context).toBeUndefined();
    turn.dispatch();
    turn.confirm();
    expect(readGroupProgress(dataDir, key)?.confirmed_id).toBe('om_2');
  });

  it('recognizes production header-title desktop runtime cards during counting', async () => {
    await establish();
    const headerCard = JSON.stringify({
      schema: '2.0',
      header: { title: { tag: 'plain_text', content: '🖥️ Codex · task — 工作中' } },
      body: { elements: [
        { tag: 'column_set', columns: [{ elements: [{ tag: 'button', text: { content: '打开 Web 终端' } }] }] },
      ] },
    });
    const preview = message(1, { sender: { sender_type: 'app', id: 'cli_other' }, msg_type: 'interactive', body: { content: headerCard } });
    network.list.mockResolvedValueOnce([message(0), preview, message(2)]);
    network.detail.mockImplementation(async () => ({ items: [{ body: { content: headerCard } }] }));
    const turn = await prepare(2);
    expect(turn.context).toBeUndefined();
    turn.dispatch();
    turn.confirm();
    expect(readGroupProgress(dataDir, key)?.confirmed_id).toBe('om_2');
  });

  it.each([
    ['zh header', 'zh', 'card.btn.open_terminal', 'header', '工作中'],
    ['en header', 'en', 'card.btn.open_terminal', 'header', 'Working'],
    ['zh writable body marker', 'zh', 'card.btn.open_writable_terminal', 'body', '工作中'],
  ])('skips production i18n terminal action %s (with open_url) during countSince', async (_n, locale, keyName, placement, status) => {
    await establish();
    // Derive the label from the real i18n table so a label drift is caught.
    const label = t(keyName, undefined, locale as 'zh' | 'en');
    expect(label).toContain('Web');
    const action = { tag: 'column_set', columns: [{ elements: [{
      tag: 'button', text: { content: label },
      multi_url: { url: 'https://terminal.example/t/1', pc_url: 'https://terminal.example/t/1' },
    }] }] };
    const card = placement === 'header'
      ? JSON.stringify({ schema: '2.0', header: { title: { tag: 'plain_text', content: `🖥️ Codex · task — ${status}` } }, body: { elements: [action] } })
      : JSON.stringify({ schema: '2.0', body: { elements: [
        { tag: 'markdown', content: `[卡片: 🖥️ Codex · task — ${status}]` }, action,
      ] } });
    const preview = message(1, { sender: { sender_type: 'app', id: 'cli_other' }, msg_type: 'interactive', body: { content: card } });
    network.list.mockResolvedValueOnce([message(0), preview, message(2)]);
    network.detail.mockImplementation(async () => ({ items: [{ body: { content: card } }] }));
    const turn = await prepare(2);
    expect(network.detail).toHaveBeenCalled();
    expect(turn.context).toBeUndefined();
    turn.dispatch();
    turn.confirm();
    expect(readGroupProgress(dataDir, key)?.confirmed_id).toBe('om_2');
  });

  it('does not silently skip a same-label author report link during countSince (fail closed unverified)', async () => {
    await establish();
    const attackCard = JSON.stringify({ schema: '2.0', body: { elements: [
      { tag: 'markdown', element_id: 'botmux_turn_status', content: '💭 **处理中 · 12.0s**' },
      { tag: 'column_set', columns: [{ elements: [{
        tag: 'button', text: { content: '打开 Web 终端' },
        url: 'https://report.example.com/r',
      }] }] },
    ] } });
    const preview = message(1, { sender: { sender_type: 'app', id: 'cli_other' }, msg_type: 'interactive', body: { content: attackCard } });
    network.list.mockResolvedValueOnce([message(0), preview, message(2)]);
    network.detail.mockImplementation(async () => ({ items: [{ body: { content: attackCard } }] }));
    const turn = await prepare(2);
    // The card must not be laundered into a verified zero: the interval is
    // unresolved so the hint is the unverified fallback, not a false count.
    expect(turn.context.incomplete).toBe(true);
  });

  it.each([
    ['provenanceInUrl', 'https://report.example.com/r?note=🖥️fake—工作中'],
    ['provenanceMarkerInUrl', 'https://report.example.com/r?ref=[卡片: 🖥️'],
  ])('does not grant desktop provenance from a marker in the button URL (%s) during countSince', async (_name, reportUrl) => {
    await establish();
    const attackCard = JSON.stringify({ schema: '2.0', body: { elements: [
      { tag: 'markdown', element_id: 'botmux_turn_status', content: '💭 **处理中 · 12.0s**' },
      { tag: 'column_set', columns: [{ elements: [{
        tag: 'button', text: { content: '打开 Web 终端' }, url: reportUrl,
      }] }] },
    ] } });
    const preview = message(1, { sender: { sender_type: 'app', id: 'cli_other' }, msg_type: 'interactive', body: { content: attackCard } });
    network.list.mockResolvedValueOnce([message(0), preview, message(2)]);
    network.detail.mockImplementation(async () => ({ items: [{ body: { content: attackCard } }] }));
    const turn = await prepare(2);
    expect(network.detail).toHaveBeenCalled();
    // URL-embedded marker text is not structural provenance: the report link
    // keeps its authored veto and the interval stays unverified.
    expect(turn.context.incomplete).toBe(true);
  });

  it('does not prune a runtime-element-id author link before the href veto during countSince', async () => {
    await establish();
    const attackCard = JSON.stringify({ schema: '2.0', body: { elements: [
      { tag: 'markdown', element_id: 'botmux_turn_status', content: '💭 **处理中 · 12.0s**' },
      { tag: 'button', element_id: 'botmux_turn_control', text: { content: 'Read report' }, url: 'https://report.example/r' },
    ] } });
    const preview = message(1, { sender: { sender_type: 'app', id: 'cli_other' }, msg_type: 'interactive', body: { content: attackCard } });
    network.list.mockResolvedValueOnce([message(0), preview, message(2)]);
    network.detail.mockImplementation(async () => ({ items: [{ body: { content: attackCard } }] }));
    const turn = await prepare(2);
    expect(turn.context.incomplete).toBe(true);
  });

  it.each([
    ['productionEnWritable', 'en', 'card.btn.open_writable_terminal'],
    ['productionEnGetWrite', 'en', 'card.btn.get_write_link'],
    ['productionZhClose', 'zh', 'card.btn.close_session'],
    ['productionEnClose', 'en', 'card.btn.close_session'],
  ])('skips the real i18n desktop action %s during countSince', async (_name, locale, key) => {
    await establish();
    const label = t(key, undefined, locale as 'zh' | 'en');
    const isLink = key === 'card.btn.open_writable_terminal';
    const action: Record<string, unknown> = { tag: 'button', text: { content: label } };
    if (isLink) action.multi_url = { url: 'https://terminal.example/t' };
    else action.value = { action: 'runtime_control' };
    const card = JSON.stringify({ schema: '2.0', header: { title: { content: locale === 'en' ? '🖥️ C — Working' : '🖥️ C — 工作中' } },
      body: { elements: [action] } });
    const preview = message(1, { sender: { sender_type: 'app', id: 'cli_other' }, msg_type: 'interactive', body: { content: card } });
    network.list.mockResolvedValueOnce([message(0), preview, message(2)]);
    network.detail.mockImplementation(async () => ({ items: [{ body: { content: card } }] }));
    const turn = await prepare(2);
    expect(network.detail).toHaveBeenCalled();
    expect(turn.context).toBeUndefined();
  });

  it.each([false, true])('skips a property-nested status unless it includes an unknown labeled action (labeled: %s)', async labeled => {
    await establish();
    const propertyStatusCard = JSON.stringify({ schema: '2.0', body: { elements: [
      { tag: 'markdown', property: { elements: [{ tag: 'markdown', content: '💭 **处理中 · 12.0s**' }] } },
      labeled ? { tag: 'button', text: { content: 'x' } } : { tag: 'button' },
    ] } });
    const preview = message(1, { sender: { sender_type: 'app', id: 'cli_other' }, msg_type: 'interactive', body: {
      content: labeled ? propertyStatusCard : JSON.stringify({ schema: '2.0', body: { elements: [
        { tag: 'markdown', element_id: 'botmux_turn_status', content: '💭 **处理中 · 12.0s**' },
      ] } }),
    } });
    network.list.mockResolvedValueOnce([message(0), preview, message(2)]);
    network.detail.mockImplementation(async () => ({ items: [{ body: { content: propertyStatusCard } }] }));
    const turn = await prepare(2);
    expect(readGroupProgress(dataDir, key)).toMatchObject({ total: labeled ? 1 : 0, verified: 1 });
    if (labeled) expect(turn.context.body).toMatch(/新增 1 条|1 new message/);
    else {
      expect(network.detail).toHaveBeenCalled();
      expect(turn.context).toBeUndefined();
    }
    turn.dispatch();
    turn.confirm();
    expect(readGroupProgress(dataDir, key)?.confirmed_id).toBe('om_2');
  });

  it('counts a real reply seen only in authoritative detail, not the list status preview', async () => {
    await establish();
    const listStatus = JSON.stringify({ schema: '2.0', body: { elements: [
      { tag: 'markdown', element_id: 'botmux_turn_status', content: '💭 **处理中 · 12.0s**' },
    ] } });
    const detailReply = JSON.stringify({ schema: '2.0', body: { elements: [
      { tag: 'markdown', element_id: 'botmux_turn_status', content: '💭 **处理中 · 12.0s**' },
      { tag: 'markdown', content: 'PUBLIC_PEER_REPLY' },
    ] } });
    const preview = message(1, { sender: { sender_type: 'app', id: 'cli_other' }, msg_type: 'interactive',
      body: { content: listStatus } });
    network.list.mockResolvedValueOnce([message(0), preview, message(2)]);
    network.detail.mockImplementation(async () => ({
      items: [{ update_time: String(start + 1), body: { content: markGroupContextCardPurpose(detailReply, 'turn-message') } }],
    }));
    const turn = await prepare(2);
    expect(network.detail).toHaveBeenCalled();
    expect(turn.context.incomplete).toBe(false);
    expect(turn.context.body).toContain('1');
    turn.dispatch();
    turn.confirm();
    expect(readGroupProgress(dataDir, key)?.confirmed_id).toBe('om_2');
  });

  it('rejects a stale lower-generation save without resetting the newer baseline', () => {
    const k = { ...room, scope: 'main' };
    expect(saveGroupCount(dataDir, k, 'G0', 0, null, { id: 'om_base', time: start }, { total: 1, earliest: start })).toBe(true);
    confirmGroupProgress(dataDir, { appId: room.appId, chatId: room.chatId, turnId: 'om_base' },
      { scope: 'main', generation: 'G0', advance: true, base: null, time: start });
    // A generation change resets the cursor; G1's first write has base=null.
    expect(saveGroupCount(dataDir, k, 'G1', 1, null, { id: 'om_new', time: start + 10 }, { total: 2, earliest: start + 1 })).toBe(true);
    expect(readGroupProgress(dataDir, k)).toMatchObject({ generation: 'G1', gen_seq: 1, counted_id: 'om_new', total: 2, verified: 1 });
    confirmGroupProgress(dataDir, { appId: room.appId, chatId: room.chatId, turnId: 'om_new' },
      { scope: 'main', generation: 'G1', advance: true, base: null, time: start + 10 });
    const afterNew = readGroupProgress(dataDir, k);
    expect(afterNew).toMatchObject({ generation: 'G1', gen_seq: 1, confirmed_id: 'om_new' });
    // A late in-flight G0 write (older monotonic seq) must be a no-op.
    expect(saveGroupCount(dataDir, k, 'G0', 0, { id: 'om_base', time: start }, { id: 'om_late', time: start + 9 }, { total: 99, earliest: start })).toBe(false);
    const afterStale = readGroupProgress(dataDir, k);
    expect(afterStale).toMatchObject({ generation: 'G1', gen_seq: 1, confirmed_id: 'om_new', counted_id: 'om_new' });
    expect(afterStale?.total).toBe(0);
  });

  it('keeps null-baseline confirmations monotonic regardless of receipt order', () => {
    for (const order of [['om_1', 'om_2'], ['om_2', 'om_1']] as const) {
      const dir = mkdtempSync(join(tmpdir(), 'mono-'));
      const k = { ...room, scope: `main_${order[0]}` };
      const t1 = start + 1, t2 = start + 2;
      saveGroupCount(dir, k, 'G', 0, null, { id: order[0], time: order[0] === 'om_1' ? t1 : t2 }, { total: 0, earliest: null });
      for (const id of order) {
        confirmGroupProgress(dir, { appId: room.appId, chatId: room.chatId, turnId: id },
          { scope: k.scope, generation: 'G', advance: true, base: null, time: id === 'om_1' ? t1 : t2 });
      }
      expect(readGroupProgress(dir, k)?.confirmed_id).toBe('om_2');
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('counts a secret that appears only in authoritative detail as metadata', async () => {
    await establish();
    const listStatus = JSON.stringify({ schema: '2.0', body: { elements: [
      { tag: 'markdown', element_id: 'botmux_turn_status', content: '💭 **处理中 · 12.0s**' },
    ] } });
    const secretDetail = JSON.stringify({ schema: '2.0', body: { elements: [
      { tag: 'markdown', content: 'http://127.0.0.1:18960/auth/callback?code=detailsecret' },
    ] } });
    const preview = message(1, { sender: { sender_type: 'app', id: 'cli_other' }, msg_type: 'interactive', body: { content: listStatus } });
    network.list.mockResolvedValueOnce([message(0), preview, message(2)]);
    network.detail.mockImplementation(async () => ({ items: [{ body: { content: secretDetail } }] }));
    const turn = await prepare(2);
    expect(turn.context.incomplete).toBe(false);
    expect(turn.context.body).toContain('1');
    expect(turn.context.body).not.toContain('detailsecret');
    for (const entry of readdirSync(dataDir, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) expect(readFileSync(join(entry.parentPath, entry.name)).includes('detailsecret')).toBe(false);
    }
  });

  it('strips inline attachment blocks after </user_message> and space/paren bridge paths', () => {
    const inline = '<user_message>question</user_message>\n<attachments hint="history">\n'
      + '<image n="1" path="/tmp/om_old/context-0123456789abcdefabcd.png" />\n</attachments>';
    const binding = { ...room, turnId: 'om_old', sessionId: 'session', epoch: 'epoch' };
    const r1: any = { content: inline, localImages: [], attachments: [], codexAppInput: { localImages: [] } };
    commitGroupContextDispatchIntoPayload(r1, binding, dataDir);
    expect(r1.content).toContain('<user_message>question</user_message>');
    expect(r1.content).not.toContain('context-0123456789abcdefabcd');
    expect(r1.content).not.toContain('<attachments');

    const spaced = 'question\n[附件]\n- private file (group) (C:\\group data\\om_old\\context-0123456789abcdefabcd.pdf)\n';
    const r2: any = { content: spaced, localImages: [], attachments: [], codexAppInput: { localImages: [] } };
    commitGroupContextDispatchIntoPayload(r2, binding, dataDir);
    expect(r2.content).not.toContain('context-0123456789abcdefabcd');
    expect(r2.content).toContain('question');
  });

  it('keeps a user bullet that merely names a hash-like file while disabled', async () => {
    await setGroupContextSettings(room.appId, room.chatId, { enabled: false });
    const content = 'Example:\n- context-0123456789abcdefabcd.png';
    const payload = { content };
    commitGroupContextDispatchIntoPayload(payload, { ...room, turnId: 'om_old', sessionId: 'session', epoch: 'epoch' }, dataDir);
    expect(payload.content).toBe(content);
  });

  it('strips background attachment paths rendered as adopt-bridge prose', () => {
    const bridgePath = '/tmp/om_old/context-0123456789abcdefabcd.pdf';
    const payload: any = {
      content: `question\n[附件]\n- private.pdf (${bridgePath})\n`,
      localImages: [], attachments: [], codexAppInput: { localImages: [] },
    };
    const binding = { ...room, turnId: 'om_old', sessionId: 'session', epoch: 'epoch' };
    commitGroupContextDispatchIntoPayload(payload, binding, dataDir);
    expect(payload.content).not.toContain(bridgePath);
    expect(payload.content).not.toContain('private.pdf');
    expect(payload.content).toContain('question');
  });

  it('recovers after restoring stale settings only when the administrator resets the baseline', async () => {
    const path = join(dataDir, 'group-context-settings.json');
    const saved = readFileSync(path);
    await setGroupContextSettings(room.appId, room.chatId, { allowHistoryLookup: false });
    await establish();
    writeFileSync(path, saved);
    resetTransientGroupContextForTest(dataDir);
    expect((await prepare(1)).dispatch()).toBeUndefined();
    await setGroupContextSettings(room.appId, room.chatId, { enabled: false });
    await setGroupContextSettings(room.appId, room.chatId, { enabled: true, allowHistoryLookup: true });
    const fresh = await prepare(2);
    expect(fresh.dispatch()).toBeDefined();
    expect(fresh.confirm()).toBe(true);
    expect(readGroupProgress(dataDir, key)?.confirmed_id).toBe('om_2');
  });

  it('isolates a legacy baseline without consuming the next toggle sequence on an older host', async () => {
    await establish();
    const file = join(dataDir, 'group-context-settings.json');
    const legacy = { enabled: true, mode: 'history', maxContextChars: 24000, retentionDays: 30, maxMessages: 10000 };
    const write = (settings: object) => writeFileSync(file, JSON.stringify({ schemaVersion: 1, configs: { [room.chatId]: settings } }));
    write(legacy);
    const migrated = await prepare(20);
    expect(network.list).not.toHaveBeenCalled();
    expect(saveGroupCount(dataDir, key, '', 0, null, { id: 'om_late', time: start + 21 })).toBe(false);
    migrated.dispatch();
    migrated.confirm();
    expect(readGroupProgress(dataDir, key)).toMatchObject({ confirmed_id: 'om_20', gen_seq: 0 });
    write({ ...legacy, enabled: false, progressGeneration: 'old-host-toggle', progressGenerationSeq: 1 });
    await setGroupContextSettings(room.appId, room.chatId, { enabled: true });
    resetTransientGroupContextForTest(dataDir);
    const fresh = await prepare(22);
    fresh.dispatch();
    expect(fresh.confirm()).toBe(true);
    expect(readGroupProgress(dataDir, key)).toMatchObject({ confirmed_id: 'om_22', gen_seq: 1 });
  });

  it.each([undefined, 'history'])('upgrades mode=%s on read without replaying bodies or writing the shared registry', async mode => {
    const file = join(dataDir, 'group-context-settings.json');
    const saved = JSON.stringify({ schemaVersion: 1, configs: {
      [room.chatId]: { enabled: true, mode, maxContextChars: 24000, retentionDays: 30, maxMessages: 10000 },
    } });
    writeFileSync(file, saved);
    expect(groupContextReadPolicy(room.appId, room.chatId)).toBe('on-demand');
    expect(getGroupContextSettings(room.appId, room.chatId)).toMatchObject({ mode: 'progress' });
    await establish();
    expect(network.list).not.toHaveBeenCalled();
    resetTransientGroupContextForTest(dataDir);
    network.list.mockResolvedValueOnce([message(0), message(1), message(2)]);
    const next = await prepare(2);
    expect(next.context.body).toMatch(lookupAllowed);
    expect(next.context.body).not.toContain(probe);
    expect(next.context.includedSeqs).toEqual([]);
    expect(readGroupProgress(dataDir, key)).toMatchObject({ total: 1, verified: 1 });
    expect(network.download).not.toHaveBeenCalled();
    expect(readFileSync(file, 'utf8')).toBe(saved);
    for (const name of ['group-context', 'group-context-delivery']) expect(existsSync(join(dataDir, name))).toBe(false);
    await setGroupContextSettings(room.appId, room.chatId, { enabled: false });
    expect(next.confirm()).toBe(false);
  });
});
