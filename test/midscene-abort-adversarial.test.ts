/** 验证场景取消、并行资源归属与浏览器/聊天锁半步清理。 */
import './helpers/require-fenced-data-dir.js';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const fake = vi.hoisted(() => ({
  launch: vi.fn(), agents: [] as any[], agentOptions: [] as any[], destroyNever: false,
  streaming: undefined as undefined | (() => Promise<void>), setup: undefined as undefined | (() => Promise<void>), body: vi.fn(), teardown: vi.fn(), teardownSecond: vi.fn(),
  afterAllTimeout: undefined as number | undefined,
}));
vi.mock('node:fs', async original => { const fs = await original<typeof import('node:fs')>(); const existsSync = (p: any) => String(p).endsWith('storageState.json') || fs.existsSync(p); return { ...fs, existsSync, default: { ...fs, existsSync } }; });
vi.mock('./e2e-browser/e2e-video.js', () => ({ E2E_VIDEO_DIR: '/tmp/midscene-test-video', e2eVideoRecordingEnabled: () => false, publishPageVideo: async () => {}, publishLabeledPageVideo: async () => {} }));
vi.mock('./e2e-browser/helpers.js', async original => ({ ...(await original<typeof import('./e2e-browser/helpers.js')>()), checkPrerequisites: () => {}, navigateToMessenger: async () => {}, openChat: async () => {}, sendMessage: async () => {}, closeSession: async () => {}, waitForStreamingCard: async () => { await fake.streaming?.(); } }));
vi.mock('playwright', () => ({ chromium: {
  launchServer: fake.launch,
  connect: async (endpoint: { browser: any }) => endpoint.browser,
} }));
vi.mock('@midscene/web/playwright', () => ({ PlaywrightAgent: class {
  listeners = new Set<(dump: string, execution?: { id: string }) => void>();
  destroyMock = vi.fn(async () => { if (fake.destroyNever) await new Promise<void>(() => {}); });
  destroy = this.destroyMock;
  _prepareForTestRunner() {}
  addDumpUpdateListener(listener: (dump: string, execution?: { id: string }) => void) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  constructor(_page?: unknown, options?: unknown) { fake.agents.push(this); fake.agentOptions.push(options); }
} }));
vi.mock('./e2e-browser/feishu-bot-claude.e2e.ts', () => ({ registerMidsceneSuites() {
  suiteDescribe('Claude basic flow', () => {
    suiteBeforeAll(async () => { await fake.setup?.(); }, 20);
    suiteAfterAll(async () => { await fake.teardown(); }, fake.afterAllTimeout);
    suiteAfterAll(async () => { await fake.teardownSecond(); }, fake.afterAllTimeout);
    suiteIt('sends hello, receives streaming card and actual reply from Claude', async () => { await fake.body(); }, 20);
  });
} }));
import { createBrowser, createPage, createAgent } from './e2e-browser/helpers.js';
import { runWithScenarioLifecycle, registerScenarioResource, scenarioSignal } from './e2e-browser/scenario-lifecycle.js';
import { acquireLease, holdLeaseForPage } from './e2e-browser/chat-lease.js';
import { runWithReportScope } from './e2e-browser/report-scope.js';
import { openFeishuSession, closeAllFeishuLanes, closeFeishuLane, releaseFeishuSession } from './e2e-browser/feishu-session.js';
import { runFeishuScenario, describe as suiteDescribe, beforeAll as suiteBeforeAll, afterAll as suiteAfterAll, it as suiteIt } from './e2e-browser/midscene-suite.js';

const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
function browserRig(failBrowserClose = false) {
  const pages: any[] = [];
  const context = new EventEmitter() as any;
  context.closed = false;
  const makePage = () => {
    const page = new EventEmitter() as any;
    page.closed = false; page.isClosed = () => page.closed; page.context = () => context; page.video = () => null;
    page.close = vi.fn(async () => { if (!page.closed) { page.closed = true; page.emit('close'); } });
    pages.push(page); return page;
  };
  const page = makePage(); let opened = 0;
  context.newPage = vi.fn(async () => opened++ === 0 ? page : makePage());
  context.close = vi.fn(async () => { if (context.closed) return; context.closed = true; for (const p of pages) await p.close(); context.emit('close'); });
  const browser = new EventEmitter() as any;
  browser.newContext = vi.fn(async () => context);
  browser.close = vi.fn(async () => {});
  const server = new EventEmitter() as any;
  server.wsEndpoint = () => ({ browser });
  server.close = vi.fn(async () => {
    if (failBrowserClose) throw new Error('browser close failed');
    await context.close();
    browser.emit('disconnected');
  });
  server.kill = vi.fn(async () => { await context.close(); browser.emit('disconnected'); });
  return { browser, context, page, pages, server, closeSpy: server.close };
}

beforeEach(() => { vi.useFakeTimers(); fake.launch.mockReset(); fake.agents.length = 0; fake.agentOptions.length = 0; fake.destroyNever = false; fake.setup = undefined; fake.streaming = undefined; fake.afterAllTimeout = undefined; fake.body.mockReset(); fake.teardown.mockReset(); fake.teardownSecond.mockReset(); });
afterEach(async () => { await closeAllFeishuLanes(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('Midscene abort resource boundaries', () => {
  it('disables Midscene cosmetic select injection that races Feishu navigation', () => {
    createAgent({} as any);
    expect(fake.agentOptions[0]).toMatchObject({ forceChromeSelectRendering: false });
  });

  it('kills only its owned BrowserServer when graceful close times out, without failing a passed body', async () => {
    const rig = browserRig();
    rig.browser.close = vi.fn(async () => { await new Promise<void>(() => {}); });
    rig.server.close = vi.fn(async () => { await new Promise<void>(() => {}); });
    fake.launch.mockResolvedValue(rig.server);
    const result = runWithScenarioLifecycle(undefined, async () => {
      await openFeishuSession(undefined, { laneKey: 'shared-close-timeout' });
      await closeFeishuLane('shared-close-timeout');
      return 'passed';
    });
    await flush();
    await vi.advanceTimersByTimeAsync(30_001);
    await expect(result).resolves.toBe('passed');
    expect(rig.server.kill).toHaveBeenCalledOnce();
    expect(rig.context.closed).toBe(true);
  });

  it('rejects lane teardown when context close, graceful browser close and owned kill all hang', async () => {
    const rig = browserRig();
    rig.context.close = vi.fn(() => new Promise<void>(() => {}));
    rig.browser.close = vi.fn(() => new Promise<void>(() => {}));
    rig.server.close = vi.fn(() => new Promise<void>(() => {}));
    rig.server.kill = vi.fn(() => new Promise<void>(() => {}));
    fake.launch.mockResolvedValue(rig.server);
    await openFeishuSession(undefined, { laneKey: 'double-fault-teardown' });

    const teardown = closeFeishuLane('double-fault-teardown').catch((error) => error);
    // 30s context bound + 30s graceful-close bound + 5s forced-kill bound.
    await vi.advanceTimersByTimeAsync(65_001);
    await expect(teardown).resolves.toMatchObject({ name: 'AggregateError' });
    expect(rig.server.kill).toHaveBeenCalledOnce();
  });

  it('resolves lane teardown when graceful close rejected but owned kill reaped the browser', async () => {
    const rig = browserRig(true);
    fake.launch.mockResolvedValue(rig.server);
    await openFeishuSession(undefined, { laneKey: 'reaped-after-graceful-reject' });

    // The context 'close' event also starts the memoized browser close; drain
    // its graceful rejection and successful forced kill before asserting.
    await flush();
    await expect(closeFeishuLane('reaped-after-graceful-reject')).resolves.toBeUndefined();
    expect(rig.server.kill).toHaveBeenCalledOnce();
  });

  it('waits for the full serial lane cleanup budget when releasing a half-built session without a page', async () => {
    const releaseLane = vi.fn(async () => {
      await new Promise<void>(resolve => setTimeout(resolve, 40_000));
    });
    const release = releaseFeishuSession(
      { releaseLane } as any,
      { closeBotSession: false, publishVideo: false },
    );
    let settled = false;
    void release.then(() => { settled = true; });

    // The old per-step 30s outer bound gave up while lane cleanup was still
    // running and let the retry overlap the owned Chromium teardown.
    await vi.advanceTimersByTimeAsync(30_001);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(settled).toBe(true);
    expect(releaseLane).toHaveBeenCalledOnce();
    await release;
  });

  it('keeps a shared lane context after normal cases while closing each case page', async () => {
    const rig = browserRig(); fake.launch.mockResolvedValue(rig.server);
    const first = await runWithScenarioLifecycle(undefined, () => openFeishuSession(undefined, { laneKey: 'shared-normal' }));
    expect(first.page.isClosed()).toBe(true); expect(rig.context.closed).toBe(false); expect(rig.closeSpy).not.toHaveBeenCalled();
    const second = await runWithScenarioLifecycle(undefined, () => openFeishuSession(undefined, { laneKey: 'shared-normal' }));
    expect(second.context).toBe(first.context); expect(second.page).not.toBe(first.page); expect(second.page.isClosed()).toBe(true);
    expect(fake.launch).toHaveBeenCalledOnce(); expect(rig.context.closed).toBe(false);
    await closeFeishuLane('shared-normal'); expect(rig.context.closed).toBe(true); expect(rig.closeSpy).toHaveBeenCalledOnce();
  });

  it('keeps a shared context on an ordinary assertion failure and releases the case lease', async () => {
    const rig = browserRig(); fake.launch.mockResolvedValue(rig.server);
    const failure = new Error('case assertion failed');
    await expect(runWithScenarioLifecycle(undefined, async () => {
      const session = await openFeishuSession(undefined, { laneKey: 'shared-assertion' });
      await holdLeaseForPage(session.page, 'shared:assertion-lease', 'exclusive'); throw failure;
    })).rejects.toBe(failure);
    expect(rig.context.closed).toBe(false); expect(rig.page.isClosed()).toBe(true);
    (await acquireLease('shared:assertion-lease', 'exclusive', 100))();
    const next = await runWithScenarioLifecycle(undefined, () => openFeishuSession(undefined, { laneKey: 'shared-assertion' }));
    expect(next.context).toBe(rig.context); expect(fake.launch).toHaveBeenCalledOnce();
  });

  it('cancels and rebuilds only one shared lane while a parallel lane remains usable', async () => {
    const a = browserRig(), b = browserRig(), retry = browserRig();
    fake.launch.mockResolvedValueOnce(a.server).mockResolvedValueOnce(b.server).mockResolvedValueOnce(retry.server);
    const controller = new AbortController(); let endB!: () => void, sessionB: any;
    const runA = runWithScenarioLifecycle(controller.signal, async () => { await openFeishuSession(undefined, { laneKey: 'shared-abort-a' }); await new Promise<void>(() => {}); }).catch(error => error);
    const runB = runWithScenarioLifecycle(undefined, async () => { sessionB = await openFeishuSession(undefined, { laneKey: 'shared-abort-b' }); await new Promise<void>(resolve => { endB = resolve; }); });
    await vi.waitFor(() => expect(sessionB).toBeDefined(), { interval: 1 });
    controller.abort(new Error('cancel lane A')); await runA;
    expect(a.context.closed).toBe(true); expect(b.context.closed).toBe(false); expect(sessionB.page.isClosed()).toBe(false);
    const rebuilt = await runWithScenarioLifecycle(undefined, () => openFeishuSession(undefined, { laneKey: 'shared-abort-a' }));
    expect(rebuilt.context).toBe(retry.context); expect(fake.launch).toHaveBeenCalledTimes(3); expect(b.context.closed).toBe(false);
    endB(); await runB; expect(b.context.closed).toBe(false);
  });

  it('starts a fresh lane after aborting a pending launch and ignores the old launch completion', async () => {
    const old = browserRig(), fresh = browserRig(); let finishOld!: (browser: any) => void, endRetry: undefined | (() => void), retrySession: any;
    fake.launch.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; })).mockResolvedValueOnce(fresh.server);
    const controller = new AbortController();
    const first = runWithScenarioLifecycle(controller.signal, () => openFeishuSession(undefined, { laneKey: 'shared-pending-retry' })).catch(error => error);
    await flush(); controller.abort(new Error('old launch cancelled')); await vi.advanceTimersByTimeAsync(60_000); await first;
    const second = runWithScenarioLifecycle(undefined, async () => { retrySession = await openFeishuSession(undefined, { laneKey: 'shared-pending-retry' }); await new Promise<void>(resolve => { endRetry = resolve; }); }).catch(error => error);
    await vi.advanceTimersByTimeAsync(0); const launchesBeforeOldCompletion = fake.launch.mock.calls.length;
    finishOld(old.server); await vi.advanceTimersByTimeAsync(0);
    try {
      expect(launchesBeforeOldCompletion).toBe(2); expect(retrySession).toBeDefined();
      expect(old.context.closed).toBe(true); expect(fresh.context.closed).toBe(false); expect(retrySession.page.isClosed()).toBe(false);
    } finally { endRetry?.(); await second; }
  });

  it('bounds the report-scope onTeardown finalizer even without an active scenario scope', async () => {
    const teardowns: Array<() => unknown> = [];
    await runWithReportScope({ case: { runId: 'report-finalizer-hang' }, report: { addTrace: vi.fn() }, onTeardown: hook => teardowns.push(hook) }, async () => {
      createAgent({} as any); fake.agents[0].flushReport = async () => new Promise<void>(() => {});
    });
    let finished = false;
    const teardown = Promise.resolve().then(() => teardowns[0]()).catch(() => {}).finally(() => { finished = true; });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(finished).toBe(true); if (finished) await teardown;
  });

  it.each(['flushReport', '_createReportSource'])('bounds phased case teardown when %s never settles before resource destruction', async blocked => {
    const rig = browserRig(); fake.launch.mockResolvedValue(rig.server);
    const { openAndSend } = await import('./e2e-browser/feishu-report-phases.js');
    const controller = new AbortController(), teardowns: Array<() => unknown> = [];
    const ctx: any = { input: { scenario: 'bot-claude-basic' }, signal: controller.signal, case: { runId: 'phase-report-hang-' + blocked, name: 'phase report bound' }, scope: 'case', report: { addTrace: vi.fn() }, onTeardown: (cb: () => unknown) => teardowns.push(cb) };
    ctx.case.projectName = ctx.case.runId;
    await runWithScenarioLifecycle(ctx.signal, () => openAndSend(ctx), true);
    fake.agents[0][blocked] = async () => new Promise<void>(() => {});
    controller.abort(new Error('case cancelled'));
    let finished = false;
    const teardown = Promise.resolve().then(() => teardowns[0]()).catch(() => {}).finally(() => { finished = true; });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(rig.page.isClosed()).toBe(true); expect(finished).toBe(true);
    if (finished) await teardown;
  });

  it('does not pass when cancellation arrives while successful body cleanup is still running', async () => {
    const rig = browserRig();
    rig.server.close = vi.fn(async () => { await new Promise(resolve => setTimeout(resolve, 100)); await rig.context.close(); });
    fake.launch.mockResolvedValue(rig.server);
    const controller = new AbortController(), reason = new Error('cancel during cleanup');
    const result = runWithScenarioLifecycle(controller.signal, async () => { await createBrowser(); return 'passed'; }).then(value => ({ value }), error => ({ error }));
    await flush(); controller.abort(reason); await vi.advanceTimersByTimeAsync(101);
    expect(await result).toEqual({ error: reason });
  });

  it('bounds a phased case teardown when the retained agent destroy never settles', async () => {
    const rig = browserRig(); fake.launch.mockResolvedValue(rig.server);
    const { openAndSend } = await import('./e2e-browser/feishu-report-phases.js');
    const controller = new AbortController(), teardowns: Array<() => unknown> = [];
    const ctx: any = { input: { scenario: 'bot-claude-basic' }, signal: controller.signal, case: { runId: 'phase-teardown-hang', name: 'phase cleanup bound' }, scope: 'case', report: { addTrace: vi.fn() }, onTeardown: (cb: () => unknown) => teardowns.push(cb) };
    ctx.case.projectName = ctx.case.runId;
    await runWithScenarioLifecycle(ctx.signal, () => openAndSend(ctx), true);
    fake.destroyNever = true; controller.abort(new Error('case cancelled'));
    let finished = false;
    const teardown = Promise.resolve().then(() => teardowns[0]()).catch(() => {}).finally(() => { finished = true; });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(rig.page.isClosed()).toBe(true); expect(finished).toBe(true);
    if (finished) await teardown;
  });

  it('fails a successful body if resource cleanup throws instead of publishing a passed result', async () => {
    const rig = browserRig(true); fake.launch.mockResolvedValue(rig.server);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(runWithScenarioLifecycle(undefined, async () => { const browser = await createBrowser(); await createPage(browser); return 'passed'; })).rejects.toBeInstanceOf(AggregateError);
    expect(rig.page.isClosed()).toBe(true);
    expect(rig.server.kill).toHaveBeenCalledOnce();
  });

  it('retains context and page abort cleanup across successful phase boundaries', async () => {
    const rig = browserRig(true); fake.launch.mockResolvedValue(rig.server);
    const { openAndSend, waitForStreamingCardPhase } = await import('./e2e-browser/feishu-report-phases.js');
    const controller = new AbortController(), teardowns: Array<() => unknown> = [];
    const ctx: any = { input: { scenario: 'bot-claude-basic' }, signal: controller.signal, case: { runId: 'phase-abort-fallback', name: 'phase fallback' }, scope: 'case', report: { addTrace: vi.fn() }, onTeardown: (cb: () => unknown) => teardowns.push(cb) };
    ctx.case.projectName = ctx.case.runId;
    await runWithScenarioLifecycle(ctx.signal, () => openAndSend(ctx), true);
    fake.streaming = async () => { await new Promise<void>(() => {}); };
    const second = runWithScenarioLifecycle(ctx.signal, () => waitForStreamingCardPhase(ctx), true).catch(error => error);
    await flush(); controller.abort(new Error('cancel second phase')); await second;
    try { expect(rig.page.isClosed()).toBe(true); }
    finally { for (const cleanup of teardowns) await cleanup(); }
  });

  it('closes only the aborted parallel lane and leaves another lane signal and lease intact', async () => {
    const a = browserRig(), b = browserRig();
    fake.launch.mockResolvedValueOnce(a.server).mockResolvedValueOnce(b.server);
    const ca = new AbortController(), cb = new AbortController();
    let endB!: () => void;
    const runA = runWithScenarioLifecycle(ca.signal, async () => { await createBrowser(); await new Promise<void>(() => {}); }).catch(error => error);
    const runB = runWithScenarioLifecycle(cb.signal, async () => {
      await createBrowser(); await holdLeaseForPage(b.page, 'chat:parallel-abort-b', 'exclusive');
      await new Promise<void>(resolve => { endB = resolve; });
      expect(scenarioSignal()?.aborted).toBe(false);
    });
    await flush(); ca.abort(new Error('A cancelled')); await runA;
    expect(a.closeSpy).toHaveBeenCalledOnce(); expect(b.closeSpy).not.toHaveBeenCalled();
    endB(); await runB;
    expect(b.closeSpy).toHaveBeenCalledOnce();
    (await acquireLease('chat:parallel-abort-b', 'exclusive', 30))();
  });

  it('closes a browser whose launch finishes after its aborted attempt returned', async () => {
    const late = browserRig(); let finishLaunch!: (browser: any) => void;
    fake.launch.mockImplementationOnce(() => new Promise(resolve => { finishLaunch = resolve; }));
    const controller = new AbortController();
    const run = runWithScenarioLifecycle(controller.signal, async () => { await createBrowser(); fake.body(); }).catch(error => error);
    await flush(); controller.abort(new Error('launch cancelled')); await run;
    finishLaunch(late.server); await flush();
    // The attempt was already aborted before launch finished, so the owned
    // server is reaped directly via its bounded kill rather than a graceful close.
    expect(late.server.kill).toHaveBeenCalledOnce();
    expect(fake.body).not.toHaveBeenCalled();
  });

  it('kills the owned server when connect hangs after abort, without leaving a Chromium', async () => {
    const rig = browserRig();
    fake.launch.mockResolvedValue(rig.server);
    const { chromium } = await import('playwright');
    const connectSpy = vi.spyOn(chromium, 'connect').mockImplementation(() => new Promise(() => {}));
    const controller = new AbortController();
    const run = runWithScenarioLifecycle(controller.signal, async () => { await createBrowser(); return 'passed'; }).catch(error => error);
    await flush();
    controller.abort(new Error('connect cancelled'));
    await flush();
    expect(rig.server.kill).toHaveBeenCalled();
    connectSpy.mockRestore();
    await run;
  });

  it('preserves registered setup timeout and gives the retry fresh resource ownership', async () => {
    const old = browserRig(), retry = browserRig(); fake.launch.mockResolvedValueOnce(old.server).mockResolvedValueOnce(retry.server);
    fake.setup = async () => { await createBrowser(); await new Promise<void>(() => {}); };
    const first = runFeishuScenario('bot-claude-basic').catch(error => error);
    await vi.waitFor(() => expect(fake.launch).toHaveBeenCalledOnce(), { interval: 1 });
    await vi.advanceTimersByTimeAsync(21);
    expect(await first).toBeInstanceOf(Error); expect(old.closeSpy).toHaveBeenCalledOnce();
    expect(fake.body).not.toHaveBeenCalled(); expect(fake.teardown).not.toHaveBeenCalled();
    fake.setup = async () => { await createBrowser(); };
    await runFeishuScenario('bot-claude-basic');
    expect(fake.body).toHaveBeenCalledOnce(); expect(fake.teardown).toHaveBeenCalledOnce(); expect(retry.closeSpy).toHaveBeenCalledOnce();
  });

  it('cancels duplicate page waiters without retaining a FIFO writer or timeout timer', async () => {
    const holder = await acquireLease('chat:duplicate-close', 'exclusive', 1000);
    const waiting = browserRig().page;
    const a = holdLeaseForPage(waiting, 'chat:duplicate-close', 'exclusive');
    const b = holdLeaseForPage(waiting, 'chat:duplicate-close', 'exclusive');
    expect(a).toBe(b); const rejected = Promise.allSettled([a, b]);
    await waiting.close(); expect((await rejected).map(r => r.status)).toEqual(['rejected', 'rejected']);
    holder(); (await acquireLease('chat:duplicate-close', 'exclusive', 1000))();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('releases a page lease even when its parent browser close rejects', async () => {
    const rig = browserRig(true); fake.launch.mockResolvedValue(rig.server);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const controller = new AbortController();
    const run = runWithScenarioLifecycle(controller.signal, async () => {
      const browser = await createBrowser(); const { page } = await createPage(browser);
      createAgent(page); await holdLeaseForPage(page, 'chat:throwing-browser-close', 'exclusive');
      await new Promise<void>(() => {});
    }).catch(error => error);
    await flush(); controller.abort(new Error('cancelled')); await run;
    expect(rig.page.isClosed()).toBe(true);
    (await acquireLease('chat:throwing-browser-close', 'exclusive', 20))();
    expect(fake.agents[0].destroyMock).toHaveBeenCalledOnce(); expect(error).toHaveBeenCalled();
  });

  it('finishes cancellation even if an agent cleanup promise never settles', async () => {
    const rig = browserRig(); fake.launch.mockResolvedValue(rig.server); fake.destroyNever = true;
    const controller = new AbortController(); let finished = false;
    const run = runWithScenarioLifecycle(controller.signal, async () => {
      const browser = await createBrowser(); const { page } = await createPage(browser); createAgent(page);
      await new Promise<void>(() => {});
    }).catch(() => {}).finally(() => { finished = true; });
    await flush(); controller.abort(new Error('cancel hung agent')); await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(rig.page.isClosed()).toBe(true); expect(finished).toBe(true);
    if (finished) await run;
  });

  it('ignores delayed report callbacks after the owning scope has returned or aborted', async () => {
    const traces = vi.fn(), teardowns: Array<() => unknown> = [], controller = new AbortController();
    let stale!: (dump: string, execution?: { id: string }) => void;
    await runWithReportScope({ signal: controller.signal, case: { runId: 'report-abort' }, report: { addTrace: traces }, onTeardown: hook => teardowns.push(hook) }, async () => {
      createAgent({} as any); stale = [...fake.agents[0].listeners][0] as typeof stale;
      stale('', { id: 'current' }); controller.abort(); stale('', { id: 'late-abort' });
    });
    stale('', { id: 'late-return' }); expect(traces).toHaveBeenCalledTimes(1);
    await teardowns[0]();
  });

  it('keeps a passing body green when serial report finalization exceeds the old 30s outer bound', async () => {
    const teardowns: Array<() => unknown> = [];
    const result = runWithReportScope({ case: { runId: 'nested-budget' }, report: { addTrace: vi.fn() }, onTeardown: hook => teardowns.push(hook) } as any,
      () => runWithScenarioLifecycle(undefined, async () => {
        const agent = createAgent({} as any);
        // Each stage stays inside its own 30s bound, but the serial sum (35s)
        // used to lose to the 30s outer agent.destroy / lifecycle cap.
        (agent as any).flushReport = vi.fn(async () => { await new Promise<void>(resolve => setTimeout(resolve, 10_000)); return '/tmp/report.html'; });
        (agent as any)._createReportSource = vi.fn(async () => { await new Promise<void>(resolve => setTimeout(resolve, 25_000)); return { ok: true }; });
      })).then(() => 'resolved', error => `rejected:${error?.name ?? ''}`);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(await result).toBe('resolved');
  });

  it('does not fail a passing case when the default afterAll is slow beyond the old 60s cap', async () => {
    // afterAllTimeout stays undefined -> the suite default (180s), not the
    // hardcoded 20ms used by the timeout-focused tests.
    fake.teardown.mockImplementation(() => new Promise<void>(resolve => { setTimeout(resolve, 90_000); }));
    const done = runFeishuScenario('bot-claude-basic');
    await vi.waitFor(() => expect(fake.body).toHaveBeenCalledOnce(), { interval: 1 });
    await vi.advanceTimersByTimeAsync(90_001);
    await expect(done).resolves.toBeUndefined();
  });

  it('runs every afterAll hook even when an earlier hook rejects and still fails the attempt', async () => {
    const order: string[] = [];
    // Reverse registration order: teardownSecond runs first and throws; the
    // registered-first teardown must still run afterwards.
    fake.teardownSecond.mockImplementation(async () => { order.push('second'); throw new Error('teardown-two-boom'); });
    fake.teardown.mockImplementation(async () => { order.push('first'); });
    const result = runFeishuScenario('bot-claude-basic').then(() => 'resolved', error => `rejected:${(error as Error)?.message}`);
    await vi.waitFor(() => expect(fake.body).toHaveBeenCalledOnce(), { interval: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(await result).toBe('rejected:teardown-two-boom');
    expect(order).toEqual(['second', 'first']);
  });
});
