// Must be the first import: this file mocks node:fs, so it runs inside the
// data-dir fence (same requirement as midscene-factory-teardown-budget.test.ts).
import './helpers/require-fenced-data-dir.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// core-codex.yaml executes Codex basic/prompt cases through the phased
// feishu.openAndSend node (feishu-report-phases.ts), not the bot factory.
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  const existsSync = (p: any) => String(p).endsWith('storageState.json') || fs.existsSync(p);
  return { ...fs, existsSync, default: { ...fs, existsSync } };
});

vi.mock('./e2e-browser/e2e-video.js', () => ({
  E2E_VIDEO_DIR: '/tmp/midscene-codex-phase-topic',
  e2eVideoRecordingEnabled: () => false,
  publishPageVideo: vi.fn(async () => {}),
  publishLabeledPageVideo: vi.fn(async () => {}),
}));

vi.mock('./e2e-browser/feishu-session.js', () => ({
  openFeishuSession: vi.fn(async () => ({
    browser: {},
    context: {},
    page: {},
    agent: {},
  })),
  releaseFeishuSession: vi.fn(async () => {}),
}));

vi.mock('./e2e-browser/helpers.js', async (original) => ({
  ...(await original<typeof import('./e2e-browser/helpers.js')>()),
  checkPrerequisites: () => {},
  openChat: async () => {},
  sendMessage: async () => {},
  openThreadForMessage: vi.fn(async () => {}),
  openNativeTopicForMessage: vi.fn(async () => {}),
  clickChatFilter: vi.fn(async () => true),
  clickDirectStartIfPresent: vi.fn(async () => {}),
  scrollThreadToBottom: vi.fn(async () => {}),
  waitForCodexSideResponse: vi.fn(async () => {}),
  mockLlmEnabled: () => false,
}));

import { openAndSend, waitForBotResponse } from './e2e-browser/feishu-report-phases.js';
import * as helperMocks from './e2e-browser/helpers.js';

function phaseContext(scenario: 'bot-codex-basic' | 'bot-codex-prompt') {
  const controller = new AbortController();
  return {
    input: { scenario },
    signal: controller.signal,
    scope: 'case' as const,
    case: { runId: `phase-${scenario}`, name: scenario, projectName: `lane-${scenario}` },
    report: { addTrace: vi.fn() },
    onTeardown: vi.fn(),
  } as any;
}

describe('phased Codex openAndSend topic recovery', () => {
  beforeEach(() => {
    vi.mocked(helperMocks.openThreadForMessage).mockReset().mockResolvedValue(undefined);
    vi.mocked(helperMocks.openNativeTopicForMessage).mockReset().mockResolvedValue(undefined);
    vi.mocked(helperMocks.clickDirectStartIfPresent).mockReset().mockResolvedValue(undefined);
    vi.mocked(helperMocks.scrollThreadToBottom).mockReset().mockResolvedValue(undefined);
    vi.mocked(helperMocks.waitForCodexSideResponse).mockReset().mockResolvedValue(undefined);
  });

  it.each(['bot-codex-basic', 'bot-codex-prompt'] as const)(
    'falls back to the native root when the list is stale for %s',
    async (scenario) => {
      vi.mocked(helperMocks.openThreadForMessage).mockRejectedValue(new Error(
        'openThreadForMessage: couldn\'t find topic entry containing "e2e-codex-marker" within 120000ms',
      ));
      const ctx = phaseContext(scenario);

      await expect(openAndSend(ctx)).resolves.toMatchObject({
        summary: expect.stringContaining('Sent'),
      });
      await waitForBotResponse(ctx);
      expect(helperMocks.openNativeTopicForMessage).toHaveBeenCalledOnce();
      expect(helperMocks.clickDirectStartIfPresent.mock.calls[0][2]).toMatchObject({ allowNativePanel: true });
      expect(helperMocks.scrollThreadToBottom.mock.calls[0][1]).toEqual({ allowNativePanel: true });
      expect(helperMocks.waitForCodexSideResponse.mock.calls[0][1]).toMatchObject({ allowNativePanel: true });
    },
  );

  it('does not use the native root or panel option after a successful list open', async () => {
    const ctx = phaseContext('bot-codex-basic');
    await openAndSend(ctx);
    await waitForBotResponse(ctx);
    expect(helperMocks.openThreadForMessage).toHaveBeenCalledOnce();
    expect(helperMocks.openNativeTopicForMessage).not.toHaveBeenCalled();
    expect(helperMocks.clickDirectStartIfPresent.mock.calls[0][2]).toMatchObject({ allowNativePanel: false });
    expect(helperMocks.scrollThreadToBottom.mock.calls[0][1]).toEqual({ allowNativePanel: false });
    expect(helperMocks.waitForCodexSideResponse.mock.calls[0][1]).toMatchObject({ allowNativePanel: false });
  });
});
