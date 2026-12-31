// Must be the first import: this file mocks node:fs, so it runs inside the
// data-dir fence (same requirement as midscene-factory-teardown-budget.test.ts).
import './helpers/require-fenced-data-dir.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./e2e-browser/helpers.js', async (original) => ({
  ...(await original<typeof import('./e2e-browser/helpers.js')>()),
  openThreadForMessage: vi.fn(async () => {}),
  openNativeTopicForMessage: vi.fn(async () => {}),
}));

import { openTopicWithNativeFallback } from './e2e-browser/topic-opening.js';
import * as helperMocks from './e2e-browser/helpers.js';

const msg = 'e2e-codex-marker-1798717459397 请在最终回复中原样包含 CODEX_E2E_MARKER_x';

function agentWithWait() {
  const aiWaitFor = vi.fn(async () => undefined);
  return { agent: { aiWaitFor } as any, aiWaitFor };
}

describe('openTopicWithNativeFallback wide-area postcondition', () => {
  beforeEach(() => {
    vi.mocked(helperMocks.openThreadForMessage).mockReset().mockResolvedValue(undefined);
    vi.mocked(helperMocks.openNativeTopicForMessage).mockReset().mockResolvedValue(undefined);
  });

  it('confirms the wide main area after the native fallback opens', async () => {
    vi.mocked(helperMocks.openThreadForMessage).mockRejectedValue(new Error('topic entry missing'));
    const { agent, aiWaitFor } = agentWithWait();

    await openTopicWithNativeFallback(agent, {} as any, msg);

    expect(helperMocks.openNativeTopicForMessage).toHaveBeenCalledOnce();
    expect(aiWaitFor).toHaveBeenCalledOnce();
    const prompt = String(aiWaitFor.mock.calls[0][0]);
    expect(prompt).toContain('宽版');
    expect(prompt).toContain('e2e-codex-marker-1798717459397');
  });

  it('surfaces the wide-area confirmation failure instead of proceeding on a narrow panel', async () => {
    vi.mocked(helperMocks.openThreadForMessage).mockRejectedValue(new Error('list missing'));
    const aiWaitFor = vi.fn(async () => {
      throw new Error('narrow sidebar only');
    });

    await expect(
      openTopicWithNativeFallback({ aiWaitFor } as any, {} as any, msg),
    ).rejects.toBeInstanceOf(AggregateError);
  });

  it('does not invoke native or the confirmation after a successful list open', async () => {
    const { agent, aiWaitFor } = agentWithWait();

    await openTopicWithNativeFallback(agent, {} as any, msg);

    expect(helperMocks.openNativeTopicForMessage).not.toHaveBeenCalled();
    expect(aiWaitFor).not.toHaveBeenCalled();
  });

  it('lets an injected openNative own the postcondition', async () => {
    vi.mocked(helperMocks.openThreadForMessage).mockRejectedValue(new Error('list missing'));
    const openNative = vi.fn(async () => {});
    const { agent, aiWaitFor } = agentWithWait();

    await openTopicWithNativeFallback(agent, {} as any, msg, { openNative });

    expect(openNative).toHaveBeenCalledOnce();
    expect(helperMocks.openNativeTopicForMessage).not.toHaveBeenCalled();
    expect(aiWaitFor).not.toHaveBeenCalled();
  });
});
