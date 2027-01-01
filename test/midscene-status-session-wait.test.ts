import { existsSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { chromium, type Browser, type Page } from 'playwright';
import { waitForNewStatusSession } from './e2e-browser/feishu-conversation.e2e.js';

const OLD_SESSION = '090939bc-d353-4655-a81d-e8de0f9e2347';
const HISTORICAL_SESSION = '11111111-2222-4333-8444-555555555555';
const NEW_SESSION = '6d126755-23f8-421d-9fd2-0ba26bfe15a7';

const ROOT_MESSAGE = 'e2e-cmd-1798578993948 RECALL_FIRST_MARKER probe';
const TAG = ROOT_MESSAGE.split(' ')[0];

function pageWithText(readText: () => string): any {
  return {
    locator: (selector: string) => {
      if (selector !== 'body') throw new Error(`unexpected locator: ${selector}`);
      return { innerText: vi.fn(async () => readText()) };
    },
    viewportSize: () => ({ width: 1920, height: 1080 }),
    mouse: { move: vi.fn(async () => {}), wheel: vi.fn(async () => {}) },
    // No 「N 条新消息」 pill; scrolling still exercises the real nudge path.
    getByText: () => ({ count: vi.fn(async () => 0) }),
    waitForTimeout: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    isClosed: () => false,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('status session reply recovery', () => {
  it('uses authenticated thread history instead of ambiguous body text when provided', async () => {
    const page = pageWithText(() => `/status\nSession: ${HISTORICAL_SESSION}\nStatus: 等待中`);
    const readHistory = vi.fn(async () => `/status\nSession: ${NEW_SESSION}\nStatus: 运行中`);
    await expect(waitForNewStatusSession(
      page, new Set([HISTORICAL_SESSION]), 20,
      undefined, undefined, undefined, readHistory,
    )).resolves.toBe(NEW_SESSION);
    expect(readHistory).toHaveBeenCalled();
  });

  it('reopens a stale topic and returns only the newly rendered session id', async () => {
    vi.useFakeTimers();
    let text = `/status\nSession: ${OLD_SESSION}\nStatus: 等待中`;
    const page = pageWithText(() => text);
    const seen = new Set([OLD_SESSION]);
    const reopen = vi.fn(async () => {
      // Reopening may hydrate an older reply that was not in the initial DOM.
      // Only the answer after the latest /status echo belongs to this wait.
      text = `/status\nSession: ${HISTORICAL_SESSION}\nStatus: 等待中\n`
        + `/status\nSession: ${NEW_SESSION}\nStatus: 运行中`;
    });
    const waiting = waitForNewStatusSession(page, seen, 60_000, reopen);
    const assertion = expect(waiting).resolves.toBe(NEW_SESSION);
    await vi.advanceTimersByTimeAsync(60_001);
    await assertion;
    expect(reopen).toHaveBeenCalledOnce();
    expect(seen).toEqual(new Set([OLD_SESSION, NEW_SESSION]));
  });

  it('uses the exact-id matcher during hydration grace after a late reopen', async () => {
    vi.useFakeTimers();
    let text = `/status\nSession: ${OLD_SESSION}\nStatus: 等待中`;
    const page = pageWithText(() => text);
    const reopen = vi.fn(async () => {
      // Finish after the original 60s deadline so the first successful read
      // happens in the bounded hydration-grace path, not the main loop.
      await page.waitForTimeout(30_000);
      text = `/status\nSession: ${NEW_SESSION}\nStatus: 运行中`;
    });
    const waiting = waitForNewStatusSession(page, new Set([OLD_SESSION]), 60_000, reopen);
    const assertion = expect(waiting).resolves.toBe(NEW_SESSION);
    await vi.advanceTimersByTimeAsync(90_001);
    await assertion;
    expect(reopen).toHaveBeenCalledOnce();
  });

  it('still rejects when reopening only exposes an already-seen session id', async () => {
    vi.useFakeTimers();
    const page = pageWithText(() => `/status\nSession: ${OLD_SESSION}\nStatus: 等待中`);
    const reopen = vi.fn(async () => {});
    const waiting = waitForNewStatusSession(page, new Set([OLD_SESSION]), 60_000, reopen);
    const assertion = expect(waiting).rejects.toThrow(/No \/status reply with a new session id/);
    await vi.advanceTimersByTimeAsync(80_001);
    await assertion;
    expect(reopen).toHaveBeenCalledOnce();
  });

  it('restores topic focus after reopening before reading the reply', async () => {
    vi.useFakeTimers();
    let text = `/status\nSession: ${OLD_SESSION}\nStatus: 等待中`;
    const page = pageWithText(() => text);
    const events: string[] = [];
    const reopen = vi.fn(async () => {
      events.push('reopen');
      text = `/status\nSession: ${NEW_SESSION}\nStatus: 运行中`;
    });
    const refocus = vi.fn(async () => {
      events.push('refocus');
    });
    const waiting = waitForNewStatusSession(
      page, new Set([OLD_SESSION]), 60_000, reopen, undefined, refocus,
    );
    const assertion = expect(waiting).resolves.toBe(NEW_SESSION);
    await vi.advanceTimersByTimeAsync(60_001);
    await assertion;
    const reopenAt = events.lastIndexOf('reopen');
    expect(reopenAt).toBeGreaterThanOrEqual(0);
    expect(events[reopenAt + 1]).toBe('refocus');
  });
});

// The topic scope walker is an in-page string evaluated by Playwright. Calling
// it through a mocked page would not exercise serialization (tsx/esbuild
// keepNames + __name) or real DOM ancestry, so these cases launch Chromium
// against synthetic markup. Skip when no browser is installed (unit CI legs
// do not install Playwright browsers); reviewers and the browser job run them.
const hasChromium = existsSync(chromium.executablePath());

if (hasChromium) {
  describe('status topic panel scope (real Chromium)', () => {
    let browser: Browser;

    beforeAll(async () => {
      browser = await chromium.launch({ headless: true });
    }, 60_000);

    afterAll(async () => {
      await browser?.close();
    });

    const COMPOSER =
      '<div id="composer"><div contenteditable="true" data-placeholder="回复话题"></div></div>';

    const LEFT_LIST = `
      <div id="left-list" style="position:fixed;left:0;top:0;width:300px;height:100%;">
        <div class="msg">other chat</div>
        <div class="msg">/status<br>Session: ${HISTORICAL_SESSION}<br>Status: 等待中</div>
      </div>`;

    async function openPage(
      bodyHtml: string,
      { injectTitle = true, focusCurrent = true }: { injectTitle?: boolean; focusCurrent?: boolean } = {},
    ): Promise<Page> {
      const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } });
      await page.setContent(`<style>
        .msg { padding:8px; border-bottom:1px solid #ddd; }
        #main { position:fixed; left:610px; top:0; right:0; height:100%; }
      </style>${LEFT_LIST}${bodyHtml}`);
      if (injectTitle) {
        // Real topic panels carry a top 「话题」 header; mirror it so the
        // title-anchored panel boundary is exercised.
        await page.evaluate(() => {
          document.querySelectorAll('#topicPanel, #sidePanel').forEach((panel) => {
            if (panel.querySelector('.panel-title')) return;
            const title = document.createElement('div');
            title.className = 'panel-title';
            title.style.height = '48px';
            title.innerHTML = '<span>话题</span>';
            panel.prepend(title);
          });
        });
      }
      if (focusCurrent) {
        // typeThreadReply leaves the current composer focused. Model that
        // independent ownership signal without scrolling offscreen fixtures.
        await page.evaluate(() => {
          const composer = document.querySelector<HTMLElement>(
            '#sidePanel [contenteditable="true"], #topicPanel [contenteditable="true"]',
          );
          composer?.focus({ preventScroll: true });
        });
      }
      return page;
    }

    async function expectResolves(bodyHtml: string, seen = new Set<string>()) {
      const page = await openPage(bodyHtml);
      try {
        await expect(
          waitForNewStatusSession(page, seen, 10_000, undefined, ROOT_MESSAGE),
        ).resolves.toBe(NEW_SESSION);
      } finally {
        await page.close();
      }
    }

    async function expectRejects(bodyHtml: string, seen = new Set<string>()) {
      const page = await openPage(bodyHtml);
      try {
        await expect(
          waitForNewStatusSession(page, seen, 1_000, undefined, ROOT_MESSAGE),
        ).rejects.toThrow(/No \/status reply with a new session id/);
      } finally {
        await page.close();
      }
    }

    it('ignores a shared scrollable ancestor holding another topic history', async () => {
      await expectResolves(`
        <div id="main" style="overflow:auto;">
          <div id="topicPanel">
            <div class="msg">${TAG} probe</div>
            <div class="msg">/status<br>Session: ${NEW_SESSION}<br>Status: 运行中</div>
            ${COMPOSER}
          </div>
          <div class="msg">other topic after<br>/status<br>Session: ${HISTORICAL_SESSION}<br>Status: 等待中</div>
        </div>`);
    }, 30_000);

    it('ignores a shared outer column when the topic does not scroll', async () => {
      await expectResolves(`
        <div id="main">
          <div id="topicPanel" style="height:600px;">
            <div class="msg">${TAG} probe</div>
            <div class="msg">/status<br>Session: ${NEW_SESSION}<br>Status: 运行中</div>
            ${COMPOSER}
          </div>
          <div class="msg">other topic after<br>/status<br>Session: ${HISTORICAL_SESSION}<br>Status: 等待中</div>
        </div>`);
    }, 30_000);

    it('does not accept history when the current topic only has an empty echo', async () => {
      await expectRejects(`
        <div id="main">
          <div id="topicPanel">
            <div class="msg">${TAG} probe</div>
            <div class="msg">/status</div>
            ${COMPOSER}
          </div>
          <div class="msg">other topic<br>/status<br>Session: ${HISTORICAL_SESSION}<br>Status: 等待中</div>
        </div>`);
    }, 30_000);

    it('fails closed when no topic composer boundary exists', async () => {
      await expectRejects(`
        <div id="main">
          <div class="msg">${TAG} probe</div>
          <div class="msg">/status<br>Session: ${NEW_SESSION}<br>Status: 运行中</div>
        </div>`);
    }, 30_000);

    it('keeps waiting until the current echo mounts while shared history exists', async () => {
      const page = await openPage(`
        <div id="main">
          <div id="topicPanel">
            <div class="msg">${TAG} probe</div>
            <div id="late"></div>
            ${COMPOSER}
          </div>
          <div class="msg">other topic<br>/status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
        </div>`);
      try {
        await page.evaluate((newId) => {
          setTimeout(() => {
            document.getElementById('late')!.innerHTML =
              `/status<br>Session: ${newId}<br>Status: 运行中`;
          }, 600);
        }, NEW_SESSION);
        await expect(
          waitForNewStatusSession(page, new Set<string>(), 10_000, undefined, ROOT_MESSAGE),
        ).resolves.toBe(NEW_SESSION);
      } finally {
        await page.close();
      }
    }, 30_000);

    it('reads a reply mounted in a later virtualized batch than the root', async () => {
      await expectResolves(`
        <div id="main">
          <div id="topicPanel">
            <div id="batchA">
              <div class="msg">${TAG} probe</div>
              <div class="msg">/status<br>Session: ${OLD_SESSION}<br>Status: 等待中</div>
            </div>
            <div id="batchB">
              <div class="msg">/status<br>Session: ${NEW_SESSION}<br>Status: 运行中</div>
            </div>
            ${COMPOSER}
          </div>
        </div>`, new Set([OLD_SESSION]));
    }, 30_000);

    it('prefers the main-panel tag match over the left-list preview', async () => {
      const page = await openPage(`
        <div id="main">
          <div id="topicPanel">
            <div class="msg">${TAG} probe</div>
            <div class="msg">/status<br>Session: ${NEW_SESSION}<br>Status: 运行中</div>
            ${COMPOSER}
          </div>
        </div>`);
      // Add the same tag to the left list after page load; it is not inside the
      // topic panel and must not become the scope anchor.
      await page.evaluate((tag) => {
        const list = document.getElementById('left-list')!;
        const item = document.createElement('div');
        item.className = 'msg';
        item.textContent = `${tag} list preview`;
        list.prepend(item);
      }, TAG);
      try {
        await expect(
          waitForNewStatusSession(page, new Set<string>(), 10_000, undefined, ROOT_MESSAGE),
        ).resolves.toBe(NEW_SESSION);
      } finally {
        await page.close();
      }
    }, 30_000);

    it('ignores a left-list tag/history when the main echo is virtualized away', async () => {
      const page = await openPage(`
        <div id="main" style="position:fixed;left:610px;top:0;right:0;height:100%;">
          <div id="topicPanel">
            <div id="late"></div>
            ${COMPOSER}
          </div>
        </div>`);
      // Only the left-list preview still carries the tag; the main area has
      // neither the tag nor the current echo yet. The shared #main/#left
      // wrappers must not expand the scope to the list's historical UUID.
      await page.evaluate((tag) => {
        // Model a non-body #app wrapper shared by the left list and main pane;
        // the LCA of a left-list preview and the topic composer is then #app.
        const list = document.getElementById('left-list')!;
        const main = document.getElementById('main')!;
        const app = document.createElement('div');
        app.id = 'app';
        app.style.position = 'fixed';
        app.style.inset = '0';
        list.before(app);
        app.append(list, main);
        const item = document.createElement('div');
        item.className = 'msg';
        item.textContent = `${tag} list preview`;
        list.prepend(item);
      }, TAG);
      try {
        await expect(
          waitForNewStatusSession(page, new Set<string>(), 1_000, undefined, ROOT_MESSAGE),
        ).rejects.toThrow(/No \/status reply with a new session id/);
      } finally {
        await page.close();
      }
    }, 30_000);

    it('ignores a hidden stale composer rendered before the visible one', async () => {
      const page = await openPage(`
        <div id="main" style="position:fixed;left:610px;top:0;right:0;height:100%;">
          <div id="topicPanel">
            <div class="msg">${TAG} probe</div>
            <div class="msg">/status<br>Session: ${NEW_SESSION}<br>Status: 运行中</div>
            ${COMPOSER}
          </div>
        </div>`);
      // A stale topic composer in a hidden portal earlier in the document must
      // not be chosen as the scope anchor.
      await page.evaluate(() => {
        const portal = document.createElement('div');
        portal.id = 'stale-composer-portal';
        portal.style.display = 'none';
        portal.innerHTML = '<div contenteditable="true" data-placeholder="回复话题"></div>';
        document.body.prepend(portal);
      });
      try {
        await expect(
          waitForNewStatusSession(page, new Set<string>(), 10_000, undefined, ROOT_MESSAGE),
        ).resolves.toBe(NEW_SESSION);
      } finally {
        await page.close();
      }
    }, 30_000);

    it('excludes the background conversation in a native right-side topic panel', async () => {
      const page = await openPage(`
        <div id="main" style="position:fixed;left:610px;top:0;right:0;height:100%;">
          <div id="background" style="position:absolute;inset:0;">
            <div class="msg">background /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
          </div>
          <div id="sidePanel" style="position:absolute;left:590px;top:0;width:700px;height:100%;background:#fff;">
            <div class="panel-title" style="height:48px;"><span>话题</span></div>
            <div id="late"></div>
            ${COMPOSER}
          </div>
        </div>`);
      try {
        await expect(
          waitForNewStatusSession(page, new Set<string>(), 1_000, undefined, ROOT_MESSAGE),
        ).rejects.toThrow(/No \/status reply with a new session id/);
      } finally {
        await page.close();
      }
    }, 30_000);

    it('reads the echo inside a native right-side topic panel', async () => {
      const page = await openPage(`
        <div id="main" style="position:fixed;left:610px;top:0;right:0;height:100%;">
          <div id="background" style="position:absolute;inset:0;">
            <div class="msg">background /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
          </div>
          <div id="sidePanel" style="position:absolute;left:590px;top:0;width:700px;height:100%;background:#fff;">
            <div class="panel-title" style="height:48px;"><span>话题</span></div>
            <div class="msg">${TAG} probe</div>
            <div class="msg">/status<br>Session: ${NEW_SESSION}<br>Status: 运行中</div>
            ${COMPOSER}
          </div>
        </div>`);
      try {
        await expect(
          waitForNewStatusSession(page, new Set<string>(), 10_000, undefined, ROOT_MESSAGE),
        ).resolves.toBe(NEW_SESSION);
      } finally {
        await page.close();
      }
    }, 30_000);

    it('uses the title panel to disambiguate same-bottom background and current composers', async () => {
      const page = await openPage(`
        <div id="main">
          <div id="background" style="position:absolute;left:0;top:0;width:900px;height:100%;">
            <div class="msg">${TAG} probe</div>
            <div class="msg">background /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
          </div>
          <div id="sidePanel" style="position:absolute;left:590px;top:0;width:700px;height:100%;background:#fff;">
            <div class="panel-title" style="height:48px;"><span>话题</span></div>
            <div class="msg">${TAG} probe</div>
            <div id="late"></div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
          </div>
        </div>`);
      let settled: { id?: string; error?: unknown } | undefined;
      const observed = waitForNewStatusSession(page, new Set<string>(), 10_000, undefined, ROOT_MESSAGE)
        .then((id) => ({ id }), (error: unknown) => ({ error }))
        .then((result) => { settled = result; return result; });
      try {
        await page.waitForTimeout(250);
        expect(settled).toBeUndefined();
        await page.evaluate((newId) => {
          document.getElementById('late')!.innerHTML =
            `/status<br>Session: ${newId}<br>Status: 运行中`;
        }, NEW_SESSION);
        await expect(observed).resolves.toEqual({ id: NEW_SESSION });
      } finally {
        await page.close();
      }
    }, 30_000);

    it('picks the lower composer when two titled panels tie at the same depth', async () => {
      await expectResolves(`
        <div id="main">
          <div id="background" style="position:absolute;left:0;top:0;width:900px;height:100%;">
            <div class="panel-title" style="height:48px;"><span>话题</span></div>
            <div class="msg">background /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:120px;left:0;width:100%;height:100px;"></div>
          </div>
          <div id="sidePanel" style="position:absolute;left:590px;top:0;width:700px;height:100%;background:#fff;">
            <div class="panel-title" style="height:48px;"><span>话题</span></div>
            <div class="msg">${TAG} probe</div>
            <div class="msg">/status<br>Session: ${NEW_SESSION}<br>Status: 运行中</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
          </div>
        </div>`);
    }, 30_000);

    it('still picks the lower composer when the background panel has an extra wrapper', async () => {
      await expectResolves(`
        <div id="main">
          <div id="background" style="position:absolute;left:0;top:0;width:900px;height:100%;">
            <div id="backgroundTopic">
              <div class="panel-title" style="height:48px;"><span>话题</span></div>
              <div class="msg">background /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
              <div contenteditable="true" data-placeholder="回复话题"
                style="position:absolute;bottom:120px;left:0;width:100%;height:100px;"></div>
            </div>
          </div>
          <div id="sidePanel" style="position:absolute;left:590px;top:0;width:700px;height:100%;background:#fff;">
            <div class="panel-title" style="height:48px;"><span>话题</span></div>
            <div class="msg">${TAG} probe</div>
            <div class="msg">/status<br>Session: ${NEW_SESSION}<br>Status: 运行中</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
          </div>
        </div>`);
    }, 30_000);

    it('does not let multiple background composers veto the lower current composer', async () => {
      await expectResolves(`
        <div id="main">
          <div id="background" style="position:absolute;left:0;top:0;width:900px;height:100%;">
            <div class="panel-title" style="height:48px;"><span>话题</span></div>
            <div class="msg">background /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:120px;left:0;width:100%;height:100px;"></div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:140px;left:0;width:100%;height:100px;"></div>
          </div>
          <div id="sidePanel" style="position:absolute;left:590px;top:0;width:700px;height:100%;background:#fff;">
            <div class="panel-title" style="height:48px;"><span>话题</span></div>
            <div class="msg">${TAG} probe</div>
            <div class="msg">/status<br>Session: ${NEW_SESSION}<br>Status: 运行中</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
          </div>
        </div>`);
    }, 30_000);

    it('fails closed when a same-bottom titled background panel lacks the tag', async () => {
      // Two independent 「话题」 panels tie at the same edge. A tag in only the
      // side panel cannot rule out virtualization of the other copy, so the
      // background history must not be read and the wait stays fail closed.
      await expectRejects(`
        <div id="main">
          <div id="background" style="position:absolute;left:0;top:0;width:900px;height:100%;">
            <div class="panel-title" style="height:48px;"><span>话题</span></div>
            <div class="msg">background /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
          </div>
          <div id="sidePanel" style="position:absolute;left:590px;top:0;width:700px;height:100%;background:#fff;">
            <div class="panel-title" style="height:48px;"><span>话题</span></div>
            <div class="msg">${TAG} probe</div>
            <div class="msg">/status<br>Session: ${NEW_SESSION}<br>Status: 运行中</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
          </div>
        </div>`);
    }, 30_000);

    it('anchors the side panel when the probe tag is duplicated in the background conversation', async () => {
      await expectResolves(`
        <div id="main">
          <div id="background" style="position:absolute;left:0;top:0;width:900px;height:100%;">
            <div class="msg">${TAG} probe</div>
            <div class="msg">background /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
          </div>
          <div id="sidePanel" style="position:absolute;left:590px;top:0;width:700px;height:100%;background:#fff;">
            <div class="panel-title" style="height:48px;"><span>话题</span></div>
            <div class="msg">${TAG} probe</div>
            <div class="msg">/status<br>Session: ${NEW_SESSION}<br>Status: 运行中</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
          </div>
        </div>`);
    }, 30_000);

    it('does not let a deeper background wrapper win a same-bottom tie without a current echo', async () => {
      // The tag anchors the current (titled) panel, but it has no /status echo
      // yet. The background panel adds a meaningless wrapper that makes its
      // absolute depth greater; it must not supply its historical UUID.
      await expectRejects(`
        <div id="main">
          <div id="sidePanel" style="position:absolute;left:590px;top:0;width:700px;height:100%;background:#fff;">
            <div class="panel-title" style="height:48px;"><span>话题</span></div>
            <div class="msg">${TAG} probe</div>
            <div id="late"></div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
          </div>
          <div id="background" style="position:absolute;left:0;top:0;width:900px;height:100%;">
            <div id="backgroundTopic">
              <div class="panel-title" style="height:48px;"><span>话题</span></div>
              <div class="msg">background /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
              <div contenteditable="true" data-placeholder="回复话题"
                style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
            </div>
          </div>
        </div>`);
    }, 30_000);

    it('fails closed on a same-bottom tie when the probe tag is virtualized away', async () => {
      // No tag text is mounted, so depth must not guess ownership: the deeper
      // wrapped background panel holds a historical echo and must not be read.
      await expectRejects(`
        <div id="main">
          <div id="sidePanel" style="position:absolute;left:590px;top:0;width:700px;height:100%;background:#fff;">
            <div class="panel-title" style="height:48px;"><span>话题</span></div>
            <div class="msg">/status<br>Session: ${NEW_SESSION}<br>Status: 运行中</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
          </div>
          <div id="background" style="position:absolute;left:0;top:0;width:900px;height:100%;">
            <div id="backgroundTopic">
              <div class="panel-title" style="height:48px;"><span>话题</span></div>
              <div class="msg">background /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
              <div contenteditable="true" data-placeholder="回复话题"
                style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
            </div>
          </div>
        </div>`);
    }, 30_000);

    it('rejects when only the background tag copy survives virtualization in a tie', async () => {
      // The current side panel's tag is virtualized away and it has no echo;
      // the wrapped background panel keeps the tag and a historical UUID.
      // A lone background anchor must not be treated as current ownership.
      await expectRejects(`
        <div id="main">
          <div id="sidePanel" style="position:absolute;left:590px;top:0;width:700px;height:100%;background:#fff;">
            <div class="panel-title" style="height:48px;"><span>话题</span></div>
            <div id="late"></div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
          </div>
          <div id="background" style="position:absolute;left:0;top:0;width:900px;height:100%;">
            <div id="backgroundTopic">
              <div class="panel-title" style="height:48px;"><span>话题</span></div>
              <div class="msg">${TAG} probe</div>
              <div class="msg">background /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
              <div contenteditable="true" data-placeholder="回复话题"
                style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
            </div>
          </div>
        </div>`);
    }, 30_000);

    it('rejects independent sibling panels even when both keep the tag and background is deeper', async () => {
      // Two sibling titled panels both render the tag; a wrapper makes the
      // background panel deeper. Absolute depth cannot identify the current
      // surface across siblings, and the current panel has no echo yet.
      await expectRejects(`
        <div id="main">
          <div id="sidePanel" style="position:absolute;left:590px;top:0;width:700px;height:100%;background:#fff;">
            <div class="panel-title" style="height:48px;"><span>话题</span></div>
            <div class="msg">${TAG} probe</div>
            <div id="late"></div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
          </div>
          <div id="background" style="position:absolute;left:0;top:0;width:900px;height:100%;">
            <div id="backgroundTopic">
              <div class="panel-title" style="height:48px;"><span>话题</span></div>
              <div class="msg">${TAG} probe</div>
              <div class="msg">background /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
              <div contenteditable="true" data-placeholder="回复话题"
                style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
            </div>
          </div>
        </div>`);
    }, 30_000);

    it('treats an exactly 4px bottom gap as a unique active composer', async () => {
      await expectResolves(`
        <div id="main">
          <div id="background" style="position:absolute;left:0;top:0;width:900px;height:100%;">
            <div class="panel-title" style="height:48px;"><span>话题</span></div>
            <div class="msg">background /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:4px;left:0;width:100%;height:100px;"></div>
          </div>
          <div id="sidePanel" style="position:absolute;left:590px;top:0;width:700px;height:100%;background:#fff;">
            <div class="panel-title" style="height:48px;"><span>话题</span></div>
            <div class="msg">${TAG} probe</div>
            <div class="msg">/status<br>Session: ${NEW_SESSION}<br>Status: 运行中</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
          </div>
        </div>`);
    }, 30_000);

    it('picks the unique deepest nested panel regardless of composer order with three composers', async () => {
      await expectResolves(`
        <div id="main">
          <div id="background" style="position:absolute;left:0;top:0;width:900px;height:100%;">
            <div class="msg">${TAG} probe</div>
            <div class="msg">background one /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
          </div>
          <div id="sidePanel" style="position:absolute;left:590px;top:0;width:700px;height:100%;background:#fff;">
            <div class="panel-title" style="height:48px;"><span>话题</span></div>
            <div class="msg">${TAG} probe</div>
            <div class="msg">/status<br>Session: ${NEW_SESSION}<br>Status: 运行中</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
          </div>
        </div>`);
    }, 30_000);

    it('picks the deepest nested panel when the current side panel precedes background composers', async () => {
      await expectResolves(`
        <div id="main">
          <div id="sidePanel" style="position:absolute;left:590px;top:0;width:700px;height:100%;background:#fff;">
            <div class="panel-title" style="height:48px;"><span>话题</span></div>
            <div class="msg">${TAG} probe</div>
            <div class="msg">/status<br>Session: ${NEW_SESSION}<br>Status: 运行中</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
          </div>
          <div id="background" style="position:absolute;left:0;top:0;width:900px;height:100%;">
            <div class="msg">${TAG} probe</div>
            <div class="msg">background one /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
          </div>
        </div>`);
    }, 30_000);

    it('includes a transitive near-neighbor in the tie and rejects a stale sibling panel', async () => {
      // Bottom edges 100/97/94 form a 3px chain; the 94px current panel is 6px
      // from the maximum and was dropped by max-based grouping, letting the
      // nested stale panel at 97px supply its HIST UUID.
      await expectRejects(`
        <div id="main">
          <div id="outerBg" style="position:absolute;left:0;top:0;width:900px;height:100%;">
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;top:0;left:0;width:100%;height:100px;"></div>
          </div>
          <div id="stalePanel" style="position:absolute;left:0;top:0;width:700px;height:100%;">
            <div class="panel-title" style="height:48px;"><span>话题</span></div>
            <div class="msg">${TAG} probe</div>
            <div class="msg">stale /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;top:-3px;left:0;width:100%;height:100px;"></div>
          </div>
          <div id="sidePanel" style="position:absolute;left:590px;top:0;width:700px;height:100%;background:#fff;">
            <div class="panel-title" style="height:48px;"><span>话题</span></div>
            <div class="msg">${TAG} probe</div>
            <div id="late"></div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;top:-6px;left:0;width:100%;height:100px;"></div>
          </div>
        </div>`);
    }, 30_000);

    it('keeps an off-viewport tag as the echo lower bound while filtering only composers', async () => {
      await expectResolves(`
        <div id="main">
          <div id="sidePanel" style="position:absolute;left:590px;top:0;width:700px;height:100%;background:#fff;">
            <div class="panel-title" style="height:48px;"><span>话题</span></div>
            <div class="msg" style="position:absolute;top:-300px;left:0;">${TAG} probe</div>
            <div class="msg">/status<br>Session: ${NEW_SESSION}<br>Status: 运行中</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
          </div>
          <div id="background" style="position:absolute;left:0;top:0;width:900px;height:100%;">
            <div class="msg">${TAG} probe</div>
            <div class="msg">background /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
          </div>
        </div>`);
    }, 30_000);

    it('ignores an off-viewport stale composer when counting composers in the selected panel', async () => {
      await expectResolves(`
        <div id="main">
          <div id="sidePanel" style="position:absolute;left:590px;top:0;width:700px;height:100%;background:#fff;">
            <div class="panel-title" style="height:48px;"><span>话题</span></div>
            <div class="msg">${TAG} probe</div>
            <div class="msg">/status<br>Session: ${NEW_SESSION}<br>Status: 运行中</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;top:-300px;left:0;width:100px;height:100px;"></div>
          </div>
        </div>`);
    }, 30_000);

    it('fails closed instead of replacing an offscreen active composer with background history', async () => {
      await expectRejects(`
        <div id="main">
          <div id="sidePanel" style="position:absolute;left:590px;top:0;width:700px;height:100%;background:#fff;">
            <div class="panel-title" style="height:48px;"><span>话题</span></div>
            <div class="msg">${TAG} probe</div>
            <div class="msg">/status<br>Session: ${NEW_SESSION}<br>Status: 运行中</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;top:1200px;left:0;width:100%;height:100px;"></div>
          </div>
          <div id="background" style="position:absolute;left:0;top:0;width:900px;height:100%;">
            <div class="msg">background /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
          </div>
        </div>`);
    }, 30_000);

    it('fails closed when a nested active composer is horizontally offscreen', async () => {
      await expectRejects(`
        <div id="main">
          <div id="outerPanel" style="position:absolute;left:0;top:0;width:900px;height:100%;">
            <div class="msg">${TAG} probe</div>
            <div class="msg">/status<br>Session: ${NEW_SESSION}<br>Status: 运行中</div>
            <div id="staleNested" style="position:absolute;left:2000px;top:0;width:700px;height:100%;">
              <div class="panel-title" style="height:48px;"><span>话题</span></div>
              <div class="msg">${TAG} probe</div>
              <div class="msg">stale /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
              <div contenteditable="true" data-placeholder="回复话题"
                style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
            </div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
          </div>
        </div>`);
    }, 30_000);

    it('fails closed when depth selects an active beyond the transitive top span', async () => {
      await expectRejects(`
        <div id="main">
          <div id="outerPanel" style="position:absolute;left:0;top:0;width:900px;height:100%;">
            <div class="msg">${TAG} probe</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100px;height:100px;"></div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:3px;left:200px;width:100px;height:100px;"></div>
            <div id="staleNested">
              <div class="panel-title" style="height:48px;"><span>话题</span></div>
              <div class="msg">${TAG} probe</div>
              <div class="msg">stale /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
              <div contenteditable="true" data-placeholder="回复话题"
                style="position:absolute;bottom:6px;left:400px;width:100px;height:100px;"></div>
            </div>
          </div>
        </div>`);
    }, 30_000);

    it('does not count descendant panel composers in the selected outer panel', async () => {
      await expectResolves(`
        <div id="main">
          <div id="outerPanel" style="position:absolute;left:0;top:0;width:900px;height:100%;">
            <div class="panel-title" style="height:48px;"><span>话题</span></div>
            <div id="staleNested">
              <div class="panel-title" style="height:48px;"><span>话题</span></div>
              <div class="msg">stale /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
              <div contenteditable="true" data-placeholder="回复话题"
                style="position:absolute;bottom:120px;left:0;width:100px;height:100px;"></div>
            </div>
            <div class="msg">${TAG} probe</div>
            <div class="msg">/status<br>Session: ${NEW_SESSION}<br>Status: 运行中</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
          </div>
        </div>`);
    }, 30_000);

    it('rejects a nested titled panel when the shared outer tag is virtualized', async () => {
      await expectRejects(`
        <div id="main">
          <div id="outerPanel" style="position:absolute;left:0;top:0;width:900px;height:100%;">
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
            <div id="staleNested">
              <div class="panel-title" style="height:48px;"><span>话题</span></div>
              <div class="msg">${TAG} probe</div>
              <div class="msg">stale /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
              <div contenteditable="true" data-placeholder="回复话题"
                style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
            </div>
          </div>
        </div>`);
    }, 30_000);

    it('rejects nested independently titled panels even when both keep the tag', async () => {
      await expectRejects(`
        <div id="main">
          <div id="outerPanel" style="position:absolute;left:0;top:0;width:900px;height:100%;">
            <div class="panel-title" style="height:48px;"><span>话题</span></div>
            <div class="msg">${TAG} probe</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
            <div id="staleNested">
              <div class="panel-title" style="height:48px;"><span>话题</span></div>
              <div class="msg">${TAG} probe</div>
              <div class="msg">stale /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
              <div contenteditable="true" data-placeholder="回复话题"
                style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
            </div>
          </div>
        </div>`);
    }, 30_000);

    it('rejects tag and echo evidence owned by a non-tied nested surface', async () => {
      await expectRejects(`
        <div id="main">
          <div id="outerPanel" style="position:absolute;left:0;top:0;width:900px;height:100%;">
            <div class="msg">${TAG} probe</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100px;height:100px;"></div>
            <div id="sidePanel" style="position:absolute;left:590px;top:0;width:700px;height:100%;">
              <div class="panel-title" style="height:48px;"><span>话题</span></div>
              <div id="staleNested">
                <div class="panel-title" style="height:48px;"><span>话题</span></div>
                <div class="msg">${TAG} probe</div>
                <div class="msg">stale /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
                <div contenteditable="true" data-placeholder="回复话题"
                  style="position:absolute;bottom:0;left:2500px;width:100px;height:100px;"></div>
              </div>
              <div contenteditable="true" data-placeholder="回复话题"
                style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
            </div>
          </div>
        </div>`);
    }, 30_000);

    it('rejects a depth-selected active that skips a lower candidate outside the tie', async () => {
      await expectRejects(`
        <div id="main">
          <div id="outerPanel" style="position:absolute;left:0;top:0;width:900px;height:100%;">
            <div class="msg">${TAG} probe</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100px;height:100px;"></div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:5px;left:200px;width:100px;height:100px;"></div>
            <div id="sidePanel" style="position:absolute;left:590px;top:0;width:700px;height:100%;">
              <div class="panel-title" style="height:48px;"><span>话题</span></div>
              <div class="msg">${TAG} probe</div>
              <div class="msg">stale /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
              <div contenteditable="true" data-placeholder="回复话题"
                style="position:absolute;bottom:1px;left:0;width:100%;height:100px;"></div>
            </div>
          </div>
        </div>`);
    }, 30_000);

    it('uses the selected surface tag as the echo lower bound', async () => {
      await expectRejects(`
        <div id="main">
          <div id="outerPanel" style="position:absolute;left:0;top:0;width:900px;height:100%;">
            <div class="msg">${TAG} probe</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100px;height:100px;"></div>
            <div id="sidePanel" style="position:absolute;left:590px;top:0;width:700px;height:100%;">
              <div class="panel-title" style="height:48px;"><span>话题</span></div>
              <div class="msg">stale /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
              <div class="msg">${TAG} probe</div>
              <div contenteditable="true" data-placeholder="回复话题"
                style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
            </div>
          </div>
        </div>`);
    }, 30_000);

    it('does not let an offscreen duplicate composer veto the visible panel composer', async () => {
      await expectResolves(`
        <div id="main">
          <div id="topicPanel">
            <div class="msg">${TAG} probe</div>
            <div class="msg">/status<br>Session: ${NEW_SESSION}<br>Status: 运行中</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100px;height:100px;"></div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:2500px;width:100px;height:100px;"></div>
          </div>
        </div>`);
    }, 30_000);

    it('preserves inline and display-contents text in the selected surface', async () => {
      await expectResolves(`
        <style>.reply{display:none}.conversation .reply{display:block}</style>
        <div id="main">
          <div id="topicPanel"><div class="conversation">
            <div class="msg">${TAG} probe</div>
            <div class="msg reply"><span>/</span><span>status</span><br><span>Session: </span><span style="display:contents">${NEW_SESSION}</span><br>Status: 运行中</div>
            ${COMPOSER}
          </div></div>
        </div>`);
    }, 30_000);

    it('rejects an equal-bottom offscreen current candidate instead of accepting background history', async () => {
      await expectRejects(`
        <div id="main">
          <div id="sidePanel" style="position:absolute;left:590px;top:0;width:700px;height:100%;background:#fff;">
            <div class="panel-title" style="height:48px;"><span>话题</span></div>
            <div class="msg">${TAG} probe</div>
            <div class="msg">/status<br>Session: ${NEW_SESSION}<br>Status: 运行中</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:2500px;width:100%;height:100px;"></div>
          </div>
          <div id="background" style="position:absolute;left:0;top:0;width:900px;height:100%;">
            <div class="msg">${TAG} probe</div>
            <div class="msg">background /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
          </div>
        </div>`);
    }, 30_000);

    it('rejects bare text before the selected surface tag', async () => {
      await expectRejects(`
        <div id="main">
          <div id="topicPanel">
            /status<br>Session: ${HISTORICAL_SESSION}<br>等待中
            <span>${TAG} probe</span>
            ${COMPOSER}
          </div>
        </div>`);
    }, 30_000);

    it('rejects a tie when the selected surface tag follows its composer', async () => {
      await expectRejects(`
        <div id="main">
          <div id="outerPanel" style="position:absolute;left:0;top:0;width:900px;height:100%;">
            <div class="msg">${TAG} probe</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100px;height:100px;"></div>
            <div id="sidePanel" style="position:absolute;left:590px;top:0;width:700px;height:100%;">
              <div class="panel-title" style="height:48px;"><span>话题</span></div>
              <div class="msg">stale /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
              <div contenteditable="true" data-placeholder="回复话题"
                style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
              <div class="msg">${TAG} probe</div>
            </div>
          </div>
        </div>`);
    }, 30_000);

    it('rejects a nested titled surface without a visible composer', async () => {
      await expectRejects(`
        <div id="main">
          <div id="outerPanel" style="position:absolute;left:0;top:0;width:900px;height:100%;">
            <div class="msg">${TAG} probe</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100px;height:100px;"></div>
            <div id="sidePanel" style="position:absolute;left:590px;top:0;width:700px;height:100%;">
              <div class="panel-title" style="height:48px;"><span>话题</span></div>
              <div class="msg">${TAG} probe</div>
              <div id="staleNested">
                <div class="panel-title" style="height:48px;"><span>话题</span></div>
                <div class="msg">stale /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
                <div contenteditable="true" data-placeholder="回复话题" style="display:none"></div>
              </div>
              <div contenteditable="true" data-placeholder="回复话题"
                style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
            </div>
          </div>
        </div>`);
    }, 30_000);

    it('rejects two disjoint titled descendants in document order', async () => {
      await expectRejects(`
        <div id="main">
          <div id="outerPanel" style="position:absolute;left:0;top:0;width:900px;height:100%;">
            <div class="msg">${TAG} probe</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100px;height:100px;"></div>
            <div id="sidePanel" style="position:absolute;left:590px;top:0;width:700px;height:100%;">
              <div class="panel-title" style="height:48px;"><span>话题</span></div>
              <div class="msg">${TAG} probe</div>
              <div id="staleA" style="position:absolute;top:0;left:0"><div class="panel-title"><span>话题</span></div><div class="msg">A /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div></div>
              <div id="staleB" style="position:absolute;top:0;left:0"><div class="panel-title"><span>话题</span></div><div class="msg">B /status<br>Session: ${OLD_SESSION}<br>等待中</div></div>
              <div contenteditable="true" data-placeholder="回复话题"
                style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
            </div>
          </div>
        </div>`);
    }, 30_000);

    it('rejects an opacity-zero historical reply in the selected surface', async () => {
      await expectRejects(`
        <div id="main">
          <div id="topicPanel">
            <div class="msg">${TAG} probe</div>
            <div class="msg" style="opacity:0">/status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
            ${COMPOSER}
          </div>
        </div>`);
    }, 30_000);

    it('rejects an old reply when the only local tag follows the unique active composer', async () => {
      await expectRejects(`
        <div id="main">
          <div id="topicPanel">
            <div class="msg">stale /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
            ${COMPOSER}
            <div class="msg">${TAG} probe</div>
          </div>
        </div>`);
    }, 30_000);

    it('does not accept an older reply after a newer command-only echo', async () => {
      await expectRejects(`
        <div id="main">
          <div id="topicPanel">
            <div class="msg">${TAG} probe</div>
            <div class="msg">/status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
            <div class="msg">/status</div>
            ${COMPOSER}
          </div>
        </div>`);
    }, 30_000);

    it('reads a bare rendered status reply after the local tag', async () => {
      await expectResolves(`
        <div id="main">
          <div id="topicPanel">
            <span>${TAG} probe</span>
            /status<br>Session: ${NEW_SESSION}<br>Status: 运行中
            ${COMPOSER}
          </div>
        </div>`);
    }, 30_000);

    it('keeps the selected title content when the composer is a sibling', async () => {
      await expectResolves(`
        <div id="main">
          <div id="topicPanel">
            <div class="content">
              <div class="panel-title" style="height:48px;"><span>话题</span></div>
              <div class="msg">${TAG} probe</div>
              <div class="msg">/status<br>Session: ${NEW_SESSION}<br>Status: 运行中</div>
            </div>
            ${COMPOSER}
          </div>
        </div>`);
    }, 30_000);

    it('does not let a repeated root preview hide the current reply', async () => {
      await expectResolves(`
        <div id="main">
          <div id="topicPanel">
            <div class="msg">${TAG} probe</div>
            <div class="msg">/status<br>Session: ${NEW_SESSION}<br>Status: 运行中</div>
            <div class="msg">${TAG} probe</div>
            ${COMPOSER}
          </div>
        </div>`);
    }, 30_000);

    it('keeps seen background history out of a focused same-bottom tie', async () => {
      await expectResolves(`
        <div id="main">
          <div id="background" style="position:absolute;left:0;top:0;width:900px;height:100%;">
            <div class="msg">${TAG} probe</div>
            <div class="msg">background /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
          </div>
          <div id="sidePanel" style="position:absolute;left:590px;top:0;width:700px;height:100%;background:#fff;">
            <div class="panel-title" style="height:48px;"><span>话题</span></div>
            <div class="msg">${TAG} probe</div>
            <div class="msg">/status<br>Session: ${NEW_SESSION}<br>Status: 运行中</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
          </div>
        </div>`, new Set([HISTORICAL_SESSION]));
    }, 30_000);

    it('does not accept an unseen background UUID when the current panel has no new reply', async () => {
      await expectRejects(`
        <div id="main">
          <div id="background" style="position:absolute;left:0;top:0;width:900px;height:100%;">
            <div class="msg">${TAG} probe</div>
            <div class="msg">background /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
          </div>
          <div id="sidePanel" style="position:absolute;left:590px;top:0;width:700px;height:100%;background:#fff;">
            <div class="panel-title" style="height:48px;"><span>话题</span></div>
            <div class="msg">${TAG} probe</div>
            <div id="late"></div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
          </div>
        </div>`);
    }, 30_000);

    it('reads the placeholder session after close and a second status command', async () => {
      await expectResolves(`
        <div id="main">
          <div id="background" style="position:absolute;left:0;top:0;width:900px;height:100%;">
            <div class="msg">${TAG} probe</div>
            <div class="msg">background /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
          </div>
          <div id="sidePanel" style="position:absolute;left:590px;top:0;width:700px;height:100%;background:#fff;">
            <div class="panel-title" style="height:48px;"><span>话题</span></div>
            <div class="msg">${TAG} probe</div>
            <div class="msg">/status<br>Session: ${HISTORICAL_SESSION}<br>Status: 运行中</div>
            <div class="msg">/close<br>会话已关闭</div>
            <div class="msg">/status<br>Session: ${NEW_SESSION}<br>Status: 未启动</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
          </div>
        </div>`, new Set([HISTORICAL_SESSION]));
    }, 30_000);

    it('fails closed for a same-bottom tie without a focused composer', async () => {
      const page = await openPage(`
        <div id="main">
          <div id="background" style="position:absolute;left:0;top:0;width:900px;height:100%;">
            <div class="msg">${TAG} probe</div>
            <div class="msg">background /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
          </div>
          <div id="sidePanel" style="position:absolute;left:590px;top:0;width:700px;height:100%;background:#fff;">
            <div class="panel-title" style="height:48px;"><span>话题</span></div>
            <div class="msg">${TAG} probe</div>
            <div class="msg">/status<br>Session: ${NEW_SESSION}<br>Status: 运行中</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
          </div>
        </div>`, { focusCurrent: false });
      try {
        await expect(
          waitForNewStatusSession(page, new Set([HISTORICAL_SESSION]), 1_000, undefined, ROOT_MESSAGE),
        ).rejects.toThrow(/No \/status reply with a new session id/);
      } finally {
        await page.close();
      }
    }, 30_000);

    it('re-establishes a blurred current composer during polling', async () => {
      const page = await openPage(`
        <div id="main">
          <div id="background" style="position:absolute;left:0;top:0;width:900px;height:100%;">
            <div class="msg">${TAG} probe</div>
            <div class="msg">background /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
          </div>
          <div id="sidePanel" style="position:absolute;left:590px;top:0;width:700px;height:100%;background:#fff;">
            <div class="panel-title" style="height:48px;"><span>话题</span></div>
            <div class="msg">${TAG} probe</div>
            <div class="msg">/status<br>Session: ${NEW_SESSION}<br>Status: 运行中</div>
            <div contenteditable="true" data-placeholder="回复话题"
              style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
          </div>
        </div>`);
      // Model a Feishu rerender moving activeElement away after the send.
      await page.evaluate(() => {
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      });
      const refocus = vi.fn(async () => {
        await page.evaluate(() => {
          document.querySelector<HTMLElement>('#sidePanel [contenteditable="true"]')
            ?.focus({ preventScroll: true });
        });
      });
      try {
        await expect(
          waitForNewStatusSession(page, new Set([HISTORICAL_SESSION]), 5_000, undefined, ROOT_MESSAGE, refocus),
        ).resolves.toBe(NEW_SESSION);
        expect(refocus).toHaveBeenCalled();
      } finally {
        await page.close();
      }
    }, 30_000);

    it('validates the last status echo within one rendered container', async () => {
      await expectRejects(`
        <div id="main">
          <div id="topicPanel">
            <div class="msg">${TAG} probe</div>
            /status<br>Session: ${NEW_SESSION}<br>Status: 运行中<br>
            ${COMPOSER}
            /status<br>Session: ${NEW_SESSION}<br>Status: 运行中
          </div>
        </div>`);
    }, 30_000);

    it('fails closed when the lowest composer has no title panel instead of falling back to background', async () => {
      // Body-level siblings (LCA is the excluded body): the lower current
      // composer has no 话题 header, while the higher background panel does.
      await expectRejects(`
        <div id="untitledCurrent" style="position:absolute;left:1200px;top:0;width:700px;height:100%;background:#fff;">
          <div class="msg">${TAG} probe</div>
          <div class="msg">/status<br>Session: ${NEW_SESSION}<br>Status: 运行中</div>
          <div contenteditable="true" data-placeholder="回复话题"
            style="position:absolute;bottom:0;left:0;width:100%;height:100px;"></div>
        </div>
        <div id="titledBackground" style="position:absolute;left:610px;top:0;width:700px;height:100%;">
          <div class="panel-title" style="height:48px;"><span>话题</span></div>
          <div class="msg">background /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
          <div contenteditable="true" data-placeholder="回复话题"
            style="position:absolute;bottom:120px;left:0;width:100%;height:100px;"></div>
        </div>`);
    }, 30_000);

    it('fails closed when two visible composers share the same topic panel', async () => {
      await expectRejects(`
        <div id="main">
          <div id="topicPanel">
            <div class="msg">${TAG} probe</div>
            <div class="msg">/status<br>Session: ${NEW_SESSION}<br>Status: 运行中</div>
            ${COMPOSER}
            <div id="second-composer"><div contenteditable="true" data-placeholder="回复话题"></div></div>
          </div>
        </div>`);
    }, 30_000);

    it('fails closed in a native panel when the topic title is missing', async () => {
      // Without a detectable panel header, geometry cannot separate the
      // background conversation from the side panel; do not fall back to
      // global echo selection (which would accept the background history).
      const page = await openPage(`
        <div id="main" style="position:fixed;left:610px;top:0;right:0;height:100%;">
          <div id="background" style="position:absolute;inset:0;">
            <div class="msg">background /status<br>Session: ${HISTORICAL_SESSION}<br>等待中</div>
          </div>
          <div id="sidePanel" style="position:absolute;left:590px;top:0;width:700px;height:100%;background:#fff;">
            <div id="late"></div>
            ${COMPOSER}
          </div>
        </div>`, { injectTitle: false });
      try {
        await page.evaluate((newId) => {
          setTimeout(() => {
            document.getElementById('late')!.innerHTML =
              `/status<br>Session: ${newId}<br>Status: 运行中`;
          }, 600);
        }, NEW_SESSION);
        await expect(
          waitForNewStatusSession(page, new Set<string>(), 1_000, undefined, ROOT_MESSAGE),
        ).rejects.toThrow(/No \/status reply with a new session id/);
      } finally {
        await page.close();
      }
    }, 30_000);

    it('finds the composer from its ancestor text without a placeholder attribute', async () => {
      await expectResolves(`
        <div id="main">
          <div id="topicPanel">
            <div class="msg">${TAG} probe</div>
            <div class="msg">/status<br>Session: ${NEW_SESSION}<br>Status: 运行中</div>
            <div id="footer" style="height:120px;">
              <span>回复话题</span>
              <div contenteditable="true"></div>
              <label>同时发送到会话</label>
            </div>
          </div>
        </div>`);
    }, 30_000);
  });
}
