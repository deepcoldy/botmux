import { createBotTest } from './bot-test-factory.js';
import { describe, it, beforeAll, afterAll } from './midscene-suite.js';
import type { Browser, Page, BrowserContext } from 'playwright';
import { PlaywrightAgent } from '@midscene/web/playwright';
import {
  testMessage,
  sendMessage,
  openChat,
  clickDirectStartIfPresent,
  scrollThreadToBottom,
  waitForCodexSideResponse,
} from './helpers.js';
import { openTopicWithNativeFallback } from './topic-opening.js';
import { openFeishuSession, releaseFeishuSession } from './feishu-session.js';

export function registerMidsceneSuites(): void {
  createBotTest('Codex', { allowCodexUsageLimitResponse: true });

  describe('Codex prompt submission', () => {
    let browser: Browser;
    let context: BrowserContext;
    let page: Page;
    let agent: PlaywrightAgent;

    beforeAll(async () => {
      ({ browser, context, page, agent } = await openFeishuSession((p, a) => openChat(p, a, 'Codex')));
    });

    afterAll(async () => {
      await releaseFeishuSession({ browser, context, page, agent }, { closeBotSession: true, publishVideo: true });
    });

    it('submits the wrapped Codex prompt and receives a Codex-side response', async () => {
      const marker = `CODEX_E2E_MARKER_${Date.now()}`;
      // Plain tag — this test supplies its own marker instruction.
      const msg = `${testMessage('codex-marker', { plain: true })} 请在最终回复中原样包含 ${marker}`;

      await sendMessage(agent, msg, page);
      const topicRoute = await openTopicWithNativeFallback(agent, page, msg);
      const allowNativePanel = topicRoute === 'native';
      await clickDirectStartIfPresent(agent, page, { expectMs: 90_000, allowNativePanel });

      await scrollThreadToBottom(agent, { allowNativePanel });
      await waitForCodexSideResponse(agent, { marker, timeoutMs: 180_000, allowNativePanel });
      // List open can spend its full 120s before the native fallback, whose
      // own retry budget plus direct-start (90s) and reply (180s) waits can
      // exceed the old 420s ceiling. Match the factory Codex case budget.
    }, 600_000);
  });
}
