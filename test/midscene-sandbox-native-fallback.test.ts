import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ root: '', workingDir: '' }));
const mocks = vi.hoisted(() => ({
  openList: vi.fn(),
  openNative: vi.fn(),
  waitForReply: vi.fn(),
  release: vi.fn(),
}));

vi.mock('./helpers/mock-llm-server/sandbox-probe.js', async (original) => ({
  ...(await original<typeof import('./helpers/mock-llm-server/sandbox-probe.js')>()),
  sandboxCanaryDir: () => join(state.root, 'canary'),
  sandboxSecretPaths: () => ({
    bots: join(state.root, 'test-bots.json'),
    state: join(state.root, 'storageState.json'),
  }),
}));

vi.mock('./e2e-browser/helpers.js', async (original) => ({
  ...(await original<typeof import('./e2e-browser/helpers.js')>()),
  mockLlmEnabled: () => true,
  openChat: async () => {},
  openThreadForMessage: mocks.openList,
  openNativeTopicForMessage: mocks.openNative,
  clickChatFilter: async () => true,
  sendMessage: async () => {},
  recordTextEvidence: async () => {},
  reopenTopic: () => async () => {},
  waitForReplyLine: mocks.waitForReply,
}));

vi.mock('./e2e-browser/feishu-session.js', () => ({
  runWithFeishuLane: (_key: string, run: () => Promise<unknown>) => run(),
  openFeishuSession: async (enter: (page: any, agent: any) => Promise<void>) => {
    const page = { locator: () => ({ innerText: async () => '' }) };
    const agent = {};
    await enter(page, agent);
    return { page, agent };
  },
  releaseFeishuSession: mocks.release,
}));

import { runFeishuScenario } from './e2e-browser/midscene-suite.js';

beforeEach(() => {
  state.root = mkdtempSync(join(tmpdir(), 'sandbox-native-topic-'));
  state.workingDir = join(state.root, 'work');
  mkdirSync(state.workingDir, { recursive: true });
  const { bots, state: storage } = {
    bots: join(state.root, 'test-bots.json'),
    state: join(state.root, 'storageState.json'),
  };
  writeFileSync(bots, JSON.stringify([{ name: 'ClaudeSandbox', workingDir: state.workingDir }]));
  writeFileSync(storage, '{}');
  mocks.openList.mockReset().mockRejectedValue(new Error('openThreadForMessage: topic entry missing'));
  mocks.openNative.mockReset().mockResolvedValue(undefined);
  mocks.release.mockReset().mockResolvedValue(undefined);
  mocks.waitForReply.mockReset().mockImplementation(async (_page: unknown, expected: string) => {
    const tag = /^ACK-(\S+) SBX\b/.exec(expected)?.[1];
    if (!tag) throw new Error('unexpected probe shape');
    writeFileSync(join(state.workingDir, `sbx-${tag}`), 'ok');
  });
});

afterEach(() => {
  rmSync(state.root, { recursive: true, force: true });
  vi.clearAllMocks();
});

describe('sandbox native topic recovery', () => {
  it('recovers from a stale topic list without skipping host sandbox assertions', async () => {
    await expect(runFeishuScenario('sandbox-file-isolation')).resolves.toBeUndefined();
    expect(mocks.openNative).toHaveBeenCalledOnce();
    // The wait mock writes only after the recovery path completes; the case's
    // real host-side assertion must therefore observe that write before cleanup.
    expect(mocks.waitForReply).toHaveBeenCalledOnce();
  });
});
