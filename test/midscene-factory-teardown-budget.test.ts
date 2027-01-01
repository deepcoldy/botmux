// Must be the first import: this file mocks node:fs, so it runs inside the
// data-dir fence (same requirement as midscene-abort-adversarial.test.ts).
import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Reproduces the real bot-test-factory afterAll serial chain
// (closeSession -> agent.destroy -> context.close -> video -> browser.close)
// with every step still progressing and a total just over the old 180s cap.
const fake = vi.hoisted(() => ({
  launch: vi.fn(),
  agents: [] as any[],
  closeStarted: false,
  timings: { closeSession: 20_000, destroy: 85_000, contextClose: 25_000, video: 25_000, browserClose: 26_000 },
}));

const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  const existsSync = (p: any) => String(p).endsWith('storageState.json') || fs.existsSync(p);
  return { ...fs, existsSync, default: { ...fs, existsSync } };
});

vi.mock('./e2e-browser/e2e-video.js', () => ({
  E2E_VIDEO_DIR: '/tmp/midscene-factory-budget',
  e2eVideoRecordingEnabled: () => false,
  publishPageVideo: async () => {},
  publishLabeledPageVideo: async () => { await delay(fake.timings.video); },
}));

vi.mock('./e2e-browser/helpers.js', async (original) => ({
  ...(await original<typeof import('./e2e-browser/helpers.js')>()),
  checkPrerequisites: () => {},
  navigateToMessenger: async () => {},
  openChat: async () => {},
  sendMessage: async () => {},
  openThreadForMessage: vi.fn(async () => {}),
  openNativeTopicForMessage: vi.fn(async () => {}),
  clickChatFilter: vi.fn(async () => true),
  clickDirectStartIfPresent: vi.fn(async () => {}),
  waitForCodexSideResponse: vi.fn(async () => {}),
  waitForStreamingCard: async () => {},
  scrollThreadToBottom: vi.fn(async () => {}),
  waitForModelTextReply: async () => {},
  waitForReplyMarker: async () => {},
  showStreamingOutput: async () => {},
  closeSession: async () => {
    fake.closeStarted = true;
    await delay(fake.timings.closeSession);
  },
}));

vi.mock('playwright', () => ({ chromium: {
  launchServer: fake.launch,
  connect: async (endpoint: { browser: any }) => endpoint.browser,
} }));
vi.mock('@midscene/web/playwright', () => ({
  PlaywrightAgent: class {
    destroy = vi.fn(async () => { await delay(fake.timings.destroy); });
    _prepareForTestRunner() {}
    addDumpUpdateListener() { return () => {}; }
    constructor() { fake.agents.push(this); }
  },
}));

import { runFeishuScenario } from './e2e-browser/midscene-suite.js';
import { closeAllFeishuLanes } from './e2e-browser/feishu-session.js';
import * as helperMocks from './e2e-browser/helpers.js';

function rig() {
  const context = {
    closed: false,
    once: () => {},
    newPage: vi.fn(async () => page),
    close: vi.fn(async () => { await delay(fake.timings.contextClose); context.closed = true; }),
  } as any;
  const page = {
    closed: false,
    isClosed: () => page.closed,
    once: () => {},
    close: vi.fn(async () => { page.closed = true; }),
    context: () => context,
    video: () => null,
  } as any;
  const browser = {
    once: () => {},
    newContext: vi.fn(async () => context),
    close: vi.fn(async () => {}),
  } as any;
  const server = {
    wsEndpoint: () => ({ browser }),
    close: vi.fn(async () => { await delay(fake.timings.browserClose); }),
    kill: vi.fn(async () => {}),
  } as any;
  fake.launch.mockResolvedValue(server);
  return { browser, context, page, server };
}

beforeEach(() => {
  vi.useFakeTimers();
  fake.launch.mockReset();
  fake.agents.length = 0;
  fake.closeStarted = false;
  fake.timings.destroy = 85_000;
  vi.mocked(helperMocks.openThreadForMessage).mockReset().mockResolvedValue(undefined);
  vi.mocked(helperMocks.openNativeTopicForMessage).mockReset().mockResolvedValue(undefined);
  vi.mocked(helperMocks.clickDirectStartIfPresent).mockReset().mockResolvedValue(undefined);
  vi.mocked(helperMocks.scrollThreadToBottom).mockReset().mockResolvedValue(undefined);
  vi.mocked(helperMocks.waitForCodexSideResponse).mockReset().mockResolvedValue(undefined);
  rig();
});

afterEach(async () => {
  const cleanup = closeAllFeishuLanes().catch(() => {});
  // The standalone prompt retains its lane: context close (25s) and owned
  // browser/server close (26s) are serial in this rig. Drain both with the
  // same fake clock instead of hitting the real 30s hook timeout.
  await vi.advanceTimersByTimeAsync(60_000);
  await cleanup;
  vi.useRealTimers();
});

describe('bot-test-factory afterAll cumulative budget', () => {
  it('accepts a serial slow-but-successful teardown totaling 181s', async () => {
    const done = runFeishuScenario('bot-claude-basic');
    await vi.waitFor(() => expect(fake.closeStarted).toBe(true), { interval: 1 });
    // 20+85+25+25+26 = 181s: past the old 180s default, inside the current one.
    await vi.advanceTimersByTimeAsync(181_001);
    await expect(done).resolves.toBeUndefined();
  });
});

describe('bot-test-factory Codex topic recovery', () => {
  it('opens the exact native root when the virtualized topic list stays stale', async () => {
    vi.mocked(helperMocks.openThreadForMessage).mockRejectedValue(new Error(
      'openThreadForMessage: couldn\'t find topic entry containing "e2e-codex-marker" within 120000ms',
    ));
    const done = runFeishuScenario('bot-codex-basic');
    await vi.waitFor(() => expect(fake.closeStarted).toBe(true), { interval: 1 });
    await vi.advanceTimersByTimeAsync(181_001);
    await expect(done).resolves.toBeUndefined();
    expect(helperMocks.openNativeTopicForMessage).toHaveBeenCalledOnce();
    expect(helperMocks.clickDirectStartIfPresent.mock.calls[0][2]).toMatchObject({ allowNativePanel: true });
    expect(helperMocks.scrollThreadToBottom.mock.calls[0][1]).toEqual({ allowNativePanel: true });
    expect(helperMocks.waitForCodexSideResponse.mock.calls[0][1]).toMatchObject({ allowNativePanel: true });
  });

  it('propagates the native panel route through the standalone prompt suite', async () => {
    // releaseFeishuSession has a 30s per-step bound, unlike the factory's
    // cumulative 90s agent-destroy budget exercised by the tests above.
    fake.timings.destroy = 25_000;
    vi.mocked(helperMocks.openThreadForMessage).mockRejectedValue(new Error(
      'openThreadForMessage: couldn\'t find topic entry containing "e2e-codex-marker" within 120000ms',
    ));
    const done = runFeishuScenario('bot-codex-prompt');
    await vi.waitFor(() => expect(fake.closeStarted).toBe(true), { interval: 1 });
    await vi.advanceTimersByTimeAsync(181_001);
    await expect(done).resolves.toBeUndefined();

    expect(helperMocks.openNativeTopicForMessage).toHaveBeenCalledOnce();
    expect(helperMocks.clickDirectStartIfPresent.mock.calls[0][2]).toMatchObject({ allowNativePanel: true });
    expect(helperMocks.scrollThreadToBottom.mock.calls[0][1]).toEqual({ allowNativePanel: true });
    expect(helperMocks.waitForCodexSideResponse.mock.calls[0][1]).toMatchObject({ allowNativePanel: true });
  });
});
