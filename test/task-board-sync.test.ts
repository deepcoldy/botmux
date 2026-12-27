import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DecisionBoardService, type DecisionBoardServiceDeps } from '../src/core/decision-board/service.js';
import { TASK_BOARD_ACTION_DONE } from '../src/core/decision-board/card.js';
import { handleDecisionCardAction, setDecisionCardService } from '../src/core/decision-board/card-action.js';
import { isBotmuxCardAction } from '../src/core/card-action-namespace.js';
import { normalizeStewardConfig, type StewardConfig } from '../src/core/decision-board/model.js';
import { resolveStewardChat } from '../src/core/decision-board/steward-chat.js';
import type { Session } from '../src/types.js';
import { ThreadPositionCache, type ThreadPositionLoader } from '../src/im/lark/thread-position-cache.js';

const APP = 'cli_board';
let dir: string;
let service: DecisionBoardService;
let steward: StewardConfig;
let ownerSessions: Session[] | undefined;
let sent: Array<{ chatId: string; card: any; uuid: string; id: string }>;
let updated: Array<{ id: string; card: any }>;
let attempts: string[];
let currentAtUpdate: string[];
let deliver: ReturnType<typeof vi.fn>;
let failSend: boolean;
let failPatch: Error | undefined;
let positions: ThreadPositionCache;
let loadPosition: ReturnType<typeof vi.fn<ThreadPositionLoader>>;
class Gone extends Error {}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'task-board-sync-'));
  steward = { enabled: true, chatId: 'oc_dm', taskBoardCard: true, decisionCards: false };
  ownerSessions = undefined;
  sent = []; updated = []; attempts = []; currentAtUpdate = []; failSend = false; failPatch = undefined;
  deliver = vi.fn(async () => ({ sessionId: 'unused' }));
  positions = new ThreadPositionCache();
  loadPosition = vi.fn(async () => 73);
  const deps: DecisionBoardServiceDeps = {
    dataDir: dir, larkAppId: () => APP, steward: () => ownerSessions ? resolveStewardChat(APP, steward, { owner: () => 'ou_owner', sessions: () => ownerSessions! }) : steward, locale: () => 'zh', brand: () => 'feishu',
    dashboardOrigin: () => 'https://example.test', ownerOpenId: () => 'ou_owner', ownerName: async () => 'Owner',
    timeZone: () => 'UTC', batchAttachmentsDir: () => dir, banner: () => '', deliver, log: () => {},
    lookupChat: async chatId => ({ ok: true, chatId, appId: APP, name: 'test' }),
    threadPositions: { cache: positions, load: loadPosition },
    cards: {
      sendCard: async (chatId, json, uuid) => {
        attempts.push(uuid);
        if (failSend) throw new Error('network');
        const id = `om_${sent.length + 1}`;
        sent.push({ chatId, card: JSON.parse(json), uuid, id });
        return id;
      },
      updateCard: async (id, json) => { if (failPatch) throw failPatch; currentAtUpdate.push(service.store().getCard(APP, 0)?.messageId ?? ''); updated.push({ id, card: JSON.parse(json) }); },
      isCardGone: error => error instanceof Gone,
    },
  };
  service = new DecisionBoardService(deps);
});
afterEach(() => { setDecisionCardService(undefined); service.close(); vi.useRealTimers(); vi.restoreAllMocks(); rmSync(dir, { recursive: true, force: true }); });

function add(title = '任务', now = Date.now() - 3_600_000) { return service.store().addItem(APP, { title }, 's', now).item; }
function taskActionButtons(card: any): any[] {
  const out: any[] = [];
  const visit = (value: any): void => {
    if (!value || typeof value !== 'object') return;
    if ((value.behaviors ?? []).some((behavior: any) => behavior?.value?.card === 'task_board')) out.push(value);
    for (const child of Object.values(value)) visit(child);
  };
  visit(card);
  return out;
}
function cardText(card: any) { return JSON.stringify(card); }
function cardThreadPosition(card: any, thread: string) {
  const urls = cardText(card).match(/https:\/\/applink\.feishu\.cn\/client\/thread\/open\?[^)]+/g) ?? [];
  return urls.map(url => new URL(url)).find(url => url.searchParams.get('open_thread_id') === thread)?.searchParams.get('thread_position');
}
function click(seq: number, messageId: string, operatorOpenId = 'ou_owner') {
  return service.cardClick({ operatorOpenId, messageId, value: { action: TASK_BOARD_ACTION_DONE, app: APP, kind: 'task_done', card: 'task_board', seq } });
}

async function startLatePosition(expired = false, initialPosition?: number) {
  vi.useFakeTimers();
  vi.setSystemTime(1_800_000_000_000);
  steward.boardCard = { layout: 'table', columns: ['task', 'threads'] };
  const item = add('Late topic');
  service.store().updateItem(APP, item.seq, { links: Array.from({ length: 5 }, (_, i) => ({ kind: 'thread', ref: `oc_dispatch/omt_late_${i}` })) });
  if (initialPosition !== undefined) {
    await positions.refresh(APP, ['omt_late_4'], async () => initialPosition)?.wait;
    positions.markDirty(APP, 'omt_late_4');
  }
  if (expired) service.store().putCard(APP, { seq: 0, chatId: 'oc_dm', messageId: 'om_expired', hash: service.taskBoardCard!.render().hash }, Date.now() - 15 * 24 * 60 * 60_000);
  let release!: (position: number | undefined) => void;
  loadPosition.mockImplementation((_app, thread) => thread === 'omt_late_4'
    ? new Promise(resolve => { release = resolve; }) : new Promise(() => {}));
  const refresh = vi.spyOn(positions, 'refresh');
  const pending = service.taskBoardCard!.refresh();
  await vi.advanceTimersByTimeAsync(0);
  expect(loadPosition).toHaveBeenCalledTimes(4);
  await vi.advanceTimersByTimeAsync(1_600);
  await pending;
  expect(loadPosition).toHaveBeenCalledTimes(5);
  expect(sent).toHaveLength(expired ? 0 : 1);
  expect(updated).toHaveLength(0);
  if (!expired) expect(cardThreadPosition(sent[0]!.card, 'omt_late_4')).toBe(String(initialPosition ?? -1));
  return { release, item, settled: refresh.mock.results[0]!.value!.settled };
}

describe('task board synchronization', () => {
  it.each([undefined, null, {}])('keeps classic render and push behavior with default card settings %j', async boardCard => {
    vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    add('Classic');
    const classic = service.taskBoardCard!.render();
    const normalized = normalizeStewardConfig({ ...steward, boardCard });
    expect(normalized.ok).toBe(true);
    if (!normalized.ok || !normalized.value) throw new Error('Expected enabled steward');
    steward = normalized.value;
    expect(service.taskBoardCard!.render()).toEqual(classic);
    await service.reconcileCards();
    expect(sent.map(entry => entry.card)).toEqual([classic.card]);
    await service.taskBoardCard!.refresh();
    expect(sent).toHaveLength(1);
    expect(updated).toHaveLength(0);
    expect(deliver).not.toHaveBeenCalled();
  });
  it('uses cached exact positions for board links without doing I/O or changing their destination', async () => {
    const links = [{ kind: 'thread' as const, ref: 'oc_dispatch/omt_topic' }];
    const position = () => new URL(service.renderLinks(links)[0]!.url!);
    expect(position().searchParams.get('thread_position')).toBe('-1');
    steward.boardCard = { layout: 'table' };
    const latest = position();
    expect(latest.searchParams.get('thread_position')).toBe('-1');
    expect(latest.searchParams.get('open_chat_id')).toBe('oc_dispatch');
    expect(latest.searchParams.get('open_thread_id')).toBe('omt_topic');
    expect(loadPosition).not.toHaveBeenCalled();
    await positions.refresh(APP, ['omt_topic'], loadPosition)?.wait;
    expect(position().searchParams.get('thread_position')).toBe('73');
    steward.boardCard.threadJumpMode = 'top';
    expect(position().searchParams.get('thread_position')).toBe('-1');
    expect(loadPosition).toHaveBeenCalledOnce();
  });

  it('does no lookups for classic, top, hidden topic columns, retired or ownerless cards', async () => {
    const item = add();
    service.store().updateItem(APP, item.seq, { links: [{ kind: 'thread', ref: 'oc_dispatch/omt_topic' }] });
    await service.taskBoardCard!.refresh();
    steward.boardCard = { layout: 'table', threadJumpMode: 'top' };
    await service.taskBoardCard!.refresh();
    steward.boardCard = { layout: 'table', columns: ['task', 'done'] };
    await service.taskBoardCard!.refresh();
    steward.enabled = false;
    await service.taskBoardCard!.refresh();
    expect(loadPosition).not.toHaveBeenCalled();
    steward.enabled = true;
    steward.boardCard = { layout: 'table' };
    (service.taskBoardCard as any).deps.hasOwner = () => false;
    service.store().putCard(APP, { seq: 0, chatId: 'oc_dm', messageId: '', hash: '' });
    await service.taskBoardCard!.refresh();
    expect(loadPosition).not.toHaveBeenCalled();
  });

  it('queries distinct rendered topics, uses warm cache without rebuilding, and dirties before board/history pushes', async () => {
    steward.boardCard = { layout: 'table' };
    for (let i = 0; i < 2; i++) {
      const item = add();
      service.store().updateItem(APP, item.seq, { links: [{ kind: 'thread', ref: 'oc_dispatch/omt_shared' }] });
    }
    await service.taskBoardCard!.refresh();
    expect(loadPosition).toHaveBeenCalledOnce();
    expect(cardText(sent[0]!.card)).toContain('thread_position=73');
    const render = vi.spyOn(service.taskBoardCard!, 'render');
    await service.taskBoardCard!.refresh();
    expect(render).toHaveBeenCalledOnce();
    expect(loadPosition).toHaveBeenCalledOnce();
    await service.cli({ action: 'set', ref: '1', fields: { title: 'changed' } }, { sessionId: 's' });
    await service.cardsIdle();
    expect(loadPosition).toHaveBeenCalledTimes(2);
    await service.cli({ action: 'history', ref: '1', text: 'new progress' }, { sessionId: 's' });
    await service.cardsIdle();
    expect(loadPosition).toHaveBeenCalledTimes(3);
    expect(deliver).not.toHaveBeenCalled();
  });

  it('looks up just the eight compact rows and skips additional topic links', async () => {
    steward.boardCard = { layout: 'compact', threadJumpMode: 'latest' };
    for (let i = 1; i <= 12; i++) {
      const item = add(`Task ${i}`, Date.now() - i * 60_000);
      service.store().updateItem(APP, item.seq, { links: [
        { kind: 'thread', ref: `oc_dispatch/omt_${i}` }, { kind: 'thread', ref: `oc_dispatch/omt_extra_${i}` },
      ] });
    }
    await service.taskBoardCard!.refresh();
    expect(loadPosition.mock.calls.map(call => call[1])).toEqual(['omt_12', 'omt_11', 'omt_10', 'omt_9', 'omt_8', 'omt_7', 'omt_6', 'omt_5']);
  });

  it('rereads item state, owner and settings after awaited topic lookup', async () => {
    steward.boardCard = { layout: 'table' };
    const item = add('old title');
    service.store().updateItem(APP, item.seq, { links: [{ kind: 'thread', ref: 'oc_dispatch/omt_topic' }] });
    let release!: (position: number) => void;
    loadPosition.mockImplementation(() => new Promise(resolve => { release = resolve; }));
    const pending = service.taskBoardCard!.refresh();
    await vi.waitFor(() => expect(loadPosition).toHaveBeenCalledOnce());
    service.store().updateItem(APP, item.seq, { title: 'current title' });
    steward.boardCard = { layout: 'compact', threadJumpMode: 'top' };
    steward.chatId = 'oc_current';
    release(94);
    await pending;
    expect(sent[0]!.chatId).toBe('oc_current');
    expect(cardText(sent[0]!.card)).toContain('current title');
    expect(cardText(sent[0]!.card)).toContain('thread_position=-1');
    expect(cardText(sent[0]!.card)).not.toContain('old title');
  });

  it('sends within the push deadline even when all visible position lookups time out', async () => {
    // 真实计时器：Bun 的 vitest 兼容层下 fake timers 叠加永不结算的 loader 会让本用例挂到 180s 超时；
    // 生产边界本就是真实的 1.5s 有界竞速，这里直接用真实时钟验证，Node/Bun 双引擎一致。
    steward.boardCard = { layout: 'table' };
    const item = add();
    service.store().updateItem(APP, item.seq, { links: Array.from({ length: 8 }, (_, i) => ({ kind: 'thread', ref: `oc_dispatch/omt_${i}` })) });
    loadPosition.mockImplementation(() => new Promise(() => {}));
    const pending = service.taskBoardCard!.refresh();
    await pending;
    expect(sent).toHaveLength(1);
    expect(cardText(sent[0]!.card)).toContain('thread_position=-1');
    // 并发上限 4：首批 4 个请求在 1.5s 超时结算后，排队的 4 个才发起；轮询等齐 8 次调用。
    const deadline = Date.now() + 10_000;
    while (loadPosition.mock.calls.length < 8 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    expect(loadPosition).toHaveBeenCalledTimes(8);
  }, 30_000);
  it('patches the initial card from late queued positions before TTL without another query or ledger edit', async () => {
    const { release, item, settled } = await startLatePosition();
    const before = service.store().detail(APP, item.seq);
    release(88);
    await settled;
    await service.cardsIdle();
    expect(updated).toHaveLength(1);
    expect(updated[0]!.id).toBe('om_1');
    expect(cardThreadPosition(updated[0]!.card, 'omt_late_4')).toBe('88');
    expect(service.store().detail(APP, item.seq)).toEqual(before);
    expect(service.store().listBatches(APP)).toEqual([]);
    await vi.advanceTimersByTimeAsync(50_000);
    expect(loadPosition).toHaveBeenCalledTimes(5);
    expect(sent).toHaveLength(1);
    expect(updated).toHaveLength(1);
  });
  it('discards a queued lookup invalidated by receive and recall without publishing the recalled position', async () => {
    const { release, settled } = await startLatePosition(false, 73);
    const render = vi.spyOn(service.taskBoardCard!, 'render');
    loadPosition.mockResolvedValue(73);
    positions.markDirty(APP, 'omt_late_4');
    positions.observeMessage(APP, 'omt_late_4', 'om_recalled_during_lookup');
    positions.markMessageRecalled(APP, 'om_recalled_during_lookup');
    release(74);
    expect(await settled).toBe(false);
    await service.cardsIdle();
    await vi.advanceTimersByTimeAsync(50_000);
    expect(positions.get(APP, 'omt_late_4')).toBe(73);
    expect(render).not.toHaveBeenCalled();
    expect(updated).toHaveLength(0);
    expect(sent).toHaveLength(1);
    expect(loadPosition).toHaveBeenCalledTimes(6);
    const retry = vi.fn(async () => 73);
    expect(positions.refresh(APP, ['omt_late_4'], retry)).toBeUndefined();
    expect(retry).not.toHaveBeenCalled();
  });
  it.each([{ late: false }, { late: true }])('automatically replaces an in-flight 74 with 75 and patches a cached 73 card (late: $late)', async ({ late }) => {
    vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    steward.boardCard = { layout: 'table', columns: ['task', 'threads'] };
    const item = add('Moving topic');
    service.store().updateItem(APP, item.seq, { links: [{ kind: 'thread', ref: 'oc_dispatch/omt_moving' }] });
    await service.taskBoardCard!.refresh();
    expect(cardThreadPosition(sent[0]!.card, 'omt_moving')).toBe('73');
    const before = service.store().detail(APP, item.seq);
    const putCard = vi.spyOn(service.store(), 'putCard');
    const releases: Array<(position: number) => void> = [];
    loadPosition.mockImplementation(() => new Promise(resolve => { releases.push(resolve); }));
    positions.markDirty(APP, 'omt_moving');
    const refresh = vi.spyOn(positions, 'refresh');
    const pending = service.taskBoardCard!.refresh();
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    // Leave the replacement its own request budget after the shared render deadline.
    if (late) await new Promise(resolve => setTimeout(resolve, 250));
    positions.markDirty(APP, 'omt_moving');
    positions.observeMessage(APP, 'omt_moving', 'om_position_75');
    releases[0]!(74);
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    expect(positions.get(APP, 'omt_moving')).toBe(73);
    const refreshing = refresh.mock.results[0]!.value!;
    if (late) {
      await pending;
      expect(await refreshing.wait).toBe(false);
      expect(updated).toHaveLength(0);
    }
    releases[1]!(75);
    await pending;
    expect(await refreshing.wait).toBe(!late);
    expect(await refreshing.settled).toBe(true);
    await service.cardsIdle();
    expect(positions.get(APP, 'omt_moving')).toBe(75);
    expect(updated).toHaveLength(1);
    expect(updated[0]!.id).toBe('om_1');
    expect(cardThreadPosition(updated[0]!.card, 'omt_moving')).toBe('75');
    expect(service.store().detail(APP, item.seq)).toEqual(before);
    expect(service.store().listBatches(APP)).toEqual([]);
    expect(loadPosition).toHaveBeenCalledTimes(3);
    expect(sent).toHaveLength(1);
    expect(putCard).toHaveBeenCalledOnce();
  });
  it.each(['stopped', 'disabled', 'moved', 'top', 'app', 'record', 'generation', 'expired'] as const)('skips a late position patch for a %s card', async kind => {
    const { release, settled } = await startLatePosition(kind === 'expired');
    if (kind === 'stopped') service.taskBoardCard!.stop();
    if (kind === 'disabled') steward.taskBoardCard = false;
    if (kind === 'moved') steward.chatId = 'oc_moved';
    if (kind === 'top') steward.boardCard!.threadJumpMode = 'top';
    if (kind === 'app') (service.taskBoardCard as any).deps.appId = () => 'other_app';
    if (kind === 'record') service.store().putCard(APP, { seq: 0, chatId: 'oc_dm', messageId: 'om_replacement', hash: 'replacement' });
    if (kind === 'generation') {
      steward.boardCard!.threadJumpMode = 'top';
      await service.taskBoardCard!.refresh();
      steward.boardCard!.threadJumpMode = 'latest';
    }
    const patches = updated.length;
    release(88);
    expect(await settled).toBe(true);
    await service.cardsIdle();
    await vi.advanceTimersByTimeAsync(50_000);
    expect(updated).toHaveLength(patches);
    expect(loadPosition).toHaveBeenCalledTimes(5);
    expect(sent).toHaveLength(kind === 'expired' ? 0 : 1);
  });
  it('skips a late patch when a callback already recorded the identical rendered hash', async () => {
    const { release, settled } = await startLatePosition();
    void settled.then(() => service.taskBoardCard!.noteRendered('om_1', service.taskBoardCard!.render().hash));
    release(88);
    expect(await settled).toBe(true);
    await service.cardsIdle();
    expect(updated).toHaveLength(0);
    expect(loadPosition).toHaveBeenCalledTimes(5);
  });
  it('does not patch when queued work never writes a valid changed position', async () => {
    const { release, settled } = await startLatePosition();
    const render = vi.spyOn(service.taskBoardCard!, 'render');
    release(undefined);
    expect(await settled).toBe(false);
    await service.cardsIdle();
    expect(updated).toHaveLength(0);
    expect(render).not.toHaveBeenCalled();
    expect(loadPosition).toHaveBeenCalledTimes(5);
  });
  it('does not repost or retry when the late patch reports a gone card', async () => {
    const { release, settled } = await startLatePosition();
    const patch = vi.spyOn((service.taskBoardCard as any).deps, 'updateCard');
    failPatch = new Gone();
    release(88);
    await settled;
    await service.cardsIdle();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(patch).toHaveBeenCalledOnce();
    expect(sent).toHaveLength(1);
    expect(loadPosition).toHaveBeenCalledTimes(5);
  });
  it.each(['app', 'record', 'stopped'] as const)('does not overwrite a changed %s after the late patch is sent', async kind => {
    const { release, settled } = await startLatePosition();
    const original = service.store().getCard(APP, 0)!;
    let finish!: () => void;
    const patch = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    (service.taskBoardCard as any).deps.updateCard = patch;
    release(88);
    await settled;
    await vi.advanceTimersByTimeAsync(0);
    expect(patch).toHaveBeenCalledOnce();
    const app = kind === 'app' ? 'other_app' : APP;
    if (kind === 'stopped') service.taskBoardCard!.stop();
    else service.store().putCard(app, { seq: 0, chatId: 'oc_dm', messageId: 'om_replacement', hash: 'replacement' });
    if (kind === 'app') (service.taskBoardCard as any).deps.appId = () => app;
    finish();
    await service.cardsIdle();
    if (kind === 'stopped') expect(service.store().getCard(APP, 0)).toEqual(original);
    else expect(service.store().getCard(app, 0)).toMatchObject({ messageId: 'om_replacement', hash: 'replacement' });
    if (kind === 'app') expect(service.store().getCard(APP, 0)).toEqual(original);
  });
  it('waits for a verified owner DM and then sends the task card there', async () => {
    steward = { enabled: true, taskBoardCard: true, decisionCards: false };
    ownerSessions = [];
    await service.taskBoardCard!.refresh();
    expect(sent).toHaveLength(0);
    ownerSessions = [{ chatId: 'oc_dm', chatType: 'p2p', larkAppId: APP, ownerOpenId: 'ou_owner', creatorOpenId: 'ou_owner' } as Session];
    await service.taskBoardCard!.refresh();
    expect(sent.map(card => card.chatId)).toEqual(['oc_dm']);
  });
  it('reserves seq zero, renders all unfinished items and updates on content or elapsed time changes', async () => {
    let clock = 1_800_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const item = add('A', clock - 60_000);
    expect(item.seq).toBe(1);
    await service.taskBoardCard!.refresh();
    expect(sent).toHaveLength(1);
    expect(service.store().getCard(APP, 0)?.messageId).toBe('om_1');
    expect(cardText(sent[0]!.card)).toContain('https://example.test/#/board?bot=cli_board&view=all');
    await service.taskBoardCard!.refresh();
    expect(updated).toHaveLength(0);
    clock += 60_000;
    await service.taskBoardCard!.refresh();
    expect(updated).toHaveLength(1);
    service.store().updateItem(APP, item.seq, { title: 'B' });
    await service.taskBoardCard!.refresh();
    expect(updated).toHaveLength(2);
    expect(cardText(updated[1]!.card)).toContain('B');
  });
  it('serializes concurrent refreshes so they cannot create duplicate cards', async () => {
    add();
    await Promise.all([service.taskBoardCard!.refresh(), service.taskBoardCard!.refresh(), service.taskBoardCard!.refresh()]);
    expect(sent).toHaveLength(1);
    expect(service.store().getCard(APP, 0)?.messageId).toBe('om_1');
  });
  it('bottom reposts only with newer activity and collapses the old card after writing the new record', async () => {
    let clock = 1_800_000_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock);
    add('A', clock - 60_000);
    await service.taskBoardCard!.refresh();
    const first = service.store().getCard(APP, 0)!;
    clock += 10;
    await service.taskBoardCard!.bottom({ lastMessageAt: first.createdAt });
    expect(sent).toHaveLength(1);
    expect(updated).toHaveLength(1);
    clock += 10;
    await service.taskBoardCard!.bottom({ lastTurnAt: first.createdAt + 1 });
    expect(sent).toHaveLength(2);
    expect(updated.at(-1)?.id).toBe('om_1');
    expect(currentAtUpdate.at(-1)).toBe('om_2');
    expect(cardText(updated.at(-1)!.card)).toContain('见下方');
    expect(service.store().getCard(APP, 0)?.messageId).toBe('om_2');
  });
  it('retries a replacement with the same uuid while preserving the old record', async () => {
    add(); await service.taskBoardCard!.refresh();
    const old = service.store().getCard(APP, 0)!;
    failSend = true;
    (service.taskBoardCard as any).deps.retryDelays = [5];
    await service.taskBoardCard!.bottom({ lastMessageAt: old.createdAt + 1 });
    expect(service.store().getCard(APP, 0)?.messageId).toBe(old.messageId);
    failSend = false;
    await service.taskBoardCard!.refresh(); // an unrelated refresh must not cancel the pending bottom retry
    await new Promise(r => setTimeout(r, 30));
    await service.cardsIdle();
    expect(sent).toHaveLength(2);
    expect(attempts[1]).toBe(attempts[2]);
    expect(cardText(updated.at(-1)!.card)).toContain('见下方');
  });
  it('reposts an expired card, retires on disable and moves to a new chat', async () => {
    add(); await service.taskBoardCard!.refresh();
    failPatch = new Gone();
    service.store().updateItem(APP, 1, { title: 'B' });
    await service.taskBoardCard!.refresh();
    expect(sent).toHaveLength(2);
    failPatch = undefined;
    steward = { ...steward, chatId: 'oc_new' };
    await service.taskBoardCard!.refresh();
    expect(sent.at(-1)?.chatId).toBe('oc_new');
    expect(cardText(updated.at(-1)!.card)).toContain('见下方');
    steward = { ...steward, enabled: false };
    await service.taskBoardCard!.refresh();
    expect(cardText(updated.at(-1)!.card)).toContain('停用');
    expect(sent).toHaveLength(3);
  });
  it('startup reconciliation retries the initial placeholder with its original uuid and skips seq zero in DecisionCards', async () => {
    add(); failSend = true;
    await service.taskBoardCard!.refresh();
    expect(service.store().getCard(APP, 0)?.messageId).toBe('');
    service.taskBoardCard!.stop(); failSend = false;
    await service.cards!.reconcile();
    expect(attempts).toHaveLength(1);
    await service.reconcileCards();
    expect(attempts[1]).toBe(attempts[0]);
    expect(sent).toHaveLength(1);
  });
  it('ledger add, set and history schedule a refresh without allowing send failure to fail the write', async () => {
    failSend = true;
    const added = await service.cli({ action: 'add', title: 'CLI', noChat: 'test' }, { sessionId: 's' }) as any;
    await service.cardsIdle();
    expect(added.item.seq).toBe(1);
    expect(service.store().getItem(APP, 1)?.title).toBe('CLI');
    expect(service.store().getCard(APP, 0)?.messageId).toBe('');
    failSend = false;
    await service.cli({ action: 'set', ref: '1', fields: { title: 'new title' } }, { sessionId: 's' });
    await service.cardsIdle();
    expect(sent).toHaveLength(1);
    expect(cardText(sent[0]!.card)).toContain('new title');
    const refresh = vi.spyOn(service.taskBoardCard!, 'refresh');
    await service.cli({ action: 'history', ref: '1', text: 'progress' }, { sessionId: 's' });
    await service.cardsIdle();
    expect(refresh).toHaveBeenCalledTimes(1);
  });
  it('routes the table button inside a collapsed group through the existing card action handler', async () => {
    steward.boardCard = { layout: 'table' };
    add(); await service.taskBoardCard!.refresh();
    setDecisionCardService(service);
    const panel = sent[0]!.card.body.elements.find((element: { tag: string }) => element.tag === 'collapsible_panel');
    const value = panel.elements[0].columns.at(-1).elements[0].behaviors[0].value;
    expect(isBotmuxCardAction(value.action)).toBe(true);
    const result = await handleDecisionCardAction({ operator: { open_id: 'ou_owner' }, action: { value }, context: { open_message_id: 'om_1' } } as any, APP);
    expect(result.card.type).toBe('raw');
    expect(service.store().getItem(APP, 1)?.state).toBe('done');
    expect(deliver).not.toHaveBeenCalled();
    expect(service.store().getCard(APP, 0)?.hash).toBeTruthy();
    expect(result.afterAck).toBeUndefined();
  });
  it('owner marks done once; non-owner is denied, ended and absent items do not write', async () => {
    add(); await service.taskBoardCard!.refresh();
    const before = service.store().detail(APP, 1)!.events.length;
    expect(click(1, 'om_1', 'ou_other').toast?.type).toBe('error');
    expect(service.store().getItem(APP, 1)?.state).toBe('active');
    const result = click(1, 'om_1');
    expect(service.store().getItem(APP, 1)?.state).toBe('done');
    const events = service.store().detail(APP, 1)!.events;
    expect(events).toHaveLength(before + 1);
    expect(events[0]).toMatchObject({ actor: 'owner', text: '在看板卡片上标记完成' });
    expect(cardText(result.card)).toContain('暂无事项');
    expect(deliver).not.toHaveBeenCalled();
    expect(service.store().listBatches(APP)).toHaveLength(0);
    click(1, 'om_1'); click(999, 'om_1');
    expect(service.store().detail(APP, 1)!.events).toHaveLength(before + 1);
  });
  it('keeps the completed ledger write when rendering the callback card fails', async () => {
    add(); await service.taskBoardCard!.refresh();
    vi.spyOn(service.taskBoardCard!, 'render').mockImplementation(() => { throw new Error('render failed'); });
    const result = click(1, 'om_1');
    expect(service.store().getItem(APP, 1)?.state).toBe('done');
    expect(result.toast?.type).toBe('success');
    await service.cardsIdle();
  });
  it('clicking an old card never finishes the item; it collapses that card and refreshes the current card', async () => {
    add(); await service.taskBoardCard!.refresh();
    const first = service.store().getCard(APP, 0)!;
    const before = service.store().detail(APP, 1)!.events.length;
    await service.taskBoardCard!.bottom({ lastMessageAt: first.createdAt + 1 });
    const result = click(1, 'om_1');
    expect(service.store().getItem(APP, 1)?.state).toBe('active');
    expect(service.store().detail(APP, 1)!.events).toHaveLength(before);
    expect(result.toast?.content).toContain('最新卡片');
    expect(cardText(result.card)).toContain('见下方');
    await service.cardsIdle();
    expect(updated.at(-1)?.id).toBe('om_1'); // only the old card was collapsed; no ledger change means no latest-card PATCH
    expect(cardText(service.taskBoardCard!.render(undefined, 'om_2').card)).toContain('任务');
  });
  it('with no resolvable owner it never posts or replaces the card, and posts once the owner is back', async () => {
    add();
    (service.taskBoardCard as any).deps.hasOwner = () => false;
    await service.taskBoardCard!.refresh();
    expect(sent).toHaveLength(0);
    expect(service.store().getCard(APP, 0)).toBeUndefined();
    // owner 恢复后首次同步正常发卡。
    (service.taskBoardCard as any).deps.hasOwner = () => true;
    await service.taskBoardCard!.refresh();
    expect(sent).toHaveLength(1);
    expect(service.store().getCard(APP, 0)?.messageId).toBe('om_1');
    // owner 再次暂时认不出：bottom 的重发/换卡被拦住，只允许原地刷新，不产生新卡。
    (service.taskBoardCard as any).deps.hasOwner = () => false;
    await service.taskBoardCard!.bottom({ lastMessageAt: Date.now() + 60_000 });
    expect(sent).toHaveLength(1);
  });
  it('stop() cancels a pending retry and an in-flight failure after stop does not re-arm', async () => {
    add();
    // 已排程的短重试被 stop() 取消。
    failSend = true;
    (service.taskBoardCard as any).deps.retryDelays = [20];
    await service.taskBoardCard!.refresh();
    expect(attempts).toHaveLength(1);
    service.taskBoardCard!.stop();
    await new Promise(r => setTimeout(r, 60));
    expect(attempts).toHaveLength(1);
    // stop 之后才失败的在途发送：catch 不得再武装重试。
    let rejectGate: (error: Error) => void = () => undefined;
    const gated = new Promise<string>((_resolve, reject) => { rejectGate = reject; });
    const gatedSend = vi.fn(() => gated);
    (service.taskBoardCard as any).deps.sendCard = gatedSend;
    (service.taskBoardCard as any).deps.retryDelays = [10];
    const pending = service.taskBoardCard!.refresh();
    await new Promise(r => setTimeout(r, 10));
    expect(gatedSend).toHaveBeenCalledTimes(1);
    service.taskBoardCard!.stop();
    rejectGate(new Error('network after stop'));
    await pending.catch(() => undefined);
    await new Promise(r => setTimeout(r, 60));
    expect(gatedSend).toHaveBeenCalledTimes(1);
  });

  it('syncs group-header origin thread positions in table originThread mode (including collapsed panels) and handles done callbacks', async () => {
    steward.boardCard = { layout: 'table', groupBy: 'originThread', columns: ['task', 'done'] };
    const expanded = add('需要拍板的专题');
    service.store().updateItem(APP, expanded.seq, {
      state: 'decide',
      links: [{ kind: 'thread', ref: 'oc_dm/omt_origin_expanded', label: '管家群对话' }],
    });
    const collapsed = add('进行中的专题');
    service.store().updateItem(APP, collapsed.seq, {
      state: 'active',
      links: [{ kind: 'thread', ref: 'oc_dm/omt_origin_collapsed', label: '管家群对话' }],
    });

    loadPosition.mockImplementation(async (_app, threadId) => (threadId === 'omt_origin_expanded' ? 81 : 82));
    await service.taskBoardCard!.refresh();

    expect(sent).toHaveLength(1);
    expect(loadPosition.mock.calls.map(c => c[1])).toEqual(['omt_origin_expanded', 'omt_origin_collapsed']);
    expect(cardThreadPosition(sent[0]!.card, 'omt_origin_expanded')).toBe('81');
    expect(cardThreadPosition(sent[0]!.card, 'omt_origin_collapsed')).toBe('82');

    setDecisionCardService(service);
    const panel = sent[0]!.card.body.elements.find((el: { tag: string }) => el.tag === 'collapsible_panel');
    expect(panel).toBeTruthy();
    expect(panel.elements[0].tag).toBe('markdown');
    expect(panel.elements[0].content).toContain('open_thread_id=omt_origin_collapsed');
    const rowEl = panel.elements.find((el: { tag: string }) => el.tag === 'column_set');
    const value = rowEl.columns.at(-1).elements[0].behaviors[0].value;
    expect(isBotmuxCardAction(value.action)).toBe(true);
    const res = await handleDecisionCardAction({ operator: { open_id: 'ou_owner' }, action: { value }, context: { open_message_id: 'om_1' } } as any, APP);
    expect(res.card.type).toBe('raw');
    expect(service.store().getItem(APP, collapsed.seq)?.state).toBe('done');
  });

  it('syncs group-header origin thread positions in compact originThread mode when threadJumpMode is latest', async () => {
    steward.boardCard = { layout: 'compact', groupBy: 'originThread', threadJumpMode: 'latest' };
    const item = add('紧凑分组任务');
    service.store().updateItem(APP, item.seq, {
      links: [{ kind: 'thread', ref: 'oc_dm/omt_compact_origin', label: '管家群对话' }],
    });
    loadPosition.mockResolvedValue(95);
    await service.taskBoardCard!.refresh();
    expect(sent).toHaveLength(1);
    expect(loadPosition).toHaveBeenCalledOnce();
    expect(loadPosition.mock.calls.map(c => [c[0], c[1]])).toEqual([[APP, 'omt_compact_origin']]);
    expect(cardThreadPosition(sent[0]!.card, 'omt_compact_origin')).toBe('95');
  });

  it('syncs both origin subgroup headers and clickable dispatch links in compact stateAndOriginThread mode', async () => {
    steward.boardCard = { layout: 'compact', groupBy: 'stateAndOriginThread', collapsedStates: [], threadJumpMode: 'latest' };
    const parent = add('父级专题');
    service.store().updateItem(APP, parent.seq, {
      links: [{ kind: 'thread', ref: 'oc_dm/omt_sync_origin', label: '管家群对话' }],
    });
    const child = add('派发子任务');
    service.store().updateItem(APP, child.seq, {
      parentSeq: parent.seq,
      links: [
        { kind: 'thread', ref: 'oc_dm/omt_sync_origin', label: '管家群对话' },
        { kind: 'thread', ref: 'oc_exec/omt_sync_dispatch', label: '执行话题' },
      ],
    });
    loadPosition.mockImplementation(async (_app, threadId) => (threadId === 'omt_sync_origin' ? 101 : 102));
    await service.taskBoardCard!.refresh();
    expect(sent).toHaveLength(1);
    expect(new Set(loadPosition.mock.calls.map(c => c[1]))).toEqual(new Set(['omt_sync_origin', 'omt_sync_dispatch']));
    expect(cardThreadPosition(sent[0]!.card, 'omt_sync_origin')).toBe('101');
    expect(cardThreadPosition(sent[0]!.card, 'omt_sync_dispatch')).toBe('102');
  });

  it('syncs thread positions for overflow dispatch topics tucked inside collapsible_panel in expanded stateAndOriginThread table mode', async () => {
    steward.boardCard = { layout: 'table', groupBy: 'stateAndOriginThread', collapsedStates: [], threadJumpMode: 'latest' };
    const task = add('多派发任务');
    service.store().updateItem(APP, task.seq, {
      links: [
        { kind: 'thread', ref: 'oc_dm/omt_ov_origin', label: '管家群对话' },
        { kind: 'thread', ref: 'oc_exec/omt_ov_1', label: '波次1' },
        { kind: 'thread', ref: 'oc_exec/omt_ov_2', label: '波次2' },
        { kind: 'thread', ref: 'oc_exec/omt_ov_3', label: '波次3' },
        { kind: 'thread', ref: 'oc_exec/omt_ov_4', label: '波次4' },
        { kind: 'thread', ref: 'oc_exec/omt_ov_5', label: '波次5' },
      ],
    });
    const positions: Record<string, number> = {
      omt_ov_origin: 200,
      omt_ov_1: 201,
      omt_ov_2: 202,
      omt_ov_3: 203,
      omt_ov_4: 204,
      omt_ov_5: 205,
    };
    loadPosition.mockImplementation(async (_app, threadId) => positions[threadId]);
    await service.taskBoardCard!.refresh();
    expect(sent).toHaveLength(1);
    expect(new Set(loadPosition.mock.calls.map(c => c[1]))).toEqual(new Set(Object.keys(positions)));
    for (const [tid, pos] of Object.entries(positions)) {
      expect(cardThreadPosition(sent[0]!.card, tid)).toBe(String(pos));
    }
  });

  it('supports cascade task_done and task_done_group callbacks with owner auth, validation, idempotency and multi-card sync', async () => {
    steward.boardCard = { layout: 'table', groupBy: 'stateAndOriginThread', collapsedStates: [] };
    const rootA = add('父任务A');
    const childA1 = add('子任务A1');
    const grandA1 = add('孙任务A1-1');
    const rootB = add('同原话题父任务B');
    const childB1 = add('子任务B1');
    const unrelated = add('其他原话题任务');

    service.store().updateItem(APP, rootA.seq, {
      links: [{ kind: 'thread', ref: 'oc_dm/omt_grp1', label: '管家群对话' }],
    });
    service.store().updateItem(APP, childA1.seq, {
      parentSeq: rootA.seq,
      state: 'waiting',
      waitingOn: 'owner',
      links: [{ kind: 'thread', ref: 'oc_dm/omt_grp1', label: '管家群对话' }],
    });
    service.store().updateItem(APP, grandA1.seq, {
      parentSeq: childA1.seq,
      links: [{ kind: 'thread', ref: 'oc_dm/omt_grp1', label: '管家群对话' }],
    });
    service.store().updateItem(APP, rootB.seq, {
      links: [{ kind: 'thread', ref: 'oc_dm/omt_grp1', label: '管家群对话' }],
    });
    service.store().updateItem(APP, childB1.seq, {
      parentSeq: rootB.seq,
      links: [{ kind: 'thread', ref: 'oc_dm/omt_grp1', label: '管家群对话' }],
    });
    service.store().updateItem(APP, unrelated.seq, {
      links: [{ kind: 'thread', ref: 'oc_dm/omt_grp2', label: '管家群对话' }],
    });
    await service.taskBoardCard!.refresh();

    // Non-owner click on cascade & group-done is rejected with zero state changes.
    const denyCascade = service.cardClick({
      operatorOpenId: 'ou_other',
      messageId: 'om_1',
      value: { action: TASK_BOARD_ACTION_DONE, app: APP, kind: 'task_done', seq: rootA.seq, cascade: true, card: 'task_board' },
    });
    expect(denyCascade.toast?.type).toBe('error');
    const denyGroup = service.cardClick({
      operatorOpenId: 'ou_other',
      messageId: 'om_1',
      value: { action: TASK_BOARD_ACTION_DONE, app: APP, kind: 'task_done_group', origin: 'oc_dm/omt_grp1', seqs: [rootA.seq, rootB.seq], card: 'task_board' },
    });
    expect(denyGroup.toast?.type).toBe('error');
    expect(service.store().getItem(APP, rootA.seq)?.state).toBe('active');

    // Invalid group seqs rejected safely.
    for (const badSeqs of [[], [0], [-1], ['abc'], Array.from({ length: 201 }, (_, i) => i + 1)]) {
      const bad = service.cardClick({
        operatorOpenId: 'ou_owner',
        messageId: 'om_1',
        value: { action: TASK_BOARD_ACTION_DONE, app: APP, kind: 'task_done_group', origin: 'oc_dm/omt_grp1', seqs: badSeqs, card: 'task_board' },
      });
      expect(bad.toast?.type).toBe('warning');
    }

    // A valid seq list without the new origin scope fails closed before any persistent write.
    const missingOrigin = service.cardClick({
      operatorOpenId: 'ou_owner',
      messageId: 'om_1',
      value: { action: TASK_BOARD_ACTION_DONE, app: APP, kind: 'task_done_group', seqs: [rootA.seq, rootB.seq], card: 'task_board' },
    });
    expect(missingOrigin.toast?.type).toBe('warning');
    expect(service.store().getItem(APP, rootA.seq)?.state).toBe('active');
    expect(service.store().getItem(APP, rootB.seq)?.state).toBe('active');

    // 1) Owner clicks rootA with cascade: true -> finishes rootA + childA1 (clears waitingOn) + grandA1 atomically, leaving rootB/childB1/unrelated untouched!
    const resCascade = service.cardClick({
      operatorOpenId: 'ou_owner',
      messageId: 'om_1',
      value: { action: TASK_BOARD_ACTION_DONE, app: APP, kind: 'task_done', seq: rootA.seq, cascade: true, card: 'task_board' },
    });
    expect(resCascade.card).toBeTruthy();
    expect(resCascade.toast).toBeUndefined();
    expect(service.store().getItem(APP, rootA.seq)?.state).toBe('done');
    expect(service.store().getItem(APP, childA1.seq)?.state).toBe('done');
    expect(service.store().getItem(APP, childA1.seq)?.waitingOn).toBeUndefined();
    expect(service.store().getItem(APP, grandA1.seq)?.state).toBe('done');
    expect(service.store().getItem(APP, rootB.seq)?.state).toBe('active');
    expect(service.store().getItem(APP, childB1.seq)?.state).toBe('active');
    expect(service.store().getItem(APP, unrelated.seq)?.state).toBe('active');
    expect(service.store().detail(APP, grandA1.seq)!.events[0]?.text).toContain(`由父项 #${rootA.seq} 级联完成`);

    // Duplicate cascade click is idempotent and returns unavailable warning toast without adding duplicate events.
    const grandEventsBefore = service.store().detail(APP, grandA1.seq)!.events.length;
    const dupCascade = service.cardClick({
      operatorOpenId: 'ou_owner',
      messageId: 'om_1',
      value: { action: TASK_BOARD_ACTION_DONE, app: APP, kind: 'task_done', seq: rootA.seq, cascade: true, card: 'task_board' },
    });
    expect(dupCascade.toast?.type).toBe('warning');
    expect(service.store().detail(APP, grandA1.seq)!.events).toHaveLength(grandEventsBefore);

    // 2) Owner clicks task_done_group passing only [rootB.seq] (childB1 hidden/unexpanded) -> finishes rootB AND cascades childB1, leaving unrelated untouched!
    const resGroup = service.cardClick({
      operatorOpenId: 'ou_owner',
      messageId: 'om_1',
      value: { action: TASK_BOARD_ACTION_DONE, app: APP, kind: 'task_done_group', origin: 'oc_dm/omt_grp1', seqs: [rootB.seq], card: 'task_board' },
    });
    expect(resGroup.card).toBeTruthy();
    expect(resGroup.toast).toBeUndefined();
    expect(service.store().getItem(APP, rootB.seq)?.state).toBe('done');
    expect(service.store().getItem(APP, childB1.seq)?.state).toBe('done');
    expect(service.store().getItem(APP, unrelated.seq)?.state).toBe('active');
    expect(service.store().detail(APP, rootB.seq)!.events[0]?.text).toBe('在看板卡片上整组标记完成');
    expect(service.store().detail(APP, childB1.seq)!.events[0]?.text).toContain(`由父项 #${rootB.seq} 级联完成`);

    // Duplicate group click is idempotent with unavailable warning toast.
    const dupGroup = service.cardClick({
      operatorOpenId: 'ou_owner',
      messageId: 'om_1',
      value: { action: TASK_BOARD_ACTION_DONE, app: APP, kind: 'task_done_group', origin: 'oc_dm/omt_grp1', seqs: [rootB.seq, childB1.seq], card: 'task_board' },
    });
    expect(dupGroup.toast?.type).toBe('warning');
    await service.cardsIdle();
  });

  it('completes a cross-state group beyond 200 items from its actual callback and refreshes the board once', async () => {
    steward.boardCard = { layout: 'table', groupBy: 'stateAndOriginThread', collapsedStates: [] };
    const store = service.store();
    const links = [{ kind: 'thread' as const, ref: 'oc_dm/omt_large' }];
    const first = store.addItem(APP, { title: 'First', links }).item;
    const second = store.addItem(APP, { title: 'Second', links, state: 'waiting', waitingOn: 'owner' }).item;
    for (let i = 0; i < 199; i++) store.addItem(APP, { title: 'Child ' + i, parentSeq: first.seq });
    const outside = add('Other topic');
    await service.taskBoardCard!.refresh();
    const refresh = vi.spyOn(service.taskBoardCard!, 'refresh');
    const actions = sent[0]!.card.body.elements.flatMap((el: any) =>
      el.columns?.at(-1)?.elements?.[0]?.behaviors?.map((b: any) => b.value) ?? []);
    const value = actions.find((v: any) => v.kind === 'task_done_group');
    expect(value.seqs).toHaveLength(2);
    expect(value.origin).toBe('oc_dm/omt_large');
    expect(value.seqs).toContain(second.seq);
    const result = service.cardClick({ operatorOpenId: 'ou_owner', messageId: 'om_1', value });
    expect(result.toast).toBeUndefined();
    expect(store.listItems(APP, 'all').filter(i => i.state !== 'done').map(i => i.seq)).toEqual([outside.seq]);
    expect(refresh).toHaveBeenCalledTimes(1);
    await service.cardsIdle();
  });

  it('scopes a real cross-state group callback to its resolved origin and prunes an explicitly different-origin subtree', async () => {
    steward.boardCard = { layout: 'table', groupBy: 'stateAndOriginThread', collapsedStates: [] };
    const originA = 'oc_dm/omt_scope_A';
    const originB = 'oc_dm/omt_scope_B';
    const a1 = add('A1');
    const a2 = add('A2');
    const aChild = add('A child');
    const b1 = add('B1, explicitly regrouped under A1');
    const bChild = add('B child');
    const b2 = add('B2');
    service.store().updateItem(APP, a1.seq, { links: [{ kind: 'thread', ref: originA }] });
    service.store().updateItem(APP, a2.seq, { state: 'waiting', links: [{ kind: 'thread', ref: originA }] });
    service.store().updateItem(APP, aChild.seq, { parentSeq: a1.seq });
    service.store().updateItem(APP, b1.seq, { parentSeq: a1.seq, links: [{ kind: 'thread', ref: originB }] });
    service.store().updateItem(APP, bChild.seq, { parentSeq: b1.seq });
    service.store().updateItem(APP, b2.seq, { links: [{ kind: 'thread', ref: originB }] });
    await service.taskBoardCard!.refresh();

    const buttons = taskActionButtons(sent[0]!.card);
    const groupA = buttons.find(button => button.behaviors[0].value.kind === 'task_done_group' && button.behaviors[0].value.origin === originA);
    const groupB = buttons.find(button => button.behaviors[0].value.kind === 'task_done_group' && button.behaviors[0].value.origin === originB);
    const valueA = groupA?.behaviors[0].value;
    const valueB = groupB?.behaviors[0].value;
    expect(new Set(valueA?.seqs)).toEqual(new Set([a1.seq, a2.seq]));
    expect(new Set(valueB?.seqs)).toEqual(new Set([b1.seq, b2.seq]));
    expect(valueA?.seqs).not.toContain(b1.seq);
    expect(valueA?.seqs).not.toContain(bChild.seq);
    expect(groupA.confirm.text.content).toContain('全部 3 个未完成事项');
    expect(groupB.confirm.text.content).toContain('全部 3 个未完成事项');

    // Exercise the actual rendered callback through owner auth, service and the real SQLite transaction.
    const result = service.cardClick({ operatorOpenId: 'ou_owner', messageId: 'om_1', value: valueA });
    expect(result.toast).toBeUndefined();
    for (const item of [a1, a2, aChild]) expect(service.store().getItem(APP, item.seq)?.state).toBe('done');
    for (const item of [b1, bChild, b2]) expect(service.store().getItem(APP, item.seq)?.state).toBe('active');
    await service.cardsIdle();
  });

  it.each(['link', 'parent'] as const)('keeps a rendered group callback inside the current origin after a mid-flight %s change', async mode => {
    steward.boardCard = { layout: 'table', groupBy: 'stateAndOriginThread', collapsedStates: [] };
    const originA = 'oc_dm/omt_stale_A';
    const originB = 'oc_dm/omt_stale_B';
    const a1 = add('A1');
    const a2 = add('A2');
    const middle = add('Middle');
    const leaf = add('Leaf explicitly in A');
    const boundary = add('B boundary');
    service.store().updateItem(APP, a1.seq, { links: [{ kind: 'thread', ref: originA }] });
    service.store().updateItem(APP, a2.seq, { links: [{ kind: 'thread', ref: originA }] });
    service.store().updateItem(APP, middle.seq, { parentSeq: a1.seq, links: [{ kind: 'thread', ref: originA }] });
    service.store().updateItem(APP, leaf.seq, { parentSeq: middle.seq, links: [{ kind: 'thread', ref: originA }] });
    service.store().updateItem(APP, boundary.seq, { parentSeq: a1.seq, links: [{ kind: 'thread', ref: originB }] });
    await service.taskBoardCard!.refresh();
    const oldButton = taskActionButtons(sent[0]!.card).find(button =>
      button.behaviors[0].value.kind === 'task_done_group' && button.behaviors[0].value.origin === originA);
    const oldValue = oldButton?.behaviors[0].value;
    expect(new Set(oldValue?.seqs)).toEqual(new Set([a1.seq, a2.seq]));
    expect(oldButton.confirm.text.content).toContain('全部 4 个未完成事项');

    if (mode === 'link') {
      // The leaf remains explicitly A, but its middle ancestor becomes a B subtree boundary.
      service.store().updateItem(APP, middle.seq, {
        unlinks: [{ kind: 'thread', raw: originA, ref: originA }],
        links: [{ kind: 'thread', ref: originB }],
      });
    } else {
      // Same boundary, reached by human reparenting rather than a link edit.
      service.store().updateItem(APP, leaf.seq, { parentSeq: boundary.seq });
    }
    const currentButton = taskActionButtons(service.taskBoardCard!.render().card).find(button =>
      button.behaviors[0].value.kind === 'task_done_group' && button.behaviors[0].value.origin === originA);
    expect(currentButton.confirm.text.content).toContain(`全部 ${mode === 'link' ? 2 : 3} 个未完成事项`);

    const result = service.cardClick({ operatorOpenId: 'ou_owner', messageId: 'om_1', value: oldValue });
    expect(result.toast).toBeUndefined();
    expect(service.store().getItem(APP, a1.seq)?.state).toBe('done');
    expect(service.store().getItem(APP, a2.seq)?.state).toBe('done');
    expect(service.store().getItem(APP, leaf.seq)?.state).toBe('active');
    expect(service.store().getItem(APP, boundary.seq)?.state).toBe('active');
    expect(service.store().getItem(APP, middle.seq)?.state).toBe(mode === 'link' ? 'active' : 'done');
    await service.cardsIdle();
  });

  it('does not restart a stale main root that was moved under another-origin subtree', async () => {
    steward.boardCard = { layout: 'table', groupBy: 'stateAndOriginThread', collapsedStates: [] };
    const originA = 'oc_dm/omt_root_A';
    const originB = 'oc_dm/omt_root_B';
    const a1 = add('A1');
    const a2 = add('A2, later moved');
    const boundary = add('B boundary');
    service.store().updateItem(APP, a1.seq, { links: [{ kind: 'thread', ref: originA }] });
    service.store().updateItem(APP, a2.seq, { links: [{ kind: 'thread', ref: originA }] });
    service.store().updateItem(APP, boundary.seq, { parentSeq: a1.seq, links: [{ kind: 'thread', ref: originB }] });
    await service.taskBoardCard!.refresh();
    const oldValue = taskActionButtons(sent[0]!.card).find(button =>
      button.behaviors[0].value.kind === 'task_done_group' && button.behaviors[0].value.origin === originA)?.behaviors[0].value;
    expect(new Set(oldValue?.seqs)).toEqual(new Set([a1.seq, a2.seq]));

    service.store().updateItem(APP, a2.seq, { parentSeq: boundary.seq });
    const currentGroup = taskActionButtons(service.taskBoardCard!.render().card).find(button =>
      button.behaviors[0].value.kind === 'task_done_group' && button.behaviors[0].value.origin === originA);
    expect(currentGroup).toBeUndefined();

    const result = service.cardClick({ operatorOpenId: 'ou_owner', messageId: 'om_1', value: oldValue });
    expect(result.toast).toBeUndefined();
    expect(service.store().getItem(APP, a1.seq)?.state).toBe('done');
    expect(service.store().getItem(APP, a2.seq)?.state).toBe('active');
    expect(service.store().getItem(APP, boundary.seq)?.state).toBe('active');
    await service.cardsIdle();
  });

  it('keeps single-task cascade whole-tree when a child explicitly belongs to another origin', async () => {
    steward.boardCard = { layout: 'table', groupBy: 'originThread', collapsedStates: [] };
    const parent = add('Parent in A');
    const child = add('Child explicitly in B');
    service.store().updateItem(APP, parent.seq, { links: [{ kind: 'thread', ref: 'oc_dm/omt_single_A' }] });
    service.store().updateItem(APP, child.seq, {
      parentSeq: parent.seq,
      links: [{ kind: 'thread', ref: 'oc_dm/omt_single_B' }],
    });
    await service.taskBoardCard!.refresh();

    const button = taskActionButtons(sent[0]!.card).find(candidate =>
      candidate.behaviors[0].value.kind === 'task_done' && candidate.behaviors[0].value.seq === parent.seq);
    const value = button?.behaviors[0].value;
    expect(value?.cascade).toBe(true);
    expect(button.confirm.text.content).toContain('旗下 1 个未完成子任务');
    const result = service.cardClick({ operatorOpenId: 'ou_owner', messageId: 'om_1', value });
    expect(result.toast).toBeUndefined();
    expect(service.store().getItem(APP, parent.seq)?.state).toBe('done');
    expect(service.store().getItem(APP, child.seq)?.state).toBe('done');
    await service.cardsIdle();
  });

  it('syncs thread positions for active subtask dispatch links merged into the top-level main task without rendering a subtask panel', async () => {
    steward.boardCard = { layout: 'table', groupBy: 'stateAndOriginThread', collapsedStates: [], threadJumpMode: 'latest' };
    const root = add('主线任务');
    const sub = add('派发子任务');
    service.store().updateItem(APP, root.seq, {
      links: [{ kind: 'thread', ref: 'oc_dm/omt_cs_origin', label: '管家群对话' }],
    });
    service.store().updateItem(APP, sub.seq, {
      parentSeq: root.seq,
      links: [
        { kind: 'thread', ref: 'oc_dm/omt_cs_origin', label: '管家群对话' },
        { kind: 'thread', ref: 'oc_exec/omt_cs_sub_disp', label: '子任务执行' },
      ],
    });
    loadPosition.mockImplementation(async (_app, tid) => (tid === 'omt_cs_origin' ? 301 : 302));
    await service.taskBoardCard!.refresh();
    expect(sent).toHaveLength(1);
    const json = JSON.stringify(sent[0]!.card);
    expect(json).not.toContain('展开');
    expect(json).not.toContain('派发子任务');
    expect(new Set(loadPosition.mock.calls.map(c => c[1]))).toEqual(new Set(['omt_cs_origin', 'omt_cs_sub_disp']));
    expect(cardThreadPosition(sent[0]!.card, 'omt_cs_origin')).toBe('301');
    expect(cardThreadPosition(sent[0]!.card, 'omt_cs_sub_disp')).toBe('302');
  });

  it('TaskBoardCard.render() hides done-descendant dispatch links from card & thread refreshes without mutating DB or reading unrelated closed projects', async () => {
    steward.boardCard = { layout: 'table', groupBy: 'stateAndOriginThread', collapsedStates: [], threadJumpMode: 'latest' };
    const parent = add('活跃主控');
    const doneChild = add('已完成子项');
    const activeChild = add('活跃子项');
    const closedProject = add('无关已结案项目');

    service.store().updateItem(APP, parent.seq, {
      links: [
        { kind: 'thread', ref: 'oc_dm/omt_live_origin', label: '管家群对话' },
        { kind: 'thread', ref: 'oc_exec/omt_expired_disp', label: '历史派发' },
        { kind: 'thread', ref: 'oc_exec/omt_shared_disp', label: '共享活跃派发' },
      ],
    });
    service.store().updateItem(APP, doneChild.seq, {
      parentSeq: parent.seq,
      state: 'done',
      links: [
        { kind: 'thread', ref: 'oc_dm/omt_live_origin', label: '管家群对话' },
        { kind: 'thread', ref: 'oc_exec/omt_expired_disp', label: '历史派发' },
        { kind: 'thread', ref: 'oc_exec/omt_shared_disp', label: '共享活跃派发' },
      ],
    });
    service.store().updateItem(APP, activeChild.seq, {
      parentSeq: parent.seq,
      links: [
        { kind: 'thread', ref: 'oc_dm/omt_live_origin', label: '管家群对话' },
        { kind: 'thread', ref: 'oc_exec/omt_shared_disp', label: '共享活跃派发' },
      ],
    });
    service.store().updateItem(APP, closedProject.seq, {
      state: 'done',
      links: [{ kind: 'thread', ref: 'oc_exec/omt_unrelated_closed', label: '结案历史' }],
    });

    const listItemsSpy = vi.spyOn(service.store(), 'listItems');
    const linksSpy = vi.spyOn(service.store(), 'links');
    loadPosition.mockResolvedValue(401);
    await service.taskBoardCard!.refresh();

    expect(sent).toHaveLength(1);
    const json = JSON.stringify(sent[0]!.card);
    // Expired done-child dispatch hidden from card AND never queried in refreshThreadPositions.
    expect(json).not.toContain('open_thread_id=omt_expired_disp');
    expect(json).toContain('open_thread_id=omt_live_origin');
    expect(json).toContain('open_thread_id=omt_shared_disp');
    expect(new Set(loadPosition.mock.calls.map(c => c[1]))).toEqual(new Set(['omt_live_origin', 'omt_shared_disp']));

    // Performance: render() reuses item.links from listItems without issuing extra store.links() queries,
    // and unrelated closed projects are excluded before building the card.
    const renderCalls = listItemsSpy.mock.calls.length;
    expect(renderCalls).toBeGreaterThanOrEqual(1);
    const closedLinkCalls = linksSpy.mock.calls.filter(c => c[1] === closedProject.seq).length;
    const parentLinkCalls = linksSpy.mock.calls.filter(c => c[1] === parent.seq).length;
    expect(closedLinkCalls).toBe(renderCalls);
    expect(parentLinkCalls).toBe(renderCalls);

    // DB board_links remain 100% untouched for audit history.
    expect(service.store().links(APP, parent.seq).map(l => l.ref)).toContain('oc_exec/omt_expired_disp');
  });
});
