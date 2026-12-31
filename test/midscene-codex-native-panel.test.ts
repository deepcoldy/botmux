import { describe, expect, it, vi } from 'vitest';
import {
  clickDirectStartIfPresent,
  scrollThreadToBottom,
  waitForCodexSideResponse,
} from './e2e-browser/helpers.js';

/** A narrow-only UI double: wide-only instructions act on the background chat. */
function narrowPanelAgent() {
  const state = {
    directStartClicked: false,
    scrollTarget: 'none' as 'none' | 'background' | 'native-panel',
    replyAccepted: false,
  };
  const supportsNativePanel = (instruction: string) => instruction.includes('右侧窄话题面板');
  const agent = {
    aiAct: vi.fn(async (instruction: string) => {
      if (instruction.includes('直接开启会话')) {
        if (supportsNativePanel(instruction)) state.directStartClicked = true;
        return;
      }
      state.scrollTarget = supportsNativePanel(instruction) ? 'native-panel' : 'background';
    }),
    aiBoolean: vi.fn(async (instruction: string) => supportsNativePanel(instruction)),
    aiWaitFor: vi.fn(async (instruction: string) => {
      if (!supportsNativePanel(instruction)) throw new Error('wide main area is unavailable');
      state.replyAccepted = true;
    }),
  };
  return { agent: agent as any, state };
}

describe('Codex helpers with a native side panel', () => {
  it('clicks, scrolls and accepts the reply in the native panel when enabled', async () => {
    const { agent, state } = narrowPanelAgent();

    await clickDirectStartIfPresent(agent, undefined, { allowNativePanel: true });
    await scrollThreadToBottom(agent, { allowNativePanel: true });
    await waitForCodexSideResponse(agent, { marker: 'CODEX_E2E_MARKER_probe', allowNativePanel: true });

    expect(state).toEqual({
      directStartClicked: true,
      scrollTarget: 'native-panel',
      replyAccepted: true,
    });
  });

  it('keeps the established wide-only behavior when the option is absent', async () => {
    const { agent, state } = narrowPanelAgent();

    await clickDirectStartIfPresent(agent);
    await scrollThreadToBottom(agent);
    await expect(waitForCodexSideResponse(agent, { marker: 'CODEX_E2E_MARKER_probe' }))
      .rejects.toThrow('wide main area is unavailable');

    expect(state.directStartClicked).toBe(false);
    expect(state.scrollTarget).toBe('background');
    expect(state.replyAccepted).toBe(false);
  });
});
