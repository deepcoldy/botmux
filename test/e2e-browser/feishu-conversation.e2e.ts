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
  topicReplyFocus,
} from './helpers.js';
import { openFeishuSession, releaseFeishuSession } from './feishu-session.js';
import { threadHistoryReader } from './feishu-test-daemon.js';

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
 * Self-contained in-page walker as a raw string. Playwright only serializes
 * evaluate callbacks, and tsx/esbuild keepNames wraps nested named helpers with
 * __name, which is undefined in the page (same failure mode as FIND_EDITOR in
 * helpers.ts); a raw string cannot be transformed and is evaluated as-is.
 *
 * Ownership is established from the live topic panel, not the probe root
 * (whose messages Feishu virtualizes away):
 *  1. collect visible topic composers (hidden stale composers ignored);
 *  2. pick the lowest composer as the active surface; a same-bottom tie first
 *     requires nested, locally tagged panels, then exactly one focused
 *     composer. Neither DOM depth nor UUID newness proves panel ownership;
 *     independent sibling panels or multiple composers stay fail closed;
 *  3. only accept visible `/status` echoes inside that panel.
 * If the header/panel cannot be established (or no panel echo is mounted),
 * return '' and fail closed; there is deliberately no global echo fallback
 * that could read a background or left-list conversation's UUID.
 */
const STATUS_TOPIC_PANEL_TEXT = `((tag) => {
  const width = document.documentElement.clientWidth || 1920;
  const height = document.documentElement.clientHeight || 1080;
  const edge = width * 0.3;
  const TOPIC_RE = /回复话题|Reply to topic|同时发送到|Also send to/i;
  const PRECEDING = Node.DOCUMENT_POSITION_PRECEDING;
  const FOLLOWING = Node.DOCUMENT_POSITION_FOLLOWING;
  const SESSION_RE = /Session:\\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

  const visibleMain = (el) => {
    if (!el || !el.getBoundingClientRect) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
    return rect.left >= edge;
  };

  // Viewport intersection is evaluated only for composer ownership: off-screen
  // tag/echo nodes must still participate in the document-order lower bound.
  const inViewport = (el) => {
    const rect = el.getBoundingClientRect();
    return rect.bottom > 0 && rect.top < height && rect.right > 0 && rect.left < width;
  };

  const editors = Array.from(document.querySelectorAll('[contenteditable="true"], textarea'));
  const composers = [];
  for (const ed of editors) {
    const attrs = ['placeholder', 'data-placeholder', 'aria-placeholder', 'aria-label']
      .map((name) => ed.getAttribute(name) || '').join(' ');
    let isTopic = /回复话题|Reply to topic/i.test(attrs);
    if (!isTopic) {
      let node = ed;
      for (let depth = 0; node && depth < 8; depth += 1, node = node.parentElement) {
        const rect = node.getBoundingClientRect();
        if (rect.height > 260) break;
        if (TOPIC_RE.test(node.innerText || '')) { isTopic = true; break; }
      }
    }
    if (isTopic && visibleMain(ed)) composers.push(ed);
  }
  if (composers.length === 0) return '';

  // Optional lower bound: when the probe tag is still rendered in the main
  // area, only accept echoes after it. Virtualized-away tags simply drop it.
  // The same tag text may be duplicated in the background conversation and
  // the current topic panel, so keep every visible node for panel anchoring.
  // The selected surface later chooses its own local tag for echo ordering.
  const tagNodes = [];
  const tagWalker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let tagText;
  while ((tagText = tagWalker.nextNode())) {
    if (tagText.nodeValue && tagText.nodeValue.indexOf(tag) !== -1 && visibleMain(tagText.parentElement)) {
      tagNodes.push(tagText);
    }
  }

  // The open topic has a 「话题」 header. Its LCA with the composer is the
  // topic panel. In native side-panel mode the background conversation is a
  // sibling outside that panel, so geometry (both are in the main area) cannot
  // separate them; title containment does.
  const titles = [];
  const titleWalker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let titleText;
  while ((titleText = titleWalker.nextNode())) {
    const value = (titleText.nodeValue || '').trim();
    if (!/^(话题|Topic)$/.test(value)) continue;
    const titleEl = titleText.parentElement;
    if (!titleEl) continue;
    const rect = titleEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    if (rect.top > height * 0.15) continue; // left-nav 「话题」 section header
    if (rect.left < width * 0.25) continue;
    if (titles.indexOf(titleEl) === -1) titles.push(titleEl);
  }

  // Resolve each composer's topic panel: the deepest visible ancestor that
  // contains a 「话题」 header and passes the main-area geometry filter.
  const resolvePanel = (composerEl) => {
    let panel = null;
    let title = null;
    let panelDepth = -1;
    for (const titleEl of titles) {
      let candidate = composerEl;
      while (candidate && !candidate.contains(titleEl)) candidate = candidate.parentElement;
      if (!candidate || candidate === document.body || candidate === document.documentElement) continue;
      if (candidate.getBoundingClientRect().left < width * 0.28) continue;
      let depth = 0;
      for (let node = candidate; node; node = node.parentElement) depth += 1;
      if (depth > panelDepth) {
        panelDepth = depth;
        panel = candidate;
        title = titleEl;
      }
    }
    return { panel, titleEl: title };
  };

  // Select the active composer from ALL visible composers before requiring a
  // title panel: a lower composer without a 「话题」 ancestor must fail closed,
  // never be dropped so a higher titled background becomes the fallback.
  const candidates = composers.map((composerEl) => {
    const { panel, titleEl } = resolvePanel(composerEl);
    return {
      composer: composerEl,
      panel,
      titleEl,
      bottom: composerEl.getBoundingClientRect().bottom,
    };
  });
  if (candidates.length === 0) return '';
  const candidatePanels = candidates.map((candidate) => candidate.panel).filter(Boolean);

  candidates.sort((a, b) => b.bottom - a.bottom);
  // Build the top cluster transitively: consecutive edges less than 4px apart
  // belong to the same same-bottom group, so a 100/97/94 chain is not split by
  // comparing every edge only to the maximum. The boundary is strict.
  const tied = [candidates[0]];
  for (let i = 1; i < candidates.length; i += 1) {
    if (candidates[i - 1].bottom - candidates[i].bottom < 4) tied.push(candidates[i]);
    else break;
  }

  const visibleTied = tied.filter((candidate) => inViewport(candidate.composer));
  if (visibleTied.length === 0) return '';
  let active = visibleTied[0];
  if (visibleTied.length > 1) {
    // Same-bottom layout (background conversation + current topic side panel).
    // Panel nesting and local tags bound the evidence surface, but cannot say
    // which surface received this command. Independent siblings still fail
    // closed; a uniquely focused composer below supplies that separate signal.
    if (visibleTied.some((candidate) => !candidate.panel)) return '';
    if (tagNodes.length === 0) return '';
    // Panels virtualize independently: every tied panel must retain a LOCAL
    // tag copy. A tag contained only by a deeper tied panel belongs to that
    // descendant surface and cannot satisfy an ancestor's ownership evidence.
    const tiedPanels = visibleTied.map((candidate) => candidate.panel);
    if (visibleTied.some((candidate) => !tagNodes.some((node) =>
      candidate.panel.contains(node) && !candidatePanels.some((other) =>
        other !== candidate.panel && candidate.panel.contains(other) && other.contains(node))))) return '';
    for (let i = 0; i < tiedPanels.length; i += 1) {
      for (let j = i + 1; j < tiedPanels.length; j += 1) {
        const panelA = tiedPanels[i];
        const panelB = tiedPanels[j];
        if (panelA !== panelB && !panelA.contains(panelB) && !panelB.contains(panelA)) {
          return '';
        }
      }
    }
    // Multiple independently titled nested panels remain ambiguous: an outer
    // tag can be inherited from the inner one.
    const panelsWithOwnTitle = tiedPanels.filter((panel) => titles.some((titleEl) =>
      panel.contains(titleEl) && !candidatePanels.some((other) =>
        other !== panel && panel.contains(other) && other.contains(titleEl))));
    if (panelsWithOwnTitle.length > 1) return '';
    const focused = visibleTied.filter((candidate) => {
      const activeElement = document.activeElement;
      return activeElement && (candidate.composer === activeElement
        || candidate.composer.contains(activeElement));
    });
    // UUID newness is not ownership evidence. Only the uniquely focused
    // composer may disambiguate a same-bottom tie; otherwise fail closed.
    if (focused.length !== 1) return '';
    active = focused[0];
  }

  if (!active.panel || !inViewport(active.composer)) return '';
  // Transitive grouping may chain beyond 4px. Focus can disambiguate only a
  // final active that is still within the strict 4px span of the top composer.
  if (tied[0].bottom - active.bottom >= 4) return '';
  const remaining = candidates.filter((candidate) => !visibleTied.includes(candidate));
  // An offscreen composer outranking active is not safe to ignore. After a
  // focus-based tie resolution, excluded candidates must match both active's
  // bottom and panel ownership; otherwise a lower surface was skipped.
  if (remaining.some((candidate) => !inViewport(candidate.composer)
    && candidate.bottom > active.bottom)) return '';
  if (tied.length > 1 && remaining.some((candidate) =>
    candidate.bottom !== active.bottom || candidate.panel !== active.panel)) return '';

  // Only composers owned by the selected panel itself count as ambiguity;
  // descendant panels and off-screen stale editors have their own surfaces.
  const composersInPanel = candidates.filter((candidate) =>
    candidate.panel === active.panel && inViewport(candidate.composer));
  if (composersInPanel.length !== 1) return '';

  function readEvidence(titlePanel, composer, activeTitle) {
  const nestedPanels = [];
  const addExcluded = (panel, list) => {
    if (panel && panel !== titlePanel && titlePanel.contains(panel) && !list.includes(panel)) {
      list.push(panel);
    }
  };
  for (const candidate of candidates) addExcluded(candidate.panel, nestedPanels);
  const firstLocalTag = tagNodes.find((node) => titlePanel.contains(node)
    && (composer.compareDocumentPosition(node) & PRECEDING)) || null;
  // A titled descendant owns its replies even when its composer is hidden or
  // unmounted. Find the nearest titled surface that owns command or Session.
  for (const titleEl of titles) {
    let surface = titleEl;
    while (surface && surface !== titlePanel) {
      const text = surface.innerText || '';
      if (text.indexOf('/status') !== -1 || SESSION_RE.test(text)) {
        if (titleEl === activeTitle && (surface === titlePanel
          || (firstLocalTag && surface.contains(firstLocalTag)))) {
          surface = null;
          break;
        }
        addExcluded(surface, nestedPanels);
        break;
      }
      surface = surface.parentElement;
    }
  }
  const inNestedSurface = (el) => nestedPanels.some((panel) => panel.contains(el));
  // The first local root copy anchors the reply; a repeated preview mounted
  // after the answer must not move the lower bound past that answer.
  const panelTagNode = tagNodes.find((node) => titlePanel.contains(node)
    && !inNestedSurface(node) && (composer.compareDocumentPosition(node) & PRECEDING)) || null;
  const hasMountedTagInPanel = tagNodes.some((node) => titlePanel.contains(node));
  if (hasMountedTagInPanel && !panelTagNode) return '';

  const renderedContainer = (el) => {
    let container = el;
    while (container && container !== titlePanel
      && getComputedStyle(container).display === 'contents') container = container.parentElement;
    return container || titlePanel;
  };
  const elements = [titlePanel, ...titlePanel.querySelectorAll('*')];
  const commandMatches = elements.filter((el) => (el.innerText || '').indexOf('/status') !== -1
    && visibleMain(renderedContainer(el)) && !inNestedSurface(el));
  const deepest = (matches) => matches.filter((el) =>
    !matches.some((other) => other !== el && el.contains(other)));
  const commands = deepest(commandMatches);
  if (commands.length === 0) return '';
  const findSource = (el, needle) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let fallback = null;
    let matchNode = null;
    let textNode;
    while ((textNode = walker.nextNode())) {
      if (!fallback) fallback = textNode;
      // replyAfterCommand uses the last echo. Validate that exact source, not
      // an older /status text node in the same rendered container.
      if (textNode.nodeValue && needle.test(textNode.nodeValue)) matchNode = textNode;
    }
    return matchNode || fallback;
  };
  const latestCommand = commands[commands.length - 1];
  const commandSource = findSource(latestCommand, /status/i);
  if (!commandSource) return '';
  let sessionSource = null;
  const sessionWalker = document.createTreeWalker(titlePanel, NodeFilter.SHOW_TEXT);
  let sessionText;
  while ((sessionText = sessionWalker.nextNode())) {
    if (!SESSION_RE.test(sessionText.nodeValue || '')) continue;
    if (sessionText === commandSource
      || (commandSource.compareDocumentPosition(sessionText) & FOLLOWING)) {
      sessionSource = sessionText;
      break;
    }
  }
  const latest = [[latestCommand, /status/i, commandSource]];
  // Validate the same first Session after the command that replyAfterCommand
  // will parse. A command with no later Session remains a cutoff, not an answer.
  if (sessionSource) latest.push([sessionSource.parentElement, /session:/i, sessionSource]);
  for (const [el, needle, sourceNode] of latest) {
    const source = sourceNode || findSource(el, needle);
    if (!source) return '';
    const container = renderedContainer(source.parentElement);
    if (!visibleMain(container) || inNestedSurface(source)) return '';
    if (!(composer.compareDocumentPosition(source) & PRECEDING)) return '';
    if (panelTagNode && !(panelTagNode.compareDocumentPosition(source) & FOLLOWING)) return '';
  }
  // Keep the panel's rendered conversation intact so a newer command-only echo
  // still cuts off older replies. The two latest sources were validated above.
  // A trailing newline also makes a final bare /status a real cutoff.
  return titlePanel.innerText + '\\n';
}

  return readEvidence(active.panel, active.composer, active.titleEl);
})`;

async function readStatusTopicText(page: Page, rootMessage: string): Promise<string> {
  const tag = messageTag(rootMessage);
  try {
    const text = await page.evaluate(`${STATUS_TOPIC_PANEL_TEXT}(${JSON.stringify(tag)})`);
    return typeof text === 'string' ? text : '';
  } catch {
    // empty so the caller keeps its reopen and fail-closed behavior.
    return '';
  }
}

/**
 * Wait for a `/status` reply naming a session id not in `seen`, and return it.
 * Reads the DOM: the id is an opaque string that must be compared exactly,
 * which a vision model may misread. Comparing against ids already on the page
 * keeps older `/status` replies and topic-list previews from matching. A stale
 * view reopens through awaitCommandReply without relaxing that exact-id rule.
 * When rootMessage is present, the echo and UUID must also belong to that
 * probe's own topic, not a hidden or unrelated /status conversation.
 * `refocus` restores the same topic composer used to send the command after a
 * rerender, new-message click or reopen; without it a lost-focus tie stays
 * fail closed rather than falling back to a background panel.
 * An optional authenticated `readEvidence` bypasses browser virtualization
 * entirely while preserving the same latest-command, exact-UUID and seen rules.
 * Transient history reads fail closed and keep the bounded wait alive.
 */
export async function waitForNewStatusSession(
  page: Page,
  seen: Set<string>,
  timeoutMs = 60_000,
  reopen?: () => Promise<void>,
  rootMessage?: string,
  refocus?: () => Promise<void>,
  readEvidence?: () => Promise<string>,
): Promise<string> {
  const nudge = async () => {
    await scrollConversation(page);
    // Feishu may rerender or move focus to a new-message pill while polling.
    // Reuse the exact topic-composer focus path that sent the command instead
    // of assuming the activeElement survives until the answer is read.
    await refocus?.();
  };
  const reopenAndRefocus = reopen && refocus ? async () => {
    await reopen();
    // awaitCommandReply reads immediately after reopen; restore ownership first.
    await refocus();
  } : reopen;
  const match = await awaitCommandReply(
    {
      read: () => readEvidence
        ? readEvidence().catch(() => '')
        : rootMessage ? readStatusTopicText(page, rootMessage) : page.locator('body').innerText(),
      nudge,
      reopen: reopenAndRefocus,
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
      const refocus = topicReplyFocus(page, agent);
      const readHistory = await threadHistoryReader('Claude', first);

      const seen = await visibleStatusSessions(page);
      await typeThreadReply(agent, page, '/status');
      const liveSession = await waitForNewStatusSession(page, seen, 60_000, reopen, first, refocus, readHistory);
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
      const placeholder = await waitForNewStatusSession(page, seen, 60_000, reopen, first, refocus, readHistory);
      await expectStatusLine(page, placeholder, ['等待中']);

      // Close the placeholder too so the topic leaves no session behind.
      await typeThreadReply(agent, page, '/close');
    }, 600_000);
  });
}
