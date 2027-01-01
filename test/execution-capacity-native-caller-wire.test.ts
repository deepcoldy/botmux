import './helpers/require-fenced-data-dir.js';
import { readIndependentCapacityLedger } from './helpers/execution-capacity-sql-reader.js';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeSessionKey, type DaemonSession } from '../src/core/types.js';
import { beginReplyTargetTurn } from '../src/core/reply-target.js';
import { taskContinuationSourceOpenId } from '../src/core/task-continuation-caller.js';
import type { SessionContractBootstrap } from '../src/services/session-contract.js';

let dataDir: string;
const external = vi.hoisted(() => ({ spawned: vi.fn(), reply: vi.fn(), create: vi.fn() }));
vi.mock('../src/config.js', async original => {
  const actual = await original<typeof import('../src/config.js')>();
  return { ...actual, config: { ...actual.config, session: { get dataDir() { return dataDir; } } } };
});
vi.mock('../src/core/self-spawn.js', async original => ({
  ...await original<typeof import('../src/core/self-spawn.js')>(), spawnWorker: (...args: unknown[]) => external.spawned(...args),
}));
vi.mock('@larksuiteoapi/node-sdk', () => ({ Client: class {} }));
vi.mock('../src/bot-registry.js', async original => ({
  ...await original<typeof import('../src/bot-registry.js')>(),
  getBotClient: () => ({ im: { v1: { message: { reply: external.reply, create: external.create } } } }),
}));
import { registerBot, getBot } from '../src/bot-registry.js';
import { trustedCallerFromInbound } from '../src/core/inbound-trusted-caller.js';
import { canTalk, evaluateBotTalk } from '../src/im/lark/event-dispatcher.js';
import { applyPlatformTeamSync } from '../src/services/platform-team-store.js';
import { invalidateGlobalConfigCache } from '../src/global-config.js';
import { __testOnly_resetLarkGate } from '../src/im/lark/api-gate.js';
import * as store from '../src/services/session-store.js';
import {
  forkWorker, forkAdoptWorker, initWorkerPool, setActiveSessionsRegistry, sendWorkerInput,
  drainExecutionCapacityQueue, resumeExecutionCapacityQueue,
  __testOnly_executionCapacityRuntimeMetadata,
} from '../src/core/worker-pool.js';

const APP = 'native_caller_wire';
const OUT = process.env.NATIVE_CALLER_EVIDENCE;
const sessions = new Map<string, DaemonSession>();
interface ExternalWorker extends ChildProcess { messages: any[]; bootstrap?: SessionContractBootstrap }
const children: ExternalWorker[] = [];
let observer: DatabaseSync | undefined;
let originalConfigEnv: string | undefined;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const record = (ds: DaemonSession) => store.readExecutionCapacityState(APP)!.records[ds.session.sessionId];
const microtasks = () => vi.advanceTimersByTimeAsync(0);
function snapshot(ds: DaemonSession) {
  return readIndependentCapacityLedger(observer!).records[ds.session.sessionId];
}
function save(label: string, value: Record<string, unknown>) {
  if (!OUT) return;
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, `${label}.json`), JSON.stringify({ label, fixtureReady: true,
    runtime: process.version, execPath: process.execPath, pid: process.pid, ...value }, null, 2));
}
function fakeWorker(): ExternalWorker {
  const w = Object.assign(new EventEmitter(), { pid: 99999999, connected: true, killed: false,
    exitCode: null, signalCode: null, stdout: new EventEmitter(), stderr: new EventEmitter(),
    messages: [] as any[], kill: vi.fn(() => true) }) as unknown as ExternalWorker;
  w.send = vi.fn((message: any, ...args: any[]) => {
    w.messages.push(structuredClone(message));
    if (message.type === 'init') w.bootstrap = message.sessionContract;
    args.find(arg => typeof arg === 'function')?.(null);
    return true;
  }) as ChildProcess['send'];
  children.push(w);
  return w;
}
function make(label: string, adopt: boolean): DaemonSession {
  const row = store.createSession(`oc_native-caller_${label}`, `om_native-caller_${label}`, label, 'group', 'thread');
  row.larkAppId = APP; row.creatorOpenId = 'ou_native-caller_immutable_creator';
  row.ownerOpenId = 'ou_native-caller_distinct_owner'; row.lastCallerOpenId = 'ou_native-caller_unrelated_last_caller';
  const ds = { session: row, larkAppId: APP, chatId: row.chatId, chatType: 'group', scope: 'thread',
    worker: null, workerPort: null, workerToken: null, hasHistory: adopt,
    lastScreenStatus: 'idle', spawnedAt: Date.now(), lastMessageAt: Date.now() } as DaemonSession;
  if (adopt) {
    ds.adoptedFrom = { source: 'tmux', cliId: 'codex', tmuxTarget: `native-caller-private:${label}`,
      cwd: dataDir, sessionId: `native-native-caller-${label}` } as any;
    row.adoptedFrom = ds.adoptedFrom;
  }
  store.updateSession(row); sessions.set(activeSessionKey(ds), ds); return ds;
}
function attachPool() {
  setActiveSessionsRegistry(sessions);
  initWorkerPool({ larkAppId: APP, getSessionWorkingDir: () => dataDir,
    getActiveCount: () => [...sessions.values()].filter(ds => ds.worker).length,
    closeSession: () => {}, sessionReply: async () => 'om_native-caller_queue_notice' });
}
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(1000000);
  dataDir = mkdtempSync(join(tmpdir(), 'native-caller-wire-'));
  sessions.clear(); children.splice(0); __testOnly_resetLarkGate();
  external.spawned.mockReset().mockImplementation(fakeWorker);
  external.reply.mockReset().mockImplementation((request: any) => Promise.resolve({ code: 0,
    data: { message_id: `om_native-caller_aux_${request.data.uuid}` } }));
  external.create.mockReset().mockRejectedValue(new Error('unexpected external create'));
  originalConfigEnv = process.env.BOTMUX_GLOBAL_CONFIG_FILE;
  const path = join(dataDir, 'fixture-global.json');
  writeFileSync(path, JSON.stringify({ worker: { memoryAdmissionEnabled: false } }));
  process.env.BOTMUX_GLOBAL_CONFIG_FILE = path; invalidateGlobalConfigCache();
  registerBot({ larkAppId: APP, larkAppSecret: '', apiOnly: false, cliId: 'codex',
    executionConcurrency: { enabled: true, totalPerBot: 1, defaultPerInitiator: 1, maxWaitMs: 600000 } });
  store.init(APP); attachPool(); resumeExecutionCapacityQueue();
  observer = new DatabaseSync(join(store.sessionStoreSqliteDir(APP, dataDir), 'sessions.db'), { readOnly: true });
});
afterEach(async () => {
  for (const w of children) if (w.exitCode === null) {
    Object.assign(w, { exitCode: 0, connected: false, killed: true }); w.emit('exit', 0, null);
  }
  await microtasks();
  setActiveSessionsRegistry(undefined);
  initWorkerPool({ getSessionWorkingDir: () => dataDir, getActiveCount: () => 0,
    closeSession: () => {}, sessionReply: async () => 'fixture' });
  observer?.close(); observer = undefined;
  if (originalConfigEnv === undefined) delete process.env.BOTMUX_GLOBAL_CONFIG_FILE;
  else process.env.BOTMUX_GLOBAL_CONFIG_FILE = originalConfigEnv;
  invalidateGlobalConfigCache(); vi.useRealTimers(); rmSync(dataDir, { recursive: true, force: true });
});

async function scenario(kind: 'fork' | 'adopt', mode: 'allowed' | 'revoked' | 'revoked-legacy' | 'canonical-allowed' | 'canonical-revoked') {
  const canonicalOnly = mode.startsWith('canonical-');
  const revoked = mode === 'revoked' || mode === 'revoked-legacy' || mode === 'canonical-revoked';
  const adopt = kind === 'adopt', owner = make(`owner-${kind}-${mode}`, adopt), waiting = make(`waiting-${kind}-${mode}`, adopt);
  const caller = { requestLarkAppId: APP, requestUserOpenId: 'ou_native-caller_revocable_action_caller', senderType: 'user' as const };
  const turnId = `native-caller-${kind}-${mode}`;
  const input = `exact-native-caller-${kind}-${mode}-input`;
  expect(caller.requestUserOpenId).not.toBe(waiting.session.creatorOpenId);
  if (adopt) {
    expect(forkAdoptWorker(owner, { prompt: '', turnId: `${turnId}-holding` })).toBe('accepted');
    expect(forkAdoptWorker(waiting, { prompt: input, turnId, trustedCaller: caller })).toBe('accepted');
  } else {
    expect(forkWorker(owner, 'holding-startup', `${turnId}-holding`)).toBe(true);
    expect(forkWorker(waiting, input, { resume: false, turnId, trustedCaller: caller })).toBe(true);
  }
  await microtasks();
  expect(external.spawned).toHaveBeenCalledTimes(1);
  expect(record(waiting).phase).toBe('waiting_for_capacity');
  const original = snapshot(waiting);
  expect(original.pending[0].payload.content).toBe(input);
  expect(original.pending[0].payload.trustedCaller).toBeUndefined();
  if (mode === 'revoked-legacy' || canonicalOnly) {
    store.mutateExecutionCapacity(APP, state => {
      const request = state.records[waiting.session.sessionId].pending[0];
      if (mode === 'revoked-legacy') delete request.trustedCaller;
      if (canonicalOnly) {
        delete request.payload.trustedCaller;
        delete request.inputOptions?.trustedCaller;
        if (typeof request.resume === 'object' && request.resume !== null) delete request.resume.trustedCaller;
        delete request.adoptOptions?.trustedCaller;
      }
    });
    store.init(APP); // Reopen real SQL; never overwrite a fake capacity store.
    if (canonicalOnly) {
      attachPool(); // Lose launch-option maps as a newly attached pool does.
      expect(__testOnly_executionCapacityRuntimeMetadata().waiterOptionIds).toEqual([]);
      expect(__testOnly_executionCapacityRuntimeMetadata().adoptWaiterIds).toEqual([]);
      resumeExecutionCapacityQueue();
    }
  }
  const queued = snapshot(waiting);
  const heldToken = snapshot(owner).token;
  if (revoked) getBot(APP).resolvedBlockedUsers.push(caller.requestUserOpenId);
  expect(canTalk(APP, waiting.chatId, waiting.session.creatorOpenId, undefined, undefined, waiting.chatType),
    'creator remains independently allowed').toBe(true);
  expect(canTalk(APP, waiting.chatId, caller.requestUserOpenId, undefined, undefined, waiting.chatType)).toBe(!revoked);
  getBot(APP).config.executionConcurrency = { enabled: true, totalPerBot: 2, defaultPerInitiator: 2, maxWaitMs: 600000 };
  drainExecutionCapacityQueue(); await microtasks();
  const after = snapshot(waiting);
  const worker = waiting.worker as ExternalWorker | null;
  if (worker) { worker.emit('message', { type: 'worker_ipc_ready' }); await microtasks(); }
  const init = worker?.messages.find(message => message.type === 'init');
  const label = `NATIVE-CALLER-${canonicalOnly ? 'CANONICAL' : 'WIRE'}-${kind.toUpperCase()}-${mode}`;
  save(label, { kind, mode, revoked, canonicalOnly, caller, creator: waiting.session.creatorOpenId,
    owner: waiting.session.ownerOpenId, lastCaller: waiting.session.lastCallerOpenId,
    queued, queuedInputHash: digest(queued.pending), after, spawned: external.spawned.mock.calls.length,
    heldToken, ownerTokenAfter: snapshot(owner).token,
    nativeInit: init ? { type: init.type, prompt: init.prompt, turnId: init.turnId,
      adoptMode: init.adoptMode, trustedCaller: init.trustedCaller, contractVersion: init.sessionContract?.version } : null });
  expect(external.spawned, 'revoked caller must never get a worker permit').toHaveBeenCalledTimes(revoked ? 1 : 2);
  expect(snapshot(owner).token).toBe(heldToken);
  expect(owner.worker).not.toBeNull();
  if (revoked) {
    expect(worker).toBeNull(); expect(init).toBeUndefined();
    expect(after).toMatchObject({ phase: 'rejected', reason: 'permission_revoked' });
    expect(after.token).toBeUndefined();
    expect(after.history[0]).toMatchObject({ turnId, outcome: 'rejected', payload: { content: input } });
  } else {
    expect(worker).not.toBeNull(); expect(after.token).toBeDefined();
    expect(init, 'native worker init boundary must run').toBeDefined();
    expect(init.sessionContract?.version, 'real controller v2 bootstrap, not a fabricated init').toBe(2);
    expect(init).toMatchObject({ prompt: input, turnId, ...(adopt ? { adoptMode: true } : {}) });
    expect(init.trustedCaller, 'actual init must use the frozen action caller, not creator/owner/old options').toEqual(caller);
  }
}

describe('native caller permission at the real SQL and native init boundary', () => {
  for (const kind of ['fork', 'adopt'] as const) {
    for (const mode of ['allowed', 'revoked', 'revoked-legacy'] as const)
      it(`NATIVE-CALLER-WIRE-${kind.toUpperCase()}-${mode}: caller permission remains distinct from immutable creator`, () => scenario(kind, mode));
    for (const mode of ['canonical-allowed', 'canonical-revoked'] as const)
      it(`NATIVE-CALLER-CANONICAL-${kind.toUpperCase()}-${mode}: reopened canonical-only caller survives launch-map loss through native init`, () => scenario(kind, mode));
  }
});

describe('app-only and openId-only bot caller recovery', () => {
  for (const kind of ['fork', 'adopt'] as const) {
    for (const appOnly of [true, false] as const) {
      it(`${appOnly ? 'app-only' : 'openId-only'} team-group bot remains admissible after SQL reopen (${kind})`, async () => {
        const adopt = kind === 'adopt';
        registerBot({
          larkAppId: APP, larkAppSecret: '', apiOnly: false, cliId: 'codex',
          allowedUsers: ['ou_native-caller_immutable_creator', 'ou_admin_only'],
          executionConcurrency: { enabled: true, totalPerBot: 1, defaultPerInitiator: 1, maxWaitMs: 600000 },
        });
        const owner = make(`bot-owner-${kind}-${appOnly}`, adopt);
        const waiting = make(`bot-waiting-${kind}-${appOnly}`, adopt);
        applyPlatformTeamSync(dataDir, {
          rev: `team-group-${kind}-${appOnly}`,
          teams: [{
            teamId: 'team', teamName: 'Team', groupChatIds: [waiting.chatId],
            bots: [{ appId: APP, unionId: 'on_receiver' }], memberUnionIds: [],
          }],
        });
        const caller = await trustedCallerFromInbound({
          larkAppId: APP,
          ...(appOnly
            ? { senderAppId: 'cli_team_bot' }
            : { senderOpenId: 'ou_team_bot' }),
          senderIsBot: true,
          daemonCommandOperate: { botSender: true },
        }, { resolveMessageSenderUnionId: async () => null });
        expect(caller).toBeDefined();
        const turnId = `team-bot-${kind}-${appOnly}`;
        const input = `exact-${turnId}-input`;

        // The live bot predicate admits both identities through the team group;
        // the human predicate used by the old drain rejects them on a restricted bot.
        expect(evaluateBotTalk(APP, waiting.chatId, caller!.requestUserOpenId,
          caller!.requestUserUnionId, caller!.senderAppId).allowed).toBe(true);
        expect(canTalk(APP, waiting.chatId, caller!.requestUserOpenId,
          undefined, caller!.requestUserUnionId, 'group')).toBe(false);
        expect(forkWorker(owner, 'holding-startup', `${turnId}-holding`, {
          requestLarkAppId: APP, requestUserOpenId: 'ou_admin_only', senderType: 'user',
        } as any)).toBe(true);
        if (adopt) {
          expect(forkAdoptWorker(waiting, { prompt: input, turnId, trustedCaller: caller })).toBe('accepted');
        } else {
          expect(forkWorker(waiting, input, { resume: false, turnId, trustedCaller: caller })).toBe(true);
        }
        await microtasks();
        expect(external.spawned).toHaveBeenCalledTimes(1);
        expect(record(waiting).phase).toBe('waiting_for_capacity');

        // Reopen real SQLite and drop all in-memory launch-option maps, exactly
        // as a daemon restart would. The bot caller must survive the drain.
        store.init(APP);
        attachPool();
        expect(__testOnly_executionCapacityRuntimeMetadata().waiterOptionIds).toEqual([]);
        expect(__testOnly_executionCapacityRuntimeMetadata().adoptWaiterIds).toEqual([]);
        resumeExecutionCapacityQueue();
        getBot(APP).config.executionConcurrency = { enabled: true, totalPerBot: 2, defaultPerInitiator: 2, maxWaitMs: 600000 };
        drainExecutionCapacityQueue();
        await microtasks();

        expect(external.spawned).toHaveBeenCalledTimes(2);
        expect(snapshot(waiting).token).toBeDefined();
        expect(snapshot(waiting).reason).not.toBe('permission_revoked');
        const worker = waiting.worker as ExternalWorker;
        expect(worker).not.toBeNull();
        worker.emit('message', { type: 'worker_ipc_ready' });
        await microtasks();
        const init = worker.messages.find(message => message.type === 'init');
        expect(init).toMatchObject({ prompt: input, turnId, trustedCaller: caller });
      });
    }
  }
});

describe('continuation recovery at the real native init boundary', () => {
  it.each([false, true])('preserves receive-only policy at cold native init (persisted wait %s)', async queued => {
    const ds = make('receive-only-cold-input', false);
    ds.session.cliId = 'codex-app';
    store.updateSession(ds.session);
    ds.session.executionCapacity = { phase: 'idle', initiator: ds.session.creatorOpenId!, pendingInputs: 0 };
    if (queued) {
      expect(forkWorker(make('capacity-holder', false), 'hold slot', 'om_holder')).toBe(true);
      await microtasks();
    }

    expect(sendWorkerInput(ds, 'queued root', 'om_receive_only', { codexAppReceiveSteer: true })).toBe(true);
    if (queued) {
      expect(snapshot(ds).pending[0].inputOptions?.codexAppReceiveSteer).toBe(true);
      store.init(APP);
      attachPool();
      expect(__testOnly_executionCapacityRuntimeMetadata().waiterOptionIds).toEqual([]);
      resumeExecutionCapacityQueue();
      getBot(APP).config.executionConcurrency = { enabled: true, totalPerBot: 2, defaultPerInitiator: 2, maxWaitMs: 600000 };
      drainExecutionCapacityQueue();
    }
    await microtasks();
    const worker = ds.worker as ExternalWorker | null;
    expect(worker).not.toBeNull();
    worker!.emit('message', { type: 'worker_ipc_ready' });
    await microtasks();
    const init = worker!.messages.find(message => message.type === 'init');
    expect(init).toMatchObject({ type: 'init', turnId: 'om_receive_only', codexAppReceiveSteer: true });
    expect(init.codexAppSteerable).toBeUndefined();
  });

  it('passes the current source-turn registry to the successor worker', async () => {
    const ds = make('continuation-restore', false);
    beginReplyTargetTurn(ds, undefined, 'om_continuation_source', '2026-12-15T00:00:00.000Z', {
      senderOpenId: 'ou_continuation_human',
      participants: [{ openId: 'ou_continuation_human', isBot: false }],
      sourceMessageId: 'om_continuation_source',
    });
    store.updateSession(ds.session);

    expect(forkWorker(ds, 'resume with journaled inputs', { resume: true, turnId: 'om_restore_open' })).toBe(true);
    await microtasks();
    const worker = ds.worker as ExternalWorker;
    worker.emit('message', { type: 'worker_ipc_ready' });
    await microtasks();

    const init = worker.messages.find(message => message.type === 'init');
    expect(init).toBeDefined();
    expect(init.taskContinuationSourceRegistry).not.toBe(ds.session);
    expect(taskContinuationSourceOpenId(
      init.taskContinuationSourceRegistry,
      'om_continuation_source',
    )).toBe('ou_continuation_human');
  });
});
