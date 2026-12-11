import { boundedCleanup, registerScenarioResource } from './scenario-lifecycle.js';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { Browser, BrowserContext, Page } from 'playwright';
import type { PlaywrightAgent } from '@midscene/web/playwright';
import {
  STORAGE_STATE_PATH,
  checkPrerequisites,
  clickDirectStartIfPresent,
  closeSession,
  createAgent,
  createBrowser,
  createPage,
  expectedReplyMarker,
  navigateToMessenger,
  openChat,
  openThreadForMessage,
  scrollThreadToBottom,
  sendMessage,
  showStreamingOutput,
  testMessage,
  waitForCodexSideResponse,
  waitForReplyLine,
  reopenTopic,
  recordTextEvidence,
  mockLlmEnabled,
  waitForModelTextReply,
  waitForStreamingCard,
} from './helpers.js';
import { publishPageVideo } from './e2e-video.js';
import { MOCK_CODEX_REPLY_PREFIX } from '../helpers/mock-llm-server/marker-extractor.js';

export const FEISHU_PHASE_SCENARIOS = [
  'bot-claude-basic',
  'bot-codex-basic',
  'bot-codex-prompt',
] as const;

export type FeishuPhaseScenario = (typeof FEISHU_PHASE_SCENARIOS)[number];

interface ReportTrace {
  type: 'midscene-execution';
  executionId: string;
}

interface ReportHooks {
  addDumpUpdateListener?(
    listener: (dump: string, execution?: { id?: string }) => void,
  ): () => void;
  flushReport?(): Promise<string | undefined>;
  _prepareForTestRunner?(): void;
  _createReportSource?(scopeId: string): Promise<unknown>;
}

function reportHooks(agent: PlaywrightAgent): ReportHooks {
  return agent as PlaywrightAgent & ReportHooks;
}

export interface FeishuPhaseContext {
  input: { scenario: FeishuPhaseScenario };
  signal: AbortSignal;
  report: { addTrace(trace: ReportTrace): void };
  onTeardown(
    teardown: () => Promise<{ reportPaths?: string[] } | void> | { reportPaths?: string[] } | void,
  ): void;
  scope: 'case' | 'document';
  case?: { runId: string; name: string };
}

const PHASE_META: Record<
  FeishuPhaseScenario,
  { kind: 'reply' | 'codex'; botName: 'Claude' | 'Codex'; fileStem: string }
> = {
  'bot-claude-basic': { kind: 'reply', botName: 'Claude', fileStem: 'bot-claude-basic' },
  'bot-codex-basic': { kind: 'codex', botName: 'Codex', fileStem: 'bot-codex-basic' },
  'bot-codex-prompt': { kind: 'codex', botName: 'Codex', fileStem: 'bot-codex-prompt' },
};

interface LiveSession {
  scenario: FeishuPhaseScenario;
  caseName: string;
  fileStem: string;
  kind: 'reply' | 'codex';
  botName: 'Claude' | 'Codex';
  browser: Browser;
  context: BrowserContext;
  page: Page;
  agent: PlaywrightAgent;
  msg: string;
  marker: string;
  released: boolean;
}

// Keyed by case attempt: lanes run concurrently in this process, and every
// phase of one attempt shares its runId.
const sessions = new Map<string, LiveSession>();

function requireCase(ctx: FeishuPhaseContext): { runId: string; name: string } {
  if (ctx.scope !== 'case' || !ctx.case) {
    throw new Error('Feishu phase nodes must run as case steps');
  }
  return ctx.case;
}

function sessionFor(ctx: FeishuPhaseContext): LiveSession {
  const scenario = ctx.input.scenario;
  const session = sessions.get(requireCase(ctx).runId);
  if (!session || session.scenario !== scenario) {
    throw new Error(`Feishu session ${scenario} is not open`);
  }
  return session;
}

async function withReportTraces(
  ctx: FeishuPhaseContext,
  agent: PlaywrightAgent,
  run: () => Promise<void>,
): Promise<void> {
  const session = sessionFor(ctx);
  registerScenarioResource(() => session.browser.close());
  registerScenarioResource(() => session.context.close());
  registerScenarioResource(() => session.page.close());
  registerScenarioResource(() => session.agent.destroy());
  const remove = reportHooks(agent).addDumpUpdateListener?.((_dump, execution) => {
    const executionId = execution?.id;
    if (!executionId || ctx.signal.aborted) return;
    ctx.report.addTrace({ type: 'midscene-execution', executionId });
  });
  try {
    ctx.signal.throwIfAborted();
    await run();
  } finally {
    remove?.();
  }
}

function registerCleanup(ctx: FeishuPhaseContext, session: LiveSession): void {
  const runId = requireCase(ctx).runId;
  ctx.onTeardown(() => releaseSession(session, runId, ctx.signal));
}

async function releaseSession(
  session: LiveSession,
  runId: string,
  signal?: AbortSignal,
): Promise<{ reportPaths?: string[]; reportSources?: unknown[] } | void> {
  if (session.released) return;
  session.released = true;
  if (sessions.get(runId) === session) sessions.delete(runId);

  const reportPaths: string[] = [];
  const reportSources: unknown[] = [];
  try {
    const flushed = await boundedCleanup('Feishu report flush', async () => reportHooks(session.agent).flushReport?.());
    if (flushed) reportPaths.push(path.resolve(flushed));
  } catch (error) {
    console.error('Feishu agent report flush failed:', error);
  }
  try {
    const source = await boundedCleanup('Feishu report source', async () => reportHooks(session.agent)._createReportSource?.(runId));
    if (source) reportSources.push(source);
  } catch (error) {
    console.error('Feishu agent report source failed:', error);
  }
  try {
    if (!signal?.aborted && !session.page.isClosed?.()) {
      await boundedCleanup('Feishu session close', () => closeSession(session.agent, session.page));
    }
  } catch {
    // The button is a best-effort teardown.
  }
  try {
    await boundedCleanup('Feishu agent destroy', () => session.agent.destroy());
  } catch {
    // The page may already be gone.
  }
  try {
    await boundedCleanup('Feishu context close', () => session.context.close());
  } catch {
    // Closing a failed context still needs to reach the video save below.
  }
  try {
    await boundedCleanup('Feishu video publish', () => publishPageVideo(session.page, session.caseName, session.fileStem));
  } catch (error) {
    console.error('Feishu video publish failed:', error);
  }
  try {
    await boundedCleanup('Feishu browser close', () => session.browser.close());
  } catch {
    // Browser already closed.
  }
  return {
    ...(reportPaths.length ? { reportPaths } : {}),
    ...(reportSources.length ? { reportSources } : {}),
  };
}

export async function openAndSend(ctx: FeishuPhaseContext): Promise<{ summary: string }> {
  const scenario = ctx.input.scenario;
  const meta = PHASE_META[scenario];
  const caseInfo = requireCase(ctx);
  checkPrerequisites();
  if (!existsSync(STORAGE_STATE_PATH)) {
    throw new Error('storageState.json not found. Run: bun run test:e2e-browser:setup');
  }
  const previous = sessions.get(caseInfo.runId);
  if (previous && !previous.released) {
    await releaseSession(previous, caseInfo.runId);
  }

  const browser = await createBrowser();
  const { context, page } = await createPage(browser);
  const agent = createAgent(page);
  reportHooks(agent)._prepareForTestRunner?.();
  const marker = meta.kind === 'codex'
    ? `CODEX_E2E_MARKER_${Date.now()}`
    : '';
  const msg = meta.kind === 'codex'
    ? `${testMessage('codex-marker', { plain: true })} 请在最终回复中原样包含 ${marker}`
    : testMessage(meta.botName.toLowerCase());
  const replyMarker = meta.kind === 'codex' ? marker : expectedReplyMarker(msg);
  const session: LiveSession = {
    scenario,
    caseName: caseInfo.name,
    fileStem: meta.fileStem,
    kind: meta.kind,
    botName: meta.botName,
    browser,
    context,
    page,
    agent,
    msg,
    marker: replyMarker,
    released: false,
  };
  sessions.set(caseInfo.runId, session);
  registerCleanup(ctx, session);

  await withReportTraces(ctx, agent, async () => {
    await navigateToMessenger(page);
    await openChat(page, agent, meta.botName);
    await sendMessage(agent, msg, page);
    if (meta.kind === 'codex') {
      await openThreadForMessage(agent, { timeoutMs: 120_000, msgHint: msg, page });
      await clickDirectStartIfPresent(agent, page, { expectMs: 90_000 });
    }
  });
  return { summary: `Sent ${msg}` };
}

export async function waitForStreamingCardPhase(
  ctx: FeishuPhaseContext,
): Promise<{ summary: string }> {
  const session = sessionFor(ctx);
  registerCleanup(ctx, session);
  if (session.kind !== 'reply') {
    return { summary: 'Streaming-card wait does not apply to Codex' };
  }
  await withReportTraces(ctx, session.agent, async () => {
    await waitForStreamingCard(session.agent, {
      timeoutMs: 90_000,
      msgHint: session.msg,
      page: session.page,
    });
  });
  return { summary: 'Streaming card is visible' };
}

export async function waitForBotResponse(ctx: FeishuPhaseContext): Promise<{ summary: string }> {
  const session = sessionFor(ctx);
  registerCleanup(ctx, session);
  await withReportTraces(ctx, session.agent, async () => {
    await scrollThreadToBottom(session.agent);
    if (session.kind === 'codex') {
      if (mockLlmEnabled()) {
        // The mock model's reply line exists only in Codex's answer. Polling
        // the DOM also clicks a 「直接开启会话」 card that renders below the
        // prompt late: CI saw the session sit at repo selection for minutes
        // after the openAndSend click found no card yet.
        const reply = `${MOCK_CODEX_REPLY_PREFIX}${session.marker}`;
        await waitForReplyLine(session.page, reply, {
          anchor: session.marker,
          timeoutMs: 240_000,
          agent: session.agent,
          reopen: reopenTopic(session.agent, session.page, session.msg),
        });
        await recordTextEvidence(session.agent, session.page, reply, 'Codex reply');
        return;
      }
      await waitForCodexSideResponse(session.agent, {
        marker: session.marker,
        timeoutMs: 180_000,
      });
      return;
    }
    // The ACK bubble is the success gate. Do not hard-wait for 「等待输入」.
    await waitForModelTextReply(session.agent, {
      botName: session.botName,
      marker: session.marker,
      timeoutMs: 180_000,
    });
  });
  return {
    summary: session.kind === 'codex'
      ? `Codex-side response accepted for ${session.marker}`
      : `Reply bubble accepted for ${session.marker}`,
  };
}

export async function showStreamingOutputPhase(
  ctx: FeishuPhaseContext,
): Promise<{ summary: string }> {
  const session = sessionFor(ctx);
  registerCleanup(ctx, session);
  if (session.kind !== 'reply') {
    return { summary: 'Streaming-card output toggle does not apply to Codex' };
  }
  await withReportTraces(ctx, session.agent, async () => {
    await showStreamingOutput(session.agent, session.page, {
      reopen: reopenTopic(session.agent, session.page, session.msg),
    });
  });
  return { summary: 'Streaming card output is visible' };
}

export async function closeFeishuPhase(ctx: FeishuPhaseContext): Promise<{ summary: string }> {
  const session = sessionFor(ctx);
  // Teardown runs after this step and is what returns reportPaths / reportSources.
  // Releasing here would drop those values, so the browser stays open until then.
  registerCleanup(ctx, session);
  await closeSession(session.agent, session.page);
  return { summary: 'Session closed' };
}
