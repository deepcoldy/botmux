/**
 * Conversation flows inside one Claude private-chat topic — what a real user
 * does after the first reply:
 *
 *  1. Follow-up: a second message in the same topic reaches the same CLI
 *     session. The follow-up asks the model to repeat the first turn's ACK
 *     marker, which only a session that still holds that turn can do.
 *  2. Topic commands: `/status` reports the live session, `/close` ends it, and
 *     a second `/status` shows a different, not-yet-started session — proof the
 *     old CLI session is really gone rather than just relabelled.
 *
 * Slash commands are typed with real key presses (`typeThreadReply`) because
 * the daemon parses the literal text.
 */
import { describe, it, beforeAll, afterAll } from './midscene-suite.js';
import type { Browser, Page, BrowserContext } from 'playwright';
import { PlaywrightAgent } from '@midscene/web/playwright';
import {
  awaitCommandReply,
  followUpMessage,
  expectedRecallMarker,
  messageTag,
  sendMessage,
  typeThreadReply,
  openChat,
  openThreadForMessage,
  openNativeTopicForMessage,
  waitForReplyLine,
  reopenTopic,
  recordTextEvidence,
  replyAfterCommand,
  scrollThreadToBottom,
  scrollConversation,
} from './helpers.js';
import { openFeishuSession, releaseFeishuSession } from './feishu-session.js';

interface BrowserSession {
  browser: Browser;
  context: BrowserContext;
  page: Page;
  agent: PlaywrightAgent;
}

async function openClaudeChat(): Promise<BrowserSession> {
  return openFeishuSession((page, agent) => openChat(page, agent, 'Claude'));
}

async function releaseBrowser(session: Partial<BrowserSession>): Promise<void> {
  await releaseFeishuSession(session, { closeBotSession: true, publishVideo: true });
}

/**
 * Try the established topic-list path first. If its virtualized list stays
 * stale, open the exact root message already visible in the main conversation
 * through its native topic toolbar instead of declaring the topic missing.
 */
export async function openTopicForConversation(
  agent: PlaywrightAgent,
  page: Page,
  msg: string,
  ops: { openFromList?: () => Promise<void>; openNative?: () => Promise<void> } = {},
): Promise<void> {
  const openFromList = ops.openFromList
    ?? (() => openThreadForMessage(agent, { timeoutMs: 120_000, msgHint: msg, page }));
  const openNative = ops.openNative ?? (() => openNativeTopicForMessage(agent, page, msg));
  try {
    await openFromList();
  } catch (listError) {
    try {
      await openNative();
    } catch (nativeError) {
      throw new AggregateError(
        [listError, nativeError],
        `Could not open topic ${messageTag(msg)} from the list or its root message`,
      );
    }
  }
}

/**
 * Open a new topic with a recall probe and wait for its reply. The reply line
 * (`ACK-<tag> RECALL ACK-<tag>`) exists only in the bot's answer — counting a
 * bare ACK marker is not enough, because the topic list previews the prompt.
 * The bot may post a repo card first; waitForReplyLine starts the session.
 */
async function startTopic({ agent, page }: BrowserSession, msg: string): Promise<void> {
  await sendMessage(agent, msg, page);
  await openTopicForConversation(agent, page, msg);
  await waitForReplyLine(page, expectedRecallMarker(msg, msg), { agent, reopen: reopenTopic(agent, page, msg) });
}

// `/status` prints `Session: <uuid>`; session ids are randomUUID().
const STATUS_SESSION_PATTERN =
  /Session:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
const STATUS_REPLY_PATTERN = new RegExp(STATUS_SESSION_PATTERN.source, 'i');

async function visibleStatusSessions(page: Page): Promise<Set<string>> {
  const text = await page.locator('body').innerText();
  return new Set([...text.matchAll(STATUS_SESSION_PATTERN)].map((match) => match[1].toLowerCase()));
}

/**
 * Read the conversation region that structurally contains the open topic.
 *
 * Feishu keeps the chat list in a separate region and virtualizes a long topic
 * into batches that share one scroll container. Matching `/status` by the first
 * ancestor whose text contains it can stop at a batch wrapper (the newest reply
 * is in a later batch) or climb to a shared app wrapper that also holds other
 * topics' historical echoes. Walk up from the probe message to the outermost
 * main-area scroll container, which holds every batch of this topic; fall back
 * to the main-area column for topics short enough not to scroll. Return '' when
 * no topic boundary can be established so the matcher fails closed.
 */
async function readStatusTopicText(page: Page, rootMessage: string): Promise<string> {
  const tag = messageTag(rootMessage);
  return page.getByText(tag, { exact: false }).last().evaluate((root) => {
    const doc = typeof document === 'undefined' ? null : document;
    const width = doc?.documentElement?.clientWidth || 1920;
    const MAIN_EDGE = width * 0.3;
    const isMainArea = (el: HTMLElement | SVGElement) => {
      const rect = el.getBoundingClientRect?.();
      return Boolean(rect && rect.right >= MAIN_EDGE && rect.height >= 80);
    };
    const isConversationScroller = (el: HTMLElement | SVGElement) => {
      if (!isMainArea(el)) return false;
      const metrics = el as HTMLElement;
      if (metrics.scrollHeight <= metrics.clientHeight + 4) return false;
      if (typeof getComputedStyle !== 'function') return true;
      const overflowY = getComputedStyle(el).overflowY;
      return overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay';
    };

    let scroller: HTMLElement | SVGElement | null = null;
    let column: HTMLElement | SVGElement | null = null;
    let current: HTMLElement | SVGElement | null = root;
    while (current && current !== doc?.body && current !== doc?.documentElement) {
      if (isConversationScroller(current)) {
        scroller = current; // outermost qualifying scroller contains every batch
      } else {
        const rect = current.getBoundingClientRect?.();
        if (rect && rect.left >= MAIN_EDGE && rect.height >= 200) column = current;
      }
      current = current.parentElement;
    }
    const region = scroller ?? column;
    return region && 'innerText' in region ? region.innerText : '';
  }).catch(() => '');
}

/**
 * Wait for a `/status` reply naming a session id not in `seen`, and return it.
 * Reads the DOM: the id is an opaque string that must be compared exactly,
 * which a vision model may misread. Comparing against ids already on the page
 * keeps older `/status` replies and topic-list previews from matching. A stale
 * view reopens through awaitCommandReply without relaxing that exact-id rule.
 * When rootMessage is present, the echo and UUID must also belong to that
 * probe's own topic, not a hidden or unrelated /status conversation.
 */
export async function waitForNewStatusSession(
  page: Page,
  seen: Set<string>,
  timeoutMs = 60_000,
  reopen?: () => Promise<void>,
  rootMessage?: string,
): Promise<string> {
  const match = await awaitCommandReply(
    {
      read: () => rootMessage ? readStatusTopicText(page, rootMessage) : page.locator('body').innerText(),
      nudge: () => scrollConversation(page),
      reopen,
      isPageClosed: () => page.isClosed(),
      now: () => Date.now(),
      sleep: (ms) => page.waitForTimeout(ms),
      log: (message) => console.warn(`[e2e] ${message}`),
    },
    '/status',
    STATUS_SESSION_PATTERN,
    timeoutMs,
    (text) => {
      // Restrict the candidate to the answer after the latest command echo:
      // reopening can hydrate older, previously unseen replies elsewhere in the
      // body, but they do not prove this /status changed the session.
      const candidate = replyAfterCommand(text, '/status', STATUS_REPLY_PATTERN);
      if (!candidate || seen.has(candidate[1].toLowerCase())) return null;
      return candidate;
    },
  );
  if (!match) throw new Error(`No /status reply with a new session id appeared within ${timeoutMs}ms`);
  const id = match[1].toLowerCase();
  seen.add(id);
  return id;
}

/** The `/status` reply naming `sessionId` reports `Status: <expected>`. */
async function expectStatusLine(page: Page, sessionId: string, expected: string[]): Promise<void> {
  const deadline = Date.now() + 30_000;
  let status: string | undefined;
  while (Date.now() < deadline) {
    const body = (await page.locator('body').innerText()).toLowerCase();
    const at = body.lastIndexOf(`session: ${sessionId}`);
    status = at >= 0 ? body.slice(at, at + 600).match(/status:\s*(\S+)/)?.[1] : undefined;
    if (status && expected.includes(status)) return;
    await scrollConversation(page);
    await page.waitForTimeout(2_000);
  }
  throw new Error(`/status for ${sessionId} reported "${status ?? 'nothing'}", expected ${expected.join(' or ')}`);
}

export function registerMidsceneSuites(): void {
  describe('feishu topic conversation', () => {
    let session: BrowserSession | undefined;

    beforeAll(async () => {
      session = await openClaudeChat();
    }, 120_000);

    afterAll(async () => {
      await releaseBrowser(session ?? {});
    });

    it('a follow-up reply in the same topic reaches the same session and its history', async () => {
      const live = session!;
      const first = followUpMessage('turn1');
      await startTopic(live, first);

      // The follow-up goes into the open topic, not a new top-level message.
      const followUp = followUpMessage('turn2');
      await typeThreadReply(live.agent, live.page, followUp);
      // Exact DOM match: the recall line only exists in the reply (the prompt
      // holds a placeholder), and a vision model blurs long digit runs.
      const recall = expectedRecallMarker(followUp, first);
      await waitForReplyLine(live.page, recall, {
        agent: live.agent,
        reopen: reopenTopic(live.agent, live.page, first),
      });
      await recordTextEvidence(live.agent, live.page, recall, 'Follow-up reply recalls the first turn');
    }, 600_000);
  });

  describe('feishu topic commands', () => {
    let session: BrowserSession | undefined;

    beforeAll(async () => {
      session = await openClaudeChat();
    }, 120_000);

    afterAll(async () => {
      await releaseBrowser(session ?? {});
    });

    it('/status reports the live session and /close ends it', async () => {
      const live = session!;
      const { agent, page } = live;
      const first = followUpMessage('cmd');
      await startTopic(live, first);
      const reopen = reopenTopic(agent, page, first);

      const seen = await visibleStatusSessions(page);
      await typeThreadReply(agent, page, '/status');
      const liveSession = await waitForNewStatusSession(page, seen, 60_000, reopen, first);
      // An idle CLI may be suspended between turns, so a live session reports
      // either state; what /close must change is the session id.
      await expectStatusLine(page, liveSession, ['运行中', '等待中']);

      await typeThreadReply(agent, page, '/close');
      await page.getByText('会话已关闭').last().waitFor({ timeout: 60_000 });
      await scrollThreadToBottom(agent);
      await agent.aiWaitFor(
        '主内容区正在显示的测试话题里，当前会话的卡片已变为"🛑 会话已关闭"状态，' +
          '卡片上有"恢复会话"按钮',
        { timeoutMs: 30_000, checkIntervalMs: 3_000 },
      );

      // /status after /close pre-creates a placeholder session that has not
      // started a CLI: a different id, and 「等待中」 instead of 「运行中」.
      await typeThreadReply(agent, page, '/status');
      // A new id alone proves the closed session no longer owns the topic.
      const placeholder = await waitForNewStatusSession(page, seen, 60_000, reopen, first);
      await expectStatusLine(page, placeholder, ['等待中']);

      // Close the placeholder too so the topic leaves no session behind.
      await typeThreadReply(agent, page, '/close');
    }, 600_000);
  });
}
