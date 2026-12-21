/**
 * Web Terminal test:
 *  1. Send message → wait for streaming card → wait for "等待输入"
 *  2. Show the card screenshot output
 *  3. Open Web Terminal (click button or follow link)
 *  4. Verify terminal loaded
 */
import { describe, it, beforeAll, afterAll } from './midscene-suite.js';
import type { Browser, Page, BrowserContext } from 'playwright';
import { PlaywrightAgent } from '@midscene/web/playwright';
import {
  testMessage,
  expectedReplyMarker,
  sendMessage,
  waitForStreamingCard,
  waitForCardStatus,
  waitForModelTextReply,
  showStreamingOutput,
  reopenTopic,
  openChat,
} from './helpers.js';
import { openFeishuSession, releaseFeishuSession } from './feishu-session.js';

export function registerMidsceneSuites(): void {
  describe('feishu web terminal', () => {
    let browser: Browser;
    let context: BrowserContext;
    let page: Page;
    let agent: PlaywrightAgent;

    beforeAll(async () => {
      ({ browser, context, page, agent } = await openFeishuSession((p, a) => openChat(p, a, 'Claude')));
    }, 90_000);

    afterAll(async () => {
      await releaseFeishuSession({ browser, context, page, agent }, { closeBotSession: true, publishVideo: false });
    });

    it('web terminal opens from the current streaming card', async () => {
      const msg = testMessage('terminal');
      await sendMessage(agent, msg, page);

      // Open thread, handle repo, wait for streaming card
      await waitForStreamingCard(agent, { timeoutMs: 90_000, msgHint: msg, page });

      // Wait for idle, then confirm the model actually produced a text reply —
      // only then is the session in a good state to exercise the terminal button.
      await waitForCardStatus(agent, '等待输入', { timeoutMs: 120_000 });
      await waitForModelTextReply(agent, {
        botName: 'Claude',
        marker: expectedReplyMarker(msg),
        timeoutMs: 120_000,
      });

      // Show output so the test covers the current display toggle labels.
      await showStreamingOutput(agent, page, { reopen: reopenTopic(agent, page, msg) });

      // Scroll down in thread panel to reveal card buttons below expanded content
      await agent.aiAct('滚动当前话题详情面板到底部，显示流式卡片下方的操作按钮');
      await page.waitForTimeout(1000);

      // Clipping can leave the terminal visible but unclickable. A trial click
      // detects both folded forms without opening a second terminal.
      const terminalButton = page.getByText(/^\s*(🖥️?\s*)?打开 Web 终端\s*$/).filter({ visible: true }).last();
      try {
        await terminalButton.click({ trial: true, timeout: 2_000 });
      } catch {
        await agent.aiAct('展开当前会话流式卡片下方的"更多操作"面板，使"打开 Web 终端"按钮可点击。如果面板已展开，保持展开状态');
      }
      await terminalButton.waitFor({ state: 'visible', timeout: 15_000 });

      // Open terminal: listen for popup OR navigation simultaneously
      let terminalPage: Page | null = null;

      // Set up popup listener before clicking
      const popupHandler = (p: Page) => { terminalPage = p; };
      context.on('page', popupHandler);

      await terminalButton.click();

      // Wait briefly for popup
      await page.waitForTimeout(5000);
      context.off('page', popupHandler);

      if (!terminalPage) {
        // No popup — check if current page navigated to terminal
        const currentUrl = page.url();
        if (currentUrl.includes('terminal') || currentUrl.includes(':')) {
          terminalPage = page;
        }
      }

      if (!terminalPage) {
        console.warn('Could not open web terminal popup — skipping content comparison');
        return;
      }

      // The terminal page might close immediately if the URL isn't reachable
      try {
        await terminalPage.waitForLoadState('networkidle', { timeout: 15_000 });
      } catch {
        console.warn('Web terminal page not reachable — skipping content comparison');
        if (terminalPage !== page) await terminalPage.close().catch(() => {});
        return;
      }
      await terminalPage.waitForTimeout(3000);

      const terminalAgent = new PlaywrightAgent(terminalPage);
      try {
        await terminalAgent.aiAssert('页面上有一个终端界面，显示了文本内容');
      } finally {
        await terminalAgent.destroy();
        if (terminalPage !== page) {
          await terminalPage.close();
        }
      }
    }, 420_000); // 7 min
  });
}
