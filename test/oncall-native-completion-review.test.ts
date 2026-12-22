import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ config: { session: { dataDir: '' } }, bot: { config: { brand: 'feishu', oncallGroup: {} as any } },
  update: vi.fn(), withdraw: vi.fn(), invite: vi.fn(), merge: vi.fn(), membership: vi.fn(), thread: vi.fn() }));
vi.mock('../src/config.js', () => ({ config: mocks.config }));
vi.mock('../src/bot-registry.js', () => ({ getBot: () => mocks.bot }));
vi.mock('../src/im/lark/md-card.js', () => ({ omitReplyCardImages: (card: string) => card }));
vi.mock('../src/im/lark/client.js', () => ({ updateMessage: mocks.update, deleteMessage: mocks.withdraw, getChatInviteLink: mocks.invite,
  forwardMessage: vi.fn(), mergeForwardMessages: mocks.merge, isBotInChat: mocks.membership, listThreadMessagesWithContext: mocks.thread }));
import { OncallFormStore } from '../src/services/oncall-form-store.js';
import { OncallGroupStore, type OncallGroupSource } from '../src/services/oncall-group-store.js';
import { reconcileNativeOncallSubmissions, retryPendingOncallHandoffs, startOncallHandoffRecovery } from '../src/im/lark/oncall-group.js';
import { logger } from '../src/utils/logger.js';
import { readNativeOncallResultCandidates } from '../src/services/oncall-platform.js';
import { loadOncallGroupTarget } from '../src/services/oncall-group-client.js';
let dir: string, now: number, fetcher: ReturnType<typeof vi.fn>, rows: any[];
const source: OncallGroupSource = { appId: 'app', sessionId: 'old', chatId: 'oc_source', rootId: 'om_q1', questionId: 'om_q1', messageId: 'om_a1', answer: 'old answer' };
const json = (data: unknown) => new Response(JSON.stringify({ code: 0, data }));
beforeEach(() => {
  vi.resetAllMocks(); vi.useFakeTimers({ toFake: ['Date'] }); now = Date.parse('2026-01-01T00:00:00Z'); vi.setSystemTime(now);
  dir = mkdtempSync(join(tmpdir(), 'native-completion-review-')); mocks.config.session.dataDir = dir;
  mocks.bot.config.oncallGroup = { enabled: true, chatIds: ['oc_source'], flowMode: 'classify', formDisplay: 'thread_card', forwardMode: 'merge' };
  writeFileSync(join(dir, 'oncall-group-targets.json'), JSON.stringify({ app: { tenantId: 12, endpoint: 'https://oncall.example.test/api/inf/v1/chat/', emailDomain: 'example.test' } }));
  vi.stubEnv('ONCALL_SERVICE_SECRET', 'secret');
  const groups = new OncallGroupStore(dir); groups.registerTurn('app', 'old', 'om_q1', { chatId: source.chatId, rootId: source.rootId });
  groups.recordSource({ ...source, cardJson: JSON.stringify({ schema: '2.0', body: { elements: [] } }) });
  mocks.update.mockResolvedValue(undefined); mocks.withdraw.mockResolvedValue(true); mocks.membership.mockResolvedValue(true);
  mocks.invite.mockResolvedValue('https://applink.feishu.cn/client/chat/chatter/add_by_link?link_token=fixture');
  mocks.merge.mockResolvedValue({ messageId: 'om_receipt', invalidMessageIds: [] });
  mocks.thread.mockResolvedValue({ verifiedThread: true, messages: [{ message_id: 'om_q1', create_time: String(now - 1000) }, { message_id: 'om_a1', create_time: String(now) }] });
  rows = [{ id: 1234, tenant_id: 12, source_location: 'https://oncall.example.test/chat?bm_form=synthetic', originator_user: 'actor', oncall_question_type_id: 34,
    region: 'cn', stage: 'launch_oncall', chat_id: '123456789', oncall_start_time: new Date(now + 1000).toISOString() }];
  fetcher = vi.fn(async (url: string) => json(url.includes('oncall_flow/list') ? rows : 'oc_destination')); vi.stubGlobal('fetch', fetcher);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.useRealTimers(); rmSync(dir, { recursive: true, force: true }); });
function draft(hosted = false, draftSource = source, username = 'actor') {
  const d = new OncallFormStore(dir).open({ appId: 'app', ownerOpenId: 'ou_actor', source: draftSource, messageId: 'om_form', visibility: 'thread',
    description: 'synthetic question', choices: { regions: { cn: [] } }, region: 'cn', typeId: 34, priority: 'P2',
    targetFingerprint: JSON.stringify(loadOncallGroupTarget(dir, 'app')), nativeFormLink: 'https://oncall.example.test/chat',
    nativeSubmission: { attempts: [{ sourceLocation: rows[0].source_location, username, preparedAtMs: now,
      ...(hosted ? { hostedSourceLocation: rows[0].source_location } : {}),
      policyFingerprint: JSON.stringify(mocks.bot.config.oncallGroup), forwardMode: 'merge', typeId: 34, region: 'cn' }] } });
  vi.setSystemTime(now + 5000); return d;
}
const current = (d: any) => new OncallFormStore(dir).use('app', d.id, 'ou_actor', async value => ({ ...value }), { allowClosed: true });
function changeTarget() { const target = loadOncallGroupTarget(dir, 'app'); writeFileSync(join(dir, 'oncall-group-targets.json'), JSON.stringify({ app: { ...target, tenantId: 99 } })); }

async function reconcileAndDeliver() {
  await reconcileNativeOncallSubmissions('app');
  await retryPendingOncallHandoffs('app');
}

describe('native completion independent review', () => {
  it.each([
    { hosted: true, age: 5_000, nextQueryAfter: 5_000 },
    { hosted: true, age: 120_000, nextQueryAfter: 15_800 },
    { hosted: false, age: 5_000, nextQueryAfter: 15_800 },
  ])('uses the expected polling cadence for a draft aged $age ms (hosted=$hosted)', async ({ hosted, age, nextQueryAfter }) => {
    draft(hosted);
    vi.setSystemTime(now + age);
    fetcher.mockImplementation(async () => json([]));
    fetcher.mockImplementationOnce(async () => {
      vi.setSystemTime(now + age + 800);
      return json([]);
    });
    await reconcileNativeOncallSubmissions('app');
    const queries = fetcher.mock.calls.length;
    expect(queries).toBeGreaterThan(0);
    vi.setSystemTime(now + age + nextQueryAfter - 1);
    await reconcileNativeOncallSubmissions('app');
    expect(fetcher).toHaveBeenCalledTimes(queries);
    vi.setSystemTime(now + age + nextQueryAfter);
    await reconcileNativeOncallSubmissions('app');
    expect(fetcher).toHaveBeenCalledTimes(queries * 2);
  });
  it.each([true, false])('skips overlapping queries and backs off from the end of a failure (hosted=%s)', async hosted => {
    draft(hosted);
    let fail!: (error: Error) => void;
    fetcher.mockImplementationOnce(() => new Promise<Response>((_resolve, reject) => { fail = reject; }));
    const first = reconcileNativeOncallSubmissions('app');
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    vi.setSystemTime(now + 25_000);
    const overlapping = reconcileNativeOncallSubmissions('app');
    fail(new Error('temporary lookup failure'));
    await Promise.all([first, overlapping]);
    vi.setSystemTime(now + 84_999);
    await reconcileNativeOncallSubmissions('app');
    expect(fetcher).toHaveBeenCalledOnce();
    vi.setSystemTime(now + 85_000);
    await reconcileNativeOncallSubmissions('app');
    if (hosted) {
      // Master rechecks a hosted exact match from the beginning before adoption.
      expect(new OncallGroupStore(dir).getRequest(source)).toBeUndefined();
      vi.setSystemTime(now + 90_000);
      await reconcileNativeOncallSubmissions('app');
    }
    expect(new OncallGroupStore(dir).getRequest(source)?.status).toBe('succeeded');
  });
  it('refreshes and forwards an already confirmed handoff during a slow native lookup', async () => {
    draft(true);
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(now + 5_000);
    const ready = { ...source, sessionId: 'ready', questionId: 'om_q2', messageId: 'om_a2',
      cardJson: JSON.stringify({ schema: '2.0', body: { elements: [] } }) };
    const groups = new OncallGroupStore(dir);
    groups.recordSource(ready);
    groups.adoptNativeGroup(ready, 'ou_actor', { flowId: '5678', openChatId: 'oc_ready' },
      { messageIds: [ready.questionId, ready.messageId], cutoffMs: Date.now(), forwardMode: 'merge' });
    let finishLookup!: () => void;
    fetcher.mockImplementationOnce(() => new Promise<Response>(resolve => { finishLookup = () => resolve(json(rows)); }));
    let finishForward!: () => void;
    mocks.merge.mockImplementationOnce(() => new Promise(resolve => {
      finishForward = () => resolve({ messageId: 'om_receipt', invalidMessageIds: [] });
    }));
    let markReadyCardPatched!: () => void;
    const readyCardPatched = new Promise<void>(resolve => { markReadyCardPatched = resolve; });
    mocks.update.mockImplementation(async (_app: string, message: string) => {
      if (message === ready.messageId) markReadyCardPatched();
    });
    const warnings = vi.spyOn(logger, 'warn');
    const stop = startOncallHandoffRecovery('app');
    try {
      await vi.waitFor(() => expect(mocks.merge).toHaveBeenCalledOnce());
      expect(fetcher).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(mocks.merge).toHaveBeenCalledOnce();
      expect(fetcher).toHaveBeenCalledOnce();
      finishForward();
      // Slow forwarding and dynamic imports must not consume the durable-state wait budget.
      await readyCardPatched;
      await vi.waitFor(() => expect(groups.getRequest(ready)?.cardRefreshPending).toBe(false));
      expect(groups.getRequest(ready)?.forwardedMessageIds?.[ready.questionId]).toBe('om_receipt');
      const raw = mocks.update.mock.calls.find(([, message]) => message === ready.messageId)?.[2];
      const button = JSON.parse(raw).body.elements.at(-1).columns.at(-1).elements[0];
      expect(button.behaviors[0]).toMatchObject({ type: 'open_url', default_url: expect.stringContaining('add_by_link') });
      stop();
      finishLookup();
      await vi.waitFor(() => expect(warnings).toHaveBeenCalledWith(expect.stringContaining('Native submission reconciliation will retry')));
      await vi.advanceTimersByTimeAsync(60_000);
      expect(groups.getRequest(source)).toBeUndefined();
      expect(fetcher.mock.calls.filter(([url]) => String(url).includes('oncall_flow/list'))).toHaveLength(1);
      expect(mocks.merge).toHaveBeenCalledOnce();
    } finally {
      stop();
      finishLookup?.();
      finishForward?.();
    }
  });
  it('keeps checking recent hosted forms while a legacy page lookup is stalled', async () => {
    draft(false);
    draft(true, { ...source, sessionId: 'recent', questionId: 'om_recent' }, 'recent_actor');
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(now + 5_000);
    let releaseLegacy!: () => void;
    const pendingLegacy = new Promise<void>(resolve => { releaseLegacy = resolve; });
    const queried: string[] = [];
    fetcher.mockImplementation(async (_url: string, options: RequestInit) => {
      const filters = JSON.parse(String(options.body)).filter_fields as Array<{ field: string; value: unknown }>;
      if (filters.some(filter => filter.field === 'originator_user' && filter.value === 'actor')) {
        queried.push('legacy');
        await pendingLegacy;
      } else if (filters.some(filter => filter.field === 'source_location')) {
        queried.push('hosted');
      }
      return json([]);
    });
    const stop = startOncallHandoffRecovery('app');
    try {
      await vi.waitFor(() => expect(queried.sort()).toEqual(['hosted', 'legacy']));
      await vi.waitFor(() => expect(vi.getTimerCount()).toBe(2)); // hosted and handoff only
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() => expect(queried.filter(query => query === 'hosted')).toHaveLength(2));
      expect(queried.filter(query => query === 'legacy')).toHaveLength(1);
    } finally {
      stop();
      releaseLegacy();
    }
  });
  it.each(['disabled', 'target', 'ownership'])('does not adopt after %s changes during the platform lookup', async intervention => {
    draft(); let release!: () => void; let owns = true;
    const pending = new Promise<void>(resolve => { release = resolve; });
    fetcher.mockImplementationOnce(async () => { await pending; return json(rows); });
    const run = reconcileNativeOncallSubmissions('app', () => owns); await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    if (intervention === 'disabled') mocks.bot.config.oncallGroup.enabled = false;
    if (intervention === 'target') changeTarget();
    if (intervention === 'ownership') owns = false;
    release(); await run;
    expect(new OncallGroupStore(dir).getRequest(source)).toBeUndefined(); expect(mocks.update).not.toHaveBeenCalled(); expect(mocks.merge).not.toHaveBeenCalled();
  });
  it('rechecks configuration after reading the conversation and before the atomic group adoption', async () => {
    draft(); mocks.thread.mockImplementationOnce(async () => { changeTarget(); return { verifiedThread: true, messages: [
      { message_id: 'om_q1', create_time: String(now - 1000) }, { message_id: 'om_a1', create_time: String(now) }] }; });
    await reconcileNativeOncallSubmissions('app');
    expect(new OncallGroupStore(dir).getRequest(source)).toBeUndefined(); expect(mocks.update).not.toHaveBeenCalled();
  });
  it('resumes from the durable successful adoption after an interrupted caller, without a second platform lookup', async () => {
    const d = draft(); const original = OncallGroupStore.prototype.adoptNativeGroup;
    vi.spyOn(OncallGroupStore.prototype, 'adoptNativeGroup').mockImplementationOnce(function (...args) { original.apply(this, args); throw new Error('caller interrupted after write'); });
    await reconcileNativeOncallSubmissions('app'); const first = new OncallGroupStore(dir).getRequest(source)!;
    expect(first).toMatchObject({ status: 'succeeded', openChatId: 'oc_destination' }); expect((await current(d)).closed).not.toBe(true);
    const queries = fetcher.mock.calls.length; vi.setSystemTime(now + 70000); await reconcileAndDeliver();
    expect(fetcher).toHaveBeenCalledTimes(queries); expect(new OncallGroupStore(dir).getRequest(source)?.attemptId).toBe(first.attemptId);
    expect(mocks.merge).toHaveBeenCalledOnce(); expect((await current(d)).nativeSubmission?.completed).toBe(true);
  });
  it('retries a failed form withdrawal after forwarding completes, without repeating the forwarded messages', async () => {
    const d = draft(); mocks.withdraw.mockResolvedValueOnce(false);
    await reconcileAndDeliver(); expect(mocks.merge).toHaveBeenCalledOnce(); expect((await current(d)).nativeSubmission?.completed).not.toBe(true);
    vi.setSystemTime(now + 70000); await reconcileAndDeliver();
    expect(mocks.withdraw).toHaveBeenCalledTimes(2); expect(mocks.merge).toHaveBeenCalledOnce(); expect((await current(d)).nativeSubmission?.completed).toBe(true);
  });
  it.each(['refresh', 'withdraw'] as const)('keeps native cleanup recoverable after losing ownership during %s', async stage => {
    const d = draft();
    await new OncallFormStore(dir).use('app', d.id, 'ou_actor', async value => {
      value.source.cardJson = JSON.stringify({ schema: '2.0', body: { elements: [] } });
    });
    let owns = true;
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const boundary = stage === 'refresh' ? mocks.update : mocks.withdraw;
    boundary.mockImplementationOnce(async () => { await wait; return true; });
    const run = reconcileNativeOncallSubmissions('app', () => owns);
    await vi.waitFor(() => expect(boundary).toHaveBeenCalledOnce());
    owns = false; release(); await run;
    expect(mocks.withdraw).toHaveBeenCalledTimes(stage === 'refresh' ? 0 : 1);
    expect((await current(d)).nativeSubmission?.completed).not.toBe(true);
    const attempt = new OncallGroupStore(dir).getRequest(source)!.attemptId;
    vi.setSystemTime(now + 70_000);
    await reconcileAndDeliver();
    expect((await current(d)).nativeSubmission?.completed).toBe(true);
    expect(new OncallGroupStore(dir).getRequest(source)?.attemptId).toBe(attempt);
    expect(fetcher.mock.calls.filter(([url]) => String(url).includes('oncall_flow/list'))).toHaveLength(1);
    expect(mocks.merge).toHaveBeenCalledOnce();
  });
  it('bounds the old conversation at the next session while keeping that session unbound', async () => {
    draft(); const fresh = { ...source, sessionId: 'new', questionId: 'om_q2', messageId: 'om_a2' }; const groups = new OncallGroupStore(dir);
    groups.registerTurn('app', 'new', 'om_q2', { chatId: source.chatId, rootId: source.rootId }); groups.recordSource(fresh);
    mocks.thread.mockResolvedValue({ verifiedThread: true, messages: [
      { message_id: 'om_q1', create_time: String(now - 1000) }, { message_id: 'om_a1', create_time: String(now) },
      { message_id: 'om_q2', create_time: String(now + 200) }, { message_id: 'om_a2', create_time: String(now + 400) },
    ] });
    await reconcileAndDeliver();
    expect(groups.getRequest(source)).toMatchObject({ status: 'succeeded', messageIdsSnapshot: ['om_q1', 'om_a1'] });
    expect(groups.getRequest(fresh)).toBeUndefined(); expect(mocks.merge.mock.calls[0][1]).toEqual(['om_q1', 'om_a1']);
  });
  it('ignores a cancelled candidate even when its earlier directory scan still included the form', async () => {
    const d = draft(); const prior = new OncallFormStore(dir).pendingNativeSubmissions('app');
    await new OncallFormStore(dir).use('app', d.id, 'ou_actor', async (value, persist) => { value.closed = true; delete value.nativeSubmission; persist(); });
    vi.spyOn(OncallFormStore.prototype, 'pendingNativeSubmissions').mockReturnValueOnce(prior);
    await reconcileNativeOncallSubmissions('app'); expect(fetcher).not.toHaveBeenCalled(); expect(new OncallGroupStore(dir).getRequest(source)).toBeUndefined();
  });
  it('completes a draft closed between its two persistence writes without re-querying the platform', async () => {
    const d = draft();
    new OncallGroupStore(dir).adoptNativeGroup(source, 'ou_actor', { flowId: '1234', openChatId: 'oc_destination' },
      { messageIds: ['om_q1', 'om_a1'], cutoffMs: now + 1000, forwardMode: 'merge' });
    await new OncallFormStore(dir).use('app', d.id, 'ou_actor', async (value, persist) => {
      value.closed = true; persist(); // interrupted here: closure durable, completed flag not yet
    }, { allowClosed: true });
    await reconcileNativeOncallSubmissions('app');
    expect(fetcher.mock.calls.filter(([url]) => String(url).includes('oncall_flow/list'))).toHaveLength(0);
    expect((await current(d)).nativeSubmission?.completed).toBe(true);
  });
  it('preserves an uncertain ordinary request that takes ownership while the native lookup waits', async () => {
    draft(); let release!: () => void; const pending = new Promise<void>(resolve => { release = resolve; });
    fetcher.mockImplementationOnce(async () => { await pending; return json(rows); });
    const run = reconcileNativeOncallSubmissions('app'); await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    const groups = new OncallGroupStore(dir); groups.claim(source, 'ou_other'); const before = groups.getRequest(source)!;
    groups.finish(source, { ...before, status: 'unknown' }, before.attemptId);
    release(); await run;
    expect(groups.getRequest(source)).toMatchObject({ status: 'unknown', attemptId: before.attemptId, operatorOpenId: 'ou_other' });
    expect(mocks.update).not.toHaveBeenCalled(); expect(mocks.merge).not.toHaveBeenCalled();
  });
});


describe('native normalized source matching review', () => {
  const target = { tenantId: 12, endpoint: 'https://oncall.example.test/api/inf/v1/chat/', emailDomain: 'example.test' };
  const expected = { sourceLocation: 'https://oncall.example.test/chat?bm_form=wanted&bizFrom=botmux', username: 'actor', typeId: 34, region: 'cn' };
  it('does not adopt an order for a different form even when all business fields agree', async () => {
    rows[0].source_location = 'https://oncall.example.test/chat?bm_form=other&bizFrom=lark';
    await expect(readNativeOncallResultCandidates(target, 'secret', expected, fetcher)).resolves.toEqual([]);
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it.each(['https://another.example.test/chat?bm_form=wanted', 'https://oncall.example.test/another?bm_form=wanted',
    'https://oncall.example.test/chat?bm_form=wanted&bm_form=other'])('rejects an untrusted origin, path or duplicated correlation: %s', async location => {
    rows[0].source_location = location;
    await expect(readNativeOncallResultCandidates(target, 'secret', expected, fetcher)).resolves.toEqual([]);
    expect(fetcher).toHaveBeenCalledOnce();
  });
  it('rechecks a legacy exact source when the gateway returns unrelated rows', async () => {
    const legacy = { ...expected, sourceLocation: 'https://oncall.example.test/chat?legacy=1' };
    rows = [
      { ...rows[0], source_location: legacy.sourceLocation },
      { ...rows[0], id: 1235, source_location: 'https://oncall.example.test/chat?legacy=other' },
      { ...rows[0], id: 5678, source_location: legacy.sourceLocation },
    ];
    fetcher.mockImplementation(async (url: string, options: any) => {
      if (!url.includes('/oncall_flow/list')) return json('oc_destination');
      return json(rows.slice(0, JSON.parse(options.body).page_size));
    });
    const progress: any = { checkpoint: undefined, save(next: any) { progress.checkpoint = next; } };
    await expect(readNativeOncallResultCandidates(target, 'secret', legacy, fetcher, progress)).resolves.toEqual([]);
    expect(progress.checkpoint).toMatchObject({ afterId: 0, verifyFlowId: 1234 });
    await expect(readNativeOncallResultCandidates(target, 'secret', legacy, fetcher, progress))
      .rejects.toThrow('同一表单存在多个工单');
  });

  it('rejects non-monotonic IDs between pages', async () => {
    const other = { ...rows[0], source_location: 'https://oncall.example.test/chat?bm_form=other' };
    fetcher.mockImplementation(async (_url: string, options: any) => {
      const filters = JSON.parse(options.body).filter_fields;
      const cursor = filters.find((filter: any) => filter.field === 'id' && filter.operator === 'greater_or_equals');
      return json(cursor ? [{ ...other, id: 100 }]
        : Array.from({ length: 100 }, (_, i) => ({ ...other, id: i + 1 })));
    });
    await expect(readNativeOncallResultCandidates(target, 'secret', expected, fetcher)).rejects.toThrow('Oncall 工单分页未按 ID 推进');
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
  it('ignores a checkpoint bound to a different query key', async () => {
    const wanted = { ...rows[0], id: 1, source_location: expected.sourceLocation };
    let payload: any;
    fetcher.mockImplementation(async (url: string, options: any) => {
      if (url.includes('/oncall_flow/list')) { payload = JSON.parse(options.body); return json([wanted]); }
      return json('oc_destination');
    });
    const matches = await readNativeOncallResultCandidates(target, 'secret', expected, fetcher, {
      checkpoint: { key: 'unrelated-query', createdThrough: '2025-01-01 08:00:00', afterId: 1000 }, save: vi.fn(),
    });
    expect(matches).toHaveLength(1);
    expect(matches[0]?.result.flowId).toBe('1');
    expect(payload.filter_fields.find((filter: any) => filter.field === 'id' && filter.operator === 'greater_or_equals')).toBeUndefined();
  });
  it('stops after the bounded page window and refuses to infer absence from an incomplete scan', async () => {
    const other = { ...rows[0], source_location: 'https://oncall.example.test/chat?bm_form=other' };
    fetcher.mockImplementation(async (_url: string, options: any) => {
      const cursor = JSON.parse(options.body).filter_fields.find((filter: any) => filter.field === 'id');
      const first = cursor ? Number(cursor.value) : 1;
      return json(Array.from({ length: 100 }, (_, i) => ({ ...other, id: first + i })));
    });
    await expect(readNativeOncallResultCandidates(target, 'secret', expected, fetcher)).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(10);
  });
  it('refuses a second matching order found on a later page', async () => {
    const wanted = { ...rows[0], source_location: 'https://oncall.example.test/chat?bm_form=wanted&bizFrom=lark' };
    const other = { ...wanted, source_location: 'https://oncall.example.test/chat?bm_form=other' };
    fetcher.mockImplementation(async (_url: string, options: any) => {
      const cursor = JSON.parse(options.body).filter_fields.find((filter: any) => filter.field === 'id');
      return json(!cursor ? [wanted, ...Array.from({ length: 99 }, (_, i) => ({ ...other, id: 10000 + i }))] : [{ ...wanted, id: 11000 }]);
    });
    await expect(readNativeOncallResultCandidates(target, 'secret', expected, fetcher)).rejects.toThrow();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
