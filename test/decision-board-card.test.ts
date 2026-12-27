/**
 * 决策看板的飞书拍板卡片：发卡、原地更新、降级、只认 owner、点击走批次投递、和网页提交冲突。
 * 用真实的 DecisionBoardService + 临时库，卡片的发送 / 更新换成记录调用的假实现。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DecisionBoardService, type DecisionBoardServiceDeps } from '../src/core/decision-board/service.js';
import {
  DECISION_CARD_ACTION_CLOSE,
  DECISION_CARD_ACTION_NOTE,
  DECISION_CARD_ACTION_PICK,
  DECISION_CARD_MAX_BYTES,
  DECISION_CARD_NOTE_FIELD,
  TASK_BOARD_ACTION_DONE,
  buildDecisionCard,
  decisionCardHash,
} from '../src/core/decision-board/card.js';
import { countCardElements } from '../src/im/lark/ask-card-look.js';
import { ThreadPositionCache } from '../src/im/lark/thread-position-cache.js';
import { turnReplyCardRequestBytes } from '../src/im/lark/turn-reply-card-size.js';
import { handleDecisionCardAction, setDecisionCardService } from '../src/core/decision-board/card-action.js';
import { DECISION_CARD_MAX_OPTIONS, normalizeStewardConfig, type StewardConfig } from '../src/core/decision-board/model.js';
import { isBotmuxCardAction } from '../src/core/card-action-namespace.js';
import { BoardError, DecisionBoardStore } from '../src/services/decision-board-store.js';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';

const APP = 'cli_steward';
const OWNER = 'ou_owner';

class GoneError extends Error {}

let dir: string;
let steward: StewardConfig | undefined;
let delivered: Array<Parameters<DecisionBoardServiceDeps['deliver']>[0]>;
let deliverImpl: DecisionBoardServiceDeps['deliver'];
let sent: Array<{ chatId: string; card: any; messageId: string; uuid: string }>;
let sendImpl: () => Promise<void>;
let updated: Array<{ messageId: string; card: any }>;
let updateImpl: (messageId: string) => Promise<void>;
let service: DecisionBoardService;
let owner: string | undefined;

function makeService(locale: 'zh' | 'en' = 'zh'): DecisionBoardService {
  return new DecisionBoardService({
    dataDir: dir,
    larkAppId: () => APP,
    steward: () => steward,
    locale: () => locale,
    brand: () => 'feishu',
    dashboardOrigin: () => 'https://dash.example',
    ownerOpenId: () => owner,
    ownerName: async () => '主人',
    timeZone: () => 'UTC',
    batchAttachmentsDir: batchId => join(dir, 'attachments', `board-${batchId}`),
    banner: ({ batchId, count }) => `收到 ${count} 项（#${batchId}）`,
    deliver: input => deliverImpl(input),
    log: () => {},
    lookupChat: async chatId => ({ ok: true, chatId, appId: APP, name: '群' }),
    cards: {
      sendCard: async (chatId, card, uuid) => {
        await sendImpl();
        const messageId = `om_card_${sent.length + 1}`;
        sent.push({ chatId, card: JSON.parse(card), messageId, uuid });
        return messageId;
      },
      updateCard: async (messageId, card) => {
        await updateImpl(messageId);
        updated.push({ messageId, card: JSON.parse(card) });
      },
      isCardGone: error => error instanceof GoneError,
    },
  });
}

/** 飞书已按 uuid 受理新卡、但响应可能丢失；同 uuid 重试只回放到首次受理的消息与内容。 */
function useReplayingCardTransport() {
  service.close();
  const base = makeService();
  const deps = (base as any).deps as DecisionBoardServiceDeps;
  base.close();
  const attempts: Array<{ chatId: string; card: any; uuid: string }> = [];
  const physical = new Map<string, { chatId: string; card: any; messageId: string; uuid: string }>();
  const byMessageId = new Map<string, { chatId: string; card: any; messageId: string; uuid: string }>();
  let drop: { gate: Promise<void>; release: () => void } | undefined;
  let replayGate: { gate: Promise<void>; release: () => void; entered: () => void } | undefined;
  const trackedDeps: DecisionBoardServiceDeps = {
    ...deps,
    cards: {
      ...deps.cards,
      sendCard: async (chatId: string, cardJson: string, uuid: string) => {
        const card = JSON.parse(cardJson);
        attempts.push({ chatId, card, uuid });
        const replay = physical.get(uuid);
        if (replay) {
          if (replayGate) {
            const gate = replayGate;
            replayGate = undefined;
            gate.entered();
            await gate.gate;
          }
          return replay.messageId;
        }
        const messageId = `om_card_${sent.length + 1}`;
        const accepted = { chatId, card, messageId, uuid };
        physical.set(uuid, accepted);
        byMessageId.set(messageId, accepted);
        sent.push(accepted);
        const interrupted = drop;
        drop = undefined;
        if (interrupted) {
          await interrupted.gate;
          throw new Error('response lost after the card was accepted');
        }
        return messageId;
      },
      updateCard: async (messageId: string, cardJson: string) => {
        await updateImpl(messageId);
        const card = JSON.parse(cardJson);
        updated.push({ messageId, card });
        const current = byMessageId.get(messageId);
        if (current) current.card = card;
      },
    },
  };
  const makeTracked = () => {
    const next = new DecisionBoardService(trackedDeps);
    (next.cards as any).deps.retryDelays = [];
    return next;
  };
  service = makeTracked();
  return {
    attempts,
    byMessageId,
    restart(): void {
      service.close();
      service = makeTracked();
    },
    dropNextResponse(): () => void {
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      drop = { gate, release };
      return release;
    },
    gateReplayNext(): { release: () => void; entered: Promise<void> } {
      let release!: () => void;
      let enter!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const entered = new Promise<void>(resolve => { enter = resolve; });
      replayGate = { gate, release, entered: enter };
      return { release, entered };
    },
  };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'decision-board-card-'));
  steward = { enabled: true, chatId: 'oc_steward' };
  delivered = [];
  deliverImpl = async input => { delivered.push(input); return { sessionId: 'sess-steward' }; };
  sent = [];
  updated = [];
  updateImpl = async () => {};
  sendImpl = async () => {};
  owner = OWNER;
  service = makeService();
});
afterEach(() => { setDecisionCardService(undefined); service.close(); rmSync(dir, { recursive: true, force: true }); });

/** 卡片里所有元素（递归展开 form / column_set）。 */
function elements(card: any): any[] {
  const out: any[] = [];
  const walk = (list: any[] | undefined) => {
    for (const el of list ?? []) {
      out.push(el);
      walk(el.elements);
      for (const col of el.columns ?? []) walk(col.elements);
    }
  };
  walk(card.body?.elements);
  return out;
}
const callbackButtons = (card: any) => elements(card).filter(e => e.tag === 'button' && e.behaviors?.[0]?.type === 'callback');
const pickButtons = (card: any) => callbackButtons(card).filter(b => b.behaviors[0].value.action === DECISION_CARD_ACTION_PICK);
const linkButtons = (card: any) => elements(card).filter(e => e.tag === 'button' && e.behaviors?.[0]?.type === 'open_url');
const cardText = (card: any) => elements(card).filter(e => e.tag === 'markdown').map(e => e.content).join('\n');

async function addDecide(options = ['A=合 → 风险小', 'B=不合 → 再等一轮'], extra: Record<string, unknown> = {}) {
  const res = await service.cli({
    action: 'add', title: 'PR #1 合不合', fields: { summary: 'CI 全绿，等你定', question: '合不合？', recommend: 'A', recommendReason: '改动小', ...extra },
    options, noChat: '用例里没有群',
  }, { sessionId: 'sess-1' }) as { item: { seq: number } };
  await service.cardsIdle();
  return res.item.seq;
}

/** 当前卡片（最后一次发出或更新的内容）。 */
function currentCard(): any {
  return updated.length ? updated[updated.length - 1]!.card : sent[sent.length - 1]!.card;
}

function click(card: any, opts: { operator?: string; key?: string; note?: string; action?: string; messageId?: string } = {}) {
  const btn = opts.action === DECISION_CARD_ACTION_NOTE
    ? callbackButtons(card).find(b => b.behaviors[0].value.action === DECISION_CARD_ACTION_NOTE)
    : pickButtons(card).find(b => b.behaviors[0].value.key === (opts.key ?? 'A'));
  return service.cardClick({
    operatorOpenId: opts.operator ?? OWNER,
    operatorUnionId: 'on_owner',
    value: btn.behaviors[0].value,
    formValue: opts.note !== undefined ? { [DECISION_CARD_NOTE_FIELD]: opts.note } : {},
    messageId: opts.messageId ?? service.store().getCard(APP, Number(btn.behaviors[0].value.seq))?.messageId,
  });
}

async function webSubmit(seq: number, choice: string, text: string, nonce: string) {
  const item = service.store().getItem(APP, seq)!;
  const draft = service.putDraft(seq, 'owner', { choice, text, baseRev: item.rev }).draft!;
  const res = await service.submit({ author: 'owner', submitter: 'local', nonce, items: [{ seq, draftUpdatedAt: draft.updatedAt }] });
  await service.cardsIdle();
  return res;
}

describe('仅关闭，不投递', () => {
  const closeValue = (card: any) => callbackButtons(card).find(b => b.behaviors[0].value.action === DECISION_CARD_ACTION_CLOSE).behaviors[0].value;
  it.each(['zh', 'en'] as const)('通用关闭文案（%s）：真实回调、owner历史和原地换卡不产生afterAck或批次', async locale => {
    service.close();
    service = makeService(locale);
    const historyText = locale === 'en' ? 'Owner closed this item (no further decision needed)' : '本人关闭（无需再拍板）';
    const seq = await addDecide();
    const card = currentCard();
    const button = card.body.elements.find((e: any) => e.behaviors?.[0]?.value?.action === DECISION_CARD_ACTION_CLOSE);
    expect(button.text.content).toBe(locale === 'en' ? 'Close item' : '关闭此项');
    expect(button.confirm.text.content).toContain(locale === 'en' ? 'needs no decision, or will not be done' : '不再需要决策或不做了');
    expect(button.form_action_type).toBeUndefined();
    const item = service.store().getItem(APP, seq)!;
    service.putDraft(seq, 'owner', { choice: 'B', text: '不要投递的旧草稿', baseRev: item.rev });
    setDecisionCardService(service);
    const out = await handleDecisionCardAction({ operator: { open_id: OWNER },
      action: { value: { ...closeValue(card), key: 'A' }, form_value: { [DECISION_CARD_NOTE_FIELD]: '也不能投递' } },
      context: { open_message_id: sent[0]!.messageId } } as any, APP);
    expect(out.afterAck).toBeUndefined();
    expect(out.toast?.content).toBe(locale === 'en' ? 'Closed; no further decision needed' : '已关闭，无需再拍板');
    expect(out.card.type).toBe('raw');
    expect(out.card.data.header.template).toBe('grey');
    expect(callbackButtons(out.card.data)).toHaveLength(0);
    await service.cardsIdle();
    expect(sent).toHaveLength(1);
    expect(service.store().getCard(APP, seq)?.messageId).toBe(sent[0]!.messageId);
    expect(service.cards!.render(seq)?.card).toEqual(out.card.data);
    const detail = service.detail(seq, 'owner');
    expect(detail.item).toMatchObject({ state: 'closed', rev: item.rev + 1 });
    expect(detail.draft).toBeUndefined();
    expect(detail.events.filter(e => e.text === historyText)).toMatchObject([{ actor: 'owner', kind: 'state' }]);
    expect(service.store().listBatches(APP)).toEqual([]);
    expect(service.store().latestDecision(APP, seq)).toBeUndefined();
    await service.redeliverUndelivered();
    expect(delivered).toEqual([]);
    const again = service.cardClick({ operatorOpenId: OWNER, value: closeValue(card), messageId: sent[0]!.messageId });
    expect(again.deliver).toBeUndefined();
    expect(service.detail(seq, 'owner').events.filter(e => e.text === historyText)).toHaveLength(1);
    // Old option callback and late autosave cannot turn closure into delivery.
    expect(click(card).deliver).toBeUndefined();
    expect(() => service.putDraft(seq, 'owner', { choice: 'A', baseRev: item.rev })).toThrow(BoardError);
  });
  it('在网页上关闭：同一张飞书卡片原地刷新为灰色终态，不再有能点的按钮，也不另发卡', async () => {
    const seq = await addDecide();
    const item = service.store().getItem(APP, seq)!;
    updated.length = 0;
    // Dashboard 的 close-in-chat 路由直接调 service.closeInChat，不经卡片回调。
    service.closeInChat(seq, item.rev, 'u:on_owner');
    await service.cardsIdle();
    expect(sent).toHaveLength(1);
    expect(updated.map(u => u.messageId)).toEqual([sent[0]!.messageId]);
    expect(updated[0]!.card.header.template).toBe('grey');
    expect(callbackButtons(updated[0]!.card)).toHaveLength(0);
    expect(delivered).toEqual([]);
  });
  it('级联关闭的子卡重试耗尽后，幂等重试会补刷当前子树卡片且不重复记账', async () => {
    const root = await addDecide();
    const childRes = await service.cli({
      action: 'add', title: '子任务', fields: { question: '继续吗？' }, options: ['A=继续', 'B=停止'], parent: String(root), noChat: '测试',
    }, { sessionId: 's' }) as { item: { seq: number; rev: number } };
    const child = childRes.item.seq;
    await service.cardsIdle();
    expect(sent).toHaveLength(2);
    const childMessage = service.store().getCard(APP, child)!.messageId;
    (service.cards as any).deps.retryDelays = [5, 5];
    updateImpl = async messageId => { if (messageId === childMessage) throw new Error('rate limited'); };
    const rootRev = service.store().getItem(APP, root)!.rev;
    service.closeInChat(root, rootRev, 'local', { closeChildren: true });
    await service.cardsIdle();
    await new Promise(resolve => setTimeout(resolve, 30));
    await service.cardsIdle();
    expect(updated.some(update => update.messageId === childMessage)).toBe(false);

    updated.length = 0;
    updateImpl = async () => {};
    const eventsBefore = [root, child].map(seq => service.store().events(APP, seq));
    const again = service.closeInChat(root, rootRev, 'local', { closeChildren: true });
    await service.cardsIdle();
    expect(again).toMatchObject({ duplicate: true, closedSeqs: [] });
    expect(updated.map(update => update.messageId)).toEqual([childMessage]);
    expect(updated[0]!.card.header.template).toBe('grey');
    expect(callbackButtons(updated[0]!.card)).toHaveLength(0);
    expect([root, child].map(seq => service.store().events(APP, seq))).toEqual(eventsBefore);
    expect(service.store().listBatches(APP)).toEqual([]);
    expect(delivered).toEqual([]);
    service.cards!.stop();
  });

  it('非 owner、旧版内容、被替换卡片和已禁用卡片均不能关闭', async () => {
    const seq = await addDecide();
    const value = closeValue(currentCard());
    expect(service.cardClick({ operatorOpenId: 'ou_other', value }).toast?.type).toBe('error');
    expect(service.cardClick({ operatorOpenId: OWNER, value, messageId: 'om_replaced' }).toast?.type).toBe('warning');
    await service.cli({ action: 'set', ref: String(seq), fields: { summary: 'new revision' } }, { sessionId: 's' });
    expect(service.cardClick({ operatorOpenId: OWNER, value }).toast?.type).toBe('warning');
    steward = { enabled: true, chatId: 'oc_steward', decisionCards: false };
    expect(service.cardClick({ operatorOpenId: OWNER, value }).toast?.type).toBe('warning');
    expect(service.detail(seq, 'owner').item.state).toBe('decide');
    expect(service.store().listBatches(APP)).toEqual([]);
    expect(delivered).toEqual([]);
  });
});

describe('发卡', () => {
  it('新建即待拍板：往管家群发一张卡，每个选项一个按钮、推荐项标出、带说明框和看板链接', async () => {
    const seq = await addDecide();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.chatId).toBe('oc_steward');
    const card = sent[0]!.card;
    expect(card.header.title.content).toContain(`#${seq} PR #1 合不合`);
    expect(cardText(card)).toContain('CI 全绿，等你定');
    const picks = pickButtons(card);
    expect(picks.map(b => b.behaviors[0].value.key)).toEqual(['A', 'B']);
    expect(picks.find(b => b.behaviors[0].value.key === 'A')!.type).toBe('primary');
    expect(picks.find(b => b.behaviors[0].value.key === 'A')!.text.content).toContain('推荐');
    expect(picks.find(b => b.behaviors[0].value.key === 'B')!.type).toBe('default');
    expect(elements(card).some(e => e.tag === 'input' && e.name === DECISION_CARD_NOTE_FIELD)).toBe(true);
    expect(linkButtons(card)[0].behaviors[0].default_url).toBe(`https://dash.example/board/${APP}/${seq}`);
    // 回调都在 botmux 保留的动作前缀下，插件抢不走。
    for (const b of callbackButtons(card)) expect(isBotmuxCardAction(b.behaviors[0].value.action)).toBe(true);
  });

  it('从进行中改成待拍板时发卡；没进入待拍板的项、管家没开 / 没选群 / 关了卡片开关时都不发', async () => {
    const res = await service.cli({ action: 'add', title: '普通事项', noChat: 'x' }, { sessionId: 's' }) as any;
    await service.cardsIdle();
    expect(sent).toHaveLength(0);
    await service.cli({ action: 'set', ref: String(res.item.seq), fields: { state: 'decide', question: '要不要做？' }, options: ['A=做', 'B=不做'] }, { sessionId: 's' });
    await service.cardsIdle();
    expect(sent).toHaveLength(1);

    for (const cfg of [{ enabled: true } as StewardConfig, { enabled: true, chatId: 'oc_steward', decisionCards: false }]) {
      steward = cfg;
      sent = [];
      await addDecide();
      expect(sent).toHaveLength(0);
    }
  });

  it('管家 bot 认不出 owner 时不发卡（谁点都会被拒）；有了 owner 之后再进入待拍板照常发', async () => {
    owner = undefined;
    const seq = await addDecide();
    expect(sent).toHaveLength(0);
    owner = OWNER;
    await service.cli({ action: 'set', ref: String(seq), options: ['A=合', 'B=再等'] }, { sessionId: 's' });
    await service.cardsIdle();
    expect(sent).toHaveLength(1);
  });

  it('开关默认开，只在关掉时写 decisionCards:false；非布尔拒绝', () => {
    expect(normalizeStewardConfig({ enabled: true, chatId: 'oc_a', decisionCards: true })).toEqual({ ok: true, value: { enabled: true, chatId: 'oc_a' } });
    expect(normalizeStewardConfig({ enabled: true, chatId: 'oc_a', decisionCards: false }))
      .toEqual({ ok: true, value: { enabled: true, chatId: 'oc_a', decisionCards: false } });
    expect(normalizeStewardConfig({ enabled: false, decisionCards: false })).toEqual({ ok: true, value: { enabled: false, decisionCards: false } });
    expect(normalizeStewardConfig({ enabled: true, decisionCards: 'no' }).ok).toBe(false);
  });
});

describe('原地更新', () => {
  it('改选项只更新同一张卡，不重复发；只改进展时内容不变就不 PATCH', async () => {
    const seq = await addDecide();
    await service.cli({ action: 'set', ref: String(seq), options: ['A=合', 'B=不合', 'C=拆开再合'] }, { sessionId: 's' });
    await service.cardsIdle();
    expect(sent).toHaveLength(1);
    expect(updated).toHaveLength(1);
    expect(updated[0]!.messageId).toBe(sent[0]!.messageId);
    expect(pickButtons(updated[0]!.card).map(b => b.behaviors[0].value.key)).toEqual(['A', 'B', 'C']);

    await service.cli({ action: 'set', ref: String(seq), fields: { progress: '又跑了一轮 CI' } }, { sessionId: 's' });
    await service.cardsIdle();
    // The close confirmation is revision-bound, so a content edit must refresh its revision too.
    expect(updated).toHaveLength(2);
    expect(updated[1]!.messageId).toBe(sent[0]!.messageId);
  });

  it('daemon 重启后照样更新原来那张卡（消息 id 落库）', async () => {
    const seq = await addDecide();
    service.close();
    service = makeService();
    await service.cli({ action: 'set', ref: String(seq), options: ['A=合', 'B=不合', 'C=拆开'] }, { sessionId: 's' });
    await service.cardsIdle();
    expect(sent).toHaveLength(1);
    expect(updated.map(u => u.messageId)).toEqual([sent[0]!.messageId]);
  });

  it('连续两次 set 并发进来也只发一张卡', async () => {
    const res = await service.cli({ action: 'add', title: 'x', noChat: 'x' }, { sessionId: 's' }) as any;
    const ref = String(res.item.seq);
    await Promise.all([
      service.cli({ action: 'set', ref, fields: { state: 'decide', question: 'q' }, options: ['A=a', 'B=b'] }, { sessionId: 's' }),
      service.cli({ action: 'set', ref, options: ['A=a', 'B=b2'] }, { sessionId: 's' }),
    ]);
    await service.cardsIdle();
    expect(sent).toHaveLength(1);
  });

  it('卡已失效（撤回 / 过期）且仍待拍板时另发一张顶替，之后更新新卡', async () => {
    const seq = await addDecide();
    updateImpl = async messageId => { if (messageId === 'om_card_1') throw new GoneError('gone'); };
    await service.cli({ action: 'set', ref: String(seq), options: ['A=合', 'B=再等'] }, { sessionId: 's' });
    await service.cardsIdle();
    expect(sent.map(s => s.messageId)).toEqual(['om_card_1', 'om_card_2']);
    await service.cli({ action: 'set', ref: String(seq), options: ['A=合', 'B=再等等'] }, { sessionId: 's' });
    await service.cardsIdle();
    expect(updated.at(-1)!.messageId).toBe('om_card_2');
  });

  it('更新失败但不是失效：只记日志，不补发（免得重复卡），看板写入照常成功', async () => {
    const seq = await addDecide();
    updateImpl = async () => { throw new Error('rate limited'); };
    const res = await service.cli({ action: 'set', ref: String(seq), options: ['A=合', 'B=再等'] }, { sessionId: 's' }) as any;
    await service.cardsIdle();
    expect(res.item.options).toHaveLength(2);
    expect(sent).toHaveLength(1);
  });
});

describe('降级', () => {
  it('事项关闭：卡片原地改成只有现状和链接，没有按钮和说明框', async () => {
    const seq = await addDecide();
    await service.cli({ action: 'set', ref: String(seq), fields: { state: 'closed' } }, { sessionId: 's' });
    await service.cardsIdle();
    const card = currentCard();
    expect(updated).toHaveLength(1);
    expect(callbackButtons(card)).toHaveLength(0);
    expect(elements(card).some(e => e.tag === 'input')).toBe(false);
    expect(linkButtons(card)).toHaveLength(1);
    expect(card.header.template).toBe('grey');
  });

  it('选项超过卡片上限：只给链接', async () => {
    const options = Array.from({ length: DECISION_CARD_MAX_OPTIONS + 1 }, (_, i) => `${String.fromCharCode(65 + i)}=选项${i}`);
    await addDecide(options, { recommend: 'A' });
    const card = sent[0]!.card;
    expect(pickButtons(card)).toHaveLength(0);
    expect(callbackButtons(card).map(b => b.behaviors[0].value.action)).toEqual([DECISION_CARD_ACTION_CLOSE]);
    expect(linkButtons(card)).toHaveLength(1);
    expect(cardText(card)).toContain(`${DECISION_CARD_MAX_OPTIONS + 1} 个选项`);
  });

  it('选项刚好在上限内：照常每个选项一个按钮', async () => {
    const options = Array.from({ length: DECISION_CARD_MAX_OPTIONS }, (_, i) => `${String.fromCharCode(65 + i)}=选项${i}`);
    await addDecide(options);
    expect(pickButtons(sent[0]!.card)).toHaveLength(DECISION_CARD_MAX_OPTIONS);
  });

  it('拿不到 Dashboard 地址时不放链接按钮，改写成文字指引', () => {
    const card = buildDecisionCard({
      appId: APP, locale: 'zh', links: {},
      item: { seq: 3, title: 't', state: 'closed', options: [], rev: 1, createdAt: 1, updatedAt: 1, stateAt: 1 },
    });
    expect(linkButtons(card)).toHaveLength(0);
    expect(cardText(card)).toContain('#3');
  });
});

describe('点击', () => {
  it('非 owner 点：提示无权限，不建批次、不投递、卡片不变', async () => {
    const seq = await addDecide();
    const res = click(sent[0]!.card, { operator: 'ou_someone' });
    expect(res.toast).toMatchObject({ type: 'error' });
    expect(res.toast!.content).toContain('owner');
    expect(res.card).toBeUndefined();
    expect(res.deliver).toBeUndefined();
    expect(service.store().listBatches(APP)).toHaveLength(0);
    expect(service.store().latestDecision(APP, seq)).toBeUndefined();
    expect(delivered).toHaveLength(0);
  });

  it('owner 点选项：建批次、和网页同一条投递路径送达管家，卡片显示「已选 X，已交给管家」', async () => {
    const seq = await addDecide();
    const res = click(sent[0]!.card, { key: 'A', note: '合完记得发版说明' });
    expect(res.toast).toMatchObject({ type: 'success' });
    expect(cardText(res.card)).toContain('已选 **A 合**');
    expect(cardText(res.card)).toContain('正在交给管家');
    expect(delivered).toHaveLength(0); // 投递在回调应答之后
    await res.deliver!();
    await service.cardsIdle();

    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.chatId).toBe('oc_steward');
    expect(delivered[0]!.turnId).toBe(`board:${APP}:1`);
    expect(delivered[0]!.prompt).toContain(`#${seq} PR #1 合不合（待拍板）\n选：A 合（管家推荐）\n来源：管家群的拍板卡片`);
    expect(delivered[0]!.prompt).toContain('说明：\n合完记得发版说明');
    expect(delivered[0]!.ownerOpenId).toBe(OWNER);
    const batch = service.store().getBatch(APP, 1)!;
    expect(batch).toMatchObject({ delivery: 'delivered', source: 'card', author: 'u:on_owner' });
    const pending = await service.cli({ action: 'pending' }, { sessionId: 's' }) as any;
    expect(pending.decisions).toMatchObject([{ batchId: 1, seq, choice: 'A', text: '合完记得发版说明' }]);
    expect(cardText(currentCard())).toContain('已交给管家（批次 #1）');
    // 网页上那份草稿不被卡片动过；时间线上记了来源。
    const detail = service.detail(seq, 'owner');
    expect(detail.events.some((e: any) => e.kind === 'decision' && e.text.includes('飞书卡片'))).toBe(true);
  });

  it('只交说明：不选选项也能提交；说明为空时提示先写', async () => {
    await addDecide();
    expect(click(sent[0]!.card, { action: DECISION_CARD_ACTION_NOTE, note: '  ' }).toast!.content).toContain('说明');
    expect(service.store().listBatches(APP)).toHaveLength(0);
    const res = click(sent[0]!.card, { action: DECISION_CARD_ACTION_NOTE, note: '先别合，等我看一眼' });
    await res.deliver!();
    expect(delivered[0]!.prompt).toContain('选：未选');
    expect(delivered[0]!.prompt).toContain('先别合，等我看一眼');
  });

  it('同一个选择连点 / 重试：不建第二个批次', async () => {
    await addDecide();
    const first = click(sent[0]!.card, { key: 'B' });
    await first.deliver!();
    const again = click(sent[0]!.card, { key: 'B' });
    expect(again.toast).toMatchObject({ type: 'info' });
    expect(again.deliver).toBeUndefined();
    expect(service.store().listBatches(APP)).toHaveLength(1);
    expect(delivered).toHaveLength(1);
  });

  it('投递失败后再点同一个选择：重投那一批（同一个回合 id），卡片显示失败原因再转为已交给管家', async () => {
    await addDecide();
    deliverImpl = async () => { throw new Error('steward session busy'); };
    const first = click(sent[0]!.card, { key: 'A' });
    await first.deliver!();
    await service.cardsIdle();
    expect(cardText(currentCard())).toContain('交给管家失败（批次 #1）');
    deliverImpl = async input => { delivered.push(input); return { sessionId: 's' }; };
    const retry = click(sent[0]!.card, { key: 'A' });
    await retry.deliver!();
    await service.cardsIdle();
    expect(delivered.map(d => d.turnId)).toEqual([`board:${APP}:1`]);
    expect(cardText(currentCard())).toContain('已交给管家（批次 #1）');
  });

  it('旧卡片（选项已改）上的点击不写入，换上最新卡片', async () => {
    const seq = await addDecide();
    const oldCard = sent[0]!.card;
    await service.cli({ action: 'set', ref: String(seq), options: ['A=合', 'B=拆开再合'] }, { sessionId: 's' });
    await service.cardsIdle();
    const res = click(oldCard, { key: 'B' });
    expect(res.toast!.content).toContain('刷新');
    expect(pickButtons(res.card).map(b => b.text.content)).toEqual(expect.arrayContaining([expect.stringContaining('拆开再合')]));
    expect(service.store().listBatches(APP)).toHaveLength(0);
  });

  it('事项已不在待拍板：不写入，卡片换成降级版', async () => {
    const seq = await addDecide();
    const card = sent[0]!.card;
    service.store().updateItem(APP, seq, { state: 'active' });
    const res = click(card, { key: 'A' });
    expect(res.toast!.content).toContain('不在待拍板');
    expect(callbackButtons(res.card)).toHaveLength(0);
    expect(service.store().listBatches(APP)).toHaveLength(0);
  });

  it('回调入口：按飞书事件里的 operator 鉴权，换卡用 raw 形态，投递放在 afterAck', async () => {
    await addDecide();
    setDecisionCardService(service);
    const btn = pickButtons(sent[0]!.card)[0];
    const denied = await handleDecisionCardAction({
      operator: { open_id: 'ou_someone' }, action: { value: { ...btn.behaviors[0].value } },
    } as any, APP);
    expect(denied.toast.type).toBe('error');
    const out = await handleDecisionCardAction({
      operator: { open_id: OWNER, union_id: 'on_owner' },
      action: { value: btn.behaviors[0].value, form_value: { [DECISION_CARD_NOTE_FIELD]: '好' } },
      context: { open_message_id: sent[0]!.messageId },
    } as any, APP);
    expect(out.card.type).toBe('raw');
    expect(typeof out.afterAck).toBe('function');
    await out.afterAck();
    expect(delivered).toHaveLength(1);
    // 别的 app 的卡片（value.app 不符）不处理。
    const foreign = await handleDecisionCardAction({ operator: { open_id: OWNER }, action: { value: { ...btn.behaviors[0].value, app: 'cli_other' } } } as any, APP);
    expect(foreign.toast.type).toBe('warning');
  });
});

describe('和网页提交冲突：以后提交的为准', () => {
  it('卡片那批还没送到时网页又提交：卡片那条作废（不再待执行），网页那批写「作废」，迟到的卡片批次写「不用执行」', async () => {
    const seq = await addDecide();
    deliverImpl = async () => { throw new Error('down'); };
    const res = click(sent[0]!.card, { key: 'A' });
    await res.deliver!();
    deliverImpl = async input => { delivered.push(input); return { sessionId: 's' }; };
    await webSubmit(seq, 'B', '还是再等一轮', 'web-1');

    expect(delivered.map(d => d.turnId)).toEqual([`board:${APP}:2`]);
    expect(delivered[0]!.prompt).toContain('覆盖：批次 #1 里对这一项的决定作废，以本次为准');
    const pending = await service.cli({ action: 'pending' }, { sessionId: 's' }) as any;
    expect(pending.decisions.map((d: any) => [d.batchId, d.choice])).toEqual([[2, 'B']]);
    const text = cardText(currentCard());
    expect(text).toContain('网页上已选 **B 不合**');
    expect(text).toContain('覆盖了卡片批次 #1 的决定');
    expect(service.detail(seq, 'owner').events.some((e: any) => e.text.includes('批次 #2 覆盖了批次 #1'))).toBe(true);

    await service.redeliver(1);
    const late = delivered.find(d => d.turnId === `board:${APP}:1`)!;
    expect(late.prompt).toContain('已被覆盖：这一项后来在批次 #2 改了决定');
  });

  it('网页那批已送到管家（可能在执行）时卡片改选：旧的仍待执行，--handled 落在实际执行的那批上，新的不丢', async () => {
    const seq = await addDecide();
    await webSubmit(seq, 'A', '', 'web-1');
    const res = click(sent[0]!.card, { key: 'B', note: '改主意了' });
    expect(cardText(res.card)).toContain('覆盖了网页批次 #1 的决定');
    await res.deliver!();
    expect(delivered[1]!.prompt).toContain('覆盖：批次 #1 里对这一项的决定已送到你这里、还没标执行');
    let pending = await service.cli({ action: 'pending' }, { sessionId: 's' }) as any;
    expect(pending.decisions.map((d: any) => d.batchId)).toEqual([1, 2]);

    const h = await service.cli({ action: 'history', ref: String(seq), text: '按 A 合了', handled: true }, { sessionId: 's' }) as any;
    expect(h.handledDecisions).toBe(1);
    expect(service.store().decisionsFor(APP, seq, false).map(d => [d.batchId, !!d.handledAt, d.supersededBy])).toEqual([
      [1, true, 2], [2, false, undefined],
    ]);
    pending = await service.cli({ action: 'pending' }, { sessionId: 's' }) as any;
    expect(pending.decisions.map((d: any) => [d.batchId, d.choice])).toEqual([[2, 'B']]);
    await service.cardsIdle();
    expect(cardText(currentCard())).toContain('已选 **B 不合**，已交给管家（批次 #2）');
    expect(cardText(currentCard())).not.toContain('管家已处理');

    await service.cli({ action: 'history', ref: String(seq), text: '按 B 处理', handled: true }, { sessionId: 's' });
    await service.cardsIdle();
    expect(cardText(currentCard())).toContain('管家已处理（批次 #2）');
  });

  it('网页上那份草稿写在选项改动之前：选项一改就收进历史，之后提交被拒，卡片上的决定照旧是唯一一条', async () => {
    const seq = await addDecide();
    const item = service.store().getItem(APP, seq)!;
    const draft = service.putDraft(seq, 'owner', { choice: 'B', text: '', baseRev: item.rev }).draft!;
    await service.cli({ action: 'set', ref: String(seq), options: ['A=合', 'C=拆开'] }, { sessionId: 's' });
    await service.cardsIdle();
    deliverImpl = async () => { throw new Error('down'); };
    await click(currentCard(), { key: 'A' }).deliver!();
    deliverImpl = async input => { delivered.push(input); return { sessionId: 's' }; };
    await expect(service.submit({ author: 'owner', submitter: 'local', nonce: 'web-old', items: [{ seq, draftUpdatedAt: draft.updatedAt }] }))
      .rejects.toMatchObject({ code: 'draft_missing' });
    expect(service.store().decisionsFor(APP, seq, false).map(d => [d.batchId, d.supersededBy])).toEqual([[1, undefined]]);
    expect(service.store().events(APP, seq).filter(e => e.kind === 'draft').map(e => e.text.split('\n')[1])).toEqual(['选：B 不合']);
  });

  it('网页上连续两次提交（不涉及卡片）照旧逐批执行，不互相覆盖', async () => {
    const seq = await addDecide();
    await webSubmit(seq, 'A', '', 'web-1');
    await webSubmit(seq, 'B', '', 'web-2');
    const pending = await service.cli({ action: 'pending' }, { sessionId: 's' }) as any;
    expect(pending.decisions.map((d: any) => d.batchId)).toEqual([1, 2]);
    expect(delivered[1]!.prompt).not.toContain('覆盖');
  });

  it('网页那批还在投递时卡片又提交：按批次编号先后送进管家会话，后一批写明覆盖关系', async () => {
    const seq = await addDecide();
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    deliverImpl = async input => { if (input.turnId.endsWith(':1')) await gate; delivered.push(input); return { sessionId: 's' }; };
    const item = service.store().getItem(APP, seq)!;
    const draft = service.putDraft(seq, 'owner', { choice: 'A', text: '', baseRev: item.rev }).draft!;
    const web = service.submit({ author: 'owner', submitter: 'local', nonce: 'web-1', items: [{ seq, draftUpdatedAt: draft.updatedAt }] });
    await new Promise(r => setTimeout(r, 0));
    const res = click(sent[0]!.card, { key: 'B' });
    const card = res.deliver!();
    await new Promise(r => setTimeout(r, 0));
    expect(delivered).toHaveLength(0);
    release();
    await Promise.all([web, card]);
    expect(delivered.map(d => d.turnId)).toEqual([`board:${APP}:1`, `board:${APP}:2`]);
    expect(delivered[1]!.prompt).toContain('已送到你这里');
  });
});

describe('点击：选项改过之后', () => {
  it('同一个选项键换了意思：卡片不再把旧决定写成新选项原文，再点同一个键是新决定', async () => {
    const seq = await addDecide();
    await click(sent[0]!.card, { key: 'A' }).deliver!();
    await service.cli({ action: 'set', ref: String(seq), options: ['A=拆成两个 PR 再合', 'B=不合'] }, { sessionId: 's' });
    await service.cardsIdle();
    const text = cardText(currentCard());
    expect(text).toContain('已选 **A**（之后选项改过）');
    expect(text).not.toContain('已选 **A 拆成两个 PR');
    const again = click(currentCard(), { key: 'A' });
    expect(again.toast!.type).toBe('success');
    await again.deliver!();
    expect(service.store().listBatches(APP)).toHaveLength(2);
  });

  it('旧卡片上与待执行决定相同的选择：按过期处理，不当成重复', async () => {
    const seq = await addDecide();
    const oldCard = sent[0]!.card;
    expect(click(oldCard, { key: 'A' }).toast!.type).toBe('success');
    await service.cli({ action: 'set', ref: String(seq), options: ['A=合但先拆 PR', 'B=不合'] }, { sessionId: 's' });
    await service.cardsIdle();
    const again = click(oldCard, { key: 'A' });
    expect(again.toast!.content).toContain('选项刚改过');
    expect(again.deliver).toBeUndefined();
  });

  it('submitCard：写锁里的 verify 抛错时整笔回滚，不建批次、不写决定', async () => {
    const seq = await addDecide();
    const store = service.store();
    expect(() => store.submitCard(APP, { seq, choice: 'A', text: '', submitter: 'owner', nonce: 'card:probe',
      verify: () => { throw new BoardError('card_stale'); } })).toThrow(/card_stale/);
    expect(store.listBatches(APP)).toHaveLength(0);
    expect(store.latestDecision(APP, seq)).toBeUndefined();
  });
});

describe('半途失败与恢复', () => {
  it('发卡失败：留下待发记录，之后任意一次同步（只改进展）补发；补发沿用同一个飞书去重键并对齐最新内容', async () => {
    const attempts: string[] = [];
    let fail = true;
    service.close();
    const base = makeService();
    const deps = (base as any).deps;
    base.close();
    service = new DecisionBoardService({ ...deps, cards: { ...deps.cards, sendCard: async (chatId: string, card: string, uuid: string) => {
      attempts.push(uuid);
      if (fail) throw new Error('timeout');
      return deps.cards.sendCard(chatId, card, uuid);
    } } });
    const seq = await addDecide();
    expect(sent).toHaveLength(0);
    expect(service.store().getCard(APP, seq)?.messageId).toBe('');
    fail = false;
    await service.cli({ action: 'set', ref: String(seq), fields: { progress: '又跑了一轮' } }, { sessionId: 's' });
    await service.cardsIdle();
    expect(sent).toHaveLength(1);
    expect(service.store().getCard(APP, seq)?.messageId).toBe(sent[0]!.messageId);
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toBe(attempts[0]);
    service.cards!.stop();
  });

  it('启动对账时 owner 还没解析出来：待发占位留着，owner 回来后的对账照常补发', async () => {
    sendImpl = async () => { throw new Error('timeout'); };
    const seq = await addDecide();
    service.cards!.stop();
    sendImpl = async () => {};
    owner = undefined;
    await service.reconcileCards();
    expect(sent).toHaveLength(0);
    expect(service.store().getCard(APP, seq)?.messageId).toBe('');
    owner = OWNER;
    await service.reconcileCards();
    expect(sent).toHaveLength(1);
  });

  it('启动对账：补发上次没发出去的卡；已经发出去的不再发', async () => {
    sendImpl = async () => { throw new Error('timeout'); };
    await addDecide();
    service.cards!.stop();
    sendImpl = async () => {};
    service.close();
    service = makeService();
    await service.reconcileCards();
    await service.reconcileCards();
    expect(sent).toHaveLength(1);
  });

  it('daemon 死在投递途中：重启补投把批次收敛成失败时，卡片跟着显示失败', async () => {
    await addDecide();
    deliverImpl = () => new Promise(() => {});
    const res = click(sent[0]!.card, { key: 'A' });
    void res.deliver!();
    await new Promise(r => setTimeout(r, 0));
    expect(service.store().getBatch(APP, 1)!.delivery).toBe('dispatched');
    service.close();
    service = makeService();
    await service.redeliverUndelivered();
    await service.cardsIdle();
    expect(service.store().getBatch(APP, 1)!.delivery).toBe('failed');
    expect(cardText(currentCard())).toContain('交给管家失败（批次 #1）');
  });

  it('上一轮死在投递途中、补投前就再点同一个选择：收敛后按同一个回合 id 重投', async () => {
    await addDecide();
    deliverImpl = () => new Promise(() => {});
    void click(sent[0]!.card, { key: 'A' }).deliver!();
    await new Promise(r => setTimeout(r, 0));
    service.close();
    deliverImpl = async input => { delivered.push(input); return { sessionId: 's' }; };
    service = makeService();
    const again = click(sent[0]!.card, { key: 'A' });
    expect(again.deliver).toBeDefined();
    await again.deliver!();
    expect(delivered.map(d => d.turnId)).toEqual([`board:${APP}:1`]);
    expect(service.store().getBatch(APP, 1)!.delivery).toBe('delivered');
  });

  it('更新失败（不是失效）：按退避重试，成功后卡片对上', async () => {
    service.close();
    service = new DecisionBoardService({ ...(service as any).deps, cards: { ...(service as any).deps.cards } });
    (service.cards as any).deps.retryDelays = [5, 5];
    const seq = await addDecide();
    let failures = 1;
    updateImpl = async () => { if (failures-- > 0) throw new Error('rate limited'); };
    await service.cli({ action: 'set', ref: String(seq), options: ['A=合', 'B=再等'] }, { sessionId: 's' });
    await service.cardsIdle();
    expect(updated).toHaveLength(0);
    await new Promise(r => setTimeout(r, 30));
    await service.cardsIdle();
    expect(updated).toHaveLength(1);
    expect(pickButtons(updated[0]!.card).map(b => b.text.content).join()).toContain('再等');
    service.cards!.stop();
  });

  it('回调里出了意外错误：给 owner 一个看得见的失败提示，而不是没反应', async () => {
    await addDecide();
    setDecisionCardService(service);
    const btn = pickButtons(sent[0]!.card)[0];
    const store = service.store();
    const orig = store.submitCard.bind(store);
    store.submitCard = () => { throw new Error('database is locked'); };
    const out = await handleDecisionCardAction({ operator: { open_id: OWNER }, action: { value: btn.behaviors[0].value },
      context: { open_message_id: sent[0]!.messageId } } as any, APP);
    store.submitCard = orig;
    expect(out.toast.type).toBe('error');
  });
});

describe('开关与管家群变化', () => {
  it('关掉开关后：已发的卡收成只有链接，点了不写入；打开后同轮内变化原地恢复成能点的卡', async () => {
    const seq = await addDecide();
    steward = { enabled: true, chatId: 'oc_steward', decisionCards: false };
    await service.cli({ action: 'set', ref: String(seq), fields: { progress: '关开关期间' } }, { sessionId: 's' });
    await service.cardsIdle();
    expect(callbackButtons(currentCard())).toHaveLength(0);
    const res = click(sent[0]!.card, { key: 'A' });
    expect(res.toast!.content).toContain('没开');
    expect(callbackButtons(res.card)).toHaveLength(0);
    expect(service.store().listBatches(APP)).toHaveLength(0);
    steward = { enabled: true, chatId: 'oc_steward' };
    await service.cli({ action: 'set', ref: String(seq), fields: { progress: '开开关恢复' } }, { sessionId: 's' });
    await service.cardsIdle();
    expect(pickButtons(currentCard())).toHaveLength(2);
    expect(sent).toHaveLength(1);
  });

  it('关着开关进入待拍板，打开后只改进展不发卡，改选项才发', async () => {
    steward = { enabled: true, chatId: 'oc_steward', decisionCards: false };
    const seq = await addDecide();
    expect(sent).toHaveLength(0);
    steward = { enabled: true, chatId: 'oc_steward' };
    await service.cli({ action: 'set', ref: String(seq), fields: { progress: '又跑了一轮' } }, { sessionId: 's' });
    await service.cardsIdle();
    expect(sent).toHaveLength(0);
    await service.cli({ action: 'set', ref: String(seq), options: ['A=合', 'B=不合', 'C=拆'] }, { sessionId: 's' });
    await service.cardsIdle();
    expect(sent).toHaveLength(1);
  });

  it('管家群换了：重新待拍板时在新群发卡，旧群那张收成只有链接；点旧卡不写入、也不变回能点的卡', async () => {
    const seq = await addDecide();
    await service.cli({ action: 'set', ref: String(seq), fields: { state: 'active' } }, { sessionId: 's' });
    await service.cardsIdle();
    steward = { enabled: true, chatId: 'oc_new' };
    await service.cli({ action: 'set', ref: String(seq), fields: { state: 'decide' } }, { sessionId: 's' });
    await service.cardsIdle();
    expect(sent.map(x => x.chatId)).toEqual(['oc_steward', 'oc_new']);
    const old = updated.filter(u => u.messageId === 'om_card_1').at(-1)!.card;
    expect(cardText(old)).toContain('管家群换了');
    expect(callbackButtons(old)).toHaveLength(0);
    const res = click(sent[1]!.card, { key: 'A', messageId: 'om_card_1' });
    expect(res.toast!.content).toContain('过期');
    expect(callbackButtons(res.card)).toHaveLength(0);
    expect(service.store().listBatches(APP)).toHaveLength(0);
  });
});

describe('跨轮重入待拍板沉底重发', () => {
  it('decide → active → decide：先写新卡记录再收起旧卡，旧卡不泄露新一轮现状且无按钮，同轮后续修改仍原地更新', async () => {
    const currentAtUpdate: Array<string | undefined> = [];
    updateImpl = async () => { currentAtUpdate.push(service.store().getCard(APP, 1)?.messageId); };
    const seq = await addDecide();
    await service.cli({ action: 'set', ref: String(seq), fields: { state: 'active' } }, { sessionId: 's' });
    await service.cardsIdle();
    expect(sent).toHaveLength(1);

    await service.cli({
      action: 'set',
      ref: String(seq),
      fields: { state: 'decide', summary: '第二轮专属现状', question: '第二轮怎么定？' },
      options: ['A=继续推进', 'B=暂缓'],
    }, { sessionId: 's' });
    await service.cardsIdle();

    expect(sent.map(s => s.messageId)).toEqual(['om_card_1', 'om_card_2']);
    expect(service.store().getCard(APP, seq)?.messageId).toBe('om_card_2');
    expect(updated.at(-1)!.messageId).toBe('om_card_1');
    // 严格先落新 messageId，再 PATCH 收起旧卡
    expect(currentAtUpdate.at(-1)).toBe('om_card_2');
    const retired = updated.at(-1)!.card;
    expect(retired.header?.template).toBe('grey');
    expect(cardText(retired)).toContain('已发起新一轮拍板，见下方');
    expect(cardText(retired)).not.toContain('第二轮专属现状');
    expect(callbackButtons(retired)).toHaveLength(0);
    expect(linkButtons(retired)).toHaveLength(0);

    // 同处于第二轮 decide 内改选项，仍原地更新新卡不重复发
    await service.cli({ action: 'set', ref: String(seq), options: ['A=继续推进', 'B=暂缓', 'C=拆分'] }, { sessionId: 's' });
    await service.cardsIdle();
    expect(sent).toHaveLength(2);
    expect(updated.at(-1)!.messageId).toBe('om_card_2');
    expect(pickButtons(updated.at(-1)!.card)).toHaveLength(3);
  });

  it('同 key add 跨轮重入待拍板同样触发沉底重发，英文文案不绑定群聊措辞', async () => {
    service.close();
    service = makeService('en');
    const first = await service.cli({
      action: 'add', title: 'PR #2', fields: { key: 'pr:demo/repo#2', summary: 'Round 1', question: 'Ship?' },
      options: ['A=Yes', 'B=No'], noChat: 'test',
    }, { sessionId: 's' }) as { item: { seq: number } };
    await service.cardsIdle();
    await service.cli({ action: 'set', ref: String(first.item.seq), fields: { state: 'waiting' } }, { sessionId: 's' });
    await service.cardsIdle();
    await service.cli({
      action: 'add', title: 'PR #2', fields: { key: 'pr:demo/repo#2', state: 'decide', summary: 'Round 2 secret', question: 'Ship v2?' },
      options: ['A=Ship', 'B=Hold'],
    }, { sessionId: 's' });
    await service.cardsIdle();

    expect(sent.map(s => s.messageId)).toEqual(['om_card_1', 'om_card_2']);
    const retired = updated.at(-1)!.card;
    expect(cardText(retired)).toContain('A new decision round has been posted below');
    expect(cardText(retired)).not.toContain('Round 2 secret');
    expect(callbackButtons(retired)).toHaveLength(0);
    expect(linkButtons(retired)).toHaveLength(0);
  });

  it('重发失败：保留旧卡记录不写空占位，重试与后续同步沿用同一幂等 uuid 并在成功后收起旧卡', async () => {
    const attempts: string[] = [];
    let failSend = false;
    service.close();
    const base = makeService();
    const deps = (base as any).deps;
    base.close();
    service = new DecisionBoardService({ ...deps, cards: { ...deps.cards, sendCard: async (chatId: string, card: string, uuid: string) => {
      attempts.push(uuid);
      if (failSend) throw new Error('network timeout');
      return deps.cards.sendCard(chatId, card, uuid);
    } } });
    (service.cards as any).deps.retryDelays = [10, 10];

    const seq = await addDecide();
    await service.cli({ action: 'set', ref: String(seq), fields: { state: 'active' } }, { sessionId: 's' });
    await service.cardsIdle();
    const updatesBeforeReenter = updated.length;

    failSend = true;
    await service.cli({ action: 'set', ref: String(seq), fields: { state: 'decide', question: '第二轮？' } }, { sessionId: 's' });
    await service.cardsIdle();
    // 失败时旧卡记录保留且未提前收起
    expect(sent).toHaveLength(1);
    expect(service.store().getCard(APP, seq)?.messageId).toBe('om_card_1');
    expect(updated).toHaveLength(updatesBeforeReenter);

    // 恢复网络后，一次无关进展更新应继承 reenter；沿用同一个 uuid 回放后还要 PATCH 到最新内容
    failSend = false;
    await service.cli({ action: 'set', ref: String(seq), fields: { progress: '补充进展' } }, { sessionId: 's' });
    await service.cardsIdle();
    expect(sent.map(s => s.messageId)).toEqual(['om_card_1', 'om_card_2']);
    expect(attempts).toHaveLength(3);
    expect(attempts[2]).toBe(attempts[1]);
    expect(updated.at(-1)!.messageId).toBe('om_card_1');
    expect(cardText(updated.at(-1)!.card)).toContain('已发起新一轮拍板，见下方');
    service.cards!.stop();
  });

  it('进程重启对账：按持久化 stateAt > createdAt 补发新一轮卡片，重复对账不重发', async () => {
    const seq = await addDecide();
    await service.cli({ action: 'set', ref: String(seq), fields: { state: 'active' } }, { sessionId: 's' });
    await service.cardsIdle();
    const cardBefore = service.store().getCard(APP, seq)!;

    // 模拟重入待拍板时发卡失败后进程重启（时间推进使 stateAt > rec.createdAt）
    sendImpl = async () => { throw new Error('crash before send'); };
    service.store().updateItem(APP, seq, { state: 'decide', question: '重启后补发' }, 's', cardBefore.createdAt + 1_000);
    service.cards!.stop();
    service.close();

    sendImpl = async () => {};
    service = makeService();
    await service.reconcileCards();
    await service.reconcileCards();
    expect(sent.map(s => s.messageId)).toEqual(['om_card_1', 'om_card_2']);
    expect(service.store().getCard(APP, seq)?.messageId).toBe('om_card_2');
    expect(updated.at(-1)!.messageId).toBe('om_card_1');
    expect(cardText(updated.at(-1)!.card)).toContain('已发起新一轮拍板，见下方');
  });

  it('收起旧卡失败不影响新卡落库；误点旧卡（即使同选项指纹）仍被 messageId 拦截并返回无按钮折叠卡', async () => {
    const seq = await addDecide();
    const round1Card = sent[0]!.card;
    await service.cli({ action: 'set', ref: String(seq), fields: { state: 'active' } }, { sessionId: 's' });
    await service.cardsIdle();

    // 模拟旧卡超 14 天无法 PATCH
    updateImpl = async messageId => { if (messageId === 'om_card_1') throw new GoneError('expired'); };
    await service.cli({ action: 'set', ref: String(seq), fields: { state: 'decide' } }, { sessionId: 's' });
    await service.cardsIdle();

    expect(sent.map(s => s.messageId)).toEqual(['om_card_1', 'om_card_2']);
    expect(service.store().getCard(APP, seq)?.messageId).toBe('om_card_2');

    // 即使第二轮与第一轮选项指纹完全相同，点旧卡 om_card_1 仍被拒写
    const res = click(round1Card, { key: 'A', messageId: 'om_card_1' });
    expect(res.toast!.type).toBe('warning');
    expect(res.toast!.content).toContain('过期');
    expect(res.toast!.content).not.toContain('管家群');
    expect(callbackButtons(res.card)).toHaveLength(0);
    expect(linkButtons(res.card)).toHaveLength(0);
    expect(cardText(res.card)).toContain('已发起新一轮拍板，见下方');
    expect(service.store().listBatches(APP)).toHaveLength(0);
  });

  it('发送窗口竞态：新卡未落库时，点旧卡（即使同选项指纹）被跨轮拦截；抢先点新卡被放行且不被误收起', async () => {
    const seq = await addDecide();
    const round1Card = sent[0]!.card;
    await service.cli({ action: 'set', ref: String(seq), fields: { state: 'active' } }, { sessionId: 's' });
    await service.cardsIdle();

    let releaseSend!: () => void;
    let inFlightCard: any;
    service.close();
    const base = makeService();
    const deps = (base as any).deps;
    base.close();
    service = new DecisionBoardService({ ...deps, cards: { ...deps.cards, sendCard: async (chatId: string, card: string, uuid: string) => {
      inFlightCard = JSON.parse(card);
      await new Promise<void>(resolve => { releaseSend = resolve; });
      const messageId = `om_card_${sent.length + 1}`;
      sent.push({ chatId, card: inFlightCard, messageId, uuid });
      return messageId;
    } } });

    // 第二轮保持完全相同的选项与问题（askKey 相同），但新卡尚在 sendCard 飞行中、未写 putCard
    await service.cli({ action: 'set', ref: String(seq), fields: { state: 'decide' } }, { sessionId: 's' });
    await new Promise(r => setTimeout(r, 0));
    expect(inFlightCard).toBeDefined();
    expect(service.store().getCard(APP, seq)?.messageId).toBe('om_card_1');

    // Half A：点第一轮旧卡 om_card_1，必须按轮次拒绝并收起，绝不能写入第二轮
    const oldClick = click(round1Card, { key: 'A', messageId: 'om_card_1' });
    expect(oldClick.toast!.type).toBe('warning');
    expect(oldClick.toast!.content).toContain('过期');
    expect(callbackButtons(oldClick.card)).toHaveLength(0);
    expect(cardText(oldClick.card)).toContain('已发起新一轮拍板，见下方');
    expect(service.store().listBatches(APP)).toHaveLength(0);

    // Half B：用户在新卡 om_card_2 刚到达客户端、putCard 尚未落库时抢先点击新卡，必须放行
    const newClick = click(inFlightCard, { key: 'A', messageId: 'om_card_2' });
    expect(newClick.toast!.type).toBe('success');
    expect(newClick.deliver).toBeDefined();
    expect(cardText(newClick.card)).toContain('正在交给管家');
    expect(service.store().listBatches(APP)).toHaveLength(1);

    // 放行 sendCard 与 deliver，确认新卡落库、旧卡收起、且最终状态刷新到新卡
    releaseSend();
    await newClick.deliver!();
    await service.cardsIdle();
    expect(service.store().getCard(APP, seq)?.messageId).toBe('om_card_2');
    expect(updated.some(u => u.messageId === 'om_card_1' && cardText(u.card).includes('已发起新一轮拍板，见下方'))).toBe(true);
    expect(updated.some(u => u.messageId === 'om_card_2' && cardText(u.card).includes('已交给管家'))).toBe(true);
  });

  it('阻塞 PATCH 期间连续切换状态（active → decide → active → decide）：排队同步只重发一张新卡', async () => {
    const seq = await addDecide();
    let releasePatch!: () => void;
    let blockedOnce = false;
    updateImpl = async messageId => {
      if (!blockedOnce && messageId === 'om_card_1') {
        blockedOnce = true;
        await new Promise<void>(resolve => { releasePatch = resolve; });
      }
    };

    // 触发 active 的原地 PATCH 并阻塞
    await service.cli({ action: 'set', ref: String(seq), fields: { state: 'active' } }, { sessionId: 's' });
    await new Promise(r => setTimeout(r, 0));
    expect(blockedOnce).toBe(true);

    // 在 PATCH 阻塞期间连续切换多轮，最终停在第三轮 decide
    await service.cli({ action: 'set', ref: String(seq), fields: { state: 'decide', question: '第二轮' } }, { sessionId: 's' });
    await service.cli({ action: 'set', ref: String(seq), fields: { state: 'active' } }, { sessionId: 's' });
    await service.cli({ action: 'set', ref: String(seq), fields: { state: 'decide', question: '第三轮' } }, { sessionId: 's' });

    releasePatch();
    await service.cardsIdle();

    expect(sent.map(s => s.messageId)).toEqual(['om_card_1', 'om_card_2']);
    expect(cardText(sent[1]!.card)).toContain('第三轮');
    expect(service.store().getCard(APP, seq)?.messageId).toBe('om_card_2');
    expect(updated.filter(u => u.messageId === 'om_card_1').at(-1)!.card.header?.template).toBe('grey');
  });

  it('同毫秒跨轮切换后重启对账：依靠单调轮次标识补发新卡，不依赖时间戳递增', async () => {
    const seq = await addDecide();
    const cardBefore = service.store().getCard(APP, seq)!;
    // 与 cardBefore.createdAt 处于完全同一毫秒完成 decide → active → decide，且未发新卡即重启
    service.store().updateItem(APP, seq, { state: 'active' }, 's', cardBefore.createdAt);
    service.store().updateItem(APP, seq, { state: 'decide', question: '同毫秒第二轮' }, 's', cardBefore.createdAt);
    expect(service.store().getItem(APP, seq)!.stateAt).toBe(cardBefore.createdAt);
    service.close();

    service = makeService();
    await service.reconcileCards();
    await service.reconcileCards();
    expect(sent.map(s => s.messageId)).toEqual(['om_card_1', 'om_card_2']);
    expect(cardText(sent[1]!.card)).toContain('同毫秒第二轮');
    expect(updated.at(-1)!.messageId).toBe('om_card_1');
    expect(cardText(updated.at(-1)!.card)).toContain('已发起新一轮拍板，见下方');
  });

  it('换群：仅改管家群配置不主动发卡；改选项触发换群发卡失败后，重启 reconcile 沿用同一 uuid 补发并收起旧卡', async () => {
    const attempts: string[] = [];
    let failSend = false;
    service.close();
    const base = makeService();
    const deps = (base as any).deps;
    base.close();
    const makeTracked = () => new DecisionBoardService({ ...deps, cards: { ...deps.cards, sendCard: async (chatId: string, card: string, uuid: string) => {
      attempts.push(uuid);
      if (failSend) throw new Error('network timeout');
      return deps.cards.sendCard(chatId, card, uuid);
    } } });
    service = makeTracked();

    const seq = await addDecide();
    steward = { enabled: true, chatId: 'oc_new' };

    // 仅改管家群后只改进展或执行启动对账，不主动往新群发卡
    await service.cli({ action: 'set', ref: String(seq), fields: { progress: '仅改配置后的进展' } }, { sessionId: 's' });
    await service.cardsIdle();
    await service.reconcileCards();
    expect(sent).toHaveLength(1);
    expect(service.store().getCard(APP, seq)?.chatId).toBe('oc_steward');

    // 同轮内改选项触发换群发卡，但首次发送失败
    failSend = true;
    await service.cli({ action: 'set', ref: String(seq), options: ['A=合', 'B=不合', 'C=拆'] }, { sessionId: 's' });
    await service.cardsIdle();
    expect(sent).toHaveLength(1);
    expect(service.store().getCard(APP, seq)?.messageId).toBe('om_card_1');
    expect(service.store().getCard(APP, seq)?.pendingChatId).toBe('oc_new');

    // 进程重启后 reconcileCards（create: false）应补发到 oc_new，沿用同一 uuid，并收起旧群卡片
    service.cards!.stop();
    service.close();
    failSend = false;
    service = makeTracked();
    await service.reconcileCards();
    expect(sent.map(s => [s.chatId, s.messageId])).toEqual([['oc_steward', 'om_card_1'], ['oc_new', 'om_card_2']]);
    expect(attempts).toHaveLength(3);
    expect(attempts[2]).toBe(attempts[1]);
    expect(service.store().getCard(APP, seq)?.pendingChatId).toBeUndefined();
    const oldCard = updated.filter(u => u.messageId === 'om_card_1').at(-1)!.card;
    expect(cardText(oldCard)).toContain('管家群换了');
    expect(cardText(oldCard)).not.toContain('已发起新一轮拍板，见下方');
  });

  it('旧卡点击收起文案按原因区分：换群提示已移至新群，同轮失效替换给通用过期提示，不误导「见下方」', async () => {
    const seq = await addDecide();
    const round1Card = sent[0]!.card;

    // 1. 同轮因卡片失效（isCardGone）替换出 om_card_2 后，点旧卡 om_card_1
    updateImpl = async messageId => { if (messageId === 'om_card_1') throw new GoneError('gone'); };
    await service.cli({ action: 'set', ref: String(seq), options: ['A=合', 'B=再等'] }, { sessionId: 's' });
    await service.cardsIdle();
    expect(sent.map(s => s.messageId)).toEqual(['om_card_1', 'om_card_2']);
    const goneClick = click(round1Card, { key: 'A', messageId: 'om_card_1' });
    expect(goneClick.toast!.type).toBe('warning');
    expect(callbackButtons(goneClick.card)).toHaveLength(0);
    expect(linkButtons(goneClick.card)).toHaveLength(0);
    expect(cardText(goneClick.card)).toContain('这张卡片已过期');
    expect(cardText(goneClick.card)).not.toContain('已发起新一轮拍板，见下方');

    // 2. 换群到 oc_new 后，点旧群 om_card_2
    updateImpl = async () => {};
    const oldGroupCard = sent[1]!.card;
    steward = { enabled: true, chatId: 'oc_new' };
    await service.cli({ action: 'set', ref: String(seq), options: ['A=合', 'B=再等等'] }, { sessionId: 's' });
    await service.cardsIdle();
    const movedClick = click(oldGroupCard, { key: 'A', messageId: 'om_card_2' });
    expect(movedClick.toast!.type).toBe('warning');
    expect(callbackButtons(movedClick.card)).toHaveLength(0);
    expect(cardText(movedClick.card)).toContain('管家群换了');
    expect(cardText(movedClick.card)).not.toContain('已发起新一轮拍板，见下方');
  });

  it('同毫秒跨轮 + 同选项 + 上一轮存在未处理决定：新一轮卡片不串显旧决定，点击同选项不误去重', async () => {
    const sameMs = 1_800_000_000_000;
    const { item } = service.store().addItem(APP, {
      title: '同毫秒决定隔离', summary: '现状', question: '合不合？',
      options: [{ key: 'A', label: '合' }, { key: 'B', label: '不合' }],
      noChatReason: 'test',
    }, 's', sameMs);
    const seq = item.seq;
    await service.cards!.sync(seq, { create: true });
    await service.cardsIdle();
    expect(sent).toHaveLength(1);

    // 第一轮在同一毫秒提交选项 A 且保持未处理（handledAt 为空）
    service.store().submitCard(APP, {
      seq, choice: 'A', text: '', submitter: 'owner', nonce: 'r1-card', verify: () => {},
    }, sameMs);

    // 同一毫秒内完成 decide → active → decide（问题和选项完全不变）
    service.store().updateItem(APP, seq, { state: 'active' }, 's', sameMs);
    service.store().updateItem(APP, seq, { state: 'decide' }, 's', sameMs);
    await service.cards!.sync(seq, { create: true });
    await service.cardsIdle();

    expect(sent.map(s => s.messageId)).toEqual(['om_card_1', 'om_card_2']);
    // 第二轮卡片不得串显第一轮的「已选 A」
    expect(cardText(sent[1]!.card)).not.toContain('已选');

    // 在第二轮新卡上点击相同选项 A，必须新建批次 #2，不得命中第一轮未处理决定的去重分支
    const res = click(sent[1]!.card, { key: 'A', messageId: 'om_card_2' });
    expect(res.toast!.type).toBe('success');
    expect(res.toast!.content).not.toContain('已经交给管家');
    expect(service.store().listBatches(APP)).toHaveLength(2);
  });

  it('换群发送结果未知后目标再变更：先找回并退休中间卡，再收敛到最终群', async () => {
    let failSend = false;
    service.close();
    const base = makeService();
    const deps = (base as any).deps;
    base.close();
    const makeTracked = () => new DecisionBoardService({ ...deps, cards: { ...deps.cards, sendCard: async (chatId: string, card: string, uuid: string) => {
      if (failSend) throw new Error('network timeout');
      return deps.cards.sendCard(chatId, card, uuid);
    } } });
    service = makeTracked();

    // 场景 1：A → B 结果未知 → 改群 C；先按原 uuid 对齐 B，再补发 C，B 不留可点孤儿卡
    const seq1 = await addDecide();
    steward = { enabled: true, chatId: 'oc_b' };
    failSend = true;
    await service.cli({ action: 'set', ref: String(seq1), options: ['A=合', 'B=拆'] }, { sessionId: 's' });
    await service.cardsIdle();
    expect(service.store().getCard(APP, seq1)?.pendingChatId).toBe('oc_b');

    steward = { enabled: true, chatId: 'oc_c' };
    failSend = false;
    service.cards!.stop();
    await service.reconcileCards();
    expect(sent.map(s => [s.chatId, s.messageId])).toEqual([
      ['oc_steward', 'om_card_1'], ['oc_b', 'om_card_2'], ['oc_c', 'om_card_3'],
    ]);
    expect(service.store().getCard(APP, seq1)?.chatId).toBe('oc_c');
    expect(service.store().getCard(APP, seq1)?.pendingChatId).toBeUndefined();
    expect(cardText(updated.filter(u => u.messageId === 'om_card_1').at(-1)!.card)).toContain('管家群换了');
    expect(callbackButtons(updated.filter(u => u.messageId === 'om_card_2').at(-1)!.card)).toHaveLength(0);

    // 场景 2：C → D 结果未知后切回 C；同样先找回并退休 D，再恢复原群活卡
    steward = { enabled: true, chatId: 'oc_d' };
    failSend = true;
    await service.cli({ action: 'set', ref: String(seq1), options: ['A=合', 'B=拆', 'C=等'] }, { sessionId: 's' });
    await service.cardsIdle();
    expect(service.store().getCard(APP, seq1)?.pendingChatId).toBe('oc_d');

    steward = { enabled: true, chatId: 'oc_c' };
    failSend = false;
    service.cards!.stop();
    await service.reconcileCards();
    expect(sent.map(s => s.chatId)).toEqual(['oc_steward', 'oc_b', 'oc_c', 'oc_d', 'oc_c']);
    expect(service.store().getCard(APP, seq1)?.chatId).toBe('oc_c');
    expect(service.store().getCard(APP, seq1)?.pendingChatId).toBeUndefined();
    expect(callbackButtons(updated.filter(u => u.messageId === 'om_card_4').at(-1)!.card)).toHaveLength(0);
  });

  it('旧库历史卡：无法确认为当前轮的旧按钮保守拒绝；确认为当前轮刷新后回填 round，后续同毫秒跨轮可正常重发', async () => {
    const sameMs = 1_800_000_000_000;
    const { item } = service.store().addItem(APP, {
      title: '旧库历史卡', summary: '现状', question: '定不定？',
      options: [{ key: 'A', label: '定' }, { key: 'B', label: '不定' }],
      noChatReason: 'test',
    }, 's', sameMs);
    const seq = item.seq;
    // 模拟旧构建迁移后 board_cards 存在 round 为 NULL 的历史卡片，且 createdAt 与 stateAt 同毫秒
    service.store().putCard(APP, { seq, chatId: 'oc_steward', messageId: 'om_legacy', hash: 'legacy_hash' }, sameMs);
    expect(service.store().getCard(APP, seq)?.round).toBeUndefined();

    // 构造不含 round/chat 的旧构建按钮回调
    const ask = pickButtons(service.cards!.render(seq)!.card)[0].behaviors[0].value.ask;
    const legacyValue = { action: DECISION_CARD_ACTION_PICK, app: APP, seq: String(seq), ask, key: 'A' };

    // 缺少 messageId 且无 round 的旧按钮保守拒绝
    const noMsgClick = service.cardClick({ operatorOpenId: OWNER, value: legacyValue });
    expect(noMsgClick.toast!.type).toBe('warning');
    expect(service.store().listBatches(APP)).toHaveLength(0);

    // reconcile 确认为当前轮并成功刷新后，原地补齐 round 且不重发新卡
    await service.reconcileCards();
    expect(sent).toHaveLength(0);
    const refreshedLegacy = updated.at(-1)!;
    expect(refreshedLegacy.messageId).toBe('om_legacy');
    const backfilledRound = service.store().getCard(APP, seq)?.round;
    expect(backfilledRound).toBe(service.store().stateRound(APP, seq));

    // createdAt === stateAt：即使已回填 round，延迟到达的原始无 round 旧按钮仍被拒绝，且不会把活卡误收起
    const delayedOldClick = service.cardClick({ operatorOpenId: OWNER, value: legacyValue, messageId: 'om_legacy' });
    expect(delayedOldClick.toast!.type).toBe('warning');
    expect(service.store().listBatches(APP)).toHaveLength(0);
    expect(pickButtons(delayedOldClick.card)).toHaveLength(2);
    expect(cardText(delayedOldClick.card)).not.toContain('已过期');

    // 同一消息刷新后的新版按钮携带正确 round，可正常提交
    const freshClick = click(refreshedLegacy.card, { key: 'A', messageId: 'om_legacy' });
    expect(freshClick.toast!.type).toBe('success');
    expect(service.store().listBatches(APP)).toHaveLength(1);

    // 回填 round 后，即使在同一毫秒发生 decide → active → decide，reconcile 也能识别跨轮并重发新卡
    service.store().updateItem(APP, seq, { state: 'active' }, 's', sameMs);
    service.store().updateItem(APP, seq, { state: 'decide' }, 's', sameMs);
    await service.reconcileCards();
    expect(sent.map(s => s.messageId)).toEqual(['om_card_1']);
    expect(service.store().getCard(APP, seq)?.messageId).toBe('om_card_1');
    expect(cardText(updated.filter(u => u.messageId === 'om_legacy').at(-1)!.card)).toContain('已发起新一轮拍板，见下方');

    // 历史卡 createdAt > stateAt：正常同轮旧按钮（无 round）仍可正常提交
    const { item: item2 } = service.store().addItem(APP, {
      title: '旧库历史卡2', summary: '现状', question: '定不定？',
      options: [{ key: 'A', label: '定' }, { key: 'B', label: '不定' }],
      noChatReason: 'test',
    }, 's', sameMs);
    service.store().putCard(APP, { seq: item2.seq, chatId: 'oc_steward', messageId: 'om_legacy_2', hash: 'legacy_hash_2' }, sameMs + 10);
    const ask2 = pickButtons(service.cards!.render(item2.seq)!.card)[0].behaviors[0].value.ask;
    const legacyOk = service.cardClick({
      operatorOpenId: OWNER,
      value: { action: DECISION_CARD_ACTION_PICK, app: APP, seq: String(item2.seq), ask: ask2, key: 'A' },
      messageId: 'om_legacy_2',
    });
    expect(legacyOk.toast!.type).toBe('success');
    expect(service.store().listBatches(APP)).toHaveLength(2);
  });
});

describe('发送响应丢失与配置竞态', () => {
  it('首轮占位发送已受理但响应丢失后跨轮：原 uuid 回放后强制对齐，旧物理卡不冒充新轮活卡', async () => {
    const transport = useReplayingCardTransport();
    const release = transport.dropNextResponse();
    const res = await service.cli({
      action: 'add', title: '跨轮响应丢失', fields: { question: '第一轮怎么定？' },
      options: ['A=方案一', 'B=方案二'], noChat: 'test',
    }, { sessionId: 's' }) as { item: { seq: number } };
    const seq = res.item.seq;
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(transport.attempts).toHaveLength(1);

    await service.cli({ action: 'set', ref: String(seq), fields: { state: 'active' } }, { sessionId: 's' });
    await service.cli({
      action: 'set', ref: String(seq), fields: { state: 'decide', question: '第二轮怎么定？' },
    }, { sessionId: 's' });
    release();
    await service.cardsIdle();
    await service.reconcileCards();

    const rec = service.store().getCard(APP, seq)!;
    const live = transport.byMessageId.get(rec.messageId)!;
    expect(live.card).toEqual(service.cards!.render(seq)!.card);
    expect(click(live.card, { key: 'A', messageId: rec.messageId }).toast?.type).toBe('success');
  });

  it('首轮占位发送响应丢失后同轮改选项：沿用原 uuid 回放后强制刷新，物理卡可点新选项', async () => {
    const transport = useReplayingCardTransport();
    const release = transport.dropNextResponse();
    const res = await service.cli({
      action: 'add', title: '同轮内容响应丢失', fields: { question: '选哪个？' },
      options: ['A=方案一', 'B=方案二'], noChat: 'test',
    }, { sessionId: 's' }) as { item: { seq: number } };
    const seq = res.item.seq;
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(transport.attempts).toHaveLength(1);

    await service.cli({ action: 'set', ref: String(seq), options: ['A=方案一', 'B=方案二', 'C=方案三'] }, { sessionId: 's' });
    release();
    await service.cardsIdle();
    await service.reconcileCards();

    const rec = service.store().getCard(APP, seq)!;
    const live = transport.byMessageId.get(rec.messageId)!;
    expect(pickButtons(live.card).map(button => button.behaviors[0].value.key)).toEqual(['A', 'B', 'C']);
    expect(live.card).toEqual(service.cards!.render(seq)!.card);
    expect(click(live.card, { key: 'C', messageId: rec.messageId }).toast?.type).toBe('success');
  });

  it('替换新卡发送响应丢失后同轮改选项：替换路径也不会把旧内容登记成最新 hash', async () => {
    const seq = await addDecide();
    await service.cli({ action: 'set', ref: String(seq), fields: { state: 'active' } }, { sessionId: 's' });
    await service.cardsIdle();
    const transport = useReplayingCardTransport();
    const release = transport.dropNextResponse();

    await service.cli({
      action: 'set', ref: String(seq), fields: { state: 'decide', question: '第二轮选哪个？' },
    }, { sessionId: 's' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(transport.attempts).toHaveLength(1);
    await service.cli({ action: 'set', ref: String(seq), options: ['A=方案一', 'B=方案二', 'C=方案三'] }, { sessionId: 's' });
    release();
    await service.cardsIdle();
    await service.reconcileCards();

    const rec = service.store().getCard(APP, seq)!;
    const live = transport.byMessageId.get(rec.messageId)!;
    expect(pickButtons(live.card).map(button => button.behaviors[0].value.key)).toEqual(['A', 'B', 'C']);
    expect(live.card).toEqual(service.cards!.render(seq)!.card);
    expect(click(live.card, { key: 'C', messageId: rec.messageId }).toast?.type).toBe('success');
  });

  it('首轮发送结果未知后离开待拍板：重启沿用持久 uuid 找回并退休实体卡', async () => {
    const transport = useReplayingCardTransport();
    const release = transport.dropNextResponse();
    const res = await service.cli({
      action: 'add', title: '响应丢失后结束', fields: { question: '要选吗？' },
      options: ['A=方案一', 'B=方案二'], noChat: 'test',
    }, { sessionId: 's' }) as { item: { seq: number } };
    const seq = res.item.seq;
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(transport.attempts).toHaveLength(1);

    // 直接写存储模拟另一入口完成状态变更，不额外排一次卡片同步；首次发送失败后就重启。
    service.store().updateItem(APP, seq, { state: 'active' }, 's');
    release();
    await service.cardsIdle();
    transport.restart();
    await service.reconcileCards();
    await service.reconcileCards();

    const physical = transport.byMessageId.get('om_card_1')!;
    expect(callbackButtons(physical.card)).toHaveLength(0);
    expect(service.store().getCard(APP, seq)?.messageId).toBe('om_card_1');
    expect(service.store().getCard(APP, seq)?.sendUuid).toBeUndefined();
    expect(transport.attempts.map(attempt => attempt.uuid)).toEqual([transport.attempts[0]!.uuid, transport.attempts[0]!.uuid]);
  });

  it('退休卡延迟 PATCH 失败：未确认标记跨重启驱动重试，成功后对账不再重复 PATCH', async () => {
    const seq = await addDecide();
    const originalMessageId = sent[0]!.messageId;
    setDecisionCardService(service);
    steward = { enabled: true, chatId: 'oc_b' };
    (service.cards as any).deps.retryDelays = [];
    const value = pickButtons(sent[0]!.card)[0]!.behaviors[0].value;
    const out = await handleDecisionCardAction({
      operator: { open_id: OWNER, union_id: 'on_owner' }, action: { value },
      context: { open_message_id: originalMessageId },
    } as any, APP);
    expect(out.afterAck).toBeUndefined();
    expect(callbackButtons(out.card.data)).toHaveLength(0);

    updateImpl = async () => { throw new Error('deferred PATCH failed'); };
    await out.afterCardPatch(false);
    await service.cardsIdle();
    service.close();
    service = makeService();
    (service.cards as any).deps.retryDelays = [];
    setDecisionCardService(service);

    updated.length = 0;
    updateImpl = async () => {};
    await service.reconcileCards();
    expect(updated.map(entry => entry.messageId)).toEqual([originalMessageId]);
    expect(callbackButtons(updated[0]!.card)).toHaveLength(0);
    await service.reconcileCards();
    expect(updated).toHaveLength(1);
  });

  it('退休卡 PATCH 确认成功：对应 token 清除，对账不重复写，切回原群仍能恢复', async () => {
    const seq = await addDecide();
    const originalMessageId = sent[0]!.messageId;
    setDecisionCardService(service);
    steward = { enabled: true, chatId: 'oc_b' };
    const value = pickButtons(sent[0]!.card)[0]!.behaviors[0].value;
    const out = await handleDecisionCardAction({
      operator: { open_id: OWNER, union_id: 'on_owner' }, action: { value },
      context: { open_message_id: originalMessageId },
    } as any, APP);

    sent[0]!.card = out.card.data;
    await out.afterCardPatch(true);
    expect(service.store().getCard(APP, seq)?.renderToken).toBeUndefined();
    updated.length = 0;
    await service.reconcileCards();
    expect(updated).toHaveLength(0);

    steward = { enabled: true, chatId: 'oc_steward' };
    await service.reconcileCards();
    expect(updated.map(entry => entry.messageId)).toEqual([originalMessageId]);
    expect(pickButtons(updated[0]!.card)).toHaveLength(2);
  });

  it('同 hash 的 A → B → A → B：迟到旧确认不能清掉新一代 renderToken', async () => {
    const seq = await addDecide();
    const originalMessageId = sent[0]!.messageId;
    const originalValue = pickButtons(sent[0]!.card)[0]!.behaviors[0].value;
    setDecisionCardService(service);
    const request = () => handleDecisionCardAction({
      operator: { open_id: OWNER, union_id: 'on_owner' }, action: { value: originalValue },
      context: { open_message_id: originalMessageId },
    } as any, APP);

    steward = { enabled: true, chatId: 'oc_b' };
    const first = await request();
    steward = { enabled: true, chatId: 'oc_steward' };
    await service.reconcileCards();
    expect(service.store().getCard(APP, seq)?.renderToken).toBeUndefined();

    steward = { enabled: true, chatId: 'oc_b' };
    const second = await request();
    expect(second.card.data).toEqual(first.card.data);
    (service.cards as any).deps.retryDelays = [];
    updateImpl = async () => { throw new Error('second deferred PATCH failed'); };
    await second.afterCardPatch(false);
    await service.cardsIdle();
    // 第一次回调迟到的成功确认，不得把第二次同内容请求的 token 清掉。
    await first.afterCardPatch(true);

    service.close();
    service = makeService();
    (service.cards as any).deps.retryDelays = [];
    setDecisionCardService(service);
    updated.length = 0;
    updateImpl = async () => {};
    await service.reconcileCards();
    expect(updated.map(entry => entry.messageId)).toEqual([originalMessageId]);
    expect(callbackButtons(updated[0]!.card)).toHaveLength(0);
  });

  it('sendUuid 恢复时实体卡已永久失效：作废旧身份并用新 uuid 另发活卡', async () => {
    const transport = useReplayingCardTransport();
    const release = transport.dropNextResponse();
    const res = await service.cli({
      action: 'add', title: '恢复时旧卡已撤回', fields: { question: '要选吗？' },
      options: ['A=方案一', 'B=方案二'], noChat: 'test',
    }, { sessionId: 's' }) as { item: { seq: number } };
    const seq = res.item.seq;
    await new Promise(resolve => setTimeout(resolve, 0));
    release();
    await service.cardsIdle();

    updateImpl = async messageId => { if (messageId === 'om_card_1') throw new GoneError('gone'); };
    await service.reconcileCards();

    expect(sent.map(entry => entry.messageId)).toEqual(['om_card_1', 'om_card_2']);
    expect(transport.attempts).toHaveLength(3);
    expect(transport.attempts[1]!.uuid).toBe(transport.attempts[0]!.uuid);
    expect(transport.attempts[2]!.uuid).not.toBe(transport.attempts[0]!.uuid);
    expect(service.store().getCard(APP, seq)?.messageId).toBe('om_card_2');
    expect(service.store().getCard(APP, seq)?.sendUuid).toBeUndefined();
    expect(service.store().getCard(APP, seq)?.renderToken).toBeUndefined();
    expect(pickButtons(transport.byMessageId.get('om_card_2')!.card)).toHaveLength(2);
    await service.reconcileCards();
    expect(sent).toHaveLength(2);
  });

  it('跨轮替换发送受理丢失后在恢复前离开 decide：旧卡退休使用中性 replaced 而非提示新一轮在下方 (#5797)', async () => {
    const transport = useReplayingCardTransport();
    const seq = await addDecide();
    expect(sent.map(entry => entry.messageId)).toEqual(['om_card_1']);

    // 离开 decide → 再重新进入 decide 触发跨轮重发，但本次新卡发送响应丢失（服务端已受理生成 om_card_2）
    await service.cli({ action: 'set', ref: String(seq), fields: { state: 'active' } }, { sessionId: 's' });
    await service.cardsIdle();

    const release = transport.dropNextResponse();
    await service.cli({
      action: 'set', ref: String(seq),
      fields: { state: 'decide', question: '第二轮要选吗？' },
      options: ['A=继续', 'B=回滚'],
    }, { sessionId: 's' });
    await new Promise(resolve => setTimeout(resolve, 0));
    release();
    await service.cardsIdle();
    expect(service.store().getCard(APP, seq)?.messageId).toBe('om_card_1');
    expect(service.store().getCard(APP, seq)?.sendUuid).toBeTruthy();

    // 恢复前事项再次离开 decide（变为 active），随后触发重启/对账进入 sendUuid 恢复块
    service.store().updateItem(APP, seq, { state: 'active' });
    await service.reconcileCards();

    expect(service.store().getCard(APP, seq)?.messageId).toBe('om_card_2');
    expect(service.store().getCard(APP, seq)?.sendUuid).toBeUndefined();
    const newCard = transport.byMessageId.get('om_card_2')!.card;
    const oldCard = transport.byMessageId.get('om_card_1')!.card;
    expect(callbackButtons(newCard)).toHaveLength(0);
    expect(callbackButtons(oldCard)).toHaveLength(0);
    // 语义断言：旧卡必须是「replaced」退休形态，而不是「superseded」；不钉具体文案。
    expect(oldCard).toEqual(service.cards!.render(seq, 'replaced')!.card);
    expect(oldCard).not.toEqual(service.cards!.render(seq, 'superseded')!.card);
  });

  it('sendUuid 恢复补发在途时事项离开 decide：发卡返回后复核状态，旧卡用中性 replaced 而非 superseded (#5797)', async () => {
    const transport = useReplayingCardTransport();
    const seq = await addDecide();
    expect(sent.map(entry => entry.messageId)).toEqual(['om_card_1']);

    // 先离开 decide 再重入，产生第二轮；第二轮重发被受理但响应丢失：记录仍指 om_card_1，sendUuid 已落库。
    await service.cli({ action: 'set', ref: String(seq), fields: { state: 'active' } }, { sessionId: 's' });
    await service.cardsIdle();

    const releaseLost = transport.dropNextResponse();
    await service.cli({
      action: 'set', ref: String(seq),
      fields: { state: 'decide', question: '第二轮要选吗？' },
      options: ['A=继续', 'B=回滚'],
    }, { sessionId: 's' });
    await new Promise(resolve => setTimeout(resolve, 0));
    releaseLost();
    await service.cardsIdle();
    expect(service.store().getCard(APP, seq)?.messageId).toBe('om_card_1');
    expect(service.store().getCard(APP, seq)?.sendUuid).toBeTruthy();

    // 恢复补发沿用同一 uuid 回放 om_card_2：在补发请求在途期间把事项改成 active。
    const replayGate = transport.gateReplayNext();
    const reconcile = service.reconcileCards();
    await replayGate.entered;
    service.store().updateItem(APP, seq, { state: 'active' });
    replayGate.release();
    await reconcile;

    expect(service.store().getCard(APP, seq)?.messageId).toBe('om_card_2');
    const oldCard = transport.byMessageId.get('om_card_1')!.card;
    // 语义断言：返回后复核把 superseded 降级为 replaced；不钉具体文案。
    expect(oldCard).toEqual(service.cards!.render(seq, 'replaced')!.card);
    expect(oldCard).not.toEqual(service.cards!.render(seq, 'superseded')!.card);
  });

  it('renderToken 恢复 PATCH 遇永久失效：不再卡死旧 messageId，直接以新身份替换', async () => {
    const seq = await addDecide();
    const originalMessageId = sent[0]!.messageId;
    const oldValue = pickButtons(sent[0]!.card)[0]!.behaviors[0].value;
    await service.cli({ action: 'set', ref: String(seq), options: ['A=合', 'B=不合', 'C=拆开'] }, { sessionId: 's' });
    await service.cardsIdle();
    setDecisionCardService(service);
    const out = await handleDecisionCardAction({
      operator: { open_id: OWNER, union_id: 'on_owner' }, action: { value: oldValue },
      context: { open_message_id: originalMessageId },
    } as any, APP);

    updateImpl = async messageId => { if (messageId === originalMessageId) throw new GoneError('gone'); };
    await out.afterCardPatch(false);
    await service.cardsIdle();

    expect(sent.map(entry => entry.messageId)).toEqual(['om_card_1', 'om_card_2']);
    expect(service.store().getCard(APP, seq)?.messageId).toBe('om_card_2');
    expect(service.store().getCard(APP, seq)?.sendUuid).toBeUndefined();
    expect(service.store().getCard(APP, seq)?.renderToken).toBeUndefined();
    expect(pickButtons(sent[1]!.card).map(button => button.behaviors[0].value.key)).toEqual(['A', 'B', 'C']);
    await service.reconcileCards();
    expect(sent).toHaveLength(2);
  });

  it('A → B 发送在途时配置改到 C：B 成功后仍保留最新 pending，reconcile 续发到 C', async () => {
    const seq = await addDecide();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    sendImpl = () => gate;

    steward = { enabled: true, chatId: 'oc_b' };
    await service.cli({ action: 'set', ref: String(seq), options: ['A=合', 'B=拆'] }, { sessionId: 's' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(service.store().getCard(APP, seq)?.pendingChatId).toBe('oc_b');

    steward = { enabled: true, chatId: 'oc_c' };
    release();
    await service.cardsIdle();
    await service.reconcileCards();

    expect(sent.map(entry => entry.chatId)).toEqual(['oc_steward', 'oc_b', 'oc_c']);
    expect(service.store().getCard(APP, seq)?.chatId).toBe('oc_c');
    expect(service.store().getCard(APP, seq)?.pendingChatId).toBeUndefined();
    const intermediate = updated.filter(entry => entry.messageId === 'om_card_2').at(-1)!;
    expect(callbackButtons(intermediate.card)).toHaveLength(0);
  });

  it('配置临时切到 B 时点击仍登记的 A 卡：退休 hash 落库，切回 A 后 reconcile 恢复按钮', async () => {
    const seq = await addDecide();
    const originalMessageId = sent[0]!.messageId;
    steward = { enabled: true, chatId: 'oc_b' };

    const retired = click(sent[0]!.card, { key: 'A', messageId: originalMessageId });
    expect(callbackButtons(retired.card)).toHaveLength(0);
    expect(service.store().listBatches(APP)).toHaveLength(0);

    steward = { enabled: true, chatId: 'oc_steward' };
    updated.length = 0;
    await service.reconcileCards();

    expect(updated.map(entry => entry.messageId)).toEqual([originalMessageId]);
    expect(pickButtons(updated[0]!.card).map(button => button.behaviors[0].value.key)).toEqual(['A', 'B']);
  });

  it('普通跨轮首发在途离开 decide（直接改库）：旧卡退休改用中性 replaced，新卡立即对齐收起按钮 (#5830)', async () => {
    const seq = await addDecide();
    expect(sent.map(entry => entry.messageId)).toEqual(['om_card_1']);
    await service.cli({ action: 'set', ref: String(seq), fields: { state: 'active' } }, { sessionId: 's' });
    await service.cardsIdle();

    let enteredSend!: () => void;
    const sendEntered = new Promise<void>(resolve => { enteredSend = resolve; });
    let releaseSend!: () => void;
    const sendGate = new Promise<void>(resolve => { releaseSend = resolve; });
    sendImpl = async () => { enteredSend(); await sendGate; };

    // 第二轮进入 decide，触发普通跨轮首发（非 sendUuid 恢复路径）并在发卡在途挂起。
    const reenter = service.cli({ action: 'set', ref: String(seq), fields: { state: 'decide' } }, { sessionId: 's' });
    await sendEntered;
    // 在途直接写库离开 decide（不额外触发 cli 同步）。
    service.store().updateItem(APP, seq, { state: 'active' });
    releaseSend();
    await reenter;
    await service.cardsIdle();

    expect(sent.map(entry => entry.messageId)).toEqual(['om_card_1', 'om_card_2']);
    const oldCard = updated.filter(entry => entry.messageId === 'om_card_1').at(-1)!.card;
    expect(oldCard).toEqual(service.cards!.render(seq, 'replaced')!.card);
    expect(oldCard).not.toEqual(service.cards!.render(seq, 'superseded')!.card);
    const newCard = updated.filter(entry => entry.messageId === 'om_card_2').at(-1)!.card;
    expect(callbackButtons(newCard)).toHaveLength(0);
    expect(newCard).toEqual(service.cards!.render(seq)!.card);
  });

  it('普通跨轮首发在途经 cli 离开 decide：旧卡退休同样使用 replaced 且不留 superseded 文案 (#5830)', async () => {
    const seq = await addDecide();
    expect(sent.map(entry => entry.messageId)).toEqual(['om_card_1']);
    await service.cli({ action: 'set', ref: String(seq), fields: { state: 'active' } }, { sessionId: 's' });
    await service.cardsIdle();

    let enteredSend!: () => void;
    const sendEntered = new Promise<void>(resolve => { enteredSend = resolve; });
    let releaseSend!: () => void;
    const sendGate = new Promise<void>(resolve => { releaseSend = resolve; });
    sendImpl = async () => { enteredSend(); await sendGate; };

    const reenter = service.cli({ action: 'set', ref: String(seq), fields: { state: 'decide' } }, { sessionId: 's' });
    await sendEntered;
    // 在途经 cli 改回 active（同一 seq 串行链上排队同步）。
    const leaveDecide = service.cli({ action: 'set', ref: String(seq), fields: { state: 'active' } }, { sessionId: 's' });
    releaseSend();
    await Promise.all([reenter, leaveDecide]);
    await service.cardsIdle();

    expect(sent.map(entry => entry.messageId)).toEqual(['om_card_1', 'om_card_2']);
    const oldCard = updated.filter(entry => entry.messageId === 'om_card_1').at(-1)!.card;
    expect(oldCard).toEqual(service.cards!.render(seq, 'replaced')!.card);
    expect(oldCard).not.toEqual(service.cards!.render(seq, 'superseded')!.card);
    const newCardUpdates = updated.filter(entry => entry.messageId === 'om_card_2');
    expect(newCardUpdates).toHaveLength(1);
    expect(callbackButtons(newCardUpdates[0]!.card)).toHaveLength(0);
  });

  it('普通跨轮首发在途双跳 decide→active→decide：对齐卡按钮轮次与落库 round 一致，当前按钮可点 (#5830)', async () => {
    const seq = await addDecide();
    await service.cli({ action: 'set', ref: String(seq), fields: { state: 'active' } }, { sessionId: 's' });
    await service.cardsIdle();

    let enteredSend!: () => void;
    const sendEntered = new Promise<void>(resolve => { enteredSend = resolve; });
    let releaseSend!: () => void;
    const sendGate = new Promise<void>(resolve => { releaseSend = resolve; });
    sendImpl = async () => { enteredSend(); await sendGate; };

    const reenter = service.cli({ action: 'set', ref: String(seq), fields: { state: 'decide' } }, { sessionId: 's' });
    await sendEntered;
    service.store().updateItem(APP, seq, { state: 'active' });
    service.store().updateItem(APP, seq, { state: 'decide' });
    releaseSend();
    await reenter;
    await service.cardsIdle();

    const aligned = updated.filter(entry => entry.messageId === 'om_card_2').at(-1)!.card;
    const btn = pickButtons(aligned)[0]!;
    const buttonRound = btn.behaviors[0].value.round as string;
    expect(callbackButtons(aligned).length).toBeGreaterThan(0);
    const status = service.cards!.cardStatus(seq, 'om_card_2', { round: buttonRound, chatId: 'oc_steward' });
    expect(status).toBe('current');
  });

  it('普通跨轮首发对齐 PATCH 瞬时失败：仍落盘新 messageId 与发送前 hash，下次同步收敛 (#5830)', async () => {
    const seq = await addDecide();
    await service.cli({ action: 'set', ref: String(seq), fields: { state: 'active' } }, { sessionId: 's' });
    await service.cardsIdle();

    let enteredSend!: () => void;
    const sendEntered = new Promise<void>(resolve => { enteredSend = resolve; });
    let releaseSend!: () => void;
    const sendGate = new Promise<void>(resolve => { releaseSend = resolve; });
    sendImpl = async () => { enteredSend(); await sendGate; };
    let alignmentAttempts = 0;
    updateImpl = async messageId => {
      if (messageId === 'om_card_2' && alignmentAttempts === 0) {
        alignmentAttempts += 1;
        throw new Error('transient 500');
      }
      alignmentAttempts += 1;
    };

    const reenter = service.cli({ action: 'set', ref: String(seq), fields: { state: 'decide' } }, { sessionId: 's' });
    await sendEntered;
    service.store().updateItem(APP, seq, { state: 'active' });
    releaseSend();
    await reenter;
    await service.cardsIdle();

    // 对齐 PATCH 失败也必须落盘 messageId（不丢消息句柄），hash 仍是实际发送的发送前卡片（与线上实体一致）。
    const rec = service.store().getCard(APP, seq)!;
    expect(rec.messageId).toBe('om_card_2');
    expect(rec.hash).toBe(decisionCardHash(sent.at(-1)!.card));
    expect(rec.hash).not.toBe(service.cards!.render(seq)!.hash);
    // 下次同步按最新状态收敛：把新卡刷成非待拍板形态，且瞬态失败不触发额外发卡。
    expect(sent.map(e => e.messageId)).toEqual(['om_card_1', 'om_card_2']);
    await service.cards.sync(seq, { create: false });
    await service.cardsIdle();
    const lastOnNew = updated.filter(e => e.messageId === 'om_card_2').at(-1)!.card;
    expect(callbackButtons(lastOnNew)).toHaveLength(0);
  });

  it('普通跨轮首发对齐 PATCH 在途再次跨轮：落库 round 与对齐卡同快照，后续同步补发新卡并退休旧卡 (#5830)', async () => {
    const seq = await addDecide();
    await service.cli({ action: 'set', ref: String(seq), fields: { state: 'active' } }, { sessionId: 's' });
    await service.cardsIdle();

    let enteredSend!: () => void;
    const sendEntered = new Promise<void>(r => { enteredSend = r; });
    let releaseSend!: () => void;
    const sendGate = new Promise<void>(r => { releaseSend = r; });
    sendImpl = async () => { enteredSend(); await sendGate; };

    let enteredPatch!: () => void;
    const patchEntered = new Promise<void>(r => { enteredPatch = r; });
    let releasePatch!: () => void;
    const patchGate = new Promise<void>(r => { releasePatch = r; });
    let patchGated = false;
    updateImpl = async messageId => {
      if (messageId === 'om_card_2' && !patchGated) {
        patchGated = true;
        enteredPatch();
        await patchGate;
      }
    };

    const reenter = service.cli({ action: 'set', ref: String(seq), fields: { state: 'decide' } }, { sessionId: 's' });
    await sendEntered;
    // 发送在途改同轮 question（不新增 state 轮次），制造返回后的对齐 PATCH。
    service.store().updateItem(APP, seq, { question: '在途改了问题吗' });
    releaseSend();
    await patchEntered;
    // 对齐 PATCH 在途再跨一轮 decide→active→decide（第三轮）。
    service.store().updateItem(APP, seq, { state: 'active' });
    service.store().updateItem(APP, seq, { state: 'decide' });
    releasePatch();
    await reenter;
    await service.cardsIdle();

    // 落库 round 必须停在对齐卡所属的第二轮，而不是 PATCH 返回后的第三轮。
    const recAfterPost = service.store().getCard(APP, seq)!;
    expect(recAfterPost.messageId).toBe('om_card_2');
    await service.cards.sync(seq, { create: false });
    await service.cardsIdle();

    expect(sent.map(e => e.messageId)).toEqual(['om_card_1', 'om_card_2', 'om_card_3']);
    expect(service.store().getCard(APP, seq)!.messageId).toBe('om_card_3');
    // om_card_2 作为被顶替的第二轮卡被退休，om_card_1 也已在首轮重发时退休。
    const retired2 = updated.filter(e => e.messageId === 'om_card_2').at(-1)!.card;
    expect(retired2).toEqual(service.cards!.render(seq, 'superseded')!.card);
  });

  it('普通跨轮首发对齐 PATCH 永久失效且仍在 decide：作废死身份并以新 uuid 补发新卡 (#5830)', async () => {
    const seq = await addDecide();
    await service.cli({ action: 'set', ref: String(seq), fields: { state: 'active' } }, { sessionId: 's' });
    await service.cardsIdle();

    let enteredSend!: () => void;
    const sendEntered = new Promise<void>(r => { enteredSend = r; });
    let releaseSend!: () => void;
    const sendGate = new Promise<void>(r => { releaseSend = r; });
    sendImpl = async () => { enteredSend(); await sendGate; };
    updateImpl = async messageId => {
      if (messageId === 'om_card_2') throw new GoneError('gone');
    };

    const reenter = service.cli({ action: 'set', ref: String(seq), fields: { state: 'decide' } }, { sessionId: 's' });
    await sendEntered;
    // 发送在途同轮漂移，触发对齐 PATCH；事项始终留在 decide。
    service.store().updateItem(APP, seq, { question: '在途改了问题吗' });
    releaseSend();
    await reenter;
    await service.cardsIdle();

    expect(sent.map(e => e.messageId)).toEqual(['om_card_1', 'om_card_2', 'om_card_3']);
    const rec = service.store().getCard(APP, seq)!;
    expect(rec.messageId).toBe('om_card_3');
    expect(rec.sendUuid).toBeUndefined();
    // 上一张旧卡仍被正常退休，没有因为失效分支漏掉。
    const oldCard = updated.filter(e => e.messageId === 'om_card_1').at(-1)!.card;
    expect(oldCard).toEqual(service.cards!.render(seq, 'superseded')!.card);
  });

  it('普通跨轮首发对齐 PATCH 永久失效且已离开 decide：退休旧卡并删除失效记录，不补发 (#5830)', async () => {
    const seq = await addDecide();
    await service.cli({ action: 'set', ref: String(seq), fields: { state: 'active' } }, { sessionId: 's' });
    await service.cardsIdle();

    let enteredSend!: () => void;
    const sendEntered = new Promise<void>(r => { enteredSend = r; });
    let releaseSend!: () => void;
    const sendGate = new Promise<void>(r => { releaseSend = r; });
    sendImpl = async () => { enteredSend(); await sendGate; };
    updateImpl = async messageId => {
      if (messageId === 'om_card_2') throw new GoneError('gone');
    };

    const reenter = service.cli({ action: 'set', ref: String(seq), fields: { state: 'decide' } }, { sessionId: 's' });
    await sendEntered;
    // 发送在途直接离开 decide：返回后的对齐 PATCH 对一张已漂移的卡执行并被判永久失效。
    service.store().updateItem(APP, seq, { state: 'active' });
    releaseSend();
    await reenter;
    await service.cardsIdle();

    expect(sent.map(e => e.messageId)).toEqual(['om_card_1', 'om_card_2']);
    expect(service.store().getCard(APP, seq)).toBeUndefined();
    const oldCard = updated.filter(e => e.messageId === 'om_card_1').at(-1)!.card;
    expect(oldCard).toEqual(service.cards!.render(seq, 'replaced')!.card);
  });

  it('退休 PATCH 在途离开 decide：旧卡退休文案收敛为中性 replaced，记录删除且不补发 (#5830)', async () => {
    const seq = await addDecide();
    await service.cli({ action: 'set', ref: String(seq), fields: { state: 'active' } }, { sessionId: 's' });
    await service.cardsIdle();

    let enteredSend!: () => void;
    const sendEntered = new Promise<void>(r => { enteredSend = r; });
    let releaseSend!: () => void;
    const sendGate = new Promise<void>(r => { releaseSend = r; });
    sendImpl = async () => { enteredSend(); await sendGate; };

    let enteredRetire!: () => void;
    const retireEntered = new Promise<void>(r => { enteredRetire = r; });
    let releaseRetire!: () => void;
    const retireGate = new Promise<void>(r => { releaseRetire = r; });
    let retireGated = false;
    updateImpl = async messageId => {
      if (messageId === 'om_card_2') throw new GoneError('gone');
      if (messageId === 'om_card_1' && !retireGated) {
        retireGated = true;
        enteredRetire();
        await retireGate;
      }
    };

    const reenter = service.cli({ action: 'set', ref: String(seq), fields: { state: 'decide' } }, { sessionId: 's' });
    await sendEntered;
    service.store().updateItem(APP, seq, { question: '在途改了问题吗' });
    releaseSend();
    await retireEntered;

    const leave = service.cli({ action: 'set', ref: String(seq), fields: { state: 'active' } }, { sessionId: 's' });
    for (let i = 0; i < 50 && service.store().getItem(APP, seq)?.state !== 'active'; i++) await new Promise(r => setTimeout(r, 10));
    expect(service.store().getItem(APP, seq)?.state).toBe('active');
    releaseRetire();
    await leave;
    await reenter;
    await service.cardsIdle();

    expect(sent.map(e => e.messageId)).toEqual(['om_card_1', 'om_card_2']);
    expect(service.store().getCard(APP, seq)).toBeUndefined();
    const oldCard = updated.filter(e => e.messageId === 'om_card_1').at(-1)!.card;
    expect(oldCard).toEqual(service.cards!.render(seq, 'replaced')!.card);
  });

  it('退休 PATCH 在途换群：永久失效后的补发落到退休结束后的最新群 (#5830)', async () => {
    const seq = await addDecide();
    await service.cli({ action: 'set', ref: String(seq), fields: { state: 'active' } }, { sessionId: 's' });
    await service.cardsIdle();

    let enteredSend!: () => void;
    const sendEntered = new Promise<void>(r => { enteredSend = r; });
    let releaseSend!: () => void;
    const sendGate = new Promise<void>(r => { releaseSend = r; });
    sendImpl = async () => { enteredSend(); await sendGate; };

    let enteredRetire!: () => void;
    const retireEntered = new Promise<void>(r => { enteredRetire = r; });
    let releaseRetire!: () => void;
    const retireGate = new Promise<void>(r => { releaseRetire = r; });
    let retireGated = false;
    updateImpl = async messageId => {
      if (messageId === 'om_card_2') throw new GoneError('gone');
      if (messageId === 'om_card_1' && !retireGated) {
        retireGated = true;
        enteredRetire();
        await retireGate;
      }
    };

    const reenter = service.cli({ action: 'set', ref: String(seq), fields: { state: 'decide' } }, { sessionId: 's' });
    await sendEntered;
    service.store().updateItem(APP, seq, { question: '在途改了问题吗' });
    releaseSend();
    await retireEntered;
    steward = { enabled: true, chatId: 'oc_b' };
    releaseRetire();
    await reenter;
    await service.cardsIdle();

    expect(sent.map(e => e.chatId)).toEqual(['oc_steward', 'oc_steward', 'oc_b']);
    // 留在旧群 oc_steward 的旧卡退休文案收敛为 moved，而不是指向空的 superseded。
    const oldCard = updated.filter(e => e.messageId === 'om_card_1').at(-1)!.card;
    expect(oldCard).toEqual(service.cards!.render(seq, 'moved')!.card);
    expect(oldCard).not.toEqual(service.cards!.render(seq, 'superseded')!.card);
  });

  it('退休在途同时换群并离开 decide：中性 replaced 优先于 moved，旧卡不留空指向 (#5830)', async () => {
    const seq = await addDecide();
    await service.cli({ action: 'set', ref: String(seq), fields: { state: 'active' } }, { sessionId: 's' });
    await service.cardsIdle();

    let enteredSend!: () => void;
    const sendEntered = new Promise<void>(r => { enteredSend = r; });
    let releaseSend!: () => void;
    const sendGate = new Promise<void>(r => { releaseSend = r; });
    sendImpl = async () => { enteredSend(); await sendGate; };

    let enteredRetire!: () => void;
    const retireEntered = new Promise<void>(r => { enteredRetire = r; });
    let releaseRetire!: () => void;
    const retireGate = new Promise<void>(r => { releaseRetire = r; });
    let retireGated = false;
    updateImpl = async messageId => {
      if (messageId === 'om_card_2') throw new GoneError('gone');
      if (messageId === 'om_card_1' && !retireGated) {
        retireGated = true;
        enteredRetire();
        await retireGate;
      }
    };

    const reenter = service.cli({ action: 'set', ref: String(seq), fields: { state: 'decide' } }, { sessionId: 's' });
    await sendEntered;
    service.store().updateItem(APP, seq, { question: '在途改了问题吗' });
    releaseSend();
    await retireEntered;
    // 退休 PATCH 在途同时换群并离开 decide。
    steward = { enabled: true, chatId: 'oc_b' };
    const leave = service.cli({ action: 'set', ref: String(seq), fields: { state: 'active' } }, { sessionId: 's' });
    for (let i = 0; i < 50 && service.store().getItem(APP, seq)?.state !== 'active'; i++) await new Promise(r => setTimeout(r, 10));
    releaseRetire();
    await leave;
    await reenter;
    await service.cardsIdle();

    expect(sent.map(e => e.messageId)).toEqual(['om_card_1', 'om_card_2']);
    expect(service.store().getCard(APP, seq)).toBeUndefined();
    const oldCard = updated.filter(e => e.messageId === 'om_card_1').at(-1)!.card;
    expect(oldCard).toEqual(service.cards!.render(seq, 'replaced')!.card);
  });

  it('退休原因三轮耗尽仍反复漂移：最后补一次始终安全的中性 replaced (#5830)', async () => {
    const seq = await addDecide();
    await service.cli({ action: 'set', ref: String(seq), fields: { state: 'active' } }, { sessionId: 's' });
    await service.cardsIdle();

    let enteredSend!: () => void;
    const sendEntered = new Promise<void>(r => { enteredSend = r; });
    let releaseSend!: () => void;
    const sendGate = new Promise<void>(r => { releaseSend = r; });
    sendImpl = async () => { enteredSend(); await sendGate; };

    // 每次退休 PATCH 落定前翻转状态，制造 superseded/replaced 反复漂移；第 4 次（兜底）不再翻转。
    let retireCalls = 0;
    updateImpl = async messageId => {
      if (messageId === 'om_card_2') throw new GoneError('gone');
      if (messageId === 'om_card_1') {
        retireCalls += 1;
        if (retireCalls <= 3) {
          const cur = service.store().getItem(APP, seq)!.state;
          service.store().updateItem(APP, seq, { state: cur === 'decide' ? 'active' : 'decide' });
        }
      }
    };

    const reenter = service.cli({ action: 'set', ref: String(seq), fields: { state: 'decide' } }, { sessionId: 's' });
    await sendEntered;
    service.store().updateItem(APP, seq, { question: '在途改了问题吗' });
    releaseSend();
    await reenter;
    await service.cardsIdle();

    expect(sent.map(e => e.messageId)).toEqual(['om_card_1', 'om_card_2']);
    // 三轮后状态停在 active（第 3 次翻转 decide→active），gone 分支删记录不补发。
    expect(service.store().getCard(APP, seq)).toBeUndefined();
    const oldCard = updated.filter(e => e.messageId === 'om_card_1').at(-1)!.card;
    expect(oldCard).toEqual(service.cards!.render(seq, 'replaced')!.card);
  });
});

describe('存储迁移', () => {
  it('没有卡片列的旧库：打开时补列，旧数据照常读写', () => {
    const store = DecisionBoardStore.open(dir);
    store.addItem(APP, { title: '旧事项', question: 'q', options: [{ key: 'A', label: 'a' }] });
    store.putCard(APP, { seq: 1, chatId: 'oc_x', messageId: 'om_0', hash: 'h0' });
    store.close();
    const db = openDatabaseSyncOrThrow(join(dir, 'decision-board.sqlite'));
    db.exec('ALTER TABLE board_batches DROP COLUMN source; ALTER TABLE board_decisions DROP COLUMN superseded_by; ALTER TABLE board_cards DROP COLUMN round; ALTER TABLE board_cards DROP COLUMN pending_chat_id; ALTER TABLE board_cards DROP COLUMN send_uuid; ALTER TABLE board_cards DROP COLUMN render_token;');
    db.close();
    const reopened = DecisionBoardStore.open(dir);
    const draft = reopened.putDraft(APP, 1, 'owner', { choice: 'A', baseRev: 1 })!;
    const res = reopened.submit(APP, { author: 'owner', nonce: 'n', items: [{ seq: 1, draftUpdatedAt: draft.updatedAt }] });
    expect(res.batch.source).toBeUndefined();
    expect(reopened.pendingDecisions(APP)).toHaveLength(1);
    expect(reopened.getCard(APP, 1)?.messageId).toBe('om_0');
    expect(reopened.getCard(APP, 1)?.round).toBeUndefined();
    reopened.putCard(APP, { seq: 1, chatId: 'oc_x', messageId: 'om_1', hash: 'h', round: 'e:1', pendingChatId: 'oc_y', sendUuid: 'uuid-1', renderToken: 'render-1' });
    expect(reopened.getCard(APP, 1)).toMatchObject({ messageId: 'om_1', round: 'e:1', pendingChatId: 'oc_y', sendUuid: 'uuid-1', renderToken: 'render-1' });
    reopened.close();
  });
});

describe('真实飞书 wire 请求体预算与降级兜底', () => {
  it('大量反斜杠与 Markdown 转义符号导致双重 JSON 序列化超限时，按真实 wire 字节降级而非漏放', () => {
    const slashBlock = '\\*_~`[]'.repeat(40); // clip 后仍含大量需二次转义的反斜杠与 Markdown 符号
    const options = Array.from({ length: DECISION_CARD_MAX_OPTIONS }, (_, i) => ({
      key: String.fromCharCode(65 + i),
      label: slashBlock,
      effect: slashBlock,
    }));
    const chatId = 'oc_steward';
    const card = buildDecisionCard({
      appId: APP,
      locale: 'zh',
      chatId,
      links: { url: `https://dash.example/board/${APP}/42` },
      item: {
        seq: 42,
        title: '包含大量反斜杠的拍板项',
        state: 'decide',
        summary: slashBlock,
        question: '\\'.repeat(600),
        options,
        recommend: 'A',
        recommendReason: slashBlock,
        rev: 1,
        createdAt: 1,
        updatedAt: 1,
        stateAt: 1,
      },
    });
    expect(pickButtons(card)).toHaveLength(0);
    expect(cardText(card)).toContain('内容太长，卡片放不下');
    expect(linkButtons(card)).toHaveLength(1);
    expect(countCardElements(card)).toBeLessThanOrEqual(180);
    expect(turnReplyCardRequestBytes(JSON.stringify(card), chatId, '0'.repeat(40))).toBeLessThanOrEqual(DECISION_CARD_MAX_BYTES);
  });

  it('仅因双重序列化与 __bm_cb 标记把真实 wire 请求体推过预算（原始 JSON 仍在 24KB 内）时同样降级', () => {
    // 5 个选项 + 600 个反斜杠的问题：原始 JSON 约 17-19KB (< 24KB)，
    // 但经 stampBotmuxCallbackMarkers + 外层 JSON.stringify 后 wire 字节超过 24KB（甚至逼近/超过飞书 30KB 限制）。
    const slashes = '\\'.repeat(200);
    const options = Array.from({ length: 5 }, (_, i) => ({
      key: String.fromCharCode(65 + i),
      label: slashes,
      effect: slashes,
    }));
    const card = buildDecisionCard({
      appId: APP,
      locale: 'en',
      links: { url: `https://dash.example/board/${APP}/43` },
      item: {
        seq: 43,
        title: 'Wire budget boundary',
        state: 'decide',
        summary: slashes,
        question: '\\'.repeat(600),
        options,
        recommend: 'A',
        recommendReason: slashes,
        rev: 1,
        createdAt: 1,
        updatedAt: 1,
        stateAt: 1,
      },
    });
    expect(pickButtons(card)).toHaveLength(0);
    expect(cardText(card)).toContain('Too long for a card');
    expect(countCardElements(card)).toBeLessThanOrEqual(180);
    expect(turnReplyCardRequestBytes(JSON.stringify(card), `oc_${'0'.repeat(128)}`, '0'.repeat(40))).toBeLessThanOrEqual(DECISION_CARD_MAX_BYTES);
  });

  it('超长 appLink / url 与超长 status 历史在 openCard 和 linkOnlyCard 降级路径下均受控兜底', () => {
    const baseItem = {
      seq: 44,
      title: '超长链接测试',
      state: 'decide' as const,
      summary: '摘要',
      question: '要定吗？',
      options: [{ key: 'A', label: '合' }, { key: 'B', label: '不合' }],
      rev: 1,
      createdAt: 1,
      updatedAt: 1,
      stateAt: 1,
    };

    // 1) appLink 超长而 url 正常：超 24KB 预算时降级并裁掉超长 appLink，保留可点击的 url 按钮
    const hugeAppLinkCard = buildDecisionCard({
      appId: APP,
      locale: 'zh',
      chatId: 'oc_steward',
      links: {
        url: `https://dash.example/board/${APP}/44`,
        appLink: `https://applink.feishu.cn/client/web_app/open?x=${'a'.repeat(25_000)}`,
      },
      item: baseItem,
    });
    expect(linkButtons(hugeAppLinkCard)).toHaveLength(1);
    expect(linkButtons(hugeAppLinkCard)[0].behaviors[0].pc_url).toBeUndefined();
    expect(linkButtons(hugeAppLinkCard)[0].behaviors[0].default_url).toBe(`https://dash.example/board/${APP}/44`);
    expect(turnReplyCardRequestBytes(JSON.stringify(hugeAppLinkCard), 'oc_steward', '0'.repeat(40))).toBeLessThanOrEqual(DECISION_CARD_MAX_BYTES);

    // 2) url 本身超长（即使已是 closed 走 linkOnlyCard）：超 24KB 时退回无链接按钮的文本指引，不超 24KB
    const hugeUrlClosedCard = buildDecisionCard({
      appId: APP,
      locale: 'zh',
      chatId: 'oc_steward',
      links: { url: `https://dash.example/board/${APP}/44?pad=${'b'.repeat(25_000)}` },
      item: { ...baseItem, state: 'closed' },
    });
    expect(linkButtons(hugeUrlClosedCard)).toHaveLength(0);
    expect(cardText(hugeUrlClosedCard)).toContain('#44');
    expect(turnReplyCardRequestBytes(JSON.stringify(hugeUrlClosedCard), 'oc_steward', '0'.repeat(40))).toBeLessThanOrEqual(DECISION_CARD_MAX_BYTES);

    // 3) status.supersedes 极长导致 linkOnlyCard 正文膨胀：去掉超长明细但仍守住真实 wire 预算
    const hugeStatusCard = buildDecisionCard({
      appId: APP,
      locale: 'zh',
      chatId: 'oc_steward',
      links: { url: `https://dash.example/board/${APP}/44` },
      item: { ...baseItem, state: 'active' },
      status: {
        decision: { batchId: 999, seq: 44, choice: 'A', text: '', createdAt: 1 },
        batch: { id: 999, author: 'owner', nonce: 'n', delivery: 'delivered', createdAt: 1, source: 'card' },
        choiceLabel: '合',
        supersedes: Array.from({ length: 1_500 }, (_, i) => ({ id: i + 1, source: 'web' as const })),
      },
    });
    expect(countCardElements(hugeStatusCard)).toBeLessThanOrEqual(180);
    expect(turnReplyCardRequestBytes(JSON.stringify(hugeStatusCard), 'oc_steward', '0'.repeat(40))).toBeLessThanOrEqual(DECISION_CARD_MAX_BYTES);
  });
});

describe('并发 patch 与 cardClick noteRendered 竞态保护', () => {
  it('DecisionCards.patch 在途时并发 cardClick noteRendered：旧 patch 不覆盖新 hash/renderToken，且按需收敛刷新', async () => {
    const seq = await addDecide();
    const messageId = sent[0]!.messageId;
    const initialCard = sent[0]!.card;

    let enteredFirstPatch!: () => void;
    const firstPatchEntered = new Promise<void>(r => { enteredFirstPatch = r; });
    let releaseFirstPatch!: () => void;
    const firstPatchGate = new Promise<void>(r => { releaseFirstPatch = r; });

    let enteredSecondPatch!: () => void;
    const secondPatchEntered = new Promise<void>(r => { enteredSecondPatch = r; });
    let releaseSecondPatch!: () => void;
    const secondPatchGate = new Promise<void>(r => { releaseSecondPatch = r; });

    let patchCall = 0;
    updateImpl = async () => {
      patchCall += 1;
      if (patchCall === 1) {
        enteredFirstPatch();
        await firstPatchGate;
      } else if (patchCall === 2) {
        enteredSecondPatch();
        await secondPatchGate;
      }
    };

    // 触发一次普通同轮 PATCH（改 summary，不改选项，让旧卡按钮仍可正常提交）并卡在 updateCard 在途
    const setSync = service.cli({ action: 'set', ref: String(seq), fields: { summary: '后台更新的摘要' } }, { sessionId: 's' });
    await firstPatchEntered;

    // 在途期间 owner 点击卡片选项 A → 同步调用 noteRendered 写入新 hash 与 renderToken
    const clicked = click(initialCard, { key: 'A', messageId });
    expect(clicked.toast?.type).toBe('success');
    expect(clicked.renderToken).toBeTruthy();
    const clickedHash = decisionCardHash(clicked.card);
    const clickedToken = clicked.renderToken!;

    // 放行第一次旧 PATCH，并在第二次收敛 PATCH 落地前断言：旧 PATCH 绝未擦除新 renderToken 和 hash
    releaseFirstPatch();
    await setSync;
    await secondPatchEntered;
    expect(service.store().getCard(APP, seq)).toMatchObject({
      messageId,
      hash: clickedHash,
      renderToken: clickedToken,
    });

    // 放行第二次收敛 PATCH：飞书实体卡最终收敛到包含「已选 A」的最新状态，随后才清除 renderToken
    releaseSecondPatch();
    await service.cardsIdle();
    expect(updated).toHaveLength(2);
    expect(cardText(updated[1]!.card)).toContain('已选 **A 合**');
    const converged = service.store().getCard(APP, seq);
    expect(converged).toMatchObject({ messageId, hash: clickedHash });
    expect(converged?.renderToken).toBeUndefined();
  });

  it('DecisionCards.patch 在途时并发 noteRendered 写入同 hash 新 token：旧 patch 保留新 renderToken 不误清', async () => {
    const seq = await addDecide();
    const messageId = sent[0]!.messageId;
    const oldCard = sent[0]!.card;

    let enteredPatch!: () => void;
    const patchEntered = new Promise<void>(r => { enteredPatch = r; });
    let releasePatch!: () => void;
    const patchGate = new Promise<void>(r => { releasePatch = r; });
    updateImpl = async () => { enteredPatch(); await patchGate; };

    // 改选项触发 PATCH 并在途暂停
    const setSync = service.cli({ action: 'set', ref: String(seq), options: ['A=合', 'B=不合', 'C=拆'] }, { sessionId: 's' });
    await patchEntered;

    // 在途期间点击旧卡（askKey 过期）：cardClick 以最新内容同 hash 调用 noteRendered 产生新 renderToken
    const staleClick = click(oldCard, { key: 'A', messageId });
    expect(staleClick.toast?.type).toBe('warning');
    expect(staleClick.renderToken).toBeTruthy();

    releasePatch();
    await setSync;
    await service.cardsIdle();
    expect(service.store().getCard(APP, seq)?.renderToken).toBe(staleClick.renderToken);
    expect(updated).toHaveLength(1);
  });

  it('DecisionCards.patch 在途时并发 cardClick 已完成 confirmRendered：迟到旧 PATCH 触发收敛刷新避免飞书卡回退', async () => {
    const seq = await addDecide();
    const messageId = sent[0]!.messageId;
    const initialCard = sent[0]!.card;

    let enteredFirstPatch!: () => void;
    const firstPatchEntered = new Promise<void>(r => { enteredFirstPatch = r; });
    let releaseFirstPatch!: () => void;
    const firstPatchGate = new Promise<void>(r => { releaseFirstPatch = r; });
    let calls = 0;
    updateImpl = async () => {
      calls += 1;
      if (calls === 1) {
        enteredFirstPatch();
        await firstPatchGate;
      }
    };

    const setSync = service.cli({ action: 'set', ref: String(seq), fields: { summary: '在途摘要' } }, { sessionId: 's' });
    await firstPatchEntered;

    // 回调先写入 noteRendered 且其延迟 PATCH 先行确认清掉了 renderToken
    const clicked = click(initialCard, { key: 'A', messageId });
    service.cards!.confirmRendered(seq, messageId, clicked.renderToken!);
    expect(service.store().getCard(APP, seq)?.renderToken).toBeUndefined();

    // 旧 PATCH 后发落地：必须识别 live.hash 漂移并补一次收敛 PATCH，确保最新卡片包含「已选 A」
    releaseFirstPatch();
    await setSync;
    await service.cardsIdle();
    expect(updated).toHaveLength(2);
    expect(cardText(updated[1]!.card)).toContain('已选 **A 合**');
  });

  it('TaskBoardCard.patch 在途时并发 cardClick noteRendered：旧 patch 不覆盖新 renderToken 并按需收敛', async () => {
    steward = { enabled: true, chatId: 'oc_steward', taskBoardCard: true, decisionCards: false };
    const item = service.store().addItem(APP, { title: '并发任务' }, 's').item;
    await service.taskBoardCard!.refresh();
    const messageId = sent[0]!.messageId;

    let enteredFirstPatch!: () => void;
    const firstPatchEntered = new Promise<void>(r => { enteredFirstPatch = r; });
    let releaseFirstPatch!: () => void;
    const firstPatchGate = new Promise<void>(r => { releaseFirstPatch = r; });
    let enteredSecondPatch!: () => void;
    const secondPatchEntered = new Promise<void>(r => { enteredSecondPatch = r; });
    let releaseSecondPatch!: () => void;
    const secondPatchGate = new Promise<void>(r => { releaseSecondPatch = r; });

    let patchCalls = 0;
    updateImpl = async () => {
      patchCalls += 1;
      if (patchCalls === 1) {
        enteredFirstPatch();
        await firstPatchGate;
      } else if (patchCalls === 2) {
        enteredSecondPatch();
        await secondPatchGate;
      }
    };

    service.store().updateItem(APP, item.seq, { title: '改了标题的并发任务' });
    const refreshP = service.taskBoardCard!.refresh();
    await firstPatchEntered;

    // 在途期间 owner 在任务看板卡片上点完成 → noteRendered 写入新 hash 与 renderToken
    const doneClick = service.cardClick({
      operatorOpenId: OWNER,
      messageId,
      value: { action: TASK_BOARD_ACTION_DONE, app: APP, kind: 'task_done', card: 'task_board', seq: item.seq },
    });
    expect(doneClick.renderToken).toBeTruthy();
    const doneHash = decisionCardHash(doneClick.card);
    const doneToken = doneClick.renderToken!;

    releaseFirstPatch();
    await refreshP;
    await secondPatchEntered;
    expect(service.store().getCard(APP, 0)).toMatchObject({
      messageId,
      hash: doneHash,
      renderToken: doneToken,
    });

    releaseSecondPatch();
    await service.cardsIdle();
    expect(updated).toHaveLength(2);
    expect(JSON.stringify(updated[1]!.card)).toContain('暂无事项');
    const converged = service.store().getCard(APP, 0);
    expect(converged).toMatchObject({ messageId, hash: doneHash });
    expect(converged?.renderToken).toBeUndefined();
  });

  it('TaskBoardCard.patchAfterPositions 在途时并发 cardClick noteRendered：不覆盖新 renderToken 并按需收敛', async () => {
    service.close();
    const positions = new ThreadPositionCache();
    let releasePos!: (pos: number | undefined) => void;
    const loadPos = (_app: string, thread: string) => thread === 'omt_race_4'
      ? new Promise<number | undefined>(resolve => { releasePos = resolve; })
      : new Promise<number | undefined>(() => {});

    let enteredFirstPatch!: () => void;
    const firstPatchEntered = new Promise<void>(r => { enteredFirstPatch = r; });
    let releaseFirstPatch!: () => void;
    const firstPatchGate = new Promise<void>(r => { releaseFirstPatch = r; });
    let enteredSecondPatch!: () => void;
    const secondPatchEntered = new Promise<void>(r => { enteredSecondPatch = r; });
    let releaseSecondPatch!: () => void;
    const secondPatchGate = new Promise<void>(r => { releaseSecondPatch = r; });
    let patchCalls = 0;

    steward = { enabled: true, chatId: 'oc_steward', taskBoardCard: true, decisionCards: false, boardCard: { layout: 'table', columns: ['task', 'threads'] } };
    const base = makeService();
    const deps = (base as any).deps as DecisionBoardServiceDeps;
    base.close();
    service = new DecisionBoardService({
      ...deps,
      threadPositions: { cache: positions, load: loadPos },
      cards: {
        ...deps.cards,
        updateCard: async (messageId, cardJson) => {
          patchCalls += 1;
          if (patchCalls === 1) {
            enteredFirstPatch();
            await firstPatchGate;
          } else if (patchCalls === 2) {
            enteredSecondPatch();
            await secondPatchGate;
          }
          updated.push({ messageId, card: JSON.parse(cardJson) });
        },
      },
    });

    const item = service.store().addItem(APP, { title: '延迟定位竞态任务' }, 's').item;
    service.store().updateItem(APP, item.seq, {
      links: Array.from({ length: 5 }, (_, i) => ({ kind: 'thread', ref: `oc_dispatch/omt_race_${i}` })),
    });

    // 等首屏发出（前 4 个位置超时后返回，第 5 个进入迟到回补队列）
    await service.taskBoardCard!.refresh();
    expect(sent).toHaveLength(1);
    const messageId = sent[0]!.messageId;

    // 放行第 5 个话题的迟到位置，进入 patchAfterPositions 的 updateCard 并在途暂停
    releasePos(99);
    await firstPatchEntered;

    // 在途期间 owner 点完成 → noteRendered 写入新 hash 与 renderToken
    const doneClick = service.cardClick({
      operatorOpenId: OWNER,
      messageId,
      value: { action: TASK_BOARD_ACTION_DONE, app: APP, kind: 'task_done', card: 'task_board', seq: item.seq },
    });
    expect(doneClick.renderToken).toBeTruthy();
    const doneHash = decisionCardHash(doneClick.card);
    const doneToken = doneClick.renderToken!;

    releaseFirstPatch();
    await secondPatchEntered;
    expect(service.store().getCard(APP, 0)).toMatchObject({
      messageId,
      hash: doneHash,
      renderToken: doneToken,
    });

    releaseSecondPatch();
    await service.cardsIdle();
    expect(updated).toHaveLength(2);
    expect(JSON.stringify(updated[1]!.card)).toContain('没有未完成的任务');
    const converged = service.store().getCard(APP, 0);
    expect(converged).toMatchObject({ messageId, hash: doneHash });
    expect(converged?.renderToken).toBeUndefined();
  }, 15_000);
});

describe('TaskBoardCard.post 跨群 UUID 隔离与去重复放保护', () => {
  it('相同 slot.messageId 换到不同群时生成不同 uuid，避免跨群 UUID 碰撞', async () => {
    steward = { enabled: true, chatId: 'oc_chat_a', taskBoardCard: true, decisionCards: false };
    service.store().addItem(APP, { title: '跨群测试任务' }, 's');

    // 从同一个旧消息 id om_shared 分别迁往 oc_chat_b 与 oc_chat_c，验证生成的发送 uuid 互不相同
    service.store().putCard(APP, { seq: 0, chatId: 'oc_chat_a', messageId: 'om_shared', hash: 'h_old' });
    steward = { enabled: true, chatId: 'oc_chat_b', taskBoardCard: true, decisionCards: false };
    await service.taskBoardCard!.refresh();
    const uuidToB = sent.at(-1)!.uuid;

    service.store().putCard(APP, { seq: 0, chatId: 'oc_chat_a', messageId: 'om_shared', hash: 'h_old' });
    steward = { enabled: true, chatId: 'oc_chat_c', taskBoardCard: true, decisionCards: false };
    await service.taskBoardCard!.refresh();
    const uuidToC = sent.at(-1)!.uuid;

    expect(uuidToB).not.toBe(uuidToC);
  });

  it('TaskBoardCard.post 换群响应丢失后目标再变更：先按原 sendUuid 找回并收起中间群卡片，再以新 uuid 落到最终群', async () => {
    steward = { enabled: true, chatId: 'oc_chat_a', taskBoardCard: true, decisionCards: false };
    const transport = useReplayingCardTransport();
    const item = service.store().addItem(APP, { title: '首版标题' }, 's').item;
    await service.taskBoardCard!.refresh();
    expect(sent.map(s => [s.chatId, s.messageId])).toEqual([['oc_chat_a', 'om_card_1']]);

    // 迁往 oc_chat_b：飞书已受理 om_card_2，但响应丢失
    steward = { enabled: true, chatId: 'oc_chat_b', taskBoardCard: true, decisionCards: false };
    const releaseDrop = transport.dropNextResponse();
    const moveToB = service.taskBoardCard!.refresh();
    await new Promise(resolve => setTimeout(resolve, 0));
    service.store().updateItem(APP, item.seq, { title: '第二版标题' });
    releaseDrop();
    await moveToB;
    await service.cardsIdle();

    expect(service.store().getCard(APP, 0)).toMatchObject({
      chatId: 'oc_chat_a',
      messageId: 'om_card_1',
      pendingChatId: 'oc_chat_b',
    });
    expect(service.store().getCard(APP, 0)?.sendUuid).toBeTruthy();
    const uuidB = service.store().getCard(APP, 0)!.sendUuid!;

    // 恢复前目标又改到 oc_chat_c：必须先沿用 uuidB 找回并收起 oc_chat_b 的 om_card_2，再用新 uuid 落到 oc_chat_c
    steward = { enabled: true, chatId: 'oc_chat_c', taskBoardCard: true, decisionCards: false };
    await service.reconcileCards();

    expect(sent.map(s => [s.chatId, s.messageId])).toEqual([
      ['oc_chat_a', 'om_card_1'],
      ['oc_chat_b', 'om_card_2'],
      ['oc_chat_c', 'om_card_3'],
    ]);
    // 回放 oc_chat_b 复用了 uuidB，迁往 oc_chat_c 使用了不同的 uuid
    const bAttempts = transport.attempts.filter(a => a.chatId === 'oc_chat_b');
    const cAttempts = transport.attempts.filter(a => a.chatId === 'oc_chat_c');
    expect(bAttempts).toHaveLength(2);
    expect(bAttempts[0]!.uuid).toBe(uuidB);
    expect(bAttempts[1]!.uuid).toBe(uuidB);
    expect(cAttempts).toHaveLength(1);
    expect(cAttempts[0]!.uuid).not.toBe(uuidB);

    // 旧群与中间群的实体卡都已收起，最终群卡片显示最新内容且 sendUuid/pendingChatId 已清空
    expect(JSON.stringify(transport.byMessageId.get('om_card_1')!.card)).toContain('见下方');
    expect(JSON.stringify(transport.byMessageId.get('om_card_2')!.card)).toContain('见下方');
    expect(JSON.stringify(transport.byMessageId.get('om_card_3')!.card)).toContain('第二版标题');
    const finalRec = service.store().getCard(APP, 0);
    expect(finalRec).toMatchObject({ chatId: 'oc_chat_c', messageId: 'om_card_3' });
    expect(finalRec?.sendUuid).toBeUndefined();
    expect(finalRec?.pendingChatId).toBeUndefined();
  });

  it('TaskBoardCard.post 首发响应丢失且期间数据变化：沿用原 uuid 回放后强制 PATCH 对齐最新物理卡内容', async () => {
    steward = { enabled: true, chatId: 'oc_steward', taskBoardCard: true, decisionCards: false };
    const transport = useReplayingCardTransport();
    const item = service.store().addItem(APP, { title: '首发旧标题' }, 's').item;

    const releaseDrop = transport.dropNextResponse();
    const first = service.taskBoardCard!.refresh();
    await new Promise(resolve => setTimeout(resolve, 0));
    releaseDrop();
    await first;
    await service.cardsIdle();
    expect(service.store().getCard(APP, 0)?.messageId).toBe('');
    const firstUuid = service.store().getCard(APP, 0)!.sendUuid!;

    // 重试前标题已变，飞书按 firstUuid 回放旧物理卡 om_card_1，TaskBoardCard.post 必须强制 PATCH 对齐新标题
    service.store().updateItem(APP, item.seq, { title: '回放后新标题' });
    await service.reconcileCards();

    expect(sent).toHaveLength(1);
    expect(transport.attempts.map(a => a.uuid)).toEqual([firstUuid, firstUuid]);
    expect(JSON.stringify(transport.byMessageId.get('om_card_1')!.card)).toContain('回放后新标题');
    const finalRec = service.store().getCard(APP, 0);
    expect(finalRec).toMatchObject({ messageId: 'om_card_1' });
    expect(finalRec?.sendUuid).toBeUndefined();
  });
});
