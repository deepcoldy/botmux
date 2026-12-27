import { beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  openGroupChat: vi.fn(),
}));

vi.mock('./e2e-browser/helpers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./e2e-browser/helpers.js')>()),
  openGroupChat: fake.openGroupChat,
}));

import { openSessionGroup } from './e2e-browser/feishu-chat-modes.e2e.js';

const GROUP_NAME = 'e2e-sg-1798360766493';

function rig(click: ReturnType<typeof vi.fn>) {
  const locator = {
    click,
    last: () => locator,
    isVisible: async () => true,
  };
  return {
    page: {
      getByText: vi.fn(() => locator),
      getByRole: vi.fn(() => ({
        count: async () => 1,
        nth: () => locator,
      })),
    },
    agent: { aiWaitFor: vi.fn(async () => {}), aiAct: vi.fn(async () => {}) },
  };
}

describe('session-group card opening', () => {
  beforeEach(() => {
    fake.openGroupChat.mockClear();
  });

  it('clicks a visible share_chat card with bounded DOM navigation before vision fallback', async () => {
    const click = vi.fn(async () => {});
    const { page, agent } = rig(click);

    await openSessionGroup({ page, agent } as any, GROUP_NAME);

    expect(page.getByRole).toHaveBeenCalledWith('link', { name: GROUP_NAME, exact: false });
    expect(click).toHaveBeenCalledOnce();
    expect(agent.aiAct).not.toHaveBeenCalled();
    expect(agent.aiWaitFor).toHaveBeenCalledOnce();
    expect(fake.openGroupChat).not.toHaveBeenCalled();
  });

  it('keeps the original vision fallback when the DOM card click fails', async () => {
    const click = vi.fn(async () => { throw new Error('not clickable'); });
    const { page, agent } = rig(click);

    await openSessionGroup({ page, agent } as any, GROUP_NAME);

    expect(click).toHaveBeenCalledOnce();
    expect(agent.aiAct).toHaveBeenCalledOnce();
    expect(fake.openGroupChat).not.toHaveBeenCalled();
  });

  it('skips same-name prompt text and hidden cached card copies', async () => {
    const cardClick = vi.fn(async () => {});
    const hiddenClick = vi.fn(async () => {});
    const promptClick = vi.fn(async () => {});
    const card = { click: cardClick, isVisible: async () => true };
    const hidden = { click: hiddenClick, isVisible: async () => false };
    const prompt = { click: promptClick, last: () => prompt };
    const page = {
      getByText: vi.fn(() => prompt),
      getByRole: vi.fn(() => ({
        count: async () => 2,
        nth: (index: number) => index === 0 ? card : hidden,
      })),
    };
    const agent = { aiWaitFor: vi.fn(async () => {}), aiAct: vi.fn(async () => {}) };

    await openSessionGroup({ page, agent } as any, GROUP_NAME);

    expect(cardClick).toHaveBeenCalledOnce();
    expect(hiddenClick).not.toHaveBeenCalled();
    expect(promptClick).not.toHaveBeenCalled();
  });

  it('keeps polling when the card arrives after the first empty query', async () => {
    const counts = [0, 1];
    const click = vi.fn(async () => {});
    const page = {
      getByText: vi.fn(),
      waitForTimeout: vi.fn(async () => {}),
      getByRole: vi.fn(() => ({
        count: vi.fn(async () => counts.shift() ?? 1),
        nth: () => ({ click, isVisible: async () => true }),
      })),
    };
    const agent = { aiWaitFor: vi.fn(async () => {}), aiAct: vi.fn(async () => {}) };

    await openSessionGroup({ page, agent } as any, GROUP_NAME);

    expect(page.waitForTimeout).toHaveBeenCalled();
    expect(click).toHaveBeenCalledOnce();
    expect(agent.aiAct).not.toHaveBeenCalled();
  });

  it('tries visible matches from the last one first (the newest card)', async () => {
    const firstClick = vi.fn(async () => {});
    const lastClick = vi.fn(async () => {});
    const first = { click: firstClick, isVisible: async () => true };
    const last = { click: lastClick, isVisible: async () => true };
    const page = {
      getByText: vi.fn(),
      getByRole: vi.fn(() => ({
        count: async () => 2,
        nth: (index: number) => index === 0 ? first : last,
      })),
    };
    const agent = { aiWaitFor: vi.fn(async () => {}), aiAct: vi.fn(async () => {}) };

    await openSessionGroup({ page, agent } as any, GROUP_NAME);

    expect(lastClick).toHaveBeenCalledOnce();
    expect(firstClick).not.toHaveBeenCalled();
  });

  it('keeps the vision fallback for the plain-text receipt when no group-name link exists', async () => {
    let now = 0;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const page = {
      getByText: vi.fn(),
      waitForTimeout: vi.fn(async () => { now += 20_000; }),
      getByRole: vi.fn(() => ({
        count: vi.fn(async () => 0),
        nth: () => ({ click: vi.fn(), isVisible: async () => false }),
      })),
    };
    const agent = {
      aiWaitFor: vi.fn(async (_prompt: string, _options?: { timeoutMs?: number }) => {}),
      aiAct: vi.fn(async () => {}),
    };

    try {
      await openSessionGroup({ page, agent } as any, GROUP_NAME);

      // The link grace is spent, but the shared 90s budget still leaves time
      // for the vision path, which handles the text receipt applink.
      const cardWait = agent.aiWaitFor.mock.calls.find(([prompt]) => String(prompt).includes('专属群'));
      expect(cardWait).toBeDefined();
      const visionTimeoutMs = cardWait?.[1]?.timeoutMs ?? 0;
      expect(visionTimeoutMs).toBeGreaterThan(0);
      expect(visionTimeoutMs).toBeLessThan(90_000);
      expect(agent.aiAct).toHaveBeenCalledOnce();
      expect(fake.openGroupChat).not.toHaveBeenCalled();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('stops trying later candidates once the link window budget is spent', async () => {
    let now = 0;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const firstClick = vi.fn(async () => { now = 10_000; });
    const secondClick = vi.fn(async () => { now = 11_000; });
    const first = { click: firstClick, isVisible: async () => true };
    const second = { click: secondClick, isVisible: async () => true };
    const page = {
      getByText: vi.fn(),
      waitForTimeout: vi.fn(async () => { now += 3_000; }),
      getByRole: vi.fn(() => ({
        count: async () => 2,
        nth: (index: number) => index === 0 ? second : first,
      })),
    };
    const agent = {
      aiWaitFor: vi.fn(async (prompt: string) => {
        if (prompt.includes('标题栏')) {
          now = 20_001;
          throw new Error('title did not switch');
        }
      }),
      aiAct: vi.fn(async () => {}),
    };

    try {
      await openSessionGroup({ page, agent } as any, GROUP_NAME);

      expect(firstClick).toHaveBeenCalledWith({ timeout: 10_000 });
      expect(secondClick).not.toHaveBeenCalled();
      // Vision also fails on the title, so the list/search recovery still runs.
      expect(fake.openGroupChat).toHaveBeenCalledOnce();
    } finally {
      nowSpy.mockRestore();
    }
  });
});
