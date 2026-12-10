/**
 * A queued status-card command button, end to end: the daemon's own queue
 * runtime (delivery lock, bot admission, permission check, passthrough write,
 * notice), the daemon's raw passthrough and the real worker-pool IPC handlers.
 * The worker is an EventEmitter that accepts every IPC send and, like
 * worker.ts, reports a raw input's start once the write lands; tests replay the
 * other messages a worker sends (screen frames, prompt_ready, turn terminals,
 * restart receipts). The Feishu SDK is faked; the bot registry and the
 * session store are real.
 */
import './helpers/require-fenced-data-dir.js';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Feishu: replies (the notices) are recorded; every call succeeds.
const lark = { reply: vi.fn(), write: vi.fn(), request: vi.fn() };
vi.mock('@larksuiteoapi/node-sdk', () => ({ Client: class {
  request = (...a: any[]) => lark.request(...a);
  im = { v1: {
    message: {
      reply: (...a: any[]) => lark.reply(...a),
      create: (...a: any[]) => lark.write(...a),
      patch: (...a: any[]) => lark.write(...a),
    },
    messageReaction: { create: (...a: any[]) => lark.write(...a), delete: (...a: any[]) => lark.write(...a) },
    chat: { get: async () => ({ code: 0, data: { chat_mode: 'group' } }) },
  } };
} }));

import { getBot, registerBot } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import {
  __testOnly_activeSessions as daemonSessions,
  __testOnly_cardCommandQueue as queueEdges,
  __testOnly_deliverPassthroughToExistingSession as deliverPassthrough,
  __testOnly_threadDeliveryKey as threadDeliveryKey,
} from '../src/daemon.js';
import {
  __testOnly_resetRestartCoordinator,
  __testOnly_setupWorkerHandlers,
  CLAUDE_ADVISOR_NOTE_RECHECK_MS,
  closeSession,
  getActiveSessionsRegistry,
  initWorkerPool,
  isSessionRestartInFlight,
  liveSessionAtTurnBoundary,
  refreshClaudeAdvisorNote,
  requestSessionRestart,
  setActiveSessionsRegistry,
  sweepStaleLiveCardStatuses,
  withActiveSessionKeyLock,
} from '../src/core/worker-pool.js';
import { hasQueuedCardCommand, queueCardCommand } from '../src/core/card-command-queue.js';
import { __testOnly_setCascadeTiming, cascadeTiming } from '../src/core/cli-idle-wait.js';
import { runDetachedBotTurnMutation } from '../src/core/bot-turn-mutation-gate.js';
import { __testOnly_resetLarkGate } from '../src/im/lark/api-gate.js';
import * as cardBuilder from '../src/im/lark/card-builder.js';
import { streamingCardCommandDigest } from '../src/im/lark/streaming-card-buttons.js';
import { resetClaudeAdvisorReceiptCache } from '../src/services/claude-advisor-note.js';
import * as queuedActivationReconcile from '../src/services/queued-activation-reconcile.js';
import * as sessionStore from '../src/services/session-store.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import type { BotConfig } from '../src/bot-registry.js';
import type { Session } from '../src/types.js';
import { localeForBot, t } from '../src/i18n/index.js';

const APP = 'app-card-command';
const ADVISOR = { label: '🧠 Advisor', command: '/advisor fable' };

const originalDataDir = config.session.dataDir;
const originalRegistry = getActiveSessionsRegistry();
const originalTiming = { ...cascadeTiming };
let dataDir: string;
let stored: Session;
let prepareRawInputTurn: ((ds: DaemonSession, turnId: string) => Promise<void> | void) | undefined;

beforeEach(() => {
  vi.stubEnv('BOTMUX_LARK_QPS', '100000');
  vi.stubEnv('BOTMUX_LARK_GATE_RETRY_BASE_MS', '1');
  __testOnly_resetLarkGate();
  lark.reply.mockReset().mockResolvedValue({ code: 0, data: { message_id: 'om_notice' } });
  lark.write.mockReset().mockResolvedValue({ code: 0, data: { message_id: 'om_sent', reaction_id: 'reaction' } });
  lark.request.mockReset().mockImplementation(async ({ method, url }: { method: string; url: string }) => {
    if (method === 'GET' && url.includes('/im/v1/messages/')) {
      return { code: 0, data: { items: [{ message_id: url.split('/').at(-1), chat_id: 'oc_chat' }] } };
    }
    return { code: 0, data: { chat_mode: 'group' } };
  });
  dataDir = mkdtempSync(join(tmpdir(), 'card-command-delivery-'));
  config.session.dataDir = dataDir;
  sessionStore.init(APP);
  registerBot({
    larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code',
    allowedUsers: ['ou_owner', 'ou_clicker', 'ou_user'], streamingCardCommandButtons: [ADVISOR],
  } as BotConfig);
  stored = sessionStore.createSession('oc_chat', 'om_root', 't', 'group', 'thread');
  prepareRawInputTurn = undefined;
  // A command's start report is awaited for a grace; keep it from lapsing
  // mid-test on a loaded machine. Tests that need it lapsed shrink it.
  __testOnly_setCascadeTiming({ busyGraceMs: 60_000 });
  __testOnly_resetRestartCoordinator();
  // The daemon's own registry, as in production.
  daemonSessions.clear();
  setActiveSessionsRegistry(daemonSessions);
  initWorkerPool({
    sessionReply: vi.fn(async () => 'om_card'),
    getSessionWorkingDir: () => '/tmp',
    getActiveCount: () => 1,
    closeSession: vi.fn(),
    prepareRawInputTurn: (ds, turnId) => prepareRawInputTurn?.(ds, turnId),
    // The same three edges startDaemon forwards to the queue.
    onScreenStatus: (ds, context) => { void queueEdges.screenStatus(ds, context.status); },
    onTurnTerminal: async (ds) => { void queueEdges.turnTerminal(ds); },
    onSessionRetired: ds => queueEdges.sessionRetired(ds),
  } as any);
});
afterEach(() => {
  vi.restoreAllMocks();
  __testOnly_setCascadeTiming(originalTiming);
  __testOnly_resetRestartCoordinator();
  daemonSessions.clear();
  setActiveSessionsRegistry(originalRegistry);
  sessionStore.init(APP, { owner: false });
  config.session.dataDir = originalDataDir;
  rmSync(dataDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  __testOnly_resetLarkGate();
});

/** `manual`: the worker does not report raw starts by itself; the test sends
 *  them where the real order puts them, or never (a write the worker refused
 *  or held back). */
function makeDs(overrides: Record<string, unknown> = {}, { rawStarts = 'auto' }: { rawStarts?: 'auto' | 'manual' } = {}): DaemonSession {
  const worker = Object.assign(new EventEmitter(), {
    killed: false, connected: true, exitCode: null, signalCode: null, pid: 4242,
    stdout: new EventEmitter(), stderr: new EventEmitter(),
  });
  // worker.ts reports a raw input's start from the write callback.
  const send = vi.fn((msg: any) => {
    if (rawStarts === 'auto' && msg?.type === 'raw_input' && msg.turnId) {
      setImmediate(() => worker.emit('message', { type: 'turn_execution_started', turnId: msg.turnId, startedAtMs: Date.now() }));
    }
    return true;
  });
  // Like a process: a signal ends it.
  const kill = vi.fn((signal: string = 'SIGTERM') => {
    if (worker.killed) return false;
    worker.killed = true;
    setImmediate(() => worker.emit('exit', null, signal));
    return true;
  });
  Object.assign(worker, { send, kill });
  const session: Session = {
    ...stored, status: 'active', larkAppId: APP, ownerOpenId: 'ou_owner', workingDir: '/tmp',
    cliId: 'claude-code', cliSessionId: 'native-1',
  };
  sessionStore.updateSession(session);
  const ds = {
    session,
    worker, workerPort: 9999, workerToken: 'token', workerReady: true, cliReady: true,
    larkAppId: APP, chatId: 'oc_chat', chatType: 'group', scope: 'thread', spawnedAt: Date.now(), cliVersion: '1',
    lastMessageAt: Date.now(), hasHistory: true, workingDir: '/tmp', displayMode: 'hidden',
    lastScreenContent: '', lastScreenStatus: 'idle',
    initConfig: { cliId: 'claude-code', backendType: 'pty' },
    ...overrides,
  } as unknown as DaemonSession;
  daemonSessions.set(activeSessionKey(ds), ds);
  __testOnly_setupWorkerHandlers(ds, worker as any);
  return ds;
}

/** What the run_card_command handler stores for a click it cannot type yet. */
function queueClick(ds: DaemonSession, operatorOpenId = 'ou_clicker'): void {
  queueCardCommand(ds, {
    index: 0, digest: streamingCardCommandDigest(ADVISOR), label: ADVISOR.label,
    operatorOpenId, cardMessageId: 'om_card', rootId: 'om_root',
    sessionId: ds.session.sessionId, nativeSessionId: ds.session.cliSessionId,
  });
}

const settle = async () => { for (let i = 0; i < 6; i++) await new Promise(r => setTimeout(r, 5)); };
async function emit(ds: DaemonSession, msg: Record<string, unknown>): Promise<void> {
  (ds.worker as unknown as EventEmitter).emit('message', msg);
  await settle();
}
const frame = (ds: DaemonSession, status: 'idle' | 'working') =>
  emit(ds, { type: 'screen_update', sessionId: ds.session.sessionId, content: '> ', status });
/** worker.ts markPromptReady: prompt_ready, then the idle frame. */
async function cliSettles(ds: DaemonSession): Promise<void> {
  await emit(ds, { type: 'prompt_ready' });
  await frame(ds, 'idle');
}
const terminal = (ds: DaemonSession, turnId: string, status = 'completed', extra: Record<string, unknown> = {}) =>
  emit(ds, { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId, status, ...extra });
/** worker.ts markTurnExecutionStart: the raw write landed. */
const started = (ds: DaemonSession, turnId: string) =>
  emit(ds, { type: 'turn_execution_started', turnId, startedAtMs: Date.now() });

function typed(ds: DaemonSession): Array<{ content: string; turnId: string }> {
  return (ds.worker as any).send.mock.calls.map((call: any[]) => call[0])
    .filter((msg: any) => msg?.type === 'raw_input')
    .map((msg: any) => ({ content: msg.content, turnId: msg.turnId }));
}
/** Plain-text replies posted to the session (the queue's notices), with their
 *  target. Cards (the turn's starting card) are not notices. */
const replies = () => lark.reply.mock.calls
  .map(([req]: any[]) => req)
  .filter(req => req.data.msg_type === 'text')
  .map(req => ({ to: req.path.message_id as string, text: JSON.parse(req.data.content).text as string }));
const notices = () => replies().map(reply => reply.text);
const notice = (reason: string) =>
  t(`card.action.command_button_queue_${reason}`, { label: ADVISOR.label }, localeForBot(APP));

function userTypes(ds: DaemonSession, command: string, messageId: string, extra: Record<string, unknown> = {}): boolean {
  return deliverPassthrough(ds, command.split(' ')[0]!, command, 'om_root', APP, {
    messageId, replyRootId: 'om_root', senderOpenId: 'ou_user', senderIsBot: false, substitute: false, ...extra,
  });
}

describe('queued status-card command, through the daemon runtime and worker IPC', () => {
  it('waits out the running turn, then is typed once with the clicker as the turn owner', async () => {
    const ds = makeDs({ lastScreenStatus: 'working' });
    queueClick(ds);
    await frame(ds, 'working');
    expect(typed(ds)).toEqual([]);

    await cliSettles(ds);
    await frame(ds, 'idle');
    expect(typed(ds)).toHaveLength(1);
    expect(typed(ds)[0]).toMatchObject({ content: '/advisor fable', turnId: expect.stringMatching(/^card-command-/) });
    expect(ds.session.quoteTargetId).toBe('om_card');
    expect(ds.session.lastCallerOpenId).toBe('ou_clicker');
    expect(hasQueuedCardCommand(ds)).toBe(false);
    expect(notices()).toEqual([]);
  });

  it('an idle frame before the turn terminal waits; the terminal edge types the click', async () => {
    const ds = makeDs({ lastScreenStatus: 'working', currentTurnId: 'om_turn' });
    await emit(ds, { type: 'turn_input_committed', sessionId: ds.session.sessionId, turnId: 'om_turn', dispatchAttempt: 1 });
    queueClick(ds);
    await cliSettles(ds);
    expect(typed(ds)).toEqual([]);

    await emit(ds, { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_turn', dispatchAttempt: 1, status: 'completed' });
    expect(typed(ds).map(input => input.content)).toEqual(['/advisor fable']);
  });

  it('a command typed just before the drain holds the click until the CLI is back at its prompt', async () => {
    const ds = makeDs();
    queueClick(ds);
    expect(userTypes(ds, '/compact', 'om_user_compact')).toBe(true);
    // The previous idle frame, or a repaint before the CLI took the command.
    await frame(ds, 'idle');
    expect(typed(ds).map(input => input.turnId)).toEqual(['om_user_compact']);
    expect(ds.session.quoteTargetId).toBe('om_user_compact');
    expect(liveSessionAtTurnBoundary(ds)).toBe(false);

    await frame(ds, 'working');
    await cliSettles(ds);
    expect(typed(ds).map(input => input.content)).toEqual(['/compact', '/advisor fable']);
    expect(ds.session.quoteTargetId).toBe('om_card');
  });

  it('a second click waits for the first command to settle (double click types twice, in turn)', async () => {
    const ds = makeDs();
    queueClick(ds);
    await frame(ds, 'idle');
    expect(typed(ds)).toHaveLength(1);

    queueClick(ds);
    await frame(ds, 'idle');
    expect(typed(ds)).toHaveLength(1);
    await cliSettles(ds);
    const inputs = typed(ds);
    expect(inputs.map(input => input.content)).toEqual(['/advisor fable', '/advisor fable']);
    expect(inputs[0]!.turnId).not.toBe(inputs[1]!.turnId);
  });

  it('a write the worker refused is settled by its own failed terminal, with no new prompt', async () => {
    const ds = makeDs({}, { rawStarts: 'manual' });
    queueClick(ds);
    expect(userTypes(ds, '/compact', 'om_maintenance', { turnId: 'maintenance-1', requireSafeComposer: true })).toBe(true);
    await frame(ds, 'idle');
    expect(typed(ds)).toHaveLength(1);

    await terminal(ds, 'maintenance-1', 'failed');
    expect(typed(ds).map(input => input.content)).toEqual(['/compact', '/advisor fable']);
  });

  it('a prompt the worker sent before it took a command does not settle that command', async () => {
    const ds = makeDs({}, { rawStarts: 'manual' });
    expect(userTypes(ds, '/model opus', 'om_model')).toBe(true);
    await started(ds, 'om_model');
    queueClick(ds);
    // worker.ts settles a local command with its terminal, then the prompt and
    // the idle frame. The click is typed on the terminal edge, so that prompt
    // was sent before the worker took the click.
    await terminal(ds, 'om_model', 'completed', { outputDisposition: 'nothing_to_send' });
    const click = typed(ds)[1];
    expect(click?.content).toBe('/advisor fable');
    await cliSettles(ds);
    expect(liveSessionAtTurnBoundary(ds)).toBe(false);
    queueClick(ds);
    await frame(ds, 'idle');
    expect(typed(ds)).toHaveLength(2);

    // Only a prompt after the worker wrote the click's command counts.
    await started(ds, click!.turnId);
    await frame(ds, 'idle');
    expect(typed(ds)).toHaveLength(2);
    await cliSettles(ds);
    expect(typed(ds).map(input => input.content)).toEqual(['/model opus', '/advisor fable', '/advisor fable']);
  });

  it('a command typed while the previous turn was ending holds the click until it has run', async () => {
    const ds = makeDs({ lastScreenStatus: 'working', currentTurnId: 'om_t1' }, { rawStarts: 'manual' });
    await emit(ds, { type: 'turn_input_committed', sessionId: ds.session.sessionId, turnId: 'om_t1', dispatchAttempt: 1 });
    queueClick(ds);
    // The worker has already sent the turn's prompt, idle frame and terminal
    // when the daemon types the user's command; it writes the command after.
    expect(userTypes(ds, '/compact', 'om_user_compact')).toBe(true);
    await cliSettles(ds);
    await emit(ds, { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_t1', dispatchAttempt: 1, status: 'completed' });
    await started(ds, 'om_user_compact');
    await frame(ds, 'idle');
    expect(typed(ds).map(input => input.content)).toEqual(['/compact']);

    await frame(ds, 'working');
    await cliSettles(ds);
    expect(typed(ds).map(input => input.content)).toEqual(['/compact', '/advisor fable']);
    expect(ds.session.quoteTargetId).toBe('om_card');
  });

  it('a command the worker never reports writing: once the grace has passed, a prompt after the send counts', async () => {
    // Held back or refused before writing, with no terminal: no start report.
    const ds = makeDs({}, { rawStarts: 'manual' });
    queueClick(ds);
    expect(userTypes(ds, '/compact', 'om_user_compact')).toBe(true);
    // A prompt and idle frame inside the grace may be the previous turn's.
    await cliSettles(ds);
    expect(typed(ds)).toHaveLength(1);
    // The grace lapses; the next idle frame types the click.
    __testOnly_setCascadeTiming({ busyGraceMs: 0 });
    await frame(ds, 'idle');
    expect(typed(ds).map(input => input.content)).toEqual(['/compact', '/advisor fable']);
  });

  it('a start reported again after the command has run does not hold the click', async () => {
    const ds = makeDs({}, { rawStarts: 'manual' });
    queueClick(ds);
    expect(userTypes(ds, '/compact', 'om_user_compact')).toBe(true);
    await started(ds, 'om_user_compact');
    await emit(ds, { type: 'prompt_ready' });
    // A duplicate start report for the same write must not move the fence
    // past the command's own prompt, which has already come.
    await started(ds, 'om_user_compact');
    await frame(ds, 'idle');
    expect(typed(ds).map(input => input.content)).toEqual(['/compact', '/advisor fable']);
  });

  it('a held command whose write failed, reported under its bundled message, does not hold the click', async () => {
    const ds = makeDs({
      cliReady: false, lastScreenStatus: 'starting', pendingRawInput: '/model opus', pendingRawTurnId: 'om_first',
      pendingFollowUpInput: { cliInput: 'hello', userPrompt: 'hello', turnId: 'om_follow' },
    }, { rawStarts: 'manual' });
    queueClick(ds);
    await cliSettles(ds);
    expect(typed(ds).map(input => input.turnId)).toEqual(['om_first']);
    // worker.ts: a failed write's terminal names the bundled message's turn.
    await terminal(ds, 'om_follow', 'ambiguous', { errorCode: 'raw_input_write_failed' });
    expect(typed(ds).map(input => input.content)).toEqual(['/model opus', '/advisor fable']);
  });

  it('a held command that fails to prepare does not hold the click', async () => {
    prepareRawInputTurn = () => { throw new Error('turn identity could not be prepared'); };
    const ds = makeDs({ cliReady: false, lastScreenStatus: 'starting', pendingRawInput: '/model opus', pendingRawTurnId: 'om_first' });
    queueClick(ds);
    await emit(ds, { type: 'prompt_ready' });
    await frame(ds, 'idle');
    expect(typed(ds).map(input => input.content)).toEqual(['/advisor fable']);
  });

  it('a raw command held for the first prompt is sent before the click, which waits for it to settle', async () => {
    let release!: () => void;
    prepareRawInputTurn = () => new Promise<void>(resolve => { release = resolve; });
    const ds = makeDs({ cliReady: false, lastScreenStatus: 'starting', pendingRawInput: '/model opus', pendingRawTurnId: 'om_first' });
    queueClick(ds);
    // markPromptReady: the idle frame lands while the held command is still
    // being prepared for sending.
    (ds.worker as unknown as EventEmitter).emit('message', { type: 'prompt_ready' });
    await frame(ds, 'idle');
    expect(typed(ds)).toEqual([]);
    // The CLI reports its prompt again before the held command goes out.
    await cliSettles(ds);
    expect(typed(ds)).toEqual([]);

    release();
    await settle();
    await frame(ds, 'idle');
    expect(typed(ds).map(input => input.turnId)).toEqual(['om_first']);

    await cliSettles(ds);
    expect(typed(ds).map(input => input.content)).toEqual(['/model opus', '/advisor fable']);
  });

  it('a held command the CLI already received before a restart does not hold the click', async () => {
    // The session journal says the CLI took this command before the restart.
    vi.spyOn(queuedActivationReconcile, 'decidePendingRawInputAction').mockReturnValue('skip_already_submitted');
    const ds = makeDs({ cliReady: false, lastScreenStatus: 'starting', pendingRawInput: '/model opus', pendingRawTurnId: 'om_first' });
    queueClick(ds);
    await cliSettles(ds);
    expect(typed(ds).map(input => input.content)).toEqual(['/advisor fable']);
  });

  it('waits for a bot-wide change in progress before typing', async () => {
    const ds = makeDs();
    let finish!: () => void;
    const change = runDetachedBotTurnMutation(APP, () => new Promise<void>(resolve => { finish = resolve; }));
    await settle();
    queueClick(ds);
    await frame(ds, 'idle');
    expect(typed(ds)).toEqual([]);
    finish();
    await change;
    await settle();
    expect(typed(ds)).toHaveLength(1);
  });

  it('waits behind a message the daemon is still delivering on the same thread', async () => {
    const ds = makeDs();
    let delivered!: () => void;
    const delivery = withActiveSessionKeyLock(daemonSessions, threadDeliveryKey(APP, 'thread', 'om_root'),
      () => new Promise<void>(resolve => { delivered = resolve; }));
    queueClick(ds);
    await frame(ds, 'idle');
    expect(typed(ds)).toEqual([]);
    delivered();
    await delivery;
    await settle();
    expect(typed(ds)).toHaveLength(1);
  });

  it('a session object the daemon has replaced forgets the click silently', async () => {
    const stale = makeDs();
    queueClick(stale);
    makeDs(); // same session, now routed to a new object
    await queueEdges.screenStatus(stale, 'idle');
    expect(hasQueuedCardCommand(stale)).toBe(false);
    expect(typed(stale)).toEqual([]);
    expect(notices()).toEqual([]);
  });

  it('waits while a passthrough cascade is between items', async () => {
    const ds = makeDs({ cascadeInFlight: true });
    queueClick(ds);
    await frame(ds, 'idle');
    expect(typed(ds)).toEqual([]);
    ds.cascadeInFlight = false;
    await frame(ds, 'idle');
    expect(typed(ds)).toHaveLength(1);
  });

  it('an in-place restart keeps the click for the same conversation and types it once the CLI is back', async () => {
    const ds = makeDs({ lastScreenStatus: 'working' });
    queueClick(ds);
    const restart = requestSessionRestart(ds, { source: 'card', notify: vi.fn() });
    expect(restart && !restart.joined).toBeTruthy();
    // worker.ts after a respawn: prompt_ready, idle frame, restart receipt, idle frame.
    await cliSettles(ds);
    expect(isSessionRestartInFlight(ds)).toBe(true);
    expect(typed(ds)).toEqual([]);

    await emit(ds, { type: 'restart_result', attemptId: restart!.attemptId, status: 'succeeded', category: 'prompt_ready' });
    await frame(ds, 'idle');
    expect(ds.session.cliSessionId).toBe('native-1');
    expect(typed(ds).map(input => input.content)).toEqual(['/advisor fable']);
    expect(notices()).toEqual([]);
  });

  it.each([
    ['session_changed', (ds: DaemonSession) => { ds.session.cliSessionId = 'native-2'; }],
    ['forbidden', () => {
      const bot = getBot(APP);
      bot.config.allowedUsers = ['ou_owner', 'ou_user'];
      bot.resolvedAllowedUsers = ['ou_owner', 'ou_user'];
    }],
    ['config_changed', () => {
      getBot(APP).config.streamingCardCommandButtons = [{ label: ADVISOR.label, command: '/advisor opus' }];
    }],
  ])('drops with the %s notice on the session instead of typing', async (reason, change) => {
    const ds = makeDs({ lastScreenStatus: 'working' });
    queueClick(ds);
    change(ds);
    await cliSettles(ds);
    expect(typed(ds)).toEqual([]);
    expect(hasQueuedCardCommand(ds)).toBe(false);
    expect(replies()).toEqual([{ to: 'om_root', text: notice(reason) }]);
  });

  it('closing the session forgets the click without a notice', async () => {
    const ds = makeDs({ lastScreenStatus: 'working' });
    const worker = ds.worker as any;
    queueClick(ds);
    await closeSession(ds.session.sessionId);
    await settle();
    expect(hasQueuedCardCommand(ds)).toBe(false);
    expect(worker.send.mock.calls.filter((call: any[]) => call[0]?.type === 'raw_input')).toEqual([]);
    expect(notices()).toEqual([]);
  });
});

describe('Advisor note on the live card (bots.json claudeAdvisorButton)', () => {
  const ON = { claudeAdvisorButton: true, claudeAdvisorButtonModel: 'fable' } as const;
  // The switch no longer adds a button (the Advisor picker replaced it); a
  // bot can still configure one that types /advisor, and the note follows it.
  const advisorButton = { label: '🧠 Advisor', command: '/advisor fable' };
  const noteText = () => t('card.advisor.on', { name: 'Fable 5.2' }, localeForBot(APP));

  function advisorBot(extra: Partial<BotConfig> = {}): void {
    registerBot({
      larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code',
      allowedUsers: ['ou_owner', 'ou_clicker', 'ou_user'], ...ON, streamingCardCommandButtons: [advisorButton], ...extra,
    } as BotConfig);
  }
  /** Live card + a config-profile transcript where the resolver looks. */
  function liveCard(): { ds: DaemonSession; ran: (output: string) => void } {
    const ds = makeDs({ streamCardId: 'om_card', streamCardNonce: 'nonce' });
    const profile = join(dataDir, 'claude-profile');
    ds.session.cliConfigDir = profile;
    sessionStore.updateSession(ds.session);
    const project = join(profile, 'projects', realpathSync(ds.workingDir!).replace(/[^A-Za-z0-9-]/g, '-'));
    mkdirSync(project, { recursive: true });
    const file = join(project, `${ds.session.cliSessionId}.jsonl`);
    let seq = 0;
    const lines: string[] = [];
    const line = (content: string) => JSON.stringify({
      type: 'user', isSidechain: false, sessionId: ds.session.cliSessionId, uuid: `u${++seq}`,
      timestamp: new Date().toISOString(), message: { role: 'user', content },
    });
    const ran = (output: string) => {
      lines.push(line('<command-name>/advisor</command-name>\n            <command-message>advisor</command-message>\n            <command-args>fable</command-args>'));
      lines.push(line(`<local-command-stdout>${output}</local-command-stdout>`));
      writeFileSync(file, lines.map(l => `${l}\n`).join(''));
    };
    writeFileSync(file, '');
    return { ds, ran };
  }
  /** Card PATCHes to the live card that carry the note. */
  const painted = (cardId = 'om_card') => lark.write.mock.calls
    .map(([req]: any[]) => req)
    .filter(req => req?.path?.message_id === cardId && String(req?.data?.content ?? '').includes(noteText()));

  beforeEach(() => resetClaudeAdvisorReceiptCache());

  it('after /advisor runs, the CLI-ready edge repaints the card with the result; nothing newer, no repaint', async () => {
    advisorBot();
    const { ds, ran } = liveCard();
    try {
      ran('Advisor set to Fable 5.2');
      await emit(ds, { type: 'prompt_ready' });
      await vi.waitFor(() => expect(painted()).toHaveLength(1), { timeout: 5_000, interval: 20 });

      const patches = lark.write.mock.calls.length;
      ds.cliReady = false;
      await emit(ds, { type: 'prompt_ready' });
      expect(lark.write.mock.calls.length).toBe(patches);
    } finally {
      ds.session.status = 'closed';
    }
  });

  it('a note PATCH that fails is sent again by the recheck a moment later', async () => {
    advisorBot();
    const { ds, ran } = liveCard();
    let failed = 0;
    lark.write.mockImplementation(async (req: any) => {
      if (failed === 0 && String(req?.data?.content ?? '').includes(noteText())) {
        failed++;
        throw new Error('socket hang up');
      }
      return { code: 0, data: { message_id: 'om_sent' } };
    });
    try {
      ran('Advisor set to Fable 5.2');
      await emit(ds, { type: 'prompt_ready' });
      await vi.waitFor(() => expect(painted()).toHaveLength(2), { timeout: 5_000, interval: 20 });
      expect(failed).toBe(1);
    } finally {
      ds.session.status = 'closed';
    }
  });

  it('after /clear starts a new conversation, the ready edge takes the line off the card', async () => {
    advisorBot();
    const { ds, ran } = liveCard();
    try {
      ran('Advisor set to Fable 5.2');
      await emit(ds, { type: 'prompt_ready' });
      await vi.waitFor(() => expect(painted()).toHaveLength(1), { timeout: 5_000, interval: 20 });
      const before = lark.write.mock.calls.length;
      await emit(ds, { type: 'cli_session_id', cliSessionId: 'native-2' });
      ds.cliReady = false;
      await emit(ds, { type: 'prompt_ready' });
      const cardWrites = () => lark.write.mock.calls.slice(before).map(([req]: any[]) => req)
        .filter(req => req?.path?.message_id === 'om_card' && req?.data?.content);
      await vi.waitFor(() => expect(cardWrites().length).toBeGreaterThan(0), { timeout: 5_000, interval: 20 });
      expect(String(cardWrites().at(-1).data.content)).not.toContain(noteText());
    } finally {
      ds.session.status = 'closed';
    }
  });

  it('a note repaint that throws on the ready edge does not hold up input waiting for the prompt', async () => {
    advisorBot();
    const { ds, ran } = liveCard();
    const build = cardBuilder.buildStreamingCard;
    let thrown = 0;
    vi.spyOn(cardBuilder, 'buildStreamingCard').mockImplementation((...args: Parameters<typeof build>) => {
      if (thrown === 0 && args.some(arg => typeof arg === 'object' && arg !== null && 'advisorNote' in arg)) {
        thrown++;
        throw new Error('card build failed');
      }
      return build(...args);
    });
    try {
      ran('Advisor set to Fable 5.2');
      Object.assign(ds, { cliReady: false, pendingRawInput: '/model opus', pendingRawTurnId: 'om_first' });
      await emit(ds, { type: 'prompt_ready' });
      expect(thrown).toBe(1);
      expect(typed(ds).map(input => input.turnId)).toEqual(['om_first']);
    } finally {
      ds.session.status = 'closed';
    }
  });

  it('a note repaint that throws on a later check is caught there, and the next check paints the line', async () => {
    advisorBot();
    const { ds, ran } = liveCard();
    const build = cardBuilder.buildStreamingCard;
    let thrown = 0;
    vi.spyOn(cardBuilder, 'buildStreamingCard').mockImplementation((...args: Parameters<typeof build>) => {
      if (thrown === 0 && args.some(arg => typeof arg === 'object' && arg !== null && 'advisorNote' in arg)) {
        thrown++;
        throw new Error('card build failed');
      }
      return build(...args);
    });
    try {
      await emit(ds, { type: 'prompt_ready' });
      // The result lands after the ready edge, so the first repaint is a later
      // check's, run from a timer: a throw there escaping would be an uncaught
      // exception in the daemon.
      ran('Advisor set to Fable 5.2');
      await vi.waitFor(() => expect(painted()).toHaveLength(1), { timeout: 5_000, interval: 20 });
      expect(thrown).toBe(1);
    } finally {
      ds.session.status = 'closed';
    }
  });

  it('a note repaint after the card was settled to idle leaves the stale-card sweep able to settle it again', async () => {
    advisorBot();
    const { ds, ran } = liveCard();
    Object.assign(ds, { lastScreenStatus: 'working', currentTurnId: 'turn-1' });
    try {
      await frame(ds, 'working');
      // The turn completes but the prompt never comes back (no ready edge, no
      // idle frame); long after, the sweep settles the card to 「等待输入」.
      await terminal(ds, 'turn-1');
      ds.lastTurnTerminalAt = Date.now() - 60 * 60_000;
      expect(sweepStaleLiveCardStatuses(APP)).toBe(1);
      await settle();
      // A result lands; its repaint shows the session's last screen status again.
      ran('Advisor set to Fable 5.2');
      refreshClaudeAdvisorNote(ds);
      await vi.waitFor(() => expect(painted()).toHaveLength(1), { timeout: 5_000, interval: 20 });
      // ...so the sweep must still be able to settle it.
      expect(sweepStaleLiveCardStatuses(APP)).toBe(1);
    } finally {
      ds.session.status = 'closed';
    }
  });

  it('with the switch off the ready edge leaves the card alone and arms no later check', async () => {
    advisorBot({ claudeAdvisorButton: false });
    const { ds, ran } = liveCard();
    try {
      ran('Advisor set to Fable 5.2');
      await emit(ds, { type: 'prompt_ready' });
      expect(painted()).toEqual([]);
      // Turned on in place (as /botconfig does) after the edge: nothing was
      // armed while it was off, so nothing paints until the next edge.
      getBot(APP).config.claudeAdvisorButton = true;
      await new Promise(resolve => setTimeout(resolve, CLAUDE_ADVISOR_NOTE_RECHECK_MS[0] + 500));
      expect(painted()).toEqual([]);
    } finally {
      ds.session.status = 'closed';
    }
  });

  it('an /advisor sent from the chat whose result lands after the ready edge still reaches the card', async () => {
    advisorBot();
    const { ds, ran } = liveCard();
    try {
      await emit(ds, { type: 'prompt_ready' });
      expect(painted()).toEqual([]);
      ran('Advisor set to Fable 5.2');
      await vi.waitFor(() => expect(painted()).toHaveLength(1), { timeout: 5_000, interval: 20 });
    } finally {
      ds.session.status = 'closed';
    }
  });

  it('a configured /advisor button click whose result lands after the ready edge still reaches the card', async () => {
    advisorBot();
    const { ds, ran } = liveCard();
    try {
      queueCardCommand(ds, {
        index: 0, digest: streamingCardCommandDigest(advisorButton), label: advisorButton.label,
        operatorOpenId: 'ou_clicker', cardMessageId: 'om_card', rootId: 'om_root',
        sessionId: ds.session.sessionId, nativeSessionId: ds.session.cliSessionId,
      });
      await cliSettles(ds);
      expect(typed(ds).map(input => input.content)).toEqual(['/advisor fable']);
      await emit(ds, { type: 'prompt_ready' });
      expect(painted(ds.streamCardId)).toEqual([]);

      ran('Advisor set to Fable 5.2');
      // The command's turn posted a fresh live card; the note lands on it.
      await vi.waitFor(() => expect(painted(ds.streamCardId)).toHaveLength(1), { timeout: 5_000, interval: 20 });
    } finally {
      ds.session.status = 'closed';
    }
  });
});
