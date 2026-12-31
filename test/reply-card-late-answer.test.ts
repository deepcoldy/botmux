import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';

// Only the Lark SDK is replaced: the worker messages, the transcript reader, the
// card store and the renderer are the real ones.
const mocks = { create: vi.fn(), reply: vi.fn(), patch: vi.fn() };
vi.mock('@larksuiteoapi/node-sdk', () => ({ Client: class {
  request = async () => ({ code: 0, data: { chat_mode: 'group', items: [] } });
  im = { v1: {
    message: { create: (...a: any[]) => mocks.create(...a), reply: (...a: any[]) => mocks.reply(...a), patch: (...a: any[]) => mocks.patch(...a) },
    chat: { get: async () => ({ code: 0, data: { chat_mode: 'group' } }) },
  } };
} }));
import {
  initWorkerPool, setActiveSessionsRegistry, getActiveSessionsRegistry, __testOnly_setupWorkerHandlers as setupWorkerHandlers,
} from '../src/core/worker-pool.js';
import { registerBot } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import * as sessionStore from '../src/services/session-store.js';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import { __testOnly_activeSessions as activeSessions, __testOnly_sessionReply as sessionReply } from '../src/daemon.js';
import { __testOnly_resetLarkGate } from '../src/im/lark/api-gate.js';
import { TurnReplyCardStore } from '../src/services/turn-reply-card.js';
import { repaintAnsweredReplyCard, sweepInterruptedReplyCards, updateTurnReplyCard } from '../src/core/turn-reply-card.js';
import { getSessionUsageSnapshot } from '../src/core/cost-calculator.js';
import { TASK_PROGRESS_TURN_ELEMENT_ID } from '../src/im/lark/task-progress-element-id.js';
import { SuperAgentStore, superAgentDbPath } from '../src/core/superagent/store.js';

const APP = 'cli_late_answer';
const TURN = 'om_turn';
const oldDataDir = config.session.dataDir;
const originalRegistry = getActiveSessionsRegistry();
let home: string;
let transcript: string;
let ds: DaemonSession;
let worker: EventEmitter & Record<string, unknown>;
let store: TurnReplyCardStore;

const key = (turnId = TURN) => ({ larkAppId: APP, sessionId: ds.session.sessionId, turnId });
const progressLine = () => {
  const elements = JSON.parse(store.read(key())!.lastCard!).body.elements;
  return JSON.stringify(elements.find((e: any) => e.element_id === TASK_PROGRESS_TURN_ELEMENT_ID) ?? null);
};
const write = (...entries: object[]) => appendFileSync(transcript,
  entries.map(entry => `${JSON.stringify({ timestamp: new Date().toISOString(), ...entry })}\n`).join(''));
const tool = (id: string, name: string, input: object) =>
  ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
const plan = (...statuses: string[]) => tool('plan', 'TodoWrite', { todos: statuses.map((status, i) => ({ content: `step${i}`, status })) });
const emit = (type: string, extra: object = {}) =>
  worker.emit('message', { type, sessionId: ds.session.sessionId, turnId: TURN, ...extra });
const phase = (value: string) => vi.waitFor(() => expect(store.read(key())).toMatchObject({ phase: value, messageId: 'om_card' }));

beforeEach(() => {
  vi.clearAllMocks(); __testOnly_resetLarkGate();
  vi.stubEnv('BOTMUX_LARK_QPS', '100000');
  vi.stubEnv('BOTMUX_SANDBOX', undefined);
  home = realpathSync(mkdtempSync(join(tmpdir(), 'reply-card-late-answer-')));
  vi.stubEnv('HOME', home);
  const data = join(home, 'data'); mkdirSync(data, { mode: 0o700 });
  config.session.dataDir = data;
  store = new TurnReplyCardStore(data);
  activeSessions.clear(); setActiveSessionsRegistry(activeSessions);
  registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code', replyCardMode: 'unified', taskProgressInCard: true,
    disableStreamingCard: true, silentTurnReactions: true });
  sessionStore.init(APP);
  const stored = sessionStore.createSession('oc_source', 'om_source', 'source', 'group', 'thread');
  Object.assign(stored, { larkAppId: APP, cliId: 'claude-code', status: 'active', workingDir: home, workerGeneration: 1 });
  worker = Object.assign(new EventEmitter(), {
    killed: false, send: vi.fn(), kill: vi.fn(), pid: 12345, stdout: new EventEmitter(), stderr: new EventEmitter(),
  });
  ds = { larkAppId: APP, chatId: 'oc_source', scope: 'thread', chatType: 'group', currentTurnId: TURN,
    currentReplyTarget: { turnId: TURN, rootMessageId: 'om_source' }, worker, workerGeneration: 1, workerReady: true,
    displayMode: 'hidden', lastScreenStatus: 'working', session: stored } as unknown as DaemonSession;
  sessionStore.updateSession(ds.session);
  activeSessions.set(activeSessionKey(ds), ds);
  initWorkerPool({ sessionReply, getSessionWorkingDir: () => home, getActiveCount: () => 1, closeSession: vi.fn() });
  const dir = join(home, '.claude', 'projects', home.replace(/[^A-Za-z0-9-]/g, '-'));
  mkdirSync(dir, { recursive: true });
  transcript = join(dir, `${ds.session.sessionId}.jsonl`);
  mocks.create.mockResolvedValue({ code: 0, data: { message_id: 'om_card' } });
  mocks.reply.mockResolvedValue({ code: 0, data: { message_id: 'om_card' } });
  mocks.patch.mockResolvedValue({ code: 0 });
  setupWorkerHandlers(ds, worker as any);
});
afterEach(() => {
  activeSessions.clear(); setActiveSessionsRegistry(originalRegistry);
  ds.session.status = 'closed';
  sessionStore.init(APP, { owner: false });
  config.session.dataDir = oldDataDir;
  rmSync(home, { recursive: true, force: true });
  vi.restoreAllMocks(); vi.unstubAllEnvs(); __testOnly_resetLarkGate();
});

describe('answer sent after its card had settled', () => {
  const lateAnswer = async () => {
    expect(await store.noteExternalFinal(key(), 'oc_source')).toBe(true);
    await repaintAnsweredReplyCard(ds, { turnId: TURN }, () => true);
    expect(store.read(key())?.publishPending).toBeUndefined();
  };
  const settled = async (...statuses: string[]) => {
    emit('turn_input_committed');
    await phase('working');
    if (statuses.length) write(plan(...statuses));
    emit('turn_terminal', { status: 'completed' });
    await phase('completed');
    await vi.waitFor(() => expect(store.read(key())?.publishPending).toBeFalsy());
  };

  it.each([
    ['the next turn runs', 'om_next'],
    ['no turn is known, as after a restart', undefined],
  ])('keeps the checklist on the card once a later one replaced it (%s)', async (_label, current) => {
    await settled('completed', 'completed', 'pending');
    const before = progressLine();
    expect(before).toContain('2/3');
    ds.currentTurnId = current;
    write({ type: 'user', message: { role: 'user', content: 'next question' } }, plan('pending', 'pending', 'pending', 'pending', 'pending'));
    const patches = mocks.patch.mock.calls.length;
    await lateAnswer();
    expect(mocks.patch).toHaveBeenCalledTimes(patches + 1);
    expect(progressLine()).toBe(before);
    expect(JSON.parse(mocks.patch.mock.calls.at(-1)![0].data.content).body.elements
      .filter((e: any) => e.element_id === TASK_PROGRESS_TURN_ELEMENT_ID)).toHaveLength(1);
  });

  it('puts no checklist on a card that showed none', async () => {
    await settled();
    expect(progressLine()).toBe('null');
    ds.currentTurnId = 'om_next';
    write({ type: 'user', message: { role: 'user', content: 'next question' } }, plan('pending', 'pending', 'pending'));
    await lateAnswer();
    expect(progressLine()).toBe('null');
  });

  it('still reads the list of a turn that is the current one', async () => {
    await settled('completed', 'completed', 'pending');
    write(plan('completed', 'completed', 'completed'));
    await lateAnswer();
    expect(progressLine()).toContain('3/3');
  });

  it.each(['ipc', 'sweep'] as const)('keeps the newest terminal checklist when its PATCH failed before a late answer (%s)', async mode => {
    emit('turn_input_committed');
    await phase('working');
    write(plan('completed', 'pending', 'pending'));
    await updateTurnReplyCard(ds, TURN, { kind: 'refresh' }, sessionReply);
    expect(progressLine()).toContain('1/3');

    write(plan('completed', 'completed', 'completed', 'pending'));
    mocks.patch.mockRejectedValue(new Error('terminal PATCH unavailable'));
    emit('turn_terminal', { status: 'completed' });
    await vi.waitFor(() => expect(store.read(key())?.pendingPatch?.content).toContain('3/4'));
    expect(progressLine()).toContain('1/3');

    mocks.patch.mockResolvedValue({ code: 0 });
    expect(await store.noteExternalFinal(key(), 'oc_source')).toBe(true);
    expect(store.read(key())?.taskProgressSourceCard ?? '').toContain('3/4');
    ds.currentTurnId = 'om_next';
    write({ type: 'user', message: { role: 'user', content: 'next question' } },
      plan('pending', 'pending', 'pending', 'pending', 'pending'));
    if (mode === 'sweep') {
      ds.session.lastCliInputTurnId = 'om_next';
      sessionStore.updateSession(ds.session);
      (store as unknown as { write(k: object, r: object): void }).write(key(), { ...store.read(key())!, updatedAtMs: 1 });
      await sweepInterruptedReplyCards(APP);
    } else {
      await repaintAnsweredReplyCard(ds, { turnId: TURN }, () => true);
    }
    expect(store.read(key())?.publishPending).toBeUndefined();
    expect(store.read(key())?.taskProgressSourceCard).toBeUndefined();
    expect(progressLine()).toContain('3/4');
    expect(progressLine()).not.toContain('step4');
  });

  it.each(['ipc', 'sweep'] as const)('keeps the newest checklist across a second failed correction (%s)', async mode => {
    emit('turn_input_committed');
    await phase('working');
    write(plan('completed', 'pending', 'pending'));
    await updateTurnReplyCard(ds, TURN, { kind: 'refresh' }, sessionReply);
    expect(progressLine()).toContain('1/3');

    write(plan('completed', 'completed', 'pending'));
    mocks.patch.mockRejectedValue(new Error('terminal PATCH unavailable'));
    emit('turn_terminal', { status: 'completed' });
    await vi.waitFor(() => expect(store.read(key())?.pendingPatch?.content).toContain('2/3'));
    expect(await store.noteExternalFinal(key(), 'oc_source')).toBe(true);
    expect(store.read(key())?.taskProgressSourceCard ?? '').toContain('2/3');

    // The same still-current attempt renders a newer checklist, but this first
    // corrective PATCH fails too, leaving a newer pending body than the source.
    write(plan('completed', 'completed', 'completed'));
    await expect(repaintAnsweredReplyCard(ds, { turnId: TURN }, () => true)).rejects.toThrow('terminal PATCH unavailable');
    expect(store.read(key())?.pendingPatch?.content).toContain('3/3');

    mocks.patch.mockResolvedValue({ code: 0 });
    ds.currentTurnId = 'om_next';
    write({ type: 'user', message: { role: 'user', content: 'next question' } },
      plan('pending', 'pending', 'pending', 'pending', 'pending'));
    if (mode === 'sweep') {
      ds.session.lastCliInputTurnId = 'om_next';
      sessionStore.updateSession(ds.session);
      (store as unknown as { write(k: object, r: object): void }).write(key(), { ...store.read(key())!, updatedAtMs: 1 });
      await sweepInterruptedReplyCards(APP);
    } else {
      await repaintAnsweredReplyCard(ds, { turnId: TURN }, () => true);
    }
    expect(store.read(key())?.taskProgressSourceCard).toBeUndefined();
    expect(progressLine()).toContain('3/3');
    expect(progressLine()).not.toContain('step4');
  });

  it('preserves the newest failed-PATCH checklist when background tools are absorbed before recovery', async () => {
    await settled('completed', 'pending', 'pending');
    expect(progressLine()).toContain('1/3');
    expect(await store.noteExternalFinal(key(), 'oc_source')).toBe(true);
    await repaintAnsweredReplyCard(ds, { turnId: TURN }, () => true);
    expect(store.read(key())?.publishPending).toBeUndefined();

    const sendCard = (body: string, type: 'interactive', uuid: string, beforeWrite: () => void,
      sendOpts?: { maxRateLimitRetries?: number }) =>
      sessionReply('om_source', body, type, APP, TURN, { uuid, beforeWrite, ...sendOpts });
    ds.cotHeldForBackground = { turnId: TURN };
    write(plan('completed', 'completed', 'completed'));
    const limited = Object.assign(new Error('rate limited'), {
      name: 'AxiosError', isAxiosError: true, config: { method: 'patch' },
      response: { status: 429, data: { code: 99991400 }, headers: { 'retry-after': '20' } },
    });
    mocks.patch.mockRejectedValueOnce(limited);
    await expect(updateTurnReplyCard(ds, TURN, {
      kind: 'tools', tools: [], activity: [], allowWhileTerminal: true,
    }, sendCard)).rejects.toBe(limited);
    expect(store.read(key())?.pendingPatch?.content).toContain('3/3');
    expect(progressLine()).toContain('1/3');

    expect(await store.absorbPendingTools(key(), {
      tools: [{ id: 'new-bg', name: 'Bash', subject: 'NEW_BG_AFTER_FAILED_PATCH' }],
      activity: [{ kind: 'tool', id: 'new-bg' }], allowWhileTerminal: true,
    })).toBe(true);
    expect(store.read(key())?.pendingPatch).toBeUndefined();
    expect(store.read(key())?.publishPending).toBe(true);

    mocks.patch.mockResolvedValue({ code: 0 });
    ds.currentTurnId = 'om_next';
    write({ type: 'user', message: { role: 'user', content: 'next question' } },
      plan('pending', 'pending', 'pending', 'pending'));
    await repaintAnsweredReplyCard(ds, { turnId: TURN }, () => true);

    expect(progressLine()).toContain('3/3');
    expect(progressLine()).not.toContain('step4');
    const recoveredPatch = mocks.patch.mock.calls.at(-1)?.[0].data.content;
    expect(recoveredPatch).toContain('3/3');
    expect(recoveredPatch).toContain('NEW_BG_AFTER_FAILED_PATCH');
    expect(recoveredPatch).not.toContain('step4');
    expect(store.read(key())?.lastCard).toContain('NEW_BG_AFTER_FAILED_PATCH');
    expect(store.read(key())?.publishPending).toBeUndefined();
    expect(store.read(key())?.taskProgressSourceCard).toBeUndefined();
  });

  it.each(['ipc', 'sweep'] as const)('does not borrow a newer dispatch attempt checklist for the same turn id (%s)', async mode => {
    const first = { ...key(), dispatchAttempt: 1 };
    const firstProgress = () => JSON.stringify(JSON.parse(store.read(first)!.lastCard!).body.elements
      .find((e: any) => e.element_id === TASK_PROGRESS_TURN_ELEMENT_ID) ?? null);
    const sendCard = (body: string, type: 'interactive', uuid: string, beforeWrite: () => void) =>
      sessionReply('om_source', body, type, APP, TURN, { uuid, beforeWrite });
    await updateTurnReplyCard(ds, TURN, { kind: 'start' }, sendCard, { dispatchAttempt: 1 });
    write(plan('completed', 'pending', 'pending'));
    await updateTurnReplyCard(ds, TURN, { kind: 'refresh' }, sendCard, { dispatchAttempt: 1 });
    expect(firstProgress()).toContain('1/3');
    await updateTurnReplyCard(ds, TURN, { kind: 'terminal', phase: 'completed', silent: true }, sendCard, { dispatchAttempt: 1 });

    // A retry of the same turn writes a newer plan, while the old card is corrected.
    ds.turnDispatchAttemptHighWater = { turnId: TURN, dispatchAttempt: 2 };
    write(plan('completed', 'completed', 'completed', 'pending'));
    expect(await store.noteExternalFinal(first, 'oc_source')).toBe(true);
    if (mode === 'sweep') {
      ds.session.lastCliInputTurnId = TURN;
      sessionStore.updateSession(ds.session);
      (store as unknown as { write(k: object, r: object): void }).write(first, { ...store.read(first)!, updatedAtMs: 1 });
      await sweepInterruptedReplyCards(APP);
    } else {
      await repaintAnsweredReplyCard(ds, { turnId: TURN, dispatchAttempt: 1 }, () => true);
    }
    expect(store.read(first)?.publishPending).toBeUndefined();
    expect(firstProgress()).toContain('1/3');
    expect(firstProgress()).not.toContain('3/4');
  });

  it('clears the checklist source after a direct pending PATCH replay', async () => {
    await settled('completed', 'pending', 'pending');
    const persisted = store.read(key())!;
    persisted.taskProgressSourceCard = persisted.lastCard;
    persisted.pendingPatch = { content: persisted.lastCard!, final: false };
    persisted.publishPending = true;
    (store as unknown as { write(k: object, r: object): void }).write(key(), persisted);
    const patch = vi.fn(async () => {});
    await store.update(key(), { kind: 'recover' }, {
      beforeEffect: () => {}, isWithdrawn: () => false,
      send: async () => { throw new Error('direct replay must not create'); },
      patch,
      render: () => { throw new Error('direct replay must not re-render'); },
    });
    expect(patch).toHaveBeenCalledOnce();
    expect(store.read(key())?.publishPending).toBeUndefined();
    expect(store.read(key())?.taskProgressSourceCard).toBeUndefined();
  });

  describe('and is repainted by the startup sweep', () => {
    const latestInput = (turnId: string | undefined) => { ds.session.lastCliInputTurnId = turnId; sessionStore.updateSession(ds.session); };
    const restart = async () => {
      const internals = store as unknown as { write(k: object, r: object): void };
      internals.write(key(), { ...store.read(key())!, updatedAtMs: 1 });
      await sweepInterruptedReplyCards(APP);
      expect(store.read(key())?.publishPending).toBeUndefined();
    };
    const nextTurn = () => write({ type: 'user', message: { role: 'user', content: 'next question' } },
      plan('pending', 'pending', 'pending', 'pending', 'pending'));

    it.each(['om_next', undefined])('keeps the checklist on the card once a later one replaced it (latest input %s)', async latest => {
      await settled('completed', 'completed', 'pending');
      const before = progressLine();
      expect(before).toContain('2/3');
      latestInput(latest);
      nextTurn();
      expect(await store.noteExternalFinal(key(), 'oc_source')).toBe(true);
      await restart();
      expect(store.read(key())).toMatchObject({ phase: 'completed', externalFinal: true });
      expect(progressLine()).toBe(before);
    });

    it('takes the list of the last body that never reached the chat', async () => {
      emit('turn_input_committed');
      await phase('working');
      write(plan('completed', 'completed', 'pending'));
      mocks.patch.mockRejectedValue(new Error('PATCH unavailable'));
      emit('turn_terminal', { status: 'completed' });
      await vi.waitFor(() => expect(store.read(key())?.pendingPatch?.content).toContain('2/3'));
      expect(progressLine()).not.toContain('2/3');
      mocks.patch.mockResolvedValue({ code: 0 });
      latestInput('om_next');
      nextTurn();
      await restart();
      expect(progressLine()).toContain('2/3');
      expect(progressLine()).not.toContain('step4');
    });

    it('still reads the list of a turn the restart cut off, even with the next message already queued', async () => {
      emit('turn_input_committed');
      await phase('working');
      expect(progressLine()).toBe('null');
      write(plan('completed', 'completed', 'pending'));
      latestInput('om_next');
      await restart();
      expect(store.read(key())?.phase).toBe('ambiguous');
      expect(progressLine()).toContain('2/3');
    });

    it('keeps recovered SuperAgent scope on the persisted card destination after a session transfer', async () => {
      emit('turn_input_committed');
      await phase('working');
      registerBot({
        larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code', replyCardMode: 'unified',
        taskProgressInCard: true, disableStreamingCard: true, silentTurnReactions: true,
        superAgent: { enabled: true, routerSessionMode: 'unified', routerHomeChatId: 'oc_new_home' },
      });
      const tickets = new SuperAgentStore(superAgentDbPath(config.session.dataDir));
      try {
        tickets.createTicket({
          routerAppId: APP, title: 'PRIVATE NEW-HOME TICKET', status: 'running',
          originChatId: 'oc_unrelated_dm', originMessageId: 'om_private', now: 1000,
        });
      } finally {
        tickets.close();
      }

      ds.session.chatId = 'oc_new_home';
      ds.session.rootMessageId = 'oc_new_home';
      ds.session.scope = 'chat';
      ds.chatId = 'oc_new_home';
      ds.scope = 'chat';
      sessionStore.updateSession(ds.session);
      await restart();

      expect(store.read(key())).toMatchObject({ chatId: 'oc_source', rootId: 'om_source' });
      expect(mocks.patch).toHaveBeenCalled();
      expect(progressLine()).not.toContain('PRIVATE NEW-HOME TICKET');
    });
  });

  it('keeps the usage of its own turn', async () => {
    const answer = (tokens: number) => write({ type: 'assistant', message: { id: `msg_${tokens}`, role: 'assistant', model: 'claude-opus-4-1',
      content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: tokens, output_tokens: 1 } } });
    registerBot({ larkAppId: APP, larkAppSecret: 'test-secret', cliId: 'claude-code', replyCardMode: 'unified', taskProgressInCard: true,
      disableStreamingCard: true, silentTurnReactions: true, usageDisplay: 'streaming' });
    emit('turn_input_committed');
    await phase('working');
    answer(1000);
    emit('turn_terminal', { status: 'completed' });
    await phase('completed');
    await vi.waitFor(() => expect(store.read(key())?.publishPending).toBeFalsy());
    const usage = store.read(key())!.usage;
    expect(JSON.stringify(usage)).toMatch(/100[01]/);
    ds.currentTurnId = 'om_next';
    answer(70000);
    // The next turn's own card has refreshed the session-wide figures by now.
    expect(JSON.stringify(getSessionUsageSnapshot({ cliId: 'claude-code', sessionId: ds.session.sessionId, cwd: home, larkAppId: APP, fresh: true })))
      .toMatch(/7[01]00[0-9]/);
    await lateAnswer();
    expect(store.read(key())!.usage).toEqual(usage);
  });
});
