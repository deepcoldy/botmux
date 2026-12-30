import { describe, it, expect, vi } from 'vitest';
import { dashboardHistoryMessages, filterDashboardHistory, isHistoryResultIncomplete, parseHistoryReadOptions, parseQuotedReadOptions, readHistoryMessages, selectSessionHistoryWindow, shouldIncludeDashboardHistory } from '../src/cli/history-read.js';
import type { ExpandMergeForwardFn, ResolveMergedCardFn } from '../src/cli/quoted-render.js';
import type { GuidanceTurn } from '../src/services/private-guidance.js';

const message = (id: string, type: string, content: unknown, time = 1_700_000_000_000) => ({
  message_id: id, msg_type: type, create_time: String(time), root_id: 'om_root',
  sender: { id: 'ou_sender', sender_type: 'user' },
  body: { content: typeof content === 'string' ? content : JSON.stringify(content) },
});
const deps = () => ({
  expandMergeForward: vi.fn<ExpandMergeForwardFn>(async () => ({ extraResources: [] })),
  resolveMergedCard: vi.fn<ResolveMergedCardFn>(async () => null),
});

describe('history read views', () => {
  it('keeps the default full text and resource keys', async () => {
    const result = await readHistoryMessages('app', [message('om_text', 'text', { text: 'complete '.repeat(100) }), message('om_img', 'image', { image_key: 'img_key' })], parseHistoryReadOptions([]), false, deps());
    expect(result.messages[0]).toMatchObject({ messageId: 'om_text', content: 'complete '.repeat(100).trim() });
    expect(result.messages[1]).toMatchObject({ resources: [{ type: 'image', key: 'img_key' }] });
  });

  it('returns bounded Unicode previews and a resource index without detail reads', async () => {
    const d = deps();
    const input = [message('om_text', 'text', { text: '😀'.repeat(400) }), message('om_card', 'interactive', { body: { elements: [{ tag: 'markdown', content: '请升级至最新版本客户端，以查看内容' }] } }), message('om_forward', 'merge_forward', {}), message('om_img', 'image', { image_key: 'img_key' })];
    const result = await readHistoryMessages('app', input, parseHistoryReadOptions(['--view', 'index']), false, d);
    expect(result.messages[0]).toMatchObject({ previewTruncated: true });
    expect(Array.from((result.messages[0] as any).preview)).toHaveLength(240);
    expect(result.messages[3]).toMatchObject({ resourceCount: 1, resourceTypes: ['image'] });
    expect(result.retrieval.detailsDeferred).toEqual(['om_card', 'om_forward']);
    expect(d.expandMergeForward).not.toHaveBeenCalled();
    expect(d.resolveMergedCard).not.toHaveBeenCalled();
    expect(JSON.stringify(result)).not.toContain('img_key');
    expect(result.messages[0]).not.toHaveProperty('content');
  });

  it('filters times and types before expanding expensive cards', async () => {
    const d = deps();
    const start = Date.parse('2026-11-14T00:00:00+08:00');
    const input = [message('om_early', 'interactive', {}, start - 1), message('om_start', 'text', { text: 'accepted' }, start), message('om_type', 'interactive', {}, start + 1), message('om_end', 'text', { text: 'excluded' }, start + 1000)];
    const options = parseHistoryReadOptions(['--since', '2026-11-14T00:00:00+08:00', '--until', new Date(start + 1000).toISOString(), '--type', 'text']);
    const result = await readHistoryMessages('app', input, options, true, d);
    expect(result.messages.map(m => m.messageId)).toEqual(['om_start']);
    expect(result.retrieval).toMatchObject({ listedCount: 4, metadataMatchedCount: 1, filterScope: 'fetched-window' });
    expect(d.resolveMergedCard).not.toHaveBeenCalled();
  });

  it('searches resolved card text and exposes original structured content', async () => {
    const d = deps();
    d.resolveMergedCard.mockResolvedValue({ text: 'Root cause FOUND', structuredContent: '{"answer":42}', resources: [{ type: 'image', key: 'real_image', name: 'real.jpg' }] } as never);
    const result = await readHistoryMessages('app', [message('om_card', 'interactive', { elements: [] }), message('om_other', 'text', { text: 'unrelated' })], parseHistoryReadOptions(['--query', 'found']), true, d);
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0]).toMatchObject({ content: 'Root cause FOUND', cardJson: { answer: 42 }, resources: [{ key: 'real_image' }] });
    expect(d.resolveMergedCard).toHaveBeenCalledTimes(1);
  });

  it('retains unexpanded cards and forwards as unverified query candidates', async () => {
    const result = await readHistoryMessages('app', [message('om_card', 'interactive', { elements: [] }), message('om_forward', 'merge_forward', {}), message('om_no', 'text', { text: 'unrelated' }), message('om_yes', 'text', { text: 'needle' })], parseHistoryReadOptions(['--view', 'index', '--query', 'needle']), false, deps());
    expect(result.messages.map(m => m.messageId)).toEqual(['om_card', 'om_forward', 'om_yes']);
    expect(result.messages[0]).toMatchObject({ queryMatch: 'deferred' });
    expect(result.messages[2]).not.toHaveProperty('queryMatch');
  });

  it('preserves successful rows and identifies a card detail failure', async () => {
    const d = deps();
    d.resolveMergedCard.mockRejectedValue(new Error('provider unavailable'));
    const result = await readHistoryMessages('app', [message('om_card', 'interactive', {}), message('om_text', 'text', { text: 'needle' })], parseHistoryReadOptions(['--query', 'needle']), true, d);
    expect(result.messages.map(m => m.messageId)).toEqual(['om_card', 'om_text']);
    expect(result.retrieval.detailFailures).toEqual(['om_card']);
    expect(result.messages[0]).toMatchObject({ queryMatch: 'deferred' });
  });

  it('preserves parent and forwarded resource order', async () => {
    const d = deps();
    d.expandMergeForward.mockImplementation(async (_app, _id, parsed) => {
      parsed.content = 'expanded target';
      parsed.msgType = 'merge_forward_expanded';
      return { extraResources: [{ type: 'file', key: 'file_key', name: 'proof.txt' }] } as never;
    });
    const result = await readHistoryMessages('app', [message('om_forward', 'merge_forward', {})], parseHistoryReadOptions(['--type', 'merge_forward_expanded', '--query', 'target']), false, d);
    expect(result.messages[0]).toMatchObject({ msgType: 'merge_forward_expanded', resources: [{ key: 'file_key' }] });
  });

  it('hydrates Format A interactive cards with linkless buttons in full history to recover open_url targets without extra reads for plain or botmux-callback cards', async () => {
    const d = deps();
    d.resolveMergedCard.mockResolvedValue({
      text: '[卡片: 发布单]\n请查看部署\n[打开部署单](https://deploy.example.com/123)',
      structuredContent: '{}',
      resources: [],
    } as never);
    const input = [
      message('om_btn_card', 'interactive', {
        title: '发布单',
        elements: [
          [{ tag: 'text', text: '请查看部署' }],
          [{ tag: 'button', text: '打开部署单', type: 'primary' }],
        ],
      }),
      message('om_plain_card', 'interactive', {
        title: '纯文本卡',
        elements: [[{ tag: 'text', text: '没有按钮' }]],
      }),
      message('om_botmux_cb_card', 'interactive', {
        elements: [[
          { tag: 'text', text: '回复正文' },
          { tag: 'button', text: '🔊 语音总结', value: { action: 'voice_summary', __bm_cb: 1 } },
        ]],
      }),
      message('om_inline_url_card', 'interactive', {
        elements: [[
          { tag: 'button', text: '已有链接', url: 'https://already.example.com/1' },
        ]],
      }),
    ];

    const result = await readHistoryMessages('app', input, parseHistoryReadOptions([]), false, d);
    expect(d.resolveMergedCard).toHaveBeenCalledTimes(1);
    expect(d.resolveMergedCard).toHaveBeenCalledWith('app', 'om_btn_card', expect.anything());
    expect(result.messages[0]).toMatchObject({
      messageId: 'om_btn_card',
      content: '[卡片: 发布单]\n请查看部署\n[打开部署单](https://deploy.example.com/123)',
    });
    expect(result.messages[1]).toMatchObject({ messageId: 'om_plain_card', content: '[卡片: 纯文本卡]\n没有按钮' });
    expect(result.messages[2]).toMatchObject({ messageId: 'om_botmux_cb_card', content: '回复正文' });
    expect(result.messages[3]).toMatchObject({ messageId: 'om_inline_url_card', content: '[已有链接](https://already.example.com/1)' });
    expect(result.retrieval.detailFailures).toEqual([]);
  });

  it('keeps Format A button text when speculative link hydration is unavailable and skips hydration in index view', async () => {
    const d = deps();
    d.resolveMergedCard.mockResolvedValue(null);
    const btnCard = message('om_btn_fallback', 'interactive', {
      title: '工单',
      elements: [[{ tag: 'button', text: '打开工单', type: 'primary' }]],
    });

    const full = await readHistoryMessages('app', [btnCard], parseHistoryReadOptions([]), false, d);
    expect(d.resolveMergedCard).toHaveBeenCalledTimes(1);
    expect(full.messages[0]).toMatchObject({ messageId: 'om_btn_fallback', content: '[卡片: 工单]\n[打开工单]' });
    expect(full.retrieval.detailFailures).toEqual([]);

    d.resolveMergedCard.mockClear();
    const indexed = await readHistoryMessages('app', [btnCard], parseHistoryReadOptions(['--view', 'index']), false, d);
    expect(d.resolveMergedCard).not.toHaveBeenCalled();
    expect(indexed.retrieval.detailsDeferred).toEqual(['om_btn_fallback']);
  });

  it('bounds stalled optional card and merge_forward detail reads without losing listed messages, while still propagating caller cancellation', async () => {
    vi.useFakeTimers();
    try {
      const d = deps();
      d.resolveMergedCard.mockImplementation(() => new Promise(() => {}));
      d.expandMergeForward.mockImplementation(() => new Promise(() => {}));
      const input = [
        message('om_slow_card', 'interactive', { body: { elements: [{ tag: 'markdown', content: '请升级至最新版本客户端，以查看内容' }] } }, 1_000),
        message('om_ok_text', 'text', { text: 'already fetched text survives' }, 2_000),
        message('om_slow_fwd', 'merge_forward', {}, 3_000),
      ];

      const pending = readHistoryMessages('app', input, parseHistoryReadOptions([]), false, d, { detailTimeoutMs: 120 });
      await vi.advanceTimersByTimeAsync(120);
      const result = await pending;

      expect(result.messages.map(m => m.messageId)).toEqual(['om_slow_card', 'om_ok_text', 'om_slow_fwd']);
      expect(result.messages[1]).toMatchObject({ content: 'already fetched text survives' });
      expect(result.retrieval.detailFailures).toEqual(['om_slow_card', 'om_slow_fwd']);
      expect(result.retrieval.detailsDeferred).toEqual(['om_slow_card', 'om_slow_fwd']);

      const caller = new AbortController();
      const canceled = readHistoryMessages('app', input, parseHistoryReadOptions([]), false, d, {
        detailTimeoutMs: 5_000,
        signal: caller.signal,
      });
      const settled = canceled.then(() => ({ ok: true as const }), error => ({ ok: false as const, error }));
      caller.abort(Object.assign(new Error('caller aborted'), { name: 'AbortError' }));
      const outcome = await settled;
      expect(outcome.ok).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Dashboard-private history admission', () => {
  it.each([
    { detailFailureCount: 0, hasPartialGap: false, ambientRootUnavailable: false, expected: false },
    { detailFailureCount: 1, hasPartialGap: false, ambientRootUnavailable: false, expected: true },
    { detailFailureCount: 0, hasPartialGap: true, ambientRootUnavailable: false, expected: true },
    { detailFailureCount: 0, hasPartialGap: false, ambientRootUnavailable: true, expected: true },
    { detailFailureCount: 0, hasPartialGap: true, ambientRootUnavailable: true, expected: true },
  ])('marks history incomplete when detail/pagination/ambient-root boundary is missing: %j', ({ expected, ...input }) => {
    expect(isHistoryResultIncomplete(input)).toBe(expected);
  });

  it.each([
    { scope: 'session', policy: 'normal', excluded: false, expected: true },
    { scope: 'session', policy: 'normal', excluded: true, expected: false },
    { scope: 'session', policy: 'on-demand', excluded: false, expected: false },
    { scope: 'chat', policy: 'normal', excluded: false, expected: false },
  ])('scope=$scope policy=$policy excluded=$excluded', ({ scope, policy, excluded, expected }) => {
    expect(shouldIncludeDashboardHistory(scope, policy, excluded)).toBe(expected);
  });
});

describe('read option validation', () => {
  it.each([['--view', 'wrong'], ['--view', 'index', '--with-card-json'], ['--query'], ['--query', ' '], ['--type', ','], ['--since', 'yesterday'], ['--until', 'invalid'], ['--since', '2026-11-15', '--until', '2026-11-14']])('rejects invalid history options before reads: %j', (...args) => {
    expect(() => parseHistoryReadOptions(args)).toThrow();
  });
  it('reads --flag=value the same as --flag value, since both spellings pass the unknown-flag gate', () => {
    const spaced = parseHistoryReadOptions(['--view', 'index', '--query', 'queue', '--type', 'text,interactive', '--since', '2026-11-14T00:00:00+08:00', '--until', '2026-11-15T00:00:00+08:00']);
    expect(parseHistoryReadOptions(['--view=index', '--query=queue', '--type=text,interactive', '--since=2026-11-14T00:00:00+08:00', '--until=2026-11-15T00:00:00+08:00'])).toEqual(spaced);
    expect(spaced).toMatchObject({ view: 'index', query: 'queue', types: ['text', 'interactive'] });
    for (const args of [['--view='], ['--view=wrong'], ['--type='], ['--type=,'], ['--query='], ['--since=yesterday'], ['--view=index', '--with-card-json']]) {
      expect(() => parseHistoryReadOptions(args), JSON.stringify(args)).toThrow();
    }
  });
  it('accepts the inline --session-id=<id> spelling for quoted', () => {
    expect(parseQuotedReadOptions(['om_one', '--session-id=session'])).toEqual({ messageIds: ['om_one'], batch: false, download: true });
    expect(() => parseQuotedReadOptions(['om_one', '--session-id='])).toThrow('--session-id requires a value');
  });
  it('deduplicates a quoted batch and skips the session-id value', () => {
    expect(parseQuotedReadOptions(['om_one', '--session-id', 'session', '--no-download', 'om_two', 'om_one', '--raw'])).toEqual({ messageIds: ['om_one', 'om_two'], batch: true, download: false });
    expect(parseQuotedReadOptions(['om_one'])).toEqual({ messageIds: ['om_one'], batch: false, download: true });
    expect(parseQuotedReadOptions(['om_one', 'om_one'])).toEqual({ messageIds: ['om_one'], batch: false, download: true });
  });
  it('applies the 20-id cap after deduplication rather than on raw args', () => {
    const repeated = [...Array.from({ length: 20 }, (_, index) => `om_${index}`), 'om_0'];
    expect(parseQuotedReadOptions(repeated)).toMatchObject({ messageIds: Array.from({ length: 20 }, (_, index) => `om_${index}`), batch: true });
    expect(() => parseQuotedReadOptions(Array.from({ length: 21 }, (_, index) => `om_${index}`))).toThrow('at most 20');
  });
  it.each([[], ['--session-id'], ['om_one', '--unknown'], ['oc_chat'], Array.from({ length: 21 }, (_, index) => `om_${index}`)].map(args => ({ args })))('rejects invalid quoted inputs: $args', ({ args }) => {
    expect(() => parseQuotedReadOptions(args)).toThrow();
  });
});

describe('dashboard history projection', () => {
  const turn = (over: Partial<GuidanceTurn>): GuidanceTurn => ({
    id: 'turn', input: '问题', answer: '答复', draft: '未发布草稿',
    askedAt: 1_000, answeredAt: 2_000, state: 'guided', ...over,
  });

  it('projects a guided turn into an ordered user/assistant pair with metadata-only attachments', () => {
    const messages = dashboardHistoryMessages([turn({
      id: 't1',
      attachments: [{ name: 'sample.log', mimeType: 'text/plain' }],
    })]);
    expect(messages.map(m => [m.role, m.createTime, m.content])).toEqual([
      ['user', '1000', '问题'],
      ['assistant', '2000', '答复'],
    ]);
    expect(messages[0]).toMatchObject({ source: 'dashboard', visibility: 'private', turnId: 't1', msgType: 'text' });
    expect(messages[0]?.attachments).toEqual([{ name: 'sample.log', mimeType: 'text/plain' }]);
    // Draft text and attachment bytes never live in the projected record.
    expect(JSON.stringify(messages)).not.toContain('未发布草稿');
  });

  it('excludes non-guided turns even when recovery stamped an answeredAt', () => {
    // Restart recovery flips a stale running turn to failed and sets answeredAt
    // (private-guidance.ts). The timestamp alone must not surface the request.
    const recoveredFailed = turn({ id: 'failed-recovered', state: 'failed', answeredAt: 3_000 });
    const failedWithoutAnswer = turn({ id: 'failed-append', state: 'failed', answer: '', answeredAt: undefined });
    const running = turn({ id: 'running', state: 'running', answer: '' });
    expect(dashboardHistoryMessages([recoveredFailed, failedWithoutAnswer, running])).toEqual([]);
  });

  it('keeps legacy successful turns that carry no explicit state', () => {
    const legacy = turn({ id: 'legacy', state: undefined });
    expect(dashboardHistoryMessages([legacy]).map(m => m.role)).toEqual(['user', 'assistant']);
  });

  it('merges Feishu and dashboard items by time and keeps only the trailing limit', () => {
    const feishu = [
      { message_id: 'f3', create_time: '3000' },
      { message_id: 'f1', create_time: '1000' },
    ];
    const dashboard = dashboardHistoryMessages([turn({ id: 'd2', askedAt: 2_000, answeredAt: 2_500, input: '后台问', answer: '后台答' })]);
    const window = selectSessionHistoryWindow(feishu, dashboard, 3);
    expect(window.countLimitReached).toBe(true);
    expect(window.feishu.map(m => m.message_id)).toEqual(['f3']);
    expect(window.dashboard.map(m => m.role)).toEqual(['user', 'assistant']);
    // Under the cap everything is retained and the limit flag is false.
    const full = selectSessionHistoryWindow(feishu, dashboard, 50);
    expect(full.countLimitReached).toBe(false);
    expect(full.feishu).toHaveLength(2);
    expect(full.dashboard).toHaveLength(2);
  });

  it('filters dashboard rows by query (including attachment names), time and index preview', () => {
    const messages = dashboardHistoryMessages([turn({
      id: 't1', input: '这次故障要重新构建吗', answer: '用已有产物',
      attachments: [{ name: 'sample.log', mimeType: 'text/plain' }],
    }), turn({ id: 't2', input: '另一个问题', answer: '另一个答复', askedAt: 9_000, answeredAt: 9_500 })]);
    const byAttachment = filterDashboardHistory(messages, parseHistoryReadOptions(['--query', 'sample.log']));
    expect(byAttachment).toHaveLength(1);
    expect(byAttachment[0]).toMatchObject({ turnId: 't1', role: 'user' });

    const indexed = filterDashboardHistory(messages, parseHistoryReadOptions(['--view', 'index', '--query', '构建']));
    expect(indexed).toHaveLength(1);
    expect(indexed[0]).toMatchObject({ turnId: 't1', preview: '这次故障要重新构建吗', resourceCount: 1, detailsDeferred: false });
    expect(indexed[0]).not.toHaveProperty('content');

    const bounded = filterDashboardHistory(messages, parseHistoryReadOptions(['--since', new Date(5_000).toISOString()]));
    expect(bounded.map(m => m.turnId)).toEqual(['t2', 't2']);
  });

  it('coerces wrong-typed JSON fields without throwing in full/index/query views', () => {
    // Legal JSON, but field types disagree with the schema (Kimi R2 P2).
    const malformed = [{
      id: 'bad-type', input: 42, answer: 7, draft: '', state: 'guided', askedAt: 1, answeredAt: 2,
      attachments: [
        { name: 99, mimeType: 'text/plain' },
        { name: 'ok.log' },
        { name: '' },
        null,
        'not-an-object',
      ],
    }] as unknown as Parameters<typeof dashboardHistoryMessages>[0];
    const full = dashboardHistoryMessages(malformed);
    expect(full).toHaveLength(2);
    expect(full[0]).toMatchObject({ role: 'user', content: '42', turnId: 'bad-type' });
    expect(full[1]).toMatchObject({ role: 'assistant', content: '7' });
    expect(full[0]?.attachments?.map(a => a.name)).toEqual(['99', 'ok.log']);

    // Index rendering used to call content.replace on a number and throw.
    const indexed = filterDashboardHistory(full, parseHistoryReadOptions(['--view', 'index']));
    expect(indexed[0]).toMatchObject({ preview: '42', previewTruncated: false, resourceCount: 2 });
    expect(() => filterDashboardHistory(full, parseHistoryReadOptions(['--view', 'index', '--query', '42']))).not.toThrow();
    expect(filterDashboardHistory(full, parseHistoryReadOptions(['--query', '42']))).toHaveLength(1);
    expect(filterDashboardHistory(full, parseHistoryReadOptions(['--query', '7']))).toHaveLength(1);
    expect(filterDashboardHistory(full, parseHistoryReadOptions(['--query', 'ok.log']))).toHaveLength(1);
  });

  it('returns no rows for a non-array or non-object turn record', () => {
    expect(dashboardHistoryMessages(null)).toEqual([]);
    expect(dashboardHistoryMessages({ turns: [] })).toEqual([]);
    expect(dashboardHistoryMessages([null, 42, 'x', { id: 'ok', askedAt: 1, answeredAt: 2, input: 'hi', state: 'guided' }])).toHaveLength(1);
  });
});
