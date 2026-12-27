/**
 * Behavioral regression tests for workflow-node-daemon lifecycle races and
 * protocol boundaries:
 * 1. Queued/revoked handoff turn interception across marker overwrite,
 *    bounded per-session pending-turn tracking, non-main onTurnStarted
 *    revocation guard, onTurnSettled revocation guard, and closeMainMarkerIfOver
 *    interrupting/recording revoked attempts.
 * 2. Concurrent main-topic startSelfTurn admission mutex (inFlightMainTopic),
 *    admitInbound visibility of in-flight main-topic claims, finally release on
 *    error, and graceful handling of readJournal failures.
 * 3. wake() retry on both rejected network errors and non-200 responses, with
 *    warning after a second failure.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createWorkflowNodeDaemon, type WorkflowNodeDaemonDeps } from '../src/core/workflow-node-daemon.js';
import { BotRun, cleanupBotRuns, reportDag, trackTempDir } from './helpers/v3-external-harness.js';
import { CHAT, MAIN, SECRET, handoffWorld, nonceOf } from './helpers/workflow-handoff-harness.js';
import { authorizeRun } from './helpers/workflow-identity-world.js';
import { activeSessionKey, sessionKey, type DaemonSession } from '../src/core/types.js';
import type { WorkflowNodeSessionMarker } from '../src/types.js';
import {
  createWorkflowHandoffBinding,
  lookupWorkflowHandoff,
  readDispatchRegistryLoose,
  recordWorkflowHandoffBinding,
  revokeWorkflowHandoff,
} from '../src/core/workflow-handoff-binding.js';

const ROOT = 'om_main_topic';
const BINDING = { larkAppId: MAIN, chatId: CHAT, chatType: 'group' as const, rootMessageId: ROOT };
const UNPINNED = { kind: 'default' } as const;

const eventually = (assertion: () => void) => vi.waitFor(assertion, { timeout: 10_000, interval: 10 });
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 25));

afterEach(() => cleanupBotRuns());

function makeSession(
  sessionId: string,
  marker?: WorkflowNodeSessionMarker,
  opts: { root?: string; larkAppId?: string; status?: string; workerGeneration?: number } = {},
): DaemonSession {
  const root = opts.root ?? marker?.publishRoot ?? ROOT;
  return {
    session: {
      sessionId,
      rootMessageId: root,
      status: opts.status ?? 'active',
      ...(marker ? { workflowNode: marker } : {}),
    },
    larkAppId: opts.larkAppId ?? 'cli_a',
    chatId: CHAT,
    chatType: 'group',
    scope: 'thread',
    workerGeneration: opts.workerGeneration ?? 1,
  } as unknown as DaemonSession;
}

function makeDaemon(
  self: string,
  dataDir: string,
  baseDir: string,
  run: BotRun,
  overrides: Partial<WorkflowNodeDaemonDeps> = {},
) {
  const posted: Array<{ port: number; path: string; body: any }> = [];
  const interrupted: string[] = [];
  const withdrawn: string[] = [];
  const warnings: string[] = [];
  const sessions: DaemonSession[] = [];
  let cardSeq = 0;
  const deps: WorkflowNodeDaemonDeps = {
    selfLarkAppId: () => self,
    dataDir: () => dataDir,
    baseDir: () => baseDir,
    sendCard: async () => `om_node_card_${++cardSeq}`,
    replyCard: async () => `om_handoff_card_${++cardSeq}`,
    patchCard: async () => {},
    resolveBotInChat: async () => ({ ok: true, openId: 'ou_x' }),
    targetOpensTopicSessions: async () => 'yes',
    daemonPort: (appId) => (appId === MAIN ? 4100 : undefined),
    hostSecret: () => 'host-secret',
    bindingSecret: () => SECRET,
    postDaemon: async (port, path, body) => {
      posted.push({ port, path, body });
      return { status: 200, body: { ok: true } };
    },
    ensureGrant: async () => {},
    loadSessions: () => [],
    isProcessAlive: () => true,
    activeSessions: () => sessions,
    updateSession: () => {},
    getSessionWorkingDir: (ds: DaemonSession) => ds.workingDir ?? ds.session.workingDir ?? '',
    findNodeSession: (anchor, appId) => [...deps.activeSessions()].find((ds) => activeSessionKey(ds) === sessionKey(anchor, appId)),
    interruptTurn: (ds, opts) => {
      interrupted.push(`${ds.session.sessionId}${opts?.evenIfIdle ? ':force' : ''}`);
      return true;
    },
    withdrawHandoffIdentity: async (ds, turnId) => {
      withdrawn.push(`${ds.session.sessionId}:${turnId}`);
    },
    proveBotSender: async () => true,
    noticeRetryMs: 5,
    deliverSelfTurn: async () => ({ sessionId: 'self-session' }),
    prepareTurnIdentity: async () => {},
    attachmentsDir: (appId, messageId) => join(dataDir, 'attachments', appId, messageId),
    loadRun: () => ({ dag: run.dag, nodeExecutor: 'bot', chatId: CHAT, title: 't' }),
    botWorkingDirConfig: () => ({}),
    daemonAppliesNodeWorkingDir: () => true,
    daemonReadsNodeProjectDir: () => true,
    drive: () => {},
    botName: (appId) => appId,
    warn: (message) => { warnings.push(message); },
    handoffIdentity: {
      botTools: () => [],
      checkSelf: async () => ({ status: 'not_required' }),
    },
    now: () => run.clock.t,
    ...overrides,
  };
  return { wiring: createWorkflowNodeDaemon(deps), posted, interrupted, withdrawn, warnings, sessions };
}

async function handedOff(
  runId: string,
  opts: { placement?: 'main'; world?: ReturnType<typeof handoffWorld> } = {},
) {
  const run = new BotRun(reportDag(runId, opts.placement ? { placement: opts.placement } : {}));
  const world = opts.world ?? handoffWorld();
  await run.drive(world.executor, { opts: { chatBinding: BINDING } });
  const attempt = run.openAttempt('write');
  const marker: WorkflowNodeSessionMarker = {
    runId,
    nodeId: 'write',
    attemptId: attempt.attemptId,
    handoffMessageId: attempt.handoffMessageId!,
    nonce: nonceOf(attempt),
    publishRoot: opts.placement === 'main' ? ROOT : attempt.nodeCardMessageId!,
    orchestratorAppId: MAIN,
    registeredAt: new Date(run.clock.t).toISOString(),
    ...(opts.placement === 'main' ? { placement: 'main' as const } : {}),
  };
  return { run, world, attempt, marker };
}

describe('queued & revoked handoff interception and lifecycle guards', () => {
  it('intercepts a stopped queued main-topic handoff turn even after a new node overwrote the marker, without polluting new marker.lastTurn', async () => {
    const a = await handedOff('race-overwrite-a', { placement: 'main' });
    const b = await handedOff('race-overwrite-b', { placement: 'main', world: a.world });
    const ds = makeSession('sess-main', a.marker);
    const target = makeDaemon('cli_a', a.world.dataDir, a.run.base, a.run);
    target.sessions.push(ds);

    // A human turn is currently running while handoff A is queued (!handoffStartedAt).
    target.wiring.onTurnStarted(ds, { turnId: 'om_human', startedAt: a.run.clock.t });
    await revokeWorkflowHandoff(a.world.dataDir, SECRET, a.marker.nonce, 'runCancelled', a.run.clock.t);
    expect(target.wiring.stopRoute({ nonce: a.marker.nonce, sessionId: 'sess-main', reason: 'runCancelled' }))
      .toEqual({ status: 200, body: { ok: true, stopped: false } });
    // Human turn was not interrupted; A's marker was closed.
    expect(target.interrupted).toEqual([]);
    expect(ds.session.workflowNode?.closedAt).toBeDefined();

    // Node B takes over the same main-topic session and overwrites workflowNode.
    ds.session.workflowNode = b.marker;
    target.withdrawn.splice(0);

    // Node A's old queued handoff turn finally reaches the CLI.
    target.wiring.onTurnStarted(ds, { turnId: a.marker.handoffMessageId, startedAt: a.run.clock.t + 10 });
    await flush();

    expect(target.interrupted).toEqual(['sess-main:force']);
    expect(target.withdrawn).toEqual([`sess-main:${a.marker.handoffMessageId}`]);
    // Node B's marker must remain completely untouched (no lastTurn pollution, no closedAt/handoffStartedAt).
    expect(ds.session.workflowNode).toEqual(b.marker);
    expect(ds.session.workflowNode?.lastTurn).toBeUndefined();
    expect(target.posted).toEqual([]);
  });

  it('intercepts a non-main handoff turn whose stopRoute interruptTurn returned false, even after marker overwrite or removal', async () => {
    const a = await handedOff('race-nonmain-a');
    const b = await handedOff('race-nonmain-b', { world: a.world });
    const ds = makeSession('sess-topic', a.marker);
    let interruptCalls = 0;
    const target = makeDaemon('cli_a', a.world.dataDir, a.run.base, a.run, {
      interruptTurn: (session, opts) => {
        interruptCalls += 1;
        if (interruptCalls === 1) return false; // CLI had not started turn A yet
        target.interrupted.push(`${session.session.sessionId}${opts?.evenIfIdle ? ':force' : ''}`);
        return true;
      },
    });
    target.sessions.push(ds);

    await revokeWorkflowHandoff(a.world.dataDir, SECRET, a.marker.nonce, 'timeout', a.run.clock.t);
    expect(target.wiring.stopRoute({ nonce: a.marker.nonce, sessionId: 'sess-topic', reason: 'timeout' }))
      .toEqual({ status: 200, body: { ok: true, stopped: false } });
    expect(target.interrupted).toEqual([]);

    // Marker replaced by B (or cleared) before A's queued turn starts.
    ds.session.workflowNode = b.marker;
    target.withdrawn.splice(0);

    target.wiring.onTurnStarted(ds, { turnId: a.marker.handoffMessageId, startedAt: a.run.clock.t + 5 });
    await flush();

    expect(target.interrupted).toEqual(['sess-topic:force']);
    expect(target.withdrawn).toEqual([`sess-topic:${a.marker.handoffMessageId}`]);
    expect(ds.session.workflowNode).toEqual(b.marker);

    // One-shot consumption: a second identical call does not re-trigger the pending table.
    target.wiring.onTurnStarted(ds, { turnId: a.marker.handoffMessageId, startedAt: a.run.clock.t + 6 });
    expect(target.interrupted).toEqual(['sess-topic:force']);
  });

  it('bounds stoppedPendingTurns per session to 32 entries, evicting oldest turns first', async () => {
    const base = await handedOff('race-cap-base', { placement: 'main' });
    const ds = makeSession('sess-cap', base.marker);
    const target = makeDaemon('cli_a', base.world.dataDir, base.run.base, base.run);
    target.sessions.push(ds);

    const turnIds: string[] = [];
    for (let i = 0; i < 35; i++) {
      const nonce = `wfh_${String(i).padStart(24, '0')}`;
      const turnId = `om_pending_${i}`;
      turnIds.push(turnId);
      await recordWorkflowHandoffBinding(base.world.dataDir, SECRET, createWorkflowHandoffBinding(SECRET, {
        nonce,
        publishRoot: ROOT,
        targetLarkAppId: 'cli_a',
        targetChatId: CHAT,
        sourceLarkAppId: MAIN,
        workflow: { runId: `cap-${i}`, nodeId: 'write', attemptId: 'write/attempts/001', revision: 1 },
        issuedAt: new Date(base.run.clock.t).toISOString(),
        placement: 'main',
      }), base.run.clock.t);
      await revokeWorkflowHandoff(base.world.dataDir, SECRET, nonce, 'runCancelled', base.run.clock.t);
      ds.session.workflowNode = {
        ...base.marker,
        runId: `cap-${i}`,
        nonce,
        handoffMessageId: turnId,
      };
      target.wiring.stopRoute({ nonce, sessionId: 'sess-cap', reason: 'runCancelled' });
    }

    // Remove marker so only stoppedPendingTurns can trigger interception.
    ds.session.workflowNode = undefined;
    target.interrupted.splice(0);
    target.withdrawn.splice(0);

    // Oldest 3 (indices 0, 1, 2) were evicted when cap 32 was exceeded.
    for (const evicted of turnIds.slice(0, 3)) {
      target.wiring.onTurnStarted(ds, { turnId: evicted, startedAt: base.run.clock.t + 1 });
    }
    expect(target.interrupted).toEqual([]);

    // Index 3 (oldest surviving) and index 34 (newest) are still intercepted.
    target.wiring.onTurnStarted(ds, { turnId: turnIds[3]!, startedAt: base.run.clock.t + 2 });
    target.wiring.onTurnStarted(ds, { turnId: turnIds[34]!, startedAt: base.run.clock.t + 3 });
    expect(target.interrupted).toEqual(['sess-cap:force', 'sess-cap:force']);
    expect(target.withdrawn).toEqual([`sess-cap:${turnIds[3]}`, `sess-cap:${turnIds[34]}`]);
  });

  it('onTurnStarted blocks a revoked node-topic (non-main) handoff without waiting for stopRoute', async () => {
    const { run, world, marker } = await handedOff('race-nonmain-revoked-start');
    const ds = makeSession('sess-topic', marker);
    const target = makeDaemon('cli_a', world.dataDir, run.base, run);
    target.sessions.push(ds);

    await revokeWorkflowHandoff(world.dataDir, SECRET, marker.nonce, 'runCancelled', run.clock.t);
    target.wiring.onTurnStarted(ds, { turnId: marker.handoffMessageId, startedAt: run.clock.t + 1 });
    await flush();

    expect(target.interrupted).toEqual(['sess-topic:force']);
    expect(target.withdrawn).toEqual([`sess-topic:${marker.handoffMessageId}`]);
    // Node-topic markers must not gain a closedAt field.
    expect(ds.session.workflowNode).not.toHaveProperty('closedAt');
    expect(target.posted).toEqual([]);
  });

  it('onTurnStarted closes and force-interrupts a revoked main-topic handoff without recording handoffStartedAt or posting accepted', async () => {
    const { run, world, marker } = await handedOff('race-main-revoked-start', { placement: 'main' });
    const ds = makeSession('sess-main', marker);
    const target = makeDaemon('cli_a', world.dataDir, run.base, run);
    target.sessions.push(ds);

    await revokeWorkflowHandoff(world.dataDir, SECRET, marker.nonce, 'timeout', run.clock.t);
    target.wiring.onTurnStarted(ds, { turnId: marker.handoffMessageId, startedAt: run.clock.t + 1 });
    await flush();

    expect(target.interrupted).toEqual(['sess-main:force']);
    expect(target.withdrawn).toEqual([`sess-main:${marker.handoffMessageId}`]);
    expect(ds.session.workflowNode?.closedAt).toBeDefined();
    expect(ds.session.workflowNode?.handoffStartedAt).toBeUndefined();
    expect(target.posted).toEqual([]);
  });

  it('onTurnSettled suppresses accepted re-notice and stalled when the handoff is revoked, while keeping onInputCommitted stop contract intact', async () => {
    // Main topic: started, then revoked without stopRoute, then settled.
    const mainCase = await handedOff('race-settled-main', { placement: 'main' });
    const dsMain = makeSession('sess-main', mainCase.marker);
    const targetMain = makeDaemon('cli_a', mainCase.world.dataDir, mainCase.run.base, mainCase.run);
    targetMain.sessions.push(dsMain);
    targetMain.wiring.onTurnStarted(dsMain, { turnId: mainCase.marker.handoffMessageId, startedAt: mainCase.run.clock.t });
    await flush();
    targetMain.posted.splice(0);

    await revokeWorkflowHandoff(mainCase.world.dataDir, SECRET, mainCase.marker.nonce, 'timeout', mainCase.run.clock.t);
    targetMain.wiring.onTurnSettled(dsMain, { turnId: mainCase.marker.handoffMessageId, at: mainCase.run.clock.t + 10 });
    await flush();
    expect(dsMain.session.workflowNode?.handoffSettledAt).toBeDefined();
    expect(targetMain.posted).toEqual([]);

    // Node topic: revoked, then settled -> no stalled notice; onInputCommitted still stops (P3-b).
    const topicCase = await handedOff('race-settled-topic');
    const dsTopic = makeSession('sess-topic', topicCase.marker);
    const targetTopic = makeDaemon('cli_a', topicCase.world.dataDir, topicCase.run.base, topicCase.run);
    targetTopic.sessions.push(dsTopic);
    await revokeWorkflowHandoff(topicCase.world.dataDir, SECRET, topicCase.marker.nonce, 'runCancelled', topicCase.run.clock.t);

    targetTopic.wiring.onTurnSettled(dsTopic, { turnId: topicCase.marker.handoffMessageId, at: topicCase.run.clock.t + 5 });
    await flush();
    expect(targetTopic.posted).toEqual([]);

    targetTopic.wiring.onInputCommitted(dsTopic, { turnId: topicCase.marker.handoffMessageId, committedAt: topicCase.run.clock.t + 6 });
    expect(targetTopic.interrupted).toEqual(['sess-topic:force']);
    expect(targetTopic.posted).toEqual([]);
  });

  it('closeMainMarkerIfOver stops a revoked running main-topic turn before admitting the next node', async () => {
    const a = await handedOff('race-over-running-a', { placement: 'main' });
    const b = await handedOff('race-over-running-b', { placement: 'main', world: a.world });
    const ds = makeSession('sess-main', a.marker);
    const target = makeDaemon('cli_a', a.world.dataDir, a.run.base, a.run);
    target.sessions.push(ds);

    // Node A is actively running; revoked remotely without stopRoute reaching this daemon.
    target.wiring.onTurnStarted(ds, { turnId: a.marker.handoffMessageId, startedAt: a.run.clock.t });
    await revokeWorkflowHandoff(a.world.dataDir, SECRET, a.marker.nonce, 'timeout', a.run.clock.t);

    const foundB = lookupWorkflowHandoff({
      registry: readDispatchRegistryLoose(a.world.dataDir),
      dispatchRoot: b.attempt.handoffMessageId!,
      secret: SECRET,
    });
    if (foundB.kind !== 'workflow') throw new Error('missing binding B');

    const admission = target.wiring.admitInbound(
      foundB.binding,
      b.attempt.handoffMessageId!,
      'cli_a',
      undefined,
      ds.session.workflowNode,
      UNPINNED,
    );
    expect(admission).toEqual({ start: true });
    expect(target.interrupted).toEqual(['sess-main:force']);
    expect(target.withdrawn).toEqual([`sess-main:${a.marker.handoffMessageId}`]);
    expect(ds.session.workflowNode?.closedAt).toBeDefined();
  });

  it('closeMainMarkerIfOver records a revoked queued main-topic turn so it is intercepted after node B overwrites the marker', async () => {
    const a = await handedOff('race-over-queued-a', { placement: 'main' });
    const b = await handedOff('race-over-queued-b', { placement: 'main', world: a.world });
    const ds = makeSession('sess-main', a.marker);
    const target = makeDaemon('cli_a', a.world.dataDir, a.run.base, a.run);
    target.sessions.push(ds);

    // Human turn is running; A is queued (!handoffStartedAt) and revoked without stopRoute.
    target.wiring.onTurnStarted(ds, { turnId: 'om_human_busy', startedAt: a.run.clock.t });
    await revokeWorkflowHandoff(a.world.dataDir, SECRET, a.marker.nonce, 'runCancelled', a.run.clock.t);

    const foundB = lookupWorkflowHandoff({
      registry: readDispatchRegistryLoose(a.world.dataDir),
      dispatchRoot: b.attempt.handoffMessageId!,
      secret: SECRET,
    });
    if (foundB.kind !== 'workflow') throw new Error('missing binding B');

    const admission = target.wiring.admitInbound(
      foundB.binding,
      b.attempt.handoffMessageId!,
      'cli_a',
      undefined,
      ds.session.workflowNode,
      UNPINNED,
    );
    expect(admission).toEqual({ start: true });
    // Human turn must NOT be interrupted during admission.
    expect(target.interrupted).toEqual([]);

    // Node B overwrites the marker on the shared session.
    ds.session.workflowNode = b.marker;
    target.withdrawn.splice(0);

    // Now A's queued handoff turn hits onTurnStarted -> must be intercepted & force-interrupted!
    target.wiring.onTurnStarted(ds, { turnId: a.marker.handoffMessageId, startedAt: a.run.clock.t + 10 });
    expect(target.interrupted).toEqual(['sess-main:force']);
    expect(target.withdrawn).toEqual([`sess-main:${a.marker.handoffMessageId}`]);
    expect(ds.session.workflowNode).toEqual(b.marker);
    expect(ds.session.workflowNode?.lastTurn).toBeUndefined();
  });
});

function sharedRun(base: string, dag: ReturnType<typeof reportDag>): BotRun {
  const run = new BotRun(dag);
  const runDir = join(base, dag.runId);
  Object.assign(run, {
    base,
    runDir,
    journalPath: join(runDir, 'journal.ndjson'),
  });
  return run;
}

describe('main-topic startSelfTurn concurrent admission mutex & readJournal protection', () => {
  it('blocks a concurrent startSelfTurn and inbound handoff for the same main topic while the first deliverSelfTurn is in flight', async () => {
    const sharedBase = trackTempDir(mkdtempSync(join(tmpdir(), 'wf-inflight-base-')));
    const dataDir = trackTempDir(mkdtempSync(join(tmpdir(), 'wf-inflight-data-')));
    const runA = sharedRun(sharedBase, reportDag('self-race-a', { placement: 'main', bot: MAIN }));
    authorizeRun(runA, { identity: null, selectors: [MAIN] });
    const runB = sharedRun(sharedBase, reportDag('self-race-b', { placement: 'main', bot: MAIN }));
    authorizeRun(runB, { identity: null, selectors: [MAIN] });

    const delivered: string[] = [];
    let enteredDeliverA!: () => void;
    const deliverAEntered = new Promise<void>((resolve) => { enteredDeliverA = resolve; });
    let releaseDeliverA!: () => void;
    const deliverAGate = new Promise<void>((resolve) => { releaseDeliverA = resolve; });

    const main = makeDaemon(MAIN, dataDir, sharedBase, runA, {
      now: () => Date.now(),
      loadRun: (runDir) => {
        if (runDir === runA.runDir) return { dag: runA.dag, nodeExecutor: 'bot', chatId: CHAT, title: 'A' };
        if (runDir === runB.runDir) return { dag: runB.dag, nodeExecutor: 'bot', chatId: CHAT, title: 'B' };
        return undefined;
      },
      // Simulate no active session marker yet (TOCTOU window before deliverSelfTurn writes marker).
      findNodeSession: () => undefined,
      deliverSelfTurn: async (input) => {
        delivered.push(input.marker.runId);
        if (input.marker.runId === 'self-race-a') {
          enteredDeliverA();
          await deliverAGate;
        }
        return { sessionId: 'main-session' };
      },
    });

    const driveA = runA.drive(main.wiring.executor, { opts: { chatBinding: BINDING } });
    await deliverAEntered;

    // While runA is awaiting deliverSelfTurn, runB attempts to start in the same main topic.
    await runB.drive(main.wiring.executor, { opts: { chatBinding: BINDING } });

    expect(delivered).toEqual(['self-race-a']);
    const [blockedB] = runB.of('nodeBlocked');
    expect(blockedB).toMatchObject({ errorCode: 'MAIN_TOPIC_BUSY' });
    expect(blockedB!.message).toContain('self-race-a');
    expect(blockedB!.message).toContain('write');

    // An inbound main-topic handoff arriving on the same (appId, publishRoot) during the in-flight window is also refused.
    const inboundBinding = createWorkflowHandoffBinding(SECRET, {
      nonce: 'wfh_cccccccccccccccccccccccc',
      publishRoot: ROOT,
      targetLarkAppId: MAIN,
      targetChatId: CHAT,
      sourceLarkAppId: 'cli_other',
      workflow: { runId: 'self-race-c', nodeId: 'write', attemptId: 'write/attempts/001', revision: 1 },
      placement: 'main',
    }).payload;
    const inboundAdmission = main.wiring.admitInbound(
      inboundBinding,
      'om_inbound_c',
      MAIN,
      undefined,
      undefined,
      UNPINNED,
    );
    expect(inboundAdmission).toMatchObject({
      start: false,
      reason: expect.stringContaining('self-race-a'),
    });

    releaseDeliverA();
    await driveA;
    expect(runA.of('nodeBlocked')).toEqual([]);

    // After runA finished (finally released the in-flight slot), a new inbound admission is no longer blocked by the in-flight slot.
    const afterAdmission = main.wiring.admitInbound(
      inboundBinding,
      'om_inbound_c2',
      MAIN,
      undefined,
      undefined,
      UNPINNED,
    );
    expect(afterAdmission).toEqual({ start: true });
  });

  it('releases the inFlightMainTopic claim in finally when deliverSelfTurn throws, allowing subsequent runs to start', async () => {
    const sharedBase = trackTempDir(mkdtempSync(join(tmpdir(), 'wf-inflight-err-base-')));
    const dataDir = trackTempDir(mkdtempSync(join(tmpdir(), 'wf-inflight-err-data-')));
    const runA = sharedRun(sharedBase, reportDag('self-err-a', { placement: 'main', bot: MAIN }));
    authorizeRun(runA, { identity: null, selectors: [MAIN] });
    const runB = sharedRun(sharedBase, reportDag('self-err-b', { placement: 'main', bot: MAIN }));
    authorizeRun(runB, { identity: null, selectors: [MAIN] });

    const delivered: string[] = [];
    const main = makeDaemon(MAIN, dataDir, sharedBase, runA, {
      now: () => Date.now(),
      loadRun: (runDir) => {
        if (runDir === runA.runDir) return { dag: runA.dag, nodeExecutor: 'bot', chatId: CHAT, title: 'A' };
        if (runDir === runB.runDir) return { dag: runB.dag, nodeExecutor: 'bot', chatId: CHAT, title: 'B' };
        return undefined;
      },
      findNodeSession: () => undefined,
      deliverSelfTurn: async (input) => {
        delivered.push(input.marker.runId);
        if (input.marker.runId === 'self-err-a') {
          throw new Error('simulated deliver failure');
        }
        return { sessionId: 'main-session' };
      },
    });

    // Run A's deliverSelfTurn throws (executor may catch or propagate; either way slot must be released).
    await runA.drive(main.wiring.executor, { opts: { chatBinding: BINDING } }).catch(() => undefined);

    // Run B must NOT be blocked by MAIN_TOPIC_BUSY.
    await runB.drive(main.wiring.executor, { opts: { chatBinding: BINDING } });
    expect(delivered).toEqual(['self-err-a', 'self-err-b']);
    expect(runB.of('nodeBlocked')).toEqual([]);
  });

  it('allows concurrent startSelfTurn calls for different publishRoots without interfering', async () => {
    const sharedBase = trackTempDir(mkdtempSync(join(tmpdir(), 'wf-inflight-diff-base-')));
    const dataDir = trackTempDir(mkdtempSync(join(tmpdir(), 'wf-inflight-diff-data-')));
    const runA = sharedRun(sharedBase, reportDag('self-diff-a', { placement: 'main', bot: MAIN }));
    authorizeRun(runA, { identity: null, selectors: [MAIN] });
    const runB = sharedRun(sharedBase, reportDag('self-diff-b', { placement: 'main', bot: MAIN }));
    authorizeRun(runB, { identity: null, selectors: [MAIN] });

    const delivered: string[] = [];
    let enteredA!: () => void;
    const aEntered = new Promise<void>((resolve) => { enteredA = resolve; });
    let releaseA!: () => void;
    const aGate = new Promise<void>((resolve) => { releaseA = resolve; });

    const main = makeDaemon(MAIN, dataDir, sharedBase, runA, {
      now: () => Date.now(),
      loadRun: (runDir) => {
        if (runDir === runA.runDir) return { dag: runA.dag, nodeExecutor: 'bot', chatId: CHAT, title: 'A' };
        if (runDir === runB.runDir) return { dag: runB.dag, nodeExecutor: 'bot', chatId: CHAT, title: 'B' };
        return undefined;
      },
      findNodeSession: () => undefined,
      deliverSelfTurn: async (input) => {
        delivered.push(`${input.marker.runId}:${input.publishRoot}`);
        if (input.marker.runId === 'self-diff-a') {
          enteredA();
          await aGate;
        }
        return { sessionId: `sess-${input.publishRoot}` };
      },
    });

    const driveA = runA.drive(main.wiring.executor, { opts: { chatBinding: { ...BINDING, rootMessageId: 'om_root_1' } } });
    await aEntered;
    await runB.drive(main.wiring.executor, { opts: { chatBinding: { ...BINDING, rootMessageId: 'om_root_2' } } });
    releaseA();
    await driveA;

    expect(delivered).toEqual(['self-diff-a:om_root_1', 'self-diff-b:om_root_2']);
    expect(runA.of('nodeBlocked')).toEqual([]);
    expect(runB.of('nodeBlocked')).toEqual([]);
  });

  it('catches readJournal errors inside startSelfTurn, logs a warning, and refuses without starting the turn', async () => {
    const root = trackTempDir(mkdtempSync(join(tmpdir(), 'wf-journal-dir-')));
    const dataDir = trackTempDir(mkdtempSync(join(tmpdir(), 'wf-journal-data-')));
    const run = new BotRun(reportDag('self-bad-journal', { bot: MAIN }));
    authorizeRun(run, { identity: null, selectors: [MAIN], nodeWorkingDir: root });

    const delivered: string[] = [];
    let savedJournal: string | undefined;
    const warnings: string[] = [];
    const main = makeDaemon(MAIN, dataDir, run.base, run, {
      now: () => Date.now(),
      botWorkingDirConfig: () => ({ defaultWorkingDir: join(root, 'other') }),
      initiatorOperates: async () => {
        // Corrupt journal.ndjson during startSelfTurn's workingDir lookup (after executor preflight).
        if (savedJournal === undefined) {
          const { readFileSync } = await import('node:fs');
          savedJournal = readFileSync(run.journalPath, 'utf-8');
          writeFileSync(run.journalPath, '{not-valid-json\n');
        }
        return 'yes';
      },
      warn: (message) => {
        warnings.push(message);
        // Restore the journal once startSelfTurn has caught and logged the error so run.drive() can finish its loop cleanly.
        if (message.includes('reading journal failed') && savedJournal !== undefined) {
          writeFileSync(run.journalPath, savedJournal);
        }
      },
      deliverSelfTurn: async (input) => {
        delivered.push(input.marker.runId);
        return { sessionId: 'self-session' };
      },
    });

    await expect(run.drive(main.wiring.executor, { opts: { chatBinding: BINDING } })).resolves.toBeDefined();
    expect(savedJournal).toBeDefined();
    expect(delivered).toEqual([]);
    expect(warnings.join('\n')).toContain('reading journal failed');
  });
});

describe('wake() retries network rejections and non-200 answers uniformly', () => {
  const authorize = (session: { sessionId: string; rootMessageId: string; larkAppId: string }) => () => ({
    ok: true as const,
    session: { ...session, chatId: CHAT, scope: 'thread' as const },
  });

  const completedPayload = (dispatchRoot: string) => ({
    dispatchRoot,
    status: 'completed',
    content: 'done offline',
    files: [{ key: 'report', name: 'report.md', data: Buffer.from('# r').toString('base64') }],
    resultText: '{"message":"ok"}',
  });

  it('retries wake once when the first attempt rejects with a network error, and succeeds silently on 200', async () => {
    const { run, world, attempt } = await handedOff('wake-reject-then-ok');
    run.accept(attempt.attemptId, 'sess-a');
    let wakeAttempts = 0;
    const target = makeDaemon('cli_a', world.dataDir, run.base, run, {
      postDaemon: async (_port, _path, body) => {
        const event = body as { kind?: string };
        if (event.kind === 'submit') {
          return { status: 503, body: { ok: false, error: 'orchestrator_offline' } };
        }
        if (event.kind === 'wake') {
          wakeAttempts += 1;
          if (wakeAttempts === 1) throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
          return { status: 200, body: { ok: true } };
        }
        return { status: 200, body: { ok: true } };
      },
    });

    const staged = await target.wiring.reportRoute(
      completedPayload(attempt.handoffMessageId!),
      authorize({ sessionId: 'sess-a', rootMessageId: attempt.nodeCardMessageId!, larkAppId: 'cli_a' }),
    );
    expect(staged.status).toBe(202);
    await eventually(() => expect(wakeAttempts).toBe(2));
    await flush();
    expect(target.warnings).toEqual([]);
  });

  it('logs a warning when wake rejects twice (no unhandled rejection)', async () => {
    const { run, world, attempt } = await handedOff('wake-reject-twice');
    run.accept(attempt.attemptId, 'sess-a');
    let wakeAttempts = 0;
    const target = makeDaemon('cli_a', world.dataDir, run.base, run, {
      postDaemon: async (_port, _path, body) => {
        const event = body as { kind?: string };
        if (event.kind === 'submit') {
          return { status: 503, body: { ok: false, error: 'orchestrator_offline' } };
        }
        if (event.kind === 'wake') {
          wakeAttempts += 1;
          throw new Error(`network down #${wakeAttempts}`);
        }
        return { status: 200, body: { ok: true } };
      },
    });

    const staged = await target.wiring.reportRoute(
      completedPayload(attempt.handoffMessageId!),
      authorize({ sessionId: 'sess-a', rootMessageId: attempt.nodeCardMessageId!, larkAppId: 'cli_a' }),
    );
    expect(staged.status).toBe(202);
    await eventually(() => expect(target.warnings.join('\n')).toContain('wake notice'));
    expect(wakeAttempts).toBe(2);
  });

  it('retries non-200 wake responses once and logs a warning if the retry also returns non-200', async () => {
    const { run, world, attempt } = await handedOff('wake-non200-twice');
    run.accept(attempt.attemptId, 'sess-a');
    let wakeAttempts = 0;
    const target = makeDaemon('cli_a', world.dataDir, run.base, run, {
      postDaemon: async (_port, _path, body) => {
        const event = body as { kind?: string };
        if (event.kind === 'submit') {
          return { status: 503, body: { ok: false, error: 'orchestrator_offline' } };
        }
        if (event.kind === 'wake') {
          wakeAttempts += 1;
          return { status: 502, body: { ok: false, error: 'bad_gateway' } };
        }
        return { status: 200, body: { ok: true } };
      },
    });

    const staged = await target.wiring.reportRoute(
      completedPayload(attempt.handoffMessageId!),
      authorize({ sessionId: 'sess-a', rootMessageId: attempt.nodeCardMessageId!, larkAppId: 'cli_a' }),
    );
    expect(staged.status).toBe(202);
    await eventually(() => expect(target.warnings.join('\n')).toContain('wake notice'));
    expect(wakeAttempts).toBe(2);
  });
});
