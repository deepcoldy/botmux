/**
 * 决策看板服务层行为回归测试：
 *   1. deliverBatchOnce 跨异步 ownerName() 查询后的批次与管家状态复检（消除 TOCTOU 竞态）；
 *   2. closeInChat 的 CloseItemOptions（含 expectedTree）校验、卡片刷新错误隔离与单次任务看板重算；
 *   3. cardClick(DECISION_CARD_ACTION_CLOSE) 的 rev 严格校验、并发状态冲突收敛与卡片渲染容错。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DecisionBoardService, type DecisionBoardServiceDeps } from '../src/core/decision-board/service.js';
import { DECISION_CARD_ACTION_CLOSE, decisionAskKey } from '../src/core/decision-board/card.js';
import { boardSubtreeFingerprint } from '../src/core/decision-board/fingerprint.js';
import type { StewardConfig } from '../src/core/decision-board/model.js';

const APP = 'cli_steward';
const OWNER = 'ou_owner';

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason?: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let dir: string;
let steward: StewardConfig | undefined;
let locale: 'zh' | 'en';
let ownerOpenId: string | undefined;
let ownerNameImpl: () => Promise<string | undefined>;
let delivered: Array<Parameters<DecisionBoardServiceDeps['deliver']>[0]>;
let deliverImpl: DecisionBoardServiceDeps['deliver'];
let sentCards: Array<{ chatId: string; card: any; messageId: string }>;
let updatedCards: Array<{ messageId: string; card: any }>;
let logs: Array<{ level: 'info' | 'warn'; message: string }>;
let service: DecisionBoardService;

function createService(withCards = false): DecisionBoardService {
  let msgSeq = 0;
  return new DecisionBoardService({
    dataDir: dir,
    larkAppId: () => APP,
    steward: () => steward,
    locale: () => locale,
    brand: () => 'feishu',
    dashboardOrigin: () => 'https://dash.example',
    ownerOpenId: () => ownerOpenId,
    ownerName: () => ownerNameImpl(),
    timeZone: () => 'UTC',
    batchAttachmentsDir: batchId => join(dir, 'attachments', `board-${batchId}`),
    banner: ({ batchId, count }) => `收到 ${count} 项（#${batchId}）`,
    deliver: input => deliverImpl(input),
    log: (level, message) => { logs.push({ level, message }); },
    lookupChat: async chatId => ({ ok: true, chatId, appId: APP, name: `群-${chatId}` }),
    ...(withCards ? {
      cards: {
        sendCard: async (chatId, cardJson) => {
          const messageId = `om_card_${++msgSeq}`;
          sentCards.push({ chatId, card: JSON.parse(cardJson), messageId });
          return messageId;
        },
        updateCard: async (messageId, cardJson) => {
          updatedCards.push({ messageId, card: JSON.parse(cardJson) });
        },
        isCardGone: () => false,
      },
    } : {}),
  });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'decision-board-recheck-'));
  steward = { enabled: true, chatId: 'oc_steward', decisionCards: true, taskBoardCard: true };
  locale = 'zh';
  ownerOpenId = OWNER;
  ownerNameImpl = async () => '主人';
  delivered = [];
  deliverImpl = async input => {
    delivered.push(input);
    return { sessionId: 'sess-steward' };
  };
  sentCards = [];
  updatedCards = [];
  logs = [];
  service = createService(false);
});

afterEach(() => {
  service.close();
  rmSync(dir, { recursive: true, force: true });
});

async function addDecideItem(svc: DecisionBoardService, title = 'PR #1 合不合', parent?: number) {
  const res = await svc.cli({
    action: 'add',
    title,
    fields: { question: '合不合？' },
    options: ['A=合 → 风险小', 'B=不合'],
    noChat: '用例事项',
    ...(parent !== undefined ? { parent: String(parent) } : {}),
  }, { sessionId: 'sess-1' }) as { item: { seq: number; rev: number } };
  return res.item;
}

describe('deliverBatchOnce 异步 ownerName() 后复检管家与批次状态', () => {
  it('ownerName() 异步期间管家被停用：落 steward_disabled，不递增 attempts 且不投递', async () => {
    const gate = deferred<string | undefined>();
    let lookupStarted = false;
    ownerNameImpl = () => {
      lookupStarted = true;
      return gate.promise;
    };

    const item = await addDecideItem(service);
    const draft = service.putDraft(item.seq, 'owner', { choice: 'A', baseRev: item.rev }).draft!;
    const submitting = service.submit({
      author: 'owner',
      nonce: 'disable-during-owner-lookup',
      items: [{ seq: item.seq, draftUpdatedAt: draft.updatedAt }],
    });

    await vi.waitFor(() => expect(lookupStarted).toBe(true));
    steward = { enabled: false, chatId: 'oc_steward' };
    gate.resolve('主人');

    const res = await submitting;
    expect(res.batch).toMatchObject({ delivery: 'failed', error: 'steward_disabled', attempts: 0 });
    expect(service.store().getBatch(APP, res.batch.id)).toMatchObject({
      delivery: 'failed',
      error: 'steward_disabled',
      attempts: 0,
    });
    expect(delivered).toEqual([]);

    // 重新启用管家后可正常重投。
    steward = { enabled: true, chatId: 'oc_steward' };
    ownerNameImpl = async () => '主人';
    const retried = await service.redeliver(res.batch.id);
    expect(retried.batch).toMatchObject({ delivery: 'delivered', attempts: 1 });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.chatId).toBe('oc_steward');
  });

  it('ownerName() 异步期间管家群被清空：落 steward_chat_missing 且不投递', async () => {
    const gate = deferred<string | undefined>();
    let lookupStarted = false;
    ownerNameImpl = () => {
      lookupStarted = true;
      return gate.promise;
    };

    const item = await addDecideItem(service);
    const draft = service.putDraft(item.seq, 'owner', { choice: 'B', baseRev: item.rev }).draft!;
    const submitting = service.submit({
      author: 'owner',
      nonce: 'clear-chat-during-owner-lookup',
      items: [{ seq: item.seq, draftUpdatedAt: draft.updatedAt }],
    });

    await vi.waitFor(() => expect(lookupStarted).toBe(true));
    steward = { enabled: true };
    gate.resolve('主人');

    const res = await submitting;
    expect(res.batch).toMatchObject({ delivery: 'failed', error: 'steward_chat_missing', attempts: 0 });
    expect(delivered).toEqual([]);

    steward = { enabled: true, chatId: 'oc_restored' };
    ownerNameImpl = async () => '主人';
    const retried = await service.redeliver(res.batch.id);
    expect(retried.batch.delivery).toBe('delivered');
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.chatId).toBe('oc_restored');
  });

  it('ownerName() 异步期间管家切换新群：按最新 chatId 投递，不误投旧群', async () => {
    const gate = deferred<string | undefined>();
    let lookupStarted = false;
    ownerNameImpl = () => {
      lookupStarted = true;
      return gate.promise;
    };

    const item = await addDecideItem(service);
    const draft = service.putDraft(item.seq, 'owner', { choice: 'A', baseRev: item.rev }).draft!;
    const submitting = service.submit({
      author: 'owner',
      nonce: 'switch-chat-during-owner-lookup',
      items: [{ seq: item.seq, draftUpdatedAt: draft.updatedAt }],
    });

    await vi.waitFor(() => expect(lookupStarted).toBe(true));
    steward = { enabled: true, chatId: 'oc_steward_new' };
    gate.resolve('主人');

    const res = await submitting;
    expect(res.batch.delivery).toBe('delivered');
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.chatId).toBe('oc_steward_new');
  });

  it('ownerName() 异步期间批次已变 delivered：直接返回最新批次，不重复投递', async () => {
    const gate = deferred<string | undefined>();
    let lookupStarted = false;
    ownerNameImpl = () => {
      lookupStarted = true;
      return gate.promise;
    };

    const item = await addDecideItem(service);
    const draft = service.putDraft(item.seq, 'owner', { choice: 'A', baseRev: item.rev }).draft!;
    const submitting = service.submit({
      author: 'owner',
      nonce: 'delivered-during-owner-lookup',
      items: [{ seq: item.seq, draftUpdatedAt: draft.updatedAt }],
    });

    await vi.waitFor(() => expect(lookupStarted).toBe(true));
    service.store().markBatchDelivered(APP, 1, { sessionId: 'sess-other-replica', turnId: `board:${APP}:1` });
    gate.resolve('主人');

    const res = await submitting;
    expect(res.batch).toMatchObject({ delivery: 'delivered', sessionId: 'sess-other-replica', attempts: 0 });
    expect(delivered).toEqual([]);
  });

  it('ownerName() 异步期间批次已变 dispatched：按中断批次收敛为 failed(delivery_interrupted) 且不投递', async () => {
    const gate = deferred<string | undefined>();
    let lookupStarted = false;
    ownerNameImpl = () => {
      lookupStarted = true;
      return gate.promise;
    };

    const item = await addDecideItem(service);
    const draft = service.putDraft(item.seq, 'owner', { choice: 'A', baseRev: item.rev }).draft!;
    const submitting = service.submit({
      author: 'owner',
      nonce: 'dispatched-during-owner-lookup',
      items: [{ seq: item.seq, draftUpdatedAt: draft.updatedAt }],
    });

    await vi.waitFor(() => expect(lookupStarted).toBe(true));
    service.store().markBatchDispatched(APP, 1, `board:${APP}:1`);
    gate.resolve('主人');

    const res = await submitting;
    expect(res.batch).toMatchObject({ delivery: 'failed', error: 'delivery_interrupted', attempts: 0 });
    expect(service.store().getBatch(APP, 1)).toMatchObject({
      delivery: 'failed',
      error: 'delivery_interrupted',
    });
    expect(delivered).toEqual([]);
  });

  it('ownerName() 抛错后仍复检管家状态：换群后投新群、停用后落 steward_disabled', async () => {
    const gate1 = deferred<string | undefined>();
    let started1 = false;
    ownerNameImpl = () => {
      started1 = true;
      return gate1.promise;
    };

    const a = await addDecideItem(service, '项 A');
    const da = service.putDraft(a.seq, 'owner', { choice: 'A', baseRev: a.rev }).draft!;
    const sub1 = service.submit({
      author: 'owner',
      nonce: 'owner-reject-switch',
      items: [{ seq: a.seq, draftUpdatedAt: da.updatedAt }],
    });
    await vi.waitFor(() => expect(started1).toBe(true));
    steward = { enabled: true, chatId: 'oc_after_err' };
    gate1.reject(new Error('contacts api down'));
    const res1 = await sub1;
    expect(res1.batch.delivery).toBe('delivered');
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.chatId).toBe('oc_after_err');
    expect(delivered[0]!.ownerName).toBeUndefined();

    const gate2 = deferred<string | undefined>();
    let started2 = false;
    ownerNameImpl = () => {
      started2 = true;
      return gate2.promise;
    };
    const b = await addDecideItem(service, '项 B');
    const db = service.putDraft(b.seq, 'owner', { choice: 'B', baseRev: b.rev }).draft!;
    const sub2 = service.submit({
      author: 'owner',
      nonce: 'owner-reject-disable',
      items: [{ seq: b.seq, draftUpdatedAt: db.updatedAt }],
    });
    await vi.waitFor(() => expect(started2).toBe(true));
    steward = undefined;
    gate2.reject(new Error('contacts api down'));
    const res2 = await sub2;
    expect(res2.batch).toMatchObject({ delivery: 'failed', error: 'steward_disabled', attempts: 0 });
    expect(delivered).toHaveLength(1);
  });
});

describe('closeInChat 选项类型、错误隔离与关闭卡片并发处理', () => {
  it('closeInChat 支持 expectedTree 级联指纹校验：子树变化时拒绝且不改库，匹配时原子级联关闭', async () => {
    const root = await addDecideItem(service, '父项');
    const child = await addDecideItem(service, '子项 1', root.seq);
    const snapshot = boardSubtreeFingerprint([
      service.store().getItem(APP, root.seq)!,
      service.store().getItem(APP, child.seq)!,
    ]);

    // 传入非法指纹直接拒绝。
    expect(() => service.closeInChat(root.seq, root.rev, 'local', {
      closeChildren: true,
      expectedTree: 'not-a-sha256',
    })).toThrow(expect.objectContaining({ code: 'invalid_close_tree' }));

    // 新增子任务后旧指纹失配，拒绝且整棵子树保持未结束。
    const lateChild = await addDecideItem(service, '晚到的子项', root.seq);
    expect(() => service.closeInChat(root.seq, root.rev, 'local', {
      closeChildren: true,
      expectedTree: snapshot,
    })).toThrow(expect.objectContaining({ code: 'item_changed' }));
    for (const seq of [root.seq, child.seq, lateChild.seq]) {
      expect(service.store().getItem(APP, seq)?.state).toBe('decide');
    }

    // 用最新指纹关闭：整棵子树一次落 closed 且不投递。
    const currentSnapshot = boardSubtreeFingerprint([
      service.store().getItem(APP, root.seq)!,
      service.store().getItem(APP, child.seq)!,
      service.store().getItem(APP, lateChild.seq)!,
    ]);
    const closed = service.closeInChat(root.seq, root.rev, 'local', {
      reason: '方向取消',
      closeChildren: true,
      expectedTree: currentSnapshot,
    });
    expect(closed).toMatchObject({ duplicate: false, closedSeqs: [root.seq, child.seq, lateChild.seq] });
    for (const seq of [root.seq, child.seq, lateChild.seq]) {
      expect(service.store().getItem(APP, seq)?.state).toBe('closed');
    }
    expect(delivered).toEqual([]);
  });

  it('closeInChat 单张卡片同步抛错或任务看板刷新抛错：不阻断其余卡片同步、合并为单次看板刷新并返回成功', async () => {
    service.close();
    service = createService(true);
    const root = await addDecideItem(service, '父项');
    const child1 = await addDecideItem(service, '子项 1', root.seq);
    const child2 = await addDecideItem(service, '子项 2', root.seq);
    await service.cardsIdle();

    const syncedSeqs: number[] = [];
    const syncSpy = vi.spyOn(service.cards!, 'sync').mockImplementation((seq: number) => {
      syncedSeqs.push(seq);
      if (seq === root.seq) throw new Error('sync boom');
      if (seq === child1.seq) return Promise.reject(new Error('async sync boom'));
      return Promise.resolve();
    });
    const refreshSpy = vi.spyOn(service.taskBoardCard!, 'refresh').mockImplementation(() => {
      throw new Error('task board refresh boom');
    });

    const result = service.closeInChat(root.seq, root.rev, 'local', { closeChildren: true });
    await Promise.resolve();

    expect(result).toMatchObject({ duplicate: false, closedSeqs: [root.seq, child1.seq, child2.seq] });
    for (const seq of [root.seq, child1.seq, child2.seq]) {
      expect(service.store().getItem(APP, seq)?.state).toBe('closed');
    }
    expect(syncedSeqs).toEqual([root.seq, child1.seq, child2.seq]);
    expect(refreshSpy).toHaveBeenCalledTimes(1);
    expect(logs.some(entry => entry.level === 'warn' && entry.message.includes('sync boom'))).toBe(true);
    expect(logs.some(entry => entry.level === 'warn' && entry.message.includes('async sync boom'))).toBe(true);
    expect(logs.some(entry => entry.level === 'warn' && entry.message.includes('task board refresh boom'))).toBe(true);
    syncSpy.mockRestore();
    refreshSpy.mockRestore();
  });

  it('closeInChat 幂等级联重试时 subtreeSeqs 抛错：降级只同步当前项且不阻断幂等返回', async () => {
    service.close();
    service = createService(true);
    const root = await addDecideItem(service, '父项');
    const child = await addDecideItem(service, '子项', root.seq);
    await service.cardsIdle();
    service.closeInChat(root.seq, root.rev, 'local', { closeChildren: true });
    await service.cardsIdle();

    const syncedSeqs: number[] = [];
    vi.spyOn(service.cards!, 'sync').mockImplementation((seq: number) => {
      syncedSeqs.push(seq);
      return Promise.resolve();
    });
    vi.spyOn(service.store(), 'subtreeSeqs').mockImplementation(() => {
      throw new Error('sqlite busy');
    });

    const retry = service.closeInChat(root.seq, root.rev, 'local', { closeChildren: true });
    expect(retry).toMatchObject({ duplicate: true, closedSeqs: [] });
    expect(syncedSeqs).toEqual([root.seq]);
    expect(logs.some(entry => entry.level === 'warn' && entry.message.includes('sqlite busy'))).toBe(true);
  });

  it('cardClick(CLOSE) 严格校验 rev：拒绝布尔值、空串或带空白的伪造 rev', async () => {
    service.close();
    service = createService(true);
    const item = await addDecideItem(service);
    await service.cardsIdle();
    const card = service.store().getCard(APP, item.seq)!;
    const msgId = card.messageId!;
    const current = service.store().getItem(APP, item.seq)!;
    const baseValue = {
      action: DECISION_CARD_ACTION_CLOSE,
      app: APP,
      seq: String(item.seq),
      ask: decisionAskKey(current),
      ...(card.round ? { round: card.round } : {}),
      chat: card.chatId,
    };

    for (const badRev of [true, '', ' 1 ', null, undefined, '1.5', 0]) {
      const res = service.cardClick({
        operatorOpenId: OWNER,
        messageId: msgId,
        value: { ...baseValue, rev: badRev },
      });
      expect(res.toast?.type).toBe('warning');
      expect(res.deliver).toBeUndefined();
      expect(service.store().getItem(APP, item.seq)?.state).toBe('decide');
    }
  });

  it('cardClick(CLOSE) 并发竞争：item_changed（同待拍板 / 已改状态）、已 done、已删、已停用管家均平滑收敛不抛错', async () => {
    service.close();
    service = createService(true);

    const closeValue = (seq: number) => {
      const card = service.store().getCard(APP, seq)!;
      const snap = service.store().getItem(APP, seq)!;
      return {
        messageId: card.messageId,
        value: {
          action: DECISION_CARD_ACTION_CLOSE,
          app: APP,
          seq: String(seq),
          ask: decisionAskKey(snap),
          rev: String(snap.rev),
          ...(card.round ? { round: card.round } : {}),
          chat: card.chatId,
        },
      };
    };

    // 1. 并发改了摘要（rev 递增，仍在 decide）→ 刷新卡片并提示过期，不抛错。
    const item1 = await addDecideItem(service, '并发改摘要');
    await service.cardsIdle();
    const click1 = closeValue(item1.seq);
    const closeSpy1 = vi.spyOn(service, 'closeInChat').mockImplementationOnce((seq, baseRev, actor, opts) => {
      service.store().updateItem(APP, seq, { summary: '并发更新' }, 'steward');
      return DecisionBoardService.prototype.closeInChat.call(service, seq, baseRev, actor, opts);
    });
    const out1 = service.cardClick({ operatorOpenId: OWNER, ...click1 });
    closeSpy1.mockRestore();
    expect(out1.toast).toEqual({ type: 'warning', content: '选项刚改过，卡片已刷新，请按最新选项再点' });
    expect(out1.card).toBeDefined();
    expect(service.store().getItem(APP, item1.seq)?.state).toBe('decide');

    // 2. 并发移出待拍板（改为 active）→ 返回「已不在待拍板」，不抛错。
    const item2 = await addDecideItem(service, '并发改进行中');
    await service.cardsIdle();
    const click2 = closeValue(item2.seq);
    const closeSpy2 = vi.spyOn(service, 'closeInChat').mockImplementationOnce((seq, baseRev, actor, opts) => {
      service.store().updateItem(APP, seq, { state: 'active' }, 'steward');
      return DecisionBoardService.prototype.closeInChat.call(service, seq, baseRev, actor, opts);
    });
    const out2 = service.cardClick({ operatorOpenId: OWNER, ...click2 });
    closeSpy2.mockRestore();
    expect(out2.toast).toEqual({ type: 'warning', content: '这一项已经不在待拍板了，卡片已刷新' });
    expect(out2.card).toBeDefined();
    expect(service.store().getItem(APP, item2.seq)?.state).toBe('active');

    // 3. 并发完成（改为 done）→ closeInChat 幂等返回 done，不误报「已关闭」，返回「已不在待拍板」。
    const item3 = await addDecideItem(service, '并发完成');
    await service.cardsIdle();
    const click3 = closeValue(item3.seq);
    const closeSpy3 = vi.spyOn(service, 'closeInChat').mockImplementationOnce((seq, baseRev, actor, opts) => {
      service.store().updateItem(APP, seq, { state: 'done' }, 'steward');
      return DecisionBoardService.prototype.closeInChat.call(service, seq, baseRev, actor, opts);
    });
    const out3 = service.cardClick({ operatorOpenId: OWNER, ...click3 });
    closeSpy3.mockRestore();
    expect(out3.toast).toEqual({ type: 'warning', content: '这一项已经不在待拍板了，卡片已刷新' });
    expect(service.store().getItem(APP, item3.seq)?.state).toBe('done');

    // 4. 并发停用管家 → 返回 disabled 提示且不抛错。
    const item4 = await addDecideItem(service, '并发停管家');
    await service.cardsIdle();
    const click4 = closeValue(item4.seq);
    const closeSpy4 = vi.spyOn(service, 'closeInChat').mockImplementationOnce((seq, baseRev, actor, opts) => {
      steward = { enabled: false, chatId: 'oc_steward', decisionCards: true };
      return DecisionBoardService.prototype.closeInChat.call(service, seq, baseRev, actor, opts);
    });
    const out4 = service.cardClick({ operatorOpenId: OWNER, ...click4 });
    closeSpy4.mockRestore();
    expect(out4.toast).toEqual({ type: 'warning', content: '这个管家没开「飞书卡片拍板」，去看板上处理' });
    expect(service.store().getItem(APP, item4.seq)?.state).toBe('decide');
    steward = { enabled: true, chatId: 'oc_steward', decisionCards: true, taskBoardCard: true };

    // 5. 并发删除事项（item_not_found）→ 返回 gone 提示且不抛错。
    const item5 = await addDecideItem(service, '并发删除');
    await service.cardsIdle();
    const click5 = closeValue(item5.seq);
    const closeSpy5 = vi.spyOn(service, 'closeInChat').mockImplementationOnce((seq, baseRev, actor, opts) => {
      service.store().closeInChat(APP, 999999, baseRev, actor, undefined, 'zh', opts);
      return DecisionBoardService.prototype.closeInChat.call(service, seq, baseRev, actor, opts);
    });
    const out5 = service.cardClick({ operatorOpenId: OWNER, ...click5 });
    closeSpy5.mockRestore();
    expect(out5.toast).toEqual({ type: 'warning', content: '这一项已经不在看板上了' });
    expect(delivered).toEqual([]);
  });

  it('cardClick(CLOSE) 关闭已成功后回调渲染或 noteRendered 抛错：不阻断成功关闭响应并记日志', async () => {
    service.close();
    service = createService(true);

    const closeValue = (seq: number) => {
      const card = service.store().getCard(APP, seq)!;
      const snap = service.store().getItem(APP, seq)!;
      return {
        messageId: card.messageId,
        value: {
          action: DECISION_CARD_ACTION_CLOSE,
          app: APP,
          seq: String(seq),
          ask: decisionAskKey(snap),
          rev: String(snap.rev),
          ...(card.round ? { round: card.round } : {}),
          chat: card.chatId,
        },
      };
    };

    // 场景 A：cards.render 在关闭后抛错 → 仍返回成功关闭 toast，事项已落 closed。
    const itemA = await addDecideItem(service, '渲染抛错');
    await service.cardsIdle();
    const clickA = closeValue(itemA.seq);
    const renderSpy = vi.spyOn(service.cards!, 'render').mockImplementationOnce(() => {
      throw new Error('render boom');
    });
    const outA = service.cardClick({ operatorOpenId: OWNER, ...clickA });
    renderSpy.mockRestore();
    expect(outA.toast).toEqual({ type: 'info', content: '已关闭，无需再拍板' });
    expect(outA.card).toBeUndefined();
    expect(outA.deliver).toBeUndefined();
    expect(service.store().getItem(APP, itemA.seq)?.state).toBe('closed');
    expect(logs.some(entry => entry.level === 'warn' && entry.message.includes('render boom'))).toBe(true);

    // 场景 B：仅 noteRendered 抛错 → 仍返回成功关闭 toast 与最新关闭态卡片。
    const itemB = await addDecideItem(service, 'noteRendered 抛错');
    await service.cardsIdle();
    const clickB = closeValue(itemB.seq);
    const noteSpy = vi.spyOn(service.cards!, 'noteRendered').mockImplementationOnce(() => {
      throw new Error('noteRendered boom');
    });
    const outB = service.cardClick({ operatorOpenId: OWNER, ...clickB });
    noteSpy.mockRestore();
    expect(outB.toast).toEqual({ type: 'info', content: '已关闭，无需再拍板' });
    expect(outB.card).toBeDefined();
    expect(outB.renderToken).toBeUndefined();
    expect(service.store().getItem(APP, itemB.seq)?.state).toBe('closed');
    expect(logs.some(entry => entry.level === 'warn' && entry.message.includes('noteRendered boom'))).toBe(true);
  });
});
