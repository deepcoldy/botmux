import { describe, expect, it, vi } from 'vitest';
import { openTopicForConversation } from './e2e-browser/feishu-conversation.e2e.js';

const agent = {} as any;
const page = {} as any;
const msg = 'e2e-cmd-1798557486323 RECALL_FIRST_MARKER probe';

describe('conversation topic opening recovery', () => {
  it('opens the visible root message when the virtualized list cannot open the topic', async () => {
    const events: string[] = [];
    const openFromList = vi.fn(async () => {
      events.push('list');
      throw new Error('topic entry did not appear');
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
    const listError = new Error('list missing');
    const nativeError = new Error('root toolbar missing');
    const result = await openTopicForConversation(agent, page, msg, {
      openFromList: async () => { throw listError; },
      openNative: async () => { throw nativeError; },
    }).catch((error: unknown) => error);

    expect(result).toBeInstanceOf(AggregateError);
    expect((result as AggregateError).errors).toEqual([listError, nativeError]);
  });
});
