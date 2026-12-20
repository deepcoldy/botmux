/**
 * 决策看板页面的纯逻辑：路由、草稿比较与「管家改过」提示、提交确认框的条目与请求体、
 * 批次状态、管家配置的保存载荷（与服务端校验同口径）。
 */
import { describe, expect, it } from 'vitest';
import {
  BOARD_ACTOR_LABEL_KEYS,
  BOARD_EMPTY_VIEW_KEYS,
  BOARD_EVENT_KIND_KEYS,
  BOARD_FILES_PER_DRAFT,
  BOARD_IMAGE_MAX_BYTES,
  BOARD_STATE_LABEL_KEYS,
  BOARD_VIEW_LABEL_KEYS,
  batchView,
  boardErrorText,
  chatTaskLine,
  chatTaskSummaryText,
  knownTaskHint,
  boardItemHash,
  boardRelativeTime,
  boardStepSummaryText,
  boardStepsView,
  boardSummaryHash,
  checkBoardImages,
  draftNeedsReview,
  isDraftEmpty,
  orderSubmitCandidates,
  parseBoardHash,
  questionOneLine,
  sameDraftContent,
  stateChipText,
  stewardErrorText,
  stewardFormFrom,
  stewardGuideProblem,
  stewardPayload,
  submitCandidateFromDetail,
  submitPayloadItems,
  submitScope,
  type BoardBatch,
  type BoardItem,
  type StewardForm,
  boardNeighbors,
  itemChatView,
  nonChatLinks,
  openBoardChildCount,
  navListFrom,
  parseNavList,
  viewForItemState,
} from '../src/dashboard/web/decision-board-model.js';
import { BOARD_STATES, BOARD_VIEWS, normalizeStewardConfig } from '../src/core/decision-board/model.js';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';
import { findDashboardRoute } from '../src/dashboard/web/dashboard-routes.js';

const zh = createDashboardTranslator('zh');
const en = createDashboardTranslator('en');

function item(patch: Partial<BoardItem> = {}): BoardItem {
  return {
    seq: 31, title: '同机 bot 授信方式', state: 'decide', options: [
      { key: 'A', label: '恢复', effect: '默认开' },
      { key: 'B', label: '只信同 owner' },
    ],
    recommend: 'A', rev: 3, createdAt: 1, updatedAt: 2, stateAt: 2, ...patch,
  };
}

describe('decision board routes', () => {
  it('parses summary, per-board and detail hashes, and rejects other pages', () => {
    expect(parseBoardHash('#/board')).toEqual({});
    expect(parseBoardHash('#/board?bot=cli_a&view=active&q=%20pr%20')).toEqual({ appId: 'cli_a', view: 'active', q: 'pr' });
    expect(parseBoardHash('#/board/cli_a')).toEqual({ appId: 'cli_a' });
    expect(parseBoardHash('#/board/cli_a/12')).toEqual({ appId: 'cli_a', seq: 12 });
    expect(parseBoardHash('#/board?view=bogus')).toEqual({});
    expect(parseBoardHash('#/bot-defaults')).toBeNull();
    expect(parseBoardHash('#/boards')).toBeNull();
  });

  it('round-trips the hashes it builds', () => {
    expect(parseBoardHash(boardItemHash('cli_a', 7))).toEqual({ appId: 'cli_a', seq: 7 });
    const summary = boardSummaryHash({ appId: 'cli_a', view: 'all', q: 'botmux' });
    expect(parseBoardHash(summary)).toEqual({ appId: 'cli_a', view: 'all', q: 'botmux' });
    // 默认视图不写进地址。
    expect(boardSummaryHash({ appId: 'cli_a', view: 'decide' })).toBe('#/board?bot=cli_a');
  });

  it('every board address mounts the board page, without swallowing the Bot config page', () => {
    for (const hash of ['#/board', '#/board?bot=cli_a', '#/board/cli_a', boardItemHash('cli_a', 3)]) {
      expect(findDashboardRoute(hash)?.id, hash).toBe('decision-board');
    }
    expect(findDashboardRoute('#/bot-defaults?bot=cli_a')?.id).toBe('bot-defaults');
  });
});

describe('分步骤视图模型', () => {
  const children = [
    { seq: 1, title: '需求', state: 'done' as const },
    { seq: 2, title: '旧方案', state: 'closed' as const },
    { seq: 3, title: '开发', state: 'active' as const },
    { seq: 4, title: '等待评审', state: 'waiting' as const },
    { seq: 5, title: '待拍板', state: 'decide' as const },
    { seq: 6, title: '待验收', state: 'accept' as const },
  ];

  it('没有显式步骤时按直接子任务派生状态并保留 childSeq，摘要优先指出阻塞', () => {
    const view = boardStepsView(item({ steps: undefined }), children);
    expect(view.derived).toBe(true);
    expect(view.steps.map(step => [step.childSeq, step.status])).toEqual([
      [1, 'done'], [2, 'skipped'], [3, 'active'], [4, 'blocked'], [5, 'blocked'], [6, 'blocked'],
    ]);
    expect(view.summary).toMatchObject({ completed: 1, finished: 2, total: 6, blocked: { label: '等待评审' } });
    expect(boardStepSummaryText(view.summary, zh)).toBe('1/6 · 当前阻塞：等待评审');
    expect(boardStepSummaryText(view.summary, en)).toBe('1/6 · Blocked: 等待评审');
  });

  it('显式步骤优先于子任务，全部完成与带跳过的全部结束摘要不混淆', () => {
    const explicit = boardStepsView(item({ steps: [{ label: '唯一步骤', status: 'done' }] }), children);
    expect(explicit.derived).toBe(false);
    expect(explicit.steps.map(step => step.label)).toEqual(['唯一步骤']);
    expect(explicit.steps[0]).not.toHaveProperty('childSeq');
    expect(boardStepSummaryText(explicit.summary, zh)).toBe('1/1 · 全部完成');
    const skipped = boardStepsView(item({ steps: [{ label: '完成', status: 'done' }, { label: '不做', status: 'skipped' }] }), undefined);
    expect(skipped.summary).toMatchObject({ completed: 1, finished: 2, allDone: false, allFinished: true });
    expect(boardStepSummaryText(skipped.summary, zh)).toBe('1/2 · 全部结束');
  });

  it('关闭确认的子任务数按未结束计算；有实际 children 时不只信聚合', () => {
    const childStats = { total: 6, done: 1, closed: 1 };
    expect(openBoardChildCount({ childStats })).toBe(4);
    expect(openBoardChildCount({ childStats, children: children.slice(0, 3) })).toBe(1);
    expect(openBoardChildCount({ childStats: { ...childStats, total: 0, done: 1 } })).toBe(0);
  });
});

describe('labels', () => {
  it('has a label in both languages for every state, view, actor and event kind the server can send', () => {
    for (const state of BOARD_STATES) {
      expect(zh(BOARD_STATE_LABEL_KEYS[state]), state).not.toBe(BOARD_STATE_LABEL_KEYS[state]);
      expect(en(BOARD_STATE_LABEL_KEYS[state]), state).not.toBe(BOARD_STATE_LABEL_KEYS[state]);
    }
    for (const view of BOARD_VIEWS) {
      for (const key of [BOARD_VIEW_LABEL_KEYS[view], BOARD_EMPTY_VIEW_KEYS[view]]) {
        expect(zh(key), key).not.toBe(key);
        expect(en(key), key).not.toBe(key);
      }
    }
    for (const key of [...Object.values(BOARD_ACTOR_LABEL_KEYS), ...Object.values(BOARD_EVENT_KIND_KEYS)]) {
      expect(zh(key), key).not.toBe(key);
      expect(en(key), key).not.toBe(key);
    }
  });

  it('shows the free-text stage next to the state, and only the state when there is none', () => {
    expect(stateChipText('decide', '在审', zh)).toBe(`${zh(BOARD_STATE_LABEL_KEYS.decide)}·在审`);
    expect(stateChipText('done', '  ', zh)).toBe(zh(BOARD_STATE_LABEL_KEYS.done));
  });

  it('turns a markdown question into a one-line preview', () => {
    expect(questionOneLine('\n## 恢复 **同机** bot 的 `operate` 权限吗？\n\n- 细节')).toBe('恢复 同机 bot 的 operate 权限吗？');
    expect(questionOneLine('看 [PR](https://example.com/1) 再定')).toBe('看 PR 再定');
    expect(questionOneLine('x'.repeat(200)).length).toBeLessThanOrEqual(80);
  });

  it('renders relative times through the translator', () => {
    const now = 10 * 86_400_000;
    expect(boardRelativeTime(now - 5_000, now, zh)).toBe(zh('decisionBoard.timeJustNow'));
    expect(boardRelativeTime(now - 5 * 60_000, now, zh)).toBe(zh('decisionBoard.timeMinutes', { n: 5 }));
    expect(boardRelativeTime(now - 3 * 3_600_000, now, en)).toBe(en('decisionBoard.timeHours', { n: 3 }));
    expect(boardRelativeTime(now - 30 * 3_600_000, now, zh)).toBe(zh('decisionBoard.timeYesterday'));
    expect(boardRelativeTime(now - 4 * 86_400_000, now, zh)).toBe(zh('decisionBoard.timeDays', { n: 4 }));
  });
});

describe('drafts', () => {
  it('treats a draft with no choice, blank text and no images as empty (the server deletes it)', () => {
    expect(isDraftEmpty({ text: ' \n ', fileIds: [] })).toBe(true);
    expect(isDraftEmpty({ choice: 'A', text: '', fileIds: [] })).toBe(false);
    expect(isDraftEmpty({ text: '', fileIds: ['f1'] })).toBe(false);
  });

  it('compares draft content the way the server stores it', () => {
    expect(sameDraftContent({ text: 'a\r\nb', fileIds: [] }, { text: 'a\nb', fileIds: [] })).toBe(true);
    expect(sameDraftContent({ text: '  ', fileIds: [] }, { text: '', fileIds: [] })).toBe(true);
    expect(sameDraftContent({ choice: 'A', text: 'x', fileIds: [] }, { choice: 'B', text: 'x', fileIds: [] })).toBe(false);
    expect(sameDraftContent({ text: 'x', fileIds: ['a', 'b'] }, { text: 'x', fileIds: ['b', 'a'] })).toBe(false);
  });

  it('warns only when the steward changed the item after the draft was written', () => {
    expect(draftNeedsReview({ baseRev: 2 }, { rev: 3 })).toBe(true);
    expect(draftNeedsReview({ baseRev: 3 }, { rev: 3 })).toBe(false);
    expect(draftNeedsReview(null, { rev: 3 })).toBe(false);
  });

  it('counts the other drafts on the board for the detail page submit button', () => {
    const drafts = [{ seq: 31, updatedAt: 1 }, { seq: 27, updatedAt: 2 }, { seq: 12, updatedAt: 3 }];
    expect(submitScope(drafts, 31, true)).toEqual({ own: true, others: 2, total: 3 });
    // 本项刚存的草稿还不在列表里时也照样算上。
    expect(submitScope(drafts.slice(1), 31, true)).toEqual({ own: true, others: 2, total: 3 });
    expect(submitScope(drafts, 31, false)).toEqual({ own: false, others: 2, total: 2 });
  });

  it('rejects images the server would reject, before uploading', () => {
    expect(checkBoardImages([{ type: 'image/png', size: 10 }], 0)).toEqual({ ok: true });
    expect(checkBoardImages([{ type: 'image/svg+xml', size: 10 }], 0)).toEqual({ ok: false, reason: 'type' });
    expect(checkBoardImages([{ type: 'image/jpeg', size: BOARD_IMAGE_MAX_BYTES + 1 }], 0)).toEqual({ ok: false, reason: 'size' });
    expect(checkBoardImages([{ type: 'image/webp', size: 1 }], BOARD_FILES_PER_DRAFT)).toEqual({ ok: false, reason: 'count' });
  });
});

describe('submit confirmation', () => {
  const draft = { seq: 31, author: 'owner', choice: 'A', text: 'A，开关放 Bot 配置页', fileIds: ['f1', 'f2'], baseRev: 2, updatedAt: 1234 };

  it('describes each draft with its choice, recommendation, images and stale flag', () => {
    expect(submitCandidateFromDetail({ item: item(), draft })).toEqual({
      seq: 31, title: '同机 bot 授信方式', state: 'decide', choice: 'A', choiceLabel: '恢复', recommended: true,
      text: 'A，开关放 Bot 配置页', imageCount: 2, draftUpdatedAt: 1234, stale: true,
    });
    expect(submitCandidateFromDetail({ item: item({ rev: 2 }), draft: { ...draft, choice: 'B' } })).toMatchObject({ recommended: false, stale: false, choiceLabel: '只信同 owner' });
  });

  it('skips items whose draft is gone (submitted or cleared elsewhere)', () => {
    expect(submitCandidateFromDetail({ item: item() })).toBeNull();
  });

  it('lists the current item first and sends only the checked items with the draft version seen', () => {
    const base = submitCandidateFromDetail({ item: item(), draft })!;
    const list = orderSubmitCandidates([
      { ...base, seq: 12, draftUpdatedAt: 10 },
      { ...base, seq: 31, draftUpdatedAt: 20 },
      { ...base, seq: 27, draftUpdatedAt: 30 },
    ], 27);
    expect(list.map(c => c.seq)).toEqual([27, 12, 31]);
    expect(submitPayloadItems(list, new Set([12]))).toEqual([{ seq: 27, draftUpdatedAt: 30 }, { seq: 31, draftUpdatedAt: 20 }]);
  });
});

describe('batches', () => {
  const batch = (patch: Partial<BoardBatch>): BoardBatch => ({ id: 8, author: 'local', createdAt: 0, delivery: 'pending', attempts: 1, ...patch });

  it('offers redelivery and the Bot config link when the steward has no chat', () => {
    const view = batchView(batch({ delivery: 'failed', error: 'steward_chat_missing' }), 0, zh);
    expect(view).toMatchObject({ tone: 'error', needsChat: true, canRedeliver: true, reason: zh('decisionBoard.errStewardChatMissing') });
    expect(batchView(batch({ delivery: 'failed', error: 'boom' }), 0, zh)).toMatchObject({ needsChat: false, canRedeliver: true, reason: 'boom' });
  });

  it('does not offer redelivery for delivered batches or ones still being delivered', () => {
    const now = 3_600_000;
    expect(batchView(batch({ delivery: 'delivered' }), now, zh)).toMatchObject({ tone: 'ok', canRedeliver: false });
    expect(batchView(batch({ createdAt: now }), now, zh).canRedeliver).toBe(false);
    // dispatched（in-flight）显示「投递中」、不给重投，也不按成功渲染。
    expect(batchView(batch({ delivery: 'dispatched' }), now, zh))
      .toMatchObject({ labelKey: 'decisionBoard.batchPending', tone: 'warn', canRedeliver: false });
    // 真正 pending 挂很久（进程死在 dispatched 落盘前的毫秒窗口）：给手动重投。
    expect(batchView(batch({ createdAt: 0 }), now, zh).canRedeliver).toBe(true);
  });

  it('renders interrupted stale deliveries as failures with a re-deliver action', () => {
    const view = batchView(batch({ delivery: 'failed', error: 'delivery_interrupted' }), 0, zh);
    expect(view).toMatchObject({ tone: 'error', canRedeliver: true, reason: zh('decisionBoard.errDeliveryInterrupted') });
  });

  it('shows the server message in Chinese, and translates known error codes otherwise', () => {
    const body = { ok: false, error: 'draft_changed', message: '#31 的草稿在别处改过，刷新后再提交' };
    expect(boardErrorText(body, 409, zh, 'zh')).toBe(body.message);
    expect(boardErrorText(body, 409, en, 'en')).toBe(en('decisionBoard.errDraftChanged'));
    expect(boardErrorText({ ok: false, error: 'daemon_offline' }, 503, zh, 'zh')).toBe(zh('decisionBoard.errDaemonOffline'));
    expect(boardErrorText(undefined, 502, en, 'en')).toBe(en('decisionBoard.errGeneric', { error: 'HTTP 502' }));
  });
});

describe('steward config payload', () => {
  const forms: StewardForm[] = [
    { enabled: false, chatId: '', guideMode: 'append', guideText: '', autoJoinNewGroups: true, autoJoinSoloGroups: false, decisionCards: true },
    { enabled: true, chatId: '', guideMode: 'append', guideText: '', autoJoinNewGroups: true, autoJoinSoloGroups: false, decisionCards: true },
    { enabled: true, chatId: 'oc_abc', guideMode: 'append', guideText: '  推进标准：合码按 STANDARD.md 执行\r\n', autoJoinNewGroups: true, autoJoinSoloGroups: false, decisionCards: true },
    { enabled: true, chatId: 'oc_abc', guideMode: 'replace', guideText: '只汇报', autoJoinNewGroups: true, autoJoinSoloGroups: false, decisionCards: true },
    { enabled: false, chatId: 'oc_abc', guideMode: 'append', guideText: '', autoJoinNewGroups: true, autoJoinSoloGroups: false, decisionCards: true },
    { enabled: true, chatId: 'oc_abc', guideMode: 'append', guideText: '', autoJoinNewGroups: false, autoJoinSoloGroups: false, decisionCards: true },
    { enabled: false, chatId: '', guideMode: 'append', guideText: '', autoJoinNewGroups: false, autoJoinSoloGroups: false, decisionCards: true },
    { enabled: true, chatId: '', guideMode: 'append', guideText: '', autoJoinNewGroups: true, autoJoinSoloGroups: true, decisionCards: true },
    { enabled: true, chatId: 'oc_abc', guideMode: 'append', guideText: '', autoJoinNewGroups: true, autoJoinSoloGroups: false, decisionCards: false },
  ];

  it('sends null for the default and omits the default append mode and the default auto-join', () => {
    expect(stewardPayload(forms[0]!)).toBeNull();
    expect(stewardPayload(forms[1]!)).toEqual({ enabled: true });
    expect(stewardPayload(forms[2]!)).toEqual({ enabled: true, chatId: 'oc_abc', guideText: '推进标准：合码按 STANDARD.md 执行' });
    expect(stewardPayload(forms[3]!)).toEqual({ enabled: true, chatId: 'oc_abc', guideMode: 'replace', guideText: '只汇报' });
    expect(stewardPayload(forms[5]!)).toEqual({ enabled: true, chatId: 'oc_abc', autoJoinNewGroups: false });
    expect(stewardPayload(forms[6]!)).toEqual({ enabled: false, autoJoinNewGroups: false });
    expect(stewardPayload(forms[7]!)).toEqual({ enabled: true, autoJoinSoloGroups: true });
    expect(stewardFormFrom(null).autoJoinNewGroups).toBe(true);
    expect(stewardFormFrom(null).autoJoinSoloGroups).toBe(false);
    expect(stewardPayload(forms[8]!)).toEqual({ enabled: true, chatId: 'oc_abc', decisionCards: false });
    expect(stewardFormFrom(null).decisionCards).toBe(true);
  });

  it('subtask alerts default off and are written only when turned on', () => {
    const base = stewardFormFrom({ enabled: true, chatId: 'oc_abc' });
    expect(base.taskHints).toBe(false);
    expect(stewardFormFrom(null).taskHints).toBe(false);
    expect(stewardFormFrom({ enabled: true, chatId: 'oc_abc', taskHints: false }).taskHints).toBe(false);
    expect(stewardPayload(base)).toEqual({ enabled: true, chatId: 'oc_abc' });
    const on = stewardPayload({ ...base, taskHints: true });
    expect(on).toEqual({ enabled: true, chatId: 'oc_abc', taskHints: true });
    expect(stewardFormFrom(on).taskHints).toBe(true);
    expect(normalizeStewardConfig(on)).toEqual({ ok: true, value: on });
    // 只开了子任务提醒也要存下来，不能当成「全是默认」写 null。
    expect(stewardPayload({ ...stewardFormFrom(null), taskHints: true })).toEqual({ enabled: false, taskHints: true });
    expect(stewardPayload({ ...base, taskHints: true, closeHints: true })).toEqual({ enabled: true, chatId: 'oc_abc', closeHints: true, taskHints: true });
  });

  it('round-trips the board sync hook and omits the default from the API payload', () => {
    const old = { enabled: true, taskBoardCard: true };
    expect(stewardFormFrom(old).boardSyncHook).toBe(false);
    expect(stewardPayload(stewardFormFrom(old))).toEqual(old);
    const on = { ...old, boardSyncHook: true };
    expect(stewardFormFrom(on).boardSyncHook).toBe(true);
    expect(stewardPayload(stewardFormFrom(on))).toEqual(on);
    expect(normalizeStewardConfig(on)).toEqual({ ok: true, value: on });
    expect(normalizeStewardConfig({ ...old, boardSyncHook: false })).toEqual({ ok: true, value: old });
    expect(normalizeStewardConfig({ ...old, boardSyncHook: 'true' })).toMatchObject({ ok: false });
  });

  it('round-trips the optional owner-send signature and keeps empty signatures out of the payload', () => {
    const off = stewardFormFrom(null);
    expect(off.ownerSendSignature).toBe('');
    expect(stewardPayload(off)).toBeNull();
    expect(stewardPayload({ ...off, ownerSendSignature: ' \r\n ' })).toBeNull();

    const configured = { ...off, ownerSendSignature: '  -- Owner\r\n第二行  ' };
    const payload = stewardPayload(configured);
    expect(payload).toEqual({ enabled: false, ownerSendSignature: '-- Owner\n第二行' });
    expect(stewardFormFrom(payload).ownerSendSignature).toBe('-- Owner\n第二行');
    expect(stewardPayload(stewardFormFrom(payload))).toEqual(payload);
    expect(normalizeStewardConfig(payload)).toEqual({ ok: true, value: payload });
  });

  it('produces exactly what the server validator accepts and stores', () => {
    for (const form of forms) {
      const payload = stewardPayload(form);
      expect(normalizeStewardConfig(payload), JSON.stringify(form)).toEqual({ ok: true, value: payload });
      // 读回来再存一次不变。
      expect(stewardPayload(stewardFormFrom(payload))).toEqual(payload);
    }
  });

  it('catches "replace" without text before the server does', () => {
    const form: StewardForm = { enabled: true, chatId: 'oc_abc', guideMode: 'replace', guideText: ' ', autoJoinNewGroups: true, autoJoinSoloGroups: false, decisionCards: true };
    expect(stewardGuideProblem(form)).toBe('replace_empty');
    expect(normalizeStewardConfig({ enabled: true, chatId: 'oc_abc', guideMode: 'replace' }).ok).toBe(false);
    expect(stewardGuideProblem({ ...form, guideText: '只汇报' })).toBeNull();
  });

  it('strips the machine prefix from validation errors', () => {
    expect(stewardErrorText('invalid_steward: 选了「替换预置」就要填写自定义提示词', zh)).toBe('选了「替换预置」就要填写自定义提示词');
    expect(stewardErrorText('daemon_offline', zh)).toBe(zh('decisionBoard.errDaemonOffline'));
  });
});

describe('上一项 / 下一项', () => {
  const list = navListFrom('cli_a', 'decide', '  pr ', [{ seq: 9 }, { seq: 3 }, { seq: 7 }]);

  it('记下的就是列表当时的顺序，搜索词去掉首尾空白', () => {
    expect(list).toEqual({ appId: 'cli_a', view: 'decide', q: 'pr', seqs: [9, 3, 7] });
    expect(navListFrom('cli_a', 'all', '  ', [])).toEqual({ appId: 'cli_a', view: 'all', seqs: [] });
  });

  it('前后项按列表顺序；两头只有一侧', () => {
    expect(boardNeighbors(list, 'cli_a', 3)).toEqual({ prev: 9, next: 7, position: 2, total: 3, view: 'decide' });
    expect(boardNeighbors(list, 'cli_a', 9)).toEqual({ next: 3, position: 1, total: 3, view: 'decide' });
    expect(boardNeighbors(list, 'cli_a', 7)).toEqual({ prev: 3, position: 3, total: 3, view: 'decide' });
    expect(boardNeighbors(navListFrom('cli_a', 'decide', undefined, [{ seq: 4 }]), 'cli_a', 4)).toEqual({ position: 1, total: 1, view: 'decide' });
  });

  it('别的看板的列表、或者列表里没有这一项：不给前后项', () => {
    expect(boardNeighbors(list, 'cli_b', 3)).toBeNull();
    expect(boardNeighbors(list, 'cli_a', 42)).toBeNull();
    expect(boardNeighbors(null, 'cli_a', 3)).toBeNull();
  });

  it('从 sessionStorage 读回的值形状不对就当没有', () => {
    expect(parseNavList({ appId: 'cli_a', view: 'active', seqs: [1, 2] })).toEqual({ appId: 'cli_a', view: 'active', seqs: [1, 2] });
    expect(parseNavList({ appId: 'cli_a', view: 'nope', seqs: [1] })).toBeNull();
    expect(parseNavList({ appId: 'cli_a', view: 'all', seqs: [1, '2'] })).toBeNull();
    expect(parseNavList({ appId: '', view: 'all', seqs: [] })).toBeNull();
    expect(parseNavList('junk')).toBeNull();
  });

  it('直接打开时按这一项所在的视图切换', () => {
    expect(viewForItemState('decide')).toBe('decide');
    expect(viewForItemState('accept')).toBe('decide');
    expect(viewForItemState('active')).toBe('active');
    expect(viewForItemState('waiting')).toBe('active');
    expect(viewForItemState('done')).toBe('all');
    expect(viewForItemState('closed')).toBe('all');
  });
});


describe('itemChatView', () => {
  const chat = (ref: string, extra: Record<string, unknown> = {}) => ({ kind: 'chat' as const, ref, text: ref, ...extra });
  const pr = { kind: 'pr' as const, ref: 'o/r#1', text: 'PR #1' };

  it('主群放最前：服务端标了 primary 就用它，旧 daemon 没标就是第一个群', () => {
    const marked = itemChatView({}, [pr, chat('oc_a'), chat('oc_b', { primary: true }), chat('oc_c')]);
    expect(marked.primary?.ref).toBe('oc_b');
    expect(marked.chats.map(c => c.ref)).toEqual(['oc_b', 'oc_a', 'oc_c']);
    expect(marked.missing).toBe(false);
    const legacy = itemChatView({}, [chat('oc_a'), chat('oc_b')]);
    expect(legacy.primary?.ref).toBe('oc_a');
    expect(legacy.chats.map(c => c.ref)).toEqual(['oc_a', 'oc_b']);
  });

  it('无群原因只在没有群时显示；没群又没原因 = 缺群', () => {
    expect(itemChatView({ noChatReason: '只有 issue' }, [pr])).toEqual({ chats: [], noChatReason: '只有 issue', missing: false });
    expect(itemChatView({ noChatReason: '残留的原因' }, [chat('oc_a')])).not.toHaveProperty('noChatReason');
    expect(itemChatView({}, [pr])).toEqual({ chats: [], missing: true });
    expect(itemChatView({ noChatReason: '  ' }, [])).toEqual({ chats: [], missing: true });
  });

  it('其它关联里去掉群', () => {
    expect(nonChatLinks([pr, chat('oc_a')])).toEqual([pr]);
  });
});

describe('关联群的子任务', () => {
  const NOW = 1_700_000_000_000;
  const MIN = 60_000;

  it('单个群：状态、时间、第一行；需要你带原因（举手的原因就是那句话）；已关闭不写时间', () => {
    expect(chatTaskLine({ chatId: 'oc_a', kind: 'delivered', at: NOW - 12 * MIN, summary: '修好了' }, NOW, zh)).toEqual({
      label: zh('decisionBoard.taskDelivered'), time: boardRelativeTime(NOW - 12 * MIN, NOW, zh), text: '修好了',
    });
    expect(chatTaskLine({ chatId: 'oc_a', kind: 'needs_you', reason: 'limited' }, NOW, zh)).toEqual({
      label: `${zh('decisionBoard.taskNeedsYou')} · ${zh('sessions.board.signalLimited')}`,
    });
    expect(chatTaskLine({ chatId: 'oc_a', kind: 'needs_you', reason: 'attention', at: NOW, detail: '要不要合？' }, NOW, zh))
      .toMatchObject({ label: zh('decisionBoard.taskNeedsYou'), text: '要不要合？' });
    expect(chatTaskLine({ chatId: 'oc_a', kind: 'interrupted', at: NOW, detail: 'api_error' }, NOW, en))
      .toMatchObject({ label: en('decisionBoard.taskInterrupted'), text: 'api_error' });
    expect(chatTaskLine({ chatId: 'oc_a', kind: 'closed', at: NOW }, NOW, zh)).toEqual({ label: zh('decisionBoard.taskClosed') });
    expect(chatTaskLine({ chatId: 'oc_a', kind: 'unreadable' }, NOW, zh)).toEqual({ label: zh('decisionBoard.taskUnreadable') });
    // 新 daemon 多出来的状态：不显示，不报错。
    expect(chatTaskLine({ chatId: 'oc_a', kind: 'mystery' } as never, NOW, zh)).toBeNull();
  });

  it('多个群：「3 个群：1 进行中 · 2 本轮已交付」，按需要你到没有会话的顺序', () => {
    expect(chatTaskSummaryText([
      { chatId: 'a', kind: 'delivered' }, { chatId: 'b', kind: 'working' }, { chatId: 'c', kind: 'delivered' },
    ], zh)).toBe('3 个群：1 进行中 · 2 本轮已交付');
    expect(chatTaskSummaryText([
      { chatId: 'a', kind: 'no_session' }, { chatId: 'b', kind: 'unreadable' }, { chatId: 'c', kind: 'needs_you' }, { chatId: 'd', kind: 'mystery' } as never,
    ], zh)).toBe('3 个群：1 需要你 · 1 读不到 · 1 没有会话');
    expect(chatTaskSummaryText([{ chatId: 'a', kind: 'idle' }, { chatId: 'b', kind: 'closed' }], en)).toBe('2 chats: 1 idle · 1 closed');
  });

  it('子任务提示：只认识的三种', () => {
    const hint = { kind: 'task_delivered' as const, chatId: 'oc_a', at: NOW, key: 'task:delivered:s:t' };
    expect(knownTaskHint(hint)).toBe(hint);
    expect(knownTaskHint({ ...hint, kind: 'task_other' } as never)).toBeUndefined();
    expect(knownTaskHint(undefined)).toBeUndefined();
  });
});
