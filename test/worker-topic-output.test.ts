import { durableLarkOutboxMessage, deliverDurableLarkOutbox } from '../src/services/durable-lark-outbox.js';
import { sendMessage, replyMessage } from '../src/im/lark/client.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FrozenSessionReplyTarget } from '../src/types.js';

const mocks = vi.hoisted(() => ({ request: vi.fn(), create: vi.fn(), reply: vi.fn(), patch: vi.fn(), upload: vi.fn() }));
vi.mock('@larksuiteoapi/node-sdk', () => ({ Client: class {
  request = mocks.request;
  im = { v1: {
    message: { create: mocks.create, reply: mocks.reply, patch: mocks.patch }, file: { create: mocks.upload },
    chat: { get: async () => ({ code: 0, data: { chat_mode: 'group' } }) },
  } };
} }));
import {
  initWorkerPool, setActiveSessionsRegistry, getActiveSessionsRegistry,
  __testOnly_deliverFinalOutput as deliverFinalOutput,
  __testOnly_setupWorkerHandlers,
  recordTurnExplicitMention, setDurableBridgeFinalOutputHandler,
} from '../src/core/worker-pool.js';
import { settleTurnReplyCards, sweepInterruptedReplyCards, updateTurnReplyCard } from '../src/core/turn-reply-card.js';
import { registerBot } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import { __testOnly_activeSessions as activeSessions, __testOnly_sessionReply as sessionReply, useOrdinaryOutputDelivery } from '../src/daemon.js';
import { __testOnly_resetLarkGate } from '../src/im/lark/api-gate.js';
import { createTurnResultRuntime, getTurnResultRuntime, setTurnResultRuntime } from '../src/core/turn-result-runtime.js';
import { TurnResultStore } from '../src/services/turn-result-store.js';
import { PersistentTurnResultStore } from '../src/services/persistent-turn-result-store.js';
import { sessionContractStore } from '../src/services/session-contract-store.js';
import { SessionController } from '../src/core/session-controller.js';
import { observeTurnResultTerminal, observeTurnResultDelivery, scheduledTurnResultBinding } from '../src/core/turn-result-session.js';
import { TopicSendError } from '../src/cli/topic-send-guard.js';
import { TurnReplyCardStore } from '../src/services/turn-reply-card.js';
import { TurnSendLedger } from '../src/services/turn-send-ledger.js';
import * as sessionStore from '../src/services/session-store.js';
import { getSkillFeedbackStore } from '../src/services/skill-feedback-store.js';
import { PluginResultArtifactStore } from '../src/core/plugins/mcp/result-artifact-store.js';
import { ProtectedResultStore } from '../src/services/protected-result-store.js';
import { parseTrustedResultDelivery } from '../src/core/plugins/mcp/trusted-result-delivery.js';
import { RecoveryOutcomeStore, recoveryStage } from '../src/services/recovery-outcomes.js';
import { beginReplyTargetTurn } from '../src/core/reply-target.js';
import { __testOnly_setRecoveryOutcomeStore } from '../src/core/recovery-outcome.js';

const APP = 'cli_worker_topic_output';
const oldDataDir = config.session.dataDir;
const originalRegistry = getActiveSessionsRegistry();
let home: string;
let ds: DaemonSession;
let unavailable: boolean;

beforeEach(() => {
  vi.clearAllMocks(); __testOnly_resetLarkGate();
  vi.stubEnv('BOTMUX_LARK_QPS', '100000');
  vi.stubEnv('BOTMUX_LARK_GATE_RETRY_BASE_MS', '1');
  home = mkdtempSync(join(tmpdir(), 'worker-topic-output-'));
  const data = join(home, 'data'); mkdirSync(data, { mode: 0o700 });
  config.session.dataDir = data;
  unavailable = false;
  activeSessions.clear(); setActiveSessionsRegistry(activeSessions);
  registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code',
    topicUnavailablePolicy: 'stop', replyCardMode: 'legacy' });
  ds = { larkAppId: APP, chatId: 'oc_source', scope: 'chat', chatType: 'group',
    workerGeneration: 1,
    currentReplyTarget: { turnId: 'turn-new', rootMessageId: 'om_new' },
    session: { sessionId: 'sid_worker_output', larkAppId: APP, chatId: 'oc_source', scope: 'chat',
      rootMessageId: 'om_source', cliId: 'claude-code', status: 'active', title: 'source', workingDir: data, workerGeneration: 1,
      turnReplyContexts: { om_turn_old: { target: { mode: 'thread', rootMessageId: 'om_source' }, sourceMessageId: 'om_turn_old' } } },
  } as unknown as DaemonSession;
  activeSessions.set(activeSessionKey(ds), ds);
  initWorkerPool({ sessionReply, getSessionWorkingDir: () => data, getActiveCount: () => 1, closeSession: vi.fn() });
  mocks.request.mockReset().mockImplementation(async ({ method, url }) => {
    if (method === 'GET' && url.includes('/im/v1/chats/')) return { code: 0, data: { chat_mode: 'group' } };
    if (method !== 'GET' || !url.includes('/im/v1/messages/')) throw new Error('Unexpected provider request');
    const id = url.split('/').at(-1);
    return { code: 0, data: { items: [{ message_id: id, chat_id: 'oc_source',
      ...(id === 'om_sent' ? { root_id: 'om_source' } : {}), deleted: id === 'om_source' && unavailable }] } };
  });
  mocks.create.mockReset().mockResolvedValue({ code: 0, data: { message_id: 'om_sent' } });
  mocks.reply.mockReset().mockResolvedValue({ code: 0, data: { message_id: 'om_sent' } });
  mocks.patch.mockReset().mockResolvedValue({ code: 0 });
});
afterEach(() => {
  setTurnResultRuntime(undefined);
  __testOnly_setRecoveryOutcomeStore();
  activeSessions.clear(); setActiveSessionsRegistry(originalRegistry);
  config.session.dataDir = oldDataDir;
  rmSync(home, { recursive: true, force: true });
  vi.unstubAllEnvs(); __testOnly_resetLarkGate();
});

function final(target?: FrozenSessionReplyTarget, owns: () => boolean = () => true, content = 'answer'): Promise<{ owned: boolean; messageId?: string }> {
  return new Promise(resolve => deliverFinalOutput(ds, {
    type: 'final_output', turnId: 'om_turn_old', content, lastUuid: 'output-1',
  }, 'fixture', 0, (owned, messageId) => resolve({ owned, messageId }), owns, target));
}

async function waitFor(check: () => boolean): Promise<void> {
  for (let index = 0; index < 100; index += 1) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('timed out waiting for worker result delivery');
}

describe('worker final-output topic transport', () => {
  it.each(['pending', 'unknown'] as const)('does not auto-receipt an explicitly mentioned silent turn after %s protected delivery', async status => {
    vi.useFakeTimers();
    try {
      const store = new ProtectedResultStore(config.session.dataDir);
      const context = { appId: APP, pluginId: 'reference-reporter', sessionId: ds.session.sessionId,
        turnId: 'om_turn_old', ownerUnionId: 'on_owner', chatId: ds.chatId };
      store.begin(context, 'silent_uncertain_fixture', 'a'.repeat(64)); store.update(context, 'silent_uncertain_fixture', { status });
      const worker = Object.assign(new EventEmitter(), { pid: process.pid, connected: true,
        send: vi.fn(), stdout: new EventEmitter(), stderr: new EventEmitter(), killed: false, kill: () => true });
      ds.worker = worker as never; recordTurnExplicitMention(ds, 'om_turn_old', true);
      __testOnly_setupWorkerHandlers(ds, ds.worker!, undefined, 1);
      worker.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_turn_old',
        status: 'completed', outputDisposition: 'nothing_to_send' });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(mocks.reply).not.toHaveBeenCalled(); expect(mocks.create).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });
  it.each(['pending', 'unknown'] as const)('withholds a queued automatic final when protected delivery becomes %s before drain', async status => {
    vi.useFakeTimers();
    try {
      const pending = final(undefined, () => true, 'SYNTHETIC_DUPLICATE_AFTER_ACK_LOSS');
      const store = new ProtectedResultStore(config.session.dataDir);
      const context = { appId: APP, pluginId: 'reference-reporter', sessionId: ds.session.sessionId,
        turnId: 'om_original_uncertain', ownerUnionId: 'on_owner', chatId: ds.chatId };
      store.begin(context, 'uncertain_queue_fixture', 'a'.repeat(64));
      store.update(context, 'uncertain_queue_fixture', { status });
      // The retry gets the same opaque host ID in a later turn while the
      // automatic final is already queued. Its fence must move atomically.
      expect(store.begin({ ...context, turnId: 'om_turn_old' }, 'uncertain_queue_fixture', 'a'.repeat(64)).created).toBe(false);
      await vi.advanceTimersByTimeAsync(0);
      expect(await pending).toEqual({ owned: false, messageId: undefined });
      expect(mocks.reply).not.toHaveBeenCalled(); expect(mocks.create).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(mocks.reply).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it.each(['final', 'auxiliary', 'other-app', 'other-session', 'other-turn', 'aborted', 'delivered'] as const)('scopes uncertain final lookup across restart (%s)', mode => {
    const store = new ProtectedResultStore(config.session.dataDir);
    const context = { appId: mode === 'other-app' ? 'cli_another' : APP, pluginId: 'reference-reporter',
      sessionId: mode === 'other-session' ? 'session_another' : ds.session.sessionId,
      turnId: mode === 'other-turn' ? 'om_another' : 'om_turn_old', ownerUnionId: 'on_owner', chatId: ds.chatId,
      ...(mode === 'auxiliary' ? { responseKind: 'auxiliary' as const } : {}) };
    store.begin(context, 'scope_uncertain_fixture', 'a'.repeat(64));
    if (mode === 'delivered') store.update(context, 'scope_uncertain_fixture', { message: { messageId: 'om_completed', kind: 'primary' } });
    store.update(context, 'scope_uncertain_fixture', { status: mode === 'aborted' || mode === 'delivered' ? mode : 'unknown' });
    expect(new ProtectedResultStore(config.session.dataDir).hasUncertainFinal(APP, ds.session.sessionId, 'om_turn_old')).toBe(mode === 'final');
  });

  it.each(['pending', 'unknown'] as const)(
    'withholds the completed terminal receipt route when a protected final is uncertain (%s)',
    async status => {
      vi.useFakeTimers();
      try {
        const store = new ProtectedResultStore(config.session.dataDir);
        const context = { appId: APP, pluginId: 'reference-reporter', sessionId: ds.session.sessionId,
          turnId: 'om_turn_old', ownerUnionId: 'on_owner', chatId: ds.chatId };
        store.begin(context, 'terminal_route_uncertain_fixture', 'a'.repeat(64));
        store.update(context, 'terminal_route_uncertain_fixture', { status });
        const worker = Object.assign(new EventEmitter(), { pid: process.pid, connected: true,
          send: vi.fn(), stdout: new EventEmitter(), stderr: new EventEmitter(), killed: false, kill: () => true });
        ds.worker = worker as never;
        __testOnly_setupWorkerHandlers(ds, ds.worker!, undefined, 1);
        worker.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId,
          turnId: 'om_turn_old', status: 'completed' });
        await vi.advanceTimersByTimeAsync(60_000);
        expect(mocks.reply).not.toHaveBeenCalled();
        expect(mocks.patch).not.toHaveBeenCalled();
        expect(mocks.create).not.toHaveBeenCalled();
      } finally { vi.useRealTimers(); }
    },
  );

  it('posts the completed terminal receipt strip on the same route when protection is settled', async () => {
    vi.useFakeTimers();
    try {
      const worker = Object.assign(new EventEmitter(), { pid: process.pid, connected: true,
        send: vi.fn(), stdout: new EventEmitter(), stderr: new EventEmitter(), killed: false, kill: () => true });
      ds.worker = worker as never;
      __testOnly_setupWorkerHandlers(ds, ds.worker!, undefined, 1);
      worker.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId,
        turnId: 'om_turn_old', status: 'completed' });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(mocks.reply).toHaveBeenCalled();
      const request = mocks.reply.mock.calls.at(-1)?.[0] as { data?: { msg_type?: string } } | undefined;
      expect(request?.data?.msg_type).toBe('interactive');
      expect(mocks.create).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it.each(['send', 'reply'] as const)('durable automatic %s reuses a protected receipt at provider boundary', async method => {
    const store = new ProtectedResultStore(config.session.dataDir);
    const context = { appId: APP, pluginId: 'reference-reporter', sessionId: ds.session.sessionId,
      turnId: 'om_turn_old', ownerUnionId: 'on_owner', chatId: ds.chatId };
    store.begin(context, 'durable_fixture', 'a'.repeat(64));
    const complete = () => {
      store.update(context, 'durable_fixture', { message: { messageId: 'om_completed_durable', kind: 'primary' } });
      store.update(context, 'durable_fixture', { status: 'delivered' });
    };
    const hookContext = { sessionId: ds.session.sessionId, turnId: 'om_turn_old', protectedFinal: true };
    // Completion happens inside the last awaited authority hook, after the
    // durable job was formed but before the provider effect.
    const options = { beforeWrite: async () => { await Promise.resolve(); complete(); } };
    const id = method === 'send'
      ? await sendMessage(APP, ds.chatId, 'SYNTHETIC_DUPLICATE', 'text', 'durable_uuid', hookContext, options)
      : await replyMessage(APP, 'om_source', 'SYNTHETIC_DUPLICATE', 'text', true, 'durable_uuid', hookContext, options);
    expect(id).toBe('om_completed_durable');
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.reply).not.toHaveBeenCalled();
  });

  it('rechecks completion after a queued final waits, without replaying its body', async () => {
    vi.useFakeTimers();
    try {
      const pending = final(undefined, () => true, 'SYNTHETIC_LATE_DUPLICATE');
      const store = new ProtectedResultStore(config.session.dataDir);
      const context = { appId: APP, pluginId: 'reference-reporter', sessionId: ds.session.sessionId,
        turnId: 'om_turn_old', ownerUnionId: 'on_owner', chatId: ds.chatId };
      store.begin(context, 'late_fixture', 'a'.repeat(64));
      store.update(context, 'late_fixture', { message: { messageId: 'om_protected_late', kind: 'primary' } });
      store.update(context, 'late_fixture', { status: 'delivered' });
      await vi.advanceTimersByTimeAsync(0);
      expect(await pending).toEqual({ owned: true, messageId: 'om_protected_late' });
      expect(mocks.reply).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it.each(['pending', 'unknown'] as const)('blocks an automatic final after an uncertain delivery ID is retried in a new turn (%s)', async status => {
    const first = { appId: APP, pluginId: 'data-mcp', sessionId: ds.session.sessionId,
      turnId: 'om_first_uncertain', ownerUnionId: 'on_owner', chatId: ds.chatId };
    const store = new ProtectedResultStore(config.session.dataDir);
    store.begin(first, 'cross_turn_uncertain', 'a'.repeat(64));
    store.update(first, 'cross_turn_uncertain', { status });
    const restarted = new ProtectedResultStore(config.session.dataDir);
    expect(restarted.begin({ ...first, turnId: 'om_turn_old' }, 'cross_turn_uncertain', 'a'.repeat(64)).created).toBe(false);
    expect(restarted.hasUncertainFinal(APP, ds.session.sessionId, 'om_turn_old')).toBe(true);
    const result = await final(undefined, () => true, 'SYNTHETIC_DUPLICATE_AFTER_CROSS_TURN_RETRY');
    expect(result.owned).toBe(false);
    expect(mocks.reply).not.toHaveBeenCalled();
  });

  it.each(['delivered', 'pending', 'unknown', 'auxiliary', 'other-turn'] as const)('automatic final checks exact protected completion (%s)', async mode => {
    const store = new ProtectedResultStore(config.session.dataDir);
    const context = { appId: APP, pluginId: 'reference-reporter', sessionId: ds.session.sessionId,
      turnId: mode === 'other-turn' ? 'om_another' : 'om_turn_old', ownerUnionId: 'on_owner', chatId: ds.chatId,
      ...(mode === 'auxiliary' ? { responseKind: 'auxiliary' as const } : {}) };
    store.begin(context, 'automatic_fixture', 'a'.repeat(64));
    store.update(context, 'automatic_fixture', { message: { messageId: 'om_protected_primary', kind: 'primary' } });
    store.update(context, 'automatic_fixture', { status: mode === 'unknown' ? 'unknown' : mode === 'pending' ? 'pending' : 'delivered' });
    const result = await final(undefined, () => true, 'SYNTHETIC_DUPLICATE_BODY');
    expect(result.owned).toBe(!['pending', 'unknown'].includes(mode));
    expect(mocks.reply).toHaveBeenCalledTimes(['delivered', 'pending', 'unknown'].includes(mode) ? 0 : 1);
    if (mode === 'delivered') expect(result.messageId).toBe('om_protected_primary');
  });

  it.each([
    ['minimax', 'turn_budget_exhausted', false], ['minimax', 'execution_failed', false],
    ['minimax', 'turn_budget_exhausted', true], ['minimax', 'execution_failed', true],
    ['atomcode', 'turn_budget_exhausted', false], ['atomcode', 'execution_failed', false],
  ] as const)(
    'renders %s %s on the actual reply card and retains it in the result (snapshot: %s)', async (runnerCli, errorCode, snapshot) => {
      const liveCliId = snapshot ? 'codex' : runnerCli;
      registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: liveCliId,
        turnResults: { enabled: true }, replyCardMode: 'legacy' });
      ds.session.cliId = liveCliId;
      if (snapshot) ds.session.cliLaunchSnapshot = { cliId: runnerCli } as any;
      observeTurnResultTerminal(ds, { type: 'turn_terminal', sessionId: ds.session.sessionId,
        turnId: 'om_turn_old', status: 'failed', errorCode }, 1);
      await new Promise<void>(resolve => deliverFinalOutput(ds, {
        type: 'final_output', turnId: 'om_turn_old', content: 'native diagnostic', lastUuid: 'output-failure',
        turnFailed: true, turnFailureCode: errorCode,
      }, 'fixture', 0, () => resolve(), () => true, { mode: 'thread', rootMessageId: 'om_source' }));
      const sent = JSON.parse(mocks.reply.mock.calls.at(-1)![0].data.content);
      expect(sent.body.elements.find((element: any) => element.element_id === 'botmux_turn_error')?.content).toContain(errorCode);
      const lookup = getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old');
      expect(lookup).toMatchObject({ status: 'ready', result: {
        execution: { status: 'failed', errorCode }, output: { status: 'unavailable' },
      } });
    },
  );
  it.each([
    ['stale_worker', 'stale'],
    ['delivery_suppressed_for_turn', 'suppressed'],
    ['trusted_caller_mismatch', 'caller'],
  ] as const)('rejects trusted delivery with %s before any Lark side effect', async (expected, mode) => {
    ds.session.turnReplyContexts!.om_turn_old = {
      target: { mode: 'thread', rootMessageId: 'om_source' },
      sourceMessageId: 'om_turn_old', senderOpenId: 'ou_requester',
    };
    ds.session.replyTargets = { om_turn_old: {
      rootMessageId: 'om_source', senderOpenId: 'ou_requester', updatedAt: new Date().toISOString(),
    } };
    if (mode === 'suppressed') {
      ds.suppressedFinalOutputTurns = new Map([['om_turn_old', 1]]);
    }
    const sent: unknown[] = [];
    const worker = Object.assign(new EventEmitter(), { pid: process.pid, connected: true,
      send: (message: unknown) => { sent.push(message); return true; },
      stdout: new EventEmitter(), stderr: new EventEmitter(), killed: false, kill: () => true });
    ds.worker = worker as never;
    __testOnly_setupWorkerHandlers(ds, ds.worker!, undefined, 1);
    worker.emit('message', {
      type: 'plugin_result_delivery', requestId: `req_${mode}`,
      sessionId: mode === 'stale' ? 'sid_stale' : ds.session.sessionId,
      pluginId: 'reference-reporter', turnId: 'om_turn_old', dispatchAttempt: 1,
      callerOpenId: mode === 'caller' ? 'ou_other' : 'ou_requester', callerUnionId: 'on_requester',
      deliveryId: `delivery_${mode}_20261015`, viewToken: 'view_token_abcdefghijklmnopqrstuvwxyz',
      expiresAt: '2099-10-16T00:00:00.000Z', fileCount: 1, responseKind: 'final',
    });
    await waitFor(() => sent.some(message => (message as any)?.type === 'plugin_result_delivery_result'));
    expect(sent).toContainEqual(expect.objectContaining({
      type: 'plugin_result_delivery_result', ok: false, error: expected,
    }));
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.reply).not.toHaveBeenCalled();
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it.each([[true, false], [false, false], [true, true]])('requires matching policy and retains partial message kinds (matching=%s, partial=%s)', async (matching, partial) => {
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code',
      turnResults: { enabled: true }, replyCardMode: 'legacy' });
    ds.session.protectedResults = true;
    ds.session.protectedResultTools = { 'reference-reporter': {
      resourceOpaque: true, cardTitleOnly: true, tools: { render_report: 'delivery' },
    } };
    ds.workingDir = home;
    ds.session.turnReplyContexts!.om_turn_old.senderOpenId = 'ou_requester';
    ds.session.replyTargets = { om_turn_old: {
      rootMessageId: 'om_source', senderOpenId: 'ou_requester', updatedAt: new Date().toISOString(),
    } };
    const store = new PluginResultArtifactStore({ dataDir: config.session.dataDir });
    mkdirSync(join(home, 'outbound'));
    if (partial) {
      writeFileSync(join(home, 'outbound', 'synthetic.xlsx'), 'synthetic');
      mocks.upload.mockReset().mockResolvedValue({ file_key: 'file_trusted' });
      mocks.reply.mockImplementation(async input => input.data.msg_type === 'file'
        ? { code: 0, data: { message_id: 'om_attachment' } }
        : { code: 230028, msg: 'content rejected' });
    }
    const delivery = parseTrustedResultDelivery({ schemaVersion: 1, deliveryId: 'protected_fixture_001',
      markdown: 'SYNTHETIC_PRIVATE_BODY', ...(partial ? { files: [{ path: 'synthetic.xlsx', name: 'synthetic.xlsx' }] } : {}), ...(matching ? { readPolicy: 'receipt-only' } : {}) }, home);
    const artifact = store.create({ pluginId: 'reference-reporter', delivery, ownerUnionId: 'on_requester',
      ownerOpenId: 'ou_requester', larkAppId: APP, sessionId: ds.session.sessionId, turnId: 'om_turn_old' });
    const sent: any[] = [];
    const worker = Object.assign(new EventEmitter(), { pid: process.pid, connected: true,
      send: (message: unknown) => {
        sent.push(message);
        // The real worker answers the R12 cross-process call-currentness check.
        // This EventEmitter mock must emulate that IPC reply; otherwise the
        // daemon's async authority recheck waits 5s and the delivery result
        // never reaches the test's short waitFor window.
        const check = message as { type?: string; requestId?: string };
        if (check.type === 'plugin_result_delivery_check' && check.requestId) {
          setImmediate(() => worker.emit('message', {
            type: 'plugin_result_delivery_check_result', requestId: check.requestId, current: true,
          }));
        }
        return true;
      },
      stdout: new EventEmitter(), stderr: new EventEmitter(), killed: false, kill: () => true });
    ds.worker = worker as never;
    __testOnly_setupWorkerHandlers(ds, ds.worker!, undefined, 1);
    worker.emit('message', { type: 'plugin_result_delivery', requestId: 'protected_req', sessionId: ds.session.sessionId,
      pluginId: 'reference-reporter', turnId: 'om_turn_old', callerOpenId: 'ou_requester', callerUnionId: 'on_requester',
      deliveryId: delivery.deliveryId, viewToken: artifact.viewToken, expiresAt: artifact.expiresAt,
      fileCount: partial ? 1 : 0, responseKind: 'final', readPolicy: 'receipt-only' });
    await waitFor(() => sent.some(message => message.type === 'plugin_result_delivery_result'));
    expect(sent.find(message => message.type === 'plugin_result_delivery_result').ok).toBe(matching && !partial);
    expect(JSON.stringify(sent)).not.toContain('SYNTHETIC_PRIVATE_BODY');
    expect(mocks.reply).toHaveBeenCalledTimes(matching ? (partial ? 2 : 1) : 0);
    if (partial) {
      worker.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_turn_old', status: 'failed' });
      await waitFor(() => getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old').status === 'ready');
      const lookup = getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old');
      if (lookup?.status !== 'ready') throw new Error('Missing partial receipt');
      expect(lookup.result.deliveries[0]).toMatchObject({ status: 'partial', messages: [{ kind: 'attachment', messageId: 'om_attachment' }] });
    }
    if (matching && !partial) {
      const body = mocks.reply.mock.calls[0][0].data.content;
      expect(body).toContain('SYNTHETIC_PRIVATE_BODY');
      expect(body).not.toContain('/plugin-result-access/');
      const protectedStore = new ProtectedResultStore(config.session.dataDir);
      expect(protectedStore.isProtected('om_sent')).toBe(true);
      const redacted = protectedStore.redactMessage({ message_id: 'om_sent', chat_id: ds.chatId,
        msg_type: 'interactive', body: { content: body } });
      expect(redacted.body.content).not.toContain('SYNTHETIC_PRIVATE_BODY');
      expect(redacted.body.content).toContain('[查数结果卡标题]');
    }
  });

  it.each(['loud', 'silent', 'deferred'] as const)('routes a receipt-only scheduled final through the real pool handler (%s)', async mode => {
    const rearmScheduledSettlement = vi.fn();
    initWorkerPool({ sessionReply, getSessionWorkingDir: () => data, getActiveCount: () => 1,
      closeSession: vi.fn(), onProtectedResultDeliverySettled: rearmScheduledSettlement });
    const turnId = 'schedule:scheduled_task:00000000-0000-4000-8000-000000000001';
    ds.scope = 'thread'; ds.session.scope = 'thread'; ds.session.protectedResults = true;
    ds.session.scheduledRun = { taskId: 'scheduled_task', runId: 'run_scheduled', turnId, silent: mode !== 'loud' };
    if (mode === 'deferred') {
      ds.scope = 'chat'; ds.session.scope = 'chat'; ds.session.rootMessageId = 'schedule-task:scheduled_task';
      ds.session.deferredScheduleRun = { taskId: 'scheduled_task', turnId,
        routingAnchor: 'schedule-task:scheduled_task', createdAt: new Date().toISOString() };
    }
    activeSessions.clear(); activeSessions.set(activeSessionKey(ds), ds);
    // The scheduler writes this record before dispatch for both fresh and
    // continued fixed-topic fires (covered in scheduler-silent-execute.test.ts).
    beginReplyTargetTurn(ds, undefined, turnId);
    ds.scheduledTurnCallers = new Map([[turnId, {
      requestUserOpenId: 'ou_scheduler', requestUserUnionId: 'on_scheduler',
      requestLarkAppId: APP, senderType: 'user', source: 'schedule_creator', taskId: 'scheduled_task',
    }]]);
    mkdirSync(join(home, 'outbound'));
    const delivery = parseTrustedResultDelivery({ schemaVersion: 1, deliveryId: 'delivery_scheduled_001',
      readPolicy: 'receipt-only', markdown: 'SYNTHETIC_SCHEDULED_PRIVATE_RESULT' }, home);
    const artifact = new PluginResultArtifactStore({ dataDir: config.session.dataDir }).create({
      pluginId: 'data-mcp', delivery, ownerUnionId: 'on_scheduler', ownerOpenId: 'ou_scheduler',
      larkAppId: APP, sessionId: ds.session.sessionId, turnId,
    });
    const sent: any[] = [];
    const worker = Object.assign(new EventEmitter(), { pid: process.pid, connected: true,
      send: (message: any) => {
        sent.push(message);
        if (message.type === 'plugin_result_delivery_check') {
          setImmediate(() => worker.emit('message', { type: 'plugin_result_delivery_check_result',
            requestId: message.requestId, current: true }));
        }
        return true;
      }, stdout: new EventEmitter(), stderr: new EventEmitter(), killed: false, kill: () => true });
    ds.worker = worker as never;
    __testOnly_setupWorkerHandlers(ds, ds.worker!, undefined, 1);
    worker.emit('message', { type: 'plugin_result_delivery', requestId: 'scheduled_delivery',
      sessionId: ds.session.sessionId, pluginId: 'data-mcp', turnId,
      callerOpenId: 'ou_scheduler', callerUnionId: 'on_scheduler', deliveryId: delivery.deliveryId,
      viewToken: artifact.viewToken, expiresAt: artifact.expiresAt, fileCount: 0,
      responseKind: 'final', readPolicy: 'receipt-only' });
    await waitFor(() => sent.some(message => message.type === 'plugin_result_delivery_result'));
    expect(JSON.stringify(sent)).not.toContain('SYNTHETIC_SCHEDULED_PRIVATE_RESULT');
    if (mode === 'deferred') {
      expect(sent).toContainEqual(expect.objectContaining({
        type: 'plugin_result_delivery_result', ok: false, error: 'delivery_suppressed_for_turn',
      }));
      expect(mocks.reply).not.toHaveBeenCalled(); expect(mocks.create).not.toHaveBeenCalled();
      expect(rearmScheduledSettlement).not.toHaveBeenCalled();
      return;
    }
    expect(sent).toContainEqual(expect.objectContaining({
      type: 'plugin_result_delivery_result', requestId: 'scheduled_delivery', ok: true, messageIds: ['om_sent'],
    }));
    expect(mocks.reply).toHaveBeenCalledOnce();
    expect(mocks.reply.mock.calls[0][0].path).toEqual({ message_id: 'om_source' });
    expect(mocks.reply.mock.calls[0][0].data.content).toContain('SYNTHETIC_SCHEDULED_PRIVATE_RESULT');
    expect(rearmScheduledSettlement).toHaveBeenCalledWith(ds, turnId);
  });

  it('passes a routed receipt-only plugin final through the private suppression gate; the protected arm then rejects the synthetic anchor (#5832)', async () => {
    const taskId = 'private_task_5828';
    const turnId = `schedule:${taskId}:00000000-0000-4000-8000-000000000001`;
    const privateChatId = `schedule-private:${taskId}`;
    ds.chatId = privateChatId;
    ds.chatType = 'p2p';
    ds.scope = 'chat';
    (ds.session as any).chatId = privateChatId;
    (ds.session as any).chatType = 'p2p';
    ds.session.scope = 'chat';
    ds.session.rootMessageId = privateChatId;
    ds.session.protectedResults = true;
    ds.session.scheduledRun = { taskId, runId: 'run-private', turnId,
      resultDelivery: { users: ['ou_scheduler'], chats: [] } };
    ds.scheduledTurnCallers = new Map([[turnId, {
      requestUserOpenId: 'ou_scheduler', requestUserUnionId: 'on_scheduler',
      requestLarkAppId: APP, senderType: 'user', source: 'schedule_creator', taskId,
    }]]);
    activeSessions.clear(); activeSessions.set(activeSessionKey(ds), ds);
    beginReplyTargetTurn(ds, undefined, turnId);
    mkdirSync(join(home, 'outbound'));
    const delivery = parseTrustedResultDelivery({ schemaVersion: 1, deliveryId: 'delivery_private_route_001',
      readPolicy: 'receipt-only', markdown: 'SYNTHETIC_PRIVATE_ROUTE_RESULT' }, home);
    const artifact = new PluginResultArtifactStore({ dataDir: config.session.dataDir }).create({
      pluginId: 'data-mcp', delivery, ownerUnionId: 'on_scheduler', ownerOpenId: 'ou_scheduler',
      larkAppId: APP, sessionId: ds.session.sessionId, turnId,
    });
    const sent: any[] = [];
    const worker = Object.assign(new EventEmitter(), { pid: process.pid, connected: true,
      send: (message: any) => {
        sent.push(message);
        if (message.type === 'plugin_result_delivery_check') {
          setImmediate(() => worker.emit('message', {
            type: 'plugin_result_delivery_check_result', requestId: message.requestId, current: true,
          }));
        }
        return true;
      }, stdout: new EventEmitter(), stderr: new EventEmitter(), killed: false, kill: () => true });
    ds.worker = worker as never;
    __testOnly_setupWorkerHandlers(ds, ds.worker!, undefined, 1);
    worker.emit('message', { type: 'plugin_result_delivery', requestId: 'private_delivery',
      sessionId: ds.session.sessionId, pluginId: 'data-mcp', turnId,
      callerOpenId: 'ou_scheduler', callerUnionId: 'on_scheduler', deliveryId: delivery.deliveryId,
      viewToken: artifact.viewToken, expiresAt: artifact.expiresAt, fileCount: 0,
      responseKind: 'final', readPolicy: 'receipt-only' });
    await waitFor(() => sent.some(message => message.type === 'plugin_result_delivery_result'));
    // The PR's new explicitPrivateResult branch must clear the suppression gate
    // for a routed receipt-only final. It must NOT be rejected as suppressed.
    const result = sent.find(message => message.type === 'plugin_result_delivery_result'
      && message.requestId === 'private_delivery');
    expect(result?.error).not.toBe('delivery_suppressed_for_turn');
    // NOTE: the receipt-only protected arm then keys ProtectedResultStore by
    // ds.chatId, whose context validator only accepts oc_ ids. The synthetic
    // schedule-private anchor is rejected there (protected_result_invalid_context),
    // a pre-existing limitation of that plugin arm on master, not introduced here.
    // The real scheduled final/reply route (sessionReply -> sendScheduledResult)
    // delivers to the frozen recipient and is covered separately.
    expect(result?.ok).toBe(false);
    expect(result?.error).toBe('plugin_result_delivery_failed');
    // The protected store fails before any provider send, so nothing reaches the
    // virtual anchor or a recipient through this arm.
    expect(mocks.create).not.toHaveBeenCalled();
    expect(JSON.stringify(sent)).not.toContain('schedule-private');
  });

  it('suppresses a receipt-only plugin final for a private scheduled execution without an explicit route', async () => {
    const taskId = 'private_task_noroute';
    const turnId = `schedule:${taskId}:00000000-0000-4000-8000-000000000002`;
    const privateChatId = `schedule-private:${taskId}`;
    ds.chatId = privateChatId;
    ds.chatType = 'p2p';
    ds.scope = 'chat';
    (ds.session as any).chatId = privateChatId;
    (ds.session as any).chatType = 'p2p';
    ds.session.scope = 'chat';
    ds.session.rootMessageId = privateChatId;
    ds.session.protectedResults = true;
    ds.session.scheduledRun = { taskId, runId: 'run-private-noroute', turnId };
    ds.scheduledTurnCallers = new Map([[turnId, {
      requestUserOpenId: 'ou_scheduler', requestUserUnionId: 'on_scheduler',
      requestLarkAppId: APP, senderType: 'user', source: 'schedule_creator', taskId,
    }]]);
    activeSessions.clear(); activeSessions.set(activeSessionKey(ds), ds);
    beginReplyTargetTurn(ds, undefined, turnId);
    mkdirSync(join(home, 'outbound'));
    const delivery = parseTrustedResultDelivery({ schemaVersion: 1, deliveryId: 'delivery_private_noroute_1',
      readPolicy: 'receipt-only', markdown: 'SYNTHETIC_PRIVATE_NO_ROUTE' }, home);
    const artifact = new PluginResultArtifactStore({ dataDir: config.session.dataDir }).create({
      pluginId: 'data-mcp', delivery, ownerUnionId: 'on_scheduler', ownerOpenId: 'ou_scheduler',
      larkAppId: APP, sessionId: ds.session.sessionId, turnId,
    });
    const sent: any[] = [];
    const worker = Object.assign(new EventEmitter(), { pid: process.pid, connected: true,
      send: (message: any) => { sent.push(message); return true; },
      stdout: new EventEmitter(), stderr: new EventEmitter(), killed: false, kill: () => true });
    ds.worker = worker as never;
    __testOnly_setupWorkerHandlers(ds, ds.worker!, undefined, 1);
    worker.emit('message', { type: 'plugin_result_delivery', requestId: 'private_no_route',
      sessionId: ds.session.sessionId, pluginId: 'data-mcp', turnId,
      callerOpenId: 'ou_scheduler', callerUnionId: 'on_scheduler', deliveryId: delivery.deliveryId,
      viewToken: artifact.viewToken, expiresAt: artifact.expiresAt, fileCount: 0,
      responseKind: 'final', readPolicy: 'receipt-only' });
    await waitFor(() => sent.some(message => message.type === 'plugin_result_delivery_result'));
    expect(sent).toContainEqual(expect.objectContaining({
      type: 'plugin_result_delivery_result', requestId: 'private_no_route', ok: false,
      error: 'delivery_suppressed_for_turn',
    }));
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.reply).not.toHaveBeenCalled();
  });

  it.each([
    ['sentinel terminal', 'nothing_to_send' as const],
    ['ordinary terminal', undefined],
  ])('records trusted plugin delivery before the %s result terminal', async (_label, outputDisposition) => {
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code', brand: 'lark',
      turnResults: { enabled: true }, replyCardMode: 'legacy' });
    ds.session.turnReplyContexts!.om_turn_old = {
      target: { mode: 'thread', rootMessageId: 'om_source' },
      sourceMessageId: 'om_turn_old', senderOpenId: 'ou_requester',
    };
    ds.session.replyTargets = { om_turn_old: {
      rootMessageId: 'om_source', senderOpenId: 'ou_requester', updatedAt: new Date().toISOString(),
    } };
    const sent: unknown[] = [];
    const worker = Object.assign(new EventEmitter(), { pid: process.pid, connected: true,
      send: (message: unknown) => { sent.push(message); return true; },
      stdout: new EventEmitter(), stderr: new EventEmitter(), killed: false, kill: () => true });
    ds.worker = worker as never;
    mocks.upload.mockReset().mockResolvedValue({ file_key: 'file_trusted' });
    mocks.reply.mockImplementation(async input => ({ code: 0, data: {
      message_id: input.data.msg_type === 'file' ? 'om_attachment' : 'om_primary',
    } }));
    __testOnly_setupWorkerHandlers(ds, ds.worker!, undefined, 1);
    worker.emit('message', {
      type: 'plugin_result_delivery', requestId: 'req_trusted', sessionId: ds.session.sessionId,
      pluginId: 'reference-reporter', turnId: 'om_turn_old', callerOpenId: 'ou_requester', callerUnionId: 'on_requester',
      deliveryId: 'delivery_20261014', viewToken: 'view_token_abcdefghijklmnopqrstuvwxyz',
      expiresAt: '2099-10-16T00:00:00.000Z', fileCount: 1, responseKind: 'final',
    });
    await waitFor(() => sent.some(message => (message as any)?.type === 'plugin_result_delivery_result'));
    const entryReply = mocks.reply.mock.calls.find(([input]) => input.data.msg_type === 'interactive');
    const entryCard = JSON.parse(entryReply?.[0].data.content ?? '{}');
    const entryLinks = entryCard.elements?.[1]?.actions?.[0]?.multi_url;
    expect(entryLinks?.url).toMatch(/^https:\/\/applink\.larksuite\.com\/client\/web_url\/open\?/);
    expect(entryLinks?.pc_url).toBe(entryLinks?.url);
    expect(entryLinks?.android_url).toContain('/plugin-result-access/view_token_abcdefghijklmnopqrstuvwxyz');
    expect(entryLinks?.ios_url).toBe(entryLinks?.android_url);
    worker.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId,
      turnId: 'om_turn_old', status: 'completed', ...(outputDisposition ? { outputDisposition } : {}) });
    await waitFor(() => getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old').status === 'ready');
    const lookup = getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old');
    expect(lookup?.status).toBe('ready');
    if (lookup?.status !== 'ready') throw new Error('Expected trusted delivery result');
    expect(lookup.result.output).toEqual({ status: 'unavailable', reason: 'trusted_plugin_delivery' });
    expect(lookup.result.deliveries).toEqual([{
      channel: 'im', status: 'delivered', platform: 'lark', chatId: 'oc_source', parentMessageId: 'om_source',
      messages: [{ kind: 'primary', messageId: 'om_primary' }],
    }]);
    expect(JSON.stringify(lookup)).not.toContain('CONFIDENTIAL_BUSINESS_SENTINEL');
    expect(JSON.stringify(lookup)).not.toContain('result.xlsx');
  });

  it.each([
    ['delivered', true],
    ['failed', false],
  ])('records a non-leaking %s trusted plugin delivery terminal', async (expectedStatus, primarySucceeds) => {
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code',
      turnResults: { enabled: true }, replyCardMode: 'legacy' });
    ds.session.turnReplyContexts!.om_turn_old = {
      target: { mode: 'thread', rootMessageId: 'om_source' },
      sourceMessageId: 'om_turn_old', senderOpenId: 'ou_requester',
    };
    ds.session.replyTargets = { om_turn_old: {
      rootMessageId: 'om_source', senderOpenId: 'ou_requester', updatedAt: new Date().toISOString(),
    } };
    const sent: unknown[] = [];
    const worker = Object.assign(new EventEmitter(), { pid: process.pid, connected: true,
      send: (message: unknown) => { sent.push(message); return true; },
      stdout: new EventEmitter(), stderr: new EventEmitter(), killed: false, kill: () => true });
    ds.worker = worker as never;
    mocks.reply.mockImplementation(async () => {
      if (!primarySucceeds) throw new Error('CONFIDENTIAL_PROVIDER_SENTINEL');
      return { code: 0, data: { message_id: 'om_primary' } };
    });
    mocks.upload.mockReset().mockRejectedValue(new Error('/private/CONFIDENTIAL_FILE_SENTINEL.xlsx'));
    __testOnly_setupWorkerHandlers(ds, ds.worker!, undefined, 1);
    worker.emit('message', {
      type: 'plugin_result_delivery', requestId: 'req_failed', sessionId: ds.session.sessionId,
      pluginId: 'reference-reporter', turnId: 'om_turn_old', callerOpenId: 'ou_requester', callerUnionId: 'on_requester',
      deliveryId: 'delivery_20261015', viewToken: 'view_token_abcdefghijklmnopqrstuvwxyz',
      expiresAt: '2099-10-16T00:00:00.000Z', fileCount: 1, responseKind: 'final',
    });
    await waitFor(() => sent.some(message => (message as any)?.type === 'plugin_result_delivery_result'));
    worker.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId,
      turnId: 'om_turn_old', status: 'failed' });
    await waitFor(() => getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old').status === 'ready');
    const lookup = getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old');
    expect(lookup?.status).toBe('ready');
    if (lookup?.status !== 'ready') throw new Error('Expected failed trusted delivery result');
    expect(lookup.result.output.status).toBe('unavailable');
    expect(lookup.result.deliveries[0]).toEqual({
      channel: 'im', status: expectedStatus, platform: 'lark', chatId: 'oc_source', parentMessageId: 'om_source',
      messages: primarySucceeds ? [{ kind: 'primary', messageId: 'om_primary' }] : [],
      ...(!primarySucceeds ? { reason: 'trusted_plugin_delivery_failed' } : {}),
    });
    expect(JSON.stringify(lookup)).not.toMatch(/CONFIDENTIAL|secret\.xlsx|private/);
    expect(JSON.stringify(sent)).not.toMatch(/CONFIDENTIAL|secret\.xlsx|private/);
  });

  it.each([
    ['failed', false],
  ])('lets a normal successful final replace a %s trusted plugin attempt', async (_status, primarySucceeds) => {
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code',
      turnResults: { enabled: true }, replyCardMode: 'legacy' });
    ds.session.turnReplyContexts!.om_turn_old = {
      target: { mode: 'thread', rootMessageId: 'om_source' },
      sourceMessageId: 'om_turn_old', senderOpenId: 'ou_requester',
    };
    ds.session.replyTargets = { om_turn_old: {
      rootMessageId: 'om_source', senderOpenId: 'ou_requester', updatedAt: new Date().toISOString(),
    } };
    const sent: unknown[] = [];
    const worker = Object.assign(new EventEmitter(), { pid: process.pid, connected: true,
      send: (message: unknown) => { sent.push(message); return true; },
      stdout: new EventEmitter(), stderr: new EventEmitter(), killed: false, kill: () => true });
    ds.worker = worker as never;
    mocks.reply.mockImplementation(async () => {
      if (!primarySucceeds) throw new Error('CONFIDENTIAL_PROVIDER_SENTINEL');
      return { code: 0, data: { message_id: 'om_plugin_partial' } };
    });
    mocks.upload.mockReset().mockRejectedValue(new Error('/private/CONFIDENTIAL_FILE_SENTINEL.xlsx'));
    __testOnly_setupWorkerHandlers(ds, ds.worker!, undefined, 1);
    worker.emit('message', {
      type: 'plugin_result_delivery', requestId: 'req_recover', sessionId: ds.session.sessionId,
      pluginId: 'reference-reporter', turnId: 'om_turn_old', callerOpenId: 'ou_requester', callerUnionId: 'on_requester',
      deliveryId: 'delivery_20261016', viewToken: 'view_token_abcdefghijklmnopqrstuvwxyz',
      expiresAt: '2099-10-16T00:00:00.000Z', fileCount: 1, responseKind: 'final',
    });
    await waitFor(() => sent.some(message => (message as any)?.type === 'plugin_result_delivery_result'));

    mocks.reply.mockReset().mockResolvedValue({ code: 0, data: { message_id: 'om_fallback_final' } });
    mocks.upload.mockReset().mockResolvedValue({ file_key: 'unused' });
    await final({ mode: 'thread', rootMessageId: 'om_source' }, () => true, 'safe fallback answer');
    worker.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId,
      turnId: 'om_turn_old', status: 'completed' });
    await waitFor(() => getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old').status === 'ready');
    const lookup = getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old');
    expect(lookup).toMatchObject({
      status: 'ready',
      result: {
        execution: { status: 'completed' },
        output: { status: 'available', content: 'safe fallback answer', source: 'transcript' },
        deliveries: [{ status: 'delivered', messages: [{ kind: 'primary', messageId: 'om_fallback_final' }] }],
      },
    });
    expect(JSON.stringify(lookup)).not.toMatch(/CONFIDENTIAL|secret\.xlsx|private|om_plugin_partial/);
  });

  it('keeps ordinary result collection alive when durable delivery is disabled', async () => {
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code', turnResults: { enabled: true } });
    useOrdinaryOutputDelivery();
    observeTurnResultTerminal(ds, { type: 'turn_terminal', sessionId: ds.session.sessionId,
      turnId: 'om_turn_old', status: 'completed' }, 1);
    await final({ mode: 'thread', rootMessageId: 'om_source' });
    expect(getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old').status).toBe('ready');
  });

  it('clears retained results when the actual terminal adapter sees revoked mode', async () => {
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code', turnResults: { enabled: true } });
    observeTurnResultTerminal(ds, { type: 'turn_terminal', sessionId: ds.session.sessionId,
      turnId: 'om_turn_old', status: 'completed' }, 1);
    await final({ mode: 'thread', rootMessageId: 'om_source' });
    ds.session.vcMeetingReceiver = {} as never;
    observeTurnResultTerminal(ds, { type: 'turn_terminal', sessionId: ds.session.sessionId,
      turnId: 'om_turn_old', status: 'completed' }, 1);
    delete ds.session.vcMeetingReceiver;
    expect(getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old')).toEqual({ status: 'not_found' });
  });

  it('rejects unrelated unsupported turns without clearing an admitted result', async () => {
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code', turnResults: { enabled: true } });
    observeTurnResultTerminal(ds, { type: 'turn_terminal', sessionId: ds.session.sessionId,
      turnId: 'om_turn_old', status: 'completed' }, 1);
    await final({ mode: 'thread', rootMessageId: 'om_source' });
    observeTurnResultTerminal(ds, { type: 'turn_terminal', sessionId: ds.session.sessionId,
      turnId: 'om_synthetic', status: 'completed', outputDisposition: 'nothing_to_send' }, 1);
    expect(getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_synthetic')).toEqual({ status: 'not_found' });
    expect(getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old').status).toBe('ready');
  });

  it.each(['vc', 'headless'])('preserves ordinary results after an unadmitted %s session terminates', async mode => {
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code', turnResults: { enabled: true } });
    observeTurnResultTerminal(ds, { type: 'turn_terminal', sessionId: ds.session.sessionId,
      turnId: 'om_turn_old', status: 'completed' }, 1);
    await final({ mode: 'thread', rootMessageId: 'om_source' });
    const other = {
      ...ds, chatId: 'oc_unsupported', session: { ...ds.session, sessionId: 'sid_unsupported', chatId: 'oc_unsupported',
        ...(mode === 'vc' ? { vcMeetingReceiver: {} as never } : { headless: true }) },
    } as DaemonSession;
    activeSessions.set(activeSessionKey(other), other);
    observeTurnResultTerminal(other, { type: 'turn_terminal', sessionId: other.session.sessionId,
      turnId: 'om_never_admitted', status: 'completed', outputDisposition: 'nothing_to_send' }, 1);
    expect(getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old')).toMatchObject({
      status: 'ready', result: { output: { content: 'answer' } },
    });
    expect(getTurnResultRuntime()?.read(APP, other.session.sessionId, 'om_never_admitted')).toEqual({ status: 'not_found' });
  });

  it('preserves an earlier ready turn when a new generation terminates an unsupported turn', async () => {
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code', turnResults: { enabled: true } });
    observeTurnResultTerminal(ds, { type: 'turn_terminal', sessionId: ds.session.sessionId,
      turnId: 'om_turn_old', status: 'completed' }, 1);
    await final({ mode: 'thread', rootMessageId: 'om_source' });
    ds.workerGeneration = 2;
    ds.session.workerGeneration = 2;
    ds.session.headless = true;
    observeTurnResultTerminal(ds, { type: 'turn_terminal', sessionId: ds.session.sessionId,
      turnId: 'om_new_headless', dispatchAttempt: 1, status: 'completed', outputDisposition: 'nothing_to_send' }, 2);
    delete ds.session.headless;
    expect(getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old').status).toBe('ready');
    expect(getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_new_headless', 1)).toEqual({ status: 'not_found' });
  });

  it('rejects terminal facts when daemon and persisted worker generations disagree', () => {
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code', turnResults: { enabled: true } });
    ds.workerGeneration = 2;
    observeTurnResultTerminal(ds, { type: 'turn_terminal', sessionId: ds.session.sessionId,
      turnId: 'om_turn_old', status: 'completed', outputDisposition: 'nothing_to_send' }, 1);
    expect(getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old')).toEqual({ status: 'not_found' });
    ds.workerGeneration = 1;
    observeTurnResultTerminal(ds, { type: 'turn_terminal', sessionId: ds.session.sessionId,
      turnId: 'om_turn_old', status: 'completed', outputDisposition: 'nothing_to_send' }, 1);
    expect(getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old').status).toBe('ready');
  });

  it('retains the acknowledged final attachment after primary content audit rejection', async () => {
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code',
      turnResults: { enabled: true }, replyCardMode: 'unified' });
    mocks.upload.mockResolvedValue({ file_key: 'file_result' });
    mocks.reply.mockImplementation(async input => input.data.msg_type === 'file'
      ? { code: 0, data: { message_id: 'om_overflow' } }
      : { code: 230028, msg: 'content audit rejected' });
    observeTurnResultTerminal(ds, { type: 'turn_terminal', sessionId: ds.session.sessionId,
      turnId: 'om_turn_old', status: 'completed' }, 1);
    await final({ mode: 'thread', rootMessageId: 'om_source' }, () => true, '完整内容'.repeat(20000));
    const lookup = getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old');
    expect(lookup?.status === 'ready' && lookup.result.output.status).toBe('unavailable');
    expect(lookup?.status === 'ready' && lookup.result.deliveries[0]).toMatchObject({
      status: 'partial', messages: [{ kind: 'attachment', messageId: 'om_overflow' }],
    });
  });
  it('uses the actual worker terminal handler only for an admitted IM input', async () => {
    sessionStore.init(APP);
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'traex',
      turnResults: { enabled: true }, replyCardMode: 'legacy' });
    const worker = Object.assign(new EventEmitter(), { pid: process.pid, send: () => true,
      stdout: new EventEmitter(), stderr: new EventEmitter(), killed: false, kill: () => true });
    ds.worker = worker as never;
    ds.session.cliId = 'traex';
    ds.session.status = 'active';
    __testOnly_setupWorkerHandlers(ds, ds.worker!, undefined, 1);
    worker.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_synthetic',
      status: 'completed', outputDisposition: 'nothing_to_send' });
    worker.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_turn_old',
      status: 'completed', outputDisposition: 'nothing_to_send' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_synthetic')).toEqual({ status: 'not_found' });
    const lookup = getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old');
    expect(lookup?.status === 'ready' && lookup.result.source.messageId).toBe('om_turn_old');
    expect(lookup?.status === 'ready' && lookup.result.output).toEqual({ status: 'empty' });
  });
  describe('replyCardFinalAsNewMessageAfterMs on the automatic answer', () => {
    const target = { mode: 'thread' as const, rootMessageId: 'om_source' };
    const turn = 'om_turn_old';
    const store = () => new TurnReplyCardStore(config.session.dataDir);
    const key = () => ({ larkAppId: APP, sessionId: ds.session.sessionId, turnId: turn });
    const update = (event: Parameters<typeof updateTurnReplyCard>[2]) => updateTurnReplyCard(ds, turn, event,
      (body, type, uuid) => sessionReply('oc_source', body, type, APP, turn, { uuid, sourceSessionId: ds.session.sessionId, replyTarget: target }));
    const showCard = async (option: boolean) => {
      registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code', replyCardMode: 'unified', replyCardFinalAsNewMessageAfterMs: option ? 0 : undefined });
      mocks.reply.mockResolvedValueOnce({ code: 0, data: { message_id: 'om_card' } });
      await update({ kind: 'start' });
      expect(store().read(key())?.messageId).toBe('om_card');
      mocks.reply.mockClear();
    };
    const patched = () => mocks.patch.mock.calls.map(call => JSON.stringify(call[0]));

    it.each(['before', 'after'] as const)('sends a new message and leaves a receipt when it arrives %s the terminal', async order => {
      await showCard(true);
      if (order === 'after') {
        await update({ kind: 'terminal', phase: 'completed' });
        expect(store().read(key())?.lastCard).toContain('botmux_turn_progress_0');
      }
      expect(await final(target)).toMatchObject({ owned: true, messageId: 'om_sent' });
      expect(mocks.reply).toHaveBeenCalledOnce();
      expect(JSON.stringify(mocks.reply.mock.calls[0][0])).toContain('answer');
      if (order === 'before') await update({ kind: 'terminal', phase: 'completed' });
      const record = store().read(key())!;
      expect(record).toMatchObject({ messageId: 'om_card', phase: 'completed', externalFinal: true, answerApart: true,
        externalFinalMessageId: 'om_sent', externalFinalTextHash: createHash('sha256').update('answer', 'utf8').digest('hex') });
      expect(record.publishPending).toBeUndefined();
      expect(record.finalCard).toBeUndefined();
      // No "missing answer" body on the receipt, and the answer itself was never edited into it.
      expect(record.lastCard).not.toContain('botmux_turn_progress_0');
      expect(patched().every(body => body.includes('om_card'))).toBe(true);
      // A replayed final reuses the same message instead of falling back to the card.
      mocks.reply.mockClear();
      await final(target);
      expect(store().read(key())?.finalCard).toBeUndefined();
    });

    it.each(['shown', 'unconfirmed'] as const)('keeps every receipt on the answer message when the final is replayed (card %s)', async card => {
      if (card === 'shown') await showCard(true);
      else {
        // The card POST may have landed, but its message id never came back.
        registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code', replyCardMode: 'unified', replyCardFinalAsNewMessageAfterMs: 0 });
        mocks.reply.mockRejectedValue(new Error('socket hang up'));
        await update({ kind: 'start' }).catch(() => {});
        expect(store().read(key())).toMatchObject({ pendingCreate: expect.anything() });
        expect(store().read(key())?.messageId).toBeUndefined();
      }
      mocks.reply.mockReset().mockResolvedValue({ code: 0, data: { message_id: 'om_answer' } });
      expect(await final(target)).toEqual({ owned: true, messageId: 'om_answer' });
      expect(mocks.reply).toHaveBeenCalledOnce();
      mocks.reply.mockReset().mockResolvedValue({ code: 0, data: { message_id: 'om_duplicate' } });
      const feedback = await getSkillFeedbackStore(config.session.dataDir);
      for (let replay = 0; replay < 2; replay++) {
        // Nothing survives a daemon restart except the durable card record.
        ds.turnTerminalCarriers = undefined;
        ds.lastBridgeEmittedUuid = undefined;
        expect(await final(target)).toEqual({ owned: true, messageId: 'om_answer' });
        expect(ds.turnTerminalCarriers!.get(turn)).toMatchObject({ messageId: 'om_answer', responseKind: 'final' });
      }
      expect(mocks.reply).not.toHaveBeenCalled();
      expect(mocks.create).not.toHaveBeenCalled();
      expect(await feedback.findDeliveryByPlatformMessage('lark', APP, 'om_answer')).toBeTruthy();
      expect(await feedback.findDeliveryByPlatformMessage('lark', APP, 'om_card')).toBeFalsy();
      expect(store().read(key())?.finalCard).toBeUndefined();
    });

    it('does not bind the current transcript hash to a known final sent earlier', async () => {
      await showCard(true);
      const result = await new Promise(resolve => deliverFinalOutput(ds, {
        type: 'final_output', turnId: turn, content: 'different transcript B', lastUuid: 'output-B',
      }, 'fixture', 0, (owned, messageId) => resolve({ owned, messageId }), () => true, target,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      { messageId: 'om_previous_A' }));
      expect(result).toEqual({ owned: true, messageId: 'om_previous_A' });
      expect(mocks.reply).not.toHaveBeenCalled();
      expect(store().read(key())).toMatchObject({
        externalFinal: true, answerApart: true, externalFinalMessageId: 'om_previous_A',
      });
      expect(store().read(key())?.externalFinalTextHash).toBeUndefined();
    });

    it.each([true, false])('sends nothing more when the model already sent the answer (option %s)', async option => {
      await showCard(option);
      await store().noteExternalFinal(key(), ds.chatId, option);
      expect(await final(target)).toMatchObject({ owned: true });
      if (option) expect(store().read(key())?.finalCard).toBeUndefined();
      expect(mocks.reply).not.toHaveBeenCalled();
      expect(mocks.create).not.toHaveBeenCalled();
    });

    it.each([true, false])('does not fail an already delivered answer over an unreadable card record (option %s)', async option => {
      await showCard(option);
      const read = TurnReplyCardStore.prototype.read;
      let delivered = false;
      let readsAfterDelivery = 0;
      const spy = vi.spyOn(TurnReplyCardStore.prototype, 'read').mockImplementation(function (this: TurnReplyCardStore, k) {
        if (delivered) { readsAfterDelivery++; throw new Error('corrupt record'); }
        return read.call(this, k);
      });
      setDurableBridgeFinalOutputHandler(async () => { delivered = true; return { kind: 'delivered', messageId: 'om_durable' } as any; });
      try {
        expect(await final(target)).toMatchObject({ owned: true, messageId: 'om_durable' });
        if (!option) expect(readsAfterDelivery).toBe(0);
      } finally { setDurableBridgeFinalOutputHandler(undefined); spy.mockRestore(); }
      expect(mocks.reply).not.toHaveBeenCalled();
    });

    it('settles a card an earlier disconnect left unconfirmed', async () => {
      await showCard(true);
      await update({ kind: 'terminal', phase: 'ambiguous', disconnected: true });
      await final(target);
      expect(store().read(key())).toMatchObject({ phase: 'completed', externalFinal: true });
    });

    const restartSweep = async () => {
      const path = join(store().directory, `${store().id(key())}.json`);
      writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), updatedAtMs: 5 }));
      await sweepInterruptedReplyCards(APP);
    };

    it.each([
      [true, 'replay'], [true, 'sweep'], [false, 'replay'], [false, 'sweep'],
    ] as const)('completes a delivered turn whose terminal never arrived (option %s, %s)', async (option, how) => {
      await showCard(option);
      const answer = (await final(target)).messageId;
      expect(answer).toBe(option ? 'om_sent' : 'om_card');
      mocks.reply.mockClear();
      // The worker goes away before its terminal: the outcome is unknown for now.
      await settleTurnReplyCards(ds);
      expect(store().read(key())).toMatchObject({ phase: 'ambiguous', disconnected: true });
      expect(store().read(key())!.lastCard).toContain('待确认');
      if (how === 'sweep') await restartSweep();
      else expect(await final(target)).toEqual({ owned: true, messageId: answer });
      const record = store().read(key())!;
      expect(record.phase).toBe('completed');
      expect(record.disconnected).toBeUndefined();
      expect(record.publishPending).toBeUndefined();
      expect(record.lastCard).not.toContain('待确认');
      expect(patched().at(-1)).toContain('已完成');
      expect(mocks.reply).not.toHaveBeenCalled();
      expect(mocks.create).not.toHaveBeenCalled();
    });

    // The model's own send only leaves the mark and the send ledger behind.
    const modelSent = async (option: boolean) => {
      await store().noteExternalFinal(key(), ds.chatId, option);
      return vi.spyOn(TurnSendLedger.prototype, 'readFinalForAttempt').mockReturnValue({ messageId: 'om_model', deliveredAtMs: 1 } as any);
    };

    // The model may keep working after its answer. Only the turn's own end settles the
    // card, whether the answer sits on it (option off) or went out apart.
    it.each([true, false].flatMap(option => (['disconnect', 'sweep'] as const).flatMap(how =>
      (['completed', 'failed'] as const).map(end => ({ option, how, end })))))(
      'keeps the card running across a restart after the model answered, then follows the turn (option $option, $how, $end)',
      async ({ option, how, end }) => {
        await showCard(option);
        if (!option) await update({ kind: 'final', text: 'answer', source: 'explicit',
          card: JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'answer' }] } }) });
        const ledger = option ? await modelSent(true)
          : vi.spyOn(TurnSendLedger.prototype, 'readFinalForAttempt').mockReturnValue({ messageId: 'om_card', deliveredAtMs: 1 } as any);
        try {
          if (how === 'sweep') await restartSweep(); else await settleTurnReplyCards(ds);
          expect(store().read(key())?.phase).toBe('working');
          expect(store().read(key())!.lastCard).toContain('处理中');
          await update({ kind: 'terminal', phase: end, ...(end === 'failed' ? { notice: 'follow-up broke' } : {}) });
          expect(store().read(key())?.phase).toBe(end);
          expect(patched().at(-1)).toContain(end === 'failed' ? '执行失败' : '已完成');
          if (option && end === 'failed') expect(patched().at(-1)).toContain('follow-up broke');
          expect(mocks.reply).not.toHaveBeenCalled();
        } finally { ledger.mockRestore(); }
      });

    it.each(['stopping', 'option off'])('does not complete it on that evidence alone when %s', async why => {
      await showCard(why === 'stopping');
      if (why === 'stopping') await update({ kind: 'phase', phase: 'stopping' });
      const ledger = await modelSent(why === 'stopping');
      try {
        await settleTurnReplyCards(ds);
        expect(store().read(key())?.phase).toBe(why === 'stopping' ? 'stopping' : 'working');
      } finally { ledger.mockRestore(); }
    });

    it('does not send again when the model sent the answer and the card id never came back', async () => {
      registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code', replyCardMode: 'unified', replyCardFinalAsNewMessageAfterMs: 0 });
      mocks.reply.mockRejectedValue(new Error('socket hang up'));
      await update({ kind: 'start' }).catch(() => {});
      expect(store().read(key())?.messageId).toBeUndefined();
      const ledger = await modelSent(true);
      mocks.reply.mockReset().mockResolvedValue({ code: 0, data: { message_id: 'om_duplicate' } });
      try {
        expect(await final(target)).toEqual({ owned: true, messageId: 'om_model' });
        expect(mocks.reply).not.toHaveBeenCalled();
        expect(mocks.create).not.toHaveBeenCalled();
      } finally { ledger.mockRestore(); }
    });

    it('does not turn a stopped turn into a completed one when its answer is replayed', async () => {
      await showCard(true);
      await final(target);
      await update({ kind: 'terminal', phase: 'cancelled' });
      const before = store().read(key())!.lastCard;
      await final(target);
      await restartSweep();
      expect(store().read(key())).toMatchObject({ phase: 'cancelled', lastCard: before });
    });

    it('answers on a card that was not sent yet, and a replay adds nothing', async () => {
      registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code', replyCardMode: 'unified', replyCardFinalAsNewMessageAfterMs: 0 });
      const answer = (await final(target)).messageId;
      expect(store().read(key())).toMatchObject({ messageId: answer, finalDelivered: true, finalText: 'answer' });
      expect(mocks.reply).toHaveBeenCalledOnce();
      ds.lastBridgeEmittedUuid = undefined;
      expect(await final(target)).toEqual({ owned: true, messageId: answer });
      expect(mocks.reply).toHaveBeenCalledOnce();
      expect(store().read(key())?.externalFinal).toBeUndefined();
    });

    it('sends an answer too big for one card as the attachment it would be without the option', async () => {
      await showCard(true);
      mocks.upload.mockReset().mockResolvedValue({ file_key: 'file_answer' });
      const long = '长'.repeat(20_000);
      const send = () => new Promise<any>(resolve => deliverFinalOutput(ds, {
        type: 'final_output', turnId: turn, content: long, lastUuid: 'output-long',
      }, 'fixture', 0, (owned, messageId) => resolve({ owned, messageId }), () => true, target));
      expect(await send()).toEqual({ owned: true, messageId: 'om_card' });
      expect(mocks.reply.mock.calls.map(call => call[0].data.msg_type)).toEqual(['file']);
      expect(mocks.upload).toHaveBeenCalledOnce();
      await update({ kind: 'terminal', phase: 'completed' });
      expect(store().read(key())).toMatchObject({ phase: 'completed', finalDelivered: true, finalText: long, overflowMessageId: 'om_sent' });
      expect(store().read(key())?.externalFinal).toBeUndefined();
      expect(patched().at(-1)).toContain('附件');
      ds.lastBridgeEmittedUuid = undefined;
      await send();
      expect(mocks.reply).toHaveBeenCalledOnce();
    });

    it('does not attach an answer the model already sent, however long', async () => {
      await showCard(true);
      mocks.upload.mockReset();
      await store().noteExternalFinal(key(), ds.chatId, true);
      await new Promise<void>(resolve => deliverFinalOutput(ds, {
        type: 'final_output', turnId: turn, content: '长'.repeat(20_000), lastUuid: 'output-long',
      }, 'fixture', 0, () => resolve(), () => true, target));
      expect(mocks.reply).not.toHaveBeenCalled();
      expect(mocks.upload).not.toHaveBeenCalled();
    });

    it('does not present long progress as the answer when that went out apart', async () => {
      await showCard(true);
      mocks.upload.mockReset();
      for (let i = 0; i < 5; i++) await update({ kind: 'progress', text: `${i}${'步'.repeat(600)}` });
      await final(target);
      await update({ kind: 'terminal', phase: 'completed' });
      expect(mocks.reply).toHaveBeenCalledOnce();
      expect(mocks.upload).not.toHaveBeenCalled();
      expect(store().read(key())).toMatchObject({ phase: 'completed', answerApart: true });
      expect(store().read(key())?.overflowMessageId).toBeUndefined();
      expect(store().read(key())!.lastCard).not.toContain('附件');
    });

    it('keeps editing the card when the option is off', async () => {
      await showCard(false);
      expect(await final(target)).toMatchObject({ owned: true, messageId: 'om_card' });
      expect(mocks.reply).not.toHaveBeenCalled();
      expect(store().read(key())).toMatchObject({ finalDelivered: true, finalText: 'answer' });
      expect(await final(target)).toMatchObject({ owned: true, messageId: 'om_card' });
      expect(mocks.reply).not.toHaveBeenCalled();
      expect(store().read(key())).not.toHaveProperty('externalFinalMessageId');
    });

    describe('with a wait', () => {
      const waitMs = 300_000;
      const askedAgo = (ms: number, k: object = key()) => {
        const path = join(store().directory, `${store().id(k as ReturnType<typeof key>)}.json`);
        writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), createdAtMs: Date.now() - ms }));
      };
      const configure = () => registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code', replyCardMode: 'unified', replyCardFinalAsNewMessageAfterMs: waitMs });

      it.each([
        { waited: waitMs - 60_000, apart: false },
        { waited: waitMs + 1, apart: true },
      ])('decides by how long the question has waited ($waited ms)', async ({ waited, apart }) => {
        await showCard(false);
        configure();
        askedAgo(waited);
        expect((await final(target)).messageId).toBe(apart ? 'om_sent' : 'om_card');
        expect(mocks.reply).toHaveBeenCalledTimes(apart ? 1 : 0);
        await update({ kind: 'terminal', phase: 'completed' });
        const record = store().read(key())!;
        if (apart) expect(record).toMatchObject({ phase: 'completed', externalFinal: true, answerApart: true });
        else expect(record).toMatchObject({ phase: 'completed', finalDelivered: true, finalText: 'answer' });
      });

      it('keeps the answer on the card when the wait passes only between two delivery attempts', async () => {
        await showCard(false);
        configure();
        askedAgo(waitMs - 60_000);
        mocks.patch.mockRejectedValueOnce(new Error('socket hang up')).mockImplementationOnce(async () => {
          askedAgo(waitMs + 1);
          throw new Error('socket hang up');
        });
        expect((await final(target)).messageId).toBe('om_card');
        expect(mocks.reply).not.toHaveBeenCalled();
      });

      it('sends the answer once as a new message when the card is past its edit window', async () => {
        await showCard(false);
        configure();
        mocks.patch.mockResolvedValue({ code: 230031, msg: 'message is expired for update' });
        expect((await final(target)).messageId).toBe('om_sent');
        expect(mocks.reply).toHaveBeenCalledOnce();
        expect(JSON.stringify(mocks.reply.mock.calls[0][0])).toContain('answer');
        expect(store().read(key())).toMatchObject({ externalFinal: true, externalFinalMessageId: 'om_sent' });
        await update({ kind: 'terminal', phase: 'completed' }).catch(() => {});
        expect(await final(target)).toEqual({ owned: true, messageId: 'om_sent' });
        expect(mocks.reply).toHaveBeenCalledOnce();
      }, 30_000);

      it('keeps the final pending when an expired-card reply follows an uncertain PATCH', async () => {
        await showCard(false);
        configure();
        let owned = true;
        let patches = 0;
        mocks.patch.mockImplementation(async () => {
          patches++;
          if (patches === 1) throw Object.assign(new Error('socket hang up after commit'), {
            isAxiosError: true, name: 'AxiosError',
          });
          // Stop after the provider retry has classified the failure; the record
          // itself must still prove that no apart release happened.
          if (patches === 2) owned = false;
          return { code: 230031, msg: 'message is expired for update' };
        });
        expect(await final(target, () => owned)).toEqual({ owned: false, messageId: undefined });
        expect(mocks.reply).not.toHaveBeenCalled();
        expect(store().read(key())).toMatchObject({
          finalText: 'answer', finalSource: 'bridge',
          pendingPatch: { final: true }, publishPending: true,
        });
        expect(store().read(key())?.externalFinal).toBeUndefined();
        expect(store().read(key())?.answerApart).toBeUndefined();

        // A later invocation has no WeakSet/error history from the first one.
        // Its persisted final PATCH must independently prevent the apart release.
        owned = true;
        patches = 0;
        mocks.patch.mockImplementation(async () => {
          patches++;
          if (patches === 1) owned = false;
          return { code: 230031, msg: 'message is expired for update' };
        });
        expect(await final(target, () => owned)).toEqual({ owned: false, messageId: undefined });
        expect(mocks.reply).not.toHaveBeenCalled();
        expect(store().read(key())).toMatchObject({ finalText: 'answer', pendingPatch: { final: true } });
        expect(store().read(key())?.answerApart).toBeUndefined();
      }, 30_000);

      it('rechecks durable final uncertainty when its pre-lock snapshot is stale', async () => {
        await showCard(false);
        configure();
        const originalUpdate = TurnReplyCardStore.prototype.update;
        let holdA = true;
        let notifyA!: () => void;
        let releaseA!: () => void;
        const aAtGate = new Promise<void>(resolve => { notifyA = resolve; });
        const aRelease = new Promise<void>(resolve => { releaseA = resolve; });
        let owned = true;
        TurnReplyCardStore.prototype.update = async function (k, event, transport) {
          if (holdA && typeof event === 'object' && event.kind === 'final') {
            holdA = false;
            notifyA();
            await aRelease;
          }
          return originalUpdate.call(this, k, event, transport);
        };
        try {
          const pendingA = final(target, () => owned);
          await aAtGate;
          const card = JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'answer' }] } });
          await originalUpdate.call(store(), key(), {
            kind: 'final', text: 'answer', card, source: 'bridge',
          }, {
            beforeEffect: () => {}, isWithdrawn: () => false,
            send: async () => { throw new Error('unexpected create'); }, render: record => record.finalCard!,
            patch: async () => { throw Object.assign(new Error('B committed but ACK was lost'), {
              isAxiosError: true, name: 'AxiosError',
            }); },
          }).catch(() => {});
          expect(store().read(key())?.pendingPatch?.final).toBe(true);
          // A took its initial snapshot before B wrote pendingPatch. Expire A's
          // current PATCH, then revoke ownership to stop unrelated outer retries.
          mocks.patch.mockImplementation(async () => {
            owned = false;
            return { code: 230031, msg: 'message is expired for update' };
          });
          releaseA();
          expect(await pendingA).toEqual({ owned: false, messageId: undefined });
          expect(mocks.reply).not.toHaveBeenCalled();
          expect(store().read(key())).toMatchObject({ finalText: 'answer', finalPatchMayHaveCommitted: true });
          expect(store().read(key())?.answerApart).toBeUndefined();
        } finally {
          releaseA();
          TurnReplyCardStore.prototype.update = originalUpdate;
        }
      }, 30_000);

      it('leaves only the attachment when an oversize answer meets a card past its edit window', async () => {
        await showCard(false);
        configure();
        mocks.upload.mockReset().mockResolvedValue({ file_key: 'file_answer' });
        mocks.patch.mockResolvedValue({ code: 230031, msg: 'message is expired for update' });
        expect(await new Promise(resolve => deliverFinalOutput(ds, {
          type: 'final_output', turnId: turn, content: '长'.repeat(20_000), lastUuid: 'output-long',
        }, 'fixture', 0, (owned, messageId) => resolve({ owned, messageId }), () => true, target))).toEqual({ owned: true, messageId: 'om_sent' });
        expect(mocks.reply.mock.calls.map(call => call[0].data.msg_type)).toEqual(['file']);
        expect(ds.turnTerminalCarriers!.get(turn)).toMatchObject({ messageId: 'om_sent', kind: 'non_patchable' });
        expect(store().read(key())).toMatchObject({ externalFinal: true, externalFinalMessageId: 'om_sent' });
        expect(store().read(key())?.overflowMessageId).toBeUndefined();
      }, 30_000);

      it('does not take an earlier answer\'s attachment for this one', async () => {
        await showCard(false);
        configure();
        const path = join(store().directory, `${store().id(key())}.json`);
        writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), finalText: 'an earlier, longer answer', overflowMessageId: 'om_earlier_file' }));
        mocks.patch.mockResolvedValue({ code: 230031, msg: 'message is expired for update' });
        expect((await final(target)).messageId).toBe('om_sent');
        expect(mocks.reply.mock.calls.map(call => call[0].data.msg_type)).toEqual(['interactive']);
      }, 30_000);

      it('is not confused by a clock that moved back', async () => {
        await showCard(true);
        askedAgo(-60_000);
        expect((await final(target)).messageId).toBe('om_sent');
      });

      it('falls back to one plain-text message when the card content is refused', async () => {
        await showCard(false);
        configure();
        mocks.patch.mockResolvedValueOnce({ code: 230099, msg: 'Failed to create card content' });
        expect((await final(target)).messageId).toBe('om_sent');
        expect(mocks.reply.mock.calls.map(call => call[0].data.msg_type)).toEqual(['text']);
        expect(store().read(key())).toMatchObject({ externalFinal: true });
        expect(store().read(key())?.finalCard).toBeUndefined();
      });

      it('counts from the question, not from a later dispatch retry with its own record', async () => {
        await showCard(false);
        configure();
        askedAgo(waitMs + 1);
        const retry = { ...key(), dispatchAttempt: 2 };
        await store().prepare(retry, { mode: 'unified', chatId: ds.chatId, rootId: 'oc_source' });
        expect(store().answerOverdue(retry, waitMs)).toBe(true);
        expect(store().answerOverdue({ ...key(), turnId: 'om_turn_next' }, waitMs)).toBe(false);
        askedAgo(0);
        expect(store().answerOverdue(retry, waitMs)).toBe(false);
      });
    });

    it('still explains a failure that follows an answer sent apart', async () => {
      await showCard(true);
      await final(target);
      await update({ kind: 'terminal', phase: 'failed', notice: 'The model stopped unexpectedly' });
      const elements = JSON.parse(store().read(key())!.lastCard!).body.elements as any[];
      expect(elements.find(e => e.element_id === 'botmux_turn_progress_0')?.content).toContain('The model stopped unexpectedly');
    });

    it('reuses an answer sent apart after the option is removed', async () => {
      await showCard(true);
      expect((await final(target)).messageId).toBe('om_sent');
      registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code', replyCardMode: 'unified' });
      ds.lastBridgeEmittedUuid = undefined;
      expect(await final(target)).toEqual({ owned: true, messageId: 'om_sent' });
      expect(mocks.reply).toHaveBeenCalledOnce();
      expect(store().read(key())?.finalCard).toBeUndefined();
    });

    it('does not send another message when it cannot tell which one carries the answer', async () => {
      await showCard(true);
      await store().noteExternalFinal(key(), ds.chatId, true);
      const path = join(store().directory, `${store().id(key())}.json`);
      const { messageId: _shown, ...record } = JSON.parse(readFileSync(path, 'utf8'));
      writeFileSync(path, JSON.stringify({ ...record, pendingCreate: { content: record.lastCard, atMs: Date.now() } }));
      const ledger = vi.spyOn(TurnSendLedger.prototype, 'readFinalForAttempt').mockImplementation(() => { throw new Error('ledger unreadable'); });
      try {
        await final(target);
        // Only the unconfirmed card itself is retried, under its original idempotency key.
        expect(mocks.reply.mock.calls.map(call => call[0].data.uuid)).toEqual([`brc_${store().id(key())}`]);
      } finally { ledger.mockRestore(); }
    });

    it('keeps a failure notice on the card', async () => {
      await showCard(true);
      const result = await new Promise<string | undefined>(resolve => deliverFinalOutput(ds, {
        type: 'final_output', turnId: turn, content: 'provider failed', lastUuid: 'output-failed', turnFailed: true,
      }, 'fixture', 0, (_owned, messageId) => resolve(messageId), () => true, target));
      expect(result).toBe('om_card');
      expect(mocks.reply).not.toHaveBeenCalled();
      expect(store().read(key())?.externalFinal).toBeUndefined();
    });
  });

  it('preserves the original explicit final instead of the subsequent transcript', async () => {
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code',
      turnResults: { enabled: true }, replyCardMode: 'unified' });
    const target = { mode: 'thread' as const, rootMessageId: 'om_source' };
    await updateTurnReplyCard(ds, 'om_turn_old', {
      kind: 'final', text: 'already delivered final', card: '{"schema":"2.0","body":{"elements":[{"tag":"markdown","content":"already delivered final"}]}}', source: 'explicit',
    }, (body, type, uuid) => sessionReply('oc_source', body, type, APP, 'om_turn_old', { uuid, sourceSessionId: ds.session.sessionId, replyTarget: target }));
    observeTurnResultTerminal(ds, { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_turn_old', status: 'completed' }, 1);
    const beforeFallback = getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old');
    expect(beforeFallback?.status).toBe('not_ready');
    await final(target, () => true, 'different transcript');
    const lookup = getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old');
    expect(lookup?.status === 'ready' && lookup.result.output).toEqual({ status: 'unavailable', reason: 'explicit_publication_unproven' });
    expect(lookup?.status === 'ready' && lookup.result.deliveries[0].status).toBe('unknown');
  });

  it('collects an acknowledged explicit record from another sender only after the native terminal', async () => {
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code',
      turnResults: { enabled: true }, replyCardMode: 'unified' });
    const store = new TurnReplyCardStore(config.session.dataDir);
    const key = { larkAppId: APP, sessionId: ds.session.sessionId, turnId: 'om_turn_old' };
    await store.prepare(key, { mode: 'unified', chatId: ds.chatId, rootId: ds.chatId });
    await store.update(key, { kind: 'final', text: 'explicit sender final', source: 'explicit',
      card: '{"schema":"2.0","body":{"elements":[{"tag":"markdown","content":"explicit sender final"}]}}' }, {
      beforeEffect: () => {}, render: record => record.finalCard!, send: async () => 'om_explicit',
      patch: async () => {}, isWithdrawn: () => false,
    });
    expect(getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old').status).toBe('not_found');
    observeTurnResultTerminal(ds, { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_turn_old', status: 'completed' }, 1);
    const lookup = getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old');
    expect(lookup?.status).toBe('not_ready');
  });

  it.each(['local-headless-example', 'trg_http', 'om_settled_http'])('does not classify %s as an ordinary IM input', turnId => {
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code',
      turnResults: { enabled: true }, replyCardMode: 'legacy' });
    ds.session.turnReplyContexts = { [turnId]: { target: { mode: 'thread', rootMessageId: 'om_source' } } };
    if (turnId === 'om_settled_http') ds.settledHttpTerminalTurns = new Set([turnId]);
    observeTurnResultTerminal(ds, { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId,
      status: 'completed', outputDisposition: 'nothing_to_send' }, 1);
    expect(getTurnResultRuntime()?.read(APP, ds.session.sessionId, turnId)).toEqual({ status: 'not_found' });
  });

  it('does not treat a synthetic message-shaped turn with a reply context as IM admission', () => {
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code',
      turnResults: { enabled: true }, replyCardMode: 'legacy' });
    ds.session.turnReplyContexts = { om_synthetic: { target: { mode: 'thread', rootMessageId: 'om_source' } } };
    observeTurnResultTerminal(ds, { type: 'turn_terminal', sessionId: ds.session.sessionId,
      turnId: 'om_synthetic', status: 'completed', outputDisposition: 'nothing_to_send' }, 1);
    expect(getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_synthetic')).toEqual({ status: 'not_found' });
  });

  it('does not import an earlier explicit publication under a newer worker generation', async () => {
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code',
      turnResults: { enabled: true }, replyCardMode: 'unified' });
    const store = new TurnReplyCardStore(config.session.dataDir);
    const key = { larkAppId: APP, sessionId: ds.session.sessionId, turnId: 'om_turn_old' };
    await store.prepare(key, { mode: 'unified', chatId: ds.chatId, rootId: 'om_source' });
    await store.update(key, { kind: 'final', text: 'previous generation result', source: 'explicit',
      card: '{"schema":"2.0","body":{"elements":[{"tag":"markdown","content":"previous generation result"}]}}' }, {
      beforeEffect: () => {}, render: record => record.finalCard!, send: async () => 'om_previous',
      patch: async () => {}, isWithdrawn: () => false,
    });
    ds.workerGeneration = 2;
    ds.session.workerGeneration = 2;
    delete ds.session.turnReplyContexts;
    observeTurnResultTerminal(ds, { type: 'turn_terminal', sessionId: ds.session.sessionId,
      turnId: 'om_turn_old', status: 'completed' }, 2);
    expect(getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old')).toEqual({ status: 'not_found' });
  });

  it('does not export a cached bridge publication as newly acknowledged by the current generation', async () => {
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code',
      turnResults: { enabled: true }, replyCardMode: 'unified' });
    const store = new TurnReplyCardStore(config.session.dataDir);
    const key = { larkAppId: APP, sessionId: ds.session.sessionId, turnId: 'om_turn_old' };
    await store.prepare(key, { mode: 'unified', chatId: ds.chatId, rootId: ds.chatId });
    await store.update(key, { kind: 'final', text: 'answer', source: 'bridge',
      card: '{"schema":"2.0","body":{"elements":[{"tag":"markdown","content":"answer"}]}}' }, {
      beforeEffect: () => {}, render: record => record.finalCard!, send: async () => 'om_cached',
      patch: async () => {}, isWithdrawn: () => false,
    });
    observeTurnResultTerminal(ds, { type: 'turn_terminal', sessionId: ds.session.sessionId,
      turnId: 'om_turn_old', status: 'completed' }, 1);
    await final({ mode: 'thread', rootMessageId: 'om_source' });
    const lookup = getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old');
    expect(lookup?.status === 'ready' && lookup.result.output.status).toBe('unavailable');
    expect(lookup?.status === 'ready' && lookup.result.deliveries[0].status).toBe('unknown');
  });

  it('retains the acknowledged overflow when the final primary write remains unknown', async () => {
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code',
      turnResults: { enabled: true }, replyCardMode: 'unified' });
    mocks.upload.mockResolvedValue({ file_key: 'file_result' });
    mocks.reply.mockImplementation(async input => {
      if (input.data.msg_type === 'file') return { code: 0, data: { message_id: 'om_overflow' } };
      throw new TopicSendError('TOPIC_SEND_BLOCKED', 'unknown primary response');
    });
    observeTurnResultTerminal(ds, { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_turn_old', status: 'completed' }, 1);
    {
      await final({ mode: 'thread', rootMessageId: 'om_source' }, () => true, '完整答复'.repeat(20000));
      const lookup = getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old');
      expect(lookup?.status === 'ready' && lookup.result.output.status).toBe('unavailable');
      expect(lookup?.status === 'ready' && lookup.result.deliveries[0]).toMatchObject({
        status: 'partial', messages: [{ kind: 'attachment', messageId: 'om_overflow' }],
      });
    }
  });

  it('returns the complete long answer and the actual independent overflow attachment', async () => {
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code',
      turnResults: { enabled: true }, replyCardMode: 'unified' });
    mocks.upload.mockResolvedValue({ file_key: 'file_result' });
    mocks.reply.mockImplementation(async input => ({ code: 0, data: { message_id: input.data.msg_type === 'file' ? 'om_overflow' : 'om_sent' } }));
    const answer = '完整结果与证据'.repeat(6000);
    observeTurnResultTerminal(ds, { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_turn_old', status: 'completed' }, 1);
    await final({ mode: 'thread', rootMessageId: 'om_source' }, () => true, answer);
    const lookup = getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old');
    expect(lookup?.status === 'ready' && lookup.result.output.content).toBe(answer);
    expect(lookup?.status === 'ready' && lookup.result.deliveries[0].messages).toEqual([
      { kind: 'primary', messageId: 'om_sent' }, { kind: 'attachment', messageId: 'om_overflow' },
    ]);
  });

  it.each(['vc', 'isolated', 'adopted'])('does not collect a final for %s mode', async mode => {
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code',
      turnResults: { enabled: true }, replyCardMode: 'legacy', ...(mode === 'isolated' ? { readIsolation: true } : {}) });
    if (mode === 'vc') ds.session.vcMeetingReceiver = {} as never;
    if (mode === 'adopted') ds.adoptedFrom = 'fixture';
    observeTurnResultTerminal(ds, { type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_turn_old', status: 'completed' }, 1);
    expect(getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old')).toEqual({ status: 'not_found' });
  });
  it.each(['terminal', 'delivery'])('returns exact ordinary final facts with %s first', async first => {
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code',
      turnResults: { enabled: true }, replyCardMode: 'legacy' });
    const terminal = () => observeTurnResultTerminal(ds, {
      type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_turn_old',
      status: 'completed', completedAtMs: 1791849600000, durationMs: 1200,
    }, 1);
    if (first === 'terminal') terminal();
    await final({ mode: 'thread', rootMessageId: 'om_source' });
    if (first === 'delivery') terminal();
    const lookup = getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old');
    expect(lookup?.status).toBe('ready');
    if (lookup?.status !== 'ready') throw new Error('Expected ready result');
    expect(lookup.result.output).toEqual({ status: 'available', format: 'markdown', source: 'transcript', content: 'answer' });
    expect(lookup.result.deliveries).toEqual([{
      channel: 'im', status: 'delivered', platform: 'lark', chatId: 'oc_source', parentMessageId: 'om_source',
      messages: [{ kind: 'primary', messageId: 'om_sent' }],
    }]);
  });

  it('does not reinterpret an unavailable target as successful delivery', async () => {
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code',
      turnResults: { enabled: true }, topicUnavailablePolicy: 'stop', replyCardMode: 'legacy' });
    observeTurnResultTerminal(ds, { type: 'turn_terminal', sessionId: ds.session.sessionId,
      turnId: 'om_turn_old', status: 'completed' }, 1);
    unavailable = true;
    await final({ mode: 'thread', rootMessageId: 'om_source' });
    const lookup = getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old');
    expect(lookup?.status === 'ready' && lookup.result.deliveries[0].status).toBe('failed');
    expect(lookup?.status === 'ready' && lookup.result.deliveries[0].messages).toEqual([]);
  });
  it.each(['thread', 'quote'] as const)('blocks the withdrawn frozen %s target without changing destination', async mode => {
    unavailable = true;
    const result = await final({ mode, rootMessageId: 'om_source' });
    expect(result).toEqual({ owned: false, messageId: undefined });
    expect(mocks.reply).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(ds.lastBridgeEmittedUuid).toBeUndefined();
    expect(ds.session.status).toBe('active');
  }, 30000);

  it.each(['thread', 'quote'] as const)('preserves an available frozen %s target despite a newer live turn', async mode => {
    expect(await final({ mode, rootMessageId: 'om_source' })).toMatchObject({ owned: true, messageId: 'om_sent' });
    expect(mocks.reply).toHaveBeenCalledOnce();
    expect(mocks.reply.mock.calls[0][0]).toMatchObject({
      path: { message_id: 'om_source' },
      data: mode === 'thread' ? { reply_in_thread: true } : {},
    });
    if (mode === 'quote') expect(mocks.reply.mock.calls[0][0].data.reply_in_thread).toBeUndefined();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('rechecks the original target after provider throttling instead of using the new live target', async () => {
    mocks.reply.mockImplementationOnce(async () => {
      unavailable = true;
      ds.currentReplyTarget = { turnId: 'turn-newer', rootMessageId: 'om_newer' };
      throw { isAxiosError: true, response: { status: 429 } };
    });
    expect(await final({ mode: 'thread', rootMessageId: 'om_source' })).toMatchObject({ owned: false });
    expect(mocks.reply).toHaveBeenCalledOnce();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.request.mock.calls.every(([r]) => r.url.endsWith('/om_source'))).toBe(true);
  }, 30000);

  it('freezes the ordinary final target before a daemon retry outlives its turn record', async () => {
    ds.currentReplyTarget = { turnId: 'om_turn_old', rootMessageId: 'om_source' };
    mocks.reply.mockImplementationOnce(async () => {
      unavailable = true;
      ds.currentReplyTarget = { turnId: 'turn-new', rootMessageId: 'om_new' };
      throw new Error('temporary connection failure');
    });
    expect(await final()).toMatchObject({ owned: false });
    expect(mocks.reply).toHaveBeenCalledOnce();
    expect(mocks.create).not.toHaveBeenCalled();
  }, 30000);


  it.each(['lookup', 'retry'])('rechecks worker ownership before the final reply after %s', async timing => {
    let owns = true;
    const read = mocks.request.getMockImplementation()!;
    if (timing === 'lookup') {
      mocks.request.mockImplementationOnce(async input => { const result = await read(input); owns = false; return result; });
    } else {
      mocks.reply.mockImplementationOnce(async () => {
        owns = false;
        throw { isAxiosError: true, response: { status: 429 } };
      });
    }
    await final({ mode: 'thread', rootMessageId: 'om_source' }, () => owns);
    expect(mocks.reply).toHaveBeenCalledTimes(timing === 'retry' ? 1 : 0);
    expect(mocks.create).not.toHaveBeenCalled();
    expect(ds.lastBridgeEmittedUuid).toBeUndefined();
  });

  it.each(['lookup', 'retry'])('rechecks worker ownership before patching an existing reply after %s', async timing => {
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code',
      topicUnavailablePolicy: 'stop', replyCardMode: 'unified' });
    let owns = true;
    const target = { mode: 'thread' as const, rootMessageId: 'om_source' };
    await updateTurnReplyCard(ds, 'om_turn_old', { kind: 'progress', text: 'Working' }, (body, type, uuid) =>
      sessionReply('oc_source', body, type, APP, 'om_turn_old', {
        uuid, sourceSessionId: ds.session.sessionId, replyTarget: target,
      }), { owns: () => owns, forceVisible: true });
    expect(mocks.reply).toHaveBeenCalledOnce();
    mocks.reply.mockClear(); mocks.patch.mockClear(); mocks.request.mockClear();
    const read = mocks.request.getMockImplementation()!;
    if (timing === 'lookup') {
      mocks.request.mockImplementationOnce(async input => { const result = await read(input); owns = false; return result; });
    } else {
      mocks.patch.mockImplementationOnce(async () => {
        owns = false;
        throw { isAxiosError: true, response: { status: 429 } };
      });
    }
    await final(target, () => owns);
    expect(mocks.patch).toHaveBeenCalledTimes(timing === 'retry' ? 1 : 0);
    expect(mocks.reply).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it('keeps an explicitly unthreaded final at the chat level', async () => {
    unavailable = true;
    expect(await final({ mode: 'plain', chatId: 'oc_source' })).toMatchObject({ owned: true });
    expect(mocks.create).toHaveBeenCalledOnce();
    expect(mocks.reply).not.toHaveBeenCalled();
    expect(mocks.request.mock.calls.filter(([r]) => r.url.includes('/im/v1/messages/'))).toHaveLength(0);
  });
});

it.each([1, 2])('completion during topic lookup %s prevents an automatic duplicate', async lookupNumber => {
  vi.useFakeTimers({ toFake: ['Date'] });
  let entered!: () => void;
  let release!: () => void;
  const seen = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const previous = mocks.request.getMockImplementation()!;
  let lookups = 0;
  mocks.request.mockImplementation(async request => {
    if (request.method === 'GET' && request.url.includes('/im/v1/messages/') && ++lookups === lookupNumber) {
      entered(); await gate;
    }
    return previous(request);
  });
  try {
    const pending = final(undefined, () => true, 'SYNTHETIC_RACE_DUPLICATE');
    await seen;
    vi.setSystemTime(new Date(Date.now() + 30_000));
    const store = new ProtectedResultStore(config.session.dataDir);
    const context = { appId: APP, pluginId: 'reference-reporter', sessionId: ds.session.sessionId,
      turnId: 'om_turn_old', ownerUnionId: 'on_owner', chatId: ds.chatId };
    store.begin(context, 'lookup_race', 'a'.repeat(64));
    store.update(context, 'lookup_race', { message: { messageId: 'om_already_completed', kind: 'primary' } });
    store.update(context, 'lookup_race', { status: 'delivered' });
    release();
    expect(await pending).toEqual({ owned: true, messageId: 'om_already_completed' });
    expect(mocks.reply).not.toHaveBeenCalled();
  } finally { release(); vi.useRealTimers(); }
}, 15_000);

it.each(['send', 'reply'] as const)('restored durable %s checks exact protected scope at provider boundary', async method => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    for (const mode of ['completed', 'ordinary', 'auxiliary', 'pending', 'unknown', 'other-session', 'other-turn'] as const) {
      mocks.create.mockClear(); mocks.reply.mockClear();
      const store = new ProtectedResultStore(config.session.dataDir);
      const turn = `om_restore_${method}_${mode}`;
      const context = { appId: APP, pluginId: 'reference-reporter', sessionId: ds.session.sessionId,
        turnId: turn, ownerUnionId: 'on_owner', chatId: ds.chatId,
        ...(mode === 'auxiliary' ? { responseKind: 'auxiliary' as const } : {}) };
      store.begin(context, `restore_${mode}`, 'b'.repeat(64));
      store.update(context, `restore_${mode}`, { message: { messageId: 'om_restored_protected', kind: 'primary' } });
      const hookContext = { sessionId: mode === 'other-session' ? 'different_session' : ds.session.sessionId,
        turnId: mode === 'other-turn' ? 'om_different_turn' : turn, ...(mode !== 'ordinary' ? { protectedFinal: true } : {}) };
      const wire = durableLarkOutboxMessage({ messageId: `outbox_${method}_${mode}`, sessionKey: ds.session.sessionId,
        larkAppId: APP, target: method === 'send' ? { kind: 'send', chatId: ds.chatId }
          : { kind: 'reply', messageId: 'om_source', replyInThread: true }, content: 'SYNTHETIC_RESTORED_BODY',
        providerUuid: `restore_${method}_${mode}`, hookContext });
      const restored = { ...JSON.parse(JSON.stringify(wire)), state: 'attempting', originEpoch: 1, attempts: 2, updatedAt: Date.now() };
      const attempt = { record: restored, workerId: 'fixture_worker', claimEpoch: 2, claimUntil: Date.now() + 60_000, attempt: 2 };
      const result = await deliverDurableLarkOutbox(restored, { attempt, signal: new AbortController().signal },
        { sendMessage, replyMessage }, { beforeEffect: async () => {
          await Promise.resolve(); vi.setSystemTime(new Date(Date.now() + 1000));
          store.update(context, `restore_${mode}`, { status: mode === 'pending' ? 'pending' : mode === 'unknown' ? 'unknown' : 'delivered' });
        } });
      if (mode === 'pending' || mode === 'unknown') {
        expect(result).toEqual({ kind: 'ambiguous', error: 'protected_final_delivery_uncertain' });
        expect(mocks.create).not.toHaveBeenCalled(); expect(mocks.reply).not.toHaveBeenCalled();
        continue;
      }
      expect(result.kind).toBe('delivered');
      if (result.kind !== 'delivered') throw new Error('Expected durable receipt');
      expect(result.receipt.providerMessageId).toBe(mode === 'completed' ? 'om_restored_protected' : 'om_sent');
      expect(mocks.create.mock.calls.length + mocks.reply.mock.calls.length).toBe(mode === 'completed' ? 0 : 1);
    }
  } finally { vi.useRealTimers(); }
}, 20_000);

it.each(['pending', 'unknown'] as const)('durable outbox rechecks a cross-turn uncertain retry at the provider boundary (%s)', async status => {
  const store = new ProtectedResultStore(config.session.dataDir);
  const original = { appId: APP, pluginId: 'data-mcp', sessionId: ds.session.sessionId,
    turnId: 'om_durable_original', ownerUnionId: 'on_owner', chatId: ds.chatId };
  store.begin(original, `durable_cross_turn_${status}`, 'c'.repeat(64));
  store.update(original, `durable_cross_turn_${status}`, { status });
  const turnId = `om_durable_retry_${status}`;
  const wire = durableLarkOutboxMessage({ messageId: `outbox_cross_${status}`, sessionKey: ds.session.sessionId,
    larkAppId: APP, target: { kind: 'send', chatId: ds.chatId }, content: 'SYNTHETIC_DURABLE_CROSS_TURN',
    providerUuid: `durable_cross_${status}`, hookContext: { sessionId: ds.session.sessionId, turnId, protectedFinal: true } });
  const restored = { ...JSON.parse(JSON.stringify(wire)), state: 'attempting', originEpoch: 1, attempts: 2, updatedAt: Date.now() };
  const attempt = { record: restored, workerId: 'fixture_worker', claimEpoch: 2, claimUntil: Date.now() + 60_000, attempt: 2 };
  const result = await deliverDurableLarkOutbox(restored, { attempt, signal: new AbortController().signal },
    { sendMessage, replyMessage }, { beforeEffect: async () => {
      expect(store.begin({ ...original, turnId }, `durable_cross_turn_${status}`, 'c'.repeat(64)).created).toBe(false);
    } });
  expect(result).toEqual({ kind: 'ambiguous', error: 'protected_final_delivery_uncertain' });
  expect(mocks.create).not.toHaveBeenCalled(); expect(mocks.reply).not.toHaveBeenCalled();
});

describe('explicit reply evidence at the real worker handler', () => {
  async function prepareAmbiguousLegacyScheduledOrigin() {
    sessionStore.init(APP);
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'antigravity',
      turnResults: { enabled: true }, replyCardMode: 'legacy' });
    ds.session.cliId = 'antigravity';
    ds.session.workerGeneration = 1;
    ds.workerGeneration = 1;
    setTurnResultRuntime(createTurnResultRuntime({
      store: new TurnResultStore(), enabled: () => true, eligible: () => true, owns: () => true,
    }));
    const worker = Object.assign(new EventEmitter(), { pid: process.pid, connected: true,
      send: vi.fn(), stdout: new EventEmitter(), stderr: new EventEmitter(), killed: false, kill: () => true });
    ds.worker = worker as never;
    __testOnly_setupWorkerHandlers(ds, worker, undefined, 1);
    for (const dispatchAttempt of [1, 2]) {
      worker.emit('message', { type: 'turn_terminal', sessionId: ds.session.sessionId,
        turnId: 'om_turn_old', dispatchAttempt, status: 'completed', outputDisposition: 'scheduled_wait' });
    }
    await waitFor(() => ds.session.scheduledWaitTurns?.om_turn_old?.dispatchAttempt === 2);
    // A legacy wait has no reliable attempt, while replay left two candidates.
    ds.scheduledWaitTurns = undefined;
    ds.session.scheduledWaitTurns = { om_turn_old: { updatedAtMs: Date.now() } };
    return worker;
  }

  function expectAmbiguousOriginPreserved() {
    expect(getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old')).toEqual({ status: 'not_found' });
    expect(getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old', 1)).toMatchObject({ status: 'not_ready' });
    expect(getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old', 2)).toMatchObject({ status: 'not_ready' });
    expect(ds.session.scheduledWaitTurns?.om_turn_old).toBeDefined();
  }

  function recoveryHandler(turnId: string) {
    const store = new RecoveryOutcomeStore(join(home, 'recovery-outcomes'));
    const record = store.prepare({ appId: APP, sourceSessionId: ds.session.sessionId,
      failedTurnId: 'om_failed', failedAt: '2026-12-01T00:00:00Z', originalTurnId: 'om_failed',
      requestId: `request-${turnId}`, turnId, silent: false });
    store.target(record.id, ds.session.sessionId);
    ds.session.failedTurnRecovery = { resultId: record.id, recoveryLogicalTurnId: turnId, recoveryAttempt: 0,
      originalTurnId: 'om_failed', turnId,
      caller: { requestLarkAppId: APP, requestUserOpenId: 'ou_requester', senderType: 'user' } };
    __testOnly_setRecoveryOutcomeStore(store);
    const ref = store.find(APP, ds.session.sessionId, turnId, 1)!;
    store.terminal(ref, { status: 'completed' });
    const worker = Object.assign(new EventEmitter(), { pid: process.pid, connected: true,
      send: vi.fn(), stdout: new EventEmitter(), stderr: new EventEmitter(), killed: false, kill: () => true });
    ds.worker = worker as never;
    __testOnly_setupWorkerHandlers(ds, worker, undefined, 1);
    return { worker, store, record, ref, stage: () => recoveryStage(store.read(record.id)!) };
  }

  it('does not settle the source recovery for a detoured final, but accepts an own-thread final', () => {
    const h = recoveryHandler('bmx-recovery-detour');
    h.worker.emit('message', {
      type: 'explicit_reply_observed', turnId: 'bmx-recovery-detour', messageId: 'om_detoured',
      responseKind: 'final', terminalCarrier: 'standard_reply_card', attachmentsExpected: 0,
      deliveryKind: 'detoured_send', targetChatId: 'oc_other', targetRootMessageId: 'om_other',
      targetSessionId: ds.session.sessionId,
      deliveryReceipt: { status: 'delivered', messages: [{ messageId: 'om_detoured', kind: 'primary' }] },
    });
    expect(h.stage()).toBe('delivery_pending');
    expect(h.store.read(h.record.id)?.fullyDelivered).not.toBe(true);
    h.worker.emit('message', {
      type: 'explicit_reply_observed', turnId: 'bmx-recovery-detour', messageId: 'om_own',
      responseKind: 'final', terminalCarrier: 'standard_reply_card', attachmentsExpected: 0,
      deliveryKind: 'current_session_send', targetChatId: ds.chatId,
      targetRootMessageId: ds.session.rootMessageId, targetSessionId: ds.session.sessionId,
      deliveryReceipt: { status: 'delivered', messages: [{ messageId: 'om_own', kind: 'primary' }] },
    });
    expect(h.stage()).toBe('delivered');
  });

  it('fails closed for replay markers without attachment evidence and accepts later partial facts', () => {
    const h = recoveryHandler('bmx-recovery-replay');
    h.worker.emit('message', {
      type: 'explicit_reply_observed', turnId: 'bmx-recovery-replay', messageId: 'om_replayed',
      responseKind: 'final', terminalCarrier: 'standard_reply_card',
    });
    expect(h.stage()).toBe('needs_review');
    expect(h.store.read(h.record.id)?.fullyDelivered).not.toBe(true);
    h.worker.emit('message', {
      type: 'explicit_reply_observed', turnId: 'bmx-recovery-replay', messageId: 'om_replayed',
      responseKind: 'final', attachmentsExpected: 1,
      deliveryReceipt: { status: 'partial', messages: [
        { messageId: 'om_replayed', kind: 'primary' }, { messageId: 'om_file', kind: 'attachment' },
      ] },
    });
    expect(h.stage()).toBe('delivery_pending');
    expect(h.store.read(h.record.id)?.fullyDelivered).not.toBe(true);
    expect(h.store.read(h.record.id)).toMatchObject({
      reply: { status: 'delivered', messageIds: ['om_replayed'] },
      attachments: { status: 'partial', messageIds: ['om_file'] },
    });
    h.worker.emit('message', {
      type: 'explicit_reply_observed', turnId: 'bmx-recovery-replay', messageId: 'om_replayed',
      responseKind: 'final', attachmentsExpected: 1,
      deliveryReceipt: { status: 'delivered', messages: [
        { messageId: 'om_replayed', kind: 'primary' }, { messageId: 'om_file', kind: 'attachment' },
      ] },
    });
    expect(h.stage()).toBe('delivered');
  });

  it.each([undefined, 1])('joins explicit delivery and terminal under the same result identity (attempt=%s)', dispatchAttempt => {
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code',
      turnResults: { enabled: true }, replyCardMode: 'legacy' });
    const store = new TurnResultStore();
    setTurnResultRuntime(createTurnResultRuntime({ store, enabled: () => true, eligible: () => true, owns: () => true }));
    const worker = Object.assign(new EventEmitter(), { pid: process.pid, connected: true,
      send: vi.fn(), stdout: new EventEmitter(), stderr: new EventEmitter(), killed: false, kill: () => true });
    ds.worker = worker as never;
    __testOnly_setupWorkerHandlers(ds, worker, undefined, 1);
    worker.emit('message', {
      type: 'explicit_reply_observed', turnId: 'om_turn_old',
      ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}),
      messageId: 'om_attempt_reply', responseKind: 'final', attachmentsExpected: 0,
      deliveryReceipt: { status: 'delivered', messages: [{ messageId: 'om_attempt_reply', kind: 'primary' }] },
    });
    observeTurnResultTerminal(ds, { type: 'turn_terminal', sessionId: ds.session.sessionId,
      turnId: 'om_turn_old', status: 'completed', ...(dispatchAttempt !== undefined ? { dispatchAttempt } : {}) }, 1);
    expect(getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old', dispatchAttempt)).toMatchObject({
      status: 'ready', result: { execution: { status: 'completed' }, deliveries: [
        { status: 'delivered', messages: [{ messageId: 'om_attempt_reply', kind: 'primary' }] },
      ] },
    });
  });

  it('closes original om_* TurnResult and pendingAckReactions exactly once when anchored scheduled-* final_output lands after scheduled_wait', async () => {
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'antigravity',
      turnResults: { enabled: true }, replyCardMode: 'legacy' });
    ds.session.cliId = 'antigravity';
    ds.session.workerGeneration = 1;
    ds.pendingAckReactions = [{ messageId: 'om_turn_old', turnId: 'om_turn_old', reactionId: 'rx_hand' }];
    const store = new TurnResultStore();
    setTurnResultRuntime(createTurnResultRuntime({ store, enabled: () => true, eligible: () => true, owns: () => true }));
    const worker = Object.assign(new EventEmitter(), { pid: process.pid, connected: true,
      send: vi.fn(), stdout: new EventEmitter(), stderr: new EventEmitter(), killed: false, kill: () => true });
    ds.worker = worker as never;
    ds.workerGeneration = 1;
    __testOnly_setupWorkerHandlers(ds, worker, undefined, 1);

    // 1. Original om_turn_old yields with scheduled_wait: TurnResult stays not_ready and ✋ stays pending.
    worker.emit('message', {
      type: 'turn_terminal', sessionId: ds.session.sessionId,
      turnId: 'om_turn_old', status: 'completed', outputDisposition: 'scheduled_wait',
    });
    await waitFor(() => ds.scheduledWaitTurns?.has('om_turn_old') === true);
    expect(getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old')).toMatchObject({ status: 'not_ready' });
    expect(ds.pendingAckReactions).toHaveLength(1);

    // 2. Anchored scheduled-* wakeup delivers the final answer -> TurnResult becomes ready and ✋ settles once.
    const first = await new Promise<{ owned: boolean; messageId?: string }>(resolve => deliverFinalOutput(ds, {
      type: 'final_output',
      sessionId: ds.session.sessionId,
      turnId: 'scheduled-cid/task-1@step-4',
      replyTurnId: 'om_turn_old',
      lastUuid: 'scheduled-cid/task-1@step-4',
      content: 'CI 已绿，MR 已合入。',
    }, 'fixture', 0, (owned, messageId) => resolve({ owned, messageId }), () => true, { mode: 'thread', rootMessageId: 'om_source' }));
    expect(first.owned).toBe(true);
    expect(ds.scheduledWaitTurns?.has('om_turn_old')).toBe(false);
    expect(ds.pendingAckReactions).toEqual([]);
    expect(getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old')).toMatchObject({
      status: 'ready',
      result: {
        execution: { status: 'completed' },
        output: { status: 'available', content: 'CI 已绿，MR 已合入。' },
      },
    });

    // 3. A later scheduled-* wakeup on the same anchor does not re-bind or overwrite om_turn_old's settled result.
    const second = await new Promise<{ owned: boolean; messageId?: string }>(resolve => deliverFinalOutput(ds, {
      type: 'final_output',
      sessionId: ds.session.sessionId,
      turnId: 'scheduled-cid/task-2@step-8',
      replyTurnId: 'om_turn_old',
      lastUuid: 'scheduled-cid/task-2@step-8',
      content: '第二次无关定时消息',
    }, 'fixture', 0, (owned, messageId) => resolve({ owned, messageId }), () => true, { mode: 'thread', rootMessageId: 'om_source' }));
    expect(second.owned).toBe(true);
    expect(getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old')).toMatchObject({
      status: 'ready',
      result: {
        output: { status: 'available', content: 'CI 已绿，MR 已合入。' },
      },
    });
  });

  it('closes an existing scheduled wait as unavailable without minting a result when its one-shot is cancelled', async () => {
    sessionStore.init(APP);
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'antigravity',
      turnResults: { enabled: true }, replyCardMode: 'legacy' });
    ds.session.cliId = 'antigravity';
    ds.session.workerGeneration = 1;
    ds.pendingAckReactions = [{ messageId: 'om_turn_old', turnId: 'om_turn_old', reactionId: 'rx_hand' }];
    setTurnResultRuntime(createTurnResultRuntime({
      store: new TurnResultStore(), enabled: () => true, eligible: () => true, owns: () => true,
    }));
    const worker = Object.assign(new EventEmitter(), { pid: process.pid, connected: true,
      send: vi.fn(), stdout: new EventEmitter(), stderr: new EventEmitter(), killed: false, kill: () => true });
    ds.worker = worker as never;
    ds.workerGeneration = 1;
    __testOnly_setupWorkerHandlers(ds, worker, undefined, 1);
    worker.emit('message', {
      type: 'turn_terminal', sessionId: ds.session.sessionId,
      turnId: 'om_turn_old', status: 'completed', dispatchAttempt: 2, outputDisposition: 'scheduled_wait',
    });
    await waitFor(() => ds.scheduledWaitTurns?.get('om_turn_old') === 2);
    expect(getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old', 2)).toEqual({ status: 'not_ready' });
    expect(ds.pendingAckReactions).toHaveLength(1);

    worker.emit('message', {
      type: 'scheduled_wait_cancelled', sessionId: ds.session.sessionId, turnId: 'om_turn_old', dispatchAttempt: 2,
    });
    await waitFor(() => getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old', 2).status === 'ready');
    expect(getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old', 2)).toMatchObject({
      status: 'ready',
      result: {
        execution: { status: 'completed' },
        output: { status: 'unavailable', reason: 'scheduled_wait_cancelled' },
      },
    });
    expect(getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old')).toEqual({ status: 'not_found' });
    expect(ds.scheduledWaitTurns?.has('om_turn_old')).toBe(false);
    expect(ds.pendingAckReactions).toEqual([]);
  });

  it('keeps PersistentTurnResultStore not_ready during scheduled_wait and settles cleanly on wakeup or cancellation across daemon restart', async () => {
    sessionStore.init(APP);
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'antigravity',
      turnResults: { enabled: true }, replyCardMode: 'legacy' });
    ds.session.cliId = 'antigravity';
    ds.session.workerGeneration = 1;
    ds.workerGeneration = 1;
    ds.pendingAckReactions = [{ messageId: 'om_turn_old', turnId: 'om_turn_old', reactionId: 'rx_hand' }];

    const persistentStore = new PersistentTurnResultStore(config.session.dataDir);
    const owns = (binding: { ref: { botId: string; sessionId: string }; workerGeneration: number }) =>
      ds.larkAppId === binding.ref.botId
      && ds.session.sessionId === binding.ref.sessionId
      && ds.session.workerGeneration === binding.workerGeneration;
    setTurnResultRuntime(createTurnResultRuntime({
      store: persistentStore, enabled: () => true, eligible: () => true, owns,
    }));

    const contract = sessionContractStore(config.session.dataDir, APP);
    const sessionRef = { appId: APP, sessionId: ds.session.sessionId };
    const controller = new SessionController(ds, contract);
    const workerRef = controller.bindWorker(1).worker;
    const runtimeRef = controller.reserveBinding('binding-sched-wait', workerRef);
    controller.bindRuntime('binding-sched-wait', workerRef, {
      backend: 'tmux', physicalId: '101:start1', nativeSessionId: 'agy-1', proof: 'process_start',
    });
    const execution = controller.admitInput('om_turn_old', 2);
    contract.bindQueuedExecution(sessionRef, execution, runtimeRef);

    const worker1 = Object.assign(new EventEmitter(), { pid: process.pid, connected: true,
      send: vi.fn(), stdout: new EventEmitter(), stderr: new EventEmitter(), killed: false, kill: () => true });
    ds.worker = worker1 as never;
    __testOnly_setupWorkerHandlers(ds, worker1, undefined, 1);

    // 1. Original om_turn_old (attempt 2) yields with scheduled_wait in workerGeneration 1.
    const terminalMsg = {
      type: 'turn_terminal' as const,
      sessionId: ds.session.sessionId,
      turnId: 'om_turn_old',
      dispatchAttempt: 2,
      status: 'completed' as const,
      outputDisposition: 'scheduled_wait' as const,
      sessionContract: {
        version: 2 as const,
        session: sessionRef,
        producer: workerRef,
        eventId: `${workerRef.workerId}:1`,
        sequence: 1,
        scope: { runtime: runtimeRef, execution },
      },
    };
    expect(controller.ingest(terminalMsg, workerRef).kind).toBe('current');
    worker1.emit('message', terminalMsg);
    await waitFor(() => ds.session.scheduledWaitTurns?.om_turn_old?.dispatchAttempt === 2);

    // PersistentTurnResultStore MUST stay not_ready (not premature output_not_observed!).
    expect(getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old', 2)).toEqual({ status: 'not_ready' });

    // 2. Simulate daemon + worker restart (in-memory scheduledWaitTurns wiped, fresh store, workerGeneration = 2).
    ds.scheduledWaitTurns = undefined;
    ds.session.workerGeneration = 2;
    ds.workerGeneration = 2;
    setTurnResultRuntime(createTurnResultRuntime({
      store: new PersistentTurnResultStore(config.session.dataDir),
      enabled: () => true,
      eligible: () => true,
      owns,
    }));

    // 3. Anchored scheduled-* final_output lands in generation 2 -> resolves persisted origin & settles PersistentTurnResultStore.
    const delivered = await new Promise<{ owned: boolean; messageId?: string }>(resolve => deliverFinalOutput(ds, {
      type: 'final_output',
      sessionId: ds.session.sessionId,
      turnId: 'scheduled-cid/task-restart@step-4',
      replyTurnId: 'om_turn_old',
      lastUuid: 'scheduled-cid/task-restart@step-4',
      content: '重启后定时唤醒：CI 全部通过。',
    }, 'fixture', 0, (owned, messageId) => resolve({ owned, messageId }), () => true, { mode: 'thread', rootMessageId: 'om_source' }));
    expect(delivered.owned).toBe(true);
    expect(ds.session.scheduledWaitTurns).toBeUndefined();
    expect(ds.pendingAckReactions).toEqual([]);
    expect(getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old', 2)).toMatchObject({
      status: 'ready',
      result: {
        execution: { status: 'completed' },
        output: { status: 'available', content: '重启后定时唤醒：CI 全部通过。' },
      },
    });
  });

  it('preserves scheduled_wait_cancelled reason in PersistentTurnResultStore across workerGeneration restart', async () => {
    sessionStore.init(APP);
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'antigravity',
      turnResults: { enabled: true }, replyCardMode: 'legacy' });
    ds.session.cliId = 'antigravity';
    ds.session.workerGeneration = 1;
    ds.workerGeneration = 1;
    ds.pendingAckReactions = [{ messageId: 'om_turn_old', turnId: 'om_turn_old', reactionId: 'rx_hand' }];

    const owns = (binding: { ref: { botId: string; sessionId: string }; workerGeneration: number }) =>
      ds.larkAppId === binding.ref.botId
      && ds.session.sessionId === binding.ref.sessionId
      && ds.session.workerGeneration === binding.workerGeneration;
    setTurnResultRuntime(createTurnResultRuntime({
      store: new PersistentTurnResultStore(config.session.dataDir),
      enabled: () => true,
      eligible: () => true,
      owns,
    }));

    const contract = sessionContractStore(config.session.dataDir, APP);
    const sessionRef = { appId: APP, sessionId: ds.session.sessionId };
    const controller = new SessionController(ds, contract);
    const workerRef = controller.bindWorker(1).worker;
    const runtimeRef = controller.reserveBinding('binding-sched-wait', workerRef);
    controller.bindRuntime('binding-sched-wait', workerRef, {
      backend: 'tmux', physicalId: '101:start1', nativeSessionId: 'agy-1', proof: 'process_start',
    });
    const execution = controller.admitInput('om_turn_old', 2);
    contract.bindQueuedExecution(sessionRef, execution, runtimeRef);

    const worker1 = Object.assign(new EventEmitter(), { pid: process.pid, connected: true,
      send: vi.fn(), stdout: new EventEmitter(), stderr: new EventEmitter(), killed: false, kill: () => true });
    ds.worker = worker1 as never;
    __testOnly_setupWorkerHandlers(ds, worker1, undefined, 1);

    const terminalMsg = {
      type: 'turn_terminal' as const,
      sessionId: ds.session.sessionId,
      turnId: 'om_turn_old',
      dispatchAttempt: 2,
      status: 'completed' as const,
      outputDisposition: 'scheduled_wait' as const,
      sessionContract: {
        version: 2 as const,
        session: sessionRef,
        producer: workerRef,
        eventId: `${workerRef.workerId}:1`,
        sequence: 1,
        scope: { runtime: runtimeRef, execution },
      },
    };
    expect(controller.ingest(terminalMsg, workerRef).kind).toBe('current');
    worker1.emit('message', terminalMsg);
    await waitFor(() => ds.session.scheduledWaitTurns?.om_turn_old?.dispatchAttempt === 2);

    // Restart into workerGeneration 2 and cancel the wait.
    ds.scheduledWaitTurns = undefined;
    ds.session.workerGeneration = 2;
    ds.workerGeneration = 2;
    const worker2 = Object.assign(new EventEmitter(), { pid: process.pid, connected: true,
      send: vi.fn(), stdout: new EventEmitter(), stderr: new EventEmitter(), killed: false, kill: () => true });
    ds.worker = worker2 as never;
    setTurnResultRuntime(createTurnResultRuntime({
      store: new PersistentTurnResultStore(config.session.dataDir),
      enabled: () => true,
      eligible: () => true,
      owns,
    }));
    __testOnly_setupWorkerHandlers(ds, worker2, undefined, 2);

    worker2.emit('message', {
      type: 'scheduled_wait_cancelled',
      sessionId: ds.session.sessionId,
      turnId: 'om_turn_old',
      dispatchAttempt: 2,
    });
    await waitFor(() => getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old', 2).status === 'ready');
    expect(getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old', 2)).toMatchObject({
      status: 'ready',
      result: {
        execution: { status: 'completed' },
        output: { status: 'unavailable', reason: 'scheduled_wait_cancelled' },
      },
    });
    expect(ds.session.scheduledWaitTurns).toBeUndefined();
    expect(ds.pendingAckReactions).toEqual([]);
  });

  it('settles scheduled_wait origin TurnResult and reactions even when a scheduled-* wakeup completes via handoff replay (handoff.suppressed)', async () => {
    sessionStore.init(APP);
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'antigravity',
      turnResults: { enabled: true }, replyCardMode: 'legacy' });
    ds.session.cliId = 'antigravity';
    ds.session.workerGeneration = 1;
    ds.workerGeneration = 1;
    ds.pendingAckReactions = [{ messageId: 'om_turn_old', turnId: 'om_turn_old', reactionId: 'rx_hand' }];

    setTurnResultRuntime(createTurnResultRuntime({
      store: new TurnResultStore(), enabled: () => true, eligible: () => true, owns: () => true,
    }));
    const worker = Object.assign(new EventEmitter(), { pid: process.pid, connected: true,
      send: vi.fn(), stdout: new EventEmitter(), stderr: new EventEmitter(), killed: false, kill: () => true });
    ds.worker = worker as never;
    __testOnly_setupWorkerHandlers(ds, worker, undefined, 1);

    worker.emit('message', {
      type: 'turn_terminal', sessionId: ds.session.sessionId,
      turnId: 'om_turn_old', dispatchAttempt: 1, status: 'completed', outputDisposition: 'scheduled_wait',
    });
    await waitFor(() => ds.session.scheduledWaitTurns?.om_turn_old?.dispatchAttempt === 1);

    // Pre-populate TurnSendLedger for the scheduled-* turn so handoff replay hits reuseExistingFinal -> handoff.suppressed = true.
    const schedTurnId = 'scheduled-cid/task-handoff@step-4';
    const ledger = new TurnSendLedger(config.session.dataDir);
    const target: FrozenSessionReplyTarget = { mode: 'thread', rootMessageId: 'om_source' };
    const frozenCard = JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'handoff replayed wake' }] } });
    await ledger.execute(
      { larkAppId: APP, sessionId: ds.session.sessionId, turnId: schedTurnId },
      'final',
      JSON.stringify([target, 'interactive', frozenCard]),
      async () => 'om_replayed_wake',
      { fenced: true, providerUuid: 'uuid-handoff-wake', reuseExistingFinal: true },
    );

    const handoff: any = {
      record: {
        intentId: 'intent-handoff-wake',
        claim: 'claim-1',
        target,
        transport: { content: frozenCard, msgType: 'interactive', providerUuid: 'uuid-handoff-wake' },
      },
      store: {
        freezeTransport: () => ({ content: frozenCard, msgType: 'interactive', providerUuid: 'uuid-handoff-wake' }),
        replaceRejectedTransport: (_id: string, _claim: string, next: any) => next,
        readOutboundCheck: () => undefined,
        freezeOutboundCheck: (_id: string, _claim: string, next: any) => next,
      },
      control: {
        owns: () => true,
        beforeEffect: async () => {},
      },
      suppressed: false,
    };

    const res = await new Promise<{ owned: boolean; messageId?: string }>(resolve => deliverFinalOutput(ds, {
      type: 'final_output',
      sessionId: ds.session.sessionId,
      turnId: schedTurnId,
      replyTurnId: 'om_turn_old',
      lastUuid: schedTurnId,
      content: 'handoff replayed wake',
    }, 'fixture', 0, (owned, messageId) => resolve({ owned, messageId }), () => true, target, undefined, undefined, undefined, handoff));

    expect(res).toEqual({ owned: true, messageId: 'om_replayed_wake' });
    expect(handoff.suppressed).toBe(true);
    expect(ds.session.scheduledWaitTurns).toBeUndefined();
    expect(ds.pendingAckReactions).toEqual([]);
    expect(getTurnResultRuntime()?.read(APP, ds.session.sessionId, 'om_turn_old', 1)).toMatchObject({
      status: 'ready',
      result: {
        execution: { status: 'completed' },
        output: { status: 'available', content: 'handoff replayed wake' },
        deliveries: [{ status: 'delivered', messages: [{ kind: 'primary', messageId: 'om_replayed_wake' }] }],
      },
    });
  });

  it('keeps an ambiguous legacy scheduled origin unsettled on final delivery', async () => {
    await prepareAmbiguousLegacyScheduledOrigin();
    const res = await new Promise<{ owned: boolean; messageId?: string }>(resolve => deliverFinalOutput(ds, {
      type: 'final_output', sessionId: ds.session.sessionId,
      turnId: 'scheduled-cid/task-ambiguous-final@step-4', replyTurnId: 'om_turn_old',
      lastUuid: 'scheduled-cid/task-ambiguous-final@step-4', content: 'ambiguous wake answer',
    }, 'fixture', 0, (owned, messageId) => resolve({ owned, messageId }), () => true,
      { mode: 'thread', rootMessageId: 'om_source' }));
    expect(res).toMatchObject({ owned: true });
    expectAmbiguousOriginPreserved();
  });

  it('keeps an ambiguous legacy scheduled origin unsettled on handoff replay', async () => {
    ds.pendingAckReactions = [{ messageId: 'om_turn_old', turnId: 'om_turn_old', reactionId: 'rx_ambiguous_handoff' }];
    await prepareAmbiguousLegacyScheduledOrigin();
    const schedTurnId = 'scheduled-cid/task-ambiguous-handoff@step-4';
    const ledger = new TurnSendLedger(config.session.dataDir);
    const target: FrozenSessionReplyTarget = { mode: 'thread', rootMessageId: 'om_source' };
    const frozenCard = JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'ambiguous replayed wake' }] } });
    await ledger.execute({ larkAppId: APP, sessionId: ds.session.sessionId, turnId: schedTurnId }, 'final',
      JSON.stringify([target, 'interactive', frozenCard]), async () => 'om_replayed_ambiguous_wake',
      { fenced: true, providerUuid: 'uuid-handoff-ambiguous', reuseExistingFinal: true });
    const handoff: any = {
      record: { intentId: 'intent-handoff-ambiguous', claim: 'claim-1', target,
        transport: { content: frozenCard, msgType: 'interactive', providerUuid: 'uuid-handoff-ambiguous' } },
      store: { freezeTransport: () => ({ content: frozenCard, msgType: 'interactive', providerUuid: 'uuid-handoff-ambiguous' }),
        replaceRejectedTransport: (_id: string, _claim: string, next: any) => next,
        readOutboundCheck: () => undefined,
        freezeOutboundCheck: (_id: string, _claim: string, next: any) => next },
      control: { owns: () => true, beforeEffect: async () => {} }, suppressed: false,
    };
    const res = await new Promise<{ owned: boolean; messageId?: string }>(resolve => deliverFinalOutput(ds, {
      type: 'final_output', sessionId: ds.session.sessionId, turnId: schedTurnId, replyTurnId: 'om_turn_old',
      lastUuid: schedTurnId, content: 'ambiguous replayed wake',
    }, 'fixture', 0, (owned, messageId) => resolve({ owned, messageId }), () => true,
      target, undefined, undefined, undefined, handoff));
    expect(res).toMatchObject({ owned: true });
    expect(handoff.suppressed).toBe(true);
    expect(ds.pendingAckReactions).toHaveLength(1);
    expectAmbiguousOriginPreserved();
  });

  it('keeps an ambiguous legacy scheduled origin unsettled on explicit reply evidence', async () => {
    ds.pendingAckReactions = [{ messageId: 'om_turn_old', turnId: 'om_turn_old', reactionId: 'rx_ambiguous_explicit' }];
    const worker = await prepareAmbiguousLegacyScheduledOrigin();
    ds.session.cronTaskReplyAnchors = { 'cid/task-ambiguous-explicit': { turnId: 'om_turn_old', createdAtMs: 0 } };
    worker.emit('message', {
      type: 'explicit_reply_observed', turnId: 'scheduled-cid/task-ambiguous-explicit@step-4',
      messageId: 'om_explicit_ambiguous', responseKind: 'final', terminalCarrier: 'standard_reply_card',
      attachmentsExpected: 0, deliveryKind: 'current_session_send', targetChatId: ds.chatId,
      targetRootMessageId: ds.session.rootMessageId, targetSessionId: ds.session.sessionId,
      deliveryReceipt: { status: 'delivered', messages: [{ messageId: 'om_explicit_ambiguous', kind: 'primary' }] },
    });
    await Promise.resolve();
    expect(ds.pendingAckReactions).toHaveLength(1);
    expectAmbiguousOriginPreserved();
  });

  it('keeps an ambiguous legacy scheduled origin unsettled on cancellation', async () => {
    ds.pendingAckReactions = [{ messageId: 'om_turn_old', turnId: 'om_turn_old', reactionId: 'rx_ambiguous_cancel' }];
    const worker = await prepareAmbiguousLegacyScheduledOrigin();
    worker.emit('message', { type: 'scheduled_wait_cancelled', sessionId: ds.session.sessionId, turnId: 'om_turn_old' });
    await Promise.resolve();
    expect(ds.pendingAckReactions).toHaveLength(1);
    expectAmbiguousOriginPreserved();
  });

  it.each([{ attempts: [1, 2] }, { attempts: [undefined, 2] }])('refuses to guess the originating attempt when multiple valid bindings exist: $attempts', ({ attempts }) => {
    sessionStore.init(APP);
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'antigravity',
      turnResults: { enabled: true }, replyCardMode: 'legacy' });
    ds.session.cliId = 'antigravity';
    ds.session.workerGeneration = 1;
    setTurnResultRuntime(createTurnResultRuntime({
      store: new PersistentTurnResultStore(config.session.dataDir),
      enabled: () => true, eligible: () => true, owns: () => true,
    }));
    const worker = Object.assign(new EventEmitter(), { pid: process.pid, connected: true,
      send: vi.fn(), stdout: new EventEmitter(), stderr: new EventEmitter(), killed: false, kill: () => true });
    ds.worker = worker as never;
    ds.workerGeneration = 1;
    __testOnly_setupWorkerHandlers(ds, worker, undefined, 1);
    for (const dispatchAttempt of attempts) {
      worker.emit('message', {
        type: 'turn_terminal', sessionId: ds.session.sessionId, turnId: 'om_turn_old',
        status: 'completed', dispatchAttempt, outputDisposition: 'scheduled_wait',
      });
    }
    expect(getTurnResultRuntime()?.binding(APP, ds.session.sessionId, 'om_turn_old')).toBeUndefined();
    expect(getTurnResultRuntime()?.binding(APP, ds.session.sessionId, 'om_turn_old', 2)).toMatchObject({
      ref: { turnId: 'om_turn_old', dispatchAttempt: 2 },
    });

    // The persistent contract retains both candidates across a store reopen;
    // attemptless must never become an accidental shortcut around ambiguity.
    setTurnResultRuntime(undefined);
    setTurnResultRuntime(createTurnResultRuntime({
      store: new PersistentTurnResultStore(config.session.dataDir),
      enabled: () => true, eligible: () => true, owns: () => true,
    }));
    expect(getTurnResultRuntime()?.binding(APP, ds.session.sessionId, 'om_turn_old')).toBeUndefined();
    expect(getTurnResultRuntime()?.binding(APP, ds.session.sessionId, 'om_turn_old', 2)).toMatchObject({
      ref: { turnId: 'om_turn_old', dispatchAttempt: 2 },
    });
  });

  it('does not use legacy fallback to bypass a unique unowned future-generation binding', () => {
    sessionStore.init(APP);
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'antigravity',
      turnResults: { enabled: true }, replyCardMode: 'legacy' });
    ds.session.cliId = 'antigravity';
    ds.session.workerGeneration = 1;
    ds.workerGeneration = 1;
    const store = new PersistentTurnResultStore(config.session.dataDir);
    setTurnResultRuntime(createTurnResultRuntime({ store, enabled: () => true, eligible: () => true,
      owns: candidate => candidate.workerGeneration === ds.session.workerGeneration }));
    // Zero candidates retain the historical pre-TurnResult compatibility path.
    expect(scheduledTurnResultBinding(ds, 'om_turn_old', undefined, 1, { legacyFallback: true })).toMatchObject({
      workerGeneration: 1,
    });
    store.begin({
      ref: { botId: APP, sessionId: ds.session.sessionId, turnId: 'om_turn_old' },
      source: { kind: 'im', platform: 'lark', chatId: ds.chatId, messageId: 'om_turn_old' },
      workerGeneration: 2,
    });
    const resolved = scheduledTurnResultBinding(ds, 'om_turn_old', undefined, 1, { legacyFallback: true });
    observeTurnResultDelivery(resolved, { status: 'available', content: 'stale generation answer' }, {
      channel: 'im', platform: 'lark', chatId: ds.chatId, status: 'delivered', messages: [],
    });
    expect(resolved).toBeUndefined();
    expect(sessionContractStore(config.session.dataDir, APP).resultDelivery(
      { appId: APP, sessionId: ds.session.sessionId }, 'om_turn_old', undefined)).toBeUndefined();
  });

  it('does not hide a volatile second candidate after a partial persistent binding write', () => {
    const store = new PersistentTurnResultStore(config.session.dataDir);
    const contract = sessionContractStore(config.session.dataDir, APP);
    const makeBinding = (dispatchAttempt: number | undefined, workerGeneration: number) => ({
      ref: { botId: APP, sessionId: ds.session.sessionId, turnId: 'om_partial_binding',
        ...(dispatchAttempt === undefined ? {} : { dispatchAttempt }) },
      source: { kind: 'im' as const, platform: 'lark', chatId: ds.chatId, messageId: 'om_turn_old' },
      workerGeneration,
    });
    store.begin(makeBinding(1, 1));
    const write = vi.spyOn(contract, 'rememberResultBinding').mockImplementationOnce(() => {
      throw new Error('injected_binding_write_failure');
    });
    try {
      expect(() => store.begin(makeBinding(undefined, 2))).toThrow('injected_binding_write_failure');
    } finally {
      write.mockRestore();
    }
    setTurnResultRuntime(createTurnResultRuntime({
      store, enabled: () => true, eligible: () => true,
      owns: candidate => candidate.workerGeneration === 2,
    }));
    expect(getTurnResultRuntime()?.binding(APP, ds.session.sessionId, 'om_partial_binding', undefined, 2)).toBeUndefined();
    expect(getTurnResultRuntime()?.binding(APP, ds.session.sessionId, 'om_partial_binding', 1, 2)).toMatchObject({
      ref: { dispatchAttempt: 1 }, workerGeneration: 2,
    });
  });
});
