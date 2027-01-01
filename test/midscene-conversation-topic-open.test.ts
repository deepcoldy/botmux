import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./e2e-browser/helpers.js', async (original) => ({
  ...(await original<typeof import('./e2e-browser/helpers.js')>()),
  openThreadForMessage: vi.fn(async () => {}),
  openNativeTopicForMessage: vi.fn(async () => {}),
  clickChatFilter: vi.fn(async () => true),
}));

import { openTopicForConversation } from './e2e-browser/feishu-conversation.e2e.js';
import * as helperMocks from './e2e-browser/helpers.js';

const agent = {} as any;
const page = {} as any;
const msg = 'e2e-cmd-1798557486323 RECALL_FIRST_MARKER probe';

describe('conversation topic opening recovery', () => {
  beforeEach(() => {
    vi.mocked(helperMocks.openThreadForMessage).mockReset().mockResolvedValue(undefined);
    vi.mocked(helperMocks.openNativeTopicForMessage).mockReset().mockResolvedValue(undefined);
  });

  it('keeps panel-only native semantics on the production default path', async () => {
    vi.mocked(helperMocks.openThreadForMessage).mockRejectedValue(new Error(
      'openThreadForMessage: couldn\'t find topic entry containing "e2e-cmd-1798557486323" within 120000ms',
    ));
    const aiWaitFor = vi.fn(async () => undefined);

    await expect(openTopicForConversation({ aiWaitFor } as any, page, msg)).resolves.toBeUndefined();
    expect(helperMocks.openNativeTopicForMessage).toHaveBeenCalledOnce();
    expect(aiWaitFor).not.toHaveBeenCalled();
  });

  it('opens the visible root message when the virtualized list cannot open the topic', async () => {
    const events: string[] = [];
    const openFromList = vi.fn(async () => {
      events.push('list');
      throw new Error('openThreadForMessage: couldn\'t find topic entry within the shared deadline');
    });
    const openNative = vi.fn(async () => { events.push('native'); });

    await expect(openTopicForConversation(agent, page, msg, { openFromList, openNative }))
      .resolves.toBeUndefined();
    expect(events).toEqual(['list', 'native']);
  });

  it('does not invoke the native fallback after a successful list open', async () => {
    const openFromList = vi.fn(async () => {});
    const openNative = vi.fn(async () => {});

    await openTopicForConversation(agent, page, msg, { openFromList, openNative });
    expect(openFromList).toHaveBeenCalledOnce();
    expect(openNative).not.toHaveBeenCalled();
  });

  it('keeps both failures instead of accepting an unopened topic', async () => {
    const listError = new Error('openThreadForMessage: topic entry missing');
    const nativeError = new Error('root toolbar missing');
    const result = await openTopicForConversation(agent, page, msg, {
      openFromList: async () => { throw listError; },
      openNative: async () => { throw nativeError; },
    }).catch((error: unknown) => error);

    expect(result).toBeInstanceOf(AggregateError);
    expect((result as AggregateError).errors).toEqual([listError, nativeError]);
  });
});
