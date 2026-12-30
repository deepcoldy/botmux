import { beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  openGroupChat: vi.fn(),
}));

vi.mock('./e2e-browser/helpers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./e2e-browser/helpers.js')>()),
  openGroupChat: fake.openGroupChat,
}));

import { openSessionGroup, SESSION_GROUP_CARD_WAIT_MS } from './e2e-browser/feishu-chat-modes.e2e.js';

const GROUP_NAME = 'e2e-sg-1798360766493';
const TITLE_HINT = '标题栏';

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

/** Controllable Date.now; advance manually or from action mocks. */
function clock(start = 0) {
  let now = start;
  const spy = vi.spyOn(Date, 'now').mockImplementation(() => now);
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
    restore: () => spy.mockRestore(),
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

  it('keeps polling the link role for a card that arrives after the render grace', async () => {
    const t = clock();
    const click = vi.fn(async () => {});
    const page = {
      getByText: vi.fn(),
      waitForTimeout: vi.fn(async () => t.advance(3_000)),
      getByRole: vi.fn(() => ({
        count: vi.fn(async () => (t.now() >= 21_000 ? 1 : 0)),
        nth: () => ({ click, isVisible: async () => true }),
      })),
    };
    const agent = {
      aiWaitFor: vi.fn(async (prompt: string, options?: { timeoutMs?: number }) => {
        if (prompt.includes(TITLE_HINT)) return;
        // Vision keeps misreading the card; the slice elapses and DOM re-polls.
        t.advance(options?.timeoutMs ?? 10_000);
        throw new Error('waitFor timeout: vision did not detect the card');
      }),
      aiAct: vi.fn(async () => {}),
    };

    try {
      await openSessionGroup({ page, agent } as any, GROUP_NAME);

      expect(click).toHaveBeenCalledOnce();
      expect(agent.aiAct).not.toHaveBeenCalled();
      expect(fake.openGroupChat).not.toHaveBeenCalled();
    } finally {
      t.restore();
    }
  });

  it('uses vision for the plain-text receipt when no group-name link exists', async () => {
    const page = {
      getByText: vi.fn(),
      waitForTimeout: vi.fn(async () => {}),
      getByRole: vi.fn(() => ({
        count: async () => 0,
        nth: () => ({ click: vi.fn(), isVisible: async () => false }),
      })),
    };
    const agent = {
      aiWaitFor: vi.fn(async (_prompt: string, _options?: { timeoutMs?: number }) => {}),
      aiAct: vi.fn(async () => {}),
    };

    await openSessionGroup({ page, agent } as any, GROUP_NAME);

    const cardWait = agent.aiWaitFor.mock.calls.find(([prompt]) => String(prompt).includes('专属群'));
    expect(cardWait).toBeDefined();
    expect(agent.aiAct).toHaveBeenCalledOnce();
    expect(fake.openGroupChat).not.toHaveBeenCalled();
  });

  it('gives title confirmation a real window after a late successful click', async () => {
    const t = clock();
    const titleTimeouts: number[] = [];
    const page = {
      getByText: vi.fn(),
      waitForTimeout: vi.fn(async () => t.advance(3_000)),
      getByRole: vi.fn(() => ({
        count: vi.fn(async () => (t.now() >= 19_000 ? 1 : 0)),
        nth: () => ({ click: vi.fn(async () => {}), isVisible: async () => true }),
      })),
    };
    const agent = {
      aiWaitFor: vi.fn(async (prompt: string, options?: { timeoutMs?: number }) => {
        if (prompt.includes(TITLE_HINT)) {
          titleTimeouts.push(options?.timeoutMs ?? -1);
          return;
        }
        t.advance(options?.timeoutMs ?? 10_000);
        throw new Error('waitFor timeout: vision misreads');
      }),
      aiAct: vi.fn(async () => {}),
    };

    try {
      await openSessionGroup({ page, agent } as any, GROUP_NAME);

      expect(titleTimeouts).toHaveLength(1);
      // Not truncated to the few hundred ms left inside an arbitrary grace.
      expect(titleTimeouts[0]).toBeGreaterThan(10_000);
      expect(fake.openGroupChat).not.toHaveBeenCalled();
    } finally {
      t.restore();
    }
  });

  it('caps candidate click and confirmation by the shared deadline and stops later candidates', async () => {
    const t = clock();
    const deadline = SESSION_GROUP_CARD_WAIT_MS;
    const flipAt = deadline - 5_000;
    let clickStart = 0;
    let titleStart = 0;
    const titleTimeouts: number[] = [];
    const firstClick = vi.fn(async (_options?: { timeout: number }) => {
      clickStart = t.now();
      t.advance(1_000);
    });
    const secondClick = vi.fn(async () => {});
    const first = { click: firstClick, isVisible: async () => true };
    const second = { click: secondClick, isVisible: async () => true };
    const page = {
      getByText: vi.fn(),
      waitForTimeout: vi.fn(async () => t.advance(3_000)),
      getByRole: vi.fn(() => ({
        count: vi.fn(async () => (t.now() >= flipAt ? 2 : 0)),
        nth: (index: number) => index === 0 ? second : first,
      })),
    };
    const agent = {
      aiWaitFor: vi.fn(async (prompt: string, options?: { timeoutMs?: number }) => {
        if (prompt.includes(TITLE_HINT)) {
          titleStart = t.now();
          titleTimeouts.push(options?.timeoutMs ?? -1);
          t.advance(deadline - t.now() + 1);
          throw new Error('title did not switch');
        }
        // Vision slice elapses immediately-ish; the poll wait advances time.
        throw new Error('waitFor timeout: vision misreads');
      }),
      aiAct: vi.fn(async () => {}),
    };

    try {
      await openSessionGroup({ page, agent } as any, GROUP_NAME);

      const clickCall = firstClick.mock.calls[0]?.[0] as { timeout: number } | undefined;
      expect(clickCall?.timeout).toBeGreaterThan(0);
      expect(clickCall?.timeout).toBeLessThanOrEqual(deadline - clickStart);
      expect(titleTimeouts[0]).toBeGreaterThan(0);
      expect(titleTimeouts[0]).toBeLessThanOrEqual(deadline - titleStart);
      expect(secondClick).not.toHaveBeenCalled();
      expect(fake.openGroupChat).toHaveBeenCalledOnce();
    } finally {
      t.restore();
    }
  });

  it('does not call the vision click after the shared budget is exhausted', async () => {
    const t = clock();
    const page = {
      getByText: vi.fn(),
      waitForTimeout: vi.fn(async () => {}),
      getByRole: vi.fn(() => ({
        count: async () => 0,
        nth: () => ({ click: vi.fn(), isVisible: async () => false }),
      })),
    };
    const agent = {
      aiWaitFor: vi.fn(async (prompt: string) => {
        if (prompt.includes('专属群')) t.advance(SESSION_GROUP_CARD_WAIT_MS);
      }),
      aiAct: vi.fn(async () => {}),
    };

    try {
      await openSessionGroup({ page, agent } as any, GROUP_NAME);

      expect(agent.aiAct).not.toHaveBeenCalled();
      expect(fake.openGroupChat).toHaveBeenCalledOnce();
    } finally {
      t.restore();
    }
  });

  it.each([0, 1])('skips vision if link lookup reaches the deadline (+%i ms, #6854)', async overrun => {
    const t = clock();
    const page = {
      getByRole: () => ({
        count: async () => {
          t.advance(SESSION_GROUP_CARD_WAIT_MS + overrun);
          return 0;
        },
      }),
    };
    const agent = { aiWaitFor: vi.fn(), aiAct: vi.fn() };
    try {
      await openSessionGroup({ page, agent } as any, GROUP_NAME);
      expect(agent.aiWaitFor).not.toHaveBeenCalled();
      expect(agent.aiAct).not.toHaveBeenCalled();
      expect(fake.openGroupChat).toHaveBeenCalledOnce();
    } finally {
      t.restore();
    }
  });

  it.each(['fatal', 'timeout', 'click'] as const)('handles a %s error before trying an older card (#6854)', async kind => {
    const older = vi.fn(async () => {});
    const newest = vi.fn(async () => {
      if (kind === 'click') throw new Error('detached card');
    });
    const page = {
      getByRole: () => ({
        count: async () => 2,
        nth: (index: number) => ({ click: index === 1 ? newest : older, isVisible: async () => true }),
      }),
    };
    const agent = {
      aiAct: vi.fn(),
      aiWaitFor: vi.fn(async (_prompt: string) => {}),
    };
    if (kind !== 'click') {
      agent.aiWaitFor.mockRejectedValueOnce(
        new Error(kind === 'fatal' ? '401 unauthorized' : 'waitFor timeout: title did not switch'),
      );
    }
    await openSessionGroup({ page, agent } as any, GROUP_NAME);
    expect(newest).toHaveBeenCalledOnce();
    expect(older).toHaveBeenCalledTimes(kind === 'fatal' ? 0 : 1);
    expect(agent.aiWaitFor).toHaveBeenCalledTimes(kind === 'timeout' ? 2 : 1);
    for (const [prompt] of agent.aiWaitFor.mock.calls) expect(prompt).toContain(TITLE_HINT);
    expect(agent.aiAct).not.toHaveBeenCalled();
    expect(fake.openGroupChat).toHaveBeenCalledTimes(kind === 'fatal' ? 1 : 0);
  });

  it('stops retrying a fatal vision error and falls back to search', async () => {
    const t = clock();
    const page = {
      getByText: vi.fn(),
      waitForTimeout: vi.fn(async () => t.advance(3_000)),
      getByRole: vi.fn(() => ({
        count: async () => 0,
        nth: () => ({ click: vi.fn(), isVisible: async () => false }),
      })),
    };
    const agent = {
      aiWaitFor: vi.fn(async (prompt: string) => {
        if (prompt.includes(TITLE_HINT)) return;
        t.advance(10_000);
        throw new Error('401 unauthorized');
      }),
      aiAct: vi.fn(async () => {}),
    };

    try {
      await openSessionGroup({ page, agent } as any, GROUP_NAME);

      const cardCalls = agent.aiWaitFor.mock.calls.filter(([prompt]) => String(prompt).includes('专属群'));
      expect(cardCalls).toHaveLength(1);
      expect(page.waitForTimeout).not.toHaveBeenCalled();
      expect(fake.openGroupChat).toHaveBeenCalledOnce();
    } finally {
      t.restore();
    }
  });

  it('does not swallow a page-wait failure into a tight retry loop', async () => {
    const t = clock();
    const page = {
      getByText: vi.fn(),
      waitForTimeout: vi.fn(async () => {
        throw new Error('page closed');
      }),
      getByRole: vi.fn(() => ({
        count: async () => 0,
        nth: () => ({ click: vi.fn(), isVisible: async () => false }),
      })),
    };
    const agent = {
      aiWaitFor: vi.fn(async (prompt: string) => {
        if (prompt.includes(TITLE_HINT)) return;
        t.advance(10_000);
        throw new Error('waitFor timeout: vision failed');
      }),
      aiAct: vi.fn(async () => {}),
    };

    try {
      await openSessionGroup({ page, agent } as any, GROUP_NAME);

      const cardCalls = agent.aiWaitFor.mock.calls.filter(([prompt]) => String(prompt).includes('专属群'));
      expect(cardCalls).toHaveLength(1);
      expect(fake.openGroupChat).toHaveBeenCalledOnce();
    } finally {
      t.restore();
    }
  });

  it('clamps the card detection interval to a sub-five-second remaining budget', async () => {
    const t = clock();
    const page = {
      getByText: vi.fn(),
      waitForTimeout: vi.fn(async () => t.advance(3_000)),
      getByRole: vi.fn(() => ({
        count: vi.fn(async () => {
          t.advance(SESSION_GROUP_CARD_WAIT_MS - 3_875);
          return 0;
        }),
        nth: () => ({ click: vi.fn(), isVisible: async () => false }),
      })),
    };
    const agent = {
      aiWaitFor: vi.fn(async () => {
        throw new Error('waitFor timeout: vision misreads');
      }),
      aiAct: vi.fn(async () => {}),
    };

    try {
      await openSessionGroup({ page, agent } as any, GROUP_NAME);

      const [, options] = agent.aiWaitFor.mock.calls.find(([prompt]) => String(prompt).includes('专属群'))!;
      expect(options.timeoutMs).toBe(3_875);
      expect(options.checkIntervalMs).toBeLessThanOrEqual(options.timeoutMs);
      expect(fake.openGroupChat).toHaveBeenCalledOnce();
    } finally {
      t.restore();
    }
  });

  it('clamps title confirmation intervals to the same remaining deadline', async () => {
    const t = clock();
    const click = vi.fn(async () => {});
    const locator = { click, isVisible: async () => true };
    const page = {
      getByText: vi.fn(),
      getByRole: vi.fn(() => ({
        count: vi.fn(async () => {
          t.advance(SESSION_GROUP_CARD_WAIT_MS - 2_500);
          return 1;
        }),
        nth: () => locator,
      })),
    };
    const agent = {
      aiWaitFor: vi.fn(async () => {}),
      aiAct: vi.fn(async () => {}),
    };

    try {
      await openSessionGroup({ page, agent } as any, GROUP_NAME);

      const [, options] = agent.aiWaitFor.mock.calls.find(([prompt]) => String(prompt).includes(TITLE_HINT))!;
      expect(options.timeoutMs).toBe(2_500);
      expect(options.checkIntervalMs).toBeLessThanOrEqual(options.timeoutMs);
      expect(click).toHaveBeenCalledOnce();
    } finally {
      t.restore();
    }
  });

  it('clamps the vision-click title confirmation interval to the remaining deadline', async () => {
    const t = clock();
    let countCalls = 0;
    const click = vi.fn(async () => {});
    const locator = { click, isVisible: async () => true };
    const page = {
      getByText: vi.fn(),
      waitForTimeout: vi.fn(async () => {}),
      getByRole: vi.fn(() => ({
        count: vi.fn(async () => {
          countCalls += 1;
          if (countCalls === 1) {
            t.advance(SESSION_GROUP_CARD_WAIT_MS - 2_500);
            return 0;
          }
          return 1;
        }),
        nth: () => locator,
      })),
    };
    const agent = {
      aiWaitFor: vi.fn(async (prompt: string) => {
        // Only a confirmation timeout should proceed to the vision click.
        if (String(prompt).includes(TITLE_HINT)) throw new Error('waitFor timeout: title did not switch');
      }),
      aiAct: vi.fn(async () => {}),
    };

    try {
      await openSessionGroup({ page, agent } as any, GROUP_NAME);

      const titleCalls = agent.aiWaitFor.mock.calls.filter(([prompt]) =>
        String(prompt).includes(TITLE_HINT),
      );
      expect(titleCalls).toHaveLength(2);
      const [, options] = titleCalls[1];
      expect(options.timeoutMs).toBe(2_500);
      expect(options.checkIntervalMs).toBeLessThanOrEqual(options.timeoutMs);
      expect(agent.aiAct).toHaveBeenCalledOnce();
      expect(click).toHaveBeenCalledOnce();
      expect(fake.openGroupChat).toHaveBeenCalledOnce();
    } finally {
      t.restore();
    }
  });
});
