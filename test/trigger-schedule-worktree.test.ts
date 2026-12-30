import './helpers/require-fenced-data-dir.js';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { buildCodexAppTurnStartParams } from '../src/adapters/cli/codex-app-turn.js';
import { registerBot, synthesizeCoreOnlyBotConfig } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import { lookupNativeScheduleRegistration, reconcileIdempotencyLeasesOnBoot, triggerSessionTurn } from '../src/core/trigger-session.js';
import { withBotTurnMutation } from '../src/core/bot-turn-mutation-gate.js';
import { setOpeningFollowerHandOver } from '../src/core/opening-route.js';
import type { DaemonSession } from '../src/core/types.js';
import * as pool from '../src/core/worker-pool.js';
import { parseWecomConfig } from '../src/im/wecom/config/config.js';
import { wecomManagedCoreEnvironment } from '../src/im/wecom/config/managed-core-env.js';
import type { WecomBridge } from '../src/im/wecom/gateway/bridge.js';
import { executeSchedule, scheduleGroups } from '../src/im/wecom/gateway/bridge/schedules.js';
import { resolveAsyncTriggerState } from '../src/services/async-trigger-state.js';
import * as receipts from '../src/services/async-trigger-store.js';
import * as worktrees from '../src/services/default-worktree.js';
import * as slugs from '../src/services/worktree-slug-ai.js';
import * as leases from '../src/services/idempotency-store.js';
import * as sessions from '../src/services/session-store.js';
import type { TriggerRequest, TriggerResponse } from '../src/services/trigger-types.js';

const task = 'fixture-task-741';
let sequence = 0;

afterEach(() => {
  sessions.init('local_fixture');
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

// Exercise the gateway's real request, managed bot profile, trigger routing,
// SQLite session, idempotency lease and final_output handler. Hold the first
// poll until the test has driven the worker (or its launch failure) to terminal.
async function start(auto: boolean | 'git', promptInjection: 'none' | 'default' = 'default', fault?: string) {
  vi.stubEnv('BOTMUX_NATIVE_GATEWAY_CORE', '1');
  vi.stubEnv('BOTMUX_CORE_ONLY', '1');
  if (auto !== 'git') vi.useFakeTimers({ toFake: ['Date'] });
  const app = 'local_schedule_' + ++sequence;
  const base = mkdtempSync(join(config.session.dataDir, 'schedule-'));
  const checkout = join(base, 'checkout');
  mkdirSync(checkout);
  if (auto === 'git') {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: base });
    execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid',
      'commit', '-q', '--allow-empty', '-m', 'fixture'], { cwd: base });
  }
  const cfg = parseWecomConfig({
    botId: 'fixture', allowedUsers: ['owner'], secretEnv: 'UNUSED_TEST', coreUrl: 'http://127.0.0.1:32000',
    managedCore: {
      botId: app, cli: 'codex', port: 32000, stateDir: base, workingDirectory: base, backend: 'tmux',
      botConfig: { codexRpcInput: true, promptInjection, defaultWorkingDir: base, defaultWorkingDirAutoWorktree: !!auto },
    },
  });
  registerBot(synthesizeCoreOnlyBotConfig(wecomManagedCoreEnvironment(cfg)));
  sessions.init(app);
  const activeSessions = new Map<string, DaemonSession>();
  const deps = { larkAppId: app, activeSessions };
  const fork = vi.spyOn(pool, 'forkWorker').mockImplementation((_ds, _input, _turn, opts) => {
    if (fault === 'fork refused') return false;
    if (fault === 'fork threw') throw new Error('spawn failed');
    if (fault === 'still preparing') return true;
    opts?.onAdmission?.(fault === 'fork rejected' ? 'rejected' : 'accepted');
    return true;
  });
  const building = Promise.withResolvers<{ dir: string }>();
  const create = vi.spyOn(worktrees, 'maybeCreateDefaultWorktree');
  if (auto !== 'git') create.mockReturnValue(building.promise);
  const send = vi.fn(async () => {});
  const close = vi.fn(async (id: string) => {
    sessions.closeSession(id);
    activeSessions.clear();
    return { ok: true };
  });
  const poll = Promise.withResolvers<TriggerResponse>();
  const trigger = vi.fn((req: TriggerRequest) => triggerSessionTurn(req, deps));
  const bridge = {
    pendingGroupRevocations: new Map(),
    policy: () => ({ allowedUsers: ['owner'], blockedUsers: [], workingDirectory: base }),
    sanitize: (text: string) => text,
    state: { native: { openGroups: { 'group:room': 1 }, seenGroups: { room: Date.now() } } },
    options: {
      botId: cfg.botId, connectionId: 'fixture', coreIdentity: app, transport: { send },
      core: { trigger, result: () => poll.promise, close, interrupt: vi.fn() },
    },
  } as unknown as WecomBridge;
  const run = executeSchedule(bridge, {
    ...scheduleGroups(bridge)[0], prompt: task, runId: app, stillCurrent: () => true,
  }).then(() => 'sent', (error: Error) => error.message);
  const req = trigger.mock.calls[0][0];
  const response = await trigger.mock.results[0].value;
  expect(response).toMatchObject({ ok: true, action: 'queued' });
  const sid = response.target!.sessionId!;
  const tid = response.triggerId!;
  const ds = [...activeSessions.values()][0];
  const replay = () => triggerSessionTurn(req, deps);
  const read = () => resolveAsyncTriggerState({
    sessionId: sid, requestedTriggerId: tid, liveActive: activeSessions.size !== 0,
    storedStatus: sessions.getOwnedSession(sid)?.status === 'closed' ? 'closed' : 'open',
    memTriggerId: tid, memResult: activeSessions.size ? ds.asyncTriggerResults?.get(tid) : undefined,
    persisted: receipts.lookup(sid, tid),
  });
  return { app, activeSessions, req, sid, tid, ds, fork, base, checkout, send, close, create, replay, read,
    finish: () => { poll.resolve(read()); return run; },
    created: (dir = checkout) => building.resolve({ dir }), failed: building.reject };
}

it('finds a delayed admission after the gateway times out without dispatching again or taking another session', async () => {
  const ctx = await start(false);
  const deps = { larkAppId: ctx.app, activeSessions: ctx.activeSessions };
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const mutation = withBotTurnMutation(ctx.app, async () => {
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  const key = 'wecom-schedule:delayed';
  const pending = triggerSessionTurn({
    ...ctx.req, source: { ...ctx.req.source, requestId: 'delayed' },
    options: { ...ctx.req.options, idempotencyKey: key },
  }, deps);
  vi.setSystemTime(Date.now() + 16_000);
  const lookup = lookupNativeScheduleRegistration(deps, key);
  release.resolve();
  await mutation;
  const admitted = await pending;
  const sid = admitted.target!.sessionId!;
  expect(await lookup).toEqual({ ok: true, idempotencyKey: key, sessionId: sid, triggerId: admitted.triggerId, pending: true });
  expect(ctx.fork).toHaveBeenCalledTimes(2);
  expect(sid).not.toBe(ctx.sid);
  expect(await lookupNativeScheduleRegistration({ ...deps, larkAppId: 'other' }, key)).toBeUndefined();
  const ds = [...ctx.activeSessions.values()].find(s => s.session.sessionId === sid)!;
  ds.latestAsyncTriggerId = 'subsequent-turn';
  expect(await lookupNativeScheduleRegistration(deps, key)).toBeUndefined();
  sessions.closeSession(sid);
  pool.__testOnly_deliverFinalOutput(ctx.ds, { type: 'final_output', turnId: ctx.tid,
    content: 'BOTMUX_NOTHING_TO_SEND', lastUuid: ctx.tid }, 'test', 0);
  expect(await ctx.finish()).toBe('wecom_schedule_execution_failed');
  expect(ctx.send).not.toHaveBeenCalled();
});

it('isolates simultaneous schedules with the same title without depending on model-generated branch names', async () => {
  const slug = vi.spyOn(slugs, 'worktreeSlugFromContextAI').mockResolvedValue('same-title');
  const ctx = await start('git');
  const { app, activeSessions, req, fork } = ctx;
  const other = await triggerSessionTurn({
    ...req, source: { ...req.source, requestId: 'second' },
    options: { ...req.options, idempotencyKey: 'wecom-schedule:second' },
  }, { larkAppId: app, activeSessions });
  expect(other).toMatchObject({ ok: true, action: 'queued' });
  await vi.waitFor(() => expect([...activeSessions.values()].some(ds => ds.worktreeCreating)).toBe(false),
    { timeout: 10_000 });
  expect(fork).toHaveBeenCalledTimes(2);
  const dirs = fork.mock.calls.map(([ds]) => ds.workingDir!);
  expect(new Set(dirs).size).toBe(2);
  for (const dir of dirs) {
    expect(dir).not.toBe(ctx.base);
    expect(existsSync(join(dir, '.git'))).toBe(true);
  }
  expect(slug).not.toHaveBeenCalled();
  for (const [ds, , turn] of fork.mock.calls) {
    if (typeof turn !== 'object' || !turn.turnId) throw new Error('missing execution id');
    pool.__testOnly_deliverFinalOutput(ds, { type: 'final_output', turnId: turn.turnId,
      content: ds === ctx.ds ? 'first' : 'second', lastUuid: turn.turnId }, 'test', 0);
  }
  expect(await ctx.finish()).toBe('sent');
  expect(ctx.send.mock.calls).toEqual([['room', 'first']]);
  expect(receipts.lookup(other.target!.sessionId!, other.triggerId!)?.result.status).toBe('completed');
  sessions.closeSession(other.target!.sessionId!);
}, 15_000);

it.each([
  [false, 'none'], [false, 'default'], [true, 'none'], [true, 'default'],
] as const)('runs the scheduled RPC input once (auto=%s, injection=%s)', async (auto, injection) => {
  const ctx = await start(auto, injection);
  const { app, sid, tid, ds, req, fork, checkout, base } = ctx;
  expect(ctx.read()).toMatchObject({ state: 'running' });
  expect(receipts.lookup(sid, tid)).toMatchObject({ ownerLarkAppId: app, result: { status: 'pending' } });
  expect(leases.lookup(app, req.options!.idempotencyKey!)).toMatchObject({ sessionId: sid, triggerId: tid, state: 'attempting' });
  if (auto) {
    expect(fork).not.toHaveBeenCalled();
    vi.setSystemTime(Date.now() + 20_000);
    expect(await ctx.replay()).toMatchObject({ ok: true, idempotent: true, triggerId: tid });
    expect(ctx.create).toHaveBeenCalledTimes(1);
    ctx.created();
  }
  await vi.waitFor(() => expect(fork).toHaveBeenCalledTimes(1));
  expect(ds.workingDir).toBe(auto ? checkout : base);
  expect(sessions.getSessionFresh(sid)?.workingDir).toBe(ds.workingDir);
  const [, input, turn] = fork.mock.calls[0];
  expect(turn).toMatchObject({ turnId: tid, atMostOnce: true });
  if (typeof input === 'string') throw new Error('expected a structured Codex input');
  expect(pool.codexAppCleanInputAcceptedForSession(ds)).toBe(true);
  const { params, structured } = buildCodexAppTurnStartParams({
    threadId: 'thread', cwd: ds.workingDir!, legacyContent: input.content,
    codexAppInput: input.codexAppInput, codexVersion: { major: 0, minor: 144, patch: 1 },
  });
  expect(structured).toBe(true);
  expect(JSON.stringify(params).split(task)).toHaveLength(2);
  if (injection === 'none') {
    expect(params.input[0].text).toContain(task);
    expect(Object.keys(params.additionalContext ?? {})).toEqual([]);
  }
  pool.__testOnly_deliverFinalOutput(ds, { type: 'final_output', turnId: tid, content: 'fixture result', lastUuid: tid }, 'test', 0);
  expect(ctx.read()).toMatchObject({ state: 'completed' });
  expect(await ctx.finish()).toBe('sent');
  expect(ctx.send).toHaveBeenCalledTimes(1);
  expect(ctx.send).toHaveBeenCalledWith('room', 'fixture result');
  expect(ctx.close).toHaveBeenCalledWith(sid);
  expect(ctx.read()).toMatchObject({ state: 'completed', output: { content: 'fixture result' } });
  expect(await ctx.replay()).toMatchObject({ ok: true, idempotent: true, triggerId: tid });
  expect(fork).toHaveBeenCalledTimes(1);
});

it.each([
  [true, 'error'], [true, 'fallback'], [true, 'fork refused'], [true, 'fork threw'], [true, 'fork rejected'],
  [false, 'fork refused'], [false, 'fork rejected'],
] as const)('fails without a replay or group send (auto=%s, fault=%s)', async (auto, fault) => {
  const ctx = await start(auto, 'default', fault);
  const { tid, sid, fork } = ctx;
  if (auto) {
    expect(ctx.read()).toMatchObject({ state: 'running' });
    if (fault === 'error') ctx.failed(new Error('git failed'));
    else ctx.created(fault === 'fallback' ? ctx.base : ctx.checkout);
  }
  await vi.waitFor(() => expect(ctx.read()).toMatchObject({ state: 'failed' }));
  expect(receipts.lookup(sid, tid)?.result.status).toBe('failed');
  expect(await ctx.finish()).toBe('wecom_schedule_execution_failed');
  expect(ctx.send).not.toHaveBeenCalled();
  expect(ctx.close).toHaveBeenCalledWith(sid);
  expect(await ctx.replay()).toMatchObject({ state: 'failed', idempotent: true });
  expect(ctx.create).toHaveBeenCalledTimes(auto ? 1 : 0);
  expect(fork).toHaveBeenCalledTimes(fault.startsWith('fork') ? 1 : 0);
});

it.each([
  ['the worktree opening starts', undefined],
  ['the worktree cannot be created', 'error'],
  ['the worktree opening is refused', 'fork refused'],
] as const)('hands over a turn queued behind the opening once %s (#6906)', async (_name, fault) => {
  const handOver = vi.fn();
  setOpeningFollowerHandOver(handOver);
  try {
    const ctx = await start(true, 'default', fault);
    ctx.ds.session.queuedActivationTail = [
      { id: 'tail-1', order: 1, turnId: 'follower', userPrompt: 'later', cliInput: { content: 'later' } },
    ];
    expect(ctx.ds.initialStartPending).toBe(true);
    expect(handOver).not.toHaveBeenCalled();
    if (fault === 'error') ctx.failed(new Error('git failed'));
    else ctx.created();
    await vi.waitFor(() => expect(ctx.ds.worktreeCreating).toBe(false));
    expect(ctx.fork).toHaveBeenCalledTimes(fault === 'error' ? 0 : 1);
    expect(handOver.mock.calls).toEqual([[ctx.ds]]);
    // The release keeps the route until it has dealt with the queue.
    expect(ctx.ds.initialStartPending).toBe(true);
    if (!fault) pool.__testOnly_deliverFinalOutput(ctx.ds, { type: 'final_output', turnId: ctx.tid, content: 'done', lastUuid: ctx.tid }, 'test', 0);
    await ctx.finish();
  } finally {
    setOpeningFollowerHandOver(() => {});
  }
});

it.each(['accepted', 'rejected'] as const)('keeps the queued turn behind a worktree opening still being prepared until it is %s (#6906)', async outcome => {
  const handOver = vi.fn();
  setOpeningFollowerHandOver(handOver);
  try {
    const ctx = await start(true, 'default', 'still preparing');
    ctx.ds.session.queuedActivationTail = [
      { id: 'tail-1', order: 1, turnId: 'follower', userPrompt: 'later', cliInput: { content: 'later' } },
    ];
    ctx.created();
    await vi.waitFor(() => expect(ctx.ds.worktreeCreating).toBe(false));
    expect(ctx.fork).toHaveBeenCalledTimes(1);
    // Protected egress DNS: the fork returned true and has reported nothing yet.
    expect(handOver).not.toHaveBeenCalled();
    expect(ctx.ds.initialStartPending).toBe(true);
    ctx.fork.mock.calls[0]![3]!.onAdmission!(outcome);
    expect(handOver.mock.calls).toEqual([[ctx.ds]]);
    if (outcome === 'accepted') pool.__testOnly_deliverFinalOutput(ctx.ds, { type: 'final_output', turnId: ctx.tid, content: 'done', lastUuid: ctx.tid }, 'test', 0);
    await ctx.finish();
  } finally {
    setOpeningFollowerHandOver(() => {});
  }
});

it('retries only settlement when the first failure write was unavailable', async () => {
  const ctx = await start(true);
  vi.spyOn(receipts, 'recordFailedStrict').mockImplementationOnce(() => { throw new Error('disk unavailable'); });
  ctx.failed(new Error('git failed'));
  await vi.waitFor(() => expect(ctx.ds.worktreeCreating).toBe(false));
  expect(receipts.lookup(ctx.sid, ctx.tid)?.result.status).toBe('pending');
  expect(await ctx.replay()).toMatchObject({ state: 'failed', idempotent: true });
  expect(receipts.lookup(ctx.sid, ctx.tid)?.result.status).toBe('failed');
  expect(ctx.create).toHaveBeenCalledTimes(1);
  expect(ctx.fork).not.toHaveBeenCalled();
  expect(await ctx.finish()).toBe('wecom_schedule_execution_failed');
  expect(ctx.send).not.toHaveBeenCalled();
});

it.each(['closed', 'interrupted', 'restart'])('drops a late worktree after %s', async event => {
  const ctx = await start(true);
  const { sid, tid, app, ds } = ctx;
  expect(ctx.read()).toMatchObject({ state: 'running' });
  if (event === 'closed') {
    sessions.closeSession(sid);
    ctx.activeSessions.clear();
  } else if (event === 'interrupted') {
    // The durable boundary must win even if the in-memory copy is stale.
    receipts.recordInterruptedStrict(sid, tid, Date.now(), app);
  } else {
    // A replacement daemon has already terminalized the old boot's lease.
    expect(await reconcileIdempotencyLeasesOnBoot(app, 'new-boot')).toContain(sid);
    expect(receipts.lookup(sid, tid)?.result.status).toBe('failed');
  }
  ctx.created();
  await vi.waitFor(() => expect(ds.worktreeCreating).toBe(false));
  expect(ctx.fork).not.toHaveBeenCalled();
  if (event === 'interrupted') expect(receipts.lookup(sid, tid)?.result.status).toBe('interrupted');
  else expect(sessions.getSessionFresh(sid)?.status).toBe('closed');
  expect(await ctx.replay()).toMatchObject({ state: 'failed', idempotent: true });
  expect(await ctx.finish()).toBe('wecom_schedule_execution_failed');
  expect(ctx.send).not.toHaveBeenCalled();
});
