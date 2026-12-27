/**
 * 决策看板前端纯逻辑的边界加固行为测试：
 * 1. 原型链查表隔离与管家配置危险键/引用别名防护
 * 2. 脏输入容错、稀疏数组拦截与线性时间 Markdown 链接剥离（无 ReDoS）
 * 3. 并发合帧去重、严格弱序比较器与导航防死循环
 * 4. 数值、时间、路由与 UTF-16 代理对截断边界防溢出
 */
import { describe, expect, it } from 'vitest';
import {
  BOARD_FILES_PER_DRAFT,
  BOARD_IMAGE_MAX_BYTES,
  BOARD_STATE_LABEL_KEYS,
  BOARD_STEP_STATUS_LABEL_KEYS,
  boardClock,
  boardErrorText,
  boardItemHash,
  boardNeighbors,
  boardRelativeTime,
  boardStepListTitle,
  boardSummaryHash,
  chatTaskLine,
  chatTaskSummaryText,
  checkBoardImages,
  draftFromServer,
  formatBoardBytes,
  knownHint,
  knownTaskHint,
  navListFrom,
  orderSubmitCandidates,
  pageViewCount,
  parseBoardHash,
  parseNavList,
  questionOneLine,
  stateChipText,
  stewardFormFrom,
  stewardPayload,
  submitCandidateFromDetail,
  submitPayloadItems,
  textPreview,
  trackingView,
  type BoardItem,
  type BoardStep,
  type ChatTaskState,
  type StewardConfig,
  type StewardForm,
  type SubmitCandidate,
  type Translate,
} from '../src/dashboard/web/decision-board-model.js';
import { createDashboardTranslator } from '../src/dashboard/web/i18n.js';

const zh = createDashboardTranslator('zh');
const en = createDashboardTranslator('en');

/** 检测字符串中是否存在孤立 UTF-16 高代理或低代理码元。 */
function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

function makeItem(patch: Partial<BoardItem> = {}): BoardItem {
  return {
    seq: 31,
    title: '同机 bot 授信方式',
    state: 'decide',
    options: [
      { key: 'A', label: '恢复', effect: '默认开' },
      { key: 'B', label: '只信同 owner' },
    ],
    recommend: 'A',
    rev: 3,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_100_000,
    stateAt: 1_700_000_100_000,
    ...patch,
  };
}

function makeCandidate(patch: Partial<SubmitCandidate> = {}): SubmitCandidate {
  return {
    seq: 10,
    title: '事项',
    state: 'decide',
    recommended: false,
    text: '同意',
    imageCount: 0,
    draftUpdatedAt: 100,
    stale: false,
    ...patch,
  };
}

describe('原型链查找隔离与管家配置防污染', () => {
  const PROTO_KEYS = ['toString', 'constructor', '__proto__', 'valueOf', 'hasOwnProperty'] as const;

  it('boardErrorText 对原型链键走通用报错，不将原生函数传给翻译器', () => {
    const receivedKeys: unknown[] = [];
    const strictTr: Translate = (key, params) => {
      receivedKeys.push(key);
      if (typeof key !== 'string') throw new TypeError('expected string key');
      return en(key, params);
    };

    for (const key of PROTO_KEYS) {
      expect(boardErrorText({ error: key }, 500, strictTr, 'en')).toBe(
        en('decisionBoard.errGeneric', { error: key }),
      );
    }
    expect(receivedKeys.every(k => typeof k === 'string')).toBe(true);
    expect(boardErrorText({ error: 'draft_changed' }, 409, strictTr, 'en')).toBe(
      en('decisionBoard.errDraftChanged'),
    );
  });

  it('stateChipText、boardStepListTitle 与 pageViewCount 屏蔽原型链键和未知枚举', () => {
    for (const key of PROTO_KEYS) {
      expect(stateChipText(key as never, '  评审中 ', zh)).toBe(`${zh(BOARD_STATE_LABEL_KEYS.active)}·评审中`);
      expect(stateChipText(key as never, undefined, en)).toBe(en(BOARD_STATE_LABEL_KEYS.active));

      const step = { label: '部署', status: key } as unknown as BoardStep;
      expect(boardStepListTitle([step], zh)).toBe(`1. 部署 — ${zh(BOARD_STEP_STATUS_LABEL_KEYS.pending)}`);

      expect(pageViewCount({ decide: 2, active: 3, all: 5 }, key as never)).toBe(0);
    }

    expect(pageViewCount({ decide: Number.NaN, active: Number.POSITIVE_INFINITY, all: -3 }, 'overview')).toBe(0);
    expect(pageViewCount({ decide: Number.NaN, active: 4, all: 9 }, 'overview')).toBe(4);
    expect(pageViewCount({ decide: 1, active: 2, all: Number.NaN }, 'all')).toBe(0);
  });

  it('chatTaskLine、chatTaskSummaryText、knownHint 与 knownTaskHint 抵御原型链键与脏元素', () => {
    const now = 1_700_000_000_000;
    for (const key of PROTO_KEYS) {
      expect(chatTaskLine({ chatId: 'oc_1', kind: key } as unknown as ChatTaskState, now, zh)).toBeNull();
      expect(chatTaskLine({ chatId: 'oc_1', kind: 'needs_you', reason: key } as unknown as ChatTaskState, now, zh)).toEqual({
        label: zh('decisionBoard.taskNeedsYou'),
      });
      expect(knownHint({ kind: key } as never)).toBeUndefined();
      expect(knownTaskHint({ kind: key } as never)).toBeUndefined();
    }

    // 未知 reason 不把 undefined 传给翻译器
    const trKeys: unknown[] = [];
    const guardTr: Translate = (key, params) => {
      trKeys.push(key);
      if (typeof key !== 'string') throw new TypeError('non-string translation key');
      return zh(key, params);
    };
    expect(chatTaskLine({ chatId: 'oc_1', kind: 'needs_you', reason: 'future_reason' } as unknown as ChatTaskState, now, guardTr))
      .toEqual({ label: zh('decisionBoard.taskNeedsYou') });
    expect(trKeys.every(k => typeof k === 'string')).toBe(true);

    // 脏数组含 null / undefined / 原始值不崩溃
    const dirtyStates = [
      null,
      undefined,
      'broken',
      { chatId: 'oc_bad', kind: 'constructor' },
      { chatId: 'oc_ok', kind: 'working' },
    ] as unknown as ChatTaskState[];
    expect(chatTaskSummaryText(dirtyStates, zh)).toBe(zh('decisionBoard.taskSummary', { n: 1, parts: `1 ${zh('decisionBoard.taskWorking')}` }));
  });

  it('stewardFormFrom 与 stewardPayload 剥离危险键、拒绝非对象脏值并切断引用别名', () => {
    const parsed = JSON.parse(
      '{"enabled":true,"vars":{"__proto__":{"polluted":"1"},"constructor":"bad","prototype":"bad","team":"oc_1","count":42},'
      + '"boardCard":{"__proto__":{"polluted":"1"},"constructor":"bad","layout":"table","columns":["task","status"]}}',
    ) as StewardConfig;

    const form = stewardFormFrom(parsed);
    expect(form.vars).toEqual({ team: 'oc_1' });
    expect(Object.prototype.hasOwnProperty.call(form.vars!, '__proto__')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(form.vars!, 'constructor')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(form.vars!, 'prototype')).toBe(false);
    expect(form.boardCard).toEqual({ layout: 'table', columns: ['task', 'status'] });
    expect(Object.prototype.hasOwnProperty.call(form.boardCard!, '__proto__')).toBe(false);
    expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();

    // 修改表单不反向污染原始 cfg
    form.vars!.team = 'oc_changed';
    (form.boardCard!.columns as string[]).push('done');
    expect(parsed.vars?.team).toBe('oc_1');
    expect(parsed.boardCard?.columns).toEqual(['task', 'status']);

    // 修改 payload 不反向污染表单
    const payload = stewardPayload(form)!;
    expect(payload.vars).toEqual({ team: 'oc_changed' });
    payload.vars!.team = 'oc_payload';
    (payload.boardCard!.columns as string[]).push('time');
    expect(form.vars!.team).toBe('oc_changed');
    expect(form.boardCard!.columns).toEqual(['task', 'status', 'done']);

    // 仅含危险键或字符串/数组脏值时不误放行
    const onlyDangerous = JSON.parse(
      '{"enabled":false,"vars":{"__proto__":{"polluted":"1"},"constructor":"x"},"boardCard":{"__proto__":{"polluted":"1"}}}',
    ) as StewardConfig;
    const defaultForm = stewardFormFrom(onlyDangerous);
    expect(defaultForm.vars).toEqual({});
    expect(defaultForm.boardCard).toBeUndefined();
    expect(stewardPayload(defaultForm)).toBeNull();

    const dirtyNonObjects = {
      ...stewardFormFrom(null),
      boardCard: 'abc' as unknown as StewardConfig['boardCard'],
      vars: 'abc' as unknown as Record<string, string>,
    } as StewardForm;
    expect(stewardPayload(dirtyNonObjects)).toBeNull();
    expect(stewardFormFrom({ enabled: false, boardCard: 'abc' as never, vars: ['a', 'b'] as never }).boardCard).toBeUndefined();
    expect(stewardFormFrom({ enabled: false, boardCard: ['task'] as never, vars: 'xyz' as never }).vars).toEqual({});
  });
});

describe('脏输入容错、稀疏数组拦截与线性时间 Markdown 剥离', () => {
  it('draftFromServer 与 submitCandidateFromDetail 容错旧 daemon 缺失或非数组字段', () => {
    expect(draftFromServer({ choice: ' A ', text: '确认', fileIds: 'abc' as never } as never)).toEqual({
      choice: 'A',
      text: '确认',
      fileIds: [],
    });
    expect(draftFromServer({ text: 123 as never, fileIds: 456 as never } as never)).toEqual({
      text: '',
      fileIds: [],
    });

    const sparseFiles: unknown[] = [];
    sparseFiles[0] = 'f1';
    sparseFiles[2] = 999;
    sparseFiles[3] = 'f2';
    expect(draftFromServer({ text: 'ok', fileIds: sparseFiles as never } as never)).toEqual({
      text: 'ok',
      fileIds: ['f1', 'f2'],
    });

    // 省略 fileIds 和 options 时不抛 TypeError
    const legacyDetail = {
      item: { ...makeItem(), options: undefined as never },
      draft: { seq: 31, author: 'owner', choice: 'A', text: '同意', baseRev: 3, updatedAt: 500 } as never,
    };
    expect(submitCandidateFromDetail(legacyDetail)).toEqual({
      seq: 31,
      title: '同机 bot 授信方式',
      state: 'decide',
      choice: 'A',
      recommended: true,
      text: '同意',
      imageCount: 0,
      draftUpdatedAt: 500,
      stale: false,
    });
  });

  it('questionOneLine 在大规模未闭合括号输入下呈线性时间完成且保持合法链接语义', () => {
    expect(questionOneLine('看 ![截图](https://example.com/a.png) 和 [PR](https://example.com/1)')).toBe('看 截图 和 PR');
    expect(questionOneLine('[未闭合文本 与 [链接](https://example.com)')).toBe('未闭合文本 与 [链接');
    expect(questionOneLine('1. **第一项** `code`')).toBe('第一项 code');
    expect(questionOneLine(null as never)).toBe('');

    const payloads = [
      '['.repeat(50_000),
      '![x'.repeat(25_000),
      '[a](b'.repeat(25_000),
      `${'['.repeat(40_000)}]tail`,
    ];
    const start = performance.now();
    for (const payload of payloads) {
      const out = questionOneLine(payload, 40);
      expect(out.length).toBeLessThanOrEqual(40);
    }
    const elapsedMs = performance.now() - start;
    expect(elapsedMs).toBeLessThan(500);
  });

  it('parseNavList 拦截稀疏数组空洞、空白 appId、数组输入与超长列表', () => {
    const sparse: unknown[] = [];
    sparse[1] = 1;
    sparse[3] = 2;
    expect(parseNavList({ appId: 'cli_a', view: 'decide', seqs: sparse })).toBeNull();
    expect(parseNavList({ appId: '   ', view: 'decide', seqs: [1, 2] })).toBeNull();
    expect(parseNavList(['cli_a'])).toBeNull();
    expect(parseNavList({ appId: 'cli_a', view: 'decide', seqs: Array.from({ length: 10_001 }, (_, i) => i + 1) })).toBeNull();
    expect(parseNavList({ appId: ' cli_a ', view: 'active', q: '  ', seqs: [3, 1] })).toEqual({
      appId: 'cli_a',
      view: 'active',
      seqs: [3, 1],
    });
    expect(parseNavList({ appId: 'cli_a', view: 'active', q: ' pr ', seqs: [3, 1] })).toEqual({
      appId: 'cli_a',
      view: 'active',
      q: 'pr',
      seqs: [3, 1],
    });
  });
});

describe('并发合帧去重、严格弱序修复与导航防死循环', () => {
  it('orderSubmitCandidates 在重复 firstSeq 时保持严格弱序与稳定性', () => {
    const firstOld = makeCandidate({ seq: 20, text: 'old', draftUpdatedAt: 100 });
    const firstNew = makeCandidate({ seq: 20, text: 'new', draftUpdatedAt: 200 });
    const otherLow = makeCandidate({ seq: 5, text: 'low', draftUpdatedAt: 150 });
    const otherHigh = makeCandidate({ seq: 30, text: 'high', draftUpdatedAt: 150 });

    const ordered = orderSubmitCandidates([otherHigh, firstOld, otherLow, firstNew], 20);
    expect(ordered.map(c => `${c.seq}:${c.text}`)).toEqual(['20:old', '20:new', '5:low', '30:high']);

    // 多个相同 firstSeq 连续相邻时不倒置顺序
    const manyDupFirst = Array.from({ length: 12 }, (_, idx) => makeCandidate({ seq: 20, text: `v${idx}` }));
    const mixed = [makeCandidate({ seq: 99, text: 'tail' }), ...manyDupFirst, makeCandidate({ seq: 1, text: 'head' })];
    const sortedMixed = orderSubmitCandidates(mixed, 20);
    expect(sortedMixed.slice(0, 12).map(c => c.text)).toEqual(manyDupFirst.map(c => c.text));
    expect(sortedMixed.slice(12).map(c => c.seq)).toEqual([1, 99]);
  });

  it('submitPayloadItems 对并发合帧重复 seq 去重并保留较新的 draftUpdatedAt', () => {
    const candidates: SubmitCandidate[] = [
      makeCandidate({ seq: 10, draftUpdatedAt: 100 }),
      makeCandidate({ seq: 20, draftUpdatedAt: 500 }),
      makeCandidate({ seq: 10, draftUpdatedAt: 250 }),
      makeCandidate({ seq: 20, draftUpdatedAt: 300 }),
      makeCandidate({ seq: 30, state: 'done', draftUpdatedAt: 900 }),
      makeCandidate({ seq: 30, state: 'decide', draftUpdatedAt: 400 }),
      makeCandidate({ seq: 40, draftUpdatedAt: 600 }),
    ];

    expect(submitPayloadItems(candidates, new Set([40]))).toEqual([
      { seq: 10, draftUpdatedAt: 250 },
      { seq: 20, draftUpdatedAt: 500 },
      { seq: 30, draftUpdatedAt: 400 },
    ]);
  });

  it('navListFrom、parseNavList 与 boardNeighbors 消除重复 seq 防止导航原地死循环', () => {
    const fromItems = navListFrom('cli_a', 'decide', ' ', [
      { seq: 10 },
      { seq: 10 },
      { seq: 0 },
      { seq: -5 },
      { seq: Number.NaN },
      { seq: 20 },
      { seq: 10 },
      { seq: 30 },
    ]);
    expect(fromItems.seqs).toEqual([10, 20, 30]);

    const parsed = parseNavList({ appId: 'cli_a', view: 'decide', seqs: [10, 10, 20, 10, 30] });
    expect(parsed?.seqs).toEqual([10, 20, 30]);

    // 即使调用方直接传入未去重的 BoardNavList，boardNeighbors 也严格推进不原地死循环
    const rawDupList = { appId: 'cli_a', view: 'decide' as const, seqs: [10, 10, 20, 20, 30] };
    const visited: number[] = [];
    let cur: number | undefined = 10;
    while (cur !== undefined && visited.length < 10) {
      visited.push(cur);
      const nav = boardNeighbors(rawDupList, 'cli_a', cur);
      expect(nav).not.toBeNull();
      expect(nav!.next).not.toBe(cur);
      expect(nav!.prev).not.toBe(cur);
      cur = nav!.next;
    }
    expect(visited).toEqual([10, 20, 30]);
  });
});

describe('数值、时间、路由与截断边界防溢出', () => {
  it('checkBoardImages 拒绝 NaN / 0 / 负大小与非法 existing 绕过', () => {
    expect(checkBoardImages([{ type: ' IMAGE/PNG ', size: 128 }], 0)).toEqual({ ok: true });
    expect(checkBoardImages([{ type: 'image/png', size: BOARD_IMAGE_MAX_BYTES }], BOARD_FILES_PER_DRAFT - 1)).toEqual({ ok: true });

    for (const badSize of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, BOARD_IMAGE_MAX_BYTES + 1]) {
      expect(checkBoardImages([{ type: 'image/png', size: badSize }], 0), `size=${badSize}`).toEqual({ ok: false, reason: 'size' });
    }
    for (const badExisting of [-1, -100, 1.5, Number.NaN, Number.POSITIVE_INFINITY, BOARD_FILES_PER_DRAFT]) {
      expect(checkBoardImages([{ type: 'image/png', size: 10 }], badExisting), `existing=${badExisting}`).toEqual({ ok: false, reason: 'count' });
    }
    expect(checkBoardImages([null as never], 0)).toEqual({ ok: false, reason: 'type' });
    expect(checkBoardImages([{ type: 123 as never, size: 10 }], 0)).toEqual({ ok: false, reason: 'type' });
  });

  it('textPreview 正确处理 max<=0、NaN 与 UTF-16 代理对边界', () => {
    expect(textPreview('hello world', 0)).toBe('');
    expect(textPreview('hello world', -5)).toBe('');
    expect(textPreview('hello world', 1)).toBe('…');
    expect(textPreview('a', 1)).toBe('a');
    expect(textPreview('x'.repeat(120), Number.NaN).length).toBe(80);
    expect(textPreview('x'.repeat(120), Number.POSITIVE_INFINITY).length).toBe(80);
    expect(textPreview(undefined as never, 10)).toBe('');

    for (const text of ['😀a', 'a😀b', '😀😀😀', '前🚀后🎉尾']) {
      for (const max of [1, 2, 3, 4, 5, 6]) {
        const preview = textPreview(text, max);
        expect(preview.length, `${text}@${max}`).toBeLessThanOrEqual(max);
        expect(hasLoneSurrogate(preview), `lone surrogate in ${JSON.stringify(preview)} (${text}@${max})`).toBe(false);
      }
    }
  });

  it('parseBoardHash 与 boardItemHash 拦截 0 序号与路径穿越并保证往返合法', () => {
    for (const badHash of [
      '#/board/cli_a/0',
      '#/board/cli_a/000',
      '#/board/..%2Fadmin/1',
      '#/board/..%5Cadmin/1',
      '#/board/..',
      '#/board/.',
      '#/board/%20/1',
      '#/board/cli_a%00/1',
      '#/board/%E0%A4%A/1',
    ]) {
      expect(parseBoardHash(badHash), badHash).toBeNull();
    }

    // query 中的非法 bot 不透出非法 appId
    expect(parseBoardHash('#/board?bot=..%2Fadmin&view=active')).toEqual({ view: 'active' });

    // boardItemHash 面对非法参数安全回退且可稳定被 parseBoardHash 解析
    expect(parseBoardHash(boardItemHash('cli_a', 0))).toEqual({ appId: 'cli_a' });
    expect(parseBoardHash(boardItemHash('cli_a', -7))).toEqual({ appId: 'cli_a' });
    expect(parseBoardHash(boardItemHash('cli_a', Number.NaN))).toEqual({ appId: 'cli_a' });
    expect(parseBoardHash(boardItemHash('cli_a', 1.5))).toEqual({ appId: 'cli_a' });
    expect(parseBoardHash(boardItemHash('   ', 3))).toEqual({});
    expect(parseBoardHash(boardItemHash('../admin', 3))).toEqual({});
    expect(parseBoardHash(boardSummaryHash({ appId: '../admin', view: 'all' }))).toEqual({ view: 'all' });
  });

  it('formatBoardBytes、boardClock、boardRelativeTime 与 trackingView 永不渲染 NaN / Infinity / 负数闲置天', () => {
    for (const badBytes of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1]) {
      const text = formatBoardBytes(badBytes);
      expect(text).toBe('-');
      expect(text).not.toMatch(/NaN|Infinity/);
    }

    const now = 1_700_000_000_000;
    for (const badMs of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1e17, -1e17]) {
      expect(boardClock(badMs)).toBe('-');
      expect(boardRelativeTime(badMs, now, zh)).toBe('-');
      expect(boardRelativeTime(now - 60_000, badMs, zh)).toBe('-');
    }

    const badTrack = trackingView(
      {
        state: 'active',
        updatedAt: Number.NaN,
        createdAt: Number.NaN,
        nextCheckAt: 1e17,
        pendingDecisions: 0,
      },
      now,
      zh,
    );
    expect(badTrack.activity.stale).toBe(false);
    expect(badTrack.activity.text).not.toMatch(/NaN|Infinity/);
    expect(badTrack.check).toBeUndefined();

    const futureUpdated = trackingView(
      {
        state: 'active',
        updatedAt: now + 5 * 86_400_000,
        createdAt: now,
        nextCheckAt: Number.POSITIVE_INFINITY,
        pendingDecisions: 0,
      },
      now,
      zh,
    );
    expect(futureUpdated.activity.stale).toBe(false);
    expect(futureUpdated.activity.text).not.toContain('-');
    expect(futureUpdated.check).toBeUndefined();
  });
});
