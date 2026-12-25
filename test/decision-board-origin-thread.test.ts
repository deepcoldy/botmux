import { describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { resolve } from 'node:path';
import {
  UNBOUND_ORIGIN_THREAD_KEY,
  filterNonOriginThreadLinks,
  groupItemsByOriginThread,
  isGenericOriginThreadLabel,
  parseBoardThreadRef,
  resolveDirectOriginThread,
  resolveOriginThreadMap,
  resolveOriginThreadTitle,
  type OriginThreadItemInput,
} from '../src/core/decision-board/origin-thread.js';

function makeItem(
  seq: number,
  overrides: Partial<OriginThreadItemInput> = {},
): OriginThreadItemInput {
  return {
    seq,
    title: `事项 ${seq}`,
    state: 'active',
    links: [],
    ...overrides,
  };
}

describe('decision-board origin-thread shared contract', () => {
  it('parses valid thread refs and rejects malformed ones', () => {
    expect(parseBoardThreadRef('oc_cop/omt_abc123')).toEqual({
      ref: 'oc_cop/omt_abc123',
      chatId: 'oc_cop',
      threadId: 'omt_abc123',
    });
    expect(parseBoardThreadRef('  oc_cop/omt_abc123  ')).toEqual({
      ref: 'oc_cop/omt_abc123',
      chatId: 'oc_cop',
      threadId: 'omt_abc123',
    });
    expect(parseBoardThreadRef('oc_cop/om_not_thread')).toBeUndefined();
    expect(parseBoardThreadRef('bad/<at id=all>')).toBeUndefined();
    expect(parseBoardThreadRef('')).toBeUndefined();
    expect(parseBoardThreadRef(undefined)).toBeUndefined();
  });

  it('recognizes generic placeholder labels while keeping meaningful topic labels', () => {
    for (const generic of [
      undefined, '', '  ', '1',
      '管家群对话', '管家主话题', '主话题', '主对话',
      '原话题', '来源话题', '来源对话', 'thread', 'Topic',
      'main topic', 'Main Topic', 'main thread', 'Main Thread',
      'Original Topic', 'source topic', 'Source Thread', 'steward chat',
    ]) {
      expect(isGenericOriginThreadLabel(generic), String(generic)).toBe(true);
    }
    for (const custom of ['原:cultivation-rpg', '游戏设计审查', 'PR #42 架构评审', 'GameRestart执行话题']) {
      expect(isGenericOriginThreadLabel(custom), custom).toBe(false);
    }
    // Generic label "来源话题" falls back to the top-level parent item title.
    const groups = groupItemsByOriginThread([
      makeItem(117, {
        title: 'cultivation-rpg 战斗设计与动作演出深度调研及优化方案',
        links: [{ kind: 'thread', ref: 'oc_src/omt_src117', label: '来源话题' }],
      }),
      makeItem(118, {
        parentSeq: 117,
        title: '[战斗调研D1] 核心战斗玩法',
        links: [
          { kind: 'thread', ref: 'oc_src/omt_src117', label: '来源话题' },
          { kind: 'thread', ref: 'oc_exec/omt_exec118', label: '执行话题' },
        ],
      }),
    ], { stewardChatId: 'oc_cop' });
    expect(groups).toHaveLength(1);
    expect(groups[0]!.title).toBe('cultivation-rpg 战斗设计与动作演出深度调研及优化方案');

    // Generic label "管家主话题" (e.g. #378) also falls back to the real task title.
    const stewardMainGroups = groupItemsByOriginThread([
      makeItem(378, {
        title: 'cultivation-rpg: main @ 755d08c6 打包体量实测与二次缩减空间深度分析（Wave 8）',
        links: [
          { kind: 'thread', ref: 'oc_src/omt_378_main', label: '管家主话题' },
          { kind: 'thread', ref: 'oc_exec/omt_378_codex', label: 'Codex热话题' },
        ],
      }),
    ], { stewardChatId: 'oc_cop' });
    expect(stewardMainGroups).toHaveLength(1);
    expect(stewardMainGroups[0]!.title).toBe('cultivation-rpg: main @ 755d08c6 打包体量实测与二次缩减空间深度分析（Wave 8）');
  });

  it('prefers explicit originThread, then steward-chat thread link, then first valid thread link', () => {
    const item = makeItem(1, {
      links: [
        { kind: 'chat', ref: 'oc_exec' },
        { kind: 'thread', ref: 'oc_exec/omt_exec', label: '执行话题' },
        { kind: 'thread', ref: 'oc_steward/omt_orig', label: '管家群对话' },
      ],
    });

    expect(resolveDirectOriginThread(item, 'oc_steward')).toMatchObject({
      ref: 'oc_steward/omt_orig',
      chatId: 'oc_steward',
      threadId: 'omt_orig',
      source: 'steward_link',
      isStewardChat: true,
    });

    // Without stewardChatId, falls back to first valid thread link.
    expect(resolveDirectOriginThread(item)).toMatchObject({
      ref: 'oc_exec/omt_exec',
      source: 'first_thread_link',
      isStewardChat: false,
    });

    // Explicit originThread overrides links.
    const explicitItem = makeItem(2, {
      originThread: 'oc_steward/omt_explicit',
      links: [{ kind: 'thread', ref: 'oc_steward/omt_other' }],
    });
    expect(resolveDirectOriginThread(explicitItem, 'oc_steward')).toMatchObject({
      ref: 'oc_steward/omt_explicit',
      source: 'explicit',
      isStewardChat: true,
    });
  });

  it('inherits parent origin thread when child has no thread or only dispatch thread, safely handling cycles', () => {
    const parent = makeItem(1, {
      title: 'cultivation-rpg 游戏设计统一性审查',
      links: [{ kind: 'thread', ref: 'oc_cop/omt_root1', label: '管家群对话' }],
    });
    const childDispatchOnly = makeItem(21, {
      parentSeq: 1,
      title: '[W1-U1] 宋风底座',
      links: [{ kind: 'thread', ref: 'oc_exec/omt_w1', label: 'GameRestart执行话题' }],
    });
    const grandchildNoLinks = makeItem(22, {
      parentSeq: 21,
      title: '[W1-U1-sub] 细项',
      links: [],
    });
    const cyclicA = makeItem(90, { parentSeq: 91, links: [] });
    const cyclicB = makeItem(91, { parentSeq: 90, links: [{ kind: 'thread', ref: 'oc_cop/omt_cyc' }] });

    const map = resolveOriginThreadMap([parent, childDispatchOnly, grandchildNoLinks, cyclicA, cyclicB], {
      stewardChatId: 'oc_cop',
    });

    expect(map.get(1)?.ref).toBe('oc_cop/omt_root1');
    expect(map.get(21)).toMatchObject({ ref: 'oc_cop/omt_root1', source: 'inherited', isStewardChat: true });
    expect(map.get(22)).toMatchObject({ ref: 'oc_cop/omt_root1', source: 'inherited', isStewardChat: true });
    // Cycle broken cleanly without infinite loop.
    expect(map.get(91)?.ref).toBe('oc_cop/omt_cyc');
  });

  it('inherits non-steward first_thread_link ancestor origin even when child has its own dispatch thread', () => {
    const parent = makeItem(117, {
      title: '来源群大任务',
      links: [{ kind: 'thread', ref: 'oc_source/omt_source117', label: '来源话题' }],
    });
    const child = makeItem(314, {
      parentSeq: 117,
      title: '派发子任务',
      links: [{ kind: 'thread', ref: 'oc_exec/omt_exec314', label: 'GameRestart执行话题' }],
    });
    const doneChild = makeItem(315, {
      parentSeq: 117,
      title: '另一子任务',
      state: 'done',
      links: [{ kind: 'thread', ref: 'oc_exec/omt_exec315', label: 'GameRestart执行话题' }],
    });

    const map = resolveOriginThreadMap([parent, child, doneChild], { stewardChatId: 'oc_cop' });
    expect(map.get(117)).toMatchObject({
      ref: 'oc_source/omt_source117',
      source: 'first_thread_link',
      isStewardChat: false,
    });
    expect(map.get(314)).toMatchObject({
      ref: 'oc_source/omt_source117',
      source: 'inherited',
      isStewardChat: false,
    });
    expect(map.get(315)).toMatchObject({
      ref: 'oc_source/omt_source117',
      source: 'inherited',
      isStewardChat: false,
    });

    const groups = groupItemsByOriginThread([parent, child, doneChild], {
      stewardChatId: 'oc_cop',
      locale: 'zh',
    });
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ key: 'oc_source/omt_source117', unbound: false, title: '来源群大任务' });
    expect(groups[0]!.items.map(i => i.seq)).toEqual([117, 314, 315]);
  });

  it('prefers higher-priority explicit/steward_link ancestor across first_thread_link middle parents', () => {
    // Grandparent has explicit origin, middle parent and child only carry non-steward dispatch threads.
    const explicitGrandparent = makeItem(1, {
      title: '显式原话题大任务',
      originThread: 'oc_owner/omt_explicit1',
    });
    const middle = makeItem(2, {
      parentSeq: 1,
      title: '中间派发任务',
      links: [{ kind: 'thread', ref: 'oc_mid/omt_mid2', label: '中间任务话题' }],
    });
    const leaf = makeItem(3, {
      parentSeq: 2,
      title: '叶子执行任务',
      links: [{ kind: 'thread', ref: 'oc_exec/omt_exec3', label: '叶子执行话题' }],
    });
    const explicitMap = resolveOriginThreadMap([explicitGrandparent, middle, leaf], { stewardChatId: 'oc_cop' });
    expect(explicitMap.get(2)).toMatchObject({ ref: 'oc_owner/omt_explicit1', source: 'inherited' });
    expect(explicitMap.get(3)).toMatchObject({ ref: 'oc_owner/omt_explicit1', source: 'inherited' });

    // Grandparent has steward_link origin; middle parent has a non-steward first_thread_link.
    const stewardGrandparent = makeItem(11, {
      title: '管家群原话题大任务',
      links: [{ kind: 'thread', ref: 'oc_cop/omt_steward11', label: '管家群对话' }],
    });
    const middle2 = makeItem(12, {
      parentSeq: 11,
      title: '中间非管家话题',
      links: [{ kind: 'thread', ref: 'oc_other/omt_other12', label: '业务来源话题' }],
    });
    const leaf2 = makeItem(13, {
      parentSeq: 12,
      title: '叶子派发任务',
      links: [{ kind: 'thread', ref: 'oc_exec/omt_exec13', label: '派发执行话题' }],
    });
    const stewardMap = resolveOriginThreadMap([stewardGrandparent, middle2, leaf2], { stewardChatId: 'oc_cop' });
    expect(stewardMap.get(12)).toMatchObject({ ref: 'oc_cop/omt_steward11', source: 'inherited', isStewardChat: true });
    expect(stewardMap.get(13)).toMatchObject({ ref: 'oc_cop/omt_steward11', source: 'inherited', isStewardChat: true });
  });

  it('keeps child own explicit or steward_link origin instead of overriding from ancestors', () => {
    const parent = makeItem(1, {
      title: '父任务',
      originThread: 'oc_parent/omt_parent1',
    });
    const childExplicit = makeItem(2, {
      parentSeq: 1,
      title: '显式子任务',
      originThread: 'oc_child/omt_explicit2',
      links: [{ kind: 'thread', ref: 'oc_exec/omt_exec2', label: '执行话题' }],
    });
    const childStewardLink = makeItem(3, {
      parentSeq: 1,
      title: '管家群链接子任务',
      links: [
        { kind: 'thread', ref: 'oc_exec/omt_exec3', label: '执行话题' },
        { kind: 'thread', ref: 'oc_cop/omt_steward3', label: '管家群对话' },
      ],
    });

    const map = resolveOriginThreadMap([parent, childExplicit, childStewardLink], { stewardChatId: 'oc_cop' });
    expect(map.get(1)).toMatchObject({ ref: 'oc_parent/omt_parent1', source: 'explicit' });
    expect(map.get(2)).toMatchObject({ ref: 'oc_child/omt_explicit2', source: 'explicit' });
    expect(map.get(3)).toMatchObject({ ref: 'oc_cop/omt_steward3', source: 'steward_link', isStewardChat: true });
  });

  it('derives distinct group titles even when all links are labeled 管家群对话', () => {
    const items = [
      makeItem(1, {
        title: 'cultivation-rpg 审查',
        links: [{ kind: 'thread', ref: 'oc_cop/omt_1', label: '管家群对话', url: 'https://applink.feishu.cn/t1' }],
      }),
      makeItem(21, {
        parentSeq: 1,
        title: '[W1-U1] 子任务',
        links: [
          { kind: 'thread', ref: 'oc_cop/omt_1', label: '管家群对话' },
          { kind: 'thread', ref: 'oc_exec/omt_exec1', label: '执行话题' },
        ],
      }),
      makeItem(3, {
        title: 'wuxing-duel 审查',
        links: [{ kind: 'thread', ref: 'oc_cop/omt_3', label: '管家群对话' }],
      }),
      makeItem(9, {
        title: 'qinglv-town 审查',
        links: [{ kind: 'thread', ref: 'oc_cop/omt_9', label: '原:青绿良田专项' }],
      }),
      makeItem(15, {
        title: '无话题任务',
        links: [{ kind: 'chat', ref: 'oc_exec' }],
      }),
    ];

    const groups = groupItemsByOriginThread(items, { stewardChatId: 'oc_cop', locale: 'zh' });
    expect(groups.map(g => ({ key: g.key, title: g.title, seqs: g.items.map(i => i.seq), unbound: g.unbound }))).toEqual([
      { key: 'oc_cop/omt_1', title: 'cultivation-rpg 审查', seqs: [1, 21], unbound: false },
      { key: 'oc_cop/omt_3', title: 'wuxing-duel 审查', seqs: [3], unbound: false },
      { key: 'oc_cop/omt_9', title: '原:青绿良田专项', seqs: [9], unbound: false },
      { key: UNBOUND_ORIGIN_THREAD_KEY, title: '未关联原话题', seqs: [15], unbound: true },
    ]);
    expect(groups[0]!.url).toBe('https://applink.feishu.cn/t1');
  });

  it('always places the unbound group last and preserves caller order for bound groups', () => {
    const items = [
      makeItem(10, { title: '无话题先出现', links: [] }),
      makeItem(20, { title: '话题 B', links: [{ kind: 'thread', ref: 'oc_cop/omt_b', label: '管家群对话' }] }),
      makeItem(30, { title: '话题 A', links: [{ kind: 'thread', ref: 'oc_cop/omt_a', label: '管家群对话' }] }),
      makeItem(40, { title: '话题 B 子项', parentSeq: 20, links: [{ kind: 'thread', ref: 'oc_cop/omt_b', label: '管家群对话' }] }),
    ];

    const groups = groupItemsByOriginThread(items, { stewardChatId: 'oc_cop', locale: 'en' });
    expect(groups.map(g => g.key)).toEqual(['oc_cop/omt_b', 'oc_cop/omt_a', UNBOUND_ORIGIN_THREAD_KEY]);
    expect(groups[0]!.items.map(i => i.seq)).toEqual([20, 40]);
    expect(groups[2]!.title).toBe('No original topic');
  });

  it('uses orphan parent.title when parent is filtered out, and honors explicit originThreadTitle first', () => {
    const orphanChild = makeItem(41, {
      parentSeq: 3,
      parent: { seq: 3, title: 'wuxing-duel 总任务' },
      title: '[W2-3] HUD 子任务',
      links: [{ kind: 'thread', ref: 'oc_cop/omt_3', label: '管家群对话' }],
    });
    expect(resolveOriginThreadTitle([orphanChild], { ref: 'oc_cop/omt_3', threadId: 'omt_3' }, 'zh')).toBe('wuxing-duel 总任务');

    const withExplicitTitle = makeItem(42, {
      originThreadTitle: '  显式原话题标题  ',
      title: '任务标题',
      links: [{ kind: 'thread', ref: 'oc_cop/omt_4', label: '自定义标签' }],
    });
    expect(resolveOriginThreadTitle([withExplicitTitle], { ref: 'oc_cop/omt_4', threadId: 'omt_4' }, 'zh')).toBe('显式原话题标题');
  });

  it('filters out the group origin thread link and deduplicates remaining dispatch thread links', () => {
    const links = [
      { kind: 'chat' as const, ref: 'oc_cop' },
      { kind: 'thread' as const, ref: 'oc_cop/omt_orig', label: '管家群对话' },
      { kind: 'thread' as const, ref: 'oc_exec/omt_1', label: 'W1' },
      { kind: 'thread' as const, ref: 'oc_exec/omt_1', label: 'W1 dup' },
      { kind: 'thread' as const, ref: 'oc_exec/omt_2', label: 'W2' },
      { kind: 'thread' as const, ref: 'bad/ref' },
    ];
    expect(filterNonOriginThreadLinks(links, 'oc_cop/omt_orig').map(l => l.ref)).toEqual([
      'oc_exec/omt_1',
      'oc_exec/omt_2',
    ]);
    expect(filterNonOriginThreadLinks(links, UNBOUND_ORIGIN_THREAD_KEY).map(l => l.ref)).toEqual([
      'oc_cop/omt_orig',
      'oc_exec/omt_1',
      'oc_exec/omt_2',
    ]);
  });

  it('stays browser-bundle safe without pulling Node builtins', async () => {
    const result = await build({
      entryPoints: [resolve('src/core/decision-board/origin-thread.ts')],
      bundle: true,
      write: false,
      platform: 'browser',
      format: 'esm',
      target: 'es2022',
      logLevel: 'silent',
    });
    expect(result.outputFiles.length).toBeGreaterThan(0);
  }, 30_000);
});
