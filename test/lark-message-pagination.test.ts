/**
 * client.ts 里四条 `im/v1/messages` 翻页路径的行为钉死（listByThread /
 * listChatMessages / listChatMessagesUntil / listByChatFilter），另覆盖 reaction
 * 两页硬上限对下游可见的完整性元数据。
 *
 * 这四份循环曾是复制粘贴的近乎同构实现，现在共用一个页迭代器；本文件对
 * 请求参数序列、请求次数（提前终止后不许多取一页）、截断/排序/尾部窗口、
 * 错误文案逐条断言，重构前后必须一字不差。
 *
 * history-thread-window.test.ts 另外钉了「尾部而非头部」这条历史坑的端到端形态。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { state, MockClient, ROOT } from './helpers/lark-message-pagination-client.js';

vi.mock('../src/config.js', () => ({
  config: { session: { get dataDir() { return '/tmp/botmux-test'; } } },
}));
vi.mock('../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('../src/utils/user-token.js', () => ({ resolveUserToken: vi.fn(), resolveUserTokenWithScopes: vi.fn() }));
vi.mock('../src/bot-registry.js', () => ({
  loadBotConfigs: vi.fn(() => []),
  LARK_REQUEST_TIMEOUT_MS: 15_000,
  getBotClient: vi.fn(() => new MockClient()),
  getBotUploadClient: vi.fn(() => new MockClient()),
  createDetachedLarkClient: vi.fn(() => new MockClient()),
  getAllBots: vi.fn(() => []),
  getBot: vi.fn(),
  formatLarkError: vi.fn(() => ''),
  LarkTransportDisabledError: class LarkTransportDisabledError extends Error {},
}));
vi.mock('@larksuiteoapi/node-sdk', () => ({ LoggerLevel: { error: 4 }, Client: MockClient }));

/** n 条消息，ids m001..；每第 `otherEvery` 条不属于 ROOT（用于回落路径的过滤）。 */
function build(n: number, opts: { otherEvery?: number; noCreateTime?: boolean } = {}) {
  state.messages = Array.from({ length: n }, (_, i) => {
    const other = opts.otherEvery !== undefined && (i + 1) % opts.otherEvery === 0;
    return {
      message_id: `m${String(i + 1).padStart(3, '0')}`,
      root_id: other ? 'om_other' : ROOT,
      ...(opts.noCreateTime ? {} : { create_time: String(1_700_000_000_000 + i * 1000) }),
    };
  });
}
const ids = (msgs: any[]) => msgs.map(m => m.message_id);
const pageSizes = () => state.listCalls.map(c => c.page_size);
const tokens = () => state.listCalls.map(c => c.page_token);
const range = (a: number, b: number) =>
  Array.from({ length: b - a + 1 }, (_, i) => `m${String(a + i).padStart(3, '0')}`);

beforeEach(() => {
  state.listCalls = [];
  state.threadIdResolvable = true;
  state.failAtListCall = 0;
  state.itemsMissingAtListCall = 0;
  state.reactionPages = [];
  state.reactionCalls = [];
  build(130);
});

describe('listMessagesByThreadId (listByThread)', () => {
  it('请求参数逐字：thread 容器 / Desc / with_sender_name / 首页无 page_token', async () => {
    const { listMessagesByThreadId } = await import('../src/im/lark/client.js');
    await listMessagesByThreadId('cli_x', 'omt_1', 10);
    expect(state.listCalls).toEqual([{
      container_id_type: 'thread', container_id: 'omt_1', page_size: 10,
      sort_type: 'ByCreateTimeDesc', with_sender_name: 'true',
    }]);
    expect(Object.keys(state.listCalls[0])).toEqual(
      ['container_id_type', 'container_id', 'page_size', 'sort_type', 'with_sender_name']);
  });

  it('limit < 单页：一页取够即停，返回最新 N 条且按时间正序', async () => {
    const { listMessagesByThreadId } = await import('../src/im/lark/client.js');
    const out = await listMessagesByThreadId('cli_x', 'omt_1', 3);
    expect(ids(out)).toEqual(['m128', 'm129', 'm130']);
    expect(pageSizes()).toEqual([3]);
  });

  it('limit > 50：page_size 夹到 50，翻页带 page_token，越过 limit 的那页截尾部窗口，不再多取一页', async () => {
    const { listMessagesByThreadId } = await import('../src/im/lark/client.js');
    const out = await listMessagesByThreadId('cli_x', 'omt_1', 80);
    expect(pageSizes()).toEqual([50, 50]); // 100 >= 80 即停，没有第 3 页
    expect(tokens()).toEqual([undefined, '50']);
    expect(ids(out)).toEqual(range(51, 130));
    expect(out).toHaveLength(80);
  });

  it('limit 恰为整页倍数：取满即停', async () => {
    const { listMessagesByThreadId } = await import('../src/im/lark/client.js');
    const out = await listMessagesByThreadId('cli_x', 'omt_1', 100);
    expect(pageSizes()).toEqual([50, 50]);
    expect(ids(out)).toEqual(range(31, 130));
  });

  it('线程比 limit 短：翻到没有 page_token 为止，全部返回', async () => {
    build(7);
    const { listMessagesByThreadId } = await import('../src/im/lark/client.js');
    const out = await listMessagesByThreadId('cli_x', 'omt_1', 50);
    expect(ids(out)).toEqual(range(1, 7));
    expect(state.listCalls).toHaveLength(1);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])('pageSize=%s 视为不限：翻完全部页、全部返回', async (limit) => {
    const { listMessagesByThreadId } = await import('../src/im/lark/client.js');
    const out = await listMessagesByThreadId('cli_x', 'omt_1', limit);
    expect(pageSizes()).toEqual([50, 50, 50]);
    expect(tokens()).toEqual([undefined, '50', '100']);
    expect(ids(out)).toEqual(range(1, 130));
  });

  it('某页没有 items 字段：跳过该页但继续按 page_token 翻', async () => {
    state.itemsMissingAtListCall = 1;
    const { listMessagesByThreadId } = await import('../src/im/lark/client.js');
    const out = await listMessagesByThreadId('cli_x', 'omt_1', 0);
    expect(state.listCalls).toHaveLength(3);
    expect(ids(out)).toEqual(range(1, 80)); // 第 1 页（最新 50 条）整页缺失
  });

  it('业务错误：message 文案逐字 + 结构化 code，且立即抛出不再取页', async () => {
    state.failAtListCall = 2;
    const { listMessagesByThreadId } = await import('../src/im/lark/client.js');
    const err = await listMessagesByThreadId('cli_x', 'omt_1', 0).catch(e => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe('Failed to list thread messages: bot not in chat (code: 230002)');
    expect(err.code).toBe(230002);
    expect(state.listCalls).toHaveLength(2);
  });
});

describe('listChatMessages', () => {
  it('请求参数逐字：chat 容器', async () => {
    const { listChatMessages } = await import('../src/im/lark/client.js');
    await listChatMessages('cli_x', 'oc_1', 10);
    expect(state.listCalls).toEqual([{
      container_id_type: 'chat', container_id: 'oc_1', page_size: 10,
      sort_type: 'ByCreateTimeDesc', with_sender_name: 'true',
    }]);
    expect(Object.keys(state.listCalls[0])).toEqual(
      ['container_id_type', 'container_id', 'page_size', 'sort_type', 'with_sender_name']);
  });

  it('默认 limit=50：一页，最新 50 条正序', async () => {
    const { listChatMessages } = await import('../src/im/lark/client.js');
    const out = await listChatMessages('cli_x', 'oc_1');
    expect(pageSizes()).toEqual([50]);
    expect(ids(out)).toEqual(range(81, 130));
  });

  it('limit=120：50/50/50 三页后截尾部 120', async () => {
    const { listChatMessages } = await import('../src/im/lark/client.js');
    const out = await listChatMessages('cli_x', 'oc_1', 120);
    expect(pageSizes()).toEqual([50, 50, 50]);
    expect(tokens()).toEqual([undefined, '50', '100']);
    expect(ids(out)).toEqual(range(11, 130));
  });

  it.each([0, Number.POSITIVE_INFINITY])('pageSize=%s 不限：全取', async (limit) => {
    const { listChatMessages } = await import('../src/im/lark/client.js');
    const out = await listChatMessages('cli_x', 'oc_1', limit);
    expect(ids(out)).toEqual(range(1, 130));
    expect(state.listCalls).toHaveLength(3);
  });

  it('业务错误文案与 code', async () => {
    state.failAtListCall = 1;
    const { listChatMessages } = await import('../src/im/lark/client.js');
    const err = await listChatMessages('cli_x', 'oc_1', 5).catch(e => e);
    expect(err.message).toBe('Failed to list chat messages: bot not in chat (code: 230002)');
    expect(err.code).toBe(230002);
  });
});

describe('listChatMessagesUntil', () => {
  it('strict progress scans use only the native thread, stop at the exact cursor and reject a missing middle page', async () => {
    const { listChatMessagesUntil } = await import('../src/im/lark/client.js');
    const options = { threadId: 'omt_x', requireCompletePages: true, stopAfter: (item: any) => item.message_id === 'm066' };
    expect(ids(await listChatMessagesUntil('cli_x', 'oc_x', options))).toEqual(range(66, 130));
    expect(state.listCalls).toHaveLength(2);
    for (const call of state.listCalls) expect(call).toMatchObject({ container_id_type: 'thread', container_id: 'omt_x' });
    state.listCalls = [];
    state.itemsMissingAtListCall = 2;
    await expect(listChatMessagesUntil('cli_x', 'oc_x', options)).rejects.toThrow();
    expect(state.listCalls).toHaveLength(2);
  });

  it('默认 page_size=50；不给 stopAfter 则翻完全部页，返回全量正序', async () => {
    const { listChatMessagesUntil } = await import('../src/im/lark/client.js');
    const out = await listChatMessagesUntil('cli_x', 'oc_1');
    expect(pageSizes()).toEqual([50, 50, 50]);
    expect(tokens()).toEqual([undefined, '50', '100']);
    expect(ids(out)).toEqual(range(1, 130));
  });

  it.each([
    [undefined, 50], [Number.NaN, 50], [0, 1], [-5, 1], [7.9, 7], [999, 50], [1, 1],
  ])('options.pageSize=%s → 每页 %s', async (pageSize, expected) => {
    const { listChatMessagesUntil } = await import('../src/im/lark/client.js');
    await listChatMessagesUntil('cli_x', 'oc_1', pageSize === undefined ? {} : { pageSize });
    expect(state.listCalls[0].page_size).toBe(expected);
  });

  it('stopAfter 在页中命中：包含命中那条、之后的不取、不再请求下一页', async () => {
    const { listChatMessagesUntil } = await import('../src/im/lark/client.js');
    const seen: Array<[string, number]> = [];
    const out = await listChatMessagesUntil('cli_x', 'oc_1', {
      pageSize: 10,
      stopAfter: (m, n) => { seen.push([m.message_id, n]); return m.message_id === 'm118'; },
    });
    expect(state.listCalls).toHaveLength(2); // 命中在第 2 页（m121..m112）
    expect(seen.at(0)).toEqual(['m130', 1]);
    expect(seen.at(-1)).toEqual(['m118', 13]);
    expect(ids(out)).toEqual(range(118, 130));
  });

  it('stopAfter 恰在页尾命中：不会为它多取下一页', async () => {
    const { listChatMessagesUntil } = await import('../src/im/lark/client.js');
    const out = await listChatMessagesUntil('cli_x', 'oc_1', {
      pageSize: 10, stopAfter: (_m, n) => n === 10,
    });
    expect(state.listCalls).toHaveLength(1);
    expect(ids(out)).toEqual(range(121, 130));
  });

  it('stopAfter 从不命中：扫到末页为止', async () => {
    build(23);
    const { listChatMessagesUntil } = await import('../src/im/lark/client.js');
    const out = await listChatMessagesUntil('cli_x', 'oc_1', { pageSize: 10, stopAfter: () => false });
    expect(state.listCalls).toHaveLength(3);
    expect(ids(out)).toEqual(range(1, 23));
  });

  it('某页缺 items：跳过继续', async () => {
    state.itemsMissingAtListCall = 2;
    const { listChatMessagesUntil } = await import('../src/im/lark/client.js');
    const out = await listChatMessagesUntil('cli_x', 'oc_1');
    expect(state.listCalls).toHaveLength(3);
    expect(ids(out)).toEqual([...range(1, 30), ...range(81, 130)]);
  });

  it('业务错误：文案与 list chat messages 相同，并带 code', async () => {
    state.failAtListCall = 2;
    const { listChatMessagesUntil } = await import('../src/im/lark/client.js');
    const err = await listChatMessagesUntil('cli_x', 'oc_1').catch(e => e);
    expect(err.message).toBe('Failed to list chat messages: bot not in chat (code: 230002)');
    expect(err.code).toBe(230002);
  });
});

describe('listThreadMessages 回落路径 (listByChatFilter)', () => {
  beforeEach(() => { state.threadIdResolvable = false; });

  it('请求参数逐字；每第 5 条是别的 root 的，被过滤掉', async () => {
    build(40, { otherEvery: 5 });
    const { listThreadMessages } = await import('../src/im/lark/client.js');
    const out = await listThreadMessages('cli_x', 'oc_1', ROOT, 0);
    expect(state.listCalls[0]).toEqual({
      container_id_type: 'chat', container_id: 'oc_1', page_size: 50,
      sort_type: 'ByCreateTimeDesc', with_sender_name: 'true',
    });
    expect(Object.keys(state.listCalls[0])).toEqual(
      ['container_id_type', 'container_id', 'page_size', 'sort_type', 'with_sender_name']);
    expect(out).toHaveLength(32);
    expect(ids(out).every(id => Number(id.slice(1)) % 5 !== 0)).toBe(true);
  });

  it('截断按「过滤后」条数计：够 limit 才停，取尾部窗口并正序', async () => {
    build(130, { otherEvery: 2 }); // 一半属于 ROOT
    const { listThreadMessages } = await import('../src/im/lark/client.js');
    const out = await listThreadMessages('cli_x', 'oc_1', ROOT, 20);
    // 每页 page_size=20（< 50），Desc 取 20 条里约 10 条匹配 → 需 2 页凑够 20
    expect(pageSizes()).toEqual([20, 20]);
    expect(out).toHaveLength(20);
    expect(ids(out)).toEqual(
      range(1, 130).filter((_, i) => (i + 1) % 2 === 1).slice(-20),
    );
  });

  it('匹配数少于 limit（常态）：Math.max(0, …) 保住最老的那批，不被负 slice 吃掉', async () => {
    build(12);
    const { listThreadMessages } = await import('../src/im/lark/client.js');
    const out = await listThreadMessages('cli_x', 'oc_1', ROOT, 50);
    expect(ids(out)).toEqual(range(1, 12));
  });

  it('缺 create_time 的消息按空串排序，不抛', async () => {
    build(6, { noCreateTime: true });
    const { listThreadMessages } = await import('../src/im/lark/client.js');
    const out = await listThreadMessages('cli_x', 'oc_1', ROOT, 50);
    expect(out).toHaveLength(6);
  });

  it('业务错误文案与 code', async () => {
    state.failAtListCall = 1;
    const { listThreadMessages } = await import('../src/im/lark/client.js');
    const err = await listThreadMessages('cli_x', 'oc_1', ROOT, 5).catch(e => e);
    expect(err.message).toBe('Failed to list messages: bot not in chat (code: 230002)');
    expect(err.code).toBe(230002);
  });
});

describe('listMessageReactions completeness metadata', () => {
  function page(start: number, count: number, hasMore: boolean, nextToken?: string) {
    return {
      code: 0,
      data: {
        items: Array.from({ length: count }, (_, i) => ({
          reaction_id: `r_${start + i}`,
          reaction_type: { emoji_type: 'DONE' },
          operator: { operator_id: `ou_${start + i}`, operator_type: 'user' },
        })),
        has_more: hasMore,
        ...(nextToken ? { page_token: nextToken } : {}),
      },
    };
  }

  it('拉取到最后一页时返回完整标记和全部条目', async () => {
    state.reactionPages = [page(0, 50, true, 'next'), page(50, 1, false)];
    const { listMessageReactions } = await import('../src/im/lark/client.js');
    const result = await listMessageReactions('cli_x', 'om_reactions');
    expect(result.reactionsComplete).toBe(true);
    expect(result.items).toHaveLength(51);
    expect(state.reactionCalls.map(call => call.page_token)).toEqual([undefined, 'next']);
    expect(state.reactionCalls.map(call => call.user_id_type)).toEqual(['open_id', 'open_id']);
  });

  it('第二页后仍有更多页时只返回前 100 条并明确标记不完整', async () => {
    state.reactionPages = [page(0, 50, true, 'next'), page(50, 50, true, 'third')];
    const { listMessageReactions } = await import('../src/im/lark/client.js');
    const result = await listMessageReactions('cli_x', 'om_reactions');
    expect(result.items).toHaveLength(100);
    expect(result.reactionsComplete).toBe(false);
    expect(state.reactionCalls).toHaveLength(2);
  });

  it('提供方声称还有更多却缺 page_token 时不伪报完整', async () => {
    state.reactionPages = [page(0, 50, true)];
    const { listMessageReactions } = await import('../src/im/lark/client.js');
    const result = await listMessageReactions('cli_x', 'om_reactions');
    expect(result.items).toHaveLength(50);
    expect(result.reactionsComplete).toBe(false);
    expect(state.reactionCalls).toHaveLength(1);
  });
});
